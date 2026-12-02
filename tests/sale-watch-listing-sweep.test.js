'use strict';

// The listing sweep finds sales that close at Afternic while the name stays on
// Afternic's nameservers: seen listed, then not listed on two checks hours
// apart, still on Afternic nameservers, with a registry change around the flip.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');
const recon = require('../server/sale-watch-reconstruction');
const ledger = require('../server/sale-watch-ledger');
const freshness = require('../server/sale-watch-freshness');
const path = require('node:path');
const os = require('node:os');
const sweep = require('../server/sale-watch-listing-sweep');
process.env.DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_ZONES = '*'; // these tests exercise every zone unless one says otherwise

const T0 = Date.parse('2026-11-24T12:00:00Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const dayOf = ms => iso(ms).slice(0, 10);
const AFTERNIC = ['ns3.afternic.com', 'ns4.afternic.com'];
const lander = (name, code) => `https://forsale.godaddy.com/forsale/${name}?utm_source=TDFS_${code}&utm_medium=parkedpages&utm_campaign=x.ds_base&traffic_type=TDFS_${code}&traffic_id=x`;
const BUY = { state: 'buy_now', code: 'TDFS_BINNS' };
const OFFER = { state: 'make_offer', code: 'TDFS_BINNS2' };
const GONE = { state: 'unlisted', code: 'TDFS_DASLNC' };
const TIMEOUT = { state: 'unknown', code: null, status: 0, error: 'timeout' };

function buildDb(names, universeDay = dayOf(T0)) {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  ledger.ensureLedgerSchema(db);
  sweep.ensureListingSchema(db);
  const uday = Math.floor(Date.parse(`${universeDay}T00:00:00Z`) / DAY);
  for (const name of names) db.prepare(`INSERT INTO ${sweep.TABLE}(domain, uday) VALUES (?, ?)`).run(name, uday);
  const set = db.prepare(`INSERT INTO ${sweep.META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  set.run('universe_day', universeDay);
  set.run('universe_zones', JSON.stringify(['com']));
  return db;
}

// A world the test moves through time: what each name's lander, nameservers and registry answer.
function world(db, { listings = {}, nameservers = {}, registry = {} } = {}) {
  const w = { now: T0, listings, nameservers, registry, asked: [], rdapReads: [] };
  const client = {
    concurrency: 8,
    front: { addresses: ['192.0.2.1'], servername: 'x' },
    async ensureFront() { return this.front; },
    async check(domain) { w.asked.push(domain); return w.listings[domain] || TIMEOUT; },
    halve() { this.concurrency = Math.max(1, Math.floor(this.concurrency / 2)); return this.concurrency; },
    recover() { return this.concurrency; },
    close() {},
  };
  w.client = client;
  w.run = (extra = {}) => sweep.runListingSweep(db, {
    client, clock: () => w.now, budgetMs: 1, passIntervalMs: 0, confirmGapMs: 4 * HOUR, sleep: async () => {}, controlNames: 0,
    resolveNs: async domain => (domain in w.nameservers ? w.nameservers[domain] : AFTERNIC),
    inspectRdap: async domain => { w.rdapReads.push(domain); return w.registry[domain] || { events: [], statuses: [], checkedAt: iso(w.now) }; },
    ...extra,
  });
  return w;
}
const row = (db, domain) => db.prepare(`SELECT * FROM ${sweep.TABLE} WHERE domain = ?`).get(domain);
const flip = (db, domain) => db.prepare(`SELECT * FROM ${sweep.FLIPS_TABLE} WHERE domain = ?`).get(domain);
const sales = db => db.prepare(`SELECT * FROM ${sweep.SALES_TABLE} ORDER BY domain`).all();
const changed = at => ({ events: [{ action: 'registration', date: '2018-07-08T10:00:00Z' }, { action: 'last changed', date: iso(at) }, { action: 'expiration', date: '2027-07-08T10:00:00Z' }], statuses: ['client transfer prohibited'], registrar: 'GoDaddy.com, LLC', sourceUrl: 'https://rdap.verisign.com/com/v1/domain/X', checkedAt: iso(at) });
const soldRows = (db, extra = {}) => ledger.readLedgerDaily(db, { scope: 'ledger', window: '30', verdict: 'sold', to: dayOf(T0 + 20 * DAY), now: T0 + 20 * DAY, ...extra }).days.flatMap(d => d.rows);

test('parseLanderLocation reads the listing state from the redirect and never guesses', () => {
  assert.deepEqual(sweep.parseLanderLocation(lander('jandaroofing.com', 'BINNS'), 'jandaroofing.com'), BUY);
  assert.deepEqual(sweep.parseLanderLocation(lander('mariachi.ai', 'BINNS2'), 'mariachi.ai'), OFFER);
  assert.deepEqual(sweep.parseLanderLocation(lander('reliableintelligence.com', 'DASLNC'), 'reliableintelligence.com'), GONE);
  // A code nobody has verified is kept verbatim and means nothing.
  assert.deepEqual(sweep.parseLanderLocation(lander('a.com', 'NEWCODE'), 'a.com'), { state: 'unknown', code: 'TDFS_NEWCODE' });
  // Another name's lander, another host, no code, or not a URL: unknown.
  assert.equal(sweep.parseLanderLocation(lander('other.com', 'DASLNC'), 'a.com').state, 'unknown');
  assert.equal(sweep.parseLanderLocation('https://example.com/forsale/a.com?traffic_type=TDFS_DASLNC', 'a.com').state, 'unknown');
  assert.equal(sweep.parseLanderLocation('https://forsale.godaddy.com/forsale/a.com', 'a.com').state, 'unknown');
  assert.equal(sweep.parseLanderLocation('http://forsale.godaddy.com/forsale/a.com?traffic_type=TDFS_DASLNC', 'a.com').state, 'unknown');
  assert.equal(sweep.parseLanderLocation(null, 'a.com').state, 'unknown');
  assert.equal(sweep.parseLanderLocation('/lander', 'a.com').state, 'unknown');
});

test('nextListingState: only listed -> unlisted opens a flip; unknown changes nothing', () => {
  const listed = { state: sweep.S_BUY_NOW, listed_at: T0, listed_state: sweep.S_BUY_NOW };
  assert.equal(sweep.nextListingState(null, GONE, T0).flip, null);
  assert.equal(sweep.nextListingState({ state: sweep.S_UNSEEN }, GONE, T0).flip, null);
  const opened = sweep.nextListingState(listed, GONE, T0 + DAY);
  assert.equal(opened.flip, 'open');
  assert.deepEqual(opened.row, { state: sweep.S_UNLISTED, checked_at: T0 + DAY, listed_at: T0, listed_state: sweep.S_BUY_NOW });
  assert.equal(sweep.nextListingState(opened.row, GONE, T0 + 2 * DAY).flip, null);
  assert.equal(sweep.nextListingState(opened.row, OFFER, T0 + 2 * DAY).flip, 'cancel');
  for (const result of [TIMEOUT, { state: 'unknown', code: 'TDFS_NEWCODE' }, null]) {
    const step = sweep.nextListingState(listed, result, T0 + DAY);
    assert.equal(step.changed, false);
    assert.equal(step.flip, null);
    assert.equal(step.row, listed);
  }
});

test('a listing that closes on a name still on Afternic nameservers, with a registry change, is a sale dated the first unlisted sighting', async () => {
  const db = buildDb(['reliableintelligence.com', 'jandaroofing.com']);
  const w = world(db, { listings: { 'reliableintelligence.com': BUY, 'jandaroofing.com': BUY } });
  await w.run();
  assert.equal(row(db, 'reliableintelligence.com').state, sweep.S_BUY_NOW);

  // The next day the listing is gone.
  w.now = T0 + DAY;
  w.listings['reliableintelligence.com'] = GONE;
  w.registry['reliableintelligence.com'] = changed(T0 + DAY - 2 * HOUR);
  const second = await w.run();
  assert.equal(second.opened, 1);
  assert.equal(flip(db, 'reliableintelligence.com').status, 'pending-confirm');
  assert.equal(sales(db).length, 0, 'one unlisted sighting is not a sale');

  // An hour later is too soon for the second check: still no sale, and no registry read.
  w.now = T0 + DAY + HOUR;
  await w.run();
  assert.equal(sales(db).length, 0);
  assert.deepEqual(w.rdapReads, []);

  // Five hours after the first sighting the second check confirms it.
  w.now = T0 + DAY + 5 * HOUR;
  const third = await w.run();
  assert.equal(third.flips.sold, 1);
  assert.deepEqual(w.rdapReads, ['reliableintelligence.com'], 'only the flipped name gets a registry read');
  const [sale] = sales(db);
  assert.equal(sale.domain, 'reliableintelligence.com');
  assert.equal(sale.day, dayOf(T0 + DAY));
  const evidence = JSON.parse(sale.evidence_json);
  assert.equal(evidence.reason, 'listing closed at Afternic, registry record changed');
  assert.deepEqual(evidence.listed, { state: 'buy_now', code: 'TDFS_BINNS', checkedAt: iso(T0) });
  assert.deepEqual(evidence.unlisted, { code: 'TDFS_DASLNC', firstCheckedAt: iso(T0 + DAY), secondCheckedAt: iso(T0 + DAY + 5 * HOUR) });
  assert.deepEqual(evidence.nameservers, AFTERNIC);
  assert.equal(evidence.registry.event, 'last changed');
  assert.equal(evidence.registry.date, iso(T0 + DAY - 2 * HOUR));
  assert.equal(flip(db, 'reliableintelligence.com').status, 'sold');

  // It is in the one list the page reads, on its sale day, and search finds it.
  const listed = soldRows(db);
  assert.deepEqual(listed.map(r => [r.domain, r.day, r.verdict, r.classification]), [['reliableintelligence.com', dayOf(T0 + DAY), 'sold', 'listing-closed']]);
  assert.equal(listed[0].reason, 'listing closed at Afternic, registry record changed');
  assert.equal(listed[0].evidence.registry.event, 'last changed');
  assert.deepEqual(soldRows(db, { q: 'intelligence' }).map(r => r.domain), ['reliableintelligence.com']);
  assert.deepEqual(soldRows(db, { q: 'roofing' }), []);

  // Later runs do not sell it twice or reopen it.
  w.now = T0 + 3 * DAY;
  await w.run();
  assert.equal(sales(db).length, 1);
  assert.equal(soldRows(db).length, 1);
});

test('a name first seen already unlisted is never a sale', async () => {
  const db = buildDb(['neverlisted.com']);
  const w = world(db, { listings: { 'neverlisted.com': GONE }, registry: { 'neverlisted.com': changed(T0) } });
  for (const at of [T0, T0 + DAY, T0 + DAY + 6 * HOUR, T0 + 3 * DAY]) { w.now = at; await w.run(); }
  assert.equal(row(db, 'neverlisted.com').state, sweep.S_UNLISTED);
  assert.equal(flip(db, 'neverlisted.com'), undefined);
  assert.deepEqual(w.rdapReads, []);
  assert.equal(sales(db).length, 0);
  assert.equal(soldRows(db).length, 0);
});

test('a flip followed by a relisting is cancelled', async () => {
  const db = buildDb(['relisted.com', 'relistedlater.com']);
  const w = world(db, { listings: { 'relisted.com': OFFER, 'relistedlater.com': BUY } });
  await w.run();
  w.now = T0 + DAY;
  w.listings['relisted.com'] = GONE;
  w.listings['relistedlater.com'] = GONE;
  w.registry['relisted.com'] = changed(T0 + DAY);
  await w.run();
  assert.equal(flip(db, 'relisted.com').status, 'pending-confirm');
  // Listed again before the second check: the flip step sees it and cancels.
  w.now = T0 + DAY + 5 * HOUR;
  w.listings['relisted.com'] = BUY;
  const r = await w.run();
  assert.equal(r.flips.cancelled, 1);
  assert.equal(flip(db, 'relisted.com').status, 'cancelled');
  assert.equal(row(db, 'relisted.com').state, sweep.S_BUY_NOW);
  // The other was confirmed unlisted and waits on the registry; a relisting cancels that too.
  assert.equal(flip(db, 'relistedlater.com').status, 'pending-registry');
  w.now = T0 + 2 * DAY;
  w.listings['relistedlater.com'] = OFFER;
  w.registry['relistedlater.com'] = changed(T0 + DAY);
  await w.run();
  assert.equal(flip(db, 'relistedlater.com').status, 'cancelled');
  assert.equal(sales(db).length, 0);
});

test('a flip with no registry change is never a sale; the registry is re-read for 14 days, then the flip is closed', async () => {
  const db = buildDb(['justunlisted.com', 'renewed.com', 'oldchange.com']);
  const w = world(db, { listings: { 'justunlisted.com': BUY, 'renewed.com': BUY, 'oldchange.com': BUY } });
  await w.run();
  w.now = T0 + DAY;
  for (const name of Object.keys(w.listings)) w.listings[name] = GONE;
  // A renewal stamps the record on the registration anniversary: not a sale.
  w.registry['renewed.com'] = { events: [{ action: 'registration', date: '2019-11-25T08:00:00Z' }, { action: 'last changed', date: iso(T0 + DAY - HOUR) }], statuses: [] };
  // A change eleven days before the flip is outside the window.
  w.registry['oldchange.com'] = changed(T0 + DAY - 11 * DAY);
  await w.run();
  w.now = T0 + DAY + 5 * HOUR;
  await w.run();
  for (const name of Object.keys(w.listings)) assert.equal(flip(db, name).status, 'pending-registry', name);
  assert.equal(sales(db).length, 0);
  const firstReads = w.rdapReads.length;
  assert.equal(firstReads, 3);
  // Within twelve hours the registry is not read again.
  w.now = T0 + DAY + 8 * HOUR;
  await w.run();
  assert.equal(w.rdapReads.length, firstReads);
  w.now = T0 + 2 * DAY + 6 * HOUR;
  await w.run();
  assert.equal(w.rdapReads.length, firstReads + 3);
  // Past 14 days with no change: closed, never sold.
  w.now = T0 + 16 * DAY;
  await w.run();
  for (const name of Object.keys(w.listings)) assert.equal(flip(db, name).status, 'closed', name);
  assert.equal(sales(db).length, 0);
  assert.equal(soldRows(db).length, 0);
});

test('a registry change up to 3 days after the flip, or a transfer event, counts; an unreadable registry is retried', async () => {
  const db = buildDb(['latechange.com', 'transferred.com']);
  const w = world(db, { listings: { 'latechange.com': OFFER, 'transferred.com': BUY } });
  await w.run();
  w.now = T0 + DAY;
  w.listings['latechange.com'] = GONE;
  w.listings['transferred.com'] = GONE;
  w.registry['latechange.com'] = { error: 'Registry rate limit; retry scheduled', events: [], statuses: [] };
  w.registry['transferred.com'] = { events: [{ action: 'registration', date: '2015-11-25T00:00:00Z' }, { action: 'transfer', date: iso(T0 + DAY - 3 * DAY) }, { action: 'last changed', date: iso(T0 + DAY - 3 * DAY) }], statuses: [] };
  await w.run();
  w.now = T0 + DAY + 5 * HOUR;
  const r = await w.run();
  assert.equal(r.flips.registryFailed, 1);
  assert.deepEqual(sales(db).map(s => s.domain), ['transferred.com']);
  assert.equal(JSON.parse(sales(db)[0].evidence_json).registry.event, 'transfer');
  // The unreadable registry is read again after an hour, and the change two days after the flip counts.
  w.now = T0 + DAY + 6 * HOUR + 60000;
  w.registry['latechange.com'] = changed(T0 + 3 * DAY);
  await w.run();
  assert.deepEqual(sales(db).map(s => s.domain), ['latechange.com', 'transferred.com']);
  assert.equal(sales(db)[0].day, dayOf(T0 + DAY));
});

test('a blocked or failing pass shows in health and never changes any state', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `name${String(i).padStart(2, '0')}.com`);
  const db = buildDb(names);
  const w = world(db, { listings: Object.fromEntries(names.map(n => [n, BUY])) });
  await w.run();
  const before = db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all();

  // The front starts refusing: every check is unreadable.
  w.now = T0 + DAY;
  w.listings = Object.fromEntries(names.map(n => [n, { state: 'unknown', code: null, status: 403, blocked: true }]));
  const blocked = await w.run();
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockedBatches, sweep.DEFAULTS.maxBlockedBatches);
  assert.equal(blocked.checked, 0);
  assert.equal(blocked.opened, 0);
  assert.equal(blocked.passCompleted, false);
  assert.ok(w.client.concurrency < 8, 'the rate is halved');
  assert.deepEqual(db.prepare(`SELECT * FROM ${sweep.TABLE} ORDER BY domain`).all(), before);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${sweep.FLIPS_TABLE}`).get().n, 0);
  sweep.recordRun(db, blocked, w.now);
  const status = sweep.listingSweepStatus(db);
  assert.equal(status.blocked.reason, 'most checks unreadable');
  assert.deepEqual(status.blocked.statuses, { 403: 30 });
  const check = freshness.evaluateFreshness({ now: iso(w.now), listingSweep: status }, { now: iso(w.now) }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(check.status, 'degraded');
  assert.match(check.detail, /^blocked: most checks unreadable/);

  // A single timeout in an otherwise readable batch leaves that one name exactly as it was.
  w.now = T0 + 2 * DAY;
  w.listings = Object.fromEntries(names.map(n => [n, BUY]));
  w.listings['name07.com'] = TIMEOUT;
  const mixed = await w.run();
  assert.equal(mixed.blocked, false);
  assert.equal(mixed.unknown, 1);
  assert.deepEqual(row(db, 'name07.com'), before.find(r => r.domain === 'name07.com'));
  assert.equal(flip(db, 'name07.com'), undefined);
  assert.equal(sweep.listingSweepStatus(db).blocked, null, 'a clean run clears the blocked flag');

  // A timeout on the second check of an open flip leaves the flip waiting.
  w.now = T0 + 3 * DAY;
  w.listings['name07.com'] = GONE;
  await w.run();
  assert.equal(flip(db, 'name07.com').status, 'pending-confirm');
  w.now = T0 + 3 * DAY + 5 * HOUR;
  w.listings['name07.com'] = TIMEOUT;
  w.registry['name07.com'] = changed(T0 + 3 * DAY);
  await w.run();
  assert.equal(flip(db, 'name07.com').status, 'pending-confirm');
  assert.equal(sales(db).length, 0);
});

