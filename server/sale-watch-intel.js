'use strict';

/**
 * Sale Watch Intelligence Views:
 *   1. My Thesis Scoreboard (`readThesisScoreboard`):
 *      Tracks user-pinned emergent keywords (e.g. robotics, compute, agent,
 *      autonomous, humanoid, inference) with 7d/30d/90d sold velocity,
 *      12-week sparkline, lift vs prior weekly baseline, active for-sale
 *      supply + annualized Sell-Through Rate (STR %), and latest .com/.ai
 *      sold examples.
 *   2. Emergent Keywords Radar (`readEmergentKeywords`):
 *      Breakout keywords accelerating in the last 7d/14d vs prior 28d/60d
 *      baseline, stripped of evergreen generic/SMB stop words.
 *   3. Top Sales (`readTopSales`):
 *      Highest-signal .com + .ai end-user sales ranked by name caliber
 *      (1-word dictionary, short <=6L, clean 2-word), buyer stack
 *      (Enterprise MarkMonitor/CSC, Tech Stack Vercel/Route53/GCP/Fastly),
 *      seller tier (Make Offer, Atom Premium, Spaceship SellerHub), and
 *      thesis-term matches, while demoting local-SMB/geo-service noise.
 *
 * Every ledger read uses either sale_watch_ledger_words, FTS5
 * sale_watch_ledger_names, or primary-key day/verdict ranges — sub-50ms.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_THESIS_TERMS = Object.freeze([
  'robotics',
  'robot',
  'compute',
  'agent',
  'agents',
  'autonomous',
  'humanoid',
  'inference',
  'sovereign',
  'quantum',
  'voice',
]);

// Same primary-key layout as server/sale-watch-ledger.js:
// id = ((dayn * 8 + verdict) * 128 + min(len, 127)) * 2^28 + hash28(domain)
const BUCKET_SPAN = 128 * (2 ** 28);
const bucketLo = (dayn, verdict) => (dayn * 8 + verdict) * BUCKET_SPAN;
const EPOCH_MS = Date.UTC(2000, 0, 1);
const DAY_MS = 86400000;
const daynToIso = dayn => new Date(EPOCH_MS + dayn * DAY_MS).toISOString().slice(0, 10);

// Evergreen / generic / SMB words suppressed in Emergent breakout ranking.
const EVERGREEN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'your', 'you', 'our', 'this', 'that', 'all', 'one', 'two', 'new', 'now',
  'best', 'top', 'free', 'pro', 'plus', 'max', 'net', 'web', 'com', 'org', 'app', 'inc', 'llc', 'ltd', 'usa',
  'home', 'house', 'group', 'services', 'service', 'solutions', 'solution', 'online', 'digital', 'media',
  'studio', 'studios', 'world', 'global', 'shop', 'store', 'market', 'auto', 'real', 'estate', 'law', 'legal',
  'health', 'care', 'design', 'designs', 'consulting', 'consultants', 'marketing', 'travel', 'travels', 'tours',
  'food', 'club', 'life', 'live', 'city', 'local', 'dental', 'roofing', 'plumbing', 'pizza', 'pizzeria', 'hotel',
  'news', 'blog', 'book', 'books', 'mail', 'pay', 'bank', 'tech', 'smart', 'fast', 'easy', 'direct', 'express',
  'center', 'centre', 'works', 'team', 'partners', 'capital', 'ventures', 'holdings', 'management', 'systems',
  'company', 'corp', 'business', 'brand', 'brands', 'shop', 'store', 'supply', 'parts', 'repair', 'cleaning',
  'rentals', 'rental', 'sales', 'deals', 'events', 'event', 'fitness', 'beauty', 'fashion', 'style', 'art',
  'music', 'photo', 'video', 'games', 'game', 'sport', 'sports', 'club', 'coffee', 'cafe', 'bar', 'grill',
  'kitchen', 'garden', 'green', 'blue', 'red', 'black', 'white', 'gold', 'silver', 'star', 'sun', 'sky', 'peak',
  'prime', 'first', 'next', 'open', 'core', 'hub', 'lab', 'labs', 'box', 'way', 'spot', 'zone', 'link', 'line',
  'point', 'base', 'path', 'edge', 'grid', 'flow', 'wave', 'spark', 'pulse', 'shift', 'scale', 'stack', 'craft',
  'north', 'south', 'east', 'west', 'texas', 'florida', 'california', 'miami', 'dallas', 'austin', 'nyc',
  'london', 'paris', 'tokyo', 'dubai', 'india', 'canada', 'uk', 'us', 'eu', 'de', 'fr',
  'ohio', 'boston', 'chicago', 'seattle', 'denver', 'atlanta', 'phoenix', 'vegas', 'houston', 'virginia',
  'michigan', 'georgia', 'arizona', 'colorado', 'oregon', 'utah', 'nevada', 'jersey', 'york', 'carolina',
  'special', 'master', 'super', 'ultra', 'mega', 'loaded', 'extra', 'bonus', 'promo', 'exclusive', 'vip',
  'ish', 'tea', 'scrap', 'dewi', 'slot', 'casino', 'bet', 'poker', 'toto', 'gacor', 'judi',
]);

// Local-SMB / geo-service noise terms penalized in Top Sales ranking.
const SMB_NOISE_WORDS = new Set([
  'plumbing', 'plumber', 'roofing', 'roofer', 'heating', 'cooling', 'hvac', 'mechanics', 'mechanic', 'towing',
  'locksmith', 'pizzeria', 'pizza', 'lawyer', 'lawyers', 'attorney', 'attorneys', 'realestate', 'realtor',
  'realtors', 'rentals', 'rental', 'cleaning', 'cleaners', 'landscaping', 'handyman', 'dentist', 'dental',
  'chiropractic', 'chiropractor', 'insurance', 'mortgage', 'loans', 'clinic', 'salon', 'restaurant', 'tours',
  'travels', 'travel', 'church', 'ministries', 'ministry', 'movers', 'moving', 'pest', 'septic', 'gutter',
  'gutters', 'paving', 'fencing', 'flooring', 'painting', 'painters', 'remodeling', 'restoration', 'construction',
  'builders', 'contracting', 'contractor', 'contractors', 'electrician', 'electric', 'auto', 'autoglass',
  'bodyshop', 'carwash', 'detailing', 'bailbonds', 'injury', 'divorce', 'accounting', 'bookkeeping', 'tax',
  'catering', 'bakery', 'florist', 'vet', 'veterinary', 'kennel', 'daycare', 'preschool', 'tutoring', 'wedding',
]);

const ENTERPRISE_DEST_RE = /\b(?:markmonitor|csc|safenames|com laude|brandshield|corp)\b/i;
const TECH_STACK_DEST_RE = /\b(?:vercel|route 53|aws|google cloud|fastly|netlify|framer|ns1|digitalocean|linode|akamai|hetzner|render|fly\.io|heroku|dnsimple|ultradns)\b/i;
const SMB_BUILDER_DEST_RE = /\b(?:wix|squarespace|weebly|godaddy website|hostinger|bluehost|hostgator|siteground|dreamhost)\b/i;

let _dictionary = null;
function loadDictionary() {
  if (_dictionary) return _dictionary;
  _dictionary = new Set();
  try {
    const file = path.join(__dirname, 'assets', 'english-words.txt');
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const w = line.trim().toLowerCase();
      if (w && w.length >= 2 && /^[a-z]+$/.test(w)) _dictionary.add(w);
    }
  } catch { /* fallback to empty set */ }
  return _dictionary;
}

