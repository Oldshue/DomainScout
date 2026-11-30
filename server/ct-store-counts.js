'use strict';

/**
 * Row counts of the launch detector's store, taken on another thread.
 *
 * The detector does everything on one thread: tailing six certificate logs,
 * checking sites, writing its health record. Its health record used to count
 * every row of four tables each time it was written (every 15 seconds); on
 * the production store (millions of rows, file cache cold) one of those
 * counts held the thread for 160 seconds, every log read timed out behind
 * it, and the live feed went stale.
 *
 * The counts are for display. They are taken here, on a thread with its own
 * read-only connection, every `everyMs`, and handed to the detector, which
 * reports the last ones it was given with the time they were taken.
 */

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const DEFAULT_EVERY_MS = 30 * 60_000;
const SQL = `SELECT (SELECT COUNT(*) FROM recent) AS recent, (SELECT COUNT(*) FROM zone_data) AS zones,
  (SELECT COUNT(*) FROM first_seen) AS firstSeen, (SELECT COUNT(*) FROM emitted) AS emitted`;

function startStoreCounts({ file, everyMs = DEFAULT_EVERY_MS, firstDelayMs = 60_000, onCounts, onError = () => {} } = {}) {
  if (!file || file === ':memory:' || typeof onCounts !== 'function') return { stop() {} };
  const worker = new Worker(__filename, { workerData: { ctStoreCounts: true, file, everyMs, firstDelayMs } });
  worker.unref();
  worker.on('message', message => { if (message?.counts) onCounts(message.counts); else if (message?.error) onError(new Error(message.error)); });
  worker.on('error', onError);
  return { stop() { return worker.terminate(); } };
}

function countOnce(file) {
  const { openSqlite } = require('./ct-launches');
  const { db } = openSqlite(file, { readonly: true });
  try {
    const started = Date.now();
    const row = db.prepare(SQL).get();
    return { recent: Number(row.recent), zones: Number(row.zones), firstSeen: Number(row.firstSeen), emitted: Number(row.emitted), countedAt: new Date().toISOString(), countMs: Date.now() - started };
  } finally { try { db.close(); } catch { /* closing */ } }
}

if (!isMainThread && workerData && workerData.ctStoreCounts) {
  const run = () => {
    try { parentPort.postMessage({ counts: countOnce(workerData.file) }); }
    catch (error) { parentPort.postMessage({ error: String(error?.message || error) }); }
    setTimeout(run, workerData.everyMs);
  };
  setTimeout(run, workerData.firstDelayMs);
}

module.exports = { startStoreCounts, countOnce };
