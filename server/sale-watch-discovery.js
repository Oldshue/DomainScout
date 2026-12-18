'use strict';

const { websitePurpose, destinationIdentity, rdapEvidence, assessSaleEntry } = require('./sale-watch-evidence');

const cheerio = require('cheerio');
const dns = require('node:dns').promises;
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const parentAuthorityCache = new Map();

const DNS_COFFEE_ORIGIN = 'https://dns.coffee';
const DNS_COFFEE_API_ORIGIN = 'https://api.dns.coffee';
const DAY_MS = 24 * 60 * 60 * 1000;

const SITE_PROBE_TIMEOUT_ENV_VAR = 'DOMAINSCOUT_SITE_PROBE_TIMEOUT_MS';
const SITE_PROBE_TIMEOUT_MIN_MS = 1000;
const SITE_PROBE_TIMEOUT_MAX_MS = 30000;
const SITE_PROBE_TIMEOUT_DEFAULT_MS = 10000;

// Bumped whenever a change to this module's network-probe client would change
// the outcome of a probe that previously failed for a transient reason
// (timeout/network/rateLimited). server/sale-watch-reconstruction.js's
// ensureReprobeFailedEvidence re-queues stored probe failures in the intake
// backfill window once per (INTAKE_RULES_VERSION, PROBE_CLIENT_VERSION) pair.
const PROBE_CLIENT_VERSION = 'probe-client-v2-bounded-timeout-retry';

/**
 * Parses DOMAINSCOUT_SITE_PROBE_TIMEOUT_MS (default: process.env) into an
 * integer clamped to [1000, 30000] ms; unset, non-integer, or out-of-range
 * values fall back to the 10s default. Used by inspectHomepage to bound its
 * per-request fetch so a slow/hanging origin cannot stall the probe queue.
 */
function resolveSiteProbeTimeoutMs(raw = process.env[SITE_PROBE_TIMEOUT_ENV_VAR]) {
  if (raw === undefined || raw === null || raw === '') return SITE_PROBE_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < SITE_PROBE_TIMEOUT_MIN_MS || n > SITE_PROBE_TIMEOUT_MAX_MS) return SITE_PROBE_TIMEOUT_DEFAULT_MS;
  return n;
}

// Seller/lander delegations come from the shared catalog. A departure remains
// a lead rather than sale proof on its own, but discovery must enumerate every
// cataloged seller instead of maintaining a smaller duplicate list here.
const { SELLER_NAMESERVERS } = require('./nameserver-classes');

const { SELLER_NS_PATTERNS, PARKING_NS_PATTERNS, hasParkingClassNameserver } = require('./sale-watch-dns');

const PARKING_TEXT = /\b(?:domain is for sale|buy this domain|make an offer|afternic|sedo domain parking|dan\.com|squadhelp|atom premium domain|brandbucket|brandpa|namerific|hugedomains|buydomains|domainmarket|saw\.com|uniregistry market|sav\.com|perfectdomain|domainagents|alter\.com|bodis|parkingcrew|efty)\b/i;
const NON_BUYER_TEXT = /(?:\bparking page\b|\bdomain is parked\b|\bparked domain\b|\bfor sale\b|\bte koop\b|\bresources and information\b|\bdomain details page\b|\bexpired domain\b|\bdomain is expired\b|\byour domain is expired\b|\bhas expired\b|\bparked free\b|\bchecking your browser\b|\bthis domain\b.{0,20}\b(?:sale|available)\b|域名到期|域名续费提醒|forsale\.dynadot\.com)/i;
const PLACEHOLDER_TEXT = /(?:\b(?:coming soon|opening soon|under construction|site is being built|redirecting)\b|^redirecting[.…]*$)/i;

function isoDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function daysBefore(day, count) {
  return isoDay(new Date(`${day}T00:00:00Z`).getTime() - count * DAY_MS);
}

function isWithinDays(first, second, toleranceDays) {
  const left = new Date(`${isoDay(first)}T00:00:00Z`).getTime();
  const right = new Date(`${isoDay(second)}T00:00:00Z`).getTime();
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= toleranceDays * DAY_MS;
}

function extractEmbeddedData(html) {
  const marker = 'var data = ';
  let markerIndex = html.lastIndexOf(marker);
  if (markerIndex < 0) throw new Error('DNS Coffee page has no embedded data payload');
  const start = html.indexOf('{', markerIndex + marker.length);
  if (start < 0) throw new Error('DNS Coffee data payload has no object');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(start, index + 1));
    }
  }
  throw new Error('DNS Coffee data payload is incomplete');
}

// Classifies a fetchText failure so the retry loop can bound cost instead of
// treating every failure as transient:
//  - 'timeout': the per-request AbortController fired (hung/non-answering
//    origin). This is a determinate result for that URL/scheme, not a
//    transient glitch, so it is never retried here.
//  - 'http': the origin answered with a non-2xx HTTP response. A real
//    response is not a network failure, so it is never retried here either
//    (callers such as inspectRdap already own their own 429 cooldown logic).
//  - 'connection': a connection-level failure (reset/refused/DNS/generic
//    "fetch failed") that never produced an HTTP response at all. These are
//    genuinely transient and get exactly one retry.
function classifyFetchError(error) {
  if (error?.name === 'AbortError') return 'timeout';
  if (typeof error?.status === 'number') return 'http';
  const code = error?.code;
  const message = String(error?.message || '');
  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN' ||
    /fetch failed|socket hang up/i.test(message)
  ) return 'connection';
  return 'unknown';
}

async function fetchText(url, { fetchImpl = fetch, timeoutMs = 20_000, headers = {}, attempts = 3 } = {}) {
  const maxAttempts = Math.max(1, attempts);
  let connectionRetryUsed = false;
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: { 'user-agent': 'DomainScout-SaleWatch/1.0', accept: 'text/html,application/json', ...headers },
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(`${response.status} ${response.statusText}`);
        error.status = response.status;
        error.url = response.url || null;
        error.retryAfter = Number(response.headers?.get?.('retry-after') || 0);
        throw error;
      }
      return { response, text: await response.text() };
    } catch (error) {
      const kind = classifyFetchError(error);
      if (kind === 'timeout') {
        error.timedOut = true;
        throw error;
      }
      if (kind === 'http') throw error;
      // Connection-level failure: retry at most once, and never beyond the
      // caller's own attempts budget.
      if (connectionRetryUsed || attempt >= maxAttempts) throw error;
      connectionRetryUsed = true;
      const waitMs = Math.max((error.retryAfter || 0) * 1000, attempt * 1250);
      await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 10_000)));
    } finally {
      clearTimeout(timer);
    }
  }
}

