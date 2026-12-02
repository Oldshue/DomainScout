'use strict';

// A past index range of a certificate log is read again on request: what the
// tail moved past without recording is recovered, what it already recorded is
// not stored twice, and entries this process cannot read are never moved past.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ct = require('../server/ct-launches');
// The disk as these tests see it: the capacity guard reads the host's real disk otherwise, and a
// build machine under its 10% reserve then pauses first-seen recording in tests that are not about it.
const roomyDisk = () => ({ bavail: 50_000_000, bsize: 4096, blocks: 100_000_000 });

const NOW = Date.parse('2026-10-27T10:00:00Z');
const quiet = { log() {}, warn() {}, error() {} };
const siteFetch = async () => new Response('<html><head><title>Studio</title></head><body>hello</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });

async function tmp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'domainscout-ct-replay-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const universeDir = path.join(root, 'universe');
  await fs.mkdir(path.join(universeDir, 'ct'), { recursive: true });
  await fs.writeFile(path.join(universeDir, 'ct', 'positions.json'), JSON.stringify({
    schema: 'domainscout.ct-positions/v1',
    logs: {
      'id-a': { name: 'Log A', operator: 'Test', api: 'rfc6962', url: 'https://a.test/', position: 5000, treeSize: 5000, updatedAt: new Date(NOW).toISOString() },
      'id-s': { name: 'Log S', operator: 'Test', api: 'static', url: 'https://s.test/', position: 5000, treeSize: 5000, updatedAt: new Date(NOW).toISOString() },
    },
  }));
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

function make({ dataDir, universeDir }, extra = {}) {
  return ct.createCtLaunchDetector({ statfs: roomyDisk,
    dataDir, universeDir, env: {}, clock: () => NOW, log: quiet, siteFetchImpl: siteFetch, storeCounts: false,
    ...extra, config: { recheckMs: 0, warmupDays: 0, memoSize: 50, requestIntervalMs: 0, replayEntriesPerSec: 100000, ...(extra.config || {}) },
  });
}

const firstSeen = d => d.store.db.prepare('SELECT domain FROM first_seen ORDER BY domain').all().map(r => r.domain);

async function drain(d) {
  for (let i = 0; i < 1000; i += 1) {
    const request = d.nextReplay();
    if (!request) return;
    await d.stepReplay(request);
  }
  throw new Error('replay did not finish');
}

test('a request names a log the tail follows and a valid range; the same range twice is one request', async t => {
  const dirs = await tmp(t);
  await assert.rejects(ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [] }), /ranges is required/);
  await assert.rejects(ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Nobody', start: 1, end: 2 }] }), /unknown CT log/);
  await assert.rejects(ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 10, end: 10 }] }), /invalid range/);
  await assert.rejects(ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 0, end: 60000000 }] }), /at most/);
  await assert.rejects(ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 4000, end: 5001 }] }), /beyond the log's 5000 entries/);
  assert.equal(ct.readCtReplay({ dataDir: dirs.dataDir }).ranges.length, 0, 'a refused request queues nothing');

  const first = await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'log a', start: 100, end: 400 }, { log: 'id-s', start: 300, end: 700 }], reason: 'test', now: () => NOW });
  assert.equal(first.queued.length, 2);
  assert.deepEqual(first.queued.map(r => [r.logId, r.api, r.url, r.start, r.end]), [['id-a', 'rfc6962', 'https://a.test/', 100, 400], ['id-s', 'static', 'https://s.test/', 300, 700]]);
  const again = await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 400 }] });
  assert.equal(again.queued.length, 0);
  assert.equal(again.duplicates.length, 1);
  const report = ct.readCtReplay({ dataDir: dirs.dataDir });
  assert.equal(report.pending, 2);
  assert.equal(report.remaining, 700);
});

