'use strict';

// Single list of universe POST paths that the outer auth gate (requireAuth ->
// agentTokenAllowed in server/index.js) admits with DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN
// or DOMAINSCOUT_AGENT_TOKEN. Routes listed here still run their own guard.
// Add a path here only for token-driven operator/automation triggers; every
// other POST stays session-only.
const UNIVERSE_TOKEN_POST_PATHS = Object.freeze([
  '/api/universe/import',
  '/api/universe/summary/import',
  '/api/universe/ns-movement/import',
  '/api/universe/pull',
  '/api/universe/observed/run',
  // Read a past index range of a CT log again (server/ct-launches.js requestCtReplay).
  '/api/universe/ct/replay',
]);

// Mutating automation routes that require the narrower agent token. The
// universe-import token must not gain registrar-check authority.
const AGENT_TOKEN_POST_PATHS = Object.freeze([
  '/api/extension-evidence/check',
  '/api/tlds-check-hybrid-batch',
  // Out-of-process watchdog (bin/sale-watch-watchdog.js): request a probe wave.
  '/api/sale-watch/wave/run',
  // Agent desk writes Sale Watch insights (server/sale-watch-insights.js).
  '/api/sale-watch/insights',
  // Listing sweep remote workers (bin/listing-sweep-worker.mjs): take a batch of the pass, report what was read.
  '/api/sale-watch/listing-sweep/lease',
  '/api/sale-watch/listing-sweep/results',
  // The portfolio host keeps My names current: POST only adds names, never removes (server/owner-names.js).
  '/api/owner-names',
]);

module.exports = { AGENT_TOKEN_POST_PATHS, UNIVERSE_TOKEN_POST_PATHS };
