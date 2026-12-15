'use strict';

// Observed zones: a delegation snapshot for TLDs whose registry publishes no
// zone file (ccTLDs such as .si). For each name in the zone's durable roster we
// ask the TLD's OWN authoritative servers for the NS delegation (referral =
// delegated with that NS set; authoritative NXDOMAIN = not delegated; anything
// else = unknown) and write the answers as canonical zone lines
// (`name.\t<ttl>\tin\tns\t<host>.`, byte-ordered by owner name). The snapshot
// is then handed to the SAME captureZone/diffZoneDelegations path as a CZDS
// download, so movement, tapes and Sale Watch ingestion are shared.
//
// Unknown answers never fabricate movement: the previous day's NS lines for
// that name are carried forward, and a day whose unknown share exceeds the
// configured ratio is a failed capture that publishes nothing.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { PREFIX, getJson, putJson, restoreFile, captureZone } = require('./universe-snapshots');
const { delegations } = require('./zone-ns-movement');
const { TokenBucket } = require('./authoritative-dns');
const { scanStores, openReadonlyDatabase, DEFAULT_BATCH_ROWS } = require('./observed-store-scan-thread');

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST = /^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9])?$/;
const ROSTER_SCHEMA = 'domainscout.observed-roster/v1';
const RUN_SCHEMA = 'domainscout.observed-zone/v1';
const SNAPSHOT_TTL = 86400;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function expectedDay(now = new Date()) {
  return require('./universe-puller').expectedDay(now);
}

function num(env, name, fallback, min) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

