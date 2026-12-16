'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const {
  readIndexedLiveSiblingSites,
  readMaterializedExtensionEvidence,
} = require('./portfolio-radar-indexes');

try {
  const database = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  let extensionEvidenceByBase;
  try {
    database.pragma('query_only = ON');
    extensionEvidenceByBase = readMaterializedExtensionEvidence(database, workerData.bases);
  } finally {
    database.close();
  }
  // Preserve the exact extension projection even when the independent live-site
  // store is cold or contended long enough to hit the caller's hard deadline.
  parentPort.postMessage({
    stage: 'extensions',
    extensionEvidence: [...extensionEvidenceByBase.entries()],
  });
  const domainsByBase = new Map();
  for (const base of workerData.bases) {
    const evidenceTlds = extensionEvidenceByBase.get(base)?.tlds || [];
    const tlds = [...new Set([...evidenceTlds, ...workerData.commonSiblingTlds])];
    domainsByBase.set(base, tlds.map(tld => `${base}${tld}`));
  }
  const liveEvidence = readIndexedLiveSiblingSites(workerData.universeDir, domainsByBase, { days: 7 });
  parentPort.postMessage({
    stage: 'complete',
    ok: true,
    extensionEvidence: [...extensionEvidenceByBase.entries()],
    liveSites: [...liveEvidence.sitesByBase.entries()],
    liveReceipts: liveEvidence.receipts,
  });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message || error).slice(0, 1000) });
}