function normalizeTld(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/^\./, '');
  return /^[a-z0-9-]{2,24}$/.test(clean) ? clean : '';
}

function loadListingSaleVenueMap(listingDbPath, sinceMs) {
  const out = new Map();
  if (!listingDbPath || !fs.existsSync(listingDbPath)) return out;
  let ldb = null;
  try {
    const Database = require('better-sqlite3');
    ldb = new Database(listingDbPath, { readonly: true, fileMustExist: true });
    ldb.pragma('busy_timeout = 3000');
    const rows = ldb.prepare(
      'SELECT domain, evidence_json FROM sale_watch_listing_sales WHERE found_at >= ?'
    ).all(sinceMs);
    for (const r of rows) {
      try {
        const ev = JSON.parse(r.evidence_json || '{}');
        out.set(String(r.domain || '').toLowerCase(), {
          lane: ev.lane || null,
          listedCode: ev.listed && ev.listed.code ? ev.listed.code : null,
        });
      } catch { /* ignore malformed json */ }
    }
  } catch { /* listing db optional */ }
  finally {
    if (ldb) { try { ldb.close(); } catch { /* ignore */ } }
  }
  return out;
}

function normalizeThesisWord(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return /^[a-z0-9]{2,32}$/.test(clean) ? clean : null;
}

