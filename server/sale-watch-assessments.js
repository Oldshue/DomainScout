'use strict';

// Stored Sale Watch ledger assessments.
//
// The ledger used to run assessSaleEntry over the whole departure window on
// every request (a SQL function per row) and again in readSaleWatchLedger.
// This module persists each candidate's assessment instead:
//
//   sale_watch_assessments       one row per candidate: assessment VERSION,
//                                tier, classification, reportDate,
//                                evidenceRank, rationale, the assessment
//                                object (basis, departureDaySource, signals,
//                                counterEvidence, ...) and the transfer
//                                evidence the classifier adds to discovery.
//   sale_watch_assessment_views  view membership, keyed
//                                (view, report_date DESC, evidence_rank,
//                                dlen, domain): one index walk serves any
//                                view page in display order.
//
// Trigger bodies never rely on INSERT OR IGNORE: an outer upsert's conflict
// policy overrides it inside a trigger and raised UNIQUE failures on ingest.
// Triggers on sale_watch_candidates mark a row dirty whenever its evidence,
// state or other assessment inputs change; the row keeps serving its previous
// assessment until the indexer worker (server/sale-watch-index-worker.js)
// rewrites it. A VERSION bump rebuilds in place the same way. Rows whose
// assessment depends on the clock (72 h staleness, the 3-day seller-departure
// window, the 14-day off-market rule) carry refresh_at and are re-assessed by
// the worker when that boundary passes, so no request ever assesses.
//
// Writes happen only on a writable handle, in small transactions, normally on
// the indexer worker thread. Reads (readStoredLedgerEntries) are plain indexed
// SELECTs and work on readonly connections.

// Called through the module object so tests can count adjudicator calls.
const path = require('path');
const evidenceModule = require('./sale-watch-evidence');
const { matchesSaleView, evidenceRank, VERSION } = evidenceModule;
// The complete record of seller departures: one row per seller-origin
// candidate, written in the same transaction as its stored assessment.
const ledger = require('./sale-watch-ledger');

