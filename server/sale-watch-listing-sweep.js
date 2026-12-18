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
//      event from 10 days before to 3 days after the first unlisted sighting),
//      and, for a plain last-changed, not before this lane last saw the name
//      listed: an edit made while the listing was still up did not close it. A
//      transfer event counts anywhere in the window. (2026-12-02: five names of one
//      owner, who had added the same verification nameserver to all of them at
//      12:52, were seen listed at 22:38-23:32, unlisted after midnight, and
//      counted as five sales on that 12:52 change.)
// A name first seen unlisted is never a sale. A flip with no registry change is
// not a sale (an owner can simply unlist); the registry is re-read for 14 days.
// A name listed again cancels the flip. A blocked, failed or unreadable check
// is "unknown" and changes nothing.
//
// Degraded answers. An address that reads too fast is not refused: the front
// answers it TDFS_DASLNC ("not listed") for every name, listed or not
// (2026-12-02: one address at about 100,000 names a minute was answered that way
// within two minutes, for 3.9 million names; production at 15-20,000 a minute
// never was). Such an answer cannot be told from a real one by itself, so every
// lease carries a few control names, names stored as listed from elsewhere in
// the universe. The checker reads them with the lease; when most of them come
// back "not listed" the whole report is refused and nothing is written.
//
// Storage (all reads are primary-key ranges or point reads). The lane's working tables live in their
// own file, sale_watch_listing.db, beside sale_watch.db: sale_watch.db has writers that hold its write
// lock for minutes at a time (the probe wave's ingest: 2026-12-01, every listing write, the in-cloud
// sweep's and the remote workers', sat 30-60 s behind it and the pass fell from 95,000 names a minute
// to 1,500). Only a confirmed sale is written to sale_watch.db (the ledger row and
// sale_watch_listing_sales, which the ledger reads), and that write waits its turn.
//   sale_watch_listing_sweep   one narrow row per name on Afternic nameservers:
//                              the lane's universe and its last listing state
//   sale_watch_listing_flips   names that went from listed to unlisted (few)
//   sale_watch_listing_sales   the sales this lane found, with their evidence
//   sale_watch_listing_meta    cursor, universe day, pass and health numbers
//   sale_watch_listing_leases  batches of the pass handed out and not yet reported
// Runs in child processes (db-jobs 'sale-watch-listing-sweep',
// 'sale-watch-listing-universe' and 'sale-watch-listing-remote'), never on the
// request thread.
//
// More than one source address: the parking front limits each address, so the
// pass is shared. Every checker, the in-cloud sweep and any remote worker
// (bin/listing-sweep-worker.mjs, through server/sale-watch-listing-remote.js),
// takes its names with claimListingBatch (a lease: the shared cursor moves on at
// once, so no two checkers read the same names) and saves what it read with
// applyListingResults (the one place a listing state is saved and a flip is
// opened). The cloud never waits on a remote worker: a lease not reported
// within leaseTtlMs is dropped and its names are read on the next pass.

const LISTING_DB_FILE = 'sale_watch_listing.db';
const TABLE = 'sale_watch_listing_sweep';
const FLIPS_TABLE = 'sale_watch_listing_flips';
const SALES_TABLE = 'sale_watch_listing_sales';
const META_TABLE = 'sale_watch_listing_meta';
const LEASES_TABLE = 'sale_watch_listing_leases';
// The in-cloud sweep's name as a checker; any other name is a remote worker.
const CLOUD_WORKER = 'cloud';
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
  // Measured 2026-12-01 from one home address: the parking front caps one source address at about 370
  // open connections (190 + 180 over its two addresses) and resets every new connection above that; an
  // established connection is never reset. Throughput follows the connections in flight: about 105,000
  // names a minute at 256, about 150,000 at the cap. The client holds exactly `concurrency` connections.
  // New connections are a second limit: opened hundreds in one second, many handshakes are reset even
  // below the cap; opened 8 to 25 a second, 2-6% are. The client opens at most openRate a second.
  budgetMs: 8 * 60000, concurrency: 64, minConcurrency: 4, batch: 1000, timeoutMs: 8000, openRate: 16,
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
  maxFlipsPerRun: 1200, flipConcurrency: 8,
  // A batch with more than this share unreadable is a blocked batch: nothing is written and the cursor stays.
  blockedShare: 0.5, blockedMinBatch: 20, maxBlockedBatches: 5, backoffMs: 2000, maxBackoffMs: 10 * 60000,
  // A lease not reported within this long is dropped: its names are read on the next pass.
  leaseTtlMs: 5 * 60000,
  // Remote workers: the largest lease, the lease a worker whose last report was mostly unreadable gets,
  // and how long after its last report a worker still counts toward the lane's rate.
  maxLease: 20000, blockedLease: 100, workerActiveMs: 3 * 60000,
  // Control names per lease, and when a report is degraded: of at least controlMin control names read,
  // controlUnlisted or more, and more than controlShare of them, read "not listed". (One or two of sixteen
  // names really unlisting since they were stored is ordinary; three is about one lease in fifteen thousand.
  // An address a third of whose answers are false is caught nine times in ten by the first lease.)
  // With no usable control (a universe with nothing stored as listed yet), a report of at least
  // degradedMinBatch readable names that is more than degradedShare "not listed".
  controlNames: 16, controlMin: 8, controlUnlisted: 3, controlShare: 0.18, degradedMinBatch: 50, degradedShare: 0.8,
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
    CREATE INDEX IF NOT EXISTS idx_${FLIPS_TABLE}_due ON ${FLIPS_TABLE}(status, registry_checked_at, first_unlisted_at);
    CREATE TABLE IF NOT EXISTS ${SALES_TABLE} (
      domain TEXT PRIMARY KEY, day TEXT NOT NULL, ledger_id INTEGER, found_at INTEGER NOT NULL, evidence_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${SALES_TABLE}_day ON ${SALES_TABLE}(day);
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${LEASES_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL, after_domain TEXT NOT NULL, last_domain TEXT NOT NULL,
      names INTEGER NOT NULL, leased_at INTEGER NOT NULL
    );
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

// ── the lane's own database ───────────────────────────────────────────────

const listingDbPath = saleWatchDbPath => require('node:path').join(require('node:path').dirname(saleWatchDbPath), LISTING_DB_FILE);
const tableExists = (db, name) => { try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); } catch (_) { return false; } };

/**
 * Opens the lane's database (sale_watch_listing.db beside the given sale_watch.db), ready for use.
 * The lane's tables used to live in sale_watch.db; the first open with `move` copies them over once
 * (rows of the zones this lane sweeps, the open flips, every meta row: universe day, cursor, pass
 * numbers) and marks the store moved. Without `move`, a store that has not been moved yet answers null:
 * a caller that must be quick (a remote worker's exchange) never does the copy itself.
 */
function openListingDb(saleWatchDbPath, options = {}) {
  const Database = options.Database || require('better-sqlite3');
  const db = new Database(listingDbPath(saleWatchDbPath));
  try {
    db.pragma('busy_timeout = 30000');
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('wal_autocheckpoint = 2000');
      db.pragma('journal_size_limit = 67108864');
    } catch (_) { /* a database that cannot be WAL still works */ }
    ensureListingSchema(db);
    if (metaReader(db)('store_moved_at')) return db;
    if (!options.move) { db.close(); return null; }
    moveListingStore(db, saleWatchDbPath, options);
    return db;
  } catch (error) {
    try { db.close(); } catch (_) { /* advisory */ }
    throw error;
  }
}

