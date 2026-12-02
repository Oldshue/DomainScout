'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const wire = require('../server/dns-wire');
const { createAuthoritativeResolver } = require('../server/authoritative-dns');
const oz = require('../server/observed-zones');
const { diffZoneDelegations, delegations } = require('../server/zone-ns-movement');

function memoryStore() {
  const objects = new Map();
  return {
    objects,
    get: async (key) => {
      if (!objects.has(key)) throw Object.assign(Error('missing'), { code: 'ENOENT' });
      return objects.get(key);
    },
    put: async (key, body) => objects.set(key, Buffer.from(body)),
    getStream: async function (key) { return Readable.from(await this.get(key)); },
    putFile: async function (key, file) {
      const body = await fsp.readFile(file);
      objects.set(key, body);
      return { key, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
    },
  };
}

// Fake authoritative TLD servers behind the REAL resolver + wire codec.
// zone[name] = hosts[] (referral) | 'nxdomain' | 'servfail' | 'timeout'; absent = nxdomain.
function fakeDns(zone) {
  const queries = [];
  const resolver = createAuthoritativeResolver({
    enabled: true, retries: 0, timeoutMs: 200, healthMaxUnknownRatio: 1.01,
    perServerQps: 100000, perServerBurst: 100000,
    discover: async () => [
      { host: 'a.tld-servers.test', ip: '192.0.2.1', family: 4 },
      { host: 'b.tld-servers.test', ip: '192.0.2.2', family: 4 },
    ],
    sleep: async () => {},
    transport: {
      async query({ server, name }) {
        queries.push({ server, name });
        const answer = zone[name] === undefined ? 'nxdomain' : zone[name];
        if (answer === 'timeout') return { timeout: true };
        let buf;
        if (answer === 'nxdomain') buf = wire.encodeResponse({ id: 0, name, rcode: 3, aa: true, authority: [{ name: 'si', type: wire.TYPE.SOA }] });
        else if (answer === 'servfail') buf = wire.encodeResponse({ id: 0, name, rcode: 2 });
        else buf = wire.encodeResponse({ id: 0, name, rcode: 0, aa: false, authority: answer.map(h => ({ name, type: wire.TYPE.NS, data: h })) });
        return { message: wire.decodeMessage(buf) };
      },
    },
  });
  return { probe: n => resolver.probe(n), queries };
}

function observedFixture(t, { roster = [], config = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-zones-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  const zone = {};
  const names = new Set(roster);
  const dns = fakeDns(zone);
  const state = { day: '2026-10-01' };
  const dataDir = path.join(root, 'data');
  const work = path.join(root, 'work');
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'si', DOMAINSCOUT_UNIVERSE_SCRATCH_DIR: path.join(root, 'scratch') };
  const runner = () => oz.createObservedZoneRunner({
    dataDir, universeDir: work, env, objectStore: store,
    now: () => new Date(state.day + 'T12:00:00Z'),
    log: { log() {}, error() {} }, sleep: async () => {}, limiter: async () => {},
    probe: dns.probe,
    feeders: [{ name: 'fixture', collect: async () => ({ names: [...names] }) }],
    config,
  });
  const run = (day) => { state.day = day; return runner().runZone({ tld: 'si', day }); };
  return { root, store, zone, names, dns, state, dataDir, work, env, run };
}

const latestKey = 'domainscout/corpora/zone-universe/v2/observed/si/latest.json';
const latestOf = async store => JSON.parse((await store.get(latestKey)).toString());
const readRows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);

