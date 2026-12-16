'use strict';

// Serves the vendored theme-convergence engine (scripts/universe/theme-convergence.py +
// mine-universe-types.py) over one of two engine inputs, selected by `source`:
//   - source=registrations (default, unchanged): the cloud universe lane's per-day
//     tapes (<universeDir>/<day>/tape/adds.tsv) -- daily CZDS registration adds.
//   - source=sales: the Sale Watch likely-sale ledger's admitted rows (tier
//     verified/probable/suspected; never excluded, owner-migration, transfer-only
//     or single-actor portfolio-kit "platform" rows) whose reportDate falls in the
//     requested span, adapted into the identical label\tzone\twindow_start tape
//     shape by server/sale-watch-theme-source.js. Raw nameserver departures are
//     never used directly: most are platform, expiry and portfolio noise that the
//     ledger's classifier has already adjudicated.
// This module never reimplements the engine's scoring logic (independence breadth,
// kit collapse, rise-vs-reference); for source=sales it additionally computes
// buyer-independence stats (buyers, topBuyerShare, builtCount, buyerIndependence)
// from the engine's full member list, entirely in this JS layer, and uses them to
// rank themes carried by many independent built buyers above themes carried by one
// destination set. It otherwise only:
//   1. builds a python work dir with the requested span's tape (and, separately,
//      the reference span's tape) per source, reporting any missing days/entries
//      instead of silently dropping them,
//   2. shells out to the vendored scripts exactly as the MacBook lane does,
//   3. reshapes theme-convergence.json into the documented API response shape,
//   4. persists the full result durably, keyed by source (and, for sales, kept
//      fresh against the ledger's classifier version) so repeat reads are free,
//   5. runs on-demand ranges as a bounded, deduplicated background job per
//      (source, range) so the request thread is never blocked and the same
//      (source, range) is never computed twice concurrently.

const crypto = require('crypto');
const { once } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const {
  likelySalesInSpan,
  buildSalesTape,
  buyerSignature,
  computeThemeBuyerStats,
  buildSalesExample,
} = require('./sale-watch-theme-source');
// The candidate-tape adapter for source=candidates: the same miner + engine, fed the
// FULL Sale Watch candidate tape (readSaleWatchCandidates in
// server/sale-watch-candidates.js) instead of the small adjudicated ledger. It owns
// the domain-specific parts -- tape vocabulary, buyer independence over destination
// nameserver sets, batch collapse and the input digest -- so this module keeps only
// span selection, persistence, the job/caching model and the HTTP surface.
const {
  SALE_TAPE_VOCABULARY,
  readCandidateSpan,
  probeCandidateSpan,
  candidatesInputDigest,
  domainParts,
  buildCandidatesTape,
  batchIndex,
  diversifyCandidateExamples,
  computeThemeCandidateStats,
} = require('./sale-watch-candidate-theme-source');

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_WINDOW_DAYS = 7;
const ENGINE_VERSION = 'theme-convergence-v1';
const SOURCES = ['registrations', 'sales', 'candidates'];
// Background precompute covers only the sources whose window is the universe lane's
// own day range. source=candidates reads a different tape (the Sale Watch candidate
// store, on its own ingest cadence) and is keyed by that reader's input digest, so it
// is computed on demand by the 202/200 job model rather than guessed at import time.
const PRECOMPUTE_SOURCES = ['registrations', 'sales'];
const DEFAULT_SOURCE = 'registrations';

// Engine minimums passed to scripts/universe/theme-convergence.py via --options.
// DEFAULT_ENGINE_OPTIONS reproduces exactly the script's own pre-existing
// hardcoded constants (tuned for registration-scale tapes: millions of daily
// CZDS adds), so source=registrations always passes these and its persisted
// output stays byte-identical to before this parameterization existed.
// SALES_ENGINE_OPTIONS scales those same minimums to the Sale Watch
// likely-sale ledger's much smaller per-week input (a few hundred to a few
// thousand labels): three to five independent buyers of one construction is
// the signal, and one-word (single-token) names must contribute their token.
const DEFAULT_ENGINE_OPTIONS = Object.freeze({
  themeMin: 12,
  memberMin: 12,
  familyRootMin: 20,
  risingIndependentRootsMin: 10,
  newIndependentRootsMin: 8,
  minTokens: 2,
  alwaysRank: false,
});
const SALES_ENGINE_OPTIONS = Object.freeze({
  themeMin: 3,
  memberMin: 3,
  familyRootMin: 5,
  risingIndependentRootsMin: 3,
  newIndependentRootsMin: 3,
  minTokens: 1,
  alwaysRank: true,
});
// CANDIDATES_ENGINE_OPTIONS is the sibling tuned for source=candidates' input: the
// FULL candidate tape (thousands of built candidates in a three-day window, tens of
// thousands eligible with builtOnly=false) rather than the ledger's scored subset. It
// keeps the sales minimums -- three independent buyers of one construction is the
// signal, and a one-word name must still contribute its token -- and additionally
// carries the adapter's sale-tape vocabulary through the engine's generic,
// default-empty extraWords option, because an unrecognized term on this tape is not
// merely unranked: it is MIS-SEGMENTED, so its theme never forms at all.
const CANDIDATES_ENGINE_OPTIONS = Object.freeze({
  themeMin: 3,
  memberMin: 3,
  familyRootMin: 5,
  risingIndependentRootsMin: 3,
  newIndependentRootsMin: 3,
  minTokens: 1,
  alwaysRank: true,
  extraWords: SALE_TAPE_VOCABULARY,
});

function engineOptionsFor(source) {
  if (source === 'sales') return SALES_ENGINE_OPTIONS;
  if (source === 'candidates') return CANDIDATES_ENGINE_OPTIONS;
  return DEFAULT_ENGINE_OPTIONS;
}

