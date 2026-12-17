const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// On Railway, use /data volume mount if available; otherwise local data/
const dataDir = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH)
  : path.join(__dirname, '../data');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const dbPath = path.join(dataDir, 'domains.db');

// Resilient open. A crash can leave a wrong-sized `-shm` file (the WAL shared-
// memory INDEX), so switching to WAL fails with SQLITE_IOERR_SHMSIZE and the
// whole app crash-loops. The `-shm` is derived state — SQLite rebuilds it from
// the `-wal` on next open — so deleting ONLY `-shm` (never `-wal`, which can
// hold committed-but-uncheckpointed rows) is the documented, data-safe
// recovery. Retry once after clearing it.
function openDatabaseWithWal() {
  let database = new Database(dbPath);
  try {
    database.pragma('journal_mode = WAL');
    return database;
  } catch (err) {
    const recoverable = /SHMSIZE|disk I\/O error|database disk image is malformed/i.test(String(err && err.message));
    if (!recoverable) throw err;
    console.warn(`[DB] WAL switch failed (${err.message}); clearing stale -shm and retrying`);
    try { database.close(); } catch { /* already unusable */ }
    try { fs.rmSync(`${dbPath}-shm`, { force: true }); } catch (e) { console.warn('[DB] could not remove -shm:', e.message); }
    database = new Database(dbPath);
    try {
      database.pragma('journal_mode = WAL');
    } catch (err2) {
      // Last resort: keep the app alive in rollback-journal mode (no -shm needed).
      // Concurrent writers are rarer than total downtime; surface it loudly.
      console.error(`[DB] WAL still failing after -shm reset (${err2.message}); falling back to journal_mode=DELETE`);
      database.pragma('journal_mode = DELETE');
    }
    return database;
  }
}

const db = openDatabaseWithWal();

db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 15000');
db.pragma('cache_size = -32768'); // 32MB page cache
// Cap the WAL file size. On the Mac a watchdog process truncates the WAL, but on
// Railway (no watchdog) the WAL grew unbounded and FILLED the 5GB volume → "disk I/O
// error" on every write → healthcheck failed → crash-loop → 502s for the agents.
// journal_size_limit truncates the WAL back to this size after each checkpoint
// (auto-checkpoint fires every ~4MB), so the WAL can never balloon again.
db.pragma('journal_size_limit = 67108864'); // 64MB