// ── Snapshot synthesis ─────────────────────────────────────────────────────
test('synthesized snapshot is canonical zone lines in owner byte order and passes the merge join', async t => {
  const names = ['zz.si', 'a.si', 'b.si', 'a-b.si', 'gone.si'];
  const results = [
    { status: 'taken', nameservers: ['ns1.z.test'] },
    { status: 'taken', nameservers: ['ns1.x.test', 'ns2.x.test'] },
    { status: 'unknown', reason: 'timeout' },
    { status: 'taken', nameservers: ['ns.y.test'] },
    { status: 'not_taken' },
  ];
  const previous = new Map([['b.si', ['ns.prev.test']]]);
  const snap = oz.synthesizeSnapshot({ names, results, previous });
  assert.equal(snap.carriedForward, 1);
  assert.deepEqual(snap.text.split('\n').filter(Boolean), [
    'a-b.si.\t86400\tin\tns\tns.y.test.',
    'a.si.\t86400\tin\tns\tns1.x.test.',
    'a.si.\t86400\tin\tns\tns2.x.test.',
    'b.si.\t86400\tin\tns\tns.prev.test.',
    'zz.si.\t86400\tin\tns\tns1.z.test.',
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-snap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.gz');
  fs.writeFileSync(file, zlib.gzipSync(snap.text));
  const parsed = [];
  for await (const d of delegations(file, { zone: 'si' })) parsed.push(d);
  assert.deepEqual(parsed.map(d => d.name), ['a-b.si', 'a.si', 'b.si', 'zz.si']);
  const counts = await diffZoneDelegations({ prevPath: file, todayPath: file, zone: 'si' });
  assert.equal(counts.unchanged, 4);
});

test('referral answers parse into the NS set; NXDOMAIN is not delegated; SERVFAIL/timeout are unknown and retried', async () => {
  const zone = { 'alpha.si': ['NS2.Host.TEST.', 'ns1.host.test'], 'busy.si': 'servfail', 'slow.si': 'timeout' };
  const dns = fakeDns(zone);
  const { results, counts } = await oz.observeNames({
    names: ['alpha.si', 'none.si', 'busy.si', 'slow.si'], probe: dns.probe,
    config: { concurrency: 2, retries: 2, backoffMs: 0 }, sleep: async () => {},
  });
  assert.deepEqual(results[0], { status: 'taken', nameservers: ['ns1.host.test', 'ns2.host.test'] });
  assert.equal(results[1].status, 'not_taken');
  assert.equal(results[2].status, 'unknown');
  assert.equal(results[3].status, 'unknown');
  assert.equal(counts.delegated, 1);
  assert.equal(counts.nxdomain, 1);
  assert.equal(counts.unknown, 2);
  assert.equal(counts.retried, 4);
  assert.equal(counts.reasons.servfail, 1);
  assert.equal(counts.reasons.timeout, 1);
  assert.equal(new Set(dns.queries.map(q => q.server)).size, 2, 'load is spread across the TLD servers');
});

test('rate limiter holds the configured qps', async () => {
  let clock = 0;
  const limiter = oz.createRateLimiter(4, { now: () => clock, sleep: async ms => { clock += ms; } });
  for (let i = 0; i < 12; i += 1) await limiter();
  assert.ok(clock >= 1900, `12 takes at 4 qps with burst 4 took ${clock}ms`);
});

// ── Roster ─────────────────────────────────────────────────────────────────
test('a name answering NXDOMAIN for 30 consecutive observed days retires; delegated names stay', () => {
  const roster = oz.emptyRoster('si');
  oz.mergeIntoRoster(roster, ['gone.si', 'kept.si'], { source: 'x', day: '2026-01-01' });
  const day = i => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
  for (let i = 1; i <= 30; i += 1) {
    const r = oz.applyObservationToRoster(roster, ['gone.si', 'kept.si'], [{ status: 'not_taken' }, { status: 'taken', nameservers: ['ns.t'] }], { day: day(i), retireAfterDays: 30 });
    if (i === 29) {
      assert.equal(roster.names.get('gone.si').nxStreak, 29);
      assert.equal(oz.applyObservationToRoster(roster, ['gone.si'], [{ status: 'not_taken' }], { day: day(i), retireAfterDays: 30 }).alreadyApplied, true);
      assert.equal(roster.names.get('gone.si').nxStreak, 29, 'a repeated day is not double counted');
    }
    if (i === 30) assert.equal(r.retired, 1);
  }
  assert.equal(roster.names.has('gone.si'), false);
  assert.equal(roster.retired.get('gone.si'), day(30));
  assert.equal(roster.names.get('kept.si').lastDelegated, day(30));
  // An unknown or delegated answer resets nothing / resets the streak.
  const r2 = oz.emptyRoster('si');
  oz.mergeIntoRoster(r2, ['flip.si'], { day: day(0) });
  for (let i = 1; i <= 29; i += 1) oz.applyObservationToRoster(r2, ['flip.si'], [{ status: 'not_taken' }], { day: day(i), retireAfterDays: 30 });
  oz.applyObservationToRoster(r2, ['flip.si'], [{ status: 'taken', nameservers: ['ns.t'] }], { day: day(30), retireAfterDays: 30 });
  assert.equal(r2.names.get('flip.si').nxStreak, 0);
});

test('pluggable feeders merge and dedupe; a failing feeder is recorded and never blocks the rest', async () => {
  const roster = oz.emptyRoster('si');
  roster.retired.set('old.si', '2026-01-01');
  const report = await oz.runFeeders(roster, [
    { name: 'stores', collect: async () => ({ names: ['Alpha.SI', 'alpha.si', 'sub.alpha.si', 'x.com', 'bad_.si', 'old.si', 'beta.si.'] }) },
    { name: 'broken', collect: async () => { throw new Error('crt.sh down'); } },
    { name: 'ct', fresh: true, collect: async ({ cursor }) => ({ names: ['beta.si', 'old.si', '*.gamma.si'], cursor: { n: (cursor?.n || 0) + 1 } }) },
  ], { day: '2026-10-01', now: () => new Date('2026-10-01T00:00:00Z'), maxRoster: 100 });
  assert.deepEqual([...roster.names.keys()].sort(), ['alpha.si', 'beta.si', 'gamma.si', 'old.si']);
  assert.equal(report.stores.added, 2);
  assert.equal(report.stores.skippedRetired, 1);
  assert.equal(report.broken.error, 'crt.sh down');
  assert.equal(report.ct.added, 2);
  assert.deepEqual(roster.cursors.ct, { n: 1 });
  assert.deepEqual(roster.names.get('beta.si').sources, ['stores', 'ct']);
  assert.equal(roster.retired.has('old.si'), false, 'fresh evidence revives a retired name');
  const store = memoryStore();
  await oz.saveRoster(store, 'p', roster);
  const loaded = await oz.loadRoster(store, 'p', 'si');
  assert.deepEqual([...loaded.names.entries()], [...roster.names.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  assert.deepEqual(loaded.cursors, roster.cursors);
});

test('store feeder reads every name of the zone from the data-volume databases', async t => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-stores-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = new Database(path.join(dir, 'domains.db'));
  d.exec("CREATE TABLE domains (domain TEXT); INSERT INTO domains VALUES ('one.si'),('one.com');");
  d.close();
  const s = new Database(path.join(dir, 'sale_watch.db'));
  s.exec("CREATE TABLE sale_watch_candidates (domain TEXT); INSERT INTO sale_watch_candidates VALUES ('two.si');");
  s.close();
  const result = await oz.createStoreFeeder({ dataDir: dir }).collect({ tld: 'si' });
  assert.deepEqual([...result.names].sort(), ['one.si', 'two.si']);
  assert.equal(result.detail.research_prefix_hits, 'absent');
  assert.equal(result.detail.domains, 1);
  assert.equal(result.detail.sibling_tld_status, 'absent', 'a missing table is absent, not an error');
  assert.equal(result.error, null);
});

// ── Roster growth: stores absent, crt.sh robustness, Common Crawl ──────────
test('store feeder reports a missing database or table as absent, never as an error (DB-free)', async () => {
  const opened = [];
  const feeder = oz.createStoreFeeder({
    dataDir: '/data',
    exists: file => !file.endsWith('zone_index.db'),
    openDatabase: file => {
      opened.push(path.basename(file));
      return {
        prepare(sql) {
          if (/FROM (research_prefix_hits|sibling_tld_status)/.test(sql)) throw new Error('no such table: x');
          if (/FROM site_evidence/.test(sql)) throw new Error('database disk image is malformed');
          return { iterate: () => (/cctld_taken_idx/.test(sql) ? [{ name: 'a.si' }, { name: 'b.si' }] : []) };
        },
        close() {},
      };
    },
  });
  const r = await feeder.collect({ tld: 'si' });
  assert.deepEqual([...r.names].sort(), ['a.si', 'b.si']);
  assert.deepEqual(opened.sort(), ['domains.db', 'launches.db', 'sale_watch.db']);
  assert.equal(r.detail.research_prefix_hits, 'absent');
  assert.equal(r.detail.sibling_tld_status, 'absent');
  assert.deepEqual(r.absent.sort(), ['research_prefix_hits', 'sibling_tld_status']);
  assert.match(r.error, /site_evidence: database disk image is malformed/, 'a real read failure is still an error');

  const roster = oz.emptyRoster('si');
  const quiet = oz.createStoreFeeder({ dataDir: '/data', exists: () => false, openDatabase: () => { throw new Error('must not open'); } });
  const report = await oz.runFeeders(roster, [quiet], { day: '2026-10-15', now: () => new Date('2026-10-15T00:00:00Z'), log: { error: () => assert.fail('absent must not log an error') } });
  assert.equal(report.stores.status, 'ok');
  assert.equal(report.stores.error, null);
  assert.ok(report.stores.absent.includes('research_prefix_hits'));
});

test('crt.sh scraper failures carry HTTP status and a short body snippet', () => {
  const { describeCrtshFailure, bodySnippet } = require('../scrapers/crtsh');
  const e = describeCrtshFailure(Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: '<html><body><h1>Not   Found</h1></body></html>' } }));
  assert.equal(e.status, 404);
  assert.equal(e.message, 'HTTP 404 body "Not Found"');
  assert.equal(bodySnippet('x'.repeat(500)).length, 200);
  assert.match(describeCrtshFailure(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })).message, /^ECONNRESET: socket hang up/);
});

test('registrableName keeps only the label directly under the TLD', () => {
  const r = v => oz.registrableName(v, 'si');
  assert.equal(r('https://www.Example.SI/path?q=1'), 'example.si');
  assert.equal(r('http://a.b.shop.si:8080/x'), 'shop.si');
  assert.equal(r('HTTP://user:pw@Foo.Si:443'), 'foo.si');
  assert.equal(r('Shop.SI:80'), 'shop.si');
  assert.equal(r('example.si./'), 'example.si');
  assert.equal(r('https://www.xn--80ak6aa92e.si/'), 'xn--80ak6aa92e.si', 'IDN punycode passes through');
  assert.match(r('https://www.žaba.si/'), /^xn--[a-z0-9-]+\.si$/);
  for (const bad of ['https://example.com/a.si', 'https://si/', 'https://bad_label.si/', 'https://[::1]:80/', '', null, 'https://-x.si/']) assert.equal(r(bad), null, String(bad));
});

