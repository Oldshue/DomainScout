'use strict';

// Listing sweep, remote workers: the two token-protected endpoints a machine
// outside the cloud uses to check names for the lane
// (bin/listing-sweep-worker.mjs).
//
// The parking front limits each source address (2026-12-01: about 16-21,000
// names a minute from production, about 89,000 from one home connection), so a
// pass is as fast as the number of addresses reading it. The cloud stays the
// system of record and keeps sweeping by itself; a remote worker only adds
// capacity:
//   POST /api/sale-watch/listing-sweep/lease    { worker, count, concurrency? }
//     the next batch of the pass (a lease). The shared cursor moves past it at
//     once, so the in-cloud sweep and every worker read different names.
//   POST /api/sale-watch/listing-sweep/results  { worker, leaseId, results: [{ domain, state, code }], control?, claim?, concurrency? }
//     what the worker read, saved by the same function the in-cloud sweep uses
//     (sale-watch-listing-sweep.js applyListingResults). `claim` asks for the
//     next lease in the same request.
// A lease never reported is dropped after DEFAULTS.leaseTtlMs and its names
// are read on the next pass: nothing here ever waits for a worker.
//
// Both answer from a short-lived child process (db-jobs
// 'sale-watch-listing-remote'): no statement on sale_watch.db runs on the
// server's main thread, and the child waits out a busy database.

const sweep = require('./sale-watch-listing-sweep');

const LEASE_PATH = '/api/sale-watch/listing-sweep/lease';
const RESULTS_PATH = '/api/sale-watch/listing-sweep/results';
// The results body is larger than the default JSON limit: these paths parse their own body, after auth.
const LISTING_REMOTE_BODY_PATHS = Object.freeze([LEASE_PATH, RESULTS_PATH]);
const BODY_LIMIT = '4mb';
const WORKER_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

function workerName(value) {
  const name = String(value || '').trim().toLowerCase();
  return WORKER_RE.test(name) && name !== sweep.CLOUD_WORKER ? name : null;
}

/** One exchange with the pass, for the child job: save a report, hand out a lease, or both. */
function remoteExchange(db, request = {}) {
  const out = {};
  const common = { worker: request.worker, concurrency: request.concurrency };
  if (request.report) out.report = sweep.applyListingResults(db, { ...common, leaseId: request.report.leaseId, results: request.report.results, control: request.report.control });
  if (request.claim) out.lease = sweep.claimListingBatch(db, { ...common, count: request.claim });
  return out;
}

/**
 * Registers the two routes.
 *   runJob(request) -> { ok, result | error }   runs remoteExchange off the main thread
 *   ready()         -> throws while sale_watch.db is not ready for writes (boot schema check)
 *   enabled         false on a deployment without the lane
 */
function registerListingSweepRemoteRoutes(app, { runJob, ready = () => {}, enabled = true, parseBody, maxInFlight = 6 } = {}) {
  let inFlight = 0;
  const later = (res, status, error, seconds, extra = {}) => res.status(status).set('Retry-After', String(seconds)).json({ error, retryAfterMs: seconds * 1000, ...extra });
  const exchange = async (res, request, shape) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return later(res, 503, 'listing sweep is not enabled on this deployment', 600);
    try { ready(); } catch (error) { return later(res, 503, 'sale_watch.db is not ready yet (boot schema check)', 60, { detail: String((error && error.message) || error).slice(0, 200) }); }
    // Each exchange is a child process: a few at a time, the rest are asked to come back.
    if (inFlight >= maxInFlight) return later(res, 429, 'too many exchanges in flight', 2);
    inFlight += 1;
    let done;
    try { done = await runJob(request); } catch (error) { done = { ok: false, error: String((error && error.message) || error) }; } finally { inFlight -= 1; }
    if (!done || !done.ok) return later(res, 503, 'exchange failed', 15, { detail: String((done && done.error) || 'no result').slice(0, 200) });
    return shape(done.result || {});
  };
  const count = value => Math.max(1, Math.min(sweep.DEFAULTS.maxLease, Math.floor(Number(value)) || sweep.DEFAULTS.batch));
  const concurrency = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.min(65535, Math.floor(Number(value))) : undefined);

  app.post(LEASE_PATH, parseBody, async (req, res) => {
    const body = req.body || {};
    const worker = workerName(body.worker);
    if (!worker) return res.status(400).json({ error: 'worker: 1-48 characters of a-z, 0-9, dot, dash, underscore' });
    return exchange(res, { worker, claim: count(body.count), concurrency: concurrency(body.concurrency) }, result => res.json({ lease: result.lease || null }));
  });

  app.post(RESULTS_PATH, parseBody, async (req, res) => {
    const body = req.body || {};
    const worker = workerName(body.worker);
    if (!worker) return res.status(400).json({ error: 'worker: 1-48 characters of a-z, 0-9, dot, dash, underscore' });
    const leaseId = Number(body.leaseId);
    if (!Number.isSafeInteger(leaseId) || leaseId <= 0) return res.status(400).json({ error: 'leaseId: the id the lease was handed out with' });
    if (!Array.isArray(body.results) || body.results.length > sweep.DEFAULTS.maxLease) return res.status(400).json({ error: `results: an array of at most ${sweep.DEFAULTS.maxLease} { domain, state, code }` });
    const entry = r => ({ domain: r.domain, state: typeof r.state === 'string' ? r.state.slice(0, 16) : 'unknown', code: typeof r.code === 'string' && r.code ? r.code.slice(0, 64) : null });
    const results = [];
    for (const r of body.results) {
      if (!r || typeof r.domain !== 'string' || r.domain.length > 253) return res.status(400).json({ error: 'results: every entry needs a domain' });
      results.push(entry(r));
    }
    // The worker's reads of the control names its lease carried (names stored as listed): how a report from
    // an address the front answers "not listed" for everything is recognised and refused.
    const control = (Array.isArray(body.control) ? body.control.slice(0, 64) : []).filter(r => r && typeof r.domain === 'string' && r.domain.length <= 253).map(entry);
    const request = { worker, report: { leaseId, results, control }, concurrency: concurrency(body.concurrency) };
    if (body.claim) request.claim = count(body.claim);
    return exchange(res, request, result => {
      const report = result.report || { ok: false, error: 'no report' };
      // Results for a lease this worker does not hold are refused; the next lease, when asked for, still comes.
      return res.status(report.ok ? 200 : 409).json({ report, ...(request.claim ? { lease: result.lease || null } : {}), ...(report.ok ? {} : { error: report.error }) });
    });
  });
}

module.exports = { LEASE_PATH, RESULTS_PATH, LISTING_REMOTE_BODY_PATHS, BODY_LIMIT, workerName, remoteExchange, registerListingSweepRemoteRoutes };
