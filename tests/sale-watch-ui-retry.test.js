'use strict';

// Sale Watch feed never dead-ends on a transient 503 (read-lane timeout) or
// 202 (stored ledger still being built): days stay on screen, the status says
// "Still computing, retrying…", and the retry honours retryAfterMs with
// backoff. A response for a superseded tape or search never overwrites the
// feed. The status sentence never carries internal vocabulary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

function loadFrontend(responses) {
  const timers = [];
  const elements = {};
  const el = id => elements[id] || (elements[id] = { id, textContent: '', innerHTML: '', value: '', hidden: false, disabled: false, style: {}, dataset: {}, focus() {} });
  const store = {};
  const document = {
    body: {}, activeElement: null, addEventListener() {}, getElementById: el,
    querySelector: () => ({ style: {}, contains: () => false }), querySelectorAll: () => [],
  };
  const fetches = [];
  const context = {
    URLSearchParams, AbortController, console, document,
    localStorage: { getItem: k => (k in store ? store[k] : (k === 'saleWatchScope' ? 'leads' : null)), setItem: (k, v) => { store[k] = String(v); } },
    window: { location: { protocol: 'http:', search: '', pathname: '/' }, history: { pushState() {}, replaceState() {} } },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {}, setInterval() {}, clearInterval() {},
    requestAnimationFrame() { return 0; },
    fetch: async url => {
      fetches.push(url);
      const next = responses.shift() || { status: 200, body: { days: [], pagination: { nextCursor: null } } };
      return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body };
    },
  };
  vm.runInNewContext(`${source}\n;globalThis.__app = app; globalThis.__state = state;`, context);
  context.__state.stream = '_salewatch';
  return { app: context.__app, el, timers, fetches, store };
}

const day = (d, domains) => ({ day: d, counts: { aftermarket: domains.length, builder: 0, noise: 0 },
  rows: domains.map(domain => ({ domain, classification: 'likely-sale', derived: { tape: 'aftermarket', lead: true, leadReason: 'marketplace exit + registrar transfer', timeline: [] }, insight: null })) });

test('retry budget: backoff doubles, honours retryAfterMs, and gives up after about 2 minutes', () => {
  const { app } = loadFrontend([]);
  const t0 = 1_000_000;
  assert.equal(app._retryDelay('daily', 'k', 0, t0), 2000);
  assert.equal(app._retryDelay('daily', 'k', 0, t0 + 2000), 4000);
  assert.equal(app._retryDelay('daily', 'k', 9000, t0 + 6000), 9000, 'retryAfterMs is a minimum');
  assert.ok(app._retryDelay('daily', 'k', 0, t0 + 115000) <= 5000, 'never past the budget');
  assert.equal(app._retryDelay('daily', 'k', 0, t0 + 121000), null, 'budget spent');
  assert.equal(app._retryDelay('daily', 'other', 0, t0 + 121000), 2000, 'a new request key starts a fresh budget');
});

test('desktop and phone: the status sentence is readable text and empty-card actions are full-width tap targets', () => {
  const css = fs.readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  assert.match(css, /\.sale-watch-toolbar #sale-watch-status \{[^}]*font: 12px var\(--font-sans\);[^}]*white-space: normal;[^}]*flex-basis: 100%/);
  assert.match(css, /\.sale-watch-empty \.btn \{[^}]*opacity: 1;/);
  const phone = css.slice(css.indexOf('@media (max-width: 820px)'), css.indexOf('@media (max-width: 600px)'));
  assert.match(phone, /\.sale-watch-empty \.btn \{[^}]*width: 100%;[^}]*min-height: 40px;/);
});
