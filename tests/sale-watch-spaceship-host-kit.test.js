'use strict';

// Sale rule 3 (2026-12-02). Three defects, each with the production name that
// showed it, then the cases that must not move:
//   certanotrading.com  left Spaceship's for-sale nameservers for Route 53 with
//                       its registry record at another registrar: sold;
//   asorp.com           Sedo to one.com, whose stock page is titled "Parked":
//                       five unrelated names with that title formed a kit;
//   casinoactu.com      NameBright to TransIP nameservers; three names with
//                       TransIP's own "Reserved domain" page formed a kit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ev = require('../server/sale-watch-evidence');
const classes = require('../server/nameserver-classes');
const recon = require('../server/sale-watch-reconstruction');
const search = require('../server/sale-watch-search');
const store = require('../server/sale-watch-assessments');
const quality = require('../server/website-content-quality');

const NOW = new Date('2026-12-02T18:00:00Z');
const DAY = '2026-12-01';
const SPACESHIP = ['launch1.spaceship.net', 'launch2.spaceship.net'];
const AFTERNIC = ['ns1.afternic.com', 'ns2.afternic.com'];
const SEDO = ['ns1.sedoparking.com', 'ns2.sedoparking.com'];
const NAMEBRIGHT_ACCOUNT = ['ns1.namebrightdns.com', 'ns2.namebrightdns.com'];
const ROUTE53 = ['ns-1421.awsdns-49.org', 'ns-1949.awsdns-51.co.uk', 'ns-21.awsdns-02.com', 'ns-552.awsdns-05.net'];
const CLOUDFLARE = ['norm.ns.cloudflare.com', 'sharon.ns.cloudflare.com'];
const ONE_COM = ['ns01.no.brand.one.com', 'ns02.no.brand.one.com'];
const TRANSIP = ['ns0.transip.net', 'ns1.transip.nl', 'ns2.transip.eu'];
const HOSTINGER = ['byte.dns-parking.com', 'pixel.dns-parking.com'];
const NAMECHEAP = ['dns1.registrar-servers.com', 'dns2.registrar-servers.com'];

const site = (domain, title, o = {}) => ({ active: true, parked: false, placeholder: false, status: 200, title, finalUrl: `https://${domain}/`, ...o });
const NO_SITE = { active: false, status: null, error: 'ECONNREFUSED' };
const events = (registered, expires) => [{ action: 'registration', date: `${registered}T00:00:00Z` }, { action: 'expiration', date: `${expires}T00:00:00Z` }];
const rdap = (registrar, registered = '2019-05-10', expires = '2029-05-10', o = {}) => ({ registrar, statuses: ['active'], events: events(registered, expires), checkedAt: `${DAY}T15:00:00Z`, ...o });

function entry(domain, from, to, discovery = {}, { previousClass = 'seller', day = DAY } = {}) {
  return {
    domain, tier: 'suspected', reportDate: day, sellerNameservers: from, buyerNameservers: to,
    discovery: { movement: { day, prevDay: day, previousNameservers: from, currentNameservers: to, previousClass, source: 'daily-zone-delegation-diff' }, structurallyMoved: true, departureDate: day, ...discovery },
  };
}
const assess = (e, opts = {}) => ev.assessSaleEntry(e, { now: NOW, ...opts });
function assertSold(e, opts) {
  const r = assess(e, opts);
  assert.equal(ev.ledgerVerdict(r), 'sold', `${e.domain}: ${r.classification} (${r.rationale})`);
  assert.equal(r.classification, 'likely-sale', e.domain);
  return r;
}
function assertNotSold(e, opts) {
  const r = assess(e, opts);
  assert.notEqual(ev.ledgerVerdict(r), 'sold', `${e.domain}: ${r.classification} must not be sold (${r.rationale})`);
  return r;
}

// ── Spaceship ────────────────────────────────────────────────────────────

test('certanotrading.com: left Spaceship for Route 53, registry record at Amazon Registrar: sold', () => {
  const e = entry('certanotrading.com', SPACESHIP, ROUTE53, { rdap: rdap('Amazon Registrar, Inc.', '2025-12-05', '2027-12-05'), homepage: site('certanotrading.com', 'Certano Trading') }, { previousClass: 'parking', day: '2026-11-25' });
  const r = assertSold(e);
  assert.equal(r.assessment.basis, 'left-marketplace');
  assert.match(r.rationale, /Listed for sale at Spaceship /);
});

test('the same departure with no site at all is still sold; with the registry record unread it waits', () => {
  assertSold(entry('writeagents.com', SPACESHIP, CLOUDFLARE, { rdap: rdap('Alibaba Cloud Computing Ltd.', '2023-12-04', '2026-12-04'), homepage: NO_SITE }, { previousClass: 'parking' }));
  const unread = assertNotSold(entry('certanotrading.com', SPACESHIP, ROUTE53, { rdap: { error: 'Registry rate limit; retry scheduled', checkedAt: `${DAY}T09:00:00Z`, statuses: [], events: [] }, homepage: site('certanotrading.com', 'Certano Trading') }, { previousClass: 'parking' }));
  assert.notEqual(unread.assessment.leftMarketplace, true);
});

test('a name still held at Spaceship that leaves the pair is its registrant setting it up, whatever its age: not sold', () => {
  for (const registered of ['2026-10-20', '2025-04-02', '2019-01-01']) {
    const r = assertNotSold(entry('lmwebui.com', SPACESHIP, CLOUDFLARE, { rdap: rdap('Spaceship, Inc.', registered, '2027-04-02'), homepage: NO_SITE }, { previousClass: 'parking' }));
    assert.notEqual(r.assessment.leftMarketplace, true);
    assert.ok(r.assessment.counterEvidence.some(x => /registry record still at Spaceship/.test(x)), registered);
  }
});

