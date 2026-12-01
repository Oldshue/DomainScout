#!/usr/bin/env node
// Listing sweep remote worker: checks names for the cloud's Sale Watch listing
// sweep from this machine's address (server/sale-watch-listing-remote.js).
//
// The parking front limits each source address, so the pass goes as fast as
// the number of addresses reading it. This worker loops: take a batch of the
// pass from the cloud (a lease), read each name's /lander redirect with the
// lane's own client (createLanderClient: its own connection count, eased when
// the front refuses and recovered when it is clean), report what it read. The
// cloud saves it; there is no database here. The cloud never waits on this
// worker: a batch it does not report is read on the next pass.
//
//   DOMAINSCOUT_URL, DOMAINSCOUT_TOKEN   the deployment and its agent token
//   LISTING_WORKER_NAME                  shown in the lane's status (default: this host's name)
//   LISTING_WORKER_CONCURRENCY           connections to the front (default 256; the front caps one address at
//                                        about 370 and starts resetting new ones near 340, measured 2026-12-01)
//   LISTING_WORKER_BATCH                 names per lease (default: about four seconds of work)
//   LISTING_WORKER_MAX_RUN_MS            exit cleanly after this long, so a supervisor can update the code (default: never)

import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sweep = require('../server/sale-watch-listing-sweep.js');

const LEASE_PATH = '/api/sale-watch/listing-sweep/lease';
const RESULTS_PATH = '/api/sale-watch/listing-sweep/results';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function workerConfig(env = process.env) {
  const number = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : fallback);
  return {
    url: String(env.DOMAINSCOUT_URL || '').replace(/\/+$/, ''),
    token: String(env.DOMAINSCOUT_TOKEN || ''),
    name: String(env.LISTING_WORKER_NAME || os.hostname().split('.')[0] || 'worker').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 48) || 'worker',
    concurrency: number(env.LISTING_WORKER_CONCURRENCY, 256),
    batch: number(env.LISTING_WORKER_BATCH, 0),
    maxRunMs: number(env.LISTING_WORKER_MAX_RUN_MS, 0),
  };
}

/**
 * Runs the worker until `signal` aborts or maxRunMs passes.
 * deps (all optional, for tests): fetch, client, sleep, clock, log.
 * Returns the run's totals.
 */
