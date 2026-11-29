'use strict';

// The sibling scan lane must finish every snapshot on its own: a failed attempt
// is retried with backoff, the reason is kept for health, and a busy database
// delays a write instead of ending the scan. Pure tests: no server, no scan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createMarketSiblingScanSupervisor } = require('../server/market-sibling-scan-supervisor');
const { runWithBusyRetry, isSqliteBusyError, registrarWindowUnanswered } = require('../server/market-sibling-scan-worker');

const SPEC = { stream: 'godaddy-auction', sourceTlds: '.com', targetTlds: '.ai' };

function fixture({ sha = 'sha-1' } = {}) {
  const f = {
    nowMs: Date.parse('2026-11-29T16:32:00Z'),
    meta: { snapshotSha256: sha, generatedAt: '2026-11-29T16:31:19Z' },
    state: null,
    active: false,
    starts: [],
    warnings: [],
    startResult: { started: true },
  };
  f.supervisor = createMarketSiblingScanSupervisor({
    startScan: (spec, meta, reason) => {
      f.starts.push({ spec, sha: meta.snapshotSha256, reason });
      if (f.startResult.started) { f.active = true; f.supervisor.noteStarted(spec, meta); }
      return f.startResult;
    },
    readState: () => f.state,
    getMeta: () => f.meta,
    isActive: () => f.active,
    now: () => f.nowMs,
    log: { warn: line => f.warnings.push(line) },
  });
  f.fail = error => { f.active = false; return f.supervisor.noteTerminal(SPEC, { error }); };
  f.completeRow = (snapshot = f.meta.snapshotSha256) => ({
    status: 'complete', snapshot_sha256: snapshot, candidate_count: 10, pair_count: 10, checked_count: 10, unknown_count: 0,
    completed_at: new Date(f.nowMs).toISOString(), error: null,
  });
  return f;
}

test('a failed scan is retried with growing backoff until the snapshot is complete', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  assert.deepEqual(f.supervisor.tick(), ['godaddy-auction|.com|.ai|']);
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].reason, 'supervisor');

  // Running: a tick never starts a second worker.
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);

  f.state = { status: 'failed', snapshot_sha256: 'sha-1', candidate_count: 374694, pair_count: 374694, checked_count: 0, unknown_count: 1, error: 'database is locked' };
  const first = f.fail('database is locked');
  assert.equal(first.complete, false);
  assert.equal(first.failures, 1);
  assert.match(f.warnings[0], /database is locked/);

  // Inside the 1-minute backoff nothing starts; after it the same snapshot is retried.
  f.nowMs += 59_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);
  f.nowMs += 2_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 2);
  assert.equal(f.starts[1].reason, 'retry-1');
  assert.equal(f.starts[1].sha, 'sha-1');

  // A second failure doubles the wait.
  f.fail('database is locked');
  f.nowMs += 119_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 2);
  f.nowMs += 2_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 3);

  // The third attempt completes: failures clear and nothing more is started.
  f.state = f.completeRow();
  f.active = false;
  assert.deepEqual(f.supervisor.noteTerminal(SPEC, {}), { complete: true });
  f.nowMs += 24 * 60 * 60_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 3);
  const health = f.supervisor.health();
  assert.equal(health.status, 'ok');
  assert.deepEqual(health.alerts, []);
  assert.equal(health.scans[0].consecutiveFailures, 0);
});

test('backoff is capped so a long outage is still retried every half hour', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  let lastGapMs = 0;
  for (let i = 0; i < 12; i++) {
    f.supervisor.tick();
    const result = f.fail('database is locked');
    lastGapMs = Date.parse(result.nextAttemptAt) - f.nowMs;
    f.nowMs += lastGapMs + 1;
  }
  assert.equal(f.starts.length, 12);
  assert.equal(lastGapMs, 30 * 60_000);
});