test('positiveconflict.net: Spaceship to Hostinger default nameservers with a transfer pending: a lead, not sold', () => {
  const r = assertNotSold(entry('positiveconflict.net', SPACESHIP, HOSTINGER, { rdap: rdap('Spaceship, Inc.', '2026-03-11', '2027-03-11', { statuses: ['pending transfer'], checkedAt: `${DAY}T15:00:00Z` }), homepage: NO_SITE }, { previousClass: 'parking', day: DAY }));
  assert.equal(r.classification, 'transfer-in-progress');
  // Once it lands at Hostinger, on Hostinger's own nameservers: the new registrar runs them.
  assertNotSold(entry('positiveconflict.net', SPACESHIP, HOSTINGER, { rdap: rdap('HOSTINGER operations, UAB', '2026-03-11', '2028-03-11'), homepage: NO_SITE }, { previousClass: 'parking' }));
});

test('tl333999.com: Spaceship pair to Namecheap default nameservers, held at Dynadot: a registrar default set is never a sale by itself', () => {
  const r = assertNotSold(entry('tl333999.com', SPACESHIP, NAMECHEAP, { rdap: rdap('Dynadot Inc', '2025-10-15', '2028-10-15'), homepage: NO_SITE }, { previousClass: 'parking', day: '2026-11-23' }));
  assert.notEqual(r.assessment.leftMarketplace, true);
});

test('Spaceship exclusions that hold for every marketplace still hold: a batch on one Cloudflare pair, a for-sale page, a registration under 30 days old', () => {
  const held = { rdap: rdap('Key-Systems GmbH', '2024-05-01', '2027-05-01'), homepage: NO_SITE };
  assertNotSold(entry('batchone.com', SPACESHIP, CLOUDFLARE, held, { previousClass: 'parking' }), { departureCohortLookup: () => ({ dailyCount: 17, weekCount: 17 }) });
  assertNotSold(entry('1fnd.com', SPACESHIP, ['dns1.itnuthosting.com', 'dns2.itnuthosting.com'], { rdap: held.rdap, homepage: site('1fnd.com', '1fnd.com for sale | Spaceship.com') }, { previousClass: 'parking' }));
  assertNotSold(entry('fresh.com', SPACESHIP, CLOUDFLARE, { rdap: rdap('NameCheap, Inc.', '2026-11-15', '2027-11-15'), homepage: NO_SITE }, { previousClass: 'parking' }));
});

test('Spaceship nameservers in the catalog: the for-sale pairs under both suffixes, apart from the registrar default set', () => {
  const classify = classes.buildClassifier();
  for (const host of ['launch1.spaceship.net', 'launch2.spaceship.net', 'launch1.spaceship.com', 'launch2.spaceship.com']) {
    assert.equal(classify(host).provider, 'Spaceship Parking', host);
    assert.equal(classes.buildPlatformMatcher()([host]).isPlatform, true, `${host} as a destination is still a listing, not a buyer`);
  }
  assert.equal(classify('ns1.spaceship.net').klass, classes.CLASS_REGISTRAR);
});

// ── hosting catalog ──────────────────────────────────────────────────────

test('asorp.com: Sedo to one.com with one.com\'s "Parked" page, five names sharing that title: no longer a batch', () => {
  const kit = { basis: 'title', key: 'parked', size: 5, markedAt: '2026-12-02T13:41:00.223Z' };
  const shape = (registered, expires, day) => {
    const e = entry('asorp.com', SEDO, ONE_COM, { rdap: rdap('Key-Systems GmbH', registered, expires), homepage: site('asorp.com', 'Parked', { finalUrl: 'http://asorp.com/' }), kit, buyerUse: true }, { day });
    e.discovery.movement.cohortSize = 11; e.discovery.movement.currentClass = 'hosting';
    return e;
  };
  const cohort = { departureCohortLookup: () => ({ dailyCount: 2, weekCount: 9 }) };
  // The shape itself (a Sedo listing that left for one.com mid-term) is a sale.
  const r = assertSold(shape('2023-06-02', '2027-06-02', '2026-11-24'), cohort);
  assert.equal(r.assessment.basis, 'left-marketplace');
  assert.equal(r.assessment.buyerUse, false, 'the host\'s page is not a site');
  assert.equal(classes.sharedDnsClass(ONE_COM), classes.CLASS_HOSTING);
  // asorp.com's own registry record: registered 2023-11-23, left Sedo on 2026-11-24,
  // one day after its anniversary. Not a batch any more; the anniversary rule reads it as a lapse.
  const real = assess(shape('2023-11-23', '2027-11-23', '2026-11-24'), cohort);
  assert.notEqual(real.classification, 'portfolio-kit');
  assert.equal(real.classification, 'expiration');
  assert.equal(real.assessment.basis, 'anniversary');
});

test('web hosts added from the 14-day destination audit are shared hosting DNS; parking and bulk platforms are not', () => {
  const hosts = ['ns5.kasserver.com', 'ns9.hawkhost.com', 'dns1.cscdns.net', 'ns1.markmonitor.com', 'ns97.piensasolutions.com', 'ns1.cdmon.net', 'ns1.seohost.pl',
    'ns1.bh-71.webhostbox.net', 'ns1.stackdns.com', 'ns1.natrohost.com', 'ns1.beethoven.metanet.ch', 'ns1.sinult3.hostarmada.net', 'ns.phx3.nearlyfreespeech.net',
    'ns3.hivelocity.net', 'dns1.hostiq.ua', 'ns1.livedns.co.uk', '01.dnsv.jp', 'cns1.cloudpit.de', 'ns1.loopia.se', 'ns01.no.brand.one.com'];
  for (const host of hosts) assert.equal(classes.sharedDnsClass([host]), classes.CLASS_HOSTING, host);
  for (const host of ['ns1.atomregistrar.com', 'ns1.eurodns.com', 'ns1.openprovider.nl', 'ns.udag.de', 'ns1.register.it', 'ns1.rrpproxy.net', 'ns100.webnic.cc', 'nsn1.mijndomein.nl', 'cns3999.bigrock.com']) {
    assert.equal(classes.sharedDnsClass([host]), classes.CLASS_REGISTRAR, host);
  }
  for (const host of ['ns1.julydns.com', 'a1.share-dns.com', 'b1.share-dns.net', 'ns1.4.cn', 'deer.ns.deqo.net', 'ns1.onclouddns.com', 'ns1.redmonddc.com', 'ns1.363.hk', 'ns1.sudos.co']) {
    assert.equal(classes.sharedDnsClass([host]), null, `${host} must stay out of the hosting catalog`);
  }
});