test('an unverified traffic_type code is counted verbatim and changes no state', async () => {
  const db = buildDb(['newcode.com', 'steady.com']);
  const w = world(db, { listings: { 'newcode.com': BUY, 'steady.com': BUY } });
  await w.run();
  w.now = T0 + DAY;
  w.listings['newcode.com'] = { state: 'unknown', code: 'TDFS_SOMETHINGNEW' };
  const r = await w.run();
  assert.deepEqual(r.unknownCodes, { TDFS_SOMETHINGNEW: 1 });
  assert.equal(row(db, 'newcode.com').state, sweep.S_BUY_NOW);
  assert.equal(flip(db, 'newcode.com'), undefined);
  sweep.recordRun(db, r, w.now);
  sweep.recordRun(db, r, w.now);
  assert.deepEqual(sweep.listingSweepStatus(db).unknownCodes, { TDFS_SOMETHINGNEW: 2 });
});

test('a name that left Afternic nameservers is dropped from this lane: the departure lane owns it', async () => {
  const db = buildDb(['repointed.com', 'stays.com']);
  const w = world(db, { listings: { 'repointed.com': BUY, 'stays.com': BUY } });
  await w.run();
  // The parking front answers "not listed" for any name that is not Afternic's, so a repointed name reads unlisted.
  w.now = T0 + DAY;
  w.listings['repointed.com'] = GONE;
  w.registry['repointed.com'] = changed(T0 + DAY);
  await w.run();
  assert.equal(flip(db, 'repointed.com').status, 'pending-confirm');
  // Its live nameservers are the buyer's.
  w.nameservers['repointed.com'] = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
  w.now = T0 + DAY + 5 * HOUR;
  const r = await w.run();
  assert.equal(r.flips.left, 1);
  assert.equal(flip(db, 'repointed.com').status, 'left');
  assert.deepEqual(w.rdapReads, [], 'no registry read for a name that left');
  assert.equal(sales(db).length, 0);
  assert.equal(soldRows(db).length, 0);
  // Nameservers that cannot be read decide nothing.
  w.now = T0 + 2 * DAY;
  w.listings['stays.com'] = GONE;
  w.registry['stays.com'] = changed(T0 + 2 * DAY);
  await w.run();
  w.nameservers['stays.com'] = null;
  w.now = T0 + 2 * DAY + 5 * HOUR;
  await w.run();
  assert.equal(flip(db, 'stays.com').status, 'pending-registry');
  assert.equal(sales(db).length, 0);
});

