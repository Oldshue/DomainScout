'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
const radar = fs.readFileSync(path.join(__dirname, '../public/js/portfolio-radar.js'), 'utf8');
const navigation = fs.readFileSync(path.join(__dirname, '../public/js/navigation-history.js'), 'utf8');

test('results table exposes a numeric Bids column and non-auction rows show N/A', () => {
  assert.match(html, /onclick="app\.sort\('bid_count'\)">Bids/);
  assert.match(app, /id="bids-\$\{d\.id\}"/);
  assert.match(app, /stream\.endsWith\('-auction'\)/);
  assert.match(app, /Bids do not apply to this stream/);
});

test('tool navigation replaces stale auction params when opening Keywords or Radar', () => {
  assert.match(navigation, /app\._toolPanels\.includes\(state\.stream\)\?new URLSearchParams\(\)/);
  assert.match(radar, /app\.navigation\?\.record\('\?stream=_radar'\)/);
  assert.match(html, /data-stream="_keywords"/);
  assert.match(html, /data-stream="_radar"/);
});

test('Radar UI calls the unified endpoint and displays coverage and transparent components', () => {
  assert.match(radar, /fetch\(`\/api\/portfolio-radar\?\$\{query\(\)\}`\)/);
  assert.match(radar, /partial coverage/);
  assert.match(radar, /live sibling sites are neutral/);
  assert.match(html, /id="radar-coverage"/);
  assert.match(html, /id="radar-body"/);
});
