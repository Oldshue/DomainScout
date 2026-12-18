'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runDbJob, JOBS } = require('../server/db-jobs');

function fakeFork(script) {
  const calls = [];
  const fork = (file, name, env, args) => {
    const child = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null, 'SIGKILL')); };
    calls.push({ file, name, env, args, child });
    script(child);
    return child;
  };
  return { fork, calls };
}

test('a job runs in a child that opens the database the cheap way, and its result comes back', async () => {
  const { fork, calls } = fakeFork(child => setImmediate(() => { child.emit('message', { ok: true, result: { indexed: 7 } }); child.emit('exit', 0, null); }));
  const done = await runDbJob('fts-sync', { fork, env: { PATH: 'x' } });
  assert.equal(done.ok, true);
  assert.equal(done.job, 'fts-sync');
  assert.deepEqual(done.result, { indexed: 7 });
  assert.equal(calls[0].name, 'fts-sync');
  assert.equal(calls[0].env.DOMAINSCOUT_DEFER_DB_MAINTENANCE, '1');
  assert.match(calls[0].file, /db-jobs\.js$/);
});

test('one job never runs twice at once; a job that dies or hangs resolves as a failure', async () => {
  let release;
  const slow = fakeFork(child => { release = () => { child.emit('message', { ok: true, result: {} }); child.emit('exit', 0, null); }; });
  const a = runDbJob('discovered-hygiene', { fork: slow.fork });
  const b = runDbJob('discovered-hygiene', { fork: slow.fork });
  assert.equal(slow.calls.length, 1);
  release();
  assert.equal((await a).ok, true);
  assert.equal(await a, await b);

  const dead = fakeFork(child => setImmediate(() => child.emit('exit', 1, null)));
  const died = await runDbJob('fts-sync', { fork: dead.fork });
  assert.equal(died.ok, false);
  assert.match(died.error, /exited 1 without a result/);

  // The job's own timer never holds a process open, so this test holds the
  // loop open itself while the hung job runs out its time.
  const hung = fakeFork(() => {});
  const holdOpen = setInterval(() => {}, 10);
  const timedOut = await runDbJob('fts-sync', { fork: hung.fork, timeoutMs: 30 });
  clearInterval(holdOpen);
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /timed out/);
  assert.equal(hung.calls[0].child.killed, true);

  assert.equal((await runDbJob('no-such-job')).ok, false);
  assert.deepEqual(Object.keys(JOBS).sort(), ['availability-backlog', 'availability-candidates', 'availability-preview', 'discovered-hygiene', 'fts-sync', 'registration-clusters', 'sale-watch-ai-market-sweep', 'sale-watch-daily-universe-pass', 'sale-watch-intake-backfill', 'sale-watch-listing-remote', 'sale-watch-listing-sweep', 'sale-watch-listing-universe', 'sale-watch-reassess', 'sale-watch-retention', 'sale-watch-site-sweep']);

  // Different arguments are different work and do not share a run.
  const two = fakeFork(child => setImmediate(() => { child.emit('message', { ok: true, result: {} }); child.emit('exit', 0, null); }));
  await Promise.all([runDbJob('availability-backlog', { fork: two.fork, args: { tlds: ['.ai'] } }), runDbJob('availability-backlog', { fork: two.fork })]);
  assert.deepEqual(two.calls.map(call => call.args), [{ tlds: ['.ai'] }, {}]);
});

test('the refresh route previews due names in a database job, never on the request thread', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../server/index.js'), 'utf8');
  const start = source.indexOf('async function refreshExpiredAvailability(req, res)');
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf('\n}\n', start));
  assert.match(body, /runDbJob\('availability-preview', \{ args: options/);
  assert.match(body, /if \(!previewJob\.ok\) throw new Error/);
  assert.match(body, /const previewRows = previewJob\.result/);
  assert.doesNotMatch(body, /[^.]selectAvailabilityCandidates\(/);
});

test('Sale Watch retention runs as a child job, never on the server thread', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.ok(!/runSaleWatchRetention\(/.test(source), 'the server never calls the retention pass itself');
  assert.match(source, /runDbJob\('sale-watch-retention'/);

  // The job opens the database itself and returns the pass's summary.
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domainscout-retention-job-'));
  try {
    const file = path.join(dir, 'sale_watch.db');
    const db = new Database(file);
    require('../server/sale-watch-reconstruction').ensureReconstructionSchema(db);
    db.prepare(`INSERT INTO sale_watch_candidates (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, probe_count, updated_at)
      VALUES ('longgone.com', '2025-01-01', '2025-01-01', 'zone-seller-departure', '2025-01-01', 'dropped', 1, '2025-01-01T00:00:00Z'),
             ('kept.com', '2025-01-01', '2025-01-01', 'zone-seller-departure', '2025-01-01', 'detected', 1, '2025-01-01T00:00:00Z')`).run();
    db.close();
    const summary = await JOBS['sale-watch-retention'](null, { saleWatchDbPath: file });
    assert.equal(summary.candidatesDropped, 1);
    const after = new Database(file, { readonly: true });
    assert.deepEqual(after.prepare('SELECT domain FROM sale_watch_candidates ORDER BY domain').all().map(r => r.domain), ['kept.com']);
    after.close();
    await assert.rejects(async () => JOBS['sale-watch-retention'](null, { saleWatchDbPath: path.join(dir, 'missing.db') }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
