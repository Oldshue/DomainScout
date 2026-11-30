'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openLaunchStore } = require('../server/ct-launches');
const { startStoreCounts, countOnce } = require('../server/ct-store-counts');

function seeded() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-counts-'));
  const file = path.join(dir, 'launches.db');
  const store = openLaunchStore(file);
  const insert = store.db.prepare('INSERT INTO emitted (domain, at, state, job) VALUES (?, ?, ?, ?)');
  store.db.exec('BEGIN');
  for (let i = 0; i < 3000; i += 1) insert.run(`site${i}.com`, 3000 - i, i % 100 === 0 ? 'pending' : 'done', i % 100 === 0 ? JSON.stringify({ domain: `site${i}.com` }) : null);
  store.db.exec('COMMIT');
  return { dir, file, store };
}

test('health counts only the pending rows, through their own index; jobs come back oldest first', () => {
  const { store } = seeded();
  assert.deepEqual({ ...store.counts() }, { pending: 30, driver: store.driver });
  const plan = sql => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join(' | ');
  const pendingPlan = plan("SELECT domain, job FROM emitted INDEXED BY emitted_pending_job WHERE state = 'pending' ORDER BY at LIMIT 20000");
  assert.match(pendingPlan, /COVERING INDEX emitted_pending_job/, 'answered from the index alone, never the table');
  assert.doesNotMatch(pendingPlan, /TEMP B-TREE/, 'already in order: no sort over the backlog');
  const jobs = store.pending(20000);
  assert.equal(jobs.length, 30);
  assert.equal(jobs[0].domain, 'site2900.com', 'oldest first');
  store.db.close();
});

test('whole-table counts are taken on another thread and handed over with their time', async () => {
  const { file, store } = seeded();
  const once = countOnce(file);
  assert.equal(once.emitted, 3000);
  assert.equal(once.recent, 0);
  assert.match(once.countedAt, /^\d{4}-\d{2}-\d{2}T/);
  const got = await new Promise((resolve, reject) => {
    const counter = startStoreCounts({ file, everyMs: 60_000, firstDelayMs: 10, onCounts: counts => { counter.stop(); resolve(counts); }, onError: reject });
    setTimeout(() => reject(new Error('no counts in 10 s')), 10_000).unref();
  });
  assert.equal(got.emitted, 3000);
  assert.equal(got.firstSeen, 0);
  // Nothing to count for a store that lives in memory or has no listener.
  assert.equal(typeof startStoreCounts({ file: ':memory:', onCounts() {} }).stop, 'function');
  store.db.close();
});