export async function runWorker(config, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const sleep = deps.sleep || wait;
  const clock = deps.clock || Date.now;
  const log = deps.log || (line => console.log(`${new Date().toISOString()} ${line}`));
  const signal = deps.signal || { aborted: false };
  const leaseMaxAgeMs = sweep.DEFAULTS.leaseTtlMs - 45000; // a lease this old is dropped by the cloud before a report could land
  const totals = { leases: 0, names: 0, readable: 0, reported: 0, refusedReports: 0, blockedBatches: 0, errors: 0 };
  const started = clock();
  const stopping = () => signal.aborted || (config.maxRunMs && clock() - started >= config.maxRunMs);

  let client = deps.client || null;
  const freshClient = () => {
    const from = client ? client.concurrency : undefined;
    if (client && !deps.client) client.close();
    if (!deps.client) client = sweep.createLanderClient({ concurrency: config.concurrency, startConcurrency: from });
  };

  // One exchange with the cloud. Answers { status, body } or { status: 0, error }.
  const exchanges = { n: 0, ms: 0, max: 0 }; // how long the cloud took to answer, this minute
  const timed = async (path, body) => {
    const from = clock();
    const answer = await send(path, body);
    const took = clock() - from;
    exchanges.n += 1; exchanges.ms += took; exchanges.max = Math.max(exchanges.max, took);
    return answer;
  };
  const send = async (path, body) => {
    try {
      const res = await fetchFn(`${config.url}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DomainScout-Token': config.token, 'User-Agent': 'DomainScout-listing-worker/1.0' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(200000),
      });
      let parsed = null;
      try { parsed = await res.json(); } catch (_) { parsed = null; }
      return { status: res.status, body: parsed || {} };
    } catch (error) {
      return { status: 0, body: {}, error: String((error && (error.cause && error.cause.code || error.message)) || error) };
    }
  };

  // Leases waiting to be read, and the exchanges that will bring more. Two are kept ahead so the
  // connections to the front never wait on the cloud.
  const queue = [];
  let claiming = 0;
  let reports = new Set();
  let holdUntil = 0; // no claim before this (the cloud asked for a pause, or has nothing to hand out)
  let failures = 0;
  let batch = config.batch || 2000;
  const hold = (ms, why) => { holdUntil = Math.max(holdUntil, clock() + ms); if (why) log(why); };
  const backoff = (answer, what) => {
    failures += 1;
    totals.errors += 1;
    // The cloud restarting, or busy: come back when it says, else after 2 s, 4 s, ... up to a minute.
    const ms = Math.max(Number(answer.body && answer.body.retryAfterMs) || 0, answer.status === 429 ? 0 : Math.min(60000, 2000 * 2 ** Math.min(5, failures - 1)));
    hold(ms, `${what}: ${answer.status || answer.error}${answer.body && answer.body.error ? ` (${answer.body.error})` : ''}; next try in ${Math.round(ms / 1000)} s`);
  };
  const takeLease = lease => {
    if (!lease) return;
    if (lease.leaseId && Array.isArray(lease.names) && lease.names.length) { queue.push({ id: lease.leaseId, names: lease.names, at: clock() }); totals.leases += 1; return; }
    if (lease.idle) hold(lease.idle === 'no-universe' ? 5 * 60000 : 30000, `nothing to hand out (${lease.idle})`);
    else if (lease.draining) hold(1000); // every name of the pass is handed out; it closes once the last reports land
    else if (lease.passCompleted) log(`pass completed: ${JSON.stringify(lease.lastPass || {})}`);
  };
  const claim = async () => {
    claiming += 1;
    try {
      const answer = await timed(LEASE_PATH, { worker: config.name, count: batch, concurrency: client ? client.concurrency : config.concurrency });
      if (answer.status === 200) { failures = 0; takeLease(answer.body.lease); } else backoff(answer, 'lease');
    } finally { claiming -= 1; }
  };
  const report = async (lease, results) => {
    claiming += 1;
    let counted = true;
    const settleClaim = () => { if (counted) { counted = false; claiming -= 1; } };
    try {
      for (;;) {
        const wantMore = !stopping() && clock() >= holdUntil;
        const answer = await timed(RESULTS_PATH, { worker: config.name, leaseId: lease.id, results, concurrency: client.concurrency, ...(wantMore ? { claim: batch } : {}) });
        if (answer.status === 200 || answer.status === 409) {
          failures = 0;
          if (answer.status === 200 && !(answer.body.report && answer.body.report.blocked)) totals.reported += Number(answer.body.report && answer.body.report.accepted) || 0; else totals.refusedReports += 1;
          takeLease(answer.body.lease);
          return (answer.body.report) || {};
        }
        backoff(answer, 'report');
        if (answer.status === 400 || answer.status === 401 || holdUntil - lease.at > leaseMaxAgeMs) { totals.refusedReports += 1; return {}; }
        settleClaim(); // while this report waits, the main loop is free to claim
        await sleep(Math.max(0, holdUntil - clock()));
      }
    } finally { settleClaim(); }
  };

  // The checks: a standing pool, as many names in flight as the client holds connections. Two leases
  // are in the pool at a time, so the connections never wait for the slowest names of one lease.
  const pool = sweep.createCheckPool(() => client);
  let inPool = 0;
  let pausedUntil = 0; // after a blocked lease, nothing new is read before this
  let blockedRun = 0;
  let refreshDue = false;
  let windowAt = clock();
  let windowNames = 0;
  let windowIdleMs = 0; // time the connections stood idle waiting for the cloud to hand out names
  let windowKinds = {}; // what the unreadable answers were (a status, or a connection error)
  let rateAt = clock();
  let rateDone = 0;
  const rates = [];
  let connections = 0;
  const read = lease => {
    inPool += 1;
    pool.add(lease.names).then(({ results, unreadable }) => {
      inPool -= 1;
      totals.names += lease.names.length;
      totals.readable += lease.names.length - unreadable;
      windowNames += lease.names.length - unreadable;
      if (unreadable) for (const r of results) if (!r || !r.code) { const k = (r && (r.error || r.status)) || 'none'; windowKinds[k] = (windowKinds[k] || 0) + 1; }
      const sending = report(lease, lease.names.map((domain, i) => ({ domain, state: results[i] ? results[i].state : 'unknown', code: results[i] ? results[i].code : null })));
      reports.add(sending);
      sending.finally(() => reports.delete(sending));
      if (lease.names.length >= sweep.DEFAULTS.blockedMinBatch && unreadable / lease.names.length > sweep.DEFAULTS.blockedShare) {
        // The front is refusing this address: half the connections and a growing pause. Leases already
        // taken are read after the pause if they are still young enough to report.
        blockedRun += 1;
        totals.blockedBatches += 1;
        const statuses = {};
        for (const r of results) { const k = (r && (r.error || r.status)) || 'none'; statuses[k] = (statuses[k] || 0) + 1; }
        const pause = Math.min(10 * 60000, 2000 * 2 ** (blockedRun - 1));
        client.halve();
        refreshDue = true;
        pausedUntil = clock() + pause;
        log(`blocked lease (${unreadable}/${lease.names.length} unreadable, ${JSON.stringify(statuses)}): ${client.concurrency} connections, pause ${Math.round(pause / 1000)} s`);
      } else blockedRun = 0;
    });
  };
  freshClient();
  log(`worker ${config.name}: ${config.url}, ${config.concurrency} connections`);
  for (;;) {
    const stop = stopping();
    // Keep names ahead of the connections: two leases being read and one waiting. A worker told to stop
    // takes no more and reads what it already holds, so a planned restart leaves no names to the next pass.
    while (!stop && queue.length + inPool + claiming < 3 && reports.size < 4 && clock() >= holdUntil) claim();
    if (stop && clock() < pausedUntil) queue.length = 0;
    while (queue.length && inPool < 2 && clock() >= pausedUntil) {
      const lease = queue.shift();
      if (clock() - lease.at > leaseMaxAgeMs) continue;
      // The front is found from names of the pass, and looked up again after a blocked lease. (Never on a
      // clock: the front closes idle connections within seconds, and opening them again takes 20 s.)
      if (!inPool && refreshDue) { refreshDue = false; freshClient(); }
      if (!(await client.ensureFront(lease.names))) {
        if (stop) { queue.length = 0; break; }
        hold(60000, 'parking front not reachable from here; next try in 60 s');
        queue.unshift(lease);
        pausedUntil = clock() + 60000;
        if (!inPool) freshClient();
        break;
      }
      read(lease);
    }
    if (stop && !queue.length && !inPool && !claiming) break;
    const tickFrom = clock();
    await sleep(25);
    if (!inPool) windowIdleMs += clock() - tickFrom;
    // The client eased off (the front refused new connections): say so when it happens.
    if (client.concurrency < connections) log(`front refused connections: ${connections} -> ${client.concurrency} connections (${JSON.stringify(windowKinds)} unreadable so far this minute)`);
    connections = client.concurrency;
    // About four seconds of work per lease, at the rate of the last few seconds.
    if (clock() - rateAt >= 3000) {
      // The best of the last few windows: a window spent waiting for names says nothing about the front.
      rates.push((pool.done - rateDone) / ((clock() - rateAt) / 1000));
      while (rates.length > 5) rates.shift();
      if (!config.batch) batch = Math.max(2000, Math.min(10000, Math.round((Math.max(...rates) * 4) / 500) * 500));
      rateAt = clock();
      rateDone = pool.done;
    }
    if (clock() - windowAt >= 60000) {
      const held = client.stats || {};
      log(`${Math.round(windowNames / ((clock() - windowAt) / 60000))} names/min, ${client.concurrency} connections (${held.connections == null ? '?' : held.connections} open, ${held.opening || 0} waiting to open), lease ${batch}, ${queue.length} queued, ${reports.size} reports in flight, idle ${Math.round(windowIdleMs / 1000)} s waiting for names, ${exchanges.n} exchanges avg ${exchanges.n ? Math.round(exchanges.ms / exchanges.n) : 0} ms max ${exchanges.max} ms, unreadable ${JSON.stringify(windowKinds)}, totals ${JSON.stringify(totals)}`);
      windowAt = clock();
      windowNames = 0;
      windowIdleMs = 0;
      windowKinds = {};
      exchanges.n = 0; exchanges.ms = 0; exchanges.max = 0;
    }
  }
  await Promise.race([Promise.allSettled([...reports]), sleep(20000)]);
  if (client && !deps.client) client.close();
  log(`worker ${config.name} stopping: ${JSON.stringify(totals)}`);
  return totals;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = workerConfig();
  if (!config.url || config.token.length < 16) { console.error('DOMAINSCOUT_URL and DOMAINSCOUT_TOKEN are required'); process.exit(2); }
  const signal = { aborted: false };
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => { signal.aborted = true; });
  runWorker(config, { signal }).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
}
