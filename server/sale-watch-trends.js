'use strict';

const fs = require('fs');
const path = require('path');
const { SEARCH_VERSION, nameTerms } = require('./sale-watch-search');

const SCHEMA = 'domainscout.sale-watch-trends/v1';
const VALID_DAYS = new Set([7, 14, 30]);
const VALID_SCOPES = new Set(['sellers', 'built', 'all']);
const VALID_SORTS = new Set(['score', 'count', 'built', 'lift']);
const LOW_QUALITY_TLDS = new Set(['xyz', 'shop', 'info']);
const TLD_WORDS = new Set([
  'com', 'net', 'org', 'ai', 'io', 'co', 'app', 'dev', 'tech', 'site', 'online',
  'store', 'cloud', 'me', 'us', 'uk', 'de', 'ca', 'xyz', 'shop', 'info',
]);
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'your', 'you', 'our', 'this', 'that',
  'are', 'was', 'were', 'has', 'have', 'had', 'its', 'all', 'any', 'not', 'but',
  'into', 'onto', 'over', 'under', 'new', 'now', 'get', 'got', 'one', 'two',
  'inc', 'llc', 'ltd', 'www',
]);
const CACHE_TTL_MS = 30_000;
const cache = new Map();
const SUMMARY_TABLE = 'sale_watch_trend_summary';
const SUMMARY_META_KEY = 'sale_watch_trend_summary';
const snapshotCache = new WeakMap();
const snapshotQualityCache = new WeakMap();
const snapshotWordCache = new WeakMap();
const EXPIRED_PAGE_RE = /domain registration has expired/i;

class QueryError extends Error {}

