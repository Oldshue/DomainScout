'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const aiSweep = require('../server/sale-watch-ai-market-sweep');
const listingSweep = require('../server/sale-watch-listing-sweep');
const ledger = require('../server/sale-watch-ledger');

const HOUR = 3600000;
const DAY = 86400000;

test('classifySpaceshipIps & parseSpaceshipHtml classify SellerHub, parking, custom buyer IPs, and transient DNS errors', () => {
  assert.deepEqual(aiSweep.classifySpaceshipIps(['44.232.173.249', '52.40.42.113']), {
    state: 'listed', code: 'SPACESHIP_SELLERHUB', ips: ['44.232.173.249', '52.40.42.113'],
  });
  assert.deepEqual(aiSweep.classifySpaceshipIps(['34.216.117.25', '54.149.79.189']), {
    state: 'unlisted', code: 'SPACESHIP_PARKING', ips: ['34.216.117.25', '54.149.79.189'],
  });
  assert.deepEqual(aiSweep.classifySpaceshipIps(['76.76.21.21']), {
    state: 'unlisted', code: 'SPACESHIP_OTHER_IP', ips: ['76.76.21.21'],
  });
  assert.deepEqual(aiSweep.classifySpaceshipIps(null, 'ENODATA'), {
    state: 'unlisted', code: 'SPACESHIP_NO_A', ips: [],
  });
  assert.equal(aiSweep.classifySpaceshipIps(null, 'ETIMEOUT').state, 'unknown');

  assert.equal(aiSweep.parseSpaceshipHtml(200, '<title>47.ai for sale | Spaceship.com</title>').state, 'listed');
  assert.equal(aiSweep.parseSpaceshipHtml(200, '<title>Parking Page</title>').state, 'unlisted');
  assert.equal(aiSweep.parseSpaceshipHtml(200, '<title>Acme Robotics</title>').state, 'unlisted');
  assert.equal(aiSweep.parseSpaceshipHtml(503, '').state, 'unknown');
});

test('parseAtomRedirect distinguishes Atom Premium / White-Label from generic LPD fallback and errors', () => {
  assert.deepEqual(aiSweep.parseAtomRedirect(302, 'https://www.atom.com/name/AeroFlow.ai'), {
    state: 'listed', code: 'ATOM_PREMIUM',
  });
  assert.deepEqual(aiSweep.parseAtomRedirect(302, 'https://www.okrventures.com/name/AgentX.ai'), {
    state: 'listed', code: 'ATOM_WHITELABEL',
  });
  assert.deepEqual(aiSweep.parseAtomRedirect(302, 'https://domains.atom.com/lpd/name/aeroflow.ai'), {
    state: 'unlisted', code: 'ATOM_LPD_FALLBACK',
  });
  assert.equal(aiSweep.parseAtomRedirect(503, null).state, 'unknown');
  assert.equal(aiSweep.parseAtomRedirect(429, null).state, 'unknown');
});

test('onMarketNameservers matches Spaceship/Atom NS while ignoring verification NS hosts', () => {
  assert.equal(aiSweep.onMarketNameservers(['launch1.spaceship.net', 'launch2.spaceship.net'], 'spaceship'), true);
  assert.equal(aiSweep.onMarketNameservers(['launch1.spaceship.net', 'launch2.spaceship.net', 'verification-abc.ns101.verify.hn'], 'spaceship'), true);
  assert.equal(aiSweep.onMarketNameservers(['ns1.spaceship.net', 'ns2.spaceship.net'], 'spaceship'), false);
  assert.equal(aiSweep.onMarketNameservers(['ns1.atom.com', 'ns2.atom.com'], 'atom'), true);
  assert.equal(aiSweep.onMarketNameservers(['ns1.atom.com', 'ada.ns.cloudflare.com'], 'atom'), false);
});