// Deterministic short digest of an engine-options object, independent of key
// insertion order, used to (a) distinguish sales results computed under
// different minimums in the persisted-result path / in-memory job key, so a
// future change to SALES_ENGINE_OPTIONS (or an explicit override, e.g. in
// tests) transparently invalidates any previously stored sales result for the
// same range instead of serving it stale, and (b) never affects the
// registrations key/path format, which stays exactly the pre-existing bare
// "from:to:refFrom:refTo" string.
const ENGINE_OPTIONS_DIGEST_KEYS = ['themeMin', 'memberMin', 'familyRootMin', 'risingIndependentRootsMin', 'newIndependentRootsMin', 'minTokens', 'alwaysRank', 'extraWords'];
function engineOptionsDigest(options) {
  const canonical = ENGINE_OPTIONS_DIGEST_KEYS.filter(k => options[k] !== undefined).map(k => `${k}=${JSON.stringify(options[k])}`).join('&');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function requestError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function validDay(day) {
  const value = String(day || '');
  if (!DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function addDays(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  if (!validDay(from) || !validDay(to)) throw requestError('from/to must be valid YYYY-MM-DD dates');
  if (from > to) throw requestError('from must not be after to');
  const out = [];
  let cursor = from;
  let guard = 0;
  while (cursor <= to) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
    guard += 1;
    if (guard > 5000) throw requestError('Requested range is too large');
  }
  return out;
}

// Keeps the exact pre-existing format for source='registrations' (no prefix) so
// already-persisted registrations results and any code keying off the bare
// "from:to:refFrom:refTo" string (e.g. existing tests) are unaffected. Only
// source='sales' gets a distinguishing prefix, giving true per-source caching.
// A non-default source additionally carries an engine-options digest (see
// engineOptionsDigest above), computed from engineOptionsFor(source) unless an
// explicit optionsDigest override is passed (used by tests to simulate an
// options change without altering SALES_ENGINE_OPTIONS itself): changing the
// sales engine minimums therefore changes the cache key/persisted-result path
// for every existing range, invalidating any stored sales result computed
// under the old minimums instead of serving it stale.
function rangeKey({ source = DEFAULT_SOURCE, from, to, refFrom, refTo, optionsDigest, inputDigest }) {
  const base = `${from}:${to}:${refFrom}:${refTo}`;
  if (source === DEFAULT_SOURCE) return base;
  const digest = optionsDigest || engineOptionsDigest(engineOptionsFor(source));
  // source=candidates additionally carries the candidate reader's input digest (see
  // server/sale-watch-candidate-theme-source.js: per-day ingest receipts, eligible
  // census, batch sets, and the builtOnly filter). New ingest therefore keys to a
  // different entry instead of serving a stale result for the same range.
  const input = inputDigest ? `:${inputDigest}` : '';
  return `${source}:${digest}${input}:${base}`;
}

function safeRangeSlug({ source = DEFAULT_SOURCE, from, to, refFrom, refTo, optionsDigest, inputDigest }) {
  const base = `${from}_${to}__ref_${refFrom}_${refTo}`;
  if (source === DEFAULT_SOURCE) return base;
  const digest = optionsDigest || engineOptionsDigest(engineOptionsFor(source));
  const input = inputDigest ? `${inputDigest}__` : '';
  return `${source}__${digest}__${input}${base}`;
}

function runPython(pythonBin, args, options = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(pythonBin, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    const timeoutMs = options.timeoutMs || 10 * 60 * 1000;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(requestError(`${args.join(' ')} timed out after ${timeoutMs}ms`, 500));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(requestError(`${args.join(' ')} exited ${code}: ${stderr.slice(0, 2000)}`, 500));
    });
  });
}

