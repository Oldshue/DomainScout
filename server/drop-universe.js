'use strict';

const db = require('./db');

function normalizeTld(value) {
  const clean = String(value || '').trim().toLowerCase().replace(/^\.+/, '');
  return clean ? `.${clean}` : '';
}

function normalizeTlds(values) {
  const source = Array.isArray(values) ? values : String(values || '').split(',');
  return [...new Set(source.map(normalizeTld).filter(Boolean))];
}

function utcDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('invalid coverage date');
  return date.toISOString().slice(0, 10);
}

// "Last N days" is N calendar dates including today. The previous implementation
// subtracted N and included today, which silently returned N+1 dates.
function coverageDates(days, now = new Date()) {
  const count = Math.min(365, Math.max(1, parseInt(days, 10) || 30));
  const anchor = new Date(`${utcDate(now)}T00:00:00.000Z`);
  const dates = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    dates.push(new Date(anchor.getTime() - offset * 86400000).toISOString().slice(0, 10));
  }
  return dates;
}

function catalogTlds() {
  return db.prepare(`
    SELECT DISTINCT tld
    FROM drop_source_catalog
    WHERE enabled = 1
    ORDER BY tld
  `).all().map(row => row.tld);
}

function sourceRowsForTlds(tlds) {
  if (!tlds.length) return [];
  const placeholders = tlds.map(() => '?').join(',');
  return db.prepare(`
    SELECT tld, source, coverage_started_on
    FROM drop_source_catalog
    WHERE enabled = 1 AND tld IN (${placeholders})
    ORDER BY tld, source
  `).all(...tlds);
}

function sourceStatusRows(sources) {
  const selected = [...new Set((sources || []).map(row => String(row.source || row).trim()).filter(Boolean))];
  if (!selected.length) return [];
  const placeholders = selected.map(() => '?').join(',');
  return db.prepare(`
    SELECT source, provider, last_update, available_from, checked_at, status, error
    FROM drop_source_status
    WHERE source IN (${placeholders})
    ORDER BY source
  `).all(...selected);
}

function coverageRows(tlds, dates) {
  if (!tlds.length || !dates.length) return [];
  const tldPlaceholders = tlds.map(() => '?').join(',');
  const datePlaceholders = dates.map(() => '?').join(',');
  return db.prepare(`
    SELECT tld, coverage_date, source, status, observed_count,
           available_count, unavailable_count, unknown_count, completed_at, error
    FROM drop_source_coverage
    WHERE tld IN (${tldPlaceholders})
      AND coverage_date IN (${datePlaceholders})
    ORDER BY coverage_date, tld, source
  `).all(...tlds, ...dates);
}

function eventCoverageCounts(tlds, dates) {
  if (!tlds.length || !dates.length) return new Map();
  const tldPlaceholders = tlds.map(() => '?').join(',');
  const datePlaceholders = dates.map(() => '?').join(',');
  // Reads the trigger-maintained aggregate (see db.js drop_event_daily_counts)
  // instead of grouping the ~7M-row drop_events table per call — that scan ran
  // ~73s cold for .com, synchronously on the main thread, per config-status
  // poll and per expired page gate.
  const rows = db.prepare(`
    SELECT tld, coverage_date, source,
           observed_count, available_count, unavailable_count, unknown_count
    FROM drop_event_daily_counts
    WHERE tld IN (${tldPlaceholders})
      AND coverage_date IN (${datePlaceholders})
  `).all(...tlds, ...dates);
  return new Map(rows.map(row => [`${row.tld}|${row.coverage_date}|${row.source}`, {
    observed: Number(row.observed_count || 0),
    available: Number(row.available_count || 0),
    unavailable: Number(row.unavailable_count || 0),
    unknown: Number(row.unknown_count || 0),
  }]));
}

const COVERAGE_CACHE_TTL_MS = 180_000;
const _coverageCache = new Map();

function invalidateExpiredUniverseCoverageCache() {
  _coverageCache.clear();
}

