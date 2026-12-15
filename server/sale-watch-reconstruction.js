'use strict';

/**
 * Stage 1 of the Sale Watch live-sales reconstruction: persist the entire
 * for-sale universe DomainScout already tracks (godaddy-auction +
 * godaddy-closeout, ~920k rows) once per day, diff day-over-day, and queue
 * every domain that EXITED the universe as a reconstruction candidate for
 * stage 2 (adjudication probes).
 *
 * Pure/injectable in the style of server/nrd-importer.js: every side-effecting
 * dependency (enumerate, freeDiskMb) is overridable via opts for deterministic
 * tests. Orchestrators never throw. [SaleWatchRecon] log prefix throughout.
 *
 * Stage 3 adds a zone-wide universe source: the CZDS .com zone file carries
 * the NS records of every delegated .com name, so server/zone-ns-universe.js
 * is unioned in here (behind DOMAINSCOUT_ZONE_NS_UNIVERSE_ENABLED) alongside
 * the provider (GoDaddy) scan, with per-source counts persisted for audit.
 */

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const child_process = require('child_process');
const { Worker } = require('worker_threads');
const { freeDiskMb } = require('./nrd-importer');
const { ensureZoneNsUniverseSchema } = require('./zone-ns-universe');
const { SUFFIX_WEIGHTS, signalWeight, SIGNAL_POLICY_NOTE } = require('./domain-signal-policy');
const { delegationEvidence } = require('./sale-watch-dns');
const { isHostDefaultTitle } = require('./website-content-quality');
const { PROBE_CLIENT_VERSION } = require('./sale-watch-discovery');
const {
  STATIC_PLATFORM_HOSTS,
  buildPlatformMatcher,
  nsSetKey,
  registrableNsDomain,
  isLearnedPlatformCohort,
  learnedPlatformDecision,
  destinationLabel,
  isExpiryDestination,
  LEARNED_PLATFORM_TRAILING_DAYS,
  LEARNED_PLATFORM_DAILY_THRESHOLD,
} = require('./nameserver-classes');
// Apply the owner policy before SQL limits; retained observations remain untouched.
const ELIGIBLE_SIGNAL_SQL = Object.entries(SUFFIX_WEIGHTS).filter(([, weight]) => weight === 0)
  .map(([suffix]) => `lower(domain) NOT LIKE '%.${suffix.replace(/'/g, "''")}'`).join(' AND ') || '1';
const eligibleSignal = domain => signalWeight(String(domain || '').replace(/\.$/, '').split('.').at(-1)) > 0;
const DEPARTURE_DATE_SQL = "COALESCE(NULLIF(json_extract(evidence_json,'$.reportDate'),''),exit_observed_day,'')";
// Mirrors server/sale-watch-evidence.js's evidenceRank() ordering exactly.
const EVIDENCE_RANK_SQL = `CASE json_extract(evidence_json,'$.classification')
    WHEN 'likely-sale' THEN 0 WHEN 'transferred-and-built' THEN 1 WHEN 'acquisition-candidate' THEN 2
    WHEN 'transfer-in-progress' THEN 3 WHEN 'transfer-completed' THEN 4 WHEN 'seller-departure' THEN 5
    WHEN 'reported-sale' THEN 6 ELSE 7 END`;
const DEPARTURE_ORDER_SQL = `${DEPARTURE_DATE_SQL} DESC, ${EVIDENCE_RANK_SQL} ASC, length(domain) ASC, domain ASC`;
// Alpha view: only buyer-built classifications, on a clean all-lowercase-letters
// label of sane length -- the SQL-side half of isAlphaEntry's name-tier gate.
const ALPHA_PREFILTER_SQL = `json_extract(evidence_json,'$.classification') IN ('likely-sale','acquisition-candidate','transferred-and-built')
    AND substr(domain,1,instr(domain,'.')-1) NOT GLOB '*[^a-z]*'
    AND length(substr(domain,1,instr(domain,'.')-1)) BETWEEN 3 AND 14`;
// A necessary (not sufficient) evidence gate. The full adjudicator still decides.
// SQLite maintains this small partial index whenever probe evidence changes.
const STRONG_EVIDENCE_SQL = `(json_extract(evidence_json,'$.discovery.buyerUse')=1
  OR json_extract(evidence_json,'$.discovery.rdap.pendingTransfer')=1
  OR json_extract(evidence_json,'$.discovery.rdap.transferAt') IS NOT NULL
  OR json_extract(evidence_json,'$.discovery.transferEvidence.registrarChanged')=1
  OR lower(json_extract(evidence_json,'$.discovery.rdap.statuses')) LIKE '%pending%'
  OR lower(json_extract(evidence_json,'$.discovery.rdap.events')) LIKE '%transfer%')`;


const DEFAULT_MAX_EXITS_PER_DAY = 25000;
// A live, never-probed row whose first probe is scheduled later than 24 h
// after its departure day. `c.` is the row alias (the trigger swaps in new.).
const FIRST_PROBE_LATE_SQL = `c.probe_count = 0 AND c.exit_observed_day IS NOT NULL AND c.exit_observed_day <> ''
  AND c.state IN ('exited','probing','parked-watch','detected','transferring')
  AND c.next_probe_at IS NOT NULL AND c.next_probe_at > date(c.exit_observed_day, '+1 day')`;
// Rows whose persisted probe_priority predates the first-probe scale.
const STALE_PRIORITY_SQL = `(c.probe_priority IS NULL
  OR (c.probe_count = 0 AND c.probe_priority BETWEEN -1 AND 5 AND c.next_probe_at IS NOT NULL
    AND c.state IN ('exited','probing','parked-watch','detected','transferring')))`;
const DEFAULT_UNIVERSE_KEEP_DAYS = 14;
const DEFAULT_ENUMERATE_STREAMS = ['godaddy-auction', 'godaddy-closeout'];
const DEFAULT_SCAN_LIMIT = 5000;
const DEFAULT_ZONE_NS_UNIVERSE_TIMEOUT_MS = 90 * 60 * 1000;
// Rows are re-queued for probing only once adjudication has finished; these
// are the terminal states Stage 2 leaves behind.
const TERMINAL_CANDIDATE_STATES = new Set(['resolved', 'abandoned', 'expired']);

/**
 * Creates (IF NOT EXISTS) the tables Stage 1/3 own. Idempotent — safe to
 * call on every use.
 */
function ensureReconstructionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sale_watch_observations (
      domain TEXT NOT NULL, observed_at TEXT NOT NULL, kind TEXT NOT NULL,
      digest TEXT NOT NULL, evidence_json TEXT NOT NULL,
      PRIMARY KEY (domain, digest)
    );
    CREATE INDEX IF NOT EXISTS sale_watch_observations_domain_date ON sale_watch_observations(domain, observed_at);
    CREATE TABLE IF NOT EXISTS sale_watch_movement_imports (
      day TEXT PRIMARY KEY, source_signature TEXT NOT NULL, imported_at TEXT NOT NULL,
      departures INTEGER NOT NULL, queued INTEGER NOT NULL, summary_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sale_watch_candidates (
      domain TEXT PRIMARY KEY,
      first_seen_day TEXT,
      last_seen_day TEXT,
      last_stream TEXT,
      last_price REAL,
      exit_observed_day TEXT,
      state TEXT NOT NULL DEFAULT 'exited',
      next_probe_at TEXT,
      probe_count INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      outcome_tier TEXT,
      evidence_json TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sale_watch_candidates_state_probe
      ON sale_watch_candidates (state, next_probe_at);
    CREATE INDEX IF NOT EXISTS idx_sale_watch_candidates_exit_day
      ON sale_watch_candidates (exit_observed_day);

    CREATE TABLE IF NOT EXISTS sale_watch_universe_days (
      day TEXT PRIMARY KEY,
      domain_count INTEGER,
      file_path TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sale_watch_universe_sources (
      day TEXT NOT NULL,
      source TEXT NOT NULL,
      count INTEGER,
      created_at TEXT,
      PRIMARY KEY (day, source)
    );

    CREATE TABLE IF NOT EXISTS sale_watch_learned_platform_days (
      ns_key TEXT NOT NULL,
      day TEXT NOT NULL,
      registrable_ns_domain TEXT,
      count INTEGER NOT NULL DEFAULT 0,
      first_seen_day TEXT,
      PRIMARY KEY (ns_key, day)
    );
    CREATE INDEX IF NOT EXISTS idx_sale_watch_learned_platform_days_key ON sale_watch_learned_platform_days(ns_key, day);

    CREATE TABLE IF NOT EXISTS sale_watch_wave_runs (
      id INTEGER PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      stage TEXT,
      summary_json TEXT,
      reason TEXT
    );

    CREATE TABLE IF NOT EXISTS sale_watch_reprobe_days (
      day TEXT PRIMARY KEY,
      requeued INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
  `);
  // v2: departure order now sorts by evidence rank (mirrors evidenceRank())
  // ahead of domain, so alpha/focus views surface strongest evidence first
  // within a day. Old (pre-rank) partial indexes are dropped for good.
  db.exec(`DROP INDEX IF EXISTS idx_sale_watch_departure;
    DROP INDEX IF EXISTS idx_sale_watch_strong_departure;
    CREATE INDEX IF NOT EXISTS idx_sale_watch_departure_v2 ON sale_watch_candidates (${DEPARTURE_ORDER_SQL}) WHERE evidence_json IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_sale_watch_strong_departure_v2 ON sale_watch_candidates (${DEPARTURE_ORDER_SQL}) WHERE evidence_json IS NOT NULL AND ${STRONG_EVIDENCE_SQL};`);
  const candidateColumns = db.prepare('PRAGMA table_info(sale_watch_candidates)').all();
  if (!candidateColumns.some((col) => col.name === 'probe_priority')) {
    db.exec('ALTER TABLE sale_watch_candidates ADD COLUMN probe_priority INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_sale_watch_priority ON sale_watch_candidates (probe_priority, next_probe_at)');
  // Rescored platform/expiry exclusions are counted per window by the tape reader.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sale_watch_outcome ON sale_watch_candidates (outcome) WHERE outcome IS NOT NULL');
  // Drop the short-lived first-probe-due triggers if an earlier build made them.
  db.exec('DROP TRIGGER IF EXISTS sale_watch_first_probe_due_ai; DROP TRIGGER IF EXISTS sale_watch_first_probe_due_au;');
  // Stored ledger assessments: tables, (view, reportDate, evidenceRank) key and
  // the dirty-marking triggers, present from boot so no evidence change is missed.
  require('./sale-watch-assessments').ensureAssessmentSchema(db);
  // Narrow trigger-maintained selection keys (due / high-signal indexes).
  // Constant time: creates an empty table + triggers; the pre-existing rows
  // are backfilled off-main by the indexer worker (backfillCandidateKeys).
  require('./sale-watch-candidate-keys').ensureCandidateKeysSchema(db);
  // Revive previously terminal heuristic detections once: they need continued observation.
  db.prepare("UPDATE sale_watch_candidates SET next_probe_at = date('now') WHERE state = 'detected' AND next_probe_at IS NULL").run();
  // Buyer-meaningful search column + FTS5 index (server/sale-watch-search.js).
  // Created here because this function only ever runs on writable handles.
  require('./sale-watch-search').ensureSearchSchema(db);
}

function recordObservation(db, domain, observedAt, kind, evidence) {
  const serialized = JSON.stringify(evidence);
  const digest = crypto.createHash('sha256').update(kind + serialized).digest('hex');
  db.prepare('INSERT OR IGNORE INTO sale_watch_observations(domain,observed_at,kind,digest,evidence_json) VALUES(?,?,?,?,?)').run(domain,observedAt,kind,digest,serialized);
  // Keep a bounded, dated history per domain. Movement chronology is retained independently.
  db.prepare(`DELETE FROM sale_watch_observations WHERE domain=? AND kind='probe' AND digest NOT IN
    (SELECT digest FROM sale_watch_observations WHERE domain=? AND kind='probe' ORDER BY observed_at DESC LIMIT 40)`).run(domain,domain);
}

// Small-transaction writers shared by wave stages: commit at most `size`
// items per transaction so the index worker's reassessment and HTTP readers
// get the WAL write lock between commits (2026-11-07: one per-day cohort
// transaction could span every departure of a three-day backlog).
const WAVE_WRITE_CHUNK = 500;
function chunkedWrite(db, items, fn, size = WAVE_WRITE_CHUNK) {
  const list = Array.isArray(items) ? items : [...items];
  const txn = db.transaction(chunk => { for (const item of chunk) fn(item); });
  let chunks = 0;
  for (let i = 0; i < list.length; i += size) { txn(list.slice(i, i + size)); chunks += 1; }
  return chunks;
}
async function chunkedWriteAsync(db, items, fn, size = WAVE_WRITE_CHUNK) {
  const list = Array.isArray(items) ? items : [...items];
  const txn = db.transaction(chunk => { for (const item of chunk) fn(item); });
  let chunks = 0;
  for (let i = 0; i < list.length; i += size) {
    txn(list.slice(i, i + size)); chunks += 1;
    if (i + size < list.length) await new Promise(resolve => setImmediate(resolve));
  }
  return chunks;
}

// ── Admission of one seller departure (shared by the movement import and the
// ledger's shared-DNS re-admission, server/sale-watch-ledger.js) ───────────
/** The candidate upsert of a movement departure; `stream` is the row's last_stream. */
function movementUpsertSql(stream = 'zone-seller-departure') {
  if (!/^[a-z-]+$/.test(stream)) throw new Error('movementUpsertSql: invalid stream');
  return `INSERT INTO sale_watch_candidates(domain,first_seen_day,last_seen_day,last_stream,exit_observed_day,state,next_probe_at,probe_count,probe_priority,evidence_json,updated_at)
      VALUES(@domain,@before,@day,'${stream}',@day,'exited',@day,0,@probePriority,@evidence,@observed)
      ON CONFLICT(domain) DO UPDATE SET last_seen_day=MAX(COALESCE(sale_watch_candidates.last_seen_day,''),excluded.last_seen_day),
      last_stream=CASE WHEN excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN excluded.last_stream ELSE sale_watch_candidates.last_stream END,
      search_text=CASE WHEN sale_watch_candidates.evidence_json IS NULL OR excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN NULL ELSE sale_watch_candidates.search_text END,
      evidence_json=CASE WHEN sale_watch_candidates.evidence_json IS NULL OR excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN excluded.evidence_json ELSE sale_watch_candidates.evidence_json END,
      probe_priority=CASE WHEN sale_watch_candidates.evidence_json IS NULL OR excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN excluded.probe_priority ELSE sale_watch_candidates.probe_priority END,
      next_probe_at=CASE WHEN sale_watch_candidates.next_probe_at IS NULL OR excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN excluded.next_probe_at
        WHEN sale_watch_candidates.probe_count=0 AND sale_watch_candidates.next_probe_at>date(COALESCE(NULLIF(sale_watch_candidates.exit_observed_day,''),excluded.exit_observed_day),'+1 day') THEN COALESCE(NULLIF(sale_watch_candidates.exit_observed_day,''),excluded.next_probe_at)
        ELSE sale_watch_candidates.next_probe_at END,
      state=CASE WHEN excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN 'exited' ELSE sale_watch_candidates.state END,
      updated_at=CASE WHEN excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN excluded.updated_at ELSE sale_watch_candidates.updated_at END,
      outcome=CASE WHEN excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN NULL ELSE sale_watch_candidates.outcome END,
      outcome_tier=CASE WHEN excluded.exit_observed_day>COALESCE(sale_watch_candidates.exit_observed_day,'') THEN NULL ELSE sale_watch_candidates.outcome_tier END,
      exit_observed_day=MAX(COALESCE(sale_watch_candidates.exit_observed_day,''),excluded.exit_observed_day)`;
}
/** The movement record a tape departure row stores in its candidate's evidence. */
function movementRecord(row, day, prevDay) {
  return {kind:row.kind||'changed',day,prevDay:prevDay||dateMinusDays(day,1),previousNameservers:row.prev_ns||[],currentNameservers:row.today_ns||[],previousProvider:row.prev_provider||null,currentProvider:row.today_provider||null,previousClass:row.prev_class,currentClass:row.today_class,destinationProbe:row.probe||null,source:'daily-zone-delegation-diff',sourceUrl:`/api/universe/ns-movement?day=${day}&q=${encodeURIComponent(row.domain)}`};
}
/** The first evidence of an admitted departure (no probe, no RDAP yet). */
function initialMovementEvidence(row, movement, day, discoveryExtra = null) {
  return {domain:row.domain,tier:'suspected',sellerNameservers:movement.previousNameservers,buyerNameservers:movement.currentNameservers,reportDate:day,venue:movement.previousProvider,discovery:{movement,structurallyMoved:true,departureDate:day,...(discoveryExtra||{})}};
}

async function ingestMovementCandidates(db, { directory = process.env.DOMAINSCOUT_UNIVERSE_DIR || path.join(os.homedir(),'DomainScout','universe','work'), maxDays = 7, indexSearch = true } = {}) {
  let days;
  try { days = fs.readdirSync(directory).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-maxDays); }
  catch(error) { if(error.code==='ENOENT') return { available:false, queued:0 }; throw error; }
  let queued = 0;
  let followUps = 0;
  let refined = 0;
  const LIVE_MOVEMENT_STATES = new Set(['exited','probing','parked-watch','detected','transferring']);
  for (const day of days) {
    // The CZDS tape and every observed-zone fragment for the day share one
    // import receipt. A CZDS-only day keeps the historical signature format so
    // already-imported days are not re-ingested.
    const tapes = require('./universe-lane').dayMovementTapes(directory, day);
    if (!tapes.length) continue;
    const signature = tapes.length === 1 && tapes[0].source === 'czds'
      ? `${tapes[0].size}:${tapes[0].mtimeMs}`
      : tapes.map(t => `${t.source}=${t.size}:${t.mtimeMs}`).join('|');
    if(db.prepare('SELECT source_signature FROM sale_watch_movement_imports WHERE day=?').get(day)?.source_signature===signature)continue;
    const tapeSummaries = tapes.map(t => ({ ...t, summary: JSON.parse(fs.readFileSync(t.summaryPath,'utf8')) }));
    const czdsSummary = tapeSummaries.find(t => t.source === 'czds')?.summary || null;
    const summary = { ...(czdsSummary || {}), prevDay: czdsSummary?.prevDay || tapeSummaries[0].summary.prevDay || null, zones: 0, departures: 0, totals: {} };
    for (const t of tapeSummaries) {
      summary.zones += Number(t.summary.zones) || 0;
      summary.departures += Number(t.summary.departures) || 0;
      for (const [k, v] of Object.entries(t.summary.totals || {})) summary.totals[k] = (summary.totals[k] || 0) + (Number(v) || 0);
    }
    if (tapeSummaries.some(t => t.source !== 'czds')) summary.observedZones = tapeSummaries.filter(t => t.source !== 'czds').map(t => t.tld);

    // PASS 1: count destination cohorts across every departure before admitting
    // any candidate. Keep only aggregate counts, not the whole raw tape: ordinary
    // NS changes can span millions of rows even when seller departures are few.
    const dailyNsKeyCounts = new Map();
    for (const tapeInfo of tapeSummaries) {
      const firstPassLines = readline.createInterface({ input: fs.createReadStream(tapeInfo.tape), crlfDelay: Infinity });
      for await (const line of firstPassLines) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!row.domain) continue;
        const isDeparture = (row.selection==='departures'||row.kind==='dropped') && ['seller','parking'].includes(row.prev_class) && Array.isArray(row.prev_ns);
        if (isDeparture) {
          const nsKey = nsSetKey(row.today_ns||[]);
          if (nsKey) dailyNsKeyCounts.set(nsKey, (dailyNsKeyCounts.get(nsKey)||0) + 1);
        }
      }
    }

    // Trailing (prior LEARNED_PLATFORM_TRAILING_DAYS days, excluding today)
    // departure counts per nsKey, from the small learned-platform-day table
    // persisted below -- never a network lookup, never today's own count.
    const trailingStart = dateMinusDays(day, LEARNED_PLATFORM_TRAILING_DAYS);
    const trailingStmt = db.prepare('SELECT SUM(count) AS c FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day >= ? AND day < ?');
    const learnedPlatformKeys = new Set();
    // Shared DNS (registrar default, hosting / CDN) is never a platform by
    // volume alone: learnedPlatformDecision is the one rule (nameserver-classes).
    for (const [nsKey, dailyCount] of dailyNsKeyCounts) {
      const trailingCount = trailingStmt.get(nsKey, trailingStart, day)?.c || 0;
      if (learnedPlatformDecision(nsKey, { dailyCount, trailingCount }).learned) learnedPlatformKeys.add(nsKey);
    }

    // Persist today's per-nsKey departure counts for FUTURE days' trailing
    // sums, regardless of whether today's volume alone crossed the threshold.
    const upsertLearnedDay = db.prepare(`
      INSERT INTO sale_watch_learned_platform_days (ns_key, day, registrable_ns_domain, count, first_seen_day)
      VALUES (@nsKey, @day, @registrableNsDomain, @count, @day)
      ON CONFLICT(ns_key, day) DO UPDATE SET count = excluded.count, registrable_ns_domain = excluded.registrable_ns_domain
    `);
    await chunkedWriteAsync(db, dailyNsKeyCounts, ([nsKey, count]) => {
      upsertLearnedDay.run({ nsKey, day, registrableNsDomain: registrableNsDomain(nsKey.split(',')[0]), count });
    });

    const platformMatcher = buildPlatformMatcher();
    const platformExcludedByKey = new Map(); // nsKey -> { count, provider }
    // The ledger (server/sale-watch-ledger.js) keeps every seller departure:
    // the ones this import does not admit as candidates are recorded here,
    // in the same transaction, as 'moved' (platform) or 'expired' (expiry host).
    const saleLedger = require('./sale-watch-ledger');
    let ledgerReady = false;
    try { saleLedger.ensureLedgerSchema(db); ledgerReady = true; } catch (error) { console.warn(`[SaleWatchLedger] schema unavailable during import: ${error.message}`); }

    let departures=0, dayQueued=0, excludedByPolicy=0, dayFollowUps=0, dayRefined=0;
    let platformExcluded=0, expiryExcluded=0, sharedAdmitted=0, readmitted=0;
    const cohorts=new Map();
    const allCohorts=new Map();
    const followUpCohorts=new Map();
    const upsert=db.prepare(movementUpsertSql('zone-seller-departure'));
    // A name that departs again keeps the row of its earlier departure: the
    // stored assessment lets go of it here, so its next write starts a new row.
    let unlinkEarlier=null;
    try { unlinkEarlier=db.prepare('UPDATE sale_watch_assessments SET ledger_id=NULL WHERE domain=@domain AND ledger_id IS NOT NULL AND ledger_id<@dayLo'); } catch (_) { unlinkEarlier=null; }
    const dayLo=(saleLedger.dayNumber(day)||0)*saleLedger.DAY_SPAN;
    const followSelect=db.prepare('SELECT state, evidence_json FROM sale_watch_candidates WHERE domain=?');
    const followUpdate=db.prepare(`UPDATE sale_watch_candidates SET
      evidence_json=json_set(evidence_json,'$.buyerNameservers',json(@todayNs),'$.discovery.movement',json(@movement),'$.discovery.followUpMovement',json('true')),
      search_text=NULL,
      next_probe_at=@day,
      state=@state
      WHERE domain=@domain`);
    // Day-refinement path (see CHANGE 1 above upsert): a daily tape or RDAP-sourced
    // row for the SAME domain arriving with an earlier day than the stored
    // exit_observed_day, when that earlier day falls inside the stored evidence's
    // own recovered multi-day movement window (prevDay, day], is not a new
    // departure -- it is the true day for the departure already on file. Only the
    // day-bearing fields are rewritten; state/next_probe_at/probe_count/outcome
    // are left exactly as the adjudicator last set them.
    const existingExitSelect=db.prepare('SELECT exit_observed_day, evidence_json FROM sale_watch_candidates WHERE domain=?');
    const refineUpdate=db.prepare(`UPDATE sale_watch_candidates SET
      exit_observed_day=@day,
      search_text=NULL,
      evidence_json=json_set(evidence_json,'$.reportDate',@day,'$.discovery.departureDate',@day,'$.discovery.movement.day',@day,'$.discovery.movement.prevDay',@prevDay,'$.discovery.movement.refinedFrom',@oldDay)
      WHERE domain=@domain`);
    const save=db.transaction(batch=>{for(const item of batch){
      const row=item.row;
      const todayKey=(row.today_ns||[]).slice().sort().join(',');
      if(todayKey)allCohorts.set(todayKey,(allCohorts.get(todayKey)||0)+1);
      if(item.type==='departure'){
        departures++;
        const nsKey = nsSetKey(row.today_ns||[]);
        const staticMatch = platformMatcher(row.today_ns||[]);
        const isLearned = nsKey && learnedPlatformKeys.has(nsKey);
        if (staticMatch.isPlatform || isLearned) {
          platformExcluded++;
          const label = staticMatch.isPlatform ? staticMatch.provider : registrableNsDomain(nsKey.split(',')[0]);
          const entry = platformExcludedByKey.get(nsKey) || { count: 0, provider: label };
          entry.count += 1;
          platformExcludedByKey.set(nsKey, entry);
          // An expiry or redemption host is 'expired' in the ledger even where the platform table also lists it.
          if (ledgerReady) { const lapsed = isExpiryDestination(row.today_ns||[]); saleLedger.recordImportDeparture(db, lapsed.isExpiry ? { domain: row.domain, day, verdict: 'expired', classification: 'expiration', dest: lapsed.provider || label } : { domain: row.domain, day, verdict: 'moved', classification: 'platform-destination', dest: label }); }
          continue;
        }
        const expiryMatch = isExpiryDestination(row.today_ns||[]);
        if (expiryMatch.isExpiry) {
          expiryExcluded++;
          if (ledgerReady) saleLedger.recordImportDeparture(db, { domain: row.domain, day, verdict: 'expired', classification: 'expiration', dest: expiryMatch.provider || null });
          continue;
        }
        if(!eligibleSignal(row.domain)){excludedByPolicy++;continue;}
        const movement=movementRecord(row,day,item.prevDay||summary.prevDay);
        const existingExit=existingExitSelect.get(row.domain);
        let existingMovement=null;
        if(existingExit?.evidence_json){try{existingMovement=JSON.parse(existingExit.evidence_json)?.discovery?.movement||null;}catch(_){existingMovement=null;}}
        const isDayRefinement=!!(existingExit?.exit_observed_day && day<existingExit.exit_observed_day && existingMovement?.prevDay && existingMovement?.day && existingMovement.prevDay<day && day<=existingMovement.day);
        if(isDayRefinement){
          refineUpdate.run({domain:row.domain,day,prevDay:movement.prevDay,oldDay:existingExit.exit_observed_day});
          recordObservation(db,row.domain,day+'T00:00:00Z','movement',movement);dayRefined++;
          continue;
        }
        const cohortKey=(movement.currentNameservers||[]).slice().sort().join(',');
        if(cohortKey){if(!cohorts.has(cohortKey))cohorts.set(cohortKey,[]);cohorts.get(cohortKey).push(row.domain);}
        // Shared DNS that the volume rule alone would have called a platform:
        // admitted, and counted so the import summary shows the class.
        if (nsKey && (dailyNsKeyCounts.get(nsKey)||0) >= LEARNED_PLATFORM_DAILY_THRESHOLD && learnedPlatformDecision(nsKey,{dailyCount:dailyNsKeyCounts.get(nsKey)}).shared) sharedAdmitted++;
        const initial=initialMovementEvidence(row,movement,day);
        const superseded=!!(existingExit?.exit_observed_day && existingExit.exit_observed_day>day);
        if (ledgerReady && unlinkEarlier && !superseded) { try { unlinkEarlier.run({domain:row.domain,dayLo}); } catch (_) { /* no stored-assessment table on this handle */ } }
        upsert.run({domain:row.domain,before:movement.prevDay,day,evidence:JSON.stringify(initial),observed:new Date().toISOString(),probePriority:movementProbePriority(initial,'exited',{probeCount:0,domain:row.domain})});
        // The ledger holds the departure from this moment: 'unknown', waiting
        // for the assessment, with its destination. A row an older rule filed
        // as 'moved' for the same day is replaced.
        if (ledgerReady) { const recorded=saleLedger.recordAdmittedDeparture(db,{domain:row.domain,day,dest:destinationLabel(row.today_ns||[]),settled:superseded}); if (recorded.readmitted) readmitted++; }
        recordObservation(db,row.domain,day+'T00:00:00Z','movement',movement);dayQueued++;
      } else {
        const existing=followSelect.get(row.domain);
        if(!existing||!LIVE_MOVEMENT_STATES.has(existing.state))continue;
        const movement={day,prevDay:item.prevDay||summary.prevDay||dateMinusDays(day,1),previousNameservers:row.prev_ns||[],currentNameservers:row.today_ns||[],previousProvider:row.prev_provider||null,currentProvider:row.today_provider||null,previousClass:row.prev_class,currentClass:row.today_class,destinationProbe:row.probe||null,source:'daily-zone-delegation-diff',sourceUrl:`/api/universe/ns-movement?day=${day}&q=${encodeURIComponent(row.domain)}`,hop:'follow-up',selection:row.selection};
        const newState=(existing.state==='parked-watch'||existing.state==='probing')?'exited':existing.state;
        followUpdate.run({todayNs:JSON.stringify(row.today_ns||[]),movement:JSON.stringify(movement),day,state:newState,domain:row.domain});
        recordObservation(db,row.domain,day+'T00:00:00Z','movement',movement);
        if(todayKey){if(!followUpCohorts.has(todayKey))followUpCohorts.set(todayKey,[]);followUpCohorts.get(todayKey).push(row.domain);}
        dayFollowUps++;
      }
    }});
    // PASS 2: preserve tape order and import every row in bounded transactions.
    // The batch size limits memory/lock duration, never the number imported.
    for (const tapeInfo of tapeSummaries) {
      const lines = readline.createInterface({ input: fs.createReadStream(tapeInfo.tape), crlfDelay: Infinity });
      let batch = [];
      for await (const line of lines) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!row.domain) continue;
        const isDeparture = (row.selection === 'departures'||row.kind === 'dropped') && ['seller', 'parking'].includes(row.prev_class) && Array.isArray(row.prev_ns);
        batch.push({ type: isDeparture ? 'departure' : 'followUp', row, prevDay: tapeInfo.summary.prevDay || null });
        if (batch.length === 250) { save(batch); batch = []; }
      }
      if (batch.length) save(batch);
    }
    const cohortUpdate=db.prepare("UPDATE sale_watch_candidates SET evidence_json=json_set(evidence_json,'$.discovery.movement.cohortSize',?) WHERE domain=? AND exit_observed_day=?");
    const cohortMembers=[];for(const domains of cohorts.values())for(const domain of domains)cohortMembers.push([domain,domains.length]);
    await chunkedWriteAsync(db, cohortMembers, ([domain,size])=>cohortUpdate.run(size,domain,day));
    // Cohort size is only known after the whole tape: re-derive the persisted
    // first-probe priority so destination batches land in the kit tier.
    const refreshSelect=db.prepare('SELECT state, probe_count, evidence_json FROM sale_watch_candidates WHERE domain=? AND probe_count=0');
    const refreshUpdate=db.prepare('UPDATE sale_watch_candidates SET probe_priority=? WHERE domain=?');
    await chunkedWriteAsync(db, cohortMembers, ([domain])=>refreshProbePriority(refreshSelect,refreshUpdate,domain));
    const followCohortUpdate=db.prepare("UPDATE sale_watch_candidates SET evidence_json=json_set(evidence_json,'$.discovery.movement.cohortSize',?) WHERE domain=?");
    const followMembers=[];for(const [key,domains] of followUpCohorts.entries()){const size=allCohorts.get(key)||domains.length;for(const domain of domains)followMembers.push([domain,size]);}
    await chunkedWriteAsync(db, followMembers, ([domain,size])=>followCohortUpdate.run(size,domain));

    const eligible = departures - platformExcluded - expiryExcluded - excludedByPolicy;
    const topLearnedPlatforms = [...platformExcludedByKey.entries()]
      .sort((a,b)=>b[1].count-a[1].count)
      .slice(0,10)
      .map(([nsKey,info])=>({ provider: info.provider, nsKey, count: info.count }));

    db.prepare('INSERT OR REPLACE INTO sale_watch_movement_imports VALUES(?,?,?,?,?,?)').run(day,signature,new Date().toISOString(),departures,dayQueued,JSON.stringify({day,prevDay:summary.prevDay,zones:summary.zones,departures:summary.departures,totals:summary.totals,excludedByPolicy,followUps:dayFollowUps,refined:dayRefined,signalPolicy:SIGNAL_POLICY_NOTE,platformExcluded,expiryExcluded,eligible,sharedAdmitted,readmitted,topLearnedPlatforms,cursorComplete:true}));queued+=dayQueued;followUps+=dayFollowUps;refined+=dayRefined;
    if (ledgerReady) { try { saleLedger.markImportDay(db, day, signature); saleLedger.markReadmitDay(db, day); } catch (_) { /* the backfill re-reads an unmarked day */ } }
  }
  // New or evidence-replaced rows carry search_text NULL; index them now, on
  // this writable handle, so readers never derive search text themselves.
  // Cooperative: 1000-row transactions with a setImmediate yield between
  // them. runProbeWave passes indexSearch:false and runs its own capped step.
  if (indexSearch) {
    // Off the HTTP thread: the indexer worker runs the catch-up pass.
    try {
      const request = require('./sale-watch-search-indexer').requestSearchIndexPass(db, { pass: 'post-ingest', options: { destinationDays: false } });
      if (request.inProcess) await request.promise;
    } catch (error) { console.warn(`[SaleWatchRecon] search indexing after ingest failed: ${error.message}`); }
  }
  return {available:true,queued,followUps,refined};
}

/**
 * Streams the discovery corpus (any size) through the shared bounded reader
 * and inserts eligible rows in small transactions. INSERT OR IGNORE keeps it
 * idempotent; a malformed or truncated file stops at the bad byte, keeps every
 * row already ingested (and every existing row) and returns { error } instead
 * of throwing, so the wave records the failure and continues.
 */
function ingestDiscoveryCandidates(db, { file = process.env.DOMAINSCOUT_SALE_WATCH_DISCOVERY_PATH || path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname,'../data'),'sale-watch-discovery.json'), maxValueBytes, chunkBytes, batchSize = 500 } = {}) {
  const { streamDiscoveryFile, DiscoveryReadError } = require('./sale-watch-discovery-io');
  const insert=db.prepare(`INSERT OR IGNORE INTO sale_watch_candidates(domain,first_seen_day,last_seen_day,last_stream,exit_observed_day,state,next_probe_at,probe_count,probe_priority,evidence_json,updated_at) VALUES(?,?,?,'historical-departure',?, ?, ?,0,4,?,?)`);
  let queued=0, scanned=0, generatedAt=null;
  let batch=[];
  const deferred=[]; // rows with no lastObservedAt, resolved once generatedAt is known
  const insertOne=(entry,observed)=>{
    const day=entry.discovery.departureDate||entry.reportDate;
    const nowIso=new Date().toISOString();
    const added=insert.run(entry.domain,entry.firstObservedAt||day,day,day,(entry.discovery.rdap?.pendingTransfer || (entry.discovery.rdap?.statuses||[]).some(s=>String(s).toLowerCase().replace(/[^a-z]/g,'')==='pendingtransfer'))?'transferring':'exited',nowIso,JSON.stringify(entry),observed||nowIso);
    if(added.changes){queued++;if(observed)recordObservation(db,entry.domain,observed,'probe',{nameservers:entry.buyerNameservers||[],rdap:entry.discovery.rdap||null,homepage:entry.discovery.homepage||null,registrar:entry.discovery.rdap?.registrar||null,tier:entry.tier,source:'retained-discovery-observation'});}
  };
  const flush=()=>{ if(!batch.length)return; const rows=batch; batch=[]; db.transaction(()=>{for(const [entry,observed] of rows)insertOne(entry,observed);})(); };
  let result, error=null;
  try {
    result=streamDiscoveryFile(file,{
      sections:['entries','retiredEntries'], maxValueBytes, chunkBytes,
      onField:(k,v)=>{ if(k==='generatedAt')generatedAt=v; },
      onItem:(_s,entry)=>{
        scanned++;
        if(!entry||!entry.discovery||!entry.domain||!entry.sellerNameservers?.length||!eligibleSignal(entry.domain))return;
        if(!entry.lastObservedAt&&!generatedAt){deferred.push(entry);return;}
        batch.push([entry,entry.lastObservedAt||generatedAt]);
        if(batch.length>=batchSize)flush();
      },
    });
  } catch (err) {
    if (!(err instanceof DiscoveryReadError)) { try{flush();}catch(_){} throw err; }
    error=err;
  }
  flush();
  for(const entry of deferred)batch.push([entry,generatedAt]);
  flush();
  if(result&&!result.exists)return {queued:0,scanned:0};
  if(error){console.warn(`[SaleWatchRecon] discovery ingest stopped (${error.code}): ${error.message}; kept ${queued} new rows and all existing rows`);return {queued,scanned,error:error.message,errorCode:error.code};}
  return {queued,scanned};
}

// Wave health (coverage.reconstruction.wave): a run is a failure when it ended
// in error/abandoned, or when a stage recorded an error. Consecutive failures
// are counted back from the newest finished run so a silent multi-day outage
// (2026-11-04..07) is visible on the first failed hour, not after days.
//
// 'abandoned' means the wave was killed for hanging (no heartbeat) or for
// running past its ceiling: a failure. 'interrupted' means the process that
// ran it was restarted (deploy, SIGTERM, boot sweep of an unfinished row):
// not a failure and not a clean wave, so it is skipped when counting the
// failure streak and never refreshes lastCleanFinishedAt.
const WAVE_FAILURE_ALERT_THRESHOLD = 2;
const WAVE_RETRY_BASE_MS = 5 * 60 * 1000;
const WAVE_RETRY_MAX_MS = 40 * 60 * 1000;
const WAVE_INTERRUPTED_REASON = 'interrupted';
function waveRunFailed(row) {
  return !!row && ['error', 'abandoned', 'stage-error'].includes(row.reason);
}
function waveRunInterrupted(row) {
  return !!row && row.reason === WAVE_INTERRUPTED_REASON;
}
function waveHealth(db, { scan = 48 } = {}) {
  let rows = [];
  try { rows = db.prepare('SELECT id, started_at, finished_at, reason, summary_json FROM sale_watch_wave_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT ?').all(scan); } catch (_) { rows = []; }
  let consecutiveFailures = 0;
  let failingSince = null;
  let interruptedSinceClean = 0;
  for (const row of rows) {
    if (waveRunInterrupted(row)) { interruptedSinceClean += 1; continue; }
    if (!waveRunFailed(row)) break;
    consecutiveFailures += 1;
    failingSince = row.started_at;
  }
  const lastFailure = rows.find(waveRunFailed) || null;
  let lastStageErrors = [];
  if (lastFailure && lastFailure.summary_json) { try { lastStageErrors = (JSON.parse(lastFailure.summary_json).stageErrors || []).slice(0, 10); } catch (_) { lastStageErrors = []; } }
  const lastSuccess = rows.find(row => !waveRunFailed(row) && !waveRunInterrupted(row)) || null;
  const lastInterrupted = rows.find(waveRunInterrupted) || null;
  // -wal size on this handle's file (null for in-memory): the 2026-11-07
  // outage ran with a 4 GB WAL that never shrank, so health reports it.
  const walBytes = walFileBytes(db);
  return {
    healthy: consecutiveFailures === 0,
    consecutiveFailures,
    failingSince: consecutiveFailures ? failingSince : null,
    lastFailureAt: lastFailure ? lastFailure.finished_at : null,
    lastFailureReason: lastFailure ? lastFailure.reason : null,
    lastStageErrors,
    lastCleanFinishedAt: lastSuccess ? lastSuccess.finished_at : null,
    interruptedSinceClean,
    lastInterruptedAt: lastInterrupted ? lastInterrupted.finished_at : null,
    retryAfterMs: consecutiveFailures ? waveRetryDelayMs(consecutiveFailures) : null,
    walBytes,
    walLimitBytes: SALE_WATCH_JOURNAL_SIZE_LIMIT,
    walOverLimit: walBytes != null && walBytes > SALE_WATCH_JOURNAL_SIZE_LIMIT,
  };
}
/**
 * Intake stages (ingest.movement / ingest.discovery) that lost all their lock
 * retries. 2026-11-07: ingest.discovery lost 5 of 6 retries to the backfill;
 * such a wave is retried within INTAKE_LOCK_RETRY_MS instead of waiting for
 * the ordinary failure backoff or the next hourly slot.
 */
const INTAKE_LOCK_RETRY_MS = 60 * 1000;
const INTAKE_LOCK_RETRY_MAX = 6;
function intakeLockLost(summary) {
  const errors = summary && Array.isArray(summary.stageErrors) ? summary.stageErrors : [];
  return errors.some(e => e && /^ingest\./.test(String(e.stage || '')) && isLockError({ code: e.code, message: e.error }));
}
/** Delay before the next wave after a failed one; intake lock loss retries soon (bounded attempts). */
function waveRetryDelayFor(summary, consecutiveFailures, intakeRetries = 0) {
  if (intakeLockLost(summary) && intakeRetries < INTAKE_LOCK_RETRY_MAX) return INTAKE_LOCK_RETRY_MS;
  return waveRetryDelayMs(consecutiveFailures);
}
/** Backoff before retrying a failed wave: 5, 10, 20, then 40 minutes (bounded). */
function waveRetryDelayMs(consecutiveFailures) {
  const n = Math.max(1, Math.floor(Number(consecutiveFailures) || 1));
  return Math.min(WAVE_RETRY_MAX_MS, WAVE_RETRY_BASE_MS * 2 ** (n - 1));
}

/**
 * Boot sweep: closes every wave row left unfinished by a previous process
 * (deploy or restart) as 'interrupted', which waveHealth does not count as a
 * failure. Call only before this process starts its own wave. Never throws.
 */
function closeInterruptedWaves(db, { now = new Date() } = {}) {
  try {
    const at = new Date(now).toISOString();
    const detail = JSON.stringify({ interrupted: true, detail: 'process restarted while the wave ran', at });
    return db.prepare('UPDATE sale_watch_wave_runs SET finished_at = ?, reason = ?, summary_json = COALESCE(summary_json, ?) WHERE finished_at IS NULL')
      .run(at, WAVE_INTERRUPTED_REASON, detail).changes;
  } catch (err) {
    console.warn(`[SaleWatchRecon] interrupted-wave sweep failed: ${err.message}`);
    return 0;
  }
}

function reconstructionCoverage(db) {
  const latest=db.prepare('SELECT * FROM sale_watch_movement_imports ORDER BY day DESC LIMIT 1').get();
  const states=db.prepare('SELECT state,COUNT(*) AS count FROM sale_watch_candidates GROUP BY state').all();
  const observed=db.prepare("SELECT COUNT(DISTINCT domain) AS count FROM sale_watch_observations WHERE kind='probe'").get().count;
  const latestProbe=db.prepare("SELECT MAX(observed_at) AS at FROM sale_watch_observations WHERE kind='probe'").get().at;
  const lastWaveRun=db.prepare('SELECT * FROM sale_watch_wave_runs ORDER BY id DESC LIMIT 1').get();
  const lastFinishedWaveRun=db.prepare('SELECT * FROM sale_watch_wave_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').get();
  const WAVE_STALE_MS=2*60*60*1000;
  const health = waveHealth(db);
  const wave={
    lastStartedAt: lastWaveRun ? lastWaveRun.started_at : null,
    lastFinishedAt: lastFinishedWaveRun ? lastFinishedWaveRun.finished_at : null,
    lastSummary: (() => { try { return lastFinishedWaveRun && lastFinishedWaveRun.summary_json ? JSON.parse(lastFinishedWaveRun.summary_json) : null; } catch (_) { return null; } })(),
    lastReason: lastFinishedWaveRun ? lastFinishedWaveRun.reason : null,
    inProgressSince: (lastWaveRun && !lastWaveRun.finished_at) ? lastWaveRun.started_at : null,
    stage: (lastWaveRun && !lastWaveRun.finished_at) ? lastWaveRun.stage : null,
    stale: !lastFinishedWaveRun || (Date.now() - Date.parse(lastFinishedWaveRun.finished_at) > WAVE_STALE_MS) || health.consecutiveFailures >= WAVE_FAILURE_ALERT_THRESHOLD,
    ...health,
  };
  return {movement:latest?{...JSON.parse(latest.summary_json),importedAt:latest.imported_at,queued:latest.queued}:null,states,domainsObserved:observed,lastProbeAt:latestProbe,
    wave,
    intakeCoverage: intakeCoverage(db),
    ledgerStore: (() => { try { return require('./sale-watch-assessments').ledgerStoreStatus(db); } catch (error) { return { error: error.message }; } })(),
    firstProbeHealth: firstProbeHealth(db),
    ...(() => {
      // Indexed once candidate keys are backfilled (dueSource); legacy scan before.
      const src = dueSource(db);
      if (src.indexed) return {
        following: db.prepare(`SELECT COUNT(*) AS count FROM ${src.from} WHERE ${src.where}`).get().count,
        due: db.prepare(`SELECT COUNT(*) AS count FROM ${src.from} WHERE ${src.where} AND k.next_probe_at<=?`).get(new Date().toISOString()).count,
      };
      return {
        following: db.prepare(`SELECT COUNT(*) AS count FROM sale_watch_candidates WHERE ${ELIGIBLE_SIGNAL_SQL} AND next_probe_at IS NOT NULL AND state IN('exited','probing','parked-watch','detected','transferring')`).get().count,
        due: db.prepare(`SELECT COUNT(*) AS count FROM sale_watch_candidates WHERE ${ELIGIBLE_SIGNAL_SQL} AND next_probe_at<=? AND state IN('exited','probing','parked-watch','detected','transferring')`).get(new Date().toISOString()).count,
      };
    })()};
}

/**
 * Deliverable 5: per-day intake coverage for /api/sale-watch. Reads the
 * last `days` sale_watch_movement_imports rows (each already carrying
 * departures/platformExcluded/topLearnedPlatforms/expiryExcluded/eligible/
 * cursorComplete from the ingest rewrite above) and joins per-day
 * probed/probeFailures/ownerMigrationExcluded/tier counts from
 * sale_watch_candidates grouped by exit_observed_day. Never throws --
 * missing/malformed summary_json for an older row degrades to zeros rather
 * than failing the whole page.
 */
/**
 * Classifies a stored probe-failure error message (rdap.error /
 * homepage.error) into a coarse reason bucket for intakeCoverage's
 * probeFailureReasons breakdown: 'timeout' (aborted/timed out),
 * 'rateLimited' (registry rate limiting), 'network' (fetch failed / DNS /
 * connection reset), 'httpError' (a genuine HTTP status the server
 * returned), or 'other'. Returns null for an empty/absent message so
 * callers can skip tallying it.
 */
function classifyProbeFailureReason(message) {
  const m = String(message || '').toLowerCase();
  if (!m) return null;
  if (m.includes('abort') || m.includes('timeout') || m.includes('timed out')) return 'timeout';
  if (m.includes('rate limit')) return 'rateLimited';
  if (m.includes('fetch failed') || m.includes('econnreset') || m.includes('econnrefused')
    || m.includes('enotfound') || m.includes('network') || m.includes('socket hang up')) return 'network';
  if (/^\d{3}\b/.test(m)) return 'httpError';
  return 'other';
}

function intakeCoverage(db, { days = 30 } = {}) {
  let imports;
  try {
    imports = db.prepare('SELECT day, summary_json FROM sale_watch_movement_imports ORDER BY day DESC LIMIT ?').all(days);
  } catch (err) {
    console.warn(`[SaleWatchRecon] intakeCoverage: failed to read imports: ${err.message}`);
    return [];
  }
  const dayStmt = db.prepare(`
    SELECT
      SUM(CASE WHEN probe_count > 0 THEN 1 ELSE 0 END) AS probed,
      SUM(CASE WHEN json_extract(evidence_json,'$.discovery.rdap.error') IS NOT NULL
               OR json_extract(evidence_json,'$.discovery.homepage.error') IS NOT NULL THEN 1 ELSE 0 END) AS probeFailures,
      SUM(CASE WHEN outcome = 'owner-migration' OR json_extract(evidence_json,'$.classification') = 'owner-migration' THEN 1 ELSE 0 END) AS ownerMigrationExcluded,
      SUM(CASE WHEN outcome IN ('platform-excluded','expiry-excluded') THEN 1 ELSE 0 END) AS rescoredExcluded,
      SUM(CASE WHEN outcome_tier = 'probable' THEN 1 ELSE 0 END) AS tierProbable,
      SUM(CASE WHEN outcome_tier = 'suspected' THEN 1 ELSE 0 END) AS tierSuspected,
      SUM(CASE WHEN outcome_tier = 'transfer' THEN 1 ELSE 0 END) AS tierTransfer
    FROM sale_watch_candidates WHERE exit_observed_day = ?
  `);
  const failureReasonStmt = db.prepare(`
    SELECT json_extract(evidence_json,'$.discovery.rdap.error') AS rdapError,
           json_extract(evidence_json,'$.discovery.homepage.error') AS homepageError
    FROM sale_watch_candidates
    WHERE exit_observed_day = ?
      AND (json_extract(evidence_json,'$.discovery.rdap.error') IS NOT NULL
           OR json_extract(evidence_json,'$.discovery.homepage.error') IS NOT NULL)
  `);
  let reprobeByDay = new Map();
  try {
    for (const reprobeRow of db.prepare('SELECT day, requeued FROM sale_watch_reprobe_days').all()) {
      reprobeByDay.set(reprobeRow.day, Number(reprobeRow.requeued) || 0);
    }
  } catch (err) {
    console.warn(`[SaleWatchRecon] intakeCoverage: failed to read reprobe days: ${err.message}`);
  }
  return imports.map((row) => {
    let summary = {};
    try { summary = JSON.parse(row.summary_json) || {}; } catch (_) { summary = {}; }
    let dayCounts = {};
    try { dayCounts = dayStmt.get(row.day) || {}; } catch (_) { dayCounts = {}; }
    const probeFailureReasons = { timeout: 0, network: 0, rateLimited: 0, httpError: 0, other: 0 };
    try {
      for (const failureRow of failureReasonStmt.all(row.day)) {
        for (const message of [failureRow.rdapError, failureRow.homepageError]) {
          const reason = classifyProbeFailureReason(message);
          if (reason) probeFailureReasons[reason] = (probeFailureReasons[reason] || 0) + 1;
        }
      }
    } catch (err) {
      console.warn(`[SaleWatchRecon] intakeCoverage: failed to classify failure reasons for ${row.day}: ${err.message}`);
    }
    return {
      day: row.day,
      departures: Number(summary.departures) || 0,
      platformExcluded: Number(summary.platformExcluded) || 0,
      topLearnedPlatforms: Array.isArray(summary.topLearnedPlatforms) ? summary.topLearnedPlatforms : [],
      expiryExcluded: Number(summary.expiryExcluded) || 0,
      ownerMigrationExcluded: Number(dayCounts.ownerMigrationExcluded) || 0,
      rescoredExcluded: Number(dayCounts.rescoredExcluded) || 0,
      eligible: Number(summary.eligible) || 0,
      probed: Number(dayCounts.probed) || 0,
      probeFailures: Number(dayCounts.probeFailures) || 0,
      probeFailureReasons,
       requeuedForReprobe: reprobeByDay.get(row.day) || 0,
      cursorComplete: summary.cursorComplete === true,
      tiers: {
        probable: Number(dayCounts.tierProbable) || 0,
        suspected: Number(dayCounts.tierSuspected) || 0,
        transfer: Number(dayCounts.tierTransfer) || 0,
      },
    };
  });
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function dateMinusDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function dayFilePath(dir, day) {
  return path.join(dir, `${day}.txt.gz`);
}

/**
 * Streams the current for-sale domain set (via opts.enumerate, an async
 * generator/function yielding batches of {domain, stream, price}) to a
 * sorted, deduped gzip text file, one domain per line, written atomically
 * (tmp file + rename). Never holds full row objects — only a Set of domain
 * strings (a ~1M-entry Set of short strings is fine; the 4GB-heap OOM in this
 * app's history came from holding full provider row objects, not strings).
 *
 * When `zoneNsUniverse` is supplied (stage 3, an async () => result thunk
 * that resolves to server/zone-ns-universe.js's buildZoneUniverseDay()
 * shape), its domains are unioned into the set before the file is written,
 * so the persisted day file already reflects the full reconstruction
 * universe (provider scan union zone NS scan). Per-source counts are logged
 * and persisted to sale_watch_universe_sources for audit.
 *
 * When `zoneNsHits` is supplied instead (`{ database, day }`, the bounded
 * SQLite-backed union used by runDailyUniversePass in production), the
 * provider Set built above is never unioned in memory with the zone set: it
 * is written into a `temp.universe_provider` table (batched inserts of
 * 5000, in transactions) in `zoneNsHits.database`, then the sorted union of
 * that temp table with `zone_ns_universe_hits` for `zoneNsHits.day` is
 * streamed straight into the gzip writer via `.iterate()`. Memory stays
 * O(batch) regardless of universe size. `zoneNsUniverse` and `zoneNsHits`
 * are mutually exclusive; when both are absent behavior is unchanged
 * (provider-only, as before).
 */
async function persistUniverseDay(db, { day, enumerate, dir, zoneNsUniverse, zoneNsHits } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const domains = new Set();
  const batches = enumerate({ dir });
  for await (const batch of batches) {
    for (const row of Array.isArray(batch) ? batch : []) {
      const domain = String(row?.domain || '').trim().toLowerCase();
      if (domain) domains.add(domain);
    }
  }

  const providerCount = domains.size;
  let zoneCount = 0;
  let total = 0;
  const finalPath = dayFilePath(dir, day);
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    if (zoneNsHits && zoneNsHits.database) {
      const zdb = zoneNsHits.database;
      ensureZoneNsUniverseSchema(zdb);
      zdb.exec('CREATE TEMP TABLE IF NOT EXISTS universe_provider (domain TEXT PRIMARY KEY)');
      zdb.exec('DELETE FROM temp.universe_provider');
      const insertStmt = zdb.prepare('INSERT OR IGNORE INTO temp.universe_provider (domain) VALUES (?)');
      const insertBatch = zdb.transaction((rows) => {
        for (const domain of rows) insertStmt.run(domain);
      });
      const providerList = [...domains];
      for (let i = 0; i < providerList.length; i += 5000) {
        insertBatch(providerList.slice(i, i + 5000));
      }

      zoneCount = zdb.prepare('SELECT COUNT(*) AS c FROM zone_ns_universe_hits WHERE day = ?').get(zoneNsHits.day).c;

      await new Promise((resolve, reject) => {
        const gzip = zlib.createGzip();
        const out = fs.createWriteStream(tmpPath);
        gzip.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        gzip.pipe(out);
        const rows = zdb.prepare(`
          SELECT domain FROM temp.universe_provider
          UNION
          SELECT domain FROM zone_ns_universe_hits WHERE day = ?
          ORDER BY domain
        `).iterate(zoneNsHits.day);
        for (const row of rows) {
          gzip.write(`${row.domain}\n`);
          total += 1;
        }
        gzip.end();
      });
      fs.renameSync(tmpPath, finalPath);
      zdb.exec('DROP TABLE IF EXISTS temp.universe_provider');
    } else {
      if (zoneNsUniverse) {
        try {
          const zoneResult = await zoneNsUniverse();
          if (zoneResult && zoneResult.ran && zoneResult.domains) {
            for (const domain of zoneResult.domains) domains.add(domain);
            zoneCount = zoneResult.domains.size;
          } else if (zoneResult && !zoneResult.ran) {
            console.log(`[SaleWatchRecon] zone ns universe not run: ${zoneResult.reason || 'unknown'}`);
          }
        } catch (err) {
          console.warn(`[SaleWatchRecon] zone ns universe failed: ${err.message}`);
        }
      }

      const sorted = [...domains].sort();
      total = sorted.length;

      await new Promise((resolve, reject) => {
        const gzip = zlib.createGzip();
        const out = fs.createWriteStream(tmpPath);
        gzip.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        gzip.pipe(out);
        for (const domain of sorted) gzip.write(`${domain}\n`);
        gzip.end();
      });
      fs.renameSync(tmpPath, finalPath);
    }
  } catch (error) {
    // Never leave a partial <day>.txt.gz.tmp-* behind on a failed write.
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) { /* best effort; the daily sweep reclaims it */ }
    throw error;
  }

  db.prepare(`
    INSERT INTO sale_watch_universe_days (day, domain_count, file_path, created_at)
    VALUES (@day, @count, @filePath, datetime('now'))
    ON CONFLICT(day) DO UPDATE SET
      domain_count = excluded.domain_count,
      file_path = excluded.file_path,
      created_at = excluded.created_at
  `).run({ day, count: total, filePath: finalPath });

  if (zoneNsUniverse || zoneNsHits) {
    console.log(`[SaleWatchRecon] universe day ${day}: ${providerCount} provider-listed + ${zoneCount} zone seller/parking = ${total} total`);
    const insertSource = db.prepare(`
      INSERT INTO sale_watch_universe_sources (day, source, count, created_at)
      VALUES (@day, @source, @count, datetime('now'))
      ON CONFLICT(day, source) DO UPDATE SET
        count = excluded.count,
        created_at = excluded.created_at
    `);
    insertSource.run({ day, source: 'provider-scan', count: providerCount });
    insertSource.run({ day, source: 'zone-ns', count: zoneCount });
  }

  console.log(`[SaleWatchRecon] persisted universe day ${day}: ${total} domains`);
  return { day, count: total, providerCount, zoneCount };
}

/**
 * Reads one gz day file's domain lines into a Set of strings via a streaming
 * line reader (never buffers the whole file as one string).
 */
async function readDaySet(dir, day) {
  const filePath = dayFilePath(dir, day);
  if (!fs.existsSync(filePath)) return new Set();
  const set = new Set();
  const input = fs.createReadStream(filePath).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const domain = line.trim();
    if (domain) set.add(domain);
  }
  return set;
}

/**
 * Diffs two universe day files. exits = domains present in previousDay but
 * absent from day (left the for-sale streams). entries = the reverse
 * (returned for logging only — not persisted by Stage 1).
 */
async function diffUniverseDays(db, { previousDay, day, dir }) {
  const [previousSet, currentSet] = await Promise.all([
    readDaySet(dir, previousDay),
    readDaySet(dir, day),
  ]);
  const exits = [];
  for (const domain of previousSet) if (!currentSet.has(domain)) exits.push(domain);
  const entries = [];
  for (const domain of currentSet) if (!previousSet.has(domain)) entries.push(domain);
  return { exits, entries };
}

/**
 * Inserts exits into sale_watch_candidates (INSERT OR IGNORE semantics via
 * upsert): a brand-new domain gets a fresh 'exited' row queued for stage 2.
 * A domain already tracked only has its last-seen context refreshed when its
 * current state is TERMINAL (adjudication already finished) — an in-flight
 * row (state 'exited'/'probing'/etc still being worked) is left untouched.
 * Caps at maxPerDay (env DOMAINSCOUT_SALE_WATCH_MAX_EXITS_PER_DAY, default
 * 25000), logging loudly how many were dropped when capped.
 */
const DEFAULT_ENQUEUE_EXIT_CHUNK_SIZE = 100;
const DEFAULT_ENQUEUE_EXIT_YIELD_MS = 25;

function prepareExitCandidateUpsert(db) {
  const terminalList = [...TERMINAL_CANDIDATE_STATES];
  const terminalPlaceholders = terminalList.map((_, i) => `@t${i}`).join(',');
  const terminalParams = Object.fromEntries(terminalList.map((s, i) => [`t${i}`, s]));
  const insert = db.prepare(`
    INSERT INTO sale_watch_candidates
      (domain, first_seen_day, last_seen_day, last_stream, last_price, exit_observed_day, state, next_probe_at, probe_count, updated_at)
    VALUES (@domain, @day, @day, NULL, NULL, @day, 'exited', @day, 0, datetime('now'))
    ON CONFLICT(domain) DO UPDATE SET
      last_seen_day = CASE WHEN state IN (${terminalPlaceholders}) THEN excluded.last_seen_day ELSE last_seen_day END,
      exit_observed_day = CASE WHEN state IN (${terminalPlaceholders}) THEN excluded.exit_observed_day ELSE exit_observed_day END,
      state = CASE WHEN state IN (${terminalPlaceholders}) THEN 'exited' ELSE state END,
      next_probe_at = CASE WHEN state IN (${terminalPlaceholders}) THEN excluded.next_probe_at
        WHEN probe_count = 0 AND next_probe_at > date(COALESCE(NULLIF(exit_observed_day,''), excluded.exit_observed_day), '+1 day') THEN COALESCE(NULLIF(exit_observed_day,''), excluded.next_probe_at)
        ELSE next_probe_at END,
      updated_at = CASE WHEN state IN (${terminalPlaceholders}) THEN excluded.updated_at ELSE updated_at END
    WHERE state IN (${terminalPlaceholders})
       OR (probe_count = 0 AND next_probe_at > date(COALESCE(NULLIF(exit_observed_day,''), excluded.exit_observed_day), '+1 day'))
  `);
  return { insert, terminalParams };
}

function sliceExitCandidates(exits, day, maxPerDay) {
  const max = Number.isFinite(maxPerDay) && maxPerDay > 0
    ? maxPerDay
    : (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_MAX_EXITS_PER_DAY, 10) || DEFAULT_MAX_EXITS_PER_DAY);
  const list = Array.isArray(exits) ? exits : [];
  const capped = list.slice(0, max);
  const dropped = list.length - capped.length;
  if (dropped > 0) {
    console.warn(`[SaleWatchRecon] enqueueExitCandidates: capped at ${max} for ${day} — dropped ${dropped} exits`);
  }
  return { capped, dropped };
}

function enqueueExitCandidates(db, { exits, day, maxPerDay } = {}) {
  const { capped, dropped } = sliceExitCandidates(exits, day, maxPerDay);
  const { insert, terminalParams } = prepareExitCandidateUpsert(db);

  let queued = 0;
  const simpleTxn = db.transaction((domains) => {
    const params = { ...terminalParams, day, domain: '' };
    for (const domain of domains) {
      params.domain = domain;
      insert.run(params);
      queued += 1;
    }
  });
  simpleTxn(capped);

  console.log(`[SaleWatchRecon] enqueueExitCandidates: ${queued} exits processed for ${day}${dropped > 0 ? ` (${dropped} dropped)` : ''}`);
  return { queued, dropped, day };
}

/**
 * Chunked async variant of enqueueExitCandidates for production passes: commits
 * small batches (default 100 rows) and yields to the event loop between batches
 * so a 25,000-row midnight exit diff never stalls HTTP traffic or holds the
 * SQLite write lock for minutes.
 */
async function enqueueExitCandidatesChunked(db, {
  exits,
  day,
  maxPerDay,
  chunkSize = DEFAULT_ENQUEUE_EXIT_CHUNK_SIZE,
  yieldMs = DEFAULT_ENQUEUE_EXIT_YIELD_MS,
} = {}) {
  const { capped, dropped } = sliceExitCandidates(exits, day, maxPerDay);
  const { insert, terminalParams } = prepareExitCandidateUpsert(db);
  const size = Math.max(1, Number.isFinite(chunkSize) ? Math.floor(chunkSize) : DEFAULT_ENQUEUE_EXIT_CHUNK_SIZE);
  const pauseMs = Math.max(0, Number.isFinite(yieldMs) ? Math.floor(yieldMs) : DEFAULT_ENQUEUE_EXIT_YIELD_MS);

  let queued = 0;
  let chunks = 0;
  const chunkTxn = db.transaction((domains, startIdx, endIdx) => {
    const params = { ...terminalParams, day, domain: '' };
    for (let i = startIdx; i < endIdx; i += 1) {
      params.domain = domains[i];
      insert.run(params);
      queued += 1;
    }
  });

  for (let offset = 0; offset < capped.length; offset += size) {
    const end = Math.min(capped.length, offset + size);
    chunkTxn(capped, offset, end);
    chunks += 1;
    if (end < capped.length) {
      await new Promise(resolve => (pauseMs > 0 ? setTimeout(resolve, pauseMs) : setImmediate(resolve)));
    }
  }

  console.log(`[SaleWatchRecon] enqueueExitCandidatesChunked: ${queued} exits processed in ${chunks} chunks for ${day}${dropped > 0 ? ` (${dropped} dropped)` : ''}`);
  return { queued, dropped, chunks, day };
}

/**
 * Deletes universe day files + rows older than keepDays (env
 * DOMAINSCOUT_SALE_WATCH_UNIVERSE_KEEP_DAYS, default 14). Also drops that
 * day's zone_ns_universe_hits / zone_ns_universe_runs rows so the bounded
 * hit store keeps the same retention as the day-set files (guarded with
 * try/catch: older databases may not have those tables yet).
 */
function pruneUniverseDays(db, { dir, keepDays, today = todayUtc() } = {}) {
  const keep = Number.isFinite(keepDays) && keepDays > 0
    ? keepDays
    : (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_UNIVERSE_KEEP_DAYS, 10) || DEFAULT_UNIVERSE_KEEP_DAYS);
  const cutoff = dateMinusDays(today, keep);
  let rows = [];
  try {
    rows = db.prepare('SELECT day, file_path FROM sale_watch_universe_days WHERE day < ?').all(cutoff);
  } catch (err) {
    console.warn(`[SaleWatchRecon] pruneUniverseDays: failed to read rows: ${err.message}`);
    return { deletedRows: 0, deletedFiles: 0, cutoff };
  }
  let deletedFiles = 0;
  for (const row of rows) {
    const filePath = row.file_path || dayFilePath(dir, row.day);
    try {
      if (filePath && fs.existsSync(filePath)) { fs.unlinkSync(filePath); deletedFiles += 1; }
    } catch (err) {
      console.warn(`[SaleWatchRecon] pruneUniverseDays: failed to delete ${filePath}: ${err.message}`);
    }
    try {
      db.prepare('DELETE FROM zone_ns_universe_hits WHERE day = ?').run(row.day);
      db.prepare('DELETE FROM zone_ns_universe_runs WHERE day = ?').run(row.day);
    } catch (err) {
      console.warn(`[SaleWatchRecon] pruneUniverseDays: failed to delete zone ns rows for ${row.day}: ${err.message}`);
    }
  }
  let deletedRows = 0;
  try {
    const info = db.prepare('DELETE FROM sale_watch_universe_days WHERE day < ?').run(cutoff);
    deletedRows = info.changes;
  } catch (err) {
    console.warn(`[SaleWatchRecon] pruneUniverseDays: failed to delete rows: ${err.message}`);
  }
  if (deletedRows > 0 || deletedFiles > 0) {
    console.log(`[SaleWatchRecon] pruneUniverseDays: removed ${deletedFiles} files, ${deletedRows} rows older than ${cutoff}`);
  }
  return { deletedRows, deletedFiles, cutoff };
}

function workerScan(worker, { stream, offset, limit, fields, nowMs }, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const id = `${stream}:${offset}:${Date.now()}:${Math.random()}`;
    const timer = setTimeout(() => {
      worker.removeListener('message', onMessage);
      reject(new Error('sale-watch-recon worker scan timeout'));
    }, timeoutMs);
    function onMessage(msg) {
      if (!msg || msg.id !== id) return;
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      if (!msg.ok) return reject(new Error(msg.error || 'worker scan failed'));
      resolve(msg);
    }
    worker.on('message', onMessage);
    worker.postMessage({ id, stream, operation: 'scan', scan: { offset, limit, fields, nowMs } });
  });
}

/**
 * Default `enumerate`: yields every godaddy-auction and godaddy-closeout
 * domain via the large-provider-worker's 'scan' operation (domain-only
 * projection, paginated), so the full snapshot is never JSON.parse'd or held
 * in the main process. Async generator of {domain, stream, price} batches.
 */
async function* enumerateForSaleUniverse({ streams = DEFAULT_ENUMERATE_STREAMS, limit = DEFAULT_SCAN_LIMIT } = {}) {
  const worker = new Worker(path.join(__dirname, 'large-provider-worker.js'));
  try {
    for (const stream of streams) {
      let offset = 0;
      let done = false;
      const nowMs = Date.now();
      while (!done) {
        let result;
        try {
          result = await workerScan(worker, { stream, offset, limit, fields: ['domain', 'stream', 'auction_price'], nowMs });
        } catch (err) {
          console.warn(`[SaleWatchRecon] enumerate scan failed for ${stream} at offset ${offset}: ${err.message}`);
          break;
        }
        if (result.missing) break;
        const rows = Array.isArray(result.rows) ? result.rows : [];
        if (rows.length) yield rows.map(row => ({ domain: row[0], stream: row[1], price: row[2] }));
        done = result.done !== false;
        offset = result.nextOffset;
        if (!Number.isFinite(offset) || rows.length === 0) done = true;
      }
    }
  } finally {
    worker.removeAllListeners();
    try { await worker.terminate(); } catch (_) { /* best effort */ }
  }
}

/**
 * Spawns server/zone-ns-universe-worker.js as a child process for `day`,
 * waits for it to exit (or kills it after a timeout, env
 * DOMAINSCOUT_ZONE_NS_UNIVERSE_TIMEOUT_MS, default 90 minutes), and returns
 * its parsed JSON summary line (or a {ran:false,...} descriptor on any
 * spawn/parse/timeout failure). Never throws — a child failure here must
 * never fail the daily universe pass. `opts.spawn` overrides
 * child_process.spawn for tests; `opts.zoneNsTimeoutMs` overrides the
 * timeout.
 */
function spawnZoneNsUniverseWorker(day, opts = {}) {
  return new Promise((resolve) => {
    const workerPath = path.join(__dirname, 'zone-ns-universe-worker.js');
    const timeoutMs = Number.isFinite(opts.zoneNsTimeoutMs) && opts.zoneNsTimeoutMs > 0
      ? opts.zoneNsTimeoutMs
      : (parseInt(process.env.DOMAINSCOUT_ZONE_NS_UNIVERSE_TIMEOUT_MS, 10) || DEFAULT_ZONE_NS_UNIVERSE_TIMEOUT_MS);

    const spawnFn = opts.spawn || child_process.spawn;
    let child;
    try {
      child = spawnFn(process.execPath, [workerPath], {
        env: { ...process.env, ZONE_NS_UNIVERSE_DAY: day, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ran: false, reason: 'spawn-failed', error: err.message });
      return;
    }

    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      console.warn(`[SaleWatchRecon] zone ns universe worker timed out after ${timeoutMs}ms for ${day}, killing`);
      try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
      finish({ ran: false, reason: 'timeout' });
    }, timeoutMs);

    if (child.stdout) child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    if (child.stderr) child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    child.on('error', (err) => {
      finish({ ran: false, reason: 'error', error: err.message });
    });

    child.on('exit', (code) => {
      if (stderr.trim()) console.warn(`[SaleWatchRecon] zone ns universe worker stderr: ${stderr.trim()}`);
      const lastLine = stdout.trim().split('\n').filter(Boolean).pop();
      let summary = null;
      if (lastLine) {
        try { summary = JSON.parse(lastLine); } catch (_) { summary = null; }
      }
      if (summary) {
        console.log(`[SaleWatchRecon] zone ns universe worker summary: ${JSON.stringify(summary)}`);
        finish(summary);
      } else {
        console.warn(`[SaleWatchRecon] zone ns universe worker exited (code ${code}) with no parseable summary`);
        finish({ ran: false, reason: 'no-summary', exitCode: code });
      }
    });
  });
}

/**
 * Orchestrator: determine today (UTC), skip if today's universe row already
 * exists, persist, diff against the most recent prior day, enqueue exits,
 * prune, and return a structured summary. Never throws. Reuses the
 * server/nrd-importer.js disk-pressure guard (fail-open when unreadable).
 *
 * Stage 3: only when DOMAINSCOUT_ZONE_NS_UNIVERSE_ENABLED is exactly '1'
 * (opt-in; any other value including unset is off — the old default-on
 * in-memory path crash-looped production), the bounded zone NS universe
 * worker (server/zone-ns-universe-worker.js) is spawned as a child process
 * and, when it reports ran:true, its SQLite-backed hits
 * (zone_ns_universe_hits) are unioned into the persisted day set via
 * persistUniverseDay's zoneNsHits option. A child failure/timeout never
 * fails the pass — it falls back to provider-only. opts.zoneNsUniverse /
 * opts.buildZoneUniverseDay test hooks keep working and never spawn a
 * child. The exit differ and probe waves below are untouched: an exit from
 * the union is a candidate exactly as before.
 */
async function runDailyUniversePass(db, opts = {}) {
  const day = opts.today || todayUtc();
  try {
    const dir = opts.dir;
    if (!dir) return { day, ran: false, reason: 'missing-dir' };

    const already = db.prepare('SELECT 1 FROM sale_watch_universe_days WHERE day = ? LIMIT 1').get(day);
    if (already) {
      console.log(`[SaleWatchRecon] runDailyUniversePass: ${day} already persisted, skipping`);
      return { day, ran: false, reason: 'already-persisted' };
    }

    const floor = parseInt(process.env.DOMAINSCOUT_NRD_MIN_FREE_MB, 10) || 400;
    let free = null;
    try { free = (opts.freeDiskMb || freeDiskMb)(db); } catch (_) { free = null; }
    const diskPressure = typeof free === 'number' && Number.isFinite(free) && free < floor;
    if (diskPressure) {
      console.warn(`[SaleWatchRecon] disk pressure: ${free.toFixed(0)}MB free < ${floor}MB floor — skipping universe persist for ${day}`);
      return { day, ran: false, reason: 'disk-pressure', freeMb: free };
    }

    const enumerateFn = opts.enumerate || enumerateForSaleUniverse;

    let zoneNsUniverse = null;
    let zoneNsHits = null;
    const zoneNsEnabledEnv = process.env.DOMAINSCOUT_ZONE_NS_UNIVERSE_ENABLED === '1';
    if (opts.zoneNsUniverse) {
      zoneNsUniverse = opts.zoneNsUniverse;
    } else if (opts.buildZoneUniverseDay) {
      const buildZoneUniverseDay = opts.buildZoneUniverseDay;
      zoneNsUniverse = zoneNsEnabledEnv ? () => buildZoneUniverseDay() : null;
    } else if (zoneNsEnabledEnv) {
      const childResult = await spawnZoneNsUniverseWorker(day, opts);
      if (childResult && childResult.ran) {
        zoneNsHits = { database: db, day };
      } else {
        console.log(`[SaleWatchRecon] zone ns universe not run: ${(childResult && childResult.reason) || 'unknown'}`);
      }
    }

    const persisted = await persistUniverseDay(db, {
      day,
      enumerate: enumerateFn,
      dir,
      zoneNsUniverse,
      zoneNsHits,
    });

    const previousRow = db.prepare(`
      SELECT day FROM sale_watch_universe_days WHERE day < ? ORDER BY day DESC LIMIT 1
    `).get(day);

    let diffResult = null;
    let enqueueResult = null;
    if (previousRow) {
      diffResult = await diffUniverseDays(db, { previousDay: previousRow.day, day, dir });
      enqueueResult = await enqueueExitCandidatesChunked(db, {
        exits: diffResult.exits,
        day,
        maxPerDay: opts.maxPerDay,
        chunkSize: opts.enqueueChunkSize,
        yieldMs: opts.enqueueYieldMs,
      });
      console.log(`[SaleWatchRecon] runDailyUniversePass: ${day} vs ${previousRow.day}: ${diffResult.exits.length} exits, ${diffResult.entries.length} entries`);
    } else {
      console.log(`[SaleWatchRecon] runDailyUniversePass: ${day} has no prior day to diff against`);
    }

    const pruneResult = pruneUniverseDays(db, { dir, keepDays: opts.keepDays, today: day });

    return {
      day,
      ran: true,
      persisted,
      previousDay: previousRow ? previousRow.day : null,
      exits: diffResult ? diffResult.exits.length : 0,
      entries: diffResult ? diffResult.entries.length : 0,
      enqueue: enqueueResult,
      prune: pruneResult,
    };
  } catch (err) {
    console.warn(`[SaleWatchRecon] runDailyUniversePass failed: ${err.message}`);
    return { day, ran: false, reason: 'error', error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Stage 2a: adjudication probe engine
//
// Probes candidates that Stage 1 queued (state IN 'exited'/'probing'/
// 'parked-watch' with next_probe_at due), reusing server/sale-watch-discovery
// .js's inspectDomainCandidate EXACTLY (one implementation rule — no
// reimplementation of adjudication logic here). Ladder-based rescheduling
// (7, 23, 30, 30 days by probe_count) governs how long a candidate stays in
// the reconstruction loop before being marked terminal.
// ---------------------------------------------------------------------------

const PROBE_LADDER_DAYS = Object.freeze([7, 23, 30, 30]);
// Hours to the next look, by probes already done, for a name that left its
// seller for a buyer's nameservers and has no built site yet.
const BUILT_SITE_WATCH_HOURS = Object.freeze([24, 24, 48, 72, 168, 384, 720, 720]);
/** True when a probe found the name off seller DNS on a destination that is not parking, a marketplace or a registrar default. */
function awaitingBuiltSite(result) {
  const d = result && result.discovery;
  if (!d || d.structurallyMoved !== true || d.parkingInfrastructure || d.stillSellerDelegated) return false;
  const ns = Array.isArray(result.buyerNameservers) ? result.buyerNameservers : [];
  if (!ns.length) return false;
  const classes = require('./nameserver-classes');
  return [classes.CLASS_HOSTING, classes.CLASS_OTHER].includes(classes.classifyNameservers(ns, awaitingBuiltSite.classify || (awaitingBuiltSite.classify = classes.buildClassifier())).klass);
}
const DEFAULT_PROBE_WAVE_SIZE = 1500;
const DEFAULT_PROBE_CONCURRENCY = 15;
const DEFAULT_PROBE_TIMEOUT_MS = 120000;
// The probes stage takes new rows for at least this share of its limit, and
// otherwise until one probe deadline plus this margin before the limit.
const PROBE_STAGE_MIN_SHARE = 0.5;
const PROBE_STAGE_MARGIN_MS = 30000;
const DEFAULT_STAGE_TIMEOUTS = Object.freeze({
  ingest: 600000,
  rdapSweep: 1200000,
  transferScreen: 900000,
  probes: 1500000,
  kits: 300000,
});
const STAGE_TIMEOUT_ENV = Object.freeze({
  ingest: 'DOMAINSCOUT_SALE_WATCH_STAGE_INGEST_TIMEOUT_MS',
  rdapSweep: 'DOMAINSCOUT_SALE_WATCH_STAGE_RDAPSWEEP_TIMEOUT_MS',
  transferScreen: 'DOMAINSCOUT_SALE_WATCH_STAGE_TRANSFERSCREEN_TIMEOUT_MS',
  probes: 'DOMAINSCOUT_SALE_WATCH_STAGE_PROBES_TIMEOUT_MS',
  kits: 'DOMAINSCOUT_SALE_WATCH_STAGE_KITS_TIMEOUT_MS',
});
const DEFAULT_WAVE_MAX_MS = 3300000;
let activeWave = null; // null when idle, else { startedAt: epoch ms, stage: string }

/**
 * Resolves the effective timeout for one named wave stage: opts override
 * (tests), else the stage's env var (DOMAINSCOUT_SALE_WATCH_STAGE_<NAME>
 * _TIMEOUT_MS), else the fixed default above.
 */
function stageTimeoutMs(name, opts) {
  const override = opts && opts.stageTimeouts && opts.stageTimeouts[name];
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  const fromEnv = parseInt(process.env[STAGE_TIMEOUT_ENV[name]], 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_STAGE_TIMEOUTS[name];
}

/**
 * Resolves the whole-wave ceiling used by the stuck-wave watchdog: opts
 * override (tests), else env DOMAINSCOUT_SALE_WATCH_WAVE_MAX_MS, else the
 * fixed default. A guard older than this is abandoned rather than blocking
 * every subsequent wave forever (the 2026-09-17 incident: 31 hours of
 * hourly cron waves skipped on a boolean guard that never cleared).
 */
function waveMaxMs(opts) {
  const override = opts && opts.waveMaxMs;
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  const fromEnv = parseInt(process.env.DOMAINSCOUT_SALE_WATCH_WAVE_MAX_MS, 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_WAVE_MAX_MS;
}

/**
 * Shared per-stage deadline wrapper for runProbeWave. Races `fn()` against
 * `timeoutMs`: on completion inside the deadline logs the elapsed time and
 * returns fn's resolved value; on expiry logs a warning and returns null so
 * the wave proceeds to the next stage instead of hanging on it forever (the
 * incident this guards against: one stage that never settles must never
 * park the whole wave). The abandoned promise, if `fn` later settles, is
 * simply ignored here — callers that need cleanup handle it themselves.
 * Rejections from `fn` propagate normally through the returned promise so
 * existing per-stage try/catch call sites are unaffected.
 */
async function runStage(name, fn, timeoutMs) {
  const start = Date.now();
  const timedOut = Symbol('stage-timeout');
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOut), timeoutMs);
  });
  try {
    const winner = await Promise.race([fn(), timeoutPromise]);
    if (winner === timedOut) {
      console.warn(`[SaleWatchRecon] stage ${name} timed out after ${timeoutMs}ms; continuing`);
      return null;
    }
    console.log(`[SaleWatchRecon] stage ${name}: ${Date.now() - start}ms`);
    return winner;
  } finally {
    clearTimeout(timer);
  }
}

// Per-wave backlog slices. 2026-11-07: the first wave after a three-day
// outage tried rdapSweep limit 20000 and transferScreen limit 4000 at once.
// Each wave now takes a bounded slice; the remainder drains across later
// hourly waves. The legacy env limits still apply as an upper bound.
// 2026-11-26: the registry sweep takes 6000 a wave (about eight minutes at its
// own pace, inside its 20-minute stage limit) so re-admitted shared-DNS
// departures are checked in a day or two instead of a week.
const DEFAULT_BACKLOG_SLICES = Object.freeze({ rdapSweep: 6000, transferScreen: 1000, transferScreenHighSignal: 3000 });
// Movement days the transfer screen works back through for unchecked rows.
const TRANSFER_SCREEN_BACKLOG_DAYS = 14;
function waveBacklogSlices(opts = {}) {
  const pick = (key, sliceEnv, legacyEnv, legacyDefault) => {
    const o = opts.backlogSlices && Number(opts.backlogSlices[key]);
    if (Number.isFinite(o) && o > 0) return Math.floor(o);
    const slice = parseInt(process.env[sliceEnv], 10);
    const legacy = parseInt(process.env[legacyEnv], 10) || legacyDefault;
    return Math.min(legacy, Number.isFinite(slice) && slice > 0 ? slice : DEFAULT_BACKLOG_SLICES[key]);
  };
  return {
    rdapSweep: pick('rdapSweep', 'DOMAINSCOUT_SALE_WATCH_RDAP_SWEEP_SLICE', 'DOMAINSCOUT_SALE_WATCH_RDAP_SWEEP', 20000),
    transferScreen: pick('transferScreen', 'DOMAINSCOUT_SALE_WATCH_TRANSFER_SCREEN_SLICE', 'DOMAINSCOUT_SALE_WATCH_TRANSFER_SCREEN_LIMIT', 4000),
    transferScreenHighSignal: pick('transferScreenHighSignal', 'DOMAINSCOUT_SALE_WATCH_TRANSFER_SCREEN_HIGH_SIGNAL', 'DOMAINSCOUT_SALE_WATCH_TRANSFER_SCREEN_HIGH_SIGNAL_LIMIT', 20000),
  };
}

/** True for SQLite lock contention (SQLITE_BUSY*, SQLITE_LOCKED*, or "database is locked"). */
function isLockError(err) {
  if (!err) return false;
  return /^SQLITE_(BUSY|LOCKED)/.test(String(err.code || '')) || /database is (locked|busy)/i.test(String(err.message || err));
}

const DEFAULT_LOCK_RETRIES = 6;
const DEFAULT_LOCK_BACKOFF_MS = 500;
const MAX_LOCK_BACKOFF_MS = 30000;

/**
 * Runs `fn` and retries it with exponential backoff (500 ms doubling, capped
 * at 30 s, 6 retries by default) when it fails on lock contention; any other
 * error is thrown at once. 2026-11-07: "stage ingest.movement failed:
 * database is locked; continuing" skipped movement intake, so new departures
 * never arrived. Movement and discovery imports are idempotent (per-day
 * source signatures, INSERT OR IGNORE), so re-running the stage is safe.
 * `stats.lockRetries` counts retries.
 */
async function withLockRetry(name, fn, { retries = DEFAULT_LOCK_RETRIES, backoffMs = DEFAULT_LOCK_BACKOFF_MS, stats = null, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isLockError(err) || attempt >= retries) throw err;
      const wait = Math.min(MAX_LOCK_BACKOFF_MS, backoffMs * 2 ** attempt);
      if (stats) stats.lockRetries = (stats.lockRetries || 0) + 1;
      console.warn(`[SaleWatchRecon] stage ${name}: ${err.message}; retry ${attempt + 1}/${retries} in ${wait}ms`);
      await sleep(wait);
    }
  }
}

/**
 * Sets the in-memory watchdog's current stage and mirrors it onto the
 * persisted sale_watch_wave_runs row (Deliverable 4), so a wave stuck mid-
 * stage is visible in the DB even before it finishes or is abandoned.
 * Never throws — a persistence failure here must not abort the wave.
 */
function setWaveStage(db, wave, stage) {
  // Between two stages, truncate the WAL on this (off-main) handle so a long
  // backlog never leaves a multi-GB -wal behind (2026-11-07: 4 GB, never
  // shrinking, because no handle set journal_size_limit and the passive
  // autocheckpoint never reset the log while readers were active).
  if (wave.checkpointBetweenStages && wave.stage && wave.stage !== stage) {
    wave.wal = checkpointWal(db, { mode: 'TRUNCATE' });
    if (wave.wal) (wave.walCheckpoints || (wave.walCheckpoints = [])).push({ after: wave.stage, ...wave.wal });
  }
  wave.stage = stage;
  if (typeof wave.onStage === 'function') {
    try { wave.onStage(stage, wave.wal || null); } catch (_) { /* advisory */ }
  }
  if (wave.runId != null) {
    try {
      db.prepare('UPDATE sale_watch_wave_runs SET stage = ? WHERE id = ?').run(stage, wave.runId);
    } catch (err) {
      console.warn(`[SaleWatchRecon] wave stage persistence failed: ${err.message}`);
    }
  }
}

/**
 * Closes out one sale_watch_wave_runs row: writes finished_at plus either
 * summary_json (successful completion) or reason (error/abandoned), then
 * trims the table to the most recent 500 rows. Never throws.
 */
function closeWaveRun(db, runId, { summary, reason } = {}) {
  if (runId == null) return;
  try {
    db.prepare('UPDATE sale_watch_wave_runs SET finished_at = ?, summary_json = ?, reason = ? WHERE id = ?')
      .run(new Date().toISOString(), summary ? JSON.stringify(summary) : null, reason || null, runId);
    db.prepare('DELETE FROM sale_watch_wave_runs WHERE id NOT IN (SELECT id FROM sale_watch_wave_runs ORDER BY id DESC LIMIT 500)').run();
  } catch (err) {
    console.warn(`[SaleWatchRecon] wave run persistence failed: ${err.message}`);
  }
}

function isoDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/**
 * Computes the next_probe_at ISO date for a candidate whose probe_count was
 * `probeCountBeforeThisProbe` before the probe just performed, stepping from
 * `referenceDay`. Returns null when the ladder is exhausted (terminal).
 */
function ladderNextProbeAt(probeCountBeforeThisProbe, referenceDay) {
  if (probeCountBeforeThisProbe >= PROBE_LADDER_DAYS.length) return null;
  const offsetDays = PROBE_LADDER_DAYS[probeCountBeforeThisProbe];
  const base = new Date(`${referenceDay}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + offsetDays);
  return isoDay(base);
}

/**
 * Pure priority classifier used directly (tests) and as the body of the
 * sale_watch_probe_priority SQL function registered below. `evidence` is
 * the parsed evidence_json object (or null) — never a JSON string. Lower
 * numbers probe sooner. First match wins, in this evaluation order:
 * transferring(0) > expiration/suspended/parking(5, was 4 — now sorts
 * last/worst) > operating-destination-already-seen or fresh small-cohort
 * seller/parking->hosting move(1) > fresh small-cohort ->other or
 * mid-cohort ->hosting or legacy sellerOrigin rows(2) > large-cohort bulk
 * movement(4) > everything else including unparsable evidence(3).
 */
function movementShapePriority(evidence, state) {
  if (state === 'transferring') return 0;
  const cls = evidence?.classification || evidence?.assessment?.classification;
  if (cls === 'expiration' || cls === 'registry-hold') return 5;
  if (!evidence || typeof evidence !== 'object') return 3;
  const d = delegationEvidence(evidence);
  if (d.expiration || d.suspended || d.parking) return 5;
  // A sale (a built site on a name that left its seller) is re-probed first:
  // only a fresh observation can confirm it or find real counter-evidence
  // (2026-11-07 drain incident). A likely-sale with no built site is not a
  // sale (2026-11-30) and takes its place by movement shape below; 47,000 of
  // them at the front of the queue kept names on buyer nameservers waiting.
  if (cls === 'likely-sale' && evidence.discovery?.buyerUse && !evidence.discovery?.homepage?.error) return -1;
  if (evidence.discovery?.buyerUse && !evidence.discovery?.homepage?.error) return 1;
  const movement = evidence.discovery?.movement;
  if (movement) {
    const cohort = Number(movement.cohortSize || 0);
    const currentClass = movement.currentClass;
    if (cohort < 10 && currentClass === 'hosting') return 1;
    if (cohort < 10 && currentClass === 'other') return 2;
    if (cohort >= 10 && cohort < 100 && currentClass === 'hosting') return 2;
    if (cohort >= 100) return 4;
  } else if (d.sellerOrigin && d.destinationObserved) {
    return 4;
  }
  return 3;
}

// First-probe tiers (persisted in probe_priority, lower probes sooner).
// Tier 1: an unprobed (probe_count 0) departure on a non-kit destination,
// FIRST_PROBE_PRIORITY + score. Tier 2: an unprobed member of a destination
// batch / portfolio kit, KIT_FIRST_PROBE_PRIORITY + score; selectDueCandidates
// lifts KIT_SAMPLE_PER_BATCH members of each kit back into tier 1. Re-probes
// keep the movement-shape scale (-1..5), so every unprobed row outranks them.
// score = 0 for transferring, else 1 + 2*alphaRank + themeRank (0..6).
const FIRST_PROBE_PRIORITY = -100;
const KIT_FIRST_PROBE_PRIORITY = -50;
const PRIORITY_TIER_SPAN = 10;
const KIT_SAMPLE_PER_BATCH = 3;
// An unprobed expiration / registry-hold / suspension row is deferred to 6
// (after every re-probe). Distinct from the legacy 5 so the backfill can
// re-score legacy 5 rows (e.g. a DNS parking destination) into tier 1.
const FIRST_PROBE_DEFERRED_PRIORITY = 6;
const FIRST_PROBE_SLA_HOURS = 24;
const ALPHA_RANK = Object.freeze({ alpha: 0, standard: 1, weak: 2 });

function firstProbeNameScore(domain, evidence) {
  let alphaRank = 2;
  let themeRank = 1;
  try { alphaRank = ALPHA_RANK[require('./domain-quality').assessNameAlpha(domain).tier] ?? 2; } catch { alphaRank = 2; }
  try { themeRank = require('./sale-watch-search').buildSearchDocument(domain, evidence).theme ? 0 : 1; } catch { themeRank = 1; }
  return alphaRank * 2 + themeRank;
}

/**
 * Pure: the destination batch / portfolio-kit key of a row, or null. A kit is
 * a title kit marked by markAdoptionKits, an adjudicated portfolio-kit, or a
 * departure whose destination nameserver set took BATCH_MIN_NAMES+ names.
 */
function probeKitKey(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const kit = evidence.discovery?.kit;
  if (kit && kit.key) return `title:${kit.key}`;
  const movement = evidence.discovery?.movement;
  const { BATCH_MIN_NAMES } = require('./sale-watch-candidates');
  if (movement && Number(movement.cohortSize || 0) >= BATCH_MIN_NAMES) {
    const key = nsSetKey(movement.currentNameservers || []);
    if (key) return `ns:${key}`;
  }
  const cls = evidence.classification || evidence.assessment?.classification;
  if (cls === 'portfolio-kit') return 'class:portfolio-kit';
  return null;
}

/**
 * Pure priority classifier used directly (tests) and as the body of the
 * sale_watch_probe_priority SQL function. Without a probeCount context it is
 * the movement-shape scale (movementShapePriority). With probeCount 0 the row
 * is a first probe: tier 1 (or tier 2 for a kit), scored by assessNameAlpha
 * and Sale Watch theme tags. A DNS parking destination alone never defers a
 * first probe; expiration / registry-hold / suspension still rank 5.
 */
function movementProbePriority(evidence, state, { probeCount, domain } = {}) {
  const shape = movementShapePriority(evidence, state);
  if (probeCount === undefined || probeCount === null || Number(probeCount) !== 0) return shape;
  const ev = evidence && typeof evidence === 'object' ? evidence : null;
  if (state !== 'transferring') {
    const cls = ev?.classification || ev?.assessment?.classification;
    if (cls === 'expiration' || cls === 'registry-hold') return FIRST_PROBE_DEFERRED_PRIORITY;
    if (ev) {
      const d = delegationEvidence(ev);
      if (d.expiration || d.suspended) return FIRST_PROBE_DEFERRED_PRIORITY;
    }
  }
  const score = state === 'transferring' ? 0 : 1 + firstProbeNameScore(domain || ev?.domain || '', ev);
  return (probeKitKey(ev) ? KIT_FIRST_PROBE_PRIORITY : FIRST_PROBE_PRIORITY) + score;
}

function refreshProbePriority(selectStmt, updateStmt, domain) {
  const row = selectStmt.get(domain);
  if (!row) return;
  let evidence = null;
  try { evidence = JSON.parse(row.evidence_json || 'null'); } catch { evidence = null; }
  let priority = 3;
  try { priority = movementProbePriority(evidence, row.state, { probeCount: row.probe_count, domain }); } catch { priority = 3; }
  updateStmt.run(priority, domain);
}

/**
 * Selects candidates due for probing: state IN ('exited','probing',
 * 'parked-watch') AND next_probe_at <= now, ordered by persisted
 * probe_priority: first probes (tier 1, including a KIT_SAMPLE_PER_BATCH
 * sample of each kit), then the rest of the kits, then re-probes (newest
 * exit_observed_day first within priorities <= 2, oldest-first for 3-5).
 */
/**
 * Backfills rows written before probe_priority existed (bounded per call,
 * default 20000) on the caller's `db` handle. Must be called with a
 * writable connection — selectDueCandidates below never calls this itself
 * because it may run on a readonly worker connection in production; an
 * UPDATE attempted there caused "attempt to write a readonly database" and
 * silently failed every probe wave.
 */
function backfillProbePriority(db, { limit = 20000 } = {}) {
  // NULL rows, plus unprobed live rows still on the pre-first-probe scale
  // (-1..5). Converges: a first-probe priority is always <=
  // KIT_FIRST_PROBE_PRIORITY + span or exactly FIRST_PROBE_DEFERRED_PRIORITY.
  const staleRows = db.prepare(`SELECT domain, state, probe_count, evidence_json FROM sale_watch_candidates
    WHERE probe_priority IS NULL
      OR (probe_count = 0 AND probe_priority BETWEEN -1 AND 5 AND next_probe_at IS NOT NULL
        AND state IN ('exited','probing','parked-watch','detected','transferring'))
    LIMIT ?`).all(limit);
  if (!staleRows.length) return { backfilled: 0 };
  const setPriority = db.prepare('UPDATE sale_watch_candidates SET probe_priority = ? WHERE domain = ?');
  const backfill = db.transaction((rows) => {
    for (const row of rows) {
      let evidence = null;
      try { evidence = JSON.parse(row.evidence_json || 'null'); } catch { evidence = null; }
      let priority = 3;
      try { priority = movementProbePriority(evidence, row.state, { probeCount: row.probe_count, domain: row.domain }); } catch { priority = 3; }
      setPriority.run(priority, row.domain);
    }
  });
  backfill(staleRows);
  return { backfilled: staleRows.length };
}

function yieldTick() {
  return require('./sale-watch-yield').yieldBetweenTransactions();
}

// The probe-priority backfill covers only rows due for a probe within this
// many days; rows scheduled later are scored by a later pass once due.
const PROBE_PRIORITY_DUE_DAYS = 7;
// Key rows one probe-priority statement reads (see drainProbeBacklog).
const KEY_WALK_PAGE = 20000;

function tableExists(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name); } catch { return false; }
}