// Streams a single day's tape/adds.tsv line-by-line without buffering the whole
// file into V8 heap (daily tapes can be tens of megabytes across multi-week spans).
async function streamDayTape(universeDir, day, onLine) {
  const addsPath = path.join(universeDir, day, 'tape', 'adds.tsv');
  try {
    await fsp.access(addsPath, fs.constants.R_OK);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const stream = fs.createReadStream(addsPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line) continue;
      if ((await onLine(line)) === false) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return true;
}

// Builds a python work dir with a unioned tape/adds.tsv for [from, to], reporting
// missing days. Intentionally does NOT build an in-memory Map over every label in
// the span (a 28-day span holds millions of unique labels and would exceed main-
// process heap limits); example zone/day metadata is collected afterward only for
// the small set of example labels actually returned by the python engine.
async function buildSpanWorkDir({ universeDir, scratchDir, from, to }) {
  const days = daysBetween(from, to);
  const workDir = await fsp.mkdtemp(path.join(scratchDir, 'span-'));
  await fsp.mkdir(path.join(workDir, 'tape'), { recursive: true });
  const addsPath = path.join(workDir, 'tape', 'adds.tsv');
  const out = fs.createWriteStream(addsPath);
  const daysPresent = [];
  const daysMissing = [];
  try {
    for (const day of days) {
      const present = await streamDayTape(universeDir, day, async line => {
        const tab1 = line.indexOf('\t');
        if (tab1 <= 0) return;
        const tab2 = line.indexOf('\t', tab1 + 1);
        const zoneRaw = tab2 === -1 ? line.slice(tab1 + 1) : line.slice(tab1 + 1, tab2);
        const zone = zoneRaw.replace(/^\./, '');
        if (!zone) return;
        if (!out.write(`${line}\n`)) await once(out, 'drain');
      });
      if (!present) { daysMissing.push(day); continue; }
      daysPresent.push(day);
    }
    await new Promise((resolve, reject) => {
      out.end(error => (error ? reject(error) : resolve()));
    });
  } catch (error) {
    out.destroy();
    throw error;
  }
  return { workDir, days, daysPresent, daysMissing };
}

// Collects label -> { zones: Set, day: earliest day observed } ONLY for the small
// set of example labels returned by theme-convergence.py, keeping memory O(examples)
// instead of O(all registrations across the span).
async function collectExampleLabelIndex(universeDir, daysPresent, wantedLabels) {
  const labelIndex = new Map();
  if (!wantedLabels || wantedLabels.size === 0) return labelIndex;
  for (const day of daysPresent) {
    await streamDayTape(universeDir, day, line => {
      const tab1 = line.indexOf('\t');
      if (tab1 <= 0) return;
      const label = line.slice(0, tab1).toLowerCase();
      if (!wantedLabels.has(label)) return;
      const tab2 = line.indexOf('\t', tab1 + 1);
      const zoneRaw = tab2 === -1 ? line.slice(tab1 + 1) : line.slice(tab1 + 1, tab2);
      const zone = zoneRaw.toLowerCase().replace(/^\./, '');
      if (!zone) return;
      let entry = labelIndex.get(label);
      if (!entry) { entry = { zones: new Set(), day }; labelIndex.set(label, entry); }
      entry.zones.add(zone);
    });
  }
  return labelIndex;
}

// Builds a python work dir with tape/adds.tsv drawn from the Sale Watch ledger's
// likely-sale entries (see server/sale-watch-theme-source.js for the exact
// admission rule) whose reportDate falls in [from, to]. Returns the same
// { workDir, days, daysPresent, daysMissing, labelIndex } shape buildSpanWorkDir
// returns for registrations (daysPresent/daysMissing computed from whether any
// admitted entry's reportDate falls on that day), plus metaByLabel (label ->
// ledger entry) and zonesPerDay (day -> Set(zone)) so the sales-specific response
// fields (buyers, coverage, examples with buyer/provider info) can be computed
// without asking the python engine to carry ledger concerns.
async function buildSalesSpanWorkDir({ scratchDir, entries, from, to }) {
  const days = daysBetween(from, to);
  const workDir = await fsp.mkdtemp(path.join(scratchDir, 'sales-span-'));
  await fsp.mkdir(path.join(workDir, 'tape'), { recursive: true });
  const selected = likelySalesInSpan(entries, from, to);
  const { tapeText, metaByLabel } = buildSalesTape(selected);
  await fsp.writeFile(path.join(workDir, 'tape', 'adds.tsv'), tapeText);
  const labelIndex = new Map();
  const dayHasEntry = new Set();
  const zonesPerDay = new Map();
  for (const entry of selected) {
    const day = String(entry.reportDate || '').slice(0, 10);
    const domain = String(entry.domain || '').toLowerCase();
    const dot = domain.indexOf('.');
    if (dot <= 0 || dot === domain.length - 1) continue;
    const label = domain.slice(0, dot);
    const zone = domain.slice(dot + 1);
    if (!label || !zone || !day) continue;
    dayHasEntry.add(day);
    let idx = labelIndex.get(label);
    if (!idx) { idx = { zones: new Set(), day }; labelIndex.set(label, idx); }
    idx.zones.add(zone);
    if (!zonesPerDay.has(day)) zonesPerDay.set(day, new Set());
    zonesPerDay.get(day).add(zone);
  }
  const daysPresent = days.filter(d => dayHasEntry.has(d));
  const daysMissing = days.filter(d => !dayHasEntry.has(d));
  return { workDir, days, daysPresent, daysMissing, labelIndex, metaByLabel, zonesPerDay };
}

// Builds a python work dir whose tape is the FULL Sale Watch candidate tape for
// [from, to]: every row the candidate reader returns for the span, walked through its
// own cursor, not one page (that single-page sampling is exactly the failure this
// source exists to fix). Returns the same shape the other span builders return, plus
// rowsByLabel (label -> candidate rows) and the window-wide batch facts the reader
// already computed, so buyer independence is derived here and never asked of the
// python engine.
async function buildCandidatesSpanWorkDir({ scratchDir, loader, from, to, builtOnly }) {
  const days = daysBetween(from, to);
  const workDir = await fsp.mkdtemp(path.join(scratchDir, 'candidates-span-'));
  await fsp.mkdir(path.join(workDir, 'tape'), { recursive: true });
  const span = await readCandidateSpan(loader, { from, to, builtOnly });
  const { tapeText, rowsByLabel } = buildCandidatesTape(span.rows);
  await fsp.writeFile(path.join(workDir, 'tape', 'adds.tsv'), tapeText);
  const labelIndex = new Map();
  const dayHasRow = new Set();
  const zonesPerDay = new Map();
  for (const row of span.rows) {
    const parts = domainParts(row.domain);
    if (!parts) continue;
    const day = String(row.departureDay || '').slice(0, 10);
    if (!day) continue;
    dayHasRow.add(day);
    let idx = labelIndex.get(parts.label);
    if (!idx) { idx = { zones: new Set(), day }; labelIndex.set(parts.label, idx); }
    idx.zones.add(parts.zone);
    if (!zonesPerDay.has(day)) zonesPerDay.set(day, new Set());
    zonesPerDay.get(day).add(parts.zone);
  }
  const daysPresent = days.filter(d => dayHasRow.has(d));
  const daysMissing = days.filter(d => !dayHasRow.has(d));
  return {
    workDir,
    days,
    daysPresent,
    daysMissing,
    labelIndex,
    rowsByLabel,
    zonesPerDay,
    rowCount: span.rows.length,
    pages: span.pages,
    truncated: span.truncated,
    matched: span.matched,
    batches: span.batches,
    batchThreshold: span.batchThreshold,
  };
}

function salesZonesPerDayOutput(zonesPerDay) {
  const out = {};
  for (const [day, zones] of zonesPerDay) out[day] = [...zones].sort();
  return out;
}

function salesComPresent(daysPresent, zonesPerDay) {
  if (!daysPresent.length) return false;
  return daysPresent.every(day => (zonesPerDay.get(day) || new Set()).has('com'));
}

async function zonesPerDayFor(lane, days) {
  const listed = await lane.listDays();
  const byDay = new Map(listed.map(d => [d.day, d]));
  const out = {};
  for (const day of days) {
    const info = byDay.get(day);
    if (info) out[day] = info.zones;
  }
  return out;
}

async function comPresentFor(universeDir, daysPresent) {
  if (!daysPresent.length) return false;
  for (const day of daysPresent) {
    let found = false;
    const present = await streamDayTape(universeDir, day, line => {
      const tab1 = line.indexOf('\t');
      if (tab1 <= 0) return;
      const tab2 = line.indexOf('\t', tab1 + 1);
      const zoneRaw = tab2 === -1 ? line.slice(tab1 + 1) : line.slice(tab1 + 1, tab2);
      if (zoneRaw.toLowerCase().replace(/^\./, '') === 'com') { found = true; return false; }
    });
    if (!present || !found) return false;
  }
  return true;
}

// Picks up to `cap` examples spread across different roots by greedily
// preferring labels whose theme-stripped remainder signature hasn't been seen
// yet. The engine's kit_collapse already removed dominant single-actor
// substrings from `labels`, so this is a display-time diversity pass, not a
// re-derivation of the independence scoring itself.
function diversifyExamples(theme, labels, labelIndex, cap = 12) {
  const seen = new Set();
  const picked = [];
  const fallback = [];
  for (const label of labels) {
    const remainder = label.split(theme).join('|');
    const signature = remainder.slice(0, 5) || remainder;
    const entry = labelIndex.get(label);
    const row = { label, zones: entry ? [...entry.zones].sort() : [], day: entry ? entry.day : null };
    if (!seen.has(signature)) { seen.add(signature); picked.push(row); }
    else fallback.push(row);
    if (picked.length >= cap) break;
  }
  while (picked.length < cap && fallback.length) picked.push(fallback.shift());
  return picked.slice(0, cap);
}

// Picks up to `cap` example labels spread across different buyer destinations
// (server/sale-watch-theme-source.js's buyerSignature), so example evidence for
// a sales theme visibly demonstrates multiple independent buyers rather than
// repeatedly showing the same destination.
function diversifySalesExamples(members, metaByLabel, cap = 12) {
  const seenBuyers = new Set();
  const picked = [];
  const fallback = [];
  for (const label of members) {
    const entry = metaByLabel.get(label);
    if (!entry) continue;
    const sig = buyerSignature(entry);
    if (!seenBuyers.has(sig)) { seenBuyers.add(sig); picked.push(label); }
    else fallback.push(label);
    if (picked.length >= cap) break;
  }
  while (picked.length < cap && fallback.length) picked.push(fallback.shift());
  return picked.slice(0, cap);
}

function transformEngineRows(engineOutput, labelIndex) {
  const byTheme = new Map();
  for (const bucket of ['rising', 'new', 'stable', 'fading']) {
    for (const row of engineOutput[bucket] || []) {
      const existing = byTheme.get(row.theme);
      if (!existing || existing.convergence < row.convergence) byTheme.set(row.theme, row);
    }
  }
  const themes = [];
  for (const row of byTheme.values()) {
    const topZones = (row.topZones || []).map(([zone, count]) => ({ zone, count }));
    themes.push({
      theme: row.theme,
      convergence: row.convergence,
      rise: row.rise === undefined ? null : row.rise,
      labels: row.labels,
      distinctRoots: row.independentRoots,
      distinctConstructions: row.constructions,
      distinctZones: row.zones,
      topZones,
      kitCollapsed: (row.kitShareRemoved || 0) > 0,
      examples: diversifyExamples(row.theme, row.examples || [], labelIndex, 12),
    });
  }
  themes.sort((a, b) => (b.convergence * Math.min(b.rise || 1, 8)) - (a.convergence * Math.min(a.rise || 1, 8)));
  return themes;
}

// Reshapes theme-convergence.json into the sales-source response shape, adding
// buyers/topBuyerShare/builtCount/buyerIndependence per theme (computed from the
// engine's full, uncapped `members` list -- see scripts/universe/theme-convergence.py --
// against the ledger entries recorded in metaByLabel) and buyer-diversified
// examples. Ranking sorts primarily by buyerIndependence descending, then
// builtCount descending, then raw convergence*rise: a theme carried by many
// independent, built buyers always outranks a theme carried by one destination
// set, however many raw members the single-destination theme has.
function transformSalesEngineRows(engineOutput, labelIndex, metaByLabel) {
  const byTheme = new Map();
  // 'unranked' is only populated by the engine when alwaysRank is set (sales,
  // via SALES_ENGINE_OPTIONS): every theme that clears the sales minimums but
  // has no reference share (rise null; thin/absent reference span) lands
  // there instead of being silently dropped by rising/new/stable/fading,
  // which all require a numeric rise or refSharePer1000.
  for (const bucket of ['rising', 'new', 'stable', 'fading', 'unranked']) {
    for (const row of engineOutput[bucket] || []) {
      const existing = byTheme.get(row.theme);
      if (!existing || existing.convergence < row.convergence) byTheme.set(row.theme, row);
    }
  }
  const themes = [];
  for (const row of byTheme.values()) {
    const topZones = (row.topZones || []).map(([zone, count]) => ({ zone, count }));
    const members = row.members || row.examples || [];
    const buyerStats = computeThemeBuyerStats(members, metaByLabel);
    const exampleLabels = diversifySalesExamples(members, metaByLabel, 12);
    const examples = exampleLabels
      .map(label => buildSalesExample(label, labelIndex.get(label) ? [...labelIndex.get(label).zones].sort() : [], metaByLabel))
      .filter(Boolean);
    themes.push({
      theme: row.theme,
      convergence: row.convergence,
      rise: row.rise === undefined ? null : row.rise,
      labels: row.labels,
      distinctRoots: row.independentRoots,
      distinctConstructions: row.constructions,
      distinctZones: row.zones,
      topZones,
      kitCollapsed: (row.kitShareRemoved || 0) > 0,
      buyers: buyerStats.buyers,
      topBuyerShare: buyerStats.topBuyerShare,
      builtCount: buyerStats.builtCount,
      buyerIndependence: buyerStats.buyerIndependence,
      examples,
    });
  }
  themes.sort((a, b) => {
    const ai = a.buyerIndependence || 0;
    const bi = b.buyerIndependence || 0;
    if (ai !== bi) return bi - ai;
    const abc = a.builtCount || 0;
    const bbc = b.builtCount || 0;
    if (abc !== bbc) return bbc - abc;
    return (b.convergence * Math.min(b.rise || 1, 8)) - (a.convergence * Math.min(a.rise || 1, 8));
  });
  return themes;
}

// Reshapes theme-convergence.json into the candidates-source response shape.
// Independence is a BUYER, not a name: independentBuyers counts distinct destination
// nameserver sets among the theme's members, EXCLUDING every destination set the
// candidate reader reported as a batch for this window (>= its batchThreshold names).
// Those batch names are still listed under the theme (names/builtNames) and the
// collapsed sets are reported explicitly in batchesCollapsed, so the collapse is
// auditable rather than hidden. Ranking is independentBuyers first, then how many of
// the theme's names are built, then the engine's own convergence x rise -- so a theme
// that is one actor's kit can never outrank a theme several independent buyers
// converge on, however many names the kit contains.
function transformCandidatesEngineRows(engineOutput, rowsByLabel, batches) {
  const byKey = batchIndex(batches);
  const byTheme = new Map();
  for (const bucket of ['rising', 'new', 'stable', 'fading', 'unranked']) {
    for (const row of engineOutput[bucket] || []) {
      const existing = byTheme.get(row.theme);
      if (!existing || existing.convergence < row.convergence) byTheme.set(row.theme, row);
    }
  }
  const themes = [];
  for (const row of byTheme.values()) {
    const members = row.members || row.examples || [];
    const stats = computeThemeCandidateStats(members, rowsByLabel, byKey);
    themes.push({
      theme: row.theme,
      convergence: row.convergence,
      rise: row.rise === undefined ? null : row.rise,
      labels: row.labels,
      distinctRoots: row.independentRoots,
      distinctConstructions: row.constructions,
      distinctZones: row.zones,
      topZones: (row.topZones || []).map(([zone, count]) => ({ zone, count })),
      kitCollapsed: (row.kitShareRemoved || 0) > 0,
      independentBuyers: stats.independentBuyers,
      names: stats.names,
      builtNames: stats.builtNames,
      batchesCollapsed: stats.batchesCollapsed,
      namesWithoutDestination: stats.namesWithoutDestination,
      examples: diversifyCandidateExamples(members, rowsByLabel, byKey, 12),
    });
  }
  themes.sort((a, b) => {
    if (a.independentBuyers !== b.independentBuyers) return b.independentBuyers - a.independentBuyers;
    const ab = a.builtNames.length;
    const bb = b.builtNames.length;
    if (ab !== bb) return bb - ab;
    return (b.convergence * Math.min(b.rise || 1, 8)) - (a.convergence * Math.min(a.rise || 1, 8));
  });
  return themes;
}

function createUniverseThemeEngine(options = {}) {
  const lane = options.lane;
  if (!lane) throw new Error('universe theme engine requires a universe lane');
  const universeDir = lane.directory;
  const log = options.log || console;
  const pythonBin = options.pythonBin || process.env.DOMAINSCOUT_PYTHON_BIN || 'python3';
  const scriptsDir = options.scriptsDir || path.join(__dirname, '..', 'scripts', 'universe');
  const repoRoot = options.repoRoot || path.join(__dirname, '..');
  const scratchRoot = options.scratchDir || path.join(os.tmpdir(), 'domainscout-universe-themes');
  const storeDir = options.storeDir || path.join(universeDir, 'themes');
  const maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs || 2);
  const now = options.now || (() => new Date());
  const minerTimeoutMs = options.minerTimeoutMs || 10 * 60 * 1000;
  const themeTimeoutMs = options.themeTimeoutMs || 10 * 60 * 1000;

  // Sale Watch ledger loader for source='sales': injectable for tests; defaults
  // to server/sale-watch.js's readSaleWatchLedger with no reconstruction-loader
  // (the cloud reconstruction store, when present, is wired at the /api/sale-watch
  // route layer, not needed here -- the seed+discovery ledger is sufficient
  // engine input). classifierVersion tracks server/sale-watch-evidence.js's
  // VERSION constant so a classifier bump invalidates any stored sales result.
  const saleWatchLedgerLoader = options.saleWatchLedgerLoader || (() => {
    const { readSaleWatchLedger } = require('./sale-watch');
    const ledger = readSaleWatchLedger();
    return { entries: ledger.entries, classifierVersion: ledger.classifierVersion };
  });
  const classifierVersionOf = options.classifierVersion
    ? (() => options.classifierVersion)
    : (() => require('./sale-watch-evidence').VERSION);

  // Candidate-tape reader for source=candidates. Injectable for tests; in the cloud
  // deployment server/index.js passes the SAME off-main read lane the
  // /api/sale-watch/candidates route already uses ('sale-watch.candidates' on the
  // 'sale-watch' db-read worker), so a theme computation never runs a synchronous
  // better-sqlite3 query on the event loop and never touches the writable connection.
  // There is deliberately no local fallback: a deployment without the reconstruction
  // store answers 503 with detail rather than silently analysing an empty tape.
  const candidateTapeLoader = options.candidateTapeLoader || null;
  function requireCandidateLoader() {
    if (typeof candidateTapeLoader !== 'function') {
      throw requestError('source=candidates requires the Sale Watch candidate reader, which is not configured on this deployment', 503);
    }
    return candidateTapeLoader;
  }

  // Cheap (limit=1 per span) probe of the candidate reader, used only to key the
  // cache. The reader computes coverage/batches/matched over the FULL window census
  // before any paging, so a one-row page already carries every window-wide fact the
  // input digest needs -- no thousands of rows are read on the request thread.
  async function candidatesInputContext(range, builtOnly) {
    const loader = requireCandidateLoader();
    const current = await probeCandidateSpan(loader, { from: range.from, to: range.to, builtOnly });
    const reference = await probeCandidateSpan(loader, { from: range.refFrom, to: range.refTo, builtOnly });
    return { current, reference, inputDigest: candidatesInputDigest({ builtOnly, current, reference }) };
  }

  const jobs = new Map(); // rangeKey(range,source) -> { status, startedAt, promise, error, result }
  let running = 0;
  const queue = [];

  function pump() {
    while (running < maxConcurrentJobs && queue.length) {
      const task = queue.shift();
      running += 1;
      task().finally(() => { running -= 1; pump(); });
    }
  }

  function enqueue(task) {
    return new Promise((resolve, reject) => {
      queue.push(() => task().then(resolve, reject));
      pump();
    });
  }

  async function defaultWindow() {
    const days = await lane.listDays();
    if (!days.length) throw requestError('No universe days are available', 404);
    const to = days.at(-1).day;
    const from = addDays(to, -(DEFAULT_WINDOW_DAYS - 1));
    const refTo = addDays(from, -1);
    const refFrom = addDays(refTo, -(DEFAULT_WINDOW_DAYS - 1));
    return { from, to, refFrom, refTo };
  }

  function resultPathFor(range, source = DEFAULT_SOURCE, inputDigest = null) {
    return path.join(storeDir, `${safeRangeSlug({ source, inputDigest, ...range })}.json`);
  }

  async function persistResult(range, source, result, inputDigest = null) {
    await fsp.mkdir(storeDir, { recursive: true });
    const tmpPath = `${resultPathFor(range, source, inputDigest)}.${crypto.randomUUID()}.part`;
    await fsp.writeFile(tmpPath, JSON.stringify(result));
    await fsp.rename(tmpPath, resultPathFor(range, source, inputDigest));
  }

  // Backfills a stored registrations result computed before referenceCoverage
  // carried the full coverage shape (zonesPerDay/comPresent) and riseBasis, using
  // the same tape presence check already recorded in referenceCoverage.daysPresent.
  // Persists the backfilled result so repeat reads do not recompute it. Only
  // applies to source='registrations'; sales results always carry the full shape
  // from the version of this code that first wrote them.
  async function backfillReferenceCoverage(range, stored) {
    const refCoverage = stored.referenceCoverage || { daysPresent: [], daysMissing: daysBetween(range.refFrom, range.refTo) };
    const daysPresent = refCoverage.daysPresent || [];
    const daysMissing = refCoverage.daysMissing || [];
    const zonesPerDay = refCoverage.zonesPerDay !== undefined ? refCoverage.zonesPerDay : await zonesPerDayFor(lane, daysPresent);
    const comPresent = refCoverage.comPresent !== undefined ? refCoverage.comPresent : await comPresentFor(universeDir, daysPresent);
    const riseBasis = stored.riseBasis !== undefined ? stored.riseBasis : (daysMissing.length ? 'partial-reference' : 'complete-reference');
    const backfilled = {
      ...stored,
      referenceCoverage: { daysPresent, daysMissing, zonesPerDay, comPresent },
      riseBasis,
    };
    await persistResult(range, DEFAULT_SOURCE, backfilled);
    return backfilled;
  }

  async function loadStoredResult(range, source = DEFAULT_SOURCE, inputDigest = null) {
    try {
      const text = await fsp.readFile(resultPathFor(range, source, inputDigest), 'utf8');
      const stored = JSON.parse(text);
      // source=candidates: the reader's input digest is already part of the path, so a
      // stored result here was computed from exactly this tape. New ingest digests
      // differently and simply misses, which is the invalidation.
      if (source === 'candidates') return stored;
      if (source === 'sales') {
        if (stored.classifierVersion !== classifierVersionOf()) return null; // classifier changed: force recompute
        return stored;
      }
      const needsBackfill = !stored.referenceCoverage
        || stored.referenceCoverage.zonesPerDay === undefined
        || stored.referenceCoverage.comPresent === undefined
        || stored.riseBasis === undefined;
      if (!needsBackfill) return stored;
      return await backfillReferenceCoverage(range, stored);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // Runs the vendored miner (current span, and best-effort on the reference span
  // for brand-family exclusion) then theme-convergence.py over both work dirs.
  // Shared by both sources: only the tape each work dir carries differs.
  // engineOptions (DEFAULT_ENGINE_OPTIONS for registrations, SALES_ENGINE_OPTIONS
  // for sales) is written to a JSON file in the current span's work dir and
  // passed to theme-convergence.py via --options; omitting engineOptions here
  // would be a caller bug, so the default below only guards against that, it
  // is never relied on by either real caller.
  async function runEngine(current, reference, engineOptions = DEFAULT_ENGINE_OPTIONS) {
    const minerPath = path.join(scriptsDir, 'mine-universe-types.py');
    const themePath = path.join(scriptsDir, 'theme-convergence.py');
    // The miner runs BEFORE theme-convergence.py and decides, using only its own
    // dictionary, whether a >=9-char substring shared by >=6 labels is a real word or
    // one actor's brand root. A caller vocabulary that reaches the convergence engine
    // through extraWords but not the miner therefore makes the two stages disagree:
    // the miner emits the shared word as a brandFamilies root and the engine excludes
    // every label carrying it, so a theme vanishes precisely because more independent
    // rows converged on it. The same generic, default-empty vocabulary is passed to
    // both stages (UNIVERSE_EXTRA_WORDS here, --options extraWords below); sources
    // that supply none (registrations) spawn the miner with an unchanged environment.
    const extraWords = Array.isArray(engineOptions.extraWords) ? engineOptions.extraWords : [];
    const minerEnv = { ...process.env };
    if (extraWords.length) {
      const extraWordsPath = path.join(current.workDir, 'miner-extra-words.json');
      await fsp.writeFile(extraWordsPath, JSON.stringify(extraWords));
      minerEnv.UNIVERSE_EXTRA_WORDS = extraWordsPath;
    }
    await runPython(pythonBin, [minerPath], {
      cwd: repoRoot,
      env: { ...minerEnv, UNIVERSE_WORK: current.workDir },
      timeoutMs: minerTimeoutMs,
    });
    if (reference.daysPresent.length) {
      await runPython(pythonBin, [minerPath], {
        cwd: repoRoot,
        env: { ...minerEnv, UNIVERSE_WORK: reference.workDir },
        timeoutMs: minerTimeoutMs,
      }).catch(error => log.warn?.(`[UniverseThemes] reference miner failed (continuing without brand-family exclusion for the reference span): ${error.message}`));
    }
    const optionsPath = path.join(current.workDir, 'theme-convergence-options.json');
    await fsp.writeFile(optionsPath, JSON.stringify(engineOptions));
    await runPython(pythonBin, [themePath, current.workDir, reference.workDir, '--options', optionsPath], {
      cwd: repoRoot,
      timeoutMs: themeTimeoutMs,
    });
    return JSON.parse(await fsp.readFile(path.join(current.workDir, 'theme-convergence.json'), 'utf8'));
  }

  async function computeRegistrationsRange(range) {
    const { from, to, refFrom, refTo } = range;
    const current = await buildSpanWorkDir({ universeDir, scratchDir: scratchRoot, from, to });
    const reference = await buildSpanWorkDir({ universeDir, scratchDir: scratchRoot, from: refFrom, to: refTo });
    try {
      const engineOutput = await runEngine(current, reference, DEFAULT_ENGINE_OPTIONS);
      const wantedLabels = new Set();
      for (const bucket of ['rising', 'new', 'stable', 'fading']) {
        for (const row of engineOutput[bucket] || []) {
          for (const label of row.examples || []) wantedLabels.add(String(label).toLowerCase());
        }
      }
      const labelIndex = await collectExampleLabelIndex(universeDir, current.daysPresent, wantedLabels);
      const themes = transformEngineRows(engineOutput, labelIndex);
      const zonesPerDay = await zonesPerDayFor(lane, current.daysPresent);
      const comPresent = await comPresentFor(universeDir, current.daysPresent);
      const refZonesPerDay = await zonesPerDayFor(lane, reference.daysPresent);
      const refComPresent = await comPresentFor(universeDir, reference.daysPresent);
      const riseBasis = reference.daysMissing.length ? 'partial-reference' : 'complete-reference';
      const result = {
        range: { from, to },
        referenceRange: { from: refFrom, to: refTo },
        coverage: {
          daysPresent: current.daysPresent,
          daysMissing: current.daysMissing,
          zonesPerDay,
          comPresent,
        },
        referenceCoverage: {
          daysPresent: reference.daysPresent,
          daysMissing: reference.daysMissing,
          zonesPerDay: refZonesPerDay,
          comPresent: refComPresent,
        },
        riseBasis,
        computedAt: new Date(now()).toISOString(),
        engineVersion: ENGINE_VERSION,
        themes,
      };
      await persistResult(range, DEFAULT_SOURCE, result);
      return result;
    } finally {
      await fsp.rm(current.workDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(reference.workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function computeSalesRange(range) {
    const { from, to, refFrom, refTo } = range;
    const { entries } = await Promise.resolve(saleWatchLedgerLoader());
    const current = await buildSalesSpanWorkDir({ scratchDir: scratchRoot, entries, from, to });
    const reference = await buildSalesSpanWorkDir({ scratchDir: scratchRoot, entries, from: refFrom, to: refTo });
    try {
      const engineOutput = await runEngine(current, reference, SALES_ENGINE_OPTIONS);
      const themes = transformSalesEngineRows(engineOutput, current.labelIndex, current.metaByLabel);
      const riseBasis = reference.daysMissing.length ? 'partial-reference' : 'complete-reference';
      const result = {
        source: 'sales',
        range: { from, to },
        referenceRange: { from: refFrom, to: refTo },
        coverage: {
          daysPresent: current.daysPresent,
          daysMissing: current.daysMissing,
          zonesPerDay: salesZonesPerDayOutput(current.zonesPerDay),
          comPresent: salesComPresent(current.daysPresent, current.zonesPerDay),
        },
        referenceCoverage: {
          daysPresent: reference.daysPresent,
          daysMissing: reference.daysMissing,
          zonesPerDay: salesZonesPerDayOutput(reference.zonesPerDay),
          comPresent: salesComPresent(reference.daysPresent, reference.zonesPerDay),
        },
        riseBasis,
        computedAt: new Date(now()).toISOString(),
        engineVersion: ENGINE_VERSION,
        classifierVersion: classifierVersionOf(),
        themes,
      };
      await persistResult(range, 'sales', result);
      return result;
    } finally {
      await fsp.rm(current.workDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(reference.workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function computeCandidatesRange(range, context) {
    const { from, to, refFrom, refTo } = range;
    const loader = requireCandidateLoader();
    const builtOnly = context.builtOnly !== false;
    const current = await buildCandidatesSpanWorkDir({ scratchDir: scratchRoot, loader, from, to, builtOnly });
    const reference = await buildCandidatesSpanWorkDir({ scratchDir: scratchRoot, loader, from: refFrom, to: refTo, builtOnly });
    try {
      const engineOutput = await runEngine(current, reference, CANDIDATES_ENGINE_OPTIONS);
      const themes = transformCandidatesEngineRows(engineOutput, current.rowsByLabel, current.batches);
      const riseBasis = reference.daysMissing.length ? 'partial-reference' : 'complete-reference';
      const result = {
        source: 'candidates',
        builtOnly,
        inputDigest: context.inputDigest,
        batchThreshold: current.batchThreshold,
        range: { from, to },
        referenceRange: { from: refFrom, to: refTo },
        coverage: {
          daysPresent: current.daysPresent,
          daysMissing: current.daysMissing,
          zonesPerDay: salesZonesPerDayOutput(current.zonesPerDay),
          comPresent: salesComPresent(current.daysPresent, current.zonesPerDay),
        },
        referenceCoverage: {
          daysPresent: reference.daysPresent,
          daysMissing: reference.daysMissing,
          zonesPerDay: salesZonesPerDayOutput(reference.zonesPerDay),
          comPresent: salesComPresent(reference.daysPresent, reference.zonesPerDay),
        },
        // What the engine actually read, so a caller can tell a whole-tape answer from
        // a bounded one instead of assuming coverage it never had.
        tape: {
          rows: current.rowCount,
          pages: current.pages,
          truncated: current.truncated,
          matched: current.matched,
          batches: current.batches,
          referenceRows: reference.rowCount,
          referenceTruncated: reference.truncated,
        },
        riseBasis,
        computedAt: new Date(now()).toISOString(),
        engineVersion: ENGINE_VERSION,
        themes,
      };
      await persistResult(range, 'candidates', result, context.inputDigest);
      return result;
    } finally {
      await fsp.rm(current.workDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(reference.workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function computeRange(range, source = DEFAULT_SOURCE, opts = {}) {
    await fsp.mkdir(scratchRoot, { recursive: true });
    if (source === 'candidates') {
      const inputDigest = opts.inputDigest || (await candidatesInputContext(range, opts.builtOnly)).inputDigest;
      return computeCandidatesRange(range, { builtOnly: opts.builtOnly !== false, inputDigest });
    }
    return source === 'sales' ? computeSalesRange(range) : computeRegistrationsRange(range);
  }

  function startJob(range, source = DEFAULT_SOURCE, opts = {}) {
    const key = rangeKey({ source, inputDigest: opts.inputDigest || null, ...range });
    const existing = jobs.get(key);
    if (existing && (existing.status === 'running' || existing.status === 'done')) return existing;
    const job = { status: 'running', startedAt: new Date(now()).toISOString(), error: null, result: null };
    jobs.set(key, job);
    job.promise = enqueue(() => computeRange(range, source, opts))
      .then(result => { job.status = 'done'; job.result = result; return result; })
      .catch(error => { job.status = 'error'; job.error = error.message || String(error); throw error; });
    job.promise.catch(() => {});
    return job;
  }

  // source=candidates: the input-digest probe reads the off-main sale-watch lane. On a
  // cold boot that read can take longer than an HTTP caller should wait (and a lane
  // timeout must never surface as a 500), so the probe is shared per range+builtOnly,
  // raced against a short budget, and the route answers 202 while it -- and the
  // computation it unlocks, started in the background as soon as the probe settles --
  // finishes. A transient probe/compute failure is retried on the next poll (202 with
  // lastError); request/configuration errors (statusCode set) still surface as-is.
  const candidatesContextWaitMs = Number.isFinite(options.candidatesContextWaitMs) ? options.candidatesContextWaitMs : 1500;
  const candidatesContextTtlMs = Number.isFinite(options.candidatesContextTtlMs) ? options.candidatesContextTtlMs : 0;
  const candidateContexts = new Map(); // key -> { status, promise, value, error, errorObj, at, startedAt }

  function settledWithin(promise, ms) {
    return new Promise(resolve => {
      const t = setTimeout(() => resolve(false), Math.max(0, ms));
      // Ref'd on purpose: a caller is awaiting this bounded wait, and it is
      // cleared the moment the read settles.
      promise.then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(true); });
    });
  }

  async function ensureCandidatesJob(range, builtOnly, context) {
    const stored = await loadStoredResult(range, 'candidates', context.inputDigest);
    if (stored) return;
    startJob(range, 'candidates', { builtOnly, inputDigest: context.inputDigest });
  }

  function candidatesContextFor(range, builtOnly) {
    const key = JSON.stringify([range.from, range.to, range.refFrom, range.refTo, builtOnly]);
    let entry = candidateContexts.get(key);
    if (entry && entry.status === 'done' && now() - entry.at >= candidatesContextTtlMs) entry = null;
    if (entry && entry.status === 'error') entry = null;
    if (entry) return entry;
    entry = { status: 'running', startedAt: new Date(now()).toISOString(), value: null, error: null, errorObj: null, at: 0 };
    entry.promise = Promise.resolve()
      .then(() => candidatesInputContext(range, builtOnly))
      .then(value => {
        entry.status = 'done'; entry.value = value; entry.at = now();
        ensureCandidatesJob(range, builtOnly, value).catch(() => {});
        return value;
      }, error => {
        entry.status = 'error'; entry.errorObj = error; entry.error = (error && error.message) || String(error); entry.at = now();
        throw error;
      });
    entry.promise.catch(() => {});
    candidateContexts.delete(key);
    candidateContexts.set(key, entry);
    while (candidateContexts.size > 32) candidateContexts.delete(candidateContexts.keys().next().value);
    return entry;
  }

  async function getOrCompute(range, source = DEFAULT_SOURCE, opts = {}) {
    // source=candidates resolves the reader's current input digest first: it is part
    // of both the stored-result path and the in-memory job key, so a tape that has
    // changed since the last computation misses the cache instead of serving stale
    // convergence. Every other source keeps its pre-existing key exactly.
    let jobOpts = opts;
    let inputDigest = null;
    if (source === 'candidates') {
      const builtOnly = opts.builtOnly !== false;
      const entry = candidatesContextFor(range, builtOnly);
      if (entry.status === 'running' && !(await settledWithin(entry.promise, candidatesContextWaitMs))) {
        return { status: 'pending', job: { startedAt: entry.startedAt, phase: 'input-probe' } };
      }
      if (entry.status === 'error') {
        if (entry.errorObj && entry.errorObj.statusCode) throw entry.errorObj;
        return { status: 'pending', job: { startedAt: entry.startedAt, phase: 'input-probe' }, lastError: entry.error };
      }
      inputDigest = entry.value.inputDigest;
      jobOpts = { builtOnly, inputDigest };
    }
    const stored = await loadStoredResult(range, source, inputDigest);
    if (stored) return { status: 'ready', result: stored };
    const key = rangeKey({ source, inputDigest, ...range });
    const existing = jobs.get(key);
    if (existing) {
      if (existing.status === 'done') return { status: 'ready', result: existing.result };
      if (existing.status === 'error') {
        // Candidate computations read the shared sale-watch lane; a transient lane
        // failure is retried in the background rather than reported as a 500.
        if (source === 'candidates') return { status: 'pending', job: startJob(range, source, jobOpts), lastError: existing.error };
        throw requestError(existing.error || 'Theme computation failed', 500);
      }
      return { status: 'pending', job: existing };
    }
    return { status: 'pending', job: startJob(range, source, jobOpts) };
  }

  async function runPrecompute() {
    const range = await defaultWindow();
    const sources = {};
    for (const source of PRECOMPUTE_SOURCES) {
      const stored = await loadStoredResult(range, source);
      if (stored) { sources[source] = { skipped: 'complete', range }; continue; }
      const key = rangeKey({ source, ...range });
      const existing = jobs.get(key);
      if (existing && existing.status === 'running') { sources[source] = { skipped: 'running', range }; continue; }
      const job = startJob(range, source);
      try {
        const result = await job.promise;
        sources[source] = { computed: true, range, result };
      } catch (error) {
        sources[source] = { failed: true, range, error: error.message };
      }
    }
    return { range, sources };
  }

  return {
    defaultWindow,
    getOrCompute,
    runPrecompute,
    computeRange,
    loadStoredResult,
    resultPathFor,
    isJobRunning: (range, source = DEFAULT_SOURCE, opts = {}) => jobs.get(rangeKey({ source, inputDigest: opts.inputDigest || null, ...range }))?.status === 'running',
    _jobs: jobs,
  };
}

async function parseRange(query, engine) {
  let from = query.from !== undefined ? String(query.from) : null;
  let to = query.to !== undefined ? String(query.to) : null;
  let refFrom = query.refFrom !== undefined ? String(query.refFrom) : null;
  let refTo = query.refTo !== undefined ? String(query.refTo) : null;
  if (!from && !to) {
    const win = await engine.defaultWindow();
    return { from: win.from, to: win.to, refFrom: refFrom || win.refFrom, refTo: refTo || win.refTo };
  }
  if (!from || !to) throw requestError('from and to must both be provided together');
  if (!validDay(from) || !validDay(to)) throw requestError('from/to must be valid YYYY-MM-DD dates');
  if (from > to) throw requestError('from must not be after to');
  if ((refFrom && !refTo) || (refTo && !refFrom)) throw requestError('refFrom and refTo must both be provided together');
  if (refFrom && refTo) {
    if (!validDay(refFrom) || !validDay(refTo)) throw requestError('refFrom/refTo must be valid YYYY-MM-DD dates');
    if (refFrom > refTo) throw requestError('refFrom must not be after refTo');
  } else {
    const spanDays = daysBetween(from, to).length;
    refTo = addDays(from, -1);
    refFrom = addDays(refTo, -(spanDays - 1));
  }
  return { from, to, refFrom, refTo };
}

const MAX_LIMIT = 200;

function registerUniverseThemeRoutes(app, engine) {
  app.get('/api/universe/themes', async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      const query = req.query || {};
      const source = query.source !== undefined ? String(query.source) : DEFAULT_SOURCE;
      if (!SOURCES.includes(source)) throw requestError('source must be "registrations", "sales" or "candidates"');
      // builtOnly selects the candidate tape's input: default true = built candidates
      // (probed, and the probe found an operating site); false = every eligible
      // candidate in the window, including unprobed ones. It is meaningless for the
      // other sources, so passing it there is a 400 rather than a silent no-op.
      let builtOnly = true;
      if (query.builtOnly !== undefined) {
        if (source !== 'candidates') throw requestError('builtOnly applies only to source=candidates');
        const rawBuilt = String(query.builtOnly).trim().toLowerCase();
        if (!['true', 'false', '1', '0'].includes(rawBuilt)) throw requestError('builtOnly must be true or false');
        builtOnly = rawBuilt === 'true' || rawBuilt === '1';
      }
      const range = await parseRange(query, engine);
      const limitRaw = query.limit === undefined ? 50 : Math.trunc(Number(query.limit));
      if (!Number.isFinite(limitRaw) || limitRaw < 1) throw requestError('limit must be a positive integer');
      const limit = Math.min(MAX_LIMIT, limitRaw);
      const q = query.q !== undefined ? String(query.q).trim().toLowerCase() : '';
      const outcome = await engine.getOrCompute(range, source, { builtOnly });
      if (outcome.status === 'pending') {
        res.status(202).json({
          status: 'pending',
          range: { from: range.from, to: range.to },
          referenceRange: { from: range.refFrom, to: range.refTo },
          startedAt: outcome.job.startedAt,
          ...(outcome.job.phase ? { phase: outcome.job.phase } : {}),
          ...(outcome.lastError ? { lastError: outcome.lastError } : {}),
          ...(source === 'candidates' ? { source, builtOnly } : {}),
        });
        return;
      }
      const result = outcome.result;
      let themes = result.themes || [];
      if (q) themes = themes.filter(t => t.theme.toLowerCase().includes(q));
      themes = themes.slice(0, limit);
      const body = {
        range: result.range,
        referenceRange: result.referenceRange,
        coverage: result.coverage,
        referenceCoverage: result.referenceCoverage,
        riseBasis: result.riseBasis,
        computedAt: result.computedAt,
        engineVersion: result.engineVersion,
        themes,
      };
      if (source === 'sales') {
        body.source = 'sales';
        body.classifierVersion = result.classifierVersion;
      }
      if (source === 'candidates') {
        body.source = 'candidates';
        body.builtOnly = result.builtOnly !== false;
        body.inputDigest = result.inputDigest || null;
        body.batchThreshold = result.batchThreshold;
        body.tape = result.tape;
      }
      res.json(body);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message || 'Universe themes query failed' });
    }
  });
}

module.exports = {
  createUniverseThemeEngine,
  registerUniverseThemeRoutes,
  validDay,
  addDays,
  daysBetween,
  rangeKey,
  safeRangeSlug,
  requestError,
  transformEngineRows,
  transformSalesEngineRows,
  transformCandidatesEngineRows,
  diversifyExamples,
  diversifySalesExamples,
  buildSalesSpanWorkDir,
  buildCandidatesSpanWorkDir,
  SOURCES,
  PRECOMPUTE_SOURCES,
  DEFAULT_SOURCE,
  DEFAULT_WINDOW_DAYS,
  ENGINE_VERSION,
  DEFAULT_ENGINE_OPTIONS,
  SALES_ENGINE_OPTIONS,
  CANDIDATES_ENGINE_OPTIONS,
  engineOptionsFor,
  engineOptionsDigest,
};
