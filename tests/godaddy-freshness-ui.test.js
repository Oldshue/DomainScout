'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const marketSiblingWorker = fs.readFileSync(path.join(root, 'server', 'market-sibling-scan-worker.js'), 'utf8');
const phasedHeavyChild = fs.readFileSync(path.join(root, 'server', 'phased-heavy-child.js'), 'utf8');
const largeProviderWorker = fs.readFileSync(path.join(root, 'server', 'large-provider-worker.js'), 'utf8');

test('GoDaddy UI requests fail closed when validated inventory is stale', () => {
  assert.match(server, /largeProviderSnapshotHealth\(streamForCache\)/);
  assert.match(server, /status\(503\)\.json\(\{/);
  assert.match(server, /error: 'inventory-not-current'/);
  assert.match(server, /Provider rows are withheld until a complete current snapshot is validated/);
});

test('desktop projection visibly distinguishes verified, refreshing, and blocked inventory', () => {
  assert.match(html, /id="inventory-status"/);
  assert.match(app, /Verified current/);
  assert.match(app, /Refreshing verified inventory/);
  assert.match(app, /Inventory not current/);
  assert.match(app, /Stale auction list withheld/);
});

test('an open desktop view rechecks freshness so rows cannot silently age in place', () => {
  assert.match(app, /setInterval\(\(\) => this\.monitorGoDaddyInventory\(\), 60000\)/);
  assert.match(app, /!state\.currentInventoryIsCurrent/);
  assert.match(app, /health\.verifiedAt !== state\.currentInventoryVerifiedAt/);
});

test('desktop open refresh obeys the server freshness contract', () => {
  const start = app.indexOf('async refreshGoDaddyPricesOnOpen()');
  const end = app.indexOf('\n  formatInventoryAge(', start);
  const refreshOnOpen = app.slice(start, end);
  assert.match(refreshOnOpen, /if \(!before\) return/);
  assert.match(refreshOnOpen, /before\?\.refreshMaxAgeMs/);
  assert.match(refreshOnOpen, /before\?\.inventory\?\.current/);
  assert.doesNotMatch(refreshOnOpen, /maxAgeMs\) < 2 \* 60 \* 1000/);
});

test('a transient desktop request failure retries within a bounded recovery window', () => {
  assert.match(app, /Waiting for domain list/);
  assert.match(app, /_inventoryRetryDelay\(key, options\.retryAfterMs\)/);
  assert.match(app, /const budgetMs = 2 \* 60 \* 1000/);
  assert.match(app, /failureTitle: 'Verified auction list is unavailable'/);
  assert.match(app, /_scheduleDomainForegroundRetry\(key, retryMs/);
  assert.match(app, /this\._inventoryRetryState = null/);
});

test('post-budget inventory recovery is automatic, low-frequency, and request-scoped', () => {
  assert.match(app, /_scheduleInventoryRecovery\(inventoryRequestKey/);
  assert.match(app, /_inventoryRecoveryBaseMs: 30_000/);
  assert.match(app, /this\._activeInventoryRequestKey !== normalizedKey/);
  assert.match(app, /recovery continues automatically/);
  assert.doesNotMatch(app, /warming:\$\{params\.toString\(\)\}/);
  assert.doesNotMatch(app, /request-error:\$\{params\.toString\(\)\}/);
});

test('worker parse failures are not mislabeled as temporary warming', () => {
  assert.match(server, /error: 'inventory-index-failed'/);
  assert.match(server, /error: 'inventory-index-warming'/);
  assert.match(server, /if \(!result\.ok\)/);
  assert.match(server, /error\.code = 'PROVIDER_INDEX_FAILED'/);
  assert.doesNotMatch(server, /godaddy-worker-unusable/);
  assert.match(app, /data\.error === 'inventory-index-failed'/);
  assert.match(app, /renderTableFailure/);
});

test('post-refresh warm-up parses large inventory only in the query worker', () => {
  const helperStart = server.indexOf('function prewarmGoDaddyQueryWorker');
  const helperEnd = server.indexOf('\nfunction startGoDaddyRefreshWorker', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'worker pre-warm helper must exist');
  const helper = server.slice(helperStart, helperEnd);
  assert.match(helper, /goDaddyWorkerQuery/);
  assert.match(helper, /operation: 'warm'/);
  assert.doesNotMatch(helper, /readGoDaddyInventory(?:Index|DomainMap|Cache)/);

  assert.match(largeProviderWorker, /msg\.operation === 'warm'/);
  assert.match(largeProviderWorker, /prepareSparseEvidenceIndex\(index\)/);

  assert.match(server, /if \(unchanged\) \{[\s\S]*preserving query worker and sibling-scan generation[\s\S]*\} else \{\s*recycleGoDaddyQueryWorker\(\['godaddy-auction'\]\)/);
  assert.match(server, /prewarmGoDaddyQueryWorker\(\['godaddy-closeout'\]\)/);
});

test('post-refresh worker recycle frees the previous parsed generation before warming', () => {
  const recycleStart = server.indexOf('function recycleGoDaddyQueryWorker');
  const recycleEnd = server.indexOf('\nasync function goDaddyWorkerQuery', recycleStart);
  const recycle = server.slice(recycleStart, recycleEnd);
  assert.match(recycle, /worker\.terminate\(\)/);
  assert.ok(recycle.indexOf('worker.terminate()') < recycle.lastIndexOf('prewarmGoDaddyQueryWorker(streams)'));
  assert.match(server, /if \(_gdWorkerRecyclePromise\) await _gdWorkerRecyclePromise/);
  assert.match(server, /if \(_gdWorker !== w\) return/);
});

test('full-board refresh yields CPU to interactive desktop requests', () => {
  const workerStart = server.indexOf('function startGoDaddyRefreshWorker');
  const workerEnd = server.indexOf('\nfunction attachZoneIndex', workerStart);
  const worker = server.slice(workerStart, workerEnd);
  assert.match(worker, /fs\.existsSync\('\/usr\/bin\/nice'\)/);
  assert.match(worker, /args = \['-n', '10', process\.execPath, \.\.\.childArgs\]/);
  assert.match(worker, /spawn\(command, args/);
});

test('desktop startup and worker failures preserve web responsiveness', () => {
  assert.match(server, /DOMAINSCOUT_GODADDY_STARTUP_PREWARM/);
  assert.match(server, /queryIndex: goDaddyQueryReadiness\(\)/);
  assert.match(server, /_gdWorkerReadyByStream/);
  assert.match(server, /for \(const stream of \['godaddy-auction'\]\)/);
  assert.match(server, /startup refresh skipped — verified cache is current/);
  assert.match(server, /error: 'inventory-index-warming'/);
  assert.doesNotMatch(server, /\[godaddy-worker\] fallback to sync/);
  assert.match(server, /startup-current-inventory/);
  assert.match(server, /background-current-inventory/);
  assert.match(server, /GODADDY_BACKGROUND_REFRESH_MAX_AGE_MS/);
  assert.match(app, /Preparing verified auction list/);
  assert.match(app, /_inventoryWarmRetryTimer/);
  assert.ok(app.indexOf('this.loadDomains()') < app.indexOf('this.loadStats();'));
});

test('expired diagnostics never race the auction page or its filters', () => {
  const initStart = app.indexOf('async init()');
  const initEnd = app.indexOf('\n  async refreshGoDaddyPricesOnOpen', initStart);
  const init = app.slice(initStart, initEnd);
  assert.doesNotMatch(init, /Promise\.all\(\[this\.loadDomains\(\), this\.checkConfig\(\)\]\)/);
  assert.match(init, /if \(this\._toolPanels\.includes\(state\.stream\)\)[\s\S]*?else \{\s*await this\.loadDomains\(\);\s*\}\s*if \(this\.isExpiredView\(\)\) this\.checkConfig\(\);/);
  assert.match(init, /setInterval\(\(\) => \{\s*if \(this\.isExpiredView\(\)\) this\.checkConfig\(\);/);

  const streamStart = app.indexOf('setStream(stream)');
  const streamEnd = app.indexOf('\n  // ── TLD filter', streamStart);
  const setStream = app.slice(streamStart, streamEnd);
  assert.match(setStream, /const pageLoad = this\.loadDomains\(\)/);
  assert.match(setStream, /if \(this\.isExpiredView\(\)\) \{\s*pageLoad\.then/);
  assert.match(app, /fetch\(`\$\{API\}\/api\/config-status\?full=1`\)/);
});

test('legacy config polling is lightweight and cannot strand auction filters', () => {
  const routeStart = server.indexOf("app.get('/api/config-status'");
  const routeEnd = server.indexOf('\nlet czdsSyncRunning', routeStart);
  const route = server.slice(routeStart, routeEnd);
  const compatibilityReturn = route.indexOf("if (req.query.lightweight === '1' || auctionDesktopCompatibilityRequest)");
  const expensiveProjection = route.indexOf('const zoneStats = getZoneIndexStats()');
  assert.ok(compatibilityReturn >= 0 && compatibilityReturn < expensiveProjection);
  assert.match(route.slice(compatibilityReturn, expensiveProjection), /lightweight: true/);
  assert.match(route.slice(compatibilityReturn, expensiveProjection), /return res\.json/);
  assert.match(route.slice(0, expensiveProjection), /stream=godaddy-/);
});

test('a cold sidebar stats cache cannot block the auction request loop', () => {
  const routeStart = server.indexOf("app.get('/api/stats'");
  const routeEnd = server.indexOf("app.patch('/api/domains/:id'", routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /if \(STATS_REFRESH_ENABLED\) refreshStatsCache\(\{ force: true \}\)/);
  assert.match(route, /warming: STATS_REFRESH_ENABLED/);
  assert.doesNotMatch(route, /const stats = buildStats\(\)/);
});

test('a serveable auction page is delivered before a due provider refresh starts', () => {
  const routeStart = server.indexOf("app.get('/api/domains'");
  const routeEnd = server.indexOf("app.get('/api/domain/", routeStart);
  const route = server.slice(routeStart, routeEnd);
  const blockedRefresh = route.indexOf("startGoDaddyRefreshWorker('stale-live-view')");
  const finishHook = route.indexOf("res.once('finish'");
  const deferredRefresh = route.indexOf("startGoDaddyRefreshWorker('stale-live-view')", blockedRefresh + 1);
  assert.ok(blockedRefresh >= 0, 'a blocked snapshot must repair immediately');
  assert.ok(finishHook > blockedRefresh, 'serveable refresh must be attached to response completion');
  assert.ok(deferredRefresh > finishHook, 'the large refresh must start only after rows are delivered');
  assert.match(route, /setTimeout\(\(\) => startGoDaddyRefreshWorker\('stale-live-view'\), 1_000\)/);
});

test('cache-backed GoDaddy filters divert before SQLite query planning', () => {
  const routeStart = server.indexOf("app.get('/api/domains'");
  const routeEnd = server.indexOf("app.get('/api/domain/", routeStart);
  const route = server.slice(routeStart, routeEnd);
  const earlyWorker = route.indexOf('const earlySortBy');
  const sqlPlanning = route.indexOf('const conditions = []');
  assert.ok(earlyWorker >= 0 && earlyWorker < sqlPlanning);
  assert.match(route.slice(earlyWorker, sqlPlanning), /serveGoDaddyViaWorker/);
  assert.match(route.slice(earlyWorker, sqlPlanning), /canUseGoDaddyCacheForDomainRequest/);
  assert.match(server, /taken_in_count: row\.taken_in_count/);
  const worker = fs.readFileSync(path.join(root, 'server', 'large-provider-worker.js'), 'utf8');
  const query = fs.readFileSync(path.join(root, 'server', 'godaddy-query.js'), 'utf8');
  assert.match(query, /takenInBaseSets/);
  assert.match(server, /FROM sibling_tld_status status/);
  assert.match(server, /await dbReadQuery/);
  assert.doesNotMatch(worker, /better-sqlite3|SELECT base_name FROM cctld_taken_idx/);
  assert.match(worker, /taken_in_checked_count: takenCount/);
  assert.match(worker, /taken_in_evidence: buildExplicitSiblingEvidence/);
  assert.match(server, /provider-sibling-evidence-mismatch/);
  assert.match(worker, /tlds_taken: metadata \? \(metadata\.tldsVerified \? metadata\.tldsTaken : null\)/);
  assert.match(worker, /extensionEvidenceByBase: evidence\?\.baseMetadata/);
  assert.match(worker, /extensionLowerBoundForRow\(row, metadata\)/);
  assert.match(worker, /sortValuesByBase: msg\.sortBy === 'tlds_taken'/);
  assert.match(server, /FROM cctld_taken_idx positive_idx/);
  assert.match(server, /loadSharedTakenPositiveSets/);
  assert.match(server, /setsByTld\[row\.tld\]\.add\(row\.base_name\)/);
  assert.match(server, /reapplySortBy: opts\.sortBy === 'tlds_taken' \? 'tlds_taken' : null/);
  assert.doesNotMatch(
    server,
    /sortBy === 'tlds_taken' && req\.query\.takenIn == null/,
    'materialized extension counts must remain on the large-provider worker even without a selected-TLD facet',
  );
  assert.match(server, /isPositiveSelectedTldRequest\(req\.query, normalizeTakenInTlds\(req\.query\.takenIn\)\)/);
  assert.doesNotMatch(server, /const positivePartial = String\(req\.query\.takenInMode/);
  assert.match(server, /tlds_checked_at: row\.tlds_checked_at \?\?/);

  const projectionStart = server.indexOf('async function buildSelectedTldBaseMetadata');
  const projectionEnd = server.indexOf('\n// Serve a GoDaddy cache', projectionStart);
  const projection = server.slice(projectionStart, projectionEnd);
  assert.match(projection, /SELECT status\.tld, status\.base_name, status\.checked_at\s+FROM sibling_tld_status status/);
  assert.match(projection, /datetime\(status\.checked_at\) >= datetime\(@takenProjectionCutoff\)/);
  assert.match(projection, /FROM cctld_taken_idx positive_idx/);
  assert.match(projection, /cctldTakenIdxReady\(tlds\)/);
  assert.doesNotMatch(projection, /FROM zi\.name_summary/);
  assert.match(projection, /baseMetadata: /);
  assert.match(projection, /buildSelectedTldBaseMetadata/);
  assert.match(projection, /SELECTED_TLD_METADATA_MAX/);
  assert.match(projection, /SELECTED_TLD_RECEIPT_DEMAND_MAX/);
  assert.match(projection, /enqueueNameverseRefresh/);
  let tldCheckCacheIdx = projection.indexOf('FROM tld_check_cache');
  assert.ok(tldCheckCacheIdx >= 0, 'expected at least one FROM tld_check_cache occurrence');
  while (tldCheckCacheIdx >= 0) {
    const windowSlice = projection.slice(tldCheckCacheIdx, tldCheckCacheIdx + 600);
    assert.match(windowSlice, /base_name IN \(/, 'expected base_name IN ( within 600 chars of FROM tld_check_cache');
    tldCheckCacheIdx = projection.indexOf('FROM tld_check_cache', tldCheckCacheIdx + 1);
  }
});

test('synchronous FTS maintenance can be kept out of the desktop web process', () => {
  assert.match(server, /DOMAINSCOUT_FTS_SYNC_ENABLED/);
  assert.match(server, /db\.domainFtsReady && DOMAIN_FTS_SYNC_ENABLED/);
  assert.match(server, /\[FTS\] Background sync disabled/);
});

test('desktop GoDaddy pages can avoid all main-thread SQLite enrichment', () => {
  assert.match(server, /DOMAINSCOUT_GODADDY_MAIN_THREAD_ENRICHMENT/);
  assert.match(server, /hydrateDb: isGoDaddy && GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED/);
  assert.match(server, /domains = hydrateProviderSnapshotPage\(domains, \{/);
  assert.match(server, /DOMAINSCOUT_PROVIDER_NAMEVERSE_HYDRATION/);
  // Extension evidence is read in a read lane before the hydration step, under the same switch.
  assert.match(server, /if \(PROVIDER_NAMEVERSE_HYDRATION_ENABLED\) domains = await enrichPageTldCountsOffMain\(domains\);/);
  assert.match(server, /extensionHydration: false,/);
  assert.match(server, /liveOverlay: isGoDaddy && GODADDY_MAIN_THREAD_ENRICHMENT_ENABLED/);
});

test('selected-TLD market views render verified positives without awaiting a whole-inventory sweep', () => {
  const serveStart = server.indexOf('async function serveGoDaddyViaWorker');
  const serveEnd = server.indexOf('\nasync function buildGoDaddyCacheDomainsResponse', serveStart);
  assert.ok(serveEnd > serveStart);
  const serve = server.slice(serveStart, serveEnd);
  assert.match(serve, /loadTakenInEvidenceProjection\(req\.query, \{ stream, meta \}\)/);
  assert.doesNotMatch(serve, /requireCompleteMarketSiblingCoverage/);
  assert.doesNotMatch(serve, /error: 'sibling-index-warming'|Partial results are withheld/);
  assert.match(serve, /partial-known-positives/);
  assert.match(serve, /coverageComplete === true/);
  assert.match(serve, /snapshot-complete-registration-check/);
  assert.match(serve, /knownPositiveCount/);
  assert.match(server, /DOMAINSCOUT_MARKET_SIBLING_AUTOSCAN === '0'/);
  assert.match(server, /selectedTldProjectionCacheKey/);
  assert.match(server, /TAKEN_PROJECTION_CACHE_MAX = 32/);
  assert.match(server, /getTakenProjectionCache\(projectionCacheKey\)/);
});

test('provider page evidence avoids random probes for labels without complete receipts', () => {
  // The reads live in server/page-extension-evidence.js (shared by the read lane and
  // the in-place form); the request thread only materializes what they return.
  const start = server.indexOf('function enrichPageTldCounts');
  const end = server.indexOf('\nfunction overlayGoDaddyInventoryRows', start);
  assert.ok(start > 0 && end > start);
  const materialize = server.slice(start, end);
  assert.doesNotMatch(materialize, /db\.prepare\(/, 'page evidence SQL stays in the shared reader');
  assert.match(materialize, /readPageExtensionEvidence\(db, params/);
  const projection = fs.readFileSync(path.join(__dirname, '../server/page-extension-evidence.js'), 'utf8') + materialize;
  assert.match(projection, /FROM base_tld_counts/);
  assert.match(projection, /source = 'nameverse-complete'/);
  assert.match(projection, /source = \?/);
  assert.match(projection, /receiptCandidates\.length/);
  assert.match(projection, /FROM sibling_tld_status/);
  assert.doesNotMatch(projection, /FROM cctld_taken_idx/, 'legacy receipts must not bypass the resolver-version fence');
  assert.match(projection, /supplemental\.get\(baseName\)/);
  assert.match(projection, /FROM tld_check_cache/);
  assert.match(projection, /tld_check_cache INDEXED BY sqlite_autoindex_tld_check_cache_1/);
  assert.match(projection, /universe_id = \?/);
  assert.match(projection, /coverage_status = 'complete'/);
  assert.doesNotMatch(projection, /SELECT \* FROM tld_check_cache WHERE base_name IN/);
});

test('short-lived provider maps are released after page and research enrichment', () => {
  const overlayStart = server.indexOf('function overlayGoDaddyInventoryRows');
  const overlayEnd = server.indexOf('\n// ── Live auction bids', overlayStart);
  const researchStart = server.indexOf('function enrichResearchSaleInfo');
  const researchEnd = server.indexOf('\nfunction enrichResearch', researchStart + 1);
  assert.match(server.slice(overlayStart, overlayEnd), /finally[\s\S]*releaseLargeProviderSnapshotCaches/);
  assert.match(server.slice(researchStart, researchEnd), /finally[\s\S]*releaseLargeProviderSnapshotCaches/);
});

test('snapshot-complete scanner checks the full provider projection generically', () => {
  const start = server.slice(server.indexOf('function startMarketSiblingScan'), server.indexOf('\nfunction requireCompleteMarketSiblingCoverage'));
  assert.match(start, /startPhasedHeavyChild/);
  assert.match(start, /'--expose-gc'/);
  assert.match(start, /stdio: \['ignore', 'pipe', 'pipe', 'ipc'\]/);
  assert.match(phasedHeavyChild, /status: 'waiting'/);
  assert.match(phasedHeavyChild, /child\.once\('exit'/);
  assert.match(phasedHeavyChild, /child\.once\('error'/);
  assert.match(marketSiblingWorker, /for \(const tuple of index\.compactRows\)/);
  assert.match(marketSiblingWorker, /index = null/);
  assert.match(marketSiblingWorker, /global\.gc\(\)/);
  assert.match(marketSiblingWorker, /memory-phase-complete/);
  assert.doesNotMatch(marketSiblingWorker, /LIMIT\s+\d+/i);
  assert.match(marketSiblingWorker, /MARKET_SIBLING_SOURCE_TLDS/);
  assert.match(marketSiblingWorker, /MARKET_SIBLING_TARGET_TLDS/);
  assert.match(marketSiblingWorker, /currentMeta\?\.snapshotSha256 !== snapshotSha256/);
  assert.match(marketSiblingWorker, /counters\.checked !== pairCount \|\| counters\.unknown !== 0/);
  assert.match(marketSiblingWorker, /checkRegistrarBatch/);
  assert.match(marketSiblingWorker, /checkDnsRegistration/);
  assert.match(marketSiblingWorker, /MARKET_SIBLING_FALLBACK_CONCURRENCY.*\|\| 300/);
  assert.match(marketSiblingWorker, /MARKET_SIBLING_RETRY_CONCURRENCY.*\|\| 60/);
  assert.match(marketSiblingWorker, /MARKET_SIBLING_EVIDENCE_TTL_MS.*6 \* 60 \* 60_000/);
  assert.match(marketSiblingWorker, /loadFreshStatuses/);
  assert.match(marketSiblingWorker, /status IN \('taken', 'not_taken'\)/);
  assert.match(marketSiblingWorker, /for \(let round = 1; round <= 3 && unresolved\.length; round\+\+\)/);
  assert.match(marketSiblingWorker, /counters\.unknown = unresolved\.length/);
  assert.match(marketSiblingWorker, /checkRegistrationAvailability\(item\.domain\)/);
  assert.match(marketSiblingWorker, /result\.availability_source \|\| 'rdap\+whois'/);
  assert.match(marketSiblingWorker, /scan-already-running/);
  assert.match(marketSiblingWorker, /processIsAlive/);
  assert.ok(!marketSiblingWorker.includes("targetTlds: '.ai'"), 'worker contract must also support unrelated targets such as .shop');
});

test('partial positive sibling evidence preserves provider currentness while rendering safe rows', () => {
  const routeStart = server.indexOf('async function serveGoDaddyViaWorker');
  const routeEnd = server.indexOf('\nfunction buildGoDaddyCacheDomainsResponse', routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /status: takenInEvidence\?\.coverageComplete === true[\s\S]*partial-known-positives/);
  assert.match(route, /inventoryHealth: largeProviderSnapshotHealth\(stream\)/);
  assert.match(route, /providerInventory: meta/);
});

test('startup hot-listing selection never scans SQLite on the web thread', () => {
  const pollStart = server.indexOf('async function pollHotListings');
  const pollEnd = server.indexOf('\nif (liveListings.ENABLED)', pollStart);
  assert.ok(pollStart >= 0 && pollEnd > pollStart, 'hot-listing poll must exist');
  const poll = server.slice(pollStart, pollEnd);
  assert.match(poll, /await dbReadQuery/);
  assert.doesNotMatch(poll, /db\.prepare/);
});

test('on-view live bid enrichment cannot freeze the desktop SQLite thread', () => {
  const start = server.indexOf('async function refreshLiveForDomains');
  const end = server.indexOf('\nfunction normalizeSaleInfo', start);
  assert.ok(start >= 0 && end > start, 'on-view live lookup must exist');
  const lookup = server.slice(start, end);
  assert.match(lookup, /await dbReadQuery\(/);
  assert.match(lookup, /15_000/);
  assert.match(lookup, /if \(!liveListings\.ENABLED\) return/);
  assert.doesNotMatch(lookup, /db\.prepare/);
});

test('refresh lock filesystem failures cannot crash the interactive server', () => {
  const workerStart = server.indexOf('function startGoDaddyRefreshWorker');
  const workerEnd = server.indexOf('\nfunction ', workerStart + 1);
  const worker = server.slice(workerStart, workerEnd);

  assert.match(worker, /try \{\s*fs\.mkdirSync\(DATA_BASE_PATH/);
  assert.match(worker, /Could not prepare the refresh lock directory/);
  assert.match(worker, /try \{\s*fs\.writeFileSync\(GODADDY_REFRESH_LOCK_PATH/);
  assert.match(worker, /Could not publish the refresh lock/);
  assert.match(worker, /child\.kill\('SIGTERM'\)/);
  assert.match(worker, /return \{ ok: false, started: false, stale, error: err\.message, meta \}/);
});

test('the isolated GoDaddy publisher has enough heap to atomically publish the full board', () => {
  const workerStart = server.indexOf('function startGoDaddyRefreshWorker');
  const workerEnd = server.indexOf('\nfunction ', workerStart + 1);
  const worker = server.slice(workerStart, workerEnd);

  assert.match(server, /DOMAINSCOUT_GODADDY_REFRESH_MAX_OLD_SPACE_MB/);
  assert.match(worker, /NODE_OPTIONS: `\$\{process\.env\.NODE_OPTIONS \|\| ''\} --max-old-space-size=\$\{GODADDY_REFRESH_MAX_OLD_SPACE_MB\}`\.trim\(\)/);
});

test('automatic GoDaddy background refresh defaults ON and opts out only via =0 (incident 2026-09-24)', () => {
  assert.match(server, /const BACKGROUND_BULK_REFRESH_ENABLED = process\.env\.DOMAINSCOUT_BACKGROUND_BULK_REFRESH_ENABLED !== '0';/);
  assert.doesNotMatch(server, /BACKGROUND_BULK_REFRESH_ENABLED = process\.env\.DOMAINSCOUT_BACKGROUND_BULK_REFRESH_ENABLED === '1'/);

  const startupStart = server.indexOf('scheduleStartupRefresh({');
  const startupEnd = server.indexOf('\nsetInterval(() => {', startupStart);
  const startup = server.slice(startupStart, startupEnd);
  assert.match(startup, /if \(!BACKGROUND_BULK_REFRESH_ENABLED\) \{/);
  assert.match(startup, /lastGoDaddyBackgroundScheduleAt = new Date\(\)\.toISOString\(\);/);
  assert.match(startup, /startGoDaddyRefreshWorker\('startup-current-inventory'/);

  const intervalStart = server.indexOf('\nsetInterval(() => {', startupStart);
  const intervalEnd = server.indexOf('}, 5 * 60_000);', intervalStart) + '}, 5 * 60_000);'.length;
  const interval = server.slice(intervalStart, intervalEnd);
  assert.match(interval, /if \(BACKGROUND_BULK_REFRESH_ENABLED\) \{/);
  assert.match(interval, /lastGoDaddyBackgroundScheduleAt = new Date\(\)\.toISOString\(\);/);
  assert.match(interval, /startGoDaddyRefreshWorker\('background-current-inventory'/);
  assert.match(interval, /goDaddyFreshnessWatchdog\(\);/);
  assert.doesNotMatch(interval, /if \(!BACKGROUND_BULK_REFRESH_ENABLED\) return;/);
});

test('freshness watchdog logs one [GoDaddy:STALE] line per stale required stream when refresh is disabled or the last attempt failed', () => {
  const watchdogStart = server.indexOf('function goDaddyFreshnessWatchdog()');
  const watchdogEnd = server.indexOf('\nscheduleStartupRefresh({', watchdogStart);
  assert.ok(watchdogStart >= 0 && watchdogEnd > watchdogStart, 'freshness watchdog must exist');
  const watchdog = server.slice(watchdogStart, watchdogEnd);
  assert.match(watchdog, /if \(readActiveGoDaddyRefreshLock\(\)\) return;/);
  assert.match(watchdog, /const requiredStreams = \['godaddy-auction', 'godaddy-closeout'\];/);
  assert.match(watchdog, /if \(ageMs <= GODADDY_SERVE_MAX_AGE_MS\) continue;/);
  assert.match(watchdog, /const lastFailed = lastAttempt\?\.status === 'failed';/);
  assert.match(watchdog, /if \(!BACKGROUND_BULK_REFRESH_ENABLED \|\| lastFailed\) \{/);
  assert.match(watchdog, /\[GoDaddy:STALE\] stream=\$\{stream\} ageMs=\$\{ageMs\} maxAgeMs=\$\{GODADDY_SERVE_MAX_AGE_MS\}/);
  assert.match(watchdog, /automaticRefreshEnabled=\$\{BACKGROUND_BULK_REFRESH_ENABLED\}/);
  assert.match(watchdog, /lastAttempt=/);
  assert.match(watchdog, /lastFailure=/);
  assert.match(server, /goDaddyFreshnessWatchdog\(\);\s*\n\}, 5 \* 60_000\);/);
});

test('inventoryHealth surfaces automaticRefresh so the UI and agents can see whether GoDaddy freshness is being kept current', () => {
  const inventoryMetaStart = server.indexOf('function goDaddyInventoryMeta()');
  const inventoryMetaEnd = server.indexOf('\nconst GODADDY_REFRESH_MAX_AGE_MS', inventoryMetaStart);
  assert.ok(inventoryMetaStart >= 0 && inventoryMetaEnd > inventoryMetaStart, 'goDaddyInventoryMeta must exist');
  const inventoryMeta = server.slice(inventoryMetaStart, inventoryMetaEnd);
  assert.match(inventoryMeta, /automaticRefresh: \{\s*enabled: BACKGROUND_BULK_REFRESH_ENABLED,\s*lastScheduledAt: lastGoDaddyBackgroundScheduleAt,\s*\},/);

  const streamHealthStart = server.indexOf('function goDaddyStreamHealth(stream)');
  const streamHealthEnd = server.indexOf('\nfunction prewarmGoDaddyQueryWorker', streamHealthStart);
  assert.ok(streamHealthStart >= 0 && streamHealthEnd > streamHealthStart, 'goDaddyStreamHealth must exist');
  const streamHealth = server.slice(streamHealthStart, streamHealthEnd);
  assert.match(streamHealth, /automaticRefresh: \{\s*enabled: BACKGROUND_BULK_REFRESH_ENABLED,\s*lastScheduledAt: lastGoDaddyBackgroundScheduleAt,\s*\},/);
});
