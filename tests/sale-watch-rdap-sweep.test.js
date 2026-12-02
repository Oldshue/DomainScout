'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { ensureReconstructionSchema } = require('../server/sale-watch-reconstruction');
const { rdapSweep } = require('../server/sale-watch-rdap-sweep');

const NOW = new Date('2026-09-16T20:20:00Z');

function buildDb() {
  const db = new Database(':memory:');
  ensureReconstructionSchema(db);
  return db;
}

function insertCandidate(db, overrides = {}) {
  const evidence = overrides.evidence !== undefined ? overrides.evidence : {
    domain: overrides.domain || 'example.com',
    tier: 'suspected',
    sellerNameservers: ['ns1.afternic.com'],
    buyerNameservers: [],
    reportDate: overrides.exit_observed_day || '2026-09-10',
    venue: 'Afternic',
    discovery: {
      structurallyMoved: true,
      departureDate: overrides.exit_observed_day || '2026-09-10',
      movement: { cohortSize: overrides.cohortSize ?? 1, currentClass: 'other' },
    },
  };
  const row = {
    domain: 'example.com',
    first_seen_day: '2026-08-01',
    last_seen_day: '2026-09-10',
    last_stream: 'godaddy-auction',
    last_price: null,
    exit_observed_day: '2026-09-10',
    state: 'exited',
    next_probe_at: '2026-09-10',
    probe_count: 0,
    outcome: null,
    outcome_tier: null,
    evidence_json: JSON.stringify(evidence),
    updated_at: '2026-09-10T00:00:00Z',
    ...overrides,
  };
  delete row.evidence;
  delete row.cohortSize;
  db.prepare(`
    INSERT INTO sale_watch_candidates
      (domain, first_seen_day, last_seen_day, last_stream, last_price, exit_observed_day, state, next_probe_at, probe_count, outcome, outcome_tier, evidence_json, updated_at)
    VALUES (@domain, @first_seen_day, @last_seen_day, @last_stream, @last_price, @exit_observed_day, @state, @next_probe_at, @probe_count, @outcome, @outcome_tier, @evidence_json, @updated_at)
  `).run(row);
  return db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get(row.domain);
}

function getRow(db, domain) {
  return db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get(domain);
}

function near(iso, ms, toleranceMs = 5000) {
  return Math.abs(Date.parse(iso) - ms) < toleranceMs;
}

test('(a) transfer 5 days before exit, small cohort -> promoted for immediate full probe', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'a.com', exit_observed_day: '2026-09-10', cohortSize: 3 });
  const inspectRdap = async () => ({
    transferAt: '2026-09-05T00:00:00Z', pendingTransfer: false, registrar: 'Example Registrar',
    registrarId: '1234', statuses: [], events: [], checkedAt: '2026-09-16T20:20:00Z',
  });
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.deepEqual(result, { scanned: 1, checked: 1, seller: 0, sellerOldUnchecked: 0, sellerUnchecked: 0, sellerUnreadFirst: 0, sellerUnreadChecked: 0, sellerRechecked: 0, failedUnread: 0, cooling: 0, coolingSkips: 0, requeued: result.requeued, transfers: 1, pending: 0, expirations: 0, deferred: 0, errors: 0, ms: result.ms });
  const row = getRow(db, 'a.com');
  assert.equal(row.probe_priority, 1);
  assert.ok(near(row.next_probe_at, NOW.getTime()), 'next_probe_at is ~now');
  const evidence = JSON.parse(row.evidence_json);
  assert.equal(evidence.discovery.rdap.registrar, 'Example Registrar');
  assert.deepEqual(evidence.discovery.transferEvidence, {
    transferAt: '2026-09-05T00:00:00Z', pendingTransfer: false, registrarChanged: false,
    observedAt: '2026-09-16T20:20:00Z', toRegistrar: 'Example Registrar',
  });
  const observations = db.prepare("SELECT * FROM sale_watch_observations WHERE domain=? AND kind='rdap'").all('a.com');
  assert.equal(observations.length, 1);
});

test('(b) large cohort (>=100), no transfer -> deferred to exit+14 off-market check', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'b.com', exit_observed_day: '2026-09-10', cohortSize: 500 });
  const inspectRdap = async () => ({
    transferAt: null, pendingTransfer: false, registrar: null, registrarId: null,
    statuses: [], events: [], checkedAt: '2026-09-16T20:20:00Z',
  });
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.deferred, 1);
  assert.equal(result.transfers, 0);
  assert.equal(result.pending, 0);
  const row = getRow(db, 'b.com');
  assert.equal(row.probe_priority, 4);
  assert.equal(row.next_probe_at, '2026-09-24');
});