function getExpiredUniverseCoverage(options = {}) {
  const { days = 30, tlds, maxStatusAgeHours } = options;
  const hasExplicitNow = Object.prototype.hasOwnProperty.call(options, 'now') && options.now !== undefined;
  const now = hasExplicitNow ? options.now : new Date();
  const requested = normalizeTlds(tlds);
  const statusMaxAgeHours = Math.min(168, Math.max(
    1,
    Number(maxStatusAgeHours ?? process.env.DOMAINSCOUT_DROP_FEED_STATUS_MAX_AGE_HOURS ?? 36) || 36
  ));
  const cacheKey = !hasExplicitNow
    ? `${parseInt(days, 10) || 30}|${requested.join(',')}|${statusMaxAgeHours}`
    : null;
  if (cacheKey) {
    const cached = _coverageCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < COVERAGE_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  const selectedTlds = requested.length ? requested : catalogTlds();
  const sources = sourceRowsForTlds(selectedTlds);
  const sourcesByTld = new Map();
  for (const row of sources) {
    if (!sourcesByTld.has(row.tld)) sourcesByTld.set(row.tld, []);
    sourcesByTld.get(row.tld).push(row);
  }
  const statuses = sourceStatusRows(sources);
  const statusBySource = new Map(statuses.map(row => [row.source, row]));
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const usableStatus = row => {
    if (!row || row.status !== 'ok' || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.last_update || ''))) return false;
    const checkedMs = new Date(row.checked_at).getTime();
    return Number.isFinite(checkedMs) && Number.isFinite(nowMs) && (nowMs - checkedMs) <= statusMaxAgeHours * 3_600_000;
  };
  const latestByTld = new Map();
  for (const tld of selectedTlds) {
    const latest = (sourcesByTld.get(tld) || [])
      .map(source => statusBySource.get(source.source))
      .filter(usableStatus)
      .map(status => status.last_update)
      .sort()
      .at(-1);
    if (latest) latestByTld.set(tld, latest);
  }
  const windowEnd = selectedTlds.length > 0 && latestByTld.size === selectedTlds.length
    ? [...latestByTld.values()].sort()[0]
    : utcDate(now);
  const dates = coverageDates(days, new Date(`${windowEnd}T00:00:00.000Z`));
  const rows = coverageRows(selectedTlds, dates);
  const eventCounts = eventCoverageCounts(selectedTlds, dates);
  const completeKeys = new Set(rows.filter(row => {
    const observed = Number(row.observed_count || 0);
    const accounted = Number(row.available_count || 0) + Number(row.unavailable_count || 0);
    const key = `${row.tld}|${row.coverage_date}|${row.source}`;
    const persisted = eventCounts.get(key) || { observed: 0, available: 0, unavailable: 0, unknown: 0 };
    return row.status === 'complete'
      && Number(row.unknown_count || 0) === 0
      && accounted === observed
      && persisted.observed === observed
      // Availability can legitimately flip after the receipt was written when
      // somebody registers a dropped name. What must remain invariant is that
      // every observed event is still decisively accounted for (never unknown).
      && persisted.available + persisted.unavailable === persisted.observed
      && persisted.unknown === 0;
  }).map(row => `${row.tld}|${row.coverage_date}|${row.source}`));

  const missingSourceTlds = selectedTlds.filter(tld => !sourcesByTld.has(tld));
  const staleStatusTlds = selectedTlds.filter(tld => !latestByTld.has(tld));
  const missingDays = [];
  // A source that began inside the window covers the window from the day it
  // began: the days before it hold no drop of that extension to show, so they
  // are not counted as missing. The answer names each such extension and the
  // day its coverage starts. Every day from there on must still be complete.
  const partialWindowTlds = [];
  for (const tld of selectedTlds) {
    const adapters = sourcesByTld.get(tld) || [];
    const starts = adapters.map(source => source.coverage_started_on).filter(Boolean).sort();
    const coveredFrom = adapters.length && starts.length === adapters.length && starts[0] <= dates[dates.length - 1]
      ? starts[0] : null;
    if (coveredFrom && coveredFrom > dates[0]) partialWindowTlds.push({ tld, coveredFrom });
    for (const date of dates) {
      if (coveredFrom && date < coveredFrom) continue;
      const covered = adapters.some(source => {
        if (source.coverage_started_on && date < source.coverage_started_on) return false;
        return completeKeys.has(`${tld}|${date}|${source.source}`);
      });
      if (!covered) missingDays.push({ tld, date });
    }
  }

  let reason = null;
  if (!requested.length && selectedTlds.length === 0) {
    reason = 'No authoritative drop source is connected to DomainScout.';
  } else if (missingSourceTlds.length) {
    reason = `No authoritative drop source is connected for ${missingSourceTlds.join(', ')}.`;
  } else if (staleStatusTlds.length) {
    reason = `Authoritative drop-feed freshness is missing or stale for ${staleStatusTlds.join(', ')}.`;
  } else if (missingDays.length) {
    reason = `Authoritative daily drop coverage is missing for ${missingDays.length} requested TLD/day slice${missingDays.length === 1 ? '' : 's'}.`;
  }

  const totals = rows.reduce((acc, row) => {
    acc.observed += Number(row.observed_count || 0);
    acc.available += Number(row.available_count || 0);
    acc.unavailable += Number(row.unavailable_count || 0);
    acc.unknown += Number(row.unknown_count || 0);
    return acc;
  }, { observed: 0, available: 0, unavailable: 0, unknown: 0 });

  const result = {
    complete: selectedTlds.length > 0 && missingSourceTlds.length === 0 && staleStatusTlds.length === 0 && missingDays.length === 0,
    failClosed: true,
    days: dates.length,
    windowStart: dates[0],
    windowEnd,
    requestedTlds: requested,
    selectedTlds,
    missingSourceTlds,
    staleStatusTlds,
    missingDayCount: missingDays.length,
    missingDays: missingDays.slice(0, 250),
    partialWindowTlds,
    sourceCount: sources.length,
    sources: sources.slice(0, 250),
    sourceStatuses: statuses.slice(0, 250),
    statusMaxAgeHours,
    receiptCount: rows.length,
    receipts: rows.slice(0, 250),
    totals,
    reason,
  };
  if (cacheKey) {
    if (_coverageCache.size >= 64) _coverageCache.clear();
    _coverageCache.set(cacheKey, { ts: Date.now(), value: result });
  }
  return result;
}