const TABLE = 'sale_watch_assessments';
const VIEWS_TABLE = 'sale_watch_assessment_views';
const SALE_VIEWS = Object.freeze(['all', 'leads', 'focus', 'alpha', 'transfer', 'probable', 'suspected', 'excluded']);
const STRONG_VIEWS = new Set(['focus', 'probable', 'transfer', 'alpha']);
// Completion marker: JSON { version, completeAt, rows }, written by the worker
// only when a pass ends with no dirty or older-VERSION rows left. Until a
// marker exists the ledger is served by the read-time path (f3c6494); once one
// exists (any VERSION) the stored path serves, and a later VERSION bump is
// rebuilt in place without falling back.
const META_READY = 'assessment_store';
// Plain-version key written by earlier unreleased builds of this branch.
const META_READY_LEGACY = 'assessment_store_version';
const META_SEEDED = 'assessment_store_seeded';
// Window marker: JSON { version, windowDays, from, completeAt }, written once
// every candidate departing on/after `from` has a clean assessment on VERSION.
// Lets a windowed ledger read (days <= windowDays) serve stored pages before
// the whole-table pass completes.
const META_WINDOW = 'assessment_store_window';
// Persisted assess-signal position: JSON { version, day, rid, at }. Written
// after every batch so a restarted reassessment resumes where it stopped
// instead of rescanning the window from the top; cleared once the phase drains.
const META_SIGNAL_CURSOR = 'assessment_store_signal_cursor';
// Window walk mark: JSON { version, from, at }, written when the full walk of
// the window (assess-window) drains on VERSION. From then on a window row can
// only need work by being dirty, so the walk is not repeated (windowSteady).
const META_WINDOW_WALKED = 'assessment_store_window_walked';
// Rebuild progress mark: JSON { version, at, examined }, rewritten after every
// committed batch. The freshness contract reads it to tell a rebuild that is
// making progress (informational) from one that has stopped (degraded).
const META_PROGRESS = 'assessment_store_progress';
// VERSION the high-signal window walk last drained for. That walk skips rows
// already current by reading each one, so repeating it is a long read that
// finds almost nothing (2026-11-26: 35 minutes for 19 rows, with the WAL
// pinned at 3.4 GB behind it). Once drained it is not repeated for the
// version: rows that arrive or change later are queued by the dirty triggers.
const META_SIGNAL_DONE = 'assessment_store_signal_done';
// Rows between two slice boundaries of a long drain, and how many dirty rows
// are written at each boundary so new evidence never waits for the drain to end.
const DEFAULT_SLICE_ROWS = 40000;
const SLICE_DIRTY_ROWS = 50000;
// The window marker's count reads the whole window (44 minutes in production
// on 2026-12-02). In steady state it is attempted only once the dirty backlog
// is this small, when it can succeed.
const MARKER_ATTEMPT_MAX_DIRTY = 5000;
const DEFAULT_WINDOW_DAYS = 30;
// The window marker tolerates this share of dirty rows in the window: a dirty
// row keeps serving its previous stored assessment until the worker rewrites
// it, so a trickle of evidence changes never blocks the switchover.
const WINDOW_DIRTY_MAX_RATIO = 0.005;
const DEFAULT_BATCH = 100;
// Evidence-free rows are written by bulk SQL, this many per transaction.
const BULK_BATCH = 2000;
// A write batch that finds the main writer holding the WAL lock past
// busy_timeout is retried (cursor unchanged) with backoff instead of ending
// the pass.
const BUSY_RETRIES = 8;
const BUSY_BACKOFF_MS = 50;
const SEED_CHUNK = 2000;
// Dirty window rows one steady-state pass lists (and sorts) in memory.
const STEADY_WINDOW_LIST = 100000;
const DAY_MS = 86400000;
// ── Seller departures first ──────────────────────────────────────────────
// A name that leaves a marketplace has to be on the Sale Watch list within a
// day, and its verdict can only be written once its registry and site checks
// are in (each write marks the row dirty). The dirty queue is drained longest
// waiting first and held 195,000 rows on 2026-12-02 (two days deep), so such a
// row would wait days behind rows that cannot become a sale. Two queues run
// ahead of everything else, at the start of every assessment stage and again
// every PRIORITY_INTERVAL_MS while a longer drain is under way:
//   assess-departures  dirty rows of seller departures from the last
//                      PRIORITY_DAYS days, newest departure first, read from
//                      the partial seller index of the candidate keys;
//   assess-sold-rule   once per SOLD_RULE: the stored seller departures of the
//                      last SOLD_RULE_DAYS days whose verdict the rule can
//                      change (CAN_CHANGE), newest first, from a saved position.
// Neither reads a candidate it does not write. The rule pass is why a sale
// rule change needs no VERSION bump (which would re-judge every stored row).
const PRIORITY_DAYS = 7;
const PRIORITY_INTERVAL_MS = 120000;
const PRIORITY_RUN_MS = 300000;
/** Up to this many dirty rows the seller-departure queue is listed from the dirty index. */
const DIRTY_DRIVEN_MAX = 20000;
const SOLD_RULE_DAYS = 30;
const SOLD_RULE_RUN_MS = 240000;
const SOLD_RULE_BATCH = 25;
const META_SOLD_RULE = 'assessment_sold_rule';
// 'portfolio-kit' since rule 3: a kit formed from a web host's own page title is no kit.
const CAN_CHANGE = Object.freeze(['unconfirmed-move', 'acquisition-candidate', 'seller-departure', 'likely-sale', 'transfer-in-progress', 'transfer-completed', 'transferred-and-built', 'portfolio-kit']);
// ── Names that left Spaceship's for-sale nameservers ──────────────────────
// launch1/launch2.spaceship.net are cataloged as parking on the tapes (they
// also hold every new Spaceship registration: 35,000 movement rows a day), so
// those departures are not in the seller index the two queues above read.
// Since rule 3 such a name is a listing when its registry record sits at
// another registrar. New departures get their verdict from the ordinary dirty
// queue after their checks. The ones already stored are found once per
// SOLD_RULE from the movement tapes: every departure from that pair in the
// last SPACESHIP_PASS_DAYS days whose stored registry record names another
// registrar is re-judged (a few dozen a day of about 9,000). One tape is read
// per round, newest day first; the position is saved in META_SPACESHIP_RULE.
const SPACESHIP_PASS_DAYS = 21;
const SPACESHIP_PASS_RUN_MS = 60000;
const META_SPACESHIP_RULE = 'assessment_spaceship_rule';
const SPACESHIP_TAPE_ORIGIN = /"prev_ns":\["launch\d*\.spaceship\.(?:net|com)"/;
const SPACESHIP_ORIGIN_HOST = /^launch\d*\.spaceship\.(?:net|com)$/i;
const LIVE_STATES_SQL = "('detected','transferring','probing','parked-watch','exited')";
// Candidate columns the adjudicator reads (candidateEntry / candidateSelectSql
// eligibility): a change to one of their INPUT KEYS (inputKeySql) marks the
// assessment dirty. Bookkeeping columns are deliberately absent and can never
// dirty a row: search_text and the search documents (search_version, theme,
// census facts), probe_priority, next_probe_at, last_seen_day, last_price.
// The stale search rebuild and the probe-priority backfill rewrite those on
// every row and must not re-dirty assessments the worker has just written.
const INPUT_COLUMNS = ['evidence_json', 'state', 'outcome', 'outcome_tier', 'probe_count', 'exit_observed_day', 'first_seen_day', 'last_stream', 'updated_at'];
// Bookkeeping paths inside evidence_json the adjudicator never reads (the
// adoption-kit pass restamps markedAt on every run).
const EVIDENCE_BOOKKEEPING_PATHS = Object.freeze(['$.discovery.kit.markedAt']);

/**
 * SQL for one input column's comparison key, optionally on a row alias
 * ('old.' / 'new.' in triggers). evidence_json drops bookkeeping paths;
 * updated_at only matters as the lastObservedAt fallback, so it is NULL
 * whenever the evidence carries its own lastObservedAt.
 */
function inputKeySql(column, p = '') {
  const c = `${p}${column}`;
  if (column === 'evidence_json') {
    return `CASE WHEN json_valid(${c}) THEN json_remove(${c}, ${EVIDENCE_BOOKKEEPING_PATHS.map(path => `'${path}'`).join(', ')}) ELSE ${c} END`;
  }
  if (column === 'updated_at') {
    return `CASE WHEN json_valid(${p}evidence_json) AND COALESCE(json_extract(${p}evidence_json, '$.lastObservedAt'), '') <> '' THEN NULL ELSE ${c} END`;
  }
  return c;
}
const INPUT_KEYS_SQL = INPUT_COLUMNS.map((c, i) => `${inputKeySql(c)} AS input_k${i}`).join(', ');

// ── Ledger population: the ONE definition ────────────────────────────────
// Every sale_watch_candidates row with a domain belongs to the ledger and gets
// exactly one stored assessment row: ineligible (zero-weight suffix),
// excluded/noise and evidence-free rows included, each with its tier (view
// membership still follows the read-time eligibility rule). The window drain,
// windowCoverage, the dirty triggers, seeding and the stored read path all use
// these fragments, so the drain's queue is exactly what coverage counts.
function populationSql(c = 'c') {
  return `(${c}.domain IS NOT NULL AND ${c}.domain <> '')`;
}
// A population row departing inside the window (binds @from).
function windowSql(c = 'c') {
  return `(${populationSql(c)} AND ${c}.exit_observed_day >= @from)`;
}
// No current assessment: no row, dirty, or another VERSION (binds @version).
function needsAssessmentSql(a = 'a') {
  return `(${a}.domain IS NULL OR ${a}.dirty = 1 OR ${a}.version IS NULL OR ${a}.version <> @version)`;
}
// Nothing for the adjudicator to read: written through the bulk SQL path.
function noEvidenceSql(c = 'c') {
  return `(${c}.evidence_json IS NULL OR NOT json_valid(${c}.evidence_json))`;
}
// Rows that can actually become (or already were) likely-sale: a prior
// likely-sale verdict (stored or in the evidence), a marketplace-origin
// departure, or transfer / buyer-use evidence. The v16 window rebuild
// reassesses these first so names return to Probably sold within minutes;
// the adjudicator still decides every verdict (no evidence boundary change).
// Every other window row follows. Rows waiting keep serving their old verdict.
function highSignalSql(c = 'c', a = 'a') {
  // Evidence clauses shared with the persisted key flags (sig_ev), so the
  // indexed and unindexed selections apply the identical predicate.
  const clauses = require('./sale-watch-candidate-keys').signalEvidenceClauses(c);
  return `(json_valid(${c}.evidence_json) AND (
    COALESCE(${a}.classification, '') = 'likely-sale'
    OR ${clauses.join('\n    OR ')}
  ))`;
}

function recon() { return require('./sale-watch-reconstruction'); }

function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

/** Creates the stored-assessment tables, indexes and dirty triggers. Writable handle only. */
function ensureAssessmentSchema(db) {
  const changed = INPUT_COLUMNS.map(c => `(${inputKeySql(c, 'old.')}) IS NOT (${inputKeySql(c, 'new.')})`).join(' OR ');
  // One IMMEDIATE transaction: the trigger DROP/CREATE pairs must never commit
  // half-way (a dropped trigger would silently stop dirtying rows).
  const tableDdl = `
    CREATE TABLE IF NOT EXISTS sale_watch_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      domain TEXT PRIMARY KEY,
      version TEXT,
      assessed_at TEXT,
      refresh_at TEXT,
      dirty INTEGER NOT NULL DEFAULT 1,
      eligible INTEGER NOT NULL DEFAULT 0,
      tier TEXT,
      classification TEXT,
      report_date TEXT NOT NULL DEFAULT '',
      evidence_rank INTEGER NOT NULL DEFAULT 7,
      rationale TEXT,
      assessment_json TEXT,
      transfer_json TEXT,
      views TEXT,
      dirty_since TEXT,
      ledger_id INTEGER
    ) WITHOUT ROWID;
  `;
  // dirty_since: when a clean row was last marked dirty (freshness contract:
  // the dirty backlog must drain within DIRTY_BACKLOG_MAX_AGE_MS).
  const ddl = `
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_dirty ON ${TABLE} (domain) WHERE dirty = 1;
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_dirty_since ON ${TABLE} (dirty_since) WHERE dirty = 1;
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_refresh ON ${TABLE} (refresh_at, domain) WHERE refresh_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS ${VIEWS_TABLE} (
      view TEXT NOT NULL,
      report_date TEXT NOT NULL,
      evidence_rank INTEGER NOT NULL,
      dlen INTEGER NOT NULL,
      domain TEXT NOT NULL,
      PRIMARY KEY (view, report_date DESC, evidence_rank, dlen, domain)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${VIEWS_TABLE}_domain ON ${VIEWS_TABLE} (domain, view);
    DROP TRIGGER IF EXISTS ${TABLE}_cand_ai;
    DROP TRIGGER IF EXISTS ${TABLE}_cand_au;
    DROP TRIGGER IF EXISTS ${TABLE}_cand_ad;
    CREATE TRIGGER IF NOT EXISTS ${TABLE}_cand_ai AFTER INSERT ON sale_watch_candidates WHEN ${populationSql('new')} BEGIN
      INSERT INTO ${TABLE}(domain, dirty, dirty_since) SELECT new.domain, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE domain = new.domain);
      UPDATE ${TABLE} SET dirty = 1, dirty_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE domain = new.domain AND dirty = 0;
    END;
    CREATE TRIGGER IF NOT EXISTS ${TABLE}_cand_au AFTER UPDATE OF ${INPUT_COLUMNS.join(', ')} ON sale_watch_candidates
    WHEN ${populationSql('new')} AND (${changed}) BEGIN
      INSERT INTO ${TABLE}(domain, dirty, dirty_since) SELECT new.domain, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE domain = new.domain);
      UPDATE ${TABLE} SET dirty = 1, dirty_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE domain = new.domain AND dirty = 0;
    END;
    -- A separate BEFORE trigger: a database created before the ledger keeps
    -- its existing _cand_ad body (IF NOT EXISTS), and the ledger id must be
    -- read before that trigger deletes the assessment row.
    CREATE TRIGGER IF NOT EXISTS ${TABLE}_cand_bd_ledger BEFORE DELETE ON sale_watch_candidates BEGIN
      DELETE FROM ${ledger.TABLE} WHERE id = (SELECT ledger_id FROM ${TABLE} WHERE domain = old.domain);
    END;
    CREATE TRIGGER IF NOT EXISTS ${TABLE}_cand_ad AFTER DELETE ON sale_watch_candidates BEGIN
      DELETE FROM ${VIEWS_TABLE} WHERE domain = old.domain;
      DELETE FROM ${TABLE} WHERE domain = old.domain;
    END;
  `;
  const run = () => {
    db.exec(tableDdl);
    const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all();
    if (!cols.some(col => col.name === 'dirty_since')) {
      db.exec(`ALTER TABLE ${TABLE} ADD COLUMN dirty_since TEXT`);
      // Existing backlog: start its clock at migration time (age unknown before).
      db.exec(`UPDATE ${TABLE} SET dirty_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE dirty = 1 AND dirty_since IS NULL`);
    }
    // ledger_id: the sale_watch_ledger row this candidate holds (metadata-only ALTER).
    if (!cols.some(col => col.name === 'ledger_id')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ledger_id INTEGER`);
    // The candidate-delete trigger below removes the ledger row, so the ledger tables exist first.
    ledger.ensureLedgerSchema(db);
    db.exec(ddl);
    // stamp: the assessed_at of the write that placed the row in its view
    // (metadata-only ALTER; rows written before it read NULL = "not rewritten
    // since"). The daily snapshot reads it from this narrow table to know
    // which rows changed without touching a stored assessment.
    if (!db.prepare(`PRAGMA table_info(${VIEWS_TABLE})`).all().some(col => col.name === 'stamp')) db.exec(`ALTER TABLE ${VIEWS_TABLE} ADD COLUMN stamp TEXT`);
  };
  if (db.inTransaction) run();
  else db.transaction(run).immediate();
}

function metaValue(db, key) {
  try {
    const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch (_) {
    return null;
  }
}

function setMeta(db, key, value) {
  db.prepare(`INSERT INTO sale_watch_meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

function clearMeta(db, key) {
  db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(key);
}

/** The saved assess-signal position for the current VERSION, or null. Read-only. */
function signalCursor(db) {
  const raw = metaValue(db, META_SIGNAL_CURSOR);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== VERSION || typeof parsed.day !== 'string' || !Number.isFinite(Number(parsed.rid))) return null;
    return { day: parsed.day, rid: Number(parsed.rid), at: parsed.at || null };
  } catch (_) {
    return null;
  }
}

/** The completion marker { version, completeAt, rows }, or null before the first complete pass. */
function storeMarker(db) {
  const raw = metaValue(db, META_READY) ?? metaValue(db, META_READY_LEGACY);
  if (!raw) return null;
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  if (parsed && typeof parsed === 'object' && typeof parsed.version === 'string' && parsed.version) {
    return { version: parsed.version, completeAt: parsed.completeAt || null, rows: Number.isFinite(Number(parsed.rows)) ? Number(parsed.rows) : null };
  }
  const version = typeof parsed === 'string' ? parsed : String(raw);
  return version ? { version, completeAt: null, rows: null } : null;
}

/** The last rebuild progress mark { version, at, examined }, or null. Read-only. */
function rebuildProgress(db) {
  const raw = metaValue(db, META_PROGRESS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.version === 'string' && typeof parsed.at === 'string' ? { version: parsed.version, at: parsed.at, examined: Number(parsed.examined) || 0 } : null;
  } catch (_) {
    return null;
  }
}

/** VERSION of the last complete stored-assessment pass, or null before the first one. */
function storedAssessmentVersion(db) {
  const marker = storeMarker(db);
  return marker ? marker.version : null;
}

/**
 * Writes the completion marker for the current VERSION, only when no row is
 * dirty or on another VERSION. Returns the marker, or null when rows remain.
 */
function recordStoreComplete(db) {
  const left = db.prepare(`SELECT 1 FROM ${TABLE} WHERE dirty = 1 OR version IS NULL OR version <> ? LIMIT 1`).get(VERSION);
  if (left) return null;
  const rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get().n) || 0;
  const marker = { version: VERSION, completeAt: new Date().toISOString(), rows };
  setMeta(db, META_READY, JSON.stringify(marker));
  return marker;
}

/** True once a complete pass has stored assessments (any VERSION). Read-only. */
function storedAssessmentsReady(db) {
  if (!storedAssessmentVersion(db)) return false;
  try {
    db.prepare(`SELECT 1 FROM ${VIEWS_TABLE} LIMIT 1`).get();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Which ledger read path serves and how far the store is:
 * { version (of the completed store, null before the first pass), currentVersion,
 *   complete (marker matches VERSION), serving ('stored' | 'read-time'),
 *   completeAt, assessed (rows on VERSION, not dirty), total (candidates) }.
 * counts: false skips the two COUNTs (page reads). Read-only.
 */
function ledgerStoreStatus(db, { counts = true } = {}) {
  const marker = storeMarker(db);
  const status = {
    version: marker ? marker.version : null,
    currentVersion: VERSION,
    complete: Boolean(marker && marker.version === VERSION),
    serving: storedAssessmentsReady(db) ? 'stored' : 'read-time',
    completeAt: marker ? marker.completeAt : null,
  };
  if (counts) {
    try { status.assessed = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE version = ? AND dirty = 0`).get(VERSION).n) || 0; } catch (_) { status.assessed = 0; }
    try { status.total = Number(db.prepare('SELECT COUNT(*) AS n FROM sale_watch_candidates').get().n) || 0; } catch (_) { status.total = null; }
  }
  return status;
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

/**
 * The ledger entry a candidate row reads as (the exact shape the old
 * readReconstructionEntries produced, minus the live reconstruction block).
 */
function candidateEntry(row, evidence = parseJson(row.evidence_json, {}) || {}) {
  return {
    domain: row.domain,
    tier: row.outcome_tier || evidence.tier || null,
    buyer: evidence.buyer || 'Buyer not yet identified',
    reportDate: evidence.reportDate || row.exit_observed_day || null,
    reportedPriceUsd: null,
    venue: evidence.venue || null,
    precision: evidence.precision || null,
    sellerNameservers: evidence.sellerNameservers || [],
    buyerNameservers: evidence.buyerNameservers || [],
    buyerTitle: evidence.buyerTitle || null,
    buyerUrl: evidence.buyerUrl || `https://${row.domain}/`,
    sourceUrl: evidence.sourceUrl || null,
    rationale: evidence.rationale || '',
    firstObservedAt: row.first_seen_day || null,
    lastObservedAt: evidence.lastObservedAt || row.updated_at || null,
    observationCount: Number.isFinite(Number(row.probe_count)) ? Number(row.probe_count) : null,
    observationStatus: 'reconstruction',
    discovery: evidence.discovery || null,
  };
}

/**
 * How many seller departures one exact destination nameserver set took around
 * a departure day, from the per-day counts the movement import keeps
 * (sale_watch_learned_platform_days, primary key (ns_key, day)):
 * (nsKey, day) -> { dailyCount, weekCount }. dailyCount is the largest count
 * of the day itself or a day either side; weekCount sums a week before to a
 * day after. One primary-key range read. null when the table is not there.
 */
const cohortLookupCache = new WeakMap();
function departureCohortLookup(db) {
  if (cohortLookupCache.has(db)) return cohortLookupCache.get(db);
  let lookup = null;
  try {
    const range = db.prepare('SELECT day, count FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day >= ? AND day <= ?');
    lookup = (nsKey, day) => {
      const d = String(day || '').slice(0, 10);
      if (!nsKey || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
      const near = dayMinus(d, 1);
      let dailyCount = 0;
      let weekCount = 0;
      for (const row of range.all(nsKey, dayMinus(d, 7), dayMinus(d, -1))) {
        const n = Number(row.count) || 0;
        weekCount += n;
        if (row.day >= near && n > dailyCount) dailyCount = n;
      }
      return { dailyCount, weekCount };
    };
  } catch (_) { lookup = null; }
  // A handle opened before the movement tables exist asks again next time.
  if (lookup) cohortLookupCache.set(db, lookup);
  return lookup;
}

// Earliest future instant at which a clock-dependent rule in assessSaleEntry
// could change this entry's result; null when nothing time-dependent remains.
function nextRefreshAt(assessed, now) {
  const nowMs = Date.parse(new Date(now).toISOString());
  const marks = [];
  const dated = Date.parse(assessed.lastObservedAt || assessed.discovery?.rdap?.checkedAt || '');
  if (Number.isFinite(dated)) marks.push(dated + 3 * DAY_MS, dated - DAY_MS);
  const dep = Date.parse(assessed.assessment?.departureDay || assessed.reportDate || '');
  if (Number.isFinite(dep)) for (const days of [3, 4, 14, 15]) marks.push(dep + days * DAY_MS);
  // The off-market rationale states its day count; keep it current daily.
  if (assessed.assessment?.basis === 'off-market') marks.push(nowMs + DAY_MS);
  const future = marks.map(m => m + 1000).filter(m => m > nowMs);
  return future.length ? new Date(Math.min(...future)).toISOString() : null;
}

/**
 * Assesses one candidate row (selected with the eligible / strong / alpha_pre
 * SQL predicates) exactly as the read-time path did: the row's ledger entry,
 * normalized by server/sale-watch.js normalizeEntry, through assessSaleEntry.
 */
function assessCandidateRow(row, { now = new Date(), cohortLookup = null } = {}) {
  const { normalizeEntry } = require('./sale-watch');
  const normalized = normalizeEntry(candidateEntry(row));
  if (!normalized) return null;
  const assessed = evidenceModule.assessSaleEntry(normalized, { now: new Date(now), departureCohortLookup: cohortLookup });
  const eligible = Number(row.eligible) === 1;
  // The SQL strong gate only knows a built site or a registrar transfer. A
  // name that left marketplace DNS and stayed off the market (basis
  // 'off-market') is a likely sale the adjudicator reached with neither: a
  // same-registrar marketplace handover leaves no transfer record. That
  // verdict is its own strong evidence, so it is never hidden from the
  // strong views. The same holds for a listed name that left for nameservers
  // its seller does not run (basis 'left-marketplace').
  const strong = Number(row.strong) === 1
    || (assessed.classification === 'likely-sale' && ['off-market', 'left-marketplace'].includes(assessed.assessment?.basis));
  const views = eligible ? SALE_VIEWS.filter(view => matchesSaleView(assessed, view)
    && (!STRONG_VIEWS.has(view) || strong)
    && (view !== 'alpha' || Number(row.alpha_pre) === 1)) : [];
  return {
    domain: row.domain,
    eligible: eligible ? 1 : 0,
    tier: assessed.tier,
    classification: assessed.classification || null,
    reportDate: String(assessed.reportDate || '').slice(0, 10),
    rank: evidenceRank(assessed),
    rationale: assessed.rationale || '',
    assessmentJson: JSON.stringify(assessed.assessment || null),
    transferJson: assessed.discovery && assessed.discovery.transferEvidence ? JSON.stringify(assessed.discovery.transferEvidence) : null,
    views,
    // Ledger verdict group: every seller-origin row, with no eligibility or
    // strength gate (null when the name never left a seller nameserver).
    ledger: evidenceModule.ledgerVerdict(assessed),
    // The destination the ledger row shows (provider, else the nameserver domain).
    dest: require('./nameserver-classes').destinationLabel(assessed.discovery?.movement?.currentNameservers?.length ? assessed.discovery.movement.currentNameservers : assessed.buyerNameservers) || null,
    refreshAt: nextRefreshAt(assessed, now),
    // Page order keys: the departure tape's display order (raw evidence
    // reportDate / classification rank), so stored pages and cursors match
    // the read-time ordering exactly.
    orderDate: String(row.order_date || ''),
    orderRank: Number.isFinite(Number(row.order_rank)) ? Number(row.order_rank) : 7,
  };
}

function candidateSelectSql() {
  const { ELIGIBLE_SIGNAL_SQL, STRONG_EVIDENCE_SQL, ALPHA_PREFILTER_SQL, DEPARTURE_DATE_SQL, EVIDENCE_RANK_SQL } = recon();
  const eligible = `COALESCE((evidence_json IS NOT NULL
    AND (probe_count > 0 OR state IN ('detected','transferring') OR last_stream IN ('historical-departure','zone-seller-departure'))
    AND state IN ${LIVE_STATES_SQL} AND ${ELIGIBLE_SIGNAL_SQL}), 0)`;
  return `SELECT domain, ${INPUT_COLUMNS.join(', ')}, ${INPUT_KEYS_SQL},
      ${eligible} AS eligible,
      COALESCE((${STRONG_EVIDENCE_SQL}), 0) AS strong,
      COALESCE((${ALPHA_PREFILTER_SQL}), 0) AS alpha_pre,
      ${DEPARTURE_DATE_SQL} AS order_date,
      ${EVIDENCE_RANK_SQL} AS order_rank
    FROM sale_watch_candidates WHERE domain IN (SELECT value FROM json_each(?))`;
}

const statementCache = new WeakMap();
function statementsFor(db) {
  let s = statementCache.get(db);
  if (!s) {
    // Every writer stamps its view rows (see ensureAssessmentSchema). A handle
    // whose schema predates the column gains it here, so no writer can leave a
    // rewritten row unstamped; if the column cannot be added the write still
    // goes through without it.
    let stamped = viewsHaveStamp(db);
    if (!stamped) { try { db.exec(`ALTER TABLE ${VIEWS_TABLE} ADD COLUMN stamp TEXT`); stamped = true; } catch (_) { stamped = viewsHaveStamp(db); } }
    const addViewStamped = stamped;
    s = {
      addViewStamped,
      selectRows: db.prepare(candidateSelectSql()),
      fingerprint: db.prepare(`SELECT ${INPUT_KEYS_SQL} FROM sale_watch_candidates WHERE domain = ?`),
      upsert: db.prepare(`INSERT INTO ${TABLE} (domain, version, assessed_at, refresh_at, dirty, eligible, tier, classification, report_date, evidence_rank, rationale, assessment_json, transfer_json, views, ledger_id)
        VALUES (@domain, @version, @assessedAt, @refreshAt, 0, @eligible, @tier, @classification, @reportDate, @rank, @rationale, @assessmentJson, @transferJson, @views, @ledgerId)
        ON CONFLICT(domain) DO UPDATE SET version = excluded.version, assessed_at = excluded.assessed_at, refresh_at = excluded.refresh_at,
          dirty = 0, eligible = excluded.eligible, tier = excluded.tier, classification = excluded.classification,
          report_date = excluded.report_date, evidence_rank = excluded.evidence_rank, rationale = excluded.rationale,
          assessment_json = excluded.assessment_json, transfer_json = excluded.transfer_json, views = excluded.views, ledger_id = excluded.ledger_id`),
      ledgerId: db.prepare(`SELECT ledger_id AS id FROM ${TABLE} WHERE domain = ?`),
      clearLedgerMany: db.prepare(`DELETE FROM ${ledger.TABLE} WHERE id IN (SELECT ledger_id FROM ${TABLE} WHERE domain IN (SELECT value FROM json_each(?)) AND ledger_id IS NOT NULL)`),
      clearViews: db.prepare(`DELETE FROM ${VIEWS_TABLE} WHERE domain = ?`),
      addView: db.prepare(stamped
        ? `INSERT OR REPLACE INTO ${VIEWS_TABLE} (view, report_date, evidence_rank, dlen, domain, stamp) VALUES (?, ?, ?, ?, ?, ?)`
        : `INSERT OR REPLACE INTO ${VIEWS_TABLE} (view, report_date, evidence_rank, dlen, domain) VALUES (?, ?, ?, ?, ?)`),
      drop: db.prepare(`DELETE FROM ${TABLE} WHERE domain = ?`),
      noEvidenceDomains: db.prepare(`SELECT c.domain AS domain FROM sale_watch_candidates c
        WHERE c.domain IN (SELECT value FROM json_each(@keys)) AND ${populationSql('c')} AND ${noEvidenceSql('c')}`),
      clearViewsMany: db.prepare(`DELETE FROM ${VIEWS_TABLE} WHERE domain IN (SELECT value FROM json_each(?))`),
      bulkUpsert: db.prepare(noEvidenceUpsertSql()),
    };
    statementCache.set(db, s);
  }
  return s;
}

function sameInputs(a, b) {
  return INPUT_COLUMNS.every((_, i) => (a[`input_k${i}`] ?? null) === (b[`input_k${i}`] ?? null));
}

/**
 * Assesses and stores the given domains. Assessment runs OUTSIDE the write
 * transaction; the transaction re-checks each row's inputs and skips any row
 * the main writer changed meanwhile (it stays dirty for the next batch), so a
 * concurrent evidence write is never overwritten by an older assessment.
 * Returns { written, skipped, failed, dropped }.
 */
function assessDomains(db, domains, { now = new Date(), onBatch = null } = {}) {
  const s = statementsFor(db);
  const rows = domains.length ? s.selectRows.all(JSON.stringify(domains)) : [];
  const found = new Set(rows.map(r => r.domain));
  const results = [];
  let failed = 0;
  const cohortLookup = departureCohortLookup(db);
  for (const row of rows) {
    let record = null;
    try { record = assessCandidateRow(row, { now, cohortLookup }); } catch (_) { record = null; }
    if (!record) {
      failed += 1;
      record = { domain: row.domain, eligible: 0, tier: null, classification: null, reportDate: '', rank: 7, rationale: 'assessment failed', assessmentJson: null, transferJson: null, views: [], ledger: undefined, refreshAt: null, orderDate: String(row.order_date || ''), orderRank: 7 };
    }
    results.push({ row, record });
  }
  const assessedAt = new Date(now).toISOString();
  let written = 0, skipped = 0, dropped = 0, requeuedReads = 0;
  const requeueFrom = dayMinus(assessedAt.slice(0, 10), 14);
  db.transaction(() => {
    for (const domain of domains) {
      if (!found.has(domain)) { ledger.deleteLedgerRow(db, s.ledgerId.get(domain)?.id); s.clearViews.run(domain); dropped += s.drop.run(domain).changes; }
    }
    for (const { row, record } of results) {
      const current = s.fingerprint.get(row.domain);
      if (!current || !sameInputs(current, row)) { skipped += 1; continue; }
      // The name's ledger row follows its verdict: written, moved to its new
      // (day, verdict), or removed when it no longer reads as a seller
      // departure. A failed assessment (ledger undefined) keeps the row it had.
      const previousLedgerId = s.ledgerId.get(row.domain)?.id ?? null;
      const ledgerId = record.ledger === undefined ? previousLedgerId : (record.ledger
        ? ledger.writeLedgerRow(db, { domain: record.domain, day: record.reportDate || record.orderDate, verdict: record.ledger, classification: record.classification, dest: record.dest || null, previousId: previousLedgerId, now })
        // No verdict group: its own row goes; a row the import wrote for the day is settled, not left waiting.
        : (ledger.deleteLedgerRow(db, previousLedgerId), ledger.settleWaitingRow(db, { domain: record.domain, day: record.reportDate || record.orderDate })));
      // A seller departure of the last two weeks whose stored registry read is a
      // failure: put it back in the registry sweep's unread queue now, while
      // the row is in hand (the verdict above stands until the record is read).
      if (record.ledger && record.reportDate && record.reportDate >= requeueFrom && /"rdap":\{[^{}]*"error":"/.test(String(row.evidence_json || '')) && !String(row.evidence_json).includes('"rdapRequeuedAt"')) {
        try {
          const failure = JSON.parse(row.evidence_json).discovery?.rdap?.error;
          if (failure && require('./sale-watch-rdap-sweep').requeueFailedRead(db, row.domain, failure, assessedAt)) requeuedReads += 1;
        } catch (_) { /* the walking repair still reaches it */ }
      }
      s.upsert.run({
        ledgerId,
        domain: record.domain, version: VERSION, assessedAt, refreshAt: record.refreshAt, eligible: record.eligible,
        tier: record.tier, classification: record.classification, reportDate: record.reportDate, rank: record.rank,
        rationale: record.rationale, assessmentJson: record.assessmentJson, transferJson: record.transferJson, views: record.views.join(','),
      });
      s.clearViews.run(record.domain);
      for (const view of record.views) {
        if (s.addViewStamped) s.addView.run(view, record.orderDate, record.orderRank, record.domain.length, record.domain, assessedAt);
        else s.addView.run(view, record.orderDate, record.orderRank, record.domain.length, record.domain);
      }
      written += 1;
    }
    if (onBatch) onBatch(db);
  }).immediate();
  return { written, skipped, failed, dropped };
}

// ── Bulk path for evidence-free rows ─────────────────────────────────────
// With no evidence_json the adjudicator's result depends only on staleness
// (lastObservedAt = updated_at) and the departure day: tier / classification
// / rank are constant, the rationale is one of two strings and refresh_at is
// nextRefreshAt's boundaries. The adjudicator runs once per batch on two
// template entries; SQL stamps the per-row fields.
const NO_EVIDENCE_STALE_SQL = `(julianday(c.updated_at) IS NULL OR julianday(@now) - julianday(c.updated_at) > 3 OR julianday(c.updated_at) > julianday(@now) + 1)`;
function isoShiftSql(column, shift) {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '${shift}', '+1 seconds')`;
}
function noEvidenceRefreshSql() {
  const marks = [isoShiftSql('c.updated_at', '+3 days'), isoShiftSql('c.updated_at', '-1 days'),
    ...[3, 4, 14, 15].map(d => isoShiftSql('c.exit_observed_day', `+${d} days`))];
  return `NULLIF(min(${marks.map(m => `COALESCE(CASE WHEN ${m} > @now THEN ${m} END, '9')`).join(', ')}), '9')`;
}
function noEvidenceUpsertSql() {
  return `INSERT INTO ${TABLE} (domain, version, assessed_at, refresh_at, dirty, eligible, tier, classification, report_date, evidence_rank, rationale, assessment_json, transfer_json, views, ledger_id)
    SELECT c.domain, @version, @now, ${noEvidenceRefreshSql()}, 0, 0, @tier, @classification, COALESCE(substr(c.exit_observed_day, 1, 10), ''), @rank,
      CASE WHEN ${NO_EVIDENCE_STALE_SQL} THEN @staleReason ELSE @freshReason END,
      json_set(CASE WHEN ${NO_EVIDENCE_STALE_SQL} THEN @staleTemplate ELSE @freshTemplate END,
        '$.departureDay', NULLIF(c.exit_observed_day, ''),
        '$.daysSinceDeparture', COALESCE(CAST(julianday(@now) - julianday(c.exit_observed_day) AS INTEGER), 0),
        '$.nameQuality', NULL,
        '$.assessedBy', 'bulk-no-evidence'),
      NULL, '', NULL
    FROM sale_watch_candidates c
    WHERE c.domain IN (SELECT value FROM json_each(@keys)) AND ${populationSql('c')} AND ${noEvidenceSql('c')}
    ON CONFLICT(domain) DO UPDATE SET version = excluded.version, assessed_at = excluded.assessed_at, refresh_at = excluded.refresh_at,
      dirty = 0, eligible = excluded.eligible, tier = excluded.tier, classification = excluded.classification,
      report_date = excluded.report_date, evidence_rank = excluded.evidence_rank, rationale = excluded.rationale,
      assessment_json = excluded.assessment_json, transfer_json = excluded.transfer_json, views = excluded.views, ledger_id = NULL`;
}

// The adjudicator's result for an evidence-free row, fresh and stale; null
// (bulk path off, rows go through the adjudicator) if it ever depends on more.
function noEvidenceTemplates(now) {
  const { normalizeEntry } = require('./sale-watch');
  const nowDate = new Date(now);
  const day = nowDate.toISOString().slice(0, 10);
  const make = observed => evidenceModule.assessSaleEntry(
    normalizeEntry(candidateEntry({ domain: 'example.com', exit_observed_day: day, updated_at: observed, probe_count: 0 }, {})), { now: nowDate });
  const fresh = make(nowDate.toISOString());
  const stale = make(null);
  if (fresh.tier !== stale.tier || fresh.classification !== stale.classification || evidenceRank(fresh) !== evidenceRank(stale)
    || fresh.discovery || stale.discovery || !fresh.assessment || !stale.assessment) return null;
  return {
    tier: fresh.tier, classification: fresh.classification || null, rank: evidenceRank(fresh),
    freshReason: fresh.rationale || '', staleReason: stale.rationale || '',
    freshTemplate: JSON.stringify(fresh.assessment), staleTemplate: JSON.stringify(stale.assessment),
  };
}

/**
 * Writes the stored assessment of every evidence-free domain in `domains` in
 * one immediate transaction. Returns { written: [domains], rest: [domains
 * that gained evidence, vanished, or need the adjudicator] }.
 */
function writeNoEvidence(db, domains, { now = new Date(), onBatch = null } = {}) {
  if (!domains.length) return { written: [], rest: [] };
  const t = noEvidenceTemplates(now);
  if (!t) return { written: [], rest: domains.slice() };
  const s = statementsFor(db);
  let written = [];
  db.transaction(() => {
    written = s.noEvidenceDomains.all({ keys: JSON.stringify(domains) }).map(r => r.domain);
    if (!written.length) return;
    const keys = JSON.stringify(written);
    s.clearViewsMany.run(keys);
    // No evidence means no known seller nameservers: not a ledger row.
    s.clearLedgerMany.run(keys);
    s.bulkUpsert.run({
      keys, version: VERSION, now: new Date(now).toISOString(), tier: t.tier, classification: t.classification, rank: t.rank,
      freshReason: t.freshReason, staleReason: t.staleReason, freshTemplate: t.freshTemplate, staleTemplate: t.staleTemplate,
    });
    if (onBatch) onBatch(db);
  }).immediate();
  const done = new Set(written);
  return { written, rest: domains.filter(d => !done.has(d)) };
}

// One queue batch: evidence-free keys (noev = 1) through bulk SQL, the rest
// through the adjudicator. Returns { written, bulk, skipped, failed, dropped }.
function writeBatch(db, keys, { now = new Date(), onBatch = null } = {}) {
  const out = { written: 0, bulk: 0, skipped: 0, failed: 0, dropped: 0 };
  const noev = [];
  const rest = [];
  for (const k of keys) (Number(k.noev) === 1 ? noev : rest).push(k.domain);
  if (noev.length) {
    const r = writeNoEvidence(db, noev, { now, onBatch });
    out.written += r.written.length;
    out.bulk += r.written.length;
    // Append without spreading: batch size is caller-controlled.
    for (const domain of r.rest) rest.push(domain);
  }
  if (rest.length) {
    const r = assessDomains(db, rest, { now, onBatch });
    out.written += r.written;
    out.skipped += r.skipped;
    out.failed += r.failed;
    out.dropped += r.dropped;
  }
  return out;
}

function isBusyError(error) {
  return /^SQLITE_(BUSY|LOCKED)/.test(String((error && error.code) || ''));
}

// Production 0-examined root cause: the batch transaction used to be DEFERRED
// (read inputs, then upsert). In WAL a deferred read->write upgrade fails at
// once with SQLITE_BUSY_SNAPSHOT whenever the main writer committed in
// between (busy_timeout does not apply), the error escaped the drain, and
// runBulkPass logged the stage as a 0-row 'assess-window done'. Batches now
// take the write lock up front (IMMEDIATE, which honours busy_timeout) and a
// still-busy batch is retried here with backoff.
async function retryBusy(fn, totals = null) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (!isBusyError(error) || attempt >= BUSY_RETRIES) throw error;
      if (totals) totals.busyRetries = (totals.busyRetries || 0) + 1;
      await new Promise(resolve => setTimeout(resolve, BUSY_BACKOFF_MS * (attempt + 1)));
    }
  }
}

function writeBatchWithRetry(db, keys, { now, onBatch, totals = null } = {}) {
  return retryBusy(() => writeBatch(db, keys, { now, onBatch }), totals);
}

// A keyset queue over stored rows, flagged noev from the candidate row.
function storedQueueSelect(db, where, order, columns = '') {
  return db.prepare(`SELECT a.domain AS domain${columns},
      CASE WHEN c.domain IS NOT NULL AND ${noEvidenceSql('c')} THEN 1 ELSE 0 END AS noev
    FROM ${TABLE} a LEFT JOIN sale_watch_candidates c ON c.domain = a.domain
    WHERE ${where} ORDER BY ${order} LIMIT @take`);
}

// The dirty rows that carry a dirty_since, longest waiting first, from the
// partial dirty_since index (binds @since, @domain, @take). 2026-12-02: the
// only dirty walks were in domain order from the start of the alphabet and
// came after the window walks, which take hours while a VERSION rebuild is
// under way; a pass that ended early (a deploy, a busy database) never
// reached the later names, so rows dirtied on 11-28 were still waiting four
// days later while the count grew to 245,000.
function oldestDirtySelect(db) {
  return db.prepare(`SELECT a.domain AS domain, a.dirty_since AS since,
      CASE WHEN c.domain IS NOT NULL AND ${noEvidenceSql('c')} THEN 1 ELSE 0 END AS noev
    FROM ${TABLE} a INDEXED BY idx_${TABLE}_dirty_since LEFT JOIN sale_watch_candidates c ON c.domain = a.domain
    WHERE a.dirty = 1 AND a.dirty_since IS NOT NULL AND (a.dirty_since, a.domain) > (@since, @domain) AND a.dirty_since <= @upTo
    ORDER BY a.dirty_since, a.domain LIMIT @take`);
}
// `upTo` bounds the walk to rows that were already waiting at that time (the
// triggers stamp dirty_since from the real clock, in toISOString's format): a
// row written and dirtied again during the walk comes back with a later
// dirty_since, and without the bound a walk in this order would follow the
// writers for as long as they kept writing.
const oldestDirtyQueue = (db, upTo = new Date().toISOString()) => ({
  initial: { since: '', domain: '', upTo }, cursorOf: k => ({ since: k.since, domain: k.domain, upTo }), select: oldestDirtySelect(db),
});

// Walks one keyset-ordered queue in `batch`-row transactions, yielding between them.
async function drainQueue(db, { select, cursorOf, initial, now, batch, limit, onBatch, onProgress, onCursor = null, phase, totals, log = null, onSlice = null, sliceRows = DEFAULT_SLICE_ROWS, until = null, onTick = null, silentWhenEmpty = false }) {
  let cursor = initial;
  let exhausted = false;
  const phaseStarted = Date.now();
  const before = { examined: totals.examined, written: totals.written, bulk: totals.bulk || 0, skipped: totals.skipped, failed: totals.failed, dropped: totals.dropped };
  while (totals.examined < limit) {
    const take = Math.min(batch, limit - totals.examined);
    const keys = select.all({ ...cursor, take });
    if (keys.length) {
      const result = await writeBatchWithRetry(db, keys, { now, onBatch, totals });
      totals.examined += keys.length;
      totals.written += result.written;
      totals.bulk = (totals.bulk || 0) + result.bulk;
      totals.skipped += result.skipped;
      totals.failed += result.failed;
      totals.dropped += result.dropped;
      totals.pages += 1;
      cursor = cursorOf(keys[keys.length - 1]);
      try { await retryBusy(() => setMeta(db, META_PROGRESS, JSON.stringify({ version: VERSION, at: new Date().toISOString(), examined: totals.examined })), totals); } catch (_) { /* progress mark is advisory */ }
      // Persisted position (assess-signal): a restart resumes after this batch.
      if (onCursor) {
        try { await retryBusy(() => onCursor(cursor), totals); } catch (_) { /* resume point is advisory */ }
      }
      if (onProgress && totals.pages % 100 === 0) {
        try { onProgress({ phase, indexed: totals.written, examined: totals.examined, ms: Date.now() - totals.started }); } catch (_) { /* never fails the pass */ }
      }
    }
    await require('./sale-watch-yield').yieldBetweenTransactions();
    // Slice boundary: the caller's between-slice work runs here, with this
    // walk's position kept in memory (no queue is ever re-read from its start).
    if (onSlice && totals.examined - (totals.sliceMark || 0) >= sliceRows) {
      try { await onSlice(); } catch (_) { /* between-slice work never ends the drain */ }
      totals.sliceMark = totals.examined;
    }
    // A spanned select (spannedWindowSelect) reads one bounded stretch of the
    // window per statement: a short page ends that stretch, not the queue.
    if (keys.length < take && select.exhausted !== false) { exhausted = true; break; }
    // A time-boxed queue stops here and is resumed from its saved position.
    if (until && until()) break;
    // The seller-departure queues, every PRIORITY_INTERVAL_MS of a longer drain.
    if (onTick) { try { await onTick(); } catch (_) { /* priority work never ends the drain */ } }
  }
  const ms = Date.now() - phaseStarted;
  const examined = totals.examined - before.examined;
  const stat = {
    phase, examined, written: totals.written - before.written, bulk: (totals.bulk || 0) - before.bulk, skipped: totals.skipped - before.skipped,
    failed: totals.failed - before.failed, dropped: totals.dropped - before.dropped, exhausted, ms, rowsPerSec: ms > 0 ? Math.round(examined * 1000 / ms) : examined,
  };
  // A priority queue that found nothing leaves no phase record (it runs every few minutes).
  const record = !(silentWhenEmpty && examined === 0);
  if (record && totals.phases) totals.phases.push(stat);
  if (record && log) {
    try {
      log.log(`[SaleWatchAssessments] ${phase}: ${stat.examined} examined, ${stat.written} written (${stat.bulk} bulk), ${stat.skipped} skipped, ${stat.dropped} dropped, ${stat.failed} failed, ${exhausted ? 'drained' : 'limit reached'}, ${ms}ms, ${stat.rowsPerSec} rows/s`);
    } catch (_) { /* logging never fails the pass */ }
  }
  if (onProgress && examined > 0) {
    try { onProgress({ phase, indexed: stat.written, examined, ms, rowsPerSec: stat.rowsPerSec, done: true }); } catch (_) { /* never fails the pass */ }
  }
  return exhausted;
}

// Rows of the window one statement may walk (WINDOW_SPAN_ROWS index entries).
// 2026-12-02 production: with nearly every window row already current, one
// window statement walked all 2.4 million rows to find its next page:
// `bulk-window: 0 examined ... 2878657ms`. For those 48 minutes the worker
// could not run the seller-departure queues (the tick fires between
// statements) and its read snapshot kept the WAL from being checkpointed while
// the wave wrote (pid 1 held read mark 13,633 of 440,836 frames; the -wal file
// stood at 1.7 GB, and at 20.9 GB the day before).
// Production, cold cache, newest day: one 20,000-row stretch that found
// nothing took 71 s (3.5 ms a row, the evidence is read to test it); 5,000
// rows keep a statement under about 20 s.
const WINDOW_SPAN_ROWS = 5000;

/**
 * A window walk cut into stretches of `span` rows. `statement` is the window
 * select with two more binds (@loDay, @loRid: the stretch's lower end,
 * inclusive); the stretch ends come from the candidate keys' window index
 * (index-only, no candidate row is read to find them). Each .all() runs one
 * statement over at most one stretch, so no statement, and no read snapshot,
 * outlives a stretch however few rows need work. `exhausted` is false until
 * the last stretch has returned a short page. Without the candidate keys
 * (first boot) the walk is one stretch, as before.
 */
function spannedWindowSelect(db, statement, { from, span = WINDOW_SPAN_ROWS } = {}) {
  const keys = require('./sale-watch-candidate-keys');
  let ready = false;
  try { ready = keys.candidateKeysReady(db); } catch (_) { ready = false; }
  const bottom = { day: from, rid: -1 };
  const boundary = ready ? db.prepare(`SELECT k.exit_observed_day AS day, k.rid AS rid
    FROM ${keys.TABLE} k INDEXED BY idx_${keys.TABLE}_window
    WHERE k.exit_observed_day >= @from AND (k.exit_observed_day, k.rid) < (@day, @rid)
    ORDER BY k.exit_observed_day DESC, k.rid DESC LIMIT 1 OFFSET @skip`) : null;
  const size = Math.max(1, Math.floor(Number(span)) || WINDOW_SPAN_ROWS);
  let lo = null; // lower end of the current stretch
  let final = false;
  let stretchDone = true;
  const select = {
    exhausted: false,
    spans: 0,
    all(params) {
      let hi = { day: params.day, rid: params.rid };
      if (stretchDone) {
        // The next stretch starts where the last one ended (or at the walk's start).
        if (lo) hi = lo;
        const next = boundary ? boundary.get({ from, day: hi.day, rid: hi.rid, skip: size - 1 }) : null;
        final = !next;
        lo = next ? { day: next.day, rid: next.rid } : bottom;
        select.spans += 1;
        select.hi = hi;
      } else if (select.hi && (params.day > select.hi.day || (params.day === select.hi.day && params.rid > select.hi.rid))) {
        // The caller's position is still above this stretch (nothing was returned from the ones before).
        hi = select.hi;
      }
      const rows = statement.all({ ...params, day: hi.day, rid: hi.rid, loDay: lo.day, loRid: lo.rid });
      stretchDone = rows.length < params.take;
      select.exhausted = stretchDone && final;
      return rows;
    },
  };
  return select;
}

/** The window marker { version, windowDays, from, completeAt }, or null. Read-only. */
function windowMarker(db) {
  const raw = metaValue(db, META_WINDOW);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.version === 'string' && typeof parsed.from === 'string' ? parsed : null;
  } catch (_) {
    return null;
  }
}

/**
 * Window coverage for the switchover: { from, total, dirty, stale, ready }.
 * total: candidates departing on/after `from`; dirty: window rows marked dirty
 * or not yet seeded (they serve their previous stored assessment, if any);
 * stale: clean rows still on an older VERSION. ready when stale = 0 and
 * dirty <= 0.5% of total. Only the window counts: rows outside it, search
 * documents and probe priority play no part. Read-only.
 */
function windowCoverage(db, { now = new Date(), windowDays = DEFAULT_WINDOW_DAYS, maxDirtyRatio = WINDOW_DIRTY_MAX_RATIO } = {}) {
  const wDays = Math.max(1, Math.floor(Number(windowDays)) || DEFAULT_WINDOW_DAYS);
  const from = dayMinus(new Date(now || Date.now()).toISOString().slice(0, 10), wDays);
  // Same population fragments as the window drain: dirty + stale is exactly
  // the drain's queue (windowSql AND needsAssessmentSql).
  const row = db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN ${needsAssessmentSql('a')} AND (a.domain IS NULL OR a.dirty = 1) THEN 1 ELSE 0 END), 0) AS dirty,
      COALESCE(SUM(CASE WHEN ${needsAssessmentSql('a')} AND a.domain IS NOT NULL AND a.dirty = 0 THEN 1 ELSE 0 END), 0) AS stale
    FROM sale_watch_candidates c LEFT JOIN ${TABLE} a ON a.domain = c.domain
    WHERE ${windowSql('c')}`).get({ from, version: VERSION });
  const total = Number(row.total) || 0;
  const dirty = Number(row.dirty) || 0;
  const stale = Number(row.stale) || 0;
  const ratio = Number.isFinite(Number(maxDirtyRatio)) && Number(maxDirtyRatio) >= 0 ? Number(maxDirtyRatio) : WINDOW_DIRTY_MAX_RATIO;
  return { from, windowDays: wDays, total, dirty, stale, maxDirty: Math.floor(total * ratio), ready: stale === 0 && dirty <= Math.floor(total * ratio) };
}

/** Writes the window marker when windowCoverage is ready; returns { coverage, marker | null }. Writable handle only. */
function recordWindowMarker(db, { now = new Date(), windowDays = DEFAULT_WINDOW_DAYS, maxDirtyRatio = WINDOW_DIRTY_MAX_RATIO } = {}) {
  const coverage = windowCoverage(db, { now, windowDays, maxDirtyRatio });
  if (!coverage.ready) return { coverage, marker: null };
  const marker = { version: VERSION, windowDays: coverage.windowDays, from: coverage.from, completeAt: new Date().toISOString(), total: coverage.total, dirty: coverage.dirty };
  setMeta(db, META_WINDOW, JSON.stringify(marker));
  return { coverage, marker };
}

/**
 * True when a ledger read limited to `days` can be served from the stored
 * assessment: the full store is ready, or the window marker (current VERSION)
 * covers every departure since today - days. Read-only.
 */
function storedWindowReady(db, { days = null, now = new Date() } = {}) {
  const dayCount = Math.floor(Number(days));
  if (!Number.isFinite(dayCount) || dayCount < 1) return false;
  const marker = windowMarker(db);
  if (!marker || marker.version !== VERSION) return false;
  const today = new Date(now || Date.now()).toISOString().slice(0, 10);
  if (dayMinus(today, dayCount) < marker.from) return false;
  try {
    db.prepare(`SELECT 1 FROM ${VIEWS_TABLE} LIMIT 1`).get();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * True when the window needs no candidates walk: every candidate has a stored
 * row (the store is seeded and the triggers add a dirty row for each new
 * candidate) and the window marker on VERSION covers `from`, so every window
 * row was clean on VERSION when the marker was written. Since then a row can
 * only need work by being marked dirty (a new candidate, changed inputs, or a
 * departure day moved into the window), which the partial dirty index lists.
 * 2026-11-12: walking the 30-day window four times per pass to find those
 * rows took 2.6 h a pass in production, so dirty rows aged past the freshness
 * bound and the long reads pinned the WAL. A VERSION bump (marker on another
 * version) or a wider window falls back to the full walk. Read-only.
 */
function windowSteady(db, from) {
  if (metaValue(db, META_SEEDED) !== '1') return false;
  const marker = windowMarker(db);
  if (marker && marker.version === VERSION && marker.from <= from) return true;
  // The same holds once the window walk has drained on VERSION, whatever the
  // dirty share was at that moment: the walk wrote every row that needed it,
  // and a row it could not write, or one that changed or arrived since, is
  // dirty. The marker above also needs the dirty share under 0.5%, which a
  // walk of hours never met while the wave kept writing (2026-12-02: three
  // days on v22, every sampled window row already on v22, 3.3% dirty, and
  // each pass still spent 44 minutes per phase walking the window to find
  // nothing), so the lane never reached this state by the marker alone.
  const walked = windowWalked(db);
  return Boolean(walked && walked.version === VERSION && walked.from <= from);
}

/** The window walk mark { version, from, at }, or null. Read-only. */
function windowWalked(db) {
  const raw = metaValue(db, META_WINDOW_WALKED);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.version === 'string' && typeof parsed.from === 'string' ? parsed : null;
  } catch (_) {
    return null;
  }
}

// One page of the steady-state window list (binds @from and the dirty-index range @after < domain <= @upTo), unordered: the caller sorts.
function steadyWindowListSql() {
  return `SELECT a.domain AS domain, c.exit_observed_day AS day, c.rowid AS rid,
      CASE WHEN ${noEvidenceSql('c')} THEN 1 ELSE 0 END AS noev
    FROM ${TABLE} a INDEXED BY idx_${TABLE}_dirty CROSS JOIN sale_watch_candidates c ON c.domain = a.domain
    WHERE a.dirty = 1 AND a.domain > @after AND a.domain <= @upTo AND ${windowSql('c')}`;
}
// Dirty rows one steady-list statement reads (each is a candidate looked up by
// primary key, about 10 ms on a cold cache: 2,000 keep a statement near 20 s).
const STEADY_LIST_PAGE = 2000;

/**
 * The steady-state window list, read in pages of the dirty index so no
 * statement (and no read snapshot) spans the whole backlog: up to `cap` rows
 * { domain, day, rid, noev }, unordered. `complete` is false when the cap cut it.
 */
async function steadyWindowList(db, { from, cap = STEADY_WINDOW_LIST, page = STEADY_LIST_PAGE } = {}) {
  const ends = db.prepare(`SELECT domain FROM ${TABLE} INDEXED BY idx_${TABLE}_dirty WHERE dirty = 1 AND domain > @after ORDER BY domain LIMIT 1 OFFSET @skip`);
  const last = db.prepare(`SELECT MAX(domain) AS domain FROM ${TABLE} INDEXED BY idx_${TABLE}_dirty WHERE dirty = 1 AND domain > @after`);
  const read = db.prepare(steadyWindowListSql());
  const size = Math.max(1, Math.floor(Number(page)) || STEADY_LIST_PAGE);
  const listed = [];
  let after = '';
  for (;;) {
    const end = ends.get({ after, skip: size - 1 }) || last.get({ after });
    if (!end || end.domain == null) return { listed, complete: true };
    for (const row of read.all({ from, after, upTo: end.domain })) listed.push(row);
    after = end.domain;
    if (listed.length >= cap) return { listed, complete: false };
    await require('./sale-watch-yield').yieldBetweenTransactions();
  }
}

/** The sold-rule pass's saved state { rule, day, domain, done, at, examined, startedAt }, or null. Read-only. */
function soldRuleState(db) {
  const raw = metaValue(db, META_SOLD_RULE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && Number.isFinite(Number(parsed.rule)) ? parsed : null;
  } catch (_) {
    return null;
  }
}

// The partial seller index of the candidate keys, newest departure first
// (binds @from, @day, @domain, @take). `extra` narrows it to the queue's rows.
function sellerQueueSelect(db, extra) {
  const keys = require('./sale-watch-candidate-keys');
  return db.prepare(`SELECT k.domain AS domain, k.exit_observed_day AS day, 0 AS noev
    FROM ${keys.TABLE} k INDEXED BY idx_${keys.TABLE}_seller
    WHERE ${keys.keySellerSql('k')} AND k.exit_observed_day >= @from AND (k.exit_observed_day, k.domain) < (@day, @domain) AND ${extra}
    ORDER BY k.exit_observed_day DESC, k.domain DESC LIMIT @take`);
}

/**
 * The two seller-departure queues (see PRIORITY_DAYS above). Returns
 * { ran, departures, soldRule } or { ran: false } when the candidate keys are
 * not there yet. Writable handle only; called by ensureStoredAssessments.
 */
async function runSellerPriority(db, common, { soldRuleMs = SOLD_RULE_RUN_MS, priorityMs = PRIORITY_RUN_MS } = {}) {
  const keys = require('./sale-watch-candidate-keys');
  let ready = false;
  try { ready = keys.candidateKeysReady(db); } catch (_) { ready = false; }
  if (!ready) return { ran: false };
  const today = common.now.toISOString().slice(0, 10);
  const top = { day: '￿', domain: '￿' };
  const out = { ran: true, departures: null, soldRule: null };
  const quiet = { ...common, onSlice: null, onTick: null, silentWhenEmpty: true };
  // 1. Dirty seller departures of the last days, newest first.
  {
    const from = dayMinus(today, PRIORITY_DAYS);
    const stop = Date.now() + priorityMs;
    const before = common.totals.examined;
    // With a small dirty backlog the queue is listed from the dirty rows (each
    // looked up in the narrow keys), not by walking a week of seller keys to
    // ask each whether it is dirty: production 2026-12-02, `assess-departures:
    // 1 examined ... 81106ms`, every two minutes, for one row.
    let select = null;
    try {
      const dirty = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${TABLE} INDEXED BY idx_${TABLE}_dirty WHERE dirty = 1 LIMIT ${DIRTY_DRIVEN_MAX + 1})`).get().n;
      if (dirty <= DIRTY_DRIVEN_MAX) {
        const listed = db.prepare(`SELECT a.domain AS domain, k.exit_observed_day AS day, 0 AS noev
          FROM ${TABLE} a INDEXED BY idx_${TABLE}_dirty CROSS JOIN ${keys.TABLE} k ON k.domain = a.domain
          WHERE a.dirty = 1 AND ${keys.keySellerSql('k')} AND k.exit_observed_day >= @from`).all({ from });
        listed.sort((x, y) => (x.day === y.day ? (x.domain < y.domain ? 1 : -1) : (x.day < y.day ? 1 : -1)));
        let position = 0;
        select = { all: ({ take }) => { const page = listed.slice(position, position + take); position += page.length; return page; } };
      }
    } catch (_) { select = null; }
    await drainQueue(db, {
      ...quiet, phase: 'assess-departures', until: () => Date.now() >= stop,
      initial: { ...top, from }, cursorOf: k => ({ day: k.day, domain: k.domain, from }),
      select: select || sellerQueueSelect(db, `EXISTS (SELECT 1 FROM ${TABLE} a INDEXED BY idx_${TABLE}_dirty WHERE a.dirty = 1 AND a.domain = k.domain)`),
    });
    out.departures = common.totals.examined - before;
  }
  // 2. Once per sale rule: the stored seller departures it can change.
  const rule = Number(evidenceModule.SOLD_RULE) || 0;
  const state = soldRuleState(db);
  if (rule > 0 && !(state && Number(state.rule) === rule && state.done)) {
    const resume = state && Number(state.rule) === rule && typeof state.day === 'string' && typeof state.domain === 'string';
    const from = resume && typeof state.from === 'string' ? state.from : dayMinus(today, SOLD_RULE_DAYS);
    const startedAt = resume && state.startedAt ? state.startedAt : new Date().toISOString();
    let examined = resume ? Number(state.examined) || 0 : 0;
    const stop = Date.now() + soldRuleMs;
    const before = common.totals.examined;
    let last = before;
    const save = (cursor, done) => setMeta(db, META_SOLD_RULE, JSON.stringify({ rule, from, day: cursor.day, domain: cursor.domain, done, startedAt, at: new Date().toISOString(), examined }));
    const drained = await drainQueue(db, {
      // Small reads: each stored row is looked up by primary key in a cold table
      // (production: 27 s for 200 matches), and a long read holds the worker.
      ...quiet, batch: Math.min(quiet.batch, SOLD_RULE_BATCH), phase: 'assess-sold-rule', until: () => Date.now() >= stop,
      initial: resume ? { day: state.day, domain: state.domain, from } : { ...top, from },
      cursorOf: k => ({ day: k.day, domain: k.domain, from }),
      onCursor: cursor => { examined += common.totals.examined - last; last = common.totals.examined; save(cursor, false); },
      select: sellerQueueSelect(db, `EXISTS (SELECT 1 FROM ${TABLE} a WHERE a.domain = k.domain AND a.classification IN (${CAN_CHANGE.map(c => `'${c}'`).join(', ')}))`),
    });
    if (drained) {
      const end = soldRuleState(db);
      await retryBusy(() => save({ day: end && Number(end.rule) === rule ? end.day : '', domain: end && Number(end.rule) === rule ? end.domain : '' }, true), common.totals);
    }
    out.soldRule = { examined: common.totals.examined - before, done: drained };
  }
  // 3. Once per sale rule: stored departures from Spaceship's for-sale nameservers.
  try { out.spaceship = await runSpaceshipPass(db, common); } catch (error) { out.spaceship = { ran: false, error: String(error && error.message || error) }; }
  return out;
}

/** The Spaceship pass's saved state { rule, from, day, offset, done, examined, written, at }, or null. Read-only. */
function spaceshipRuleState(db) {
  const raw = metaValue(db, META_SPACESHIP_RULE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && Number.isFinite(Number(parsed.rule)) ? parsed : null;
  } catch (_) {
    return null;
  }
}

/** The names that left Spaceship's for-sale nameservers for other nameservers on `day`, from the day's zone tape. */
async function spaceshipDepartures(directory, day) {
  const fs = require('fs');
  const readline = require('readline');
  const names = [];
  const seen = new Set();
  let tapes = [];
  try { tapes = require('./universe-lane').dayMovementTapes(directory, day).filter(t => t.source === 'czds'); } catch (_) { tapes = []; }
  for (const tape of tapes) {
    const lines = readline.createInterface({ input: fs.createReadStream(tape.tape), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!SPACESHIP_TAPE_ORIGIN.test(line)) continue;
      let row = null;
      try { row = JSON.parse(line); } catch (_) { continue; }
      if (!row || row.selection !== 'departures' || !Array.isArray(row.prev_ns) || !Array.isArray(row.today_ns) || !row.today_ns.length) continue;
      if (!row.prev_ns.every(ns => SPACESHIP_ORIGIN_HOST.test(String(ns)))) continue;
      const domain = String(row.domain || '').toLowerCase();
      if (!domain || seen.has(domain)) continue;
      seen.add(domain);
      names.push(domain);
    }
  }
  return names;
}

// One day's list stays in memory between rounds (a round is a minute; a tape read is seconds).
let spaceshipDayCache = null;
/**
 * One round of the Spaceship pass (see SPACESHIP_PASS_DAYS). Returns
 * { ran, done, examined, written }. Writable handle only.
 */
async function runSpaceshipPass(db, common, { directory = process.env.DOMAINSCOUT_UNIVERSE_DIR || (db.name && db.name !== ':memory:' && !db.memory ? path.join(path.dirname(db.name), 'universe') : null), runMs = SPACESHIP_PASS_RUN_MS, departures = spaceshipDepartures } = {}) {
  const rule = Number(evidenceModule.SOLD_RULE) || 0;
  const state = spaceshipRuleState(db);
  if (!(rule > 0) || (state && Number(state.rule) === rule && state.done)) return { ran: false, done: true };
  const today = common.now.toISOString().slice(0, 10);
  const resume = state && Number(state.rule) === rule && typeof state.day === 'string';
  const from = resume && typeof state.from === 'string' ? state.from : dayMinus(today, SPACESHIP_PASS_DAYS);
  let day = resume ? state.day : today;
  let offset = resume ? Math.max(0, Number(state.offset) || 0) : 0;
  let examined = resume ? Number(state.examined) || 0 : 0;
  let written = resume ? Number(state.written) || 0 : 0;
  const save = done => retryBusy(() => setMeta(db, META_SPACESHIP_RULE, JSON.stringify({ rule, from, day, offset, done, examined, written, at: new Date().toISOString() })), common.totals);
  if (!directory) { await save(true); return { ran: false, done: true }; }
  // Registry record of one candidate, by primary key.
  const registrar = db.prepare(`SELECT CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json, '$.discovery.rdap.registrar') END AS registrar,
    CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json, '$.discovery.rdap.error') END AS error FROM sale_watch_candidates WHERE domain = ?`);
  const stop = Date.now() + runMs;
  const startExamined = examined;
  const startWritten = written;
  while (day >= from) {
    if (!spaceshipDayCache || spaceshipDayCache.day !== day || spaceshipDayCache.directory !== directory) {
      spaceshipDayCache = { day, directory, names: await departures(directory, day) };
    }
    const names = spaceshipDayCache.names;
    while (offset < names.length) {
      const slice = names.slice(offset, offset + 200);
      const keys = [];
      for (const domain of slice) {
        const row = registrar.get(domain);
        if (row && row.registrar && !row.error && !/spaceship/i.test(String(row.registrar))) keys.push({ domain, day, noev: 0 });
      }
      for (let i = 0; i < keys.length; i += SOLD_RULE_BATCH) {
        const result = await writeBatchWithRetry(db, keys.slice(i, i + SOLD_RULE_BATCH), { now: common.now, onBatch: common.onBatch, totals: common.totals });
        written += result.written;
        common.totals.written += result.written;
        common.totals.failed += result.failed;
        await require('./sale-watch-yield').yieldBetweenTransactions();
      }
      examined += slice.length;
      offset += slice.length;
      await save(false);
      await yieldToEventLoop();
      if (Date.now() >= stop) return { ran: true, done: false, examined: examined - startExamined, written: written - startWritten };
    }
    day = dayMinus(day, 1);
    offset = 0;
    spaceshipDayCache = null;
    await save(false);
    if (Date.now() >= stop) return { ran: true, done: false, examined: examined - startExamined, written: written - startWritten };
  }
  await save(true);
  if (common.log) { try { common.log.log(`[SaleWatchAssessments] assess-spaceship-origin: ${examined} departures read, ${written} re-judged, done`); } catch (_) { /* advisory */ } }
  return { ran: true, done: true, examined: examined - startExamined, written: written - startWritten };
}

/**
 * The stored-assessment pass, run by the indexer worker after the search pass.
 *   0. full pass only, unless the window is steady (below): the dirty rows
 *      already waiting, longest waiting first (assess-dirty-oldest), so no
 *      row waits behind the full pass's own window walks;
 *   1. the current window: every candidate departing within
 *      `windowDays` (default 30) with no clean VERSION assessment (missing,
 *      dirty or older VERSION), newest exit_observed_day first, then records
 *      the window marker. Needs no seeding (LEFT JOIN). Once the marker is on
 *      VERSION and the store is seeded (windowSteady) this is only the dirty
 *      window rows, from the dirty index;
 *   2. first boot: seeds a dirty placeholder for every candidate (rowid chunks);
 *   3. re-assesses dirty rows (evidence / state changed, or new);
 *   4. on a VERSION change, re-assesses rows still on an older version, in
 *      place (they keep serving until replaced);
 *   5. re-assesses rows whose clock-dependent refresh_at has passed.
 * Every write clears dirty (dirty = 0). windowOnly stops after step 1.
 * Records META_READY = VERSION once every queue drained. Each phase reports
 * rows/s (result.phases). Writable handle only.
 */
async function ensureStoredAssessments(db, {
  now = new Date(), batch = DEFAULT_BATCH, limit = Infinity, onBatch = null, onProgress = null,
  windowDays = DEFAULT_WINDOW_DAYS, windowOnly = false, log = undefined, onSlice = null, sliceRows = DEFAULT_SLICE_ROWS,
  windowSpanRows = WINDOW_SPAN_ROWS,
} = {}) {
  await yieldToEventLoop();
  const nowDate = new Date(now || Date.now());
  const size = Math.max(1, Math.floor(Number(batch)) || DEFAULT_BATCH);
  const max = Number.isFinite(Number(limit)) && Number(limit) >= 0 ? Math.floor(Number(limit)) : Infinity;
  const totals = { examined: 0, written: 0, bulk: 0, skipped: 0, failed: 0, dropped: 0, busyRetries: 0, pages: 0, seeded: 0, started: Date.now(), phases: [] };
  await retryBusy(() => ensureAssessmentSchema(db), totals);
  const common = { now: nowDate, batch: size, limit: max, onBatch, onProgress, totals, log: log === undefined ? (db.memory ? null : console) : log };
  // Between slices of a long drain: write the rows that turned dirty meanwhile
  // (a bounded number, from the partial dirty index), then the caller's work.
  const slice = Math.max(1, Math.floor(Number(sliceRows)) || DEFAULT_SLICE_ROWS);
  common.sliceRows = slice;
  common.onSlice = async () => {
    totals.slices = (totals.slices || 0) + 1;
    await drainQueue(db, {
      ...common, onSlice: null, onTick: null, limit: Math.min(max, totals.examined + Math.min(SLICE_DIRTY_ROWS, slice)),
      phase: 'assess-dirty-slice', ...oldestDirtyQueue(db),
    });
    if (onSlice) await onSlice();
  };
  // Seller departures first, and again every PRIORITY_INTERVAL_MS of the drains below.
  let priorityAt = 0;
  const sellerPriority = async () => {
    try { totals.priority = await runSellerPriority(db, common); } catch (error) {
      totals.priority = { ran: false, error: String(error && error.message || error) };
      if (common.log) { try { common.log.warn(`[SaleWatchAssessments] seller-departure queues failed: ${totals.priority.error}`); } catch (_) { /* advisory */ } }
    }
    priorityAt = Date.now();
  };
  await sellerPriority();
  common.onTick = async () => { if (Date.now() - priorityAt >= PRIORITY_INTERVAL_MS) await sellerPriority(); };
  let windowDone = null;
  let steady = false;
  const wDays = Math.floor(Number(windowDays));
  if (Number.isFinite(wDays) && wDays >= 1) {
    const from = dayMinus(nowDate.toISOString().slice(0, 10), wDays);
    steady = windowSteady(db, from);
  }
  if (!steady && !windowOnly) {
    // 0. While the window still needs its walks (a VERSION rebuild, or a dirty
    // share above the marker's bound), the full pass writes the rows already
    // waiting before it walks anything, longest waiting first. They are
    // listed from the dirty index, so this reads no candidate it does not
    // write; the walks that follow then find those rows current. The
    // window-only stage ahead of it is left as it is: the current window
    // first, newest departure first. Between slices only the caller's work
    // runs (the walk itself is the dirty drain).
    await drainQueue(db, { ...common, onSlice, phase: 'assess-dirty-oldest', ...oldestDirtyQueue(db) });
  }
  if (steady) {
    // Steady state: the window work is exactly the dirty rows departing inside
    // it, listed once from the partial dirty index (see windowSteady) and
    // written newest departure first. No candidates walk, no coverage count,
    // no long read snapshot. Rows dirtied meanwhile, and anything past the
    // list cap, drain through assess-dirty or the next pass.
    const from = dayMinus(nowDate.toISOString().slice(0, 10), wDays);
    // CROSS JOIN pins the dirty index as the outer loop and the sort happens
    // here: with ORDER BY on the candidate columns the planner walked the
    // candidates window by departure day instead (the very scan this avoids).
    const { listed, complete: listComplete } = await steadyWindowList(db, { from });
    listed.sort((x, y) => (x.day === y.day ? y.rid - x.rid : (x.day < y.day ? 1 : -1)));
    let position = 0;
    windowDone = await drainQueue(db, {
      ...common, phase: 'assess-window-dirty', initial: {}, cursorOf: () => ({}),
      select: { all: ({ take }) => { const page = listed.slice(position, position + take); position += page.length; return page; } },
    }) && listComplete;
    // Steady by the walk mark alone: the marker that lets windowed reads use
    // the stored rows is still owed. Its count is tried once the backlog is
    // small enough for it to pass.
    const marker = windowMarker(db);
    if (windowDone && !(marker && marker.version === VERSION && marker.from <= from)
      && db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} INDEXED BY idx_${TABLE}_dirty WHERE dirty = 1`).get().n <= MARKER_ATTEMPT_MAX_DIRTY) {
      await retryBusy(() => recordWindowMarker(db, { now: nowDate, windowDays: wDays }), totals);
    }
  } else if (Number.isFinite(wDays) && wDays >= 1) {
    const from = dayMinus(nowDate.toISOString().slice(0, 10), wDays);
    // The population fragments windowCoverage counts: every window row
    // lacking a current assessment, newest departure first.
    const windowSelect = (extra = '') => db.prepare(`SELECT c.rowid AS rid, c.exit_observed_day AS day, c.domain AS domain,
        CASE WHEN ${noEvidenceSql('c')} THEN 1 ELSE 0 END AS noev
        FROM sale_watch_candidates c LEFT JOIN ${TABLE} a ON a.domain = c.domain
        WHERE ${windowSql('c')} AND (c.exit_observed_day, c.rowid) < (@day, @rid) AND (c.exit_observed_day, c.rowid) >= (@loDay, @loRid)
          AND ${needsAssessmentSql('a')} ${extra}
        ORDER BY c.exit_observed_day DESC, c.rowid DESC LIMIT @take`);
    // One bounded stretch of the window per statement (see WINDOW_SPAN_ROWS).
    const spanned = statement => spannedWindowSelect(db, statement, { from, span: windowSpanRows });
    // 1. high-signal window rows first (see highSignalSql), newest departure
    // first. Once the narrow candidate keys are backfilled this walks the
    // partial signal index (no candidates scan, no evidence JSON parsing);
    // the position is persisted after every batch so a restart resumes.
    const keys = require('./sale-watch-candidate-keys');
    const top = { day: '￿', rid: Number.MAX_SAFE_INTEGER, from, version: VERSION };
    const signalSelect = keys.candidateKeysReady(db)
      ? db.prepare(`SELECT k.rid AS rid, k.exit_observed_day AS day, k.domain AS domain, 0 AS noev
          FROM ${keys.TABLE} k INDEXED BY idx_${keys.TABLE}_signal LEFT JOIN ${TABLE} a ON a.domain = k.domain
          WHERE ${keys.keySignalSql('k')} AND k.exit_observed_day >= @from AND (k.exit_observed_day, k.rid) < (@day, @rid)
            AND ${needsAssessmentSql('a')}
          ORDER BY k.exit_observed_day DESC, k.rid DESC LIMIT @take`)
      : spanned(windowSelect(`AND ${highSignalSql('c', 'a')}`));
    const saved = signalCursor(db);
    const resumed = saved ? { day: saved.day, rid: saved.rid, from, version: VERSION } : null;
    totals.signalResumedFrom = resumed ? { day: resumed.day, rid: resumed.rid } : null;
    const signalPhase = initial => drainQueue(db, {
      ...common, phase: 'assess-signal', initial,
      cursorOf: k => ({ day: k.day, rid: k.rid, from, version: VERSION }),
      onCursor: c => setMeta(db, META_SIGNAL_CURSOR, JSON.stringify({ version: VERSION, day: c.day, rid: c.rid, at: new Date().toISOString() })),
      select: signalSelect,
    });
    // One walk per VERSION (see META_SIGNAL_DONE). A resumed walk has already
    // written everything above its position; later arrivals are dirty rows.
    if (metaValue(db, META_SIGNAL_DONE) !== VERSION) {
      const signalDone = await signalPhase(resumed || top);
      if (signalDone) {
        await retryBusy(() => setMeta(db, META_SIGNAL_DONE, VERSION), totals);
        // Clear only a saved position: no write (and no WAL frame) when none exists.
        if (metaValue(db, META_SIGNAL_CURSOR) != null) await retryBusy(() => clearMeta(db, META_SIGNAL_CURSOR), totals);
      }
    }
    // 1a. evidence-free window rows: bulk SQL, no adjudicator call per row.
    await drainQueue(db, {
      ...common, batch: Math.max(size, BULK_BATCH), phase: 'bulk-window',
      initial: { day: '￿', rid: Number.MAX_SAFE_INTEGER, from, version: VERSION },
      cursorOf: k => ({ day: k.day, rid: k.rid, from, version: VERSION }),
      select: spanned(windowSelect(`AND ${noEvidenceSql('c')}`)),
    });
    // 1b. every remaining window row through the adjudicator.
    windowDone = await drainQueue(db, {
      ...common, phase: 'assess-window',
      initial: { day: '￿', rid: Number.MAX_SAFE_INTEGER, from, version: VERSION },
      cursorOf: k => ({ day: k.day, rid: k.rid, from, version: VERSION }),
      select: spanned(windowSelect()),
    });
    // Rows a concurrent writer re-dirtied stay dirty and keep serving their
    // previous assessment; the marker tolerates up to 0.5% of the window.
    if (windowDone) {
      await retryBusy(() => setMeta(db, META_WINDOW_WALKED, JSON.stringify({ version: VERSION, from, at: new Date().toISOString() })), totals);
      await retryBusy(() => recordWindowMarker(db, { now: nowDate, windowDays: wDays }), totals);
    }
  }
  if (windowOnly) {
    return { version: VERSION, windowOnly: true, windowComplete: Boolean(windowMarker(db) && windowMarker(db).version === VERSION),
      examined: totals.examined, assessed: totals.written, bulk: totals.bulk, busyRetries: totals.busyRetries, skipped: totals.skipped, failed: totals.failed, dropped: totals.dropped,
      pages: totals.pages, phases: totals.phases, ms: Date.now() - totals.started };
  }
  if (metaValue(db, META_SEEDED) !== '1') {
    const chunk = db.prepare(`SELECT c.rowid AS rid, c.domain AS domain, ${populationSql('c')} AS member FROM sale_watch_candidates c WHERE c.rowid > ? ORDER BY c.rowid LIMIT ?`);
    const insert = db.prepare(`INSERT OR IGNORE INTO ${TABLE}(domain, dirty) VALUES (?, 1)`);
    const seed = db.transaction(rows => { let n = 0; for (const r of rows) if (Number(r.member) === 1) n += insert.run(r.domain).changes; return n; });
    let rid = 0;
    for (;;) {
      const rows = chunk.all(rid, SEED_CHUNK);
      if (!rows.length) break;
      totals.seeded += seed(rows);
      rid = rows[rows.length - 1].rid;
      await yieldToEventLoop();
      if (rows.length < SEED_CHUNK) break;
    }
    setMeta(db, META_SEEDED, '1');
  }
  const dirtyDone = await drainQueue(db, {
    ...common, phase: 'assess-dirty', initial: { domain: '' }, cursorOf: k => ({ domain: k.domain }),
    select: storedQueueSelect(db, 'a.dirty = 1 AND a.domain > @domain', 'a.domain'),
  });
  const rebuild = storedAssessmentVersion(db) !== VERSION;
  const versionDone = !rebuild || await drainQueue(db, {
    ...common, phase: 'assess-version', initial: { domain: '', version: VERSION }, cursorOf: k => ({ domain: k.domain, version: VERSION }),
    select: storedQueueSelect(db, '(a.version IS NULL OR a.version <> @version) AND a.domain > @domain', 'a.domain'),
  });
  const nowIso = nowDate.toISOString();
  const refreshDone = await drainQueue(db, {
    ...common, phase: 'assess-refresh', initial: { at: '', domain: '', now: nowIso }, cursorOf: k => ({ at: k.refresh_at, domain: k.domain, now: nowIso }),
    select: storedQueueSelect(db, 'a.refresh_at IS NOT NULL AND a.refresh_at <= @now AND (a.refresh_at, a.domain) > (@at, @domain)',
      'a.refresh_at, a.domain', ', a.refresh_at AS refresh_at'),
  });
  const complete = dirtyDone && versionDone && refreshDone && totals.skipped === 0;
  if (complete && storedAssessmentVersion(db) !== VERSION) recordStoreComplete(db);
  return {
    version: VERSION,
    rebuilt: rebuild,
    versionRecorded: storedAssessmentVersion(db) === VERSION,
    complete,
    windowComplete: Boolean(windowMarker(db) && windowMarker(db).version === VERSION),
    seeded: totals.seeded,
    examined: totals.examined,
    assessed: totals.written,
    bulk: totals.bulk,
    busyRetries: totals.busyRetries,
    skipped: totals.skipped,
    failed: totals.failed,
    dropped: totals.dropped,
    pages: totals.pages,
    phases: totals.phases,
    ms: Date.now() - totals.started,
  };
}

function dayMinus(today, days) {
  const value = new Date(`${today}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - days);
  return value.toISOString().slice(0, 10);
}

// A q search over a view with at most this many rows in the requested window
// walks the view's own rows and tests each against its search document; a
// larger view (e.g. 'all') drives from the search index instead. The count
// that decides is itself capped at VIEW_WALK_MAX + 1 key reads.
const VIEW_WALK_MAX = 5000;

// An index-driven search with at most this many matches reads the view by its
// domain index, one lookup per match. 2026-12-02: with the matches in an IN
// list the planner still walked the whole view in display order (every row of
// 'all', four million, to find mymcp.com) and the page read timed out at 20 s
// for any q whose matches did not fill a page; by the domain index the same
// read took 54 ms. Above this many matches the display-order walk fills its
// page quickly and stays as it was.
const INDEX_LOOKUP_MAX = 20000;
const PREFIX_MATCH_MAX = 2000;

/**
 * The names an index-driven q search lists: the search index's matches (name
 * words, site, theme) plus, for q longer than 3, the names that start with the
 * text typed (one range of the view's domain index). { matched, lookup }:
 * lookup false means too many to look up one by one.
 */
function indexSearchMatches(db, { view, needle }) {
  const search = require('./sale-watch-search');
  const compiled = search.compileSearch(needle);
  const matched = new Set(compiled && compiled.any && search.searchIndexAvailable(db) ? search.searchCandidates(db, needle).matches.keys() : []);
  if (matched.size > INDEX_LOOKUP_MAX) return { matched: [...matched], lookup: false };
  if (needle.length > 3) {
    for (const row of db.prepare(`SELECT domain FROM ${VIEWS_TABLE} INDEXED BY idx_${VIEWS_TABLE}_domain
      WHERE domain >= @lo AND domain < @hi AND view = @view LIMIT @cap`).all({ lo: needle, hi: `${needle}\uffff`, view, cap: PREFIX_MATCH_MAX })) matched.add(row.domain);
  }
  return { matched: [...matched], lookup: true };
}

/** Bounded count of a view's rows in the window: { driving: 'view'|'index', viewRows, capped }. */
function viewSearchStrategy(db, { view, cutoff = null } = {}) {
  const windowed = Boolean(cutoff);
  const params = windowed ? { view, cutoff, cap: VIEW_WALK_MAX + 1 } : { view, cap: VIEW_WALK_MAX + 1 };
  const n = Number(db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM ${VIEWS_TABLE} v
    WHERE v.view = @view${windowed ? ' AND v.report_date >= @cutoff' : ''} LIMIT @cap)`).get(params).n) || 0;
  return { driving: n <= VIEW_WALK_MAX ? 'view' : 'index', viewRows: Math.min(n, VIEW_WALK_MAX), capped: n > VIEW_WALK_MAX };
}

