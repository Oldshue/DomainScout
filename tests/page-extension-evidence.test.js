'use strict';

// The "extensions taken" column's evidence for one page is read in a read lane,
// not on the request thread. The read returns plain data a worker can post, the
// worker serves it uncached, and the list routes await it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { readPageExtensionEvidence } = require('../server/page-extension-evidence');

const UNIVERSE = { id: 'iana-root-tlds', version: 'v1:delegation-v3', count: 3, tlds: ['com', 'net', 'io'] };

function seed(db) {
  db.exec(`
    CREATE TABLE base_tld_counts (base_name TEXT PRIMARY KEY, tld_count INTEGER NOT NULL DEFAULT 0, source TEXT, updated_at TEXT);
    CREATE TABLE tld_check_cache (base_name TEXT PRIMARY KEY, count INTEGER NOT NULL, taken_json TEXT NOT NULL, all_count INTEGER NOT NULL, source TEXT, checked_at TEXT,
      universe_id TEXT, universe_version TEXT, checked_count INTEGER NOT NULL DEFAULT 0, total_count INTEGER NOT NULL DEFAULT 0, completed_at TEXT,
      coverage_status TEXT NOT NULL DEFAULT 'partial', evidence_json TEXT NOT NULL DEFAULT '[]', failures_json TEXT NOT NULL DEFAULT '[]', checked_waves_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE nameverse_check_progress (base_name TEXT PRIMARY KEY, universe_id TEXT NOT NULL, universe_version TEXT NOT NULL, total_count INTEGER NOT NULL,
      checked_json TEXT NOT NULL DEFAULT '[]', evidence_json TEXT NOT NULL DEFAULT '[]', failures_json TEXT NOT NULL DEFAULT '[]', checked_waves_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE sibling_tld_status (base_name TEXT NOT NULL, tld TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, checked_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (base_name, tld)) WITHOUT ROWID;
  `);
  const now = new Date().toISOString();
  const ev = tlds => JSON.stringify(tlds.map(tld => ({ tld, status: 'taken', source: 'dns', checkedAt: now })));
  db.prepare('INSERT INTO base_tld_counts(base_name, tld_count, source) VALUES (?, ?, ?)').run('brightpath', 2, 'nameverse-complete');
  db.prepare(`INSERT INTO tld_check_cache(base_name, count, taken_json, all_count, universe_id, universe_version, checked_count, total_count, completed_at, coverage_status, evidence_json)
    VALUES ('brightpath', 2, '[]', 3, ?, ?, 3, 3, ?, 'complete', ?)`).run(UNIVERSE.id, UNIVERSE.version, now, ev(['com', 'io']));
  // A partial receipt is never returned as a receipt.
  db.prepare('INSERT INTO base_tld_counts(base_name, tld_count, source) VALUES (?, ?, ?)').run('rivo', 1, 'nameverse-complete');
  db.prepare(`INSERT INTO tld_check_cache(base_name, count, taken_json, all_count, universe_id, universe_version, checked_count, total_count, completed_at, coverage_status, evidence_json)
    VALUES ('rivo', 1, '[]', 3, ?, ?, 2, 3, ?, 'partial', ?)`).run(UNIVERSE.id, UNIVERSE.version, now, ev(['com']));
  // Positives seen so far on a name still being checked.
  db.prepare('INSERT INTO base_tld_counts(base_name, tld_count, source) VALUES (?, ?, ?)').run('oldmill', 1, `nameverse-observed:${UNIVERSE.version}`);
  db.prepare(`INSERT INTO nameverse_check_progress(base_name, universe_id, universe_version, total_count, evidence_json, started_at, updated_at)
    VALUES ('oldmill', ?, ?, 3, ?, ?, ?)`).run(UNIVERSE.id, UNIVERSE.version, ev(['net']), now, now);
  db.prepare("INSERT INTO sibling_tld_status(base_name, tld, status, source) VALUES ('oldmill', 'io', 'taken', 'ns'), ('oldmill', 'com', 'not_taken', 'ns'), ('quietfern', 'com', 'taken', 'ns')").run();
}

const ZONE = { source: 'universe-summary', asOf: '2026-11-29' };
const lookupIndexed = names => new Map(names.filter(n => n === 'brightpath').map(n => [n, { tld_count: 2, tld_list: 'com,io' }]));

