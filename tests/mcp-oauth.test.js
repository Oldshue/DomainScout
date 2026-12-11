'use strict';

// The sign-in tool server: an app registers, the owner approves behind the
// login, the app gets a token it can renew, and the tools read data routes.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { installMcp, validRedirect } = require('../server/mcp-oauth');
const Database = require('better-sqlite3');
const { openWatchlist } = require('../server/watchlist');

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mcp-'));
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const state = { authed: false, session: {} };
  app.use((req, _res, next) => { req.session = state.session; next(); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const watchlist = openWatchlist({ dataDir, port });
  watchlist.add('https://www.Example.ai/');
  watchlist.add('notlisted.com');
  installMcp(app, {
    watchlist,
    dataDir,
    port,
    safeReturnPath: value => value,
    sessionAuthed: () => state.authed,
    agentTokenOk: req => req.headers['x-domainscout-token'] === 'agent-token-agent-token',
  });
  app.get('/api/fits', (req, res) => res.json({ names: Array.from({ length: 30 }, (_, i) => ({ word: 'w' + i, sites: i })), pages: Array.from({ length: 30 }, (_, i) => ({ word: 'p' + i, sites: i })), total: 60 }));
  app.get('/api/public/live-sites', (req, res) => res.json({ items: Array.from({ length: Number(req.query.limit) || 200 }, (_, i) => ({ domain: `site${i}.${req.query.zone || 'com'}`, title: 'A page about things '.repeat(4) })), total: 200 }));
  app.get('/api/big', (req, res) => res.json({
    items: Array.from({ length: 100 }, (_, i) => ({ domain: `site${i}.ai`, text: 'x'.repeat(500), empty: null })),
    health: { report: 'y'.repeat(900) },
    progress: Array.from({ length: 14 }, (_, i) => ({ day: 'd' + i, status: 'complete' })),
    total: 100,
    full: req.query.full || null,
  }));
  app.get('/api/domains', (req, res) => res.json({
    total: 1,
    saved: req.query.saved,
    gotFields: req.query.fields || null,
    health: { report: 'x'.repeat(700) },
    coverage: { complete: false },
    domains: [{ domain: 'example.ai', source: 'Namecheap', stream: 'namecheap-auction', auction_end: '2099-01-01T00:00:00Z', auction_price: 25, bid_count: 2, auction_url: 'https://x/example.ai' }],
  }));
  return { base: 'http://127.0.0.1:' + port, state, dataDir, close: () => server.close() };
}
const post = (url, body, headers = {}, form = false) => fetch(url, {
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers },
  body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
});

test('redirect addresses must be https, or http on the machine itself', () => {
  assert.equal(validRedirect('https://app.example/callback'), true);
  assert.equal(validRedirect('http://127.0.0.1:9000/cb'), true);
  assert.equal(validRedirect('http://app.example/cb'), false);
  assert.equal(validRedirect('javascript:alert(1)'), false);
  assert.equal(validRedirect('https://app.example/cb#x'), false);
});

