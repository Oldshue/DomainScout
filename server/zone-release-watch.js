'use strict';

// Zone release watch: the drop source for the Expired view, for every
// extension whose zone DomainScout reads each day.
//
// The daily registration tape lists the names that left each zone
// (<day>/tape/drops.tsv for the registry zone files, <day>/ns-observed/<tld>/
// drops.tsv for the observed zones). Leaving the zone is not release: measured
// on 2026-12-13 for .com, 2% of such names could be registered the same day,
// 12% after 35 days (most were in pending delete) and 67% from day 38 on. A
// name leaves the zone when its registrar deletes it or puts it on hold; the
// registry then keeps it through redemption and pending delete, and only then
// can anyone register it.
//
// So this lane keeps every departed name on a watch list in its own database
// and asks the availability checker about it when release is due, at a pace
// each registry tolerates. Only a name the checker confirms registerable is
// written to the drop ledger and the `just-dropped` stream, dated the day it
// was confirmed. A name that comes back into the zone is taken off the list
// by the same tape (adds.tsv) without a lookup, and a released name that comes
// back is marked taken again.
//
// A day's coverage receipt is the ledger's own count of names confirmed that
// day, so it is whole by construction and a busy extension never blocks the
// view. What has not been checked yet is never hidden or discarded: it stays
// on the list in priority order and is counted per extension in health() and
// pending().

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const Database = require('better-sqlite3');

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const PROVIDER = 'zone-release-watch';
const SOURCE = 'Zone Release Watch';
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Days after a name left the zone at which it is checked. A registry-zone name
// follows the ICANN lifecycle (30 days of redemption, 5 of pending delete), so
// its first required look is when that ends; later looks catch names that sat
// on hold before their registrar deleted them. Registries answer only so many
// questions a day and publish no limit, so the looks are spent where they
// matter: a short clean label is looked at daily around its release, the long
// tail once pending delete has certainly ended. An observed zone belongs to a
// registry whose periods are not published, and its volume is small, so it is
// looked at from the first day.
const LADDERS = Object.freeze({
  tapePrime: Object.freeze([36, 37, 38, 39, 40, 41, 44, 51, 65, 95]),
  tape: Object.freeze([41, 51, 65, 95]),
  observed: Object.freeze([0, 2, 5, 9, 14, 21, 30, 37, 44, 51, 65, 95]),
});
// labelPriority at or under this is a short clean label.
const PRIME_PRIORITY = 39;
const QUEUE_FILE = 'zone_release_watch.2.db';
// A name whose required look was never made this long after it fell due leaves
// the list, counted as lapsed in the day's figures and in health.
const LAPSE_DAYS = 80;

function ladderFor(kind, prio) {
  if (kind === 'observed') return LADDERS.observed;
  return prio <= PRIME_PRIORITY ? LADDERS.tapePrime : LADDERS.tape;
}
// A fresh registry-zone name also gets one optional early look (it may have
// been deleted outright), taken only when its registry has nothing due.
const EARLY_LOOK_DAYS = 3;
// A released name stays on the list this long so the tape can see it return.
const RELEASED_KEEP_DAYS = 35;

const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));
const iso = ms => new Date(ms).toISOString();
const dayOf = ms => iso(ms).slice(0, 10);

function positiveInt(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

let _wordDict = null;
function loadWordDict() {
  if (_wordDict) return _wordDict;
  _wordDict = new Set();
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'assets', 'english-words.txt'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const w = line.trim().toLowerCase();
      if (w.length >= 3 && w.length <= 12 && /^[a-z]+$/.test(w)) _wordDict.add(w);
    }
  } catch { /* fallback to heuristic */ }
  for (const w of ['ai','ml','llm','mcp','api','gpu','db','ops','dev','sec','fin','pay','bot','bots','crm','erp','saas','defi','rwa','ev','cyber','crypto','cloud','vault','trace','ledger','custody','wallet','token','chain','stack','mesh','node','grid','edge','core','pulse','forge','nexus','quantum','tensor','vector','agent','agents','robot','robotics','compute','humanoid','inference','sovereign','intake','beacon','radar','drone','drones']) {
    _wordDict.add(w);
  }
  return _wordDict;
}

function isCleanEnglishCompound(label) {
  if (!/^[a-z]{6,14}$/.test(label)) return false;
  const dict = loadWordDict();
  for (let i = 3; i <= label.length - 3; i += 1) {
    if (dict.has(label.slice(0, i)) && dict.has(label.slice(i))) return true;
  }
  return false;
}

function isConsonantGibberish(label) {
  if (!/^[a-z]{5,8}$/.test(label)) return false;
  if (!/[aeiouy]/.test(label)) return true;
  // Triple identical letter (e.g. ahhhwy) or 4+ consonants in a row (e.g. ahwdfz, ahwfps)
  if (/(.)\1\1/.test(label)) return true;
  if (/[^aeiouy]{4,}/.test(label)) return true;
  return false;
}

/** 0 (checked first) to 99 (checked last), from the label alone. */
function labelPriority(label) {
  const clean = String(label || '').toLowerCase();
  const length = clean.length;
  const alphaOnly = /^[a-z]+$/.test(clean);
  const dict = alphaOnly && length >= 3 && length <= 14 ? loadWordDict() : null;

  let score;
  if (alphaOnly && length <= 4) {
    score = 95;
  } else if (alphaOnly && dict && dict.has(clean) && length <= 12) {
    // Real 1-word English domains always jump to the front of the release queue.
    score = 94;
  } else if (alphaOnly && isCleanEnglishCompound(clean)) {
    // Clean 2-word English compounds (e.g. intakecheck, releasebeacon, switchcontext)
    // must be checked ahead of random 5-6L consonant strings.
    score = length <= 11 ? 90 : 86;
  } else if (alphaOnly && length <= 6) {
    score = isConsonantGibberish(clean) ? 32 : 76;
  } else {
    score = length <= 8 ? 70 : length <= 10 ? 58 : length <= 12 ? 48 : length <= 15 ? 35 : 20;
  }
  if (clean.startsWith('xn--')) score -= 40;
  else {
    if (clean.includes('-')) score -= 30;
    if (/[0-9]/.test(clean)) score -= 25;
  }
  return 99 - Math.max(0, score);
}

/** The next time a still-registered name is looked at, or null when the ladder has ended. */
function nextLook(ladder, leftDay, nowMs) {
  const left = Date.parse(`${leftDay}T00:00:00.000Z`);
  for (const days of ladder) {
    const at = left + days * DAY_MS;
    // A late first look must not be followed by an immediate second one.
    if (at > nowMs + 12 * HOUR_MS) return at;
  }
  return null;
}

