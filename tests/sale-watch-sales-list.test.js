'use strict';

// Sale Watch is one list of sold and probably sold names: a search box that
// takes several words at once, a 30/90-day period, one "Include leads"
// option, and a table that sorts by name, length or date. Nothing else is on
// the page.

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
const sold = (domain, day, extra = {}) => ({ domain, day, verdict: 'sold', classification: 'likely-sale', dest: 'GoDaddy default', source: 'assessment', ...extra });
const page = (rows, extra = {}) => {
  const days = [...new Set(rows.map(r => r.day))].map(day => ({ day, rows: rows.filter(r => r.day === day) }));
  return { days, window: { totals: { sold: 47654, lead: 12341 } }, pagination: { nextCursor: null }, ...extra };
};
const names = out => [...out.matchAll(/class="sale-watch-name"[^>]*>([^<]+)</g)].map(m => m[1]);

test('the page opens on sold and probably sold names of the past 90 days, newest first', async () => {
  const { app, fetches, el, windowButtons } = loadFrontend({ respond: () => page([sold('alpha.com', '2026-11-29'), sold('beta.ai', '2026-11-28', { classification: 'transferred-and-built', dest: null })], { pagination: { nextCursor: 'c2' } }) });
  await app.loadSaleWatchSales();
  await flush();
  assert.equal(fetches.length, 1);
  assert.match(fetches[0], /\/api\/sale-watch\/daily\?scope=ledger&window=90&verdict=sold&q=&cursor=$/);
  const out = el('sale-watch-daily').innerHTML;
  assert.deepEqual(names(out), ['alpha.com', 'beta.ai']);
  assert.match(out, /Left the market and stayed off it · now at GoDaddy default/);
  assert.match(out, /Changed registrar and launched a site</);
  assert.match(out, /title="2026-11-29">Nov 29</);
  assert.equal(el('sale-watch-subtitle').textContent, '47,654 names sold or probably sold, past 90 days, newest first');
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
  assert.equal(el('sale-watch-subtitle').textContent, '4 names sold or probably sold with “inference” or “compute”, past 90 days (inference 2 · compute 3)');
  // Every match is loaded, so the list sorts.
  assert.match(out, /class="sale-watch-sort" data-sort="day" aria-pressed="true"[^>]*>Date ↓</);
  app.sortSaleWatch('length');
  out = el('sale-watch-daily').innerHTML;
  assert.deepEqual(names(out), ['computefi.pro', 'gpucompute.io', 'highinference.com', 'inferencecompute.com']);
  app.sortSaleWatch('name');
  app.sortSaleWatch('name');
  assert.deepEqual(names(el('sale-watch-daily').innerHTML), ['inferencecompute.com', 'highinference.com', 'gpucompute.io', 'computefi.pro']);
});

test('the period and the leads option refetch, persist, and leads are marked', async () => {
  const { app, fetches, el, store } = loadFrontend({ respond: () => page([sold('alpha.com', '2026-11-29'), sold('maybe.com', '2026-11-28', { verdict: 'lead', classification: 'seller-departure' })]) });
  app.setSaleWatchWindow(30);
  await flush();
  assert.equal(store.saleWatchWindow, '30');
  assert.match(fetches.at(-1), /window=30&verdict=sold&q=/);
  app.toggleSaleWatchLeads();
  await flush();
  assert.equal(store.saleWatchWithLeads, '1');
  assert.match(fetches.at(-1), /window=30&verdict=sold%2Clead&q=/);
  assert.match(el('sale-watch-daily').innerHTML, /maybe\.com<\/a> <em class="sale-watch-lead-tag">lead<\/em>/);
  assert.equal(el('sale-watch-leads').checked, true);
  assert.equal(el('sale-watch-subtitle').textContent, '59,995 names sold, probably sold or a lead, past 30 days, newest first');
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
  assert.match(el('sale-watch-daily').innerHTML, /&lt;img src=x&gt;\.com/);
  const empty = loadFrontend({ respond: () => page([], { search: { matchCounts: { sold: 0, lead: 0 } } }) });
  empty.app._saleWatchQuery = 'zzzz';
  empty.store.saleWatchWindow = '30';
  await empty.app.loadSaleWatchSales();
  await flush();
  assert.match(empty.el('sale-watch-daily').innerHTML, /No name with “zzzz” sold or probably sold in the past 30 days\. Try 90 days\./);
});

test('the page has a search box, two periods and one option, and nothing from the old page', () => {
  const start = html.indexOf('<section id="sale-watch-panel"');
  const panel = html.slice(start, html.indexOf('</section>', start));
  assert.equal((panel.match(/<button/g) || []).length, 2, 'the two period buttons');
  assert.equal((panel.match(/<input/g) || []).length, 2, 'the search box and the leads option');
  assert.match(panel, /id="sale-watch-search"[^>]*placeholder="Words in the name, e\.g\. inference compute"/);
  assert.match(panel, /data-sale-watch-window="30"[\s\S]*data-sale-watch-window="90"/);
  assert.match(panel, /id="sale-watch-leads"[^>]*onchange="app\.toggleSaleWatchLeads\(\)"> Include leads/);
  for (const gone of ['sale-watch-scope', 'sale-watch-tape', 'sale-watch-verdicts', 'sale-watch-probable-only', 'sale-watch-active-filters', 'Ledger', 'Registrar-parking']) assert.doesNotMatch(panel, new RegExp(gone));
  for (const gone of ['setSaleWatchScope', 'toggleSaleWatchVerdict', 'setSaleWatchTape', 'toggleSaleWatchFilter', 'renderSaleWatchDaily', 'sale-watch/trend']) assert.doesNotMatch(source, new RegExp(gone));
  // Phone: the row is two lines, name and date on the first.
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*\.sale-watch-ledger-row\.sale-watch-sale \{ grid-template-columns: minmax\(0, 1fr\) auto;/);
});
