'use strict';

// The zone release watch is the drop source for the Expired view for every
// extension on the daily zone tape. Against the real drop ledger: a name that
// left its zone is shown only once the availability checker confirms it can be
// registered; unchecked names are counted, never shown and never discarded;
// a busy extension does not block the view; a broken lane shuts it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-watch-'));
// Tests write confirmed names at once; the share of the main database's write
// lock the lane keeps to in production has its own test.
process.env.DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_SHARE = '100';
process.env.RAILWAY_VOLUME_MOUNT_PATH = dataDir;
const db = require('../server/db');
const dropUniverse = require('../server/drop-universe');
const { createZoneReleaseWatch, labelPriority, ladderFor, nextLook, LADDERS, SOURCE } = require('../server/zone-release-watch');
const { parseRdapBootstrap } = require('../enrichment');

const DAY_MS = 86400000;
const START = Date.parse('2026-12-13T12:00:00Z');
const day = offset => new Date(START + offset * DAY_MS).toISOString().slice(0, 10);

function publishTape(dir, date, { zones, drops = '', adds = '' }) {
  fs.mkdirSync(path.join(dir, date, 'tape'), { recursive: true });
  fs.mkdirSync(path.join(dir, date, 'ns'), { recursive: true });
  fs.writeFileSync(path.join(dir, date, 'tape', 'drops.tsv'), drops);
  fs.writeFileSync(path.join(dir, date, 'tape', 'adds.tsv'), adds);
  fs.writeFileSync(path.join(dir, date, 'tape', 'zones.json'), JSON.stringify(Object.fromEntries(zones.map(tld => [tld, { status: 'ok' }]))));
  fs.writeFileSync(path.join(dir, date, 'ns', 'summary.json'), '{}');
}

function publishObserved(dir, date, tld, { drops = '', adds = '' }) {
  const target = path.join(dir, date, 'ns-observed', tld);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'drops.tsv'), drops);
  fs.writeFileSync(path.join(target, 'adds.tsv'), adds);
  fs.writeFileSync(path.join(target, 'summary.json'), '{}');
}

let lane = 0;
function makeWatch({ answers, excludeTlds = [], env = {}, registryKeyForTld = null } = {}) {
  lane += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const clock = { ms: START };
  const asked = [];
  const watch = createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse, excludeTlds, registryKeyForTld,
    env: { DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_SHARE: '100', ...env },
    now: () => clock.ms, log: { error() {}, warn() {} },
    check: async (domain) => { asked.push(domain); return answers(domain, clock.ms); },
  });
  const run = (options = {}) => watch.tick({ budgetMs: 4000, sleep: async () => {}, ...options });
  return { watch, dir, clock, asked, run, at: () => new Date(clock.ms) };
}

const AVAILABLE = { registration_available: 1, dns_available: 1, availability_source: 'whois+dns' };
const REGISTERED = { registration_available: 0, dns_available: 1, availability_source: 'rdap' };
const NO_ANSWER = { registration_available: null, availability_error: 'WHOIS timeout' };

const expiredNames = (coverage, tld) => db.prepare(
  `SELECT domain FROM domains WHERE tld = ? AND ${dropUniverse.strictExpiredWhere(coverage)} ORDER BY domain`,
).all(tld).map(row => row.domain);

test('queue order and look schedule', () => {
  assert.ok(labelPriority('rare') < labelPriority('a-much-longer-name-here'));
  assert.ok(labelPriority('brand') < labelPriority('brand7'));
  assert.ok(labelPriority('brand') < labelPriority('xn--brnd-loa'));
  // Real 2-word English drops must beat 5-6L consonant gibberish so they aren't starved.
  assert.ok(labelPriority('intakecheck') < labelPriority('ahwdfz'));
  assert.ok(labelPriority('releasebeacon') < labelPriority('ahhhwy'));
  assert.ok(labelPriority('switchcontext') < labelPriority('xkqjv'));
  // First required look when redemption and pending delete have run out.
  assert.equal(nextLook(LADDERS.tape, '2026-12-13', Date.parse('2026-12-13T12:00:00Z')), Date.parse('2027-01-23T00:00:00Z'));
  // A short clean label is looked at daily around release.
  assert.equal(nextLook(ladderFor('tape', labelPriority('brand')), '2026-12-13', Date.parse('2026-12-13T12:00:00Z')), Date.parse('2027-01-18T00:00:00Z'));
  // A late look is not followed at once by the looks it already missed.
  assert.equal(nextLook(LADDERS.tape, '2026-10-01', Date.parse('2026-12-13T12:00:00Z')), Date.parse('2027-01-04T00:00:00Z'));
  assert.equal(nextLook(LADDERS.tape, '2026-08-01', Date.parse('2026-12-13T12:00:00Z')), null);
});

