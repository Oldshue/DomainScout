'use strict';

// Production-shaped regressions for the freshness reasons of 2026-12-02:
//   - the WAL stood at 1.7 GB (20.9 GB the day before) because one window
//     statement in the indexer worker walked the whole 30-day window (48
//     minutes) and its read snapshot kept the log from being checkpointed;
//     the same statement kept the seller-departure queues from running;
//   - seven seller departures the registry had answered as expiring counted
//     as "unchecked" for the 45 days until their next look;
//   - a failed registry read was stored as the name's registry record, so the
//     name waited behind every recheck for its next read, and one 429 put a
//     registry out of use for an hour.
// File-backed databases where the behaviour depends on the WAL or the keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const recon = require('../server/sale-watch-reconstruction');
const keys = require('../server/sale-watch-candidate-keys');
const store = require('../server/sale-watch-assessments');
const search = require('../server/sale-watch-search');
const sweep = require('../server/sale-watch-rdap-sweep');
const fresh = require('../server/sale-watch-freshness');
const discovery = require('../server/sale-watch-discovery');

function open(name = 'sale_watch.db') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sale-watch-fresh-causes-'));
  const db = new Database(path.join(dir, name));
  db.pragma('busy_timeout = 30000');
  recon.configureSaleWatchDb(db);
  recon.ensureReconstructionSchema(db);
  search.ensureSearchSchema(db);
  return db;
}

function prevDay(day) {
  const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10);
}

const AFTERNIC = ['ns1.afternic.com', 'ns2.afternic.com'];
const DESTINATIONS = {
  hosting: ['ns1.digitalocean.com', 'ns2.digitalocean.com'],
  other: ['ns1.buyers-own-dns.example', 'ns2.buyers-own-dns.example'],
  registrar: ['ns11.domaincontrol.com', 'ns12.domaincontrol.com'],
  dropped: [],
};

function insert(db, domain, { day, cls = 'seller', dest = 'hosting', probeCount = 0, state = 'exited', discovery: extra = {} } = {}) {
  const current = DESTINATIONS[dest];
  const evidence = {
    domain, tier: 'suspected', sellerNameservers: AFTERNIC, buyerNameservers: current, reportDate: day, venue: 'Afternic',
    discovery: {
      structurallyMoved: true, departureDate: day,
      movement: { kind: dest === 'dropped' ? 'dropped' : 'changed', day, prevDay: prevDay(day), previousNameservers: AFTERNIC, currentNameservers: current,
        previousClass: cls, currentClass: dest === 'dropped' ? null : dest, cohortSize: 1, source: 'daily-zone-delegation-diff' },
      ...extra,
    },
  };
  db.prepare(`INSERT INTO sale_watch_candidates
    (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, probe_priority, evidence_json, updated_at)
    VALUES (?, ?, ?, 'zone-seller-departure', ?, ?, ?, ?, -90, ?, ?)`).run(domain, prevDay(day), day, day, state, `${day}T00:00:00.000Z`, probeCount, JSON.stringify(evidence), `${day}T00:00:00Z`);
}

const goodRdap = at => ({ checkedAt: at, registrar: 'Seller Registrar', registrarId: '1', transferAt: null, pendingTransfer: false, statuses: [], events: [{ action: 'registration', date: '2019-01-01T00:00:00Z' }] });

// ── Seller backlog ───────────────────────────────────────────────────────

