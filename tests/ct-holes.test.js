'use strict';

// The live tail never drops what it cannot read in time. A log that is too
// far behind (after a restart, or a long stall) moves to the head with the
// entries in between queued for replay; a log that answers in pages of its
// own is read a page at a time, not a few entries at a time; a read is not
// timed out for time this thread was stalled; and the store's slow disk work
// has helper threads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ct = require('../server/ct-launches');
const ctLog = require('../server/ct-log');
const { startStoreThreads } = require('../server/ct-store-threads');

const roomyDisk = () => ({ bavail: 50_000_000, bsize: 4096, blocks: 100_000_000 });
const NOW = Date.parse('2026-12-02T12:00:00Z');
const quiet = { log() {}, warn() {}, error() {} };
const siteFetch = async () => new Response('<html><head><title>Studio</title></head><body>hello</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });

async function tmp(t, saved = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'domainscout-ct-holes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const universeDir = path.join(root, 'universe');
  await fs.mkdir(path.join(universeDir, 'ct'), { recursive: true });
  await fs.writeFile(path.join(universeDir, 'ct', 'positions.json'), JSON.stringify({ schema: 'domainscout.ct-positions/v1', logs: saved }));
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

function make(dirs, extra = {}) {
  return ct.createCtLaunchDetector({
    statfs: roomyDisk, ...dirs, env: {}, clock: () => NOW, log: quiet, siteFetchImpl: siteFetch, storeCounts: false,
    ...extra, config: { recheckMs: 0, warmupDays: 0, memoSize: 50, requestIntervalMs: 0, replayEntriesPerSec: 1e5, ...(extra.config || {}) },
  });
}

const firstSeenCount = d => Number(d.store.db.prepare('SELECT COUNT(*) AS n FROM first_seen').get().n);

/** A log that serves [start, start+batch) cut at its own page boundaries (0 = no pages of its own). */
function pagedLog({ size, page = 0, name = i => `name${i}.ai` }) {
  const log = { size, requests: 0, served: 0, reads: [] };
  log.client = {
    api: 'rfc6962',
    async head() { return { treeSize: log.size }; },
    async read(start, treeSize, batch) {
      log.requests += 1;
      let end = Math.min(treeSize, log.size, start + batch);
      if (page) end = Math.min(end, (Math.floor(start / page) + 1) * page);
      log.reads.push([start, end - start]);
      log.served += end - start;
      return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [name(start + i)]));
    },
  };
  return log;
}

test('a log found far behind after a restart moves to the head and every entry between is queued, then read', async t => {
  const dirs = await tmp(t, { 'id-a': { name: 'Log A', operator: 'Test', api: 'rfc6962', url: 'https://a.test/', position: 5000, treeSize: 5000, updatedAt: new Date(NOW - 3 * 3600000).toISOString() } });
  const log = pagedLog({ size: 8000 });
  const d = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000 } });
  await d.refreshIndex();
  // The tail comes back at the position it saved; the log has added 3,000 entries, more than it will catch up.
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  d.tails.set('id-a', tail);
  assert.equal(tail.position, 5000, 'resumed from the saved position');
  await d.stepTail(tail);
  assert.equal(tail.position, 8000, 'live read is at the head');
  assert.equal(tail.skipped, 3000);
  assert.equal(tail.queuedForReplay, 3000);
  assert.equal(tail.lost, 0);
  assert.equal(firstSeenCount(d), 0, 'nothing of the gap is recorded yet');

  // The hole is on disk, not only in memory, and reads as a replay request anywhere replay is reported.
  const onDisk = JSON.parse(await fs.readFile(d.paths.replayHoles, 'utf8'));
  assert.deepEqual(onDisk.requests.map(r => [r.logId, r.start, r.end, r.source, r.api, r.url]), [['id-a', 5000, 8000, 'tail', 'rfc6962', 'https://a.test/']]);
  assert.match(onDisk.requests[0].reason, /lag 3000 exceeds 1000/);
  const reported = ct.readCtReplay({ dataDir: dirs.dataDir });
  assert.equal(reported.pending, 1);
  assert.equal(reported.remaining, 3000);
  const health = d.health();
  assert.equal(health.replay.holesOpen, 1);
  assert.equal(health.replay.remaining, 3000);
  assert.deepEqual([health.logs[0].holes, health.logs[0].queuedForReplay, health.logs[0].lost], [1, 3000, 0]);
  assert.ok(health.errors.some(e => /moved to head, entries 5000-8000 \(3000\) queued for replay/.test(e.message)));

  // The replay loop reads it to the end: all 3,000 names are recorded, none twice.
  for (let i = 0; i < 200 && d.nextReplay(); i += 1) await d.stepReplay(d.nextReplay());
  assert.equal(d.nextReplay(), null);
  assert.equal(firstSeenCount(d), 3000);
  assert.equal(ct.readCtReplay({ dataDir: dirs.dataDir }).remaining, 0);
  await d.stop();

  // A second start keeps the finished hole on record and does not read it again.
  const again = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000 } });
  assert.equal(again.nextReplay(), null);
  assert.equal(again.health().replay.holes, 1);
  await again.stop();
});

