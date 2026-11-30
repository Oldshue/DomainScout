'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const MODULE = path.join(__dirname, '..', 'server', 'main-thread-stall-watch.js');

function run(script, env = {}) {
  return spawnSync(process.execPath, ['-e', script, MODULE], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } });
}

const STALL = `
  const { startMainThreadStallWatch } = require(process.argv[1]);
  const watch = startMainThreadStallWatch({ thresholdMs: 400, repeatMs: 60000 });
  function stuckCountingForever(ms) { const end = Date.now() + ms; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
  setTimeout(() => { stuckCountingForever(2500); }, 200);
  setTimeout(() => process.exit(watch ? 0 : 3), 4500);
`;

test('a stalled main thread is named in the log with the code it is stuck in, then reported back', () => {
  const result = run(STALL);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[StallWatch\] main thread silent for \d+s in: stuckCountingForever /);
  assert.match(result.stderr, /\[StallWatch\] main thread answering again after \d+s/);
  assert.equal(result.stderr.match(/main thread silent/g).length, 1, 'one report inside the repeat window');
});

test('a main thread that keeps answering is never reported', () => {
  const result = run(`
    const { startMainThreadStallWatch } = require(process.argv[1]);
    startMainThreadStallWatch({ thresholdMs: 400, repeatMs: 60000 });
    setTimeout(() => process.exit(0), 1800);
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /StallWatch/);
});

test('the watch can be switched off', () => {
  const result = run(STALL, { DOMAINSCOUT_STALL_WATCH: '0' });
  assert.equal(result.status, 3);
  assert.doesNotMatch(result.stderr, /StallWatch/);
});
