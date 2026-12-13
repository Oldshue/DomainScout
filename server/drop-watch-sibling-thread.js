'use strict';

// Marks the registry drop watch's names whose label is delegated today in
// another observed zone (for a .co watch: the same label live in .ai, .io, ...).
//
// Two effects, both written straight to domains.db in small transactions:
//   1. the name's first registry look moves ahead of the rest of the backlog,
//      so the names worth reading are checked first;
//   2. sibling_tld_status gets "label is taken in that extension" with the
//      observed zone as its source, so the taken-in filter matches the row the
//      moment it is shown instead of waiting for the extension check queue.
//
// As a module it exports markSiblings. Started as a node:worker_threads Worker
// it reads workerData { dbPath, tld, siblingZones, backlogPriority,
// siblingPriority } and posts { type: 'done', result } once. The rosters are a
// million names each, so this never runs on the server's main thread.

const { isMainThread, parentPort, workerData } = require('node:worker_threads');

const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const pause = ms => { if (ms > 0) Atomics.wait(sleepCell, 0, 0, ms); };

/** Labels delegated in an observed zone within `sinceDays` of its last observed day. */
async function loadDelegatedLabels(zone, { env = process.env, sinceDays = 2 } = {}) {
  const observed = require('./observed-zones');
  const store = require('./recent-registration-corpus').createS3ObjectStore(env);
  const prefix = env.DOMAINSCOUT_UNIVERSE_S3_PREFIX || require('./universe-snapshots').PREFIX;
  const roster = await observed.loadRoster(store, prefix, zone);
  const labels = new Set();
  if (!roster.lastObservedDay) return labels;
  const cutoff = new Date(Date.parse(`${roster.lastObservedDay}T00:00:00Z`) - sinceDays * 86400000).toISOString().slice(0, 10);
  const suffix = `.${zone}`;
  for (const [name, entry] of roster.names) {
    if (!entry.lastDelegated || entry.lastDelegated < cutoff || !name.endsWith(suffix)) continue;
    const label = name.slice(0, -suffix.length);
    if (label && !label.includes('.')) labels.add(label);
  }
  return labels;
}

async function markSiblings({
  dbPath, db: givenDb = null, tld, siblingZones = [], backlogPriority, siblingPriority,
  loadLabels = loadDelegatedLabels, now = () => Date.now(), chunk = 500, pauseMs = 15,
}) {
  const zones = {};
  const byLabel = new Map();
  for (const zone of siblingZones) {
    if (zone === tld) continue;
    const labels = await loadLabels(zone);
    zones[zone] = labels.size;
    for (const label of labels) {
      const held = byLabel.get(label);
      if (held) held.push(zone); else byLabel.set(label, [zone]);
    }
  }
  const result = { tld, zones, matched: 0, prioritized: 0, recorded: 0 };
  if (!byLabel.size) return result;

  const db = givenDb || new (require('better-sqlite3'))(dbPath, { fileMustExist: true });
  try {
    if (!givenDb) db.pragma('busy_timeout = 30000');
    const suffix = `.${tld}`;
    const matches = [];
    for (const row of db.prepare('SELECT domain FROM registry_drop_watch WHERE tld = ? AND closed_at IS NULL').iterate(tld)) {
      const held = byLabel.get(row.domain.slice(0, -suffix.length));
      if (held) matches.push([row.domain, held]);
    }
    result.matched = matches.length;
    const prioritize = db.prepare(`
      UPDATE registry_drop_watch SET priority = ?
      WHERE domain = ? AND closed_at IS NULL AND stage = 'new' AND priority = ?
    `);
    const hasSiblingTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sibling_tld_status'").get());
    const record = hasSiblingTable ? db.prepare(`
      INSERT INTO sibling_tld_status (base_name, tld, status, source, checked_at)
      VALUES (?, ?, 'taken', 'observed-zone', ?)
      ON CONFLICT(base_name, tld) DO UPDATE SET status = 'taken', source = excluded.source, checked_at = excluded.checked_at
      WHERE sibling_tld_status.status <> 'taken' OR sibling_tld_status.checked_at < excluded.checked_at
    `) : null;
    const at = stamp(now());
    for (let start = 0; start < matches.length; start += chunk) {
      const part = matches.slice(start, start + chunk);
      db.transaction(() => {
        for (const [domain, held] of part) {
          result.prioritized += prioritize.run(siblingPriority, domain, backlogPriority).changes;
          if (record) for (const zone of held) result.recorded += record.run(domain.slice(0, -suffix.length), `.${zone}`, at).changes;
        }
      }).immediate();
      pause(pauseMs);
    }
    return result;
  } finally {
    if (!givenDb) db.close();
  }
}

module.exports = { markSiblings, loadDelegatedLabels };

if (!isMainThread && workerData && workerData.dropWatchSiblings) {
  markSiblings(workerData).then(result => parentPort.postMessage({ type: 'done', result }));
}
