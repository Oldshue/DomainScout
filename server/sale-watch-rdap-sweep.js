'use strict';

/**
 * Sale Watch: RDAP sweep of every unprobed marketplace departure.
 *
 * A homepage probe is slow (20s timeouts) and the hourly probe wave is
 * bounded, so it cannot keep pace with the volume of marketplace/parking
 * departures entering Sale Watch daily. The decisive footprint for a
 * cross-registrar sale — a registry RDAP transfer event, a pendingTransfer
 * status, or a registrar identity change — is a single fast JSON lookup.
 * This sweep runs RDAP over every freshly exited, never-probed candidate
 * first: rows with a transfer near the departure are promoted to an
 * immediate full probe, expiring names are parked on a long recheck, and
 * large bulk cohorts (portfolio migrations, e.g. Afternic -> Spaceship
 * defaults) are deferred to their existing 14-day off-market check instead
 * of spending a page-fetch probe on them. Small cohorts with no evidence
 * either way keep their existing place in the probe wave untouched.
 *
 * 2026-11-07: seller / marketplace departures come first. The previous order
 * (exit day desc, then domain) put the ~500/day departures from marketplace
 * DNS among ~70,000/day parking departures that share last_stream
 * 'zone-seller-departure', so a 2,000-row slice reached only a fraction of
 * them, and a name was checked once only, so a transfer landing days after
 * the departure was never seen. Now every live seller departure inside
 * sinceDays is checked first (never-checked newest first), then rechecked
 * every recheckHours (oldest check first), read from the indexed candidate
 * keys (idx_sale_watch_candidate_keys_seller); the remaining budget serves
 * the other unprobed departures as before.
 *
 * 2026-12-02: four more rules, from that day's production reads.
 *  - The first reads are taken in order of what they can decide: departures
 *    to a DNS/hosting provider or to private nameservers first (about 1,500
 *    of a day's 10,000; only they can become sales), then the rest.
 *  - A read that failed is not a read. With no good record on file the row
 *    stays unread (rdap_at NULL in the keys), is asked again on the next
 *    sweep ahead of every recheck and still counts as unchecked for
 *    freshness. Only a 404 (an answer: not registered) or the fourth failure
 *    in a row is stored as a check. Before, the failure was stored as the
 *    record, and the row waited behind ~140,000 rechecks for its next turn.
 *  - A registry that is resting after a 429 costs nothing: the row is left
 *    exactly as it was, takes none of the sweep's reads, and is asked again
 *    in the same sweep once the registry's rest is over, time permitting.
 *  - Failures stored as records before this rule (the rdap.org fault of
 *    2026-12-01) are put back to unread, newest departure first, a bounded
 *    number of rows per sweep until the 14-day window has been walked once
 *    (requeueFailedRegistryReads, position in meta rdap_failed_reread).
 */

const { inspectRdap: defaultInspectRdap, mapLimitPaced } = require('./sale-watch-discovery');
const { recordObservation } = require('./sale-watch-reconstruction');
const K = require('./sale-watch-candidate-keys');

const DEFAULT_LIMIT = 20000;
const DEFAULT_CONCURRENCY = 12;
const DEFAULT_MIN_INTERVAL_MS = 60;
const DEFAULT_SINCE_DAYS = 14;
const DEFAULT_WINDOW_DAYS = 14;
/** Seller-departure RDAP recheck cadence inside the sinceDays window. */
const SELLER_RECHECK_HOURS = 12;
const BULK_COHORT_SIZE = 100;
const EXPIRATION_STATUSES = new Set(['redemptionperiod', 'pendingdelete']);

function isoDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function dateMinusDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function datePlusDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isExpirationStatus(rdap) {
  const statuses = Array.isArray(rdap?.statuses) ? rdap.statuses : [];
  return statuses.some(s => EXPIRATION_STATUSES.has(String(s).toLowerCase().replace(/[^a-z]/g, '')));
}

function recheckHours(env) {
  const n = Number(env && env.DOMAINSCOUT_SALE_WATCH_SELLER_RDAP_RECHECK_HOURS);
  return Number.isFinite(n) && n > 0 ? n : SELLER_RECHECK_HOURS;
}

/**
 * Seller / marketplace departures due an RDAP check, from the partial seller
 * index on the key table: never-checked rows (newest exit first), then rows
 * last checked at or before recheckBefore (oldest check first). Only the
 * seller population (~500/day x sinceDays) is read; candidates are fetched
 * by primary key.
 */