// Boot audit (2026-11-07 outages): the maintenance below used to run
// synchronously on the HTTP server's main thread before listen: dozens of
// CREATE INDEX on the 33 GB domains table, whole-table UPDATE/DELETE backfills,
// the drop_event_daily_counts GROUP BY backfill, the FTS rebuild/catch-up and
// PRAGMA optimize. When the server sets DOMAINSCOUT_DEFER_DB_MAINTENANCE=1 and
// the database already exists, the main thread does only cheap metadata work
// (CREATE TABLE IF NOT EXISTS, ADD COLUMN). Everything heavy (execBootSchema
// index/UPDATE statements and runHeavy blocks) runs in
// server/db-maintenance-child.js after listen, which requires this module with
// deferral off. A fresh (empty) database still runs everything inline because
// it is small. Every statement is idempotent (IF NOT EXISTS, guarded
// backfills, single-transaction dedc setup), so a restart mid-maintenance
// simply re-runs it. tests/boot-main-thread.test.js fails on heavy SQL added
// outside these helpers.
const domainsTableExisted = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'domains'").get());
const deferHeavyMaintenance = process.env.DOMAINSCOUT_DEFER_DB_MAINTENANCE === '1' && domainsTableExisted;
function cheapSchemaStatements(sql) {
  return sql.replace(/--[^\n]*/g, '').split(';').map(st => st.trim()).filter(st => /^CREATE\s+(VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(st));
}
function execBootSchema(sql) {
  if (!deferHeavyMaintenance) return db.exec(sql);
  for (const statement of cheapSchemaStatements(sql)) db.exec(statement);
  return undefined;
}
function runHeavy(fn) {
  if (!deferHeavyMaintenance) fn();
}

if (process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE !== '1') {
execBootSchema(`
  CREATE TABLE IF NOT EXISTS domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL,
    tld TEXT NOT NULL,
    stream TEXT NOT NULL,
    source TEXT,
    status TEXT DEFAULT 'active',
    auction_end TEXT,
    auction_price REAL,
    auction_url TEXT,
    age_years INTEGER,
    wayback_snapshots INTEGER,
    wayback_first TEXT,
    wayback_last TEXT,
    dns_available INTEGER DEFAULT NULL,
    registration_available INTEGER DEFAULT NULL,
    first_available_at TEXT,
    availability_checked_at TEXT,
    availability_source TEXT,
    availability_error TEXT,
    quality_score INTEGER DEFAULT 0,
    quality_reasons TEXT,
    length INTEGER,
    has_numbers INTEGER DEFAULT 0,
    has_hyphens INTEGER DEFAULT 0,
    drop_date TEXT,
    expiry_date TEXT,
    whois_checked TEXT,
    discovered_at TEXT DEFAULT (datetime('now')),
    seen INTEGER DEFAULT 0,
    saved INTEGER DEFAULT 0,
    skipped INTEGER DEFAULT 0,
    notes TEXT,
    UNIQUE(domain, stream)
  );

  CREATE INDEX IF NOT EXISTS idx_tld ON domains(tld);
  CREATE INDEX IF NOT EXISTS idx_domain ON domains(domain);
  CREATE INDEX IF NOT EXISTS idx_tld_domain ON domains(tld, domain);
  CREATE INDEX IF NOT EXISTS idx_stream ON domains(stream);
  CREATE INDEX IF NOT EXISTS idx_discovered ON domains(discovered_at);
  CREATE INDEX IF NOT EXISTS idx_saved ON domains(saved);
  CREATE INDEX IF NOT EXISTS idx_skipped ON domains(skipped);
  CREATE INDEX IF NOT EXISTS idx_stream_discovered ON domains(stream, discovered_at);
  CREATE INDEX IF NOT EXISTS idx_tld_discovered ON domains(tld, discovered_at);
  CREATE INDEX IF NOT EXISTS idx_tld_stream ON domains(tld, stream);
  CREATE INDEX IF NOT EXISTS idx_stream_domain ON domains(stream, domain);
  CREATE INDEX IF NOT EXISTS idx_stream_expiry ON domains(stream, expiry_date);
  CREATE INDEX IF NOT EXISTS idx_stream_auction_end ON domains(stream, auction_end);
  CREATE INDEX IF NOT EXISTS idx_stream_discovered_id ON domains(stream, discovered_at, id);
  CREATE INDEX IF NOT EXISTS idx_tld_auction_price ON domains(tld, auction_price);
  CREATE INDEX IF NOT EXISTS idx_tld_age_years ON domains(tld, age_years);
  CREATE INDEX IF NOT EXISTS idx_tld_length ON domains(tld, length);
  CREATE INDEX IF NOT EXISTS idx_tld_wayback ON domains(tld, wayback_snapshots);
  CREATE INDEX IF NOT EXISTS idx_tld_expiry ON domains(tld, expiry_date);
  CREATE INDEX IF NOT EXISTS idx_tld_auction_end ON domains(tld, auction_end);
  CREATE INDEX IF NOT EXISTS idx_tld_drop_date ON domains(tld, drop_date);
  CREATE INDEX IF NOT EXISTS idx_stream_auction_price ON domains(stream, auction_price);
  CREATE INDEX IF NOT EXISTS idx_stream_age_years ON domains(stream, age_years);
  CREATE INDEX IF NOT EXISTS idx_length ON domains(length);
  CREATE INDEX IF NOT EXISTS idx_expiry_date ON domains(expiry_date);
  CREATE INDEX IF NOT EXISTS idx_drop_date ON domains(drop_date);
  CREATE INDEX IF NOT EXISTS idx_auction_end ON domains(auction_end);
  CREATE INDEX IF NOT EXISTS idx_auction_price ON domains(auction_price);
  CREATE INDEX IF NOT EXISTS idx_age_years ON domains(age_years);
  -- Partial index: wayback_snapshots>0 is extremely sparse (~100 of 1.6M). A plain
  -- index on the column is ignored by the planner (it walks idx_discovered scanning
  -- all rows = 33s). This partial index in discovered_at order serves the
  -- hasWayback filter + ORDER BY discovered_at directly = 0.02s.
  CREATE INDEX IF NOT EXISTS idx_wayback_disc ON domains(discovered_at DESC) WHERE wayback_snapshots > 0;
  -- Sort-by-wayback (ORDER BY wayback_snapshots DESC/ASC) is a real domainer signal but
  -- had NO usable index: idx_wayback_disc serves the FILTER (discovered_at order), not the
  -- SORT, so sorting the all view by wayback full-scanned + TEMP B-TREE'd 1.5M rows = 10s.
  -- A plain column index directly provides the wayback order and early-terminates at LIMIT
  -- (10s -> 5ms, both directions). It does NOT regress the hasWayback filter — the planner
  -- still picks idx_wayback_disc for 'WHERE wayback>0 ORDER BY discovered_at' (verified).
  CREATE INDEX IF NOT EXISTS idx_wayback ON domains(wayback_snapshots);
  -- dns_available=1 is sparse (~43k of 1.5M). Filtering the all view by it walked the
  -- discovered index testing dns per row (full table fetches) = 12s. Partial index in
  -- discovered_at order serves the dnsAvailable filter directly (12s -> 60ms), same shape
  -- as idx_disc_bids / idx_wayback_disc. Tiny (only the matching rows are indexed).
  CREATE INDEX IF NOT EXISTS idx_dns_disc ON domains(discovered_at DESC) WHERE dns_available = 1;
  -- Sort/filter by age. minAge on the all view picked idx_age_years then TEMP B-TREE
  -- sorted all ~83k matches by discovered_at = 12s. Carrying age_years after the leading
  -- discovered_at lets the ordered walk test age in-index and early-terminate at LIMIT
  -- (12s -> 40ms), same idea as idx_disc_tlds for the minTlds filter.
  CREATE INDEX IF NOT EXISTS idx_disc_age ON domains(discovered_at DESC, age_years);
  -- Filter by name length. minLength/maxLength on the all view picked idx_tld_length
  -- then TEMP B-TREE sorted all ~100k matches by discovered_at = 3.3s. Carrying length
  -- after the leading discovered_at lets the ordered walk test the length range in-index
  -- and early-terminate at LIMIT (3.3s -> 39ms), same idea as idx_disc_age / idx_disc_tlds.
  CREATE INDEX IF NOT EXISTS idx_disc_length ON domains(discovered_at DESC, length);
  -- idx_disc_bids and idx_disc_base used to sit here, before the ALTER TABLE statements
  -- that add the columns they reference: a FRESH database (new install, new volume)
  -- crashed at boot with "no such column: ...". They now live in the post-migration
  -- index block below, next to the other indexes that share this same fix.

  CREATE TABLE IF NOT EXISTS base_tld_counts (
    base_name   TEXT PRIMARY KEY,
    tld_count   INTEGER NOT NULL DEFAULT 0,
    source      TEXT,
    updated_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_base_tld_counts_count
    ON base_tld_counts(tld_count DESC, base_name);

  CREATE TABLE IF NOT EXISTS scrape_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stream TEXT NOT NULL,
    ran_at TEXT DEFAULT (datetime('now')),
    domains_found INTEGER DEFAULT 0,
    domains_new INTEGER DEFAULT 0,
    error TEXT
  );
  -- "The latest run of one stream" is asked on every status read; without
  -- this it scans the whole log, which is never pruned.
  CREATE INDEX IF NOT EXISTS idx_scrape_log_stream_ran ON scrape_log(stream, ran_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS tld_check_cache (
    base_name  TEXT PRIMARY KEY,
    count      INTEGER NOT NULL,
    taken_json TEXT NOT NULL,
    all_count  INTEGER NOT NULL,
    source     TEXT,
    checked_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tld_check_cache_count ON tld_check_cache(count);

  CREATE TABLE IF NOT EXISTS sibling_tld_status (
    base_name  TEXT NOT NULL,
    tld        TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('taken', 'not_taken')),
    source     TEXT NOT NULL,
    checked_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (base_name, tld)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_sibling_tld_status_tld_status
    ON sibling_tld_status(tld, status, base_name);

  CREATE TABLE IF NOT EXISTS market_sibling_scan (
    stream                TEXT NOT NULL,
    source_tlds           TEXT NOT NULL,
    target_tlds           TEXT NOT NULL,
    snapshot_sha256       TEXT NOT NULL,
    snapshot_generated_at TEXT,
    candidate_count       INTEGER NOT NULL DEFAULT 0,
    pair_count            INTEGER NOT NULL DEFAULT 0,
    checked_count         INTEGER NOT NULL DEFAULT 0,
    taken_count           INTEGER NOT NULL DEFAULT 0,
    unknown_count         INTEGER NOT NULL DEFAULT 0,
    status                TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
    started_at            TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at          TEXT,
    error                 TEXT,
    PRIMARY KEY (stream, source_tlds, target_tlds)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS sibling_tld_queue (
    base_name       TEXT NOT NULL,
    tld             TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    requested_at    TEXT NOT NULL DEFAULT (datetime('now')),
    next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (base_name, tld)
  ) WITHOUT ROWID;

  -- Provider-neutral evidence ledger for actual releases. A domain is not an
  -- "expired" row merely because it happens to be available: it must have prior
  -- registration evidence plus an observed release event from a cataloged source.
  CREATE TABLE IF NOT EXISTS drop_events (
    domain                    TEXT NOT NULL,
    base_name                 TEXT NOT NULL,
    tld                       TEXT NOT NULL,
    source                    TEXT NOT NULL,
    source_kind               TEXT NOT NULL,
    source_event_at           TEXT NOT NULL,
    prior_registered_evidence TEXT NOT NULL,
    released_at               TEXT,
    registration_available    INTEGER,
    availability_source       TEXT,
    availability_checked_at   TEXT,
    observed_at               TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (domain, source, source_event_at)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_drop_events_release_tld
    ON drop_events(tld, released_at, domain);
  CREATE INDEX IF NOT EXISTS idx_drop_events_domain_release
    ON drop_events(domain, released_at);

  -- The catalog states which adapter owns completeness for each TLD. Coverage
  -- receipts are daily and explicit, including zero-event days, so absence of rows
  -- can never be confused with a complete day containing no drops.
  CREATE TABLE IF NOT EXISTS drop_source_catalog (
    tld                 TEXT NOT NULL,
    source              TEXT NOT NULL,
    source_kind         TEXT NOT NULL,
    enabled             INTEGER NOT NULL DEFAULT 1,
    coverage_started_on TEXT,
    metadata_json       TEXT,
    updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (tld, source)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS drop_source_coverage (
    tld               TEXT NOT NULL,
    coverage_date     TEXT NOT NULL,
    source            TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'failed')),
    observed_count    INTEGER NOT NULL DEFAULT 0,
    available_count   INTEGER NOT NULL DEFAULT 0,
    unavailable_count INTEGER NOT NULL DEFAULT 0,
    unknown_count     INTEGER NOT NULL DEFAULT 0,
    completed_at      TEXT,
    error             TEXT,
    PRIMARY KEY (tld, coverage_date, source)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_drop_source_coverage_date
    ON drop_source_coverage(coverage_date, status, tld);
  -- Trigger-maintained daily aggregate of drop_events (triggers + backfill are
  -- created in the guarded runtime section below; see drop_event_daily_counts).
  CREATE TABLE IF NOT EXISTS drop_event_daily_counts (
    tld               TEXT NOT NULL,
    coverage_date     TEXT NOT NULL,
    source            TEXT NOT NULL,
    observed_count    INTEGER NOT NULL DEFAULT 0,
    available_count   INTEGER NOT NULL DEFAULT 0,
    unavailable_count INTEGER NOT NULL DEFAULT 0,
    unknown_count     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tld, coverage_date, source)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_sibling_tld_queue_due
    ON sibling_tld_queue(next_attempt_at, requested_at);

  -- Live GoDaddy auction state (bids/price), fetched per-listing through a warmed
  -- browser (see live-listings.js). Keyed by listing id; overlaid onto rows so the UI
  -- shows practically-live bids instead of the once-a-day feed snapshot.
  CREATE TABLE IF NOT EXISTS live_listing_cache (
    listing_id  INTEGER PRIMARY KEY,
    domain      TEXT,
    bids        INTEGER,
    price       REAL,
    next_bid    REAL,
    status      TEXT,
    price_type  TEXT,
    end_time    TEXT,
    fetched_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_live_listing_cache_fetched_at
    ON live_listing_cache(fetched_at DESC);

  -- Freshness envelope advertised by an authoritative daily drop provider.
  -- Kept provider-neutral so a second deleted-domain feed can satisfy the same
  -- completeness contract without changing Expired view logic.
  CREATE TABLE IF NOT EXISTS drop_source_status (
    source          TEXT PRIMARY KEY,
    provider        TEXT NOT NULL,
    last_update     TEXT,
    available_from  TEXT,
    checked_at      TEXT NOT NULL,
    status          TEXT NOT NULL,
    error           TEXT
  );

  CREATE TABLE IF NOT EXISTS app_cache (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

// Legacy extension-cache rows have no full-universe receipt and therefore migrate
// fail-closed as partial. The producer publishes complete receipts atomically.
require('./nameverse-coverage').ensureNameverseCoverageSchema(db);

// Migrate existing databases that predate added columns
const existing = db.prepare("PRAGMA table_info(domains)").all().map(c => c.name);
if (!existing.includes('expiry_date'))   db.exec("ALTER TABLE domains ADD COLUMN expiry_date TEXT");
if (!existing.includes('whois_checked')) db.exec("ALTER TABLE domains ADD COLUMN whois_checked TEXT");
if (!existing.includes('tlds_taken'))      db.exec("ALTER TABLE domains ADD COLUMN tlds_taken INTEGER DEFAULT 0");
if (!existing.includes('tlds_checked_at')) db.exec("ALTER TABLE domains ADD COLUMN tlds_checked_at TEXT");
if (!existing.includes('bid_count'))       db.exec("ALTER TABLE domains ADD COLUMN bid_count INTEGER DEFAULT 0");
if (!existing.includes('base_name'))        db.exec("ALTER TABLE domains ADD COLUMN base_name TEXT");
if (!existing.includes('registration_available')) db.exec("ALTER TABLE domains ADD COLUMN registration_available INTEGER DEFAULT NULL");
if (!existing.includes('first_available_at')) db.exec("ALTER TABLE domains ADD COLUMN first_available_at TEXT");
if (!existing.includes('availability_checked_at')) db.exec("ALTER TABLE domains ADD COLUMN availability_checked_at TEXT");
if (!existing.includes('availability_source')) db.exec("ALTER TABLE domains ADD COLUMN availability_source TEXT");
if (!existing.includes('availability_error')) db.exec("ALTER TABLE domains ADD COLUMN availability_error TEXT");
if (!existing.includes('quality_score')) db.exec("ALTER TABLE domains ADD COLUMN quality_score INTEGER DEFAULT 0");
if (!existing.includes('quality_reasons')) db.exec("ALTER TABLE domains ADD COLUMN quality_reasons TEXT");
// Registry expiry captured during the availability (RDAP) check — used by the Expired
// view to distinguish a dropping name (past expiry: redemption/pending-delete, shown)
// from one re-registered by a new owner after expiry (future expiry, hidden). Kept
// separate from expiry_date so it can't perturb the Expiring view's use of expiry_date.
if (!existing.includes('registry_expiry')) db.exec("ALTER TABLE domains ADD COLUMN registry_expiry TEXT");

const dropEventColumns = db.prepare("PRAGMA table_info(drop_events)").all().map(c => c.name);
if (!dropEventColumns.includes('registration_available')) {
  db.exec("ALTER TABLE drop_events ADD COLUMN registration_available INTEGER DEFAULT NULL");
}

execBootSchema(`
  CREATE INDEX IF NOT EXISTS idx_tld_tlds_taken ON domains(tld, tlds_taken);
  CREATE INDEX IF NOT EXISTS idx_stream_tlds_taken ON domains(stream, tlds_taken);
  CREATE INDEX IF NOT EXISTS idx_stream_tlds_taken_domain ON domains(stream, tlds_taken DESC, domain);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_tlds_taken_domain ON domains(stream, tld, tlds_taken DESC, domain);
  CREATE INDEX IF NOT EXISTS idx_price_tlds ON domains(auction_price, tlds_taken);
  CREATE INDEX IF NOT EXISTS idx_tlds_taken ON domains(tlds_taken);
  CREATE INDEX IF NOT EXISTS idx_tld_tlds_taken_domain ON domains(tld, tlds_taken DESC, domain);
  -- The two tlds_taken indexes below used to sit in the bootstrap exec above, before the
  -- ALTER TABLE that adds tlds_taken: a FRESH database (new install, new volume) crashed at
  -- boot with "no such column: tlds_taken". They belong here, after the column migration.
  CREATE INDEX IF NOT EXISTS idx_disc_tlds ON domains(discovered_at DESC, tlds_taken);
  CREATE INDEX IF NOT EXISTS idx_tlds_taken_domain ON domains(tlds_taken DESC, domain);
  -- idx_disc_bids and idx_disc_base moved here for the same reason: they used to sit in the
  -- bootstrap exec above, before the ALTER TABLE statements that add the columns they filter
  -- on/carry, so a FRESH database (new install, new volume) crashed at boot with
  -- "no such column: bid_count". bid_count>0 is extremely sparse (~1.6k of 1.6M: only live
  -- auctions with bids). Partial index in discovered_at order serves the hasBids filter on
  -- the all view directly (5.6s walk -> 1ms), same shape as idx_wayback_disc.
  CREATE INDEX IF NOT EXISTS idx_disc_bids ON domains(discovered_at DESC) WHERE bid_count > 0;
  -- Covering index for unindexable substring/suffix search (base_name LIKE '%x'). Leading
  -- discovered_at gives the sort order; base_name is carried so the LIKE is tested IN-INDEX
  -- during the ordered walk (index-only scan, no per-row table fetch). Suffix search
  -- "ends with ly" page 1.7s -> 24ms, count -> 117ms.
  CREATE INDEX IF NOT EXISTS idx_disc_base ON domains(discovered_at DESC, base_name);
  CREATE INDEX IF NOT EXISTS idx_stream_bid_count ON domains(stream, bid_count DESC, domain);

  CREATE INDEX IF NOT EXISTS idx_base_name ON domains(base_name);
  CREATE INDEX IF NOT EXISTS idx_base_tld_discovered ON domains(base_name, tld, discovered_at);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_base ON domains(stream, tld, base_name);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_expiry ON domains(stream, tld, expiry_date);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_drop_date ON domains(stream, tld, drop_date);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_discovered ON domains(stream, tld, discovered_at);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_auction_end ON domains(stream, tld, auction_end);
  CREATE INDEX IF NOT EXISTS idx_stream_expiry_date ON domains(stream, expiry_date);
  CREATE INDEX IF NOT EXISTS idx_stream_drop_date ON domains(stream, drop_date);
  CREATE INDEX IF NOT EXISTS idx_stream_auction_end ON domains(stream, auction_end);
  CREATE INDEX IF NOT EXISTS idx_stream_auction_end_domain ON domains(stream, auction_end, domain);
  CREATE INDEX IF NOT EXISTS idx_stream_expiry_date_domain ON domains(stream, expiry_date, domain);
  CREATE INDEX IF NOT EXISTS idx_stream_drop_date_domain ON domains(stream, drop_date, domain);
  CREATE INDEX IF NOT EXISTS idx_seen_skipped ON domains(seen, skipped);
  CREATE INDEX IF NOT EXISTS idx_registration_available ON domains(registration_available);
  CREATE INDEX IF NOT EXISTS idx_first_available_at ON domains(first_available_at);
  CREATE INDEX IF NOT EXISTS idx_availability_checked ON domains(availability_checked_at);
  CREATE INDEX IF NOT EXISTS idx_tld_available_checked ON domains(tld, registration_available, availability_checked_at);
  CREATE INDEX IF NOT EXISTS idx_tld_dns_checked ON domains(tld, dns_available, availability_checked_at);
  CREATE INDEX IF NOT EXISTS idx_stream_tld_available_checked ON domains(stream, tld, registration_available, availability_checked_at);
  CREATE INDEX IF NOT EXISTS idx_quality_score ON domains(quality_score DESC, domain);
  CREATE INDEX IF NOT EXISTS idx_tld_available_quality ON domains(tld, registration_available, quality_score DESC, domain);
  CREATE INDEX IF NOT EXISTS idx_drop_events_source_status
    ON drop_events(tld, source_event_at, source, registration_available);

  CREATE TRIGGER IF NOT EXISTS domains_set_base_name_after_insert
  AFTER INSERT ON domains
  WHEN NEW.base_name IS NULL OR NEW.base_name = ''
  BEGIN
    UPDATE domains
    SET base_name = LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1))
    WHERE id = NEW.id;
  END;
`);

runHeavy(() => {
  // Check whether any legacy backfill rows actually exist via indexed read-only
  // probes before issuing an UPDATE/DELETE. In SQLite an UPDATE acquires a write
  // lock before scanning row 1; running unindexed full-table UPDATEs over a 33 GB
  // domains table on every boot held domains.db write-locked for 5-15 minutes and
  // starved every writer and HTTP request.
  const hasMissingBase =
    Boolean(db.prepare("SELECT 1 FROM domains WHERE base_name IS NULL LIMIT 1").get()) ||
    Boolean(db.prepare("SELECT 1 FROM domains WHERE base_name = '' LIMIT 1").get());
  if (hasMissingBase) {
    db.exec(`
      UPDATE domains
      SET base_name = LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1))
      WHERE base_name IS NULL OR base_name = '';
    `);
  }

  const hasMissingFirstAvail = Boolean(db.prepare(`
    SELECT 1 FROM domains
    WHERE first_available_at IS NULL
      AND registration_available = 1
      AND availability_checked_at IS NOT NULL
    LIMIT 1
  `).get());
  if (hasMissingFirstAvail) {
    db.exec(`
      UPDATE domains
      SET first_available_at = availability_checked_at
      WHERE registration_available = 1
        AND first_available_at IS NULL
        AND availability_checked_at IS NOT NULL;
    `);
  }

  // Fix mistagged Namecheap records that were previously stored as godaddy-auction.
  const hasMistaggedNamecheap = Boolean(db.prepare(`
    SELECT 1 FROM domains
    WHERE stream = 'godaddy-auction' AND source = 'Namecheap'
    LIMIT 1
  `).get());
  if (hasMistaggedNamecheap) {
    db.exec(`
      DELETE FROM domains
      WHERE source = 'Namecheap' AND stream = 'godaddy-auction'
        AND saved = 0 AND skipped = 0
        AND EXISTS (SELECT 1 FROM domains d2 WHERE d2.domain = domains.domain AND d2.stream = 'namecheap-auction')
    `);
    db.exec(`UPDATE OR IGNORE domains SET stream = 'namecheap-auction' WHERE source = 'Namecheap' AND stream = 'godaddy-auction'`);
  }

  // Fix wrong Namecheap auction URLs (old format: /market/auctions/domain/x → correct: /market/x).
  // Scoped to Namecheap-bearing streams so SQLite uses idx_stream instead of a full
  // 33 GB table scan, and persisted once clean on a populated DB.
  const urlFixDone = Boolean(db.prepare("SELECT 1 FROM app_cache WHERE key = 'db_maintenance_namecheap_url_fix_v1'").get());
  if (!urlFixDone) {
    const hasLegacyNcUrl = Boolean(db.prepare(`
      SELECT 1 FROM domains
      WHERE stream IN ('namecheap-auction', 'godaddy-auction', 'marketplace')
        AND source = 'Namecheap'
        AND auction_url LIKE '%/market/auctions/domain/%'
      LIMIT 1
    `).get());
    if (hasLegacyNcUrl) {
      db.exec(`
        UPDATE domains SET auction_url = 'https://www.namecheap.com/market/' || domain
        WHERE stream IN ('namecheap-auction', 'godaddy-auction', 'marketplace')
          AND source = 'Namecheap'
          AND auction_url LIKE '%/market/auctions/domain/%'
      `);
    }
    if (db.prepare('SELECT 1 FROM domains LIMIT 1').get()) {
      db.prepare(`
        INSERT INTO app_cache (key, value_json, updated_at)
        VALUES ('db_maintenance_namecheap_url_fix_v1', '{"ok":true}', datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run();
    }
  }
});
}

