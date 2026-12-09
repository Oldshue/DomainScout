'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const keywords = require('../server/emergent-keywords');

const dictionary = new Set(['harbor', 'lantern', 'garden', 'studio', 'market', 'river', 'sport', 'transport', 'transportation', 'voice', 'invoice', 'invoices', 'cloud', 'paper', 'north', 'south', 'house', 'light', 'stone', 'water', 'field', 'forest', 'copper', 'silver', 'maple', 'cedar', 'orchard', 'meadow', 'bridge', 'summit']);
const FILLER = ['garden', 'studio', 'market', 'river', 'cloud', 'paper', 'north', 'south', 'house', 'light', 'stone', 'water', 'field', 'forest', 'copper', 'silver', 'maple', 'cedar', 'orchard', 'meadow', 'bridge', 'summit'];

function addDays(day, offset) { return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10); }

/** A steady background of two-word names, different every day, so shares are comparable across days. */
function backgroundRows(dayIndex) {
  const rows = [];
  for (let i = 0; i < FILLER.length; i++) {
    const partner = FILLER[(i + 1 + (dayIndex % (FILLER.length - 1))) % FILLER.length];
    rows.push([`${FILLER[i]}${partner}`, i % 3 === 0 ? 'net' : 'com']);
  }
  return rows;
}

async function writeUniverse(rowsForDay, dayCount = 12, lastDay = '2026-12-07') {
  const universeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emergent-keywords-'));
  const old = new Date(Date.now() - 3_600_000);
  for (let index = 0; index < dayCount; index++) {
    const day = addDays(lastDay, index - (dayCount - 1));
    const rows = [...backgroundRows(index), ...rowsForDay(index, dayCount)];
    const file = path.join(universeDir, day, 'tape', 'adds.tsv');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, rows.map(([label, zone]) => `${label}\t${zone}\t${addDays(day, -1)}`).join('\n') + '\n');
    await fs.utimes(file, old, old);
  }
  return universeDir;
}

test('letters that spell a word inside something else are not that word', () => {
  const words = new Set(['robotics', 'quantum', 'harbor', 'wart', 'dians']);
  // One leftover run (a brand element) keeps the word; two or more do not.
  assert.ok(keywords.termsOfLabel('aldrenrobotics', words).words.has('robotics'));
  assert.ok(keywords.termsOfLabel('quantumharbor', words).words.has('quantum'));
  assert.ok(!keywords.termsOfLabel('zhuangdianshijie', words).words.has('dians'));
  assert.ok(!keywords.termsOfLabel('qidiansj', words).words.has('dians'));
  assert.equal(keywords.labelUsesTerm('qidiansj', 'dians', 'word', words), false);
  assert.equal(keywords.labelUsesTerm('aldrenrobotics', 'robotics', 'word', words), true);
});

test('a keyword counts only where the name uses it as a word', () => {
  assert.deepEqual([...keywords.termsOfLabel('harborlantern', dictionary).words].sort(), ['harbor', 'lantern']);
  assert.deepEqual([...keywords.termsOfLabel('harborlantern', dictionary).phrases], ['harborlantern']);
  assert.equal(keywords.termsOfLabel('transportation', dictionary).words.has('sport'), false);
  assert.equal(keywords.termsOfLabel('myinvoices', dictionary).words.has('voice'), false);
  assert.equal(keywords.labelUsesTerm('sportharbor', 'sport', 'word', dictionary), true);
  assert.equal(keywords.labelUsesTerm('transportharbor', 'sport', 'word', dictionary), false);
  // Letters no word covers are kept as a coined term.
  assert.deepEqual([...keywords.termsOfLabel('zyvraharbor', dictionary).coins], ['zyvra']);
  // Hyphens and digits separate parts.
  assert.deepEqual([...keywords.termsOfLabel('harbor-24-lantern', dictionary).words].sort(), ['harbor', 'lantern']);
});

