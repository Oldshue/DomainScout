'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  ensureReconstructionSchema,
  enqueueExitCandidates,
  enqueueExitCandidatesChunked,
} = require('../server/sale-watch-reconstruction');
const { buildPageFromIndex, compareNullableValues } = require('../server/godaddy-query');
const { enqueueNameverseRefreshBatch } = require('../server/nameverse-coverage');
const { GIB, startFileCacheBudget } = require('../server/file-cache-budget');

test('enqueueExitCandidatesChunked yields between chunks and preserves in-flight rows', async () => {
  const db = new Database(':memory:');
  ensureReconstructionSchema(db);

  // Seed one in-flight candidate (must stay untouched) and one terminal candidate (must re-queue).
  db.prepare(`
    INSERT INTO sale_watch_candidates
      (domain, first_seen_day, last_seen_day, exit_observed_day, state, next_probe_at, probe_count, updated_at)
    VALUES
      ('inflight.com', '2026-12-10', '2026-12-10', '2026-12-10', 'probing', '2026-12-16', 2, '2026-12-10 00:00:00'),
      ('terminal.com', '2026-12-01', '2026-12-01', '2026-12-01', 'resolved', '2026-12-02', 3, '2026-12-02 00:00:00')
  `).run();

  const exits = ['inflight.com', 'terminal.com'];
  for (let i = 0; i < 48; i += 1) exits.push(`fresh-${i}.com`);

  let interleavedTicks = 0;
  let done = false;
  const tickLoop = () => {
    if (done) return;
    interleavedTicks += 1;
    setImmediate(tickLoop);
  };
  setImmediate(tickLoop);

  const res = await enqueueExitCandidatesChunked(db, {
    exits,
    day: '2026-12-15',
    chunkSize: 10,
    yieldMs: 1,
  });
  done = true;

  assert.equal(res.queued, 50);
  assert.equal(res.dropped, 0);
  assert.equal(res.chunks, 5);
  assert.ok(interleavedTicks >= 1, 'event loop should turn between chunks');

  const inflight = db.prepare("SELECT state, exit_observed_day, updated_at FROM sale_watch_candidates WHERE domain = 'inflight.com'").get();
  assert.equal(inflight.state, 'probing');
  assert.equal(inflight.exit_observed_day, '2026-12-10');
  assert.equal(inflight.updated_at, '2026-12-10 00:00:00', 'in-flight row should not be rewritten');

  const terminal = db.prepare("SELECT state, exit_observed_day, next_probe_at FROM sale_watch_candidates WHERE domain = 'terminal.com'").get();
  assert.equal(terminal.state, 'exited');
  assert.equal(terminal.exit_observed_day, '2026-12-15');
  assert.equal(terminal.next_probe_at, '2026-12-15');

  const totalCount = db.prepare('SELECT COUNT(*) AS c FROM sale_watch_candidates').get().c;
  assert.equal(totalCount, 50);

  // Sync variant should handle the exact same WHERE guard cleanly.
  const syncRes = enqueueExitCandidates(db, { exits: ['inflight.com', 'sync-new.com'], day: '2026-12-15' });
  assert.equal(syncRes.queued, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sale_watch_candidates').get().c, 51);
  db.close();
});

test('godaddy-query contains search and non-end sort are accurate and fast at closeout scale', () => {
  const columns = [
    'domain', 'tld', 'stream', 'source', 'auction_price', 'auction_end',
    'auction_url', 'age_years', 'bid_count', 'length', 'has_numbers', 'has_hyphens',
  ];
  const compactColumnIndex = Object.fromEntries(columns.map((c, i) => [c, i]));
  const compactRows = [];
  const prices = [5, 11, 30, 40, 50];
  for (let i = 0; i < 60000; i += 1) {
    const isRobotics = i % 1500 === 0;
    const isAi = i % 20 === 0;
    const domain = isRobotics
      ? (i % 3000 === 0 ? `AlphaRobotics${i}.com` : `beta-robotics-${i}.com`)
      : (isAi ? `cloudai${i}.com` : `sampleword${i}.com`);
    const day = String(15 + (i % 10)).padStart(2, '0');
    const sec = String(i % 60).padStart(2, '0');
    const end = `2026-12-${day}T12:00:${sec}Z`;
    compactRows.push([
      domain, '.com', 'godaddy-closeout', 'godaddy', prices[i % prices.length], end,
      `https://auctions.godaddy.com/${i}`, 5, 0, domain.length - 4, 1, 0,
    ]);
  }
  const index = {
    stream: 'godaddy-closeout',
    generatedAt: '2026-12-15T00:00:00Z',
    excludeEnded: false,
    compactRows,
    compactColumns: columns,
    compactColumnIndex,
  };

  // Case-insensitive contains check (matches both mixed-case AlphaRobotics and lowercase beta-robotics).
  const t0 = Date.now();
  const roboticsRes = buildPageFromIndex(index, { q: 'robotics', searchMode: 'contains' }, {
    sortBy: 'auction_end',
    sortDir: 'ASC',
    pageNum: 1,
    limitNum: 50,
  });
  const roboticsMs = Date.now() - t0;
  assert.equal(roboticsRes.total, 40);
  assert.equal(roboticsRes.pageRows.length, 40);
  assert.ok(roboticsRes.pageRows.some(r => r.domain.startsWith('AlphaRobotics')));
  assert.ok(roboticsMs < 500, `expected fast contains scan, took ${roboticsMs}ms`);

  // Dense contains + non-end sort (auction_price ASC with ISO timestamp tie-breaker).
  const t1 = Date.now();
  const aiPriceRes = buildPageFromIndex(index, { q: 'ai', searchMode: 'contains' }, {
    sortBy: 'auction_price',
    sortDir: 'ASC',
    pageNum: 1,
    limitNum: 100,
  });
  const aiPriceMs = Date.now() - t1;
  assert.equal(aiPriceRes.total, 2960);
  assert.equal(aiPriceRes.pageRows.length, 100);
  assert.equal(aiPriceRes.pageRows[0].auction_price, 5);
  for (let i = 1; i < aiPriceRes.pageRows.length; i += 1) {
    const prev = aiPriceRes.pageRows[i - 1];
    const curr = aiPriceRes.pageRows[i];
    assert.ok(prev.auction_price <= curr.auction_price);
    if (prev.auction_price === curr.auction_price) {
      assert.ok(prev.auction_end <= curr.auction_end);
    }
  }
  assert.ok(aiPriceMs < 500, `expected fast price-sorted contains scan, took ${aiPriceMs}ms`);

  // ISO UTC comparator matches Date.getTime() ordering.
  assert.equal(compareNullableValues('2026-12-15T10:00:00Z', '2026-12-15T11:00:00Z', 1), -1);
  assert.equal(compareNullableValues('2026-12-15T11:00:00Z', '2026-12-15T10:00:00Z', 1), 1);
  assert.equal(compareNullableValues('2026-12-15T10:00:00Z', '2026-12-15T10:00:00Z', 1), 0);
});

test('large provider keyword and price/bid/end sorts retain only a bounded rank window', () => {
  const columns = [
    'domain', 'tld', 'stream', 'source', 'auction_price', 'auction_end',
    'auction_url', 'age_years', 'bid_count', 'length', 'has_numbers', 'has_hyphens', 'tlds_taken',
  ];
  const compactColumnIndex = Object.fromEntries(columns.map((column, index) => [column, index]));
  const count = 300_000;
  const compactRows = Array.from({ length: count }, (_, index) => {
    const label = index % 997 === 0 ? `lanternorchard${index}` : `inventoryname${index}`;
    return [
      `${label}.com`, '.com', 'unrelated-auction', 'fixture', (index * 17) % 50_000,
      new Date(Date.parse('2026-12-17T00:00:00Z') + index * 1000).toISOString(),
      `https://example.test/${index}`, 4, (index * 7) % 80, label.length, 1, 0, index % 12,
    ];
  });
  const index = {
    stream: 'unrelated-auction', generatedAt: '2026-12-16T00:00:00Z', excludeEnded: true,
    compactRows, compactColumns: columns, compactColumnIndex,
  };
  const common = {
    pageNum: 1, limitNum: 100, dateWindow: null, dateFilterIgnoredReason: null,
    nowMs: Date.parse('2026-12-16T00:00:00Z'),
  };

  for (const [sortBy, sortDir] of [['auction_price', 'DESC'], ['bid_count', 'DESC'], ['auction_end', 'ASC']]) {
    const started = Date.now();
    const page = buildPageFromIndex(index, { q: 'lantern', searchMode: 'contains' }, { ...common, sortBy, sortDir });
    assert.equal(page.total, Math.ceil(count / 997));
    assert.equal(page.pageRows.length, 100);
    assert.ok(Date.now() - started < 2_500, `${sortBy} keyword sort exceeded the bounded latency budget`);
  }

  const started = Date.now();
  const dense = buildPageFromIndex(index, {}, { ...common, sortBy: 'auction_price', sortDir: 'DESC' });
  assert.equal(dense.total, count);
  assert.equal(dense.pageRows.length, 100);
  assert.ok(Date.now() - started < 2_500, 'dense million-row-class price sort should not materialize every rank key');

  const source = fs.readFileSync(path.join(__dirname, '../server/godaddy-query.js'), 'utf8');
  const alternateSort = source.slice(source.indexOf("} else if (Array.isArray(index.compactRows)"), source.indexOf('} else {', source.indexOf("} else if (Array.isArray(index.compactRows)")));
  assert.match(alternateSort, /rankedHeap/);
  assert.match(alternateSort, /rankedHeap\.length < rankWindow/);
  assert.doesNotMatch(alternateSort, /keyedMatches/);
});

test('enqueueNameverseRefreshBatch writes all rows in one transaction and preserves priority order', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tld_check_cache (base_name TEXT PRIMARY KEY, all_count INTEGER DEFAULT 0)');
  const count = enqueueNameverseRefreshBatch(db, [
    { baseName: 'alpha', ord: -700000 },
    { baseName: 'beta', ord: -699999 },
    { baseName: 'alpha', ord: -800000 },
    { baseName: '', ord: -1 },
  ]);
  assert.equal(count, 3);
  const rows = db.prepare('SELECT base_name, ord FROM tld_work_queue ORDER BY ord ASC').all();
  assert.deepEqual(rows, [
    { base_name: 'alpha', ord: -800000 },
    { base_name: 'beta', ord: -699999 },
  ]);
  db.close();
});

test('post-provider-query file cache cleanup respects minReleaseGapMs cooldown', async () => {
  let clock = 0;
  let adviceCalls = 0;
  const io = { readdirSync: () => [], statSync: () => ({ isFile: () => true }) };
  const budget = startFileCacheBudget({
    dataDir: '/data',
    io,
    readFile: () => `file ${5 * GIB}\n`,
    log: { log() {} },
    advise: async files => { adviceCalls += 1; return { supported: true, advised: files.length }; },
    now: () => clock,
    setTimer: () => ({ unref() {} }),
  });

  const first = await budget.run('post-provider-query');
  assert.equal(first.ran, true);
  assert.equal(adviceCalls, 1);

  clock += 5_000;
  const second = await budget.run('post-provider-query');
  assert.equal(second.ran, false);
  assert.equal(second.reason, 'cooldown');
  assert.equal(adviceCalls, 1, 'must not evict page cache again 5s later');

  clock += 120_000;
  const third = await budget.run('post-provider-query');
  assert.equal(third.ran, true);
  assert.equal(adviceCalls, 2);
  budget.stop();
});
