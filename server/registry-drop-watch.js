'use strict';

// Registry drop watch: follows names that have left an observed zone through
// the registry's own expiry lifecycle until they are released.
//
// Some registries no longer let registrars auction expired names (.co since
// 2026-10-01): an expired name stays at its registrar for a grace period, is
// deleted into a redemption period, then a short pending-delete period, and is
// then released for anyone to register. None of that is published as a list,
// but every stage is visible:
//
//   1. the name stops being delegated (registrar or registry hold), which the
//      observed-zone capture sees and writes as drops.tsv / undelegated.tsv;
//   2. the registry's RDAP record says which stage it is in and when that
//      stage began.
//
// This lane reads (1) wide and cheap and asks (2) only for names that left the
// zone, at a slow fixed pace per registry. Each watched name is projected into
// the existing `pending-delete` stream with its estimated release time in
// `auction_end` (the field the Pending and Expiring views already order by)
// and, once the registry no longer knows the name, into `just-dropped`, where
// the existing availability verifier confirms it.
//
// A zone is watched when it has a lifecycle entry here AND is an observed
// zone. Adding a registry is one entry in LIFECYCLES.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const PROVIDER = 'registry-drop-watch';
const SOURCE = 'Registry Drop Watch';
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Lifecycle lengths are the registry's published periods; graceDays is the
// time between expiry and the registrar's delete, measured from the registry's
// own records (for .co on 2026-12-13: 68 of 72 names in redemption had been
// deleted 41 to 44 days after expiry).
const LIFECYCLES = Object.freeze({
  co: Object.freeze({
    rdapBase: 'https://rdap.registry.co/co/domain/',
    graceDays: 42,
    redemptionDays: 30,
    pendingDeleteDays: 5,
    // Measured 2026-12-13: the registry answered 66 lookups a second from eight
    // parallel requests with no refusal. One at a time with this pause is about
    // four a second (some 350,000 names a day); a 429 or 403 still parks the zone.
    minIntervalMs: 120,
    // Measured from production 2026-12-13: one lane (about two lookups a second)
    // ran for an hour with no refusal; four lanes drew a 429 within minutes and
    // the 15-minute park cost more than the lanes gained. One lane.
    concurrency: 1,
  }),
});

// Stages a watched name can be in.
const STAGE_EXPIRED = 'expired';            // past expiry, on hold at the registrar, still renewable
const STAGE_REDEMPTION = 'redemption';      // deleted by the registrar, restorable by the old owner
const STAGE_PENDING_DELETE = 'pending-delete'; // nobody can stop the release now
const STAGE_RELEASED = 'released';          // the registry no longer has the name
const STAGE_REGISTERED = 'registered';      // registered and not expiring (held for another reason, or renewed)
const EXPIRING_STAGES = new Set([STAGE_EXPIRED, STAGE_REDEMPTION, STAGE_PENDING_DELETE]);

const PRIORITY_PENDING_DELETE = 0;
const PRIORITY_DEPARTURE = 1;
const PRIORITY_RECHECK = 2;
const PRIORITY_BACKLOG = 3;
// A backlog name whose label is live in another observed zone gets its first
// look before the rest of the backlog (server/drop-watch-sibling-thread.js).
const PRIORITY_SIBLING = 5;