test('a hole queued and not yet read survives a restart of the tailer', async t => {
  const dirs = await tmp(t, { 'id-a': { name: 'Log A', api: 'rfc6962', url: 'https://a.test/', position: 100, treeSize: 100, updatedAt: new Date(NOW).toISOString() } });
  const log = pagedLog({ size: 5000 });
  const a = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000 } });
  const tail = a.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  a.tails.set('id-a', tail);
  await a.stepTail(tail);
  assert.equal(tail.position, 5000);
  await a.stop();

  const b = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000 } });
  await b.refreshIndex();
  const request = b.nextReplay();
  assert.deepEqual([request.start, request.end], [100, 5000]);
  for (let i = 0; i < 200 && b.nextReplay(); i += 1) await b.stepReplay(b.nextReplay());
  assert.equal(firstSeenCount(b), 4900);
  await b.stop();
});

test('only what exceeds the replay limit is given up, and it is counted and said', async t => {
  const dirs = await tmp(t, { 'id-a': { name: 'Log A', api: 'rfc6962', url: 'https://a.test/', position: 0, treeSize: 0, updatedAt: new Date(NOW).toISOString() } });
  const log = pagedLog({ size: 10000 });
  const d = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000, maxHoleEntries: 4000 } });
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  d.tails.set('id-a', tail);
  await d.stepTail(tail);
  assert.deepEqual([tail.position, tail.skipped, tail.queuedForReplay, tail.lost], [10000, 10000, 4000, 6000]);
  assert.deepEqual(ct.readCtReplay({ dataDir: dirs.dataDir }).ranges.map(r => [r.start, r.end]), [[6000, 10000]], 'the newest entries are the ones kept');
  assert.ok(d.health().errors.some(e => /6000 older entries \(0-6000\) are beyond the replay limit and LOST/.test(e.message)));
  await fs.mkdir(path.dirname(ct.ctPaths(dirs.dataDir).health), { recursive: true });
  await d.writeHealth();
  const read = await ct.readCtHealth({ dataDir: dirs.dataDir, env: { DOMAINSCOUT_UNIVERSE_PULL_ENABLED: '1' }, now: () => NOW });
  assert.ok(read.alerts.some(a => /Log A lost 6000 entries/.test(a)));
  assert.ok(read.alerts.some(a => /Log A fell 10000 entries behind; 4000 are queued for replay/.test(a)));
  assert.ok(read.catchUpNotes.some(a => /CT replay: 4000 entries in 1 ranges still to read/.test(a)));
  await d.stop();
});