function ensureSchema(queue) {
  queue.pragma('journal_mode = WAL');
  queue.pragma('synchronous = NORMAL');
  queue.pragma('busy_timeout = 5000');
  queue.pragma('cache_size = -131072');
  // Fewer, larger checkpoints: on the production volume a checkpoint after
  // every few batches made one tape day take two minutes to read.
  queue.pragma('wal_autocheckpoint = 16000');
  queue.exec(`
    -- Kept in the order names left their zones, so a tape day is appended in
    -- one place. (Keyed by name alone, every new name landed on a different
    -- page of a list of millions: on the production volume one tape day took
    -- seven minutes to write.)
    CREATE TABLE IF NOT EXISTS watch (
      left_day TEXT NOT NULL,
      domain TEXT NOT NULL,
      tld TEXT NOT NULL,
      registry TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      prio INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      checks INTEGER NOT NULL DEFAULT 0,
      unknowns INTEGER NOT NULL DEFAULT 0,
      seen_registered INTEGER NOT NULL DEFAULT 0,
      released_day TEXT,
      checked_at INTEGER,
      PRIMARY KEY (left_day, domain)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS watch_pick ON watch(registry, state, prio, due_at);
    CREATE INDEX IF NOT EXISTS watch_due ON watch(state, due_at);
    -- Names shown as released are found by name when they come back to a zone.
    CREATE INDEX IF NOT EXISTS watch_shown ON watch(domain) WHERE state = 'released';
    CREATE TABLE IF NOT EXISTS watch_counts (
      tld TEXT NOT NULL, registry TEXT NOT NULL, state TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tld, registry, state)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS watch_count_insert AFTER INSERT ON watch BEGIN
      INSERT INTO watch_counts (tld, registry, state, n) VALUES (NEW.tld, NEW.registry, NEW.state, 1)
      ON CONFLICT(tld, registry, state) DO UPDATE SET n = n + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS watch_count_delete AFTER DELETE ON watch BEGIN
      UPDATE watch_counts SET n = n - 1 WHERE tld = OLD.tld AND registry = OLD.registry AND state = OLD.state;
    END;
    CREATE TRIGGER IF NOT EXISTS watch_count_state AFTER UPDATE OF state, registry ON watch
    WHEN OLD.state <> NEW.state OR OLD.registry <> NEW.registry BEGIN
      UPDATE watch_counts SET n = n - 1 WHERE tld = OLD.tld AND registry = OLD.registry AND state = OLD.state;
      INSERT INTO watch_counts (tld, registry, state, n) VALUES (NEW.tld, NEW.registry, NEW.state, 1)
      ON CONFLICT(tld, registry, state) DO UPDATE SET n = n + 1;
    END;
    CREATE TABLE IF NOT EXISTS zones (
      tld TEXT PRIMARY KEY, kind TEXT NOT NULL, started_on TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS files (
      kind TEXT NOT NULL, tld TEXT NOT NULL, day TEXT NOT NULL, file TEXT NOT NULL,
      rows INTEGER NOT NULL, read_at TEXT NOT NULL,
      PRIMARY KEY (kind, tld, day, file)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS stats (
      day TEXT NOT NULL, tld TEXT NOT NULL,
      departed INTEGER NOT NULL DEFAULT 0, returned INTEGER NOT NULL DEFAULT 0,
      checked INTEGER NOT NULL DEFAULT 0, released INTEGER NOT NULL DEFAULT 0,
      registered INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
      ended INTEGER NOT NULL DEFAULT 0, retaken INTEGER NOT NULL DEFAULT 0, lapsed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, tld)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  `);
}