function normalizeTld(value) {
  const tld = String(value || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return /^[a-z0-9-]+$/.test(tld) ? tld : null;
}

function observedZones(env = process.env) {
  const raw = env.DOMAINSCOUT_OBSERVED_ZONES === undefined ? 'si' : env.DOMAINSCOUT_OBSERVED_ZONES;
  return [...new Set(String(raw).split(',').map(normalizeTld).filter(Boolean))];
}

// Zones whose roster is too large for the zone-wide default rate get a rate
// per authoritative server instead; the zone-wide rate is then that rate times
// the number of servers discovered at run time. Measured from production on
// 2026-12-01 against the six .ai servers with smooth (burst 1) pacing: 28
// queries/s per server lost 0.27% of answers to response rate limiting, 40
// lost 1.8%, 90 lost 2.5%. Override or add a zone with
// DOMAINSCOUT_OBSERVED_PER_SERVER_QPS_<TLD>.
// .io (four registry servers) starts at the .ai rate; the capture's own unknown-share gate fails the day visibly if that is too fast.
// .co (four registry servers, a to d.registrydns.co) starts at the same rate.
const PER_SERVER_QPS = Object.freeze({ ai: 30, io: 30, co: 30 });

function perServerQpsByZone(env = process.env) {
  const out = { ...PER_SERVER_QPS };
  for (const tld of observedZones(env)) {
    const value = num(env, `DOMAINSCOUT_OBSERVED_PER_SERVER_QPS_${tld.toUpperCase().replace(/-/g, '_')}`, null, 0.1);
    if (value !== null) out[tld] = value;
  }
  return out;
}

// The rate and worker count one zone's observation runs at. Workers are sized
// so the rate limiter, not the worker pool, is the bound even while lost
// answers wait out their timeout.
function zoneObservationConfig(config, tld, servers) {
  const perServer = config.perServerQpsByZone?.[tld];
  if (!perServer || !(servers > 0)) return { ...config, perServerQps: null, servers: servers || null };
  const qps = perServer * servers;
  return { ...config, qps, perServerQps: perServer, servers, concurrency: Math.max(config.concurrency, Math.ceil(qps / 2)) };
}

function observedConfig(env = process.env) {
  return {
    zones: observedZones(env),
    qps: num(env, 'DOMAINSCOUT_OBSERVED_QPS', 40, 0.1),
    perServerQpsByZone: perServerQpsByZone(env),
    concurrency: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_CONCURRENCY', 16, 1)),
    retries: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_RETRIES', 2, 0)),
    backoffMs: num(env, 'DOMAINSCOUT_OBSERVED_BACKOFF_MS', 500, 0),
    timeoutMs: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_TIMEOUT_MS', 2000, 200)),
    maxUnknownRatio: num(env, 'DOMAINSCOUT_OBSERVED_MAX_UNKNOWN_RATIO', 0.05, 0),
    retireAfterDays: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_RETIRE_NXDOMAIN_DAYS', 30, 1)),
    maxRoster: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_MAX_ROSTER', 2000000, 1)),
    ccEnabled: String(env.DOMAINSCOUT_OBSERVED_CC_ENABLED === undefined ? '1' : env.DOMAINSCOUT_OBSERVED_CC_ENABLED).trim() !== '0',
    ccDataBase: String(env.DOMAINSCOUT_OBSERVED_CC_DATA_URL || 'https://data.commoncrawl.org').replace(/\/+$/, ''),
    ccGraphs: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_CC_GRAPHS', 3, 1)),
    ccLookbackMonths: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_CC_LOOKBACK_MONTHS', 12, 1)),
    ccRetries: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_CC_RETRIES', 8, 0)),
    ccBackoffMs: num(env, 'DOMAINSCOUT_OBSERVED_CC_BACKOFF_MS', 5000, 0),
    ccBackoffMaxMs: num(env, 'DOMAINSCOUT_OBSERVED_CC_BACKOFF_MAX_MS', 120000, 0),
    ccTimeoutMs: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_CC_TIMEOUT_MS', 300000, 1000)),
    retryPass: String(env.DOMAINSCOUT_OBSERVED_RETRY_PASS === undefined ? '1' : env.DOMAINSCOUT_OBSERVED_RETRY_PASS).trim() !== '0',
    retryPassDelayMs: num(env, 'DOMAINSCOUT_OBSERVED_RETRY_PASS_DELAY_MS', 30000, 0),
    maxDelegatedLossRatio: num(env, 'DOMAINSCOUT_OBSERVED_MAX_DELEGATED_LOSS_RATIO', 0.2, 0),
    minGateSample: Math.floor(num(env, 'DOMAINSCOUT_OBSERVED_MIN_GATE_SAMPLE', 50, 1)),
    runTimeoutMs: num(env, 'DOMAINSCOUT_OBSERVED_RUN_TIMEOUT_MS', 4 * 3600000, 60000),
  };
}

// `label.tld` only (the delegation level the TLD servers answer for).
function normalizeRosterName(value, tld) {
  const name = String(value || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '');
  if (!name.endsWith('.' + tld)) return null;
  const label = name.slice(0, -tld.length - 1);
  return LABEL.test(label) ? name : null;
}

function dayShift(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isMissing(error) {
  return error && (error.name === 'NoSuchKey' || error.name === 'NotFound' || error.code === 'ENOENT'
    || error.$metadata?.httpStatusCode === 404);
}

// ── Roster (durable, object store) ──────────────────────────────────────────
function emptyRoster(tld) {
  return { schema: ROSTER_SCHEMA, tld, updatedAt: null, lastObservedDay: null, names: new Map(), retired: new Map(), feeders: {}, cursors: {} };
}

const rosterKey = (prefix, tld) => `${prefix}/observed/${tld}/roster.json.gz`;

async function loadRoster(store, prefix, tld) {
  let buffer;
  try { buffer = await store.get(rosterKey(prefix, tld)); }
  catch (error) { if (isMissing(error)) return emptyRoster(tld); throw error; }
  const raw = JSON.parse(zlib.gunzipSync(buffer).toString('utf8'));
  if (raw.schema !== ROSTER_SCHEMA || raw.tld !== tld || !Array.isArray(raw.names)) throw new Error(`Invalid observed roster for .${tld}`);
  const roster = emptyRoster(tld);
  roster.updatedAt = raw.updatedAt || null;
  roster.lastObservedDay = raw.lastObservedDay || null;
  roster.feeders = raw.feeders || {};
  roster.cursors = raw.cursors || {};
  // firstObserved (6th tuple field): the day the name first got a definitive
  // authoritative answer; until then its observations are a baseline, never
  // movement. Legacy rosters: names present by the last observed day.
  for (const [name, firstSeen, lastDelegated, nxStreak, sources, firstObserved] of raw.names) {
    const legacy = raw.lastObservedDay && firstSeen && firstSeen <= raw.lastObservedDay ? firstSeen : null;
    roster.names.set(name, {
      firstSeen, lastDelegated: lastDelegated || null, nxStreak: Number(nxStreak) || 0, sources: sources || [],
      firstObserved: firstObserved === undefined ? legacy : (firstObserved || null),
    });
  }
  for (const [name, day] of raw.retired || []) roster.retired.set(name, day);
  return roster;
}

async function saveRoster(store, prefix, roster, now = () => new Date()) {
  roster.updatedAt = new Date(now()).toISOString();
  const names = [...roster.names.keys()].sort().map(name => {
    const e = roster.names.get(name);
    return [name, e.firstSeen, e.lastDelegated, e.nxStreak, e.sources, e.firstObserved || null];
  });
  const body = {
    schema: ROSTER_SCHEMA, tld: roster.tld, updatedAt: roster.updatedAt, lastObservedDay: roster.lastObservedDay,
    feeders: roster.feeders, cursors: roster.cursors, names, retired: [...roster.retired.entries()].sort(),
  };
  await store.put(rosterKey(prefix, roster.tld), zlib.gzipSync(JSON.stringify(body)), 'application/gzip');
}

// Merges one feeder's names. Names already present only gain the source tag;
// retired names come back only on fresh evidence: a feeder that is fresh as a
// whole, or a per-name evidence time (freshAt: name -> epoch ms) later than
// the day the name retired.
function mergeIntoRoster(roster, values, { source, day, maxRoster = Infinity, fresh = false, freshAt = null } = {}) {
  let offered = 0, valid = 0, added = 0, skippedRetired = 0, capped = 0;
  for (const value of values || []) {
    offered += 1;
    const name = normalizeRosterName(value, roster.tld);
    if (!name) continue;
    valid += 1;
    const existing = roster.names.get(name);
    if (existing) {
      if (source && !existing.sources.includes(source) && existing.sources.length < 8) existing.sources.push(source);
      continue;
    }
    if (roster.retired.has(name) && !fresh) {
      const seenAt = freshAt ? Number(freshAt.get(name)) : NaN;
      if (!(seenAt > Date.parse(`${roster.retired.get(name)}T23:59:59.999Z`))) { skippedRetired += 1; continue; }
    }
    if (roster.names.size >= maxRoster) { capped += 1; continue; }
    roster.retired.delete(name);
    roster.names.set(name, { firstSeen: day, lastDelegated: null, nxStreak: 0, sources: source ? [source] : [], firstObserved: null });
    added += 1;
  }
  return { offered, valid, added, skippedRetired, capped };
}

// Feeders are { name, fresh?, collect(ctx) -> { names, freshAt?, cursor?, error?, detail?, status?, absent? } }.
// A long-running feeder may call ctx.checkpoint({ names, cursor }) to merge
// what it has so far and persist the roster, so a restart resumes from the
// stored cursor. A feeder failure is recorded on the roster and never blocks
// the capture.
async function runFeeders(roster, feeders, ctx) {
  const report = {};
  for (const feeder of feeders) {
    const startedAt = Date.now();
    const totals = { offered: 0, valid: 0, added: 0, skippedRetired: 0, capped: 0 };
    const merge = (values, freshAt = null) => {
      const merged = mergeIntoRoster(roster, values || [], { source: feeder.name, day: ctx.day, maxRoster: ctx.maxRoster, fresh: !!feeder.fresh, freshAt });
      for (const key of Object.keys(totals)) totals[key] += merged[key];
    };
    const checkpoint = async ({ names, cursor } = {}) => {
      merge(names);
      if (cursor !== undefined) roster.cursors[feeder.name] = cursor;
      if (ctx.save) await ctx.save();
    };
    try {
      const result = await feeder.collect({ ...ctx, tld: roster.tld, cursor: roster.cursors[feeder.name] || null, roster, checkpoint });
      merge(result?.names, result?.freshAt || null);
      if (result && result.cursor !== undefined) roster.cursors[feeder.name] = result.cursor;
      const error = result?.error || null;
      report[feeder.name] = {
        ...totals, status: result?.status || (error ? 'error' : 'ok'),
        at: new Date(ctx.now()).toISOString(), ms: Date.now() - startedAt, error, detail: result?.detail || null,
        ...(result?.absent ? { absent: result.absent } : {}),
      };
      if (error) ctx.log?.error?.(`[ObservedZones] feeder ${feeder.name} for .${roster.tld}: ${error}`);
    } catch (error) {
      report[feeder.name] = { ...totals, status: 'error', at: new Date(ctx.now()).toISOString(), ms: Date.now() - startedAt, error: error.message, detail: null };
      ctx.log?.error?.(`[ObservedZones] feeder ${feeder.name} for .${roster.tld} failed: ${error.message}`);
    }
  }
  roster.feeders = report;
  return report;
}

// Feeder (a): names of the zone already present in DomainScout's stores on
// the data volume. A database or table that does not exist on this deployment
// is reported as `absent` (expected, not an error); only a real read failure
// becomes the feeder error.
const STORE_QUERIES = [
  ['domains.db', 'domains', "SELECT domain AS name FROM domains WHERE domain LIKE @like"],
  ['domains.db', 'sibling_tld_status', "SELECT base_name || '.' || @tld AS name FROM sibling_tld_status WHERE tld IN (@tld, @dotTld) AND status = 'taken'"],
  ['domains.db', 'cctld_taken_idx', "SELECT base_name || '.' || @tld AS name FROM cctld_taken_idx WHERE tld IN (@tld, @dotTld)"],
  ['sale_watch.db', 'sale_watch_candidates', "SELECT domain AS name FROM sale_watch_candidates WHERE domain LIKE @like"],
  ['sale_watch.db', 'sale_watch_observations', "SELECT DISTINCT domain AS name FROM sale_watch_observations WHERE domain LIKE @like"],
  ['sale_watch.db', 'site_evidence', "SELECT domain AS name FROM site_evidence WHERE domain LIKE @like"],
  // DomainScout's own certificate-transparency tail (server/ct-launches.js):
  // every registrable name of a zone-less zone it has seen a certificate for.
  // `at` (first sighting, epoch ms) is fresh evidence for a name that retired
  // before it: a certificate for a name that had left the zone.
  [path.join('universe', 'ct', 'launches.db'), 'ct_first_seen', "SELECT domain AS name, at FROM first_seen WHERE domain LIKE @like"],
  ['zone_index.db', 'research_prefix_hits', "SELECT DISTINCT base_name || '.' || @tld AS name FROM research_prefix_hits WHERE tld IN (@tld, @dotTld)"],
];

// The scans are synchronous sqlite reads, and a single statement can run for
// minutes on the production volume before it returns its first row (few
// matches in a large cold table, or a DISTINCT that sorts first). Nothing can
// yield inside such a statement. The capture process keeps its lease alive
// with a heartbeat timer on the main thread, and a lease without a heartbeat
// for five minutes is reaped (SIGTERM). Measured 2026-12-02: the worker was
// killed after 5.5 minutes in the roster phase with no name queried. So by
// default the scans run on a worker thread
// (server/observed-store-scan-thread.js) and the main thread only receives
// row batches. A thread that fails or exits before it finishes is a feeder
// error; the names it already sent are kept.
//
// With `thread: false`, or when a caller injects `openDatabase` or `exists`
// (functions cannot cross to a thread), the same scan runs on the calling
// thread and hands it back between rows at least every yieldMs (through a
// timer, so due timers run before the scan continues). That path cannot yield
// inside a statement.
function createStoreFeeder({ dataDir, queries = STORE_QUERIES, openDatabase, exists, thread = !openDatabase && !exists, batchRows = DEFAULT_BATCH_ROWS, createWorker = defaultStoreScanWorker, yieldMs = 250, clock = Date.now } = {}) {
  return {
    name: 'stores',
    async collect({ tld }) {
      const names = new Set();
      const freshAt = new Map();
      const onRows = (label, rows) => {
        for (const [name, at] of rows) {
          names.add(name);
          if (at !== undefined && at !== null) freshAt.set(name, Number(at));
        }
      };
      let scan;
      try {
        if (thread) scan = await scanStoresOnThread({ dataDir, queries, tld, batchRows, createWorker, onRows });
        else {
          let yieldedAt = clock();
          const afterRow = () => {
            if (clock() - yieldedAt < yieldMs) return null;
            return new Promise(resolve => setTimeout(resolve, 0)).then(() => { yieldedAt = clock(); });
          };
          scan = await scanStores({ dataDir, queries, tld, openDatabase: openDatabase || openReadonlyDatabase, exists: exists || fs.existsSync, onRows, batchRows, afterRow });
        }
      } catch (error) {
        return { names, freshAt, detail: {}, absent: [], status: 'error', error: `${thread ? 'store scan thread' : 'store scan'}: ${error.message}` };
      }
      const { detail, absent, errors } = scan;
      return { names, freshAt, detail, absent, status: errors.length ? 'error' : 'ok', error: errors.length ? errors.join('; ') : null };
    },
  };
}

function defaultStoreScanWorker(file, options) {
  const { Worker } = require('node:worker_threads');
  return new Worker(file, options);
}

// Runs the scan on a worker thread and settles exactly once: resolved by the
// thread's `done` message, rejected by its `error` event, by an exit before
// `done`, or by a failure to start it.
function scanStoresOnThread({ dataDir, queries, tld, batchRows, createWorker, onRows }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let worker = null;
    const settle = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const fail = error => { settle(reject, error instanceof Error ? error : new Error(String(error))); };
    try {
      worker = createWorker(path.join(__dirname, 'observed-store-scan-thread.js'), { workerData: { dataDir, queries, tld, batchRows } });
      worker.on('message', message => {
        if (settled) return;
        if (message?.type === 'rows') {
          try { onRows(message.label, message.rows || []); }
          catch (error) { fail(error); try { worker.terminate?.(); } catch (_) {} }
        } else if (message?.type === 'done') {
          settle(resolve, { detail: message.detail || {}, absent: message.absent || [], errors: message.errors || [] });
        }
      });
      worker.on('error', fail);
      worker.on('exit', code => fail(new Error(`exited with code ${code} before finishing`)));
    } catch (error) { fail(error); }
  });
}