/**
 * Cheap first-probe priority (probe_count 0) from the STORED search document
 * only: theme tags (sale_watch_search_docs.theme), the kit flag, the
 * destination set key and its per-day cohort (sale_watch_destination_day),
 * plus assessNameAlpha on the domain. No buildSearchDocument and no evidence
 * JSON parse. Same tiers and score as movementProbePriority: an expiry or
 * suspension destination defers to FIRST_PROBE_DEFERRED_PRIORITY; a kit
 * (title kit / portfolio kit, or a destination cohort >= BATCH_MIN_NAMES) is
 * KIT_FIRST_PROBE_PRIORITY + score; anything else FIRST_PROBE_PRIORITY + score.
 */
function storedFirstProbePriority({ domain, state, theme = null, kit = null, destinationKey = null, cohort = null } = {}) {
  if (state !== 'transferring' && destinationKey) {
    const hosts = String(destinationKey).split(',').filter(Boolean);
    const d = delegationEvidence({ sellerNameservers: [], buyerNameservers: hosts });
    if (d.expiration || d.suspended) return FIRST_PROBE_DEFERRED_PRIORITY;
  }
  let score = 0;
  if (state !== 'transferring') {
    let alphaRank = 2;
    try { alphaRank = ALPHA_RANK[require('./domain-quality').assessNameAlpha(domain).tier] ?? 2; } catch { alphaRank = 2; }
    score = 1 + alphaRank * 2 + (theme ? 0 : 1);
  }
  const { BATCH_MIN_NAMES } = require('./sale-watch-candidates');
  const isKit = Number(kit) === 1 || Number(cohort || 0) >= BATCH_MIN_NAMES;
  return (isKit ? KIT_FIRST_PROBE_PRIORITY : FIRST_PROBE_PRIORITY) + score;
}

