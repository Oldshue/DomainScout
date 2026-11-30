'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServedSnapshot } = require('../server/served-snapshot');

const tick = () => new Promise(resolve => setImmediate(resolve));

test('the first readers share one build; later readers get the held answer at once and one rebuild behind it', async () => {
  let clock = 1_000_000;
  let builds = 0;
  let release;
  const snapshot = createServedSnapshot({
    freshMs: 60_000,
    now: () => clock,
    build: () => new Promise(resolve => { builds += 1; const n = builds; release = () => resolve({ n }); }),
  });
  const first = snapshot.read();
  const second = snapshot.read();
  await tick();
  assert.equal(builds, 1);
  release();
  assert.equal((await first).n, 1);
  assert.equal((await second).n, 1);

  clock += 30_000;
  const fresh = await snapshot.read();
  assert.equal(fresh.n, 1);
  assert.equal(fresh.ageMs, 30_000);
  assert.equal(fresh.builtAt, new Date(1_000_000).toISOString());
  assert.equal(builds, 1);

  // Old enough to rebuild: every reader is still answered at once from the held value.
  clock += 40_000;
  assert.equal((await snapshot.read()).n, 1);
  assert.equal((await snapshot.read()).n, 1);
  await tick();
  assert.equal(builds, 2, 'one rebuild for any number of readers');
  release();
  await tick(); await tick();
  const rebuilt = await snapshot.read();
  assert.equal(rebuilt.n, 2);
  assert.equal(rebuilt.ageMs, 0);
});

test('a failed rebuild keeps the last good answer in service and is retried after the wait', async () => {
  let clock = 0;
  let builds = 0;
  const errors = [];
  const snapshot = createServedSnapshot({
    freshMs: 1000,
    retryMs: 5000,
    now: () => clock,
    onError: error => errors.push(error.message),
    build: async () => { builds += 1; if (builds === 2) throw new Error('table busy'); return { n: builds }; },
  });
  assert.equal((await snapshot.read()).n, 1);
  clock += 2000;
  assert.equal((await snapshot.read()).n, 1);
  await tick(); await tick();
  assert.deepEqual(errors, ['table busy']);
  clock += 1000;
  assert.equal((await snapshot.read()).n, 1);
  await tick();
  assert.equal(builds, 2, 'not retried inside the wait');
  clock += 5000;
  assert.equal((await snapshot.read()).n, 1);
  await tick(); await tick(); await tick();
  assert.equal(builds, 3);
  assert.equal((await snapshot.read()).n, 3);
});

test('a first build that fails is reported to its readers and tried again by the next', async () => {
  let builds = 0;
  const snapshot = createServedSnapshot({ build: async () => { builds += 1; if (builds === 1) throw new Error('not ready'); return { ok: true }; } });
  await assert.rejects(snapshot.read(), /not ready/);
  assert.equal((await snapshot.read()).ok, true);
});
