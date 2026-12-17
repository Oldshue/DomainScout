'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isStaticStream,
  knownStreamsAsync,
  streamCountsAsync,
} = require('../server/known-streams');
const { createHeavyJobGate } = require('../server/heavy-job-gate');

test('known-streams: isStaticStream avoids DB scans for registered streams and async helpers use readQuery', async () => {
  assert.equal(isStaticStream('godaddy-auction'), true);
  assert.equal(isStaticStream('namecheap-auction'), true);
  assert.equal(isStaticStream('not-a-real-stream-xyz'), false);

  let syncCalled = false;
  const fakeDb = {
    prepare() {
      syncCalled = true;
      throw new Error('sync db.prepare should not be called when readQuery is provided');
    },
  };
  let asyncCalls = 0;
  const readQuery = async () => {
    asyncCalls += 1;
    return [
      { stream: 'pending-delete', total: 42 },
      { stream: 'just-dropped', total: 99 },
    ];
  };

  const streams = await knownStreamsAsync(fakeDb, readQuery);
  assert.equal(syncCalled, false);
  assert.equal(asyncCalls, 1);
  assert.equal(streams.has('pending-delete'), true);
  assert.equal(streams.has('godaddy-auction'), true);

  const counts = await streamCountsAsync(fakeDb, readQuery);
  assert.equal(counts.get('pending-delete'), 42);
  assert.equal(counts.get('just-dropped'), 99);
  assert.equal(asyncCalls, 1, 'second read within TTL reuses memoized cache');
});

test('drop-universe: getExpiredUniverseCoverage caches default calls and invalidates on writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-drop-cache-'));
  const prevVol = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  const prevSkip = process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE;
  try {
    // Load in an isolated child process with its own temp DB so module singletons stay clean.
    const { execFileSync } = require('node:child_process');
    const script = `
      const assert = require('node:assert/strict');
      const du = require('./server/drop-universe');
      const first = du.getExpiredUniverseCoverage({ days: 7 });
      const second = du.getExpiredUniverseCoverage({ days: 7 });
      assert.strictEqual(first, second, 'repeated default call should return cached object');

      const withExplicitNow = du.getExpiredUniverseCoverage({ days: 7, now: new Date('2026-12-17T00:00:00.000Z') });
      assert.notStrictEqual(withExplicitNow, first, 'explicit now must bypass cache');

      du.registerDropSource({ tld: '.com', source: 'test-src', sourceKind: 'deleted-domain-feed' });
      const afterWrite = du.getExpiredUniverseCoverage({ days: 7 });
      assert.notStrictEqual(afterWrite, first, 'write must invalidate cache');
      assert.deepEqual(afterWrite.selectedTlds, ['.com']);
    `;
    execFileSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, RAILWAY_VOLUME_MOUNT_PATH: dir, DOMAINSCOUT_SKIP_DB_MAINTENANCE: '0' },
      stdio: 'inherit',
    });
  } finally {
    if (prevVol === undefined) delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    else process.env.RAILWAY_VOLUME_MOUNT_PATH = prevVol;
    if (prevSkip === undefined) delete process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE;
    else process.env.DOMAINSCOUT_SKIP_DB_MAINTENANCE = prevSkip;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server/db.js: legacy backfills are guarded and syncDomainFts runs in bounded batches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-db-backfill-'));
  try {
    const { execFileSync } = require('node:child_process');
    const script = `
      const assert = require('node:assert/strict');
      const db = require('./server/db');
      // Insert rows including a legacy Namecheap URL and a missing base_name
      db.prepare("INSERT INTO domains (domain, base_name, tld, stream, source, auction_url) VALUES (?, ?, ?, ?, ?, ?)")
        .run('legacy-test.com', '', '.com', 'namecheap-auction', 'Namecheap', 'https://www.namecheap.com/market/auctions/domain/legacy-test.com');
      db.prepare("INSERT INTO domains (domain, base_name, tld, stream, source) VALUES (?, ?, ?, ?, ?)")
        .run('fts-batch.com', 'fts-batch', '.com', 'just-dropped', 'Test');
      const synced = db.syncDomainFts(1);
      assert.ok(synced >= 2, 'batched syncDomainFts should index all new rows across batches');
      db.close();
    `;
    execFileSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, RAILWAY_VOLUME_MOUNT_PATH: dir },
      stdio: 'inherit',
    });

    // Second boot: verify the legacy Namecheap URL is fixed and app_cache marker is recorded.
    const script2 = `
      const assert = require('node:assert/strict');
      const db = require('./server/db');
      const row = db.prepare("SELECT base_name, auction_url FROM domains WHERE domain = 'legacy-test.com'").get();
      assert.equal(row.base_name, 'legacy-test');
      assert.equal(row.auction_url, 'https://www.namecheap.com/market/legacy-test.com');
      const marker = db.prepare("SELECT value_json FROM app_cache WHERE key = 'db_maintenance_namecheap_url_fix_v1'").get();
      assert.ok(marker, 'completion marker should be recorded in app_cache');
      db.close();
    `;
    execFileSync(process.execPath, ['-e', script2], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, RAILWAY_VOLUME_MOUNT_PATH: dir },
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('heavy-job-gate: emergent-keywords build waits for an active heavy job before starting', async () => {
  const gate = createHeavyJobGate();
  const release = gate.acquire('godaddy-inventory-refresh');
  let waited = false;
  const pending = gate.wait('emergent-keywords-build').then(rel => {
    waited = true;
    rel();
  });
  await new Promise(r => setImmediate(r));
  assert.equal(waited, false, 'queued job must wait while GoDaddy holds the gate');
  release();
  await pending;
  assert.equal(waited, true);
  assert.equal(gate.current(), null);
});