test('ykpic.com / 976699.com: 600 names onto share-dns.com or julydns.com in a day stay off the list', () => {
  const held = { rdap: rdap('Gname.com Pte. Ltd.', '2020-01-01', '2027-01-01'), homepage: NO_SITE };
  for (const [domain, ns] of [['ykpic.com', ['a1.share-dns.com', 'b1.share-dns.net']], ['976699.com', ['ns1.julydns.com', 'ns2.julydns.com']]]) {
    const r = assertNotSold(entry(domain, AFTERNIC, ns, held), { departureCohortLookup: () => ({ dailyCount: 633, weekCount: 2100 }) });
    assert.notEqual(r.assessment.leftMarketplace, true, domain);
  }
});

test('three unrelated buyers on a cataloged web host in one week are three sales; on an uncataloged private pair they are one owner', () => {
  const held = { rdap: rdap('GoDaddy.com, LLC'), homepage: NO_SITE };
  const week = { departureCohortLookup: () => ({ dailyCount: 2, weekCount: 4 }) };
  assertSold(entry('eunethta.net', AFTERNIC, ['ns5.kasserver.com', 'ns6.kasserver.com'], held), week);
  assertNotSold(entry('eunethta.net', AFTERNIC, ['ns1.someportfolio.net', 'ns2.someportfolio.net'], held), week);
});

test('a private nameserver named for an expiry or renewal page is not a buyer', () => {
  const held = { rdap: rdap('GoDaddy.com, LLC'), homepage: NO_SITE };
  for (const ns of [['exp1.judns.com', 'exp2.judns.com'], ['ns1.exp.4cun.com', 'ns2.exp.4cun.com'], ['please-renew-your-domain-in-www.22.cn'], ['ns1.domainreactivate.net', 'ns2.domainreactivate.net'], ['dns10.parkpage.foundationapi.com', 'dns9.parkpage.foundationapi.com']]) {
    assertNotSold(entry('lapsed.com', AFTERNIC, ns, held));
  }
  assertSold(entry('expo.com', AFTERNIC, ['ns1.expoevents.net', 'ns2.expoevents.net'], held), 'a name that merely contains "exp" is untouched');
  assertSold(entry('solar.com', AFTERNIC, ['ns1.renewableenergy.net', 'ns2.renewableenergy.net'], held), 'a name that merely contains "renew" is untouched');
});

// ── the kit rule ─────────────────────────────────────────────────────────

test('casinoactu.com: NameBright to TransIP nameservers, registry record at Register SPA, TransIP\'s own page, a stored "kit" of three: sold', () => {
  const kit = { basis: 'title', key: 'transip - reserved domain', size: 3, markedAt: '2026-12-02T13:41:00.223Z' };
  const e = entry('casinoactu.com', NAMEBRIGHT_ACCOUNT, TRANSIP, { rdap: rdap('Register SPA'), homepage: site('casinoactu.com', 'TransIP - Reserved domain', { finalUrl: 'http://casinoactu.com/' }), kit, buyerUse: true });
  e.discovery.movement.currentClass = 'registrar';
  const r = assertSold(e);
  assert.equal(r.assessment.basis, 'left-marketplace');
  assert.equal(r.assessment.buyerUse, false, 'TransIP\'s page is not a built site');
  assert.ok(r.assessment.counterEvidence.every(x => !/share this destination brand/.test(x)));
  // The same move with the registry record at TransIP itself is a delisting footprint.
  assertNotSold(entry('casinoactu.com', NAMEBRIGHT_ACCOUNT, TRANSIP, { rdap: rdap('TransIP B.V.'), homepage: site('casinoactu.com', 'TransIP - Reserved domain') }));
});

test('a web host\'s or registrar\'s own page title never forms a kit key', () => {
  const key = (domain, title, ns = [], registrar = '') => recon.deriveKitKey(domain, { buyerTitle: title, buyerNameservers: ns, discovery: { rdap: { registrar } } });
  assert.equal(key('casinoactu.com', 'TransIP - Reserved domain', TRANSIP, 'Register SPA'), null);
  assert.equal(key('asorp.com', 'Parked', ONE_COM), null);
  assert.equal(key('fietsenwinkel.com', 'Bezet!', TRANSIP), null);
  assert.equal(key('example.com', 'Hostinger Horizons', HOSTINGER, 'HOSTINGER operations, UAB'), null, 'names the company that runs the nameservers');
  assert.equal(key('example.com', 'Squarespace - Website Expired', ['ns1.squarespacedns.com'], ''), null);
  assert.equal(key('example.com', 'Domain registered at Combell', [], ''), null);
  assert.equal(key('example.com', 'This domain has been registered'), null);
});

