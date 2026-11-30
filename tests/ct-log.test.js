'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('a response that starts and never finishes ends as a timeout error, not a wait without end', async () => {
  const { httpGet } = require('../server/ct-log');
  let aborted = false;
  const fetchImpl = async (_url, { signal }) => {
    signal.addEventListener('abort', () => { aborted = true; });
    // Headers arrive; the body never does, and it ignores the abort.
    return { ok: true, status: 200, json: () => new Promise(() => {}) };
  };
  const started = Date.now();
  await assert.rejects(httpGet('https://log.example/ct/v1/get-entries?start=0&end=255', { fetchImpl, timeoutMs: 150 }), error => {
    assert.equal(error.name, 'CtHttpError');
    assert.equal(error.timeout, true);
    assert.match(error.message, /no complete response in 150 ms \(timeout\)/);
    return true;
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(aborted, true, 'the transport is told to stop');
  // A complete answer is unaffected.
  assert.deepEqual(await httpGet('https://log.example/x', { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: 1 }) }), timeoutMs: 150 }), { ok: 1 });
});