async function mapLimit(values, limit, mapper) {
  const output = new Array(values.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= values.length) return;
      output[index] = await mapper(values[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return output;
}

function cleanNameservers(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(row => String(row?.name || row || '').trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))].sort();
}

function hasSellerNameserver(nameservers) {
  return nameservers.some(nameserver => SELLER_NS_PATTERNS.some(pattern => pattern.test(nameserver)));
}

function hasParkingNameserver(nameservers) {
  // Parking-class departures include expiry and suspension landers, not
  // just classic marketplace parking hosts; hasParkingClassNameserver in
  // sale-watch-dns.js is the single place that combines those checks.
  return hasParkingClassNameserver(nameservers);
}

async function publicSellerDepartures({ sellerNameservers = SELLER_NAMESERVERS, after, fetchImpl = fetch, sourceSchedule = null } = {}) {
  const start = Math.max(0, sellerNameservers.findIndex(source => source.nameserver === sourceSchedule?.nextNameserver));
  const ordered = [...sellerNameservers.slice(start), ...sellerNameservers.slice(0, start)];
  let cooldownUntil = Date.parse(sourceSchedule?.notBefore) > Date.now() ? sourceSchedule.notBefore : null;
  let nextNameserver = cooldownUntil ? ordered[0]?.nameserver || null : null;
  const sourceResults = await mapLimit(ordered, 1, async source => {
    const url = `${DNS_COFFEE_ORIGIN}/nameservers/${encodeURIComponent(source.nameserver)}`;
    if (cooldownUntil) return { source, url, archiveRowsExposed: 0, totalArchiveRows: null, rows: [], deferredUntil: cooldownUntil, error: `Deferred after provider HTTP 429; retry no earlier than ${cooldownUntil}` };
    try {
      const { text } = await fetchText(url, { fetchImpl, attempts: 5 });
      const data = extractEmbeddedData(text);
      const rows = (data.archive_domains || [])
        .filter(row => !after || !row.last_seen || isoDay(row.last_seen) >= after)
        .map(row => ({
          domain: String(row.name || '').toLowerCase(),
          provider: source.provider,
          sellerNameserver: source.nameserver,
          firstSeen: row.first_seen || null,
          departureDate: isoDay(row.last_seen),
          parentZone: String(row.parent_zone?.name || '').toLowerCase() || null,
          sourceUrl: `${url}#archive-domains`,
        }));
      return { source, url, archiveRowsExposed: (data.archive_domains || []).length, totalArchiveRows: Number(data.archive_domain_count || 0), rows };
    } catch (error) {
      if (error.status === 429) { cooldownUntil = new Date(Date.now() + (Number.isFinite(error.retryAfter) && error.retryAfter > 0 ? error.retryAfter : 60) * 1000).toISOString(); nextNameserver = source.nameserver; }
      return { source, url, archiveRowsExposed: 0, totalArchiveRows: null, rows: [], deferredUntil: cooldownUntil, error: error.message };
    }
  });
  const byDomain = new Map();
  for (const result of sourceResults) {
    for (const row of result.rows) {
      if (!byDomain.has(row.domain)) byDomain.set(row.domain, { ...row, sellerNameservers: [], providers: [], sourceUrls: [] });
      const candidate = byDomain.get(row.domain);
      candidate.sellerNameservers.push(row.sellerNameserver);
      candidate.providers.push(row.provider);
      candidate.sourceUrls.push(row.sourceUrl);
      if (row.parentZone) candidate.parentZones = [...new Set([...(candidate.parentZones || []), row.parentZone])];
      if ((row.departureDate || '') > (candidate.departureDate || '')) candidate.departureDate = row.departureDate;
    }
  }
  for (const candidate of byDomain.values()) {
    candidate.sellerNameservers = [...new Set(candidate.sellerNameservers)].sort();
    candidate.providers = [...new Set(candidate.providers)].sort();
    candidate.sourceUrls = [...new Set(candidate.sourceUrls)].sort();
  }
  return { mode: 'public-reverse-nameserver', sourceSchedule: { nextNameserver, notBefore: cooldownUntil }, sourceResults, candidates: [...byDomain.values()] };
}