test('a real kit still forms: one operator\'s storefront title across names, and a title that only mentions a company in passing', () => {
  assert.equal(recon.deriveKitKey('koreantalent.com', { buyerTitle: 'koreantalent.com - Sell Direct (UK)' }), 'sell direct (uk)');
  assert.equal(recon.deriveKitKey('faxly.com', { buyerTitle: 'Faxly &ndash; Send faxes' }), 'send faxes');
  assert.equal(recon.deriveKitKey('shop1.com', { buyerTitle: 'Lion Domain Outlet', buyerNameservers: CLOUDFLARE }), 'lion domain outlet');
  assert.equal(quality.isHostDefaultTitle('Parked cars of Ohio'), false);
  assert.equal(quality.isHostDefaultTitle('Certano Trading', { domain: 'certanotrading.com', nameservers: ROUTE53, registrar: 'Amazon Registrar, Inc.' }), false);
  assert.equal(quality.isHostDefaultTitle('Virtual Assistants & Remote Operations Support | Sage Stone', { domain: 'sagestoneinc.com', nameservers: CLOUDFLARE, registrar: 'HOSTINGER operations, UAB' }), false, 'an ordinary word of the registrar\'s legal name is not its brand');
  assert.equal(quality.isHostDefaultTitle('Parked at Loopia', { domain: 'spiritedcocktails.com', nameservers: ['ns1.loopia.se', 'ns2.loopia.se'] }), true);
  assert.equal(quality.isHostDefaultTitle('Domain registered at WHC.ca'), true);
  assert.equal(quality.isHostDefaultTitle('Cloudflare Tunnel docs', { domain: 'cloudflaretunnel.com', nameservers: CLOUDFLARE }), false, 'the name itself carries the word');
  assert.equal(quality.isHostDefaultTitle('How we moved nine thousand sites from Cloudflare to our own edge in a week', { domain: 'edgeops.com', nameservers: CLOUDFLARE }), false);
  // A stored kit of a real operator title is still a portfolio.
  const kit = { basis: 'title', key: 'lion domain outlet', size: 4 };
  const r = assess(entry('shop1.com', AFTERNIC, CLOUDFLARE, { rdap: rdap('GoDaddy.com, LLC'), homepage: site('shop1.com', 'Lion Domain Outlet'), kit }));
  assert.equal(r.classification, 'portfolio-kit');
  assert.equal(ev.ledgerVerdict(r), 'portfolio');
});

test('markAdoptionKits: three names on TransIP\'s page are not marked, three on one operator\'s title are; a stored host-page kit is cleared', () => {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  search.ensureSearchSchema(db);
  const put = (domain, to, title, extra = {}) => {
    const e = { ...entry(domain, AFTERNIC, to, { rdap: rdap('Register SPA'), homepage: site(domain, title), ...extra }), classification: 'acquisition-candidate', buyerTitle: title };
    db.prepare(`INSERT INTO sale_watch_candidates (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, evidence_json, updated_at)
      VALUES (?, ?, ?, 'zone-seller-departure', ?, 'probing', ?, 1, ?, ?)`).run(domain, DAY, DAY, DAY, DAY, JSON.stringify(e), `${DAY}T06:00:00Z`);
  };
  put('casinoactu.com', TRANSIP, 'TransIP - Reserved domain', { kit: { basis: 'title', key: 'transip - reserved domain', size: 3 } });
  put('fietsje.com', TRANSIP, 'TransIP - Reserved domain');
  put('kaaswinkel.com', TRANSIP, 'TransIP - Reserved domain');
  for (const d of ['outlet1.com', 'outlet2.com', 'outlet3.com']) put(d, CLOUDFLARE, 'Lion Domain Outlet');
  const result = recon.markAdoptionKits(db, { now: NOW });
  assert.equal(result.kits, 1);
  assert.equal(result.members, 3);
  assert.equal(result.cleared, 1, 'casinoactu.com\'s stored kit is removed');
  const kitOf = d => JSON.parse(db.prepare('SELECT evidence_json FROM sale_watch_candidates WHERE domain = ?').get(d).evidence_json).discovery.kit || null;
  assert.equal(kitOf('casinoactu.com'), null);
  assert.equal(kitOf('fietsje.com'), null);
  assert.equal(kitOf('outlet2.com').key, 'lion domain outlet');
  db.close();
});

// ── stored rows are re-judged without a VERSION bump ─────────────────────

function buildDb() {
  const db = new Database(':memory:');
  recon.ensureReconstructionSchema(db);
  search.ensureSearchSchema(db);
  return db;
}
function insert(db, domain, day, from, to, discovery = {}, opts = {}) {
  const e = entry(domain, from, to, discovery, { day, ...opts });
  db.prepare(`INSERT INTO sale_watch_candidates
    (domain, first_seen_day, last_seen_day, last_stream, exit_observed_day, state, next_probe_at, probe_count, evidence_json, updated_at)
    VALUES (?, ?, ?, 'zone-seller-departure', ?, 'exited', ?, 1, ?, ?)`).run(domain, day, day, day, day, JSON.stringify(e), `${day}T06:00:00Z`);
  search.writeSearchDocument(db, domain, JSON.stringify(e));
}

test('the rule number moved and VERSION did not; a stored portfolio-kit row is one the rule pass may change', () => {
  assert.equal(ev.SOLD_RULE, 5);
  assert.equal(ev.VERSION, 'sale-evidence-v22');
  assert.ok(store.CAN_CHANGE.includes('portfolio-kit'));
});

