'use strict';

const { assessSaleEntry, matchesSaleView, evidenceRank, isAlphaEntry, VERSION } = require('./sale-watch-evidence');
const { signalWeight, SIGNAL_POLICY_NOTE } = require('./domain-signal-policy');
const { SELLER_PARKING_NAMESERVERS } = require('./zone-ns-universe');

const fs = require('fs');
const path = require('path');

const DEFAULT_LEDGER_PATH = path.join(__dirname, '../config/sale-watch-ledger.json');
const DEFAULT_DISCOVERY_PATH = path.join(
  process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '../data'),
  'sale-watch-discovery.json'
);

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => String(item || '').trim()).filter(Boolean);
}

function normalizeEntry(entry) {
  const domain = String(entry?.domain || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(domain)) return null;
  const tier = ['verified', 'probable', 'suspected', 'transfer', 'excluded'].includes(entry.tier) ? entry.tier : 'suspected';
  return {
    domain,
    tier,
    classification: entry.classification || null,
    assessment: entry.assessment || null,
    reconstruction: entry.reconstruction || null,
    buyer: String(entry.buyer || 'Buyer not yet identified').trim(),
    reportDate: String(entry.reportDate || '').trim() || null,
    reportedPriceUsd: entry.reportedPriceUsd != null && entry.reportedPriceUsd !== '' && Number.isFinite(Number(entry.reportedPriceUsd))
      ? Number(entry.reportedPriceUsd)
      : null,
    venue: String(entry.venue || '').trim() || null,
    precision: String(entry.precision || (tier === 'verified' ? 'day-level' : 'bounded')).trim(),
    sellerNameservers: normalizeStringList(entry.sellerNameservers),
    buyerNameservers: normalizeStringList(entry.buyerNameservers),
    buyerTitle: String(entry.buyerTitle || '').trim() || null,
    buyerUrl: String(entry.buyerUrl || '').trim() || `https://${domain}/`,
    sourceUrl: String(entry.sourceUrl || '').trim() || null,
    rationale: String(entry.rationale || '').trim(),
    firstObservedAt: String(entry.firstObservedAt || '').trim() || null,
    lastObservedAt: String(entry.lastObservedAt || '').trim() || null,
    observationCount: Number.isFinite(Number(entry.observationCount)) ? Number(entry.observationCount) : null,
    observationStatus: String(entry.observationStatus || '').trim() || null,
    discovery: entry.discovery && typeof entry.discovery === 'object' ? entry.discovery : null,
    // A leads row merged from the candidate tape for the same q/window.
    ...(entry.tapeMatch && typeof entry.tapeMatch === 'object' ? { tapeMatch: entry.tapeMatch } : {}),
  };
}

function resolveLedgerPath() {
  const configured = String(process.env.DOMAINSCOUT_SALE_WATCH_LEDGER_PATH || '').trim();
  return configured ? path.resolve(configured) : DEFAULT_LEDGER_PATH;
}

function resolveDiscoveryPath() {
  const configured = String(process.env.DOMAINSCOUT_SALE_WATCH_DISCOVERY_PATH || '').trim();
  return configured ? path.resolve(configured) : DEFAULT_DISCOVERY_PATH;
}

// Reads the discovery corpus through the one bounded incremental reader
// (server/sale-watch-discovery-io.js), so file size never hits V8's string
// limit. A malformed/truncated source is never treated as "no evidence":
// strict callers (the projection rebuild) throw before replacing anything;
// lenient callers (interactive reads) log and serve without it.
function readOptionalDiscovery(filePath, { strict = false, maxValueBytes } = {}) {
  const { readDiscovery, DiscoveryReadError } = require('./sale-watch-discovery-io');
  try {
    const value = readDiscovery(filePath, { maxValueBytes });
    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!strict && error instanceof DiscoveryReadError) {
      console.warn(`[Sale Watch] discovery source unreadable (${error.code}): ${error.message}`);
      return null;
    }
    throw error;
  }
}

function recencyKey(entry) {
  const raw = entry.reportDate || '';
  return String(raw).slice(0, 10);
}

