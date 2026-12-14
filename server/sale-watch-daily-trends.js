'use strict';

// Pure in-memory reverse-engineering rollup over the Sale Watch daily snapshot.
// Surfaces breakout segmented words, prefix/suffix roots ([Word]+Root formulas),
// semantic themes, and recent hand-registrations that already converted into
// real end-user aftermarket sales — zero DB reads, sub-20ms per request.

const TRENDS_SCHEMA = 'domainscout.sale-watch-daily-trends/v1';
const VALID_TAPES = new Set(['aftermarket', 'builder', 'all']);
const SHORT_SIGNAL_WORDS = new Set(['ai', 'ml', 'ev', 'vr', 'ar', 'xr', '3d', 'os', 'db', 'io', 'go', 'ui', 'ux']);
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'your', 'you', 'our', 'this', 'that',
  'are', 'was', 'get', 'got', 'its', 'all', 'any', 'one', 'two', 'new', 'now',
  'best', 'top', 'free', 'how', 'why', 'who', 'what', 'not', 'out', 'off',
  'into', 'onto', 'over', 'under', 'very', 'just', 'more', 'most', 'some',
  'such', 'than', 'then', 'they', 'them', 'their', 'here', 'there', 'where',
  'when', 'will', 'can', 'has', 'have', 'had', 'per', 'via', 'inc', 'llc',
  'ltd', 'www', 'com', 'net', 'org',
]);

function keepWord(word) {
  if (typeof word !== 'string') return false;
  const w = word.trim().toLowerCase();
  if (!w || !/^[a-z0-9]+$/.test(w) || /^\d+$/.test(w)) return false;
  if (STOP_WORDS.has(w)) return false;
  return w.length >= 3 || SHORT_SIGNAL_WORDS.has(w);
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(s)) return true;
  if (['0', 'false', 'no'].includes(s)) return false;
  return null;
}

function parseIntInRange(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!/^\d+$/.test(String(value).trim())) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function normalizeTrendsQuery(raw = {}, ErrorCtor = Error) {
  const tape = String(raw.tape || 'aftermarket').trim().toLowerCase();
  if (!VALID_TAPES.has(tape)) throw new ErrorCtor('tape: must be aftermarket, builder, or all');
  const soldOnly = parseBool(raw.soldOnly, true);
  if (soldOnly === null) throw new ErrorCtor('soldOnly: must be 1/0 or true/false');
  const tldRaw = String(raw.tld || '').trim().toLowerCase().replace(/^\./, '');
  if (tldRaw && !/^[a-z0-9-]{2,24}$/.test(tldRaw)) throw new ErrorCtor('tld: must be a bare extension like com or ai');
  const recentRegYears = parseIntInRange(raw.recentRegYears, 1, 15, 3);
  if (recentRegYears === null) throw new ErrorCtor('recentRegYears: must be an integer from 1 to 15');
  const limit = parseIntInRange(raw.limit, 1, 100, 30);
  if (limit === null) throw new ErrorCtor('limit: must be an integer from 1 to 100');
  const minCount = parseIntInRange(raw.minCount, 1, 20, 2);
  if (minCount === null) throw new ErrorCtor('minCount: must be an integer from 1 to 20');
  const theme = String(raw.theme || '').trim().toLowerCase();
  if (theme && !/^[a-z0-9-]{2,32}$/.test(theme)) throw new ErrorCtor('theme: must be a theme token like ai, developer, or security');
  return { tape, soldOnly, tld: tldRaw || '', theme, recentRegYears, limit, minCount };
}

function shapeExample(row) {
  const d = row.derived || {};
  const title = String(row.buyerTitle || d.buyerTitle || row.siteTitle || '').trim();
  const siteText = String(row.siteText || '').replace(/\s+/g, ' ').trim();
  return {
    domain: row.domain,
    reportDate: row.reportDate || null,
    registeredDate: d.registeredDate || null,
    venue: d.venue || null,
    soldReason: d.soldReason || d.leadReason || null,
    otherExtensions: Number.isFinite(d.otherExtensions) ? d.otherExtensions : null,
    words: Array.isArray(d.words) ? d.words : [],
    buyerTitle: title ? title.slice(0, 120) : null,
    siteText: siteText ? siteText.slice(0, 180) : null,
  };
}

function addBucket(map, key, meta) {
  let b = map.get(key);
  if (!b) {
    b = { key, sales: 0, builtCount: 0, recentHandRegs: 0, extSum: 0, extCount: 0, venues: new Set(), examples: [] };
    map.set(key, b);
  }
  b.sales++;
  if (meta.built) b.builtCount++;
  if (meta.recentHandReg) b.recentHandRegs++;
  if (Number.isFinite(meta.ext)) { b.extSum += meta.ext; b.extCount++; }
  if (meta.venue) b.venues.add(meta.venue);
  b.examples.push({ score: (meta.built ? 4 : 0) + (meta.recentHandReg ? 2 : 0) + (Number.isFinite(meta.ext) ? Math.min(meta.ext, 20) * 0.05 : 0), item: meta.example });
}

