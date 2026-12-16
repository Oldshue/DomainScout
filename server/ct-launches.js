'use strict';

/**
 * Near-live launch detector (Certificate Transparency).
 *
 * Runs in its own child process (server/ct-launch-worker.js, supervised by
 * createCtLaunchSupervisor) next to the daily live-sites stage, so certificate
 * parsing and homepage fetches never load the API event loop or the zone-diff
 * stage.
 *
 *   CT logs (ct-log.js) -> DNS SANs -> registrable domains -> launch rule ->
 *   bounded site observer (live-sites fetchSite/classifyObservation) ->
 *   <universeDir>/<UTC day>/sites/ct-launches.jsonl (this process is its only
 *   writer; the daily stage never touches it, and the public feed merges it
 *   with the day's observations).
 *
 * Launch rule (each registrable domain emitted at most once):
 *   (a) the domain was added in the universe zone tapes (tape/adds.tsv) within
 *       the launch window (default 14 days), or is a went-live row of a recent
 *       movement tape (ns/movement.jsonl, ns-observed/<tld>/movement.jsonl);
 *       a domain of a zone WITH zone data that is not recent (a renewal) is
 *       never a launch;
 *   (b) for configured zone-less zones (default ai, io, sh, si, co) the domain is
 *       seen in CT for the first time, once 7 days of tailing have warmed up
 *       the first-seen store.
 *
 * State on the data volume (<dataDir>/universe/ct/): positions.json (per-log
 * next index), state.json (accumulated tailing time for the warm-up),
 * launches.db (sqlite: recent-add index, first-seen store, emitted set),
 * health.json (read by GET /api/universe/health and the public feed).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const ctLog = require('./ct-log');

const DAY_MS = 86400000;
const MIN_TAIL_BATCH = 16;
const HOUR_MS = 3600000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const JOURNAL_FILE = 'ct-launches.jsonl';
const HEALTH_SCHEMA = 'domainscout.ct-launches-health/v1';
const SOURCE = 'ct';
// Launch source tags: daily stage rows are 'zone-diff'; CT launches carry one of these.
const LAUNCH_SOURCES = Object.freeze({ zoneDiff: 'zone-diff', recentRegistration: 'ct-recent-registration', firstSeen: 'ct-first-seen', siteWatch: 'site-watch' });

function launchSourceOf(rule) {
  if (rule === 'recent-add' || rule === 'went-live') return LAUNCH_SOURCES.recentRegistration;
  if (rule === 'first-seen' || rule === 'first-seen-any') return LAUNCH_SOURCES.firstSeen;
  return null;
}

/** 53-bit integer hash of a registrable domain (compact key for the all-zone first-seen store). */
function domainHash(domain) {
  const digest = crypto.createHash('sha1').update(String(domain)).digest();
  return Number(digest.readBigUInt64BE(0) >> 11n);
}

function defaultSleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() { clearTimeout(timer); signal?.removeEventListener?.('abort', done); resolve(); }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function num(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

const csv = value => String(value || '').split(',').map(s => s.trim()).filter(Boolean);
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
function shiftDay(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const lastLabel = domain => String(domain).slice(String(domain).lastIndexOf('.') + 1);

/** Same gate as the live-sites stage, plus DOMAINSCOUT_CT_LAUNCHES_ENABLED (0 = off, 1 = force on). */
function ctEnabled(env = process.env) {
  if (env.DOMAINSCOUT_CT_LAUNCHES_ENABLED === '0' || env.DOMAINSCOUT_LIVE_SITES_ENABLED === '0') return false;
  return env.DOMAINSCOUT_UNIVERSE_PULL_ENABLED === '1' || env.DOMAINSCOUT_LIVE_SITES_ENABLED === '1' || env.DOMAINSCOUT_CT_LAUNCHES_ENABLED === '1';
}

function resolveCtConfig(env = process.env) {
  return {
    enabled: ctEnabled(env),
    logListUrl: String(env.DOMAINSCOUT_CT_LOG_LIST_URL || '').trim() || ctLog.LOG_LIST_URL,
    logs: csv(env.DOMAINSCOUT_CT_LOGS),
    operators: env.DOMAINSCOUT_CT_OPERATORS ? csv(env.DOMAINSCOUT_CT_OPERATORS) : ctLog.DEFAULT_OPERATORS,
    maxLogs: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_LOGS', 6, 1, 32)),
    // Shards are split by certificate EXPIRY; a cert issued today expires
    // ~47-90 days out, so the shard covering now+offset receives today's certs.
    shardOffsetDays: num(env, 'DOMAINSCOUT_CT_SHARD_OFFSET_DAYS', 60, 0, 800),
    logListRefreshMs: num(env, 'DOMAINSCOUT_CT_LOG_LIST_REFRESH_MS', DAY_MS, 60000, 30 * DAY_MS),
    batch: Math.trunc(num(env, 'DOMAINSCOUT_CT_BATCH', 256, 1, 1024)),
    requestIntervalMs: num(env, 'DOMAINSCOUT_CT_REQUEST_INTERVAL_MS', 100, 0, 60000),
    // A log that is behind is read this many batches at a time, fetched
    // together and applied in order (stepTail). One at a time, a log's pace
    // was one round trip per 256 entries plus the pause after it: 246 entries
    // a second against the 270 a second Let's Encrypt was adding.
    readAhead: Math.trunc(num(env, 'DOMAINSCOUT_CT_READ_AHEAD', 4, 1, 16)),
    // What was read is applied this many entries at a time, each slice one
    // transaction, with the thread released between slices so health and the
    // other logs are never waiting behind a whole read.
    // 4: in production even a 16-entry slice over cold first-seen pages held the
    // main HTTP thread 5 to 8 seconds; 4 keeps HTTP responses responsive.
    applySlice: Math.trunc(num(env, 'DOMAINSCOUT_CT_APPLY_SLICE', 4, 1, 4096)),
    pollMs: num(env, 'DOMAINSCOUT_CT_POLL_MS', 10000, 10, 600000),
    maxEntriesPerSec: num(env, 'DOMAINSCOUT_CT_MAX_ENTRIES_PER_SEC', 1500, 1, 100000),
    maxLag: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_LAG', 1000000, 256, 1e12)),
    // A log is read from its own position only while it can be caught up: its
    // pace is measured every paceWindowMs, and a backlog of more than
    // holeMinLag entries that would take longer than maxCatchUpMs to clear at
    // that pace is set aside as a hole: the live read moves to the head and
    // the entries between are queued for replay (queueHole), never dropped.
    paceWindowMs: num(env, 'DOMAINSCOUT_CT_PACE_WINDOW_MS', 5 * 60000, 100, DAY_MS),
    maxCatchUpMs: num(env, 'DOMAINSCOUT_CT_MAX_CATCH_UP_MS', 45 * 60000, 1000, 30 * DAY_MS),
    // 100,000 entries is six minutes of the busiest log: a shorter backlog is
    // simply read (a stall of the disk under the store looks like "not
    // gaining" for one pace window and then clears).
    holeMinLag: Math.trunc(num(env, 'DOMAINSCOUT_CT_HOLE_MIN_LAG', 100000, 1, 1e12)),
    // The most one fall-behind queues for replay (two days of the busiest
    // log). Anything older is reported as lost, in so many words.
    maxHoleEntries: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_HOLE_ENTRIES', 50000000, 1, 1e12)),
    // Store helper threads (ct-store-threads.js): page readers and the checkpointer.
    storeReaders: Math.trunc(num(env, 'DOMAINSCOUT_CT_STORE_READERS', 4, 0, 16)),
    checkpointEveryMs: num(env, 'DOMAINSCOUT_CT_CHECKPOINT_EVERY_MS', 10000, 0, 600000),
    // Boot catch-up: domains read before the recent-add index finished loading
    // are parked durably (launches.db `deferred`) and evaluated once it is
    // ready. Reading pauses (never drops) while this many are parked.
    maxDeferred: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_DEFERRED', 2000000, 1000, 1e9)),
    // Persisted positions newer than this resume immediately at boot, before the log list is fetched.
    resumeMaxAgeMs: num(env, 'DOMAINSCOUT_CT_RESUME_MAX_AGE_MS', 2 * DAY_MS, 0, 365 * DAY_MS),
    // How long after a (re)start lag/error alerts read as "catching up" rather than degraded.
    catchUpGraceMs: num(env, 'DOMAINSCOUT_CT_CATCH_UP_GRACE_MS', 30 * 60000, 0, DAY_MS),
    backoffMs: num(env, 'DOMAINSCOUT_CT_BACKOFF_MS', 5000, 1, 600000),
    backoffMaxMs: num(env, 'DOMAINSCOUT_CT_BACKOFF_MAX_MS', 300000, 1, 3600000),
    timeoutMs: num(env, 'DOMAINSCOUT_CT_TIMEOUT_MS', 20000, 100, 120000),
    windowDays: Math.trunc(num(env, 'DOMAINSCOUT_CT_LAUNCH_WINDOW_DAYS', 14, 1, 90)),
    warmupDays: num(env, 'DOMAINSCOUT_CT_WARMUP_DAYS', 7, 0, 365),
    zonelessZones: (env.DOMAINSCOUT_CT_ZONELESS_ZONES === undefined ? ['ai', 'io', 'sh', 'si', 'co'] : csv(env.DOMAINSCOUT_CT_ZONELESS_ZONES))
      .map(zone => zone.toLowerCase().replace(/^\.+/, '')),
    firstSeenMax: Math.trunc(num(env, 'DOMAINSCOUT_CT_FIRST_SEEN_MAX', 3000000, 10, 1e9)),
    // All-zone first-seen rule: a first CT sighting on ANY zone is a launch once
    // the store holds this much tailing history (certificate renewals cycle within it).
    firstSeenHistoryDays: num(env, 'DOMAINSCOUT_CT_FIRST_SEEN_HISTORY_DAYS', 90, 0, 3650),
    // Age is the governing retention rule. A row cap remains an explicit
    // emergency override, but a fixed default cannot permanently prevent the
    // configured history window from becoming ready as CT volume grows.
    seenAnyMax: env.DOMAINSCOUT_CT_SEEN_ANY_MAX === undefined ? 0 : Math.trunc(num(env, 'DOMAINSCOUT_CT_SEEN_ANY_MAX', 0, 0, 2e9)),
    // Zero selects a volume-relative reserve (10%, minimum 4 GiB). It is
    // checked on the bounded index-refresh cadence, never per CT entry.
    seenAnyMinFreeBytes: num(env, 'DOMAINSCOUT_CT_SEEN_ANY_MIN_FREE_BYTES', 0, 0, 1e15),
    emittedRetentionDays: Math.trunc(num(env, 'DOMAINSCOUT_CT_EMITTED_RETENTION_DAYS', 30, 1, 3650)),
    concurrency: Math.trunc(num(env, 'DOMAINSCOUT_CT_OBSERVE_CONCURRENCY', 16, 1, 256)),
    maxQueue: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_QUEUE', 20000, 1, 1e6)),
    // A certificate often comes before the zone tape that says the name is
    // new. Tapes of this many recent days are matched against certificates
    // already seen (0 turns it off); a sighting counts when it is no older
    // than lateMatchSightingDays before the tape's day.
    lateMatchDays: Math.trunc(num(env, 'DOMAINSCOUT_CT_LATE_MATCH_DAYS', 8, 0, 14)),
    lateMatchSightingDays: num(env, 'DOMAINSCOUT_CT_LATE_MATCH_SIGHTING_DAYS', 2, 0, 30),
    // Zones whose names are matched before the rest of a tape (a tape is in
    // zone order, and a day's match takes hours of observer time).
    // Also look at every new name with no sighting (0 leaves those to the certificate reader alone).
    lateMatchEveryName: String(env.DOMAINSCOUT_CT_LATE_MATCH_EVERY_NAME ?? '1') !== '0',
    // Daily look at every registered name on the day's watch list (0 turns it off).
    siteWatch: String(env.DOMAINSCOUT_LIVE_SITE_WATCH ?? '1') !== '0',
    lateMatchZonesFirst: String(env.DOMAINSCOUT_CT_LATE_MATCH_ZONES_FIRST ?? 'com').split(',').map(z => z.trim().toLowerCase().replace(/^\.+/, '')).filter(Boolean),
    recheckMs: num(env, 'DOMAINSCOUT_CT_RECHECK_MS', 20 * 60000, 0, DAY_MS),
    maxRechecks: Math.trunc(num(env, 'DOMAINSCOUT_CT_MAX_RECHECKS', 5000, 0, 1e6)),
    indexRefreshMs: num(env, 'DOMAINSCOUT_CT_INDEX_REFRESH_MS', 10 * 60000, 100, DAY_MS),
    healthEveryMs: num(env, 'DOMAINSCOUT_CT_HEALTH_EVERY_MS', 15000, 10, 600000),
    // How often the store's tables are counted for the health record (on another thread).
    storeCountsEveryMs: num(env, 'DOMAINSCOUT_CT_STORE_COUNTS_EVERY_MS', 30 * 60000, 1000, DAY_MS),
    memoSize: Math.trunc(num(env, 'DOMAINSCOUT_CT_MEMO_SIZE', 100000, 0, 5e6)),
    userAgent: String(env.DOMAINSCOUT_CT_USER_AGENT || '').trim() || ctLog.DEFAULT_USER_AGENT,
    // Replay of past ranges shares the tailer's one thread with the live
    // logs, so it has its own rate and waits while a live log is behind.
    // 2,500 a second is a ceiling, not a promise: the store sets the real pace.
    // At the 300 it began with, the holes of one afternoon (3.4 million
    // entries on 2026-12-02) took over three hours.
    replayEntriesPerSec: num(env, 'DOMAINSCOUT_CT_REPLAY_ENTRIES_PER_SEC', 2500, 1, 100000),
    replayPollMs: num(env, 'DOMAINSCOUT_CT_REPLAY_POLL_MS', 30000, 10, 600000),
  };
}

function ctPaths(dataDir) {
  const dir = path.join(dataDir, 'universe', 'ct');
  return {
    dir,
    positions: path.join(dir, 'positions.json'),
    state: path.join(dir, 'state.json'),
    db: path.join(dir, 'launches.db'),
    health: path.join(dir, 'health.json'),
    lock: path.join(dir, 'tailer.lock'),
    // Replay of past index ranges (see requestCtReplay): the server writes the
    // requests, the tailer writes how far it has read each one.
    replayRequests: path.join(dir, 'replay-requests.json'),
    replayProgress: path.join(dir, 'replay-progress.json'),
    // Ranges the tailer itself set aside when a log fell behind (queueHole).
    // Only the tailer writes this file; the server only writes replayRequests.
    replayHoles: path.join(dir, 'replay-holes.json'),
  };
}

function readJsonSync(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

let atomicSeq = 0;
async function atomicJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  atomicSeq += 1;
  const part = `${file}.${process.pid}.${atomicSeq}.part`;
  try {
    await fsp.writeFile(part, JSON.stringify(value));
    await fsp.rename(part, file);
  } catch (error) {
    await fsp.unlink(part).catch(() => {}); // a failed write (e.g. ENOSPC) never leaves a .part behind
    throw error;
  }
}

// ── Store (sqlite on the data volume) ───────────────────────────────────────

/**
 * Opens sqlite through the repo's better-sqlite3 when its native binding is
 * available, else Node's built-in node:sqlite (no new dependency). Only the
 * common prepare/get/all/run/exec surface is used; transactions are explicit.
 */
function openSqlite(file, { readonly = false } = {}) {
  try {
    const Database = require('better-sqlite3');
    return { db: readonly ? new Database(file, { readonly: true, fileMustExist: true }) : new Database(file), driver: 'better-sqlite3' };
  } catch (error) {
    const { DatabaseSync } = require('node:sqlite');
    return { db: readonly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file), driver: 'node:sqlite', fallbackReason: String(error?.message || error).split('\n')[0] };
  }
}

function openLaunchStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const { db, driver } = openSqlite(file);
  // busy_timeout: a checkpoint of this store has taken 5.9 s in production; at 5 s a write gave up as "database is locked".
  for (const pragma of ['journal_mode = WAL', 'synchronous = NORMAL', 'busy_timeout = 30000', 'cache_size = -64000', 'wal_autocheckpoint = 2000']) {
    try { db.exec(`PRAGMA ${pragma}`); } catch { /* best effort (e.g. WAL on :memory:) */ }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS recent (domain TEXT PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS recent_day ON recent(day);
    CREATE TABLE IF NOT EXISTS zone_data (zone TEXT PRIMARY KEY, last_day TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS imported (file TEXT PRIMARY KEY, day TEXT NOT NULL, size INTEGER, mtime REAL, rows INTEGER, at TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS first_seen (domain TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS first_seen_at ON first_seen(at);
    CREATE TABLE IF NOT EXISTS seen_any (h INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS seen_any_at ON seen_any(at);
    CREATE TABLE IF NOT EXISTS emitted (domain TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, job TEXT) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS emitted_at ON emitted(at);
    CREATE INDEX IF NOT EXISTS emitted_state ON emitted(state);
    -- Jobs still to observe, oldest first, read at every start. With only the
    -- two indexes above that read walked the whole table (75 s on production,
    -- with the detector's one thread doing nothing else): this index holds
    -- just the pending rows, already in order.
    -- It carries the job too, so the read never goes back to the table: with
    -- the file cache cold, fetching each of 11,000 jobs by key took 128 s.
    CREATE INDEX IF NOT EXISTS emitted_pending_job ON emitted(at, job) WHERE state = 'pending';
    DROP INDEX IF EXISTS emitted_pending_at;
    CREATE TABLE IF NOT EXISTS deferred (id INTEGER PRIMARY KEY, domain TEXT NOT NULL, zone TEXT, log TEXT, seen_at, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
    -- Zone tapes whose new names have been matched against certificates seen before the tape arrived.
    CREATE TABLE IF NOT EXISTS late_matched (file TEXT PRIMARY KEY, day TEXT NOT NULL, size INTEGER, mtime REAL, rows INTEGER, matched INTEGER, at TEXT) WITHOUT ROWID;
  `);
  const q = {
    recent: db.prepare('SELECT day, kind FROM recent WHERE domain = ?'),
    upsertRecent: db.prepare(`INSERT INTO recent (domain, day, kind) VALUES (?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET day = MAX(day, excluded.day), kind = CASE WHEN excluded.kind = 'went-live' THEN 'went-live' ELSE kind END`),
    zone: db.prepare('SELECT last_day FROM zone_data WHERE zone = ?'),
    upsertZone: db.prepare('INSERT INTO zone_data (zone, last_day) VALUES (?, ?) ON CONFLICT(zone) DO UPDATE SET last_day = MAX(last_day, excluded.last_day)'),
    imported: db.prepare('SELECT size, mtime FROM imported WHERE file = ?'),
    markImported: db.prepare('INSERT OR REPLACE INTO imported (file, day, size, mtime, rows, at) VALUES (?, ?, ?, ?, ?, ?)'),
    pruneRecent: db.prepare('DELETE FROM recent WHERE day < ?'),
    pruneImported: db.prepare('DELETE FROM imported WHERE day < ?'),
    lateMatched: db.prepare('SELECT size, mtime FROM late_matched WHERE file = ?'),
    markLateMatched: db.prepare('INSERT OR REPLACE INTO late_matched (file, day, size, mtime, rows, matched, at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    pruneLateMatched: db.prepare('DELETE FROM late_matched WHERE day < ?'),
    firstSeen: db.prepare('INSERT OR IGNORE INTO first_seen (domain, at) VALUES (?, ?)'),
    firstSeenCount: db.prepare('SELECT COUNT(*) AS n FROM first_seen'),
    firstSeenTrim: db.prepare('DELETE FROM first_seen WHERE domain IN (SELECT domain FROM first_seen ORDER BY at LIMIT ?)'),
    seenAny: db.prepare('INSERT OR IGNORE INTO seen_any (h, at) VALUES (?, ?)'),
    seenAnyRefresh: db.prepare('UPDATE seen_any SET at = ? WHERE h = ? AND at < ?'),
    seenAnyTrimBefore: db.prepare('DELETE FROM seen_any WHERE at < ?'),
    seenAnyCutoff: db.prepare('SELECT at FROM seen_any ORDER BY at LIMIT 1 OFFSET ?'),
    seenAnyTrim: db.prepare('DELETE FROM seen_any WHERE at <= ?'),
    emitted: db.prepare('SELECT state FROM emitted WHERE domain = ?'),
    claim: db.prepare("INSERT OR IGNORE INTO emitted (domain, at, state, job) VALUES (?, ?, 'pending', ?)"),
    finish: db.prepare('UPDATE emitted SET state = ?, at = ?, job = NULL WHERE domain = ?'),
    pending: db.prepare("SELECT domain, job FROM emitted INDEXED BY emitted_pending_job WHERE state = 'pending' ORDER BY at LIMIT ?"),
    pruneEmitted: db.prepare("DELETE FROM emitted WHERE at < ? AND state != 'pending'"),
    // The one count health takes itself: it reads only the pending rows'
    // index. Whole-table counts are taken off this thread (ct-store-counts.js).
    counts: db.prepare("SELECT COUNT(*) AS pending FROM emitted INDEXED BY emitted_pending_job WHERE state = 'pending'"),
    defer: db.prepare('INSERT INTO deferred (domain, zone, log, seen_at, at) VALUES (?, ?, ?, ?, ?)'),
    deferredBatch: db.prepare('SELECT id, domain, zone, log, seen_at, at FROM deferred ORDER BY id LIMIT ?'),
    deferredDrop: db.prepare('DELETE FROM deferred WHERE id <= ?'),
    deferredCount: db.prepare('SELECT COUNT(*) AS n FROM deferred'),
    metaGet: db.prepare('SELECT value FROM meta WHERE key = ?'),
    metaSet: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };
  // Which names might be in `recent`, held in memory (32 MB, four bits set per
  // name). Nearly every certificate is for a name that was not registered in
  // the last two weeks, and proving that from the table cost a read of a cold
  // page per name: in production those reads held the detector's thread for
  // 6 to 19 seconds a batch. A name the filter has never been given is answered
  // without touching the disk; a name it may have been given is read as before.
  // It only ever errs toward reading (rows pruned from the table stay set).
  // It answers nothing until buildRecentFilter has walked the whole table.
  const FILTER_BITS = 2 ** 28;
  const filter = { bits: Buffer.alloc(FILTER_BITS / 8), ready: false, added: 0 };
  const filterSlots = domain => {
    const digest = crypto.createHash('sha1').update(String(domain)).digest();
    return [digest.readUInt32BE(0) % FILTER_BITS, digest.readUInt32BE(4) % FILTER_BITS, digest.readUInt32BE(8) % FILTER_BITS, digest.readUInt32BE(12) % FILTER_BITS];
  };
  const filterAdd = domain => { for (const slot of filterSlots(domain)) filter.bits[slot >>> 3] |= 1 << (slot & 7); filter.added += 1; };
  const filterMightHave = domain => { for (const slot of filterSlots(domain)) if (!(filter.bits[slot >>> 3] & (1 << (slot & 7)))) return false; return true; };
  const recentPage = db.prepare('SELECT domain FROM recent WHERE domain > ? ORDER BY domain LIMIT ?');
  const recentIn = new Map();
  const seenIn = new Map();
  const insertMany = (rows, day) => {
    db.exec('BEGIN');
    try {
      for (const [domain, kind, zone] of rows) {
        filterAdd(domain);
        q.upsertRecent.run(domain, day, kind);
        if (zone) q.upsertZone.run(zone, day);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* none open */ }
      throw error;
    }
  };
  // Row count tracked in memory so health never scans the table. It is
  // persisted in meta (persistMeta) so a restart does not COUNT(*) the
  // multi-million-row store before tailing; only a legacy store without the
  // meta row counts once. A crash may under-count by the rows added since the
  // last persist, which only delays a trim slightly.
  const savedSeenAny = Number((q.metaGet.get('seen_any_rows') || {}).value);
  let seenAnyRows = Number.isFinite(savedSeenAny) && savedSeenAny >= 0 ? savedSeenAny : (Number(db.prepare('SELECT COUNT(*) AS n FROM seen_any').get().n) || 0);
  let deferredRows = Number(q.deferredCount.get().n) || 0;
  let inBatch = false;
  return {
    db, driver,
    /**
     * Runs `work` as one transaction: every write it makes lands together or
     * not at all. Certificate-log batches go through here, so a batch costs
     * one commit instead of one per domain, and a failure part-way leaves the
     * store exactly as it was (the batch is read again from the same
     * position). A call made inside another joins the outer transaction.
     */
    batch: work => {
      if (inBatch) return work();
      const rowsBefore = seenAnyRows;
      const deferredBefore = deferredRows;
      inBatch = true;
      db.exec('BEGIN');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* none open */ }
        seenAnyRows = rowsBefore;
        deferredRows = deferredBefore;
        throw error;
      } finally { inBatch = false; }
    },
    recentOf: domain => (filter.ready && !filterMightHave(domain) ? null : q.recent.get(domain) || null),
    /** recentOf for many names at once: Map of every name asked -> row or null. One statement per 400 names the filter cannot rule out. */
    recentMany: domains => {
      const out = new Map();
      const ask = [];
      for (const domain of domains) {
        if (out.has(domain)) continue;
        out.set(domain, null);
        if (!filter.ready || filterMightHave(domain)) ask.push(domain);
      }
      for (let i = 0; i < ask.length; i += 400) {
        const part = ask.slice(i, i + 400);
        let stmt = recentIn.get(part.length);
        if (!stmt) { stmt = db.prepare(`SELECT domain, day, kind FROM recent WHERE domain IN (${part.map(() => '?').join(',')})`); if (part.length === 400) recentIn.set(400, stmt); }
        for (const row of stmt.all(...part)) out.set(row.domain, { day: row.day, kind: row.kind });
      }
      return out;
    },
    /** Walks `recent` once in short CPU slices, and switches the filter on only after the complete walk. */
    // Yield inside each SQLite page as well as between pages. Under shared-host CPU
    // contention even 2,000 SHA-1 hashes held the production HTTP thread for 61s.
    buildRecentFilter: async ({
      pageRows = 2000,
      maxSliceRows = 64,
      maxSliceMs = 20,
      sliceClock = Date.now,
      pause = () => new Promise(resolve => setImmediate(resolve)),
    } = {}) => {
      if (filter.ready || filter.building) return filter.building || true;
      filter.building = (async () => {
        let after = '';
        for (;;) {
          const rows = recentPage.all(after, pageRows);
          let sliceStarted = sliceClock();
          let sliceRows = 0;
          for (const row of rows) {
            filterAdd(row.domain);
            sliceRows += 1;
            if (sliceRows >= maxSliceRows || sliceClock() - sliceStarted >= maxSliceMs) {
              await pause();
              sliceStarted = sliceClock();
              sliceRows = 0;
            }
          }
          if (rows.length < pageRows) break;
          after = rows[rows.length - 1].domain;
          await pause();
        }
        filter.ready = true;
        return true;
      })().finally(() => { filter.building = null; });
      return filter.building;
    },
    recentFilter: () => ({ ready: filter.ready, added: filter.added }),
    hasZoneData: zone => !!q.zone.get(zone),
    isImported: (file, size, mtime) => { const row = q.imported.get(file); return !!row && row.size === size && row.mtime === mtime; },
    insertRecent: (rows, day) => insertMany(rows, day),
    markImported: (file, day, size, mtime, rows, at) => q.markImported.run(file, day, size, mtime, rows, at),
    pruneRecent: floorDay => { const r = q.pruneRecent.run(floorDay).changes; q.pruneImported.run(floorDay); q.pruneLateMatched.run(floorDay); return r; },
    isLateMatched: (file, size, mtime) => { const row = q.lateMatched.get(file); return !!row && row.size === size && row.mtime === mtime; },
    markLateMatched: (file, day, size, mtime, rows, matched, at) => q.markLateMatched.run(file, day, size, mtime, rows, matched, at),
    /** Of these names, the ones with a certificate sighting at or after sinceMs: [{ domain, at }]. One statement per 400 names. */
    seenAnySince: (domains, sinceMs) => {
      const out = [];
      const byHash = new Map();
      for (const domain of domains) byHash.set(domainHash(domain), domain);
      const hashes = [...byHash.keys()];
      for (let i = 0; i < hashes.length; i += 400) {
        const part = hashes.slice(i, i + 400);
        let stmt = seenIn.get(part.length);
        if (!stmt) { stmt = db.prepare(`SELECT h, at FROM seen_any WHERE h IN (${part.map(() => '?').join(',')}) AND at >= ?`); if (part.length === 400) seenIn.set(400, stmt); }
        for (const row of stmt.all(...part, sinceMs)) out.push({ domain: byHash.get(Number(row.h)), at: Number(row.at) });
      }
      return out;
    },
    /** True when this call recorded the first sighting. */
    markFirstSeen: (domain, at) => q.firstSeen.run(domain, at).changes === 1,
    // `known` is the row count from the off-thread counter; without it the
    // table is counted here (tests, and a store with no counter running).
    trimFirstSeen: (max, known = null) => { const n = Number.isFinite(known) ? known : Number(q.firstSeenCount.get().n); return n > max ? Number(q.firstSeenTrim.run(n - max).changes) : 0; },
    /** All zones: true when this call recorded the domain's first CT sighting. */
    markSeenAny: (domain, at) => {
      const hash = domainHash(domain);
      const added = Number(q.seenAny.run(hash, at).changes) === 1;
      if (added) seenAnyRows += 1;
      // `at` is a bounded-write last-seen timestamp. Refreshing at most daily
      // keeps renewals inside the exact evidence window without rewriting a
      // hot row for every duplicate certificate observation.
      else q.seenAnyRefresh.run(at, hash, at - DAY_MS);
      return added;
    },
    seenAnyCount: () => seenAnyRows,
    /** Time of the oldest sighting held (null when empty): one step along the `at` index. */
    seenAnyOldest: () => { const row = db.prepare('SELECT at FROM seen_any ORDER BY at LIMIT 1').get(); return row && Number.isFinite(Number(row.at)) ? Number(row.at) : null; },
    seenAnyCapacity: (minimumFreeBytes = 0, statfs = fs.statfsSync) => {
      if (file === ':memory:' || typeof statfs !== 'function') return { ok: true, known: false };
      try {
        const disk = statfs(path.dirname(file));
        const freeBytes = Number(disk.bavail) * Number(disk.bsize);
        const totalBytes = Number(disk.blocks) * Number(disk.bsize);
        const pageSize = Number(db.prepare('PRAGMA page_size').pluck().get()) || 0;
        const freePages = Number(db.prepare('PRAGMA freelist_count').pluck().get()) || 0;
        const reusableBytes = pageSize * freePages;
        const reserveBytes = minimumFreeBytes > 0
          ? minimumFreeBytes
          : Math.max(4 * 1024 ** 3, Math.ceil(totalBytes * 0.1));
        const walHeadroomBytes = Math.min(reserveBytes, Math.max(512 * 1024 ** 2, Math.ceil(reserveBytes / 8)));
        return {
          ok: freeBytes >= walHeadroomBytes && freeBytes + reusableBytes >= reserveBytes,
          known: true, freeBytes, reusableBytes, reserveBytes, walHeadroomBytes, totalBytes,
        };
      } catch (error) {
        return { ok: true, known: false, error: String(error.message || error) };
      }
    },
    /** Retains hashes observed at or after cutoff; returns the newest discarded evidence time. */
    trimSeenAnyBefore: cutoff => {
      const row = db.prepare('SELECT MAX(at) AS at FROM seen_any WHERE at < ?').get(cutoff);
      const removed = Number(q.seenAnyTrimBefore.run(cutoff).changes);
      seenAnyRows = Math.max(0, seenAnyRows - removed);
      return { removed, throughAt: removed && Number.isFinite(Number(row?.at)) ? Number(row.at) : null };
    },
    /** Trims the oldest sightings (5% slack) above max; throughAt is the newest trimmed sighting time. */
    trimSeenAny: max => {
      if (!(max > 0)) return { removed: 0, throughAt: null };
      if (seenAnyRows <= max) return { removed: 0, throughAt: null };
      const excess = Math.min(seenAnyRows, seenAnyRows - max + Math.ceil(max * 0.05));
      const row = q.seenAnyCutoff.get(excess - 1);
      if (!row) return { removed: 0, throughAt: null };
      const removed = Number(q.seenAnyTrim.run(row.at).changes);
      seenAnyRows = Math.max(0, seenAnyRows - removed);
      return { removed, throughAt: Number(row.at) };
    },
    isEmitted: domain => !!q.emitted.get(domain),
    /** Claims a domain for emission; false when it was already claimed or emitted (dedupe). */
    claim: (domain, at, job) => q.claim.run(domain, at, JSON.stringify(job)).changes === 1,
    finish: (domain, at, state = 'done') => q.finish.run(state, at, domain),
    pending: limit => q.pending.all(limit).map(row => { try { return JSON.parse(row.job); } catch { return { domain: row.domain }; } }),
    pruneEmitted: beforeMs => q.pruneEmitted.run(beforeMs).changes,
    /** Parks domains read before the index was ready; durable across restarts. */
    deferDomains: (rows, at) => {
      if (!inBatch) db.exec('BEGIN');
      try {
        for (const row of rows) q.defer.run(row.domain, row.zone || null, row.ctLog || null, row.ctSeenAt ?? null, at);
        if (!inBatch) db.exec('COMMIT');
      } catch (error) {
        if (!inBatch) { try { db.exec('ROLLBACK'); } catch { /* none open */ } }
        throw error;
      }
      deferredRows += rows.length;
      return rows.length;
    },
    takeDeferred: limit => q.deferredBatch.all(limit),
    dropDeferred: throughId => { const n = Number(q.deferredDrop.run(throughId).changes) || 0; deferredRows = Math.max(0, deferredRows - n); return n; },
    deferredRows: () => deferredRows,
    persistMeta: () => { q.metaSet.run('seen_any_rows', String(seenAnyRows)); },
    /** Pages a commit lets the write-ahead log reach before it checkpoints itself; 0 leaves that to the checkpointer thread. */
    setAutoCheckpoint: pages => { try { db.exec(`PRAGMA wal_autocheckpoint = ${Math.max(0, Math.trunc(Number(pages) || 0))}`); return true; } catch { return false; } },
    counts: () => ({ ...q.counts.get(), driver }),
    close: () => { try { q.metaSet.run('seen_any_rows', String(seenAnyRows)); } catch { /* closed */ } try { db.close(); } catch { /* closed */ } },
  };
}

// ── Recent-add / went-live index from the universe tapes ────────────────────

const yieldLoop = () => new Promise(resolve => setTimeout(resolve, 0));

async function importTape(store, file, day, kind, stat, now) {
  const rows = [];
  let total = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let domain = null;
    let zone = null;
    if (kind === 'added') {
      const [label, rawZone] = line.split('\t');
      zone = String(rawZone || '').toLowerCase().replace(/^\.+|\.+$/g, '');
      const name = `${String(label || '').toLowerCase()}.${zone}`;
      if (label && zone && /^[a-z0-9.-]+$/.test(name)) domain = name;
    } else {
      if (line.indexOf('went-live') === -1) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.selection !== 'went-live') continue;
      const name = String(row.domain || '').toLowerCase().replace(/\.+$/, '');
      if (/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(name)) domain = name;
    }
    if (!domain) continue;
    rows.push([domain, kind, zone]);
    total += 1;
    if (rows.length >= 5000) { store.insertRecent(rows.splice(0), day); await yieldLoop(); }
  }
  if (rows.length) store.insertRecent(rows, day);
  store.markImported(file, day, stat.size, stat.mtimeMs, total, new Date(now).toISOString());
  return total;
}

/** Imports new or changed tapes of the last windowDays days (idempotent by path+size+mtime) and prunes older rows. */
async function refreshRecentIndex({ store, universeDir, windowDays = 14, now = Date.now() }) {
  const today = utcDay(now);
  const floor = shiftDay(today, -windowDays);
  let entries = [];
  try { entries = await fsp.readdir(universeDir, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const days = entries.filter(e => e.isDirectory() && DAY_PATTERN.test(e.name) && e.name >= floor && e.name <= today).map(e => e.name).sort();
  let files = 0;
  let rows = 0;
  for (const day of days) {
    const candidates = [[path.join(universeDir, day, 'tape', 'adds.tsv'), 'added'], [path.join(universeDir, day, 'ns', 'movement.jsonl'), 'went-live']];
    try {
      for (const tld of await fsp.readdir(path.join(universeDir, day, 'ns-observed'))) {
        if (/^[a-z0-9-]+$/.test(tld)) candidates.push([path.join(universeDir, day, 'ns-observed', tld, 'movement.jsonl'), 'went-live']);
      }
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    for (const [file, kind] of candidates) {
      let stat;
      try { stat = await fsp.stat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (store.isImported(file, stat.size, stat.mtimeMs)) continue;
      rows += await importTape(store, file, day, kind, stat, now);
      files += 1;
    }
  }
  const pruned = store.pruneRecent(floor);
  return { days: days.length, files, rows, pruned, floor };
}

/**
 * Matches the new names of recent zone tapes against certificates seen before
 * the tape arrived. A site usually gets its certificate within hours of
 * registration, a day or more before the zone diff that says the name is new:
 * when that certificate was read the name was not yet "recently added", and
 * the log is not read again. So each tape is walked once (newest day first)
 * and its names handed to onNames(rows, day) -> launches claimed, which waits
 * for room in the observer between slices. A tape is marked done only after
 * its last slice, so a restart walks an unfinished tape again (claims dedupe).
 */
async function matchLateAdds({ store, universeDir, days = 8, sliceRows = 1000, zonesFirst = [], everyName = true, now = Date.now(), onNames, aborted = () => false }) {
  if (!(days > 0) || typeof onNames !== 'function' || typeof store.isLateMatched !== 'function') return { files: 0, rows: 0, matched: 0 };
  const today = utcDay(now);
  const floor = shiftDay(today, -days);
  let entries = [];
  try { entries = await fsp.readdir(universeDir, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const tapeDays = entries.filter(e => e.isDirectory() && DAY_PATTERN.test(e.name) && e.name >= floor && e.name <= today).map(e => e.name).sort().reverse();
  const first = new Set(zonesFirst);
  const total = { files: 0, rows: 0, matched: 0 };
  // Four walks of each tape. The first zones of a day are finished (names
  // with a certificate sighting, then every name not looked at yet) before
  // the same zones of the day before, so the newest day is whole soonest;
  // the other zones follow in the same order. The certificate
  // reader follows a handful of logs and skips when it falls behind, so a
  // sighting only says which names to look at first; every new name is
  // looked at. Each walk is recorded (`<file>#<walk>`), so a restart repeats none.
  const walks = [];
  for (const zones of first.size ? ['first', 'rest'] : ['all']) {
    for (const day of tapeDays) {
      for (const sweep of everyName ? [false, true] : [false]) walks.push({ day, sweep, zones, mark: `${sweep ? 'every' : 'sighted'}:${zones}` });
    }
  }
  const last = `${everyName ? 'every' : 'sighted'}:${first.size ? 'rest' : 'all'}`;
  for (const walk of walks) {
    {
      const day = walk.day;
      const file = path.join(universeDir, day, 'tape', 'adds.tsv');
      let stat;
      try { stat = await fsp.stat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      // Only a tape the index has taken in: its names are then "recently added" for certificates still to come.
      if (!store.isImported(file, stat.size, stat.mtimeMs) || store.isLateMatched(`${file}#${last}`, stat.size, stat.mtimeMs)) continue;
      const key = `${file}#${walk.mark}`;
      if (store.isLateMatched(key, stat.size, stat.mtimeMs)) continue;
      let fileRows = 0;
      let fileMatched = 0;
      let slice = [];
      const stopped = () => ({ files: total.files, rows: total.rows + fileRows, matched: total.matched + fileMatched, stopped: true });
      const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line) continue;
        const [label, rawZone] = line.split('\t');
        const zone = String(rawZone || '').toLowerCase().replace(/^\.+|\.+$/g, '');
        if (walk.zones !== 'all' && first.has(zone) !== (walk.zones === 'first')) continue;
        const name = `${String(label || '').toLowerCase()}.${zone}`;
        if (!label || !zone || !/^[a-z0-9.-]+$/.test(name)) continue;
        slice.push([name, zone]);
        fileRows += 1;
        if (slice.length >= sliceRows) { fileMatched += await onNames(slice.splice(0), day, walk); if (aborted()) return stopped(); }
      }
      if (slice.length) fileMatched += await onNames(slice.splice(0), day, walk);
      if (aborted()) return stopped();
      store.markLateMatched(key, day, stat.size, stat.mtimeMs, fileRows, fileMatched, new Date(now).toISOString());
      if (walk.mark === last) total.files += 1;
      total.rows += fileRows;
      total.matched += fileMatched;
    }
  }
  return total;
}

// ── Launch rule ─────────────────────────────────────────────────────────────

/**
 * { domain, zone } -> { launch, rule, source | reason }. Side effects: records
 * the first CT sighting of zone-less domains (first_seen) and of every domain
 * (seen_any). Callers claim the domain (dedupe) on launch.
 *
 * Rules: recent registration (ct-recent-registration); zone-less first sighting
 * after the warm-up (ct-first-seen); any zone's first sighting once the
 * all-zone store has firstSeenHistoryDays of tailing history (ct-first-seen).
 */
function evaluateLaunch({ domain, zone }, { store, config, nowMs, warmedUp, firstSeenReady = false, recordSeenAny = true, recentOf = null }) {
  if (store.isEmitted(domain)) return { launch: false, reason: 'duplicate' };
  const tld = lastLabel(domain);
  const zoneless = config.zonelessZones.includes('*') ? !store.hasZoneData(zone) : (config.zonelessZones.includes(zone) || config.zonelessZones.includes(tld));
  const firstSighting = zoneless ? store.markFirstSeen(domain, nowMs) : false;
  const anySighting = recordSeenAny && typeof store.markSeenAny === 'function' ? store.markSeenAny(domain, nowMs) : false;
  const recent = recentOf ? recentOf(domain) : store.recentOf(domain);
  const floor = shiftDay(utcDay(nowMs), -config.windowDays);
  if (recent && recent.day >= floor) return { launch: true, rule: recent.kind === 'went-live' ? 'went-live' : 'recent-add', addedDay: recent.day, source: LAUNCH_SOURCES.recentRegistration };
  if (zoneless) {
    // The zone-less store (older, 7-day warm-up) is authoritative for these zones.
    if (!firstSighting) return { launch: false, reason: 'seen-before' };
    if (!warmedUp) return { launch: false, reason: 'warming-up' };
    return { launch: true, rule: 'first-seen', addedDay: null, source: LAUNCH_SOURCES.firstSeen };
  }
  if (firstSeenReady) {
    if (anySighting) return { launch: true, rule: 'first-seen-any', addedDay: null, source: LAUNCH_SOURCES.firstSeen };
    return { launch: false, reason: 'seen-before' };
  }
  if (store.hasZoneData(zone)) return { launch: false, reason: 'not-recently-added' };
  return { launch: false, reason: 'no-zone-data' };
}

// ── Bounded site observer + journal ─────────────────────────────────────────

function createLaunchObserver({ universeDir, store, config, siteConfig, fetchImpl, urlFor, clock = Date.now, log = console, onError = () => {} }) {
  const ls = require('./live-sites');
  const queue = [];
  const rechecks = [];
  const waiters = [];
  let inflight = 0;
  let stopped = false;
  let appendChain = Promise.resolve();
  const stats = { enqueued: 0, observed: 0, emitted: 0, publishable: 0, dropped: 0, rechecked: 0, errors: 0, classes: {} };
  const recentEmits = [];
  const recentPublishable = [];
  const hours = new Map();
  let lastLaunchAt = null;
  let lastPublishableAt = null;
  const timer = setInterval(() => {
    const t = clock();
    let moved = false;
    for (let i = rechecks.length - 1; i >= 0; i -= 1) if (rechecks[i].due <= t) { queue.unshift(rechecks.splice(i, 1)[0]); moved = true; }
    if (moved) pump();
  }, Math.max(50, Math.min(5000, config.recheckMs || 5000)));
  timer.unref?.();

  function settleWaiters() {
    if (queue.length || inflight) return;
    while (waiters.length) waiters.shift()();
  }

  function enqueue(job) {
    if (stopped) return false;
    if (queue.length >= config.maxQueue) {
      stats.dropped += 1;
      store.finish(job.domain, clock(), 'dropped');
      onError('observer', new Error(`launch queue full (${config.maxQueue}); dropped ${job.domain}`));
      return false;
    }
    queue.push({ attempt: 0, ...job });
    stats.enqueued += 1;
    pump();
    return true;
  }

  function pump() {
    while (!stopped && inflight < config.concurrency && queue.length) {
      const job = queue.shift();
      inflight += 1;
      run(job).catch(error => { stats.errors += 1; onError('observer', error); })
        .finally(() => { inflight -= 1; pump(); settleWaiters(); });
    }
    settleWaiters();
  }

  async function observeOne(domain) {
    const watchdogMs = siteConfig.timeoutMs * 2 + 4000;
    let timerId;
    const watchdog = new Promise(resolve => { timerId = setTimeout(() => resolve({ fetched: undefined, classified: { class: 'error', reason: 'watchdog_timeout', status: null } }), watchdogMs); });
    const work = (async () => {
      let fetched;
      try {
        fetched = await ls.fetchSite(domain, { fetchImpl, urlFor, timeoutMs: siteConfig.timeoutMs, maxBytes: siteConfig.maxBytes, maxRedirects: siteConfig.maxRedirects, userAgent: siteConfig.userAgent });
        return { fetched, classified: ls.classifyObservation({ domain, fetched, nameservers: [] }) };
      } catch (error) {
        return { fetched, classified: { class: 'error', reason: `classifier_failure:${String(error?.message || error).slice(0, 80)}`, status: fetched?.status ?? null } };
      }
    })();
    try { return await Promise.race([work, watchdog]); } finally { clearTimeout(timerId); }
  }

  async function run(job) {
    const { fetched, classified } = await observeOne(job.domain);
    stats.observed += 1;
    // CT often precedes the site: a non-built first look is retried once later.
    if (classified.class !== 'built' && job.attempt === 0 && !job.noRecheck && config.recheckMs > 0 && rechecks.length < config.maxRechecks && !stopped) {
      stats.rechecked += 1;
      rechecks.push({ ...job, attempt: 1, due: clock() + config.recheckMs });
      return;
    }
    // A watch look (live-site-watch.js) is journaled only when it says the site went live.
    if (typeof job.onLook === 'function' && !job.onLook(classified)) return;
    await emit(job, fetched, classified);
  }

  function emit(job, fetched, classified) {
    const nowMs = clock();
    const observedAt = new Date(nowMs).toISOString();
    // A name matched after the fact went live when its certificate was seen,
    // not when this look caught up with it: it is filed under that day (never
    // earlier than two days before its tape, never in the future).
    let day = utcDay(nowMs);
    if (job.lateMatch && job.addedDay && DAY_PATTERN.test(job.addedDay)) {
      // With no sighting, the day its tape listed it.
      const seenDay = job.ctSeenAt ? utcDay(Date.parse(job.ctSeenAt)) : job.addedDay;
      const earliest = shiftDay(job.addedDay, -2);
      if (DAY_PATTERN.test(seenDay)) day = seenDay < earliest ? earliest : seenDay > day ? day : seenDay;
    }
    const record = {
      domain: job.domain, zone: lastLabel(job.domain), day,
      class: classified.class, reason: classified.reason, status: classified.status ?? null,
      url: fetched?.requestedUrl || `https://${job.domain}/`, finalUrl: classified.finalUrl || null,
      scheme: fetched?.scheme || null, redirects: fetched?.hops?.length || 0, bytes: fetched?.bytes || 0,
      title: classified.title || null, description: classified.description || null,
      text: classified.searchText ? String(classified.searchText).slice(0, ls.SEARCH_TEXT_MAX) : null,
      titleReal: !!classified.titleReal, spam: !!classified.spam, fingerprint: classified.fingerprint || null,
      provider: null, kit: null, observedAt, version: ls.CLASSIFIER_VERSION,
      source: SOURCE, rule: job.rule, ctLog: job.ctLog || null, ctSeenAt: job.ctSeenAt || null, addedDay: job.addedDay || null,
      launchSource: job.source || launchSourceOf(job.rule),
      attempts: (job.attempt || 0) + 1,
    };
    const file = path.join(universeDir, day, 'sites', JOURNAL_FILE);
    const run = appendChain.then(async () => {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.appendFile(file, `${JSON.stringify(record)}\n`);
      store.finish(job.domain, nowMs, 'done');
      stats.emitted += 1;
      stats.classes[record.class] = (stats.classes[record.class] || 0) + 1;
      const publishable = record.class === 'built' && !record.spam && record.titleReal && !!record.title;
      lastLaunchAt = observedAt;
      recentEmits.push(nowMs);
      const hour = new Date(Math.floor(nowMs / HOUR_MS) * HOUR_MS).toISOString();
      const bucket = hours.get(hour) || { hour, launches: 0, publishable: 0 };
      bucket.launches += 1;
      if (publishable) { bucket.publishable += 1; stats.publishable += 1; lastPublishableAt = observedAt; recentPublishable.push(nowMs); }
      hours.set(hour, bucket);
      while (hours.size > 48) hours.delete(hours.keys().next().value);
      return record;
    });
    appendChain = run.catch(() => {});
    return run;
  }

  function snapshot() {
    const cutoff = clock() - HOUR_MS;
    for (const list of [recentEmits, recentPublishable]) { while (list.length && list[0] < cutoff) list.shift(); if (list.length > 200000) list.splice(0, list.length - 200000); }
    return {
      launches: {
        total: stats.emitted, publishable: stats.publishable, lastHour: recentEmits.length, publishableLastHour: recentPublishable.length,
        lastLaunchAt, lastPublishableAt, perHour: [...hours.values()].slice(-24),
      },
      observer: { queued: queue.length, inflight, rechecksWaiting: rechecks.length, concurrency: config.concurrency, maxQueue: config.maxQueue, ...stats, classes: { ...stats.classes } },
    };
  }

  return {
    enqueue, snapshot,
    queued: () => queue.length,
    idle: () => new Promise(resolve => { if (!queue.length && !inflight) resolve(); else waiters.push(resolve); }).then(() => appendChain),
    flushRechecks: () => { while (rechecks.length) queue.push(rechecks.shift()); pump(); },
    async stop() { stopped = true; clearInterval(timer); await appendChain; },
  };
}

// ── Replay of past index ranges ─────────────────────────────────────────────
// The tail keeps only its current position per log, so entries it moved past
// without recording (2026-12-01 22:50-22:56 UTC: a build whose name reduction
// threw on every entry counted them as parse errors and advanced) are gone
// unless that index range is read again. A replay request names a log and a
// range [start, end); the tailer reads it beside the live logs through the
// same processEntries, so a name already recorded is a duplicate and nothing
// is stored twice. Evidence times of replayed names are the time of the
// replay; a launch job still carries the certificate's own time (ctSeenAt).
const REPLAY_SCHEMA = 'domainscout.ct-replay/v1';
// One range is at most two days of the busiest log; one request at most a
// thousand ranges (a month of fall-behinds was 587 of them on 2026-12-02).
const REPLAY_MAX_RANGE = 50000000;
const REPLAY_MAX_RANGES = 1000;
// A slice in which most entries cannot be read is a fault of this process or
// of the log, never what the log holds: nothing moves past it.
const UNREADABLE_MIN_SLICE = 8;
const mostlyUnreadable = (failed, total) => total >= UNREADABLE_MIN_SLICE && failed * 2 > total;

// The replay loop asks for the list before every step; the file is parsed again only when it has changed.
const replayRequestCache = new Map();
function readReplayRequests(paths) {
  let stamp = null;
  try { const stat = fs.statSync(paths.replayRequests); stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`; }
  catch (error) { if (error.code === 'ENOENT') { replayRequestCache.delete(paths.replayRequests); return []; } }
  const cached = replayRequestCache.get(paths.replayRequests);
  if (stamp && cached && cached.stamp === stamp) return cached.requests.slice();
  const body = readJsonSync(paths.replayRequests);
  const requests = Array.isArray(body?.requests) ? body.requests : [];
  if (stamp) replayRequestCache.set(paths.replayRequests, { stamp, requests });
  return requests.slice();
}

/** Ranges the tailer queued itself when a log fell behind. */
function readReplayHoles(paths) {
  // An unreadable file (cut short by a crash) must not stop the tailer from starting.
  let body = null;
  try { body = readJsonSync(paths.replayHoles); } catch (error) { console.error(`[CT] replay holes file unreadable, starting with none: ${error.message}`); }
  return Array.isArray(body?.requests) ? body.requests : [];
}

/** Everything queued for replay: what an operator asked for, then the tailer's own holes, oldest first. */
function readAllReplay(paths) {
  return [...readReplayRequests(paths), ...readReplayHoles(paths)];
}

/**
 * Queues index ranges for replay. `ranges` is [{ log, start, end }]; `log` is
 * the name or id of a log the tailer has a stored position for (or carries its
 * own `url` and `api`). Returns { queued, duplicates }. The same log and range
 * asked for twice is one request until it has been read to its end.
 */
async function requestCtReplay({ dataDir, ranges, reason = null, now = Date.now } = {}) {
  const fail = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (!Array.isArray(ranges) || !ranges.length) fail('ranges is required: [{ log, start, end }]');
  if (ranges.length > REPLAY_MAX_RANGES) fail(`at most ${REPLAY_MAX_RANGES} ranges per request`);
  const paths = ctPaths(dataDir);
  const known = Object.entries(readJsonSync(paths.positions)?.logs || {}).map(([id, saved]) => ({ id, ...saved }));
  const existing = readReplayRequests(paths);
  const done = readJsonSync(paths.replayProgress)?.ranges || {};
  const queued = [];
  const duplicates = [];
  for (const range of ranges) {
    const wanted = String(range?.log || '').trim();
    const start = Number(range?.start);
    const end = Number(range?.end);
    if (!wanted) fail('every range needs a log (name or id)');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) fail(`invalid range for ${wanted}: start ${range?.start}, end ${range?.end}`);
    if (end - start > REPLAY_MAX_RANGE) fail(`range for ${wanted} is ${end - start} entries; at most ${REPLAY_MAX_RANGE} per range`);
    let target = known.find(entry => entry.id === wanted) || known.find(entry => String(entry.name || '').toLowerCase() === wanted.toLowerCase());
    if (!target && /^https?:\/\//i.test(String(range.url || '')) && ['rfc6962', 'static'].includes(range.api)) target = { id: wanted, name: wanted, api: range.api, url: String(range.url) };
    if (!target || !target.url) fail(`unknown CT log: ${wanted}`);
    // A range the log does not hold can never be read: refused here rather than retried for ever.
    if (Number.isSafeInteger(target.treeSize) && end > target.treeSize) fail(`range for ${wanted} ends at ${end}, beyond the log's ${target.treeSize} entries`);
    // A range that was already read to its end may be asked for again.
    const same = [...existing, ...readReplayHoles(paths), ...queued].find(r => r.logId === target.id && r.start === start && r.end === end && !done[r.id]?.completedAt);
    if (same) { duplicates.push(same); continue; }
    queued.push({
      id: crypto.randomUUID(), logId: target.id, name: target.name || target.id, api: target.api === 'static' ? 'static' : 'rfc6962', url: target.url,
      start, end, reason: reason ? String(reason).slice(0, 300) : null, requestedAt: new Date(now()).toISOString(),
    });
  }
  // A range read to its end stays on the list a week for the record, then makes room.
  const kept = existing.filter(r => !(Date.parse(done[r.id]?.completedAt || '') < now() - 7 * DAY_MS));
  if (queued.length) await atomicJson(paths.replayRequests, { schema: REPLAY_SCHEMA, requests: [...kept, ...queued] });
  return { queued, duplicates };
}

/** Every replay request with how far the tailer has read it. */
function readCtReplay({ dataDir } = {}) {
  const paths = ctPaths(dataDir);
  const progress = readJsonSync(paths.replayProgress)?.ranges || {};
  const ranges = readAllReplay(paths).map(request => replayView(request, progress[request.id]));
  return { schema: REPLAY_SCHEMA, ranges, pending: ranges.filter(r => !r.completedAt).length, remaining: ranges.reduce((sum, r) => sum + r.remaining, 0) };
}

function replayView(request, state) {
  const position = Number.isSafeInteger(state?.position) ? state.position : request.start;
  return {
    ...request, position, remaining: Math.max(0, request.end - position),
    entries: state?.entries || 0, parseErrors: state?.parseErrors || 0, domains: state?.domains || 0, launches: state?.launches || 0,
    errors: state?.errors || 0, lastError: state?.lastError || null, lastErrorAt: state?.lastErrorAt || null,
    startedAt: state?.startedAt || null, updatedAt: state?.updatedAt || null, completedAt: state?.completedAt || null,
  };
}

/** POST queues ranges, GET reports them. Token-gated like the other universe operator routes. */
function registerCtReplayRoutes(app, { dataDir, env = process.env, jsonBody = null } = {}) {
  const { importAuthorized } = require('./universe-lane');
  const guard = handler => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      if (!importAuthorized(req, env)) return res.status(401).json({ error: 'Unauthorized CT replay request' });
      await handler(req, res);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message || 'CT replay request failed' });
    }
  };
  const post = [guard(async (req, res) => {
    const result = await requestCtReplay({ dataDir, ranges: req.body?.ranges, reason: req.body?.reason });
    res.status(202).json({ ...result, replay: readCtReplay({ dataDir }) });
  })];
  if (jsonBody) post.unshift(jsonBody);
  app.post('/api/universe/ct/replay', ...post);
  app.get('/api/universe/ct/replay', guard(async (req, res) => { res.json(readCtReplay({ dataDir })); }));
}

// ── Detector (tailer + rule + observer + health) ────────────────────────────

function retryAfterMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
  const at = Date.parse(String(value));
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : null;
}

function createCtLaunchDetector(options = {}) {
  const env = options.env || process.env;
  const config = { ...resolveCtConfig(env), ...(options.config || {}) };
  const siteConfig = { ...require('./live-sites').resolveLiveSitesConfig(env), ...(options.siteConfig || {}) };
  const { dataDir, universeDir } = options;
  if (!dataDir || !universeDir) throw new Error('dataDir and universeDir are required');
  const clock = options.clock || Date.now;
  const sleep = options.sleep || defaultSleep;
  const log = options.log || console;
  const paths = ctPaths(dataDir);
  fs.mkdirSync(paths.dir, { recursive: true });
  const store = options.store || openLaunchStore(paths.db);
  const httpOpts = { fetchImpl: options.fetchImpl || globalThis.fetch, timeoutMs: config.timeoutMs, userAgent: config.userAgent };
  const savedPositions = readJsonSync(paths.positions)?.logs || {};
  const savedState = readJsonSync(paths.state) || {};
  let tailedMs = Number(savedState.tailedMs) || 0;
  // All-zone first-seen history: tailing time since seen_any started recording,
  // capped by a trim of the store (rows older than the trim point are gone).
  let seenAnyTailedMs = Number(savedState.seenAnyTailedMs) || 0;
  let seenAnyTrimmedThrough = Number.isFinite(Number(savedState.seenAnyTrimmedThrough)) && savedState.seenAnyTrimmedThrough !== null ? Number(savedState.seenAnyTrimmedThrough) : null;
  // Retained coverage advances only while the detector is actively tailing.
  // Migrate the old state conservatively from its last persisted timestamp so
  // a long offline interval can never make the rule look ready.
  const savedCoverage = Number(savedState.seenAnyRetainedTailedMs);
  const savedUpdatedAt = Date.parse(savedState.updatedAt || '');
  let seenAnyRetainedTailedMs = Number.isFinite(savedCoverage) && savedCoverage >= 0
    ? savedCoverage
    : seenAnyTrimmedThrough !== null
      ? Math.min(seenAnyTailedMs, Math.max(0, (Number.isFinite(savedUpdatedAt) ? savedUpdatedAt : seenAnyTrimmedThrough) - seenAnyTrimmedThrough))
      : seenAnyTailedMs;
  // A trim removes every sighting up to its point. If sightings older than
  // the recorded point are still held, nothing was trimmed there: the point
  // was written by a pause (until 2026-12-09 a momentary "database is locked"
  // was taken for lost evidence and zeroed 42 days of history, with every
  // sighting intact). The history is then what the store holds.
  let seenAnyHistoryRestored = null;
  if (seenAnyTrimmedThrough !== null && seenAnyRetainedTailedMs < seenAnyTailedMs && typeof store.seenAnyOldest === 'function') {
    let oldest = null;
    try { oldest = store.seenAnyOldest(); } catch { oldest = null; }
    if (oldest !== null && oldest < seenAnyTrimmedThrough - DAY_MS) {
      const held = Math.min(seenAnyTailedMs, Math.max(0, clock() - oldest));
      if (held > seenAnyRetainedTailedMs) {
        seenAnyHistoryRestored = { from: seenAnyRetainedTailedMs, to: held, oldestAt: new Date(oldest).toISOString(), at: new Date(clock()).toISOString() };
        seenAnyRetainedTailedMs = held;
        seenAnyTrimmedThrough = oldest;
        log.warn?.(`[CtLaunches] first-seen history restored from the store: ${(held / DAY_MS).toFixed(1)} days (oldest sighting ${seenAnyHistoryRestored.oldestAt})`);
      }
    }
  }
  let seenAnyRecording = true;
  let seenAnyPauseReason = null;
  let seenAnyCapacity = null;
  const firstStartedAt = savedState.firstStartedAt || new Date(clock()).toISOString();
  const startedAt = new Date(clock()).toISOString();
  let lastTick = clock();
  let running = false;
  const controller = new AbortController();
  const errors = [];
  const counters = { entries: 0, parseErrors: 0, domains: 0, candidates: 0, duplicates: 0, deferred: 0, drained: 0, lateMatches: 0, tapeSweeps: 0, siteWatch: 0, reasons: {} };
  // Where the reading time goes, in wall-clock ms since start: waiting on the
  // logs, parsing certificates, and applying them to the store. Published in
  // health so a slow detector names its own limit.
  const pace = { fetchMs: 0, parseMs: 0, prewarmMs: 0, storeMs: 0, reads: 0, readsDiscarded: 0, longestApplyMs: 0 };
  // Readers and checkpointer on other threads (ct-store-threads.js); null in tests that pass their own store.
  let storeThreads = null;
  let autoCheckpointOff = false;
  const ruleCounts = {};
  const sourceCounts = {};
  const memo = new Map();
  const tails = new Map();
  const timers = [];
  let index = { lastRefreshAt: null, error: null };
  // False until the first recent-add index refresh of this process settles.
  // Until then tailed domains are deferred (durably), never misclassified.
  let indexReady = false;
  let indexRun = null;
  let draining = null;
  let logList = { fetchedAt: null, error: null, source: null };
  let lastPositionWrite = 0;
  let positionChain = Promise.resolve();

  function recordError(where, error) {
    const message = String(error?.message || error).slice(0, 300);
    errors.push({ at: new Date(clock()).toISOString(), where, message });
    if (errors.length > 20) errors.shift();
    log.error?.(`[CtLaunches] ${where}: ${message}`);
  }

  const observer = options.observer || createLaunchObserver({
    universeDir, store, config, siteConfig, fetchImpl: options.siteFetchImpl, urlFor: options.urlFor, clock, log, onError: recordError,
  });

  const warmedUp = () => tailedMs >= config.warmupDays * DAY_MS;
  const firstSeenHistoryMs = () => Math.min(seenAnyTailedMs, seenAnyRetainedTailedMs);
  const firstSeenReady = () => firstSeenHistoryMs() >= config.firstSeenHistoryDays * DAY_MS;
  function pauseSeenAny(reason) {
    seenAnyRecording = false;
    seenAnyPauseReason = String(reason || 'evidence recording paused').slice(0, 300);
    seenAnyRetainedTailedMs = 0;
    seenAnyTrimmedThrough = Math.max(seenAnyTrimmedThrough ?? 0, clock());
  }
  function checkSeenAnyCapacity() {
    // options.statfs: the disk as a test describes it (the default reads the real one).
    seenAnyCapacity = store.seenAnyCapacity?.(config.seenAnyMinFreeBytes, options.statfs) || { ok: true, known: false };
    if (!seenAnyCapacity.ok) {
      pauseSeenAny('storage reserve reached');
      return false;
    }
    seenAnyRecording = true;
    seenAnyPauseReason = null;
    return true;
  }
  checkSeenAnyCapacity();
  function tick() {
    const t = clock();
    if (running) {
      const delta = Math.max(0, t - lastTick);
      tailedMs += delta;
      seenAnyTailedMs += delta;
      if (seenAnyRecording) seenAnyRetainedTailedMs += delta;
    }
    lastTick = t;
  }

  function firstSeenHealth() {
    const needMs = config.firstSeenHistoryDays * DAY_MS;
    const historyMs = firstSeenHistoryMs();
    const remainingMs = Math.max(0, needMs - historyMs);
    let rows = null;
    try { rows = store.seenAnyCount?.() ?? null; } catch { rows = null; }
    return {
      rule: LAUNCH_SOURCES.firstSeen, historyDays: config.firstSeenHistoryDays, active: remainingMs === 0,
      historyMs, coveredDays: Number((historyMs / DAY_MS).toFixed(2)), remainingMs, daysRemaining: Math.ceil(remainingMs / DAY_MS),
      rows, max: config.seenAnyMax || null, retentionDays: config.firstSeenHistoryDays + 1,
      recording: seenAnyRecording, pauseReason: seenAnyPauseReason, restored: seenAnyHistoryRestored,
      capacity: seenAnyCapacity ? {
        ok: seenAnyCapacity.ok, known: seenAnyCapacity.known,
        freeBytes: seenAnyCapacity.freeBytes ?? null, reusableBytes: seenAnyCapacity.reusableBytes ?? null,
        reserveBytes: seenAnyCapacity.reserveBytes ?? null, walHeadroomBytes: seenAnyCapacity.walHeadroomBytes ?? null,
      } : null,
      trimmedThroughAt: seenAnyTrimmedThrough !== null ? new Date(seenAnyTrimmedThrough).toISOString() : null,
    };
  }

  // Set while a batch is being applied: the domains it added to the memo and
  // the launches it claimed, so a batch that fails can be undone in full.
  let applying = null;

  function remember(domain) {
    if (!config.memoSize) return false;
    if (memo.has(domain)) { memo.delete(domain); memo.set(domain, 1); return true; }
    memo.set(domain, 1);
    if (applying) applying.remembered.push(domain);
    if (memo.size > config.memoSize) memo.delete(memo.keys().next().value);
    return false;
  }

  /** Applies the launch rule to one entry's registrable domains; returns the launches claimed. */
  function processDomains(domains, { ctLog: logName = null, ctSeenAt = null, at = null } = {}) {
    const launches = [];
    tick();
    const nowMs = Number.isFinite(at) ? at : clock();
    const ready = seenAnyRecording && firstSeenReady();
    for (const { domain, zone } of domains) {
      counters.domains += 1;
      if (remember(domain)) { counters.duplicates += 1; continue; }
      let verdict;
      try {
        verdict = evaluateLaunch({ domain, zone }, {
          store, config, nowMs, warmedUp: warmedUp(), firstSeenReady: ready, recordSeenAny: seenAnyRecording,
          recentOf: applying?.recent ? name => (applying.recent.has(name) ? applying.recent.get(name) : store.recentOf(name)) : null,
        });
      } catch (error) {
        // A lock that outlasted the wait is not lost evidence: the batch is
        // rolled back and read again from the same position.
        const busy = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${error?.code || ''} ${error?.message || ''}`);
        if (!busy) pauseSeenAny(`evidence write failed: ${error.code || error.message || error}`);
        throw error;
      }
      if (!verdict.launch) { counters.reasons[verdict.reason] = (counters.reasons[verdict.reason] || 0) + 1; continue; }
      const job = { domain, zone, rule: verdict.rule, source: verdict.source || launchSourceOf(verdict.rule), addedDay: verdict.addedDay, ctLog: logName, ctSeenAt: ctSeenAt ? new Date(ctSeenAt).toISOString() : null };
      if (!store.claim(domain, nowMs, job)) { counters.duplicates += 1; continue; }
      counters.candidates += 1;
      ruleCounts[verdict.rule] = (ruleCounts[verdict.rule] || 0) + 1;
      sourceCounts[job.source] = (sourceCounts[job.source] || 0) + 1;
      launches.push(job);
      if (applying) applying.jobs.push(job);
      else observer.enqueue(job);
    }
    return launches;
  }

  /**
   * Applies one batch of evidence as a unit. Its store writes are one
   * transaction; its launches reach the observer only once that transaction
   * has committed. If anything in it fails, the store is rolled back and the
   * memo forgets the batch's domains, so reading the same entries again
   * evaluates every one of them (a memo left in place would call them
   * duplicates and the launches would be lost).
   */
  function applyBatch(work) {
    if (applying) return work();
    const batch = { remembered: [], jobs: [] };
    applying = batch;
    let result;
    try {
      result = typeof store.batch === 'function' ? store.batch(work) : work();
    } catch (error) {
      for (const domain of batch.remembered) memo.delete(domain);
      throw error;
    } finally { applying = null; }
    for (const job of batch.jobs) observer.enqueue(job);
    return result;
  }

  /** Certificates -> registrable domains. No store access and nothing counted: `null` marks an entry that could not be read. */
  function parseEntries(entries) {
    const parseStart = performance.now();
    const parsed = [];
    for (const entry of entries) {
      if (entry.error) { parsed.push(null); continue; }
      try { parsed.push({ entry, domains: ctLog.entryDomains(entry) }); }
      catch { parsed.push(null); }
    }
    pace.parseMs += performance.now() - parseStart;
    return parsed;
  }

  /**
   * Has the store's helper threads read the pages these names' lookups will
   * touch, and waits for them without holding this thread. After it the
   * batch is applied against a warm file cache. Best effort: with no helper,
   * or one that is slow, the batch is applied as it always was.
   */
  async function prewarm(domains) {
    if (!storeThreads || !config.storeReaders) return false;
    const names = new Set();
    for (const d of domains) if (d && d.domain && !memo.has(d.domain)) names.add(d.domain);
    if (!names.size) return false;
    const keys = { seenAny: [], emitted: [...names], firstSeen: [], refreshBefore: clock() - DAY_MS };
    for (const domain of names) {
      if (seenAnyRecording) keys.seenAny.push(domainHash(domain));
      const tld = lastLabel(domain);
      if (config.zonelessZones.includes('*') || config.zonelessZones.includes(tld)) keys.firstSeen.push(domain);
    }
    const started = performance.now();
    try { return await storeThreads.prewarm(keys); }
    catch (error) { recordError('store readers', error); return false; }
    finally { pace.prewarmMs += performance.now() - started; }
  }

  /** Applies entries already parsed (parseEntries) as one batch; counts them into `tail`. */
  function applyParsed(tail, items) {
    const launches = [];
    const parked = [];
    const parsed = [];
    for (const item of items) {
      counters.entries += 1;
      if (tail) tail.entries += 1;
      if (!item) { counters.parseErrors += 1; if (tail) tail.parseErrors += 1; continue; }
      parsed.push(item);
    }
    const storeStart = performance.now();
    try {
      applyBatch(() => {
        // The recent-registration rows of every name in the batch, read together.
        if (applying && typeof store.recentMany === 'function' && !(tail && !indexReady)) {
          const names = [];
          for (const { domains } of parsed) for (const d of domains) if (!memo.has(d.domain)) names.push(d.domain);
          if (names.length) applying.recent = store.recentMany(names);
        }
        for (const { entry, domains } of parsed) {
          if (tail && !indexReady) {
            for (const d of domains) parked.push({ domain: d.domain, zone: d.zone, ctLog: tail.name || null, ctSeenAt: entry.timestamp || null });
            continue;
          }
          launches.push(...processDomains(domains, { ctLog: tail?.name || null, ctSeenAt: entry.timestamp || null }));
        }
        // Parked before the position advances, so a restart never skips them.
        if (parked.length) store.deferDomains(parked, clock());
      });
    } finally {
      const took = performance.now() - storeStart;
      pace.storeMs += took;
      if (took > pace.longestApplyMs) pace.longestApplyMs = took;
    }
    counters.deferred += parked.length;
    return launches;
  }

  function processEntries(tail, entries) {
    return applyParsed(tail, parseEntries(entries));
  }

  /**
   * Applies what one read returned, slice by slice, each slice one
   * transaction with the thread released between slices. `advance(next,
   * slice, unreadable, launches)` is called after each slice commits. A slice
   * in which most entries cannot be read throws (`held` names what is held).
   */
  async function applyRead(reader, entries, { advance, held, aborted = () => false }) {
    const items = parseEntries(entries);
    // Check unreadability across the whole read before applying slices: when
    // applySlice is smaller than UNREADABLE_MIN_SLICE (e.g. 4 < 8), per-slice
    // checks alone would never trigger on an all-unreadable read.
    let readUnreadable = 0;
    for (const item of items) if (!item) readUnreadable += 1;
    if (mostlyUnreadable(readUnreadable, entries.length)) {
      counters.entries += entries.length;
      counters.parseErrors += readUnreadable;
      if (reader) {
        reader.entries += entries.length;
        reader.parseErrors += readUnreadable;
      }
      throw new Error(`${readUnreadable} of ${entries.length} entries from ${entries[0].index} could not be read; ${held}`);
    }
    const domains = [];
    for (const item of items) if (item) for (const d of item.domains) domains.push(d);
    if (indexReady) await prewarm(domains);
    for (let i = 0; i < entries.length; i += config.applySlice) {
      if (i) await yieldLoop();
      if (aborted()) return false;
      const slice = entries.slice(i, i + config.applySlice);
      const unreadableBefore = reader.parseErrors;
      const launches = applyParsed(reader, items.slice(i, i + config.applySlice));
      // Entries this process cannot read are not skipped in silence: the
      // position stays, the log reports the error and reads them again.
      const unreadable = reader.parseErrors - unreadableBefore;
      if (mostlyUnreadable(unreadable, slice.length)) throw new Error(`${unreadable} of ${slice.length} entries from ${slice[0].index} could not be read; ${held}`);
      advance(slice[slice.length - 1].index + 1, slice, unreadable, launches);
    }
    return true;
  }

  /** Evaluates parked domains in bounded transactions once the index is ready. Idempotent across restarts. */
  function drainDeferred() {
    if (draining) return draining;
    draining = (async () => {
      while (!controller.signal.aborted && indexReady) {
        const rows = store.takeDeferred(2000);
        if (!rows.length) break;
        await prewarm(rows);
        try {
          applyBatch(() => {
            for (const row of rows) processDomains([{ domain: row.domain, zone: row.zone }], { ctLog: row.log, ctSeenAt: row.seen_at, at: Number(row.at) });
            store.dropDeferred(rows[rows.length - 1].id);
          });
        } catch (error) {
          recordError('deferred', error);
          break;
        }
        counters.drained += rows.length;
        await yieldLoop();
      }
    })().finally(() => { draining = null; });
    return draining;
  }

  function positionsBody() {
    const logs = { ...savedPositions };
    for (const tail of tails.values()) {
      if (tail.position === null) continue;
      logs[tail.id] = { name: tail.name, operator: tail.operator || null, api: tail.api, url: tail.url, position: tail.position, treeSize: tail.treeSize, updatedAt: new Date(clock()).toISOString() };
    }
    return { schema: 'domainscout.ct-positions/v1', logs };
  }

  function persistPositions(force = false) {
    const t = clock();
    if (!force && t - lastPositionWrite < 2000) return positionChain;
    lastPositionWrite = t;
    const body = positionsBody();
    positionChain = positionChain.then(() => atomicJson(paths.positions, body)).catch(error => recordError('positions', error));
    return positionChain;
  }

  function newTail(entry) {
    const saved = savedPositions[entry.id];
    return {
      ...entry,
      client: (options.clientFactory || ctLog.createLogClient)(entry, httpOpts),
      position: Number.isSafeInteger(saved?.position) ? saved.position : null,
      resumed: Number.isSafeInteger(saved?.position),
      catchingUp: Number.isSafeInteger(saved?.position),
      treeSize: Number.isSafeInteger(saved?.treeSize) ? saved.treeSize : null,
      entries: 0, parseErrors: 0, requests: 0, errors: 0, consecutiveErrors: 0, skipped: 0, holes: 0, queuedForReplay: 0, lost: 0,
      // How many entries one read asks this log for: halved when a read times
      // out (a big answer over a slow path never completes), grown back as
      // reads succeed.
      batch: config.batch,
      // A log that answers in pages of its own (notePage): the page length and one index a page starts at.
      page: null, pageOrigin: null,
      paceAt: null, paceLag: 0,
      lastError: null, lastErrorAt: null, lastHeadAt: null, lastReadAt: null, retired: false, controller: new AbortController(),
    };
  }

  function settleCatchUp(tail) {
    if (tail.catchingUp && tail.treeSize !== null && tail.position !== null && tail.treeSize - tail.position <= config.batch * 4) tail.catchingUp = false;
  }

  // ── holes: ranges a live log could not read in time, queued for replay ──
  let holes = readReplayHoles(paths);
  let holeChain = Promise.resolve();
  const HOLE_KEEP_MS = 7 * DAY_MS;

  function persistHoles() {
    // A hole read to its end is kept a week for the record, then forgotten along with its progress.
    const cutoff = clock() - HOLE_KEEP_MS;
    holes = holes.filter(hole => {
      const doneAt = Date.parse(replayProgress[hole.id]?.completedAt || '');
      if (!(doneAt < cutoff)) return true;
      delete replayProgress[hole.id];
      return false;
    });
    const body = { schema: REPLAY_SCHEMA, requests: holes.slice() };
    holeChain = holeChain.then(() => atomicJson(paths.replayHoles, body)).then(() => true).catch(error => { recordError('replay holes', error); return false; });
    return holeChain;
  }

  /**
   * Sets [tail.position, tail.treeSize) aside for replay and moves the live
   * read to the head. A feed of what is going live now is not served by a
   * log read hours in the past, and the entries in between are not given up
   * either: they are read by the replay loop once the live logs are at the
   * head, through the same rule, so nothing is lost and nothing is stored
   * twice. The range is on disk before the position moves. Only what exceeds
   * config.maxHoleEntries is dropped, and that is counted and said.
   */
  async function queueHole(tail, why) {
    const from = tail.position;
    const to = tail.treeSize;
    const lag = to - from;
    if (!(lag > 0)) return 0;
    const start = Math.max(from, to - config.maxHoleEntries);
    const lost = start - from;
    const at = new Date(clock()).toISOString();
    const added = new Set();
    const holesBefore = tail.holes;
    for (let a = start; a < to; a += REPLAY_MAX_RANGE) {
      const id = crypto.randomUUID();
      added.add(id);
      holes.push({
        id, logId: tail.id, name: tail.name || tail.id, api: tail.api === 'static' ? 'static' : 'rfc6962', url: tail.url,
        start: a, end: Math.min(to, a + REPLAY_MAX_RANGE), reason: String(why).slice(0, 300), requestedAt: at, source: 'tail',
      });
      tail.holes += 1;
    }
    // The range is on disk or the position does not move: a failed write is retried at the next pace check.
    if ((await persistHoles()) === false) {
      holes = holes.filter(hole => !added.has(hole.id));
      tail.holes = holesBefore;
      return 0;
    }
    tail.skipped += lag;
    tail.queuedForReplay += to - start;
    tail.lost += lost;
    tail.lastSkippedAt = at;
    counters.holes = (counters.holes || 0) + 1;
    counters.queuedForReplay = (counters.queuedForReplay || 0) + (to - start);
    if (lost) counters.lost = (counters.lost || 0) + lost;
    recordError(`log ${tail.name}`, new Error(`${why}; moved to head, entries ${start}-${to} (${to - start}) queued for replay${lost ? `; ${lost} older entries (${from}-${start}) are beyond the replay limit and LOST` : ''}`));
    tail.position = to;
    tail.paceLag = 0;
    persistPositions(true);
    settleCatchUp(tail);
    return lag;
  }

  /**
   * After downtime, or a long stall of the disk, a log can be further behind
   * than this process will make up while the log keeps growing. Each pace
   * window the true head is fetched and the backlog compared with the window
   * before; one of more than holeMinLag entries that would take longer than
   * maxCatchUpMs to clear at the measured pace, or is not shrinking at all,
   * becomes a hole (queueHole) and the live read moves to the head.
   */
  async function skipIfUnreachable(tail) {
    const now = clock();
    if (tail.paceAt === null) { tail.paceAt = now; tail.paceLag = tail.treeSize - tail.position; return false; }
    if (now - tail.paceAt < config.paceWindowMs) return false;
    tail.requests += 1;
    const head = await tail.client.head();
    tail.treeSize = Math.max(tail.treeSize, head.treeSize);
    tail.lastHeadAt = new Date(now).toISOString();
    const lag = tail.treeSize - tail.position;
    const gainedPerMs = (tail.paceLag - lag) / (now - tail.paceAt);
    tail.paceAt = now;
    tail.paceLag = lag;
    if (lag <= config.holeMinLag) {
      // Behind enough to hold the replay back, and not gaining for six checks: set it aside too,
      // or one stuck log would keep every queued hole waiting for good.
      tail.stuckChecks = lag > config.batch * 40 && !(gainedPerMs > 0) ? (tail.stuckChecks || 0) + 1 : 0;
      if (tail.stuckChecks < 6) return false;
    }
    tail.stuckChecks = 0;
    const clearMs = gainedPerMs > 0 ? lag / gainedPerMs : Infinity;
    if (clearMs <= config.maxCatchUpMs) return false;
    await queueHole(tail, `${lag} entries behind and ${Number.isFinite(clearMs) ? `${Math.round(clearMs / 60000)} min from catching up at the current pace` : 'not gaining'}`);
    return true;
  }

  /**
   * Some logs answer in pages of their own, cut at fixed indexes, whatever
   * is asked: Cloudflare Nimbus at every 256th entry, Google Argon at every
   * 32nd. A read that starts between two cuts comes back short, ending on
   * one. Remembering only "this log serves N" (as this code did) made every
   * later read ask for N from wherever it stood, the answers shrank to the
   * next cut again and again, and Nimbus was being read 3.6 entries a
   * request against the 250 a second it adds: 2.9 million entries skipped in
   * three hours on 2026-12-02. What is remembered now is where a page starts
   * and how long it is, so reads sent together start on the log's own cuts.
   */
  function notePage(reader, start, got, asked) {
    if (!got || got >= asked || start + got >= reader.treeSize) return; // a full answer, or one the head cut short
    const onCut = reader.pageOrigin !== null && reader.page && (start - reader.pageOrigin) % reader.page === 0;
    if (onCut) reader.page = got; // a whole page, read from its first entry
    else if (!reader.page) reader.page = asked; // not known yet: the next read starts on a cut and will tell
    reader.pageOrigin = start + got;
  }

  /**
   * Reads from the reader's position: one batch when it is near the head, up
   * to config.readAhead batches at once when it is behind. The reads are sent
   * together and joined in order; the result is always one unbroken run of
   * entries starting at the position. A later read that failed, came back
   * short or does not line up is dropped along with everything after it and
   * is simply asked for again on the next step. A failure of the first read
   * is the step's failure, as before. A log already being asked for less
   * than a full batch (it timed out) is never read ahead. `reader` is a live
   * tail or a replay range: { client, api, position, treeSize, batch }.
   */
  async function readAhead(reader) {
    const tiled = reader.api === 'static' || reader.client?.api === 'static';
    const paged = !tiled && reader.page && reader.pageOrigin !== null;
    const span = tiled ? ctLog.TILE_WIDTH : paged ? reader.page : reader.batch;
    const starts = [reader.position];
    if (config.readAhead > 1 && reader.batch >= config.batch && !reader.consecutiveErrors) {
      let next;
      if (tiled) next = (Math.floor(reader.position / span) + 1) * span;
      else if (paged) next = reader.pageOrigin + (Math.floor((reader.position - reader.pageOrigin) / span) + 1) * span;
      else next = reader.position + span;
      // The same number of entries a step whatever the page length, within reason for one host.
      const most = paged ? Math.min(16, config.readAhead * Math.max(1, Math.round(config.batch / span))) : config.readAhead;
      while (starts.length < most && next < reader.treeSize) { starts.push(next); next += span; }
    }
    if (reader.requests !== undefined) reader.requests += starts.length;
    pace.reads += starts.length;
    const asked = reader.batch;
    const results = await Promise.allSettled(starts.map(start => reader.client.read(start, reader.treeSize, asked)));
    if (results[0].status === 'rejected') throw results[0].reason;
    const entries = [];
    let expected = reader.position;
    for (let i = 0; i < results.length; i += 1) {
      const got = results[i].status === 'fulfilled' ? results[i].value : null;
      if (!got || !got.length || starts[i] !== expected || got[0].index !== expected) { pace.readsDiscarded += results.length - i; break; }
      if (!tiled) notePage(reader, starts[i], got.length, asked);
      for (const entry of got) entries.push(entry);
      expected = got[got.length - 1].index + 1;
    }
    return entries;
  }

  /** One pass of a log: refresh the head when caught up, else read from its position. Returns the delay before the next step. */
  async function stepTail(tail) {
    try {
      if (tail.position === null || tail.treeSize === null || tail.position >= tail.treeSize) {
        tail.requests += 1;
        const head = await tail.client.head();
        tail.treeSize = head.treeSize;
        tail.lastHeadAt = new Date(clock()).toISOString();
        if (tail.position === null) { tail.position = head.treeSize; persistPositions(true); }
        if (tail.position > tail.treeSize) {
          recordError(`log ${tail.name}`, new Error(`stored position ${tail.position} beyond tree size ${tail.treeSize}; restarting at head`));
          tail.position = tail.treeSize;
        }
        if (tail.treeSize - tail.position > config.maxLag) await queueHole(tail, `lag ${tail.treeSize - tail.position} exceeds ${config.maxLag}`);
        tail.consecutiveErrors = 0;
        settleCatchUp(tail);
        if (tail.position >= tail.treeSize) return config.pollMs;
      }
      await skipIfUnreachable(tail);
      if (tail.position >= tail.treeSize) return config.pollMs;
      // Backpressure: never drop parked domains; pause reading instead.
      if (!indexReady && store.deferredRows() >= config.maxDeferred) return config.pollMs;
      const stepStart = performance.now();
      const entries = await readAhead(tail);
      pace.fetchMs += performance.now() - stepStart;
      if (!entries.length) return config.pollMs;
      if (tail.batch < config.batch) tail.batch = Math.min(config.batch, Math.ceil(tail.batch * 1.25));
      // Slice by slice, each one transaction. The position moves only past
      // slices that committed: a failure leaves it at the start of the slice
      // that failed, with nothing of that slice kept.
      await applyRead(tail, entries, { held: 'position held', advance: next => { tail.position = next; } });
      tail.lastReadAt = new Date(clock()).toISOString();
      tail.consecutiveErrors = 0;
      settleCatchUp(tail);
      persistPositions();
      // The per-log entry rate is a ceiling on the whole step, so the time the
      // read and the store already took counts toward the pause.
      const owed = (entries.length * 1000) / config.maxEntriesPerSec - (performance.now() - stepStart);
      return Math.max(config.requestIntervalMs, owed);
    } catch (error) {
      tail.errors += 1;
      tail.consecutiveErrors += 1;
      tail.lastError = String(error?.message || error).slice(0, 300);
      tail.lastErrorAt = new Date(clock()).toISOString();
      if (error?.timeout || /timeout|aborted/i.test(tail.lastError)) tail.batch = Math.max(MIN_TAIL_BATCH, Math.floor(tail.batch / 2));
      recordError(`log ${tail.name}`, error);
      const hinted = retryAfterMs(error?.retryAfter);
      const backoff = Math.min(config.backoffMaxMs, config.backoffMs * 2 ** Math.min(10, tail.consecutiveErrors - 1));
      return Math.min(config.backoffMaxMs, hinted !== null ? Math.max(hinted, backoff) : backoff);
    }
  }

  async function runTail(tail) {
    while (!controller.signal.aborted && !tail.controller.signal.aborted) {
      const delay = await stepTail(tail);
      await sleep(delay, tail.controller.signal);
    }
  }

  // ── replay of past ranges (requestCtReplay) ──
  const replayProgress = readJsonSync(paths.replayProgress)?.ranges || {};
  let replayActive = null;
  let replayLoop = null;
  let lastReplayWrite = 0;
  let replayChain = Promise.resolve();

  function persistReplay(force = false) {
    const t = clock();
    if (!force && t - lastReplayWrite < 5000) return replayChain;
    lastReplayWrite = t;
    // Progress of a range that is no longer on either list, finished over a week ago, is forgotten.
    let listed = null;
    for (const [id, state] of Object.entries(replayProgress)) {
      if (!(Date.parse(state?.completedAt || '') < t - HOLE_KEEP_MS)) continue;
      try { listed = listed || new Set([...holes, ...readReplayRequests(paths)].map(request => request.id)); } catch { break; }
      if (!listed.has(id)) delete replayProgress[id];
    }
    const body = { schema: REPLAY_SCHEMA, ranges: JSON.parse(JSON.stringify(replayProgress)) };
    replayChain = replayChain.then(() => atomicJson(paths.replayProgress, body)).catch(error => recordError('replay progress', error));
    return replayChain;
  }

  // A live log that is behind comes first: the replay never costs the feed its place at the head.
  // "Behind" is forty batches (under a minute of the busiest log): a log a few reads short of the head is at the head.
  const liveBehind = () => [...tails.values()].some(tail => !tail.retired && tail.position !== null && tail.treeSize !== null && tail.treeSize - tail.position > config.batch * 40);

  function nextReplay() {
    let requests;
    // The tail's own holes first: they are the newest entries anyone is waiting for.
    try { requests = [...holes, ...readReplayRequests(paths)]; } catch (error) { recordError('replay requests', error); return null; }
    // In the order asked, except that a range whose last read failed goes behind the others
    // (least recently failed first): one range that cannot be read never holds up the rest.
    const open = requests.filter(request => request && request.id && request.url && !replayProgress[request.id]?.completedAt);
    const failedAt = request => { const state = replayProgress[request.id]; return state?.failing ? String(state.lastErrorAt || '') : ''; };
    return open.sort((a, b) => (failedAt(a) < failedAt(b) ? -1 : failedAt(a) > failedAt(b) ? 1 : 0))[0] || null;
  }

  /** Reads one step of a replay range. Returns the pause before the next step. */
  async function stepReplay(request) {
    const state = replayProgress[request.id] || (replayProgress[request.id] = {
      position: request.start, entries: 0, parseErrors: 0, domains: 0, launches: 0, errors: 0, lastError: null, lastErrorAt: null,
      startedAt: new Date(clock()).toISOString(), updatedAt: null, completedAt: null,
    });
    if (state.position >= request.end) {
      state.completedAt = new Date(clock()).toISOString();
      state.updatedAt = state.completedAt;
      log.log?.(`[CtLaunches] replay of ${request.name} ${request.start}-${request.end} complete: ${state.entries} entries, ${state.parseErrors} unreadable, ${state.launches} launches`);
      await persistReplay(true);
      return 0;
    }
    if (!indexReady || store.deferredRows() > 0 || liveBehind()) return config.pollMs;
    if (!replayActive || replayActive.id !== request.id) {
      const client = (options.clientFactory || ctLog.createLogClient)({ id: request.logId, name: request.name, api: request.api, url: request.url }, httpOpts);
      replayActive = { id: request.id, client, consecutiveErrors: 0, source: { client, api: request.api, batch: config.batch, page: null, pageOrigin: null, position: request.start, treeSize: request.end } };
    }
    // processEntries counts into this as it does into a live tail.
    const reader = { name: request.name, entries: 0, parseErrors: 0 };
    try {
      const stepStart = performance.now();
      // A tiled log is asked for whole tiles (a partial tile of a past width is no longer published).
      const readEnd = request.api === 'static' ? Math.ceil(request.end / ctLog.TILE_WIDTH) * ctLog.TILE_WIDTH : request.end;
      // Read like a live log that is behind: several reads at once, on the log's own page cuts.
      const source = replayActive.source;
      source.position = state.position;
      source.treeSize = readEnd;
      source.consecutiveErrors = replayActive.consecutiveErrors;
      const read = await readAhead(source);
      const entries = (read || []).filter(entry => entry.index >= state.position && entry.index < request.end);
      if (!entries.length || entries[0].index !== state.position) throw new Error(`read returned no entries at ${state.position}`);
      let domainsBefore = counters.domains;
      const finished = await applyRead(reader, entries, {
        held: 'replay held', aborted: () => controller.signal.aborted,
        advance: (next, slice, unreadable, launches) => {
          state.position = next;
          state.entries += slice.length;
          state.parseErrors += unreadable;
          state.domains += counters.domains - domainsBefore;
          domainsBefore = counters.domains;
          state.launches += launches.length;
          counters.replayed = (counters.replayed || 0) + slice.length;
        },
      });
      if (!finished) return 0;
      state.updatedAt = new Date(clock()).toISOString();
      state.failing = false;
      replayActive.consecutiveErrors = 0;
      persistReplay();
      const owed = (entries.length * 1000) / config.replayEntriesPerSec - (performance.now() - stepStart);
      return Math.max(config.requestIntervalMs, owed);
    } catch (error) {
      state.errors += 1;
      state.failing = true;
      state.lastError = String(error?.message || error).slice(0, 300);
      state.lastErrorAt = new Date(clock()).toISOString();
      replayActive.consecutiveErrors += 1;
      recordError(`replay ${request.name}`, error);
      persistReplay();
      const hinted = retryAfterMs(error?.retryAfter);
      const backoff = Math.min(config.backoffMaxMs, config.backoffMs * 2 ** Math.min(10, replayActive.consecutiveErrors - 1));
      return Math.min(config.backoffMaxMs, hinted !== null ? Math.max(hinted, backoff) : backoff);
    }
  }

  async function runReplay() {
    while (!controller.signal.aborted) {
      const request = nextReplay();
      const delay = request ? await stepReplay(request) : config.replayPollMs;
      await sleep(delay, controller.signal);
    }
  }

  function replayHealth() {
    let requests = [];
    try { requests = [...readReplayRequests(paths), ...holes]; } catch { /* reported by nextReplay */ }
    const ranges = requests.map(request => replayView(request, replayProgress[request.id]));
    const open = ranges.filter(r => !r.completedAt);
    // The health record carries every open range and the last few finished ones, not a history.
    return {
      pending: open.length, remaining: ranges.reduce((sum, r) => sum + r.remaining, 0),
      holes: holes.length, holesOpen: open.filter(r => r.source === 'tail').length,
      entriesPerSec: config.replayEntriesPerSec, waitingOnLive: liveBehind(),
      ranges: [...open.slice(0, 100), ...ranges.filter(r => r.completedAt).slice(-20)],
    };
  }

  const explicitOnly = () => config.logs.length > 0 && config.logs.every(v => /^(?:rfc6962:|static:)?https?:\/\//i.test(v));

  async function selectCurrentLogs() {
    let list = options.logList || null;
    if (!list && !explicitOnly()) {
      try {
        list = await ctLog.httpGet(config.logListUrl, httpOpts);
        logList = { fetchedAt: new Date(clock()).toISOString(), error: null, source: config.logListUrl };
      } catch (error) {
        logList = { ...logList, error: String(error.message || error) };
        recordError('log list', error);
        return null;
      }
    } else logList = { fetchedAt: new Date(clock()).toISOString(), error: null, source: options.logList ? 'injected' : 'DOMAINSCOUT_CT_LOGS' };
    return ctLog.selectLogs(list || {}, { operators: config.operators, max: config.maxLogs, now: clock() + config.shardOffsetDays * DAY_MS, include: config.logs });
  }

  async function syncLogs() {
    const selected = await selectCurrentLogs();
    if (!selected) return;
    if (!selected.length) recordError('log list', new Error('no usable CT logs selected'));
    const ids = new Set(selected.map(entry => entry.id));
    for (const tail of tails.values()) {
      if (!ids.has(tail.id) && !tail.retired) { tail.retired = true; tail.controller.abort(); }
    }
    for (const entry of selected) {
      if (tails.has(entry.id) && !tails.get(entry.id).retired) continue;
      const tail = newTail(entry);
      tails.set(entry.id, tail);
      tail.loop = runTail(tail).catch(error => recordError(`log ${tail.name}`, error));
    }
  }

  function refreshIndex() {
    if (indexRun) return indexRun;
    indexRun = (async () => {
      try {
        // options.indexLoader: test seam (e.g. a deliberately slow index load).
        const result = await (options.indexLoader || refreshRecentIndex)({ store, universeDir, windowDays: config.windowDays, now: clock() });
        // Counted off this thread once the counter has reported; until then
        // the trim waits a cycle rather than scan the table here.
        if (!tableCounter || tableCounts.firstSeen !== null) store.trimFirstSeen(config.firstSeenMax, tableCounts.firstSeen);
        const ageTrimmed = store.trimSeenAnyBefore
          ? store.trimSeenAnyBefore(clock() - (config.firstSeenHistoryDays + 1) * DAY_MS)
          : { removed: 0 };
        if (ageTrimmed.removed && Number.isFinite(ageTrimmed.throughAt)) {
          seenAnyTrimmedThrough = Math.max(seenAnyTrimmedThrough ?? 0, ageTrimmed.throughAt);
          seenAnyRetainedTailedMs = Math.min(seenAnyRetainedTailedMs, Math.max(0, clock() - ageTrimmed.throughAt));
        }
        const capTrimmed = config.seenAnyMax > 0 && store.trimSeenAny ? store.trimSeenAny(config.seenAnyMax) : { removed: 0 };
        if (capTrimmed.removed && Number.isFinite(capTrimmed.throughAt)) {
          seenAnyTrimmedThrough = Math.max(seenAnyTrimmedThrough ?? 0, capTrimmed.throughAt);
          seenAnyRetainedTailedMs = Math.min(seenAnyRetainedTailedMs, Math.max(0, clock() - capTrimmed.throughAt));
        }
        checkSeenAnyCapacity();
        store.pruneEmitted(clock() - config.emittedRetentionDays * DAY_MS);
        index = { ...result, lastRefreshAt: new Date(clock()).toISOString(), error: null };
      } catch (error) {
        index = { ...index, error: String(error.message || error), lastErrorAt: new Date(clock()).toISOString() };
        recordError('zone index', error);
      }
      // The persisted index from earlier runs stays usable even when this
      // refresh failed (the failure stays a visible alert), so parked domains
      // are evaluated either way rather than held forever.
      if (!indexReady) { indexReady = true; index = { ...index, readyAt: new Date(clock()).toISOString() }; }
      return index;
    })().finally(() => { indexRun = null; });
    return indexRun;
  }

  // Names a zone tape just called new, whose certificate was read before the
  // tape arrived (matchLateAdds). Runs after each index refresh, one at a time,
  // apart from it: the index is ready without waiting for this.
  let lateRun = null;
  let lateMatch = { lastRunAt: null, files: 0, rows: 0, matched: 0, running: false, error: null };
  async function claimLateAdds(rows, day, walk = {}) {
    const zones = new Map(rows);
    lateMatch = { ...lateMatch, walked: (lateMatch.walked || 0) + rows.length, walkingDay: day, walk: walk.mark || null };
    let picked;
    if (walk.sweep) {
      // Every name of the tape nobody has looked at: no certificate needed.
      picked = rows.map(row => ({ domain: row[0], at: null }));
    } else {
      const since = Date.parse(`${day}T00:00:00Z`) - config.lateMatchSightingDays * DAY_MS;
      picked = store.seenAnySince(rows.map(row => row[0]), since);
    }
    let claimed = 0;
    if (picked.length) {
      // Room first: the observer drops what does not fit, and live launches keep their place in line.
      const room = Math.max(1, Math.min(2000, Math.floor(config.maxQueue / 4)));
      while (!controller.signal.aborted && observer.queued() + picked.length > Math.max(room, picked.length)) await sleep(Math.min(500, config.pollMs || 500), controller.signal).catch(() => {});
      if (controller.signal.aborted) return 0;
      applyBatch(() => {
        const nowMs = clock();
        for (const { domain, at } of picked) {
          if (store.isEmitted(domain)) continue;
          // No second look: the certificate is hours old by now, and the recheck slots are for sites still coming up.
          const job = at === null
            ? { domain, zone: zones.get(domain) || lastLabel(domain), rule: 'tape-sweep', source: LAUNCH_SOURCES.zoneDiff, addedDay: day, ctLog: null, ctSeenAt: null, lateMatch: true, noRecheck: true }
            : { domain, zone: zones.get(domain) || lastLabel(domain), rule: 'recent-add', source: LAUNCH_SOURCES.recentRegistration, addedDay: day, ctLog: null, ctSeenAt: new Date(at).toISOString(), lateMatch: true, noRecheck: true };
          if (!store.claim(domain, nowMs, job)) continue;
          claimed += 1;
          counters.candidates += 1;
          if (at === null) counters.tapeSweeps += 1; else counters.lateMatches += 1;
          ruleCounts[job.rule] = (ruleCounts[job.rule] || 0) + 1;
          sourceCounts[job.source] = (sourceCounts[job.source] || 0) + 1;
          applying.jobs.push(job);
        }
      });
    }
    await yieldLoop();
    return claimed;
  }
  function runLateMatch() {
    if (lateRun || !config.lateMatchDays || typeof store.seenAnySince !== 'function') return lateRun || Promise.resolve(lateMatch);
    lateMatch = { ...lateMatch, running: true };
    lateRun = (async () => {
      try {
        const result = await matchLateAdds({ store, universeDir, days: config.lateMatchDays, zonesFirst: config.lateMatchZonesFirst, everyName: config.lateMatchEveryName, now: clock(), onNames: claimLateAdds, aborted: () => controller.signal.aborted });
        lateMatch = {
          lastRunAt: new Date(clock()).toISOString(), running: false, error: null,
          files: lateMatch.files + result.files, rows: lateMatch.rows + result.rows, matched: lateMatch.matched + result.matched,
        };
      } catch (error) {
        lateMatch = { ...lateMatch, running: false, error: String(error.message || error), lastErrorAt: new Date(clock()).toISOString() };
        recordError('late match', error);
      }
      return lateMatch;
    })().finally(() => { lateRun = null; });
    return lateRun;
  }

  // Site watch (server/live-site-watch.js): the day's list of every registered
  // name containing a watched keyword, looked at once a list, through the same
  // observer. Runs apart from the index and the tape walk.
  const siteWatch = require('./live-site-watch');
  let watchStore = null;
  let watchRun = null;
  let watch = { day: null, names: 0, looked: 0, published: 0, running: false, lastRunAt: null, error: null };
  function runSiteWatch() {
    if (watchRun || !config.siteWatch || !store.db || typeof store.isLateMatched !== 'function') return watchRun || Promise.resolve(watch);
    watchRun = (async () => {
      try {
        const list = await siteWatch.latestWatchList(universeDir);
        const key = list ? `${list.file}#watch` : null;
        if (!list || store.isLateMatched(key, list.stat.size, list.stat.mtimeMs)) return watch;
        if (!watchStore) watchStore = siteWatch.openWatchStore(store.db);
        watch = { ...watch, day: list.day, names: 0, looked: 0, published: 0, running: true, error: null };
        const startedAt = Math.min(clock(), list.stat.mtimeMs);
        const room = Math.max(1, Math.min(2000, Math.floor(config.maxQueue / 4)));
        const pending = new Set();
        for await (const { domain, zone } of siteWatch.watchNames(list.file)) {
          if (controller.signal.aborted) return watch;
          watch.names += 1;
          // Already looked at for this list (a pass cut short by a restart goes on from here).
          const last = watchStore.checkedAt(domain);
          if (last !== null && last >= startedAt) continue;
          while (!controller.signal.aborted && observer.queued() >= room) await sleep(Math.min(500, config.pollMs || 500), controller.signal).catch(() => {});
          if (controller.signal.aborted) return watch;
          const job = { domain, zone, rule: 'site-watch', source: LAUNCH_SOURCES.siteWatch, addedDay: null, ctLog: null, ctSeenAt: null, noRecheck: true };
          let settle;
          const done = new Promise(resolve => { settle = resolve; });
          pending.add(done);
          done.then(() => pending.delete(done));
          job.onLook = classified => {
            let publish = false;
            try {
              publish = watchStore.record(domain, siteWatch.watchState(classified), clock());
              watch.looked += 1;
              if (publish) { watch.published += 1; counters.siteWatch += 1; sourceCounts[job.source] = (sourceCounts[job.source] || 0) + 1; }
            } catch (error) { recordError('site watch', error); }
            settle();
            return publish;
          };
          if (!observer.enqueue(job)) settle();
          if (watch.names % 200 === 0) await yieldLoop();
        }
        await Promise.all([...pending]);
        if (controller.signal.aborted) return watch;
        store.markLateMatched(key, list.day, list.stat.size, list.stat.mtimeMs, watch.names, watch.published, new Date(clock()).toISOString());
        watch = { ...watch, running: false, lastRunAt: new Date(clock()).toISOString() };
      } catch (error) {
        watch = { ...watch, running: false, error: String(error.message || error), lastErrorAt: new Date(clock()).toISOString() };
        recordError('site watch', error);
      }
      return watch;
    })().finally(() => { watchRun = null; if (watch.running && controller.signal.aborted) watch = { ...watch, running: false }; });
    return watchRun;
  }

  function catchingUp() {
    return !indexReady || store.deferredRows() > 0 || [...tails.values()].some(tail => !tail.retired && tail.catchingUp);
  }

  // Whole-table row counts for the health record, taken on another thread
  // (null until the first count arrives; countedAt says how old they are).
  let tableCounts = { recent: null, zones: null, firstSeen: null, emitted: null, countedAt: null };
  let tableCounter = null;

  function health() {
    tick();
    const obs = observer.snapshot();
    let storeCounts = null;
    try { storeCounts = { ...tableCounts, ...store.counts() }; } catch (error) { recordError('store', error); }
    return {
      schema: HEALTH_SCHEMA, pid: process.pid, startedAt, firstStartedAt, updatedAt: new Date(clock()).toISOString(),
      tailedMs, warmup: { days: config.warmupDays, complete: warmedUp(), remainingMs: Math.max(0, config.warmupDays * DAY_MS - tailedMs) },
      firstSeen: firstSeenHealth(),
      config: { windowDays: config.windowDays, zonelessZones: config.zonelessZones, firstSeenHistoryDays: config.firstSeenHistoryDays, batch: config.batch, pollMs: config.pollMs, maxEntriesPerSec: config.maxEntriesPerSec, concurrency: config.concurrency, maxLag: config.maxLag },
      catchUp: { catchingUp: catchingUp(), indexReady, deferred: store.deferredRows(), maxDeferred: config.maxDeferred, drained: counters.drained },
      replay: replayHealth(),
      logList,
      logs: [...tails.values()].filter(tail => !tail.retired).map(tail => ({
        id: tail.id, name: tail.name, operator: tail.operator, api: tail.api, url: tail.url,
        position: tail.position, treeSize: tail.treeSize, lag: tail.position !== null && tail.treeSize !== null ? Math.max(0, tail.treeSize - tail.position) : null,
        resumed: tail.resumed, catchingUp: !!tail.catchingUp, batch: tail.batch, entries: tail.entries, parseErrors: tail.parseErrors, requests: tail.requests, errors: tail.errors,
        consecutiveErrors: tail.consecutiveErrors, skipped: tail.skipped, holes: tail.holes, queuedForReplay: tail.queuedForReplay, lost: tail.lost, page: tail.page,
        lastSkippedAt: tail.lastSkippedAt || null, lastError: tail.lastError, lastErrorAt: tail.lastErrorAt,
        lastHeadAt: tail.lastHeadAt, lastReadAt: tail.lastReadAt,
      })),
      counters: { ...counters, reasons: { ...counters.reasons }, rules: { ...ruleCounts }, sources: { ...sourceCounts } },
      pace: {
        fetchMs: Math.round(pace.fetchMs), parseMs: Math.round(pace.parseMs), prewarmMs: Math.round(pace.prewarmMs), storeMs: Math.round(pace.storeMs), longestApplyMs: Math.round(pace.longestApplyMs),
        reads: pace.reads, readsDiscarded: pace.readsDiscarded, readAhead: config.readAhead, recentFilter: store.recentFilter?.() || null,
        storeThreads: storeThreads ? { ...storeThreads.stats(), autoCheckpoint: autoCheckpointOff ? 'checkpointer thread' : 'on commit' } : null,
      },
      ...obs,
      index, lateMatch: { ...lateMatch, days: config.lateMatchDays }, siteWatch: { ...watch, enabled: !!config.siteWatch }, store: storeCounts,
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576), heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576), memo: memo.size },
      errors: errors.slice(),
    };
  }

  /**
   * Commits stop checkpointing for themselves only while the checkpointer
   * thread is reporting in. If it goes quiet (three intervals, at least a
   * minute), commits take the job back, so the write-ahead log is never left
   * to grow with nobody folding it in.
   */
  function watchCheckpointer() {
    if (!storeThreads || !config.checkpointEveryMs || typeof store.setAutoCheckpoint !== 'function') return;
    const fresh = storeThreads.checkpointAgeMs() <= Math.max(60000, config.checkpointEveryMs * 3);
    if (fresh && !autoCheckpointOff) autoCheckpointOff = store.setAutoCheckpoint(0);
    else if (!fresh && autoCheckpointOff) {
      store.setAutoCheckpoint(2000);
      autoCheckpointOff = false;
      recordError('store checkpointer', new Error('no checkpoint reported; commits checkpoint for themselves again'));
    }
  }

  async function writeHealth() {
    watchCheckpointer();
    try {
      const body = health();
      await atomicJson(paths.health, body);
      await atomicJson(paths.state, { firstStartedAt, tailedMs, seenAnyTailedMs, seenAnyRetainedTailedMs, seenAnyTrimmedThrough, updatedAt: body.updatedAt });
      try { store.persistMeta?.(); } catch (error) { recordError('store meta', error); }
    } catch (error) { log.error?.(`[CtLaunches] health write failed: ${error.message}`); }
  }

  function every(ms, fn) { const t = setInterval(fn, ms); t.unref?.(); timers.push(t); }

  /** Starts tails for recently persisted positions before any network or index work. */
  function resumeSavedTails() {
    for (const [id, saved] of Object.entries(savedPositions)) {
      if (!saved || !saved.url || !Number.isSafeInteger(saved.position) || tails.has(id)) continue;
      const age = clock() - Date.parse(saved.updatedAt || 0);
      if (!(age <= config.resumeMaxAgeMs)) continue;
      const tail = newTail({ id, name: saved.name || id, operator: saved.operator || null, api: saved.api || 'rfc6962', url: saved.url });
      tails.set(id, tail);
      tail.loop = runTail(tail).catch(error => recordError(`log ${tail.name}`, error));
    }
    return tails.size;
  }

  // Boot order (2026-11-07: tailing began ~8 min after start): resume tails
  // from persisted positions first, load the recent-add index in the
  // background (parked domains wait durably for it), and reconcile the log
  // list without blocking the resumed tails.
  async function start() {
    running = true;
    lastTick = clock();
    for (const job of store.pending(config.maxQueue)) if (job?.domain) observer.enqueue(job);
    const resumed = resumeSavedTails();
    if (!options.store && options.storeCounts !== false) {
      tableCounter = require('./ct-store-counts').startStoreCounts({
        file: paths.db,
        everyMs: config.storeCountsEveryMs,
        onCounts: counts => { tableCounts = counts; },
        onError: error => recordError('store counts', error),
      });
    }
    // options.storeThreads: false keeps a test on one thread; a test's own store has no file to share.
    if (!options.store && options.storeThreads !== false && options.storeCounts !== false && (config.storeReaders > 0 || config.checkpointEveryMs > 0)) {
      storeThreads = require('./ct-store-threads').startStoreThreads({
        file: paths.db, readers: config.storeReaders, checkpointEveryMs: config.checkpointEveryMs,
        onCheckpoint: () => watchCheckpointer(),
        onError: error => recordError('store threads', error),
      });
    }
    refreshIndex().then(() => { runLateMatch(); runSiteWatch(); return drainDeferred(); }).catch(error => recordError('zone index', error));
    Promise.resolve(store.buildRecentFilter?.()).catch(error => recordError('recent filter', error));
    const synced = syncLogs().catch(error => recordError('log list', error));
    if (!resumed) await synced;
    replayLoop = runReplay().catch(error => recordError('replay', error));
    await writeHealth();
    every(config.healthEveryMs, () => { writeHealth(); });
    every(config.indexRefreshMs, () => { refreshIndex().then(() => { runLateMatch(); runSiteWatch(); }); });
    every(config.logListRefreshMs, () => { syncLogs().catch(error => recordError('log list', error)); });
    return health();
  }

  async function stop() {
    if (controller.signal.aborted) return;
    tick();
    running = false;
    controller.abort();
    for (const tail of tails.values()) tail.controller.abort();
    for (const t of timers) clearInterval(t);
    try { await tableCounter?.stop(); } catch { /* already stopped */ }
    await Promise.all([...tails.values()].map(tail => tail.loop).filter(Boolean));
    await replayLoop;
    try { await storeThreads?.stop(); } catch { /* already stopped */ }
    if (autoCheckpointOff) { store.setAutoCheckpoint?.(2000); autoCheckpointOff = false; }
    await persistPositions(true);
    await holeChain;
    await persistReplay(true);
    await observer.stop();
    await writeHealth();
    if (!options.store) store.close();
  }

  return { start, stop, health, writeHealth, refreshIndex, runLateMatch, runSiteWatch, drainDeferred, processEntries, processDomains, stepTail, stepReplay, nextReplay, newTail, syncLogs, tails, observer, store, config, paths, persistPositions, queueHole, readAhead, isIndexReady: () => indexReady };
}

