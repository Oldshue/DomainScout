'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ENDPOINTS, describeApi, llmsText } = require('../server/api-descriptor');

test('every ENDPOINTS path starts with /api/', () => {
  assert.ok(Array.isArray(ENDPOINTS) && ENDPOINTS.length > 0);
  for (const endpoint of ENDPOINTS) {
    assert.ok(endpoint.path.startsWith('/api/'), endpoint.path + ' should start with /api/');
  }
});

test('every param has name, type, and description', () => {
  for (const endpoint of ENDPOINTS) {
    for (const param of endpoint.params || []) {
      assert.ok(typeof param.name === 'string' && param.name.length > 0, 'param.name on ' + endpoint.path);
      assert.ok(typeof param.type === 'string' && param.type.length > 0, 'param.type on ' + endpoint.path);
      assert.ok(typeof param.description === 'string' && param.description.length > 0, 'param.description on ' + endpoint.path);
    }
  }
});

test('describeApi() returns a valid OpenAPI 3.0.3 document with a paths entry per endpoint', () => {
  const doc = describeApi();
  assert.equal(doc.openapi, '3.0.3');
  assert.equal(doc.info.title, 'DomainScout API');
  for (const endpoint of ENDPOINTS) {
    const openApiPath = endpoint.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
    assert.ok(doc.paths[openApiPath], 'missing OpenAPI path for ' + endpoint.path);
    assert.ok(doc.paths[openApiPath].get);
    assert.ok(doc.paths[openApiPath].get.responses[200]);
  }
  assert.equal(doc.components.securitySchemes.apiKey.type, 'apiKey');
  assert.equal(doc.components.securitySchemes.apiKey.in, 'header');
  assert.equal(doc.components.securitySchemes.apiKey.name, 'x-domainscout-token');
});

test('llmsText(baseUrl) mentions auth header, openapi doc, JSON 404 rule, and baseUrl', () => {
  const text = llmsText('https://x');
  assert.ok(text.includes('x-domainscout-token'));
  assert.ok(text.includes('/openapi.json'));
  assert.ok(text.includes('JSON 404'));
  assert.ok(text.includes('https://x'));
});

test('the public live-sites feed is documented as unauthenticated with the exact contract', () => {
  const publicEndpoints = ENDPOINTS.filter(endpoint => endpoint.public);
  assert.deepEqual(publicEndpoints.map(endpoint => endpoint.path), ['/api/public/live-sites']);
  const [endpoint] = publicEndpoints;
  assert.deepEqual(endpoint.params.map(p => p.name), ['limit', 'cursor', 'q', 'in', 'zone', 'window']);
  const op = describeApi().paths['/api/public/live-sites'].get;
  assert.deepEqual(op.security, []);
  const schema = op.responses[200].content['application/json'].schema;
  assert.deepEqual(Object.keys(schema.properties).sort(), ['days', 'items', 'nextCursor', 'progress']);
  assert.deepEqual(Object.keys(schema.properties.items.items.properties).sort(), ['day', 'description', 'domain', 'observedAt', 'title', 'url', 'zone']);
  assert.ok(op.responses[429]);
  const doc = describeApi();
  for (const [p, item] of Object.entries(doc.paths)) {
    if (p !== '/api/public/live-sites') assert.equal(item.get.security, undefined, p + ' must stay token-gated');
  }
  const text = llmsText('https://x');
  assert.ok(text.includes('## Public feed: newly live websites'));
  assert.ok(text.includes('curl "https://x/api/public/live-sites?limit=50"'));
  assert.ok(!/live-sites[^\n]*token=/.test(text), 'public feed example must not carry a token');
});

test('the one-call auction ranking leads the list, short, with the question it answers', () => {
  const [first] = ENDPOINTS;
  assert.equal(first.path, '/api/auction-top');
  assert.match(first.summary, /^Top names at auction ranked by how many extensions/);
  assert.match(first.summary, /Example: venue=namecheap&tld=ai&when=tomorrow$/);
  assert.deepEqual(first.params.filter(p => p.required).map(p => p.name), ['venue']);
  assert.ok(JSON.stringify(first).length < 1200, 'the entry stays short');
});

test('venue health routes expose distinct freshness and lifecycle coverage', () => {
  const namecheap = ENDPOINTS.find(endpoint => endpoint.path === '/api/namecheap-inventory');
  const dynadot = ENDPOINTS.find(endpoint => endpoint.path === '/api/dynadot-inventory');
  assert.ok(namecheap);
  assert.ok(dynadot);
  for (const endpoint of [namecheap, dynadot]) {
    assert.match(endpoint.response, /verifiedAt/);
    assert.match(endpoint.response, /lastAttempt/);
    assert.match(endpoint.response, /available-to-register/);
  }
  assert.match(dynadot.response, /flagged-name-only/);
});

test('/api/domains follows and names its sort fields and own-extension filter', () => {
  const first = ENDPOINTS[1];
  assert.equal(first.path, '/api/domains');
  assert.match(first.summary, /one paged query per venue/);
  assert.match(first.summary, /not a union or completeness claim/);
  const param = name => first.params.find(p => p.name === name);
  assert.match(param('tld').description, /tld=\.com/);
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../server/index.js'), 'utf8');
  const snapshotFields = source.match(/const GODADDY_CACHE_DOMAIN_SORT_FIELDS = new Set\(\[([^\]]+)\]/)[1].match(/[a-z_]+/g);
  const otherFields = source.match(/const allowedFields = \[([^\]]+)\];/)[1].match(/[a-z_]+/g);
  const [snapshotText, otherText] = param('sortField').description.split('Other streams accept:');
  for (const field of snapshotFields) assert.ok(snapshotText.includes(field), 'snapshot sort ' + field);
  for (const field of otherFields) assert.ok(otherText.includes(field), 'sort ' + field);
  assert.ok(snapshotFields.includes('tlds_taken') && otherFields.includes('tlds_taken'));
  assert.match(first.summary, /stream=godaddy-auction&tld=\.com&takenIn=\.ai&sortField=tlds_taken&sortDir=DESC&limit=10/);
});

test('every route says what it answers in plain words, briefly', () => {
  for (const endpoint of ENDPOINTS) {
    assert.ok(typeof endpoint.ask === 'string' && endpoint.ask.length >= 20 && endpoint.ask.length <= 240, endpoint.path + ' needs a plain line');
  }
  assert.match(ENDPOINTS.find(e => e.path === '/api/universe/search').ask, /New domain registrations on one day/);
});