/** The view-driven walk: the view's own rows (by its primary key), each with its search document. */
function viewSearchWalkSql(db, { windowed = false } = {}) {
  const search = require('./sale-watch-search');
  const docs = search.searchIndexAvailable(db);
  return `SELECT v.domain AS domain${docs ? ', d.id AS docId, d.name AS name, d.site AS site, d.theme AS theme, d.theme_terms AS themeTerms' : ''}
    FROM ${VIEWS_TABLE} v${docs ? ` LEFT JOIN ${search.DOCS_TABLE} d ON d.domain = v.domain` : ''}
    WHERE v.view = @view${windowed ? ' AND v.report_date >= @cutoff' : ''}`;
}

/**
 * The q matches inside one view, decided exactly as the index-driven search
 * decides them (FTS recall, then evaluateMatch; or the raw domain substring for
 * q longer than 3), but read by walking the view's rows, so the cost follows
 * the view size rather than the whole candidate corpus.
 */
function viewSearchMatches(db, { view, cutoff = null, needle }) {
  const search = require('./sale-watch-search');
  const compiled = search.compileSearch(needle);
  const useIndex = Boolean(compiled && compiled.any && search.searchIndexAvailable(db));
  const windowed = Boolean(cutoff);
  const matched = [];
  for (const row of db.prepare(viewSearchWalkSql(db, { windowed })).iterate(windowed ? { view, cutoff } : { view })) {
    const indexed = useIndex && row.docId != null && search.recallsDocument(row, compiled) && search.evaluateMatch(row, compiled, row.domain);
    if (indexed || (needle.length > 3 && String(row.domain).includes(needle))) matched.push(row.domain);
  }
  return matched;
}

