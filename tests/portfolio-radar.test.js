'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  buildPortfolioRadarResult,
  parsePortfolioRadarQuery,
  selectFairCandidatePool,
} = require('../server/portfolio-radar');
const {
  readIndexedLiveSiblingSites,
  readMaterializedExtensionEvidence,
} = require('../server/portfolio-radar-indexes');
const { dbPath, openStore } = require('../server/live-sites-public-store');
const { ENDPOINTS } = require('../server/api-descriptor');

test('keyword-neutral radar keeps excluded TLDs at zero weight and exposes transparent evidence', () => {
  const options = parsePortfolioRadarQuery({ q: 'lantern', minTlds: '2', limit: '50' });
  const extensionEvidenceByBase = new Map([
    ['lanternorchard', {
      tlds: ['.com', '.ai', '.xyz', '.shop', '.info'], complete: false,
      asOf: '2026-12-16T10:00:00.000Z', source: 'fixture-index',
    }],
  ]);
  const liveSitesByBase = new Map([['lanternorchard', [{
    domain: 'lanternorchard.ai', day: '2026-12-15', title: 'Lantern Orchard', url: 'https://lanternorchard.ai/',
  }]]]);
  const result = buildPortfolioRadarResult({
    options,
    nowMs: Date.parse('2026-12-16T12:00:00.000Z'),
    candidates: [{
      domain: 'lanternorchard.com', tld: '.com', stream: 'godaddy-auction', source: 'fixture venue',
      auction_price: 25, bid_count: 4, auction_end: '2026-12-17T12:00:00.000Z', auction_url: 'https://example.test/lot',
    }],
    extensionEvidenceByBase,
    liveSitesByBase,
    momentumByBase: new Map([['lanternorchard', [{ term: 'orchard', names: 19 }]]]),
    lexicalWordsByBase: new Map([['lanternorchard', ['lantern', 'orchard']]]),
    coverage: {
      'godaddy-auction': { stream: 'godaddy-auction', complete: true, partial: false, asOf: '2026-12-16T10:00:00.000Z' },
      'godaddy-closeout': { stream: 'godaddy-closeout', complete: false, partial: true, asOf: null },
    },
  });
  assert.equal(result.candidates.length, 1);
  const row = result.candidates[0];
  assert.equal(row.tldsTaken, 2);
  assert.deepEqual(row.tldEvidence.tlds, ['.ai', '.com']);
  assert.deepEqual(row.tldEvidence.excludedZeroWeightTlds, ['.info', '.shop', '.xyz']);
  assert.deepEqual(row.tldEvidence.highValueTaken, ['.ai']);
  assert.equal(row.brandProfile.lexicalShape, 'multi-word');
  assert.equal(row.liveSiblingSites[0].domain, 'lanternorchard.ai');
  assert.equal(row.signal.components.liveSiblingSites, 0, 'exact-name operating use is surfaced but remains neutral');
  assert.match(row.signal.formula, /eligible materialized TLDs/);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.asOf, '2026-12-16T10:00:00.000Z');
});

test('onlyWithLiveSibling filters using exact indexed observations', () => {
  const options = parsePortfolioRadarQuery({ onlyWithLiveSibling: '1', minTlds: '1', streams: 'dropped' });
  const candidates = [
    { domain: 'orchardlamp.com', tld: '.com', stream: 'just-dropped' },
    { domain: 'meadowlamp.com', tld: '.com', stream: 'just-dropped' },
  ];
  const result = buildPortfolioRadarResult({
    options,
    candidates,
    liveSitesByBase: new Map([['orchardlamp', [{ domain: 'orchardlamp.dev', title: 'Orchard Lamp', url: 'https://orchardlamp.dev/' }]]]),
    coverage: { dropped: { stream: 'dropped', complete: false, partial: true, asOf: null } },
  });
  assert.deepEqual(result.candidates.map(row => row.domain), ['orchardlamp.com']);
});