test('the rule pass re-judges a stored seller departure held as a host-page kit', async () => {
  const db = buildDb();
  insert(db, 'casinoactu.com', '2026-12-01', NAMEBRIGHT_ACCOUNT, TRANSIP, { rdap: rdap('Register SPA'), homepage: site('casinoactu.com', 'TransIP - Reserved domain'), kit: { basis: 'title', key: 'transip - reserved domain', size: 3 }, buyerUse: true });
  await store.ensureStoredAssessments(db, { now: NOW, log: null });
  db.prepare("UPDATE sale_watch_assessments SET tier = 'suspected', classification = 'portfolio-kit', assessment_json = ?, dirty = 0").run(JSON.stringify({ version: ev.VERSION }));
  db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(store.META_SOLD_RULE);
  const pass = await store.ensureStoredAssessments(db, { now: NOW, log: null });
  assert.ok(pass.phases.some(p => p.phase === 'assess-sold-rule' && p.examined === 1), JSON.stringify(pass.phases));
  assert.equal(db.prepare('SELECT classification FROM sale_watch_assessments WHERE domain = ?').get('casinoactu.com').classification, 'likely-sale');
  db.close();
});

test('the Spaceship pass reads the tapes once per rule and re-judges only departures whose registry record is at another registrar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-pass-'));
  const db = buildDb();
  try {
    const day = '2026-11-25';
    fs.mkdirSync(path.join(dir, day, 'ns'), { recursive: true });
    const line = (domain, prev, today, selection = 'departures') => JSON.stringify({ kind: 'changed', window_end: day, domain, prev_class: 'parking', today_class: 'hosting', prev_provider: 'Spaceship Parking', prev_ns: prev, today_ns: today, selection });
    fs.writeFileSync(path.join(dir, day, 'ns', 'movement.jsonl'), [
      line('certanotrading.com', SPACESHIP, ROUTE53),
      line('certanotrading.com', SPACESHIP, ROUTE53, 'went-live'),
      line('stillmine.com', SPACESHIP, CLOUDFLARE),
      line('unread.com', SPACESHIP, CLOUDFLARE),
      line('gone.com', SPACESHIP, []),
      line('mixed.com', [...SPACESHIP, 'ns1.afternic.com'], CLOUDFLARE),
      JSON.stringify({ kind: 'changed', domain: 'other.com', prev_class: 'seller', prev_ns: AFTERNIC, today_ns: CLOUDFLARE, selection: 'departures' }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, day, 'ns', 'summary.json'), '{}');
    assert.deepEqual(await store.spaceshipDepartures(dir, day), ['certanotrading.com', 'stillmine.com', 'unread.com']);

    const parking = { previousClass: 'parking' };
    insert(db, 'certanotrading.com', day, SPACESHIP, ROUTE53, { rdap: rdap('Amazon Registrar, Inc.', '2025-12-05', '2027-12-05'), homepage: site('certanotrading.com', 'Certano Trading') }, parking);
    insert(db, 'stillmine.com', day, SPACESHIP, CLOUDFLARE, { rdap: rdap('Spaceship, Inc.', '2025-04-02', '2027-04-02'), homepage: NO_SITE }, parking);
    insert(db, 'unread.com', day, SPACESHIP, CLOUDFLARE, { rdap: { error: 'Registry rate limit; retry scheduled', registrar: null, statuses: [], events: [] }, homepage: NO_SITE }, parking);
    await store.ensureStoredAssessments(db, { now: NOW, log: null });
    // As stored before the rule.
    db.prepare("UPDATE sale_watch_assessments SET tier = 'suspected', classification = 'unconfirmed-move', assessed_at = '2026-11-26T00:00:00.000Z', assessment_json = ?, dirty = 0").run(JSON.stringify({ version: ev.VERSION }));
    db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(store.META_SPACESHIP_RULE);
    const totals = { examined: 0, written: 0, failed: 0 };
    const first = await store.runSpaceshipPass(db, { now: NOW, totals, onBatch: null, log: null }, { directory: dir });
    assert.equal(first.done, true);
    assert.equal(first.written, 1);
    const row = d => db.prepare('SELECT classification, assessed_at FROM sale_watch_assessments WHERE domain = ?').get(d);
    assert.equal(row('certanotrading.com').classification, 'likely-sale');
    assert.equal(row('stillmine.com').assessed_at, '2026-11-26T00:00:00.000Z', 'not rewritten');
    assert.equal(row('unread.com').assessed_at, '2026-11-26T00:00:00.000Z', 'not rewritten');
    const state = store.spaceshipRuleState(db);
    assert.equal(state.rule, ev.SOLD_RULE);
    assert.equal(state.done, true);
    assert.equal(state.examined, 3);
    const again = await store.runSpaceshipPass(db, { now: NOW, totals, onBatch: null, log: null }, { directory: dir });
    assert.equal(again.ran, false, 'once per rule');
    // A round that runs out of time resumes where it stopped.
    db.prepare('DELETE FROM sale_watch_meta WHERE key = ?').run(store.META_SPACESHIP_RULE);
    const cut = await store.runSpaceshipPass(db, { now: NOW, totals, onBatch: null, log: null }, { directory: dir, runMs: -1 });
    assert.equal(cut.done, false);
    const resumed = await store.runSpaceshipPass(db, { now: NOW, totals, onBatch: null, log: null }, { directory: dir });
    assert.equal(resumed.done, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── a seller that owns its stock (maya.one recall, 2026-11-29..12-01) ─────

const HUGEDOMAINS = ['nsg1.namebrightdns.com', 'nsg2.namebrightdns.com'];
const HUGEDOMAINS_FORSALE = ['domain-for-sale.hugedomainsdns.com', 'forsale.hugedomainsdns.com'];
const BUYDOMAINS = ['ns.buydomains.com', 'listing.this-domain-for-sale.com'];
const DOMAINMARKET = ['ns1.domain-is-4-sale-at-domainmarket.com', 'ns2.domain-is-4-sale-at-domainmarket.com'];
const NAMEFIND = ['ns1.namefind.com', 'ns2.namefind.com'];
const GODADDY = ['ns75.domaincontrol.com', 'ns76.domaincontrol.com'];
const PORKBUN = ['curitiba.ns.porkbun.com', 'fortaleza.ns.porkbun.com'];
const after = (registrar, registered = '2015-06-01', expires = '2027-06-01', o = {}) => rdap(registrar, registered, expires, { checkedAt: '2026-12-02T14:13:00Z', statuses: ['client transfer prohibited', 'client renew prohibited'], ...o });

test('methodmad.com / arrhomes.com: a HugeDomains name on a registrar\'s default nameservers with the registry record outside HugeDomains\' registrars: sold, no site needed', () => {
  for (const [domain, ns, registrar] of [['methodmad.com', GODADDY, 'GoDaddy.com, LLC'], ['arrhomes.com', PORKBUN, 'Porkbun LLC'], ['livelysports.com', NAMECHEAP, 'NameCheap, Inc.'], ['anyoung.com', GODADDY, 'GoDaddy.com, LLC']]) {
    const from = domain === 'anyoung.com' ? HUGEDOMAINS_FORSALE : HUGEDOMAINS;
    const e = entry(domain, from, ns, { rdap: after(registrar), homepage: { active: false, status: 403, error: '403 Forbidden' } });
    e.discovery.movement.currentClass = 'registrar';
    const r = assertSold(e);
    assert.equal(r.assessment.basis, 'left-marketplace', domain);
    assert.match(r.rationale, /outside HugeDomains's own registrars/, domain);
  }
});

test('mrdarcy.com: a busy day on the registrar pair (161 departures against none the week before) does not hold a HugeDomains sale back; an Afternic name on the same spike stays held', () => {
  const spike = { departureCohortLookup: () => ({ dailyCount: 161, weekCount: 161 }) };
  const sold = entry('mrdarcy.com', HUGEDOMAINS, ['ns51.domaincontrol.com', 'ns52.domaincontrol.com'], { rdap: after('GoDaddy.com, LLC'), homepage: site('mrdarcy.com', 'mrdarcy.com global coffee') });
  sold.discovery.movement.currentClass = 'registrar';
  assertSold(sold, spike);
  // The record still inside HugeDomains' own registrars: the spike guard applies as before.
  const stock = entry('stockspike.com', HUGEDOMAINS, ['ns51.domaincontrol.com', 'ns52.domaincontrol.com'], { rdap: after('TurnCommerce, Inc. DBA NameBright.com'), homepage: NO_SITE });
  stock.discovery.movement.currentClass = 'registrar';
  assertNotSold(stock, spike);
  // The seller's stock on a web host's shared pair, record still at the seller's registrar: sold, spike or not.
  const hosted = entry('breakcart.com', HUGEDOMAINS, ['dns1.namecheaphosting.com', 'dns2.namecheaphosting.com'], { rdap: after('TurnCommerce, Inc. DBA NameBright.com'), homepage: NO_SITE });
  hosted.discovery.movement.currentClass = 'registrar'; // cataloged under Namecheap, a web host's own pair
  assertSold(hosted, { departureCohortLookup: () => ({ dailyCount: 42, weekCount: 42 }) });
  // A third-party listing (not the seller's own stock) landing on the spike is still read as one owner's batch.
  const batch = entry('batchspike.com', AFTERNIC, CLOUDFLARE, { rdap: after('GoDaddy.com, LLC'), homepage: NO_SITE });
  assertSold(batch);
  assertNotSold(batch, { departureCohortLookup: () => ({ dailyCount: 161, weekCount: 161 }) });
});

test('the same move with the record still at NameBright, TurnCommerce or a DropCatch registrar is not a sale; nor is a record read before the name left', () => {
  for (const registrar of ['TurnCommerce, Inc. DBA NameBright.com', 'DropCatch.com 448 LLC', 'NameBright.com']) {
    assertNotSold(entry('stock.com', HUGEDOMAINS, GODADDY, { rdap: after(registrar), homepage: NO_SITE }));
  }
  assertNotSold(entry('early.com', HUGEDOMAINS, GODADDY, { rdap: after('GoDaddy.com, LLC', '2015-06-01', '2027-06-01', { checkedAt: '2026-11-20T00:00:00Z' }), homepage: NO_SITE }));
  assertNotSold(entry('unread.com', HUGEDOMAINS, GODADDY, { rdap: { error: 'Registry rate limit; retry scheduled', checkedAt: '2026-12-02T09:00:00Z', statuses: [], events: [] }, homepage: NO_SITE }));
});

test('BuyDomains, DomainMarket, and NameFind stock requires a transfer outside each seller house registrar family', () => {
  const cases = [
    [BUYDOMAINS, 'Network Solutions, LLC', 'Porkbun LLC', 'BuyDomains'],
    [DOMAINMARKET, 'GoDaddy.com, LLC', 'NameCheap, Inc.', 'DomainMarket'],
    [NAMEFIND, 'Wild West Domains, LLC', 'Tucows Domains Inc.', 'GoDaddy NameFind'],
  ];
  for (const [origin, house, external, provider] of cases) {
    const held = assertNotSold(entry('orchardhouse.com', origin, GODADDY, { rdap: after(house), homepage: NO_SITE }));
    assert.notEqual(held.assessment.leftSellerAccount, true, provider);
    const sold = assertSold(entry('lanternworks.com', origin, PORKBUN, { rdap: after(external), homepage: NO_SITE }));
    assert.match(sold.rationale, new RegExp(`outside ${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
});

test('ctkcc.com: HugeDomains to GoDaddy on its expiry anniversary, record now at GoDaddy: a sale, not a lapse; a redemption status still wins', () => {
  const shape = (o = {}) => entry('ctkcc.com', HUGEDOMAINS, GODADDY, { rdap: after('GoDaddy.com, LLC', '2013-11-29', '2027-11-29', { checkedAt: '2026-12-01T08:00:20Z', ...o }), homepage: { active: false, status: 403, error: '403 Forbidden' } }, { day: '2026-11-29' });
  assertSold(shape());
  const held = assess(shape({ statuses: ['redemption period'] }));
  assert.equal(held.classification, 'expiration');
  // A third party's Afternic listing on the same anniversary stays an expiry (87884.com).
  const afternic = assess(entry('87884.com', AFTERNIC, GODADDY, { rdap: after('GoDaddy.com, LLC', '2004-11-09', '2027-11-09'), homepage: NO_SITE }, { day: '2026-11-30' }));
  assert.equal(afternic.classification, 'expiration');
});

test('account nameservers (ns1/ns2.namebrightdns.com) are not HugeDomains stock: a customer moving registrar is not sold by this rule', () => {
  const r = assertNotSold(entry('customer.com', NAMEBRIGHT_ACCOUNT, GODADDY, { rdap: after('GoDaddy.com, LLC'), homepage: NO_SITE }));
  assert.notEqual(r.assessment.leftMarketplace, true);
});

test('third-party listings to a registrar\'s default nameservers stay off the list: uncensoredsi.com, cedar-group.com, corevisionai.com', () => {
  assertNotSold(entry('uncensoredsi.com', AFTERNIC, GODADDY, { rdap: after('GoDaddy.com, LLC', '2026-09-26', '2028-09-26'), homepage: site('uncensoredsi.com', 'Uncensored AI | Unfiltered Chat & Voice Assistant', { finalUrl: 'https://uncensored.ai/' }) }, { day: '2026-11-30' }));
  assertNotSold(entry('cedar-group.com', AFTERNIC, GODADDY, { rdap: after('Gandi SAS'), homepage: NO_SITE }));
  assertNotSold(entry('corevisionai.com', SEDO, ['ns1.hover.com', 'ns2.hover.com'], { rdap: after('Tucows Domains Inc.', '2026-02-07', '2036-02-07'), homepage: NO_SITE }));
});

test('saysummit.com: back on HugeDomains\' own nameservers after three days: not sold', () => {
  const e = entry('saysummit.com', HUGEDOMAINS, HUGEDOMAINS, { rdap: after('TurnCommerce, Inc. DBA NameBright.com', '2023-04-02', '2027-04-02') }, { day: '2026-11-29' });
  e.discovery.structurallyMoved = false;
  e.discovery.movement = { ...e.discovery.movement, day: '2026-12-02', prevDay: '2026-12-01', previousNameservers: NAMECHEAP, currentNameservers: HUGEDOMAINS, previousClass: 'registrar', currentClass: 'seller', cohortSize: 214 };
  assertNotSold(e);
});

test('newly cataloged seller nameservers: HugeDomains\' second pair, Sedo\'s sedopark.net, 4.cn, Daaz, AfterMarket.pl; as a destination each is another seller', () => {
  const classify = classes.buildClassifier();
  for (const [host, provider] of [['forsale.hugedomainsdns.com', 'HugeDomains'], ['domain-for-sale.hugedomainsdns.com', 'HugeDomains'], ['ns1.sedopark.net', 'Sedo'], ['ns1.4.cn', '4.cn'], ['ns1.daaz.org', 'Daaz'], ['ns1.aftermarket.pl', 'AfterMarket.pl']]) {
    assert.equal(classify(host).klass, classes.CLASS_SELLER, host);
    assert.equal(classify(host).provider, provider, host);
    assert.ok(classes.NEW_SELLER_ORIGINS.hosts.some(o => host.endsWith(o.suffix)), `${host} is re-read from the stored tapes`);
  }
  // ne7.com: Sedo to 4.cn is seller to seller.
  const r = assertNotSold(entry('ne7.com', SEDO, ['ns1.4.cn', 'ns2.4.cn'], { rdap: after('GoDaddy.com, LLC'), homepage: NO_SITE }));
  assert.equal(r.classification, 'platform-destination');
  assertSold(entry('factota.com', HUGEDOMAINS_FORSALE, CLOUDFLARE, { rdap: after('TurnCommerce, Inc. DBA NameBright.com'), homepage: NO_SITE }));
});

test('retail seller catalog includes brandable, broker, legacy-market, and exact Sav marketplace nameservers', () => {
  const classify = classes.buildClassifier();
  for (const [host, provider] of [
    ['ns1.brandpa.com', 'BrandPa'], ['ns2.namerific.com', 'Namerific'],
    ['ns1.uniregistrymarket.link', 'Uniregistry Market'], ['ns2.verify-domain.com', 'GoDaddy / Afternic'],
    ['ns1.domainagents.com', 'DomainAgents'], ['ns1.alter.com', 'Alter.com'],
    ['ns1.sav.com', 'Sav.com'], ['ns2.sav.com', 'Sav.com'],
  ]) {
    assert.equal(classify(host).klass, classes.CLASS_SELLER, host);
    assert.equal(classify(host).provider, provider, host);
  }
  assert.equal(classify('customer.sav.com').klass, classes.CLASS_REGISTRAR, 'Sav registrar-default DNS is not broadened to seller');
});

test('admitNewSellerOrigins: departures a stored tape classed "other" become candidates once, platform destinations and unrelated rows are left out', async () => {
  const ledger = require('../server/sale-watch-ledger');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'new-origins-'));
  const db = buildDb();
  try {
    const day = '2026-12-01';
    fs.mkdirSync(path.join(dir, day, 'ns'), { recursive: true });
    const line = (domain, prev, today, selection = 'changed', o = {}) => JSON.stringify({ kind: 'changed', window_start: '2026-11-30', window_end: day, domain, prev_class: 'other', today_class: 'registrar', prev_provider: null, today_provider: 'GoDaddy default', prev_ns: prev, today_ns: today, selection, ...o });
    fs.writeFileSync(path.join(dir, day, 'ns', 'movement.jsonl'), [
      line('anyoung.com', HUGEDOMAINS_FORSALE, GODADDY),
      line('anyoung.com', HUGEDOMAINS_FORSALE, GODADDY, 'went-live'),
      line('factota.com', HUGEDOMAINS_FORSALE, CLOUDFLARE, 'went-live', { today_class: 'hosting', today_provider: 'Cloudflare' }),
      line('tosedo.com', HUGEDOMAINS_FORSALE, SEDO, 'changed', { today_class: 'seller' }),
      line('toaccount.com', HUGEDOMAINS_FORSALE, NAMEBRIGHT_ACCOUNT, 'listed', { today_class: 'seller' }),
      line('gone.com', HUGEDOMAINS_FORSALE, []),
      line('unrelated.com', ['ns1.example-host.net', 'ns2.example-host.net'], GODADDY),
      line('arriving.com', GODADDY, HUGEDOMAINS_FORSALE),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, day, 'ns', 'summary.json'), JSON.stringify({ prevDay: '2026-11-30' }));
    db.prepare('INSERT INTO sale_watch_movement_imports(day, source_signature, imported_at, departures, queued, summary_json) VALUES (?, ?, ?, 0, 0, ?)').run(day, 'sig', `${day}T12:00:00Z`, '{}');
    ledger.ensureLedgerSchema(db);
    const first = await ledger.admitNewSellerOrigins(db, { directory: dir, now: NOW, log: null });
    assert.equal(first.days, 1);
    assert.equal(first.examined, 4, 'anyoung, factota, tosedo, toaccount (once each)');
    assert.equal(first.admitted, 2);
    const cand = d => db.prepare('SELECT exit_observed_day, last_stream, evidence_json FROM sale_watch_candidates WHERE domain = ?').get(d);
    for (const d of ['anyoung.com', 'factota.com']) {
      const row = cand(d);
      assert.ok(row, d);
      assert.equal(row.exit_observed_day, day);
      const e = JSON.parse(row.evidence_json);
      assert.equal(e.discovery.movement.previousClass, 'seller');
      assert.equal(e.venue, 'HugeDomains');
      assert.deepEqual(e.sellerNameservers, HUGEDOMAINS_FORSALE);
    }
    for (const d of ['tosedo.com', 'toaccount.com', 'gone.com', 'unrelated.com', 'arriving.com']) assert.equal(cand(d), undefined, d);
    const again = await ledger.admitNewSellerOrigins(db, { directory: dir, now: NOW, log: null });
    assert.equal(again.days, 0, 'a day is read once per catalog rule');
    assert.equal(again.admitted, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── false sales found in the spot check ──────────────────────────────────

test('hblimo.com: one of 50 Afternic names on one Cloudflare pair that day, each with a site: one operator\'s batch, not sold; two or three with sites still are', () => {
  const limo = entry('hblimo.com', ['ns3.afternic.com', 'ns4.afternic.com'], ['bjorn.ns.cloudflare.com', 'melody.ns.cloudflare.com'], { rdap: after('GoDaddy.com, LLC'), homepage: site('hblimo.com', 'Huntington Beach Limo Service: Airport, Tours and Events | HB Limo'), buyerUse: true }, { day: '2026-11-30' });
  const batch = assertNotSold(limo, { departureCohortLookup: () => ({ dailyCount: 50, weekCount: 50 }) });
  assert.equal(batch.assessment.buyerUse, false);
  assert.ok(batch.assessment.counterEvidence.some(x => /50 marketplace departures landed on this exact nameserver set that day/.test(x)));
  const small = assess(limo, { departureCohortLookup: () => ({ dailyCount: 3, weekCount: 3 }) });
  assert.equal(ev.ledgerVerdict(small), 'sold', 'three names with built sites are still sales');
  assert.equal(small.assessment.buyerUse, true);
  assertSold(limo, { departureCohortLookup: () => ({ dailyCount: 1, weekCount: 1 }) });
});

test('manishadhalani.com: back from Network Solutions\' expired-name nameservers to register.com with its owner\'s site: a renewal, not a sale', () => {
  const e = entry('manishadhalani.com', ['sk.s5.ans1.ns148.ztomy.com', 'sk.s5.ans2.ns148.ztomy.com'], ['dns1.register.com', 'dns2.register.com'],
    { rdap: after('Register.com - Network Solutions, LLC', '2016-11-20', '2027-11-20'), homepage: site('manishadhalani.com', 'Manisha Dhalani | Content Writer'), buyerUse: true }, { previousClass: 'parking' });
  const r = assertNotSold(e);
  assert.equal(r.classification, 'expiration');
  assert.equal(classes.isExpiryDestination(['sk.s5.ans1.ns148.ztomy.com']).isExpiry, true);
});

test('biopetrolco.com: a site copied back with a mirroring tool is not buyer use', () => {
  const title = 'HTTrack is an easy-to-use website mirror utility. It allows you to download a World Wide website from the Internet to a local directory';
  const e = entry('biopetrolco.com', ['ns1.ns306.parklogic.com', 'ns2.ns306.parklogic.com'], ['ns10.netlightsystems.com', 'ns9.netlightsystems.com'], { rdap: after('NameSilo, LLC'), homepage: site('biopetrolco.com', title), buyerUse: true, weakBuyerUse: true }, { previousClass: 'parking', day: '2026-11-30' });
  const r = assertNotSold(e);
  assert.equal(r.assessment.buyerUse, false);
  assert.equal(ev.websitePurpose({ title, finalUrl: 'https://biopetrolco.com/' }).kind, 'placeholder');
  assert.equal(ev.websitePurpose({ title: 'Mirror Lake Lodge | Cabins and Canoes', finalUrl: 'https://mirrorlakelodge.com/' }).kind, 'operating');
});
