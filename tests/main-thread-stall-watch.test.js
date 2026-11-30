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

test('a site that stops answering while its main thread runs is reported with the state of the thread pool', () => {
  const result = run(`
    const http = require('http');
    const { startMainThreadStallWatch } = require(process.argv[1]);
    let hold = false;
    const server = http.createServer((req, res) => { if (!hold) res.end('ok'); });
    server.listen(0, '127.0.0.1', () => {
      startMainThreadStallWatch({ thresholdMs: 5000, repeatMs: 60000, port: server.address().port, probePath: '/', probeMs: 300, probeTimeoutMs: 400 });
      setTimeout(() => { hold = true; }, 900);
      setTimeout(() => { hold = false; }, 2600);
      setTimeout(() => process.exit(0), 4200);
    });
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[StallWatch\] site not answering inside the process for \d+s \(no answer in 0s\) while the main thread is running; a file read took \d+ms \(thread pool free\)/);
  assert.match(result.stderr, /\[StallWatch\] site answering inside the process again after \d+s/);
  assert.doesNotMatch(result.stderr, /main thread silent/);
});

test('a full thread pool is named when the site stops answering', () => {
  const result = run(`
    const http = require('http');
    const crypto = require('crypto');
    const { startMainThreadStallWatch } = require(process.argv[1]);
    let hold = false;
    const server = http.createServer((req, res) => { if (!hold) res.end('ok'); });
    server.listen(0, '127.0.0.1', () => {
      startMainThreadStallWatch({ thresholdMs: 5000, repeatMs: 60000, port: server.address().port, probePath: '/', probeMs: 300, probeTimeoutMs: 400 });
      setTimeout(() => {
        hold = true;
        for (let i = 0; i < 40; i++) crypto.pbkdf2('p', 's', 300_000, 64, 'sha512', () => {});
      }, 600);
      setTimeout(() => process.exit(0), 2500);
    });
  `, { UV_THREADPOOL_SIZE: '2' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /a file read has been waiting \d+ms for a pool thread \(thread pool full\)/);
});

test('a worker process names itself in its lines', () => {
  const result = run(`
    const { startMainThreadStallWatch } = require(process.argv[1]);
    startMainThreadStallWatch({ thresholdMs: 400, repeatMs: 60000, label: 'ct-launches' });
    function stuckInTheWorker(ms) { const end = Date.now() + ms; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
    setTimeout(() => { stuckInTheWorker(1500); }, 200);
    setTimeout(() => process.exit(0), 2600);
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[StallWatch ct-launches\] main thread silent for \d+s in: stuckInTheWorker /);
  assert.match(result.stderr, /\[StallWatch ct-launches\] main thread answering again/);
});