test('day index counts names once, leaves out no-signal extensions, and collapses numbered batches into one shape', () => {
  const index = keywords.indexDayText([
    'harborstudio\tcom', 'harborstudio\tnet', 'harbormarket\tio',
    'harbor1\tcom', 'harbor2\tcom', 'harbor3\tcom',
    'harborriver\txyz', 'harborcloud\tshop', 'harborpaper\tinfo',
    'xn--harbor-abc\tcom',
  ].join('\n') + '\n', dictionary);
  assert.equal(index.total, 5);
  assert.equal(index.totalCom, 4);
  const [names, comNames, shapes, comShapes, ...examples] = index.words.harbor;
  assert.deepEqual([names, comNames], [5, 4]);
  // harbor1, harbor2, harbor3 are one shape.
  assert.deepEqual([shapes, comShapes], [3, 2]);
  assert.equal(examples.length, 2);
  assert.ok(examples.every(example => example.endsWith('.com')));
  assert.equal(index.words.river, undefined);
});

test('one registrant\'s batch counts as one use: same construction around the term, at the start or at the end', () => {
  const cities = ['dallas', 'denver', 'austin', 'boston', 'tucson', 'fresno'];
  const index = keywords.indexDayText([
    ...cities.map(city => `harborlawyers${city}\tcom`),      // fixed start, varying end
    ...cities.map(city => `${city}lanternrepairs\tcom`),     // varying start, fixed end
    ...FILLER.slice(0, 6).map(word => `${word}summit\tcom`), // six different names
  ].join('\n') + '\n', new Set([...dictionary, 'lawyers', 'repairs', ...cities]));
  assert.deepEqual(index.words.harbor.slice(0, 4), [6, 6, 1, 1]);
  assert.deepEqual(index.words.lantern.slice(0, 4), [6, 6, 1, 1]);
  assert.deepEqual(index.words.summit.slice(0, 4), [6, 6, 6, 6]);
});

test('a single day\'s burst inside a longer window is not a rise', () => {
  const day = (name, terms) => ({ day: name, total: 1000, totalCom: 600, words: terms, phrases: {}, coins: {} });
  const days = [];
  for (let index = 0; index < 10; index++) days.push(day(`2026-11-${String(10 + index).padStart(2, '0')}`, { river: [2, 1, 2, 1, 'riverpaper.com'] }));
  days.push(day('2026-11-20', { harbor: [10, 6, 10, 6, 'harborone.com'], river: [2, 1, 2, 1] }));
  days.push(day('2026-11-21', { harbor: [12, 7, 12, 7, 'harbortwo.com'], lantern: [60, 40, 60, 40, 'lanternburst.com'], river: [2, 1, 2, 1] }));
  days.push(day('2026-11-22', { harbor: [11, 6, 11, 6, 'harborthree.com'], river: [2, 1, 2, 1] }));
  const list = keywords.rankDays(days).lists['3:all'];
  const row = term => list.rows.find(entry => entry[0] === `words\t${term}`);
  assert.equal(row('harbor')[1], 33);
  assert.equal(row('harbor')[2], 33);
  assert.ok(row('harbor')[5] > 20);
  assert.equal(row('lantern')[1], 60, 'the names are still counted');
  assert.equal(row('lantern')[2], 0, 'but one day cannot carry the window');
  assert.ok(row('lantern')[5] <= 0);
});

