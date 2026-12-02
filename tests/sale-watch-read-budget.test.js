'use strict';

// 2026-12-02 production: GET /api/sale-watch?q= failed with
// db-read-worker-timeout on more than half of the requests, and the 90-day
// daily snapshot never built (15 failed builds). One ledger row costs 20-65 ms
// of cold reads on the 52 GB file; a 1,000-row page took 24-83 s against a 20 s
// deadline, and the 90-day window (about 70,000 rows) 25-70 minutes against 10.
//
// These tests hold the two fixes:
//   1. the page read picks its rows from the narrow view keys, reads the full
//      rows in small chunks and stops at its deadline with a cursor, so a
//      search always answers, and paging by that cursor loses no row;
//   2. the snapshot build reads a full row only when it is new or rewritten,
//      keeps what it has read in a side file, and continues over passes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const recon = require('../server/sale-watch-reconstruction');
const store = require('../server/sale-watch-assessments');
const search = require('../server/sale-watch-search');
const ins = require('../server/sale-watch-insights');
const snap = require('../server/sale-watch-daily-snapshot');
const { registerSaleWatchRoutes } = require('../server/sale-watch');

const NOW = new Date('2026-10-28T12:00:00Z');
const TO = '2026-10-28';
const SELLER = { ns: ['ns1.dan.com', 'ns2.dan.com'], venue: 'Dan.com' };
const SITE = { active: true, parked: false, placeholder: false, status: 200 };
const dayMinus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
const silent = { warn() {} };

function insert(db, domain, day, discovery = {}, extra = {}) {
  const ev = { domain, tier: 'suspected', reportDate: day, venue: SELLER.venue, sellerNameservers: SELLER.ns, buyerNameservers: ['ns1.host.example'],
    discovery: { movement: { day, prevDay: day, previousNameservers: SELLER.ns, currentNameservers: ['ns1.host.example'], source: 'daily-zone-delegation-diff' }, structurallyMoved: true, departureDate: day, priorSiteEvidence: { status: 'parked' }, ...discovery }, ...extra };
  db.prepare(`INSERT INTO sale_watch_candidates (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, evidence_json, updated_at)
    VALUES (?, ?, ?, 'zone-seller-departure', ?, 'exited', ?, 1, ?, ?)`).run(domain, day, day, day, day, JSON.stringify(ev), `${day}T06:00:00Z`);
}

// spanDays days, perDay built names and perDay registrar transfers a day.
function fill(db, spanDays, perDay) {
  recon.ensureReconstructionSchema(db);
  search.ensureSearchSchema(db);
  for (let d = 0; d < spanDays; d += 1) {
    const day = dayMinus(TO, d);
    for (let i = 0; i < perDay; i += 1) {
      const tag = `d${d}n${i}`;
      insert(db, `built${tag}.com`, day, { buyerUse: 1, homepage: { ...SITE, title: `Built ${tag} compute team`, finalUrl: `https://built${tag}.com/` } }, { classification: 'likely-sale', buyerTitle: `Built ${tag}` });
      insert(db, `reg${tag}.com`, day, { transferEvidence: { registrarChanged: true, observedAt: `${day}T05:00:00Z` } });
    }
  }
  for (const row of db.prepare('SELECT domain, evidence_json FROM sale_watch_candidates').all()) search.writeSearchDocument(db, row.domain, row.evidence_json);
  store.storeAssessmentsSync(db, { now: NOW });
  ins.ensureInsightSchema(db);
  return db;
}

// Date.now advances `step` ms per call while fn runs: a deadline is reached without sleeping.
function withClock(step, fn) {
  const real = Date.now;
  let t = real();
  Date.now = () => { t += step; return t; };
  try { return fn(); } finally { Date.now = real; }
}

function countHydrated(fn) {
  const orig = store.hydrateStoredEntries;
  let names = 0;
  store.hydrateStoredEntries = (db, domains) => { names += domains.length; return orig(db, domains); };
  try { const value = fn(); return { value, names }; } finally { store.hydrateStoredEntries = orig; }
}