// Stage 2b: readSaleWatchLedger gains an optional third source — a
// reconstructionEntries array (already shaped like normalizeEntry's output by
// server/sale-watch-reconstruction.js's readReconstructionEntries). These are
// merged into byDomain AFTER the seed ledger and discovery entries, and never
// overwrite an existing domain row (seed/discovery evidence always wins a
// conflict). Counts and the recency-first sort apply unchanged. Backward
// compatible: callers that omit the third argument default to [].
function readSaleWatchLedger(
  filePath = resolveLedgerPath(),
  discoveryPath = resolveDiscoveryPath(),
  reconstructionEntries = [],
  { strictDiscovery = false, maxValueBytes } = {}
) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const discovery = readOptionalDiscovery(discoveryPath, { strict: strictDiscovery, maxValueBytes });
  const byDomain = new Map();
  for (const entry of Array.isArray(raw.entries) ? raw.entries : []) {
    const normalized = normalizeEntry(entry);
    if (normalized) byDomain.set(normalized.domain, normalized);
  }
  for (const entry of Array.isArray(discovery?.entries) ? discovery.entries : []) {
    const normalized = normalizeEntry(entry);
    if (normalized && (!byDomain.has(normalized.domain) || byDomain.get(normalized.domain).discovery)) byDomain.set(normalized.domain, normalized);
  }
  for (const entry of [...(discovery?.ruledOut || []), ...(discovery?.retiredEntries || []).filter(row => !(discovery?.entries || []).some(current => current.domain === row.domain)).map(row => ({ ...row, tier: 'excluded', discovery: row.latestEvidence || row.discovery }))]) {
    const normalized = normalizeEntry(entry);
    if (!normalized) continue;
    const prior = byDomain.get(normalized.domain);
    if (!prior || prior.discovery) byDomain.set(normalized.domain, normalized);
  }
  // Rows read from the stored assessment (entry.storedAssessment) already carry
  // the adjudicator's tier/classification/rationale; they are never re-assessed
  // per request, and an older-VERSION row keeps serving until the worker replaces it.
  const storedRows = new Set();
  for (const entry of Array.isArray(reconstructionEntries) ? reconstructionEntries : []) {
    const normalized = normalizeEntry(entry);
    if (normalized && entry.storedAssessment) storedRows.add(normalized);
    if (normalized && (!byDomain.has(normalized.domain) || (byDomain.get(normalized.domain).discovery && String(normalized.lastObservedAt||'') >= String(byDomain.get(normalized.domain).lastObservedAt||'')))) byDomain.set(normalized.domain, normalized);
    else if(normalized?.reconstruction && byDomain.get(normalized.domain)?.discovery){const current=byDomain.get(normalized.domain);byDomain.set(normalized.domain,{...current,reconstruction:normalized.reconstruction});}
  }
  // Re-adjudicate all stored sources and expose exclusions instead of laundering old labels.
  for (const [domain, entry] of byDomain) {
    const assessed = storedRows.has(entry) ? entry : assessSaleEntry(entry);
    // Old discovery files are audit evidence too; they must not re-admit signals
    // that the queue's owner policy excludes. Keep them in the excluded view.
    byDomain.set(domain, signalWeight(domain.split('.').at(-1)) === 0
      ? { ...assessed, tier: 'excluded', classification: 'policy-excluded', rationale: `${SIGNAL_POLICY_NOTE} ${assessed.rationale || ''}`.trim() }
      : assessed);
  }
  const allEntries = [...byDomain.values()]
    .sort((a, b) => {
      const aKey = recencyKey(a);
      const bKey = recencyKey(b);
      if (aKey !== bKey) {
        if (!aKey) return 1;
        if (!bKey) return -1;
        return bKey.localeCompare(aKey);
      }
      return a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0;
    });
  const excludedEntries = allEntries.filter(row => row.tier === 'excluded');
  const entries = allEntries.filter(row => row.tier !== 'excluded');
  const evidenceGeneratedAt = allEntries.flatMap(row => [row.lastObservedAt, row.assessment?.assessedAt])
    .filter(value => Number.isFinite(Date.parse(value))).sort().at(-1) || null;
  const verified = entries.filter(row => row.tier === 'verified').length;
  const probable = entries.filter(row => row.tier === 'probable').length;
  const suspected = entries.filter(row => row.tier === 'suspected').length;
  return {
    schema: 'domainscout.sale-watch-ledger/v1',
    classifierVersion: VERSION,
    excludedEntries,
    excludedCount: excludedEntries.length,
    transferCount: entries.filter(row => row.tier === 'transfer').length,
    generatedAt: [raw.generatedAt, discovery?.generatedAt, evidenceGeneratedAt].filter(Boolean).sort().at(-1) || null,
    window: raw.window || null,
    coverage: {
      ...(raw.coverage || {}),
      nameserverDiscovery: discovery?.coverage || null,
      nameserverDeparturesInspected: Number(discovery?.coverage?.uniqueDeparturesInspected || 0),
      nameserverAssociationsExposed: Number(discovery?.coverage?.reverseAssociationsExposed || 0),
      discoveryMode: discovery?.mode || 'awaiting-first-scan',
    },
    counts: {
      verified,
      probable,
      suspected,
      admitted: entries.length,
      auctionPricesShown: 0,
    },
    entries,
  };
}