test('build ranks a term that rises above its usual share, and the name lookup matches the ranked count exactly', async () => {
  const universeDir = await writeUniverse((index, count) => {
    const rows = [['lanterngarden', 'com']]; // lantern: steady, one a day
    if (index >= count - 3) {
      // harbor: nothing before, then many different names on each of the last three days
      for (let i = 0; i < 6; i++) rows.push([`harbor${FILLER[(index + i) % FILLER.length]}`, i % 2 ? 'io' : 'com']);
      rows.push([`harbor${FILLER[index % FILLER.length]}`, 'xyz']);
    }
    if (index === count - 1) for (let i = 1; i <= 30; i++) rows.push([`zyvra${i}`, 'com']); // one numbered batch on one day
    return rows;
  });
  const result = await keywords.build(universeDir);
  assert.equal(result.ok, true);
  assert.equal(result.days, 12);
  assert.equal(result.built, 12);
  assert.equal((await keywords.build(universeDir)).built, 0, 'a second pass reuses every day index');

  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  const rising = await engine.list({ window: 3, scope: 'all', view: 'rising' });
  assert.equal(rising.status, 'ok');
  assert.equal(rising.latestDay, '2026-12-07');
  assert.deepEqual(rising.windowDays, ['2026-12-05', '2026-12-06', '2026-12-07']);
  assert.equal(rising.baselineDays, 9);
  assert.equal(rising.rows[0].term, 'harbor');
  assert.equal(rising.rows[0].names, 18);
  assert.equal(rising.rows[0].isNew, true);
  assert.equal(rising.rows.some(row => row.term === 'lantern'), false, 'a steady term is not rising');
  assert.equal(rising.rows[0].series.length, 12);
  assert.deepEqual(rising.rows[0].series.slice(-4), [0, 6, 6, 6]);

  const fresh = await engine.list({ window: 3, view: 'new' });
  assert.ok(fresh.rows.some(row => row.term === 'harbor'));
  // The numbered batch appears on one day only: not listed for a three-day window.
  for (const view of ['rising', 'new', 'coined']) assert.equal((await engine.list({ window: 3, view })).rows.some(row => row.term === 'zyvra'), false);
  // On its own day it is one shape, so it does not outrank real names.
  const latest = await engine.list({ window: 1, view: 'coined' });
  const batch = latest.rows.find(row => row.term === 'zyvra');
  assert.equal(batch.names, 30);
  assert.equal(batch.shapes, 1);

  const comOnly = await engine.list({ window: 3, scope: 'com', view: 'rising' });
  assert.equal(comOnly.rows.find(row => row.term === 'harbor').names, 9);
  assert.equal((await engine.list({ window: 3, q: 'harb' })).rows.every(row => row.term.includes('harb')), true);

  const detail = await engine.detail({ term: 'harbor', kind: 'word', days: 3 });
  assert.equal(detail.total, rising.rows[0].names, 'the list behind a keyword has exactly the names its count shows');
  assert.equal(detail.names.length, 18);
  assert.deepEqual(detail.days.map(day => day.names), [6, 6, 6]);
  assert.equal(detail.names[0].day, '2026-12-07');
  assert.equal(detail.names.some(name => name.extensions.includes('xyz')), false);
  const comDetail = await engine.detail({ term: 'harbor', kind: 'word', days: 3, scope: 'com' });
  assert.equal(comDetail.total, 9);
  const paged = await engine.detail({ term: 'harbor', kind: 'word', days: 3, limit: 5, offset: 5 });
  assert.deepEqual(paged.names, detail.names.slice(5, 10));

  const status = await engine.status();
  assert.equal(status.current, true);
  assert.equal(status.latestDay, '2026-12-07');
  await fs.rm(universeDir, { recursive: true, force: true });
});

test('Gaining lists an established word running above its own range, and leaves out steady words and small-count jumps', async () => {
  const universeDir = await writeUniverse((index, count) => {
    const rows = [];
    const recent = index >= count - 3;
    // harbor: three different names a day for weeks, then seven a day
    for (let i = 0; i < (recent ? 7 : 3); i++) rows.push([`harbor${FILLER[(index * 3 + i) % FILLER.length]}`, 'com']);
    // lantern: three a day throughout
    for (let i = 0; i < 3; i++) rows.push([`lantern${FILLER[(index * 5 + i) % FILLER.length]}`, 'com']);
    // pebble: one name a week before, then three a day; a big multiple on a small count
    if (recent) for (let i = 0; i < 3; i++) rows.push([`pebble${FILLER[(index + i) % FILLER.length]}`, 'com']);
    else if (index % 7 === 0) rows.push([`pebble${FILLER[index % FILLER.length]}`, 'com']);
    return rows;
  }, 26);
  assert.equal((await keywords.build(universeDir)).ok, true);
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  const gaining = await engine.list({ window: 3, scope: 'all' });
  assert.equal(gaining.view, 'gaining', 'Gaining is the default view');
  const terms = gaining.rows.map(row => row.term);
  assert.ok(terms.includes('harbor'));
  assert.ok(!terms.includes('lantern'), 'a steady word is not gaining');
  assert.ok(!terms.includes('pebble'), 'a word without steady prior use belongs to Rising, not Gaining');
  const harbor = gaining.rows.find(row => row.term === 'harbor');
  assert.equal(harbor.names, 21);
  assert.equal(harbor.daysAbove, 3);
  assert.ok(harbor.percentOver >= 60 && harbor.extra >= 7);
  const rising = await engine.list({ window: 3, scope: 'all', view: 'rising' });
  assert.ok(rising.rows.some(row => row.term === 'pebble'));
});

