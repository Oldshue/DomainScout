'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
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

test('Spaceship cohort guard catches isolated internal pushes while blocking >=5 bulk delist bursts and allowing buyer hosts/transfers', () => {
  const T0 = Date.parse('2026-12-10T00:00:00Z');
  const nowMs = T0 + 6 * HOUR;
  const flip = { status: 'pending-confirm', listed_code: 'SPACESHIP_SELLERHUB', listed_at: T0 - DAY, first_unlisted_at: T0 };
  const ns = ['launch1.spaceship.net', 'launch2.spaceship.net'];
  const baseEvents = [
    { action: 'registration', date: '2023-05-01T00:00:00Z' },
    { action: 'last changed', date: new Date(T0 + 2 * HOUR).toISOString() },
  ];

  // Isolated internal push at Spaceship (cohortCount=1): real end-user sale, NOT hedged away!
  const isolatedPush = aiSweep.marketSaleDecision({
    providerId: 'spaceship',
    flip,
    check: { state: 'unlisted', code: 'SPACESHIP_PARKING' },
    nameservers: ns,
    rdap: { registrar: 'Spaceship, Inc.', statuses: ['clientTransferProhibited'], events: baseEvents },
    nowMs,
  }, { spaceshipDelistCohortCount: 1 });
  assert.equal(isolatedPush.status, 'sold');

  // Bulk seller delist+lock burst (>=5 names in same 10-min Updated Date bucket, no buyer IP/transfer) -> blocked!
  const bulkDelist = aiSweep.marketSaleDecision({
    providerId: 'spaceship',
    flip,
    check: { state: 'unlisted', code: 'SPACESHIP_PARKING' },
    nameservers: ns,
    rdap: { registrar: 'Spaceship, Inc.', statuses: ['clientTransferProhibited'], events: baseEvents },
    nowMs,
  }, { spaceshipDelistCohortCount: 5 });
  assert.equal(bulkDelist.status, 'closed');
  assert.match(bulkDelist.note, /bulk Spaceship portfolio delist cohort/);

  // Buyer host IP (SPACESHIP_OTHER_IP) -> SOLD even if cohortCount >= 5!
  const buyerHost = aiSweep.marketSaleDecision({
    providerId: 'spaceship',
    flip,
    check: { state: 'unlisted', code: 'SPACESHIP_OTHER_IP' },
    nameservers: ns,
    rdap: { registrar: 'Spaceship, Inc.', statuses: ['active'], events: baseEvents },
    nowMs,
  }, { spaceshipDelistCohortCount: 6 });
  assert.equal(buyerHost.status, 'sold');

  // Left Spaceship registrar (now at GoDaddy) -> SOLD!
  const leftReg = aiSweep.marketSaleDecision({
    providerId: 'spaceship',
    flip,
    check: { state: 'unlisted', code: 'SPACESHIP_PARKING' },
    nameservers: ns,
    rdap: { registrar: 'GoDaddy.com, LLC', statuses: ['active'], events: baseEvents },
    nowMs,
  }, { spaceshipDelistCohortCount: 6 });
  assert.equal(leftReg.status, 'sold');
});

test('selectNextMarketBatch prioritizes .ai daily > .com listed daily > .com unseen baseline > .com unlisted weekly', () => {
  const db = new Database(':memory:');
  aiSweep.ensureAiMarketSchema(db);
  const now = Date.parse('2026-12-18T12:00:00Z');
  const ins = db.prepare(`
    INSERT INTO sale_watch_market_sweep(provider, domain, tld, uday, state, checked_at, listed_at)
    VALUES ('atom', ?, ?, 20805, ?, ?, ?)
  `);
  ins.run('due-ai.ai', 'ai', aiSweep.S_UNLISTED, now - 25 * HOUR, null);
  ins.run('fresh-ai.ai', 'ai', aiSweep.S_LISTED, now - 2 * HOUR, now - 2 * HOUR);
  ins.run('due-premium.com', 'com', aiSweep.S_LISTED, now - 25 * HOUR, now - 25 * HOUR);
  ins.run('unseen-com.com', 'com', aiSweep.S_UNSEEN, 0, null);
  ins.run('recent-lpd.com', 'com', aiSweep.S_UNLISTED, now - 2 * DAY, null);
  ins.run('stale-lpd.com', 'com', aiSweep.S_UNLISTED, now - 8 * DAY, null);

  const b1 = aiSweep.selectNextMarketBatch(db, 'atom', 1, now, aiSweep.DEFAULTS);
  assert.equal(b1.tier, 'ai-daily');
  assert.deepEqual(b1.rows.map(r => r.domain), ['due-ai.ai']);

  const b2 = aiSweep.selectNextMarketBatch(db, 'atom', 2, now, aiSweep.DEFAULTS);
  assert.deepEqual(b2.rows.map(r => r.domain), ['due-ai.ai', 'due-premium.com']);

  const b4 = aiSweep.selectNextMarketBatch(db, 'atom', 10, now, aiSweep.DEFAULTS);
  assert.deepEqual(b4.rows.map(r => r.domain), ['due-ai.ai', 'due-premium.com', 'unseen-com.com', 'stale-lpd.com']);
  assert.ok(!b4.rows.some(r => r.domain === 'recent-lpd.com'), '2-day-old .com LPD row waits 7 days');
  assert.ok(!b4.rows.some(r => r.domain === 'fresh-ai.ai'), '2-hour-old .ai row waits 20 hours');
});

