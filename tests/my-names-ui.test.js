'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/app.css'), 'utf8');
// The My names block ends where the next panel's styles begin.
const myCssStart = css.indexOf('My names: new extensions');
const myCssEnd = css.indexOf('── Keywords panel', myCssStart);
const myCss = css.slice(myCssStart, myCssEnd === -1 ? undefined : myCssEnd);

test('My names is a stream tab with its own tool panel', () => {
  assert.match(html, /data-stream="_mynames" onclick="app\.setStream\('_mynames'\)"[^>]*>\s*(?:<span class="tab-icon"[^>]*>)?◎(?:<\/span>)? My names/);
  assert.match(html, /<section id="my-names-panel"[^>]*style="display:none"/);
  for (const id of ['my-names-rollup', 'my-names-feed', 'my-names-window', 'my-names-ext', 'my-names-search', 'my-names-input', 'my-names-save']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.ok(html.indexOf('id="my-names-rollup"') < html.indexOf('id="my-names-feed"'), 'rollup must lead the feed');
  assert.match(app, /_toolPanels: \[[^\]]*'_mynames'/);
  assert.match(app, /getElementById\('my-names-panel'\)\.style\.display = 'none'/);
  assert.match(app, /if \(stream === '_mynames'\)/);
});

test('My names reads the owner-names API and saves by bulk replace', () => {
  assert.ok(app.includes("'/api/owner-names/matches?'"));
  assert.ok(app.includes("'/api/owner-names/rollup?'"));
  assert.match(app, /'\/api\/owner-names', \{ method: 'PUT', headers: \{ 'content-type': 'text\/plain' \}/);
});

test('My names links out safely and shows an empty state with a paste-in path', () => {
  assert.match(app, /target="_blank" rel="noopener noreferrer"/);
  assert.match(app, /esc\(item\.domain\)/);
  assert.match(app, /esc\(ext\.url\)/);
  assert.match(app, /No names yet\. Paste your \.com and \.ai names/);
  assert.match(app, /app\.toggleMyNamesEditor\(true\)/);
});

test('My names CSS uses existing palette and phone-safe tap targets', () => {
  assert.ok(myCss.length > 100, 'My names CSS block present');
  assert.doesNotMatch(myCss, /#[0-9a-fA-F]{3,8}\b/, 'no new hex colors');
  assert.doesNotMatch(myCss, /rgba?\(/, 'no new rgb colors');
  assert.match(myCss, /\.my-names-domain \{[^}]*min-height: 44px/);
  assert.match(myCss, /\.my-names-exts a \{[^}]*min-height: 44px; min-width: 44px/);
  assert.match(myCss, /\.my-names-toolbar input, \.my-names-toolbar select, \.my-names-toolbar \.btn \{ min-height: 44px/);
  assert.match(myCss, /@media \(max-width: 600px\)/);
  assert.doesNotMatch(myCss, /(?<![-\w])width:\s*\d{3,}px/, 'no fixed wide widths');
  assert.match(myCss, /overflow-wrap: anywhere/);
});

test('My names window select matches the 44px phone tap target and look of the text inputs', () => {
  assert.match(myCss, /\.my-names-toolbar select \{[^}]*appearance: none/, 'select must drop native UA chrome shrinking it');
  assert.match(myCss, /\.my-names-toolbar select \{[^}]*-webkit-appearance: none/, 'WebKit needs the prefixed property too');
  assert.match(myCss, /\.my-names-toolbar select \{[^}]*height: 44px/, 'select must be forced to the same 44px height as the inputs above it');
});

test('My names heading does not show a focus outline when it receives programmatic focus on tab open', () => {
  assert.match(app, /getElementById\('my-names-title'\)\.focus\?\.\(\)/, 'tab open still moves focus to the heading for a11y');
  assert.match(myCss, /#my-names-title:focus \{ outline: none; \}/, 'the programmatically focused heading must not show a visible outline');
  assert.doesNotMatch(myCss, /\.filter-input:focus\s*\{\s*\}/, 'keyboard focus styling on real controls must remain untouched');
  assert.ok(css.includes('.filter-input:focus { border-color: var(--accent); }'), 'real controls keep their visible keyboard focus style');
});