test('a name outside the newest universe day is dropped before any sale is claimed', async () => {
  const db = buildDb(['left.com', 'kept.org']);
  const w = world(db, { listings: { 'left.com': BUY, 'kept.org': BUY } });
  await w.run();
  w.now = T0 + DAY;
  w.listings['left.com'] = GONE;
  w.registry['left.com'] = changed(T0 + DAY);
  await w.run();
  const nextDay = dayOf(T0 + DAY);
  db.prepare(`UPDATE ${sweep.META_TABLE} SET value = ? WHERE key = 'universe_day'`).run(nextDay);
  // Before the second check is due, the walk reaches the name and drops it.
  w.now = T0 + DAY + 2 * HOUR;
  const r = await w.run();
  assert.equal(r.dropped, 1);
  assert.equal(row(db, 'left.com'), undefined);
  assert.equal(flip(db, 'left.com').status, 'left');
  // .org was not in that universe day's zones, so its row is kept, not treated as departed.
  assert.ok(row(db, 'kept.org'));
  w.now = T0 + DAY + 6 * HOUR;
  await w.run();
  assert.equal(sales(db).length, 0);
});

test('the same sale seen again by the departure lane is listed once; departure completeness ignores listing sales', async () => {
  const db = buildDb(['soldhere.com']);
  const w = world(db, { listings: { 'soldhere.com': BUY } });
  await w.run();
  w.now = T0 + DAY;
  w.listings['soldhere.com'] = GONE;
  w.registry['soldhere.com'] = changed(T0 + DAY);
  await w.run();
  w.now = T0 + DAY + 5 * HOUR;
  await w.run();
  assert.equal(sales(db).length, 1);
  // Weeks later the buyer repoints the name and builds: the departure lane writes its own sold row.
  ledger.writeLedgerRow(db, { domain: 'soldhere.com', day: dayOf(T0 + 12 * DAY), verdict: 'sold', classification: 'likely-sale', dest: 'cloudflare.com', now: T0 + 12 * DAY });
  ledger.writeLedgerRow(db, { domain: 'othersale.com', day: dayOf(T0 + 12 * DAY), verdict: 'sold', classification: 'likely-sale', dest: 'cloudflare.com', now: T0 + 12 * DAY });
  const rows = soldRows(db);
  assert.deepEqual(rows.map(r => [r.domain, r.day, r.classification]), [['othersale.com', dayOf(T0 + 12 * DAY), 'likely-sale'], ['soldhere.com', dayOf(T0 + DAY), 'listing-closed']]);
  // The sale day's departure comparison does not count the listing sale as a departure row.
  db.prepare('INSERT INTO sale_watch_movement_imports(day, source_signature, imported_at, departures, queued, summary_json) VALUES (?, ?, ?, 0, 0, ?)').run(dayOf(T0 + DAY), 's', iso(T0 + DAY), '{}');
  const out = ledger.readLedgerDaily(db, { scope: 'ledger', window: '30', verdict: 'sold', to: dayOf(T0 + 20 * DAY), now: T0 + 20 * DAY });
  const saleDay = out.days.find(d => d.day === dayOf(T0 + DAY));
  assert.equal(saleDay.counts.sold, 1);
  assert.equal(saleDay.completeness.difference, 0);
  assert.equal(out.window.completeness.daysMismatched, 0);
});

