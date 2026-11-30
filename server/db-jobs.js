'use strict';

/**
 * Recurring domains.db upkeep, run outside the web process.
 *
 * Statements in better-sqlite3 are synchronous: a write or a table scan
 * started on the server's main thread leaves every request waiting until it
 * finishes. The stall watch (server/main-thread-stall-watch.js) named the
 * search-index sync and the malformed-row purge holding the site for 9 and
 * 11 seconds each. A job listed in JOBS runs in a short-lived child process
 * with its own connection instead; the server only starts it and uses what
 * it reports. Reads the status report needs but that live in modules holding
 * their own connection (the availability sample and backlog) run the same way.
 *
 * runDbJob(name) never rejects and never runs two copies of one job: a call
 * made while that job is running gets the running job's result.
 */

const child_process = require('node:child_process');

const JOBS = {
  // New scraped rows into the substring-search index.
  'fts-sync': db => ({ indexed: db.syncDomainFts() }),
  // Rows whose name is not a domain, out of the discovered stream.
  'discovered-hygiene': db => require('./discovered-row-hygiene').purgeMalformedDiscoveredRows(db),
  // The next expired names due an availability check, for the status report.
  'availability-candidates': (_db, args) => require('./expired-availability').selectAvailabilityCandidates({ limit: Math.max(1, Math.min(5000, Number(args.limit) || 1000)) }),
  // How many expired names are waiting for an availability check, by extension.
  'availability-backlog': (_db, args) => require('./expired-availability').estimateAvailabilityBacklog(Array.isArray(args.tlds) ? { tlds: args.tlds } : {}),
};
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

function runChild(name, rawArgs) {
  let result;
  try {
    const job = JOBS[name];
    if (!job) throw new Error(`unknown job ${name}`);
    const args = rawArgs ? JSON.parse(rawArgs) : {};
    const db = require('./db');
    result = { ok: true, result: job(db, args) };
    try { db.close(); } catch { /* advisory */ }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  const exit = () => process.exit(result.ok ? 0 : 1);
  if (process.send) process.send(result, exit); else exit();
}

const running = new Map();

function defaultFork(file, name, env, args) {
  return child_process.fork(file, ['--job', name, JSON.stringify(args || {})], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'json' });
}

function runDbJob(name, { args = {}, timeoutMs = DEFAULT_TIMEOUT_MS, fork = defaultFork, env = process.env } = {}) {
  if (!JOBS[name]) return Promise.resolve({ ok: false, job: name, error: `unknown job ${name}` });
  // One copy of a job (with the same arguments) at a time: a caller arriving
  // while it runs shares its result.
  const key = `${name} ${JSON.stringify(args)}`;
  if (running.has(key)) return running.get(key);
  const started = Date.now();
  const promise = new Promise(resolve => {
    let settled = false;
    let reported = null;
    let child;
    const settle = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(key);
      resolve({ job: name, durationMs: Date.now() - started, ...outcome });
    };
    const timer = setTimeout(() => {
      try { child && child.kill('SIGKILL'); } catch { /* already gone */ }
      settle({ ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();
    try {
      // The child opens the database the way the server does: cheap schema only.
      child = fork(__filename, name, { ...env, DOMAINSCOUT_DEFER_DB_MAINTENANCE: '1' }, args);
    } catch (error) {
      settle({ ok: false, error: `spawn failed: ${error.message}` });
      return;
    }
    child.on('message', message => { reported = message; });
    child.on('error', error => settle({ ok: false, error: error.message }));
    child.on('exit', (code, signal) => settle(reported || { ok: false, error: `exited ${signal || code} without a result` }));
  });
  running.set(key, promise);
  return promise;
}

if (require.main === module && process.argv[2] === '--job') runChild(process.argv[3], process.argv[4]);

module.exports = { runDbJob, JOBS };
