'use strict';

/**
 * Sale Watch .com + .ai Marketplace Listing-Flip Sweep (Spaceship SellerHub + Atom).
 *
 * Complements the Afternic listing sweep (server/sale-watch-listing-sweep.js)
 * by tracking .ai and .com domains that stay on Spaceship SellerHub or Atom
 * nameservers after selling to end users (where day-over-day zone-NS diffing
 * cannot see a departure):
 *
 *   1. Spaceship SellerHub (launch1/launch2.spaceship.net/.com):
 *      Active SellerHub listings resolve to Spaceship's SellerHub front IPs
 *      (44.232.173.249 / 52.40.42.113) and serve "<domain> for sale | Spaceship.com".
 *      Pure DNS A-record sweeps run at ~8k-12k names/min with zero HTTP load.
 *      When a previously listed domain moves off SellerHub IPs, flip
 *      confirmation double-checks plain HTTP (self-healing if Spaceship
 *      rotates IPs), confirms NS are still Spaceship SellerHub, and confirms
 *      a real end-user sale via registry evidence:
 *        - registry transfer event, OR
 *        - registrar left Spaceship, OR
 *        - registry last-changed after listed_at AND buyer pointed A record to
 *          a non-parking host (SPACESHIP_OTHER_IP: Vercel, Shopify, etc.).
 *      This blocks seller delist + lock-toggle false positives on Parking/ENODATA.
 *
 *   2. Atom Premium / White-Label (ns1-4.atom.com, ns1-4.squadhelp.com):
 *      Paced plain HTTP HEAD / on Atom's openresty redirect front (52.20.84.62,
 *      ~2.8 req/s = ~240k/day, zero Cloudflare-challenged pages fetched):
 *        - https://www.atom.com/name/<Brand> (or white-label /name/<Brand>) -> listed
 *        - https://domains.atom.com/lpd/name/<domain> (generic unrouted fallback) -> unlisted
 *      Uses priority tiering so .ai (all ~22k) and confirmed .com Atom Premium
 *      listings are ALWAYS swept daily, while .com unseen baseline and weekly
 *      LPD re-discovery fill remaining budget without ever starving .ai.
 *
 * Confirmed sales write directly into sale_watch_ledger (verdict 'sold',
 * classification 'listing-closed') and sale_watch_listing_sales.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const dnsPromises = require('node:dns').promises;

const listingSweep = require('./sale-watch-listing-sweep');

const TABLE = 'sale_watch_market_sweep';
const FLIPS_TABLE = 'sale_watch_market_flips';
const META_TABLE = 'sale_watch_market_meta';
const SALES_TABLE = 'sale_watch_listing_sales';
const CLASSIFICATION = 'listing-closed';

const S_UNSEEN = 0;
const S_LISTED = 1;
const S_UNLISTED = 2;

const HOUR = 3600000;
const DAY = 86400000;

const VERIFICATION_NS_PATTERN = /(?:^|\.)(?:verify\.hn|verify-domain\.com)$/i;
const SPACESHIP_REGISTRAR_PATTERN = /\bspaceship\b/i;
const SPACESHIP_BULK_DELIST_MIN = 5;
const SPACESHIP_BULK_WINDOW_MS = 10 * 60000;

const PROVIDERS = Object.freeze({
  spaceship: Object.freeze({
    id: 'spaceship',
    name: 'Spaceship SellerHub',
    lane: 'spaceship-listing',
    reason: 'listing closed at Spaceship SellerHub, registry record changed',
    nameservers: new Set([
      'launch1.spaceship.net',
      'launch2.spaceship.net',
      'launch1.spaceship.com',
      'launch2.spaceship.com',
    ]),
  }),
  atom: Object.freeze({
    id: 'atom',
    name: 'Atom',
    lane: 'atom-listing',
    reason: 'listing closed at Atom, registry record changed',
    nameservers: new Set([
      'ns1.atom.com',
      'ns2.atom.com',
      'ns3.atom.com',
      'ns4.atom.com',
      'ns1.squadhelp.com',
      'ns2.squadhelp.com',
      'ns3.squadhelp.com',
      'ns4.squadhelp.com',
    ]),
  }),
});

const SPACESHIP_SELLERHUB_IPS = Object.freeze(new Set(['44.232.173.249', '52.40.42.113']));
const SPACESHIP_PARKING_IPS = Object.freeze(new Set(['34.216.117.25', '54.149.79.189']));
const DEFAULT_ATOM_FRONT_IP = '52.20.84.62';

const DEFAULTS = Object.freeze({
  budgetMs: 6 * 60000,
  spaceshipConcurrency: 80,
  atomConcurrency: 1,
  atomPaceMs: 350,
  batch: 400,
  atomBatch: 25,
  httpTimeoutMs: 5000,
  dailyRecheckMs: 20 * HOUR,
  spaceshipUnlistedRecheckMs: 3 * DAY,
  atomUnlistedRecheckMs: 7 * DAY,
  confirmGapMs: 1 * HOUR,
  registryBeforeDays: 10,
  registryAfterDays: 3,
  registryWatchDays: 14,
  registryRecheckMs: 12 * HOUR,
  registryRetryMs: 1 * HOUR,
  renewalDays: 2,
  maxFlipsPerRun: 600,
  flipConcurrency: 6,
  blockedShare: 0.5,
  blockedMinBatch: 20,
});

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const dayNumber = day => Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY);
const tldOf = domain => {
  const clean = String(domain || '').toLowerCase().replace(/\.$/, '');
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx + 1) : '';
};

function marketZones(env = process.env) {
  const raw = env.DOMAINSCOUT_SALE_WATCH_AI_MARKET_ZONES === undefined
    ? 'ai,com'
    : String(env.DOMAINSCOUT_SALE_WATCH_AI_MARKET_ZONES);
  const zones = raw.split(',').map(z => z.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  return zones.length ? [...new Set(zones)] : ['ai', 'com'];
}

function ensureAiMarketSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      provider TEXT NOT NULL,
      domain TEXT NOT NULL,
      tld TEXT NOT NULL DEFAULT 'ai',
      uday INTEGER NOT NULL,
      state INTEGER NOT NULL DEFAULT 0,
      code TEXT,
      checked_at INTEGER NOT NULL DEFAULT 0,
      listed_at INTEGER,
      listed_code TEXT,
      PRIMARY KEY (provider, domain)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${FLIPS_TABLE} (
      provider TEXT NOT NULL,
      domain TEXT NOT NULL,
      status TEXT NOT NULL,
      listed_code TEXT,
      listed_at INTEGER,
      first_unlisted_at INTEGER NOT NULL,
      confirmed_at INTEGER,
      lander_checked_at INTEGER,
      registry_checked_at INTEGER,
      registry_json TEXT,
      note TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, domain)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${FLIPS_TABLE}_due ON ${FLIPS_TABLE}(status, registry_checked_at, first_unlisted_at);
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  `);
  // Non-destructive upgrade for databases created before the tld column was added.
  const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all().map(c => c.name);
  if (!cols.includes('tld')) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN tld TEXT NOT NULL DEFAULT 'ai'`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_uday ON ${TABLE}(provider, uday, domain);
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_due ON ${TABLE}(provider, tld, state, checked_at, domain);
  `);
}

function metaReader(db) {
  const get = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`);
  return key => { const row = get.get(key); return row ? row.value : null; };
}

function metaWriter(db) {
  const set = db.prepare(`INSERT INTO ${META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  return (key, value) => set.run(key, value == null ? null : String(value));
}

function parseJson(raw, fallback = null) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function lockRetrySync(fn, { retries = 12 } = {}) {
  const { isLockError } = require('./sale-watch-reconstruction');
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); } catch (error) {
      if (!isLockError(error) || attempt >= retries) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(30000, 500 * 2 ** attempt));
    }
  }
}

/** True when all non-verification nameservers belong to the given provider. */
function onMarketNameservers(hosts, providerId) {
  const provider = PROVIDERS[providerId];
  if (!provider) return false;
  const list = (Array.isArray(hosts) ? hosts : [])
    .map(h => String(h || '').toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  if (!list.length) return false;
  const primary = list.filter(h => !VERIFICATION_NS_PATTERN.test(h));
  return primary.length > 0 && primary.every(h => provider.nameservers.has(h));
}

/** Classifies a Spaceship domain's DNS IPv4 answer into listed / unlisted / unknown. */
function classifySpaceshipIps(ips, dnsErrorCode = null) {
  if (dnsErrorCode) {
    const code = String(dnsErrorCode).toUpperCase();
    if (code === 'ENODATA' || code === 'ENOTFOUND' || code === 'NXDOMAIN') {
      return { state: 'unlisted', code: 'SPACESHIP_NO_A', ips: [] };
    }
    return { state: 'unknown', code: `DNS_${code}`, ips: [] };
  }
  const clean = (Array.isArray(ips) ? ips : []).map(ip => String(ip).trim()).filter(Boolean);
  if (!clean.length) return { state: 'unlisted', code: 'SPACESHIP_NO_A', ips: [] };
  if (clean.some(ip => SPACESHIP_SELLERHUB_IPS.has(ip))) {
    return { state: 'listed', code: 'SPACESHIP_SELLERHUB', ips: clean };
  }
  if (clean.every(ip => SPACESHIP_PARKING_IPS.has(ip))) {
    return { state: 'unlisted', code: 'SPACESHIP_PARKING', ips: clean };
  }
  return { state: 'unlisted', code: 'SPACESHIP_OTHER_IP', ips: clean };
}

/** Parses Spaceship plain-HTTP lander HTML during flip confirmation (self-healing against IP rotation). */
function parseSpaceshipHtml(status, html) {
  if (!Number.isFinite(Number(status))) return { state: 'unknown', code: 'HTTP_ERR' };
  const s = Number(status);
  if (s === 429 || s >= 500) return { state: 'unknown', code: `HTTP_${s}` };
  const title = (String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  if (/\bfor sale\s*\|\s*spaceship\.com/i.test(title)) {
    return { state: 'listed', code: 'SPACESHIP_SELLERHUB_HTTP' };
  }
  if (/parking page/i.test(title)) {
    return { state: 'unlisted', code: 'SPACESHIP_PARKING_HTTP' };
  }
  return { state: 'unlisted', code: `SPACESHIP_HTTP_${s}` };
}

/**
 * Parses Atom's plain HTTP HEAD 302 Location header from 52.20.84.62.
 * Never touches Cloudflare-challenged destination pages.
 */
function parseAtomRedirect(status, location) {
  const s = Number(status);
  if (!Number.isFinite(s) || s === 429 || s === 403 || s >= 500) {
    return { state: 'unknown', code: Number.isFinite(s) ? `HTTP_${s}` : 'HTTP_ERR' };
  }
  if (s >= 300 && s < 400 && location) {
    let url;
    try { url = new URL(location); } catch { return { state: 'unknown', code: 'BAD_LOC' }; }
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname || '';
    if (host === 'domains.atom.com' && /^\/lpd\/name\//i.test(pathname)) {
      return { state: 'unlisted', code: 'ATOM_LPD_FALLBACK' };
    }
    if ((host === 'www.atom.com' || host === 'atom.com' || host === 'www.squadhelp.com' || host === 'squadhelp.com') && /^\/name\/[^/]+/i.test(pathname)) {
      return { state: 'listed', code: 'ATOM_PREMIUM' };
    }
    if (host !== 'domains.atom.com' && /^\/name\/[^/]+/i.test(pathname)) {
      return { state: 'listed', code: 'ATOM_WHITELABEL' };
    }
    return { state: 'unlisted', code: 'ATOM_OTHER_REDIRECT' };
  }
  if (s === 200 || s === 404) return { state: 'unlisted', code: `ATOM_HTTP_${s}` };
  return { state: 'unknown', code: `HTTP_${s}` };
}

async function mapLimit(values, limit, mapper) {
  const out = new Array(values.length);
  let next = 0;
  const run = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= values.length) return;
      out[i] = await mapper(values[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, values.length)) }, run));
  return out;
}