test('the CT log tail still gets its name reduction from the observed-zones module', () => {
  const ctLog = require('../server/ct-log');
  assert.deepEqual(ctLog.registrableDomain('www.Example.ai'), { domain: 'example.ai', zone: 'ai' });
  assert.deepEqual(ctLog.registrableDomain('*.shop.example.com.ai'), { domain: 'example.com.ai', zone: 'com.ai' });
});

test('crt.sh scraper sends no date window: crt.sh ignores one and returns the same capped slice', async t => {
  const axios = require('axios');
  const { fetchDiscoveryForTLD } = require('../scrapers/crtsh');
  const urls = [];
  t.mock.method(axios, 'get', async url => { urls.push(url); return { status: 200, data: [{ name_value: 'alpha.ai\nwww.alpha.ai\n*.beta.ai' }] }; });
  const rows = await fetchDiscoveryForTLD('.ai', { notBefore: '2026-10-01', notAfter: '2026-10-08' });
  assert.deepEqual(urls, ['https://crt.sh/?q=%25.ai&output=json']);
  assert.deepEqual(rows.map(r => r.domain), ['alpha.ai', 'beta.ai']);
  assert.equal(rows[0].source, 'crt.sh discovery');
});

test('store feeder offers the zone names held by DomainScout\'s own certificate-transparency tail', async t => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-ct-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'universe', 'ct'), { recursive: true });
  const db = new Database(path.join(dir, 'universe', 'ct', 'launches.db'));
  // The schema server/ct-launches.js creates for its first-seen store.
  db.exec("CREATE TABLE first_seen (domain TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID; INSERT INTO first_seen VALUES ('alpha.ai', 1), ('beta.ai', 2), ('back.ai', 1796083200000), ('gone.ai', 1790000000000), ('shop.com.ai', 3), ('gamma.io', 4), ('notai', 5);");
  db.close();
  const result = await oz.createStoreFeeder({ dataDir: dir }).collect({ tld: 'ai' });
  assert.equal(result.detail.ct_first_seen, 5);
  assert.equal(result.error, null);
  const roster = oz.emptyRoster('ai');
  const merged = oz.mergeIntoRoster(roster, result.names, { source: 'stores', day: '2026-12-01' });
  assert.deepEqual([...roster.names.keys()].sort(), ['alpha.ai', 'back.ai', 'beta.ai', 'gone.ai'], 'only names directly under the zone join the roster');
  assert.equal(merged.added, 4);

  // A retired name comes back only when the tail saw a certificate after it retired.
  const aged = oz.emptyRoster('ai');
  aged.retired.set('back.ai', '2026-11-20'); // certificate first seen 2026-12-01
  aged.retired.set('gone.ai', '2026-11-20'); // certificate first seen 2026-09-21
  const report = await oz.runFeeders(aged, [oz.createStoreFeeder({ dataDir: dir })], { day: '2026-12-01', now: () => new Date('2026-12-01T00:00:00Z'), log: { error() {} } });
  assert.equal(aged.names.has('back.ai'), true);
  assert.equal(aged.retired.has('back.ai'), false);
  assert.equal(aged.names.has('gone.ai'), false);
  assert.equal(report.stores.skippedRetired, 1);
  assert.ok(fs.readFileSync(path.join(__dirname, '../server/ct-launches.js'), 'utf8').includes('CREATE TABLE IF NOT EXISTS first_seen (domain TEXT PRIMARY KEY'), 'the CT tail still stores first_seen(domain)');
});

test('store feeder hands the thread back during a long scan, so the worker lease heartbeat keeps beating', async () => {
  let beats = 0;
  const rows = Array.from({ length: 60 }, (_, i) => ({ name: `n${i}.ai` }));
  const busy = ms => { const end = Date.now() + ms; while (Date.now() < end) { /* a table scan between matches */ } };
  const feeder = oz.createStoreFeeder({
    dataDir: '/data', yieldMs: 5, exists: file => file.endsWith('domains.db'),
    queries: [['domains.db', 'domains', 'SELECT 1']],
    openDatabase: () => ({ prepare: () => ({ iterate: function* () { for (const row of rows) { busy(3); yield row; } } }), close() {} }),
  });
  const heartbeat = setInterval(() => { beats += 1; }, 1);
  const result = await feeder.collect({ tld: 'ai' });
  clearInterval(heartbeat);
  assert.equal(result.names.size, 60);
  assert.ok(beats >= 10, `the heartbeat ran ${beats} times during a 180 ms scan`);
});

// ── Common Crawl web graph ──────────────────────────────────────────────────
test('store feeder scans on a worker thread by default, so the capture process main thread stays free', async t => {
  const Database = require('better-sqlite3');
  const { Worker } = require('node:worker_threads');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-store-thread-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = new Database(path.join(dir, 'domains.db'));
  d.exec('CREATE TABLE domains (domain TEXT)');
  const insert = d.prepare('INSERT INTO domains VALUES (?)');
  d.transaction(() => { for (let i = 0; i < 2500; i += 1) { insert.run(`n${i}.ai`); insert.run(`n${i}.com`); } insert.run('n0.ai'); })();
  d.close();

  // Default options: nothing injected, so the scan must go through a Worker.
  const plain = await oz.createStoreFeeder({ dataDir: dir }).collect({ tld: 'ai' });
  assert.equal(plain.names.size, 2500);
  assert.equal(plain.detail.domains, 2501, 'detail counts rows, the name set dedupes');
  assert.equal(plain.error, null);

  // Same scan with the worker observed: thread id, message sizes, and a
  // main-thread timer that must tick while collect is pending.
  const workers = [];
  const batches = [];
  let ticks = 0;
  let pending = true;
  const ticker = setInterval(() => { if (pending) ticks += 1; }, 1);
  t.after(() => clearInterval(ticker));
  const feeder = oz.createStoreFeeder({
    dataDir: dir, batchRows: 1000,
    createWorker: (file, options) => {
      const worker = new Worker(file, options);
      workers.push({ file, threadId: worker.threadId, data: options.workerData });
      worker.on('message', message => { if (message.type === 'rows') batches.push(message.rows.length); });
      return worker;
    },
  });
  const result = await feeder.collect({ tld: 'ai' });
  pending = false;
  assert.equal(workers.length, 1, 'one worker thread ran the scan');
  assert.equal(path.basename(workers[0].file), 'observed-store-scan-thread.js');
  assert.ok(workers[0].threadId > 0, 'a real thread, not the main one');
  assert.deepEqual(Object.keys(workers[0].data).sort(), ['batchRows', 'dataDir', 'queries', 'tld']);
  assert.deepEqual(batches, [1000, 1000, 501], 'rows cross in bounded batches');
  assert.equal(result.names.size, 2500);
  assert.equal(result.names.has('n2499.ai'), true);
  assert.equal(result.names.has('n0.com'), false);
  assert.equal(result.freshAt.size, 0);
  assert.equal(result.detail.domains, 2501);
  assert.equal(result.detail.sibling_tld_status, 'absent', 'a missing table is absent');
  assert.equal(result.detail.cctld_taken_idx, 'absent');
  assert.equal(result.detail.sale_watch_candidates, 'absent', 'a missing database is absent');
  assert.equal(result.detail.ct_first_seen, 'absent');
  assert.equal(result.detail.research_prefix_hits, 'absent');
  assert.deepEqual([...result.absent].sort(), oz.STORE_QUERIES.map(q => q[1]).filter(label => label !== 'domains').sort());
  assert.equal(result.status, 'ok');
  assert.equal(result.error, null);
  assert.ok(ticks >= 1, `a main-thread timer ran ${ticks} times while the thread scanned`);
});