test('an edit of the registry record made while the listing was still up is not a sale; a later change, or a transfer, still is', async () => {
  // 2026-12-02: five names of one owner got the same verification nameserver at 12:52 (a plain "last changed"),
  // were seen listed that evening, unlisted after midnight, and were counted as five sales.
  const names = ['aimcouncil.com', 'ajaxpay.com', 'realsale.com'];
  const db = buildDb(names);
  const w = world(db, { listings: Object.fromEntries(names.map(n => [n, OFFER])) });
  const edited = at => ({ events: [{ action: 'registration', date: '2020-12-31T13:58:23Z' }, { action: 'last changed', date: iso(at) }, { action: 'expiration', date: '2027-04-21T19:46:02Z' }], statuses: [], registrar: 'GoDaddy.com, LLC', checkedAt: iso(at) });
  await w.run(); // seen listed at T0
  w.now = T0 + 2 * HOUR;
  for (const n of names) w.listings[n] = GONE;
  w.registry['aimcouncil.com'] = edited(T0 - 10 * HOUR);  // edited ten hours before it was seen listed
  w.registry['ajaxpay.com'] = edited(T0 - 10 * HOUR);
  w.registry['realsale.com'] = edited(T0 + HOUR);          // changed after it was last seen listed
  await w.run();
  w.now = T0 + 7 * HOUR;
  const r = await w.run();
  assert.deepEqual(sales(db).map(s => s.domain), ['realsale.com']);
  assert.equal(r.flips.sold, 1);
  assert.equal(flip(db, 'aimcouncil.com').status, 'pending-registry');
  assert.equal(flip(db, 'aimcouncil.com').note, 'registry change is from before the name was last seen listed');
  assert.equal(soldRows(db).length, 1);
  // The registry is still read for 14 days: a change after the listing was seen is a sale then, dated the first unlisted sighting.
  w.now = T0 + 2 * DAY;
  w.registry['aimcouncil.com'] = edited(T0 + DAY);
  await w.run();
  assert.deepEqual(sales(db).map(s => s.domain), ['aimcouncil.com', 'realsale.com']);
  assert.equal(sales(db)[0].day, dayOf(T0 + 2 * HOUR));
  assert.equal(flip(db, 'ajaxpay.com').status, 'pending-registry');

  // The pure rule.
  const U = Date.parse('2026-12-02T00:34:35Z');
  const L = Date.parse('2026-12-01T22:38:14Z');
  const reg = { action: 'registration', date: '2025-04-21T19:46:02Z' };
  const early = sweep.registryChange({ events: [reg, { action: 'last changed', date: '2026-12-01T12:52:09Z' }] }, U, { listedAtMs: L });
  assert.deepEqual([early.changed, early.reason, early.date], [false, 'registry change is from before the name was last seen listed', '2026-12-01T12:52:09Z']);
  assert.equal(sweep.registryChange({ events: [reg, { action: 'last changed', date: '2026-12-01T12:52:09Z' }] }, U).changed, true, 'with no listed time given the window alone decides, as before');
  assert.equal(sweep.registryChange({ events: [reg, { action: 'last changed', date: '2026-12-01T23:00:00Z' }] }, U, { listedAtMs: L }).changed, true);
  assert.equal(sweep.registryChange({ events: [reg, { action: 'transfer', date: '2026-11-29T10:00:00Z' }, { action: 'last changed', date: '2026-11-29T10:00:00Z' }] }, U, { listedAtMs: L }).event, 'transfer', 'a transfer counts anywhere in the window');
});