async function apiSellerDepartures({ apiKey, sellerNameservers = SELLER_NAMESERVERS, after, through, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('DNS Coffee API key is required');
  const sourceResults = await mapLimit(sellerNameservers, 4, async source => {
    const rows = [];
    let cursor = null;
    let pages = 0;
    const seenCursors = new Set();
    do {
      const url = new URL(`/api/v1/nameservers/${encodeURIComponent(source.nameserver)}/domains/archive`, DNS_COFFEE_API_ORIGIN);
      if (after) url.searchParams.set('after', after);
      if (through) url.searchParams.set('removed_before', through);
      url.searchParams.set('limit', '10000');
      url.searchParams.set('parent_zone', 'true');
      if (cursor) url.searchParams.set('cursor', cursor);
      const { text } = await fetchText(url, { fetchImpl, headers: { 'X-API-Key': apiKey, accept: 'application/json' } });
      const body = JSON.parse(text);
      const pageRows = body.data || body.results || body.domains || [];
      for (const row of pageRows) rows.push({
        domain: String(row.name || row.domain || '').toLowerCase(),
        provider: source.provider,
        sellerNameserver: source.nameserver,
        firstSeen: row.first_seen || row.firstSeen || null,
        departureDate: isoDay(row.last_seen || row.lastSeen),
        parentZone: String(row.parent_zone?.name || row.parentZone?.name || row.parent_zone || row.parentZone || '').toLowerCase() || null,
        sourceUrl: `${DNS_COFFEE_ORIGIN}/nameservers/${encodeURIComponent(source.nameserver)}#archive-domains`,
      });
      const more = body.has_more === true || body.hasMore === true;
      cursor = more ? (body.next_cursor || body.nextCursor || null) : null;
      pages += 1;
      if (more && !cursor) throw new Error(`missing continuation cursor for ${source.nameserver}`);
      if (cursor && seenCursors.has(cursor)) throw new Error(`repeated continuation cursor for ${source.nameserver}`);
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return { source, rows, pages };
  });
  const byDomain = new Map();
  for (const result of sourceResults) {
    for (const row of result.rows) {
      if (!row.domain) continue;
      if (!byDomain.has(row.domain)) byDomain.set(row.domain, { ...row, sellerNameservers: [], providers: [], sourceUrls: [] });
      const candidate = byDomain.get(row.domain);
      candidate.sellerNameservers.push(row.sellerNameserver);
      candidate.providers.push(row.provider);
      candidate.sourceUrls.push(row.sourceUrl);
      if (row.parentZone) candidate.parentZones = [...new Set([...(candidate.parentZones || []), row.parentZone])];
      if ((row.departureDate || '') > (candidate.departureDate || '')) candidate.departureDate = row.departureDate;
    }
  }
  for (const candidate of byDomain.values()) {
    candidate.sellerNameservers = [...new Set(candidate.sellerNameservers)].sort();
    candidate.providers = [...new Set(candidate.providers)].sort();
    candidate.sourceUrls = [...new Set(candidate.sourceUrls)].sort();
  }
  return { mode: 'authenticated-cursor-complete', sourceResults, candidates: [...byDomain.values()] };
}

function rdapLastChanged(body) {
  const events = Array.isArray(body?.events) ? body.events : [];
  const relevant = events.filter(event => /last changed|transfer|updated/i.test(String(event.eventAction || '')));
  return relevant.map(event => event.eventDate).filter(Boolean).sort().at(-1) || null;
}

async function inspectHomepage(domain, fetchImpl = fetch, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? Math.floor(opts.timeoutMs)
    : resolveSiteProbeTimeoutMs();
  for (const scheme of ['https', 'http']) {
    const requested = `${scheme}://${domain}/`;
    try {
      const { response, text } = await fetchText(requested, { fetchImpl, timeoutMs, headers: { accept: 'text/html,*/*;q=0.8' } });
      const finalHost = (() => { try { return new URL(response.url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } })();
      const $ = cheerio.load(text.slice(0,250000));
      const decodeEntities = (value) => String(value || '')
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
        .replace(/\s+/g, ' ').trim();
      const rawTitle = decodeEntities(text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').slice(0, 240);
      const ogTitle = decodeEntities($('meta[property="og:title"]').attr('content') || '').slice(0, 240);
      const twitterTitle = decodeEntities($('meta[name="twitter:title"]').attr('content') || '').slice(0, 240);
      const firstH1 = decodeEntities($('h1').first().text() || '').slice(0, 240);
      const metaDescription = decodeEntities($('meta[name="description"]').attr('content') || '');
      const ogDescription = decodeEntities($('meta[property="og:description"]').attr('content') || '');
      const title = (rawTitle || ogTitle || twitterTitle || firstH1 || metaDescription).slice(0, 240);
      const description = (metaDescription || ogDescription).slice(0, 200);
      const textSample = decodeEntities(
        text
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
      ).slice(0, 300);
      const sample = `${title}\n${text.slice(0, 80_000)}`;
      const purpose = websitePurpose({ html: text, title, finalUrl: response.url, status: response.status });
      const brandText = [$('meta[property="og:site_name"]').attr('content') || '', ...$('h1').slice(0,3).map((_,e)=>$(e).text()).get()].join(' ').replace(/\s+/g,' ').trim().slice(0,600);
      const parked = purpose.forSale || PARKING_TEXT.test(sample) || NON_BUYER_TEXT.test(`${title}\n${response.url}`) || finalHost?.includes('block.charter-prod.hosted.cujo.io');
      const placeholder = !parked && (purpose.kind === 'placeholder' || PLACEHOLDER_TEXT.test(title));
      const active = response.status >= 200 && response.status < 300 && !parked && purpose.kind === 'operating';
      return { requestedUrl: requested, finalUrl: response.url, finalHost, status: response.status, title: title || null, description: description || null, textSample: textSample || null, brandText, purpose, checkedAt: new Date().toISOString(), parked, placeholder, active };
    } catch (error) {
      if (scheme === 'http') {
        // An error page reached through a redirect to another host still says
        // where the name points: a marketplace lander that refuses the probe
        // (403) is a for-sale page, not an unreadable buyer site.
        let redirectedTo = null;
        try {
          const host = new URL(error.url).hostname.toLowerCase().replace(/^www\./, '');
          if (host && host !== String(domain).toLowerCase().replace(/^www\./, '')) redirectedTo = { url: error.url, host };
        } catch { redirectedTo = null; }
        const lander = redirectedTo ? websitePurpose({ title: '', finalUrl: redirectedTo.url, status: 200 }) : null;
        return { requestedUrl: requested, finalUrl: redirectedTo ? redirectedTo.url : null, ...(redirectedTo ? { finalHost: redirectedTo.host } : {}), status: null, title: null,
          parked: !!(lander && lander.forSale), ...(lander && lander.forSale ? { purpose: lander } : {}), active: false, error: error.message, timedOut: Boolean(error.timedOut) };
      }
    }
  }
  return { finalUrl: null, active: false };
}

const rdapBootstrapCache = new WeakMap();
const rdapCooldowns = new Map();

// Per-registry-host RDAP pacing. Policies are keyed by TLD (env
// DOMAINSCOUT_RDAP_TLD_PACE, comma list of `tld:reads/seconds`, default
// `si:6/20` because the .si registry tolerates only ~6-7 reads per 20 s) and
// enforced on the registry RDAP origin the IANA bootstrap resolves for that
// TLD at run time, so no registry host is hardcoded. Unpaced TLDs are never
// delayed.
function rdapPacePolicies(env = process.env) {
  const raw = env.DOMAINSCOUT_RDAP_TLD_PACE === undefined ? 'si:6/20' : env.DOMAINSCOUT_RDAP_TLD_PACE;
  const map = new Map();
  for (const part of String(raw).split(',')) {
    const m = part.trim().toLowerCase().match(/^\.?([a-z0-9-]+):(\d+)\/(\d+(?:\.\d+)?)$/);
    if (m && Number(m[2]) > 0 && Number(m[3]) > 0) map.set(m[1], { reads: Number(m[2]), windowMs: Number(m[3]) * 1000 });
  }
  return map;
}
function rdapPaceFor(domain, env = process.env) {
  const tld = String(domain || '').toLowerCase().replace(/\.$/, '').split('.').at(-1);
  return rdapPacePolicies(env).get(tld) || null;
}
// Sliding window per origin; callers queue in order so the window is never
// exceeded regardless of how many workers call concurrently.
function createRdapHostPacer({ now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const windows = new Map();
  function pace(origin, policy) {
    if (!policy) return Promise.resolve();
    let w = windows.get(origin);
    if (!w) { w = { stamps: [], chain: Promise.resolve() }; windows.set(origin, w); }
    const turn = w.chain.then(async () => {
      for (;;) {
        const t = now();
        while (w.stamps.length && t - w.stamps[0] >= policy.windowMs) w.stamps.shift();
        if (w.stamps.length < policy.reads) { w.stamps.push(t); return; }
        await sleep(Math.max(1, w.stamps[0] + policy.windowMs - t));
      }
    });
    w.chain = turn.catch(() => {});
    return turn;
  }
  pace.windows = windows;
  return pace;
}
const defaultRdapPacer = createRdapHostPacer();
// mapLimit that runs rows of paced TLDs in their own single-worker lane so a
// slow registry never occupies the workers serving every other registry.
// Paced rows also take a per-TLD window slot before the mapper runs, so the
// limit holds even when callers inject their own RDAP lookup.
async function mapLimitPaced(values, limit, mapper, { domainOf = value => value?.domain, env = process.env, pacer = defaultRdapPacer } = {}) {
  const paced = [], free = [];
  values.forEach((value, index) => (rdapPaceFor(domainOf(value), env) ? paced : free).push([value, index]));
  const output = new Array(values.length);
  const run = async ([value, index]) => { output[index] = await mapper(value, index); };
  const runPaced = async (entry) => {
    const domain = String(domainOf(entry[0]) || '').toLowerCase().replace(/\.$/, '');
    await pacer(`tld:${domain.split('.').at(-1)}`, rdapPaceFor(domain, env));
    return run(entry);
  };
  await Promise.all([mapLimit(free, limit, run), mapLimit(paced, 1, runPaced)]);
  return output;
}
// The registries behind most Sale Watch names. Used when the IANA bootstrap
// file cannot be read, so a failed bootstrap never sends every registry read
// to rdap.org (2026-12-01: one failed bootstrap read was kept for a day, the
// fallback answered 403/429, and 558 of 614 of that day's departures to
// hosting DNS had no registry record a day later).
const RDAP_BUILTIN_BASES = Object.freeze({
  com: 'https://rdap.verisign.com/com/v1/',
  net: 'https://rdap.verisign.com/net/v1/',
  org: 'https://rdap.publicinterestregistry.org/rdap/',
  // Not in the IANA bootstrap file; rdap.org answers 404 for every .co name.
  co: 'https://rdap.registry.co/co/',
  // Identity Digital operates .ai and .io behind one RDAP origin.
  ai: 'https://rdap.identitydigital.services/rdap/',
  io: 'https://rdap.identitydigital.services/rdap/',
});
// Origin-level RDAP pacing. Identity Digital serves 300+ TLDs (.ai, .io, .pro,
// .live, .digital, etc.) behind rdap.identitydigital.services; unpaced bursts
// from any of those TLDs trigger a ~24h Cloudflare 1015 IP ban that starves
// every .ai and .io read. Pacing by origin keeps total traffic across all
// shared TLDs under the Cloudflare WAF ceiling.
function rdapOriginPacePolicies(env = process.env) {
  const raw = env.DOMAINSCOUT_RDAP_ORIGIN_PACE === undefined
    ? 'rdap.identitydigital.services:1/2'
    : env.DOMAINSCOUT_RDAP_ORIGIN_PACE;
  const map = new Map();
  for (const part of String(raw).split(',')) {
    const m = part.trim().toLowerCase().match(/^([a-z0-9.-]+):(\d+)\/(\d+(?:\.\d+)?)$/);
    if (m && Number(m[2]) > 0 && Number(m[3]) > 0) map.set(m[1], { reads: Number(m[2]), windowMs: Number(m[3]) * 1000 });
  }
  return map;
}
function rdapOriginPaceFor(hostOrOrigin, env = process.env) {
  let host = String(hostOrOrigin || '').trim().toLowerCase();
  if (!host) return null;
  if (host.includes('://')) {
    try { host = new URL(host).hostname.toLowerCase(); } catch { return null; }
  }
  return rdapOriginPacePolicies(env).get(host) || null;
}

// Port-43 WHOIS fallback for TLDs whose RDAP origin is under Cloudflare WAF
// rate-limiting (specifically .ai -> whois.nic.ai, which returns full EPP
// Updated/Creation/Expiry dates, Registrar, and Domain Status cleanly over
// port 43 even while rdap.identitydigital.services is serving a 24h 429 ban).
const WHOIS_FALLBACK_HOSTS = Object.freeze({
  ai: 'whois.nic.ai',
});
const WHOIS_TIMEOUT_MS = 8000;
const WHOIS_MAX_BYTES = 65536;
const whoisCooldowns = new Map();

function whoisPacePolicy(tld, env = process.env) {
  const raw = env[`DOMAINSCOUT_WHOIS_${String(tld || '').toUpperCase()}_PACE`] ?? env.DOMAINSCOUT_WHOIS_FALLBACK_PACE ?? '2/1';
  const m = String(raw).trim().match(/^(\d+)\/(\d+(?:\.\d+)?)$/);
  if (!m || !(Number(m[1]) > 0) || !(Number(m[2]) > 0)) return { reads: 2, windowMs: 1000 };
  return { reads: Number(m[1]), windowMs: Number(m[2]) * 1000 };
}

function queryPort43Whois(host, domain, { timeoutMs = WHOIS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let output = '';
    const finish = (err, text) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      if (err) reject(err); else resolve(text);
    };
    const socket = net.createConnection({ host, port: 43 });
    socket.setTimeout(timeoutMs, () => finish(new Error(`WHOIS timeout (${host})`)));
    socket.on('connect', () => socket.write(`${domain}\r\n`));
    socket.on('data', chunk => {
      output += chunk.toString('utf8');
      if (output.length > WHOIS_MAX_BYTES) finish(null, output.slice(0, WHOIS_MAX_BYTES));
    });
    socket.on('end', () => finish(null, output));
    socket.on('error', err => finish(err));
  });
}

function parseWhoisRegistryEvidence(rawText, { checkedAt = new Date().toISOString(), sourceUrl = null } = {}) {
  const text = String(rawText || '');
  if (!text.trim()) return { checkedAt, sourceUrl, lastChangedAt: null, statuses: [], registrar: null, error: 'Empty WHOIS response' };
  if (/^\s*(?:domain not found|no match for|not found|no data found|object does not exist)\b/im.test(text)) {
    return { checkedAt, sourceUrl, lastChangedAt: null, statuses: [], registrar: null, error: 'HTTP 404' };
  }
  if (/(?:rate limit|too many requests|quota exceeded|limit exceeded|queries per|access denied|temporarily blocked)/i.test(text)) {
    return { checkedAt, sourceUrl, lastChangedAt: null, statuses: [], registrar: null, error: 'WHOIS rate limit; retry scheduled', rateLimited: true };
  }
  const events = [];
  const statuses = [];
  let registrar = null;
  let registrarId = null;
  const pushDate = (eventAction, raw) => {
    const clean = String(raw || '').trim();
    if (!clean || !Number.isFinite(Date.parse(clean))) return;
    events.push({ eventAction, eventDate: new Date(Date.parse(clean)).toISOString() });
  };
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]+?):\s*(.+?)\s*$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (!val) continue;
    if (key === 'updated date' || key === 'last updated' || key === 'last modified') pushDate('last changed', val);
    else if (key === 'creation date' || key === 'created' || key === 'created date') pushDate('registration', val);
    else if (key === 'registry expiry date' || key === 'registrar registration expiration date' || key === 'expiry date') pushDate('expiration', val);
    else if (key === 'registrar' && !registrar) registrar = val;
    else if (key === 'registrar iana id' && !registrarId) registrarId = val;
    else if (key === 'domain status') {
      const token = val.split(/\s+/)[0];
      if (token && !statuses.includes(token)) statuses.push(token);
    }
  }
  if (!events.length && !registrar && !statuses.length) {
    return { checkedAt, sourceUrl, lastChangedAt: null, statuses: [], registrar: null, error: 'Unparseable WHOIS response' };
  }
  const entities = (registrar || registrarId)
    ? [{
        roles: ['registrar'],
        ...(registrar ? { vcardArray: ['vcard', [['fn', {}, 'text', registrar]]] } : {}),
        ...(registrarId ? { publicIds: [{ type: 'IANA Registrar ID', identifier: registrarId }] } : {}),
      }]
    : [];
  return rdapEvidence({ events, status: statuses, entities }, { checkedAt, sourceUrl });
}