test('store feeder: a real read failure on the worker thread is the feeder error, and first-seen times cross the thread', async t => {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-store-thread-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'universe', 'ct'), { recursive: true });
  const db = new Database(path.join(dir, 'universe', 'ct', 'launches.db'));
  db.exec("CREATE TABLE first_seen (domain TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID; INSERT INTO first_seen VALUES ('alpha.ai', 1796083200000), ('beta.io', 2);");
  db.close();
  fs.writeFileSync(path.join(dir, 'domains.db'), 'this is not a sqlite database, only some text long enough to be read as a header'.repeat(4));
  const result = await oz.createStoreFeeder({ dataDir: dir }).collect({ tld: 'ai' });
  assert.deepEqual([...result.names], ['alpha.ai']);
  assert.equal(result.freshAt.get('alpha.ai'), 1796083200000);
  assert.equal(result.detail.ct_first_seen, 1);
  assert.equal(result.status, 'error');
  assert.match(result.error, /not a database/);
  assert.match(String(result.detail.domains), /^error: /);
});

test('store feeder: a worker thread that fails or exits before it finishes is a feeder error that keeps the names already received', async () => {
  const { EventEmitter } = require('node:events');
  const fake = script => () => { const worker = new EventEmitter(); setImmediate(() => script(worker)); return worker; };
  const rows = { type: 'rows', label: 'domains', rows: [['kept.ai', null], ['seen.ai', 5]] };

  const crashed = await oz.createStoreFeeder({ dataDir: '/data', createWorker: fake(worker => {
    worker.emit('message', rows);
    worker.emit('error', new Error('out of memory'));
    worker.emit('exit', 1);
    worker.emit('message', { type: 'done', detail: { domains: 2 }, absent: [], errors: [] });
  }) }).collect({ tld: 'ai' });
  assert.deepEqual([...crashed.names].sort(), ['kept.ai', 'seen.ai']);
  assert.equal(crashed.freshAt.get('seen.ai'), 5);
  assert.equal(crashed.status, 'error');
  assert.equal(crashed.error, 'store scan thread: out of memory');
  assert.deepEqual(crashed.detail, {});
  assert.deepEqual(crashed.absent, []);

  for (const code of [1, 0]) {
    const exited = await oz.createStoreFeeder({ dataDir: '/data', createWorker: fake(worker => worker.emit('exit', code)) }).collect({ tld: 'ai' });
    assert.equal(exited.status, 'error');
    assert.equal(exited.error, `store scan thread: exited with code ${code} before finishing`);
  }

  const unstartable = await oz.createStoreFeeder({ dataDir: '/data', createWorker: () => { throw new Error('no threads here'); } }).collect({ tld: 'ai' });
  assert.equal(unstartable.error, 'store scan thread: no threads here');

  // An exit after `done` is the normal end and changes nothing.
  const finished = await oz.createStoreFeeder({ dataDir: '/data', createWorker: fake(worker => {
    worker.emit('message', rows);
    worker.emit('message', { type: 'done', detail: { domains: 2 }, absent: ['site_evidence'], errors: [] });
    worker.emit('exit', 0);
  }) }).collect({ tld: 'ai' });
  assert.equal(finished.status, 'ok');
  assert.equal(finished.error, null);
  assert.deepEqual(finished.detail, { domains: 2 });
  assert.deepEqual(finished.absent, ['site_evidence']);

  // Recorded on the roster like any feeder failure; the capture goes on.
  const roster = oz.emptyRoster('ai');
  const logged = [];
  const report = await oz.runFeeders(roster, [oz.createStoreFeeder({ dataDir: '/data', createWorker: fake(worker => { worker.emit('message', rows); worker.emit('error', new Error('boom')); }) })], { day: '2026-12-02', now: () => new Date('2026-12-02T00:00:00Z'), log: { error: line => logged.push(line) } });
  assert.equal(report.stores.status, 'error');
  assert.equal(report.stores.error, 'store scan thread: boom');
  assert.equal(report.stores.added, 2);
  assert.equal(roster.names.has('kept.ai'), true);
  assert.equal(logged.length, 1);
});

const ccConfig = extra => ({ ccDataBase: 'https://cc.test', ccGraphs: 2, ccLookbackMonths: 12, ccRetries: 2, ccBackoffMs: 10, ccBackoffMaxMs: 120000, ccTimeoutMs: 5000, ...extra });
const ccQuiet = { error() {} };
const vertices = keys => zlib.gzipSync(keys.map((key, i) => `${i}\t${key}\t1`).join('\n') + '\n');
// Sorted by reversed name, as the published vertex lists are.
const GRAPH_ROWS = ['ag.one', 'ai-labs.com', 'ai.alpha', 'ai.beta', 'ai.com.shop', 'ai.under_score', 'ai.xn--80ak6aa92e', 'aig.other', 'com.example', 'si.delta'];
function fakeGraphHost({ graphs, fail = () => null } = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(url);
    assert.ok(init.signal, 'every read carries a timeout signal');
    const m = /^https:\/\/cc\.test\/projects\/hyperlinkgraph\/([a-z0-9-]+)\/domain\/\1-domain-vertices\.txt\.gz$/.exec(url);
    assert.ok(m, `unexpected url ${url}`);
    const failure = fail(m[1], requests.length);
    if (failure === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
    if (failure) return new Response('<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>', { status: failure });
    if (!graphs[m[1]]) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    return new Response(graphs[m[1]]);
  };
  return { fetchImpl, requests };
}

test('Common Crawl graph names follow the release calendar, across a year boundary too', () => {
  const ids = (now, n) => oz.commonCrawlGraphCandidates(new Date(now), n).map(c => c.id);
  assert.deepEqual(ids('2026-12-01T00:00:00Z', 3), ['cc-main-2026-oct-nov-dec', 'cc-main-2026-sep-oct-nov', 'cc-main-2026-aug-sep-oct']);
  assert.deepEqual(ids('2026-02-10T00:00:00Z', 4), ['cc-main-2025-26-dec-jan-feb', 'cc-main-2025-26-nov-dec-jan', 'cc-main-2025-oct-nov-dec', 'cc-main-2025-sep-oct-nov']);
});