test('a sale already recorded on an edit made before the name was seen listed is withdrawn from the ledger and goes back to the registry watch', async () => {
  const names = ['aimcouncil.com', 'realsale.com', 'transferred.com'];
  const db = buildDb(names);
  const listedAt = T0;
  const firstUnlisted = T0 + 2 * HOUR;
  const put = db.prepare(`INSERT INTO ${sweep.FLIPS_TABLE}(domain, status, listed_state, listed_at, first_unlisted_at, confirmed_at, lander_checked_at, registry_checked_at, registry_json, updated_at) VALUES (?, 'sold', 2, ?, ?, ?, ?, ?, ?, ?)`);
  const saleRow = db.prepare(`INSERT INTO ${sweep.SALES_TABLE}(domain, day, ledger_id, found_at, evidence_json) VALUES (?, ?, ?, ?, '{}')`);
  const record = (domain, registry) => {
    const day = dayOf(firstUnlisted);
    const id = ledger.writeLedgerRow(db, { domain, day, verdict: 'sold', classification: sweep.CLASSIFICATION, src: ledger.SRC_ASSESSMENT, now: firstUnlisted + 3 * HOUR });
    saleRow.run(domain, day, id, firstUnlisted + 3 * HOUR);
    put.run(domain, listedAt, firstUnlisted, firstUnlisted + 3 * HOUR, firstUnlisted + 3 * HOUR, firstUnlisted + 3 * HOUR, JSON.stringify(registry), firstUnlisted + 3 * HOUR);
    db.prepare(`UPDATE ${sweep.TABLE} SET state = ${sweep.S_UNLISTED}, checked_at = ?, listed_at = ?, listed_state = 2 WHERE domain = ?`).run(firstUnlisted, listedAt, domain);
  };
  record('aimcouncil.com', { event: 'last changed', date: iso(listedAt - 10 * HOUR) });
  record('realsale.com', { event: 'last changed', date: iso(listedAt + HOUR) });
  record('transferred.com', { event: 'transfer', date: iso(listedAt - 2 * DAY) });
  assert.equal(soldRows(db).length, 3);

  const w = world(db, { listings: Object.fromEntries(names.map(n => [n, GONE])) });
  w.now = firstUnlisted + 4 * HOUR;
  const r = await w.run();
  assert.equal(r.flips.retracted, 1);
  assert.deepEqual(sales(db).map(s => s.domain), ['realsale.com', 'transferred.com']);
  assert.deepEqual(soldRows(db).map(x => x.domain).sort(), ['realsale.com', 'transferred.com'], 'the ledger no longer lists it as sold');
  assert.equal(sweep.listingSale(db, 'aimcouncil.com'), null);
  assert.equal(flip(db, 'aimcouncil.com').status, 'pending-registry');
  assert.equal(flip(db, 'realsale.com').status, 'sold');
  assert.equal((await w.run()).flips.retracted, 0, 'once');
});

test('registryChange: window, transfer, renewal anniversary, new registration', () => {
  const at = Date.parse('2026-11-25T15:00:00Z');
  const ev = (action, date) => ({ action, date });
  const reg = ev('registration', '2018-07-08T00:00:00Z');
  assert.equal(sweep.registryChange({ events: [reg, ev('last changed', '2026-11-25T03:00:00Z')] }, at).changed, true);
  assert.equal(sweep.registryChange({ events: [reg, ev('last changed', '2026-11-15T16:00:00Z')] }, at).changed, true, 'ten days before');
  assert.equal(sweep.registryChange({ events: [reg, ev('last changed', '2026-11-15T14:00:00Z')] }, at).changed, false, 'more than ten days before');
  assert.equal(sweep.registryChange({ events: [reg, ev('last changed', '2026-11-28T14:00:00Z')] }, at).changed, true, 'three days after');
  assert.equal(sweep.registryChange({ events: [reg, ev('last changed', '2026-11-28T16:00:00Z')] }, at).changed, false, 'more than three days after');
  assert.equal(sweep.registryChange({ events: [ev('registration', '2020-11-24T00:00:00Z'), ev('last changed', '2026-11-25T03:00:00Z')] }, at).changed, false, 'renewal');
  assert.equal(sweep.registryChange({ events: [ev('registration', '2020-11-24T00:00:00Z'), ev('transfer', '2026-11-25T03:00:00Z'), ev('last changed', '2026-11-25T03:00:00Z')] }, at).event, 'transfer');
  assert.equal(sweep.registryChange({ events: [ev('registration', '2026-11-24T00:00:00Z'), ev('last changed', '2026-11-25T03:00:00Z')] }, at).changed, false, 'registered in the window');
  assert.equal(sweep.registryChange({ error: 'timeout', events: [] }, at).changed, false);
  assert.equal(sweep.registryChange(null, at).changed, false);
});

test('onProviderNameservers reads the Afternic hosts from nameserver-classes', () => {
  assert.equal(sweep.onProviderNameservers(['NS3.afternic.com.', 'ns4.afternic.com']), true);
  assert.equal(sweep.onProviderNameservers(['ns3.afternic.com', 'ada.ns.cloudflare.com']), false);
  assert.equal(sweep.onProviderNameservers([]), false);
  assert.equal(sweep.onProviderNameservers(null), false);
});

test('a pass starts at most once per interval, saves its cursor, and reports names per minute', async () => {
  const names = Array.from({ length: 25 }, (_, i) => `walk${String(i).padStart(2, '0')}.com`);
  const db = buildDb(names);
  const w = world(db, { listings: Object.fromEntries(names.map(n => [n, OFFER])) });
  // A budget that ends after the first batch: the cursor is saved mid-pass.
  const first = await sweep.runListingSweep(db, { client: w.client, clock: () => T0 + (w.asked.length >= 10 ? 10 * 60000 : 0), budgetMs: 60000, batch: 10, controlNames: 0, sleep: async () => {} });
  assert.equal(first.passCompleted, false);
  assert.equal(first.cursor, 'walk09.com');
  w.now = T0 + 20 * 60000;
  const rest = await w.run({ batch: 10, passIntervalMs: 20 * HOUR });
  assert.equal(rest.passCompleted, true);
  assert.equal(rest.checked, 15);
  assert.equal(w.asked.filter(n => n === 'walk03.com').length, 1, 'a name is read once per pass');
  const status = sweep.listingSweepStatus(db);
  assert.equal(status.lastFullPassAt, iso(w.now));
  assert.equal(status.lastPass.names, 25);
  assert.ok(status.lastPass.perMinute > 0);
  // The next pass does not start until the interval has passed.
  w.now = T0 + 2 * HOUR;
  const idle = await w.run({ passIntervalMs: 20 * HOUR });
  assert.equal(idle.idle, 'pass-current');
  assert.equal(idle.examined, 0);
  w.now = T0 + 21 * HOUR;
  assert.equal((await w.run({ passIntervalMs: 20 * HOUR })).checked, 25);
});