function selectSellerDepartures(db, { limit, cutoff, recheckBefore }) {
  if (!(limit > 0)) return [];
  const T = K.TABLE;
  const domains = db.prepare(`SELECT k.domain FROM ${T} k INDEXED BY idx_${T}_seller
    WHERE ${K.keySellerSql('k')} AND k.exit_observed_day >= @cutoff
      AND (k.rdap_at IS NULL OR k.rdap_at <= @recheckBefore)
    ORDER BY CASE WHEN k.rdap_at IS NULL THEN 0 ELSE 1 END,
      CASE WHEN k.rdap_at IS NULL THEN k.exit_observed_day END DESC,
      k.rdap_at, k.exit_observed_day DESC, k.domain
    LIMIT @limit`).all({ cutoff, recheckBefore, limit }).map(r => r.domain);
  const fetch = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?');
  return domains.map(d => fetch.get(d)).filter(Boolean).map(row => ({ ...row, _seller: true }));
}

/**
 * Seller departures of the window with no registry record yet (never asked,
 * or every attempt failed), newest departure first, from the seller index.
 * Up to `limit` rows are read so the caller can order them by destination.
 */
function selectSellerUnread(db, { limit, cutoff }) {
  if (!(limit > 0)) return [];
  const T = K.TABLE;
  const keyRows = db.prepare(`SELECT k.domain AS domain, k.exit_observed_day AS exit_observed_day FROM ${T} k INDEXED BY idx_${T}_seller
    WHERE ${K.keySellerSql('k')} AND k.exit_observed_day >= @cutoff AND k.rdap_at IS NULL
    ORDER BY k.exit_observed_day DESC, k.domain
    LIMIT @limit`).all({ cutoff, limit });
  // Only the destination class is kept here; the row itself is read when its turn comes.
  const cls = db.prepare("SELECT json_extract(evidence_json, '$.discovery.movement.currentClass') AS cls FROM sale_watch_candidates WHERE domain = ? AND json_valid(evidence_json)");
  return keyRows.map(key => {
    const found = cls.get(key.domain);
    return found ? { domain: key.domain, exit_observed_day: key.exit_observed_day, _seller: true, _unread: true, _lazy: true, _rank: destinationRank(found.cls) } : null;
  }).filter(Boolean);
}

/**
 * 0 for a departure to a DNS/hosting provider or to private nameservers (the
 * only ones a registry record can turn into a sale), 1 for a registrar's
 * default nameservers, 2 for everything else (dropped, parking, another
 * seller, unknown).
 */
function destinationRank(cls) {
  if (cls === 'hosting' || cls === 'other') return 0;
  if (cls === 'registrar') return 1;
  return 2;
}

/** A registry answer that is an answer: the name is not in the registry. */
function isNotFound(rdap) {
  return /^404\b/.test(String(rdap && rdap.error || '').trim());
}

/**
 * Unread seller departures listed per sweep so they can be put in order: a
 * whole day's departures and more (about 10,000 a day on production). Listing
 * one costs a row read, not a registry read.
 */
const UNREAD_LOOKAHEAD_ROWS = 30000;
/** Consecutive failed first reads after which the failure is stored as the row's check. */
const MAX_UNREAD_FAILURES = 4;
/** Stored failures put back to unread per sweep, and the time one sweep may spend on it. */
const REQUEUE_ROWS_PER_SWEEP = 4000;
const REQUEUE_MAX_MS = 120000;
const META_REQUEUE = 'rdap_failed_reread';
const REQUEUE_VERSION = 1;
/** The sweep stops starting reads this long after it began (leaves plenty of budget for probes). */
const DEFAULT_MAX_MS = 7 * 60 * 1000;

function requeueState(db) {
  try {
    const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get(META_REQUEUE);
    const parsed = row ? JSON.parse(row.value) : null;
    return parsed && Number(parsed.v) === REQUEUE_VERSION ? parsed : null;
  } catch (_) { return null; }
}

/**
 * Puts one seller departure's failed registry read back in the unread queue,
 * once per name (rdapRequeuedAt marks it): the stored failure and its check
 * stamp go, so the next sweep asks the registry again, first. Called for a row
 * the assessment worker already has in hand, so no extra read is paid; the
 * walking repair below reaches about 900 keys a sweep on production's cold
 * table (2026-12-02: bysimon.com still unread 8 hours after its failed read).
 * Returns true when the row was put back. Writable handle only.
 */