test('(c) small cohort, no transfer -> next_probe_at/probe_priority left untouched', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'c.com', exit_observed_day: '2026-09-10', cohortSize: 2, next_probe_at: '2026-09-10T00:00:00Z' });
  const before = getRow(db, 'c.com');
  const inspectRdap = async () => ({
    transferAt: null, pendingTransfer: false, registrar: null, registrarId: null,
    statuses: [], events: [], checkedAt: '2026-09-16T20:20:00Z',
  });
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.deferred, 0);
  assert.equal(result.transfers, 0);
  const row = getRow(db, 'c.com');
  assert.equal(row.next_probe_at, before.next_probe_at);
  assert.equal(row.probe_priority, before.probe_priority);
});

test('(d) pendingTransfer true -> promoted for immediate full probe', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'd.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  const inspectRdap = async () => ({
    transferAt: null, pendingTransfer: true, registrar: 'Other Registrar', registrarId: null,
    statuses: ['pendingTransfer'], events: [], checkedAt: '2026-09-16T20:20:00Z',
  });
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.pending, 1);
  const row = getRow(db, 'd.com');
  assert.equal(row.probe_priority, 1);
  assert.ok(near(row.next_probe_at, NOW.getTime()));
});

test('(e) redemptionPeriod status -> parked-watch/expiration/+45d', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'e.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  const inspectRdap = async () => ({
    transferAt: null, pendingTransfer: false, registrar: null, registrarId: null,
    statuses: ['redemptionPeriod'], events: [], checkedAt: '2026-09-16T20:20:00Z',
  });
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.expirations, 1);
  const row = getRow(db, 'e.com');
  assert.equal(row.state, 'parked-watch');
  assert.equal(row.outcome, 'expiration');
  assert.equal(row.probe_priority, 5);
  assert.ok(near(row.next_probe_at, NOW.getTime() + 45 * 86400000));
});

test('(f) a failed read is not a read: the row stays unread and is asked again; the fourth failure in a row is stored as its check', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'f.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  const inspectRdap = async () => { throw new Error('registry unreachable'); };
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.errors, 1);
  assert.equal(result.failedUnread, 1);
  assert.equal(result.scanned, 1);
  let evidence = JSON.parse(getRow(db, 'f.com').evidence_json);
  assert.equal(evidence.discovery.rdap, undefined, 'no record is stored for a failed read');
  assert.equal(evidence.discovery.rdapCheckedAt, undefined, 'and no check is stamped');
  assert.equal(evidence.discovery.rdapError, 'registry unreachable');
  assert.equal(evidence.discovery.rdapFailures, 1);

  // Asked again on the next sweep; a good answer replaces the failure note.
  const good = async () => ({ registrar: 'Example Registrar', registrarId: '1', statuses: [], events: [], pendingTransfer: false, checkedAt: '2026-09-16T21:20:00Z' });
  const copy = buildDb();
  insertCandidate(copy, { domain: 'f.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  await rdapSweep(copy, { now: NOW, inspectRdap });
  const retried = await rdapSweep(copy, { now: NOW, inspectRdap: good });
  assert.equal(retried.checked, 1);
  evidence = JSON.parse(getRow(copy, 'f.com').evidence_json);
  assert.equal(evidence.discovery.rdap.registrar, 'Example Registrar');
  assert.equal(evidence.discovery.rdapError, undefined);
  assert.equal(evidence.discovery.rdapFailures, undefined);

  // A registry that never answers does not hold the row forever: the fourth failure is the check.
  await rdapSweep(db, { now: NOW, inspectRdap });
  await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(JSON.parse(getRow(db, 'f.com').evidence_json).discovery.rdapFailures, 3);
  await rdapSweep(db, { now: NOW, inspectRdap });
  evidence = JSON.parse(getRow(db, 'f.com').evidence_json);
  assert.equal(evidence.discovery.rdap.error, 'registry unreachable');
  assert.ok(evidence.discovery.rdap.checkedAt);
  const after = await rdapSweep(db, { now: NOW, inspectRdap: async () => { throw new Error('should not be called'); } });
  assert.equal(after.scanned, 0);
});

test('(f2) a 404 is an answer: stored at once and not asked again', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'gone.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  const result = await rdapSweep(db, { now: NOW, inspectRdap: async () => ({ error: '404 Not Found', checkedAt: '2026-09-16T20:20:00Z', statuses: [] }) });
  assert.equal(result.failedUnread, 0);
  assert.equal(JSON.parse(getRow(db, 'gone.com').evidence_json).discovery.rdap.error, '404 Not Found');
  const second = await rdapSweep(db, { now: NOW, inspectRdap: async () => { throw new Error('should not be called'); } });
  assert.equal(second.scanned, 0);
});