test('a queued range is read to its end, exactly once, and what it holds is recorded', async t => {
  const dirs = await tmp(t);
  const reads = [];
  const clientFactory = log => (log.api === 'static'
    ? { api: 'static', async head() { return { treeSize: 5000 }; }, async read(start, size) {
      reads.push(['s', start, size]);
      const end = Math.min(size, (Math.floor(start / 256) + 1) * 256);
      return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`tile${start + i}.ai`]));
    } }
    : { api: 'rfc6962', async head() { return { treeSize: 5000 }; }, async read(start, size, batch) {
      reads.push(['a', start, size]);
      const end = Math.min(size, start + batch);
      return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`www.name${start + i}.ai`]));
    } });
  await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 400 }, { log: 'Log S', start: 300, end: 700 }], now: () => NOW });
  const d = make(dirs, { clientFactory, config: { batch: 128 } });
  await d.refreshIndex();
  // The live tail already recorded one of the names: the replay must not store it twice.
  d.processEntries(null, [entryFor(150, ['name150.ai'])]);
  await drain(d);

  const names = firstSeen(d);
  for (const index of [100, 150, 399]) assert.ok(names.includes(`name${index}.ai`), `name${index}.ai recorded`);
  for (const index of [99, 400]) assert.ok(!names.includes(`name${index}.ai`), `name${index}.ai is outside the range`);
  for (const index of [300, 699]) assert.ok(names.includes(`tile${index}.ai`), `tile${index}.ai recorded`);
  for (const index of [299, 700]) assert.ok(!names.includes(`tile${index}.ai`), `tile${index}.ai is outside the range`);
  assert.equal(names.filter(n => n === 'name150.ai').length, 1);
  assert.deepEqual(reads.filter(r => r[0] === 'a').map(r => r[1]), [100, 228, 356], 'each stretch asked for once');
  assert.ok(reads.filter(r => r[0] === 's').every(r => r[2] % 256 === 0), 'a tiled log is asked for whole tiles');

  const health = d.health().replay;
  assert.equal(health.pending, 0);
  assert.deepEqual(health.ranges.map(r => [r.name, r.position, r.remaining, r.entries, r.parseErrors, !!r.completedAt]), [['Log A', 400, 0, 300, 0, true], ['Log S', 700, 0, 400, 0, true]]);
  await d.stop();
  assert.equal(ct.readCtReplay({ dataDir: dirs.dataDir }).pending, 0, 'the finished ranges are on disk');

  // A restarted tailer does not read a finished range again.
  reads.length = 0;
  const restarted = make(dirs, { clientFactory });
  assert.equal(restarted.nextReplay(), null);
  await restarted.stop();
});

test('a replay interrupted part-way resumes from where it stopped', async t => {
  const dirs = await tmp(t);
  const reads = [];
  let failAt = 228;
  const clientFactory = () => ({ api: 'rfc6962', async head() { return { treeSize: 5000 }; }, async read(start, size, batch) {
    reads.push(start);
    if (start === failAt) throw new Error('HTTP 503');
    const end = Math.min(size, start + batch);
    return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`name${start + i}.ai`]));
  } });
  await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 400 }], now: () => NOW });
  const d = make(dirs, { clientFactory, config: { batch: 128 } });
  await d.refreshIndex();
  await d.stepReplay(d.nextReplay());
  const wait = await d.stepReplay(d.nextReplay());
  assert.ok(wait >= 1000, 'a failed read backs off');
  assert.equal(d.health().replay.ranges[0].position, 228);
  assert.equal(d.health().replay.ranges[0].errors, 1);
  await d.stop();

  failAt = null; reads.length = 0;
  const restarted = make(dirs, { clientFactory, config: { batch: 128 } });
  await restarted.refreshIndex();
  await drain(restarted);
  assert.deepEqual(reads, [228, 356], 'nothing before the stored position is read again');
  assert.equal(firstSeen(restarted).length, 300);
  await restarted.stop();
});

test('a range that keeps failing does not hold up the ranges behind it, and a finished range can be asked for again', async t => {
  const dirs = await tmp(t);
  let now = NOW;
  const clientFactory = log => ({ api: log.api, async head() { return { treeSize: 5000 }; }, async read(start, size, batch) {
    if (log.name === 'Log A') throw new Error('HTTP 503');
    const end = Math.min(size, (Math.floor(start / 256) + 1) * 256);
    return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`tile${start + i}.ai`]));
  } });
  await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 200 }, { log: 'Log S', start: 300, end: 700 }], now: () => NOW });
  const d = make(dirs, { clientFactory, clock: () => now });
  await d.refreshIndex();
  assert.equal(d.nextReplay().name, 'Log A', 'asked first, read first');
  await d.stepReplay(d.nextReplay());
  for (let i = 0; i < 20 && d.nextReplay()?.name === 'Log S'; i += 1) { now += 1000; await d.stepReplay(d.nextReplay()); }
  const ranges = d.health().replay.ranges;
  assert.deepEqual(ranges.map(r => [r.name, r.position, !!r.completedAt]), [['Log A', 100, false], ['Log S', 700, true]]);
  assert.equal(d.nextReplay().name, 'Log A', 'the failing range is still tried once the others are done');
  await d.stop();

  const again = await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log S', start: 300, end: 700 }, { log: 'Log A', start: 100, end: 200 }], now: () => NOW });
  assert.equal(again.queued.length, 1, 'the finished range is queued again');
  assert.equal(again.queued[0].name, 'Log S');
  assert.equal(again.duplicates.length, 1, 'the unfinished one is still one request');
});

