'use strict';

// Site watch: the daily list of every registered name containing a watched
// keyword (written by the universe summary build), and the daily look that
// publishes a name the day its site turns from nothing into a built one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const ct = require('../server/ct-launches');
const watch = require('../server/live-site-watch');
const { buildUniverseSummaryTape } = require('../server/universe-summary');

const roomyDisk = () => ({ bavail: 50_000_000, bsize: 4096, blocks: 100_000_000 });
const quiet = { log() {}, warn() {}, error() {} };
const DAY_MS = 86400000;
const NOW = Date.parse('2026-10-27T10:00:00Z');

async function tmp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'domainscout-watch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('the summary build lists every name containing a watched keyword, anchor-zone-only names included', async t => {
  const root = await tmp(t);
  const namesDir = path.join(root, 'names');
  await fs.mkdir(namesDir, { recursive: true });
  const zone = (tld, lines) => fs.writeFile(path.join(namesDir, `${tld}.names.gz`), zlib.gzipSync(`${lines.join('\n')}\n`));
  await zone('com', ['acmerobotics', 'bakery', 'oldrobotics', 'robot']);
  await zone('net', ['acmerobotics', 'bakery']);
  await zone('xyz', ['robotics-lab']);
  const watchPath = path.join(root, 'tape', 'watch.tsv');
  const meta = await buildUniverseSummaryTape({ namesDir, day: '2026-10-27', outDir: path.join(root, 'out'), watchKeywords: ' Robotics, x ,', watchPath, log: quiet });
  assert.deepEqual(meta.watch, { keywords: ['robotics'], names: 4 });
  assert.equal(await fs.readFile(watchPath, 'utf8'), '#keywords\trobotics\nacmerobotics\tcom,net\noldrobotics\tcom\nrobotics-lab\txyz\n');
  const names = [];
  for await (const row of watch.watchNames(watchPath)) names.push(row.domain);
  assert.deepEqual(names, ['acmerobotics.com', 'acmerobotics.net', 'oldrobotics.com', 'robotics-lab.xyz']);
  // No keywords, no list.
  const none = path.join(root, 'tape', 'none.tsv');
  await buildUniverseSummaryTape({ namesDir, day: '2026-10-27', outDir: path.join(root, 'out2'), watchKeywords: '', watchPath: none, log: quiet });
  await assert.rejects(fs.stat(none), { code: 'ENOENT' });
});

test('a look is built, none or unknown; only none -> built publishes, and not a site that was merely down', () => {
  assert.equal(watch.watchState({ class: 'built', title: 'Acme', titleReal: true, spam: false }), 'built');
  assert.equal(watch.watchState({ class: 'built', title: 'Acme', titleReal: true, spam: true }), 'none');
  assert.equal(watch.watchState({ class: 'parked' }), 'none');
  assert.equal(watch.watchState({ class: 'error', reason: 'dns' }), 'none');
  assert.equal(watch.watchState({ class: 'error', reason: 'timeout' }), 'unknown');
  const store = ct.openLaunchStore(':memory:');
  const w = watch.openWatchStore(store.db);
  // First definitive look is the baseline, whatever it shows.
  assert.equal(w.record('already.com', 'built', NOW), false);
  assert.equal(w.record('sleeper.com', 'none', NOW), false);
  assert.equal(w.record('flaky.com', 'unknown', NOW), false);
  // Next day: the sleeper has a site; the unknown one's first definitive look is its baseline.
  assert.equal(w.record('sleeper.com', 'built', NOW + DAY_MS), true);
  assert.equal(w.record('flaky.com', 'built', NOW + DAY_MS), false);
  assert.equal(w.record('already.com', 'built', NOW + DAY_MS), false);
  // A look that could not tell changes nothing; down for a day and back is not a launch.
  assert.equal(w.record('sleeper.com', 'unknown', NOW + 2 * DAY_MS), false);
  assert.equal(w.record('sleeper.com', 'none', NOW + 3 * DAY_MS), false);
  assert.equal(w.record('sleeper.com', 'built', NOW + 4 * DAY_MS), false);
  // Gone for more than a month and built again is.
  assert.equal(w.record('sleeper.com', 'none', NOW + 5 * DAY_MS), false);
  assert.equal(w.record('sleeper.com', 'built', NOW + 40 * DAY_MS), true);
  assert.deepEqual(w.counts(), { names: 3, built: 3 });
  store.close();
});

test('the detector looks at the whole list once a list and journals only the name whose site went live', async t => {
  const root = await tmp(t);
  const universeDir = path.join(root, 'universe');
  let now = NOW;
  const live = new Set(['already-robotics.com']);
  const page = host => `<html><head><title>${host.split('.')[0]} Robotics Works</title></head><body>${'We design and build warehouse robots for small manufacturers. '.repeat(10)}</body></html>`;
  const siteFetchImpl = async url => {
    const host = new URL(url).hostname;
    if (!live.has(host)) { const error = new TypeError('fetch failed'); error.cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); throw error; }
    return new Response(page(host), { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const list = async day => {
    await fs.mkdir(path.join(universeDir, day, 'tape'), { recursive: true });
    await fs.writeFile(path.join(universeDir, day, 'tape', watch.WATCH_FILE), '#keywords\trobotics\nalready-robotics\tcom\nsleeper-robotics\tcom,net\n');
  };
  const d = ct.createCtLaunchDetector({ statfs: roomyDisk, dataDir: root, universeDir, env: {}, clock: () => now, log: quiet, siteFetchImpl, config: { recheckMs: 0 } });
  t.after(() => d.stop());
  const journal = async day => { try { return (await fs.readFile(path.join(universeDir, day, 'sites', ct.JOURNAL_FILE), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };

  await list('2026-10-27');
  let run = await d.runSiteWatch();
  assert.deepEqual([run.day, run.names, run.looked, run.published, run.error], ['2026-10-27', 3, 3, 0, null]);
  assert.deepEqual(await journal('2026-10-27'), [], 'the baseline publishes nothing, not even the site that is already there');
  assert.equal((await d.runSiteWatch()).looked, 3, 'a list is walked once');

  // Next day's list: a years-old name now has a site.
  now += DAY_MS;
  live.add('sleeper-robotics.com');
  await list('2026-10-28');
  run = await d.runSiteWatch();
  assert.deepEqual([run.day, run.looked, run.published], ['2026-10-28', 3, 1]);
  await d.observer.idle();
  assert.deepEqual((await journal('2026-10-28')).map(r => [r.domain, r.day, r.rule, r.launchSource, r.class]), [['sleeper-robotics.com', '2026-10-28', 'site-watch', 'site-watch', 'built']]);
  assert.equal(d.health().counters.siteWatch, 1);
});