test('one read returns every kind of page evidence as plain data', () => {
  const db = new Database(':memory:');
  seed(db);
  const out = readPageExtensionEvidence(db, { bases: ['brightpath', 'rivo', 'oldmill', 'quietfern', 'nothing', 'brightpath'], universe: UNIVERSE, zone: ZONE }, { lookupIndexed });
  assert.deepEqual(Object.keys(out.receipts), ['brightpath']);
  assert.equal(out.receipts.brightpath.coverage_status, 'complete');
  assert.deepEqual([...out.supplemental.oldmill].sort(), ['io', 'net']);
  assert.deepEqual(out.supplemental.quietfern, ['com']);
  assert.deepEqual(out.indexed, { brightpath: 'com,io' });
  assert.equal(out.indexedAsOf, '2026-11-29');
  assert.equal(out.indexedError, null);
  assert.equal(out.indexedPending, false);
  assert.deepEqual(structuredClone(out), out, 'a worker can post the result unchanged');
});

test('a read lane never opens the legacy zone index: that lookup is left to the caller', () => {
  const db = new Database(':memory:');
  seed(db);
  const out = readPageExtensionEvidence(db, { bases: ['brightpath'], universe: UNIVERSE, zone: { source: 'zone-index', asOf: '2026-11-29' } });
  assert.equal(out.indexedPending, true);
  assert.deepEqual(out.indexed, {});
  assert.deepEqual(Object.keys(out.receipts), ['brightpath']);
  assert.equal(Object.keys(require.cache).some(file => /zone-indexer\.js$/.test(file)), false);
});

test('a failing zone lookup is reported, and the receipts still come back', () => {
  const db = new Database(':memory:');
  seed(db);
  const out = readPageExtensionEvidence(db, { bases: ['brightpath'], universe: UNIVERSE, zone: ZONE }, { lookupIndexed: () => { throw new Error('summary unavailable'); } });
  assert.equal(out.indexedError, 'summary unavailable');
  assert.equal(out.indexedPending, true, 'the caller reads zone membership itself');
  assert.deepEqual(Object.keys(out.receipts), ['brightpath']);
});

test('the read worker serves the operation, and never from its result cache', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-page-evidence-'));
  const dbPath = path.join(dir, 'domains.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  seed(db);
  const worker = new Worker(path.join(__dirname, '../server/db-read-worker.js'), { workerData: { dbPath } });
  let seq = 0;
  const ask = params => new Promise((resolve, reject) => {
    const id = ++seq;
    const onMessage = msg => { if (msg.id !== id) return; worker.off('message', onMessage); msg.ok ? resolve(msg.rows) : reject(new Error(msg.error)); };
    worker.on('message', onMessage);
    worker.postMessage({ id, params, operation: 'tld.page-evidence' });
  });
  try {
    const params = { bases: ['brightpath', 'quietfern', 'newname'], universe: UNIVERSE, zone: { source: 'zone-index', asOf: null } };
    const first = await ask(params);
    assert.deepEqual(Object.keys(first.receipts), ['brightpath']);
    assert.deepEqual(first.supplemental.quietfern, ['com']);
    assert.equal(first.supplemental.newname, undefined);
    db.prepare("INSERT INTO sibling_tld_status(base_name, tld, status, source) VALUES ('newname', 'net', 'taken', 'ns')").run();
    const second = await ask(params);
    assert.deepEqual(second.supplemental.newname, ['net'], 'evidence written a moment ago is on the next page');
  } finally {
    await worker.terminate();
    db.close();
  }
});

test('list routes await the read lane; only the bulk export iterator reads in place', () => {
  const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  const syncCalls = source.split('\n').filter(line => /(^|[^.\w])enrichPageTldCounts\(/.test(line) && !/^function enrichPageTldCounts\(/.test(line));
  assert.deepEqual(syncCalls.map(l => l.trim()), [
    'if (!DB_READ_WORKER_ENABLED) return enrichPageTldCounts(domains);',
    'return enrichPageTldCounts(domains);',
    'enrichPageTldCounts(buf);',
  ]);
  assert.match(source, /async function serveDomainsPage\(req, res\)/);
  assert.match(source, /await enrichPageTldCountsOffMain\(domains\);/);
  assert.match(source, /PAGE_EVIDENCE_READ_MS, 'page-evidence', 'tld\.page-evidence'\)/);
});