test('page read: a deadline cuts the read after whole chunks, in display order, and says so', () => {
  const db = fill(new Database(':memory:'), 20, 6);
  const full = store.readStoredLedgerEntries(db, { view: 'all', limit: 1000, now: NOW });
  assert.equal(full.entries.length, 240);
  assert.equal(full.partial, undefined, 'a read that finishes is not partial');
  const cut = withClock(40, () => store.readStoredLedgerEntries(db, { view: 'all', limit: 1000, now: NOW, budgetMs: 100 }));
  assert.equal(cut.status, 'ready');
  assert.equal(cut.partial, true);
  assert.ok(cut.entries.length >= store.HYDRATE_CHUNK && cut.entries.length < 240, `rows read before the deadline: ${cut.entries.length}`);
  assert.equal(cut.entries.length % store.HYDRATE_CHUNK, 0);
  assert.deepEqual(cut.entries.map(e => e.domain), full.entries.slice(0, cut.entries.length).map(e => e.domain), 'the rows it has are the first rows of the page');
  assert.deepEqual(cut.entries[0], full.entries[0], 'each row is the full stored entry');
  // A deadline already passed still reads one chunk: a read never answers nothing.
  const late = withClock(100000, () => store.readStoredLedgerEntries(db, { view: 'all', limit: 1000, now: NOW, budgetMs: 1 }));
  assert.equal(late.entries.length, store.HYDRATE_CHUNK);
  db.close();
});

test('page read with q: the same rows as before, cut at the deadline the same way', () => {
  const db = fill(new Database(':memory:'), 20, 6);
  for (const searchDriving of ['view', 'index']) {
    const full = store.readStoredLedgerEntries(db, { view: 'all', q: 'compute', limit: 1000, now: NOW, searchDriving });
    assert.equal(full.entries.length, 120, `${searchDriving}: every name whose site says compute`);
    assert.ok(full.entries.every(e => e.domain.startsWith('built')));
    const cut = withClock(40, () => store.readStoredLedgerEntries(db, { view: 'all', q: 'compute', limit: 1000, now: NOW, searchDriving, budgetMs: 50 }));
    assert.equal(cut.partial, true);
    assert.deepEqual(cut.entries.map(e => e.domain), full.entries.slice(0, cut.entries.length).map(e => e.domain));
  }
  db.close();
});

test('page read with q: the match list of a search is kept for its next pages when asked, and never otherwise', () => {
  const db = fill(new Database(':memory:'), 20, 6);
  const orig = search.searchCandidates;
  let passes = 0;
  search.searchCandidates = (...args) => { passes += 1; return orig(...args); };
  try {
    const opts = { view: 'all', q: 'compute', limit: 50, now: NOW, searchDriving: 'index' };
    const first = store.readStoredLedgerEntries(db, { ...opts, searchCacheMs: 60000 });
    assert.equal(passes, 1);
    assert.equal(first.more, true);
    const last = first.order.at(-1);
    const second = store.readStoredLedgerEntries(db, { ...opts, searchCacheMs: 60000, after: { date: last[1], rank: last[2], domain: last[0] } });
    assert.equal(passes, 1, 'the next page of the same search does not run the match pass again');
    assert.equal(second.search.matchesCached, true);
    assert.equal(second.entries.length, 50);
    assert.equal(second.entries.some(e => first.entries.some(f => f.domain === e.domain)), false, 'the cursor continues after the first page');
    const uncached = store.readStoredLedgerEntries(db, { ...opts, after: { date: last[1], rank: last[2], domain: last[0] } });
    assert.equal(passes, 2, 'a read that does not ask for the cache runs the match pass');
    assert.deepEqual(uncached.entries.map(e => e.domain), second.entries.map(e => e.domain));
    store.readStoredLedgerEntries(db, { ...opts, q: 'built', searchCacheMs: 60000 });
    assert.equal(passes, 3, 'another search has its own list');
  } finally { search.searchCandidates = orig; db.close(); }
});