test('with no stored universe day the sweep idles and health says so', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const r = await sweep.runListingSweep(db, { clock: () => T0, client: { ensureFront: async () => { throw new Error('not reached'); } } });
  assert.equal(r.idle, 'no-universe');
  sweep.recordRun(db, r, T0);
  const check = freshness.evaluateFreshness({ now: iso(T0), listingSweep: sweep.listingSweepStatus(db) }, { now: iso(T0) }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(check.status, 'degraded');
  assert.match(check.detail, /no stored day of names on Afternic nameservers/);
  // A deployment where the lane never ran reports it as pending, which never lowers the verdict.
  const never = freshness.evaluateFreshness({ now: iso(T0), listingSweep: null }, { now: iso(T0) }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(never.status, 'pending');
});

test('freshness reports a current lane with its numbers, and a stalled one as degraded', () => {
  const status = { universe: { day: '2026-11-30', names: 2900000, source: 'zone-snapshots', failedZones: 0, error: null }, passStartedAt: '2026-11-30T02:00:00Z', lastFullPassAt: '2026-11-30T09:00:00Z', lastPass: null, namesPerMinute: 6900, lastRunAt: '2026-12-01T11:55:00Z', blocked: null, unknownCodes: {}, flipsPendingSecondCheck: 4, flipsPendingRegistry: 11, salesFound: 3 };
  const at = '2026-12-01T12:00:00Z';
  const ok = freshness.evaluateFreshness({ now: at, listingSweep: status }, { now: at }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.detail, 'last full pass 2026-11-30T09:00:00Z, 6900 names/min, universe 2026-11-30 (2900000 names), 4 flips awaiting a second check, 11 awaiting a registry change, 3 sales found');
  const stalled = freshness.evaluateFreshness({ now: at, listingSweep: { ...status, lastRunAt: '2026-12-01T06:00:00Z' } }, { now: at }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(stalled.status, 'degraded');
  const oldPass = freshness.evaluateFreshness({ now: at, listingSweep: { ...status, lastFullPassAt: '2026-11-28T09:00:00Z' } }, { now: at }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(oldPass.status, 'degraded');
  const oldUniverse = freshness.evaluateFreshness({ now: at, listingSweep: { ...status, universe: { ...status.universe, day: '2026-11-20' } } }, { now: at }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(oldUniverse.status, 'degraded');
});

function captureStore(day, zones) {
  const objects = new Map();
  const prefix = 'test/universe';
  const receipts = Object.entries(zones).map(([tld, text]) => {
    if (text == null) return { tld, snapshot: { key: `snap/${tld}-missing.gz`, bytes: 10, sha256: 'a'.repeat(64) } };
    const body = zlib.gzipSync(Buffer.from(text));
    objects.set(`snap/${day}/${tld}.gz`, body);
    return { tld, snapshot: { key: `snap/${day}/${tld}.gz`, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') } };
  });
  objects.set(`${prefix}/latest.json`, Buffer.from(JSON.stringify({ day, runId: 'r1', complete: true, zones: receipts })));
  const missing = () => { const e = new Error('missing'); e.name = 'NoSuchKey'; return e; };
  return { prefix, store: {
    async get(key) { if (!objects.has(key)) throw missing(); return objects.get(key); },
    async getStream(key) { if (!objects.has(key)) throw missing(); return Readable.from([objects.get(key)]); },
  } };
}
const ns = (name, ...hosts) => hosts.map(h => `${name}.\t172800\tin\tns\t${h}.`).join('\n');

test('the daily zone capture is the universe: every zone of the latest complete capture, streamed; listing state survives a refresh', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const first = captureStore('2026-11-29', {
    com: ['com.\t900\tin\tsoa\ta.gtld-servers.net. nstld.verisign-grs.com. 1 1800 900 604800 900', ns('alpha.com', 'ns3.afternic.com', 'ns4.afternic.com'), ns('beta.com', 'ns1.sedoparking.com'), ns('gamma.com', 'ns1.afternic.com', 'ns2.afternic.com'), ''].join('\n'),
    io: [ns('delta.io', 'ns3.afternic.com', 'ns4.afternic.com'), ''].join('\n'),
    net: null,
  });
  const r = await sweep.refreshListingUniverse(db, { store: first.store, prefix: first.prefix, observedZones: [], clock: () => T0 });
  assert.deepEqual({ refreshed: r.refreshed, day: r.day, names: r.names, source: r.source }, { refreshed: true, day: '2026-11-29', names: 3, source: 'zone-snapshots' });
  assert.deepEqual(r.failed.map(f => f.zone), ['net']);
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.TABLE} ORDER BY domain`).all().map(x => x.domain), ['alpha.com', 'delta.io', 'gamma.com']);
  const status = sweep.listingSweepStatus(db);
  assert.deepEqual({ day: status.universe.day, names: status.universe.names, source: status.universe.source, failedZones: status.universe.failedZones, error: status.universe.error }, { day: '2026-11-29', names: 3, source: 'zone-snapshots', failedZones: 1, error: null });
  // The unread zone is not treated as covered, so its names would not be dropped.
  assert.deepEqual(JSON.parse(db.prepare(`SELECT value FROM ${sweep.META_TABLE} WHERE key = 'universe_zones'`).get().value), ['com', 'io']);
  assert.equal((await sweep.refreshListingUniverse(db, { store: first.store, prefix: first.prefix, observedZones: [] })).reason, 'current');

  // The next day's capture: alpha.com is still there and keeps its listing state; gamma.com has left.
  db.prepare(`UPDATE ${sweep.TABLE} SET state = ?, listed_at = ?, listed_state = ? WHERE domain = 'alpha.com'`).run(sweep.S_BUY_NOW, T0, sweep.S_BUY_NOW);
  const next = captureStore('2026-11-30', { com: [ns('alpha.com', 'ns3.afternic.com', 'ns4.afternic.com'), ns('gamma.com', 'ada.ns.cloudflare.com'), ''].join('\n'), io: [ns('delta.io', 'ns3.afternic.com'), ''].join('\n') });
  const second = await sweep.refreshListingUniverse(db, { store: next.store, prefix: next.prefix, observedZones: [] });
  assert.equal(second.day, '2026-11-30');
  const alpha = db.prepare(`SELECT * FROM ${sweep.TABLE} WHERE domain = 'alpha.com'`).get();
  assert.equal(alpha.state, sweep.S_BUY_NOW);
  assert.equal(alpha.uday, Math.floor(Date.parse('2026-11-30T00:00:00Z') / DAY));
  assert.equal(db.prepare(`SELECT uday FROM ${sweep.TABLE} WHERE domain = 'gamma.com'`).get().uday, Math.floor(Date.parse('2026-11-29T00:00:00Z') / DAY), 'a name that left keeps the old day, and the sweep drops it');
});

test('the stored seller-nameserver day is a first-day seed only: used when nothing else can be read, replaced by the capture, never used again', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const hits = new Database(':memory:');
  require('../server/zone-ns-universe').ensureZoneNsUniverseSchema(hits);
  const addHit = hits.prepare('INSERT INTO zone_ns_universe_hits(day, domain, provider) VALUES (?, ?, ?)');
  const addRun = hits.prepare('INSERT INTO zone_ns_universe_runs(day, status) VALUES (?, ?)');
  for (const [name, provider] of [['a.com', 'Afternic'], ['b.com', 'Sedo'], ['c.com', 'Afternic']]) addHit.run('2026-09-02', name, provider);
  addRun.run('2026-09-02', 'complete');
  // A day still running is not a universe day.
  addHit.run('2026-09-03', 'z.com', 'Afternic');
  addRun.run('2026-09-03', 'running');
  // No evidence store: the seed starts the lane, and health names what is missing.
  const seeded = await sweep.refreshListingUniverse(db, { zoneHitsDb: hits, clock: () => T0 });
  assert.deepEqual({ refreshed: seeded.refreshed, day: seeded.day, names: seeded.names, source: seeded.source }, { refreshed: true, day: '2026-09-02', names: 2, source: 'zone-ns-universe-seed' });
  assert.match(sweep.listingSweepStatus(db).universe.error, /evidence store not configured \(DOMAINSCOUT_EVIDENCE_S3_\*\)/);
  const stale = freshness.evaluateFreshness({ now: iso(T0), listingSweep: sweep.listingSweepStatus(db) }, { now: iso(T0) }).checks.find(c => c.name === 'listing-sweep');
  assert.equal(stale.status, 'degraded');
  // A newer stored day is not taken: the seed is used once.
  hits.prepare("UPDATE zone_ns_universe_runs SET status = 'complete' WHERE day = '2026-09-03'").run();
  assert.equal((await sweep.refreshListingUniverse(db, { zoneHitsDb: hits })).reason, 'no-capture');
  assert.equal(sweep.listingSweepStatus(db).universe.day, '2026-09-02');
  // The capture takes over as soon as it can be read.
  const live = captureStore('2026-11-30', { com: [ns('a.com', 'ns3.afternic.com', 'ns4.afternic.com'), ''].join('\n') });
  const r = await sweep.refreshListingUniverse(db, { zoneHitsDb: hits, store: live.store, prefix: live.prefix });
  assert.deepEqual({ day: r.day, source: r.source, names: r.names }, { day: '2026-11-30', source: 'zone-snapshots', names: 1 });
  assert.equal(sweep.listingSweepStatus(db).universe.error, null);
  // With a capture readable from the start, the seed is never read.
  const fresh = new Database(':memory:');
  recon.ensureReconstructionSchema(fresh);
  assert.equal((await sweep.refreshListingUniverse(fresh, { zoneHitsDb: hits, store: live.store, prefix: live.prefix })).source, 'zone-snapshots');
  assert.deepEqual(fresh.prepare(`SELECT domain FROM ${sweep.TABLE}`).all().map(x => x.domain), ['a.com']);
  assert.equal((await sweep.refreshListingUniverse(new Database(':memory:'), {})).reason, 'no-universe-source');
});

test('every read the lane and the ledger add is a primary-key or small-index read', () => {
  const db = buildDb(['a.com']);
  const plan = sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ');
  assert.match(plan(`SELECT domain FROM ${sweep.TABLE} WHERE domain > '' ORDER BY domain LIMIT 10`), /SEARCH .* USING PRIMARY KEY/);
  assert.match(plan(`SELECT * FROM ${sweep.FLIPS_TABLE} WHERE status = 'pending-confirm' ORDER BY first_unlisted_at LIMIT 10`), /USING INDEX idx_sale_watch_listing_flips_status/);
  assert.match(plan(`SELECT day, evidence_json FROM ${sweep.SALES_TABLE} WHERE domain = 'a.com'`), /USING PRIMARY KEY/);
  assert.match(plan(`SELECT day FROM ${sweep.SALES_TABLE} WHERE day >= '2026-11-01' AND day <= '2026-11-30' AND ledger_id IS NOT NULL`), /USING INDEX idx_sale_watch_listing_sales_day/);
});

test('a zone with no published zone file joins the universe from its observed capture; a stale or missing one is reported', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const cap = captureStore('2026-11-29', { com: [ns('alpha.com', 'ns3.afternic.com', 'ns4.afternic.com'), ''].join('\n') });
  const body = zlib.gzipSync(Buffer.from([ns('brand.ai', 'ns1.afternic.com', 'ns2.afternic.com'), ns('built.ai', 'ada.ns.cloudflare.com'), ''].join('\n')));
  const snapshot = { key: 'snap/observed-ai.gz', bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  const inner = cap.store;
  const extra = new Map([
    ['snap/observed-ai.gz', body],
    [`${cap.prefix}/observed/ai/latest.json`, Buffer.from(JSON.stringify({ tld: 'ai', day: '2026-11-28', complete: true, receipt: { tld: 'ai', snapshot } }))],
    [`${cap.prefix}/observed/si/latest.json`, Buffer.from(JSON.stringify({ tld: 'si', day: '2026-11-20', complete: true, receipt: { tld: 'si', snapshot } }))],
  ]);
  const store = {
    async get(key) { return extra.has(key) ? extra.get(key) : inner.get(key); },
    async getStream(key) { return extra.has(key) ? Readable.from([extra.get(key)]) : inner.getStream(key); },
  };
  const r = await sweep.refreshListingUniverse(db, { store, prefix: cap.prefix, observedZones: ['ai', 'si', 'io', 'com'], clock: () => T0 });
  assert.equal(r.refreshed, true);
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.TABLE} ORDER BY domain`).all().map(x => x.domain), ['alpha.com', 'brand.ai']);
  assert.deepEqual(JSON.parse(db.prepare(`SELECT value FROM ${sweep.META_TABLE} WHERE key = 'universe_zones'`).get().value), ['com', 'ai']);
  // .si is eight days behind and .io has no observed capture: both are named, neither is treated as covered.
  assert.deepEqual(r.failed.map(f => f.zone).sort(), ['io', 'si']);
});

test('an observed capture that finishes after the day was loaded joins the same day without re-reading the loaded zones', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const cap = captureStore('2026-11-29', { com: [ns('alpha.com', 'ns3.afternic.com', 'ns4.afternic.com'), ''].join('\n') });
  const body = zlib.gzipSync(Buffer.from([ns('brand.ai', 'ns1.afternic.com', 'ns2.afternic.com'), ''].join('\n')));
  const snapshot = { key: 'snap/observed-ai.gz', bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  const extra = new Map();
  const reads = [];
  const store = {
    async get(key) { return extra.has(key) ? extra.get(key) : cap.store.get(key); },
    async getStream(key) { reads.push(key); return extra.has(key) ? Readable.from([extra.get(key)]) : cap.store.getStream(key); },
  };
  const first = await sweep.refreshListingUniverse(db, { store, prefix: cap.prefix, observedZones: ['ai'], clock: () => T0 });
  assert.equal(first.refreshed, true);
  assert.deepEqual(first.failed.map(f => f.zone), ['ai']);
  extra.set('snap/observed-ai.gz', body);
  extra.set(`${cap.prefix}/observed/ai/latest.json`, Buffer.from(JSON.stringify({ tld: 'ai', day: '2026-11-29', complete: true, receipt: { tld: 'ai', snapshot } })));
  reads.length = 0;
  const second = await sweep.refreshListingUniverse(db, { store, prefix: cap.prefix, observedZones: ['ai'], clock: () => T0 });
  assert.equal(second.refreshed, true);
  assert.equal(second.names, 2);
  assert.deepEqual(reads, ['snap/observed-ai.gz'], 'only the late zone is read');
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.TABLE} ORDER BY domain`).all().map(x => x.domain), ['alpha.com', 'brand.ai']);
  assert.deepEqual(JSON.parse(db.prepare(`SELECT value FROM ${sweep.META_TABLE} WHERE key = 'universe_zones'`).get().value), ['com', 'ai']);
  assert.equal((await sweep.refreshListingUniverse(db, { store, prefix: cap.prefix, observedZones: ['ai'], clock: () => T0 })).reason, 'current');
});

test('an observed zone captured again the same day is read again: its new names join, loaded zones are not re-read, the count stays true', async () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const cap = captureStore('2026-11-29', { com: [ns('alpha.com', 'ns3.afternic.com', 'ns4.afternic.com'), ''].join('\n') });
  const extra = new Map();
  const publish = (key, names) => {
    const body = zlib.gzipSync(Buffer.from([...names.map(name => ns(name, 'ns1.afternic.com', 'ns2.afternic.com')), ''].join('\n')));
    extra.set(key, body);
    extra.set(`${cap.prefix}/observed/ai/latest.json`, Buffer.from(JSON.stringify({ tld: 'ai', day: '2026-11-29', complete: true, receipt: { tld: 'ai', snapshot: { key, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') } } })));
  };
  const reads = [];
  const store = {
    async get(key) { return extra.has(key) ? extra.get(key) : cap.store.get(key); },
    async getStream(key) { reads.push(key); return extra.has(key) ? Readable.from([extra.get(key)]) : cap.store.getStream(key); },
  };
  const refresh = () => sweep.refreshListingUniverse(db, { store, prefix: cap.prefix, observedZones: ['ai'], clock: () => T0 });
  publish('snap/observed-ai-small.gz', ['brand.ai']);
  assert.equal((await refresh()).names, 2);
  assert.equal((await refresh()).reason, 'current');
  db.prepare(`UPDATE ${sweep.TABLE} SET state = 1 WHERE domain = 'brand.ai'`).run();

  publish('snap/observed-ai-full.gz', ['brand.ai', 'compute.ai', 'inference.ai']);
  reads.length = 0;
  const again = await refresh();
  assert.equal(again.refreshed, true);
  assert.deepEqual(reads, ['snap/observed-ai-full.gz'], 'only the zone captured again is read');
  assert.equal(again.names, 4, 'names the day already held are not counted twice');
  assert.deepEqual(db.prepare(`SELECT domain, state FROM ${sweep.TABLE} ORDER BY domain`).all().map(x => `${x.domain}:${x.state}`), ['alpha.com:0', 'brand.ai:1', 'compute.ai:0', 'inference.ai:0'], 'a name already there keeps its listing state');
  assert.equal((await refresh()).reason, 'current');

  // A lane that loaded the day before it recorded which capture it read reads the observed zone once more.
  db.prepare(`DELETE FROM ${sweep.META_TABLE} WHERE key = 'universe_observed_runs'`).run();
  reads.length = 0;
  assert.equal((await refresh()).names, 4);
  assert.deepEqual(reads, ['snap/observed-ai-full.gz']);
  assert.equal((await refresh()).reason, 'current');
});

test('by default only .com and .ai are swept; a name in any other zone is left out of the universe', async () => {
  assert.deepEqual([...sweep.sweptZones({})].sort(), ['ai', 'com']);
  assert.equal(sweep.sweptZones({ DOMAINSCOUT_SALE_WATCH_LISTING_SWEEP_ZONES: '*' }), null);
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  const cap = captureStore('2026-11-29', { com: [ns('alpha.com', 'ns3.afternic.com'), ''].join('\n'), io: [ns('delta.io', 'ns3.afternic.com'), ''].join('\n') });
  const r = await sweep.refreshListingUniverse(db, { store: cap.store, prefix: cap.prefix, observedZones: [], zones: sweep.sweptZones({}), clock: () => T0 });
  assert.equal(r.refreshed, true);
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.TABLE} ORDER BY domain`).all().map(x => x.domain), ['alpha.com']);
});