function dayOffset(day, offset) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function normalizeQuery(raw = {}, ErrorCtor = QueryError) {
  const days = raw.days == null || raw.days === '' ? 30 : Number(raw.days);
  if (!VALID_DAYS.has(days)) throw new ErrorCtor('days must be 7, 14, or 30');
  const requestedScope = String(raw.origin || raw.scope || 'sellers').trim().toLowerCase();
  const scope = requestedScope === 'end-user' || requestedScope === 'seller' ? 'sellers' : requestedScope;
  if (!VALID_SCOPES.has(scope)) throw new ErrorCtor('scope must be sellers, built, or all');
  const sort = String(raw.sort || 'score').trim().toLowerCase();
  if (!VALID_SORTS.has(sort)) throw new ErrorCtor('sort must be score, count, built, or lift');
  const tld = String(raw.tld || '').trim().toLowerCase().replace(/^\./, '');
  if (tld && !/^[a-z0-9-]{2,24}(?:\.[a-z0-9-]{2,24})?$/.test(tld)) throw new ErrorCtor('tld must be a bare extension such as com or ai');
  const q = String(raw.q || '').trim().toLowerCase();
  if (q.length > 40 || (q && !/^[a-z0-9-]+$/.test(q))) throw new ErrorCtor('q must contain at most 40 letters, numbers, or hyphens');
  const limit = raw.limit == null || raw.limit === '' ? 50 : Number(raw.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new ErrorCtor('limit must be a positive integer');
  return { days, scope, tld, q, sort, limit: Math.min(limit, 200) };
}

function keepWord(word, rowTld) {
  return /^[a-z][a-z0-9-]{2,39}$/.test(word)
    && !/^\d+$/.test(word)
    && !STOP_WORDS.has(word)
    && !TLD_WORDS.has(word)
    && word !== rowTld;
}

function isBuilt(row) {
  return row.site_class === 'built' && Number(row.buyer_use) === 1;
}

function isEndUserSeller(row) {
  return Number(row.seller_origin) === 1 || isBuilt(row);
}

function selectedCount(bucket, scope, period) {
  return scope === 'built' ? bucket[`${period}Built`]
    : scope === 'all' ? bucket[`${period}Departures`]
      : bucket[`${period}Sales`];
}

function liftFor(current, prior) {
  if (prior === 0) return current > 0 ? null : 1;
  return current / prior;
}

function canonicalVenue(value) {
  const venue = String(value || '').trim();
  if (!venue) return null;
  if (/hugedomains/i.test(venue)) return 'HugeDomains';
  if (/buydomains/i.test(venue)) return 'BuyDomains';
  if (/domainmarket/i.test(venue)) return 'DomainMarket';
  if (/afternic/i.test(venue)) return 'Afternic';
  if (/squadhelp|atom(?:\.com)?/i.test(venue)) return 'Atom';
  if (/\bsedo\b/i.test(venue)) return 'Sedo';
  if (/\bdan(?:\.com)?\b|undeveloped/i.test(venue)) return 'Dan';
  if (/\befty\b/i.test(venue)) return 'Efty';
  if (/brandbucket/i.test(venue)) return 'BrandBucket';
  if (/\bsaw(?:\.com)?\b/i.test(venue)) return 'Saw.com';
  return venue.slice(0, 80);
}

function snapshotBuilt(row) {
  const d = row && row.derived || {};
  return d.sold === true && d.tape === 'aftermarket' && d.homepageState === 'live site';
}

function snapshotSellerSale(row) {
  const d = row && row.derived || {};
  return d.sold === true && d.tape === 'aftermarket';
}

function expiredPage(row) {
  return [row && row.siteText, row && row.siteTitle, row && row.buyerTitle,
    row && row.search && row.search.site,
    row && row.derived && row.derived.buyerTitle]
    .some(value => EXPIRED_PAGE_RE.test(String(value || '')));
}

function snapshotExactLabel(row) {
  const domain = String(row && row.domain || '').trim().toLowerCase();
  const extension = String(row && row.derived && row.derived.extension || '').trim().toLowerCase();
  const suffix = extension ? `.${extension}` : '';
  return suffix && domain.endsWith(suffix) ? domain.slice(0, -suffix.length) : domain.split('.')[0];
}

// Expiry templates are commonly deployed across a registrant's whole
// same-label TLD batch, but individual probes can miss text. Suppress the
// unprobed tail only when at least two rows prove expiry and expiry is the
// majority of the exact-label cohort. This stays provider/root neutral.
function expiredSnapshotCohorts(snapshot) {
  if (snapshotQualityCache.has(snapshot)) return snapshotQualityCache.get(snapshot);
  const stats = new Map();
  for (const row of snapshot.rows || []) {
    const label = snapshotExactLabel(row);
    if (!label) continue;
    const value = stats.get(label) || { rows: 0, expired: 0 };
    value.rows += 1;
    if (expiredPage(row)) value.expired += 1;
    stats.set(label, value);
  }
  const labels = new Set([...stats].filter(([, value]) => value.expired >= 2 && value.expired * 2 >= value.rows).map(([label]) => label));
  snapshotQualityCache.set(snapshot, labels);
  return labels;
}

function snapshotWords(snapshot, row, tld) {
  let byDomain = snapshotWordCache.get(snapshot);
  if (!byDomain) { byDomain = new Map(); snapshotWordCache.set(snapshot, byDomain); }
  const domain = String(row && row.domain || '').trim().toLowerCase();
  if (byDomain.has(domain)) return byDomain.get(domain);
  const derived = row && row.derived && Array.isArray(row.derived.words) ? row.derived.words : [];
  const label = domain.split('.')[0] || '';
  const searchTerms = String(row && row.search && row.search.name || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  // buildSearchDocument stores nameTerms().terms as search.name. For a
  // compound that is the full label followed by its exact segments; for an
  // unsplit word it is just the label. Reuse that snapshot-resident result so
  // the request path does not repeat dictionary segmentation for tens of
  // thousands of rows.
  const precomputed = searchTerms.length > 1 ? searchTerms.filter(word => word !== label) : searchTerms;
  let segments = [];
  // The derive pass is stricter than the search segmenter and deliberately
  // emits nothing unless it can parse the whole label. Preserve that exact
  // parse when present; recover an all-or-nothing miss through the same
  // segment-bounded nameTerms path used by the Sale Watch ledger.
  if (!derived.length && !precomputed.length) {
    try { segments = nameTerms(domain).segments || []; } catch (_) { segments = []; }
  }
  const words = [...new Set((derived.length ? derived : precomputed.length ? precomputed : segments)
    .map(word => String(word || '').trim().toLowerCase())
    .filter(word => keepWord(word, tld)))];
  byDomain.set(domain, words);
  return words;
}

function snapshotExample(row, built, venue) {
  const d = row.derived || {};
  const destinationUrl = /^https?:\/\//i.test(String(d.buyerUrl || '')) ? d.buyerUrl : `https://${row.domain}/`;
  return {
    domain: row.domain,
    day: String(row.reportDate || '').slice(0, 10) || null,
    tld: String(d.extension || row.domain.split('.').slice(1).join('.') || '').toLowerCase(),
    built,
    sellerProvider: venue,
    venue,
    destinationUrl,
    destinationTitle: row.buyerTitle || d.buyerTitle || row.siteTitle || null,
  };
}

function recentHandRegistration(row) {
  const d = row.derived || {};
  const registered = String(d.registeredDate || '').slice(0, 10);
  const departed = String(row.reportDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(registered) || !/^\d{4}-\d{2}-\d{2}$/.test(departed)) return false;
  const ageDays = Math.floor((Date.parse(`${departed}T00:00:00Z`) - Date.parse(`${registered}T00:00:00Z`)) / 86400000);
  return ageDays >= 0 && ageDays <= 1096;
}

function selectedSnapshotRow(row, scope) {
  if (scope === 'built') return snapshotBuilt(row);
  if (scope === 'sellers') return snapshotSellerSale(row);
  return true;
}

/**
 * Fast production projection over the already-built in-memory daily snapshot.
 * The snapshot contains the ledger's segmented words and seller adjudication;
 * this request path performs no SQLite work and never touches search docs.
 */
function readSnapshotTrends(snapshot, rawQuery = {}, { now = Date.now } = {}) {
  const query = normalizeQuery(rawQuery);
  if (!snapshot || !Array.isArray(snapshot.rows) || !snapshot.to) return emptyResult(query, { source: 'daily-snapshot', status: 'pending' });
  let byQuery = snapshotCache.get(snapshot);
  if (!byQuery) { byQuery = new Map(); snapshotCache.set(snapshot, byQuery); }
  const key = JSON.stringify(query);
  if (byQuery.has(key)) return byQuery.get(key);

  const latestDay = String(snapshot.to).slice(0, 10);
  const currentFrom = dayOffset(latestDay, -(query.days - 1));
  const priorTo = dayOffset(currentFrom, -1);
  const priorFrom = dayOffset(priorTo, -(query.days - 1));
  const fullBaseline = String(snapshot.from || '') <= priorFrom;
  const expiredCohorts = expiredSnapshotCohorts(snapshot);
  const buckets = new Map();
  const venueTotals = new Map();
  let currentRows = 0;
  let selectedCurrentRows = 0;
  let excludedLowQualityTldRows = 0;
  let excludedExpiredRows = 0;

  for (const row of snapshot.rows) {
    if (!row || !row.domain) continue;
    const day = String(row.reportDate || '').slice(0, 10);
    if (day < priorFrom || day > latestDay) continue;
    const d = row.derived || {};
    const tld = String(d.extension || row.domain.split('.').slice(1).join('.') || '').toLowerCase();
    if (day >= currentFrom) currentRows += 1;
    if (LOW_QUALITY_TLDS.has(tld)) { excludedLowQualityTldRows += 1; continue; }
    if (query.tld && tld !== query.tld) continue;
    if (expiredPage(row) || expiredCohorts.has(snapshotExactLabel(row))) { excludedExpiredRows += 1; continue; }
    const search = row.search || {};
    if (search.junk || Number(search.kit || 0) > 0) continue;
    const current = day >= currentFrom;
    const sellerSale = snapshotSellerSale(row);
    const built = snapshotBuilt(row);
    const selected = selectedSnapshotRow(row, query.scope);
    const venue = canonicalVenue(d.venue);
    const recent = sellerSale && recentHandRegistration(row);
    if (current && selected) {
      selectedCurrentRows += 1;
      if (venue) venueTotals.set(venue, (venueTotals.get(venue) || 0) + 1);
    }
    for (const keyword of snapshotWords(snapshot, row, tld)) {
      let bucket = buckets.get(keyword);
      if (!bucket) {
        bucket = { keyword, currentSales: 0, priorSales: 0, currentBuilt: 0, priorBuilt: 0,
          currentDepartures: 0, priorDepartures: 0, currentRecent: 0,
          salesTlds: new Map(), builtTlds: new Map(), departureTlds: new Map(), venues: new Map(), examples: [] };
        buckets.set(keyword, bucket);
      }
      const period = current ? 'current' : 'prior';
      bucket[`${period}Departures`] += 1;
      if (sellerSale) bucket[`${period}Sales`] += 1;
      if (built) bucket[`${period}Built`] += 1;
      if (!current) continue;
      if (recent) bucket.currentRecent += 1;
      bucket.departureTlds.set(tld, (bucket.departureTlds.get(tld) || 0) + 1);
      if (sellerSale) bucket.salesTlds.set(tld, (bucket.salesTlds.get(tld) || 0) + 1);
      if (built) bucket.builtTlds.set(tld, (bucket.builtTlds.get(tld) || 0) + 1);
      if (selected && venue) bucket.venues.set(venue, (bucket.venues.get(venue) || 0) + 1);
      if (selected) bucket.examples.push({ recent, item: snapshotExample(row, built, venue) });
    }
  }

  const keywords = [];
  for (const bucket of buckets.values()) {
    const currentCount = selectedCount(bucket, query.scope, 'current');
    const priorCount = selectedCount(bucket, query.scope, 'prior');
    if (!currentCount || (query.q && bucket.keyword !== query.q)) continue;
    const liftRatio = liftFor(currentCount, priorCount);
    const liftBoost = priorCount === 0 ? Math.min(currentCount, 4) : Math.max(0, Math.min(4, liftRatio - 1));
    const score = Math.round((currentCount + bucket.currentBuilt * 1.5 + bucket.currentRecent * 0.5 + liftBoost * 1.25) * 100) / 100;
    const tldBreakdown = { com: 0, ai: 0, io: 0, other: 0 };
    const selectedTlds = query.scope === 'built' ? bucket.builtTlds : query.scope === 'all' ? bucket.departureTlds : bucket.salesTlds;
    for (const [tld, count] of selectedTlds) tldBreakdown[Object.hasOwn(tldBreakdown, tld) ? tld : 'other'] += count;
    const venues = [...bucket.venues].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([venue, count]) => ({ venue, count }));
    const examples = bucket.examples.sort((a, b) => Number(b.item.built) - Number(a.item.built) || Number(b.recent) - Number(a.recent)
      || String(b.item.day).localeCompare(String(a.item.day)) || a.item.domain.localeCompare(b.item.domain)).slice(0, 5).map(value => value.item);
    keywords.push({ keyword: bucket.keyword, score, salesCount: bucket.currentSales, builtCount: bucket.currentBuilt,
      recentHandRegCount: bucket.currentRecent, currentCount, priorCount, delta: currentCount - priorCount,
      liftRatio, isNew: fullBaseline && priorCount === 0, tldBreakdown, venues, examples });
  }
  const metric = row => query.sort === 'count' ? row.salesCount
    : query.sort === 'built' ? row.builtCount
      : query.sort === 'lift' ? (row.isNew ? Number.MAX_SAFE_INTEGER : row.liftRatio || 0)
        : row.score;
  keywords.sort((a, b) => metric(b) - metric(a) || b.currentCount - a.currentCount || b.builtCount - a.builtCount || a.keyword.localeCompare(b.keyword));
  const value = {
    schema: SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    query,
    keywords: keywords.slice(0, query.limit),
    meta: {
      source: 'daily-snapshot-ledger-words',
      windowDays: query.days,
      currentWindow: { from: currentFrom, to: latestDay },
      priorWindow: { from: priorFrom, to: priorTo },
      latestIndexedDay: latestDay,
      indexedRowsInWindow: selectedCurrentRows,
      totalRowsInWindow: currentRows,
      matchedSales: selectedCurrentRows,
      venueCounts: [...venueTotals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([venue, count]) => ({ venue, count })),
      excludedLowQualityTldRows,
      excludedExpiredRows,
      coverage: fullBaseline && snapshot.truncated !== true ? 'complete' : 'partial',
      coverageDetail: { snapshotFrom: snapshot.from || null, snapshotTo: snapshot.to || null, baseline: 'equal-prior-window', truncated: snapshot.truncated === true },
      snapshotGeneratedAt: snapshot.generatedAt || null,
      snapshotWindowDays: snapshot.windowDays || null,
      indexRevision: snapshot.ledgerVersion || snapshot.generatedAt || null,
    },
  };
  byQuery.set(key, value);
  return value;
}

function summaryMeta(db) {
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(SUMMARY_TABLE);
    if (!exists) return null;
    const columns = new Set(db.prepare(`PRAGMA table_info(${SUMMARY_TABLE})`).all().map(column => column.name));
    if (!columns.has('current30_seller') || !columns.has('seller_examples')) return null;
    const row = db.prepare('SELECT value FROM sale_watch_meta WHERE key = ?').get(SUMMARY_META_KEY);
    return row ? JSON.parse(row.value) : { building: true };
  } catch (_) {
    return null;
  }
}

