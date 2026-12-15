'use strict';

// Observed zones (.ai, .si): the capture survives a restart, a small or empty
// capture never stands for the day, and the health says what is really there.
// Each case is a production reading of 2026-12-01/02.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const oz = require('../server/observed-zones');

function memoryStore() {
  const objects = new Map();
  return {
    objects,
    get: async key => {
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

const latestKey = 'domainscout/corpora/zone-universe/v2/observed/ai/latest.json';
const latestOf = async store => JSON.parse((await store.get(latestKey)).toString());
const readRows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

// zone[name] = hosts[] (delegated) | absent (NXDOMAIN) | 'unknown'.
function fixture(t, { roster = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-truth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  const zone = {};
  const names = new Set(roster);
  const asked = [];
  const state = { day: '2026-12-01', probe: null, logs: [] };
  const dataDir = path.join(root, 'data');
  const work = path.join(root, 'work');
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'ai', DOMAINSCOUT_UNIVERSE_SCRATCH_DIR: path.join(root, 'scratch') };
  const defaultProbe = async name => {
    asked.push(name);
    const hosts = zone[name];
    if (hosts === 'unknown') return { status: 'unknown', reason: 'timeout' };
    return hosts ? { status: 'taken', nameservers: hosts } : { status: 'not_taken' };
  };
  const run = (day, { force = false, config = {} } = {}) => {
    state.day = day;
    return oz.createObservedZoneRunner({
      dataDir, universeDir: work, env, objectStore: store,
      now: () => new Date(day + 'T12:00:00Z'),
      log: { log: m => state.logs.push(m), error: m => state.logs.push(m) }, sleep: async () => {}, limiter: async () => {},
      probe: name => (state.probe || defaultProbe)(name),
      feeders: [{ name: 'fixture', collect: async () => ({ names: [...names] }) }],
      config: { retryPass: false, retries: 0, concurrency: 4, ...config },
    }).runZone({ tld: 'ai', day, force });
  };
  const health = () => JSON.parse(fs.readFileSync(oz.healthFile(dataDir, 'ai'), 'utf8'));
  return { root, store, zone, names, asked, state, dataDir, work, env, run, health, defaultProbe };
}

const rosterOf = n => Array.from({ length: n }, (_, i) => `n${String(i).padStart(4, '0')}.ai`);

test('a capture killed part way resumes on the same day: kept answers are not asked again and the day publishes whole', async t => {
  const roster = rosterOf(1200);
  const f = fixture(t, { roster });
  for (const name of roster) f.zone[name] = ['ns1.afternic.com', 'ns2.afternic.com'];
  f.zone['n0007.ai'] = undefined; // NXDOMAIN
  // First run dies (the deploy's SIGTERM) after 700 answers: the probe never returns again.
  let answered = 0;
  f.state.probe = name => {
    if (answered >= 700) return new Promise(() => {});
    answered += 1;
    return f.defaultProbe(name);
  };
  const first = f.run('2026-12-01');
  // Wait for the answers to reach the disk, however slow the machine (a fixed 150 ms failed under a loaded gate run).
  let kept = new Map();
  for (let i = 0; i < 200 && kept.size < 500; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
    try { kept = await oz.readAnswers(oz.answersFile(f.dataDir, 'ai', '2026-12-01')); } catch (_) { /* not written yet */ }
  }
  assert.ok(kept.size >= 500 && kept.size <= 700, `answers on disk before the kill: ${kept.size}`);
  assert.equal(f.health().status, 'running');
  assert.equal(f.store.objects.has(latestKey), false, 'nothing published by the killed run');
  void first; // never settles: the process is gone

  // A line cut off by the kill is ignored.
  fs.appendFileSync(oz.answersFile(f.dataDir, 'ai', '2026-12-01'), '["n9999.ai",1,["ns1.cut');

  f.state.probe = null;
  f.asked.length = 0;
  const second = await f.run('2026-12-01');
  assert.equal(second.complete, true, second.error);
  assert.equal(second.stats.queried, 1200);
  assert.equal(second.stats.delegated, 1199);
  assert.equal(second.stats.nxdomain, 1);
  assert.equal(f.asked.length, 1200 - kept.size, 'only the names without a kept answer are asked');
  for (const name of kept.keys()) assert.equal(f.asked.includes(name), false);
  const h = f.health();
  assert.equal(h.status, 'ok');
  assert.equal(h.resumed, kept.size);
  assert.equal(h.rosterSize, 1200);
  assert.equal(h.queried, 1200);
  assert.equal(fs.existsSync(oz.answersFile(f.dataDir, 'ai', '2026-12-01')), false, 'the answers file goes when the day publishes');
  assert.ok(f.state.logs.some(l => /resuming with \d+ of 1200 answers/.test(l)));
});

test('answers kept for another day are never used, and a day a gate refuses does not keep its answers', async t => {
  const roster = rosterOf(200);
  const f = fixture(t, { roster });
  for (const name of roster) f.zone[name] = ['ns1.afternic.com'];
  // Yesterday's leftover file says every name is gone.
  const stale = oz.answersFile(f.dataDir, 'ai', '2026-11-30');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, roster.map(n => JSON.stringify([n, 0])).join('\n') + '\n');
  const r = await f.run('2026-12-01');
  assert.equal(r.complete, true, r.error);
  assert.equal(r.stats.delegated, 200);
  assert.equal(f.asked.length, 200);
  assert.equal(fs.existsSync(stale), false);

  // Day two: the TLD servers answer NXDOMAIN for everything (a TLD-side fault). The gate refuses the
  // day, and the wrong answers are not resumed into the next attempt.
  f.asked.length = 0;
  f.state.probe = async name => { f.asked.push(name); return { status: 'not_taken' }; };
  const bad = await f.run('2026-12-02');
  assert.equal(bad.complete, false);
  assert.match(bad.error, /Delegated-loss share/);
  assert.equal(fs.existsSync(oz.answersFile(f.dataDir, 'ai', '2026-12-02')), false);
  f.state.probe = null;
  f.asked.length = 0;
  const good = await f.run('2026-12-02');
  assert.equal(good.complete, true, good.error);
  assert.equal(f.asked.length, 200, 'every name asked again after a refused day');
  assert.equal(good.stats.delegated, 200);
});

test('a small capture does not stand for the day once the roster has grown: the day is captured again in full', async t => {
  // 2026-12-01: .ai was captured with a 2,321-name roster; the roster then grew to 851,145 and every
  // later pass that day answered "complete" from the small capture.
  const f = fixture(t, { roster: rosterOf(60) });
  for (const name of rosterOf(1000)) f.zone[name] = ['ns1.afternic.com'];
  const small = await f.run('2026-12-01');
  assert.equal(small.complete, true, small.error);
  assert.equal(small.stats.queried, 60);

  // An interrupted forced run grew the stored roster and died before observing.
  const roster = await oz.loadRoster(f.store, 'domainscout/corpora/zone-universe/v2', 'ai');
  oz.mergeIntoRoster(roster, rosterOf(1000), { source: 'fixture', day: '2026-12-01' });
  await oz.saveRoster(f.store, 'domainscout/corpora/zone-universe/v2', roster);
  for (const name of rosterOf(1000)) f.names.add(name);

  f.asked.length = 0;
  const again = await f.run('2026-12-01'); // not forced: the boot-recovery pass
  assert.equal(again.complete, true, again.error);
  assert.equal(again.skipped, undefined, 'the small capture is not taken as the day');
  assert.equal(again.stats.queried, 1000);
  assert.equal(f.asked.length, 1000);
  assert.equal((await latestOf(f.store)).stats.rosterSize, 1000);
  const h = f.health();
  assert.equal(h.queried, 1000);
  assert.match(h.replaces.reason, /capture covered 60 names; the roster holds 1000/);
  assert.ok(f.state.logs.some(l => /stored capture does not stand/.test(l)));
});

test('a stored capture that queried nothing is captured again, not passed on as complete', async t => {
  const f = fixture(t, { roster: rosterOf(80) });
  for (const name of rosterOf(80)) f.zone[name] = ['ns1.afternic.com'];
  assert.equal((await f.run('2026-12-01')).complete, true);
  const latest = await latestOf(f.store);
  await f.store.put(latestKey, JSON.stringify({ ...latest, stats: { ...latest.stats, rosterSize: null, queried: 0 } }));
  f.asked.length = 0;
  const r = await f.run('2026-12-01');
  assert.equal(r.complete, true, r.error);
  assert.equal(r.skipped, undefined);
  assert.equal(f.asked.length, 80);
});

test('re-reading a published day keeps the true counts in the health and leaves the tape on disk untouched', async t => {
  // 2026-12-02 11:07: after a restart the status said ok / complete with rosterSize null, queried 0,
  // one second start to finish; and the day's tape was written again, so Sale Watch imported the
  // whole day a second time.
  const f = fixture(t, { roster: rosterOf(300) });
  for (const name of rosterOf(300)) f.zone[name] = ['ns1.afternic.com', 'ns2.afternic.com'];
  assert.equal((await f.run('2026-12-01')).complete, true);
  f.zone['n0003.ai'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  const full = await f.run('2026-12-02');
  assert.equal(full.complete, true, full.error);
  assert.equal(full.movement.departures, 1);
  const before = f.health();
  const tape = path.join(f.work, '2026-12-02/ns-observed/ai/movement.jsonl');
  const stat = fs.statSync(tape);
  assert.ok(readRows(tape).some(r => r.domain === 'n0003.ai' && r.selection === 'departures'));

  // The supervisor recorded the worker's death over the good record (see the supervisor test); the
  // next pass re-reads the stored capture.
  f.asked.length = 0;
  const again = await f.run('2026-12-02');
  assert.equal(again.complete, true);
  assert.equal(again.skipped, 'complete');
  assert.equal(again.republished, false);
  assert.equal(f.asked.length, 0);
  const h = f.health();
  assert.equal(h.status, 'ok');
  assert.equal(h.rosterSize, 300);
  assert.equal(h.queried, 300);
  assert.equal(h.delegated, 300);
  assert.equal(h.movement.departures, 1);
  assert.equal(h.runId, before.runId);
  assert.equal(h.startedAt, before.startedAt, 'the capture keeps its own times');
  assert.equal(h.durationMs, before.durationMs);
  assert.equal(h.attempts, 2);
  const after = fs.statSync(tape);
  assert.equal(after.mtimeMs, stat.mtimeMs, 'same run already on disk: not written again');
  assert.equal(after.ino, stat.ino);

  // A volume that lost the fragment gets it back, and a health file that was lost still reports the counts.
  fs.rmSync(path.join(f.work, '2026-12-02/ns-observed/ai'), { recursive: true });
  fs.rmSync(oz.healthFile(f.dataDir, 'ai'));
  const restored = await f.run('2026-12-02');
  assert.equal(restored.republished, true);
  assert.ok(readRows(tape).some(r => r.domain === 'n0003.ai'));
  const h2 = f.health();
  assert.equal(h2.queried, 300);
  assert.equal(h2.rosterSize, 300);
  assert.equal(h2.capturedAt, (await latestOf(f.store)).observedAt);
});

test('a roster that lost most of its names is refused before anything is observed', async t => {
  const f = fixture(t, { roster: rosterOf(400) });
  for (const name of rosterOf(400)) f.zone[name] = ['ns1.afternic.com'];
  assert.equal((await f.run('2026-12-01')).complete, true);
  // The stored roster comes back damaged: 30 names.
  const roster = oz.emptyRoster('ai');
  oz.mergeIntoRoster(roster, rosterOf(30), { source: 'fixture', day: '2026-12-01' });
  await oz.saveRoster(f.store, 'domainscout/corpora/zone-universe/v2', roster);
  f.names.clear();
  f.asked.length = 0;
  const r = await f.run('2026-12-02');
  assert.equal(r.complete, false);
  assert.match(r.error, /roster holds 30 names; the last capture \(2026-12-01\) had 400/);
  assert.equal(f.asked.length, 0);
  assert.equal((await latestOf(f.store)).day, '2026-12-01', 'the good day stays the latest');
  const h = await oz.observedHealth({ dataDir: f.dataDir, env: f.env, now: () => new Date('2026-12-02T12:00:00Z') });
  assert.equal(h.zones.ai.status, 'failed');
  assert.equal(h.alerts.length, 1);
});

test('health truth: ok with nothing queried is unverified and alerts; a running capture reports its counts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'ai' };
  const now = () => new Date('2026-12-02T14:00:00Z');
  const write = record => { fs.mkdirSync(path.dirname(oz.healthFile(dir, 'ai')), { recursive: true }); fs.writeFileSync(oz.healthFile(dir, 'ai'), JSON.stringify(record)); };

  // The record production served on 2026-12-02 14:16 UTC.
  write({ tld: 'ai', day: '2026-12-02', status: 'ok', phase: 'complete', lastGoodDay: '2026-12-02', startedAt: '2026-12-02T11:07:03.705Z', finishedAt: '2026-12-02T11:07:04.739Z', attempts: 2, rosterSize: null, queried: 0, delegated: 0, nxdomain: 0, unknown: 0 });
  let h = await oz.observedHealth({ dataDir: dir, env, now });
  assert.equal(h.zones.ai.status, 'unverified');
  assert.equal(h.zones.ai.claimedStatus, 'ok');
  assert.equal(h.zones.ai.stale, true);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0], /\.ai: day 2026-12-02 is marked complete but no names queried/);

  assert.equal(oz.captureShortfall({ rosterSize: 855889, queried: 855889 }), null);
  assert.match(oz.captureShortfall({ rosterSize: 855889, queried: 2321 }), /only 2321 of 855889/);
  assert.match(oz.captureShortfall({ rosterSize: 2321, queried: 2321 }, 851145), /roster holds 851145/);
  assert.match(oz.captureShortfall(null), /no names queried/);

  write({ tld: 'ai', day: '2026-12-02', status: 'ok', phase: 'complete', lastGoodDay: '2026-12-02', rosterSize: 855889, queried: 855889, delegated: 801629, nxdomain: 51113, unknown: 3147 });
  h = await oz.observedHealth({ dataDir: dir, env, now });
  assert.equal(h.zones.ai.status, 'ok');
  assert.equal(h.zones.ai.verdict.state, 'complete');
  assert.match(h.zones.ai.verdict.detail, /855889 of 855889 names queried, 801629 delegated/);
  assert.deepEqual(h.alerts, []);

  write({ tld: 'ai', day: '2026-12-02', status: 'running', phase: 'observing', lastGoodDay: '2026-12-01', rosterSize: 855889, queried: 0, resumed: 668000, progress: { phase: 'observing', done: 700000, total: 855889 } });
  h = await oz.observedHealth({ dataDir: dir, env, now });
  assert.equal(h.zones.ai.verdict.state, 'running');
  assert.match(h.alerts[0], /no good observed day for 2026-12-02; latest 2026-12-01 \(capture running \(observing, 700000 of 855889 names, 668000 answers kept/);
});

function fakeLeases() {
  const held = new Map();
  return {
    held,
    inspect: lane => held.get(lane) || null,
    reserve: (lane, meta) => { if (held.has(lane)) throw Object.assign(new Error('held'), { code: 'EEXIST' }); const lease = { token: 't-' + lane, filePath: '/tmp/none', ...meta }; held.set(lane, lease); return lease; },
    activate: () => {},
    release: lane => held.delete(lane),
  };
}

function fakeChild() {
  const handlers = {};
  return { pid: 4242, once(event, fn) { handlers[event] = fn; return this; }, emit(event, ...args) { return handlers[event]?.(...args); } };
}

test('supervisor: a worker that dies after publishing does not unpublish the day; a blank "ok" record is checked again', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-sup-truth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'ai' };
  const now = () => new Date('2026-12-02T10:50:00Z');
  const file = oz.healthFile(dir, 'ai');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const spawned = [];
  let child = null;
  const supervisor = oz.createObservedZoneSupervisor({
    dataDir: dir, universeDir: dir, env, now, leaseManager: fakeLeases(), killImpl: () => {}, log: { log() {}, error() {} },
    spawnImpl: (cmd, args) => { spawned.push(args); child = fakeChild(); return child; },
  });

  // 1. The blank record: claims the day, has no counts. It is not a reason to skip.
  fs.writeFileSync(file, JSON.stringify({ tld: 'ai', day: '2026-12-02', status: 'ok', phase: 'complete', lastGoodDay: '2026-12-02', rosterSize: null, queried: 0 }));
  let status = await supervisor.status('ai');
  assert.equal(status.complete, false);
  assert.equal(status.state, 'unverified');
  assert.match(status.detail, /marked complete but no names queried/);
  const started = await supervisor.runZone({ tld: 'ai' });
  assert.equal(started.started, true);
  assert.equal(spawned.length, 1);

  // 2. The worker publishes the day (true counts), lingers, and is killed: the day stands.
  const good = { tld: 'ai', day: '2026-12-02', status: 'ok', phase: 'complete', lastGoodDay: '2026-12-02', rosterSize: 855889, queried: 855889, delegated: 801629, nxdomain: 51113, unknown: 3147 };
  fs.writeFileSync(file, JSON.stringify(good));
  await child.emit('exit', null, 'SIGTERM');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.status, 'ok');
  assert.equal(after.queried, 855889);
  assert.match(after.workerExit, /SIGTERM/);
  status = await supervisor.status('ai');
  assert.equal(status.complete, true);
  assert.equal(status.state, 'complete');
  assert.deepEqual(await supervisor.runZone({ tld: 'ai' }), { skipped: 'complete', tld: 'ai', day: '2026-12-02' });
  assert.equal(spawned.length, 1, 'a good day is not started again');

  // 3. A worker killed mid-capture is a failed attempt, and the next pass starts it again.
  fs.writeFileSync(file, JSON.stringify({ tld: 'ai', day: '2026-12-02', status: 'running', phase: 'observing', lastGoodDay: '2026-12-01', rosterSize: 855889, queried: 0, progress: { done: 668000, total: 855889 } }));
  await supervisor.runZone({ tld: 'ai', force: true });
  await child.emit('exit', null, 'SIGTERM');
  const failed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(failed.status, 'failed');
  assert.match(failed.failureReason, /SIGTERM/);
  status = await supervisor.status('ai');
  assert.equal(status.complete, false);
  assert.equal(status.state, 'failed');
  assert.equal((await supervisor.runZone({ tld: 'ai' })).started, true);
});

