'use strict';

// "Top names at auction by extensions taken" in one call (server/auction-top.js):
// plain words in, the one right /api/domains question out, a short answer back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const {
  PATH, VENUES, WHEN_WORDS, parseQuery, upstreamQuery, answer, createAuctionTop, registerAuctionTopRoutes,
} = require('../server/auction-top');
const { installMcp } = require('../server/mcp-oauth');
const { openWatchlist } = require('../server/watchlist');

// What /api/domains sends for one auction row, cut to the keys that matter
// plus a few of the forty-odd that must not reach the answer.
const row = (domain, taken, verified, price, bids, end) => ({
  domain, tld: '.' + domain.split('.').pop(), stream: 'namecheap-auction', source: 'Namecheap',
  tlds_taken: taken, tlds_verified: verified, tlds_lower_bound: taken, auction_price: price, bid_count: bids,
  auction_end: end, auction_url: 'https://www.namecheap.com/market/' + domain, metrics: { a: 1 }, length: domain.length,
});
const TEN = [
  row('bacher.ai', 64, true, 71, 4, '2026-11-30T19:00:00.000Z'),
  row('bazo.ai', 49, true, 25, 0, '2026-11-30T19:05:00.000Z'),
  row('atgc.ai', 48, true, 120, 9, '2026-11-30T19:10:00.000Z'),
  row('lumora.ai', 45, false, 310, 12, '2026-11-30T20:00:00.000Z'),
  row('northgate.ai', 44, true, 25, 0, '2026-11-30T20:15:00.000Z'),
  row('pixelforge.ai', 41, true, 45, 2, '2026-11-30T21:00:00.000Z'),
  row('quanta.ai', 40, true, 1500, 31, '2026-11-30T21:30:00.000Z'),
  row('riverbend.ai', 38, false, 25, 0, '2026-11-30T22:00:00.000Z'),
  row('stonebridge.ai', 37, true, 60, 3, '2026-11-30T23:00:00.000Z'),
  row('truenorth.ai', 36, true, 205, 7, '2026-12-01T01:00:00.000Z'),
];
const page = (overrides = {}) => ({
  total: 899, page: 1, limit: 10,
  sortApplied: { sortBy: 'tlds_taken', sortDir: 'DESC', coerced: false, requested: 'tlds_taken' },
  domains: TEN,
  siblingCoverage: null,
  inventoryHealth: { serveable: true, report: 'x'.repeat(900) },
  providerInventory: { snapshotSha256: 'f'.repeat(64) },
  ...overrides,
});

// A server with a stand-in /api/domains, the real route, and the real tool server.
async function start(domains) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-auction-top-'));
  const app = express();
  app.use(express.json());
  const seen = [];
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  app.get('/api/domains', (req, res) => { seen.push(req.query); domains(req, res); });
  registerAuctionTopRoutes(app, createAuctionTop({ port }));
  installMcp(app, {
    watchlist: openWatchlist({ dataDir, port }),
    dataDir,
    port,
    safeReturnPath: value => value,
    sessionAuthed: () => false,
    agentTokenOk: req => req.headers['x-domainscout-token'] === 'agent-token-agent-token',
  });
  return { base: 'http://127.0.0.1:' + port, seen, close: () => server.close() };
}

test('the venues are the auction boards the server holds', () => {
  assert.deepEqual(VENUES, { godaddy: 'godaddy-auction', namecheap: 'namecheap-auction', dynadot: 'dynadot-auction', dropcatch: 'dropcatch-auction' });
});

