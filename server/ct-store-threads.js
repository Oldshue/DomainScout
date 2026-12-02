'use strict';

/**
 * The launch store's slow disk work, done on other threads.
 *
 * The detector reads its certificate logs, checks sites and writes its health
 * record on one thread, and its store is synchronous sqlite on a volume other
 * jobs keep busy. Measured in production on 2026-12-02 (7 GB store, 117 M
 * first-seen rows, the container stalled on disk 23% of the time): 61% of the
 * detector's wall clock went into the store, a single cold page read or a
 * commit held the thread 5 to 60 seconds at a time, every log read in flight
 * timed out behind it, and the logs fell behind.
 *
 * Two kinds of helper, each with its own connection to the same file:
 *
 * - Readers (`prewarm`): before a batch of names is applied, the pages its
 *   lookups will touch are read here, several at once. The detector waits for
 *   that without holding its thread; when it then applies the batch the pages
 *   are in the file cache and each lookup costs microseconds. Nothing about
 *   what is stored changes, and a reader that is slow or gone only means the
 *   batch is applied the old way.
 *
 * - One checkpointer: the write-ahead log is folded back into the database
 *   here every few seconds, so a commit on the detector's thread no longer
 *   pays for it (with the log past its automatic limit, as it always was in
 *   production, every commit ran a checkpoint and its disk syncs). While this
 *   thread reports in, the detector turns its own automatic checkpoint off;
 *   if it stops reporting, the detector turns it back on.
 */

const fs = require('fs');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const DEFAULT_READERS = 4;
const DEFAULT_CHECKPOINT_MS = 10_000;
const DEFAULT_PREWARM_TIMEOUT_MS = 15_000;
// The log file is cut back to nothing when it has grown past this and nobody is reading it.
const DEFAULT_TRUNCATE_BYTES = 128 * 1024 ** 2;

function startStoreThreads({
  file, readers = DEFAULT_READERS, checkpointEveryMs = DEFAULT_CHECKPOINT_MS, prewarmTimeoutMs = DEFAULT_PREWARM_TIMEOUT_MS,
  truncateBytes = DEFAULT_TRUNCATE_BYTES, onCheckpoint = () => {}, onError = () => {},
} = {}) {
  const off = { prewarm: async () => false, checkpointAgeMs: () => Infinity, stats: () => null, stop: async () => {} };
  if (!file || file === ':memory:') return off;
  const stats = { readers: 0, requests: 0, keys: 0, timeouts: 0, readMs: 0, checkpoints: 0, lastCheckpoint: null, lastCheckpointAt: null };
  const pending = new Map();
  let nextId = 1;
  let stopped = false;
  const pool = [];
  const spawn = role => {
    const worker = new Worker(__filename, { workerData: { ctStoreThread: role, file, checkpointEveryMs, truncateBytes } });
    worker.unref();
    worker.on('error', error => { if (!stopped) onError(error); });
    return worker;
  };
  for (let i = 0; i < Math.max(0, Math.trunc(readers)); i += 1) {
    const worker = spawn('read');
    const slot = { worker, alive: true };
    worker.on('message', message => {
      const waiter = pending.get(message?.id);
      if (!waiter) return;
      pending.delete(message.id);
      stats.readMs += Number(message.ms) || 0;
      waiter();
    });
    worker.on('exit', () => { slot.alive = false; });
    pool.push(slot);
  }
  stats.readers = pool.length;
  let lastCheckpointAt = 0;
  const checkpointer = checkpointEveryMs > 0 ? spawn('checkpoint') : null;
  checkpointer?.on('message', message => {
    if (message?.error) { onError(new Error(message.error)); return; }
    if (!message?.checkpoint) return;
    lastCheckpointAt = Date.now();
    stats.checkpoints += 1;
    stats.lastCheckpoint = message.checkpoint;
    stats.lastCheckpointAt = new Date(lastCheckpointAt).toISOString();
    onCheckpoint(message.checkpoint);
  });
  checkpointer?.on('exit', () => { lastCheckpointAt = 0; });

  /**
   * Reads the pages behind these keys into the file cache. `keys` is
   * { seenAny: [hash], emitted: [domain], firstSeen: [domain], refreshBefore }. Resolves true
   * when every reader answered, false when there was nothing to do, no reader,
   * or the wait ran out (the caller carries on either way).
   */
  async function prewarm(keys) {
    const live = pool.filter(slot => slot.alive);
    const seenAny = keys?.seenAny || [];
    const emitted = keys?.emitted || [];
    const firstSeen = keys?.firstSeen || [];
    const total = seenAny.length + emitted.length + firstSeen.length;
    if (stopped || !live.length || !total) return false;
    stats.requests += 1;
    stats.keys += total;
    const parts = live.map(() => ({ seenAny: [], emitted: [], firstSeen: [] }));
    seenAny.forEach((key, i) => parts[i % parts.length].seenAny.push(key));
    emitted.forEach((key, i) => parts[i % parts.length].emitted.push(key));
    firstSeen.forEach((key, i) => parts[i % parts.length].firstSeen.push(key));
    let timer;
    const waits = [];
    const ids = [];
    parts.forEach((part, i) => {
      if (!part.seenAny.length && !part.emitted.length && !part.firstSeen.length) return;
      const id = nextId++;
      ids.push(id);
      waits.push(new Promise(resolve => pending.set(id, resolve)));
      live[i].worker.postMessage({ id, ...part, refreshBefore: keys.refreshBefore ?? null });
    });
    const all = Promise.all(waits).then(() => true);
    const expired = new Promise(resolve => { timer = setTimeout(() => resolve(false), prewarmTimeoutMs); });
    const done = await Promise.race([all, expired]);
    clearTimeout(timer);
    if (!done) { stats.timeouts += 1; for (const id of ids) pending.delete(id); }
    return done;
  }

  return {
    prewarm,
    /** How long ago the checkpointer last reported (Infinity: never, or it is gone). */
    checkpointAgeMs: () => (lastCheckpointAt ? Date.now() - lastCheckpointAt : Infinity),
    stats: () => ({ ...stats, readMs: Math.round(stats.readMs) }),
    async stop() {
      stopped = true;
      for (const waiter of pending.values()) waiter();
      pending.clear();
      await Promise.allSettled([...pool.map(slot => slot.worker.terminate()), checkpointer?.terminate()]);
    },
  };
}