function moveListingStore(db, saleWatchDbPath, options = {}) {
  const Database = options.Database || require('better-sqlite3');
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const metaGet = metaReader(db);
  const metaSet = metaWriter(db);
  let old = null;
  try { old = new Database(saleWatchDbPath, { readonly: true, fileMustExist: true }); old.pragma('busy_timeout = 30000'); } catch (_) { old = null; }
  try {
    const wanted = options.zones === undefined ? sweptZones(options.env || process.env) : options.zones;
    const moved = { rows: 0, skipped: 0, flips: 0, meta: 0 };
    if (old && tableExists(old, TABLE)) {
      // Readers of sale_watch.db are never blocked by its writers, so the copy does not wait on the wave.
      // It is written in chunks (the write-ahead log stays small) and can be repeated: nothing claims a
      // name before the store is marked moved.
      const put = db.prepare(`INSERT OR REPLACE INTO ${TABLE}(domain, uday, state, checked_at, listed_at, listed_state) VALUES (?, ?, ?, ?, ?, ?)`);
      const write = db.transaction(rows => { for (const r of rows) put.run(r.domain, r.uday, r.state, r.checked_at, r.listed_at, r.listed_state); });
      let chunk = [];
      const flush = () => { if (chunk.length) { const rows = chunk; chunk = []; lockRetrySync(() => write.immediate(rows)); } };
      for (const row of old.prepare(`SELECT domain, uday, state, checked_at, listed_at, listed_state FROM ${TABLE}`).iterate()) {
        if (wanted && !wanted.has(lastLabel(row.domain))) { moved.skipped += 1; continue; }
        chunk.push(row);
        moved.rows += 1;
        if (chunk.length >= 50000) flush();
      }
      flush();
    }
    lockRetrySync(() => db.transaction(() => {
      if (metaGet('store_moved_at')) return; // another process finished the move while this one copied
      if (old && tableExists(old, FLIPS_TABLE)) {
        const columns = ['domain', 'status', 'listed_state', 'listed_at', 'first_unlisted_at', 'confirmed_at', 'lander_checked_at', 'registry_checked_at', 'registry_json', 'note', 'updated_at'];
        const put = db.prepare(`INSERT OR REPLACE INTO ${FLIPS_TABLE}(${columns.join(', ')}) VALUES (${columns.map(c => `@${c}`).join(', ')})`);
        for (const row of old.prepare(`SELECT ${columns.join(', ')} FROM ${FLIPS_TABLE}`).iterate()) { put.run(row); moved.flips += 1; }
      }
      if (old && tableExists(old, META_TABLE)) {
        for (const row of old.prepare(`SELECT key, value FROM ${META_TABLE}`).all()) { metaSet(row.key, row.value); moved.meta += 1; }
      }
      metaSet('store_moved', JSON.stringify(moved));
      metaSet('store_moved_at', new Date(clock()).toISOString());
    }).immediate());
    return moved;
  } finally {
    try { old && old.close(); } catch (_) { /* advisory */ }
  }
}

// For a read: the lane's database that belongs to this open sale_watch.db, or the handle itself when
// the lane's tables are in it (an in-memory database, or a deployment whose store has not been moved yet).
const readStores = new WeakMap();
function listingReadDb(db) {
  const name = db && typeof db.name === 'string' ? db.name : '';
  if (!name || name === ':memory:' || db.memory) return db;
  const held = readStores.get(db);
  if (held) return held;
  const file = listingDbPath(name);
  try {
    if (!require('node:fs').existsSync(file)) return db;
    const store = new (require('better-sqlite3'))(file, { readonly: true, fileMustExist: true });
    store.pragma('busy_timeout = 5000');
    if (!tableExists(store, META_TABLE) || !metaReader(store)('store_moved_at')) { store.close(); return db; }
    readStores.set(db, store);
    return store;
  } catch (_) { return db; }
}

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
  // A plain "last changed" is any edit of the record (a nameserver added, a contact updated). The listing
  // was seen up at listedAtMs: only an edit after that can be what closed it. A transfer event keeps the
  // whole window.
  const listedAt = Number.isFinite(Number(o.listedAtMs)) && Number(o.listedAtMs) > 0 ? Number(o.listedAtMs) : null;
  const afterListed = date => listedAt == null || Date.parse(date) >= listedAt;
  const dated = kind => events.filter(e => eventKind(e.action) === kind && Number.isFinite(Date.parse(e.date))).map(e => e.date).sort();
  // A name registered inside the window is a new registration, not a sale.
  if (dated('registration').some(inWindow)) return { changed: false, event: 'registration', date: dated('registration').at(-1), reason: 'registered inside the window' };
  const transfer = dated('transfer').filter(inWindow).at(-1);
  if (transfer) return { changed: true, event: 'transfer', date: transfer, reason: null };
  const changed = dated('lastchanged').filter(inWindow).filter(afterListed).at(-1);
  if (!changed) {
    const earlier = dated('lastchanged').filter(inWindow).at(-1);
    if (earlier) return { changed: false, event: 'last changed', date: earlier, reason: 'registry change is from before the name was last seen listed' };
    return { changed: false, event: null, date: dated('lastchanged').at(-1) || null, reason: 'no registry change in the window' };
  }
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

/**
 * Ownership-verification nameservers (e.g. Afternic's
 * verification-*.ns101.verify.hn or *.verify-domain.com) often sit alongside
 * ns1/ns2.afternic.com — especially on .ai listings (~7k domains). They must
 * not make a still-Afternic-delegated domain look like it "left" Afternic.
 */
const VERIFICATION_NS_PATTERN = /(?:^|\.)(?:verify\.hn|verify-domain\.com)$/i;

/** True when every non-verification resolved nameserver is one of the provider's (nameserver-classes.js). */
function onProviderNameservers(hosts, provider = PROVIDER) {
  const list = (Array.isArray(hosts) ? hosts : []).map(h => String(h || '').toLowerCase().replace(/\.$/, '')).filter(Boolean);
  if (!list.length) return false;
  const own = providerHosts(provider);
  const primary = list.filter(h => !VERIFICATION_NS_PATTERN.test(h));
  return primary.length > 0 && primary.every(h => own.has(h));
}

const AFTERNIC_FAMILY_PROVIDERS = new Set(['Afternic', 'Dan']);
const providerHostCache = new Map();
function providerHosts(provider = PROVIDER) {
  if (!providerHostCache.has(provider)) {
    const { SELLER_NAMESERVERS } = require('./nameserver-classes');
    const wanted = provider === PROVIDER ? AFTERNIC_FAMILY_PROVIDERS : new Set([provider]);
    providerHostCache.set(provider, new Set(SELLER_NAMESERVERS.filter(e => wanted.has(e.provider)).map(e => String(e.nameserver).toLowerCase().replace(/\.$/, ''))));
  }
  return providerHostCache.get(provider);
}

const RESELLER_AUCTION_STREAMS = Object.freeze(['godaddy-auction', 'godaddy-closeout', 'dropcatch-auction', 'namecheap-auction', 'pending-delete', 'dropped']);
/**
 * Checks whether a domain appeared in an expired-auction / drop stream in
 * domains.db within [-14d, +3d] of the observed flip date (meaning the change
 * is a reseller auction/drop transfer, NOT an end-user retail sale). Never
 * excludes domains bought at auction months earlier and resold retail later.
 */