async function inspectWhoisFallback(domain, { checkedAt = new Date().toISOString(), pacer = defaultRdapPacer, env = process.env, whoisImpl = null } = {}) {
  const cleanDomain = String(domain || '').toLowerCase().replace(/\.$/, '');
  const tld = cleanDomain.split('.').at(-1);
  const host = Object.hasOwn(WHOIS_FALLBACK_HOSTS, tld) ? WHOIS_FALLBACK_HOSTS[tld] : null;
  if (!host) return null;
  const sourceUrl = `whois://${host}/${encodeURIComponent(cleanDomain)}`;
  const coolUntil = whoisCooldowns.get(host);
  if (coolUntil > Date.now()) return null;
  try {
    await pacer(`whois:${host}`, whoisPacePolicy(tld, env));
    const raw = typeof whoisImpl === 'function'
      ? await whoisImpl(host, cleanDomain)
      : await queryPort43Whois(host, cleanDomain);
    const parsed = parseWhoisRegistryEvidence(raw, { checkedAt: new Date().toISOString(), sourceUrl });
    if (parsed.rateLimited) {
      whoisCooldowns.set(host, Date.now() + 5 * 60 * 1000);
      return null;
    }
    return parsed.error ? null : parsed;
  } catch {
    return null;
  }
}
const RDAP_BOOTSTRAP_TTL_MS = 86400000;
const RDAP_BOOTSTRAP_RETRY_MS = 300000;
async function registryRdapUrl(domain, fetchImpl) {
  let cached=rdapBootstrapCache.get(fetchImpl);
  if(!cached || cached.expiresAt<Date.now()){
    const entry={expiresAt:Date.now()+RDAP_BOOTSTRAP_TTL_MS,promise:null};
    // A bootstrap read that failed is asked again in five minutes, not in a day.
    entry.promise=fetchText('https://data.iana.org/rdap/dns.json',{fetchImpl,timeoutMs:10000,attempts:1}).then(({text})=>JSON.parse(text)).catch(()=>null)
      .then(value=>{ if(!value || !Array.isArray(value.services)) { entry.expiresAt=Date.now()+RDAP_BOOTSTRAP_RETRY_MS; return null; } return value; });
    cached=entry;
    rdapBootstrapCache.set(fetchImpl,cached);
  }
  const bootstrap=await cached.promise;
  const tld=domain.toLowerCase().split('.').at(-1);
  const bases=bootstrap?.services?.find(service=>Array.isArray(service[0])&&service[0].includes(tld))?.[1]||[];
  const base=bases.find(value=>typeof value==='string'&&value.startsWith('https://')) || (Object.hasOwn(RDAP_BUILTIN_BASES, tld) ? RDAP_BUILTIN_BASES[tld] : null);
  return base ? new URL('domain/'+encodeURIComponent(domain),base.endsWith('/')?base:base+'/').href : `https://rdap.org/domain/${encodeURIComponent(domain)}`;
}
// What a registry's 429 costs, per registry origin and per process.
//
// 2026-12-02 production: one 429 put its origin out of use for an hour. The
// sweep reads about 15 names a second, rdap.verisign.com answered 429 a few
// minutes in, and for the rest of that hour every .com read, in the sweep and
// in the probes after it, came back at once as "Registry rate limit; retry
// scheduled" without being asked: 1,802 and 3,251 of the 8,000 reads in two
// waves that day, each one stamped as a check made.
//
// Now a 429 does two things. The origin rests for the registry's own
// Retry-After, or without one for 2, 5, 15, then 60 minutes on consecutive
// 429s (one success resets the steps). And reads of that origin are spaced
// from then on: 250 ms apart after the first 429, doubling to 2 s, so the
// next stretch runs under the rate that drew the 429. A read that would wait
// in that queue for more than RDAP_GATE_MAX_WAIT_MS is answered as cooling
// (`cooling: true`, retryAt) instead of holding its caller.
const RDAP_COOLDOWN_STEPS_MS = Object.freeze([120000, 300000, 900000, 3600000]);
const RDAP_COOLDOWN_MIN_MS = 30000;
const RDAP_GATE_FIRST_INTERVAL_MS = 250;
const RDAP_GATE_MAX_INTERVAL_MS = 2000;
const RDAP_GATE_MAX_WAIT_MS = 20000;
const rdapOriginGates = new Map();
function rdapOriginGate(origin) {
  let gate = rdapOriginGates.get(origin);
  if (!gate) { gate = { intervalMs: 0, nextAt: 0, strikes: 0 }; rdapOriginGates.set(origin, gate); }
  return gate;
}
function rdapCooling(checkedAt, sourceUrl, retryAtMs) {
  return { checkedAt, sourceUrl, lastChangedAt: null, statuses: [], registrar: null, error: 'Registry rate limit; retry scheduled', cooling: true, retryAt: new Date(retryAtMs).toISOString() };
}
/** Forgets every registry cooldown and spacing (tests). */
function resetRdapRegistryState() { rdapCooldowns.clear(); rdapOriginGates.clear(); whoisCooldowns.clear(); }
async function inspectRdap(domain, fetchImpl = fetch, { pacer = defaultRdapPacer, env = process.env, whoisImpl = null } = {}) {
  const checkedAt=new Date().toISOString();let sourceUrl;
  const allowWhoisFallback = typeof whoisImpl === 'function' || fetchImpl === fetch;
  const fallbackOnRateLimit = async () => (allowWhoisFallback ? inspectWhoisFallback(domain, { checkedAt, pacer, env, whoisImpl }) : null);
  try {
    sourceUrl=await registryRdapUrl(domain,fetchImpl);
    const endpoint=new URL(sourceUrl).origin;
    const retryAt=rdapCooldowns.get(endpoint);
    if(retryAt>Date.now()){
      const whoisResult=await fallbackOnRateLimit();
      if(whoisResult)return whoisResult;
      return rdapCooling(checkedAt,sourceUrl,retryAt);
    }
    const policy=rdapPaceFor(domain,env);
    const originPolicy=rdapOriginPaceFor(endpoint,env);
    await pacer(endpoint,policy);
    if(originPolicy)await pacer(`origin:${endpoint}`,originPolicy);
    const gate=rdapOriginGates.get(endpoint);
    if(gate && gate.intervalMs>0){
      const slot=Math.max(Date.now(),gate.nextAt);
      if(slot-Date.now()>RDAP_GATE_MAX_WAIT_MS){
        const whoisResult=await fallbackOnRateLimit();
        if(whoisResult)return whoisResult;
        return rdapCooling(checkedAt,sourceUrl,slot);
      }
      gate.nextAt=slot+gate.intervalMs;
      if(slot>Date.now())await new Promise(resolve=>setTimeout(resolve,slot-Date.now()));
      // The origin may have answered 429 to a read ahead of this one in the queue.
      const since=rdapCooldowns.get(endpoint);
      if(since>Date.now()){
        const whoisResult=await fallbackOnRateLimit();
        if(whoisResult)return whoisResult;
        return rdapCooling(checkedAt,sourceUrl,since);
      }
    }
    // A paced registry gets a single attempt: a connection retry is another read.
    const { text } = await fetchText(sourceUrl, { fetchImpl, timeoutMs: 15_000, attempts:(policy||originPolicy)?1:3, headers: { accept: 'application/rdap+json,application/json' } });
    const parsed=rdapEvidence(JSON.parse(text), {checkedAt:new Date().toISOString(),sourceUrl});
    if(gate)gate.strikes=0;
    return parsed;
  } catch (error) {
    let retryAt;
    if(error.status===429 && sourceUrl){
      const origin=new URL(sourceUrl).origin;
      const gate=rdapOriginGate(origin);
      const asked=(error.retryAfter||0)*1000;
      retryAt=Date.now()+(asked>0?Math.max(RDAP_COOLDOWN_MIN_MS,asked):RDAP_COOLDOWN_STEPS_MS[Math.min(gate.strikes,RDAP_COOLDOWN_STEPS_MS.length-1)]);
      // Several reads in flight answer 429 together: they are one strike.
      if(!(rdapCooldowns.get(origin)>Date.now())){
        gate.strikes+=1;
        gate.intervalMs=Math.min(RDAP_GATE_MAX_INTERVAL_MS,Math.max(RDAP_GATE_FIRST_INTERVAL_MS,gate.intervalMs*2));
        gate.nextAt=retryAt;
        rdapCooldowns.set(origin,retryAt);
      } else retryAt=rdapCooldowns.get(origin);
      const whoisResult=await fallbackOnRateLimit();
      if(whoisResult)return whoisResult;
    }
    return { checkedAt,sourceUrl,lastChangedAt: null, statuses: [], registrar: null, error: error.message,...(retryAt?{retryAt:new Date(retryAt).toISOString(),rateLimited:true}:{}) };
  }
}

