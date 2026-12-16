'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runDbJob, JOBS } = require('../server/db-jobs');
const { ensureReconstructionSchema, configureSaleWatchDb } = require('../server/sale-watch-reconstruction');

test('Sale Watch reconstruction write jobs are registered in db-jobs and never called on server/index.js main thread', () => {
  assert.equal(typeof JOBS['sale-watch-daily-universe-pass'], 'function');
  assert.equal(typeof JOBS['sale-watch-reassess'], 'function');
  assert.equal(typeof JOBS['sale-watch-intake-backfill'], 'function');

  const indexSource = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  assert.doesNotMatch(indexSource, /runDailyUniversePass\s*\(/);
  assert.doesNotMatch(indexSource, /ensureAssessmentVersion\s*\(/);
  assert.doesNotMatch(indexSource, /ensureIntakeBackfill\s*\(/);
  assert.match(indexSource, /runDbJob\('sale-watch-daily-universe-pass'/);
  assert.match(indexSource, /runDbJob\('sale-watch-reassess'/);
  assert.match(indexSource, /runDbJob\('sale-watch-intake-backfill'/);
});

test('sale-watch-daily-universe-pass and sale-watch-reassess execute cleanly in a db-jobs child process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-recon-job-'));
  const dbPath = path.join(dir, 'sale_watch.db');
  const universeDir = path.join(dir, 'universe');
  fs.mkdirSync(universeDir, { recursive: true });
  const db = new Database(dbPath);
  try {
    configureSaleWatchDb(db);
    ensureReconstructionSchema(db);
  } finally {
    db.close();
  }

  try {
    const pass = await runDbJob('sale-watch-daily-universe-pass', {
      args: { saleWatchDbPath: dbPath, universeDir },
      timeoutMs: 30_000,
    });
    assert.equal(pass.ok, true, `expected ok daily pass, got: ${JSON.stringify(pass)}`);
    assert.equal(typeof pass.result?.ran, 'boolean');

    const reassess = await runDbJob('sale-watch-reassess', {
      args: { saleWatchDbPath: dbPath },
      timeoutMs: 30_000,
    });
    assert.equal(reassess.ok, true, `expected ok reassess, got: ${JSON.stringify(reassess)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