test('a bad venue, when or limit is refused with a sentence naming what is accepted', () => {
  const refused = query => {
    try { parseQuery(query); } catch (error) { assert.equal(error.statusCode, 400); return error.message; }
    assert.fail('accepted ' + JSON.stringify(query));
  };
  assert.equal(refused({}), 'venue is required: godaddy, namecheap, dynadot or dropcatch');
  assert.equal(refused({ venue: 'sedo' }), 'venue is required: godaddy, namecheap, dynadot or dropcatch');
  assert.equal(refused({ venue: 'godaddy-closeout' }), 'venue is required: godaddy, namecheap, dynadot or dropcatch');
  const when = 'when must be today, tomorrow, next24h or a YYYY-MM-DD date; leave it out for every auction still open';
  for (const bad of ['yesterday', 'next week', 'next7', '2026-13-01', '2026-02-30', '11/30/2026', 'any']) {
    assert.equal(refused({ venue: 'namecheap', when: bad }), when, bad);
  }
  for (const bad of ['0', '51', '2.5', 'ten', '-1']) {
    assert.equal(refused({ venue: 'namecheap', limit: bad }), 'limit must be a whole number from 1 to 50', bad);
  }
  assert.equal(refused({ venue: 'namecheap', tld: 'a b' }), 'tld must be an extension such as ai or com');
  assert.equal(refused({ venue: 'namecheap', takenIn: '.com,.io!' }), 'takenIn must be an extension such as ai or com');
});

test('plain words become the one /api/domains question, always most extensions taken first', () => {
  assert.deepEqual(upstreamQuery(parseQuery({ venue: 'namecheap', tld: 'ai', when: 'tomorrow' })), {
    stream: 'namecheap-auction', tld: '.ai', dateWindow: 'tomorrow', sortField: 'tlds_taken', sortDir: 'DESC', limit: '10',
  });
  assert.deepEqual(upstreamQuery(parseQuery({ venue: 'GoDaddy', tld: '.COM', takenIn: 'ai', when: '2026-12-03', limit: '25' })), {
    stream: 'godaddy-auction', tld: '.com', takenIn: '.ai', dateWindow: '2026-12-03', sortField: 'tlds_taken', sortDir: 'DESC', limit: '25',
  });
  // Nothing but the venue: every extension, every open auction.
  assert.deepEqual(upstreamQuery(parseQuery({ venue: 'dynadot' })), {
    stream: 'dynadot-auction', sortField: 'tlds_taken', sortDir: 'DESC', limit: '10',
  });
  assert.deepEqual(upstreamQuery(parseQuery({ venue: 'dynadot', tld: 'all', when: 'next24h', limit: '50' })), {
    stream: 'dynadot-auction', dateWindow: 'next24h', sortField: 'tlds_taken', sortDir: 'DESC', limit: '50',
  });
  // A caller cannot change the ranking.
  const forced = upstreamQuery(parseQuery({ venue: 'namecheap', sortField: 'auction_price', sortDir: 'ASC' }));
  assert.equal(forced.sortField, 'tlds_taken');
  assert.equal(forced.sortDir, 'DESC');
});

test('every accepted when is a date window /api/domains itself understands', () => {
  // The grid\'s own parser, lifted from server/index.js with the helpers it uses.
  const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  const from = source.indexOf('function tzOffsetMs(');
  const to = source.indexOf('function domainDateWindowFromRequest(');
  assert.ok(from > 0 && to > from);
  const parseDomainDateWindow = new Function('parseBoundedPositiveInt', source.slice(from, to) + '\nreturn parseDomainDateWindow;')(
    (value, fallback, min, max) => { const n = Number.parseInt(value, 10); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; });
  for (const word of WHEN_WORDS) {
    const window = parseDomainDateWindow(upstreamQuery(parseQuery({ venue: 'namecheap', when: word })).dateWindow);
    assert.ok(window && Date.parse(window.end) > Date.parse(window.start), word);
  }
  // A named day is that calendar day in the auction reference timezone (Pacific).
  assert.deepEqual(parseDomainDateWindow(upstreamQuery(parseQuery({ venue: 'namecheap', when: '2026-12-03' })).dateWindow), {
    start: '2026-12-03T08:00:00.000Z', end: '2026-12-04T08:00:00.000Z', label: '2026-12-03',
  });
  assert.equal(parseDomainDateWindow('tomorrow').label, parseDomainDateWindow(parseDomainDateWindow('tomorrow').label).label);
  // Words the grid would silently ignore are the ones this route refuses.
  for (const ignored of ['yesterday', 'next week', '11/30/2026']) assert.equal(parseDomainDateWindow(ignored), null, ignored);
});