// These tables are runtime compatibility schema, not expensive maintenance.
// Desktop services intentionally skip broad index creation/backfills at every
// launch, but newly introduced runtime modules must still be able to prepare
// their statements against an existing database.
execBootSchema(`
  CREATE TABLE IF NOT EXISTS cctld_taken_idx (
    tld       TEXT NOT NULL,
    base_name TEXT NOT NULL,
    PRIMARY KEY (tld, base_name)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_cctld_taken_base
    ON cctld_taken_idx(base_name, tld);
  CREATE TABLE IF NOT EXISTS cctld_index_state (
    singleton             INTEGER PRIMARY KEY CHECK (singleton = 1),
    source_rows           INTEGER NOT NULL DEFAULT 0,
    source_max_checked_at TEXT,
    rebuilt_at            TEXT,
    refreshed_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS market_sibling_scan (
    stream                TEXT NOT NULL,
    source_tlds           TEXT NOT NULL,
    target_tlds           TEXT NOT NULL,
    snapshot_sha256       TEXT NOT NULL,
    snapshot_generated_at TEXT,
    candidate_count       INTEGER NOT NULL DEFAULT 0,
    pair_count            INTEGER NOT NULL DEFAULT 0,
    checked_count         INTEGER NOT NULL DEFAULT 0,
    taken_count           INTEGER NOT NULL DEFAULT 0,
    unknown_count         INTEGER NOT NULL DEFAULT 0,
    status                TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
    started_at            TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at          TEXT,
    error                 TEXT,
    PRIMARY KEY (stream, source_tlds, target_tlds)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS drop_events (
    domain                    TEXT NOT NULL,
    base_name                 TEXT NOT NULL,
    tld                       TEXT NOT NULL,
    source                    TEXT NOT NULL,
    source_kind               TEXT NOT NULL,
    source_event_at           TEXT NOT NULL,
    prior_registered_evidence TEXT NOT NULL,
    released_at               TEXT,
    registration_available    INTEGER,
    availability_source       TEXT,
    availability_checked_at   TEXT,
    observed_at               TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (domain, source, source_event_at)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_drop_events_release_tld
    ON drop_events(tld, released_at, domain);
  CREATE INDEX IF NOT EXISTS idx_drop_events_domain_release
    ON drop_events(domain, released_at);
  CREATE INDEX IF NOT EXISTS idx_drop_events_source_status
    ON drop_events(tld, source_event_at, source, registration_available);

  CREATE TABLE IF NOT EXISTS drop_source_catalog (
    tld                 TEXT NOT NULL,
    source              TEXT NOT NULL,
    source_kind         TEXT NOT NULL,
    enabled             INTEGER NOT NULL DEFAULT 1,
    coverage_started_on TEXT,
    metadata_json       TEXT,
    updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (tld, source)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS drop_source_coverage (
    tld               TEXT NOT NULL,
    coverage_date     TEXT NOT NULL,
    source            TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'failed')),
    observed_count    INTEGER NOT NULL DEFAULT 0,
    available_count   INTEGER NOT NULL DEFAULT 0,
    unavailable_count INTEGER NOT NULL DEFAULT 0,
    unknown_count     INTEGER NOT NULL DEFAULT 0,
    completed_at      TEXT,
    error             TEXT,
    PRIMARY KEY (tld, coverage_date, source)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_drop_source_coverage_date
    ON drop_source_coverage(coverage_date, status, tld);



  CREATE TABLE IF NOT EXISTS live_listing_cache (
    listing_id  INTEGER PRIMARY KEY,
    domain      TEXT,
    bids        INTEGER,
    price       REAL,
    next_bid    REAL,
    status      TEXT,
    price_type  TEXT,
    end_time    TEXT,
    fetched_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_live_listing_cache_fetched_at
    ON live_listing_cache(fetched_at DESC);
  CREATE TABLE IF NOT EXISTS drop_source_status (
    source          TEXT PRIMARY KEY,
    provider        TEXT NOT NULL,
    last_update     TEXT,
    available_from  TEXT,
    checked_at      TEXT NOT NULL,
    status          TEXT NOT NULL,
    error           TEXT
  );
  CREATE TABLE IF NOT EXISTS app_cache (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

const operationalDropEventColumns = db.prepare("PRAGMA table_info(drop_events)").all().map(c => c.name);
if (!operationalDropEventColumns.includes('registration_available')) {
  db.exec("ALTER TABLE drop_events ADD COLUMN registration_available INTEGER DEFAULT NULL");
}

// drop_event_daily_counts triggers + one-time backfill. eventCoverageCounts used to
// GROUP BY over the ~7M-row drop_events table with a non-sargable SUBSTR() date filter
// — ~73s cold for .com, synchronous on the main thread, per config-status poll and per
// expired page gate. The aggregate is maintained by triggers (they live in the database
// file, so every writer process keeps it current). Backfill and trigger creation happen
// in ONE IMMEDIATE transaction so no concurrent writer can slip rows between the
// aggregate snapshot and the triggers taking effect; later boots find the triggers
// present and the guard makes this a cheap no-op.
runHeavy(() => {
try {
  const dedcReady = () =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_dedc_insert'").get());
  if (!dedcReady()) {
    const prevBusyTimeout = db.pragma('busy_timeout', { simple: true });
    db.pragma('busy_timeout = 300000');
    try {
      db.exec('BEGIN IMMEDIATE');
      if (!dedcReady()) {
        const hasCounts = db.prepare('SELECT 1 FROM drop_event_daily_counts LIMIT 1').get();
        if (!hasCounts) {
          db.exec(`
            INSERT INTO drop_event_daily_counts (
              tld, coverage_date, source,
              observed_count, available_count, unavailable_count, unknown_count)
            SELECT tld, SUBSTR(source_event_at, 1, 10), source, COUNT(*),
                   SUM(CASE WHEN registration_available = 1 THEN 1 ELSE 0 END),
                   SUM(CASE WHEN registration_available = 0 THEN 1 ELSE 0 END),
                   SUM(CASE WHEN registration_available IS NULL THEN 1 ELSE 0 END)
            FROM drop_events
            GROUP BY 1, 2, 3
          `);
        }
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS trg_dedc_insert AFTER INSERT ON drop_events
          BEGIN
            INSERT INTO drop_event_daily_counts (
              tld, coverage_date, source,
              observed_count, available_count, unavailable_count, unknown_count)
            VALUES (
              NEW.tld, SUBSTR(NEW.source_event_at, 1, 10), NEW.source, 1,
              CASE WHEN NEW.registration_available = 1 THEN 1 ELSE 0 END,
              CASE WHEN NEW.registration_available = 0 THEN 1 ELSE 0 END,
              CASE WHEN NEW.registration_available IS NULL THEN 1 ELSE 0 END)
            ON CONFLICT(tld, coverage_date, source) DO UPDATE SET
              observed_count = observed_count + 1,
              available_count = available_count + CASE WHEN NEW.registration_available = 1 THEN 1 ELSE 0 END,
              unavailable_count = unavailable_count + CASE WHEN NEW.registration_available = 0 THEN 1 ELSE 0 END,
              unknown_count = unknown_count + CASE WHEN NEW.registration_available IS NULL THEN 1 ELSE 0 END;
          END;
          CREATE TRIGGER IF NOT EXISTS trg_dedc_update
          AFTER UPDATE OF registration_available ON drop_events
          WHEN COALESCE(OLD.registration_available, -1) != COALESCE(NEW.registration_available, -1)
          BEGIN
            UPDATE drop_event_daily_counts SET
              available_count = available_count
                - CASE WHEN OLD.registration_available = 1 THEN 1 ELSE 0 END
                + CASE WHEN NEW.registration_available = 1 THEN 1 ELSE 0 END,
              unavailable_count = unavailable_count
                - CASE WHEN OLD.registration_available = 0 THEN 1 ELSE 0 END
                + CASE WHEN NEW.registration_available = 0 THEN 1 ELSE 0 END,
              unknown_count = unknown_count
                - CASE WHEN OLD.registration_available IS NULL THEN 1 ELSE 0 END
                + CASE WHEN NEW.registration_available IS NULL THEN 1 ELSE 0 END
            WHERE tld = NEW.tld
              AND coverage_date = SUBSTR(NEW.source_event_at, 1, 10)
              AND source = NEW.source;
          END;
          CREATE TRIGGER IF NOT EXISTS trg_dedc_delete AFTER DELETE ON drop_events
          BEGIN
            UPDATE drop_event_daily_counts SET
              observed_count = observed_count - 1,
              available_count = available_count - CASE WHEN OLD.registration_available = 1 THEN 1 ELSE 0 END,
              unavailable_count = unavailable_count - CASE WHEN OLD.registration_available = 0 THEN 1 ELSE 0 END,
              unknown_count = unknown_count - CASE WHEN OLD.registration_available IS NULL THEN 1 ELSE 0 END
            WHERE tld = OLD.tld
              AND coverage_date = SUBSTR(OLD.source_event_at, 1, 10)
              AND source = OLD.source;
          END;
        `);
        console.log('[DB] drop_event_daily_counts triggers installed (backfill included when empty)');
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* not in a transaction */ }
      console.warn('[DB] drop_event_daily_counts setup skipped:', err.message);
    } finally {
      db.pragma(`busy_timeout = ${prevBusyTimeout}`);
    }
  }
} catch (err) {
  console.warn('[DB] drop_event_daily_counts readiness check failed:', err.message);
}
});