// URL (or bare host) -> the registrable name directly under `tld`, or null.
// Used by the CT log tail (server/ct-log.js) for every certificate name.
// Lowercases, strips scheme, userinfo, port, path and trailing dots, keeps
// only the label directly under the TLD (www. and deeper subdomains go), and
// passes IDN punycode (xn--) through; Unicode hosts are converted to punycode.
function registrableName(value, tld) {
  let host = String(value || '').trim();
  if (!host) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#\\]/, 1)[0];
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  if (host.startsWith('[')) return null;
  host = host.replace(/:\d*$/, '').toLowerCase().replace(/\.+$/, '');
  if (/[^\x00-\x7f]/.test(host)) {
    host = require('node:url').domainToASCII(host);
    if (!host) return null;
  }
  if (!host.endsWith('.' + tld)) return null;
  const labels = host.slice(0, -tld.length - 1).split('.');
  const label = labels[labels.length - 1];
  return LABEL.test(label) ? `${label}.${tld}` : null;
}

// Feeder (b): Common Crawl's web graph. Each monthly graph release publishes
// one domain-level vertex list (`id \t reversed.domain \t hosts`, sorted by
// the reversed name) covering every registrable domain seen in three crawls,
// crawled or only linked to. A zone's rows are one contiguous run near
// `<tld>.`, so the reader streams the gzip from the public data host and stops
// at the first row past the zone: a few megabytes per graph.
//
// The CDX index host (index.commoncrawl.org) is not used: it drops connections
// from cloud address ranges, production's included, and paging it yields only
// crawled URLs. Releases are named after their three months, so candidates are
// derived from the calendar (newest first) and an unpublished one answers 404.
// Finished graphs are remembered in the cursor and never read again; a graph
// that fails is retried on the next run. Graphs three months apart share no
// crawl, so after a graph is taken the next two months are skipped.
const CC_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function commonCrawlGraphCandidates(now, lookbackMonths) {
  const date = new Date(now);
  const newest = date.getUTCFullYear() * 12 + date.getUTCMonth();
  const out = [];
  for (let back = 0; back < lookbackMonths; back += 1) {
    const month = newest - back;
    const months = [month - 2, month - 1, month];
    const firstYear = Math.floor(months[0] / 12), lastYear = Math.floor(month / 12);
    const year = firstYear === lastYear ? String(firstYear) : `${firstYear}-${String(lastYear).slice(-2)}`;
    out.push({ id: `cc-main-${year}-${months.map(m => CC_MONTHS[m % 12]).join('-')}`, month });
  }
  return out;
}

function retryAfterMs(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
  const at = Date.parse(String(value));
  const wait = Number.isFinite(at) ? at - Date.now() : 0;
  return wait > 0 ? wait : null;
}

