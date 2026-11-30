'use strict';

/**
 * Recurring domains.db upkeep, run outside the web process.
 *
 * Statements in better-sqlite3 are synchronous: a write or a table scan
 * started on the server's main thread leaves every request waiting until it
 * finishes. The stall watch (server/main-thread-stall-watch.js) named the
 * search-index sync and the malformed-row purge holding the site for 9 and
 * 11 seconds each. A job listed in JOBS runs in a short-lived child process
 * with its own connection instead; the server only starts it and logs what
 * it reports.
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
};
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

function runChild(name) {
  let result;
  try {
    const job = JOBS[name];
    if (!job) throw new Error(`unknown job ${name}`);
    const db = require('./db');
    result = { ok: true, result: job(db) };
    try { db.close(); } catch { /* advisory */ }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  const exit = () => process.exit(result.ok ? 0 : 1);
  if (process.send) process.send(result, exit); else exit();
}

const running = new Map();

function defaultFork(file, name, env) {
  return child_process.fork(file, ['--job', name], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'json' });
}

function runDbJob(name, { timeoutMs = DEFAULT_TIMEOUT_MS, fork = defaultFork, env = process.env } = {}) {
  if (!JOBS[name]) return Promise.resolve({ ok: false, job: name, error: `unknown job ${name}` });
  if (running.has(name)) return running.get(name);
  const started = Date.now();
  const promise = new Promise(resolve => {
    let settled = false;
    let reported = null;
    let child;
    const settle = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(name);
      resolve({ job: name, durationMs: Date.now() - started, ...outcome });
    };
    const timer = setTimeout(() => {
      try { child && child.kill('SIGKILL'); } catch { /* already gone */ }
      settle({ ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();
    try {
      // The child opens the database the way the server does: cheap schema only.
      child = fork(__filename, name, { ...env, DOMAINSCOUT_DEFER_DB_MAINTENANCE: '1' });
    } catch (error) {
      settle({ ok: false, error: `spawn failed: ${error.message}` });
      return;
    }
    child.on('message', message => { reported = message; });
    child.on('error', error => settle({ ok: false, error: error.message }));
    child.on('exit', (code, signal) => settle(reported || { ok: false, error: `exited ${signal || code} without a result` }));
  });
  running.set(name, promise);
  return promise;
}

if (require.main === module && process.argv[2] === '--job') runChild(process.argv[3]);

module.exports = { runDbJob, JOBS };