function httpHead(ip, host, timeoutMs = DEFAULTS.httpTimeoutMs, agent = null) {
  return new Promise(resolve => {
    let settled = false;
    const done = val => { if (!settled) { settled = true; resolve(val); } };
    const req = http.request({
      host: ip,
      port: 80,
      path: '/',
      method: 'HEAD',
      agent: agent === false ? false : (agent || undefined),
      headers: { Host: host, 'User-Agent': 'DomainScout/1.0' },
    }, res => {
      res.resume();
      done({ status: res.statusCode, location: res.headers.location || null });
    });
    const timer = setTimeout(() => { req.destroy(); done({ error: 'timeout' }); }, timeoutMs);
    req.on('response', () => clearTimeout(timer));
    req.on('error', err => { clearTimeout(timer); done({ error: err.code || err.message }); });
    req.end();
  });
}

function httpGetSmall(ip, host, timeoutMs = DEFAULTS.httpTimeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    let body = '';
    const done = val => { if (!settled) { settled = true; resolve(val); } };
    const req = http.request({
      host: ip,
      port: 80,
      path: '/',
      method: 'GET',
      headers: { Host: host, 'User-Agent': 'Mozilla/5.0' },
    }, res => {
      res.on('data', chunk => {
        if (body.length < 4096) body += chunk.toString('utf8');
        if (body.length >= 4096) { res.destroy(); done({ status: res.statusCode, html: body }); }
      });
      res.on('end', () => done({ status: res.statusCode, html: body }));
    });
    const timer = setTimeout(() => { req.destroy(); done({ error: 'timeout' }); }, timeoutMs);
    req.on('response', () => clearTimeout(timer));
    req.on('error', err => { clearTimeout(timer); done({ error: err.code || err.message }); });
    req.end();
  });
}

