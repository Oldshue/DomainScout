'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const cache = require('../server/portfolio-radar-cache');

test('portfolio radar cache is revision-keyed and returns a fresh keyword-neutral result', async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'domainscout-radar-cache-'));
  t.after(async () => fs.promises.rm(dataDir, { recursive: true, force: true }));
  cache.clearMemoryForTests();
  const nowMs = Date.parse('2026-12-16T18:00:00Z');
  const options = { q: 'lantern', streams: ['godaddy-auction'], tld: '.com', limit: 50 };
  const key = cache.keyFor({ options, revisions: [{ stream: 'godaddy-auction', snapshotSha256: 'orchard-a' }] });
  const changedKey = cache.keyFor({ options, revisions: [{ stream: 'godaddy-auction', snapshotSha256: 'orchard-b' }] });
  assert.notStrictEqual(key, changedKey);
  assert.strictEqual(await cache.read({ dataDir, key, nowMs }), null);
  const result = {
    generatedAt: new Date(nowMs).toISOString(),
    candidates: [{ domain: 'lanternorchard.com', auctionEnd: '2026-12-17T18:00:00Z' }],
  };
  assert.strictEqual(await cache.write({ dataDir, key, result, nowMs }), true);
  cache.clearMemoryForTests();
  const hit = await cache.read({ dataDir, key, nowMs: nowMs + 1_000 });
  assert.strictEqual(hit.cache.hit, true);
  assert.strictEqual(hit.candidates[0].domain, 'lanternorchard.com');
  assert.strictEqual(await cache.read({ dataDir, key: changedKey, nowMs: nowMs + 1_000 }), null);
});

test('portfolio radar cache rejects expired entries and rows whose auction ended', async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'domainscout-radar-cache-expiry-'));
  t.after(async () => fs.promises.rm(dataDir, { recursive: true, force: true }));
  cache.clearMemoryForTests();
  const nowMs = Date.parse('2026-12-16T18:00:00Z');
  const staleKey = cache.keyFor({ fixture: 'orchard-stale' });
  await cache.write({ dataDir, key: staleKey, result: { candidates: [] }, nowMs, ttlMs: 1_000 });
  assert.strictEqual(await cache.read({ dataDir, key: staleKey, nowMs: nowMs + 1_001, ttlMs: 1_000 }), null);

  const endedKey = cache.keyFor({ fixture: 'orchard-ended' });
  await cache.write({
    dataDir,
    key: endedKey,
    result: { candidates: [{ domain: 'orchardlantern.com', auctionEnd: new Date(nowMs + 500).toISOString() }] },
    nowMs,
  });
  assert.strictEqual(await cache.read({ dataDir, key: endedKey, nowMs: nowMs + 501 }), null);
});

test('portfolio radar cache prunes only its own bounded hash files', async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'domainscout-radar-cache-prune-'));
  t.after(async () => fs.promises.rm(dataDir, { recursive: true, force: true }));
  cache.clearMemoryForTests();
  const dir = path.join(dataDir, 'portfolio-radar-cache');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'keep-me.txt'), 'operator data');
  for (let index = 0; index < 3; index += 1) {
    const key = cache.keyFor({ fixture: `lantern-${index}` });
    await cache.write({ dataDir, key, result: { candidates: [] }, maxEntries: 2 });
  }
  assert.strictEqual(await fs.promises.readFile(path.join(dir, 'keep-me.txt'), 'utf8'), 'operator data');
  const jsonFiles = (await fs.promises.readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  assert.strictEqual(jsonFiles.length, 2);
});

test('portfolio radar memory cache stays bounded with the disk cache', async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'domainscout-radar-memory-'));
  t.after(async () => fs.promises.rm(dataDir, { recursive: true, force: true }));
  cache.clearMemoryForTests();
  const keys = [];
  for (let index = 0; index < 3; index += 1) {
    const key = cache.keyFor({ fixture: `orchard-memory-${index}` });
    keys.push(key);
    await cache.write({ dataDir, key, result: { candidates: [], index }, maxEntries: 2 });
  }
  await fs.promises.unlink(path.join(dataDir, 'portfolio-radar-cache', `${keys[0]}.json`)).catch(() => {});
  assert.strictEqual(await cache.read({ dataDir, key: keys[0] }), null);
  assert.strictEqual((await cache.read({ dataDir, key: keys[2] })).index, 2);
});