// Names per hydration statement: small enough that one statement is a few
// seconds of cold reads at worst (so a deadline is honoured between chunks and
// no read snapshot is held long), large enough to keep statement overhead low.
const HYDRATE_CHUNK = 25;

// Match lists of recent searches, per database handle (see searchCacheMs).
const SEARCH_CACHE_MAX = 8;
const searchMatchCaches = new WeakMap();
function cachedSearchMatches(db, key, maxAgeMs) {
  const cache = searchMatchCaches.get(db);
  const hit = cache && cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > maxAgeMs) { cache.delete(key); return null; }
  return hit.value;
}
function rememberSearchMatches(db, key, value) {
  let cache = searchMatchCaches.get(db);
  if (!cache) { cache = new Map(); searchMatchCaches.set(db, cache); }
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  while (cache.size > SEARCH_CACHE_MAX) cache.delete(cache.keys().next().value);
}

/**
 * The full stored ledger entry of each given domain (candidate evidence, the
 * stored assessment, the last 8 observations): Map domain -> entry. Primary-
 * key reads only; a domain without a stored assessment or candidate is absent.
 */
function hydrateStoredEntries(db, domains) {
  const out = new Map();
  if (!domains.length) return out;
  const rows = db.prepare(`
    SELECT a.domain AS domain, c.state, c.next_probe_at, c.first_seen_day, c.updated_at, c.probe_count, c.outcome_tier, c.exit_observed_day, c.evidence_json,
      a.version AS a_version, a.tier AS a_tier, a.classification AS a_classification, a.report_date AS a_report_date, a.rationale AS a_rationale,
      a.assessment_json AS a_assessment, a.transfer_json AS a_transfer
    FROM json_each(@domains) j
    JOIN ${TABLE} a ON a.domain = j.value
    JOIN sale_watch_candidates c ON c.domain = a.domain
    WHERE ${populationSql('c')}`).all({ domains: JSON.stringify(domains) });
  const observations = db.prepare('SELECT observed_at, kind, evidence_json FROM sale_watch_observations WHERE domain = ? ORDER BY observed_at DESC LIMIT 8');
  for (const row of rows) {
    const evidence = parseJson(row.evidence_json, {}) || {};
    const base = candidateEntry(row, evidence);
    const transfer = parseJson(row.a_transfer, null);
    out.set(row.domain, {
      ...base,
      tier: row.a_tier,
      classification: row.a_classification,
      rationale: row.a_rationale || '',
      reportDate: row.a_report_date || null,
      assessment: parseJson(row.a_assessment, null),
      discovery: base.discovery ? (transfer ? { ...base.discovery, transferEvidence: transfer } : base.discovery) : null,
      reconstruction: {
        state: row.state,
        nextProbeAt: row.next_probe_at,
        observations: observations.all(row.domain).reverse().map(o => ({ at: o.observed_at, kind: o.kind, ...parseJson(o.evidence_json, {}) })),
      },
      storedAssessment: row.a_version || VERSION,
    });
  }
  return out;
}