test('Common Crawl: reads the zone\'s rows from the newest non-overlapping web graphs on the data host and stops past the zone', async () => {
  const host = fakeGraphHost({ graphs: {
    'cc-main-2026-sep-oct-nov': vertices(GRAPH_ROWS),
    'cc-main-2026-aug-sep-oct': vertices(['ai.overlapping']),
    'cc-main-2026-jun-jul-aug': vertices(['ai.alpha', 'ai.older']),
    'cc-main-2026-mar-apr-may': vertices(['ai.too-old']),
  } });
  const now = () => new Date('2026-12-01T12:00:00Z');
  const feeder = oz.createCommonCrawlFeeder({ config: ccConfig(), fetchImpl: host.fetchImpl, sleep: async () => {} });
  const r = await feeder.collect({ tld: 'ai', cursor: null, now, log: ccQuiet });
  assert.equal(r.error, null);
  assert.deepEqual([...r.names].sort(), ['alpha.ai', 'beta.ai', 'older.ai', 'xn--80ak6aa92e.ai'], 'deeper names, invalid labels and other zones are left out');
  assert.deepEqual(host.requests.map(u => u.split('/')[5]), ['cc-main-2026-oct-nov-dec', 'cc-main-2026-sep-oct-nov', 'cc-main-2026-jun-jul-aug'], 'unpublished newest is passed over; overlapping months are skipped');
  assert.equal(host.requests.every(u => u.startsWith('https://cc.test/')), true, 'the CDX index host is never contacted');
  assert.deepEqual(r.detail.graphs.map(g => [g.id, g.published === false ? 'unpublished' : g.names]), [['cc-main-2026-oct-nov-dec', 'unpublished'], ['cc-main-2026-sep-oct-nov', 3], ['cc-main-2026-jun-jul-aug', 2]]);
  assert.equal(r.detail.graphs[1].rows, 5);
  assert.equal(r.cursor.graphs['cc-main-2026-sep-oct-nov'].done, true);

  // Next day: finished graphs are not read again; only the unpublished newest is asked for.
  const later = fakeGraphHost({ graphs: {} });
  const again = await oz.createCommonCrawlFeeder({ config: ccConfig(), fetchImpl: later.fetchImpl, sleep: async () => {} }).collect({ tld: 'ai', cursor: r.cursor, now, log: ccQuiet });
  assert.equal(again.error, null);
  assert.equal(later.requests.length, 1);
  assert.equal([...again.names].length, 0);

  const si = await oz.createCommonCrawlFeeder({ config: ccConfig({ ccGraphs: 1 }), fetchImpl: fakeGraphHost({ graphs: { 'cc-main-2026-sep-oct-nov': vertices(GRAPH_ROWS) } }).fetchImpl, sleep: async () => {} }).collect({ tld: 'si', cursor: null, now, log: ccQuiet });
  assert.deepEqual([...si.names], ['delta.si'], 'a zone at the end of the file ends cleanly');
});

test('Common Crawl: SlowDown (503) and dropped connections back off and retry; a graph that keeps failing is an error and is retried next run', async () => {
  const sleeps = [];
  let failures = 0;
  const graphs = { 'cc-main-2026-sep-oct-nov': vertices(GRAPH_ROWS) };
  const flaky = fakeGraphHost({ graphs, fail: id => (id === 'cc-main-2026-sep-oct-nov' && failures++ < 2 ? (failures === 1 ? 503 : 'network') : null) });
  const now = () => new Date('2026-11-20T00:00:00Z');
  const ok = await oz.createCommonCrawlFeeder({ config: ccConfig({ ccGraphs: 1 }), fetchImpl: flaky.fetchImpl, sleep: async ms => { sleeps.push(ms); } }).collect({ tld: 'ai', cursor: null, now, log: ccQuiet });
  assert.equal(ok.error, null);
  assert.equal([...ok.names].length, 3);
  assert.deepEqual(sleeps, [10, 20], 'exponential backoff between attempts');
  assert.equal(ok.detail.retries, 2);

  const down = fakeGraphHost({ graphs, fail: id => (id === 'cc-main-2026-sep-oct-nov' ? 503 : null) });
  const errors = [];
  const bad = await oz.createCommonCrawlFeeder({ config: ccConfig({ ccGraphs: 1 }), fetchImpl: down.fetchImpl, sleep: async () => {} }).collect({ tld: 'ai', cursor: null, now, log: { error: m => errors.push(m) } });
  assert.match(bad.error, /commoncrawl cc-main-2026-sep-oct-nov: HTTP 503 "SlowDown Please reduce your request rate\."/);
  assert.equal(down.requests.length, 3, 'one try plus ccRetries, and no older graph read in its place');
  assert.equal(bad.cursor.graphs['cc-main-2026-sep-oct-nov'], undefined, 'not marked done, so the next run reads it');
  assert.match(errors[0], /attempt 1: HTTP 503/);

  const roster = oz.emptyRoster('ai');
  const report = await oz.runFeeders(roster, [
    oz.createCommonCrawlFeeder({ config: ccConfig({ ccGraphs: 1, ccRetries: 0 }), fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); }, sleep: async () => {} }),
    { name: 'stores', collect: async () => ({ names: ['kept.ai'] }) },
  ], { day: '2026-11-20', now, log: ccQuiet });
  assert.equal(report.commoncrawl.status, 'error');
  assert.match(report.commoncrawl.error, /network: getaddrinfo ENOTFOUND/);
  assert.equal(roster.names.has('kept.ai'), true, 'a Common Crawl outage never blocks the other feeders');
});

test('Common Crawl: a download cut off mid-file is retried, never taken as the whole zone', async () => {
  const whole = vertices(['ai.alpha', ...Array.from({ length: 4000 }, (_, i) => `ai.n${String(i).padStart(5, '0')}`), 'aj.past']);
  let calls = 0;
  const fetchImpl = async url => {
    if (!url.includes('cc-main-2026-sep-oct-nov')) return new Response('', { status: 404 });
    calls += 1;
    return new Response(calls === 1 ? whole.subarray(0, Math.floor(whole.length / 2)) : whole);
  };
  const r = await oz.createCommonCrawlFeeder({ config: ccConfig({ ccGraphs: 1 }), fetchImpl, sleep: async () => {} }).collect({ tld: 'ai', cursor: null, now: () => new Date('2026-11-20T00:00:00Z'), log: ccQuiet });
  assert.equal(r.error, null);
  assert.equal(calls, 2);
  assert.equal([...r.names].length, 4001);
});

test('Common Crawl config: the public data host, three graphs, and no index-host settings', () => {
  const config = oz.observedConfig({});
  assert.equal(config.ccDataBase, 'https://data.commoncrawl.org');
  assert.equal(config.ccGraphs, 3);
  assert.equal(config.ccIndexBase, undefined);
  assert.equal(oz.observedConfig({ DOMAINSCOUT_OBSERVED_CC_ENABLED: '0' }).ccEnabled, false);
});

test('observation rate: the zone default is unchanged; .ai runs per authoritative server and finishes a million names inside the run budget', () => {
  const config = oz.observedConfig({ DOMAINSCOUT_OBSERVED_ZONES: 'si,ai' });
  const si = oz.zoneObservationConfig(config, 'si', 5);
  assert.equal(si.qps, 40);
  assert.equal(si.concurrency, 16);
  const c = oz.capacityEstimate(150000, si);
  assert.equal(c.observeMinutes, 62.5);
  assert.equal(c.fitsBudget, true);
  assert.equal(oz.capacityEstimate(150000, { ...si, qps: 5 }).fitsBudget, false, 'a too-slow qps is flagged');

  const ai = oz.zoneObservationConfig(config, 'ai', 6);
  assert.equal(ai.perServerQps, 30);
  assert.equal(ai.qps, 180);
  assert.equal(ai.concurrency, 90, 'workers scale with the rate so the limiter stays the bound');
  const million = oz.capacityEstimate(1000000, ai);
  assert.equal(million.servers, 6);
  assert.ok(million.worstCaseMinutes < 120 && million.fitsBudget, JSON.stringify(million));
  assert.equal(oz.capacityEstimate(1000000, si).fitsBudget, false, 'the old zone-wide 40 qps could not');
  assert.equal(oz.zoneObservationConfig(config, 'ai', 0).qps, 40, 'no discovered servers: the zone default');
  assert.equal(oz.zoneObservationConfig(oz.observedConfig({ DOMAINSCOUT_OBSERVED_ZONES: 'ai', DOMAINSCOUT_OBSERVED_PER_SERVER_QPS_AI: '10' }), 'ai', 6).qps, 60);
});

