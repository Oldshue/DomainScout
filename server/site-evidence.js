'use strict';

/**
 * Portfolio Engine — Stage 8: built-site evidence.
 *
 * "Start from the top with sites set up by end users as the criteria, not
 * just sites registered." A registration is not demand; a live site an end
 * user built on the name is. This module turns homepage inspection
 * (server/sale-watch-discovery.js#inspectHomepage) into stored, cacheable
 * evidence of what a domain currently is — built, parked, placeholder,
 * for-sale, dead, or unknown — and rolls that evidence up into a
 * built-rate signal for a theme (a LIKE pattern over NRD registrations in
 * zone_index.db).
 *
 * House style of server/portfolio-engine.js: caller passes better-sqlite3
 * handles (db = sale_watch.db for the site_evidence table, zoneDb =
 * zone_index.db for registration sampling); every side-effecting
 * dependency is opts-injectable; orchestrators never throw.
 * [SiteEvidence] log prefix throughout. Nothing runs at require-time;
 * inspectHomepage (the only network call this module makes) is required
 * lazily so this module never opens a connection on its own.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET = 200;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_SPACING_MS = 200;
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_SAMPLE_DAYS = 60;
const DEFAULT_SAMPLE_LIMIT = 300;
const DEFAULT_QUEUE_CONCURRENCY = 8;
const DEFAULT_QUEUE_SPACING_MS = 0;
const QUEUE_CONCURRENCY_ENV_VAR = 'DOMAINSCOUT_SITE_PROBE_CONCURRENCY';
const QUEUE_CONCURRENCY_MIN = 1;
const QUEUE_CONCURRENCY_MAX = 64;

const FOR_SALE_TEXT = /for sale|buy this domain|make an offer|is available|dan\.com|afternic|sedo|hugedomains|buydomains|squadhelp|atom\.com/i;

const initializedSiteEvidenceDbs = new WeakSet();

/** Creates (IF NOT EXISTS) the site_evidence table this module owns (memoized per DB handle). */
function ensureSiteEvidenceSchema(db) {
  if (!db || initializedSiteEvidenceDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_evidence (
      domain TEXT PRIMARY KEY,
      checked_at TEXT,
      status TEXT,
      title TEXT,
      final_host TEXT,
      http_status INTEGER,
      source TEXT
    );
  `);
  const columns = db.prepare('PRAGMA table_info(site_evidence)').all();
  if (!columns.some((col) => col.name === 'summary')) {
    db.exec('ALTER TABLE site_evidence ADD COLUMN summary TEXT');
  }
  initializedSiteEvidenceDbs.add(db);
}

// A registrar's or host's own page on a name nobody has built on: newly
// registered, expired, reserved, shut down, or the host's start page. Seen on
// alternate extensions 2026-12-05 counted as built sites.
const HOST_DEFAULT_TEXT = /(?:recently registered with|domain registration has expired|registration (?:of this domain )?has expired|reserved domain|domain (?:is|has been) reserved|has been shut down|website is no longer available|this site can.?t be reached|your browser does not support frames|click here to enter|launching soon|default index|doména je zaregistrovaná|\bpark(?:ed|page|ing page)\b|holding page|domain is registered|whois contact information verification|not available for registration|has been purchased at|this domain has been registered|site is under development|under development|down for maintenance|temporarily offline|tijdelijk offline|server'?s default page|default page|wordpress installation|my wordpress blog|just another wordpress site|theme demo|demo site|хостинг готов|купить|jest utrzymywana na serwerach|お名前\.com|ドメインは.{0,12}取得|domeinmakelaar|domains? \| inquiry|by exabytes|totally awesome idea|something (?:amazing|awesome|great|new) (?:will be|is) (?:constructed|coming|being built)|this is a simple (?:website|page)|срок регистрации домена|домен зарегистрирован|начальная страница домена|домен не привязан|сайт не настроен|域名已过期|域名停靠|default (?:web ?site|server) page|apache2? (?:ubuntu |debian )?default page|welcome to nginx|it works!|future home of|web hosting by|hosted by .{0,30}(?:one\.com|strato|ionos|transip))/i;
// Slot and pirate-video pages planted on lapsed or hacked names; they often paste the name into the title.
const HIJACK_SPAM_TEXT = /(?:slot gacor|situs (?:slot|judi|toto)|\btogel\b|scatter hitam|maxwin|\brtp\b|在线观看|免费观看|影院)/i;
const TEMPLATE_TITLE = /^(?:page title|title|document|react app|vite(?: \+ \w+)?|vite app|next\.?js app|create next app|nuxt app|my (?:site|website|app)|website|site|new tab|index|default|localhost|hq)$/i;
const RETRY_DELAYS_MS = Object.freeze([2000, 8000]);

// The inspector reports an HTTP error status as an error message that starts with the code.
function answeredWithError(result) {
  return !!(result && /^\d{3}\b/.test(String(result.error || '')));
}

function noResponse(result) {
  return !result || result.error || !result.finalUrl;
}

/**
 * Classifies one domain's live homepage via opts.inspect (default:
 * sale-watch-discovery's inspectHomepage).
 *
 * built: the page answers 2xx, reads as an operating site (not a sales
 * lander, parking page, placeholder, access wall, spam or a registrar/host
 * default page) and has a title that says more than the domain itself.
 * A name that only forwards to another operating site is built too.
 * A fetch that gets no response is tried again before it is called dead:
 * one missed fetch in a burst is not a dead site. Never throws.
 */
async function classifySite(domain, opts = {}) {
  const inspect = opts.inspect || require('./sale-watch-discovery').inspectHomepage;
  const delays = Array.isArray(opts.retryDelaysMs) ? opts.retryDelaysMs : RETRY_DELAYS_MS;
  let result = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
    try {
      result = await inspect(domain);
    } catch (_) {
      result = null;
    }
    // An HTTP error status is an answer from the site; only silence is retried.
    if (!noResponse(result) || answeredWithError(result)) break;
  }
  if (noResponse(result)) {
    // 401/403/5xx: something is serving the name but would not show it to us. Not dead, and not readable.
    const refused = answeredWithError(result) && !/^(?:404|410)\b/.test(String(result.error));
    return {
      status: refused ? 'unknown' : 'dead',
      title: (result && result.title) || null,
      finalHost: (result && result.finalHost) || null,
      httpStatus: (result && result.status) || null,
      summary: null,
    };
  }
  const title = result.title || null;
  const finalHost = result.finalHost || null;
  const httpStatus = result.status || null;
  const description = result.description || null;
  const textSample = result.textSample || null;
  const summary = description || textSample || null;
  const done = (status) => ({ status, title, finalHost, httpStatus, summary });
  if (result.parked) {
    const sample = `${title || ''}\n${result.finalUrl || ''}`;
    return done(FOR_SALE_TEXT.test(sample) ? 'for-sale' : 'parked');
  }
  if (result.placeholder) return done('placeholder');
  if (HOST_DEFAULT_TEXT.test(`${title || ''}\n${textSample || ''}`)) return done('parked');
  const ownHost = String(domain || '').toLowerCase().replace(/^www\./, '');
  const label = ownHost.split('.')[0].replace(/[^a-z0-9]/g, '');
  const compact = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  // A gambling or link-farm page under some other brand is spam; one that trades under this very name is a site in use.
  if (HIJACK_SPAM_TEXT.test(title || '')) return done('spam');
  if (result.purpose && result.purpose.kind === 'spam' && !(label.length >= 4 && compact(title).includes(label))) return done('spam');
  const success = httpStatus >= 200 && httpStatus < 300;
  if (!success || !title) return done('unknown');
  // Inspectors that report purpose say whether the page is an operating site.
  if (result.active === false && result.purpose && result.purpose.kind !== 'spam') return done('unknown');
  const bareTitle = title.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[\s/]+$/g, '').trim();
  if (TEMPLATE_TITLE.test(title.trim())) return done('placeholder');
  // A title that is only the address is what a host shows before anyone builds.
  // It counts as built only when the page itself says something more: eight or more words that are not the name.
  if (bareTitle === ownHost || (finalHost && bareTitle === finalHost)) {
    const words = new Set(String(textSample || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !compact(ownHost).includes(compact(word)) && compact(word) !== label));
    return done(words.size >= 8 ? 'built' : 'placeholder');
  }
  if (finalHost === ownHost || !finalHost) {
    const { destinationIdentity } = require('./sale-watch-evidence');
    if (destinationIdentity({ domain: ownHost, title, finalUrl: result.finalUrl }).templateTitle) return done('placeholder');
  }
  return done('built');
}

/**
 * Refreshes stored site_evidence for `domains`: skips rows checked within
 * maxAgeDays, probes the rest oldest-first (never-checked first) up to
 * `budget` with bounded concurrency and per-check spacing, and upserts.
 * Never throws; always returns a summary.
 */
async function refreshSiteEvidence(db, domains, opts = {}) {
  const budget = Number.isFinite(opts.budget) && opts.budget > 0 ? Math.floor(opts.budget) : DEFAULT_BUDGET;
  const concurrency = Number.isFinite(opts.concurrency) && opts.concurrency > 0 ? Math.floor(opts.concurrency) : DEFAULT_CONCURRENCY;
  const spacingMs = Number.isFinite(opts.spacingMs) && opts.spacingMs >= 0 ? opts.spacingMs : DEFAULT_SPACING_MS;
  const maxAgeDays = Number.isFinite(opts.maxAgeDays) && opts.maxAgeDays >= 0 ? opts.maxAgeDays : DEFAULT_MAX_AGE_DAYS;
  const inspectOpt = opts.inspect;
  const classify = typeof opts.classify === 'function' ? opts.classify : ((domain) => classifySite(domain, { inspect: inspectOpt }));

  const summary = { checked: 0, built: 0, parked: 0, forSale: 0, placeholder: 0, dead: 0, unknown: 0 };
  try {
    ensureSiteEvidenceSchema(db);
    const uniqueDomains = [...new Set((domains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))];
    if (!uniqueDomains.length) return summary;

    const cutoff = new Date(Date.now() - maxAgeDays * DAY_MS).toISOString();
    const placeholders = uniqueDomains.map(() => '?').join(',');
    const rows = db.prepare(`SELECT domain, checked_at FROM site_evidence WHERE domain IN (${placeholders})`).all(...uniqueDomains);
    const checkedAtByDomain = new Map(rows.map((row) => [row.domain, row.checked_at || null]));

    const stale = uniqueDomains.filter((domain) => {
      const checkedAt = checkedAtByDomain.get(domain);
      return !checkedAt || checkedAt < cutoff;
    });
    stale.sort((a, b) => {
      const aAt = checkedAtByDomain.get(a) || '';
      const bAt = checkedAtByDomain.get(b) || '';
      return aAt < bAt ? -1 : (aAt > bAt ? 1 : 0);
    });

    const targets = stale.slice(0, budget);
    if (!targets.length) return summary;

    const upsert = db.prepare(`
      INSERT INTO site_evidence (domain, checked_at, status, title, final_host, http_status, source, summary)
      VALUES (@domain, @checkedAt, @status, @title, @finalHost, @httpStatus, @source, @summary)
      ON CONFLICT(domain) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status, title = excluded.title, final_host = excluded.final_host, http_status = excluded.http_status, source = excluded.source, summary = excluded.summary
    `);

    let cursor = 0;
    async function worker() {
      while (cursor < targets.length) {
        const domain = targets[cursor++];
        if (spacingMs) await new Promise((resolve) => setTimeout(resolve, spacingMs));
        let classified;
        try {
          classified = await classify(domain);
        } catch (_) {
          // The check itself failed (worker lost, internal error). That says nothing about the site: keep the stored row.
          summary.failed = (summary.failed || 0) + 1;
          continue;
        }
        const checkedAt = new Date().toISOString();
        let prevBusy = null;
        try {
          if (typeof db.pragma === 'function') {
            prevBusy = db.pragma('busy_timeout', { simple: true });
            db.pragma('busy_timeout = 500');
          }
          upsert.run({
            domain,
            checkedAt,
            status: classified.status,
            title: classified.title || null,
            finalHost: classified.finalHost || null,
            httpStatus: classified.httpStatus || null,
            source: 'site-evidence',
            summary: classified.summary || null,
          });
        } catch (err) {
          console.warn(`[SiteEvidence] refreshSiteEvidence: upsert failed for ${domain}: ${err.message}`);
        } finally {
          if (prevBusy != null && typeof db.pragma === 'function') {
            try { db.pragma(`busy_timeout = ${prevBusy}`); } catch (_) {}
          }
        }
        summary.checked += 1;
        if (classified.status === 'built') summary.built += 1;
        else if (classified.status === 'parked') summary.parked += 1;
        else if (classified.status === 'for-sale') summary.forSale += 1;
        else if (classified.status === 'placeholder') summary.placeholder += 1;
        else if (classified.status === 'dead') summary.dead += 1;
        else if (classified.status === 'spam') summary.spam = (summary.spam || 0) + 1;
        else summary.unknown += 1;
      }
    }

    const poolSize = Math.min(concurrency, targets.length);
    const workers = [];
    for (let i = 0; i < poolSize; i++) workers.push(worker());
    await Promise.all(workers);

    return summary;
  } catch (err) {
    console.warn(`[SiteEvidence] refreshSiteEvidence failed: ${err.message}`);
    return summary;
  }
}

/**
 * Creates an in-process FIFO probe queue for on-demand background
 * site-evidence refreshes (agent-client `probe=1` requests). `enqueue`
 * de-dupes domains against whatever is already queued/in-flight, skips any
 * domain whose stored checked_at is newer than `maxAgeDays`, adds the rest
 * to the queue, and (re)starts a background drain if one is not already
 * running. The drain probes the whole current queue snapshot through
 * refreshSiteEvidence with concurrency 8 / spacingMs 0 / budget = batch
 * size, looping until the queue is empty (new enqueue calls made mid-drain
 * are picked up by the next loop iteration). Never throws.
 */
/**
 * Parses DOMAINSCOUT_SITE_PROBE_CONCURRENCY (default: process.env) into an
 * integer clamped to [1, 64]. Returns null when unset, non-integer, or out
 * of range so callers fall back to their own default instead of silently
 * accepting a bad value.
 */
function resolveQueueConcurrencyFromEnv(raw = process.env[QUEUE_CONCURRENCY_ENV_VAR]) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < QUEUE_CONCURRENCY_MIN || n > QUEUE_CONCURRENCY_MAX) return null;
  return n;
}

/**
 * Runs classifySite in a child process (own event loop, own DNS thread pool). Returns { classify(domain), close() }.
 * The worker is started on first use and started again if it dies; checks in
 * flight when it dies reject, and the caller keeps the stored row.
 */
function createSiteProbeWorker(opts = {}) {
  const { fork } = require('node:child_process');
  const file = opts.file || require('node:path').join(__dirname, 'site-evidence-worker.js');
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 150000;
  let worker = null;
  let nextId = 1;
  const waiting = new Map();
  const failAll = (reason) => {
    for (const [, entry] of waiting) { clearTimeout(entry.timer); entry.reject(new Error(reason)); }
    waiting.clear();
  };
  function ensure() {
    if (worker) return worker;
    const started = fork(file, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    started.unref();
    started.channel?.unref?.();
    started.on('message', (message) => {
      const entry = waiting.get(message && message.id);
      if (!entry) return;
      waiting.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.result);
    });
    const gone = (reason) => { if (worker === started) worker = null; failAll(reason); };
    started.on('error', (error) => gone(`site probe worker error: ${error.message}`));
    started.on('exit', () => gone('site probe worker exited'));
    worker = started;
    return worker;
  }
  function classify(domain) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error('site probe timed out in worker')); }, timeoutMs);
      timer.unref?.();
      waiting.set(id, { resolve, reject, timer });
      try { ensure().send({ id, domain }); }
      catch (error) { waiting.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  async function close() {
    const current = worker;
    worker = null;
    failAll('site probe worker closed');
    if (current) current.kill();
  }
  return { classify, close };
}

// Names read per pass of the queue: a newly asked name waits for at most this many, not for the whole backlog.
const QUEUE_SLICE = 48;

function createProbeQueue(db, opts = {}) {
  const concurrency = Number.isFinite(opts.concurrency) && opts.concurrency > 0
    ? Math.floor(opts.concurrency)
    : (resolveQueueConcurrencyFromEnv() ?? DEFAULT_QUEUE_CONCURRENCY);
  const spacingMs = Number.isFinite(opts.spacingMs) && opts.spacingMs >= 0 ? opts.spacingMs : DEFAULT_QUEUE_SPACING_MS;
  const inspectOpt = opts.inspect;
  // Production reads sites in a child process; a caller that injects its own reader (tests) stays in-thread.
  const probeWorker = inspectOpt || opts.classify ? null : createSiteProbeWorker();
  const classifyOpt = opts.classify || (probeWorker ? probeWorker.classify : undefined);
  const queued = new Set();
  let drainPromise = null;

  async function drainLoop() {
    while (queued.size) {
      // Newest asks first: Set order is insertion order, so take from the end.
      const batch = Array.from(queued).slice(-QUEUE_SLICE);
      try {
        await refreshSiteEvidence(db, batch, {
          budget: batch.length,
          concurrency,
          spacingMs,
          maxAgeDays: 0,
          inspect: inspectOpt,
          classify: classifyOpt,
        });
      } catch (err) {
        console.warn(`[SiteEvidence] probe queue refresh failed: ${err.message}`);
      }
      for (const domain of batch) queued.delete(domain);
    }
  }

  function ensureDraining() {
    if (!drainPromise) {
      drainPromise = drainLoop()
        .catch((err) => {
          console.warn(`[SiteEvidence] probe queue drain failed: ${err.message}`);
        })
        .finally(() => {
          drainPromise = null;
        });
    }
    return drainPromise;
  }

  function enqueue(domains, enqueueOpts = {}) {
    const maxAgeDays = Number.isFinite(enqueueOpts.maxAgeDays) && enqueueOpts.maxAgeDays >= 0 ? enqueueOpts.maxAgeDays : DEFAULT_MAX_AGE_DAYS;
    let queuedCount = 0;
    try {
      ensureSiteEvidenceSchema(db);
      const uniqueDomains = [...new Set((domains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))];
      if (uniqueDomains.length) {
        const cutoff = new Date(Date.now() - maxAgeDays * DAY_MS).toISOString();
        const placeholders = uniqueDomains.map(() => '?').join(',');
        const rows = db.prepare(`SELECT domain, checked_at FROM site_evidence WHERE domain IN (${placeholders})`).all(...uniqueDomains);
        const checkedAtByDomain = new Map(rows.map((row) => [row.domain, row.checked_at || null]));
        for (const domain of uniqueDomains) {
          const checkedAt = checkedAtByDomain.get(domain);
          const isFresh = !!checkedAt && checkedAt >= cutoff;
          if (isFresh) continue;
          if (queued.has(domain)) continue;
          queued.add(domain);
          queuedCount += 1;
        }
      }
    } catch (err) {
      console.warn(`[SiteEvidence] probe queue enqueue failed: ${err.message}`);
    }
    if (queued.size) ensureDraining();
    return { queued: queuedCount, pending: queued.size };
  }

  function pending() {
    return queued.size;
  }

  function drain() {
    return ensureDraining() || Promise.resolve();
  }

  return { enqueue, pending, drain };
}

/** {known, built, rate} over `domains` from stored evidence. Never throws. */
function builtRate(db, domains) {
  try {
    ensureSiteEvidenceSchema(db);
    const uniqueDomains = [...new Set((domains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))];
    if (!uniqueDomains.length) return { known: 0, built: 0, rate: null };
    const placeholders = uniqueDomains.map(() => '?').join(',');
    const rows = db.prepare(`SELECT status FROM site_evidence WHERE domain IN (${placeholders})`).all(...uniqueDomains);
    const known = rows.length;
    const built = rows.filter((row) => row.status === 'built').length;
    return { known, built, rate: known > 0 ? built / known : null };
  } catch (err) {
    console.warn(`[SiteEvidence] builtRate failed: ${err.message}`);
    return { known: 0, built: 0, rate: null };
  }
}

/**
 * Cheap SQL sample of recent .com NRDs matching `pattern` (SQL LIKE against
 * base_name) from zone_daily_new_names, most recent first, deduped, capped
 * at `limit`. Never throws.
 */
function sampleThemeRegistrations(zoneDb, opts = {}) {
  try {
    const pattern = opts.pattern;
    if (!pattern) return [];
    const days = Number.isFinite(opts.days) && opts.days > 0 ? Math.floor(opts.days) : DEFAULT_SAMPLE_DAYS;
    const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_SAMPLE_LIMIT;

    const maxDayRow = zoneDb.prepare("SELECT MAX(report_date) AS day FROM zone_daily_new_names WHERE tld = 'com'").get();
    const endDay = (maxDayRow && maxDayRow.day) || new Date().toISOString().slice(0, 10);
    const startDay = new Date(new Date(`${endDay}T00:00:00.000Z`).getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10);

    // Bound the SQL scan/sort so dense themes don't materialize and sort tens of
    // thousands of 30-day rows just to sample a handful of unique domains.
    const sqlLimit = Math.max(limit * 4, limit + 50);
    const rows = zoneDb.prepare(`
      SELECT base_name, report_date
      FROM zone_daily_new_names
      WHERE tld = 'com' AND report_date >= ? AND report_date <= ? AND base_name LIKE ?
      ORDER BY report_date DESC
      LIMIT ?
    `).all(startDay, endDay, pattern, sqlLimit);

    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const domain = `${row.base_name}.com`;
      if (seen.has(domain)) continue;
      seen.add(domain);
      out.push(domain);
      if (out.length >= limit) break;
    }
    return out;
  } catch (err) {
    console.warn(`[SiteEvidence] sampleThemeRegistrations failed: ${err.message}`);
    return [];
  }
}

/**
 * Never-throw theme demand signal: samples recent theme registrations via
 * sampleThemeRegistrations, refreshes their site_evidence, and returns the
 * built rate plus a handful of built examples with titles.
 */
async function themeBuiltSignal(db, zoneDb, opts = {}) {
  const empty = { sampled: 0, known: 0, built: 0, rate: null, examples: [] };
  try {
    const sample = sampleThemeRegistrations(zoneDb, { pattern: opts.pattern, days: opts.days, limit: opts.limit });
    if (!sample.length) return empty;
    await refreshSiteEvidence(db, sample, { budget: opts.budget, inspect: opts.inspect });
    const rate = builtRate(db, sample);
    let examples = [];
    try {
      const placeholders = sample.map(() => '?').join(',');
      const rows = db.prepare(`SELECT domain, title FROM site_evidence WHERE status = 'built' AND domain IN (${placeholders}) LIMIT 8`).all(...sample);
      examples = rows.map((row) => ({ domain: row.domain, title: row.title || null }));
    } catch (err) {
      console.warn(`[SiteEvidence] themeBuiltSignal examples failed: ${err.message}`);
    }
    return { sampled: sample.length, known: rate.known, built: rate.built, rate: rate.rate, examples };
  } catch (err) {
    console.warn(`[SiteEvidence] themeBuiltSignal failed: ${err.message}`);
    return empty;
  }
}

module.exports = {
  ensureSiteEvidenceSchema,
  classifySite,
  refreshSiteEvidence,
  builtRate,
  sampleThemeRegistrations,
  themeBuiltSignal,
  createProbeQueue,
  createSiteProbeWorker,
  resolveQueueConcurrencyFromEnv,
};