function thesisTermsFile(dataDir) {
  return path.join(dataDir || process.env.DOMAINSCOUT_DATA_DIR || '/data', 'sale-watch-thesis-terms.json');
}

function readThesisTerms(dataDir) {
  const file = thesisTermsFile(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed) && parsed.length) {
      const clean = [...new Set(parsed.map(normalizeThesisWord).filter(Boolean))];
      if (clean.length) return clean;
    }
  } catch { /* use defaults */ }
  return [...DEFAULT_THESIS_TERMS];
}

function writeThesisTerms(dataDir, terms) {
  const clean = [...new Set((Array.isArray(terms) ? terms : []).map(normalizeThesisWord).filter(Boolean))].slice(0, 60);
  const file = thesisTermsFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return clean;
}

// 6-hour in-memory cache for active listing supply counts per (tldScope, word).
const SUPPLY_CACHE_TTL_MS = 6 * 3600000;
const supplyCache = new Map();

function computeListingSupplyMap(listingDbPath, terms, tld = '') {
  const cleanTerms = [...new Set(terms.map(normalizeThesisWord).filter(Boolean))];
  const out = Object.create(null);
  if (!cleanTerms.length || !listingDbPath || !fs.existsSync(listingDbPath)) return out;
  const now = Date.now();
  const missing = [];
  for (const term of cleanTerms) {
    const key = `${tld || 'all'}:${term}`;
    const hit = supplyCache.get(key);
    if (hit && now - hit.at < SUPPLY_CACHE_TTL_MS) out[term] = hit.count;
    else { out[term] = 0; missing.push(term); }
  }
  if (!missing.length) return out;

  // One fast streaming pass across active listed domains in sale_watch_listing.db
  // counts supply for ALL missing thesis terms at once (cached 6h).
  let ldb = null;
  try {
    const Database = require('better-sqlite3');
    ldb = new Database(listingDbPath, { readonly: true, fileMustExist: true });
    ldb.pragma('busy_timeout = 5000');
    const tldSuffix = tld ? `.${tld}` : null;
    const matchers = missing.map(term => ({ term, needle: term }));

    const scanTable = (sql) => {
      try {
        const stmt = ldb.prepare(sql);
        for (const row of stmt.iterate()) {
          const d = row.domain;
          if (!d) continue;
          if (tldSuffix) { if (!d.endsWith(tldSuffix)) continue; }
          else if (!d.endsWith('.com') && !d.endsWith('.ai')) continue;
          const label = d.slice(0, d.lastIndexOf('.'));
          for (let i = 0; i < matchers.length; i += 1) {
            if (label.includes(matchers[i].needle)) out[matchers[i].term] += 1;
          }
        }
      } catch { /* table may not exist yet */ }
    };

    // Active Afternic/Dan listings (state 1 = Buy Now, 2 = Make Offer).
    scanTable('SELECT domain FROM sale_watch_listing_sweep WHERE state IN (1, 2)');
    // Active Spaceship SellerHub + Atom Premium listings (state 1 = Listed).
    scanTable('SELECT domain FROM sale_watch_market_sweep WHERE state = 1');

    for (const term of missing) {
      supplyCache.set(`${tld || 'all'}:${term}`, { at: now, count: out[term] });
    }
  } catch {
    for (const term of missing) out[term] = null;
  } finally {
    if (ldb) { try { ldb.close(); } catch { /* ignore */ } }
  }
  return out;
}