test('the registry server list is read from the IANA bootstrap file', () => {
  const bases = parseRdapBootstrap({ services: [[['xyz', 'shop'], ['https://rdap.example.net/']], [['bad'], ['http://plain.example/']]] });
  assert.equal(bases.get('.xyz'), 'https://rdap.example.net/domain/');
  assert.equal(bases.get('.shop'), 'https://rdap.example.net/domain/');
  assert.equal(bases.has('.bad'), false);
});

test('a name that left the zone is shown only once it is confirmed registerable', async () => {
  const taken = new Set(['heldone.qq1', 'backone.qq1']);
  const { watch, dir, clock, asked, run, at } = makeWatch({ answers: domain => (taken.has(domain) ? REGISTERED : AVAILABLE) });

  assert.equal(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq1'], now: at() }).complete, false);

  // Forty days ago three names left the zone; one came back ten days ago.
  publishTape(dir, day(-40), { zones: ['qq1', 'quiet1'], drops: `goneone\tqq1\t${day(-41)}\nheldone\tqq1\t${day(-41)}\nbackone\tqq1\t${day(-41)}\n` });
  publishTape(dir, day(-10), { zones: ['qq1', 'quiet1'], adds: `backone\tqq1\t${day(-11)}\n` });
  // Today a name left: its release is not due, so nobody is asked to confirm it.
  publishTape(dir, day(0), { zones: ['qq1', 'quiet1'], drops: `freshone\tqq1\t${day(-1)}\n` });
  taken.add('freshone.qq1');
  await run();

  // The list is kept in the order names left, not by name: a name back in its
  // zone before anyone looked is answered "registered" by its registry.
  assert.equal(asked.includes('backone.qq1'), true);
  const first = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq1'], now: at() });
  assert.equal(first.complete, true, first.reason || '');
  assert.deepEqual(first.partialWindowTlds, [{ tld: '.qq1', coveredFrom: day(0) }]);
  assert.deepEqual(expiredNames(first, '.qq1'), ['goneone.qq1']);
  const row = db.prepare("SELECT source, registration_available, drop_date, lifecycle_stage FROM domains WHERE domain = 'goneone.qq1' AND stream = 'just-dropped'").get();
  assert.equal(row.source, SOURCE);
  assert.equal(row.registration_available, 1);
  assert.equal(row.drop_date, day(0));
  assert.equal(row.lifecycle_stage, 'released-earlier');
  // A zone with no departures at all is covered too.
  assert.equal(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.quiet1'], now: at() }).complete, true);

  // Still registered names stay on the list, counted, with their next look set.
  assert.deepEqual(watch.pending(['.qq1']), { awaitingCheck: 0, notYetDue: 3 });
  assert.equal(watch.computeHealth().ok, true, watch.computeHealth().reason || '');

  // 38 days on the fresh name's release is due; the registry has let it go.
  clock.ms = START + 38 * DAY_MS;
  publishTape(dir, day(38), { zones: ['qq1', 'quiet1'] });
  taken.delete('freshone.qq1');
  await run();
  await watch.publishCoverage({ force: true });
  const later = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq1'], now: at() });
  assert.equal(later.complete, true, later.reason || '');
  assert.deepEqual(expiredNames(later, '.qq1'), ['freshone.qq1']);
  assert.equal(db.prepare("SELECT lifecycle_stage FROM domains WHERE domain = 'freshone.qq1'").get().lifecycle_stage, 'released');
  assert.match(
    db.prepare("SELECT prior_registered_evidence AS text FROM drop_events WHERE domain = 'freshone.qq1'").get().text,
    new RegExp(`delegated in the \\.qq1 zone until ${day(0)}; registry still held it on ${day(0)}; registerable on ${day(38)}`),
  );

  // Somebody registers it: the tape shows it back in the zone and it stops showing.
  clock.ms = START + 39 * DAY_MS;
  publishTape(dir, day(39), { zones: ['qq1', 'quiet1'], adds: `freshone\tqq1\t${day(38)}\n` });
  await run();
  await watch.publishCoverage({ force: true });
  const afterReturn = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq1'], now: at() });
  assert.equal(afterReturn.complete, true, afterReturn.reason || '');
  assert.deepEqual(expiredNames(afterReturn, '.qq1'), []);
  assert.equal(db.prepare("SELECT registration_available FROM domains WHERE domain = 'freshone.qq1' AND stream = 'just-dropped'").get().registration_available, 0);
});

test('a fresh name gets an early look only when its registry has nothing due', async () => {
  const { watch, dir, asked, run } = makeWatch({ answers: domain => (domain === 'deleted.qq2' ? AVAILABLE : REGISTERED) });
  publishTape(dir, day(0), { zones: ['qq2'], drops: 'deleted\tqq2\nkept\tqq2\n' });
  await run();
  assert.deepEqual([...asked].sort(), ['deleted.qq2', 'kept.qq2']);
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq2'], now: new Date(START) });
  assert.deepEqual(expiredNames(coverage, '.qq2'), ['deleted.qq2']);
  assert.equal(db.prepare("SELECT lifecycle_stage FROM domains WHERE domain = 'deleted.qq2'").get().lifecycle_stage, 'released');
  assert.deepEqual(watch.pending(['.qq2']), { awaitingCheck: 0, notYetDue: 1 });
});

test('a busy extension does not block the view and nothing unchecked is shown or lost', async () => {
  const names = Array.from({ length: 400 }, (_, index) => `busy${String(index).padStart(3, '0')}`);
  const { watch, dir, asked, run, at } = makeWatch({ answers: () => AVAILABLE });
  publishTape(dir, day(-45), { zones: ['qq3'], drops: names.map(name => `${name}\tqq3`).join('\n') + '\n' });
  publishTape(dir, day(0), { zones: ['qq3'] });
  // The checker is slow and the pass ends long before the list does.
  let slow = 0;
  await run({ budgetMs: 150, sleep: async () => { slow += 1; await new Promise(resolve => setTimeout(resolve, 5)); } });
  assert.ok(slow > 0);
  assert.ok(asked.length > 0 && asked.length < names.length, `asked ${asked.length}`);

  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq3'], now: at() });
  assert.equal(coverage.complete, true, coverage.reason || '');
  const shown = expiredNames(coverage, '.qq3');
  const pending = watch.pending(['.qq3']);
  assert.ok(shown.length > 0);
  assert.equal(shown.length + pending.awaitingCheck, names.length, 'every departed name is either shown or counted as awaiting its check');
  assert.equal(pending.notYetDue, 0);
  assert.ok(shown.every(domain => asked.includes(domain)), 'only confirmed names are shown');
  assert.equal(watch.computeHealth().watching.largestAwaiting[0].tld, 'qq3');

  // The rest is confirmed on later passes; none is dropped.
  for (let pass = 0; pass < 40 && watch.pending(['.qq3']).awaitingCheck > 0; pass += 1) await run();
  assert.equal(expiredNames(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq3'], now: at() }), '.qq3').length, names.length);
});

test('an unanswered check keeps the name on the list and a refusing registry is paused', async () => {
  let refuse = true;
  const { watch, dir, clock, asked, run, at } = makeWatch({
    answers: domain => (domain === 'silent.qq4'
      ? NO_ANSWER
      : refuse ? { registration_available: null, availability_error: 'RDAP rate limited', availability_retry_after_ms: 120000 } : AVAILABLE),
  });
  publishTape(dir, day(-45), { zones: ['qq4'], drops: 'silent\tqq4\nlimited\tqq4\n' });
  publishTape(dir, day(0), { zones: ['qq4'] });
  await run();
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq4'], now: at() });
  assert.equal(coverage.complete, true, coverage.reason || '');
  assert.deepEqual(expiredNames(coverage, '.qq4'), []);
  assert.deepEqual(watch.pending(['.qq4']), { awaitingCheck: 0, notYetDue: 2 });
  const health = watch.computeHealth();
  assert.equal(health.today.unknown >= 1, true);
  assert.equal(health.checks.slowedRegistries.length, 1);
  assert.ok(health.checks.slowedRegistries[0].pausedUntil);

  // While the registry is paused it is not asked again.
  const before = asked.length;
  clock.ms += 60000;
  await run();
  assert.equal(asked.length, before);

  // After the pause the name is asked about again and confirmed.
  refuse = false;
  clock.ms += 20 * 60000;
  await run();
  assert.deepEqual(expiredNames(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq4'], now: at() }), '.qq4'), ['limited.qq4']);
});

test('an observed zone is read from its own file and looked at from the first day', async () => {
  const { watch, dir, asked, run, at } = makeWatch({ answers: domain => (domain === 'free.qq5' ? AVAILABLE : REGISTERED), excludeTlds: ['qq6'] });
  publishTape(dir, day(0), { zones: ['other5'] });
  publishObserved(dir, day(0), 'qq5', { drops: 'free\tqq5\nheld\tqq5\n' });
  // An extension another lane follows is left to that lane.
  publishObserved(dir, day(0), 'qq6', { drops: 'other\tqq6\n' });
  await run();
  assert.deepEqual([...asked].sort(), ['free.qq5', 'held.qq5']);
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq5'], now: at() });
  assert.equal(coverage.complete, true, coverage.reason || '');
  assert.deepEqual(expiredNames(coverage, '.qq5'), ['free.qq5']);
  assert.equal(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq6'], now: at() }).complete, false);
  assert.deepEqual(watch.pending(['.qq6']), { awaitingCheck: 0, notYetDue: 0 });
});

test('a stale tape or a lane that cannot get answers shuts the view and says why', async () => {
  const { watch, dir, clock, run, at } = makeWatch({ answers: () => NO_ANSWER });
  publishTape(dir, day(-45), { zones: ['qq7'], drops: 'wait\tqq7\n' });
  publishTape(dir, day(0), { zones: ['qq7'] });
  await run();
  assert.equal(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq7'], now: at() }).complete, true);

  // Three days with no new tape day.
  clock.ms = START + 3 * DAY_MS;
  await run();
  await watch.publishCoverage({ force: true });
  const health = watch.computeHealth();
  assert.equal(health.ok, false);
  assert.match(health.reason, new RegExp(`the registration tape has no day after ${day(0)}`));
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq7'], now: at() });
  assert.equal(coverage.complete, false);
  assert.match(coverage.reason, /freshness is missing or stale for \.qq7/);

  // The tape resumes and the name is due again, but no check is ever answered.
  publishTape(dir, day(3), { zones: ['qq7'] });
  clock.ms = START + 3 * DAY_MS + 3 * 3600000;
  await run();
  clock.ms += 40 * 60000;
  watch.queue.prepare("UPDATE watch SET state = 'due' WHERE domain = 'wait.qq7'").run();
  const stuck = watch.computeHealth();
  assert.equal(stuck.ok, false);
  assert.match(stuck.reason, /no registerability check has been answered/);
});

test('names are paced by the server that answers for their extension, and follow it when it changes', async () => {
  let server = 'shared.example';
  const { watch, dir, run } = makeWatch({ answers: () => NO_ANSWER, registryKeyForTld: () => server });
  publishTape(dir, day(-45), { zones: ['qq8', 'qq9'], drops: 'one\tqq8\ntwo\tqq9\n' });
  publishTape(dir, day(0), { zones: ['qq8', 'qq9'] });
  await run();
  const groups = () => watch.queue.prepare("SELECT DISTINCT registry FROM watch WHERE state <> 'released' ORDER BY registry").all().map(row => row.registry);
  assert.deepEqual(groups(), ['shared.example']);
  // The registry list arrives: each extension has its own server.
  server = null;
  await run();
  assert.deepEqual(groups(), ['.qq8', '.qq9']);
  assert.deepEqual(watch.pending(['.qq8']), { awaitingCheck: 0, notYetDue: 1 });
  assert.deepEqual(
    watch.queue.prepare("SELECT registry, SUM(n) AS n FROM watch_counts WHERE state <> 'released' GROUP BY registry HAVING SUM(n) > 0 ORDER BY registry").all(),
    [{ registry: '.qq8', n: 1 }, { registry: '.qq9', n: 1 }],
  );
});

test('the lane does not connect itself as a source before it is healthy', async () => {
  const { watch, dir, run, at } = makeWatch({ answers: () => AVAILABLE });
  // Only an old tape day: the tape is stale from the start.
  publishTape(dir, day(-45), { zones: ['qq10'], drops: 'early\tqq10\n' });
  await run();
  assert.equal(watch.computeHealth().ok, false);
  const coverage = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq10'], now: at() });
  assert.equal(coverage.complete, false);
  assert.match(coverage.reason, /No authoritative drop source is connected for \.qq10/);
  // The tape catches up: the source connects and the confirmed name shows.
  publishTape(dir, day(0), { zones: ['qq10'] });
  await run();
  await watch.publishCoverage({ force: true });
  const connected = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.qq10'], now: at() });
  assert.equal(connected.complete, true, connected.reason || '');
  assert.deepEqual(expiredNames(connected, '.qq10'), ['early.qq10']);
});

test('a tape backlog being read is not a fault; one that stops moving is', async () => {
  const { watch, dir, clock, run } = makeWatch({ answers: () => REGISTERED });
  for (const offset of [-3, -2, -1, 0]) publishTape(dir, day(offset), { zones: ['qq11'] });
  // Nothing read yet, a few minutes after start: the backlog is simply being worked through.
  clock.ms = START + 10 * 60000;
  const early = watch.computeHealth();
  assert.equal(early.tape.unreadDays, 4);
  assert.equal(early.ok, true, early.reason || '');
  // An hour on and still no day read.
  clock.ms = START + 60 * 60000;
  const stalled = watch.computeHealth();
  assert.equal(stalled.ok, false);
  assert.match(stalled.reason, /4 tape days are published and none has been read since/);
  await run();
  const read = watch.computeHealth();
  assert.equal(read.tape.unreadDays, 0);
  assert.equal(read.ok, true, read.reason || '');
});

test('another writer of the main database cannot make the lane lose a write', async () => {
  // Production: "database is locked". A transaction that read first and wrote
  // later was refused outright whenever another writer committed in between.
  const other = new (require('better-sqlite3'))(db.name, { timeout: 0 });
  other.exec('CREATE TABLE IF NOT EXISTS other_writer (n INTEGER)');
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  const clock = { ms: START };
  let heldOut = 0;
  const refused = [];
  const contended = {
    ...dropUniverse,
    dropEventDayCounts(args) {
      const rows = dropUniverse.dropEventDayCounts(args);
      try { other.prepare('INSERT INTO other_writer VALUES (1)').run(); } catch (error) { if (/locked|busy/i.test(error.message)) heldOut += 1; else throw error; }
      return rows;
    },
    recordCoverageReceipt(args) {
      try { return dropUniverse.recordCoverageReceipt(args); } catch (error) { refused.push(error.message); throw error; }
    },
  };
  const watch = createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse: contended,
    now: () => clock.ms, log: { error() {}, warn() {} },
    check: async () => AVAILABLE,
  });
  publishTape(dir, day(0), { zones: ['lockzone'], drops: `brand\tlockzone\t${day(-1)}\n` });
  await watch.tick({ budgetMs: 4000, sleep: async () => {} });
  const published = await watch.publishCoverage({ force: true });
  other.close();
  assert.deepEqual(refused, [], 'no write of the lane was refused');
  assert.notEqual(published?.ok, false, `coverage was published: ${published?.error || ''}`);
  assert.ok(heldOut > 0, 'the other writer waited behind the lane instead of invalidating its transaction');
  assert.equal(watch.computeHealth().ok, true);
  assert.equal(dropUniverse.getExpiredUniverseCoverage({ tld: '.lockzone', now: new Date(clock.ms) }).complete, true);
});

test('an answer the lane could not hear while its own thread was held is not counted against the registry', async () => {
  // Production: reading the tape backlog held the thread, lookups in flight
  // timed out unheard, and every registry was slowed for it.
  let calls = 0;
  const { watch, dir, run, at } = makeWatch({
    env: { DOMAINSCOUT_ZONE_RELEASE_HELD_LIMIT_MS: '50' },
    answers: () => {
      calls += 1;
      if (calls > 1) return AVAILABLE;
      const until = Date.now() + 300;
      while (Date.now() < until) { /* the thread is held, as a tape batch holds it */ }
      return NO_ANSWER;
    },
  });
  publishTape(dir, day(0), { zones: ['heldzone'], drops: `brand\theldzone\t${day(-1)}\n` });
  await run();
  const health = watch.computeHealth();
  assert.equal(health.checks.unheard, 1);
  assert.equal(calls, 2, 'the name kept its place and was asked about again');
  const registry = health.checks.busiestRegistries.concat(health.checks.slowedRegistries || []).find(Boolean);
  assert.ok(!registry || !registry.unanswered, 'nothing was counted against the registry');
  assert.equal(health.checks.slowedRegistryCount, 0);
  const coverage = dropUniverse.getExpiredUniverseCoverage({ tld: '.heldzone', now: at() });
  assert.deepEqual(expiredNames(coverage, '.heldzone'), ['brand.heldzone']);
});

test('a rebuilt list still marks a shown name taken when it comes back to its zone', async () => {
  // The list starts empty; the name was shown by an earlier list.
  const first = makeWatch({ answers: () => AVAILABLE });
  publishTape(first.dir, day(-45), { zones: ['seedzone'], drops: 'shownbefore\tseedzone\n' });
  publishTape(first.dir, day(0), { zones: ['seedzone'] });
  await first.run();
  const shown = () => expiredNames(dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.seedzone'], now: new Date(START + DAY_MS) }), '.seedzone');
  assert.deepEqual(shown(), ['shownbefore.seedzone']);

  const rebuilt = makeWatch({ answers: () => AVAILABLE });
  rebuilt.clock.ms = START + DAY_MS;
  publishTape(rebuilt.dir, day(0), { zones: ['seedzone'] });
  publishTape(rebuilt.dir, day(1), { zones: ['seedzone'], adds: 'shownbefore\tseedzone\n' });
  await rebuilt.run();
  assert.deepEqual(shown(), []);
});

test("a day's receipt is written with its ledger change, never after it", async () => {
  // Production: between the two writes coverage read the day as missing, the
  // unfiltered view answered nothing and the cached total stored 0.
  const other = new (require('better-sqlite3'))(db.name, { readonly: true });
  const committed = () => other.pragma('data_version', { simple: true });
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  let afterEvent = null;
  const apart = [];
  const observed = {
    ...dropUniverse,
    recordDropEvent(args) { const result = dropUniverse.recordDropEvent(args); afterEvent = committed(); return result; },
    recordCoverageReceipt(args) {
      if (afterEvent != null && args.tld === '.onezone') { apart.push(committed() !== afterEvent); afterEvent = null; }
      return dropUniverse.recordCoverageReceipt(args);
    },
  };
  const watch = createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse: observed,
    now: () => START, log: { error() {}, warn() {} }, check: async () => AVAILABLE,
  });
  publishTape(dir, day(-45), { zones: ['onezone'], drops: 'brand\tonezone\n' });
  publishTape(dir, day(0), { zones: ['onezone'] });
  await watch.tick({ budgetMs: 4000, sleep: async () => {} });
  other.close();
  assert.deepEqual(apart, [false], 'no commit separated the event from its receipt');
});

test('the pace a registry accepted is kept across a restart', async () => {
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  const make = () => createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse, registryKeyForTld: () => 'pace.example',
    now: () => START, log: { error() {}, warn() {} }, check: async () => REGISTERED,
  });
  publishTape(dir, day(-45), { zones: ['pacezone'], drops: Array.from({ length: 70 }, (_, i) => `name${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x\tpacezone`).join('\n') + '\n' });
  publishTape(dir, day(0), { zones: ['pacezone'] });
  const first = make();
  await first.tick({ budgetMs: 4000, sleep: async () => {} });
  const paceOf = watch => watch.computeHealth().checks.busiestRegistries.concat(watch.computeHealth().checks.slowedRegistries || []).find(r => r.registry === 'pace.example');
  const learned = Number(first.queue.prepare("SELECT value FROM meta WHERE key = 'gap:pace.example'").pluck().get());
  assert.ok(learned > 0 && learned < 2000, `sixty clean answers quickened the pace (${learned})`);
  first.queue.close();
  const second = make();
  publishTape(dir, day(0), { zones: ['pacezone'], drops: 'laterone\tpacezone\n' });
  await second.tick({ budgetMs: 4000, sleep: async () => {} });
  assert.equal(Number(second.queue.prepare("SELECT value FROM meta WHERE key = 'gap:pace.example'").pluck().get()), learned);
  assert.ok(!paceOf(second) || paceOf(second).gapMs == null || paceOf(second).gapMs <= learned);
});

test("the lane keeps to a tenth of the main database's write lock", async () => {
  // Production: confirmed names were written as fast as registries confirmed
  // them and the other writers of the main database were locked out.
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  const writes = [];
  const slow = {
    ...dropUniverse,
    recordDropEvent(args) {
      const started = Date.now();
      const monotonicStart = process.hrtime.bigint();
      while (process.hrtime.bigint() - monotonicStart < 40_000_000n) { /* a slow write into a large database */ }
      const result = dropUniverse.recordDropEvent(args);
      writes.push({ started, ended: Date.now(), heldMs: Number(process.hrtime.bigint() - monotonicStart) / 1e6 });
      return result;
    },
  };
  const watch = createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse: slow,
    env: { DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_SHARE: '10', DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_ROWS: '1', DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_MIN_GAP_MS: '0', DOMAINSCOUT_ZONE_RELEASE_START_GAP_MS: '20' },
    now: () => START, log: { error() {}, warn() {} }, check: async () => AVAILABLE,
  });
  publishTape(dir, day(-45), { zones: ['sharezone'], drops: 'aaaa\tsharezone\nbbbb\tsharezone\ncccc\tsharezone\n' });
  publishTape(dir, day(0), { zones: ['sharezone'] });
  // Passes run until all three are written; however long the machine takes,
  // the lane stays away about nine times as long as it held the lock.
  for (let pass = 0; pass < 60 && writes.length < 3; pass += 1) {
    await watch.tick({ budgetMs: 500 });
    assert.equal(watch.computeHealth().checks.toWrite + writes.length <= 3, true);
  }
  for (let i = 1; i < writes.length; i += 1) {
    const held = writes[i - 1].heldMs;
    assert.ok(held >= 40);
    assert.ok(writes[i].started - writes[i - 1].ended >= held * 8, `stayed away ${writes[i].started - writes[i - 1].ended} ms after holding the lock ${held} ms`);
  }
  assert.equal(watch.computeHealth().checks.mainDatabase.share, 10);
  assert.equal(watch.computeHealth().checks.toWrite, 0);
  assert.equal(writes.length, 3);
});

test('the best names waiting are written first, and every registry keeps a turn', async () => {
  // Production: with one name per registry in turn, Verisign (45% of all
  // departed names, .com and .net) had one turn in a hundred and .com stayed
  // empty; in the order confirmed, .com waited behind the busiest extensions.
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-queue-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-universe-'));
  const written = [];
  const slow = {
    ...dropUniverse,
    recordDropEvent(args) {
      const started = Date.now();
      while (Date.now() < started + 20) { /* a slow write into a large database */ }
      written.push(args.domain);
      return dropUniverse.recordDropEvent(args);
    },
  };
  const watch = createZoneReleaseWatch({
    db, dataDir: queueDir, universeDir: dir, dropUniverse: slow,
    registryKeyForTld: tld => `registry-of-${tld}`,
    env: { DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_SHARE: '50', DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_ROWS: '4', DOMAINSCOUT_ZONE_RELEASE_MAIN_WRITE_MIN_GAP_MS: '1500', DOMAINSCOUT_ZONE_RELEASE_START_GAP_MS: '10' },
    now: () => START, log: { error() {}, warn() {} },
    // Four small registries confirm a poor name each while the big one's good names queue.
    check: async (domain) => { if (!domain.endsWith('.bigzone')) await new Promise(resolve => setTimeout(resolve, 500)); return AVAILABLE; },
  });
  const small = ['onezone', 'twozone', 'threezone', 'fourzone'];
  publishTape(dir, day(-45), {
    zones: ['bigzone', ...small],
    drops: ['aaaa', 'bbbbb', 'ccccc', 'ddddd', 'eeeee', 'fffff', 'ggggg'].map(label => `${label}\tbigzone\n`).join('')
      + small.map(zone => `a-long-name-with-hyphens-9\t${zone}\n`).join(''),
  });
  publishTape(dir, day(0), { zones: ['bigzone', ...small] });
  for (let pass = 0; pass < 80 && written.length < 11; pass += 1) await watch.tick({ budgetMs: 500 });
  assert.equal(written.length, 11, 'every confirmed name is written');
  assert.equal(written[0], 'aaaa.bigzone');
  const smallAt = written.map((domain, i) => (domain.endsWith('.bigzone') ? -1 : i)).filter(i => i >= 0);
  assert.ok(written.indexOf('eeeee.bigzone') < smallAt[1], `the good names go before the poor ones: ${written.join(' ')}`);
  assert.ok(smallAt[0] < written.indexOf('ggggg.bigzone'), `a registry that has waited still gets a place: ${written.join(' ')}`);
  assert.equal(watch.computeHealth().checks.toWrite, 0);
});