test('evidence work uses one deterministic keyword-neutral pool across lanes', () => {
  const candidates = [
    { domain: 'lanternone.com', stream: 'lane-a' },
    { domain: 'lanterntwo.com', stream: 'lane-a' },
    { domain: 'lanternthree.com', stream: 'lane-a' },
    { domain: 'orchardone.com', stream: 'lane-b' },
    { domain: 'orchardtwo.com', stream: 'lane-b' },
  ];
  assert.deepEqual(
    selectFairCandidatePool(candidates, 4).map(row => row.domain),
    ['lanternone.com', 'orchardone.com', 'lanterntwo.com', 'orchardtwo.com'],
  );
  assert.deepEqual(selectFairCandidatePool(candidates, 20), candidates);
  assert.deepEqual(selectFairCandidatePool(candidates, 0), []);
});

test('materialized extension joins use base-name indexes and return concrete lists', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE domains(base_name TEXT, tld TEXT, discovered_at TEXT);
    CREATE INDEX idx_base_name ON domains(base_name);
    CREATE TABLE sibling_tld_status(base_name TEXT,tld TEXT,status TEXT,source TEXT,checked_at TEXT,PRIMARY KEY(base_name,tld));
    CREATE TABLE cctld_taken_idx(tld TEXT,base_name TEXT,PRIMARY KEY(tld,base_name)) WITHOUT ROWID;
    CREATE INDEX idx_cctld_taken_base ON cctld_taken_idx(base_name,tld);
    CREATE TABLE tld_check_cache(base_name TEXT PRIMARY KEY,count INTEGER,taken_json TEXT,all_count INTEGER,source TEXT,checked_at TEXT);
    INSERT INTO domains VALUES ('lanternyard','.com','2026-12-15T00:00:00Z');
    INSERT INTO sibling_tld_status VALUES ('lanternyard','.ai','taken','fixture','2026-12-16T00:00:00Z');
    INSERT INTO cctld_taken_idx VALUES ('.dev','lanternyard');
    INSERT INTO tld_check_cache VALUES ('lanternyard',4,'["com","ai","dev","xyz"]',1200,'fixture','2026-12-16T01:00:00Z');
  `);
  const evidence = readMaterializedExtensionEvidence(db, ['lanternyard']);
  assert.deepEqual(evidence.get('lanternyard').tlds, ['.ai', '.com', '.dev', '.xyz']);
  assert.equal(evidence.get('lanternyard').complete, true);
  db.close();
});

test('live sibling lookup uses the published exact-domain index and reports its receipt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'domainscout-radar-sites-'));
  const day = '2026-12-16';
  fs.mkdirSync(path.dirname(dbPath(root, day)), { recursive: true });
  const store = openStore(dbPath(root, day));
  store.prepare(`INSERT INTO projection_rows
    (source,generation,end_offset,domain,zone,day,title,description,url,observed_at,title_key,body,search_lower)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'observations.jsonl', 'fixture-generation', 100, 'lanternyard.ai', 'ai', day,
      'Lantern Yard', null, 'https://lanternyard.ai/', `${day}T12:00:00Z`, 'lantern yard', null, 'lanternyard.ai lantern yard',
    );
  store.close();
  const found = readIndexedLiveSiblingSites(root, new Map([['lanternyard', ['lanternyard.ai', 'lanternyard.dev']]]));
  assert.equal(found.receipts[0].complete, true);
  assert.deepEqual(found.sitesByBase.get('lanternyard').map(row => row.domain), ['lanternyard.ai']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('descriptor advertises the authenticated portfolio radar contract', () => {
  const endpoint = ENDPOINTS.find(item => item.path === '/api/portfolio-radar');
  assert.ok(endpoint);
  assert.match(endpoint.summary, /never starts a whole-root check/);
  assert.deepEqual(endpoint.params.map(param => param.name), [
    'q', 'streams', 'tld', 'maxPrice', 'minTlds', 'endingWithinHours', 'onlyWithLiveSibling', 'sortBy', 'limit',
  ]);
  const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  const route = source.slice(source.indexOf("app.get('/api/portfolio-radar'"), source.indexOf('// The day\'s keyword breakdown'));
  assert.match(route, /portfolioRadarEvidenceQuery\.query/);
  assert.doesNotMatch(route, /readMaterializedExtensionEvidence\(|readIndexedLiveSiblingSites\(/);
  assert.doesNotMatch(route, /enqueueNameverse|tlds-check|fetchSite|whole-root/i);
});