test('a seller departure the registry answered as expiring is checked: it does not hold the seller backlog for 45 days', async () => {
  const db = open();
  const now = '2026-12-02T14:00:00.000Z';
  // The seven of 2026-12-02 (camgo.net, simay.net, ...): left Afternic, registry status redemption period.
  const expiring = ['camgo.net', 'fiyerostinyangelsfund.org', 'francescatalenti.net', 'liveyourfaithministries.org', 'maano.net', 'simay.net', 'triumphboxing.net'];
  for (const d of expiring) insert(db, d, { day: '2026-12-02', dest: 'dropped' });
  insert(db, 'stillunread.com', { day: '2026-12-02' });
  db.prepare("INSERT INTO sale_watch_movement_imports(day, source_signature, imported_at, departures, queued, summary_json) VALUES ('2026-12-02', 'sig', '2026-12-02T11:50:34.136Z', 8, 8, '{}')").run();
  keys.ensureSellerUncheckedIndex(db);
  assert.equal(fresh.readSellerBacklog(db, Date.parse(now)).unchecked, 8);

  const inspectRdap = async domain => (domain === 'stillunread.com'
    ? { error: 'fetch failed', checkedAt: now }
    : { ...goodRdap(now), statuses: ['redemption period'] });
  const result = await sweep.rdapSweep(db, { now, minIntervalMs: 0, inspectRdap, requeue: false });
  assert.equal(result.expirations, 7);
  for (const d of expiring) {
    const row = db.prepare('SELECT state, outcome, probe_count, next_probe_at FROM sale_watch_candidates WHERE domain = ?').get(d);
    assert.deepEqual({ state: row.state, outcome: row.outcome, probes: row.probe_count }, { state: 'parked-watch', outcome: 'expiration', probes: 0 });
    assert.ok(row.next_probe_at > '2027-01-15', 'next look 45 days out');
  }
  // Before: 7 unchecked, for the 45 days. Now only the name whose read failed.
  const backlog = fresh.readSellerBacklog(db, Date.parse(now));
  assert.equal(backlog.unchecked, 1);
  assert.equal(fresh.readSellerRegistryBacklog(db, Date.parse(now)), 1);
  // The partial index answers the count, and the previous index is gone.
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ${keys.TABLE} k INDEXED BY ${keys.SELLER_UNCHECKED_INDEX}
    WHERE ${keys.keySellerUncheckedSql('k')} AND k.exit_observed_day >= '2026-11-18'`).all().map(r => r.detail).join(' | ');
  assert.match(plan, /idx_sale_watch_candidate_keys_seller_unchecked2/);
  db.close();
});

test('the unchecked-seller index is rebuilt under its new name and the old one is dropped', () => {
  const db = open();
  insert(db, 'one.com', { day: '2026-12-02' });
  // A database from before the change: the old index, with the old predicate.
  db.exec(`CREATE INDEX idx_${keys.TABLE}_seller_unchecked ON ${keys.TABLE} (exit_observed_day, domain)
    WHERE (seller_dep = 1 AND live = 1 AND eligible = 1 AND (rdap_at IS NULL OR COALESCE(probe_count, 0) = 0))`);
  assert.equal(keys.sellerUncheckedIndexReady(db), false, 'the old index does not count as the new one');
  // Until the indexer builds the new one the count is read from the old index
  // (never the whole seller index), with the new rule applied on top.
  insert(db, 'expiring.com', { day: '2026-12-02', state: 'parked-watch', discovery: { rdap: { checkedAt: '2026-12-02T11:24:04.254Z', statuses: ['redemption period'], registrar: 'R' } } });
  const source = keys.sellerUncheckedSource(db, 'k');
  assert.equal(source.index, 'idx_sale_watch_candidate_keys_seller_unchecked');
  const interim = db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ${keys.TABLE} k INDEXED BY ${source.index} WHERE ${source.where} AND k.exit_observed_day >= '2026-11-18'`).all().map(r => r.detail).join(' | ');
  assert.match(interim, /USING INDEX idx_sale_watch_candidate_keys_seller_unchecked \(exit_observed_day>\?\)/);
  assert.equal(fresh.readSellerBacklog(db, Date.parse('2026-12-02T14:00:00Z')).unchecked, 1, 'the expiring name is not counted');
  assert.equal(keys.ensureSellerUncheckedIndex(db), true);
  assert.equal(keys.ensureSellerUncheckedIndex(db), false);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%seller_unchecked%'").all().map(r => r.name);
  assert.deepEqual(names, ['idx_sale_watch_candidate_keys_seller_unchecked2']);
  assert.equal(fresh.readSellerBacklog(db, Date.parse('2026-12-02T14:00:00Z')).unchecked, 1);
  db.close();
});