test('page read plans: keys come from the view key or its domain index, rows by primary key; no table is scanned or sorted', () => {
  const db = fill(new Database(':memory:'), 3, 2);
  const plan = sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ view: 'all', limit: 1000, offset: 0, matched: '[]', domains: '[]', cutoff: '2026-10-01', from: '2026-10-01', to: TO }).map(r => r.detail).join(' | ');
  const order = 'ORDER BY v.report_date DESC, v.evidence_rank ASC, v.dlen ASC, v.domain ASC LIMIT @limit OFFSET @offset';
  const walk = plan(`SELECT v.domain FROM ${store.VIEWS_TABLE} v WHERE v.view = @view AND v.report_date >= @cutoff ${order}`);
  assert.match(walk, /SEARCH v USING PRIMARY KEY \(view=\? AND report_date/);
  assert.doesNotMatch(walk, /TEMP B-TREE|SCAN v/);
  const lookup = plan(`SELECT v.domain FROM ${store.VIEWS_TABLE} v INDEXED BY idx_${store.VIEWS_TABLE}_domain WHERE v.view = @view AND v.domain IN (SELECT value FROM json_each(@matched)) ${order}`);
  assert.match(lookup, new RegExp(`idx_${store.VIEWS_TABLE}_domain \\(domain=\\? AND view=\\?\\)`));
  const keys = plan(`SELECT v.domain, v.report_date, v.stamp FROM ${store.VIEWS_TABLE} v WHERE v.view = @view AND v.report_date >= @from AND v.report_date <= @to ${order.replace(' OFFSET @offset', '')}`);
  assert.match(keys, /SEARCH v USING PRIMARY KEY/);
  assert.doesNotMatch(keys, /TEMP B-TREE/);
  // The hydration statement as the module runs it.
  const seen = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => { seen.push(sql); return prepare(sql); };
  store.hydrateStoredEntries(db, ['builtd0n0.com']);
  db.prepare = prepare;
  const hydrate = plan(seen.find(sql => /FROM json_each\(@domains\) j/.test(sql)));
  assert.match(hydrate, /SEARCH a USING PRIMARY KEY \(domain=\?\)/);
  assert.match(hydrate, /SEARCH c USING INDEX sqlite_autoindex_sale_watch_candidates_1 \(domain=\?\)/);
  assert.doesNotMatch(hydrate, /SCAN a|SCAN c|TEMP B-TREE/);
  db.close();
});

