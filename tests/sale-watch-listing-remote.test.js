'use strict';

// The listing sweep read from more than one address: the in-cloud sweep and
// remote workers share one pass through leases, and every result is saved by
// the same function.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');
const recon = require('../server/sale-watch-reconstruction');
const ledger = require('../server/sale-watch-ledger');
const freshness = require('../server/sale-watch-freshness');
const sweep = require('../server/sale-watch-listing-sweep');
const remote = require('../server/sale-watch-listing-remote');
const { AGENT_TOKEN_POST_PATHS, UNIVERSE_TOKEN_POST_PATHS } = require('../server/universe-token-paths');
process.env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_ZONES = '*';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const BUY = { state: 'buy_now', code: 'TDFS_BINNS' };
const OFFER = { state: 'make_offer', code: 'TDFS_BINNS2' };
const GONE = { state: 'unlisted', code: 'TDFS_DASLNC' };
const TIMEOUT = { state: 'unknown', code: null, status: 0, error: 'timeout' };
const AFTERNIC = ['ns3.afternic.com', 'ns4.afternic.com'];
const seq = (n, prefix = 'name') => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, '0')}.com`);

function seed(db, names, universeDay = '2026-12-01') {
  recon.ensureReconstructionSchema(db);
  ledger.ensureLedgerSchema(db);
  sweep.ensureListingSchema(db);
  const uday = Math.floor(Date.parse(`${universeDay}T00:00:00Z`) / DAY);
  const add = db.prepare(`INSERT INTO ${sweep.TABLE}(domain, uday) VALUES (?, ?)`);
  for (const name of names) add.run(name, uday);
  const set = db.prepare(`INSERT INTO ${sweep.META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  set.run('universe_day', universeDay);
  set.run('universe_zones', JSON.stringify(['com']));
  return db;
}
const buildDb = names => seed(new Database(':memory:'), names);
const meta = (db, key) => (db.prepare(`SELECT value FROM ${sweep.META_TABLE} WHERE key = ?`).get(key) || {}).value;
const row = (db, domain) => db.prepare(`SELECT * FROM ${sweep.TABLE} WHERE domain = ?`).get(domain);
const flip = (db, domain) => db.prepare(`SELECT * FROM ${sweep.FLIPS_TABLE} WHERE domain = ?`).get(domain);
const leases = db => db.prepare(`SELECT * FROM ${sweep.LEASES_TABLE} ORDER BY id`).all();
const answers = (names, answer) => names.map(domain => ({ domain, state: answer.state, code: answer.code }));
// The in-cloud sweep against a scripted front.
function cloud(db, t) {
  const asked = [];
  const client = {
    concurrency: 8, front: { addresses: ['192.0.2.1'], servername: 'x' },
    async ensureFront() { return this.front; },
    async check(domain) { asked.push(domain); return t.listings[domain] || TIMEOUT; },
    halve() { this.concurrency = Math.max(1, Math.floor(this.concurrency / 2)); return this.concurrency; }, recover() { return this.concurrency; }, close() {},
  };
  const run = (extra = {}) => sweep.runListingSweep(db, {
    client, clock: () => t.now, budgetMs: 1, sleep: async () => {}, confirmGapMs: HOUR, controlNames: 0,
    resolveNs: async () => AFTERNIC, inspectRdap: async domain => (t.registry && t.registry[domain]) || { events: [], statuses: [], checkedAt: iso(t.now) }, ...extra,
  });
  return { asked, run, client };
}

test('a lease moves the shared cursor at once: the in-cloud sweep and a remote worker never read the same names', async () => {
  const names = seq(50);
  const db = buildDb(names);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, BUY])) };
  const c = cloud(db, t);

  const first = sweep.claimListingBatch(db, { worker: 'mini', count: 20, clock: () => t.now });
  assert.deepEqual(first.names, names.slice(0, 20));
  assert.equal(meta(db, 'cursor'), 'name019.com', 'the cursor is past the lease before anything is read');
  assert.equal(meta(db, 'pass_started_at'), iso(T0), 'the first lease starts the pass, whoever takes it');
  const second = sweep.claimListingBatch(db, { worker: 'office', count: 5, clock: () => t.now });
  assert.deepEqual(second.names, names.slice(20, 25));

  // The in-cloud sweep runs while both leases are out: it reads only what is left, then waits for nobody.
  t.now = T0 + MIN;
  const run = await c.run({ batch: 10 });
  assert.deepEqual([...c.asked].sort(), names.slice(25));
  assert.equal(run.checked, 25);
  assert.equal(run.passCompleted, false, 'names are still out: the pass is not complete');
  assert.equal(run.draining, true);
  assert.equal(run.blocked, false);
  assert.equal(meta(db, 'pass_completed_at'), undefined);

  // Both workers report; the next claim (anybody's) closes the pass with every name counted once.
  t.now = T0 + 2 * MIN;
  const a = sweep.applyListingResults(db, { worker: 'mini', leaseId: first.leaseId, results: answers(first.names, BUY), clock: () => t.now });
  assert.equal(a.ok, true);
  assert.equal(a.checked, 20);
  const b = sweep.applyListingResults(db, { worker: 'office', leaseId: second.leaseId, results: answers(second.names, BUY), clock: () => t.now });
  assert.equal(b.accepted, 5);
  assert.equal(leases(db).length, 0);
  t.now = T0 + 5 * MIN;
  const closing = sweep.claimListingBatch(db, { worker: 'mini', count: 20, clock: () => t.now });
  assert.equal(closing.passCompleted, true);
  assert.deepEqual(closing.lastPass, { startedAt: iso(T0), completedAt: iso(T0 + 5 * MIN), names: 50, minutes: 5, perMinute: 10, universeDay: '2026-12-01', abandoned: 0, workers: { cloud: 25, mini: 20, office: 5 } });
  assert.equal(meta(db, 'cursor'), '');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_BUY_NOW} AND checked_at > 0`).get().n, 50);
  const status = sweep.listingSweepStatus(db, t.now);
  assert.equal(status.lastFullPassAt, iso(T0 + 5 * MIN));
  assert.equal(status.lastPass.names, 50);

  // The next pass starts from the top with the next lease.
  const again = sweep.claimListingBatch(db, { worker: 'mini', count: 3, clock: () => t.now });
  assert.deepEqual(again.names, names.slice(0, 3));
  assert.equal(meta(db, 'pass_checked'), '0');
});

test('a lease that never reports back holds nothing up: it is dropped and its names are read on the next pass', async () => {
  const names = seq(30);
  const db = buildDb(names);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, OFFER])) };
  const c = cloud(db, t);
  const lost = sweep.claimListingBatch(db, { worker: 'mini', count: 10, clock: () => t.now });
  const run = await c.run();
  assert.equal(run.checked, 20);
  assert.equal(run.draining, true);

  // Within the lease's time the pass stays open; after it the next look closes the pass without those names.
  t.now = T0 + sweep.DEFAULTS.leaseTtlMs - 1000;
  assert.equal((await c.run()).draining, true);
  t.now = T0 + sweep.DEFAULTS.leaseTtlMs + 1000;
  const closed = await c.run();
  assert.equal(closed.passCompleted, true);
  const last = sweep.listingSweepStatus(db, t.now).lastPass;
  assert.equal(last.names, 20);
  assert.equal(last.abandoned, 10);
  assert.deepEqual(last.workers, { cloud: 20 });
  assert.equal(row(db, 'name003.com').state, sweep.S_UNSEEN);

  // A report that arrives after the lease was dropped is refused and changes nothing.
  const late = sweep.applyListingResults(db, { worker: 'mini', leaseId: lost.leaseId, results: answers(lost.names, OFFER), clock: () => t.now });
  assert.deepEqual(late, { ok: false, error: 'unknown-lease' });
  assert.equal(row(db, 'name003.com').state, sweep.S_UNSEEN);

  // The next pass reads them.
  t.now = T0 + HOUR;
  const next = await c.run();
  assert.equal(next.checked, 30);
  assert.equal(row(db, 'name003.com').state, sweep.S_MAKE_OFFER);
});

test('remote results are saved by the same step as the in-cloud sweep: a remote check opens the flip, the cloud confirms the sale', async () => {
  const names = seq(6);
  const db = buildDb(names);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, BUY])), registry: {} };
  const c = cloud(db, t);
  assert.equal((await c.run()).checked, 6); // pass 1, in the cloud: every name listed

  // Pass 2, read by a remote worker: one name is no longer listed, one is unreadable, one carries a code nobody verified.
  t.now = T0 + 2 * HOUR;
  const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 100, clock: () => t.now });
  assert.equal(lease.names.length, 6);
  const results = answers(names, BUY);
  results[1] = { domain: 'name001.com', state: 'unlisted', code: 'TDFS_DASLNC' };
  results[2] = { domain: 'name002.com', state: 'unknown', code: null };
  results[3] = { domain: 'name003.com', state: 'unlisted', code: 'TDFS_SOMETHING' }; // a state its code does not carry
  const applied = sweep.applyListingResults(db, { worker: 'mini', leaseId: lease.leaseId, results, clock: () => t.now });
  assert.equal(applied.ok, true);
  assert.equal(applied.opened, 1);
  assert.equal(applied.unknown, 2);
  assert.deepEqual(applied.unknownCodes, { TDFS_SOMETHING: 1 });
  assert.equal(row(db, 'name003.com').state, sweep.S_BUY_NOW, 'an unverified code changes no state');
  assert.equal(row(db, 'name002.com').checked_at, T0);
  assert.equal(flip(db, 'name001.com').status, 'pending-confirm');
  assert.equal(flip(db, 'name001.com').first_unlisted_at, t.now);
  assert.equal(flip(db, 'name001.com').listed_at, T0);
  assert.equal(sweep.listingSweepStatus(db, t.now).unknownCodes.TDFS_SOMETHING, 1);

  // The cloud follows the flip: second check, nameservers, registry. No remote worker is involved in a sale.
  t.now = T0 + 4 * HOUR;
  t.listings['name001.com'] = GONE;
  t.registry['name001.com'] = { events: [{ action: 'registration', date: '2018-07-08T10:00:00Z' }, { action: 'last changed', date: iso(T0 + HOUR) }, { action: 'expiration', date: '2027-07-08T10:00:00Z' }], statuses: [], registrar: 'GoDaddy.com, LLC', checkedAt: iso(t.now) };
  const run = await c.run();
  assert.equal(run.flips.sold, 1);
  assert.equal(flip(db, 'name001.com').status, 'sold');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.SALES_TABLE}`).get().n, 1);
});

