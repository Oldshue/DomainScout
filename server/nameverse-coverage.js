'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
function envInt(name, fallback, min) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? value : fallback;
}
// Label-level receipt TTL. A verified per-extension result (positive or negative)
// is reused by every list and view for this long; the same label seen in auctions,
// research and taken-in is never re-probed within the TTL. Configurable via env.
const DEFAULT_MAX_AGE_MS = envInt('DOMAINSCOUT_RECEIPT_TTL_MS', 7 * DAY_MS, 60 * 1000);
const schemaReadyDatabases = new WeakSet();

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function normalizeBaseName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
}

function normalizeUniverse(universe) {
  const tlds = [...new Set((universe?.tlds || [])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean)
    .map(tld => tld.startsWith('.') ? tld : `.${tld}`)
  )].sort();
  const id = String(universe?.id || universe?.identity || universe?.source || '').trim();
  const version = String(universe?.version || universe?.hash || '').trim();
  return {
    ...universe,
    id,
    version,
    tlds,
    count: tlds.length,
    authoritative: universe?.authoritative === true,
  };
}

// ── Per-extension check times, stored compactly ─────────────────────────────
// A label's results arrive in a few "waves" (zone seeds now, DNS now, a retry
// later). Each wave is one bitmap over the pinned universe's sorted tld list,
// keyed by its epoch-ms timestamp: ~250 bytes per label instead of one row per
// (label, extension). Decoding needs the same universe version the row is pinned
// to, which every reader already requires.
function encodeCheckedWaves(checkedAtByTld, universeTlds) {
  const index = new Map(universeTlds.map((tld, i) => [tld, i]));
  const buffers = new Map();
  const bytes = Math.ceil(universeTlds.length / 8);
  for (const [tld, ms] of checkedAtByTld) {
    const i = index.get(tld);
    if (i === undefined || !Number.isFinite(ms)) continue;
    const key = String(Math.floor(ms));
    let buf = buffers.get(key);
    if (!buf) { buf = Buffer.alloc(bytes); buffers.set(key, buf); }
    buf[i >> 3] |= 1 << (i & 7);
  }
  const out = {};
  for (const [key, buf] of buffers) out[key] = buf.toString('base64');
  return JSON.stringify(out);
}

function decodeCheckedWaves(json, universeTlds) {
  const map = new Map();
  const parsed = parseJson(json, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [key, b64] of Object.entries(parsed)) {
    const ms = Number(key);
    if (!Number.isFinite(ms)) continue;
    const buf = Buffer.from(String(b64 || ''), 'base64');
    for (let i = 0; i < universeTlds.length; i += 1) {
      if (!(buf[i >> 3] & (1 << (i & 7)))) continue;
      const prev = map.get(universeTlds[i]);
      if (prev === undefined || ms > prev) map.set(universeTlds[i], ms);
    }
  }
  return map;
}