test('/api/sale-watch: a read cut at its deadline answers 200 with a cursor, and the cursor walk returns every row exactly once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-read-budget-'));
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({ entries: [] }), 'utf8');
  // Six names a day: the cut (every 50 rows) falls inside a day, where the
  // store's order (rank, then length, then name) differs from the page's (name).
  const db = fill(new Database(':memory:'), 20, 6);
  const mockRes = () => { const res = { statusCode: 200, headers: {}, body: null }; res.set = (k, v) => { res.headers[k] = v; return res; }; res.status = c => { res.statusCode = c; return res; }; res.json = b => { res.body = b; return res; }; return res; };
  const budgets = [];
  const routes = new Map();
  registerSaleWatchRoutes({ get(p, h) { routes.set(p, h); } }, {
    ledgerPath, discoveryPath: path.join(dir, 'discovery.json'),
    // Every read is cut after its first chunk, as a cold production read is.
    reconstructionLoader: query => { budgets.push(query.budgetMs); return withClock(100000, () => recon.readReconstructionPage(db, { ...query, now: NOW })); },
    reconstructionCoverage: () => recon.reconstructionCoverage(db),
  });
  const get = async query => { const res = mockRes(); await routes.get('/api/sale-watch')({ query }, res); return res; };
  try {
    for (const q of ['', 'compute']) {
      const expected = store.readStoredLedgerEntries(db, { view: 'all', q, limit: 1000, now: NOW }).entries.map(e => e.domain);
      const got = [];
      let cursor = null;
      let pages = 0;
      do {
        const res = await get({ view: 'all', ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) });
        assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 200));
        for (const e of [...res.body.entries, ...res.body.excludedEntries]) got.push(e.domain);
        cursor = res.body.pagination.nextCursor;
        if (cursor) assert.equal(res.body.pagination.partial, true, 'a page cut at the deadline is marked');
        pages += 1;
        assert.ok(pages < 40, 'the walk ends');
      } while (cursor);
      assert.ok(pages > 1, 'the read was cut and continued');
      assert.equal(got.length, new Set(got).size, `q="${q}": no row twice`);
      assert.deepEqual([...got].sort(), [...expected].sort(), `q="${q}": every row of the view, once`);
    }
    assert.ok(budgets.length && budgets.every(b => Number.isFinite(b) && b > 0 && b < 20000), 'every page read carries a deadline under the lane timeout');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('view rows are stamped by the write that placed them; an older store gains the column without a rewrite', () => {
  const db = fill(new Database(':memory:'), 2, 1);
  assert.equal(store.viewsHaveStamp(db), true);
  const keys = store.readViewKeys(db, { view: 'probable', from: dayMinus(TO, 1), to: TO });
  assert.ok(keys.length > 0);
  assert.ok(keys.every(k => typeof k.stamp === 'string' && k.stamp === NOW.toISOString()), 'stamp is the assessed_at of the write');
  // A store created before the column: rows read with a null stamp until rewritten.
  const old = new Database(':memory:');
  recon.ensureReconstructionSchema(old);
  search.ensureSearchSchema(old);
  store.ensureAssessmentSchema(old);
  old.exec(`ALTER TABLE ${store.VIEWS_TABLE} DROP COLUMN stamp`);
  old.prepare(`INSERT INTO ${store.VIEWS_TABLE} (view, report_date, evidence_rank, dlen, domain) VALUES ('probable', ?, 1, 9, 'older.com')`).run(TO);
  assert.equal(store.viewsHaveStamp(old), false);
  assert.deepEqual(store.readViewKeys(old, { view: 'probable', from: TO, to: TO }), [{ domain: 'older.com', reportDate: TO, stamp: null }]);
  store.ensureAssessmentSchema(old);
  assert.equal(store.viewsHaveStamp(old), true);
  assert.deepEqual(store.readViewKeys(old, { view: 'probable', from: TO, to: TO }), [{ domain: 'older.com', reportDate: TO, stamp: null }]);
  db.close(); old.close();
});

test('90-day snapshot builds over several bounded passes, resumes where it stopped, and equals the full read', () => {
  const db = fill(new Database(':memory:'), 95, 2);
  ins._clearWindowCache();
  const legacy = ins.readDailyRows(db, { from: dayMinus(TO, 89), to: TO, now: NOW });
  assert.equal(legacy.rows.length, 180);
  const cache = ins.memoryRowCache();
  const passes = [];
  let snapshot = null;
  for (let i = 0; i < 20 && !snapshot; i += 1) {
    const { value, names } = countHydrated(() => withClock(60, () => ins.buildDailySnapshot(db, { now: NOW, days: 90, budgetMs: 61, refreshMs: 0, cache })));
    passes.push({ status: value.status, names, progress: value.progress || null });
    if (value.status === 'ready') snapshot = value;
  }
  assert.ok(snapshot, `built within 20 passes: ${JSON.stringify(passes)}`);
  const building = passes.filter(p => p.status === 'building');
  assert.ok(building.length >= 2, `more than one pass was needed: ${JSON.stringify(passes)}`);
  for (const p of building) { assert.ok(p.progress.read > 0); assert.equal(p.progress.rows, p.progress.cached + p.progress.remaining); }
  // Resumable: over all passes each name was read exactly once.
  const windowNames = new Set(ins.LEDGER_VIEWS.flatMap(view => store.readViewKeys(db, { view, from: dayMinus(TO, 89), to: TO }).map(k => k.domain)));
  assert.equal(passes.reduce((n, p) => n + p.names, 0), windowNames.size, 'no row is read twice across passes');
  assert.ok(building.every((p, i) => i === 0 || p.progress.cached > building[i - 1].progress.cached), 'each pass starts where the last stopped');
  // The same snapshot the full read produces.
  assert.equal(snapshot.windowDays, 90);
  assert.equal(snapshot.rows.length, legacy.rows.length);
  assert.deepEqual(snapshot.rows, legacy.rows);
  assert.deepEqual(snapshot.searchDocs, legacy.searchDocs);
  assert.deepEqual(snapshot.readErrors, []);
  // The shorter windows are served from the same rows without reading any.
  for (const days of [14, 30]) {
    const r = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days, refreshMs: 0, cache }));
    assert.equal(r.value.status, 'ready');
    assert.equal(r.value.rows.length, days * 2);
    assert.equal(r.names, 0, `${days}-day window reads no row the 90-day build already read`);
  }
  db.close();
});