/**
 * Off-main probe backlog pass, run by the Sale Watch indexer worker
 * (server/sale-watch-index-worker.js) on its own writable connection:
 *   1. pulls next_probe_at back to the departure day for every live
 *      never-probed row scheduled more than 24 h after its departure, in
 *      rowid-range transactions of `chunk` rows;
 *   2. recomputes probe_priority for the stale backlog (pre-first-probe scale
 *      or NULL) restricted to rows DUE within `dueDays` (default 7), newest
 *      exit_observed_day first, in `batch`-row transactions. First probes are
 *      scored from the stored search document (storedFirstProbePriority), never
 *      by rebuilding it or parsing evidence. Each UPDATE re-checks state,
 *      probe_count and the old priority so a concurrent probe write is never undone.
 * Writable handle only. Never runs on the HTTP thread in production.
 */
async function drainProbeBacklog(db, { batch = 200, chunk = 5000, maxSweeps = 3, onBatch = null, onProgress = null, now = null, dueDays = PROBE_PRIORITY_DUE_DAYS } = {}) {
  const nowMs = Date.parse(new Date(now || Date.now()).toISOString());
  // Only rows still scheduled in the future are pulled back; a row already due stays as is.
  const nowIso = new Date(nowMs).toISOString();
  const horizon = new Date(nowMs + Math.max(0, Number(dueDays) || 0) * 86400000).toISOString();
  const started = Date.now();
  const size = Math.max(1, Math.floor(Number(batch)) || 200);
  const step = Math.max(1, Math.floor(Number(chunk)) || 5000);
  let dueCorrected = 0;
  // 2026-11-12 production (1.4 M window candidates): every pass spent ~14 min
  // here walking the wide candidates table (rowid-range UPDATEs, keyset
  // selects that matched nothing, a closing COUNT), each a long read that
  // pinned the WAL while the wave wrote. Once the narrow candidate keys are
  // backfilled the same predicates are evaluated on the keys table (it
  // mirrors every column they read), paged by primary key so no statement
  // reads more than KEY_WALK_PAGE small rows, and candidates is touched only
  // by primary key for the rows that matched. Every write still re-checks the
  // predicate on the candidates row, so a lagging key can only skip a row.
  const K = require('./sale-watch-candidate-keys');
  const keyed = K.candidateKeysReady(db);
  const onKeys = sql => sql.replace(/\bc\./g, 'k.');
  const walkKeys = async (flagSql, params, onHit) => {
    const page = db.prepare(`SELECT k.domain AS domain, k.exit_observed_day AS day, k.rid AS rid, CASE WHEN ${flagSql} THEN 1 ELSE 0 END AS hit
      FROM ${K.TABLE} k WHERE k.domain > @after ORDER BY k.domain LIMIT ${KEY_WALK_PAGE}`);
    let after = '';
    for (;;) {
      const rows = page.all({ ...params, after });
      for (const row of rows) if (row.hit) onHit(row);
      if (rows.length < KEY_WALK_PAGE) break;
      after = rows[rows.length - 1].domain;
      await yieldTick();
    }
  };
  if (keyed) {
    const late = [];
    await walkKeys(`k.next_probe_at > @now AND ${onKeys(FIRST_PROBE_LATE_SQL)}`, { now: nowIso }, row => late.push(row.domain));
    const fixOne = db.prepare(`UPDATE sale_watch_candidates AS c SET next_probe_at = c.exit_observed_day
      WHERE c.domain = ? AND c.next_probe_at > ? AND ${FIRST_PROBE_LATE_SQL}`);
    const fixMany = db.transaction(domains => { let n = 0; for (const d of domains) n += fixOne.run(d, nowIso).changes; if (onBatch) onBatch(db); return n; });
    for (let i = 0; i < late.length; i += size) {
      dueCorrected += fixMany(late.slice(i, i + size));
      await yieldTick();
    }
  } else {
    const top = Number(db.prepare('SELECT MAX(rowid) AS n FROM sale_watch_candidates').get().n || 0);
    const fixDue = db.prepare(`UPDATE sale_watch_candidates AS c SET next_probe_at = c.exit_observed_day
      WHERE c.rowid > ? AND c.rowid <= ? AND c.next_probe_at > ? AND ${FIRST_PROBE_LATE_SQL}`);
    const fixRange = db.transaction((lo, hi) => { const n = fixDue.run(lo, hi, nowIso).changes; if (onBatch) onBatch(db); return n; });
    for (let lo = 0; lo < top; lo += step) {
      dueCorrected += fixRange(lo, lo + step);
      await yieldTick();
    }
  }
  const docs = tableExists(db, 'sale_watch_search_docs');
  const census = docs && tableExists(db, 'sale_watch_destination_day');
  const docCols = docs ? 'd.theme AS theme, d.kit AS kit, d.destination_key AS dkey' : 'NULL AS theme, NULL AS kit, NULL AS dkey';
  const cohortCol = census
    ? "(SELECT SUM(dd.n) FROM sale_watch_destination_day dd WHERE dd.day = d.report_day AND dd.ns_key = d.destination_key AND d.destination_key <> '') AS cohort"
    : 'NULL AS cohort';
  const join = docs ? 'LEFT JOIN sale_watch_search_docs d ON d.domain = c.domain' : '';
  const cols = `c.rowid AS rid, c.domain, c.state, c.probe_count, c.probe_priority AS old, c.exit_observed_day AS day, ${docCols}, ${cohortCol}`;
  const DUE_SQL = 'c.next_probe_at IS NOT NULL AND c.next_probe_at <= @horizon';
  const dated = db.prepare(`SELECT ${cols} FROM sale_watch_candidates c ${join}
    WHERE c.exit_observed_day IS NOT NULL AND (c.exit_observed_day, c.rowid) < (@day, @rid) AND ${STALE_PRIORITY_SQL} AND ${DUE_SQL}
    ORDER BY c.exit_observed_day DESC, c.rowid DESC LIMIT @take`);
  const undated = db.prepare(`SELECT ${cols} FROM sale_watch_candidates c ${join}
    WHERE c.exit_observed_day IS NULL AND c.rowid > @rid AND ${STALE_PRIORITY_SQL} AND ${DUE_SQL}
    ORDER BY c.rowid LIMIT @take`);
  // Re-probe rows with a NULL priority (written before the column) keep the
  // movement-shape scale, which needs the evidence; they are rare.
  const evidenceOf = db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?');
  const priorityOf = row => {
    try {
      if (Number(row.probe_count) === 0) {
        return storedFirstProbePriority({ domain: row.domain, state: row.state, theme: row.theme, kit: row.kit, destinationKey: row.dkey, cohort: row.cohort });
      }
      let evidence = null;
      try { evidence = JSON.parse((evidenceOf.get(row.domain) || {}).evidence_json || 'null'); } catch { evidence = null; }
      return movementProbePriority(evidence, row.state, { probeCount: row.probe_count, domain: row.domain });
    } catch { return 3; }
  };
  const setPriority = db.prepare(`UPDATE sale_watch_candidates SET probe_priority = @priority
    WHERE domain = @domain AND probe_count IS @probeCount AND state IS @state AND probe_priority IS @old`);
  const write = db.transaction(rows => {
    let n = 0;
    for (const row of rows) {
      n += setPriority.run({ priority: priorityOf(row), domain: row.domain, probeCount: row.probe_count, state: row.state, old: row.old }).changes;
    }
    if (onBatch) onBatch(db);
    return n;
  });
  let backfilled = 0;
  let examined = 0;
  let pages = 0;
  let sweeps = 0;
  const order = [];
  let remaining = 0;
  if (keyed) {
    const staleDue = `${onKeys(STALE_PRIORITY_SQL)} AND ${onKeys(DUE_SQL)}`;
    const byDomain = db.prepare(`SELECT ${cols} FROM sale_watch_candidates c ${join}
      WHERE c.domain = @domain AND ${STALE_PRIORITY_SQL} AND ${DUE_SQL}`);
    // Same order as the unkeyed selects: dated rows newest departure first, then undated by rowid.
    const newestFirst = (x, y) => {
      if (x.day == null || y.day == null) return x.day == null && y.day == null ? x.rid - y.rid : (x.day == null ? 1 : -1);
      return x.day === y.day ? y.rid - x.rid : (x.day < y.day ? 1 : -1);
    };
    for (; sweeps < Math.max(1, maxSweeps);) {
      sweeps += 1;
      const hits = [];
      await walkKeys(staleDue, { horizon }, row => hits.push(row));
      remaining = hits.length;
      if (!hits.length) break;
      hits.sort(newestFirst);
      let sweepWritten = 0;
      for (let i = 0; i < hits.length; i += size) {
        const rows = hits.slice(i, i + size).map(hit => byDomain.get({ domain: hit.domain, horizon })).filter(Boolean);
        if (rows.length) sweepWritten += write(rows);
        examined += rows.length;
        pages += 1;
        if (order.length < 50) for (const r of rows) if (order.length < 50) order.push(r.domain);
        if (onProgress && pages % 100 === 0) { try { onProgress({ phase: 'probe-priority', indexed: backfilled + sweepWritten, examined, ms: Date.now() - started }); } catch (_) { /* advisory */ } }
        await yieldTick();
      }
      backfilled += sweepWritten;
      remaining = Math.max(0, hits.length - sweepWritten);
      if (!sweepWritten) break;
    }
    // A sweep that wrote rows may leave rows a concurrent write changed: recount.
    if (remaining > 0) { remaining = 0; await walkKeys(staleDue, { horizon }, () => { remaining += 1; }); }
  } else {
    for (; sweeps < Math.max(1, maxSweeps);) {
      sweeps += 1;
      let sweepWritten = 0;
      let day = '￿';
      let rid = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = dated.all({ day, rid, take: size, horizon });
        if (!rows.length) break;
        sweepWritten += write(rows);
        examined += rows.length;
        pages += 1;
        if (order.length < 50) for (const r of rows) if (order.length < 50) order.push(r.domain);
        day = rows[rows.length - 1].day;
        rid = rows[rows.length - 1].rid;
        if (onProgress && pages % 100 === 0) { try { onProgress({ phase: 'probe-priority', indexed: backfilled + sweepWritten, examined, ms: Date.now() - started }); } catch (_) { /* advisory */ } }
        await yieldTick();
        if (rows.length < size) break;
      }
      let urid = 0;
      for (;;) {
        const rows = undated.all({ rid: urid, take: size, horizon });
        if (!rows.length) break;
        sweepWritten += write(rows);
        examined += rows.length;
        pages += 1;
        urid = rows[rows.length - 1].rid;
        await yieldTick();
        if (rows.length < size) break;
      }
      backfilled += sweepWritten;
      if (!sweepWritten) break;
      const left = db.prepare(`SELECT 1 FROM sale_watch_candidates c WHERE ${STALE_PRIORITY_SQL} AND ${DUE_SQL} LIMIT 1`).get({ horizon });
      if (!left) break;
    }
    remaining = db.prepare(`SELECT COUNT(*) AS n FROM sale_watch_candidates c WHERE ${STALE_PRIORITY_SQL} AND ${DUE_SQL}`).get({ horizon }).n;
  }
  const ms = Date.now() - started;
  return { backfilled, examined, pages, sweeps, remaining, dueCorrected, dueHorizon: horizon, firstOrder: order, ms, rowsPerSec: ms > 0 ? Math.round(examined * 1000 / ms) : examined };
}

function computeEligibleBacklog(db, { now } = {}) {
  const nowIso = new Date(now || Date.now()).toISOString();
  const src = dueSource(db);
  if (src.indexed) {
    return db.prepare(`SELECT COUNT(*) AS c FROM ${src.from} WHERE ${src.where} AND k.next_probe_at <= ? AND k.last_stream != 'historical-departure'`).get(nowIso).c;
  }
  const eligible = `state IN ('exited','probing','parked-watch','detected','transferring') AND ${ELIGIBLE_SIGNAL_SQL} AND next_probe_at IS NOT NULL AND next_probe_at <= ? AND last_stream != 'historical-departure'`;
  return db.prepare(`SELECT COUNT(*) AS c FROM sale_watch_candidates WHERE ${eligible}`).get(nowIso).c;
}

// Due-population source for counts in the wave child and coverage. Once the
// candidate keys are backfilled this is the partial due index on the narrow
// key table (no candidates scan, no evidence_json pages); before that it is
// the legacy candidates query. The key columns mirror the candidate columns.
function dueSource(db) {
  const K = require('./sale-watch-candidate-keys');
  if (!K.candidateKeysReady(db)) return { indexed: false };
  return { indexed: true, from: `${K.TABLE} k INDEXED BY idx_${K.TABLE}_due`, where: K.keyDueSql('k') };
}

