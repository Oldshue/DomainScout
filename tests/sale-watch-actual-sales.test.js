'use strict';

// Sale Watch lists actual sales, no more and no less (owner rule, 2026-11-30).
// A sale is a name that left a seller or parking nameserver and now runs a
// built site, or a reported sale. These cases are the names that were wrong on
// 2026-11-30: businesses running on bought names that were not counted, and
// names an owner had only delisted that were.

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessSaleEntry, destinationIdentity, websitePurpose, ledgerVerdict } = require('../server/sale-watch-evidence');

const now = new Date('2026-11-30T16:00:00Z');
const day = n => new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);
function departure(domain, { daysAgo = 3, seller = ['ns1.afternic.com', 'ns2.afternic.com'], after = ['bailey.ns.cloudflare.com', 'cody.ns.cloudflare.com'], currentClass = 'hosting', title = null, finalUrl = null, probe = {}, observedDaysAgo = 0 } = {}) {
  const d = day(daysAgo);
  return {
    domain, tier: 'suspected', sellerNameservers: seller, buyerNameservers: after, reportDate: d, venue: 'Afternic',
    lastObservedAt: new Date(now.getTime() - observedDaysAgo * 86400000).toISOString(),
    buyerTitle: title, buyerUrl: finalUrl || `https://${domain}/`,
    discovery: {
      structurallyMoved: true, departureDate: d,
      movement: { day: d, prevDay: day(daysAgo + 1), currentClass, currentNameservers: after, cohortSize: 1 },
      ...(title ? { homepage: { active: true, status: 200, title, finalUrl: finalUrl || `https://${domain}/` } } : {}),
      ...probe,
    },
  };
}
const verdict = entry => { const a = assessSaleEntry(entry, { now }); return { verdict: ledgerVerdict(a), classification: a.classification, built: a.assessment.buyerUse }; };

test('a business running on the name is a sale, whatever it calls itself', () => {
  // Stored probes had filed these as weak use: the brand on the page is not the label spelled out.
  for (const [domain, title, finalUrl] of [
    ['democompute.com', 'Open-Box, Demo & Renewed Computers | DemoCompute.com', 'https://democompute.com/'],
    ['tracecompute.com', 'Trace: Own your compute.', 'https://www.tracecompute.com/'],
    ['computequest.com', 'Practical IT support for your business | COMPUTER QUEST', 'https://computequest.com/'],
    ['poolcompute.com', 'PoolCompute: Affordable Cloud GPUs for AI', 'https://www.poolcompute.com/'],
  ]) {
    assert.equal(destinationIdentity({ domain, title, finalUrl }).aligned, true, domain);
    assert.deepEqual(verdict(departure(domain, { title, finalUrl, probe: { weakBuyerUse: true } })), { verdict: 'sold', classification: 'acquisition-candidate', built: true }, domain);
  }
});

test('a sale is listed the day the site is seen, and stays listed when nobody has looked again', () => {
  const fresh = departure('tracecompute.com', { daysAgo: 1, title: 'Trace: Own your compute.', probe: { buyerUse: true } });
  assert.equal(verdict(fresh).verdict, 'sold', 'one day after leaving its seller');
  const unvisited = departure('poolcompute.com', { daysAgo: 66, observedDaysAgo: 30, title: 'PoolCompute: Affordable Cloud GPUs for AI', probe: { buyerUse: true } });
  assert.equal(verdict(unvisited).verdict, 'sold', 'a 30-day-old observation does not remove the sale');
});

test('leaving a marketplace without a built site is never a sale, however long it stays away', () => {
  // 13 names of one owner left Afternic for GoDaddy default DNS on 2026-11-09 and were all counted sold.
  for (const domain of ['well2inference.com', 'energytoinference.com', 'facialcompute.com']) {
    const v = verdict(departure(domain, { daysAgo: 21, after: ['ns37.domaincontrol.com', 'ns38.domaincontrol.com'], currentClass: 'registrar' }));
    assert.equal(v.built, false, domain);
    assert.notEqual(v.verdict, 'sold', domain);
  }
  // On a buyer's nameservers but nothing built yet: not a sale yet.
  assert.notEqual(verdict(departure('vulpinecompute.com', { daysAgo: 12, after: ['dns1.p09.nsone.net', 'dns2.p09.nsone.net'] })).verdict, 'sold');
  // A registrar transfer alone is not a sale either.
  const moved = departure('movedonly.com', { daysAgo: 6, probe: { rdap: { checkedAt: now.toISOString(), transferAt: day(5), events: [], statuses: [] } } });
  assert.notEqual(verdict(moved).verdict, 'sold');
});