test('(f3) a registry resting after a 429 costs no read and no write; the row is asked again in the same sweep once the rest is over', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'rest.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  insertCandidate(db, { domain: 'other.org', exit_observed_day: '2026-09-10', cohortSize: 1 });
  const before = getRow(db, 'rest.com').evidence_json;
  // The rest ends long after the sweep's clock: the outcome does not depend on how fast the machine is.
  let restUntil = Date.now() + 60000;
  const asked = [];
  const inspectRdap = async domain => {
    if (domain === 'rest.com' && Date.now() < restUntil) return { error: 'Registry rate limit; retry scheduled', cooling: true, retryAt: new Date(restUntil).toISOString(), checkedAt: new Date().toISOString() };
    asked.push(domain);
    return { registrar: 'R', registrarId: '1', statuses: [], events: [], pendingTransfer: false, checkedAt: new Date().toISOString() };
  };
  // Out of time before the rest ends: nothing is written for the resting row.
  const cut = await rdapSweep(db, { now: NOW, inspectRdap, minIntervalMs: 0, maxMs: 3000 });
  assert.equal(cut.checked, 1);
  assert.equal(cut.cooling, 1);
  assert.equal(cut.errors, 0);
  assert.equal(getRow(db, 'rest.com').evidence_json, before, 'row untouched');
  // With time left the sweep waits out the rest and reads it.
  restUntil = Date.now() + 40;
  const waited = await rdapSweep(db, { now: NOW, inspectRdap, minIntervalMs: 0, maxMs: 5000 });
  assert.equal(waited.checked, 1);
  assert.equal(waited.cooling, 0);
  assert.ok(waited.coolingSkips >= 1);
  assert.equal(JSON.parse(getRow(db, 'rest.com').evidence_json).discovery.rdap.registrar, 'R');
  assert.deepEqual(asked.sort(), ['other.org', 'rest.com']);
});

test('(g) probe_count 1 is excluded from the population', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'g.com', exit_observed_day: '2026-09-10', cohortSize: 1, probe_count: 1 });
  const inspectRdap = async () => { throw new Error('should not be called'); };
  const result = await rdapSweep(db, { now: NOW, inspectRdap });
  assert.equal(result.scanned, 0);
});

test('(h) limit walks the population in exit-day-desc, domain-asc order across bounded calls', async () => {
  const db = buildDb();
  insertCandidate(db, { domain: 'h1.com', exit_observed_day: '2026-09-08', cohortSize: 1 });
  insertCandidate(db, { domain: 'h2.com', exit_observed_day: '2026-09-10', cohortSize: 1 });
  insertCandidate(db, { domain: 'h3.com', exit_observed_day: '2026-09-09', cohortSize: 1 });
  const seen = [];
  const inspectRdap = async (domain) => {
    seen.push(domain);
    return { transferAt: null, pendingTransfer: false, registrar: null, registrarId: null, statuses: [], events: [], checkedAt: '2026-09-16T20:20:00Z' };
  };
  const first = await rdapSweep(db, { now: NOW, inspectRdap, limit: 2 });
  assert.equal(first.scanned, 2);
  assert.deepEqual(seen.slice().sort(), ['h2.com', 'h3.com'].sort());

  const second = await rdapSweep(db, { now: NOW, inspectRdap, limit: 2 });
  assert.equal(second.scanned, 1);
  assert.equal(seen[seen.length - 1], 'h1.com');
});

test('a failed registry read is put back in the unread queue once, when the row is in hand; a 404 and a good record are left alone', () => {
  const { requeueFailedRead } = require('../server/sale-watch-rdap-sweep');
  const db = buildDb();
  for (const domain of ['failed.com', 'gone.com', 'good.com']) insertCandidate(db, { domain, exit_observed_day: '2026-09-10', cohortSize: 1 });
  const setRdap = (domain, rdap) => db.prepare("UPDATE sale_watch_candidates SET evidence_json = json_set(evidence_json, '$.discovery.rdap', json(?)) WHERE domain = ?").run(JSON.stringify(rdap), domain);
  setRdap('failed.com', { error: 'Registry rate limit; retry scheduled', checkedAt: '2026-09-10T09:00:00Z', registrar: null });
  setRdap('gone.com', { error: '404 Not Found', checkedAt: '2026-09-10T09:00:00Z' });
  setRdap('good.com', { registrar: 'R', checkedAt: '2026-09-10T09:00:00Z' });
  assert.equal(requeueFailedRead(db, 'failed.com', 'Registry rate limit; retry scheduled', '2026-09-11T00:00:00Z'), true);
  const after = JSON.parse(getRow(db, 'failed.com').evidence_json).discovery;
  assert.equal(after.rdap, undefined, 'the failed record is gone, so the sweep lists the name as unread');
  assert.equal(after.rdapRequeuedAt, '2026-09-11T00:00:00Z');
  assert.equal(after.rdapError, 'Registry rate limit; retry scheduled');
  assert.equal(requeueFailedRead(db, 'failed.com', 'again'), false, 'once per name');
  assert.equal(requeueFailedRead(db, 'gone.com', '404 Not Found'), false, 'a 404 is an answer');
  assert.equal(requeueFailedRead(db, 'good.com', 'x'), false, 'no failure stored');
  assert.equal(JSON.parse(getRow(db, 'good.com').evidence_json).discovery.rdap.registrar, 'R');
});