/**
 * Refreshes the Spaceship SellerHub + Atom universe across configured zones
 * (default: ['ai', 'com']) from:
 *   - .ai: S3 observed-zone snapshot AND/OR local /data/universe/observed/ai.<day>.answers.jsonl
 *   - .com (and any CZDS zone): S3 daily zone capture (${prefix}/latest.json)
 * Each zone tracks its own last-loaded run key independently.
 */
async function refreshAiMarketUniverse(db, options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const pause = options.pause || (() => new Promise(resolve => setImmediate(resolve)));
  ensureAiMarketSchema(db);
  const metaGet = metaReader(db);
  const metaSet = metaWriter(db);
  const dataDir = options.dataDir || process.env.DOMAINSCOUT_DATA_DIR || '/data';
  const store = options.store || null;
  const zones = Array.isArray(options.zones) ? options.zones : marketZones(options.env || process.env);

  const upsert = db.prepare(`
    INSERT INTO ${TABLE}(provider, domain, tld, uday) VALUES (?, ?, ?, ?)
    ON CONFLICT(provider, domain) DO UPDATE SET uday = excluded.uday WHERE ${TABLE}.uday < excluded.uday
  `);
  const writeBatch = db.transaction((rows, uday) => {
    for (const [provider, domain, tld] of rows) upsert.run(provider, domain, tld, uday);
  });

  const totals = { spaceship: 0, atom: 0 };
  const zoneResults = {};
  let anyRefreshed = false;

  const createCollector = (targetTld, uday) => {
    let buffer = [];
    const counts = { spaceship: 0, atom: 0 };
    const flush = async () => {
      if (!buffer.length) return;
      const rows = buffer;
      buffer = [];
      lockRetrySync(() => writeBatch.immediate(rows, uday));
      await pause();
    };
    const consider = async (domain, hosts) => {
      if (!domain || !Array.isArray(hosts) || !hosts.length) return;
      if (tldOf(domain) !== targetTld) return;
      for (const providerId of ['spaceship', 'atom']) {
        if (onMarketNameservers(hosts, providerId)) {
          counts[providerId] += 1;
          totals[providerId] += 1;
          buffer.push([providerId, domain, targetTld]);
          if (buffer.length >= 2000) await flush();
          return;
        }
      }
    };
    return { consider, flush, counts };
  };

  // Load S3 daily CZDS manifest once if we need any CZDS zone (e.g. 'com').
  let czdsManifest = null;
  let snapshots = null;
  let prefix = options.prefix || null;
  if (store) {
    snapshots = require('./universe-snapshots');
    prefix = prefix || snapshots.PREFIX;
    if (zones.some(z => z !== 'ai')) {
      try {
        let latest = await snapshots.getJson(store, `${prefix}/latest.json`);
        if (latest && latest.complete && !Array.isArray(latest.zones) && latest.runId) {
          latest = await snapshots.getJson(store, `${prefix}/runs/${latest.day}/${latest.runId}/manifest.json`);
        }
        if (latest && latest.complete && Array.isArray(latest.zones) && /^\d{4}-\d{2}-\d{2}$/.test(latest.day || '')) {
          czdsManifest = latest;
        }
      } catch (err) {
        metaSet('universe_s3_error', String(err && err.message || err).slice(0, 200));
      }
    }
  }

  for (const tld of zones) {
    if (tld === 'ai') {
      let s3Loaded = false;
      if (store && snapshots) {
        try {
          const run = await snapshots.getJson(store, `${prefix}/observed/ai/latest.json`);
          const shortfall = run && run.complete && run.stats ? require('./observed-zones').captureShortfall(run.stats) : null;
          const snapshot = !shortfall && run && run.complete && run.receipt && run.receipt.snapshot;
          if (snapshot && /^\d{4}-\d{2}-\d{2}$/.test(run.day || '')) {
            const runKey = String(snapshot.key || snapshot.sha256 || run.runId || run.day);
            if (metaGet('universe_complete_day_ai') !== run.day || metaGet('universe_complete_run_ai') !== runKey) {
              const { delegations } = require('./zone-ns-movement');
              const collector = createCollector('ai', dayNumber(run.day));
              const source = await snapshots.verifiedObjectStream(store, snapshot, options.signal);
              for await (const entry of delegations(source, { zone: 'ai', signal: options.signal })) {
                await collector.consider(entry.name, entry.ns);
              }
              await collector.flush();
              metaSet('universe_complete_day_ai', run.day);
              metaSet('universe_complete_run_ai', runKey);
              metaSet('universe_day_ai', run.day);
              zoneResults.ai = { refreshed: true, source: 's3-observed-ai', day: run.day, partial: false, counts: collector.counts };
              anyRefreshed = true;
              s3Loaded = true;
            }
          }
        } catch (err) {
          metaSet('universe_s3_error_ai', String(err && err.message || err).slice(0, 200));
        }
      }

      if (!s3Loaded) {
        const observedDir = path.join(dataDir, 'universe', 'observed');
        let newestLocal = null;
        try {
          const files = await fsp.readdir(observedDir);
          const candidates = files
            .map(name => ({ name, m: name.match(/^ai\.(\d{4}-\d{2}-\d{2})\.answers\.jsonl$/) }))
            .filter(x => x.m)
            .sort((a, b) => b.m[1].localeCompare(a.m[1]));
          if (candidates.length) {
            const fullPath = path.join(observedDir, candidates[0].name);
            const st = await fsp.stat(fullPath);
            newestLocal = { day: candidates[0].m[1], file: fullPath, size: st.size };
          }
        } catch { /* no local observed dir */ }

        if (newestLocal && newestLocal.size > 0) {
          const sig = `${newestLocal.day}:${newestLocal.size}`;
          if (metaGet('universe_local_sig_ai') !== sig) {
            const collector = createCollector('ai', dayNumber(newestLocal.day));
            const rl = readline.createInterface({ input: fs.createReadStream(newestLocal.file), crlfDelay: Infinity });
            for await (const line of rl) {
              if (!line) continue;
              try {
                const row = JSON.parse(line);
                if (Array.isArray(row) && row[1] === 1 && typeof row[0] === 'string' && Array.isArray(row[2])) {
                  await collector.consider(row[0].toLowerCase(), row[2]);
                }
              } catch { /* truncated line while writing */ }
            }
            await collector.flush();
            metaSet('universe_local_sig_ai', sig);
            metaSet('universe_day_ai', newestLocal.day);
            zoneResults.ai = { refreshed: true, source: 'local-observed-ai', day: newestLocal.day, partial: true, counts: collector.counts };
            anyRefreshed = true;
          } else {
            zoneResults.ai = { refreshed: false, reason: 'current', day: metaGet('universe_day_ai') };
          }
        } else {
          zoneResults.ai = { refreshed: false, reason: 'current', day: metaGet('universe_day_ai') };
        }
      }
      continue;
    }

    // CZDS zone (e.g. 'com') from S3 daily zone capture.
    const zoneEntry = czdsManifest && czdsManifest.zones.find(z => z && z.tld === tld && z.snapshot);
    if (!zoneEntry || !snapshots) {
      zoneResults[tld] = { refreshed: false, reason: store ? 'no-snapshot' : 'no-store', day: metaGet(`universe_day_${tld}`) };
      continue;
    }
    const runKey = String(zoneEntry.snapshot.key || zoneEntry.snapshot.sha256 || czdsManifest.runId || czdsManifest.day);
    if (metaGet(`universe_complete_day_${tld}`) === czdsManifest.day && metaGet(`universe_complete_run_${tld}`) === runKey) {
      zoneResults[tld] = { refreshed: false, reason: 'current', day: czdsManifest.day };
      continue;
    }
    try {
      const { delegations } = require('./zone-ns-movement');
      const collector = createCollector(tld, dayNumber(czdsManifest.day));
      const source = await snapshots.verifiedObjectStream(store, zoneEntry.snapshot, options.signal);
      for await (const entry of delegations(source, { zone: tld, signal: options.signal })) {
        await collector.consider(entry.name, entry.ns);
      }
      await collector.flush();
      metaSet(`universe_complete_day_${tld}`, czdsManifest.day);
      metaSet(`universe_complete_run_${tld}`, runKey);
      metaSet(`universe_day_${tld}`, czdsManifest.day);
      zoneResults[tld] = { refreshed: true, source: 's3-czds', day: czdsManifest.day, partial: false, counts: collector.counts };
      anyRefreshed = true;
    } catch (err) {
      zoneResults[tld] = { refreshed: false, error: String(err && err.message || err).slice(0, 200) };
    }
  }

  if (anyRefreshed) {
    const newestDay = zones.map(z => metaGet(`universe_day_${z}`)).filter(Boolean).sort().at(-1) || null;
    if (newestDay) metaSet('universe_day', newestDay);
    metaSet('universe_zones', JSON.stringify(zones));
    metaSet('universe_refreshed_at', new Date(clock()).toISOString());
  }

  return {
    refreshed: anyRefreshed,
    day: metaGet('universe_day'),
    counts: totals,
    zones: zoneResults,
  };
}

