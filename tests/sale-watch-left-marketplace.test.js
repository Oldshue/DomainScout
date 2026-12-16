'use strict';

// Sold = the name was listed at a marketplace and left for nameservers its
// seller does not run (a DNS or hosting provider, the buyer's own nameservers,
// a web host while the registry record is at another company). A built site is
// supporting evidence, not required. The shapes below are the six names of
// @mayadotone's 2026-11-29 list as production recorded them, then every
// departure that must stay off the list.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const ev = require('../server/sale-watch-evidence');
const classes = require('../server/nameserver-classes');
const recon = require('../server/sale-watch-reconstruction');
const search = require('../server/sale-watch-search');
const store = require('../server/sale-watch-assessments');

const NOW = new Date('2026-12-01T18:00:00Z');
const DAY = '2026-12-01';
const AFTERNIC = ['ns1.afternic.com', 'ns2.afternic.com'];
const ATOM = ['ns1.atom.com', 'ns2.atom.com'];
const NAMEBRIGHT = ['nsg1.namebrightdns.com', 'nsg2.namebrightdns.com'];
const SEDO = ['ns1.sedoparking.com', 'ns2.sedoparking.com'];
const DAN = ['ns1.dan.com', 'ns2.dan.com'];
const CLOUDFLARE = ['norm.ns.cloudflare.com', 'sharon.ns.cloudflare.com'];
const NSONE = ['dns1.p01.nsone.net', 'dns2.p01.nsone.net'];
const ROUTE53 = ['ns-1.awsdns-01.org', 'ns-2.awsdns-02.com', 'ns-3.awsdns-03.net', 'ns-4.awsdns-04.co.uk'];
const GODADDY = ['ns01.domaincontrol.com', 'ns02.domaincontrol.com'];
const NAMECHEAP_HOSTING = ['dns1.namecheaphosting.com', 'dns2.namecheaphosting.com'];
const OWN = ['ns1.acmecorp.net', 'ns2.acmecorp.net'];

const site = (domain, o = {}) => ({ active: true, parked: false, placeholder: false, status: 200, title: 'Acme analytics platform', finalUrl: `https://${domain}/`, ...o });
const NO_SITE = { active: false, status: null, error: 'ECONNREFUSED' };
const EVENTS = [{ action: 'registration', date: '2019-03-14T00:00:00Z' }, { action: 'expiration', date: '2027-03-14T00:00:00Z' }];
const rdap = (registrar, o = {}) => ({ registrar, statuses: ['client transfer prohibited'], events: EVENTS, checkedAt: `${DAY}T15:00:00Z`, ...o });
const GD = 'GoDaddy.com, LLC';

function entry(domain, from, to, discovery = {}, extra = {}) {
  return {
    domain, tier: 'suspected', reportDate: DAY, sellerNameservers: from, buyerNameservers: to,
    discovery: { movement: { day: DAY, prevDay: '2026-11-30', previousNameservers: from, currentNameservers: to, previousClass: 'seller', source: 'daily-zone-delegation-diff' }, structurallyMoved: true, departureDate: DAY, ...discovery },
    ...extra,
  };
}
const assess = (e, opts = {}) => ev.assessSaleEntry(e, { now: NOW, ...opts });
function assertSold(e, opts) {
  const r = assess(e, opts);
  assert.equal(r.classification, 'likely-sale', `${e.domain}: ${r.classification} (${r.rationale})`);
  assert.equal(r.tier, 'probable', e.domain);
  assert.equal(ev.ledgerVerdict(r), 'sold', e.domain);
  return r;
}
function assertNotSold(e, opts, classification = null) {
  const r = assess(e, opts);
  assert.notEqual(ev.ledgerVerdict(r), 'sold', `${e.domain}: ${r.classification} must not be sold (${r.rationale})`);
  assert.notEqual(r.assessment.leftMarketplace, true, e.domain);
  if (classification) assert.equal(r.classification, classification, `${e.domain}: ${r.rationale}`);
  return r;
}

// ── the six names ────────────────────────────────────────────────────────

