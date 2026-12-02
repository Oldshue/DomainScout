'use strict';

// The store scan of the observed-zone roster (feeder `stores` in
// server/observed-zones.js), and the worker-thread entry that runs it.
//
// As a module it exports scanStores, the one implementation of the scan.
// Started as a node:worker_threads Worker it reads
// workerData { dataDir, queries, tld, batchRows }, runs scanStores and posts
//   { type: 'rows', label, rows: [[name, at|null], ...] }   in batches
//   { type: 'done', detail, absent, errors }                once, at the end
// A failure outside the per-database handling is left unhandled, which the
// parent sees as the worker's 'error' event.
//
// This file must stay light: it is loaded in the scan thread, so it requires
// nothing from the rest of the server.

const fs = require('node:fs');
const path = require('node:path');
const { isMainThread, parentPort, workerData } = require('node:worker_threads');

const DEFAULT_BATCH_ROWS = 2000;

const isAbsentTable = error => /no such table/i.test(String(error?.message || ''));

function openReadonlyDatabase(file) {
  const Database = require('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 10000');
  return db;
}

// Runs every [file, label, sql] query for the zone, one database at a time.
// Rows go to onRows(label, [[name, at|null], ...]) in batches of at most
// batchRows, so the caller never holds more than one batch besides its own
// result. A database file that does not exist makes each of its labels
// 'absent'; so does a missing table. Any other failure is recorded in
// `errors` and as `error: <message>` in `detail`; rows read before it are
// still delivered. afterRow, when given, is called after each row and may
// return a promise to wait on (the in-thread caller uses it to yield).
async function scanStores({ dataDir, queries, tld, openDatabase = openReadonlyDatabase, exists = fs.existsSync, onRows, batchRows = DEFAULT_BATCH_ROWS, afterRow = null }) {
  const detail = {};
  const absent = [];
  const errors = [];
  const size = Math.max(1, Math.floor(Number(batchRows)) || DEFAULT_BATCH_ROWS);
  const byFile = new Map();
  for (const [file, label, sql] of queries) {
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push([label, sql]);
  }
  for (const [file, list] of byFile) {
    const full = path.join(dataDir, file);
    if (!exists(full)) { for (const [label] of list) { detail[label] = 'absent'; absent.push(label); } continue; }
    let db;
    try {
      db = openDatabase(full);
      for (const [label, sql] of list) {
        let batch = [];
        const flush = () => { if (batch.length) { const rows = batch; batch = []; onRows(label, rows); } };
        try {
          let count = 0;
          for (const row of db.prepare(sql).iterate({ like: `%.${tld}`, tld, dotTld: '.' + tld })) {
            batch.push([row.name, row.at !== undefined && row.at !== null ? Number(row.at) : null]);
            count += 1;
            if (batch.length >= size) flush();
            const wait = afterRow ? afterRow() : null;
            if (wait) await wait;
          }
          flush();
          detail[label] = count;
        } catch (error) {
          flush();
          if (isAbsentTable(error)) { detail[label] = 'absent'; absent.push(label); }
          else { detail[label] = `error: ${error.message}`; errors.push(`${label}: ${error.message}`); }
        }
      }
    } catch (error) {
      for (const [label] of list) detail[label] = `error: ${error.message}`;
      errors.push(`${file}: ${error.message}`);
    } finally { try { db?.close(); } catch (_) {} }
  }
  return { detail, absent, errors };
}

if (!isMainThread && require.main === module) {
  const { dataDir, queries, tld, batchRows } = workerData;
  scanStores({ dataDir, queries, tld, batchRows, onRows: (label, rows) => parentPort.postMessage({ type: 'rows', label, rows }) })
    .then(result => parentPort.postMessage({ type: 'done', ...result }));
}

module.exports = { scanStores, openReadonlyDatabase, DEFAULT_BATCH_ROWS };