/**
 * Priority-tiered selection for the next batch of domains to sweep.
 * Uses idx_sale_watch_market_sweep_due(provider, tld, state, checked_at, domain).
 *
 *   Atom (2.8 req/s ≈ 240k/day):
 *     1. ALL .ai due (> dailyRecheckMs)             — .ai ALWAYS runs daily
 *     2. ALL .com listed (Atom Premium) due (>20h)  — every flippable .com Premium runs daily
 *     3. .com unseen (initial baseline)             — fills remaining budget
 *     4. .com unlisted (LPD fallback) due (> 7d)    — weekly discovery of new Premiums
 *
 *   Spaceship SellerHub (DNS A-records, ~10k/min):
 *     1. ALL .ai due (> dailyRecheckMs)
 *     2. ALL .com listed due (> dailyRecheckMs)
 *     3. .com unseen (initial baseline)
 *     4. .com unlisted due (> spaceshipUnlistedRecheckMs)
 */
function selectNextMarketBatch(db, providerId, limit, nowMs, o) {
  const dailyCutoff = nowMs - o.dailyRecheckMs;
  const unlistedCutoff = nowMs - (providerId === 'atom' ? o.atomUnlistedRecheckMs : o.spaceshipUnlistedRecheckMs);

  const qByTldAnyState = db.prepare(`
    SELECT domain, tld, state, listed_at, listed_code FROM ${TABLE}
    WHERE provider = ? AND tld = ? AND checked_at <= ?
    ORDER BY checked_at ASC, domain ASC
    LIMIT ?
  `);
  const qByTldState = db.prepare(`
    SELECT domain, tld, state, listed_at, listed_code FROM ${TABLE}
    WHERE provider = ? AND tld = ? AND state = ? AND checked_at <= ?
    ORDER BY checked_at ASC, domain ASC
    LIMIT ?
  `);
  const qUnseen = db.prepare(`
    SELECT domain, tld, state, listed_at, listed_code FROM ${TABLE}
    WHERE provider = ? AND tld = ? AND state = ${S_UNSEEN}
    ORDER BY checked_at ASC, domain ASC
    LIMIT ?
  `);

  const out = [];
  const seen = new Set();
  const add = rows => {
    for (const r of rows) {
      if (out.length >= limit) return;
      if (seen.has(r.domain)) continue;
      seen.add(r.domain);
      out.push(r);
    }
  };

  // Tier 1: .ai daily (all states)
  add(qByTldAnyState.all(providerId, 'ai', dailyCutoff, limit));
  if (out.length >= limit) return { tier: 'ai-daily', rows: out };

  // Tier 2: .com confirmed listed daily
  add(qByTldState.all(providerId, 'com', S_LISTED, dailyCutoff, limit - out.length));
  if (out.length >= limit) return { tier: 'com-listed-daily', rows: out };

  // Tier 3: .com unseen initial baseline
  add(qUnseen.all(providerId, 'com', limit - out.length));
  if (out.length >= limit) return { tier: 'com-baseline', rows: out };

  // Tier 4: .com unlisted weekly/periodic re-discovery
  add(qByTldState.all(providerId, 'com', S_UNLISTED, unlistedCutoff, limit - out.length));
  return { tier: out.length ? 'com-rediscover' : 'idle', rows: out };
}