// ── Registry reads ───────────────────────────────────────────────────────

test('first registry reads go to hosting and private destinations before registrar-default and dropped names', async () => {
  const db = open();
  const now = '2026-12-02T12:00:00.000Z';
  db.transaction(() => {
    // A day's shape: most departures go to a registrar's default nameservers or drop.
    for (let i = 0; i < 40; i += 1) insert(db, `a-default${String(i).padStart(2, '0')}.com`, { day: '2026-12-02', dest: 'registrar' });
    for (let i = 0; i < 10; i += 1) insert(db, `b-dropped${i}.com`, { day: '2026-12-02', dest: 'dropped' });
    for (let i = 0; i < 6; i += 1) insert(db, `y-hosting${i}.com`, { day: '2026-12-02', dest: 'hosting' });
    for (let i = 0; i < 4; i += 1) insert(db, `z-private${i}.com`, { day: '2026-12-01', dest: 'other' });
  })();
  const seen = [];
  const inspectRdap = async domain => { seen.push(domain); return goodRdap(now); };
  // A sweep that can read 12 names: by name order none of the 10 would be reached.
  const first = await sweep.rdapSweep(db, { now, limit: 12, concurrency: 1, minIntervalMs: 0, inspectRdap, requeue: false });
  assert.equal(first.checked, 12);
  assert.equal(first.sellerUnreadFirst, 10);
  assert.deepEqual(seen.slice(0, 10).map(d => d.slice(0, 9)).sort(), [...Array(6).fill('y-hosting'), ...Array(4).fill('z-private')].sort(), seen.join(','));
  // Newest departure first inside the group, then the registrar-default names.
  assert.ok(seen.slice(0, 6).every(d => d.startsWith('y-hosting')));
  assert.ok(seen.slice(10).every(d => d.startsWith('a-default')));
  // The rest follow on the next sweeps; nobody is read twice.
  await sweep.rdapSweep(db, { now, limit: 60, concurrency: 1, minIntervalMs: 0, inspectRdap, requeue: false });
  assert.equal(new Set(seen).size, 60);
  assert.equal(seen.length, 60);
  db.close();
});