function readSummary(db, query, meta, now) {
  if (!meta || !meta.generation) return emptyResult(query, { building: true });
  const suffix = String(query.days);
  const currentSales = `current${suffix}`;
  const priorSales = `prior${suffix}`;
  const currentBuilt = `current${suffix}_built`;
  const priorBuilt = `prior${suffix}_built`;
  const currentSeller = `current${suffix}_seller`;
  const priorSeller = `prior${suffix}_seller`;
  const countExpr = query.scope === 'built' ? `SUM(${currentBuilt})` : query.scope === 'all' ? `SUM(${currentSales})` : `SUM(${currentSeller})`;
  const priorExpr = query.scope === 'built' ? `SUM(${priorBuilt})` : query.scope === 'all' ? `SUM(${priorSales})` : `SUM(${priorSeller})`;
  const orderExpr = query.sort === 'count' ? 'currentCount DESC'
    : query.sort === 'built' ? 'builtCount DESC'
      : query.sort === 'lift' ? '(priorCount = 0) DESC, (1.0 * currentCount / NULLIF(priorCount, 0)) DESC'
        : `(currentCount + builtCount * 1.5 + CASE WHEN priorCount = 0 THEN MIN(currentCount, 4) * 1.25 ELSE MAX(0, MIN(4, 1.0 * currentCount / priorCount - 1)) * 1.25 END) DESC`;
  const rows = db.prepare(`SELECT keyword,
      SUM(${currentSeller}) salesCount, SUM(${currentSales}) departureCount, SUM(${currentBuilt}) builtCount,
      ${countExpr} currentCount, ${priorExpr} priorCount
    FROM ${SUMMARY_TABLE}
    WHERE generation = @generation AND (@tld = '' OR tld = @tld)
      AND (@q = '' OR keyword = @q)
    GROUP BY keyword HAVING currentCount > 0
    ORDER BY ${orderExpr}, currentCount DESC, builtCount DESC, keyword
    LIMIT @limit`).all({ generation: meta.generation, tld: query.tld, q: query.q, limit: query.limit });
  const keywords = [];
  for (const row of rows) {
    const liftRatio = liftFor(row.currentCount, row.priorCount);
    const liftBoost = row.priorCount === 0 ? Math.min(row.currentCount, 4) : Math.max(0, Math.min(4, liftRatio - 1));
    keywords.push({
      keyword: row.keyword,
      score: Math.round((row.currentCount + row.builtCount * 1.5 + liftBoost * 1.25) * 100) / 100,
      salesCount: row.salesCount,
      departureCount: row.departureCount,
      builtCount: row.builtCount,
      currentCount: row.currentCount,
      priorCount: row.priorCount,
      delta: row.currentCount - row.priorCount,
      liftRatio,
      isNew: row.priorCount === 0,
      tldBreakdown: { com: 0, ai: 0, io: 0, other: 0 },
      examples: [],
    });
  }
  const metric = row => query.sort === 'count' ? row.currentCount
    : query.sort === 'built' ? row.builtCount
      : query.sort === 'lift' ? (row.isNew ? Number.MAX_SAFE_INTEGER : row.liftRatio || 0)
        : row.score;
  keywords.sort((a, b) => (metric(b) - metric(a)) || (b.currentCount - a.currentCount) || (b.builtCount - a.builtCount) || a.keyword.localeCompare(b.keyword));
  const selected = keywords;
  if (selected.length) {
    const placeholders = selected.map(() => '?').join(',');
    const detailCount = query.scope === 'built' ? currentBuilt : query.scope === 'all' ? currentSales : currentSeller;
    const detailExamples = query.scope === 'built' ? 'built_examples' : query.scope === 'all' ? 'examples' : 'seller_examples';
    const detail = db.prepare(`SELECT keyword, tld, ${detailCount} n, examples, built_examples, seller_examples
      FROM ${SUMMARY_TABLE} WHERE generation = ? AND keyword IN (${placeholders}) AND (? = '' OR tld = ?)`)
      .all(meta.generation, ...selected.map(row => row.keyword), query.tld, query.tld);
    const byKeyword = new Map(selected.map(row => [row.keyword, row]));
    for (const part of detail) {
      const row = byKeyword.get(part.keyword);
      const tldKey = Object.hasOwn(row.tldBreakdown, part.tld) ? part.tld : 'other';
      row.tldBreakdown[tldKey] += Number(part.n || 0);
      let examples = [];
      try { examples = JSON.parse(part[detailExamples]) || []; } catch (_) { /* empty */ }
      row.examples.push(...examples.filter(example => example.day >= meta.windows[suffix].current.from));
    }
    for (const row of selected) row.examples = row.examples.sort((a, b) => b.day.localeCompare(a.day) || a.domain.localeCompare(b.domain)).slice(0, 5);
  }
  return {
    schema: SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    query,
    keywords: selected,
    meta: {
      windowDays: query.days,
      currentWindow: meta.windows[suffix].current,
      priorWindow: meta.windows[suffix].prior,
      latestIndexedDay: meta.latestIndexedDay,
      indexedRowsInWindow: meta.windows[suffix].indexedRowsInWindow,
      excludedLowQualityTldRows: meta.excludedLowQualityTldRows,
      coverage: meta.coverage,
      availableHistoryDays: meta.availableHistoryDays,
      indexedRowsAcrossComparison: meta.indexedRowsAcrossComparison,
      totalRowsAcrossComparison: meta.totalRowsAcrossComparison,
      indexVersion: SEARCH_VERSION,
      indexRevision: meta.generation,
    },
  };
}

