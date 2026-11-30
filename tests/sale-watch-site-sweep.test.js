'use strict';

// The site sweep looks at the site of every name that left a seller about once
// a day and sends a name with a newly working site to the front of the probe
// queue. It decides nothing itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ensureReconstructionSchema } = require('../server/sale-watch-reconstruction');
const sweep = require('../server/sale-watch-site-sweep');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const day = n => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
function buildDb() {
  const db = new Database(':memory:');
  ensureReconstructionSchema(db);
  return db;
}
function add(db, domain, { state = 'probing', left = 5, nextProbeAt = day(-20), priority = 3 } = {}) {
  db.prepare(`INSERT INTO sale_watch_candidates(domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, probe_priority, evidence_json, updated_at)
    VALUES (?, ?, ?, 'zone-seller-departure', ?, ?, ?, 1, ?, '{}', ?)`).run(domain, day(left), day(left), day(left), state, nextProbeAt, priority, new Date(NOW).toISOString());
}
const site = title => ({ active: true, parked: false, placeholder: false, title });
const nothing = { active: false, parked: false, error: 'ENOTFOUND' };
const cand = (db, domain) => db.prepare('SELECT next_probe_at, probe_priority FROM sale_watch_candidates WHERE domain = ?').get(domain);

test('a name whose site has gone up is sent to the front of the probe queue; a name with nothing built is left alone', async () => {
  const db = buildDb();
  add(db, 'computefactory.com', { left: 22 });
  add(db, 'vulpinecompute.com', { left: 12 });
  add(db, 'parkedname.com', { left: 3 });
  const asked = [];
  const inspect = async domain => { asked.push(domain); return domain === 'computefactory.com' ? site('Compute Factory · Live GPU rental prices') : domain === 'parkedname.com' ? { active: false, parked: true, title: 'parkedname.com is for sale' } : nothing; };
  const r = await sweep.runSiteSweep(db, { inspect, clock: () => NOW, budgetMs: 1 });
  assert.deepEqual(asked.sort(), ['computefactory.com', 'parkedname.com', 'vulpinecompute.com']);
  assert.equal(r.checked, 3);
  assert.equal(r.built, 1);
  assert.equal(r.promoted, 1);
  assert.deepEqual(cand(db, 'computefactory.com'), { next_probe_at: new Date(NOW).toISOString(), probe_priority: -1 });
  assert.deepEqual(cand(db, 'vulpinecompute.com'), { next_probe_at: day(-20), probe_priority: 3 });
  assert.deepEqual(cand(db, 'parkedname.com'), { next_probe_at: day(-20), probe_priority: 3 });
  db.close();
});

test('each name is looked at once a day: a second pass the same day asks nothing, the next day asks again', async () => {
  const db = buildDb();
  add(db, 'waiting.com');
  add(db, 'builtalready.com');
  let asked = [];
  let clock = NOW;
  const inspect = async domain => { asked.push(domain); return domain === 'builtalready.com' ? site('A business') : nothing; };
  await sweep.runSiteSweep(db, { inspect, clock: () => clock, budgetMs: 1 });
  asked = [];
  clock = NOW + 3 * 3600000;
  await sweep.runSiteSweep(db, { inspect, clock: () => clock, budgetMs: 1 });
  assert.deepEqual(asked, [], 'three hours later');
  clock = NOW + 26 * 3600000;
  const next = await sweep.runSiteSweep(db, { inspect, clock: () => clock, budgetMs: 1 });
  assert.deepEqual(asked, ['waiting.com'], 'a day later: the unbuilt name again; the built one is the wave\'s to follow');
  assert.equal(next.promoted, 0);
  db.close();
});

test('only names off a seller and not on another seller or parking platform, within 180 days, are swept', async () => {
  const db = buildDb();
  add(db, 'fresh.com', { state: 'exited' });
  add(db, 'detected.com', { state: 'detected' });
  add(db, 'onparking.com', { state: 'parked-watch' });
  add(db, 'gone.com', { state: 'dropped' });
  add(db, 'ancient.com', { left: 400 });
  const asked = [];
  await sweep.runSiteSweep(db, { inspect: async d => { asked.push(d); return nothing; }, clock: () => NOW, budgetMs: 1 });
  assert.deepEqual(asked.sort(), ['detected.com', 'fresh.com']);
  db.close();
});

test('the walk resumes from its cursor across runs and wraps when it reaches the end', async () => {
  const db = buildDb();
  for (const name of ['a1.com', 'b2.com', 'c3.com', 'd4.com', 'e5.com']) add(db, name);
  const asked = [];
  const inspect = async d => { asked.push(d); return nothing; };
  let ticks = 0;
  // The budget ends after the first batch of two.
  const first = await sweep.runSiteSweep(db, { inspect, batch: 2, budgetMs: 5, clock: () => NOW + (ticks++ > 2 ? 10 : 0) });
  assert.deepEqual(asked, ['a1.com', 'b2.com']);
  assert.equal(first.cursor, 2);
  await sweep.runSiteSweep(db, { inspect, batch: 2, budgetMs: 1e9, clock: () => NOW });
  assert.deepEqual(asked, ['a1.com', 'b2.com', 'c3.com', 'd4.com', 'e5.com'], 'every name once');
  assert.ok(sweep.sweepStatus(db).cycleCompletedAt);
  db.close();
});

test('it runs as a database job in a child process, started only where the reconstruction lane runs', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  assert.match(server, /runDbJob\('sale-watch-site-sweep'/);
  assert.match(server, /const SITE_SWEEP_ENABLED = RECON_ENABLED &&/);
  // The job answers { ok, result }; a run that checked names is followed at once by the next.
  assert.match(server, /const counts = result && result\.result \? result\.result : result;/);
  assert.match(server, /if \(!counts \|\| !counts\.checked\) pauseMs = 10 \* 60_000;/);
  assert.ok(Object.keys(require('../server/db-jobs').JOBS).includes('sale-watch-site-sweep'));
});
