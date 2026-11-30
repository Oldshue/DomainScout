'use strict';

// Sale Watch site sweep: every name that left a seller has its site looked at
// about once a day, so a sale is seen the day its site goes up.
//
// The probe wave (sale-watch-reconstruction.js runProbeWave) does a full
// adjudication per name: site, registry record, mail, nameservers. It managed
// about 500,000 names a day against 2.16 million due (2026-11-30), so a name
// off its seller waited weeks between looks and a site built in between went
// unseen (computefactory.com). The registry lookups are what bound it.
//
// The sweep does only the cheap part: one page load per name, with the wave's
// own reader (sale-watch-discovery.js inspectHomepage) so "is this a working
// site" has one definition. It decides nothing. When a name shows a working
// site that the sweep had not seen before, the name is put at the front of the
// probe queue (next_probe_at = now, probe_priority = -1) and the wave does the
// full adjudication on its next run.
//
// It walks sale_watch_candidates in rowid order from a saved cursor (the
// table's own storage order: sequential reads, no index, no sort), so each
// cycle covers every eligible name once. Its own state is one narrow table. It runs in a child process
// (db-jobs 'sale-watch-site-sweep'), never on the request thread.

const SWEEP_TABLE = 'sale_watch_site_sweep';
const META_TABLE = 'sale_watch_site_sweep_meta';
// Off a seller and not on another seller or parking platform: where a buyer builds.
const WATCHED_STATES = Object.freeze(['exited', 'probing', 'detected', 'transferring']);
const DEFAULTS = Object.freeze({ budgetMs: 8 * 60000, concurrency: 48, batch: 2000, timeoutMs: 8000, maxAgeDays: 180, recheckHours: 20, builtRecheckDays: 7 });

function ensureSweepSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${SWEEP_TABLE} (domain TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, site INTEGER NOT NULL, title TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  `);
}

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

/** True when the wave's site reader saw a working site (not parked, for sale, a placeholder or an error). */
function workingSite(homepage) {
  return !!(homepage && homepage.active === true && !homepage.parked && !homepage.placeholder && !homepage.error);
}

async function mapLimit(values, limit, mapper) {
  const out = new Array(values.length);
  let next = 0;
  const run = async () => { for (;;) { const i = next; next += 1; if (i >= values.length) return; out[i] = await mapper(values[i], i); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, values.length)) }, run));
  return out;
}

/**
 * Sweeps for up to budgetMs. Returns { examined, checked, built, promoted,
 * cycles, cursor, ms }. `inspect(domain, { timeoutMs })` defaults to the
 * wave's inspectHomepage; `clock()` is injectable for tests.
 */
async function runSiteSweep(db, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const clock = typeof o.clock === 'function' ? o.clock : Date.now;
  const inspect = o.inspect || ((domain, opts) => require('./sale-watch-discovery').inspectHomepage(domain, fetch, opts));
  ensureSweepSchema(db);
  const metaGet = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`);
  const metaSet = db.prepare(`INSERT INTO ${META_TABLE}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const page = db.prepare('SELECT rowid AS id, domain, state, exit_observed_day FROM sale_watch_candidates WHERE rowid > ? ORDER BY rowid LIMIT ?');
  const seen = db.prepare(`SELECT checked_at, site FROM ${SWEEP_TABLE} WHERE domain = ?`);
  const save = db.prepare(`INSERT INTO ${SWEEP_TABLE}(domain, checked_at, site, title) VALUES (?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET checked_at = excluded.checked_at, site = excluded.site, title = excluded.title`);
  const promote = db.prepare(`UPDATE sale_watch_candidates SET next_probe_at = ?, probe_priority = -1 WHERE domain = ? AND state IN (${WATCHED_STATES.map(() => '?').join(',')})`);
  const started = clock();
  const counts = { examined: 0, checked: 0, built: 0, promoted: 0, cycles: 0 };
  let cursor = Number((metaGet.get('cursor') || {}).value) || 0;
  while (clock() - started < o.budgetMs) {
    const rows = page.all(cursor, o.batch);
    if (!rows.length) {
      cursor = 0;
      counts.cycles += 1;
      metaSet.run('cursor', String(cursor));
      metaSet.run('cycle_completed_at', new Date(clock()).toISOString());
      if (counts.cycles > 1 || !counts.examined) break; // an empty table, or twice round in one run
      continue;
    }
    counts.examined += rows.length;
    const nowMs = clock();
    const oldest = isoDay(nowMs - o.maxAgeDays * 86400000);
    const due = [];
    for (const row of rows) {
      if (!WATCHED_STATES.includes(row.state)) continue;
      if (!row.exit_observed_day || row.exit_observed_day < oldest) continue;
      const prior = seen.get(row.domain);
      if (prior) {
        const age = nowMs - Number(prior.checked_at);
        // A site already seen is the wave's to follow; the sweep looks again weekly in case it came down.
        if (age < (prior.site ? o.builtRecheckDays * 86400000 : o.recheckHours * 3600000)) continue;
      }
      due.push({ domain: row.domain, wasBuilt: !!(prior && prior.site) });
    }
    const results = await mapLimit(due, o.concurrency, async item => {
      let homepage = null;
      try { homepage = await inspect(item.domain, { timeoutMs: o.timeoutMs }); } catch (_) { homepage = null; }
      return { ...item, built: workingSite(homepage), title: homepage && homepage.title ? String(homepage.title).slice(0, 200) : null };
    });
    const at = clock();
    const atIso = new Date(at).toISOString();
    db.transaction(() => {
      for (const r of results) {
        save.run(r.domain, at, r.built ? 1 : 0, r.title);
        if (r.built) counts.built += 1;
        if (r.built && !r.wasBuilt) counts.promoted += Number(promote.run(atIso, r.domain, ...WATCHED_STATES).changes) || 0;
      }
      cursor = rows[rows.length - 1].id;
      metaSet.run('cursor', String(cursor));
    }).immediate();
    counts.checked += results.length;
    await new Promise(resolve => setImmediate(resolve));
  }
  return { ...counts, cursor, ms: clock() - started };
}

/** { cursor, cycleCompletedAt, checked, built } for health. Read-only; all primary-key or tiny reads. */
function sweepStatus(db) {
  try {
    const meta = Object.fromEntries(db.prepare(`SELECT key, value FROM ${META_TABLE}`).all().map(r => [r.key, r.value]));
    return { cursor: Number(meta.cursor) || 0, cycleCompletedAt: meta.cycle_completed_at || null, lastRun: meta.last_run ? JSON.parse(meta.last_run) : null };
  } catch (_) { return { cursor: 0, cycleCompletedAt: null, lastRun: null }; }
}

module.exports = { SWEEP_TABLE, META_TABLE, WATCHED_STATES, DEFAULTS, ensureSweepSchema, runSiteSweep, sweepStatus, workingSite };