test('.ai only and Developed sites read the site records: parked, kit and spam sites are not developed', async () => {
  const universeDir = await writeUniverse(() => [], 20);
  const days = (await fs.readdir(universeDir)).filter(name => /^\d{4}-/.test(name)).sort();
  for (const [index, day] of days.entries()) {
    const recent = index >= days.length - 3;
    const rows = [];
    const site = (domain, zone, extra = {}) => rows.push(JSON.stringify({ domain, zone, day, class: 'built', spam: false, kit: null, title: `${domain.split('.')[0]} warehouse systems`, titleReal: true, ...extra }));
    // harbor in .ai: two built sites a day, then six; plus parked, kit and spam harbor names that are never "developed"
    for (let i = 0; i < (recent ? 10 : 2); i++) site(`harbor${FILLER[(index * 3 + i) % FILLER.length]}.ai`, 'ai');
    site(`harbor${FILLER[(index + 9) % FILLER.length]}parked.ai`, 'ai', { class: 'parked' });
    site(`harbor${FILLER[(index + 11) % FILLER.length]}kit.ai`, 'ai', { kit: { id: 'k1' } });
    site(`harbor${FILLER[(index + 13) % FILLER.length]}spam.ai`, 'ai', { spam: true });
    // a host's default page: built by class, but not a site the live feed would publish
    site(`harbor${FILLER[(index + 15) % FILLER.length]}default.ai`, 'ai', { title: 'Welcome to nginx!', titleReal: false });
    // eight sites under one title are a kit, as in the live feed, and are not developed
    for (let i = 0; i < 8; i++) site(`harborkit${i}x.com`, 'com', { title: 'Same Template Title' });
    // lantern: steady, built, in .com and .ai
    for (let i = 0; i < 2; i++) { site(`lantern${FILLER[(index * 5 + i) % FILLER.length]}.com`, 'com'); site(`lantern${FILLER[(index * 7 + i) % FILLER.length]}.ai`, 'ai'); }
    rows.push('{"domain":"cut-off'); // a line still being written
    await fs.mkdir(path.join(universeDir, day, 'sites'), { recursive: true });
    await fs.writeFile(path.join(universeDir, day, 'sites', 'ct-launches.jsonl'), rows.join('\n') + '\n');
  }
  assert.equal((await keywords.build(universeDir)).ok, true);
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });

  const ai = await engine.list({ window: 3, scope: 'ai', view: 'top' });
  assert.equal(ai.status, 'ok');
  assert.equal(ai.source, 'ai');
  const kitNames = await engine.detail({ term: 'harborkit', sites: 'built', scope: 'com', mode: 'contains', days: 30 });
  assert.equal(kitNames.total, 0, 'a title on eight sites in a day is a kit: none of them is developed');
  const harborAi = ai.rows.find(row => row.term === 'harbor');
  assert.equal(harborAi.names, 3 * (10 + 4), 'every .ai name counts toward .ai only, built or not');

  const developed = await engine.list({ window: 3, scope: 'ai', sites: 'built', view: 'top' });
  assert.equal(developed.source, 'aibuilt');
  assert.equal(developed.rows.find(row => row.term === 'harbor').names, 30, 'only built sites that are not parked, kit or spam');

  const gaining = await engine.list({ window: 3, scope: 'ai', sites: 'built' });
  assert.ok(gaining.rows.some(row => row.term === 'harbor' && row.gainingNow));
  assert.ok(!gaining.rows.some(row => row.term === 'lantern'));

  const builtCom = await engine.list({ window: 3, scope: 'com', sites: 'built', view: 'top' });
  assert.equal(builtCom.rows.find(row => row.term === 'lantern').names, 6);
  assert.ok(!builtCom.rows.some(row => row.term === 'harbor'), '.ai names are not .com names');

  const names = await engine.detail({ term: 'harbor', kind: 'word', scope: 'ai', sites: 'built', days: 3 });
  assert.equal(names.total, 30);
  assert.ok(names.names.every(name => name.extensions.join() === 'ai' && !/parked|kit|spam/.test(name.label)));
  await assert.rejects(engine.list({ scope: 'io' }), /scope must be/);
  await assert.rejects(engine.list({ sites: 'maybe' }), /sites must be/);
});

