'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const discovery = require('../server/sale-watch-discovery');
const sweep = require('../server/sale-watch-listing-sweep');
const classes = require('../server/nameserver-classes');

const SAMPLE_AI_WHOIS = [
  'Domain Name: player1.ai',
  'Registry Domain ID: 20ce4da4830342dfa0c54b2620830ee3-DONUTS',
  'Updated Date: 2026-12-12T04:41:07Z',
  'Creation Date: 2025-09-16T22:53:41Z',
  'Registry Expiry Date: 2027-09-16T22:53:41Z',
  'Registrar: Spaceship, Inc.',
  'Registrar IANA ID: 3862',
  'Domain Status: clientTransferProhibited https://icann.org/epp#clientTransferProhibited',
  'Name Server: ns1.afternic.com',
  'Name Server: ns2.afternic.com',
].join('\r\n');

test('rdapOriginPaceFor paces Identity Digital origin by default and supports overrides', () => {
  assert.deepEqual(discovery.rdapOriginPaceFor('https://rdap.identitydigital.services', {}), { reads: 1, windowMs: 2000 });
  assert.deepEqual(discovery.rdapOriginPaceFor('rdap.identitydigital.services', {}), { reads: 1, windowMs: 2000 });
  assert.equal(discovery.rdapOriginPaceFor('https://rdap.verisign.com', {}), null);
  assert.deepEqual(
    discovery.rdapOriginPaceFor('https://rdap.example.test', { DOMAINSCOUT_RDAP_ORIGIN_PACE: 'rdap.example.test:3/5' }),
    { reads: 3, windowMs: 5000 }
  );
  assert.equal(discovery.rdapOriginPaceFor('https://rdap.identitydigital.services', { DOMAINSCOUT_RDAP_ORIGIN_PACE: '' }), null);
});

test('parseWhoisRegistryEvidence maps whois.nic.ai fields to rdapEvidence shape', () => {
  const ev = discovery.parseWhoisRegistryEvidence(SAMPLE_AI_WHOIS, {
    checkedAt: '2026-12-18T21:00:00.000Z',
    sourceUrl: 'whois://whois.nic.ai/player1.ai',
  });
  assert.equal(ev.error, undefined);
  assert.equal(ev.registrar, 'Spaceship, Inc.');
  assert.equal(ev.registrarId, '3862');
  assert.equal(ev.lastChangedAt, '2026-12-12T04:41:07.000Z');
  assert.equal(ev.transferLocked, true);
  assert.equal(ev.pendingTransfer, false);
  assert.deepEqual(ev.statuses, ['clientTransferProhibited']);
  assert.equal(ev.events.find(e => e.action === 'registration')?.date, '2025-09-16T22:53:41.000Z');
  assert.equal(ev.events.find(e => e.action === 'expiration')?.date, '2027-09-16T22:53:41.000Z');

  const missing = discovery.parseWhoisRegistryEvidence('Domain not found.\r\n', { sourceUrl: 'whois://whois.nic.ai/nope.ai' });
  assert.equal(missing.error, 'HTTP 404');

  const throttled = discovery.parseWhoisRegistryEvidence('WHOIS rate limit exceeded. Try later.\r\n', { sourceUrl: 'whois://whois.nic.ai/busy.ai' });
  assert.equal(throttled.rateLimited, true);
});

test('inspectRdap falls back to paced whois.nic.ai when Identity Digital RDAP returns 429 or is cooling', async () => {
  discovery.resetRdapRegistryState();
  let rdapCalls = 0;
  const whoisCalls = [];
  const fetchImpl = async url => {
    if (String(url).includes('data.iana.org/rdap/dns.json')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ services: [[['ai'], ['https://rdap.identitydigital.services/rdap/']]] }) };
    }
    rdapCalls += 1;
    return {
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '81417' }),
      text: async () => 'error code: 1015',
    };
  };
  const whoisImpl = async (host, domain) => {
    whoisCalls.push({ host, domain });
    return SAMPLE_AI_WHOIS;
  };
  const noopPacer = async () => {};
  const env = { DOMAINSCOUT_RDAP_ORIGIN_PACE: '', DOMAINSCOUT_RDAP_TLD_PACE: '' };

  const first = await discovery.inspectRdap('player1.ai', fetchImpl, { pacer: noopPacer, env, whoisImpl });
  assert.equal(rdapCalls, 1);
  assert.deepEqual(whoisCalls, [{ host: 'whois.nic.ai', domain: 'player1.ai' }]);
  assert.equal(first.error, undefined);
  assert.equal(first.registrar, 'Spaceship, Inc.');
  assert.equal(first.lastChangedAt, '2026-12-12T04:41:07.000Z');
  assert.equal(first.sourceUrl, 'whois://whois.nic.ai/player1.ai');

  // Second call while RDAP origin is cooling skips RDAP and resolves directly via whois.nic.ai.
  const second = await discovery.inspectRdap('robot.ai', fetchImpl, { pacer: noopPacer, env, whoisImpl });
  assert.equal(rdapCalls, 1, 'RDAP origin stays in cooldown');
  assert.equal(whoisCalls.length, 2);
  assert.equal(second.error, undefined);
  assert.equal(second.registrar, 'Spaceship, Inc.');

  discovery.resetRdapRegistryState();
});