test('entries that cannot be read are never moved past: not by a replay, not by the live tail', async t => {
  const dirs = await tmp(t);
  let broken = true;
  const clientFactory = () => ({ api: 'rfc6962', async head() { return { treeSize: 5000 }; }, async read(start, size, batch) {
    const end = Math.min(size, start + batch);
    return Array.from({ length: end - start }, (_, i) => (broken ? { index: start + i, error: 'cannot parse' } : entryFor(start + i, [`name${start + i}.ai`])));
  } });
  await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 200 }], now: () => NOW });
  const d = make(dirs, { clientFactory, config: { batch: 64 } });
  await d.refreshIndex();

  await d.stepReplay(d.nextReplay());
  const held = d.health().replay.ranges[0];
  assert.equal(held.position, 100, 'the replay holds its position');
  assert.match(held.lastError, /could not be read; replay held/);

  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  tail.position = 1000; tail.treeSize = 5000;
  d.tails.set('id-a', tail);
  await d.stepTail(tail);
  assert.equal(tail.position, 1000, 'the live tail holds its position');
  assert.equal(tail.errors, 1);
  assert.match(tail.lastError, /could not be read; position held/);

  // One unreadable entry among readable ones is still passed: it is what the log holds.
  broken = false;
  d.tails.delete('id-a');
  await drain(d);
  assert.equal(d.health().replay.ranges[0].position, 200);
  tail.position = 4990; tail.consecutiveErrors = 0;
  d.tails.set('id-a', tail);
  await d.stepTail(tail);
  assert.equal(tail.position, 5000);
  await d.stop();
});

test('a replay waits while a live log is behind', async t => {
  const dirs = await tmp(t);
  let reads = 0;
  const clientFactory = () => ({ api: 'rfc6962', async head() { return { treeSize: 100000 }; }, async read(start, size, batch) {
    reads += 1;
    const end = Math.min(size, start + batch);
    return Array.from({ length: end - start }, (_, i) => entryFor(start + i, [`name${start + i}.ai`]));
  } });
  await ct.requestCtReplay({ dataDir: dirs.dataDir, ranges: [{ log: 'Log A', start: 100, end: 200 }], now: () => NOW });
  const d = make(dirs, { clientFactory, config: { batch: 64 } });
  await d.refreshIndex();
  const tail = d.newTail({ id: 'id-a', name: 'Log A', api: 'rfc6962', url: 'https://a.test/' });
  tail.position = 1000; tail.treeSize = 100000;
  d.tails.set('id-a', tail);
  await d.stepReplay(d.nextReplay());
  assert.equal(reads, 0, 'no replay read while the live log is 99,000 entries behind');
  tail.position = 100000;
  await d.stepReplay(d.nextReplay());
  assert.equal(reads, 2, 'the 100-entry range is read in two reads of 64 sent together');
  await d.stop();
});

test('the operator routes queue and report ranges, and refuse a request without the token', async t => {
  const dirs = await tmp(t);
  const routes = {};
  const app = { post: (route, ...handlers) => { routes[`POST ${route}`] = handlers; }, get: (route, ...handlers) => { routes[`GET ${route}`] = handlers; } };
  const parser = (req, res, next) => next();
  ct.registerCtReplayRoutes(app, { dataDir: dirs.dataDir, env: { DOMAINSCOUT_AGENT_TOKEN: 'agent-token-000000000000' }, jsonBody: parser });
  assert.equal(routes['POST /api/universe/ct/replay'][0], parser, 'the body is parsed before the handler');
  const call = async (key, req) => {
    const out = { status: 200, body: null, headers: {} };
    const res = { set(name, value) { out.headers[name] = value; return res; }, status(code) { out.status = code; return res; }, json(body) { out.body = body; return res; } };
    const handlers = routes[key];
    await handlers[handlers.length - 1]({ query: {}, headers: {}, get: name => req.headers?.[name.toLowerCase()], ...req }, res);
    return out;
  };
  const auth = { headers: { 'x-domainscout-token': 'agent-token-000000000000' } };
  assert.equal((await call('POST /api/universe/ct/replay', { body: { ranges: [{ log: 'Log A', start: 1, end: 9 }] } })).status, 401);
  assert.equal((await call('GET /api/universe/ct/replay', {})).status, 401);
  const bad = await call('POST /api/universe/ct/replay', { ...auth, body: { ranges: [{ log: 'Nobody', start: 1, end: 9 }] } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /unknown CT log/);
  const queued = await call('POST /api/universe/ct/replay', { ...auth, body: { ranges: [{ log: 'Log A', start: 1, end: 9 }], reason: 'window' } });
  assert.equal(queued.status, 202);
  assert.equal(queued.body.queued.length, 1);
  assert.equal(queued.headers['Cache-Control'], 'no-store');
  const report = await call('GET /api/universe/ct/replay', auth);
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.ranges.map(r => [r.name, r.start, r.end, r.position, r.remaining, r.reason]), [['Log A', 1, 9, 1, 8, 'window']]);
});
