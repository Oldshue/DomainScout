'use strict';

// Sale Watch is one list of names that sold: a search box that takes several
// words at once, a 30/90-day period, and a table that sorts by name, seller or
// date. Each row says what the buyer runs on the name. There is no option that adds anything that is not a sale.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');

function loadFrontend({ store = {}, respond = () => ({ days: [], pagination: { nextCursor: null } }) } = {}) {
  const elements = {};
  const el = id => elements[id] || (elements[id] = { id, textContent: '', innerHTML: '', value: '', checked: false, hidden: false, style: {}, dataset: {}, focus() {}, setAttribute(k, v) { this[k] = v; } });
  const windowButtons = [30, 90].map(w => ({ dataset: { saleWatchWindow: String(w) }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }));
  const document = {
    body: {}, activeElement: null, addEventListener() {}, getElementById: el,
    querySelector: () => ({ style: {}, contains: () => false }),
    querySelectorAll: sel => (sel === '[data-sale-watch-window]' ? windowButtons : []),
  };
  const fetches = [];
  const context = {
    URLSearchParams, AbortController, console, document,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    window: { location: { protocol: 'http:', search: '', pathname: '/' }, history: { pushState() {}, replaceState() {} } },
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; },
    fetch: async url => {
      fetches.push(url);
      const body = respond(url);
      return { ok: true, status: body && body.__status ? body.__status : 200, json: async () => body };
    },
  };
  vm.runInNewContext(`${source}\n;globalThis.__app = app; globalThis.__state = state;`, context);
  context.__state.stream = '_salewatch';
  return { app: context.__app, el, fetches, store, windowButtons };
}
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const sold = (domain, day, extra = {}) => ({ domain, day, verdict: 'sold', classification: 'acquisition-candidate', dest: 'Cloudflare', source: 'assessment', ...extra });
const page = (rows, extra = {}) => {
  const days = [...new Set(rows.map(r => r.day))].map(day => ({ day, rows: rows.filter(r => r.day === day) }));
  return { days, window: { totals: { sold: 47654, lead: 12341 } }, pagination: { nextCursor: null }, ...extra };
};
const names = out => [...out.matchAll(/class="sale-watch-name"[^>]*aria-label="([^"]+)"/g)].map(m => m[1]);