// Merge retained evidence and reconstruction into a single chronological page.
// Cursor keys use the displayed departure date, never the latest probe date.
function pageSaleLedger(ledger, reconstructionEntries, { view = 'all', q = '', after = null, pageSize = 500, scanLimit = 1000, storeOrder = null, storeMore = null } = {}) {
  // q matches only buyer-meaningful text (domain, label words, observed site
  // text, theme families) -- never JSON keys, classifier reasons,
  // counterEvidence, nameservers or registrars.
  const { buildSearchDocument, matchDocument } = require('./sale-watch-search');
  const needle = String(q || '').trim().toLowerCase();
  const matchFor = entry => matchDocument(buildSearchDocument(entry.domain, entry), needle, entry.domain);
  const key = entry => ({ date: recencyKey(entry), rank: evidenceRank(entry), domain: entry.domain });
  const compare = (a, b) => b.date.localeCompare(a.date)
    || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0);
  // storeOrder ([[domain, date, rank], ...], the stored read's own positions in
  // read order) makes paging exact. The store reads by (date, evidence rank,
  // length, name) with its stored date and rank; a page shows rows by date and
  // name, and an entry's displayed rank is not always its stored one. Without
  // the store's positions (2026-12-02) a cursor built from the displayed key
  // resumed at the wrong place and a scanned row sorting after the boundary by
  // name was dropped for good; both lost rows at every page boundary.
  const scan = new Map();
  if (Array.isArray(storeOrder)) storeOrder.forEach((row, index) => { if (Array.isArray(row) && !scan.has(row[0])) scan.set(row[0], { index, date: String(row[1] || ''), rank: Number(row[2]) || 0, domain: row[0] }); });
  const exact = scan.size > 0;
  const lastScan = exact ? [...scan.values()].at(-1) : null;
  const more = exact ? (storeMore === null ? reconstructionEntries.length === scanLimit : !!storeMore) : reconstructionEntries.length === scanLimit;
  const boundary = more && reconstructionEntries.length
    ? (exact ? { date: lastScan.date, rank: lastScan.rank, domain: lastScan.domain } : key(reconstructionEntries.at(-1))) : null;
  const rows = [...ledger.entries, ...ledger.excludedEntries].filter(entry => {
    const position = key(entry);
    // Tape-merged leads rows (same q and window as /api/sale-watch/candidates)
    // stay in leads even before their classification marks them as a lead.
    const tapeLead = view === 'leads' && needle && entry.tapeMatch;
    if (!matchesSaleView(entry, view) && !tapeLead) return false;
    if (needle) {
      const match = matchFor(entry) || (tapeLead && entry.tapeMatch.matchedOn
        ? { matchedOn: entry.tapeMatch.matchedOn, matchedTerm: entry.tapeMatch.matchedTerm || needle } : null);
      if (!match) return false;
      entry.matchedOn = match.matchedOn;
      entry.matchedTerm = match.matchedTerm;
    }
    // A row the store read is already after the cursor and at or before the
    // boundary by the store's order; only rows from elsewhere are placed by
    // date and name.
    if (scan.has(entry.domain)) return true;
    return true
      && (!after || compare(position, after) > 0)
      && (!boundary || compare(position, boundary) <= 0);
  }).sort((a,b) => compare(key(a),key(b)));
  let page = rows.slice(0,pageSize);
  let last = rows.length > pageSize ? key(page.at(-1)) : boundary;
  if (exact && rows.length > pageSize && rows.every(entry => scan.has(entry.domain))) {
    // More rows than a page: the page is the first pageSize in the store's
    // order (shown by date and name), and the cursor is the store's position
    // of the last of them, so the next read starts at the first row not shown.
    const byScan = [...rows].sort((a, b) => scan.get(a.domain).index - scan.get(b.domain).index).slice(0, pageSize);
    const end = scan.get(byScan.at(-1).domain);
    page = byScan.sort((a, b) => compare(key(a), key(b)));
    last = { date: end.date, rank: end.rank, domain: end.domain };
  }
  const hasMore = rows.length > pageSize || !!boundary;
  ledger.entries = page.filter(entry => entry.tier !== 'excluded');
  ledger.excludedEntries = page.filter(entry => entry.tier === 'excluded');
  ledger.view = view;
  ledger.counts = { verified: page.filter(e=>e.tier==='verified').length, probable: page.filter(e=>e.tier==='probable').length, suspected: page.filter(e=>e.tier==='suspected').length, admitted: ledger.entries.length, auctionPricesShown: 0 };
  ledger.transferCount = page.filter(e=>e.tier==='transfer').length;
  ledger.excludedCount = ledger.excludedEntries.length;
  ledger.pagination = { pageSize, nextCursor: hasMore && last ? Buffer.from(JSON.stringify(last)).toString('base64url') : null };
  return ledger;
}

