'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  LIFECYCLES, classifyRegistryRecord, nextCheck, watchedZones, createRegistryDropWatch,
} = require('../server/registry-drop-watch');

const DAY_MS = 86400000;
const NOW = Date.parse('2026-12-13T16:00:00Z');
const co = LIFECYCLES.co;

// Records shaped like the .co registry's answers on 2026-12-13.
const record = (status, events) => ({
  httpStatus: 200,
  body: { status, events: Object.entries(events).map(([eventAction, eventDate]) => ({ eventAction, eventDate })) },
});
const REDEMPTION = record(
  ['server hold', 'server transfer prohibited', 'client transfer prohibited', 'pending delete', 'redemption period'],
  { registration: '2023-10-30T00:00:00.0Z', expiration: '2026-10-30T23:59:59.0Z', 'last changed': '2026-12-12T03:00:00.0Z' },
);
const PENDING_DELETE = record(
  ['server hold', 'server transfer prohibited', 'client transfer prohibited', 'pending delete', 'pending delete'],
  { registration: '2023-09-28T00:00:00.0Z', expiration: '2026-09-28T23:59:59.0Z', 'last changed': '2026-12-09T05:00:00.0Z' },
);
const AUTO_RENEWED_ON_HOLD = record(
  ['client hold', 'auto renew period'],
  { registration: '2017-12-02T00:00:00.0Z', expiration: '2027-12-02T23:59:59.0Z', 'last changed': '2026-12-03T01:00:00.0Z' },
);
const HOLD_ON_EXPIRY_DAY = record(
  ['client hold'],
  { registration: '2014-12-14T00:00:00.0Z', expiration: '2026-12-13T23:59:59.0Z', 'last changed': '2026-12-13T02:00:00.0Z' },
);
const HELD_NOT_EXPIRING = record(
  ['server transfer prohibited', 'client hold', 'client transfer prohibited'],
  { registration: '2026-11-16T00:00:00.0Z', expiration: '2027-11-16T23:59:59.0Z', 'last changed': '2026-11-21T00:00:00.0Z' },
);
const ACTIVE = record(
  ['client transfer prohibited'],
  { registration: '2010-02-25T00:00:00.0Z', expiration: '2027-02-24T23:59:59.0Z', 'last changed': '2026-01-28T00:00:00.0Z' },
);

test('a registry record is read as its lifecycle stage with an estimated release', () => {
  const redemption = classifyRegistryRecord(REDEMPTION, co, NOW);
  assert.equal(redemption.stage, 'redemption');
  // Deleted 12-12, thirty days of redemption and five of pending delete.
  assert.equal(redemption.dropAt, '2027-01-16T03:00:00.000Z');
  assert.equal(redemption.registryExpiry, '2026-10-30T23:59:59.000Z');

  const pending = classifyRegistryRecord(PENDING_DELETE, co, NOW);
  assert.equal(pending.stage, 'pending-delete');
  assert.equal(pending.dropAt, '2026-12-14T05:00:00.000Z');

  // The registry moved the printed expiry a year ahead on the expiry day.
  const renewed = classifyRegistryRecord(AUTO_RENEWED_ON_HOLD, co, NOW);
  assert.equal(renewed.stage, 'expired');
  assert.equal(renewed.registryExpiry, '2026-12-02T23:59:59.000Z');
  assert.equal(renewed.dropAt, new Date(Date.parse('2026-12-02T23:59:59Z') + 77 * DAY_MS).toISOString());

  assert.equal(classifyRegistryRecord(HOLD_ON_EXPIRY_DAY, co, NOW).stage, 'expired');
  assert.equal(classifyRegistryRecord(HELD_NOT_EXPIRING, co, NOW).stage, 'registered');
  assert.equal(classifyRegistryRecord(HELD_NOT_EXPIRING, co, NOW).dropAt, null);
  assert.equal(classifyRegistryRecord(ACTIVE, co, NOW).stage, 'registered');
  assert.equal(classifyRegistryRecord({ httpStatus: 404, body: null }, co, NOW).stage, 'released');
  assert.equal(classifyRegistryRecord({ httpStatus: 500, body: null }, co, NOW), null);
});