test('onProviderNameservers ignores Afternic ownership verification NS hosts and includes Dan/Undeveloped', () => {
  assert.equal(
    sweep.onProviderNameservers(['ns1.afternic.com', 'ns2.afternic.com', 'verification-impfs3ipdduvzmphm4whcx.ns101.verify.hn']),
    true
  );
  assert.equal(
    sweep.onProviderNameservers(['ns1.afternic.com', 'ns2.afternic.com', 'abc123.verify-domain.com']),
    true
  );
  assert.equal(sweep.onProviderNameservers(['ns1.dan.com', 'ns2.dan.com']), true);
  assert.equal(sweep.onProviderNameservers(['ns1.undeveloped.com', 'ns2.undeveloped.com']), true);
  assert.equal(
    sweep.onProviderNameservers(['ada.ns.cloudflare.com', 'verification-impfs3ipdduvzmphm4whcx.ns101.verify.hn']),
    false
  );
  assert.equal(
    sweep.onProviderNameservers(['verification-impfs3ipdduvzmphm4whcx.ns101.verify.hn']),
    false
  );
});

test('createRecentAuctionChecker excludes expired auctions within 14d while allowing older auction flips resold retail', () => {
  const domDb = new Database(':memory:');
  domDb.exec('CREATE TABLE domains (domain TEXT, stream TEXT, auction_end TEXT)');
  domDb.prepare('INSERT INTO domains VALUES (?, ?, ?)').run('recentauction.com', 'godaddy-auction', '2026-12-15T18:00:00Z');
  domDb.prepare('INSERT INTO domains VALUES (?, ?, ?)').run('oldretailresale.com', 'godaddy-auction', '2026-05-05T18:00:00Z');
  const checker = sweep.createRecentAuctionChecker(domDb);
  const now = Date.parse('2026-12-18T12:00:00Z');
  assert.equal(checker.check('recentauction.com', now)?.stream, 'godaddy-auction');
  assert.equal(checker.check('oldretailresale.com', now), null, 'May auction resold in Dec is a real retail sale');
  checker.close();
});

test('processFlips filters due pending-registry rows in SQL so recently-checked older rows never starve newer flips', async () => {
  const db = new Database(':memory:');
  sweep.ensureListingSchema(db);
  const HOUR = 3600000;
  const DAY = 86400000;
  const T0 = Date.parse('2026-12-10T00:00:00Z');
  const now = T0 + 2 * DAY;

  const insertFlip = db.prepare(`
    INSERT INTO sale_watch_listing_flips(domain, status, listed_state, listed_at, first_unlisted_at, confirmed_at, lander_checked_at, registry_checked_at, updated_at)
    VALUES (?, 'pending-registry', 1, ?, ?, ?, ?, ?, ?)
  `);
  const insertSweep = db.prepare(`
    INSERT INTO sale_watch_listing_sweep(domain, uday, state, checked_at, listed_at, listed_state)
    VALUES (?, 20800, 3, ?, ?, 1)
  `);

  // Five older .com flips that were JUST checked 1 hour ago (not due for another 11 hours).
  for (let i = 0; i < 5; i += 1) {
    const d = `old${i}.com`;
    insertSweep.run(d, now - HOUR, T0 - DAY);
    insertFlip.run(d, T0 - DAY, T0 + i * 1000, T0 + 2 * HOUR, now - HOUR, now - HOUR, now - HOUR);
  }
  // One newer .ai flip that has NEVER been checked by RDAP (registry_checked_at IS NULL).
  insertSweep.run('freshsale.ai', now - 2 * HOUR, T0);
  insertFlip.run('freshsale.ai', T0, T0 + 12 * HOUR, T0 + 14 * HOUR, now - 2 * HOUR, null, now - 2 * HOUR);

  const rdapCalls = [];
  const res = await sweep.processFlips(
    db,
    {
      checkLander: async () => ({ state: 'unlisted', code: 'TDFS_DASLNC' }),
      resolveNs: async () => ['ns1.afternic.com', 'ns2.afternic.com', 'verification-xyz.ns101.verify.hn'],
      inspectRdap: async domain => {
        rdapCalls.push(domain);
        return {
          checkedAt: new Date(now).toISOString(),
          sourceUrl: `whois://whois.nic.ai/${domain}`,
          registrar: 'Spaceship, Inc.',
          statuses: ['clientTransferProhibited'],
          events: [
            { action: 'registration', date: '2024-03-01T00:00:00Z' },
            { action: 'last changed', date: new Date(T0 + 13 * HOUR).toISOString() },
          ],
        };
      },
    },
    { clock: () => now, maxFlipsPerRun: 3, flipConcurrency: 2 }
  );

  // Even with maxFlipsPerRun=3 (< 5 older rows), freshsale.ai is picked up and confirmed sold!
  assert.deepEqual(rdapCalls, ['freshsale.ai']);
  assert.equal(res.sold, 1);
  assert.equal(db.prepare("SELECT status FROM sale_watch_listing_flips WHERE domain = 'freshsale.ai'").get().status, 'sold');
});

test('Efty legacy ns1/ns2.efty.com hosts classify as SELLER', () => {
  const classify = classes.buildClassifier();
  assert.equal(classify('ns1.efty.com').klass, classes.CLASS_SELLER);
  assert.equal(classify('ns2.efty.com').provider, 'Efty');
});