// Compact agent-page surface: /api/sale-watch?days=N&compact=1 bounds the daily
// "Alpha sales" reads that an agent JSON-fetch tool with a response-size limit
// otherwise rejects as "payload too large". `days` drops entries/excludedEntries
// whose displayed departure day (recencyKey) is older than today - days, applied
// AFTER paging on the already-merged ledger so cursoring stays unaffected.
// `compact` re-maps each row to only the fields an agent page needs.
function applyDaysWindow(ledger, days) {
  const cutoffKey = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const keep = entry => recencyKey(entry) >= cutoffKey;
  ledger.entries = ledger.entries.filter(keep);
  ledger.excludedEntries = ledger.excludedEntries.filter(keep);
  ledger.counts = {
    verified: ledger.entries.filter(row => row.tier === 'verified').length,
    probable: ledger.entries.filter(row => row.tier === 'probable').length,
    suspected: ledger.entries.filter(row => row.tier === 'suspected').length,
    admitted: ledger.entries.length,
    auctionPricesShown: 0,
  };
  ledger.transferCount = ledger.entries.filter(row => row.tier === 'transfer').length;
  ledger.excludedCount = ledger.excludedEntries.length;
  ledger.days = days;
  return ledger;
}

// Cheap derivation only: match the seller nameservers already on the entry
// against the known seller/parking nameserver table. No network lookups.
function marketplaceFromNameservers(nameservers) {
  for (const raw of nameservers || []) {
    const host = String(raw || '').toLowerCase().replace(/\.$/, '');
    if (!host) continue;
    const match = SELLER_PARKING_NAMESERVERS.find(row => host === row.nameserver || host.endsWith(`.${row.nameserver}`));
    if (match) return match.provider;
  }
  return null;
}

function compactEntry(entry) {
  const discovery = entry.discovery || {};
  const rdap = discovery.rdap || {};
  const assessment = entry.assessment || {};
  return {
    domain: entry.domain,
    classification: entry.classification,
    tier: entry.tier,
    reportDate: entry.reportDate,
    buyerTitle: entry.buyerTitle,
    buyerUrl: entry.buyerUrl,
    venue: entry.venue,
    sellerNameservers: entry.sellerNameservers,
    buyerNameservers: entry.buyerNameservers,
    basis: assessment.basis ?? null,
    departureDaySource: assessment.departureDaySource ?? null,
    registrar: rdap.registrar ?? null,
    transferAt: rdap.transferAt ?? null,
    signals: assessment.signals ?? [],
    counterEvidence: assessment.counterEvidence ?? [],
    rationale: entry.rationale,
    marketplace: marketplaceFromNameservers(entry.sellerNameservers),
  };
}

// Stage 2b: registerSaleWatchRoutes accepts an optional
// options.reconstructionLoader() that returns the reconstruction entries
// array (typically readReconstructionEntries on the recon db handle). A
// missing loader defaults to [].
// A failing read returns an explicit 503 instead of a misleading empty ledger.
// Shared, bounded deferred read for the Sale Watch reconstruction lane. On a cold boot
// the reconstruction page can take longer than an HTTP caller should wait, and a lane
// timeout must never surface as a failed page. Identical concurrent requests share one
// in-flight read; a caller waits at most waitMs, then gets { status: 'pending' } (the
// route answers 202) while the read finishes in the background for the next poll.
// Completed values are reused for ttlMs. A failed read is reported once to the caller
// that observes it and then cleared so the next poll retries.
// How long one reconstruction page read may spend before it answers the rows
// it has (see readStoredLedgerEntries); the read lane's own deadline is far
// above it, for the one case the budget does not cover: the first match pass
// of a broad search on a cold file. The match list of a search is then kept
// for the pages that follow.
const PAGE_READ_BUDGET_MS = 10000;
const PAGE_SEARCH_CACHE_MS = 5 * 60 * 1000;
function createDeferredRead({ waitMs = 8000, ttlMs = 30000, maxEntries = 16, now = Date.now } = {}) {
  const entries = new Map();
  function settledWithin(promise, ms) {
    return new Promise(resolve => {
      const t = setTimeout(() => resolve(false), Math.max(0, ms));
      // Ref'd on purpose: a caller is awaiting this bounded wait, and it is
      // cleared the moment the read settles.
      promise.then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(true); });
    });
  }
  // opts.waitMs overrides the bound for one caller; Infinity waits for the
  // shared read to settle (it is still bounded by the loader's own timeout).
  async function read(key, start, opts = {}) {
    const limit = Number.isFinite(opts.waitMs) || opts.waitMs === Infinity ? opts.waitMs : waitMs;
    let e = entries.get(key);
    if (e && e.status === 'done' && now() - e.at > ttlMs) { entries.delete(key); e = null; }
    if (!e) {
      const entry = { status: 'running', startedAt: new Date(now()).toISOString(), value: undefined, error: null, at: 0 };
      entry.promise = Promise.resolve().then(start).then(
        value => { entry.status = 'done'; entry.value = value; entry.at = now(); return value; },
        error => { entry.status = 'error'; entry.error = error; entry.at = now(); throw error; });
      entry.promise.catch(() => {});
      entries.set(key, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      e = entry;
    }
    if (e.status === 'running') {
      if (limit === Infinity) await e.promise.then(() => {}, () => {});
      else await settledWithin(e.promise, limit);
    }
    if (e.status === 'done') return { status: 'ready', value: e.value };
    if (e.status === 'error') {
      if (entries.get(key) === e) entries.delete(key);
      throw e.error;
    }
    return { status: 'pending', startedAt: e.startedAt };
  }
  return { read, _entries: entries };
}