/**
 * First-probe health (read-only): eligible, non-legacy live rows with
 * probe_count 0 whose next_probe_at has passed. overdue / nonKitOverdue /
 * kitOverdue counts, the oldest overdue age in hours (from next_probe_at),
 * the oldest departure day, and pastSla = overdue rows whose departure is
 * older than FIRST_PROBE_SLA_HOURS. Kit membership is read from the
 * persisted kit-tier probe_priority range.
 */
function firstProbeHealth(db, { now } = {}) {
  const nowMs = new Date(now || Date.now()).getTime();
  const nowIso = new Date(nowMs).toISOString();
  const slaDay = new Date(nowMs - FIRST_PROBE_SLA_HOURS * 3600 * 1000).toISOString().slice(0, 10);
  const kitLo = KIT_FIRST_PROBE_PRIORITY;
  const kitHi = KIT_FIRST_PROBE_PRIORITY + PRIORITY_TIER_SPAN - 1;
  const src = dueSource(db);
  const fromSql = src.indexed ? src.from : 'sale_watch_candidates';
  const whereSql = src.indexed
    ? `${src.where} AND k.probe_count = 0 AND k.next_probe_at <= ? AND k.last_stream != 'historical-departure'`
    : `state IN ('exited','probing','parked-watch','detected','transferring') AND ${ELIGIBLE_SIGNAL_SQL}
      AND probe_count = 0 AND next_probe_at IS NOT NULL AND next_probe_at <= ? AND last_stream != 'historical-departure'`;
  const row = db.prepare(`SELECT COUNT(*) AS overdue,
      SUM(CASE WHEN probe_priority BETWEEN ${kitLo} AND ${kitHi} THEN 1 ELSE 0 END) AS kitOverdue,
      SUM(CASE WHEN COALESCE(exit_observed_day,'') <> '' AND exit_observed_day < ? THEN 1 ELSE 0 END) AS pastSla,
      MIN(next_probe_at) AS oldestDueAt, MIN(NULLIF(exit_observed_day,'')) AS oldestDepartureDay
    FROM ${fromSql}
    WHERE ${whereSql}`).get(slaDay, nowIso);
  const overdue = Number(row.overdue) || 0;
  const kitOverdue = Number(row.kitOverdue) || 0;
  const dueMs = row.oldestDueAt ? Date.parse(row.oldestDueAt) : NaN;
  return {
    overdue,
    nonKitOverdue: overdue - kitOverdue,
    kitOverdue,
    pastSla: Number(row.pastSla) || 0,
    slaHours: FIRST_PROBE_SLA_HOURS,
    oldestDueAt: row.oldestDueAt || null,
    oldestOverdueHours: Number.isFinite(dueMs) ? Math.max(0, Math.floor((nowMs - dueMs) / 3600000)) : null,
    oldestDepartureDay: row.oldestDepartureDay || null,
  };
}

// The probe-wave scheduler runs on an hourly cadence (see
// server/sale-watch-scheduler.js's DEFAULT_INTERVAL_MS / the maintenance
// interval that calls runProbeWave in server/index.js); 24 runs/day is the
// number of wave opportunities available to clear one day's eligible
// backlog within 24 hours.
const WAVE_CADENCE_RUNS_PER_DAY = 24;

// Wave size scaled to the CURRENT eligible (non-legacy, non-excluded) due
// backlog so probing keeps pace with real departure volume instead of being
// capped at a fixed constant regardless of backlog size (the measured
// 2026-09-22 problem: ~1,500 eligible departures, only 1,528 total
// inspected for the whole multi-day window). Never returns less than
// DEFAULT_PROBE_WAVE_SIZE, so a small backlog keeps the old floor.
function computeWaveSize(db, { now, cadenceRuns = WAVE_CADENCE_RUNS_PER_DAY, floor = DEFAULT_PROBE_WAVE_SIZE } = {}) {
  const backlog = computeEligibleBacklog(db, { now });
  const scaled = Math.ceil(backlog / cadenceRuns);
  return Math.max(floor, scaled);
}

const RECENT_DEPARTURE_PRIORITY_DAYS = 3;
// Seller / marketplace departures (key seller_dep) inside this window are
// probed ahead of every other due row while unprobed or carrying transfer
// evidence (2026-11-07: the 3-day urgent tier mixed them with the parking
// flood sharing last_stream 'zone-seller-departure' and dropped kit members).
const SELLER_DEPARTURE_PRIORITY_DAYS = 14;

// Inside the seller-departure tier a never-probed row is probed before every
// re-probe, whatever stream it arrived through (2026-11-10: unprobed seller
// departures from discovery intake, last_stream 'historical-departure', sorted
// behind 8,000 hourly re-probes and waited two weeks for a first probe).
// `cutoff` is the bound seller-cutoff parameter.
function sellerFirstCheckSql(cutoff) {
  return `CASE WHEN _seller = 1 AND exit_observed_day >= ${cutoff} AND COALESCE(probe_count,0) = 0 THEN 0 ELSE 1 END`;
}

// Indexed due selection (2026-11-07: wave 1162 was killed on a cold page cache
// while the legacy query read every due row's evidence_json overflow pages and
// parsed it in JS; 2026-12-14: waves 2451 & 2453 hit the 55-min kill limit
// while unbounded scans of idx_sale_watch_candidate_keys_due did hundreds of
// thousands of random WITHOUT ROWID lookups before LIMIT). Now:
//   1. Urgent recent seller departures (Afternic, HugeDomains, Atom, etc.) are
//      drawn directly from the tiny partial seller index first.
//   2. The general due index scan is strictly bounded (newest-due slice for
//      priority ranking, oldest-due slice for remainder fill) so selectDue
//      always finishes in sub-second time regardless of total backlog size.
const DUE_KEY_SCAN_MIN = 30000;
function selectDueFromKeys(db, { nowDay, cappedLimit, recentCutoff, sellerCutoff }) {
  const K = require('./sale-watch-candidate-keys');
  const T = K.TABLE;
  const kitLo = KIT_FIRST_PROBE_PRIORITY;
  const kitHi = KIT_FIRST_PROBE_PRIORITY + PRIORITY_TIER_SPAN - 1;
  const kitLift = KIT_FIRST_PROBE_PRIORITY - FIRST_PROBE_PRIORITY;
  const priorityLimit = Math.max(1, Math.ceil(cappedLimit * 0.9));
  const priorityExpr = `COALESCE(k.probe_priority, (SELECT sale_watch_probe_priority(c.evidence_json, c.state, c.probe_count, c.domain) FROM sale_watch_candidates c WHERE c.domain = k.domain))`;
  const urgentTierExpr = `CASE WHEN _seller = 1 AND exit_observed_day >= @seller AND (COALESCE(probe_count,0) = 0 OR _sig = 1) THEN 0
    WHEN _eff < 5 AND NOT (_eff BETWEEN ${kitLo} AND ${kitHi}) AND (likely_ev = 1 OR (exit_observed_day >= @recent AND COALESCE(probe_count,0) = 0 AND last_stream IN ('zone-seller-departure','historical-departure'))) THEN 1 ELSE 2 END`;
  const rankedLegacyTierExpr = `CASE WHEN last_stream = 'historical-departure' AND likely_ev = 0 THEN 1 ELSE 0 END`;
  const firstCheckExpr = sellerFirstCheckSql('@seller');

  // Step 1: Urgent recent seller departures via the small partial seller index.
  const sellerScanCap = Math.max(priorityLimit * 4, DUE_KEY_SCAN_MIN);
  const urgentSellerDomains = db.prepare(`WITH seller_due AS (
      SELECT k.domain, k.next_probe_at, k.probe_count, k.exit_observed_day, k.last_stream, k.likely_ev, k.kit_key,
        k.seller_dep AS _seller, (k.ev_valid = 1 AND k.sig_ev = 1) AS _sig, ${priorityExpr} AS _p
      FROM ${T} k INDEXED BY idx_${T}_seller
      WHERE ${K.keySellerSql('k')} AND k.exit_observed_day >= @seller AND k.next_probe_at IS NOT NULL AND k.next_probe_at <= @now
        AND (COALESCE(k.probe_count,0) = 0 OR (k.ev_valid = 1 AND k.sig_ev = 1))
      ORDER BY k.exit_observed_day DESC, k.domain
      LIMIT @sellerScanCap
    ),
    kits AS (SELECT *, CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN ROW_NUMBER() OVER (
      PARTITION BY CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN COALESCE(kit_key, domain) ELSE NULL END
      ORDER BY _p, exit_observed_day DESC, domain) END AS _kit_rank FROM seller_due),
    ranked AS (SELECT *, CASE WHEN _kit_rank <= ${KIT_SAMPLE_PER_BATCH} THEN _p - ${kitLift} ELSE _p END AS _eff FROM kits)
    SELECT domain FROM ranked
    ORDER BY ${urgentTierExpr}, ${firstCheckExpr}, ${rankedLegacyTierExpr}, _eff, CASE WHEN _eff <= 2 THEN exit_observed_day ELSE '' END DESC, next_probe_at, domain
    LIMIT @limit`)
    .all({ now: nowDay, recent: recentCutoff, seller: sellerCutoff, sellerScanCap, limit: priorityLimit }).map(r => r.domain);

  let prioritizedDomains = urgentSellerDomains;
  if (prioritizedDomains.length < priorityLimit) {
    const need = priorityLimit - prioritizedDomains.length;
    const dueScanCap = Math.max(priorityLimit * 6, DUE_KEY_SCAN_MIN);
    const chosenSet = new Set(prioritizedDomains);
    const dueSql = `SELECT k.domain, k.next_probe_at, k.probe_count, k.exit_observed_day, k.last_stream, k.likely_ev, k.kit_key, k.seller_dep AS _seller, (k.ev_valid = 1 AND k.sig_ev = 1) AS _sig, ${priorityExpr} AS _p
      FROM ${T} k INDEXED BY idx_${T}_due WHERE ${K.keyDueSql('k')} AND k.next_probe_at <= @now
      ORDER BY k.next_probe_at DESC
      LIMIT @dueScanCap`;
    const generalDomains = db.prepare(`WITH due AS (${dueSql}),
      kits AS (SELECT *, CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN ROW_NUMBER() OVER (
        PARTITION BY CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN COALESCE(kit_key, domain) ELSE NULL END
        ORDER BY _p, exit_observed_day DESC, domain) END AS _kit_rank FROM due),
      ranked AS (SELECT *, CASE WHEN _kit_rank <= ${KIT_SAMPLE_PER_BATCH} THEN _p - ${kitLift} ELSE _p END AS _eff FROM kits)
      SELECT domain FROM ranked
      ORDER BY ${urgentTierExpr}, ${firstCheckExpr}, ${rankedLegacyTierExpr}, _eff, CASE WHEN _eff <= 2 THEN exit_observed_day ELSE '' END DESC, next_probe_at, domain
      LIMIT @limit`)
      .all({ now: nowDay, recent: recentCutoff, seller: sellerCutoff, dueScanCap, limit: priorityLimit + chosenSet.size }).map(r => r.domain);
    for (const d of generalDomains) {
      if (prioritizedDomains.length >= priorityLimit) break;
      if (!chosenSet.has(d)) { chosenSet.add(d); prioritizedDomains.push(d); }
    }
    void need;
  }

  const fetch = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?');
  const rowsFor = domains => domains.map(d => fetch.get(d)).filter(Boolean);
  const prioritized = rowsFor(prioritizedDomains);
  if (prioritized.length >= cappedLimit) return prioritized;
  const remNeed = cappedLimit - prioritized.length;
  const remScanCap = Math.max(cappedLimit * 4, DUE_KEY_SCAN_MIN);
  const remainderDomains = db.prepare(`WITH rem AS (
      SELECT k.domain, k.last_stream, k.next_probe_at FROM ${T} k INDEXED BY idx_${T}_due
      WHERE ${K.keyDueSql('k')} AND k.next_probe_at <= @now
      ORDER BY k.next_probe_at ASC
      LIMIT @remScanCap
    )
    SELECT domain FROM rem
    WHERE domain NOT IN (SELECT value FROM json_each(@chosen))
    ORDER BY CASE WHEN last_stream = 'historical-departure' THEN 1 ELSE 0 END, next_probe_at, domain
    LIMIT @limit`)
    .all({ now: nowDay, remScanCap, chosen: JSON.stringify(prioritizedDomains), limit: remNeed }).map(r => r.domain);
  return [...prioritized, ...rowsFor(remainderDomains)];
}

function selectDueCandidates(db, { now, limit } = {}) {
  const nowDay = new Date(now || Date.now()).toISOString();
  const cappedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_PROBE_WAVE_SIZE;
  db.function('sale_watch_probe_priority', (json, state, probeCount, domain) => {
    let evidence = null;
    try { evidence = JSON.parse(json || 'null'); } catch { evidence = null; }
    try { return movementProbePriority(evidence, state, { probeCount, domain }); } catch { return 3; }
  });
  db.function('sale_watch_kit_key', (json) => {
    let evidence = null;
    try { evidence = JSON.parse(json || 'null'); } catch { evidence = null; }
    try { return probeKitKey(evidence); } catch { return null; }
  });
  // No write here — this must be safe on a readonly connection. Rows not
  // yet backfilled still rank correctly via the COALESCE fallback to the JS
  // priority function below; backfillProbePriority (called separately on a
  // writable handle, e.g. by runProbeWave) is what stops it being
  // re-evaluated on every subsequent wave.
  const eligible = `state IN ('exited','probing','parked-watch','detected','transferring') AND ${ELIGIBLE_SIGNAL_SQL} AND next_probe_at IS NOT NULL AND next_probe_at <= ?`;
  const priorityExpr = `COALESCE(probe_priority, sale_watch_probe_priority(evidence_json,state,probe_count,domain))`;
  // Legacy tier: every eligible (non-historical-departure) row sorts above
  // every legacy/historical row, regardless of priority bucket, so fresh
  // zone-movement departures are never starved behind the old backlog.
  const legacyTierExpr = `CASE WHEN last_stream = 'historical-departure' THEN 1 ELSE 0 END`;
  // A likely-sale verdict is never held behind the legacy tier, even when it
  // arrived through historical (discovery-file) intake.
  const likelySaleSql = `COALESCE(CASE WHEN json_valid(evidence_json) THEN COALESCE(json_extract(evidence_json,'$.classification'), json_extract(evidence_json,'$.assessment.classification')) END, '') = 'likely-sale'`;
  const rankedLegacyTierExpr = `CASE WHEN last_stream = 'historical-departure' AND NOT (${likelySaleSql}) THEN 1 ELSE 0 END`;
  // Urgent tier: a held likely-sale verdict, or a recent departure from seller /
  // marketplace infrastructure (zone-seller-departure or discovery intake) whose
  // exit falls inside RECENT_DEPARTURE_PRIORITY_DAYS and that has not been
  // probed yet, is probed before every other due row (re-probes keep their
  // place behind every first probe), so new departures reach Probably sold without waiting behind
  // the backlog. Expiry/parking/suspension shapes (_eff >= 5) and unsampled
  // portfolio-kit members (kit tier) never qualify, so kit capping holds.
  const urgentTierExpr = `CASE WHEN _seller = 1 AND exit_observed_day >= ? AND (COALESCE(probe_count,0) = 0 OR _sig = 1) THEN 0
    WHEN _eff < 5 AND NOT (_eff BETWEEN ${KIT_FIRST_PROBE_PRIORITY} AND ${KIT_FIRST_PROBE_PRIORITY + PRIORITY_TIER_SPAN - 1}) AND ((${likelySaleSql}) OR (exit_observed_day >= ? AND COALESCE(probe_count,0) = 0 AND last_stream IN ('zone-seller-departure','historical-departure'))) THEN 1 ELSE 2 END`;
  const recentCutoff = dateMinusDays(nowDay.slice(0, 10), RECENT_DEPARTURE_PRIORITY_DAYS);
  const sellerCutoff = dateMinusDays(nowDay.slice(0, 10), SELLER_DEPARTURE_PRIORITY_DAYS);
  if (require('./sale-watch-candidate-keys').candidateKeysReady(db)) {
    return selectDueFromKeys(db, { nowDay, cappedLimit, recentCutoff, sellerCutoff });
  }
  // Legacy mirrors of the key columns seller_dep and (ev_valid AND sig_ev).
  const C = 'sale_watch_candidates';
  const legacySellerSql = `(CASE WHEN json_valid(evidence_json) AND (json_extract(evidence_json,'$.discovery.movement.previousClass') = 'seller' OR json_extract(evidence_json,'$.assessment.delegation.sellerOrigin') = 1) THEN 1 ELSE 0 END)`;
  const legacySigSql = `(CASE WHEN json_valid(evidence_json) AND (${require('./sale-watch-candidate-keys').signalEvidenceClauses(C).join(' OR ')}) THEN 1 ELSE 0 END)`;
  // Reserve 10% for the oldest due records: a low priority never ends follow-up.
  const priorityLimit = Math.max(1, Math.ceil(cappedLimit * 0.9));
  // Kit sample: the best KIT_SAMPLE_PER_BATCH unprobed members of each kit
  // are lifted from tier 2 into tier 1 so a kit that is really built still
  // surfaces. Read-only: window function over the due set, no writes.
  const kitLo = KIT_FIRST_PROBE_PRIORITY;
  const kitHi = KIT_FIRST_PROBE_PRIORITY + PRIORITY_TIER_SPAN - 1;
  const kitLift = KIT_FIRST_PROBE_PRIORITY - FIRST_PROBE_PRIORITY;
  const rankedSql = `WITH due AS (SELECT *, ${priorityExpr} AS _p, ${legacySellerSql} AS _seller, ${legacySigSql} AS _sig FROM sale_watch_candidates WHERE ${eligible}),
    kits AS (SELECT *, CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN ROW_NUMBER() OVER (
      PARTITION BY CASE WHEN _p BETWEEN ${kitLo} AND ${kitHi} THEN COALESCE(sale_watch_kit_key(evidence_json), domain) ELSE NULL END
      ORDER BY _p, exit_observed_day DESC, domain) END AS _kit_rank FROM due),
    ranked AS (SELECT *, CASE WHEN _kit_rank <= ${KIT_SAMPLE_PER_BATCH} THEN _p - ${kitLift} ELSE _p END AS _eff FROM kits)`;
  const strip = ({ _p, _kit_rank, _eff, _seller, _sig, ...row }) => row;
  const prioritized = db.prepare(`${rankedSql} SELECT * FROM ranked
    ORDER BY ${urgentTierExpr}, ${sellerFirstCheckSql('?')}, ${rankedLegacyTierExpr}, _eff, CASE WHEN _eff <= 2 THEN exit_observed_day ELSE '' END DESC, next_probe_at, domain LIMIT ?`).all(nowDay,sellerCutoff,recentCutoff,sellerCutoff,priorityLimit).map(strip);
  if (prioritized.length >= cappedLimit) return prioritized;
  const remainder = db.prepare(`SELECT * FROM sale_watch_candidates WHERE ${eligible}
    AND domain NOT IN (SELECT value FROM json_each(?)) ORDER BY ${legacyTierExpr}, next_probe_at,domain LIMIT ?`)
    .all(nowDay,JSON.stringify(prioritized.map(row=>row.domain)),cappedLimit-prioritized.length);
  return [...prioritized,...remainder];
}

/**
 * Probes one due candidate row with the shared adjudicator, applies the
 * outcome mapping (terminal detection / parked-watch ladder / dropped /
 * probing ladder), persists the updated row, and returns the outcome
 * descriptor. `inspect` defaults to the lazily required
 * sale-watch-discovery.inspectDomainCandidate so tests can inject a stub.
 */
/**
 * Hours until the re-probe of a row whose RDAP lookup failed, or null when the
 * failure is not a reason to retry sooner than the normal follow-up.
 *
 * 2026-11-10: every RDAP error was retried one hour out with no bound. A
 * registry 404 is an answer (the name is not registered), not an outage, so
 * ~7,900 deleted names were re-probed every hour (up to 78 times each) and
 * took the whole wave; 3,944 seller departures never got their first probe.
 * A 404 keeps the normal follow-up ladder. A transient failure (rate limit,
 * timeout, network) backs off 1, 2, 4, 8, 16, then 24 hours.
 */
const RDAP_RETRY_MAX_HOURS = 24;
function rdapRetryHours(rdap, nextProbeCount) {
  if (!rdap || !rdap.error) return null;
  if (/^404\b/.test(String(rdap.error).trim())) return null;
  const attempt = Math.max(1, Math.floor(Number(nextProbeCount)) || 1);
  return Math.min(RDAP_RETRY_MAX_HOURS, 2 ** Math.min(attempt - 1, 10));
}

async function probeCandidate(db, row, { inspect, now } = {}) {
  const inspectFn = inspect || require('./sale-watch-discovery').inspectDomainCandidate;
  const nowDay = isoDay(now || new Date()) || todayUtc();

  let previous=null;try{previous=JSON.parse(row.evidence_json||'null');}catch{}
  if(previous?.discovery?.rdap?.error || !previous?.discovery?.rdap?.registrar){
    const prior=db.prepare("SELECT observed_at,evidence_json FROM sale_watch_observations WHERE domain=? AND kind='probe' ORDER BY observed_at DESC LIMIT 40").all(row.domain).map(o=>({...o,evidence:JSON.parse(o.evidence_json)})).find(o=>o.evidence.rdap?.registrar && !o.evidence.rdap.error);
    if(prior)previous={...previous,lastObservedAt:prior.observed_at,discovery:{...previous.discovery,rdap:prior.evidence.rdap}};
  }
  const candidate = {
    domain: row.domain,
    sellerNameservers: previous?.sellerNameservers || [],
    providers: [previous?.venue || (row.last_stream === 'godaddy-closeout' ? 'GoDaddy Closeouts' : row.last_stream === 'godaddy-auction' ? 'GoDaddy Auctions' : 'Observed seller')],
    departureDate: row.exit_observed_day,
    detectionDate: row.exit_observed_day,
    sourceKind: previous?.discovery?.movement ? 'zone-movement' : previous?.sellerNameservers?.length ? 'retained-recheck' : 'stream-exit',
  };

  let result = await inspectFn(candidate, { previous: previous ? {...previous,lastObservedAt:previous.lastObservedAt||row.updated_at} : null });
  result.domain=row.domain;
  result.lastObservedAt=new Date(now||Date.now()).toISOString();
  if(previous?.discovery?.movement){result.discovery={...result.discovery,movement:previous.discovery.movement};result.sourceUrl=previous.discovery.movement.sourceUrl;}
  if(result.assessment)result=require('./sale-watch-evidence').assessSaleEntry(result,{now:new Date(now||Date.now()),previous});

  // Stream-exit limbo guard (from live specimen testing 2026-09-01): a name
  // that leaves the GoDaddy streams but still resolves only to GoDaddy's
  // default DNS (*.domaincontrol.com) is in expiry/redemption limbo — that is
  // not buyer infrastructure, however the homepage reads. Treat any would-be
  // detection there as parked-watch so the ladder re-probes it instead.
  const limboNs = (result.buyerNameservers || []).length > 0
    && (result.buyerNameservers || []).every(ns => String(ns).toLowerCase().endsWith('.domaincontrol.com'));
  if (candidate.sourceKind === 'stream-exit' && limboNs && (result.tier === 'probable' || result.tier === 'suspected')) {
    result.tier = 'ruled-out';
    result.discovery = { ...(result.discovery || {}), parkingInfrastructure: true, streamExitLimbo: true };
    result.rationale = `${result.rationale || ''} Held as limbo: authoritative DNS is still GoDaddy default (domaincontrol.com), not buyer infrastructure.`.trim();
  }

  const probeCountBeforeThisProbe = Number(row.probe_count) || 0;
  const nextProbeCount = probeCountBeforeThisProbe + 1;
  // A registry read that failed (rate limit, timeout, network) never replaces
  // the record already on file: the verdict needs that record, and the retry
  // below reads it again. The failed attempt is noted beside it. A 404 is an
  // answer and is stored. (The RDAP sweep already kept the record this way.)
  const freshRdap = result.discovery?.rdap;
  const onFileRdap = previous?.discovery?.rdap;
  // Only a record read on or after the departure day: an older one says
  // nothing about what happened to the name when it left.
  const onFileDay = isoDay(onFileRdap?.checkedAt);
  const keepRdap = !!(freshRdap?.error && !/^404\b/.test(String(freshRdap.error).trim()) && onFileRdap && !onFileRdap.error && onFileRdap.registrar
    && onFileDay && row.exit_observed_day && onFileDay >= row.exit_observed_day);
  const stored = keepRdap
    ? { ...result, discovery: { ...result.discovery, rdap: { ...onFileRdap, lastAttemptAt: freshRdap.checkedAt || result.lastObservedAt, lastAttemptError: String(freshRdap.error).slice(0, 200) } } }
    : result;
  const evidenceJson = JSON.stringify(stored);

  let state;
  let outcome = null;
  let outcomeTier = null;
  let nextProbeAt = null;

  if (['probable','suspected','transfer'].includes(result.tier)) {
    state = result.tier === 'transfer' ? 'transferring' : result.tier === 'probable' ? 'detected' : 'probing';
    outcome = result.tier === 'probable' ? 'likely-sale' : result.tier === 'transfer' ? 'registrar-transfer' : 'unconfirmed-move';
    outcomeTier = result.tier;
    const operating = result.classification==='acquisition-candidate' || result.tier==='probable';
    const retryHours = rdapRetryHours(result.discovery?.rdap, nextProbeCount);
    const ladderHours = result.tier==='transfer' ? 6 : operating ? (nextProbeCount<=7?24:72) : [24,72,168,336,720][Math.min(nextProbeCount-1,4)];
    // A name off its seller on a buyer's nameservers with no site yet is where
    // the next sale shows up, whenever the buyer gets round to building: it is
    // looked at at least every 3 days for 60 days after it left and weekly to
    // 180 days (computefactory.com left Afternic 2026-11-08, was last looked
    // at with nothing built, and was a live business with its next look a
    // month away). A built site whose registration date could not be read is
    // asked for again in 6 hours: the date decides whether it is a sale.
    const sinceLeft = (new Date(now || Date.now()).getTime() - Date.parse(result.reportDate || '')) / 86400000;
    const watchCap = !operating && awaitingBuiltSite(result) && Number.isFinite(sinceLeft) ? (sinceLeft <= 60 ? 72 : sinceLeft <= 180 ? 168 : null) : null;
    const dateRetry = result.assessment?.registrationDateNeeded ? 6 : null;
    const followupHours = retryHours != null ? retryHours : Math.min(ladderHours, watchCap ?? Infinity, dateRetry ?? Infinity);
    nextProbeAt = new Date(Math.max(new Date(now||Date.now()).getTime() + followupHours*3600000, Date.parse(result.discovery?.rdap?.retryAt)||0)).toISOString();
  } else if (result.classification === 'expiration' || result.classification === 'registry-hold') {
    // Expirations and registry holds are not sales: one long recheck, not the
    // ladder — a later re-registration is a new owner, not this candidate selling.
    state = 'parked-watch';
    outcome = result.classification;
    outcomeTier = null;
    nextProbeAt = new Date(new Date(now||Date.now()).getTime() + 45*86400000).toISOString();
  } else if (['ruled-out','excluded'].includes(result.tier) && (result.discovery?.parkingInfrastructure || result.tier==='excluded')) {
    const scheduled = ladderNextProbeAt(probeCountBeforeThisProbe, nowDay);
    if (scheduled) {
      state = 'parked-watch';
      nextProbeAt = scheduled;
    } else {
      state = 'parked-watch';
      outcome = 'sale-or-parking-destination';
      nextProbeAt = new Date(new Date(now||Date.now()).getTime()+30*86400000).toISOString();
    }
  } else if (
    result.tier === 'ruled-out'
    && (result.discovery?.parentDelegation?.nameservers || []).length === 0
    && (result.discovery?.recursiveNameservers || []).length === 0
  ) {
    state = 'dropped';
    outcome = 'dropped';
    nextProbeAt = null;
  } else if (awaitingBuiltSite(result) && probeCountBeforeThisProbe < BUILT_SITE_WATCH_HOURS.length) {
    // The name left its seller for a buyer's nameservers and nothing is built
    // yet (no site, an error, a placeholder). That is where a sale shows up
    // next, so it is looked at again in 1, 2, 4, 7, 14 and 30 days, not left
    // for a week (tracecompute.com: 404 on the day it moved, a live business
    // days later, never looked at again).
    state = 'probing';
    nextProbeAt = new Date(new Date(now || Date.now()).getTime() + BUILT_SITE_WATCH_HOURS[probeCountBeforeThisProbe] * 3600000).toISOString();
  } else {
    const scheduled = ladderNextProbeAt(probeCountBeforeThisProbe, nowDay);
    if (scheduled) {
      state = 'probing';
      nextProbeAt = scheduled;
    } else {
      state = 'probing';
      outcome = 'no-evidence';
      nextProbeAt = null;
    }
  }

  recordObservation(db,row.domain,result.lastObservedAt,'probe',{nameservers:result.buyerNameservers||[],registrar:result.discovery?.rdap?.registrar||null,registrarId:result.discovery?.rdap?.registrarId||null,rdap:result.discovery?.rdap||null,homepage:result.discovery?.homepage||null,tier:result.tier,classification:result.classification||null});
  db.prepare(`
    UPDATE sale_watch_candidates
    SET state = @state,
        outcome = @outcome,
        outcome_tier = @outcomeTier,
        evidence_json = @evidenceJson,
        next_probe_at = @nextProbeAt,
        probe_count = @probeCount,
        probe_priority = @probePriority,
        updated_at = datetime('now')
    WHERE domain = @domain
  `).run({
    state,
    outcome,
    outcomeTier,
    evidenceJson,
    nextProbeAt,
    probeCount: nextProbeCount,
    probePriority: movementProbePriority(result, state),
    domain: row.domain,
  });
  require('./sale-watch-search').writeSearchDocument(db, row.domain, result);

  return { domain: row.domain, state, outcome, outcomeTier, tier: result.tier, nextProbeAt, result };
}