test('mymcp.com: Afternic to a Cloudflare account, same registrar, nothing built yet: sold', () => {
  const r = assertSold(entry('mymcp.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: NO_SITE }));
  assert.equal(r.assessment.basis, 'left-marketplace');
  assert.equal(r.assessment.buyerUse, false, 'no site was needed');
  assert.match(r.rationale, /Afternic/);
  assert.ok(r.assessment.signals.some(s => /nameservers the seller does not run/.test(s)));
});

test('nextapps.com: Afternic to a Cloudflare account with a site up: sold', () => {
  assertSold(entry('nextapps.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: site('nextapps.com') }));
});

test('aibothq.com and claimmycredit.com: Atom to NS1, with and without a site: sold', () => {
  assertSold(entry('aibothq.com', ATOM, NSONE, { rdap: rdap(GD), homepage: site('aibothq.com', { title: 'AIBotHQ: build and run AI bots' }), buyerUse: true }));
  assertSold(entry('claimmycredit.com', ATOM, NSONE, { rdap: rdap('NameCheap, Inc.'), homepage: NO_SITE }));
});

test('aprun.com: HugeDomains/NameBright to a web host\'s nameservers while the registry record stays at NameBright: sold', () => {
  const e = entry('aprun.com', NAMEBRIGHT, NAMECHEAP_HOSTING, { rdap: rdap('TurnCommerce, Inc. DBA NameBright.com'), homepage: NO_SITE });
  assertSold(e);
  // The same nameservers under the host's own registrar are that registrar's default: not sold.
  assertNotSold(entry('samehost.com', AFTERNIC, NAMECHEAP_HOSTING, { rdap: rdap('NameCheap, Inc.'), homepage: NO_SITE }));
});

test('hawthorne.io: Afternic to the same registrar\'s default nameservers, no registrar change, no site: not sold (a delisting looks the same)', () => {
  assertNotSold(entry('hawthorne.io', AFTERNIC, GODADDY, { rdap: rdap(GD), homepage: NO_SITE }));
});

test('other marketplaces and destinations: Sedo, Dan, the buyer\'s own nameservers, Route 53', () => {
  assertSold(entry('sedolisted.com', SEDO, CLOUDFLARE, { rdap: rdap('Key-Systems GmbH'), homepage: NO_SITE }));
  assertSold(entry('danlisted.com', DAN, ROUTE53, { rdap: rdap(GD), homepage: NO_SITE }));
  assertSold(entry('customns.com', AFTERNIC, OWN, { rdap: rdap(GD), homepage: NO_SITE }));
});

// ── still not sold ───────────────────────────────────────────────────────

test('both first checks must be in: no registry record or no site check, no verdict yet', () => {
  assertNotSold(entry('noregistry.com', AFTERNIC, CLOUDFLARE, { homepage: NO_SITE }));
  assertNotSold(entry('noregistry2.com', AFTERNIC, CLOUDFLARE, { rdap: { error: 'timeout' }, homepage: NO_SITE }));
  assertNotSold(entry('nosite.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD) }));
});

test('expiry: a registry expiry status or a departure just after the yearly expiry date', () => {
  assertNotSold(entry('redemption.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD, { statuses: ['redemption period'] }), homepage: NO_SITE }), {}, 'expiration');
  const lapsed = [{ action: 'registration', date: '2019-11-28T00:00:00Z' }, { action: 'expiration', date: '2026-11-28T00:00:00Z' }];
  const r = assertNotSold(entry('anniversary.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD, { events: lapsed }), homepage: NO_SITE }), {}, 'expiration');
  assert.equal(r.assessment.basis, 'anniversary');
});

test('owner migration: a never-listed name moving registrars with its registrar\'s nameservers', () => {
  const e = entry('workbench.com', ['ns55.domaincontrol.com', 'ns56.domaincontrol.com'], ['bob.ns.cloudflare.com', 'alice.ns.cloudflare.com'], {
    rdap: rdap('Cloudflare, Inc.', { registrarId: '1910', transferAt: DAY }), homepage: site('workbench.com'),
  });
  assertNotSold(e, {}, 'owner-migration');
});

test('bulk cohorts: a batch on the movement tape, several names onto one owner\'s nameservers, a one-day spike on a shared set', () => {
  const movement = { day: DAY, prevDay: '2026-11-30', previousNameservers: AFTERNIC, currentNameservers: OWN, cohortSize: 40, source: 'daily-zone-delegation-diff' };
  assertNotSold(entry('batch.com', AFTERNIC, OWN, { movement, rdap: rdap(GD), homepage: NO_SITE }), {}, 'portfolio-kit');
  // One account's Cloudflare pair, a private set: three seller departures in a day are one owner moving a portfolio.
  const sameDay = () => ({ dailyCount: ev.ONE_OWNER_DAILY, weekCount: ev.ONE_OWNER_DAILY });
  assertNotSold(entry('pairbatch.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: NO_SITE }), { departureCohortLookup: sameDay });
  assertNotSold(entry('ownbatch.com', AFTERNIC, OWN, { rdap: rdap(GD), homepage: NO_SITE }), { departureCohortLookup: sameDay });
  // A second name on the same pair that week is still one buyer buying two names.
  assertSold(entry('pairtwo.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: NO_SITE }), { departureCohortLookup: () => ({ dailyCount: 1, weekCount: 2 }) });
  // A shared set (Wix: every customer has the same two hosts) takes names daily; only a spike reads as a batch.
  const wix = ['ns10.wixdns.net', 'ns11.wixdns.net'];
  assertSold(entry('wixusual.com', AFTERNIC, wix, { rdap: rdap(GD), homepage: site('wixusual.com') }), { departureCohortLookup: () => ({ dailyCount: 6, weekCount: 40 }) });
  assertNotSold(entry('wixspike.com', AFTERNIC, wix, { rdap: rdap(GD), homepage: NO_SITE }), { departureCohortLookup: () => ({ dailyCount: 60, weekCount: 70 }) });
});

test('seller to seller, seller to parking, and a for-sale lander on any nameservers', () => {
  assertNotSold(entry('relisted.com', AFTERNIC, SEDO, { rdap: rdap(GD), homepage: NO_SITE }), {}, 'platform-destination');
  assertNotSold(entry('parked.com', AFTERNIC, ['ns1.bodis.com', 'ns2.bodis.com'], { rdap: rdap(GD), homepage: NO_SITE }), {}, 'platform-destination');
  assertNotSold(entry('lander.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: site('lander.com', { title: 'lander.com is for sale', parked: true }) }), {}, 'lander-migration');
  assertNotSold(entry('salens.com', AFTERNIC, ['ns1.domains-for-sale.net', 'ns2.domains-for-sale.net'], { rdap: rdap(GD), homepage: NO_SITE }));
});

test('registrar-origin, never listed: the owner moving hosts', () => {
  assertNotSold(entry('neverlisted.com', GODADDY, CLOUDFLARE, { rdap: rdap(GD), homepage: site('neverlisted.com') }), {}, 'no-seller-origin');
});

test('a registrar\'s default nameservers are never enough without a site, registrar change or not', () => {
  assertNotSold(entry('delisted.com', AFTERNIC, GODADDY, { rdap: rdap(GD), homepage: NO_SITE }));
  const moved = entry('portfolio.com', ATOM, GODADDY, {
    rdap: rdap(GD, { events: [...EVENTS, { action: 'transfer', date: '2026-11-30T00:00:00Z' }] }),
    transferEvidence: { registrarChanged: true, fromRegistrar: 'eNom, LLC', toRegistrar: GD, observedAt: `${DAY}T15:00:00Z` }, homepage: NO_SITE,
  });
  const r = assertNotSold(moved);
  assert.equal(r.classification, 'likely-sale', 'kept as before: a transfer lead in the stored views, not on the sold list');
  // The same departure with a site on it is sold, as before this rule.
  const built = entry('portfoliobuilt.com', ATOM, GODADDY, { ...moved.discovery, homepage: site('portfoliobuilt.com', { title: 'PortfolioBuilt: track your investments' }), buyerUse: true });
  assert.equal(ev.ledgerVerdict(assess(built)), 'sold');
});

test('a name registered days ago, and nameservers under the name itself', () => {
  const fresh = [{ action: 'registration', date: '2026-11-20T00:00:00Z' }, { action: 'expiration', date: '2027-11-20T00:00:00Z' }];
  assertNotSold(entry('fresh.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD, { events: fresh }), homepage: NO_SITE }));
  assertNotSold(entry('ownlabel.com', AFTERNIC, ['ns1.ownlabel.com', 'ns2.ownlabel.com'], { rdap: rdap(GD), homepage: NO_SITE }));
});

test('NameBright account nameservers: a HugeDomains purchase held for years counts, a recent DropCatch win does not', () => {
  const account = ['ns1.namebrightdns.com', 'ns2.namebrightdns.com'];
  assertSold(entry('heldforyears.com', account, CLOUDFLARE, { rdap: rdap('TurnCommerce, Inc. DBA NameBright.com'), homepage: NO_SITE }));
  const caught = [{ action: 'registration', date: '2026-09-25T00:00:00Z' }, { action: 'expiration', date: '2027-09-25T00:00:00Z' }];
  assertNotSold(entry('caught.com', account, CLOUDFLARE, { rdap: rdap('DropCatch.com 1100 LLC', { events: caught }), homepage: NO_SITE }));
  assertNotSold(entry('caught34.com', ['ns3.namebrightdns.com', 'ns4.namebrightdns.com'], CLOUDFLARE, { rdap: rdap('DropCatch.com 1100 LLC', { events: caught }), homepage: NO_SITE }));
  assertNotSold(entry('nationwidepet.com', ['ns1.monikerdns.net', 'ns2.monikerdns.net'], CLOUDFLARE, { rdap: rdap('GoDaddy.com, LLC', { transferAt: '2026-12-01T00:00:00Z' }), homepage: NO_SITE }));
});

// ── nameserver helpers ───────────────────────────────────────────────────

test('registrarRunsNameservers: the registry record\'s registrar against the nameserver family', () => {
  assert.equal(classes.registrarRunsNameservers(GODADDY, GD), true);
  assert.equal(classes.registrarRunsNameservers(GODADDY, 'NameCheap, Inc.'), false);
  assert.equal(classes.registrarRunsNameservers(NAMECHEAP_HOSTING, 'NameCheap, Inc.'), true);
  assert.equal(classes.registrarRunsNameservers(NAMECHEAP_HOSTING, 'TurnCommerce, Inc. DBA NameBright.com'), false);
  assert.equal(classes.registrarRunsNameservers(OWN, GD), null, 'an uncataloged set says nothing');
  assert.equal(classes.registrarRunsNameservers(GODADDY, ''), null, 'no registrar on record says nothing');
  assert.equal(classes.hostingCompanyDns(NAMECHEAP_HOSTING), true);
  assert.equal(classes.hostingCompanyDns(GODADDY), false);
  assert.equal(classes.accountScopedDns(CLOUDFLARE), true);
  assert.equal(classes.accountScopedDns(ROUTE53), true);
  assert.equal(classes.accountScopedDns(['ns10.wixdns.net', 'ns11.wixdns.net']), false);
});

// ── stored path: the seller-departure queues and the search read ─────────

function buildDb() {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  search.ensureSearchSchema(db);
  return db;
}
function insert(db, domain, day, from, to, discovery = {}) {
  const e = entry(domain, from, to, discovery);
  e.reportDate = day; e.discovery.departureDate = day; e.discovery.movement = { ...e.discovery.movement, day, prevDay: day };
  db.prepare(`INSERT INTO sale_watch_candidates
    (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, evidence_json, updated_at)
    VALUES (?, ?, ?, 'zone-seller-departure', ?, 'exited', ?, 1, ?, ?)`).run(domain, day, day, day, day, JSON.stringify(e), `${day}T06:00:00Z`);
  search.writeSearchDocument(db, domain, JSON.stringify(e));
}
const checked = { rdap: rdap(GD), homepage: NO_SITE };

test('new seller departures are assessed first, newest day first, ahead of rows that waited longer', async () => {
  const db = buildDb();
  for (let i = 0; i < 6; i += 1) insert(db, `backlog${i}.com`, '2026-10-01', AFTERNIC, CLOUDFLARE, checked);
  insert(db, 'yesterday.com', '2026-11-30', AFTERNIC, CLOUDFLARE, checked);
  insert(db, 'today.com', DAY, AFTERNIC, CLOUDFLARE, checked);
  store.ensureAssessmentSchema(db);
  db.prepare("UPDATE sale_watch_assessments SET dirty = 1, dirty_since = '2026-11-01T00:00:00.000Z'").run();
  db.prepare("UPDATE sale_watch_assessments SET dirty_since = '2026-12-01T16:00:00.000Z' WHERE domain IN ('today.com', 'yesterday.com')").run();
  const pass = await store.ensureStoredAssessments(db, { now: NOW, batch: 1, limit: 2, log: null });
  assert.equal(pass.phases[0].phase, 'assess-departures', JSON.stringify(pass.phases.map(p => p.phase)));
  const written = db.prepare("SELECT domain, classification FROM sale_watch_assessments WHERE dirty = 0 ORDER BY domain").all();
  assert.deepEqual(written.map(r => r.domain), ['today.com', 'yesterday.com'], 'the two newest departures, not the six that waited a month');
  assert.ok(written.every(r => r.classification === 'likely-sale'));
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT k.domain FROM sale_watch_candidate_keys k INDEXED BY idx_sale_watch_candidate_keys_seller
    WHERE k.seller_dep = 1 AND k.live = 1 AND k.eligible = 1 AND k.exit_observed_day >= '2026-11-24' AND (k.exit_observed_day, k.domain) < ('z', 'z')
      AND EXISTS (SELECT 1 FROM sale_watch_assessments a INDEXED BY idx_sale_watch_assessments_dirty WHERE a.dirty = 1 AND a.domain = k.domain)
    ORDER BY k.exit_observed_day DESC, k.domain DESC LIMIT 5`).all().map(r => r.detail).join(' | ');
  assert.ok(!/TEMP B-TREE|SCAN k(?! USING)/i.test(plan), `read in index order, no sort and no table scan: ${plan}`);
  db.close();
});

test('the one-off pass for a new sale rule re-judges only stored seller departures whose verdict can change, once', async () => {
  const db = buildDb();
  insert(db, 'held.com', '2026-11-20', AFTERNIC, CLOUDFLARE, checked);
  insert(db, 'expired.com', '2026-11-20', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD, { statuses: ['redemption period'] }), homepage: NO_SITE });
  insert(db, 'tooold.com', '2026-10-01', AFTERNIC, CLOUDFLARE, checked);
  await store.ensureStoredAssessments(db, { now: NOW, log: null });
  // As stored before the rule: an unconfirmed move (and an expiry, which the rule cannot change).
  const stale = JSON.stringify({ version: ev.VERSION, basis: null });
  db.prepare("UPDATE sale_watch_assessments SET tier = 'suspected', classification = 'unconfirmed-move', assessment_json = ?, dirty = 0 WHERE domain IN ('held.com', 'tooold.com')").run(stale);
  db.prepare("UPDATE sale_watch_assessments SET assessed_at = '2026-11-21T00:00:00.000Z', dirty = 0").run();
  db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(store.META_SOLD_RULE);
  const pass = await store.ensureStoredAssessments(db, { now: NOW, log: null });
  const phase = pass.phases.find(p => p.phase === 'assess-sold-rule');
  assert.ok(phase, JSON.stringify(pass.phases.map(p => p.phase)));
  assert.equal(phase.examined, 1, 'held.com only: expired.com cannot change and tooold.com is outside the 30 days');
  const row = d => db.prepare('SELECT classification, assessed_at FROM sale_watch_assessments WHERE domain = ?').get(d);
  assert.equal(row('held.com').classification, 'likely-sale');
  assert.equal(row('tooold.com').classification, 'unconfirmed-move');
  assert.equal(row('expired.com').assessed_at, '2026-11-21T00:00:00.000Z', 'not rewritten');
  const state = store.soldRuleState(db);
  assert.equal(state.rule, ev.SOLD_RULE);
  assert.equal(state.done, true);
  const again = await store.ensureStoredAssessments(db, { now: NOW, log: null });
  assert.ok(!again.phases.some(p => p.phase === 'assess-sold-rule'), 'done once per rule');
  db.close();
});

test('a name search reads its matches through the domain index: found in every view, including "all"', async () => {
  const db = buildDb();
  insert(db, 'mymcp.com', '2026-11-29', AFTERNIC, CLOUDFLARE, checked);
  insert(db, 'edgeinference.com', '2026-11-30', ATOM, NSONE, checked);
  for (let i = 0; i < 40; i += 1) insert(db, `filler${i}.com`, '2026-11-28', AFTERNIC, CLOUDFLARE, checked);
  await store.ensureStoredAssessments(db, { now: NOW, log: null });
  for (const view of ['all', 'probable']) {
    const prefix = store.readStoredLedgerEntries(db, { view, q: 'mymcp', days: 30, now: NOW, limit: 50 });
    assert.equal(prefix.status, 'ready', view);
    assert.deepEqual(prefix.entries.map(e => e.domain), ['mymcp.com'], view);
    const word = store.readStoredLedgerEntries(db, { view, q: 'inference', days: 30, now: NOW, limit: 50 });
    assert.deepEqual(word.entries.map(e => e.domain), ['edgeinference.com'], view);
  }
  // The read through the domain index (what a large view gets): same rows, same order, paged.
  for (const view of ['all', 'probable']) {
    const walk = store.readStoredLedgerEntries(db, { view, q: 'filler', days: 30, now: NOW, limit: 100, searchDriving: 'view' }).entries.map(e => e.domain);
    const index = store.readStoredLedgerEntries(db, { view, q: 'filler', days: 30, now: NOW, limit: 100, searchDriving: 'index' });
    assert.equal(index.search.read, 'domain-index');
    assert.equal(walk.length, 40);
    assert.deepEqual(index.entries.map(e => e.domain), walk, view);
    const second = store.readStoredLedgerEntries(db, { view, q: 'filler', days: 30, now: NOW, limit: 7, offset: 7, searchDriving: 'index' }).entries.map(e => e.domain);
    assert.deepEqual(second, walk.slice(7, 14), `${view}: second page`);
    assert.deepEqual(store.readStoredLedgerEntries(db, { view, q: 'mymcp', days: 30, now: NOW, limit: 50, searchDriving: 'index' }).entries.map(e => e.domain), ['mymcp.com']);
  }
  const none = store.readStoredLedgerEntries(db, { view: 'all', q: 'zzzznotthere', days: 30, now: NOW, limit: 50 });
  assert.equal(none.status, 'ready');
  assert.equal(none.entries.length, 0);
  db.close();
});

// ── the registry read behind the verdict ─────────────────────────────────

test('a failed RDAP bootstrap read never sends .com/.net/.org registry reads to rdap.org, and is asked again', async () => {
  const { inspectRdap } = require('../server/sale-watch-discovery');
  const calls = [];
  let bootstrapUp = false;
  const body = JSON.stringify({ objectClassName: 'domain', ldhName: 'EXAMPLE.NET', status: ['client transfer prohibited'], events: [{ eventAction: 'registration', eventDate: '2019-03-14T00:00:00Z' }] });
  const fetchImpl = async url => {
    const u = String(url); calls.push(u);
    if (u === 'https://data.iana.org/rdap/dns.json') {
      if (!bootstrapUp) throw new Error('fetch failed');
      return new Response(JSON.stringify({ services: [[['shop'], ['https://rdap.registry.example/']]] }), { status: 200 });
    }
    if (u.startsWith('https://rdap.org/')) return new Response('blocked', { status: 403 });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/rdap+json' } });
  };
  const pacer = async () => {};
  const net = await inspectRdap('example.net', fetchImpl, { pacer, env: {} });
  assert.equal(net.error, undefined, JSON.stringify(net));
  assert.equal(net.sourceUrl, 'https://rdap.verisign.com/net/v1/domain/example.net');
  assert.equal((await inspectRdap('example.com', fetchImpl, { pacer, env: {} })).sourceUrl, 'https://rdap.verisign.com/com/v1/domain/example.com');
  assert.equal((await inspectRdap('example.org', fetchImpl, { pacer, env: {} })).sourceUrl, 'https://rdap.publicinterestregistry.org/rdap/domain/example.org');
  assert.ok(!calls.some(u => u.startsWith('https://rdap.org/')), calls.join(' '));
  assert.equal(calls.filter(u => u.endsWith('/dns.json')).length, 1, 'one bootstrap read per retry interval');
  // Once the retry interval has passed the bootstrap is read again and used.
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    bootstrapUp = true;
    assert.equal((await inspectRdap('example.shop', fetchImpl, { pacer, env: {} })).sourceUrl, 'https://rdap.registry.example/domain/example.shop');
  } finally { Date.now = realNow; }
  assert.equal(calls.filter(u => u.endsWith('/dns.json')).length, 2);
});

test('a probe whose registry read fails keeps the registry record already on file', async () => {
  const db = buildDb();
  insert(db, 'kept.com', DAY, AFTERNIC, CLOUDFLARE, checked);
  const row = db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get('kept.com');
  const failing = async candidate => ({
    ...entry(candidate.domain, AFTERNIC, CLOUDFLARE, { homepage: NO_SITE, rdap: { checkedAt: '2026-12-02T09:25:33.000Z', statuses: [], registrar: null, error: 'Registry rate limit; retry scheduled' } }),
  });
  await recon.probeCandidate(db, row, { inspect: failing, now: new Date('2026-12-02T09:25:40Z') });
  const after = JSON.parse(db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?').get('kept.com').evidence_json);
  assert.equal(after.discovery.rdap.registrar, GD, 'the record on file stays');
  assert.equal(after.discovery.rdap.error, undefined);
  assert.equal(after.discovery.rdap.lastAttemptError, 'Registry rate limit; retry scheduled');
  assert.equal(ev.ledgerVerdict(assess(after)), 'sold', 'and the name keeps its verdict');
  // A 404 is the registry's answer (not registered): it is stored.
  const gone = async candidate => ({ ...entry(candidate.domain, AFTERNIC, CLOUDFLARE, { homepage: NO_SITE, rdap: { checkedAt: '2026-12-02T10:00:00.000Z', statuses: [], registrar: null, error: '404 Not Found' } }) });
  await recon.probeCandidate(db, db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get('kept.com'), { inspect: gone, now: new Date('2026-12-02T10:00:05Z') });
  const last = JSON.parse(db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?').get('kept.com').evidence_json);
  assert.equal(last.discovery.rdap.error, '404 Not Found');
  // A record read before the name left says nothing about the departure: it is not kept.
  insert(db, 'stale.com', DAY, AFTERNIC, CLOUDFLARE, { rdap: rdap(GD, { checkedAt: '2026-11-20T15:00:00Z' }), homepage: NO_SITE });
  await recon.probeCandidate(db, db.prepare('SELECT * FROM sale_watch_candidates WHERE domain = ?').get('stale.com'), { inspect: failing, now: new Date('2026-12-02T09:25:40Z') });
  const stale = JSON.parse(db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?').get('stale.com').evidence_json);
  assert.equal(stale.discovery.rdap.error, 'Registry rate limit; retry scheduled');
  assert.notEqual(ev.ledgerVerdict(assess(stale)), 'sold');
  db.close();
});

test('a probe refused (403) by a marketplace lander the name redirects to reads as still for sale', async () => {
  const { inspectHomepage } = require('../server/sale-watch-discovery');
  const refused = url => Object.defineProperty(new Response('denied', { status: 403, statusText: 'Forbidden' }), 'url', { value: url });
  const lander = async () => refused('https://www.buydomains.com/lander/asterra.org?domain=asterra.org');
  const hp = await inspectHomepage('asterra.org', lander, { timeoutMs: 2000 });
  assert.equal(hp.error, '403 Forbidden');
  assert.equal(hp.finalHost, 'buydomains.com');
  assert.equal(hp.parked, true);
  const e = entry('asterra.org', ['ns.buydomains.com', 'this-domain-for-sale.com'], CLOUDFLARE, { rdap: rdap('NameCheap, Inc.'), homepage: hp });
  assertNotSold(e, {}, 'lander-migration');
  // A refusal on the name's own host says nothing: the departure is still judged on its nameservers.
  const own = await inspectHomepage('mymcp.com', async url => refused(String(url)), { timeoutMs: 2000 });
  assert.equal(own.finalUrl, null);
  assert.equal(own.parked, false);
  assertSold(entry('mymcp.com', AFTERNIC, CLOUDFLARE, { rdap: rdap(GD), homepage: own }));
});