test('the failure reason, attempt count and next attempt show in health as an alert', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  f.state = { status: 'failed', snapshot_sha256: 'sha-1', candidate_count: 374694, pair_count: 374694, checked_count: 0, unknown_count: 1, error: 'database is locked' };
  f.fail('database is locked');
  const health = f.supervisor.health();
  assert.equal(health.status, 'failed');
  assert.equal(health.alerts.length, 1);
  assert.match(health.alerts[0], /godaddy-auction \.com taken in \.ai failed 1 time in a row: database is locked\. Next attempt 2026-11-29T16:33:00\.000Z/);
  const scan = health.scans[0];
  assert.equal(scan.status, 'retrying');
  assert.equal(scan.lastError, 'database is locked');
  assert.equal(scan.attempts, 1);
  assert.equal(scan.checkedCount, 0);
  assert.equal(scan.candidateCount, 374694);
  assert.equal(scan.nextAttemptAt, '2026-11-29T16:33:00.000Z');
  assert.deepEqual(f.supervisor.describe(SPEC), {
    watched: true, attempts: 1, consecutiveFailures: 1, lastError: 'database is locked',
    lastFailureAt: '2026-11-29T16:32:00.000Z', lastAttemptAt: '2026-11-29T16:32:00.000Z', nextAttemptAt: '2026-11-29T16:33:00.000Z',
  });
});

test('a worker that exits cleanly without a complete receipt still counts as a failure', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  // Exit 0 with no error (for example "scan-already-running") and a stale receipt for an older snapshot.
  f.state = f.completeRow('older-sha');
  const result = f.fail(null);
  assert.equal(result.complete, false);
  assert.match(f.supervisor.health().scans[0].lastError, /without a complete receipt/);
});

test('a new snapshot is scanned at once, without waiting out the old snapshot backoff', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  f.fail('inventory snapshot changed during sibling scan');
  f.meta = { snapshotSha256: 'sha-2', generatedAt: '2026-11-30T16:31:00Z' };
  f.nowMs += 1_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 2);
  assert.equal(f.starts[1].sha, 'sha-2');
  assert.equal(f.starts[1].reason, 'supervisor');
});

test('a watched scan left failed by an earlier process is started with no one asking', () => {
  const f = fixture();
  f.state = { status: 'failed', snapshot_sha256: 'sha-1', candidate_count: 374694, pair_count: 374694, checked_count: 0, unknown_count: 1, error: 'database is locked' };
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);
});

test('an on-demand scan is retried for its snapshot and forgotten when the snapshot is superseded', () => {
  const f = fixture();
  const spec = { stream: 'godaddy-auction', sourceTlds: '.com', targetTlds: '.io', dateWindow: 'today' };
  f.supervisor.noteStarted(spec, f.meta);
  f.supervisor.noteTerminal(spec, { error: 'database is locked' });
  f.nowMs += 61_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.starts[0].spec, { ...spec });
  f.fail = null;
  f.active = false;
  f.supervisor.noteTerminal(spec, { error: 'database is locked' });
  f.meta = { snapshotSha256: 'sha-2', generatedAt: '2026-11-30T16:31:00Z' };
  f.nowMs += 60 * 60_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);
  assert.equal(f.supervisor.describe(spec), null);
});

test('a scan that cannot start is retried with backoff and reported', () => {
  const f = fixture();
  f.startResult = { started: false, error: 'missing-inventory-evidence' };
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  f.supervisor.tick();
  assert.equal(f.starts.length, 1);
  assert.match(f.supervisor.health().alerts[0], /could not start: missing-inventory-evidence/);
  f.startResult = { started: true };
  f.nowMs += 61_000;
  f.supervisor.tick();
  assert.equal(f.starts.length, 2);
});

test('a scan still incomplete hours after its snapshot raises an alert even with no recorded failure', () => {
  const f = fixture();
  f.supervisor.watch(SPEC);
  f.supervisor.tick();
  assert.deepEqual(f.supervisor.health().alerts, []);
  f.nowMs += 4 * 60 * 60_000;
  assert.match(f.supervisor.health().alerts[0], /is not complete \d+ minutes after its snapshot/);
});

test('runWithBusyRetry waits out a busy writer instead of throwing', () => {
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  let calls = 0;
  let clock = 0;
  const sleeps = [];
  const value = runWithBusyRetry(() => {
    calls += 1;
    if (calls <= 6) throw busy;
    return 'written';
  }, { now: () => clock, sleep: ms => { sleeps.push(ms); clock += ms; } });
  assert.equal(value, 'written');
  assert.equal(calls, 7);
  assert.deepEqual(sleeps, [500, 1000, 2000, 4000, 8000, 15000]);
});

