'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const Database = require('better-sqlite3');
const { query } = require('../server/portfolio-radar-evidence-query');

test('portfolio radar evidence joins exact indexed rows outside the caller thread', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'domainscout-radar-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'domains.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE domains (base_name TEXT, tld TEXT, discovered_at TEXT);
    CREATE INDEX idx_base_name ON domains(base_name);
    CREATE TABLE sibling_tld_status (base_name TEXT, tld TEXT, status TEXT, checked_at TEXT);
    CREATE INDEX sibling_tld_status_base ON sibling_tld_status(base_name);
    CREATE TABLE cctld_taken_idx (base_name TEXT, tld TEXT);
    CREATE INDEX idx_cctld_taken_base ON cctld_taken_idx(base_name);
    CREATE TABLE tld_check_cache (base_name TEXT, taken_json TEXT, completed_at TEXT, checked_at TEXT,
      coverage_status TEXT, checked_count INTEGER, all_count INTEGER, total_count INTEGER, count INTEGER);
    CREATE INDEX tld_check_cache_base ON tld_check_cache(base_name);
  `);
  db.prepare('INSERT INTO domains VALUES (?,?,?)').run('lanternorchard', '.com', '2026-12-16');
  db.prepare('INSERT INTO sibling_tld_status VALUES (?,?,?,?)').run('lanternorchard', '.ai', 'taken', '2026-12-16');
  db.close();
  const result = await query({
    dbPath,
    universeDir: path.join(root, 'universe'),
    bases: ['lanternorchard'],
    commonSiblingTlds: ['.ai', '.io', '.co', '.app', '.dev'],
  });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.extensionEvidence[0][1].tlds, ['.ai', '.com']);
  assert.deepStrictEqual(result.liveReceipts, []);
});

test('a live-site deadline preserves the completed exact extension projection', async () => {
  class StagedWorker extends EventEmitter {
    constructor() {
      super();
      setImmediate(() => this.emit('message', {
        stage: 'extensions',
        extensionEvidence: [['lanternorchard', { tlds: ['.ai', '.com'], source: 'materialized-index' }]],
      }));
    }
    terminate() { this.terminated = true; return Promise.resolve(0); }
  }
  const result = await query({}, { timeoutMs: 20, WorkerImpl: StagedWorker });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /bounded deadline/);
  assert.deepStrictEqual(result.extensionEvidence[0][1].tlds, ['.ai', '.com']);
  assert.deepStrictEqual(result.liveSites, []);
  assert.strictEqual(result.liveReceipts[0].complete, false);
});

test('default Radar candidate pool is proportional while post-join filters retain breadth', () => {
  const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  assert.match(source, /postJoinCanCull = options\.minTlds > 0 \|\| options\.onlyWithLiveSibling/);
  assert.match(source, /postJoinCanCull \? 250 : 50/);
  assert.match(source, /options\.limit \* \(postJoinCanCull \? 8 : 3\)/);
  assert.match(source, /timeoutMs: 20_000/);
  assert.match(source, /timeoutMs: 12_000/);
  assert.match(source, /setTimeout\(\(\) => resolve\(null\), 8_000\)/);
  assert.match(source, /!providerProjectionFailed && evidenceProjection\.ok && momentumReport/);
  assert.doesNotMatch(source.slice(source.indexOf("app.get('/api/portfolio-radar'"), source.indexOf("app.get('/api/portfolio-radar'") + 12000), /readIndexedLiveSiblingSites\(|readMaterializedExtensionEvidence\(/);
});