test('results for names not leased, not in the universe, reported twice, or under another worker\'s lease are rejected', () => {
  const names = seq(40);
  const db = buildDb(names);
  const now = () => T0;
  const mine = sweep.claimListingBatch(db, { worker: 'mini', count: 10, clock: now });
  const theirs = sweep.claimListingBatch(db, { worker: 'office', count: 10, clock: now });
  const results = [
    ...answers(mine.names.slice(0, 4), BUY),
    { domain: 'name000.com', ...GONE },              // reported twice
    { domain: theirs.names[0], ...BUY },             // leased to another worker
    { domain: 'name035.com', ...BUY },               // in the universe, not handed out
    { domain: 'name0005.com', ...BUY },              // inside the lease's range, not in the universe
    { domain: 'elsewhere.org', ...BUY },
  ];
  assert.deepEqual(sweep.applyListingResults(db, { worker: 'office', leaseId: mine.leaseId, results, clock: now }), { ok: false, error: 'unknown-lease' });
  assert.deepEqual(sweep.applyListingResults(db, { worker: 'mini', leaseId: 999, results, clock: now }), { ok: false, error: 'unknown-lease' });
  const applied = sweep.applyListingResults(db, { worker: 'mini', leaseId: mine.leaseId, results, clock: now });
  assert.equal(applied.accepted, 4);
  assert.equal(applied.rejected, 5);
  assert.equal(row(db, 'name000.com').state, sweep.S_BUY_NOW, 'the first report of a name stands');
  assert.equal(row(db, theirs.names[0]).state, sweep.S_UNSEEN);
  assert.equal(row(db, 'name035.com').state, sweep.S_UNSEEN);
  assert.equal(row(db, 'name0005.com'), undefined);
  assert.equal(row(db, 'elsewhere.org'), undefined);
  assert.equal(meta(db, 'pass_checked'), '4');
  // A lease is reported once.
  assert.deepEqual(sweep.applyListingResults(db, { worker: 'mini', leaseId: mine.leaseId, results: answers(mine.names, GONE), clock: now }), { ok: false, error: 'unknown-lease' });
  assert.equal(row(db, 'name001.com').state, sweep.S_BUY_NOW);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.FLIPS_TABLE}`).get().n, 0);
});

test('a mostly unreadable remote report writes nothing, hands its names back, and the worker gets a small lease until it reads cleanly', () => {
  const names = seq(400);
  const db = buildDb(names);
  let now = T0;
  const clock = () => now;
  const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 200, clock });
  const results = answers(lease.names, BUY).map((r, i) => (i % 4 ? { domain: r.domain, state: 'unknown', code: null } : r));
  const applied = sweep.applyListingResults(db, { worker: 'mini', leaseId: lease.leaseId, results, clock });
  assert.equal(applied.blocked, true);
  assert.equal(applied.checked, 0);
  assert.equal(row(db, 'name000.com').state, sweep.S_UNSEEN);
  assert.equal(meta(db, 'cursor'), '', 'nobody took names after it: the cursor steps back and they are read next');
  assert.equal(leases(db).length, 0);
  assert.equal(sweep.listingSweepStatus(db, now).remoteWorkers[0].blocked, true);
  assert.equal(sweep.listingSweepStatus(db, now).blocked, null, 'the lane itself is not blocked: the cloud reads on');

  const small = sweep.claimListingBatch(db, { worker: 'mini', count: 200, clock });
  assert.equal(small.names.length, sweep.DEFAULTS.blockedLease);
  assert.equal(sweep.claimListingBatch(db, { worker: 'office', count: 200, clock }).names.length, 200, 'another worker is not held back');
  assert.equal(sweep.applyListingResults(db, { worker: 'mini', leaseId: small.leaseId, results: answers(small.names, BUY), clock }).checked, 100);
  assert.equal(sweep.listingSweepStatus(db, now).remoteWorkers.find(w => w.worker === 'mini').blocked, false);
  assert.equal(sweep.claimListingBatch(db, { worker: 'mini', count: 50, clock }).names.length, 50);

  // Names taken after a blocked lease: it cannot step the cursor back, so its names wait for the next pass.
  const db2 = buildDb(names);
  const blockedLease = sweep.claimListingBatch(db2, { worker: 'mini', count: 100, clock });
  sweep.claimListingBatch(db2, { worker: 'office', count: 100, clock });
  sweep.applyListingResults(db2, { worker: 'mini', leaseId: blockedLease.leaseId, results: blockedLease.names.map(domain => ({ domain, state: 'unknown', code: null })), clock });
  assert.equal(meta(db2, 'cursor'), 'name199.com');
  assert.equal(meta(db2, 'pass_abandoned'), '100');
  now += MIN;
});

test('an in-cloud sweep the front refuses takes small batches until it reads cleanly, so it does not use up names other checkers could read', async () => {
  const names = seq(900);
  const db = buildDb(names);
  const t = { now: T0, listings: {} };
  const refused = { state: 'unknown', code: null, status: 0, error: 'ECONNRESET' };
  for (const n of names) t.listings[n] = refused;
  const c = cloud(db, t);
  const blocked = await c.run({ batch: 300 });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockedBatches, sweep.DEFAULTS.maxBlockedBatches);
  assert.equal(meta(db, 'cursor'), '', 'alone on the pass, every refused batch is handed back');
  // A remote worker is on the pass now; the cloud is still refused.
  const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 200, clock: () => t.now });
  c.asked.length = 0;
  t.now += MIN;
  await c.run({ batch: 300, maxBlockedBatches: 1 });
  assert.equal(new Set(c.asked).size, sweep.DEFAULTS.blockedLease, 'a small batch, not a full one');
  // The front lets the cloud back in: one clean small batch, then full batches again.
  for (const n of names) t.listings[n] = BUY;
  c.asked.length = 0;
  t.now += MIN;
  const clean = await c.run({ batch: 300 });
  assert.equal(clean.blocked, false);
  assert.deepEqual(c.asked.slice(0, 101), names.slice(200, 301), 'the small batch first, then on from there');
  assert.equal(sweep.listingSweepStatus(db, t.now).blocked, null);
  assert.equal(sweep.applyListingResults(db, { worker: 'mini', leaseId: lease.leaseId, results: answers(lease.names, BUY), clock: () => t.now }).checked, 200);
  assert.equal(sweep.claimListingBatch(db, { worker: 'mini', count: 10, clock: () => t.now }).passCompleted, true);
  assert.deepEqual(sweep.listingSweepStatus(db, t.now).lastPass.workers, { cloud: 700, mini: 200 });
  assert.equal(sweep.listingSweepStatus(db, t.now).lastPass.abandoned, 0);
});

test('a name that left Afternic nameservers is dropped when its batch is claimed and is never handed out', () => {
  const db = buildDb(['gone.com', 'kept.com', 'other.net']);
  db.prepare(`UPDATE ${sweep.TABLE} SET uday = uday - 1 WHERE domain = 'gone.com'`).run();
  db.prepare(`INSERT INTO ${sweep.FLIPS_TABLE}(domain, status, listed_state, listed_at, first_unlisted_at, updated_at) VALUES ('gone.com', 'pending-confirm', 1, 1, 2, 2)`).run();
  const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 10, clock: () => T0, zones: new Set(['com']) });
  assert.deepEqual(lease.names, ['kept.com']);
  assert.equal(lease.dropped, 2);
  assert.equal(row(db, 'gone.com'), undefined);
  assert.equal(row(db, 'other.net'), undefined);
  assert.equal(flip(db, 'gone.com').status, 'left');
});

test('the lane reports its remote workers (who, last seen, names a minute) and the rate of every address together', () => {
  const names = seq(3000);
  const db = buildDb(names);
  let now = T0;
  const clock = () => now;
  for (let i = 0; i < 6; i += 1) {
    const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 500, concurrency: 256, clock });
    now += 20000;
    sweep.applyListingResults(db, { worker: 'mini', leaseId: lease.leaseId, results: answers(lease.names, BUY), concurrency: 240, clock });
  }
  sweep.recordRun(db, { perMinute: 18000, unknownCodes: {} }, now);
  const status = sweep.listingSweepStatus(db, now);
  assert.deepEqual(status.remoteWorkers, [{ worker: 'mini', lastSeenAt: iso(now), namesPerMinute: 1500, names: 3000, concurrency: 240, blocked: false, degraded: false, active: true }]);
  assert.equal(status.cloudNamesPerMinute, 18000);
  assert.equal(status.namesPerMinute, 19500);
  const check = at => freshness.evaluateFreshness({ now: iso(at), listingSweep: sweep.listingSweepStatus(db, at) }, { now: iso(at) }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(check(now).status, 'ok');
  assert.match(check(now).detail, /, 19500 names\/min \(cloud 18000 \+ mini 1500\), universe /);

  // A worker that has gone quiet adds nothing to the rate; the cloud's own number stands.
  const later = now + sweep.DEFAULTS.workerActiveMs + 1000;
  const quiet = sweep.listingSweepStatus(db, later);
  assert.equal(quiet.remoteWorkers[0].active, false);
  assert.equal(quiet.namesPerMinute, 18000);
  assert.match(check(later).detail, /, 18000 names\/min, universe /);
});

// ── the endpoints ─────────────────────────────────────────────────────────

async function serve(db, options = {}) {
  const app = express();
  const state = { ready: true, jobs: 0, hold: null, fail: false };
  remote.registerListingSweepRemoteRoutes(app, {
    parseBody: express.json({ limit: remote.BODY_LIMIT }),
    ready: () => { if (!state.ready) throw new Error('migration pending'); },
    runJob: async request => {
      state.jobs += 1;
      if (state.hold) await state.hold;
      if (state.fail) return { ok: false, error: 'database is locked' };
      return { ok: true, result: JSON.parse(JSON.stringify(remote.remoteExchange(db, JSON.parse(JSON.stringify(request))))) };
    },
    ...options,
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => {
    const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() };
  };
  return { base, post, state, close: () => new Promise(resolve => server.close(resolve)) };
}

test('the two endpoints: a lease, then its results (and the next lease in the same request)', async () => {
  const names = seq(30);
  const db = buildDb(names);
  const s = await serve(db);
  try {
    const lease = await s.post(remote.LEASE_PATH, { worker: 'Mini', count: 10, concurrency: 256 });
    assert.equal(lease.status, 200);
    assert.deepEqual(lease.body.lease.names, names.slice(0, 10));
    const done = await s.post(remote.RESULTS_PATH, { worker: 'mini', leaseId: lease.body.lease.leaseId, results: answers(names.slice(0, 10), OFFER), claim: 15 });
    assert.equal(done.status, 200);
    assert.equal(done.body.report.checked, 10);
    assert.deepEqual(done.body.lease.names, names.slice(10, 25));
    assert.equal(row(db, 'name004.com').state, sweep.S_MAKE_OFFER);
    assert.equal(sweep.listingSweepStatus(db).remoteWorkers[0].worker, 'mini');

    // Refused: a lease this worker does not hold, names it was not given.
    const again = await s.post(remote.RESULTS_PATH, { worker: 'mini', leaseId: lease.body.lease.leaseId, results: answers(names.slice(0, 10), GONE) });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'unknown-lease');
    assert.equal(row(db, 'name004.com').state, sweep.S_MAKE_OFFER);
    const stray = await s.post(remote.RESULTS_PATH, { worker: 'mini', leaseId: done.body.lease.leaseId, results: [...answers(['name010.com'], BUY), ...answers(['name029.com', 'nowhere.com'], BUY)] });
    assert.equal(stray.status, 200);
    assert.equal(stray.body.report.accepted, 1);
    assert.equal(stray.body.report.rejected, 2);
    assert.equal(row(db, 'name029.com').state, sweep.S_UNSEEN);

    // Malformed requests never reach the database.
    const jobs = s.state.jobs;
    for (const [route, body] of [
      [remote.LEASE_PATH, {}], [remote.LEASE_PATH, { worker: 'cloud' }], [remote.LEASE_PATH, { worker: 'bad name!' }],
      [remote.RESULTS_PATH, { worker: 'mini', results: [] }], [remote.RESULTS_PATH, { worker: 'mini', leaseId: 1, results: 'x' }],
      [remote.RESULTS_PATH, { worker: 'mini', leaseId: 1, results: [{ state: 'unlisted' }] }],
      [remote.RESULTS_PATH, { worker: 'mini', leaseId: 1, results: Array.from({ length: sweep.DEFAULTS.maxLease + 1 }, () => ({ domain: 'a.com' })) }],
    ]) assert.equal((await s.post(route, body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(s.state.jobs, jobs);

    // The end of the pass through the endpoint.
    const rest = await s.post(remote.LEASE_PATH, { worker: 'mini', count: 100 });
    assert.deepEqual(rest.body.lease.names, names.slice(25));
    assert.equal((await s.post(remote.LEASE_PATH, { worker: 'mini', count: 100 })).body.lease.draining, true);
    await s.post(remote.RESULTS_PATH, { worker: 'mini', leaseId: rest.body.lease.leaseId, results: answers(names.slice(25), BUY) });
    assert.equal((await s.post(remote.LEASE_PATH, { worker: 'mini', count: 100 })).body.lease.passCompleted, true);
  } finally { await s.close(); }
});

test('the endpoints ask a worker to come back while the server is not ready, busy, or failing; nothing is handed out', async () => {
  const db = buildDb(seq(10));
  const s = await serve(db, { maxInFlight: 1 });
  try {
    s.state.ready = false;
    const booting = await s.post(remote.LEASE_PATH, { worker: 'mini', count: 5 });
    assert.equal(booting.status, 503);
    assert.equal(booting.retryAfter, '60');
    assert.equal(booting.body.retryAfterMs, 60000);
    assert.equal(s.state.jobs, 0);
    s.state.ready = true;

    s.state.fail = true;
    const failing = await s.post(remote.LEASE_PATH, { worker: 'mini', count: 5 });
    assert.equal(failing.status, 503);
    assert.match(failing.body.detail, /database is locked/);
    s.state.fail = false;

    let release;
    s.state.hold = new Promise(resolve => { release = resolve; });
    const slow = s.post(remote.LEASE_PATH, { worker: 'mini', count: 5 });
    while (s.state.jobs < 2) await new Promise(resolve => setTimeout(resolve, 5));
    const busy = await s.post(remote.LEASE_PATH, { worker: 'office', count: 5 });
    assert.equal(busy.status, 429);
    release();
    assert.equal((await slow).status, 200);
    assert.equal(meta(db, 'cursor'), 'name004.com', 'only the exchange that ran moved the cursor');

    const off = await serve(db, { enabled: false });
    try { assert.equal((await off.post(remote.LEASE_PATH, { worker: 'mini' })).status, 503); } finally { await off.close(); }
  } finally { await s.close(); }
});

test('the endpoints are token-protected like the other agent writes, parse their own larger body, and never touch the database on the main thread', () => {
  for (const route of [remote.LEASE_PATH, remote.RESULTS_PATH]) {
    assert.ok(AGENT_TOKEN_POST_PATHS.includes(route), `${route} is admitted with the agent token`);
    assert.ok(!UNIVERSE_TOKEN_POST_PATHS.includes(route), 'the universe-import token does not open it');
  }
  assert.deepEqual([...remote.LISTING_REMOTE_BODY_PATHS], [remote.LEASE_PATH, remote.RESULTS_PATH]);
  const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const at = index.indexOf('registerListingSweepRemoteRoutes(app');
  assert.ok(at > index.indexOf('app.use(requireAuth);'), 'registered behind the auth gate');
  const block = index.slice(at, index.indexOf('});', at));
  assert.match(block, /runDbJob\('sale-watch-listing-remote'/);
  assert.match(block, /assertMigrationReady/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'server', 'sale-watch-listing-remote.js'), 'utf8'), /require\('better-sqlite3'\)/);
  // One implementation: the in-cloud sweep saves through the same two functions the endpoints use.
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'sale-watch-listing-sweep.js'), 'utf8');
  const run = source.slice(source.indexOf('async function runListingSweep'), source.indexOf('// ── repair of 2026-12-02'));
  assert.match(run, /claimListingBatch\(db/);
  assert.match(run, /applyListingResults\(db/);
  assert.doesNotMatch(run, /db\.prepare\(|UPDATE |INSERT /);
});

test('an exchange runs in a child process with its own connection; the report reaches it as a message, not a command line', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-remote-'));
  const file = path.join(dir, 'sale_watch.db');
  const names = seq(3000);
  const db = seed(new Database(file), names);
  recon.configureSaleWatchDb(db);
  let listing = null;
  try {
    const { runDbJob } = require('../server/db-jobs');
    const run = request => runDbJob('sale-watch-listing-remote', { args: { saleWatchDbPath: file }, input: { request }, timeoutMs: 60000 });
    // Before the lane's tables are in their own database an exchange is refused (the worker comes back): it never does the copy itself.
    const early = await run({ worker: 'mini', claim: 10 });
    assert.equal(early.ok, false);
    assert.match(early.error, /not been moved to its own database yet/);
    listing = sweep.openListingDb(file, { move: true });
    const [a, b] = await Promise.all([run({ worker: 'mini', claim: 1500 }), run({ worker: 'mini', claim: 1500 })]);
    assert.equal(a.ok, true, a.error);
    assert.equal(b.ok, true, b.error);
    const got = [...a.result.lease.names, ...b.result.lease.names].sort();
    assert.deepEqual(got, [...names].sort(), 'two exchanges at once are two leases, never one shared answer');
    // 1,500 results are well past what a command line holds.
    const results = answers(a.result.lease.names, GONE).map((r, i) => (i % 3 ? r : { domain: r.domain, ...BUY }));
    assert.ok(JSON.stringify(results).length > 80000);
    const done = await run({ worker: 'mini', report: { leaseId: a.result.lease.leaseId, results }, claim: 10 });
    assert.equal(done.ok, true, done.error);
    assert.equal(done.result.report.checked, 1500);
    assert.equal(done.result.lease.draining, true);
    assert.equal(listing.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_UNLISTED}`).get().n, 1000);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_UNLISTED}`).get().n, 0, 'nothing is written to sale_watch.db');

    // sale_watch.db held by a writer for as long as it likes (the probe wave's ingest): the pass does not wait.
    const wave = new Database(file);
    wave.exec('BEGIN IMMEDIATE');
    try {
      const t0 = Date.now();
      const busy = await run({ worker: 'mini', report: { leaseId: b.result.lease.leaseId, results: answers(b.result.lease.names, BUY) }, claim: 10 });
      assert.equal(busy.ok, true, busy.error);
      assert.equal(busy.result.report.checked, 1500);
      assert.equal(busy.result.lease.passCompleted, true);
      assert.ok(Date.now() - t0 < 10000, `an exchange under a held sale_watch.db took ${Date.now() - t0} ms`);
    } finally { wave.exec('ROLLBACK'); wave.close(); }
  } finally {
    if (listing) listing.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── degraded answers ──────────────────────────────────────────────────────

test('an address the front answers "not listed" for everything is recognised by its control names: nothing it reports is saved', async () => {
  const names = seq(400);
  const db = buildDb(names);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, BUY])) };
  const c = cloud(db, t);
  await c.run(); // pass 1, in the cloud: every name listed
  const before = db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all();

  // Pass 2: the lease carries control names, stored as listed, from elsewhere in the universe.
  t.now = T0 + 2 * HOUR;
  const clock = () => t.now;
  const lease = sweep.claimListingBatch(db, { worker: 'mini', count: 200, clock, random: () => 0.99 });
  assert.equal(lease.control.length, sweep.DEFAULTS.controlNames);
  assert.ok(lease.control.every(name => row(db, name).state === sweep.S_BUY_NOW));
  // The worker's address is degraded: every name, and every control name, reads "not listed".
  const degraded = sweep.applyListingResults(db, { worker: 'mini', leaseId: lease.leaseId, results: answers(lease.names, GONE), control: answers(lease.control, GONE), clock });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.blocked, true);
  assert.equal(degraded.degraded, true);
  assert.deepEqual(degraded.control, { read: 16, unlisted: 16 });
  assert.deepEqual(db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all(), before, 'no state changed');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.FLIPS_TABLE}`).get().n, 0, 'no flip opened');
  assert.equal(meta(db, 'cursor'), '', 'the names were handed back');
  const status = sweep.listingSweepStatus(db, t.now);
  assert.equal(status.remoteWorkers[0].degraded, true);
  assert.equal(status.blocked, null, 'the lane itself is not blocked: the cloud reads on');
  sweep.recordRun(db, { perMinute: 15000, unknownCodes: {} }, t.now);
  const check = freshness.evaluateFreshness({ now: iso(t.now), listingSweep: sweep.listingSweepStatus(db, t.now) }, { now: iso(t.now) }).checks.find(x => x.name === 'listing-sweep');
  assert.match(check.detail, /\(cloud 15000 \+ mini 0 degraded\)/);
  // Until it reads truthfully again the worker gets a small lease.
  const probe = sweep.claimListingBatch(db, { worker: 'mini', count: 200, clock });
  assert.equal(probe.names.length, sweep.DEFAULTS.blockedLease);

  // A real mass unlisting is not mistaken for it: the lease's names read "not listed", the control names still listed.
  const real = sweep.applyListingResults(db, { worker: 'mini', leaseId: probe.leaseId, results: answers(probe.names, GONE), control: answers(probe.control, BUY), clock });
  assert.equal(real.blocked, false);
  assert.equal(real.opened, 100, 'every one of them opens a flip; the cloud decides each on its second check');
  assert.equal(sweep.listingSweepStatus(db, t.now).remoteWorkers[0].degraded, false);

  // One or two control names really unlisted since they were stored changes nothing; an unreadable or unknown control name does not count.
  const next = sweep.claimListingBatch(db, { worker: 'mini', count: 50, clock });
  const control = answers(next.control, BUY);
  control[0] = { domain: control[0].domain, ...GONE };
  control[1] = { domain: control[1].domain, ...GONE };
  control[2] = { domain: control[2].domain, state: 'unknown', code: null };
  control.push({ domain: 'not-in-the-universe.com', ...GONE }, { domain: probe.names[0], ...GONE }, { domain: control[0].domain, ...GONE }); // not in the universe, not stored as listed, named twice
  const fine = sweep.applyListingResults(db, { worker: 'mini', leaseId: next.leaseId, results: answers(next.names, BUY), control, clock });
  assert.equal(fine.blocked, false);
  assert.equal(fine.checked, 50);
});