test('a busy database is waited out: the universe refresh still reads the zone', async () => {
  const file = path.join(os.tmpdir(), `listing-busy-${process.pid}-${Date.now()}.db`);
  const db = new Database(file);
  recon.ensureReconstructionSchema(db);
  sweep.ensureListingSchema(db);
  db.pragma('busy_timeout = 50');
  const other = new Database(file);
  other.exec('BEGIN IMMEDIATE');
  // The holder lets go from another thread's timer: the lane's synchronous waits block this one.
  const { Worker } = require('node:worker_threads');
  other.exec('COMMIT'); other.close();
  const holder = new Worker(`const D=require(${JSON.stringify(require.resolve('better-sqlite3'))});const d=new D(${JSON.stringify(file)});d.exec('BEGIN IMMEDIATE');require('node:worker_threads').parentPort.postMessage('held');setTimeout(()=>{d.exec('COMMIT');d.close()},900);`, { eval: true });
  await new Promise(resolve => holder.once('message', resolve));
  const cap = captureStore('2026-11-29', { com: [ns('alpha.com', 'ns3.afternic.com'), ''].join('\n') });
  const r = await sweep.refreshListingUniverse(db, { store: cap.store, prefix: cap.prefix, observedZones: [], clock: () => T0 });
  assert.equal(r.refreshed, true);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(db.prepare(`SELECT domain FROM ${sweep.TABLE}`).all().map(x => x.domain), ['alpha.com']);
  db.close();
});

test('the client finds the front ceiling: fewer connections when refused, a slow climb back, the refused rate not retried at once', () => {
  const client = sweep.createLanderClient({ concurrency: 256, startConcurrency: 128 });
  assert.equal(client.concurrency, 128);
  assert.equal(client.ease(), 96);
  for (let i = 0; i < 20; i += 1) client.recover();
  assert.equal(client.concurrency, 124, 'stops just under the refused rate');
  for (let i = 0; i < 100; i += 1) client.recover();
  assert.ok(client.concurrency > 128, 'probes above it again later');
  assert.ok(client.concurrency <= 256);
});

test('a refused check is read again in the same batch instead of losing the batch', async () => {
  const db = buildDb(['a.com', 'b.com']);
  const w = world(db, {});
  let first = true;
  w.client.check = async domain => { w.asked.push(domain); if (domain === 'a.com' && first) { first = false; return { state: 'unknown', code: null, status: 0, error: 'ECONNRESET' }; } return { ...BUY, status: 307 }; };
  const r = await w.run();
  assert.equal(r.blockedBatches, 0);
  assert.equal(r.listed, 2);
  assert.deepEqual(w.asked.filter(d => d === 'a.com').length, 2);
});
