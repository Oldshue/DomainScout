'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const trends = require('../server/sale-watch-trends');
const search = require('../server/sale-watch-search');

function fixture(filename = ':memory:') {
  const db = new Database(filename);
  db.exec(`CREATE TABLE sale_watch_search_docs (
    id INTEGER PRIMARY KEY, domain TEXT UNIQUE, name TEXT, label_words TEXT, site TEXT, theme TEXT, report_day TEXT, tld TEXT,
    site_class TEXT, buyer_use INTEGER, destination_url TEXT, destination_title TEXT,
    junk INTEGER, kit INTEGER, expiry_origin INTEGER, seller_origin INTEGER, seller_provider TEXT, search_version TEXT, updated_at INTEGER
  ); CREATE INDEX idx_sale_watch_search_docs_census ON sale_watch_search_docs(report_day, domain, tld, site_class, buyer_use);
  CREATE TABLE sale_watch_meta (key TEXT PRIMARY KEY, value TEXT);`);
  const add = db.prepare(`INSERT INTO sale_watch_search_docs
    (domain,label_words,report_day,tld,site_class,buyer_use,destination_url,destination_title,junk,kit,expiry_origin,seller_origin,seller_provider,search_version)
    VALUES (@domain,@words,@day,@tld,@site,@buyer,@url,@title,@junk,@kit,@expiry,@seller,@provider,@version)`);
  const row = (domain, words, day, extra = {}) => add.run({
    domain, words, day, tld: domain.split('.').slice(1).join('.'), site: null, buyer: 0,
    url: `https://${domain}/`, title: null, junk: 0, kit: 0, expiry: 0, seller: 1, provider: 'Fixture Seller',
    version: search.SEARCH_VERSION, ...extra,
  });
  row('brasslantern.com', 'brass lantern', '2026-12-16', { site: 'built', buyer: 1, title: 'Brass Lantern' });
  row('paperlantern.ai', 'paper lantern', '2026-12-10');
  row('oldlantern.com', 'old lantern', '2026-11-12');
  row('orchardpath.com', 'orchard path', '2026-12-05');
  row('orchardlane.com', 'orchard lane', '2026-11-01');
  row('orchardhouse.io', 'orchard house', '2026-10-25');
  row('thistlegrove.net', 'thistle grove', '2026-10-18');
  row('copperfield.com', 'copper field', '2026-12-15', { site: 'built', buyer: 1 });
  row('thistlebay.com', 'thistle bay', '2026-12-14');
  row('lanternbatch.com', 'lantern batch', '2026-12-13', { kit: 1 });
  row('lanternspam.com', 'lantern spam', '2026-12-12', { junk: 1 });
  row('lanternrenewal.com', 'lantern renewal', '2026-12-11', { expiry: 1 });
  row('lantern.xyz', 'lantern', '2026-12-10');
  row('lantern.shop', 'lantern', '2026-12-09');
  row('lantern.info', 'lantern', '2026-12-08');
  row('bulknoise.casino', 'bulk noise', '2026-12-16', { seller: 0, provider: null });
  return db;
}

test('exact segmented words aggregate with prior-window lift without inventing related roots', () => {
  const db = fixture();
  const out = trends.readSaleWatchTrends(db, { days: 30, limit: 200 }, { now: () => Date.parse('2026-12-16T12:00:00Z') });
  const lantern = out.keywords.find(row => row.keyword === 'lantern');
  assert.deepEqual({ current: lantern.currentCount, prior: lantern.priorCount, delta: lantern.delta, lift: lantern.liftRatio }, { current: 2, prior: 1, delta: 1, lift: 2 });
  assert.equal(lantern.salesCount, 2);
  assert.equal(lantern.departureCount, 2);
  assert.equal(lantern.builtCount, 1);
  assert.equal(lantern.examples[0].destinationTitle, 'Brass Lantern');
  assert.equal(out.keywords.some(row => row.keyword === 'thistles'), false);
  assert.equal(out.keywords.some(row => row.keyword === 'thistle'), true);
  db.close();
});