test('a zero-loss skip fully queued for replay is reported as a catch-up note, not degraded', async t => {
  const dirs = await tmp(t, { 'id-a': { name: 'Log A', api: 'rfc6962', url: 'https://a.test/', position: 0, treeSize: 0, updatedAt: new Date(NOW).toISOString() } });
  const log = pagedLog({ size: 5000 });
  const d = make(dirs, { clientFactory: () => log.client, config: { batch: 64, maxLag: 1000, maxHoleEntries: 10000 } });
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  d.tails.set('id-a', tail);
  await d.stepTail(tail);
  assert.deepEqual([tail.position, tail.skipped, tail.queuedForReplay, tail.lost], [5000, 5000, 5000, 0]);
  await fs.mkdir(path.dirname(ct.ctPaths(dirs.dataDir).health), { recursive: true });
  await d.writeHealth();
  const read = await ct.readCtHealth({ dataDir: dirs.dataDir, env: { DOMAINSCOUT_UNIVERSE_PULL_ENABLED: '1' }, now: () => NOW });
  assert.notEqual(read.status, 'degraded');
  assert.equal(read.alerts.length, 0);
  assert.ok(read.catchUpNotes.some(a => /Log A fell 5000 entries behind; 5000 are queued for replay/.test(a)));
  assert.notEqual(ct.publicLiveLine(read, NOW).status, 'degraded');
  // Once past boot catch-up grace (and health refreshed), status is ok / live — never degraded.
  const later = NOW + 35 * 60 * 1000;
  const healthFile = ct.ctPaths(dirs.dataDir).health;
  const raw = JSON.parse(await fs.readFile(healthFile, 'utf8'));
  raw.updatedAt = new Date(later).toISOString();
  await fs.writeFile(healthFile, JSON.stringify(raw));
  const afterGrace = await ct.readCtHealth({ dataDir: dirs.dataDir, env: { DOMAINSCOUT_UNIVERSE_PULL_ENABLED: '1' }, now: () => later });
  assert.equal(afterGrace.status, 'ok');
  assert.equal(afterGrace.alerts.length, 0);
  assert.equal(ct.publicLiveLine(afterGrace, later).status, 'live');
  await d.stop();
});

test('a short backlog that is not shrinking is read, not set aside', async t => {
  const dirs = await tmp(t);
  let now = NOW;
  const log = pagedLog({ size: 100_000 });
  const d = ct.createCtLaunchDetector({ statfs: roomyDisk, ...dirs, env: {}, clock: () => now, log: quiet, clientFactory: () => log.client, storeCounts: false,
    config: { paceWindowMs: 60_000, maxCatchUpMs: 30 * 60_000, batch: 64, readAhead: 1, holeMinLag: 50_000, requestIntervalMs: 0 } });
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  tail.position = 60_000; tail.treeSize = 100_000; // 40,000 behind: under the 50,000 a hole needs
  d.tails.set('id-a', tail);
  await d.stepTail(tail);
  now += 61_000; log.size += 5000; // the log gained more than the tail did
  await d.stepTail(tail);
  assert.equal(tail.skipped, 0);
  assert.equal(tail.position, 60_128, 'still reading from its own position');
  assert.equal(ct.readCtReplay({ dataDir: dirs.dataDir }).ranges.length, 0);
  await d.stop();
});

test('a log that answers in pages of its own is read a page at a time, several pages at once', async t => {
  // Cloudflare Nimbus: 256-entry pages cut at fixed indexes. Start between two cuts, 20,000 behind.
  const dirs = await tmp(t);
  const nimbus = pagedLog({ size: 30_000, page: 256, name: i => `n${i}.com` });
  const d = make(dirs, { clientFactory: () => nimbus.client, config: { batch: 256, readAhead: 4 } });
  await d.refreshIndex();
  const tail = d.newTail({ id: 'n', name: 'Nimbus', api: 'rfc6962', url: 'https://n.test/' });
  tail.position = 10_159; tail.treeSize = 30_000;
  d.tails.set('n', tail);
  for (let i = 0; i < 12; i += 1) await d.stepTail(tail);
  assert.equal(tail.page, 256, 'the page length was learned');
  assert.ok(tail.position >= 10_159 + 9 * 1024, `twelve steps read ${tail.position - 10_159} entries`);
  assert.ok(nimbus.served / nimbus.requests > 200, `${(nimbus.served / nimbus.requests).toFixed(1)} entries a request (it was 3.6 in production)`);
  assert.ok(nimbus.reads.slice(-8).every(([start, got]) => start % 256 === 0 && got === 256), 'reads sent together start on the log\'s own cuts');
  assert.equal(d.health().pace.readsDiscarded <= 3, true, 'only the reads sent before the cuts were known were wasted');

  // Google Argon: 32-entry pages. More reads are sent together, so a step still moves hundreds of entries.
  const argon = pagedLog({ size: 30_000, page: 32, name: i => `a${i}.com` });
  const d2 = make(await tmp(t), { clientFactory: () => argon.client, config: { batch: 256, readAhead: 4 } });
  await d2.refreshIndex();
  const tail2 = d2.newTail({ id: 'a', name: 'Argon', api: 'rfc6962', url: 'https://a.test/' });
  tail2.position = 10_007; tail2.treeSize = 30_000;
  d2.tails.set('a', tail2);
  for (let i = 0; i < 6; i += 1) await d2.stepTail(tail2);
  assert.equal(tail2.page, 32);
  const before = tail2.position;
  await d2.stepTail(tail2);
  assert.equal(tail2.position - before, 16 * 32, 'sixteen pages in one step');
  await d.stop();
  await d2.stop();
});