test('a per-server zone is paced evenly on every server (burst 1) at the per-server rate times the servers', async t => {
  const fx = observedFixture(t);
  const names = Array.from({ length: 40 }, (_, i) => `n${i}.ai`);
  const seen = {};
  const rates = [];
  const runner = oz.createObservedZoneRunner({
    dataDir: fx.dataDir, universeDir: fx.work, env: { ...fx.env, DOMAINSCOUT_OBSERVED_ZONES: 'ai' }, objectStore: fx.store,
    now: () => new Date('2026-12-01T12:00:00Z'), log: { log() {}, error() {} }, sleep: async () => {},
    limiter: async () => { rates.push(1); },
    feeders: [{ name: 'fixture', collect: async () => ({ names }) }],
    config: { retryPass: false },
    probeFactory: (config, tld) => {
      seen.factory = { tld, perServer: config.perServerQpsByZone[tld] };
      return { probe: async name => { seen.probed = (seen.probed || 0) + 1; return { status: 'taken', nameservers: ['ns1.host.test'] }; }, servers: async () => 6, close() {} };
    },
  });
  const result = await runner.runZone({ tld: 'ai', day: '2026-12-01' });
  assert.equal(result.complete, true, JSON.stringify(result));
  const health = JSON.parse(fs.readFileSync(oz.healthFile(fx.dataDir, 'ai'), 'utf8'));
  assert.deepEqual(seen.factory, { tld: 'ai', perServer: 30 });
  assert.equal(health.config.qps, 180);
  assert.equal(health.config.servers, 6);
  assert.equal(health.capacity.qps, 180);
  assert.equal(seen.probed, 40);
  assert.equal(rates.length, 40);
});

test('gates stay meaningful at size: new-name batches cannot dilute established unknowns; mass delegated loss fails', () => {
  const est = Array.from({ length: 100 }, (_, i) => `e${i}.si`);
  const fresh = Array.from({ length: 10000 }, (_, i) => `n${i}.si`);
  const previous = new Map(est.map(n => [n, ['ns1.t']]));
  const isNew = n => n.startsWith('n');
  const names = [...est, ...fresh];
  const results = names.map((n, i) => (i < 10 ? { status: 'unknown', reason: 'timeout' } : { status: 'taken', nameservers: ['ns1.t'] }));
  const g = oz.gateObservation({ names, results, previous, isNew, config: { maxUnknownRatio: 0.05, maxDelegatedLossRatio: 0.2, minGateSample: 50 } });
  assert.ok(g.unknownRatio < 0.05);
  assert.equal(g.ok, false);
  assert.match(g.error, /established names 10\.00%/);
  const lossResults = names.map((n, i) => (i < 30 ? { status: 'not_taken' } : { status: 'taken', nameservers: ['ns1.t'] }));
  const loss = oz.gateObservation({ names, results: lossResults, previous, isNew, config: { maxUnknownRatio: 0.05, maxDelegatedLossRatio: 0.2, minGateSample: 50 } });
  assert.match(loss.error, /Delegated-loss share 30\.00%/);
  const ok = oz.gateObservation({ names, results: names.map(() => ({ status: 'taken', nameservers: ['ns1.t'] })), previous, isNew, config: {} });
  assert.equal(ok.ok, true);
  assert.equal(ok.newNames, 10000);
});

