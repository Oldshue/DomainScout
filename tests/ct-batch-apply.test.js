'use strict';

// A batch of certificate-log entries is applied as a unit: the same launches
// and the same stored evidence as applying each domain on its own, one
// transaction, nothing kept when it fails part-way, and a log that is behind
// is read several batches at a time in order.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ct = require('../server/ct-launches');
// The disk as these tests see it: the capacity guard reads the host's real disk otherwise, and a
// build machine under its 10% reserve then pauses first-seen recording in tests that are not about it.
const roomyDisk = () => ({ bavail: 50_000_000, bsize: 4096, blocks: 100_000_000 });
const ctLog = require('../server/ct-log');

const NOW = Date.parse('2026-10-27T10:00:00Z');
const quiet = { log() {}, warn() {}, error() {} };
const siteFetch = async () => new Response('<html><head><title>Studio</title></head><body>hello</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });

async function tmp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'domainscout-ct-batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const universeDir = path.join(root, 'universe');
  const tape = path.join(universeDir, '2026-10-25', 'tape');
  await fs.mkdir(tape, { recursive: true });
  let adds = '';
  for (let i = 0; i < 40; i += 1) adds += `recent${i}\tcom\t2026-10-24\n`;
  await fs.writeFile(path.join(tape, 'adds.tsv'), adds);
  return { dataDir: root, universeDir };
}

/** A log entry whose only content is a subjectAltName extension naming `hosts`. */
function entryFor(index, hosts) {
  const names = Buffer.concat(hosts.map(h => Buffer.concat([Buffer.from([0x82, h.length]), Buffer.from(h, 'latin1')])));
  const len = n => (n < 0x80 ? Buffer.from([n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
  const seq = Buffer.concat([Buffer.from([0x30]), len(names.length), names]);
  const tbs = Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11, 0x04]), len(seq.length), seq]);
  return { index, entryType: 1, precert: null, tbs, timestamp: NOW };
}

/** 600 entries mixing recent registrations, old names, zone-less first sightings and repeats. */
function mixedEntries(startIndex = 0) {
  const out = [];
  for (let i = 0; i < 600; i += 1) {
    const hosts = [];
    if (i % 3 === 0) hosts.push(`www.recent${i % 40}.com`);
    if (i % 4 === 0) hosts.push(`old${i % 90}.com`);
    if (i % 5 === 0) hosts.push(`fresh${i % 70}.io`, `*.fresh${i % 70}.io`);
    if (i % 7 === 0) hosts.push(`shop${i}.co.uk`);
    if (i % 11 === 0) hosts.push(`first${i % 50}.ai`);
    out.push(entryFor(startIndex + i, hosts));
  }
  return out;
}

function make({ dataDir, universeDir }, extra = {}) {
  return ct.createCtLaunchDetector({ statfs: roomyDisk,
    dataDir, universeDir, env: {}, clock: () => NOW, log: quiet, siteFetchImpl: siteFetch, storeCounts: false,
    ...extra, config: { recheckMs: 0, warmupDays: 0, memoSize: 50, ...(extra.config || {}) },
  });
}

function evidence(d) {
  const all = sql => d.store.db.prepare(sql).all();
  return {
    seenAny: all('SELECT h FROM seen_any ORDER BY h'),
    firstSeen: all('SELECT domain FROM first_seen ORDER BY domain'),
    emitted: all('SELECT domain, state FROM emitted ORDER BY domain').map(r => r.domain),
    deferred: all('SELECT domain FROM deferred ORDER BY id'),
    seenAnyCount: d.store.seenAnyCount(),
  };
}

