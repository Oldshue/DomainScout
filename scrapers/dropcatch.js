/**
 * DropCatch — direct API scraper
 * No auth required. Uses the same JSON API their SPA calls.
 * 833K+ domains at any given time.
 *
 * Confirmed TLD availability (tested April 2026):
 *   ✅ .com  ~637K   ✅ .net ~42K   ✅ .org ~40K   ✅ .io ~5K
 *   ❌ .ai   0       ❌ .sh  0      ❌ .bot 0
 *
 * recordType mapping:
 *   PreRelease   → pending-delete  (expiring/caught domains)
 *   PrivateSeller → marketplace    (user-listed for sale)
 */
const axios = require('axios');

const TARGET_TLDS = ['.com', '.net', '.org', '.io'];

function matchesTLD(d) { return TARGET_TLDS.some(t => d.endsWith(t)); }

function parseDomain(domain) {
  if (!domain) return null;
  const lower = domain.toLowerCase().trim();
  const dotIdx = lower.lastIndexOf('.');
  const tld = dotIdx >= 0 ? lower.slice(dotIdx) : '';
  const name = dotIdx >= 0 ? lower.slice(0, dotIdx) : lower;
  if (!matchesTLD(lower) || name.includes('.') || !name) return null;
  return {
    domain: lower,
    tld,
    length: name.length,
    has_numbers: /\d/.test(name) ? 1 : 0,
    has_hyphens: /-/.test(name) ? 1 : 0,
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const HEADERS = {
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/plain, */*',
  'Origin': 'https://www.dropcatch.com',
  'Referer': 'https://www.dropcatch.com/',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
};

async function scrapeDropCatch({ tlds = TARGET_TLDS, maxPages = 10, pageSize = 200 } = {}) {
  const results = [];
  const tldFilters = tlds
    .map(t => t.replace('.', ''))
    .filter(t => ['com', 'net', 'org', 'io'].includes(t)); // only confirmed working TLDs

  const tldValues = tldFilters.map(t => ({ Value: t }));

  for (let page = 1; page <= maxPages; page++) {
    try {
      const payload = {
        searchTerm: '',
        filters: tldValues.length > 0
          ? [{ values: tldValues, Name: 'Tld' }]
          : [],
        page,
        size: pageSize,
        sorts: [
          { field: 'sortPriority', direction: 'Ascending' },
          { field: 'highBid', direction: 'Descending' },
        ],
      };

      const resp = await axios.post(
        'https://client.dropcatch.com/Search',
        payload,
        { headers: HEADERS, timeout: 20000 }
      );

      const result = resp.data?.result || {};
      const items = result.items || [];
      const totalRecords = result.totalRecords || 0;

      if (items.length === 0) break;

      for (const item of items) {
        const domain = (item.name || '').toLowerCase();
        const parsed = parseDomain(domain);
        if (!parsed) continue;

        // PreRelease = expiring/pending-delete domain being caught
        // PrivateSeller = someone selling a domain they own
        const stream = item.recordType === 'PrivateSeller' ? 'marketplace' : 'pending-delete';
        results.push({
          ...parsed,
          stream,
          source: 'DropCatch',
          auction_price: item.highBid || null,
          auction_end: item.expirationDate || null,
          auction_url: `https://www.dropcatch.com/domain/${encodeURIComponent(domain)}`,
        });
      }

      console.log(`[DropCatch] Page ${page}/${Math.ceil(totalRecords/pageSize)}: ${items.length} items (total ${results.length})`);

      // Stop if we've fetched all available records
      if (results.length >= totalRecords) break;

      await sleep(800);
    } catch (err) {
      console.error(`[DropCatch] Page ${page}:`, err.message);
      break;
    }
  }

  console.log(`[DropCatch] Done: ${results.length} domains`);
  return results;
}

const DROPCATCH_AUCTION_STREAM = 'dropcatch-auction';

async function scrapeDropCatchRecordType({ recordType, sourceLabel, tldValues, nowIso, pageSize = 250, maxPages = 160, paceMs = 120, client = axios }) {
  const itemsOut = [];
  let totalReported = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const payload = {
      searchTerm: '',
      filters: [
        ...(tldValues.length > 0 ? [{ values: tldValues, Name: 'Tld' }] : []),
        { values: [{ Value: recordType }], Name: 'RecordType' },
        { Name: 'ExpirationDate', values: [{ Range: { Min: nowIso, Max: '2035-01-01T00:00:00Z' } }] },
      ],
      page,
      size: pageSize,
      sorts: [
        { field: 'expirationDate', direction: 'Ascending' },
        { field: 'highBid', direction: 'Descending' },
      ],
    };

    let resp = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        resp = await client.post('https://client.dropcatch.com/Search', payload, { headers: HEADERS, timeout: 25_000 });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await sleep(500 * attempt);
      }
    }
    if (lastErr || !resp) {
      console.warn(`[DropCatch:${recordType}] Page ${page} failed after retries: ${lastErr?.message || 'no response'}`);
      break;
    }

    const result = resp.data?.result || {};
    const items = Array.isArray(result.items) ? result.items : [];
    if (totalReported === null) totalReported = Number(result.totalRecords) || 0;
    if (items.length === 0) break;

    for (const item of items) {
      const domain = String(item.name || '').toLowerCase().trim();
      const parsed = parseDomain(domain);
      if (!parsed || !item.expirationDate) continue;
      const endMs = Date.parse(item.expirationDate);
      if (!Number.isFinite(endMs) || endMs <= Date.now()) continue;
      itemsOut.push({
        ...parsed,
        base_name: domain.slice(0, domain.length - parsed.tld.length),
        stream: DROPCATCH_AUCTION_STREAM,
        source: sourceLabel,
        auction_price: Number.isFinite(Number(item.highBid)) ? Number(item.highBid) : null,
        auction_end: new Date(endMs).toISOString(),
        auction_url: `https://www.dropcatch.com/domain/${encodeURIComponent(domain)}`,
        bid_count: Number(item.numberOfBidders) || Number(item.numberOfBids) || 0,
        age_years: null,
        source_feed: `dropcatch:${recordType.toLowerCase()}`,
      });
    }

    if (page * pageSize >= totalReported || items.length < pageSize) break;
    if (paceMs > 0) await sleep(paceMs);
  }
  console.log(`[DropCatch:${recordType}] Fetched ${itemsOut.length.toLocaleString()} active rows (reported ${totalReported ?? 0})`);
  return { rows: itemsOut, totalReported: totalReported ?? 0 };
}

/**
 * Complete DropCatch active expiring & public-auction board (Dropped + PreRelease)
 * for the `dropcatch-auction` provider snapshot stream.
 */
async function scrapeDropCatchAuctions(options = {}) {
  const tlds = options.tlds || TARGET_TLDS;
  const tldValues = tlds
    .map(t => t.replace(/^\./, ''))
    .filter(t => ['com', 'net', 'org', 'io'].includes(t))
    .map(t => ({ Value: t }));
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const pageSize = Math.min(250, Math.max(50, Number(options.pageSize) || 250));
  const paceMs = options.paceMs ?? 120;
  const client = options.client || axios;

  const dropped = await scrapeDropCatchRecordType({
    recordType: 'Dropped',
    sourceLabel: 'DropCatch Auction',
    tldValues,
    nowIso,
    pageSize,
    maxPages: options.maxDroppedPages || 80,
    paceMs,
    client,
  });
  const prerelease = await scrapeDropCatchRecordType({
    recordType: 'PreRelease',
    sourceLabel: 'DropCatch PreRelease',
    tldValues,
    nowIso,
    pageSize,
    maxPages: options.maxPreReleasePages || 160,
    paceMs,
    client,
  });

  // Prefer Dropped (public auction) over PreRelease if a domain appears in both.
  const byDomain = new Map();
  for (const row of dropped.rows) byDomain.set(row.domain, row);
  for (const row of prerelease.rows) {
    if (!byDomain.has(row.domain)) byDomain.set(row.domain, row);
  }
  const rows = [...byDomain.values()];
  rows.snapshotEvidence = {
    droppedCount: dropped.rows.length,
    droppedReported: dropped.totalReported,
    preReleaseCount: prerelease.rows.length,
    preReleaseReported: prerelease.totalReported,
    totalRows: rows.length,
  };
  console.log(`[DropCatch] Board complete: ${rows.length.toLocaleString()} active auctions (${dropped.rows.length} Dropped + ${prerelease.rows.length} PreRelease)`);
  return rows;
}

module.exports = { scrapeDropCatch, scrapeDropCatchAuctions, DROPCATCH_AUCTION_STREAM };