test('.xyz/.shop/.info have zero weight and kit, spam, and expiry-origin rows are excluded honestly', () => {
  const db = fixture();
  const out = trends.readSaleWatchTrends(db, { days: 30, q: 'lantern' });
  assert.equal(out.keywords[0].salesCount, 2);
  assert.equal(out.meta.excludedLowQualityTldRows, 3);
  assert.deepEqual(out.keywords[0].tldBreakdown, { com: 1, ai: 1, io: 0, other: 0 });
  const zero = trends.readSaleWatchTrends(db, { days: 30, tld: 'xyz' });
  assert.deepEqual(zero.keywords, []);
  db.close();
});

test('built scope changes current/prior counts and examples while retaining salesCount and builtCount', () => {
  const db = fixture();
  const out = trends.readSaleWatchTrends(db, { days: 30, scope: 'built', q: 'lantern' });
  const row = out.keywords[0];
  assert.equal(row.currentCount, 1);
  assert.equal(row.priorCount, 0);
  assert.equal(row.isNew, true);
  assert.equal(row.salesCount, 2);
  assert.equal(row.builtCount, 1);
  assert.deepEqual(row.tldBreakdown, { com: 1, ai: 0, io: 0, other: 0 });
  assert.ok(row.examples.every(example => example.built));
  db.close();
});

test('default seller scope excludes unprobed departure junk while all keeps an explicit diagnostic view', () => {
  const db = fixture();
  const clean = trends.readSaleWatchTrends(db, { days: 30, q: 'bulk' });
  assert.deepEqual(clean.keywords, []);
  const all = trends.readSaleWatchTrends(db, { days: 30, scope: 'all', q: 'bulk' });
  assert.equal(all.keywords[0].currentCount, 1);
  assert.equal(all.keywords[0].salesCount, 0);
  assert.equal(all.keywords[0].departureCount, 1);
  db.close();
});

test('coverage is partial until two equal windows are actually indexed', () => {
  const db = fixture();
  assert.equal(trends.readSaleWatchTrends(db, { days: 30 }).meta.coverage, 'complete');
  db.prepare("UPDATE sale_watch_search_docs SET search_version = 'older' WHERE domain = 'orchardlane.com'").run();
  const stale = trends.readSaleWatchTrends(db, { days: 30, sort: 'built' });
  assert.equal(stale.meta.coverage, 'partial');
  assert.equal(stale.meta.indexedRowsAcrossComparison + 1, stale.meta.totalRowsAcrossComparison);
  db.prepare('UPDATE sale_watch_search_docs SET search_version = ?').run(search.SEARCH_VERSION);
  db.prepare("DELETE FROM sale_watch_search_docs WHERE report_day < '2026-12-01'").run();
  assert.equal(trends.readSaleWatchTrends(db, { days: 30, sort: 'count' }).meta.coverage, 'partial');
  db.close();
});

test('materialized summary preserves counts, lift, TLD mix, and examples without scanning documents on reads', async () => {
  const db = fixture();
  const built = await trends.rebuildTrendSummary(db, { batch: 3 });
  assert.equal(built.summary, true);
  assert.ok(built.indexed > 0);
  const out = trends.readSaleWatchTrends(db, { days: 30, q: 'lantern' });
  assert.deepEqual({ current: out.keywords[0].currentCount, prior: out.keywords[0].priorCount, built: out.keywords[0].builtCount }, { current: 2, prior: 1, built: 1 });
  assert.deepEqual(out.keywords[0].tldBreakdown, { com: 1, ai: 1, io: 0, other: 0 });
  assert.equal(out.keywords[0].examples[0].domain, 'brasslantern.com');
  db.prepare('DELETE FROM sale_watch_search_docs').run();
  assert.equal(trends.readSaleWatchTrends(db, { days: 30, q: 'lantern', sort: 'count' }).keywords[0].currentCount, 2);
  db.close();
});