test('the answer is the short list and nothing else', () => {
  const body = answer(parseQuery({ venue: 'namecheap', tld: 'ai', when: 'tomorrow' }), page());
  assert.deepEqual(Object.keys(body), ['venue', 'tld', 'when', 'total', 'ranking', 'names']);
  assert.deepEqual({ ...body, names: body.names.slice(0, 4) }, {
    venue: 'namecheap', tld: 'ai', when: 'tomorrow', total: 899, ranking: 'most extensions taken first',
    names: [
      { domain: 'bacher.ai', extensionsTaken: 64, verified: true, price: 71, bids: 4, ends: '2026-11-30T19:00:00Z' },
      { domain: 'bazo.ai', extensionsTaken: 49, verified: true, price: 25, bids: 0, ends: '2026-11-30T19:05:00Z' },
      { domain: 'atgc.ai', extensionsTaken: 48, verified: true, price: 120, bids: 9, ends: '2026-11-30T19:10:00Z' },
      // An unverified count is marked, never shown as exact.
      { domain: 'lumora.ai', extensionsTaken: 45, verified: false, price: 310, bids: 12, ends: '2026-11-30T20:00:00Z' },
    ],
  });
  assert.equal(body.names.length, 10);
  const size = JSON.stringify(body).length;
  assert.ok(size < 1500, 'ten names took ' + size + ' characters');
  // No venue, extension or day named: the answer says what it covered.
  const open = answer(parseQuery({ venue: 'godaddy', limit: '2' }), page());
  assert.equal(open.tld, 'all');
  assert.equal(open.when, 'all open auctions');
  assert.equal(open.names.length, 2);
  // A row with no verified flag is not a verified row.
  assert.equal(answer(parseQuery({ venue: 'godaddy' }), page({ domains: [{ domain: 'x.com', tlds_taken: 3 }] })).names[0].verified, false);
});

test('coverage appears only with takenIn, and says when the list is a lower bound', () => {
  const asked = parseQuery({ venue: 'godaddy', tld: 'com', takenIn: 'ai' });
  const partial = { complete: false, status: 'partial-known-positives', lowerBound: true, candidateCount: 9000, checkedCount: 120, snapshotSha256: 'f'.repeat(64) };
  assert.deepEqual(answer(asked, page({ siblingCoverage: partial })).coverage,
    { complete: false, note: 'this list is a lower bound until the scan completes' });
  assert.deepEqual(answer(asked, page({ siblingCoverage: { ...partial, complete: true } })).coverage, { complete: true });
  // Coverage that never arrived is not complete coverage.
  assert.equal(answer(asked, page()).coverage.complete, false);
  assert.equal('coverage' in answer(parseQuery({ venue: 'godaddy', tld: 'com' }), page({ siblingCoverage: partial })), false);
});