// ── Full-text substring search index (FTS5 trigram) ─────────────────────────
// Substring search (domain LIKE '%term%') can't use a btree index, so searching
// 1.6M domains was a 10-18s full scan (and the same for COUNT). An FTS5 trigram
// index makes both the page and the count ~15ms. External-content (content='domains',
// content_rowid='id') stores only the trigram index (~110MB), not a copy of the rows.
// Trigram matches substrings of length >= 3; the search route falls back to LIKE for
// 1-2 char terms and the starts/ends modes.
// Importing the shared DB module must not silently turn a bounded background reader
// or enrichment worker into a bulk writer. In production that happened to the
// nameverse worker: DOMAINSCOUT_SKIP_DB_MAINTENANCE=1 was set, but requiring db.js
// still ran the full FTS catch-up, grew a 10GB WAL, and starved the desktop server.
// Disabled workers only discover an existing FTS projection; creation/catch-up is
// reserved for an explicitly maintenance-capable process.
const _domainFtsMaintenanceEnabled =
  process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE !== '1' &&
  !deferHeavyMaintenance &&
  !/^(0|false|no|off)$/i.test(String(process.env.DOMAINSCOUT_FTS_SYNC_ENABLED || ''));
let _domainFtsReady = false;
try {
  if (_domainFtsMaintenanceEnabled) {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS domain_fts
      USING fts5(domain, content='domains', content_rowid='id', tokenize='trigram')`);
    _domainFtsReady = true;
  } else {
    _domainFtsReady = Boolean(db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'domain_fts'
    `).get());
  }
} catch (err) {
  console.warn('[FTS] domain_fts unavailable (FTS5/trigram not compiled in?):', err.message);
}