test('the page opens on names that sold in the past 90 days, newest first', async () => {
  const { app, fetches, el, windowButtons } = loadFrontend({ respond: () => page([sold('alpha.com', '2026-11-29'), sold('beta.ai', '2026-11-28', { classification: 'transferred-and-built', dest: null })], { pagination: { nextCursor: 'c2' } }) });
  await app.loadSaleWatchSales();
  await flush();
  assert.equal(fetches.length, 1);
  assert.match(fetches[0], /\/api\/sale-watch\/daily\?scope=ledger&window=90&verdict=sold&q=&cursor=$/);
  const out = el('sale-watch-daily').innerHTML;
  assert.deepEqual(names(out), ['alpha.com', 'beta.ai']);
  assert.match(out, /Left its seller and runs a site · now at Cloudflare/);
  assert.match(out, /Left its seller, changed registrar and runs a site"/);
});

test('a row names the marketplace the name left when it is known', async () => {
  const { app, el } = loadFrontend({ respond: () => page([sold('gamma.com', '2026-11-29', { classification: 'likely-sale', origin: 'Afternic' }), sold('delta.com', '2026-11-29', { origin: 'Atom' }), sold('eps.com', '2026-11-29', { classification: 'listing-closed', origin: 'Afternic', dest: null })]) });
  await app.loadSaleWatchSales();
  await flush();
  const out = el('sale-watch-daily').innerHTML;
  assert.match(out, /Left Afternic and is no longer for sale · now at Cloudflare/);
  assert.match(out, /Left Atom and runs a site · now at Cloudflare/);
  assert.match(out, /Listing closed at Afternic, registry record changed"/);
  assert.match(out, /class="sale-watch-sale-from"[^>]*>Afternic</);
  assert.match(out, /No site yet · on Cloudflare/);
  assert.match(out, /Listing closed, not moved yet/);
});

test('a row says what the buyer runs, and the searched word is dimmed in the name', async () => {
  const rows = [sold('coffeerobotics.com', '2026-11-19', { origin: 'Atom', site: 'Coffee <b>Robots</b>', siteUrl: 'https://coffeerobotics.com/' }), sold('roboticslane.com', '2026-11-18', { site: 'Lane', siteUrl: 'javascript:alert(1)//"' })];
  const { app, el } = loadFrontend({ respond: () => page(rows, { search: { matchCounts: { sold: 2 }, capped: false } }) });
  app._saleWatchQuery = 'robotics';
  await app.loadSaleWatchSales();
  await flush();
  const out = el('sale-watch-daily').innerHTML;
  assert.match(out, /<a class="sale-watch-site" href="https:\/\/coffeerobotics\.com\/"[^>]*>Coffee &lt;b&gt;Robots&lt;\/b&gt;<\/a>/);
  assert.match(out, />coffee<span class="sale-watch-word">robotics<\/span><span class="sale-watch-ext">\.com<\/span>/);
  assert.match(out, /><span class="sale-watch-word">robotics<\/span>lane<span class="sale-watch-ext">\.com<\/span>/);
  assert.doesNotMatch(out, /<b>Robots/);
  assert.doesNotMatch(out, /javascript:/);
  assert.match(out, /<span class="sale-watch-site">Lane<\/span>/);
  app.sortSaleWatch('from');
  assert.deepEqual(names(el('sale-watch-daily').innerHTML), ['coffeerobotics.com', 'roboticslane.com']);
});

test('the page opens: date and subtitle', async () => {
  const { app, el, windowButtons } = loadFrontend({ respond: () => page([sold('alpha.com', '2026-11-29'), sold('beta.ai', '2026-11-28', { classification: 'transferred-and-built', dest: null })], { pagination: { nextCursor: 'c2' } }) });
  await app.loadSaleWatchSales();
  await flush();
  const out = el('sale-watch-daily').innerHTML;
  assert.match(out, /title="2026-11-29">Nov 29</);
  assert.equal(el('sale-watch-subtitle').textContent, '47,654 names sold, past 90 days, newest first');
  assert.equal(windowButtons[1].attrs['aria-pressed'], 'true');
  // More pages remain, so the list is the newest-first tape: no sort buttons.
  assert.doesNotMatch(out, /class="sale-watch-sort"/);
});

test('several words are searched at once: a name with any of them is listed, once', async () => {
  const byWord = {
    inference: page([sold('highinference.com', '2026-11-13'), sold('inferencecompute.com', '2026-11-09')], { search: { matchCounts: { sold: 2, lead: 0 }, capped: false } }),
    compute: page([sold('computefi.pro', '2026-11-15'), sold('inferencecompute.com', '2026-11-09'), sold('gpucompute.io', '2026-11-01')], { search: { matchCounts: { sold: 3, lead: 1 }, capped: false } }),
  };
  const { app, fetches, el } = loadFrontend({ respond: url => byWord[new URL(url, 'http://x').searchParams.get('q')] || page([]) });
  app._saleWatchQuery = 'inference, compute';
  await app.loadSaleWatchSales();
  await flush();
  assert.deepEqual(fetches.map(u => new URL(u, 'http://x').searchParams.get('q')).sort(), ['compute', 'inference']);
  let out = el('sale-watch-daily').innerHTML;
  assert.deepEqual(names(out), ['computefi.pro', 'highinference.com', 'inferencecompute.com', 'gpucompute.io'], 'newest first, the shared name once');
  assert.equal(el('sale-watch-subtitle').textContent, '4 names sold with “inference” or “compute”, past 90 days (inference 2 · compute 3)');
  // Every match is loaded, so the list sorts.
  assert.match(out, /class="sale-watch-sort" data-sort="day" aria-pressed="true"[^>]*>Sold ↓</);
    app.sortSaleWatch('name');
  app.sortSaleWatch('name');
  assert.deepEqual(names(el('sale-watch-daily').innerHTML), ['inferencecompute.com', 'highinference.com', 'gpucompute.io', 'computefi.pro']);
});

test('the period refetches and persists; the request is always for sold names only', async () => {
  const { app, fetches, el, store } = loadFrontend({ respond: () => page([sold('alpha.com', '2026-11-29')]) });
  app.setSaleWatchWindow(30);
  await flush();
  assert.equal(store.saleWatchWindow, '30');
  assert.match(fetches.at(-1), /window=30&verdict=sold&q=/);
  assert.equal(el('sale-watch-subtitle').textContent, '47,654 names sold, past 30 days, newest first');
  for (const url of fetches) assert.match(url, /[?&]verdict=sold&/);
});

test('names are escaped, an empty search says so, and a ledger still being built is retried', async () => {
  let pending = true;
  const { app, el } = loadFrontend({ respond: () => (pending ? { __status: 503, status: 'pending', retryAfterMs: 2000 } : page([sold('<img src=x>.com', '2026-11-29')])) });
  await app.loadSaleWatchSales();
  await flush();
  assert.equal(el('sale-watch-status').textContent, 'Sale Watch is being built, retrying…');
  pending = false;
  await app.loadSaleWatchSales();
  await flush();
  assert.doesNotMatch(el('sale-watch-daily').innerHTML, /<img src=x>/);
  assert.match(el('sale-watch-daily').innerHTML, /&lt;img src=x&gt;/);
  const empty = loadFrontend({ respond: () => page([], { search: { matchCounts: { sold: 0, lead: 0 } } }) });
  empty.app._saleWatchQuery = 'zzzz';
  empty.store.saleWatchWindow = '30';
  await empty.app.loadSaleWatchSales();
  await flush();
  assert.match(empty.el('sale-watch-daily').innerHTML, /No name with “zzzz” sold in the past 30 days\. Try 90 days\./);
});

test('the page has a search box and two periods; no option adds leads or unconfirmed names', () => {
  const start = html.indexOf('<section id="sale-watch-panel"');
  const panel = html.slice(start, html.indexOf('</section>', start));
  assert.equal((panel.match(/<button[^>]*data-sale-watch-window=/g) || []).length, 2, 'the two period buttons');
  assert.equal((panel.match(/<input/g) || []).length, 1, 'the search box');
  assert.match(panel, /id="sale-watch-search"[^>]*placeholder="Words in the name, e\.g\. inference compute"/);
  assert.match(panel, /data-sale-watch-window="30"[\s\S]*data-sale-watch-window="90"/);
  assert.doesNotMatch(panel, /lead|unconfirmed|probabl/i);
  assert.doesNotMatch(source.slice(source.indexOf('\n  showSaleWatchPanel() {'), source.indexOf('\n  _saleWatchEvidenceHtml(row) {')), /sold,lead|unknown|WithLeads/);
  for (const gone of ['sale-watch-scope', 'sale-watch-tape', 'sale-watch-verdicts', 'sale-watch-probable-only', 'sale-watch-active-filters', 'Ledger', 'Registrar-parking']) assert.doesNotMatch(panel, new RegExp(gone));
  for (const gone of ['setSaleWatchScope', 'toggleSaleWatchVerdict', 'setSaleWatchTape', 'toggleSaleWatchFilter', 'renderSaleWatchDaily', 'sale-watch/trend']) assert.doesNotMatch(source, new RegExp(gone));
  // Phone: the row is two lines, name and date on the first.
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*\.sale-watch-ledger-row\.sale-watch-sale \{ grid-template-columns: minmax\(0, 1fr\) auto;/);
});

test('names not yet re-judged under the current rule are held back, and the count never includes them', async () => {
  const byWord = { inference: page([sold('highinference.com', '2026-11-13')], { heldForRules: 18, search: { matchCounts: { sold: 19 }, capped: false } }) };
  const { app, el } = loadFrontend({ respond: url => byWord[new URL(url, 'http://x').searchParams.get('q')] || page([sold('alpha.com', '2026-11-29')], { heldForRules: 40 }) });
  await app.loadSaleWatchSales();
  await flush();
  assert.equal(el('sale-watch-subtitle').textContent, 'Names sold, past 90 days, newest first', 'no total while names are held');
  assert.match(el('sale-watch-daily').innerHTML, /id="sale-watch-held">40 older names are being re-checked against the current sale rule/);
  app._saleWatchQuery = 'inference';
  app._saleWatchSales = null;
  await app.loadSaleWatchSales();
  await flush();
  assert.equal(el('sale-watch-subtitle').textContent, '1 name sold with “inference”, past 90 days');
  assert.deepEqual(names(el('sale-watch-daily').innerHTML), ['highinference.com']);
});

test('a whole name typed with its extension is searched as typed', async () => {
  const { app, fetches, el } = loadFrontend({ respond: () => page([sold('pay018.com', '2026-11-29')]) });
  el('sale-watch-search').value = 'pay018.com';
  app._saleWatchQuery = 'pay018.com';
  await app.loadSaleWatchSales();
  await flush();
  assert.ok(fetches.some(u => /[?&]q=pay018\.com(&|$)/.test(u)), fetches.join(' '));
});