function ensureNameverseCoverageSchema(database) {
  if (schemaReadyDatabases.has(database)) return;
  const columns = new Set(database.prepare('PRAGMA table_info(tld_check_cache)').all().map(column => column.name));
  const additions = [
    ['universe_id', 'TEXT'],
    ['universe_version', 'TEXT'],
    ['checked_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['total_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['completed_at', 'TEXT'],
    ['coverage_status', "TEXT NOT NULL DEFAULT 'partial'"],
    ['evidence_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['failures_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['checked_waves_json', "TEXT NOT NULL DEFAULT '{}'"],
  ];
  let migratedLegacyRows = false;
  for (const [name, definition] of additions) {
    if (columns.has(name)) continue;
    database.exec(`ALTER TABLE tld_check_cache ADD COLUMN ${name} ${definition}`);
    if (name === 'coverage_status') migratedLegacyRows = true;
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS nameverse_check_progress (
      base_name        TEXT PRIMARY KEY,
      universe_id      TEXT NOT NULL,
      universe_version TEXT NOT NULL,
      total_count      INTEGER NOT NULL,
      checked_json     TEXT NOT NULL DEFAULT '[]',
      evidence_json    TEXT NOT NULL DEFAULT '[]',
      failures_json    TEXT NOT NULL DEFAULT '[]',
      started_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_nameverse_progress_updated
      ON nameverse_check_progress(updated_at, base_name);
    CREATE TABLE IF NOT EXISTS tld_work_queue (
      base_name TEXT PRIMARY KEY,
      ord INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tld_work_queue_ord ON tld_work_queue(ord);
  `);
  const queueColumns = new Set(database.prepare('PRAGMA table_info(tld_work_queue)').all().map(column => column.name));
  if (!queueColumns.has('next_attempt_at')) database.exec('ALTER TABLE tld_work_queue ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0');
  const progressColumns = new Set(database.prepare('PRAGMA table_info(nameverse_check_progress)').all().map(column => column.name));
  if (!progressColumns.has('checked_waves_json')) {
    database.exec(`ALTER TABLE nameverse_check_progress ADD COLUMN checked_waves_json TEXT NOT NULL DEFAULT '{}'`);
  }

  if (migratedLegacyRows) {
    database.prepare(`
      UPDATE tld_check_cache
      SET coverage_status = 'partial',
          checked_count = CASE WHEN checked_count > 0 THEN checked_count ELSE 0 END,
          total_count = CASE WHEN total_count > 0 THEN total_count ELSE all_count END,
          completed_at = NULL,
          evidence_json = CASE WHEN evidence_json IS NULL OR evidence_json = '' THEN '[]' ELSE evidence_json END,
          failures_json = CASE WHEN failures_json IS NULL OR failures_json = '' THEN '[]' ELSE failures_json END
      WHERE universe_id IS NULL OR universe_version IS NULL
    `).run();
    try {
      database.exec(`
        UPDATE domains
        SET tlds_taken = NULL, tlds_checked_at = NULL
        WHERE base_name IN (SELECT base_name FROM tld_check_cache WHERE coverage_status != 'complete')
      `);
    } catch { /* tests may provide only the cache table */ }
  }
  schemaReadyDatabases.add(database);
}

function rowToCoverageReceipt(row) {
  if (!row) return null;
  const evidence = parseJson(row.evidence_json, []);
  const legacyTaken = parseJson(row.taken_json, []);
  const positives = Array.isArray(evidence) && evidence.length
    ? evidence
    : (Array.isArray(legacyTaken) ? legacyTaken.map(tld => ({
        tld, status: 'taken', source: 'legacy-cache', checkedAt: row.checked_at || null,
      })) : []);
  const failures = parseJson(row.failures_json, []);
  return {
    baseName: row.base_name,
    universeId: row.universe_id || null,
    universeVersion: row.universe_version || null,
    checkedCount: Number(row.checked_count || 0),
    totalCount: Number(row.total_count || row.all_count || 0),
    completedAt: row.completed_at || null,
    status: ['complete', 'partial', 'stale'].includes(row.coverage_status) ? row.coverage_status : 'partial',
    count: Number(row.count || positives.length || 0),
    positives,
    failures: Array.isArray(failures) ? failures : [],
    checkedAt: row.checked_at || null,
  };
}

function evaluateCoverageReceipt(rowOrReceipt, universeInput, options = {}) {
  const universe = normalizeUniverse(universeInput);
  const receipt = rowOrReceipt && Object.prototype.hasOwnProperty.call(rowOrReceipt, 'universeId')
    ? rowOrReceipt
    : rowToCoverageReceipt(rowOrReceipt);
  if (!receipt) return { status: 'partial', current: false, complete: false, receipt: null };
  const maxAgeMs = Number(options.maxAgeMs || DEFAULT_MAX_AGE_MS);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Number(options.now || Date.now());
  const completedMs = receipt.completedAt ? new Date(receipt.completedAt).getTime() : NaN;
  const structurallyComplete = receipt.status === 'complete' &&
    receipt.universeId === universe.id &&
    receipt.universeVersion === universe.version &&
    receipt.checkedCount === universe.count &&
    receipt.totalCount === universe.count &&
    receipt.failures.length === 0 &&
    Number.isFinite(completedMs);
  const current = structurallyComplete && completedMs <= nowMs && nowMs - completedMs <= maxAgeMs;
  const status = current
    ? 'complete'
    : (receipt.status === 'complete' || receipt.status === 'stale' ? 'stale' : 'partial');
  return { status, current, complete: current, receipt: { ...receipt, status } };
}

function projectCoverageReceipt(row, universe, options = {}) {
  const evaluated = evaluateCoverageReceipt(row, universe, options);
  const receipt = evaluated.receipt;
  const lowerBound = receipt ? Math.max(0, Number(receipt.count || receipt.positives.length || 0)) : 0;
  return {
    extensions: evaluated.complete ? lowerBound : null,
    extensionsLowerBound: evaluated.complete ? null : (lowerBound > 0 ? lowerBound : null),
    extensionsLabel: evaluated.complete ? String(lowerBound) : (lowerBound > 0 ? `At least ${lowerBound} (not verified)` : 'Not verified'),
    verified: evaluated.complete,
    receipt,
  };
}

function enqueueNameverseRefresh(database, baseName, ord = -1) {
  ensureNameverseCoverageSchema(database);
  const clean = normalizeBaseName(baseName);
  if (!clean) return false;
  return database.prepare(`
    INSERT INTO tld_work_queue (base_name, ord) VALUES (?, ?)
    ON CONFLICT(base_name) DO UPDATE SET next_attempt_at = 0, ord = MIN(COALESCE(tld_work_queue.ord, 0), excluded.ord)
    WHERE excluded.ord < COALESCE(tld_work_queue.ord, 0)
  `).run(clean, Number.isFinite(Number(ord)) ? Number(ord) : -1).changes > 0;
}

function enqueueNameverseRefreshBatch(database, items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  ensureNameverseCoverageSchema(database);
  const stmt = database.prepare(`
    INSERT INTO tld_work_queue (base_name, ord) VALUES (?, ?)
    ON CONFLICT(base_name) DO UPDATE SET next_attempt_at = 0, ord = MIN(COALESCE(tld_work_queue.ord, 0), excluded.ord)
    WHERE excluded.ord < COALESCE(tld_work_queue.ord, 0)
  `);
  let queued = 0;
  const runBatch = database.transaction((batch) => {
    for (const item of batch) {
      const clean = normalizeBaseName(item?.baseName ?? item);
      if (!clean) continue;
      const ord = Number.isFinite(Number(item?.ord)) ? Number(item.ord) : -1;
      stmt.run(clean, ord);
      queued += 1;
    }
  });
  runBatch(items);
  return queued;
}

// Concrete positive evidence is useful before every extension has answered. The
// whole-root receipt remains unpublished until complete; this reader cannot mark
// coverage complete or turn an unknown into a negative.
function readPositiveProgressReceipts(database, baseNames, universe, nowMs = Date.now()) {
  const out = new Map();
  if (!baseNames.length) return out;
  const marks = baseNames.map(() => '?').join(',');
  // Keep the compact candidate projection separate from the evidence lookup.
  // A join lets SQLite build a Bloom filter by scanning every progress receipt
  // before returning a single page. On a large corpus that blocks the desktop.
  const candidates = database.prepare(`
    SELECT base_name FROM base_tld_counts
    WHERE base_name IN (${marks}) AND source = ?
  `).all(...baseNames, `nameverse-observed:${universe.version}`).map(row => row.base_name);
  if (!candidates.length) return out;
  const candidateMarks = candidates.map(() => '?').join(',');
  const rows = database.prepare(`
    SELECT base_name, evidence_json, checked_waves_json, total_count, updated_at
    FROM nameverse_check_progress INDEXED BY sqlite_autoindex_nameverse_check_progress_1
    WHERE base_name IN (${candidateMarks})
      AND universe_id = ? AND universe_version = ?
  `).all(...candidates, universe.id, universe.version);
  for (const row of rows) {
    const evidence = parseJson(row.evidence_json, []).filter(item => {
      const at = Date.parse(item.checkedAt);
      return item.status === 'taken' && universe.tlds.includes(item.tld) &&
        at <= nowMs && at > nowMs - DEFAULT_MAX_AGE_MS;
    });
    const byTld = new Map();
    for (const item of evidence) {
      const prior = byTld.get(item.tld);
      if (!prior || Date.parse(item.checkedAt) > Date.parse(prior.checkedAt)) byTld.set(item.tld, item);
    }
    out.set(row.base_name, {
      baseName: row.base_name,
      status: 'partial',
      confirmedTaken: [...byTld.keys()].sort(),
      evidence: [...byTld.values()].sort((a, b) => a.tld.localeCompare(b.tld)),
      checkedCount: decodeCheckedWaves(row.checked_waves_json, universe.tlds).size,
      totalCount: Number(row.total_count || universe.count),
      checkedAt: row.updated_at || null,
      universeId: universe.id,
      universeVersion: universe.version,
    });
  }
  return out;
}

function readPositiveProgress(database, baseNames, universe, nowMs = Date.now()) {
  const receipts = readPositiveProgressReceipts(database, baseNames, universe, nowMs);
  return new Map([...receipts].map(([baseName, receipt]) => [baseName, receipt.confirmedTaken]));
}

function deferNameverseRefresh(database, baseName, retryAt = Date.now() + 3600000) {
  return database.prepare(`UPDATE tld_work_queue
    SET ord = (SELECT COALESCE(MAX(ord), 0) + 1 FROM tld_work_queue), next_attempt_at = ?
    WHERE base_name = ?`).run(retryAt, baseName).changes > 0;
}

function createNameverseCoverageProducer(options) {
  const database = options.database;
  const resolver = options.resolver;
  if (!database || typeof resolver !== 'function') throw new Error('database and resolver are required');
  ensureNameverseCoverageSchema(database);
  const batchSize = Math.max(1, Math.min(2000, Number(options.batchSize || 250)));
  const concurrency = Math.max(1, Math.min(250, Number(options.concurrency || 80)));
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const source = String(options.source || 'dns-ns');
  const ttlMs = Math.max(60 * 1000, Number(options.ttlMs || DEFAULT_MAX_AGE_MS));

  const getProgress = database.prepare('SELECT * FROM nameverse_check_progress WHERE base_name = ?');
  const getCache = database.prepare('SELECT * FROM tld_check_cache WHERE base_name = ?');
  const upsertProgress = database.prepare(`
    INSERT INTO nameverse_check_progress (
      base_name, universe_id, universe_version, total_count, checked_json,
      evidence_json, failures_json, checked_waves_json, started_at, updated_at
    ) VALUES (
      @baseName, @universeId, @universeVersion, @totalCount, @checkedJson,
      @evidenceJson, @failuresJson, @checkedWavesJson, @startedAt, @updatedAt
    )
    ON CONFLICT(base_name) DO UPDATE SET
      universe_id = excluded.universe_id,
      universe_version = excluded.universe_version,
      total_count = excluded.total_count,
      checked_json = excluded.checked_json,
      evidence_json = excluded.evidence_json,
      failures_json = excluded.failures_json,
      checked_waves_json = excluded.checked_waves_json,
      started_at = excluded.started_at,
      updated_at = excluded.updated_at
  `);
  const publishCache = database.prepare(`
    INSERT INTO tld_check_cache (
      base_name, count, taken_json, all_count, source, checked_at,
      universe_id, universe_version, checked_count, total_count, completed_at,
      coverage_status, evidence_json, failures_json, checked_waves_json
    ) VALUES (
      @baseName, @count, @takenJson, @totalCount, @source, @checkedAt,
      @universeId, @universeVersion, @checkedCount, @totalCount, @completedAt,
      @status, @evidenceJson, @failuresJson, @checkedWavesJson
    )
    ON CONFLICT(base_name) DO UPDATE SET
      count = excluded.count,
      taken_json = excluded.taken_json,
      all_count = excluded.all_count,
      source = excluded.source,
      checked_at = excluded.checked_at,
      universe_id = excluded.universe_id,
      universe_version = excluded.universe_version,
      checked_count = excluded.checked_count,
      total_count = excluded.total_count,
      completed_at = excluded.completed_at,
      coverage_status = excluded.coverage_status,
      evidence_json = excluded.evidence_json,
      failures_json = excluded.failures_json,
      checked_waves_json = excluded.checked_waves_json
  `);
  const deleteProgress = database.prepare('DELETE FROM nameverse_check_progress WHERE base_name = ?');
  const upsertBaseCount = database.prepare(`
    INSERT INTO base_tld_counts (base_name, tld_count, source, updated_at)
    VALUES (@baseName, @count, @source, @checkedAt)
    ON CONFLICT(base_name) DO UPDATE SET
      tld_count = excluded.tld_count, source = excluded.source, updated_at = excluded.updated_at
  `);
  const updateDomains = database.prepare(`
    UPDATE domains SET tlds_taken = @count, tlds_checked_at = @checkedAt WHERE base_name = @baseName
  `);

  async function refreshBaseName(baseName, universeInput, seedResults = []) {
    const cleanBase = normalizeBaseName(baseName);
    if (!cleanBase) throw new Error('invalid base name');
    const universe = normalizeUniverse(universeInput);
    if (!universe.authoritative || !universe.id || !universe.version || !universe.tlds.length) {
      return {
        baseName: cleanBase,
        universeId: universe.id || null,
        universeVersion: universe.version || null,
        checkedCount: 0,
        totalCount: universe.count,
        completedAt: null,
        status: 'partial',
        count: 0,
        positives: [],
        failures: [{ tld: null, reason: 'iana-universe-not-authoritative', attempts: 0 }],
      };
    }

    const timestamp = now().toISOString();
    const nowMs = Date.parse(timestamp);
    const freshAfterMs = nowMs - ttlMs;
    let progress = getProgress.get(cleanBase);
    if (!progress || progress.universe_id !== universe.id ||
        progress.universe_version !== universe.version || Number(progress.total_count) !== universe.count) {
      progress = null;
    }
    // checkedAt: tld → epoch ms of the definite result being reused. Sources, in
    // order: in-flight progress for this universe, else the label's last complete
    // receipt for this universe (the label-level cache every view shares).
    const checkedAt = new Map();
    const evidenceByTld = new Map();
    const failuresByTld = new Map((progress ? parseJson(progress.failures_json, []) : [])
      .filter(item => item && item.tld)
      .map(item => [item.tld, item]));
    let reusedFrom = 'none';
    if (progress) {
      reusedFrom = 'progress';
      const waves = decodeCheckedWaves(progress.checked_waves_json, universe.tlds);
      // Legacy progress rows carry no per-extension times; started_at is the
      // conservative bound (nothing is treated as fresher than it can be).
      const startedMs = Date.parse(progress.started_at || '') || 0;
      // New rows store this set once, in the timestamped bitmap. Keep legacy
      // lists readable, including entries whose old row has no timestamp wave.
      const checked = new Set([...parseJson(progress.checked_json, []), ...waves.keys()]);
      for (const tld of checked) checkedAt.set(tld, waves.get(tld) ?? startedMs);
      for (const item of parseJson(progress.evidence_json, [])) {
        if (item && item.tld) evidenceByTld.set(item.tld, item);
      }
    } else {
      const prior = getCache.get(cleanBase);
      if (prior && prior.universe_id === universe.id && prior.universe_version === universe.version &&
          Number(prior.total_count) === universe.count && prior.coverage_status === 'complete' &&
          parseJson(prior.failures_json, []).length === 0 && prior.completed_at) {
        reusedFrom = 'receipt';
        const waves = decodeCheckedWaves(prior.checked_waves_json, universe.tlds);
        const completedMs = Date.parse(prior.completed_at) || 0;
        for (const tld of universe.tlds) checkedAt.set(tld, waves.get(tld) ?? completedMs);
        for (const item of parseJson(prior.evidence_json, [])) {
          if (item && item.tld && item.status === 'taken') evidenceByTld.set(item.tld, item);
        }
      }
    }
    // Per-extension TTL: anything older than the TTL is re-probed; everything
    // newer is reused as-is (negatives and positives alike).
    let expired = 0;
    for (const [tld, ms] of [...checkedAt]) {
      if (!(ms > freshAfterMs)) { checkedAt.delete(tld); evidenceByTld.delete(tld); expired += 1; }
    }
    const reused = checkedAt.size;
    // Zone seeds are exact truth as of the summary day and cost nothing, so they
    // always win over an older DNS observation for the same extension.
    for (const result of Array.isArray(seedResults) ? seedResults : []) {
      const tld = String(result?.tld || '').toLowerCase();
      if (!universe.tlds.includes(tld)) continue;
      if (result.status === 'taken' || result.status === 'not_taken') {
        const observedMs = result.checkedAt ? Date.parse(result.checkedAt) : nowMs;
        if (!Number.isFinite(observedMs) || observedMs <= freshAfterMs || observedMs > nowMs) continue;
        checkedAt.set(tld, observedMs);
        failuresByTld.delete(tld);
        if (result.status === 'taken') {
          evidenceByTld.set(tld, {
            tld, status: 'taken', source: String(result.source || source), checkedAt: new Date(observedMs).toISOString(),
          });
        } else {
          evidenceByTld.delete(tld);
        }
      }
    }
    const targets = universe.tlds.filter(tld => !checkedAt.has(tld)).slice(0, batchSize);

    let cursor = 0;
    const results = [];
    const pool = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (cursor < targets.length) {
        const tld = targets[cursor++];
        try {
          const result = await resolver(`${cleanBase}${tld}`, tld, cleanBase);
          const status = result === true || result === 'taken'
            ? 'taken'
            : (result === false || result === 'not_taken' ? 'not_taken' : 'unknown');
          results.push({ tld, status });
        } catch (error) {
          results.push({
            tld, status: 'unknown',
            reason: String(error?.code || error?.message || 'lookup-failed'),
          });
        }
      }
    });
    await Promise.all(pool);

    for (const result of results) {
      if (result.status === 'taken' || result.status === 'not_taken') {
        checkedAt.set(result.tld, nowMs);
        failuresByTld.delete(result.tld);
        if (result.status === 'taken') {
          evidenceByTld.set(result.tld, {
            tld: result.tld, status: 'taken', source, checkedAt: timestamp,
          });
        } else {
          evidenceByTld.delete(result.tld);
        }
      } else {
        const previous = failuresByTld.get(result.tld);
        failuresByTld.set(result.tld, {
          tld: result.tld,
          reason: result.reason || 'lookup-unknown',
          attempts: Number(previous?.attempts || 0) + 1,
        });
      }
    }

    const positives = [...evidenceByTld.values()].sort((a, b) => a.tld.localeCompare(b.tld));
    const failures = [...failuresByTld.values()].sort((a, b) => a.tld.localeCompare(b.tld));
    const complete = checkedAt.size === universe.count && failures.length === 0;
    // The receipt is exactly as fresh as its OLDEST reused extension, so it expires
    // (row → PENDING, re-probe) precisely when that extension's TTL runs out.
    const completedAt = complete
      ? new Date(Math.min(...checkedAt.values())).toISOString()
      : null;
    const checkedWavesJson = encodeCheckedWaves(checkedAt, universe.tlds);
    const receipt = {
      baseName: cleanBase,
      universeId: universe.id,
      universeVersion: universe.version,
      checkedCount: checkedAt.size,
      totalCount: universe.count,
      completedAt,
      status: complete ? 'complete' : 'partial',
      count: positives.length,
      positives,
      failures,
      checkedAt: timestamp,
      cache: { reusedFrom, reused, expired, probed: targets.length },
    };

    database.transaction(() => {
      if (!complete) {
        upsertProgress.run({
          baseName: cleanBase,
          universeId: universe.id,
          universeVersion: universe.version,
          totalCount: universe.count,
          checkedJson: '[]', // exact membership and times are already in checkedWavesJson
          evidenceJson: JSON.stringify(positives),
          failuresJson: JSON.stringify(failures),
          checkedWavesJson,
          startedAt: progress?.started_at || timestamp,
          updatedAt: timestamp,
        });
        upsertBaseCount.run({
          baseName: cleanBase, count: positives.length,
          source: `nameverse-observed:${universe.version}`, checkedAt: timestamp,
        });
      } else {
        // Publication is atomic: incomplete successor work lives only in the
        // progress table. A previously complete receipt is never overwritten by
        // a partial refresh, so readers either see the last complete snapshot or
        // fail closed while the first snapshot is built.
        publishCache.run({
          baseName: cleanBase,
          count: positives.length,
          takenJson: JSON.stringify(positives.map(item => item.tld)),
          totalCount: universe.count,
          source: `nameverse:${universe.id}:${universe.version}`,
          checkedAt: timestamp,
          universeId: universe.id,
          universeVersion: universe.version,
          checkedCount: checkedAt.size,
          completedAt,
          status: 'complete',
          evidenceJson: JSON.stringify(positives),
          failuresJson: JSON.stringify(failures),
          checkedWavesJson,
        });
        deleteProgress.run(cleanBase);
        upsertBaseCount.run({
          baseName: cleanBase, count: positives.length,
          source: `nameverse:${universe.version}`, checkedAt: timestamp,
        });
        updateDomains.run({ baseName: cleanBase, count: positives.length, checkedAt: timestamp });
      }
    })();

    return receipt;
  }

  function readReceipt(baseName, universe, projectionOptions) {
    return projectCoverageReceipt(getCache.get(normalizeBaseName(baseName)), universe, projectionOptions);
  }

  return { refreshBaseName, readReceipt };
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  createNameverseCoverageProducer,
  deferNameverseRefresh,
  decodeCheckedWaves,
  encodeCheckedWaves,
  enqueueNameverseRefresh,
  enqueueNameverseRefreshBatch,
  ensureNameverseCoverageSchema,
  evaluateCoverageReceipt,
  normalizeUniverse,
  projectCoverageReceipt,
  readPositiveProgress,
  readPositiveProgressReceipts,
  rowToCoverageReceipt,
};