// Incremental, trigger-free sync: domains.id is AUTOINCREMENT (monotonic), so new
// scraped rows always have a higher id than anything already indexed. We index only
// id > max-indexed — no per-write trigger overhead on bulk scrape inserts. (domain
// strings are immutable after insert and deletes are rare/harmless to leave indexed,
// so we don't need UPDATE/DELETE tracking for a discovery tool.)
function syncDomainFts(batchSize = 5000) {
  if (!_domainFtsReady) return 0;
  try {
    const chunk = Math.max(100, Math.min(50_000, Number(batchSize) || 5000));
    const maxStmt = db.prepare('SELECT COALESCE(MAX(rowid),0) AS m FROM domain_fts_docsize');
    const insertStmt = db.prepare(
      'INSERT INTO domain_fts(rowid, domain) SELECT id, domain FROM domains WHERE id > ? ORDER BY id ASC LIMIT ?'
    );
    let total = 0;
    let maxIndexed = maxStmt.get().m;
    while (true) {
      const info = insertStmt.run(maxIndexed, chunk);
      const changed = Number(info.changes) || 0;
      total += changed;
      if (changed < chunk) break;
      const nextMax = maxStmt.get().m;
      if (nextMax <= maxIndexed) break;
      maxIndexed = nextMax;
    }
    return total;
  } catch (err) {
    console.warn('[FTS] sync failed:', err.message);
    return 0;
  }
}