/**
 * Wraps one probeCandidate call with a deadline (env
 * DOMAINSCOUT_SALE_WATCH_PROBE_TIMEOUT_MS, default 120000; opts.probeTimeoutMs
 * overrides for tests). On expiry the abandoned probe promise is never
 * awaited again here (a .catch is attached so a later rejection never
 * surfaces as an unhandled rejection), the row is rescheduled one hour out
 * on the wave's writable `db` handle without touching probe_count, and the
 * outcome is { domain, state: 'error', error: 'probe timeout' } so the
 * wave's mapLimit still resolves even when the underlying probe never
 * settles (the 2026-09-17 incident: one unsettled probeCandidate promise
 * parked the lane for 31 hours).
 */
async function probeCandidateWithDeadline(db, row, opts = {}) {
  const timeoutMs = Number.isFinite(opts.probeTimeoutMs) && opts.probeTimeoutMs > 0
    ? Math.floor(opts.probeTimeoutMs)
    : (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_PROBE_TIMEOUT_MS, 10) || DEFAULT_PROBE_TIMEOUT_MS);
  const probePromise = (opts.probeCandidate || probeCandidate)(db, row, { inspect: opts.inspect, now: opts.now });
  const timedOut = Symbol('probe-timeout');
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOut), timeoutMs);
  });
  try {
    const winner = await Promise.race([probePromise, timeoutPromise]);
    if (winner === timedOut) {
      console.warn(`[SaleWatchRecon] runProbeWave: probe timed out for ${row.domain} after ${timeoutMs}ms`);
      // The winning race loser (probePromise) is intentionally abandoned:
      // never awaited again. Attach a no-op catch so an eventual rejection
      // does not become an unhandled promise rejection.
      probePromise.catch(() => {});
      try {
        const nextProbeAt = new Date((opts.now ? new Date(opts.now).getTime() : Date.now()) + 3600000).toISOString();
        db.prepare('UPDATE sale_watch_candidates SET next_probe_at = ? WHERE domain = ?').run(nextProbeAt, row.domain);
      } catch (err) {
        console.warn(`[SaleWatchRecon] runProbeWave: reschedule after timeout failed for ${row.domain}: ${err.message}`);
      }
      return { domain: row.domain, state: 'error', error: 'probe timeout' };
    }
    return winner;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one probe wave: selects due candidates (waveSize env
 * DOMAINSCOUT_SALE_WATCH_PROBE_WAVE, default 1500), probes them with bounded
 * concurrency (env DOMAINSCOUT_SALE_WATCH_PROBE_CONCURRENCY, default 15) via
 * mapLimit, logs one summary line, and returns the summary object. Never
 * throws; guards against overlapping waves at module scope.
 */
// No per-wave cap by default: the off-main indexer worker drains its whole
// backlog in one pass (small transactions separated by a short pause), so a
// wave never leaves rows for the next hourly wave. An explicit cap
// (opts.searchIndexPerWave or env DOMAINSCOUT_SALE_WATCH_SEARCH_INDEX_PER_WAVE)
// remains an operator override only.
const DEFAULT_SEARCH_INDEX_PER_WAVE = null;
/** Max rows one probe wave indexes (opts.searchIndexPerWave, then env), or null for no cap. */
function searchIndexPerWave(opts = {}) {
  const fromOpts = Number(opts.searchIndexPerWave);
  if (Number.isFinite(fromOpts) && fromOpts >= 0) return Math.floor(fromOpts);
  const fromEnv = parseInt(process.env.DOMAINSCOUT_SALE_WATCH_SEARCH_INDEX_PER_WAVE, 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  return DEFAULT_SEARCH_INDEX_PER_WAVE;
}

async function runProbeWave(db, opts = {}) {
  if (activeWave) {
    const ageMs = Date.now() - activeWave.startedAt;
    if (ageMs > waveMaxMs(opts)) {
      console.warn(`[SaleWatchRecon] abandoning stuck wave (started ${new Date(activeWave.startedAt).toISOString()}, stage ${activeWave.stage})`);
      closeWaveRun(db, activeWave.runId, { reason: 'abandoned' });
      activeWave = null;
    } else {
      console.warn('[SaleWatchRecon] runProbeWave: previous wave still in progress, skipping');
      return { ran: false, reason: 'overlap' };
    }
  }
  // checkpointBetweenStages / onStage are set by the off-main wave child
  // (server/sale-watch-wave-child.js): TRUNCATE the WAL between stages on its
  // own handle and stream stage changes to the supervisor.
  const wave = { startedAt: Date.now(), stage: 'ingest', runId: null, checkpointBetweenStages: !!opts.checkpointBetweenStages, onStage: typeof opts.onStage === 'function' ? opts.onStage : null };
  activeWave = wave;
  try {
    const info = db.prepare('INSERT INTO sale_watch_wave_runs(started_at, stage) VALUES(?, ?)').run(new Date(wave.startedAt).toISOString(), wave.stage);
    wave.runId = info.lastInsertRowid;
  } catch (err) {
    console.warn(`[SaleWatchRecon] wave run insert failed: ${err.message}`);
  }
  if (typeof opts.onWaveRun === 'function') {
    try { opts.onWaveRun(wave.runId == null ? null : Number(wave.runId)); } catch (_) { /* advisory */ }
  }
  try {
    // The backlog count reads sale_watch_candidates; it is awaited under its
    // own stage label so the off-main wave child can run it in a worker thread
    // (heartbeats keep flowing) and a kill names the work actually running.
    let waveSize;
    if (Number.isFinite(opts.waveSize) && opts.waveSize > 0) waveSize = Math.floor(opts.waveSize);
    else if (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_PROBE_WAVE, 10) > 0) waveSize = parseInt(process.env.DOMAINSCOUT_SALE_WATCH_PROBE_WAVE, 10);
    else {
      setWaveStage(db, wave, 'waveSize');
      waveSize = Number(await (opts.computeWaveSize || computeWaveSize)(db, { now: opts.now })) || DEFAULT_PROBE_WAVE_SIZE;
    }
    const concurrency = Number.isFinite(opts.concurrency) && opts.concurrency > 0
      ? Math.floor(opts.concurrency)
      : (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_PROBE_CONCURRENCY, 10) || DEFAULT_PROBE_CONCURRENCY);
    const { mapLimit } = require('./sale-watch-discovery');
    // One failing stage never stops the others: every stage records its
    // failure here and the wave continues (2026-11-04 incident: an ingest
    // throw ended every hourly wave before probes, RDAP sweep or kits ran).
    const stageErrors = [];
    const stageFailed = (stage, err) => {
      const message = err && err.message ? err.message : String(err);
      stageErrors.push({ stage, error: message, code: (err && err.code) || null, at: new Date().toISOString() });
      console.warn(`[SaleWatchRecon] stage ${stage} failed: ${message}; continuing with later stages`);
    };

    // Lock-contention retries across this wave's writers (reported in the summary).
    const lockStats = { lockRetries: 0 };
    // Paced backlog: each wave works one bounded slice per stage; the rest
    // carries to later waves (both stages resume where they stopped).
    const backlogSlices = waveBacklogSlices(opts);
    let ingestResult = null;
    if(!opts.skipMovementImport){
      setWaveStage(db, wave, 'ingest');
      ingestResult = { movement: null, discovery: null };
      try {
        ingestResult.movement = await runStage('ingestMovement', () => withLockRetry('ingest.movement', async () => (opts.ingestMovementCandidates || ingestMovementCandidates)(db,{directory:opts.movementDirectory,indexSearch:false}), { ...(opts.lockRetry || {}), stats: lockStats }), stageTimeoutMs('ingest', opts));
      } catch (err) { stageFailed('ingest.movement', err); }
      try {
        const discovery = await runStage('ingestDiscovery', () => withLockRetry('ingest.discovery', async () => (opts.ingestDiscoveryCandidates || ingestDiscoveryCandidates)(db,{file:opts.discoveryPath}), { ...(opts.lockRetry || {}), stats: lockStats }), stageTimeoutMs('ingest', opts));
        ingestResult.discovery = discovery;
        if (discovery && discovery.error) stageFailed('ingest.discovery', Object.assign(new Error(discovery.error), { code: discovery.errorCode || null }));
      } catch (err) { stageFailed('ingest.discovery', err); }
    }

    // RDAP sweep runs every wave, immediately after movement/discovery import and
    // before selectDueCandidates, so any row the sweep promotes (near-departure
    // transfer / pendingTransfer) is probed in this same wave rather than the next.
    let rdapSweepResult = null;
    if (!opts.skipRdapSweep) {
      try {
        setWaveStage(db, wave, 'rdapSweep');
        // 2026-11-12: the first wave after two boots lost this stage to
        // "database is locked" while the indexer's boot pass held the write
        // lock for 73 s. The sweep picks unchecked rows afresh on each call
        // (a row it already wrote is no longer picked), so re-running it
        // after lock contention is safe.
        rdapSweepResult = await runStage('rdapSweep', () => withLockRetry('rdapSweep', async () => {
          const sweep = opts.rdapSweep || require('./sale-watch-rdap-sweep').rdapSweep;
          return await sweep(db, {
            limit: backlogSlices.rdapSweep,
            now: opts.now,
            inspectRdap: opts.inspectRdap,
          });
        }, { ...(opts.lockRetry || {}), stats: lockStats }), stageTimeoutMs('rdapSweep', opts));
      } catch (err) {
        stageFailed('rdapSweep', err);
      }
    }

    let transferScreenResult = null;
    if (!opts.skipTransferScreen) {
      try {
        setWaveStage(db, wave, 'transferScreen');
        transferScreenResult = await runStage('transferScreen', () => withLockRetry('transferScreen', async () => {
          const screen = opts.screenWentLiveTransfers || require('./sale-watch-transfer-screen').screenWentLiveTransfers;
          // 2026-11-07: one alphabetical slice of the latest day admitted 16 of
          // 19,875 eligible. Every high-signal row is checked (up to
          // transferScreenHighSignal per wave), newest movement day first, then
          // earlier days inside TRANSFER_SCREEN_BACKLOG_DAYS that still have
          // eligible rows; the ordinary slice keeps its previous size.
          const days = db.prepare('SELECT day FROM sale_watch_movement_imports ORDER BY day DESC LIMIT ?').all(TRANSFER_SCREEN_BACKLOG_DAYS).map(r => r.day).filter(Boolean);
          if (!days.length) return null;
          let sliceLeft = backlogSlices.transferScreen;
          let highLeft = backlogSlices.transferScreenHighSignal;
          const perDay = [];
          for (const day of days) {
            if (sliceLeft <= 0 && highLeft <= 0) break;
            const r = await screen(db, {
              directory: opts.movementDirectory || process.env.DOMAINSCOUT_UNIVERSE_DIR,
              day,
              limit: Math.max(0, sliceLeft),
              highSignalLimit: Math.max(0, highLeft),
              now: opts.now,
              inspectRdap: opts.inspectRdap,
            });
            if (!r) continue;
            perDay.push(r);
            const hs = Number(r.highSignalChecked) || 0;
            highLeft -= hs;
            sliceLeft -= Math.max(0, (Number(r.checked) || 0) - hs);
            // An earlier day is screened only once this day has no eligible rows left.
            if (r.exhausted !== true) break;
          }
          if (!perDay.length) return null;
          if (perDay.length === 1) return perDay[0];
          const sum = key => perDay.reduce((n, r) => n + (Number(r[key]) || 0), 0);
          return {
            day: perDay[0].day, days: perDay.map(r => r.day),
            scanned: sum('scanned'), eligible: sum('eligible'), highSignal: sum('highSignal'), highSignalChecked: sum('highSignalChecked'),
            checked: sum('checked'), admitted: sum('admitted'), errors: sum('errors'),
            exhausted: perDay.every(r => r.exhausted), perDay,
          };
        }, { ...(opts.lockRetry || {}), stats: lockStats }), stageTimeoutMs('transferScreen', opts));
      } catch (err) {
        stageFailed('transferScreen', err);
      }
    }

    if (opts.reassess) {
      try {
        const reassessResult = (opts.reassessStoredEvidence || reassessStoredEvidence)(db, { sinceDays: 30, now: opts.now });
        console.log(`[SaleWatchRecon] reassess: ${JSON.stringify(reassessResult)}`);
      } catch (err) {
        console.warn(`[SaleWatchRecon] reassess failed: ${err.message}`);
      }
    }

    // Rows inserted by discovery/RDAP-sweep/transfer-screen intake arrive with
    // search_text NULL; index them on this writable handle.
    // Bounded per wave (newest exit_observed_day first) and cooperative, so a
    // large backlog drains over several waves instead of stalling one.
    let searchIndexResult = null;
    try {
      setWaveStage(db, wave, 'searchIndex');
      // Off the HTTP thread: request a whole-backlog catch-up pass from the
      // indexer worker; the wave never waits for a file-backed pass to finish.
      const perWave = searchIndexPerWave(opts);
      // opts.requestSearchIndexPass: the off-main wave child forwards this to
      // the supervisor, so the main process's single indexer runs the pass.
      const request = (opts.requestSearchIndexPass || ((handle, req) => require('./sale-watch-search-indexer').requestSearchIndexPass(handle, req)))(db, {
        pass: 'wave', options: { ...(perWave === null ? {} : { limit: perWave }), destinationDays: false },
      });
      searchIndexResult = request.inProcess
        ? await request.promise
        : { background: true, started: request.started, queued: request.queued };
    } catch (err) {
      stageFailed('searchIndex', err);
    }

    // The stale probe-priority backlog is drained by the indexer worker pass
    // requested above (drainProbeBacklog, small transactions, newest departure
    // first), never on this thread. In-memory handles run it in-process.
    const backfilled = Number(searchIndexResult?.probeBacklog?.backfilled) || 0;

    let due = [];
    try {
      // Its own stage: a kill during a slow selection names selectDue, not
      // the preceding searchIndex request (wave 1162, 2026-11-07).
      setWaveStage(db, wave, 'selectDue');
      due = await (opts.selectDueCandidates || selectDueCandidates)(db, { now: opts.now, limit: waveSize }) || [];
    } catch (err) { stageFailed('selectDue', err); }

    let detected = 0;
    let parkedWatch = 0;
    let dropped = 0;
    let rescheduled = 0;

    setWaveStage(db, wave, 'probes');
    let outcomes = [];
    // Where the stage's time goes: lookupMs is network (DNS, registry, site),
    // totalMs adds this process's own reads and writes for the same rows.
    const probeTiming = { concurrency, due: due.length, lookupMs: 0, totalMs: 0, wallMs: 0, notReached: 0 };
    try {
      // The stage stops taking rows early enough for the checks in flight to
      // finish inside its limit: an expired stage used to report 0 probed and
      // leave its checks running against a closed handle (2026-11-26). Rows
      // not reached stay due for the next wave.
      const probesLimitMs = stageTimeoutMs('probes', opts);
      const perProbeMs = Number.isFinite(opts.probeTimeoutMs) && opts.probeTimeoutMs > 0 ? Math.floor(opts.probeTimeoutMs)
        : (parseInt(process.env.DOMAINSCOUT_SALE_WATCH_PROBE_TIMEOUT_MS, 10) || DEFAULT_PROBE_TIMEOUT_MS);
      const stopTakingAt = Date.now() + Math.max(probesLimitMs * PROBE_STAGE_MIN_SHARE, probesLimitMs - perProbeMs - PROBE_STAGE_MARGIN_MS);
      const inspectFn = opts.inspect || require('./sale-watch-discovery').inspectDomainCandidate;
      const timedInspect = async (...args) => { const t = Date.now(); try { return await inspectFn(...args); } finally { probeTiming.lookupMs += Date.now() - t; } };
      const stageStarted = Date.now();
      outcomes = (await runStage('probes', () => mapLimit(due, concurrency, async (row) => {
        if (Date.now() >= stopTakingAt) { probeTiming.notReached += 1; return null; }
        const t = Date.now();
        try {
          return await probeCandidateWithDeadline(db, row, { ...opts, inspect: timedInspect });
        } catch (err) {
          console.warn(`[SaleWatchRecon] runProbeWave: probe failed for ${row.domain}: ${err.message}`);
          return { domain: row.domain, state: 'error', error: err.message };
        } finally { probeTiming.totalMs += Date.now() - t; }
      }), probesLimitMs) || []).filter(Boolean);
      probeTiming.wallMs = Date.now() - stageStarted;
    } catch (err) { stageFailed('probes', err); }

    for (const outcome of outcomes) {
      if (outcome.state === 'detected') detected += 1;
      else if (outcome.state === 'parked-watch') parkedWatch += 1;
      else if (outcome.state === 'dropped') dropped += 1;
      else if (outcome.state === 'probing') rescheduled += 1;
    }

    const summary = {
      probed: outcomes.length,
      detected,
      parkedWatch,
      dropped,
      rescheduled,
    };
    summary.backfilled = backfilled;
    summary.probeTiming = probeTiming;
    summary.searchIndex = searchIndexResult;
    summary.rdapSweep = rdapSweepResult;

    let kits = null;
    try {
      setWaveStage(db, wave, 'kits');
      kits = await runStage('kits', async () => (opts.markAdoptionKits || markAdoptionKits)(db, { now: opts.now }), stageTimeoutMs('kits', opts));
    } catch (err) {
      stageFailed('kits', err);
    }
    summary.kits = kits;

    // Rows whose evidence this wave changed (probes, kits) were marked dirty by
    // the assessment triggers. Reassess them now in the indexer worker thread
    // (window first, newest departure first) instead of waiting for the next
    // wave's catch-up pass, so new departures reach Probably sold immediately.
    let postProbeAssess = null;
    // RDAP sweep / recheck and transfer-screen admissions also change evidence
    // (a day-5 transfer on a seller departure is what promotes it), so they
    // trigger the same immediate reassessment rather than waiting a wave.
    const evidenceChanges = outcomes.length + Number(kits?.members || 0)
      + Number(rdapSweepResult?.checked || 0) + Number(transferScreenResult?.admitted || 0);
    if (!opts.skipPostProbeAssess && evidenceChanges > 0) {
      try {
        setWaveStage(db, wave, 'assess');
        const request = (opts.requestAssessmentPass || opts.requestSearchIndexPass || ((handle, req) => require('./sale-watch-search-indexer').requestSearchIndexPass(handle, req)))(db, {
          pass: 'post-probe', options: { destinationDays: false, probeBacklog: false },
        });
        postProbeAssess = request && request.inProcess
          ? await runStage('assess', () => request.promise, stageTimeoutMs('kits', opts))
          : { background: true, started: !!(request && request.started), queued: !!(request && request.queued) };
        if (postProbeAssess && postProbeAssess.error) stageFailed('assess', new Error(postProbeAssess.error));
      } catch (err) { stageFailed('assess', err); }
    }
    summary.postProbeAssess = postProbeAssess && postProbeAssess.background ? postProbeAssess : (postProbeAssess ? { done: true } : null);
    summary.transferScreen = transferScreenResult;
    summary.ingest = ingestResult;
    summary.stageErrors = stageErrors;
    summary.lockRetries = lockStats.lockRetries;
    summary.backlogSlices = backlogSlices;
    try {
      setWaveStage(db, wave, 'health');
      summary.firstProbeHealth = await (opts.firstProbeHealth || firstProbeHealth)(db, { now: opts.now });
    } catch (err) { summary.firstProbeHealth = { error: err.message }; }
    // Seller departures still unchecked after this wave's sweep and probes.
    // The freshness contract uses a clean wave that left none to tell a
    // departure admitted since from one that survived a wave.
    if (!opts.skipRdapSweep && stageErrors.length === 0) {
      try {
        const left = require('./sale-watch-freshness').readSellerBacklog(db, Date.parse(new Date(opts.now || Date.now()).toISOString()));
        if (left && left.ready) summary.sellerBacklog = { unchecked: left.unchecked, oldestDay: left.oldestDay };
      } catch (_) { /* advisory */ }
    }

    console.log(`[SaleWatchRecon] wave: ${summary.probed} probed, ${summary.detected} detected, ${summary.parkedWatch} parked-watch, ${summary.dropped} dropped, ${summary.rescheduled} rescheduled, ${summary.kits?.members ?? 0} kit members, ${summary.transferScreen?.admitted ?? 0} transfer-screen admits, ${summary.rdapSweep?.checked ?? 0} rdap-swept (${summary.rdapSweep?.transfers ?? 0} transfers), first-probe overdue ${summary.firstProbeHealth?.overdue ?? '?'} (non-kit ${summary.firstProbeHealth?.nonKitOverdue ?? '?'}, oldest ${summary.firstProbeHealth?.oldestOverdueHours ?? '-'}h, past ${FIRST_PROBE_SLA_HOURS}h SLA ${summary.firstProbeHealth?.pastSla ?? '?'})`);
    if (wave.checkpointBetweenStages) {
      summary.walCheckpoints = wave.walCheckpoints || [];
      summary.wal = checkpointWal(db, { mode: 'TRUNCATE' });
    }
    closeWaveRun(db, wave.runId, { summary, reason: summary.stageErrors && summary.stageErrors.length ? 'stage-error' : null });
    return summary;
  } catch (err) {
    console.warn(`[SaleWatchRecon] runProbeWave failed: ${err.message}`);
    closeWaveRun(db, wave.runId, { reason: 'error' });
    return { ran: false, reason: 'error', error: err.message };
  } finally {
    if (activeWave === wave) activeWave = null;
  }
}

/**
 * Reads state='detected' rows (default limit 5000, newest updated_at first)
 * mapped to the exact entry shape server/sale-watch.js normalizeEntry
 * accepts. Fields not tracked directly on the row are recovered from
 * evidence_json, falling back sanely when absent.
 */
// A read-time (fallback) q search assesses at most this many candidate
// domains: the top N search-index matches by resultRank, so a broad term on a
// busy box stays inside the read-lane deadline. It never assesses the window.
const FALLBACK_Q_MAX_CANDIDATES = 2000;

/**
 * The q candidate domains for the read-time path: search-index matches plus
 * domain-segment hits, ordered by resultRank (name before site before theme,
 * built/alpha names first), then shorter domain, then domain; at most `max`.
 */