/** Per-day counts of one source's drop events for one extension, from the trigger-kept daily totals. */
function dropEventDayCounts({ tld, source, from = null } = {}) {
  return db.prepare(`
    SELECT coverage_date AS date, observed_count AS observed, available_count AS available,
           unavailable_count AS unavailable, unknown_count AS unknown
    FROM drop_event_daily_counts
    WHERE tld = ? AND source = ? AND coverage_date >= ?
    ORDER BY coverage_date
  `).all(normalizeTld(tld), String(source || '').trim(), from ? utcDate(from) : '0000-00-00');
}

function strictExpiredWhere(window = 30, prefix = '') {
  const p = prefix ? `${prefix}.` : 'domains.';
  const explicit = window && typeof window === 'object' && window.windowStart && window.windowEnd;
  const count = Math.min(365, Math.max(1, parseInt(window, 10) || 30));
  const cutoff = explicit ? `'${utcDate(window.windowStart)}'` : `date('now','-${count - 1} days')`;
  const through = explicit ? `'${utcDate(window.windowEnd)}'` : `date('now')`;
  return `(
    ${p}stream = 'just-dropped'
    AND ${p}registration_available = 1
    AND EXISTS (
      SELECT 1
      FROM drop_events drop_event
      WHERE drop_event.domain = ${p}domain
        AND drop_event.released_at IS NOT NULL
        AND drop_event.registration_available = 1
        AND SUBSTR(drop_event.source_event_at, 1, 10) >= ${cutoff}
        AND SUBSTR(drop_event.source_event_at, 1, 10) <= ${through}
    )
  )`;
}

const upsertCatalog = db.prepare(`
  INSERT INTO drop_source_catalog (tld, source, source_kind, enabled, coverage_started_on, metadata_json, updated_at)
  VALUES (@tld, @source, @source_kind, @enabled, @coverage_started_on, @metadata_json, datetime('now'))
  ON CONFLICT(tld, source) DO UPDATE SET
    source_kind = excluded.source_kind,
    enabled = excluded.enabled,
    coverage_started_on = CASE
      WHEN drop_source_catalog.coverage_started_on IS NULL THEN excluded.coverage_started_on
      WHEN excluded.coverage_started_on IS NULL THEN drop_source_catalog.coverage_started_on
      WHEN excluded.coverage_started_on < drop_source_catalog.coverage_started_on THEN excluded.coverage_started_on
      ELSE drop_source_catalog.coverage_started_on
    END,
    metadata_json = excluded.metadata_json,
    updated_at = datetime('now')
`);