test('a batch gives the same launches and the same stored evidence as one domain at a time', async t => {
  const entries = mixedEntries();
  assert.ok(entries.flatMap(e => ctLog.entryDomains(e)).length > 500, 'the synthetic entries parse to domains');

  const one = make(await tmp(t));
  await one.refreshIndex();
  const expected = [];
  for (const entry of entries) for (const dom of ctLog.entryDomains(entry)) expected.push(...one.processDomains([dom], { ctSeenAt: entry.timestamp }));

  const batched = make(await tmp(t));
  await batched.refreshIndex();
  // The filter build yields inside one SQLite page instead of holding the HTTP
  // thread for the entire hashing pass.
  let filterPauses = 0;
  await batched.store.buildRecentFilter({
    pageRows: 100,
    maxSliceRows: 7,
    pause: async () => { filterPauses += 1; },
  });
  assert.ok(filterPauses >= 5, `filter build yielded ${filterPauses} times inside the page`);
  assert.deepEqual(batched.store.recentFilter(), { ready: true, added: 80 }, '40 names at import, 40 again from the walk');
  assert.equal(batched.store.recentOf('never-registered.com'), null);
  assert.deepEqual(batched.store.recentOf('recent7.com'), { day: '2026-10-25', kind: 'added' });
  const got = [...batched.processEntries(null, entries.slice(0, 256)), ...batched.processEntries(null, entries.slice(256))];

  assert.ok(expected.length > 60, `launches found (${expected.length})`);
  assert.deepEqual(got, expected);
  assert.deepEqual(evidence(batched), evidence(one));
  // Same verdict for every domain, reason by reason (only the batched run counts log entries).
  assert.deepEqual({ ...batched.health().counters, entries: 0 }, one.health().counters);
  await one.observer.idle(); await batched.observer.idle();
  assert.equal(batched.health().observer.enqueued, expected.length);
  await one.stop(); await batched.stop();
});

test('a batch that fails part-way keeps nothing, and reading it again finds every launch', async t => {
  const entries = mixedEntries();
  const clean = make(await tmp(t));
  await clean.refreshIndex();
  const expected = clean.processEntries(null, entries);
  const expectedEvidence = evidence(clean);
  await clean.observer.idle(); await clean.stop();

  const d = make(await tmp(t), { clientFactory: () => ({ api: 'rfc6962', async head() { return { treeSize: 600 }; }, async read(start, size, batch) { return entries.slice(start, Math.min(size, start + batch)); } }), config: { batch: 600, readAhead: 1, applySlice: 600 } });
  await d.refreshIndex();
  const before = evidence(d);
  const realClaim = d.store.claim;
  let claims = 0;
  d.store.claim = (...args) => { claims += 1; if (claims === 30) throw new Error('disk full'); return realClaim(...args); };

  const tail = d.newTail({ id: 'x', name: 'X', api: 'rfc6962', url: 'https://x/' });
  tail.position = 0; tail.treeSize = 600;
  d.tails.set('x', tail);
  await d.stepTail(tail);
  assert.equal(claims, 30, 'the failure came after 29 launches had been claimed');
  assert.equal(tail.position, 0, 'the position did not move');
  assert.equal(tail.errors, 1);
  assert.match(tail.lastError, /disk full/);
  assert.deepEqual(evidence(d), before, 'no write of the failed batch was kept');
  assert.equal(d.health().observer.enqueued, 0, 'no launch of the failed batch reached the observer');

  d.store.claim = realClaim;
  await d.stepTail(tail);
  assert.equal(tail.position, 600);
  assert.deepEqual(evidence(d), expectedEvidence);
  await d.observer.idle();
  assert.equal(d.health().observer.enqueued, expected.length, 'every launch was found on the second read');
  assert.deepEqual(d.store.db.prepare('SELECT domain FROM emitted ORDER BY domain').all().map(r => r.domain), expected.map(j => j.domain).sort());
  await d.stop();

  // Applied a slice at a time (the configured size): the slices before the failure are kept and
  // the position stands at the start of the slice that failed.
  const s = make(await tmp(t), { clientFactory: () => ({ api: 'rfc6962', async head() { return { treeSize: 600 }; }, async read(start, size, batch) { return entries.slice(start, Math.min(size, start + batch)); } }), config: { batch: 600, readAhead: 1 } });
  await s.refreshIndex();
  const sClaim = s.store.claim;
  let n = 0;
  s.store.claim = (...args) => { n += 1; if (n === 80) throw new Error('disk full'); return sClaim(...args); };
  const st = s.newTail({ id: 'y', name: 'Y', api: 'rfc6962', url: 'https://y/' });
  st.position = 0; st.treeSize = 600;
  s.tails.set('y', st);
  await s.stepTail(st);
  assert.ok(st.position > 0 && st.position < 600 && st.position % s.config.applySlice === 0, `stopped at a slice boundary (${st.position})`);
  const partial = make(await tmp(t));
  await partial.refreshIndex();
  partial.processEntries(null, entries.slice(0, st.position));
  assert.deepEqual(evidence(s), evidence(partial), 'exactly the committed slices are stored');
  s.store.claim = sClaim;
  await s.stepTail(st);
  assert.equal(st.position, 600);
  assert.deepEqual(evidence(s), expectedEvidence);
  await s.observer.idle(); await partial.observer.idle();
  assert.equal(s.health().observer.enqueued, expected.length);
  await s.stop(); await partial.stop();
});