test('runWithBusyRetry gives up only after its full wait and never retries other errors', () => {
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  let clock = 0;
  let calls = 0;
  assert.throws(() => runWithBusyRetry(() => { calls += 1; throw busy; }, {
    maxWaitMs: 60_000, now: () => clock, sleep: ms => { clock += ms; },
  }), /database is locked/);
  assert.ok(clock >= 60_000 && calls > 5);

  let other = 0;
  assert.throws(() => runWithBusyRetry(() => { other += 1; throw new Error('no such table: x'); }, { sleep: () => {} }), /no such table/);
  assert.equal(other, 1);
  assert.equal(isSqliteBusyError({ code: 'SQLITE_BUSY_SNAPSHOT' }), true);
  assert.equal(isSqliteBusyError(new Error('database is locked')), true);
  assert.equal(isSqliteBusyError(new Error('disk I/O error')), false);
});

test('a write blocked by a real second writer lands once that writer commits', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'domains.db');
  const holder = new Database(file);
  holder.pragma('journal_mode = WAL');
  holder.exec('CREATE TABLE progress (id INTEGER PRIMARY KEY, checked INTEGER)');
  const scanner = new Database(file);
  scanner.pragma('busy_timeout = 0');
  t.after(() => { scanner.close(); holder.close(); });

  holder.exec('BEGIN IMMEDIATE');
  const insert = scanner.prepare('INSERT INTO progress (id, checked) VALUES (1, 400)');
  assert.throws(() => insert.run(), /database is locked/);
  let waits = 0;
  runWithBusyRetry(() => insert.run(), {
    sleep: () => { waits += 1; if (waits === 3) holder.exec('COMMIT'); },
  });
  assert.equal(waits, 3);
  assert.equal(scanner.prepare('SELECT checked FROM progress WHERE id = 1').get().checked, 400);
});

test('one wholly unanswered registrar window switches the scan to DNS', () => {
  assert.equal(registrarWindowUnanswered(['unknown', 'unknown']), true);
  assert.equal(registrarWindowUnanswered(['unknown', 'taken']), false);
  assert.equal(registrarWindowUnanswered(['not_taken']), false);
  assert.equal(registrarWindowUnanswered([]), false);
});

test('the server and worker are wired to the supervisor and the busy-tolerant writes', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  const worker = fs.readFileSync(path.join(__dirname, '../server/market-sibling-scan-worker.js'), 'utf8');
  const start = server.slice(server.indexOf('function startMarketSiblingScan'), server.indexOf('\nfunction requireCompleteMarketSiblingCoverage'));
  assert.match(start, /marketSiblingScanSupervisor\.noteStarted\(spec, meta\)/);
  assert.match(start, /marketSiblingScanSupervisor\.noteTerminal\(spec, \{ error: terminalError \}\)/);
  assert.match(start, /message\?\.type === 'scan-failed'/);
  assert.match(server, /marketSiblingScanSupervisor\.watch\(\{ stream: 'godaddy-auction', sourceTlds: '\.com', targetTlds: '\.ai' \}\)/);
  assert.match(server, /marketSiblingScanSupervisor\.tick\(\)/);
  assert.match(server, /marketSiblingScan: marketSiblingScanHealth\(\)/);
  assert.match(server, /\.\.\.\(siblingScanHealth\.alerts \|\| \[\]\)/);
  assert.match(server, /error: state\.status === 'failed' \? \(state\.error \|\| null\) : null/);
  assert.match(worker, /write\('scan state', \(\) => updateState\.run\(/);
  assert.match(worker, /write\('result batch', \(\) => persistTransaction\(rows\)\)/);
  assert.match(worker, /write\('failed state', \(\) => updateState\.run\(/);
  assert.match(worker, /process\.send\(\{ type: 'scan-failed', error: reason/);
  assert.doesNotMatch(worker, /catch \(_\) \{\}\s*\n\s*console\.error\(`\[market-sibling-scan\]/, 'the failed-state write is never silently swallowed');
});
