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
// How fast. The front has two limits per source address. It resets new
// connections above about 370. And an address that reads too fast is not
// refused: it is answered "not listed" for every name (2026-12-02: within two
// minutes at about 100,000 names a minute; the answers came back true four
// minutes after the reading stopped). So every lease carries control names,
// names the cloud holds as listed, read with the lease. When most of them come
// back "not listed" the lease is degraded: nothing of it is believed, the
// worker stops for a while, and it comes back slower. The rate is found, not
// set: the worker starts at LISTING_WORKER_START connections, adds a few every
// few clean minutes, and after a degraded lease never goes back above three
// quarters of the level that caused it (for six hours).
//
//   DOMAINSCOUT_URL, DOMAINSCOUT_TOKEN   the deployment and its agent token
//   LISTING_WORKER_NAME                  shown in the lane's status (default: this host's name)
//   LISTING_WORKER_CONCURRENCY           connections to the front (default 256; the front caps one address at
//                                        about 370 and starts resetting new ones near 340, measured 2026-12-01)
//   LISTING_WORKER_START                 connections to begin with (default 48, about what production's own address holds)
//   LISTING_WORKER_STATE                 a small file where the level found is kept across restarts (default: none)
//   LISTING_WORKER_BATCH                 names per lease (default: about four seconds of work)
//   LISTING_WORKER_MAX_RUN_MS            exit cleanly after this long, so a supervisor can update the code (default: never)

