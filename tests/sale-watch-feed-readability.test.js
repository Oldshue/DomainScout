'use strict';

// Sale Watch feed readability (DOM-level, app.js in a vm): self-explanatory
// row facts in a fixed order (item 1), the tape switch state and the
// "Probably sold only" on/off toggle (item 3), and the hero (item 4).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/app.css'), 'utf8');

function button(attrs = {}, dataset = {}) {
  return { attrs: { ...attrs }, dataset: { ...dataset }, setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; } };
}

function loadFrontend({ store = { saleWatchIncludeCandidates: '1' } } = {}) {
  const elements = {};
  const el = id => elements[id] || (elements[id] = { id, textContent: '', innerHTML: '', value: '', hidden: false, disabled: false, style: {}, dataset: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, focus() {} });
  const tapes = ['aftermarket', 'builder', 'noise'].map(t => button({ 'aria-pressed': 'false' }, { saleWatchTape: t }));
  const document = {
    body: {}, activeElement: null, addEventListener() {}, getElementById: el,
    querySelector: () => ({ style: {}, contains: () => false }),
    querySelectorAll: sel => (String(sel).includes('data-sale-watch-tape') ? tapes : []),
  };
  const context = {
    URLSearchParams, AbortController, console, document,
    localStorage: { getItem: k => (k in store ? store[k] : (k === 'saleWatchScope' ? 'leads' : null)), setItem: (k, v) => { store[k] = String(v); } },
    window: { location: { protocol: 'http:', search: '', pathname: '/' }, history: { pushState() {}, replaceState() {} } },
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ days: [], pagination: { nextCursor: null } }) }),
  };
  vm.runInNewContext(`${source}\n;globalThis.__app = app; globalThis.__state = state;`, context);
  context.__state.stream = '_salewatch';
  return { app: context.__app, el, tapes, store };
}

const ROWS = [
  { domain: 'brightpat9.com', classification: 'likely-sale', derived: { tape: 'aftermarket', lead: true, leadReason: 'marketplace exit + registrar transfer', probablySold: true, venue: 'Dan', buyerTitle: 'BrightPat Studio', buyerUrl: 'https://brightpat9.com/', homepageState: 'live site', registeredYear: 2019, length: 10, lengthBand: '9-11', registrar: 'Namecheap', extension: 'com', hasHyphen: false, hasDigit: true, otherExtensions: null, tier: 'probable', timeline: [] }, insight: null },
  { domain: 'rivo.net', classification: 'unconfirmed-move', derived: { tape: 'aftermarket', probablySold: false, venue: 'Sedo', homepageState: 'site not checked', length: 4, lengthBand: '1-4', registrar: 'GoDaddy', extension: 'net', hasHyphen: true, hasDigit: false, otherExtensions: 12, tier: 'suspected', timeline: [] }, insight: null },
];
const page = () => ({
  days: [{ day: '2026-11-12', counts: { aftermarket: 2, builder: 0, noise: 0 }, probable: { aftermarket: 1, builder: 0, noise: 0 }, rows: JSON.parse(JSON.stringify(ROWS)) }],
  window: { tape: 'aftermarket', counts: { aftermarket: 673, builder: 40, noise: 9 }, probable: { aftermarket: 347, builder: 3, noise: 0 } },
  pagination: { nextCursor: null },
});
const rowOf = (html, domain) => { const at = html.indexOf(`data-domain="${domain}"`); return html.slice(at, html.indexOf('</summary>', at)); };
const facts = row => [...row.matchAll(/<span data-fact="([a-z]+)">([\s\S]*?)<\/span>/g)].map(m => [m[1], m[2].replace(/<[^>]+>/g, '')]);

test('item 2: feed links use the panel colours, not browser-default blue/underline', () => {
  assert.match(css, /\.sale-watch-day-row a, \.sale-watch-day-row a:visited \{[^}]*text-decoration: none/);
  assert.match(css, /\.sale-watch-day-row a\.sale-watch-name[^{]*\{[^}]*color: #8df0c8[^}]*font: 700 15px/);
});