function readSaleWatchTrends(db, rawQuery = {}, { now = Date.now } = {}) {
  const query = normalizeQuery(rawQuery);
  const materialized = summaryMeta(db);
  if (materialized) return readSummary(db, query, materialized, now);
  const revision = db.prepare(`SELECT MAX(report_day) latestDay, MAX(id) maxId, MAX(updated_at) updatedAt, COUNT(*) indexedRows
    FROM sale_watch_search_docs WHERE search_version = ?`).get(SEARCH_VERSION);
  const latestDay = revision && revision.latestDay;
  if (!latestDay) return emptyResult(query);

  const currentFrom = dayOffset(latestDay, -(query.days - 1));
  const priorTo = dayOffset(currentFrom, -1);
  const priorFrom = dayOffset(priorTo, -(query.days - 1));
  const fingerprint = `${latestDay}:${revision.maxId || 0}:${revision.updatedAt || 0}:${revision.indexedRows || 0}`;
  const cacheKey = JSON.stringify([fingerprint, query]);
  const cached = cache.get(cacheKey);
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.value;

  const rows = db.prepare(`SELECT domain, label_words, report_day, tld, site_class, buyer_use,
      destination_url, destination_title, junk, kit, expiry_origin, seller_origin, seller_provider
    FROM sale_watch_search_docs
    WHERE search_version = @version AND report_day BETWEEN @from AND @to
      AND (@tld = '' OR tld = @tld)
    ORDER BY report_day DESC, domain`).all({ version: SEARCH_VERSION, from: priorFrom, to: latestDay, tld: query.tld });
  const excludedLowQualityTldRows = Number(db.prepare(`SELECT COUNT(*) n FROM sale_watch_search_docs
    WHERE search_version = @version AND report_day BETWEEN @from AND @to
      AND tld IN ('xyz','shop','info')`).get({ version: SEARCH_VERSION, from: priorFrom, to: latestDay }).n || 0);
  const history = db.prepare(`SELECT MIN(report_day) oldestDay FROM sale_watch_search_docs
    WHERE search_version = ? AND report_day IS NOT NULL`).get(SEARCH_VERSION);
  const comparisonCoverage = db.prepare(`SELECT COUNT(*) totalRows,
      SUM(CASE WHEN search_version = @version THEN 1 ELSE 0 END) indexedRows
    FROM sale_watch_search_docs WHERE report_day BETWEEN @from AND @to`)
    .get({ version: SEARCH_VERSION, from: priorFrom, to: latestDay });

  const buckets = new Map();
  let indexedRowsInWindow = 0;
  for (const row of rows) {
    const current = row.report_day >= currentFrom;
    if (current) indexedRowsInWindow += 1;
    if (LOW_QUALITY_TLDS.has(row.tld) || Number(row.junk) !== 0 || Number(row.kit) !== 0 || Number(row.expiry_origin) !== 0) continue;
    const built = isBuilt(row);
    const sellerSale = isEndUserSeller(row);
    const words = [...new Set(String(row.label_words || '').split(/\s+/).filter(word => keepWord(word, row.tld)))];
    for (const keyword of words) {
      let bucket = buckets.get(keyword);
      if (!bucket) {
        bucket = { keyword, currentSales: 0, priorSales: 0, currentDepartures: 0, priorDepartures: 0, currentBuilt: 0, priorBuilt: 0, salesTlds: new Map(), departureTlds: new Map(), builtTlds: new Map(), examples: [] };
        buckets.set(keyword, bucket);
      }
      const period = current ? 'current' : 'prior';
      bucket[`${period}Departures`] += 1;
      if (sellerSale) bucket[`${period}Sales`] += 1;
      if (built) bucket[`${period}Built`] += 1;
      if (current) {
        const tldKey = row.tld || 'other';
        bucket.departureTlds.set(tldKey, (bucket.departureTlds.get(tldKey) || 0) + 1);
        if (sellerSale) bucket.salesTlds.set(tldKey, (bucket.salesTlds.get(tldKey) || 0) + 1);
        if (built) bucket.builtTlds.set(tldKey, (bucket.builtTlds.get(tldKey) || 0) + 1);
        if ((query.scope === 'all' || (query.scope === 'built' ? built : sellerSale)) && bucket.examples.length < 5) bucket.examples.push({
          domain: row.domain,
          day: row.report_day,
          tld: row.tld,
          siteClass: row.site_class || null,
          built,
          destinationUrl: /^https?:\/\//i.test(String(row.destination_url || '')) ? row.destination_url : `https://${row.domain}/`,
          destinationTitle: row.destination_title || null,
          seller: row.seller_provider || (built ? 'Buyer-Built' : null),
        });
      }
    }
  }

  const keywords = [];
  for (const bucket of buckets.values()) {
    const currentCount = selectedCount(bucket, query.scope, 'current');
    const priorCount = selectedCount(bucket, query.scope, 'prior');
    if (currentCount === 0 || (query.q && bucket.keyword !== query.q)) continue;
    const delta = currentCount - priorCount;
    const liftRatio = liftFor(currentCount, priorCount);
    const liftBoost = priorCount === 0 ? Math.min(currentCount, 4) : Math.max(0, Math.min(4, liftRatio - 1));
    const score = Math.round((currentCount + bucket.currentBuilt * 1.5 + liftBoost * 1.25) * 100) / 100;
    const tldBreakdown = { com: 0, ai: 0, io: 0, other: 0 };
    const selectedTlds = query.scope === 'built' ? bucket.builtTlds : query.scope === 'all' ? bucket.departureTlds : bucket.salesTlds;
    for (const [tld, count] of selectedTlds) tldBreakdown[Object.hasOwn(tldBreakdown, tld) ? tld : 'other'] += count;
    keywords.push({
      keyword: bucket.keyword,
      score,
      salesCount: bucket.currentSales,
      departureCount: bucket.currentDepartures,
      builtCount: bucket.currentBuilt,
      currentCount,
      priorCount,
      delta,
      liftRatio,
      isNew: priorCount === 0 && currentCount > 0,
      tldBreakdown,
      examples: bucket.examples,
    });
  }

  const metric = row => query.sort === 'count' ? row.currentCount
    : query.sort === 'built' ? row.builtCount
      : query.sort === 'lift' ? (row.isNew ? Number.MAX_SAFE_INTEGER : row.liftRatio || 0)
        : row.score;
  keywords.sort((a, b) => (metric(b) - metric(a)) || (b.currentCount - a.currentCount) || (b.builtCount - a.builtCount) || a.keyword.localeCompare(b.keyword));

  const availableDays = history && history.oldestDay
    ? Math.floor((Date.parse(`${latestDay}T00:00:00Z`) - Date.parse(`${history.oldestDay}T00:00:00Z`)) / 86400000) + 1
    : 0;
  const value = {
    schema: SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    query,
    keywords: keywords.slice(0, query.limit),
    meta: {
      windowDays: query.days,
      currentWindow: { from: currentFrom, to: latestDay },
      priorWindow: { from: priorFrom, to: priorTo },
      latestIndexedDay: latestDay,
      indexedRowsInWindow,
      excludedLowQualityTldRows,
      coverage: availableDays >= query.days * 2
        && Number(comparisonCoverage.indexedRows || 0) === Number(comparisonCoverage.totalRows || 0)
        ? 'complete' : 'partial',
      availableHistoryDays: availableDays,
      indexedRowsAcrossComparison: Number(comparisonCoverage.indexedRows || 0),
      totalRowsAcrossComparison: Number(comparisonCoverage.totalRows || 0),
      indexVersion: SEARCH_VERSION,
      indexRevision: fingerprint,
    },
  };
  cache.set(cacheKey, { at: now(), value });
  if (cache.size > 24) cache.delete(cache.keys().next().value);
  return value;
}