test('with no control to read (nothing stored as listed yet) a report that is nearly all "not listed" is refused', () => {
  const names = seq(300);
  const db = buildDb(names);
  const clock = () => T0;
  const first = sweep.claimListingBatch(db, { worker: 'mini', count: 100, clock });
  assert.deepEqual(first.control, [], 'a universe never read has no listed name to offer');
  const all = sweep.applyListingResults(db, { worker: 'mini', leaseId: first.leaseId, results: answers(first.names, GONE), clock });
  assert.equal(all.degraded, true);
  assert.equal(row(db, 'name000.com').state, sweep.S_UNSEEN);
  sweep.claimListingBatch(db, { worker: 'office', count: 100, clock }); // the first hundred again
  const second = sweep.claimListingBatch(db, { worker: 'office', count: 100, clock });
  // The usual mix (a third not listed) is taken.
  const mixed = sweep.applyListingResults(db, { worker: 'office', leaseId: second.leaseId, results: answers(second.names, BUY).map((r, i) => (i % 3 ? r : { domain: r.domain, ...GONE })), clock });
  assert.equal(mixed.blocked, false);
  assert.equal(mixed.checked, 100);
});

test('the in-cloud sweep refuses its own degraded answers the same way and reports it in health', async () => {
  const names = seq(120);
  const db = buildDb(names);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, OFFER])) };
  const c = cloud(db, t);
  await c.run({ controlNames: 16 });
  const before = db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all();
  t.now = T0 + 3 * HOUR;
  for (const n of names) t.listings[n] = { ...GONE, status: 307 };
  const run = await c.run({ controlNames: 16 });
  assert.equal(run.blocked, true);
  assert.equal(run.checked, 0);
  assert.equal(run.opened, 0);
  assert.equal(run.blockedBatches, sweep.DEFAULTS.maxBlockedBatches);
  assert.deepEqual(db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all(), before);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.FLIPS_TABLE}`).get().n, 0);
  sweep.recordRun(db, run, t.now);
  const status = sweep.listingSweepStatus(db, t.now);
  assert.match(status.blocked.reason, /^answers degraded/);
  assert.deepEqual(status.blocked.control, { read: 16, unlisted: 16 });
  const check = freshness.evaluateFreshness({ now: iso(t.now), listingSweep: status }, { now: iso(t.now) }).checks.find(x => x.name === 'listing-sweep');
  assert.equal(check.status, 'degraded');
  assert.match(check.detail, /^blocked: answers degraded/);
  // The front answers truthfully again: the same names are read and saved.
  t.now = T0 + 4 * HOUR;
  for (const n of names) t.listings[n] = OFFER;
  t.listings['name050.com'] = GONE;
  const clean = await c.run({ controlNames: 16 });
  assert.equal(clean.blocked, false);
  assert.equal(clean.opened, 1);
  assert.equal(sweep.listingSweepStatus(db, t.now).blocked, null);
});

test('the repair of 2026-12-02 undoes every "not listed" read of the degraded window and nothing else', () => {
  const db = buildDb([]);
  const uday = Math.floor(T0 / DAY);
  const FROM = Date.parse('2026-12-01T23:30:00Z');
  const TO = Date.parse('2026-12-02T00:34:00Z');
  const put = db.prepare(`INSERT INTO ${sweep.TABLE}(domain, uday, state, checked_at, listed_at, listed_state) VALUES (?, ${uday}, ?, ?, ?, ?)`);
  const listedAt = Date.parse('2026-12-01T19:30:00Z');
  put.run('was-listed-buy.com', sweep.S_UNLISTED, FROM + HOUR / 2, listedAt, sweep.S_BUY_NOW);     // listed at 19:30, "not listed" in the window, flip open
  put.run('was-listed-offer.com', sweep.S_UNLISTED, TO - 1000, listedAt, sweep.S_MAKE_OFFER);
  put.run('never-seen.com', sweep.S_UNLISTED, FROM + 1000, null, null);                              // first read was in the window
  put.run('unlisted-before.com', sweep.S_UNLISTED, FROM - 1000, null, null);                         // read by the cloud before: stands
  put.run('unlisted-after.com', sweep.S_UNLISTED, TO + 1000, null, null);                            // read by the cloud after the worker stopped: stands
  put.run('listed-in-window.com', sweep.S_MAKE_OFFER, FROM + 5000, FROM + 5000, sweep.S_MAKE_OFFER); // a degraded answer never says listed: stands
  put.run('unread.com', sweep.S_UNSEEN, 0, null, null);
  put.run('reread-unlisted.com', sweep.S_UNLISTED, TO + 20 * MIN, listedAt, sweep.S_BUY_NOW);          // flipped in the window, read "not listed" again by the cloud since: a real flip
  const flipPut = db.prepare(`INSERT INTO ${sweep.FLIPS_TABLE}(domain, status, listed_state, listed_at, first_unlisted_at, confirmed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  flipPut.run('was-listed-buy.com', 'pending-confirm', sweep.S_BUY_NOW, listedAt, FROM + HOUR / 2, null, FROM + HOUR / 2);
  flipPut.run('was-listed-offer.com', 'pending-confirm', sweep.S_MAKE_OFFER, listedAt, TO - 1000, null, TO - 1000);
  flipPut.run('reread-unlisted.com', 'pending-confirm', sweep.S_BUY_NOW, listedAt, FROM + 2000, null, FROM + 2000);
  flipPut.run('real-later.com', 'pending-confirm', sweep.S_BUY_NOW, listedAt, TO + HOUR, null, TO + HOUR);
  flipPut.run('real-earlier.com', 'pending-registry', sweep.S_BUY_NOW, listedAt, FROM - HOUR, FROM, FROM);
  const set = db.prepare(`INSERT INTO ${sweep.META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  set.run('pass_completed_at', '2026-12-02T00:31:34.209Z');
  set.run('last_pass', JSON.stringify({ names: 5130106 }));
  set.run('cursor', '8therapy.com');

  const done = sweep.repairDegradedReads(db, { chunk: 2, clock: () => TO + HOUR });
  assert.deepEqual(done, { relisted: 2, unseen: 1, flipsDeleted: 2, passCleared: true });
  assert.deepEqual(row(db, 'was-listed-buy.com'), { domain: 'was-listed-buy.com', uday, state: sweep.S_BUY_NOW, checked_at: listedAt, listed_at: listedAt, listed_state: sweep.S_BUY_NOW });
  assert.equal(row(db, 'was-listed-offer.com').state, sweep.S_MAKE_OFFER);
  assert.deepEqual(row(db, 'never-seen.com'), { domain: 'never-seen.com', uday, state: sweep.S_UNSEEN, checked_at: 0, listed_at: null, listed_state: null });
  assert.equal(row(db, 'unlisted-before.com').state, sweep.S_UNLISTED);
  assert.equal(row(db, 'unlisted-after.com').state, sweep.S_UNLISTED);
  assert.equal(row(db, 'listed-in-window.com').state, sweep.S_MAKE_OFFER);
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.FLIPS_TABLE} ORDER BY domain`).all().map(r => r.domain), ['real-earlier.com', 'real-later.com', 'reread-unlisted.com']);
  assert.equal(row(db, 'reread-unlisted.com').state, sweep.S_UNLISTED);
  assert.equal(meta(db, 'pass_completed_at'), null);
  assert.equal(meta(db, 'cursor'), '8therapy.com', 'the pass under way goes on');
  const status = sweep.listingSweepStatus(db, TO + HOUR);
  assert.equal(status.lastFullPassAt, null, 'the pass that completed on degraded answers is not a pass');
  assert.equal(status.lastPass, null);
  assert.equal(status.repair.relisted, 2);
  // Once.
  db.prepare(`UPDATE ${sweep.TABLE} SET state = ${sweep.S_UNLISTED}, checked_at = ? WHERE domain = 'unread.com'`).run(FROM + 10);
  assert.equal(sweep.repairDegradedReads(db), null);
  assert.equal(row(db, 'unread.com').state, sweep.S_UNLISTED);
});