function ftsExamplesForWord(db, word, { tld = '', maxDayn = null, limit = 6 } = {}) {
  try {
    const tldFilter = tld
      ? `AND l.domain LIKE '%.${tld}'`
      : "AND (l.domain LIKE '%.com' OR l.domain LIKE '%.ai')";
    const rows = db.prepare(`
      SELECT l.domain, l.dayn, l.cls, l.dest, l.words
      FROM sale_watch_ledger_names f
      JOIN sale_watch_ledger l ON l.id = f.rowid
      WHERE sale_watch_ledger_names MATCH ?
        AND l.verdict = 0
        ${tldFilter}
      ORDER BY l.dayn DESC, l.id DESC
      LIMIT ?
    `).all(`"${word}"`, limit * 4);
    // Prefer non-SMB/non-realestate examples first while keeping full accuracy.
    const scored = rows.map(r => {
      const ws = String(r.words || '').split(/\s+/).filter(Boolean);
      const isNoise = ws.some(w => SMB_NOISE_WORDS.has(w) || (word.startsWith('agent') && (w === 'realestate' || w === 'real' || w === 'estate' || w === 'travel' || w === 'insurance')));
      return { ...r, _noise: isNoise ? 1 : 0 };
    });
    scored.sort((a, b) => a._noise - b._noise || b.dayn - a.dayn);
    const seen = new Set();
    const out = [];
    for (const r of scored) {
      if (seen.has(r.domain)) continue;
      seen.add(r.domain);
      out.push({
        domain: r.domain,
        day: daynToIso(r.dayn),
        dest: r.dest || null,
        listingClosed: r.cls === 13,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 1. My Thesis Scoreboard: 7d / 30d / 90d sales, 12-week sparkline, lift,
 *    active for-sale listing supply + annualized STR %, and latest .com/.ai
 *    sold examples for every tracked thesis term.
 */
function readThesisScoreboard(db, params = {}) {
  const tld = normalizeTld(params.tld);
  const terms = Array.isArray(params.terms) && params.terms.length
    ? [...new Set(params.terms.map(normalizeThesisWord).filter(Boolean))]
    : readThesisTerms(params.dataDir);
  const maxRow = db.prepare('SELECT MAX(dayn) AS m FROM sale_watch_ledger_words').get();
  const maxDayn = Number(maxRow && maxRow.m);
  if (!Number.isFinite(maxDayn) || !terms.length) {
    return { schema: 'domainscout.sale-watch-thesis/v1', latestDay: null, tld: tld || 'com,ai', terms: [] };
  }

  const listingDbPath = params.listingDbPath || (db.name && db.name !== ':memory:' ? path.join(path.dirname(db.name), 'sale_watch_listing.db') : null);
  const supplyMap = params.skipSupply ? {} : computeListingSupplyMap(listingDbPath, terms, tld);

  const dayRowsStmt = tld
    ? db.prepare(`
        SELECT l.dayn AS dayn,
               SUM(CASE WHEN l.verdict = 0 THEN 1 ELSE 0 END) AS sold,
               SUM(CASE WHEN l.verdict = 1 THEN 1 ELSE 0 END) AS leads
        FROM sale_watch_ledger_names f
        JOIN sale_watch_ledger l ON l.id = f.rowid
        WHERE sale_watch_ledger_names MATCH ?
          AND l.dayn >= ?
          AND l.domain LIKE '%.${tld}'
        GROUP BY l.dayn
        ORDER BY l.dayn ASC
      `)
    : db.prepare('SELECT dayn, n0 AS sold, n1 AS leads FROM sale_watch_ledger_words WHERE word = ? AND dayn >= ? ORDER BY dayn ASC');
  const start90 = maxDayn - 89;
  const start30 = maxDayn - 29;
  const start7 = maxDayn - 6;

  // Build 12 weekly buckets ending at maxDayn (oldest -> newest).
  const weekBuckets = [];
  for (let i = 11; i >= 0; i -= 1) {
    const end = maxDayn - i * 7;
    const start = end - 6;
    weekBuckets.push({ start, end, label: daynToIso(start).slice(5) });
  }

  const items = terms.map(word => {
    const rows = dayRowsStmt.all(tld ? `"${word}"` : word, start90);
    let sold7d = 0;
    let sold30d = 0;
    let sold90d = 0;
    let leads90d = 0;
    const weeks = weekBuckets.map(b => ({ label: b.label, sold: 0 }));

    for (const r of rows) {
      const s = Number(r.sold || 0);
      const l = Number(r.leads || 0);
      sold90d += s;
      leads90d += l;
      if (r.dayn >= start30) sold30d += s;
      if (r.dayn >= start7) sold7d += s;
      const wIdx = Math.floor((maxDayn - r.dayn) / 7);
      if (wIdx >= 0 && wIdx < 12) weeks[11 - wIdx].sold += s;
    }

    const prior83 = Math.max(0, sold90d - sold7d);
    const priorWeeklyAvg = prior83 / (83 / 7);
    const liftRatio = priorWeeklyAvg > 0
      ? Number((sold7d / priorWeeklyAvg).toFixed(2))
      : (sold7d > 0 ? 9.99 : 0);

    const supply = Number.isFinite(supplyMap[word]) ? supplyMap[word] : null;
    const annualizedStrPct = (supply && supply > 0)
      ? Number(((sold30d * 12 / supply) * 100).toFixed(1))
      : null;

    const examples = ftsExamplesForWord(db, word, { tld, maxDayn, limit: 5 });

    return {
      word,
      sold7d,
      sold30d,
      sold90d,
      leads90d,
      priorWeeklyAvg: Number(priorWeeklyAvg.toFixed(1)),
      liftRatio,
      listedSupply: supply,
      annualizedStrPct,
      weeks,
      examples,
    };
  });

  items.sort((a, b) => b.sold30d - a.sold30d || b.sold7d - a.sold7d || a.word.localeCompare(b.word));

  return {
    schema: 'domainscout.sale-watch-thesis/v1',
    latestDay: daynToIso(maxDayn),
    tld: tld || 'com,ai',
    terms: items,
  };
}

/**
 * 2. Emergent Keywords Radar: surfaces accelerating non-evergreen keywords
 *    over the recent window (7d or 14d) vs the prior baseline (28d/60d).
 */
function readEmergentKeywords(db, params = {}) {
  const recentDays = [7, 14, 30].includes(Number(params.days)) ? Number(params.days) : 7;
  const limit = Math.min(80, Math.max(5, Number(params.limit) || 35));
  const tld = normalizeTld(params.tld);
  const trackedSet = new Set(
    (Array.isArray(params.trackedTerms) ? params.trackedTerms : readThesisTerms(params.dataDir))
      .map(normalizeThesisWord).filter(Boolean)
  );

  const maxRow = db.prepare('SELECT MAX(dayn) AS m FROM sale_watch_ledger_words').get();
  const maxDayn = Number(maxRow && maxRow.m);
  if (!Number.isFinite(maxDayn)) {
    return { schema: 'domainscout.sale-watch-emergent/v1', latestDay: null, recentDays, keywords: [] };
  }

  const recentStart = maxDayn - recentDays + 1;
  const priorDays = recentDays * 4;
  const priorStart = recentStart - priorDays;
  const minRecent = recentDays >= 14 ? 4 : 3;

  const rawRows = db.prepare(`
    SELECT
      word,
      SUM(CASE WHEN dayn >= ? THEN n0 ELSE 0 END) AS recent,
      SUM(CASE WHEN dayn < ? AND dayn >= ? THEN n0 ELSE 0 END) AS prior,
      SUM(CASE WHEN dayn >= ? THEN n1 ELSE 0 END) AS recentLeads,
      COUNT(DISTINCT CASE WHEN dayn >= ? AND n0 > 0 THEN dayn END) AS activeDays,
      MAX(CASE WHEN dayn >= ? THEN n0 ELSE 0 END) AS maxSingleDay
    FROM sale_watch_ledger_words
    WHERE dayn >= ?
    GROUP BY word
    HAVING recent >= ?
  `).all(recentStart, recentStart, priorStart, recentStart, recentStart, recentStart, priorStart, minRecent);

  const minActiveDays = recentDays >= 14 ? 3 : 2;
  const candidates = [];
  for (const r of rawRows) {
    const w = String(r.word || '').toLowerCase();
    if (!w || w.length < 3 || /^\d+$/.test(w)) continue;
    if (EVERGREEN_STOP_WORDS.has(w) || SMB_NOISE_WORDS.has(w)) continue;
    const recent = Number(r.recent || 0);
    const activeDays = Number(r.activeDays || 0);
    const maxSingleDay = Number(r.maxSingleDay || 0);
    // Reject single-day bulk portfolio moves / batch drops.
    if (activeDays < minActiveDays) continue;
    if (recent >= 5 && maxSingleDay / recent > 0.72) continue;
    const prior = Number(r.prior || 0);
    const priorPerWindow = prior / 4;
    const rise = recent - priorPerWindow;
    if (rise <= 0.5) continue;
    const ratio = (recent + 0.5) / (priorPerWindow + 0.5);
    if (ratio < 1.35) continue;
    // Reward breadth across multiple days alongside breakout lift.
    const breadthBoost = 1 + Math.min(activeDays - 1, 5) * 0.12;
    const score = Number((ratio * Math.log2(recent + 1) * (1 + Math.min(rise, 12) / 10) * breadthBoost).toFixed(2));
    candidates.push({
      word: w,
      recent,
      prior,
      priorPerWindow: Number(priorPerWindow.toFixed(1)),
      rise: Number(rise.toFixed(1)),
      ratio: Number(ratio.toFixed(2)),
      activeDays,
      recentLeads: Number(r.recentLeads || 0),
      score,
      tracked: trackedSet.has(w),
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.activeDays - a.activeDays || b.recent - a.recent || a.word.localeCompare(b.word));
  const top = [];
  for (const item of candidates) {
    if (top.length >= limit) break;
    const examples = ftsExamplesForWord(db, item.word, { tld, maxDayn, limit: 4 });
    // Require at least one clean non-digit .com/.ai example so gambling/spam clusters never leak in.
    const cleanExamples = examples.filter(ex => !/\d/.test(ex.domain.split('.')[0]));
    if (!cleanExamples.length) continue;
    top.push({ ...item, examples: cleanExamples });
  }

  return {
    schema: 'domainscout.sale-watch-emergent/v1',
    latestDay: daynToIso(maxDayn),
    recentDays,
    priorDays,
    tld: tld || 'com,ai',
    keywords: top,
  };
}

/**
 * Pure scoring function for one sold .com/.ai domain (used by Top Sales).
 */
function scoreEndUserSale(row, { dictionary, trackedTerms, allowTld = '' }) {
  const domain = String(row.domain || '').toLowerCase();
  const dot = domain.lastIndexOf('.');
  if (dot <= 0) return null;
  const label = domain.slice(0, dot);
  const tld = domain.slice(dot + 1);
  if (allowTld ? tld !== allowTld : (tld !== 'com' && tld !== 'ai')) return null;

  const hasHyphen = label.includes('-');
  const hasDigit = /\d/.test(label);
  const words = String(row.words || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const dest = String(row.dest || '');
  const lane = String(row.lane || '');
  const listedCode = String(row.listedCode || '');

  let score = 0;
  const badges = [];

  const isExactDictWord = !hasHyphen && !hasDigit && label.length >= 3 && dictionary.has(label);
  const isShortClean = !hasHyphen && !hasDigit && label.length <= 6;
  const isCleanTwoWord = !hasHyphen && !hasDigit && words.length === 2 && label.length <= 16 && words.every(w => w.length >= 2 && dictionary.has(w));

  if (isExactDictWord) {
    score += label.length <= 9 ? 42 : 24;
    badges.push({ tag: '1-WORD', tone: 'gold' });
  }
  else if (isShortClean) { score += 28; badges.push({ tag: `${label.length}L SHORT`, tone: 'gold' }); }
  else if (isCleanTwoWord) { score += 14; badges.push({ tag: '2-WORD', tone: 'neutral' }); }

  if (tld === 'ai') { score += 18; badges.push({ tag: '.AI', tone: 'ai' }); }

  if (ENTERPRISE_DEST_RE.test(dest)) { score += 45; badges.push({ tag: 'ENTERPRISE', tone: 'whale' }); }
  else if (TECH_STACK_DEST_RE.test(dest)) { score += 22; badges.push({ tag: dest, tone: 'tech' }); }
  else if (SMB_BUILDER_DEST_RE.test(dest)) { score -= 12; }

  if (lane === 'atom-listing') { score += 24; badges.push({ tag: 'ATOM PREMIUM', tone: 'venue' }); }
  else if (lane === 'spaceship-listing') { score += 14; badges.push({ tag: 'SPACESHIP', tone: 'venue' }); }
  else if (lane === 'afternic-listing' && listedCode === 'TDFS_BINNS2') { score += 18; badges.push({ tag: 'MAKE OFFER', tone: 'venue' }); }
  else if (lane === 'afternic-listing' && listedCode === 'TDFS_BINNS') { score += 8; badges.push({ tag: 'BUY NOW', tone: 'neutral' }); }

  const matchedThesis = words.find(w => trackedTerms.has(w)) || (trackedTerms.has(label) ? label : null);
  if (matchedThesis) { score += 26; badges.push({ tag: matchedThesis.toUpperCase(), tone: 'thesis' }); }

  // Demote local-SMB / geo-service clutter and ugly strings.
  const smbHit = words.some(w => SMB_NOISE_WORDS.has(w));
  if (smbHit) score -= 45;
  if (hasHyphen) score -= 22;
  if (hasDigit) score -= 16;
  if (label.length > 18) score -= 20;
  else if (label.length > 14) score -= 8;
  if (words.length >= 3) score -= 18;

  return {
    domain,
    tld,
    day: row.day || daynToIso(row.dayn),
    score,
    badges,
    dest: dest || null,
    lane: lane || (row.cls === 13 ? 'listing-closed' : 'departure'),
    matchedThesis,
    length: label.length,
  };
}

/**
 * 3. Top Sales: highest-signal .com + .ai end-user sales over the window,
 *    read via contiguous primary-key day/verdict ranges (sub-25ms).
 */
function readTopSales(db, params = {}) {
  const days = [7, 14, 30].includes(Number(params.days)) ? Number(params.days) : 7;
  const limit = Math.min(100, Math.max(10, Number(params.limit) || 50));
  const tld = normalizeTld(params.tld);
  const trackedTerms = new Set(
    (Array.isArray(params.trackedTerms) ? params.trackedTerms : readThesisTerms(params.dataDir))
      .map(normalizeThesisWord).filter(Boolean)
  );

  const maxRow = db.prepare('SELECT MAX(dayn) AS m FROM sale_watch_ledger_days').get();
  const maxDayn = Number(maxRow && maxRow.m);
  if (!Number.isFinite(maxDayn)) {
    return { schema: 'domainscout.sale-watch-top-sales/v1', latestDay: null, days, sales: [] };
  }

  const dictionary = loadDictionary();
  const tldFilter = tld
    ? `AND l.domain LIKE '%.${tld}'`
    : "AND (l.domain LIKE '%.com' OR l.domain LIKE '%.ai')";

  const listingDbPath = params.listingDbPath || (db.name && db.name !== ':memory:' ? path.join(path.dirname(db.name), 'sale_watch_listing.db') : null);
  const sinceMs = Date.now() - (days + 5) * DAY_MS;
  const venueMap = loadListingSaleVenueMap(listingDbPath, sinceMs);

  const hasLocalListingSales = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sale_watch_listing_sales'").get());
  const rangeSql = hasLocalListingSales
    ? `SELECT l.domain, l.dayn, l.cls, l.dest, l.words,
              json_extract(s.evidence_json, '$.lane') AS lane,
              json_extract(s.evidence_json, '$.listed.code') AS listedCode
       FROM sale_watch_ledger l
       LEFT JOIN sale_watch_listing_sales s ON s.domain = l.domain
       WHERE l.id >= ? AND l.id < ? ${tldFilter}`
    : `SELECT l.domain, l.dayn, l.cls, l.dest, l.words, NULL AS lane, NULL AS listedCode
       FROM sale_watch_ledger l
       WHERE l.id >= ? AND l.id < ? ${tldFilter}`;
  const rangeStmt = db.prepare(rangeSql);

  const seen = new Set();
  const scored = [];
  let examined = 0;

  for (let d = maxDayn; d >= maxDayn - days + 1; d -= 1) {
    const lo = bucketLo(d, 0);
    const hi = bucketLo(d, 1);
    for (const row of rangeStmt.iterate(lo, hi)) {
      examined += 1;
      const domLower = String(row.domain || '').toLowerCase();
      if (seen.has(domLower)) continue;
      seen.add(domLower);
      const venue = venueMap.get(domLower);
      const enriched = venue ? { ...row, lane: row.lane || venue.lane, listedCode: row.listedCode || venue.listedCode } : row;
      const s = scoreEndUserSale(enriched, { dictionary, trackedTerms, allowTld: tld });
      if (s && s.score >= 12) scored.push(s);
    }
  }

  scored.sort((a, b) => b.score - a.score || b.day.localeCompare(a.day) || a.length - b.length);

  return {
    schema: 'domainscout.sale-watch-top-sales/v1',
    latestDay: daynToIso(maxDayn),
    days,
    tld: tld || 'com,ai',
    examined,
    sales: scored.slice(0, limit),
  };
}

function sendIntelError(res, err) {
  const status = (err && (err.statusCode === 503 || err.code === 'SALE_WATCH_MIGRATION_PENDING')) ? 503 : 500;
  if (status === 503 && typeof res.set === 'function') res.set('Retry-After', '3');
  return res.status(status).json({ error: String(err && err.message || err) });
}

function registerSaleWatchIntelRoutes(app, { dataDir, runRead, listingDbPath } = {}) {
  app.get('/api/sale-watch/thesis', async (req, res) => {
    try {
      const tld = normalizeTld(req.query.tld);
      const terms = readThesisTerms(dataDir);
      const data = await runRead('sale-watch.intel-thesis', { terms, tld, dataDir, listingDbPath });
      return res.json(data);
    } catch (err) {
      return sendIntelError(res, err);
    }
  });

  app.post('/api/sale-watch/thesis', (req, res) => {
    const word = normalizeThesisWord(req.body && req.body.word);
    if (!word) return res.status(400).json({ error: 'word must be 2-32 alphanumeric characters' });
    const current = readThesisTerms(dataDir);
    if (!current.includes(word)) current.push(word);
    const saved = writeThesisTerms(dataDir, current);
    return res.json({ ok: true, word, terms: saved });
  });

  app.delete('/api/sale-watch/thesis/:word', (req, res) => {
    const word = normalizeThesisWord(req.params.word);
    if (!word) return res.status(400).json({ error: 'invalid word' });
    const next = readThesisTerms(dataDir).filter(w => w !== word);
    const saved = writeThesisTerms(dataDir, next);
    return res.json({ ok: true, word, terms: saved });
  });

  app.get('/api/sale-watch/emergent', async (req, res) => {
    try {
      const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
      const limit = Math.min(80, Math.max(5, Number(req.query.limit) || 35));
      const tld = normalizeTld(req.query.tld);
      const trackedTerms = readThesisTerms(dataDir);
      const data = await runRead('sale-watch.intel-emergent', { days, limit, tld, trackedTerms, dataDir });
      return res.json(data);
    } catch (err) {
      return sendIntelError(res, err);
    }
  });

  app.get('/api/sale-watch/top-sales', async (req, res) => {
    try {
      const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
      const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 50));
      const tld = normalizeTld(req.query.tld);
      const trackedTerms = readThesisTerms(dataDir);
      const data = await runRead('sale-watch.intel-top-sales', { days, limit, tld, trackedTerms, dataDir, listingDbPath });
      return res.json(data);
    } catch (err) {
      return sendIntelError(res, err);
    }
  });
}

module.exports = {
  DEFAULT_THESIS_TERMS,
  normalizeThesisWord,
  readThesisTerms,
  writeThesisTerms,
  readThesisScoreboard,
  readEmergentKeywords,
  readTopSales,
  scoreEndUserSale,
  registerSaleWatchIntelRoutes,
};