test('listing sweep universe refuses an observed capture that queried nothing', () => {
  const source = fs.readFileSync(path.join(__dirname, '../server/sale-watch-listing-sweep.js'), 'utf8');
  assert.match(source, /captureShortfall\(run\.stats\)/);
  assert.match(oz.captureShortfall({ rosterSize: null, queried: 0 }), /no names queried/);
});

test('supervisor runAll runs observed zones sequentially by default, caps child heap, and drains queued zones on exit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-sup-seq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { DOMAINSCOUT_OBSERVED_ZONES: 'si,ai,io', NODE_OPTIONS: '--max-old-space-size=4096' };
  const now = () => new Date('2026-12-02T10:50:00Z');
  const spawned = [];
  const children = [];
  const supervisor = oz.createObservedZoneSupervisor({
    dataDir: dir, universeDir: dir, env, now, leaseManager: fakeLeases(), killImpl: () => {}, log: { log() {}, error() {} },
    spawnImpl: (_cmd, args, opts) => {
      spawned.push({ tld: args[1], nodeOptions: opts?.env?.NODE_OPTIONS || '' });
      const c = fakeChild();
      children.push(c);
      return c;
    },
  });

  const first = await supervisor.runAll();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].tld, 'si');
  assert.match(spawned[0].nodeOptions, /--max-old-space-size=1024/);
  assert.doesNotMatch(spawned[0].nodeOptions, /4096/);
  assert.equal(first[0].started, true);
  assert.equal(first[1].queued, true);
  assert.equal(first[2].queued, true);

  // Exiting .si automatically starts queued .ai
  await children[0].emit('exit', 0, null);
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].tld, 'ai');

  // Exiting .ai automatically starts queued .io
  await children[1].emit('exit', 0, null);
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].tld, 'io');
});