test('a default page, a host template, a bare domain or spam on the name is not a built site', () => {
  for (const title of ['Site is created successfully!', '域名已过期 - DNSPod-免费智能DNS解析服务商', 'Welcome to nginx!', 'Index of /', 'Apache2 Ubuntu Default Page: It works', 'My WordPress Blog', 'Hello world!', 'Account Suspended', 'Coming Soon', 'Vercel']) {
    assert.equal(websitePurpose({ title, finalUrl: 'https://holdername.com/', status: 200 }).kind, 'placeholder', title);
    assert.notEqual(verdict(departure('holdername.com', { title, probe: { weakBuyerUse: true } })).verdict, 'sold', title);
  }
  assert.equal(destinationIdentity({ domain: 'lightcodex.com', title: 'lightcodex.com · Source code for humanity.', finalUrl: 'https://lightcodex.com/' }).sameHostSite, true, 'a real tagline after the domain is a real site');
  for (const title of ['holdername.com', 'holdername.com - Coming soon', 'holdername.com — Domain welcome page for holdername', 'holdername.com-\uFFFD\uFFFD(www.west.cn)\uFFFD', 'Latest articles from holdername.com', 'Welcome to holdername.com']) {
    assert.equal(destinationIdentity({ domain: 'holdername.com', title, finalUrl: 'https://holdername.com/' }).sameHostSite, false, title);
  }
  // A registrar's parked page titled with the domain, a title that is only the name, gambling spam.
  for (const [domain, title] of [['opcsss.top', 'opcsss.top-域名停放(www.west.cn)提供'], ['credtap.com', 'Credtap'], ['4kate.com', '4kate'], ['cair123.net', 'CAIR123 % Spin Manual Hoki Datang Sendiri Dengan Tempo Favorit Player']]) {
    assert.notEqual(verdict(departure(domain, { title, probe: { weakBuyerUse: true } })).verdict, 'sold', title);
    assert.notEqual(verdict(departure(domain, { title, probe: { buyerUse: true } })).verdict, 'sold', `${title} (stored as strong use)`);
  }
  // A page titled with only the name counts only when the probe itself read it as a working site.
  assert.notEqual(verdict(departure('snoovelle.com', { title: 'Snoovelle', probe: { weakBuyerUse: true, homepage: { active: true, status: 200, title: 'Snoovelle', brandText: 'Snoovelle', finalUrl: 'https://snoovelle.com/' } } })).verdict, 'sold');
  // ... while real sites seen the same day stay sold.
  for (const [domain, title] of [['kawify.com', 'Kawify | Laundry software for the UAE, in English and Arabic'], ['gas.works', 'Gas.Works – Gas Prices, Gas Cost Calculators and Gas Safety'], ['mkslimo.com', 'Executive Sedan Service for Business Travel | MKS Limo'], ['zoost.inc', 'ZOOST株式会社 | Web広告運用のプロフェッショナル企業']]) {
    assert.equal(verdict(departure(domain, { title, probe: { weakBuyerUse: true } })).verdict, 'sold', title);
  }
  assert.notEqual(verdict(departure('approximateinference.org', { title: 'Best Bitcoin Casinos – Play BTC Baccarat, Slots & Poker Online', probe: { weakBuyerUse: true } })).verdict, 'sold', 'gambling spam');
  // A redirect to another company's site still needs that site's brand to match the name.
  assert.equal(destinationIdentity({ domain: 'holdername.com', title: 'Other Brand Inc: enterprise software', finalUrl: 'https://otherbrand.com/' }).aligned, false);
});

test('a new registration leaving its registrar\'s default parking is its registrant building it, not a sale', () => {
  const site = { title: 'Kawify | Laundry software for the UAE, in English and Arabic', probe: { weakBuyerUse: true } };
  const spaceship = ['launch1.spaceship.net', 'launch2.spaceship.net'];
  const reg = daysBefore => ({ rdap: { checkedAt: now.toISOString(), statuses: [], events: [{ action: 'registration', date: `${day(3 + daysBefore)}T10:00:00Z` }] } });
  const young = verdict(departure('kawify.com', { ...site, seller: spaceship, probe: { weakBuyerUse: true, ...reg(12) } }));
  assert.equal(young.built, false);
  assert.notEqual(young.verdict, 'sold', 'registered 12 days before it left default parking');
  assert.notEqual(verdict(departure('kawify.com', { ...site, seller: spaceship })).verdict, 'sold', 'registration date unknown');
  assert.notEqual(verdict(departure('kawify.com', { ...site, seller: ['ns1.dyna-ns.net', 'ns2.dyna-ns.net'], probe: { weakBuyerUse: true, ...reg(40) } })).verdict, 'sold', 'Dynadot default parking, 40 days old');
  // An aged name on the same parking, or one that changed registrar as it left, is a sale.
  assert.equal(verdict(departure('kawify.com', { ...site, seller: spaceship, probe: { weakBuyerUse: true, ...reg(900) } })).verdict, 'sold');
  const transferred = { rdap: { checkedAt: now.toISOString(), statuses: [], transferAt: day(2), events: [{ action: 'registration', date: `${day(60)}T10:00:00Z` }] } };
  assert.equal(verdict(departure('kawify.com', { ...site, seller: spaceship, probe: { weakBuyerUse: true, ...transferred } })).verdict, 'sold');
  // A marketplace listing is a seller at any age.
  assert.equal(verdict(departure('kawify.com', { ...site, probe: { weakBuyerUse: true, ...reg(12) } })).verdict, 'sold', 'Afternic');
});