function emptyResult(query, extraMeta = {}) {
  return {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    query,
    keywords: [],
    meta: { windowDays: query.days, currentWindow: null, priorWindow: null, latestIndexedDay: null, indexedRowsInWindow: 0, excludedLowQualityTldRows: 0, coverage: 'partial', availableHistoryDays: 0, indexVersion: SEARCH_VERSION, ...extraMeta },
  };
}

async function rebuildTrendSummary(db, { onProgress = null, onBatch = null, batch = 20000 } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${SUMMARY_TABLE} (
    generation TEXT NOT NULL, keyword TEXT NOT NULL, tld TEXT NOT NULL,
    current7 INTEGER, prior7 INTEGER, current7_built INTEGER, prior7_built INTEGER,
    current14 INTEGER, prior14 INTEGER, current14_built INTEGER, prior14_built INTEGER,
    current30 INTEGER, prior30 INTEGER, current30_built INTEGER, prior30_built INTEGER,
    current7_seller INTEGER, prior7_seller INTEGER,
    current14_seller INTEGER, prior14_seller INTEGER,
    current30_seller INTEGER, prior30_seller INTEGER,
    examples TEXT, built_examples TEXT, seller_examples TEXT,
    PRIMARY KEY (generation, keyword, tld)
  ) WITHOUT ROWID`);
  const summaryColumns = new Set(db.prepare(`PRAGMA table_info(${SUMMARY_TABLE})`).all().map(column => column.name));
  for (const [name, type] of [
    ['current7_seller', 'INTEGER'], ['prior7_seller', 'INTEGER'],
    ['current14_seller', 'INTEGER'], ['prior14_seller', 'INTEGER'],
    ['current30_seller', 'INTEGER'], ['prior30_seller', 'INTEGER'],
    ['seller_examples', 'TEXT'],
  ]) if (!summaryColumns.has(name)) db.exec(`ALTER TABLE ${SUMMARY_TABLE} ADD COLUMN ${name} ${type}`);
  const revision = db.prepare('SELECT MAX(report_day) latestDay FROM sale_watch_search_docs').get();
  if (!revision.latestDay) return { indexed: 0, examined: 0, exhausted: false, summary: false };
  const latestDay = revision.latestDay;
  const priorFrom = dayOffset(latestDay, -59);
  const coverage = db.prepare(`SELECT COUNT(*) totalRows, MIN(report_day) oldestDay
    FROM sale_watch_search_docs WHERE report_day BETWEEN @from AND @to`)
    .get({ from: priorFrom, to: latestDay });
  const select = db.prepare(`SELECT domain, name, label_words, site, theme, report_day, tld,
      site_class, buyer_use, destination_url, destination_title, junk, kit, expiry_origin,
      seller_origin, seller_provider
    FROM sale_watch_search_docs INDEXED BY idx_sale_watch_search_docs_census
    WHERE report_day BETWEEN @from AND @to
      AND (report_day, domain) < (@day, @domain)
    ORDER BY report_day DESC, domain DESC LIMIT @take`);
  // Aggregate into an attached temporary file rather than retaining one JS
  // object per distinct token. Production has millions of one-off labels;
  // even compact Maps eventually exhaust the worker heap. The attached file
  // is private to this connection and disappears when it is detached.
  const workSchema = 'sale_trend_work';
  const durableWork = Boolean(db.name && db.name !== ':memory:' && !db.memory);
  const workPath = durableWork ? path.join(path.dirname(db.name), 'sale_watch_trends_work.db') : '';
  // v3 requires the completed v8 seller-fact pass; never resume a work file
  // produced from the earlier mixed v7/v8 window.
  const workIdentity = `${SEARCH_VERSION}:${latestDay}:append-v3-seller-facts`;
  try { db.exec(`DETACH DATABASE ${workSchema}`); } catch (_) { /* not attached */ }
  db.prepare(`ATTACH DATABASE ? AS ${workSchema}`).run(workPath);
  db.exec(`
    PRAGMA ${workSchema}.journal_mode = OFF;
    PRAGMA ${workSchema}.cache_size = -4096;
    PRAGMA ${workSchema}.mmap_size = 0;
    CREATE TABLE IF NOT EXISTS ${workSchema}.state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${workSchema}.facts (
      keyword TEXT NOT NULL, tld TEXT NOT NULL,
      current7 INTEGER NOT NULL, prior7 INTEGER NOT NULL, current7_built INTEGER NOT NULL, prior7_built INTEGER NOT NULL,
      current14 INTEGER NOT NULL, prior14 INTEGER NOT NULL, current14_built INTEGER NOT NULL, prior14_built INTEGER NOT NULL,
      current30 INTEGER NOT NULL, prior30 INTEGER NOT NULL, current30_built INTEGER NOT NULL, prior30_built INTEGER NOT NULL,
      current7_seller INTEGER NOT NULL, prior7_seller INTEGER NOT NULL,
      current14_seller INTEGER NOT NULL, prior14_seller INTEGER NOT NULL,
      current30_seller INTEGER NOT NULL, prior30_seller INTEGER NOT NULL,
      example TEXT, built_example TEXT, seller_example TEXT
    )`);
  const stateGet = key => db.prepare(`SELECT value FROM ${workSchema}.state WHERE key=?`).get(key)?.value || null;
  const statePut = db.prepare(`INSERT INTO ${workSchema}.state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  if (stateGet('identity') !== workIdentity) {
    db.exec(`DELETE FROM ${workSchema}.facts; DELETE FROM ${workSchema}.state`);
    statePut.run('identity', workIdentity);
    statePut.run('day', '9999-12-31');
    statePut.run('domain', '\uffff');
    statePut.run('examined', '0');
    statePut.run('indexed', '0');
  }
  const append = db.prepare(`INSERT INTO ${workSchema}.facts VALUES
    (@keyword,@tld,@current7,@prior7,@current7_built,@prior7_built,
     @current14,@prior14,@current14_built,@prior14_built,
     @current30,@prior30,@current30_built,@prior30_built,
     @current7_seller,@prior7_seller,@current14_seller,@prior14_seller,@current30_seller,@prior30_seller,
     @example,@builtExample,@sellerExample)`);
  const aggregateBatch = db.transaction(rows => {
    let appended = 0;
    for (const row of rows) {
      const rowTld = row.tld || String(row.domain || '').split('.').slice(1).join('.');
      if (LOW_QUALITY_TLDS.has(rowTld) || Number(row.kit) !== 0 || Number(row.expiry_origin) !== 0) continue;
      const age = Math.floor((latestMs - Date.parse(`${row.report_day}T00:00:00Z`)) / 86400000);
      const built = isBuilt(row);
      const sellerSale = isEndUserSeller(row);
      const rawWords = String(row.label_words || row.name || '').split(/\s+/).filter(Boolean);
      const junk = row.junk == null
        ? (row.site_class === 'built' && !row.site && !row.theme)
        : Number(row.junk) !== 0;
      if (junk) continue;
      const example = age < 30 ? JSON.stringify({ domain: row.domain, day: row.report_day, tld: rowTld, siteClass: row.site_class || null, built, destinationUrl: /^https?:\/\//i.test(String(row.destination_url || '')) ? row.destination_url : `https://${row.domain}/`, destinationTitle: row.destination_title || null, seller: row.seller_provider || (built ? 'Buyer-Built' : null) }) : null;
      for (const keyword of new Set(rawWords.filter(word => keepWord(word, rowTld)))) {
        const values = { keyword, tld: rowTld || 'other', current7: 0, prior7: 0, current7_built: 0, prior7_built: 0, current14: 0, prior14: 0, current14_built: 0, prior14_built: 0, current30: 0, prior30: 0, current30_built: 0, prior30_built: 0, current7_seller: 0, prior7_seller: 0, current14_seller: 0, prior14_seller: 0, current30_seller: 0, prior30_seller: 0, example, builtExample: built ? example : null, sellerExample: sellerSale ? example : null };
        for (const days of [7, 14, 30]) {
          const current = age < days;
          const prior = !current && age < days * 2;
          if (!current && !prior) continue;
          values[`${current ? 'current' : 'prior'}${days}`] = 1;
          if (built) values[`${current ? 'current' : 'prior'}${days}_built`] = 1;
          if (sellerSale) values[`${current ? 'current' : 'prior'}${days}_seller`] = 1;
        }
        append.run(values);
        appended += 1;
      }
    }
    if (rows.length) {
      const last = rows[rows.length - 1];
      statePut.run('day', last.report_day);
      statePut.run('domain', last.domain);
    }
    statePut.run('examined', String(Number(stateGet('examined')) + rows.length));
    statePut.run('indexed', String(Number(stateGet('indexed')) + appended));
    return appended;
  });
  let day = stateGet('day') || '9999-12-31';
  let domain = stateGet('domain') || '\uffff';
  let examined = Number(stateGet('examined')) || 0;
  let indexedFacts = Number(stateGet('indexed')) || 0;
  const latestMs = Date.parse(`${latestDay}T00:00:00Z`);
  while (true) {
    const rows = select.all({ from: priorFrom, to: latestDay, day, domain, take: batch });
    indexedFacts += aggregateBatch(rows);
    examined += rows.length;
    if (rows.length < batch) break;
    const last = rows[rows.length - 1];
    day = last.report_day;
    domain = last.domain;
    if (onProgress && examined % 10000 < batch) onProgress({ phase: 'trend summary', indexed: indexedFacts, examined });
    if (onBatch) onBatch(db);
    await new Promise(resolve => setImmediate(resolve));
  }
  const generation = `${SEARCH_VERSION}:${latestDay}:${Date.now()}`;
  const insert = db.prepare(`INSERT INTO ${SUMMARY_TABLE} (
    generation,keyword,tld,current7,prior7,current7_built,prior7_built,
    current14,prior14,current14_built,prior14_built,
    current30,prior30,current30_built,prior30_built,
    current7_seller,prior7_seller,current14_seller,prior14_seller,current30_seller,prior30_seller,
    examples,built_examples,seller_examples) VALUES
    (@generation,@keyword,@tld,@current7,@prior7,@current7_built,@prior7_built,
     @current14,@prior14,@current14_built,@prior14_built,
     @current30,@prior30,@current30_built,@prior30_built,
     @current7_seller,@prior7_seller,@current14_seller,@prior14_seller,@current30_seller,@prior30_seller,
     @examples,@builtExamples,@sellerExamples)`);
  const write = db.transaction(rows => {
    for (const row of rows) insert.run({ ...row, generation, examples: JSON.stringify(row.examples), builtExamples: JSON.stringify(row.builtExamples), sellerExamples: JSON.stringify(row.sellerExamples) });
    if (onBatch) onBatch(db);
  });
  const admitted = db.prepare(`WITH grouped AS (
      SELECT keyword,tld,
        SUM(current7) current7,SUM(prior7) prior7,SUM(current7_built) current7_built,SUM(prior7_built) prior7_built,
        SUM(current14) current14,SUM(prior14) prior14,SUM(current14_built) current14_built,SUM(prior14_built) prior14_built,
        SUM(current30) current30,SUM(prior30) prior30,SUM(current30_built) current30_built,SUM(prior30_built) prior30_built,
        SUM(current7_seller) current7_seller,SUM(prior7_seller) prior7_seller,
        SUM(current14_seller) current14_seller,SUM(prior14_seller) prior14_seller,
        SUM(current30_seller) current30_seller,SUM(prior30_seller) prior30_seller,
        MAX(example) example,MAX(built_example) built_example,MAX(seller_example) seller_example
      FROM ${workSchema}.facts GROUP BY keyword,tld
    ), ranked AS (
      SELECT grouped.*,SUM(current30) OVER (PARTITION BY keyword) keyword_current FROM grouped
    )
    SELECT ranked.*, '[' || COALESCE(example,built_example) || ']' examples,
      CASE WHEN built_example IS NULL THEN '[]' ELSE '[' || built_example || ']' END builtExamples,
      CASE WHEN seller_example IS NULL THEN '[]' ELSE '[' || seller_example || ']' END sellerExamples
    FROM ranked WHERE keyword_current >= 2 ORDER BY keyword,tld`);
  let values = [];
  let indexed = 0;
  for (const row of admitted.iterate()) {
    values.push({ ...row, examples: JSON.parse(row.examples), builtExamples: JSON.parse(row.builtExamples), sellerExamples: JSON.parse(row.sellerExamples) });
    if (values.length < 1000) continue;
    write(values);
    indexed += values.length;
    values = [];
    await new Promise(resolve => setImmediate(resolve));
  }
  if (values.length) { write(values); indexed += values.length; }
  const windows = {};
  for (const days of [7, 14, 30]) {
    const currentFrom = dayOffset(latestDay, -(days - 1));
    windows[String(days)] = { current: { from: currentFrom, to: latestDay }, prior: { from: dayOffset(currentFrom, -days), to: dayOffset(currentFrom, -1) } };
    windows[String(days)].indexedRowsInWindow = Number(db.prepare('SELECT COUNT(*) n FROM sale_watch_search_docs WHERE report_day BETWEEN ? AND ?').get(currentFrom, latestDay).n || 0);
  }
  const excluded = Number(db.prepare(`SELECT COUNT(*) n FROM sale_watch_search_docs WHERE report_day BETWEEN ? AND ? AND (tld IN ('xyz','shop','info') OR (tld IS NULL AND (domain LIKE '%.xyz' OR domain LIKE '%.shop' OR domain LIKE '%.info')))` ).get(priorFrom, latestDay).n || 0);
  const availableHistoryDays = coverage.oldestDay ? Math.floor((Date.parse(`${latestDay}T00:00:00Z`) - Date.parse(`${coverage.oldestDay}T00:00:00Z`)) / 86400000) + 1 : 0;
  const meta = { generation, latestIndexedDay: latestDay, windows, excludedLowQualityTldRows: excluded, coverage: availableHistoryDays >= 60 ? 'complete' : 'partial', availableHistoryDays, indexedRowsAcrossComparison: Number(coverage.totalRows || 0), totalRowsAcrossComparison: Number(coverage.totalRows || 0) };
  db.prepare(`INSERT INTO sale_watch_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(SUMMARY_META_KEY, JSON.stringify(meta));
  db.prepare(`DELETE FROM ${SUMMARY_TABLE} WHERE generation <> ?`).run(generation);
  db.exec(`DETACH DATABASE ${workSchema}`);
  if (durableWork) { try { fs.unlinkSync(workPath); } catch (_) { /* staging cleanup is advisory */ } }
  return { indexed, examined, exhausted: true, summary: true, generation };
}

function registerSaleWatchTrendRoutes(app, { loader }) {
  app.get('/api/sale-watch/trends', async (req, res) => {
    res.set('Cache-Control', 'private, max-age=20');
    let query;
    try { query = normalizeQuery(req.query); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (typeof loader !== 'function') return res.status(503).json({ error: 'Sale Watch trends are unavailable' });
    try { return res.json(await loader(query)); }
    catch (error) { return res.status(503).json({ error: 'Sale Watch trends are unavailable', detail: error.message }); }
  });
}

module.exports = { SCHEMA, QueryError, LOW_QUALITY_TLDS, EXPIRED_PAGE_RE, normalizeQuery, keepWord, canonicalVenue, expiredPage, readSnapshotTrends, readSaleWatchTrends, rebuildTrendSummary, registerSaleWatchTrendRoutes };