function createRecentAuctionChecker(domainsDbOrPath) {
  let db = null;
  let owned = false;
  try {
    if (domainsDbOrPath && typeof domainsDbOrPath.prepare === 'function') {
      db = domainsDbOrPath;
    } else if (typeof domainsDbOrPath === 'string' && fs.existsSync(domainsDbOrPath)) {
      const Database = require('better-sqlite3');
      db = new Database(domainsDbOrPath, { readonly: true, fileMustExist: true });
      db.pragma('busy_timeout = 5000');
      owned = true;
    }
  } catch { db = null; }
  if (!db) return { check: () => null, close: () => {} };
  let stmt = null;
  try {
    stmt = db.prepare(`SELECT stream, auction_end FROM domains WHERE domain = ? AND stream IN (${RESELLER_AUCTION_STREAMS.map(() => '?').join(',')})`);
  } catch { stmt = null; }
  return {
    check(domain, refMs) {
      if (!stmt || !domain || !Number.isFinite(refMs)) return null;
      try {
        const rows = stmt.all(String(domain).toLowerCase(), ...RESELLER_AUCTION_STREAMS);
        const lo = refMs - 14 * DAY;
        const hi = refMs + 3 * DAY;
        for (const row of rows) {
          const t = Date.parse(row.auction_end || '');
          if (Number.isFinite(t) && t >= lo && t <= hi) {
            return { stream: row.stream, auctionEnd: row.auction_end };
          }
        }
      } catch { /* advisory */ }
      return null;
    },
    close() { if (owned && db) { try { db.close(); } catch { /* ignore */ } } },
  };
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
  const registry = registryChange(rdap, flip.first_unlisted_at, { ...o, listedAtMs: flip.listed_at });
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
  // One pool over every front address: a request is made to the front's name and each new connection
  // takes the next address. The pool then holds at most `max` connections in all. (A pool per address
  // held up to `max` each, and tripped the front's per-source connection cap by itself.)
  const lookupAmong = addresses => (_hostname, opts, callback) => {
    const address = addresses[(turn += 1) % addresses.length];
    if (typeof opts === 'function') return opts(null, address, 4);
    return opts && opts.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4);
  };
  let ceiling = max;
  let probeIn = 0;
  // A limit set from outside (limit(n)): a checker that found the rate the front answers truthfully holds it here.
  let cap = max;
  const effective = () => Math.min(concurrency, cap);
  // New connections are opened at most openRate a second. A request starts at once when a connection
  // the pool holds is free (or the pool is full and it will queue for one); otherwise it waits for
  // whichever comes first, a connection another request frees or its turn to open a new one.
  const openGapMs = 1000 / Math.max(1, Number(options.openRate) || DEFAULTS.openRate);
  let inFlight = 0; // requests started (a request admitted from the wait counts from that moment)
  let lastOpenAt = 0;
  let opener = null;
  const waiting = [];
  const held = () => { let n = 0; for (const pools of [agent.sockets, agent.freeSockets]) for (const key in pools) n += pools[key].length; return n; };
  const connectionFree = () => { const sockets = held(); return inFlight < sockets || sockets >= max; };
  const admitNext = () => { inFlight += 1; waiting.shift()(); };
  const admit = () => {
    if (!waiting.length) {
      if (connectionFree()) { inFlight += 1; return null; }
      if (Date.now() - lastOpenAt >= openGapMs) { lastOpenAt = Date.now(); inFlight += 1; return null; }
    }
    if (!opener) {
      opener = setInterval(() => {
        if (waiting.length) { lastOpenAt = Date.now(); admitNext(); }
        if (!waiting.length) { clearInterval(opener); opener = null; }
      }, openGapMs);
      if (opener.unref) opener.unref();
    }
    return new Promise(resolve => waiting.push(resolve));
  };
  const leave = () => { inFlight -= 1; if (waiting.length && agent && connectionFree()) admitNext(); };
  const requestOnce = (addresses, servername, domain, again = false) => new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    const req = https.request({
      host: servername, lookup: lookupAmong(addresses), port: 443, method: 'GET', path: '/lander', servername, agent, timeout: timeoutMs,
      headers: { Host: domain, 'User-Agent': 'Mozilla/5.0 (compatible; DomainScout/1.0)', Accept: '*/*', Connection: 'keep-alive' },
    }, res => {
      const status = res.statusCode || 0;
      const location = res.headers.location || null;
      res.resume(); // the body is never read; draining it frees the connection
      res.on('end', () => finish({ status, location }));
      res.on('error', () => finish({ status, location }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', error => {
      // A kept-alive connection the front closed while it sat idle fails the request written to it. That is
      // not a refusal: the name is read once more, on another connection.
      if (!again && !done && req.reusedSocket && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) { done = true; resolve(requestOnce(addresses, servername, domain, true)); return; }
      finish({ status: 0, location: null, error: error.code || error.message });
    });
    req.end();
  });
  const interpret = (domain, answer) => {
    if (answer.status >= 300 && answer.status < 400 && answer.location) return { ...parseLanderLocation(answer.location, domain), status: answer.status };
    return { state: 'unknown', code: null, status: answer.status, blocked: answer.status === 403 || answer.status === 429, error: answer.error || null };
  };
  return {
    get concurrency() { return effective(); },
    limit(n) { cap = Math.max(min, Math.min(max, Math.floor(Number(n)) || max)); return effective(); },
    get front() { return front; },
    /** Connections held (busy and idle), requests in flight, and requests waiting to open a connection. */
    get stats() { let idle = 0; if (agent) for (const key in agent.freeSockets) idle += agent.freeSockets[key].length; return { connections: agent ? held() : 0, idle, inFlight, opening: waiting.length }; },
    halve() { concurrency = Math.max(min, Math.floor(effective() / 2)); return concurrency; },
    // The front's ceiling differs by source address (2026-12-01: new connections are reset from about 340
    // on one home address, far lower from production), so the client finds it: a few more connections after every clean batch,
    // a quarter fewer when connections are refused, and the refused rate is not tried again for 100 batches.
    recover() { probeIn -= 1; if (probeIn <= 0) ceiling = max; concurrency = Math.max(min, Math.min(max, ceiling, cap, concurrency + 4)); return concurrency; },
    ease() { const at = effective(); ceiling = Math.max(min, at - 4); probeIn = 100; concurrency = Math.max(min, Math.floor(at * 0.75)); return concurrency; },
    /** Finds the front from the first candidate name that resolves and answers a lander redirect. */
    async ensureFront(candidates) {
      if (front) return front;
      if (!agent) agent = new https.Agent({ keepAlive: true, maxSockets: max, maxFreeSockets: max });
      for (const name of (candidates || []).slice(0, 36)) {
        let addresses = [];
        try { addresses = await resolve4(name); } catch (_) { addresses = []; }
        if (!addresses.length) continue;
        const answer = await requestOnce(addresses, name, name);
        if (answer.status >= 300 && answer.status < 400 && parseLanderLocation(answer.location, name).code) { front = { addresses, servername: name }; return front; }
      }
      return null;
    },
    async check(domain) {
      if (!front) return { state: 'unknown', code: null, status: 0, error: 'no-front' };
      const wait = admit();
      if (wait) await wait;
      if (!front) { leave(); return { state: 'unknown', code: null, status: 0, error: 'no-front' }; } // closed while it waited
      try { return interpret(domain, await requestOnce(front.addresses, front.servername, domain)); } finally { leave(); }
    },
    close() { try { agent && agent.destroy(); } catch (_) { /* advisory */ } agent = null; front = null; if (opener) { clearInterval(opener); opener = null; } while (waiting.length) admitNext(); },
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
  // Which observed capture (snapshot object) each observed zone of the loaded day was read from.
  let observedRuns = {};
  let reread = false;
  const finish = async (day, source, zones, failed) => {
    if (buffer.length) { const rows = buffer; buffer = []; await flush(rows, dayNumber(day)); }
    // A zone read a second time offered names the day already held: the day's names are counted, not added up.
    if (reread) names = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE uday = ?`).get(dayNumber(day)).n;
    metaSet('universe_day', day);
    metaSet('universe_names', names);
    metaSet('universe_source', source);
    metaSet('universe_zones', JSON.stringify(zones));
    metaSet('universe_observed_runs', JSON.stringify(observedRuns));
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
            // A capture that did not ask about its roster is not the zone (observed-zones.js captureShortfall).
            const shortfall = run && run.complete && run.stats ? require('./observed-zones').captureShortfall(run.stats) : null;
            if (shortfall) { observedMissing.push({ zone: tld, error: `observed capture ${run.day}: ${shortfall}` }); continue; }
            const snapshot = run && run.complete && run.receipt && run.receipt.snapshot;
            // A capture more than three days behind is not this day's zone: its names stay as they are.
            if (snapshot && /^\d{4}-\d{2}-\d{2}$/.test(run.day || '') && dayNumber(capture.day) - dayNumber(run.day) <= 3) extra.push({ tld, snapshot, observedDay: run.day, observedRun: String(snapshot.key || snapshot.sha256 || run.runId || run.day) });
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
    // An observed zone captured again since it was loaded (2026-12-01: .ai was loaded from a capture of a
    // 36,000-name roster, then captured over 847,000) is read again: the names it adds join the same day.
    observedRuns = parseJson(metaGet('universe_observed_runs'), {}) || {};
    if (capture && capture.day === have) {
      for (const zone of capture.zones) {
        if (zone && zone.observedRun && loaded.has(zone.tld) && observedRuns[zone.tld] !== zone.observedRun) { loaded.delete(zone.tld); reread = true; }
      }
    }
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
        if (zone.observedRun) observedRuns[zone.tld] = zone.observedRun;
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
    for (const row of rows) if (AFTERNIC_FAMILY_PROVIDERS.has(row.provider)) await put(row.domain, uday);
    after = rows[rows.length - 1].domain;
  }
  return finish(newest, 'zone-ns-universe-seed', ['com'], []);
}

// ── flips ─────────────────────────────────────────────────────────────────

/**
 * Withdraws sales this lane recorded on a plain last-changed dated before the name was last seen listed
 * (the rule until 2026-12-02 counted any change in the ten days before the unlisting). The ledger row
 * and the lane's sale row are removed from sale_watch.db, and the flip goes back to waiting for a
 * registry change: if the name was sold after all, a later change still makes it a sale within the 14
 * days. Returns how many were withdrawn. Sold flips are few; the read is one index range.
 */
function retractEarlySales(db, ledgerDb, nowMs, options = {}) {
  let sold;
  try { sold = db.prepare(`SELECT domain, listed_at, registry_json FROM ${FLIPS_TABLE} WHERE status = 'sold' ORDER BY first_unlisted_at DESC LIMIT 2000`).all(); } catch (_) { return 0; }
  const early = sold.filter(flip => {
    const registry = parseJson(flip.registry_json, {}) || {};
    const at = Date.parse(registry.date || '');
    return registry.event === 'last changed' && Number.isFinite(at) && flip.listed_at && at < flip.listed_at;
  });
  if (!early.length) return 0;
  const ledger = require('./sale-watch-ledger');
  if (ledgerDb !== db) ensureListingSchema(ledgerDb);
  const saleGet = ledgerDb.prepare(`SELECT ledger_id FROM ${SALES_TABLE} WHERE domain = ?`);
  const saleDrop = ledgerDb.prepare(`DELETE FROM ${SALES_TABLE} WHERE domain = ?`);
  const back = db.prepare(`UPDATE ${FLIPS_TABLE} SET status = 'pending-registry', note = ?, registry_checked_at = ?, updated_at = ? WHERE domain = ? AND status = 'sold'`);
  let withdrawn = 0;
  for (const flip of early) {
    lockRetrySync(() => ledgerDb.transaction(() => {
      const sale = saleGet.get(flip.domain);
      if (sale && sale.ledger_id != null) { ledger.ensureLedgerSchema(ledgerDb); ledger.deleteLedgerRow(ledgerDb, sale.ledger_id); }
      saleDrop.run(flip.domain);
    }).immediate());
    lockRetrySync(() => db.transaction(() => { withdrawn += Number(back.run('registry change is from before the name was last seen listed', nowMs, nowMs, flip.domain).changes) || 0; }).immediate());
  }
  return withdrawn;
}

/**
 * Follows the open flips: the second listing check, the nameserver check and
 * the registry read, then the sale decision. A sale is written to the Sale
 * Watch ledger (verdict 'sold', classification 'listing-closed') and to
 * sale_watch_listing_sales with its evidence, in one transaction.
 * deps: checkLander(domain), resolveNs(domain) -> hosts | null, inspectRdap(domain).
 * options.ledgerDb: sale_watch.db when `db` is the lane's own database. The sale is written there first
 * (waiting out its other writers), then the flip is marked sold: a flip is never sold without its ledger row,
 * and a flip left pending by a crash in between is decided again and writes the same rows.
 */
async function processFlips(db, deps, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const ledger = require('./sale-watch-ledger');
  const ledgerDb = o.ledgerDb || db;
  const counts = { flips: 0, checked: 0, cancelled: 0, left: 0, closed: 0, sold: 0, retracted: 0, registryReads: 0, registryFailed: 0 };
  const now0 = clock();
  counts.retracted = retractEarlySales(db, ledgerDb, now0, o);
  // Select ONLY due flips in SQL so a backlog of recently-checked flips at the
  // head of first_unlisted_at never starves newer or never-checked flips behind
  // LIMIT maxFlipsPerRun. In SQLite ASC ordering, NULL registry_checked_at sorts
  // first, so never-checked flips are always read before rechecks.
  const confirmRows = db.prepare(
    `SELECT * FROM ${FLIPS_TABLE} WHERE status = 'pending-confirm' AND first_unlisted_at <= ? ORDER BY first_unlisted_at ASC LIMIT ?`
  ).all(now0 - o.confirmGapMs, o.maxFlipsPerRun);
  const remaining = Math.max(0, o.maxFlipsPerRun - confirmRows.length);
  const registryRows = remaining > 0
    ? db.prepare(
        `SELECT * FROM ${FLIPS_TABLE} WHERE status = 'pending-registry' AND (registry_checked_at IS NULL OR registry_checked_at <= ?) ORDER BY registry_checked_at ASC, first_unlisted_at ASC LIMIT ?`
      ).all(now0 - o.registryRecheckMs, remaining)
    : [];
  const due = [...confirmRows, ...registryRows];
  counts.flips = due.length;
  if (!due.length) return counts;
  const update = db.prepare(`UPDATE ${FLIPS_TABLE} SET status = @status, confirmed_at = @confirmed_at, lander_checked_at = @lander_checked_at, registry_checked_at = @registry_checked_at, registry_json = @registry_json, note = @note, updated_at = @updated_at WHERE domain = @domain`);
  const relist = db.prepare(`UPDATE ${TABLE} SET state = ?, checked_at = ?, listed_at = ?, listed_state = ? WHERE domain = ?`);
  if (ledgerDb !== db) ensureListingSchema(ledgerDb);
  const saveSale = ledgerDb.prepare(`INSERT INTO ${SALES_TABLE}(domain, day, ledger_id, found_at, evidence_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET day = excluded.day, ledger_id = excluded.ledger_id, found_at = excluded.found_at, evidence_json = excluded.evidence_json`);
  const auctionChecker = createRecentAuctionChecker(o.domainsDb || o.domainsDbPath || null);
  let ledgerReady = false;
  try {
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
    let decision = saleDecision({ flip, lander, nameservers, rdap, nowMs }, o);
    if (decision.status === 'sold') {
      const recentAuction = auctionChecker.check(flip.domain, flip.first_unlisted_at);
      if (recentAuction) {
        decision = { status: 'closed', confirmed: true, registry: decision.registry, note: `recent expired auction (${recentAuction.stream})` };
      }
    }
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
    const writeSale = () => {
      if (!ledgerReady) { ledger.ensureLedgerSchema(ledgerDb); ledgerReady = true; }
      const day = decision.evidence.saleDay;
      const ledgerId = ledger.writeLedgerRow(ledgerDb, { domain: flip.domain, day, verdict: 'sold', classification: CLASSIFICATION, src: ledger.SRC_ASSESSMENT, now: nowMs });
      saveSale.run(flip.domain, day, ledgerId, nowMs, JSON.stringify(decision.evidence));
    };
    if (decision.status === 'sold' && ledgerDb !== db) lockRetrySync(() => ledgerDb.transaction(writeSale).immediate());
    lockRetrySync(() => db.transaction(() => {
      if (decision.status === 'sold') {
        if (ledgerDb === db) writeSale();
        counts.sold += 1;
      } else if (decision.status === 'cancelled') {
        relist.run(STATE_OF[lander.state], nowMs, nowMs, STATE_OF[lander.state], flip.domain);
        counts.cancelled += 1;
      } else if (decision.status === 'left') counts.left += 1;
      else if (decision.status === 'closed') counts.closed += 1;
      update.run(fields);
    }).immediate());
  });
  } finally {
    auctionChecker.close();
  }
  return counts;
}

// ── the sweep ─────────────────────────────────────────────────────────────

// A refused answer: the connection was reset or timed out, or the front said 403 or 429.
const refusedAnswer = r => !r || (!r.code && (r.error || r.blocked || !r.status));

/**
 * One batch of /lander reads at the client's current rate. Refused connections
 * (reset, timed out, 403, 429) are the front's ceiling: the client eases off
 * and those names are read again at the lower rate, so a refusal costs a retry
 * and never a lost batch. Returns { results, unreadable } (results in the
 * order of names). Used by the in-cloud sweep and by remote workers.
 */
async function checkBatch(client, names, options = {}) {
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const results = await mapLimit(names, client.concurrency, name => client.check(name));
  const refused = [];
  results.forEach((r, i) => { if (refusedAnswer(r)) refused.push(i); });
  if (!refused.length) client.recover();
  else {
    // A handful of refusals are read again at once; a real share of the batch is the ceiling: ease off first.
    if (refused.length / names.length > 0.02) { (client.ease || client.halve).call(client); await sleep(500); }
    const again = await mapLimit(refused, client.concurrency, i => client.check(names[i]));
    refused.forEach((i, k) => { results[i] = again[k]; });
  }
  return { results, unreadable: results.filter(r => !r || r.state === 'unknown' && !r.code).length };
}

/**
 * A standing pool of checks: up to client.concurrency names in flight at every moment, taken in order
 * from the jobs handed to it. checkBatch waits for the slowest name of a batch (a dropped handshake
 * takes the full timeout) while every other connection idles; here a slow name holds one connection and
 * the names behind it keep flowing. A refused name is read once more, as in checkBatch, and the front's
 * ceiling is found the same way, per job: recover() after a job with no refusal, ease() after one with
 * more than 2% refused.
 *   add(names) -> Promise<{ results, unreadable }>   resolves when every name of the job has an answer
 *   done                                              names answered since the pool was made
 * `client` may be a function returning the client to use (a worker replaces its client now and then).
 */
function createCheckPool(client, options = {}) {
  const current = typeof client === 'function' ? client : () => client;
  // Connections are opened a few at a time, never all at once.
  const rampStep = Math.max(1, Number(options.rampStep) || 16);
  const rampMs = options.rampMs == null ? 50 : Number(options.rampMs);
  const jobs = [];
  let active = 0;
  let done = 0;
  let ramping = false;
  const next = () => {
    for (const job of jobs) {
      if (job.retry.length) return { job, i: job.retry.pop(), again: true };
      if (job.next < job.names.length) { job.next += 1; return { job, i: job.next - 1, again: false }; }
    }
    return null;
  };
  const waiting = () => jobs.some(job => job.retry.length || job.next < job.names.length);
  const settle = job => {
    const c = current();
    if (!job.refused) c.recover(); else if (job.refused / job.names.length > 0.02) (c.ease || c.halve).call(c);
    jobs.splice(jobs.indexOf(job), 1);
    job.resolve({ results: job.results, unreadable: job.results.filter(r => !r || r.state === 'unknown' && !r.code).length });
    fill();
  };
  const run = async () => {
    active += 1;
    try {
      for (;;) {
        if (active > current().concurrency) return; // the client eased off: this slot closes
        const task = next();
        if (!task) return;
        const { job, i, again } = task;
        let answer;
        try { answer = await current().check(job.names[i]); } catch (error) { answer = { state: 'unknown', code: null, status: 0, error: String((error && error.message) || error) }; }
        if (refusedAnswer(answer) && !again) { job.refused += 1; job.retry.push(i); continue; }
        job.results[i] = answer;
        job.left -= 1;
        done += 1;
        if (!job.left) settle(job);
      }
    } finally { active -= 1; }
  };
  function fill() {
    let opened = 0;
    while (active < current().concurrency && waiting() && opened < rampStep) { run(); opened += 1; }
    if (!ramping && waiting() && active < current().concurrency) {
      ramping = true;
      const timer = setTimeout(() => { ramping = false; fill(); }, rampMs);
      if (timer.unref) timer.unref();
    }
  }
  return {
    get active() { return active; },
    get done() { return done; },
    get jobs() { return jobs.length; },
    add(names) {
      if (!names.length) return Promise.resolve({ results: [], unreadable: 0 });
      return new Promise(resolve => {
        jobs.push({ names, results: new Array(names.length), next: 0, left: names.length, refused: 0, retry: [], resolve });
        fill();
      });
    },
  };
}

// The statements the pass shares, prepared once per connection.
const stores = new WeakMap();
function listingStore(db) {
  let st = stores.get(db);
  if (st) return st;
  ensureListingSchema(db);
  st = {
    metaGet: metaReader(db),
    metaSet: metaWriter(db),
    page: db.prepare(`SELECT domain, uday FROM ${TABLE} WHERE domain > ? ORDER BY domain LIMIT ?`),
    range: db.prepare(`SELECT domain, uday, state, checked_at, listed_at, listed_state FROM ${TABLE} WHERE domain > ? AND domain <= ? ORDER BY domain`),
    save: db.prepare(`UPDATE ${TABLE} SET state = ?, checked_at = ?, listed_at = ?, listed_state = ? WHERE domain = ?`),
    drop: db.prepare(`DELETE FROM ${TABLE} WHERE domain = ?`),
    flipGet: db.prepare(`SELECT status FROM ${FLIPS_TABLE} WHERE domain = ?`),
    flipOpen: db.prepare(`INSERT INTO ${FLIPS_TABLE}(domain, status, listed_state, listed_at, first_unlisted_at, updated_at) VALUES (?, 'pending-confirm', ?, ?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET status = 'pending-confirm', listed_state = excluded.listed_state, listed_at = excluded.listed_at, first_unlisted_at = excluded.first_unlisted_at,
        confirmed_at = NULL, lander_checked_at = NULL, registry_checked_at = NULL, registry_json = NULL, note = NULL, updated_at = excluded.updated_at
      WHERE ${FLIPS_TABLE}.status NOT IN ('sold', 'pending-confirm', 'pending-registry')`),
    flipClose: db.prepare(`UPDATE ${FLIPS_TABLE} SET status = ?, note = ?, updated_at = ? WHERE domain = ? AND status IN ('pending-confirm', 'pending-registry')`),
    leaseAdd: db.prepare(`INSERT INTO ${LEASES_TABLE}(worker, after_domain, last_domain, names, leased_at) VALUES (?, ?, ?, ?, ?)`),
    leaseGet: db.prepare(`SELECT * FROM ${LEASES_TABLE} WHERE id = ?`),
    leaseDelete: db.prepare(`DELETE FROM ${LEASES_TABLE} WHERE id = ?`),
    leasesOut: db.prepare(`SELECT COUNT(*) AS n FROM ${LEASES_TABLE}`),
    leasesExpired: db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(names), 0) AS names FROM ${LEASES_TABLE} WHERE leased_at < ?`),
    leasesExpire: db.prepare(`DELETE FROM ${LEASES_TABLE} WHERE leased_at < ?`),
    stateOf: db.prepare(`SELECT state FROM ${TABLE} WHERE domain = ?`),
    listedFrom: db.prepare(`SELECT domain FROM ${TABLE} WHERE domain > ? AND state IN (${S_BUY_NOW}, ${S_MAKE_OFFER}) ORDER BY domain LIMIT ?`),
  };
  st.bump = (key, n) => st.metaSet(key, (Number(st.metaGet(key)) || 0) + n);
  stores.set(db, st);
  return st;
}

// What the lane knows of a remote worker: when it was last seen and how fast it reports (the names of
// its last reports over the time they span).
function touchWorker(st, worker, at, { names = 0, blocked, degraded, concurrency } = {}) {
  const all = parseJson(st.metaGet('remote_workers'), {}) || {};
  const w = all[worker] || { firstSeenAt: new Date(at).toISOString(), names: 0, recent: [], perMinute: null, blocked: false };
  w.lastSeenAt = new Date(at).toISOString();
  if (concurrency != null && Number.isFinite(Number(concurrency))) w.concurrency = Number(concurrency);
  if (blocked !== undefined) { w.blocked = !!blocked; w.degraded = !!(blocked && degraded); if (w.degraded) w.degradedAt = new Date(at).toISOString(); }
  if (names) {
    w.names = (Number(w.names) || 0) + names;
    const recent = Array.isArray(w.recent) ? w.recent : [];
    if (recent.length && at - recent[recent.length - 1][0] > 2 * 60000) recent.length = 0; // a pause is not a slow minute
    recent.push([at, names]);
    while (recent.length > 24) recent.shift();
    w.recent = recent;
    const span = at - recent[0][0];
    if (recent.length > 1 && span > 0) w.perMinute = Math.round(recent.slice(1).reduce((sum, r) => sum + r[1], 0) / (span / 60000));
  }
  all[worker] = w;
  for (const [name, seen] of Object.entries(all)) if (!(at - Date.parse(seen.lastSeenAt) <= 7 * DAY)) delete all[name];
  st.metaSet('remote_workers', JSON.stringify(all));
}

// A lease handed back unread: when nobody took names after it, the cursor steps back and the names are
// read next; otherwise they wait for the next pass.
function giveBack(st, lease) {
  st.leaseDelete.run(lease.id);
  if ((st.metaGet('cursor') || '') === lease.last_domain) st.metaSet('cursor', lease.after_domain);
  else st.bump('pass_abandoned', lease.names);
}

// A few names stored as listed, from a random place in the universe: what a checker reads beside its lease
// so that an address the front is answering "not listed" for everything is recognised.
function controlNames(st, o) {
  const want = Math.max(0, Math.floor(Number(o.controlNames)) || 0);
  if (!want) return [];
  const random = typeof o.random === 'function' ? o.random : Math.random;
  const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const from = letters[Math.floor(random() * letters.length)] + letters[Math.floor(random() * letters.length)];
  const found = st.listedFrom.all(from, want).map(row => row.domain);
  if (found.length < want) for (const row of st.listedFrom.all('', want - found.length)) if (!found.includes(row.domain)) found.push(row.domain);
  return found;
}

/**
 * Hands the next batch of the pass to one checker and moves the shared cursor
 * past it, in one transaction, so the in-cloud sweep and remote workers never
 * read the same names. Names that left Afternic nameservers (not in the newest
 * universe day of a zone that day covers) or sit in a zone this lane does not
 * sweep are dropped here and never handed out.
 * options: worker (default the in-cloud sweep), count, clock.
 * Returns one of
 *   { leaseId, names, control, examined, dropped }  names to check (leaseId null when every name read was dropped)
 *                                          and control names (stored as listed, from elsewhere in the universe) to read with them
 *   { idle }                               no universe yet, or the pass interval has not elapsed
 *   { draining, leasesOut }                every name is handed out; leases are still unreported
 *   { passCompleted, lastPass }            the pass is done and its numbers are saved
 */
function claimListingBatch(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const st = listingStore(db);
  const worker = String(o.worker || CLOUD_WORKER);
  return lockRetrySync(() => db.transaction(() => {
    const now = clock();
    const universeDay = st.metaGet('universe_day');
    if (!universeDay) return { idle: 'no-universe' };
    // A lease that never reported back: its names are read on the next pass.
    const expired = st.leasesExpired.get(now - o.leaseTtlMs);
    if (expired.n) { st.leasesExpire.run(now - o.leaseTtlMs); st.bump('pass_abandoned', expired.names); }
    const remote = worker !== CLOUD_WORKER;
    const known = remote ? (parseJson(st.metaGet('remote_workers'), {}) || {})[worker] : null;
    if (remote) touchWorker(st, worker, now, { concurrency: o.concurrency });
    const cursor = st.metaGet('cursor') || '';
    if (!cursor) {
      // A pass starts no sooner than passIntervalMs after the last one started (0: back to back).
      const lastStart = Date.parse(st.metaGet('pass_started_at') || '');
      if (Number.isFinite(lastStart) && st.metaGet('pass_completed_at') && now - lastStart < o.passIntervalMs) return { idle: 'pass-current' };
      st.metaSet('pass_started_at', new Date(now).toISOString());
      st.metaSet('pass_checked', 0);
      st.metaSet('pass_abandoned', 0);
      st.metaSet('pass_workers', '{}');
    }
    // A worker whose last report was mostly unreadable gets a small lease until it reads cleanly again.
    const want = Math.max(1, Math.min(o.maxLease, known && known.blocked ? o.blockedLease : o.maxLease, Math.floor(Number(o.count)) || o.batch));
    const rows = st.page.all(cursor, want);
    if (!rows.length) {
      const leasesOut = st.leasesOut.get().n;
      if (leasesOut) return { draining: true, leasesOut };
      const passStart = Date.parse(st.metaGet('pass_started_at') || '') || now;
      const minutes = Math.max(1 / 60, (now - passStart) / 60000);
      const names = Number(st.metaGet('pass_checked')) || 0;
      const lastPass = {
        startedAt: new Date(passStart).toISOString(), completedAt: new Date(now).toISOString(), names, minutes: Math.round(minutes), perMinute: Math.round(names / minutes), universeDay,
        // Names handed out and never reported (read on the next pass), and who read the rest.
        abandoned: Number(st.metaGet('pass_abandoned')) || 0, workers: parseJson(st.metaGet('pass_workers'), {}) || {},
      };
      st.metaSet('cursor', '');
      st.metaSet('pass_completed_at', lastPass.completedAt);
      st.metaSet('last_pass', JSON.stringify(lastPass));
      return { passCompleted: true, lastPass };
    }
    const udayNow = dayNumber(universeDay);
    const covered = new Set(parseJson(st.metaGet('universe_zones'), []));
    const wanted = o.zones === undefined ? sweptZones(o.env || process.env) : o.zones;
    const names = [];
    let dropped = 0;
    for (const row of rows) {
      if ((row.uday < udayNow && covered.has(lastLabel(row.domain))) || (wanted && !wanted.has(lastLabel(row.domain)))) {
        st.drop.run(row.domain);
        st.flipClose.run('left', 'left Afternic nameservers', now, row.domain);
        dropped += 1;
      } else names.push(row.domain);
    }
    const last = rows[rows.length - 1].domain;
    const leaseId = names.length ? Number(st.leaseAdd.run(worker, cursor, last, names.length, now).lastInsertRowid) : null;
    st.metaSet('cursor', last);
    return { leaseId, names, control: leaseId ? controlNames(st, o) : [], examined: rows.length, dropped };
  }).immediate());
}

/**
 * Saves one lease's checks: the listing state of every name read, a flip
 * opened for a name that went from listed to unlisted, a flip cancelled for a
 * name listed again. The in-cloud sweep and the remote workers' results both
 * come through here; nothing else writes a listing state.
 *   results  [{ domain, state, code }] (parseLanderLocation's answer per name)
 * A name outside the lease, or no longer in the universe, is rejected. A state
 * is taken only when it is the verified meaning of its code. A batch that is
 * mostly unreadable is a blocked batch: nothing is written and the lease is
 * given back. The same holds for a degraded report (blocked and degraded both
 * true): its control names (options.control, the checker's reads of the names
 * the lease carried as control) mostly read "not listed" although stored as
 * listed, so the front is answering that address "not listed" for everything.
 * Returns { ok, blocked, accepted, rejected, checked, listed,
 * unlisted, unknown, opened, cancelled, codes, unknownCodes } or
 * { ok: false, error: 'unknown-lease' } (a late report is taken for as long
 * as its lease has not been dropped by a later claim).
 */
function applyListingResults(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const st = listingStore(db);
  const worker = String(o.worker || CLOUD_WORKER);
  const remote = worker !== CLOUD_WORKER;
  const reported = Array.isArray(o.results) ? o.results : [];
  return lockRetrySync(() => db.transaction(() => {
    const at = clock();
    const lease = st.leaseGet.get(Number(o.leaseId) || 0);
    // No such lease: never handed out, another worker's, reported already, or dropped as unreported.
    if (!lease || lease.worker !== worker) {
      if (remote) touchWorker(st, worker, at, { concurrency: o.concurrency });
      return { ok: false, error: 'unknown-lease' };
    }
    const counts = { ok: true, blocked: false, accepted: 0, rejected: 0, checked: 0, listed: 0, unlisted: 0, unknown: 0, opened: 0, cancelled: 0, codes: {}, unknownCodes: {} };
    const rows = new Map(st.range.all(lease.after_domain, lease.last_domain).map(row => [row.domain, row]));
    const checks = [];
    let unreadable = 0;
    for (const raw of reported) {
      const domain = String((raw && raw.domain) || '').toLowerCase();
      const row = rows.get(domain);
      if (!row) { counts.rejected += 1; continue; } // not leased, not in the universe, or reported twice
      rows.delete(domain);
      const code = raw.code ? String(raw.code).slice(0, 64) : null;
      const meaning = code && Object.prototype.hasOwnProperty.call(LANDER_CODES, code) ? LANDER_CODES[code] : 'unknown';
      if (!code) unreadable += 1;
      checks.push({ row, result: { state: raw.state === meaning ? meaning : 'unknown', code } });
    }
    counts.accepted = checks.length;
    if (checks.length >= o.blockedMinBatch && unreadable / checks.length > o.blockedShare) {
      giveBack(st, lease);
      if (remote) touchWorker(st, worker, at, { blocked: true, concurrency: o.concurrency });
      return { ...counts, blocked: true, unreadable };
    }
    // Degraded answers: the control names, stored as listed, mostly read "not listed".
    const control = { read: 0, unlisted: 0 };
    const seenControl = new Set();
    for (const raw of Array.isArray(o.control) ? o.control.slice(0, 64) : []) {
      const domain = String((raw && raw.domain) || '').toLowerCase();
      if (!domain || seenControl.has(domain)) continue;
      seenControl.add(domain);
      const code = raw.code ? String(raw.code).slice(0, 64) : null;
      const meaning = code && Object.prototype.hasOwnProperty.call(LANDER_CODES, code) ? LANDER_CODES[code] : 'unknown';
      if (meaning === 'unknown' || raw.state !== meaning) continue;
      const stored = st.stateOf.get(domain);
      if (!stored || (stored.state !== S_BUY_NOW && stored.state !== S_MAKE_OFFER)) continue;
      control.read += 1;
      if (meaning === 'unlisted') control.unlisted += 1;
    }
    let readable = 0;
    let unlistedNow = 0;
    for (const { result } of checks) { if (result.state !== 'unknown') { readable += 1; if (result.state === 'unlisted') unlistedNow += 1; } }
    const degraded = control.read >= o.controlMin
      ? control.unlisted >= o.controlUnlisted && control.unlisted / control.read > o.controlShare
      : readable >= o.degradedMinBatch && unlistedNow / readable > o.degradedShare;
    if (degraded) {
      giveBack(st, lease);
      if (remote) touchWorker(st, worker, at, { blocked: true, degraded: true, concurrency: o.concurrency });
      return { ...counts, blocked: true, degraded: true, control, readable, unlisted: unlistedNow };
    }
    for (const { row, result } of checks) {
      if (result.code) counts.codes[result.code] = (counts.codes[result.code] || 0) + 1;
      const step = nextListingState(row, result, at);
      if (!step.changed) {
        counts.unknown += 1;
        if (result.code) counts.unknownCodes[result.code] = (counts.unknownCodes[result.code] || 0) + 1;
        continue;
      }
      counts.checked += 1;
      if (step.row.state === S_UNLISTED) counts.unlisted += 1; else counts.listed += 1;
      st.save.run(step.row.state, step.row.checked_at, step.row.listed_at, step.row.listed_state, row.domain);
      if (step.flip === 'open') {
        const held = st.flipGet.get(row.domain);
        if (!held || !['sold', ...ACTIVE_FLIPS].includes(held.status)) { st.flipOpen.run(row.domain, row.listed_state, row.listed_at, at, at); counts.opened += 1; }
      } else if (step.flip === 'cancel') {
        counts.cancelled += Number(st.flipClose.run('cancelled', 'listed again', at, row.domain).changes) || 0;
      }
    }
    st.leaseDelete.run(lease.id);
    st.bump('pass_checked', counts.accepted);
    const by = parseJson(st.metaGet('pass_workers'), {}) || {};
    by[worker] = (by[worker] || 0) + counts.accepted;
    st.metaSet('pass_workers', JSON.stringify(by));
    if (remote) {
      touchWorker(st, worker, at, { names: counts.accepted, blocked: false, concurrency: o.concurrency });
      // Codes this lane does not know, counted since the lane started (recordRun does the same for the in-cloud sweep).
      if (Object.keys(counts.unknownCodes).length) {
        const seen = parseJson(st.metaGet('unknown_codes'), {}) || {};
        for (const [code, n] of Object.entries(counts.unknownCodes)) seen[code] = (seen[code] || 0) + n;
        st.metaSet('unknown_codes', JSON.stringify(seen));
      }
    }
    return counts;
  }).immediate());
}

/** Hands a lease back unread (a checker that stops before reporting). */
function releaseListingLease(db, options = {}) {
  const st = listingStore(db);
  return lockRetrySync(() => db.transaction(() => {
    const lease = st.leaseGet.get(Number(options.leaseId) || 0);
    if (!lease || lease.worker !== String(options.worker || CLOUD_WORKER)) return false;
    giveBack(st, lease);
    return true;
  }).immediate());
}

/**
 * Sweeps for up to budgetMs: follows the open flips, then takes batch after
 * batch of the shared pass, one /lander read per name. Returns the run's counts.
 * options: client (createLanderClient), resolveNs, inspectRdap, clock, sleep.
 */
async function runListingSweep(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const sleep = o.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const st = listingStore(db);
  const { metaGet, metaSet } = st;
  const started = clock();
  const counts = { examined: 0, checked: 0, listed: 0, unlisted: 0, unknown: 0, opened: 0, cancelled: 0, dropped: 0, blockedBatches: 0, blocked: false, passCompleted: false, draining: false, idle: null, codes: {}, unknownCodes: {}, flips: null };
  const universeDay = metaGet('universe_day');
  const finish = extra => {
    const ms = clock() - started;
    if (client && counts.examined) { try { metaSet('concurrency', client.concurrency); } catch (_) { /* advisory */ } }
    const out = { ...counts, ...extra, cursor: metaGet('cursor') || '', ms, perMinute: ms > 0 ? Math.round(counts.checked / (ms / 60000)) : 0, concurrency: client ? client.concurrency : null };
    return out;
  };
  let client = null;
  if (!universeDay) return finish({ idle: 'no-universe' });
  client = o.client || createLanderClient({ concurrency: o.concurrency, minConcurrency: o.minConcurrency, timeoutMs: o.timeoutMs, startConcurrency: Number(metaGet('concurrency')) || undefined });
  const ownClient = !o.client;
  let held = null;
  try {
    // Names from three places in the walk, so a run of dead names at the cursor cannot hide the front.
    const front = await client.ensureFront([...new Set([metaGet('cursor') || '', '', 'm'].flatMap(from => st.page.all(from, 12).map(r => r.domain)))]);
    if (!front) {
      counts.blocked = true;
      metaSet('blocked', JSON.stringify({ at: new Date(clock()).toISOString(), reason: 'parking front not reachable' }));
      return finish({ idle: 'no-front' });
    }
    // Open flips first: they are few, and a sale waits on them.
    if (o.resolveNs && o.inspectRdap) counts.flips = await processFlips(db, { checkLander: domain => client.check(domain), resolveNs: o.resolveNs, inspectRdap: o.inspectRdap }, o);

    let blockedRun = 0;
    // A sweep the front was refusing takes small batches until one reads cleanly: with other checkers on
    // the pass, a refused batch cannot always be handed back, and its names would wait for the next pass.
    let probing = !!metaGet('blocked');
    while (clock() - started < o.budgetMs) {
      const lease = claimListingBatch(db, { ...o, worker: CLOUD_WORKER, count: probing ? Math.min(o.batch, o.blockedLease) : o.batch, concurrency: undefined });
      if (lease.idle) return finish({ idle: lease.idle });
      if (lease.passCompleted) { counts.passCompleted = true; break; }
      // Every name of the pass is handed out and a remote worker has yet to report: the next run closes the pass.
      if (lease.draining) { counts.draining = true; break; }
      counts.examined += lease.examined;
      counts.dropped += lease.dropped;
      if (!lease.leaseId) continue;
      held = lease.leaseId;
      // The control names are read with the lease, from the same address at the same moment.
      const controlAsked = lease.control || [];
      const read = await checkBatch(client, [...lease.names, ...controlAsked], { sleep });
      const results = read.results.slice(0, lease.names.length);
      const unreadable = results.filter(r => !r || r.state === 'unknown' && !r.code).length;
      const answer = (domain, r) => ({ domain, state: r ? r.state : 'unknown', code: r ? r.code : null });
      const applied = applyListingResults(db, {
        ...o, worker: CLOUD_WORKER, leaseId: lease.leaseId, concurrency: undefined,
        results: lease.names.map((domain, i) => answer(domain, results[i])),
        control: controlAsked.map((domain, i) => answer(domain, read.results[lease.names.length + i])),
      });
      held = null;
      // A lease dropped while its names were read (applied.ok false) leaves them to the next pass.
      if (applied.blocked || (!applied.ok && lease.names.length >= o.blockedMinBatch && unreadable / lease.names.length > o.blockedShare)) {
        // Blocked or failing: nothing was written, the names were handed back, the rate is halved.
        counts.blockedBatches += 1;
        blockedRun += 1;
        counts.blocked = true;
        probing = true;
        const statuses = {};
        for (const r of results) { const k = r && (r.error || r.status) || 'none'; statuses[k] = (statuses[k] || 0) + 1; }
        const reason = applied.degraded ? 'answers degraded: the front answers "not listed" for names stored as listed' : 'most checks unreadable';
        metaSet('blocked', JSON.stringify({ at: new Date(clock()).toISOString(), reason, statuses, ...(applied.degraded ? { control: applied.control } : {}), concurrency: client.halve() }));
        if (blockedRun >= o.maxBlockedBatches) break;
        await sleep(Math.min(o.maxBackoffMs, o.backoffMs * 2 ** (blockedRun - 1)));
        continue;
      }
      blockedRun = 0;
      probing = false;
      if (!applied.ok) continue;
      for (const key of ['checked', 'listed', 'unlisted', 'unknown', 'opened', 'cancelled']) counts[key] += applied[key];
      for (const key of ['codes', 'unknownCodes']) for (const [code, n] of Object.entries(applied[key])) counts[key][code] = (counts[key][code] || 0) + n;
      await new Promise(resolve => setImmediate(resolve));
    }
    if (!counts.blocked) metaSet('blocked', null);
    return finish({});
  } finally {
    if (held) { try { releaseListingLease(db, { leaseId: held, worker: CLOUD_WORKER }); } catch (_) { /* the lease runs out by itself */ } }
    if (ownClient) client.close();
  }
}

// ── repair of 2026-12-02 ──────────────────────────────────────────────────

const REPAIR_KEY = 'repair_degraded_20261202';
const REPAIR_FROM = Date.parse('2026-12-01T23:30:00Z');
const REPAIR_TO = Date.parse('2026-12-02T00:34:00Z');

/**
 * Undoes what one remote worker wrote while the front was answering its address "not listed" for
 * every name (2026-12-01 23:32 to 2026-12-02 00:32:50 UTC; that worker read 4.25 million names, the
 * in-cloud sweep 0.64 million). Between those times 86-91% of names read as not listed against the
 * usual 20-30%, and 78,920 flips opened in the first two minutes of the next pass on names production
 * still read as listed. A "not listed" read of that window cannot be told true from false, so every
 * one is undone and read again:
 *   * a name that was listed before goes back to that listing state (its flip of the window is deleted,
 *     unless the name has been read "not listed" again after the window or its flip was already confirmed);
 *   * a name never seen before goes back to unseen;
 *   * the pass that "completed" at 00:31:34 is not a pass: its completion is cleared.
 * Reads of "listed" in the window stand (a degraded answer never says listed). Runs once; idempotent.
 * Returns the counts, or null when it has already run.
 */
function repairDegradedReads(db, options = {}) {
  ensureListingSchema(db);
  const metaGet = metaReader(db);
  const metaSet = metaWriter(db);
  if (metaGet(REPAIR_KEY)) return null;
  const from = options.from == null ? REPAIR_FROM : options.from;
  const to = options.to == null ? REPAIR_TO : options.to;
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const counts = { relisted: 0, unseen: 0, flipsDeleted: 0, passCleared: false };
  // By primary-key range, a chunk per transaction, so the write-ahead log stays small and other writers get their turn.
  const edge = db.prepare(`SELECT domain FROM ${TABLE} WHERE domain > ? ORDER BY domain LIMIT 1 OFFSET ?`);
  const relist = db.prepare(`UPDATE ${TABLE} SET state = listed_state, checked_at = listed_at WHERE domain > ? AND domain <= ? AND state = ${S_UNLISTED} AND checked_at >= ? AND checked_at <= ? AND listed_state IS NOT NULL AND listed_at IS NOT NULL`);
  const unsee = db.prepare(`UPDATE ${TABLE} SET state = ${S_UNSEEN}, checked_at = 0, listed_at = NULL, listed_state = NULL WHERE domain > ? AND domain <= ? AND state = ${S_UNLISTED} AND checked_at >= ? AND checked_at <= ?`);
  const chunk = Math.max(1, Number(options.chunk) || 50000);
  let after = '';
  for (;;) {
    const end = edge.get(after, chunk - 1);
    const until = end ? end.domain : '\uffff';
    lockRetrySync(() => db.transaction(() => {
      counts.relisted += Number(relist.run(after, until, from, to).changes) || 0;
      counts.unseen += Number(unsee.run(after, until, from, to).changes) || 0;
    }).immediate());
    if (!end) break;
    after = end.domain;
  }
  lockRetrySync(() => db.transaction(() => {
    // A flip of the window stands when the name has been read "not listed" again since, by a checker that was
    // answered truthfully (the in-cloud sweep went on reading after the worker stopped), or was already confirmed.
    counts.flipsDeleted = Number(db.prepare(`DELETE FROM ${FLIPS_TABLE} WHERE status = 'pending-confirm' AND confirmed_at IS NULL AND first_unlisted_at >= ? AND first_unlisted_at <= ?
      AND NOT EXISTS (SELECT 1 FROM ${TABLE} AS r WHERE r.domain = ${FLIPS_TABLE}.domain AND r.state = ${S_UNLISTED} AND r.checked_at > ?)`).run(from, to, to).changes) || 0;
    const completed = Date.parse(metaGet('pass_completed_at') || '');
    if (Number.isFinite(completed) && completed >= from && completed <= to) {
      metaSet('pass_completed_at', null);
      metaSet('last_pass', null);
      counts.passCleared = true;
    }
    metaSet(REPAIR_KEY, JSON.stringify({ ...counts, from: new Date(from).toISOString(), to: new Date(to).toISOString(), at: new Date(clock()).toISOString() }));
  }).immediate());
  return counts;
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
function listingSweepStatus(db, nowMs = Date.now()) {
  // The lane's numbers come from its own database; the sales it found are in sale_watch.db, where the ledger reads them.
  const store = listingReadDb(db);
  let meta;
  try { meta = Object.fromEntries(store.prepare(`SELECT key, value FROM ${META_TABLE}`).all().map(r => [r.key, r.value])); } catch (_) { return null; }
  const countIn = handle => (sql, ...args) => { try { return Number(handle.prepare(sql).get(...args).n) || 0; } catch (_) { return 0; } };
  const count = countIn(store);
  const lastRun = parseJson(meta.last_run);
  const cloudPerMinute = lastRun && lastRun.perMinute != null ? lastRun.perMinute : null;
  // Remote workers (bin/listing-sweep-worker.mjs): who, last seen, names a minute. One that has not
  // reported for workerActiveMs adds nothing to the lane's rate.
  const remoteWorkers = Object.entries(parseJson(meta.remote_workers, {}) || {}).map(([worker, w]) => {
    const active = Number.isFinite(Date.parse(w.lastSeenAt)) && nowMs - Date.parse(w.lastSeenAt) <= DEFAULTS.workerActiveMs;
    return { worker, lastSeenAt: w.lastSeenAt || null, namesPerMinute: w.perMinute == null ? null : w.perMinute, names: Number(w.names) || 0, concurrency: w.concurrency == null ? null : w.concurrency, blocked: !!w.blocked, degraded: !!w.degraded, active };
  }).sort((x, y) => String(y.lastSeenAt).localeCompare(String(x.lastSeenAt)));
  const remotePerMinute = remoteWorkers.reduce((sum, w) => sum + (w.active && w.namesPerMinute ? w.namesPerMinute : 0), 0);
  return {
    universe: { day: meta.universe_day || null, names: Number(meta.universe_names) || 0, source: meta.universe_source || null, refreshedAt: meta.universe_refreshed_at || null, failedZones: parseJson(meta.universe_failed_zones, []).length, error: meta.universe_error || null },
    passStartedAt: meta.pass_started_at || null,
    lastFullPassAt: meta.pass_completed_at || null,
    lastPass: parseJson(meta.last_pass),
    // Every source address together: the in-cloud sweep's last run plus the remote workers reporting now.
    namesPerMinute: cloudPerMinute == null && !remotePerMinute ? null : (cloudPerMinute || 0) + remotePerMinute,
    cloudNamesPerMinute: cloudPerMinute,
    remoteNamesPerMinute: remotePerMinute,
    remoteWorkers,
    leasesOut: count(`SELECT COUNT(*) AS n FROM ${LEASES_TABLE}`),
    lastRunAt: lastRun ? lastRun.at : null,
    blocked: parseJson(meta.blocked),
    unknownCodes: parseJson(meta.unknown_codes, {}),
    flipsPendingSecondCheck: count(`SELECT COUNT(*) AS n FROM ${FLIPS_TABLE} WHERE status = 'pending-confirm'`),
    flipsPendingRegistry: count(`SELECT COUNT(*) AS n FROM ${FLIPS_TABLE} WHERE status = 'pending-registry'`),
    salesFound: countIn(db)(`SELECT COUNT(*) AS n FROM ${SALES_TABLE}`),
    store: { ownFile: store !== db, movedAt: meta.store_moved_at || null },
    repair: parseJson(meta[REPAIR_KEY]),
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
  sweptZones, LISTING_DB_FILE, listingDbPath, openListingDb, TABLE, FLIPS_TABLE, SALES_TABLE, META_TABLE, LEASES_TABLE, CLOUD_WORKER, PROVIDER, CLASSIFICATION, REASON, DEFAULTS, LANDER_CODES, ACTIVE_FLIPS,
  S_UNSEEN, S_BUY_NOW, S_MAKE_OFFER, S_UNLISTED,
  ensureListingSchema, parseLanderLocation, nextListingState, registryChange, onProviderNameservers, saleDecision,
  createLanderClient, checkBatch, createCheckPool, createRecentAuctionChecker, refreshListingUniverse, processFlips, claimListingBatch, applyListingResults, releaseListingLease, repairDegradedReads, runListingSweep, recordRun, listingSweepStatus, listingSale, listingSaleDays,
};