async function resolveParentDelegation(domain, parentZone) {
  const zone = String(parentZone || domain.split('.').at(-1) || '').replace(/\.$/, '');
  if (!zone) return { nameservers: [], parentZone: null, authorityServer: null, error: 'parent zone unavailable' };
  try {
    if (!parentAuthorityCache.has(zone)) {
      parentAuthorityCache.set(zone, (async () => {
        const authorityHosts = await dns.resolveNs(zone);
        for (const host of authorityHosts.slice(0, 4)) {
          const addresses = await dns.resolve4(host).catch(() => []);
          if (addresses[0]) return { host: String(host).replace(/\.$/, ''), address: addresses[0] };
        }
        return null;
      })());
    }
    const authority = await parentAuthorityCache.get(zone);
    const authorityServer = authority?.address || null;
    if (!authorityServer) throw new Error(`no IPv4 address for ${zone} authority`);
    const { stdout } = await execFileAsync('/usr/bin/dig', [
      `@${authorityServer}`, domain, 'NS', '+norecurse', '+noall', '+authority', '+time=2', '+tries=1',
    ], { timeout: 5_000, maxBuffer: 64 * 1024 });
    const nameservers = cleanNameservers(String(stdout || '').split(/\r?\n/).map(line => (
      line.match(/^\S+\s+\d+\s+IN\s+NS\s+(\S+)\.?$/i)?.[1] || ''
    )));
    if (!nameservers.length) throw new Error(`${zone} authority returned no delegation`);
    return { nameservers, parentZone: zone, authorityServer, authorityHost: authority.host, error: null };
  } catch (error) {
    return { nameservers: [], parentZone: zone, authorityServer: null, error: error.message };
  }
}