function registerSaleWatchRoutes(app, options = {}) {
  require('./sale-watch-insights').registerSaleWatchInsightRoutes(app, options);
  const reconstructionPages = createDeferredRead({ waitMs: Number.isFinite(options.reconstructionWaitMs) ? options.reconstructionWaitMs : 8000, ttlMs: 30000 });
  const reconstructionCoverageRead = createDeferredRead({ waitMs: Number.isFinite(options.coverageWaitMs) ? options.coverageWaitMs : 2000, ttlMs: 60000 });
  let lastCoverage = null;
  // Which ledger read path answered last ('read-time' before the first complete
  // stored pass, then 'stored'). While read-time serves, non-q pages keep the
  // f3c6494 bounded wait + 202 poll; stored pages and q searches are awaited.
  let lastLedgerSource = null;
  // One freshness evaluation shared by GET /api/sale-watch/freshness (the
  // watchdog) and the ledger's status line (the page), so they cannot
  // disagree. Parts come from the off-main read worker; the verdict merges the
  // main thread's in-memory supervisor state. statusLine is computed here,
  // never re-derived in the browser.
  let lastFreshness = null;
  async function computeFreshness() {
    const freshness = require('./sale-watch-freshness');
    if (typeof options.freshnessLoader !== 'function') throw new Error('Sale Watch freshness is not configured on this deployment');
    const parts = await options.freshnessLoader();
    if (!parts || typeof parts !== 'object') throw new Error('Sale Watch freshness store returned nothing');
    const supervisor = typeof options.waveSupervisorState === 'function' ? options.waveSupervisorState() : null;
    const extraChecks = options.dailySnapshot && typeof options.dailySnapshot.freshnessCheck === 'function' ? [options.dailySnapshot.freshnessCheck()] : [];
    const result = freshness.evaluateFreshness(parts, { supervisor, extraChecks });
    result.statusLine = freshness.freshnessStatusLine(result);
    lastFreshness = result;
    return result;
  }
  function unavailableFreshness(error) {
    const freshness = require('./sale-watch-freshness');
    // A read-worker timeout, retirement or busy lane says nothing about the
    // data: it is a pending read, never a stale verdict. Serve the last real
    // verdict (marked refreshing) or, before one exists, a degraded reply
    // whose only part is pending.
    if (isPendingReadError(error)) return pendingFreshness(error);
    const result = { schema: freshness.SCHEMA, verdict: 'stale', checkedAt: new Date().toISOString(), reasons: [`freshness: ${error.message}`], error: 'Sale Watch freshness unavailable', detail: error.message };
    // A boot-time schema migration still running off-main is reported as
    // pending (the watchdog neither requests a wave nor restarts for it).
    if (error && error.code === 'SALE_WATCH_MIGRATION_PENDING') {
      result.error = 'Sale Watch schema migration pending';
      result.migrationPending = { status: error.migration && error.migration.status, startedAt: error.migration && error.migration.startedAt, attempts: error.migration && error.migration.attempts, error: error.migration && error.migration.error };
    }
    // Unreadable freshness is unknown, not proof the list is behind: the page
    // omits the time and shows no warning rather than a wrong one.
    result.reader = { lastUpdateAt: null, behind: false, unknown: true };
    result.statusLine = freshness.freshnessStatusLine(result);
    return result;
  }
  function isPendingReadError(error) {
    if (!error) return false;
    if (error.code === 'DB_READ_LANE_BUSY') return true;
    return /db-read-worker-(timeout|retired)|Analysis is busy/i.test(String(error.message || error));
  }
  function pendingFreshness(error) {
    const freshness = require('./sale-watch-freshness');
    const readPending = { error: String(error.message || error), at: new Date().toISOString() };
    if (lastFreshness) return { ...lastFreshness, refreshing: true, readPending, verdictFromReads: true };
    const detail = `freshness read pending (${readPending.error}); no verdict read yet`;
    const result = {
      schema: freshness.SCHEMA, verdict: 'degraded', checkedAt: readPending.at,
      reasons: [`freshness-read: ${detail}`], pending: ['freshness-read'],
      checks: [{ name: 'freshness-read', status: 'pending', detail }], waveRunning: null, readPending,
    };
    result.statusLine = freshness.freshnessStatusLine(result);
    return result;
  }
  // Bounded for the interactive ledger: a slow read serves the previous
  // verdict (marked refreshing) instead of holding the page.
  async function ledgerFreshness(waitMs = 3000) {
    if (typeof options.freshnessLoader !== 'function') return null;
    const pending = computeFreshness().catch(error => unavailableFreshness(error));
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); if (timer.unref) timer.unref(); });
    const value = await Promise.race([pending, timeout]);
    clearTimeout(timer);
    if (value) return value;
    return lastFreshness ? { ...lastFreshness, refreshing: true } : null;
  }
  app.get('/api/sale-watch', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const offset = Math.max(0, Math.floor(Number(_req.query?.offset) || 0));
      let after = null;
      const cursor = String(_req.query?.cursor || '').slice(0,1024);
      if (cursor) {
        after = JSON.parse(Buffer.from(cursor,'base64url').toString());
        if (!after || typeof after.date !== 'string' || !/^(?:[0-9]{4}-[0-9]{2}-[0-9]{2})?$/.test(after.date) || typeof after.domain !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(after.domain) || (after.rank !== undefined && !Number.isFinite(after.rank))) throw new Error('Invalid page cursor');
        // Missing rank means an old (pre-rank) cursor; treat it as the strongest bucket (0) is wrong,
        // so default to the weakest-known rank boundary (0) only when truly absent -- matches spec.
        after = { date: after.date, rank: Number.isFinite(after.rank) ? after.rank : 0, domain: after.domain };
      }
      const view = ['all','leads','focus','alpha','transfer','probable','suspected','excluded'].includes(_req.query?.view) ? _req.query.view : 'all';
      // The browser builds an expandable evidence panel for every returned row.
      // Keep that interactive work bounded and let the existing cursor carry the
      // operator through the complete ledger. Machine/compact consumers retain
      // the larger historical page contract.
      const surface = _req.query?.surface === 'interactive' ? 'interactive' : '';
      const interactive = surface === 'interactive';
      const pageSize = interactive ? 100 : (view === 'alpha' ? 5000 : 500);
      const reconstructionScanLimit = interactive ? pageSize + 1 : (view === 'alpha' ? 5000 : 1000);
      let days = null;
      if (_req.query?.days !== undefined) {
        const parsedDays = Math.floor(Number(_req.query.days));
        if (Number.isFinite(parsedDays) && parsedDays >= 1 && parsedDays <= 60) days = parsedDays;
      }
      const compact = _req.query?.compact === '1' || _req.query?.compact === 1;
      const cloud = await require('./sale-watch-cloud').readCloudLedger({query:String(_req.query?.q||'').slice(0,100),offset,view,cursor,days,compact,surface});
      if(cloud?.ledger)return res.json({...cloud.ledger,delivery:{source:'cloud-reconstruction',fetchedAt:cloud.fetchedAt}});
      // Coverage is supplementary. Start it lazily only after the page read has
      // been dispatched/completed: both operations use the same read-worker
      // lane, so enqueuing a full-history census first would strand the indexed
      // page behind it even if this handler did not await the census.
      let coverageOutcome = null;
      const startCoverage = () => {
        if (!coverageOutcome) coverageOutcome = typeof options.reconstructionCoverage === 'function'
          ? reconstructionCoverageRead.read('coverage', () => options.reconstructionCoverage()).then(
            o => { if (o.status === 'ready') { lastCoverage = o.value; return o.value; } return lastCoverage ? { ...lastCoverage, refreshing: true } : { pending: true, startedAt: o.startedAt }; },
            error => (lastCoverage ? { ...lastCoverage, refreshing: true, lastError: error.message } : { unavailable: true, detail: error.message }))
          : Promise.resolve(null);
        return coverageOutcome;
      };
      // The indexed page is useful before the full-history coverage census.
      // Keep that supplementary read running, but never hold an interactive
      // browser response behind it. Its result populates lastCoverage for the
      // next response.
      const coverageForResponse = () => {
        const pendingCoverage = startCoverage();
        return interactive
          ? Promise.resolve(lastCoverage ? { ...lastCoverage, refreshing: true } : { pending: true })
          : pendingCoverage;
      };
      let reconstructionEntries = [];
      let pageLedgerStore = null;
      let pageEvidenceCoverage = null;
      let pageEvidenceGeneratedAt = null;
      let pageWiderMatches = null;
      let pagePartial = false;
      let pageStoreOrder = null;
      let pageStoreMore = null;
      if (typeof options.reconstructionLoader === 'function') {
        const loaderQuery = {q:String(_req.query?.q||'').slice(0,100),offset:after ? 0 : offset,limit:reconstructionScanLimit,view,after,...(days ? { days } : {}),budgetMs:PAGE_READ_BUDGET_MS,searchCacheMs:PAGE_SEARCH_CACHE_MS};
        const pageKey = JSON.stringify(loaderQuery);
        let outcome;
        try {
          // A q search is served by the persisted search index, so it answers
          // the caller directly instead of the 202 "pending" poll protocol.
          // The page is an indexed read of the stored assessment, so every
          // caller waits for it (bounded by the read lane's own timeout); a 202
          // comes only from the store itself being missing (first boot).
          outcome = await reconstructionPages.read(pageKey, () => options.reconstructionLoader(loaderQuery),
            loaderQuery.q || lastLedgerSource !== 'read-time' ? { waitMs: Infinity } : undefined);
        } catch (error) {
          throw new Error('Reconstruction page unavailable: ' + error.message);
        }
        if (outcome.status === 'pending') {
          await coverageForResponse();
          res.set('Retry-After', '3');
          return res.status(202).json({
            schema: 'domainscout.sale-watch-ledger/v1',
            status: 'pending',
            detail: 'Reconstruction page is being computed; retry shortly',
            startedAt: outcome.startedAt,
            retryAfterMs: 3000,
          });
        }
        const value = outcome.value;
        // A stored-page loader answers { status, entries }. 'pending' means the
        // stored assessment does not exist yet (first boot), the only steady-
        // state-free case that answers 202.
        if (value && !Array.isArray(value) && value.status === 'pending') {
          // Never reuse a pending answer: the next poll re-reads the store.
          reconstructionPages._entries.delete(pageKey);
          await coverageForResponse();
          res.set('Retry-After', '5');
          return res.status(202).json({
            schema: 'domainscout.sale-watch-ledger/v1',
            status: 'pending',
            detail: 'Stored Sale Watch assessment is being built for the first time; retry shortly',
            startedAt: outcome.startedAt || null,
            retryAfterMs: 5000,
          });
        }
        reconstructionEntries = Array.isArray(value) ? value : (value && Array.isArray(value.entries) ? value.entries : []);
        if (value && !Array.isArray(value) && value.ledgerStore) pageLedgerStore = { ...value.ledgerStore, source: value.source || value.ledgerStore.serving || null };
        if (value && !Array.isArray(value) && value.coverage && typeof value.coverage === 'object') pageEvidenceCoverage = value.coverage;
        if (value && !Array.isArray(value) && typeof value.generatedAt === 'string' && value.generatedAt) pageEvidenceGeneratedAt = value.generatedAt;
        if (value && !Array.isArray(value) && typeof value.source === 'string') lastLedgerSource = value.source;
        if (value && !Array.isArray(value) && Array.isArray(value.widerMatches)) pageWiderMatches = value.widerMatches;
        pagePartial = !!(value && !Array.isArray(value) && value.partial === true && reconstructionEntries.length);
        if (value && !Array.isArray(value) && Array.isArray(value.order)) { pageStoreOrder = value.order; pageStoreMore = typeof value.more === 'boolean' ? value.more : null; }
      }
      const ledger=readSaleWatchLedger(options.ledgerPath, options.discoveryPath, reconstructionEntries);
      // The desktop intentionally never parses the raw discovery corpus on an
      // HTTP request. Carry its bounded coverage receipt alongside the indexed
      // projection so a clean install does not mislabel a completed seed/scan
      // as "awaiting-first-scan".
      if (pageEvidenceCoverage) {
        ledger.coverage = {
          ...ledger.coverage,
          discoveryMode: pageEvidenceCoverage.discoveryMode || ledger.coverage.discoveryMode,
          nameserverDiscovery: pageEvidenceCoverage.nameserverDiscovery || ledger.coverage.nameserverDiscovery,
          nameserverDeparturesInspected: Number(pageEvidenceCoverage.nameserverDeparturesInspected || 0),
          nameserverAssociationsExposed: Number(pageEvidenceCoverage.nameserverAssociationsExposed || 0),
        };
      }
      if (pageEvidenceGeneratedAt) ledger.generatedAt = pageEvidenceGeneratedAt;
      // A read cut at its deadline answers the rows it has; the page then ends at
      // the last of them and the cursor continues from there, exactly as a
      // read that reached its scan limit does.
      pageSaleLedger(ledger, reconstructionEntries, { view, q: String(_req.query?.q || '').slice(0,100), after, pageSize,
        scanLimit: pagePartial ? reconstructionEntries.length : reconstructionScanLimit, storeOrder: pageStoreOrder, storeMore: pageStoreMore });
      if (pagePartial) ledger.pagination.partial = true;
      if (days) applyDaysWindow(ledger, days);
      const reconstructionCoverageValue = await coverageForResponse();
      // ledgerStore: which read path served this page (fresh, from the page) plus
      // assessed/total counts (from the cached coverage read).
      ledger.coverage.reconstruction = reconstructionCoverageValue && typeof reconstructionCoverageValue === 'object' && pageLedgerStore
        ? { ...reconstructionCoverageValue, ledgerStore: { assessed: null, total: null, ...(reconstructionCoverageValue.ledgerStore || {}), ...pageLedgerStore } }
        : reconstructionCoverageValue;
      if(cloud?.error)ledger.delivery={source:'local-evidence',warning:cloud.error};
      // The desktop mirror's indexed projection is a local copy, never current
      // cloud evidence: label it with its build time so the UI cannot present it
      // as current (cloud-first; the cloud answers above when reachable).
      if (pageLedgerStore && pageLedgerStore.serving === 'indexed-probable-projection') {
        ledger.delivery = { source: 'local-projection', builtAt: pageLedgerStore.generatedAt || null, warning: cloud?.error || 'Cloud evidence unavailable; showing a local desktop projection' };
      }
      if (view === 'alpha') {
        const returned = [...ledger.entries, ...ledger.excludedEntries].filter(isAlphaEntry).length;
        ledger.alpha = { returned, windowDays: 30 };
        // A page count is not a total. Only publish total when this response is
        // known to contain the end of the cursor stream.
        if (ledger.pagination?.nextCursor == null) ledger.alpha.total = returned;
      }
      if (compact) {
        ledger.entries = ledger.entries.map(compactEntry);
        ledger.excludedEntries = ledger.excludedEntries.map(compactEntry);
        ledger.compact = true;
      }
      const freshnessValue = await ledgerFreshness();
      if (freshnessValue) ledger.freshness = freshnessValue;
      // Empty windowed search: match counts in the longer windows (bounded read).
      if (pageWiderMatches) ledger.widerMatches = pageWiderMatches.filter(w => w && Number.isFinite(Number(w.days)) && Number.isFinite(Number(w.count))).map(w => ({ days: Number(w.days), count: Number(w.count) }));
      res.json(ledger);
    } catch (error) {
      res.status(503).json({
        schema: 'domainscout.sale-watch-ledger/v1',
        error: 'Sale Watch ledger is temporarily unavailable',
        detail: error.message,
      });
    }
  });

  // GET /api/sale-watch/candidates -- the full weekly sale-candidate tape.
  //
  // Same auth as /api/sale-watch (the global requireAuth in server/index.js
  // covers every /api/* path, including the x-domainscout-token agent header),
  // the same store, and the SAME platform/parking-batch and expiry exclusions.
  // What it drops is the ledger's evidence-tier view gate -- that gate is why a
  // research run keeps re-reading the same few dozen pre-scored names. A failing
  // read answers 503 with detail; it never degrades to an empty list.
  app.get('/api/sale-watch/candidates', async (req, res) => {
    return candidatesRoute(req, res);
  });
  // Freshness contract (server/sale-watch-freshness.js). Parts come from the
  // db-read worker's cheap indexed reads (freshnessLoader); the verdict merges
  // the main thread's in-memory wave supervisor state. An unreadable contract
  // answers 503 with verdict "stale", never a pass.
  app.get('/api/sale-watch/freshness', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await computeFreshness());
    } catch (error) {
      const result = unavailableFreshness(error);
      res.status(result.readPending ? 200 : 503).json(result);
    }
  });
  async function candidatesRoute(req, res) {
    res.set('Cache-Control', 'no-store');
    const { normalizeQuery, CandidateQueryError, SCHEMA } = require('./sale-watch-candidates');
    let query;
    try {
      query = normalizeQuery(req.query || {});
    } catch (error) {
      // A bad query (including a cursor minted for a different query) is the
      // caller's 400, not a store outage.
      if (error instanceof CandidateQueryError) {
        return res.status(error.status || 400).json({
          schema: SCHEMA,
          error: 'Invalid sale-watch candidates query',
          detail: error.message,
        });
      }
      return res.status(503).json({
        schema: SCHEMA,
        error: 'Sale Watch candidate tape is temporarily unavailable',
        detail: error.message,
      });
    }
    try {
      // Always resolve `days` to explicit from/to before going downstream: the
      // window must not drift under a caller midway through paging, and the
      // cursor digest is bound to it.
      const params = {
        from: query.from,
        to: query.to,
        q: query.q,
        tld: query.tld,
        built: query.built,
        limit: query.limit,
        cursor: String(req.query?.cursor || '').slice(0, 1024),
      };
      const cloud = await require('./sale-watch-cloud').readCloudCandidates(params);
      if (cloud?.tape) return res.json({ ...cloud.tape, delivery: { source: 'cloud-reconstruction', fetchedAt: cloud.fetchedAt } });
      if (typeof options.candidateLoader !== 'function') throw new Error('Sale Watch reconstruction store is not configured on this deployment');
      const tape = await options.candidateLoader(params);
      if (!tape || typeof tape !== 'object' || !Array.isArray(tape.rows)) throw new Error('Sale Watch candidate store returned no tape');
      if (cloud?.error) tape.delivery = { source: 'local-reconstruction', warning: cloud.error };
      res.json(tape);
    } catch (error) {
      res.status(503).json({
        schema: SCHEMA,
        error: 'Sale Watch candidate tape is temporarily unavailable',
        detail: error.message,
      });
    }
  }
}

module.exports = {
  pageSaleLedger,
  DEFAULT_LEDGER_PATH,
  DEFAULT_DISCOVERY_PATH,
  normalizeEntry,
  readSaleWatchLedger,
  registerSaleWatchRoutes,
};