/** True when the views table carries the stamp column (see ensureAssessmentSchema). */
function viewsHaveStamp(db) {
  try { return db.prepare(`PRAGMA table_info(${VIEWS_TABLE})`).all().some(col => col.name === 'stamp'); } catch (_) { return false; }
}

/**
 * The narrow keys of one view between two report dates (inclusive), in display
 * order: [{ domain, reportDate, stamp }]. One range of the views primary key;
 * never touches a stored assessment. stamp is null on a store without the
 * column or for a row not rewritten since the column was added.
 */
function readViewKeys(db, { view, from, to, limit = 200000 } = {}) {
  const stamp = viewsHaveStamp(db) ? 'v.stamp' : 'NULL';
  return db.prepare(`SELECT v.domain AS domain, v.report_date AS reportDate, ${stamp} AS stamp FROM ${VIEWS_TABLE} v
    WHERE v.view = @view AND v.report_date >= @from AND v.report_date <= @to
    ORDER BY v.report_date DESC, v.evidence_rank ASC, v.dlen ASC, v.domain ASC LIMIT @limit`).all({ view, from, to, limit });
}

/**
 * Reads one ledger page straight from the stored assessment, in display order
 * (reportDate DESC, evidenceRank, domain length, domain), via the
 * (view, report_date, evidence_rank, ...) key. A q search intersects with the
 * search index (and the domain substring) inside the same indexed walk. Never
 * assesses. Returns { status: 'pending' } only when no stored assessment
 * exists yet (first boot), else { status: 'ready', entries, version }.
 */