function watchedZones(env = process.env, lifecycles = LIFECYCLES) {
  const raw = env.DOMAINSCOUT_DROP_WATCH_ZONES;
  const wanted = raw === undefined
    ? Object.keys(lifecycles)
    : String(raw).split(',').map(value => value.trim().toLowerCase().replace(/^\.+/, '')).filter(Boolean);
  return [...new Set(wanted)].filter(tld => Object.hasOwn(lifecycles, tld));
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function eventMs(events, action) {
  const hit = (Array.isArray(events) ? events : []).find(event => String(event?.eventAction || '').toLowerCase() === action);
  const ms = hit ? Date.parse(hit.eventDate) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function minusOneYear(ms) {
  const date = new Date(ms);
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  return date.getTime();
}

/**
 * Read one registry RDAP answer as a lifecycle stage.
 *
 * `dropAt` is an estimate from the registry's own stage start plus its
 * published period lengths. It is null when the record gives no usable date.
 */
function classifyRegistryRecord({ httpStatus, body }, lifecycle, nowMs = Date.now()) {
  if (httpStatus === 404) return { stage: STAGE_RELEASED, statuses: [], registryExpiry: null, dropAt: null, registeredAt: null };
  if (httpStatus !== 200 || !body || typeof body !== 'object') return null;
  const statuses = (Array.isArray(body.status) ? body.status : [])
    .map(value => String(value || '').toLowerCase().replace(/[\s_-]+/g, ' ').trim())
    .filter(Boolean);
  const has = value => statuses.includes(value);
  const expiration = eventMs(body.events, 'expiration');
  const changed = eventMs(body.events, 'last changed');
  const registeredAt = iso(eventMs(body.events, 'registration'));
  const held = has('server hold') || has('client hold');
  const tailDays = lifecycle.redemptionDays + lifecycle.pendingDeleteDays;
  const base = { statuses, registeredAt };

  if (has('redemption period')) {
    const start = changed ?? (expiration === null ? null : expiration + lifecycle.graceDays * DAY_MS);
    return { ...base, stage: STAGE_REDEMPTION, registryExpiry: iso(expiration), dropAt: start === null ? null : iso(start + tailDays * DAY_MS) };
  }
  if (has('pending delete')) {
    const start = changed ?? (expiration === null ? null : expiration + (lifecycle.graceDays + lifecycle.redemptionDays) * DAY_MS);
    return { ...base, stage: STAGE_PENDING_DELETE, registryExpiry: iso(expiration), dropAt: start === null ? null : iso(start + lifecycle.pendingDeleteDays * DAY_MS) };
  }
  if (held && expiration !== null) {
    // An unpaid name is auto-renewed by the registry on its expiry day (the
    // printed expiry moves a year ahead) and put on hold by its registrar.
    const expiredAt = has('auto renew period') ? minusOneYear(expiration) : (expiration <= nowMs + DAY_MS ? expiration : null);
    if (expiredAt !== null && expiredAt <= nowMs + DAY_MS) {
      return { ...base, stage: STAGE_EXPIRED, registryExpiry: iso(expiredAt), dropAt: iso(expiredAt + (lifecycle.graceDays + tailDays) * DAY_MS) };
    }
  }
  return { ...base, stage: STAGE_REGISTERED, registryExpiry: iso(expiration), dropAt: null };
}

/** When to look at a name again, and how urgently. */
function nextCheck(result, lifecycle, nowMs) {
  const dropMs = result.dropAt ? Date.parse(result.dropAt) : null;
  if (result.stage === STAGE_PENDING_DELETE) {
    // Releases run through the day: from twelve hours before the estimate the
    // name is asked for every hour until the registry lets it go.
    const closeIn = dropMs === null ? nowMs : dropMs - 12 * HOUR_MS;
    return { at: Math.max(nowMs + HOUR_MS, closeIn), priority: PRIORITY_PENDING_DELETE };
  }
  if (result.stage === STAGE_REDEMPTION) {
    const redemptionEnd = dropMs === null ? null : dropMs - lifecycle.pendingDeleteDays * DAY_MS;
    const soonest = nowMs + 12 * HOUR_MS;
    const at = redemptionEnd === null ? nowMs + 3 * DAY_MS : Math.max(soonest, Math.min(nowMs + 7 * DAY_MS, redemptionEnd + 6 * HOUR_MS));
    return { at, priority: PRIORITY_RECHECK };
  }
  if (result.stage === STAGE_EXPIRED) return { at: nowMs + 3 * DAY_MS, priority: PRIORITY_RECHECK };
  return { at: nowMs + 14 * DAY_MS, priority: PRIORITY_BACKLOG };
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS registry_drop_watch (
      domain TEXT PRIMARY KEY,
      tld TEXT NOT NULL,
      origin TEXT NOT NULL,
      first_seen_day TEXT NOT NULL,
      last_seen_day TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'new',
      registry_status TEXT,
      registry_expiry TEXT,
      drop_at TEXT,
      registered_at TEXT,
      seen_registered INTEGER NOT NULL DEFAULT 0,
      checks INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT,
      next_check_at TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 3,
      closed_at TEXT,
      closed_reason TEXT,
      last_error TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_registry_drop_watch_due
      ON registry_drop_watch(tld, priority, next_check_at) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_registry_drop_watch_stage
      ON registry_drop_watch(tld, stage) WHERE closed_at IS NULL;
    CREATE TABLE IF NOT EXISTS registry_drop_watch_files (
      tld TEXT NOT NULL,
      day TEXT NOT NULL,
      file TEXT NOT NULL,
      rows INTEGER NOT NULL,
      ingested_at TEXT NOT NULL,
      PRIMARY KEY (tld, day, file)
    ) WITHOUT ROWID;
  `);
  const columns = db.prepare('PRAGMA table_info(domains)').all().map(column => column.name);
  if (columns.length && !columns.includes('lifecycle_stage')) db.exec('ALTER TABLE domains ADD COLUMN lifecycle_stage TEXT');
}

const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

function createRegistryDropWatch({
  db,
  universeDir,
  env = process.env,
  lifecycles = LIFECYCLES,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  log = console,
  computeQuality = null,
  recordDropEvent = null,
  dropUniverse = null,
  markSiblings = null,
  readQuery = null,
  lookbackDays = 3,
} = {}) {
  if (!db) throw new Error('registry drop watch needs a database');
  ensureSchema(db);
  if (!recordDropEvent && dropUniverse) recordDropEvent = dropUniverse.recordDropEvent;
  const zones = watchedZones(env, lifecycles);
  const state = Object.fromEntries(zones.map(tld => [tld, {
    lastTickAt: null, lastCheckAt: null, lastOkAt: null, lastError: null, cooldownUntil: 0, running: false, checkedThisProcess: 0,
  }]));

  const upsertDeparture = db.prepare(`
    INSERT INTO registry_drop_watch (domain, tld, origin, first_seen_day, last_seen_day, seen_registered, next_check_at, priority)
    VALUES (@domain, @tld, 'departure', @day, @day, 1, @now, ${PRIORITY_DEPARTURE})
    ON CONFLICT(domain) DO UPDATE SET
      last_seen_day = MAX(registry_drop_watch.last_seen_day, excluded.last_seen_day),
      seen_registered = 1,
      origin = 'departure',
      stage = CASE WHEN registry_drop_watch.closed_at IS NOT NULL THEN 'new' ELSE registry_drop_watch.stage END,
      next_check_at = CASE WHEN registry_drop_watch.closed_at IS NOT NULL OR registry_drop_watch.stage = 'new' THEN excluded.next_check_at ELSE registry_drop_watch.next_check_at END,
      priority = CASE WHEN registry_drop_watch.closed_at IS NOT NULL OR registry_drop_watch.stage = 'new' THEN ${PRIORITY_DEPARTURE} ELSE registry_drop_watch.priority END,
      closed_at = NULL,
      closed_reason = NULL
    WHERE excluded.last_seen_day > registry_drop_watch.last_seen_day OR registry_drop_watch.stage = 'new'
  `);
  const upsertUndelegated = db.prepare(`
    INSERT INTO registry_drop_watch (domain, tld, origin, first_seen_day, last_seen_day, next_check_at, priority)
    VALUES (@domain, @tld, 'undelegated', @day, @day, @now, ${PRIORITY_BACKLOG})
    ON CONFLICT(domain) DO UPDATE SET last_seen_day = MAX(registry_drop_watch.last_seen_day, excluded.last_seen_day)
    WHERE excluded.last_seen_day > registry_drop_watch.last_seen_day
  `);
  const fileDone = db.prepare('SELECT 1 FROM registry_drop_watch_files WHERE tld = ? AND day = ? AND file = ?');
  const markFile = db.prepare('INSERT OR REPLACE INTO registry_drop_watch_files (tld, day, file, rows, ingested_at) VALUES (?, ?, ?, ?, ?)');
  const DUE_ROWS_SQL = `
    SELECT * FROM registry_drop_watch
    WHERE tld = ? AND priority = ? AND closed_at IS NULL AND next_check_at <= ?
    ORDER BY next_check_at LIMIT ?
  `;
  const dueRows = db.prepare(DUE_ROWS_SQL);
  const saveResult = db.prepare(`
    UPDATE registry_drop_watch SET
      stage = @stage, registry_status = @registry_status, registry_expiry = @registry_expiry, drop_at = @drop_at,
      registered_at = COALESCE(@registered_at, registered_at), seen_registered = @seen_registered,
      checks = checks + 1, failures = 0, checked_at = @checked_at, next_check_at = @next_check_at, priority = @priority,
      closed_at = @closed_at, closed_reason = @closed_reason, last_error = NULL
    WHERE domain = @domain
  `);
  const saveFailure = db.prepare(`
    UPDATE registry_drop_watch SET failures = failures + 1, checked_at = @checked_at, next_check_at = @next_check_at, last_error = @error
    WHERE domain = @domain
  `);
  const projectPending = db.prepare(`
    INSERT INTO domains (
      domain, base_name, tld, stream, source, status, lifecycle_stage, auction_end, drop_date, registry_expiry,
      age_years, length, has_numbers, has_hyphens, quality_score, quality_reasons, discovered_at
    ) VALUES (
      @domain, @base_name, @tld, 'pending-delete', '${SOURCE}', 'active', @stage, @drop_at, @drop_date, @registry_expiry,
      @age_years, @length, @has_numbers, @has_hyphens, @quality_score, @quality_reasons, @discovered_at
    )
    ON CONFLICT(domain, stream) DO UPDATE SET
      source = excluded.source, status = 'active', lifecycle_stage = excluded.lifecycle_stage,
      auction_end = excluded.auction_end, drop_date = excluded.drop_date, registry_expiry = excluded.registry_expiry,
      expiry_date = NULL, age_years = COALESCE(excluded.age_years, domains.age_years)
  `);
  // A row the owner saved or wrote a note on is never deleted: it stays, marked
  // with how the watch ended.
  const hasColumn = name => db.prepare('PRAGMA table_info(domains)').all().some(column => column.name === name);
  const kept = [hasColumn('saved') ? 'COALESCE(saved, 0) = 1' : null, hasColumn('notes') ? "COALESCE(notes, '') <> ''" : null].filter(Boolean).join(' OR ') || '0';
  const deletePending = db.prepare(`DELETE FROM domains WHERE domain = ? AND stream = 'pending-delete' AND source = '${SOURCE}' AND NOT (${kept})`);
  const closePending = db.prepare(`UPDATE domains SET lifecycle_stage = ?, auction_end = NULL WHERE domain = ? AND stream = 'pending-delete' AND source = '${SOURCE}'`);
  const removePending = { run: (domain, ending) => { deletePending.run(domain); closePending.run(ending, domain); } };
  // The registry answering "no such name" is the availability proof, so a
  // released name is written as registerable at once. The availability checker
  // looks again later and flips it when somebody registers the name.
  const domainColumns = new Set(db.prepare('PRAGMA table_info(domains)').all().map(column => column.name));
  const proofColumns = ['availability_source', 'first_available_at'].filter(column => domainColumns.has(column));
  const projectReleased = db.prepare(`
    INSERT INTO domains (
      domain, base_name, tld, stream, source, status, lifecycle_stage, registration_available, availability_checked_at,
      ${proofColumns.map(column => `${column}, `).join('')}length, has_numbers, has_hyphens, drop_date, discovered_at
    ) VALUES (
      @domain, @base_name, @tld, 'just-dropped', '${SOURCE}', 'active', @stage, 1, @checked_at,
      ${proofColumns.map(column => (column === 'availability_source' ? "'registry-rdap', " : '@checked_at, ')).join('')}@length, @has_numbers, @has_hyphens, @drop_date, @discovered_at
    )
    ON CONFLICT(domain, stream) DO UPDATE SET
      source = CASE WHEN domains.source = 'Availability Confirmation' THEN domains.source ELSE excluded.source END,
      status = 'active', lifecycle_stage = excluded.lifecycle_stage,
      registration_available = 1, availability_checked_at = excluded.availability_checked_at,
      ${proofColumns.map(column => (column === 'availability_source'
        ? 'availability_source = excluded.availability_source,'
        : 'first_available_at = CASE WHEN excluded.drop_date > COALESCE(domains.drop_date, \'\') THEN excluded.first_available_at ELSE COALESCE(domains.first_available_at, excluded.first_available_at) END,')).join('\n      ')}
      drop_date = MAX(COALESCE(domains.drop_date, ''), excluded.drop_date)
  `);

  function shape(domain, tld) {
    const base = domain.slice(0, -(tld.length + 1));
    return { domain, base_name: base, tld: `.${tld}`, length: base.length, has_numbers: /[0-9]/.test(base) ? 1 : 0, has_hyphens: base.includes('-') ? 1 : 0 };
  }

  function fragmentDir(day, tld) {
    return path.join(universeDir, day, 'ns-observed', tld);
  }

  // One line per name: `label<TAB>tld<TAB>…` (drops.tsv) or `label` / `label.tld`.
  async function ingestFile({ tld, day, file }) {
    if (fileDone.get(tld, day, file)) return { skipped: true, rows: 0 };
    const full = path.join(fragmentDir(day, tld), file);
    if (!fs.existsSync(full)) return { missing: true, rows: 0 };
    const statement = file === 'drops.tsv' ? upsertDeparture : upsertUndelegated;
    const nowIso = iso(now());
    let rows = 0;
    let batch = [];
    const flush = () => {
      if (!batch.length) return;
      const items = batch;
      batch = [];
      db.transaction(() => { for (const domain of items) statement.run({ domain, tld, day, now: nowIso }); })();
    };
    const lines = readline.createInterface({ input: fs.createReadStream(full, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      const first = line.split('\t')[0].trim().toLowerCase();
      if (!first) continue;
      const label = first.endsWith(`.${tld}`) ? first.slice(0, -(tld.length + 1)) : first;
      if (!LABEL.test(label)) continue;
      batch.push(`${label}.${tld}`);
      rows += 1;
      if (batch.length >= 500) { flush(); await yieldToEventLoop(); }
    }
    flush();
    markFile.run(tld, day, file, rows, nowIso);
    return { rows };
  }

  /** Pick up every observed-zone day in the lookback window that has not been read yet. */
  async function ingestRecent() {
    const out = [];
    for (const tld of zones) {
      for (let back = lookbackDays - 1; back >= 0; back -= 1) {
        const day = new Date(now() - back * DAY_MS).toISOString().slice(0, 10);
        if (!DAY.test(day) || !fs.existsSync(path.join(fragmentDir(day, tld), 'summary.json'))) continue;
        for (const file of ['drops.tsv', 'undelegated.tsv']) {
          try {
            const result = await ingestFile({ tld, day, file });
            if (result.rows) out.push({ tld, day, file, rows: result.rows });
          } catch (error) {
            state[tld].lastError = `ingest ${day}/${file}: ${error.message}`;
            log.error?.(`[DropWatch] .${tld} ${day} ${file} could not be read: ${error.message}`);
          }
        }
      }
    }
    return out;
  }

  // Expired reads only extensions with a connected drop source whose every day
  // is accounted for. This lane is that source for the zones it watches: one
  // receipt per day from the first observed day, equal to the drop ledger's own
  // totals, and a status that is good only while the lane is healthy.
  function publishReceipt(tld, day) {
    if (!dropUniverse) return;
    const counts = dropUniverse.dropEventDayCounts({ tld: `.${tld}`, source: SOURCE, from: day }).find(row => row.date === day)
      || { observed: 0, available: 0, unavailable: 0, unknown: 0 };
    dropUniverse.recordCoverageReceipt({
      tld: `.${tld}`, date: day, source: SOURCE, status: Number(counts.unknown) ? 'partial' : 'complete',
      observed: counts.observed, available: counts.available, unavailable: counts.unavailable, unknown: counts.unknown,
    });
  }

  let coveragePublishedAt = 0;
  function publishCoverage({ force = false, zoneHealth = null, allowSyncHealth = true } = {}) {
    if (!dropUniverse || !zones.length) return null;
    const nowMs = now();
    if (!force && nowMs - coveragePublishedAt < 5 * 60000) return null;
    const resolvedHealth = zoneHealth || (allowSyncHealth ? computeHealth() : healthCache?.value);
    if (!resolvedHealth) return null;
    coveragePublishedAt = nowMs;
    const today = iso(nowMs).slice(0, 10);
    const starts = [];
    for (const tld of zones) {
      const first = db.prepare('SELECT MIN(day) AS day FROM registry_drop_watch_files WHERE tld = ?').get(tld)?.day;
      if (!first) continue;
      starts.push(first);
      dropUniverse.registerDropSource({
        tld: `.${tld}`, source: SOURCE, sourceKind: 'registry-lifecycle-watch', coverageStartedOn: first,
        metadata: { provider: PROVIDER, contract: 'registry-record-gone-for-a-name-recorded-as-registered' },
      });
      const floor = iso(nowMs - 366 * DAY_MS).slice(0, 10);
      for (let ms = Date.parse(`${first > floor ? first : floor}T00:00:00.000Z`); ms <= nowMs; ms += DAY_MS) publishReceipt(tld, iso(ms).slice(0, 10));
    }
    if (!starts.length) return null;
    const down = zones.filter(tld => !resolvedHealth.zones[tld].ok);
    dropUniverse.recordDropSourceStatus({
      source: SOURCE, provider: PROVIDER, lastUpdate: today, availableFrom: starts.sort()[0], checkedAt: iso(nowMs),
      status: down.length ? 'error' : 'ok',
      error: down.length ? down.map(tld => `.${tld}: ${resolvedHealth.zones[tld].reason}`).join('; ') : null,
    });
    return { ok: !down.length, zones: starts.length };
  }

  function apply(row, result, nowMs) {
    const tld = row.tld;
    const lifecycle = lifecycles[tld];
    const wasExpiring = EXPIRING_STAGES.has(row.stage);
    const seenRegistered = row.seen_registered || result.stage !== STAGE_RELEASED ? 1 : 0;
    const record = {
      domain: row.domain, stage: result.stage, registry_status: result.statuses.join('|') || null,
      registry_expiry: result.registryExpiry || (result.stage === STAGE_RELEASED ? row.registry_expiry : null),
      drop_at: result.dropAt, registered_at: result.registeredAt, seen_registered: seenRegistered,
      checked_at: iso(nowMs), next_check_at: iso(nowMs), priority: PRIORITY_BACKLOG, closed_at: null, closed_reason: null,
    };
    const base = shape(row.domain, tld);
    if (EXPIRING_STAGES.has(result.stage)) {
      const next = nextCheck(result, lifecycle, nowMs);
      record.next_check_at = iso(next.at);
      record.priority = next.priority;
      const ageYears = result.registeredAt ? Math.max(0, Math.floor((nowMs - Date.parse(result.registeredAt)) / (365.25 * DAY_MS))) : null;
      const quality = computeQuality ? computeQuality({ ...base, age_years: ageYears }) : { quality_score: 0, quality_reasons: null };
      db.transaction(() => {
        saveResult.run(record);
        projectPending.run({
          ...base, stage: result.stage, drop_at: result.dropAt, drop_date: result.dropAt ? result.dropAt.slice(0, 10) : null,
          registry_expiry: result.registryExpiry, age_years: ageYears,
          quality_score: quality.quality_score || 0, quality_reasons: quality.quality_reasons || null, discovered_at: iso(nowMs),
        });
      })();
      return result.stage;
    }
    if (result.stage === STAGE_RELEASED) {
      record.closed_at = iso(nowMs);
      // A name this lane saw registered was released now. A name the registry
      // had already let go before the first look was registered when DomainScout
      // recorded it and is free today; its release day was not seen, so the row
      // says so and carries the day it was confirmed free.
      const isRelease = Boolean(row.seen_registered);
      const today = iso(nowMs).slice(0, 10);
      record.closed_reason = isRelease ? 'released' : 'not-registered';
      db.transaction(() => {
        saveResult.run(record);
        removePending.run(row.domain, isRelease ? 'released' : 'not-registered');
        projectReleased.run({
          ...base, stage: isRelease ? 'released' : 'released-earlier', checked_at: iso(nowMs), drop_date: today, discovered_at: iso(nowMs),
        });
        if (recordDropEvent) {
          recordDropEvent({
            domain: row.domain, tld: `.${tld}`, source: SOURCE, sourceKind: 'registry-lifecycle-watch',
            sourceEventAt: `${today}T00:00:00.000Z`, releasedAt: iso(nowMs),
            registrationAvailable: true, availabilitySource: 'registry-rdap', availabilityCheckedAt: iso(nowMs),
            priorRegisteredEvidence: wasExpiring
              ? `${SOURCE}: registry record showed ${row.stage} on ${String(row.checked_at || '').slice(0, 10)}; no record on ${today}`
              : isRelease
                ? `${SOURCE}: delegated in the zone on ${row.first_seen_day}; no registry record on ${today}`
                : `${SOURCE}: recorded by DomainScout as a registered name before ${row.first_seen_day}; no registry record on ${today}`,
          });
          publishReceipt(tld, today);
        }
      })();
      return isRelease ? 'released' : 'not-registered';
    }
    // Registered and not expiring. A name that had been expiring was renewed
    // or restored: it leaves the Pending view and the watch ends. A name held
    // for another reason is looked at again while it stays out of the zone.
    const stale = row.last_seen_day < new Date(nowMs - 3 * DAY_MS).toISOString().slice(0, 10);
    if (wasExpiring || stale) {
      record.closed_at = iso(nowMs);
      record.closed_reason = wasExpiring ? 'renewed' : 'back-in-zone';
    } else {
      record.next_check_at = iso(nowMs + 14 * DAY_MS);
    }
    db.transaction(() => { saveResult.run(record); if (wasExpiring) removePending.run(row.domain, 'renewed'); })();
    return wasExpiring ? 'renewed' : STAGE_REGISTERED;
  }

  async function readRegistry(domain, lifecycle) {
    const response = await fetchImpl(`${lifecycle.rdapBase}${encodeURIComponent(domain)}`, {
      headers: { accept: 'application/rdap+json, application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 429 || response.status === 403) {
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      const error = new Error(`registry answered ${response.status}`);
      error.cooldownMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(6 * HOUR_MS, retryAfter * 1000) : 15 * 60000;
      throw error;
    }
    if (response.status === 404) return { httpStatus: 404, body: null };
    if (response.status !== 200) throw new Error(`registry answered ${response.status}`);
    return { httpStatus: 200, body: await response.json() };
  }

  function isSqliteBusyError(error) {
    return Boolean(error && (error.code === 'SQLITE_BUSY' || /database is locked/i.test(String(error.message || ''))));
  }

  // DropWatch runs on the main Express process's domains.db handle (default
  // busy_timeout = 15000ms). Cap each background write/read to 200ms so a
  // contended domains.db never freezes the HTTP event loop for 15-30s.
  const SHORT_BUSY_TIMEOUT_MS = 200;
  function withShortBusyTimeout(fn) {
    let prev = null;
    try { prev = db.pragma('busy_timeout', { simple: true }); } catch { prev = null; }
    const restore = typeof prev === 'number' && prev > SHORT_BUSY_TIMEOUT_MS;
    if (restore) {
      try { db.pragma(`busy_timeout = ${SHORT_BUSY_TIMEOUT_MS}`); } catch { /* ignore */ }
    }
    try { return fn(); }
    finally {
      if (restore) {
        try { db.pragma(`busy_timeout = ${prev}`); } catch { /* ignore */ }
      }
    }
  }

  /**
   * Work through due names for one zone for up to budgetMs. Names are taken
   * most urgent first, so a first-day backlog never delays a release check.
   */
  async function runZone(tld, { budgetMs = 50000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    const lifecycle = lifecycles[tld];
    const zone = state[tld];
    if (!lifecycle || !zone || zone.running) return { tld, skipped: true };
    zone.running = true;
    zone.lastTickAt = iso(now());
    const tally = {};
    const started = Date.now();
    try {
      while (Date.now() - started < budgetMs) {
        if (zone.cooldownUntil > now()) break;
        let rows = [];
        let busyHit = false;
        for (const priority of [PRIORITY_PENDING_DELETE, PRIORITY_DEPARTURE, PRIORITY_RECHECK, PRIORITY_SIBLING, PRIORITY_BACKLOG]) {
          try {
            // Prefer the off-thread DB read pool when available so cold B-tree reads
            // on domains.db never stall the main HTTP event loop.
            rows = typeof readQuery === 'function'
              ? await readQuery(DUE_ROWS_SQL, [tld, priority, iso(now()), 20])
              : withShortBusyTimeout(() => dueRows.all(tld, priority, iso(now()), 20));
          } catch (error) {
            if (isSqliteBusyError(error)) { busyHit = true; break; }
            throw error;
          }
          if (rows.length) break;
        }
        if (busyHit || !rows.length) break;
        // A few lookups at a time, each lane pausing between its own.
        const queue = rows.slice();
        const lane = async () => {
          while (queue.length) {
            if (Date.now() - started >= budgetMs || zone.cooldownUntil > now() || busyHit) return;
            const row = queue.shift();
            const nowMs = now();
            try {
              const answer = await readRegistry(row.domain, lifecycle);
              const result = classifyRegistryRecord(answer, lifecycle, nowMs);
              if (!result) throw new Error('unreadable registry record');
              const outcome = withShortBusyTimeout(() => apply(row, result, nowMs));
              tally[outcome] = (tally[outcome] || 0) + 1;
              zone.lastOkAt = iso(nowMs);
              zone.lastError = null;
            } catch (error) {
              if (isSqliteBusyError(error)) {
                // Never double-block the main thread by writing saveFailure
                // into the same locked database, and never penalize the domain's
                // retry backoff for a local DB lock; yield until the next tick.
                busyHit = true;
                zone.lastError = `${row.domain}: ${error.message}`;
                tally.busy = (tally.busy || 0) + 1;
                return;
              }
              if (error.cooldownMs) zone.cooldownUntil = nowMs + error.cooldownMs;
              zone.lastError = `${row.domain}: ${error.message}`;
              const failures = (row.failures || 0) + 1;
              try {
                withShortBusyTimeout(() => saveFailure.run({
                  domain: row.domain, checked_at: iso(nowMs), error: String(error.message || error).slice(0, 200),
                  next_check_at: iso(nowMs + Math.min(DAY_MS, 5 * 60000 * 2 ** Math.min(failures, 8))),
                }));
              } catch (saveErr) {
                if (isSqliteBusyError(saveErr)) {
                  busyHit = true;
                  tally.busy = (tally.busy || 0) + 1;
                  return;
                }
                throw saveErr;
              }
              tally.failed = (tally.failed || 0) + 1;
            }
            zone.lastCheckAt = iso(nowMs);
            zone.checkedThisProcess += 1;
            await sleep(lifecycle.minIntervalMs);
          }
        };
        await Promise.all(Array.from({ length: Math.max(1, lifecycle.concurrency || 1) }, lane));
        if (busyHit) break;
      }
    } finally {
      zone.running = false;
    }
    return { tld, ...tally };
  }

  // Once per observed zone day: names whose label is live in another observed
  // zone are moved to the front of the backlog and their sibling fact recorded.
  const siblingRuns = new Map();
  function startSiblingMarks() {
    if (!markSiblings) return;
    for (const tld of zones) {
      if (siblingRuns.has(tld) || (state[tld].siblingsRetryAt || 0) > now()) continue;
      const day = db.prepare("SELECT MAX(day) AS day FROM registry_drop_watch_files WHERE tld = ? AND file <> 'siblings'").get(tld)?.day;
      if (!day || fileDone.get(tld, day, 'siblings')) continue;
      const run = Promise.resolve()
        .then(() => markSiblings({ tld, day, backlogPriority: PRIORITY_BACKLOG, siblingPriority: PRIORITY_SIBLING }))
        .then((result) => {
          markFile.run(tld, day, 'siblings', Number(result?.matched) || 0, iso(now()));
          state[tld].siblings = { day, at: iso(now()), ...result };
        })
        .catch((error) => {
          state[tld].siblings = { day, at: iso(now()), error: error.message };
          state[tld].siblingsRetryAt = now() + 30 * 60000;
          log.error?.(`[DropWatch] .${tld} sibling marks failed: ${error.message}`);
        })
        .finally(() => { siblingRuns.delete(tld); });
      siblingRuns.set(tld, run);
    }
  }
  const siblingsSettled = () => Promise.all([...siblingRuns.values()]);

  async function tick(options) {
    await ingestRecent();
    startSiblingMarks();
    const results = await Promise.all(zones.map(tld => runZone(tld, options)));
    let zoneHealth = null;
    try {
      zoneHealth = typeof readQuery === 'function' ? await computeHealthAsync() : computeHealth();
      healthCache = { at: now(), value: zoneHealth };
    } catch (_) {}
    try { publishCoverage({ zoneHealth, allowSyncHealth: typeof readQuery !== 'function' }); }
    catch (error) { log.error?.(`[DropWatch] coverage could not be published: ${error.message}`); }
    return results;
  }

  // /api/health is read often; when readQuery is provided, health counts run
  // off the main thread in a read-only SQLite worker so /api/health never
  // stalls interactive HTTP requests for 15-25s on cold disk scans.
  let healthCache = null;
  let healthRefreshInFlight = false;
  function health({ nonBlocking = false } = {}) {
    if (healthCache && now() - healthCache.at < 60000) return healthCache.value;
    if (nonBlocking) {
      if (!healthRefreshInFlight) {
        healthRefreshInFlight = true;
        if (typeof readQuery === 'function') {
          computeHealthAsync()
            .then(value => { healthCache = { at: now(), value }; })
            .catch(() => {})
            .finally(() => { healthRefreshInFlight = false; });
        } else {
          const timer = setTimeout(() => {
            try { healthCache = { at: now(), value: computeHealth() }; } catch (_) {}
            finally { healthRefreshInFlight = false; }
          }, 0);
          timer.unref?.();
        }
      }
      return healthCache ? healthCache.value : { ok: true, pending: true, zones: {} };
    }
    const value = computeHealth();
    healthCache = { at: now(), value };
    return value;
  }

  const HEALTH_STAGE_SQL = `
    SELECT stage,
           COUNT(*) AS total,
           SUM(CASE WHEN next_check_at <= @nowIso AND priority < @backlogPriority THEN 1 ELSE 0 END) AS due_total,
           MIN(CASE WHEN next_check_at <= @nowIso AND priority < @backlogPriority THEN next_check_at END) AS due_oldest,
           SUM(CASE WHEN next_check_at <= @nowIso AND priority = @backlogPriority THEN 1 ELSE 0 END) AS backlog_total,
           SUM(CASE WHEN next_check_at <= @nowIso AND priority = @siblingPriority THEN 1 ELSE 0 END) AS sibling_total
    FROM registry_drop_watch
    WHERE tld = @tld AND closed_at IS NULL
    GROUP BY stage
  `;
  const HEALTH_RELEASED_SQL = `
    SELECT COUNT(*) AS total
    FROM registry_drop_watch
    WHERE tld = @tld AND closed_reason = 'released' AND closed_at >= @sinceIso
  `;
  const HEALTH_LAST_FILE_SQL = `
    SELECT day, MAX(ingested_at) AS at
    FROM registry_drop_watch_files
    WHERE tld = @tld
    GROUP BY day
    ORDER BY day DESC
    LIMIT 1
  `;

  function buildZoneHealth(tld, stageRows, releasedRow, lastFile) {
    const stages = {};
    let dueTotal = 0;
    let dueOldest = null;
    let backlogTotal = 0;
    let siblingTotal = 0;
    for (const row of stageRows || []) {
      stages[row.stage] = row.total;
      dueTotal += Number(row.due_total || 0);
      backlogTotal += Number(row.backlog_total || 0);
      siblingTotal += Number(row.sibling_total || 0);
      if (row.due_oldest && (!dueOldest || row.due_oldest < dueOldest)) dueOldest = row.due_oldest;
    }
    const due = { total: dueTotal, oldest: dueOldest };
    const released = { total: Number(releasedRow?.total || 0) };
    const zone = state[tld];
    const lateMs = due.oldest ? now() - Date.parse(due.oldest) : 0;
    const zoneDayLate = !lastFile || lastFile.day < new Date(now() - 2 * DAY_MS).toISOString().slice(0, 10);
    // Urgent names (release checks, fresh departures, rechecks) more than six
    // hours overdue, or no zone day read for two days, is a lane that is down.
    const ok = lateMs <= 6 * HOUR_MS && !zoneDayLate;
    return {
      ok,
      reason: ok ? null : (zoneDayLate ? `no observed .${tld} day read since ${lastFile?.day || 'ever'}` : `${due.total} checks overdue, oldest by ${Math.round(lateMs / HOUR_MS)} h`),
      watching: stages,
      releasedLast7Days: released.total,
      dueNow: due.total,
      firstLookBacklog: backlogTotal + siblingTotal,
      firstLookSiblingsFirst: siblingTotal,
      siblings: state[tld].siblings || null,
      lastZoneDay: lastFile?.day || null,
      lastCheckAt: zone.lastCheckAt,
      lastError: zone.lastError,
      cooldownUntil: zone.cooldownUntil > now() ? iso(zone.cooldownUntil) : null,
      running: zone.running,
    };
  }

  function computeHealth() {
    const nowIso = iso(now());
    const sinceIso = iso(now() - 7 * DAY_MS);
    const out = {};
    for (const tld of zones) {
      const stageRows = db.prepare(HEALTH_STAGE_SQL).all({
        nowIso, backlogPriority: PRIORITY_BACKLOG, siblingPriority: PRIORITY_SIBLING, tld,
      });
      const released = db.prepare(HEALTH_RELEASED_SQL).get({ tld, sinceIso });
      const lastFile = db.prepare(HEALTH_LAST_FILE_SQL).get({ tld });
      out[tld] = buildZoneHealth(tld, stageRows, released, lastFile);
    }
    return { ok: Object.values(out).every(zone => zone.ok), zones: out };
  }

  async function computeHealthAsync() {
    if (typeof readQuery !== 'function') return computeHealth();
    const nowIso = iso(now());
    const sinceIso = iso(now() - 7 * DAY_MS);
    const out = {};
    for (const tld of zones) {
      const stageRows = await readQuery(HEALTH_STAGE_SQL, {
        nowIso, backlogPriority: PRIORITY_BACKLOG, siblingPriority: PRIORITY_SIBLING, tld,
      });
      const releasedRows = await readQuery(HEALTH_RELEASED_SQL, { tld, sinceIso });
      const lastFileRows = await readQuery(HEALTH_LAST_FILE_SQL, { tld });
      out[tld] = buildZoneHealth(tld, stageRows, releasedRows?.[0], lastFileRows?.[0]);
    }
    return { ok: Object.values(out).every(zone => zone.ok), zones: out };
  }

  return { zones, ingestFile, ingestRecent, runZone, tick, health, computeHealth, publishCoverage, siblingsSettled };
}

module.exports = {
  LIFECYCLES, SOURCE,
  STAGE_EXPIRED, STAGE_REDEMPTION, STAGE_PENDING_DELETE, STAGE_RELEASED, STAGE_REGISTERED,
  watchedZones, classifyRegistryRecord, nextCheck, ensureSchema, createRegistryDropWatch,
};
