'use strict';

// Extension evidence for one page of names: the reads behind the "extensions
// taken" column on every list (auction lists, Research, agent candidates).
//
// readPageExtensionEvidence is plain synchronous SQLite over domains.db plus
// the zone-truth lookup. It runs in a domains.db read lane (db-read-worker
// operation 'tld.page-evidence') so a cold page never holds the request
// thread; the web process materializes the returned plain data onto its rows.
// The same function serves the synchronous callers that cannot await.
//
// The result is evidence only. Projecting receipts and deciding what a row
// displays stays with the caller, so both paths produce identical rows.

const { readPositiveProgress } = require('./nameverse-coverage');
const { zoneTruthDataDir } = require('./zone-truth');

// Zone membership in a read lane comes straight from the read-only universe
// summary. The lane never resolves zone truth itself: that would open the
// legacy zone index (a writable handle that runs migrations) in a second
// thread. The caller says which source is current; for anything other than
// the summary the lane leaves the lookup to the caller (indexedPending).
function summaryLookup(batch) {
  const handle = require('./universe-summary').openUniverseSummary(zoneTruthDataDir());
  if (!handle) throw new Error('universe summary is not available to the read lane');
  return handle.lookupMany(batch);
}

const BATCH = 900;
const MAX_BASES = 5000;

/**
 * params: { bases: string[], universe: { id, version, count, tlds },
 *           zone: { source, asOf } } (the caller's current zone truth).
 * options.lookupIndexed(batch) -> Map(base -> { tld_list }) replaces the
 * read-lane lookup (the request-thread form passes its own zone truth).
 * Returns { receipts: { [base]: row }, supplemental: { [base]: string[] },
 *           indexed: { [base]: tldList }, indexedAsOf, indexedError, indexedPending }.
 */
function readPageExtensionEvidence(db, params = {}, { lookupIndexed = null } = {}) {
  const bases = [...new Set((Array.isArray(params.bases) ? params.bases : []).filter(Boolean))].slice(0, MAX_BASES);
  const universe = params.universe || {};
  const receipts = {};
  const supplemental = {};
  const indexed = {};
  const zone = params.zone || {};
  const lookup = lookupIndexed || (zone.source === 'universe-summary' ? summaryLookup : null);
  const indexedAsOf = zone.asOf || null;
  let indexedError = null;
  for (let i = 0; i < bases.length; i += BATCH) {
    const batch = bases.slice(i, i + BATCH);
    const placeholders = batch.map(() => '?').join(',');
    // Most provider-page labels have never received a whole-root Nameverse receipt.
    // Randomly probing the 27GB receipt table for every miss made a cold 250-row page
    // spend seconds on disk seeks. Completion already publishes into the compact
    // base_tld_counts projection atomically, so use that covering table to identify
    // the tiny receipt-bearing subset before touching tld_check_cache. This preserves
    // every exact receipt while making the common all-miss page bounded and quick.
    const receiptCandidates = db.prepare(`
      SELECT base_name
      FROM base_tld_counts
      WHERE base_name IN (${placeholders})
        AND (source = 'nameverse-complete' OR source = ?)
    `).all(...batch, `nameverse:${universe.version}`).map(row => row.base_name);
    if (receiptCandidates.length) {
      const receiptPlaceholders = receiptCandidates.map(() => '?').join(',');
      const rows = db.prepare(`
        SELECT *
        FROM tld_check_cache INDEXED BY sqlite_autoindex_tld_check_cache_1
        WHERE universe_id = ?
          AND universe_version = ?
          AND checked_count = total_count
          AND total_count = ?
          AND coverage_status = 'complete'
          AND failures_json = '[]'
          AND base_name IN (${receiptPlaceholders})
      `).all(universe.id, universe.version, universe.count, ...receiptCandidates);
      for (const row of rows) receipts[row.base_name] = row;
    }
    for (const [base, tlds] of readPositiveProgress(db, batch, universe)) {
      supplemental[base] = [...tlds];
    }
    // Whole-root evidence above is fenced by the current resolver semantics.
    // The legacy inverted index also contains receipts from older semantics;
    // never let those reintroduce wildcard/alias positives into the page. Focused
    // NS checks have independent provenance and a base-first primary key.
    const supplementalRows = db.prepare(`
      SELECT base_name, tld
      FROM sibling_tld_status
      WHERE base_name IN (${placeholders}) AND status = 'taken'
    `).all(...batch);
    for (const row of supplementalRows) {
      if (!supplemental[row.base_name]) supplemental[row.base_name] = [];
      supplemental[row.base_name].push(row.tld);
    }
    if (lookup && !indexedError) {
      try {
        for (const [base, row] of lookup(batch)) indexed[base] = row.tld_list;
      } catch (err) {
        indexedError = String((err && err.message) || err);
      }
    }
  }
  return { receipts, supplemental, indexed, indexedAsOf, indexedError, indexedPending: !lookup || !!indexedError };
}

module.exports = { readPageExtensionEvidence, MAX_BASES };
