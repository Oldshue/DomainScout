'use strict';

// The zone release watch runs on its own thread. The server's thread starts it
// and reads only what it reports: health, and the names still on the list.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-thread-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = dataDir;
const db = require('../server/db');
const dropUniverse = require('../server/drop-universe');
const { startZoneReleaseWatch } = require('../server/zone-release-watch-thread');

const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

function publishTape(dir, date, { zones, drops = '' }) {
  fs.mkdirSync(path.join(dir, date, 'tape'), { recursive: true });
  fs.mkdirSync(path.join(dir, date, 'ns'), { recursive: true });
  fs.writeFileSync(path.join(dir, date, 'tape', 'drops.tsv'), drops);
  fs.writeFileSync(path.join(dir, date, 'tape', 'adds.tsv'), '');
  fs.writeFileSync(path.join(dir, date, 'tape', 'zones.json'), JSON.stringify(Object.fromEntries(zones.map(tld => [tld, { status: 'ok' }]))));
  fs.writeFileSync(path.join(dir, date, 'ns', 'summary.json'), '{}');
}

async function until(read, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the lane thread');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('the lane thread confirms names and reports health and counts', async () => {
  const universeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-thread-universe-'));
  const checker = path.join(dataDir, 'checker.js');
  fs.writeFileSync(checker, `module.exports = async domain => (domain.startsWith('free')
    ? { registration_available: 1, dns_available: 1, availability_source: 'test' }
    : domain.startsWith('silent') ? { registration_available: null, availability_error: 'no answer' }
    : { registration_available: 0, availability_source: 'test' });\n`);
  publishTape(universeDir, day(-45), { zones: ['tt1'], drops: 'freeone\ttt1\nheldone\ttt1\nsilentone\ttt1\n' });
  publishTape(universeDir, day(0), { zones: ['tt1'], drops: 'todayone\ttt1\n' });

  const errors = [];
  const lane = startZoneReleaseWatch({
    dataDir, universeDir, excludeTlds: ['.co'], tickMs: 400, firstDelayMs: 50, checkerModule: checker,
    log: { error: text => errors.push(text), warn() {} },
  });
  try {
    // Before the first report the lane does not claim counts.
    assert.equal(lane.pending(['.tt1']).awaitingCheck, null);
    assert.equal(lane.health().thread.running, true);

    const health = await until(() => { const value = lane.health(); return value.today && value.today.released >= 1 ? value : null; });
    assert.equal(health.ok, true, health.reason || '');
    assert.equal(health.thread.running, true);
    assert.equal(health.tape.lastReadDay, day(0));

    const coverage = await until(() => { const value = dropUniverse.getExpiredUniverseCoverage({ days: 30, tlds: ['.tt1'] }); return value.complete ? value : null; });
    const names = db.prepare(`SELECT domain FROM domains WHERE tld = '.tt1' AND ${dropUniverse.strictExpiredWhere(coverage)}`).all().map(row => row.domain);
    assert.deepEqual(names, ['freeone.tt1']);
    // Held, unanswered and not-yet-due names are counted, not shown.
    const pending = await until(() => { const value = lane.pending(['tt1']); return value.awaitingCheck === 0 && value.notYetDue === 3 ? value : null; });
    assert.ok(pending.asOf);
    assert.deepEqual(lane.pending(['.nothere']), { awaitingCheck: 0, notYetDue: 0, asOf: pending.asOf });
    assert.deepEqual(errors, []);
  } finally {
    await lane.stop();
  }
});

test('a lane thread that dies is started again and the fault shows in health', async () => {
  const universeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-release-thread-universe-'));
  const errors = [];
  const lane = startZoneReleaseWatch({
    dataDir, universeDir, tickMs: 400, firstDelayMs: 50, checkerModule: path.join(dataDir, 'no-such-checker.js'),
    restartDelayMs: () => 50, log: { error: text => errors.push(text), warn() {} },
  });
  try {
    const health = await until(() => { const value = lane.health(); return value.thread.starts >= 3 ? value : null; });
    assert.equal(health.thread.lastExit.code, 1);
    assert.ok(errors.some(text => /thread could not start/.test(text)), errors.join(' | '));
    assert.ok(errors.some(text => /starting it again/.test(text)));
  } finally {
    await lane.stop();
  }
});

test('the Expired page says how many names are still being checked when none is confirmed yet', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const empty = page.slice(page.indexOf("document.getElementById('empty-msg').textContent = this.isExpiredView()"));
  assert.match(empty.slice(0, 1600), /pendingRelease\?\.awaitingCheck[\s\S]*No name is confirmed registerable in this window yet[\s\S]*are being checked[\s\S]*still held by their registry/);
});