test('refreshAiMarketUniverse loads both .ai observed answers and .com S3 CZDS snapshot independently', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-com-market-'));
  const observedDir = path.join(tmpDir, 'universe', 'observed');
  fs.mkdirSync(observedDir, { recursive: true });
  fs.writeFileSync(path.join(observedDir, 'ai.2026-12-18.answers.jsonl'), [
    JSON.stringify(['robotix.ai', 1, ['launch1.spaceship.net', 'launch2.spaceship.net']]),
    JSON.stringify(['aeroflow.ai', 1, ['ns1.atom.com', 'ns2.atom.com']]),
  ].join('\n') + '\n');

  const comZoneText = [
    'com.\t172800\tIN\tNS\ta.gtld-servers.net.',
    'brandforge.com.\t172800\tIN\tNS\tns1.atom.com.',
    'brandforge.com.\t172800\tIN\tNS\tns2.atom.com.',
    'hyperbuild.com.\t172800\tIN\tNS\tlaunch1.spaceship.net.',
    'hyperbuild.com.\t172800\tIN\tNS\tlaunch2.spaceship.net.',
    'regularsite.com.\t172800\tIN\tNS\tns1.cloudflare.com.',
  ].join('\n') + '\n';
  const comGz = zlib.gzipSync(Buffer.from(comZoneText, 'utf8'));
  const comSha = crypto.createHash('sha256').update(comGz).digest('hex');

  const objects = new Map([
    ['universe/latest.json', Buffer.from(JSON.stringify({
      day: '2026-12-18',
      complete: true,
      runId: 'run-com-1',
      zones: [{ tld: 'com', snapshot: { key: 'universe/com.txt.gz', sha256: comSha, bytes: comGz.length } }],
    }))],
    ['universe/com.txt.gz', comGz],
  ]);
  const store = {
    async get(key) {
      if (!objects.has(key)) { const err = new Error('NoSuchKey'); err.name = 'NoSuchKey'; throw err; }
      return objects.get(key);
    },
    async getStream(key) {
      if (!objects.has(key)) { const err = new Error('NoSuchKey'); err.name = 'NoSuchKey'; throw err; }
      return Readable.from([objects.get(key)]);
    },
  };

  const db = new Database(':memory:');
  const res = await aiSweep.refreshAiMarketUniverse(db, { dataDir: tmpDir, store, prefix: 'universe' });
  assert.equal(res.refreshed, true);
  assert.deepEqual(res.zones.ai.counts, { spaceship: 1, atom: 1 });
  assert.deepEqual(res.zones.com.counts, { spaceship: 1, atom: 1 });

  const status = aiSweep.aiMarketSweepStatus(db);
  assert.equal(status.providers.spaceship.total, 2);
  assert.equal(status.providers.spaceship.byTld.ai.total, 1);
  assert.equal(status.providers.spaceship.byTld.com.total, 1);
  assert.equal(status.providers.atom.byTld.ai.total, 1);
  assert.equal(status.providers.atom.byTld.com.total, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ensureAiMarketSchema upgrades legacy tables without tld column non-destructively', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sale_watch_market_sweep (
      provider TEXT NOT NULL, domain TEXT NOT NULL, uday INTEGER NOT NULL,
      state INTEGER NOT NULL DEFAULT 0, code TEXT, checked_at INTEGER NOT NULL DEFAULT 0,
      listed_at INTEGER, listed_code TEXT, PRIMARY KEY (provider, domain)
    ) WITHOUT ROWID;
    INSERT INTO sale_watch_market_sweep(provider, domain, uday, state) VALUES ('spaceship', 'legacy.ai', 20805, 1);
  `);
  aiSweep.ensureAiMarketSchema(db);
  const row = db.prepare("SELECT domain, tld, state FROM sale_watch_market_sweep WHERE domain = 'legacy.ai'").get();
  assert.deepEqual(row, { domain: 'legacy.ai', tld: 'ai', state: 1 });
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
  const refreshed = await aiSweep.refreshAiMarketUniverse(listingDb, { dataDir: tmpDir, zones: ['ai'], clock: () => now });
  assert.equal(refreshed.refreshed, true);
  assert.deepEqual(refreshed.counts, { spaceship: 3, atom: 2 });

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
    dailyRecheckMs: 4 * HOUR,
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

  // Pass 2 (+6h): robotix.ai buyer points A record to Vercel (SPACESHIP_OTHER_IP);
  // rotatedip.ai moves to a new Spaceship IP; aeroflow.ai flips from Atom Premium to generic LPD fallback.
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