/**
 * Evaluates a single market flip with strict end-user precision:
 *   - Requires double-checked unlisted state, provider NS retained, and
 *     registryChange() after listed_at (rejecting renewals & new regs).
 *   - For Spaceship SellerHub specifically: if the domain stayed at Spaceship
 *     registrar with NO transfer event and only moved to Spaceship Parking or
 *     ENODATA (no buyer host IP), wait rather than calling a potential seller
 *     delist + lock toggle a sale.
 */
function marketSaleDecision({ providerId, flip, check, nameservers = null, rdap = null, nowMs }, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const provider = PROVIDERS[providerId];
  const keep = flip.status || 'pending-confirm';
  if (!flip.listed_at) return { status: 'closed', note: 'never seen listed' };
  if (!check || check.state === 'unknown') return { status: keep, note: 'listing check unreadable' };
  if (check.state === 'listed') return { status: 'cancelled', note: 'listed again' };
  if (nowMs - flip.first_unlisted_at < o.confirmGapMs) return { status: keep, note: 'waiting for the second check' };
  const watchOver = nowMs - flip.first_unlisted_at > o.registryWatchDays * DAY;
  if (nameservers == null) {
    return watchOver
      ? { status: 'closed', confirmed: true, note: 'no registry change in 14 days' }
      : { status: 'pending-registry', confirmed: true, note: 'nameservers unreadable' };
  }
  if (!onMarketNameservers(nameservers, providerId)) {
    return { status: 'left', confirmed: true, note: `left ${provider.name} nameservers` };
  }
  if (!rdap) {
    return watchOver
      ? { status: 'closed', confirmed: true, note: 'no registry change in 14 days' }
      : { status: 'pending-registry', confirmed: true };
  }
  const registry = listingSweep.registryChange(rdap, flip.first_unlisted_at, { ...o, listedAtMs: flip.listed_at });
  const summary = {
    event: registry.event,
    date: registry.date,
    reason: registry.reason,
    registrar: rdap.registrar || null,
    sourceUrl: rdap.sourceUrl || null,
    checkedAt: rdap.checkedAt || new Date(nowMs).toISOString(),
    error: rdap.error || null,
  };
  if (!registry.changed) {
    if (rdap.error) {
      return {
        status: watchOver ? 'closed' : 'pending-registry',
        confirmed: true,
        registry: summary,
        registryFailed: true,
        note: watchOver ? 'no registry change in 14 days' : 'registry unreadable',
      };
    }
    return {
      status: watchOver ? 'closed' : 'pending-registry',
      confirmed: true,
      registry: summary,
      note: watchOver ? 'no registry change in 14 days' : registry.reason,
    };
  }
  // Bulk-delist cohort guard for Spaceship SellerHub (no hedging on isolated
  // end-user internal pushes!): real end-user Spaceship checkouts default to an
  // internal push at Spaceship (keeping Registrar: Spaceship, Inc., updating
  // Updated Date, and clearing the SellerHub A record before site launch).
  // Isolated flips are genuine end-user sales. Only suppress a bulk burst
  // (>= 5 Spaceship names sharing the same 10-min Updated Date bucket while
  // staying at Spaceship registrar without a transfer or buyer host IP).
  if (providerId === 'spaceship') {
    const isTransfer = registry.event === 'transfer';
    const leftSpaceshipRegistrar = Boolean(rdap.registrar && !SPACESHIP_REGISTRAR_PATTERN.test(rdap.registrar));
    const buyerHostIp = check.code === 'SPACESHIP_OTHER_IP';
    const cohortCount = Number(options.spaceshipDelistCohortCount || 0);
    if (!isTransfer && !leftSpaceshipRegistrar && !buyerHostIp && cohortCount >= SPACESHIP_BULK_DELIST_MIN) {
      return {
        status: 'closed',
        confirmed: true,
        registry: summary,
        note: `bulk Spaceship portfolio delist cohort (${cohortCount} names)`,
      };
    }
  }
  const confirmedAt = flip.confirmed_at || nowMs;
  return {
    status: 'sold',
    confirmed: true,
    registry: summary,
    evidence: {
      lane: provider.lane,
      provider: provider.name,
      reason: provider.reason,
      saleDay: isoDay(flip.first_unlisted_at),
      listed: { code: flip.listed_code, checkedAt: new Date(flip.listed_at).toISOString() },
      unlisted: { code: check.code, firstCheckedAt: new Date(flip.first_unlisted_at).toISOString(), secondCheckedAt: new Date(confirmedAt).toISOString() },
      nameservers: nameservers.map(h => String(h).toLowerCase().replace(/\.$/, '')).sort(),
      registry: { event: registry.event, date: registry.date, registrar: summary.registrar, sourceUrl: summary.sourceUrl, checkedAt: summary.checkedAt },
    },
  };
}

/**
 * Processes due flips for both Spaceship SellerHub and Atom using SQL-filtered
 * round-robin selection (zero queue starvation).
 */