test('the route asks /api/domains once and answers small, over HTTP and through api_get', async () => {
  const { base, seen, close } = await start((_req, res) => res.json(page()));
  try {
    const direct = await fetch(base + PATH + '?venue=namecheap&tld=ai&when=tomorrow');
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('cache-control'), 'no-store');
    const text = await direct.text();
    assert.ok(text.length < 1500, 'answer took ' + text.length + ' characters');
    assert.deepEqual(JSON.parse(text).names.slice(0, 3).map(n => [n.domain, n.extensionsTaken]), [['bacher.ai', 64], ['bazo.ai', 49], ['atgc.ai', 48]]);
    assert.deepEqual(seen, [{ stream: 'namecheap-auction', tld: '.ai', dateWindow: 'tomorrow', sortField: 'tlds_taken', sortDir: 'DESC', limit: '10' }]);

    for (const bad of ['?venue=sedo', '?venue=namecheap&when=yesterday', '?venue=namecheap&limit=500', '']) {
      const refused = await fetch(base + PATH + bad);
      assert.equal(refused.status, 400, bad);
      assert.equal(typeof (await refused.json()).error, 'string');
    }
    assert.equal(seen.length, 1, 'a refused request never reaches the inventory');

    // The tool an agent holds reads it the same way, parameters on the path or beside it.
    const tool = async args => (await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-domainscout-token': 'agent-token-agent-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'api_get', arguments: args } }),
    })).json();
    const viaTool = await tool({ path: '/api/auction-top?venue=namecheap&tld=ai&when=tomorrow' });
    assert.equal(viaTool.result.content[0].text, text);
    const viaQuery = await tool({ path: '/api/auction-top', query: { venue: 'godaddy', tld: '.com', takenIn: '.ai', limit: 3 } });
    assert.equal(JSON.parse(viaQuery.result.content[0].text).names.length, 3);
    assert.deepEqual(seen.at(-1), { stream: 'godaddy-auction', tld: '.com', takenIn: '.ai', sortField: 'tlds_taken', sortDir: 'DESC', limit: '3' });
    const refusedTool = await tool({ path: '/api/auction-top?venue=namecheap&when=someday' });
    assert.equal(refusedTool.result.isError, true);
    assert.match(refusedTool.result.content[0].text, /when must be today, tomorrow, next24h or a YYYY-MM-DD date/);
    // The route list an agent reads first leads with this route.
    const listed = await (await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-domainscout-token': 'agent-token-agent-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'describe_api', arguments: {} } }),
    })).json();
    assert.ok(JSON.parse(listed.result.content[0].text).routes[0].startsWith(PATH + ' : '));
  } finally { close(); }
});

test('a warming inventory is passed on as 503, retryable, without the long health report', async () => {
  const { base, close } = await start((_req, res) => res.status(503).json({
    error: 'inventory-index-warming',
    message: 'Verified inventory is warming in the background. Retry shortly.',
    retryAfterMs: 2000,
    retryable: true,
    inventoryHealth: { report: 'x'.repeat(900) },
    providerInventory: { snapshotSha256: 'f'.repeat(64) },
  }));
  try {
    const warming = await fetch(base + PATH + '?venue=namecheap&tld=ai&when=tomorrow');
    assert.equal(warming.status, 503);
    assert.deepEqual(await warming.json(), {
      error: 'inventory-index-warming',
      message: 'Verified inventory is warming in the background. Retry shortly.',
      retryable: true,
    });
  } finally { close(); }
});

test('other inventory failures never come back as a list', async () => {
  // The grid ranked some other way (it reports the sort it used): no wrong list is sent.
  const coerced = await start((_req, res) => res.json(page({ sortApplied: { sortBy: 'auction_end', sortDir: 'ASC', coerced: true } })));
  try {
    const out = await fetch(coerced.base + PATH + '?venue=namecheap');
    assert.equal(out.status, 502);
    assert.equal((await out.json()).error, 'auction-ranking-unavailable');
  } finally { coerced.close(); }
  const failed = await start((_req, res) => res.status(500).json({ error: 'inventory-index-failed', retryable: false, inventoryHealth: { report: 'x'.repeat(900) } }));
  try {
    const out = await fetch(failed.base + PATH + '?venue=namecheap');
    assert.equal(out.status, 502);
    assert.deepEqual(await out.json(), { error: 'inventory-index-failed', retryable: false });
  } finally { failed.close(); }
  // Nothing listening where the inventory should be.
  const unreachable = await createAuctionTop({ port: 1 }).query({ venue: 'namecheap' });
  assert.equal(unreachable.status, 503);
  assert.equal(unreachable.body.retryable, true);
});
