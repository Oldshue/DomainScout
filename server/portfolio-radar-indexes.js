'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { dbPath } = require('./live-sites-public-store');

function normalizedTld(value) {
  const clean = String(value || '').trim().toLowerCase().replace(/^\./, '');
  return clean && clean.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? `.${clean}`
    : null;
}

function addEvidence(target, base, tld, asOf = null) {
  const normalized = normalizedTld(tld);
  if (!base || !normalized) return;
  let row = target.get(base);
  if (!row) {
    row = { tlds: new Set(), complete: false, asOf: null, source: 'materialized-index' };
    target.set(base, row);
  }
  row.tlds.add(normalized);
  if (asOf && (!row.asOf || String(asOf) > row.asOf)) row.asOf = String(asOf);
}

// Every statement below is a point/range lookup on an existing base-name index.
// No request is allowed to create an index, scan every zone, or launch evidence work.
function readMaterializedExtensionEvidence(database, baseNames, { batchSize = 500 } = {}) {
  const bases = [...new Set((baseNames || []).map(value => String(value || '').toLowerCase()).filter(value => /^[a-z0-9-]{1,63}$/.test(value)))];
  const evidence = new Map();
  for (let offset = 0; offset < bases.length; offset += batchSize) {
    const batch = bases.slice(offset, offset + batchSize);
    const marks = batch.map(() => '?').join(',');
    for (const row of database.prepare(`SELECT base_name,tld,discovered_at FROM domains INDEXED BY idx_base_name WHERE base_name IN (${marks})`).all(...batch)) {
      addEvidence(evidence, row.base_name, row.tld, row.discovered_at);
    }
    for (const row of database.prepare(`SELECT base_name,tld,checked_at FROM sibling_tld_status WHERE base_name IN (${marks}) AND status='taken'`).all(...batch)) {
      addEvidence(evidence, row.base_name, row.tld, row.checked_at);
    }
    for (const row of database.prepare(`SELECT base_name,tld FROM cctld_taken_idx INDEXED BY idx_cctld_taken_base WHERE base_name IN (${marks})`).all(...batch)) {
      addEvidence(evidence, row.base_name, row.tld);
    }
    let receipts = [];
    try {
      receipts = database.prepare(`SELECT * FROM tld_check_cache WHERE base_name IN (${marks})`).all(...batch);
    } catch { receipts = []; }
    for (const receipt of receipts) {
      let taken = [];
      try { taken = JSON.parse(receipt.taken_json || '[]'); } catch { taken = []; }
      for (const tld of taken) addEvidence(evidence, receipt.base_name, tld, receipt.completed_at || receipt.checked_at);
      const row = evidence.get(receipt.base_name);
      const complete = (receipt.coverage_status === 'complete' || receipt.checked_count == null)
        && Number(receipt.all_count ?? receipt.total_count) > 0
        && Number(receipt.count ?? taken.length) === taken.length;
      if (row && complete) {
        row.complete = true;
        row.source = 'complete-nameverse-receipt';
      }
    }
  }
  for (const row of evidence.values()) row.tlds = [...row.tlds].sort();
  return evidence;
}

function latestUniverseDays(universeDir, limit = 7) {
  try {
    return fs.readdirSync(universeDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
      .map(entry => entry.name).sort().reverse().slice(0, limit);
  } catch { return []; }
}

// Reads only exact sibling FQDNs already materialized by the live-sites stage. Older
// stores without the domain index are skipped and reported partial; an HTTP request
// never builds that index or falls back to a scan.
function readIndexedLiveSiblingSites(universeDir, domainsByBase, { days = 7 } = {}) {
  const sitesByBase = new Map();
  const receipts = [];
  const wanted = new Map();
  for (const [base, domains] of domainsByBase || []) {
    for (const domain of domains || []) wanted.set(String(domain).toLowerCase(), base);
  }
  const names = [...wanted.keys()];
  for (const day of latestUniverseDays(universeDir, days)) {
    const file = dbPath(universeDir, day);
    if (!fs.existsSync(file)) {
      receipts.push({ day, complete: false, indexed: false, reason: 'live-sites store missing' });
      continue;
    }
    const store = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const indexed = Boolean(store.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='projection_rows_domain'").get());
      if (!indexed) {
        receipts.push({ day, complete: false, indexed: false, reason: 'exact-domain index not published yet' });
        continue;
      }
      for (let offset = 0; offset < names.length; offset += 500) {
        const batch = names.slice(offset, offset + 500);
        if (!batch.length) continue;
        const marks = batch.map(() => '?').join(',');
        const rows = store.prepare(`
          SELECT domain,day,title,url,observed_at AS observedAt
          FROM projection_rows INDEXED BY projection_rows_domain
          WHERE domain IN (${marks})
          ORDER BY domain, observed_at DESC
        `).all(...batch);
        for (const row of rows) {
          const base = wanted.get(String(row.domain).toLowerCase());
          if (!base) continue;
          if (!sitesByBase.has(base)) sitesByBase.set(base, []);
          const list = sitesByBase.get(base);
          if (!list.some(item => item.domain === row.domain)) list.push(row);
        }
      }
      receipts.push({ day, complete: true, indexed: true });
    } catch (error) {
      receipts.push({ day, complete: false, indexed: false, reason: String(error.message || error).slice(0, 160) });
    } finally {
      store.close();
    }
  }
  return { sitesByBase, receipts };
}

module.exports = {
  addEvidence,
  latestUniverseDays,
  readIndexedLiveSiblingSites,
  readMaterializedExtensionEvidence,
};
