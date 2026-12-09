'use strict';

// Site watch: every registered name containing a watched keyword is looked at
// once a day, whatever its age, and a name is published the day its site turns
// from nothing (no DNS, parked, for sale, a placeholder, a redirect elsewhere)
// into a built one. The certificate reader and the zone tapes only see NEW
// names and NEW certificates; a name registered years ago that keeps its
// nameservers and its certificate and then gets a site is seen by neither.
//
// The list comes with the day's tape: <universeDir>/<day>/tape/watch.tsv,
// `label<TAB>zone,zone` for every name of every zone containing one of
// DOMAINSCOUT_LIVE_WATCH_KEYWORDS (written by the universe summary build, the
// one place all names pass through). State is one row a name in the launch
// store (table `watch`).
//
// A name's first definitive look is its baseline and publishes nothing: a site
// that was already there did not go live today. A look that could not tell
// (timeout, 403, 5xx) changes nothing. Later, none -> built publishes, unless
// the name was built within the last REBUILT_AFTER_MS (a site that was down
// for a day did not go live either).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');

const DAY_MS = 86400000;
const WATCH_FILE = 'watch.tsv';
const REBUILT_AFTER_MS = 30 * DAY_MS;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** built | none | unknown, from one classified look (the feed's own bar for a publishable site). */
function watchState(classified) {
  if (!classified) return 'unknown';
  if (classified.class === 'built') return !classified.spam && classified.titleReal && classified.title ? 'built' : 'none';
  if (classified.class === 'error') return /^dns\b/.test(String(classified.reason || '')) ? 'none' : 'unknown';
  return 'none';
}

function openWatchStore(db) {
  db.exec('CREATE TABLE IF NOT EXISTS watch (domain TEXT PRIMARY KEY, state TEXT NOT NULL, checked_at INTEGER NOT NULL, built_at INTEGER) WITHOUT ROWID');
  const get = db.prepare('SELECT state, checked_at, built_at FROM watch WHERE domain = ?');
  const put = db.prepare(`INSERT INTO watch (domain, state, checked_at, built_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at, built_at = excluded.built_at`);
  const touch = db.prepare('UPDATE watch SET checked_at = ? WHERE domain = ?');
  const counts = db.prepare("SELECT COUNT(*) AS names, SUM(state = 'built') AS built FROM watch");
  return {
    checkedAt: domain => { const row = get.get(domain); return row ? Number(row.checked_at) : null; },
    /** Records one look; true when the name went from no site to a built one and should be published. */
    record: (domain, state, now) => {
      const row = get.get(domain);
      if (state === 'unknown') {
        if (row) touch.run(now, domain); else put.run(domain, 'unknown', now, null);
        return false;
      }
      const builtBefore = row && row.built_at !== null ? Number(row.built_at) : null;
      const wentLive = !!row && row.state === 'none' && state === 'built' && (builtBefore === null || now - builtBefore > REBUILT_AFTER_MS);
      put.run(domain, state, now, state === 'built' ? now : builtBefore);
      return wentLive;
    },
    counts: () => { const row = counts.get(); return { names: Number(row.names) || 0, built: Number(row.built) || 0 }; },
  };
}

/** The newest day whose tape carries a watch list: { day, file, stat } or null. */
async function latestWatchList(universeDir) {
  let entries = [];
  try { entries = await fsp.readdir(universeDir, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const days = entries.filter(e => e.isDirectory() && DAY_PATTERN.test(e.name)).map(e => e.name).sort().reverse();
  for (const day of days.slice(0, 14)) {
    const file = path.join(universeDir, day, 'tape', WATCH_FILE);
    try { return { day, file, stat: await fsp.stat(file) }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}

/** Names of a watch list, one at a time: `label<TAB>zone,zone` -> label.zone for each zone. */
async function* watchNames(file) {
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line || line[0] === '#') continue;
    const [label, zones] = line.split('\t');
    if (!label || !zones) continue;
    for (const raw of zones.split(',')) {
      const zone = raw.trim().toLowerCase().replace(/^\.+/, '');
      const name = `${label.toLowerCase()}.${zone}`;
      if (zone && /^[a-z0-9.-]+$/.test(name)) yield { domain: name, zone };
    }
  }
}

module.exports = { WATCH_FILE, REBUILT_AFTER_MS, watchState, openWatchStore, latestWatchList, watchNames };