async function processMarketFlips(db, deps, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const ledger = require('./sale-watch-ledger');
  const ledgerDb = o.ledgerDb || db;
  ensureAiMarketSchema(db);
  const now0 = clock();
  const counts = { flips: 0, checked: 0, cancelled: 0, left: 0, closed: 0, sold: 0, registryReads: 0, registryFailed: 0 };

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

  const update = db.prepare(`
    UPDATE ${FLIPS_TABLE}
    SET status = @status, confirmed_at = @confirmed_at, lander_checked_at = @lander_checked_at,
        registry_checked_at = @registry_checked_at, registry_json = @registry_json,
        note = @note, updated_at = @updated_at
    WHERE provider = @provider AND domain = @domain
  `);
  const relist = db.prepare(`
    UPDATE ${TABLE} SET state = ?, code = ?, checked_at = ?, listed_at = ?, listed_code = ?
    WHERE provider = ? AND domain = ?
  `);
  if (ledgerDb !== db) listingSweep.ensureListingSchema(ledgerDb);
  const saveSale = ledgerDb.prepare(`
    INSERT INTO ${SALES_TABLE}(domain, day, ledger_id, found_at, evidence_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET day = excluded.day, ledger_id = excluded.ledger_id, found_at = excluded.found_at, evidence_json = excluded.evidence_json
  `);
  const auctionChecker = listingSweep.createRecentAuctionChecker(o.domainsDb || o.domainsDbPath || null);
  // Pre-collect existing Spaceship 10-minute registry.date buckets from recent
  // flips so bulk seller delist+lock bursts (>= 5 names in 10 min) are caught
  // without hedging on isolated end-user Spaceship internal pushes.
  const spaceshipDateBuckets = new Map();
  const bucketOf = iso => {
    const ms = Date.parse(iso || '');
    return Number.isFinite(ms) ? Math.floor(ms / SPACESHIP_BULK_WINDOW_MS) : null;
  };
  const recentSpaceFlips = db.prepare(
    `SELECT domain, registry_json FROM ${FLIPS_TABLE} WHERE provider = 'spaceship' AND updated_at >= ?`
  ).all(now0 - 14 * DAY);
  for (const r of recentSpaceFlips) {
    const reg = parseJson(r.registry_json, null);
    const b = reg && reg.event === 'last changed' ? bucketOf(reg.date) : null;
    if (b != null) {
      if (!spaceshipDateBuckets.has(b)) spaceshipDateBuckets.set(b, new Set());
      spaceshipDateBuckets.get(b).add(r.domain);
    }
  }
  let ledgerReady = false;

  try {
  // Phase 1: check landers, NS, and registry records for due flips.
  const evaluated = await mapLimit(due, o.flipConcurrency, async flip => {
    const check = await deps.confirmDomain(flip.provider, flip.domain);
    let nameservers = null;
    let rdap = null;
    const unlistedLongEnough = check && check.state === 'unlisted' && clock() - flip.first_unlisted_at >= o.confirmGapMs;
    if (unlistedLongEnough) {
      try { nameservers = await deps.resolveNs(flip.domain); } catch { nameservers = null; }
      if (nameservers && onMarketNameservers(nameservers, flip.provider)) {
        try { rdap = await deps.inspectRdap(flip.domain); counts.registryReads += 1; }
        catch (err) { rdap = { error: String(err && err.message || err) }; }
      }
    }
    if (flip.provider === 'spaceship' && rdap && !rdap.error) {
      const reg = listingSweep.registryChange(rdap, flip.first_unlisted_at, { ...o, listedAtMs: flip.listed_at });
      const b = reg && reg.changed && reg.event === 'last changed' ? bucketOf(reg.date) : null;
      if (b != null) {
        if (!spaceshipDateBuckets.has(b)) spaceshipDateBuckets.set(b, new Set());
        spaceshipDateBuckets.get(b).add(flip.domain);
      }
    }
    return { flip, check, nameservers, rdap };
  });

  // Phase 2: decide with full batch cohort visibility & recent-auction guard.
  for (const { flip, check, nameservers, rdap } of evaluated) {
    const nowMs = clock();
    let cohortCount = 0;
    if (flip.provider === 'spaceship' && rdap && !rdap.error) {
      const reg = listingSweep.registryChange(rdap, flip.first_unlisted_at, { ...o, listedAtMs: flip.listed_at });
      const b = reg && reg.changed && reg.event === 'last changed' ? bucketOf(reg.date) : null;
      if (b != null && spaceshipDateBuckets.has(b)) cohortCount = spaceshipDateBuckets.get(b).size;
    }
    let decision = marketSaleDecision(
      { providerId: flip.provider, flip, check, nameservers, rdap, nowMs },
      { ...o, spaceshipDelistCohortCount: cohortCount }
    );
    if (decision.status === 'sold') {
      const recentAuction = auctionChecker.check(flip.domain, flip.first_unlisted_at);
      if (recentAuction) {
        decision = { status: 'closed', confirmed: true, registry: decision.registry, note: `recent expired auction (${recentAuction.stream})` };
      }
    }
    counts.checked += 1;
    if (decision.registryFailed) counts.registryFailed += 1;
    const fields = {
      provider: flip.provider,
      domain: flip.domain,
      status: decision.status,
      confirmed_at: flip.confirmed_at || (decision.confirmed ? nowMs : null),
      lander_checked_at: check && check.state !== 'unknown' ? nowMs : flip.lander_checked_at,
      registry_checked_at: rdap ? (decision.registryFailed ? nowMs - o.registryRecheckMs + o.registryRetryMs : nowMs) : flip.registry_checked_at,
      registry_json: decision.registry ? JSON.stringify(decision.registry) : flip.registry_json,
      note: decision.note || null,
      updated_at: nowMs,
    };
    const writeSale = () => {
      if (!ledgerReady) { ledger.ensureLedgerSchema(ledgerDb); ledgerReady = true; }
      const day = decision.evidence.saleDay;
      const ledgerId = ledger.writeLedgerRow(ledgerDb, {
        domain: flip.domain,
        day,
        verdict: 'sold',
        classification: CLASSIFICATION,
        src: ledger.SRC_ASSESSMENT,
        now: nowMs,
      });
      saveSale.run(flip.domain, day, ledgerId, nowMs, JSON.stringify(decision.evidence));
    };
    if (decision.status === 'sold' && ledgerDb !== db) {
      lockRetrySync(() => ledgerDb.transaction(writeSale).immediate());
    }
    lockRetrySync(() => db.transaction(() => {
      if (decision.status === 'sold') {
        if (ledgerDb === db) writeSale();
        counts.sold += 1;
      } else if (decision.status === 'cancelled') {
        relist.run(S_LISTED, check.code || null, nowMs, nowMs, check.code || null, flip.provider, flip.domain);
        counts.cancelled += 1;
      } else if (decision.status === 'left') counts.left += 1;
      else if (decision.status === 'closed') counts.closed += 1;
      update.run(fields);
    }).immediate());
  }
  } finally {
    auctionChecker.close();
  }

  return counts;
}

