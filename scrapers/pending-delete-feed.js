'use strict';

/**
 * Pending Delete bulk feed adapter (SnapNames deletinglist.zip).
 *
 * Publishes the complete next-5-to-6-day Pending Delete drop queue across
 * .com, .net, .org, .co.uk, .uk, .cc, .tv, .info, .us, .biz (~580K domains)
 * from a single ~8 MB zip download with no auth required.
 */
const axios = require('axios');
const AdmZip = require('adm-zip');

const STREAM = 'pending-delete-drops';
const SOURCE = 'Pending Delete Feed';
const DEFAULT_FEED_URL = 'https://www.snapnames.com/file_dl.sn?file=deletinglist.zip';
const HEADERS = {
  Accept: 'application/zip, application/octet-stream, */*',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
};

const MULTI_PART_TLDS = ['.co.uk', '.org.uk', '.me.uk', '.ltd.uk', '.plc.uk', '.net.uk', '.com.au', '.co.nz'];

function splitDomain(rawDomain, hintedTld = '') {
  const domain = String(rawDomain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!domain || domain.length > 253 || !domain.includes('.')) return null;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(domain)) return null;

  let tld = String(hintedTld || '').trim().toLowerCase();
  if (tld && !tld.startsWith('.')) tld = `.${tld}`;
  if (!tld || !domain.endsWith(tld) || domain.length <= tld.length) {
    tld = MULTI_PART_TLDS.find(ext => domain.endsWith(ext) && domain.length > ext.length)
      || domain.slice(domain.lastIndexOf('.'));
  }
  const base = domain.slice(0, domain.length - tld.length);
  if (!base || base.includes('.') || base.startsWith('-') || base.endsWith('-')) return null;
  return {
    domain,
    base_name: base,
    tld,
    length: base.length,
    has_numbers: /\d/.test(base) ? 1 : 0,
    has_hyphens: /-/.test(base) ? 1 : 0,
  };
}

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const etDateCache = new Map();

// Convert "MM/DD/YYYY HH:MM" in America/New_York (ET) into a UTC ISO string.
function parseEasternDateToUtcIso(raw) {
  const key = String(raw || '').trim();
  if (!key) return null;
  if (etDateCache.has(key)) return etDateCache.get(key);
  const match = key.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;

  // Approximate in UTC then adjust by the exact America/New_York offset on that instant.
  const guessMs = Date.UTC(year, month - 1, day, hour + 5, minute, 0);
  const parts = ET_FORMATTER.formatToParts(new Date(guessMs));
  const map = Object.fromEntries(parts.map(p => [p.type, Number(p.value)]));
  const nyHour = map.hour === 24 ? 0 : map.hour;
  const renderedAsUtcMs = Date.UTC(map.year, map.month - 1, map.day, nyHour, map.minute, 0);
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const exactUtcMs = guessMs + (targetWallMs - renderedAsUtcMs);
  const iso = Number.isFinite(exactUtcMs) ? new Date(exactUtcMs).toISOString() : null;
  if (etDateCache.size < 4096) etDateCache.set(key, iso);
  return iso;
}

function parseDeletingListText(text, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  // Keep today's entries slightly past ET join-by cutoff so same-day drops remain
  // visible through the afternoon drop window (Verisign drops ~18:00-20:00 UTC).
  const keepAfterMs = nowMs - (options.gracePastMs ?? 12 * 60 * 60 * 1000);
  const byDomain = new Map();
  const dateCounts = {};

  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.includes('\t')) continue;
    const cols = line.split('\t');
    if (i === 0 && /^domain\s*name$/i.test(cols[0].trim())) continue;

    const parsed = splitDomain(cols[0], cols[6]);
    if (!parsed) continue;

    const endIso = parseEasternDateToUtcIso(cols[2]);
    if (!endIso) continue;
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(endMs) || endMs < keepAfterMs) continue;

    const price = parseFloat(String(cols[1] || '').replace(/[^0-9.]/g, ''));
    const bidders = parseInt(String(cols[4] || '').replace(/[^0-9]/g, ''), 10);
    const dayKey = endIso.slice(0, 10);
    dateCounts[dayKey] = (dateCounts[dayKey] || 0) + 1;

    if (!byDomain.has(parsed.domain)) {
      byDomain.set(parsed.domain, {
        ...parsed,
        stream: STREAM,
        source: SOURCE,
        auction_price: Number.isFinite(price) ? price : null,
        auction_end: endIso,
        auction_url: `https://www.dropcatch.com/domain/${encodeURIComponent(parsed.domain)}`,
        bid_count: Number.isFinite(bidders) ? bidders : 0,
        age_years: null,
        source_feed: 'snapnames:deletinglist.zip',
      });
    }
  }

  const rows = [...byDomain.values()];
  rows.snapshotEvidence = {
    sourceFeed: 'snapnames:deletinglist.zip',
    totalRows: rows.length,
    dates: dateCounts,
  };
  return rows;
}

async function scrapePendingDeleteFeed(options = {}) {
  const feedUrl = options.feedUrl || process.env.DOMAINSCOUT_PENDING_DELETE_FEED_URL || DEFAULT_FEED_URL;
  const client = options.client || axios;
  const startedAt = Date.now();
  console.log(`[PendingDeleteFeed] Downloading ${feedUrl}...`);
  const response = await client.get(feedUrl, {
    headers: HEADERS,
    responseType: 'arraybuffer',
    timeout: options.timeoutMs || 60_000,
    maxContentLength: 64 * 1024 * 1024,
  });
  const buf = Buffer.from(response.data);
  if (buf.length < 100 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`[PendingDeleteFeed] Unexpected payload (${buf.length} bytes, not a ZIP archive)`);
  }
  const zip = new AdmZip(buf);
  const entry = zip.getEntries().find(e => !e.isDirectory && /\.txt$|\.csv$/i.test(e.entryName)) || zip.getEntries()[0];
  if (!entry) throw new Error('[PendingDeleteFeed] ZIP archive contained no entries');
  const text = entry.getData().toString('utf8');
  const rows = parseDeletingListText(text, options);
  console.log(`[PendingDeleteFeed] Parsed ${rows.length.toLocaleString()} upcoming pending-delete domains in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  return rows;
}

module.exports = {
  STREAM,
  SOURCE,
  DEFAULT_FEED_URL,
  splitDomain,
  parseEasternDateToUtcIso,
  parseDeletingListText,
  scrapePendingDeleteFeed,
};
