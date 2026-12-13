'use strict';

// The registry drop watch is a drop source for the Expired view: against the
// real drop ledger, a watched extension shows its released names from the first
// observed day, and stops showing them when the lane is down.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-watch-expired-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = dataDir;
const db = require('../server/db');
const dropUniverse = require('../server/drop-universe');
const { createRegistryDropWatch } = require('../server/registry-drop-watch');

const DAY_MS = 86400000;
const START = Date.parse('2026-12-13T12:00:00Z');

function publish(dir, day, files) {
  const target = path.join(dir, day, 'ns-observed', 'co');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'summary.json'), '{}');
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(target, file), text);
}

const expiredNames = (coverage) => db.prepare(
  `SELECT domain FROM domains WHERE tld = '.co' AND ${dropUniverse.strictExpiredWhere(coverage)} ORDER BY domain`,
).all().map(row => row.domain);

test('released names of a watched extension appear in Expired from the first observed day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-watch-expired-universe-'));
  const clock = { ms: START };
  const registered = new Set(['kept.co']);
  const watch = createRegistryDropWatch({
    db, universeDir: dir, env: {}, now: () => clock.ms, log: { error() {} }, dropUniverse,
    fetchImpl: async (url) => {
      const domain = decodeURIComponent(url.split('/').pop());
      if (!registered.has(domain)) return { status: 404, headers: new Map(), json: async () => ({}) };
      return { status: 200, headers: new Map(), json: async () => ({ status: ['active'], events: [{ eventAction: 'expiration', eventDate: '2027-06-01T00:00:00Z' }] }) };
    },
  });
  const at = () => new Date(clock.ms);

  // Before the lane has read a day there is no source, so the view stays shut.
  assert.equal(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.co'], now: at() }).complete, false);

  publish(dir, '2026-12-13', { 'drops.tsv': 'gone\tco\nkept\tco\n', 'undelegated.tsv': 'longgone\tco\n' });
  await watch.tick({ budgetMs: 5000, sleep: async () => {} });

  const first = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.co'], now: at() });
  assert.equal(first.complete, true, first.reason || '');
  assert.deepEqual(first.partialWindowTlds, [{ tld: '.co', coveredFrom: '2026-12-13' }]);
  assert.deepEqual(expiredNames(first), ['gone.co', 'longgone.co']);
  assert.equal(db.prepare("SELECT lifecycle_stage FROM domains WHERE domain = 'longgone.co'").get().lifecycle_stage, 'released-earlier');

  // The next day: a quiet day still has its receipt, and a new release joins.
  clock.ms = START + DAY_MS;
  publish(dir, '2026-12-14', { 'drops.tsv': 'later\tco\n' });
  await watch.tick({ budgetMs: 5000, sleep: async () => {} });
  watch.publishCoverage({ force: true });
  const second = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.co'], now: at() });
  assert.equal(second.complete, true, second.reason || '');
  assert.deepEqual(expiredNames(second), ['gone.co', 'later.co', 'longgone.co']);

  // Somebody registers a released name: the ledger flips it and the day stays whole.
  dropUniverse.recordDropAvailability({
    domain: 'gone.co', registrationAvailable: false, availabilitySource: 'test', availabilityCheckedAt: at().toISOString(),
  });
  db.prepare("UPDATE domains SET registration_available = 0 WHERE domain = 'gone.co'").run();
  const third = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.co'], now: at() });
  assert.equal(third.complete, true, third.reason || '');
  assert.deepEqual(expiredNames(third), ['later.co', 'longgone.co']);

  // No zone day read for three days: the lane is down and the view shuts.
  clock.ms = START + 5 * DAY_MS;
  watch.publishCoverage({ force: true });
  const down = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.co'], now: at() });
  assert.equal(down.complete, false);
  assert.match(down.reason, /stale|missing/);
});

test('an extension whose source started before the window still needs every day', () => {
  dropUniverse.registerDropSource({ tld: '.zz', source: 'fixture-feed', sourceKind: 'deleted-domain-feed', coverageStartedOn: '2026-01-01' });
  dropUniverse.recordDropSourceStatus({ source: 'fixture-feed', provider: 'fixture', lastUpdate: '2026-12-13', checkedAt: new Date(START).toISOString() });
  dropUniverse.recordCoverageReceipt({ tld: '.zz', date: '2026-12-13', source: 'fixture-feed' });
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 3, tlds: ['.zz'], now: new Date(START) });
  assert.equal(coverage.complete, false);
  assert.equal(coverage.missingDayCount, 2);
  assert.deepEqual(coverage.partialWindowTlds, []);
});