const upsertSourceStatus = db.prepare(`
  INSERT INTO drop_source_status (
    source, provider, last_update, available_from, checked_at, status, error
  ) VALUES (
    @source, @provider, @last_update, @available_from, @checked_at, @status, @error
  )
  ON CONFLICT(source) DO UPDATE SET
    provider = excluded.provider,
    last_update = excluded.last_update,
    available_from = excluded.available_from,
    checked_at = excluded.checked_at,
    status = excluded.status,
    error = excluded.error
`);

function recordDropSourceStatus({
  source, provider, lastUpdate = null, availableFrom = null,
  checkedAt = new Date().toISOString(), status = 'ok', error = null,
}) {
  if (!source || !provider) throw new Error('source and provider are required');
  invalidateExpiredUniverseCoverageCache();
  return upsertSourceStatus.run({
    source: String(source).trim(),
    provider: String(provider).trim(),
    last_update: lastUpdate ? utcDate(lastUpdate) : null,
    available_from: availableFrom ? utcDate(availableFrom) : null,
    checked_at: new Date(checkedAt).toISOString(),
    status: String(status || 'ok'),
    error,
  });
}

function getDropSourceStatus(source) {
  return db.prepare(`
    SELECT source, provider, last_update, available_from, checked_at, status, error
    FROM drop_source_status WHERE source = ?
  `).get(String(source || '').trim()) || null;
}

function registerDropSource({ tld, source, sourceKind, enabled = true, coverageStartedOn = null, metadata = null }) {
  invalidateExpiredUniverseCoverageCache();
  return upsertCatalog.run({
    tld: normalizeTld(tld),
    source: String(source || '').trim(),
    source_kind: String(sourceKind || 'deleted-domain-feed').trim(),
    enabled: enabled ? 1 : 0,
    coverage_started_on: coverageStartedOn ? utcDate(coverageStartedOn) : null,
    metadata_json: metadata == null ? null : JSON.stringify(metadata),
  });
}

const upsertCoverage = db.prepare(`
  INSERT INTO drop_source_coverage (
    tld, coverage_date, source, status, observed_count,
    available_count, unavailable_count, unknown_count, completed_at, error
  ) VALUES (
    @tld, @coverage_date, @source, @status, @observed_count,
    @available_count, @unavailable_count, @unknown_count, @completed_at, @error
  )
  ON CONFLICT(tld, coverage_date, source) DO UPDATE SET
    status = excluded.status,
    observed_count = excluded.observed_count,
    available_count = excluded.available_count,
    unavailable_count = excluded.unavailable_count,
    unknown_count = excluded.unknown_count,
    completed_at = excluded.completed_at,
    error = excluded.error
`);

function recordCoverageReceipt({
  tld, date, source, status = 'complete', observed = 0,
  available = 0, unavailable = 0, unknown = 0, completedAt = new Date().toISOString(), error = null,
}) {
  invalidateExpiredUniverseCoverageCache();
  return upsertCoverage.run({
    tld: normalizeTld(tld),
    coverage_date: utcDate(date),
    source: String(source || '').trim(),
    status,
    observed_count: Number(observed || 0),
    available_count: Number(available || 0),
    unavailable_count: Number(unavailable || 0),
    unknown_count: Number(unknown || 0),
    completed_at: completedAt,
    error,
  });
}