function readStoredLedgerEntries(db, { view = 'all', q = '', after = null, limit = 1000, offset = 0, days = null, now, searchDriving = null, budgetMs = null, searchCacheMs = 0 } = {}) {
  // A windowed read (days) is served once the window-first stage has stored
  // every departure in that window, before the whole-table pass completes.
  const started = Date.now();
  if (!storedAssessmentsReady(db) && !storedWindowReady(db, { days, now })) return { status: 'pending', entries: [] };
  const v = SALE_VIEWS.includes(view) ? view : 'all';
  const params = { view: v, limit: Math.max(1, Math.floor(Number(limit) || 1)), offset: Math.max(0, Math.floor(Number(offset) || 0)) };
  const where = ['v.view = @view', populationSql('c')];
  const dayCount = Math.floor(Number(days));
  if (Number.isFinite(dayCount) && dayCount >= 1) {
    const today = new Date(now || Date.now()).toISOString().slice(0, 10);
    params.cutoff = dayMinus(today, dayCount);
    where.push('v.report_date >= @cutoff');
  }
  if (after && typeof after.domain === 'string') {
    params.cDate = String(after.date || '');
    params.cRank = Number.isFinite(after.rank) ? after.rank : 0;
    params.cLen = after.domain.length;
    params.cDomain = after.domain;
    where.push(`v.report_date <= @cDate AND (v.report_date < @cDate OR (v.evidence_rank > @cRank OR (v.evidence_rank = @cRank
      AND (v.dlen > @cLen OR (v.dlen = @cLen AND v.domain > @cDomain)))))`);
  }
  const needle = String(q || '').toLowerCase().slice(0, 100).trim();
  let searchStrategy = null;
  let viewIndex = '';
  if (needle) {
    searchStrategy = viewSearchStrategy(db, { view: v, cutoff: params.cutoff || null });
    // searchDriving ('view' | 'index') pins the driving side (tests and
    // equivalence checks); the default follows the bounded count.
    if (searchDriving === 'view' || searchDriving === 'index') searchStrategy = { ...searchStrategy, driving: searchDriving, pinned: true };
    // searchCacheMs: the match list of one (view, window, q) is kept in this
    // process that long, so the pages after the first skip the match pass.
    // 2026-12-02, production, q=agent (13,428 matches): 15.8 s for the search
    // index pass on a cold file, on every page of the same search.
    const cacheKey = JSON.stringify([v, params.cutoff || null, needle, searchStrategy.driving]);
    const cacheMs = Number(searchCacheMs) > 0 ? Number(searchCacheMs) : 0;
    const cached = cacheMs ? cachedSearchMatches(db, cacheKey, cacheMs) : null;
    if (searchStrategy.driving === 'view') {
      const matched = cached ? cached.matched : viewSearchMatches(db, { view: v, cutoff: params.cutoff || null, needle });
      if (cacheMs && !cached) rememberSearchMatches(db, cacheKey, { matched });
      params.matched = JSON.stringify(matched);
      where.push('v.domain IN (SELECT value FROM json_each(@matched))');
    } else {
      const found = cached || indexSearchMatches(db, { view: v, needle });
      if (cacheMs && !cached) rememberSearchMatches(db, cacheKey, found);
      if (cached) searchStrategy = { ...searchStrategy, matchesCached: true };
      params.matched = JSON.stringify(found.matched);
      const clauses = ['v.domain IN (SELECT value FROM json_each(@matched))'];
      if (found.lookup) viewIndex = ` INDEXED BY idx_${VIEWS_TABLE}_domain`;
      else if (needle.length > 3) { params.q = needle; clauses.push('instr(v.domain, @q) > 0'); }
      where.push(`(${clauses.join(' OR ')})`);
      searchStrategy = { ...searchStrategy, matches: found.matched.length, read: found.lookup ? 'domain-index' : 'view-walk' };
    }
  }
  // The page is picked from the narrow view rows first (order and cursor are
  // all there), then only the page's rows are read from the stored
  // assessments, candidates and observations, HYDRATE_CHUNK names at a time.
  // 2026-12-02, production: each of those rows is 20-65 ms of cold reads on
  // the 52 GB file (two primary-key lookups with overflow pages, plus the
  // observation lookups), so a 1,000-row page took 24-83 s against a 20 s
  // lane deadline and more than half of the requests failed. With budgetMs the
  // read stops hydrating at the deadline and answers the rows it has, in
  // display order, with partial: true; the caller continues from the last row
  // by cursor. At least one chunk is always read. The deadline counts from the
  // start of the read, so a slow match pass leaves less for the rows.
  const keyRows = db.prepare(`SELECT v.domain AS domain, v.report_date AS date, v.evidence_rank AS rank FROM ${VIEWS_TABLE} v${viewIndex}
    WHERE ${where.filter(clause => clause !== populationSql('c')).join(' AND ')}
    ORDER BY v.report_date DESC, v.evidence_rank ASC, v.dlen ASC, v.domain ASC
    LIMIT @limit OFFSET @offset`).all(params);
  const keys = keyRows.map(row => row.domain);
  const budget = Number(budgetMs);
  const deadline = Number.isFinite(budget) && budget > 0 ? started + budget : null;
  const entries = [];
  let partial = false;
  let read = 0;
  for (let i = 0; i < keys.length; i += HYDRATE_CHUNK) {
    if (i > 0 && deadline !== null && Date.now() >= deadline) { partial = true; break; }
    const chunk = keys.slice(i, i + HYDRATE_CHUNK);
    const byDomain = hydrateStoredEntries(db, chunk);
    for (const domain of chunk) { const entry = byDomain.get(domain); if (entry) entries.push(entry); }
    read += chunk.length;
  }
  // order: the store's own position of every key read, [domain, date, rank],
  // in read order. A cursor made from the last of them resumes exactly after
  // it (the stored date and rank are not always the ones an entry displays).
  // more: keys remain after the last one read (deadline cut or a full page).
  const order = keyRows.slice(0, read).map(row => [row.domain, row.date, row.rank]);
  const more = partial || keys.length >= params.limit;
  // An empty windowed search says whether the longer windows have matches
  // ("No matches in the past week · 41 in the past 30 days").
  let widerMatches = null;
  if (needle && !entries.length && !after && !params.offset && Number.isFinite(dayCount) && dayCount >= 1) {
    try { widerMatches = widerWindowMatchCounts(db, { view: v, needle, days: dayCount, now }); } catch (_) { widerMatches = null; }
  }
  return { status: 'ready', source: 'stored', entries, version: storedAssessmentVersion(db), ledgerStore: ledgerStoreStatus(db, { counts: false }),
    ...(searchStrategy ? { search: searchStrategy } : {}), ...(widerMatches ? { widerMatches } : {}),
    order, more, ...(partial ? { partial: true, pageKeys: keys.length } : {}) };
}