// ── Server side: health read, public line, supervisor ──────────────────────

async function readCtHealth({ dataDir, env = process.env, now = Date.now, supervisor = null } = {}) {
  const config = resolveCtConfig(env);
  if (!config.enabled) return { status: 'disabled', enabled: false, alerts: [] };
  let record = null;
  try { record = JSON.parse(await fsp.readFile(ctPaths(dataDir).health, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') return { status: 'failed', enabled: true, alerts: [`CT launch health unreadable: ${error.message}`] };
  }
  const worker = supervisor?.state?.() || null;
  const alerts = [];
  // Lag and transient read errors right after a (re)start are catch-up, not
  // degradation, for at most catchUpGraceMs.
  const sinceStart = now() - Date.parse(record?.startedAt || 0);
  const catchingUp = !!record?.catchUp?.catchingUp && sinceStart <= config.catchUpGraceMs;
  const catchUpNotes = [];
  const soft = catchingUp ? catchUpNotes : alerts;
  if (worker && !worker.running && worker.lastExit) alerts.push(`CT launch worker exited (${worker.lastExit.error || worker.lastExit.signal || `code ${worker.lastExit.code}`}); restart ${worker.nextRestartAt ? `at ${worker.nextRestartAt}` : 'pending'}`);
  if (!record) {
    if (!worker?.running) alerts.push('CT launch detector has not reported health yet');
    return { status: worker?.running ? 'starting' : 'failed', enabled: true, worker, alerts };
  }
  const age = now() - Date.parse(record.updatedAt || 0);
  const staleMs = Math.max(120000, 4 * config.healthEveryMs);
  if (!(age <= staleMs)) alerts.push(`CT launch detector health is stale (${Math.round(age / 1000)}s old)`);
  if (!Array.isArray(record.logs) || !record.logs.length) alerts.push(`CT launch detector follows no logs${record.logList?.error ? `: ${record.logList.error}` : ''}`);
  for (const entry of record.logs || []) {
    // Only a log resuming from a persisted position is catching up; a log
    // that never tailed and keeps failing is degraded even right after boot.
    const sink = entry.catchingUp ? soft : alerts;
    if (entry.consecutiveErrors >= 3) sink.push(`CT log ${entry.name}: ${entry.consecutiveErrors} consecutive errors (${entry.lastError})`);
    if (Number(entry.lag) > config.maxLag / 2) sink.push(`CT log ${entry.name} is ${entry.lag} entries behind`);
    // A catch-up skip (e.g. after downtime) is an event, not a lasting condition:
    // it alerts for an hour, then the log is healthy again if it stays near head.
    const skippedAt = Date.parse(entry.lastSkippedAt || '');
    if (entry.lost && !(now() - skippedAt > DAY_MS)) alerts.push(`CT log ${entry.name} lost ${entry.lost} entries (behind by more than the replay limit)`);
    if (entry.skipped && !(now() - skippedAt > 3600000)) {
      const fullyQueuedForReplay = !entry.lost && entry.queuedForReplay !== undefined && Number(entry.queuedForReplay) >= Number(entry.skipped);
      const target = fullyQueuedForReplay ? catchUpNotes : alerts;
      target.push(entry.queuedForReplay === undefined
        ? `CT log ${entry.name} skipped ${entry.skipped} entries to stay near-live`
        : `CT log ${entry.name} fell ${entry.skipped} entries behind; ${entry.queuedForReplay} are queued for replay`);
    }
  }
  if (record.observer?.dropped) alerts.push(`CT launch observer dropped ${record.observer.dropped} launches (queue full)`);
  if (record.index?.error) alerts.push(`CT launch zone index refresh failed: ${record.index.error}`);
  if (record.firstSeen?.recording === false) alerts.push(`CT first-seen evidence recording is paused: ${record.firstSeen.pauseReason || 'storage unavailable'}; other launch rules continue`);
  if (record.firstSeen?.trimmedThroughAt && !record.firstSeen.active) {
    // A store that hit its cap needs someone; that is an alert. History that is
    // simply filling back up needs only time (months), and an alert that cannot
    // clear for months hides the ones that matter: it is a note.
    if (record.firstSeen.max) alerts.push(`CT first-seen store hit its cap (${record.firstSeen.max} rows); history is ${record.firstSeen.coveredDays} of ${record.firstSeen.historyDays} days, so the ct-first-seen rule is off`);
    else catchUpNotes.push(`CT first-seen history is recovering automatically (${record.firstSeen.coveredDays} of ${record.firstSeen.historyDays} days); the ct-first-seen rule remains off until evidence is complete`);
  }
  // Entries set aside for replay are being worked through: said, not alarmed about.
  if (record.replay?.pending) catchUpNotes.push(`CT replay: ${record.replay.remaining} entries in ${record.replay.pending} ranges still to read`);
  const status = !(age <= staleMs) ? 'stale' : alerts.length ? 'degraded' : catchingUp ? 'catching-up' : 'ok';
  return { ...record, status, enabled: true, worker, alerts, catchUpNotes };
}

/** Compact public status for the feed: no domains, logs or errors. */
function publicLiveLine(health, now = Date.now()) {
  if (!health || health.status === 'disabled') return { status: 'off', lastLaunchAt: null, launchesLastHour: 0, warmingUp: false };
  const fresh = !!health.updatedAt && now - Date.parse(health.updatedAt) < 5 * 60000;
  const status = !fresh ? 'stale' : health.status === 'ok' ? 'live' : health.status === 'starting' ? 'starting' : health.status === 'catching-up' ? 'catching-up' : 'degraded';
  return {
    status,
    lastLaunchAt: health.launches?.lastPublishableAt || null,
    launchesLastHour: Number(health.launches?.publishableLastHour) || 0,
    warmingUp: !!health.warmup && !health.warmup.complete,
  };
}

function createCtLaunchSupervisor({ dataDir, universeDir, env = process.env, spawnImpl = spawn, log = console, now = Date.now, restartBaseMs = 30000 } = {}) {
  const config = resolveCtConfig(env);
  let child = null;
  let stopped = false;
  let restarts = 0;
  let lastExit = null;
  let startedAtMs = null;
  let nextRestartAt = null;
  let timer = null;

  function schedule() {
    restarts += 1;
    const delay = Math.min(600000, restartBaseMs * 2 ** Math.min(5, restarts - 1));
    nextRestartAt = new Date(now() + delay).toISOString();
    timer = setTimeout(() => { timer = null; nextRestartAt = null; if (!stopped) launch(); }, delay);
    timer.unref?.();
  }

  function launch() {
    let proc;
    try {
      proc = spawnImpl(process.execPath, [path.join(__dirname, 'ct-launch-worker.js')], {
        env: { ...env, DOMAINSCOUT_DATA_DIR: dataDir, DOMAINSCOUT_UNIVERSE_DIR: universeDir },
        stdio: ['ignore', 'inherit', 'inherit'],
      });
    } catch (error) {
      lastExit = { error: `spawn failed: ${error.message}`, at: new Date(now()).toISOString() };
      log.error?.(`[CtLaunches] ${lastExit.error}`);
      schedule();
      return;
    }
    child = proc;
    startedAtMs = now();
    proc.once('error', error => { lastExit = { error: error.message, at: new Date(now()).toISOString() }; });
    proc.once('exit', (code, signal) => {
      if (child === proc) child = null;
      lastExit = { code, signal, at: new Date(now()).toISOString(), ...(code === 3 ? { error: 'another CT tailer holds the lock' } : {}) };
      if (stopped) return;
      log.error?.(`[CtLaunches] worker exited ${signal || code}; restarting with backoff`);
      if (now() - startedAtMs > 10 * 60000) restarts = 0;
      schedule();
    });
  }

  const api = {
    enabled: config.enabled,
    start() { if (!config.enabled || stopped || child || timer) return false; launch(); return true; },
    stop() { stopped = true; if (timer) clearTimeout(timer); try { child?.kill('SIGTERM'); } catch { /* gone */ } },
    state: () => ({ running: !!child, pid: child?.pid || null, startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null, restarts, lastExit, nextRestartAt }),
    health: () => readCtHealth({ dataDir, env, now, supervisor: api }),
  };
  return api;
}

module.exports = {
  JOURNAL_FILE, SOURCE, LAUNCH_SOURCES, launchSourceOf, domainHash, HEALTH_SCHEMA, ctEnabled, resolveCtConfig, ctPaths, openSqlite, openLaunchStore,
  refreshRecentIndex, matchLateAdds, evaluateLaunch, createLaunchObserver, createCtLaunchDetector,
  readCtHealth, publicLiveLine, createCtLaunchSupervisor, utcDay, shiftDay,
  REPLAY_SCHEMA, requestCtReplay, readCtReplay, registerCtReplayRoutes,
};