test('a word that climbed and stayed up is listed as holding, after the words gaining now', async () => {
  const universeDir = await writeUniverse((index, count) => {
    const rows = [];
    // harbor: three a day for the first half, six a day for the whole second half (climbed, then held)
    for (let i = 0; i < (index >= count - 30 ? 6 : 3); i++) rows.push([`harbor${FILLER[(index * 3 + i) % FILLER.length]}`, 'com']);
    // summit: three a day, then eight a day in the last three days (gaining now)
    for (let i = 0; i < (index >= count - 3 ? 8 : 3); i++) rows.push([`${FILLER[(index * 5 + i) % 20]}summit`, 'com']);
    // copper: three a day, except one day of forty a week ago (one big day is not a higher level)
    for (let i = 0; i < (index === count - 8 ? 20 : 3); i++) rows.push([`${FILLER[(index * 7 + i) % 20]}copper`, 'com']);
    return rows;
  }, 60);
  assert.equal((await keywords.build(universeDir)).ok, true);
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  const rows = (await engine.list({ window: 3 })).rows;
  const terms = rows.map(row => row.term);
  const harbor = rows.find(row => row.term === 'harbor');
  assert.ok(harbor && harbor.holding && !harbor.gainingNow);
  assert.ok(harbor.heldPercent >= 50);
  assert.ok(rows.find(row => row.term === 'summit').gainingNow);
  assert.ok(terms.indexOf('summit') < terms.indexOf('harbor'), 'gaining now comes before holding');
  assert.ok(!rows.some(row => row.term === 'copper' && row.holding));
});

test('a Gaining search also shows an established word that is inside its usual range', async () => {
  const universeDir = await writeUniverse(index => {
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push([`lantern${FILLER[(index * 5 + i) % FILLER.length]}`, 'com']);
    return rows;
  }, 26);
  assert.equal((await keywords.build(universeDir)).ok, true);
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  assert.ok(!(await engine.list({ window: 3 })).rows.some(row => row.term === 'lantern'));
  const found = (await engine.list({ window: 3, q: 'lantern' })).rows.find(row => row.term === 'lantern');
  assert.equal(found.gainingNow, false);
  assert.equal(found.names, 9);
});

test('search finds any term, ranked or not, and "anywhere" is separate from "as a word"', async () => {
  const universeDir = await writeUniverse((index, count) => (index === count - 1 ? [['sportharbor', 'com'], ['transportharbor', 'com'], ['passportdesk', 'net']] : []), 3);
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  const asWord = await engine.detail({ term: 'sport' });
  assert.deepEqual(asWord.names.map(name => name.label), ['sportharbor']);
  const anywhere = await engine.detail({ term: 'sport', mode: 'contains' });
  assert.deepEqual(anywhere.names.map(name => name.label).sort(), ['passportdesk', 'sportharbor', 'transportharbor']);
  await assert.rejects(engine.detail({ term: 'a' }), /at least two/);
  await assert.rejects(engine.list({ window: 5 }), /window must be/);
  await fs.rm(universeDir, { recursive: true, force: true });
});

test('a new day is picked up by the next check, and the list says so while the first build runs', async () => {
  const universeDir = await writeUniverse(() => [], 4, '2026-12-06');
  const engine = keywords.createEmergentKeywords({ universeDir, log: { error() {} } });
  const before = await engine.list({});
  assert.equal(before.status, 'building');
  assert.equal((await engine.ensureCurrent()).ok, true);
  assert.equal((await engine.list({})).latestDay, '2026-12-06');
  assert.deepEqual(await engine.ensureCurrent(), { ok: true, current: true });

  const file = path.join(universeDir, '2026-12-07', 'tape', 'adds.tsv');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'harborgarden\tcom\t2026-12-06\n');
  // A tape written moments ago may still be growing: it waits.
  assert.equal((await engine.status()).latestTapeDay, '2026-12-06');
  const old = new Date(Date.now() - 3_600_000);
  await fs.utimes(file, old, old);
  assert.equal((await engine.status()).current, false);
  const rebuilt = await engine.ensureCurrent();
  assert.equal(rebuilt.built, 1);
  assert.equal((await engine.list({})).latestDay, '2026-12-07');
  assert.equal((await engine.status()).current, true);
  await fs.rm(universeDir, { recursive: true, force: true });
});