const requeueOneCache = new WeakMap();
function requeueFailedRead(db, domain, error, at = new Date().toISOString()) {
  let s = requeueOneCache.get(db);
  if (!s) {
    const admissions = require('./sale-watch-freshness').SELLER_ADMISSIONS_TABLE;
    db.exec(`CREATE TABLE IF NOT EXISTS ${admissions} (domain TEXT PRIMARY KEY, admitted_at TEXT NOT NULL) WITHOUT ROWID`);
    s = {
      strip: db.prepare(`UPDATE sale_watch_candidates
        SET evidence_json = json_set(json_remove(evidence_json, '$.discovery.rdap', '$.discovery.rdapCheckedAt'), '$.discovery.rdapError', @error, '$.discovery.rdapRequeuedAt', @at)
        WHERE domain = @domain AND json_valid(evidence_json) AND json_extract(evidence_json, '$.discovery.rdapRequeuedAt') IS NULL
          AND json_extract(evidence_json, '$.discovery.rdap.error') IS NOT NULL`),
      admit: db.prepare(`INSERT INTO ${admissions}(domain, admitted_at) VALUES(?, ?) ON CONFLICT(domain) DO UPDATE SET admitted_at = excluded.admitted_at`),
    };
    requeueOneCache.set(db, s);
  }
  if (isNotFound({ error })) return false;
  const changed = s.strip.run({ domain, error: String(error || '').slice(0, 200), at }).changes > 0;
  if (changed) s.admit.run(domain, at);
  return changed;
}

/**
 * One bounded step of the repair: seller departures on/after `cutoff` whose
 * stored registry record is a failure (not a 404) lose that record and its
 * check stamp, so the keys list them as unread and the next sweep asks the
 * registry again, first. Walks the seller index once, newest departure first;
 * the position and the totals are kept in meta. Returns
 * { ran, examined, requeued, done } (ran false once the walk is complete or
 * the keys are not ready). Writable handle only.
 */
