'use strict';

const EXCLUDED_SIGNAL_TLDS = new Set(['.xyz', '.shop', '.info']);
const HIGH_VALUE_TLDS = new Set(['.ai', '.io', '.co', '.app', '.dev']);
const DEFAULT_STREAMS = Object.freeze([
  'godaddy-auction',
  'godaddy-closeout',
  'namecheap-auction',
  'dropcatch-auction',
  'pending-delete',
  'dropped',
]);
const SORTS = new Set(['signal', 'tlds_taken', 'auction_end', 'auction_price', 'bid_count']);

function requestError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function boundedNumber(value, fallback, minimum, maximum, name) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw requestError(`${name} must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function normalizeTld(value) {
  const clean = String(value || '.com').trim().toLowerCase().replace(/^\.+/, '');
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$/.test(clean)) throw requestError('tld is invalid');
  return `.${clean}`;
}

function parsePortfolioRadarQuery(query = {}, knownStreams = DEFAULT_STREAMS) {
  const allowedStreams = new Set(knownStreams);
  const streams = String(query.streams || DEFAULT_STREAMS.join(','))
    .split(',').map(value => value.trim()).filter(Boolean);
  if (!streams.length || streams.length > 12 || new Set(streams).size !== streams.length) {
    throw requestError('streams must contain 1..12 unique acquisition lanes');
  }
  for (const stream of streams) if (!allowedStreams.has(stream)) throw requestError(`unsupported radar stream: ${stream}`);
  const q = String(query.q || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (query.q && !q) throw requestError('q must contain letters, numbers or hyphens');
  const sortBy = String(query.sortBy || 'signal');
  if (!SORTS.has(sortBy)) throw requestError(`sortBy must be one of ${[...SORTS].join(', ')}`);
  return {
    q,
    streams,
    tld: normalizeTld(query.tld),
    maxPrice: boundedNumber(query.maxPrice, null, 0, 100_000_000, 'maxPrice'),
    minTlds: Math.trunc(boundedNumber(query.minTlds, 0, 0, 10_000, 'minTlds')),
    endingWithinHours: boundedNumber(query.endingWithinHours, null, 0.01, 24 * 365, 'endingWithinHours'),
    onlyWithLiveSibling: String(query.onlyWithLiveSibling || '0') === '1',
    sortBy,
    limit: Math.trunc(boundedNumber(query.limit, 50, 1, 200, 'limit')),
  };
}

function baseName(domain) {
  const value = String(domain || '').trim().toLowerCase();
  const dot = value.indexOf('.');
  return dot === -1 ? value : value.slice(0, dot);
}

function brandProfileFor(base, lexicalWords = []) {
  const words = [...new Set((lexicalWords || []).filter(Boolean))];
  return {
    baseLength: [...base].length,
    lexicalParse: words,
    lexicalShape: words.length === 1 && words[0] === base
      ? 'single-word'
      : words.length > 1 && words.join('') === base.replace(/-/g, '')
        ? 'multi-word'
        : 'unparsed-or-coined',
    hasHyphen: base.includes('-'),
    hasDigit: /\d/.test(base),
  };
}

function normalizeExtensionEvidence(candidate, evidence = null) {
  const ownTld = normalizeTld(candidate.tld || String(candidate.domain || '').slice(String(candidate.domain || '').lastIndexOf('.')));
  const all = new Set([ownTld]);
  for (const raw of evidence?.tlds || candidate.tld_list || candidate.tlds_list || []) {
    try { all.add(normalizeTld(raw)); } catch { /* malformed stored evidence is ignored */ }
  }
  const eligible = [...all].filter(tld => !EXCLUDED_SIGNAL_TLDS.has(tld)).sort();
  const excluded = [...all].filter(tld => EXCLUDED_SIGNAL_TLDS.has(tld)).sort();
  return {
    tlds: eligible,
    count: eligible.length,
    excludedZeroWeightTlds: excluded,
    highValueTaken: eligible.filter(tld => HIGH_VALUE_TLDS.has(tld)),
    complete: evidence?.complete === true,
    partial: evidence?.complete !== true,
    asOf: evidence?.asOf || null,
    source: evidence?.source || 'materialized-index',
  };
}

function compareNullable(a, b, direction = 1) {
  const am = a == null || a === '' || !Number.isFinite(typeof a === 'number' ? a : Number(a));
  const bm = b == null || b === '' || !Number.isFinite(typeof b === 'number' ? b : Number(b));
  if (am && bm) return 0;
  if (am) return 1;
  if (bm) return -1;
  return (Number(a) - Number(b)) * direction;
}

function compareTimestamp(a, b, direction = 1) {
  const at = Date.parse(a || '');
  const bt = Date.parse(b || '');
  if (!Number.isFinite(at) && !Number.isFinite(bt)) return 0;
  if (!Number.isFinite(at)) return 1;
  if (!Number.isFinite(bt)) return -1;
  return (at - bt) * direction;
}

function transparentSignal(row) {
  const breadth = row.tldsTaken * 10;
  const highValue = row.tldEvidence.highValueTaken.length * 4;
  const bids = Math.min(10, Math.max(0, Number(row.bidCount) || 0));
  const momentum = row.keywordMomentum.length * 3;
  return {
    total: breadth + highValue + bids + momentum,
    formula: '10×eligible materialized TLDs + 4×high-value siblings + capped bid count + 3×word-aligned momentum matches',
    components: { breadth, highValue, bids, momentum, liveSiblingSites: 0 },
    neutralEvidence: ['liveSiblingSites'],
  };
}

// Provider queries are independently bounded so one slow/large lane cannot
// monopolize a worker. Collapse those per-lane projections into one global,
// deterministic pool before doing the more expensive exact evidence joins.
// Round-robin preserves lane diversity without using a domain-specific score.
function selectFairCandidatePool(candidates, limit) {
  const boundedLimit = Math.max(0, Math.trunc(Number(limit) || 0));
  if (!boundedLimit) return [];
  if ((candidates || []).length <= boundedLimit) return [...(candidates || [])];
  const lanes = new Map();
  for (const candidate of candidates || []) {
    const lane = String(candidate?.stream || candidate?.source || 'unknown');
    if (!lanes.has(lane)) lanes.set(lane, []);
    lanes.get(lane).push(candidate);
  }
  const queues = [...lanes.values()];
  const selected = [];
  for (let offset = 0; selected.length < boundedLimit; offset += 1) {
    let added = false;
    for (const queue of queues) {
      if (offset >= queue.length) continue;
      selected.push(queue[offset]);
      added = true;
      if (selected.length >= boundedLimit) break;
    }
    if (!added) break;
  }
  return selected;
}

function buildPortfolioRadarResult({
  options,
  candidates,
  extensionEvidenceByBase = new Map(),
  liveSitesByBase = new Map(),
  momentumByBase = new Map(),
  lexicalWordsByBase = new Map(),
  coverage = {},
  nowMs = Date.now(),
}) {
  const deadline = options.endingWithinHours == null ? null : nowMs + options.endingWithinHours * 60 * 60_000;
  const rows = [];
  for (const candidate of candidates || []) {
    const base = baseName(candidate.domain);
    if (!base || (options.q && !base.includes(options.q))) continue;
    const endMs = Date.parse(candidate.auction_end || candidate.drop_date || '');
    if (deadline != null && (!Number.isFinite(endMs) || endMs <= nowMs || endMs > deadline)) continue;
    const tldEvidence = normalizeExtensionEvidence(candidate, extensionEvidenceByBase.get(base));
    if (tldEvidence.count < options.minTlds) continue;
    const liveSiblingSites = (liveSitesByBase.get(base) || []).filter(site => {
      const domain = String(site.domain || '').toLowerCase();
      return domain !== String(candidate.domain || '').toLowerCase() && baseName(domain) === base;
    });
    if (options.onlyWithLiveSibling && liveSiblingSites.length === 0) continue;
    const row = {
      domain: candidate.domain,
      base,
      tld: candidate.tld,
      stream: candidate.stream,
      venue: candidate.source || candidate.stream,
      currentPrice: candidate.auction_price ?? null,
      bidCount: candidate.bid_count ?? null,
      auctionEnd: candidate.auction_end || candidate.drop_date || null,
      venueUrl: candidate.auction_url || candidate.source_url || null,
      tldsTaken: tldEvidence.count,
      siblingTlds: tldEvidence.tlds.filter(tld => tld !== options.tld),
      tldEvidence,
      liveSiblingSites,
      brandProfile: brandProfileFor(base, lexicalWordsByBase.get(base)),
      keywordMomentum: momentumByBase.get(base) || [],
    };
    row.signal = transparentSignal(row);
    rows.push(row);
  }

  const compare = options.sortBy === 'tlds_taken'
    ? (a, b) => b.tldsTaken - a.tldsTaken
    : options.sortBy === 'auction_end'
      ? (a, b) => compareTimestamp(a.auctionEnd, b.auctionEnd, 1)
      : options.sortBy === 'auction_price'
        ? (a, b) => compareNullable(a.currentPrice, b.currentPrice, 1)
        : options.sortBy === 'bid_count'
          ? (a, b) => compareNullable(a.bidCount, b.bidCount, -1)
          : (a, b) => b.signal.total - a.signal.total;
  rows.sort((a, b) => compare(a, b)
    || b.tldsTaken - a.tldsTaken
    || compareTimestamp(a.auctionEnd, b.auctionEnd, 1)
    || String(a.domain).localeCompare(String(b.domain)));

  const sources = options.streams.map(stream => coverage[stream] || {
    stream, complete: false, partial: true, asOf: null, reason: 'no coverage receipt',
  });
  return {
    generatedAt: new Date(nowMs).toISOString(),
    query: options,
    coverage: {
      streams: sources,
      complete: sources.every(source => source.complete === true),
      partial: sources.some(source => source.complete !== true),
      asOf: sources.map(source => source.asOf).filter(Boolean).sort().at(0) || null,
      excludedZeroWeightTlds: [...EXCLUDED_SIGNAL_TLDS],
    },
    candidateCount: rows.length,
    candidates: rows.slice(0, options.limit),
  };
}

module.exports = {
  DEFAULT_STREAMS,
  EXCLUDED_SIGNAL_TLDS,
  HIGH_VALUE_TLDS,
  baseName,
  brandProfileFor,
  buildPortfolioRadarResult,
  normalizeExtensionEvidence,
  parsePortfolioRadarQuery,
  selectFairCandidatePool,
  transparentSignal,
};