function createCommonCrawlFeeder({ config, fetchImpl = globalThis.fetch, sleep = defaultSleep } = {}) {
  const base = String(config.ccDataBase || 'https://data.commoncrawl.org').replace(/\/+$/, '');
  const RETRYABLE = new Set([429, 500, 502, 503, 504]);
  const backoffCapMs = config.ccBackoffMaxMs ?? 120000;
  const graphUrl = id => `${base}/projects/hyperlinkgraph/${id}/domain/${id}-domain-vertices.txt.gz`;

  // Streams one vertex list and returns the zone's names; null = not published.
  async function readOnce(url, tld) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${config.ccTimeoutMs || 300000} ms`)), config.ccTimeoutMs || 300000);
    timer.unref?.();
    let body = null, gunzip = null, lines = null;
    try {
      let res;
      try { res = await fetchImpl(url, { headers: { 'User-Agent': 'DomainScout/1.0 (observed-zone roster; web graph reader)' }, signal: controller.signal }); }
      catch (error) { throw Object.assign(new Error(`network: ${error.cause?.code || error.cause?.message || error.message}`), { retryable: true }); }
      if (res.status === 404) { await res.text().catch(() => {}); return null; }
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        throw Object.assign(new Error(`HTTP ${res.status}${snippet ? ` "${snippet}"` : ''}`), { status: res.status, retryAfter: res.headers?.get?.('retry-after'), retryable: RETRYABLE.has(res.status) });
      }
      const prefix = `${tld}.`;
      const names = [];
      let rows = 0, complete = false, failure = null;
      body = Readable.fromWeb(res.body);
      gunzip = zlib.createGunzip();
      lines = readline.createInterface({ input: gunzip, crlfDelay: Infinity });
      const fail = error => { failure = failure || error; lines.close(); };
      body.on('error', fail);
      gunzip.on('error', fail);
      body.pipe(gunzip);
      try {
        for await (const line of lines) {
          const tab = line.indexOf('\t');
          if (tab < 0) continue;
          const end = line.indexOf('\t', tab + 1);
          const key = end < 0 ? line.slice(tab + 1) : line.slice(tab + 1, end);
          if (key.startsWith(prefix)) {
            rows += 1;
            const label = key.slice(prefix.length);
            if (LABEL.test(label)) names.push(`${label}.${tld}`);
          } else if (key > prefix) { complete = true; break; }
        }
      } catch (error) { failure = failure || error; }
      // End of file without a later row is complete too (a zone sorting last).
      if (failure && !complete) throw Object.assign(new Error(`stream: ${failure.message}`), { retryable: true });
      return { names, rows };
    } finally {
      clearTimeout(timer);
      try { lines?.close(); } catch (_) {}
      body?.destroy();
      gunzip?.destroy();
      controller.abort();
    }
  }

  return {
    name: 'commoncrawl',
    async collect({ tld, cursor, now = () => new Date(), log = console }) {
      const state = { graphs: { ...(cursor?.graphs || {}) } };
      const detail = { graphs: [], requests: 0, retries: 0 };
      const names = new Set();
      const failures = [];
      async function readGraph(id) {
        let lastError = null;
        for (let attempt = 0; attempt <= config.ccRetries; attempt += 1) {
          if (attempt) {
            detail.retries += 1;
            const hinted = retryAfterMs(lastError?.retryAfter);
            await sleep(Math.min(hinted !== null ? hinted : Math.min(config.ccBackoffMs * 2 ** (attempt - 1), backoffCapMs), 300000));
          }
          detail.requests += 1;
          try { return await readOnce(graphUrl(id), tld); }
          catch (error) {
            lastError = error;
            log.error?.(`[ObservedZones] commoncrawl ${id} attempt ${attempt + 1}: ${error.message}`);
            if (!error.retryable) break;
          }
        }
        throw lastError;
      }
      let taken = 0, skipAbove = Infinity;
      for (const candidate of commonCrawlGraphCandidates(now(), config.ccLookbackMonths)) {
        if (taken >= config.ccGraphs) break;
        if (candidate.month > skipAbove) continue;
        const { id } = candidate;
        const known = state.graphs[id];
        if (known?.done) {
          taken += 1; skipAbove = candidate.month - 3;
          detail.graphs.push({ id, done: true, names: known.names, readThisRun: false });
          continue;
        }
        let result;
        try { result = await readGraph(id); }
        catch (error) {
          // Its slot stays taken, so an older overlapping graph is not read in its place.
          taken += 1; skipAbove = candidate.month - 3;
          failures.push(`commoncrawl ${id}: ${error.message}`);
          detail.graphs.push({ id, done: false, error: error.message });
          continue;
        }
        if (result === null) { detail.graphs.push({ id, published: false }); continue; }
        for (const name of result.names) names.add(name);
        state.graphs[id] = { done: true, names: result.names.length, rows: result.rows, finishedAt: new Date(now()).toISOString() };
        taken += 1; skipAbove = candidate.month - 3;
        detail.graphs.push({ id, done: true, names: result.names.length, rows: result.rows, readThisRun: true });
      }
      const keep = new Set(Object.keys(state.graphs).sort((a, b) => String(state.graphs[b].finishedAt || '').localeCompare(String(state.graphs[a].finishedAt || ''))).slice(0, 24));
      for (const id of Object.keys(state.graphs)) if (!keep.has(id)) delete state.graphs[id];
      detail.distinctNames = names.size;
      if (!taken && !failures.length) failures.push(`commoncrawl: no web graph published in the last ${config.ccLookbackMonths} months`);
      const error = failures.length ? `${failures[0]}${failures.length > 1 ? ` (+${failures.length - 1} more failures)` : ''}` : null;
      return { names, cursor: state, error, detail };
    },
  };
}

// ── Authoritative observation ───────────────────────────────────────────────
function createRateLimiter(qps, { now = Date.now, sleep = defaultSleep } = {}) {
  const bucket = new TokenBucket(qps, Math.max(1, Math.ceil(qps)), now);
  return async () => {
    for (;;) {
      const wait = bucket.tryTake();
      if (wait === 0) return;
      await sleep(Math.min(wait, 1000));
    }
  };
}

// Default probe: authoritative-direct NS queries via server/authoritative-dns.js
// (raw UDP, dns-wire classification). TLD servers are discovered from DNS at
// run time and load is spread round-robin across them; the observed run adds
// its own global rate limit and retries, so the resolver itself never retries
// or degrades the TLD.
function createAuthoritativeProbe(config, tld) {
  const perServer = config.perServerQpsByZone?.[tld] || null;
  const { createAuthoritativeResolver } = require('./authoritative-dns');
  const resolver = createAuthoritativeResolver({
    enabled: true, retries: 0, timeoutMs: config.timeoutMs,
    // Burst 1 paces each server evenly: a burst is what trips a registry's
    // response rate limiting (dropped and truncated answers).
    perServerQps: perServer || config.qps, perServerBurst: perServer ? 1 : Math.max(1, Math.ceil(config.qps)),
    healthMaxUnknownRatio: 1.01, maxInFlight: Math.max(64, Math.ceil((perServer || config.qps) * 16) * 4, config.concurrency * 4),
  });
  return {
    probe: name => resolver.probe(name),
    async servers(tld) { return (await resolver.serversFor(tld)).servers.length; },
    close: () => resolver.close(),
  };
}

function cleanHosts(values) {
  return [...new Set((values || []).map(v => String(v || '').trim().toLowerCase().replace(/\.+$/, '')).filter(h => HOST.test(h)))].sort();
}

async function observeNames({ names, probe, config, limiter, sleep = defaultSleep, onProgress = () => {}, onResult = null }) {
  const results = new Array(names.length);
  const counts = { queried: names.length, delegated: 0, nxdomain: 0, unknown: 0, retried: 0, reasons: {} };
  let next = 0, done = 0;
  async function worker() {
    while (next < names.length) {
      const index = next++;
      let result;
      for (let attempt = 0; attempt <= config.retries; attempt += 1) {
        if (attempt) { counts.retried += 1; await sleep(config.backoffMs * 2 ** (attempt - 1)); }
        if (limiter) await limiter();
        try { result = await probe(names[index]); }
        catch (error) { result = { status: 'unknown', reason: `probe-error:${error.message}` }; }
        if (!result || !['taken', 'not_taken', 'unknown'].includes(result.status)) result = { status: 'unknown', reason: result?.reason || 'invalid-probe-result' };
        if (result.status === 'taken') {
          const hosts = cleanHosts(result.nameservers);
          result = hosts.length ? { status: 'taken', nameservers: hosts } : { status: 'unknown', reason: 'referral-without-ns' };
        }
        if (result.status !== 'unknown') break;
      }
      results[index] = result;
      if (onResult) onResult(index, result);
      if (result.status === 'taken') counts.delegated += 1;
      else if (result.status === 'not_taken') counts.nxdomain += 1;
      else {
        counts.unknown += 1;
        const reason = String(result.reason || 'unknown').split(':')[0];
        counts.reasons[reason] = (counts.reasons[reason] || 0) + 1;
      }
      done += 1;
      if (done % 1000 === 0) onProgress({ phase: 'observing', done, total: names.length });
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency, Math.max(1, names.length)) }, worker));
  return { results, counts };
}

// Canonical zone text in owner byte order. Unknown answers carry the previous
// day's NS set forward so the diff records no change for them.
function synthesizeSnapshot({ names, results, previous = new Map() }) {
  const order = names.map((name, index) => [name, index]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let text = '', carriedForward = 0, lines = 0;
  for (const [name, index] of order) {
    const result = results[index];
    let hosts = [];
    if (result.status === 'taken') hosts = result.nameservers;
    else if (result.status === 'unknown' && previous.has(name)) { hosts = previous.get(name); carriedForward += 1; }
    for (const host of hosts) { text += `${name}.\t${SNAPSHOT_TTL}\tin\tns\t${host}.\n`; lines += 1; }
  }
  return { text, carriedForward, lines };
}

async function readPreviousDelegations(file, tld) {
  const map = new Map();
  for await (const entry of delegations(file, { zone: tld })) map.set(entry.name, entry.ns);
  return map;
}

function applyObservationToRoster(roster, names, results, { day, retireAfterDays }) {
  let retired = 0;
  if (roster.lastObservedDay === day) return { retired, alreadyApplied: true };
  names.forEach((name, index) => {
    const entry = roster.names.get(name);
    const result = results[index];
    if (!entry || !result) return;
    if (result.status !== 'unknown' && !entry.firstObserved) entry.firstObserved = day;
    if (result.status === 'taken') { entry.lastDelegated = day; entry.nxStreak = 0; }
    else if (result.status === 'not_taken') {
      entry.nxStreak += 1;
      if (entry.nxStreak >= retireAfterDays) { roster.names.delete(name); roster.retired.set(name, day); retired += 1; }
    }
  });
  roster.lastObservedDay = day;
  return { retired, alreadyApplied: false };
}

function tallyResults(results, retried = 0) {
  const counts = { queried: results.length, delegated: 0, nxdomain: 0, unknown: 0, retried, reasons: {} };
  for (const result of results) {
    if (result.status === 'taken') counts.delegated += 1;
    else if (result.status === 'not_taken') counts.nxdomain += 1;
    else {
      counts.unknown += 1;
      const reason = String(result.reason || 'unknown').split(':')[0];
      counts.reasons[reason] = (counts.reasons[reason] || 0) + 1;
    }
  }
  return counts;
}

// A roster name with no definitive answer before today is NEW: whatever it
// answers today is its baseline, never movement. The diff's previous side is
// therefore the stored previous snapshot plus today's NS set for every new
// delegated name, so the shared captureZone diff sees them as unchanged (no
// adds.tsv line, no movement row). Established names diff normally.
function isNewName(roster, name, day, previous = new Map()) {
  if (previous.has(name)) return false;
  const entry = roster.names.get(name);
  return !entry || !entry.firstObserved || entry.firstObserved === day;
}

function baselinePrevious({ names, results, previous = new Map(), isNew }) {
  const map = new Map(previous);
  let baselined = 0;
  names.forEach((name, index) => {
    const result = results[index];
    if (result?.status === 'taken' && !previous.has(name) && isNew(name)) { map.set(name, result.nameservers); baselined += 1; }
  });
  return { map, baselined };
}

function delegationText(map) {
  const names = [...map.keys()];
  return synthesizeSnapshot({ names, results: names.map(name => ({ status: 'taken', nameservers: map.get(name) })) }).text;
}

// Publication gates, meaningful at any roster size: the overall unknown share;
// the unknown share among ESTABLISHED names alone (new names from a big feeder
// batch cannot dilute it); and the share of previously delegated names that
// now answer NXDOMAIN (a TLD-side mass-NXDOMAIN fault). The subset gates need
// minGateSample names to be statistically meaningful.
function gateObservation({ names, results, previous = new Map(), isNew = () => false, config = {} }) {
  const maxUnknown = config.maxUnknownRatio ?? 0.05;
  const maxLoss = config.maxDelegatedLossRatio ?? 0.2;
  const minSample = config.minGateSample ?? 50;
  let unknown = 0, established = 0, establishedUnknown = 0, prevDelegated = 0, lost = 0, fresh = 0;
  names.forEach((name, index) => {
    const status = results[index]?.status || 'unknown';
    if (status === 'unknown') unknown += 1;
    if (isNew(name)) fresh += 1;
    else { established += 1; if (status === 'unknown') establishedUnknown += 1; }
    if (previous.has(name)) { prevDelegated += 1; if (status === 'not_taken') lost += 1; }
  });
  const pct = v => (v * 100).toFixed(2);
  const unknownRatio = names.length ? unknown / names.length : 0;
  const establishedUnknownRatio = established ? establishedUnknown / established : 0;
  const delegatedLossRatio = prevDelegated ? lost / prevDelegated : 0;
  const reasons = [];
  if (unknownRatio > maxUnknown) reasons.push(`Unknown share ${pct(unknownRatio)}% exceeds ${pct(maxUnknown)}% (${unknown}/${names.length})`);
  if (established >= minSample && establishedUnknownRatio > maxUnknown) reasons.push(`Unknown share among established names ${pct(establishedUnknownRatio)}% exceeds ${pct(maxUnknown)}% (${establishedUnknown}/${established})`);
  if (prevDelegated >= minSample && delegatedLossRatio > maxLoss) reasons.push(`Delegated-loss share ${pct(delegatedLossRatio)}% exceeds ${pct(maxLoss)}% (${lost}/${prevDelegated} previously delegated names now NXDOMAIN)`);
  return {
    ok: reasons.length === 0, error: reasons.length ? `${reasons.join('; ')}; capture not published` : null,
    unknownRatio, establishedUnknownRatio, delegatedLossRatio, established, newNames: fresh, previouslyDelegated: prevDelegated, lost,
  };
}

// Expected observation time for a roster at the configured qps (the rate
// limiter, not concurrency, is the bound once concurrency * 1/latency > qps).
function capacityEstimate(rosterSize, config) {
  const observeMs = Math.ceil((rosterSize / Math.max(0.1, config.qps)) * 1000);
  const retryShare = config.maxUnknownRatio ?? 0.05;
  const worstMs = Math.ceil(observeMs * (1 + retryShare * (1 + (config.retries || 0)))) + (config.retryPass ? (config.retryPassDelayMs || 0) : 0);
  const budgetMs = config.runTimeoutMs || 4 * 3600000;
  return { rosterSize, qps: config.qps, perServerQps: config.perServerQps ?? null, servers: config.servers ?? null, concurrency: config.concurrency, observeMinutes: Math.round(observeMs / 600) / 100, worstCaseMinutes: Math.round(worstMs / 600) / 100, budgetMinutes: Math.round(budgetMs / 600) / 100, fitsBudget: worstMs < budgetMs };
}

// ── Health ──────────────────────────────────────────────────────────────────
const healthDir = dataDir => path.join(dataDir, 'universe', 'observed');
const healthFile = (dataDir, tld) => path.join(healthDir(dataDir), `${tld}.health.json`);

// A capture stands for its day only when it asked about the roster: a record
// that says "complete" with no roster size, nothing queried, or far fewer
// names than the roster holds is not a capture of the zone. Measured
// 2026-12-01/02: .ai was reported `ok / complete` with rosterSize null and
// queried 0 (a one-second pass that only re-read the stored manifest), and a
// 2,321-name capture stood for a day whose roster held 851,145 names.
// Returns the reason the record falls short, or null when it holds up.
// `rosterSize` is the roster as it is now, when the caller knows it.
const MIN_CAPTURE_COVERAGE = 0.9;
function captureShortfall(stats, rosterSize = null) {
  const size = Number(stats?.rosterSize) || 0;
  const queried = Number(stats?.queried) || 0;
  if (!(size > 0) || !(queried > 0)) return `no names queried (roster ${size || 'unknown'}, queried ${queried})`;
  if (queried < size * MIN_CAPTURE_COVERAGE) return `only ${queried} of ${size} roster names queried`;
  if (Number(rosterSize) > 0 && queried < Number(rosterSize) * MIN_CAPTURE_COVERAGE) return `capture covered ${queried} names; the roster holds ${Number(rosterSize)}`;
  return null;
}

// What one zone's health record really says about `day`:
//   complete   a full capture of the day is published
//   running    a capture of the day is in progress (counts in `detail`)
//   unverified the record claims the day but its counts do not hold up
//   failed / missing / stale
function observedZoneVerdict(record, day) {
  if (!record) return { state: 'missing', complete: false, detail: 'no capture recorded' };
  const progress = record.progress && Number(record.progress.total) > 0 ? `, ${record.progress.done} of ${record.progress.total} names` : '';
  if (record.status === 'ok' && record.lastGoodDay === day) {
    const shortfall = captureShortfall(record);
    if (shortfall) return { state: 'unverified', complete: false, detail: `day ${day} is marked complete but ${shortfall}` };
    return { state: 'complete', complete: true, detail: `${record.queried} of ${record.rosterSize} names queried, ${record.delegated} delegated, ${record.unknown} unknown` };
  }
  if (record.status === 'running') return { state: 'running', complete: false, detail: `capture running (${record.phase || 'starting'}${progress}${record.resumed ? `, ${record.resumed} answers kept from an interrupted run` : ''})` };
  if (record.status === 'failed') return { state: 'failed', complete: false, detail: record.failureReason || 'capture failed' };
  return { state: 'stale', complete: false, detail: `latest good day ${record.lastGoodDay || 'none'}` };
}

// The stored manifest's own numbers, in the health record's field names.
function manifestHealth(manifest) {
  const stats = manifest?.stats || {};
  return {
    runId: manifest?.runId || null, capturedAt: manifest?.observedAt || null,
    rosterSize: stats.rosterSize ?? null, queried: stats.queried ?? 0, delegated: stats.delegated ?? 0, nxdomain: stats.nxdomain ?? 0,
    unknown: stats.unknown ?? 0, unknownRatio: stats.unknownRatio ?? null, carriedForward: stats.carriedForward ?? 0, retired: stats.retired ?? 0,
    baseline: manifest?.baseline ?? null, movement: manifest?.movement ?? null,
  };
}

// ── Answers kept across a restart ───────────────────────────────────────────
// A large zone takes about two hours to observe, and a deploy or a crash in
// that time used to throw every answer away (2026-12-02: one day's capture was
// killed at 668,000 of 851,145 names and started again from nothing). Each
// definitive answer is appended to a file on the data volume as it arrives;
// a later run for the SAME day reads it back and asks only for the names that
// have no answer yet. Unknown answers are never kept. The file is removed when
// the day publishes, and when a gate refuses the day (a wrong batch of answers
// must not be resumed into the next attempt).
const answersFile = (dataDir, tld, day) => path.join(healthDir(dataDir), `${tld}.${day}.answers.jsonl`);

async function readAnswers(file) {
  const answers = new Map();
  let input;
  try { await fsp.access(file); input = fs.createReadStream(file); }
  catch (error) { if (error.code === 'ENOENT') return answers; throw error; }
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; } // a line cut off by the kill
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
    if (row[1] === 1) { const hosts = cleanHosts(row[2]); if (hosts.length) answers.set(row[0], { status: 'taken', nameservers: hosts }); }
    else if (row[1] === 0) answers.set(row[0], { status: 'not_taken' });
  }
  return answers;
}

function createAnswersWriter(file, { flushEvery = 500 } = {}) {
  let buffer = '', pending = 0, chain = fsp.mkdir(path.dirname(file), { recursive: true }), failed = null;
  const flush = () => {
    if (!buffer) return chain;
    const text = buffer; buffer = ''; pending = 0;
    chain = chain.then(() => fsp.appendFile(file, text)).catch(error => { failed = failed || error; });
    return chain;
  };
  return {
    add(name, result) {
      if (result?.status === 'taken') buffer += JSON.stringify([name, 1, result.nameservers]) + '\n';
      else if (result?.status === 'not_taken') buffer += JSON.stringify([name, 0]) + '\n';
      else return;
      pending += 1;
      if (pending >= flushEvery) flush();
    },
    flush,
    async close() { await flush(); return failed; },
  };
}

// Other days' answer files for the zone are of no use to today's capture.
async function removeStaleAnswers(dataDir, tld, day) {
  let entries = [];
  try { entries = await fsp.readdir(healthDir(dataDir)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const keep = path.basename(answersFile(dataDir, tld, day));
  for (const entry of entries) {
    if (entry !== keep && entry.startsWith(`${tld}.`) && /^\d{4}-\d{2}-\d{2}\.answers\.jsonl$/.test(entry.slice(tld.length + 1))) {
      await fsp.rm(path.join(healthDir(dataDir), entry), { force: true }).catch(() => {});
    }
  }
}

async function readJsonFile(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function writeJsonFile(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.part`;
  await fsp.writeFile(tmp, JSON.stringify(value));
  await fsp.rename(tmp, file);
}