// ── the lane's own database ───────────────────────────────────────────────

test('the lane keeps its tables in its own database: moved out of sale_watch.db once, with the pass exactly where it was', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-store-'));
  const file = path.join(dir, 'sale_watch.db');
  const names = [...seq(40), 'north.ai', 'south.ai', 'other.xyz', 'another.net'];
  const old = seed(new Database(file), names);
  recon.configureSaleWatchDb(old);
  const t = { now: T0, listings: Object.fromEntries(names.map(n => [n, BUY])), registry: {} };
  try {
    // The lane ran in sale_watch.db for a while: states, a cursor mid-pass, an open flip.
    const before = cloud(old, t);
    await before.run({ zones: null });
    t.now = T0 + 2 * HOUR;
    t.listings['name005.com'] = GONE;
    await sweep.runListingSweep(old, { client: before.client, clock: () => t.now + (before.asked.length >= 54 ? 10 * MIN : 0), budgetMs: 60000, batch: 10, zones: null, controlNames: 0, sleep: async () => {} });
    assert.equal(meta(old, 'cursor'), 'name008.com');
    assert.equal(flip(old, 'name005.com').status, 'pending-confirm');

    const store = sweep.openListingDb(file, { move: true, zones: new Set(['com', 'ai']), clock: () => t.now });
    try {
      assert.equal(path.basename(store.name), 'sale_watch_listing.db');
      assert.deepEqual(JSON.parse(meta(store, 'store_moved')), { rows: 42, skipped: 2, flips: 1, meta: old.prepare(`SELECT COUNT(*) AS n FROM ${sweep.META_TABLE}`).get().n });
      assert.deepEqual(store.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all(), old.prepare(`SELECT * FROM ${sweep.TABLE} WHERE domain NOT IN ('other.xyz', 'another.net') ORDER BY domain`).all(), 'every listing state came along; zones the lane does not sweep stay behind');
      assert.deepEqual(flip(store, 'name005.com'), flip(old, 'name005.com'));
      assert.equal(meta(store, 'cursor'), 'name008.com');
      assert.equal(meta(store, 'universe_day'), '2026-12-01');
      assert.equal(meta(store, 'pass_started_at'), meta(old, 'pass_started_at'));

      // Moved once: a later open copies nothing, whatever sale_watch.db still holds.
      old.prepare(`UPDATE ${sweep.TABLE} SET state = 0`).run();
      const again = sweep.openListingDb(file, { move: true });
      assert.equal(again.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_BUY_NOW}`).get().n, 41);
      again.close();
      const quick = sweep.openListingDb(file);
      assert.ok(quick, 'once moved, a quick open (a remote exchange) gets the store');
      quick.close();

      // The sweep goes on from the cursor in its own database; a sale is written to sale_watch.db, where the ledger reads it.
      const c = cloud(store, t);
      t.now = T0 + 5 * HOUR;
      t.registry['name005.com'] = { events: [{ action: 'registration', date: '2018-07-08T10:00:00Z' }, { action: 'last changed', date: iso(T0 + 2 * HOUR) }, { action: 'expiration', date: '2027-07-08T10:00:00Z' }], statuses: [], registrar: 'GoDaddy.com, LLC', checkedAt: iso(t.now) };
      const run = await c.run({ ledgerDb: old, zones: new Set(['com', 'ai']) });
      assert.equal(run.flips.sold, 1);
      assert.equal(run.passCompleted, true);
      assert.deepEqual(c.asked.filter(n => n !== 'name005.com').sort(), [...names.slice(9, 40), 'north.ai', 'south.ai'].sort(), 'the pass resumed after the cursor it was moved with');
      assert.equal(flip(store, 'name005.com').status, 'sold');
      assert.equal(old.prepare(`SELECT COUNT(*) AS n FROM ${sweep.SALES_TABLE}`).get().n, 1);
      assert.equal(store.prepare(`SELECT COUNT(*) AS n FROM ${sweep.SALES_TABLE}`).get().n, 0);
      assert.equal(sweep.listingSale(old, 'name005.com').day, iso(T0 + 2 * HOUR).slice(0, 10));
      assert.equal(ledger.readLedgerDaily(old, { scope: 'ledger', window: '30', verdict: 'sold', to: iso(t.now).slice(0, 10), now: t.now }).days.flatMap(d => d.rows).filter(r => r.domain === 'name005.com').length, 1);

      // Health is read through sale_watch.db as before, and follows the lane to its own file.
      sweep.recordRun(store, run, t.now);
      const status = sweep.listingSweepStatus(old, t.now);
      assert.deepEqual(status.store, { ownFile: true, movedAt: iso(T0 + 2 * HOUR) });
      assert.equal(status.lastFullPassAt, iso(t.now));
      assert.equal(status.salesFound, 1);
      assert.equal(status.lastRunAt, iso(t.now));
    } finally { store.close(); }
  } finally {
    old.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a deployment where the lane never ran starts in its own database with nothing to move', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-store-new-'));
  const file = path.join(dir, 'sale_watch.db');
  try {
    assert.equal(sweep.openListingDb(file), null, 'not moved yet: a quick open gets nothing');
    const store = sweep.openListingDb(file, { move: true });
    assert.deepEqual(JSON.parse(meta(store, 'store_moved')), { rows: 0, skipped: 0, flips: 0, meta: 0 });
    assert.deepEqual(sweep.claimListingBatch(store, { worker: 'mini', count: 5 }), { idle: 'no-universe' });
    store.close();
    assert.equal(fs.existsSync(file), false, 'sale_watch.db is not created by the lane');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── the standing pool of checks ───────────────────────────────────────────

test('the check pool keeps every connection reading: a slow name holds one connection, not the names behind it', async () => {
  const names = seq(600);
  let inFlight = 0;
  let most = 0;
  const calls = new Map();
  const moves = [];
  const client = {
    concurrency: 20,
    async check(domain) {
      inFlight += 1; most = Math.max(most, inFlight);
      calls.set(domain, (calls.get(domain) || 0) + 1);
      // One name's handshake is dropped (it answers only after everything else); one is reset once; one stays refused.
      await new Promise(resolve => setTimeout(resolve, domain === 'name003.com' ? 150 : 1));
      inFlight -= 1;
      if (domain === 'name010.com' && calls.get(domain) === 1) return { state: 'unknown', code: null, status: 0, error: 'ECONNRESET' };
      if (domain === 'name011.com') return { state: 'unknown', code: null, status: 0, error: 'ECONNRESET' };
      return { ...BUY, status: 302 };
    },
    recover() { moves.push('recover'); }, ease() { moves.push('ease'); this.concurrency = 15; },
  };
  const pool = sweep.createCheckPool(client, { rampMs: 1 });
  const order = [];
  const first = pool.add(names.slice(0, 300)).then(r => { order.push('first'); return r; });
  const second = pool.add(names.slice(300)).then(r => { order.push('second'); return r; });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(order, ['second', 'first'], 'the second job finished while the first still waited on its slow name');
  assert.ok(most <= 20, `never more in flight than the client holds connections (${most})`);
  assert.equal(a.results.length, 300);
  assert.deepEqual(a.results[3], { ...BUY, status: 302 }, 'answers stay in the order of the names');
  assert.equal(calls.get('name010.com'), 2, 'a refused name is read once more');
  assert.equal(a.results[10].code, 'TDFS_BINNS');
  assert.equal(calls.get('name011.com'), 2);
  assert.equal(a.results[11].error, 'ECONNRESET');
  assert.equal(a.unreadable, 1);
  assert.equal(b.unreadable, 0);
  assert.equal(pool.done, 600);
  assert.deepEqual(moves.sort(), ['recover'], 'a clean job recovers; two refusals in 300 names (under 2%) change nothing');

  // More than 2% of a job refused is the front's ceiling: the client eases and the pool closes slots to match.
  moves.length = 0;
  const refusing = { concurrency: 20, async check(domain) { await new Promise(resolve => setImmediate(resolve)); return Number(domain.slice(4, 7)) % 10 === 0 ? { state: 'unknown', code: null, status: 0, error: 'ECONNRESET' } : { ...GONE, status: 302 }; }, recover() { moves.push('recover'); }, ease() { moves.push('ease'); this.concurrency = 15; } };
  const eased = sweep.createCheckPool(refusing, { rampMs: 1 });
  const c = await eased.add(names.slice(0, 200));
  assert.equal(c.unreadable, 20);
  assert.deepEqual(moves, ['ease']);
  const d = eased.add(names.slice(200, 400));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(eased.active <= 15, `slots follow the client down (${eased.active})`);
  await d;
});

// ── the worker ────────────────────────────────────────────────────────────

test('the worker loops lease, check, report until told to stop, and backs off while the server restarts', async () => {
  const { runWorker, workerConfig } = await import('../bin/listing-sweep-worker.mjs');
  const names = seq(1200);
  const db = buildDb(names);
  const s = await serve(db);
  const checked = [];
  const client = {
    concurrency: 16, front: null,
    async ensureFront(candidates) { this.front = { addresses: ['192.0.2.1'], servername: candidates[0] }; return this.front; },
    async check(domain) { checked.push(domain); return domain === 'name007.com' ? { state: 'unknown', code: 'TDFS_NEW', status: 302 } : (domain.endsWith('5.com') ? GONE : BUY); },
    recover() { return this.concurrency; }, ease() { return this.concurrency; }, halve() { return this.concurrency; }, close() {},
  };
  const signal = { aborted: false };
  const lines = [];
  let calls = 0;
  let outages = 0;
  let readInPass = 0;
  let controlHanded = 0;
  const seenToken = new Set();
  const fetchThrough = async (url, init) => {
    calls += 1;
    seenToken.add(init.headers['X-DomainScout-Token']);
    // The server restarts twice mid-pass: once refusing connections, once answering 503.
    if (calls === 3) { outages += 1; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }
    if (calls === 6) { outages += 1; return new Response(JSON.stringify({ error: 'sale_watch.db is not ready yet (boot schema check)', retryAfterMs: 60000 }), { status: 503, headers: { 'Content-Type': 'application/json' } }); }
    const res = await fetch(url, init);
    const text = await res.text();
    // The pass is done: the worker is told to stop (it still reads whatever it had already taken of the next pass).
    if (text.includes('"passCompleted":true') && !signal.aborted) { signal.aborted = true; readInPass = checked.length; }
    try { const lease = JSON.parse(text).lease; if (lease && Array.isArray(lease.control)) controlHanded += lease.control.length; } catch (_) { /* not a lease */ }
    return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } });
  };
  const naps = [];
  let ahead = 0; // sleeping moves the worker's clock, so a 60 s wait costs the test nothing
  try {
    const config = workerConfig({ DOMAINSCOUT_URL: `${s.base}/`, DOMAINSCOUT_TOKEN: 't'.repeat(32), LISTING_WORKER_NAME: 'Test Mini', LISTING_WORKER_BATCH: '100' });
    assert.equal(config.name, 'test-mini');
    assert.equal(config.concurrency, 256);
    const totals = await runWorker(config, { fetch: fetchThrough, client, signal, log: line => lines.push(line), clock: () => Date.now() + ahead, sleep: async ms => { naps.push(ms); ahead += ms; await new Promise(resolve => setImmediate(resolve)); } });
    assert.equal(outages, 2);
    assert.ok(naps.some(ms => ms >= 2000) || lines.some(l => /next try in/.test(l)), 'an outage is waited out');
    assert.ok(lines.some(l => /next try in 60 s/.test(l)), 'the server\'s own retry time is honoured');
    assert.deepEqual([...seenToken], ['t'.repeat(32)]);
    // Every name of the pass was read once, by this worker, and saved by the cloud.
    const repeats = readInPass - new Set(checked.slice(0, readInPass)).size;
    assert.ok(repeats <= controlHanded, `no name of the pass is read twice (only control names are read again: ${repeats} repeats, ${controlHanded} control names handed out)`);
    assert.ok(controlHanded > 0, 'leases carry control names once listed names are known');
    const status = sweep.listingSweepStatus(db);
    assert.equal(status.lastPass.names + status.lastPass.abandoned, 1200);
    assert.deepEqual(Object.keys(status.lastPass.workers), ['test-mini']);
    assert.ok(totals.reported >= status.lastPass.names);
    assert.ok(status.lastPass.names >= 1000, `most of the pass was saved despite two outages (${status.lastPass.names})`);
    for (const r of db.prepare(`SELECT domain, state FROM ${sweep.TABLE} WHERE checked_at > 0`).all()) {
      assert.equal(r.state, r.domain.endsWith('5.com') ? sweep.S_UNLISTED : sweep.S_BUY_NOW, r.domain);
    }
    assert.equal(row(db, 'name007.com').state, sweep.S_UNSEEN, 'an unverified code saves nothing');
    assert.equal(status.remoteWorkers[0].worker, 'test-mini');
  } finally { await s.close(); }
});

test('a worker answered "not listed" for everything stops, comes back slower, and never returns to the level that caused it', async () => {
  const { runWorker } = await import('../bin/listing-sweep-worker.mjs');
  const names = seq(3000);
  const db = buildDb(names);
  // The cloud has read the universe once: every name listed.
  const t = { now: Date.now() - HOUR, listings: Object.fromEntries(names.map(n => [n, BUY])) };
  await cloud(db, t).run();
  const before = db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_BUY_NOW}`).get().n;
  assert.equal(before, 3000);
  const s = await serve(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-worker-state-'));
  const stateFile = path.join(dir, 'state.json');
  let limit = 0;
  let truthful = true;
  const client = {
    get concurrency() { return limit; }, front: { addresses: ['192.0.2.1'], servername: 'x' },
    limit(n) { limit = n; return n; },
    async ensureFront() { return this.front; },
    // Above 100 connections the front answers this address "not listed" for every name.
    async check() { if (limit > 100) truthful = false; return truthful ? { ...BUY, status: 307 } : { ...GONE, status: 307 }; },
    recover() {}, ease() {}, halve() {}, close() {},
  };
  const signal = { aborted: false };
  const lines = [];
  let ahead = 0;
  const levels = [];
  try {
    const totals = await runWorker({ url: s.base, token: 't'.repeat(32), name: 'mini', concurrency: 256, start: 80, stateFile, batch: 100, maxRunMs: 0 }, {
      fetch, client, signal, clock: () => Date.now() + ahead,
      log: line => { lines.push(line); levels.push(limit); if (/degraded lease/.test(line)) signal.aborted = true; },
      // Each nap moves the worker's clock on a second, so clean minutes pass quickly.
      sleep: async () => { ahead += 1000; await new Promise(resolve => setImmediate(resolve)); },
    });
    assert.ok(lines[0].includes('level 80 of at most 256'), lines[0]);
    assert.ok(lines.some(l => /clean for 3 min: level 96 of at most 256/.test(l)), 'a few clean minutes raise the level a little');
    assert.ok(lines.some(l => /clean for 3 min: level 112 /.test(l)));
    const stop = lines.find(l => /degraded lease/.test(l));
    assert.match(stop, /16\/16 control names read "not listed"/);
    assert.match(stop, /level 56, not above 84 for 6 h, pause 5 min/);
    assert.equal(limit, 56);
    assert.ok(totals.degradedLeases >= 1);
    assert.equal(lines.filter(l => /degraded lease/.test(l)).length, 1, 'leases read before the stop took effect are the same event');
    assert.deepEqual({ level: 56, ceiling: 84 }, (({ level, ceiling }) => ({ level, ceiling }))(JSON.parse(fs.readFileSync(stateFile, 'utf8'))), 'the level found is kept across restarts');
    // The cloud took nothing from the degraded lease, and shows the worker as degraded.
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE state = ${sweep.S_UNLISTED}`).get().n, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.FLIPS_TABLE}`).get().n, 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sweep.listingSweepStatus(db).remoteWorkers[0].degraded, true);

    // Restarted (after the leases it dropped have run out), it begins at the level it kept and does not climb past the ceiling.
    db.prepare(`DELETE FROM ${sweep.LEASES_TABLE}`).run();
    truthful = true;
    limit = 0;
    const again = { aborted: false };
    const more = [];
    await runWorker({ url: s.base, token: 't'.repeat(32), name: 'mini', concurrency: 256, start: 80, stateFile, batch: 100, maxRunMs: 0 }, {
      fetch, client, signal: again, clock: () => Date.now() + ahead,
      log: line => { more.push(line); if (more.filter(l => /names\/min/.test(l)).length >= 12) again.aborted = true; },
      sleep: async () => { ahead += 1000; await new Promise(resolve => setImmediate(resolve)); },
    });
    assert.ok(more[0].includes('level 56 of at most 84'), more[0]);
    assert.ok(more.some(l => /level 84 of at most 84/.test(l)), more.map(l => l.slice(0, 150)).join('\n'));
    assert.ok(!more.some(l => /degraded lease/.test(l)));
    assert.ok(limit <= 84);
  } finally { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the client holds a limit set from outside: never more connections than it, whatever recover() would allow', () => {
  const client = sweep.createLanderClient({ concurrency: 256 });
  assert.equal(client.concurrency, 256);
  assert.equal(client.limit(48), 48);
  for (let i = 0; i < 10; i += 1) client.recover();
  assert.equal(client.concurrency, 48);
  assert.equal(client.ease(), 36, 'easing starts from what is in use');
  assert.equal(client.limit(64), 36);
  for (let i = 0; i < 10; i += 1) client.recover();
  assert.equal(client.concurrency, 44, 'and the refused level is still not retried at once');
  client.close();
});

