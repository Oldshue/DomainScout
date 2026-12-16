'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('portfolio radar streams and ranks a provider snapshot in a bounded worker', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domainscout-radar-provider-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  process.env.RAILWAY_VOLUME_MOUNT_PATH = dataDir;
  const { publishLargeProviderSnapshot } = require('../server/large-provider-snapshot');
  require('../server/provider-snapshot-registry');
  const nowMs = Date.parse('2026-12-16T18:00:00Z');
  const row = (domain, price, tlds, hours = 24) => ({
    domain, tld: '.com', stream: 'godaddy-auction', source: 'fixture', auction_price: price,
    auction_end: new Date(nowMs + hours * 60 * 60_000).toISOString(), auction_url: `https://example.test/${domain}`,
    bid_count: 0, length: domain.indexOf('.'), has_numbers: 0, has_hyphens: 0, tlds_taken: tlds,
  });
  publishLargeProviderSnapshot('godaddy-auction', [
    row('lanternorchard.com', 20, 7),
    row('quietorchard.com', 10, 2),
    row('orchardlantern.com', 30, 9),
    row('endedorchard.com', 1, 99, -1),
  ], { minCount: 1, minTimestampRatio: 0 });
  const { query } = require('../server/portfolio-radar-provider-query');
  const result = await query({
    stream: 'godaddy-auction', query: { tld: '.com', q: 'orchard', searchMode: 'contains', maxPrice: '25' },
    sortBy: 'tlds_taken', sortDir: 'DESC', limit: 10, dateWindow: null, nowMs,
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.total, 2);
  assert.deepStrictEqual(result.pageRows.map(item => item.domain), ['lanternorchard.com', 'quietorchard.com']);
});

test('portfolio radar keeps a six-figure provider projection fast and output-bounded', { timeout: 20_000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domainscout-radar-provider-large-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const script = path.join(dataDir, 'benchmark-child.js');
  const projectRoot = path.resolve(__dirname, '..');
  fs.writeFileSync(script, `
    process.env.RAILWAY_VOLUME_MOUNT_PATH = ${JSON.stringify(dataDir)};
    const { publishLargeProviderSnapshot } = require(${JSON.stringify(path.join(projectRoot, 'server/large-provider-snapshot'))});
    require(${JSON.stringify(path.join(projectRoot, 'server/provider-snapshot-registry'))});
    const nowMs = Date.parse('2026-12-16T18:00:00Z');
    const rows = Array.from({ length: 120000 }, (_, index) => ({
      domain: 'orchard' + String(index).padStart(6, '0') + '.com', tld: '.com', stream: 'namecheap-auction',
      source: 'fixture', auction_price: index % 5000, auction_end: new Date(nowMs + (index % 720 + 1) * 60000).toISOString(),
      auction_url: 'https://example.test/' + index, bid_count: index % 20, length: 13,
      has_numbers: 1, has_hyphens: 0, tlds_taken: index % 12,
    }));
    publishLargeProviderSnapshot('namecheap-auction', rows, { minCount: 1, minTimestampRatio: 0 });
    const { query } = require(${JSON.stringify(path.join(projectRoot, 'server/portfolio-radar-provider-query'))});
    const started = Date.now();
    query({ stream: 'namecheap-auction', query: { tld: '.com', q: 'orchard', searchMode: 'contains' },
      sortBy: 'tlds_taken', sortDir: 'DESC', limit: 50, dateWindow: null, nowMs })
      .then(result => process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - started, count: result.pageRows.length, total: result.total })))
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  `, { mode: 0o600 });
  const { execFileSync } = require('node:child_process');
  const measured = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 15_000 }));
  assert.strictEqual(measured.total, 120000);
  assert.strictEqual(measured.count, 50);
  assert.ok(measured.elapsedMs < 5_000, `120k-row streaming projection took ${measured.elapsedMs}ms`);
});
