'use strict';

// Keeps snapshot-complete sibling-TLD scans (server/market-sibling-scan-worker.js)
// running until they finish. The worker is one attempt; this owns the lane:
//
//   * a scan that ends without a complete receipt for its snapshot is retried
//     with backoff until it completes (a watched scan forever; an on-demand
//     scan until its snapshot is superseded);
//   * a watched scan is started for every new provider snapshot without
//     anyone opening the view, including after a restart or a failed attempt;
//   * the failure reason, attempt count and next attempt are kept for health.
//
// 2026-11-29: every attempt for two days died on "database is locked" (boot
// maintenance and other writers held domains.db past the worker's 30 s busy
// timeout), nothing started another attempt, and the "taken in .ai" view sat
// on a lower bound of 4 names out of 374,694 candidates.
//
// Pure of process, database and timers: everything is injected, so tests drive
// it with fakes and requiring this file starts nothing.

const { failureBackoffMs } = require('./heavy-job-gate');

const DEFAULT_BACKOFF = { baseMs: 60_000, capMs: 30 * 60_000 };
const DEFAULT_OVERDUE_MS = 3 * 60 * 60_000;

function specKey(spec) {
  return `${spec.stream}|${spec.sourceTlds}|${spec.targetTlds}|${spec.dateWindow || ''}`;
}