/** Departure windows the Probably sold page offers (days). */
const PAGE_WINDOWS = Object.freeze([1, 2, 7, 30]);

/**
 * Inexpensive count of q matches in each page window longer than `days`:
 * [{ days, count }]. One match pass over the widest window (the same
 * view-walk or index-driven decision readStoredLedgerEntries makes, both
 * bounded), then one indexed report_date read over the matched set. Read-only.
 */
function widerWindowMatchCounts(db, { view = 'probable', needle, days, now, windows = PAGE_WINDOWS } = {}) {
  const q = String(needle || '').toLowerCase().slice(0, 100).trim();
  const wider = windows.filter(w => w > days).sort((a, b) => a - b);
  if (!q || !wider.length) return [];
  const today = new Date(now || Date.now()).toISOString().slice(0, 10);
  const widest = dayMinus(today, wider[wider.length - 1]);
  const strategy = viewSearchStrategy(db, { view, cutoff: widest });
  let matched;
  let lookup = false;
  if (strategy.driving === 'view') matched = viewSearchMatches(db, { view, cutoff: widest, needle: q });
  else ({ matched, lookup } = indexSearchMatches(db, { view, needle: q }));
  const params = { view, cutoff: widest, matched: JSON.stringify(matched) };
  let where = 'v.domain IN (SELECT value FROM json_each(@matched))';
  if (strategy.driving !== 'view' && !lookup && q.length > 3) { params.q = q; where = `(${where} OR instr(v.domain, @q) > 0)`; }
  const dates = db.prepare(`SELECT v.report_date AS d FROM ${VIEWS_TABLE} v${lookup ? ` INDEXED BY idx_${VIEWS_TABLE}_domain` : ''} WHERE v.view = @view AND v.report_date >= @cutoff AND ${where}`).all(params).map(r => r.d);
  return wider.map(w => { const from = dayMinus(today, w); return { days: w, count: dates.filter(d => d >= from).length }; });
}