async function observedHealth({ dataDir, env = process.env, now = () => new Date() } = {}) {
  const day = expectedDay(new Date(now()));
  const zones = {};
  const alerts = [];
  for (const tld of observedZones(env)) {
    const record = await readJsonFile(healthFile(dataDir, tld)).catch(error => ({ status: 'failed', failureReason: `health unreadable: ${error.message}` }));
    zones[tld] = record || { tld, status: 'missing', lastGoodDay: null };
    const verdict = observedZoneVerdict(record, day);
    zones[tld].verdict = verdict;
    if (verdict.state === 'unverified') {
      // The record claims the day; its own counts say otherwise. Never pass it on as good.
      zones[tld].claimedStatus = zones[tld].status;
      zones[tld].status = 'unverified';
      zones[tld].stale = true;
      alerts.push(`Observed zone .${tld}: ${verdict.detail}`);
      continue;
    }
    const lastGood = zones[tld].lastGoodDay || null;
    zones[tld].stale = lastGood !== day;
    if (lastGood !== day) {
      const reason = zones[tld].status === 'failed' && zones[tld].failureReason ? ` (${zones[tld].failureReason})` : zones[tld].status === 'running' ? ` (${verdict.detail})` : '';
      alerts.push(`Observed zone .${tld}: no good observed day for ${day}; latest ${lastGood || 'none'}${reason}`);
    }
  }
  return { expectedDay: day, zones, alerts };
}

