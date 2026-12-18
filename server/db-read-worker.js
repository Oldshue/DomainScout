// Off-main read-only SQLite worker.
//
// better-sqlite3 is SYNCHRONOUS, so a heavy query on the main thread freezes the whole
// event loop for its full duration — and the _expiring/_expired virtual streams, when
// sorted by anything other than the indexed fast-path (reverse direction, alt columns,
// deep pages), materialize + temp-sort the full ~540k-row union for ~6-10s. While that
// runs, EVERY other request (other users, agents, a trivial just-dropped switch) hangs
// behind it (measured: a 19ms query took 6177ms concurrently). This worker holds its own
// read-only connection to domains.db and runs those heavy queries off the main thread, so
// the event loop stays responsive. It runs the EXACT SAME SQL the main thread would have
// run (the caller passes the built statement + params), so results are byte-identical —
// no correctness risk, only a thread boundary. The main thread keeps the writable
// connection (and does the cheap page enrichment); this worker never writes.
//
// Protocol: when a request carries ackStart:true the worker first posts { id, started: true } so the
// parent pool (server/db-read-pool.js) knows exactly which request it is running. On a
// timeout only that request is charged; requests still queued behind it are
// re-dispatched to a replacement worker instead of being rejected.
// It runs either as a worker thread or, for lanes whose timed-out statements
// must be killable (server/db-read-process.js), as a forked child process
// speaking the same messages over IPC.
const threads = require('worker_threads');
const forked = !threads.parentPort && typeof process.send === 'function';
const parentPort = threads.parentPort || {
  postMessage: message => { try { process.send(message); } catch (_) { process.exit(0); } },
  on: (event, listener) => process.on(event, listener),
};
const workerData = forked ? JSON.parse(process.env.DOMAINSCOUT_DB_READ_WORKER_DATA || '{}') : threads.workerData;
// Parent gone: never linger holding a read snapshot.
if (forked) process.on('disconnect', () => process.exit(0));
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const db = new Database(workerData.dbPath, { readonly: true });
// A read-only connection can still wait on the writer's WAL checkpoint; give it room
// rather than erroring out (the main thread's fallback would just re-run it anyway).
try { db.pragma('busy_timeout = 15000'); } catch (_) { /* non-fatal */ }

// Keep ordinary catalog reads independent from the much larger analytical warehouse.
// The caller creates a dedicated lane for SQL that actually references `zi.*`; attaching
// it to every worker let one warehouse checkpoint or long query strand all later catalog
// reads behind the same synchronous worker queue.
if (workerData.attachZoneIndex === true) {
  try {
    const ziPath = path.join(path.dirname(workerData.dbPath), 'zone_index.db');
    if (fs.existsSync(ziPath)) db.exec(`ATTACH DATABASE '${ziPath}' AS zi`);
  } catch (_) { /* zi optional */ }
}

const reportCache=new Map();
parentPort.on('message', (msg) => {
  const { id, sql, params, operation, ackStart } = msg || {};
  // Start acknowledgements are opt-in so direct protocol consumers keep the
  // one-reply-per-request contract; the pool opts in to attribute timeouts.
  if (ackStart === true) parentPort.postMessage({ id, started: true });
  try {
    let rows;
    if(operation){
      const methods={'domainlab.insights':['./domainlab','computeDailyInsights'],'domainlab.domains':['./domainlab','computeDailyDomains'],'domainlab.pattern':['./domainlab','computeNamingPatternEvidence'],'sale-watch.entries':['./sale-watch-reconstruction','readReconstructionEntries'],'sale-watch.page':['./sale-watch-reconstruction','readReconstructionPage'],'sale-watch.coverage':['./sale-watch-reconstruction','reconstructionCoverage'],'sale-watch.due':['./sale-watch-reconstruction','selectDueCandidates'],'sale-watch.candidates':['./sale-watch-candidates','readSaleWatchCandidates'],'sale-watch.probable':['./sale-watch-probable','readProbableProjection'],'sale-watch.freshness':['./sale-watch-freshness','readFreshnessParts']};
      // Sale Watch insights (server/sale-watch-insights.js): plain-data reads.
      methods['sale-watch.insight-queue']=['./sale-watch-insights','readPendingQueue'];methods['sale-watch.daily']=['./sale-watch-insights','readDaily'];methods['sale-watch.daily-snapshot']=['./sale-watch-insights','buildDailySnapshot'];methods['sale-watch.daily-evidence']=['./sale-watch-insights','readDailyEvidence'];
      // Sale Watch ledger (server/sale-watch-ledger.js): primary-key range reads.
      methods['sale-watch.ledger']=['./sale-watch-ledger','readLedgerDaily'];methods['sale-watch.ledger-trend']=['./sale-watch-ledger','readLedgerTrend'];methods['sale-watch.ledger-rising']=['./sale-watch-ledger','readLedgerRising'];
      // Sale Watch intelligence (server/sale-watch-intel.js): thesis scoreboard, emergent radar, top sales.
      methods['sale-watch.intel-thesis']=['./sale-watch-intel','readThesisScoreboard'];methods['sale-watch.intel-emergent']=['./sale-watch-intel','readEmergentKeywords'];methods['sale-watch.intel-top-sales']=['./sale-watch-intel','readTopSales'];
      // Verified whole-root extension counts (domains.db lanes only).
      methods['tld.verified-counts']=['./sale-watch-extension-counts','readVerifiedExtensionCounts'];
      // One page's extension evidence for the list columns (domains.db lanes only).
      methods['tld.page-evidence']=['./page-extension-evidence','readPageExtensionEvidence'];
      // Bounded multi-segment Expiring page merge (domains.db only).
      methods['domains.fast-expiring']=['./fast-expiring-page','readFastExpiringPage'];
      if(!methods[operation])throw new Error('Unknown read operation');
      const key=JSON.stringify([operation,params]);const cached=reportCache.get(key);
      // Live operations: the due queue and the freshness contract are never served from cache.
      const live = operation === 'domains.fast-expiring' || operation === 'tld.page-evidence' || operation === 'sale-watch.due' || operation === 'sale-watch.freshness' || operation === 'sale-watch.daily-snapshot';
      if(!live && cached && Date.now()-cached.at<60000)rows=cached.rows;
      else { const [modulePath,method]=methods[operation]; rows=require(modulePath)[method](db,params||{});if(!(rows&&rows.status==='pending'))reportCache.set(key,{at:Date.now(),rows});if(reportCache.size>8)reportCache.delete(reportCache.keys().next().value); }
    } else rows=db.prepare(sql).all(params||{});
    parentPort.postMessage({ id, ok: true, rows });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
});
