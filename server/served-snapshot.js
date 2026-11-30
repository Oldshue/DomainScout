'use strict';

/**
 * An answer that is expensive to build, served without making anyone wait
 * for the build.
 *
 * read() gives the last built value at once. When that value is older than
 * `freshMs` a rebuild starts behind it, and only one build runs at a time
 * however many readers arrive. The first read, before anything has been
 * built, waits for that one shared build. A rebuild that fails keeps the
 * last good value in service and is tried again by the next read after
 * `retryMs`.
 *
 * Every value carries `builtAt` and `ageMs` so a reader can tell how old the
 * answer in its hands is.
 */
function createServedSnapshot({ build, freshMs = 60_000, retryMs = 15_000, now = () => Date.now(), onError = () => {} } = {}) {
  if (typeof build !== 'function') throw new Error('createServedSnapshot requires build()');
  let held = null; // { value, at }
  let building = null;
  let failedAt = null;

  function rebuild() {
    if (building) return building;
    building = Promise.resolve()
      .then(build)
      .then(value => { held = { value, at: now() }; failedAt = null; return held; })
      .finally(() => { building = null; });
    return building;
  }

  const stamp = entry => ({ ...entry.value, builtAt: new Date(entry.at).toISOString(), ageMs: Math.max(0, now() - entry.at) });

  async function read() {
    if (!held) return stamp(await rebuild());
    const age = now() - held.at;
    if (age >= freshMs && !building && (failedAt === null || now() - failedAt >= retryMs)) {
      rebuild().catch(error => { failedAt = now(); onError(error); });
    }
    return stamp(held);
  }

  return { read, refresh: () => rebuild().then(stamp), state: () => ({ built: !!held, building: !!building, ageMs: held ? now() - held.at : null }) };
}

module.exports = { createServedSnapshot };
