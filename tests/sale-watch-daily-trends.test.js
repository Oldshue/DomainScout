'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeDailyTrends, TRENDS_SCHEMA } = require('../server/sale-watch-daily-trends');
const { createDailySnapshotSet } = require('../server/sale-watch-daily-snapshot');
const ins = require('../server/sale-watch-insights');

function makeRow(domain, overrides = {}) {
  const base = domain.split('.')[0];
  const ext = domain.split('.').slice(1).join('.');
  const words = overrides.words || [base];
  return {
    domain,
    reportDate: overrides.reportDate || '2026-12-13',
    classification: 'likely-sale',
    tier: 'probable',
    evidenceRank: 0,
    derived: {
      tape: overrides.tape || 'aftermarket',
      registeredDate: overrides.registeredDate || '2024-06-15',
      registeredYear: overrides.registeredYear ?? Number((overrides.registeredDate || '2024-06-15').slice(0, 4)),
      sold: overrides.sold !== false,
      lead: overrides.lead !== false,
      soldReason: overrides.soldReason || 'transfer + branded site',
      venue: overrides.venue || 'Afternic',
      buyerTitle: overrides.buyerTitle ?? (domain + ' — Live Product'),
      homepageState: overrides.homepageState || 'live site',
      extension: ext,
      words,
      otherExtensions: overrides.otherExtensions ?? 4,
    },
    buyerTitle: overrides.buyerTitle ?? (domain + ' — Live Product'),
    siteText: overrides.siteText || 'Autonomous product built by a new buyer.',
    search: {
      theme: overrides.theme || 'ai compute',
      kit: overrides.kit || 0,
      junk: Boolean(overrides.junk),
    },
  };
}

test('summarizeDailyTrends aggregates words, suffix/prefix roots, themes, and recent hand-reg sales while excluding junk/kits', () => {
  const snapshot = {
    schema: ins.SNAPSHOT_SCHEMA,
    status: 'ready',
    from: '2026-11-15',
    to: '2026-12-14',
    generatedAt: '2026-12-14T11:00:00.000Z',
    rows: [
      makeRow('distributedcompute.com', { words: ['distributed', 'compute'], registeredDate: '2024-02-01', otherExtensions: 8, theme: 'ai compute', buyerTitle: 'Distributed Compute Cloud' }),
      makeRow('edgecompute.com', { words: ['edge', 'compute'], registeredDate: '2025-01-10', otherExtensions: 6, theme: 'ai compute', buyerTitle: 'EdgeCompute Systems' }),
      makeRow('airtakeout.com', { words: ['air', 'takeout'], registeredDate: '2018-04-04', otherExtensions: 2, theme: 'robotics drone', buyerTitle: 'AirTakeout Drone Delivery' }),
      makeRow('airtakeaway.com', { words: ['air', 'takeaway'], registeredDate: '2019-07-09', otherExtensions: 2, theme: 'robotics drone', buyerTitle: 'AirTakeaway Drone Delivery' }),
      makeRow('spamcompute.com', { words: ['spam', 'compute'], junk: true }),
      makeRow('kitcompute.com', { words: ['kit', 'compute'], kit: 12 }),
      makeRow('buildercompute.ai', { words: ['builder', 'compute'], tape: 'builder', registeredDate: '2025-05-01' }),
    ],
  };

  const out = summarizeDailyTrends(snapshot, { tape: 'aftermarket', soldOnly: '1', tld: 'com', recentRegYears: '3', minCount: '2' });
  assert.equal(out.schema, TRENDS_SCHEMA);
  assert.equal(out.totals.matchedRows, 4);
  assert.equal(out.totals.builtRows, 4);
  assert.equal(out.totals.recentHandRegRows, 2);

  assert.equal(out.topWords[0].word, 'compute');
  assert.equal(out.topWords[0].sales, 2);
  assert.equal(out.topWords[0].recentHandRegs, 2);
  assert.equal(out.topWords[0].avgOtherExtensions, 7);

  assert.equal(out.topSuffixes[0].suffix, 'compute');
  assert.equal(out.topSuffixes[0].sales, 2);
  assert.equal(out.topPrefixes[0].prefix, 'air');
  assert.equal(out.topPrefixes[0].sales, 2);

  assert.deepEqual(out.recentHandRegSales.map(r => r.domain).sort(), ['distributedcompute.com', 'edgecompute.com']);
  assert.equal(out.recentHandRegSales.find(r => r.domain === 'edgecompute.com').ageYears, 1);
});

test('GET /api/sale-watch/daily/trends serves in-memory from dailySnapshot set and validates bad params', async () => {
  const snap = {
    schema: ins.SNAPSHOT_SCHEMA,
    status: 'ready',
    from: '2026-12-01',
    to: '2026-12-14',
    generatedAt: '2026-12-14T11:00:00.000Z',
    ledgerVersion: 22,
    windowDays: 14,
    rows: [
      makeRow('distributedcompute.com', { words: ['distributed', 'compute'], registeredDate: '2024-02-01' }),
      makeRow('meshcompute.com', { words: ['mesh', 'compute'], registeredDate: '2025-03-01' }),
    ],
  };
  const set = createDailySnapshotSet({
    windows: [14, 30],
    build: async () => snap,
  });
  await set.refresh('test');

  const routes = new Map();
  const app = { get: (p, h) => routes.set(p, h) };
  ins.registerSaleWatchInsightRoutes(app, { dailySnapshot: set });
  const handler = routes.get('/api/sale-watch/daily/trends');
  assert.equal(typeof handler, 'function');

  const call = async (query) => {
    const res = { code: 200, headers: {}, body: null, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ query }, res);
    return res;
  };

  const ok = await call({ window: '14', tape: 'aftermarket', tld: 'com' });
  assert.equal(ok.code, 200);
  assert.equal(ok.body.schema, TRENDS_SCHEMA);
  assert.equal(ok.body.windowDays, 14);
  assert.equal(ok.body.topSuffixes[0].suffix, 'compute');
  assert.equal(ok.body.recentHandRegSales.length, 2);

  const badTape = await call({ tape: 'bogus' });
  assert.equal(badTape.code, 400);
  const badWin = await call({ window: '999' });
  assert.equal(badWin.code, 400);
});