test('a rebuilt snapshot reads only the names rewritten since; a removed name drops out without a read', () => {
  const db = fill(new Database(':memory:'), 30, 2);
  const cache = ins.memoryRowCache();
  const first = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 30, refreshMs: 0, cache }));
  assert.equal(first.value.status, 'ready');
  assert.ok(first.names >= 60);
  const again = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 30, refreshMs: 0, cache }));
  assert.equal(again.names, 0, 'nothing changed: nothing read');
  assert.equal(again.value.ledgerVersion, first.value.ledgerVersion);
  // One name's evidence changes and is assessed again (a later write, a new stamp).
  const domain = 'regd3n0.com';
  const ev = JSON.parse(db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?').get(domain).evidence_json);
  ev.buyerTitle = 'Renamed company';
  db.prepare('UPDATE sale_watch_candidates SET evidence_json = ?, probe_count = probe_count + 1 WHERE domain = ?').run(JSON.stringify(ev), domain);
  const later = new Date(NOW.getTime() + 60000);
  store.assessDomains(db, [domain], { now: later });
  const changed = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 30, refreshMs: 0, cache }));
  assert.equal(changed.names, 1, 'only the rewritten name is read');
  assert.equal(changed.value.rows.find(r => r.domain === domain).buyerTitle, 'Renamed company');
  ins._clearWindowCache();
  assert.deepEqual(changed.value.rows, ins.readDailyRows(db, { from: dayMinus(TO, 29), to: TO, now: NOW }).rows);
  // A name removed from the feed drops out without a read.
  db.prepare('DELETE FROM sale_watch_candidates WHERE domain = ?').run('regd5n1.com');
  const removed = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 30, refreshMs: 0, cache }));
  assert.equal(removed.names, 0);
  assert.equal(removed.value.rows.some(r => r.domain === 'regd5n1.com'), false);
  assert.equal(removed.value.rows.length, changed.value.rows.length - 1);
  db.close();
});

test('rows cached longer than a day are read again a slice at a time', () => {
  const db = fill(new Database(':memory:'), 14, 2);
  const cache = ins.memoryRowCache();
  ins.buildDailySnapshot(db, { now: NOW, days: 14, refreshMs: 0, cache });
  const real = Date.now;
  Date.now = () => real() + ins.SNAPSHOT_ROW_TTL_MS + 60000;
  try {
    const r = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 14, cache }));
    assert.equal(r.value.status, 'ready');
    assert.ok(r.names >= 28, `aged rows were read again: ${r.names}`);
    const next = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 14, cache }));
    assert.equal(next.names, 0, 'freshly read rows are not read again');
  } finally { Date.now = real; }
  db.close();
});