test('a file-backed summary resumes its committed cursor after a worker restart', async () => {
  const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'sale-trends-resume-'));
  const filename = path.join(directory, 'sale_watch.db');
  let db = fixture(filename);
  await assert.rejects(trends.rebuildTrendSummary(db, { batch: 3, onBatch: () => { throw new Error('restart'); } }), /restart/);
  db.close();
  assert.equal(fs.existsSync(path.join(directory, 'sale_watch_trends_work.db')), true);
  db = new Database(filename);
  const built = await trends.rebuildTrendSummary(db, { batch: 3 });
  assert.equal(built.examined, 16);
  assert.equal(trends.readSaleWatchTrends(db, { days: 30, q: 'lantern' }).keywords[0].currentCount, 2);
  db.close();
  assert.equal(fs.existsSync(path.join(directory, 'sale_watch_trends_work.db')), false);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('route validates parameters, calls the loader, and remains behind the shared API auth middleware', async () => {
  const routes = new Map();
  trends.registerSaleWatchTrendRoutes({ get: (route, handler) => routes.set(route, handler) }, { loader: async query => ({ query }) });
  const call = async query => {
    const out = { code: 200, body: null };
    await routes.get('/api/sale-watch/trends')({ query }, { set() {}, status(code) { out.code = code; return this; }, json(body) { out.body = body; return this; } });
    return out;
  };
  assert.equal((await call({ days: '9' })).code, 400);
  assert.equal((await call({ days: '7', scope: 'built', limit: '999' })).body.query.limit, 200);
  const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  assert.ok(source.indexOf('app.use(requireAuth)') < source.indexOf("registerSaleWatchTrendRoutes(app"));
  assert.match(source, /if \(req\.path\.startsWith\('\/api\/'\) && agentTokenAllowed\(req\)\) return next\(\)/);
});

test('search documents persist exact label words and indexed spam/destination facts', () => {
  const doc = search.buildSearchDocument('copperlantern.com', { assessment: { contentQuality: 'spam' }, buyerUrl: 'https://copperlantern.com/welcome', buyerTitle: 'Copper Lantern' });
  assert.ok(doc.labelWords.includes('copper'));
  assert.ok(doc.labelWords.includes('lantern'));
  assert.equal(doc.labelWords.includes('copperlantern'), false);
  assert.equal(doc.junk, true);
  const facts = search.censusFacts({ buyerUrl: 'https://copperlantern.com/welcome', buyerTitle: 'Copper Lantern' });
  assert.equal(facts.destinationUrl, 'https://copperlantern.com/welcome');
  assert.equal(facts.destinationTitle, 'Copper Lantern');
  assert.equal(facts.sellerOrigin, 0);
  const sellerFacts = search.censusFacts({ sellerNameservers: ['ns1.brandpa.com', 'ns2.brandpa.com'] });
  assert.equal(sellerFacts.sellerOrigin, 1);
  assert.equal(sellerFacts.sellerProvider, 'BrandPa');
});

test('frontend exposes a direct one-click Sale Trends stream and drill-down', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  const ui = fs.readFileSync(path.join(__dirname, '../public/js/sale-watch-trends.js'), 'utf8');
  assert.match(html, /data-stream="_sale_trends"[^>]*>[\s\S]*?Sale Trends/);
  assert.match(html, /7d[\s\S]*14d[\s\S]*30d[\s\S]*End-User Sellers[\s\S]*Buyer-Built Only[\s\S]*All Departures/);
  assert.match(appJs, /stream === '_sale_trends'[\s\S]*showSaleTrendsPanel/);
  assert.match(ui, /stream=_salewatch&q=/);
});

test('a versioned trend read model starts backfilling without waiting for a probe wave', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(source, /pass: 'search-startup'/);
  assert.match(source, /assessments: false, probeBacklog: false, candidateKeys: false/);
  assert.match(source, /destinationDays: false, ledger: false, purgeOrphans: false/);
  assert.match(source, /trendsOnly: true, sinceDays: 60, batch: 1000, summaryBatch: 1000/);
  assert.ok(source.indexOf("pass: 'search-startup'") < source.indexOf("runScheduledProbeWave('startup')"));
});