test('a worker the front refuses halves its connections, pauses, and leaves the names to others', async () => {
  const { runWorker } = await import('../bin/listing-sweep-worker.mjs');
  const names = seq(900);
  const db = buildDb(names);
  const s = await serve(db);
  let concurrency = 64;
  let ahead = 0;
  const client = {
    get concurrency() { return concurrency; }, front: { addresses: ['192.0.2.1'], servername: 'x' },
    async ensureFront() { return this.front; },
    async check() { return { state: 'unknown', code: null, status: 403, blocked: true }; },
    recover() {}, ease() {}, halve() { concurrency = Math.max(4, concurrency / 2); return concurrency; }, close() {},
  };
  const signal = { aborted: false };
  const lines = [];
  const naps = [];
  try {
    const totals = await runWorker({ url: s.base, token: 't'.repeat(32), name: 'mini', concurrency: 64, batch: 100, maxRunMs: 0 }, {
      fetch, client, signal, log: line => { lines.push(line); if (lines.filter(l => /blocked lease/.test(l)).length >= 3) signal.aborted = true; },
      clock: () => Date.now() + ahead, sleep: async ms => { naps.push(ms); ahead += ms; await new Promise(resolve => setImmediate(resolve)); },
    });
    assert.ok(totals.blockedBatches >= 3);
    assert.equal(totals.reported, 0);
    assert.ok(concurrency <= 8, 'connections are halved on every blocked batch');
    assert.ok(lines.some(l => /pause 2 s/.test(l)) && lines.some(l => /pause 4 s/.test(l)), 'the pause grows');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.TABLE} WHERE checked_at > 0`).get().n, 0, 'nothing unreadable is saved');
    assert.equal(sweep.listingSweepStatus(db).remoteWorkers[0].blocked, true);
  } finally { await s.close(); }
});