function fallbackQueryCandidates(db, normalizedQ, { max = FALLBACK_Q_MAX_CANDIDATES, useIndex = true } = {}) {
  const searchModule = require('./sale-watch-search');
  const cap = Math.max(1, Math.floor(Number(max)) || FALLBACK_Q_MAX_CANDIDATES);
  const ranked = new Map();
  if (useIndex) {
    for (const [domain, match] of searchModule.searchCandidates(db, normalizedQ).matches) {
      let rank = 0;
      try { rank = searchModule.resultRank(match, { domain }); } catch (_) { rank = 0; }
      ranked.set(domain, rank);
    }
  }
  if (normalizedQ.length > 3) {
    // instr is only a prefilter: the label must contain q as a segment
    // (compute never selects computerdealz). Bounded: a name hit ranks with
    // the best name matches, and only enough rows to fill the cap are read.
    const nameRank = searchModule.MATCH_RANK.name;
    for (const row of db.prepare('SELECT domain FROM sale_watch_candidates WHERE instr(domain, ?) > 0 LIMIT ?').iterate(normalizedQ, cap * 4)) {
      if (ranked.has(row.domain) || !searchModule.domainSubstringMatch(row.domain, normalizedQ)) continue;
      ranked.set(row.domain, nameRank + 3);
    }
  }
  const ordered = [...ranked.entries()].sort((a, b) => (a[1] - b[1]) || (a[0].length - b[0].length) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { domains: ordered.slice(0, cap).map(([domain]) => domain), matched: ordered.length, truncated: ordered.length > cap };
}

function readReconstructionEntriesAssessed(db, { limit, q = '', offset = 0, view = 'all', after = null, now, maxCandidates = FALLBACK_Q_MAX_CANDIDATES } = {}) {
  const maxLimit = view === 'alpha' ? 5000 : 1000;
  const cappedLimit = Number.isFinite(limit) && limit > 0 ? Math.min(maxLimit, Math.floor(limit)) : maxLimit;
  // The same adjudicator filters before LIMIT, so noise cannot consume a page.
  // No observations are rewritten when the evidence rules change.
  const { assessSaleEntry, matchesSaleView } = require('./sale-watch-evidence');
  const assessedAt = new Date(now || Date.now());
  db.function('sale_watch_matches_view', (json, updatedAt) => {
    try {
      const evidence = JSON.parse(json);
      return Number(matchesSaleView(assessSaleEntry({ ...evidence, lastObservedAt: evidence.lastObservedAt || updatedAt }, { now: assessedAt }), view));
    } catch { return 0; }
  });
  const strongView = ['focus','probable','transfer','alpha'].includes(view);
  // q matches only buyer-meaningful text: the domain substring, or the
  // persisted search index (name words, site text, theme families). It never
  // scans evidence_json, so classifier prose cannot produce false hits.
  const searchModule = require('./sale-watch-search');
  const normalizedQ = String(q).toLowerCase().slice(0,100);
  const compiledSearch = normalizedQ ? searchModule.compileSearch(normalizedQ) : null;
  const useIndex = !!(compiledSearch && compiledSearch.any && searchModule.searchIndexAvailable(db));
  // A q search selects its candidate domains FIRST (search-index name/site/
  // theme hits plus domain-substring hits, top maxCandidates by rank), then
  // reads and assesses only those rows. It never walks the departure index
  // assessing the whole window and filtering afterwards.
  let matchedDomains = null;
  if (normalizedQ) {
    matchedDomains = fallbackQueryCandidates(db, normalizedQ, { max: maxCandidates, useIndex }).domains;
  }
  const params = {
    q: normalizedQ,
    hasCursor: after ? 'cursor' : '',
    cursorDate: after?.date || '',
    cursorRank: Number.isFinite(after?.rank) ? after.rank : 0,
    cursorDomain: after?.domain || '',
    view,
    limit: cappedLimit,
    offset: Math.max(0,Math.floor(Number(offset)||0)),
  };
  if (matchedDomains) params.matched = JSON.stringify(matchedDomains);
  const fromSql = matchedDomains
    ? '(SELECT value AS md FROM json_each(@matched)) m CROSS JOIN sale_watch_candidates ON sale_watch_candidates.domain = m.md'
    : `sale_watch_candidates INDEXED BY ${strongView ? 'idx_sale_watch_strong_departure_v2' : 'idx_sale_watch_departure_v2'}`;
  const rows = db.prepare(`
    SELECT sale_watch_candidates.* FROM ${fromSql}
    WHERE evidence_json IS NOT NULL AND (probe_count>0 OR state IN ('detected','transferring') OR last_stream IN ('historical-departure','zone-seller-departure')) AND state IN ('detected','transferring','probing','parked-watch','exited')
      AND ${ELIGIBLE_SIGNAL_SQL}
      ${strongView ? `AND ${STRONG_EVIDENCE_SQL}` : ''}
      ${view === 'alpha' ? `AND ${ALPHA_PREFILTER_SQL}` : ''}
      AND (@hasCursor='' OR ${DEPARTURE_DATE_SQL} < @cursorDate OR (${DEPARTURE_DATE_SQL} = @cursorDate AND (${EVIDENCE_RANK_SQL} > @cursorRank OR (${EVIDENCE_RANK_SQL} = @cursorRank AND domain > @cursorDomain))))
      AND (@view='all' OR sale_watch_matches_view(evidence_json,updated_at)=1)
    ORDER BY ${DEPARTURE_ORDER_SQL}
    LIMIT @limit OFFSET @offset
  `).all(params);

  return rows.map((row) => {
    let evidence = {};
    try {
      evidence = row.evidence_json ? JSON.parse(row.evidence_json) : {};
    } catch (_) {
      evidence = {};
    }
    return {
      domain: row.domain,
      reconstruction: { state:row.state,nextProbeAt:row.next_probe_at,observations:db.prepare('SELECT observed_at,kind,evidence_json FROM sale_watch_observations WHERE domain=? ORDER BY observed_at DESC LIMIT 8').all(row.domain).reverse().map(o=>({at:o.observed_at,kind:o.kind,...JSON.parse(o.evidence_json)})) },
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
  });
}

/**
 * One ledger page read straight from the stored assessment
 * (server/sale-watch-assessments.js): an indexed walk of
 * (view, report_date DESC, evidence_rank, length, domain), with q intersected
 * with the search index first and `days` applied in SQL. Never assesses a row.
 * Switchover: until the indexer worker records a complete pass (the
 * 'assessment_store' marker), the page is served by the read-time path exactly
 * as on f3c6494 (readReconstructionEntriesAssessed, same arguments), so the
 * ledger never goes dark during the first pass. Once a marker exists, any
 * VERSION, the stored path serves; a later VERSION bump is rebuilt in place and
 * never falls back. Returns { status: 'ready', source, entries, version, ledgerStore }.
 */
function readReconstructionPage(db, { limit, q = '', offset = 0, view = 'all', after = null, days = null, now, budgetMs = null, searchCacheMs = 0 } = {}) {
  const page = readLedgerPageBase(db, { limit, q, offset, view, after, days, now, budgetMs, searchCacheMs });
  return mergeTapeLeads(db, page, { limit, q, offset, view, after, days, now });
}

// Leads q recall: the leads view must contain every eligible, non-excluded
// departure in the window that the candidate tape returns for the same q
// (server/sale-watch-candidates.js), including unprobed and older-than-3-day
// departures the stored classification does not mark as a lead yet.
const TAPE_LEADS_MAX_PAGES = 5;
function tapeLeadMatches(db, { q, days, now }) {
  const cands = require('./sale-watch-candidates');
  const window = Math.min(cands.MAX_DAYS, Math.max(1, Math.floor(Number(days)) || cands.DEFAULT_DAYS));
  const out = [];
  let cursor = null;
  for (let i = 0; i < TAPE_LEADS_MAX_PAGES; i += 1) {
    const tape = cands.readSaleWatchCandidates(db, { q, days: window, limit: cands.MAX_LIMIT, ...(now ? { now } : {}), ...(cursor ? { cursor } : {}) });
    for (const row of (tape.rows || [])) out.push(row);
    cursor = tape.pagination && tape.pagination.nextCursor;
    if (!cursor) break;
  }
  return out;
}

function mergeTapeLeads(db, page, { limit, q = '', offset = 0, view = 'all', after = null, days = null, now } = {}) {
  const needle = String(q || '').trim().toLowerCase().slice(0, 100);
  if (view !== 'leads' || !needle || Number(offset) > 0 || !page || page.status !== 'ready' || !Array.isArray(page.entries)) return page;
  let tapeRows;
  try { tapeRows = tapeLeadMatches(db, { q: needle, days, now }); } catch (error) { return { ...page, tapeMerge: { error: String((error && error.message) || error) } }; }
  const have = new Set(page.entries.map(e => e.domain));
  // Bounded like the read-time q path: at most FALLBACK_Q_MAX_CANDIDATES tape
  // rows are read (and, without a stored assessment, assessed) per request.
  const extra = tapeRows.filter(r => r && r.domain && !have.has(r.domain)).slice(0, FALLBACK_Q_MAX_CANDIDATES);
  if (!extra.length) return { ...page, tapeMerge: { tape: tapeRows.length, added: 0 } };
  const store = require('./sale-watch-assessments');
  const { assessSaleEntry, evidenceRank, VERSION: EVIDENCE_VERSION } = require('./sale-watch-evidence');
  const { normalizeEntry } = require('./sale-watch');
  const domains = JSON.stringify(extra.map(r => r.domain));
  const rows = db.prepare(`SELECT domain, state, next_probe_at, first_seen_day, updated_at, probe_count, outcome_tier, exit_observed_day, evidence_json
    FROM sale_watch_candidates WHERE domain IN (SELECT value FROM json_each(?))`).all(domains);
  const stored = new Map();
  try {
    for (const a of db.prepare(`SELECT domain, version, tier, classification, rationale, assessment_json FROM ${store.TABLE} WHERE domain IN (SELECT value FROM json_each(?))`).all(domains)) stored.set(a.domain, a);
  } catch { /* no stored assessments yet */ }
  const tapeBy = new Map(extra.map(r => [r.domain, r]));
  const observations = db.prepare('SELECT observed_at, kind, evidence_json FROM sale_watch_observations WHERE domain = ? ORDER BY observed_at DESC LIMIT 8');
  const parse = v => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  const added = [];
  for (const row of rows) {
    const tape = tapeBy.get(row.domain) || {};
    const base = store.candidateEntry(row);
    const a = stored.get(row.domain) || null;
    let tier = a && a.tier;
    let classification = a && a.classification;
    let rationale = a && a.rationale;
    let assessment = a ? parse(a.assessment_json) : null;
    if (!tier && row.evidence_json) {
      try {
        const r = assessSaleEntry(normalizeEntry(base), { now: new Date(now || Date.now()) });
        tier = r.tier; classification = r.classification; rationale = r.rationale; assessment = r.assessment;
      } catch { /* keep the tape facts */ }
    }
    // Excluded / noise rows stay out of leads (they remain in the noise view).
    if (tier === 'excluded') continue;
    added.push({
      ...base,
      tier: tier || base.tier || 'suspected',
      classification: classification || null,
      rationale: rationale || base.rationale || '',
      reportDate: tape.departureDay || base.reportDate,
      assessment,
      reconstruction: {
        state: row.state,
        nextProbeAt: row.next_probe_at,
        observations: observations.all(row.domain).reverse().map(o => ({ at: o.observed_at, kind: o.kind, ...(parse(o.evidence_json) || {}) })),
      },
      storedAssessment: (a && a.version) || EVIDENCE_VERSION,
      tapeMatch: { matchedOn: tape.matchedOn || null, matchedTerm: tape.matchedTerm || null, probeState: tape.probeState || null },
    });
  }
  const key = e => ({ date: String(e.reportDate || '').slice(0, 10), rank: evidenceRank(e), domain: e.domain });
  const cmp = (x, y) => y.date.localeCompare(x.date) || ((x.rank || 0) - (y.rank || 0)) || (x.domain.length - y.domain.length) || (x.domain < y.domain ? -1 : x.domain > y.domain ? 1 : 0);
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity;
  // A page cut at its read deadline (partial) ends at its last row just as a full one does.
  const boundary = page.entries.length && (page.entries.length >= cap || page.partial) ? key(page.entries[page.entries.length - 1]) : null;
  const keep = added.filter(e => (!after || !after.domain || cmp(key(e), { date: String(after.date || ''), rank: Number(after.rank) || 0, domain: after.domain }) > 0)
    && (!boundary || cmp(key(e), boundary) <= 0));
  const merged = [...page.entries, ...keep].sort((x, y) => cmp(key(x), key(y))).slice(0, cap);
  return { ...page, entries: merged, tapeMerge: { tape: tapeRows.length, added: keep.length } };
}

function readLedgerPageBase(db, { limit, q = '', offset = 0, view = 'all', after = null, days = null, now, budgetMs = null, searchCacheMs = 0 } = {}) {
  const store = require('./sale-watch-assessments');
  if (!store.storedAssessmentsReady(db) && !store.storedWindowReady(db, { days, now })) {
    const entries = readReconstructionEntriesAssessed(db, { limit, q, offset, view, after, now });
    return { status: 'ready', source: 'read-time', entries, version: null, ledgerStore: store.ledgerStoreStatus(db, { counts: false }) };
  }
  const maxLimit = view === 'alpha' ? 5000 : 1000;
  const cappedLimit = Number.isFinite(limit) && limit > 0 ? Math.min(maxLimit, Math.floor(limit)) : maxLimit;
  return store.readStoredLedgerEntries(db, { view, q, after, limit: cappedLimit, offset, days, now, budgetMs, searchCacheMs });
}

/**
 * Ledger entries for one page (see readReconstructionPage): read-time before
 * the first complete stored pass, stored afterwards.
 */
function readReconstructionEntries(db, opts = {}) {
  const page = readReconstructionPage(db, opts);
  return page.status === 'ready' ? page.entries : [];
}

const KIT_KEY_ENTITY_MAP = {
  '&ndash;': '–',
  '&mdash;': '—',
  '&amp;': '&',
  '&nbsp;': ' ',
  '&#8211;': '–',
  '&#8212;': '—',
  '&#39;': "'",
  '&quot;': '"',
};
const KIT_KEY_ENTITY_PATTERN = /&(?:ndash|mdash|amp|nbsp|#8211|#8212|#39|quot);/g;
const KIT_KEY_EDGE_SEPARATORS = /^[-–—|:·•~/\\,.\s]+|[-–—|:·•~/\\,.\s]+$/g;
const KIT_KEY_ONLY_PUNCTUATION = /^[^a-z0-9]*$/;
const KIT_KEY_GENERIC_RESIDUES = new Set([
  'home', 'homepage', 'welcome', 'index', 'official site', 'official website',
  'coming soon', 'under construction', 'untitled', 'new site', 'my site', 'site',
]);

/**
 * Derives the adoption-kit grouping key for one candidate: the buyer-facing
 * title (evidence.buyerTitle, falling back to evidence.discovery.homepage
 * .title), lowercased, with every occurrence of the row's own domain and of
 * its label (part before the first dot, only when 4+ characters) removed, a
 * leading "www." stripped, common HTML entities decoded, leading/trailing
 * separator runs stripped, whitespace collapsed, and trimmed. Returns null
 * when there is no title, the residual key is under 6 characters, is only
 * punctuation, or is one of a fixed set of generic page residues (home,
 * welcome, coming soon, ...) that would otherwise wrongly group unrelated
 * genuine buyers as a portfolio kit.
 */
function deriveKitKey(domain, evidence) {
  const title = evidence?.buyerTitle || evidence?.discovery?.homepage?.title;
  if (!title) return null;
  // A web host's or registrar's own page ("TransIP - Reserved domain", one.com's
  // "Parked") is shown by every customer of that company: unrelated buyers, not
  // one operator's brand. 2026-12-02: three unrelated names on TransIP formed a
  // kit and casinoactu.com lost its sale.
  if (isHostDefaultTitle(title, { domain, nameservers: evidence?.discovery?.movement?.currentNameservers || evidence?.buyerNameservers || [], registrar: evidence?.discovery?.rdap?.registrar || '' })) return null;
  const domainLower = String(domain || '').toLowerCase();
  const label = domainLower.split('.')[0] || '';
  let key = String(title).toLowerCase();
  if (domainLower) key = key.split(domainLower).join(' ');
  if (label.length >= 4) key = key.split(label).join(' ');
  key = key.replace(KIT_KEY_ENTITY_PATTERN, (match) => KIT_KEY_ENTITY_MAP[match] || match);
  key = key.replace(/^www\./, '');
  key = key.replace(KIT_KEY_EDGE_SEPARATORS, '');
  key = key.replace(/\s+/g, ' ').trim();
  if (key.length < 6) return null;
  if (KIT_KEY_ONLY_PUNCTUATION.test(key)) return null;
  if (KIT_KEY_GENERIC_RESIDUES.has(key)) return null;
  return key;
}

/**
 * Marks adoption kits: after every probe wave, tags candidates whose
 * buyer-facing title matches 3+ other distinct domains (a portfolio /
 * storefront title template) so the adjudicator (server/sale-watch-evidence
 * .js, sale-evidence-v8) treats evidence.discovery.kit as portfolio
 * counter-evidence. Population: acquisition-candidate/likely-sale rows
 * whose exit_observed_day falls within the last 30 days (relative to
 * `now`). Never touches outcome/state/next_probe_at — the adjudicator
 * re-reads evidence at page time.
 */
function markAdoptionKits(db, { now } = {}) {
  const nowIso = new Date(now || Date.now()).toISOString();
  const today = isoDay(now || new Date()) || todayUtc();
  const cutoff = dateMinusDays(today, 30);
  // Indexed once the candidate keys are backfilled: the partial adopt index
  // yields only adoption-verdict rows in the window, evidence is then read by
  // primary key (no window-wide json_extract on the wave child).
  const K = require('./sale-watch-candidate-keys');
  const rows = K.candidateKeysReady(db) ? db.prepare(`
    SELECT c.domain AS domain, c.evidence_json AS evidence_json
    FROM ${K.TABLE} k INDEXED BY idx_${K.TABLE}_adopt JOIN sale_watch_candidates c ON c.domain = k.domain
    WHERE k.adopt_ev = 1 AND k.exit_observed_day >= ? AND c.evidence_json IS NOT NULL
  `).all(cutoff) : db.prepare(`
    SELECT domain, evidence_json FROM sale_watch_candidates
    WHERE evidence_json IS NOT NULL
      AND json_extract(evidence_json,'$.classification') IN ('acquisition-candidate','likely-sale')
      AND exit_observed_day >= ?
  `).all(cutoff);

  const parsed = [];
  const groups = new Map();
  for (const row of rows) {
    let evidence = null;
    try { evidence = JSON.parse(row.evidence_json); } catch { evidence = null; }
    const key = evidence ? deriveKitKey(row.domain, evidence) : null;
    parsed.push({ domain: row.domain, evidence, key });
    if (key) {
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(row.domain);
    }
  }

  const kitKeys = new Set([...groups.entries()].filter(([, domains]) => domains.size >= 3).map(([key]) => key));

  const setKit = db.prepare(`UPDATE sale_watch_candidates SET evidence_json = json_set(evidence_json, '$.discovery.kit', json(?)) WHERE domain = ?`);
  const clearKit = db.prepare(`UPDATE sale_watch_candidates SET evidence_json = json_remove(evidence_json, '$.discovery.kit') WHERE domain = ?`);

  let members = 0;
  let cleared = 0;

  // Small transactions (WAVE_WRITE_CHUNK rows) instead of one over every row.
  chunkedWrite(db, parsed, (entry) => {
    {
      const isKit = entry.key && kitKeys.has(entry.key);
      if (isKit) {
        const size = groups.get(entry.key).size;
        setKit.run(JSON.stringify({ basis: 'title', key: entry.key, size, markedAt: nowIso }), entry.domain);
        members += 1;
      } else if (entry.evidence?.discovery?.kit?.basis === 'title') {
        clearKit.run(entry.domain);
        cleared += 1;
      }
    }
  });

  return { scanned: rows.length, kits: kitKeys.size, members, cleared };
}

// ---------------------------------------------------------------------------
// Stage 2b: re-scoring stored evidence when the adjudicator changes
// ---------------------------------------------------------------------------

/**
 * Re-scores previously persisted evidence when the shared adjudicator
 * (server/sale-watch-evidence.js) changes. Selects rows whose evidence_json
 * carries an older (or missing) assessment.version, re-runs assessSaleEntry
 * against the SAME stored evidence (never re-probes the network), and maps
 * the fresh classification onto outcome/outcome_tier/state exactly like
 * probeCandidate does for a live probe result. next_probe_at, probe_count
 * and first/last seen days are never touched here — only the stored verdict
 * catches up to the current rules. Rows whose evidence has no `discovery`
 * object (curated/seed rows probed outside this pipeline) are skipped:
 * there is nothing here for the adjudicator to re-score.
 */
const REASSESS_LEAVE_STATE_CLASSIFICATIONS = new Set(['expiration', 'registry-hold', 'lander-migration', 'portfolio-kit']);

/**
 * Builds the pure `(nsKey, day) => { dailyCount, trailingCount }` lookup
 * server/sale-watch-evidence.js's assessSaleEntry needs to decide whether a
 * destination nameserver set is a LEARNED platform, backed by the exact
 * same persisted sale_watch_learned_platform_days table and trailing-window
 * query ingestMovementCandidates/rescoreExcludedCandidates use. Kept here
 * (not in sale-watch-evidence.js) so the adjudicator itself stays pure/
 * dependency-free and testable with a plain stub function.
 */
function buildLearnedPlatformLookup(db) {
  const dailyStmt = db.prepare('SELECT count FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day = ?');
  const trailingStmt = db.prepare('SELECT SUM(count) AS c FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day >= ? AND day < ?');
  return function learnedPlatformLookup(nsKey, day) {
    const referenceDay = day || todayUtc();
    const dailyCount = dailyStmt.get(nsKey, referenceDay)?.count || 0;
    const trailingStart = dateMinusDays(referenceDay, LEARNED_PLATFORM_TRAILING_DAYS);
    const trailingCount = trailingStmt.get(nsKey, trailingStart, referenceDay)?.c || 0;
    return { dailyCount, trailingCount };
  };
}

// Blocks this thread for `ms` (worker and script threads only reach it with a
// pause configured; on the caller's thread the shared pause is 0).
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Re-scores stored evidence still on an older adjudicator VERSION.
 *
 * 2026-11-12 production: this used to read every stale-version row of the
 * window in one statement (minutes on a cold 21 GB database, pinning the WAL
 * for the whole read) and then write in DEFERRED transactions, whose
 * read-to-write upgrade failed with "database is locked" as soon as the wave
 * committed. The step threw, the version was never recorded, and every boot
 * since the v16 bump repeated the full read. It now walks candidates in
 * rowid ranges of `batch` rows: each read is bounded, each write is one
 * IMMEDIATE transaction retried while the lock is busy, and `afterRid` /
 * `onPage` let the caller persist and resume the position. `budgetMs` stops
 * the walk after that long (complete: false, nextRid): about 800,000 rows were
 * owed, and rewriting them in one go would flood the dirty-assessment queue
 * past its freshness bound, so the indexer does a slice per pass.
 */
/**
 * Statements that record a row a rescoring pass turned into an unchecked
 * seller departure ({ unchecked, admit }), or null when the candidate keys
 * (which carry the seller flags) are not there yet. Creates the small
 * admissions table on first use, on the caller's (worker) connection.
 */
function sellerAdmissionStatements(db) {
  try {
    const K = require('./sale-watch-candidate-keys');
    if (!K.candidateKeysReady(db)) return null;
    const table = require('./sale-watch-freshness').SELLER_ADMISSIONS_TABLE;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (domain TEXT PRIMARY KEY, admitted_at TEXT NOT NULL) WITHOUT ROWID`);
    return {
      unchecked: db.prepare(`SELECT 1 FROM ${K.TABLE} k WHERE k.domain = ? AND ${K.keySellerUncheckedSql('k')}`),
      admit: db.prepare(`INSERT INTO ${table}(domain, admitted_at) VALUES(?, ?) ON CONFLICT(domain) DO UPDATE SET admitted_at = excluded.admitted_at`),
    };
  } catch (_) {
    return null;
  }
}

function reassessStoredEvidence(db, { sinceDays = 30, batch = 2000, now = new Date(), afterRid = 0, onPage = null, budgetMs = Infinity } = {}) {
  const start = Date.now();
  const { VERSION, assessSaleEntry } = require('./sale-watch-evidence');
  const today = isoDay(now) || todayUtc();
  const cutoff = dateMinusDays(today, sinceDays);
  // Same injected lookup ingestMovementCandidates/rescoreExcludedCandidates
  // use, so a destination nameserver set learned as a platform by either of
  // those paths is excluded here too -- ingest, rescore and reassessment
  // always agree on what counts as a platform destination.
  const learnedPlatformLookup = buildLearnedPlatformLookup(db);

  const span = Math.max(1, Math.floor(Number(batch)) || 2000);
  const top = Number(db.prepare('SELECT MAX(rowid) AS n FROM sale_watch_candidates').get().n || 0);
  const page = db.prepare(`
    SELECT domain, state, probe_count, evidence_json, updated_at FROM sale_watch_candidates
    WHERE rowid > ? AND rowid <= ?
      AND evidence_json IS NOT NULL
      AND exit_observed_day >= ?
      AND (json_extract(evidence_json,'$.assessment.version') IS NULL OR json_extract(evidence_json,'$.assessment.version') != ?)
  `);

  let scanned = 0;
  let rewritten = 0;
  let busyRetries = 0;
  const byClassification = {};

  const update = db.prepare(`
    UPDATE sale_watch_candidates
    SET evidence_json = @evidenceJson, outcome = @outcome, outcome_tier = @outcomeTier, state = @state, probe_priority = @probePriority
    WHERE domain = @domain
  `);

  // A rewrite can bring an old row back as an unchecked seller departure (a
  // live state again, or a seller origin the new adjudicator reads). The
  // freshness contract ages that row from this moment, not from its departure
  // day: the next wave owes it a check, no earlier wave did.
  const admissions = sellerAdmissionStatements(db);
  let sellerAdmitted = 0;
  const admittedAt = (now instanceof Date ? now : new Date(now)).toISOString();

  const txn = db.transaction((chunkRows) => {
      for (const row of chunkRows) {
        scanned += 1;
        let evidence;
        try { evidence = JSON.parse(row.evidence_json); } catch (_) { continue; }
        if (!evidence || !evidence.discovery) continue;

        const assessed = assessSaleEntry({ ...evidence, lastObservedAt: evidence.lastObservedAt || row.updated_at }, { now, learnedPlatformLookup });
        const cls = assessed.classification;
        const tier = assessed.tier;
        let outcome;
        let outcomeTier;
        let state;
        if (REASSESS_LEAVE_STATE_CLASSIFICATIONS.has(cls)) {
          outcome = cls;
          outcomeTier = null;
          state = row.state;
        } else if (tier === 'probable') {
          outcome = 'likely-sale';
          outcomeTier = 'probable';
          state = 'detected';
        } else if (tier === 'transfer') {
          outcome = 'registrar-transfer';
          outcomeTier = 'transfer';
          state = 'transferring';
        } else if (tier === 'suspected') {
          outcome = 'unconfirmed-move';
          outcomeTier = 'suspected';
          state = (row.state === 'exited' || row.state === 'parked-watch') ? row.state : 'probing';
        } else {
          outcome = cls || null;
          outcomeTier = null;
          state = row.state;
        }

        const uncheckedBefore = admissions ? Boolean(admissions.unchecked.get(row.domain)) : true;
        update.run({
          evidenceJson: JSON.stringify(assessed),
          outcome,
          outcomeTier,
          state,
          probePriority: movementProbePriority(assessed, state, { probeCount: row.probe_count, domain: row.domain }),
          domain: row.domain,
        });
        if (!uncheckedBefore && admissions.unchecked.get(row.domain)) {
          admissions.admit.run(row.domain, admittedAt);
          sellerAdmitted += 1;
        }
        require('./sale-watch-search').writeSearchDocument(db, row.domain, assessed);
        rewritten += 1;
        byClassification[cls] = (byClassification[cls] || 0) + 1;
      }
  });
  const pauseMs = require('./sale-watch-yield').transactionPause();
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : Infinity;
  let complete = true;
  let nextRid = top;
  for (let lo = Math.max(0, Math.floor(Number(afterRid)) || 0); lo < top; lo += span) {
    if (Date.now() - start >= budget) { complete = false; nextRid = lo; break; }
    const rows = page.all(lo, lo + span, cutoff, VERSION);
    if (rows.length) {
      for (let attempt = 0; ; attempt += 1) {
        try { txn.immediate(rows); break; } catch (err) {
          if (!isLockError(err) || attempt >= 20) throw err;
          busyRetries += 1;
          sleepSync(Math.min(2000, 100 * (attempt + 1)));
        }
      }
    }
    if (onPage) { try { onPage(Math.min(top, lo + span)); } catch (_) { /* the resume point is advisory */ } }
    sleepSync(pauseMs);
  }

  return { scanned, rewritten, byClassification, busyRetries, sellerAdmitted, complete, nextRid, ms: Date.now() - start };
}

/**
 * Runs reassessStoredEvidence once per adjudicator version change: keeps a
 * tiny sale_watch_meta(key,value) table, and when the stored
 * 'assessment_version' differs from the current VERSION exported by
 * ./sale-watch-evidence, re-scores the trailing 30 days of stored evidence
 * and records the new version. No-op (ran:false) once the version matches.
 */

// ---------------------------------------------------------------------------
// Deliverable 4: startup backfill under the current intake rules
// ---------------------------------------------------------------------------

// Bumped whenever ingestMovementCandidates' admission/exclusion rules change
// (platform/expiry exclusion, learned-platform thresholds, eligible-vs-legacy
// ordering) so a deployed rule change automatically re-ingests the backfill
// window once, exactly like ensureAssessmentVersion does for the adjudicator.
// v2: adds ensureReprobeFailedEvidence (re-probes transient probe failures in
// the backfill window with the current, retry/backoff-capable probe client)
// and extends the backfill window to 10 trailing days. Bumping this constant
// re-runs ensureIntakeBackfill's ingest + rescore + reprobe trio once.
const INTAKE_RULES_VERSION = 'v2-reprobe-failed-evidence-10day-backfill';
// 10 trailing days: as of this fix 2026-09-15 and 2026-09-16 had never been
// re-ingested under the learned-platform/expiry-exclusion intake rules, and
// the whole 2026-09-17..24 window's probe evidence was recorded before the
// fetchText retry/backoff reliability fix, so the window needs both
// re-ingestion (Deliverable 4) and re-probing (below).
const DEFAULT_INTAKE_BACKFILL_FROM_DAY = '2026-09-15';

// ---------------------------------------------------------------------------
// Deliverable 1: re-score stale rows under the current intake exclusion rules
// ---------------------------------------------------------------------------

/**
 * Creates (IF NOT EXISTS) the tiny sale_watch_meta(key,value) bookkeeping
 * table shared by rescoreExcludedCandidates/ensureRescoreExcluded,
 * ensureIntakeBackfill and ensureAssessmentVersion, so each is safe to call
 * on any database without duplicating the CREATE TABLE statement.
 */
function ensureSaleWatchMetaTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sale_watch_meta (key TEXT PRIMARY KEY, value TEXT)`);
}

// Non-terminal states a stale row can still be sitting in when its recorded
// destination is re-evaluated: terminal states (resolved/abandoned/expired/
// dropped) are left untouched -- adjudication already finished on them.
const RESCORE_ELIGIBLE_STATES = ['exited', 'probing', 'parked-watch', 'detected', 'transferring'];

/**
 * Re-scores previously admitted candidate rows (last_stream =
 * 'zone-seller-departure') whose RECORDED destination nameservers (the
 * evidence's discovery.movement.currentNameservers, falling back to
 * buyerNameservers) now match a static/learned platform destination or a
 * known expiry destination under ingestMovementCandidates' CURRENT rules.
 * Never re-probes the network -- classification uses only what is already
 * stored plus the already-persisted sale_watch_learned_platform_days table
 * (the same trailing-window lookup ingestMovementCandidates itself uses).
 * Matched rows move to state='dropped', outcome='platform-excluded' or
 * 'expiry-excluded', outcome_tier=null, next_probe_at=null (never probed
 * again), with a non-destructive `discovery.rescoredExcluded` marker added
 * to the evidence so prior evidence stays readable and this pass never
 * reprocesses the same row twice. Owner-migration rows (outcome or
 * evidence.classification === 'owner-migration') and rows with no recorded
 * destination are left untouched. Never throws.
 */
function rescoreExcludedCandidates(db, { fromDay, toDay, now, batch = 2000 } = {}) {
  ensureSaleWatchMetaTable(db);
  const today = isoDay(now || new Date()) || todayUtc();
  const effectiveToDay = toDay || today;
  const platformMatcher = buildPlatformMatcher();
  const dailyStmt = db.prepare('SELECT count FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day = ?');
  const trailingStmt = db.prepare('SELECT SUM(count) AS c FROM sale_watch_learned_platform_days WHERE ns_key = ? AND day >= ? AND day < ?');

  let rows;
  try {
    rows = db.prepare(`
      SELECT domain, exit_observed_day, evidence_json FROM sale_watch_candidates
      WHERE last_stream = 'zone-seller-departure'
        AND exit_observed_day >= ? AND exit_observed_day <= ?
        AND state IN (${RESCORE_ELIGIBLE_STATES.map(() => '?').join(',')})
        AND evidence_json IS NOT NULL
        AND json_extract(evidence_json,'$.discovery.rescoredExcluded') IS NULL
        AND (outcome IS NULL OR outcome != 'owner-migration')
        AND (json_extract(evidence_json,'$.classification') IS NULL OR json_extract(evidence_json,'$.classification') != 'owner-migration')
    `).all(fromDay, effectiveToDay, ...RESCORE_ELIGIBLE_STATES);
  } catch (err) {
    console.warn(`[SaleWatchRecon] rescoreExcludedCandidates: failed to read rows: ${err.message}`);
    return { scanned: 0, excludedPlatform: 0, excludedExpiry: 0, skipped: 0, error: err.message };
  }

  let scanned = 0;
  let excludedPlatform = 0;
  let excludedExpiry = 0;
  let skipped = 0;
  const nowIso = new Date(now || Date.now()).toISOString();

  const update = db.prepare(`
    UPDATE sale_watch_candidates
    SET state = 'dropped', outcome = @outcome, outcome_tier = NULL, next_probe_at = NULL,
        evidence_json = @evidenceJson, probe_priority = 5, updated_at = datetime('now')
    WHERE domain = @domain
  `);

  const processChunk = db.transaction((chunk) => {
    for (const row of chunk) {
      scanned += 1;
      let evidence;
      try { evidence = JSON.parse(row.evidence_json); } catch (_) { skipped += 1; continue; }
      if (!evidence || typeof evidence !== 'object') { skipped += 1; continue; }

      const destinationHosts = (evidence.discovery?.movement?.currentNameservers?.length
        ? evidence.discovery.movement.currentNameservers
        : evidence.buyerNameservers) || [];
      if (!destinationHosts.length) { skipped += 1; continue; }

      const staticMatch = platformMatcher(destinationHosts);
      let isPlatform = staticMatch.isPlatform;
      let provider = staticMatch.provider;
      if (!isPlatform) {
        const nsKey = nsSetKey(destinationHosts);
        if (nsKey) {
          const day = row.exit_observed_day || effectiveToDay;
          const dailyCount = dailyStmt.get(nsKey, day)?.count || 0;
          const trailingStart = dateMinusDays(day, LEARNED_PLATFORM_TRAILING_DAYS);
          const trailingCount = trailingStmt.get(nsKey, trailingStart, day)?.c || 0;
          if (learnedPlatformDecision(nsKey, { dailyCount, trailingCount }).learned) {
            isPlatform = true;
            provider = registrableNsDomain(nsKey.split(',')[0]);
          }
        }
      }
      if (isPlatform) {
        excludedPlatform += 1;
        const updatedEvidence = { ...evidence, discovery: { ...(evidence.discovery || {}), rescoredExcluded: { reason: 'platform', provider, rescoredAt: nowIso } } };
        update.run({ domain: row.domain, outcome: 'platform-excluded', evidenceJson: JSON.stringify(updatedEvidence) });
        continue;
      }

      const expiryMatch = isExpiryDestination(destinationHosts);
      if (expiryMatch.isExpiry) {
        excludedExpiry += 1;
        const updatedEvidence = { ...evidence, discovery: { ...(evidence.discovery || {}), rescoredExcluded: { reason: 'expiry', provider: expiryMatch.provider, rescoredAt: nowIso } } };
        update.run({ domain: row.domain, outcome: 'expiry-excluded', evidenceJson: JSON.stringify(updatedEvidence) });
        continue;
      }

      skipped += 1;
    }
  });

  for (let i = 0; i < rows.length; i += batch) processChunk(rows.slice(i, i + batch));

  return { scanned, excludedPlatform, excludedExpiry, skipped };
}

/**
 * Runs rescoreExcludedCandidates once per INTAKE_RULES_VERSION change, using
 * its own sale_watch_meta key ('rescore_excluded_version') so it converges
 * independently of ensureIntakeBackfill's own guard (a caller may invoke
 * either in isolation, e.g. in tests). Never throws.
 */
function ensureRescoreExcluded(db, { fromDay = DEFAULT_INTAKE_BACKFILL_FROM_DAY, toDay, now } = {}) {
  ensureSaleWatchMetaTable(db);
  const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('rescore_excluded_version');
  if (row && row.value === INTAKE_RULES_VERSION) {
    return { ran: false, version: INTAKE_RULES_VERSION };
  }
  try {
    const latestDay = toDay || isoDay(now || new Date()) || todayUtc();
    const result = rescoreExcludedCandidates(db, { fromDay, toDay: latestDay, now });
    db.prepare(`
      INSERT INTO sale_watch_meta(key,value) VALUES('rescore_excluded_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(INTAKE_RULES_VERSION);
    return { ran: true, version: INTAKE_RULES_VERSION, fromDay, toDay: latestDay, ...result };
  } catch (err) {
    console.warn(`[SaleWatchRecon] ensureRescoreExcluded failed: ${err.message}`);
    return { ran: false, reason: 'error', error: err.message };
  }
}

function requeueFailedProbeEvidence(db, { fromDay, toDay, now, batch = 2000 } = {}) {
  const today = isoDay(now || new Date()) || todayUtc();
  const effectiveToDay = toDay || today;
  const nowIso = new Date(now || Date.now()).toISOString();
  const isTransient = (reason) => !!reason && reason !== 'httpError';
  let rows;
  try {
    rows = db.prepare(`
      SELECT domain, exit_observed_day, evidence_json FROM sale_watch_candidates
      WHERE exit_observed_day >= ? AND exit_observed_day <= ?
        AND state IN (${RESCORE_ELIGIBLE_STATES.map(() => '?').join(',')})
        AND evidence_json IS NOT NULL
        AND json_extract(evidence_json,'$.discovery.reprobeRequeuedAt') IS NULL
        AND (outcome IS NULL OR outcome != 'owner-migration')
        AND (json_extract(evidence_json,'$.classification') IS NULL OR json_extract(evidence_json,'$.classification') != 'owner-migration')
        AND (json_extract(evidence_json,'$.discovery.rdap.error') IS NOT NULL
             OR json_extract(evidence_json,'$.discovery.homepage.error') IS NOT NULL)
    `).all(fromDay, effectiveToDay, ...RESCORE_ELIGIBLE_STATES);
  } catch (err) {
    console.warn(`[SaleWatchRecon] requeueFailedProbeEvidence: failed to read rows: ${err.message}`);
    return { scanned: 0, requeued: 0, skipped: 0, byDay: {}, error: err.message };
  }

  let scanned = 0;
  let requeued = 0;
  let skipped = 0;
  const requeuedByDay = new Map();

  const update = db.prepare(`
    UPDATE sale_watch_candidates
    SET next_probe_at = @nowIso, probe_priority = -1, evidence_json = @evidenceJson, search_text = NULL, updated_at = datetime('now')
    WHERE domain = @domain
  `);
  const upsertDay = db.prepare(`
    INSERT INTO sale_watch_reprobe_days(day, requeued, updated_at) VALUES(@day, @count, @nowIso)
    ON CONFLICT(day) DO UPDATE SET requeued = sale_watch_reprobe_days.requeued + excluded.requeued, updated_at = excluded.updated_at
  `);

  const processChunk = db.transaction((chunk) => {
    for (const row of chunk) {
      scanned += 1;
      let evidence;
      try { evidence = JSON.parse(row.evidence_json); } catch (_) { skipped += 1; continue; }
      if (!evidence || typeof evidence !== 'object') { skipped += 1; continue; }
      const rdapReason = classifyProbeFailureReason(evidence.discovery?.rdap?.error);
      const homepageReason = classifyProbeFailureReason(evidence.discovery?.homepage?.error);
      if (!isTransient(rdapReason) && !isTransient(homepageReason)) { skipped += 1; continue; }
      const updatedEvidence = { ...evidence, discovery: { ...(evidence.discovery || {}), reprobeRequeuedAt: nowIso } };
      update.run({ domain: row.domain, nowIso, evidenceJson: JSON.stringify(updatedEvidence) });
      requeued += 1;
      const day = row.exit_observed_day || effectiveToDay;
      requeuedByDay.set(day, (requeuedByDay.get(day) || 0) + 1);
    }
  });

  for (let i = 0; i < rows.length; i += batch) processChunk(rows.slice(i, i + batch));

  const dayTxn = db.transaction(() => {
    for (const [day, count] of requeuedByDay) upsertDay.run({ day, count, nowIso });
  });
  dayTxn();

  return { scanned, requeued, skipped, byDay: Object.fromEntries(requeuedByDay) };
}

function ensureReprobeFailedEvidence(db, { fromDay = DEFAULT_INTAKE_BACKFILL_FROM_DAY, toDay, now } = {}) {
  ensureSaleWatchMetaTable(db);
  const version = `${INTAKE_RULES_VERSION}::${PROBE_CLIENT_VERSION}`;
  const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('reprobe_failed_version');
  if (row && row.value === version) {
    return { ran: false, version };
  }
  try {
    const latestDay = toDay || isoDay(now || new Date()) || todayUtc();
    const result = requeueFailedProbeEvidence(db, { fromDay, toDay: latestDay, now });
    db.prepare(`
      INSERT INTO sale_watch_meta(key,value) VALUES('reprobe_failed_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(version);
    return { ran: true, version, fromDay, toDay: latestDay, ...result };
  } catch (err) {
    console.warn(`[SaleWatchRecon] ensureReprobeFailedEvidence failed: ${err.message}`);
    return { ran: false, reason: 'error', error: err.message };
  }
}

/**
 * Re-ingests every day's movement tape from `fromDay` through `toDay`
 * (default: today) under the CURRENT ingestMovementCandidates rules, once
 * per INTAKE_RULES_VERSION change (guarded via the same sale_watch_meta
 * table ensureAssessmentVersion uses, under a different key). Deletes the
 * sale_watch_movement_imports rows for days in range first so
 * ingestMovementCandidates' per-day signature dedup does not skip them as
 * already-imported; the underlying sale_watch_candidates upsert is
 * idempotent (ON CONFLICT DO UPDATE keyed by domain), so re-running never
 * duplicates a candidate row. Never throws -- a failure here must not block
 * server startup. No-op (ran:false) on the backfill import itself once the
 * version matches, but ensureRescoreExcluded is always attempted afterward
 * (it converges independently via its own meta key) and its result is
 * returned under `.rescore`.
 */
async function ensureIntakeBackfill(db, { directory, fromDay = DEFAULT_INTAKE_BACKFILL_FROM_DAY, toDay, now } = {}) {
  ensureSaleWatchMetaTable(db);
  const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('intake_backfill_version');
  let backfillResult;
  if (row && row.value === INTAKE_RULES_VERSION) {
    backfillResult = { ran: false, version: INTAKE_RULES_VERSION };
  } else {
    try {
      const latestDay = toDay || isoDay(now || new Date()) || todayUtc();
      const spanDays = Math.max(7, Math.ceil((Date.parse(`${latestDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000) + 1);
      db.prepare('DELETE FROM sale_watch_movement_imports WHERE day >= ? AND day <= ?').run(fromDay, latestDay);
      const result = await ingestMovementCandidates(db, { directory, maxDays: spanDays });
      db.prepare(`
        INSERT INTO sale_watch_meta(key,value) VALUES('intake_backfill_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(INTAKE_RULES_VERSION);
      backfillResult = { ran: true, version: INTAKE_RULES_VERSION, fromDay, toDay: latestDay, ...result };
    } catch (err) {
      console.warn(`[SaleWatchRecon] ensureIntakeBackfill failed: ${err.message}`);
      backfillResult = { ran: false, reason: 'error', error: err.message };
    }
  }
  let rescoreResult;
  try {
    rescoreResult = ensureRescoreExcluded(db, { fromDay, toDay, now });
  } catch (err) {
    console.warn(`[SaleWatchRecon] ensureRescoreExcluded (via ensureIntakeBackfill) failed: ${err.message}`);
    rescoreResult = { ran: false, reason: 'error', error: err.message };
  }
  let reprobeResult;
  try {
    reprobeResult = ensureReprobeFailedEvidence(db, { fromDay, toDay, now });
  } catch (err) {
    console.warn(`[SaleWatchRecon] ensureReprobeFailedEvidence (via ensureIntakeBackfill) failed: ${err.message}`);
    reprobeResult = { ran: false, reason: 'error', error: err.message };
  }
  return { ...backfillResult, rescore: rescoreResult, reprobe: reprobeResult };
}

const ASSESSMENT_VERSION_WINDOW_DAYS = 60;

function ensureAssessmentVersion(db) {
  ensureSaleWatchMetaTable(db);
  const { VERSION } = require('./sale-watch-evidence');
  const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('assessment_version');
  // Boot path: (re)build the buyer-meaningful search index once per
  // SEARCH_VERSION change and index any rows still missing a document, as a
  // single-flight cooperative background task. It never runs in this
  // synchronous call's tick and never throws into it.
  let search = null;
  try {
    search = require('./sale-watch-search').startSearchIndexRebuild(db, { sinceDays: null, assessmentVersion: true });
  } catch (err) {
    console.warn(`[SaleWatchRecon] search index rebuild could not start: ${err.message}`);
    search = { error: err.message };
  }
  if (row && row.value === VERSION) {
    return { ran: false, version: VERSION, search };
  }
  // File-backed handles: the VERSION rescoring belongs to the off-main index
  // worker (runBulkPass -> applyAssessmentVersion, small transactions), which
  // the rebuild request above already started. Only in-memory handles (tests,
  // scripts) rescore on the caller's thread.
  const fileBacked = typeof db.name === 'string' && db.name && db.name !== ':memory:' && !db.memory;
  if (fileBacked) return { ran: false, deferred: 'index-worker', version: VERSION, search };
  return { ...applyAssessmentVersion(db), search };
}

/** True while a VERSION rescoring has started and not finished (a saved position on VERSION exists). Read-only. */
function assessmentVersionPending(db) {
  try {
    const { VERSION } = require('./sale-watch-evidence');
    const saved = JSON.parse((db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('assessment_version_cursor') || {}).value || 'null');
    return Boolean(saved && saved.version === VERSION);
  } catch (_) { return false; }
}

/**
 * Rescoring step behind ensureAssessmentVersion: when the stored
 * 'assessment_version' differs from VERSION, re-scores the trailing 30 days in
 * `batch`-row transactions and records the version. Run by the index worker.
 */
function applyAssessmentVersion(db, { batch = 200, now = new Date(), budgetMs = Infinity } = {}) {
  ensureSaleWatchMetaTable(db);
  const { VERSION } = require('./sale-watch-evidence');
  const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get('assessment_version');
  if (row && row.value === VERSION) return { ran: false, version: VERSION };
  // Cover the widest window /api/sale-watch serves (days<=60), so a likely-sale
  // that dropped only because of staleness under an older VERSION is restored
  // in every window the UI or API can show.
  // The position survives a restart: a rescoring cut short resumes where it
  // stopped instead of starting over on every boot.
  const CURSOR = 'assessment_version_cursor';
  const setMeta = db.prepare('INSERT INTO sale_watch_meta(key,value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  let afterRid = 0;
  try {
    const saved = JSON.parse((db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get(CURSOR) || {}).value || 'null');
    if (saved && saved.version === VERSION && Number(saved.rid) > 0) afterRid = Number(saved.rid);
  } catch (_) { afterRid = 0; }
  const result = reassessStoredEvidence(db, {
    sinceDays: ASSESSMENT_VERSION_WINDOW_DAYS, batch, now, afterRid, budgetMs,
    onPage: rid => setMeta.run(CURSOR, JSON.stringify({ version: VERSION, rid, at: new Date().toISOString() })),
  });
  // Out of budget: the saved position carries on in the next pass.
  if (!result.complete) return { ran: true, version: VERSION, resumedFrom: afterRid || null, ...result };
  db.transaction(() => {
    setMeta.run('assessment_version', VERSION);
    db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(CURSOR);
  }).immediate();
  return { ran: true, version: VERSION, resumedFrom: afterRid || null, ...result };
}

/**
 * Applies the WAL-mode pragma set every sale_watch.db connection (recon
 * writer and dbReadQuery readonly workers) must share so interactive reads
 * never block behind the hourly wave's write transactions. WAL readers see
 * the last committed snapshot instead of waiting on the writer's journal
 * lock (journal_mode=delete serializes readers behind writers; WAL does
 * not). wal_autocheckpoint bounds -wal file growth between checkpoints.
 * Never throws — falls back to whatever journal mode the file already has
 * (e.g. a read-only filesystem) and logs a warning instead.
 */
/**
 * Makes every transaction on this handle take the write lock when it begins.
 * A deferred transaction that reads before it writes fails at once with
 * "database is locked" whenever another connection commits in between (the
 * busy timeout does not apply to that case), so under a continuous writer such
 * as a verdict rebuild the hourly import lost every retry. Explicit
 * .deferred() / .exclusive() calls are unchanged; read-only handles are skipped.
 */
function lockWritesUpFront(db) {
  if (!db || db.readonly || db.__writeLockUpFront) return db;
  const original = db.transaction.bind(db);
  db.transaction = fn => {
    const txn = original(fn);
    const run = function run(...args) { return txn.immediate.apply(this, args); };
    run.default = run; run.deferred = txn.deferred; run.immediate = txn.immediate; run.exclusive = txn.exclusive;
    return run;
  };
  db.__writeLockUpFront = true;
  return db;
}

function configureSaleWatchDb(db) {
  try { lockWritesUpFront(db); } catch (err) { console.warn('[SaleWatchRecon] write-lock setup unavailable:', err.message); }
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('wal_autocheckpoint = 2000');
    // Without a size limit SQLite only rewinds the WAL; the file itself never
    // shrinks after a large backlog (2026-11-07: 4 GB -wal held open).
    db.pragma(`journal_size_limit = ${SALE_WATCH_JOURNAL_SIZE_LIMIT}`);
  } catch (err) {
    console.warn('[SaleWatchRecon] WAL mode unavailable:', err.message);
  }
  return db;
}

const SALE_WATCH_JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;

/** Size in bytes of `db`'s -wal file, or null for in-memory handles / no file. Never throws. */
function walFileBytes(db) {
  const name = db && typeof db.name === 'string' ? db.name : '';
  if (!name || name === ':memory:' || db.memory) return null;
  try { return fs.statSync(`${name}-wal`).size; } catch (_) { return 0; }
}

/**
 * Runs wal_checkpoint(mode) on `db` and reports { mode, busy, log, checkpointed,
 * beforeBytes, afterBytes }. busy=1 means a reader pinned an older snapshot so
 * the log could not be fully reset; the next stage boundary tries again.
 * Returns null for in-memory handles. Never throws.
 */
function checkpointWal(db, { mode = 'TRUNCATE' } = {}) {
  const beforeBytes = walFileBytes(db);
  if (beforeBytes === null) return null;
  const safeMode = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(String(mode).toUpperCase()) ? String(mode).toUpperCase() : 'TRUNCATE';
  try {
    const row = db.pragma(`wal_checkpoint(${safeMode})`)[0] || {};
    return { mode: safeMode, busy: Number(row.busy) || 0, log: Number(row.log) || 0, checkpointed: Number(row.checkpointed) || 0, beforeBytes, afterBytes: walFileBytes(db), at: new Date().toISOString() };
  } catch (err) {
    return { mode: safeMode, error: err.message, code: err.code || null, beforeBytes, afterBytes: walFileBytes(db), at: new Date().toISOString() };
  }
}

/**
 * WAL upkeep for a connection that writes all day (the indexer worker). The
 * wave truncates the WAL at its stage boundaries, but only while a wave runs,
 * and only when no reader is in the log at that instant (2026-12-01: `busy 1`
 * on nine waves in a row while the file went from 2 GB to 20.9 GB). Returns a
 * function to call between transactions: at most every `everyMs` it looks at
 * the -wal file and, when it is over `overBytes`, runs a PASSIVE checkpoint
 * (never takes the write lock) and then, only if that copied the whole log,
 * a TRUNCATE with a short busy timeout so a reader in the log costs the
 * writers `truncateWaitMs` at most. Each attempt is returned (and logged when
 * the file shrank, or when it has been over the bound for `warnAfterMs`).
 */
function createWalKeeper(db, {
  everyMs = 60000, overBytes = SALE_WATCH_JOURNAL_SIZE_LIMIT * 2, truncateWaitMs = 1500, busyTimeoutMs = 15000,
  warnAfterMs = 15 * 60000, now = Date.now, log = console, label = 'indexer',
} = {}) {
  let lastAt = 0;
  let overSince = null;
  let warnedAt = 0;
  const keep = () => {
    const t = now();
    if (t - lastAt < everyMs) return null;
    lastAt = t;
    if (!db || db.inTransaction) return null;
    const beforeBytes = walFileBytes(db);
    if (beforeBytes == null || beforeBytes <= overBytes) { overSince = null; return { beforeBytes, afterBytes: beforeBytes, skipped: true }; }
    if (overSince == null) overSince = t;
    const passive = checkpointWal(db, { mode: 'PASSIVE' });
    let result = passive;
    if (passive && !passive.error && passive.log === passive.checkpointed) {
      try { db.pragma(`busy_timeout = ${Math.max(0, Math.floor(truncateWaitMs))}`); } catch (_) { /* keep the timeout */ }
      try { result = checkpointWal(db, { mode: 'TRUNCATE' }); } finally {
        try { db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`); } catch (_) { /* keep the timeout */ }
      }
    }
    const afterBytes = walFileBytes(db);
    if (afterBytes != null && afterBytes <= overBytes) {
      if (log) { try { log.log(`[SaleWatchWal] ${label}: wal ${beforeBytes} B -> ${afterBytes} B (${result.mode})`); } catch (_) { /* advisory */ } }
      overSince = null;
    } else if (t - overSince >= warnAfterMs && t - warnedAt >= warnAfterMs) {
      warnedAt = t;
      // log > checkpointed: a reader's snapshot is older than the end of the log.
      if (log) { try { log.warn(`[SaleWatchWal] ${label}: wal ${afterBytes} B for ${Math.round((t - overSince) / 60000)} min; ${passive && passive.log !== passive.checkpointed ? `a reader holds frame ${passive.checkpointed} of ${passive.log}` : `log copied, a reader is still in it (${result.mode} busy ${result.busy})`}`); } catch (_) { /* advisory */ } }
    }
    return { ...result, passive, afterBytes };
  };
  return keep;
}

module.exports = {
  createWalKeeper,
  ensureReconstructionSchema,
  isLockError,
  withLockRetry,
  chunkedWrite,
  chunkedWriteAsync,
  WAVE_WRITE_CHUNK,
  waveBacklogSlices,
  DEFAULT_BACKLOG_SLICES,
  checkpointWal,
  walFileBytes,
  SALE_WATCH_JOURNAL_SIZE_LIMIT,
  ingestMovementCandidates,
  ensureIntakeBackfill,
  INTAKE_RULES_VERSION,
   DEFAULT_INTAKE_BACKFILL_FROM_DAY,
  intakeCoverage,
  classifyProbeFailureReason,
  rescoreExcludedCandidates,
  ensureRescoreExcluded,
  ingestDiscoveryCandidates,
  recordObservation,
   requeueFailedProbeEvidence,
   ensureReprobeFailedEvidence,
  reconstructionCoverage,
  waveHealth,
  waveRetryDelayMs,
  waveRetryDelayFor,
  intakeLockLost,
  INTAKE_LOCK_RETRY_MS,
  INTAKE_LOCK_RETRY_MAX,
  waveRunFailed,
  waveRunInterrupted,
  closeInterruptedWaves,
  WAVE_INTERRUPTED_REASON,
  persistUniverseDay,
  diffUniverseDays,
  enqueueExitCandidates,
  enqueueExitCandidatesChunked,
  pruneUniverseDays,
  runDailyUniversePass,
  enumerateForSaleUniverse,
  todayUtc,
  dayFilePath,
  readDaySet,
  freeDiskMb,
  DEFAULT_MAX_EXITS_PER_DAY,
  DEFAULT_UNIVERSE_KEEP_DAYS,
  selectDueCandidates,
  computeEligibleBacklog,
  computeWaveSize,
  backfillProbePriority,
  drainProbeBacklog,
  searchIndexPerWave,
  storedFirstProbePriority,
  PROBE_PRIORITY_DUE_DAYS,
  movementProbePriority,
  movementUpsertSql, movementRecord, initialMovementEvidence, eligibleSignal, sellerAdmissionStatements,
  movementShapePriority,
  probeKitKey,
  firstProbeHealth,
  FIRST_PROBE_PRIORITY,
  KIT_FIRST_PROBE_PRIORITY,
  KIT_SAMPLE_PER_BATCH,
  FIRST_PROBE_DEFERRED_PRIORITY,
  probeCandidate,
  rdapRetryHours,
  runProbeWave,
  readReconstructionEntries,
  readReconstructionEntriesAssessed,
  FALLBACK_Q_MAX_CANDIDATES,
  fallbackQueryCandidates,
  readReconstructionPage,
  readLedgerPageBase,
  mergeTapeLeads,
  markAdoptionKits,
  deriveKitKey,
  reassessStoredEvidence,
  ensureAssessmentVersion,
  applyAssessmentVersion,
  assessmentVersionPending,
  configureSaleWatchDb, lockWritesUpFront,
  // Shared with server/sale-watch-candidates.js so the full candidate tape
  // reuses this module's own exclusion and departure-day definitions instead
  // of copying them into a second classifier.
  ELIGIBLE_SIGNAL_SQL,
  DEPARTURE_DATE_SQL,
  EVIDENCE_RANK_SQL,
  // Shared with server/sale-watch-assessments.js, whose stored view
  // membership applies the same strong-evidence and alpha name prefilters.
  STRONG_EVIDENCE_SQL,
  ALPHA_PREFILTER_SQL,
};