// First-time build (e.g. fresh Railway volume): if the index is empty but rows exist,
// populate it once. ~30s for 1.6M rows; only happens when domain_fts has no entries.
if (_domainFtsReady && _domainFtsMaintenanceEnabled) {
  try {
    const hasIndexed = Boolean(db.prepare('SELECT 1 FROM domain_fts_docsize LIMIT 1').get());
    if (!hasIndexed) {
      const haveRows = db.prepare('SELECT 1 FROM domains LIMIT 1').get();
      if (haveRows) {
        console.log('[FTS] building domain_fts index (one-time)…');
        db.exec(`INSERT INTO domain_fts(domain_fts) VALUES('rebuild')`);
        console.log('[FTS] domain_fts build complete');
      }
    } else {
      syncDomainFts(); // catch up any rows added while the server was down
    }
  } catch (err) {
    console.warn('[FTS] initial build/sync skipped:', err.message);
  }
}

db.domainFtsReady = _domainFtsReady;
db.syncDomainFts = syncDomainFts;

// Keep the query planner's statistics current. Stale/missing stats caused the
// planner to pick idx_discovered full-scans for selective filters (minAge took
// 16s; after ANALYZE it was 0.11s). PRAGMA optimize is incremental and cheap —
// it only re-analyzes tables whose stats are missing or materially out of date —
// so it is safe to run on every startup. The wal-watchdog re-runs it periodically
// to track the continuously-growing table. Skipped in maintenance helpers.
if (!process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE && !deferHeavyMaintenance) {
  try {
    // Bound each analyzed index to 400 rows (SQLite's documented large-DB cap)
    // so boot PRAGMA optimize finishes in milliseconds instead of reading
    // gigabytes of the 33 GB domains table into OS page cache.
    db.pragma('analysis_limit = 400');
    db.pragma('optimize');
  } catch (err) {
    console.warn('[DB] PRAGMA optimize skipped:', err.message);
  }
}

// True when this process skipped heavy maintenance (it runs in db-maintenance-child.js).
db.maintenanceDeferred = deferHeavyMaintenance;

module.exports = db;
