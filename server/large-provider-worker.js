'use strict';

const { parentPort } = require('worker_threads');
require('./provider-snapshot-registry');
const {
  listLargeProviderStreams,
  readLargeProviderSnapshotIndex,
  releaseLargeProviderSnapshotCaches,
} = require('./large-provider-snapshot');
const {
  buildPageFromIndex,
  extensionLowerBoundForRow,
  prepareSparseEvidenceIndex,
} = require('./godaddy-query');
const { scanLargeProviderIndex } = require('./large-provider-scan');
const { buildExplicitSiblingEvidence } = require('./sibling-evidence');

const EVIDENCE_SET_CACHE_MAX = 16;
const _evidenceSetCache = new Map();
let _activeSnapshotStream = null;

function retainOnlySnapshotStream(stream) {
  if (_activeSnapshotStream === stream) return;
  for (const registered of listLargeProviderStreams()) {
    if (registered !== stream) releaseLargeProviderSnapshotCaches(registered);
  }
  _activeSnapshotStream = stream;
}

function getOrStoreEvidenceSets(takenInEvidence) {
  const tlds = takenInEvidence.tlds;
  const cacheKey = takenInEvidence.evidenceCacheKey || null;
  if (takenInEvidence.useCachedSets && cacheKey) {
    const cached = _evidenceSetCache.get(cacheKey);
    if (!cached) return null;
    // Refresh LRU position
    _evidenceSetCache.delete(cacheKey);
    _evidenceSetCache.set(cacheKey, cached);
    return cached;
  }
  const sets = tlds.map(tld => new Set(takenInEvidence.baseNamesByTld?.[tld] || []));
  if (cacheKey) {
    if (_evidenceSetCache.has(cacheKey)) _evidenceSetCache.delete(cacheKey);
    _evidenceSetCache.set(cacheKey, sets);
    if (_evidenceSetCache.size > EVIDENCE_SET_CACHE_MAX) {
      const oldest = _evidenceSetCache.keys().next().value;
      if (oldest !== undefined) _evidenceSetCache.delete(oldest);
    }
  }
  return sets;
}

parentPort.on('message', (msg) => {
  const { id } = msg || {};
  try {
    retainOnlySnapshotStream(msg.stream);
    const index = readLargeProviderSnapshotIndex(msg.stream);
    if (!index) {
      parentPort.postMessage({ id, ok: true, missing: true });
      return;
    }
    if (msg.operation === 'warm') {
      const prepared = prepareSparseEvidenceIndex(index);
      parentPort.postMessage({ id, ok: true, generatedAt: index.generatedAt, prepared });
      return;
    }
    if (msg.operation === 'scan') {
      const result = scanLargeProviderIndex(index, msg.scan);
      parentPort.postMessage({ id, ok: true, ...result });
      return;
    }
    let evidence = null;
    if (msg.takenInEvidence && Array.isArray(msg.takenInEvidence.tlds)) {
      const sets = getOrStoreEvidenceSets(msg.takenInEvidence);
      if (!sets) {
        parentPort.postMessage({ id, ok: false, error: 'evidence-cache-miss' });
        return;
      }
      evidence = {
        tlds: msg.takenInEvidence.tlds,
        sets,
        baseMetadata: msg.takenInEvidence.baseMetadata || {},
        coverageComplete: msg.takenInEvidence.coverageComplete === true,
      };
    }
    const { total, pageRows, generatedAt } = buildPageFromIndex(index, msg.query, {
      sortBy: msg.sortBy,
      sortDir: msg.sortDir,
      pageNum: msg.pageNum,
      limitNum: msg.limitNum,
      dateWindow: msg.dateWindow,
      dateFilterIgnoredReason: msg.dateFilterIgnoredReason,
      overrides: msg.overrides,
      nowMs: msg.nowMs,
      maxAgeMs: msg.maxAgeMs,
      takenInBaseSets: evidence?.sets || null,
      extensionEvidenceByBase: evidence?.baseMetadata || null,
      sortValuesByBase: msg.sortBy === 'tlds_taken' && evidence
        ? Object.fromEntries(Object.entries(evidence.baseMetadata).map(([base, metadata]) => [base, metadata.tldsTaken ?? metadata.tldsLowerBound]))
        : null,
    });
    const outputRows = evidence ? pageRows.map(row => {
      const domain = String(row.domain || '');
      const dot = domain.indexOf('.');
      const base = (dot === -1 ? domain : domain.slice(0, dot)).toLowerCase();
      const takenCount = evidence.sets.reduce((count, set) => count + (set.has(base) ? 1 : 0), 0);
      const metadata = evidence.baseMetadata[base] || null;
      return {
        ...row,
        tlds_taken: metadata ? (metadata.tldsVerified ? metadata.tldsTaken : null) : (row.tlds_taken ?? null),
        tlds_lower_bound: metadata && !metadata.tldsVerified
          ? extensionLowerBoundForRow(row, metadata)
          : (row.tlds_lower_bound ?? null),
        tlds_checked_at: metadata?.tldsCheckedAt ?? null,
        tlds_verified: metadata?.tldsVerified === true,
        tlds_all_count: metadata?.tldsAllCount ?? null,
        tlds_source: metadata?.tldsSource ?? null,
        taken_in_count: takenCount,
        taken_in_checked_count: takenCount,
        taken_in_evidence: buildExplicitSiblingEvidence(row, evidence),
      };
    }) : pageRows;
    parentPort.postMessage({ id, ok: true, total, pageRows: outputRows, generatedAt, takenInTlds: evidence?.tlds || null });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: String(error?.message || error).slice(0, 1000) });
  }
});