/**
 * Runs one bounded priority-tiered sweep pass across Spaceship SellerHub + Atom
 * (.ai + .com), then processes due flips.
 */
async function runAiMarketSweep(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const startedAt = clock();
  ensureAiMarketSchema(db);
  const metaSet = metaWriter(db);

  const resolve4 = options.resolve4 || (domain => dnsPromises.resolve4(domain));
  const resolveNs = options.resolveNs || (domain => dnsPromises.resolveNs(domain).catch(() => null));
  const inspectRdap = options.inspectRdap || (domain => require('./sale-watch-discovery').inspectRdap(domain, fetch));
  const httpGet = options.httpGet || httpGetSmall;
  const atomFrontIp = options.atomFrontIp || DEFAULT_ATOM_FRONT_IP;
  let atomNextSlot = 0;
  const paceAtom = async () => {
    if (!(o.atomPaceMs > 0)) return;
    const now = Date.now();
    const slot = Math.max(now, atomNextSlot);
    atomNextSlot = slot + o.atomPaceMs;
    if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
  };
  const atomHead = options.atomHead || (async domain => {
    await paceAtom();
    return httpHead(atomFrontIp, domain, o.httpTimeoutMs, false);
  });

  const checkSpaceshipFast = async domain => {
    try {
      const ips = await resolve4(domain);
      return classifySpaceshipIps(ips, null);
    } catch (err) {
      return classifySpaceshipIps(null, err && err.code ? err.code : 'ERR');
    }
  };
  const confirmSpaceship = async domain => {
    const fast = await checkSpaceshipFast(domain);
    if (fast.state !== 'unlisted' || !fast.ips || !fast.ips.length) return fast;
    const res = await httpGet(fast.ips[0], domain, o.httpTimeoutMs);
    if (res && !res.error) {
      const parsed = parseSpaceshipHtml(res.status, res.html);
      if (parsed.state === 'listed') return parsed;
    }
    return fast;
  };
  const checkAtomFast = async domain => {
    const res = await atomHead(domain);
    if (!res || res.error) return { state: 'unknown', code: res && res.error ? `ERR_${res.error}` : 'HTTP_ERR' };
    return parseAtomRedirect(res.status, res.location);
  };

  const checkDomain = (providerId, domain) => (
    providerId === 'spaceship' ? checkSpaceshipFast(domain) : checkAtomFast(domain)
  );
  const confirmDomain = (providerId, domain) => (
    providerId === 'spaceship' ? confirmSpaceship(domain) : checkAtomFast(domain)
  );

  const updateRow = db.prepare(`
    UPDATE ${TABLE}
    SET state = @state, code = @code, checked_at = @checked_at,
        listed_at = @listed_at, listed_code = @listed_code
    WHERE provider = @provider AND domain = @domain
  `);
  const stampUnknown = db.prepare(`
    UPDATE ${TABLE} SET checked_at = @checked_at WHERE provider = @provider AND domain = @domain AND checked_at = 0
  `);
  const openFlip = db.prepare(`
    INSERT INTO ${FLIPS_TABLE}(provider, domain, status, listed_code, listed_at, first_unlisted_at, updated_at)
    VALUES (@provider, @domain, 'pending-confirm', @listed_code, @listed_at, @now, @now)
    ON CONFLICT(provider, domain) DO UPDATE SET
      status = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN 'pending-confirm' ELSE ${FLIPS_TABLE}.status END,
      listed_code = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN excluded.listed_code ELSE ${FLIPS_TABLE}.listed_code END,
      listed_at = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN excluded.listed_at ELSE ${FLIPS_TABLE}.listed_at END,
      first_unlisted_at = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN excluded.first_unlisted_at ELSE ${FLIPS_TABLE}.first_unlisted_at END,
      confirmed_at = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN NULL ELSE ${FLIPS_TABLE}.confirmed_at END,
      registry_checked_at = CASE WHEN ${FLIPS_TABLE}.status IN ('cancelled', 'closed', 'left') THEN NULL ELSE ${FLIPS_TABLE}.registry_checked_at END,
      updated_at = excluded.updated_at
  `);
  const cancelFlip = db.prepare(`
    UPDATE ${FLIPS_TABLE} SET status = 'cancelled', note = 'listed again', updated_at = ?
    WHERE provider = ? AND domain = ? AND status IN ('pending-confirm', 'pending-registry')
  `);

  const summary = { providers: {}, flips: null, ms: 0 };
  const providerList = Array.isArray(options.providers) ? options.providers : ['spaceship', 'atom'];
  const perProviderBudgetMs = Math.max(15000, Math.floor(o.budgetMs / Math.max(1, providerList.length)));

  for (const providerId of providerList) {
    const pStart = clock();
    const total = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE provider = ?`).get(providerId).n;
    const stats = { total, examined: 0, checked: 0, listed: 0, unlisted: 0, unknown: 0, opened: 0, cancelled: 0, blocked: false, passCompleted: false, tier: null };
    if (!total) { summary.providers[providerId] = stats; continue; }

    const conc = providerId === 'spaceship' ? o.spaceshipConcurrency : o.atomConcurrency;
    const batchSize = providerId === 'atom' ? o.atomBatch : o.batch;
    const visitedInRun = new Set();

    while (clock() - pStart < perProviderBudgetMs) {
      const picked = selectNextMarketBatch(db, providerId, batchSize, clock(), o);
      const rows = picked.rows.filter(r => !visitedInRun.has(r.domain));
      if (!rows.length) {
        stats.passCompleted = true;
        stats.tier = 'idle';
        metaSet(`pass_completed_${providerId}`, new Date(clock()).toISOString());
        break;
      }
      stats.tier = picked.tier;
      for (const r of rows) visitedInRun.add(r.domain);

      const results = await mapLimit(rows, conc, row => checkDomain(providerId, row.domain));
      const unknownCount = results.filter(r => !r || r.state === 'unknown').length;
      if (rows.length >= o.blockedMinBatch && unknownCount / rows.length > o.blockedShare) {
        stats.blocked = true;
        break;
      }
      const nowMs = clock();
      lockRetrySync(() => db.transaction(() => {
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          const res = results[i] || { state: 'unknown', code: 'UNKNOWN' };
          stats.examined += 1;
          if (res.state === 'unknown') {
            stats.unknown += 1;
            // Stamp a brief retry timestamp on unseen unknowns so one dead domain
            // never pins the head of the checked_at=0 queue.
            stampUnknown.run({ provider: providerId, domain: row.domain, checked_at: nowMs - o.dailyRecheckMs + HOUR });
            continue;
          }
          stats.checked += 1;
          if (res.state === 'listed') {
            stats.listed += 1;
            updateRow.run({
              provider: providerId, domain: row.domain, state: S_LISTED, code: res.code || null,
              checked_at: nowMs, listed_at: nowMs, listed_code: res.code || null,
            });
            const c = cancelFlip.run(nowMs, providerId, row.domain);
            if (c.changes) stats.cancelled += 1;
          } else if (res.state === 'unlisted') {
            stats.unlisted += 1;
            const wasListed = row.state === S_LISTED && row.listed_at;
            updateRow.run({
              provider: providerId, domain: row.domain, state: S_UNLISTED, code: res.code || null,
              checked_at: nowMs, listed_at: row.listed_at, listed_code: row.listed_code,
            });
            if (wasListed) {
              openFlip.run({
                provider: providerId, domain: row.domain,
                listed_code: row.listed_code, listed_at: row.listed_at, now: nowMs,
              });
              stats.opened += 1;
            }
          }
        }
      }).immediate());
    }
    summary.providers[providerId] = stats;
  }

  summary.flips = await processMarketFlips(db, { confirmDomain, resolveNs, inspectRdap }, o);
  summary.ms = clock() - startedAt;
  metaSet('last_run', JSON.stringify({ ...summary, at: new Date(clock()).toISOString() }));
  return summary;
}

/** Read-only status summary for /api/sale-watch/freshness (never writes). */
function aiMarketSweepStatus(dbOrPath) {
  let db = null;
  let owned = false;
  try {
    if (typeof dbOrPath === 'string') {
      const Database = require('better-sqlite3');
      db = new Database(dbOrPath, { readonly: true, fileMustExist: true });
      owned = true;
    } else if (dbOrPath && typeof dbOrPath.prepare === 'function') {
      const hasTable = dbOrPath.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(TABLE);
      if (hasTable) db = dbOrPath;
      else if (dbOrPath.name && dbOrPath.name !== ':memory:') {
        const listingPath = path.join(path.dirname(dbOrPath.name), 'sale_watch_listing.db');
        if (fs.existsSync(listingPath)) {
          const Database = require('better-sqlite3');
          db = new Database(listingPath, { readonly: true, fileMustExist: true });
          owned = true;
        }
      }
    }
    if (!db) return null;
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(TABLE);
    if (!has) return null;
    const metaGet = metaReader(db);
    const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all().map(c => c.name);
    const hasTld = cols.includes('tld');
    const byProvider = {};
    const rows = hasTld
      ? db.prepare(`SELECT provider, tld, state, COUNT(*) AS cnt FROM ${TABLE} GROUP BY provider, tld, state`).all()
      : db.prepare(`SELECT provider, 'ai' AS tld, state, COUNT(*) AS cnt FROM ${TABLE} GROUP BY provider, state`).all();
    for (const row of rows) {
      if (!byProvider[row.provider]) byProvider[row.provider] = { total: 0, unseen: 0, listed: 0, unlisted: 0, byTld: {} };
      const p = byProvider[row.provider];
      if (!p.byTld[row.tld]) p.byTld[row.tld] = { total: 0, unseen: 0, listed: 0, unlisted: 0 };
      const t = p.byTld[row.tld];
      p.total += row.cnt;
      t.total += row.cnt;
      if (row.state === S_UNSEEN) { p.unseen += row.cnt; t.unseen += row.cnt; }
      else if (row.state === S_LISTED) { p.listed += row.cnt; t.listed += row.cnt; }
      else if (row.state === S_UNLISTED) { p.unlisted += row.cnt; t.unlisted += row.cnt; }
    }
    const flips = {};
    for (const row of db.prepare(`SELECT provider, status, COUNT(*) AS cnt FROM ${FLIPS_TABLE} GROUP BY provider, status`).all()) {
      if (!flips[row.provider]) flips[row.provider] = {};
      flips[row.provider][row.status] = row.cnt;
    }
    return {
      universeDay: metaGet('universe_day'),
      universeZones: parseJson(metaGet('universe_zones'), ['ai']),
      universeRefreshedAt: metaGet('universe_refreshed_at'),
      providers: byProvider,
      flips,
      lastRun: parseJson(metaGet('last_run'), null),
    };
  } catch {
    return null;
  } finally {
    if (owned && db) { try { db.close(); } catch { /* ignore */ } }
  }
}

module.exports = {
  TABLE,
  FLIPS_TABLE,
  META_TABLE,
  PROVIDERS,
  SPACESHIP_SELLERHUB_IPS,
  SPACESHIP_PARKING_IPS,
  DEFAULT_ATOM_FRONT_IP,
  DEFAULTS,
  S_UNSEEN,
  S_LISTED,
  S_UNLISTED,
  marketZones,
  ensureAiMarketSchema,
  onMarketNameservers,
  classifySpaceshipIps,
  parseSpaceshipHtml,
  parseAtomRedirect,
  refreshAiMarketUniverse,
  selectNextMarketBatch,
  marketSaleDecision,
  processMarketFlips,
  runAiMarketSweep,
  aiMarketSweepStatus,
};
