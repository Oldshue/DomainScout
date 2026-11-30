'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuery, labelOf, keywordBreakdown, createLiveSitesKeywords } = require('../server/live-sites-keywords');

test('a name is read without its extension', () => {
  assert.equal(labelOf('voiceagent.ai', 'ai'), 'voiceagent');
  assert.equal(labelOf('shop.co.uk', 'co.uk'), 'shop');
});

test('the query names an extension, and optionally a day and a size', () => {
  assert.deepEqual(parseQuery({ zone: '.AI' }), { zone: 'ai', day: null, limit: 30 });
  assert.deepEqual(parseQuery({ zone: 'ai', day: '2026-11-29', limit: '5' }), { zone: 'ai', day: '2026-11-29', limit: 5 });
  assert.deepEqual(parseQuery({ zone: 'ai', day: 'today' }), { zone: 'ai', day: null, limit: 30 });
  for (const bad of [{}, { zone: 'a b' }, { zone: 'ai', day: 'yesterday' }, { zone: 'ai', limit: '0' }, { zone: 'ai', limit: '999' }]) {
    assert.throws(() => parseQuery(bad), error => error.statusCode === 400);
  }
});

test('words are counted once per site, with examples', () => {
  const out = keywordBreakdown([
    { domain: 'voiceagent.ai', title: 'Voice agents for clinics', description: 'Voice agents answer calls' },
    { domain: 'agentdesk.ai', title: 'Agent desk', description: null },
    { domain: 'clinicvoice.ai', title: 'Voice agents for clinics', description: null },
    { domain: 'zxqv.ai', title: 'Zxqv', description: null },
  ], { zone: 'ai', limit: 10 });
  assert.equal(out.sites, 4);
  assert.equal(out.coinedNames, 1);
  const names = Object.fromEntries(out.wordsInNames.map(w => [w.word, w.sites]));
  assert.equal(names.agent, 2);
  assert.equal(names.voice, 2);
  assert.deepEqual(out.wordsInNames.find(w => w.word === 'voice').examples, ['voiceagent.ai', 'clinicvoice.ai']);
  // "voice" appears twice on the first page and still counts one site.
  assert.equal(out.wordsOnPages.find(w => w.word === 'voice').sites, 2);
  assert.ok(out.phrasesOnPages.some(w => w.word === 'voice agents' && w.sites === 2));
  // A word only one site uses on its page is not a pattern.
  assert.ok(!out.wordsOnPages.some(w => w.word === 'desk'));
});

test('the whole day is read across pages, the newest day by default, and the answer is kept', async () => {
  const row = (domain, day) => ({ domain, day, title: 'A page', description: null });
  const pages = {
    first: { items: [row('alphaagent.ai', '2026-11-29'), row('betaagent.ai', '2026-11-29')], nextCursor: 'second' },
    second: { items: [row('gammaagent.ai', '2026-11-29'), row('oldagent.ai', '2026-11-28')], nextCursor: 'third' },
    third: { items: [row('olderagent.ai', '2026-11-27')], nextCursor: null },
  };
  const asked = [];
  let clock = 1000;
  const keywords = createLiveSitesKeywords({
    feed: { query: async q => { asked.push(q.cursor || 'first'); return pages[q.cursor || 'first']; } },
    now: () => clock,
  });
  const out = await keywords.query({ zone: 'ai' });
  assert.equal(out.day, '2026-11-29');
  assert.equal(out.sites, 3);
  assert.equal(out.complete, true);
  assert.equal(out.wordsInNames[0].word, 'agent');
  assert.equal(out.wordsInNames[0].sites, 3);
  assert.deepEqual(asked, ['first', 'second']);
  await keywords.query({ zone: 'ai' });
  assert.equal(asked.length, 2);
  clock += 6 * 60_000;
  await keywords.query({ zone: 'ai' });
  assert.equal(asked.length, 4);
  const earlier = await keywords.query({ zone: 'ai', day: '2026-11-28' });
  assert.equal(earlier.sites, 1);
});

test('a named day further back than the pages reach is refused, never answered as zero sites', async () => {
  const row = (domain, day) => ({ domain, day, title: 'A page', description: null });
  let n = 0;
  const keywords = createLiveSitesKeywords({
    feed: { query: async () => ({ items: [row(`site${n}.com`, '2026-11-29')], nextCursor: `c${++n}` }) },
  });
  await assert.rejects(keywords.query({ zone: 'com', day: '2026-11-25' }), error => {
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /oldest day read was 2026-11-29/);
    return true;
  });
});