test('names added mid-roster are queried the same day and their first observation is a baseline, never movement', async t => {
  const f = observedFixture(t, { roster: ['alpha.si', 'beta.si'] });
  f.zone['alpha.si'] = ['ns1.dan.com', 'ns2.dan.com'];
  f.zone['beta.si'] = ['ns1.dan.com', 'ns2.dan.com'];
  assert.equal((await f.run('2026-10-01')).complete, true);
  for (const n of ['newsale.si', 'newlive.si', 'newnx.si']) f.names.add(n);
  f.zone['newsale.si'] = ['ns1.dan.com', 'ns2.dan.com'];
  f.zone['newlive.si'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  f.zone['alpha.si'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  const before = f.dns.queries.length;
  const r = await f.run('2026-10-02');
  assert.equal(r.complete, true, r.error);
  const asked = new Set(f.dns.queries.slice(before).map(q => q.name));
  for (const n of ['newsale.si', 'newlive.si', 'newnx.si']) assert.ok(asked.has(n), `${n} queried the day it joined`);
  assert.equal(r.stats.rosterSize, 5);
  const dir2 = path.join(f.work, '2026-10-02/ns-observed/si');
  assert.equal(fs.readFileSync(path.join(dir2, 'adds.tsv'), 'utf8'), '', 'new roster names are not registrations');
  assert.deepEqual([...new Set(readRows(path.join(dir2, 'movement.jsonl')).map(x => x.domain))], ['alpha.si']);
  assert.equal((await latestOf(f.store)).movement.counts.added, 0);
  const health = JSON.parse(fs.readFileSync(oz.healthFile(f.dataDir, 'si'), 'utf8'));
  assert.equal(health.baselined, 2);
  assert.equal(health.gate.newNames, 3);

  // Day 3: the baselined name moves for real, and an observed-NXDOMAIN name gets delegated.
  f.zone['newsale.si'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  f.zone['newnx.si'] = ['ns1.dan.com'];
  const r3 = await f.run('2026-10-03');
  assert.equal(r3.complete, true, r3.error);
  const dir3 = path.join(f.work, '2026-10-03/ns-observed/si');
  const rows3 = readRows(path.join(dir3, 'movement.jsonl'));
  assert.ok(rows3.some(x => x.domain === 'newsale.si' && x.selection === 'departures'), JSON.stringify(rows3));
  assert.equal(rows3.some(x => x.domain === 'newlive.si'), false);
  assert.match(fs.readFileSync(path.join(dir3, 'adds.tsv'), 'utf8'), /^newnx\tsi\t2026-10-02$/m);
});

// ── Runner end to end through captureZone/diff/tape ────────────────────────
async function twoDaySale(t) {
  const f = observedFixture(t, { roster: ['alpha.si', 'beta.si', 'gamma.si'] });
  f.zone['alpha.si'] = ['ns1.dan.com', 'ns2.dan.com'];
  f.zone['beta.si'] = ['ns1.example-dns.test'];
  const first = await f.run('2026-10-01');
  f.zone['alpha.si'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  const second = await f.run('2026-10-02');
  return { f, first, second };
}

test('fake DNS: day one is a baseline, day two records the seller-to-hosting move in the shared movement tape', async t => {
  const { f, first, second } = await twoDaySale(t);
  assert.equal(first.complete, true, first.error);
  assert.equal(first.baseline, true);
  assert.equal(first.stats.delegated, 2);
  assert.equal(first.stats.nxdomain, 1);
  assert.equal(fs.readFileSync(path.join(f.work, '2026-10-01/ns-observed/si/movement.jsonl'), 'utf8'), '');
  assert.equal(second.complete, true, second.error);
  assert.equal(second.baseline, false);
  assert.equal(second.movement.departures, 1);
  const rows = readRows(path.join(f.work, '2026-10-02/ns-observed/si/movement.jsonl'));
  const alpha = rows.find(r => r.domain === 'alpha.si' && r.selection === 'departures');
  assert.ok(alpha, JSON.stringify(rows));
  assert.deepEqual(alpha.prev_ns, ['ns1.dan.com', 'ns2.dan.com']);
  assert.ok(['seller', 'parking'].includes(alpha.prev_class));
  const lane = require('../server/universe-lane').createUniverseLane({ directory: f.work });
  const q = await lane.queryNsMovement({ day: '2026-10-02', zone: 'si', selection: 'departures' });
  assert.deepEqual(q.items.map(r => r.domain), ['alpha.si']);
  const health = await oz.observedHealth({ dataDir: f.dataDir, env: f.env, now: () => new Date('2026-10-02T12:00:00Z') });
  assert.equal(health.zones.si.status, 'ok');
  assert.equal(health.zones.si.lastGoodDay, '2026-10-02');
  assert.equal(health.zones.si.rosterSize, 3);
  assert.deepEqual(health.alerts, []);
});

test('fake DNS: the observed .si sale lands in Sale Watch ingest', async t => {
  const { f } = await twoDaySale(t);
  const Database = require('better-sqlite3');
  const recon = require('../server/sale-watch-reconstruction');
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  await recon.ingestMovementCandidates(db, { directory: f.work });
  const row = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get('alpha.si');
  assert.ok(row, 'alpha.si queued');
  assert.equal(row.exit_observed_day, '2026-10-02');
  assert.equal(row.last_stream, 'zone-seller-departure');
  assert.equal(JSON.parse(row.evidence_json).discovery.movement.prevDay, '2026-10-01');
});

test('unknown answers carry the previous NS set forward and fabricate no movement', async t => {
  const f = observedFixture(t, { roster: ['alpha.si', 'beta.si'], config: { maxUnknownRatio: 0.5 } });
  f.zone['alpha.si'] = ['ns1.dan.com'];
  f.zone['beta.si'] = ['ns1.dan.com'];
  assert.equal((await f.run('2026-10-01')).complete, true);
  f.zone['beta.si'] = 'servfail';
  const r = await f.run('2026-10-02');
  assert.equal(r.complete, true, r.error);
  assert.equal(r.stats.unknown, 1);
  assert.equal(r.stats.carriedForward, 1);
  const latest = await latestOf(f.store);
  assert.equal(latest.movement.counts.dropped, 0);
  assert.equal(latest.movement.counts.changed, 0);
  assert.equal(fs.readFileSync(path.join(f.work, '2026-10-02/ns-observed/si/movement.jsonl'), 'utf8'), '');
});

test('a day whose unknown share exceeds the threshold fails and publishes nothing', async t => {
  const f = observedFixture(t, { roster: ['alpha.si', 'beta.si', 'gamma.si'] });
  for (const n of f.names) f.zone[n] = ['ns1.dan.com'];
  assert.equal((await f.run('2026-10-01')).complete, true);
  f.zone['alpha.si'] = 'timeout';
  const r = await f.run('2026-10-02');
  assert.equal(r.complete, false);
  assert.match(r.error, /Unknown share/);
  assert.equal((await latestOf(f.store)).day, '2026-10-01');
  assert.equal(fs.existsSync(path.join(f.work, '2026-10-02/ns-observed')), false);
  const health = await oz.observedHealth({ dataDir: f.dataDir, env: f.env, now: () => new Date('2026-10-02T12:00:00Z') });
  assert.equal(health.zones.si.status, 'failed');
  assert.equal(health.zones.si.lastGoodDay, '2026-10-01');
  assert.equal(health.zones.si.unknown, 1);
  assert.match(health.alerts[0], /Observed zone \.si.*Unknown share/);
});

// ── Isolation from the CZDS lane ───────────────────────────────────────────
function czdsPuller(f, day, { fail = false } = {}) {
  const { createUniversePuller } = require('../server/universe-puller');
  return createUniversePuller({
    dataDir: f.dataDir, universeDir: f.work, objectStore: f.store,
    env: { CZDS_USER: 'u', CZDS_PASS: 'p', DOMAINSCOUT_UNIVERSE_PULL_CONCURRENCY: '1', DOMAINSCOUT_UNIVERSE_SCRATCH_DIR: f.env.DOMAINSCOUT_UNIVERSE_SCRATCH_DIR },
    now: () => new Date(day + 'T12:00:00Z'), log: { log() {}, error() {} },
    fetchImpl: async (url) => {
      if (fail) return { ok: false, status: 503 };
      if (url.includes('authenticate')) return { ok: true, json: async () => ({ accessToken: 'fixture' }) };
      if (url.endsWith('/links')) return { ok: true, json: async () => ['https://czds-api.icann.org/czds/downloads/com.zone'] };
      return { ok: true, body: Readable.from(zlib.gzipSync('alpha.com. 3600 IN NS ns1.dan.com.\n')) };
    },
    summary: {
      buildUniverseSummaryTape: async ({ outDir }) => {
        await fsp.mkdir(outDir, { recursive: true });
        const tapePath = path.join(outDir, 'summary.gz');
        await fsp.writeFile(tapePath, zlib.gzipSync('fixture'));
        return { tapePath, zones: 1 };
      },
      importUniverseSummaryTape: async () => {},
    },
  });
}

test('an observed-zone failure leaves the CZDS day complete; health shows both', async t => {
  const f = observedFixture(t, { roster: ['alpha.si'] });
  f.zone['alpha.si'] = 'timeout';
  const day = '2026-10-01';
  assert.equal((await f.run(day)).complete, false);
  assert.equal((await czdsPuller(f, day).runDay()).complete, true);
  const latest = JSON.parse((await f.store.get('domainscout/corpora/zone-universe/v2/latest.json')).toString());
  assert.equal(latest.day, day);
  assert.deepEqual(latest.inventory, ['com']);
  const { createUniverseSupervisor } = require('../server/universe-pull-supervisor');
  const h = await createUniverseSupervisor({ dataDir: f.dataDir, universeDir: f.work, env: f.env, now: () => new Date(day + 'T12:00:00Z') }).health();
  assert.equal(h.status, 'ok');
  assert.equal(h.lastCompleteDay, day);
  assert.equal(h.observed.zones.si.status, 'failed');
  assert.ok(h.alerts.some(a => /Observed zone \.si/.test(a)));
});

test('a CZDS failure never blocks the observed capture', async t => {
  const f = observedFixture(t, { roster: ['alpha.si'] });
  f.zone['alpha.si'] = ['ns1.dan.com'];
  const day = '2026-10-01';
  await assert.rejects(czdsPuller(f, day, { fail: true }).runDay());
  const r = await f.run(day);
  assert.equal(r.complete, true, r.error);
  const { createUniverseSupervisor } = require('../server/universe-pull-supervisor');
  const h = await createUniverseSupervisor({ dataDir: f.dataDir, universeDir: f.work, env: f.env, now: () => new Date(day + 'T12:00:00Z') }).health();
  assert.equal(h.status, 'failed');
  assert.equal(h.observed.zones.si.status, 'ok');
});

// ── Manual trigger route auth ──────────────────────────────────────────────
function fakeApp() {
  const routes = {};
  return { routes, post: (p, h) => { routes['POST ' + p] = h; }, get: (p, h) => { routes['GET ' + p] = h; } };
}
function fakeReq(query = {}, headers = {}) {
  return { query, headers, get(name) { return this.headers[name.toLowerCase()]; } };
}
function fakeRes() {
  return { statusCode: 200, body: null, set() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

test('observed run/status routes use the universe import token and reject everything else', async () => {
  const calls = [];
  const supervisor = {
    runZone: async (args) => { calls.push(args); return args.tld === 'busy' ? { skipped: 'running', tld: 'busy' } : { started: true, tld: args.tld, day: '2026-10-01', pid: 1 }; },
    status: async (tld) => ({ tld, running: false, health: null }),
  };
  const unconfigured = fakeApp();
  oz.registerObservedZoneRoutes(unconfigured, supervisor, { env: {} });
  let res = fakeRes();
  await unconfigured.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'si' }), res);
  assert.equal(res.statusCode, 503);

  const app = fakeApp();
  oz.registerObservedZoneRoutes(app, supervisor, { env: { DOMAINSCOUT_AGENT_TOKEN: 'secret' } });
  res = fakeRes();
  await app.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'si' }), res);
  assert.equal(res.statusCode, 401);
  res = fakeRes();
  await app.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'si' }, { 'x-domainscout-token': 'wrong' }), res);
  assert.equal(res.statusCode, 401);
  res = fakeRes();
  await app.routes['GET /api/universe/observed/status'](fakeReq({ tld: 'si' }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(calls.length, 0);

  res = fakeRes();
  await app.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'si', force: '1' }, { 'x-domainscout-token': 'secret' }), res);
  assert.equal(res.statusCode, 202);
  assert.deepEqual(calls[0], { tld: 'si', force: true });
  res = fakeRes();
  await app.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'busy', token: 'secret' }), res);
  assert.equal(res.statusCode, 409);
  res = fakeRes();
  await app.routes['GET /api/universe/observed/status'](fakeReq({ tld: 'si', token: 'secret' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.tld, 'si');
});