test('a log that is behind is read several batches at once, in order, and stops at the first gap', async t => {
  const reads = [];
  let failAt = null;
  let shortAt = null;
  const clientFactory = () => ({
    api: 'static',
    async head() { return { treeSize: 5000 }; },
    async read(start, size) {
      reads.push(start);
      if (start === failAt) throw new ctLog.CtHttpError('HTTP 503', { status: 503 });
      const end = Math.min(size, (Math.floor(start / 256) + 1) * 256, start === shortAt ? start + 10 : Infinity);
      return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`site${start + i}.com`]));
    },
  });
  const d = make(await tmp(t), { clientFactory, config: { batch: 256, requestIntervalMs: 0 } });
  await d.refreshIndex();
  const tail = d.newTail({ id: 's', name: 'S', api: 'static', url: 'https://s/' });
  tail.position = 100; tail.treeSize = 5000;
  d.tails.set('s', tail);

  await d.stepTail(tail);
  assert.deepEqual(reads, [100, 256, 512, 768], 'four reads, aligned to the log tiles');
  assert.equal(tail.position, 1024);
  assert.equal(tail.entries, 924);

  // The third read fails: the two before it are applied, the rest asked for again.
  reads.length = 0; failAt = 1536;
  await d.stepTail(tail);
  assert.deepEqual(reads, [1024, 1280, 1536, 1792]);
  assert.equal(tail.position, 1536);
  assert.equal(tail.errors, 0, 'a failed read-ahead is not the log failing');
  failAt = null;

  // A read that comes back short leaves a gap: nothing after it is applied.
  reads.length = 0; shortAt = 1792;
  await d.stepTail(tail);
  assert.equal(tail.position, 1802);
  shortAt = null;

  // The first read failing is the step failing, and the next step reads one batch only.
  reads.length = 0; failAt = 1802;
  await d.stepTail(tail);
  assert.equal(tail.position, 1802);
  assert.equal(tail.errors, 1);
  failAt = null; reads.length = 0;
  await d.stepTail(tail);
  assert.deepEqual(reads, [1802], 'a log that just failed is not read ahead');
  assert.equal(tail.position, 2048);

  // Near the head there is nothing to read ahead.
  tail.position = 4900; reads.length = 0;
  await d.stepTail(tail);
  assert.deepEqual(reads, [4900]);
  assert.equal(tail.position, 5000);
  assert.equal(d.health().pace.readAhead, 4);
  assert.ok(d.health().pace.reads >= 14);
  assert.equal(d.health().counters.domains, (2048 - 100) + 100, 'every entry read was applied exactly once');
  await d.stop();
});