/**
 * Synchronous form of ensureStoredAssessments for in-memory handles, tests and
 * maintenance scripts: seeds missing rows, then assesses every dirty, older-
 * VERSION or refresh-due row in `batch`-row transactions and records
 * META_READY. Never used on the HTTP thread for file-backed databases.
 */
function storeAssessmentsSync(db, { now = new Date(), batch = 500 } = {}) {
  ensureAssessmentSchema(db);
  const nowDate = new Date(now || Date.now());
  const nowIso = nowDate.toISOString();
  db.prepare(`INSERT INTO ${TABLE}(domain, dirty) SELECT c.domain, 1 FROM sale_watch_candidates c
    WHERE ${populationSql('c')} AND NOT EXISTS (SELECT 1 FROM ${TABLE} a WHERE a.domain = c.domain)`).run();
  setMeta(db, META_SEEDED, '1');
  const select = storedQueueSelect(db,
    '(a.dirty = 1 OR a.version IS NULL OR a.version <> @version OR (a.refresh_at IS NOT NULL AND a.refresh_at <= @now)) AND a.domain > @after', 'a.domain');
  const totals = { examined: 0, assessed: 0, bulk: 0, skipped: 0, failed: 0, dropped: 0 };
  let after = '';
  for (;;) {
    const keys = select.all({ version: VERSION, now: nowIso, after, take: Math.max(1, Math.floor(batch) || 500) });
    if (!keys.length) break;
    const r = writeBatch(db, keys, { now: nowDate });
    totals.examined += keys.length;
    totals.assessed += r.written;
    totals.bulk += r.bulk;
    totals.skipped += r.skipped;
    totals.failed += r.failed;
    totals.dropped += r.dropped;
    after = keys[keys.length - 1].domain;
  }
  if (!totals.skipped) recordStoreComplete(db);
  return { version: VERSION, ...totals };
}

module.exports = {
  TABLE,
  VIEWS_TABLE, HYDRATE_CHUNK, hydrateStoredEntries, viewsHaveStamp, readViewKeys,
  SALE_VIEWS,
  META_READY,
  META_WINDOW,
  META_SIGNAL_CURSOR,
  META_PROGRESS,
  META_SOLD_RULE, CAN_CHANGE, PRIORITY_DAYS, SOLD_RULE_DAYS, WINDOW_SPAN_ROWS, spannedWindowSelect,
  soldRuleState, runSellerPriority, departureCohortLookup,
  META_SPACESHIP_RULE, SPACESHIP_PASS_DAYS, spaceshipRuleState, spaceshipDepartures, runSpaceshipPass,
  rebuildProgress,
  signalCursor,
  DEFAULT_WINDOW_DAYS,
  WINDOW_DIRTY_MAX_RATIO,
  populationSql,
  windowSql,
  needsAssessmentSql,
  noEvidenceSql,
  writeNoEvidence,
  windowCoverage,
  steadyWindowListSql,
  steadyWindowList,
  recordWindowMarker,
  windowMarker, windowWalked,
  storedWindowReady,
  ensureAssessmentSchema,
  storeMarker,
  recordStoreComplete,
  ledgerStoreStatus,
  storedAssessmentVersion,
  storedAssessmentsReady,
  candidateEntry,
  assessCandidateRow,
  assessDomains,
  ensureStoredAssessments,
  storeAssessmentsSync,
  readStoredLedgerEntries,
  VIEW_WALK_MAX,
  viewSearchStrategy,
  viewSearchWalkSql,
  viewSearchMatches,
  widerWindowMatchCounts,
  PAGE_WINDOWS,
  nextRefreshAt,
};