async function inspectDomainCandidate(candidate, { fetchImpl = fetch, previous = null } = {}) {
  let coffee = { nameservers: [], archive_nameservers: [] };
  if (!candidate.departureDate) {
    try {
      const { text } = await fetchText(`${DNS_COFFEE_ORIGIN}/domains/${encodeURIComponent(candidate.domain)}`, { fetchImpl });
      coffee = extractEmbeddedData(text);
    } catch (error) {
      coffee = { error: error.message, nameservers: [], archive_nameservers: [] };
    }
  }
  const coffeeCurrent = cleanNameservers(coffee.nameservers);
  const [directNameservers, parentDelegation] = await Promise.all([
    dns.resolveNs(candidate.domain).then(cleanNameservers).catch(() => []),
    resolveParentDelegation(candidate.domain, candidate.parentZones?.[0] || candidate.parentZone),
  ]);
  const buyerNameservers = parentDelegation.nameservers.length ? parentDelegation.nameservers : (directNameservers.length ? directNameservers : coffeeCurrent);
  const stillObservedDelegation = buyerNameservers.some(nameserver => candidate.sellerNameservers.includes(nameserver));
  const stillSellerDelegated = hasSellerNameserver(buyerNameservers) || stillObservedDelegation;
  const parkingInfrastructure = hasParkingNameserver(buyerNameservers);
  const historyDeparture = (coffee.archive_nameservers || [])
    .filter(row => candidate.sellerNameservers.includes(String(row.name || '').toLowerCase()))
    .map(row => isoDay(row.last_seen)).filter(Boolean).sort().at(-1) || candidate.departureDate
      || (!stillSellerDelegated && candidate.detectionDate ? candidate.detectionDate : null);
  const structurallyMoved = buyerNameservers.length > 0 && !stillSellerDelegated;
  if (!structurallyMoved || parkingInfrastructure) {
    const rdap = await inspectRdap(candidate.domain, fetchImpl);
    return assessSaleEntry({
      domain: candidate.domain,
      tier: 'ruled-out',
      buyer: 'Buyer not yet identified',
      reportDate: historyDeparture,
      reportedPriceUsd: null,
      venue: candidate.providers.join(' / '),
      precision: 'nameserver-derived lead',
      sellerNameservers: candidate.sellerNameservers,
      buyerNameservers,
      buyerTitle: null,
      buyerUrl: `https://${candidate.domain}/`,
      sourceUrl: candidate.sourceKind === 'targeted-control'
        ? `https://rdap.org/domain/${encodeURIComponent(candidate.domain)}`
        : `${DNS_COFFEE_ORIGIN}/domains/${encodeURIComponent(candidate.domain)}#archive-nameservers`,
      rationale: !structurallyMoved
        ? `No completed departure from the observed delegation is currently visible (${buyerNameservers.join(', ') || 'no authoritative nameservers'}).`
        : `Departed ${candidate.providers.join(' / ')} DNS on ${historyDeparture || 'the observed window'}, but moved to known parking or investor infrastructure (${buyerNameservers.join(', ')}).`,
      discovery: { structurallyMoved, stillSellerDelegated, stillObservedDelegation, parkingInfrastructure, departureDate: historyDeparture, parentDelegation, recursiveNameservers: directNameservers, rdap, watchReason: candidate.watchReason || null },
    }, { previous });
  }
  const [homepage, rdap, mx] = await Promise.all([
    inspectHomepage(candidate.domain, fetchImpl),
    inspectRdap(candidate.domain, fetchImpl),
    dns.resolveMx(candidate.domain).then(rows => rows.map(row => row.exchange).filter(Boolean)).catch(() => []),
  ]);
  const changedNearDeparture = rdap.lastChangedAt && historyDeparture && isWithinDays(rdap.lastChangedAt, historyDeparture, 5);
  const label = candidate.domain.split('.')[0].replace(/^xn--/, '').replace(/[^a-z0-9]/g, '');
  const titleKey = String(homepage.title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const finalHostKey = String(homepage.finalHost || '').split('.')[0].replace(/[^a-z0-9]/g, '');
  const sameHost = homepage.finalHost === candidate.domain;
  const titleAffinity = label.length >= 4 && titleKey.includes(label);
  const redirectedBrandAffinity = !sameHost && label.length >= 4 && finalHostKey.length >= 4
    && (label.includes(finalHostKey) || finalHostKey.includes(label));
  const normalizedDomainTitle = String(homepage.title || '').toLowerCase().replace(/^www\./, '').replace(/\s+/g, '');
  const domainOnlyTitle = normalizedDomainTitle === candidate.domain || titleKey === label;
  const fileDestination = /\.(?:pdf|docx?|xlsx?|pptx?)(?:$|[?#])/i.test(String(homepage.finalUrl || ''));
  const meaningfulMx = mx.filter(exchange => exchange && exchange !== '~' && !/(?:localhost|park-mx|deadletter|eye-mail)/i.test(exchange));
  const strongBuyerUse = homepage.active && !homepage.placeholder && !domainOnlyTitle && !parkingInfrastructure
    && destinationIdentity({domain:candidate.domain,title:homepage.title,finalUrl:homepage.finalUrl,brandText:homepage.brandText}).aligned;
  const weakBuyerUse = homepage.active && !parkingInfrastructure && !strongBuyerUse
    && (sameHost || titleAffinity || redirectedBrandAffinity);
  let tier = 'ruled-out';
  if (structurallyMoved && strongBuyerUse && changedNearDeparture) tier = 'probable';
  else if (structurallyMoved && strongBuyerUse) tier = 'suspected';
  else if (structurallyMoved && weakBuyerUse && changedNearDeparture) tier = 'suspected';
  else if (structurallyMoved && changedNearDeparture && !parkingInfrastructure && !homepage.parked && meaningfulMx.length) tier = 'suspected';
  const rationaleParts = [];
  if (structurallyMoved) rationaleParts.push(`departed ${candidate.providers.join(' / ')} seller DNS on ${historyDeparture || 'the observed window'} for ${buyerNameservers.join(', ')}`);
  else rationaleParts.push(stillSellerDelegated ? 'still uses a known seller/lander delegation' : 'has no current authoritative nameserver response');
  if (strongBuyerUse) rationaleParts.push(`now serves ${homepage.title ? `“${homepage.title}”` : 'a non-parking buyer surface'} with same-domain or matching-brand use`);
  else if (weakBuyerUse) rationaleParts.push(`now serves ${homepage.title ? `“${homepage.title}”` : 'a same-brand destination'}, but the surface is still thin or transitional`);
  else if (homepage.active && parkingInfrastructure) rationaleParts.push('the current page is on known parking or investor infrastructure');
  else if (homepage.active) rationaleParts.push('the live destination lacks enough same-brand evidence to call buyer use');
  else if (homepage.parked) rationaleParts.push('the current page still reads as parking or a sales lander');
  if (changedNearDeparture) rationaleParts.push(`RDAP changed ${isoDay(rdap.lastChangedAt)}, within five days of the DNS departure`);
  else if (rdap.lastChangedAt) rationaleParts.push(`latest RDAP change is ${isoDay(rdap.lastChangedAt)}`);
  if (meaningfulMx.length) rationaleParts.push(`buyer-grade mail is configured at ${meaningfulMx.slice(0, 3).join(', ')}`);
  return assessSaleEntry({
    domain: candidate.domain,
    tier,
    buyer: homepage.title || 'Buyer not yet identified',
    reportDate: historyDeparture,
    reportedPriceUsd: null,
    venue: candidate.providers.join(' / '),
    precision: changedNearDeparture ? 'day-level DNS + bounded RDAP' : 'nameserver-derived lead',
    sellerNameservers: candidate.sellerNameservers,
    buyerNameservers,
    buyerTitle: homepage.title,
    buyerUrl: homepage.finalUrl || `https://${candidate.domain}/`,
    sourceUrl: candidate.sourceKind === 'targeted-control'
      ? `https://rdap.org/domain/${encodeURIComponent(candidate.domain)}`
      : `${DNS_COFFEE_ORIGIN}/domains/${encodeURIComponent(candidate.domain)}#archive-nameservers`,
    rationale: `${rationaleParts.join('; ')}.`,
    discovery: {
      structurallyMoved,
      stillSellerDelegated,
      stillObservedDelegation,
      parkingInfrastructure,
      buyerUse: strongBuyerUse,
      weakBuyerUse,
      titleAffinity,
      redirectedBrandAffinity,
      domainOnlyTitle,
      fileDestination,
      sameHost,
      departureDate: historyDeparture,
      parentDelegation,
      recursiveNameservers: directNameservers,
      homepage,
      rdap,
      mx,
      dnsCoffeeHistoryUrl: `${DNS_COFFEE_ORIGIN}/domains/${encodeURIComponent(candidate.domain)}`,
      watchReason: candidate.watchReason || null,
    },
  }, { previous });
}

async function discoverSaleLeads({
  now = new Date(),
  days = 7,
  apiKey = process.env.DNS_COFFEE_API_KEY,
  sellerNameservers = SELLER_NAMESERVERS,
  fetchImpl = fetch,
  concurrency = 10,
  watchedCandidates = [],
  previousEntries = [],
  sourceSchedule = null,
  onProgress = () => {},
} = {}) {
  const through = isoDay(now);
  const after = daysBefore(through, days - 1);
  const discovered = apiKey
    ? await apiSellerDepartures({ apiKey, sellerNameservers, after, through, fetchImpl })
    : await publicSellerDepartures({ sellerNameservers, after, fetchImpl, sourceSchedule });
  const candidateByDomain = new Map(discovered.candidates.map(candidate => [candidate.domain, candidate]));
  for (const watched of watchedCandidates) {
    if (!candidateByDomain.has(watched.domain)) candidateByDomain.set(watched.domain, { ...watched, detectionDate: through });
  }
  const candidates = [...candidateByDomain.values()];
  let completed = 0;
  const inspected = await mapLimit(candidates, concurrency, async candidate => {
    try {
      return await inspectDomainCandidate(candidate, { fetchImpl, previous: previousEntries.find(row => row.domain === candidate.domain) });
    } catch (error) {
      return { domain: candidate.domain, tier: 'error', error: error.message };
    } finally {
      completed += 1;
      onProgress({ completed, total: candidates.length, domain: candidate.domain });
    }
  });
  const entries = inspected.filter(row => ['probable', 'suspected', 'transfer'].includes(row.tier));
  return {
    schema: 'domainscout.sale-watch-discovery/v1',
    generatedAt: new Date().toISOString(),
    window: { after, through, days },
    mode: discovered.mode,
    sourceSchedule: discovered.sourceSchedule || null,
    departureAssociations: discovered.sourceResults.flatMap(result => result.rows || []),
    coverage: {
      sellerNameserverSourcesConfigured: sellerNameservers.length,
      sellerNameserverSourcesSucceeded: discovered.sourceResults.filter(row => !row.error).length,
      sellerNameserverSourcesFailed: discovered.sourceResults.filter(row => row.error).length,
      reverseAssociationsExposed: discovered.sourceResults.reduce((sum, row) => sum + (row.rows?.length || 0), 0),
      uniqueDeparturesInspected: discovered.candidates.length,
      targetedControlsInspected: watchedCandidates.length,
      rdapLookupsFailed: inspected.filter(row => row.discovery?.rdap?.error).length,
      websiteLookupsFailed: inspected.filter(row => row.discovery?.homepage?.error).length,
      pendingTransfers: entries.filter(row => row.tier === 'transfer').length,
      probable: entries.filter(row => row.tier === 'probable').length,
      suspected: entries.filter(row => row.tier === 'suspected').length,
      ruledOut: inspected.filter(row => ['ruled-out', 'excluded'].includes(row.tier)).length,
      errors: inspected.filter(row => row.tier === 'error').length,
      authenticatedCursorComplete: discovered.mode === 'authenticated-cursor-complete' && discovered.sourceResults.length === sellerNameservers.length && discovered.sourceResults.every(row => !row.error),
      globalComplete: false,
      coverageStatus: discovered.mode === 'authenticated-cursor-complete' && discovered.sourceResults.every(row => !row.error) ? 'configured-sources-complete' : 'partial-public-sample',
      coverageNotice: discovered.mode === 'authenticated-cursor-complete' ? 'Covers configured seller nameservers only; not proof of every sale or every nameserver provider.' : 'Public archive rows are capped samples. Missing names are unknown, never evidence of no movement or sale.',
    },
    sourceResults: discovered.sourceResults.map(row => ({
      provider: row.source.provider,
      nameserver: row.source.nameserver,
      rows: row.rows.length,
      pages: row.pages || null,
      exposed: row.archiveRowsExposed ?? null,
      totalArchiveRows: row.totalArchiveRows ?? null,
      deferredUntil: row.deferredUntil || null,
      error: row.error || null,
    })),
    entries,
    ruledOut: inspected.filter(row => ['ruled-out', 'excluded'].includes(row.tier)),
    errors: inspected.filter(row => row.tier === 'error'),
  };
}

module.exports = {
  PROBE_CLIENT_VERSION,
  DNS_COFFEE_ORIGIN,
  mapLimit,
  mapLimitPaced,
  createRdapHostPacer,
  rdapPaceFor,
  rdapOriginPaceFor,
  rdapOriginPacePolicies,
  parseWhoisRegistryEvidence,
  WHOIS_FALLBACK_HOSTS,
  resetRdapRegistryState,
  RDAP_COOLDOWN_STEPS_MS,
  rdapPacePolicies,
  SELLER_NAMESERVERS,
  extractEmbeddedData,
  hasSellerNameserver,
  hasParkingNameserver,
  publicSellerDepartures,
  apiSellerDepartures,
  inspectDomainCandidate,
  resolveParentDelegation,
  discoverSaleLeads,
  inspectHomepage,
  inspectRdap,
  resolveSiteProbeTimeoutMs,
  fetchText,
};