import os from 'node:os';
import fs from 'node:fs';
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
    start: number(env.LISTING_WORKER_START, 48),
    stateFile: String(env.LISTING_WORKER_STATE || ''),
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
  const totals = { leases: 0, names: 0, readable: 0, reported: 0, refusedReports: 0, blockedBatches: 0, degradedLeases: 0, errors: 0 };
  const started = clock();
  const stopping = () => signal.aborted || (config.maxRunMs && clock() - started >= config.maxRunMs);

  let client = deps.client || null;
  let applyLevelLater = null;
  const freshClient = () => {
    const from = client ? client.concurrency : undefined;
    if (client && !deps.client) client.close();
    if (!deps.client) client = sweep.createLanderClient({ concurrency: config.concurrency, startConcurrency: from });
    if (applyLevelLater) applyLevelLater();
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
    if (lease.leaseId && Array.isArray(lease.names) && lease.names.length) { queue.push({ id: lease.leaseId, names: lease.names, control: Array.isArray(lease.control) ? lease.control.slice(0, 64) : [], at: clock() }); totals.leases += 1; return; }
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
  const report = async (lease, results, control) => {
    claiming += 1;
    let counted = true;
    const settleClaim = () => { if (counted) { counted = false; claiming -= 1; } };
    try {
      for (;;) {
        const wantMore = !stopping() && clock() >= holdUntil && clock() >= pausedUntil;
        const answer = await timed(RESULTS_PATH, { worker: config.name, leaseId: lease.id, results, control, concurrency: client.concurrency, ...(wantMore ? { claim: batch } : {}) });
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
  // The level: how many connections the worker reads with. It starts low and is raised a little after
  // every few clean minutes; a degraded lease halves it and caps it below what caused the degradation.
  const STEP = 16;
  const STEP_EVERY_MS = 3 * 60000;
  const CEILING_HOLD_MS = 6 * 3600000;
  const saved = (() => { try { return config.stateFile ? JSON.parse(fs.readFileSync(config.stateFile, 'utf8')) : {}; } catch (_) { return {}; } })();
  const floor = Math.min(8, config.concurrency);
  let ceiling = Number(saved.ceiling) > 0 && clock() - (Date.parse(saved.ceilingAt) || 0) < CEILING_HOLD_MS ? Math.min(config.concurrency, Number(saved.ceiling)) : config.concurrency;
  let ceilingAt = ceiling < config.concurrency ? Date.parse(saved.ceilingAt) : 0;
  let level = Math.max(floor, Math.min(ceiling, Number(saved.level) > 0 ? Number(saved.level) : (config.start || config.concurrency)));
  let cleanSince = clock();
  let cleanDone = 0;
  let degradedRun = 0;
  let degradedUntil = 0;
  const keep = () => { if (config.stateFile) { try { fs.writeFileSync(config.stateFile, JSON.stringify({ level, ceiling, ceilingAt: ceilingAt ? new Date(ceilingAt).toISOString() : null, at: new Date(clock()).toISOString() })); } catch (_) { /* advisory */ } } };
  const applyLevel = () => { if (client && client.limit) client.limit(level); };
  applyLevelLater = applyLevel;
  const isUnlisted = r => r && r.state === 'unlisted';
  const isReadable = r => r && r.state && r.state !== 'unknown';
  const read = lease => {
    inPool += 1;
    const control = lease.control || [];
    pool.add([...lease.names, ...control]).then(read => {
      inPool -= 1;
      const results = read.results.slice(0, lease.names.length);
      const controlResults = read.results.slice(lease.names.length);
      const unreadable = results.filter(r => !r || (r.state === 'unknown' && !r.code)).length;
      const answer = (domain, r) => ({ domain, state: r ? r.state : 'unknown', code: r ? r.code : null });
      // Degraded: the control names (listed, as far as the cloud knows) mostly read "not listed"; with no
      // usable control, nearly everything in the lease does.
      const controlRead = controlResults.filter(isReadable).length;
      const readable = results.filter(isReadable).length;
      const controlUnlisted = controlResults.filter(isUnlisted).length;
      const degraded = controlRead >= sweep.DEFAULTS.controlMin
        ? controlUnlisted >= sweep.DEFAULTS.controlUnlisted && controlUnlisted / controlRead > sweep.DEFAULTS.controlShare
        : readable >= sweep.DEFAULTS.degradedMinBatch && results.filter(isUnlisted).length / readable > sweep.DEFAULTS.degradedShare;
      totals.names += lease.names.length;
      if (!degraded) { totals.readable += lease.names.length - unreadable; windowNames += lease.names.length - unreadable; }
      if (unreadable) for (const r of results) if (!r || !r.code) { const k = (r && (r.error || r.status)) || 'none'; windowKinds[k] = (windowKinds[k] || 0) + 1; }
      // The report goes out either way: the cloud refuses a degraded one itself and shows this worker as degraded.
      const sending = report(lease, lease.names.map((domain, i) => answer(domain, results[i])), control.map((domain, i) => answer(domain, controlResults[i])));
      reports.add(sending);
      sending.finally(() => reports.delete(sending));
      if (degraded) {
        // The front is answering this address "not listed" for everything: stop, then come back slower.
        totals.degradedLeases += 1;
        queue.length = 0; // nothing read from this address is to be believed for now
        if (clock() < degradedUntil) return; // a lease read before the stop took effect: the same event
        degradedRun += 1;
        cleanSince = clock();
        cleanDone = pool.done;
        if (degradedRun === 1) {
          ceiling = Math.max(floor, Math.floor(level * 0.75));
          ceilingAt = clock();
          level = Math.max(floor, Math.floor(level / 2));
          applyLevel();
          keep();
        }
        const pause = Math.min(60 * 60000, 5 * 60000 * 2 ** (degradedRun - 1));
        degradedUntil = clock() + pause;
        pausedUntil = Math.max(pausedUntil, degradedUntil);
        log(`degraded lease (${controlUnlisted}/${controlRead} control names read "not listed"; ${results.filter(isUnlisted).length}/${readable} of the lease): level ${level}, not above ${ceiling} for 6 h, pause ${Math.round(pause / 60000)} min`);
        return;
      }
      if (lease.names.length >= sweep.DEFAULTS.blockedMinBatch && unreadable / lease.names.length > sweep.DEFAULTS.blockedShare) {
        // The front is refusing this address: half the connections and a growing pause. Leases already
        // taken are read after the pause if they are still young enough to report.
        blockedRun += 1;
        totals.blockedBatches += 1;
        cleanSince = clock();
        cleanDone = pool.done;
        const statuses = {};
        for (const r of results) { const k = (r && (r.error || r.status)) || 'none'; statuses[k] = (statuses[k] || 0) + 1; }
        const pause = Math.min(10 * 60000, 2000 * 2 ** (blockedRun - 1));
        client.halve();
        refreshDue = true;
        pausedUntil = clock() + pause;
        log(`blocked lease (${unreadable}/${lease.names.length} unreadable, ${JSON.stringify(statuses)}): ${client.concurrency} connections, pause ${Math.round(pause / 1000)} s`);
      } else { blockedRun = 0; degradedRun = 0; }
    });
  };
  freshClient();
  applyLevel();
  log(`worker ${config.name}: ${config.url}, level ${level} of at most ${Math.min(ceiling, config.concurrency)} connections`);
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
    // A few clean minutes at this level: a little more. (After six hours the level that degraded may be tried again.)
    if (ceilingAt && clock() - ceilingAt >= CEILING_HOLD_MS) { ceiling = config.concurrency; ceilingAt = 0; keep(); }
    // Only minutes in which the level was really used count: a worker waiting for names has tested nothing.
    if (clock() >= pausedUntil && clock() - cleanSince >= STEP_EVERY_MS && level < Math.min(ceiling, config.concurrency)) {
      if (pool.done - cleanDone >= level * 30) level = Math.min(ceiling, config.concurrency, level + STEP);
      cleanSince = clock();
      cleanDone = pool.done;
      if (client.limit && client.concurrency !== level) {
        applyLevel();
        keep();
        log(`clean for ${Math.round(STEP_EVERY_MS / 60000)} min: level ${level} of at most ${Math.min(ceiling, config.concurrency)}`);
      }
    }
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
      log(`${Math.round(windowNames / ((clock() - windowAt) / 60000))} names/min, level ${level}/${Math.min(ceiling, config.concurrency)}, ${client.concurrency} connections (${held.connections == null ? '?' : held.connections} open, ${held.opening || 0} waiting to open), lease ${batch}, ${queue.length} queued, ${reports.size} reports in flight, idle ${Math.round(windowIdleMs / 1000)} s waiting for names, ${exchanges.n} exchanges avg ${exchanges.n ? Math.round(exchanges.ms / exchanges.n) : 0} ms max ${exchanges.max} ms, unreadable ${JSON.stringify(windowKinds)}, totals ${JSON.stringify(totals)}`);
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