test('a name in pending delete is asked for hourly once its release is near', () => {
  const far = nextCheck({ stage: 'pending-delete', dropAt: new Date(NOW + 3 * DAY_MS).toISOString() }, co, NOW);
  assert.equal(far.at, NOW + 3 * DAY_MS - 12 * 3600000);
  assert.equal(far.priority, 0);
  const near = nextCheck({ stage: 'pending-delete', dropAt: new Date(NOW + 3600000).toISOString() }, co, NOW);
  assert.equal(near.at, NOW + 3600000);
  const overdue = nextCheck({ stage: 'pending-delete', dropAt: new Date(NOW - DAY_MS).toISOString() }, co, NOW);
  assert.equal(overdue.at, NOW + 3600000);
});

test('only zones with a lifecycle are watched', () => {
  assert.deepEqual(watchedZones({}), ['co']);
  assert.deepEqual(watchedZones({ DOMAINSCOUT_DROP_WATCH_ZONES: '' }), []);
  assert.deepEqual(watchedZones({ DOMAINSCOUT_DROP_WATCH_ZONES: 'co,si' }), ['co']);
  // An unrelated registry is one lifecycle entry, not new code.
  assert.deepEqual(watchedZones({}, { example: {} }), ['example']);
});

function rig(answers, { zone = 'co', lifecycles = LIFECYCLES } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-watch-'));
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, base_name TEXT, tld TEXT NOT NULL, stream TEXT NOT NULL,
    source TEXT, status TEXT DEFAULT 'active', auction_end TEXT, age_years INTEGER, registration_available INTEGER,
    availability_checked_at TEXT, quality_score INTEGER DEFAULT 0, quality_reasons TEXT, length INTEGER,
    has_numbers INTEGER DEFAULT 0, has_hyphens INTEGER DEFAULT 0, drop_date TEXT, expiry_date TEXT, registry_expiry TEXT,
    discovered_at TEXT, saved INTEGER DEFAULT 0, notes TEXT, UNIQUE(domain, stream))`);
  const clock = { ms: NOW };
  const asked = [];
  const events = [];
  const watch = createRegistryDropWatch({
    db, universeDir: dir, env: {}, lifecycles, now: () => clock.ms, log: { error() {} },
    computeQuality: () => ({ quality_score: 7, quality_reasons: 'test' }),
    recordDropEvent: event => events.push(event),
    fetchImpl: async url => {
      const domain = decodeURIComponent(url.split('/').pop());
      asked.push(domain);
      const answer = typeof answers === 'function' ? answers(domain) : answers[domain];
      if (!answer) return { status: 404, headers: new Map(), json: async () => ({}) };
      if (answer.httpStatus !== 200) return { status: answer.httpStatus, headers: new Map(Object.entries(answer.headers || {})), json: async () => ({}) };
      return { status: 200, headers: new Map(), json: async () => answer.body };
    },
  });
  const publish = (day, files) => {
    const target = path.join(dir, day, 'ns-observed', zone);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'summary.json'), '{}');
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(target, file), text);
  };
  const run = () => watch.tick({ budgetMs: 5000, sleep: async () => {} });
  const row = (domain, stream) => db.prepare('SELECT * FROM domains WHERE domain = ? AND stream = ?').get(domain, stream);
  const watched = domain => db.prepare('SELECT * FROM registry_drop_watch WHERE domain = ?').get(domain);
  return { db, watch, clock, asked, events, publish, run, row, watched };
}

test('names that left the zone are followed from redemption to release', async () => {
  const answers = { 'acadex.co': REDEMPTION, 'checkstack.co': PENDING_DELETE, 'held.co': HELD_NOT_EXPIRING };
  const r = rig(answers);
  r.publish('2026-12-13', {
    'drops.tsv': 'acadex\tco\t2026-12-12\ncheckstack\tco\t2026-12-12\nheld\tco\t2026-12-12\n',
    'undelegated.tsv': 'acadex\tco\ncheckstack\tco\nheld\tco\nlonggone\tco\nBAD NAME\tco\n',
  });
  await r.run();

  const acadex = r.row('acadex.co', 'pending-delete');
  assert.equal(acadex.lifecycle_stage, 'redemption');
  assert.equal(acadex.auction_end, '2027-01-16T03:00:00.000Z');
  assert.equal(acadex.drop_date, '2027-01-16');
  assert.equal(acadex.expiry_date, null);
  assert.equal(acadex.registry_expiry, '2026-10-30T23:59:59.000Z');
  assert.equal(acadex.source, 'Registry Drop Watch');
  assert.equal(acadex.base_name, 'acadex');
  assert.equal(acadex.quality_score, 7);
  assert.equal(r.row('checkstack.co', 'pending-delete').lifecycle_stage, 'pending-delete');
  // Held for another reason: watched, never shown as expiring.
  assert.equal(r.row('held.co', 'pending-delete'), undefined);
  assert.equal(r.watched('held.co').stage, 'registered');
  // The registry had already let this one go before the first look: it is free
  // today and the row says its release day was not seen.
  assert.equal(r.watched('longgone.co').closed_reason, 'not-registered');
  const longgone = r.row('longgone.co', 'just-dropped');
  assert.equal(longgone.lifecycle_stage, 'released-earlier');
  assert.equal(longgone.registration_available, 1);
  assert.equal(longgone.drop_date, '2026-12-13');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].domain, 'longgone.co');
  assert.equal(r.events[0].registrationAvailable, true);
  assert.equal(r.events[0].sourceEventAt, '2026-12-13T00:00:00.000Z');
  assert.match(r.events[0].priorRegisteredEvidence, /recorded by DomainScout as a registered name before 2026-12-13/);
  assert.equal(r.watched('bad name.co'), undefined);
  // Fresh departures are asked for before the first-look backlog.
  assert.deepEqual(r.asked.slice(0, 3).sort(), ['acadex.co', 'checkstack.co', 'held.co']);
  assert.equal(r.asked[3], 'longgone.co');

  // Nothing is due again until the registry's stage can have changed.
  const before = r.asked.length;
  await r.run();
  assert.equal(r.asked.length, before);

  // The pending-delete name is released the next day.
  delete answers['checkstack.co'];
  r.clock.ms = Date.parse('2026-12-14T06:00:00Z');
  await r.run();
  assert.equal(r.row('checkstack.co', 'pending-delete'), undefined);
  const dropped = r.row('checkstack.co', 'just-dropped');
  assert.equal(dropped.drop_date, '2026-12-14');
  assert.equal(dropped.registration_available, 1);
  assert.equal(dropped.lifecycle_stage, 'released');
  assert.equal(dropped.availability_checked_at, '2026-12-14T06:00:00.000Z');
  assert.equal(r.watched('checkstack.co').closed_reason, 'released');
  assert.equal(r.events.length, 2);
  assert.equal(r.events[1].domain, 'checkstack.co');
  assert.equal(r.events[1].sourceEventAt, '2026-12-14T00:00:00.000Z');
  assert.equal(r.events[1].releasedAt, '2026-12-14T06:00:00.000Z');
  assert.match(r.events[1].priorRegisteredEvidence, /pending-delete on 2026-12-13/);

  const health = r.watch.computeHealth();
  assert.equal(health.zones.co.watching.redemption, 1);
  assert.equal(health.zones.co.releasedLast7Days, 1);
  assert.equal(health.zones.co.lastZoneDay, '2026-12-13');
});

test('a restored name leaves the Pending view, and a later expiry reopens the watch', async () => {
  const answers = { 'acadex.co': REDEMPTION };
  const r = rig(answers);
  r.publish('2026-12-13', { 'drops.tsv': 'acadex\tco\t2026-12-12\n', 'undelegated.tsv': 'acadex\tco\n' });
  await r.run();
  assert.ok(r.row('acadex.co', 'pending-delete'));

  answers['acadex.co'] = ACTIVE;
  r.clock.ms = NOW + 8 * DAY_MS;
  await r.run();
  assert.equal(r.row('acadex.co', 'pending-delete'), undefined);
  assert.equal(r.watched('acadex.co').closed_reason, 'renewed');

  // A year later it leaves the zone again.
  answers['acadex.co'] = REDEMPTION;
  r.clock.ms = NOW + 370 * DAY_MS;
  const day = new Date(r.clock.ms).toISOString().slice(0, 10);
  r.publish(day, { 'drops.tsv': 'acadex\tco\tx\n', 'undelegated.tsv': '' });
  await r.run();
  assert.equal(r.watched('acadex.co').closed_at, null);
  assert.equal(r.row('acadex.co', 'pending-delete').lifecycle_stage, 'redemption');
});

test('a registry that refuses is left alone for a while and nothing is lost', async () => {
  let refuse = true;
  const r = rig(domain => (refuse ? { httpStatus: 429, headers: { 'retry-after': '120' } } : REDEMPTION));
  r.publish('2026-12-13', { 'drops.tsv': 'one\tco\tx\ntwo\tco\tx\nc\tco\nd\tco\ne\tco\nf\tco\ng\tco\nh\tco\n', 'undelegated.tsv': '' });
  await r.run();
  // A refusal stops the zone: only the lookups already on their way were sent.
  assert.equal(r.asked.length, LIFECYCLES.co.concurrency);
  assert.equal(r.asked.length, 1);
  assert.equal(r.row('one.co', 'pending-delete'), undefined);
  assert.match(r.watch.computeHealth().zones.co.cooldownUntil, /^2026-12-13T16:02/);

  refuse = false;
  r.clock.ms = NOW + 30 * 60000;
  await r.run();
  assert.equal(r.row('one.co', 'pending-delete').lifecycle_stage, 'redemption');
  assert.equal(r.row('two.co', 'pending-delete').lifecycle_stage, 'redemption');
});

test('the lane reports itself down when no zone day arrives', async () => {
  const r = rig({});
  assert.equal(r.watch.computeHealth().zones.co.ok, false);
  r.publish('2026-12-13', { 'drops.tsv': '', 'undelegated.tsv': '' });
  await r.run();
  assert.equal(r.watch.computeHealth().zones.co.ok, true);
  r.clock.ms = NOW + 3 * DAY_MS;
  const health = r.watch.computeHealth();
  assert.equal(health.zones.co.ok, false);
  assert.match(health.zones.co.reason, /no observed \.co day read since 2026-12-13/);
});

test('a second registry is a lifecycle entry', async () => {
  const lifecycles = { example: { rdapBase: 'https://rdap.example/domain/', graceDays: 10, redemptionDays: 20, pendingDeleteDays: 3, minIntervalMs: 0 } };
  const r = rig({ 'orchard.example': REDEMPTION }, { zone: 'example', lifecycles });
  r.publish('2026-12-13', { 'drops.tsv': 'orchard\texample\tx\n', 'undelegated.tsv': '' });
  await r.run();
  const row = r.row('orchard.example', 'pending-delete');
  assert.equal(row.tld, '.example');
  assert.equal(row.auction_end, new Date(Date.parse('2026-12-12T03:00:00Z') + 23 * DAY_MS).toISOString());
});

test('a saved name keeps its row when the watch ends', async () => {
  const answers = { 'acadex.co': REDEMPTION, 'orchard.co': REDEMPTION };
  const r = rig(answers);
  r.publish('2026-12-13', { 'drops.tsv': 'acadex\tco\tx\norchard\tco\tx\n', 'undelegated.tsv': '' });
  await r.run();
  r.db.prepare("UPDATE domains SET saved = 1 WHERE domain = 'acadex.co'").run();
  answers['acadex.co'] = ACTIVE;
  answers['orchard.co'] = ACTIVE;
  r.clock.ms = NOW + 8 * DAY_MS;
  await r.run();
  const kept = r.row('acadex.co', 'pending-delete');
  assert.equal(kept.saved, 1);
  assert.equal(kept.lifecycle_stage, 'renewed');
  assert.equal(kept.auction_end, null);
  assert.equal(r.row('orchard.co', 'pending-delete'), undefined);
});

test('names whose label is live in another observed zone get their first look before the rest of the backlog', async () => {
  const { markSiblings } = require('../server/drop-watch-sibling-thread');
  const answers = {};
  const r = rig(answers);
  r.db.exec(`CREATE TABLE sibling_tld_status (
    base_name TEXT NOT NULL, tld TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
    checked_at TEXT NOT NULL, PRIMARY KEY (base_name, tld)) WITHOUT ROWID`);
  r.publish('2026-12-13', { 'undelegated.tsv': 'aaa\tco\nbbb\tco\nlumen\tco\nzzz\tco\n' });
  await r.watch.ingestRecent();
  const result = await markSiblings({
    db: r.db, tld: 'co', siblingZones: ['ai', 'io', 'co'], backlogPriority: 3, siblingPriority: 5, pauseMs: 0,
    loadLabels: async zone => new Set(zone === 'ai' ? ['lumen', 'other'] : ['lumen']),
  });
  assert.deepEqual({ matched: result.matched, prioritized: result.prioritized, recorded: result.recorded }, { matched: 1, prioritized: 1, recorded: 2 });
  assert.deepEqual(result.zones, { ai: 2, io: 1 });
  assert.deepEqual(
    r.db.prepare("SELECT tld, status, source FROM sibling_tld_status WHERE base_name = 'lumen' ORDER BY tld").all(),
    [{ tld: '.ai', status: 'taken', source: 'observed-zone' }, { tld: '.io', status: 'taken', source: 'observed-zone' }],
  );
  await r.run();
  assert.equal(r.asked[0], 'lumen.co');
  assert.equal(r.asked.length, 4);
  // Waiting first looks are not counted as overdue urgent work.
  const health = r.watch.computeHealth();
  assert.equal(health.zones.co.ok, true);
});

test('the sibling pass runs once for each observed zone day', async () => {
  const calls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-watch-siblings-'));
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, base_name TEXT, tld TEXT NOT NULL, stream TEXT NOT NULL,
    source TEXT, status TEXT DEFAULT 'active', auction_end TEXT, age_years INTEGER, registration_available INTEGER,
    availability_checked_at TEXT, quality_score INTEGER DEFAULT 0, quality_reasons TEXT, length INTEGER,
    has_numbers INTEGER DEFAULT 0, has_hyphens INTEGER DEFAULT 0, drop_date TEXT, expiry_date TEXT, registry_expiry TEXT,
    discovered_at TEXT, saved INTEGER DEFAULT 0, notes TEXT, UNIQUE(domain, stream))`);
  const watch = createRegistryDropWatch({
    db, universeDir: dir, env: {}, now: () => NOW, log: { error() {} },
    fetchImpl: async () => ({ status: 404, headers: new Map(), json: async () => ({}) }),
    markSiblings: async (request) => { calls.push(request); return { matched: 3 }; },
  });
  const target = path.join(dir, '2026-12-13', 'ns-observed', 'co');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'summary.json'), '{}');
  fs.writeFileSync(path.join(target, 'undelegated.tsv'), 'aaa\tco\n');
  await watch.tick({ budgetMs: 1000, sleep: async () => {} });
  await watch.siblingsSettled();
  await watch.tick({ budgetMs: 1000, sleep: async () => {} });
  await watch.siblingsSettled();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { tld: 'co', day: '2026-12-13', backlogPriority: 3, siblingPriority: 5 });
  assert.equal(watch.computeHealth().zones.co.siblings.matched, 3);
});