test('a failed first read keeps the name unread, first in line and counted by freshness; the repair puts stored failures back', async () => {
  const db = open();
  const now = '2026-12-02T12:00:00.000Z';
  keys.ensureSellerUncheckedIndex(db);
  // 2026-12-01: rdap.org answered 403/429 and the failure was stored as the registry record.
  const rateLimited = { checkedAt: '2026-12-01T13:20:00.000Z', sourceUrl: 'https://rdap.org/domain/x', lastChangedAt: null, statuses: [], registrar: null, error: 'Registry rate limit; retry scheduled' };
  insert(db, 'faulted-1201.com', { day: '2026-12-01', probeCount: 1, discovery: { rdap: rateLimited } });
  insert(db, 'screen-mee.com', { day: '2026-11-30', probeCount: 2, discovery: { rdap: { ...rateLimited, error: 'fetch failed' } } });
  insert(db, 'gone-404.com', { day: '2026-12-01', probeCount: 1, discovery: { rdap: { ...rateLimited, error: '404 Not Found' } } });
  insert(db, 'read-fine.com', { day: '2026-12-01', probeCount: 1, discovery: { rdap: goodRdap('2026-12-02T11:00:00.000Z'), rdapCheckedAt: '2026-12-02T11:00:00.000Z' } });
  const rdapAt = d => db.prepare(`SELECT rdap_at FROM ${keys.TABLE} WHERE domain = ?`).get(d).rdap_at;
  assert.ok(rdapAt('faulted-1201.com'), 'before: the failure counts as a check');

  const repaired = sweep.requeueFailedRegistryReads(db, { cutoff: '2026-11-18' });
  assert.deepEqual({ examined: repaired.examined, requeued: repaired.requeued, done: repaired.done }, { examined: 4, requeued: 2, done: true });
  assert.equal(rdapAt('faulted-1201.com'), null);
  assert.equal(rdapAt('screen-mee.com'), null);
  // They count as unchecked from the moment they were put back, not from the day they left.
  const aged = fresh.readSellerBacklog(db, Date.parse(now));
  assert.equal(aged.unchecked, 2);
  assert.ok(Date.now() - Date.parse(aged.oldestArrivedAt) < 60000, aged.oldestArrivedAt);
  assert.ok(rdapAt('gone-404.com'), 'a 404 is an answer and stays');
  assert.ok(rdapAt('read-fine.com'));
  assert.equal(JSON.parse(db.prepare("SELECT value FROM sale_watch_meta WHERE key = 'rdap_failed_reread'").get().value).done, true);
  assert.deepEqual(sweep.requeueFailedRegistryReads(db, { cutoff: '2026-11-18' }), { ran: false, done: true }, 'one walk');
  // The stored verdict is owed again (the evidence changed).
  store.ensureAssessmentSchema(db);

  // The next sweep asks for them first, ahead of the recheck that is due.
  db.prepare(`UPDATE sale_watch_candidates SET evidence_json = json_set(evidence_json, '$.discovery.rdapCheckedAt', '2026-12-01T10:00:00.000Z', '$.discovery.rdap.checkedAt', '2026-12-01T10:00:00.000Z') WHERE domain = 'read-fine.com'`).run();
  const seen = [];
  const inspectRdap = async domain => { seen.push(domain); return domain === 'screen-mee.com' ? { error: 'fetch failed', checkedAt: now } : goodRdap(now); };
  const result = await sweep.rdapSweep(db, { now, concurrency: 1, minIntervalMs: 0, inspectRdap });
  assert.deepEqual(seen.slice(0, 2).sort(), ['faulted-1201.com', 'screen-mee.com']);
  assert.ok(seen.includes('read-fine.com'), 'rechecks follow');
  assert.equal(result.failedUnread, 1);
  assert.equal(JSON.parse(db.prepare("SELECT evidence_json FROM sale_watch_candidates WHERE domain = 'faulted-1201.com'").get().evidence_json).discovery.rdap.registrar, 'Seller Registrar');
  assert.equal(rdapAt('screen-mee.com'), null, 'still unread after another failure');
  assert.equal(fresh.readSellerRegistryBacklog(db, Date.parse(now)), 1, 'and freshness says so');
  db.close();
});

test('a registry 429 rests that registry for minutes, not an hour, and spaces the reads that follow', async () => {
  discovery.resetRdapRegistryState();
  const calls = [];
  let limitNext = true;
  const fetchImpl = async url => {
    if (url.includes('iana.org')) return new Response(JSON.stringify({ services: [[['fast'], ['https://registry.fast/']], [['calm'], ['https://registry.calm/']]] }));
    calls.push({ url, at: Date.now() });
    if (url.includes('registry.fast') && limitNext) { limitNext = false; return new Response('', { status: 429 }); }
    return new Response(JSON.stringify({ status: [], events: [], entities: [] }));
  };
  const before = Date.now();
  const limited = await discovery.inspectRdap('one.fast', fetchImpl);
  assert.match(limited.error, /^429\b/);
  const rest = Date.parse(limited.retryAt) - before;
  assert.ok(rest >= 115000 && rest <= 125000, `first 429 without Retry-After rests the registry about 2 minutes (was 60): ${rest}`);
  // While it rests nothing is asked, and the answer says so.
  const waiting = await discovery.inspectRdap('two.fast', fetchImpl);
  assert.equal(waiting.cooling, true);
  assert.match(waiting.error, /retry scheduled/);
  assert.equal(calls.filter(c => c.url.includes('registry.fast')).length, 1);
  // Another registry is not affected.
  assert.equal((await discovery.inspectRdap('one.calm', fetchImpl)).error, undefined);
  discovery.resetRdapRegistryState();
});

// ── Window walks: bounded statements ─────────────────────────────────────