function requeueFailedRegistryReads(db, { cutoff, limit = REQUEUE_ROWS_PER_SWEEP, maxMs = REQUEUE_MAX_MS, batch = 200 } = {}) {
  if (!K.candidateKeysReady(db)) return { ran: false };
  const saved = requeueState(db);
  if (saved && saved.done) return { ran: false, done: true };
  const state = saved || { v: REQUEUE_VERSION, cutoff, day: '\uffff', domain: '\uffff', done: false, examined: 0, requeued: 0, startedAt: new Date().toISOString() };
  const T = K.TABLE;
  const keys = db.prepare(`SELECT k.domain AS domain, k.exit_observed_day AS day FROM ${T} k INDEXED BY idx_${T}_seller
    WHERE ${K.keySellerSql('k')} AND k.exit_observed_day >= @cutoff AND (k.exit_observed_day, k.domain) < (@day, @domain) AND k.rdap_at IS NOT NULL
    ORDER BY k.exit_observed_day DESC, k.domain DESC LIMIT @take`);
  const read = db.prepare("SELECT json_extract(evidence_json, '$.discovery.rdap.error') AS error FROM sale_watch_candidates WHERE domain = ? AND json_valid(evidence_json)");
  const strip = db.prepare(`UPDATE sale_watch_candidates
    SET evidence_json = json_set(json_remove(evidence_json, '$.discovery.rdap', '$.discovery.rdapCheckedAt'), '$.discovery.rdapError', @error, '$.discovery.rdapRequeuedAt', @at)
    WHERE domain = @domain`);
  const save = db.prepare('INSERT INTO sale_watch_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  // The freshness contract ages an unchecked departure from its arrival; a
  // row put back here arrives now, not on the day it left its seller.
  const admissions = require('./sale-watch-freshness').SELLER_ADMISSIONS_TABLE;
  db.exec(`CREATE TABLE IF NOT EXISTS ${admissions} (domain TEXT PRIMARY KEY, admitted_at TEXT NOT NULL) WITHOUT ROWID`);
  const admit = db.prepare(`INSERT INTO ${admissions}(domain, admitted_at) VALUES(?, ?) ON CONFLICT(domain) DO UPDATE SET admitted_at = excluded.admitted_at`);
  const started = Date.now();
  let examined = 0;
  let requeued = 0;
  while (examined < limit && Date.now() - started < maxMs) {
    const page = keys.all({ cutoff: state.cutoff, day: state.day, domain: state.domain, take: Math.min(batch, limit - examined) });
    // The evidence is read outside the write transaction (cold pages); the write is short.
    const failed = [];
    for (const key of page) {
      const row = read.get(key.domain);
      if (row && row.error && !isNotFound(row)) failed.push({ domain: key.domain, error: String(row.error).slice(0, 200) });
    }
    const last = page[page.length - 1];
    db.transaction(() => {
      const at = new Date().toISOString();
      for (const row of failed) { strip.run({ ...row, at }); admit.run(row.domain, at); }
      examined += page.length;
      requeued += failed.length;
      if (last) { state.day = last.day; state.domain = last.domain; }
      if (page.length < batch && examined < limit) state.done = true;
      state.examined = (Number(state.examined) || 0) + page.length;
      state.requeued = (Number(state.requeued) || 0) + failed.length;
      state.at = at;
      save.run(META_REQUEUE, JSON.stringify(state));
    })();
    if (state.done) break;
  }
  return { ran: true, examined, requeued, done: state.done, totalExamined: state.examined, totalRequeued: state.requeued };
}

// Share of one sweep that may go to seller departures older than the
// sinceDays window that have never had an RDAP check (names re-admitted from
// old movement tapes: server/sale-watch-ledger.js readmitSharedDnsDepartures).
// The rest of the sweep keeps serving the window, so fresh departures and
// their rechecks are never starved by the old backlog.
const OLD_UNCHECKED_SHARE = 1 / 3;

/**
 * Seller departures older than the recheck window that have never had an RDAP
 * check, newest first, from the partial unchecked-seller index. One check
 * each: a checked row leaves this population (rdap_at is set, also on error).
 */
function selectOldUncheckedSellers(db, { limit, cutoff }) {
  if (!(limit > 0)) return [];
  const T = K.TABLE;
  // The partial unchecked-seller index holds only rows still owed a check, so
  // a drained lane reads nothing; before the indexer has built it, the seller
  // index answers the same question.
  const source = K.sellerUncheckedSource(db, 'k');
  const domains = db.prepare(`SELECT k.domain FROM ${T} k INDEXED BY ${source.index}
    WHERE ${source.where} AND k.rdap_at IS NULL AND k.exit_observed_day < @cutoff
    ORDER BY k.exit_observed_day DESC, k.domain DESC
    LIMIT @limit`).all({ cutoff, limit }).map(r => r.domain);
  const fetch = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?');
  return domains.map(d => fetch.get(d)).filter(Boolean).map(row => ({ ...row, _seller: true, _old: true }));
}

/**
 * Selects the sweep population: exited, never-probed, evidence-carrying
 * candidates whose exit falls within sinceDays of `today` and that have not
 * yet had an RDAP discovery entry recorded, ordered exit-day-desc then
 * domain so repeated bounded calls walk deterministically. Once the candidate
 * keys are ready this reads the key table's window index (seller departures
 * are excluded: selectSellerDepartures owns them).
 */
function selectUnprobedDepartures(db, { limit, sinceDays, today, excludeSeller = false }) {
  const cutoff = dateMinusDays(today, sinceDays);
  if (!(limit > 0)) return [];
  if (K.candidateKeysReady(db)) {
    const T = K.TABLE;
    const domains = db.prepare(`SELECT k.domain FROM ${T} k INDEXED BY idx_${T}_window
      WHERE k.exit_observed_day >= ? AND k.state = 'exited' AND k.probe_count = 0 AND k.ev_valid = 1 AND k.rdap_at IS NULL
        ${excludeSeller ? 'AND NOT (k.seller_dep = 1 AND k.live = 1 AND k.eligible = 1)' : ''}
      ORDER BY k.exit_observed_day DESC, k.domain ASC
      LIMIT ?`).all(cutoff, limit).map(r => r.domain);
    const fetch = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?');
    return domains.map(d => fetch.get(d)).filter(Boolean);
  }
  // Before the keys are backfilled: the previous query, seller departures first.
  return db.prepare(`
    SELECT * FROM sale_watch_candidates
    WHERE state = 'exited'
      AND probe_count = 0
      AND exit_observed_day >= ?
      AND evidence_json IS NOT NULL
      AND json_extract(evidence_json, '$.discovery.rdap') IS NULL
    ORDER BY CASE WHEN json_extract(evidence_json, '$.discovery.movement.previousClass') = 'seller' THEN 0 ELSE 1 END,
      exit_observed_day DESC, domain ASC
    LIMIT ?
  `).all(cutoff, limit);
}

/**
 * Sweeps RDAP over every unprobed marketplace departure (see module
 * header). Never throws: a single domain's RDAP failure is recorded on the
 * row (as {error, checkedAt} under $.discovery.rdap, which also removes it
 * from the population on a future call) and counted in `errors`; the wave
 * continues for every other row.
 */
async function rdapSweep(db, {
  limit = DEFAULT_LIMIT,
  concurrency = DEFAULT_CONCURRENCY,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  sinceDays = DEFAULT_SINCE_DAYS,
  now,
  inspectRdap = defaultInspectRdap,
  windowDays = DEFAULT_WINDOW_DAYS,
  pacer,
  env = process.env,
  maxMs = DEFAULT_MAX_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  requeue = true,
  unreadLookahead = UNREAD_LOOKAHEAD_ROWS,
} = {}) {
  const startedAt = Date.now();
  const nowDate = now instanceof Date ? now : now ? new Date(now) : new Date();
  const nowIso = nowDate.toISOString();
  const today = isoDay(nowDate);

  const cap = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : DEFAULT_LIMIT;
  const keysReady = K.candidateKeysReady(db);
  const cutoffDay = dateMinusDays(today, sinceDays);
  // Failures stored as records before a failed read stopped counting as one.
  let requeued = null;
  if (keysReady && requeue) {
    try { requeued = requeueFailedRegistryReads(db, { cutoff: cutoffDay }); } catch (error) { requeued = { ran: false, error: String(error && error.message || error) }; }
    // Two long synchronous reads in a row would starve the wave's heartbeat timer.
    await new Promise(resolve => setImmediate(resolve));
  }
  // 1. Seller departures with no registry record: those a record can turn
  // into a sale first, then newest departure first. More than the read budget
  // is listed, so a registry that is resting does not empty the sweep.
  const unreadRows = keysReady && cap > 0 ? selectSellerUnread(db, { limit: Math.max(cap, Math.floor(Number(unreadLookahead)) || UNREAD_LOOKAHEAD_ROWS), cutoff: cutoffDay }) : [];
  unreadRows.sort((a, b) => a._rank - b._rank
    || (a.exit_observed_day === b.exit_observed_day ? 0 : (a.exit_observed_day < b.exit_observed_day ? 1 : -1))
    || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  const unreadBudget = Math.min(cap, unreadRows.length);
  const unreadNames = new Set(unreadRows.map(r => r.domain));
  // 2. Rechecks, oldest check first, in the room the unread rows leave.
  const recheckRows = keysReady && cap - unreadBudget > 0 ? selectSellerDepartures(db, {
    limit: cap,
    cutoff: cutoffDay,
    recheckBefore: new Date(nowDate.getTime() - recheckHours(env) * 3600000).toISOString(),
  }).filter(r => !unreadNames.has(r.domain)).map(r => ({ ...r, _recheck: true })) : [];
  // Never-checked departures inside the window always come first: the old lane
  // only takes room that would otherwise go to rechecks, a third at most.
  const oldRows = keysReady ? selectOldUncheckedSellers(db, { limit: Math.min(Math.floor(cap * OLD_UNCHECKED_SHARE), cap - unreadBudget), cutoff: cutoffDay }) : [];
  const sellerRows = [...unreadRows, ...recheckRows.slice(0, Math.max(0, cap - unreadBudget - oldRows.length))];
  const otherRows = selectUnprobedDepartures(db, { limit: Math.max(0, cap - Math.min(cap, sellerRows.length) - oldRows.length), sinceDays, today, excludeSeller: keysReady });
  const rows = [...unreadRows, ...oldRows, ...sellerRows.slice(unreadRows.length), ...otherRows];
  const scanned = rows.length;
  const sellerUnchecked = unreadRows.length;
  const deadline = startedAt + Math.max(0, Number(maxMs) || 0);

  let checked = 0;
  let transfers = 0;
  let pending = 0;
  let expirations = 0;
  let deferred = 0;
  let errors = 0;
  let failed = 0;
  let cooling = 0;
  let unread = 0;
  let rechecked = 0;
  let lastStart = 0;
  let resting = [];

  const updateEvidence = db.prepare(`
    UPDATE sale_watch_candidates
    SET evidence_json = json_set(json_remove(evidence_json, '$.discovery.rdapError', '$.discovery.rdapFailures', '$.discovery.rdapFailedAt'),
      '$.discovery.rdap', json(@rdap), '$.discovery.transferEvidence', json(@transferEvidence), '$.discovery.rdapCheckedAt', @lastObservedAt, '$.lastObservedAt', @lastObservedAt)
    WHERE domain = @domain
  `);
  // A failed read with no good record on file: the row stays unread (no
  // record, no check stamp), with the failure noted beside it.
  const markUnread = db.prepare(`
    UPDATE sale_watch_candidates
    SET evidence_json = json_set(json_remove(evidence_json, '$.discovery.rdap', '$.discovery.rdapCheckedAt'),
      '$.discovery.rdapError', @error, '$.discovery.rdapFailedAt', @checkedAt, '$.discovery.rdapFailures', @failures)
    WHERE domain = @domain
  `);
  // A failed recheck keeps the last good RDAP record; only the attempt is stamped.
  const stampAttempt = db.prepare(`
    UPDATE sale_watch_candidates
    SET evidence_json = json_set(evidence_json, '$.discovery.rdapCheckedAt', @checkedAt, '$.discovery.rdapError', @error)
    WHERE domain = @domain
  `);
  const promoteRow = db.prepare(`UPDATE sale_watch_candidates SET next_probe_at = @nextProbeAt, probe_priority = 1 WHERE domain = @domain`);
  const parkExpiration = db.prepare(`UPDATE sale_watch_candidates SET state = 'parked-watch', outcome = 'expiration', next_probe_at = @nextProbeAt, probe_priority = 5 WHERE domain = @domain`);
  const deferBulk = db.prepare(`UPDATE sale_watch_candidates SET next_probe_at = @nextProbeAt, probe_priority = 4 WHERE domain = @domain`);

  const fetchRow = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?');
  const runOne = async (listed) => {
    // The sweep's read budget and its clock: what is left keeps its place for the next sweep.
    if (checked >= cap || Date.now() >= deadline) return;
    let row = listed;
    if (listed._lazy) {
      const full = fetchRow.get(listed.domain);
      if (!full) return;
      row = { ...full, _seller: true, _unread: true };
    }
    const waitMs = Math.max(0, minIntervalMs - (Date.now() - lastStart));
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    lastStart = Date.now();

    if (checked >= cap || Date.now() >= deadline) return;
    let rdap;
    try {
      rdap = await inspectRdap(row.domain);
    } catch (error) {
      rdap = { error: error.message, checkedAt: new Date().toISOString() };
    }
    if (!rdap || typeof rdap !== 'object') rdap = { error: 'invalid rdap result', checkedAt: new Date().toISOString() };
    // The registry is resting after a 429 and was not asked: nothing is
    // written and no read is spent. The row is tried again below.
    if (rdap.cooling) {
      cooling += 1;
      resting.push({ row: listed, retryAt: Date.parse(rdap.retryAt) || 0 });
      return;
    }
    checked += 1;
    if (row._unread) unread += 1;
    if (row._recheck) rechecked += 1;
    if (rdap.error) errors += 1;

    const checkedAt = rdap.checkedAt || new Date().toISOString();
    let evidence = null;
    try { evidence = JSON.parse(row.evidence_json); } catch (_) { evidence = null; }
    const priorRdap = evidence?.discovery?.rdap && !evidence.discovery.rdap.error ? evidence.discovery.rdap : null;
    const priorTransfer = evidence?.discovery?.transferEvidence || {};
    // A stored "not registered" answer is a record too: a later timeout does not erase it.
    const priorNotFound = evidence?.discovery?.rdap && evidence.discovery.rdap.error && isNotFound(evidence.discovery.rdap);
    if (rdap.error && (priorRdap || (priorNotFound && !isNotFound(rdap)))) {
      stampAttempt.run({ checkedAt, error: String(rdap.error), domain: row.domain });
      return;
    }
    if (rdap.error && !isNotFound(rdap)) {
      const failures = (Number(evidence?.discovery?.rdapFailures) || 0) + 1;
      if (evidence && failures < MAX_UNREAD_FAILURES) {
        failed += 1;
        markUnread.run({ error: String(rdap.error).slice(0, 200), checkedAt, failures, domain: row.domain });
        return;
      }
    }
    const transferEvidence = {
      transferAt: rdap.transferAt || priorTransfer.transferAt || null,
      pendingTransfer: !!rdap.pendingTransfer,
      registrarChanged: priorTransfer.registrarChanged === true,
      observedAt: checkedAt,
      toRegistrar: rdap.registrar || null,
    };

    updateEvidence.run({
      rdap: JSON.stringify(rdap),
      transferEvidence: JSON.stringify(transferEvidence),
      lastObservedAt: checkedAt,
      domain: row.domain,
    });
    recordObservation(db, row.domain, checkedAt, 'rdap', rdap);

    if (rdap.error) return;

    const exitDay = row.exit_observed_day;
    const transferDay = isoDay(rdap.transferAt);
    // A sale's transfer can land days after a seller departure: the recheck
    // window for those rows runs to the end of the sinceDays follow-up.
    const afterDays = row._seller ? Math.max(3, sinceDays) : 3;
    const datedTransferNear = !!(transferDay && exitDay
      && transferDay >= dateMinusDays(exitDay, windowDays)
      && transferDay <= datePlusDays(exitDay, afterDays));
    const pendingFlag = rdap.pendingTransfer === true;
    const probed = Number(row.probe_count) > 0;

    if (datedTransferNear || pendingFlag) {
      if (datedTransferNear) transfers += 1;
      if (pendingFlag) pending += 1;
      // A probed row is re-promoted only for new transfer evidence.
      const fresh = !probed || (datedTransferNear && rdap.transferAt !== priorRdap?.transferAt)
        || (pendingFlag && priorRdap?.pendingTransfer !== true);
      if (fresh) promoteRow.run({ nextProbeAt: nowIso, domain: row.domain });
      return;
    }

    if (probed) return;

    if (isExpirationStatus(rdap)) {
      expirations += 1;
      parkExpiration.run({ nextProbeAt: new Date(nowDate.getTime() + 45 * 86400000).toISOString(), domain: row.domain });
      return;
    }

    const cohortSize = Number(evidence?.discovery?.movement?.cohortSize || 0);
    // A seller departure is never deferred: it keeps its first probe this wave.
    if (cohortSize >= BULK_COHORT_SIZE && !row._seller) {
      deferred += 1;
      deferBulk.run({ nextProbeAt: datePlusDays(exitDay, 14), domain: row.domain });
      return;
    }
    // Small, non-bulk cohorts with no transfer or expiration evidence keep
    // their existing next_probe_at/probe_priority — the wave already has
    // them queued.
  };

  // Registries with a TLD pace policy (DOMAINSCOUT_RDAP_TLD_PACE, default .si)
  // run in their own paced lane; every other registry keeps full concurrency.
  await mapLimitPaced(rows, concurrency, runOne, { env, ...(pacer ? { pacer } : {}) });
  // Rows whose registry was resting: asked again once the rest is over, for
  // as long as the sweep has reads and time left.
  let rounds = 0;
  while (resting.length && checked < cap && rounds < 8) {
    const waitUntil = Math.min(...resting.map(d => d.retryAt || 0));
    if (!(waitUntil < deadline)) break;
    const waitMs = waitUntil - Date.now();
    if (waitMs > 0) await sleep(waitMs + 250);
    const again = resting.map(d => d.row);
    resting = [];
    rounds += 1;
    await mapLimitPaced(again, concurrency, runOne, { env, ...(pacer ? { pacer } : {}) });
  }

  return {
    scanned,
    checked,
    seller: sellerRows.length,
    sellerOldUnchecked: oldRows.length,
    sellerUnchecked,
    sellerUnreadFirst: unreadRows.filter(r => r._rank === 0).length,
    sellerUnreadChecked: unread,
    sellerRechecked: rechecked,
    failedUnread: failed,
    cooling: resting.length,
    coolingSkips: cooling,
    requeued,
    transfers,
    pending,
    expirations,
    deferred,
    errors,
    ms: Date.now() - startedAt,
  };
}

function priorRdapOf(row) {
  try { return JSON.parse(row.evidence_json)?.discovery?.rdap || null; } catch (_) { return null; }
}

module.exports = { requeueFailedRead, rdapSweep, selectUnprobedDepartures, selectSellerDepartures, selectSellerUnread, selectOldUncheckedSellers, requeueFailedRegistryReads, destinationRank, MAX_UNREAD_FAILURES, META_REQUEUE, OLD_UNCHECKED_SHARE, isExpirationStatus, SELLER_RECHECK_HOURS };
