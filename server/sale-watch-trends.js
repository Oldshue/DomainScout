'use strict';

const { SEARCH_VERSION } = require('./sale-watch-search');

const SCHEMA = 'domainscout.sale-watch-trends/v1';
const VALID_DAYS = new Set([7, 14, 30]);
const VALID_SCOPES = new Set(['all', 'built']);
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

class QueryError extends Error {}

function dayOffset(day, offset) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function normalizeQuery(raw = {}, ErrorCtor = QueryError) {
  const days = raw.days == null || raw.days === '' ? 30 : Number(raw.days);
  if (!VALID_DAYS.has(days)) throw new ErrorCtor('days must be 7, 14, or 30');
  const scope = String(raw.scope || 'all').trim().toLowerCase();
  if (!VALID_SCOPES.has(scope)) throw new ErrorCtor('scope must be all or built');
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

function selectedCount(bucket, scope, period) {
  return scope === 'built' ? bucket[`${period}Built`] : bucket[`${period}Sales`];
}

function liftFor(current, prior) {
  if (prior === 0) return current > 0 ? null : 1;
  return current / prior;
}

function readSaleWatchTrends(db, rawQuery = {}, { now = Date.now } = {}) {
  const query = normalizeQuery(rawQuery);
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
      destination_url, destination_title, junk, kit, expiry_origin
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
    const words = [...new Set(String(row.label_words || '').split(/\s+/).filter(word => keepWord(word, row.tld)))];
    for (const keyword of words) {
      let bucket = buckets.get(keyword);
      if (!bucket) {
        bucket = { keyword, currentSales: 0, priorSales: 0, currentBuilt: 0, priorBuilt: 0, salesTlds: new Map(), builtTlds: new Map(), examples: [] };
        buckets.set(keyword, bucket);
      }
      const period = current ? 'current' : 'prior';
      bucket[`${period}Sales`] += 1;
      if (built) bucket[`${period}Built`] += 1;
      if (current) {
        const tldKey = row.tld || 'other';
        bucket.salesTlds.set(tldKey, (bucket.salesTlds.get(tldKey) || 0) + 1);
        if (built) bucket.builtTlds.set(tldKey, (bucket.builtTlds.get(tldKey) || 0) + 1);
        if ((query.scope === 'all' || built) && bucket.examples.length < 5) bucket.examples.push({
          domain: row.domain,
          day: row.report_day,
          tld: row.tld,
          siteClass: row.site_class || null,
          built,
          destinationUrl: /^https?:\/\//i.test(String(row.destination_url || '')) ? row.destination_url : `https://${row.domain}/`,
          destinationTitle: row.destination_title || null,
        });
      }
    }
  }

  const keywords = [];
  for (const bucket of buckets.values()) {
    const currentCount = selectedCount(bucket, query.scope, 'current');
    const priorCount = selectedCount(bucket, query.scope, 'prior');
    if (currentCount === 0 || (query.q && !bucket.keyword.includes(query.q))) continue;
    const delta = currentCount - priorCount;
    const liftRatio = liftFor(currentCount, priorCount);
    const liftBoost = priorCount === 0 ? Math.min(currentCount, 4) : Math.max(0, Math.min(4, liftRatio - 1));
    const score = Math.round((currentCount + bucket.currentBuilt * 1.5 + liftBoost * 1.25) * 100) / 100;
    const tldBreakdown = { com: 0, ai: 0, io: 0, other: 0 };
    for (const [tld, count] of (query.scope === 'built' ? bucket.builtTlds : bucket.salesTlds)) tldBreakdown[Object.hasOwn(tldBreakdown, tld) ? tld : 'other'] += count;
    keywords.push({
      keyword: bucket.keyword,
      score,
      salesCount: bucket.currentSales,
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

function emptyResult(query) {
  return {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    query,
    keywords: [],
    meta: { windowDays: query.days, currentWindow: null, priorWindow: null, latestIndexedDay: null, indexedRowsInWindow: 0, excludedLowQualityTldRows: 0, coverage: 'partial', availableHistoryDays: 0, indexVersion: SEARCH_VERSION },
  };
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

module.exports = { SCHEMA, QueryError, LOW_QUALITY_TLDS, normalizeQuery, keepWord, readSaleWatchTrends, registerSaleWatchTrendRoutes };