test('a window walk that finds nothing reads the window in bounded stretches and the seller queues run between them', async () => {
  const db = open();
  const now = new Date('2026-12-02T12:00:00Z');
  const days = ['2026-12-02', '2026-12-01', '2026-11-30', '2026-11-29', '2026-11-28', '2026-11-20'];
  db.transaction(() => {
    for (let i = 0; i < 600; i += 1) insert(db, `w${String(i).padStart(4, '0')}.com`, { day: days[i % days.length], cls: i % 3 === 0 ? 'seller' : 'parking', dest: 'hosting', probeCount: 1 });
  })();
  // Everything is stored and current; the walk mark is then removed, which is
  // production on 2026-12-02 (every window row on the version, no mark yet).
  await store.ensureStoredAssessments(db, { now, log: null });
  db.prepare("DELETE FROM sale_watch_meta WHERE key IN ('assessment_store_window_walked', 'assessment_store_window')").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sale_watch_assessments WHERE dirty = 1').get().n, 0);

  // Count the candidate rows each window statement steps over.
  const from = '2026-11-02';
  const statement = db.prepare(`SELECT c.rowid AS rid, c.exit_observed_day AS day, c.domain AS domain, 0 AS noev
    FROM sale_watch_candidates c LEFT JOIN sale_watch_assessments a ON a.domain = c.domain
    WHERE c.exit_observed_day >= @from AND (c.exit_observed_day, c.rowid) < (@day, @rid) AND (c.exit_observed_day, c.rowid) >= (@loDay, @loRid)
      AND (a.domain IS NULL OR a.dirty = 1)
    ORDER BY c.exit_observed_day DESC, c.rowid DESC LIMIT @take`);
  const spans = [];
  const counted = { all: params => { spans.push(db.prepare(`SELECT COUNT(*) AS n FROM sale_watch_candidates c
    WHERE c.exit_observed_day >= @from AND (c.exit_observed_day, c.rowid) < (@day, @rid) AND (c.exit_observed_day, c.rowid) >= (@loDay, @loRid)`).get({ from: params.from, day: params.day, rid: params.rid, loDay: params.loDay, loRid: params.loRid }).n); return statement.all(params); } };
  const select = store.spannedWindowSelect(db, counted, { from, span: 100 });
  const top = { day: '￿', rid: Number.MAX_SAFE_INTEGER, from, take: 50 };
  let statements = 0;
  while (select.exhausted === false) { assert.deepEqual(select.all(top), []); statements += 1; assert.ok(statements < 50); }
  assert.ok(statements >= 6 && statements <= 7, `600 window rows in stretches of 100: ${statements} statements`);
  assert.ok(spans.every(n => n <= 100), `no statement steps over more than a stretch: ${spans}`);
  assert.equal(spans.reduce((a, b) => a + b, 0), 600, 'and together they cover the window exactly once');

  // A row that needs work is still found, in order, wherever it sits.
  db.prepare("UPDATE sale_watch_assessments SET dirty = 1 WHERE domain IN ('w0005.com', 'w0300.com', 'w0599.com')").run();
  const walk = store.spannedWindowSelect(db, statement, { from, span: 100 });
  const found = [];
  let cursor = top;
  while (walk.exhausted === false) {
    const rows = walk.all({ ...cursor, take: 2 });
    for (const r of rows) found.push(r.domain);
    if (rows.length) cursor = { ...top, day: rows[rows.length - 1].day, rid: rows[rows.length - 1].rid, take: 2 };
  }
  const expected = db.prepare("SELECT domain FROM sale_watch_candidates WHERE domain IN ('w0005.com', 'w0300.com', 'w0599.com') ORDER BY exit_observed_day DESC, rowid DESC").all().map(r => r.domain);
  assert.deepEqual(found, expected);

  // The pass itself: stretches of 100 rows, every row current, the walk mark recorded.
  db.prepare("UPDATE sale_watch_assessments SET dirty = 0").run();
  db.prepare("UPDATE sale_watch_assessments SET dirty = 1 WHERE domain IN ('w0005.com', 'w0300.com', 'w0599.com')").run();
  const result = await store.ensureStoredAssessments(db, { now, log: null, windowOnly: true, windowSpanRows: 100 });
  assert.equal(result.examined, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sale_watch_assessments WHERE dirty = 1').get().n, 0);
  assert.ok(store.windowWalked(db), 'the walk ended and is recorded');
  db.close();
});

test('with stretches the window walk yields often enough for the seller-departure queues to run inside an empty walk', async () => {
  const db = open();
  const now = new Date('2026-12-02T12:00:00Z');
  db.transaction(() => {
    for (let i = 0; i < 400; i += 1) insert(db, `q${String(i).padStart(4, '0')}.com`, { day: i % 2 ? '2026-12-01' : '2026-11-25', cls: 'parking', probeCount: 1 });
  })();
  await store.ensureStoredAssessments(db, { now, log: null });
  db.prepare("DELETE FROM sale_watch_meta WHERE key IN ('assessment_store_window_walked', 'assessment_store_window')").run();
  // A seller departure arrives while the (empty) walk is under way.
  let statements = 0;
  const original = require('../server/sale-watch-yield').yieldBetweenTransactions;
  const yieldModule = require('../server/sale-watch-yield');
  yieldModule.setBetweenTransactions(() => {
    statements += 1;
    if (statements === 3) insert(db, 'arrived-midwalk.com', { day: '2026-12-02', cls: 'seller', probeCount: 1, discovery: { rdap: goodRdap('2026-12-02T11:00:00Z') } });
  });
  try {
    const result = await store.ensureStoredAssessments(db, { now, log: null, windowOnly: true, windowSpanRows: 50 });
    assert.ok(statements >= 8, `the walk yields between stretches (${statements} yields); one statement over the window yielded once`);
    assert.ok(result.examined >= 1);
  } finally {
    yieldModule.setBetweenTransactions(null);
    assert.equal(yieldModule.yieldBetweenTransactions, original);
  }
  assert.equal(db.prepare("SELECT dirty FROM sale_watch_assessments WHERE domain = 'arrived-midwalk.com'").get().dirty, 0, 'written in the same pass');
  db.close();
});

test('the steady-state list is read in pages of the dirty index', async () => {
  const db = open();
  const now = new Date('2026-12-02T12:00:00Z');
  db.transaction(() => {
    for (let i = 0; i < 230; i += 1) insert(db, `s${String(i).padStart(4, '0')}.com`, { day: i % 2 ? '2026-12-01' : '2026-10-01', probeCount: 1 });
  })();
  await store.ensureStoredAssessments(db, { now, log: null });
  db.prepare('UPDATE sale_watch_assessments SET dirty = 1').run();
  let yields = 0;
  const yieldModule = require('../server/sale-watch-yield');
  yieldModule.setBetweenTransactions(() => { yields += 1; });
  try {
    const all = await store.steadyWindowList(db, { from: '2026-11-02', page: 50 });
    assert.equal(all.complete, true);
    assert.equal(all.listed.length, 115, 'only the dirty rows departing inside the window');
    assert.ok(yields >= 4, 'five pages of 50 dirty rows');
    const capped = await store.steadyWindowList(db, { from: '2026-11-02', page: 50, cap: 40 });
    assert.equal(capped.complete, false);
  } finally { yieldModule.setBetweenTransactions(null); }
  db.close();
});

// ── WAL ──────────────────────────────────────────────────────────────────

function fillWal(db, rows = 400) {
  db.exec('CREATE TABLE IF NOT EXISTS wal_filler (id INTEGER PRIMARY KEY, body TEXT)');
  const insertRow = db.prepare('INSERT INTO wal_filler(body) VALUES (?)');
  const body = 'x'.repeat(4000);
  db.transaction(() => { for (let i = 0; i < rows; i += 1) insertRow.run(body); })();
}

test('WAL upkeep: a log left large is cut back between transactions; a reader holding an old snapshot is reported, not waited for', () => {
  const db = open();
  db.pragma('wal_autocheckpoint = 0'); // the test decides when the log is checkpointed
  const logs = [];
  const log = { log: m => logs.push(m), warn: m => logs.push(`WARN ${m}`) };
  let clock = 1_000_000;
  const keep = recon.createWalKeeper(db, { everyMs: 60000, overBytes: 256 * 1024, truncateWaitMs: 50, warnAfterMs: 15 * 60000, now: () => clock, log, label: 'test' });

  fillWal(db);
  assert.ok(recon.walFileBytes(db) > 1024 * 1024, 'the log is over the bound');
  const cut = keep();
  assert.equal(keep(), null, 'throttled: one look per interval');
  assert.equal(cut.mode, 'TRUNCATE');
  assert.equal(cut.afterBytes, 0);
  assert.match(logs.at(-1), /\[SaleWatchWal\] test: wal \d+ B -> 0 B \(TRUNCATE\)/);

  // A reader with an open statement on an older snapshot (the window walk of 2026-12-02).
  const reader = new Database(db.name, { readonly: true });
  const iterator = reader.prepare('SELECT id FROM wal_filler').iterate();
  iterator.next();
  fillWal(db);
  const pinnedBytes = recon.walFileBytes(db);
  clock += 60000;
  const blocked = keep();
  assert.equal(blocked.passive.mode, 'PASSIVE');
  assert.ok(blocked.passive.checkpointed < blocked.passive.log, 'the reader holds the log');
  assert.equal(blocked.mode, 'PASSIVE', 'no TRUNCATE is attempted (it would take the write lock for nothing)');
  assert.equal(recon.walFileBytes(db), pinnedBytes);
  assert.ok(!logs.some(m => m.startsWith('WARN')), 'not reported before it has lasted');
  clock += 16 * 60000;
  keep();
  assert.match(logs.at(-1), /^WARN \[SaleWatchWal\] test: wal \d+ B for 1[67] min; a reader holds frame \d+ of \d+/);

  // The reader ends: the next look cuts the log back.
  iterator.return();
  reader.close();
  clock += 60000;
  assert.equal(keep().afterBytes, 0);
  // Inside a transaction it does nothing.
  fillWal(db);
  clock += 60000;
  db.transaction(() => { assert.equal(keep(), null); })();
  db.close();
});

test('the indexer worker connection sets its own WAL size limit and runs the upkeep between transactions', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'sale-watch-index-worker.js'), 'utf8');
  assert.match(source, /journal_size_limit = \$\{require\('\.\/sale-watch-reconstruction'\)\.SALE_WATCH_JOURNAL_SIZE_LIMIT\}/);
  assert.match(source, /wal_autocheckpoint = 2000/);
  assert.match(source, /setBetweenTransactions\(require\('\.\/sale-watch-reconstruction'\)\.createWalKeeper\(db/);
  // The limit is per connection: a log restarted by a connection without one is not cut back.
  const db = open();
  const worker = new Database(db.name);
  worker.pragma('busy_timeout = 15000');
  worker.pragma('journal_mode = WAL');
  worker.pragma('wal_autocheckpoint = 2000');
  worker.pragma(`journal_size_limit = ${256 * 1024}`);
  worker.exec('CREATE TABLE IF NOT EXISTS wal_filler (id INTEGER PRIMARY KEY, body TEXT)');
  const insertRow = worker.prepare('INSERT INTO wal_filler(body) VALUES (?)');
  const body = 'x'.repeat(4000);
  worker.pragma('wal_autocheckpoint = 0');
  worker.transaction(() => { for (let i = 0; i < 600; i += 1) insertRow.run(body); })();
  assert.ok(recon.walFileBytes(worker) > 2 * 1024 * 1024);
  worker.pragma('wal_checkpoint(RESTART)');
  insertRow.run(body); // the first write after the restart applies this connection's limit
  assert.ok(recon.walFileBytes(worker) <= 256 * 1024, `cut back to the limit: ${recon.walFileBytes(worker)}`);
  worker.close();
  db.close();
});