test('the real supervisor rejects a TLD that is not a configured observed zone', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-sup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'si', DOMAINSCOUT_AGENT_TOKEN: 'secret' };
  const supervisor = oz.createObservedZoneSupervisor({ dataDir: dir, universeDir: dir, env, spawnImpl: () => { throw new Error('must not spawn'); } });
  const app = fakeApp();
  oz.registerObservedZoneRoutes(app, supervisor, { env });
  const res = fakeRes();
  await app.routes['POST /api/universe/observed/run'](fakeReq({ tld: 'com' }, { 'x-domainscout-token': 'secret' }), res);
  assert.equal(res.statusCode, 400);
  const status = fakeRes();
  await app.routes['GET /api/universe/observed/status'](fakeReq({ tld: 'si' }, { 'x-domainscout-token': 'secret' }), status);
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.health, null);
});

// ── RDAP per-registry-host pacing ──────────────────────────────────────────
const discovery = require('../server/sale-watch-discovery');

test('RDAP host pacer never exceeds 6 reads per 20 s and leaves unpaced hosts alone', async () => {
  let clock = 0;
  const pacer = discovery.createRdapHostPacer({ now: () => clock, sleep: async ms => { clock += ms; } });
  const policy = discovery.rdapPaceFor('example.si', {});
  assert.deepEqual(policy, { reads: 6, windowMs: 20000 });
  assert.equal(discovery.rdapPaceFor('example.com', {}), null);
  const stamps = [];
  await Promise.all(Array.from({ length: 20 }, () => pacer('https://rdap.registry.test', policy).then(() => stamps.push(clock))));
  stamps.sort((a, b) => a - b);
  for (const s of stamps) assert.ok(stamps.filter(x => x >= s && x < s + 20000).length <= 6);
  assert.equal(stamps[6], 20000);
  const before = clock;
  await pacer('https://rdap.other.test', null);
  assert.equal(clock, before);
});

test('inspectRdap resolves the registry origin from the IANA bootstrap and paces only paced TLDs', async () => {
  const paced = [];
  const pacer = async (origin, policy) => { paced.push({ origin, policy }); };
  const fetchImpl = async (url) => {
    const body = url === 'https://data.iana.org/rdap/dns.json'
      ? { services: [[['si'], ['https://rdap.si-registry.test/']], [['com'], ['https://rdap.com-registry.test/']]] }
      : { objectClassName: 'domain', ldhName: url.split('/').pop(), events: [], status: ['active'] };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  };
  const si = await discovery.inspectRdap('alpha.si', fetchImpl, { pacer, env: {} });
  const com = await discovery.inspectRdap('alpha.com', fetchImpl, { pacer, env: {} });
  assert.equal(si.sourceUrl, 'https://rdap.si-registry.test/domain/alpha.si');
  assert.equal(com.sourceUrl, 'https://rdap.com-registry.test/domain/alpha.com');
  assert.deepEqual(paced, [
    { origin: 'https://rdap.si-registry.test', policy: { reads: 6, windowMs: 20000 } },
    { origin: 'https://rdap.com-registry.test', policy: null },
  ]);
});

test('mapLimitPaced serializes and paces .si rows while other registries keep full concurrency', async () => {
  const keys = [];
  const pacer = async (key, policy) => { keys.push([key, policy]); };
  const rows = [...Array.from({ length: 6 }, (_, i) => ({ domain: `s${i}.si` })), ...Array.from({ length: 20 }, (_, i) => ({ domain: `c${i}.com` }))];
  const inflight = { si: 0, com: 0 }, peak = { si: 0, com: 0 };
  const out = await discovery.mapLimitPaced(rows, 8, async (row) => {
    const tld = row.domain.split('.').pop();
    inflight[tld] += 1; peak[tld] = Math.max(peak[tld], inflight[tld]);
    await new Promise(resolve => setImmediate(resolve));
    inflight[tld] -= 1;
    return row.domain;
  }, { env: {}, pacer });
  assert.deepEqual(out, rows.map(r => r.domain));
  assert.equal(peak.si, 1);
  assert.ok(peak.com > 1);
  assert.equal(keys.length, 6);
  assert.ok(keys.every(([key, policy]) => key === 'tld:si' && policy.reads === 6));
});

// ── Sale Watch fit ─────────────────────────────────────────────────────────
test('.si is an alpha TLD and host-based seller evidence applies to .si delegations', () => {
  assert.ok(require('../server/domain-quality').ALPHA_TLDS.includes('si'));
  const ev = require('../server/sale-watch-dns').delegationEvidence({ sellerNameservers: ['ns1.dan.com'], buyerNameservers: ['ada.ns.cloudflare.com'] });
  assert.equal(ev.sellerOrigin, true);
  assert.equal(ev.parking, false);
  assert.equal(oz.observedZones({}).join(','), 'si');
  assert.deepEqual(oz.observedZones({ DOMAINSCOUT_OBSERVED_ZONES: ' .SI , cz,,bad zone ' }), ['si', 'cz']);
});