const upsertDropEvent = db.prepare(`
  INSERT INTO drop_events (
    domain, base_name, tld, source, source_kind,
    source_event_at, prior_registered_evidence, released_at,
    registration_available, availability_source, availability_checked_at, observed_at
  ) VALUES (
    @domain, @base_name, @tld, @source, @source_kind,
    @source_event_at, @prior_registered_evidence, @released_at,
    @registration_available, @availability_source, @availability_checked_at, @observed_at
  )
  ON CONFLICT(domain, source, source_event_at) DO UPDATE SET
    prior_registered_evidence = excluded.prior_registered_evidence,
    released_at = COALESCE(drop_events.released_at, excluded.released_at),
    registration_available = COALESCE(excluded.registration_available, drop_events.registration_available),
    availability_source = COALESCE(excluded.availability_source, drop_events.availability_source),
    availability_checked_at = COALESCE(excluded.availability_checked_at, drop_events.availability_checked_at),
    observed_at = excluded.observed_at
`);

function recordDropEvent({
  domain, tld, source, sourceKind = 'deleted-domain-feed', sourceEventAt,
  priorRegisteredEvidence, releasedAt, registrationAvailable = null, availabilitySource = null,
  availabilityCheckedAt = null, observedAt = new Date().toISOString(),
}) {
  const normalizedDomain = String(domain || '').trim().toLowerCase();
  const normalizedTld = normalizeTld(tld || normalizedDomain.slice(normalizedDomain.lastIndexOf('.')));
  const baseName = normalizedDomain.endsWith(normalizedTld)
    ? normalizedDomain.slice(0, -normalizedTld.length)
    : normalizedDomain.slice(0, normalizedDomain.lastIndexOf('.'));
  if (!normalizedDomain || !baseName || !normalizedTld || !source || !sourceEventAt) {
    throw new Error('domain, tld, source, and sourceEventAt are required');
  }
  if (registrationAvailable == null || process.env.NODE_ENV === 'test') {
    invalidateExpiredUniverseCoverageCache();
  }
  return upsertDropEvent.run({
    domain: normalizedDomain,
    base_name: baseName,
    tld: normalizedTld,
    source: String(source),
    source_kind: String(sourceKind),
    source_event_at: new Date(sourceEventAt).toISOString(),
    prior_registered_evidence: String(priorRegisteredEvidence || sourceKind),
    released_at: releasedAt ? new Date(releasedAt).toISOString() : null,
    registration_available: registrationAvailable == null ? null : Number(Boolean(registrationAvailable)),
    availability_source: availabilitySource,
    availability_checked_at: availabilityCheckedAt,
    observed_at: observedAt,
  });
}

const updateDropAvailability = db.prepare(`
  UPDATE drop_events SET
    released_at = COALESCE(released_at, source_event_at),
    registration_available = @registration_available,
    availability_source = @availability_source,
    availability_checked_at = @availability_checked_at,
    observed_at = @availability_checked_at
  WHERE domain = @domain
    AND source_event_at = (
      SELECT MAX(candidate.source_event_at)
      FROM drop_events candidate
      WHERE candidate.domain = @domain
        AND candidate.prior_registered_evidence IS NOT NULL
    )
`);

function recordDropAvailability({
  domain, registrationAvailable, availabilitySource = null,
  availabilityCheckedAt = new Date().toISOString(),
}) {
  // Decisive availability updates (true/false) do not invalidate coverage
  // receipts because observed == available + unavailable remains invariant;
  // avoid clearing the 30s coverage cache on every per-domain check.
  if (registrationAvailable == null || process.env.NODE_ENV === 'test') {
    invalidateExpiredUniverseCoverageCache();
  }
  return updateDropAvailability.run({
    domain: String(domain || '').trim().toLowerCase(),
    registration_available: registrationAvailable == null ? null : Number(Boolean(registrationAvailable)),
    availability_source: availabilitySource,
    availability_checked_at: availabilityCheckedAt,
  });
}

function hasDropEvent(domain) {
  return Boolean(db.prepare(`
    SELECT 1 FROM drop_events
    WHERE domain = ? AND prior_registered_evidence IS NOT NULL
    LIMIT 1
  `).get(String(domain || '').trim().toLowerCase()));
}

module.exports = {
  coverageDates,
  dropEventDayCounts,
  getExpiredUniverseCoverage,
  getDropSourceStatus,
  hasDropEvent,
  invalidateExpiredUniverseCoverageCache,
  normalizeTld,
  normalizeTlds,
  recordCoverageReceipt,
  recordDropAvailability,
  recordDropEvent,
  recordDropSourceStatus,
  registerDropSource,
  strictExpiredWhere,
};