function finalizeBuckets(map, labelKey, limit, minCount) {
  return [...map.values()]
    .filter(b => b.sales >= minCount)
    .sort((a, b) =>
      (b.sales - a.sales)
      || (b.builtCount - a.builtCount)
      || (b.recentHandRegs - a.recentHandRegs)
      || ((b.extCount ? b.extSum / b.extCount : 0) - (a.extCount ? a.extSum / a.extCount : 0))
      || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map(b => ({
      [labelKey]: b.key,
      sales: b.sales,
      builtCount: b.builtCount,
      recentHandRegs: b.recentHandRegs,
      avgOtherExtensions: b.extCount ? Math.round((b.extSum / b.extCount) * 10) / 10 : null,
      venues: [...b.venues].sort().slice(0, 6),
      examples: b.examples
        .sort((x, y) => (y.score - x.score) || String(y.item.reportDate || '').localeCompare(String(x.item.reportDate || '')))
        .slice(0, 4)
        .map(x => x.item),
    }));
}

function summarizeDailyTrends(snapshot, rawQuery = {}, { ErrorCtor = Error, now = Date.now } = {}) {
  const query = normalizeTrendsQuery(rawQuery, ErrorCtor);
  const rows = Array.isArray(snapshot && snapshot.rows) ? snapshot.rows : [];
  const refYear = new Date(Date.parse(snapshot && snapshot.to ? snapshot.to + 'T12:00:00Z' : '') || now()).getUTCFullYear();
  const minRecentYear = refYear - query.recentRegYears;

  const words = new Map();
  const suffixes = new Map();
  const prefixes = new Map();
  const themes = new Map();
  const venues = new Map();
  const extensions = new Map();
  const days = new Set();
  const recentHandRegSales = [];

  let matchedRows = 0;
  let builtRows = 0;
  let recentHandRegRows = 0;

  for (const row of rows) {
    if (!row || !row.domain) continue;
    const d = row.derived || {};
    const s = row.search || {};
    if (s.junk || (Number.isFinite(s.kit) && s.kit > 0)) continue;
    const rowTape = d.tape || 'noise';
    if (query.tape !== 'all' && rowTape !== query.tape) continue;
    if (query.soldOnly ? !d.sold : (!d.sold && !d.lead)) continue;
    const ext = String(d.extension || row.domain.split('.').pop() || '').toLowerCase();
    if (query.tld && ext !== query.tld) continue;
    const rowThemes = typeof s.theme === 'string' ? s.theme.split(/\s+/).map(t => t.trim().toLowerCase()).filter(Boolean) : [];
    if (query.theme && !rowThemes.includes(query.theme)) continue;

    matchedRows++;
    if (row.reportDate) days.add(row.reportDate);
    if (d.venue) venues.set(d.venue, (venues.get(d.venue) || 0) + 1);
    if (ext) extensions.set(ext, (extensions.get(ext) || 0) + 1);

    const title = String(row.buyerTitle || d.buyerTitle || row.siteTitle || '').trim();
    const built = Boolean(title) || d.homepageState === 'live site';
    if (built) builtRows++;

    const regYear = Number.isFinite(d.registeredYear) ? d.registeredYear
      : (typeof d.registeredDate === 'string' && /^\d{4}/.test(d.registeredDate) ? Number(d.registeredDate.slice(0, 4)) : null);
    const recentHandReg = Number.isFinite(regYear) && regYear >= minRecentYear;
    if (recentHandReg) recentHandRegRows++;

    const example = shapeExample(row);
    const meta = { built, recentHandReg, ext: Number.isFinite(d.otherExtensions) ? d.otherExtensions : null, venue: d.venue || null, example };

    const segs = Array.isArray(d.words) ? d.words.map(w => String(w || '').trim().toLowerCase()).filter(Boolean) : [];
    const seenWords = new Set();
    for (const w of segs) {
      if (!keepWord(w) || seenWords.has(w)) continue;
      seenWords.add(w);
      addBucket(words, w, meta);
    }
    if (segs.length >= 2) {
      const first = segs[0];
      const last = segs[segs.length - 1];
      if (keepWord(first)) addBucket(prefixes, first, meta);
      if (keepWord(last)) addBucket(suffixes, last, meta);
    }

    const themeTokens = typeof s.theme === 'string' ? s.theme.split(/\s+/).map(t => t.trim().toLowerCase()).filter(Boolean) : [];
    const seenThemes = new Set();
    for (const t of themeTokens) {
      if (t === 'aigeneral' || seenThemes.has(t)) continue;
      seenThemes.add(t);
      addBucket(themes, t, meta);
    }

    if (recentHandReg && built) {
      const ageYears = Number.isFinite(regYear) ? Math.max(0, refYear - regYear) : null;
      recentHandRegSales.push({ ...example, ageYears });
    }
  }

  recentHandRegSales.sort((a, b) =>
    String(b.reportDate || '').localeCompare(String(a.reportDate || ''))
    || ((b.otherExtensions || 0) - (a.otherExtensions || 0))
    || a.domain.localeCompare(b.domain));

  const topCountMap = (m, keyName, max = 12) => [...m.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([k, count]) => ({ [keyName]: k, count }));

  return {
    schema: TRENDS_SCHEMA,
    from: snapshot ? snapshot.from : null,
    to: snapshot ? snapshot.to : null,
    query: { ...query, minRecentYear },
    totals: {
      scannedRows: rows.length,
      matchedRows,
      builtRows,
      recentHandRegRows,
      distinctDays: days.size,
      venues: topCountMap(venues, 'venue', 12),
      extensions: topCountMap(extensions, 'extension', 12),
    },
    topWords: finalizeBuckets(words, 'word', query.limit, query.minCount),
    topSuffixes: finalizeBuckets(suffixes, 'suffix', query.limit, query.minCount),
    topPrefixes: finalizeBuckets(prefixes, 'prefix', query.limit, query.minCount),
    topThemes: finalizeBuckets(themes, 'theme', Math.min(query.limit, 25), query.minCount),
    recentHandRegSales: recentHandRegSales.slice(0, Math.min(query.limit, 40)),
  };
}

module.exports = { TRENDS_SCHEMA, normalizeTrendsQuery, summarizeDailyTrends };