test('a log with no pages of its own is read as before, and one whose answers stop being short is too', async t => {
  const dirs = await tmp(t);
  const plain = pagedLog({ size: 30_000, name: i => `p${i}.com` });
  const d = make(dirs, { clientFactory: () => plain.client, config: { batch: 256, readAhead: 4 } });
  await d.refreshIndex();
  const tail = d.newTail({ id: 'p', name: 'Plain', api: 'rfc6962', url: 'https://p.test/' });
  tail.position = 10_159; tail.treeSize = 30_000;
  d.tails.set('p', tail);
  for (let i = 0; i < 4; i += 1) await d.stepTail(tail);
  assert.equal(tail.page, null);
  assert.equal(tail.position, 10_159 + 4 * 1024);
  assert.equal(d.health().pace.readsDiscarded, 0);
  await d.stop();
});

test('applying a read releases the thread between slices and reports its longest hold', async t => {
  const dirs = await tmp(t);
  const log = pagedLog({ size: 5000 });
  const d = make(dirs, { clientFactory: () => log.client, config: { batch: 256, readAhead: 4, applySlice: 16 } });
  await d.refreshIndex();
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  tail.position = 0; tail.treeSize = 5000;
  d.tails.set('id-a', tail);
  // Count how often other work on this thread got a turn while one step (1,024 entries) was applied.
  let turns = 0;
  let watching = true;
  const spin = () => { if (!watching) return; turns += 1; setImmediate(spin); };
  setImmediate(spin);
  await d.stepTail(tail);
  watching = false;
  assert.equal(tail.position, 1024);
  assert.ok(turns >= 1024 / 16 - 1, `the thread was released ${turns} times in 64 slices`);
  const pace = d.health().pace;
  assert.ok(Number.isFinite(pace.longestApplyMs) && pace.longestApplyMs < 2000, `longest single hold ${pace.longestApplyMs} ms`);
  await d.stop();
});

test('a read is not timed out for the time this thread itself was stalled', async () => {
  // The answer is ready after 80 ms; the deadline is 50 ms. With the thread stalled for 100 ms of that, the read is given the time back.
  const slow = () => new Promise(resolve => setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 80));
  let blocked = 0;
  const stalled = () => blocked;
  setTimeout(() => { blocked = 300; }, 10);
  assert.deepEqual(await ctLog.httpGet('https://log.test/x', { fetchImpl: slow, timeoutMs: 50, blockedMs: stalled }), { ok: true });
  // With no stall, the same read times out at its deadline.
  await assert.rejects(ctLog.httpGet('https://log.test/x', { fetchImpl: slow, timeoutMs: 50, blockedMs: () => 0 }), error => error.timeout === true);
  // The allowance is bounded: a log that never answers still fails, at most three deadlines later.
  const never = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  let always = 0;
  const started = Date.now();
  await assert.rejects(ctLog.httpGet('https://log.test/x', { fetchImpl: never, timeoutMs: 40, blockedMs: () => (always += 1000) }), error => error.timeout === true);
  assert.ok(Date.now() - started < 1000);
});