function createZoneReleaseWatch({
  db,
  dataDir,
  universeDir,
  dropUniverse,
  check,
  registryKeyForTld = null,
  prepareRegistries = async () => {},
  computeQuality = null,
  excludeTlds = [],
  env = process.env,
  now = () => Date.now(),
  log = console,
  queueDb = null,
} = {}) {
  if (!db) throw new Error('zone release watch needs the main database');
  if (!dropUniverse) throw new Error('zone release watch needs the drop ledger');
  if (typeof check !== 'function') throw new Error('zone release watch needs the availability checker');
  const queue = queueDb || new Database(path.join(dataDir, QUEUE_FILE));
  if (!queueDb) {
    // The first list was kept in name order (see the schema); it is rebuilt from the tape.
    for (const old of ['zone_release_watch.db', 'zone_release_watch.db-wal', 'zone_release_watch.db-shm']) {
      try { fs.rmSync(path.join(dataDir, old), { force: true }); } catch (_) { /* left in place */ }
    }
  }
  ensureSchema(queue);

  const excluded = new Set(excludeTlds.map(tld => String(tld).replace(/^\./, '').toLowerCase()));
  const backfillDays = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_BACKFILL_DAYS, 70, 1, 365);
  // Each registry starts at one question every two seconds and is asked a
  // little faster after every run of clean answers, down to the floor; a
  // refusal doubles the gap and pauses the registry for as long as it says.
  const minGapMs = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_MIN_GAP_MS, 300, 20, 60000);
  const startGapMs = Math.max(minGapMs, positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_START_GAP_MS, 2000, 20, 60000));
  const maxGapMs = 60000;
  const perRegistryInFlight = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_REGISTRY_CONCURRENCY, 4, 1, 50);
  // Each registry has its own pace; this only bounds open lookups across all of
  // them. At 24 the hundred-odd small registries starved the large ones.
  const maxInFlight = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_CONCURRENCY, 120, 1, 1000);
  const checkTimeoutMs = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_CHECK_TIMEOUT_MS, 20000, 1000, 120000);
  // The lane has its own thread, so a batch is sized for the disk, not for the server's requests.
  const batchRows = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_BATCH_ROWS, 400, 10, 20000);
  const ingestPauseMs = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_INGEST_PAUSE_MS, 5, 0, 1000);
  const bootedAt = now();
  // Checks wait behind whatever the lane does between two awaits. A step that
  // holds its thread too long is named in the log and in health.
  const slowStepMs = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_SLOW_STEP_MS, 1000, 10, 60000);
  // The main database has many writers and one write lock. Production: this
  // lane wrote confirmed names as fast as registries confirmed them, each name
  // costing tens of milliseconds in a 21 GB database, and the other writers
  // (and the web server behind them) were locked out for half a minute at a
  // time. The lane now takes the lock for a few names at a time and then stays
  // away for nine times as long as it held it: at most a tenth of the lock.
  const mainWriteShare = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_SHARE, 10, 1, 100);
  const mainWriteRows = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_ROWS, 10, 1, 500);
  const mainWriteMinGapMs = mainWriteShare >= 100 ? 0 : positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_MIN_GAP_MS, 1000, 0, 600000);
  // Confirmed names not yet written: past this many, registries are not asked for more.
  // Confirmed names one registry may have waiting for the main database before
  // that registry is asked nothing more. Per registry: a registry whose names are
  // mostly still registered (.com's best labels) is not held up by the others.
  const outboxLimit = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_OUTBOX_LIMIT, 40, 1, 100000);
  const heldLimitMs = positiveInt(env.DOMAINSCOUT_ZONE_RELEASE_HELD_LIMIT_MS, 1500, 50, 60000);
  const slowSteps = { count: 0, worstMs: 0, worstStep: null, lastAt: null };
  function timed(step, fn) {
    const started = Date.now();
    try { return fn(); }
    finally {
      const took = Date.now() - started;
      if (took >= slowStepMs) {
        slowSteps.count += 1;
        slowSteps.lastAt = iso(Date.now());
        if (took > slowSteps.worstMs) { slowSteps.worstMs = took; slowSteps.worstStep = step; }
        log.warn?.(`[ZoneReleaseWatch] ${step} held the lane for ${took} ms`);
      }
    }
  }

  // ── watch list statements ────────────────────────────────────────────────
  const getShown = queue.prepare("SELECT * FROM watch WHERE state = 'released' AND domain = ?");
  const insertRow = queue.prepare(`
    INSERT INTO watch (left_day, domain, tld, registry, kind, state, prio, due_at)
    VALUES (@left_day, @domain, @tld, @registry, @kind, @state, @prio, @due_at)
    ON CONFLICT(left_day, domain) DO NOTHING
  `);
  const deleteRow = queue.prepare('DELETE FROM watch WHERE left_day = ? AND domain = ?');
  const setWaiting = queue.prepare(`
    UPDATE watch SET state = 'waiting', due_at = @due_at, checks = checks + 1, seen_registered = 1, checked_at = @now WHERE left_day = @left_day AND domain = @domain
  `);
  const setUnknown = queue.prepare(`
    UPDATE watch SET state = @state, due_at = @due_at, unknowns = unknowns + 1, checked_at = @now WHERE left_day = @left_day AND domain = @domain
  `);
  const setReleased = queue.prepare(`
    UPDATE watch SET state = 'released', released_day = @day, due_at = @forget_at, checks = checks + 1, checked_at = @now WHERE left_day = @left_day AND domain = @domain
  `);
  const pickDue = queue.prepare(`
    SELECT * FROM watch WHERE registry = ? AND state = 'due' ORDER BY prio, due_at LIMIT ?
  `);
  const pickEarly = queue.prepare(`
    SELECT * FROM watch WHERE registry = ? AND state = 'early' ORDER BY prio, due_at LIMIT ?
  `);
  const promote = queue.prepare(`
    UPDATE watch SET state = 'due' WHERE (left_day, domain) IN (
      SELECT left_day, domain FROM watch WHERE state = ? AND due_at <= ? LIMIT 1000
    )
  `);
  const forgetReleased = queue.prepare(`
    DELETE FROM watch WHERE (left_day, domain) IN (
      SELECT left_day, domain FROM watch WHERE state = 'released' AND due_at <= ? LIMIT 1000
    )
  `);
  const lapsedRows = queue.prepare("SELECT left_day, domain, tld FROM watch WHERE state = 'due' AND due_at <= ? LIMIT 1000");
  const registriesWithWork = queue.prepare(`
    SELECT DISTINCT registry FROM watch_counts WHERE state IN ('due', 'early') AND n > 0
  `);
  const fileDone = queue.prepare('SELECT 1 FROM files WHERE kind = ? AND tld = ? AND day = ? AND file = ?').pluck();
  const markFile = queue.prepare('INSERT OR REPLACE INTO files (kind, tld, day, file, rows, read_at) VALUES (?, ?, ?, ?, ?, ?)');
  const zoneRows = queue.prepare('SELECT tld, kind, started_on FROM zones ORDER BY tld');
  const addZone = queue.prepare('INSERT OR IGNORE INTO zones (tld, kind, started_on) VALUES (?, ?, ?)');
  const bumpStat = Object.fromEntries(['departed', 'returned', 'checked', 'released', 'registered', 'unknown', 'ended', 'retaken', 'lapsed'].map(column => [column, queue.prepare(`
    INSERT INTO stats (day, tld, ${column}) VALUES (?, ?, ?)
    ON CONFLICT(day, tld) DO UPDATE SET ${column} = ${column} + excluded.${column}
  `)]));
  const getMeta = queue.prepare('SELECT value FROM meta WHERE key = ?').pluck();
  const setMeta = queue.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

  // ── main database statements ─────────────────────────────────────────────
  // `lifecycle_stage` says how a row's release was seen; the registry drop watch
  // adds the same column, whichever lane is created first.
  if (!db.prepare('PRAGMA table_info(domains)').all().some(column => column.name === 'lifecycle_stage')) {
    db.exec('ALTER TABLE domains ADD COLUMN lifecycle_stage TEXT');
  }
  const domainColumns = new Set(db.prepare('PRAGMA table_info(domains)').all().map(column => column.name));
  const optional = (column, value) => (domainColumns.has(column) ? { column, value } : null);
  const extra = [
    optional('lifecycle_stage', '@stage'),
    optional('availability_source', '@availability_source'),
    optional('first_available_at', '@checked_at'),
    optional('dns_available', '@dns_available'),
    optional('quality_score', '@quality_score'),
    optional('quality_reasons', '@quality_reasons'),
  ].filter(Boolean);
  const projectReleased = db.prepare(`
    INSERT INTO domains (
      domain, base_name, tld, stream, source, status, registration_available, availability_checked_at,
      ${extra.map(item => `${item.column}, `).join('')}length, has_numbers, has_hyphens, drop_date, discovered_at
    ) VALUES (
      @domain, @base_name, @tld, 'just-dropped', '${SOURCE}', 'active', 1, @checked_at,
      ${extra.map(item => `${item.value}, `).join('')}@length, @has_numbers, @has_hyphens, @drop_date, @checked_at
    )
    ON CONFLICT(domain, stream) DO UPDATE SET
      status = 'active', registration_available = 1, availability_checked_at = excluded.availability_checked_at,
      ${extra.filter(item => item.column !== 'first_available_at').map(item => `${item.column} = excluded.${item.column},`).join('\n      ')}
      ${domainColumns.has('first_available_at') ? "first_available_at = CASE WHEN excluded.drop_date > COALESCE(domains.drop_date, '') THEN excluded.first_available_at ELSE COALESCE(domains.first_available_at, excluded.first_available_at) END," : ''}
      ${domainColumns.has('availability_error') ? 'availability_error = NULL,' : ''}
      drop_date = MAX(COALESCE(domains.drop_date, ''), excluded.drop_date)
  `);
  const markTaken = db.prepare(`
    UPDATE domains SET registration_available = 0, availability_checked_at = @checked_at
      ${domainColumns.has('availability_source') ? ", availability_source = 'zone'" : ''}
    WHERE domain = @domain AND stream = 'just-dropped'
  `);

  // ── state ────────────────────────────────────────────────────────────────
  const registries = new Map(); // key → pacing state
  const answered = new Map();   // key → answers and non-answers this process
  const busy = new Set();       // domains with a check in flight or a result not yet written
  const outbox = [];            // confirmed names waiting to be written to the main database
  const state = {
    lastTickAt: null, lastIngestAt: null, lastIngestError: null, ingesting: null, lastDayReadAt: null, publishFailingSince: null,
    lastDecisiveAt: null, lastFlushAt: null, lastFlushError: null, flushFailingSince: null,
    lastPublishAt: 0, lastPublishError: null, inFlight: 0, running: false, unheard: 0,
    checkedThisProcess: 0, releasedThisProcess: 0, registryList: null,
  };

  const registryByTld = new Map();
  function registryFor(tld) {
    if (registryByTld.has(tld)) return registryByTld.get(tld);
    let key = null;
    try { key = registryKeyForTld ? registryKeyForTld(`.${tld}`) : null; } catch (_) { key = null; }
    key = key ? String(key) : `.${tld}`;
    registryByTld.set(tld, key);
    return key;
  }

  // Names are paced by the server that answers for their extension. That can
  // change (the registry list loads after the first names were filed, or a
  // registry moves), so each pass files every extension under its current server.
  function rekeyRegistries() {
    registryByTld.clear();
    const moved = queue.prepare('SELECT DISTINCT tld, registry FROM watch_counts WHERE n > 0').all()
      .filter(row => registryFor(row.tld) !== row.registry);
    if (!moved.length) return 0;
    queue.exec('CREATE TEMP TABLE IF NOT EXISTS rekey (tld TEXT PRIMARY KEY, registry TEXT NOT NULL) WITHOUT ROWID; DELETE FROM rekey;');
    const add = queue.prepare('INSERT OR REPLACE INTO rekey (tld, registry) VALUES (?, ?)');
    const apply = queue.prepare(`
      UPDATE watch SET registry = (SELECT rekey.registry FROM rekey WHERE rekey.tld = watch.tld)
      WHERE registry = ? AND tld IN (SELECT tld FROM rekey)
    `);
    let changed = 0;
    for (const from of new Set(moved.map(row => row.registry))) {
      queue.transaction(() => {
        queue.exec('DELETE FROM rekey');
        for (const row of moved) if (row.registry === from) add.run(row.tld, registryFor(row.tld));
        changed += apply.run(from).changes;
      })();
    }
    queue.exec('DELETE FROM watch_counts WHERE n <= 0');
    return changed;
  }

  function pacing(key) {
    if (!registries.has(key)) {
      answered.set(key, { answered: 0, unanswered: 0 });
      // A pause a registry asked for outlives a restart: asking again early can extend it.
      const paused = Number(getMeta.get(`pause:${key}`) || 0);
      // The pace a registry has shown it accepts is kept too: every restart
      // used to begin again at one question every two seconds.
      const learned = Number(getMeta.get(`gap:${key}`) || 0);
      registries.set(key, {
        gapMs: learned >= minGapMs && learned <= maxGapMs ? learned : startGapMs, cooldownUntil: paused > now() ? paused : 0, inFlight: 0, streak: 0, limited: 0, unanswered: 0,
        lastOkAt: null, lastError: paused > now() ? 'paused by the registry before this process started' : null, lastErrorAt: null,
      });
    }
    return registries.get(key);
  }

  function shape(domain, tld) {
    const base = domain.slice(0, -(tld.length + 1));
    return { domain, base_name: base, tld: `.${tld}`, length: base.length, has_numbers: /[0-9]/.test(base) ? 1 : 0, has_hyphens: base.includes('-') ? 1 : 0 };
  }

  // ── tape ─────────────────────────────────────────────────────────────────
  function listDays() {
    let entries = [];
    try { entries = fs.readdirSync(universeDir); } catch (_) { return []; }
    return entries.filter(name => DAY.test(name)).sort();
  }

  function tapeReady(day) {
    return fs.existsSync(path.join(universeDir, day, 'tape', 'zones.json'))
      && fs.existsSync(path.join(universeDir, day, 'ns', 'summary.json'));
  }

  function observedZonesOf(day) {
    try {
      return fs.readdirSync(path.join(universeDir, day, 'ns-observed'))
        .filter(tld => LABEL.test(tld) && !excluded.has(tld)
          && fs.existsSync(path.join(universeDir, day, 'ns-observed', tld, 'summary.json')));
    } catch (_) { return []; }
  }

  /** Read one tape file: `label<TAB>tld…` or, for one zone's own file, `label` / `label.tld`. */
  async function readNames(file, fixedTld, onBatch) {
    if (!fs.existsSync(file)) return 0;
    let rows = 0;
    let batches = 0;
    let batch = [];
    const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      const parts = line.split('\t');
      const first = parts[0].trim().toLowerCase();
      if (!first) continue;
      const tld = fixedTld || String(parts[1] || '').trim().toLowerCase();
      if (!tld || excluded.has(tld)) continue;
      const label = first.endsWith(`.${tld}`) ? first.slice(0, -(tld.length + 1)) : first;
      if (!LABEL.test(label)) continue;
      batch.push({ label, tld });
      rows += 1;
      if (batch.length >= batchRows) {
        const started = Date.now();
        onBatch(batch);
        batch = [];
        batches += 1;
        // Writing a batch holds this thread, and lookups in flight cannot be
        // heard while it is held. After each batch the thread is left free for
        // at least as long as the batch took, so reading a long backfill never
        // takes more than half of the lane's time.
        await new Promise(resolve => setTimeout(resolve, Math.max(ingestPauseMs, Date.now() - started)));
      }
    }
    if (batch.length) onBatch(batch);
    return rows;
  }

  // A name shown as released that is back in a zone has been registered: it
  // is marked taken at once. (A name not yet looked at that is back in its
  // zone is answered "registered" by its registry at its look: finding it
  // here by name would mean keeping the whole list in name order.)
  function applyAdds(day, items) {
    const retaken = [];
    const returned = new Map();
    queue.transaction(() => {
      for (const { label, tld } of items) {
        const domain = `${label}.${tld}`;
        for (const row of getShown.all(domain)) {
          if ((row.released_day || row.left_day) >= day) continue;
          deleteRow.run(row.left_day, domain);
          returned.set(tld, (returned.get(tld) || 0) + 1);
          retaken.push({ domain, tld, releasedDay: row.released_day });
        }
      }
      for (const [tld, count] of returned) bumpStat.returned.run(day, tld, count);
    })();
    if (!retaken.length) return;
    const checkedAt = iso(now());
    try {
      mainWrite(() => {
        const days = new Set();
        for (const item of retaken) {
          markTaken.run({ domain: item.domain, checked_at: checkedAt });
          dropUniverse.recordDropAvailability({
            domain: item.domain, registrationAvailable: false, availabilitySource: 'zone', availabilityCheckedAt: checkedAt,
          });
          days.add(`${item.tld}|${item.releasedDay}`);
        }
        publishReceipts(days);
      });
      queue.transaction(() => { for (const item of retaken) bumpStat.retaken.run(day, item.tld, 1); })();
    } catch (error) {
      // The availability checker's own recheck still flips these later.
      state.lastFlushError = `returned names could not be marked taken: ${error.message}`;
      log.error?.(`[ZoneReleaseWatch] ${state.lastFlushError}`);
    }
  }

  function applyDrops(day, kind, items) {
    const nowMs = now();
    const left = Date.parse(`${day}T00:00:00.000Z`);
    const fresh = kind === 'tape' && nowMs - left <= EARLY_LOOK_DAYS * DAY_MS;
    const departed = new Map();
    queue.transaction(() => {
      for (const { label, tld } of items) {
        const prio = labelPriority(label);
        const firstAt = left + ladderFor(kind, prio)[0] * DAY_MS;
        const result = insertRow.run({
          domain: `${label}.${tld}`, tld, registry: registryFor(tld), kind, left_day: day,
          state: firstAt <= nowMs ? 'due' : fresh ? 'early' : 'waiting',
          prio, due_at: Math.floor(firstAt / 1000),
        });
        if (result.changes) departed.set(tld, (departed.get(tld) || 0) + 1);
      }
      for (const [tld, count] of departed) bumpStat.departed.run(day, tld, count);
    })();
  }

  function registerZones(tlds, kind, today) {
    queue.transaction(() => { for (const tld of tlds) if (!excluded.has(tld) && LABEL.test(tld)) addZone.run(tld, kind, today); })();
  }

  async function ingestDay(day, { tape = true, observed = true } = {}) {
    const today = dayOf(now());
    let rows = 0;
    if (tape && tapeReady(day) && !fileDone.get('tape', '*', day, 'done')) {
      state.ingesting = `${day} registry zones`;
      const zones = JSON.parse(fs.readFileSync(path.join(universeDir, day, 'tape', 'zones.json'), 'utf8'));
      registerZones(Object.keys(zones), 'tape', today);
      const added = await readNames(path.join(universeDir, day, 'tape', 'adds.tsv'), null, items => timed('returned names batch', () => applyAdds(day, items)));
      const dropped = await readNames(path.join(universeDir, day, 'tape', 'drops.tsv'), null, items => timed('departed names batch', () => applyDrops(day, 'tape', items)));
      markFile.run('tape', '*', day, 'done', added + dropped, iso(now()));
      state.lastDayReadAt = now();
      rows += added + dropped;
    }
    for (const tld of observed ? observedZonesOf(day) : []) {
      if (fileDone.get('observed', tld, day, 'done')) continue;
      state.ingesting = `${day} .${tld}`;
      registerZones([tld], 'observed', today);
      const dir = path.join(universeDir, day, 'ns-observed', tld);
      const added = await readNames(path.join(dir, 'adds.tsv'), tld, items => applyAdds(day, items));
      const dropped = await readNames(path.join(dir, 'drops.tsv'), tld, items => applyDrops(day, 'observed', items));
      markFile.run('observed', tld, day, 'done', added + dropped, iso(now()));
      rows += added + dropped;
    }
    return rows;
  }

  /** Read every published tape day not read yet, oldest first, from the backfill floor on. */
  async function ingest({ budgetMs = 45000 } = {}) {
    const started = Date.now();
    const floor = dayOf(now() - backfillDays * DAY_MS);
    let days = 0;
    try {
      const all = listDays().filter(day => day >= floor);
      // The observed zones' own files are small and independent of the registry
      // tape: they are read first so a long tape backfill does not hold them back.
      for (const day of all) await ingestDay(day, { tape: false });
      for (const day of all) {
        const rows = await ingestDay(day, { observed: false });
        if (rows) days += 1;
        if (tapeReady(day) && day > (getMeta.get('last_tape_day') || '')) setMeta.run('last_tape_day', day);
        if (Date.now() - started > budgetMs) break;
      }
      state.lastIngestAt = iso(now());
      state.lastIngestError = null;
    } catch (error) {
      state.lastIngestError = error.message;
      log.error?.(`[ZoneReleaseWatch] tape could not be read (${state.ingesting}): ${error.message}`);
    } finally {
      state.ingesting = null;
    }
    return days;
  }

  // A list that starts empty (first start, or rebuilt) learns the names this
  // lane already shows from the ledger, so one that comes back to its zone is
  // still marked taken.
  function seedShown() {
    if (getMeta.get('shown_seeded')) return 0;
    const rows = db.prepare(`
      SELECT domain, tld, SUBSTR(source_event_at, 1, 10) AS day FROM drop_events
      WHERE source = ? AND registration_available = 1 AND released_at IS NOT NULL
    `).all(SOURCE);
    const add = queue.prepare(`
      INSERT INTO watch (left_day, domain, tld, registry, kind, state, prio, due_at, released_day, checks)
      VALUES (@day, @domain, @tld, @registry, 'tape', 'released', @prio, @due_at, @day, 1)
      ON CONFLICT(left_day, domain) DO NOTHING
    `);
    queue.transaction(() => {
      for (const row of rows) {
        const tld = String(row.tld || '').replace(/^\./, '');
        if (!DAY.test(row.day) || !tld || excluded.has(tld)) continue;
        add.run({
          day: row.day, domain: row.domain, tld, registry: registryFor(tld),
          prio: labelPriority(row.domain.slice(0, -(tld.length + 1))),
          due_at: Math.floor((Date.parse(`${row.day}T00:00:00.000Z`) + RELEASED_KEEP_DAYS * DAY_MS) / 1000),
        });
      }
      setMeta.run('shown_seeded', iso(now()));
    })();
    return rows.length;
  }

  // ── checks ───────────────────────────────────────────────────────────────
  // Short steps, at most once a second within a pass: this runs between
  // lookups and must not hold the thread.
  let promotedAt = 0;
  function promoteDue({ force = false } = {}) {
    if (!force && Date.now() - promotedAt < 1000) return;
    promotedAt = Date.now();
    const nowSec = Math.floor(now() / 1000);
    for (const from of ['waiting', 'early']) {
      for (let round = 0; round < 2; round += 1) if (promote.run(from, nowSec).changes < 1000) break;
    }
    for (let round = 0; round < 2; round += 1) if (forgetReleased.run(nowSec).changes < 1000) break;
    // A required look that was never made in LAPSE_DAYS: the name leaves the list, counted.
    const lapseBefore = nowSec - LAPSE_DAYS * 86400;
    for (let round = 0; round < 1; round += 1) {
      const rows = lapsedRows.all(lapseBefore);
      if (!rows.length) break;
      const today = dayOf(now());
      const byTld = new Map();
      queue.transaction(() => {
        for (const row of rows) { deleteRow.run(row.left_day, row.domain); byTld.set(row.tld, (byTld.get(row.tld) || 0) + 1); }
        for (const [tld, count] of byTld) bumpStat.lapsed.run(today, tld, count);
      })();
      if (rows.length < 1000) break;
    }
  }

  // How long this thread was held (unable to hear an answer) since the pass
  // began. A lookup that got no answer while the thread was held says nothing
  // about its registry: the answer may have been waiting to be read.
  const held = { totalMs: 0, beatAt: 0, timer: null };
  function heldMs() { return held.totalMs + (held.beatAt ? Math.max(0, Date.now() - held.beatAt - 100) : 0); }
  function watchHeld(on) {
    if (held.timer) { clearInterval(held.timer); held.timer = null; held.beatAt = 0; }
    if (!on) return;
    held.beatAt = Date.now();
    held.timer = setInterval(() => {
      const at = Date.now();
      held.totalMs += Math.max(0, at - held.beatAt - 100);
      held.beatAt = at;
    }, 100);
    held.timer.unref?.();
  }

  function checkWithTimeout(domain) {
    let timer = null;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('availability timeout')), checkTimeoutMs); });
    return Promise.race([Promise.resolve().then(() => check(domain)), timeout]).finally(() => clearTimeout(timer));
  }

  function settle(row, result, pace) {
    const nowMs = now();
    const today = dayOf(nowMs);
    const available = result?.registration_available;
    state.checkedThisProcess += 1;
    const tally = answered.get(row.registry);
    if (tally) tally[available == null ? 'unanswered' : 'answered'] += 1;
    if (available === 1 || available === true) {
      state.lastDecisiveAt = nowMs;
      pace.lastOkAt = nowMs;
      pace.streak += 1;
      pace.unanswered = 0;
      // The row stays busy until the main database has the name.
      outbox.push({ row, result, at: nowMs, day: today });
      return 'released';
    }
    busy.delete(row.domain);
    if (available === 0 || available === false) {
      state.lastDecisiveAt = nowMs;
      pace.lastOkAt = nowMs;
      pace.streak += 1;
      pace.unanswered = 0;
      const next = nextLook(ladderFor(row.kind, row.prio), row.left_day, nowMs);
      queue.transaction(() => {
        bumpStat.checked.run(today, row.tld, 1);
        bumpStat.registered.run(today, row.tld, 1);
        if (next == null) {
          // Still registered at the end of the ladder: the watch ends, counted.
          deleteRow.run(row.left_day, row.domain);
          bumpStat.ended.run(today, row.tld, 1);
        } else {
          setWaiting.run({ left_day: row.left_day, domain: row.domain, due_at: Math.floor(next / 1000), now: nowMs });
        }
      })();
      return 'registered';
    }
    // No answer. The name keeps its place and is asked about again later.
    const error = String(result?.availability_error || 'inconclusive');
    const limited = /rate limit|429|too many/i.test(error);
    pace.streak = 0;
    pace.unanswered += 1;
    pace.lastError = error;
    pace.lastErrorAt = nowMs;
    // Any unanswered check slows the registry's pace; a refusal, or ten
    // unanswered in a row, pauses it.
    pace.gapMs = Math.min(maxGapMs, Math.round(pace.gapMs * (limited ? 2 : 1.3)));
    try { setMeta.run(`gap:${row.registry}`, String(pace.gapMs)); } catch (_) { /* kept in memory */ }
    if (limited || pace.unanswered >= 10) {
      pace.limited += 1;
      pace.unanswered = 0;
      const wait = Number(result?.availability_retry_after_ms) || Math.min(30 * 60000, 60000 * 2 ** Math.min(5, pace.limited - 1));
      pace.cooldownUntil = Math.max(pace.cooldownUntil, nowMs + wait);
      try { setMeta.run(`pause:${row.registry}`, String(pace.cooldownUntil)); } catch (_) { /* kept in memory */ }
    }
    const unknowns = Number(row.unknowns || 0) + 1;
    const retryAt = nowMs + (limited ? 10 * 60000 : Math.min(12 * HOUR_MS, 30 * 60000 * unknowns));
    queue.transaction(() => {
      bumpStat.unknown.run(today, row.tld, 1);
      setUnknown.run({
        left_day: row.left_day, domain: row.domain, now: nowMs,
        // An early look that got no answer is not repeated: the name waits for
        // its required look.
        state: 'waiting',
        due_at: row.state === 'early' ? row.due_at : Math.floor(retryAt / 1000),
      });
    })();
    return 'unknown';
  }

  // Write confirmed names to the main database in one short transaction. When
  // that database is busy the names stay in the outbox and are written next time.
  const mainWrites = { nextAt: 0, failures: 0, heldMs: 0, names: 0, lastMs: null, lastNames: 0, waitingSince: null };
  function mainWriteDone(startedAt, names, ok) {
    const took = Date.now() - startedAt;
    mainWrites.lastMs = took;
    mainWrites.lastNames = names;
    if (ok) { mainWrites.heldMs += took; mainWrites.names += names; mainWrites.failures = 0; }
    else mainWrites.failures += 1;
    const away = ok
      ? Math.max(mainWriteMinGapMs, Math.round(took * (100 / mainWriteShare - 1)))
      : (mainWriteShare >= 100 ? 0 : Math.min(5 * 60000, 15000 * 2 ** Math.min(5, mainWrites.failures - 1)));
    mainWrites.nextAt = Date.now() + away;
  }

  const served = new Map();   // registry -> turn of its last written name
  let servedSeq = 0;
  function waitingFor(registry) { let n = 0; for (const item of outbox) if (item.row.registry === registry) n += 1; return n; }

  function flush() {
    if (!outbox.length) return 0;
    if (Date.now() < mainWrites.nextAt) return 0;
    // Most of each write goes to the best names waiting, whichever registry
    // confirmed them (the order names are checked in: best labels first), so
    // an extension's share of the view follows the names it has, not the
    // number of registries. The rest goes to the registries that have waited
    // longest since their last written name, one each, so none stands still.
    const taken = [];
    const chosen = new Set();
    const room = Math.min(mainWriteRows, outbox.length);
    const byTurn = room >= 4 ? Math.max(1, Math.floor(room * 0.3)) : (room >= 2 ? 1 : 0);
    const best = outbox.map((item, i) => i).sort((x, y) => (outbox[x].row.prio - outbox[y].row.prio) || (outbox[x].at - outbox[y].at) || (x - y));
    for (const i of best) { if (taken.length >= room - byTurn) break; taken.push(i); chosen.add(i); }
    const firstOf = new Map();
    outbox.forEach((item, i) => { if (!chosen.has(i) && !firstOf.has(item.row.registry)) firstOf.set(item.row.registry, i); });
    for (const registry of [...firstOf.keys()].sort((x, y) => (served.get(x) || 0) - (served.get(y) || 0))) {
      if (taken.length >= room) break;
      taken.push(firstOf.get(registry)); chosen.add(firstOf.get(registry));
    }
    for (const i of best) { if (taken.length >= room) break; if (!chosen.has(i)) { taken.push(i); chosen.add(i); } }
    const items = taken.map(i => outbox[i]);
    for (const i of [...taken].sort((x, y) => y - x)) outbox.splice(i, 1);
    for (const item of items) served.set(item.row.registry, servedSeq += 1);
    const startedAt = Date.now();
    try {
      mainWrite(() => {
        const days = new Set();
        for (const { row, result, at, day } of items) {
          const base = shape(row.domain, row.tld);
          const sawRegistered = Boolean(row.seen_registered);
          const lookedSoon = at - Date.parse(`${row.left_day}T00:00:00.000Z`) <= EARLY_LOOK_DAYS * DAY_MS;
          const stage = sawRegistered || lookedSoon ? 'released' : 'released-earlier';
          const quality = computeQuality
            ? computeQuality({ ...base, dns_available: result.dns_available ?? null, registration_available: 1, availability_source: result.availability_source || null })
            : { quality_score: 0, quality_reasons: null };
          projectReleased.run({
            ...base, stage, checked_at: iso(at), drop_date: day,
            availability_source: result.availability_source || 'rdap+dns',
            dns_available: result.dns_available ?? null,
            quality_score: quality.quality_score || 0, quality_reasons: quality.quality_reasons || null,
          });
          dropUniverse.recordDropEvent({
            domain: row.domain, tld: `.${row.tld}`, source: SOURCE, sourceKind: 'zone-departure-watch',
            sourceEventAt: `${day}T00:00:00.000Z`, releasedAt: iso(at),
            registrationAvailable: true, availabilitySource: result.availability_source || 'rdap+dns', availabilityCheckedAt: iso(at),
            priorRegisteredEvidence: sawRegistered
              ? `${SOURCE}: delegated in the .${row.tld} zone until ${row.left_day}; registry still held it on ${dayOf(row.checked_at || at)}; registerable on ${day}`
              : `${SOURCE}: delegated in the .${row.tld} zone until ${row.left_day}; registerable on ${day}`,
          });
          days.add(`${row.tld}|${day}`);
        }
        publishReceipts(days);
      });
    } catch (error) {
      mainWriteDone(startedAt, items.length, false);
      outbox.unshift(...items);
      state.lastFlushError = error.message;
      state.flushFailingSince ||= now();
      log.error?.(`[ZoneReleaseWatch] ${items.length} confirmed names could not be written yet: ${error.message}`);
      return 0;
    }
    queue.transaction(() => {
      for (const { row, at, day } of items) {
        setReleased.run({ left_day: row.left_day, domain: row.domain, day, now: at, forget_at: Math.floor((at + RELEASED_KEEP_DAYS * DAY_MS) / 1000) });
        bumpStat.checked.run(day, row.tld, 1);
        bumpStat.released.run(day, row.tld, 1);
      }
    })();
    mainWriteDone(startedAt, items.length, true);
    for (const { row } of items) busy.delete(row.domain);
    state.releasedThisProcess += items.length;
    state.lastFlushAt = iso(now());
    state.lastFlushError = null;
    state.flushFailingSince = null;
    return items.length;
  }

  async function runRegistry(key, deadline, sleep) {
    const pace = pacing(key);
    const pending = new Set();
    let checked = 0;
    while (Date.now() < deadline) {
      if (pace.cooldownUntil > now()) break;
      if (outbox.length) timed('write confirmed names', flush);
      // Enough confirmed names are waiting for their turn at the main database.
      while (waitingFor(key) >= outboxLimit && Date.now() < deadline) { await sleep(250); timed('write confirmed names', flush); }
      let rows = timed('pick names', () => pickDue.all(key, 40)).filter(row => !busy.has(row.domain));
      if (!rows.length) rows = pickEarly.all(key, 40).filter(row => !busy.has(row.domain));
      if (!rows.length) break;
      for (const row of rows) {
        if (Date.now() >= deadline || pace.cooldownUntil > now()) break;
        while ((pace.inFlight >= perRegistryInFlight || state.inFlight >= maxInFlight) && Date.now() < deadline) await sleep(25);
        if (Date.now() >= deadline) break;
        busy.add(row.domain);
        pace.inFlight += 1;
        state.inFlight += 1;
        const heldAtStart = heldMs();
        const task = checkWithTimeout(row.domain)
          .catch(error => ({ registration_available: null, availability_error: error?.message || 'availability check failed' }))
          .then((result) => {
            if (result?.registration_available == null && !/rate limit|429|too many/i.test(String(result?.availability_error || ''))
              && heldMs() - heldAtStart >= heldLimitMs) {
              // Not counted against the registry, and the name keeps its place.
              busy.delete(row.domain);
              state.unheard += 1;
              return;
            }
            try { settle(row, result, pace); }
            catch (error) {
              busy.delete(row.domain);
              pace.lastError = error.message;
              pace.lastErrorAt = now();
              log.error?.(`[ZoneReleaseWatch] ${row.domain}: result could not be saved: ${error.message}`);
            }
          })
          .finally(() => { pace.inFlight -= 1; state.inFlight -= 1; pending.delete(task); });
        pending.add(task);
        checked += 1;
        // Thirty answers in a row with no refusal: ask a little faster.
        if (pace.streak >= 30) {
          pace.streak = 0; pace.limited = 0; pace.gapMs = Math.max(minGapMs, Math.round(pace.gapMs * 0.9));
          try { setMeta.run(`gap:${key}`, String(pace.gapMs)); } catch (_) { /* kept in memory */ }
        }
        await sleep(Math.max(0, Math.min(pace.gapMs, deadline - Date.now())));
      }
    }
    await Promise.all(pending);
    return checked;
  }

  // Every write to the main database takes the write lock up front. A
  // transaction that reads first and writes later is refused outright
  // ("database is locked", no waiting) when another writer commits in between,
  // and the main database always has other writers.
  function mainWrite(fn) { return db.transaction(fn).immediate(); }

  // ── coverage ─────────────────────────────────────────────────────────────
  function publishReceipt(tld, day) {
    const counts = dropUniverse.dropEventDayCounts({ tld: `.${tld}`, source: SOURCE, from: day }).find(row => row.date === day)
      || { observed: 0, available: 0, unavailable: 0, unknown: 0 };
    dropUniverse.recordCoverageReceipt({
      tld: `.${tld}`, date: day, source: SOURCE, status: Number(counts.unknown) ? 'partial' : 'complete',
      observed: counts.observed, available: counts.available, unavailable: counts.unavailable, unknown: counts.unknown,
    });
  }

  // Called inside the transaction that changed a day's ledger. A day's receipt
  // and its ledger count must never be seen apart: coverage reads a day whose
  // receipt disagrees with the ledger as missing, and for that moment the view
  // (and the cached total behind it) read as empty.
  function publishReceipts(keys) {
    for (const key of keys) { const [tld, day] = key.split('|'); if (DAY.test(day)) publishReceipt(tld, day); }
  }

  // The day through which every zone/day receipt has been written, kept across restarts.
  let publishedFrom = getMeta.get('receipts_through') || null;
  async function publishCoverage({ force = false } = {}) {
    const nowMs = now();
    if (!force && nowMs - state.lastPublishAt < 5 * 60000) return null;
    const zones = zoneRows.all();
    if (!zones.length) return null;
    state.lastPublishAt = nowMs;
    const today = dayOf(nowMs);
    const floor = dayOf(nowMs - 366 * DAY_MS);
    const verdict = timed('health', computeHealth);
    // The lane connects itself as a source only once it is healthy (the first
    // read of the tape backfill takes a while). From then on a fault is
    // published, and the view shuts for these extensions until it clears.
    if (!verdict.ok && !publishedFrom) return null;
    try {
      for (let offset = 0; offset < zones.length; offset += 10) {
        const chunk = zones.slice(offset, offset + 10);
        timed('coverage receipts', () => mainWrite(() => {
          for (const zone of chunk) {
            dropUniverse.registerDropSource({
              tld: `.${zone.tld}`, source: SOURCE, sourceKind: 'zone-departure-watch', coverageStartedOn: zone.started_on,
              metadata: { provider: PROVIDER, contract: 'left-the-zone-then-confirmed-registerable', tape: zone.kind },
            });
            // Every day from the zone's first day is written once; after that
            // only the days since the last pass (and the one before) can change here.
            const from = publishedFrom ? dayOf(Date.parse(`${publishedFrom}T00:00:00.000Z`) - DAY_MS) : zone.started_on;
            const start = [from, zone.started_on, floor].sort().at(-1);
            for (let ms = Date.parse(`${start}T00:00:00.000Z`); ms <= nowMs; ms += DAY_MS) publishReceipt(zone.tld, dayOf(ms));
          }
        }));
        await yieldToEventLoop();
      }
      publishedFrom = today;
      setMeta.run('receipts_through', today);
      dropUniverse.recordDropSourceStatus({
        source: SOURCE, provider: PROVIDER, lastUpdate: today, availableFrom: zones.map(zone => zone.started_on).sort()[0],
        checkedAt: iso(nowMs), status: verdict.ok ? 'ok' : 'error', error: verdict.ok ? null : verdict.reason,
      });
      state.lastPublishError = null;
      state.publishFailingSince = null;
    } catch (error) {
      state.lastPublishError = error.message;
      state.publishFailingSince ||= nowMs;
      state.lastPublishAt = 0; // tried again on the next pass
      log.error?.(`[ZoneReleaseWatch] coverage could not be published: ${error.message}`);
      return { ok: false, error: error.message };
    }
    return { ok: verdict.ok, zones: zones.length };
  }

  // ── run ──────────────────────────────────────────────────────────────────
  async function tick({ budgetMs = 50000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    if (state.running) return { skipped: true };
    state.running = true;
    watchHeld(true);
    const deadline = Date.now() + budgetMs;
    try {
      state.lastTickAt = iso(now());
      // The list of registry servers; asked for again each pass until it is in
      // (the checker falls back to one shared redirector without it).
      try {
        const loaded = await prepareRegistries();
        state.registryList = loaded === 0 ? 'not loaded yet' : 'loaded';
      } catch (error) {
        state.registryList = `not loaded: ${error.message}`;
        log.error?.(`[ZoneReleaseWatch] registry list not loaded: ${error.message}`);
      }
      timed('shown names', seedShown);
      timed('registry groups', rekeyRegistries);
      // The tape is read while checks run, so names read in this pass (and
      // names whose time has come) are picked up by the registries' loops.
      let reading = true;
      let days = 0;
      const ingesting = ingest({ budgetMs: Math.max(1000, budgetMs - 5000) }).then((count) => { days = count; reading = false; });
      const active = new Map();
      const seen = new Set();
      let checked = 0;
      let firstRound = true;
      while (Date.now() < deadline) {
        timed('due names', () => promoteDue({ force: firstRound }));
        firstRound = false;
        let started = 0;
        for (const { registry } of registriesWithWork.all()) {
          if (active.has(registry) || pacing(registry).cooldownUntil > now()) continue;
          seen.add(registry);
          started += 1;
          active.set(registry, runRegistry(registry, deadline, sleep)
            .then((count) => { checked += count; })
            .catch(error => log.error?.(`[ZoneReleaseWatch] ${registry}: ${error.message}`))
            .finally(() => active.delete(registry)));
        }
        if (!reading && !active.size && !started) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await Promise.all([ingesting, ...active.values()]);
      while (outbox.length) if (!timed('write confirmed names', flush)) break;
      await publishCoverage();
      return { days, checked, registries: seen.size };
    } finally {
      state.running = false;
      watchHeld(false);
    }
  }

  // ── health ───────────────────────────────────────────────────────────────
  function countsByState() {
    const out = { due: 0, early: 0, waiting: 0, released: 0 };
    for (const row of queue.prepare('SELECT state, SUM(n) AS n FROM watch_counts GROUP BY state').all()) out[row.state] = Number(row.n || 0);
    return out;
  }

  /** Names of the given extensions (all when empty) still on the watch list. */
  function pending(tlds = []) {
    const wanted = (Array.isArray(tlds) ? tlds : String(tlds || '').split(','))
      .map(tld => String(tld || '').trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    const rows = wanted.length
      ? queue.prepare(`SELECT state, SUM(n) AS n FROM watch_counts WHERE tld IN (${wanted.map(() => '?').join(',')}) GROUP BY state`).all(...wanted)
      : queue.prepare('SELECT state, SUM(n) AS n FROM watch_counts GROUP BY state').all();
    const by = Object.fromEntries(rows.map(row => [row.state, Number(row.n || 0)]));
    return {
      // Release is due and the registerability check has not been made yet.
      awaitingCheck: by.due || 0,
      // Left the zone; the registry has not released them yet (or not been asked).
      notYetDue: (by.waiting || 0) + (by.early || 0),
    };
  }

  /** Per extension: [names awaiting their check, names not yet due]. */
  function countsByTld() {
    const out = {};
    for (const row of queue.prepare("SELECT tld, state, SUM(n) AS n FROM watch_counts WHERE state IN ('due', 'waiting', 'early') GROUP BY tld, state").all()) {
      const entry = out[row.tld] || (out[row.tld] = [0, 0]);
      entry[row.state === 'due' ? 0 : 1] += Number(row.n || 0);
    }
    return out;
  }

  function computeHealth() {
    const nowMs = now();
    const counts = countsByState();
    const days = listDays();
    const newestTape = days.filter(tapeReady).at(-1) || null;
    const lastRead = getMeta.get('last_tape_day') || null;
    const problems = [];
    let unread = 0;
    if (!days.length || !newestTape) problems.push('no registration tape day is published');
    else {
      if (nowMs - Date.parse(`${newestTape}T00:00:00.000Z`) > 60 * HOUR_MS) problems.push(`the registration tape has no day after ${newestTape}`);
      unread = days.filter(day => tapeReady(day) && day >= dayOf(nowMs - backfillDays * DAY_MS) && !fileDone.get('tape', '*', day, 'done')).length;
      // A backlog of tape days being worked through is not a fault (the first
      // read covers weeks of tape); a backlog with no day finished lately is.
      const progressAt = state.lastDayReadAt || bootedAt;
      if (unread > 1 && nowMs - progressAt > 45 * 60000) {
        problems.push(`${unread} tape days are published and none has been read since ${iso(progressAt)}`);
      }
      if (state.lastIngestError) problems.push(`tape read failed: ${state.lastIngestError}`);
    }
    const sinceBoot = nowMs - bootedAt;
    const lastDecisive = state.lastDecisiveAt;
    if (counts.due > 0 && sinceBoot > 20 * 60000 && (!lastDecisive || nowMs - lastDecisive > 30 * 60000)) {
      problems.push(`no registerability check has been answered since ${lastDecisive ? iso(lastDecisive) : 'this process started'}`);
    }
    if (state.flushFailingSince && nowMs - state.flushFailingSince > 10 * 60000) {
      problems.push(`confirmed names cannot be written: ${state.lastFlushError}`);
    }
    // One busy moment in the main database is retried on the next pass; a fault only when it lasts.
    if (state.publishFailingSince && nowMs - state.publishFailingSince > 15 * 60000) {
      problems.push(`coverage could not be published since ${iso(state.publishFailingSince)}: ${state.lastPublishError}`);
    }
    if (state.lastTickAt && nowMs - Date.parse(state.lastTickAt) > 15 * 60000) problems.push(`the lane has not run since ${state.lastTickAt}`);
    const today = dayOf(nowMs);
    const todayStats = queue.prepare(`
      SELECT COALESCE(SUM(checked),0) AS checked, COALESCE(SUM(released),0) AS released, COALESCE(SUM(registered),0) AS registered,
             COALESCE(SUM(unknown),0) AS unknown, COALESCE(SUM(departed),0) AS departed, COALESCE(SUM(returned),0) AS returned,
             COALESCE(SUM(ended),0) AS ended, COALESCE(SUM(retaken),0) AS retaken, COALESCE(SUM(lapsed),0) AS lapsed
      FROM stats WHERE day = ?
    `).get(today);
    const lapsedEver = queue.prepare('SELECT COALESCE(SUM(lapsed),0) FROM stats').pluck().get();
    const slowed = [...registries.entries()]
      .filter(([, pace]) => pace.cooldownUntil > nowMs || pace.gapMs > startGapMs)
      .map(([registry, pace]) => ({
        registry, gapMs: pace.gapMs, pausedUntil: pace.cooldownUntil > nowMs ? iso(pace.cooldownUntil) : null,
        lastAnswerAt: pace.lastOkAt ? iso(pace.lastOkAt) : null, lastError: pace.lastError,
      }));
    // The registries with the most names awaiting a check, with how each is answering.
    const busiest = queue.prepare(`
      SELECT registry, SUM(n) AS awaiting FROM watch_counts WHERE state = 'due' GROUP BY registry HAVING SUM(n) > 0 ORDER BY SUM(n) DESC LIMIT 12
    `).all().map((row) => {
      const pace = registries.get(row.registry);
      const tally = answered.get(row.registry) || { answered: 0, unanswered: 0 };
      return {
        registry: row.registry, awaitingCheck: Number(row.awaiting), gapMs: pace?.gapMs ?? null,
        pausedUntil: pace && pace.cooldownUntil > nowMs ? iso(pace.cooldownUntil) : null,
        answered: tally.answered, unanswered: tally.unanswered, lastAnswerAt: pace?.lastOkAt ? iso(pace.lastOkAt) : null, lastError: pace?.lastError || null,
      };
    });
    const largest = queue.prepare("SELECT tld, SUM(n) AS n FROM watch_counts WHERE state = 'due' GROUP BY tld HAVING SUM(n) > 0 ORDER BY SUM(n) DESC LIMIT 10").all();
    return {
      ok: problems.length === 0,
      reason: problems.length ? problems.join('; ') : null,
      source: SOURCE,
      zones: queue.prepare('SELECT COUNT(*) FROM zones').pluck().get(),
      tape: { newestDay: newestTape, lastReadDay: lastRead, unreadDays: unread, reading: state.ingesting, lastReadAt: state.lastIngestAt },
      watching: { awaitingCheck: counts.due, notYetDue: counts.waiting + counts.early, shownAsReleased: counts.released, largestAwaiting: largest },
      today: todayStats,
      lapsedUnchecked: lapsedEver,
      checks: {
        inFlight: state.inFlight, lastAnsweredAt: lastDecisive ? iso(lastDecisive) : null, thisProcess: state.checkedThisProcess, unheard: state.unheard,
        releasedThisProcess: state.releasedThisProcess, toWrite: outbox.length, mainDatabase: { share: mainWriteShare, heldMs: mainWrites.heldMs, names: mainWrites.names, lastMs: mainWrites.lastMs, lastNames: mainWrites.lastNames, refusedInARow: mainWrites.failures }, registriesActive: registries.size, registryList: state.registryList,
        busiestRegistries: busiest, slowedRegistries: slowed.slice(0, 25), slowedRegistryCount: slowed.length,
      },
      slowSteps: { ...slowSteps, thresholdMs: slowStepMs },
      lastTickAt: state.lastTickAt,
    };
  }

  // /api/health is read often; the figures are recomputed at most four times a minute.
  let healthCache = { at: 0, value: null };
  function health() {
    if (healthCache.value && Date.now() - healthCache.at < 15000) return healthCache.value;
    let value;
    try { value = computeHealth(); }
    catch (error) { value = { ok: false, reason: `health could not be read: ${error.message}`, source: SOURCE }; }
    healthCache = { at: Date.now(), value };
    return value;
  }

  return { tick, ingest, flush, publishCoverage, pending, countsByTld, health, computeHealth, queue };
}

module.exports = {
  LADDERS,
  ladderFor,
  PROVIDER,
  SOURCE,
  createZoneReleaseWatch,
  labelPriority,
  nextLook,
};
