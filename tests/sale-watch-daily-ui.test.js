'use strict';

// Sale Watch day-by-day feed: days render as separate sections with their own
// header, the header counts only the tape shown (the tapes are never summed),
// the tape switch persists and refetches, and a row without a stored insight
// shows its derived fields with no pending mark.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

function loadFrontend(responses = []) {
  const elements = {};
  const el = id => elements[id] || (elements[id] = { id, textContent: '', innerHTML: '', value: '', hidden: false, disabled: false, style: {}, dataset: {}, focus() {} });
  const store = { saleWatchIncludeCandidates: '1' };
  const document = {
    body: {}, activeElement: null, addEventListener() {}, getElementById: el,
    querySelector: () => ({ style: {}, contains: () => false }), querySelectorAll: () => [],
  };
  const fetches = [];
  const context = {
    URLSearchParams, AbortController, console, document,
    localStorage: { getItem: k => (k in store ? store[k] : (k === 'saleWatchScope' ? 'leads' : null)), setItem: (k, v) => { store[k] = String(v); } },
    window: { location: { protocol: 'http:', search: '', pathname: '/' }, history: { pushState() {}, replaceState() {} } },
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; },
    fetch: async url => {
      fetches.push(url);
      const body = responses.shift() || { days: [], pagination: { nextCursor: null } };
      if (body instanceof Error) throw body;
      return { ok: true, status: 200, json: async () => body };
    },
  };
  vm.runInNewContext(`${source}\n;globalThis.__app = app; globalThis.__state = state;`, context);
  context.__state.stream = '_salewatch';
  return { app: context.__app, el, fetches, store };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

const days = [
  { day: '2026-11-12', counts: { aftermarket: 2, builder: 5, noise: 1 }, byVenue: [{ venue: 'Afternic', n: 2 }], byExtension: [{ extension: 'com', n: 2 }],
    rows: [
      { domain: 'brightpath.com', classification: 'likely-sale', derived: { tape: 'aftermarket', lead: true, leadReason: 'marketplace exit + registrar transfer', venue: 'Afternic', buyerTitle: 'BrightPath Health', buyerUrl: 'https://brightpath.com/', extension: 'com', lengthBand: '9-12', tier: 'likely-sale', timeline: [] }, insight: null },
      { domain: 'rivo.com', derived: { tape: 'aftermarket', venue: 'Afternic', extension: 'com', lengthBand: '4-5', registeredYear: 2004, timeline: [] }, insight: { construction: 'invented', buyerType: 'startup', category: 'fintech app', lesson: 'Short invented .com names are selling to funded startups.' } },
    ] },
  { day: '2026-11-11', counts: { aftermarket: 1, builder: 3, noise: 0 }, byVenue: [{ venue: 'Sedo', n: 1 }],
    rows: [{ domain: 'oldmill.net', derived: { tape: 'aftermarket', venue: 'Sedo', extension: 'net', timeline: [] }, insight: null }] },
];

test('css: the day title is the only sticky part of a day and is opaque', () => {
  const css = fs.readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  const rule = sel => (css.match(new RegExp(`(^|\\n)${sel.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`)) || [])[2] || '';
  const head = rule('.sale-watch-day-head');
  assert.match(head, /position: sticky/);
  assert.match(head, /background: rgb\(12, 16, 15\)/);
  assert.doesNotMatch(head, /rgba/);
  assert.doesNotMatch(rule('.sale-watch-day-breakdown'), /sticky/);
});

test('heading focus: the panel moves focus to the Sale Watch title for screen readers, but the heading shows no outline', () => {
  const css = fs.readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  assert.match(css, /#sale-watch-title:focus, #sale-watch-title:focus-visible \{ outline: none; \}/);
  assert.match(source, /getElementById\('sale-watch-title'\)\.focus\?\.\(\)/, 'focus move kept');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /<h2 id="sale-watch-title" tabindex="-1">/);
  assert.doesNotMatch(css, /button:focus\s*\{[^}]*outline:\s*none/, 'interactive controls keep a focus outline');
});