test('store helper threads: readers warm the pages of a batch and the checkpointer folds the log in', async t => {
  const dirs = await tmp(t);
  const file = path.join(dirs.dataDir, 'helpers.db');
  const store = ct.openLaunchStore(file);
  store.batch(() => { for (let i = 0; i < 3000; i += 1) { store.markSeenAny(`w${i}.com`, NOW - 2 * 86400000); store.markFirstSeen(`w${i}.ai`, NOW); } });
  const checkpoints = [];
  const threads = startStoreThreads({ file, readers: 2, checkpointEveryMs: 50, truncateBytes: 1, onCheckpoint: c => checkpoints.push(c) });
  t.after(() => threads.stop());
  assert.equal(threads.checkpointAgeMs(), Infinity, 'nothing reported yet');
  const keys = { seenAny: [], emitted: [], firstSeen: [], refreshBefore: NOW - 86400000 };
  for (let i = 0; i < 500; i += 1) { keys.seenAny.push(ct.domainHash(`w${i}.com`)); keys.emitted.push(`w${i}.com`); keys.firstSeen.push(`w${i}.ai`); }
  assert.equal(await threads.prewarm(keys), true);
  assert.equal(await threads.prewarm({ seenAny: [], emitted: [], firstSeen: [] }), false, 'nothing to read');
  const stats = threads.stats();
  assert.deepEqual([stats.readers, stats.requests, stats.keys, stats.timeouts], [2, 1, 1500, 0]);
  for (let i = 0; i < 100 && !checkpoints.length; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(checkpoints.length >= 1, 'the checkpointer reported');
  assert.equal(checkpoints[0].busy, 0);
  assert.ok(threads.checkpointAgeMs() < 5000);
  // The detector's own connection can leave checkpointing to it, and take it back.
  assert.equal(store.setAutoCheckpoint(0), true);
  assert.equal(Number(store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint), 0);
  store.batch(() => { for (let i = 3000; i < 6000; i += 1) store.markSeenAny(`w${i}.com`, NOW); });
  const seen = checkpoints.length;
  for (let i = 0; i < 100 && checkpoints.length < seen + 2; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  const walBytes = (await fs.stat(`${file}-wal`)).size;
  assert.ok(checkpoints.some(c => c.truncated) && walBytes < 4 * 1024 * 1024, `the log was folded in and cut back (${walBytes} B)`);
  assert.equal(store.setAutoCheckpoint(2000), true);
  assert.equal(Number(store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint), 2000);
  await threads.stop();
  assert.equal(await threads.prewarm(keys), false, 'stopped readers are simply not used');
  store.close();
});

test('a running detector hands checkpointing to the helper thread and reports it in health', async t => {
  const dirs = await tmp(t);
  const log = pagedLog({ size: 2000 });
  const d = ct.createCtLaunchDetector({
    statfs: roomyDisk, ...dirs, env: {}, log: quiet, siteFetchImpl: siteFetch, clientFactory: () => log.client, logList: { operators: [] }, storeCounts: true,
    config: { recheckMs: 0, warmupDays: 0, requestIntervalMs: 0, checkpointEveryMs: 50, storeReaders: 2, storeCountsEveryMs: 3600000, healthEveryMs: 100, pollMs: 50 },
  });
  await d.start();
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  tail.position = 0; tail.treeSize = 2000;
  d.tails.set('id-a', tail);
  for (let i = 0; i < 100 && d.health().pace.storeThreads.autoCheckpoint !== 'checkpointer thread'; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(d.health().pace.storeThreads.autoCheckpoint, 'checkpointer thread');
  assert.equal(Number(d.store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint), 0);
  while (tail.position < 2000) await d.stepTail(tail);
  const pace = d.health().pace;
  assert.ok(pace.storeThreads.requests >= 1 && pace.storeThreads.keys >= 2000, 'batches were read ahead by the helper threads');
  assert.equal(firstSeenCount(d), 2000);
  const db = d.store.db;
  await d.stop();
  assert.ok(true, 'stopped with its helper threads');
  void db;
});