// ── Runner (one TLD, one day) ───────────────────────────────────────────────
function createObservedZoneRunner(options = {}) {
  const env = options.env || process.env;
  const now = options.now || (() => new Date());
  const log = options.log || console;
  const sleep = options.sleep || defaultSleep;
  const dataDir = options.dataDir;
  const universeDir = options.universeDir;
  const store = options.objectStore === undefined ? require('./recent-registration-corpus').createS3ObjectStore(env) : options.objectStore;
  const prefix = env.DOMAINSCOUT_UNIVERSE_S3_PREFIX || PREFIX;
  const config = { ...observedConfig(env), ...(options.config || {}) };
  const capture = options.captureZone || captureZone;
  const scratchRoot = env.DOMAINSCOUT_UNIVERSE_SCRATCH_DIR || path.join(os.tmpdir(), 'domainscout-universe-v2');

  async function runZone({ tld: rawTld, day = expectedDay(new Date(now())), force = false } = {}) {
    const tld = normalizeTld(rawTld);
    if (!tld || !config.zones.includes(tld)) throw Object.assign(new Error(`Not a configured observed zone: ${rawTld || ''}`), { statusCode: 400 });
    if (!DAY.test(day)) throw Object.assign(new Error('Invalid observed day'), { statusCode: 400 });
    const started = Date.now();
    const startedAt = new Date(now()).toISOString();
    const previousHealth = await readJsonFile(healthFile(dataDir, tld)).catch(() => null);
    const health = {
      schema: 'domainscout.observed-zone-health/v1', tld, day, status: 'running', phase: 'starting',
      lastGoodDay: previousHealth?.lastGoodDay || null, startedAt, finishedAt: null,
      attempts: previousHealth?.day === day ? (previousHealth.attempts || 0) + 1 : 1,
      rosterSize: null, queried: 0, delegated: 0, nxdomain: 0, unknown: 0, unknownRatio: null, carriedForward: 0,
      retired: 0, rosterAdded: 0, durationMs: null, failureReason: null, baseline: null, movement: null, feeders: null,
      config: { qps: config.qps, concurrency: config.concurrency, retries: config.retries, maxUnknownRatio: config.maxUnknownRatio },
      capacity: null, gate: null, retryPass: null, baselined: 0,
    };
    const writeHealth = patch => { Object.assign(health, patch); return writeJsonFile(healthFile(dataDir, tld), health); };
    const scratch = path.join(scratchRoot, `observed-${tld}-${day}`);
    let prober = null;
    try {
      await writeHealth({});
      if (!store) throw new Error('Evidence object storage is required for observed zones');
      const latestKey = `${prefix}/observed/${tld}/latest.json`;
      const latest = await getJson(store, latestKey);
      let roster = null;
      if (latest?.complete && latest.day === day && !force) {
        // The day is already published. It stands only as a capture of the
        // roster as it is now: a stored capture that queried nothing, or far
        // fewer names than the roster holds, is captured again.
        roster = await loadRoster(store, prefix, tld);
        const shortfall = captureShortfall(latest.stats, roster.names.size);
        if (!shortfall) {
          const republished = await publishLocal(tld, latest);
          // The health record carries the capture's own counts, and the run's
          // own times when this process (or an earlier one) recorded them.
          const same = previousHealth?.day === day && previousHealth.runId === latest.runId ? previousHealth : null;
          const kept = {};
          for (const key of ['startedAt', 'finishedAt', 'durationMs', 'feeders', 'capacity', 'gate', 'retryPass', 'baselined', 'config', 'unknownReasons', 'rosterAdded', 'resumed', 'ingestError']) {
            if (same && same[key] !== undefined && same[key] !== null) kept[key] = same[key];
          }
          await writeHealth({
            ...manifestHealth(latest), ...kept, status: 'ok', phase: 'complete', lastGoodDay: day,
            finishedAt: kept.finishedAt || latest.observedAt || new Date(now()).toISOString(), failureReason: null,
            verifiedAt: new Date(now()).toISOString(), progress: undefined,
          });
          return { tld, day, complete: true, skipped: 'complete', stats: latest.stats, republished };
        }
        log.error?.(`[ObservedZones] .${tld} ${day}: the stored capture does not stand (${shortfall}); capturing the day again`);
        await writeHealth({ replaces: { runId: latest.runId || null, reason: shortfall } });
      }
      if (latest?.day > day) throw new Error(`Observed .${tld} already has a later day ${latest.day}`);
      const previous = latest?.complete ? (latest.day < day ? { receipt: latest.receipt, day: latest.day } : latest.previous || null) : null;

      await writeHealth({ phase: 'roster' });
      if (!roster) roster = await loadRoster(store, prefix, tld);
      const before = roster.names.size;
      const feeders = options.feeders || [
        createStoreFeeder({ dataDir }),
        ...(config.ccEnabled ? [createCommonCrawlFeeder({ config, sleep })] : []),
      ];
      // Names a feeder adds today are in `names` below, so they are queried today.
      const feederReport = await runFeeders(roster, feeders, {
        day, now, env, log, dataDir, maxRoster: config.maxRoster,
        save: async () => { await saveRoster(store, prefix, roster, now); health.rosterSize = roster.names.size; await writeHealth({ rosterAdded: roster.names.size - before }); },
      });
      await saveRoster(store, prefix, roster, now);
      const names = [...roster.names.keys()].sort();
      prober = options.probe ? { probe: options.probe } : (options.probeFactory || createAuthoritativeProbe)(config, tld);
      const servers = prober.servers ? await prober.servers(tld).catch(() => 0) : 0;
      const zoneConfig = zoneObservationConfig(config, tld, servers);
      const capacity = capacityEstimate(names.length, zoneConfig);
      if (!capacity.fitsBudget) log.error?.(`[ObservedZones] .${tld} roster ${names.length} may not fit the run budget at ${zoneConfig.qps} qps: ${JSON.stringify(capacity)}`);
      await writeHealth({
        rosterSize: names.length, rosterAdded: roster.names.size - before, feeders: feederReport, capacity,
        config: { ...health.config, qps: zoneConfig.qps, concurrency: zoneConfig.concurrency, perServerQps: zoneConfig.perServerQps, servers: zoneConfig.servers },
      });
      if (!names.length) throw new Error(`Observed .${tld} roster is empty; no names to observe`);
      // A roster cannot lose half its names in a day (a name retires only after
      // retireAfterDays of NXDOMAIN). A roster that did is a damaged or partly
      // read roster, and observing it would publish a small zone as the day.
      const lastRosterSize = Number(latest?.stats?.rosterSize) || 0;
      if (latest?.complete && lastRosterSize >= config.minGateSample && names.length < lastRosterSize * 0.5) {
        throw new Error(`Observed .${tld} roster holds ${names.length} names; the last capture (${latest.day}) had ${lastRosterSize}; capture not started`);
      }

      await fsp.rm(scratch, { recursive: true, force: true });
      await fsp.mkdir(scratch, { recursive: true });
      let previousMap = new Map();
      if (previous?.receipt?.snapshot) {
        await writeHealth({ phase: 'previous' });
        const priorPath = path.join(scratch, 'previous-delegations.gz');
        await restoreFile(store, previous.receipt.snapshot, priorPath, AbortSignal.timeout(30 * 60000));
        previousMap = await readPreviousDelegations(priorPath, tld);
      }

      // Answers an interrupted run of this same day already got are kept; only
      // the rest of the roster is asked.
      const kept = answersFile(dataDir, tld, day);
      await removeStaleAnswers(dataDir, tld, day);
      const answered = await readAnswers(kept).catch(error => { log.error?.(`[ObservedZones] .${tld} kept answers unreadable: ${error.message}`); return new Map(); });
      const results = new Array(names.length);
      const pending = [];
      names.forEach((name, index) => { const answer = answered.get(name); if (answer) results[index] = answer; else pending.push(index); });
      const resumed = names.length - pending.length;
      answered.clear();
      if (resumed) log.log?.(`[ObservedZones] .${tld} ${day}: resuming with ${resumed} of ${names.length} answers kept from an interrupted run`);
      const writer = createAnswersWriter(kept);
      await writeHealth({ phase: 'observing', resumed, progress: { phase: 'observing', done: resumed, total: names.length } });
      const limiter = options.limiter || createRateLimiter(zoneConfig.qps, { sleep });
      const first = await observeNames({
        names: pending.map(index => names[index]), probe: prober.probe, config: zoneConfig, limiter, sleep,
        onResult: (k, result) => writer.add(names[pending[k]], result),
        onProgress: progress => { health.progress = { ...progress, done: progress.done + resumed, total: names.length }; writeJsonFile(healthFile(dataDir, tld), health).catch(() => {}); },
      });
      pending.forEach((index, k) => { results[index] = first.results[k]; });
      let retried = first.counts.retried;
      let retryPass = null;
      if (config.retryPass && first.counts.unknown) {
        // Second pass over the unknowns after a pause: transient TLD-server
        // loss on a 150k-name run should not cost the day.
        const indexes = [];
        results.forEach((result, index) => { if (result.status === 'unknown') indexes.push(index); });
        await writeHealth({ phase: 'retry-pass' });
        await sleep(config.retryPassDelayMs);
        const again = await observeNames({ names: indexes.map(i => names[i]), probe: prober.probe, config: zoneConfig, limiter, sleep, onResult: (k, result) => writer.add(names[indexes[k]], result) });
        let recovered = 0;
        indexes.forEach((index, k) => { if (again.results[k].status !== 'unknown') { results[index] = again.results[k]; recovered += 1; } });
        retried += again.counts.queried + again.counts.retried;
        retryPass = { names: indexes.length, recovered };
      }
      const writeError = await writer.close();
      if (writeError) log.error?.(`[ObservedZones] .${tld} answers could not be kept: ${writeError.message}`);
      const counts = tallyResults(results, retried);
      const isNew = name => isNewName(roster, name, day, previousMap);
      const gate = gateObservation({ names, results, previous: previousMap, isNew, config });
      const unknownRatio = gate.unknownRatio;
      const snapshot = synthesizeSnapshot({ names, results, previous: previousMap });
      await writeHealth({
        queried: counts.queried, delegated: counts.delegated, nxdomain: counts.nxdomain, unknown: counts.unknown,
        unknownReasons: counts.reasons, retried: counts.retried, unknownRatio, carriedForward: snapshot.carriedForward,
        retryPass, gate,
      });
      if (!gate.ok) {
        await fsp.rm(kept, { force: true }).catch(() => {});
        throw new Error(gate.error);
      }

      await writeHealth({ phase: 'capturing' });
      const gz = zlib.gzipSync(snapshot.text);
      const runId = crypto.randomUUID();
      let previousReceipt = previous ? { ...previous.receipt, day: previous.day } : null;
      let baselined = 0;
      if (previousReceipt) {
        const base = baselinePrevious({ names, results, previous: previousMap, isNew });
        baselined = base.baselined;
        if (baselined) {
          const basePath = path.join(scratch, 'baseline-previous.gz');
          await fsp.writeFile(basePath, zlib.gzipSync(delegationText(base.map)));
          const stored = await store.putFile(`${prefix}/observed/${tld}/runs/${day}/${runId}/baseline-previous.gz`, basePath, 'application/gzip');
          previousReceipt = { ...previousReceipt, snapshot: stored, baselineOf: previous.receipt.snapshot?.key || null, baselined };
        }
      }
      await writeHealth({ baselined });
      const receipt = await capture({
        store, prefix: `${prefix}/observed`, runId, day, zone: tld, scratch,
        previous: previousReceipt,
        onProgress: progress => { health.progress = progress; },
        signal: AbortSignal.timeout(config.runTimeoutMs),
        openSource: async () => ({ body: Readable.from([gz]), lastModified: null }),
      });
      const applied = applyObservationToRoster(roster, names, results, { day, retireAfterDays: config.retireAfterDays });
      await saveRoster(store, prefix, roster, now);
      const stats = {
        rosterSize: names.length, queried: counts.queried, delegated: counts.delegated, nxdomain: counts.nxdomain,
        unknown: counts.unknown, unknownRatio, carriedForward: snapshot.carriedForward, retired: applied.retired,
      };
      const manifest = {
        schema: RUN_SCHEMA, tld, day, runId, complete: true, baseline: !receipt.diff,
        receipt, previous, stats, observedAt: new Date(now()).toISOString(),
        movement: receipt.diff ? { prevDay: receipt.diff.prevDay, departures: receipt.diff.departures, wentLive: receipt.diff.wentLive, listed: receipt.diff.listed, counts: receipt.diff.counts } : null,
      };
      await putJson(store, `${prefix}/observed/${tld}/runs/${day}/${runId}/manifest.json`, manifest);
      await putJson(store, latestKey, manifest);
      await writeHealth({ phase: 'publishing', baseline: manifest.baseline, movement: manifest.movement, retired: applied.retired });
      await publishLocal(tld, manifest);
      await writeUndelegated(tld, day, names, results);
      await fsp.rm(kept, { force: true }).catch(() => {});
      await writeHealth({ status: 'ok', phase: 'complete', lastGoodDay: day, runId, capturedAt: manifest.observedAt, finishedAt: new Date(now()).toISOString(), durationMs: Date.now() - started, failureReason: null, progress: undefined });
      manifest.health = { ...health };
      if (options.onPublished) {
        try { await options.onPublished({ day, tld, directory: universeDir }); }
        catch (error) { log.error?.(`[ObservedZones] .${tld} Sale Watch ingest failed: ${error.message}`); await writeHealth({ ingestError: error.message }); }
      }
      return { tld, day, complete: true, baseline: manifest.baseline, stats, movement: manifest.movement };
    } catch (error) {
      await writeHealth({ status: 'failed', finishedAt: new Date(now()).toISOString(), durationMs: Date.now() - started, failureReason: error.message }).catch(() => {});
      log.error?.(`[ObservedZones] .${tld} ${day} failed: ${error.message}`);
      return { tld, day, complete: false, error: error.message };
    } finally {
      try { prober?.close?.(); } catch (_) {}
      await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Local fragment beside the CZDS tape: <universeDir>/<day>/ns-observed/<tld>/.
  async function publishLocal(tld, manifest) {
    const target = path.join(universeDir, manifest.day, 'ns-observed', tld);
    // The same run already on disk is left alone. Writing it again changes the
    // tape's modification time, and Sale Watch reads a changed time as a new
    // tape: the whole day (the CZDS tape included) was imported again after
    // every restart.
    const present = await readJsonFile(path.join(target, 'summary.json')).catch(() => null);
    if (present && manifest.runId && present.runId === manifest.runId && present.day === manifest.day
      && ['movement.jsonl', 'adds.tsv', 'drops.tsv'].every(file => fs.existsSync(path.join(target, file)))) return false;
    const staged = `${target}.staging-${manifest.runId}`;
    await fsp.rm(staged, { recursive: true, force: true });
    await fsp.mkdir(staged, { recursive: true });
    const diff = manifest.receipt.diff;
    for (const [key, file] of [['movement', 'movement.jsonl'], ['adds', 'adds.tsv'], ['drops', 'drops.tsv']]) {
      if (diff?.[key]) await restoreFile(store, diff[key], path.join(staged, file), AbortSignal.timeout(10 * 60000));
      else await fsp.writeFile(path.join(staged, file), '');
    }
    await writeJsonFile(path.join(staged, 'summary.json'), {
      day: manifest.day, runId: manifest.runId, tld, source: 'observed-zone', zones: 1,
      prevDay: manifest.movement?.prevDay || null, baseline: manifest.baseline, complete: true,
      departures: manifest.movement?.departures || 0, wentLive: manifest.movement?.wentLive || 0, listed: manifest.movement?.listed || 0,
      totals: manifest.movement?.counts || {}, observed: manifest.stats,
    });
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.rename(staged, target);
    return true;
  }

  // Every roster name the zone's own servers answered NXDOMAIN for today, one
  // `label<TAB>tld` per line, beside the day's tape. These are names known to
  // have existed that are not in the zone now: held by the registrar or the
  // registry, in redemption or pending delete, or already released. The
  // registry drop watch (server/registry-drop-watch.js) asks the registry which.
  async function writeUndelegated(tld, day, names, results) {
    const target = path.join(universeDir, day, 'ns-observed', tld, 'undelegated.tsv');
    try {
      const suffix = -(tld.length + 1);
      const lines = [];
      names.forEach((name, index) => { if (results[index]?.status === 'not_taken') lines.push(`${name.slice(0, suffix)}\t${tld}\n`); });
      await fsp.writeFile(`${target}.part`, lines.join(''));
      await fsp.rename(`${target}.part`, target);
    } catch (error) {
      log.error?.(`[ObservedZones] .${tld} ${day} undelegated list could not be written: ${error.message}`);
    }
  }

  return { runZone, config };
}

// ── Supervisor: one leased child process per TLD, isolated from CZDS ───────
function createObservedZoneSupervisor({ dataDir, universeDir, env = process.env, spawnImpl = spawn, leaseManager, now = () => new Date(), killImpl = (pid, signal) => process.kill(pid, signal), log = console } = {}) {
  const { createRefreshLeaseManager } = require('./refresh-lease');
  const leases = leaseManager || createRefreshLeaseManager({ root: path.join(dataDir, 'refresh-leases') });
  const config = observedConfig(env);
  const policy = { maxHeartbeatAgeMs: 5 * 60000, terminationGraceMs: 10000, maxRunAgeMs: config.runTimeoutMs };
  const lane = tld => `observed-zone-${tld}`;
  const maxConcurrent = Math.max(1, parseInt(env.DOMAINSCOUT_OBSERVED_ZONES_CONCURRENCY || '1', 10) || 1);
  const workerHeapMb = Math.max(256, parseInt(env.DOMAINSCOUT_OBSERVED_ZONE_HEAP_MB || '1024', 10) || 1024);
  const pendingQueue = [];
  let draining = false;

  function running(tld) { return !!leases.inspect(lane(tld), policy); }
  function activeCount() { return config.zones.filter(z => running(z)).length; }
  function workerNodeOptions(rawOptions) {
    const cleaned = String(rawOptions || '').replace(/--max-old-space-size=\d+/g, '').trim();
    return `${cleaned ? `${cleaned} ` : ''}--max-old-space-size=${workerHeapMb}`;
  }
  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (pendingQueue.length && activeCount() < maxConcurrent) {
        const nextTld = pendingQueue.shift();
        try {
          await runZone({ tld: nextTld });
        } catch (error) {
          log.error?.(`[ObservedZones] queued .${nextTld} failed to start: ${error.message}`);
        }
      }
    } finally {
      draining = false;
    }
  }

  async function runZone({ tld: rawTld, force = false } = {}) {
    const tld = normalizeTld(rawTld);
    if (!tld || !config.zones.includes(tld)) throw Object.assign(new Error(`Not a configured observed zone: ${rawTld || ''}`), { statusCode: 400 });
    const day = expectedDay(new Date(now()));
    if (running(tld)) return { skipped: 'running', tld, day };
    const health = await readJsonFile(healthFile(dataDir, tld)).catch(() => null);
    // A record that claims the day without the counts of a capture is not a
    // reason to skip: the worker checks it against the stored capture.
    if (!force && observedZoneVerdict(health, day).complete) return { skipped: 'complete', tld, day };
    let lease;
    try { lease = leases.reserve(lane(tld), { day }); }
    catch (error) { if (error.code === 'EEXIST') return { skipped: 'running', tld, day }; throw error; }
    try {
      const child = spawnImpl(process.execPath, [path.join(__dirname, 'observed-zone-worker.js'), tld, day, force ? 'force' : ''], {
        detached: true,
        env: {
          ...env,
          NODE_OPTIONS: workerNodeOptions(env.NODE_OPTIONS),
          DOMAINSCOUT_DATA_DIR: dataDir,
          DOMAINSCOUT_UNIVERSE_DIR: universeDir,
          DOMAINSCOUT_REFRESH_LEASE_PATH: lease.filePath,
          DOMAINSCOUT_REFRESH_LEASE_TOKEN: lease.token,
        },
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      leases.activate(lane(tld), lease.token, child.pid, { processGroup: true });
      const timer = setTimeout(() => { try { killImpl(-child.pid, 'SIGKILL'); } catch (_) {} }, config.runTimeoutMs + 60000);
      timer.unref?.();
      let finished = false;
      const finish = async (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (error) {
          const h = (await readJsonFile(healthFile(dataDir, tld)).catch(() => null)) || { tld };
          // A worker that dies AFTER it published the day (killed by a deploy,
          // or reaped while it lingered) does not unpublish it. Before, the
          // good record was overwritten with `failed`, and the next pass
          // re-read the stored capture and blanked the counts.
          if (observedZoneVerdict(h, day).complete) await writeJsonFile(healthFile(dataDir, tld), { ...h, workerExit: error }).catch(() => {});
          else if (h.status !== 'failed') await writeJsonFile(healthFile(dataDir, tld), { ...h, status: 'failed', failureReason: error, finishedAt: new Date(now()).toISOString() }).catch(() => {});
        }
        leases.release(lane(tld), lease.token);
        await drainQueue();
      };
      child.once('error', error => finish(error.message));
      child.once('exit', (code, signal) => finish(code === 0 ? null : `Observed zone worker exited ${signal || code}`));
      return { started: true, tld, day, pid: child.pid };
    } catch (error) {
      leases.release(lane(tld), lease.token);
      drainQueue();
      throw error;
    }
  }

  async function status(rawTld) {
    const tld = normalizeTld(rawTld);
    if (!tld || !config.zones.includes(tld)) throw Object.assign(new Error(`Not a configured observed zone: ${rawTld || ''}`), { statusCode: 400 });
    const record = await readJsonFile(healthFile(dataDir, tld));
    const day = expectedDay(new Date(now()));
    const verdict = observedZoneVerdict(record, day);
    return { tld, expectedDay: day, running: running(tld), complete: verdict.complete, state: verdict.state, detail: verdict.detail, health: record || null };
  }

  async function runAll() {
    const results = [];
    const day = expectedDay(new Date(now()));
    for (const tld of config.zones) {
      try {
        if (running(tld)) { results.push({ skipped: 'running', tld, day }); continue; }
        const health = await readJsonFile(healthFile(dataDir, tld)).catch(() => null);
        if (observedZoneVerdict(health, day).complete) { results.push({ skipped: 'complete', tld, day }); continue; }
        if (activeCount() >= maxConcurrent) {
          if (!pendingQueue.includes(tld)) pendingQueue.push(tld);
          results.push({ queued: true, tld, day });
          continue;
        }
        results.push(await runZone({ tld }));
      }
      catch (error) { log.error?.(`[ObservedZones] .${tld} failed to start: ${error.message}`); results.push({ tld, error: error.message }); }
    }
    return results;
  }

  return { runZone, runAll, status, health: () => observedHealth({ dataDir, env, now }), isRunning: running, zones: config.zones };
}

// ── Routes ──────────────────────────────────────────────────────────────────
function registerObservedZoneRoutes(app, supervisor, { env = process.env } = {}) {
  const { importAuthorized } = require('./universe-lane');
  const guard = (handler) => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      if (!importAuthorized(req, env)) return res.status(401).json({ error: 'Unauthorized observed-zone request' });
      await handler(req, res);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message || 'Observed-zone request failed' });
    }
  };
  app.post('/api/universe/observed/run', guard(async (req, res) => {
    const force = ['1', 'true'].includes(String(req.query?.force || ''));
    const result = await supervisor.runZone({ tld: req.query?.tld, force });
    if (result.skipped === 'running') return res.status(409).json({ error: 'already running', ...result });
    if (result.skipped === 'complete') return res.json({ complete: true, ...result });
    res.status(202).json(result);
  }));
  app.get('/api/universe/observed/status', guard(async (req, res) => {
    res.json(await supervisor.status(req.query?.tld));
  }));
}

module.exports = {
  ROSTER_SCHEMA, RUN_SCHEMA, STORE_QUERIES,
  observedZones, observedConfig, normalizeRosterName,
  emptyRoster, loadRoster, saveRoster, mergeIntoRoster, runFeeders,
  createStoreFeeder, createCommonCrawlFeeder, commonCrawlGraphCandidates, registrableName, zoneObservationConfig, createRateLimiter, createAuthoritativeProbe,
  observeNames, synthesizeSnapshot, applyObservationToRoster, readPreviousDelegations,
  tallyResults, isNewName, baselinePrevious, gateObservation, capacityEstimate,
  captureShortfall, observedZoneVerdict, manifestHealth, answersFile, readAnswers, createAnswersWriter,
  observedHealth, healthFile, createObservedZoneRunner, createObservedZoneSupervisor, registerObservedZoneRoutes,
};
