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

// A job gets `domainsDb()` (opens domains.db the way the server does, on first
// call) and its arguments, and may be async. A job on another database opens
// that database itself and closes it before it returns.
const JOBS = {
  // New scraped rows into the substring-search index.
  'fts-sync': domainsDb => ({ indexed: domainsDb().syncDomainFts() }),
  // Rows whose name is not a domain, out of the discovered stream.
  'discovered-hygiene': domainsDb => require('./discovered-row-hygiene').purgeMalformedDiscoveredRows(domainsDb()),
  // The next expired names due an availability check, for the status report.
  'availability-candidates': (_domainsDb, args) => require('./expired-availability').selectAvailabilityCandidates({ limit: Math.max(1, Math.min(5000, Number(args.limit) || 1000)) }),
  // The names a refresh would check now, for the same scope and limit the refresh itself uses.
  'availability-preview': (_domainsDb, args) => require('./expired-availability').selectAvailabilityCandidates({ ...(args.tlds != null ? { tlds: args.tlds } : {}), ...(args.limit ? { limit: args.limit } : {}) }),
  // How many expired names are waiting for an availability check, by extension.
  'availability-backlog': (_domainsDb, args) => require('./expired-availability').estimateAvailabilityBacklog(Array.isArray(args.tlds) ? { tlds: args.tlds } : {}),
  // Sale Watch site sweep: one page load per name that left a seller, so a
  // newly built site is seen within a day (server/sale-watch-site-sweep.js).
  'sale-watch-site-sweep': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const sweep = require('./sale-watch-site-sweep');
    const db = new Database(args.saleWatchDbPath);
    try {
      db.pragma('busy_timeout = 30000');
      require('./sale-watch-reconstruction').configureSaleWatchDb(db);
      const result = await sweep.runSiteSweep(db, { budgetMs: args.budgetMs, concurrency: args.concurrency });
      try { db.prepare(`INSERT INTO ${sweep.META_TABLE}(key, value) VALUES ('last_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ ...result, at: new Date().toISOString() })); } catch { /* advisory */ }
      return result;
    } finally {
      try { db.close(); } catch { /* advisory */ }
    }
  },
  // Sale Watch retention: the daily delete of candidates and observations past
  // their keep time (server/sale-watch-retention.js). Its selects scan
  // sale_watch_candidates and sale_watch_observations once per batch; on
  // 2026-12-02 the 04:50 UTC run held the server's main thread for more than
  // 16 minutes (stall watch: `deleteInBatches`), with /api/health and every
  // other request unanswered meanwhile.
  'sale-watch-retention': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const retention = require('./sale-watch-retention');
    const envDays = (name, fallback, min = 7) => {
      const n = parseInt(process.env[name], 10);
      return Number.isFinite(n) && n >= min ? n : fallback;
    };
    const db = new Database(args.saleWatchDbPath, { fileMustExist: true });
    try {
      db.pragma('busy_timeout = 30000');
      require('./sale-watch-reconstruction').configureSaleWatchDb(db);
      const dbResult = retention.runSaleWatchRetention(db, {
        keepDroppedDays: envDays('DOMAINSCOUT_SALE_WATCH_KEEP_DROPPED_DAYS', retention.DEFAULT_KEEP_DROPPED_DAYS, 7),
        keepExhaustedDays: envDays('DOMAINSCOUT_SALE_WATCH_KEEP_EXHAUSTED_DAYS', retention.DEFAULT_KEEP_EXHAUSTED_DAYS, 14),
        keepProbeObservationDays: envDays('DOMAINSCOUT_SALE_WATCH_KEEP_PROBE_DAYS', retention.DEFAULT_KEEP_PROBE_OBSERVATION_DAYS, 14),
        keepMovementObservationDays: envDays('DOMAINSCOUT_SALE_WATCH_KEEP_MOVEMENT_DAYS', retention.DEFAULT_KEEP_MOVEMENT_OBSERVATION_DAYS, 30),
      });
      const universeSites = args.universeDir
        ? retention.pruneOldUniverseSites(args.universeDir, {
            keepDays: envDays('DOMAINSCOUT_LIVE_SITES_KEEP_DAYS', retention.DEFAULT_LIVE_SITES_KEEP_DAYS, 7),
          })
        : null;
      return { ...dbResult, universeSites };
    } finally {
      try { db.close(); } catch { /* advisory */ }
    }
  },
  // Sale Watch listing sweep: one /lander read per name on Afternic
  // nameservers, so a listing that closes while the name stays there is seen
  // (server/sale-watch-listing-sweep.js).
  'sale-watch-listing-sweep': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const sweep = require('./sale-watch-listing-sweep');
    const dns = require('node:dns').promises;
    // The lane's own database (sale_watch_listing.db). sale_watch.db is only written when a sale is confirmed.
    const listingDb = sweep.openListingDb(args.saleWatchDbPath, { move: true });
    let db = null;
    try {
      db = new Database(args.saleWatchDbPath);
      db.pragma('busy_timeout = 30000');
      require('./sale-watch-reconstruction').configureSaleWatchDb(db);
      // One-off: undo the reads of 2026-12-01/02 made while the front answered one worker "not listed" for everything.
      const repaired = sweep.repairDegradedReads(listingDb);
      if (repaired) console.log(`[SaleWatchListingSweep] repair ${JSON.stringify(repaired)}`);
      const result = await sweep.runListingSweep(listingDb, {
        ledgerDb: db,
        domainsDbPath: require('node:path').join(require('node:path').dirname(args.saleWatchDbPath), 'domains.db'),
        budgetMs: args.budgetMs, concurrency: args.concurrency,
        resolveNs: domain => dns.resolveNs(domain).catch(() => null),
        // The one registry reader (paced per registry, with its own cooldowns).
        inspectRdap: domain => require('./sale-watch-discovery').inspectRdap(domain, fetch),
      });
      sweep.recordRun(listingDb, result);
      return result;
    } finally {
      try { db && db.close(); } catch { /* advisory */ }
      try { listingDb.close(); } catch { /* advisory */ }
    }
  },
  // Listing sweep, remote workers: one exchange with the shared pass (hand out a lease, save a report),
  // for the two endpoints in server/sale-watch-listing-remote.js. The report arrives as the job's input.
  // It touches only the lane's own database, so it never waits on a writer of sale_watch.db.
  'sale-watch-listing-remote': async (_domainsDb, args) => {
    const listingDb = require('./sale-watch-listing-sweep').openListingDb(args.saleWatchDbPath, { move: false });
    if (!listingDb) throw new Error('the listing store has not been moved to its own database yet (the in-cloud sweep does it on its first run)');
    try {
      return require('./sale-watch-listing-remote').remoteExchange(listingDb, args.request || {});
    } finally {
      try { listingDb.close(); } catch { /* advisory */ }
    }
  },
  // The listing sweep's universe: every name on Afternic nameservers, from the
  // newest stored day (the seller-nameserver store, or the archived zone snapshots).
  'sale-watch-listing-universe': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const sweep = require('./sale-watch-listing-sweep');
    const listingDb = sweep.openListingDb(args.saleWatchDbPath, { move: true });
    let zoneHitsDb = null;
    try {
      try { zoneHitsDb = new Database(args.domainsDbPath, { readonly: true, fileMustExist: true }); zoneHitsDb.pragma('busy_timeout = 30000'); } catch { zoneHitsDb = null; }
      let store = null;
      try { store = require('./recent-registration-corpus').createS3ObjectStore(process.env); } catch { store = null; }
      return await sweep.refreshListingUniverse(listingDb, { zoneHitsDb, store, prefix: process.env.DOMAINSCOUT_UNIVERSE_S3_PREFIX || undefined });
    } finally {
      try { zoneHitsDb && zoneHitsDb.close(); } catch { /* advisory */ }
      try { listingDb.close(); } catch { /* advisory */ }
    }
  },
  // .ai Marketplace listing-flip sweep (Spaceship SellerHub + Atom Premium):
  // tracks .ai listings that close while staying on Spaceship/Atom nameservers.
  'sale-watch-ai-market-sweep': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const listingSweep = require('./sale-watch-listing-sweep');
    const aiSweep = require('./sale-watch-ai-market-sweep');
    const listingDb = listingSweep.openListingDb(args.saleWatchDbPath, { move: true });
    let db = null;
    try {
      db = new Database(args.saleWatchDbPath);
      db.pragma('busy_timeout = 30000');
      require('./sale-watch-reconstruction').configureSaleWatchDb(db);
      let store = null;
      try { store = require('./recent-registration-corpus').createS3ObjectStore(process.env); } catch { store = null; }
      const universe = args.refreshUniverse
        ? await aiSweep.refreshAiMarketUniverse(listingDb, {
            dataDir: args.dataDir || process.env.DOMAINSCOUT_DATA_DIR || '/data',
            store,
            prefix: process.env.DOMAINSCOUT_UNIVERSE_S3_PREFIX || undefined,
          })
        : null;
      const result = await aiSweep.runAiMarketSweep(listingDb, {
        ledgerDb: db,
        domainsDbPath: require('node:path').join(require('node:path').dirname(args.saleWatchDbPath), 'domains.db'),
        budgetMs: args.budgetMs,
      });
      return { universe, ...result };
    } finally {
      try { db && db.close(); } catch { /* advisory */ }
      try { listingDb.close(); } catch { /* advisory */ }
    }
  },
  // Registration clusters: the day's cluster pass, then the join of cluster
  // members against listings and sales. Both walk sale_watch.db and
  // zone_index.db with synchronous statements.
  'registration-clusters': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const { ensureClusterSchema, runDailyClusterPass, runForwardJoinPass } = require('./registration-clusters');
    const clusterDb = new Database(args.saleWatchDbPath);
    const zoneDb = new Database(args.zoneDbPath);
    try {
      clusterDb.pragma('busy_timeout = 30000');
      zoneDb.pragma('busy_timeout = 30000');
      require('./sale-watch-reconstruction').configureSaleWatchDb(clusterDb);
      ensureClusterSchema(clusterDb);
      const pass = await runDailyClusterPass(clusterDb, zoneDb, {});
      const join = await runForwardJoinPass(clusterDb, { universeDir: args.universeDir });
      return { pass, join };
    } finally {
      try { clusterDb.close(); } catch { /* advisory */ }
      try { zoneDb.close(); } catch { /* advisory */ }
    }
  },
  // Sale Watch daily universe diff & exit enqueue: runs 250+ chunked SQLite
  // write transactions against sale_watch.db. When another worker holds the
  // write lock, synchronous busy_timeout waits on the web process froze the
  // entire Express event loop for 10-18s per chunk and timed out /live.
  'sale-watch-daily-universe-pass': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const recon = require('./sale-watch-reconstruction');
    const db = new Database(args.saleWatchDbPath);
    try {
      db.pragma('busy_timeout = 30000');
      recon.configureSaleWatchDb(db);
      return await recon.runDailyUniversePass(db, { dir: args.universeDir });
    } finally {
      try { db.close(); } catch { /* advisory */ }
    }
  },
  // Sale Watch versioned assessment re-score: writes across trailing 30d rows
  // of sale_watch.db; keep off the web thread so HTTP routes never stall.
  'sale-watch-reassess': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const recon = require('./sale-watch-reconstruction');
    const db = new Database(args.saleWatchDbPath);
    try {
      db.pragma('busy_timeout = 30000');
      recon.configureSaleWatchDb(db);
      return recon.ensureAssessmentVersion(db);
    } finally {
      try { db.close(); } catch { /* advisory */ }
    }
  },
  // Sale Watch versioned intake backfill: writes across historical candidates
  // of sale_watch.db; keep off the web thread so HTTP routes never stall.
  'sale-watch-intake-backfill': async (_domainsDb, args) => {
    const Database = require('better-sqlite3');
    const recon = require('./sale-watch-reconstruction');
    const db = new Database(args.saleWatchDbPath);
    try {
      db.pragma('busy_timeout = 30000');
      recon.configureSaleWatchDb(db);
      return await recon.ensureIntakeBackfill(db, {});
    } finally {
      try { db.close(); } catch { /* advisory */ }
    }
  },
};
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const LOCK_WAIT_MS = Math.max(15_000, parseInt(process.env.DOMAINSCOUT_DB_JOB_LOCK_WAIT_MS || '600000', 10) || 600_000);

async function runChild(name, rawArgs, input) {
  let result;
  try {
    const job = JOBS[name];
    if (!job) throw new Error(`unknown job ${name}`);
    // Input (anything too large for a command line) arrives as a message and joins the arguments.
    const args = { ...(rawArgs ? JSON.parse(rawArgs) : {}), ...(input || {}) };
    let db = null;
    // A job waits for whoever holds the write lock (boot maintenance can hold
    // it for minutes): nothing is waiting on this process, unlike the server,
    // whose own connection gives up after 15 s.
    const domainsDb = () => {
      if (!db) { db = require('./db'); db.pragma(`busy_timeout = ${LOCK_WAIT_MS}`); }
      return db;
    };
    result = { ok: true, result: await job(domainsDb, args) };
    try { db && db.close(); } catch { /* advisory */ }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  const exit = () => process.exit(result.ok ? 0 : 1);
  if (process.send) process.send(result, exit); else exit();
}

const running = new Map();

function defaultFork(file, name, env, args, input) {
  return child_process.fork(file, ['--job', name, JSON.stringify(args || {}), ...(input === undefined ? [] : ['--input'])], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'json' });
}

let inputRuns = 0;
/**
 * `input` is an object handed to the child as a message once it has started and merged into its
 * arguments (a command line holds about 128 KB; a message has no such limit). A job given input is
 * its own work and never shares a run.
 */
function runDbJob(name, { args = {}, input, timeoutMs = DEFAULT_TIMEOUT_MS, fork = defaultFork, env = process.env } = {}) {
  if (!JOBS[name]) return Promise.resolve({ ok: false, job: name, error: `unknown job ${name}` });
  // One copy of a job (with the same arguments) at a time: a caller arriving
  // while it runs shares its result.
  const key = input === undefined ? `${name} ${JSON.stringify(args)}` : `${name} input ${inputRuns += 1}`;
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
      child = fork(__filename, name, { ...env, DOMAINSCOUT_DEFER_DB_MAINTENANCE: '1' }, args, input);
      if (input !== undefined) child.send({ input }, error => { if (error) settle({ ok: false, error: `input not delivered: ${error.message}` }); });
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

if (require.main === module && process.argv[2] === '--job') {
  if (process.argv[5] === '--input') process.once('message', message => runChild(process.argv[3], process.argv[4], message && message.input));
  else runChild(process.argv[3], process.argv[4]);
}

module.exports = { runDbJob, JOBS };