function runReader(file) {
  const { openSqlite } = require('./ct-launches');
  let handle = null;
  const open = () => {
    if (handle) return handle;
    const { db } = openSqlite(file, { readonly: true });
    try { db.exec('PRAGMA busy_timeout = 2000'); } catch { /* best effort */ }
    handle = {
      db,
      seenAny: db.prepare('SELECT at FROM seen_any WHERE h = ?'),
      // A sighting older than a day is refreshed by the detector, which moves its entry in this index.
      seenAt: db.prepare('SELECT h FROM seen_any INDEXED BY seen_any_at WHERE at = ? AND h = ?'),
      emitted: db.prepare('SELECT state FROM emitted WHERE domain = ?'),
      firstSeen: db.prepare('SELECT at FROM first_seen WHERE domain = ?'),
    };
    return handle;
  };
  parentPort.on('message', message => {
    const started = performance.now();
    try {
      const q = open();
      const refreshBefore = Number(message.refreshBefore);
      for (const key of message.seenAny || []) {
        const row = q.seenAny.get(key);
        if (row && Number(row.at) < refreshBefore) q.seenAt.get(row.at, key);
      }
      for (const key of message.emitted || []) q.emitted.get(key);
      for (const key of message.firstSeen || []) q.firstSeen.get(key);
    } catch {
      // The store may not exist yet, or be mid-change: the detector reads it itself.
      try { handle?.db.close(); } catch { /* closing */ }
      handle = null;
    }
    parentPort.postMessage({ id: message.id, ms: performance.now() - started });
  });
}

function checkpointOnce(db, file, truncateBytes) {
  const started = Date.now();
  const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() || {};
  let walBytes = null;
  try { walBytes = fs.statSync(`${file}-wal`).size; } catch { /* no log yet */ }
  let truncated = false;
  if (walBytes !== null && walBytes > truncateBytes) {
    // Only when nobody is reading or writing at this instant: it never waits.
    try { truncated = Number((db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() || {}).busy) === 0; } catch { truncated = false; }
  }
  return { busy: Number(row.busy) || 0, logFrames: Number(row.log) || 0, checkpointed: Number(row.checkpointed) || 0, walBytes, truncated, ms: Date.now() - started };
}

function runCheckpointer(file, everyMs, truncateBytes) {
  const { openSqlite } = require('./ct-launches');
  let db = null;
  const run = () => {
    try {
      if (!db) {
        if (!fs.existsSync(file)) { setTimeout(run, everyMs); return; }
        ({ db } = openSqlite(file));
        db.exec('PRAGMA busy_timeout = 0');
        db.exec('PRAGMA wal_autocheckpoint = 0');
      }
      parentPort.postMessage({ checkpoint: checkpointOnce(db, file, truncateBytes) });
    } catch (error) {
      parentPort.postMessage({ error: `checkpoint: ${String(error?.message || error)}` });
      try { db?.close(); } catch { /* closing */ }
      db = null;
    }
    setTimeout(run, everyMs);
  };
  setTimeout(run, Math.min(everyMs, 2000));
}

if (!isMainThread && workerData && workerData.ctStoreThread === 'read') runReader(workerData.file);
if (!isMainThread && workerData && workerData.ctStoreThread === 'checkpoint') runCheckpointer(workerData.file, workerData.checkpointEveryMs, workerData.truncateBytes);

module.exports = { startStoreThreads, checkpointOnce };
