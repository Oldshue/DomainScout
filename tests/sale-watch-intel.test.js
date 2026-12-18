'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ledger = require('../server/sale-watch-ledger');
const intel = require('../server/sale-watch-intel');
const listingSweep = require('../server/sale-watch-listing-sweep');
const marketSweep = require('../server/sale-watch-ai-market-sweep');

const EPOCH_MS = Date.UTC(2000, 0, 1);
const DAY_MS = 86400000;
const isoToDayn = iso => Math.floor((Date.parse(`${iso}T00:00:00Z`) - EPOCH_MS) / DAY_MS);

function seedLedgerDb(rows) {
  const db = new Database(':memory:');
  ledger.ensureLedgerSchema(db);
  const insert = db.prepare(`
    INSERT INTO sale_watch_ledger (id, domain, dayn, verdict, cls, dest, src, words)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const BUCKET_SPAN = 128 * (2 ** 28);
  let seq = 1;
  for (const r of rows) {
    const dayn = typeof r.dayn === 'number' ? r.dayn : isoToDayn(r.day);
    const verdict = r.verdict ?? 0;
    const len = Math.min(127, r.domain.split('.')[0].length);
    const id = ((dayn * 8 + verdict) * 128 + len) * (2 ** 28) + (seq++);
    insert.run(id, r.domain, dayn, verdict, r.cls ?? 13, r.dest ?? null, r.src ?? 0, r.words ?? '');
  }
  return db;
}

test('thesis terms persist atomically and reject invalid words', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-thesis-'));
  try {
    const defaults = intel.readThesisTerms(dir);
    assert.ok(defaults.includes('robotics'));
    assert.ok(defaults.includes('compute'));
    assert.ok(defaults.includes('agent'));

    const saved = intel.writeThesisTerms(dir, ['Robotics', 'photon', 'bad word!', 'a', 'photon']);
    assert.deepEqual(saved, ['robotics', 'photon']);
    assert.deepEqual(intel.readThesisTerms(dir), ['robotics', 'photon']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readThesisScoreboard computes 7d/30d/90d velocity, 12-week sparkline, lift, supply STR %, and TLD filter', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-thesis-str-'));
  const listingDbPath = path.join(tmpDir, 'sale_watch_listing.db');
  try {
    const ldb = new Database(listingDbPath);
    listingSweep.ensureListingSchema(ldb);
    marketSweep.ensureAiMarketSchema(ldb);
    // 10 active robotics listings across Afternic + Spaceship/Atom
    for (let i = 1; i <= 6; i += 1) {
      ldb.prepare(`INSERT INTO sale_watch_listing_sweep (domain, uday, state, checked_at) VALUES (?, 20261218, 1, ?)`).run(`alpha${i}robotics.com`, Date.now());
    }
    for (let i = 1; i <= 4; i += 1) {
      ldb.prepare(`INSERT INTO sale_watch_market_sweep (provider, domain, tld, uday, state, checked_at) VALUES ('spaceship', ?, 'ai', 20261218, 1, ?)`).run(`beta${i}robotics.ai`, Date.now());
    }
    ldb.close();

    const db = seedLedgerDb([
      { domain: 'bossrobotics.com', day: '2026-12-18', words: 'boss robotics', dest: 'Vercel' },
      { domain: 'swiftrobotics.ai', day: '2026-12-17', words: 'swift robotics', dest: 'Cloudflare' },
      { domain: 'marginrobotics.com', day: '2026-12-16', words: 'margin robotics', dest: 'Route 53' },
      { domain: 'oldrobotics.com', day: '2026-11-25', words: 'old robotics', dest: 'Cloudflare' },
      { domain: 'wayoldrobotics.com', day: '2026-10-10', words: 'way old robotics', dest: 'Cloudflare' },
      { domain: 'rivercompute.com', day: '2026-12-18', words: 'river compute', dest: 'Route 53' },
    ]);

    const all = intel.readThesisScoreboard(db, { terms: ['robotics', 'compute'], listingDbPath });
    assert.equal(all.latestDay, '2026-12-18');
    const rob = all.terms.find(t => t.word === 'robotics');
    assert.equal(rob.sold7d, 3);
    assert.equal(rob.sold30d, 4);
    assert.equal(rob.sold90d, 5);
    assert.equal(rob.weeks.length, 12);
    assert.equal(rob.weeks[11].sold, 3);
    assert.equal(rob.listedSupply, 10);
    // 4 sold in 30d -> 48 annualized / 10 supply = 480.0%
    assert.equal(rob.annualizedStrPct, 480);
    assert.ok(rob.examples.some(e => e.domain === 'bossrobotics.com'));

    // Explicit .ai filter should count only swiftrobotics.ai and only .ai supply (4)
    const aiOnly = intel.readThesisScoreboard(db, { terms: ['robotics'], tld: 'ai', listingDbPath });
    assert.equal(aiOnly.terms[0].sold7d, 1);
    assert.equal(aiOnly.terms[0].sold30d, 1);
    assert.equal(aiOnly.terms[0].listedSupply, 4);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readEmergentKeywords surfaces multi-day breakouts and rejects single-day bulk spikes & SMB noise', () => {
  const rows = [];
  // True multi-day breakout term: photonics (5 sales spread across 3 distinct days, 1 in prior 28d)
  rows.push({ domain: 'novaphotonics.com', day: '2026-12-18', words: 'nova photonics', dest: 'Vercel' });
  rows.push({ domain: 'apexphotonics.com', day: '2026-12-18', words: 'apex photonics', dest: 'Vercel' });
  rows.push({ domain: 'corephotonics.ai', day: '2026-12-16', words: 'core photonics', dest: 'Route 53' });
  rows.push({ domain: 'fluxphotonics.com', day: '2026-12-15', words: 'flux photonics', dest: 'Cloudflare' });
  rows.push({ domain: 'beamphotonics.com', day: '2026-12-15', words: 'beam photonics', dest: 'Vercel' });
  rows.push({ domain: 'oldphotonics.com', day: '2026-12-01', words: 'old photonics', dest: 'Cloudflare' });
  // Single-day bulk portfolio drop: quasar (8 sales all on ONE day -> must be filtered out!)
  for (let i = 1; i <= 8; i += 1) {
    rows.push({ domain: `bulk${i}quasar.com`, day: '2026-12-13', words: `bulk quasar`, dest: null });
  }
  // Evergreen/SMB noise: roofing (spread across multiple days -> must still be suppressed)
  for (let i = 1; i <= 6; i += 1) {
    rows.push({ domain: `city${i}roofing.com`, day: i % 2 === 0 ? '2026-12-18' : '2026-12-16', words: 'city roofing', dest: 'Wix' });
  }
  const db = seedLedgerDb(rows);
  const res = intel.readEmergentKeywords(db, { days: 7, trackedTerms: ['robotics'] });
  assert.ok(res.keywords.some(k => k.word === 'photonics'), 'photonics should rank as emergent');
  assert.ok(!res.keywords.some(k => k.word === 'quasar'), 'single-day bulk drop must be filtered out');
  assert.ok(!res.keywords.some(k => k.word === 'roofing'), 'roofing must be filtered out');
  const ph = res.keywords.find(k => k.word === 'photonics');
  assert.equal(ph.recent, 5);
  assert.equal(ph.activeDays, 3);
  assert.equal(ph.tracked, false);
  db.close();
});

test('readTopSales ranks enterprise, 1-word, .ai, Atom/Spaceship, and thesis sales above local-SMB noise', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-top-sales-'));
  const listingDbPath = path.join(tmpDir, 'sale_watch_listing.db');
  try {
    const ldb = new Database(listingDbPath);
    listingSweep.ensureListingSchema(ldb);
    ldb.prepare(`INSERT INTO sale_watch_listing_sales (domain, day, found_at, evidence_json) VALUES (?, '2026-12-18', ?, ?)`)
      .run('spark.ai', Date.now(), JSON.stringify({ lane: 'atom-listing', listed: { code: 'ATOM_LISTED' } }));
    ldb.prepare(`INSERT INTO sale_watch_listing_sales (domain, day, found_at, evidence_json) VALUES (?, '2026-12-18', ?, ?)`)
      .run('bossrobotics.com', Date.now(), JSON.stringify({ lane: 'spaceship-listing', listed: { code: 'SPACESHIP_LISTED' } }));
    ldb.close();

    const db = seedLedgerDb([
      { domain: 'spark.ai', day: '2026-12-18', words: 'spark', dest: 'MarkMonitor' },
      { domain: 'bossrobotics.com', day: '2026-12-18', words: 'boss robotics', dest: 'Vercel' },
      { domain: 'dallasmobilemechanics.com', day: '2026-12-18', words: 'dallas mobile mechanics', dest: 'Wix' },
    ]);

    const top = intel.readTopSales(db, { days: 7, trackedTerms: ['robotics'], listingDbPath });
    assert.equal(top.sales[0].domain, 'spark.ai');
    assert.ok(top.sales[0].badges.some(b => b.tag === 'ENTERPRISE'));
    assert.ok(top.sales[0].badges.some(b => b.tag === 'ATOM PREMIUM'));
    assert.ok(top.sales[0].badges.some(b => b.tag === '.AI'));

    const boss = top.sales.find(s => s.domain === 'bossrobotics.com');
    assert.ok(boss);
    assert.ok(boss.badges.some(b => b.tag === 'ROBOTICS'));
    assert.ok(boss.badges.some(b => b.tag === 'SPACESHIP'));
    assert.ok(boss.badges.some(b => b.tag === 'Vercel'));

    assert.ok(!top.sales.some(s => s.domain === 'dallasmobilemechanics.com'), 'SMB clutter should be excluded');
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registerSaleWatchIntelRoutes handles GET/POST/DELETE thesis + emergent + top-sales', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-intel-routes-'));
  try {
    const routes = new Map();
    const fakeApp = {
      get: (p, fn) => routes.set(`GET ${p}`, fn),
      post: (p, fn) => routes.set(`POST ${p}`, fn),
      delete: (p, fn) => routes.set(`DELETE ${p}`, fn),
    };
    const calls = [];
    intel.registerSaleWatchIntelRoutes(fakeApp, {
      dataDir: dir,
      runRead: async (op, params) => { calls.push({ op, params }); return { ok: true, op, params }; },
    });

    const invoke = async (key, req = {}) => {
      const out = { code: 200, body: null };
      const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
      await routes.get(key)(req, res);
      return out;
    };

    const postBad = await invoke('POST /api/sale-watch/thesis', { body: { word: '!' } });
    assert.equal(postBad.code, 400);

    const postOk = await invoke('POST /api/sale-watch/thesis', { body: { word: 'photonics' } });
    assert.equal(postOk.code, 200);
    assert.ok(postOk.body.terms.includes('photonics'));

    const getThesis = await invoke('GET /api/sale-watch/thesis', { query: { tld: 'ai' } });
    assert.equal(getThesis.code, 200);
    assert.equal(calls.at(-1).op, 'sale-watch.intel-thesis');
    assert.equal(calls.at(-1).params.tld, 'ai');
    assert.ok(calls.at(-1).params.terms.includes('photonics'));

    const delOk = await invoke('DELETE /api/sale-watch/thesis/:word', { params: { word: 'photonics' } });
    assert.equal(delOk.code, 200);
    assert.ok(!delOk.body.terms.includes('photonics'));

    const getEmergent = await invoke('GET /api/sale-watch/emergent', { query: { days: '14' } });
    assert.equal(getEmergent.code, 200);
    assert.equal(calls.at(-1).op, 'sale-watch.intel-emergent');

    const getTop = await invoke('GET /api/sale-watch/top-sales', { query: { days: '7', tld: 'com' } });
    assert.equal(getTop.code, 200);
    assert.equal(calls.at(-1).op, 'sale-watch.intel-top-sales');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
