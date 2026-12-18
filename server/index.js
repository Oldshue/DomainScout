// ── EMERGENCY DISK CLEANUP ─────────────────────────────────────────────────
// Must run BEFORE require('./db') — if the Railway volume is full, SQLite's
// WAL mode cannot write and the process crashes before the server starts.
// Zone data is preserved in zone_index.db; raw zone files are safe to delete.
(function purgeZoneFilesSync() {
  const _fs = require('fs');
  const _path = require('path');
  const _cp = require('child_process');
  const zonesDir = _path.join(
    process.env.RAILWAY_VOLUME_MOUNT_PATH || _path.join(__dirname, '../data'),
    'zones'
  );
  if (!_fs.existsSync(zonesDir)) return;
  try {
    _cp.execFileSync('pgrep', ['-f', 'server/czds-sync.js'], { stdio: 'ignore' });
    console.log('[Startup] Active CZDS worker detected; zone file cleanup skipped');
    return;
  } catch (_) {}
  let deleted = 0;
  const preservePriorityZones = process.env.DOMAINSCOUT_PURGE_PRIORITY_ZONE_FILES !== '1';
  const priorityZoneTlds = new Set(
    String(process.env.DOMAINSCOUT_PRIORITY_ZONE_TLDS || 'com,net,org,info,biz')
      .split(',')
      .map(tld => tld.trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean)
  );
  for (const f of _fs.readdirSync(zonesDir)) {
    if (f.endsWith('.part')) continue;
    if (/\.(zone|zone\.gz)$/.test(f)) {
      const tld = (f.match(/^([a-z0-9-]+)-\d{4}-\d{2}-\d{2}\.zone(?:\.gz)?$/) || [])[1];
      if (preservePriorityZones && tld && priorityZoneTlds.has(tld)) continue;
      try { _fs.unlinkSync(_path.join(zonesDir, f)); deleted++; }
      catch (_) {}
    }
  }
  if (deleted > 0) console.log(`[Startup] Purged ${deleted} zone files from disk (freeing volume space)`);
})();
// ───────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const { streamRowBatches } = require('./stream-row-batches');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
// DOMAINSCOUT_BACKGROUND_JOBS=0: start no scheduled job (cron, startup timers,
// scrapers, waves, refreshes). Routes still serve; used by local fixture screens
// (scripts/dev-sale-watch-feed.js) so they make no outbound request.
const BACKGROUND_JOBS_ENABLED = process.env.DOMAINSCOUT_BACKGROUND_JOBS !== '0';
const cron = BACKGROUND_JOBS_ENABLED ? require('node-cron') : { ...require('node-cron'), schedule: () => ({ start() {}, stop() {} }) };
const session = require('express-session');
const { spawn } = require('child_process');
const { buildMaintenanceLaunch } = require('./maintenance-process');
const {
  escapeHtmlAttribute,
  parseAuthUsers,
  safeReturnPath,
  verifyCredentials,
} = require('./auth-users');
const DATA_BASE_PATH = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '../data');
const SERVER_LOCK_PATH = path.join(DATA_BASE_PATH, 'server.lock.json');

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireServerLock() {
  fs.mkdirSync(DATA_BASE_PATH, { recursive: true });
  if (fs.existsSync(SERVER_LOCK_PATH)) {
    try {
      const existing = JSON.parse(fs.readFileSync(SERVER_LOCK_PATH, 'utf8'));
      if (existing.pid !== process.pid && isPidAlive(existing.pid)) {
        console.error(`[Startup] DomainScout already running as pid ${existing.pid}; exiting duplicate process before DB init.`);
        process.exit(0);
      }
      fs.unlinkSync(SERVER_LOCK_PATH);
    } catch (_) {
      try { fs.unlinkSync(SERVER_LOCK_PATH); } catch (_) {}
    }
  }

  fs.writeFileSync(SERVER_LOCK_PATH, JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }, null, 2));

  process.on('exit', () => {
    try {
      const lock = JSON.parse(fs.readFileSync(SERVER_LOCK_PATH, 'utf8'));
      if (Number(lock.pid) === process.pid) fs.unlinkSync(SERVER_LOCK_PATH);
    } catch (_) {}
  });
}

if (process.env.DOMAINSCOUT_SKIP_SERVER_LOCK !== '1') acquireServerLock();

// Boot audit: heavy domains.db maintenance (large-table CREATE INDEX, UPDATE
// backfills, FTS, optimize) is deferred to server/db-maintenance-child.js,
// started after listen. Set DOMAINSCOUT_DEFER_DB_MAINTENANCE=0 to run it inline.
if (process.env.DOMAINSCOUT_DEFER_DB_MAINTENANCE === undefined) process.env.DOMAINSCOUT_DEFER_DB_MAINTENANCE = '1';
const db = require('./db');
const { startWorker } = require('./tlds-worker');
const {
  checkGoDaddyRegistrationAvailabilityBatch,
  getRegistrarAvailabilityConfig,
  getRegistrarRequiredAvailableTlds,
} = require('../enrichment');
const { getCheckTlds, getTldSource, refreshLogicalTlds } = require('./tlds-list');
const { getSupportedTldUniverse } = require('./tld-universe');
const { getZoneTruth } = require('./zone-truth');
const { readPageExtensionEvidence } = require('./page-extension-evidence');
// Measured on production with every file cold: 250 names took 9.4s (3.5s receipt
// candidates, 2.5s focused checks, 3.4s zone summary). One read is one such page, with
// room to spare before its time limit, so a cold 1000-row page never times out into
// the in-place read.
const PAGE_EVIDENCE_READ_BASES = 250;
const PAGE_EVIDENCE_READ_MS = 45000;
const { parseResearchQuery } = require('./research-query');
const { enqueueNameverseRefresh, enqueueNameverseRefreshBatch, projectCoverageReceipt, readPositiveProgress, readPositiveProgressReceipts } = require('./nameverse-coverage');
const { buildTldAccuracyStatus } = require('./tld-accuracy-status');
const { forcedRefreshPending } = require('./tlds-lookup-response');
const { matchesTldWorkerIdentity } = require('./tld-worker-lock-identity');
const { STATES: LISTING_QUOTE_STATES, quoteListing } = require('./listing-quotes');
const { normalizeTld } = require('./taken-in-status');
const { buildAuthoritativeSiblingCoverage, normalizeTakenInMatch } = require('./taken-in-coverage');
const { rowMatchesExplicitSiblingEvidence } = require('./sibling-evidence');
const { materializeExtensionEvidence } = require('./provider-extension-evidence');
const {
  parseEvidenceRequest,
  parseIndexedPositiveObservations,
  parseRegistryWhoisReceipts,
  persistRegistrarEvidence,
  readPositiveExtensionEvidence,
} = require('./materialized-extension-evidence');
const { checkRegistryWhoisBatch } = require('./registry-whois-evidence');
const {
  enqueueSiblingTldChecks,
  getSiblingTldQueueState,
  setSiblingTldUpdateHook,
} = require('./sibling-tld-worker');
const { indexAllPendingZoneFiles, queryZoneIndex, countZoneIndexMatches, getZoneIndexStats,
        getTldTrends, getKeywordTrends, getKeywordTrendHistory,
        hasTrendData, getNameTlds, getIndexedTldSet } = require('./zone-indexer');
const { boundedRankedPageRequest, projectRankedPage } = require('./bounded-ranked-page');
const {
  DEFAULT_STREAMS: PORTFOLIO_RADAR_STREAMS,
  baseName: portfolioBaseName,
  buildPortfolioRadarResult,
  parsePortfolioRadarQuery,
  selectFairCandidatePool,
} = require('./portfolio-radar');
const portfolioRadarCache = require('./portfolio-radar-cache');
const portfolioRadarEvidenceQuery = require('./portfolio-radar-evidence-query');
const portfolioRadarProviderQuery = require('./portfolio-radar-provider-query');
const { normalizePrefix } = require('./research-prefix-index');
const { ACTIVE_AUCTION_STREAMS, activeAuctionWhere, inactiveListingWhere, purgeEndedAuctions } = require('./auction-cleanup');
const { applyCurrentListingsToSaved, savedDomains, upsertCurrentListings } = require('./saved-listings');
const { lookupDynadotListing, boardConfigured: dynadotBoardConfigured } = require('../scrapers/dynadot');
const { isStaticStream, knownStreams, knownStreamsAsync, streamCounts, streamCountsAsync, shouldUseCachedTotal } = require('./known-streams');
const { getGoDaddyInventoryCacheMeta, isGoDaddyInventoryStream,
        readGoDaddyInventoryCache, readGoDaddyInventoryDomainMap, readGoDaddyInventoryDomainMapIfCached,
        readGoDaddyInventoryIndex, recordGoDaddyRefreshEvent, writeGoDaddyInventoryCache } = require('./godaddy-cache');
const {
  normalizeMarketSiblingDateWindow,
  marketSiblingTargetIdentity,
} = require('./market-sibling-scan-worker');
const { createMarketSiblingScanSupervisor } = require('./market-sibling-scan-supervisor');
require('./provider-snapshot-registry');
const {
  isLargeProviderStream,
  largeProviderSnapshotHealth,
  listLargeProviderStreams,
  releaseLargeProviderSnapshotCaches,
  readLargeProviderSnapshotMeta,
} = require('./large-provider-snapshot');
const { evaluateSnapshotHealth, readRefreshJournal } = require('./snapshot-health');
const { scheduleStartupRefresh } = require('./startup-refresh-scheduler');
const { createRefreshLeaseManager } = require('./refresh-lease');
const { hydrateProviderSnapshotPage } = require('./provider-page-hydration');
const { isPositiveSelectedTldRequest, selectedTldProjectionPolicy } = require('./provider-sibling-policy');
const { providerSnapshotQueryWorkerEnabled, resolveProviderSnapshotSort } = require('./provider-query-worker-policy');
// Shared GoDaddy filter/sort/page logic — single source of truth used by both this
// synchronous path and the off-main-thread worker (server/godaddy-worker.js).
const {
  baseNameFromRow,
  compareNullableValues,
  lowerBoundAuctionEnd,
  cacheSortValue,
  sortGoDaddyCacheRows,
  rowMatchesQuery,
  buildPageFromIndex,
  auctionResponseRowsAreFuture,
  providerResponseHasTimeDependentRows,
} = require('./godaddy-query');
const { fetchLiveCloseouts } = require('../scrapers/godaddy');
const {
  estimateAvailabilityBacklog,
  getAvailabilityCooldowns,
  getAvailabilityBacklogSignature,
  selectAvailabilityCandidates,
} = require('./expired-availability');
const {
  getDropSourceStatus,
  getExpiredUniverseCoverage,
  strictExpiredWhere,
} = require('./drop-universe');
const { WHOISFREAKS_SOURCE } = require('./dropped-feed-importer');
const { registerZoneIntelligenceRoutes } = require('./zone-intelligence');
const { registerDomainLabRoutes } = require('./domainlab');
let activeNrdTopUp = null;
// Set where the zone release watch is created, below the routes that read it.
let zoneReleaseWatchLane = null;
// The Expired coverage answer, with the names of the same extensions that have
// left their zone and are not shown yet: `awaitingCheck` (release is due, the
// registerability check has not been made) and `notYetDue` (the registry has
// not released them). They are counted here so nothing is hidden silently.
function expiredCoverageWithPending(options) {
  const coverage = getExpiredUniverseCoverage(options);
  try {
    const pending = zoneReleaseWatchLane ? zoneReleaseWatchLane.pending(coverage.requestedTlds) : null;
    if (pending && pending.awaitingCheck != null) coverage.pendingRelease = pending;
  } catch (error) {
    coverage.pendingRelease = { error: error.message };
  }
  return coverage;
}
function runNrdTopUp(_db, options = {}) {
  if (activeNrdTopUp) return activeNrdTopUp;
  // Keep corpus mining off the interactive HTTP event loop. The existing
  // maintenance command owns a separate SQLite writer and an atomic receipt.
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  activeNrdTopUp = execFile(process.execPath, [path.join(__dirname, '../scripts/nrd-topup.js'), String(options.days || 3)], { timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024 })
    .then(({ stdout }) => {
      const result = stdout.split('\n').find(line => line.startsWith('NRD_TOPUP_RESULT '));
      if (!result) throw new Error('NRD worker exited without a receipt');
      return JSON.parse(result.slice('NRD_TOPUP_RESULT '.length));
    }).finally(() => { activeNrdTopUp = null; });
  return activeNrdTopUp;
}
const { registerSaleWatchRoutes } = require('./sale-watch');
const { startSaleWatchDiscoveryScheduler } = require('./sale-watch-scheduler');
const { ensureProjectionSchema } = require('./sale-watch-probable');
const { createRecentRegistrationCorpus, registerRecentRegistrationCorpusRoutes } = require('./recent-registration-corpus');
const { createUniverseLane, registerUniverseRoutes } = require('./universe-lane');
const { describeApi, llmsText } = require('./api-descriptor');
const { ensureReconstructionSchema, runDailyUniversePass, runProbeWave, readReconstructionEntries, reconstructionCoverage, ensureAssessmentVersion, ensureIntakeBackfill, configureSaleWatchDb } = require('./sale-watch-reconstruction');
const { ensureClusterSchema, runDailyClusterPass, runForwardJoinPass, readClusterOutcomes } = require('./registration-clusters');
const { ensureEngineSchema, runDailyEngine, readBoard } = require('./portfolio-engine');
const { ensureCompsSchema, compsForShape, runCompsRefresh } = require('./sales-comps');
const { computeLimitApplied, computeHasMore, unsupportedSortResponse, ignoredQueryParams } = require('./domains-query-contract');

// ATTACH zone_index.db for cross-DB "also taken in" filtering.
// Called after zone-indexer has had a chance to create the file.
const REFRESH_LEASE_ROOT = path.join(DATA_BASE_PATH, 'refresh-leases');
const GODADDY_REFRESH_LOCK_PATH = path.join(DATA_BASE_PATH, 'godaddy-refresh.lock.json');
const TLD_ACCURACY_LOCK_PATH = path.join(DATA_BASE_PATH, 'tld-accuracy.lock.json');
const EXPIRED_AVAILABILITY_LOCK_PATH = path.join(DATA_BASE_PATH, 'expired-availability.lock.json');
const DROP_FEED_LOCK_PATH = path.join(DATA_BASE_PATH, 'dropped-feed.lock.json');
const EXPIRED_AVAILABILITY_ENABLED = process.env.DOMAINSCOUT_EXPIRED_AVAILABILITY_ENABLED !== '0';
const EXPIRED_DOGFOOD_ENABLED = process.env.DOMAINSCOUT_EXPIRED_DOGFOOD_ENABLED !== '0';
const DEFAULT_EXPIRED_AVAILABILITY_CRON = '15,35,55 * * * *';
const DEFAULT_EXPIRED_DOGFOOD_CRON = '10 * * * *';
const DEFAULT_DROP_FEED_CRON = '20 1,7,13,19 * * *';
const DROP_FEED_TLDS = parseScopedTlds(process.env.DOMAINSCOUT_DROP_FEED_TLDS || '.ai,.com,.sh,.md,.bio');
const DROP_FEED_CONFIGURED = Boolean(String(process.env.WHOISFREAKS_API_KEY || '').trim());
const DROP_FEED_ENABLED = DROP_FEED_CONFIGURED && !/^(0|false|no|off)$/i.test(
  String(process.env.DOMAINSCOUT_DROP_FEED_ENABLED || '')
);
const EXPIRED_COOLDOWN_RETRY_BUFFER_MS = Math.max(
  1000,
  Math.min(
    10 * 60_000,
    parseInt(process.env.DOMAINSCOUT_EXPIRED_COOLDOWN_RETRY_BUFFER_MS || '5000', 10) || 5000
  )
);
let _zoneIndexAttached = false;

function validatedCron(value, fallback, label) {
  const candidate = String(value || fallback || '').trim();
  if (candidate && cron.validate(candidate)) return candidate;
  console.warn(`[Cron] Invalid ${label} schedule "${candidate}", using "${fallback}"`);
  return fallback;
}

const EXPIRED_AVAILABILITY_CRON = validatedCron(
  process.env.DOMAINSCOUT_EXPIRED_AVAILABILITY_CRON,
  DEFAULT_EXPIRED_AVAILABILITY_CRON,
  'expired availability'
);
const EXPIRED_DOGFOOD_CRON = validatedCron(
  process.env.DOMAINSCOUT_EXPIRED_DOGFOOD_CRON,
  DEFAULT_EXPIRED_DOGFOOD_CRON,
  'expired dogfood'
);
const DROP_FEED_CRON = validatedCron(
  process.env.DOMAINSCOUT_DROP_FEED_CRON,
  DEFAULT_DROP_FEED_CRON,
  'dropped feed'
);

function getExpiredDogfoodMaxAgeMs() {
  const hours = Math.max(
    1,
    Math.min(24 * 30, parseInt(process.env.DOMAINSCOUT_EXPIRED_DOGFOOD_MAX_AGE_HOURS || '3', 10) || 3)
  );
  return hours * 3_600_000;
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

const refreshLeases = createRefreshLeaseManager({ root: REFRESH_LEASE_ROOT, isAlive: isProcessAlive });
const REFRESH_LANE_POLICIES = Object.freeze({
  discovery: { maxHeartbeatAgeMs: 4 * 60 * 60_000, terminationGraceMs: 5_000 },
  'namecheap-auction': { maxHeartbeatAgeMs: 30 * 60_000, terminationGraceMs: 5_000 },
  'dynadot-auction': { maxHeartbeatAgeMs: 30 * 60_000, terminationGraceMs: 5_000 },
  'dropcatch-auction': { maxHeartbeatAgeMs: 30 * 60_000, terminationGraceMs: 5_000 },
  'pending-delete-drops': { maxHeartbeatAgeMs: 30 * 60_000, terminationGraceMs: 5_000 },
});

function refreshLaneForOptions(options = {}) {
  if (options.namecheapOnly) return 'namecheap-auction';
  if (options.dynadotOnly) return 'dynadot-auction';
  if (options.dropcatchOnly) return 'dropcatch-auction';
  if (options.pendingDeleteOnly) return 'pending-delete-drops';
  return 'discovery';
}

// Each complete-board venue refreshes in its own lane, so one venue's slow or
// failing pull never delays another's.
function startProviderBoardRefresh(stream, reason) {
  if (stream === 'namecheap-auction') return startScrapeWorker(reason, { namecheapOnly: true });
  if (stream === 'dynadot-auction') return startScrapeWorker(reason, { dynadotOnly: true });
  if (stream === 'dropcatch-auction') return startScrapeWorker(reason, { dropcatchOnly: true });
  if (stream === 'pending-delete-drops') return startScrapeWorker(reason, { pendingDeleteOnly: true });
  return startGoDaddyRefreshWorker(reason);
}

function readActiveRefreshLane(lane) {
  return refreshLeases.inspect(lane, REFRESH_LANE_POLICIES[lane] || {});
}

// Compatibility for DB-mutating discovery/availability coordination. A dedicated
// provider snapshot lane never blocks this unrelated writer lane.
function readActiveScrapeLock() {
  return readActiveRefreshLane('discovery');
}

function readActiveTldAccuracyLock() {
  if (!fs.existsSync(TLD_ACCURACY_LOCK_PATH)) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(TLD_ACCURACY_LOCK_PATH, 'utf8'));
    if (isProcessAlive(lock.pid) && matchesTldWorkerIdentity(lock, {
      currentPid: process.pid,
      currentStartedAt: Date.now() - process.uptime() * 1000,
      readCommand: pid => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '),
    })) return lock;
    fs.unlinkSync(TLD_ACCURACY_LOCK_PATH);
    console.warn(`[TLDs Worker] Removed stale accuracy lock for pid ${lock.pid || 'unknown'}`);
  } catch (err) {
    try { fs.unlinkSync(TLD_ACCURACY_LOCK_PATH); } catch (_) {}
    console.warn('[TLDs Worker] Removed unreadable accuracy lock:', err.message);
  }
  return null;
}

function releaseTldAccuracyLock(pid) {
  try {
    const lock = JSON.parse(fs.readFileSync(TLD_ACCURACY_LOCK_PATH, 'utf8'));
    if (Number(lock.pid) === Number(pid)) fs.unlinkSync(TLD_ACCURACY_LOCK_PATH);
  } catch (_) {}
}

let tldAccuracyRespawnDelayMs = 15 * 1000;

function startTldAccuracyWorkerProcess(reason = 'startup') {
  const active = readActiveTldAccuracyLock();
  if (active) return { ok: false, running: true, pid: active.pid, startedAt: active.startedAt, reason: active.reason };

  const tldsWorkerHeapMb = Math.max(384, parseInt(process.env.DOMAINSCOUT_TLDS_WORKER_HEAP_MB || '768', 10) || 768);
  const tldsWorkerNodeOptions = [
    String(process.env.NODE_OPTIONS || '').replace(/--max-old-space-size=\d+/g, '').replace(/--expose-gc\b/g, '').trim(),
    `--max-old-space-size=${tldsWorkerHeapMb}`,
    '--expose-gc',
  ].filter(Boolean).join(' ');
  const launch = buildMaintenanceLaunch(process.execPath, [path.join(__dirname, 'tlds-worker.js')]);

  const child = spawn(launch.command, launch.args, {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_OPTIONS: tldsWorkerNodeOptions,
      DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1',
      TLDS_WORKER_SCOPE: process.env.TLDS_WORKER_SCOPE || 'auction',
    },
    stdio: 'inherit',
  });

  const lock = {
    pid: child.pid,
    parentPid: process.pid,
    reason,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(TLD_ACCURACY_LOCK_PATH, JSON.stringify(lock, null, 2));
  console.log(`[TLDs Worker] Started accurate backfill pid ${child.pid} (${reason})`);

  child.on('exit', (code, signal) => {
    console.log(`[TLDs Worker] Accurate backfill pid ${child.pid} finished (${signal || code})`);
    releaseTldAccuracyLock(child.pid);
    // The worker is a standing lane: any exit while this server is still
    // running is a failure of the lane, so it is started again. Backoff doubles
    // from 30 s to 10 min and resets once a run has lasted 10 minutes.
    const ranMs = Date.now() - Date.parse(lock.startedAt);
    tldAccuracyRespawnDelayMs = ranMs >= 10 * 60 * 1000
      ? 30 * 1000
      : Math.min(10 * 60 * 1000, Math.max(30 * 1000, tldAccuracyRespawnDelayMs * 2));
    console.warn(`[TLDs Worker] Restarting accurate backfill in ${Math.round(tldAccuracyRespawnDelayMs / 1000)}s`);
    const timer = setTimeout(() => {
      startTldAccuracyWorkerProcess('respawn');
    }, tldAccuracyRespawnDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  child.on('error', (err) => {
    console.error('[TLDs Worker] Accurate backfill failed to start:', err.message);
    releaseTldAccuracyLock(child.pid);
  });

  return { ok: true, started: true, pid: child.pid, startedAt: lock.startedAt };
}

function startScrapeWorker(reason, options = {}) {
  const lane = refreshLaneForOptions(options);
  if (options.dynadotOnly && !dynadotBoardConfigured()) {
    return { ok: false, lane, message: 'Dynadot board needs DOMAINSCOUT_DYNADOT_API_KEY (flagged names are still checked by name)' };
  }
  const active = readActiveRefreshLane(lane);
  if (active) {
    return {
      ok: false,
      message: active.reaping ? 'Stale refresh worker is being reaped' : 'Refresh lane already running',
      lane,
      pid: active.pid,
      reason: active.reason,
      startedAt: active.startedAt,
    };
  }

  let reservation;
  try {
    reservation = refreshLeases.reserve(lane, { reason, includeCZDS: options.includeCZDS === true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const lock = readActiveRefreshLane(lane);
    return {
      ok: false,
      message: lock?.reaping ? 'Stale refresh worker is being reaped' : 'Refresh lane already running',
      lane,
      pid: lock?.pid,
      reason: lock?.reason,
      startedAt: lock?.startedAt,
    };
  }

  const childArgs = [path.join(__dirname, 'scrape-all.js')];
  if (options.includeCZDS) childArgs.push('--czds');
  if (options.namecheapOnly) childArgs.push('--namecheap-only');
  if (options.dynadotOnly) childArgs.push('--dynadot-only');
  if (options.dropcatchOnly) childArgs.push('--dropcatch-only');
  if (options.pendingDeleteOnly) childArgs.push('--pending-delete-only');

  let command = process.execPath;
  let args = childArgs;
  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
    command = '/usr/bin/nice';
    args = ['-n', '10', process.execPath, ...childArgs];
  }

  let child;
  try {
    child = spawn(command, args, {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        DOMAINSCOUT_SCRAPE_REASON: reason,
        DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1',
        DOMAINSCOUT_REFRESH_LEASE_PATH: reservation.filePath,
        DOMAINSCOUT_REFRESH_LEASE_TOKEN: reservation.token,
        DOMAINSCOUT_REFRESH_LANE: lane,
      },
      stdio: 'inherit',
    });
  } catch (error) {
    refreshLeases.release(lane, reservation.token);
    throw error;
  }

  const lock = refreshLeases.activate(lane, reservation.token, child.pid, { reason });
  console.log(`[Refresh:${lane}] Started ${reason} worker pid ${child.pid}`);

  child.on('exit', (code, signal) => {
    console.log(`[Refresh:${lane}] Worker pid ${child.pid} finished (${signal || code})`);
    refreshLeases.release(lane, reservation.token);
    bustCache();
    invalidateStatsCache();
  });

  child.on('error', (err) => {
    console.error(`[Refresh:${lane}] Worker failed to start:`, err.message);
    refreshLeases.release(lane, reservation.token);
  });

  return { ok: true, lane, pid: child.pid, reason, startedAt: lock.startedAt };
}

function readActiveExpiredAvailabilityLock() {
  if (!fs.existsSync(EXPIRED_AVAILABILITY_LOCK_PATH)) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(EXPIRED_AVAILABILITY_LOCK_PATH, 'utf8'));
    if (isProcessAlive(lock.pid)) return lock;
    fs.unlinkSync(EXPIRED_AVAILABILITY_LOCK_PATH);
  } catch (_) {
    try { fs.unlinkSync(EXPIRED_AVAILABILITY_LOCK_PATH); } catch (_) {}
  }
  return null;
}

function releaseExpiredAvailabilityLock(pid) {
  try {
    const lock = JSON.parse(fs.readFileSync(EXPIRED_AVAILABILITY_LOCK_PATH, 'utf8'));
    if (Number(lock.pid) === Number(pid)) fs.unlinkSync(EXPIRED_AVAILABILITY_LOCK_PATH);
  } catch (_) {}
}

function readActiveDropFeedLock() {
  if (!fs.existsSync(DROP_FEED_LOCK_PATH)) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(DROP_FEED_LOCK_PATH, 'utf8'));
    if (isProcessAlive(lock.pid)) return lock;
    fs.unlinkSync(DROP_FEED_LOCK_PATH);
  } catch (_) {
    try { fs.unlinkSync(DROP_FEED_LOCK_PATH); } catch (_) {}
  }
  return null;
}

function releaseDropFeedLock(pid) {
  try {
    const lock = JSON.parse(fs.readFileSync(DROP_FEED_LOCK_PATH, 'utf8'));
    if (Number(lock.pid) === Number(pid)) fs.unlinkSync(DROP_FEED_LOCK_PATH);
  } catch (_) {}
}

function startDroppedFeedSync(reason = 'manual', options = {}) {
  if (!DROP_FEED_ENABLED) {
    return {
      ok: false,
      disabled: true,
      configured: DROP_FEED_CONFIGURED,
      message: DROP_FEED_CONFIGURED
        ? 'Dropped feed sync is disabled'
        : 'WHOISFREAKS_API_KEY is required for complete daily drop coverage',
    };
  }
  const active = readActiveDropFeedLock();
  if (active) return { ok: false, running: true, message: 'Dropped feed sync already running', ...active };

  const days = Math.min(90, Math.max(1, parseInt(options.days, 10) || 2));
  const tlds = parseScopedTlds(options.tlds?.length ? options.tlds : DROP_FEED_TLDS);
  if (!tlds.length) return { ok: false, message: 'At least one dropped-feed TLD is required' };
  const childArgs = [
    path.join(__dirname, '../scripts/sync-dropped-feed.js'),
    `--days=${days}`,
    `--tlds=${tlds.join(',')}`,
  ];
  if (options.force === true) childArgs.push('--force=1');
  const child = spawn(process.execPath, childArgs, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
    stdio: 'inherit',
  });
  const lock = {
    pid: child.pid,
    parentPid: process.pid,
    reason,
    days,
    tlds,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DROP_FEED_LOCK_PATH, JSON.stringify(lock, null, 2));
  console.log(`[DroppedFeed] Started ${reason} sync pid ${child.pid} for ${days} day(s), ${tlds.join(', ')}`);
  child.on('exit', (code, signal) => {
    releaseDropFeedLock(child.pid);
    bustCache();
    invalidateStatsCache();
    _expiredVisibilityCache = null;
    console.log(`[DroppedFeed] Sync pid ${child.pid} finished (${signal || code})`);
  });
  child.on('error', err => {
    releaseDropFeedLock(child.pid);
    console.error('[DroppedFeed] Failed to start:', err.message);
  });
  return { ok: true, ...lock };
}

let expiredAvailabilityStatusCache = null;
let expiredAvailabilityCooldownRetryTimer = null;
let expiredAvailabilityCooldownRetryState = null;

function invalidateExpiredBacklogEstimate() {
  expiredAvailabilityStatusCache = null;
  try { deletePersistentCache('expired-availability-backlog'); } catch (_) {}
}

function summarizeCandidateRows(rows) {
  const byTld = {};
  const byBucket = {};
  for (const row of rows) {
    const tld = row.tld || '';
    byTld[tld] = (byTld[tld] || 0) + 1;
    const bucket = String(row.due_bucket ?? 'unknown');
    byBucket[bucket] = (byBucket[bucket] || 0) + 1;
  }
  return { byTld, byBucket };
}

function cooldownRetrySnapshot() {
  if (!expiredAvailabilityCooldownRetryState) return null;
  return {
    ...expiredAvailabilityCooldownRetryState,
    remainingMs: Math.max(0, expiredAvailabilityCooldownRetryState.runAtMs - Date.now()),
  };
}

function cooldownStatusSignature(cooldowns) {
  return JSON.stringify(
    Object.entries(cooldowns || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tld, item]) => [tld, item?.until || null])
  );
}

function withFreshAvailabilityCooldowns(value) {
  if (!value || typeof value !== 'object') return value;
  return {
    ...value,
    cooldowns: getAvailabilityCooldowns({ readOnly: true }),
  };
}

function withFreshDogfoodCooldowns(value) {
  if (!value || typeof value !== 'object') return value;
  const cooldowns = getAvailabilityCooldowns({ readOnly: true });
  const warnings = Array.isArray(value.warnings)
    ? value.warnings.map(warning => warning?.cooldowns ? { ...warning, cooldowns } : warning)
    : value.warnings;
  const registrarHealth = value.registrarHealth?.availabilityCooldowns
    ? { ...value.registrarHealth, availabilityCooldowns: cooldowns }
    : value.registrarHealth;

  return {
    ...value,
    warnings,
    registrarHealth,
  };
}

function getExpiredBacklogCacheMaxAgeMs(value) {
  return Math.max(
    60_000,
    Math.min(
      24 * 3_600_000,
      parseInt(value || process.env.DOMAINSCOUT_EXPIRED_BACKLOG_CACHE_MS || '600000', 10) || 600_000
    )
  );
}

function isExpiredBacklogCacheShapeCurrent(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    Object.prototype.hasOwnProperty.call(value, 'blockedTotal') &&
    Object.prototype.hasOwnProperty.call(value, 'blockedByTld') &&
    Object.prototype.hasOwnProperty.call(value, 'blockedByBucket')
  );
}

function clearExpiredAvailabilityCooldownRetry() {
  if (expiredAvailabilityCooldownRetryTimer) clearTimeout(expiredAvailabilityCooldownRetryTimer);
  expiredAvailabilityCooldownRetryTimer = null;
  expiredAvailabilityCooldownRetryState = null;
}

function scheduleExpiredAvailabilityCooldownRetry(reason = 'cooldown') {
  if (!EXPIRED_AVAILABILITY_ENABLED) return null;
  const cooldowns = getAvailabilityCooldowns();
  const entries = Object.values(cooldowns)
    .map(item => ({
      tld: String(item.tld || '').toLowerCase(),
      untilMs: Date.parse(item.until || ''),
    }))
    .filter(item => item.tld && Number.isFinite(item.untilMs));

  if (entries.length === 0) {
    const pendingRetry = cooldownRetrySnapshot();
    if (pendingRetry && pendingRetry.runAtMs > Date.now()) return pendingRetry;
    clearExpiredAvailabilityCooldownRetry();
    return null;
  }

  const soonestMs = Math.min(...entries.map(item => item.untilMs));
  const tlds = entries
    .filter(item => item.untilMs === soonestMs)
    .map(item => item.tld)
    .sort();
  const runAtMs = soonestMs + EXPIRED_COOLDOWN_RETRY_BUFFER_MS;
  const signature = JSON.stringify({ runAtMs, tlds });
  if (
    expiredAvailabilityCooldownRetryTimer &&
    expiredAvailabilityCooldownRetryState?.signature === signature
  ) {
    return cooldownRetrySnapshot();
  }

  clearExpiredAvailabilityCooldownRetry();
  const delayMs = Math.max(1000, Math.min(2_147_483_647, runAtMs - Date.now()));
  expiredAvailabilityCooldownRetryState = {
    reason,
    tlds,
    runAt: new Date(runAtMs).toISOString(),
    runAtMs,
    scheduledAt: new Date().toISOString(),
    signature,
  };
  expiredAvailabilityCooldownRetryTimer = setTimeout(() => {
    const targetTlds = expiredAvailabilityCooldownRetryState?.tlds || [];
    expiredAvailabilityCooldownRetryTimer = null;
    expiredAvailabilityCooldownRetryState = null;

    const activeCooldowns = getAvailabilityCooldowns();
    const readyTlds = targetTlds.filter(tld => !activeCooldowns[tld]);
    if (readyTlds.length === 0) {
      scheduleExpiredAvailabilityCooldownRetry('cooldown-still-active');
      return;
    }

    const result = startExpiredAvailabilityWorkerIfDue(`cooldown-expired-${readyTlds.join(',')}`, {
      tlds: readyTlds,
      limit: process.env.DOMAINSCOUT_COOLDOWN_EXPIRED_AVAILABILITY_LIMIT ||
        process.env.DOMAINSCOUT_SCHEDULED_EXPIRED_AVAILABILITY_LIMIT ||
        1000,
    });
    if (!result.ok) {
      console.log(`[ExpiredAvailability] Cooldown retry skipped: ${result.message}${result.pid ? ` (pid ${result.pid})` : ''}`);
      setTimeout(() => scheduleExpiredAvailabilityCooldownRetry('cooldown-retry-skipped'), 60_000);
    }
  }, delayMs);
  console.log(`[ExpiredAvailability] Scheduled cooldown retry for ${tlds.join(', ')} at ${expiredAvailabilityCooldownRetryState.runAt}`);
  return cooldownRetrySnapshot();
}

// The backlog estimate counts the whole expired universe: in a child process,
// never on the thread that answers requests (server/db-jobs.js).
async function availabilityBacklogOffMain(options = {}) {
  const done = await require('./db-jobs').runDbJob('availability-backlog', { args: options.tlds ? { tlds: options.tlds } : {}, timeoutMs: CONFIG_STATUS_READ_TIMEOUT_MS });
  if (!done.ok) throw new Error(done.error);
  return done.result;
}

async function getExpiredAvailabilityStatus({ force = false } = {}) {
  const ttlMs = Math.max(30_000, parseInt(process.env.DOMAINSCOUT_EXPIRED_STATUS_TTL_MS || '120000', 10) || 120_000);
  if (!force && expiredAvailabilityStatusCache && Date.now() - expiredAvailabilityStatusCache.ts < ttlMs) {
    const cachedValue = expiredAvailabilityStatusCache.value;
    const active = readActiveExpiredAvailabilityLock();
    const cooldowns = getAvailabilityCooldowns();
    const sameCooldownState = cooldownStatusSignature(cooldowns) === cooldownStatusSignature(cachedValue.cooldowns);
    const sameRunningState = Boolean(active) === Boolean(cachedValue.running);
    if (sameCooldownState && sameRunningState) {
      return {
        ...cachedValue,
        running: Boolean(active),
        active,
        cooldowns,
        dueEstimate: withFreshAvailabilityCooldowns(cachedValue.dueEstimate),
        cooldownRetry: scheduleExpiredAvailabilityCooldownRetry('status-cache'),
      };
    }
  }

  const latestAttempt = (await dbReadQuery(`
    SELECT ran_at, domains_found, domains_new, error
    FROM scrape_log
    WHERE stream = 'expired-availability'
    ORDER BY ran_at DESC, id DESC
    LIMIT 1
  `, [], CONFIG_STATUS_READ_TIMEOUT_MS))[0] || null;
  const latest = (await dbReadQuery(`
    SELECT ran_at, domains_found, domains_new, error
    FROM scrape_log
    WHERE stream = 'expired-availability'
      AND (domains_found > 0 OR error IS NOT NULL)
    ORDER BY ran_at DESC, id DESC
    LIMIT 1
  `, [], CONFIG_STATUS_READ_TIMEOUT_MS))[0] || latestAttempt;

  const active = readActiveExpiredAvailabilityLock();
  const cooldowns = getAvailabilityCooldowns();
  const cooldownRetry = scheduleExpiredAvailabilityCooldownRetry('status');
  const scheduledLimit = parseInt(process.env.DOMAINSCOUT_SCHEDULED_EXPIRED_AVAILABILITY_LIMIT || '1000', 10) || 1000;
  const sampleLimit = Math.max(1, Math.min(5000, parseInt(process.env.DOMAINSCOUT_EXPIRED_STATUS_SAMPLE_LIMIT || String(scheduledLimit), 10) || scheduledLimit));
  const started = Date.now();
  let dueSample = null;
  let dueEstimate = null;
  let error = null;
  try {
    // In a child process: the selector scans the expired universe (server/db-jobs.js).
    const sampled = await require('./db-jobs').runDbJob('availability-candidates', { args: { limit: sampleLimit }, timeoutMs: CONFIG_STATUS_READ_TIMEOUT_MS });
    if (!sampled.ok) throw new Error(sampled.error);
    const rows = sampled.result;
    dueSample = {
      limit: sampleLimit,
      count: rows.length,
      saturated: rows.length >= sampleLimit,
      selectorElapsedMs: Date.now() - started,
      ...summarizeCandidateRows(rows),
    };
  } catch (err) {
    error = err.message || String(err);
  }
  try {
    const cachedEstimate = getPersistentCache('expired-availability-backlog');
    const cachedAgeMs = cachedEstimate ? persistentCacheAgeMs(cachedEstimate.updatedAt) : Infinity;
    if (
      cachedEstimate &&
      isExpiredBacklogCacheShapeCurrent(cachedEstimate.value) &&
      cachedEstimate.value?.signature === getAvailabilityBacklogSignature() &&
      cachedAgeMs <= getExpiredBacklogCacheMaxAgeMs()
    ) {
      dueEstimate = {
        ...withFreshAvailabilityCooldowns(cachedEstimate.value),
        cached: true,
        cachedAt: cachedEstimate.updatedAt,
        ageMs: cachedAgeMs,
      };
    }
  } catch (_) {}
  const dueCount = Number(dueSample?.count || 0);
  if (
    dueEstimate &&
    Number.isFinite(Number(dueEstimate.total)) &&
    dueCount > Number(dueEstimate.total)
  ) {
    dueEstimate = null;
  }
  if (!dueEstimate) {
    try {
      const estimate = {
        ...(await availabilityBacklogOffMain()),
        computedAt: new Date().toISOString(),
      };
      setPersistentCache('expired-availability-backlog', estimate);
      dueEstimate = {
        ...withFreshAvailabilityCooldowns(estimate),
        cached: false,
        ageMs: 0,
      };
    } catch (err) {
      error = error || err.message || String(err);
    }
  }

  const value = {
    enabled: EXPIRED_AVAILABILITY_ENABLED,
    running: Boolean(active),
    active,
    cooldowns,
    cooldownRetry,
    scheduledLimit,
    scheduledCron: EXPIRED_AVAILABILITY_CRON,
    latest: latest ? {
      ranAt: latest.ran_at,
      checkedRows: latest.domains_found,
      availableRows: latest.domains_new,
      ok: !latest.error,
      error: latest.error,
    } : null,
    latestAttempt: latestAttempt ? {
      ranAt: latestAttempt.ran_at,
      checkedRows: latestAttempt.domains_found,
      availableRows: latestAttempt.domains_new,
      ok: !latestAttempt.error,
      error: latestAttempt.error,
      noop: Number(latestAttempt.domains_found || 0) === 0 && !latestAttempt.error,
    } : null,
    dueSample,
    dueEstimate,
    error,
  };
  expiredAvailabilityStatusCache = { ts: Date.now(), value };
  return value;
}

function startExpiredAvailabilityWorker(reason, options = {}) {
  if (!EXPIRED_AVAILABILITY_ENABLED) {
    return { ok: false, disabled: true, message: 'Expired availability refresh is disabled' };
  }
  const active = readActiveExpiredAvailabilityLock();
  if (active) {
    return {
      ok: false,
      running: true,
      message: 'Expired availability refresh already running',
      pid: active.pid,
      reason: active.reason,
      startedAt: active.startedAt,
    };
  }

  const activeScrape = readActiveScrapeLock();
  if (activeScrape) {
    return {
      ok: false,
      running: true,
      message: 'Scrape already running; expired availability refresh runs at the end of the scrape',
      pid: activeScrape.pid,
      reason: activeScrape.reason,
      startedAt: activeScrape.startedAt,
    };
  }

  const childArgs = [path.join(__dirname, 'scrape-all.js'), '--expired-availability'];
  const workerEnv = {
    ...process.env,
    DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1',
  };
  if (options.limit) workerEnv.DOMAINSCOUT_EXPIRED_AVAILABILITY_LIMIT = String(options.limit);
  if (options.tlds) {
    const tlds = Array.isArray(options.tlds) ? options.tlds : String(options.tlds).split(',');
    const normalized = [...new Set(tlds
      .map(tld => String(tld || '').trim().toLowerCase())
      .filter(Boolean)
      .map(tld => tld.startsWith('.') ? tld : `.${tld}`))];
    if (normalized.length) workerEnv.DOMAINSCOUT_EXPIRED_AVAILABILITY_TLDS = normalized.join(',');
  }
  if (options.concurrency) workerEnv.DOMAINSCOUT_EXPIRED_AVAILABILITY_CONCURRENCY = String(options.concurrency);
  if (options.delayMs != null) workerEnv.DOMAINSCOUT_EXPIRED_AVAILABILITY_DELAY_MS = String(options.delayMs);

  let command = process.execPath;
  let args = childArgs;
  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
    command = '/usr/bin/nice';
    args = ['-n', '10', process.execPath, ...childArgs];
  }

  fs.mkdirSync(DATA_BASE_PATH, { recursive: true });
  const child = spawn(command, args, {
    cwd: path.join(__dirname, '..'),
    env: workerEnv,
    stdio: 'inherit',
  });

  const lock = {
    pid: child.pid,
    parentPid: process.pid,
    reason,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(EXPIRED_AVAILABILITY_LOCK_PATH, JSON.stringify(lock, null, 2));
  invalidateExpiredBacklogEstimate();
  console.log(`[ExpiredAvailability] Started refresh pid ${child.pid} (${reason})`);

  child.on('exit', (code, signal) => {
    console.log(`[ExpiredAvailability] Refresh pid ${child.pid} finished (${signal || code})`);
    releaseExpiredAvailabilityLock(child.pid);
    invalidateExpiredBacklogEstimate();
    scheduleExpiredAvailabilityCooldownRetry('worker-exit');
    bustCache();
    invalidateStatsCache();
    queueExpiredDogfoodAfterAvailability(reason);
  });

  child.on('error', (err) => {
    console.error('[ExpiredAvailability] Refresh failed to start:', err.message);
    releaseExpiredAvailabilityLock(child.pid);
    invalidateExpiredBacklogEstimate();
  });

  return { ok: true, started: true, pid: child.pid, reason, startedAt: lock.startedAt };
}

function startExpiredAvailabilityWorkerIfDue(reason, options = {}) {
  // The existing worker selects due candidates and handles an empty queue.
  // Previewing here scans the same large database on the web thread, freezing
  // every route and scheduler before the isolated worker can even start.
  return startExpiredAvailabilityWorker(reason, options);
}

let expiredDogfoodRunning = false;
function logExpiredDogfoodRun({ reason, startedAt, code, signal, stdout, stderr }) {
  let report = null;
  try { report = JSON.parse(stdout); } catch (_) {}

  const checkedRows = Array.isArray(report?.results)
    ? report.results.reduce((sum, row) => sum + Number(row.checkedRows || 0), 0)
    : 0;
  const failures = Array.isArray(report?.failures) ? report.failures : [];
  const warnings = Array.isArray(report?.warnings) ? report.warnings : [];
  const ok = code === 0 && failures.length === 0;
  const elapsedMs = Number.isFinite(Date.parse(startedAt)) ? Date.now() - Date.parse(startedAt) : null;
  const liveHealth = Array.isArray(report?.results)
    ? report.results.find(row => row.label === 'live expired availability samples') || null
    : null;
  const registrarHealth = Array.isArray(report?.results)
    ? report.results.find(row => row.label === 'registrar readiness') || null
    : null;
  const visibilityHealth = Array.isArray(report?.results)
    ? report.results.find(row => row.label === 'expired visibility status') || null
    : null;
  const expiredEndpointHealth = Array.isArray(report?.results)
    ? report.results.find(row => row.label === 'expired all-TLD endpoint') || null
    : null;
  const registrarBlockedRefreshHealth = Array.isArray(report?.results)
    ? report.results.find(row => String(row.label || '').startsWith('blocked registrar refresh ')) || null
    : null;
  const noopRefreshHealth = Array.isArray(report?.results)
    ? report.results.find(row => String(row.label || '').startsWith('noop expired refresh ')) || null
    : null;
  const error = ok ? null : JSON.stringify({
    reason,
    code,
    signal,
    elapsedMs,
    failures: failures.slice(0, 10),
    output: failures.length ? undefined : (stderr || stdout || 'no verifier output').slice(-2000),
  });

  try {
    db.prepare(`
      INSERT INTO scrape_log (stream, domains_found, domains_new, error)
      VALUES (@stream, @domains_found, @domains_new, @error)
    `).run({
      stream: 'expired-dogfood',
      domains_found: checkedRows,
      domains_new: ok ? 0 : Math.max(1, failures.length),
      error,
    });
  } catch (err) {
    console.warn('[Dogfood] Failed to persist verifier run:', err.message);
  }

  try {
    setPersistentCache('expired-dogfood-latest', {
      reason,
      startedAt,
      checkedAt: report?.checkedAt || null,
      elapsedMs,
      ok,
      checkedRows,
      failureCount: failures.length,
      warningCount: warnings.length,
      warnings: warnings.slice(0, 10),
      failures: failures.slice(0, 10),
      liveHealth,
      registrarHealth,
      visibilityHealth,
      expiredEndpointHealth,
      registrarBlockedRefreshHealth,
      noopRefreshHealth,
    });
  } catch (err) {
    console.warn('[Dogfood] Failed to cache verifier report:', err.message);
  }

  return {
    report,
    checkedRows,
    failureCount: failures.length,
    warningCount: warnings.length,
    ok,
  };
}

function startExpiredDogfood(reason = 'scheduled') {
  if (!EXPIRED_DOGFOOD_ENABLED) return { ok: false, disabled: true };
  if (expiredDogfoodRunning) return { ok: false, running: true };

  expiredDogfoodRunning = true;
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, [path.join(__dirname, '../scripts/dogfood-expired.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DOMAINSCOUT_BASE_URL: process.env.DOMAINSCOUT_BASE_URL || `http://localhost:${PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk.toString();
    if (stdout.length > 30000) stdout = stdout.slice(-30000);
  });
  child.stderr.on('data', chunk => {
    stderr += chunk.toString();
    if (stderr.length > 10000) stderr = stderr.slice(-10000);
  });
  child.on('exit', (code, signal) => {
    expiredDogfoodRunning = false;
    const elapsed = ((Date.now() - Date.parse(startedAt)) / 1000).toFixed(1);
    const persisted = logExpiredDogfoodRun({ reason, startedAt, code, signal, stdout, stderr });
    if (persisted.ok) {
      console.log(`[Dogfood] Expired verifier passed (${reason}) in ${elapsed}s (${persisted.checkedRows} checked, ${persisted.warningCount} warnings)`);
      return;
    }
    const failureText = persisted.report?.failures?.length
      ? JSON.stringify(persisted.report.failures.slice(0, 5))
      : (stderr || stdout || 'no verifier output').slice(-2000);
    console.warn(`[Dogfood] Expired verifier failed (${reason}, ${signal || code}) in ${elapsed}s: ${failureText}`);
  });
  child.on('error', (err) => {
    expiredDogfoodRunning = false;
    console.warn('[Dogfood] Expired verifier failed to start:', err.message);
  });

  return { ok: true, started: true, pid: child.pid, startedAt };
}

function queueExpiredDogfoodAfterAvailability(reason = 'availability-refresh') {
  if (process.env.DOMAINSCOUT_EXPIRED_DOGFOOD_AFTER_AVAILABILITY === '0') return;
  const delayMs = Math.max(
    0,
    Math.min(60_000, parseInt(process.env.DOMAINSCOUT_EXPIRED_DOGFOOD_AFTER_AVAILABILITY_DELAY_MS || '2000', 10) || 2000)
  );
  setTimeout(() => {
    const result = startExpiredDogfood(`post-${reason}`);
    if (result.ok) return;
    if (result.disabled || result.running) return;
    console.log('[Dogfood] Post-availability expired verifier skipped');
  }, delayMs);
}

function getExpiredDogfoodStatus() {
  const rawCachedExpiredDogfood = getPersistentCache('expired-dogfood-latest')?.value || null;
  const cachedExpiredDogfood = withFreshDogfoodCooldowns(rawCachedExpiredDogfood);
  const latestExpiredDogfood = db.prepare(`
    SELECT ran_at, domains_found, domains_new, error
    FROM scrape_log
    WHERE stream = 'expired-dogfood'
    ORDER BY ran_at DESC, id DESC
    LIMIT 1
  `).get() || null;
  const ageMs = latestExpiredDogfood ? persistentCacheAgeMs(latestExpiredDogfood.ran_at) : null;
  const maxAgeMs = getExpiredDogfoodMaxAgeMs();
  return {
    enabled: EXPIRED_DOGFOOD_ENABLED,
    running: expiredDogfoodRunning,
    scheduledCron: EXPIRED_DOGFOOD_CRON,
    latest: latestExpiredDogfood ? {
      ranAt: latestExpiredDogfood.ran_at,
      checkedRows: latestExpiredDogfood.domains_found,
      failureCount: latestExpiredDogfood.domains_new,
      warningCount: cachedExpiredDogfood?.warningCount ?? null,
      ageMs,
      maxAgeMs,
      stale: ageMs > maxAgeMs,
      ok: !latestExpiredDogfood.error,
      error: latestExpiredDogfood.error,
      warnings: cachedExpiredDogfood?.warnings || [],
      liveHealth: cachedExpiredDogfood?.liveHealth || null,
      registrarHealth: cachedExpiredDogfood?.registrarHealth || null,
      visibilityHealth: cachedExpiredDogfood?.visibilityHealth || null,
      expiredEndpointHealth: cachedExpiredDogfood?.expiredEndpointHealth || null,
      registrarBlockedRefreshHealth: cachedExpiredDogfood?.registrarBlockedRefreshHealth || null,
      noopRefreshHealth: cachedExpiredDogfood?.noopRefreshHealth || null,
    } : null,
  };
}

function readActiveGoDaddyRefreshLock() {
  if (!fs.existsSync(GODADDY_REFRESH_LOCK_PATH)) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(GODADDY_REFRESH_LOCK_PATH, 'utf8'));
    if (isProcessAlive(lock.pid)) return lock;
    fs.unlinkSync(GODADDY_REFRESH_LOCK_PATH);
  } catch (_) {
    try { fs.unlinkSync(GODADDY_REFRESH_LOCK_PATH); } catch (_) {}
  }
  return null;
}

function releaseGoDaddyRefreshLock(pid) {
  try {
    const lock = JSON.parse(fs.readFileSync(GODADDY_REFRESH_LOCK_PATH, 'utf8'));
    if (Number(lock.pid) === Number(pid)) fs.unlinkSync(GODADDY_REFRESH_LOCK_PATH);
  } catch (_) {}
}

function goDaddyInventoryMeta() {
  const streams = ['godaddy-auction', 'godaddy-closeout'];
  const byStream = Object.fromEntries(streams.map(stream => [stream, getGoDaddyInventoryCacheMeta(stream)]));
  const ages = Object.values(byStream).map(meta => meta?.ageMs).filter(Number.isFinite);
  const healthByStream = Object.fromEntries(streams.map(stream => [
    stream,
    evaluateSnapshotHealth(byStream[stream], {
      maxAgeMs: GODADDY_SERVE_MAX_AGE_MS,
      minCount: stream === 'godaddy-auction' ? 10000 : 1000,
    }),
  ]));
  return {
    byStream,
    healthByStream,
    current: streams.every(stream => healthByStream[stream].current),
    serveable: streams.every(stream => healthByStream[stream].serveable),
    maxAgeMs: ages.length ? Math.max(...ages) : Infinity,
    oldestGeneratedAt: Object.values(byStream)
      .map(meta => meta?.generatedAt)
      .filter(Boolean)
      .sort()[0] || null,
    automaticRefresh: {
      enabled: BACKGROUND_BULK_REFRESH_ENABLED,
      lastScheduledAt: lastGoDaddyBackgroundScheduleAt,
    },
  };
}

const GODADDY_REFRESH_MAX_AGE_MS = Math.max(
  60_000,
  parseInt(process.env.DOMAINSCOUT_GODADDY_REFRESH_MAX_AGE_MS || String(15 * 60_000), 10)
);
const GODADDY_SERVE_MAX_AGE_MS = Math.max(
  GODADDY_REFRESH_MAX_AGE_MS,
  parseInt(process.env.DOMAINSCOUT_GODADDY_SERVE_MAX_AGE_MS || String(2 * 60 * 60_000), 10)
);
const GODADDY_BACKGROUND_REFRESH_MAX_AGE_MS = Math.min(
  GODADDY_SERVE_MAX_AGE_MS,
  Math.max(
    GODADDY_REFRESH_MAX_AGE_MS,
    parseInt(process.env.DOMAINSCOUT_GODADDY_BACKGROUND_REFRESH_MAX_AGE_MS || String(75 * 60_000), 10)
  )
);
// The refresh child gets a heap ceiling of half the container's memory limit,
// so a refresh that outgrows it fails alone (V8 out of memory, exit code)
// instead of the kernel killing it, the Sale Watch scan or the whole container.
const { heavyJobGate, runWithHeavyJobGate, runWithMaintenanceJobGate, containerMemoryLimitBytes, childHeapCeilingMb, failureBackoffMs } = require('./heavy-job-gate');

function scheduleWhenHeavyGateFree(label, delayMs, runFn, maxAttempts = 15) {
  let attempts = 0;
  const attempt = () => {
    const activeHeavy = heavyJobGate.current();
    if (activeHeavy && attempts < maxAttempts) {
      attempts += 1;
      console.log(`[Startup] Deferring ${label} while heavy job "${activeHeavy.name}" is active (retry ${attempts}/${maxAttempts} in 60s)`);
      const retry = setTimeout(attempt, 60_000);
      retry.unref?.();
      return;
    }
    runFn();
  };
  const timer = setTimeout(attempt, delayMs);
  timer.unref?.();
  return timer;
}
const { startFileCacheBudget, cleanupAfterResponse } = require('./file-cache-budget');
const { startPhasedHeavyChild } = require('./phased-heavy-child');
const CT_LAUNCH_STORE_FILES = new Set(['launches.db', 'launches.db-wal'].map(name => path.join(DATA_BASE_PATH, 'universe', 'ct', name)));
const fileCacheBudget = process.env.RAILWAY_VOLUME_MOUNT_PATH ? startFileCacheBudget({
  dataDir: DATA_BASE_PATH,
  // DONTNEED drops only clean pages, but do not make the current owner refetch
  // its own working set. Unrelated databases are safe to release during a long
  // network/SQLite job, keeping one 55-minute wave from pinning every prior job.
  protectedFile: file => {
    // The launch detector never stops working on its store: every certificate
    // it reads is a handful of lookups and one insert there. Released with the
    // rest every two minutes, each lookup went back to disk and the detector
    // read about 160 entries a second against the thousands the logs add, so
    // the live feed fell hours behind after every restart. Its working set
    // stays cached; the kernel still reclaims it under real memory pressure.
    if (CT_LAUNCH_STORE_FILES.has(file)) return true;
    const names = [heavyJobGate.current()?.name, heavyJobGate.maintenanceCurrent()?.name].filter(Boolean);
    if (names.some(name => name.startsWith('sale-watch'))) {
      if (file === path.join(DATA_BASE_PATH, 'sale_watch.db') || file === path.join(DATA_BASE_PATH, 'sale_watch.db-wal') || file === path.join(DATA_BASE_PATH, 'sale-watch-discovery.json')) return true;
    }
    if (names.includes('live-feed-public-store') && file.includes(`${path.sep}sites${path.sep}public-feed-v2.sqlite`)) return true;
    return false;
  },
  thresholdBytes: Math.max(1 * 1024 ** 3, Number(process.env.DOMAINSCOUT_FILE_CACHE_BUDGET_BYTES) || 4 * 1024 ** 3),
}) : null;
const GODADDY_REFRESH_MAX_OLD_SPACE_MB = childHeapCeilingMb({
  explicit: process.env.DOMAINSCOUT_GODADDY_REFRESH_MAX_OLD_SPACE_MB,
  limitBytes: containerMemoryLimitBytes(),
  share: 0.28,
  minMb: 2048,
});
let lastGoDaddyRefreshAttempt = 0;
let goDaddyRefreshFailures = 0;
let goDaddyRefreshNotBeforeMs = 0;
let lastGoDaddyBackgroundScheduleAt = null;

function goDaddyStreamHealth(stream) {
  const health = evaluateSnapshotHealth(getGoDaddyInventoryCacheMeta(stream), {
    maxAgeMs: GODADDY_SERVE_MAX_AGE_MS,
    minCount: stream === 'godaddy-auction' ? 10000 : 1000,
  });
  return {
    ...health,
    automaticRefresh: {
      enabled: BACKGROUND_BULK_REFRESH_ENABLED,
      lastScheduledAt: lastGoDaddyBackgroundScheduleAt,
    },
  };
}

function prewarmGoDaddyQueryWorker(streams) {
  if (!GODADDY_WORKER_ENABLED) return;
  setImmediate(() => {
    for (const stream of streams) {
      _gdWorkerReadyByStream.delete(stream);
      _gdWorkerWarmingByStream.add(stream);
      goDaddyWorkerQuery({ operation: 'warm', stream }, 180_000)
        .catch(err => {
          _gdWorkerWarmingByStream.delete(stream);
          console.warn(`[GoDaddy] query index pre-warm failed for ${stream}:`, err.message);
        });
    }
  });
}

function startGoDaddyRefreshWorker(reason, { force = false, maxAgeMs = GODADDY_REFRESH_MAX_AGE_MS } = {}) {
  const active = readActiveGoDaddyRefreshLock();
  const meta = goDaddyInventoryMeta();
  const stale = !meta.serveable || meta.maxAgeMs > maxAgeMs;

  if (active) {
    return { ok: false, running: true, stale, pid: active.pid, startedAt: active.startedAt, meta };
  }
  if (!force && !stale) return { ok: true, started: false, stale: false, meta };

  const now = Date.now();
  if (!force && now - lastGoDaddyRefreshAttempt < 60_000) {
    return { ok: true, started: false, stale, throttled: true, meta };
  }
  // After a failed refresh the automatic attempts back off (5 min, doubling to
  // an hour); a person's explicit request is still honored at once.
  if (!force && now < goDaddyRefreshNotBeforeMs) {
    return { ok: true, started: false, stale, throttled: true, backoffUntil: new Date(goDaddyRefreshNotBeforeMs).toISOString(), failures: goDaddyRefreshFailures, meta };
  }
  // One memory-heavy job at a time: wait out the Sale Watch discovery scan.
  const releaseHeavyJob = heavyJobGate.acquire('godaddy-inventory-refresh');
  if (!releaseHeavyJob) {
    return { ok: true, started: false, stale, throttled: true, waitingFor: heavyJobGate.current(), meta };
  }
  lastGoDaddyRefreshAttempt = now;

  try {
    fs.mkdirSync(DATA_BASE_PATH, { recursive: true });
  } catch (err) {
    console.error('[GoDaddy] Could not prepare the refresh lock directory:', err.message);
    releaseHeavyJob();
    return { ok: false, started: false, stale, error: err.message, meta };
  }
  const childArgs = [path.join(__dirname, 'scrape-all.js'), '--godaddy-cache-only'];
  let command = process.execPath;
  let args = childArgs;
  // Publishing the full board is intentionally background work. On macOS the
  // parse/sort/write phase can otherwise compete evenly with the interactive web
  // process and make filters look frozen despite running in a separate process.
  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
    command = '/usr/bin/nice';
    args = ['-n', '10', process.execPath, ...childArgs];
  }
  let child;
  try {
    child = spawn(command, args, {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        DOMAINSCOUT_SCRAPE_REASON: reason,
        DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --max-old-space-size=${GODADDY_REFRESH_MAX_OLD_SPACE_MB}`.trim(),
      },
      stdio: 'inherit',
    });
  } catch (err) {
    releaseHeavyJob();
    console.error('[GoDaddy] Live inventory refresh spawn threw:', err.message);
    return { ok: false, started: false, stale, error: err.message, meta };
  }

  const lock = {
    pid: child.pid,
    parentPid: process.pid,
    reason,
    startedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(GODADDY_REFRESH_LOCK_PATH, JSON.stringify(lock, null, 2));
  } catch (err) {
    // A full or temporarily read-only disk must not take down the interactive
    // server. Stop the now-untracked worker and leave the current snapshot
    // serveable; a later bounded refresh attempt can retry safely.
    console.error('[GoDaddy] Could not publish the refresh lock:', err.message);
    try { child.kill('SIGTERM'); } catch (_) { /* process may already be gone */ }
    releaseHeavyJob();
    return { ok: false, started: false, stale, error: err.message, meta };
  }
  console.log(`[GoDaddy] Started live inventory refresh pid ${child.pid} (${reason}; heap ceiling ${GODADDY_REFRESH_MAX_OLD_SPACE_MB} MB)`);

  child.on('exit', (code, signal) => {
    releaseHeavyJob();
    if (code === 0) { goDaddyRefreshFailures = 0; goDaddyRefreshNotBeforeMs = 0; }
    else {
      goDaddyRefreshFailures += 1;
      goDaddyRefreshNotBeforeMs = Date.now() + failureBackoffMs(goDaddyRefreshFailures);
      // If the child was killed abruptly (e.g. SIGKILL/OOM) before its catch block
      // could run, clear any dangling 'running' journal entry so health never stays
      // wedged in refreshing: true.
      const failedAt = new Date().toISOString();
      const failureError = signal ? `refresh process killed by ${signal}` : `refresh process exited with code ${code}`;
      const journal = readRefreshJournal(path.join(DATA_BASE_PATH, 'external-snapshot-refresh.json'));
      for (const stream of ['godaddy-auction', 'godaddy-closeout']) {
        try {
          if (journal[stream]?.status === 'running') {
            recordGoDaddyRefreshEvent(stream, {
              status: 'failed',
              reason,
              startedAt: journal[stream].startedAt || lock.startedAt,
              completedAt: failedAt,
              error: failureError,
            });
          }
        } catch (_) {}
      }
    }
    console.log(`[GoDaddy] Live inventory refresh pid ${child.pid} finished (${signal || code})${code === 0 ? '' : `; failure ${goDaddyRefreshFailures}, next automatic attempt after ${new Date(goDaddyRefreshNotBeforeMs).toISOString()}`}`);
    releaseGoDaddyRefreshLock(child.pid);
    bustCache();
    invalidateStatsCache();
    // Parse refreshed snapshots only in the query worker. Materializing the full index
    // and domain map in the web process can pressure memory hard enough to stall every
    // HTTP request on desktop machines. Main-thread fallback caches remain lazy.
    // The desktop opens on auctions. Warming the secondary closeout snapshot in
    // the same worker queues the visible auction page behind a second large parse
    // and can strand WebKit until its request times out. Warm only the opening
    // projection here; closeout keeps its own first-view retry and refresh warm-up.
    if (code === 0) {
      const refreshedMeta = goDaddyInventoryMeta();
      const unchanged = ['godaddy-auction', 'godaddy-closeout'].every(stream => {
        const attempt = refreshedMeta.byStream[stream]?.lastAttempt;
        return attempt?.status === 'unchanged' && attempt.reason === reason;
      });
      if (unchanged) {
        console.log('[GoDaddy] Source identities revalidated unchanged; preserving query worker and sibling-scan generation');
      } else {
        recycleGoDaddyQueryWorker(['godaddy-auction']);
        setTimeout(() => {
          try { marketSiblingScanSupervisor.tick(); } catch (error) { console.warn(`[MarketSibling] post-refresh tick failed: ${error.message}`); }
        }, 1_000);
      }
    }
  });

  child.on('error', (err) => {
    console.error('[GoDaddy] Live inventory refresh failed to start:', err.message);
    releaseHeavyJob();
    releaseGoDaddyRefreshLock(child.pid);
  });

  return { ok: true, started: true, stale, pid: child.pid, startedAt: lock.startedAt, meta };
}

function attachZoneIndex() {
  if (_zoneIndexAttached) return;
  const zoneDbPath = path.join(DATA_BASE_PATH, 'zone_index.db');
  if (!fs.existsSync(zoneDbPath)) return;
  try {
    db.exec(`ATTACH DATABASE '${zoneDbPath}' AS zi`);
    _zoneIndexAttached = true;
    console.log('[ZoneFilter] zone_index.db attached for cross-DB filtering');
  } catch (err) {
    if (!err.message.includes('already')) console.warn('[ZoneFilter] ATTACH failed:', err.message);
  }
}

function domainBaseName(domain) {
  const d = String(domain || '').toLowerCase();
  const dot = d.lastIndexOf('.');
  return dot > 0 ? d.slice(0, dot) : d;
}

function normalizeBaseNameInput(value) {
  let clean = String(value || '').trim().toLowerCase();
  clean = clean.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  clean = clean.replace(/^www\./, '');
  if (clean.includes('.')) clean = clean.slice(0, clean.indexOf('.'));
  return clean.replace(/[^a-z0-9-]/g, '').slice(0, 80);
}

function baseNameSql(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `LOWER(SUBSTR(${p}domain, 1, INSTR(${p}domain, '.') - 1))`;
}

// SQL fragment listing every base_name known to be registered in the @<key> TLD,
// across all known-positive sources (only a current full-zone receipt proves negatives):
//   1. internal domains rows (this TLD appears as a listing somewhere)
//   2. the gTLD zone index (zi.zone_names) — exhaustive for CZDS gTLDs
//   3. the DNS cache (tld_check_cache.taken_json) — known-positive partial
//      observations for .ai/.io/.co and other TLDs, never complete negatives.
// Source 3 is what the old takenIn filter ignored, so ".ai"/".io" under-matched.
function takenInSubquery(key) {
  const cache = `SELECT tc.base_name FROM tld_check_cache tc, json_each(tc.taken_json) je WHERE je.value = @${key}`;
  const zone = _zoneIndexAttached ? `UNION SELECT base_name FROM zi.zone_names WHERE tld = @${key}\n      ` : '';
  return `(
      SELECT base_name FROM domains WHERE tld = @${key}
      ${zone}UNION ${cache}
    )`;
}

// Correlated-EXISTS form of the takenIn filter. The old `base_name IN (UNION of
// domains/zone_names/cache WHERE tld=X)` MATERIALIZED the entire registered set for X
// — for .com that is ~171M zone_names rows, which table-scanned and froze the whole
// single-threaded server (every other request queued behind it). EXISTS lets the
// planner point-look-up each candidate row's base in the (base_name,tld) PK instead,
// keeping all three sources. `base` is the OUTER base_name reference (the caller's
// table alias, e.g. 'd.base_name') so the inner aliases (d2/z/tc) never shadow it.
// Cached set of TLDs actually present in the gTLD zone index (the authoritative
// zone_indexed_tlds list, ~1080 rows, ~2ms to load, stored without leading dot). Used to
// skip the zone EXISTS for TLDs that have ZERO zone rows (every ccTLD: .io/.ai/.co). 15-min
// TTL so a newly-indexed gTLD is recognized soon; null when the index isn't attached/readable
// → callers fall back to including the zone clause (correct, just slower).
let _zoneIndexedTldSet = null;
let _zoneIndexedTldSetAt = 0;
function getZoneIndexedTldSet() {
  if (!_zoneIndexAttached) return null;
  if (_zoneIndexedTldSet && (Date.now() - _zoneIndexedTldSetAt) < 15 * 60_000) return _zoneIndexedTldSet;
  try {
    // Only a non-empty, current receipt can make every missing base_name a proven
    // negative. Zero-row placeholders and stale snapshots are evidence gaps; treating
    // them as authoritative both blocked ccTLD index-drive and mislabeled unknown names.
    const rows = db.prepare(`
      SELECT tld FROM zi.zone_indexed_tlds
      WHERE record_count > 0
        AND datetime(file_date) >= datetime('now', '-48 hours')
        AND datetime(file_date) <= datetime('now')
    `).all();
    _zoneIndexedTldSet = new Set(rows.map(r => String(r.tld || '').replace(/^\./, '').toLowerCase()));
    _zoneIndexedTldSetAt = Date.now();
  } catch { return _zoneIndexedTldSet; /* stale-but-usable, or null */ }
  return _zoneIndexedTldSet;
}

// cctld_taken_idx: an inverted (tld -> base_name) index of tld_check_cache, maintained
// by the materialize-auction-tlds loop + focus-cctld service. Lets a ccTLD takenIn
// filter (e.g. taken in .ai) be driven from the ~handful of .ai-taken base_names and
// JOINed to the auction set, instead of producing the 60k-row TAKENIN_SCAN_CAP window
// and probing the 888k-row cache per row (which cost ~4s x2 = 12-18s AND silently
// undercounted matches beyond the window). 30x faster and EXACT. Cached readiness.
const _cctldIdxState = new Map();
let _cctldIndexChild = null;
function startCctldIndexWorker(reason = 'scheduled') {
  if (process.env.DOMAINSCOUT_CCTLD_INDEX_WORKER === '0') return { started: false, disabled: true };
  if (reason === 'scheduled' && heavyJobGate.current()) return { started: false, deferred: true };
  if (_cctldIndexChild) return { started: false, running: true };
  const child = spawn(process.execPath, [path.join(__dirname, 'cctld-index-worker.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  _cctldIndexChild = child;
  child.stdout.on('data', chunk => console.log(`[ccTLD index:${reason}] ${String(chunk).trim()}`));
  child.stderr.on('data', chunk => console.warn(`[ccTLD index:${reason}] ${String(chunk).trim()}`));
  child.on('exit', code => {
    _cctldIndexChild = null;
    _cctldIdxState.clear();
    _takenProjectionCache.clear();
    if (code !== 0) console.warn(`[ccTLD index:${reason}] worker exited ${code}`);
  });
  child.on('error', err => {
    _cctldIndexChild = null;
    _cctldIdxState.clear();
    console.warn(`[ccTLD index:${reason}] spawn failed: ${err.message}`);
  });
  return { started: true, pid: child.pid };
}

// A selected ccTLD filter over live market inventory is complete only after every
// candidate in the exact provider snapshot has a decisive registration result. The
// scan runs out of process and the API fails closed while it is incomplete.
const _marketSiblingScanChildren = new Map();
function marketSiblingSourceKey(query) {
  const values = String(query?.tld || '').split(',').map(normalizeTld).filter(Boolean).sort();
  return values.length ? [...new Set(values)].join(',') : '*';
}

function marketSiblingTargetKey(query) {
  return normalizeTakenInTlds(query?.takenIn).sort().join(',');
}

function marketSiblingScanState(stream, sourceTlds, targetTlds, dateWindow = null) {
  try {
    const targetKey = marketSiblingTargetIdentity(targetTlds, dateWindow);
    return db.prepare(`
      SELECT * FROM market_sibling_scan
      WHERE stream = @stream AND source_tlds = @sourceTlds AND target_tlds = @targetTlds
    `).get({ stream, sourceTlds, targetTlds: targetKey }) || null;
  } catch { return null; }
}

function startMarketSiblingScan({ stream, sourceTlds, targetTlds, meta, reason = 'selected-tld-view', dateWindow = null }) {
  if (process.env.DOMAINSCOUT_MARKET_SIBLING_AUTOSCAN === '0') {
    return { started: false, disabled: true };
  }
  if (!meta?.snapshotSha256 || !targetTlds) return { started: false, error: 'missing-inventory-evidence' };
  const targetIdentity = marketSiblingTargetIdentity(targetTlds, dateWindow);
  const key = `${stream}:${sourceTlds}:${targetIdentity}`;
  const existing = _marketSiblingScanChildren.get(key);
  if (existing) return { started: false, running: existing.status !== 'waiting', queued: existing.status === 'waiting', pid: existing.pid || null };
  const spec = { stream, sourceTlds, targetTlds, dateWindow: normalizeMarketSiblingDateWindow(dateWindow) };
  let failureReason = '';
  const job = startPhasedHeavyChild({
    gate: heavyJobGate,
    name: `market-sibling-scan:${key}`,
    spawnChild: () => spawn(process.execPath, ['--expose-gc', path.join(__dirname, 'market-sibling-scan-worker.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1',
          MARKET_SIBLING_STREAM: stream,
          MARKET_SIBLING_SOURCE_TLDS: sourceTlds,
          MARKET_SIBLING_TARGET_TLDS: targetTlds,
          MARKET_SIBLING_DATE_WINDOW: dateWindow || '',
          MARKET_SIBLING_SNAPSHOT_SHA256: meta.snapshotSha256,
          MARKET_SIBLING_SNAPSHOT_GENERATED_AT: meta.generatedAt || '',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    onChild: child => {
      child.stdout.on('data', chunk => console.log(`[MarketSibling:${reason}] ${String(chunk).trim()}`));
      child.stderr.on('data', chunk => console.warn(`[MarketSibling:${reason}] ${String(chunk).trim()}`));
      child.on('message', message => { if (message?.type === 'scan-failed') failureReason = String(message.error || ''); });
    },
    onPhase: message => {
      console.log(`[MarketSibling:${reason}] released provider snapshot memory; continuing ${Number(message?.candidateCount || 0).toLocaleString()} candidates`);
    },
    onTerminal: terminal => {
      if (terminal.kind === 'spawn-error' || terminal.kind === 'error' || terminal.kind === 'admission-error') {
        console.warn(`[MarketSibling:${reason}] worker failed: ${terminal.detail?.message || terminal.detail}`);
      } else if (Number(terminal.detail) !== 0) {
        console.warn(`[MarketSibling:${reason}] worker exited ${terminal.detail}`);
      }
      bustCache();
      _takenTldPositiveCache.clear();
      _takenProjectionCache.clear();
      _cctldIdxState.clear();
      if (_marketSiblingScanChildren.get(key) === job) _marketSiblingScanChildren.delete(key);
      // The supervisor judges completion from the stored receipt and retries
      // with backoff until this snapshot's scan is complete.
      const terminalError = terminal.kind === 'exit'
        ? (Number(terminal.detail) === 0 ? null : (failureReason || `worker exited ${terminal.detail}`))
        : String(terminal.detail?.message || terminal.detail || terminal.kind);
      marketSiblingScanSupervisor.noteTerminal(spec, { error: terminalError });
    },
  });
  _marketSiblingScanChildren.set(key, job);
  marketSiblingScanSupervisor.noteStarted(spec, meta);
  const holder = heavyJobGate.current();
  return { started: job.status !== 'waiting', queued: job.status === 'waiting', pid: job.pid, waitingFor: holder };
}

// Owns retry and health for every sibling scan (server/market-sibling-scan-supervisor.js).
// The standing .com -> .ai auction scan is watched: it is started for each new
// snapshot and retried until complete without anyone opening the view.
const marketSiblingScanSupervisor = createMarketSiblingScanSupervisor({
  startScan: (spec, meta, reason) => startMarketSiblingScan({ ...spec, meta, reason }),
  readState: spec => marketSiblingScanState(spec.stream, spec.sourceTlds, spec.targetTlds, spec.dateWindow),
  getMeta: stream => getGoDaddyInventoryCacheMeta(stream),
  isActive: spec => _marketSiblingScanChildren.has(`${spec.stream}:${spec.sourceTlds}:${marketSiblingTargetIdentity(spec.targetTlds, spec.dateWindow)}`),
});

function marketSiblingScanHealth() {
  if (process.env.DOMAINSCOUT_MARKET_SIBLING_AUTOSCAN === '0') return { status: 'disabled', scans: [], alerts: [] };
  try {
    const health = marketSiblingScanSupervisor.health();
    health.heavyJobGate = heavyJobGate.current();
    return health;
  } catch (error) {
    return { status: 'failed', scans: [], alerts: [`Taken-in scan health unavailable: ${error.message}`] };
  }
}

function isCompleteMarketSiblingState(state, meta, cutoffMs = 0) {
  const completedAt = Date.parse(state?.completed_at || '');
  return Boolean(
    state && state.status === 'complete' && state.snapshot_sha256 === meta?.snapshotSha256 &&
    Number(state.checked_count) === Number(state.pair_count) && Number(state.unknown_count) === 0 &&
    (!cutoffMs || (Number.isFinite(completedAt) && completedAt >= cutoffMs))
  );
}

function findCompleteMarketSiblingState(stream, sourceTlds, targetKey, meta, cutoffMs = 0) {
  const exact = marketSiblingScanState(stream, sourceTlds, targetKey);
  if (isCompleteMarketSiblingState(exact, meta, cutoffMs)) return exact;
  if (sourceTlds !== '*') {
    const wildcard = marketSiblingScanState(stream, '*', targetKey);
    if (isCompleteMarketSiblingState(wildcard, meta, cutoffMs)) return wildcard;
  }
  return null;
}

function requireCompleteMarketSiblingCoverage(query, stream, meta) {
  const sourceTlds = marketSiblingSourceKey(query);
  const targetTlds = marketSiblingTargetKey(query);
  const direct = findCompleteMarketSiblingState(stream, sourceTlds, targetTlds, meta, 0);
  if (direct) return { complete: true, sourceTlds, targetTlds, state: direct };
  const targets = normalizeTakenInTlds(query?.takenIn);
  if (targets.length > 1) {
    const perTarget = targets.map(tld => findCompleteMarketSiblingState(stream, sourceTlds, tld, meta, 0));
    if (perTarget.every(Boolean)) {
      return { complete: true, sourceTlds, targetTlds, state: perTarget[0] };
    }
  }
  const state = marketSiblingScanState(stream, sourceTlds, targetTlds);
  startMarketSiblingScan({ stream, sourceTlds, targetTlds, meta });
  return { complete: false, sourceTlds, targetTlds, state };
}

function cctldTakenIdxReady(tlds = []) {
  const normalized = normalizeTakenInTlds(tlds).sort();
  if (!normalized.length) return false;
  const cacheKey = normalized.join(',');
  const cached = _cctldIdxState.get(cacheKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.ready;
  let ready = false;
  try {
    const placeholders = normalized.map((_, i) => `@cctldReady${i}`).join(',');
    const params = Object.fromEntries(normalized.map((tld, i) => [`cctldReady${i}`, tld]));
    const row = db.prepare(`
      SELECT COUNT(DISTINCT tld) AS n
      FROM cctld_taken_idx
      WHERE tld IN (${placeholders})
    `).get(params);
    ready = Number(row?.n || 0) === normalized.length;
  } catch { ready = false; }
  _cctldIdxState.set(cacheKey, { at: Date.now(), ready });
  return ready;
}

function takenInExists(key, tldValue) {
  // Reference the OUTER row's base via LOWER(SUBSTR(domain,…)) — `domain` is a column
  // the inner tables (zone_names, tld_check_cache) do NOT have, so it binds to the
  // outer table regardless of its alias (`domains` in the fast path, `d` in the dedupe
  // path, etc.). This avoids the old `base_name IN (UNION …)` that materialized the
  // entire registered set for the TLD (~171M rows for .com → server freeze). zone_names
  // (all gTLD registrations) + tld_check_cache (live-checked ccTLDs like .ai/.io) cover
  // the universe; each EXISTS is a (base_name,tld) PK point lookup per candidate row.
  const ob = `LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1))`;
  // Skip the zone EXISTS for a TLD with no zone rows (every ccTLD): it's always false yet
  // faults the 181M-row zone index per candidate (~247ms warm, and dominates the ~12s cold
  // takenIn=.io). tld_check_cache is the authoritative source for ccTLDs, so the result set
  // is unchanged. Falls back to including the zone clause when membership is unknown.
  const zoneSet = getZoneIndexedTldSet();
  const tldInZone = zoneSet ? zoneSet.has(String(tldValue || '').replace(/^\./, '').toLowerCase()) : _zoneIndexAttached;
  const zone = (_zoneIndexAttached && tldInZone)
    ? `EXISTS(SELECT 1 FROM zi.zone_names z WHERE z.tld = @${key} AND z.base_name = ${ob}) OR `
    : '';
  return `(${zone}EXISTS(SELECT 1 FROM tld_check_cache tc, json_each(tc.taken_json) je WHERE je.value = @${key} AND tc.base_name = ${ob}))`;
}

function normalizeTakenInTlds(value, max = 8) {
  const normalized = String(value || '').split(',').map(normalizeTld).filter(Boolean);
  return [...new Set(normalized)].slice(0, max);
}

// Return SQL expressions for the three evidence states behind a sibling-TLD facet.
// A positive registration hit can come from any existing source. A negative result is
// stricter: it is only confirmed when the target TLD has an authoritative zone snapshot,
// the current full-universe cache covered it, or a focused cache source names that exact
// TLD. This prevents a partial dns-focus:ai+io row from silently claiming .dev is free.
function takenInEvidenceSql(key, tldValue) {
  const outerBase = `LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1))`;
  const zoneSet = getZoneIndexedTldSet();
  const bareTld = String(tldValue || '').replace(/^\./, '').toLowerCase();
  const zoneQueryable = _zoneIndexAttached && (!zoneSet || zoneSet.has(bareTld));
  const zoneAuthoritative = Boolean(_zoneIndexAttached && zoneSet && zoneSet.has(bareTld));
  const zoneTaken = zoneQueryable
    ? `EXISTS(SELECT 1 FROM zi.zone_names z WHERE z.tld = @${key} AND z.base_name = ${outerBase})`
    : '0';
  const cacheTaken = `EXISTS(SELECT 1 FROM tld_check_cache tc, json_each(tc.taken_json) je WHERE je.value = @${key} AND tc.base_name = ${outerBase})`;
  const focusedTaken = `EXISTS(
    SELECT 1 FROM sibling_tld_status sibling_status
    WHERE sibling_status.base_name = ${outerBase}
      AND sibling_status.tld = @${key}
      AND sibling_status.status = 'taken'
  )`;
  const focusedChecked = `EXISTS(
    SELECT 1 FROM sibling_tld_status sibling_status
    WHERE sibling_status.base_name = ${outerBase}
      AND sibling_status.tld = @${key}
  )`;
  const taken = `(${zoneTaken} OR ${cacheTaken} OR ${focusedTaken})`;
  const cacheCovered = `EXISTS(
    SELECT 1 FROM tld_check_cache coverage
    WHERE coverage.base_name = ${outerBase}
      AND coverage.universe_id = @takenInUniverseId
      AND coverage.universe_version = @takenInUniverseVersion
      AND coverage.checked_count = coverage.total_count
      AND coverage.total_count = @takenInUniverseCount
      AND coverage.coverage_status = 'complete'
      AND coverage.failures_json = '[]'
  )`;
  const checked = zoneAuthoritative ? '1' : `(${taken} OR ${cacheCovered} OR ${focusedChecked})`;
  const notTaken = `((${checked}) AND NOT (${taken}))`;
  return { taken, checked, notTaken, zoneAuthoritative };
}

const BASE_TLD_COUNTS_STATE_KEY = 'base_tld_counts_state';

function getBaseTldCountsSnapshot() {
  const domainBases = db.prepare(`
    SELECT COUNT(*) AS n
    FROM (
      SELECT base_name
      FROM domains
      WHERE base_name IS NOT NULL AND base_name != ''
      GROUP BY base_name
    )
  `).get().n;
  const materializedRows = db.prepare('SELECT COUNT(*) AS n FROM base_tld_counts').get().n;
  const zoneStats = getZoneIndexStats();
  return {
    domainBases,
    materializedRows,
    zoneTlds: zoneStats.tlds || 0,
    zoneNames: zoneStats.names || 0,
  };
}

function shouldSkipBaseTldCountSync(snapshot, force) {
  if (force || snapshot.materializedRows === 0) return false;
  if (snapshot.materializedRows < snapshot.domainBases) return false;

  const cached = getPersistentCache(BASE_TLD_COUNTS_STATE_KEY)?.value;
  if (!cached) return false;

  return cached.domainBases === snapshot.domainBases &&
    cached.zoneTlds === snapshot.zoneTlds &&
    cached.zoneNames === snapshot.zoneNames;
}

function syncDomainTldCountsFromVerifiedCache() {
  const universe = getSupportedTldUniverse();
  if (!universe.authoritative) return 0;
  const result = db.prepare(`
    UPDATE domains
    SET tlds_taken = (
          SELECT count FROM tld_check_cache tc
          WHERE tc.base_name = domains.base_name
            AND tc.universe_id = @universeId
            AND tc.universe_version = @universeVersion
            AND tc.checked_count = tc.total_count
            AND tc.total_count = @totalCount
            AND tc.coverage_status = 'complete'
            AND tc.failures_json = '[]'
        ),
        tlds_checked_at = (
          SELECT completed_at FROM tld_check_cache tc
          WHERE tc.base_name = domains.base_name
            AND tc.universe_id = @universeId
            AND tc.universe_version = @universeVersion
            AND tc.checked_count = tc.total_count
            AND tc.total_count = @totalCount
            AND tc.coverage_status = 'complete'
            AND tc.failures_json = '[]'
        )
    WHERE base_name IS NOT NULL
      AND base_name != ''
      AND (
        tlds_taken IS NOT NULL OR EXISTS (
          SELECT 1 FROM tld_check_cache tc
          WHERE tc.base_name = domains.base_name
            AND tc.universe_id = @universeId
            AND tc.universe_version = @universeVersion
            AND tc.checked_count = tc.total_count
            AND tc.total_count = @totalCount
            AND tc.coverage_status = 'complete'
            AND tc.failures_json = '[]'
            AND (domains.tlds_taken IS NULL OR domains.tlds_taken != tc.count)
        )
      )
  `).run({ universeId: universe.id, universeVersion: universe.version, totalCount: universe.count });
  return result.changes;
}

let baseTldCountSyncRunning = false;
function syncBaseTldCounts({ force = false, reason = 'background' } = {}) {
  if (baseTldCountSyncRunning) return { ok: false, running: true };
  baseTldCountSyncRunning = true;
  const t0 = Date.now();
  try {
    const before = getBaseTldCountsSnapshot();
    if (shouldSkipBaseTldCountSync(before, force)) {
      console.log(`[TLDCounts] Fresh (${before.materializedRows.toLocaleString()} base counts); skipped ${reason} sync`);
      return { ok: true, skipped: true };
    }

    const universe = getSupportedTldUniverse();
    if (!universe.authoritative) return { ok: false, error: 'IANA TLD universe is not current' };
    const result = db.prepare(`
      INSERT INTO base_tld_counts (base_name, tld_count, source, updated_at)
      SELECT
        tc.base_name, tc.count, 'nameverse-complete', tc.completed_at
      FROM tld_check_cache tc
      WHERE tc.universe_id = @universeId
        AND tc.universe_version = @universeVersion
        AND tc.checked_count = tc.total_count
        AND tc.total_count = @totalCount
        AND tc.coverage_status = 'complete'
        AND tc.failures_json = '[]'
      ON CONFLICT(base_name) DO UPDATE SET
        tld_count = excluded.tld_count,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run({ universeId: universe.id, universeVersion: universe.version, totalCount: universe.count });
    const domainUpdates = syncDomainTldCountsFromVerifiedCache();
    const after = getBaseTldCountsSnapshot();
    setPersistentCache(BASE_TLD_COUNTS_STATE_KEY, after);
    console.log(`[TLDCounts] Synced ${result.changes.toLocaleString()} base counts, updated ${domainUpdates.toLocaleString()} domains in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return { ok: true, changes: result.changes, domainUpdates };
  } catch (err) {
    console.warn('[TLDCounts] sync failed:', err.message);
    return { ok: false, error: err.message };
  } finally {
    baseTldCountSyncRunning = false;
  }
}

function pageEvidenceRequest(domains) {
  const bases = [...new Set(domains.map(d => d.base_name || domainBaseName(d.domain)).filter(Boolean))];
  const u = getSupportedTldUniverse();
  const truth = getZoneTruth();
  return { universe: u, truth, params: { bases, universe: { id: u.id, version: u.version, count: u.count, tlds: u.tlds }, zone: { source: truth.source, asOf: truth.asOf || null } } };
}

// Synchronous form, for callers that cannot await (a statement iterator in flight).
function enrichPageTldCounts(domains) {
  if (!Array.isArray(domains) || domains.length === 0) return domains;
  const { universe, truth, params } = pageEvidenceRequest(domains);
  return applyPageExtensionEvidence(domains, readPageExtensionEvidence(db, params, { lookupIndexed: batch => truth.lookupMany(batch) }), universe);
}

// Bounded in-memory LRU for per-base extension evidence so interactive typing
// (e.g. rob -> robot -> robotics) and sort/filter toggles reuse warm evidence
// instead of repeating 250 random disk seeks into the 27GB receipt table.
const PAGE_EVIDENCE_BASE_CACHE_MAX = 15000;
const PAGE_EVIDENCE_BASE_CACHE_TTL_MS = 5 * 60_000;
const _pageEvidenceBaseCache = new Map();

function getCachedBaseEvidence(cacheKey, nowMs) {
  const entry = _pageEvidenceBaseCache.get(cacheKey);
  if (!entry) return null;
  if (nowMs - entry.at >= PAGE_EVIDENCE_BASE_CACHE_TTL_MS) {
    _pageEvidenceBaseCache.delete(cacheKey);
    return null;
  }
  return entry;
}

function setCachedBaseEvidence(cacheKey, entry) {
  if (_pageEvidenceBaseCache.has(cacheKey)) _pageEvidenceBaseCache.delete(cacheKey);
  _pageEvidenceBaseCache.set(cacheKey, entry);
  if (_pageEvidenceBaseCache.size > PAGE_EVIDENCE_BASE_CACHE_MAX) {
    const oldestKey = _pageEvidenceBaseCache.keys().next().value;
    if (oldestKey !== undefined) _pageEvidenceBaseCache.delete(oldestKey);
  }
}

// The same evidence read in a domains.db read lane: a cold page (zone summary and
// receipt tables not in the page cache) took 5-9s of the request thread. Pages
// larger than one read are split so no single read outgrows its time limit. A read
// lane that fails falls back to the synchronous read, so a row never shows a count
// built from missing evidence.
async function enrichPageTldCountsOffMain(domains) {
  if (!Array.isArray(domains) || domains.length === 0) return domains;
  if (!DB_READ_WORKER_ENABLED) return enrichPageTldCounts(domains);
  const { universe, truth, params } = pageEvidenceRequest(domains);
  const evidence = { receipts: {}, supplemental: {}, indexed: {}, indexedAsOf: params.zone.asOf, indexedError: null };
  const cachePrefix = `${params.universe.version || ''}::${params.zone.source || ''}::${params.zone.asOf || ''}::`;
  const nowMs = Date.now();
  const missingBases = [];
  for (const base of params.bases) {
    const hit = getCachedBaseEvidence(cachePrefix + base, nowMs);
    if (hit) {
      if (hit.receipt) evidence.receipts[base] = hit.receipt;
      if (hit.supplemental) evidence.supplemental[base] = hit.supplemental;
      if (hit.indexed !== undefined) evidence.indexed[base] = hit.indexed;
    } else {
      missingBases.push(base);
    }
  }
  let indexedPending = false;
  if (missingBases.length > 0) {
    try {
      for (let i = 0; i < missingBases.length; i += PAGE_EVIDENCE_READ_BASES) {
        const chunk = missingBases.slice(i, i + PAGE_EVIDENCE_READ_BASES);
        const part = await dbReadQuery(null, { bases: chunk, universe: params.universe, zone: params.zone }, PAGE_EVIDENCE_READ_MS, 'page-evidence', 'tld.page-evidence');
        Object.assign(evidence.receipts, part.receipts);
        Object.assign(evidence.supplemental, part.supplemental);
        Object.assign(evidence.indexed, part.indexed);
        const chunkPending = part.indexedPending === true;
        indexedPending = indexedPending || chunkPending;
        if (!chunkPending && !part.indexedError) {
          const cachedAt = Date.now();
          for (const base of chunk) {
            setCachedBaseEvidence(cachePrefix + base, {
              at: cachedAt,
              receipt: part.receipts[base] || null,
              supplemental: part.supplemental[base] || null,
              indexed: Object.prototype.hasOwnProperty.call(part.indexed, base) ? part.indexed[base] : undefined,
            });
          }
        }
      }
    } catch (err) {
      // Never repeat a timed-out off-main page-evidence read synchronously on the
      // HTTP request thread — under disk pressure that froze the whole server for
      // 47s and cascaded into /api/health timeouts and 502s. Degrade gracefully
      // using whatever evidence was already hydrated from cache / prior chunks.
      console.warn('[TLDCounts] page evidence read lane unavailable; serving partial evidence:', err.message);
      evidence.indexedError = String((err && err.message) || err);
    }
  }
  if (indexedPending) {
    // The read lane only reads the universe summary. When zone truth is the legacy
    // index (or the lane could not open the summary) the lookup stays here.
    evidence.indexed = {};
    try {
      for (let i = 0; i < params.bases.length; i += 900) {
        for (const [base, row] of truth.lookupMany(params.bases.slice(i, i + 900))) evidence.indexed[base] = row.tld_list;
      }
    } catch (err) {
      evidence.indexedError = String((err && err.message) || err);
    }
  }
  return applyPageExtensionEvidence(domains, evidence, universe);
}

function applyPageExtensionEvidence(domains, evidence, universe) {
  if (evidence.indexedError) console.warn('[TLDCounts] Indexed page evidence unavailable:', evidence.indexedError);
  const receipts = new Map(Object.entries(evidence.receipts));
  const supplemental = new Map(Object.entries(evidence.supplemental));
  const indexed = new Map(Object.entries(evidence.indexed).map(([base, tldList]) => [base, { tld_list: tldList, updated_at: evidence.indexedAsOf }]));
  for (let index = 0; index < domains.length; index += 1) {
    const d = domains[index];
    const baseName = d.base_name || domainBaseName(d.domain);
    const projection = projectCoverageReceipt(receipts.get(baseName), universe);
    const indexedRow = indexed.get(baseName);
    materializeExtensionEvidence(d, {
      indexedTlds: [indexedRow?.tld_list, supplemental.get(baseName)],
      receiptTlds: projection.receipt?.positives,
      coverage: projection.receipt,
    });
    d.tlds_label = String(d.tlds_taken);
    d.tlds_verified = projection.verified;
    d.tlds_coverage = projection.receipt;
    d.tlds_checked_at = projection.receipt?.completedAt || indexedRow?.updated_at || null;
    d.tlds_all_count = projection.receipt?.totalCount || universe.count;
    d.tlds_source = projection.verified
      ? `nameverse:${projection.receipt.universeVersion || 'legacy'}`
      : (indexedRow ? 'indexed-extension-evidence' : 'row-extension-evidence');
  }
  queueReceiptsForRows(domains, { band: -700000, max: Math.min(RESEARCH_RECEIPT_QUEUE_MAX, 250), label: 'PageEvidence', defer: true });
  return domains;
}

function overlayGoDaddyInventoryRows(domains) {
  if (!Array.isArray(domains) || domains.length === 0) return domains;
  const maps = new Map();
  const metas = new Map();

  try {
    for (const d of domains) {
      if (!isGoDaddyInventoryStream(d.stream)) continue;
      if (!maps.has(d.stream)) {
        maps.set(d.stream, readGoDaddyInventoryDomainMap(d.stream));
        metas.set(d.stream, getGoDaddyInventoryCacheMeta(d.stream));
      }
      const live = maps.get(d.stream)?.get(d.domain);
      if (!live) continue;
      d.auction_price = live.auction_price;
      d.bid_count = live.bid_count ?? d.bid_count;
      d.auction_end = live.auction_end || d.auction_end;
      d.auction_url = live.auction_url || d.auction_url;
      d.age_years = live.age_years ?? d.age_years;
      d.source = live.source || d.source;
      d.source_feed = live.source_feed || d.source_feed;
      d.metrics = live.metrics || d.metrics;
      d.live_inventory_at = metas.get(d.stream)?.generatedAt || null;
    }
  } finally {
    for (const stream of maps.keys()) releaseLargeProviderSnapshotCaches(stream);
  }
  return domains;
}

// ── Live auction bids/price (practically-live, vs the once-a-day feed) ─────────
const liveListings = require('./live-listings');
// auction_url looks like  https://www.godaddy.com/domain-auctions/<slug>-<listingId>?isc=…
function listingIdFromUrl(url) {
  const m = String(url || '').match(/-(\d{6,})(?:[?#]|$)/);
  return m ? m[1] : null;
}
const upsertLiveListing = db.prepare(`
  INSERT INTO live_listing_cache (listing_id, domain, bids, price, next_bid, status, price_type, end_time, fetched_at)
  VALUES (@listingId, @domain, @bids, @price, @nextBid, @status, @priceType, @endTime, datetime('now'))
  ON CONFLICT(listing_id) DO UPDATE SET
    domain=excluded.domain, bids=excluded.bids, price=excluded.price, next_bid=excluded.next_bid,
    status=excluded.status, price_type=excluded.price_type, end_time=excluded.end_time, fetched_at=datetime('now')
`);
function storeLiveResults(results) {
  if (!results || !results.length) return false;
  try {
    // This is an opportunistic cache write, not a reason to freeze the desktop.
    // The complete nameverse worker writes the same WAL continuously; waiting the
    // general 15 seconds here (once per live batch) can strand every HTTP request
    // behind a background poll. Fail quickly and retry on the next poll instead.
    db.pragma('busy_timeout = 75');
    const tx = db.transaction(rows => { for (const r of rows) if (r && r.listingId) upsertLiveListing.run(r); });
    tx(results);
    // A fresh live observation changes effective end/price/bids independently of the
    // daily inventory generation, so no response cached before this write is reusable.
    goDaddyResponseCache.clear();
    return true;
  } catch (err) {
    if (!/busy|locked/i.test(String(err && err.message))) throw err;
    console.warn(`[LiveBids] cache write deferred: ${err.message}`);
    return false;
  } finally {
    try { db.pragma('busy_timeout = 15000'); } catch (_) {}
  }
}
// Overlay recent live values onto godaddy-auction rows: replaces the displayed
// bid_count/auction_price and adds live_* fields when we have a live row fresher than
// LIVE_OVERLAY_MAX_AGE_MS. Non-destructive when no live row exists.
const LIVE_OVERLAY_MAX_AGE_MS = Math.max(60_000, parseInt(process.env.LIVE_BIDS_OVERLAY_MAX_AGE_MS || '1800000', 10));
const selectLiveRow = db.prepare(`SELECT * FROM live_listing_cache WHERE listing_id = ?`);
const selectRecentLiveRows = db.prepare(`
  SELECT domain, bids, price, status, end_time, fetched_at
  FROM live_listing_cache
  WHERE domain IS NOT NULL AND fetched_at >= datetime('now', ?)
  ORDER BY fetched_at DESC
`);
function liveFetchedIso(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  return text.includes('T') ? (text.endsWith('Z') ? text : `${text}Z`) : `${text.replace(' ', 'T')}Z`;
}
function getLiveListingOverrideSnapshot(nowMs = Date.now()) {
  const modifier = `-${Math.ceil(LIVE_OVERLAY_MAX_AGE_MS / 1000)} seconds`;
  let rows = [];
  try { rows = selectRecentLiveRows.all(modifier); } catch { rows = []; }
  const overrides = Object.create(null);
  let revision = 'none';
  for (const row of rows) {
    const domain = String(row.domain || '').trim().toLowerCase();
    if (!domain || overrides[domain]) continue;
    const fetchedAt = liveFetchedIso(row.fetched_at);
    if (!fetchedAt) continue;
    if (revision === 'none') revision = fetchedAt;
    overrides[domain] = {
      end_time: row.end_time,
      fetched_at: fetchedAt,
      bids: row.bids,
      price: row.price,
      status: row.status,
    };
  }
  return { overrides, nowMs, maxAgeMs: LIVE_OVERLAY_MAX_AGE_MS, revision };
}
function overlayLiveListings(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  for (const d of rows) {
    if (d.stream !== 'godaddy-auction') continue;
    const id = listingIdFromUrl(d.auction_url);
    if (!id) continue;
    let live; try { live = selectLiveRow.get(Number(id)); } catch { live = null; }
    if (!live || !live.fetched_at) continue;
    const ageMs = Date.now() - new Date(live.fetched_at + 'Z').getTime();
    if (!(ageMs >= 0) || ageMs > LIVE_OVERLAY_MAX_AGE_MS) continue;
    if (live.bids != null) { d.bid_count = live.bids; d.live_bids = live.bids; }
    if (live.price != null) { d.auction_price = live.price; d.live_price = live.price; }
    if (live.next_bid != null) d.live_next_bid = live.next_bid;
    if (live.status) { d.status = live.status; d.live_status = live.status; }
    const endMs = new Date(live.end_time || '').getTime();
    if (Number.isFinite(endMs)) d.auction_end = new Date(endMs).toISOString();
    d.live_fetched_at = liveFetchedIso(live.fetched_at);
  }
  return rows;
}
// Fetch live data NOW for a set of domains, persist, and return normalized results.
async function refreshLiveForDomains(domainList) {
  if (!domainList || !domainList.length) return { ok: true, results: [] };
  if (!liveListings.ENABLED) return { ok: false, unavailable: 'disabled', results: [] };
  // This lookup runs immediately after the visible page renders. A synchronous
  // better-sqlite3 scan here used to freeze the entire web process when SQLite was
  // busy or the planner chose a slow IN-list path: health, filters, and even the next
  // app launch all waited behind optional live-bid enrichment. Use the existing
  // read-only worker so enrichment can wait/fail independently of the desktop UI.
  const params = {};
  const placeholders = domainList.map((domain, index) => {
    const key = `domain${index}`;
    params[key] = domain;
    return `@${key}`;
  });
  const rows = await dbReadQuery(
    `SELECT domain, auction_url FROM domains WHERE stream='godaddy-auction' AND domain IN (${placeholders.join(',')})`,
    params,
    15_000,
  );
  const ids = [];
  for (const r of rows) { const id = listingIdFromUrl(r.auction_url); if (id) ids.push(id); }
  if (!ids.length) return { ok: true, results: [] };
  const res = await liveListings.fetchLive(ids);
  if (res.ok) storeLiveResults(res.results);
  return res;
}

function normalizeSaleInfo(row, { live = false } = {}) {
  if (!row || !row.domain) return null;
  const saleStreams = new Set([
    'godaddy-auction',
    'godaddy-closeout',
    'namecheap-auction',
    'dynadot-auction',
    'dropcatch-auction',
    'pending-delete-drops',
    'marketplace',
    'godaddy-premium',
  ]);
  const price = row.auction_price != null && row.auction_price !== ''
    ? Number(row.auction_price)
    : null;
  return {
    exists: true,
    forSale: saleStreams.has(row.stream) || price != null,
    price: Number.isFinite(price) ? price : null,
    url: row.auction_url || null,
    stream: row.stream || null,
    source: row.source || null,
    auctionEnd: row.auction_end || null,
    bidCount: row.bid_count ?? null,
    live,
  };
}

function isBetterSaleInfo(current, incoming) {
  if (!incoming) return false;
  if (!current) return true;
  if (!!incoming.checked !== !!current.checked && !current.forSale) return !!incoming.checked;
  if (incoming.live !== current.live) return incoming.live;
  if (!!incoming.forSale !== !!current.forSale) return !!incoming.forSale;
  if ((incoming.price != null) !== (current.price != null)) return incoming.price != null;
  if (incoming.price != null && current.price != null && incoming.price !== current.price) {
    return incoming.price < current.price;
  }
  if (incoming.auctionEnd && current.auctionEnd && incoming.auctionEnd !== current.auctionEnd) {
    return new Date(incoming.auctionEnd) < new Date(current.auctionEnd);
  }
  return false;
}

function mergeResearchSaleInfo(nameObj, tld, info) {
  if (!nameObj || !info) return;
  const key = tld === '.ai' ? 'ai' : 'com';
  if (nameObj[key]?.exists && info.checked && !info.forSale) {
    nameObj[key] = { ...nameObj[key], checked: true };
    return;
  }
  if (isBetterSaleInfo(nameObj[key], info)) nameObj[key] = info;
}

function enrichResearchSaleInfo(names, { limit = 100, cacheOnly = false } = {}) {
  if (!Array.isArray(names) || names.length === 0 || limit <= 0) return names;
  const subset = names.slice(0, Math.min(limit, names.length));
  const wantedDomains = [];
  const byDomain = new Map();
  for (const n of subset) {
    for (const tld of ['.com', '.ai']) {
      const domain = `${n.base_name}${tld}`;
      wantedDomains.push(domain);
      byDomain.set(domain, { row: n, tld });
    }
  }

  const hydratedStreams=[];
  try {
    for (const stream of ['godaddy-auction', 'godaddy-closeout']) {
      const map = cacheOnly
        ? readGoDaddyInventoryDomainMapIfCached(stream)
        : readGoDaddyInventoryDomainMap(stream);
      if (!map) continue;
      hydratedStreams.push(stream);
      for (const domain of wantedDomains) {
        const live = map.get(domain);
        if (!live) continue;
        const target = byDomain.get(domain);
        mergeResearchSaleInfo(target.row, target.tld, normalizeSaleInfo(live, { live: true }));
      }
    }
  } finally {
    for (const stream of hydratedStreams) releaseLargeProviderSnapshotCaches(stream);
  }

  for (let i = 0; i < wantedDomains.length; i += 900) {
    const batch = wantedDomains.slice(i, i + 900);
    const placeholders = batch.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT domain, auction_price, auction_url, stream, source, auction_end, bid_count
      FROM domains
      WHERE domain IN (${placeholders})
      ORDER BY
        CASE
          WHEN stream = 'namecheap-auction' THEN 1
          WHEN stream = 'godaddy-auction' THEN 2
          WHEN stream = 'godaddy-closeout' THEN 3
          WHEN stream IN ('marketplace', 'godaddy-premium') THEN 4
          ELSE 9
        END,
        auction_price IS NULL,
        auction_price ASC
    `).all(...batch);
    for (const row of rows) {
      const target = byDomain.get(row.domain);
      if (!target) continue;
      mergeResearchSaleInfo(target.row, target.tld, normalizeSaleInfo(row));
    }
  }

  return names;
}

function saleInfoFromLander(domain, data) {
  const price = data?.price != null ? Number(data.price) : null;
  return {
    exists: !!data?.forSale,
    checked: true,
    forSale: !!data?.forSale,
    price: Number.isFinite(price) ? price : null,
    url: data?.url || (data?.forSale ? `https://${domain}/` : null),
    stream: data?.platform || null,
    source: data?.source || 'lander',
    live: false,
  };
}

async function hydrateResearchSaleInfo(names, { limit = 50, timeoutMs = 9000, concurrency = 40 } = {}) {
  enrichResearchSaleInfo(names, { limit });
  const subset = names.slice(0, Math.min(limit, names.length));
  const tasks = [];
  for (const n of subset) {
    for (const [key, tld] of [['com', '.com'], ['ai', '.ai']]) {
      const existing = n[key];
      if (existing?.price != null) continue;
      const domain = `${n.base_name}${tld}`;
      tasks.push({ row: n, key, tld, domain });
    }
  }

  let index = 0;
  // Marketplace landers (BoldDomains, Sedo, HugeDomains…) routinely take several
  // seconds to respond — a 900ms cutoff aborted them and falsely reported them as
  // not-for-sale (e.g. agentshield.ai → bolddomains.com is a real 7s+ lander).
  // Use a real timeout; callers run this in the background so it doesn't block.
  const CONCURRENCY = concurrency;
  const worker = async () => {
    while (index < tasks.length) {
      const task = tasks[index++];
      try {
        const cached = landerCache.get(task.domain);
        let data = cached && Date.now() - cached.ts < LANDER_CACHE_TTL
          ? cached.data
          : null;
        if (!data) {
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = ac ? setTimeout(() => ac.abort(), timeoutMs + 1500) : null;
          try {
            data = await checkLander(task.domain, {
              timeoutMs,
              maxRedirects: 3,
              signal: ac?.signal,
            });
          } finally {
            if (timer) clearTimeout(timer);
          }
          data.domain = task.domain;
          data.source = 'http';
          landerCache.set(task.domain, { data, ts: Date.now() });
        }
        mergeResearchSaleInfo(task.row, task.tld, saleInfoFromLander(task.domain, data));
      } catch (_) {
        mergeResearchSaleInfo(task.row, task.tld, {
          exists: false,
          checked: true,
          forSale: false,
          price: null,
          url: null,
          stream: null,
          source: 'lander',
          live: false,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, worker));
  return names;
}

const app = express();
const PORT = process.env.PORT || 3737;
const recentRegistrationCorpus = createRecentRegistrationCorpus();

// The data here is live (auctions age out, counts update). The desktop WebKit
// wrapper and browsers would otherwise cache /api responses (Express sends an
// ETag) and the embedded JS, so the desktop app could show a stale snapshot
// while the browser shows fresh data — the "two instances disagree" symptom.
// Force every dynamic response and the app shell to revalidate, never serve
// from a stale cache.
app.disable('etag');
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  // Domain research routinely opens third-party and parked-domain surfaces.
  // Never disclose the private DomainScout deployment URL through the HTTP
  // Referer header (or a destination's derived `oref` query parameter).
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
const AGENTFORGE_AGENT_API_ENABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.DOMAINSCOUT_AGENTFORGE_API_ENABLED || '')
);

const AGENTFORGE_MANIFEST = {
  name: 'DomainScout',
  description: 'First-party, self-hosted domain-DISCOVERY engine the operator runs themselves — NOT the public "domainscout.io" domain-monitoring SaaS. It exposes a full agent-queryable API over hundreds of thousands of live GoDaddy closeout, GoDaddy auction, pending-delete, and marketplace candidates, each with raw metrics, source URLs, and research signals. Query the /api/agentforge/* endpoints directly to discover and rank candidates; the rendered UI is only for human orientation. Prefer this over any external aggregator for the streams it covers.',
  primaryUrl: '/',
  // Field semantics only — NOT ranking taste. This source describes what its
  // observed fields MEAN so any agent can judge candidates with its own
  // discernment; it deliberately does NOT prescribe what makes a name
  // "investable". That judgment belongs to the agent's attached discernment
  // guide, so the same guide applies identically across every connected source.
  fieldSemantics: [
    'tldsTaken / extensions-taken: count of other TLDs already registered for the base string — market-validation evidence (others already value the name), not a quality score.',
    'ageYears: registration age of the domain. wayback: count of archived snapshots. Both are durable history signals, not endorsements.',
    'currentPrice / price: the current GoDaddy BuyNow closeout snapshot price. There is no live-auction price/bid here (those scrape stale); treat price as a real current cost.',
    'marketability / marketWarnings: deterministic advisory flags for common resale-liquidity risks (weak TLDs, hyphens, numbers, dropped-letter spellings, arbitrary initials, stacked commerce terms). They flag risk; they do not rank.',
    'length: character count of the full domain. tld: the registered extension — part of the asset, not interchangeable with .com.',
    'auctionEnd: for closeouts this is the original auction-transition time and may be in the past; it does not mean the closeout has ended. auctionUrl: the buy link.',
  ].join('\n'),
  // Structural filter parameters this source supports and considers SAFE to
  // pre-scope a candidate pool with before ranking. These are mechanical
  // capabilities (not taste): a ranker may narrow the pool on these when the
  // agent's own discernment guide calls for the corresponding structural
  // hard-rejects. The source does NOT decide which to use — the agent's .md does.
  preScopeParams: [
    { name: 'tld', description: 'Restrict to a single extension (the extension is part of the asset).', values: ['com', 'net', 'org', 'io', 'co', 'ai'] },
    { name: 'noNumbers', description: 'Exclude domains containing digits.', values: ['1'] },
    { name: 'noHyphens', description: 'Exclude hyphenated domains.', values: ['1'] },
    { name: 'minLength', description: 'Minimum full-domain character length.' },
    { name: 'maxLength', description: 'Maximum full-domain character length (lower = shorter, more premium/brandable).' },
    { name: 'hasWayback', description: 'Only domains with archived website history (evidence of a prior real site).', values: ['1'] },
    { name: 'domainSuffix', description: 'Require the base name to end with this string.' },
  ],
  workflows: [
    {
      name: 'Discover available domain streams and categories',
      usage: 'Start with /api/agentforge/streams when the user names a category such as auction, closeout, premium, marketplace, pending delete, expired, or expiring. It returns the app-owned stream names and counts agents can query.',
    },
    {
      name: 'Retrieve candidate domains from any DomainScout stream',
      usage: 'Query /api/agentforge/domain-candidates?stream=<stream>&limit=<rows> for candidate rows with raw metrics, source URLs, and research signals. For best/top/research tasks, use the largest practical page size and date/category filters so the agent compares the full relevant source set rather than a small sample. Use stream aliases such as godaddy-auction, godaddy-closeout, namecheap-auction, marketplace, pending-delete, or all.',
    },
    {
      name: 'Retrieve current auction candidates',
      usage: 'Query /api/agentforge/domain-candidates?stream=godaddy-auction&limit=<rows> for current validated GoDaddy auctions. SCOPE TO THE DAY THE TASK ASKS FOR: a "today\'s auctions" request MUST add date=today (date=tomorrow / date=YYYY-MM-DD for other days) and rank that whole day — the unscoped stream returns EVERY future-dated auction (hundreds of thousands of rows across the whole forward calendar), which is the wrong universe for a single-day request. The endpoint returns HTTP 503 inventory-not-current instead of serving a stale or unvalidated snapshot; inspect inventoryHealth evidence and retry after /api/godaddy-refresh reports the stream current.',
    },
    {
      name: 'Inspect visible domain rows',
      usage: 'Use the browser table for quick confirmation of active filters, selected sort, prices, bids, TLD spread, and auction end dates.',
    },
  ],
  endpoints: [
    {
      method: 'GET',
      path: '/api/agentforge/streams',
      usage: 'Agent-facing inventory of DomainScout streams/categories with counts and useful date/price metadata.',
    },
    {
      method: 'GET',
      path: '/api/agentforge/domain-candidates',
      maxLimit: 100000,
      fullRowJsonCap: 1000,
      usage: 'Agent-facing candidate rows from any DomainScout stream/category. NOTE: plain-JSON responses return FULL rows (~900 bytes each) and are CAPPED (default 1000 rows) because a larger plain-JSON payload is tens of MB and gets silently truncated by agent HTTP tools — a capped response sets truncated:true + fullInventoryHint. To get the COMPLETE set use compact=1 (CSV) or format=ndjson + all=1, NOT a huge limit. Optional params: stream/category, limit, candidates, format=ndjson + all=1 (BULK STREAM — emits EVERY matching candidate as newline-delimited JSON with NO review cap, one object per line; combine with compact=1 for lean rows; this is the way to pull the complete inventory and judge each name yourself), compact=1 (return the FULL inventory as lightweight CSV — header domain,tld,length,currentPrice,price,tldsTaken,ageYears,wayback,marketability,marketWarnings,auctionEnd,auctionUrl — no 100k cap; use this to consider EVERY candidate), date=today|tomorrow|YYYY-MM-DD, tld, q, searchMode, minLength, maxLength, noNumbers, noHyphens, hasWayback, takenIn, domainSuffix, sortField (alias sort), and sortDir (alias order). sortField accepts durable source field names and aliases such as length, auctionEnd, expiryDate, tldsTaken, ageYears, and waybackSnapshots. For domain investment ranking, tldsTaken/extensions-taken is first-class market-validation evidence and should be weighed ahead of mere length when the name is clean and ownable. marketability/marketWarnings are advisory source evidence for common resale-liquidity risks such as weak TLDs, hyphens, numbers, dropped-letter spellings, arbitrary initials plus vertical terms, and stacked commerce terms; warnings do not rank candidates by themselves but should be treated as observed risk flags. GoDaddy closeouts include currentPrice/price from the current BuyNow closeout snapshot. Live auction price and bid count are NOT served for ranking — they are stale scrape snapshots (an escalating auction reads 0 bids / an old price), so ranking or sorting on them culls genuine winners; check live price/bids on the listing itself for your final shortlist.',
    },
    {
      method: 'GET',
      path: '/api/domains',
      usage: 'Paginated domain rows. Useful params include stream, tld, q, searchMode, sortField, sortDir, page, limit, maxPrice, noNumbers, noHyphens, hasBids, takenIn, domainSuffix, and expiryToday.',
    },
    {
      method: 'GET',
      path: '/api/stats',
      usage: 'Current dataset counts by stream and TLD.',
    },
  ],
  agentNotes: [
    'This is a FIRST-PARTY discovery API the user registered, not the public "domainscout.io" monitoring product you may know from training data. It DOES support programmatic discovery: call /api/agentforge/streams, then /api/agentforge/domain-candidates to pull and rank large candidate pools yourself. Do not substitute an external aggregator (e.g. ExpiredDomains.net) for what these endpoints already provide.',
    'To consider EVERY candidate (not a capped slice), add compact=1. This returns the FULL inventory (no 100k cap) as CSV (Content-Type text/csv), NOT JSON — header row is: domain,tld,length,currentPrice,price,tldsTaken,ageYears,wayback,marketability,marketWarnings,auctionEnd,auctionUrl. Parse it with a CSV reader/pandas (do not json.load it). CSV keeps it ~4x lighter than JSON so you can download and rank ALL of it without timing out. tldsTaken/extensions-taken is raw market-validation evidence: many registered extensions means other registrants already value the base string. ageYears/wayback are RAW DURABLE signals (age, how established the site was) for your OWN ranking — NOT a quality score. marketability/marketWarnings are advisory source evidence for common resale-liquidity risks such as weak TLDs, hyphens, numbers, dropped-letter spellings, arbitrary initials plus vertical terms, and stacked commerce terms; they should not rescue or condemn a name alone, but warnings are observed risk flags the ranker should preserve and audit. GoDaddy closeouts include currentPrice/price from the current BuyNow closeout snapshot. Live auction price and bid count are deliberately NOT included: they are periodic-scrape snapshots, not live, so an escalating auction reads 0 bids / an old price — ranking on them culls genuine still-undiscovered winners. Rank on substance (extension coverage, real-word brandability, buyer thesis, age, wayback), not on stale demand or just short length, or you will surface gibberish. If you need live price/bids, check the listing directly via auctionUrl for your final shortlist only. SCOPE vs PRE-FILTER — these are different: FIRST scope the query to the universe the task names (if the task says "today\'s" auctions, add date=today; "tomorrow", date=tomorrow; a specific day, date=YYYY-MM-DD; a TLD, tld=...). That date/category scope is REQUIRED, not pre-filtering — the unscoped board spans every future day (often hundreds of thousands of rows) and ranking that whole forward calendar for a single-day request is wrong and wasteful. THEN, within that scoped universe, scan the whole set and do NOT pre-filter on quality (price/length/etc.) before you have looked at all of it.',
    'Default page size is small. For best/top/research tasks, first scope to the universe the task names (e.g. date=today for a "today\'s auctions" request — the unscoped board covers all future days and is far larger than any single day), then get the WHOLE scoped set with compact=1 (CSV, no cap) or format=ndjson&all=1 (streamed NDJSON, no cap) and rank the returned pool yourself — rows are returned in date order, not quality order, so the first N are NOT the best N. Do NOT try to pull the full set as plain JSON with a huge limit (e.g. limit=100000): full-row JSON is ~900 bytes/row, so that is tens of MB and your HTTP tool will silently truncate it, leaving you ranking a tiny garbage fragment. Full-row JSON is therefore capped (default 1000 rows) and a truncated response sets truncated:true with a fullInventoryHint — if you see that, switch to compact=1 or format=ndjson&all=1. Use sortField/sortDir (e.g. sortField=ageYears&sortDir=DESC or sortField=waybackSnapshots&sortDir=DESC) and filters (minLength, q) only AFTER you have seen the full set, never as a substitute for it.',
    'For recommendation tasks, inspect enough candidates and explain your own selection criteria from the raw fields, source URLs, and research signals; do not present endpoint order as a final verdict by itself.',
    'GoDaddy auctions, GoDaddy closeouts, premium/marketplace listings, pending-delete, and discovered domains are DomainScout streams/categories; do not treat a follow-up category as an undefined external web concept before checking DomainScout streams.',
    'GoDaddy closeouts are current BuyNow snapshot rows from closeout_listings.json.zip. For that stream, auctionEnd is the original auction transition time; do not reject a closeout solely because auctionEnd is in the past.',
    'The expiryToday filter means ending today only. It is narrower than a request for today/current/latest data.',
  ],
  examples: [
    {
      name: 'Discover streams/categories',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/streams'",
      usage: 'Use this before deciding which stream to query.',
    },
    {
      name: 'GoDaddy auction candidate pool (FULL set, lightweight CSV)',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/domain-candidates?stream=godaddy-auction&compact=1'",
      usage: 'Use compact=1 to retrieve the ENTIRE current GoDaddy auction pool as CSV (no cap), then rank the rows yourself. Do NOT use a huge plain-JSON limit — that is tens of MB and gets truncated.',
    },
    {
      name: 'GoDaddy auction candidate pool for tomorrow',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/domain-candidates?stream=godaddy-auction&compact=1&date=tomorrow'",
      usage: 'Use this when the request names tomorrow or another specific auction day; compact=1 returns the full matching day as CSV to compare before selecting.',
    },
    {
      name: 'GoDaddy closeout candidate pool (FULL set, lightweight CSV)',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/domain-candidates?stream=godaddy-closeout&compact=1'",
      usage: 'Use compact=1 for the complete closeout inventory as CSV, then decide which names merit deeper research and re-query just those WITHOUT compact for buy URLs.',
    },
    {
      name: 'Structural scoping filters for the closeout pool (capabilities, apply your own judgment to decide whether to use them)',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/domain-candidates?stream=godaddy-closeout&compact=1&tld=com&noNumbers=1&noHyphens=1&minLength=5&maxLength=16'",
      usage: 'This endpoint supports mechanical structural filters — tld, noNumbers, noHyphens, minLength, maxLength — that scope the full closeout inventory to a structurally-narrower complete CSV set (not a sample). This is a CAPABILITY, not a recommendation: DomainScout does not decide which names are worth buying. If your task or attached guidance calls for structural constraints (for example a .com-only, no-digits, no-hyphens subset), pass exactly the params your own judgment requires; otherwise use the unfiltered closeout example and scope it yourself.',
    },
    {
      name: 'Bulk-stream the ENTIRE closeout inventory (NDJSON, uncapped, WITH buy URLs)',
      command: "curl -fsS 'http://127.0.0.1:3737/api/agentforge/domain-candidates?stream=godaddy-closeout&format=ndjson&all=1'",
      usage: 'THE way to consider every candidate: pulls EVERY closeout row as NDJSON (one object per line, NO cap) including auctionUrl/sourceUrl for buy links and all research signals — one pull gives you the complete set AND the links, so you can rank all of it and cite where to buy with no follow-up query. Stream it to a file (e.g. the fetch_feed tool) rather than capturing curl stdout, which truncates. Add compact=1 only if you want a lighter no-URL variant.',
    },
  ],
};

if (!AGENTFORGE_AGENT_API_ENABLED) {
  AGENTFORGE_MANIFEST.description = 'Local domain discovery, auction, closeout, pending-delete, marketplace, and domain research dashboard. Agent-facing bulk API endpoints are disabled for visual-browser dogfood mode; use the rendered UI and browser/DOM harvesting.';
  AGENTFORGE_MANIFEST.agentApiEnabled = false;
  AGENTFORGE_MANIFEST.workflows = [
    {
      name: 'Inspect and harvest visible DomainScout results',
      usage: 'Open the live dashboard, use the UI controls to choose the requested stream/date/sort, then use browser DOM harvesting over the rendered result table. Do not curl app-owned bulk endpoints for recommendation tasks while visual-browser dogfood mode is active.',
    },
  ];
  AGENTFORGE_MANIFEST.endpoints = [
    {
      method: 'GET',
      path: '/',
      usage: 'Rendered DomainScout dashboard. Use browser/DOM harvesting against the visible table.',
    },
  ];
  AGENTFORGE_MANIFEST.agentNotes = [
    'Agent-facing /api/agentforge/* endpoints are disabled by default in this build.',
    'For DomainScout recommendation tasks, operate through the rendered browser UI and harvest table rows from the DOM.',
    'The normal UI backing APIs remain available for the web app itself; they are not the approved bulk path for agents during this dogfood mode.',
  ];
  AGENTFORGE_MANIFEST.examples = [];
} else {
  AGENTFORGE_MANIFEST.agentApiEnabled = true;
}

// Serve the manifest with URLs pointing at the host the agent is ACTUALLY talking
// to. The static manifest is authored with a localhost placeholder; an agent that
// fetched this over the network (e.g. the Railway host) must get usable absolute
// URLs, not 127.0.0.1 — otherwise it has to guess the base and may hit the rendered
// page route instead of the API. Generic: derives the base from the request.
const MANIFEST_PLACEHOLDER_BASES = ['http://127.0.0.1:3737', 'http://localhost:3737'];
function manifestForRequest(req) {
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const host = req.get('host');
  if (!host) return AGENTFORGE_MANIFEST;
  const base = `${proto}://${host}`;
  let json = JSON.stringify(AGENTFORGE_MANIFEST);
  for (const placeholder of MANIFEST_PLACEHOLDER_BASES) {
    json = json.split(placeholder).join(base);
  }
  return JSON.parse(json);
}

app.get('/.well-known/agentforge.json', (req, res) => res.json(manifestForRequest(req)));
app.get('/agentforge.json', (req, res) => res.json(manifestForRequest(req)));

function requireAgentForgeApiEnabled(req, res, next) {
  if (AGENTFORGE_AGENT_API_ENABLED) return next();
  res.set('X-DomainScout-Agent-Api', 'disabled');
  return res.status(410).json({
    error: 'DomainScout agent-facing API is disabled',
    disabled: true,
    mode: 'visual-browser-dogfood',
    message: 'Use the rendered DomainScout UI and browser/DOM harvesting instead of /api/agentforge bulk endpoints.',
    ui: '/',
  });
}

app.use('/api/agentforge', requireAgentForgeApiEnabled);

// ── In-memory query cache ────────────────────────────────────────────────────
const queryCache = new Map();
// 5 minutes. Data writes call bustCache() (scrapes, saves, availability/quality
// refreshes — 8 sites), so cached query responses are invalidated the moment the
// underlying data changes; the TTL is only a backstop for idle periods. A longer
// TTL keeps expensive filtered views (e.g. the "Also taken in" cross-TLD filter,
// which intersects ~1.6M domains against millions of zone names) warm instead of
// going cold every 60s — eliminating the "random latency" on re-selecting a filter.
const CACHE_TTL  = 5 * 60_000;
const STATS_CACHE_TTL = Math.max(60_000, parseInt(process.env.DOMAINSCOUT_STATS_CACHE_TTL_MS || String(15 * 60_000), 10));
// 7-day default (was 24h). The expired view requires a fresh "still registerable"
// re-check, but a 24h gate hid ~40% of the genuinely-available pool: the availability
// worker has a huge backlog (700k+ dropped names) and cannot re-confirm every known
// name daily, so anything checked >24h ago vanished — making the "past 30 days" view
// far smaller than the real universe of recently-dropped, still-available names.
// Trusting a 7-day-old availability check is safe for hand-register discovery (junk
// drops stay available) and makes the past-N-day universes far more complete.
const EXPIRED_VISIBLE_MAX_AGE_HOURS = Math.max(
  1,
  Math.min(24 * 30, parseInt(process.env.DOMAINSCOUT_EXPIRED_VISIBLE_MAX_AGE_HOURS || '168', 10) || 168)
);
const STATS_REFRESH_ENABLED = !/^(0|false|no|off)$/i.test(
  String(process.env.DOMAINSCOUT_STATS_REFRESH_ENABLED || '')
);
const STARTUP_ZONE_INDEX_ENABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.DOMAINSCOUT_STARTUP_ZONE_INDEX_ENABLED || '')
);
const DOMAIN_FTS_SYNC_ENABLED = !/^(0|false|no|off)$/i.test(
  String(process.env.DOMAINSCOUT_FTS_SYNC_ENABLED || '')
);
const { isEnabled, startupMaintenanceEnabled, nrdImportEnabled } = require('./startup-policy');
const STARTUP_MAINTENANCE_ENABLED = startupMaintenanceEnabled();
// In its own process: the purge scans the whole discovered stream (see server/db-jobs.js).
function runDiscoveredHygiene(attempt = 1) {
  void require('./db-jobs').runDbJob('discovered-hygiene').then(done => {
    if (!done.ok || done.result?.error) {
      console.error(`[DiscoveredHygiene] purge failed (attempt ${attempt}): ${done.error || done.result.error}`);
      // Tried again rather than left until the next restart.
      if (attempt < 5) setTimeout(() => runDiscoveredHygiene(attempt + 1), 10 * 60_000).unref?.();
    } else if (done.result?.deleted) invalidateStatsCache();
  });
}
const discoveredHygieneTimer = setTimeout(runDiscoveredHygiene, 30_000);
discoveredHygieneTimer.unref?.();

function getCached(key) {
  const entry = queryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { queryCache.delete(key); return null; }
  return entry.data;
}
function setCached(key, data) {
  if (queryCache.size >= 150) {
    // evict oldest
    let oldest = null;
    for (const [k, v] of queryCache) if (!oldest || v.ts < oldest[1].ts) oldest = [k, v];
    if (oldest) queryCache.delete(oldest[0]);
  }
  queryCache.set(key, { data, ts: Date.now() });
}
// GoDaddy inventory views bypass queryCache (they're "live"), but within one
// inventory snapshot the filter+sort over ~550k rows + zone enrichment is identical
// work repeated on every sort/filter click (~0.3-0.5s each). Cache the built response
// keyed by URL + the inventory's generatedAt, so repeat views within a snapshot are
// instant and a fresh inventory (new generatedAt) misses naturally. Holds no per-user
// state (saved/seen/takenIn bypass this path entirely).
const goDaddyResponseCache = new Map();
const GODADDY_RESPONSE_CACHE_MAX = 80;
const GODADDY_ACTIVE_RESPONSE_CACHE_TTL_MS = 30_000;
function getGoDaddyResponseCache(key) {
  const entry = goDaddyResponseCache.get(key);
  if (!entry) return null;
  // Auction pages are time-dependent even when the provider snapshot has not
  // changed. Never replay a page after one of its rows has ended, and periodically
  // recount the live universe so totals cannot remain frozen for an entire snapshot.
  if (entry.timeDependent) {
    const nowMs = Date.now();
    if (nowMs - entry.cachedAt >= GODADDY_ACTIVE_RESPONSE_CACHE_TTL_MS
      || !auctionResponseRowsAreFuture(entry.data, nowMs)) {
      goDaddyResponseCache.delete(key);
      return null;
    }
  }
  return entry.data;
}
function setGoDaddyResponseCache(key, value) {
  if (goDaddyResponseCache.size >= GODADDY_RESPONSE_CACHE_MAX) {
    const oldest = goDaddyResponseCache.keys().next().value;
    if (oldest !== undefined) goDaddyResponseCache.delete(oldest);
  }
  goDaddyResponseCache.set(key, {
    data: value,
    cachedAt: Date.now(),
    timeDependent: providerResponseHasTimeDependentRows(value),
  });
}
function bustCache() { queryCache.clear(); goDaddyResponseCache.clear(); }
setSiblingTldUpdateHook(() => bustCache());

const PERSISTENT_CACHE_MEM_TTL_MS = 10_000;
const persistentCacheMem = new Map();

function getPersistentCache(key) {
  const mem = persistentCacheMem.get(key);
  if (mem && Date.now() - mem.cachedAt < PERSISTENT_CACHE_MEM_TTL_MS) {
    return mem.entry;
  }
  const row = db.prepare('SELECT value_json, updated_at FROM app_cache WHERE key = ?').get(key);
  if (!row) {
    persistentCacheMem.set(key, { entry: null, cachedAt: Date.now() });
    return null;
  }
  try {
    const entry = { value: JSON.parse(row.value_json), updatedAt: row.updated_at };
    persistentCacheMem.set(key, { entry, cachedAt: Date.now() });
    return entry;
  } catch (_) {
    return null;
  }
}

function setPersistentCache(key, value) {
  db.prepare(`
    INSERT INTO app_cache (key, value_json, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value));
  persistentCacheMem.delete(key);
}

function deletePersistentCache(key) {
  db.prepare('DELETE FROM app_cache WHERE key = ?').run(key);
  persistentCacheMem.delete(key);
}

function persistentCacheAgeMs(updatedAt) {
  if (!updatedAt) return Infinity;
  const normalized = String(updatedAt).includes('T')
    ? String(updatedAt)
    : `${String(updatedAt).replace(' ', 'T')}Z`;
  const ts = new Date(normalized).getTime();
  return Number.isFinite(ts) ? Date.now() - ts : Infinity;
}

function getCachedStatsCount(kind, days) {
  const cached = getPersistentCache('stats');
  if (!cached || !cached.value) return null;
  const key = `${kind}${parseBoundedPositiveInt(days, 90, 1, 365)}`;
  if (!Object.prototype.hasOwnProperty.call(cached.value, key)) return null;
  const n = Number(cached.value[key]);
  if (!Number.isFinite(n) || n < 0) return null;
  if (persistentCacheAgeMs(cached.updatedAt) > STATS_CACHE_TTL && STATS_REFRESH_ENABLED) {
    refreshStatsCache({ force: true });
  }
  return n;
}

// Headline total for the unfiltered "all" view. An exact COUNT(*) over the ~1.5M
// visible universe is ~7-9s cold and used to run on EVERY landing-page load (the
// first load sends no knownTotal). This is the same "all visible domains" number
// already computed in the background for the All-tab badge — serve it from the
// stats cache (like expired/expiring do) so the landing page is instant. Returns
// null if stats haven't been computed yet, in which case the caller falls back to
// the live count.
function getCachedAllVisibleTotal() {
  const cached = getPersistentCache('stats');
  if (!cached || !cached.value) return null;
  const n = Number(cached.value.total);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (persistentCacheAgeMs(cached.updatedAt) > STATS_CACHE_TTL && STATS_REFRESH_ENABLED) {
    refreshStatsCache({ force: true });
  }
  return n;
}

// Headline total for a plain single-stream view (just-dropped, pending-delete,
// namecheap-auction, marketplace, discovered…). Same rationale as the all-view:
// the per-stream count is already computed in the background (byStream, the source
// of the tab badges), so serve it instead of a live COUNT(*). For just-dropped
// (~700k rows) the live count is ~0.7s in isolation but spikes to multiple seconds
// under the background workers' I/O contention — keeping it off the synchronous
// request path matters. Returns null if not cached, falling back to the live count.
function getCachedStreamTotal(streamName) {
  const cached = getPersistentCache('stats');
  if (!cached || !cached.value || !Array.isArray(cached.value.byStream)) return null;
  const row = cached.value.byStream.find(r => r.stream === streamName);
  if (!row) return null;
  const n = Number(row.n);
  // A missing or zero entry in this derived background cache must never suppress
  // rows that actually exist (e.g. pending-delete never populates here) — fall
  // through to the live query path instead of trusting a zero from the cache.
  if (!shouldUseCachedTotal(n)) return null;
  if (persistentCacheAgeMs(cached.updatedAt) > STATS_CACHE_TTL && STATS_REFRESH_ENABLED) {
    refreshStatsCache({ force: true });
  }
  return n;
}

function visibleDroppedCandidateWhere(prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  return `(
    ${p}stream != 'just-dropped'
    OR ${p}registration_available IS NULL
    OR ${p}registration_available = 1
  )`;
}

function visibleJustDroppedCandidateWhere(prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  return `(
    ${p}registration_available IS NULL
    OR ${p}registration_available = 1
  )`;
}

// Strict source-of-truth boundary for Expired. Availability is necessary but not
// sufficient: the drop ledger must prove prior registration plus an in-window
// release. Daily coverage receipts separately decide whether the requested slice
// may be shown at all; incomplete slices fail closed in /api/domains.
function recentExpiredWhere(days = 30, prefix = '') {
  return strictExpiredWhere(days, prefix);
}

// Cache this coarse status: it's a GROUP BY tld over the entire ~732k-row expired
// universe (~3-5s, synchronous → freezes the single-threaded event loop). /api/config-status
// calls it, and the UI POLLS config-status every 120s, so recomputing on every poll froze
// the whole server every 2 minutes for anyone with a tab open (agents included). The TTL
// keeps polls instant; recompute happens at most once per window. Uses COUNT(*) not
// COUNT(DISTINCT domain): cross-stream dups are ~0.002% (17 of 732k) so the coverage count
// is unchanged for display, and it skips the DISTINCT temp B-tree (~1.7s) — same reasoning
// as the expired counts in stats-refresh.js.
let _expiredVisibilityCache = null; // { days, ts, value }
const CONFIG_STATUS_READ_TIMEOUT_MS = Math.max(20_000, parseInt(process.env.DOMAINSCOUT_CONFIG_STATUS_READ_TIMEOUT_MS || '180000', 10) || 180_000);
const EXPIRED_VISIBILITY_TTL_MS = 10 * 60 * 1000;
async function getExpiredVisibilityStatus(days = 90) {
  const d = Math.min(365, Math.max(1, parseInt(days, 10) || 90));
  if (_expiredVisibilityCache && _expiredVisibilityCache.days === d &&
      (Date.now() - _expiredVisibilityCache.ts) < EXPIRED_VISIBILITY_TTL_MS) {
    return _expiredVisibilityCache.value;
  }
  const coverage = getExpiredUniverseCoverage({ days: d });
  const where = coverage.complete ? recentExpiredWhere(coverage) : '0=1';
  // Off the main thread: a GROUP BY over the whole expired universe.
  const rows = await dbReadQuery(`
    SELECT
      tld,
      COUNT(*) AS n,
      MIN(availability_checked_at) AS oldest_checked_at,
      MAX(availability_checked_at) AS newest_checked_at
    FROM domains
    WHERE ${where}
    GROUP BY tld
    ORDER BY n DESC, tld ASC
  `, [], CONFIG_STATUS_READ_TIMEOUT_MS);
  const total = rows.reduce((sum, row) => sum + Number(row.n || 0), 0);
  const timestamps = rows.flatMap(row => [row.oldest_checked_at, row.newest_checked_at]).filter(Boolean);
  const oldestCheckedAt = timestamps.length ? timestamps.reduce((min, ts) => String(ts) < String(min) ? ts : min, timestamps[0]) : null;
  const newestCheckedAt = timestamps.length ? timestamps.reduce((max, ts) => String(ts) > String(max) ? ts : max, timestamps[0]) : null;
  const oldestAgeMs = oldestCheckedAt ? persistentCacheAgeMs(oldestCheckedAt) : null;
  const newestAgeMs = newestCheckedAt ? persistentCacheAgeMs(newestCheckedAt) : null;
  const maxAgeMs = EXPIRED_VISIBLE_MAX_AGE_HOURS * 3_600_000;
  const result = {
    days: d,
    coverage,
    maxAgeHours: EXPIRED_VISIBLE_MAX_AGE_HOURS,
    maxAgeMs,
    total,
    byTld: Object.fromEntries(rows.map(row => [row.tld, Number(row.n || 0)])),
    oldestCheckedAt,
    newestCheckedAt,
    oldestAgeMs,
    newestAgeMs,
    stale: oldestAgeMs != null ? oldestAgeMs > maxAgeMs : false,
  };
  _expiredVisibilityCache = { days: d, ts: Date.now(), value: result };
  return result;
}

async function getExpiredCandidateSupplyStatus() {
  const targetTlds = ['.sh', '.ai', '.io', '.bot'];
  const tldPlaceholders = targetTlds.map(() => '?').join(',');
  // Off the main thread: a scan of every row in four extensions.
  const rows = await dbReadQuery(`
    WITH scoped AS (
      SELECT
        tld,
        stream,
        domain,
        whois_checked,
        expiry_date,
        availability_checked_at,
        registration_available,
        availability_error,
        SUBSTR(domain, 1, LENGTH(domain) - LENGTH(tld)) AS base_name
      FROM domains
      WHERE tld IN (${tldPlaceholders})
        AND stream NOT IN ('godaddy-auction','godaddy-closeout','godaddy-premium','namecheap-auction','marketplace')
    )
    SELECT
      tld,
      COUNT(*) AS total,
      SUM(CASE WHEN stream = 'discovered' THEN 1 ELSE 0 END) AS discovered,
      SUM(CASE WHEN whois_checked IS NULL THEN 1 ELSE 0 END) AS expiry_unpolled,
      SUM(CASE
        WHEN
          (expiry_date < datetime('now') AND (whois_checked IS NULL OR whois_checked < datetime('now', '-5 days')))
          OR (expiry_date BETWEEN datetime('now') AND datetime('now', '+90 days') AND (whois_checked IS NULL OR whois_checked < datetime('now', '-5 days')))
          OR whois_checked IS NULL
          OR (whois_checked < datetime('now', '-30 days') AND expiry_date IS NULL)
          OR (whois_checked < datetime('now', '-30 days') AND expiry_date > datetime('now', '+90 days'))
        THEN 1 ELSE 0
      END) AS expiry_poll_due,
      SUM(CASE WHEN expiry_date IS NOT NULL THEN 1 ELSE 0 END) AS expiry_known,
      SUM(CASE WHEN expiry_date IS NOT NULL AND datetime(expiry_date) <= datetime('now') THEN 1 ELSE 0 END) AS expired_evidence,
      SUM(CASE WHEN expiry_date BETWEEN datetime('now') AND datetime('now', '+90 days') THEN 1 ELSE 0 END) AS expiring_evidence,
      SUM(CASE WHEN availability_checked_at IS NULL THEN 1 ELSE 0 END) AS availability_unverified,
      SUM(CASE
        WHEN expiry_date IS NOT NULL
          AND datetime(expiry_date) <= datetime('now')
          AND (
            availability_checked_at IS NULL
            OR (
              registration_available IS NULL
              AND availability_error IS NOT NULL
              AND availability_error != ''
              AND datetime(availability_checked_at) <= datetime('now', '-6 hours')
            )
            OR (
              registration_available IS NULL
              AND (availability_error IS NULL OR availability_error = '')
              AND datetime(availability_checked_at) <= datetime('now', '-12 hours')
            )
            OR (registration_available = 0 AND datetime(availability_checked_at) <= datetime('now', '-12 hours'))
            OR (registration_available = 1 AND datetime(availability_checked_at) <= datetime('now', '-6 hours'))
          )
        THEN 1 ELSE 0
      END) AS expired_availability_unverified,
      SUM(CASE
        WHEN domain LIKE '%@%'
          OR domain LIKE '% %'
          OR domain GLOB '*[^a-z0-9.-]*'
          OR base_name LIKE '%.%'
          OR base_name LIKE '-%'
          OR base_name LIKE '%-'
          OR LENGTH(base_name) < 2
          OR LENGTH(base_name) > 63
          OR base_name GLOB '*[^a-z0-9-]*'
        THEN 1 ELSE 0
      END) AS malformed
    FROM scoped
    GROUP BY tld
    ORDER BY tld
  `, targetTlds, CONFIG_STATUS_READ_TIMEOUT_MS);
  const byTld = Object.fromEntries(rows.map(row => [row.tld, {
    total: Number(row.total || 0),
    discovered: Number(row.discovered || 0),
    expiryUnpolled: Number(row.expiry_unpolled || 0),
    expiryPollDue: Number(row.expiry_poll_due || 0),
    expiryKnown: Number(row.expiry_known || 0),
    expiredEvidence: Number(row.expired_evidence || 0),
    expiringEvidence: Number(row.expiring_evidence || 0),
    availabilityUnverified: Number(row.availability_unverified || 0),
    expiredAvailabilityUnverified: Number(row.expired_availability_unverified || 0),
    malformed: Number(row.malformed || 0),
  }]));
  for (const tld of targetTlds) {
    byTld[tld] ||= {
      total: 0,
      discovered: 0,
      expiryUnpolled: 0,
      expiryPollDue: 0,
      expiryKnown: 0,
      expiredEvidence: 0,
      expiringEvidence: 0,
      availabilityUnverified: 0,
      expiredAvailabilityUnverified: 0,
      malformed: 0,
    };
  }
  const totals = Object.values(byTld).reduce((acc, item) => {
    acc.total += item.total;
    acc.discovered += item.discovered;
    acc.expiryUnpolled += item.expiryUnpolled;
    acc.expiryPollDue += item.expiryPollDue;
    acc.expiryKnown += item.expiryKnown;
    acc.expiredEvidence += item.expiredEvidence;
    acc.expiringEvidence += item.expiringEvidence;
    acc.availabilityUnverified += item.availabilityUnverified;
    acc.expiredAvailabilityUnverified += item.expiredAvailabilityUnverified;
    acc.malformed += item.malformed;
    return acc;
  }, {
    total: 0,
    discovered: 0,
    expiryUnpolled: 0,
    expiryPollDue: 0,
    expiryKnown: 0,
    expiredEvidence: 0,
    expiringEvidence: 0,
    availabilityUnverified: 0,
    expiredAvailabilityUnverified: 0,
    malformed: 0,
  });
  return {
    targetTlds,
    totals,
    byTld,
    generatedAt: new Date().toISOString(),
  };
}

function registrarConfirmedAvailableWhere(prefix = '') {
  const tlds = getRegistrarRequiredAvailableTlds();
  if (!tlds.length) return '1=1';
  const p = prefix ? `${prefix}.` : '';
  const quoted = tlds.map(tld => `'${String(tld).replace(/'/g, "''")}'`).join(',');
  return `(
    ${p}tld NOT IN (${quoted})
    OR ${p}availability_source = 'registrar'
    OR ${p}availability_source LIKE 'registrar+%'
  )`;
}

function expiringAtSql(prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  return `CASE
    WHEN ${p}stream IN ('godaddy-auction','namecheap-auction','dynadot-auction') THEN ${p}auction_end
    WHEN ${p}stream = 'pending-delete' THEN COALESCE(${p}expiry_date, ${p}auction_end, ${p}drop_date)
    ELSE ${p}expiry_date
  END`;
}

function recentExpiringWhere(days = 90, prefix = '') {
  const n = Math.min(365, Math.max(1, parseInt(days, 10) || 90));
  const p = prefix ? `${prefix}.` : '';
  const nowIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const cutoffIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now','+${n} days')`;
  const today = `date('now')`;
  const cutoffDate = `date('now','+${n} days')`;
  return `(
    (
      ${p}stream IN ('godaddy-auction','namecheap-auction','dynadot-auction')
      AND ${p}auction_end IS NOT NULL
      AND ${p}auction_end > ${nowIso}
      AND ${p}auction_end <= ${cutoffIso}
    )
    OR (
      ${p}stream = 'discovered'
      AND ${p}domain NOT IN (SELECT domain FROM domains WHERE stream = 'pending-delete')
      AND ${p}expiry_date IS NOT NULL
      AND ${p}expiry_date > ${nowIso}
      AND ${p}expiry_date <= ${cutoffIso}
    )
    OR (
      ${p}stream = 'pending-delete'
      AND (
        (
          ${p}expiry_date IS NOT NULL
          AND ${p}expiry_date > ${nowIso}
          AND ${p}expiry_date <= ${cutoffIso}
        )
        OR (
          ${p}expiry_date IS NULL
          AND ${p}auction_end IS NOT NULL
          AND ${p}auction_end > ${nowIso}
          AND ${p}auction_end <= ${cutoffIso}
        )
        OR (
          ${p}expiry_date IS NULL
          AND ${p}auction_end IS NULL
          AND ${p}drop_date IS NOT NULL
          AND date(${p}drop_date) >= ${today}
          AND date(${p}drop_date) <= ${cutoffDate}
        )
      )
    )
  )`;
}

function recentExpiringDomainUnionSql(days = 90, extraWhere = '', unionAll = false) {
  const n = Math.min(365, Math.max(1, parseInt(days, 10) || 90));
  const nowIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const cutoffIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now','+${n} days')`;
  const today = `date('now')`;
  const cutoffDate = `date('now','+${n} days')`;
  const extra = extraWhere ? ` AND (${extraWhere})` : '';
  // UNION dedups (materializes + sorts the whole result before an outer LIMIT can apply),
  // so it can't early-terminate — fine for an exact count, fatal for a bounded probe. UNION
  // ALL streams row-by-row, letting an outer LIMIT stop early (proven: dense .com bounded
  // count 2757ms → 3ms). Callers that need a distinct count keep the default (UNION).
  const U = unionAll ? 'UNION ALL' : 'UNION';
  return `
    SELECT domain
    FROM domains
    WHERE stream IN ('godaddy-auction','namecheap-auction','dynadot-auction')
      AND auction_end IS NOT NULL
      AND auction_end > ${nowIso}
      AND auction_end <= ${cutoffIso}
      ${extra}
    ${U}
    SELECT domain
    FROM domains
    WHERE stream = 'discovered'
      AND domain NOT IN (SELECT domain FROM domains WHERE stream = 'pending-delete')
      AND expiry_date IS NOT NULL
      AND expiry_date > ${nowIso}
      AND expiry_date <= ${cutoffIso}
      ${extra}
    ${U}
    SELECT domain
    FROM domains
    WHERE stream = 'pending-delete'
      AND expiry_date IS NOT NULL
      AND expiry_date > ${nowIso}
      AND expiry_date <= ${cutoffIso}
      ${extra}
    ${U}
    SELECT domain
    FROM domains
    WHERE stream = 'pending-delete'
      AND expiry_date IS NULL
      AND auction_end IS NOT NULL
      AND auction_end > ${nowIso}
      AND auction_end <= ${cutoffIso}
      ${extra}
    ${U}
    SELECT domain
    FROM domains
    WHERE stream = 'pending-delete'
      AND expiry_date IS NULL
      AND auction_end IS NULL
      AND drop_date IS NOT NULL
      AND date(drop_date) >= ${today}
      AND date(drop_date) <= ${cutoffDate}
      ${extra}
  `;
}

let statsRefreshRunning = false;

function activeStatsCount(where = '1=1') {
  const visibleWhere = `(${where}) AND ${visibleDroppedCandidateWhere()}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM domains WHERE ${visibleWhere}`).get().n;
  const ended = db.prepare(`SELECT COUNT(*) AS n FROM domains WHERE ${visibleWhere} AND ${inactiveListingWhere()}`).get().n;
  return total - ended;
}

function activeGroupedStats(field) {
  const visibleWhere = visibleDroppedCandidateWhere();
  const rows = db.prepare(`SELECT ${field} AS value, COUNT(*) AS n FROM domains WHERE ${visibleWhere} GROUP BY ${field}`).all();
  const endedRows = db.prepare(`
    SELECT ${field} AS value, COUNT(*) AS n
    FROM domains
    WHERE ${visibleWhere} AND ${inactiveListingWhere()}
    GROUP BY ${field}
  `).all();
  const endedByValue = new Map(endedRows.map(row => [row.value, row.n]));

  return rows
    .map(row => ({ [field]: row.value, n: row.n - (endedByValue.get(row.value) || 0) }))
    .filter(row => row.n > 0);
}

function buildStats() {
  const total = activeStatsCount();
  // Saved is a curated watchlist — count every saved row regardless of auction
  // status/visibility (consistent with the saved view), so the badge never reads
  // 0 while saved names exist whose auctions have already ended.
  const saved = db.prepare('SELECT COUNT(*) AS n FROM domains WHERE saved = 1').get().n;
  const unseen = activeStatsCount('seen = 0 AND skipped = 0');
  const byStream = activeGroupedStats('stream');
  const byTld = activeGroupedStats('tld').sort((a, b) => b.n - a.n);
  const lastRun = db.prepare(`
    SELECT ran_at, stream, domains_found, domains_new FROM scrape_log
    ORDER BY ran_at DESC LIMIT 8
  `).all();

  // COUNT(*) not COUNT(DISTINCT): the expired universe is ~700k and cross-stream
  // dupes are ~0.04%, so DISTINCT only adds a multi-second temp B-tree for a
  // rounding-error difference. COUNT(*) uses the drop_date index range directly.
  const expiredCount = (days) => {
    const coverage = getExpiredUniverseCoverage({ days });
    if (!coverage.complete) return 0;
    return db.prepare(`SELECT COUNT(*) as n FROM domains WHERE ${recentExpiredWhere(coverage)}`).get().n;
  };
  const expiryCount = (days) => db.prepare(`
    SELECT COUNT(*) AS n
    FROM (${recentExpiringDomainUnionSql(days)})
  `).get().n;

  return {
    total, saved, unseen,
    expired1: expiredCount(1),
    expired7: expiredCount(7),
    expired14: expiredCount(14),
    expired30: expiredCount(30),
    expired60: expiredCount(60),
    expired90: expiredCount(90),
    byStream,
    byTld,
    lastRun,
    expiring1: expiryCount(1),
    expiring7: expiryCount(7),
    expiring14: expiryCount(14),
    expiring30: expiryCount(30),
    expiring60: expiryCount(60),
    expiring90: expiryCount(90),
  };
}

function emptyStatsSnapshot() {
  return {
    total: 0,
    saved: 0,
    unseen: 0,
    expired1: 0,
    expired7: 0,
    expired14: 0,
    expired30: 0,
    expired60: 0,
    expired90: 0,
    byStream: [],
    byTld: [],
    lastRun: [],
    expiring1: 0,
    expiring7: 0,
    expiring14: 0,
    expiring30: 0,
    expiring60: 0,
    expiring90: 0,
  };
}

function overlayLargeProviderStats(stats) {
  const result = { ...(stats || emptyStatsSnapshot()) };
  const byStream = new Map((Array.isArray(result.byStream) ? result.byStream : [])
    .map(row => [row.stream, { ...row }]));
  let total = Number(result.total) || 0;
  // A stream whose inventory is still loading (the first minutes after a
  // restart) has no count here yet. It is named, so a missing stream is never
  // read as an empty one.
  const loading = [];
  for (const stream of listLargeProviderStreams()) {
    const health = largeProviderSnapshotHealth(stream);
    if (!health?.serveable) { if (!byStream.has(stream)) loading.push(stream); continue; }
    const previous = Number(byStream.get(stream)?.n) || 0;
    const count = Number(health.count) || 0;
    byStream.set(stream, { stream, n: count });
    total += count - previous;
  }
  result.total = Math.max(0, total);
  result.byStream = [...byStream.values()];
  if (loading.length) {
    result.streamsLoading = loading;
    result.streamsLoadingNote = `Still loading after a restart, so not counted above: ${loading.join(', ')}. Their counts appear within a few minutes; total leaves them out until then.`;
  }
  return result;
}

function refreshStatsCache({ force = false } = {}) {
  if (!force && !STATS_REFRESH_ENABLED) return;
  if (statsRefreshRunning) return;
  statsRefreshRunning = true;
  const launch = buildMaintenanceLaunch(process.execPath, [path.join(__dirname, 'stats-refresh.js')]);
  const child = spawn(launch.command, launch.args, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.on('error', (err) => {
    statsRefreshRunning = false;
    console.warn('[Stats] refresh worker failed:', err.message);
  });
  child.on('close', (code) => {
    statsRefreshRunning = false;
    if (code !== 0) {
      console.warn(`[Stats] refresh worker exited ${code}: ${stderr.trim()}`);
    }
  });
}

function invalidateStatsCache() {
  if (!STATS_REFRESH_ENABLED) return;
  refreshStatsCache({ force: true });
}

const AUTH_USERS = parseAuthUsers(process.env.DOMAINSCOUT_AUTH_USERS_JSON);
// Native loopback access is authenticated by the desktop boundary. Hosted sessions
// use the deployment secret; a random boot-only value is safer than a credential in
// source and deliberately invalidates sessions if production is misconfigured.
const SESSION_SECRET = process.env.SESSION_SECRET || require('crypto').randomBytes(32).toString('hex');

app.use(cors());
// The My names bulk replace (server/owner-names.js) parses its own larger body
// after auth; every other route keeps the default JSON parser and limit.
// The listing sweep's remote workers report up to 20,000 results in one body, parsed after auth the same way.
const OWNER_NAMES_OWN_BODY_PATHS = [...require('./owner-names').OWNER_NAMES_BODY_PATHS, ...require('./sale-watch-listing-remote').LISTING_REMOTE_BODY_PATHS];
const defaultJsonBody = express.json();
app.use((req, res, next) => (OWNER_NAMES_OWN_BODY_PATHS.includes(req.path) ? next() : defaultJsonBody(req, res, next)));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  // Kept on the data volume so a deploy does not log anyone out.
  store: new (require('./session-store').SqliteSessionStore)({ dataDir: DATA_BASE_PATH }),
  cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 }, // 30 days
}));

// ── Auth middleware ──────────────────────────────────────────────────────────
function normalizeRemoteIp(rawIp) {
  return String(rawIp || '')
    .replace(/^::ffff:/, '')
    .replace(/^::1$/, '127.0.0.1');
}

function isLocalRequest(req) {
  if (process.env.DISABLE_AUTH === '1') return true;
  const host = (req.headers.host || '').split(':')[0];
  const socketIp = normalizeRemoteIp(req.socket?.remoteAddress || '');
  // A hosted reverse proxy legitimately reaches the container from an RFC1918
  // address. Private network provenance is therefore not a local-user proof.
  // Native desktop access is loopback at both the HTTP Host and socket boundary.
  return ['localhost', '127.0.0.1', '::1'].includes(host) && socketIp === '127.0.0.1';
}

// Read-only agent access: AgentForge cloud agents (and any other automation)
// authenticate with DOMAINSCOUT_AGENT_TOKEN via the X-DomainScout-Token header
// or a ?token= query param (agent web_fetch tools can't always set headers).
// Scope is deliberately narrow: GET requests under /api/, plus the universe
// import endpoint with its dedicated token — never the UI session or other mutations.
function agentTokenAllowed(req) {
  const presented = String(req.headers['x-domainscout-token'] || req.query?.token || '');
  const matches = expectedValue => {
    const expected = String(expectedValue || '');
    if (expected.length < 16 || presented.length !== expected.length) return false;
    try {
      return require('crypto').timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
    } catch {
      return false;
    }
  };
  if (req.method === 'POST' && require('./universe-token-paths').UNIVERSE_TOKEN_POST_PATHS.includes(req.path)) {
    return matches(process.env.DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN)
      || matches(process.env.DOMAINSCOUT_AGENT_TOKEN);
  }
  if (req.method === 'POST' && require('./universe-token-paths').AGENT_TOKEN_POST_PATHS.includes(req.path)) {
    return matches(process.env.DOMAINSCOUT_AGENT_TOKEN);
  }
  if (req.method !== 'GET') return false;
  return matches(process.env.DOMAINSCOUT_AGENT_TOKEN);
}

function requireAuth(req, res, next) {
  if (isLocalRequest(req)) return next();
  if (req.session?.authed) return next();
  // The single unauthenticated data route: the public read-only live-sites
  // feed (server/live-sites-feed.js). Exact path, GET/OPTIONS only.
  if (req.path === '/api/public/live-sites' && (req.method === 'GET' || req.method === 'OPTIONS')) return next();
  // The public read-only live-trends index (server/live-trends.js). Exact path, GET/OPTIONS only.
  if (req.path === '/api/public/live-trends' && (req.method === 'GET' || req.method === 'OPTIONS')) return next();
  // The public live-sites page (public/live.html). Exact path, GET only.
  if (req.path === '/live' && req.method === 'GET') return next();
  if (req.path === '/login' || req.path === '/api/login' || req.path === '/api/stats' || req.path === '/api/health' || req.path === '/openapi.json' || req.path === '/api/openapi.json' || req.path === '/llms.txt') return next();
  if (req.path.startsWith('/api/') && agentTokenAllowed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  const nextPath = safeReturnPath(req.originalUrl, '/');
  res.redirect(`/login?next=${encodeURIComponent(nextPath)}`);
}

// ── Login page ───────────────────────────────────────────────────────────────
app.get('/login', (req, res) => {
  const nextPath = safeReturnPath(req.query.next, '/');
  if (isLocalRequest(req)) return res.redirect(nextPath);
  if (req.session?.authed) return res.redirect(nextPath);
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>DomainScout — Login</title>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0a0a0f; color: #e0e0e0; font-family: 'JetBrains Mono', monospace; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { width: 360px; }
    .wordmark { font-size: 28px; font-weight: 700; letter-spacing: -1px; margin-bottom: 32px; }
    .wordmark span { color: #22c55e; }
    form { display: flex; flex-direction: column; gap: 12px; }
    input { background: #16161e; border: 1px solid #2a2a3a; color: #e0e0e0; padding: 12px 14px; border-radius: 6px; font-family: inherit; font-size: 14px; outline: none; }
    input:focus { border-color: #22c55e; }
    button { background: #22c55e; color: #0a0a0f; border: none; padding: 12px; border-radius: 6px; font-family: inherit; font-size: 14px; font-weight: 700; cursor: pointer; margin-top: 4px; }
    button:hover { background: #16a34a; }
    .err { color: #f87171; font-size: 13px; display: none; }
    .err.show { display: block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="wordmark">domain<span>scout</span></div>
    <form method="POST" action="/api/login">
      <input name="next" type="hidden" value="${escapeHtmlAttribute(nextPath)}">
      <input name="username" type="text" placeholder="username" autocomplete="username" autofocus>
      <input name="password" type="password" placeholder="password" autocomplete="current-password">
      <p class="err ${req.query.err ? 'show' : ''}">Invalid credentials</p>
      <button type="submit">Sign in →</button>
    </form>
  </div>
</body>
</html>`);
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const nextPath = safeReturnPath(req.body?.next, '/');
  if (verifyCredentials(AUTH_USERS, username, password)) {
    req.session.authed = true;
    req.session.username = String(username).trim();
    return req.session.save(error => {
      if (error) return res.status(500).type('text').send('Unable to create session');
      res.redirect(nextPath);
    });
  }
  res.redirect(`/login?err=1&next=${encodeURIComponent(nextPath)}`);
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/login');
});

// Public, non-secret desired-state pointer for installed clients. It exposes
// only the immutable commit already serving production. Device updaters still
// prove that commit belongs to the configured production branch, run the full
// test gate, and install through the rollback-capable release boundary.
app.get('/api/release-channel', (_req, res) => {
  const sourceCommit = [
    process.env.RAILWAY_GIT_COMMIT_SHA,
    process.env.DOMAINSCOUT_RELEASE_COMMIT,
    process.env.GIT_COMMIT_SHA,
  ].map(value => String(value || '').trim().toLowerCase())
    .find(value => /^[a-f0-9]{40}$/.test(value));
  res.set('Cache-Control', 'no-store');
  if (!sourceCommit) {
    return res.status(503).json({
      schema: 'domainscout.release-channel/v1',
      error: 'release_commit_unavailable',
    });
  }
  return res.json({
    schema: 'domainscout.release-channel/v1',
    channel: 'production',
    sourceCommit,
    repository: 'https://github.com/Oldshue/DomainScout.git',
    branch: 'master',
  });
});

// DomainScout as a tool server agents connect to by sign-in (server/mcp-oauth.js).
// Mounted ahead of the login wall because it carries its own: the approval
// page requires the ordinary login session, and /mcp requires a token it issued.
// Names the owner is watching (server/watchlist.js): the eye on any row.
const watchlist = require('./watchlist').openWatchlist({ dataDir: DATA_BASE_PATH, port: PORT });
require('./mcp-oauth').installMcp(app, {
  watchlist,
  dataDir: DATA_BASE_PATH,
  port: PORT,
  safeReturnPath,
  sessionAuthed: req => isLocalRequest(req) || !!req.session?.authed,
  agentTokenOk: req => {
    const presented = String(req.headers['x-domainscout-token'] || '');
    const expected = String(process.env.DOMAINSCOUT_AGENT_TOKEN || '');
    if (expected.length < 16 || presented.length !== expected.length) return false;
    return require('crypto').timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
  },
});

// All routes below require auth
app.use(requireAuth);
watchlist.routes(app);

// The native shell may navigate before its owned service has converged. Admit
// the real frontend only when this running process was started from the exact
// immutable build embedded in the app bundle; a previous process can never
// masquerade as the newly installed release merely because files changed below it.
const runningSourceCommit = (() => {
  const candidates = [
    process.env.DOMAINSCOUT_RELEASE_COMMIT,
    process.env.RAILWAY_GIT_COMMIT_SHA,
    process.env.GIT_COMMIT_SHA,
  ];
  try {
    candidates.push(fs.readFileSync(path.join(__dirname, '../.source-commit'), 'utf8'));
  } catch (_) {}
  return candidates.map(value => String(value || '').trim().toLowerCase())
    .find(value => /^[a-f0-9]{40}$/.test(value)) || null;
})();

app.get('/', (req, res, next) => {
  const expectedBuild = String(req.query.expectedBuild || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(expectedBuild)) return next();
  if (runningSourceCommit === expectedBuild) return next();
  res.set('Cache-Control', 'no-store');
  res.status(503).type('html').send(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0.25"><title>DomainScout converging</title><body></body>`);
});

// Stable human-facing deep link. Authentication preserves this destination, then
// the canonical query-state URL makes the selected Sale Watch surface reload-safe.
app.get('/sale-watch', (_req, res) => {
  res.redirect(302, '/?stream=_salewatch');
});

app.get('/live', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../public/live.html'));
});

app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders(res, filePath) {
    // The native desktop is updated in place. Never let WKWebView keep an older
    // controller script after a verified release has replaced the app bundle.
    if (/\.(?:html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  },
}));

// Provider-neutral desktop shell readiness. This route must remain independent
// of snapshot parsing, database queries, and provider refresh work so native
// clients can paint immediately while each configured provider warms in the UI.
app.get('/api/desktop-readiness', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ready: true,
    frontend: true,
  });
});

// Native end-user-sale ledger. AgentForge governs collection and adjudication;
// DomainScout owns the user-facing projection and never redirects the operator
// into a separate control-plane interface.
const SALE_WATCH_PROBABLE_DB_PATH = path.join(DATA_BASE_PATH, 'sale_watch_probable.db');
const SALE_WATCH_DISCOVERY_PATH = path.join(DATA_BASE_PATH, 'sale-watch-discovery.json');
const SALE_WATCH_LEDGER_PATH = path.join(__dirname, '../config/sale-watch-ledger.json');
const SALE_WATCH_INTERACTIVE_DISCOVERY_PATH = path.join(DATA_BASE_PATH, '.sale-watch-interactive-uses-index');
{
  const Database = require('better-sqlite3');
  const projectionDb = new Database(SALE_WATCH_PROBABLE_DB_PATH);
  try { ensureProjectionSchema(projectionDb); } finally { projectionDb.close(); }
}
let probableProjectionBuild = null;
let probableProjectionQueued = false;
function buildProbableProjection(reason) {
  if (!fs.existsSync(SALE_WATCH_DISCOVERY_PATH)) return false;
  if (probableProjectionBuild) { probableProjectionQueued = true; return false; }
  probableProjectionBuild = { waiting: true, reason };
  heavyJobGate.wait('sale-watch-probable-projection').then((releaseGate) => {
    let child;
    try {
      child = spawn(process.execPath, [path.join(__dirname, '../scripts/build-sale-watch-probable.js'), SALE_WATCH_PROBABLE_DB_PATH, SALE_WATCH_LEDGER_PATH, SALE_WATCH_DISCOVERY_PATH], {
        cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      probableProjectionBuild = null;
      releaseGate();
      console.warn(`[Sale Watch] ${reason} probable projection spawn failed: ${err.message}`);
      return;
    }
    probableProjectionBuild = child;
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { if (stdout.length < 65536) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk; });
    const done = (code, errMsg = null) => {
      probableProjectionBuild = null;
      releaseGate();
      if (errMsg) console.warn(`[Sale Watch] ${reason} probable projection error: ${errMsg}`);
      else if (code === 0) console.log(`[Sale Watch] ${reason} indexed probable projection: ${stdout.trim()}`);
      else console.warn(`[Sale Watch] ${reason} probable projection failed (exit ${code}): ${stderr.trim()}`);
      if (probableProjectionQueued) { probableProjectionQueued = false; buildProbableProjection('queued'); }
    };
    let settled = false;
    child.once('error', err => { if (!settled) { settled = true; done(null, err.message); } });
    child.once('exit', code => { if (!settled) { settled = true; done(code); } });
  }).catch((err) => {
    probableProjectionBuild = null;
    console.warn(`[Sale Watch] ${reason} probable projection gate error: ${err.message}`);
  });
  return true;
}

let _saleWatchDailyExtensionEnricher = null;
function saleWatchDailyExtensionEnricher() {
  if (_saleWatchDailyExtensionEnricher) return _saleWatchDailyExtensionEnricher;
  const { createDailyExtensionEnricher } = require('./sale-watch-extension-counts');
  _saleWatchDailyExtensionEnricher = createDailyExtensionEnricher({
    readCounts: (bases) => { const u = getSupportedTldUniverse(); return dbReadQuery(null, { bases, universe: { id: u.id, version: u.version, count: u.count, tlds: u.tlds } }, 10000, null, 'tld.verified-counts'); },
    enqueue: (bases) => queueReceiptsForRows(bases.map(base_name => ({ base_name })), { band: -750000, max: 200, label: 'SaleWatchDaily' }),
  });
  return _saleWatchDailyExtensionEnricher;
}

// Sale Watch daily feed snapshot (server/sale-watch-daily-snapshot.js): the
// 14-day window is built by a background producer in a Sale Watch read lane
// with its own long deadline, held in memory and written atomically beside
// sale_watch.db. GET /api/sale-watch/daily answers from memory only. The last
// snapshot file is loaded synchronously here, before app.listen.
const saleWatchDailySnapshotLib = require('./sale-watch-daily-snapshot');
// One snapshot per window (14 primary; 30 and 90 built after it).
const saleWatchDailySnapshot = saleWatchDailySnapshotLib.createDailySnapshotSet({
  dir: DATA_BASE_PATH,
  build: (days) => (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, { days }, 600000, 'sale-watch-maintenance', 'sale-watch.daily-snapshot')),
  enrich: (s) => Promise.resolve(saleWatchDailyExtensionEnricher().enrich({ days: [{ rows: s.rows }] })).then(() => s),
});

registerSaleWatchRoutes(app, {
  discoveryPath: SALE_WATCH_INTERACTIVE_DISCOVERY_PATH,
  reconstructionLoader: (query) => (RECON_ENABLED
    ? (saleWatchMigration.isMigrationReady() ? dbReadQuery(null,query,45000,'sale-watch-page','sale-watch.page') : { status: 'pending', migration: saleWatchMigration.migrationState() })
    : (query.view === 'probable' ? dbReadQuery(null,query,5000,'sale-watch-probable','sale-watch.probable') : [])),
  reconstructionCoverage: () => (RECON_ENABLED ? dbReadQuery(null,{},20000,'sale-watch-heavy','sale-watch.coverage') : null),
  // Raw reconstruction history remains available where that operator lane is
  // configured; the desktop browser itself reads only the bounded projection.
  candidateLoader: (query) => (RECON_ENABLED ? dbReadQuery(null,query,20000,'sale-watch-heavy','sale-watch.candidates') : null),
  // Freshness contract parts: indexed reads in the off-main sale-watch worker.
  freshnessLoader: () => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, {
    movementDir: process.env.DOMAINSCOUT_UNIVERSE_DIR || path.join(DATA_BASE_PATH, 'universe'),
    discoveryPath: SALE_WATCH_DISCOVERY_PATH,
    dataDir: DATA_BASE_PATH,
  }, 15000, 'sale-watch-freshness', 'sale-watch.freshness')) : null),
  waveSupervisorState: () => ({
    ...require('./sale-watch-wave-supervisor').waveSupervisorState(),
    admission: saleWatchWaveAdmissionState(),
  }),
  // Sale Watch insights (server/sale-watch-insights.js): reads in the Sale
  // Watch read lane (plain data); writes + schema in an off-main writer.
  insightQueueLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, query, 20000, 'sale-watch', 'sale-watch.insight-queue')) : null),
  // Each daily page's rows get verified whole-root extension counts in one
  // bounded batch on a domains.db read lane (not the Sale Watch lane).
  // Lazy: RECON_ENABLED is defined later in this file; read it per request.
  // Expanded-row evidence: primary-key read in the Sale Watch read lane, normal short deadline.
  dailyEvidenceLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, { domain: query.domain }, 20000, 'sale-watch', 'sale-watch.daily-evidence')) : null),
  // Sale Watch ledger (server/sale-watch-ledger.js): every read is a primary-key
  // range in the Sale Watch read lane, with the normal short deadline.
  ledgerLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, query, 20000, 'sale-watch', 'sale-watch.ledger')) : null),
  ledgerTrendLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, query, 20000, 'sale-watch', 'sale-watch.ledger-trend')) : null),
  ledgerRisingLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, query, 20000, 'sale-watch', 'sale-watch.ledger-rising')) : null),
  dailySnapshot: { serve: (q) => (RECON_ENABLED ? saleWatchDailySnapshot.serve(q) : null), serveTrends: (q) => (RECON_ENABLED ? saleWatchDailySnapshot.serveTrends(q) : null), freshnessCheck: () => (RECON_ENABLED ? saleWatchDailySnapshot.freshnessCheck() : null) },
  insightDailyLoader: (query) => (RECON_ENABLED ? (saleWatchMigration.assertMigrationReady(), Promise.resolve(dbReadQuery(null, query, 20000, 'sale-watch', 'sale-watch.daily')).then(page => (page && page.status !== 'pending' ? saleWatchDailyExtensionEnricher().enrich(page) : page))) : null),
  insightWriter: (payload) => (RECON_ENABLED
    ? (saleWatchMigration.assertMigrationReady(), require('./sale-watch-insights').writeInsightsOffThread(path.join(DATA_BASE_PATH, 'sale_watch.db'), payload))
    : Promise.reject(new Error('Sale Watch reconstruction store is not configured on this deployment'))),
});
require('./sale-watch-trends').registerSaleWatchTrendRoutes(app, {
  loader: (query) => (RECON_ENABLED
    ? require('./sale-watch-trends').readSnapshotTrends(
      saleWatchDailySnapshot.current(query.days === 30 ? 90 : query.days === 14 ? 30 : 14)
        || saleWatchDailySnapshot.current(90)
        || saleWatchDailySnapshot.current(30)
        || saleWatchDailySnapshot.current(14),
      query)
    : null),
});
require('./sale-watch-intel').registerSaleWatchIntelRoutes(app, {
  dataDir: DATA_BASE_PATH,
  listingDbPath: path.join(DATA_BASE_PATH, 'sale_watch_listing.db'),
  runRead: (operation, params) => (RECON_ENABLED
    ? (saleWatchMigration.assertMigrationReady(), dbReadQuery(null, params, 20000, 'sale-watch', operation))
    : Promise.resolve({ schema: 'domainscout.sale-watch-intel/v1', latestDay: null, terms: [], keywords: [], sales: [] })),
});

// ── GET /api/domains ────────────────────────────────────────────────────────
// Filters: stream, tld, minLength, maxLength, noNumbers, noHyphens,
//          minAge, maxAge, hasWayback, dnsAvailable, q (search), seen, saved, skipped
// Sort: field, dir. Pagination: page, limit

function parseBoundedPositiveInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function compactMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'no listed price';
  return `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function daysUntil(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.ceil((time - Date.now()) / 86400000);
}

// ms to add to a UTC instant to get the wall-clock reading in `tz`.
function tzOffsetMs(date, tz) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {});
  const asWall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour === 24 ? 0 : +p.hour, +p.minute, +p.second);
  return asWall - date.getTime();
}
// The UTC instant of local midnight for calendar day (y,mo,d) in `tz` (DST-safe).
function tzMidnightUtc(y, mo, d, tz) {
  let t = Date.UTC(y, mo - 1, d, 0, 0, 0);
  for (let k = 0; k < 2; k++) t = Date.UTC(y, mo - 1, d, 0, 0, 0) - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}
function localDateWindow(offsetDays = 0) {
  // Resolve relative dates in the auction reference timezone, NOT the server's. On a
  // UTC host (Railway) "today"/"tomorrow" otherwise shift a full day ahead of the
  // user, so a relative-date query silently ranks the wrong auction day and drops the
  // names actually closing that day. GoDaddy auction days are Pacific-referenced;
  // override with DOMAINSCOUT_TZ for any other source/region.
  const tz = process.env.DOMAINSCOUT_TZ || 'America/Los_Angeles';
  const nowParts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).reduce((a, x) => (a[x.type] = x.value, a), {});
  const shifted = new Date(Date.UTC(+nowParts.year, +nowParts.month - 1, +nowParts.day + offsetDays));
  const y = shifted.getUTCFullYear(), mo = shifted.getUTCMonth() + 1, d = shifted.getUTCDate();
  const start = tzMidnightUtc(y, mo, d, tz);
  const end = tzMidnightUtc(y, mo, d + 1, tz);
  return { start: start.toISOString(), end: end.toISOString(), label: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
}

function rollingDateWindow(hours = 24) {
  const boundedHours = Math.min(24 * 31, Math.max(1, Number(hours) || 24));
  const start = new Date();
  const end = new Date(start.getTime() + boundedHours * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString(), label: `next${boundedHours}h` };
}

function parseDomainDateWindow(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'any') return null;
  if (raw === 'today') return localDateWindow(0);
  if (raw === 'tomorrow') return localDateWindow(1);
  if (raw === 'next24h' || raw === 'next24' || raw === '24h') return rollingDateWindow(24);
  // One calendar day, read in the same reference timezone as today/tomorrow.
  const dayMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dayMatch) {
    const tz = process.env.DOMAINSCOUT_TZ || 'America/Los_Angeles';
    const y = Number(dayMatch[1]), mo = Number(dayMatch[2]), d = Number(dayMatch[3]);
    const start = tzMidnightUtc(y, mo, d, tz);
    if (!Number.isFinite(start.getTime())) return null;
    return { start: start.toISOString(), end: tzMidnightUtc(y, mo, d + 1, tz).toISOString(), label: raw };
  }
  const nextMatch = raw.match(/^next(\d+)$/);
  if (nextMatch) {
    const days = parseBoundedPositiveInt(nextMatch[1], 0, 1, 31);
    if (days > 0) {
      return {
        start: localDateWindow(0).start,
        end: localDateWindow(days).end,
        label: `next${days}`,
      };
    }
  }
  return null;
}

function domainDateWindowFromRequest(req) {
  if (req.query.dateWindow != null) return parseDomainDateWindow(req.query.dateWindow);
  // Backward-compatible alias for old links generated by the removed checkbox.
  if (req.query.expiryToday === '1') return parseDomainDateWindow('next24h');
  return null;
}

function parseAgentAuctionDateWindow(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'current' || raw === 'latest' || raw === 'active') return null;
  if (raw === 'today') return localDateWindow(0);
  if (raw === 'tomorrow') return localDateWindow(1);
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const start = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(start.getTime())) return null;
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString(), label: raw };
}

const ACTIVE_AUCTION_STREAMS_SQL = ACTIVE_AUCTION_STREAMS
  .map(s => `'${String(s).replace(/'/g, "''")}'`)
  .join(',');
const ACTIVE_AUCTION_STREAM_SET = new Set(ACTIVE_AUCTION_STREAMS);

function dateWindowCondition(field, startParam = 'todayStart', endParam = 'todayEnd') {
  // Compare the stored ISO timestamp directly against ISO bounds (params come from
  // Date.toISOString(), same format as stored values). Do NOT wrap the column in
  // datetime() — that makes the predicate non-sargable and forces a full table
  // scan of ~700k rows, so a "today" auction query took >60s and hung the page.
  // Direct ISO string comparison is chronological AND lets idx_auction_end /
  // idx_expiry_date serve the range (~0.06s).
  return `${field} IS NOT NULL
    AND ${field} >= @${startParam}
    AND ${field} < @${endParam}`;
}

function endingDateWindowConditionForStream(stream, startParam = 'todayStart', endParam = 'todayEnd') {
  const auctionEndWindow = dateWindowCondition('auction_end', startParam, endParam);
  const expiryWindow = dateWindowCondition('expiry_date', startParam, endParam);

  if (stream && stream !== 'all') {
    return ACTIVE_AUCTION_STREAM_SET.has(stream) ? auctionEndWindow : expiryWindow;
  }

  return `((
      stream IN (${ACTIVE_AUCTION_STREAMS_SQL})
      AND ${auctionEndWindow}
    ) OR (
      stream NOT IN (${ACTIVE_AUCTION_STREAMS_SQL})
      AND ${expiryWindow}
    ))`;
}

function endingTodayConditionForStream(stream) {
  return endingDateWindowConditionForStream(stream);
}

function countPhrase(value, singular, plural = `${singular}s`) {
  const count = Number(value || 0);
  if (!Number.isFinite(count) || count <= 0) return null;
  return `${count} ${count === 1 ? singular : plural}`;
}

const AGENTFORGE_STREAM_ALIASES = new Map(Object.entries({
  auction: 'godaddy-auction',
  auctions: 'godaddy-auction',
  'godaddy-auctions': 'godaddy-auction',
  'godaddy auction': 'godaddy-auction',
  'godaddy auctions': 'godaddy-auction',
  closeout: 'godaddy-closeout',
  closeouts: 'godaddy-closeout',
  'godaddy closeout': 'godaddy-closeout',
  'godaddy closeouts': 'godaddy-closeout',
  premium: 'marketplace',
  premiums: 'marketplace',
  marketplace: 'marketplace',
  market: 'marketplace',
  pending: 'pending-delete',
  'pending delete': 'pending-delete',
  'pending-delete': 'pending-delete',
  pendingdelete: 'pending-delete',
  namecheap: 'namecheap-auction',
  'namecheap auction': 'namecheap-auction',
  'namecheap auctions': 'namecheap-auction',
  dynadot: 'dynadot-auction',
  'dynadot auction': 'dynadot-auction',
  'dynadot auctions': 'dynadot-auction',
  dropcatch: 'dropcatch-auction',
  'dropcatch auction': 'dropcatch-auction',
  'dropcatch auctions': 'dropcatch-auction',
  'dropcatch-auction': 'dropcatch-auction',
  'pending-delete-drops': 'pending-delete-drops',
  'expiring-drops': 'pending-delete-drops',
  deleting: 'pending-delete-drops',
  droplist: 'pending-delete-drops',
  expired: '_expired30',
  'recent expired': '_expired30',
  'recent-expired': '_expired30',
  'recently expired': '_expired30',
  discovered: 'discovered',
  all: 'all',
}));

function normalizeAgentStream(value, fallback = 'godaddy-auction') {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return fallback;
  const compact = raw.replace(/[^a-z0-9]/g, '');
  const expiredMatch = compact.match(/^(?:recentlyexpired|recentexpired|expired)(\d+)?$/);
  if (expiredMatch) {
    const days = parseBoundedPositiveInt(expiredMatch[1], 30, 1, 365);
    return `_expired${days}`;
  }
  const cleaned = raw.replace(/_/g, '-').replace(/\s+/g, ' ');
  return AGENTFORGE_STREAM_ALIASES.get(cleaned) || cleaned.replace(/\s+/g, '-');
}

const DOMAIN_SORT_FIELD_ALIASES = new Map(Object.entries({
  bids: 'bid_count',
  bidcount: 'bid_count',
  bid_count: 'bid_count',
  numberofbids: 'bid_count',
  price: 'auction_price',
  auctionprice: 'auction_price',
  auction_price: 'auction_price',
  end: 'auction_end',
  ends: 'auction_end',
  ending: 'auction_end',
  auctionend: 'auction_end',
  auction_end: 'auction_end',
  expiring: 'expiring_at',
  expiringat: 'expiring_at',
  expiring_at: 'expiring_at',
  expiringdate: 'expiring_at',
  expiring_date: 'expiring_at',
  expiry: 'expiry_date',
  expirydate: 'expiry_date',
  expiry_date: 'expiry_date',
  drop: 'drop_date',
  dropdate: 'drop_date',
  drop_date: 'drop_date',
  available: 'first_available_at',
  availableat: 'first_available_at',
  firstavailable: 'first_available_at',
  firstavailableat: 'first_available_at',
  first_available_at: 'first_available_at',
  confirmed: 'first_available_at',
  confirmedat: 'first_available_at',
  tldstaken: 'tlds_taken',
  tlds_taken: 'tlds_taken',
  age: 'age_years',
  ageyears: 'age_years',
  age_years: 'age_years',
  wayback: 'wayback_snapshots',
  waybacksnapshots: 'wayback_snapshots',
  wayback_snapshots: 'wayback_snapshots',
  takenin: 'taken_in_status',
  takeninstatus: 'taken_in_status',
  taken_in_status: 'taken_in_status',
  siblingtld: 'taken_in_status',
  sibling_tld: 'taken_in_status',
}));

function normalizeDomainSortField(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const compact = raw.replace(/[^a-z0-9_]/gi, '').toLowerCase();
  const snake = raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
  return DOMAIN_SORT_FIELD_ALIASES.get(compact) || DOMAIN_SORT_FIELD_ALIASES.get(snake) || snake;
}

function agentStreamLabel(stream) {
  const expiredMatch = String(stream || '').match(/^_expired(\d+)$/);
  if (expiredMatch) return `recent expired (${expiredMatch[1]}d)`;
  return {
    'godaddy-auction': 'GoDaddy auction',
    'godaddy-closeout': 'GoDaddy closeout',
    'namecheap-auction': 'Namecheap auction',
    'dynadot-auction': 'Dynadot auction',
    'dropcatch-auction': 'DropCatch auction',
    'pending-delete-drops': 'Pending Delete drops (next 5-6d)',
    marketplace: 'marketplace/premium',
    'pending-delete': 'pending-delete',
    discovered: 'discovered',
    all: 'all active',
  }[stream] || stream;
}

function isGoDaddyCloseoutStream(streamOrDomain) {
  if (!streamOrDomain) return false;
  if (typeof streamOrDomain === 'string') return streamOrDomain === 'godaddy-closeout';
  return streamOrDomain.stream === 'godaddy-closeout' || /closeout/i.test(String(streamOrDomain.source || ''));
}

function closeoutInventoryMetadata() {
  return {
    status: 'current GoDaddy BuyNow closeout snapshot',
    sourceFeed: 'closeout_listings.json.zip',
    dateFieldMeaning: 'auctionEnd is the original auction transition time, not active closeout expiry or availability proof',
  };
}

function observedCloseoutPrice(domain) {
  if (!isGoDaddyCloseoutStream(domain)) return null;
  const price = Number(domain.auction_price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function buildAgentResearchSignals(domain) {
  const signals = [];
  const length = Number(domain.length || String(domain.domain || '').split('.')[0]?.length || 0);
  const isCloseout = isGoDaddyCloseoutStream(domain);
  if (isCloseout) signals.push('GoDaddy BuyNow closeout snapshot');
  if (domain.tld) signals.push(`extension=${domain.tld}`);
  if (length) signals.push(`length=${length}`);
  if (!domain.has_numbers && !domain.has_hyphens) signals.push('clean spelling');
  if (Number(domain.tlds_taken || 0) > 0) signals.push(`${countPhrase(domain.tlds_taken, 'TLD')} already registered`);
  const closeoutPrice = observedCloseoutPrice(domain);
  if (closeoutPrice != null) signals.push(`currentCloseoutPrice=$${closeoutPrice}`);
  // Non-closeout bid_count / auction_price intentionally NOT surfaced as signals —
  // they are stale scrape snapshots (an escalating auction reads 0 bids / an old
  // price), which misleads ranking.
  if (Number(domain.age_years || 0) > 0) signals.push(`${countPhrase(domain.age_years, 'year')} old`);
  if (Number(domain.wayback_snapshots || 0) > 0) signals.push(`${countPhrase(domain.wayback_snapshots, 'Wayback snapshot')} recorded`);
  if (isCloseout && domain.auction_end) {
    signals.push(`originalAuctionTransition=${domain.auction_end}`);
  } else if (domain.auction_end || domain.expiry_date || domain.drop_date) {
    signals.push(`date=${domain.auction_end || domain.expiry_date || domain.drop_date}`);
  }
  return signals.filter(Boolean);
}

function secondLevelName(domainName = '') {
  const raw = String(domainName || '').toLowerCase().trim();
  if (!raw) return '';
  const first = raw.split('.')[0] || raw;
  return first.replace(/[^a-z0-9-]/g, '');
}

function oneLetterDeletionVariants(word = '') {
  const raw = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  const variants = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const variant = raw.slice(0, i) + raw.slice(i + 1);
    if (variant.length >= 4) variants.add(variant);
  }
  return variants;
}

const COMMON_DROPPED_LETTER_WORDS = [
  'supply', 'sylvan', 'service', 'advisor', 'medical', 'health', 'finance',
  'crypto', 'market', 'travel', 'realty', 'insurance', 'digital', 'software',
  'systems', 'cloud', 'dental', 'legal', 'property', 'security', 'delivery',
  'coupon', 'beauty', 'credit', 'mortgage', 'agency', 'global',
];
const DROPPED_LETTER_LOOKUP = new Map();
for (const word of COMMON_DROPPED_LETTER_WORDS) {
  for (const variant of oneLetterDeletionVariants(word)) {
    if (!DROPPED_LETTER_LOOKUP.has(variant)) DROPPED_LETTER_LOOKUP.set(variant, word);
  }
}
const WEAK_RESALE_TLDS = new Set(['store', 'online', 'xyz', 'info', 'biz', 'club', 'agency', 'digital', 'shop', 'solutions', 'cc']);
const COMMON_INITIALISMS = new Set(['ai', 'api', 'ar', 'crm', 'erp', 'hr', 'ip', 'it', 'qa', 'saas', 'seo', 'ui', 'ux', 'vr']);
const VERTICAL_SUFFIXES = [
  'guns', 'ammo', 'realty', 'insurance', 'law', 'medical', 'systems', 'finance',
  'capital', 'health', 'dental', 'crypto', 'cloud', 'marketing', 'media',
  'advisors', 'consulting', 'software',
];

function buildAgentMarketWarnings(domain) {
  const warnings = [];
  const sld = secondLevelName(domain.domain);
  const tld = String(domain.tld || '').replace(/^\./, '').toLowerCase();
  if (!sld) return warnings;
  if (WEAK_RESALE_TLDS.has(tld)) warnings.push(`weak resale TLD: .${tld}`);
  if (sld.includes('-') || domain.has_hyphens) warnings.push('hyphenated name');
  if (/[0-9]/.test(sld) || domain.has_numbers) warnings.push('contains numbers');
  for (const [variant, word] of DROPPED_LETTER_LOOKUP.entries()) {
    if (sld.includes(variant) && !sld.includes(word)) {
      warnings.push(`possible dropped-letter spelling: ${variant} for ${word}`);
      break;
    }
  }
  for (const suffix of VERTICAL_SUFFIXES) {
    if (!sld.endsWith(suffix)) continue;
    const prefix = sld.slice(0, -suffix.length);
    if (/^[a-z]{1,3}$/.test(prefix) && !COMMON_INITIALISMS.has(prefix)) {
      warnings.push(`arbitrary initials plus vertical term: ${prefix}+${suffix}`);
    }
  }
  const commerceWords = ['shop', 'store', 'mall'];
  const commerceHits = commerceWords.filter(word => sld.includes(word));
  if (commerceHits.length >= 2) warnings.push(`stacked commerce terms: ${commerceHits.join('+')}`);
  if (/(?:bro|hq)$/.test(sld)) warnings.push('low-signal brand suffix');
  return warnings;
}

function agentMarketabilitySummary(domain) {
  const warnings = buildAgentMarketWarnings(domain);
  return warnings.length ? `warnings: ${warnings.join('; ')}` : 'no deterministic marketability warnings';
}

// Minimal row for compact/full-inventory pulls — enough to scan every name AND
// rank it on REAL signals: name/tld/length/price plus the raw research fields
// (extensions taken = market validation, domain age/wayback = prior use).
// These are the same raw fields the full response exposes — NOT a precomputed
// quality score; the agent still does its own ranking. Without them, ranking the
// whole set collapses to "short string = good", which surfaces gibberish.
function compactCandidateFromDomain(domain, index) {
  const closeoutPrice = observedCloseoutPrice(domain);
  const marketWarnings = buildAgentMarketWarnings(domain);
  return {
    i: index + 1,
    domain: domain.domain,
    tld: domain.tld,
    length: domain.length,
    // For GoDaddy closeouts, auction_price is the BuyNow amount from the current
    // closeout snapshot. For live auctions we still omit stale bid/price snapshots;
    // those must be refreshed from the listing for a finalist set.
    ...(closeoutPrice != null ? { currentPrice: closeoutPrice, price: closeoutPrice } : {}),
    tldsTaken: domain.tlds_taken ?? domain.tldsTaken ?? null,
    extensionsLowerBound: domain.tlds_lower_bound ?? null,
    extensionsStatus: domain.tlds_coverage?.status || 'partial',
    extensionCoverage: domain.tlds_coverage || null,
    ageYears: domain.age_years,
    wayback: domain.wayback_snapshots,
    marketability: agentMarketabilitySummary(domain),
    marketWarnings: marketWarnings.join('; '),
    // Include the buy URL + auction end so a compact full-inventory pull is
    // SELF-SUFFICIENT: an agent can rank the whole board AND cite where to buy and when
    // it closes, with no follow-up query. Still far lighter than the full-field stream.
    auctionUrl: domain.auction_url,
    auctionEnd: domain.auction_end,
  };
}

// Serialize compact candidates to CSV — for a 262k-row bulk pull, CSV writes the
// column names ONCE (header) instead of repeating them in every JSON object,
// cutting the payload ~4x and making it far leaner for an agent to parse and
// hold in memory. This is what keeps the full-inventory pull from timing out.
const COMPACT_CSV_COLS = ['domain', 'tld', 'length', 'currentPrice', 'price', 'tldsTaken', 'extensionsLowerBound', 'extensionsStatus', 'ageYears', 'wayback', 'marketability', 'marketWarnings', 'auctionEnd', 'auctionUrl'];
function compactCandidatesToCsv(candidates) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [COMPACT_CSV_COLS.join(',')];
  for (const c of candidates) lines.push(COMPACT_CSV_COLS.map((k) => esc(c[k])).join(','));
  return lines.join('\n');
}

function agentCandidateFromDomain(domain, index) {
  const isCloseout = isGoDaddyCloseoutStream(domain);
  const isAvailableExpired = domain.registration_available === 1;
  const closeoutPrice = observedCloseoutPrice(domain);
  const marketWarnings = buildAgentMarketWarnings(domain);
  return {
    candidateIndex: index + 1,
    domain: domain.domain,
    stream: domain.stream,
    source: domain.source,
    inventoryStatus: isAvailableExpired
      ? 'confirmed available to register'
      : (isCloseout ? 'current GoDaddy BuyNow closeout snapshot' : 'current active listing'),
    tld: domain.tld,
    length: domain.length,
    // Closeout price is the observed BuyNow price in the current closeout snapshot.
    // Live auction bid/price snapshots stay omitted because stale demand fields
    // can mislead ranking; refresh those directly on finalists.
    ...(closeoutPrice != null ? { currentPrice: closeoutPrice, price: closeoutPrice } : {}),
    tldsTaken: domain.tlds_taken ?? domain.tldsTaken ?? null,
    ageYears: domain.age_years,
    waybackSnapshots: domain.wayback_snapshots,
    auctionEnd: domain.auction_end || null,
    auctionEndMeaning: isCloseout ? closeoutInventoryMetadata().dateFieldMeaning : null,
    expiryDate: domain.expiry_date || null,
    dropDate: domain.drop_date || null,
    researchSignals: buildAgentResearchSignals(domain),
    marketability: agentMarketabilitySummary(domain),
    marketWarnings,
    auctionUrl: domain.auction_url,
    sourceUrl: domain.auction_url,
    liveInventoryAt: domain.live_inventory_at || null,
    sourceFeed: domain.source_feed || null,
    metrics: domain.metrics || null,
  };
}

function latestScrapeForStream(stream) {
  if (!stream || stream === 'all') return null;
  try {
    return db.prepare(`
      SELECT ran_at, domains_found, domains_new, error
      FROM scrape_log
      WHERE stream = @stream
      ORDER BY ran_at DESC
      LIMIT 1
    `).get({ stream }) || null;
  } catch (_) {
    return null;
  }
}

function sqliteUtc(value) {
  if (!value) return null;
  return /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${String(value).replace(' ', 'T')}Z`;
}

function namecheapInventoryHealth() {
  return largeProviderSnapshotHealth('namecheap-auction');
}

function auctionInventoryCoverage(stream) {
  const separateInventory = [
    'registration-expiry',
    'pending-delete',
    'registry-drop',
    'available-to-register',
  ];
  if (stream === 'namecheap-auction') {
    return {
      board: 'complete-when-current',
      configured: true,
      includedInventory: ['active-auction-listings'],
      lifecycleDetail: 'The official feed does not identify whether an auction originated from an expired registration.',
      separateInventory,
      fallback: null,
    };
  }
  if (stream === 'dynadot-auction') {
    const configured = dynadotBoardConfigured();
    return {
      board: configured ? 'complete-when-current' : 'not-configured',
      configured,
      includedInventory: configured ? ['expired-auctions', 'user-auctions'] : [],
      lifecycleDetail: 'Expired auctions and user auctions are auction listings; they are not registration expiry, pending-delete, drop, or availability observations.',
      separateInventory,
      fallback: configured ? null : {
        kind: 'flagged-names-only',
        everyMinutes: 20,
        checked: savedListingWatch.checked,
        lastRunAt: savedListingWatch.lastRunAt,
        lastOkAt: savedListingWatch.lastOkAt,
        error: savedListingWatch.error,
      },
    };
  }
  if (stream === 'dropcatch-auction') {
    return {
      board: 'complete-when-current',
      configured: true,
      includedInventory: ['dropped-public-auctions', 'prerelease-auctions'],
      lifecycleDetail: 'Active DropCatch public auctions (just-caught) and PreRelease expiring auctions.',
      separateInventory,
      fallback: null,
    };
  }
  if (stream === 'pending-delete-drops') {
    return {
      board: 'complete-when-current',
      configured: true,
      includedInventory: ['pending-delete-next-5-6d'],
      lifecycleDetail: 'Upcoming Pending Delete drop queue across .com, .net, .org, .co.uk, .cc, .tv, and more from SnapNames deletinglist.zip.',
      separateInventory: ['active-auction-listings', 'available-to-register'],
      fallback: null,
    };
  }
  return null;
}

function agentDomainPickFilters(req, stream) {
  const conditions = [activeAuctionWhere()];
  const params = {};
  const expiredMatch = stream && String(stream).match(/^_expired(\d+)$/);
  let expiredCoverage = null;
  const includeUnavailableDropped = req.query.includeUnavailableDropped === '1' || req.query.includeUnavailable === '1';

  if (expiredMatch) {
    const days = parseBoundedPositiveInt(expiredMatch[1], 30, 1, 365);
    expiredCoverage = expiredCoverageWithPending({
      days,
      tlds: req.query.tld && req.query.tld !== 'all' ? req.query.tld : [],
    });
    conditions.push(expiredCoverage.complete ? recentExpiredWhere(expiredCoverage) : '0=1');
  } else if (stream && stream !== 'all') {
    conditions.push('stream = @stream');
    params.stream = stream;
  }
  if (!includeUnavailableDropped) {
    if (stream === 'just-dropped') {
      conditions.push(visibleJustDroppedCandidateWhere());
    } else if (!expiredMatch) {
      conditions.push(visibleDroppedCandidateWhere());
    }
  }

  const requestedDateWindow = parseAgentAuctionDateWindow(req.query.date || req.query.day || req.query.auctionDate);
  const isCloseout = isGoDaddyCloseoutStream(stream);
  const dateFilterIgnoredReason = requestedDateWindow && expiredMatch
    ? 'Expired streams are already scoped by confirmed-available recency; auction/date filters are ignored.'
    : requestedDateWindow && isCloseout
    ? 'GoDaddy closeouts are a current BuyNow snapshot feed; date filters based on auctionEnd are ignored because auctionEnd is only the original auction transition time.'
    : null;
  const dateWindow = dateFilterIgnoredReason ? null : requestedDateWindow;
  if (dateWindow) {
    conditions.push(`COALESCE(auction_end, expiry_date, drop_date) IS NOT NULL
      AND datetime(COALESCE(auction_end, expiry_date, drop_date)) >= datetime(@dateStart)
      AND datetime(COALESCE(auction_end, expiry_date, drop_date)) < datetime(@dateEnd)`);
    params.dateStart = dateWindow.start;
    params.dateEnd = dateWindow.end;
  }

  const tld = req.query.tld;
  if (tld && tld !== 'all') {
    const tlds = String(tld).split(',').map(t => t.trim()).filter(Boolean);
    if (tlds.length === 1) {
      conditions.push('tld = @tld');
      params.tld = tlds[0].startsWith('.') ? tlds[0] : `.${tlds[0]}`;
    } else if (tlds.length > 1) {
      const placeholders = tlds.map((_, i) => `@tld${i}`).join(',');
      conditions.push(`tld IN (${placeholders})`);
      tlds.forEach((entry, i) => {
        params[`tld${i}`] = entry.startsWith('.') ? entry : `.${entry}`;
      });
    }
  }

  if (req.query.q) {
    const q = String(req.query.q).toLowerCase().replace(/[^a-z0-9.-]/g, '');
    const mode = req.query.searchMode || 'contains';
    if (mode === 'starts') {
      conditions.push("LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @q");
      params.q = `${q}%`;
    } else if (mode === 'ends') {
      conditions.push("LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @q");
      params.q = `%${q}`;
    } else {
      conditions.push('LOWER(domain) LIKE @q');
      params.q = `%${q}%`;
    }
  }

  // Apply numeric filters only when finite — a malformed value (NaN) would otherwise
  // bind as a degenerate no-match condition and force a full scan. Mirrors the main route.
  { const v = parseFloat(req.query.maxPrice); if (Number.isFinite(v)) { conditions.push('auction_price IS NOT NULL AND auction_price <= @maxPrice'); params.maxPrice = v; } }
  { const v = parseFloat(req.query.minPrice); if (Number.isFinite(v)) { conditions.push('auction_price IS NOT NULL AND auction_price >= @minPrice'); params.minPrice = v; } }
  { const v = parseInt(req.query.minLength, 10); if (Number.isFinite(v)) { conditions.push('length >= @minLength'); params.minLength = v; } }
  { const v = parseInt(req.query.maxLength, 10); if (Number.isFinite(v)) { conditions.push('length <= @maxLength'); params.maxLength = v; } }
  if (req.query.noNumbers === '1') conditions.push('has_numbers = 0');
  if (req.query.noHyphens === '1') conditions.push('has_hyphens = 0');
  if (req.query.hasBids === '1') conditions.push('bid_count > 0');
  if (req.query.hasWayback === '1') conditions.push('wayback_snapshots > 0');
  if (req.query.saved === '1') conditions.push('saved = 1');
  if (req.query.seen === '0') conditions.push('seen = 0');
  if (req.query.skipped === '0') conditions.push('skipped = 0');

  if (req.query.domainSuffix) {
    const suffixes = String(req.query.domainSuffix).split(',')
      .map(s => s.trim().toLowerCase().replace(/[^a-z0-9-]/g, ''))
      .filter(Boolean);
    if (suffixes.length === 1) {
      params.sfx0 = `%${suffixes[0]}`;
      conditions.push("LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @sfx0");
    } else if (suffixes.length > 1) {
      const orParts = suffixes.map((s, i) => {
        params[`sfx${i}`] = `%${s}`;
        return `LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @sfx${i}`;
      });
      conditions.push(`(${orParts.join(' OR ')})`);
    }
  }

  if (req.query.takenIn) {
    const tlds = String(req.query.takenIn).split(',').map(t => t.trim()).filter(Boolean)
      .map(t => t.startsWith('.') ? t : `.${t}`);
    attachZoneIndex();
    tlds.forEach((t, i) => {
      const key = `takenIn${i}`;
      params[key] = t;
      // Correlated EXISTS (point lookups) instead of base_name IN (UNION materializing
      // ~171M rows for a dense TLD). Same fix as the main route's takenIn.
      conditions.push(takenInExists(key, t));
    });
  }

  return { conditions, params, dateWindow, requestedDateWindow, dateFilterIgnoredReason, expiredCoverage };
}

// baseNameFromRow, compareNullableValues, lowerBoundAuctionEnd now imported from
// ./godaddy-query (shared with the worker — single source of truth).

const GODADDY_CACHE_DOMAIN_UNSUPPORTED_PARAMS = [
  'saved',
  'seen',
  'skipped',
  // hasWayback / dnsAvailable are now handled IN the cache filter (godaddy-query.js):
  // GoDaddy inventory has no wayback/DNS data, so they correctly match nothing and the
  // request stays on the fast cache path instead of a ~32s guaranteed-empty DB scan.
];

const GODADDY_CACHE_DOMAIN_SORT_FIELDS = new Set([
  'auction_end',
  'expiring_at',
  'domain',
  'length',
  'auction_price',
  'age_years',
  'bid_count',
  'taken_in_status',
  'tlds_taken',
]);

function canUseGoDaddyCacheForDomainRequest(req, stream, sortBy) {
  if (process.env.DOMAINSCOUT_USE_PROVIDER_SNAPSHOT_UI === '0' || process.env.DOMAINSCOUT_USE_GODADDY_CACHE_UI === '0') return false;
  if (!isLargeProviderStream(stream)) return false;
  if (!GODADDY_CACHE_DOMAIN_SORT_FIELDS.has(sortBy)) return false;
  if (req.query.takenIn != null) {
    if (!GODADDY_WORKER_ENABLED) return false;
    if (!isPositiveSelectedTldRequest(req.query, normalizeTakenInTlds(req.query.takenIn))) return false;
  }
  return !GODADDY_CACHE_DOMAIN_UNSUPPORTED_PARAMS.some((key) => req.query[key] != null);
}

// Thin wrapper over the shared rowMatchesQuery (./godaddy-query) so existing call
// sites keep passing the Express req; cacheSortValue/sortGoDaddyCacheRows are imported.
function goDaddyCacheRowMatchesDomainRequest(row, req, opts = {}) {
  return rowMatchesQuery(row, req.query, opts);
}

function syntheticGoDaddyCacheId(stream, domain) {
  const input = `${stream}:${domain}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return -((hash >>> 0) % 2147480000) - 1;
}

function hydrateGoDaddyCacheRowsForUi(rows, stream, generatedAt, { hydrateDb = true } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows || [];

  let dbRows = [];
  if (hydrateDb) {
    const params = { stream };
    const placeholders = rows.map((row, i) => {
      const key = `domain${i}`;
      params[key] = row.domain;
      return `@${key}`;
    }).join(',');
    try {
      // Live GoDaddy browsing must stay responsive while long CZDS writers hold the
      // SQLite lock. Saved/seen metadata is useful, but it is not worth blocking an
      // inventory page; fall back to cache-only rows when the DB is busy.
      db.pragma('busy_timeout = 25');
      dbRows = db.prepare(`
        SELECT id, domain, saved, seen, skipped, notes, discovered_at, base_name,
               tlds_taken, tlds_checked_at, wayback_snapshots, wayback_first, wayback_last,
               dns_available, registration_available, first_available_at,
               availability_checked_at, quality_score, quality_reasons
        FROM domains
        WHERE stream = @stream
          AND domain IN (${placeholders})
      `).all(params);
    } catch (err) {
      if (!/busy|locked/i.test(String(err && err.message))) throw err;
      dbRows = [];
    } finally {
      try { db.pragma('busy_timeout = 15000'); } catch (_) {}
    }
  }
  const dbByDomain = new Map(dbRows.map(row => [row.domain, row]));

  return rows.map((row) => {
    const stored = dbByDomain.get(row.domain);
    return {
      domain: row.domain,
      tld: row.tld,
      stream: row.stream,
      source: row.source,
      auction_price: row.auction_price ?? null,
      auction_end: row.auction_end ?? null,
      auction_url: row.auction_url ?? null,
      age_years: row.age_years ?? null,
      bid_count: row.bid_count ?? 0,
      length: row.length,
      has_numbers: row.has_numbers ? 1 : 0,
      has_hyphens: row.has_hyphens ? 1 : 0,
      expiry_date: null,
      drop_date: null,
      id: stored?.id ?? syntheticGoDaddyCacheId(stream, row.domain),
      saved: stored?.saved ?? 0,
      seen: stored?.seen ?? 0,
      skipped: stored?.skipped ?? 0,
      notes: stored?.notes ?? null,
      discovered_at: stored?.discovered_at ?? null,
      base_name: stored?.base_name ?? domainBaseName(row.domain),
      tlds_taken: row.tlds_taken ?? stored?.tlds_taken ?? null,
      tlds_checked_at: row.tlds_checked_at ?? stored?.tlds_checked_at ?? null,
      tlds_verified: row.tlds_verified != null
        ? Boolean(row.tlds_verified)
        : Boolean(stored?.tlds_checked_at || row.tlds_taken != null),
      tlds_all_count: row.tlds_all_count ?? null,
      tlds_source: row.tlds_source ?? null,
      tlds_lower_bound: row.tlds_lower_bound ?? null,
      tlds_label: row.tlds_label ?? 'Not verified',
      tlds_coverage: row.tlds_coverage ?? null,
      wayback_snapshots: row.wayback_snapshots ?? stored?.wayback_snapshots ?? null,
      wayback_first: stored?.wayback_first ?? null,
      wayback_last: stored?.wayback_last ?? null,
      dns_available: stored?.dns_available ?? null,
      registration_available: stored?.registration_available ?? null,
      first_available_at: stored?.first_available_at ?? null,
      availability_checked_at: stored?.availability_checked_at ?? null,
      quality_score: stored?.quality_score ?? 0,
      quality_reasons: stored?.quality_reasons ?? null,
      taken_in_count: row.taken_in_count ?? null,
      taken_in_checked_count: row.taken_in_checked_count ?? null,
      taken_in_evidence: Array.isArray(row.taken_in_evidence) ? row.taken_in_evidence : null,
      live_inventory_at: generatedAt || null,
      cache_only: stored ? 0 : 1,
    };
  });
}

// Above this many trigram matches, a single contains-search term is served by an
// idx_discovered + `domain LIKE` early-terminating walk instead of `id IN (fts)` +
// TEMP-B-TREE sort (which materializes + sorts the whole match set). ~5000 is the measured
// crossover where the LIKE walk (≈1.5M/C ms) beats FTS (≈0.067·C ms). See the contains
// branch in the /api/domains filter builder.
const FTS_DENSE_CONTAINS_THRESHOLD = 5000;

// ── Off-main-thread read-only SQLite worker (on by default; disable with =0) ──
// better-sqlite3 is synchronous, so the heavy _expiring/_expired union sorts (non-fast
// path: reverse direction, alt columns, deep pages) freeze the event loop for ~6-10s,
// hanging EVERY other request behind them. This worker runs the IDENTICAL built SQL on a
// separate read-only connection so the loop stays free; byte-identical results (same SQL),
// so no correctness risk. Falls back to the synchronous query on any worker problem.
const DB_READ_WORKER_ENABLED = process.env.DOMAINSCOUT_DB_READ_WORKER !== '0';
// 'sale-watch-page' (2026-12-02): the reconstruction page (GET /api/sale-watch)
// has its own worker. Each lane is one worker that runs one read at a time, and
// a request's deadline counts from when it is queued: on the shared
// 'sale-watch' lane one cold reconstruction read (20+ s) timed out itself and
// every daily-page, ledger and evidence read queued behind it.
const SALE_WATCH_READ_LANES = Object.freeze(['sale-watch', 'sale-watch-page', 'sale-watch-freshness', 'sale-watch-heavy', 'sale-watch-maintenance', 'sale-watch-probable']);
function dbReadLaneForSql(sql, laneHint = null) {
  // Sale Watch lanes: 'sale-watch' serves interactive ledger pages only,
  // 'sale-watch-freshness' the freshness contract only, and 'sale-watch-heavy'
  // the full-history census, candidate tape and other bulk reads, so a ~18 s
  // census never queues an interactive page or the freshness contract.
  if (SALE_WATCH_READ_LANES.includes(laneHint)) return laneHint;
  if (laneHint === 'interactive') return 'interactive';
  // Its own worker: a list page's extension evidence never queues behind a long catalog sort.
  if (laneHint === 'page-evidence') return 'page-evidence';
  if (laneHint === 'domains-page') return 'domains-page';
  if (laneHint === 'analytics') return 'analytics';
  return /\bzi\s*\./i.test(String(sql || '')) ? 'warehouse' : 'catalog';
}

// Lane workers live in server/db-read-pool.js: each worker acknowledges the request it
// starts, a timeout retires the worker only for the statement it is actually running,
// and never-started queued reads are re-dispatched once to the replacement worker with
// their remaining deadline instead of failing with 'db-read-worker-retired'.
const { createDbReadPool } = require('./db-read-pool');
const _dbReadPool = createDbReadPool({
  laneFor: dbReadLaneForSql,
  busyLanes: ['analytics', 'sale-watch-maintenance'],
  busyLimit: 8,
  // Bounded queues per Sale Watch lane: interactive lanes stay short so a
  // burst answers busy quickly instead of piling up behind itself.
  laneLimits: { 'sale-watch': 8, 'sale-watch-page': 4, 'sale-watch-freshness': 4, 'sale-watch-heavy': 6, 'sale-watch-maintenance': 8 },
  createWorker: (lane) => {
    const workerData = {
      dbPath: lane === 'sale-watch-probable' ? SALE_WATCH_PROBABLE_DB_PATH : path.join(DATA_BASE_PATH, lane.startsWith('sale-watch') ? 'sale_watch.db' : 'domains.db'),
      attachZoneIndex: lane === 'warehouse' || lane === 'analytics',
    };
    // Lanes on sale_watch.db run in a child process: a statement past its
    // deadline is killed with the process, releasing its WAL read snapshot at
    // once (a retired thread keeps running the statement to the end and pins
    // the log; see server/db-read-process.js). Set
    // DOMAINSCOUT_DB_READ_PROCESS_LANES=0 to fall back to threads.
    if (lane.startsWith('sale-watch') && lane !== 'sale-watch-probable' && process.env.DOMAINSCOUT_DB_READ_PROCESS_LANES !== '0') {
      const w = require('./db-read-process').createProcessWorker(path.join(__dirname, 'db-read-worker.js'), { workerData });
      w.unref();
      return w;
    }
    const { Worker } = require('worker_threads');
    const w = new Worker(path.join(__dirname, 'db-read-worker.js'), { workerData });
    w.unref(); // never keep the process alive for this worker alone
    return w;
  },
});

function dbReadQuery(sql, params, timeoutMs = 20000, laneHint = null, operation = null) {
  return _dbReadPool.query(sql, params, timeoutMs, laneHint, operation);
}

// ── Off-main-thread large-provider query worker ──
// The ~211MB ui-index parse freezes the event loop ~1330ms per refresh on the main
// thread; the worker owns the parse and serves the page off-thread. It is on by default:
// a missing deployment flag must never make a verified current snapshot fall through
// to an older SQLite compatibility store. Operators can still explicitly disable it.
const GODADDY_WORKER_ENABLED = providerSnapshotQueryWorkerEnabled(process.env);
const GODADDY_STARTUP_PREWARM_ENABLED = isEnabled(process.env.DOMAINSCOUT_GODADDY_STARTUP_PREWARM);
const GODADDY_TRACE_ENABLED = process.env.DOMAINSCOUT_GODADDY_TRACE === '1';
const GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED = !/^(0|false|no|off)$/i.test(
  String(process.env.DOMAINSCOUT_GODADDY_MAIN_THREAD_ENRICHMENT || '')
);
const PROVIDER_NAMEVERSE_HYDRATION_ENABLED = !/^(0|false|no|off)$/i.test(
  String(process.env.DOMAINSCOUT_PROVIDER_NAMEVERSE_HYDRATION || '')
);
let _gdTraceCount = 0;
function traceGoDaddy(event, details = '') {
  if (!GODADDY_TRACE_ENABLED || _gdTraceCount >= 100) return;
  _gdTraceCount += 1;
  console.log(`[GoDaddyTrace] ${Date.now()} main ${event}${details ? ` ${details}` : ''}`);
}
if (GODADDY_WORKER_ENABLED) console.log('[godaddy] off-main query worker enabled');
let _gdWorker = null;
let _gdWorkerRecyclePromise = null;
let _gdWorkerSeq = 0;
const _gdWorkerPending = new Map();
let _gdWorkerActiveId = null;
let _gdWorkerActiveStream = null;
const _gdWorkerReadyByStream = new Map();
const _gdWorkerWarmingByStream = new Set();
const PROVIDER_WORKER_HARD_TIMEOUT_MS = Math.max(
  60_000,
  Math.min(10 * 60_000, Number(process.env.DOMAINSCOUT_PROVIDER_WORKER_HARD_TIMEOUT_MS) || 180_000),
);

function goDaddyQueryReadiness() {
  const streams = ['godaddy-auction', 'godaddy-closeout'];
  return {
    enabled: GODADDY_WORKER_ENABLED,
    ready: !GODADDY_WORKER_ENABLED || streams.every(stream => _gdWorkerReadyByStream.has(stream)),
    readyByStream: Object.fromEntries(streams.map(stream => [
      stream,
      !GODADDY_WORKER_ENABLED || _gdWorkerReadyByStream.has(stream),
    ])),
    warmingByStream: Object.fromEntries(streams.map(stream => [
      stream,
      _gdWorkerWarmingByStream.has(stream),
    ])),
  };
}

function getGoDaddyWorker() {
  if (_gdWorker) return _gdWorker;
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'large-provider-worker.js'));
  const failAll = (err) => {
    // A superseded worker may emit exit after its replacement is already serving.
    // Never let that old lifecycle event reject the replacement's requests.
    if (_gdWorker !== w) return;
    for (const [, p] of _gdWorkerPending) {
      clearTimeout(p.timer);
      clearTimeout(p.hardTimer);
      if (!p.settled) p.reject(err);
    }
    _gdWorkerPending.clear();
    _gdWorkerActiveId = null;
    _gdWorkerActiveStream = null;
    _gdWorkerReadyByStream.clear();
    _gdWorkerWarmingByStream.clear();
    _gdWorkerLoadedEvidenceKeys.clear();
    _gdWorker = null; // respawn on next use
  };
  w.on('message', (m) => {
    traceGoDaddy('worker-message', `id=${m && m.id} ok=${m && m.ok} missing=${m && m.missing}`);
    const p = _gdWorkerPending.get(m.id);
    if (!p) return;
    _gdWorkerPending.delete(m.id);
    clearTimeout(p.timer);
    clearTimeout(p.hardTimer);
    if (_gdWorkerActiveId === m.id) {
      _gdWorkerActiveId = null;
      _gdWorkerActiveStream = null;
    }
    _gdWorkerWarmingByStream.delete(p.stream);
    if (m.ok && !m.missing) {
      // The worker deliberately retains one parsed million-row snapshot at a time.
      // Loading a different stream releases the former cache, so readiness must
      // describe that one retained generation rather than accumulate stale flags.
      _gdWorkerReadyByStream.clear();
      _gdWorkerReadyByStream.set(p.stream, m.generatedAt || true);
    }
    if (!p.settled) {
      p.settled = true;
      p.resolve(m);
    }
  });
  w.on('error', (err) => failAll(err));
  w.on('exit', () => failAll(new Error('godaddy-worker-exit')));
  w.unref(); // never keep the process alive for the worker alone
  _gdWorker = w;
  return w;
}

function recycleGoDaddyQueryWorker(streams) {
  if (!GODADDY_WORKER_ENABLED) return;
  const worker = _gdWorker;
  _gdWorker = null;
  _gdWorkerActiveId = null;
  _gdWorkerActiveStream = null;
  _gdWorkerReadyByStream.clear();
  _gdWorkerWarmingByStream.clear();
  _gdWorkerLoadedEvidenceKeys.clear();
  for (const [, pending] of _gdWorkerPending) {
    clearTimeout(pending.timer);
    clearTimeout(pending.hardTimer);
    if (!pending.settled) pending.reject(new Error('godaddy-worker-refresh-recycle'));
  }
  _gdWorkerPending.clear();

  if (!worker) {
    prewarmGoDaddyQueryWorker(streams);
    return;
  }

  // The old worker retains the prior ~211MB parsed index. Parsing the replacement
  // in that same isolate temporarily retains both generations and can push a small
  // desktop into swap, freezing even health requests after refresh. Terminate it
  // first, then warm a clean worker so peak memory stays bounded to one generation.
  worker.removeAllListeners();
  const recycle = Promise.resolve(worker.terminate()).catch(() => null);
  _gdWorkerRecyclePromise = recycle;
  recycle.finally(() => {
    if (_gdWorkerRecyclePromise !== recycle) return;
    _gdWorkerRecyclePromise = null;
    prewarmGoDaddyQueryWorker(streams);
  });
}

async function largeProviderWorkerQuery(params, timeoutMs = 8000) {
  if (_gdWorkerRecyclePromise) await _gdWorkerRecyclePromise;
  // Worker messages are synchronous jobs. Never queue a second cold million-row
  // parse behind the first: its caller would time out while the abandoned job kept
  // consuming memory, and alternating streams could grow an invisible backlog.
  // The active job is allowed to finish after its caller's short HTTP deadline so
  // the parsed generation becomes warm; concurrent callers get an immediate,
  // retryable busy response instead of joining that queue.
  if (_gdWorkerActiveId != null) {
    const err = new Error('provider-worker-busy');
    err.stream = _gdWorkerActiveStream;
    throw err;
  }
  return new Promise((resolve, reject) => {
    let w;
    try { w = getGoDaddyWorker(); } catch (err) { return reject(err); }
    const id = ++_gdWorkerSeq;
    _gdWorkerActiveId = id;
    _gdWorkerActiveStream = params.stream;
    _gdWorkerWarmingByStream.add(params.stream);
    const timer = setTimeout(() => {
      const pending = _gdWorkerPending.get(id);
      if (!pending || pending.settled) return;
      // Do not delete the job: completion is the warm-up receipt. Keeping exactly
      // this one pending entry also lets the busy gate prevent a hidden queue.
      pending.settled = true;
      reject(new Error('godaddy-worker-timeout'));
    }, timeoutMs);
    const hardTimer = setTimeout(() => {
      if (!_gdWorkerPending.has(id)) return;
      // A genuinely wedged parse must not hold the lane forever. Termination invokes
      // failAll and the next request creates a clean worker.
      Promise.resolve(w.terminate()).catch(() => null);
    }, PROVIDER_WORKER_HARD_TIMEOUT_MS);
    hardTimer.unref?.();
    _gdWorkerPending.set(id, { resolve, reject, timer, hardTimer, stream: params.stream, settled: false });
    traceGoDaddy('worker-post', `id=${id} stream=${params.stream} keys=${Object.keys(params.query || {}).sort().join(',')}`);
    try {
      w.postMessage({ id, ...params });
    } catch (error) {
      clearTimeout(timer);
      clearTimeout(hardTimer);
      _gdWorkerPending.delete(id);
      _gdWorkerActiveId = null;
      _gdWorkerActiveStream = null;
      _gdWorkerWarmingByStream.delete(params.stream);
      reject(error);
    }
  });
}

// Compatibility name for the existing desktop query path. The worker itself is
// provider-neutral and also serves Namecheap and any future registered snapshot.
const goDaddyWorkerQuery = largeProviderWorkerQuery;

const MARKET_POSITIVE_EVIDENCE_TTL_MS = Math.max(
  15 * 60_000,
  Math.min(24 * 60 * 60_000, Number(process.env.MARKET_POSITIVE_EVIDENCE_TTL_MS) || 6 * 60 * 60_000)
);
const TAKEN_PROJECTION_CACHE_TTL_MS = Math.max(
  5_000,
  Math.min(15 * 60_000, Number(process.env.DOMAINSCOUT_TAKEN_PROJECTION_CACHE_TTL_MS) || 5 * 60_000)
);
const TAKEN_PROJECTION_CACHE_MAX = 32;
const _takenProjectionCache = new Map();
const _takenTldPositiveCache = new Map();
const _takenTldPositiveInFlight = new Map();
const _gdWorkerLoadedEvidenceKeys = new Set();
const GD_WORKER_EVIDENCE_CACHE_MAX = 16;
// Bounded per-name extension evidence for the selected-TLD market view (see
// buildSelectedTldBaseMetadata below). Kept small and cheap; never probes the whole
// inventory.
const SELECTED_TLD_METADATA_MAX = Math.max(100, Math.min(20000, Number(process.env.DOMAINSCOUT_SELECTED_TLD_METADATA_MAX) || 5000));
const SELECTED_TLD_RECEIPT_DEMAND_MAX = Math.max(0, Math.min(10000, Number(process.env.DOMAINSCOUT_SELECTED_TLD_RECEIPT_DEMAND_MAX) || 2000));
const _selectedTldDemandAt = new Map();

function selectedTldProjectionCacheKey(query, stream, meta, tlds, materializedPositiveIndexReady) {
  return [
    stream,
    meta?.snapshotSha256 || meta?.generatedAt || 'unversioned',
    marketSiblingSourceKey(query),
    [...tlds].sort().join(','),
    materializedPositiveIndexReady ? 'indexed' : 'unindexed',
  ].join('::');
}

function getTakenProjectionCache(key) {
  const entry = _takenProjectionCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt >= TAKEN_PROJECTION_CACHE_TTL_MS) {
    _takenProjectionCache.delete(key);
    return null;
  }
  return entry.value;
}

function setTakenProjectionCache(key, value) {
  if (_takenProjectionCache.size >= TAKEN_PROJECTION_CACHE_MAX) {
    const oldest = _takenProjectionCache.keys().next().value;
    if (oldest !== undefined) _takenProjectionCache.delete(oldest);
  }
  _takenProjectionCache.set(key, { cachedAt: Date.now(), value });
}

function completeMarketSiblingCoverage(query, stream, meta, cutoffMs) {
  const sourceTlds = marketSiblingSourceKey(query);
  const targetTlds = marketSiblingTargetKey(query);
  const exactMatch = findCompleteMarketSiblingState(stream, sourceTlds, targetTlds, meta, cutoffMs);
  if (exactMatch) {
    return { complete: true, sourceTlds, targetTlds, state: exactMatch };
  }
  // A multi-TLD query (e.g. takenIn=.ai,.io on .com, .net, .org, etc.) is
  // snapshot-complete whenever every requested target TLD has a complete scan
  // covering this source TLD (or '*' for all source TLDs) on the exact snapshot.
  const targets = normalizeTakenInTlds(query?.takenIn);
  if (targets.length > 1) {
    const perTarget = targets.map(tld => findCompleteMarketSiblingState(stream, sourceTlds, tld, meta, cutoffMs));
    if (perTarget.every(Boolean)) {
      const aggregateState = {
        stream,
        source_tlds: sourceTlds,
        target_tlds: targetTlds,
        snapshot_sha256: meta?.snapshotSha256 || null,
        candidate_count: Math.min(...perTarget.map(s => Number(s.candidate_count) || 0)),
        pair_count: perTarget.reduce((sum, s) => sum + (Number(s.pair_count) || 0), 0),
        checked_count: perTarget.reduce((sum, s) => sum + (Number(s.checked_count) || 0), 0),
        taken_count: perTarget.reduce((sum, s) => sum + (Number(s.taken_count) || 0), 0),
        unknown_count: 0,
        status: 'complete',
        completed_at: perTarget.map(s => s.completed_at).filter(Boolean).sort()[0] || null,
      };
      return { complete: true, sourceTlds, targetTlds, state: aggregateState };
    }
  }
  const fallbackState = marketSiblingScanState(stream, sourceTlds, targetTlds)
    || (sourceTlds !== '*' ? marketSiblingScanState(stream, '*', targetTlds) : null);
  return { complete: false, sourceTlds, targetTlds, state: fallbackState };
}

// Bounded per-name extension evidence for the selected-TLD market view. Reads exact
// whole-root receipts and cheap lower-bound projections for at most
// SELECTED_TLD_METADATA_MAX bases drawn from the current page's known-positive rows,
// then demands materialization (via the same priority queue /api/tlds-check uses) for
// whatever remains unverified. Must stay bounded: never probes the whole inventory.
async function buildSelectedTldBaseMetadata(bases, universe, tlds) {
  const baseMetadata = {};
  if (!Array.isArray(bases) || bases.length === 0) return baseMetadata;
  if (bases.length > SELECTED_TLD_METADATA_MAX) return baseMetadata;
  try {
    for (let i = 0; i < bases.length; i += 900) {
      const batch = bases.slice(i, i + 900);
      const params = { universeId: universe.id, universeVersion: universe.version, totalCount: universe.count };
      const placeholders = batch.map((base, index) => {
        params[`b${index}`] = base;
        return `@b${index}`;
      }).join(',');
      const receiptRows = await dbReadQuery(`
        SELECT *
        FROM tld_check_cache
        WHERE universe_id = @universeId
          AND universe_version = @universeVersion
          AND checked_count = total_count
          AND total_count = @totalCount
          AND coverage_status = 'complete'
          AND failures_json = '[]'
          AND base_name IN (${placeholders})
      `, params, 15_000, 'interactive');
      const remaining = new Set(batch);
      for (const row of receiptRows) {
        const projection = projectCoverageReceipt(row, universe);
        if (!projection.verified) continue;
        baseMetadata[row.base_name] = {
          tldsTaken: projection.extensions,
          tldsVerified: true,
          tldsCheckedAt: projection.receipt?.completedAt || null,
          tldsAllCount: projection.receipt?.totalCount || universe.count,
          tldsSource: `nameverse:${projection.receipt?.universeVersion || 'legacy'}`,
          tldsLowerBound: null,
        };
        remaining.delete(row.base_name);
      }
      if (remaining.size) {
        const lowerParams = {};
        const lowerPlaceholders = [...remaining].map((base, index) => {
          lowerParams[`b${index}`] = base;
          return `@b${index}`;
        }).join(',');
        const [countRows, positiveRows] = await Promise.all([
          dbReadQuery(`SELECT base_name, tld_count FROM base_tld_counts WHERE base_name IN (${lowerPlaceholders})`, lowerParams, 15_000, 'interactive'),
          dbReadQuery(`SELECT base_name, COUNT(*) AS positives FROM cctld_taken_idx WHERE base_name IN (${lowerPlaceholders}) GROUP BY base_name`, lowerParams, 15_000, 'interactive'),
        ]);
        const countByBase = new Map(countRows.map(row => [row.base_name, Number(row.tld_count) || 0]));
        const positivesByBase = new Map(positiveRows.map(row => [row.base_name, Number(row.positives) || 0]));
        for (const base of remaining) {
          baseMetadata[base] = {
            tldsTaken: null,
            tldsVerified: false,
            tldsLowerBound: Math.max(countByBase.get(base) || 0, positivesByBase.get(base) || 0),
            tldsCheckedAt: null,
            tldsAllCount: universe.count,
            tldsSource: 'bounded-selected-tld-projection',
          };
        }
      }
    }
  } catch (err) {
    console.warn('[SelectedTLD] metadata unavailable:', err.message);
    return {};
  }
  const unverified = Object.keys(baseMetadata).filter(base => !baseMetadata[base].tldsVerified);
  if (unverified.length) {
    try {
      const demandList = unverified.slice(0, SELECTED_TLD_RECEIPT_DEMAND_MAX);
      const throttleKey = tlds.join(',');
      const lastDemand = _selectedTldDemandAt.get(throttleKey) || 0;
      if (demandList.length && Date.now() - lastDemand >= 10 * 60_000) {
        db.transaction(list => {
          list.forEach((base, index) => enqueueNameverseRefresh(db, base, -750000 + index));
        })(demandList);
        _selectedTldDemandAt.set(throttleKey, Date.now());
      }
    } catch (err) {
      console.warn('[SelectedTLD] receipt demand unavailable:', err.message);
    }
  }
  return baseMetadata;
}

// This read walks every registered name in the selected extensions (about a
// million rows for .ai). Warm it takes a second; right after a restart, or
// while other lanes are reading the same disk, it has taken over 15 s, and at
// 15 s every such request failed as "could not be indexed".
const TAKEN_PROJECTION_READ_MS = Math.max(15_000, Number(process.env.DOMAINSCOUT_TAKEN_PROJECTION_READ_MS) || 75_000);
async function loadSharedTakenPositiveSets(tlds, materializedPositiveIndexReady, cutoff) {
  const sharedKey = `${[...tlds].sort().join(',')}::${materializedPositiveIndexReady ? 'indexed' : 'unindexed'}`;
  const cached = _takenTldPositiveCache.get(sharedKey);
  if (cached && Date.now() - cached.cachedAt < TAKEN_PROJECTION_CACHE_TTL_MS) return cached.value;
  const inFlight = _takenTldPositiveInFlight.get(sharedKey);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const cutoffSpace = cutoff.replace('T', ' ').slice(0, 19);
    const params = { takenProjectionCutoff: cutoff, takenProjectionCutoffSpace: cutoffSpace };
    const placeholders = tlds.map((tld, index) => {
      params[`takenProjection${index}`] = tld;
      return `@takenProjection${index}`;
    }).join(',');

    // Two index-only scans in parallel avoid a 100k+ row SQLite UNION ALL + GROUP BY + ORDER BY
    // temp B-tree; sibling_tld_status uses the partial covering index over status='taken'.
    const [indexedRows, stateRows, siblingRows] = await Promise.all([
      materializedPositiveIndexReady
        ? dbReadQuery(`
            SELECT positive_idx.tld, positive_idx.base_name
            FROM cctld_taken_idx positive_idx
            WHERE positive_idx.tld IN (${placeholders})
          `, params, TAKEN_PROJECTION_READ_MS, 'interactive')
        : Promise.resolve([]),
      materializedPositiveIndexReady
        ? dbReadQuery(`SELECT refreshed_at, rebuilt_at FROM cctld_index_state WHERE singleton = 1`, {}, 5_000, 'interactive').catch(() => [])
        : Promise.resolve([]),
      dbReadQuery(`
        SELECT status.tld, status.base_name, status.checked_at
        FROM sibling_tld_status status
        WHERE status.tld IN (${placeholders})
          AND status.status = 'taken'
          AND status.checked_at >= @takenProjectionCutoffSpace
          AND datetime(status.checked_at) >= datetime(@takenProjectionCutoff)
      `, params, TAKEN_PROJECTION_READ_MS, 'interactive'),
    ]);

    const setsByTld = Object.fromEntries(tlds.map(tld => [tld, new Set()]));
    for (const row of indexedRows) {
      if (setsByTld[row.tld]) setsByTld[row.tld].add(row.base_name);
    }
    let latestCheckedAt = String(stateRows?.[0]?.refreshed_at || stateRows?.[0]?.rebuilt_at || '');
    for (const row of siblingRows) {
      if (setsByTld[row.tld]) setsByTld[row.tld].add(row.base_name);
      const checkedAt = String(row.checked_at || '');
      if (checkedAt > latestCheckedAt) latestCheckedAt = checkedAt;
    }
    const baseNamesByTld = {};
    let knownPositiveCount = 0;
    for (const tld of tlds) {
      const list = [...setsByTld[tld]];
      baseNamesByTld[tld] = list;
      knownPositiveCount += list.length;
    }
    const value = { baseNamesByTld, latestCheckedAt, knownPositiveCount };
    if (_takenTldPositiveCache.size >= TAKEN_PROJECTION_CACHE_MAX) {
      const oldest = _takenTldPositiveCache.keys().next().value;
      if (oldest !== undefined) _takenTldPositiveCache.delete(oldest);
    }
    _takenTldPositiveCache.set(sharedKey, { cachedAt: Date.now(), value });
    return value;
  })().finally(() => {
    _takenTldPositiveInFlight.delete(sharedKey);
  });

  _takenTldPositiveInFlight.set(sharedKey, promise);
  return promise;
}

async function loadTakenInEvidenceProjection(query, { stream, meta } = {}) {
  if (!query?.takenIn) return null;
  const tlds = normalizeTakenInTlds(query.takenIn);
  const policy = selectedTldProjectionPolicy(query, tlds);
  if (!policy.admissible) return null;
  // The inverted projection already contains every durable positive from complete or
  // partial Nameverse receipts plus focused sibling checks. Reading only the short-TTL
  // sibling table made a current `.ai · taken` market view falsely empty even while
  // thousands of concrete positives were materialized in cctld_taken_idx.
  const materializedPositiveIndexReady = cctldTakenIdxReady(tlds);
  if (!materializedPositiveIndexReady) startCctldIndexWorker('provider-selected-tld-view');
  const projectionCacheKey = selectedTldProjectionCacheKey(
    query, stream, meta, tlds, materializedPositiveIndexReady
  );
  const cachedProjection = getTakenProjectionCache(projectionCacheKey);
  if (cachedProjection) return cachedProjection;
  const cutoffMs = Date.now() - MARKET_POSITIVE_EVIDENCE_TTL_MS;
  const cutoff = new Date(cutoffMs).toISOString();
  const coverage = completeMarketSiblingCoverage(query, stream, meta, cutoffMs);
  const { baseNamesByTld, latestCheckedAt, knownPositiveCount } = await loadSharedTakenPositiveSets(
    tlds, materializedPositiveIndexReady, cutoff
  );
  const universe = getSupportedTldUniverse();
  let baseMetadata = {};
  if (knownPositiveCount > 0 && knownPositiveCount <= SELECTED_TLD_METADATA_MAX) {
    const uniqueBases = new Set();
    for (const tld of tlds) {
      for (const base of baseNamesByTld[tld]) if (base) uniqueBases.add(base);
    }
    baseMetadata = await buildSelectedTldBaseMetadata([...uniqueBases], universe, tlds);
  }
  const evidenceRevision = `${knownPositiveCount}:${latestCheckedAt || Math.floor(cutoffMs / 300_000)}`;
  const projection = {
    tlds,
    baseNamesByTld,
    baseMetadata: baseMetadata,
    metadataBases: Object.keys(baseMetadata).length,
    coverageComplete: coverage.complete,
    coverage,
    evidenceMode: policy.evidenceMode,
    evidenceCheckedAfter: cutoff,
    evidenceRevision,
    evidenceCacheKey: `${[...tlds].sort().join(',')}::${evidenceRevision}`,
    knownPositiveCount,
  };
  setTakenProjectionCache(projectionCacheKey, projection);
  return projection;
}

// Serve a GoDaddy cache /api/domains response via the worker, enriching the page on
// the main thread (which holds the SQLite connection). Guaranteed fallback to the
// synchronous builder on any worker failure — the caller only diverts here when the
// synchronous path would also produce a cache response (canUse + cache file present).
async function serveGoDaddyViaWorker(req, res, opts) {
  const { stream } = opts;
  try {
    traceGoDaddy('serve-start', `url=${req.url}`);
    const meta = readLargeProviderSnapshotMeta(stream);
    const isGoDaddy = isGoDaddyInventoryStream(stream);
    traceGoDaddy('serve-meta', `stream=${stream} generatedAt=${(meta && meta.generatedAt) || 'none'}`);
    const generatedAt = (meta && meta.generatedAt) || '';
    // Positive selected-TLD evidence is monotonic: every explicit positive is safe to
    // show even when the whole inventory has not been checked. Do not launch or await a
    // snapshot-wide registration sweep from an interactive facet. The response labels
    // the result as a lower bound unless a fresh complete receipt already exists.
    const takenInEvidence = await loadTakenInEvidenceProjection(req.query, { stream, meta });
    const liveSnapshot = stream === 'godaddy-auction' && GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED
      ? getLiveListingOverrideSnapshot()
      : { overrides: null, nowMs: Date.now(), maxAgeMs: LIVE_OVERLAY_MAX_AGE_MS, revision: 'none' };
    const gdCacheKey = `${req.url}::${generatedAt}::live:${liveSnapshot.revision}::sibling:${takenInEvidence?.evidenceRevision || 'none'}`;
    const cached = getGoDaddyResponseCache(gdCacheKey);
    if (cached) {
      traceGoDaddy('serve-cache-hit', `domains=${Array.isArray(cached.domains) ? cached.domains.length : -1}`);
      return res.json(cached);
    }
    traceGoDaddy('serve-before-worker', `stream=${stream} sort=${opts.sortBy}:${opts.sortDir} page=${opts.pageNum} limit=${opts.limitNum}`);
    const buildWorkerEvidencePayload = (forceFull = false) => {
      if (!takenInEvidence) return null;
      const cacheKey = takenInEvidence.evidenceCacheKey;
      if (!forceFull && cacheKey && _gdWorkerLoadedEvidenceKeys.has(cacheKey)) {
        return {
          tlds: takenInEvidence.tlds,
          evidenceCacheKey: cacheKey,
          useCachedSets: true,
          baseMetadata: takenInEvidence.baseMetadata,
          coverageComplete: takenInEvidence.coverageComplete,
        };
      }
      return takenInEvidence;
    };
    const dispatchWorker = (forceFull = false) => goDaddyWorkerQuery({
      stream,
      query: req.query,
      sortBy: opts.sortBy,
      sortDir: opts.sortDir,
      pageNum: opts.pageNum,
      limitNum: opts.limitNum,
      dateWindow: opts.dateWindow,
      dateFilterIgnoredReason: opts.dateFilterIgnoredReason,
      overrides: liveSnapshot.overrides,
      // Evidence projection can take seconds on a cold DB cache. Bind the live
      // auction cutoff at worker dispatch, not before that preparation, so rows
      // cannot cross their end time while the request is being assembled.
      nowMs: Math.max(liveSnapshot.nowMs, Date.now()),
      maxAgeMs: liveSnapshot.maxAgeMs,
      takenInEvidence: buildWorkerEvidencePayload(forceFull),
    });
    let result = await dispatchWorker(false);
    if (result && !result.ok && result.error === 'evidence-cache-miss' && takenInEvidence?.evidenceCacheKey) {
      _gdWorkerLoadedEvidenceKeys.delete(takenInEvidence.evidenceCacheKey);
      result = await dispatchWorker(true);
    }
    if (result && result.ok && takenInEvidence?.evidenceCacheKey) {
      _gdWorkerLoadedEvidenceKeys.delete(takenInEvidence.evidenceCacheKey);
      _gdWorkerLoadedEvidenceKeys.add(takenInEvidence.evidenceCacheKey);
      if (_gdWorkerLoadedEvidenceKeys.size > GD_WORKER_EVIDENCE_CACHE_MAX) {
        const oldestKey = _gdWorkerLoadedEvidenceKeys.values().next().value;
        if (oldestKey !== undefined) _gdWorkerLoadedEvidenceKeys.delete(oldestKey);
      }
    }
    traceGoDaddy('serve-after-worker', `ok=${result && result.ok} total=${result && result.total} rows=${result && Array.isArray(result.pageRows) ? result.pageRows.length : -1}`);
    if (!result || result.missing) {
      const error = new Error('provider snapshot index is missing');
      error.code = 'PROVIDER_INDEX_MISSING';
      throw error;
    }
    if (!result.ok) {
      const error = new Error(String(result.error || 'provider snapshot index failed'));
      error.code = 'PROVIDER_INDEX_FAILED';
      throw error;
    }

    let domains = hydrateGoDaddyCacheRowsForUi(result.pageRows, stream, result.generatedAt, {
      hydrateDb: isGoDaddy && GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED && !opts.dateWindow && opts.limitNum <= 250,
    });
    traceGoDaddy('serve-after-hydrate', `domains=${domains.length}`);
    // Extension evidence is read in a read lane first; the hydration step below then
    // only overlays live fields and re-sorts, in the same order as before.
    if (PROVIDER_NAMEVERSE_HYDRATION_ENABLED) domains = await enrichPageTldCountsOffMain(domains);
    domains = hydrateProviderSnapshotPage(domains, {
      extensionHydration: false,
      liveOverlay: isGoDaddy && GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED,
      overlayLiveFields: overlayLiveListings,
      reapplySortBy: opts.sortBy === 'tlds_taken' ? 'tlds_taken' : null,
      sortDir: opts.sortDir,
    });
    const exactEvidence = Array.isArray(result.takenInTlds);
    if (exactEvidence) {
      const mode = String(req.query.takenInMode || 'taken').toLowerCase();
      const match = normalizeTakenInMatch(req.query.takenInMatch);
      const valid = domains.every(row => rowMatchesExplicitSiblingEvidence(row, {
        tlds: result.takenInTlds,
        mode,
        match,
      }));
      if (!valid) throw new Error('provider-sibling-evidence-mismatch');
    }
    const response = {
      total: result.total,
      page: opts.pageNum,
      limit: opts.limitNum,
      sortApplied: opts.sortApplied || null,
      domains,
      siblingCoverage: Array.isArray(result.takenInTlds) ? {
        complete: takenInEvidence?.coverageComplete === true,
        status: takenInEvidence?.coverageComplete === true
          ? 'snapshot-complete-registration-check'
          : 'partial-known-positives',
        mode: takenInEvidence?.coverageComplete === true ? 'complete' : 'partial',
        lowerBound: takenInEvidence?.coverageComplete !== true,
        snapshotSha256: meta?.snapshotSha256 || null,
        candidateCount: Number(takenInEvidence?.coverage?.state?.candidate_count || 0),
        checkedCount: Number(takenInEvidence?.coverage?.state?.checked_count || 0),
        pairCount: Number(takenInEvidence?.coverage?.state?.pair_count || 0),
        unknownCount: Number(takenInEvidence?.coverage?.state?.unknown_count || 0),
        knownPositiveCount: Number(takenInEvidence?.knownPositiveCount || 0),
        evidenceCheckedAfter: takenInEvidence?.evidenceCheckedAfter || null,
        sourceTlds: String(takenInEvidence?.coverage?.sourceTlds || '').split(',').filter(Boolean),
        targetTlds: result.takenInTlds.map(tld => String(tld).replace(/^\./, '')),
        coveredTlds: result.takenInTlds.map(tld => String(tld).replace(/^\./, '')),
        missingTlds: [],
        staleTlds: [],
      } : null,
      inventoryHealth: largeProviderSnapshotHealth(stream),
      providerInventory: meta,
      godaddyInventory: isGoDaddy ? {
        ...goDaddyInventoryMeta(),
        source: 'live-cache-index',
        dateFilterIgnoredReason: opts.dateFilterIgnoredReason,
      } : null,
    };
    setGoDaddyResponseCache(gdCacheKey, response);
    traceGoDaddy('serve-before-json', `total=${response.total} domains=${response.domains.length}`);
    return res.json(response);
  } catch (err) {
    // Never duplicate a large worker parse on the web thread. Lifecycle transitions
    // are temporary; a worker-returned parse/validation error is not. Preserve that
    // distinction so clients cannot turn a deterministic failure into an endless
    // two-second "warming" loop.
    const detail = String((err && err.message) || err);
    // A database read that ran out of time is the disk being busy, not a broken
    // snapshot: the same request succeeds once the read is warm, so it is said
    // to be retryable instead of a failure nobody should retry.
    const lifecycleFailure = new Set([
      'godaddy-worker-timeout',
      'provider-worker-busy',
      'godaddy-worker-exit',
      'godaddy-worker-refresh-recycle',
      'db-read-worker-timeout',
      'db-read-worker-retired',
    ]).has(detail);
    console.error(`[provider-worker] snapshot ${lifecycleFailure ? 'temporarily unavailable' : 'index failed'}:`, detail);
    const common = {
      inventoryHealth: largeProviderSnapshotHealth(stream),
      providerInventory: readLargeProviderSnapshotMeta(stream),
      godaddyInventory: isGoDaddyInventoryStream(stream) ? goDaddyInventoryMeta() : null,
    };
    if (lifecycleFailure) {
      return res.status(503).json({
        error: 'inventory-index-warming',
        message: 'Verified inventory is warming in the background. Retry shortly.',
        retryAfterMs: 2000,
        retryable: true,
        ...common,
      });
    }
    return res.status(500).json({
      error: 'inventory-index-failed',
      message: 'The verified inventory snapshot could not be indexed.',
      retryable: false,
      ...common,
    });
  }
}

async function buildGoDaddyCacheDomainsResponse(req, {
  stream,
  sortBy,
  sortDir,
  pageNum,
  limitNum,
  dateWindow,
  dateFilterIgnoredReason,
}) {
  if (!canUseGoDaddyCacheForDomainRequest(req, stream, sortBy)) return null;
  const index = readGoDaddyInventoryIndex(stream);
  if (!index) return null;

  const liveSnapshot = stream === 'godaddy-auction'
    ? getLiveListingOverrideSnapshot()
    : { overrides: null, nowMs: Date.now(), maxAgeMs: LIVE_OVERLAY_MAX_AGE_MS, revision: 'none' };
  const gdCacheKey = `${req.url}::${index.generatedAt || ''}::live:${liveSnapshot.revision}`;
  const gdHit = getGoDaddyResponseCache(gdCacheKey);
  if (gdHit) return gdHit;

  const { total, pageRows } = buildPageFromIndex(index, req.query, {
    sortBy,
    sortDir,
    pageNum,
    limitNum,
    dateWindow,
    dateFilterIgnoredReason,
    overrides: liveSnapshot.overrides,
    nowMs: liveSnapshot.nowMs,
    maxAgeMs: liveSnapshot.maxAgeMs,
  });

  // The GoDaddy cache path returns before the main route's enrichPageTldCounts, and
  // DB hydration is skipped above 250 rows — so at the default 1000-row page the
  // "extensions taken" (tlds_taken) column was blank on godaddy-auction. Enrich from
  // the zone index here (reads zone_index.db + tld_check_cache only — no domains.db
  // write-lock), so extension counts are populated at any page size.
  const domains = overlayLiveListings(await enrichPageTldCountsOffMain(
    hydrateGoDaddyCacheRowsForUi(pageRows, stream, index.generatedAt, {
      hydrateDb: !dateWindow && limitNum <= 250,
    })
  ));
  const response = {
    total,
    page: pageNum,
    limit: limitNum,
    domains,
    godaddyInventory: {
      ...goDaddyInventoryMeta(),
      source: 'live-cache-index',
      dateFilterIgnoredReason,
    },
  };
  setGoDaddyResponseCache(gdCacheKey, response);
  return response;
}

// Resolve the FULL filtered + sorted GoDaddy inventory-cache rows (no slicing /
// no cap). Both the paged JSON response and the bulk NDJSON stream build on this
// so they apply identical filters and ordering — the stream just iterates the
// whole array instead of taking a window.
function filterSortGoDaddyCacheRows(req, context) {
  const { stream, dateWindow, dateFilterIgnoredReason, sortField, sortDir, allowedSortFields } = context;

  if (!isGoDaddyInventoryStream(stream)) return null;
  if (req.query.takenIn || req.query.saved || req.query.seen || req.query.skipped) return null;

  const cache = readGoDaddyInventoryCache(stream);
  if (!cache || !Array.isArray(cache.domains)) return null;

  let rows = cache.domains;

  if (dateWindow && !dateFilterIgnoredReason) {
    const start = new Date(dateWindow.start).getTime();
    const end = new Date(dateWindow.end).getTime();
    rows = rows.filter((row) => {
      const time = new Date(row.auction_end || row.expiry_date || row.drop_date || '').getTime();
      return Number.isFinite(time) && time >= start && time < end;
    });
  } else if (!dateFilterIgnoredReason && ACTIVE_AUCTION_STREAMS.includes(stream)) {
    // No explicit date window → default to the LIVE board: exclude auctions that have
    // already ended (auction_end <= now). A candidates feed should surface biddable
    // auctions, not closed ones — without this the unscoped board led with yesterday's
    // ended lots. Mirrors activeAuctionWhere() in SQL (NULL auction_end = treated live).
    // Only for active-auction streams; closeouts use auction_end as the original
    // transition time, not a liveness signal, so they are left untouched.
    const nowMs = Date.now();
    rows = rows.filter((row) => {
      if (row.auction_end == null) return true;
      const t = new Date(row.auction_end).getTime();
      return !Number.isFinite(t) || t > nowMs;
    });
  }

  const tld = req.query.tld;
  if (tld && tld !== 'all') {
    const wanted = new Set(String(tld).split(',').map(t => t.trim()).filter(Boolean).map(t => t.startsWith('.') ? t : `.${t}`));
    rows = rows.filter(row => wanted.has(row.tld));
  }

  if (req.query.q) {
    const q = String(req.query.q).toLowerCase().replace(/[^a-z0-9.-]/g, '');
    const mode = req.query.searchMode || 'contains';
    rows = rows.filter((row) => {
      const base = baseNameFromRow(row);
      if (mode === 'starts') return base.startsWith(q);
      if (mode === 'ends') return base.endsWith(q);
      return String(row.domain || '').toLowerCase().includes(q);
    });
  }

  if (req.query.domainSuffix) {
    const suffixes = String(req.query.domainSuffix).split(',')
      .map(s => s.trim().toLowerCase().replace(/[^a-z0-9-]/g, ''))
      .filter(Boolean);
    if (suffixes.length) rows = rows.filter(row => suffixes.some(s => baseNameFromRow(row).endsWith(s)));
  }

  // Parse once and apply only when finite — a malformed value (NaN) makes every numeric
  // comparison false and silently empties the result set instead of being ignored.
  { const v = parseFloat(req.query.maxPrice); if (Number.isFinite(v)) rows = rows.filter(row => row.auction_price != null && Number(row.auction_price) <= v); }
  { const v = parseFloat(req.query.minPrice); if (Number.isFinite(v)) rows = rows.filter(row => row.auction_price != null && Number(row.auction_price) >= v); }
  { const v = parseInt(req.query.minLength, 10); if (Number.isFinite(v)) rows = rows.filter(row => Number(row.length) >= v); }
  { const v = parseInt(req.query.maxLength, 10); if (Number.isFinite(v)) rows = rows.filter(row => Number(row.length) <= v); }
  if (req.query.noNumbers === '1') rows = rows.filter(row => !row.has_numbers);
  if (req.query.noHyphens === '1') rows = rows.filter(row => !row.has_hyphens);
  if (req.query.hasBids === '1') rows = rows.filter(row => Number(row.bid_count || 0) > 0);
  if (req.query.hasWayback === '1') rows = rows.filter(row => Number(row.wayback_snapshots || 0) > 0);

  const dir = String(sortDir).toUpperCase() === 'ASC' ? 1 : -1;
  if (allowedSortFields.has(sortField)) {
    rows = [...rows].sort((a, b) => (
      compareNullableValues(a[sortField], b[sortField], dir, sortField === 'domain')
      || compareNullableValues(a.auction_end || a.expiry_date || a.drop_date, b.auction_end || b.expiry_date || b.drop_date, 1)
      || String(a.domain).localeCompare(String(b.domain))
    ));
  } else {
    rows = [...rows].sort((a, b) => (
      compareNullableValues(a.auction_end || a.expiry_date || a.drop_date, b.auction_end || b.expiry_date || b.drop_date, 1)
      || String(a.domain).localeCompare(String(b.domain))
    ));
  }

  return { cache, rows };
}

async function buildGoDaddyCacheCandidatesResponse(req, context) {
  const {
    stream,
    limitNum,
    candidateLimit,
    compactMode,
    dateWindow,
    requestedDateWindow,
    dateFilterIgnoredReason,
    isCloseout,
    rawSortField,
    sortField,
    sortDir,
    allowedSortFields,
    outputLimit,
  } = context;

  if (!isGoDaddyInventoryStream(stream)) return null;
  if (req.query.takenIn || req.query.saved || req.query.seen || req.query.skipped) return null;
  const index = readGoDaddyInventoryIndex(stream);
  if (!index) return null;
  // Paged agent reads share the compact provider index used by the UI and inflate
  // only their requested candidates. Explicit bulk streams keep the separate
  // full-materialization path below because their contract returns every row.
  const effectiveSort = allowedSortFields.has(sortField) ? sortField : 'auction_end';
  const effectiveDir = allowedSortFields.has(sortField) ? sortDir : 'ASC';
  const page = buildPageFromIndex(index, req.query, {
    sortBy: effectiveSort,
    sortDir: effectiveDir,
    pageNum: 1,
    limitNum: candidateLimit,
    dateWindow,
    dateFilterIgnoredReason,
    nowMs: Date.now(),
  });
  const reviewedRows = page.pageRows;
  const outputRows = reviewedRows.slice(0, outputLimit);
  await enrichPageTldCountsOffMain(outputRows);
  const candidates = outputRows.map(compactMode ? compactCandidateFromDomain : agentCandidateFromDomain);

  return {
    ...fullInventoryCapFields(context, candidates.length, page.total),
    source: dateWindow
      ? `DomainScout ${agentStreamLabel(stream)} bulk inventory cache for ${dateWindow.label}`
      : `DomainScout current ${agentStreamLabel(stream)} bulk inventory cache`,
    stream,
    category: agentStreamLabel(stream),
    generatedAt: new Date().toISOString(),
    inventory: {
      ...(isCloseout ? closeoutInventoryMetadata() : { status: 'current active listing dataset' }),
      sourceFeed: stream === 'godaddy-auction' ? 'GoDaddy bulk biddable/expiring auction inventory' : 'closeout_listings.json.zip',
      latestCacheAt: index.generatedAt,
      domainsInCache: index.count,
      note: 'Served from raw GoDaddy bulk inventory cache so agents can work while the SQLite import/enrichment job continues.',
    },
    dateFilter: dateWindow ? { label: dateWindow.label, start: dateWindow.start, end: dateWindow.end } : null,
    requestedDateFilter: requestedDateWindow ? { label: requestedDateWindow.label, start: requestedDateWindow.start, end: requestedDateWindow.end, applied: !dateFilterIgnoredReason, ignoredReason: dateFilterIgnoredReason } : null,
    candidatesReviewed: reviewedRows.length,
    totalCandidatesMatched: page.total,
    requestedLimit: limitNum,
    candidateOrdering: allowedSortFields.has(sortField)
      ? [`${sortField} ${sortDir}${rawSortField && rawSortField !== sortField ? ` (from sortField=${rawSortField})` : ''}`, 'then neutral date/discovery tie-breakers']
      : [
        'nearest relevant date',
        'domain name tie-breaker',
      ],
    sortableFields: [...allowedSortFields],
    availableSignals: [
      'tld',
      'length',
      'has_numbers',
      'has_hyphens',
      'tldsTaken',
      'bids',
      'price',
      'ageYears',
      'auctionEnd',
      'sourceUrl',
    ],
    notes: [
      isCloseout
        ? 'GoDaddy closeouts are BuyNow closeout snapshot rows from closeout_listings.json.zip; auctionEnd is the original auction transition time, not proof the closeout is unavailable.'
        : null,
      dateFilterIgnoredReason,
      dateWindow
        ? 'The date filter matches domains whose auction_end falls inside the requested local calendar day.'
        : 'No date filter was applied; current/latest means the current active dataset for the selected stream.',
      'This endpoint returns candidate data, not a purchase recommendation or final ranking.',
      'No third-party valuation fields are used here; agents should reason from the raw auction facts and follow-up research.',
    ].filter(Boolean),
    candidates,
  };
}

// Resolve all the shared request context (stream, paging caps, filters, sort,
// SQL ordering) for the agent candidates endpoint. Both the paged JSON response
// and the bulk NDJSON stream call this so they agree on stream/filter/sort
// semantics. `sort`/`order` are accepted as aliases for `sortField`/`sortDir`.
function resolveAgentCandidateContext(req, defaults = {}) {
  // Compact mode: return only the essentials (domain, tld, length, price, url)
  // for the ENTIRE inventory, so an agent can genuinely consider EVERY candidate
  // (not a maxLimit-capped slice) and rank them itself, then fetch full rows for
  // its shortlist. Each compact row is tiny, so the cap is much higher.
  const compactMode = /^(1|true|yes|compact|names?)$/i.test(String(req.query.compact || req.query.fields || ''));
  const cap = compactMode ? 500000 : 100000;
  const limitNum = parseBoundedPositiveInt(req.query.limit, compactMode ? cap : (defaults.limit || 25), 1, cap);
  const candidateLimit = parseBoundedPositiveInt(
    req.query.candidates,
    Math.max(250, limitNum),
    limitNum,
    cap
  );
  // Full-row (non-compact) JSON is ~900 bytes/row, so a big limit produces a
  // multi-MB blob — e.g. limit=100000 is ~88MB. No agent HTTP tool can ingest
  // that; it gets silently truncated downstream and the agent then ranks a tiny
  // garbage fragment. So full-row JSON is capped to a consumable page and the
  // response loudly steers callers wanting the whole set to compact=1 (CSV) or
  // format=ndjson&all=1 (stream). Configurable; default 1000. Compact/bulk paths
  // are unaffected — they exist precisely to serve the full inventory.
  const NONCOMPACT_JSON_MAX = Math.max(
    1,
    parseInt(process.env.DOMAINSCOUT_NONCOMPACT_JSON_MAX || '1000', 10) || 1000
  );
  const outputLimit = compactMode ? limitNum : Math.min(limitNum, NONCOMPACT_JSON_MAX);
  const nonCompactCapped = !compactMode && limitNum > NONCOMPACT_JSON_MAX;
  const stream = normalizeAgentStream(req.query.stream || req.query.category || defaults.stream, defaults.stream || 'godaddy-auction');
  const { conditions, params, dateWindow, requestedDateWindow, dateFilterIgnoredReason, expiredCoverage } = agentDomainPickFilters(req, stream);
  const isCloseout = isGoDaddyCloseoutStream(stream);
  const rawSortField = String(req.query.sortField || req.query.sort || '').trim();
  const sortField = normalizeDomainSortField(rawSortField);
  const sortDir = String(req.query.sortDir || req.query.order || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
  const allowedSortFields = new Set(['auction_price', 'bid_count', 'tlds_taken', 'age_years', 'wayback_snapshots', 'length', 'auction_end', 'expiry_date', 'drop_date', 'domain']);
  const isRecentExpiredStream = /^_expired\d+$/.test(stream);
  const defaultOrdering = isRecentExpiredStream
    ? `
      tlds_taken DESC NULLS LAST,
      wayback_snapshots DESC NULLS LAST,
      COALESCE(drop_date, expiry_date, auction_end, discovered_at) DESC,
      discovered_at DESC
    `
    : `
      COALESCE(auction_end, expiry_date, drop_date, discovered_at) ASC,
      discovered_at DESC
    `;
  const primarySort = allowedSortFields.has(sortField)
    ? `${sortField} ${sortDir} NULLS LAST, ${defaultOrdering}`
    : defaultOrdering;

  return {
    compactMode,
    cap,
    limitNum,
    candidateLimit,
    stream,
    conditions,
    params,
    dateWindow,
    requestedDateWindow,
    dateFilterIgnoredReason,
    expiredCoverage,
    isCloseout,
    rawSortField,
    sortField,
    sortDir,
    allowedSortFields,
    isRecentExpiredStream,
    defaultOrdering,
    primarySort,
    outputLimit,
    nonCompactCapped,
    nonCompactJsonMax: NONCOMPACT_JSON_MAX,
  };
}

// When a full-row JSON request is capped, return loud, machine-readable fields
// (as early keys so they survive even a truncated read) telling the caller the
// response is partial and how to get the complete set.
function fullInventoryCapFields(context, returnedCount, totalMatched) {
  if (!context.nonCompactCapped) return {};
  return {
    truncated: true,
    returnedCandidates: returnedCount,
    totalCandidatesMatched: totalMatched,
    fullInventoryHint: `Returned only ${returnedCount} of ${totalMatched} matches: full-row JSON is capped at ${context.nonCompactJsonMax} rows because the full set would be tens of MB and unusable. To consider EVERY candidate, re-request with compact=1 (lightweight CSV, no cap) or format=ndjson&all=1 (streamed NDJSON, no cap). Do NOT rank from this partial page as if it were the whole inventory.`,
  };
}

async function buildAgentDomainCandidatesResponse(req, defaults = {}) {
  const context = resolveAgentCandidateContext(req, defaults);
  const {
    compactMode,
    limitNum,
    candidateLimit,
    stream,
    conditions,
    params,
    dateWindow,
    requestedDateWindow,
    dateFilterIgnoredReason,
    expiredCoverage,
    isCloseout,
    rawSortField,
    sortField,
    sortDir,
    allowedSortFields,
    isRecentExpiredStream,
    primarySort,
    outputLimit,
  } = context;
  const scrapeInfo = latestScrapeForStream(stream);

  const cacheResponse = await buildGoDaddyCacheCandidatesResponse(req, context);
  if (cacheResponse) return cacheResponse;

  const rowsSql = isRecentExpiredStream
    ? `
      SELECT * FROM (
        SELECT d.*, ROW_NUMBER() OVER (
          PARTITION BY domain
          ORDER BY
            CASE d.stream
              WHEN 'pending-delete' THEN 0
              WHEN 'just-dropped' THEN 1
              WHEN 'godaddy-closeout' THEN 2
              WHEN 'discovered' THEN 3
              ELSE 9
            END ASC,
            COALESCE(auction_price, 9999999) ASC,
            id ASC
        ) AS _rn
        FROM domains d
        WHERE ${conditions.join(' AND ')}
      )
      WHERE _rn = 1
      ORDER BY ${primarySort}, domain ASC
      LIMIT ${candidateLimit}
    `
    : `
      SELECT *
      FROM domains
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${primarySort},
        domain ASC
      LIMIT ${candidateLimit}
    `;
  const rows = db.prepare(rowsSql).all(params);

  await enrichPageTldCountsOffMain(rows);
  overlayGoDaddyInventoryRows(rows);
  const candidates = rows.slice(0, outputLimit).map(compactMode ? compactCandidateFromDomain : agentCandidateFromDomain);

  return {
    ...fullInventoryCapFields(context, candidates.length, rows.length),
    source: dateWindow
      ? `DomainScout ${agentStreamLabel(stream)} dataset for ${dateWindow.label}`
      : `DomainScout current ${agentStreamLabel(stream)} dataset`,
    stream,
    category: agentStreamLabel(stream),
    generatedAt: new Date().toISOString(),
    inventory: scrapeInfo ? {
      ...(isCloseout ? closeoutInventoryMetadata() : { status: 'current active listing dataset' }),
      latestScrapeAt: scrapeInfo.ran_at,
      domainsFoundInLatestScrape: scrapeInfo.domains_found,
      domainsNewInLatestScrape: scrapeInfo.domains_new,
      error: scrapeInfo.error || null,
    } : (isCloseout ? closeoutInventoryMetadata() : null),
    dateFilter: dateWindow ? { label: dateWindow.label, start: dateWindow.start, end: dateWindow.end } : null,
    requestedDateFilter: requestedDateWindow ? { label: requestedDateWindow.label, start: requestedDateWindow.start, end: requestedDateWindow.end, applied: !dateFilterIgnoredReason, ignoredReason: dateFilterIgnoredReason } : null,
    expiredCoverage,
    candidatesReviewed: rows.length,
    requestedLimit: limitNum,
    candidateOrdering: allowedSortFields.has(sortField)
      ? [`${sortField} ${sortDir}${rawSortField && rawSortField !== sortField ? ` (from sortField=${rawSortField})` : ''}`, 'then neutral date/discovery tie-breakers']
      : [
        'nearest relevant date',
        'newer discovery timestamp',
      ],
    sortableFields: [...allowedSortFields],
    availableSignals: [
      'tld',
      'length',
      'has_numbers',
      'has_hyphens',
      'tldsTaken',
      'bids',
      'price',
      'ageYears',
      'waybackSnapshots',
      'auctionEnd/expiryDate/dropDate',
      'sourceUrl',
    ],
    notes: [
      isCloseout
        ? 'GoDaddy closeouts are BuyNow closeout snapshot rows from closeout_listings.json.zip; auctionEnd is the original auction transition time, not proof the closeout is unavailable.'
        : null,
      dateFilterIgnoredReason,
      dateWindow
        ? 'The date filter matches domains whose auction_end/expiry_date/drop_date falls inside the requested local calendar day.'
        : 'No date filter was applied; current/latest means the current active dataset for the selected stream.',
      'This endpoint returns candidate data, not a purchase recommendation or final ranking.',
      'Use sourceUrl and researchSignals for follow-up research on individual names.',
    ].filter(Boolean),
    candidates,
  };
}

// Bulk/stream path: emit EVERY matching candidate as NDJSON (one JSON object per
// line), uncapped, so an agent can pull the full inventory and judge each name
// itself. This is the fix for the old ~250/300 review ceiling — there is no slice
// here; we walk the entire filtered+sorted set and write rows as we go so the
// response never has to hold the whole 262k-row array as one serialized blob.
//
// `format=ndjson` (alias `jsonl`) or `all=1` triggers it. `all=1` removes the row
// cap entirely; without it the stream honors `limit`. `compact=1` switches each
// line to the lean compact shape. Filters/sort behave exactly as the JSON path.
async function streamAgentDomainCandidates(req, res, defaults = {}) {
  const context = resolveAgentCandidateContext(req, defaults);
  const { compactMode, limitNum, stream, conditions, params, isRecentExpiredStream, primarySort, expiredCoverage } = context;
  const all = /^(1|true|yes|all)$/i.test(String(req.query.all || ''));
  const maxRows = all ? Infinity : limitNum;
  const mapFn = compactMode ? compactCandidateFromDomain : agentCandidateFromDomain;

  const csv = defaults.csv === true;
  res.type(csv ? 'text/csv' : 'application/x-ndjson');
  res.set('X-DomainScout-Stream', stream);
  if (isRecentExpiredStream) {
    res.set('X-DomainScout-Expired-Coverage', expiredCoverage?.complete ? 'complete' : 'blocked');
    if (expiredCoverage?.windowStart) res.set('X-DomainScout-Window-Start', expiredCoverage.windowStart);
    if (expiredCoverage?.windowEnd) res.set('X-DomainScout-Window-End', expiredCoverage.windowEnd);
  }

  let written = 0;
  const writeRow = (row) => {
    const candidate = mapFn(row, written);
    res.write(csv ? compactCandidatesToCsv([candidate]).split('\n').slice(1).join('\n') + '\n' : JSON.stringify(candidate) + '\n');
    written += 1;
  };

  // GoDaddy bulk inventory cache path (godaddy-auction / godaddy-closeout):
  // the full filtered+sorted array is already in memory; iterate and stream it.
  const cacheRows = filterSortGoDaddyCacheRows(req, context);
  if (cacheRows) {
    const { rows } = cacheRows;
    const streamRows = maxRows === Infinity ? rows : rows.slice(0, maxRows);
    res.set('X-DomainScout-Total', String(rows.length));
    res.set('X-DomainScout-Rows', String(streamRows.length));
    if (csv) res.write(COMPACT_CSV_COLS.join(',') + '\n');
    try {
      await streamRowBatches({
        rows: streamRows, response: res, hydrate: enrichPageTldCountsOffMain,
        serialize: (row, index) => {
          const candidate = mapFn(row, index);
          return csv ? compactCandidatesToCsv([candidate]).split('\n').slice(1).join('\n') + '\n'
            : JSON.stringify(candidate) + '\n';
        },
      });
      if (!res.destroyed) res.end();
    } finally {
      releaseLargeProviderSnapshotCaches(stream);
    }
    return;
  }

  // SQLite path: iterate the cursor without a LIMIT and enrich in batches so we
  // never materialize the whole result set at once.
  const rowsSql = isRecentExpiredStream
    ? `
      SELECT * FROM (
        SELECT d.*, ROW_NUMBER() OVER (
          PARTITION BY domain
          ORDER BY
            CASE d.stream
              WHEN 'pending-delete' THEN 0
              WHEN 'just-dropped' THEN 1
              WHEN 'godaddy-closeout' THEN 2
              WHEN 'discovered' THEN 3
              ELSE 9
            END ASC,
            COALESCE(auction_price, 9999999) ASC,
            id ASC
        ) AS _rn
        FROM domains d
        WHERE ${conditions.join(' AND ')}
      )
      WHERE _rn = 1
      ORDER BY ${primarySort}, domain ASC
    `
    : `
      SELECT *
      FROM domains
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${primarySort},
        domain ASC
    `;
  if (csv) res.write(COMPACT_CSV_COLS.join(',') + '\n');
  const stmt = db.prepare(rowsSql);
  const BATCH = 1000;
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    enrichPageTldCounts(buf);
    overlayGoDaddyInventoryRows(buf);
    for (const row of buf) {
      if (written >= maxRows) break;
      writeRow(row);
    }
    buf = [];
  };
  for (const row of stmt.iterate(params)) {
    if (written + buf.length >= maxRows) break;
    buf.push(row);
    if (buf.length >= BATCH) flush();
  }
  flush();
  res.end();
}

// Cursor scan over one immutable provider generation. Unlike /api/domains pagination,
// this never re-filters or re-sorts the first N rows on every page: the worker walks
// each compact tuple at most once, outside the desktop event loop. The caller binds
// every continuation to the exact snapshot SHA and fails closed on rollover.
app.get('/api/provider-snapshots/scan', async (req, res) => {
  try {
    const stream = String(req.query.stream || '');
    if (!isLargeProviderStream(stream)) {
      return res.status(400).json({ error: 'unknown-provider-snapshot-stream' });
    }
    const health = largeProviderSnapshotHealth(stream);
    const before = readLargeProviderSnapshotMeta(stream);
    if (!health?.current || !health?.serveable || !before?.snapshotSha256) {
      return res.status(503).json({
        error: 'inventory-not-current',
        stream,
        inventoryHealth: health,
        providerInventory: before,
      });
    }
    const offset = Number(req.query.offset ?? 0);
    const limit = Number(req.query.limit ?? 1_000);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 10_000) {
      return res.status(400).json({ error: 'invalid-scan-bounds' });
    }
    const fields = req.query.fields == null ? null : String(req.query.fields);
    const tlds = req.query.tlds == null ? null : String(req.query.tlds);
    if ((fields && fields.length > 2_048) || (tlds && tlds.length > 2_048)) {
      return res.status(400).json({ error: 'scan-filter-too-large' });
    }
    const expectedSnapshotSha256 = String(req.query.snapshotSha256 || '');
    if (offset > 0 && !expectedSnapshotSha256) {
      return res.status(400).json({ error: 'snapshot-sha-required-for-continuation' });
    }
    if (expectedSnapshotSha256 && expectedSnapshotSha256 !== before.snapshotSha256) {
      return res.status(409).json({
        error: 'provider-snapshot-changed',
        stream,
        expectedSnapshotSha256,
        actualSnapshotSha256: before.snapshotSha256,
      });
    }
    const result = await largeProviderWorkerQuery({
      operation: 'scan',
      stream,
      scan: { offset, limit, fields, tlds, nowMs: Date.now() },
    }, 30_000);
    const after = readLargeProviderSnapshotMeta(stream);
    if (!result?.ok || result.missing) throw new Error(result?.error || 'provider-snapshot-worker-unavailable');
    if (after?.snapshotSha256 !== before.snapshotSha256 || result.generatedAt !== before.generatedAt) {
      return res.status(409).json({
        error: 'provider-snapshot-changed',
        stream,
        expectedSnapshotSha256: before.snapshotSha256,
        actualSnapshotSha256: after?.snapshotSha256 || null,
      });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({
      ...result,
      snapshotSha256: before.snapshotSha256,
      generationId: before.generationId,
      inventoryHealth: health,
    });
  } catch (error) {
    return res.status(503).json({
      error: 'provider-snapshot-scan-unavailable',
      message: String(error?.message || error).slice(0, 1_000),
    });
  }
});

// The handler awaits its two cold-disk reads (the contains-search count probe and the
// page's extension evidence) in read lanes. A thrown error reaches the same error
// handler as before.
app.get('/api/domains', (req, res, next) => { serveDomainsPage(req, res).catch(next); });
async function serveDomainsPage(req, res) {
  const _perf = process.env.DS_PERF_LOG ? { t0: performance.now(), marks: {} } : null;
  const _mark = _perf ? (k) => { _perf.marks[k] = Math.round(performance.now() - _perf.t0); } : () => {};
  const cacheKey = req.url;
  const streamForCache = String(req.query.stream || '');
  const providerSnapshotRequest = isLargeProviderStream(streamForCache);
  const goDaddyLiveRequest = isGoDaddyInventoryStream(streamForCache);
  if (providerSnapshotRequest) {
    // Indexed provider pages can warm several GiB of clean SQLite/snapshot
    // pages. Release eligible owned pages after the response is safely sent;
    // the periodic budget remains the bounded fallback for every other path.
    cleanupAfterResponse(fileCacheBudget, res);
    const inventoryHealth = largeProviderSnapshotHealth(streamForCache);
    if (!inventoryHealth.serveable) {
      if (streamForCache === 'namecheap-auction') startScrapeWorker('namecheap-stale-live-view', { namecheapOnly: true });
      else if (streamForCache === 'dynadot-auction') startScrapeWorker('dynadot-stale-live-view', { dynadotOnly: true });
      else if (streamForCache === 'dropcatch-auction') startScrapeWorker('dropcatch-stale-live-view', { dropcatchOnly: true });
      else if (streamForCache === 'pending-delete-drops') startScrapeWorker('pending-delete-stale-live-view', { pendingDeleteOnly: true });
      else startGoDaddyRefreshWorker('stale-live-view');
      return res.status(503).json({
        error: 'inventory-not-current',
        message: 'Provider rows are withheld until a complete current snapshot is validated.',
        total: 0,
        page: 1,
        limit: Number(req.query.limit || 100),
        domains: [],
        inventoryHealth,
        godaddyInventory: goDaddyLiveRequest ? goDaddyInventoryMeta() : null,
      });
    }
    if (goDaddyLiveRequest) {
      res.once('finish', () => {
        const timer = setTimeout(() => startGoDaddyRefreshWorker('stale-live-view'), 1_000);
        timer.unref?.();
      });
    }

    // Provider snapshots are the freshness authority. Divert before the SQLite planner:
    // shared-domain enrichment is optional page hydration and never blocks publication.
    const earlySortBy = normalizeDomainSortField(req.query.sortField || 'discovered_at');
    const providerSort = providerSnapshotRequest
      ? resolveProviderSnapshotSort(earlySortBy, req.query.sortDir, GODADDY_CACHE_DOMAIN_SORT_FIELDS)
      : null;
    const effectiveSortBy = providerSort ? providerSort.sortBy : earlySortBy;
    const earlyDateWindow = streamForCache === 'godaddy-closeout' ? null : domainDateWindowFromRequest(req);
    const earlyDateIgnored = streamForCache === 'godaddy-closeout' && req.query.dateWindow != null
      ? 'Closeouts are a current snapshot; auction-end date filters do not represent availability.'
      : null;
    const selectedTldTargets = normalizeTakenInTlds(req.query.takenIn);
    if (isPositiveSelectedTldRequest(req.query, selectedTldTargets) && !GODADDY_WORKER_ENABLED) {
      return res.status(503).json({
        error: 'provider-snapshot-query-worker-disabled',
        message: 'Current provider inventory requires the off-main query worker for selected-TLD evidence.',
        retryAfterMs: 2_000,
        inventoryHealth,
        providerInventory: readLargeProviderSnapshotMeta(streamForCache),
      });
    }
    if (GODADDY_WORKER_ENABLED
        && canUseGoDaddyCacheForDomainRequest(req, streamForCache, effectiveSortBy)
        && readLargeProviderSnapshotMeta(streamForCache)) {
      serveGoDaddyViaWorker(req, res, {
        stream: streamForCache,
        sortBy: effectiveSortBy,
        sortDir: providerSort.sortDir,
        pageNum: parseBoundedPositiveInt(req.query.page, 1, 1, 1_000_000),
        limitNum: parseBoundedPositiveInt(req.query.limit, 100, 1, 10_000),
        dateWindow: earlyDateWindow,
        dateFilterIgnoredReason: earlyDateIgnored,
        sortApplied: providerSort,
      }).catch(() => {
        if (!res.headersSent) res.status(500).json({ error: 'provider-snapshot-unavailable' });
      });
      return;
    }
  }
  const cached = providerSnapshotRequest ? null : getCached(cacheKey);
  if (cached) return res.json(cached);
  const {
    stream, tld, q,
    minLength, maxLength,
    noNumbers, noHyphens,
    minAge, maxAge,
    hasWayback, dnsAvailable,
    seen, saved, skipped,
    takenIn,
    sortField = 'discovered_at', sortDir = 'DESC',
    page = 1, limit = 100,
  } = req.query;
  let effectiveSortField = sortField;
  // Normalize so a lowercase ?sortDir=asc (common from agents/links) is honored
  // instead of silently falling through to DESC at the `=== 'ASC'` checks below.
  let effectiveSortDir = String(sortDir).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const conditions = [];
  // takenIn lives in its OWN list, not `conditions`: it is a correlated EXISTS that,
  // for a sparse TLD (e.g. a ccTLD only in the live-check cache), forces a deep walk —
  // applying it inside the base scan would walk the whole table (minutes, freezing the
  // single-threaded server → 502s for everything incl. agents). Instead it is applied
  // OUTSIDE a bounded candidate scan (newest TAKENIN_SCAN_CAP rows by the active sort),
  // so the work is always bounded regardless of TLD density.
  const takenInConditions = [];
  let cctldDriveTlds = null; // set when takenIn is ccTLD-only → index-drive instead of 60k window
  const params = {};
  const takenInMode = ['taken', 'not_taken', 'any'].includes(String(req.query.takenInMode || '').toLowerCase())
    ? String(req.query.takenInMode).toLowerCase()
    : 'taken';
  const takenInMatch = normalizeTakenInMatch(req.query.takenInMatch);
  const takenInEvidenceMode = String(req.query.takenInEvidence || '').toLowerCase() === 'partial'
    ? 'partial'
    : 'complete';
  const takenInTlds = normalizeTakenInTlds(takenIn);
  let takenInCountExpr = 'NULL';
  let takenInCheckedCountExpr = 'NULL';
  let takenInEvidenceExpressions = [];
  let siblingCoverage = null;
  let partialTakenInAllowed = false;

  const streamName = String(stream || '');
  const expiringMatch = streamName.match(/^_expiring(\d+)$/);
  const expiredMatch = streamName.match(/^_expired(\d+)$/);
  const includeUnavailableDropped = req.query.includeUnavailableDropped === '1' || req.query.includeUnavailable === '1';
  let virtualExpiringDays = null;
  let virtualExpiredDays = null;
  let expiredCoverage = null;
  let countTldClause = '';
  let hasNonTldCountFilters = false;
  // Set when the search falls back to a bare LIKE that no index can serve (suffix
  // search <3 chars, or 1-2 char / multi-term contains that can't use the FTS
  // trigram). The PAGE early-terminates fine via the ordered-walk index, but an
  // exact COUNT must full-scan to total a sparse match set (e.g. "ends with ly" =
  // 5.7k of 1.5M -> 7.4s). For these, cap the count at the page size so it
  // early-terminates like the page and shows "N+". FTS and range-filter counts
  // keep the full cap (they are already fast/exact).
  let bareLikeTextFilter = false;
  // Set when the search uses the FTS trigram index via `id IN (SELECT rowid FROM
  // domain_fts ...)`. The count for these must NOT be ordered: an ORDER BY forces the
  // whole FTS match set (often tens of thousands of rowids) to materialize + sort in a
  // TEMP B-TREE (~3s), whereas an UNORDERED bounded count early-terminates via the
  // membership probe (~0.2s). The reverse of scalar filters, which DO need the ordered
  // walk to early-terminate — so the count strategy is chosen per filter type.
  let ftsSearch = false;

  // Virtual "expiring" streams: registry expiry/drop dates for tracked domains,
  // plus active expiry-auction close dates for auction streams.
  if (expiringMatch) {
    const days = parseBoundedPositiveInt(expiringMatch[1], 90, 1, 365);
    virtualExpiringDays = days;
    conditions.push(recentExpiringWhere(days));
    // Default sort for expiring view: soonest first
    if (!req.query.sortField) {
      effectiveSortField = 'expiring_at';
      effectiveSortDir = 'ASC';
    }
  } else if (expiredMatch) {
    const days = parseBoundedPositiveInt(expiredMatch[1], 30, 1, 365);
    virtualExpiredDays = days;
    expiredCoverage = expiredCoverageWithPending({
      days,
      tlds: tld && tld !== 'all' ? tld : [],
    });
    if (!expiredCoverage.complete) {
      const blocked = {
        total: 0,
        totalCapped: false,
        page: parseBoundedPositiveInt(page, 1, 1, 1000000),
        limit: parseBoundedPositiveInt(limit, 100, 1, 10000),
        domains: [],
        siblingCoverage: null,
        expiredCoverage,
        godaddyInventory: null,
      };
      setCached(cacheKey, blocked);
      return res.json(blocked);
    }
    conditions.push(recentExpiredWhere(expiredCoverage));
    if (!req.query.sortField) {
      // Most recently dropped first. (Was first_available_at, which is now null for
      // the vast majority of the universe — only the tiny DNS-checked subset has it.)
      effectiveSortField = 'drop_date';
      effectiveSortDir = 'DESC';
    }
  } else if (stream && stream !== 'all') {
    if (!isStaticStream(stream)) {
      const streams = await knownStreamsAsync(db, DB_READ_WORKER_ENABLED ? (sql => dbReadQuery(sql, {}, 20_000, 'interactive')) : null);
      if (!streams.has(stream)) {
        return res.status(400).json({
          error: 'unknown_stream',
          stream,
          known: Array.from(streams).sort(),
        });
      }
    }
    conditions.push('stream = @stream');
    params.stream = stream;
  } else if (!stream || stream === 'all') {
    // ccTLDs (.ai/.io/.sh/.bot) are seeded almost entirely via crt.sh → 'discovered'.
    // When the user explicitly filters by a ccTLD, show all discovered for that TLD —
    // RDAP polling may not have run yet so filtering by expiry_date would show nothing.
    // For 'all TLDs', still hide unpolled discovered to avoid flooding with active sites.
    const ccTLDs = ['.ai', '.io', '.sh', '.bot'];
    const filteredTlds = tld && tld !== 'all'
      ? tld.split(',').map(t => t.trim()).map(t => t.startsWith('.') ? t : '.' + t)
      : [];
    const filteringByCcTLD = filteredTlds.length > 0 && filteredTlds.every(t => ccTLDs.includes(t));
    if (!filteringByCcTLD) {
      conditions.push("(stream != 'discovered' OR (expiry_date IS NOT NULL AND expiry_date <= datetime('now','+30 days')))");
    }
  }
  if (!includeUnavailableDropped) {
    if (streamName === 'just-dropped') {
      conditions.push(visibleJustDroppedCandidateWhere());
    } else if (!expiredMatch && !expiringMatch) {
      conditions.push(visibleDroppedCandidateWhere());
    }
  }
  if (tld && tld !== 'all') {
    const tlds = tld.split(',').map(t => t.trim()).filter(Boolean);
    if (tlds.length === 1) {
      conditions.push('tld = @tld');
      params.tld = tlds[0].startsWith('.') ? tlds[0] : '.' + tlds[0];
      countTldClause = 'tld = @tld';
    } else {
      const placeholders = tlds.map((t, i) => `@tld${i}`).join(',');
      conditions.push(`tld IN (${placeholders})`);
      countTldClause = `tld IN (${placeholders})`;
      tlds.forEach((t, i) => params[`tld${i}`] = t.startsWith('.') ? t : '.' + t);
    }
  }
  if (q) {
    hasNonTldCountFilters = true;
    const mode = req.query.searchMode || 'contains';
    const term = q.toLowerCase();
    if (mode === 'starts') {
      // Prefix match as an indexed range on base_name (the stored, lowercased label):
      // base_name >= term AND base_name < term-with-its-last-char-incremented. Uses
      // idx_base_name as a covering range scan (~10ms) instead of the old computed
      // LOWER(SUBSTR(domain,...)) LIKE 'term%' full scan (~24s).
      params.qLo = term;
      params.qHi = term.slice(0, -1) + String.fromCharCode(term.charCodeAt(term.length - 1) + 1);
      conditions.push('base_name >= @qLo AND base_name < @qHi');
    } else if (mode === 'ends') {
      // Suffix match can't use a forward index. For >=3 char terms, narrow via the FTS
      // trigram index (a substring match is a superset of any suffix) then base_name LIKE
      // enforces the exact ending — ~0.5s vs the old ~18s full scan. Shorter terms can't
      // use trigram, so fall back to a plain base_name LIKE.
      params.q = `%${term}`;
      if (db.domainFtsReady && term.length >= 3) {
        params.ftsMatch = `"${term.replace(/"/g, '""')}"`;
        ftsSearch = true;
        conditions.push('id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @ftsMatch) AND base_name LIKE @q');
      } else {
        bareLikeTextFilter = true;
        conditions.push('base_name LIKE @q');
      }
    } else {
      // Comma-separated terms are an OR multi-keyword search: "AI, agent" matches
      // domains containing "ai" OR "agent", not the literal string "ai, agent"
      // (which matches nothing). Single term keeps the simple contains behavior.
      const terms = String(q).split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
      // FTS5 trigram substring index — ~15ms vs a 10-18s full LIKE scan, for both the
      // page and the COUNT. Trigram needs >= 3 chars, so only when EVERY term qualifies;
      // otherwise fall back to LIKE (correctness over speed for 1-2 char terms). Each
      // term is quoted as an FTS phrase (handles hyphens/dots) and OR'd. Verified to
      // return identical results to LIKE (MATCH 'agent' == LIKE '%agent%').
      const useFts = db.domainFtsReady && terms.length > 0 && terms.every(t => t.length >= 3);
      if (useFts && terms.length === 1) {
        // Single contains term: `id IN (fts)` materializes EVERY matching rowid then TEMP-
        // B-TREE sorts them — ~1.1s for a common term ("app" = 16k matches), synchronous so
        // it blocks other requests. For a DENSE term a plain `domain LIKE` walk down
        // idx_discovered early-terminates at the page limit far faster (~95ms). BUT that only
        // works when the ORDER BY is discovered_at (the index being walked); for an ALT sort
        // (length/price/…) `domain LIKE` has no usable index → full-table scan + sort (q=app +
        // length DESC measured 14.3s!), whereas FTS still narrows to the trigram match set
        // before sorting. So: LIKE walk ONLY for the discovered_at sort; FTS otherwise (and
        // for SPARSE terms, where LIKE would scan the whole firehose). Probe the trigram count
        // (~6ms); crossover ~5000. Result set identical (FTS MATCH "t" == domain LIKE '%t%').
        const term = terms[0];
        const sortIsDiscovered = normalizeDomainSortField(effectiveSortField) === 'discovered_at';
        let ftsCount = 0;
        const ftsProbe = { sql: 'SELECT COUNT(*) AS n FROM domain_fts WHERE domain_fts MATCH @m', params: { m: `"${term.replace(/"/g, '""')}"` } };
        try {
          ftsCount = DB_READ_WORKER_ENABLED
            ? Number((await dbReadQuery(ftsProbe.sql, ftsProbe.params, 8000, 'page-evidence'))[0]?.n) || 0
            : db.prepare(ftsProbe.sql).get(ftsProbe.params).n;
        } catch { ftsCount = 0; }
        if (ftsCount > FTS_DENSE_CONTAINS_THRESHOLD && sortIsDiscovered) {
          bareLikeTextFilter = true;
          conditions.push('domain LIKE @q');
          params.q = `%${term}%`;
        } else {
          params.ftsMatch = `"${term.replace(/"/g, '""')}"`;
          ftsSearch = true;
          conditions.push('id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @ftsMatch)');
        }
      } else if (useFts) {
        params.ftsMatch = terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
        ftsSearch = true;
        conditions.push('id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @ftsMatch)');
      } else if (terms.length > 1) {
        bareLikeTextFilter = true;
        const ors = terms.map((t, i) => { params[`q${i}`] = `%${t}%`; return `domain LIKE @q${i}`; });
        conditions.push(`(${ors.join(' OR ')})`);
      } else {
        bareLikeTextFilter = true;
        conditions.push('domain LIKE @q');
        params.q = `%${(terms[0] || q.toLowerCase())}%`;
      }
    }
  }
  // Numeric filters: parse FIRST and apply only when finite. A non-numeric value (e.g.
  // minLength=abc) used to parse to NaN, bind into SQL as a degenerate no-match condition,
  // and force a full ordered scan of the firehose to prove emptiness (~11s, single-thread
  // → freezes everyone). Ignoring malformed input is both correct and removes that stall.
  { const v = parseFloat(req.query.maxPrice); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('auction_price IS NOT NULL AND auction_price <= @maxPrice'); params.maxPrice = v; } }
  { const v = parseFloat(req.query.minPrice); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('auction_price IS NOT NULL AND auction_price >= @minPrice'); params.minPrice = v; } }
  { const v = parseInt(minLength, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('length >= @minLength'); params.minLength = v; } }
  { const v = parseInt(maxLength, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('length <= @maxLength'); params.maxLength = v; } }
  if (noNumbers === '1') { hasNonTldCountFilters = true; conditions.push('has_numbers = 0'); }
  if (noHyphens === '1') { hasNonTldCountFilters = true; conditions.push('has_hyphens = 0'); }
  { const v = parseInt(minAge, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('age_years >= @minAge'); params.minAge = v; } }
  { const v = parseInt(maxAge, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('age_years <= @maxAge'); params.maxAge = v; } }
  { const v = parseInt(req.query.minTlds, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('tlds_taken >= @minTlds'); params.minTlds = v; } }
  { const v = parseInt(req.query.maxTlds, 10); if (Number.isFinite(v)) { hasNonTldCountFilters = true; conditions.push('tlds_taken <= @maxTlds'); params.maxTlds = v; } }
  if (hasWayback === '1') { hasNonTldCountFilters = true; conditions.push('wayback_snapshots > 0'); }
  if (dnsAvailable === '1') { hasNonTldCountFilters = true; conditions.push('dns_available = 1'); }
  // The "Expired" view is now the full dropped-domain universe; this opt-in filter
  // recovers the old view's strongest signal — names RDAP+DNS-confirmed registerable
  // (registration_available = 1) — without gating the universe by default.
  if (req.query.registrationAvailable === '1') { hasNonTldCountFilters = true; conditions.push('registration_available = 1'); }
  if (req.query.hasBids === '1') { hasNonTldCountFilters = true; conditions.push('bid_count > 0'); }
  if (seen === '1') { hasNonTldCountFilters = true; conditions.push('seen = 1'); }
  if (seen === '0') { hasNonTldCountFilters = true; conditions.push('seen = 0'); }
  if (saved === '1') { hasNonTldCountFilters = true; conditions.push('saved = 1'); }
  if (skipped === '1') { hasNonTldCountFilters = true; conditions.push('skipped = 1'); }
  if (skipped === '0') { hasNonTldCountFilters = true; conditions.push('skipped = 0'); }
  // When the user is reviewing a curated/marked list (their saved watchlist or
  // skipped items), show those rows regardless of auction status — otherwise a
  // saved name silently vanishes the moment its auction ends.
  const viewingMarkedList = saved === '1' || skipped === '1';
  if (!expiredMatch && !expiringMatch && !viewingMarkedList) conditions.push(activeAuctionWhere());

  // "Also taken in" filter — queries internal domains table (works for all TLDs immediately)
  // plus zone_names when the zone index is attached (broader coverage for gTLDs).
  // Filter on the stored, indexed base_name column (identical to the computed
  // LOWER(SUBSTR(domain,...)) for every row) so the planner drives the outer query
  // off idx_base_name instead of full-scanning all ~1.6M rows and recomputing the
  // substring per row — this filter went from a ~20s cold scan to an index search.
  if (takenInTlds.length) {
    hasNonTldCountFilters = true;
    attachZoneIndex();

    const coverageParams = {};
    const coveragePlaceholders = takenInTlds.map((target, index) => {
      const key = `takenCoverage${index}`;
      coverageParams[key] = target.replace(/^\./, '').toLowerCase();
      return `@${key}`;
    });
    const zoneRows = _zoneIndexAttached && coveragePlaceholders.length
      ? db.prepare(`
          SELECT LOWER(LTRIM(tld, '.')) AS tld, record_count, file_date
          FROM zi.zone_indexed_tlds
          WHERE LOWER(LTRIM(tld, '.')) IN (${coveragePlaceholders.join(', ')})
        `).all(coverageParams)
      : [];
    const coverageReceipt = buildAuthoritativeSiblingCoverage({
      targetTlds: takenInTlds,
      zoneRows,
      nowMs: Date.now(),
    });
    partialTakenInAllowed = !coverageReceipt.complete &&
      takenInEvidenceMode === 'partial' && takenInMode === 'taken';
    siblingCoverage = {
      ...coverageReceipt,
      status: partialTakenInAllowed ? 'partial-known-positives' : coverageReceipt.status,
      mode: partialTakenInAllowed ? 'partial' : 'complete',
      lowerBound: partialTakenInAllowed,
    };

    if (!coverageReceipt.complete && !partialTakenInAllowed) {
      return res.json({
        total: 0,
        totalCapped: false,
        page: parseBoundedPositiveInt(page, 1, 1, 1000000),
        limit: parseBoundedPositiveInt(limit, 100, 1, 10000),
        domains: [],
        siblingCoverage,
        expiredCoverage,
        godaddyInventory: null,
      });
    }

    const universe = getSupportedTldUniverse();
    params.takenInUniverseId = universe.id;
    params.takenInUniverseVersion = universe.version;
    params.takenInUniverseCount = universe.count;
    const evidence = takenInTlds.map((t, i) => {
      const key = `takenIn${i}`;
      params[key] = t;
      return takenInEvidenceSql(key, t);
    });
    takenInCountExpr = evidence.map(item => `(CASE WHEN ${item.taken} THEN 1 ELSE 0 END)`).join(' + ');
    takenInCheckedCountExpr = evidence.map(item => `(CASE WHEN ${item.checked} THEN 1 ELSE 0 END)`).join(' + ');
    takenInEvidenceExpressions = evidence;
    const matchJoin = takenInMatch === 'any' ? ' OR ' : ' AND ';
    if (takenInMode === 'taken') takenInConditions.push(`(${evidence.map(item => item.taken).join(matchJoin)})`);
    if (takenInMode === 'not_taken') takenInConditions.push(`(${evidence.map(item => item.notTaken).join(matchJoin)})`);

    // cctld_taken_idx is known-positive partial evidence only. It may drive an explicit
    // taken/partial/all match, but it can never prove a negative or complete coverage.
    if (partialTakenInAllowed && takenInMatch === 'all' && coverageReceipt.coveredTlds.length === 0) {
      if (cctldTakenIdxReady(takenInTlds)) {
        cctldDriveTlds = takenInTlds;
      } else {
        startCctldIndexWorker('request');
        return res.status(503).json({
          error: 'sibling-index-warming',
          message: 'Preparing the known-positive sibling-TLD index.',
          retryAfterMs: 2000,
          siblingCoverage,
        });
      }
    }
  }

  // Expiry filter: expiringDays=90 shows domains expiring within N days
  if (req.query.expiringDays) {
    hasNonTldCountFilters = true;
    const days = parseInt(req.query.expiringDays);
    const cutoff = new Date(Date.now() + days * 86400000).toISOString();
    conditions.push("expiry_date IS NOT NULL AND expiry_date <= @expiryCutoff AND expiry_date >= datetime('now')");
    params.expiryCutoff = cutoff;
  }

  const requestedDateWindow = !expiredMatch ? domainDateWindowFromRequest(req) : null;
  const dateFilterIgnoredReason = requestedDateWindow && isGoDaddyCloseoutStream(streamName)
    ? 'GoDaddy closeouts are a live BuyNow snapshot; auction_end is the original auction transition time, not an active ending date.'
    : null;
  const appliedDateWindow = dateFilterIgnoredReason ? null : requestedDateWindow;
  if (appliedDateWindow) {
    hasNonTldCountFilters = true;
    params.dateWindowStart = appliedDateWindow.start;
    params.dateWindowEnd = appliedDateWindow.end;
    conditions.push(endingDateWindowConditionForStream(stream, 'dateWindowStart', 'dateWindowEnd'));
  }

  // Domain suffix filter: comma-separated list of base-name suffixes (OR match)
  if (req.query.domainSuffix) {
    hasNonTldCountFilters = true;
    const suffixes = req.query.domainSuffix.split(',')
      .map(s => s.trim().toLowerCase().replace(/[^a-z0-9-]/g, ''))
      .filter(Boolean);
    if (suffixes.length === 1) {
      params.sfx0 = `%${suffixes[0]}`;
      // The computed-LIKE suffix match has no usable index. With the discovered_at sort it
      // still walks idx_discovered + early-terminates (~0.6s), but with an ALT sort it's a
      // full scan + sort (domainSuffix=shop + length DESC measured ~3-8s). For a >=3-char
      // suffix on an alt sort, narrow via the trigram index first (the suffix is a substring,
      // so FTS "shop" is a superset) then the LIKE enforces the exact ending and the small set
      // sorts fast (~380ms). Verified identical membership (1885==1885 for .shop). 2-char
      // suffixes can't use trigram → plain LIKE.
      const sfxTerm = suffixes[0];
      const sfxAltSort = normalizeDomainSortField(effectiveSortField) !== 'discovered_at';
      if (db.domainFtsReady && sfxTerm.length >= 3 && sfxAltSort) {
        params.sfxFts0 = `"${sfxTerm.replace(/"/g, '""')}"`;
        conditions.push("id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @sfxFts0) AND LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @sfx0");
      } else {
        conditions.push("LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @sfx0");
      }
    } else if (suffixes.length > 1) {
      const orParts = suffixes.map((s, i) => { params[`sfx${i}`] = `%${s}`; return `LOWER(SUBSTR(domain, 1, INSTR(domain, '.') - 1)) LIKE @sfx${i}`; });
      conditions.push(`(${orParts.join(' OR ')})`);
    }
  }

  // quality_score is a real, indexed (idx_quality_score), user-meaningful sort —
  // without it here, ?sortField=quality_score was silently dropped and fell back to
  // discovered_at, so "sort the expired firehose by quality" returned wrong order.
  const allowedFields = ['discovered_at', 'domain', 'length', 'tlds_taken', 'auction_price', 'age_years', 'wayback_snapshots', 'expiry_date', 'drop_date', 'first_available_at', 'auction_end', 'expiring_at', 'bid_count', 'quality_score', 'taken_in_status'];
  const normalizedSortField = normalizeDomainSortField(effectiveSortField);
  // Evidence: sortField=quality_score (before allow-listing) and other unsupported values were
  // silently dropped and fell back to discovered_at with no signal to the caller. Fail loudly
  // instead, matching the provider-snapshot path's explicit sortApplied honesty.
  if (req.query.sortField && !allowedFields.includes(normalizedSortField)) {
    return res.status(400).json(unsupportedSortResponse(req.query.sortField, allowedFields));
  }
  // Every `req.query.<name>` this handler reads (destructured above or accessed directly
  // below), used to surface any other supplied param (typo or unsupported name, e.g.
  // `sort`/`order`/`max_price`) as `ignoredParams` in the response instead of silently
  // dropping it.
  const domainsQueryReadParams = [
    'stream', 'tld', 'q', 'minLength', 'maxLength', 'noNumbers', 'noHyphens', 'minAge', 'maxAge',
    'hasWayback', 'dnsAvailable', 'seen', 'saved', 'skipped', 'takenIn', 'sortField', 'sortDir',
    'page', 'limit', 'dateWindow', 'domainSuffix', 'expiringDays', 'hasBids', 'includeUnavailable',
    'includeUnavailableDropped', 'knownTotal', 'maxPrice', 'maxTlds', 'minPrice', 'minTlds',
    'registrationAvailable', 'searchMode', 'takenInEvidence', 'takenInMatch', 'takenInMode',
  ];
  const sortBy = allowedFields.includes(normalizedSortField) &&
    (normalizedSortField !== 'taken_in_status' || takenInTlds.length)
    ? normalizedSortField
    : 'discovered_at';
  const dir = effectiveSortDir === 'ASC' ? 'ASC' : 'DESC';
  const sortingByTlds = sortBy === 'tlds_taken';
  const sortingByTakenIn = sortBy === 'taken_in_status';
  const explicitTakenInProjection = takenInTlds.length
    ? takenInEvidenceExpressions.map((item, index) => `, (${item.taken}) AS __taken_in_${index}, (${item.checked}) AS __taken_in_checked_${index}`).join('')
    : '';
  const takenInProjection = takenInTlds.length
    ? `, (${takenInCountExpr}) AS taken_in_count, (${takenInCheckedCountExpr}) AS taken_in_checked_count${explicitTakenInProjection}`
    : '';

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  // takenIn filter, applied OUTSIDE a bounded candidate scan (see takenInConditions).
  const takenInWhere = takenInConditions.length ? takenInConditions.join(' AND ') : '';
  // ccTLD index-drive predicate (one indexed membership probe per selected TLD = AND).
  // Force idx_base_name at the two call sites below: an unconstrained JOIN let SQLite
  // choose the auction_end index and walk the full auction set looking for sparse .ai
  // hits (30s+). The inverted index now supplies the base-name set and idx_base_name
  // performs direct lookups before the small matched set is sorted.
  const cctldDrivePredicate = cctldDriveTlds
    ? cctldDriveTlds.map((_t, i) => `base_name IN (SELECT base_name FROM cctld_taken_idx WHERE tld = @takenIn${i})`).join(' AND ')
    : '';
  const cctldDriveWhere = cctldDrivePredicate
    ? `${where || 'WHERE 1=1'} AND (${cctldDrivePredicate})`
    : where;
  // Sparse partial-index filters: without a hint the planner drives off the discovered_at
  // (or, on an alt-sort, idx_<sortcol>) index and WALKS THE WHOLE 700k+ TABLE to find the
  // few matching rows.
  //  - Saved/skipped (curated watchlists, a handful of rows): the Saved page+count took ~9s
  //    → idx_saved/idx_skipped jumps straight to the marked rows (9.1s → 0.4s).
  //  - hasWayback (wayback_snapshots>0 is ULTRA-sparse — ~192 rows): hasWayback + an alt-sort
  //    made the planner SCAN idx_length over 700k for those 192 rows = 29s. idx_wayback_disc
  //    is a partial index (WHERE wayback_snapshots>0) so forcing it scans ONLY those ~192 →
  //    29s → 1ms, and can never scan more than the partial set (safe, unlike forcing a dense
  //    index). Marked-list takes precedence (also tiny) when both apply.
  const forcedIdxHint = viewingMarkedList
    ? `INDEXED BY ${saved === '1' ? 'idx_saved' : 'idx_skipped'}`
    : hasWayback === '1'
    ? 'INDEXED BY idx_wayback_disc'
    : '';
  const TAKENIN_SCAN_CAP = 60000;
  const pageNum = parseBoundedPositiveInt(page, 1, 1, 1000000);
  const limitNum = parseBoundedPositiveInt(limit, 100, 1, 10000);
  const offset = (pageNum - 1) * limitNum;
  const requestedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
  const limitApplied = computeLimitApplied(req.query.limit, limitNum);

  // The EXTENSION column is sorted by the stored, indexed domains.tlds_taken column
  // (so pagination stays fast). syncDomainTldCountsFromVerifiedCache keeps that column
  // equal to what enrichPageTldCounts displays — MAX(zone tld_count, cache count) — and
  // runs on startup + after each CZDS/zone rebuild, so the order matches the numbers.

  // NULLS LAST lets SQLite use the index directly; expression-based sorts force a filesort
  const activeAuctionSortStream = ACTIVE_AUCTION_STREAM_SET.has(streamName);
  const nullsLastFields = ['expiry_date', 'drop_date', 'first_available_at', 'auction_end', 'auction_price', 'age_years', 'tlds_taken', 'wayback_snapshots', 'quality_score'];
  const orderClause = sortingByTakenIn
    // Fully checked rows always precede unresolved rows in either direction. Within
    // that trustworthy group, DESC means "taken first" and ASC means "not taken first".
    ? `(${takenInCheckedCountExpr}) DESC, (${takenInCountExpr}) ${dir}, discovered_at DESC, domain ASC`
    : sortingByTlds
    // Tiebreak direction follows the primary so idx_tlds_taken_domain (tlds_taken DESC,
    // domain) serves BOTH directions with no temp sort: DESC->domain ASC (forward scan),
    // ASC->domain DESC (backward scan). With a fixed 'domain ASC' the ASC sort could not
    // use the index and fell to a TEMP B-TREE = 7-23s; the matched tiebreak is ~77ms and
    // returns the SAME rows in the SAME tlds_taken order (NULLS LAST honored - verified
    // 0-count names first). The domain tiebreak within equal counts is arbitrary (only
    // needs to be deterministic for stable pagination), so flipping it for ASC is harmless.
    ? `tlds_taken ${dir} NULLS LAST, domain ${dir === 'DESC' ? 'ASC' : 'DESC'}`
    : sortBy === 'expiring_at' && activeAuctionSortStream
    ? `auction_end ${dir} NULLS LAST, domain ASC`
    : sortBy === 'expiring_at'
    ? `${expiringAtSql()} ${dir} NULLS LAST, domain ASC`
    : sortBy === 'auction_end'
    ? `auction_end ${dir} NULLS LAST, domain ASC`
    : nullsLastFields.includes(sortBy)
    ? `${sortBy} ${dir} NULLS LAST`
    : `${sortBy} ${dir}`;

  // Keyword search (q) and base-name suffix filters were forced down the dedupe
  // window-function path (ROW_NUMBER OVER PARTITION BY domain), which materializes
  // and sorts the ENTIRE match set before taking 50 rows — 10-18s cold for common
  // terms. They early-terminate beautifully on the plain ORDER BY discovered_at +
  // LIMIT path instead (idx_discovered walk stops at 50 matches → ~15ms for "ai").
  // Cross-stream domain duplicates are only ~0.28% of rows, and the default "all"
  // view already uses this same non-dedupe path, so this just makes search behave
  // like every other view. tryFastExpiringPage stays correctly disabled because
  // q/domainSuffix both set hasNonTldCountFilters.
  // takenIn USED to be excluded here, forcing it through the window-function dedupe —
  // which sorted the ENTIRE match set (millions of rows for a dense TLD like .com) and
  // took ~130s. Now that takenIn is an index-friendly correlated EXISTS it early-
  // terminates on the plain ORDER BY + LIMIT walk too, with JS page-dedupe handling the
  // rare cross-stream duplicate. So it joins the fast path like q/suffix.
  const canUseFastList = true;
  const isVirtualExpired = Boolean(expiredMatch);
  const isVirtualExpiring = Boolean(expiringMatch);
  // Expired is now a ~700k-row firehose; the ROW_NUMBER dedupe would materialize and
  // sort the whole set (6s+). Cross-stream dupes are ~0.04% here, so it takes the fast
  // plain-LIMIT path like every other large view (page query ~70ms on idx drop_date).
  const dedupeResults = !canUseFastList || isVirtualExpiring;

  const goDaddyCacheOpts = {
    stream: streamName,
    sortBy,
    sortDir: dir,
    pageNum,
    limitNum,
    dateWindow: appliedDateWindow,
    dateFilterIgnoredReason,
  };
  // When enabled, divert to the off-main-thread worker — but only when the synchronous
  // path would also serve from cache (canUse + cache file present), so the worker's
  // fallback is guaranteed to return a response and never strands the request.
  if (GODADDY_WORKER_ENABLED
      && canUseGoDaddyCacheForDomainRequest(req, streamName, sortBy)
      && getGoDaddyInventoryCacheMeta(streamName)) {
    serveGoDaddyViaWorker(req, res, goDaddyCacheOpts).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'godaddy-cache-unavailable' });
    });
    return;
  }
  const goDaddyCacheResponse = await buildGoDaddyCacheDomainsResponse(req, goDaddyCacheOpts);
  if (goDaddyCacheResponse) return res.json(goDaddyCacheResponse);

  // If client already knows the total (e.g. from stats), skip the COUNT scan.
  // Recent-expired virtual streams are deduped by domain because the same name can
  // arrive from both a discovery feed and a pending/delete source.
  // A non-positive knownTotal is never a valid optimization — counting an empty
  // set is already cheap. Treat <=0/NaN as "not provided" so a stale 0 (e.g. the
  // disabled-stats saved/unseen count fed back as knownTotal) can't override and
  // zero out the real total while rows still render. Otherwise canTrustKnownTotal
  // below would return total=0 for a view that actually has rows.
  const parsedKnownTotal = req.query.knownTotal != null ? parseInt(req.query.knownTotal, 10) : NaN;
  const knownTotal = Number.isFinite(parsedKnownTotal) && parsedKnownTotal > 0 ? parsedKnownTotal : null;
  const canUseExpiringKnownTotal = isVirtualExpiring &&
    !hasNonTldCountFilters &&
    !countTldClause &&
    knownTotal != null &&
    Number.isFinite(knownTotal) &&
    knownTotal > 0;
  // Expired is now a ~700k firehose; an exact COUNT scans every matching row (~3s
  // even index-assisted), so prefer the background-computed cached stats count and
  // the client's knownTotal, exactly like expiring. The fast COUNT(*) below is only
  // a cold-cache fallback.
  const canUseExpiredKnownTotal = isVirtualExpired &&
    !hasNonTldCountFilters &&
    !countTldClause &&
    knownTotal != null &&
    Number.isFinite(knownTotal) &&
    knownTotal > 0;
  const canTrustKnownTotal =
    (!isVirtualExpired || canUseExpiredKnownTotal) &&
    (!isVirtualExpiring || canUseExpiringKnownTotal);
  const cachedVirtualExpiringTotal = isVirtualExpiring && !hasNonTldCountFilters && !countTldClause
    ? getCachedStatsCount('expiring', virtualExpiringDays)
    : null;
  const cachedVirtualExpiredTotal = isVirtualExpired && !hasNonTldCountFilters && !countTldClause
    ? getCachedStatsCount('expired', virtualExpiredDays)
    : null;
  // Unfiltered "all" view: skip the ~7-9s exact COUNT(*) and serve the background
  // cached total (same number as the All-tab badge). Only when there are no filters,
  // no TLD clause, and it is not a virtual expired/expiring stream.
  const isAllView = !stream || stream === 'all';
  const cachedAllVisibleTotal = isAllView && !hasNonTldCountFilters && !countTldClause && !isVirtualExpired && !isVirtualExpiring
    ? getCachedAllVisibleTotal()
    : null;
  // Plain single-stream view (not all, not virtual): serve total from cached byStream.
  const cachedStreamTotal = !isAllView && stream && !isVirtualExpired && !isVirtualExpiring && !hasNonTldCountFilters && !countTldClause
    ? getCachedStreamTotal(stream)
    : null;
  // Declared here (ahead of the bounded-filter path below) so the tld-filtered expiring
  // count can mark itself capped.
  const effectiveCountCap = Math.max(limitNum, 1000);
  let totalCapped = false;
  let fastVirtualExpiringTotal = null;
  if (!canTrustKnownTotal && cachedVirtualExpiringTotal == null && isVirtualExpiring && !hasNonTldCountFilters) {
    if (countTldClause) {
      // tld-filtered expiring count: an exact COUNT over the deduped union is 4-13s for a
      // dense TLD (~367k .com rows). Probe with UNION ALL + an outer LIMIT first — it streams
      // and early-terminates at the cap (2757ms → 3ms). If it overflows the cap the TLD is
      // dense, so show "CAP+" (dups are irrelevant past the cap). Only when the probe stays
      // under the cap (a SPARSE TLD) do we pay the exact deduped count — fast there, and it
      // keeps the displayed total exactly right where the exact number actually matters.
      const probe = db.prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT domain FROM (${recentExpiringDomainUnionSql(virtualExpiringDays, countTldClause, true)})
          LIMIT ${effectiveCountCap + 1}
        )
      `).get(params).n;
      if (probe > effectiveCountCap) {
        totalCapped = true;
        fastVirtualExpiringTotal = effectiveCountCap;
      } else {
        fastVirtualExpiringTotal = db.prepare(`
          SELECT COUNT(*) AS n
          FROM (${recentExpiringDomainUnionSql(virtualExpiringDays, countTldClause)})
        `).get(params).n;
      }
    } else {
      fastVirtualExpiringTotal = db.prepare(`
        SELECT COUNT(*) AS n
        FROM (${recentExpiringDomainUnionSql(virtualExpiringDays, countTldClause)})
      `).get(params).n;
    }
  }
  // Bounded count for expensive filtered scans. An exact COUNT over the 700k+ firehose
  // with non-indexed filters (length / has_numbers / q / price ...) walks every matching
  // row — ~4s. Instead, stop at a cap: COUNT the first CAP+1 matches; if we hit the cap
  // the page just shows "CAP+" (totalCapped). The page itself early-terminates and is
  // already fast; this removes the only remaining cold-count stall. Never slower than an
  // exact count (sparse filters return the exact number, < CAP).
  // Cap the filtered count at the page size and count via the SAME ordered walk the
  // page uses, so it early-terminates at the same depth instead of full-scanning. An
  // unordered `LIMIT 10001` could not early-terminate for a JOINTLY-SPARSE filter combo
  // (e.g. minAge=10 + minTlds=5 matches only ~3.9k of 1.5M) → it walked the whole table
  // (~5-7s) just to total a number the page never needed. With ORDER BY ${orderClause}
  // + a limitNum cap it returns in ~0.5s (page depth) and shows "N+" — same speed as the
  // page, which is all a filtered browse needs.
  // (effectiveCountCap + totalCapped are declared above, before the tld-filtered expiring
  // count, which also uses them.)
  const runCountQuery = async (sql) => {
    if (DB_READ_WORKER_ENABLED) {
      const rows = await dbReadQuery(sql, params, 25_000, 'domains-page');
      return Number(rows?.[0]?.n) || 0;
    }
    return Number(db.prepare(sql).get(params)?.n) || 0;
  };
  const computeLiveTotal = async () => {
    if (cctldDriveTlds && !forcedIdxHint && !dedupeResults) {
      const n = await runCountQuery(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM domains INDEXED BY idx_base_name ${cctldDriveWhere} LIMIT ${effectiveCountCap + 1})`);
      if (n > effectiveCountCap) { totalCapped = true; return effectiveCountCap; }
      return n;
    }
    if (takenInWhere) {
      const n = await runCountQuery(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM (SELECT domain FROM domains ${forcedIdxHint} ${where} ORDER BY ${orderClause} LIMIT ${TAKENIN_SCAN_CAP}) WHERE ${takenInWhere} LIMIT ${effectiveCountCap + 1})`);
      if (n > effectiveCountCap) { totalCapped = true; return effectiveCountCap; }
      return n;
    }
    if (forcedIdxHint) {
      return runCountQuery(`SELECT COUNT(*) AS n FROM domains ${forcedIdxHint} ${where}`);
    }
    if (hasNonTldCountFilters || countTldClause) {
      const countOrder = (!ftsSearch && sortBy === 'discovered_at') ? `ORDER BY ${orderClause}` : '';
      const n = await runCountQuery(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM domains ${where} ${countOrder} LIMIT ${effectiveCountCap + 1})`);
      if (n > effectiveCountCap) { totalCapped = true; return effectiveCountCap; }
      return n;
    }
    return dedupeResults
      ? runCountQuery(`SELECT COUNT(DISTINCT domain) as n FROM domains ${where}`)
      : runCountQuery(`SELECT COUNT(*) as n FROM domains ${where}`);
  };
  let total;
  try {
    total = (canTrustKnownTotal && knownTotal != null && Number.isFinite(knownTotal))
      ? knownTotal
      : cachedVirtualExpiringTotal != null
        ? cachedVirtualExpiringTotal
        : cachedVirtualExpiredTotal != null
        ? cachedVirtualExpiredTotal
        : fastVirtualExpiringTotal != null
        ? fastVirtualExpiringTotal
        : cachedAllVisibleTotal != null
        ? cachedAllVisibleTotal
        : cachedStreamTotal != null
        ? cachedStreamTotal
        : await computeLiveTotal();
  } catch (err) {
    if (!res.headersSent) return res.status(503).json({
      error: 'catalog-query-busy',
      message: 'The bounded catalog count is busy. Retry shortly.',
      retryable: true,
      retryAfterMs: 2000,
      detail: String(err?.message || err).slice(0, 200),
    });
    return;
  }
  _mark('total');

  function tryFastExpiringPageSync() {
    if (!isVirtualExpiring || !canUseFastList || sortBy !== 'expiring_at' || dir !== 'ASC') return null;
    if (hasNonTldCountFilters) return null;
    // The fast path fetches at most 5000 soonest-expiring rows per segment (the fetchLimit
    // ceiling below) and serves a page from the merged+deduped set. It can therefore serve
    // any page whose last row index (offset+limit) fits within that ceiling; past it the
    // retry loop can't gather enough unique rows and returns null → slow union materialize.
    // Bounding on the actual ceiling (not an arbitrary pageNum>5) lets the common shallow
    // pages — e.g. pages 6–50 at the default limit 100 — keep the ~20ms fast path instead
    // of falling to the ~6s full-union sort. Deeper pages still fall back, as before.
    if (offset + limitNum > 5000) return null;

    const target = offset + limitNum;
    let fetchLimit = Math.min(5000, Math.max(250, target * 3));
    const nowIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
    const cutoffIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now','+${virtualExpiringDays || 90} days')`;
    const today = `date('now')`;
    const cutoffDate = `date('now','+${virtualExpiringDays || 90} days')`;
    // Per-TLD filter variants. A single `tld IN (a,b,c)` clause CANNOT stream the segment in
    // auction_end order off idx_stream_tld_auction_end — the IN splits the index into N
    // disjoint ranges, so SQLite materializes the whole match set into a TEMP B-TREE to sort
    // (~2.5s for .com,.io,.net). Running one `tld = @x` query PER tld keeps each on the
    // index-ordered fast path (~3ms); the JS merge below recombines + re-sorts them. Single
    // tld and no-tld stay one query each.
    const fastTldList = (tld && tld !== 'all') ? tld.split(',').map(t => t.trim()).filter(Boolean) : [];
    const tldVariants = fastTldList.length === 0 ? ['']
      : fastTldList.length === 1 ? [' AND tld = @tld']
      : fastTldList.map((_, i) => ` AND tld = @tld${i}`);
    const segments = [
      {
        expiringExpr: 'auction_end',
        priority: 0,
        where: `
          stream = 'godaddy-auction'
          AND auction_end IS NOT NULL
          AND auction_end > ${nowIso}
          AND auction_end <= ${cutoffIso}
        `,
      },
      {
        expiringExpr: 'auction_end',
        priority: 0,
        where: `
          stream = 'namecheap-auction'
          AND auction_end IS NOT NULL
          AND auction_end > ${nowIso}
          AND auction_end <= ${cutoffIso}
        `,
      },
      {
        expiringExpr: 'expiry_date',
        priority: 3,
        where: `
          stream = 'discovered'
          AND domain NOT IN (SELECT domain FROM domains WHERE stream = 'pending-delete')
          AND expiry_date IS NOT NULL
          AND expiry_date > ${nowIso}
          AND expiry_date <= ${cutoffIso}
        `,
      },
      {
        expiringExpr: 'expiry_date',
        priority: 0,
        where: `
          stream = 'pending-delete'
          AND expiry_date IS NOT NULL
          AND expiry_date > ${nowIso}
          AND expiry_date <= ${cutoffIso}
        `,
      },
      {
        expiringExpr: 'auction_end',
        priority: 0,
        where: `
          stream = 'pending-delete'
          AND expiry_date IS NULL
          AND auction_end IS NOT NULL
          AND auction_end > ${nowIso}
          AND auction_end <= ${cutoffIso}
        `,
      },
      {
        expiringExpr: 'drop_date',
        priority: 0,
        where: `
          stream = 'pending-delete'
          AND expiry_date IS NULL
          AND auction_end IS NULL
          AND drop_date IS NOT NULL
          AND date(drop_date) >= ${today}
          AND date(drop_date) <= ${cutoffDate}
        `,
      },
    ];

    for (let attempt = 0; attempt < 3; attempt++) {
      // One batch per (segment × tld variant) so each stays on the index-ordered walk.
      const batches = segments.flatMap(segment => tldVariants.map(tv => db.prepare(`
        SELECT domains.*, ${segment.expiringExpr} AS expiring_at, ${segment.priority} AS _priority
        FROM domains
        WHERE ${segment.where} ${tv}
        ORDER BY ${segment.expiringExpr} ASC, domain ASC, COALESCE(auction_price, 9999999) ASC, id ASC
        LIMIT ${fetchLimit}
      `).all(params)));
      const rows = batches.flat();
      rows.sort((a, b) => {
        const at = String(a.expiring_at || '');
        const bt = String(b.expiring_at || '');
        if (at !== bt) return at < bt ? -1 : 1;
        if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
        if (a._priority !== b._priority) return a._priority - b._priority;
        return (a.id || 0) - (b.id || 0);
      });

      const seenDomains = new Set();
      const uniqueRows = [];
      for (const row of rows) {
        if (seenDomains.has(row.domain)) continue;
        seenDomains.add(row.domain);
        uniqueRows.push(row);
        if (uniqueRows.length >= target) break;
      }

      const exhausted = batches.every(batch => batch.length < fetchLimit);
      if (uniqueRows.length >= target || exhausted) {
        return uniqueRows.slice(offset, offset + limitNum);
      }
      fetchLimit = Math.min(5000, fetchLimit * 2);
    }
    return null;
  }

  async function tryFastExpiringPage() {
    if (!isVirtualExpiring || !canUseFastList || sortBy !== 'expiring_at' || dir !== 'ASC') return null;
    if (hasNonTldCountFilters || offset + limitNum > 5000) return null;
    if (!DB_READ_WORKER_ENABLED) return tryFastExpiringPageSync();
    return dbReadQuery(null, {
      days: virtualExpiringDays || 90,
      offset,
      limit: limitNum,
      tld: tld || '',
      params,
    }, 30_000, 'domains-page', 'domains.fast-expiring');
  }

  // Everything after the page-row fetch (enrich + JS page-dedupe + build/cache/respond) is
  // identical regardless of HOW the rows were fetched, so it lives in this closure. The
  // synchronous branches call it inline; the heavy expiring branch awaits the off-main
  // worker then calls it — keeping the event loop free during the ~6-10s union sort.
  const finishPage = async (domains) => {
    if (takenInTlds.length) {
      domains = domains.map((row) => {
        const takenInEvidence = takenInTlds.map((target, index) => ({
          tld: target,
          status: Number(row[`__taken_in_${index}`]) === 1
            ? 'taken'
            : Number(row[`__taken_in_checked_${index}`]) === 1
              ? 'not_taken'
              : 'unknown',
        }));
        for (let index = 0; index < takenInTlds.length; index++) {
          delete row[`__taken_in_${index}`];
          delete row[`__taken_in_checked_${index}`];
        }
        return { ...row, taken_in_evidence: takenInEvidence };
      });
      const valid = domains.every(row => rowMatchesExplicitSiblingEvidence(row, {
        tlds: takenInTlds,
        mode: takenInMode,
        match: takenInMatch,
      }));
      if (!valid) throw new Error('sibling-evidence-mismatch');
    }
    _mark('rows');
    await enrichPageTldCountsOffMain(domains);
    _mark('enrich');
    if (goDaddyLiveRequest) overlayGoDaddyInventoryRows(domains);
    overlayLiveListings(domains); // practically-live bids/price from live_listing_cache

    // The fast (non-SQL-dedupe) path can surface the same domain twice on one page when
    // it exists in multiple streams (e.g. clubtv.io in both discovered + pending-delete) —
    // a visible duplicate row. The SQL window-function dedupe is far too slow on the big
    // views (700k+), so collapse duplicates on the returned page in JS instead (O(50),
    // negligible). Keeps the first occurrence, preserving sort order.
    if (!dedupeResults && Array.isArray(domains) && domains.length > 1) {
      const seenDomains = new Set();
      domains = domains.filter(row => {
        if (!row || row.domain == null) return true;
        if (seenDomains.has(row.domain)) return false;
        seenDomains.add(row.domain);
        return true;
      });
    }

    const result = {
      total,
      totalCapped,
      page: pageNum,
      limit: limitNum,
      limitApplied,
      hasMore: computeHasMore({ page: pageNum, limit: limitNum, total: totalCapped ? null : total, returned: domains.length }),
      sortApplied: { sortBy, sortDir: dir, coerced: false, requested: req.query.sortField || null },
      ignoredParams: ignoredQueryParams(req.query, domainsQueryReadParams),
      domains,
      siblingCoverage,
      expiredCoverage,
      inventoryHealth: streamForCache === 'namecheap-auction' ? namecheapInventoryHealth() : null,
      godaddyInventory: goDaddyLiveRequest ? goDaddyInventoryMeta() : null,
    };
    if (!goDaddyLiveRequest) setCached(cacheKey, result);
    _mark('done');
    if (_perf && _perf.marks.done > 1500) {
      console.warn(`[PERF] SLOW /api/domains ${_perf.marks.done}ms stream=${stream||'all'} | total@${_perf.marks.total} rows@${_perf.marks.rows} enrich@${_perf.marks.enrich} done@${_perf.marks.done}`);
    }
    res.json(result);
  };
  // Every branch below hands its rows here. A failure answers this request; it is never
  // left as an unhandled rejection, whichever branch started it.
  const finish = (domains) => finishPage(domains).catch((err) => {
    if (!res.headersSent) res.status(500).json({ error: String((err && err.message) || err) });
  });

  // Offload all catalog page SQL reads to the dedicated off-main read worker
  // whenever enabled so cold disk pages or heavy sorts never stall the HTTP
  // event loop or block /api/health.
  const offloadHeavyRead = DB_READ_WORKER_ENABLED && (isVirtualExpiring || isVirtualExpired || isAllView || Boolean(stream));
  const serveRows = (sql) => {
    if (offloadHeavyRead) {
      dbReadQuery(sql, params, 30_000, 'domains-page')
        .then(rows => finish(rows))
        .catch((err) => {
          // Never repeat a timed-out large read synchronously on the HTTP thread.
          // That former fallback converted one slow sort into an application-wide
          // stall/502 and could push the main isolate over its heap limit.
          if (!res.headersSent) res.status(503).json({
            error: 'catalog-query-busy',
            message: 'The bounded catalog read is busy. Retry shortly.',
            retryable: true,
            retryAfterMs: 2000,
            detail: String(err?.message || err).slice(0, 200),
          });
        });
    } else {
      finish(db.prepare(sql).all(params));
    }
  };

  // Out-of-range page short-circuit: a page whose first row is at or past the (exact) total
  // can only be empty, but the page query would still walk the whole result set to the huge
  // OFFSET to discover that — e.g. ?page=999999999 took 4.6s scanning all 700k via idx_discovered.
  // When the total is exact (not a bounded "N+" cap, where more rows may exist beyond it),
  // return the empty page immediately. Covers stale deep pages and agent probing.
  if (!totalCapped && Number.isFinite(total) && offset >= total) {
    return finish([]);
  }

  let fastExpiringRows;
  try {
    fastExpiringRows = await tryFastExpiringPage();
  } catch (err) {
    if (!res.headersSent) return res.status(503).json({
      error: 'catalog-query-busy',
      message: 'The bounded expiring-domain read is busy. Retry shortly.',
      retryable: true,
      retryAfterMs: 2000,
      detail: String(err?.message || err).slice(0, 200),
    });
    return;
  }
  if (fastExpiringRows) {
    return finish(fastExpiringRows);
  }
  if (!dedupeResults) {
    // ccTLD index-drive: JOIN the inverted cctld_taken_idx and let the planner drive from
    // the (small) set of base_names registered in the ccTLD, then sort the matched auction
    // rows. No 60k window, no per-row cache probe — ~30x faster and EXACT.
    if (cctldDriveTlds && !forcedIdxHint && !dedupeResults) {
      serveRows(`
        SELECT domains.*${takenInProjection}, ${expiringAtSql()} AS expiring_at
        FROM domains INDEXED BY idx_base_name ${cctldDriveWhere}
        ORDER BY ${orderClause}
        LIMIT ${limitNum} OFFSET ${offset}
      `);
      return;
    }
    if (takenInWhere) {
      // Bound the takenIn scan: take the newest TAKENIN_SCAN_CAP base rows, THEN apply the
      // takenIn EXISTS. A sparse TLD can no longer walk the whole table (which froze the
      // single-threaded server and 502'd everything, agents included).
      serveRows(`
        SELECT * FROM (
          SELECT domains.*${takenInProjection}, ${expiringAtSql()} AS expiring_at
          FROM domains ${forcedIdxHint} ${where}
          ORDER BY ${orderClause}
          LIMIT ${TAKENIN_SCAN_CAP}
        ) WHERE ${takenInWhere}
        ORDER BY ${orderClause}
        LIMIT ${limitNum} OFFSET ${offset}
      `);
      return;
    }
    const plainSql = `
        SELECT domains.*${takenInProjection}, ${expiringAtSql()} AS expiring_at
        FROM domains ${forcedIdxHint} ${where}
        ORDER BY ${orderClause}
        LIMIT ${limitNum} OFFSET ${offset}
      `;
    serveRows(plainSql);
    return;
  }

  // Deduplicate only for searches/filters where cross-stream duplicates are
  // likely enough to justify the expensive window function.
  const dedupeSource = isVirtualExpired && tld && tld !== 'all'
    ? 'domains d INDEXED BY idx_tld_available_quality'
    : 'domains d';
  const dedupeSql = `
      SELECT * FROM (
        SELECT d.*${takenInProjection}, ${expiringAtSql('d')} AS expiring_at, ROW_NUMBER() OVER (
          PARTITION BY domain
          ORDER BY
            CASE d.stream
              WHEN 'pending-delete' THEN 0
              WHEN 'just-dropped' THEN 1
              WHEN 'godaddy-closeout' THEN 2
              WHEN 'discovered' THEN 3
              ELSE 9
            END ASC,
            COALESCE(auction_price, 9999999) ASC,
            id ASC
        ) AS _rn
        FROM ${dedupeSource} ${where}${takenInWhere ? `${where ? ' AND' : ' WHERE'} (${takenInWhere})` : ''}
      ) WHERE _rn = 1 ORDER BY ${orderClause} LIMIT ${limitNum} OFFSET ${offset}
    `;
  serveRows(dedupeSql);
}

// ── AgentForge app-owned APIs ────────────────────────────────────────────────
app.get('/api/streams', async (_req, res) => {
  try {
    const reader = DB_READ_WORKER_ENABLED ? (sql => dbReadQuery(sql, {}, 20_000, 'interactive')) : null;
    const counts = await streamCountsAsync(db, reader);
    const known = await knownStreamsAsync(db, reader);
    const streams = Array.from(known).sort().map(stream => ({
      stream,
      total: counts.get(stream) || 0,
    }));
    res.json({ streams });
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

let _agentforgeStreamsCache = null;
const AGENTFORGE_STREAMS_CACHE_TTL_MS = 60_000;

app.get('/api/agentforge/streams', async (_req, res) => {
  try {
    if (_agentforgeStreamsCache && (Date.now() - _agentforgeStreamsCache.at) < AGENTFORGE_STREAMS_CACHE_TTL_MS) {
      return res.json(_agentforgeStreamsCache.payload);
    }
    const reader = DB_READ_WORKER_ENABLED ? (sql => dbReadQuery(sql, {}, 20_000, 'interactive')) : null;
    const [counts, known, scrapeRows] = await Promise.all([
      streamCountsAsync(db, reader),
      knownStreamsAsync(db, reader),
      DB_READ_WORKER_ENABLED
        ? dbReadQuery(
          `SELECT stream, ran_at, domains_found, domains_new, error FROM scrape_log ORDER BY ran_at DESC LIMIT 200`,
          {},
          10_000,
          'interactive',
        ).catch(() => [])
        : Promise.resolve([]),
    ]);
    const scrapeByStream = new Map();
    for (const s of scrapeRows) {
      if (s?.stream && !scrapeByStream.has(s.stream)) scrapeByStream.set(s.stream, s);
    }
    const providerSet = new Set(listLargeProviderStreams());
    const allStreams = new Set([...known, ...providerSet]);
    const streams = Array.from(allStreams).map(stream => {
      const closeout = isGoDaddyCloseoutStream(stream);
      const isProvider = providerSet.has(stream);
      const providerMeta = isProvider ? readLargeProviderSnapshotMeta(stream) : null;
      const providerHealth = isProvider ? largeProviderSnapshotHealth(stream) : null;
      const scrapeInfo = DB_READ_WORKER_ENABLED
        ? (scrapeByStream.get(stream) || null)
        : latestScrapeForStream(stream);
      const total = isProvider
        ? (Number(providerMeta?.count) || 0)
        : (Number(counts.get(stream)) || 0);
      const inventory = isProvider
        ? {
            ...(closeout ? closeoutInventoryMetadata() : { status: providerHealth?.current ? 'current active listing dataset' : (providerHealth?.status || 'unavailable') }),
            latestScrapeAt: providerMeta?.verifiedAt || providerMeta?.generatedAt || scrapeInfo?.ran_at || null,
            domainsFoundInLatestScrape: Number(providerMeta?.count) || scrapeInfo?.domains_found || 0,
            domainsNewInLatestScrape: scrapeInfo?.domains_new ?? 0,
            error: providerHealth?.lastFailure?.error || scrapeInfo?.error || null,
          }
        : (scrapeInfo ? {
            ...(closeout ? closeoutInventoryMetadata() : { status: 'current active listing dataset' }),
            latestScrapeAt: scrapeInfo.ran_at,
            domainsFoundInLatestScrape: scrapeInfo.domains_found,
            domainsNewInLatestScrape: scrapeInfo.domains_new,
            error: scrapeInfo.error || null,
          } : (closeout ? closeoutInventoryMetadata() : null));
      return {
        stream,
        category: agentStreamLabel(stream),
        total,
        minPrice: null,
        avgPrice: null,
        firstDate: null,
        lastDate: null,
        dateFieldMeaning: closeout
          ? closeoutInventoryMetadata().dateFieldMeaning
          : 'listing date range from auctionEnd, expiryDate, or dropDate',
        inventory,
        queryUrl: `/api/agentforge/domain-candidates?stream=${encodeURIComponent(stream)}&limit=100000`,
      };
    }).filter(entry => entry.total > 0 || providerSet.has(entry.stream))
      .sort((a, b) => (b.total - a.total) || a.stream.localeCompare(b.stream));

    const payload = {
      source: 'DomainScout stream inventory',
      generatedAt: new Date().toISOString(),
      streams,
      aliases: Object.fromEntries(AGENTFORGE_STREAM_ALIASES),
    };
    _agentforgeStreamsCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agentforge/domain-candidates', async (req, res) => {
  try {
    const requestedStream = normalizeAgentStream(req.query.stream || req.query.category || 'godaddy-auction', 'godaddy-auction');
    if (isGoDaddyInventoryStream(requestedStream)) {
      startGoDaddyRefreshWorker('agent-current-inventory');
      const inventoryHealth = goDaddyStreamHealth(requestedStream);
      if (!inventoryHealth.serveable) {
        return res.status(503).json({
          error: 'inventory-not-current',
          message: 'Agent access is fail-closed until a current validated snapshot is available.',
          stream: requestedStream,
          inventoryHealth,
        });
      }
    }
    if (isLargeProviderStream(requestedStream) && !isGoDaddyInventoryStream(requestedStream)) {
      const inventoryHealth = largeProviderSnapshotHealth(requestedStream);
      if (!inventoryHealth.serveable) {
        startProviderBoardRefresh(requestedStream, `${requestedStream}-agent-current-inventory`);
        return res.status(503).json({
          error: 'inventory-not-current',
          message: 'Agent access is fail-closed until a complete current provider snapshot is available.',
          stream: requestedStream,
          inventoryHealth,
          coverage: auctionInventoryCoverage(requestedStream),
        });
      }
    }
    // Bulk/stream mode: ?format=ndjson (or ?all=1) streams every matching
    // candidate as NDJSON with no review cap, so the agent can judge the full set.
    const fmt = String(req.query.format || '').toLowerCase();
    const wantsBulk = fmt === 'ndjson' || fmt === 'jsonl'
      || /^(1|true|yes|all)$/i.test(String(req.query.all || ''));
    const wantsCsv = /^(1|true|yes|compact|names?)$/i.test(String(req.query.compact || req.query.fields || ''));
    if (wantsBulk || wantsCsv) {
      await streamAgentDomainCandidates(req, res, { csv: wantsCsv && !wantsBulk });
      return;
    }
    const resp = await buildAgentDomainCandidatesResponse(req);
    const compactMode = /^(1|true|yes|compact|names?)$/i.test(String(req.query.compact || req.query.fields || ''));
    if (compactMode && Array.isArray(resp.candidates)) {
      // CSV keeps the full-inventory pull ~4x lighter than JSON. Inventory/meta
      // go in headers so the body is pure data the agent can stream-parse.
      res.set('X-DomainScout-Rows', String(resp.candidates.length));
      res.type('text/csv').send(compactCandidatesToCsv(resp.candidates));
      return;
    }
    res.json(resp);
  } catch (err) {
    if (res.headersSent) { res.destroy(err); return; }
    res.status(500).json({ error: err.message });
  }
});

// Compatibility endpoints for existing AgentForge prompts/runs.
app.get('/api/agentforge/domain-picks', async (req, res) => {
  try {
    res.json(await buildAgentDomainCandidatesResponse(req));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agentforge/godaddy-auction-picks', async (req, res) => {
  try {
    res.json(await buildAgentDomainCandidatesResponse(
      { query: { ...req.query, stream: 'godaddy-auction' } },
      { stream: 'godaddy-auction' }
    ));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/stats ──────────────────────────────────────────────────────────
// The saved badge, counted off the main thread and held for two seconds. The
// count is refreshed the moment a name is saved or unsaved (see PATCH below),
// so the badge does not lag; a read that fails keeps the stats snapshot's count.
const savedCount = require('./served-snapshot').createServedSnapshot({
  build: async () => ({ n: Number((await dbReadQuery('SELECT COUNT(*) AS n FROM domains WHERE saved = 1', [], 5000, 'interactive'))[0]?.n) || 0 }),
  freshMs: 2000,
  retryMs: 2000,
});

app.get('/api/stats', async (req, res) => {
  const cached = getPersistentCache('stats');
  if (cached) {
    const statsAgeMs = persistentCacheAgeMs(cached.updatedAt);
    const stale = statsAgeMs > STATS_CACHE_TTL;
    if (stale && STATS_REFRESH_ENABLED) refreshStatsCache({ force: true });
    // Saved is a curated watchlist the user toggles interactively, and it's a cheap
    // indexed COUNT — serve it fresh so the badge never lags behind the cached
    // snapshot (which froze at 0 while names were saved, esp. with refresh disabled).
    let savedNow = cached.value?.saved;
    try { savedNow = (await savedCount.read()).n; } catch { /* keep cached */ }
    return res.json({
      ...overlayLargeProviderStats(cached.value),
      saved: savedNow,
      cached: true,
      stale,
      statsUpdatedAt: cached.updatedAt,
    });
  }

  // A cold stats cache used to run buildStats() synchronously in the web process.
  // On a production-sized database that blocks every auction/filter request behind a
  // sidebar badge calculation. Return a safe warming snapshot immediately and let the
  // existing child process publish the durable cache; the next periodic UI poll picks
  // it up without ever monopolizing the request loop.
  if (STATS_REFRESH_ENABLED) refreshStatsCache({ force: true });
  res.json({
    ...overlayLargeProviderStats(emptyStatsSnapshot()),
    cached: false,
    stale: true,
    warming: STATS_REFRESH_ENABLED,
    statsUpdatedAt: null,
  });
});

// ── PATCH /api/domains/:id ──────────────────────────────────────────────────
app.patch('/api/domains/:id', (req, res) => {
  const { seen, saved, skipped, notes } = req.body;
  const updates = [];
  const params = { id: req.params.id };

  if (seen !== undefined) { updates.push('seen = @seen'); params.seen = seen ? 1 : 0; }
  if (saved !== undefined) { updates.push('saved = @saved'); params.saved = saved ? 1 : 0; }
  if (skipped !== undefined) { updates.push('skipped = @skipped'); params.skipped = skipped ? 1 : 0; }
  if (notes !== undefined) { updates.push('notes = @notes'); params.notes = notes; }

  if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

  const info = db.prepare(`UPDATE domains SET ${updates.join(', ')} WHERE id = @id`).run(params);
  if (saved !== undefined) savedCount.refresh().catch(() => {});
  // Invalidate the 5-min queryCache so the mutated saved/seen/skipped/notes flag is
  // reflected on the very next fetch (incl. a page reload). Without this, a cached
  // /api/domains response keeps the stale per-row flag until its TTL expires — a saved
  // domain renders as unsaved, a skipped one reappears, etc. Only bust when a row
  // actually changed (no-op PATCH on an unknown id shouldn't nuke a warm cache).
  if (info.changes > 0) bustCache();
  res.json({ ok: true });
});

// ── DELETE /api/domains/:id ─────────────────────────────────────────────────
app.delete('/api/domains/:id', (req, res) => {
  const info = db.prepare('DELETE FROM domains WHERE id = ?').run(req.params.id);
  if (info.changes > 0) bustCache();
  res.json({ ok: true });
});

// ── POST /api/scrape ────────────────────────────────────────────────────────
app.post('/api/scrape', (req, res) => {
  const result = startScrapeWorker('manual', { includeCZDS: false });
  res.json({
    ...result,
    message: result.ok ? 'Scrape started in background' : result.message,
  });
});

// Practically-live bids/price for a set of domains (the rows the user is viewing).
// Fetches through the warmed browser NOW, persists to live_listing_cache, returns the
// fresh values keyed by domain so the UI can update cells in place.
app.post('/api/live-listings', async (req, res) => {
  try {
    const domainsIn = Array.isArray(req.body?.domains) ? req.body.domains : [];
    const wanted = [...new Set(domainsIn.map(d => String(d || '').trim().toLowerCase()).filter(Boolean))].slice(0, 120);
    if (!wanted.length) return res.json({ ok: true, results: {}, status: liveListings.status() });
    const r = await refreshLiveForDomains(wanted);
    if (!r.ok) return res.json({ ok: false, unavailable: r.unavailable || 'unavailable', results: {}, status: liveListings.status() });
    const byDomain = {};
    for (const x of r.results) if (x.domain) byDomain[x.domain.toLowerCase()] = x;
    res.json({ ok: true, results: byDomain, status: liveListings.status() });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

app.get('/api/live-listings/status', (_req, res) => res.json(liveListings.status()));

function parseScopedTlds(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  return [...new Set(
    raw
      .map(tld => String(tld || '').trim().toLowerCase())
      .filter(Boolean)
      .map(tld => tld.startsWith('.') ? tld : `.${tld}`)
  )];
}

function scopedCooldowns(cooldowns, tlds) {
  const scoped = parseScopedTlds(tlds);
  if (!scoped.length) return cooldowns || {};
  return Object.fromEntries(
    scoped
      .filter(tld => cooldowns?.[tld])
      .map(tld => [tld, cooldowns[tld]])
  );
}

// ── POST /api/expired-availability-refresh ─────────────────────────────────
// Confirms due dropped/expired domains as registerable via RDAP + DNS.
// The due-names preview reads the expired tables (9s on a cold disk, named by the
// stall watch), so it runs as a database job and the handler awaits it.
app.post('/api/expired-availability-refresh', (req, res, next) => { refreshExpiredAvailability(req, res).catch(next); });
async function refreshExpiredAvailability(req, res) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const options = {};
  if (body.tlds || body.tld) {
    options.tlds = body.tlds || body.tld;
  }
  if (body.limit) {
    const limit = parseInt(body.limit, 10);
    if (Number.isFinite(limit) && limit > 0) options.limit = Math.min(5000, limit);
  }
  const scopedTlds = parseScopedTlds(options.tlds);
  const registrarAvailability = getRegistrarAvailabilityConfig();
  if (!registrarAvailability.configured && scopedTlds.length) {
    const registrarRequired = new Set(
      (registrarAvailability.registrarRequiredAvailableTlds || [])
        .map(tld => String(tld || '').toLowerCase())
    );
    const blockedTlds = scopedTlds.filter(tld => registrarRequired.has(tld));
    if (blockedTlds.length) {
      return res.status(409).json({
        ok: false,
        error: `Registrar credentials required before refreshing ${blockedTlds.join(', ')}`,
        blockedTlds,
        missingOrBlankEnv: registrarAvailability.missingOrBlankEnv || [],
      });
    }
  }

  let duePreview = null;
  if (!readActiveExpiredAvailabilityLock() && !readActiveScrapeLock()) {
    try {
      const allCooldowns = getAvailabilityCooldowns();
      const cooldowns = scopedCooldowns(allCooldowns, scopedTlds);
      const previewJob = await require('./db-jobs').runDbJob('availability-preview', { args: options, timeoutMs: 120000 });
      if (!previewJob.ok) throw new Error(previewJob.error || 'availability preview failed');
      if (!Array.isArray(previewJob.result)) throw new Error('availability preview returned an invalid result');
      const previewRows = previewJob.result;
      const previewLimit = options.limit || null;
      duePreview = {
        limit: previewLimit,
        count: previewRows.length,
        saturated: previewLimit != null ? previewRows.length >= previewLimit : false,
        cooldowns,
        ...summarizeCandidateRows(previewRows),
      };
      if (previewRows.length === 0) {
        const pausedScopedTlds = scopedTlds.length
          ? scopedTlds.filter(tld => cooldowns[tld])
          : Object.keys(cooldowns);
        const pausedUntil = pausedScopedTlds
          .map(tld => cooldowns[tld]?.until)
          .filter(Boolean)
          .sort()[0] || null;
        return res.json({
          ok: true,
          started: false,
          noop: true,
          scopedTlds,
          limit: options.limit || null,
          duePreview,
          message: pausedScopedTlds.length
            ? `Expired availability refresh is paused for ${pausedScopedTlds.join(', ')} by registry cooldown${pausedUntil ? ` until ${pausedUntil}` : ''}`
            : scopedTlds.length
            ? `No due expired availability candidates for ${scopedTlds.join(', ')}`
            : 'No due expired availability candidates',
        });
      }
    } catch (err) {
      duePreview = {
        error: err.message || String(err),
      };
    }
  }

  const reason = scopedTlds.length
    ? `manual-${scopedTlds.join(',')}`
    : 'manual';
  const result = startExpiredAvailabilityWorker(reason, options);
  res.json({
    ...result,
    scopedTlds,
    limit: options.limit || null,
    duePreview,
    message: result.ok
      ? 'Expired availability refresh started in background'
      : result.message,
  });
}

app.get('/api/expired-availability-refresh', (_req, res) => {
  res.json({
    running: !!readActiveExpiredAvailabilityLock(),
    active: readActiveExpiredAvailabilityLock(),
  });
});

app.get('/api/dropped-feed-sync', (_req, res) => {
  res.json({
    provider: 'whoisfreaks',
    configured: DROP_FEED_CONFIGURED,
    enabled: DROP_FEED_ENABLED,
    schedule: DROP_FEED_CRON,
    tlds: DROP_FEED_TLDS,
    active: readActiveDropFeedLock(),
    sourceStatus: getDropSourceStatus(WHOISFREAKS_SOURCE),
    missingOrBlankEnv: DROP_FEED_CONFIGURED ? [] : ['WHOISFREAKS_API_KEY'],
  });
});

app.post('/api/dropped-feed-sync', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = startDroppedFeedSync('manual', {
    days: Math.min(90, Math.max(1, parseInt(body.days, 10) || 14)),
    tlds: parseScopedTlds(body.tlds || body.tld || DROP_FEED_TLDS),
    force: body.force === true,
  });
  if (!result.ok) return res.status(result.running ? 409 : 503).json(result);
  res.json(result);
});

app.get('/api/expired-availability-backlog', async (req, res) => {
  const force = req.query.force === '1';
  const scopedTlds = parseScopedTlds(req.query.tlds || req.query.tld);
  if (scopedTlds.length) {
    const started = Date.now();
    try {
      const estimate = {
        ...(await availabilityBacklogOffMain({ tlds: scopedTlds })),
        computedAt: new Date().toISOString(),
      };
      return res.json({
        ...estimate,
        cached: false,
        scopedTlds,
        ageMs: 0,
        maxAgeMs: 0,
        elapsedMs: Date.now() - started,
      });
    } catch (err) {
      return res.status(500).json({
        error: err.message || String(err),
        cached: false,
        scopedTlds,
      });
    }
  }
  const maxAgeMs = getExpiredBacklogCacheMaxAgeMs(req.query.maxAgeMs);
  const signature = getAvailabilityBacklogSignature();
  const cached = getPersistentCache('expired-availability-backlog');
  const cachedAgeMs = cached ? persistentCacheAgeMs(cached.updatedAt) : Infinity;
  if (
    !force &&
    cached &&
    isExpiredBacklogCacheShapeCurrent(cached.value) &&
    cached.value?.signature === signature &&
    cachedAgeMs <= maxAgeMs
  ) {
    return res.json({
      ...withFreshAvailabilityCooldowns(cached.value),
      cached: true,
      cachedAt: cached.updatedAt,
      ageMs: cachedAgeMs,
      maxAgeMs,
    });
  }

  const started = Date.now();
  try {
    const estimate = {
      ...(await availabilityBacklogOffMain()),
      computedAt: new Date().toISOString(),
    };
    setPersistentCache('expired-availability-backlog', estimate);
    expiredAvailabilityStatusCache = null;
    res.json({
      ...estimate,
      cached: false,
      ageMs: 0,
      maxAgeMs,
      elapsedMs: Date.now() - started,
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || String(err),
      cached: false,
    });
  }
});

app.get('/api/expired-dogfood', (_req, res) => {
  res.json(getExpiredDogfoodStatus());
});

app.post('/api/expired-dogfood', (_req, res) => {
  const result = startExpiredDogfood('manual');
  if (!result.ok) {
    return res.status(result.running ? 409 : 503).json({
      ...result,
      status: getExpiredDogfoodStatus(),
      message: result.disabled
        ? 'Expired dogfood is disabled'
        : 'Expired dogfood is already running',
    });
  }
  res.json({
    ...result,
    status: getExpiredDogfoodStatus(),
    message: 'Expired dogfood started in background',
  });
});

// ── POST /api/godaddy-refresh ───────────────────────────────────────────────
// Lightweight live refresh for GoDaddy price/bid/end fields only.
app.post('/api/godaddy-refresh', (req, res) => {
  const result = startGoDaddyRefreshWorker('manual-live-refresh', { force: true });
  res.json({
    ...result,
    message: result.started ? 'GoDaddy live inventory refresh started' : 'GoDaddy live inventory already fresh',
  });
});

app.get('/api/godaddy-refresh', (_req, res) => {
  res.json({
    running: !!readActiveGoDaddyRefreshLock(),
    refreshMaxAgeMs: GODADDY_REFRESH_MAX_AGE_MS,
    serveMaxAgeMs: GODADDY_SERVE_MAX_AGE_MS,
    inventory: goDaddyInventoryMeta(),
    queryIndex: goDaddyQueryReadiness(),
  });
});

app.get('/api/namecheap-inventory', (_req, res) => {
  const inventory = namecheapInventoryHealth();
  const active = readActiveRefreshLane('namecheap-auction');
  const running = Boolean(active);
  if (!inventory.current && !running) {
    startScrapeWorker('namecheap-health-current-inventory', { namecheapOnly: true });
  }
  res.json({
    venue: 'namecheap',
    stream: 'namecheap-auction',
    running,
    coverage: auctionInventoryCoverage('namecheap-auction'),
    inventory,
  });
});

app.get('/api/dynadot-inventory', (_req, res) => {
  const inventory = largeProviderSnapshotHealth('dynadot-auction');
  const running = Boolean(readActiveRefreshLane('dynadot-auction'));
  if (!inventory.current && !running && dynadotBoardConfigured()) {
    startScrapeWorker('dynadot-health-current-inventory', { dynadotOnly: true });
  }
  res.json({
    venue: 'dynadot',
    stream: 'dynadot-auction',
    running,
    coverage: auctionInventoryCoverage('dynadot-auction'),
    inventory,
  });
});

app.get('/api/dropcatch-inventory', (_req, res) => {
  const inventory = largeProviderSnapshotHealth('dropcatch-auction');
  const running = Boolean(readActiveRefreshLane('dropcatch-auction'));
  if (!inventory.current && !running) {
    startScrapeWorker('dropcatch-health-current-inventory', { dropcatchOnly: true });
  }
  res.json({
    venue: 'dropcatch',
    stream: 'dropcatch-auction',
    running,
    coverage: auctionInventoryCoverage('dropcatch-auction'),
    inventory,
  });
});

app.get('/api/pending-delete-inventory', (_req, res) => {
  const inventory = largeProviderSnapshotHealth('pending-delete-drops');
  const running = Boolean(readActiveRefreshLane('pending-delete-drops'));
  if (!inventory.current && !running) {
    startScrapeWorker('pending-delete-health-current-inventory', { pendingDeleteOnly: true });
  }
  res.json({
    venue: 'pending-delete-drops',
    stream: 'pending-delete-drops',
    running,
    coverage: auctionInventoryCoverage('pending-delete-drops'),
    inventory,
  });
});

app.get('/api/tld-accuracy-status', (_req, res) => {
  const universe = getSupportedTldUniverse();
  // Per-stream whole-root receipt coverage. Snapshot-only streams (godaddy-closeout)
  // never enter `domains`, so they are counted from their immutable snapshot index and
  // deduped against any `domains` rows for the same stream. `universe.indexedTlds`/
  // `dnsTlds` reflect zone truth (zone-truth.completeTldSet) so the zone/DNS split is
  // verifiable in prod.
  let status;
  try {
    status = buildTldAccuracyStatus({
      database: db,
      universe,
      zoneTruth: getZoneTruth(),
      readSnapshotIndex: readGoDaddyInventoryIndex,
      releaseSnapshotIndex: require('./large-provider-snapshot').releaseLargeProviderSnapshotIndex,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  res.json({
    running: !!readActiveTldAccuracyLock(),
    allCount: universe.count,
    universe,
    scope: 'all-streams',
    total: status.total,
    verified: status.verified,
    remaining: status.remaining,
    streams: status.streams,
    snapshotErrors: status.snapshotErrors,
    zoneTruth: status.zoneTruth,
    lock: readActiveTldAccuracyLock(),
  });
});

// ── GET /api/scrape-log ─────────────────────────────────────────────────────
app.get('/api/scrape-log', (req, res) => {
  const rows = db.prepare('SELECT * FROM scrape_log ORDER BY ran_at DESC LIMIT 50').all();
  res.json(rows);
});

// ── GET /api/tlds-check?baseName=botfuel ────────────────────────────────────
// On-demand TLD coverage check — runs DNS NS lookups across all ~160 TLDs,
// returns which are taken, updates tlds_taken in the DB for this base name.
app.get('/api/tlds-check', async (req, res) => {
  const raw = normalizeBaseNameInput(req.query.baseName || req.query.domain || '');
  if (!raw || !/^[a-z0-9-]+$/.test(raw)) {
    return res.status(400).json({ error: 'Invalid baseName' });
  }
  try {
    res.json(await runHybridTldCheck(raw, { force: !!req.query.force }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Sedo keyword search ──────────────────────────────────────────────────────
// Searches Sedo's marketplace for domains containing a keyword.
// Returns an array of { base_name, com: {price, url}|null, ai: {price, url}|null }
async function searchSedoKeyword(keyword, mode = 'prefix') {
  const partnerId = process.env.SEDO_PARTNER_ID;
  const signKey   = process.env.SEDO_SIGN_KEY;
  if (!partnerId || !signKey) return { results: [], configured: false };

  const axios = require('axios');
  const cheerio = require('cheerio');
  const allResults = {};   // base_name → { com, ai }

  // Search .com and .ai (the two TLDs we care about for this tool)
  const extensions = ['.com', '.ai', '.io', '.net', '.org', '.app', '.dev'];

  for (const ext of extensions) {
    let offset = 0;
    const loadsize = 200;

    // One page per TLD (Sedo can be slow — keep it targeted)
    const soap = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://sedo.com/namespaces/">
  <SOAP-ENV:Header>
    <ns1:Security>
      <ns1:UserAuth>
        <ns1:partnerid>${partnerId}</ns1:partnerid>
        <ns1:signkey>${signKey}</ns1:signkey>
      </ns1:UserAuth>
    </ns1:Security>
  </SOAP-ENV:Header>
  <SOAP-ENV:Body>
    <ns1:DomainSearch>
      <ns1:keyword>${keyword}</ns1:keyword>
      <ns1:minimum_price>0</ns1:minimum_price>
      <ns1:maximum_price>10000000</ns1:maximum_price>
      <ns1:available_extensions>${ext}</ns1:available_extensions>
      <ns1:language>us</ns1:language>
      <ns1:sortby>domainalph</ns1:sortby>
      <ns1:offset>${offset}</ns1:offset>
      <ns1:loadsize>${loadsize}</ns1:loadsize>
    </ns1:DomainSearch>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

    try {
      const resp = await axios.post('https://api.sedo.com/api/v1/', soap, {
        headers: { 'Content-Type': 'text/xml; charset=UTF-8', 'SOAPAction': 'DomainSearch' },
        timeout: 20000,
      });
      const $ = cheerio.load(resp.data, { xmlMode: true });
      $('domain').each((_, el) => {
        const domainText = $(el).find('domainname').text().toLowerCase().trim();
        if (!domainText) return;
        const dotIdx = domainText.lastIndexOf('.');
        if (dotIdx < 0) return;
        const baseName = domainText.slice(0, dotIdx);
        const tld = domainText.slice(dotIdx);
        const cleanKeyword = keyword.toLowerCase();
        const matches = mode === 'suffix'
          ? baseName.endsWith(cleanKeyword)
          : mode === 'contains'
            ? baseName.includes(cleanKeyword)
            : baseName.startsWith(cleanKeyword);
        if (!matches) return;
        if (!allResults[baseName]) allResults[baseName] = { com: null, ai: null };
        const price = parseFloat($(el).find('price').text()) || null;
        const url = $(el).find('domainlink').text().trim() || `https://sedo.com/search/details/?domain=${domainText}`;
        const info = { exists: true, price, url, stream: 'marketplace', source: 'Sedo' };
        if (tld === '.com') allResults[baseName].com = info;
        else if (tld === '.ai') allResults[baseName].ai = info;
      });
    } catch (_) { /* skip failed TLD */ }

    await new Promise(r => setTimeout(r, 400));
  }

  return { results: allResults, configured: true };
}

function parseResearchTerms(raw) {
  return [...new Set(
    String(raw || '')
      .toLowerCase()
      .split(/[^a-z0-9-]+/)
      .map(t => t.trim())
      .filter(t => t.length >= 2 && t !== 'or' && t !== 'and')
  )].slice(0, 6);
}

function nextPrefix(s) {
  if (!s) return '\uffff';
  const chars = s.split('');
  chars[chars.length - 1] = String.fromCharCode(chars[chars.length - 1].charCodeAt(0) + 1);
  return chars.join('');
}

function getCachedTldCheck(baseName) {
  const row = db.prepare(`
    SELECT base_name, count, taken_json, all_count, source, checked_at
    FROM tld_check_cache
    WHERE base_name = ?
  `).get(baseName);
  if (!row) return null;
  let taken = [];
  try { taken = JSON.parse(row.taken_json) || []; } catch (_) {}
  return {
    baseName: row.base_name,
    count: row.count,
    taken,
    allCount: row.all_count,
    source: row.source || 'cache',
    checkedAt: row.checked_at,
  };
}

const researchHydrationQueue = new Set();
const researchReceiptQueueMemo = new Map();
const RESEARCH_RECEIPT_QUEUE_MAX = Math.max(0, parseInt(process.env.DOMAINSCOUT_RESEARCH_RECEIPT_QUEUE_MAX || '250', 10));
function queueReceiptsForRows(rows, { band = -800000, max = RESEARCH_RECEIPT_QUEUE_MAX, label = 'Research', defer = false } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const candidates = rows
    .filter(row => row.tlds_verified !== true && (row.base_name || domainBaseName(row.domain)))
    .map(row => row.base_name || domainBaseName(row.domain))
    .slice(0, max);
  const now = Date.now();
  if (researchReceiptQueueMemo.size > 20000) {
    for (const [base, ts] of researchReceiptQueueMemo) {
      if (now - ts >= 10 * 60_000) researchReceiptQueueMemo.delete(base);
    }
  }
  const batch = [];
  candidates.forEach((base, i) => {
    const lastEnqueued = researchReceiptQueueMemo.get(base) || 0;
    if (now - lastEnqueued < 10 * 60_000) return;
    researchReceiptQueueMemo.set(base, now);
    batch.push({ baseName: base, ord: band + i }); // research band: -800000 + i
  });
  if (batch.length === 0) return 0;

  const flushBatch = (nonBlocking) => {
    try {
      if (nonBlocking) db.pragma('busy_timeout = 25');
      return enqueueNameverseRefreshBatch(db, batch);
    } catch (err) {
      if (nonBlocking && /busy|locked/i.test(String(err && err.message))) {
        for (const item of batch) researchReceiptQueueMemo.delete(item.baseName);
        return 0;
      }
      console.warn(`[${label}] receipt enqueue failed:`, err.message);
      return 0;
    } finally {
      if (nonBlocking) {
        try { db.pragma('busy_timeout = 15000'); } catch (_) {}
      }
    }
  };

  if (defer) {
    setImmediate(() => flushBatch(true));
    return batch.length;
  }
  return flushBatch(false);
}
function queueResearchHydration(baseName) {
  const cleanBase = normalizeBaseNameInput(baseName);
  if (!cleanBase || researchHydrationQueue.has(cleanBase)) return false;
  researchHydrationQueue.add(cleanBase);
  setImmediate(async () => {
    try {
      await runHybridTldCheck(cleanBase);
    } catch (err) {
      console.warn(`[Research] background hydration failed for ${cleanBase}:`, err.message);
    } finally {
      researchHydrationQueue.delete(cleanBase);
    }
  });
  return true;
}

async function runHybridTldCheck(baseName, { force = false } = {}) {
  const cleanBase = normalizeBaseNameInput(baseName);
  if (!cleanBase) throw new Error('baseName required');
  const universe = getSupportedTldUniverse();
  const row = db.prepare('SELECT * FROM tld_check_cache WHERE base_name = ?').get(cleanBase);
  const projection = projectCoverageReceipt(row, universe);
  const progress = projection.verified ? null : readPositiveProgressReceipts(db, [cleanBase], universe).get(cleanBase) || null;
  if (force || !projection.verified) enqueueNameverseRefresh(db, cleanBase, -1000000);
  return {
    baseName: cleanBase,
    count: projection.extensions,
    lowerBound: projection.extensionsLowerBound,
    label: projection.extensionsLabel,
    taken: projection.receipt?.positives?.map(item => item.tld) || [],
    confirmedTaken: progress?.confirmedTaken || [],
    progress,
    coverage: projection.receipt,
    status: projection.receipt?.status || 'partial',
    queued: force || !projection.verified,
    tldUniverse: universe,
  };
}

// ── GET /api/name-research ──────────────────────────────────────────────────
// Returns unique base names matching a prefix, sorted by tlds_taken DESC NULLS LAST.
// Sources: zone index (pre-built from CZDS files) + internal DB + Sedo (if configured).
// Partner words (X in X+labs) and target availability: server/name-partners.js
let namePartnersResolver = null;
require('./name-partners').registerNamePartnersRoutes(app, {
  getZoneTruth,
  getResolver: () => {
    if (!namePartnersResolver) namePartnersResolver = require('./authoritative-dns').createAuthoritativeResolver({ database: db });
    return namePartnersResolver;
  },
});

app.get('/api/name-research', async (req, res) => {
  try {
  const prefix = req.query.prefix ?? req.query.term ?? '';
  const rawMode = String(req.query.mode || 'prefix').toLowerCase();
  const modeAliases = {
    start: 'prefix',
    starts: 'prefix',
    startswith: 'prefix',
    prefix: 'prefix',
    contains: 'contains',
    contain: 'contains',
    suffix: 'suffix',
    ends: 'suffix',
    endswith: 'suffix',
  };
  const searchMode = modeAliases[rawMode] || 'prefix';
  const includeMarket = ['1', 'true', 'yes'].includes(String(req.query.market || req.query.includeMarket || req.query.sedo || '').toLowerCase());
  const includeTldLists = ['1', 'true', 'yes'].includes(String(req.query.tldLists || req.query.includeTldLists || '').toLowerCase());
  const terms = parseResearchTerms(prefix);
  if (!terms.length) {
    return res.status(400).json({ error: 'enter at least one term with 2+ characters' });
  }
  // dotDB-parity query model (position any/beginning/end/shuffle, multi-keyword
  // in-order matching, exclude list, digits/hyphens/idn/length/extension
  // filters). Superset of the legacy prefix/mode/term params above; the
  // legacy candidate-gathering path below only branches on it when an
  // advanced feature was actually requested, so old callers see byte-identical
  // behavior.
  const researchQuery = parseResearchQuery(req.query);
  if (researchQuery.error) {
    return res.status(researchQuery.status || 400).json({ error: researchQuery.error });
  }
  const advancedResearchRequested = researchQuery.multi
    || researchQuery.exclude.length > 0
    || researchQuery.position === 'shuffle'
    || researchQuery.filters.digits !== 'any'
    || researchQuery.filters.hyphens !== 'any'
    || researchQuery.filters.idn !== 'any'
    || researchQuery.filters.minLength != null
    || researchQuery.filters.maxLength != null
    || researchQuery.filters.extensions.length > 0;
  const pageRequest = boundedRankedPageRequest({
    offset: req.query.offset,
    limit: req.query.pageSize || req.query.resultLimit || req.query.limit,
  }, {
    maxLimit: req.query.pageSize == null ? 5000 : 500,
  });
  const { offset, limit: resultLimit } = pageRequest;
  // Each ranked source only needs enough candidates to prove the requested
  // page. This preserves deterministic paging without hydrating thousands of
  // rows that the browser cannot display yet.
  const candidateLimit = Math.min(5000, offset + resultLimit);

  // ── Marketplace search is intentionally opt-in ────────────────────────────
  // The research view's critical path is the local zone/cache index. Sedo is
  // network-bound and can add seconds to every query, so only run it when the
  // caller explicitly asks for marketplace enrichment.
  const sedoPromise = includeMarket
    ? Promise.all(terms.map(term => searchSedoKeyword(term, searchMode)))
    : Promise.resolve([]);

  const zoneTruth = getZoneTruth();
  // The model-aware SQL path (buildModelWhere) only exists on the
  // universe-summary handle (server/universe-summary.js); the legacy
  // zone-indexer query()/count() do not understand opts.model, so advanced
  // features silently degrade to the legacy prefix/contains/suffix terms
  // when that source isn't active (rather than throwing on a real request).
  const useResearchModelQuery = advancedResearchRequested && zoneTruth.source === 'universe-summary';
  const responseNotes = researchQuery.notes.slice();
  if (advancedResearchRequested && !useResearchModelQuery) {
    responseNotes.push('advanced search (multi-keyword, shuffle, exclude, or filters) requires the universe-summary zone source; falling back to legacy prefix/contains/suffix matching');
  }
  // ── Zone index query — full universe ──
  const zoneRows = [];
  if (useResearchModelQuery) {
    zoneRows.push(...zoneTruth.query(null, null, {
      includeTldList: includeTldLists,
      limit: candidateLimit,
      model: researchQuery,
    }));
  } else {
    for (const term of terms) {
      zoneRows.push(...zoneTruth.query(term, searchMode, {
        includeTldList: includeTldLists,
        limit: candidateLimit,
      }));
    }
  }

  // Build resultMap from zone index first (most comprehensive tld_count source)
  const resultMap = {};
  for (const row of zoneRows) {
    const tldList = row.tld_list ? row.tld_list.split(',').sort() : undefined;
    resultMap[row.base_name] = {
      base_name:  row.base_name,
      tlds_taken: row.tld_count,
      tld_list:   tldList,
      com: null,
      ai:  null,
    };
  }

  const mergeTldCoverage = (baseName, tldCount, tldList = []) => {
    const incoming = [...new Set(tldList || [])].sort();
    if (!resultMap[baseName]) {
      resultMap[baseName] = {
        base_name: baseName,
        tlds_taken: incoming.length || tldCount || null,
        tld_list: incoming,
        com: null,
        ai: null,
      };
      return;
    }
    const existing = resultMap[baseName].tld_list || [];
    const merged = [...new Set([...existing, ...incoming])].sort();
    if (merged.length) resultMap[baseName].tld_list = merged;
    resultMap[baseName].tlds_taken = Math.max(
      resultMap[baseName].tlds_taken || 0,
      tldCount || 0,
      merged.length || 0,
    );
  };

  // ── Internal DB: all base names matching prefix ──
  // Adds names not yet in zone index (expiring/auction domains), and enriches
  // tlds_taken where the DNS-checked value exceeds the zone index count.
  const dbWhere = terms.map((_, i) => searchMode === 'prefix'
    ? `(base_name >= @term${i}Lo AND base_name < @term${i}Hi)`
    : `base_name LIKE @term${i}`
  ).join(' OR ');
  const dbParams = {};
  terms.forEach((term, i) => {
    if (searchMode === 'prefix') {
      dbParams[`term${i}Lo`] = term;
      dbParams[`term${i}Hi`] = nextPrefix(term);
    } else if (searchMode === 'suffix') {
      dbParams[`term${i}`] = `%${term}`;
    } else {
      dbParams[`term${i}`] = `%${term}%`;
    }
  });
  // contains/suffix on base_name is a leading-wildcard LIKE — no forward index, so the
  // raw query full-scans the ~1.5M-row domains table + GROUP BY + sort (measured 40s COLD,
  // synchronous → it FROZE the whole event loop for every other user/agent). The FTS5
  // trigram index (domain_fts) narrows to the substring-match rowid set first (a contains
  // match is a superset of any suffix), then the base_name LIKE enforces the exact match —
  // 307ms→10ms warm, byte-identical membership (verified onlyCurrent 0 / onlyFts 0). Needs
  // >=3 chars per term (trigram minimum); shorter terms fall back to the plain scan.
  const nrUseFts = db.domainFtsReady
    && (searchMode === 'contains' || searchMode === 'suffix')
    && terms.length > 0
    && terms.every(t => t.length >= 3);
  let nrFtsNarrow = '';
  if (nrUseFts) {
    dbParams.nrFts = terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    nrFtsNarrow = 'AND id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @nrFts)';
  }
  const dbNames = db.prepare(`
    SELECT
      base_name,
      MAX(tlds_taken) as tlds_taken,
      COUNT(*) as domain_count
    FROM domains
    WHERE base_name IS NOT NULL
      AND base_name != ''
      ${nrFtsNarrow}
      AND (${dbWhere})
    GROUP BY base_name
    ORDER BY tlds_taken DESC NULLS LAST, domain_count DESC
    LIMIT @resultLimit
  `).all({ ...dbParams, resultLimit: candidateLimit });

  // Track which names came from the internal DB (always shown regardless of tld_count)
  const dbNameSet = new Set();
  const dbOnlyNames = [];
  for (const n of dbNames) {
    dbNameSet.add(n.base_name);
    if (!resultMap[n.base_name]) {
      resultMap[n.base_name] = { base_name: n.base_name, tlds_taken: null, com: null, ai: null };
      dbOnlyNames.push(n.base_name);
    }
    // domains.tlds_taken is legacy per-row evidence (old hybrid counts) and
    // must never outrank a fresh zone-truth count already present in resultMap.
    else if (n.tlds_taken != null && resultMap[n.base_name].tlds_taken == null) {
      resultMap[n.base_name].tlds_taken = n.tlds_taken;
    }
  }

  // Rank-key rule: internal-DB-only candidates are ranked by zone truth or a
  // verified whole-root receipt (cached-rows pass below), never by the
  // legacy domains.tlds_taken per-row number, which can be stale/inflated.
  const dbOnlyZones = dbOnlyNames.length ? zoneTruth.lookupMany(dbOnlyNames) : new Map();
  for (const name of dbOnlyNames) {
    if (dbOnlyZones.has(name)) {
      const z = dbOnlyZones.get(name);
      resultMap[name].tlds_taken = z.tld_count;
      if (includeTldLists) resultMap[name].tld_list = z.tld_list ? z.tld_list.split(',') : [];
    }
  }

  // ── Cached exact TLD checks ───────────────────────────────────────────────
  // This is the ExpiredDomains-style fast path: research should sort from a
  // persisted index/cache, not live-check every row in the browser.
  const cacheWhere = terms.map((_, i) => searchMode === 'prefix'
    ? `(base_name >= @term${i}Lo AND base_name < @term${i}Hi)`
    : `base_name LIKE @term${i}`
  ).join(' OR ');
  const cacheNameSet = new Set();
  const universe = getSupportedTldUniverse();
  // Narrow, then hydrate. A leading-wildcard LIKE cannot seek, and with the
  // receipt columns in the WHERE it scanned every wide row (taken_json): 38.6 s
  // for "%labs" on production. Matching names on the primary-key index alone
  // is a covering scan (176 ms); the receipt filters then run by key.
  const cacheSelect = `
    SELECT base_name, count, taken_json, all_count, checked_at
    FROM tld_check_cache
    WHERE %WHERE%
      AND universe_id = @universeId
      AND universe_version = @universeVersion
      AND checked_count = total_count
      AND total_count = @universeCount
      AND coverage_status = 'complete'
      AND failures_json = '[]'`;
  const cacheScope = { universeId: universe.id, universeVersion: universe.version, universeCount: universe.count };
  let cachedRows;
  if (searchMode === 'prefix') {
    cachedRows = db.prepare(`${cacheSelect.replace('%WHERE%', `(${cacheWhere})`)}
    ORDER BY count DESC, base_name ASC
    LIMIT @resultLimit`).all({ ...dbParams, ...cacheScope, resultLimit: candidateLimit });
  } else {
    const likeParams = {};
    terms.forEach((_, i) => { likeParams[`term${i}`] = dbParams[`term${i}`]; });
    const cacheNames = db.prepare(`SELECT base_name FROM tld_check_cache WHERE ${cacheWhere}`).all(likeParams).map(r => r.base_name);
    cachedRows = [];
    for (let i = 0; i < cacheNames.length; i += 900) {
      const batch = cacheNames.slice(i, i + 900);
      const named = {};
      batch.forEach((name, j) => { named[`n${j}`] = name; });
      cachedRows.push(...db.prepare(cacheSelect.replace('%WHERE%', `base_name IN (${batch.map((_, j) => `@n${j}`).join(',')})`)).all({ ...named, ...cacheScope }));
    }
    cachedRows.sort((x, y) => (y.count - x.count) || (x.base_name < y.base_name ? -1 : x.base_name > y.base_name ? 1 : 0));
    cachedRows = cachedRows.slice(0, candidateLimit);
  }
  for (const row of cachedRows) {
    cacheNameSet.add(row.base_name);
    let tldList = [];
    try { tldList = JSON.parse(row.taken_json) || []; } catch (_) {}
    const shouldIncludeTldList = includeTldLists || terms.includes(row.base_name);
    if (!resultMap[row.base_name]) {
      resultMap[row.base_name] = {
        base_name: row.base_name,
        tlds_taken: row.count,
        tld_list: shouldIncludeTldList ? tldList : undefined,
        com: null,
        ai: null,
      };
    } else {
      resultMap[row.base_name].tlds_taken = row.count;
      if (shouldIncludeTldList) resultMap[row.base_name].tld_list = tldList;
      resultMap[row.base_name].tlds_checked_at = row.checked_at;
    }
  }

  // Keep single-TLD names. Research is a universe view; ranking/filtering can
  // happen in the UI, but the API should not hide real registered names.

  // Exact terms should be definitive immediately. Prefix/contains searches can
  // render from the zone index first, but if the user searches "agenttools",
  // returning only the partial zone count is misleading while CZDS is still
  // building. Hydrate exact matches through the hybrid zone+DNS gap checker.
  const exactHydrated = [];
  const exactQueued = [];
  for (const baseName of terms.filter(t => resultMap[t]).slice(0, 3)) {
    const cached = db.prepare('SELECT * FROM tld_check_cache WHERE base_name = ?').get(baseName);
    const needsHydration = !projectCoverageReceipt(cached, universe).verified;
    if (!needsHydration) continue;
    if (queueResearchHydration(baseName)) exactQueued.push(baseName);
  }

  // ── .com / .ai enrichment — single prefix query per TLD (fast: uses tld index) ──
  // All names in resultMap share the same prefix, so one LIKE query covers everything.
  const domainWhere = terms.map((_, i) => searchMode === 'prefix'
    ? `(base_name >= ? AND base_name < ?)`
    : `base_name LIKE ?`
  ).join(' OR ');
  const domainPatterns = terms.flatMap(term => {
    if (searchMode === 'prefix') return [term, nextPrefix(term)];
    if (searchMode === 'suffix') return [`%${term}`];
    return [`%${term}%`];
  });
  // Same leading-wildcard problem as the internal-DB query above: `tld='.com' AND
  // base_name LIKE '%t%'` full-scans the ~968k .com rows (measured 11.3s). Narrow via
  // the domain_fts trigram first -> 0.19s. Reuse the nrUseFts gate (contains/suffix +
  // domainFtsReady + terms >=3). Positional FTS arg goes FIRST (the subquery placeholder
  // precedes the tld/LIKE patterns in the WHERE).
  const nrDomFtsClause = nrUseFts ? 'id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH ?) AND ' : '';
  const nrDomFtsArgs = nrUseFts ? [terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')] : [];
  for (const row of db.prepare(`
    SELECT base_name,
           domain, auction_price, auction_url, stream, source
    FROM domains WHERE ${nrDomFtsClause}tld='.com' AND (${domainWhere})
  `).all(...nrDomFtsArgs, ...domainPatterns)) {
    const e = resultMap[row.base_name];
    if (e && (!e.com || (row.auction_price && !e.com.price)))
      e.com = { exists: true, price: row.auction_price, url: row.auction_url, stream: row.stream, source: row.source };
  }
  for (const row of db.prepare(`
    SELECT base_name,
           domain, auction_price, auction_url, stream, source
    FROM domains WHERE ${nrDomFtsClause}tld='.ai' AND (${domainWhere})
  `).all(...nrDomFtsArgs, ...domainPatterns)) {
    const e = resultMap[row.base_name];
    if (e && (!e.ai || (row.auction_price && !e.ai.price)))
      e.ai = { exists: true, price: row.auction_price, url: row.auction_url, stream: row.stream, source: row.source };
  }

  // ── Merge Sedo results ──
  const sedoResponses = await sedoPromise;
  const sedoConfigured = sedoResponses.some(r => r.configured);
  const sedoResults = {};
  for (const response of sedoResponses) {
    for (const [baseName, info] of Object.entries(response.results || {})) {
      if (!sedoResults[baseName]) sedoResults[baseName] = { com: null, ai: null };
      if (info.com && (!sedoResults[baseName].com || (!sedoResults[baseName].com.price && info.com.price))) {
        sedoResults[baseName].com = info.com;
      }
      if (info.ai && (!sedoResults[baseName].ai || (!sedoResults[baseName].ai.price && info.ai.price))) {
        sedoResults[baseName].ai = info.ai;
      }
    }
  }
  for (const [baseName, info] of Object.entries(sedoResults)) {
    if (!resultMap[baseName]) {
      resultMap[baseName] = { base_name: baseName, tlds_taken: null, com: null, ai: null };
    }
    const e = resultMap[baseName];
    if (info.com && (!e.com || (!e.com.price && info.com.price))) e.com = info.com;
    if (info.ai  && (!e.ai  || (!e.ai.price  && info.ai.price)))  e.ai  = info.ai;
  }

  // Merge every fresh, concrete registrar/sibling positive before ranking.
  // Whole-root completion remains separate metadata; a logical suffix such as
  // .co.uk can raise the materialized count only when that exact member is
  // present in the list. This is the same evidence store provider pages use.
  const materializedEvidence = readPositiveExtensionEvidence(db, Object.keys(resultMap));
  for (const [baseName, evidence] of materializedEvidence) {
    mergeTldCoverage(baseName, evidence.length, evidence.map(item => item.tld));
  }

  // Rank the bounded candidate window, then hydrate only the page the caller
  // can display. The old path attached detailed Nameverse receipts to up to
  // 5,000 rows before returning the first result.
  const compareResearchNames = (a, b) => {
    if (a.tlds_taken != null && b.tlds_taken != null) return b.tlds_taken - a.tlds_taken;
    if (a.tlds_taken != null) return -1;
    if (b.tlds_taken != null) return 1;
    return a.base_name.localeCompare(b.base_name);
  };
  const rankedPage = projectRankedPage(Object.values(resultMap), {
    offset,
    limit: resultLimit,
    compare: compareResearchNames,
  });
  const sorted = rankedPage.rows;
  await enrichPageTldCountsOffMain(sorted);
  const receiptsQueued = queueReceiptsForRows(sorted, { band: -800000, label: 'Research' });
  // List responses need compact evidence, not the repeated whole-universe
  // receipt. Exact extension members remain in tld_list and the full receipt
  // stays available from the per-name evidence endpoint.
  for (const row of sorted) delete row.tlds_coverage;

  // Feed-based sale info is instant + authoritative (DomainScout's own aftermarket
  // streams). Do NOT block the response on slow HTTP lander checks here — the client
  // runs those progressively in the background per visible page so the table is
  // usable immediately and slow marketplace landers still get caught.
  // Do not materialize million-row provider maps on the interactive response
  // path. Reuse them when another view has already warmed them; otherwise the
  // browser continues with marketplace DB and progressive lander evidence.
  enrichResearchSaleInfo(sorted, { limit: sorted.length, cacheOnly: true });

  const zoneStats = getZoneIndexStats();
  const zoneAvailable = useResearchModelQuery
    ? zoneTruth.count(null, null, { model: researchQuery })
    : (terms.length === 1 ? zoneTruth.count(terms[0], searchMode) : null);
  const candidateFloor = offset + sorted.length + (rankedPage.hasMoreCandidates ? 1 : 0);
  const available = zoneAvailable == null
    ? candidateFloor
    : Math.max(Number(zoneAvailable), candidateFloor);
  const hasMore = rankedPage.hasMoreCandidates || available > offset + sorted.length;
  res.json({
    receiptsQueued,
    names: sorted,
    total: sorted.length,
    available,
    offset,
    pageSize: resultLimit,
    hasMore,
    limited: hasMore,
    resultLimit,
    query: researchQuery,
    notes: responseNotes,
    sedoConfigured,
    sedoCount:       Object.keys(sedoResults).length,
    zoneIndexedTlds: zoneTruth.tlds,
    zoneIndexedNames: zoneTruth.names,
    zoneAuthoritative: zoneTruth.source !== 'none',
    zoneSource: zoneTruth.source,
    zoneAsOf: zoneTruth.asOf,
    zoneMinExtensions: zoneTruth.minZones,
    zoneComplete: zoneTruth.complete,
    summaryNames: zoneStats.summaryNames,
    summaryHits: zoneStats.summaryHits,
    zoneResultCount: zoneRows.length,
    exactHydrated,
    exactQueued,
    saleChecked: sorted.length,
    terms,
    tldUniverse: universe,
  });
  } catch (err) {
    console.error('[Research] handler error:', err.message, err.stack);
    res.status(500).json({ error: 'Internal error', detail: err.message });
  }
});

app.post('/api/research-sale-info', express.json(), async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.baseNames) ? req.body.baseNames : [];
    const baseNames = [...new Set(raw
      .map(v => String(v || '').toLowerCase().trim())
      .map(v => v.replace(/[^a-z0-9-]/g, ''))
      .filter(Boolean)
    )].slice(0, 200);
    const names = baseNames.map(baseName => ({ base_name: baseName, com: null, ai: null }));
    await hydrateResearchSaleInfo(names, { limit: names.length, timeoutMs: 9000, concurrency: 40 });
    res.json({
      names,
      count: names.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/zone-tlds ──────────────────────────────────────────────────────
// Returns the concrete materialized extension list. CZDS supplies the indexed
// roots; fresh registrar/sibling positives supplement ccTLD and multi-label
// logical suffixes without converting incomplete coverage into a negative.
app.get('/api/zone-tlds', (req, res) => {
  const baseName = normalizeBaseNameInput(req.query.baseName || req.query.domain || '');
  if (!baseName) return res.status(400).json({ error: 'baseName required' });
  const zoneInfo = getZoneTruth().nameZones(baseName);
  const supplemental = readPositiveExtensionEvidence(db, [baseName]).get(baseName) || [];
  const tlds = [...new Set([...(zoneInfo.tlds || []), ...supplemental.map(item => item.tld)])].sort();
  const logicalSupplement = supplemental.some(item => !zoneInfo.tlds.includes(item.tld));
  res.json({
    baseName,
    tlds,
    count: tlds.length,
    exact: zoneInfo.exact && !logicalSupplement,
    zoneExact: zoneInfo.exact,
    materialized: true,
    source: logicalSupplement ? 'zone+supplemental-extension-evidence' : getZoneTruth().source,
    sources: [...new Set([getZoneTruth().source, ...supplemental.map(item => item.source)])],
    asOf: getZoneTruth().asOf,
    supplementalCheckedAt: supplemental.map(item => item.checkedAt).filter(Boolean).sort().at(-1) || null,
  });
});

// Bounded operator/agent reconciliation lane. It checks exact domains at the
// configured registrar and persists only conclusive rows into the shared
// provider-neutral evidence tables. It never buys, reserves, or messages.
app.post('/api/extension-evidence/check', express.json({ limit: '256kb' }), async (req, res) => {
  const parsed = parseEvidenceRequest(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const provider = String(req.body?.provider || 'registrar').trim().toLowerCase();
  if (!['registrar', 'whois', 'receipt', 'observation'].includes(provider)) {
    return res.status(400).json({ error: 'provider must be registrar, whois, receipt, or observation' });
  }
  const domains = parsed.baseNames.flatMap(baseName => parsed.tlds.map(tld => `${baseName}${tld}`));
  if (provider === 'whois' && domains.length > 200) {
    return res.status(400).json({ error: 'registry WHOIS checks are limited to 200 exact domains per request' });
  }
  const checkedAt = new Date().toISOString();
  try {
    let results;
    if (provider === 'observation') {
      const imported = parseIndexedPositiveObservations(req.body, parsed);
      if (imported.error) return res.status(400).json({ error: imported.error });
      results = imported.rows;
    } else if (provider === 'receipt') {
      const imported = parseRegistryWhoisReceipts(req.body, parsed);
      if (imported.error) return res.status(400).json({ error: imported.error });
      results = imported.rows;
    } else if (provider === 'whois') {
      results = await checkRegistryWhoisBatch(domains, { checkedAt });
    } else {
      const registrar = getRegistrarAvailabilityConfig();
      if (!registrar.configured) {
        return res.status(503).json({ error: 'registrar_not_configured', missingOrBlankEnv: registrar.missingOrBlankEnv });
      }
      results = await checkGoDaddyRegistrationAvailabilityBatch(domains, { checkType: 'FAST' });
    }
    const persisted = persistRegistrarEvidence(db, parsed, results, checkedAt);
    const registered = persisted.filter(item => item.status === 'taken');
    const available = persisted.filter(item => item.status === 'not_taken');
    const unknown = results.filter(item => item.status !== 'registered' && item.status !== 'available');
    return res.json({
      checkedAt,
      provider: provider === 'observation' ? 'indexed-positive-observation-import' : (provider === 'receipt' ? 'registry-whois-receipt-import' : (provider === 'whois' ? 'registry-whois' : 'godaddy-registrar-fast')),
      lookupCount: domains.length,
      conclusiveCount: persisted.length,
      registeredCount: registered.length,
      availableCount: available.length,
      unknownCount: unknown.length,
      rows: persisted.map(item => {
        const evidence = results.find(result => result.domain === item.domain);
        return {
          ...item,
          ...(['whois', 'receipt'].includes(provider) ? {
            server: evidence?.server || null,
            bytes: evidence?.bytes || 0,
            sha256: evidence?.sha256 || null,
          } : {}),
        };
      }),
      unknown: unknown.map(item => ({
        domain: item.domain,
        ...(provider === 'whois' ? {
          server: item.server,
          checkedAt: item.checkedAt,
          bytes: item.bytes,
          sha256: item.sha256,
        } : {}),
        error: item.error || 'inconclusive',
      })),
    });
  } catch (error) {
    return res.status(502).json({ error: error?.message || 'registrar evidence check failed' });
  }
});

// Token-readable start/status route for agent clients: reports (and optionally
// starts) a date-window scoped or whole-stream market sibling scan. Normalizes
// sourceTlds/targetTlds exactly like marketSiblingSourceKey/marketSiblingTargetKey so
// the identity matches whatever the desktop grid's own selected-TLD view would use.
app.get('/api/market-sibling-scan', (req, res) => {
  try {
    const stream = String(req.query.stream || '');
    if (stream !== 'godaddy-auction' && stream !== 'godaddy-closeout') {
      return res.status(400).json({ error: 'stream must be godaddy-auction or godaddy-closeout' });
    }
    const sourceTlds = marketSiblingSourceKey({ tld: req.query.sourceTlds });
    const targetTlds = marketSiblingTargetKey({ takenIn: req.query.targetTlds });
    const dateWindowRaw = req.query.dateWindow;
    const dateWindow = normalizeMarketSiblingDateWindow(dateWindowRaw);
    const meta = getGoDaddyInventoryCacheMeta(stream);
    const state = marketSiblingScanState(stream, sourceTlds, targetTlds, dateWindowRaw);
    const targetIdentity = marketSiblingTargetIdentity(targetTlds, dateWindowRaw);
    const childKey = `${stream}:${sourceTlds}:${targetIdentity}`;
    const activeJob = _marketSiblingScanChildren.get(childKey) || null;
    const running = Boolean(activeJob && activeJob.status !== 'waiting');
    const queued = activeJob?.status === 'waiting';
    const disabled = process.env.DOMAINSCOUT_MARKET_SIBLING_AUTOSCAN === '0';
    const complete = Boolean(
      state && state.status === 'complete' && state.snapshot_sha256 === meta?.snapshotSha256 &&
      Number(state.checked_count) === Number(state.pair_count) && Number(state.unknown_count) === 0
    );
    let started = false;
    if (req.query.start === '1' && !activeJob && !complete) {
      const result = startMarketSiblingScan({
        stream, sourceTlds, targetTlds, meta, dateWindow: dateWindowRaw,
        reason: 'agent-market-sibling-scan-route',
      });
      started = Boolean(result.started);
    }
    res.json({
      stream, sourceTlds, targetTlds, dateWindow,
      snapshotSha256: meta?.snapshotSha256 || null,
      started, running, queued, phase: activeJob?.status || null, disabled, complete,
      state: state ? {
        status: state.status,
        candidate_count: state.candidate_count,
        checked_count: state.checked_count,
        pair_count: state.pair_count,
        unknown_count: state.unknown_count,
        snapshot_sha256: state.snapshot_sha256,
        date_window: state.date_window || null,
        started_at: state.started_at,
        updated_at: state.updated_at || state.completed_at || state.started_at,
        error: state.status === 'failed' ? (state.error || null) : null,
      } : null,
      retry: marketSiblingScanSupervisor.describe({ stream, sourceTlds, targetTlds, dateWindow }),
      waitingFor: queued ? heavyJobGate.current() : null,
    });
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

// Agent batch lanes: bulk zone-TLD lookup and bulk DNS-taken checks, mounted
// as a standalone router so its handlers stay testable without booting the
// HTTP server (see server/agent-batch-routes.js).
app.use(require('./agent-batch-routes').createAgentBatchRouter({ getZoneTruth, normalizeBaseNameInput }));

// ── GET /api/tlds-check-hybrid ───────────────────────────────────────────────
// Live DNS check for consequential TLDs not yet covered by the zone index.
// Indexed zones are authoritative and instant; DNS is only the gap filler.
app.get('/api/tlds-check-hybrid', async (req, res) => {
  const baseName = normalizeBaseNameInput(req.query.baseName || req.query.domain || '');
  if (!baseName) return res.status(400).json({ error: 'baseName required' });
  try {
    res.json(await runHybridTldCheck(baseName, { force: !!req.query.force }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/tlds-check-hybrid-batch ──────────────────────────────────────
// Provider-neutral bulk projection for the same durable Nameverse receipts as
// the single-name route. Missing or stale rows are queued, while the response
// remains fail-closed: only structurally complete current receipts expose an
// exact count. One universe object is shared across the batch so consumers can
// prove that every accepted row used the identical authoritative root set.
app.post('/api/tlds-check-hybrid-batch', express.json({ limit: '128kb' }), (req, res) => {
  const raw = req.body?.baseNames;
  const compact = req.body?.compact === true;
  const force = req.body?.force === true;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 500) {
    return res.status(400).json({ error: 'baseNames must contain between 1 and 500 items' });
  }
  const baseNames = raw.map(value => normalizeBaseNameInput(value));
  if (baseNames.some((value, index) => !value || value !== String(raw[index] || '').trim().toLowerCase()) ||
      new Set(baseNames).size !== baseNames.length) {
    return res.status(400).json({ error: 'baseNames must be unique normalized DNS labels' });
  }

  const universe = getSupportedTldUniverse();
  const readReceipt = db.prepare('SELECT * FROM tld_check_cache WHERE base_name = ?');
  const progressByBase = readPositiveProgressReceipts(db, baseNames, universe);
  const results = baseNames.map((baseName, index) => {
    const projection = projectCoverageReceipt(readReceipt.get(baseName), universe);
    if (force || !projection.verified) enqueueNameverseRefresh(db, baseName, -1000000 + index);
    const receipt = projection.receipt;
    const positives = receipt?.positives || [];
    const progress = projection.verified ? null : progressByBase.get(baseName) || null;
    return {
      baseName,
      count: projection.extensions,
      lowerBound: projection.extensionsLowerBound,
      label: projection.extensionsLabel,
      ...(compact ? {} : { taken: positives.map(item => item.tld) }),
      ...(compact ? {} : { confirmedTaken: progress?.confirmedTaken || [], progress }),
      coverage: receipt,
      status: receipt?.status || 'partial',
      queued: force || !projection.verified,
    };
  });
  const responseResults = compact ? results.map(result => [
    result.baseName,
    result.count,
    Number(result.coverage?.checkedCount || 0),
    Number(result.coverage?.totalCount || universe.count),
    Array.isArray(result.coverage?.failures) ? result.coverage.failures.length : null,
    result.coverage?.completedAt || null,
  ]) : results;
  return res.json({
    count: results.length,
    ...(compact ? {
      format: 'nameverse-receipt-tuples/v1',
      fields: ['baseName', 'count', 'checkedCount', 'totalCount', 'failureCount', 'completedAt'],
      completeWhen: 'count is non-null; checkedCount equals totalCount and universe.count; failureCount is 0; completedAt is non-null',
    } : {}),
    universe: {
      id: universe.id,
      identity: universe.identity,
      version: universe.version,
      source: universe.source,
      loadedAt: universe.loadedAt,
      authoritative: universe.authoritative,
      count: universe.count,
      hash: universe.hash,
      ...(compact ? {} : { tlds: universe.tlds }),
    },
    results: responseResults,
  });
});

// ── GET /api/tlds-lookup-full ────────────────────────────────────────────────
// Exact one-name lookup across the full current IANA ASCII TLD universe.
// This intentionally bypasses the auction/research cache; Lookup should answer
// "what is this name taken in right now?", not "what did we score it as".
// A full lookup live-checks ~1285 IANA TLDs via DNS (14-49s). TLD registration
// status does not change minute-to-minute, so memoize the result per base name for
// 30 min: a repeat lookup of the same name returns instantly instead of re-running
// the whole DNS sweep (and it shields the server from repeated heavy checks).
app.get('/api/tlds-lookup-full', async (req, res) => {
  const baseName = normalizeBaseNameInput(req.query.baseName || req.query.domain || '');
  if (!baseName) return res.status(400).json({ error: 'baseName required' });
  const started = Date.now();
  const force = ['1', 'true'].includes(String(req.query.force || '').toLowerCase());

  try {
    const result = await runHybridTldCheck(baseName, { force });
    // A forced request is an enqueue acknowledgement, never proof that the
    // receipt returned from the cache was refreshed. Keep the previous receipt
    // available for audit, but require callers to poll until checkedAt advances.
    if (force) {
      return res.status(202).json(forcedRefreshPending(result, started));
    }
    if (result.status !== 'complete' || result.count == null) {
      return res.status(202).json({
        ...result,
        taken: [],
        all: result.tldUniverse.tlds,
        allCount: result.tldUniverse.count,
        message: 'Full IANA-root coverage is queued; confirmedTaken contains positive observations only and no partial count is presented as exact.',
        retryAfterMs: 2000,
        durationMs: Date.now() - started,
      });
    }
    const taken = [...new Set(result.taken || [])].sort();
    const payload = {
      baseName,
      taken,
      count: taken.length,
      zone: [],
      live: taken,
      all: result.tldUniverse.tlds,
      allCount: result.tldUniverse.count,
      cached: false,
      source: `nameverse:${result.coverage.universeVersion}`,
      checkedAt: result.coverage.completedAt,
      coverage: result.coverage,
      durationMs: Date.now() - started,
    };
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/bulk-availability ─────────────────────────────────────────────
// Batch check domain availability via GoDaddy API. Returns available + price
// for each domain in one call, so frontend can skip lander checks for unregistered names.
app.post('/api/bulk-availability', express.json(), async (req, res) => {
  const domains = req.body;
  if (!Array.isArray(domains) || !domains.length) return res.json({ domains: [] });
  const registrarConfig = getRegistrarAvailabilityConfig();
  const apiKey    = String(process.env.GODADDY_API_KEY || '').trim();
  const apiSecret = String(process.env.GODADDY_API_SECRET || '').trim();
  if (!registrarConfig.configured) {
    // Availability is an optional enrichment stage. A missing provider
    // credential must not turn a usable research page into a failed browser
    // request; the caller can continue with feed and lander evidence.
    return res.json({
      domains: [],
      configured: false,
      reason: 'registrar_not_configured',
      missingOrBlankEnv: registrarConfig.missingOrBlankEnv,
    });
  }

  // Sanitize — only valid-looking domain strings, max 500
  const clean = domains
    .filter(d => typeof d === 'string' && /^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/i.test(d))
    .slice(0, 500);
  if (!clean.length) return res.json({ domains: [] });

  try {
    const axios = require('axios');
    const resp = await axios.post(
      'https://api.godaddy.com/v1/domains/available?checkType=FAST',
      clean,
      {
        headers: {
          Authorization: `sso-key ${apiKey}:${apiSecret}`,
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      }
    );
    res.json(resp.data);
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data?.message || err.message });
  }
});

// ── GET /api/lander-check ───────────────────────────────────────────────────
// Check if a domain is listed for sale via HTTP lander detection.
// Checks internal DB first, then makes an HTTP request to detect landers.
const landerCache = new Map();
const LANDER_CACHE_TTL = 30 * 60 * 1000; // 30 min

const LANDER_PLATFORMS = [
  ['afternic', 'Afternic'],
  ['sedo.com', 'Sedo'],
  ['sedo.de', 'Sedo'],
  ['dan.com', 'Dan.com'],
  ['efty.com', 'Efty'],
  ['undeveloped.com', 'Undeveloped'],
  ['squadhelp', 'Squadhelp'],
  ['hugedomains', 'HugeDomains'],
  ['brandpa', 'Brandpa'],
  ['cashparking', 'GoDaddy Parking'],
  ['uniregistry', 'Uniregistry'],
  ['bolddomains', 'BoldDomains'],
  ['atom.com', 'Atom'],
  ['brandroot', 'Brandroot'],
  ['saw.com', 'Saw.com'],
  ['namerific', 'Namerific'],
  ['domainsbot', 'DomainsBOT'],
  ['epik.com', 'Epik'],
  ['namecheap.com/market', 'Namecheap Market'],
];

async function checkLander(domain, options = {}) {
  const axios = require('axios');
  const timeoutMs = Number(options.timeoutMs || 7000);
  const maxRedirects = Number(options.maxRedirects ?? 5);
  const opts = {
    timeout: timeoutMs,
    maxRedirects,
    signal: options.signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; DomainResearch/1.0)',
      'Accept': 'text/html,application/xhtml+xml',
    },
    responseType: 'text',
    // Real marketplace landers are often 50-150KB; a tight cap made axios throw
    // ERR_BAD_RESPONSE on them and report not-for-sale. We only analyze the first
    // 40KB (bodyLow below), but axios must accept the full response first.
    maxContentLength: 5_000_000,
    maxBodyLength: 5_000_000,
    validateStatus: () => true,
  };

  const tryCheck = async (url) => {
    const resp = await axios.get(url, opts);
    const body = typeof resp.data === 'string' ? resp.data : '';
    const bodyLow = body.toLowerCase().slice(0, 40000);
    const finalUrl = ((resp.request && resp.request.res && resp.request.res.responseUrl) || url).toLowerCase();

    const subjectEvidence = require('./lander-evidence').classifyLander({ domain, html: body, status: resp.status, finalUrl });
    if (!subjectEvidence.forSale) return { forSale: false, price: null, platform: null, url: null, evidenceReason: subjectEvidence.reason };

    let platform = null;
    for (const [kw, name] of LANDER_PLATFORMS) {
      if (finalUrl.includes(kw) || bodyLow.includes(kw)) { platform = name; break; }
    }
    const isForSale = subjectEvidence.forSale;

    let price = null;
    if (isForSale) {
      // HugeDomains-specific: fetch their profile page directly for accurate price
      if (platform === 'HugeDomains' && finalUrl.includes('hugedomains')) {
        try {
          const hdResp = await axios.get(finalUrl, { ...opts, maxRedirects: 2 });
          const hdBody = typeof hdResp.data === 'string' ? hdResp.data : '';
          // Try JSON-in-HTML patterns first (e.g. data attributes, embedded JSON)
          const jsonPrice = hdBody.match(/"(?:price|listPrice|buyPrice|salePrice)"\s*:\s*(\d+)/i);
          if (jsonPrice) {
            const v = parseInt(jsonPrice[1]);
            if (v >= 100 && v <= 50000000) price = v;
          }
          // Fallback: dollar-amount regex on their page
          if (!price) {
            const matches = hdBody.match(/\$\s*([\d,]{3,})/g) || [];
            for (const m of matches) {
              const v = parseInt(m.replace(/[^\d]/g, ''));
              if (v >= 100 && v <= 50000000) { price = v; break; }
            }
          }
        } catch (_) {}
      }

      // Generic price extraction — tries multiple sources in order of reliability

      // 1. JSON-LD structured data (present in initial HTML even on React SPAs)
      if (!price) {
        const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let ldm;
        while ((ldm = ldRe.exec(body)) !== null && !price) {
          const pm = ldm[1].match(/"price"\s*:\s*"?([\d.]+)"?/i);
          if (pm) { const v = parseFloat(pm[1]); if (v >= 100 && v <= 50000000) price = Math.round(v); }
        }
      }

      // 2. JSON-embedded price in script tags / data blobs
      if (!price) {
        const jsonPrice = body.match(/"(?:price|listPrice|buyPrice|salePrice|buyNowPrice|askingPrice)"\s*:\s*"?([\d.]+)"?/i);
        if (jsonPrice) { const v = parseFloat(jsonPrice[1]); if (v >= 100 && v <= 50000000) price = Math.round(v); }
      }

      // 3. Meta tags — og:description / name="description" (SPAs put price here for SEO)
      if (!price) {
        const metaRe = /<meta[^>]+content=["']([^"']{0,400})["'][^>]*>/gi;
        let mm;
        while ((mm = metaRe.exec(body)) !== null && !price) {
          const pm = mm[1].match(/\$([\d,]+)/);
          if (pm) { const v = parseInt(pm[1].replace(/,/g, '')); if (v >= 100 && v <= 50000000) price = v; }
        }
      }

      // 4. Dollar-amount anywhere in the body
      if (!price) {
        const matches = body.match(/\$\s*([\d,]{3,})/g) || [];
        for (const m of matches) {
          const val = parseInt(m.replace(/[^\d]/g, ''));
          if (val >= 500 && val <= 50000000) { price = val; break; }
        }
      }
    }

    return { forSale: isForSale, price, platform, url: isForSale ? finalUrl : null };
  };

  // Try HTTP first, fall back to HTTPS
  try {
    return await tryCheck(`http://${domain}/`);
  } catch (err) {
    try {
      return await tryCheck(`https://${domain}/`);
    } catch (err2) {
      const msg = err2.code || err2.message || 'error';
      if (msg === 'ENOTFOUND') return { forSale: false, error: 'not resolving' };
      if (msg.includes('TIMEOUT') || msg === 'ETIMEDOUT') return { forSale: false, error: 'timeout' };
      return { forSale: false, error: msg.slice(0, 40) };
    }
  }
}

// Share concurrent exact-domain lookups across background prefetch and the visible
// page sweep. Research deliberately launches both, and without this map the same
// marketplace endpoints were hit twice while the user waited for one answer.
const landerInFlight = new Map();

async function resolveLanderUncached(d) {
  const dbRow = db.prepare(`
    SELECT domain, auction_price, auction_url, stream, source
    FROM domains WHERE domain = ? LIMIT 1
  `).get(d);

  // Exact quote adapters come before arbitrary lander HTML. Afternic exposes its
  // BIN in structured page data and Sedo exposes a domain-specific JSON endpoint;
  // parsing those contracts is both faster and more reliable than guessing from a
  // parking page. Listed-but-unpriced remains distinct from absent.
  try {
    const quote = await quoteListing(d, {
      godaddy: {
        apiKey: String(process.env.GODADDY_API_KEY || '').trim(),
        apiSecret: String(process.env.GODADDY_API_SECRET || '').trim(),
      },
    });
    if (quote.state === LISTING_QUOTE_STATES.FIXED_PRICE || quote.state === LISTING_QUOTE_STATES.LISTED_UNPRICED) {
      const result = {
        domain: d,
        forSale: true,
        checked: true,
        price: quote.state === LISTING_QUOTE_STATES.FIXED_PRICE ? quote.price : null,
        url: quote.sourceUrl,
        platform: quote.provider,
        source: 'exact-listing-quote',
        listingState: quote.state,
        currency: quote.currency || null,
        minOffer: quote.minOffer || null,
        observedAt: quote.observedAt,
      };
      landerCache.set(d, { data: result, ts: Date.now() });
      return result;
    }
  } catch (_) { /* preserve generic lander fallback */ }

  try {
    const result = await checkLander(d);
    result.domain = d;
    result.source = 'http';
    landerCache.set(d, { data: result, ts: Date.now() });
    return result;
  } catch (err) {
    // Static database rows are discovery evidence, not current transaction
    // truth. Preserve the listing link after a transient live failure, but do
    // not present an old numeric price as a current executable quote.
    if (dbRow && (dbRow.auction_price || dbRow.stream === 'marketplace' || dbRow.stream === 'godaddy-premium')) {
      return {
        domain: d,
        forSale: true,
        checked: false,
        price: null,
        url: dbRow.auction_url,
        platform: dbRow.source || dbRow.stream,
        source: 'db-listing-fallback',
        error: err.message,
      };
    }
    return { domain: d, forSale: false, error: err.message };
  }
}

// Resolve one domain's for-sale status: memory cache → exact marketplace quote
// → generic live lander → unpriced static discovery fallback.
async function resolveLander(domain) {
  const d = String(domain || '').toLowerCase().trim();
  const cached = landerCache.get(d);
  if (cached && Date.now() - cached.ts < LANDER_CACHE_TTL) return cached.data;
  if (landerInFlight.has(d)) return landerInFlight.get(d);
  const pending = resolveLanderUncached(d).finally(() => landerInFlight.delete(d));
  landerInFlight.set(d, pending);
  return pending;
}

app.get('/api/lander-check', async (req, res) => {
  const { domain } = req.query;
  if (!domain || !/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    return res.status(400).json({ error: 'Invalid domain' });
  }
  res.json(await resolveLander(domain));
});

// Batch lander check — checks MANY domains in one request at high server-side
// concurrency. The browser caps connections to a single host at ~6, so per-domain
// fetches from the client were throttled to 6-in-flight; doing the fan-out on the
// server removes that ceiling and is dramatically faster for a page of names.
app.post('/api/landers-check', express.json(), async (req, res) => {
  const raw = Array.isArray(req.body?.domains) ? req.body.domains : [];
  const domains = [...new Set(raw
    .map(v => String(v || '').toLowerCase().trim())
    .filter(d => /^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/i.test(d))
  )].slice(0, 400);
  if (!domains.length) return res.json({ results: {} });

  const results = {};
  let i = 0;
  const CONCURRENCY = 60;
  const worker = async () => {
    while (i < domains.length) {
      const d = domains[i++];
      results[d] = await resolveLander(d);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, domains.length) }, worker));
  res.json({ results });
});

// ── GET /api/config-status ──────────────────────────────────────────────────
app.get('/api/config-status', (req, res) => {
  // Auction-desktop compatibility mode is deliberately cheap. Older builds called
  // this endpoint during auction startup; the full expired-market census below can
  // synchronously scan a production-sized database and used to strand every auction
  // filter behind it. Current clients opt into the full projection only on Expired.
  const referringView = String(req.get('referer') || '');
  const auctionDesktopCompatibilityRequest = req.query.full !== '1'
    && /[?&]stream=godaddy-(?:auction|closeout)(?:&|$)/.test(referringView);
  if (req.query.lightweight === '1' || auctionDesktopCompatibilityRequest) {
    return res.json({
      lightweight: true,
      czdsConfigured: !!(process.env.CZDS_USER && process.env.CZDS_PASS),
      czdsSyncRunning,
      prefixScanRunning,
      envFile: require('fs').existsSync(path.join(__dirname, '../.env')),
    });
  }
  // The full status scans production-sized tables. It is never built inside a
  // request: the last built answer goes out at once and a rebuild starts
  // behind it when that answer is older than CONFIG_STATUS_FRESH_MS. Only the
  // first request after boot waits, and then for one shared build.
  configStatus.read().then(value => res.json(value), error => {
    console.error(`[ConfigStatus] build failed: ${error.message}`);
    res.status(503).json({ error: 'config status unavailable', retryable: true });
  });
});

async function buildFullConfigStatus() {
  const zoneStats = getZoneIndexStats();
  await yieldToMainLoop();
  const expiredAvailability = await getExpiredAvailabilityStatus();
  const registrarAvailability = {
    ...getRegistrarAvailabilityConfig(),
    registrarBlockedBacklogTotal: expiredAvailability.dueEstimate?.blockedTotal ?? 0,
    registrarBlockedBacklogByTld: expiredAvailability.dueEstimate?.blockedByTld || {},
    registrarBlockedBacklogByBucket: expiredAvailability.dueEstimate?.blockedByBucket || {},
  };
  await yieldToMainLoop();
  const expiredVisibility = await getExpiredVisibilityStatus(90);
  const expiredCandidateSupply = await getExpiredCandidateSupplyStatus();
  await yieldToMainLoop();
  const expiredDogfood = getExpiredDogfoodStatus();
  const dropFeed = {
    provider: 'whoisfreaks',
    configured: DROP_FEED_CONFIGURED,
    enabled: DROP_FEED_ENABLED,
    schedule: DROP_FEED_CRON,
    tlds: DROP_FEED_TLDS,
    active: readActiveDropFeedLock(),
    sourceStatus: getDropSourceStatus(WHOISFREAKS_SOURCE),
    missingOrBlankEnv: DROP_FEED_CONFIGURED ? [] : ['WHOISFREAKS_API_KEY'],
  };
  return {
    czdsConfigured: !!(process.env.CZDS_USER && process.env.CZDS_PASS),
    czdsSyncRunning,
    czdsWorkerPid: czdsChild?.pid || null,
    prefixScanRunning,
    prefixScanPrefix,
    prefixScanPid: prefixScanChild?.pid || null,
    envFile: require('fs').existsSync(path.join(__dirname, '../.env')),
    registrarAvailability,
    expiredAvailability,
    expiredVisibility,
    expiredCandidateSupply,
    expiredDogfood,
    dropFeed,
    tldUniverse: getSupportedTldUniverse(),
    zoneIndex: zoneStats,
  };
}

const CONFIG_STATUS_FRESH_MS = Math.max(15_000, parseInt(process.env.DOMAINSCOUT_CONFIG_STATUS_FRESH_MS || '60000', 10) || 60_000);
const configStatus = require('./served-snapshot').createServedSnapshot({
  build: buildFullConfigStatus,
  freshMs: CONFIG_STATUS_FRESH_MS,
  onError: error => console.error(`[ConfigStatus] rebuild failed: ${error.message}`),
});
const yieldToMainLoop = () => new Promise(resolve => setImmediate(resolve));

let czdsSyncRunning = false;
let czdsChild = null;
let prefixScanRunning = false;
let prefixScanChild = null;
let prefixScanPrefix = null;
function startCzdsSync(reason = 'manual', options = {}) {
  // The CZDS sync downloads the full TLD zone universe (~57GB) and builds zone_index.db.
  // That cannot fit the Railway volume (4.6GB) — it fills the disk, fails mid-write, and
  // leaves a broken partial zone_index.db + a giant orphaned WAL that crash the service.
  // Zone indexing belongs only on the Mac; never run it on Railway.
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    console.log(`[CZDS] ${reason} sync skipped — disabled on Railway (no room for the zone universe)`);
    return false;
  }
  if (czdsSyncRunning) {
    console.log(`[CZDS] ${reason} sync skipped - already running`);
    return false;
  }
  // A server restart can lose the in-process flag while a prior zone builder is
  // still alive.  Never launch a second writer against the same SQLite index.
  try {
    require('child_process').execFileSync('pgrep', ['-f', 'server/czds-sync.js'], { stdio: 'ignore' });
    console.log(`[CZDS] ${reason} sync skipped - an external CZDS worker is already running`);
    return false;
  } catch (_) { /* no external worker */ }
  if (!process.env.CZDS_USER || !process.env.CZDS_PASS) {
    console.warn(`[CZDS] ${reason} sync skipped - CZDS_USER and CZDS_PASS are required`);
    return false;
  }
  czdsSyncRunning = true;
  const script = path.join(__dirname, 'czds-sync.js');
  const childArgs = [script, options.includeHeavy ? '--full' : '--fast'];
  if (options.maxTlds) childArgs.push(`--max-tlds=${options.maxTlds}`);
  if (options.maxZoneMb) childArgs.push(`--max-zone-mb=${options.maxZoneMb}`);
  if (options.tlds) childArgs.push(`--tlds=${options.tlds}`);

  let command = process.execPath;
  let args = childArgs;
  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
    command = '/usr/bin/nice';
    args = ['-n', '10', process.execPath, ...childArgs];
  }

  console.log(`[CZDS] Starting ${reason} sync in worker process...`);
  czdsChild = spawn(command, args, {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      CZDS_TARGET_TLDS: options.tlds || process.env.CZDS_TARGET_TLDS || '',
    },
    stdio: 'inherit',
  });
  czdsChild.on('exit', (code, signal) => {
    czdsSyncRunning = false;
    czdsChild = null;
    bustCache();
    invalidateStatsCache();
    const stats = getZoneIndexStats();
    setImmediate(() => syncBaseTldCounts({ force: true, reason: 'CZDS worker completion' }));
    setImmediate(() => runCzdsDropImportMaintenance('czds-completion'));
    console.log(`[CZDS] Worker finished (${signal || code}); ${stats.tlds} TLDs, ${stats.names.toLocaleString()} names indexed`);
  });
  czdsChild.on('error', (err) => {
    czdsSyncRunning = false;
    czdsChild = null;
    console.error('[CZDS] Worker failed to start:', err.message);
  });
  return true;
}

function importedDropTlds(summary) {
  return Object.entries(summary?.byTld || {})
    .filter(([, count]) => Number(count || 0) > 0)
    .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
    .map(([tld]) => tld);
}

let czdsDropImportChild = null;

async function runCzdsDropImportMaintenance(reason = 'scheduled', options = {}) {
  if (czdsDropImportChild) {
    return {
      ok: false,
      running: true,
      pid: czdsDropImportChild.pid,
      message: 'CZDS drop import is already running',
    };
  }

  let importedDrops;
  try {
    const args = [path.join(__dirname, 'czds-drop-importer.js'), '--summary-json'];
    if (options.importLimit) args.push(`--limit=${options.importLimit}`);
    importedDrops = await new Promise((resolve, reject) => {
      let command = process.execPath;
      let childArgs = args;
      if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
        command = '/usr/bin/nice';
        childArgs = ['-n', '10', process.execPath, ...args];
      }
      const child = spawn(command, childArgs, {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      czdsDropImportChild = child;
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        if (czdsDropImportChild === child) czdsDropImportChild = null;
        callback(value);
      };
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.length > 2_000_000) stdout = stdout.slice(-2_000_000);
      });
      child.stderr.on('data', chunk => {
        stderr += chunk.toString();
        if (stderr.length > 100_000) stderr = stderr.slice(-100_000);
      });
      child.on('error', error => finish(reject, error));
      child.on('close', (code, signal) => {
        if (code !== 0) {
          return finish(reject, new Error(
            `CZDS drop import worker exited ${signal || code}: ${(stderr || stdout).trim().slice(-2000)}`
          ));
        }
        try {
          const line = stdout.trim().split('\n').filter(Boolean).at(-1);
          finish(resolve, JSON.parse(line));
        } catch (error) {
          finish(reject, new Error(`CZDS drop import worker returned invalid JSON: ${error.message}`));
        }
      });
    });
  } catch (err) {
    console.warn(`[CZDS] Drop candidate import skipped (${reason}):`, err.message);
    return { ok: false, error: err.message };
  }

  if (!importedDrops.selected) {
    return { ok: true, imported: 0, selected: 0 };
  }

  const byTldText = Object.entries(importedDrops.byTld || {})
    .map(([tld, n]) => `${tld}:${n}`)
    .join(', ') || 'no tld summary';
  console.log(`[CZDS] Imported ${importedDrops.selected.toLocaleString()} dropped candidate rows (${byTldText})`);
  bustCache();
  invalidateStatsCache();

  if (options.triggerAvailability === false) return { ok: true, ...importedDrops };

  const result = startExpiredAvailabilityWorker(`czds-drop-import-${reason}`, {
    tlds: importedDropTlds(importedDrops),
    limit: options.availabilityLimit || process.env.DOMAINSCOUT_CZDS_EXPIRED_AVAILABILITY_LIMIT || 2000,
    concurrency: options.concurrency || process.env.DOMAINSCOUT_CZDS_EXPIRED_AVAILABILITY_CONCURRENCY || 2,
    delayMs: options.delayMs ?? process.env.DOMAINSCOUT_CZDS_EXPIRED_AVAILABILITY_DELAY_MS ?? 1000,
  });
  if (!result.ok) {
    console.log(`[ExpiredAvailability] CZDS drop refresh skipped: ${result.message}`);
  }
  return { ok: true, ...importedDrops, availability: result };
}

app.post('/api/czds-sync', requireAuth, async (req, res) => {
  if (czdsSyncRunning) return res.status(409).json({ error: 'CZDS sync already running' });
  if (!process.env.CZDS_USER || !process.env.CZDS_PASS) {
    return res.status(400).json({ error: 'CZDS_USER and CZDS_PASS are required in .env' });
  }
  const full = req.query.full === '1' || req.body?.full === true;
  const tlds = String(req.query.tlds || req.body?.tlds || '').trim();
  startCzdsSync(full ? 'manual full' : 'manual fast', {
    fast: !full,
    includeHeavy: full,
    tlds,
  });
  res.json({
    ok: true,
    mode: full ? 'full' : 'fast',
    tlds: tlds || null,
    message: full
      ? 'Full CZDS sync started. This includes heavyweight zones and can run for hours.'
      : 'Fast CZDS sync started. Heavyweight zones are deferred; research fills from smaller zones first.',
  });
});

function startPrefixScan(prefix, { force = false } = {}) {
  const cleanPrefix = normalizePrefix(prefix);
  if (!cleanPrefix || cleanPrefix.length < 2) return { ok: false, error: 'Enter a prefix with 2+ characters' };
  if (prefixScanRunning) {
    return { ok: false, error: `Deep prefix scan already running for "${prefixScanPrefix}"` };
  }
  if (!process.env.CZDS_USER || !process.env.CZDS_PASS) {
    return { ok: false, error: 'CZDS_USER and CZDS_PASS are required in .env' };
  }

  const script = path.join(__dirname, 'czds-prefix-scan.js');
  const childArgs = [script, `--prefix=${cleanPrefix}`];
  if (force) childArgs.push('--force');

  let command = process.execPath;
  let args = childArgs;
  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/nice')) {
    command = '/usr/bin/nice';
    args = ['-n', '10', process.execPath, ...childArgs];
  }

  prefixScanRunning = true;
  prefixScanPrefix = cleanPrefix;
  console.log(`[PrefixScan] Starting deep prefix scan for "${cleanPrefix}" in worker process...`);
  prefixScanChild = spawn(command, args, {
    cwd: path.join(__dirname, '..'),
    env: process.env,
    stdio: 'inherit',
  });
  prefixScanChild.on('exit', (code, signal) => {
    console.log(`[PrefixScan] Worker finished for "${cleanPrefix}" (${signal || code})`);
    prefixScanRunning = false;
    prefixScanChild = null;
    prefixScanPrefix = null;
    bustCache();
  });
  prefixScanChild.on('error', (err) => {
    console.error('[PrefixScan] Worker failed to start:', err.message);
    prefixScanRunning = false;
    prefixScanChild = null;
    prefixScanPrefix = null;
  });
  return { ok: true, prefix: cleanPrefix };
}

app.post('/api/research-prefix-sync', requireAuth, async (req, res) => {
  const prefix = req.query.prefix || req.body?.prefix || '';
  const force = req.query.force === '1' || req.body?.force === true;
  const result = startPrefixScan(prefix, { force });
  if (!result.ok) return res.status(409).json(result);
  res.json({
    ok: true,
    prefix: result.prefix,
    message: `Deep prefix scan started for "${result.prefix}". Research will fill as each TLD is streamed.`,
  });
});

// ── Cron: auctions/market/expiry every 6h, CZDS zone universe daily ─────────
// GUARD: a full scrape's WAL grew to ~2.5GB and filled the 5GB volume, crash-
// looping the app. Skip the scrape unless there's real headroom (and allow it
// to be disabled entirely). The durable fix is a larger volume; until then a
// re-scrape on a near-full disk is worse than slightly stale data.
const SCRAPE_MIN_FREE_MB = Number(process.env.DOMAINSCOUT_SCRAPE_MIN_FREE_MB || 3500);
// Full discovery and CZDS builds are intentionally operator-triggered by default.
// They parse/merge million-row feeds and can consume several GB of heap/WAL; the
// lightweight provider cache refreshes above keep current auction views fresh.
// Builders that have explicitly sized a device/volume may opt in with `=1`.
const HEAVY_REFRESH_CRON_ENABLED = process.env.DOMAINSCOUT_HEAVY_REFRESH_CRON_ENABLED === '1';
const CZDS_SYNC_CRON_ENABLED = process.env.DOMAINSCOUT_CZDS_SYNC_CRON_ENABLED === '1';
// Incident 2026-09-24: this gate defaulted OFF, silently disabling automatic GoDaddy
// refresh in any env that never set the var (including prod) until 23h-stale
// inventory was noticed. Default ON; opt OUT with `=0` for a real reason (e.g. an
// undersized volume).
const BACKGROUND_BULK_REFRESH_ENABLED = process.env.DOMAINSCOUT_BACKGROUND_BULK_REFRESH_ENABLED !== '0';
function volumeFreeMB() {
  try { const s = fs.statfsSync(DATA_BASE_PATH); return (s.bfree * s.bsize) / 1e6; }
  catch { return Infinity; }
}

// Keep the GoDaddy CLOSEOUT data current by refreshing only its cache FILE from
// the live feed — never the big SQLite DB. This sidesteps the volume problem
// entirely (the agent closeout endpoint reads this cache, not the DB) so the
// daily picks reflect what's actually buyable today instead of a stale snapshot.
let _closeoutRefreshInFlight = false;
function refreshCloseoutCacheLive(reason) {
  if (_closeoutRefreshInFlight) return;
  if (readActiveGoDaddyRefreshLock()) {
    console.log(`[CloseoutLive] skipped (${reason}) — full GoDaddy refresh is running`);
    return;
  }
  const freeMB = volumeFreeMB();
  if (freeMB < 300) { console.log(`[CloseoutLive] skipped — only ${Math.round(freeMB)}MB free`); return; }
  _closeoutRefreshInFlight = true;
  // Run the fetch + cache rebuild OFF-MAIN. Inline, writeGoDaddyInventoryCache sorts ~273k
  // rows and synchronously JSON.stringify's + writeFileSync's two ~90MB files — a ~1.7s
  // event-loop freeze every 2h. The child writes the files atomically (tmp+rename); we
  // re-parse off the new mtime on exit. Closeout-only, so it stays as light as the old
  // inline fetch (NOT the full --godaddy-cache-only refresh which re-downloads auctions too).
  const child = spawn(process.execPath, [path.join(__dirname, '../scripts/refresh-closeout.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DOMAINSCOUT_SCRAPE_REASON: reason },
    stdio: ['inherit', 'pipe', 'inherit'],
  });
  let count = 0;
  child.stdout.on('data', (buf) => {
    process.stdout.write(buf);
    const m = String(buf).match(/\[refresh-closeout:count\] (\d+)/);
    if (m) count = parseInt(m[1], 10) || 0;
  });
  child.on('exit', (code) => {
    _closeoutRefreshInFlight = false;
    if (code === 0 && count > 0) {
      try {
        db.prepare('INSERT INTO scrape_log (stream, domains_found, domains_new, error) VALUES (@s, @f, 0, NULL)')
          .run({ s: 'godaddy-closeout', f: count });
      } catch { /* scrape_log is cosmetic; cache freshness is what matters */ }
      bustCache();
      invalidateStatsCache();
      console.log(`[CloseoutLive] refreshed ${count} live closeouts (${reason})`);
      prewarmGoDaddyQueryWorker(['godaddy-closeout']);
    } else if (code !== 2) {
      console.warn(`[CloseoutLive] refresh child exited ${code} (${reason})`);
    }
  });
  child.on('error', (err) => { _closeoutRefreshInFlight = false; console.warn(`[CloseoutLive] spawn failed (${reason}):`, err.message); });
}

// Refresh every required GoDaddy stream on boot when its verified snapshot is due.
// A serveable snapshot is exposed to the desktop first: starting the 800k-row refresh
// while the opening query worker was still cold could starve every HTTP request for
// minutes. The source-agnostic gate retains immediate repair for missing snapshots,
// then lets the existing in-memory worker keep serving the prior verified generation
// while an atomic replacement is built in the background.
function goDaddyFreshnessWatchdog() {
  if (readActiveGoDaddyRefreshLock()) return;
  const requiredStreams = ['godaddy-auction', 'godaddy-closeout'];
  for (const stream of requiredStreams) {
    const meta = getGoDaddyInventoryCacheMeta(stream);
    const ageMs = Number.isFinite(meta?.ageMs) ? meta.ageMs : Infinity;
    if (ageMs <= GODADDY_SERVE_MAX_AGE_MS) continue;
    const lastAttempt = meta?.lastAttempt || null;
    const lastFailed = lastAttempt?.status === 'failed';
    if (!BACKGROUND_BULK_REFRESH_ENABLED || lastFailed) {
      console.error(
        `[GoDaddy:STALE] stream=${stream} ageMs=${ageMs} maxAgeMs=${GODADDY_SERVE_MAX_AGE_MS} ` +
        `automaticRefreshEnabled=${BACKGROUND_BULK_REFRESH_ENABLED} ` +
        `lastAttempt=${lastAttempt ? JSON.stringify({ status: lastAttempt.status, reason: lastAttempt.reason, startedAt: lastAttempt.startedAt, completedAt: lastAttempt.completedAt }) : 'none'} ` +
        `lastFailure=${lastFailed ? JSON.stringify({ error: lastAttempt.error, completedAt: lastAttempt.completedAt }) : 'none'}`
      );
    }
  }
}
scheduleStartupRefresh({
  provider: 'godaddy-inventory',
  inspectSnapshot: () => goDaddyInventoryMeta(),
  isReady: () => goDaddyQueryReadiness().readyByStream['godaddy-auction'] === true,
  serveableDelayMs: 15_000,
  missingDelayMs: 1_000,
  readinessPollMs: 1_000,
  maxReadyWaitMs: 60_000,
  startRefresh: () => {
    if (!BACKGROUND_BULK_REFRESH_ENABLED) {
      console.log('[GoDaddy] automatic bulk refresh disabled (DOMAINSCOUT_BACKGROUND_BULK_REFRESH_ENABLED=0)');
      return;
    }
    lastGoDaddyBackgroundScheduleAt = new Date().toISOString();
    const result = startGoDaddyRefreshWorker('startup-current-inventory', {
      maxAgeMs: GODADDY_BACKGROUND_REFRESH_MAX_AGE_MS,
    });
    if (!result.started && !result.running) {
      console.log('[GoDaddy] startup refresh skipped — verified cache is current');
    }
  },
});
setInterval(() => {
  if (BACKGROUND_BULK_REFRESH_ENABLED) {
    lastGoDaddyBackgroundScheduleAt = new Date().toISOString();
    startGoDaddyRefreshWorker('background-current-inventory', {
      maxAgeMs: GODADDY_BACKGROUND_REFRESH_MAX_AGE_MS,
    });
  }
  goDaddyFreshnessWatchdog();
}, 5 * 60_000);

// Closeouts have a much smaller hourly feed, so retain their lightweight two-hour
// refresh in addition to the full inventory freshness contract above.
cron.schedule('15 */2 * * *', () => refreshCloseoutCacheLive('scheduled'));

// Practically-live bids: every 5 min refresh the HOT set — auctions that actually have
// bids (the live action; ~1-2k) plus anything in its final hour — through the warmed
// browser, into live_listing_cache. NOT the whole board (the daily feed already covers
// the 530k dormant $1/0-bid listings; live-polling all of them would get the session
// blocked). On-view requests (POST /api/live-listings) keep whatever you're looking at
// fresher still. Disabled if the live browser is unavailable (e.g. Railway).
let _liveHotInFlight = false;
async function pollHotListings(reason) {
  if (!liveListings.ENABLED || _liveHotInFlight) return;
  _liveHotInFlight = true;
  try {
    // The production table can be large enough for this selection to run for minutes.
    // Keep it on the existing read-only worker so the desktop and health routes remain
    // responsive while the hot set is being calculated.
    const rows = await dbReadQuery(`
      SELECT auction_url FROM domains
      WHERE stream='godaddy-auction' AND auction_url IS NOT NULL AND auction_end > datetime('now')
        AND (bid_count > 0 OR auction_end <= datetime('now','+1 hour'))
    `, {}, 120_000);
    const ids = [];
    for (const r of rows) { const id = listingIdFromUrl(r.auction_url); if (id) ids.push(id); }
    if (!ids.length) return;
    let updated = 0;
    for (let i = 0; i < ids.length; i += 300) {
      const res = await liveListings.fetchLive(ids.slice(i, i + 300));
      if (!res.ok) { console.warn(`[LiveBids] ${reason}: unavailable (${res.unavailable})`); break; }
      if (storeLiveResults(res.results)) updated += res.results.length;
    }
    if (updated) console.log(`[LiveBids] ${reason}: refreshed ${updated}/${ids.length} hot listings`);
  } catch (e) { console.warn('[LiveBids] poll failed:', e.message); }
  finally { _liveHotInFlight = false; }
}
if (liveListings.ENABLED) {
  setTimeout(() => pollHotListings('startup'), 45_000);
  cron.schedule('*/5 * * * *', () => pollHotListings('scheduled-5m'));
}
cron.schedule('0 */6 * * *', () => {
  if (!HEAVY_REFRESH_CRON_ENABLED) {
    return console.log('[Cron] Discovery scrape disabled (DOMAINSCOUT_HEAVY_REFRESH_CRON_ENABLED=1 to opt in)');
  }
  if (process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') {
    return console.log('[Cron] Scrape disabled (DOMAINSCOUT_DISABLE_SCRAPE_CRON=1)');
  }
  const freeMB = volumeFreeMB();
  if (freeMB < SCRAPE_MIN_FREE_MB) {
    return console.log(`[Cron] Scrape skipped — only ${Math.round(freeMB)}MB free (need ${SCRAPE_MIN_FREE_MB}MB; a scrape WAL can exceed 2GB).`);
  }
  const result = startScrapeWorker('scheduled', { includeCZDS: false });
  if (!result.ok) {
    console.log(`[Cron] Skipping — ${result.message}${result.pid ? ` (pid ${result.pid})` : ''}`);
  }
});

// Namecheap's complete inventory is independent of the slower discovery/enrichment
// scrape. Refresh it hourly and validate the whole cursor chain before publishing.
// This is a provider snapshot refresh (files, not the SQLite corpus), so it follows
// the same default-on gate as GoDaddy's. It used to sit behind the opt-in heavy
// discovery gate, which left the cloud refreshing Namecheap only on restart.
const NAMECHEAP_REFRESH_EVERY_HOURS = Math.max(1, Math.min(24, parseInt(process.env.DOMAINSCOUT_NAMECHEAP_REFRESH_EVERY_HOURS || '1', 10) || 1));
cron.schedule('10 * * * *', () => {
  if (!BACKGROUND_BULK_REFRESH_ENABLED) return;
  if (process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') return;
  if (NAMECHEAP_REFRESH_EVERY_HOURS > 1 && (new Date().getUTCHours() % NAMECHEAP_REFRESH_EVERY_HOURS) !== 0) return;
  const result = startScrapeWorker('namecheap-hourly-current-inventory', { namecheapOnly: true });
  if (!result.ok) console.log(`[Namecheap] Hourly refresh skipped — ${result.message}`);
});

// Dynadot's complete auction board, read in public filter slices.
cron.schedule('40 */4 * * *', () => {
  if (!BACKGROUND_BULK_REFRESH_ENABLED) return;
  if (process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') return;
  const result = startScrapeWorker('dynadot-scheduled-current-inventory', { dynadotOnly: true });
  if (!result.ok) console.log(`[Dynadot] Scheduled refresh skipped — ${result.message}`);
});

// DropCatch active public auctions (Dropped) + PreRelease expiring auctions.
cron.schedule('25 */4 * * *', () => {
  if (!BACKGROUND_BULK_REFRESH_ENABLED) return;
  if (process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') return;
  const result = startScrapeWorker('dropcatch-scheduled-current-inventory', { dropcatchOnly: true });
  if (!result.ok) console.log(`[DropCatch] Scheduled refresh skipped — ${result.message}`);
});

// Complete next-5-to-6-day Pending Delete drop queue (SnapNames deletinglist.zip).
cron.schedule('50 */6 * * *', () => {
  if (!BACKGROUND_BULK_REFRESH_ENABLED) return;
  if (process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') return;
  const result = startScrapeWorker('pending-delete-scheduled-current-inventory', { pendingDeleteOnly: true });
  if (!result.ok) console.log(`[PendingDeleteFeed] Scheduled refresh skipped — ${result.message}`);
});

// A venue whose board has gone stale is retried without waiting for its next
// slot, and says so in the log; /api/health carries the same state.
setInterval(() => {
  if (!BACKGROUND_JOBS_ENABLED || !BACKGROUND_BULK_REFRESH_ENABLED || process.env.DOMAINSCOUT_DISABLE_SCRAPE_CRON === '1') return;
  for (const stream of ['namecheap-auction', 'dynadot-auction', 'dropcatch-auction', 'pending-delete-drops']) {
    if (stream === 'dynadot-auction' && !dynadotBoardConfigured()) continue;
    const health = largeProviderSnapshotHealth(stream);
    if (!health || health.current) continue;
    console.error(`[AuctionVenues:STALE] stream=${stream} status=${health.status} lastAttempt=${JSON.stringify(health.lastAttempt ? { status: health.lastAttempt.status, completedAt: health.lastAttempt.completedAt, error: health.lastAttempt.error } : null)}`);
    startProviderBoardRefresh(stream, 'stale-board-repair');
  }
}, 30 * 60_000).unref();

// Flagged names are the reason the boards exist, so every Saved (star) and watched
// (eye) name is also looked up by name at Dynadot: an exact public lookup per name,
// paced, independent of whether the Dynadot board itself is configured.
const SAVED_WATCH_PACE_MS = 1200;
const savedListingWatch = { lastRunAt: null, lastOkAt: null, checked: 0, listed: [], error: null, running: false };
async function watchFlaggedNamesAtDynadot(reason) {
  if (savedListingWatch.running) return;
  savedListingWatch.running = true;
  try {
    const flagged = new Set(savedDomains(db).map(row => row.domain));
    try { for (const row of watchlist.names()) flagged.add(row.domain); } catch (err) { console.error('[FlaggedWatch] watchlist read failed:', err.message); }
    const names = [...flagged].slice(0, 400);
    const found = [];
    let failures = 0;
    let lastError = null;
    for (const name of names) {
      try {
        const listing = await lookupDynadotListing(name);
        if (listing) found.push(listing);
      } catch (err) { failures += 1; lastError = err.message; }
      await new Promise(resolve => setTimeout(resolve, SAVED_WATCH_PACE_MS));
    }
    const updated = applyCurrentListingsToSaved(db, found);
    const savedNow = new Set(updated.map(u => u.domain));
    const stored = upsertCurrentListings(db, found.filter(row => !savedNow.has(row.domain)));
    if (updated.length || stored) {
      console.log(`[FlaggedWatch] ${reason}: listed at Dynadot — ${found.map(row => `${row.domain} (ends ${row.auction_end})`).join(', ')}`);
      bustCache();
    }
    savedListingWatch.checked = names.length;
    savedListingWatch.listed = found.map(row => ({ domain: row.domain, endsAt: row.auction_end }));
    savedListingWatch.lastRunAt = new Date().toISOString();
    savedListingWatch.error = failures ? `${failures} of ${names.length} lookups failed: ${lastError}` : null;
    if (failures === 0) savedListingWatch.lastOkAt = savedListingWatch.lastRunAt;
    if (failures) console.error(`[FlaggedWatch] ${reason}: ${savedListingWatch.error}`);
    db.prepare('INSERT INTO scrape_log (stream, domains_found, domains_new, error) VALUES (?, ?, ?, ?)')
      .run('dynadot-flagged-watch', names.length, found.length, savedListingWatch.error);
  } catch (err) {
    savedListingWatch.lastRunAt = new Date().toISOString();
    savedListingWatch.error = err.message;
    console.error(`[FlaggedWatch] ${reason} failed:`, err.message);
  } finally {
    savedListingWatch.running = false;
  }
}
if (BACKGROUND_JOBS_ENABLED) setTimeout(() => watchFlaggedNamesAtDynadot('startup'), 90_000).unref();
cron.schedule('*/20 * * * *', () => watchFlaggedNamesAtDynadot('scheduled-20m'));

const AUCTION_VENUE_STREAMS = ['godaddy-auction', 'namecheap-auction', 'dynadot-auction', 'dropcatch-auction', 'pending-delete-drops'];
function auctionVenueHealth() {
  const venues = {};
  let ok = true;
  for (const stream of AUCTION_VENUE_STREAMS) {
    const health = largeProviderSnapshotHealth(stream);
    const lastAttempt = health?.lastAttempt || null;
    const active = stream === 'godaddy-auction' ? null : readActiveRefreshLane(stream);
    // Dynadot's complete board comes from the account API; without its key the
    // venue is covered by the by-name watch of flagged names below.
    const configured = stream !== 'dynadot-auction' || dynadotBoardConfigured();
    if (configured && !health?.current) ok = false;
    venues[stream] = {
      board: configured ? 'complete' : 'not-configured',
      coverage: configured ? 'every listing' : 'flagged names only, by name (set DOMAINSCOUT_DYNADOT_API_KEY for the complete board)',
      status: health?.status || 'missing',
      current: Boolean(health?.current),
      rows: health?.count || 0,
      lastSuccessAt: health?.verifiedAt || null,
      ageMinutes: Number.isFinite(health?.ageMs) ? Math.round(health.ageMs / 60_000) : null,
      maxAgeMinutes: health ? Math.round(health.maxAgeMs / 60_000) : null,
      reason: health?.reason || null,
      refreshing: Boolean(active) || lastAttempt?.status === 'running',
      lastAttempt: lastAttempt ? {
        status: lastAttempt.status,
        reason: lastAttempt.reason || null,
        startedAt: lastAttempt.startedAt || null,
        completedAt: lastAttempt.completedAt || null,
        error: lastAttempt.error || null,
      } : null,
    };
  }
  const watchAgeMs = savedListingWatch.lastOkAt ? Date.now() - Date.parse(savedListingWatch.lastOkAt) : null;
  const watchOk = !BACKGROUND_JOBS_ENABLED || (watchAgeMs == null ? process.uptime() < 600 : watchAgeMs < 90 * 60_000);
  return {
    ok: ok && watchOk,
    venues,
    flaggedNameWatch: { ok: watchOk, venue: 'dynadot', everyMinutes: 20, ...savedListingWatch },
  };
}

cron.schedule(EXPIRED_AVAILABILITY_CRON, () => {
  if (!EXPIRED_AVAILABILITY_ENABLED) {
    return console.log('[ExpiredAvailability] Scheduled refresh disabled');
  }
  const result = startExpiredAvailabilityWorkerIfDue('scheduled-hourly', {
    limit: process.env.DOMAINSCOUT_SCHEDULED_EXPIRED_AVAILABILITY_LIMIT || 1000,
  });
  if (!result.ok) {
    console.log(`[ExpiredAvailability] Scheduled refresh skipped: ${result.message}${result.pid ? ` (pid ${result.pid})` : ''}`);
  } else if (result.noop) {
    console.log(`[ExpiredAvailability] Scheduled refresh skipped: ${result.message}`);
  }
});

cron.schedule(EXPIRED_DOGFOOD_CRON, () => {
  const result = startExpiredDogfood('scheduled-hourly');
  if (!result.ok && !result.disabled && !result.running) {
    console.log('[Dogfood] Scheduled expired verifier skipped');
  }
});

cron.schedule(DROP_FEED_CRON, () => {
  const result = startDroppedFeedSync('scheduled', { days: 2 });
  if (!result.ok && !result.disabled && !result.running) {
    console.log(`[DroppedFeed] Scheduled sync skipped: ${result.message}`);
  }
});

cron.schedule('*/10 * * * *', () => {
  refreshStatsCache({ force: true });
});

// Offset this DB-writing maintenance from five-minute provider refresh boundaries.
cron.schedule('7,22,37,52 * * * *', () => {
  runCzdsDropImportMaintenance('scheduled');
});

cron.schedule('15 2 * * *', () => {
  if (!CZDS_SYNC_CRON_ENABLED) {
    return console.log('[Cron] CZDS sync disabled (DOMAINSCOUT_CZDS_SYNC_CRON_ENABLED=1 to opt in)');
  }
  startCzdsSync('daily full', { fast: false, includeHeavy: true });
});

// Public NRD daily importer. Enabled by default on Railway; installed devices
// can explicitly opt in using DOMAINSCOUT_NRD_IMPORT_ENABLED=1.
// Existing local CZDS data stays on its original path:
// the mac keeps its authoritative CZDS diffs plus the manual python backfill
// (scripts/nrd-backfill.py); this observational lane fills the same
// DomainLab tables from the public WhoisDS feed when CZDS cannot run (the
// zone universe cannot fit the Railway volume — see startCzdsSync above).
const NRD_IMPORT_ENABLED = nrdImportEnabled();
console.log(NRD_IMPORT_ENABLED
  ? '[NRD] Public daily-feed import enabled'
  : '[NRD] Public daily-feed import disabled; set DOMAINSCOUT_NRD_IMPORT_ENABLED=1 to opt in');
let _nrdDb = null;
function getNrdDb() {
  if (_nrdDb) return _nrdDb;
  const Database = require('better-sqlite3');
  _nrdDb = new Database(path.join(DATA_BASE_PATH, 'zone_index.db'));
  _nrdDb.pragma('busy_timeout = 30000');
  return _nrdDb;
}

cron.schedule('15 * * * *', () => {
  if (!NRD_IMPORT_ENABLED) return;
  runNrdTopUp(getNrdDb(), { days: 3 })
    .then(summary => {
      const imported = (summary.results || []).filter(r => r.imported).length;
      console.log(`[NRD] Nightly top-up: ${imported}/${(summary.results || []).length} days imported`);
    })
    .catch(err => console.warn('[NRD] Nightly top-up failed:', err.message));
});

const RECON_ENABLED = Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH) && process.env.DOMAINSCOUT_SALE_WATCH_RECON_ENABLED !== '0';
console.log(RECON_ENABLED
  ? '[SaleWatchRecon] Cloud reconstruction lane enabled (Railway)'
  : '[SaleWatchRecon] Cloud reconstruction lane disabled (not Railway or DOMAINSCOUT_SALE_WATCH_RECON_ENABLED=0)');
let _saleWatchReconDb = null;
const saleWatchMigration = require('./sale-watch-schema-migration');
const SALE_WATCH_RECON_UNIVERSE_DIR = path.join(DATA_BASE_PATH, 'sale-watch-universe');
// 2026-11-07 outage: ensureReconstructionSchema (ALTER/UPDATE/partial CREATE
// INDEX on a 21 GB sale_watch.db) ran here, before listen, and the server never
// answered /api/health. Schema work now runs only in the off-main migration
// child (server/sale-watch-schema-migration.js, started after listen); until it
// commits this throws SaleWatchMigrationPendingError and every lane/route that
// needs the handle reports itself pending instead of blocking.
function getSaleWatchReconDb() {
  if (_saleWatchReconDb) return _saleWatchReconDb;
  saleWatchMigration.assertMigrationReady();
  const Database = require('better-sqlite3');
  _saleWatchReconDb = new Database(path.join(DATA_BASE_PATH, 'sale_watch.db'));
  _saleWatchReconDb.pragma('busy_timeout = 30000');
  configureSaleWatchDb(_saleWatchReconDb);
  return _saleWatchReconDb;
}
// Runs fn now when the boot schema migration has committed, otherwise logs
// pending and runs it once the migration is ready (never blocks, never throws).
function afterSaleWatchMigration(label, fn) {
  if (saleWatchMigration.isMigrationReady()) return fn();
  console.log(`[SaleWatchRecon] ${label} pending: schema migration ${saleWatchMigration.migrationState().status}; will run when it completes`);
  return saleWatchMigration.whenMigrationReady().then(() => fn());
}
function migrationPendingReply(err, res) {
  if (!err || err.code !== 'SALE_WATCH_MIGRATION_PENDING') return false;
  res.set('Retry-After', '30');
  res.status(503).json({ status: 'pending', error: 'sale-watch-migration-pending', migration: err.migration });
  return true;
}

cron.schedule('15 5 * * *', () => {
  if (!RECON_ENABLED) return;
  // Run in an isolated child process (server/db-jobs.js) so chunked SQLite
  // write transactions and busy_timeout waits on sale_watch.db never stall the
  // main Express event loop or time out /api/public/live-sites.
  Promise.resolve(afterSaleWatchMigration('daily pass', () => require('./db-jobs').runDbJob('sale-watch-daily-universe-pass', {
    args: {
      saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'),
      universeDir: SALE_WATCH_RECON_UNIVERSE_DIR,
    },
    timeoutMs: 2 * 60 * 60_000,
  })))
    .then(done => {
      if (!done || !done.ok) {
        console.warn('[SaleWatchRecon] daily pass failed:', done?.error || 'unknown error');
        return;
      }
      const summary = done.result || {};
      console.log(`[SaleWatchRecon] daily pass: ${summary.ran ? `day ${summary.day} (${summary.exits || 0} exits, ${summary.entries || 0} entries)` : `skipped (${summary.reason})`}`);
    })
    .catch(err => console.warn('[SaleWatchRecon] daily pass failed:', err.message));
});

cron.schedule('50 4 * * *', () => {
  if (!RECON_ENABLED) return;
  // In a child process with its own connection (server/db-jobs.js): the deletes scan the two largest
  // Sale Watch tables, and on this thread they left every request unanswered until they finished.
  try {
    saleWatchMigration.assertMigrationReady();
    require('./db-jobs').runDbJob('sale-watch-retention', {
      args: {
        saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'),
        universeDir: process.env.DOMAINSCOUT_UNIVERSE_DIR || path.join(DATA_BASE_PATH, 'universe'),
      },
      timeoutMs: 6 * 60 * 60_000,
    })
      .then(done => (done.ok
        ? console.log(`[SaleWatchRecon] retention: ${JSON.stringify(done.result)}`)
        : console.warn('[SaleWatchRecon] retention failed:', done.error)));
  } catch (err) {
    console.warn('[SaleWatchRecon] retention failed:', err.message);
  }
  // Atomic-write leftovers from a process that died mid-write (e.g. a stale
  // 2026-10-29.txt.gz.tmp-*) are never reclaimed otherwise. Bounded readdir;
  // the data dir sweep is limited to the discovery file's own temp names.
  try {
    const { sweepStaleTempFiles } = require('./sale-watch-retention');
    const universe = sweepStaleTempFiles([SALE_WATCH_RECON_UNIVERSE_DIR]);
    const discovery = sweepStaleTempFiles([path.dirname(SALE_WATCH_DISCOVERY_PATH)], { prefixes: [`${path.basename(SALE_WATCH_DISCOVERY_PATH)}.`] });
    const removed = universe.removed.length + discovery.removed.length;
    const errors = [...universe.errors, ...discovery.errors];
    console.log(`[SaleWatchRecon] temp sweep: removed ${removed}${errors.length ? `, errors ${JSON.stringify(errors)}` : ''}`);
  } catch (err) {
    console.warn('[SaleWatchRecon] temp sweep failed:', err.message);
  }
});

cron.schedule('40 * * * *', () => {
  if (!RECON_ENABLED) return;
  runScheduledProbeWave('hourly');
});

// Dirty assessments must drain within the freshness bound (60 min) whoever
// dirtied them. Waves request a pass only at their own ingest and probe ends,
// so rows dirtied between waves (inspections, universe imports, a long probe
// stage) used to wait for the next wave. This asks the indexer worker for an
// assessments-only pass every 15 minutes: dirty rows come from the dirty
// index, so an idle pass costs a few indexed reads. Requests made while a
// pass runs coalesce into one follow-up; nothing here opens a database handle
// on this thread.
cron.schedule('5,20,35,50 * * * *', () => {
  if (!RECON_ENABLED || !saleWatchMigration.isMigrationReady()) return;
  try {
    require('./sale-watch-search-indexer').requestSearchIndexPass(
      { name: path.join(DATA_BASE_PATH, 'sale_watch.db'), memory: false },
      { pass: 'dirty-drain', options: { search: false, probeBacklog: false, candidateKeys: false, destinationDays: false } });
  } catch (err) {
    console.warn('[SaleWatchRecon] dirty-drain pass request failed:', err.message);
  }
});

// Build/upgrade the candidate tape's per-day census off the HTTP thread as
// soon as the schema lane is ready.  This is a one-time/versioned pass; the
// installed triggers keep it exact afterwards.  Keeping it separate from the
// search backlog means a large deployment can make /candidates bounded
// without waiting for every historical search document to be restamped.
setTimeout(() => {
  if (!RECON_ENABLED) return;
  Promise.resolve(afterSaleWatchMigration('destination-day census', () => {
    const request = require('./sale-watch-search-indexer').requestSearchIndexPass(
      { name: path.join(DATA_BASE_PATH, 'sale_watch.db'), memory: false },
      { pass: 'destination-day-census', options: {
        search: false, assessments: false, probeBacklog: false,
        candidateKeys: false, destinationDays: true, ledger: false,
      } });
    return request.promise;
  })).then(result => {
    if (result?.error) console.warn(`[SaleWatchRecon] destination-day census failed: ${result.error}`);
    else console.log(`[SaleWatchRecon] destination-day census: ${JSON.stringify(result?.destinationDays || { current: true })}`);
  }).catch(err => console.warn('[SaleWatchRecon] destination-day census request failed:', err.message));
}, 15_000);

// One entry point for every scheduled probe wave. A wave that errors or
// records stage errors schedules exactly one bounded-backoff retry (5, 10,
// 20, then 40 minutes; see waveRetryDelayMs) instead of waiting silently for
// the next hourly slot; consecutive failures stay visible in
// coverage.reconstruction.wave (waveHealth) until a clean wave clears them.
let saleWatchWaveRetryTimer = null;
let saleWatchWaveAdmissionPromise = null;
let saleWatchWaveAdmission = null;
// Consecutive failed waves, counted in memory from supervisor results so
// scheduling a retry never reads sale_watch.db on this thread.
let saleWatchWaveFailures = 0;
// Consecutive quick retries for intake stages that lost their lock retries.
let saleWatchIntakeLockRetries = 0;
function saleWatchWaveAdmissionState() {
  return saleWatchWaveAdmission ? {
    ...saleWatchWaveAdmission,
    gate: heavyJobGate.current(),
  } : null;
}
function runScheduledProbeWave(reason) {
  if (saleWatchWaveAdmissionPromise) {
    console.log(`[SaleWatchRecon] ${reason} probe wave coalesced with ${saleWatchWaveAdmission.reason} request`);
    return saleWatchWaveAdmissionPromise;
  }
  if (saleWatchWaveRetryTimer) { clearTimeout(saleWatchWaveRetryTimer); saleWatchWaveRetryTimer = null; }
  if (!saleWatchMigration.isMigrationReady()) {
    console.log(`[SaleWatchRecon] ${reason} probe wave skipped: schema migration ${saleWatchMigration.migrationState().status}`);
    return Promise.resolve({ ran: false, reason: 'migration-pending' });
  }
  // 2026-11-07 outage: the wave ran here on the HTTP thread and a synchronous
  // SQLite / fs.readSync call in disk wait froze /api/health. The wave now runs
  // in a supervised child process with its own sale_watch.db handle; this
  // thread only schedules it, watches its heartbeat and kills it if it hangs.
  // 2026-11-15: it also shares the process-wide memory admission lane with
  // provider refreshes. Waiting is FIFO and the lease remains owned for the
  // actual supervisor promise, including waves longer than the old 45m TTL.
  const requestedAt = new Date().toISOString();
  const priorHolder = heavyJobGate.current();
  saleWatchWaveAdmission = { reason, requestedAt, status: priorHolder ? 'waiting' : 'admitting' };
  if (priorHolder) console.log(`[SaleWatchRecon] ${reason} probe wave deferred behind ${priorHolder.name}`);
  const admitted = runWithHeavyJobGate(heavyJobGate, 'sale-watch-probe-wave', async () => {
    saleWatchWaveAdmission = { reason, requestedAt, admittedAt: new Date().toISOString(), status: 'running' };
    return require('./sale-watch-wave-supervisor').superviseWave({ dbPath: path.join(DATA_BASE_PATH, 'sale_watch.db') });
  });
  saleWatchWaveAdmissionPromise = admitted
    .then(summary => {
      console.log(`[SaleWatchRecon] ${reason} probe wave: ${summary.probed != null ? `${summary.probed} probed, ${summary.detected} detected, ${summary.parkedWatch} parked-watch, ${summary.dropped} dropped, ${summary.rescheduled} rescheduled, ${(summary.stageErrors || []).length} stage errors` : `skipped (${summary.reason})`}`);
      if (summary.reason === 'overlap') return summary;
      // Any finished pass may have changed the ledger: rebuild the daily feed snapshot off-main.
      if (RECON_ENABLED) void saleWatchDailySnapshot.refresh(`wave-${reason}`);
      const failed = summary.reason === 'error' || summary.reason === 'terminated' || (Array.isArray(summary.stageErrors) && summary.stageErrors.length > 0);
      if (!failed) { saleWatchWaveFailures = 0; saleWatchIntakeLockRetries = 0; return summary; }
      saleWatchWaveFailures += 1;
      const recon = require('./sale-watch-reconstruction');
      // An intake stage that lost its lock retries is retried within a minute
      // (bounded), not after the failure backoff or the next hourly slot.
      const delay = recon.waveRetryDelayFor(summary, saleWatchWaveFailures, saleWatchIntakeLockRetries);
      if (recon.intakeLockLost(summary)) saleWatchIntakeLockRetries += 1; else saleWatchIntakeLockRetries = 0;
      console.warn(`[SaleWatchRecon] wave failed (${saleWatchWaveFailures} consecutive); retrying in ${Math.round(delay / 60000)} min`);
      saleWatchWaveRetryTimer = setTimeout(() => { saleWatchWaveRetryTimer = null; if (RECON_ENABLED) runScheduledProbeWave('retry'); }, delay);
      saleWatchWaveRetryTimer.unref?.();
      return summary;
    })
    .catch(err => {
      console.warn(`[SaleWatchRecon] ${reason} probe wave failed:`, err.message);
      return { ran: false, reason: 'error', error: err.message };
    })
    .finally(() => {
      saleWatchWaveAdmissionPromise = null;
      saleWatchWaveAdmission = null;
    });
  return saleWatchWaveAdmissionPromise;
}

// Watchdog repair step 1: request a supervised probe wave. Never starts a
// second wave while one runs (the supervisor reports overlap); the wave runs
// off the main thread, so this answers immediately.
app.post('/api/sale-watch/wave/run', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!RECON_ENABLED) return res.status(409).json({ started: false, reason: 'reconstruction-disabled' });
  if (!saleWatchMigration.isMigrationReady()) return res.status(409).json({ started: false, reason: 'migration-pending', migration: saleWatchMigration.migrationState() });
  if (saleWatchWaveAdmissionPromise) return res.status(409).json({ started: false, reason: 'queued-or-running', admission: saleWatchWaveAdmissionState() });
  const supervisor = require('./sale-watch-wave-supervisor').waveSupervisorState();
  if (supervisor.running) return res.status(409).json({ started: false, reason: 'running', supervisor });
  void runScheduledProbeWave('watchdog');
  res.status(202).json({ started: true, requestedAt: new Date().toISOString() });
});

// ── Registration-cluster mapping lane ────────────────────────────────────────
// Detects kit/family/sweep registration clusters from the NRD tables and maps
// each cohort forward against the market (listed via the universe day-sets,
// sold via the reconstruction tape). Railway-only, like the lanes above.
const REG_CLUSTERS_ENABLED = RECON_ENABLED && process.env.DOMAINSCOUT_REG_CLUSTERS_ENABLED !== '0';
console.log(REG_CLUSTERS_ENABLED
  ? '[RegClusters] Cluster mapping lane enabled (Railway)'
  : '[RegClusters] Cluster mapping lane disabled');
let _regClustersZoneDb = null;
function getRegClustersZoneDb() {
  if (_regClustersZoneDb) return _regClustersZoneDb;
  const Database = require('better-sqlite3');
  _regClustersZoneDb = new Database(path.join(DATA_BASE_PATH, 'zone_index.db'));
  _regClustersZoneDb.pragma('busy_timeout = 30000');
  return _regClustersZoneDb;
}
// ── Sale Watch site sweep ──
// One page load a day for every name that left a seller, in a child process
// (server/sale-watch-site-sweep.js), run back to back. A name whose site has
// newly gone up goes to the front of the probe queue. Lookups use the libuv
// pool, so the child gets a pool sized to its concurrency.
const SITE_SWEEP_ENABLED = RECON_ENABLED && process.env.DOMAINSCOUT_SALE_WATCH_SITE_SWEEP !== '0';
const SITE_SWEEP_CONCURRENCY = Math.max(1, Math.min(256, parseInt(process.env.DOMAINSCOUT_SALE_WATCH_SITE_SWEEP_CONCURRENCY || '128', 10) || 128));
const SITE_SWEEP_BUDGET_MS = Math.max(60_000, Math.min(20 * 60_000, parseInt(process.env.DOMAINSCOUT_SALE_WATCH_SITE_SWEEP_BUDGET_MS || String(8 * 60_000), 10) || (8 * 60_000)));
const SITE_SWEEP_PAUSE_MS = Math.max(5000, Math.min(30 * 60_000, parseInt(process.env.DOMAINSCOUT_SALE_WATCH_SITE_SWEEP_PAUSE_MS || '5000', 10) || 5000));
async function runSiteSweepLoop() {
  for (;;) {
    let pauseMs = SITE_SWEEP_PAUSE_MS;
    try {
      saleWatchMigration.assertMigrationReady();
      const result = await require('./db-jobs').runDbJob('sale-watch-site-sweep', {
        args: { saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'), budgetMs: SITE_SWEEP_BUDGET_MS, concurrency: SITE_SWEEP_CONCURRENCY },
        timeoutMs: Math.max(12 * 60_000, SITE_SWEEP_BUDGET_MS + 4 * 60_000),
        env: { ...process.env, UV_THREADPOOL_SIZE: String(Math.min(128, SITE_SWEEP_CONCURRENCY)) },
      });
      // runDbJob answers { ok, result }: the sweep's counts are in result.
      const counts = result && result.result ? result.result : result;
      console.log(`[SaleWatchSiteSweep] ${JSON.stringify(counts)}`);
      if (!counts || !counts.checked) pauseMs = 10 * 60_000; // every name is current: look again in ten minutes
    } catch (err) {
      console.warn('[SaleWatchSiteSweep] run failed:', err.message);
      pauseMs = 60_000;
    }
    await new Promise(resolve => { const timer = setTimeout(resolve, pauseMs); timer.unref?.(); });
  }
}
if (SITE_SWEEP_ENABLED) { const timer = setTimeout(() => { runSiteSweepLoop(); }, 4 * 60_000); timer.unref?.(); }

// ── Sale Watch listing sweep ──
// One /lander read a day for every name on Afternic nameservers, in a child
// process (server/sale-watch-listing-sweep.js): a listing that closes while
// the name stays there, with a registry change, is a sale the departure lane
// cannot see. The universe is refreshed from the newest stored day first.
const LISTING_SWEEP_ENABLED = RECON_ENABLED && process.env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP !== '0';
const LISTING_SWEEP_CONCURRENCY = Math.max(1, Math.min(4096, parseInt(process.env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_CONCURRENCY || '256', 10) || 256));
async function runListingSweepLoop() {
  let universeCheckedAt = 0;
  for (;;) {
    let pauseMs = 5000;
    try {
      saleWatchMigration.assertMigrationReady();
      const saleWatchDbPath = path.join(DATA_BASE_PATH, 'sale_watch.db');
      if (Date.now() - universeCheckedAt > 60 * 60_000) {
        universeCheckedAt = Date.now();
        const refreshed = await require('./db-jobs').runDbJob('sale-watch-listing-universe', { args: { saleWatchDbPath, domainsDbPath: path.join(DATA_BASE_PATH, 'domains.db') }, timeoutMs: 4 * 60 * 60_000 });
        console.log(`[SaleWatchListingUniverse] ${JSON.stringify(refreshed && refreshed.result ? refreshed.result : refreshed)}`);
      }
      const result = await require('./db-jobs').runDbJob('sale-watch-listing-sweep', {
        args: { saleWatchDbPath, budgetMs: 8 * 60_000, concurrency: LISTING_SWEEP_CONCURRENCY },
        timeoutMs: 20 * 60_000,
      });
      const counts = result && result.result ? result.result : result;
      console.log(`[SaleWatchListingSweep] ${JSON.stringify(counts)}`);
      // Every name of the pass is handed out and a remote worker has yet to report: the pass closes on the next look.
      if (counts && counts.draining) pauseMs = 15_000;
      else if (!counts || counts.idle || counts.blocked || !counts.checked) pauseMs = 10 * 60_000; // nothing due, or blocked: look again in ten minutes
    } catch (err) {
      console.warn('[SaleWatchListingSweep] run failed:', err.message);
      pauseMs = 60_000;
    }
    await new Promise(resolve => { const timer = setTimeout(resolve, pauseMs); timer.unref?.(); });
  }
}
if (LISTING_SWEEP_ENABLED) { const timer = setTimeout(() => { runListingSweepLoop(); }, 6 * 60_000); timer.unref?.(); }
// .ai Spaceship SellerHub + Atom Premium listing-flip sweep (server/sale-watch-ai-market-sweep.js).
const AI_MARKET_SWEEP_ENABLED = LISTING_SWEEP_ENABLED && process.env.DOMAINSCOUT_SALE_WATCH_AI_MARKET_SWEEP !== '0';
async function runAiMarketSweepLoop() {
  let universeCheckedAt = 0;
  for (;;) {
    let pauseMs = 15 * 60_000;
    try {
      saleWatchMigration.assertMigrationReady();
      const saleWatchDbPath = path.join(DATA_BASE_PATH, 'sale_watch.db');
      const refreshUniverse = Date.now() - universeCheckedAt > 60 * 60_000;
      if (refreshUniverse) universeCheckedAt = Date.now();
      const result = await require('./db-jobs').runDbJob('sale-watch-ai-market-sweep', {
        args: { saleWatchDbPath, dataDir: DATA_BASE_PATH, refreshUniverse, budgetMs: 6 * 60_000 },
        timeoutMs: 12 * 60_000,
      });
      const counts = result && result.result ? result.result : result;
      console.log(`[SaleWatchAiMarketSweep] ${JSON.stringify(counts)}`);
      const allDone = counts && counts.providers && Object.values(counts.providers).every(p => !p.total || p.passCompleted);
      pauseMs = allDone ? 30 * 60_000 : 2 * 60_000;
    } catch (err) {
      console.warn('[SaleWatchAiMarketSweep] run failed:', err.message);
      pauseMs = 5 * 60_000;
    }
    await new Promise(resolve => { const timer = setTimeout(resolve, pauseMs); timer.unref?.(); });
  }
}
if (AI_MARKET_SWEEP_ENABLED) { const timer = setTimeout(() => { runAiMarketSweepLoop(); }, 8 * 60_000); timer.unref?.(); }
// Remote workers add source addresses to the same pass (server/sale-watch-listing-remote.js). Each
// exchange is a child process with its own connection; the cloud's own sweep never waits on one.
require('./sale-watch-listing-remote').registerListingSweepRemoteRoutes(app, {
  enabled: LISTING_SWEEP_ENABLED,
  ready: () => saleWatchMigration.assertMigrationReady(),
  parseBody: express.json({ limit: require('./sale-watch-listing-remote').BODY_LIMIT }),
  runJob: request => require('./db-jobs').runDbJob('sale-watch-listing-remote', { args: { saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db') }, input: { request }, timeoutMs: 3 * 60_000 }),
});

async function runRegClustersSequence(reason) {
  // In a child process: both steps walk sale_watch.db and zone_index.db with
  // synchronous statements (the stall watch saw the join hold the site for
  // 11 s). The migration gate still applies before the child opens the file.
  saleWatchMigration.assertMigrationReady();
  const done = await require('./db-jobs').runDbJob('registration-clusters', {
    args: {
      saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'),
      zoneDbPath: path.join(DATA_BASE_PATH, 'zone_index.db'),
      universeDir: SALE_WATCH_RECON_UNIVERSE_DIR,
    },
    timeoutMs: 2 * 60 * 60_000,
  });
  if (!done.ok) throw new Error(done.error);
  const { pass, join } = done.result;
  console.log(`[RegClusters] ${reason} pass: ${pass.ran ? `day ${pass.day} (${pass.kits} kits, ${pass.families} families, ${pass.sweeps} sweeps, ${pass.newMembers} new members)` : `skipped (${pass.reason})`}`);
  console.log(`[RegClusters] ${reason} join: ${join.ran ? `${join.checked} checked, ${join.listed} newly listed, ${join.sold} newly sold` : `skipped (${join.reason || 'unknown'})`}`);
}
cron.schedule('45 5 * * *', () => {
  if (!REG_CLUSTERS_ENABLED) return;
  runRegClustersSequence('daily').catch(err => console.warn('[RegClusters] daily sequence failed:', err.message));
});

// ── Portfolio engine lane ────────────────────────────────────────────────────
// Turns the NRD registration lane into a stage-classified acquisition board:
// which naming grids are forming/mid-curve/late, and which specific .com names
// to hand-register today. Railway-only, like the lanes above; reuses the
// RegClusters zone db handle and the SaleWatchRecon engine db (sale_watch.db).
// ── Sales comps lane ─────────────────────────────────────────
// Feeds DNJournal end-user sale comps (server/sales-comps.js) into the
// portfolio board's price tiers. Railway-only, like the lanes above; owns a
// handle on sale_watch.db via getSaleWatchReconDb(), applying
// ensureCompsSchema once on first use.
const SALES_COMPS_ENABLED = RECON_ENABLED && process.env.DOMAINSCOUT_SALES_COMPS_ENABLED !== '0';
console.log(SALES_COMPS_ENABLED
  ? '[SalesComps] Sales comps lane enabled (Railway)'
  : '[SalesComps] Sales comps lane disabled');
let _salesCompsSchemaReady = false;
function getSalesCompsDb() {
  const salesCompsDb = getSaleWatchReconDb();
  if (!_salesCompsSchemaReady) {
    ensureCompsSchema(salesCompsDb);
    _salesCompsSchemaReady = true;
  }
  return salesCompsDb;
}
async function runSalesCompsRefreshSequence(reason) {
  const result = await runCompsRefresh(getSalesCompsDb());
  console.log(`[SalesComps] ${reason} refresh: year ${result.year}, ${result.pages || 0} pages, ${result.rows || 0} rows${result.error ? ` (error: ${result.error})` : ''}`);
}
// Runs before the 06:30 engine cron below.
cron.schedule('10 6 * * *', () => {
  if (!SALES_COMPS_ENABLED) return;
  runSalesCompsRefreshSequence('daily').catch(err => console.warn('[SalesComps] daily sequence failed:', err.message));
});

const PORTFOLIO_ENGINE_ENABLED = RECON_ENABLED && process.env.DOMAINSCOUT_PORTFOLIO_ENGINE_ENABLED !== '0';
console.log(PORTFOLIO_ENGINE_ENABLED
  ? '[PortfolioEngine] Portfolio engine lane enabled (Railway)'
  : '[PortfolioEngine] Portfolio engine lane disabled');
async function runPortfolioEngineSequence(reason) {
  const engineDb = getSaleWatchReconDb();
  ensureEngineSchema(engineDb);
  const result = await runDailyEngine(engineDb, getRegClustersZoneDb(), {
    siteBudget: parseInt(process.env.DOMAINSCOUT_ENGINE_SITE_BUDGET, 10) || undefined,
  });
  console.log(`[PortfolioEngine] ${reason} run: ${result.ran ? result.summary : 'skipped (already boarded)'}`);
}
cron.schedule('30 6 * * *', () => {
  if (!PORTFOLIO_ENGINE_ENABLED) return;
  runPortfolioEngineSequence('daily').catch(err => console.warn('[PortfolioEngine] daily sequence failed:', err.message));
});

app.get('/api/portfolio-board', (req, res) => {
  try {
    if (!PORTFOLIO_ENGINE_ENABLED) return res.status(503).json({ error: 'engine-unavailable' });
    const engineDb = getSaleWatchReconDb();
    ensureEngineSchema(engineDb); // idempotent; avoids a missing-table warning before the first engine pass
    const board = readBoard(engineDb, { day: req.query.day });
    res.set('Cache-Control', 'no-store');
    if (!board) return res.status(404).json({ error: 'no-board' });
    return res.json(board);
  } catch (err) {
    if (migrationPendingReply(err, res)) return undefined;
    console.warn('[PortfolioEngine] /api/portfolio-board failed:', err.message);
    return res.status(503).json({ error: 'engine-unavailable' });
  }
});

app.get('/api/registration-clusters', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const outcomes = readClusterOutcomes(getSaleWatchReconDb(), { limit });
    res.set('Cache-Control', 'no-store');
    return res.json(outcomes);
  } catch (err) {
    if (migrationPendingReply(err, res)) return undefined;
    console.warn('[PortfolioEngine] /api/registration-clusters failed:', err.message);
    return res.status(503).json({ error: 'clusters-unavailable' });
  }
});

// Stored built-site evidence (server/site-evidence.js owns site_evidence on
// sale_watch.db). Under /api so the agent-token GET path applies.
let siteEvidenceProbeQueue = null;
function getSiteEvidenceProbeQueue() {
  if (!siteEvidenceProbeQueue) {
    const { createProbeQueue } = require('./site-evidence');
    siteEvidenceProbeQueue = createProbeQueue(getSaleWatchReconDb());
  }
  return siteEvidenceProbeQueue;
}

// Agent-client polling contract: call with probe=1 to enqueue a background
// refresh and get an immediate snapshot + { pending, queued }; keep polling
// without probe=1 (or with probe=1 again) until pending reaches 0.
app.get('/api/site-evidence', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const probe = req.query.probe === '1';
    const domains = String(req.query.domains || '')
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, probe ? 100 : 50);
    if (!domains.length) return res.json(probe ? { rows: [], pending: 0, queued: 0 } : { rows: [] });
    const { ensureSiteEvidenceSchema } = require('./site-evidence');
    const siteEvidenceDb = getSaleWatchReconDb();
    ensureSiteEvidenceSchema(siteEvidenceDb);
    const placeholders = domains.map(() => '?').join(',');
    const rows = siteEvidenceDb.prepare(`SELECT domain, checked_at, status, title, final_host, http_status, source, summary FROM site_evidence WHERE domain IN (${placeholders})`).all(...domains);
    if (!probe) return res.json({ rows });
    const rawMaxAgeDays = Number(req.query.maxAgeDays);
    const maxAgeDays = Number.isFinite(rawMaxAgeDays) ? Math.min(365, Math.max(0, rawMaxAgeDays)) : 7;
    const queue = getSiteEvidenceProbeQueue();
    const { queued, pending } = queue.enqueue(domains, { maxAgeDays });
    return res.json({ rows, pending, queued });
  } catch (err) {
    if (migrationPendingReply(err, res)) return undefined;
    console.warn('[PortfolioEngine] /api/site-evidence failed:', err.message);
    return res.status(503).json({ error: 'site-evidence-unavailable' });
  }
});

app.get('/api/sales-comps', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!SALES_COMPS_ENABLED) return res.status(503).json({ error: 'comps-unavailable' });
    const theme = req.query.theme;
    if (theme != null) {
      const themeStr = String(theme);
      if (themeStr.length > 64) {
        return res.status(400).json({ error: 'theme must be a regex string of 64 characters or fewer' });
      }
      try { new RegExp(themeStr); } catch (_) {
        return res.status(400).json({ error: 'theme must be a valid regex string' });
      }
    }
    const wordCountRaw = req.query.wordCount != null ? parseInt(req.query.wordCount, 10) : undefined;
    const wordCount = Number.isFinite(wordCountRaw) ? wordCountRaw : undefined;
    const comps = compsForShape(getSalesCompsDb(), {
      tld: req.query.tld,
      wordCount,
      theme: theme != null ? String(theme) : undefined,
      sinceDate: req.query.since,
    });
    return res.json(comps);
  } catch (err) {
    console.warn('[SalesComps] /api/sales-comps failed:', err.message);
    return res.status(503).json({ error: 'comps-unavailable' });
  }
});

// The source publishes completed daily batches, so one cloud refresh per day is
// sufficient. The corpus warns at 36h, fails closed at 48h, and moves its S3
// latest pointer only after the full rolling window and receipt are durable.
cron.schedule('10 4 * * *', () => {
  recentRegistrationCorpus.refreshIfDue()
    .then(result => console.log(`[RecentRegistrationCorpus] scheduled refresh: ${result.refreshed ? 'accepted' : 'already current'}`))
    .catch(error => console.warn(`[RecentRegistrationCorpus] scheduled refresh failed: ${error.message}`));
});

registerZoneIntelligenceRoutes(app, { db });
registerDomainLabRoutes(app, { db, readOperation:(operation,params)=>dbReadQuery(null,params,120000,'analytics',operation) });
registerRecentRegistrationCorpusRoutes(app, recentRegistrationCorpus);
const universeLane = createUniverseLane();
const { createUniverseThemeEngine, registerUniverseThemeRoutes } = require('./universe-themes');
const universeThemeEngine = createUniverseThemeEngine({
  lane: universeLane,
  log: console,
  // source=candidates reads the FULL Sale Watch candidate tape through the SAME
  // off-main read lane and worker operation the /api/sale-watch/candidates route
  // already uses ('sale-watch.candidates' on the 'sale-watch' db-read worker), so a
  // whole-tape theme computation never runs a synchronous better-sqlite3 query on
  // the event loop and never contends with the main writable connection. The timeout
  // is longer than the route's because this walks every page of the window rather
  // than one page. When the reconstruction store is not enabled on this deployment
  // there is no loader, so the engine answers 503 with detail instead of computing
  // themes over an empty tape and presenting the result as real.
  candidateTapeLoader: (query) => (RECON_ENABLED
    ? dbReadQuery(null, query, 60000, 'sale-watch-heavy', 'sale-watch.candidates')
    : null),
});
registerUniverseThemeRoutes(app, universeThemeEngine);

// ── Keywords: terms rising in newly registered names (server/emergent-keywords.js) ──
// Counts every name in the lane's daily tapes. The day index and rankings are
// built in a child process and the per-keyword name lookup runs on a worker
// thread, so nothing here holds this process's main thread. The builder checks
// every 10 minutes and rebuilds whenever a new day's tape has landed.
const emergentKeywordsModule = require('./emergent-keywords');
const emergentKeywords = emergentKeywordsModule.createEmergentKeywords({ universeDir: universeLane.directory, log: console, gate: heavyJobGate });
emergentKeywordsModule.registerEmergentKeywordRoutes(app, emergentKeywords);
if (process.env.DOMAINSCOUT_EMERGENT_KEYWORDS_ENABLED !== '0' && process.env.NODE_ENV !== 'test') emergentKeywords.start();

// ── Live-sites observation stage + public feed ─────────────────────────────
// After each day's movement tape lands, every went-live name's homepage is
// observed in a separate child process (server/live-sites-worker.js) and the
// result persists at <universeDir>/<day>/sites/ on the data volume. trigger()
// only enqueues, so it never blocks or slows the lane. Health: liveSites in
// GET /api/universe/health.
const liveSitesStage = require('./live-sites-stage').createLiveSitesStage({
  universeDir: universeLane.directory,
  dataDir: DATA_BASE_PATH,
});
// ── My names: new extensions (server/owner-names.js) ─────────────────────────
// Owner-held .com/.ai names live in <data>/owner-names/owner-names.db. The lane
// matches them against the existing registration sources (CZDS tape adds,
// observed-zone adds, NRD zone_daily_new_names, CT launch journal) in bounded
// async batches; it never polls RDAP/WHOIS. ON by default;
// DOMAINSCOUT_OWNER_NAMES_ENABLED=0 turns it off. Health: ownerNames in
// GET /api/universe/health.
const ownerNames = require('./owner-names');
const ownerNamesLane = ownerNames.createOwnerNamesLane({
  dataDir: DATA_BASE_PATH,
  universeDir: universeLane.directory,
  dnsHealth: () => ownerNamesDns.health(),
});
ownerNames.registerOwnerNameRoutes(app, ownerNamesLane);
function scheduleOwnerNames(reason) {
  try { ownerNamesLane.schedule(reason); }
  catch (error) { console.error(`[OwnerNames] ${reason} schedule failed:`, error.message); }
}
// Extensions with no zone file: a daily authoritative-DNS sweep of every
// watched label (server/owner-names-dns.js) in a leased child process. Its
// dated adds feed the lane as source 'authoritative-dns'. DNS only.
// DOMAINSCOUT_OWNER_NAMES_DNS_ENABLED=0 turns only this stage off.
const ownerNamesDns = require('./owner-names-dns').createOwnerNamesDnsSupervisor({
  dataDir: DATA_BASE_PATH,
  universeDir: universeLane.directory,
  onComplete: () => scheduleOwnerNames('authoritative-dns'),
});
const startOwnerNamesDns = label => ownerNamesDns.start()
  .then(result => { if (result.started || label === 'scheduled') console.log(`[OwnerNamesDns] ${label}: ${JSON.stringify(result)}`); })
  .catch(error => console.error(`[OwnerNamesDns] ${label} failed:`, error.message));
if (ownerNamesDns.enabled) {
  cron.schedule(process.env.DOMAINSCOUT_OWNER_NAMES_DNS_CRON || '40 8 * * *', () => startOwnerNamesDns('scheduled'), { timezone: 'UTC' });
  // Resumes an interrupted or failed sweep; start() skips a day already complete or running.
  cron.schedule(process.env.DOMAINSCOUT_OWNER_NAMES_DNS_RETRY_CRON || '10 */2 * * *', () => startOwnerNamesDns('retry'), { timezone: 'UTC' });
  scheduleWhenHeavyGateFree('owner-names-dns-boot', 180_000, () => startOwnerNamesDns('boot-recovery'));
} else {
  console.log('[OwnerNamesDns] disabled (DOMAINSCOUT_OWNER_NAMES_DNS_ENABLED=0 or DOMAINSCOUT_OWNER_NAMES_ENABLED=0)');
}
if (ownerNamesLane.enabled) {
  // Catches observed-zone days (published by a child worker), CT journal growth,
  // missed hooks and retries of failed stages.
  cron.schedule(process.env.DOMAINSCOUT_OWNER_NAMES_CRON || '*/30 * * * *', () => {
    if (heavyJobGate.current()) return;
    scheduleOwnerNames('scheduled');
  }, { timezone: 'UTC' });
  scheduleWhenHeavyGateFree('owner-names-boot', 120_000, () => scheduleOwnerNames('boot'));
} else {
  console.log('[OwnerNames] disabled (DOMAINSCOUT_OWNER_NAMES_ENABLED=0)');
}
// Near-live CT launch detector (server/ct-launches.js): a supervised child
// process tails Certificate Transparency logs and appends launches to
// <universeDir>/<UTC day>/sites/ct-launches.jsonl (its own file, so it never
// contends with the daily stage). Same gate as the live-sites stage.
const ctLaunches = require('./ct-launches');
const ctLaunchSupervisor = ctLaunches.createCtLaunchSupervisor({
  dataDir: DATA_BASE_PATH,
  universeDir: universeLane.directory,
});
let ctLiveCache = { at: 0, value: null };
const ctLiveStatus = async () => {
  if (Date.now() - ctLiveCache.at < 5000 && ctLiveCache.value) return ctLiveCache.value;
  const value = ctLaunches.publicLiveLine(await ctLaunchSupervisor.health());
  ctLiveCache = { at: Date.now(), value };
  return value;
};
ctLaunches.registerCtReplayRoutes(app, { dataDir: DATA_BASE_PATH, jsonBody: express.json({ limit: '256kb' }) });
if (ctLaunchSupervisor.enabled) {
  setTimeout(() => { if (ctLaunchSupervisor.start()) console.log('[CtLaunches] near-live CT launch detector started'); }, 20_000).unref();
} else {
  console.log('[CtLaunches] disabled (same gate as live sites; DOMAINSCOUT_CT_LAUNCHES_ENABLED=0 turns it off)');
}
let liveFeedStoreRepair = null;
function repairLiveFeedStore(context = {}) {
  if (liveFeedStoreRepair) return liveFeedStoreRepair;
  const { spawn } = require('node:child_process');
  liveFeedStoreRepair = runWithMaintenanceJobGate(heavyJobGate, 'live-feed-public-store', async () => {
    // One certified-prefix pass, then yield. A later request advances newly
    // appended bytes without turning a live journal into an endless job.
    await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, '../scripts/build-live-feed-store.js'), universeLane.directory], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stdout.resume();
        child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-8192); });
        child.once('error', reject);
        child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`public store repair exited ${code ?? signal}: ${stderr.trim()}`)));
    });
  }).catch(error => console.error('[LiveSitesFeed] public store repair failed:', error.message))
    .finally(() => { liveFeedStoreRepair = null; });
  return liveFeedStoreRepair;
}
const liveSitesFeedModule = require('./live-sites-feed');
const liveSitesPublicStore = liveSitesFeedModule.createPublicStoreReader({ universeDir: universeLane.directory });
const liveSitesFeed = liveSitesFeedModule.createLiveSitesFeed({ universeDir: universeLane.directory, healthPath: liveSitesStage.healthPath, liveStatus: ctLiveStatus, publicStore: liveSitesPublicStore, projectionRepair: repairLiveFeedStore });
require('./live-sites-feed').registerLiveSitesFeedRoutes(app, liveSitesFeed);

// Unified acquisition radar. Candidate selection is bounded per lane; every evidence
// join is an exact indexed lookup over the resulting names. It never starts a provider
// refresh, whole-root registration check, live-site crawl, or keyword build.
app.get('/api/portfolio-radar', async (req, res) => {
  try {
    const options = parsePortfolioRadarQuery(req.query, PORTFOLIO_RADAR_STREAMS);
    const sourceRevisions = options.streams.map(requestedStream => {
      const stream = requestedStream === 'dropped' ? 'just-dropped' : requestedStream;
      if (isLargeProviderStream(stream)) {
        const meta = readLargeProviderSnapshotMeta(stream);
        return {
          stream: requestedStream,
          snapshotSha256: meta?.snapshotSha256 || null,
          generatedAt: meta?.generatedAt || meta?.verifiedAt || null,
          count: Number(meta?.count || 0),
        };
      }
      const scrape = latestScrapeForStream(stream);
      return { stream: requestedStream, ranAt: sqliteUtc(scrape?.ran_at) || null };
    });
    const radarCacheKey = portfolioRadarCache.keyFor({ schema: 1, options, sourceRevisions });
    const cachedRadar = await portfolioRadarCache.read({ dataDir: DATA_BASE_PATH, key: radarCacheKey });
    if (cachedRadar) {
      res.set('Cache-Control', 'private, max-age=30');
      res.set('X-DomainScout-Radar-Cache', 'hit');
      return res.json(cachedRadar);
    }
    const postJoinCanCull = options.minTlds > 0 || options.onlyWithLiveSibling;
    const poolLimit = Math.min(2_000, Math.max(postJoinCanCull ? 250 : 50, options.limit * (postJoinCanCull ? 8 : 3)));
    const nowMs = Date.now();
    const dateWindow = options.endingWithinHours == null ? null : {
      start: new Date(nowMs + 1).toISOString(),
      end: new Date(nowMs + options.endingWithinHours * 60 * 60_000).toISOString(),
    };
    const coverage = {};
    const candidates = [];
    let providerProjectionFailed = false;
    const snapshotSort = options.sortBy === 'signal' ? 'tlds_taken' : options.sortBy;
    const providerQueries = new Map(options.streams.map(requestedStream => {
      const stream = requestedStream === 'dropped' ? 'just-dropped' : requestedStream;
      if (!isLargeProviderStream(stream)) return null;
      const health = largeProviderSnapshotHealth(stream);
      if (!health?.current || !health?.serveable) return null;
      return [requestedStream, portfolioRadarProviderQuery.query({
        stream,
        query: {
          tld: options.tld,
          ...(options.q ? { q: options.q, searchMode: 'contains' } : {}),
          ...(options.maxPrice != null ? { maxPrice: String(options.maxPrice) } : {}),
        },
        sortBy: snapshotSort,
        sortDir: snapshotSort === 'auction_end' || snapshotSort === 'auction_price' ? 'ASC' : 'DESC',
        limit: poolLimit,
        dateWindow: stream === 'godaddy-closeout' ? null : dateWindow,
        dateFilterIgnoredReason: stream === 'godaddy-closeout' && dateWindow ? 'closeout-has-no-active-end' : null,
        nowMs,
      }, { timeoutMs: 20_000 }).catch(error => ({ ok: false, error: error.message }))];
    }).filter(Boolean));
    const momentumPromise = Promise.race([
      emergentKeywords.list({ window: 3, scope: 'all', sites: 'any', view: 'top', limit: 500 }).catch(() => null),
      new Promise(resolve => { const timer = setTimeout(() => resolve(null), 8_000); timer.unref(); }),
    ]);

    for (const requestedStream of options.streams) {
      const stream = requestedStream === 'dropped' ? 'just-dropped' : requestedStream;
      if (isLargeProviderStream(stream)) {
        const health = largeProviderSnapshotHealth(stream);
        const meta = readLargeProviderSnapshotMeta(stream);
        const complete = Boolean(health?.current && health?.serveable && meta?.snapshotSha256);
        coverage[requestedStream] = {
          stream: requestedStream,
          sourceStream: stream,
          complete,
          partial: !complete,
          asOf: meta?.generatedAt || meta?.verifiedAt || null,
          rows: Number(meta?.count || 0),
          reason: complete ? null : (health?.reason || 'current validated provider snapshot unavailable'),
        };
        if (!complete) continue;
        // minTlds is evaluated only after the exact materialized extension join.
        // Snapshot rows can carry an older/null projection and must not suppress
        // candidates before their current concrete list is read.
        const result = await providerQueries.get(requestedStream);
        if (!result?.ok || result.missing) {
          providerProjectionFailed = true;
          coverage[requestedStream] = { ...coverage[requestedStream], complete: false, partial: true, reason: result?.error || 'snapshot query unavailable' };
          continue;
        }
        candidates.push(...result.pageRows);
        continue;
      }

      const dbStream = stream;
      const params = { stream: dbStream, tld: options.tld, limit: poolLimit, now: new Date(nowMs).toISOString() };
      const conditions = ['stream=@stream', 'tld=@tld'];
      if (requestedStream === 'dropped') conditions.push('registration_available=1');
      else conditions.push("(COALESCE(auction_end,drop_date) IS NULL OR COALESCE(auction_end,drop_date)>@now)");
      if (options.q) {
        if (db.domainFtsReady && options.q.length >= 3) {
          params.fts = `"${options.q.replace(/"/g, '""')}"`;
          params.q = `%${options.q}%`;
          conditions.push('id IN (SELECT rowid FROM domain_fts WHERE domain_fts MATCH @fts) AND base_name LIKE @q');
        } else {
          params.q = `%${options.q}%`;
          conditions.push('base_name LIKE @q');
        }
      }
      if (options.maxPrice != null) { params.maxPrice = options.maxPrice; conditions.push('auction_price IS NOT NULL AND auction_price<=@maxPrice'); }
      // Apply minTlds after the exact materialized evidence join below, never from
      // a possibly stale per-row projection.
      if (dateWindow) { params.end = dateWindow.end; conditions.push('COALESCE(auction_end,drop_date)>@now AND COALESCE(auction_end,drop_date)<=@end'); }
      const order = snapshotSort === 'auction_price' ? 'auction_price ASC'
        : snapshotSort === 'bid_count' ? 'bid_count DESC'
          : snapshotSort === 'auction_end' ? 'COALESCE(auction_end,drop_date) ASC'
            : 'tlds_taken DESC';
      const rows = db.prepare(`SELECT * FROM domains WHERE ${conditions.join(' AND ')} ORDER BY ${order}, domain ASC LIMIT @limit`).all(params);
      const scrape = latestScrapeForStream(dbStream);
      coverage[requestedStream] = {
        stream: requestedStream,
        sourceStream: dbStream,
        complete: false,
        partial: true,
        asOf: sqliteUtc(scrape?.ran_at) || null,
        rows: rows.length,
        reason: 'bounded indexed catalog projection; no complete lane receipt',
      };
      candidates.push(...rows);
    }

    const uniqueCandidates = [...new Map(candidates.map(row => [String(row.domain || '').toLowerCase(), row])).values()];
    const evidenceCandidates = selectFairCandidatePool(uniqueCandidates, poolLimit);
    const bases = [...new Set(evidenceCandidates.map(row => portfolioBaseName(row.domain)).filter(Boolean))];
    const commonSiblingTlds = ['.ai', '.io', '.co', '.app', '.dev', '.net', '.org'];
    const evidenceProjection = await portfolioRadarEvidenceQuery.query({
      dbPath: path.join(DATA_BASE_PATH, 'domains.db'),
      universeDir: universeLane.directory,
      bases,
      commonSiblingTlds,
    }, { timeoutMs: 12_000 }).catch(error => ({ ok: false, error: error.message }));
    const extensionEvidenceByBase = new Map(evidenceProjection.extensionEvidence || []);
    const liveEvidence = {
      sitesByBase: new Map(evidenceProjection.liveSites || []),
      receipts: evidenceProjection.liveReceipts || [],
    };
    if (!evidenceProjection.ok) {
      for (const source of Object.values(coverage)) {
        source.complete = false;
        source.partial = true;
        source.reason = source.reason || `indexed evidence unavailable: ${evidenceProjection.error}`;
      }
    }

    const dictionary = emergentKeywordsModule.loadDictionary();
    const lexicalWordsByBase = new Map();
    const parsedTermsByBase = new Map();
    for (const base of bases) {
      const parsed = emergentKeywordsModule.termsOfLabel(base, dictionary);
      lexicalWordsByBase.set(base, [...parsed.words]);
      parsedTermsByBase.set(base, new Set([...parsed.words, ...parsed.phrases, ...parsed.coins]));
    }
    const momentumReport = await momentumPromise;
    const momentumByBase = new Map();
    for (const base of bases) {
      const used = parsedTermsByBase.get(base);
      const matches = (momentumReport?.rows || []).filter(row => used.has(row.term)).map(row => ({
        term: row.term,
        kind: row.kind,
        names: row.names,
        windowDays: momentumReport.windowDays,
        latestDay: momentumReport.latestDay,
      }));
      if (matches.length) momentumByBase.set(base, matches);
    }

    const result = buildPortfolioRadarResult({
      options,
      candidates: evidenceCandidates,
      extensionEvidenceByBase,
      liveSitesByBase: liveEvidence.sitesByBase,
      momentumByBase,
      lexicalWordsByBase,
      coverage,
      nowMs,
    });
    result.coverage.liveSites = {
      complete: liveEvidence.receipts.length > 0 && liveEvidence.receipts.every(receipt => receipt.complete),
      partial: liveEvidence.receipts.some(receipt => !receipt.complete) || liveEvidence.receipts.length === 0,
      days: liveEvidence.receipts,
    };
    result.coverage.keywordMomentum = {
      complete: momentumReport?.status === 'ok',
      partial: momentumReport?.status !== 'ok',
      asOf: momentumReport?.latestDay || null,
      source: 'precomputed word-aligned daily keyword rankings',
    };
    result.coverage.complete = result.coverage.complete
      && result.coverage.liveSites.complete
      && result.coverage.keywordMomentum.complete;
    result.coverage.partial = !result.coverage.complete;
    result.cache = { hit: false, storedAt: result.generatedAt, ttlMs: portfolioRadarCache.DEFAULT_TTL_MS };
    if (!providerProjectionFailed && evidenceProjection.ok && momentumReport) {
      await portfolioRadarCache.write({ dataDir: DATA_BASE_PATH, key: radarCacheKey, result }).catch(error => {
        console.warn('[PortfolioRadar] bounded response cache write failed:', error.message);
      });
    }
    res.set('Cache-Control', 'private, max-age=30');
    res.set('X-DomainScout-Radar-Cache', 'miss');
    return res.json(result);
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    return res.status(status).json({ error: status === 400 ? String(error.message) : 'portfolio radar unavailable' });
  }
});
// The day's keyword breakdown for one extension, counted on request from the
// same feed (server/live-sites-keywords.js). Signed-in and agent access only.
{
  const liveSitesKeywordsModule = require('./live-sites-keywords');
  liveSitesKeywordsModule.registerLiveSitesKeywordsRoutes(app, liveSitesKeywordsModule.createLiveSitesKeywords({ feed: liveSitesFeed }));
}
// "Top names at auction by extensions taken" in one plain-worded call: a thin
// layer that asks /api/domains over the loopback (server/auction-top.js).
// Signed-in and agent access only.
{
  const auctionTopModule = require('./auction-top');
  auctionTopModule.registerAuctionTopRoutes(app, auctionTopModule.createAuctionTop({ port: PORT }));
}
setTimeout(() => repairLiveFeedStore({ reason: 'boot' }), 10_000).unref();
// Start the reader now and have it load the widest window while this process
// finishes booting, so the first visitor finds the days already in memory.
// The work happens in that child process, never on this thread.
liveSitesFeed.warm().catch(error => console.error('[LiveSitesFeed] reader warm-up failed:', error.message));
// A day whose reader snapshot is not written yet is read from its store; have that ready too.
setTimeout(() => liveSitesFeed.query({ window: '7d', limit: '1' })
  .catch(error => console.error('[LiveSitesFeed] reader warm-up failed:', error.message)), 20_000).unref();
// Retired surface: old clients fail promptly without starting analytics work.
app.get('/api/public/live-trends', (_req, res) => res.status(410).json({ error: 'Trends is no longer available' }));
const triggerLiveSites = (day, reason) => {
  const result = liveSitesStage.trigger({ day, reason });
  if (result.queued) console.log(`[LiveSites] queued ${day} (${reason})`);
  return result;
};
const backfillLiveSites = label => liveSitesStage.backfill({ days: Number(process.env.DOMAINSCOUT_LIVE_SITES_BACKFILL_DAYS) || 7 })
  .then(result => { if (result.queued.length) console.log(`[LiveSites] ${label} backfill queued ${result.queued.join(',')}`); })
  .catch(error => console.error(`[LiveSites] ${label} backfill failed:`, error.message));
if (process.env.DOMAINSCOUT_LIVE_SITES_ENABLED !== '0' && (process.env.DOMAINSCOUT_UNIVERSE_PULL_ENABLED === '1' || process.env.DOMAINSCOUT_LIVE_SITES_ENABLED === '1')) {
  // Catches observed-zone tapes, a missed hook, or a redeploy mid-run (resumes from the journal).
  cron.schedule(process.env.DOMAINSCOUT_LIVE_SITES_CRON || '15 */3 * * *', () => backfillLiveSites('scheduled'), { timezone: 'UTC' });
  setTimeout(() => backfillLiveSites('boot'), 60_000).unref();
}

registerUniverseRoutes(app, universeLane, {
  onImportComplete: () => (scheduleOwnerNames('universe-import'), universeThemeEngine.runPrecompute())
    .then(result => { if (!result.skipped) console.log(`[UniverseThemes] precompute after import: ${JSON.stringify(result.range)}`); })
    .catch(error => console.error('[UniverseThemes] precompute after import failed:', error.message)),
  onNsMovementImportComplete: ({ day }) => { scheduleOwnerNames('ns-movement-import'); return triggerLiveSites(day, 'ns-movement-import'); },
});
require('./universe-summary-routes').registerUniverseSummaryRoutes(app, { dataDir: DATA_BASE_PATH });

// ── Cloud-native registration-universe pull lane ────────────────────────────
// The daily CZDS zone pull now runs in the cloud deployment itself (not a
// desktop launchd lane, which died silently for five days). It publishes
// health at /api/universe/health and refuses to diff/summarize/announce any
// day missing a zone.
const { createUniverseSupervisor } = require('./universe-pull-supervisor');
const universePuller = createUniverseSupervisor({
  dataDir: DATA_BASE_PATH,
  universeDir: universeLane.directory,
  onDayPublished: ({ day } = {}) => {
    if (day) triggerLiveSites(day, 'universe-pull');
    scheduleOwnerNames('universe-pull');
    return universeThemeEngine.runPrecompute()
      .then(result => { if (!result.skipped) console.log(`[UniverseThemes] precompute after pull: ${JSON.stringify(result.range)}`); })
      .catch(error => console.error('[UniverseThemes] precompute after pull failed:', error.message));
  },
});

// ── Observed zones (TLDs without a published zone file, e.g. .si) ──────────
// Built by asking the TLD's own authoritative servers for every roster name's
// delegation, then captured through the same captureZone/diff/tape/Sale Watch
// path as CZDS. Separate leased worker, health file and schedule so neither
// lane can block or fail the other.
const observedZoneSupervisor = require('./observed-zones').createObservedZoneSupervisor({
  dataDir: DATA_BASE_PATH,
  universeDir: universeLane.directory,
});
require('./observed-zones').registerObservedZoneRoutes(app, observedZoneSupervisor);
// ── Registry drop watch ────────────────────────────────────────────────────────
// Names that leave an observed zone are followed through the registry's expiry
// lifecycle (expired, redemption, pending delete, released) and shown in the
// Pending and Dropped views (server/registry-drop-watch.js).
const registryDropWatch = require('./registry-drop-watch').createRegistryDropWatch({
  db,
  universeDir: universeLane.directory,
  computeQuality: require('./domain-quality').computeDomainQuality,
  dropUniverse: require('./drop-universe'),
  readQuery: DB_READ_WORKER_ENABLED ? (sql, params) => dbReadQuery(sql, params, 30_000, 'analytics') : null,
  // Off the main thread: reads the other observed zones' rosters (a million names each).
  markSiblings: ({ tld, backlogPriority, siblingPriority }) => new Promise((resolve, reject) => {
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(path.join(__dirname, 'drop-watch-sibling-thread.js'), {
      workerData: {
        dropWatchSiblings: true, dbPath: path.join(DATA_BASE_PATH, 'domains.db'), tld, backlogPriority, siblingPriority,
        siblingZones: require('./observed-zones').observedZones(process.env).filter(zone => zone !== tld),
      },
    });
    let done = false;
    worker.once('message', (message) => { done = true; resolve(message.result); });
    worker.once('error', reject);
    worker.once('exit', (code) => { if (!done) reject(new Error(`sibling thread exited with code ${code}`)); });
  }),
});
app.get('/api/drop-watch/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(registryDropWatch.health());
});
if (registryDropWatch.zones.length && process.env.DOMAINSCOUT_DROP_WATCH_ENABLED !== '0') {
  let dropWatchBusy = false;
  const dropWatchTick = () => {
    if (dropWatchBusy || heavyJobGate.current()) return;
    dropWatchBusy = true;
    registryDropWatch.tick()
      .catch(error => console.error('[DropWatch] tick failed:', error.message))
      .finally(() => { dropWatchBusy = false; });
  };
  setInterval(dropWatchTick, 60_000).unref();
  setTimeout(dropWatchTick, 90_000).unref();
  console.log(`[DropWatch] watching ${registryDropWatch.zones.map(tld => '.' + tld).join(', ')}`);
}
// ── Zone release watch ─────────────────────────────────────────────────────────
// The drop source for the Expired view for every extension whose zone is read
// each day: names that left a zone are kept on a watch list and shown once the
// availability checker confirms they can be registered (server/zone-release-watch.js).
// Extensions the registry drop watch follows stage by stage stay with that lane.
// The lane runs on its own thread (server/zone-release-watch-thread.js).
const zoneReleaseWatch = process.env.DOMAINSCOUT_ZONE_RELEASE_WATCH_ENABLED === '0'
  ? { health: () => ({ ok: false, source: 'Zone Release Watch', reason: 'switched off (DOMAINSCOUT_ZONE_RELEASE_WATCH_ENABLED=0)' }), pending: () => ({ awaitingCheck: null, notYetDue: null, asOf: null }) }
  : require('./zone-release-watch-thread').startZoneReleaseWatch({
    dataDir: DATA_BASE_PATH,
    universeDir: universeLane.directory,
    excludeTlds: registryDropWatch.zones,
  });
zoneReleaseWatchLane = zoneReleaseWatch;
app.get('/api/zone-release-watch/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(zoneReleaseWatch.health());
});
if (process.env.DOMAINSCOUT_UNIVERSE_PULL_ENABLED === '1' && observedZoneSupervisor.zones.length) {
  const runObserved = label => observedZoneSupervisor.runAll()
    .then(results => { const started = results.filter(r => r.started); if (started.length || label === 'scheduled') console.log(`[ObservedZones] ${label}: ${JSON.stringify(results)}`); })
    .catch(error => console.error(`[ObservedZones] ${label} failed:`, error.message));
  cron.schedule(process.env.DOMAINSCOUT_OBSERVED_ZONES_CRON || '20 7 * * *', () => runObserved('scheduled'), { timezone: 'UTC' });
  // Retry a failed/missing day; runZone skips a TLD whose day is already good
  // or whose worker is still running.
  cron.schedule(process.env.DOMAINSCOUT_OBSERVED_ZONES_RETRY_CRON || '50 */2 * * *', () => runObserved('retry'), { timezone: 'UTC' });
  const bootRecoveryDelayMs = Math.max(45_000, parseInt(process.env.DOMAINSCOUT_OBSERVED_ZONES_BOOT_DELAY_MS || '180000', 10) || 180_000);
  scheduleWhenHeavyGateFree('observed-zones-boot', bootRecoveryDelayMs, () => runObserved('boot-recovery'));
} else {
  console.log('[ObservedZones] schedule disabled (requires DOMAINSCOUT_UNIVERSE_PULL_ENABLED=1 and a non-empty DOMAINSCOUT_OBSERVED_ZONES)');
}
// Guarded startup catch-up: only when the cloud pull lane itself is enabled
// (mirrors the existing boot-recovery setTimeout below), and only fires once.
if (process.env.DOMAINSCOUT_UNIVERSE_PULL_ENABLED === '1') {
  setTimeout(() => {
    universeThemeEngine.runPrecompute()
      .then(result => console.log(`[UniverseThemes] startup catch-up: ${JSON.stringify(result)}`))
      .catch(error => console.error('[UniverseThemes] startup catch-up failed:', error.message));
  }, 25_000).unref();
}

app.get('/api/universe/health', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const value = await universePuller.health();
    const liveSites = await liveSitesStage.health()
      .catch(error => ({ status: 'failed', alerts: [`Live-sites health unavailable: ${error.message}`] }));
    const ctHealth = await ctLaunchSupervisor.health()
      .catch(error => ({ status: 'failed', alerts: [`CT launch health unavailable: ${error.message}`] }));
    liveSites.ctLaunches = ctHealth;
    value.liveSites = liveSites;
    const ownerNamesHealth = await ownerNamesLane.health()
      .catch(error => ({ status: 'failed', alerts: [`My names health unavailable: ${error.message}`] }));
    value.ownerNames = ownerNamesHealth;
    const siblingScanHealth = marketSiblingScanHealth();
    value.marketSiblingScan = siblingScanHealth;
    value.alerts = [...(value.alerts || []), ...(liveSites.alerts || []), ...(ctHealth.alerts || []), ...(ownerNamesHealth.alerts || []), ...(siblingScanHealth.alerts || [])];
    res.json(value);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Universe health unavailable' });
  }
});

app.post('/api/universe/pull', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const day = req.query?.day;
    const result = await universePuller.runDay({ day });
    if (result?.skipped === 'running') return res.status(409).json({ error: 'already running' });
    if (result?.skipped === 'complete') return res.json({ complete: true, day: result.day });
    res.status(202).json({ started: true, day: day || (result && result.day) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message || 'Universe pull failed to start' });
  }
});

if (process.env.DOMAINSCOUT_UNIVERSE_PULL_ENABLED === '1' && process.env.CZDS_USER && process.env.CZDS_PASS) {
  // CZDS zone files regenerate ~06:00 UTC; give them time to land before pulling.
  cron.schedule(process.env.DOMAINSCOUT_UNIVERSE_PULL_CRON || '5 7 * * *', () => {
    const day = require('./universe-puller').expectedDay();
    console.log(`[UniversePull] scheduled pull starting for ${day}`);
    universePuller.runDay({ day })
      .then(result => console.log(`[UniversePull] scheduled pull finished for ${day}: ${JSON.stringify(result)}`))
      .catch(error => console.error(`[UniversePull] scheduled pull failed for ${day}:`, error.message));
  }, { timezone: 'UTC' });
  cron.schedule('*/5 * * * *', () => {
    universePuller.retryIncomplete()
      .then(result => { if (!result.skipped) console.log(`[UniversePull] retry-incomplete: ${JSON.stringify(result)}`); })
      .catch(error => console.error('[UniversePull] retry-incomplete failed:', error.message));
  }, { timezone: 'UTC' });
  setTimeout(() => {
    universePuller.retryIncomplete().catch(error => console.error('[UniversePull] boot recovery failed:', error.message));
  }, 20_000).unref();
} else {
  console.log('[UniversePull] disabled (set DOMAINSCOUT_UNIVERSE_PULL_ENABLED=1 and CZDS_USER/CZDS_PASS to enable)');
}

const OBSERVED_TREND_DAYS = Math.max(7, parseInt(process.env.DOMAINSCOUT_OBSERVED_TREND_DAYS || '45', 10));
const OBSERVED_ACTIVITY_DAYS = Math.max(1, parseInt(process.env.DOMAINSCOUT_OBSERVED_ACTIVITY_DAYS || '10', 10));
const TREND_CACHE_TTL_MS = 5 * 60 * 1000;
const trendCache = new Map();

function cachedTrend(key, build) {
  const hit = trendCache.get(key);
  if (hit && Date.now() - hit.ts < TREND_CACHE_TTL_MS) return hit.value;
  const value = build();
  trendCache.set(key, { ts: Date.now(), value });
  return value;
}

function normalizeTrendTld(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return '';
  return clean.startsWith('.') ? clean : `.${clean}`;
}

function normalizeTrendBaseName(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9-]/g, '').slice(0, 80);
}

function parseTrendTlds(value) {
  if (Array.isArray(value)) return [...new Set(value.map(normalizeTrendTld).filter(Boolean))].sort();
  return [...new Set(String(value || '')
    .split(',')
    .map(normalizeTrendTld)
    .filter(Boolean)
  )].sort();
}

async function getObservedTldTrends(limit = 150, { excludeTlds = new Set(), days = OBSERVED_TREND_DAYS, activityDays = OBSERVED_ACTIVITY_DAYS } = {}) {
  try {
    const rows = await dbReadQuery(`
        WITH first_seen AS (
          SELECT
            LOWER(tld) AS tld,
            LOWER(domain) AS domain,
            MIN(date(discovered_at)) AS first_date
          FROM domains
          WHERE discovered_at IS NOT NULL
            AND discovered_at >= date('now', @days)
            AND tld IS NOT NULL
            AND tld != ''
          GROUP BY LOWER(tld), LOWER(domain)
        )
        SELECT
          tld,
          COUNT(*) AS observed_total,
          SUM(CASE WHEN first_date >= date('now', @activityDays) THEN 1 ELSE 0 END) AS activity_count,
          MAX(first_date) AS stat_date
        FROM first_seen
        GROUP BY tld
        HAVING observed_total > 0
        ORDER BY activity_count DESC, observed_total DESC, tld ASC
      `, { days: `-${days} days`, activityDays: `-${activityDays} days` }, 60_000);

    return rows
      .map(row => ({
        tld: normalizeTrendTld(row.tld).slice(1),
        today_total: row.observed_total || 0,
        yesterday_total: null,
        new_count: row.activity_count || 0,
        dropped_count: null,
        growth_pct: null,
        stat_date: row.stat_date,
        comparison_date: null,
        baseline: 0,
        source: 'observed-activity',
        sourceLabel: `observed feed activity (${activityDays}d)`,
        metric: 'observed-activity',
        activityWindowDays: activityDays,
        observed: true,
      }))
      .filter(row => row.tld && !excludeTlds.has(`.${row.tld}`))
      .slice(0, limit);
  } catch (err) {
    console.warn('[Trends] observed TLD trends unavailable:', err.message);
    return [];
  }
}

function mergeTldTrendRows(zoneRows, observedRows, limit) {
  const byTld = new Map();
  for (const row of [...zoneRows, ...observedRows]) {
    const tld = normalizeTrendTld(row.tld).slice(1);
    if (!tld) continue;
    const normalized = {
      ...row,
      tld,
      source: row.source || 'zone',
      sourceLabel: row.sourceLabel || 'zone file',
      metric: row.metric || (row.observed ? 'observed-activity' : row.baseline ? 'zone-baseline' : 'zone-growth'),
      observed: !!row.observed,
    };
    const existing = byTld.get(tld);
    if (!existing || (existing.observed && !normalized.observed)) byTld.set(tld, normalized);
  }
  const metricRank = (row) => {
    if (row.metric === 'zone-growth') return 0;
    if (row.metric === 'observed-activity') return 1;
    return 2;
  };
  return [...byTld.values()]
    .sort((a, b) =>
      (metricRank(a) - metricRank(b)) ||
      (Number(b.growth_pct ?? -Infinity) - Number(a.growth_pct ?? -Infinity)) ||
      (Number(b.new_count || 0) - Number(a.new_count || 0)) ||
      (Number(b.today_total || 0) - Number(a.today_total || 0)) ||
      String(a.tld).localeCompare(String(b.tld))
    )
    .slice(0, limit);
}

function summarizeTldMetrics(tlds) {
  return {
    zoneGrowth: tlds.filter(t => t.metric === 'zone-growth').length,
    observedActivity: tlds.filter(t => t.metric === 'observed-activity').length,
    baseline: tlds.filter(t => t.metric === 'zone-baseline').length,
  };
}

async function getObservedKeywordTrends(limit = 300, { days = OBSERVED_TREND_DAYS } = {}) {
  try {
    return (await dbReadQuery(`
        WITH first_seen AS (
          SELECT
            LOWER(base_name) AS base_name,
            LOWER(tld) AS tld,
            MIN(date(discovered_at)) AS first_date
          FROM domains
          WHERE discovered_at IS NOT NULL
            AND discovered_at >= date('now', @days)
            AND base_name IS NOT NULL
            AND base_name != ''
            AND LENGTH(base_name) BETWEEN 2 AND 48
            AND base_name NOT LIKE '%--%'
          GROUP BY LOWER(base_name), LOWER(tld)
        ),
        totals AS (
          SELECT base_name, COUNT(*) AS total_tlds, GROUP_CONCAT(tld) AS all_tlds
          FROM first_seen
          GROUP BY base_name
        ),
        daily AS (
          SELECT
            base_name,
            first_date AS trend_date,
            COUNT(*) AS new_tld_count,
            GROUP_CONCAT(tld) AS tlds_csv
          FROM first_seen
          GROUP BY base_name, first_date
        ),
        latest AS (
          SELECT base_name, MAX(trend_date) AS trend_date
          FROM daily
          GROUP BY base_name
        )
        SELECT
          d.base_name AS keyword,
          d.trend_date,
          totals.total_tlds AS tld_count,
          d.new_tld_count,
          d.tlds_csv,
          'observed-feeds' AS source
        FROM daily d
        JOIN latest l ON l.base_name = d.base_name AND l.trend_date = d.trend_date
        JOIN totals ON totals.base_name = d.base_name
        WHERE totals.total_tlds >= 2
        ORDER BY d.trend_date DESC, d.new_tld_count DESC, totals.total_tlds DESC, d.base_name ASC
        LIMIT @limit
      `, { days: `-${days} days`, limit }, 60_000)).map(row => ({
        ...row,
        tlds: parseTrendTlds(row.tlds_csv),
      }));
  } catch (err) {
    console.warn('[Trends] observed keyword trends unavailable:', err.message);
    return [];
  }
}

function mergeKeywordTrendRows(zoneRows, observedRows, limit) {
  const byKeyword = new Map();
  for (const row of [...observedRows, ...zoneRows]) {
    const keyword = normalizeTrendBaseName(row.keyword);
    if (!keyword) continue;
    const incoming = {
      ...row,
      keyword,
      tld_count: Number(row.tld_count || row.new_tld_count || 0),
      new_tld_count: Number(row.new_tld_count || row.tld_count || 0),
      source: row.source || 'daily-diff',
    };
    const existing = byKeyword.get(keyword);
    if (!existing) {
      byKeyword.set(keyword, incoming);
      continue;
    }
    const incomingDate = String(incoming.trend_date || '');
    const existingDate = String(existing.trend_date || '');
    existing.source = [...new Set([existing.source, incoming.source].join('+').split('+'))].join('+');
    existing.tld_count = Math.max(existing.tld_count || 0, incoming.tld_count || 0);
    existing.new_tld_count = Math.max(existing.new_tld_count || 0, incoming.new_tld_count || 0);
    if (incomingDate > existingDate) {
      existing.trend_date = incoming.trend_date;
      existing.tlds = incoming.tlds || existing.tlds;
    }
  }
  return [...byKeyword.values()]
    .sort((a, b) =>
      String(b.trend_date || '').localeCompare(String(a.trend_date || '')) ||
      (Number(b.new_tld_count || 0) - Number(a.new_tld_count || 0)) ||
      (Number(b.tld_count || 0) - Number(a.tld_count || 0)) ||
      String(a.keyword).localeCompare(String(b.keyword))
    )
    .slice(0, limit);
}

function getObservedKeywordTrendHistory(baseName, { days = 365 } = {}) {
  const clean = normalizeTrendBaseName(baseName);
  if (!clean) return { dates: [], currentTlds: [], localTlds: [] };
  try {
    const dates = db.prepare(`
      WITH first_seen AS (
        SELECT
          LOWER(tld) AS tld,
          MIN(date(discovered_at)) AS first_date
        FROM domains
        WHERE base_name = ?
          AND discovered_at IS NOT NULL
          AND discovered_at >= date('now', ?)
          AND tld IS NOT NULL
          AND tld != ''
        GROUP BY LOWER(tld)
      )
      SELECT
        first_date AS trend_date,
        COUNT(*) AS new_tld_count,
        GROUP_CONCAT(tld) AS tlds_csv
      FROM first_seen
      GROUP BY first_date
      ORDER BY first_date DESC
    `).all(clean, `-${days} days`).map(row => ({
      trend_date: row.trend_date,
      tld_count: row.new_tld_count,
      new_tld_count: row.new_tld_count,
      tlds: parseTrendTlds(row.tlds_csv),
      source: 'observed-feeds',
      hasTldList: true,
    }));

    const localTlds = db.prepare(`
      SELECT
        LOWER(tld) AS tld,
        MIN(domain) AS domain,
        MIN(discovered_at) AS first_seen,
        MIN(CASE WHEN auction_price IS NOT NULL THEN auction_price END) AS price,
        MAX(auction_url) AS url,
        GROUP_CONCAT(DISTINCT stream) AS streams
      FROM domains
      WHERE base_name = ?
      GROUP BY LOWER(tld)
      ORDER BY LOWER(tld)
    `).all(clean).map(row => ({
      tld: normalizeTrendTld(row.tld),
      domain: row.domain,
      first_seen: row.first_seen,
      price: row.price,
      url: row.url,
      streams: String(row.streams || '').split(',').filter(Boolean),
    }));

    return {
      dates,
      localTlds,
      currentTlds: localTlds.map(row => row.tld),
    };
  } catch (err) {
    console.warn('[Trends] observed keyword detail unavailable:', err.message);
    return { dates: [], currentTlds: [], localTlds: [] };
  }
}

function buildKeywordTrendDetail(keyword, requestedDate) {
  const clean = normalizeTrendBaseName(keyword);
  const zone = getKeywordTrendHistory(clean);
  const observed = getObservedKeywordTrendHistory(clean);
  const byDate = new Map();

  const mergeDate = (row) => {
    const date = row.trend_date;
    if (!date) return;
    if (!byDate.has(date)) {
      byDate.set(date, {
        trend_date: date,
        tld_count: 0,
        new_tld_count: 0,
        tlds: [],
        sources: [],
        hasTldList: false,
      });
    }
    const target = byDate.get(date);
    const tlds = parseTrendTlds(row.tlds || []);
    target.tlds = [...new Set([...target.tlds, ...tlds])].sort();
    target.tld_count = Math.max(target.tld_count || 0, Number(row.tld_count || tlds.length || 0));
    target.new_tld_count = Math.max(target.new_tld_count || 0, Number(row.new_tld_count || tlds.length || 0));
    target.hasTldList = target.hasTldList || row.hasTldList || tlds.length > 0;
    if (row.source) target.sources = [...new Set([...target.sources, row.source])];
  };

  for (const row of zone.dates || []) mergeDate(row);
  for (const row of observed.dates || []) mergeDate(row);

  const localByTld = new Map((observed.localTlds || []).map(row => [row.tld, row]));
  const currentTlds = parseTrendTlds([...(zone.currentTlds || []), ...(observed.currentTlds || [])]);
  const localTlds = currentTlds.map(tld => localByTld.get(tld) || {
    tld,
    domain: `${clean}${tld}`,
    first_seen: null,
    price: null,
    url: `https://${clean}${tld}/`,
    streams: ['zone'],
  });

  if (!byDate.size && currentTlds.length) {
    const today = new Date().toISOString().slice(0, 10);
    byDate.set(today, {
      trend_date: today,
      tld_count: currentTlds.length,
      new_tld_count: currentTlds.length,
      tlds: currentTlds,
      sources: ['current-coverage'],
      hasTldList: true,
    });
  }

  const dates = [...byDate.values()]
    .map(row => ({
      ...row,
      source: row.sources.join('+') || 'trend',
    }))
    .sort((a, b) => String(b.trend_date).localeCompare(String(a.trend_date)));
  const selectedDate = requestedDate && byDate.has(requestedDate)
    ? requestedDate
    : dates[0]?.trend_date || null;
  const selected = selectedDate ? byDate.get(selectedDate) : null;

  return {
    keyword: clean,
    selectedDate,
    selected: selected ? {
      ...selected,
      source: selected.sources.join('+') || 'trend',
    } : null,
    dates,
    currentTlds,
    localTlds,
    sourceNote: 'zone rows are registry zone-file backed; observed rows come from DomainScout feeds such as auctions, pending delete, and certificates',
  };
}

// ── GET /api/trends ──────────────────────────────────────────────────────────
// Returns real zone growth, observed activity, baseline TLD coverage, and keywords.
// Trends assembly is synchronous and, when the in-memory trend caches are cold (e.g.
// post-restart), scans the zone index — 12-33s locally, which would freeze the single
// event loop for every Trending-panel open. So persist the payload to app_cache and
// serve stale-while-revalidate: after the first compute the result survives restarts and
// the user is never blocked; a stale entry is refreshed in the background (guarded).
const TRENDS_CACHE_TTL_MS = 30 * 60 * 1000;
const _trendsRefreshing = new Set();

async function getIndexedTldSetAsync() {
  try {
    const rows = await dbReadQuery('SELECT tld FROM zi.zone_indexed_tlds', {}, 30_000);
    return new Set(rows.map(row => normalizeTrendTld(row.tld)));
  } catch (err) {
    console.warn('[Trends] indexed TLD coverage unavailable:', err.message);
    return new Set();
  }
}

async function getZoneTldTrendsAsync(limit) {
  try {
    const [latest] = await dbReadQuery(
      'SELECT MAX(stat_date) AS stat_date FROM zi.zone_daily_stats', {}, 30_000,
    );
    const latestDate = latest?.stat_date || null;
    if (!latestDate) {
      return await dbReadQuery(`
        SELECT tld, record_count AS today_total, NULL AS yesterday_total,
          NULL AS new_count, NULL AS dropped_count, NULL AS growth_pct,
          file_date AS stat_date, NULL AS comparison_date, 1 AS baseline
        FROM zi.zone_indexed_tlds
        WHERE record_count > 0
        ORDER BY record_count DESC, tld ASC
        LIMIT @limit
      `, { limit }, 30_000);
    }

    const [previous] = await dbReadQuery(`
      SELECT MAX(stat_date) AS stat_date
      FROM zi.zone_daily_stats
      WHERE stat_date < @latestDate
    `, { latestDate }, 30_000);
    const previousDate = previous?.stat_date || null;
    if (!previousDate) {
      return await dbReadQuery(`
        SELECT tld, record_count AS today_total, NULL AS yesterday_total,
          NULL AS new_count, NULL AS dropped_count, NULL AS growth_pct,
          file_date AS stat_date, NULL AS comparison_date, 1 AS baseline
        FROM zi.zone_indexed_tlds
        WHERE record_count > 0
        ORDER BY record_count DESC, tld ASC
        LIMIT @limit
      `, { limit }, 30_000);
    }

    const growthRows = await dbReadQuery(`
      SELECT t.tld, t.total_count AS today_total, y.total_count AS yesterday_total,
        COALESCE(t.new_count, MAX(t.total_count - y.total_count, 0), 0) AS new_count,
        COALESCE(t.dropped_count, MAX(y.total_count - t.total_count, 0), 0) AS dropped_count,
        ROUND(100.0 * (CAST(t.total_count AS REAL) - y.total_count) / y.total_count, 2) AS growth_pct,
        t.stat_date, y.stat_date AS comparison_date, 0 AS baseline
      FROM zi.zone_daily_stats t
      JOIN zi.zone_daily_stats y ON t.tld = y.tld AND y.stat_date = @previousDate
      WHERE t.stat_date = @latestDate AND y.total_count > 0
      ORDER BY growth_pct DESC, new_count DESC, today_total DESC
      LIMIT @limit
    `, { latestDate, previousDate, limit }, 30_000);
    if (growthRows.length >= limit) return growthRows;

    const growthTlds = new Set(growthRows.map(row => row.tld));
    const baselineRows = await dbReadQuery(`
      SELECT tld, record_count AS today_total, NULL AS yesterday_total,
        NULL AS new_count, NULL AS dropped_count, NULL AS growth_pct,
        file_date AS stat_date, NULL AS comparison_date, 1 AS baseline
      FROM zi.zone_indexed_tlds
      WHERE record_count > 0
      ORDER BY record_count DESC, tld ASC
      LIMIT @limit
    `, { limit }, 30_000);
    return [...growthRows, ...baselineRows.filter(row => !growthTlds.has(row.tld))].slice(0, limit);
  } catch (err) {
    console.warn('[Trends] zone TLD trends unavailable:', err.message);
    return [];
  }
}

async function getZoneKeywordTrendsAsync(limit) {
  try {
    const [latest] = await dbReadQuery(
      'SELECT MAX(trend_date) AS trend_date FROM zi.zone_keyword_trends', {}, 30_000,
    );
    if (latest?.trend_date) {
      return await dbReadQuery(`
        SELECT keyword, trend_date, tld_count, 'daily-diff' AS source
        FROM zi.zone_keyword_trends
        WHERE trend_date = @trendDate
        ORDER BY tld_count DESC, keyword ASC
        LIMIT @limit
      `, { trendDate: latest.trend_date, limit }, 30_000);
    }

    const [summary] = await dbReadQuery(`
      SELECT value FROM zi.name_summary_meta WHERE key = 'status'
    `, {}, 30_000);
    if (summary?.value !== 'ready') return [];
    const [latestStat] = await dbReadQuery(
      'SELECT MAX(stat_date) AS stat_date FROM zi.zone_daily_stats', {}, 30_000,
    );
    const statDate = latestStat?.stat_date || new Date().toISOString().slice(0, 10);
    return await dbReadQuery(`
      SELECT base_name AS keyword, @statDate AS trend_date, tld_count,
        'coverage-baseline' AS source
      FROM zi.name_summary
      WHERE tld_count >= 2 AND LENGTH(base_name) BETWEEN 2 AND 48
        AND base_name NOT LIKE '%--%'
      ORDER BY tld_count DESC, base_name ASC
      LIMIT @limit
    `, { statDate, limit }, 30_000);
  } catch (err) {
    console.warn('[Trends] zone keyword trends unavailable:', err.message);
    return [];
  }
}

async function computeTrendsPayload(tldLimit, keywordLimit) {
  const [zoneTlds, indexedTlds, zoneKeywords] = await Promise.all([
    getZoneTldTrendsAsync(tldLimit),
    getIndexedTldSetAsync(),
    getZoneKeywordTrendsAsync(keywordLimit),
  ]);
  const observedTlds = await getObservedTldTrends(tldLimit, { excludeTlds: indexedTlds });
  const tlds = mergeTldTrendRows(zoneTlds, observedTlds, tldLimit);
  const observedKeywords = await getObservedKeywordTrends(keywordLimit);
  const keywords = mergeKeywordTrendRows(zoneKeywords, observedKeywords, keywordLimit);
  return {
    hasData:  hasTrendData() || tlds.length > 0 || keywords.length > 0,
    tlds,
    keywords,
    tldMode: tlds.some(t => t.metric === 'zone-growth') ? 'mixed' : 'baseline',
    tldMetrics: summarizeTldMetrics(tlds),
    keywordMode: keywords.some(k => String(k.source || '').includes('observed-feeds')) ? 'mixed' :
      keywords.some(k => k.source === 'coverage-baseline') ? 'coverage-baseline' : 'daily-diff',
    observedWindowDays: OBSERVED_TREND_DAYS,
    observedActivityDays: OBSERVED_ACTIVITY_DAYS,
  };
}

async function computeTldTrendsPayload(limit) {
  const [zoneTlds, indexedTlds] = await Promise.all([
    getZoneTldTrendsAsync(limit),
    getIndexedTldSetAsync(),
  ]);
  const observedTlds = await getObservedTldTrends(limit, { excludeTlds: indexedTlds });
  const tlds = mergeTldTrendRows(zoneTlds, observedTlds, limit);
  return {
    hasData: tlds.length > 0,
    mode: tlds.some(t => t.metric === 'zone-growth') ? 'mixed' : 'baseline',
    metrics: summarizeTldMetrics(tlds),
    observedActivityDays: OBSERVED_ACTIVITY_DAYS,
    tlds,
  };
}

async function computeZoneTrendsPayload(tldLimit, keywordLimit) {
  const [tlds, keywords] = await Promise.all([
    getZoneTldTrendsAsync(tldLimit),
    getZoneKeywordTrendsAsync(keywordLimit),
  ]);
  return {
    hasData: tlds.length > 0 || keywords.length > 0,
    tlds,
    keywords,
    tldMode: tlds.some(t => t.metric === 'zone-growth') ? 'zone-growth' : 'baseline',
    tldMetrics: summarizeTldMetrics(tlds),
    keywordMode: keywords.some(k => k.source === 'coverage-baseline') ? 'coverage-baseline' : 'daily-diff',
    observedWindowDays: OBSERVED_TREND_DAYS,
    observedActivityDays: OBSERVED_ACTIVITY_DAYS,
    refreshing: true,
  };
}

async function computeZoneTldTrendsPayload(limit) {
  const tlds = await getZoneTldTrendsAsync(limit);
  return {
    hasData: tlds.length > 0,
    mode: tlds.some(t => t.metric === 'zone-growth') ? 'zone-growth' : 'baseline',
    metrics: summarizeTldMetrics(tlds),
    observedActivityDays: OBSERVED_ACTIVITY_DAYS,
    tlds,
    refreshing: true,
  };
}

async function computeKeywordTrendsPayload(limit) {
  const zoneKeywords = await getZoneKeywordTrendsAsync(limit);
  const keywords = mergeKeywordTrendRows(
    zoneKeywords,
    await getObservedKeywordTrends(limit),
    limit,
  );
  return {
    hasData: keywords.length > 0,
    mode: keywords.some(k => String(k.source || '').includes('observed-feeds')) ? 'mixed' :
      keywords.some(k => k.source === 'coverage-baseline') ? 'coverage-baseline' : 'daily-diff',
    keywords,
  };
}

async function computeZoneKeywordTrendsPayload(limit) {
  const keywords = await getZoneKeywordTrendsAsync(limit);
  return {
    hasData: keywords.length > 0,
    mode: keywords.some(k => k.source === 'coverage-baseline') ? 'coverage-baseline' : 'daily-diff',
    keywords,
    refreshing: true,
  };
}

function scheduleTrendCacheRefresh(cacheKey, computeFn) {
  if (_trendsRefreshing.has(cacheKey)) return;
  _trendsRefreshing.add(cacheKey);
  setImmediate(async () => {
    try {
      setPersistentCache(cacheKey, { payload: await computeFn(), computedAt: Date.now() });
    } catch (e) {
      console.warn('[trends] background refresh failed:', e && e.message);
    } finally {
      _trendsRefreshing.delete(cacheKey);
    }
  });
}

// Serve a trend payload stale-while-revalidate from app_cache: instant after the first
// compute (survives restarts), background-refreshed only when >TTL stale (guarded).
async function serveCachedTrend(res, cacheKey, computeFn, computeColdPayload) {
  const cached = getPersistentCache(cacheKey);
  if (cached && cached.value && cached.value.payload) {
    res.json(cached.value.payload);
    if (cached.value.partial || Date.now() - (cached.value.computedAt || 0) > TRENDS_CACHE_TTL_MS) {
      scheduleTrendCacheRefresh(cacheKey, computeFn);
    }
    return;
  }
  if (computeColdPayload) {
    const payload = await computeColdPayload();
    setPersistentCache(cacheKey, { payload, computedAt: Date.now(), partial: true });
    res.json(payload);
    scheduleTrendCacheRefresh(cacheKey, computeFn);
    return;
  }
  const payload = await computeFn();
  setPersistentCache(cacheKey, { payload, computedAt: Date.now(), partial: false });
  res.json(payload);
}

app.get('/api/trends', requireAuth, async (req, res) => {
  const tldLimit = Math.min(1000, Math.max(1, parseInt(req.query.tldLimit || 500)));
  const keywordLimit = Math.min(1000, Math.max(1, parseInt(req.query.keywordLimit || 300)));
  try {
    await serveCachedTrend(
      res,
      `trends:${tldLimit}:${keywordLimit}`,
      () => computeTrendsPayload(tldLimit, keywordLimit),
      () => computeZoneTrendsPayload(tldLimit, keywordLimit),
    );
  } catch (err) {
    res.status(503).json({ error: 'trend-read-unavailable', detail: String(err?.message || err) });
  }
});

app.get('/api/tld-trends', requireAuth, async (req, res) => {
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit || 500)));
  try {
    await serveCachedTrend(
      res,
      `tld-trends:${limit}`,
      () => computeTldTrendsPayload(limit),
      () => computeZoneTldTrendsPayload(limit),
    );
  } catch (err) {
    res.status(503).json({ error: 'trend-read-unavailable', detail: String(err?.message || err) });
  }
});

app.get('/api/keyword-trends', requireAuth, async (req, res) => {
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit || 300)));
  try {
    await serveCachedTrend(
      res,
      `keyword-trends:${limit}`,
      () => computeKeywordTrendsPayload(limit),
      () => computeZoneKeywordTrendsPayload(limit),
    );
  } catch (err) {
    res.status(503).json({ error: 'trend-read-unavailable', detail: String(err?.message || err) });
  }
});

app.get('/api/trend-keyword', requireAuth, (req, res) => {
  const keyword = normalizeTrendBaseName(req.query.keyword || req.query.term || '');
  if (!keyword) return res.status(400).json({ error: 'keyword required' });
  const date = String(req.query.date || '').slice(0, 10);
  res.json(buildKeywordTrendDetail(keyword, date));
});

// ── GET /api/zone-index-status ──────────────────────────────────────────────
// Returns how many TLDs and names are currently in the zone index.
app.get('/api/zone-index-status', requireAuth, (req, res) => {
  const stats = getZoneIndexStats();
  res.json(stats);
});

// ── POST /api/zone-index-rebuild ─────────────────────────────────────────────
// Trigger a background rebuild of the zone index from downloaded zone files.
app.post('/api/zone-index-rebuild', requireAuth, (req, res) => {
  indexAllPendingZoneFiles().catch(err => console.error('[ZoneIndex rebuild]', err.message));
  res.json({ ok: true, message: 'Zone index rebuild started in background' });
});

// ── Agent-friendly category aliases ─────────────────────────────────────────
// Agents reading the manifest still reasonably GUESS intuitive paths like
// /auctions or /closeouts (usually with ?token=…) instead of the canonical
// /api/agentforge/domain-candidates?stream=… . Without this, those guesses fell
// through to the SPA catch-all below and returned HTML (or the agent ranked a
// stale file) — so an "auctions" ask silently got the wrong data. Serve the
// correct stream for these guesses, but ONLY for API-style calls (a token, a JSON
// Accept, or a format/compact/all param) so human navigation to /auctions still
// loads the app. Mirrors the /api/agentforge/domain-candidates handler exactly.
const CATEGORY_ALIASES = {
  '/auctions': 'godaddy-auction',
  '/godaddy-auctions': 'godaddy-auction',
  '/closeouts': 'godaddy-closeout',
  '/godaddy-closeouts': 'godaddy-closeout',
};
function isApiStyleRequest(req) {
  return !!(
    req.query.token ||
    req.get('x-domainscout-token') ||
    /\b(json|ndjson)\b/i.test(req.get('accept') || '') ||
    req.query.format || req.query.compact || req.query.all
  );
}
for (const [aliasPath, aliasStream] of Object.entries(CATEGORY_ALIASES)) {
  app.get(aliasPath, async (req, res, next) => {
    if (!isApiStyleRequest(req)) return next(); // browser → fall through to SPA
    try {
      // An explicit paged/limited JSON request → honor exactly what was asked.
      const fmt = String(req.query.format || '').toLowerCase();
      const explicitPagedJson = fmt === 'json' || req.query.limit != null || req.query.page != null;
      if (explicitPagedJson) {
        const resp = await buildAgentDomainCandidatesResponse(req, { stream: aliasStream });
        const compactMode = /^(1|true|yes|compact|names?)$/i.test(String(req.query.compact || req.query.fields || ''));
        if (compactMode && Array.isArray(resp.candidates)) {
          res.set('X-DomainScout-Rows', String(resp.candidates.length));
          res.type('text/csv').send(compactCandidatesToCsv(resp.candidates));
          return;
        }
        res.json(resp);
        return;
      }
      // DEFAULT for these agent-facing aliases: stream the COMPLETE inventory (no
      // cap) as COMPACT NDJSON. The paged JSON default returned a tiny slice (e.g.
      // 25 rows of 600k), starving any ranking task. The FULL-FIELD stream is the
      // other extreme: ~587MB for 600k auction rows, which streamed so slowly the
      // agent abandoned it and fell back to 1000 rows — so it ranked an arbitrary
      // 0.16% of the board and the "best 100" were junk. Compact rows (domain +
      // price/age/bids + buy URL) are ~9x lighter (~66MB), so the WHOLE board
      // transfers quickly and the agent ranks every candidate. compact carries the
      // auctionUrl now, so it is self-sufficient for the final answer. Opt out with
      // ?compact=0 (full fields) or ?all=0 (capped page).
      if (req.query.all == null) req.query.all = '1';
      if (req.query.compact == null) req.query.compact = '1';
      await streamAgentDomainCandidates(req, res, { stream: aliasStream });
    } catch (err) {
      if (res.headersSent) { res.destroy(err); return; }
      res.status(500).json({ error: err.message });
    }
  });
}

// ── Serve frontend ──────────────────────────────────────────────────────────
app.get(['/openapi.json', '/api/openapi.json'], (_req, res) => { res.json(describeApi()); });
app.get('/llms.txt', (req, res) => {
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim() || 'https';
  res.type('text/plain').send(llmsText(`${proto}://${req.get('host')}`));
});

// In-memory only (no database read on the health thread): the candidate-keys
// backfill's measured rate from the indexer worker's last progress message.
let _lastCandidateKeysProgress = null;
function saleWatchBackfillHealth() {
  let st = null;
  try { st = require('./sale-watch-search-indexer').searchIndexerState(); } catch (_) { st = null; }
  const p = st && st.progress;
  if (p && String(p.phase || '').startsWith('candidate-keys')) {
    _lastCandidateKeysProgress = { at: new Date().toISOString(), rid: p.rid ?? null, maxRid: p.maxRid ?? null, examined: p.examined ?? null, ms: p.ms ?? null, rowsPerSec: p.rowsPerSec ?? null, done: Boolean(p.done) };
  }
  return { indexerRunning: Boolean(st && st.running), phase: p ? p.phase || null : null, candidateKeys: _lastCandidateKeysProgress };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'domainscout', now: new Date().toISOString(), uptimeSeconds: Math.round(process.uptime()), dbMaintenance: require('./db-maintenance-child').dbMaintenanceState(), saleWatchMigration: RECON_ENABLED ? saleWatchMigration.migrationState() : { status: 'disabled' }, saleWatchBackfill: saleWatchBackfillHealth(), auctionVenues: auctionVenueHealth(), dropWatch: registryDropWatch.health({ nonBlocking: true }), zoneReleaseWatch: zoneReleaseWatch.health(), marketSiblingScan: marketSiblingScanHealth(), dbReadLanes: _dbReadPool.laneDepths() });
});

// Unknown API paths answer JSON, never the SPA shell, so token clients can tell real endpoints from misses.
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'not_found', path: req.path, hint: 'GET /openapi.json lists the API' });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// The durable reconstruction schema is prepared OFF the main thread after
// listen (server/sale-watch-schema-migration.js); readers report pending until then.
// Load the last daily feed snapshot synchronously BEFORE listening, so the
// first request after a restart is answered from it immediately.
if (RECON_ENABLED) saleWatchDailySnapshot.loadFromFile();
app.listen(PORT, () => {
  // Names the code the web process is stuck in whenever it stops answering.
  require('./main-thread-stall-watch').startMainThreadStallWatch({ port: PORT });
  require('./memory-watch').startMemoryWatch();
  if (db.maintenanceDeferred) void require('./db-maintenance-child').startDbMaintenance();
  if (RECON_ENABLED) {
    const hook = process.env.DOMAINSCOUT_SALE_WATCH_WAVE_TEST_HOOKS === '1' ? (process.env.DOMAINSCOUT_SALE_WATCH_MIGRATION_TEST_HOOK || null) : null;
    void saleWatchMigration.startSchemaMigration({ dbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'), testHook: hook });
    // Producer: shortly after boot, then at least every 5 minutes (and after every wave).
    saleWatchDailySnapshot.start();
  }
  console.log(`\n🔭 DomainScout running at http://localhost:${PORT} [build:godaddy-split]`);
  console.log('Scrape schedule: every 6 hours');
  console.log('Run manual scrape: POST /api/scrape\n');
  if (!BACKGROUND_JOBS_ENABLED) {
    console.log('[Background] all scheduled jobs disabled (DOMAINSCOUT_BACKGROUND_JOBS=0)');
    return;
  }

  setTimeout(() => {
    recentRegistrationCorpus.refreshIfDue()
      .then(result => console.log(`[RecentRegistrationCorpus] startup refresh: ${result.refreshed ? 'accepted' : 'already current'}`))
      .catch(error => console.warn(`[RecentRegistrationCorpus] startup refresh failed: ${error.message}`));
  }, 5_000);

  // Seller-DNS departures are discovered out of process so the desktop stays
  // responsive while hundreds of DNS/RDAP/web checks are adjudicated. The
  // immutable last successful file remains readable throughout each refresh.
  // Stagger startup builds behind the GoDaddy live inventory refresh (~60-90s)
  // so boot-time peak memory does not stack probable-projection (~1.7 GB) +
  // discovery (~0.9 GB) on top of GoDaddy (~2 GB).
  const probableBootDelayMs = Math.max(0, parseInt(process.env.DOMAINSCOUT_PROBABLE_BOOT_DELAY_MS || '150000', 10) || 150_000);
  const discoveryBootDelayMs = Math.max(0, parseInt(process.env.DOMAINSCOUT_DISCOVERY_BOOT_DELAY_MS || '210000', 10) || 210_000);
  scheduleWhenHeavyGateFree('sale-watch-probable-startup', probableBootDelayMs, () => buildProbableProjection('startup'));
  setTimeout(() => startSaleWatchDiscoveryScheduler({
    gate: heavyJobGate,
    onSeeded: () => buildProbableProjection('baseline-seed'),
    onPublished: () => { buildProbableProjection('discovery-publish'); if (RECON_ENABLED) void saleWatchDailySnapshot.refresh('discovery-publish'); },
  }), discoveryBootDelayMs).unref?.();

  // Maintain the generic known-positive sibling-TLD projection out of process. A
  // request never falls back to a multi-million-row JSON scan while this projection
  // warms; it receives a retryable 503 and the desktop remains responsive.
  scheduleWhenHeavyGateFree('cctld-index-startup', 60_000, () => startCctldIndexWorker('startup'));
  setInterval(() => startCctldIndexWorker('scheduled'), 5 * 60_000);
  marketSiblingScanSupervisor.watch({ stream: 'godaddy-auction', sourceTlds: '.com', targetTlds: '.ai' });
  for (const spec of [
    { stream: 'godaddy-auction', sourceTlds: '*', targetTlds: '.ai' },
    { stream: 'godaddy-auction', sourceTlds: '*', targetTlds: '.io' },
    { stream: 'godaddy-auction', sourceTlds: '*', targetTlds: '.com' },
    { stream: 'dropcatch-auction', sourceTlds: '*', targetTlds: '.ai' },
    { stream: 'dropcatch-auction', sourceTlds: '*', targetTlds: '.io' },
    { stream: 'dropcatch-auction', sourceTlds: '*', targetTlds: '.com' },
  ]) {
    marketSiblingScanSupervisor.watch(spec);
  }
  scheduleWhenHeavyGateFree('market-sibling-startup', 30_000, () => {
    try { marketSiblingScanSupervisor.tick(); } catch (error) { console.warn(`[MarketSibling] startup tick failed: ${error.message}`); }
  });
  // Every minute: start any tracked scan that is incomplete for the current
  // snapshot, idle and past its failure backoff. One primary-key read per scan.
  setInterval(() => {
    if (heavyJobGate.current()) return;
    try { marketSiblingScanSupervisor.tick(); } catch (error) { console.warn(`[MarketSibling] supervisor tick failed: ${error.message}`); }
  }, 60_000).unref();

  // Heuristic quality scoring was removed — it rewarded the wrong things (it
  // scored numeric junk highly) and gave a false signal of "best". Domain
  // judgment now belongs to whoever is looking (a person, or an agent reasoning
  // over the real name), not a length/TLD formula. Backfill intentionally gone.

  refreshLogicalTlds()
    .then(info => console.log(`[TLDs] ${info.count} logical TLDs loaded from ${info.source}${info.error ? ` (refresh error: ${info.error})` : ''}`))
    .catch(err => console.warn('[TLDs] refresh failed:', err.message));
  setInterval(() => {
    refreshLogicalTlds()
      .then(info => console.log(`[TLDs] refreshed IANA-root universe ${info.version || 'unverified'} (${info.count})`))
      .catch(err => console.warn('[TLDs] scheduled refresh failed:', err.message));
  }, 12 * 60 * 60 * 1000);

  // Auto-scrape on startup if the database is empty
  // COUNT(*) over the multi-million-row production table is a synchronous cold-start
  // scan. It used to leave port 51551 listening while the event loop could not answer
  // even `/`, which looked like a hung app for minutes. Existence is the actual policy.
  const hasAnyDomain = Boolean(db.prepare('SELECT 1 AS present FROM domains LIMIT 1').get());
  if (!hasAnyDomain && BACKGROUND_BULK_REFRESH_ENABLED) {
    const result = startScrapeWorker('startup-empty-db', { includeCZDS: false });
    if (!result.ok) console.log(`[Startup] Initial scrape skipped — ${result.message}`);
  }
  // Defer startup venue refreshes whenever a memory-heavy job (such as the
  // GoDaddy inventory refresh or Sale Watch scan) owns heavyJobGate so boot
  // workers cannot stack past the container memory limit.
  const scheduleStartupRefreshWhenGateFree = (label, delayMs, runFn, maxAttempts = 15) => {
    let attempts = 0;
    const attempt = () => {
      if (!BACKGROUND_BULK_REFRESH_ENABLED) return;
      const activeHeavy = heavyJobGate.current();
      if (activeHeavy && attempts < maxAttempts) {
        attempts += 1;
        console.log(`[Startup] Deferring ${label} refresh while heavy job "${activeHeavy.name}" is active (retry ${attempts}/${maxAttempts} in 60s)`);
        const retry = setTimeout(attempt, 60_000);
        retry.unref?.();
        return;
      }
      runFn();
    };
    const timer = setTimeout(attempt, delayMs);
    timer.unref?.();
  };

  scheduleStartupRefreshWhenGateFree('namecheap/dynadot', 15_000, () => {
    const health = namecheapInventoryHealth();
    if (!health.current) {
      const result = startScrapeWorker('namecheap-startup-current-inventory', { namecheapOnly: true });
      if (!result.ok) console.log(`[Namecheap] Startup refresh skipped — ${result.message}`);
    }
    if (dynadotBoardConfigured() && !largeProviderSnapshotHealth('dynadot-auction').current) {
      const result = startScrapeWorker('dynadot-startup-current-inventory', { dynadotOnly: true });
      if (!result.ok) console.log(`[Dynadot] Startup refresh skipped — ${result.message}`);
    }
  });
  scheduleStartupRefreshWhenGateFree('pending-delete/dropcatch', 30_000, () => {
    if (!largeProviderSnapshotHealth('pending-delete-drops').current) {
      const result = startScrapeWorker('pending-delete-startup-current-inventory', { pendingDeleteOnly: true });
      if (!result.ok) console.log(`[PendingDeleteFeed] Startup refresh skipped — ${result.message}`);
    }
    if (!largeProviderSnapshotHealth('dropcatch-auction').current) {
      const result = startScrapeWorker('dropcatch-startup-current-inventory', { dropcatchOnly: true });
      if (!result.ok) console.log(`[DropCatch] Startup refresh skipped — ${result.message}`);
    }
  });

  // Pre-warm the off-main GoDaddy worker before the desktop declares itself ready.
  // The cache is hundreds of MB on production laptops, so a cold first-view parse can
  // outlast a browser request. Readiness exposes the worker state and the desktop waits
  // for it, while every parse remains off the web thread.
  if (GODADDY_WORKER_ENABLED && GODADDY_STARTUP_PREWARM_ENABLED) {
    setTimeout(() => {
      // The desktop opens on auctions, so warm that index first and leave the worker
      // free to serve the opening page. Closeout warms on its first view (with the UI's
      // bounded retry) or after the next inventory refresh.
      for (const stream of ['godaddy-auction']) {
        const t0 = Date.now();
        goDaddyWorkerQuery({ stream, query: {}, sortBy: 'auction_end', sortDir: 'ASC', pageNum: 1, limitNum: 1, dateWindow: null, dateFilterIgnoredReason: null }, 180_000)
          .then(() => console.log(`[GoDaddy] startup worker pre-warm ${stream} parsed in ${Date.now() - t0}ms`))
          .catch(() => {}); // fire-and-forget; the parse is the point, the result is discarded
      }
    }, 1_500);
  } else if (GODADDY_WORKER_ENABLED) {
    console.log('[GoDaddy] startup worker pre-warm disabled; inventory warms on first view');
  }

  setTimeout(() => {
    if (!STARTUP_MAINTENANCE_ENABLED) {
      console.log('[CZDS] Startup drop import disabled; set DOMAINSCOUT_STARTUP_MAINTENANCE_ENABLED=1 for maintenance');
      return;
    }
    runCzdsDropImportMaintenance('startup');
  }, 30_000);

  if (DROP_FEED_ENABLED) {
    setTimeout(() => {
      const hasSourceState = Boolean(getDropSourceStatus(WHOISFREAKS_SOURCE));
      startDroppedFeedSync('startup', {
        days: hasSourceState ? 2 : Number(process.env.DOMAINSCOUT_DROP_FEED_INITIAL_DAYS || 90),
      });
    }, 5_000);
  }

  scheduleWhenHeavyGateFree('expired-dogfood-startup', 120_000, () => {
    startExpiredDogfood('startup');
  });

  setTimeout(() => {
    scheduleExpiredAvailabilityCooldownRetry('startup');
  }, 50_000);

  scheduleWhenHeavyGateFree('stats-cache-startup', 60_000, () => {
    refreshStatsCache({ force: true });
  });

  setTimeout(() => {
    if (!NRD_IMPORT_ENABLED) return;
    const nrdDb = getNrdDb();
    let hasTokens = false;
    try { hasTokens = Boolean(nrdDb.prepare('SELECT 1 FROM zone_daily_tokens LIMIT 1').get()); } catch (_) { hasTokens = false; }
    const days = hasTokens ? 3 : 30;
    runNrdTopUp(nrdDb, { days })
      .then(summary => {
        const imported = (summary.results || []).filter(r => r.imported).length;
        console.log(`[NRD] Startup top-up (${days}d): ${imported}/${(summary.results || []).length} days imported`);
      })
      .catch(err => console.warn('[NRD] Startup top-up failed:', err.message));
  }, 120_000);

  setTimeout(() => {
    if (!RECON_ENABLED) return;
    // Off the main Express thread so startup universe diffs never freeze /live.
    Promise.resolve(afterSaleWatchMigration('startup pass', () => require('./db-jobs').runDbJob('sale-watch-daily-universe-pass', {
      args: {
        saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db'),
        universeDir: SALE_WATCH_RECON_UNIVERSE_DIR,
      },
      timeoutMs: 2 * 60 * 60_000,
    })))
      .then(done => {
        if (!done || !done.ok) {
          console.warn('[SaleWatchRecon] startup pass failed:', done?.error || 'unknown error');
          return;
        }
        const summary = done.result || {};
        console.log(`[SaleWatchRecon] startup pass: ${summary.ran ? `day ${summary.day} (${summary.exits || 0} exits, ${summary.entries || 0} entries)` : `skipped (${summary.reason})`}`);
      })
      .catch(err => console.warn('[SaleWatchRecon] startup pass failed:', err.message));
  }, 180_000);

  setTimeout(() => {
    if (!RECON_ENABLED) return;
    runScheduledProbeWave('startup');
  }, 240_000);

  // Re-scores the trailing 30 days of stored evidence once per adjudicator
  // version change (see server/sale-watch-evidence.js VERSION). Isolated in
  // db-jobs.js so sale_watch.db write locks never block the main HTTP thread.
  setTimeout(() => {
    if (!RECON_ENABLED) return;
    Promise.resolve(afterSaleWatchMigration('reassess', () => require('./db-jobs').runDbJob('sale-watch-reassess', {
      args: { saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db') },
      timeoutMs: 60 * 60_000,
    })))
      .then(done => (done && done.ok
        ? console.log(`[SaleWatchRecon] reassess: ${JSON.stringify(done.result)}`)
        : console.warn('[SaleWatchRecon] reassess failed:', done?.error || 'unknown error')))
      .catch(err => console.warn('[SaleWatchRecon] reassess failed:', err.message));
  }, 250_000);

  // Deliverable 4: backfill 2026-09-17 through today under the current
  // intake rules (platform/expiry exclusion, learned-platform thresholds),
  // once per INTAKE_RULES_VERSION change. Isolated in db-jobs.js off the HTTP thread.
  setTimeout(() => {
    if (!RECON_ENABLED) return;
    Promise.resolve(afterSaleWatchMigration('intake backfill', () => require('./db-jobs').runDbJob('sale-watch-intake-backfill', {
      args: { saleWatchDbPath: path.join(DATA_BASE_PATH, 'sale_watch.db') },
      timeoutMs: 60 * 60_000,
    })))
      .then(done => (done && done.ok
        ? console.log(`[SaleWatchRecon] intake backfill: ${JSON.stringify(done.result)}`)
        : console.warn('[SaleWatchRecon] intake backfill failed:', done?.error || 'unknown error')))
      .catch(err => console.warn('[SaleWatchRecon] intake backfill failed:', err.message));
  }, 260_000);

  setTimeout(() => {
    if (!REG_CLUSTERS_ENABLED) return;
    Promise.resolve(afterSaleWatchMigration('reg clusters startup', () => runRegClustersSequence('startup'))).catch(err => console.warn('[RegClusters] startup sequence failed:', err.message));
  }, 300_000);

  // skip-if-board-exists inside runDailyEngine makes a repeat startup call free.
  setTimeout(() => {
    if (!PORTFOLIO_ENGINE_ENABLED) return;
    Promise.resolve(afterSaleWatchMigration('portfolio engine startup', () => runPortfolioEngineSequence('startup'))).catch(err => console.warn('[PortfolioEngine] startup sequence failed:', err.message));
  }, 360_000);

  // Page dedupe in sales_comps_pages makes a repeat startup refresh cheap, so
  // this can safely run every boot even if the daily cron already ran today.
  setTimeout(() => {
    if (!SALES_COMPS_ENABLED) return;
    Promise.resolve(afterSaleWatchMigration('sales comps startup', () => runSalesCompsRefreshSequence('startup'))).catch(err => console.warn('[SalesComps] startup sequence failed:', err.message));
  }, 480_000);

  // Keep the substring-search index (domain_fts) current as scrapes add rows.
  // Incremental + trigger-free, so it adds no overhead to bulk inserts; a few-minute
  // lag before a freshly-scraped name is searchable is fine for a discovery tool.
  if (db.domainFtsReady && DOMAIN_FTS_SYNC_ENABLED) {
    // In its own process: the insert is a write on the largest table (see server/db-jobs.js).
    const syncFts = () => {
      if (heavyJobGate.current()) return Promise.resolve();
      return require('./db-jobs').runDbJob('fts-sync').then(done => {
        if (!done.ok) console.warn(`[FTS] sync failed: ${done.error}`);
        else if (done.result?.indexed) console.log(`[FTS] indexed ${done.result.indexed} new domains in ${Math.round(done.durationMs / 1000)}s`);
      });
    };
    scheduleWhenHeavyGateFree('fts-sync-startup', 90_000, () => { void syncFts(); });
    setInterval(() => { void syncFts(); }, 180_000).unref?.();
  } else if (db.domainFtsReady) {
    console.log('[FTS] Background sync disabled; run index maintenance outside the desktop web process');
  }

  // Accurate TLD counts are produced by a separate background process. The UI
  // reads only full-universe tld_check_cache results as final counts.
  if (process.env.DOMAINSCOUT_TLD_ACCURACY_WORKER === '1') {
    scheduleWhenHeavyGateFree('tld-accuracy-startup', 90_000, () => startTldAccuracyWorkerProcess('startup'));
  } else if (process.env.ENABLE_TLDS_WORKER === '1') {
    startWorker();
  } else {
    console.log('[TLDs Worker] Disabled (set DOMAINSCOUT_TLD_ACCURACY_WORKER=1 to enable accurate backfill)');
  }

  // Startup zone indexing can run for a long time and uses synchronous SQLite
  // work, so keep it out of the web process unless explicitly enabled.
  setTimeout(() => {
    if (STARTUP_ZONE_INDEX_ENABLED) {
      indexAllPendingZoneFiles().catch(err => console.error('[ZoneIndex startup]', err.message));
    } else {
      console.log('[ZoneIndex] Startup indexing disabled; set DOMAINSCOUT_STARTUP_ZONE_INDEX_ENABLED=1 for maintenance');
    }
    attachZoneIndex(); // attach for cross-DB filtering (zone_index.db created by zone-indexer)
    if (process.env.ENABLE_STARTUP_TLD_COUNT_SYNC === '1') {
      setImmediate(() => syncBaseTldCounts({ reason: 'startup' }));
    } else {
      console.log('[TLDCounts] Startup sync disabled; set ENABLE_STARTUP_TLD_COUNT_SYNC=1 for maintenance');
    }
  }, 8000);

  // Run migrations + rescrape after server is healthy (non-blocking)
  setTimeout(async () => {
    if (!STARTUP_MAINTENANCE_ENABLED) {
      console.log('[Migration] Startup maintenance disabled; set DOMAINSCOUT_STARTUP_MAINTENANCE_ENABLED=1 for maintenance');
      return;
    }

    try {
      const c1 = db.prepare(`UPDATE domains SET stream = 'godaddy-closeout' WHERE source = 'GoDaddy Closeout' AND stream = 'godaddy-auction'`).run();
      console.log(`[Migration] closeout re-tag: ${c1.changes} rows`);
      // Remove duplicate GoDaddy rows: if a domain exists in both streams, keep the closeout row only
      const c3 = db.prepare(`DELETE FROM domains WHERE stream = 'godaddy-auction' AND saved = 0 AND skipped = 0 AND domain IN (SELECT domain FROM domains WHERE stream = 'godaddy-closeout')`).run();
      console.log(`[Migration] GoDaddy dedup: removed ${c3.changes} auction rows that also had a closeout row`);
      const c4 = purgeEndedAuctions(db);
      console.log(`[Migration] ended auction purge: removed ${c4} rows`);
      if (c1.changes || c3.changes || c4) {
        bustCache();
        invalidateStatsCache();
      }
    } catch (err) {
      console.error('[Migration error]', err.message);
    }
    // Re-scrape if closeout stream is empty (first deploy after split)
    const closeoutCount = db.prepare(`SELECT COUNT(*) as n FROM domains WHERE stream = 'godaddy-closeout'`).get().n;
    if (closeoutCount === 0 && BACKGROUND_BULK_REFRESH_ENABLED) {
      const result = startScrapeWorker('startup-empty-closeout', { includeCZDS: false });
      if (!result.ok) console.log(`[Startup] closeout scrape skipped — ${result.message}`);
    }
  }, 5000);
});
