'use strict';

// The zone release watch on its own thread.
//
// The lane reads every name that left a zone each day (hundreds of thousands
// of rows into a list keyed by name), keeps that list in order and writes the
// names it confirms. Done on the server's thread, reading one tape day held
// requests for 60 to 400 ms a few hundred times (measured on the 2026-11-05
// and 2026-12-13 tapes). Here the lane has a thread, an event loop and
// database connections of its own; the server's thread only starts it,
// restarts it if it dies, and keeps the health and counts it last reported.

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const REPORT_STALE_MS = 6 * 60000;

function normalizeTlds(tlds) {
  return (Array.isArray(tlds) ? tlds : String(tlds || '').split(','))
    .map(tld => String(tld || '').trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
}

/** Start the lane's thread. Returns { health, pending, stop }. */
function startZoneReleaseWatch({
  dataDir, universeDir, excludeTlds = [], env = process.env, log = console,
  tickMs = 60000, firstDelayMs = 120000, checkerModule = null, now = () => Date.now(),
  // Wait before starting a dead thread again: short after a long life, growing with repeated failures.
  restartDelayMs = (starts, livedMs) => (livedMs > 10 * 60000 ? 5000 : Math.min(5 * 60000, 5000 * 2 ** Math.min(6, starts))),
} = {}) {
  const state = { worker: null, report: null, reportAt: 0, startedAt: 0, starts: 0, lastExit: null, stopped: false, restartTimer: null };

  function spawn() {
    if (state.stopped) return;
    state.starts += 1;
    state.startedAt = now();
    const worker = new Worker(__filename, {
      workerData: { zoneReleaseWatch: true, dataDir, universeDir, excludeTlds: normalizeTlds(excludeTlds), tickMs, firstDelayMs, checkerModule },
      // The thread opens the main database for itself; the schema work is the server's.
      env: { ...env, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '1' },
      // The lane's memory has a ceiling of its own: past it only this thread
      // ends (and is started again below), never the server it runs in.
      resourceLimits: { maxOldGenerationSizeMb: Math.min(4096, Math.max(128, parseInt(env.DOMAINSCOUT_ZONE_RELEASE_HEAP_MB || '512', 10) || 512)) },
    });
    worker.unref();
    state.worker = worker;
    worker.on('message', (message) => {
      if (message?.report) { state.report = message.report; state.reportAt = now(); }
      else if (message?.log) log[message.level === 'error' ? 'error' : 'warn']?.(message.log);
    });
    worker.on('error', (error) => {
      state.lastExit = { at: new Date(now()).toISOString(), error: String(error?.message || error) };
      log.error?.(`[ZoneReleaseWatch] thread failed: ${state.lastExit.error}`);
    });
    worker.on('exit', (code) => {
      if (state.worker === worker) state.worker = null;
      if (state.stopped) return;
      state.lastExit = { ...(state.lastExit || {}), at: new Date(now()).toISOString(), code };
      // Never left down: started again after a pause that grows with repeated failures.
      const wait = restartDelayMs(state.starts, now() - state.startedAt);
      log.error?.(`[ZoneReleaseWatch] thread exited (code ${code}); starting it again in ${Math.round(wait / 1000)} s`);
      state.restartTimer = setTimeout(spawn, wait);
      state.restartTimer.unref?.();
    });
  }
  spawn();

  function health() {
    const nowMs = now();
    const base = state.report?.health || null;
    const thread = {
      running: Boolean(state.worker), starts: state.starts,
      lastReportAt: state.reportAt ? new Date(state.reportAt).toISOString() : null, lastExit: state.lastExit,
    };
    if (!base) {
      // Until the first report the lane says nothing either way; after that silence is a fault.
      const waited = nowMs - state.startedAt;
      const quiet = waited > firstDelayMs + REPORT_STALE_MS;
      return {
        ok: !quiet && Boolean(state.worker), source: 'Zone Release Watch', thread,
        reason: quiet ? 'the lane has not reported since it was started' : state.worker ? null : 'the lane thread is not running',
        starting: !quiet,
      };
    }
    const silent = nowMs - state.reportAt > REPORT_STALE_MS;
    return {
      ...base,
      ok: base.ok && !silent,
      reason: silent ? `the lane has not reported since ${thread.lastReportAt}` : base.reason,
      thread,
    };
  }

  /** Names of the given extensions (all when empty) still on the watch list, from the last report. */
  function pending(tlds = []) {
    const counts = state.report?.counts || null;
    if (!counts) return { awaitingCheck: null, notYetDue: null, asOf: null };
    const wanted = normalizeTlds(tlds);
    let awaitingCheck = 0;
    let notYetDue = 0;
    for (const tld of wanted.length ? wanted : Object.keys(counts)) {
      const entry = counts[tld];
      if (!entry) continue;
      awaitingCheck += entry[0];
      notYetDue += entry[1];
    }
    return { awaitingCheck, notYetDue, asOf: new Date(state.reportAt).toISOString() };
  }

  function stop() {
    state.stopped = true;
    if (state.restartTimer) clearTimeout(state.restartTimer);
    return state.worker ? state.worker.terminate() : Promise.resolve();
  }

  return { health, pending, stop };
}

if (!isMainThread && workerData && workerData.zoneReleaseWatch) {
  const send = (message) => { try { parentPort.postMessage(message); } catch (_) { /* the server is going away */ } };
  const log = {
    error: text => send({ log: text, level: 'error' }),
    warn: text => send({ log: text, level: 'warn' }),
  };
  try {
    const db = require('./db');
    // This lane waits briefly for the main database's write lock and otherwise
    // comes back later; it never queues behind other writers for long.
    db.pragma('busy_timeout = 3000');
    const enrichment = require('../enrichment');
    const check = workerData.checkerModule
      ? require(workerData.checkerModule)
      : domain => enrichment.checkRegistrationAvailability(domain);
    const watch = require('./zone-release-watch').createZoneReleaseWatch({
      db,
      dataDir: workerData.dataDir,
      universeDir: workerData.universeDir,
      dropUniverse: require('./drop-universe'),
      check,
      registryKeyForTld: workerData.checkerModule ? null : tld => enrichment.availabilityRegistryKey(tld),
      prepareRegistries: workerData.checkerModule ? async () => {} : () => enrichment.ensureRdapBootstrap(),
      computeQuality: require('./domain-quality').computeDomainQuality,
      excludeTlds: workerData.excludeTlds,
      log,
    });
    const report = () => {
      try { send({ report: { health: watch.computeHealth(), counts: watch.countsByTld() } }); }
      catch (error) { log.error(`[ZoneReleaseWatch] report failed: ${error.message}`); }
    };
    let busy = false;
    const run = () => {
      if (busy) return;
      busy = true;
      watch.tick()
        .catch(error => log.error(`[ZoneReleaseWatch] pass failed: ${error.message}`))
        .finally(() => { busy = false; report(); });
    };
    setTimeout(run, workerData.firstDelayMs);
    setInterval(run, workerData.tickMs);
    // Health is reported while a long pass runs, too.
    setInterval(report, 20000);
  } catch (error) {
    log.error(`[ZoneReleaseWatch] thread could not start: ${error.message}`);
    setTimeout(() => process.exit(1), 100);
  }
}

module.exports = { startZoneReleaseWatch };