test('the row cache is a side file beside the database: a new process continues instead of starting over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-row-cache-'));
  const file = path.join(dir, 'sale_watch.db');
  try {
    fill(new Database(file), 30, 2).close();
    // First process: one pass, cut at its deadline.
    let db = new Database(file, { readonly: true });
    const p1 = countHydrated(() => withClock(60, () => ins.buildDailySnapshot(db, { now: NOW, days: 30, budgetMs: 61, refreshMs: 0 })));
    assert.equal(p1.value.status, 'building');
    assert.ok(p1.names > 0);
    assert.ok(fs.existsSync(path.join(dir, ins.SNAPSHOT_ROWS_FILE)), 'rows are kept beside the database');
    ins.snapshotRowCache(db).close();
    db.close();
    // Second process (a new read-only handle): finishes, reading only the rest.
    db = new Database(file, { readonly: true });
    const p2 = countHydrated(() => ins.buildDailySnapshot(db, { now: NOW, days: 30, refreshMs: 0 }));
    assert.equal(p2.value.status, 'ready');
    assert.equal(p2.value.incremental.cache, 'file');
    assert.equal(p1.names + p2.names, p2.value.incremental.keys, 'the second handle read only what the first had not');
    assert.equal(p2.value.rows.length, 60);
    ins._clearWindowCache();
    assert.deepEqual(p2.value.rows, ins.readDailyRows(db, { from: dayMinus(TO, 29), to: TO, now: NOW }).rows);
    ins.snapshotRowCache(db).close();
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot store: a build in passes is progress, not a failure; it continues at once and the health check says how far it is', async () => {
  const timers = [];
  let step = 0;
  const answers = [
    { status: 'building', progress: { rows: 70000, cached: 4000, read: 4000, remaining: 66000 } },
    { status: 'building', progress: { rows: 70000, cached: 8000, read: 4000, remaining: 62000 } },
  ];
  const ready = { schema: ins.SNAPSHOT_SCHEMA, status: 'ready', generatedAt: new Date().toISOString(), ledgerVersion: 'x', windowDays: 90, from: dayMinus(TO, 89), to: TO, rows: [], searchDocs: {} };
  const st = snap.createDailySnapshotStore({ file: null, log: silent, checkName: 'daily-snapshot-90d',
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; }, clearTimer() {},
    build: async () => (step < answers.length ? answers[step++] : ready) });
  const first = await st.refresh('test');
  assert.equal(first.ok, false);
  assert.deepEqual({ rows: first.building.rows, cached: first.building.cached, remaining: first.building.remaining }, { rows: 70000, cached: 4000, remaining: 66000 });
  assert.equal(st._state.failures, 0, 'a pass that read rows is not a failed build');
  assert.equal(st._state.lastError, null);
  assert.ok(timers.at(-1).ms <= 5000, `the next pass follows at once (${timers.at(-1).ms} ms), not after a failure backoff`);
  assert.deepEqual(st.freshnessCheck(), { name: 'daily-snapshot-90d', status: 'pending', detail: 'first snapshot building: 4000 of 70000 rows read' });
  await st.refresh('retry');
  assert.match(st.freshnessCheck().detail, /8000 of 70000 rows read/);
  const done = await st.refresh('retry');
  assert.equal(done.ok, true);
  assert.equal(st._state.building, null);
  assert.equal(st.freshnessCheck().status, 'ok');
});

test('snapshot store: passes that read nothing are a failure with the reason, not an endless quiet loop', async () => {
  const timers = [];
  const st = snap.createDailySnapshotStore({ file: null, log: silent,
    setTimer: (fn, ms) => { timers.push(ms); return { unref() {} }; }, clearTimer() {},
    build: async () => ({ status: 'building', progress: { rows: 100, cached: 10, read: 0, remaining: 90 } }) });
  await st.refresh('a'); await st.refresh('b');
  assert.equal(st._state.failures, 0);
  const third = await st.refresh('c');
  assert.equal(third.ok, false);
  assert.equal(st._state.failures, 1);
  assert.match(st._state.lastError, /not advancing \(90 of 100 rows still to read\)/);
  assert.equal(timers.at(-1), snap.BACKOFF_MS[0], 'the failure goes to the backoff');
  assert.equal(st.freshnessCheck().status, 'stale');
  assert.match(st.freshnessCheck().detail, /1 failed builds \(snapshot build is not advancing/);
});