function createMarketSiblingScanSupervisor({
  startScan,          // (spec, meta, reason) => { started, running, queued, disabled, error }
  readState,          // spec => market_sibling_scan row or null
  getMeta,            // stream => { snapshotSha256, generatedAt } or null
  isActive,           // spec => true while a worker for it is waiting or running
  now = Date.now,
  backoff = DEFAULT_BACKOFF,
  overdueMs = DEFAULT_OVERDUE_MS,
  log = console,
} = {}) {
  for (const [name, fn] of Object.entries({ startScan, readState, getMeta, isActive })) {
    if (typeof fn !== 'function') throw new Error(`${name} is required`);
  }
  const entries = new Map();

  function entryFor(spec, { watched = false } = {}) {
    const key = specKey(spec);
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        spec: { stream: spec.stream, sourceTlds: spec.sourceTlds, targetTlds: spec.targetTlds, dateWindow: spec.dateWindow || null },
        watched: false,
        snapshotSha256: null,
        failures: 0,
        attempts: 0,
        lastError: null,
        lastFailureAt: null,
        lastAttemptAt: null,
        lastCompletedAt: null,
        notBeforeMs: 0,
      };
      entries.set(key, entry);
    }
    if (watched) entry.watched = true;
    return entry;
  }

  function completeFor(spec, meta) {
    const state = readState(spec);
    return Boolean(
      state && meta?.snapshotSha256 && state.status === 'complete' &&
      state.snapshot_sha256 === meta.snapshotSha256 &&
      Number(state.checked_count) === Number(state.pair_count) &&
      Number(state.unknown_count) === 0
    );
  }

  // A new snapshot is a new body of work: its first attempt is never delayed by
  // the previous snapshot's failures.
  function followSnapshot(entry, meta) {
    const sha = meta?.snapshotSha256 || null;
    if (sha && entry.snapshotSha256 !== sha) {
      entry.snapshotSha256 = sha;
      entry.failures = 0;
      entry.notBeforeMs = 0;
      entry.lastError = null;
      entry.lastFailureAt = null;
    }
  }

  /** Register a scan that must be complete for every snapshot of its stream. */
  function watch(spec) {
    return entryFor(spec, { watched: true });
  }

  /** The starter reports that it launched (or queued) an attempt. */
  function noteStarted(spec, meta) {
    const entry = entryFor(spec);
    followSnapshot(entry, meta);
    entry.attempts += 1;
    entry.lastAttemptAt = new Date(now()).toISOString();
  }

  /**
   * The starter reports that an attempt ended. Completion is judged from the
   * stored receipt for the CURRENT snapshot, never from the exit code: a worker
   * that exits 0 because another process held its lock has completed nothing.
   */
  function noteTerminal(spec, { error = null } = {}) {
    const entry = entryFor(spec);
    const meta = getMeta(spec.stream);
    if (completeFor(spec, meta)) {
      followSnapshot(entry, meta);
      entry.failures = 0;
      entry.notBeforeMs = 0;
      entry.lastError = null;
      entry.lastCompletedAt = new Date(now()).toISOString();
      if (!entry.watched) entries.delete(specKey(spec));
      return { complete: true };
    }
    const stored = readState(spec);
    const reason = String(error || stored?.error || 'worker ended without a complete receipt for the current snapshot');
    entry.failures += 1;
    entry.lastError = reason;
    entry.lastFailureAt = new Date(now()).toISOString();
    entry.notBeforeMs = now() + failureBackoffMs(entry.failures, backoff);
    log.warn(`[MarketSibling] scan ${specKey(spec)} failed (attempt ${entry.attempts}, ${entry.failures} in a row): ${reason}; next attempt after ${new Date(entry.notBeforeMs).toISOString()}`);
    return { complete: false, failures: entry.failures, nextAttemptAt: new Date(entry.notBeforeMs).toISOString() };
  }

  /** Start every tracked scan that is incomplete, idle and past its backoff. */
  function tick() {
    const started = [];
    for (const [key, entry] of entries) {
      const meta = getMeta(entry.spec.stream);
      if (!meta?.snapshotSha256) continue;
      if (!entry.watched && entry.snapshotSha256 && entry.snapshotSha256 !== meta.snapshotSha256) {
        // An on-demand scan belongs to the snapshot it was asked for; the view
        // asks again for the next one.
        entries.delete(key);
        continue;
      }
      followSnapshot(entry, meta);
      if (completeFor(entry.spec, meta)) {
        if (entry.failures) { entry.failures = 0; entry.notBeforeMs = 0; entry.lastError = null; }
        continue;
      }
      if (isActive(entry.spec)) continue;
      if (now() < entry.notBeforeMs) continue;
      let result;
      try {
        result = startScan(entry.spec, meta, entry.failures ? `retry-${entry.failures}` : 'supervisor');
      } catch (error) {
        result = { error: String(error?.message || error) };
      }
      if (result?.disabled) continue;
      if (result?.started || result?.queued || result?.running) { started.push(key); continue; }
      if (result?.error) {
        entry.failures += 1;
        entry.lastError = `could not start: ${result.error}`;
        entry.lastFailureAt = new Date(now()).toISOString();
        entry.notBeforeMs = now() + failureBackoffMs(entry.failures, backoff);
        log.warn(`[MarketSibling] scan ${key} could not start: ${result.error}; next attempt after ${new Date(entry.notBeforeMs).toISOString()}`);
      }
    }
    return started;
  }

  function describe(spec) {
    const entry = entries.get(specKey(spec));
    if (!entry) return null;
    return {
      watched: entry.watched,
      attempts: entry.attempts,
      consecutiveFailures: entry.failures,
      lastError: entry.lastError,
      lastFailureAt: entry.lastFailureAt,
      lastAttemptAt: entry.lastAttemptAt,
      nextAttemptAt: entry.failures && entry.notBeforeMs ? new Date(entry.notBeforeMs).toISOString() : null,
    };
  }

  /** Same shape as the other lanes' health: { status, alerts, ... }. */
  function health() {
    const scans = [];
    const alerts = [];
    for (const entry of entries.values()) {
      const { spec } = entry;
      const meta = getMeta(spec.stream);
      const state = readState(spec);
      const complete = completeFor(spec, meta);
      const active = isActive(spec);
      const status = complete ? 'complete' : active ? 'running' : entry.failures ? 'retrying' : 'pending';
      const label = `${spec.stream} ${spec.sourceTlds} taken in ${spec.targetTlds}${spec.dateWindow ? ` (${spec.dateWindow})` : ''}`;
      const sameSnapshot = Boolean(state && meta?.snapshotSha256 && state.snapshot_sha256 === meta.snapshotSha256);
      const generatedMs = Date.parse(meta?.generatedAt || '');
      const overdue = !complete && Number.isFinite(generatedMs) && now() - generatedMs > overdueMs;
      if (!complete && entry.failures) {
        alerts.push(`Taken-in scan ${label} failed ${entry.failures} time${entry.failures === 1 ? '' : 's'} in a row: ${entry.lastError}. Next attempt ${new Date(entry.notBeforeMs).toISOString()}.`);
      } else if (overdue) {
        alerts.push(`Taken-in scan ${label} is not complete ${Math.round((now() - generatedMs) / 60_000)} minutes after its snapshot.`);
      }
      scans.push({
        ...spec,
        status,
        complete,
        watched: entry.watched,
        snapshotSha256: meta?.snapshotSha256 || null,
        snapshotGeneratedAt: meta?.generatedAt || null,
        candidateCount: sameSnapshot ? Number(state.candidate_count) : null,
        pairCount: sameSnapshot ? Number(state.pair_count) : null,
        checkedCount: sameSnapshot ? Number(state.checked_count) : 0,
        unknownCount: sameSnapshot ? Number(state.unknown_count) : null,
        attempts: entry.attempts,
        consecutiveFailures: entry.failures,
        lastError: entry.lastError,
        lastFailureAt: entry.lastFailureAt,
        lastAttemptAt: entry.lastAttemptAt,
        nextAttemptAt: !complete && entry.failures ? new Date(entry.notBeforeMs).toISOString() : null,
        completedAt: complete ? state.completed_at : null,
      });
    }
    const status = alerts.length ? 'failed' : scans.every(scan => scan.complete) ? 'ok' : 'running';
    return { status, scans, alerts };
  }

  return { watch, noteStarted, noteTerminal, tick, describe, health };
}

module.exports = { createMarketSiblingScanSupervisor, specKey };