test('end-to-end Spaceship SellerHub + Atom .ai listing-flip sweep seeds from observed answers and records confirmed sales', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-market-sweep-'));
  const observedDir = path.join(tmpDir, 'universe', 'observed');
  fs.mkdirSync(observedDir, { recursive: true });
  fs.writeFileSync(path.join(observedDir, 'ai.2026-12-18.answers.jsonl'), [
    JSON.stringify(['robotix.ai', 1, ['launch1.spaceship.net', 'launch2.spaceship.net']]),
    JSON.stringify(['alreadyunlisted.ai', 1, ['launch1.spaceship.net', 'launch2.spaceship.net']]),
    JSON.stringify(['rotatedip.ai', 1, ['launch1.spaceship.net', 'launch2.spaceship.net']]),
    JSON.stringify(['aeroflow.ai', 1, ['ns1.atom.com', 'ns2.atom.com']]),
    JSON.stringify(['lpdonly.ai', 1, ['ns1.atom.com', 'ns2.atom.com']]),
    JSON.stringify(['ignoreme.com', 1, ['launch1.spaceship.net', 'launch2.spaceship.net']]),
  ].join('\n') + '\n');

  const listingDb = new Database(':memory:');
  const ledgerDb = new Database(':memory:');
  listingSweep.ensureListingSchema(listingDb);
  listingSweep.ensureListingSchema(ledgerDb);
  aiSweep.ensureAiMarketSchema(listingDb);
  ledger.ensureLedgerSchema(ledgerDb);

  let now = Date.parse('2026-12-18T00:00:00Z');
  const refreshed = await aiSweep.refreshAiMarketUniverse(listingDb, { dataDir: tmpDir, clock: () => now });
  assert.equal(refreshed.refreshed, true);
  assert.deepEqual(refreshed.counts, { spaceship: 3, atom: 2 });

  // World state: Pass 1 (baseline).
  const spaceIps = {
    'robotix.ai': ['44.232.173.249', '52.40.42.113'],
    'alreadyunlisted.ai': ['34.216.117.25', '54.149.79.189'],
    'rotatedip.ai': ['44.232.173.249'],
  };
  const spaceHtml = {
    'robotix.ai': { status: 200, html: '<title>Robotix AI</title>' },
    'rotatedip.ai': { status: 200, html: '<title>rotatedip.ai for sale | Spaceship.com</title>' },
  };
  const atomHeads = {
    'aeroflow.ai': { status: 302, location: 'https://www.atom.com/name/AeroFlow.ai' },
    'lpdonly.ai': { status: 302, location: 'https://domains.atom.com/lpd/name/lpdonly.ai' },
  };

  const runPass = () => aiSweep.runAiMarketSweep(listingDb, {
    ledgerDb,
    clock: () => now,
    atomPaceMs: 0,
    resolve4: async d => spaceIps[d],
    httpGet: async (_ip, d) => spaceHtml[d] || { status: 200, html: '' },
    atomHead: async d => atomHeads[d],
    resolveNs: async d => (d === 'aeroflow.ai' || d === 'lpdonly.ai'
      ? ['ns1.atom.com', 'ns2.atom.com']
      : ['launch1.spaceship.net', 'launch2.spaceship.net']),
    inspectRdap: async d => ({
      checkedAt: new Date(now).toISOString(),
      sourceUrl: `whois://whois.nic.ai/${d}`,
      registrar: 'Spaceship, Inc.',
      statuses: ['clientTransferProhibited'],
      events: [
        { action: 'registration', date: '2024-04-01T00:00:00Z' },
        { action: 'last changed', date: new Date(now - 30 * 60000).toISOString() },
      ],
    }),
  });

  // Pass 1: establishes baseline — zero flips opened.
  const p1 = await runPass();
  assert.equal(p1.providers.spaceship.listed, 2);
  assert.equal(p1.providers.spaceship.unlisted, 1);
  assert.equal(p1.providers.spaceship.opened, 0);
  assert.equal(p1.providers.atom.listed, 1);
  assert.equal(p1.providers.atom.unlisted, 1);
  assert.equal(p1.providers.atom.opened, 0);

  // Pass 2 (+6h): robotix.ai buyer points A record to Vercel; rotatedip.ai moves to a new Spaceship IP;
  // aeroflow.ai flips from Atom Premium to generic LPD fallback.
  now += 6 * HOUR;
  spaceIps['robotix.ai'] = ['76.76.21.21'];
  spaceIps['rotatedip.ai'] = ['99.99.99.99'];
  atomHeads['aeroflow.ai'] = { status: 302, location: 'https://domains.atom.com/lpd/name/aeroflow.ai' };

  const p2 = await runPass();
  assert.equal(p2.providers.spaceship.opened, 2);
  assert.equal(p2.providers.atom.opened, 1);
  assert.equal(p2.flips.sold, 0, 'flips wait confirmGapMs before confirming');

  // Pass 3 (+2h): robotix.ai and aeroflow.ai confirm sold via whois.nic.ai; rotatedip.ai self-heals & cancels!
  now += 2 * HOUR;
  const p3 = await runPass();
  assert.equal(p3.flips.sold, 2);
  assert.equal(p3.flips.cancelled, 1, 'Spaceship HTTP title guard cancels rotated-IP false flip');

  const sales = ledgerDb.prepare('SELECT domain, day, evidence_json FROM sale_watch_listing_sales ORDER BY domain').all();
  assert.deepEqual(sales.map(s => s.domain), ['aeroflow.ai', 'robotix.ai']);
  assert.equal(JSON.parse(sales[0].evidence_json).lane, 'atom-listing');
  assert.equal(JSON.parse(sales[1].evidence_json).lane, 'spaceship-listing');

  const ledgerRows = ledgerDb.prepare('SELECT domain, verdict FROM sale_watch_ledger ORDER BY domain').all();
  assert.deepEqual(ledgerRows.map(r => r.domain), ['aeroflow.ai', 'robotix.ai']);
  assert.ok(ledgerRows.every(r => r.verdict === 0), 'written as sold in sale_watch_ledger');

  const status = aiSweep.aiMarketSweepStatus(listingDb);
  assert.equal(status.providers.spaceship.total, 3);
  assert.equal(status.providers.atom.total, 2);
  assert.equal(status.flips.spaceship.sold, 1);
  assert.equal(status.flips.spaceship.cancelled, 1);
  assert.equal(status.flips.atom.sold, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