test('runZone caps busy_timeout and yields cleanly without double-blocking on SQLITE_BUSY', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-watch-busy-'));
  const dbFile = path.join(dir, 'domains.db');
  const db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 15000');
  db.exec(`CREATE TABLE domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, base_name TEXT, tld TEXT NOT NULL, stream TEXT NOT NULL,
    source TEXT, status TEXT DEFAULT 'active', auction_end TEXT, age_years INTEGER, registration_available INTEGER,
    availability_checked_at TEXT, quality_score INTEGER DEFAULT 0, quality_reasons TEXT, length INTEGER,
    has_numbers INTEGER DEFAULT 0, has_hyphens INTEGER DEFAULT 0, drop_date TEXT, expiry_date TEXT, registry_expiry TEXT,
    discovered_at TEXT, saved INTEGER DEFAULT 0, notes TEXT, UNIQUE(domain, stream))`);
  const locker = new Database(dbFile);
  try {
    const watch = createRegistryDropWatch({
      db, universeDir: dir, env: {}, now: () => NOW, log: { error() {} },
      fetchImpl: async () => ({ status: 404, headers: new Map(), json: async () => ({}) }),
    });
    const target = path.join(dir, '2026-12-13', 'ns-observed', 'co');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'summary.json'), '{}');
    fs.writeFileSync(path.join(target, 'undelegated.tsv'), 'busytest\tco\n');
    await watch.ingestRecent();

    // Hold a write lock from another connection so apply() hits SQLITE_BUSY.
    locker.exec('BEGIN IMMEDIATE');
    const t0 = Date.now();
    const res = await watch.runZone('co', { budgetMs: 5000, sleep: async () => {} });
    const elapsed = Date.now() - t0;
    locker.exec('ROLLBACK');

    assert.equal(res.busy, 1);
    assert.equal(res.failed || 0, 0);
    assert.ok(elapsed < 3000, `expected fast SQLITE_BUSY yield (<3000ms), took ${elapsed}ms`);
    // Restores the connection's original busy_timeout afterward.
    assert.equal(db.pragma('busy_timeout', { simple: true }), 15000);
    // Domain failure counter was NOT penalized for the local DB lock.
    const row = db.prepare('SELECT failures FROM registry_drop_watch WHERE domain = ?').get('busytest.co');
    assert.equal(row.failures, 0);
  } finally {
    try { locker.close(); } catch {}
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
