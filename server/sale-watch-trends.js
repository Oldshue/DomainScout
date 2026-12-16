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
const SUMMARY_TABLE = 'sale_watch_trend_summary';
const SUMMARY_META_KEY = 'sale_watch_trend_summary';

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

function summaryMeta(db) {
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(SUMMARY_TABLE);
    if (!exists) return null;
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
  const countExpr = query.scope === 'built' ? `SUM(${currentBuilt})` : `SUM(${currentSales})`;
  const priorExpr = query.scope === 'built' ? `SUM(${priorBuilt})` : `SUM(${priorSales})`;
  const orderExpr = query.sort === 'count' ? 'currentCount DESC'
    : query.sort === 'built' ? 'builtCount DESC'
      : query.sort === 'lift' ? '(priorCount = 0) DESC, (1.0 * currentCount / NULLIF(priorCount, 0)) DESC'
        : `(currentCount + builtCount * 1.5 + CASE WHEN priorCount = 0 THEN MIN(currentCount, 4) * 1.25 ELSE MAX(0, MIN(4, 1.0 * currentCount / priorCount - 1)) * 1.25 END) DESC`;
  const rows = db.prepare(`SELECT keyword,
      SUM(${currentSales}) salesCount, SUM(${currentBuilt}) builtCount,
      ${countExpr} currentCount, ${priorExpr} priorCount
    FROM ${SUMMARY_TABLE}
    WHERE generation = @generation AND (@tld = '' OR tld = @tld)
      AND (@q = '' OR keyword LIKE @like)
    GROUP BY keyword HAVING currentCount > 0
    ORDER BY ${orderExpr}, currentCount DESC, builtCount DESC, keyword
    LIMIT @limit`).all({ generation: meta.generation, tld: query.tld, q: query.q, like: `%${query.q}%`, limit: query.limit });
  const keywords = [];
  for (const row of rows) {
    const liftRatio = liftFor(row.currentCount, row.priorCount);
    const liftBoost = row.priorCount === 0 ? Math.min(row.currentCount, 4) : Math.max(0, Math.min(4, liftRatio - 1));
    keywords.push({
      keyword: row.keyword,
      score: Math.round((row.currentCount + row.builtCount * 1.5 + liftBoost * 1.25) * 100) / 100,
      salesCount: row.salesCount,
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
    const detail = db.prepare(`SELECT keyword, tld, ${query.scope === 'built' ? currentBuilt : currentSales} n, examples, built_examples
      FROM ${SUMMARY_TABLE} WHERE generation = ? AND keyword IN (${placeholders}) AND (? = '' OR tld = ?)`)
      .all(meta.generation, ...selected.map(row => row.keyword), query.tld, query.tld);
    const byKeyword = new Map(selected.map(row => [row.keyword, row]));
    for (const part of detail) {
      const row = byKeyword.get(part.keyword);
      const tldKey = Object.hasOwn(row.tldBreakdown, part.tld) ? part.tld : 'other';
      row.tldBreakdown[tldKey] += Number(part.n || 0);
      let examples = [];
      try { examples = JSON.parse(query.scope === 'built' ? part.built_examples : part.examples) || []; } catch (_) { /* empty */ }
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
    examples TEXT, built_examples TEXT,
    PRIMARY KEY (generation, keyword, tld)
  ) WITHOUT ROWID`);
  const revision = db.prepare('SELECT MAX(report_day) latestDay FROM sale_watch_search_docs').get();
  if (!revision.latestDay) return { indexed: 0, examined: 0, exhausted: false, summary: false };
  const latestDay = revision.latestDay;
  const priorFrom = dayOffset(latestDay, -59);
  const coverage = db.prepare(`SELECT COUNT(*) totalRows, MIN(report_day) oldestDay
    FROM sale_watch_search_docs WHERE report_day BETWEEN @from AND @to`)
    .get({ from: priorFrom, to: latestDay });
  const select = db.prepare(`SELECT domain, name, label_words, site, theme, report_day, tld,
      site_class, buyer_use, destination_url, destination_title, junk, kit, expiry_origin
    FROM sale_watch_search_docs INDEXED BY idx_sale_watch_search_docs_census
    WHERE report_day BETWEEN @from AND @to
      AND (report_day, domain) < (@day, @domain)
    ORDER BY report_day DESC, domain DESC LIMIT @take`);
  // First pass keeps only compact counters. A unique label token is not a
  // trend; retaining heavyweight example objects for millions of one-offs
  // would defeat the bounded worker contract.
  const counters = new Map();
  const firsts = new Map();
  const repeated = new Set();
  const firstBuiltExamples = new Map();
  const examples = new Map();
  const builtExamples = new Map();
  const addCounts = (counts, age, built) => {
    for (const days of [7, 14, 30]) {
      const base = days === 7 ? 0 : (days === 14 ? 4 : 8);
      if (age < days) {
        counts[base] += 1;
        if (built) counts[base + 2] += 1;
      } else if (age < days * 2) {
        counts[base + 1] += 1;
        if (built) counts[base + 3] += 1;
      }
    }
  };
  let day = '9999-12-31';
  let domain = '\uffff';
  let examined = 0;
  const latestMs = Date.parse(`${latestDay}T00:00:00Z`);
  while (true) {
    const rows = select.all({ from: priorFrom, to: latestDay, day, domain, take: batch });
    for (const row of rows) {
      examined += 1;
      const rowTld = row.tld || String(row.domain || '').split('.').slice(1).join('.');
      if (LOW_QUALITY_TLDS.has(rowTld) || Number(row.kit) !== 0 || Number(row.expiry_origin) !== 0) continue;
      const age = Math.floor((latestMs - Date.parse(`${row.report_day}T00:00:00Z`)) / 86400000);
      const built = isBuilt(row);
      const rawWords = String(row.label_words || row.name || '').split(/\s+/).filter(Boolean);
      const junk = row.junk == null
        ? (row.site_class === 'built' && !row.site && !row.theme)
        : Number(row.junk) !== 0;
      if (junk) continue;
      const words = [...new Set(rawWords.filter(word => keepWord(word, rowTld)))];
      for (const keyword of words) {
        const key = `${keyword}\u0000${rowTld || 'other'}`;
        let counts;
        if (repeated.has(keyword)) {
          counts = counters.get(key);
          if (!counts) { counts = new Uint32Array(12); counters.set(key, counts); }
          addCounts(counts, age, built);
        } else if (firsts.has(keyword)) {
          const [firstTld, encoded] = firsts.get(keyword).split('\u0000');
          const firstCode = Number(encoded);
          const firstKey = `${keyword}\u0000${firstTld}`;
          let firstCounts = counters.get(firstKey);
          if (!firstCounts) { firstCounts = new Uint32Array(12); counters.set(firstKey, firstCounts); }
          addCounts(firstCounts, firstCode & 63, (firstCode & 64) !== 0);
          counts = counters.get(key);
          if (!counts) { counts = new Uint32Array(12); counters.set(key, counts); }
          addCounts(counts, age, built);
          firsts.delete(keyword);
          repeated.add(keyword);
          if (firstBuiltExamples.has(keyword)) builtExamples.set(firstKey, [firstBuiltExamples.get(keyword)]);
        } else {
          firsts.set(keyword, `${rowTld || 'other'}\u0000${age | (built ? 64 : 0)}`);
          if (built && age < 30) firstBuiltExamples.set(keyword, { domain: row.domain, day: row.report_day, tld: rowTld, siteClass: row.site_class || null, built, destinationUrl: /^https?:\/\//i.test(String(row.destination_url || '')) ? row.destination_url : `https://${row.domain}/`, destinationTitle: row.destination_title || null });
        }
        if (repeated.has(keyword) && age < 30) {
          const example = { domain: row.domain, day: row.report_day, tld: rowTld, siteClass: row.site_class || null, built, destinationUrl: /^https?:\/\//i.test(String(row.destination_url || '')) ? row.destination_url : `https://${row.domain}/`, destinationTitle: row.destination_title || null };
          let list = examples.get(key);
          if (!list) { list = []; examples.set(key, list); }
          if (list.length < 5) list.push(example);
          if (built) {
            let builtList = builtExamples.get(key);
            if (!builtList) { builtList = []; builtExamples.set(key, builtList); }
            if (builtList.length < 5) builtList.push(example);
          }
        }
      }
    }
    if (rows.length < batch) break;
    const last = rows[rows.length - 1];
    day = last.report_day;
    domain = last.domain;
    if (onProgress && examined % 10000 < batch) onProgress({ phase: 'trend summary', indexed: repeated.size, examined });
    await new Promise(resolve => setImmediate(resolve));
  }
  const admitted = new Map();
  const keywordCurrent = new Map();
  for (const [key, counts] of counters) {
    const keyword = key.slice(0, key.lastIndexOf('\u0000'));
    keywordCurrent.set(keyword, (keywordCurrent.get(keyword) || 0) + counts[8]);
  }
  for (const [key, counts] of counters) {
    const keyword = key.slice(0, key.lastIndexOf('\u0000'));
    if ((keywordCurrent.get(keyword) || 0) >= 2) admitted.set(key, {
      counts,
      examples: examples.get(key) || builtExamples.get(key) || [],
      builtExamples: builtExamples.get(key) || [],
    });
  }
  counters.clear();
  const generation = `${SEARCH_VERSION}:${latestDay}:${Date.now()}`;
  const insert = db.prepare(`INSERT INTO ${SUMMARY_TABLE} VALUES
    (@generation,@keyword,@tld,@current7,@prior7,@current7_built,@prior7_built,
     @current14,@prior14,@current14_built,@prior14_built,
     @current30,@prior30,@current30_built,@prior30_built,@examples,@builtExamples)`);
  const write = db.transaction(rows => {
    for (const row of rows) insert.run({ ...row, generation, examples: JSON.stringify(row.examples), builtExamples: JSON.stringify(row.builtExamples) });
    if (onBatch) onBatch(db);
  });
  const values = [];
  for (const [key, bucket] of admitted) {
    const split = key.lastIndexOf('\u0000');
    const c = bucket.counts;
    values.push({ keyword: key.slice(0, split), tld: key.slice(split + 1), current7: c[0], prior7: c[1], current7_built: c[2], prior7_built: c[3], current14: c[4], prior14: c[5], current14_built: c[6], prior14_built: c[7], current30: c[8], prior30: c[9], current30_built: c[10], prior30_built: c[11], examples: bucket.examples, builtExamples: bucket.builtExamples });
  }
  for (let offset = 0; offset < values.length; offset += 1000) {
    write(values.slice(offset, offset + 1000));
    await new Promise(resolve => setImmediate(resolve));
  }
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
  return { indexed: values.length, examined, exhausted: true, summary: true, generation };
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

module.exports = { SCHEMA, QueryError, LOW_QUALITY_TLDS, normalizeQuery, keepWord, readSaleWatchTrends, rebuildTrendSummary, registerSaleWatchTrendRoutes };
