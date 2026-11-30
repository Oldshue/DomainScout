'use strict';

// Sale Watch search relevance on the snapshot path: name word (segment or,
// for longer terms, label prefix/suffix) first, then theme, site title, site
// text; every row labelled; short terms (3 characters or fewer) match whole
// words only; the page counts matches by name versus by site.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ins = require('../server/sale-watch-insights');

const row = (domain, words, hp = {}, rank = 0) => ({ domain, reportDate: '2026-11-12', classification: 'likely-sale', evidenceRank: rank,
  discovery: { homepage: hp }, derived: { tape: 'aftermarket', sold: true, soldReason: 'registrar transfer', words, wordPairs: [], invented: false } });
const snapshot = rows => ({ schema: ins.SNAPSHOT_SCHEMA, status: 'ready', generatedAt: '2026-11-12T12:00:00Z', from: '2026-10-30', to: '2026-11-12', rows });
const serve = (s, q) => ins.serveDailyFromSnapshot(s, { from: s.from, to: s.to, tape: 'aftermarket', q });
const flat = page => page.days.flatMap(d => d.rows).map(r => [r.domain, r.matchedOn]);

test('short term "ai": whole name segments and whole site words only, never inside a longer word', () => {
  const s = snapshot([
    row('chairshop.com', ['chair', 'shop'], { title: 'Chairs for sale', textSample: 'We sell chairs and repairs' }),
    row('oakdesk.com', ['oak', 'desk'], { textSample: 'built with ai tools' }, 0),
    row('getai.com', ['get', 'ai'], {}, 5),
    row('plainsail.com', ['plain', 'sail'], { textSample: 'sailing trips' }),
  ]);
  const page = serve(s, 'ai');
  assert.deepEqual(flat(page), [['getai.com', 'name'], ['oakdesk.com', 'site text']], 'name match ranks first even with a weaker evidence rank');
  assert.deepEqual(page.matchCounts, { name: 1, site: 1, siteTitle: 0, siteDescription: 0, siteText: 1, literal: 2, related: 0, matchMode: 'whole word' });
});

test('longer term: whole word in the label or its segments, then site title, then site text; never inside a longer word', () => {
  const s = snapshot([
    row('otherco.com', ['other', 'co'], { textSample: 'my notes, organised' }),
    row('bluedesk.com', ['blue', 'desk'], { title: 'Blue Notes app' }),
    row('notesy.com', [], {}),
    row('quicknotes.io', ['quick', 'notes'], {}),
    row('denoted.com', ['de', 'noted'], { textSample: 'denotes things' }),
  ]);
  const page = serve(s, 'notes');
  assert.deepEqual(flat(page), [['quicknotes.io', 'name'], ['bluedesk.com', 'site title'], ['otherco.com', 'site text']]);
  assert.deepEqual(page.matchCounts, { name: 1, site: 2, siteTitle: 1, siteDescription: 0, siteText: 1, literal: 3, related: 0, matchMode: 'whole word' });
  assert.equal(serve(s, '').matchCounts, undefined, 'no counts without a search');
  assert.equal(s.rows[0].matchedOn, undefined, 'snapshot rows are never mutated');
});