test('an app connects by sign-in, reads through tools, and renews its token', async () => {
  const { base, state, dataDir, close } = await start();
  try {
    // With no token the server says where sign-in lives.
    const refused = await post(base + '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(refused.status, 401);
    const where = refused.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
    const resource = await (await fetch(where)).json();
    assert.equal(resource.resource, base + '/mcp');
    const meta = await (await fetch(resource.authorization_servers[0] + '/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);

    assert.equal((await post(meta.registration_endpoint, { redirect_uris: ['http://evil.example/cb'] })).status, 400);
    const redirect = 'https://agents.example/api/tools/callback';
    const client = await (await post(meta.registration_endpoint, { client_name: 'Agent <b>Host</b>', redirect_uris: [redirect] })).json();
    assert.match(client.client_id, /^ds_/);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const ask = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirect,
      state: 'st4te',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    };
    const authorize = meta.authorization_endpoint + '?' + new URLSearchParams(ask);
    // Not logged in: sent to the login page, and back here afterwards.
    const wall = await fetch(authorize, { redirect: 'manual' });
    assert.equal(wall.status, 302);
    assert.match(wall.headers.get('location'), /^\/login\?next=%2Foauth%2Fauthorize/);
    assert.equal((await post(meta.authorization_endpoint, { ...ask, decision: 'allow' }, {}, true)).headers.get('location'), '/login');

    state.authed = true;
    state.session.authed = true;
    // A redirect address the app did not register is never followed.
    const forged = await fetch(meta.authorization_endpoint + '?' + new URLSearchParams({ ...ask, redirect_uri: 'https://evil.example/cb' }), { redirect: 'manual' });
    assert.equal(forged.status, 400);
    const consent = await (await fetch(authorize)).text();
    assert.match(consent, /Let Agent &lt;b&gt;Host&lt;\/b&gt; read your DomainScout\?/);
    assert.match(consent, /agents\.example/);
    const nonce = consent.match(/name="nonce" value="([^"]+)"/)[1];
    // The approval only counts from the page that was shown.
    assert.equal((await post(meta.authorization_endpoint, { ...ask, decision: 'allow', nonce: 'guess' }, {}, true)).status, 400);
    const again = await (await fetch(authorize)).text();
    const approved = await post(meta.authorization_endpoint, { ...ask, decision: 'allow', nonce: again.match(/name="nonce" value="([^"]+)"/)[1] }, {}, true);
    assert.notEqual(nonce, undefined);
    const back = new URL(approved.headers.get('location'));
    assert.equal(back.origin + back.pathname, redirect);
    assert.equal(back.searchParams.get('state'), 'st4te');
    const code = back.searchParams.get('code');

    const exchange = { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: client.client_id };
    assert.equal((await post(meta.token_endpoint, { ...exchange, code_verifier: 'wrong' }, {}, true)).status, 400);
    // The failed attempt used the code up.
    assert.equal((await post(meta.token_endpoint, { ...exchange, code_verifier: verifier }, {}, true)).status, 400);

    const second = await fetch(authorize).then(r => r.text());
    const approvedAgain = await post(meta.authorization_endpoint, { ...ask, decision: 'allow', nonce: second.match(/name="nonce" value="([^"]+)"/)[1] }, {}, true);
    const code2 = new URL(approvedAgain.headers.get('location')).searchParams.get('code');
    const tokens = await (await post(meta.token_endpoint, { ...exchange, code: code2, code_verifier: verifier }, {}, true)).json();
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.expires_in > 0 && tokens.refresh_token);

    const rpc = async (token, body, extra = {}) => (await post(base + '/mcp', { jsonrpc: '2.0', ...body }, { authorization: 'Bearer ' + token, ...extra })).json();
    assert.equal((await rpc(tokens.access_token, { id: 1, method: 'initialize', params: {} })).result.serverInfo.name, 'DomainScout');
    assert.equal((await post(base + '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: 'Bearer ' + tokens.access_token })).status, 202);
    const listedTools = (await rpc(tokens.access_token, { id: 2, method: 'tools/list' })).result.tools;
    assert.deepEqual(listedTools.map(t => t.name), ['flagged_names', 'describe_api', 'api_get']);
    for (const tool of listedTools) assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is declared read-only`);
    const flagged = JSON.parse((await rpc(tokens.access_token, { id: 3, method: 'tools/call', params: { name: 'flagged_names', arguments: {} } })).result.content[0].text);
    // A starred listing and a watched name both appear, by name, with where they are listed.
    assert.deepEqual(flagged.names, [
      { domain: 'example.ai', atAuctionNow: true, listings: [{ venue: 'Namecheap', listing: 'namecheap-auction', endsAt: '2099-01-01T00:00:00Z', url: 'https://x/example.ai' }] },
      { domain: 'notlisted.com', atAuctionNow: false, listings: [] },
    ]);
    assert.deepEqual(flagged.atAuctionNow, ['example.ai']);
    // Read twice, nothing changed: the result is identical, so it can be watched.
    assert.equal((await rpc(tokens.access_token, { id: 31, method: 'tools/call', params: { name: 'flagged_names', arguments: {} } })).result.content[0].text, JSON.stringify(flagged));
    const read = await rpc(tokens.access_token, { id: 4, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/domains', query: { saved: 1, token: 'x' } } } });
    assert.equal(JSON.parse(read.result.content[0].text).saved, '1');
    // The parameters may ride on the end of the path, or arrive as text.
    const onPath = await rpc(tokens.access_token, { id: 41, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/domains?saved=2&token=x' } } });
    assert.equal(JSON.parse(onPath.result.content[0].text).saved, '2');
    const asText = await rpc(tokens.access_token, { id: 42, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/domains', query: '?saved=3' } } });
    assert.equal(JSON.parse(asText.result.content[0].text).saved, '3');
    // A long answer comes compact: the count first, whole rows that fit, a note for the rest; full=1 leaves it alone.
    const long = JSON.parse((await rpc(tokens.access_token, { id: 44, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/big' } } })).result.content[0].text);
    assert.equal(Object.keys(long)[0], 'total');
    assert.equal(long.total, 100);
    assert.equal(long.itemsCount, 100);
    assert.ok(long.items.length > 5 && long.items.length < 100);
    assert.match(long.itemsNote, /Rows 1 to \d+ of 100 are below\. This is NOT the whole list/);
    assert.equal(long.items[0].empty, undefined);
    assert.ok(long.items[0].text.length <= 140);
    // A short second list rides along whole; it never gets a read-on note of its own.
    assert.deepEqual(long.leftOut, ['health']);
    assert.match(long.leftOutNote, /Left out to fit: health/);
    assert.equal(long.progress.length, 14);
    assert.equal(long.progressNote, undefined);
    // A long list that is already counted elsewhere says so first, naming the call; a list that fits does not.
    const sites = JSON.parse((await rpc(tokens.access_token, { id: 48, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/public/live-sites', query: { zone: 'io' } } } })).result.content[0].text);
    assert.equal(Object.keys(sites)[0], 'countedElsewhere');
    assert.match(sites.countedElsewhere, /call api_get with path \/api\/live-keywords\?zone=io\./);
    assert.match(sites.itemsNote, /NOT the whole list/);
    const noZone = JSON.parse((await rpc(tokens.access_token, { id: 49, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/public/live-sites' } } })).result.content[0].text);
    assert.match(noZone.countedElsewhere, /\/api\/live-keywords \(give it zone\)/);
    const fewSites = JSON.parse((await rpc(tokens.access_token, { id: 50, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/public/live-sites', query: { zone: 'io', limit: 3 } } } })).result.content[0].text);
    assert.equal(fewSites.countedElsewhere, undefined);
    assert.equal(long.countedElsewhere, undefined);
    // An answer that already fits comes back exactly as the route gave it.
    const small = (await rpc(tokens.access_token, { id: 47, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/fits' } } })).result.content[0].text;
    assert.equal(small, JSON.stringify({ names: Array.from({ length: 30 }, (_, i) => ({ word: 'w' + i, sites: i })), pages: Array.from({ length: 30 }, (_, i) => ({ word: 'p' + i, sites: i })), total: 60 }));
    assert.ok(JSON.stringify(long).length < 7000);
    // The rest is read with skip, to the end, and every row is seen exactly once.
    assert.match(long.itemsNote, new RegExp('skip=' + long.items.length + ' '));
    const seen = long.items.map(r => r.domain);
    for (let guard = 0; seen.length < 100 && guard < 30; guard++) {
      const next = JSON.parse((await rpc(tokens.access_token, { id: 460 + guard, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/big', query: { skip: seen.length } } } })).result.content[0].text);
      assert.equal(next.itemsCount, 100);
      assert.ok(next.items.length > 0);
      seen.push(...next.items.map(r => r.domain));
      if (seen.length === 100) assert.match(next.itemsNote, /That is the end of the list/);
    }
    assert.deepEqual(seen, Array.from({ length: 100 }, (_, i) => `site${i}.ai`));
    const whole = (await rpc(tokens.access_token, { id: 45, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/big?full=1' } } })).result.content[0].text;
    assert.equal(JSON.parse(whole).items.length, 100);
    assert.equal(JSON.parse(whole).items[0].text.length, 500);
    // fields trims the answer and is not passed on to the route.
    const trimmed = JSON.parse((await rpc(tokens.access_token, { id: 43, method: 'tools/call', params: { name: 'api_get', arguments: { path: '/api/domains?saved=4&fields=domain,tlds_taken' } } })).result.content[0].text);
    assert.deepEqual(trimmed, { total: 1, saved: '4', gotFields: null, coverage: { complete: false }, domains: [{ domain: 'example.ai' }], leftOut: ['health'] });
    // Only data routes can be read.
    for (const bad of ['/oauth/token', '/api/../oauth/token', 'http://evil.example/api/x', '/api/login']) {
      const out = await rpc(tokens.access_token, { id: 5, method: 'tools/call', params: { name: 'api_get', arguments: { path: bad } } });
      assert.equal(out.result.isError, true, bad);
    }
    assert.match(JSON.stringify(await rpc(tokens.access_token, { id: 6, method: 'tools/call', params: { name: 'describe_api', arguments: {} } })), /\/api\/domains/);
    // Asked plainly it lists every route, briefly enough for a small model to read whole; asked about one, it gives that one in full.
    const index = JSON.parse((await rpc(tokens.access_token, { id: 61, method: 'tools/call', params: { name: 'describe_api', arguments: {} } })).result.content[0].text);
    assert.ok(index.routes.some(line => line.startsWith('/api/public/live-sites : Which sites went live recently')));
    assert.ok(index.routes.length >= 30 && JSON.stringify(index).length < 7000);
    const one = JSON.parse((await rpc(tokens.access_token, { id: 62, method: 'tools/call', params: { name: 'describe_api', arguments: { route: '/api/auction-top' } } })).result.content[0].text);
    assert.equal(one.route, '/api/auction-top');
    assert.ok(one.get.parameters.some(p => p.name === 'venue'));
    assert.equal((await rpc(tokens.access_token, { id: 63, method: 'tools/call', params: { name: 'describe_api', arguments: { route: '/api/nope' } } })).result.isError, true);
    assert.equal((await rpc(tokens.access_token, { id: 7, method: 'nope' })).error.code, -32601);

    // Renewal replaces the token it was made with.
    const renew = refresh_token => post(meta.token_endpoint, { grant_type: 'refresh_token', refresh_token, client_id: client.client_id }, {}, true);
    const renewed = await (await renew(tokens.refresh_token)).json();
    assert.ok(renewed.access_token && renewed.access_token !== tokens.access_token);
    assert.equal((await rpc(renewed.access_token, { id: 8, method: 'ping' })).id, 8);
    // The answer may never arrive: the same token renews again for ten minutes.
    const store = new Database(path.join(dataDir, 'mcp-oauth.db'));
    const oldHash = crypto.createHash('sha256').update(tokens.refresh_token).digest('hex');
    const oldRow = () => store.prepare('SELECT expires FROM tokens WHERE hash = ?').get(oldHash);
    const graceLeft = oldRow().expires - Date.now();
    assert.ok(graceLeft > 9 * 60 * 1000 && graceLeft <= 10 * 60 * 1000, 'used token expires in ten minutes, got ' + graceLeft);
    const retried = await renew(tokens.refresh_token);
    assert.equal(retried.status, 200);
    const retriedTokens = await retried.json();
    assert.ok(retriedTokens.refresh_token && retriedTokens.refresh_token !== renewed.refresh_token);
    assert.equal((await rpc(retriedTokens.access_token, { id: 81, method: 'ping' })).id, 81);
    // A retry never lengthens the window, and another app cannot use it.
    assert.ok(oldRow().expires - Date.now() <= graceLeft);
    assert.equal((await post(meta.token_endpoint, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: 'someone-else' }, {}, true)).status, 400);
    // After the window the old token is dead; the newer ones still renew.
    store.prepare('UPDATE tokens SET expires = ? WHERE hash = ?').run(Date.now() - 1, oldHash);
    assert.equal((await renew(tokens.refresh_token)).status, 400);
    assert.equal(oldRow(), undefined);
    assert.equal((await renew(renewed.refresh_token)).status, 200);
    store.close();

    // A made-up token is refused; the existing agent token still works.
    assert.equal((await post(base + '/mcp', { jsonrpc: '2.0', id: 9, method: 'ping' }, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await post(base + '/mcp', { jsonrpc: '2.0', id: 9, method: 'ping' }, { 'x-domainscout-token': 'agent-token-agent-token' })).status, 200);
  } finally {
    close();
  }
});
