'use strict';

// Sale Watch listing sweep: sales that close at Afternic while the name stays
// on Afternic's nameservers.
//
// The departure lane sees a sale when a name leaves a seller's nameservers and
// a site goes up. A sale that closes at Afternic (lease to own, or an outright
// sale the buyer has not repointed yet) moves nothing that lane watches:
// reliableintelligence.com sold on 2026-11-25 and was still on
// ns3/ns4.afternic.com a week later.
//
// What does change is the listing. A name on Afternic nameservers answers
// https://<name>/lander with a redirect to forsale.godaddy.com whose
// traffic_type says whether the name is listed:
//   TDFS_BINNS   listed with a Buy Now price
//   TDFS_BINNS2  listed, make offer
//   TDFS_DASLNC  not listed
// Only that redirect's Location header is read (forsale.godaddy.com itself is
// never fetched). One connection to the parking front serves any name by Host
// header, so every name is looked at about once a day.
//
// A name is a sale by this lane when ALL hold:
//   1. this lane saw it listed on an earlier check;
//   2. it is not listed now, on two checks at least a few hours apart;
//   3. it is still on Afternic nameservers (a name that left belongs to the
//      departure lane);
//   4. its registry record changed around the flip (a last-changed or transfer
//      event from 10 days before to 3 days after the first unlisted sighting).
// A name first seen unlisted is never a sale. A flip with no registry change is
// not a sale (an owner can simply unlist); the registry is re-read for 14 days.
// A name listed again cancels the flip. A blocked, failed or unreadable check
// is "unknown" and changes nothing.
//
// Storage (sale_watch.db; all reads are primary-key ranges or point reads):
//   sale_watch_listing_sweep   one narrow row per name on Afternic nameservers:
//                              the lane's universe and its last listing state
//   sale_watch_listing_flips   names that went from listed to unlisted (few)
//   sale_watch_listing_sales   the sales this lane found, with their evidence
//   sale_watch_listing_meta    cursor, universe day, pass and health numbers
// Runs in child processes (db-jobs 'sale-watch-listing-sweep' and
// 'sale-watch-listing-universe'), never on the request thread.

const TABLE = 'sale_watch_listing_sweep';
const FLIPS_TABLE = 'sale_watch_listing_flips';
const SALES_TABLE = 'sale_watch_listing_sales';
const META_TABLE = 'sale_watch_listing_meta';
const PROVIDER = 'Afternic';
const CLASSIFICATION = 'listing-closed';
const REASON = 'listing closed at Afternic, registry record changed';

// Row states. 0 is a name the universe holds that has not been looked at yet.
const S_UNSEEN = 0;
const S_BUY_NOW = 1;
const S_MAKE_OFFER = 2;
const S_UNLISTED = 3;
const STATE_NAMES = Object.freeze(['unseen', 'buy_now', 'make_offer', 'unlisted']);
const STATE_OF = Object.freeze({ buy_now: S_BUY_NOW, make_offer: S_MAKE_OFFER, unlisted: S_UNLISTED });
// The traffic_type codes whose meaning was verified. Any other code is
// recorded verbatim and counted, never interpreted.
const LANDER_CODES = Object.freeze({ TDFS_BINNS: 'buy_now', TDFS_BINNS2: 'make_offer', TDFS_DASLNC: 'unlisted' });
const CODE_OF_STATE = Object.freeze({ [S_BUY_NOW]: 'TDFS_BINNS', [S_MAKE_OFFER]: 'TDFS_BINNS2', [S_UNLISTED]: 'TDFS_DASLNC' });
const LANDER_HOST = 'forsale.godaddy.com';

const ACTIVE_FLIPS = Object.freeze(['pending-confirm', 'pending-registry']);
const HOUR = 3600000;
const DAY = 86400000;
const DEFAULTS = Object.freeze({
  // Measured 2026-12-01: the parking front holds about 256 connections from one address (about 130,000
  // names a minute, sustained) and resets every connection above that; 512 and 1,024 were slower.
  budgetMs: 8 * 60000, concurrency: 256, minConcurrency: 4, batch: 1000, timeoutMs: 8000,
  // A new pass starts no sooner than this after the last one started.
  // Owner 2026-12-01: as fast as possible. Passes run back to back; the front's own refusals (halved
  // rate, blocked flag) are the only brake.
  passIntervalMs: 0,
  // The second unlisted check comes at least this long after the first.
  confirmGapMs: 1 * HOUR,
  // Registry window around the first unlisted sighting, and how long to keep looking.
  registryBeforeDays: 10, registryAfterDays: 3, registryWatchDays: 14, registryRecheckMs: 12 * HOUR, registryRetryMs: HOUR,
  // A last-changed date this close to the registration anniversary, with no transfer, is a renewal.
  renewalDays: 2,
  maxFlipsPerRun: 400, flipConcurrency: 4,
  // A batch with more than this share unreadable is a blocked batch: nothing is written and the cursor stays.
  blockedShare: 0.5, blockedMinBatch: 20, maxBlockedBatches: 5, backoffMs: 2000, maxBackoffMs: 10 * 60000,
});

function ensureListingSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      domain TEXT PRIMARY KEY, uday INTEGER NOT NULL, state INTEGER NOT NULL DEFAULT 0,
      checked_at INTEGER NOT NULL DEFAULT 0, listed_at INTEGER, listed_state INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${FLIPS_TABLE} (
      domain TEXT PRIMARY KEY, status TEXT NOT NULL, listed_state INTEGER, listed_at INTEGER,
      first_unlisted_at INTEGER NOT NULL, confirmed_at INTEGER, lander_checked_at INTEGER,
      registry_checked_at INTEGER, registry_json TEXT, note TEXT, updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${FLIPS_TABLE}_status ON ${FLIPS_TABLE}(status, first_unlisted_at);
    CREATE TABLE IF NOT EXISTS ${SALES_TABLE} (
      domain TEXT PRIMARY KEY, day TEXT NOT NULL, ledger_id INTEGER, found_at INTEGER NOT NULL, evidence_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${SALES_TABLE}_day ON ${SALES_TABLE}(day);
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  `);
}

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
// The zones this lane sweeps (owner 2026-12-01: only .com and .ai matter to him). '*' sweeps every zone.
function sweptZones(env = process.env) {
  const raw = env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_ZONES === undefined ? 'com,ai' : String(env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_ZONES);
  const list = raw.split(',').map(z => z.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  return list.includes('*') || !list.length ? null : new Set(list);
}
// Lock contention on sale_watch.db is waited out with the reconstruction lane's own retry (12 tries, up to 30 s apart).
const lockRetry = (name, fn) => require('./sale-watch-reconstruction').withLockRetry(`listing.${name}`, async () => fn(), { retries: 12 });
// The same wait for the lane's synchronous write batches (child process: blocking here blocks nothing else).
function lockRetrySync(fn, { retries = 12 } = {}) {
  const { isLockError } = require('./sale-watch-reconstruction');
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); } catch (error) {
      if (!isLockError(error) || attempt >= retries) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(30000, 500 * 2 ** attempt));
    }
  }
}
const dayNumber = day => Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY);
const lastLabel = domain => String(domain).slice(String(domain).lastIndexOf('.') + 1);

function metaReader(db) {
  const get = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`);
  return key => { const row = get.get(key); return row ? row.value : null; };
}
function metaWriter(db) {
  const set = db.prepare(`INSERT INTO ${META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  return (key, value) => lockRetrySync(() => set.run(key, value == null ? null : String(value)));
}
function parseJson(text, fallback = null) { try { return text ? JSON.parse(text) : fallback; } catch (_) { return fallback; } }

// ── pure pieces ───────────────────────────────────────────────────────────

/**
 * Reads the Location header of a name's /lander redirect.
 * Returns { state: 'buy_now' | 'make_offer' | 'unlisted' | 'unknown', code }.
 * code is the traffic_type verbatim (null when there is none). Anything that
 * is not the for-sale lander of this exact name is 'unknown'.
 */
function parseLanderLocation(location, domain = null) {
  const unknown = (code = null) => ({ state: 'unknown', code });
  if (typeof location !== 'string' || !location) return unknown();
  let url;
  try { url = new URL(location); } catch (_) { return unknown(); }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== LANDER_HOST) return unknown();
  const match = /^\/forsale\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) return unknown();
  let named;
  try { named = decodeURIComponent(match[1]).toLowerCase(); } catch (_) { return unknown(); }
  if (domain && named !== String(domain).toLowerCase()) return unknown();
  const raw = url.searchParams.get('traffic_type');
  const code = raw ? raw.slice(0, 64) : null;
  if (!code) return unknown();
  const state = Object.prototype.hasOwnProperty.call(LANDER_CODES, code) ? LANDER_CODES[code] : 'unknown';
  return { state, code };
}

/**
 * The state transition for one check of one name.
 *   row     the stored row ({ state, listed_at, listed_state }) or null
 *   result  parseLanderLocation's answer
 * Returns { changed, row, flip } where flip is 'open' (listed -> unlisted),
 * 'cancel' (unlisted -> listed) or null. An unknown result changes nothing.
 */
function nextListingState(row, result, nowMs) {
  const prior = row || { state: S_UNSEEN, listed_at: null, listed_state: null };
  const next = STATE_OF[result && result.state];
  if (!next) return { changed: false, row: prior, flip: null };
  if (next === S_UNLISTED) {
    const wasListed = prior.state === S_BUY_NOW || prior.state === S_MAKE_OFFER;
    return {
      changed: true,
      row: { state: S_UNLISTED, checked_at: nowMs, listed_at: wasListed ? prior.listed_at : (prior.state === S_UNLISTED ? prior.listed_at : null), listed_state: wasListed ? prior.listed_state : (prior.state === S_UNLISTED ? prior.listed_state : null) },
      // A name first seen unlisted (unseen -> unlisted) opens nothing.
      flip: wasListed ? 'open' : null,
    };
  }
  return { changed: true, row: { state: next, checked_at: nowMs, listed_at: nowMs, listed_state: next }, flip: prior.state === S_UNLISTED ? 'cancel' : null };
}

const eventKind = action => String(action || '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * Whether the registry record changed around the flip. `rdap` is the shared
 * reader's evidence (sale-watch-evidence.js rdapEvidence: events, statuses).
 * Returns { changed, event, date, reason }.
 */
function registryChange(rdap, firstUnlistedAtMs, options = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!rdap || rdap.error) return { changed: false, event: null, date: null, reason: 'registry unreadable' };
  const events = Array.isArray(rdap.events) ? rdap.events : [];
  const lo = firstUnlistedAtMs - o.registryBeforeDays * DAY;
  const hi = firstUnlistedAtMs + o.registryAfterDays * DAY;
  const inWindow = date => { const t = Date.parse(date); return Number.isFinite(t) && t >= lo && t <= hi; };
  const dated = kind => events.filter(e => eventKind(e.action) === kind && Number.isFinite(Date.parse(e.date))).map(e => e.date).sort();
  // A name registered inside the window is a new registration, not a sale.
  if (dated('registration').some(inWindow)) return { changed: false, event: 'registration', date: dated('registration').at(-1), reason: 'registered inside the window' };
  const transfer = dated('transfer').filter(inWindow).at(-1);
  if (transfer) return { changed: true, event: 'transfer', date: transfer, reason: null };
  const changed = dated('lastchanged').filter(inWindow).at(-1);
  if (!changed) return { changed: false, event: null, date: dated('lastchanged').at(-1) || null, reason: 'no registry change in the window' };
  // The registry also stamps a record when it renews: a change on the
  // registration anniversary, with no transfer, says nothing about a sale.
  const changedMs = Date.parse(changed);
  for (const anchor of [...dated('registration'), ...dated('expiration')]) {
    const a = new Date(anchor);
    for (const year of [new Date(changedMs).getUTCFullYear() - 1, new Date(changedMs).getUTCFullYear(), new Date(changedMs).getUTCFullYear() + 1]) {
      const anniversary = Date.UTC(year, a.getUTCMonth(), a.getUTCDate());
      if (Math.abs(changedMs - anniversary) <= o.renewalDays * DAY) return { changed: false, event: 'last changed', date: changed, reason: 'change falls on the renewal anniversary' };
    }
  }
  return { changed: true, event: 'last changed', date: changed, reason: null };
}

/** True when every resolved nameserver is one of the provider's (nameserver-classes.js). */
function onProviderNameservers(hosts, provider = PROVIDER) {
  const list = (Array.isArray(hosts) ? hosts : []).map(h => String(h || '').toLowerCase().replace(/\.$/, '')).filter(Boolean);
  if (!list.length) return false;
  const own = providerHosts(provider);
  return list.every(h => own.has(h));
}

const providerHostCache = new Map();
function providerHosts(provider = PROVIDER) {
  if (!providerHostCache.has(provider)) {
    const { SELLER_NAMESERVERS } = require('./nameserver-classes');
    providerHostCache.set(provider, new Set(SELLER_NAMESERVERS.filter(e => e.provider === provider).map(e => String(e.nameserver).toLowerCase().replace(/\.$/, ''))));
  }
  return providerHostCache.get(provider);
}

/**
 * The sale decision for one flip, from what was just observed.
 *   flip         { listed_state, listed_at, first_unlisted_at, confirmed_at }
 *   lander       this check's parseLanderLocation answer
 *   nameservers  the name's live nameservers, or null when they could not be read
 *   rdap         the registry evidence, or null when it was not read
 * Returns { status, note?, registry?, evidence? }: status is the flip's next
 * status ('pending-confirm' | 'pending-registry' | 'sold' | 'cancelled' |
 * 'left' | 'closed'). Only 'sold' is a sale.
 */
function saleDecision({ flip, lander, nameservers = null, rdap = null, nowMs }, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const keep = flip.status || 'pending-confirm';
  if (!flip.listed_at || !flip.listed_state) return { status: 'closed', note: 'never seen listed' };
  if (!lander || lander.state === 'unknown') return { status: keep, note: 'listing check unreadable' };
  if (lander.state !== 'unlisted') return { status: 'cancelled', note: 'listed again' };
  if (nowMs - flip.first_unlisted_at < o.confirmGapMs) return { status: keep, note: 'waiting for the second check' };
  const watchOver = nowMs - flip.first_unlisted_at > o.registryWatchDays * DAY;
  if (nameservers == null) return watchOver ? { status: 'closed', confirmed: true, note: 'no registry change in 14 days' } : { status: 'pending-registry', confirmed: true, note: 'nameservers unreadable' };
  if (!onProviderNameservers(nameservers)) return { status: 'left', confirmed: true, note: 'left Afternic nameservers' };
  if (!rdap) return watchOver ? { status: 'closed', confirmed: true, note: 'no registry change in 14 days' } : { status: 'pending-registry', confirmed: true };
  const registry = registryChange(rdap, flip.first_unlisted_at, o);
  const summary = { event: registry.event, date: registry.date, reason: registry.reason, registrar: rdap.registrar || null, sourceUrl: rdap.sourceUrl || null, checkedAt: rdap.checkedAt || new Date(nowMs).toISOString(), error: rdap.error || null };
  if (!registry.changed) {
    if (rdap.error) return { status: watchOver ? 'closed' : 'pending-registry', confirmed: true, registry: summary, registryFailed: true, note: watchOver ? 'no registry change in 14 days' : 'registry unreadable' };
    return { status: watchOver ? 'closed' : 'pending-registry', confirmed: true, registry: summary, note: watchOver ? 'no registry change in 14 days' : registry.reason };
  }
  const confirmedAt = flip.confirmed_at || nowMs;
  return {
    status: 'sold', confirmed: true, registry: summary,
    evidence: {
      lane: 'afternic-listing', reason: REASON, saleDay: isoDay(flip.first_unlisted_at),
      listed: { state: STATE_NAMES[flip.listed_state], code: CODE_OF_STATE[flip.listed_state], checkedAt: new Date(flip.listed_at).toISOString() },
      unlisted: { code: lander.code, firstCheckedAt: new Date(flip.first_unlisted_at).toISOString(), secondCheckedAt: new Date(confirmedAt).toISOString() },
      nameservers: nameservers.map(h => String(h).toLowerCase().replace(/\.$/, '')).sort(),
      registry: { event: registry.event, date: registry.date, registrar: summary.registrar, sourceUrl: summary.sourceUrl, checkedAt: summary.checkedAt },
    },
  };
}

// ── the lander client ─────────────────────────────────────────────────────

async function mapLimit(values, limit, mapper) {
  const out = new Array(values.length);
  let next = 0;
  const run = async () => { for (;;) { const i = next; next += 1; if (i >= values.length) return; out[i] = await mapper(values[i], i); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, values.length)) }, run));
  return out;
}

/**
 * Reads /lander redirects over kept-alive connections to the parking front.
 * The front's addresses are resolved from a name in the universe (never
 * hardcoded); every request goes to one of them with the name in the Host
 * header. Concurrency is this source's own: ease() when connections are refused,
 * halve() after a blocked batch, recover() after a clean one.
 */
function createLanderClient(options = {}) {
  const https = require('node:https');
  const dns = require('node:dns').promises;
  const max = Math.max(1, Number(options.concurrency) || DEFAULTS.concurrency);
  const min = Math.max(1, Math.min(max, Number(options.minConcurrency) || DEFAULTS.minConcurrency));
  const timeoutMs = Number(options.timeoutMs) || DEFAULTS.timeoutMs;
  const resolve4 = options.resolve4 || (name => dns.resolve4(name));
  // A run starts at the rate the last run ended on, so a refused rate is not retried from the top every run.
  let concurrency = Math.max(min, Math.min(max, Number(options.startConcurrency) || max));
  let front = null; // { addresses, servername }
  let agent = null;
  let turn = 0;
  let ceiling = max;
  let probeIn = 0;
  const requestOnce = (address, servername, domain) => new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    const req = https.request({
      host: address, port: 443, method: 'GET', path: '/lander', servername, agent, timeout: timeoutMs,
      headers: { Host: domain, 'User-Agent': 'Mozilla/5.0 (compatible; DomainScout/1.0)', Accept: '*/*', Connection: 'keep-alive' },
    }, res => {
      const status = res.statusCode || 0;
      const location = res.headers.location || null;
      res.resume(); // the body is never read; draining it frees the connection
      res.on('end', () => finish({ status, location }));
      res.on('error', () => finish({ status, location }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', error => finish({ status: 0, location: null, error: error.code || error.message }));
    req.end();
  });
  const interpret = (domain, answer) => {
    if (answer.status >= 300 && answer.status < 400 && answer.location) return { ...parseLanderLocation(answer.location, domain), status: answer.status };
    return { state: 'unknown', code: null, status: answer.status, blocked: answer.status === 403 || answer.status === 429, error: answer.error || null };
  };
  return {
    get concurrency() { return concurrency; },
    get front() { return front; },
    halve() { concurrency = Math.max(min, Math.floor(concurrency / 2)); return concurrency; },
    // The front's ceiling differs by source address (2026-12-01: about 256 connections from one network,
    // about 64 from production), so the client finds it: a few more connections after every clean batch,
    // a quarter fewer when connections are refused, and the refused rate is not tried again for 100 batches.
    recover() { probeIn -= 1; if (probeIn <= 0) ceiling = max; concurrency = Math.max(min, Math.min(max, ceiling, concurrency + 4)); return concurrency; },
    ease() { ceiling = Math.max(min, concurrency - 4); probeIn = 100; concurrency = Math.max(min, Math.floor(concurrency * 0.75)); return concurrency; },
    /** Finds the front from the first candidate name that resolves and answers a lander redirect. */
    async ensureFront(candidates) {
      if (front) return front;
      if (!agent) agent = new https.Agent({ keepAlive: true, maxSockets: max, maxFreeSockets: max });
      for (const name of (candidates || []).slice(0, 36)) {
        let addresses = [];
        try { addresses = await resolve4(name); } catch (_) { addresses = []; }
        if (!addresses.length) continue;
        const answer = await requestOnce(addresses[0], name, name);
        if (answer.status >= 300 && answer.status < 400 && parseLanderLocation(answer.location, name).code) { front = { addresses, servername: name }; return front; }
      }
      return null;
    },
    async check(domain) {
      if (!front) return { state: 'unknown', code: null, status: 0, error: 'no-front' };
      turn += 1;
      return interpret(domain, await requestOnce(front.addresses[turn % front.addresses.length], front.servername, domain));
    },
    close() { try { agent && agent.destroy(); } catch (_) { /* advisory */ } agent = null; front = null; },
  };
}

// ── the universe ──────────────────────────────────────────────────────────

/**
 * Brings the lane's universe (every name on Afternic nameservers) up to the
 * newest captured day.
 *   * The live source is the daily zone capture: the archived zone snapshots
 *     of the latest complete capture in the evidence store
 *     (universe-snapshots.js; `<prefix>/latest.json`, the object the web
 *     deployment itself materializes each day; connection from
 *     DOMAINSCOUT_EVIDENCE_S3_*). Every zone is streamed through the movement
 *     lane's own delegation reader, one name at a time: memory is one gunzip
 *     window and a 5,000-name write batch, whatever the zone's size.
 *   * zone_ns_universe_hits (zone-ns-universe.js) is a first-day seed only:
 *     used once, when the lane has no universe yet and no capture can be read.
 *     Production holds a single old day of it (2026-09-02).
 * A name keeps its listing state across days; only its universe day moves. A
 * name that is no longer on Afternic nameservers keeps an older day and the
 * sweep drops it. Returns { refreshed, day, names, source, zones, failed }.
 */
async function refreshListingUniverse(db, options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const pause = options.pause || (() => new Promise(resolve => setImmediate(resolve)));
  ensureListingSchema(db);
  const metaGet = metaReader(db);
  const metaSet = metaWriter(db);
  const have = metaGet('universe_day');
  const upsert = db.prepare(`INSERT INTO ${TABLE}(domain, uday) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET uday = excluded.uday WHERE ${TABLE}.uday < excluded.uday`);
  let names = 0;
  let buffer = [];
  // sale_watch.db has other writers (the wave, the indexer, the site sweep). A busy database is waited
  // out, never a failed zone (2026-12-01: the first production refresh lost .com to "database is locked").
  const write = db.transaction((rows, uday) => { for (const name of rows) upsert.run(name, uday); });
  const flush = (rows, uday) => lockRetry('universe', () => write.immediate(rows, uday));
  const put = async (name, uday) => { buffer.push(name); names += 1; if (buffer.length >= 2000) { const rows = buffer; buffer = []; await flush(rows, uday); await pause(); } };
  const finish = async (day, source, zones, failed) => {
    if (buffer.length) { const rows = buffer; buffer = []; await flush(rows, dayNumber(day)); }
    metaSet('universe_day', day);
    metaSet('universe_names', names);
    metaSet('universe_source', source);
    metaSet('universe_zones', JSON.stringify(zones));
    metaSet('universe_failed_zones', JSON.stringify(failed));
    metaSet('universe_refreshed_at', new Date(clock()).toISOString());
    return { refreshed: true, day, names, source, zones: zones.length, failed };
  };

  // Stored seller-nameserver universe.
  const hitsDb = options.zoneHitsDb || null;
  let hitsDay = null;
  if (hitsDb) {
    try { hitsDay = (hitsDb.prepare("SELECT day FROM zone_ns_universe_runs WHERE status = 'complete' ORDER BY day DESC LIMIT 1").get() || {}).day || null; } catch (_) { hitsDay = null; }
  }
  // Archived zone snapshots.
  const store = options.store || null;
  let capture = null;
  const wanted = options.zones === undefined ? sweptZones(options.env || process.env) : options.zones;
  const observedMissing = [];
  if (store) {
    const snapshots = require('./universe-snapshots');
    const prefix = options.prefix || snapshots.PREFIX;
    try {
      metaSet('universe_error', null);
      let latest = await snapshots.getJson(store, `${prefix}/latest.json`);
      if (latest && latest.complete && !Array.isArray(latest.zones) && latest.runId) latest = await snapshots.getJson(store, `${prefix}/runs/${latest.day}/${latest.runId}/manifest.json`);
      if (latest && latest.complete && Array.isArray(latest.zones) && /^\d{4}-\d{2}-\d{2}$/.test(latest.day || '')) capture = latest;
      // Zones with no published zone file (.ai, .si: observed-zones.js) publish the same delegation
      // snapshot under their own key. Each one's latest complete day joins the capture, so a name on
      // Afternic nameservers in such a zone is swept like any other.
      if (capture) {
        const observed = options.observedZones || require('./observed-zones').observedZones(options.env || process.env);
        const inCapture = new Set(capture.zones.map(zone => zone && zone.tld));
        const extra = [];
        for (const tld of observed) {
          if (wanted && !wanted.has(tld)) continue;
          if (inCapture.has(tld)) continue;
          try {
            const run = await snapshots.getJson(store, `${prefix}/observed/${tld}/latest.json`);
            const snapshot = run && run.complete && run.receipt && run.receipt.snapshot;
            // A capture more than three days behind is not this day's zone: its names stay as they are.
            if (snapshot && /^\d{4}-\d{2}-\d{2}$/.test(run.day || '') && dayNumber(capture.day) - dayNumber(run.day) <= 3) extra.push({ tld, snapshot, observedDay: run.day });
            else observedMissing.push({ zone: tld, error: snapshot ? `latest observed day ${run.day}` : 'no complete observed capture' });
          } catch (error) { observedMissing.push({ zone: tld, error: String(error && error.message || error).slice(0, 200) }); }
        }
        if (extra.length) capture = { ...capture, zones: [...capture.zones, ...extra] };
      }
    } catch (error) { metaSet('universe_error', `capture manifest: ${error.message}`); }
  }
  if (!store) metaSet('universe_error', 'evidence store not configured (DOMAINSCOUT_EVIDENCE_S3_*): the daily zone capture cannot be read');
  else if (!capture && !metaGet('universe_error')) metaSet('universe_error', 'no complete zone capture published in the evidence store');
  // The capture is the source. The stored seller-nameserver day only seeds a lane that has nothing yet.
  const newest = capture ? capture.day : (!have ? hitsDay : null);
  if (!newest) return { refreshed: false, reason: have ? 'no-capture' : 'no-universe-source', day: have };
  // A zone that was not readable when the day was loaded (a capture that finished later, a failed read)
  // joins the same day: only the zones still missing are read.
  const loaded = new Set(have && have >= newest ? parseJson(metaGet('universe_zones'), []) : []);
  if (have && have >= newest) {
    const late = capture && capture.day === have ? capture.zones.filter(zone => zone && zone.tld && zone.snapshot && (!wanted || wanted.has(zone.tld)) && !loaded.has(zone.tld)) : [];
    if (!late.length) { if (capture) metaSet('universe_error', null); return { refreshed: false, reason: 'current', day: have }; }
    names = Number(metaGet('universe_names')) || 0;
  }
  const uday = dayNumber(newest);
  const own = providerHosts(PROVIDER);

  if (capture && capture.day === newest) {
    const snapshots = require('./universe-snapshots');
    const { delegations } = require('./zone-ns-movement');
    const zones = [];
    const failed = [];
    let added = 0;
    for (const zone of capture.zones) {
      if (!zone || !zone.tld || !zone.snapshot) continue;
      if (wanted && !wanted.has(zone.tld)) continue;
      if (loaded.has(zone.tld)) { zones.push(zone.tld); continue; }
      added += 1;
      try {
        const source = await snapshots.verifiedObjectStream(store, zone.snapshot, options.signal);
        for await (const entry of delegations(source, { zone: zone.tld, signal: options.signal })) {
          if (entry.ns.some(host => own.has(host))) await put(entry.name, uday);
        }
        zones.push(zone.tld);
      } catch (error) { added -= 1; failed.push({ zone: zone.tld, error: String(error && error.message || error).slice(0, 200) }); }
    }
    // A capture whose zones could not be read is not a universe day.
    // A retry of the day's missing zones that read none of them changes nothing.
    if (loaded.size && !added) { metaSet('universe_failed_zones', JSON.stringify([...failed, ...observedMissing])); metaSet('universe_error', null); return { refreshed: false, reason: 'current', day: have, failed: [...failed, ...observedMissing] }; }
    if (!zones.length) { metaSet('universe_error', `no zone of ${newest} could be read`); return { refreshed: false, reason: 'capture-unreadable', day: have, failed }; }
    metaSet('universe_error', null);
    return finish(newest, 'zone-snapshots', zones, [...failed, ...observedMissing]);
  }

  const page = hitsDb.prepare('SELECT domain, provider FROM zone_ns_universe_hits WHERE day = ? AND domain > ? ORDER BY domain LIMIT 5000');
  let after = '';
  for (;;) {
    const rows = page.all(newest, after);
    if (!rows.length) break;
    for (const row of rows) if (row.provider === PROVIDER) await put(row.domain, uday);
    after = rows[rows.length - 1].domain;
  }
  return finish(newest, 'zone-ns-universe-seed', ['com'], []);
}

// ── flips ─────────────────────────────────────────────────────────────────

/**
 * Follows the open flips: the second listing check, the nameserver check and
 * the registry read, then the sale decision. A sale is written to the Sale
 * Watch ledger (verdict 'sold', classification 'listing-closed') and to
 * sale_watch_listing_sales with its evidence, in one transaction.
 * deps: checkLander(domain), resolveNs(domain) -> hosts | null, inspectRdap(domain).
 */
async function processFlips(db, deps, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const ledger = require('./sale-watch-ledger');
  const counts = { flips: 0, checked: 0, cancelled: 0, left: 0, closed: 0, sold: 0, registryReads: 0, registryFailed: 0 };
  const now0 = clock();
  const due = [];
  for (const status of ACTIVE_FLIPS) {
    const rows = db.prepare(`SELECT * FROM ${FLIPS_TABLE} WHERE status = ? ORDER BY first_unlisted_at LIMIT ?`).all(status, o.maxFlipsPerRun);
    counts.flips += rows.length;
    for (const flip of rows) {
      if (status === 'pending-confirm' && now0 - flip.first_unlisted_at < o.confirmGapMs) continue;
      if (status === 'pending-registry' && flip.registry_checked_at && now0 - flip.registry_checked_at < o.registryRecheckMs) continue;
      due.push(flip);
    }
  }
  if (!due.length) return counts;
  const update = db.prepare(`UPDATE ${FLIPS_TABLE} SET status = @status, confirmed_at = @confirmed_at, lander_checked_at = @lander_checked_at, registry_checked_at = @registry_checked_at, registry_json = @registry_json, note = @note, updated_at = @updated_at WHERE domain = @domain`);
  const relist = db.prepare(`UPDATE ${TABLE} SET state = ?, checked_at = ?, listed_at = ?, listed_state = ? WHERE domain = ?`);
  const saveSale = db.prepare(`INSERT INTO ${SALES_TABLE}(domain, day, ledger_id, found_at, evidence_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET day = excluded.day, ledger_id = excluded.ledger_id, found_at = excluded.found_at, evidence_json = excluded.evidence_json`);
  let ledgerReady = false;
  await mapLimit(due.slice(0, o.maxFlipsPerRun), o.flipConcurrency, async flip => {
    const lander = await deps.checkLander(flip.domain);
    let nameservers = null;
    let rdap = null;
    const unlistedLongEnough = lander && lander.state === 'unlisted' && clock() - flip.first_unlisted_at >= o.confirmGapMs;
    if (unlistedLongEnough) {
      try { nameservers = await deps.resolveNs(flip.domain); } catch (_) { nameservers = null; }
      if (nameservers && onProviderNameservers(nameservers)) {
        try { rdap = await deps.inspectRdap(flip.domain); counts.registryReads += 1; } catch (error) { rdap = { error: String(error && error.message || error) }; }
      }
    }
    const nowMs = clock();
    const decision = saleDecision({ flip, lander, nameservers, rdap, nowMs }, o);
    counts.checked += 1;
    if (decision.registryFailed) counts.registryFailed += 1;
    const fields = {
      domain: flip.domain, status: decision.status,
      confirmed_at: flip.confirmed_at || (decision.confirmed ? nowMs : null),
      lander_checked_at: lander && lander.state !== 'unknown' ? nowMs : flip.lander_checked_at,
      // An unreadable registry is read again in an hour, a readable one in twelve.
      registry_checked_at: rdap ? (decision.registryFailed ? nowMs - o.registryRecheckMs + o.registryRetryMs : nowMs) : flip.registry_checked_at,
      registry_json: decision.registry ? JSON.stringify(decision.registry) : flip.registry_json,
      note: decision.note || null, updated_at: nowMs,
    };
    lockRetrySync(() => db.transaction(() => {
      if (decision.status === 'sold') {
        if (!ledgerReady) { ledger.ensureLedgerSchema(db); ledgerReady = true; }
        const day = decision.evidence.saleDay;
        const ledgerId = ledger.writeLedgerRow(db, { domain: flip.domain, day, verdict: 'sold', classification: CLASSIFICATION, src: ledger.SRC_ASSESSMENT, now: nowMs });
        saveSale.run(flip.domain, day, ledgerId, nowMs, JSON.stringify(decision.evidence));
        counts.sold += 1;
      } else if (decision.status === 'cancelled') {
        relist.run(STATE_OF[lander.state], nowMs, nowMs, STATE_OF[lander.state], flip.domain);
        counts.cancelled += 1;
      } else if (decision.status === 'left') counts.left += 1;
      else if (decision.status === 'closed') counts.closed += 1;
      update.run(fields);
    }).immediate());
  });
  return counts;
}

// ── the sweep ─────────────────────────────────────────────────────────────

/**
 * Sweeps for up to budgetMs: follows the open flips, then walks the universe
 * from the saved cursor, one /lander read per name. Returns the run's counts.
 * options: client (createLanderClient), resolveNs, inspectRdap, clock, sleep.
 */
async function runListingSweep(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const sleep = o.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  ensureListingSchema(db);
  const metaGet = metaReader(db);
  const metaSet = metaWriter(db);
  const started = clock();
  const counts = { examined: 0, checked: 0, listed: 0, unlisted: 0, unknown: 0, opened: 0, cancelled: 0, dropped: 0, blockedBatches: 0, blocked: false, passCompleted: false, idle: null, codes: {}, unknownCodes: {}, flips: null };
  const universeDay = metaGet('universe_day');
  const finish = extra => {
    const ms = clock() - started;
    if (client && counts.examined) { try { metaSet('concurrency', client.concurrency); } catch (_) { /* advisory */ } }
    const out = { ...counts, ...extra, cursor: metaGet('cursor') || '', ms, perMinute: ms > 0 ? Math.round(counts.checked / (ms / 60000)) : 0, concurrency: client ? client.concurrency : null };
    return out;
  };
  let client = null;
  if (!universeDay) return finish({ idle: 'no-universe' });
  const udayNow = dayNumber(universeDay);
  const covered = new Set(parseJson(metaGet('universe_zones'), []));
  const wanted = o.zones === undefined ? sweptZones(o.env || process.env) : o.zones;
  client = o.client || createLanderClient({ concurrency: o.concurrency, minConcurrency: o.minConcurrency, timeoutMs: o.timeoutMs, startConcurrency: Number(metaGet('concurrency')) || undefined });
  const ownClient = !o.client;
  const page = db.prepare(`SELECT domain, uday, state, checked_at, listed_at, listed_state FROM ${TABLE} WHERE domain > ? ORDER BY domain LIMIT ?`);
  const save = db.prepare(`UPDATE ${TABLE} SET state = ?, checked_at = ?, listed_at = ?, listed_state = ? WHERE domain = ?`);
  const drop = db.prepare(`DELETE FROM ${TABLE} WHERE domain = ?`);
  const flipGet = db.prepare(`SELECT status FROM ${FLIPS_TABLE} WHERE domain = ?`);
  const flipOpen = db.prepare(`INSERT INTO ${FLIPS_TABLE}(domain, status, listed_state, listed_at, first_unlisted_at, updated_at) VALUES (?, 'pending-confirm', ?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET status = 'pending-confirm', listed_state = excluded.listed_state, listed_at = excluded.listed_at, first_unlisted_at = excluded.first_unlisted_at,
      confirmed_at = NULL, lander_checked_at = NULL, registry_checked_at = NULL, registry_json = NULL, note = NULL, updated_at = excluded.updated_at
    WHERE ${FLIPS_TABLE}.status NOT IN ('sold', 'pending-confirm', 'pending-registry')`);
  const flipClose = db.prepare(`UPDATE ${FLIPS_TABLE} SET status = ?, note = ?, updated_at = ? WHERE domain = ? AND status IN ('pending-confirm', 'pending-registry')`);
  try {
    let cursor = metaGet('cursor') || '';
    // Names from three places in the walk, so a run of dead names at the cursor cannot hide the front.
    const front = await client.ensureFront([...new Set([cursor, '', 'm'].flatMap(from => page.all(from, 12).map(r => r.domain)))]);
    if (!front) {
      counts.blocked = true;
      metaSet('blocked', JSON.stringify({ at: new Date(clock()).toISOString(), reason: 'parking front not reachable' }));
      return finish({ idle: 'no-front' });
    }
    // Open flips first: they are few, and a sale waits on them.
    if (o.resolveNs && o.inspectRdap) counts.flips = await processFlips(db, { checkLander: domain => client.check(domain), resolveNs: o.resolveNs, inspectRdap: o.inspectRdap }, o);

    // A pass starts no sooner than passIntervalMs after the last one started (0: back to back).
    if (!cursor) {
      const lastStart = Date.parse(metaGet('pass_started_at') || '');
      if (Number.isFinite(lastStart) && metaGet('pass_completed_at') && clock() - lastStart < o.passIntervalMs) return finish({ idle: 'pass-current' });
      metaSet('pass_started_at', new Date(clock()).toISOString());
      metaSet('pass_checked', 0);
    }
    let blockedRun = 0;
    let passChecked = Number(metaGet('pass_checked')) || 0;
    while (clock() - started < o.budgetMs) {
      const rows = page.all(cursor, o.batch);
      if (!rows.length) {
        const passStart = Date.parse(metaGet('pass_started_at') || '') || started;
        const minutes = Math.max(1 / 60, (clock() - passStart) / 60000);
        metaSet('cursor', '');
        metaSet('pass_completed_at', new Date(clock()).toISOString());
        metaSet('last_pass', JSON.stringify({ startedAt: new Date(passStart).toISOString(), completedAt: new Date(clock()).toISOString(), names: passChecked, minutes: Math.round(minutes), perMinute: Math.round(passChecked / minutes), universeDay }));
        counts.passCompleted = true;
        break;
      }
      counts.examined += rows.length;
      const stale = [];
      const due = [];
      for (const row of rows) {
        // Not in the newest universe day of a zone that day covers: the name left Afternic nameservers.
        // A name in a zone this lane does not sweep is dropped the same way.
        if ((row.uday < udayNow && covered.has(lastLabel(row.domain))) || (wanted && !wanted.has(lastLabel(row.domain)))) stale.push(row); else due.push(row);
      }
      const results = await mapLimit(due, client.concurrency, row => client.check(row.domain));
      // Refused connections (reset, timed out, 403, 429) are the front's ceiling: ease off and read those
      // names again at the lower rate, so a refusal costs a retry and never a lost batch.
      const refused = [];
      results.forEach((r, i) => { if (!r || (!r.code && (r.error || r.blocked || !r.status))) refused.push(i); });
      if (!refused.length) client.recover();
      else {
        if (refused.length / due.length > 0.02) (client.ease || client.halve).call(client);
        await sleep(500);
        const again = await mapLimit(refused, client.concurrency, i => client.check(due[i].domain));
        refused.forEach((i, k) => { results[i] = again[k]; });
      }
      const unreadable = results.filter(r => !r || r.state === 'unknown' && !r.code).length;
      if (due.length >= o.blockedMinBatch && unreadable / due.length > o.blockedShare) {
        // Blocked or failing: nothing is written, the cursor stays, the rate is halved.
        counts.blockedBatches += 1;
        blockedRun += 1;
        counts.blocked = true;
        const statuses = {};
        for (const r of results) { const k = r && (r.error || r.status) || 'none'; statuses[k] = (statuses[k] || 0) + 1; }
        metaSet('blocked', JSON.stringify({ at: new Date(clock()).toISOString(), reason: 'most checks unreadable', statuses, concurrency: client.halve() }));
        if (blockedRun >= o.maxBlockedBatches) break;
        await sleep(Math.min(o.maxBackoffMs, o.backoffMs * 2 ** (blockedRun - 1)));
        continue;
      }
      if (blockedRun) { blockedRun = 0; }
      const at = clock();
      lockRetrySync(() => db.transaction(() => {
        for (const row of stale) {
          drop.run(row.domain);
          flipClose.run('left', 'left Afternic nameservers', at, row.domain);
          counts.dropped += 1;
        }
        due.forEach((row, i) => {
          const result = results[i];
          if (result && result.code) counts.codes[result.code] = (counts.codes[result.code] || 0) + 1;
          const step = nextListingState(row, result, at);
          if (!step.changed) {
            counts.unknown += 1;
            if (result && result.code) counts.unknownCodes[result.code] = (counts.unknownCodes[result.code] || 0) + 1;
            return;
          }
          counts.checked += 1;
          if (step.row.state === S_UNLISTED) counts.unlisted += 1; else counts.listed += 1;
          save.run(step.row.state, step.row.checked_at, step.row.listed_at, step.row.listed_state, row.domain);
          if (step.flip === 'open') {
            const held = flipGet.get(row.domain);
            if (!held || !['sold', ...ACTIVE_FLIPS].includes(held.status)) { flipOpen.run(row.domain, row.listed_state, row.listed_at, at, at); counts.opened += 1; }
          } else if (step.flip === 'cancel') {
            counts.cancelled += Number(flipClose.run('cancelled', 'listed again', at, row.domain).changes) || 0;
          }
        });
        cursor = rows[rows.length - 1].domain;
        metaSet('cursor', cursor);
        passChecked += due.length;
        metaSet('pass_checked', passChecked);
      }).immediate());
      await new Promise(resolve => setImmediate(resolve));
    }
    if (!counts.blocked) metaSet('blocked', null);
    return finish({});
  } finally {
    if (ownClient) client.close();
  }
}

/** Records a run's result for health (called by the job after runListingSweep). */
function recordRun(db, result, at = Date.now()) {
  try {
    const metaGet = metaReader(db);
    const metaSet = metaWriter(db);
    metaSet('last_run', JSON.stringify({ ...result, at: new Date(at).toISOString() }));
    // Codes this lane does not know, counted since the lane started.
    const known = parseJson(metaGet('unknown_codes'), {});
    for (const [code, n] of Object.entries(result.unknownCodes || {})) known[code] = (known[code] || 0) + n;
    if (Object.keys(result.unknownCodes || {}).length) metaSet('unknown_codes', JSON.stringify(known));
  } catch (_) { /* advisory */ }
}

/**
 * The lane's health, for the freshness contract. Read-only; meta rows, the
 * flips' status index and the sales table (both small). null when the lane
 * has never run on this database.
 */
function listingSweepStatus(db) {
  let meta;
  try { meta = Object.fromEntries(db.prepare(`SELECT key, value FROM ${META_TABLE}`).all().map(r => [r.key, r.value])); } catch (_) { return null; }
  const count = (sql, ...args) => { try { return Number(db.prepare(sql).get(...args).n) || 0; } catch (_) { return 0; } };
  const lastRun = parseJson(meta.last_run);
  return {
    universe: { day: meta.universe_day || null, names: Number(meta.universe_names) || 0, source: meta.universe_source || null, refreshedAt: meta.universe_refreshed_at || null, failedZones: parseJson(meta.universe_failed_zones, []).length, error: meta.universe_error || null },
    passStartedAt: meta.pass_started_at || null,
    lastFullPassAt: meta.pass_completed_at || null,
    lastPass: parseJson(meta.last_pass),
    namesPerMinute: lastRun && lastRun.perMinute != null ? lastRun.perMinute : null,
    lastRunAt: lastRun ? lastRun.at : null,
    blocked: parseJson(meta.blocked),
    unknownCodes: parseJson(meta.unknown_codes, {}),
    flipsPendingSecondCheck: count(`SELECT COUNT(*) AS n FROM ${FLIPS_TABLE} WHERE status = 'pending-confirm'`),
    flipsPendingRegistry: count(`SELECT COUNT(*) AS n FROM ${FLIPS_TABLE} WHERE status = 'pending-registry'`),
    salesFound: count(`SELECT COUNT(*) AS n FROM ${SALES_TABLE}`),
  };
}

// ── what the ledger reads ─────────────────────────────────────────────────

/** This lane's sale of a name ({ day, evidence }) or null. One point read. */
const saleReads = new WeakMap();
function listingSale(db, domain) {
  try {
    let read = saleReads.get(db);
    if (!read) { read = db.prepare(`SELECT day, evidence_json FROM ${SALES_TABLE} WHERE domain = ?`); saleReads.set(db, read); }
    const row = read.get(String(domain || '').toLowerCase());
    return row ? { day: row.day, reason: REASON, evidence: parseJson(row.evidence_json, {}) } : null;
  } catch (_) { return null; }
}

/** Sales this lane holds in the ledger per day of [from, to]: Map day -> count. One index range on a small table. */
function listingSaleDays(db, from, to) {
  const out = new Map();
  try {
    for (const row of db.prepare(`SELECT day FROM ${SALES_TABLE} WHERE day >= ? AND day <= ? AND ledger_id IS NOT NULL`).all(from, to)) out.set(row.day, (out.get(row.day) || 0) + 1);
  } catch (_) { /* the lane has not run on this database */ }
  return out;
}

module.exports = {
  sweptZones, TABLE, FLIPS_TABLE, SALES_TABLE, META_TABLE, PROVIDER, CLASSIFICATION, REASON, DEFAULTS, LANDER_CODES, ACTIVE_FLIPS,
  S_UNSEEN, S_BUY_NOW, S_MAKE_OFFER, S_UNLISTED,
  ensureListingSchema, parseLanderLocation, nextListingState, registryChange, onProviderNameservers, saleDecision,
  createLanderClient, refreshListingUniverse, processFlips, runListingSweep, recordRun, listingSweepStatus, listingSale, listingSaleDays,
};
