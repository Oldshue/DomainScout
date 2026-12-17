'use strict';

/**
 * Emergent keywords: the words, two-word phrases and coined terms inside each
 * day's newly registered names, and which of them are being registered more
 * than usual.
 *
 * Source: the universe lane's daily tapes (<universeDir>/<day>/tape/adds.tsv),
 * i.e. every name added to every zone that day. Nothing here samples.
 *
 * Three parts, none of which runs on the web process's main thread:
 *   1. A day index (<universeDir>/keywords/v1/days/<day>.json.gz): for every
 *      term, how many names used it that day. Built once per day by a child
 *      process (`node emergent-keywords.js --build <universeDir>`).
 *   2. Rankings (<universeDir>/keywords/v1/rankings.json): for each window
 *      (1, 3, 7, 14 days) and scope (all extensions, .com), terms scored on
 *      how far the window's count sits above the share the term held in the
 *      28 days before. Written by the same child after the day indexes.
 *   3. A name lookup for one term (worker thread): reads the tapes directly,
 *      so any term can be searched, ranked or not.
 *
 * A term counts in a name only when the name's lexical parse uses it
 * (server/keyword-language.js lexicalParse): "sport" is not counted in
 * "transport". The lookup applies the same function as the index, so a count
 * and the list behind it always agree. Extensions with no signal weight
 * (server/domain-signal-policy.js) are left out of counts and lists.
 *
 * Counts shown are names (distinct labels per day). Ranking uses independent
 * uses instead, so one registrant's batch does not read as a trend:
 *   - what is left of a name once the term is removed is its construction;
 *     constructions that start alike, or end alike, count once (name1 … name40
 *     and termlawyerdallas / termlawyerdenver are one use each);
 *   - in a window of several days, one day cannot supply more than half of the
 *     total, so a single day's burst is not a rise.
 * The same idea, measured the same way, as the theme engine's kit collapse
 * (scripts/universe/theme-convergence.py).
 */

const fs = require('node:fs');
const fsp = fs.promises;
const readline = require('node:readline');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const child_process = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const { lexicalParse, FUNCTION_WORDS } = require('./keyword-language');
const { signalWeight, SUFFIX_WEIGHTS } = require('./domain-signal-policy');
const { releaseOwnFileCache } = require('./file-cache-advice');

const INDEX_VERSION = 2;
const WINDOWS = [1, 3, 7, 14];
const SCOPES = ['all', 'com'];
const BASELINE_DAYS = 28;
const SERIES_DAYS = 21;
// Enough for the widest window with its baseline, and for two 28-day spans (see HELD_DAYS).
const INDEX_DAYS = Math.max(Math.max(...WINDOWS) + BASELINE_DAYS, 56);
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = { words: 'word', phrases: 'phrase', coins: 'coined' };
// Fewest names in the window before a term is ranked at all.
const MIN_NAMES = { all: { 1: 5, 3: 8, 7: 12, 14: 18 }, com: { 1: 4, 3: 6, 7: 8, 14: 12 } };
const LIST_KEEP = 1500;
// Most-used terms kept per list, so an established word can always be found by search.
const USED_KEEP = 5000;
const RISING_TIMES_USUAL = 2;
// Rankings are recomputed from the day indexes when this changes; the day indexes are kept.
const RANK_VERSION = 4;
// Gaining: an established term sitting above its own normal range.
//   established  = registered on at least three of every four baseline days,
//                  averaging at least GAIN_MIN_DAILY names a day
//   normal range = the day-to-day spread of its share of all new names over the baseline
//   gain         = (independent uses - usual) / the spread expected over a window this long
// A term qualifies at GAIN_MIN_SCORE spreads above usual, GAIN_MIN_LIFT times usual,
// and above its usual share on most days of the window.
const GAIN_MIN_BASELINE_DAYS = 14;
const GAIN_ACTIVE_SHARE = 0.75;
const GAIN_MIN_DAILY = { all: 2, com: 1 };
const GAIN_MIN_SCORE = 2;
const GAIN_MIN_LIFT = 1.1;
const GAIN_DAYS_ABOVE_SHARE = 0.6;
// Holding: the last HELD_DAYS against the HELD_DAYS before them, by the same measure.
// Keeps a term in view after it climbs and then stays at the higher level.
const HELD_DAYS = 28;
/**
 * Where names come from. Every source is a daily file of "label<TAB>extension", read the same way.
 *   reg      every name added to a zone file (the registration universe)
 *   ai       .ai names first seen with a live certificate (.ai publishes no zone file)
 *   built    names whose site was observed that day as a built site: not parked, for sale,
 *            a placeholder, spam or one of a template kit
 *   aibuilt  the .ai names among those
 * The last three are written from the live-sites records (<day>/sites) by deriveLiveTapes().
 */
const SERIES = {
  reg: { minNames: null, gainMinDaily: GAIN_MIN_DAILY },
  ai: { minNames: { all: { 1: 4, 3: 6, 7: 8, 14: 12 }, com: { 1: 4, 3: 6, 7: 8, 14: 12 } }, gainMinDaily: { all: 1, com: 1 } },
  built: { minNames: { all: { 1: 4, 3: 6, 7: 8, 14: 12 }, com: { 1: 3, 3: 4, 7: 6, 14: 9 } }, gainMinDaily: { all: 1, com: 0.5 } },
  aibuilt: { minNames: { all: { 1: 3, 3: 4, 7: 5, 14: 7 }, com: { 1: 3, 3: 4, 7: 5, 14: 7 } }, gainMinDaily: { all: 0.5, com: 0.5 } },
};
const LIVE_SERIES = ['ai', 'built', 'aibuilt'];
const SITE_FILES = ['ct-launches.jsonl', 'observations.jsonl'];
// A built site here is exactly a site the live feed publishes (isPublishable), so a keyword's
// developed-site list and /live?q=<keyword>&in=name name the same sites. Part of each day's
// signature: changing the rule re-derives every day.
const BUILT_RULE = 'publishable-2';
// As in the feed (live-sites-public-read-worker.js): a title on this many of a day's sites is a kit.
const KIT_TITLE_SITES = 8;
const { isPublishable } = require('./live-sites-public-projection');
// Site records for the current day keep growing; their counts are refreshed at most this often.
const LIVE_REFRESH_MS = 60 * 60_000;
// A tape still being written is left for the next pass.
const SETTLE_MS = 120_000;

let dictionaryCache = null;
function loadDictionary() {
  if (dictionaryCache) return dictionaryCache;
  const candidates = [process.env.DOMAINSCOUT_DICT_PATH, path.join(__dirname, 'assets/english-words.txt')].filter(Boolean);
  for (const candidate of candidates) {
    try {
      dictionaryCache = new Set(fs.readFileSync(candidate, 'utf8').split('\n').map(line => line.trim().toLowerCase()).filter(word => /^[a-z]{2,}$/.test(word)));
      return dictionaryCache;
    } catch { /* next candidate */ }
  }
  dictionaryCache = new Set();
  return dictionaryCache;
}

/**
 * The terms one name uses: complete words, adjacent word pairs, and the runs of letters no word covers.
 * Words and pairs count only where the words account for the whole part apart from one run of
 * other letters (a brand or surname element). Two or more leftover runs mean the "words" are
 * letters that happen to spell one inside something else: dians in a long transliterated
 * title, wart in a surname.
 */
function termsOfLabel(label, dictionary) {
  const words = new Set();
  const phrases = new Set();
  const coins = new Set();
  for (const part of String(label).split(/[^a-z]+/)) {
    if (part.length < 3 || part.length > 40) continue;
    const { spans, positions } = lexicalParse(part, dictionary);
    let leftoverRuns = 0;
    let covered = 0;
    for (const [start, end] of positions) { if (start > covered) leftoverRuns += 1; covered = end; }
    if (covered < part.length) leftoverRuns += 1;
    const wordsHold = leftoverRuns <= 1;
    let cursor = 0;
    for (let i = 0; i < spans.length; i++) {
      const [start, end] = positions[i];
      if (start - cursor >= 3) coins.add(part.slice(cursor, start));
      cursor = end;
      const word = spans[i];
      if (!wordsHold || FUNCTION_WORDS.has(word)) continue;
      words.add(word);
      if (i > 0 && positions[i - 1][1] === start && !FUNCTION_WORDS.has(spans[i - 1])) phrases.add(spans[i - 1] + word);
    }
    if (part.length - cursor >= 3) coins.add(part.slice(cursor));
  }
  return { words, phrases, coins };
}

function labelUsesTerm(label, term, kind, dictionary) {
  if (!label.includes(term)) return false;
  const terms = termsOfLabel(label, dictionary);
  if (kind === 'word') return terms.words.has(term);
  if (kind === 'phrase') return terms.phrases.has(term);
  if (kind === 'coined') return terms.coins.has(term);
  return terms.words.has(term) || terms.phrases.has(term) || terms.coins.has(term);
}

const ROOT_LENGTH = 6;
/** The start and end of what a name holds besides the term. */
function constructionRoots(letters, term) {
  const at = letters.indexOf(term);
  const rest = at === -1 ? letters : letters.slice(0, at) + letters.slice(at + term.length);
  return [rest.slice(0, ROOT_LENGTH), rest.slice(-ROOT_LENGTH)];
}

/** Reads one tape into label -> extension to show (com when the name has it). Only extensions that carry signal. */
function readTapeLabels(text) {
  const labels = new Map();
  let position = 0;
  while (position < text.length) {
    let lineEnd = text.indexOf('\n', position);
    if (lineEnd === -1) lineEnd = text.length;
    const tab = text.indexOf('\t', position);
    if (tab !== -1 && tab < lineEnd) {
      const label = text.slice(position, tab).toLowerCase();
      let zoneEnd = text.indexOf('\t', tab + 1);
      if (zoneEnd === -1 || zoneEnd > lineEnd) zoneEnd = lineEnd;
      const zone = text.slice(tab + 1, zoneEnd).trim().toLowerCase().replace(/^\./, '');
      if (label && zone && !label.startsWith('xn--') && signalWeight(zone) > 0) {
        if (zone === 'com' || !labels.has(label)) labels.set(label, zone);
      }
    }
    position = lineEnd + 1;
  }
  return labels;
}

/** One day's term counts. Entry: [names, comNames, independent uses, independent uses in .com, example, example]. */
function indexDayText(text, dictionary) {
  const labels = readTapeLabels(text);
  const maps = { words: new Map(), phrases: new Map(), coins: new Map() };
  // Constructions seen per term, by their start and by their end ("term\troot" -> 1 seen, 2 seen in .com),
  // and per term how many distinct ones: [starts, ends, .com starts, .com ends].
  const heads = { words: new Map(), phrases: new Map(), coins: new Map() };
  const tails = { words: new Map(), phrases: new Map(), coins: new Map() };
  const uses = { words: new Map(), phrases: new Map(), coins: new Map() };
  let total = 0;
  let totalCom = 0;
  for (const [label, zone] of labels) {
    const isCom = zone === 'com';
    total += 1;
    if (isCom) totalCom += 1;
    const terms = termsOfLabel(label, dictionary);
    const letters = label.replace(/[^a-z]+/g, '');
    for (const kind of Object.keys(maps)) {
      for (const term of terms[kind]) {
        let entry = maps[kind].get(term);
        let distinct = uses[kind].get(term);
        if (!entry) {
          entry = [0, 0, 0, 0];
          maps[kind].set(term, entry);
          distinct = [0, 0, 0, 0];
          uses[kind].set(term, distinct);
        }
        entry[0] += 1;
        if (isCom) entry[1] += 1;
        const [head, tail] = constructionRoots(letters, term);
        const mark = isCom ? 3 : 1;
        const headKey = `${term}\t${head}`;
        const headSeen = heads[kind].get(headKey) || 0;
        if (!(headSeen & 1)) distinct[0] += 1;
        if (isCom && !(headSeen & 2)) distinct[2] += 1;
        if ((headSeen | mark) !== headSeen) heads[kind].set(headKey, headSeen | mark);
        const tailKey = `${term}\t${tail}`;
        const tailSeen = tails[kind].get(tailKey) || 0;
        if (!(tailSeen & 1)) distinct[1] += 1;
        if (isCom && !(tailSeen & 2)) distinct[3] += 1;
        if ((tailSeen | mark) !== tailSeen) tails[kind].set(tailKey, tailSeen | mark);
        const example = `${label}.${zone}`;
        if (entry.length < 6) { if (isCom) entry.splice(4, 0, example); else entry.push(example); }
        else if (isCom && !entry[5].endsWith('.com')) { entry.pop(); entry.splice(4, 0, example); }
      }
    }
  }
  const out = { total, totalCom };
  for (const kind of Object.keys(maps)) {
    for (const [term, entry] of maps[kind]) {
      const distinct = uses[kind].get(term);
      entry[2] = Math.min(distinct[0], distinct[1]);
      entry[3] = Math.min(distinct[2], distinct[3]);
    }
    out[kind] = Object.fromEntries(maps[kind]);
  }
  return out;
}

const keywordsDir = universeDir => path.join(universeDir, 'keywords', `v${INDEX_VERSION}`);
const dayIndexPath = (universeDir, day, series = 'reg') => series === 'reg' ? path.join(keywordsDir(universeDir), 'days', `${day}.json.gz`) : path.join(keywordsDir(universeDir), 'series', series, `${day}.json.gz`);
const rankingsPath = universeDir => path.join(keywordsDir(universeDir), 'rankings.json');
const statePath = universeDir => path.join(keywordsDir(universeDir), 'state.json');
const liveDir = (universeDir, day) => path.join(universeDir, 'keywords', 'live', day);
const tapePath = (universeDir, day, series = 'reg') => series === 'reg' ? path.join(universeDir, day, 'tape', 'adds.tsv') : path.join(liveDir(universeDir, day), `${series}.tsv`);

async function writeAtomic(file, body) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, body);
  await fsp.rename(temporary, file);
}

/** Days that have a settled tape, oldest first, with the tape's size and time. */
async function listTapeDays(universeDir, now = Date.now(), series = 'reg') {
  let entries;
  try { entries = await fsp.readdir(series === 'reg' ? universeDir : path.join(universeDir, 'keywords', 'live'), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const days = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !DAY_PATTERN.test(entry.name)) continue;
    try {
      const stat = await fsp.stat(tapePath(universeDir, entry.name, series));
      // Derived files are written whole; only a zone tape can be caught mid-write.
      if (series === 'reg' && now - stat.mtimeMs < SETTLE_MS) continue;
      days.push({ day: entry.name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return days.sort((left, right) => left.day.localeCompare(right.day));
}

async function readDayIndex(universeDir, source, series = 'reg') {
  try {
    const parsed = JSON.parse(zlib.gunzipSync(await fsp.readFile(dayIndexPath(universeDir, source.day, series))).toString('utf8'));
    if (parsed.version !== INDEX_VERSION || parsed.source?.size !== source.size || parsed.source?.mtimeMs !== source.mtimeMs) return null;
    return parsed;
  } catch { return null; }
}

function pronounceable(term) {
  return /^[a-z]{4,15}$/.test(term) && /[aeiouy]/.test(term) && !/(.)\1\1/.test(term) && !/[^aeiouy]{5}/.test(term);
}

function scoreCandidates(dayMeta, candidates, options = {}) {
  const minNames = options.minNames || MIN_NAMES;
  const gainMinDaily = options.gainMinDaily || GAIN_MIN_DAILY;
  const count = dayMeta.length;
  const seriesDays = dayMeta.slice(-SERIES_DAYS).map(day => day.day);
  const totals = dayMeta.map(day => [day.total, day.totalCom]);
  const lists = {};
  const kept = new Set();
  for (const window of WINDOWS) {
    if (window > count) continue;
    const windowStart = count - window;
    const baselineStart = Math.max(0, windowStart - BASELINE_DAYS);
    const baselineDays = windowStart - baselineStart;
    for (const scope of SCOPES) {
      const column = scope === 'com' ? 1 : 0;
      let windowTotal = 0;
      let baselineTotal = 0;
      for (let index = windowStart; index < count; index++) windowTotal += totals[index][column];
      for (let index = baselineStart; index < windowStart; index++) baselineTotal += totals[index][column];
      const rows = [];
      // Holding: the last HELD_DAYS against the HELD_DAYS before, when both are indexed.
      const heldStart = count - HELD_DAYS;
      const priorStart = heldStart - HELD_DAYS;
      let heldTotal = 0, priorTotal = 0;
      if (priorStart >= 0) {
        for (let index = heldStart; index < count; index++) heldTotal += totals[index][column];
        for (let index = priorStart; index < heldStart; index++) priorTotal += totals[index][column];
      }
      const heldOf = candidate => {
        if (priorStart < 0 || !heldTotal || !priorTotal) return [0, 0];
        let recent = 0, prior = 0, priorNames = 0, active = 0, sum = 0, sumSquares = 0;
        for (let index = priorStart; index < heldStart; index++) {
          const uses = candidate.shapes[index * 2 + column];
          prior += uses;
          priorNames += candidate.names[index * 2 + column];
          if (candidate.names[index * 2 + column]) active += 1;
          const share = totals[index][column] ? uses / totals[index][column] : 0;
          sum += share;
          sumSquares += share * share;
        }
        if (priorNames < gainMinDaily[scope] * HELD_DAYS || active < GAIN_ACTIVE_SHARE * HELD_DAYS) return [0, 0];
        const mean = sum / HELD_DAYS;
        // The higher level has to be the rule, not a few big days: above the earlier share on most
        // of the recent days, with no single day supplying more than half the total.
        let above = 0, largestDay = 0;
        for (let index = heldStart; index < count; index++) {
          const uses = candidate.shapes[index * 2 + column];
          recent += uses;
          if (uses > largestDay) largestDay = uses;
          if (totals[index][column] && uses / totals[index][column] > mean) above += 1;
        }
        if (above < GAIN_DAYS_ABOVE_SHARE * HELD_DAYS) return [0, 0];
        recent = Math.min(recent, 2 * (recent - largestDay));
        const usual = (prior / priorTotal) * heldTotal;
        if (recent <= usual) return [0, 0];
        const spreadPerDay = Math.sqrt(Math.max(0, sumSquares / HELD_DAYS - mean * mean));
        const noise = Math.max(spreadPerDay * heldTotal / Math.sqrt(HELD_DAYS), Math.sqrt(usual + 1));
        return [(recent - usual) / noise, Math.round((recent / usual - 1) * 100)];
      };
      for (const [key, candidate] of candidates) {
        let names = 0, shapes = 0, largestDay = 0, baselineNames = 0, baselineShapes = 0, activeDays = 0;
        for (let index = windowStart; index < count; index++) {
          const value = candidate.names[index * 2 + column];
          const uses = candidate.shapes[index * 2 + column];
          names += value;
          shapes += uses;
          if (uses > largestDay) largestDay = uses;
          if (value) activeDays += 1;
        }
        if (names < minNames[scope][window]) continue;
        for (let index = baselineStart; index < windowStart; index++) {
          baselineNames += candidate.names[index * 2 + column];
          baselineShapes += candidate.shapes[index * 2 + column];
        }
        // What the window would hold if the term kept the share it had before.
        // One day supplies at most half of a multi-day window.
        if (window > 1) shapes = Math.min(shapes, 2 * (shapes - largestDay));
        const expected = baselineTotal ? (baselineShapes / baselineTotal) * windowTotal : 0;
        const score = (shapes - expected) / Math.sqrt(expected + 1);
        let gain = 0, daysAbove = 0;
        if (baselineDays >= GAIN_MIN_BASELINE_DAYS && baselineNames >= gainMinDaily[scope] * baselineDays && shapes > expected) {
          let active = 0, sum = 0, sumSquares = 0;
          for (let index = baselineStart; index < windowStart; index++) {
            if (candidate.names[index * 2 + column]) active += 1;
            const share = totals[index][column] ? candidate.shapes[index * 2 + column] / totals[index][column] : 0;
            sum += share;
            sumSquares += share * share;
          }
          if (active >= GAIN_ACTIVE_SHARE * baselineDays) {
            const mean = sum / baselineDays;
            const spreadPerDay = Math.sqrt(Math.max(0, sumSquares / baselineDays - mean * mean));
            for (let index = windowStart; index < count; index++) {
              if (totals[index][column] && candidate.shapes[index * 2 + column] / totals[index][column] > mean) daysAbove += 1;
            }
            // Never tighter than chance alone would allow for a count this size.
            const noise = Math.max(spreadPerDay * windowTotal / Math.sqrt(window), Math.sqrt(expected + 1));
            gain = (shapes - expected) / noise;
          }
        }
        const [held, heldPercent] = heldOf(candidate);
        rows.push({ key, kind: candidate.kind, names, shapes, baselineNames, expected, score, activeDays, gain, daysAbove, held, heldPercent });
      }
      const pick = (filter, order) => rows.filter(filter).sort(order).slice(0, LIST_KEEP);
      const byScore = (left, right) => right.score - left.score || right.names - left.names || left.key.localeCompare(right.key);
      const byNames = (left, right) => right.names - left.names || left.key.localeCompare(right.key);
      const spread = row => window === 1 || row.activeDays >= 2;
      const chosen = new Map();
      for (const row of [
        ...pick(row => row.kind !== 'coined' && row.score > 0 && spread(row), byScore),
        ...pick(row => row.kind === 'coined' && row.score > 0 && spread(row), byScore),
        ...pick(row => row.baselineNames === 0 && row.score > 0 && spread(row), byScore),
        ...rows.filter(row => row.kind !== 'coined').sort(byNames).slice(0, USED_KEEP),
        ...pick(row => row.kind !== 'coined' && row.gain > 0, (left, right) => right.gain - left.gain || left.key.localeCompare(right.key)),
        ...pick(row => row.kind !== 'coined' && row.held > 0, (left, right) => right.held - left.held || left.key.localeCompare(right.key)),
      ]) chosen.set(row.key, row);
      lists[`${window}:${scope}`] = {
        window, scope, baselineDays, windowTotal, baselineTotal,
        rows: [...chosen.values()].map(row => { kept.add(row.key); return [row.key, row.names, row.shapes, row.baselineNames, Number(row.expected.toFixed(2)), Number(row.score.toFixed(2)), row.activeDays, Number(row.gain.toFixed(2)), row.daysAbove, Number(row.held.toFixed(2)), row.heldPercent]; }),
      };
    }
  }
  const terms = {};
  const seriesStart = count - seriesDays.length;
  for (const key of kept) {
    const candidate = candidates.get(key);
    const all = [];
    const com = [];
    for (let index = seriesStart; index < count; index++) { all.push(candidate.names[index * 2]); com.push(candidate.names[index * 2 + 1]); }
    terms[key] = { term: candidate.term, kind: candidate.kind, all, com, examples: candidate.examples };
  }
  return {
    schema: 'domainscout.emergent-keywords/v1',
    version: INDEX_VERSION,
    rankVersion: RANK_VERSION,
    latestDay: dayMeta.at(-1)?.day || null,
    oldestDay: dayMeta[0]?.day || null,
    indexedDays: dayMeta.map(day => day.day),
    seriesDays,
    totals: Object.fromEntries(dayMeta.slice(-SERIES_DAYS).map(day => [day.day, { all: day.total, com: day.totalCom }])),
    excludedExtensions: Object.keys(SUFFIX_WEIGHTS).filter(zone => SUFFIX_WEIGHTS[zone] === 0).sort(),
    terms,
    lists,
  };
}

function accumulateDayIntoCandidates(day, index, candidates) {
  for (const kindKey of Object.keys(KINDS)) {
    const entries = day[kindKey];
    for (const term in entries) {
      const candidate = candidates.get(`${kindKey}\t${term}`);
      if (!candidate) continue;
      const entry = entries[term];
      candidate.names[index * 2] = entry[0];
      candidate.names[index * 2 + 1] = entry[1];
      candidate.shapes[index * 2] = entry[2];
      candidate.shapes[index * 2 + 1] = entry[3];
      // Newest days first, so examples are the most recent names.
      for (let slot = 4; slot < entry.length && candidate.examples.length < 4; slot++) candidate.examples.push(entry[slot]);
    }
  }
}

/**
 * Scores every term of the indexed days for each window and scope.
 * `days` are day indexes, oldest first. Returns the rankings document.
 */
function rankDays(days, options = {}) {
  const minNames = options.minNames || MIN_NAMES;
  const count = days.length;
  const widest = Math.min(count, Math.max(...WINDOWS));
  const candidates = new Map();
  const floor = Math.min(...Object.values(minNames.com));
  for (const kindKey of Object.keys(KINDS)) {
    const sums = new Map();
    for (const day of days.slice(count - widest)) {
      for (const term in day[kindKey]) sums.set(term, (sums.get(term) || 0) + day[kindKey][term][0]);
    }
    for (const [term, sum] of sums) {
      if (sum < floor || term.length < 3) continue;
      if (kindKey === 'coins' && !pronounceable(term)) continue;
      candidates.set(`${kindKey}\t${term}`, { kind: KINDS[kindKey], term, names: new Uint32Array(count * 2), shapes: new Uint32Array(count * 2), examples: [] });
    }
  }
  for (let index = count - 1; index >= 0; index--) {
    accumulateDayIntoCandidates(days[index], index, candidates);
  }
  const dayMeta = days.map(day => ({ day: day.day, total: day.total, totalCom: day.totalCom }));
  return scoreCandidates(dayMeta, candidates, options);
}

/**
 * Streaming form of rankDays: reads at most ONE parsed day index into heap at
 * a time instead of retaining all 56 days (~3 GB) concurrently. Produces
 * byte-identical rankings to rankDays().
 */
async function rankDaysStreaming(sources, loadDay, options = {}) {
  const minNames = options.minNames || MIN_NAMES;
  const count = sources.length;
  const widest = Math.min(count, Math.max(...WINDOWS));
  const floor = Math.min(...Object.values(minNames.com));
  const sumsByKind = { words: new Map(), phrases: new Map(), coins: new Map() };
  for (let index = count - widest; index < count; index++) {
    const day = await loadDay(sources[index]);
    for (const kindKey of Object.keys(KINDS)) {
      const sums = sumsByKind[kindKey];
      const entries = day[kindKey];
      for (const term in entries) sums.set(term, (sums.get(term) || 0) + entries[term][0]);
    }
  }
  const candidates = new Map();
  for (const kindKey of Object.keys(KINDS)) {
    const sums = sumsByKind[kindKey];
    for (const [term, sum] of sums) {
      if (sum < floor || term.length < 3) continue;
      if (kindKey === 'coins' && !pronounceable(term)) continue;
      candidates.set(`${kindKey}\t${term}`, { kind: KINDS[kindKey], term, names: new Uint32Array(count * 2), shapes: new Uint32Array(count * 2), examples: [] });
    }
    sums.clear();
  }
  const dayMeta = new Array(count);
  for (let index = count - 1; index >= 0; index--) {
    const day = await loadDay(sources[index]);
    dayMeta[index] = { day: day.day, total: day.total, totalCom: day.totalCom };
    accumulateDayIntoCandidates(day, index, candidates);
  }
  return scoreCandidates(dayMeta, candidates, options);
}

/** The size and time of a day's site records, or null when it has none. */
async function siteSignature(universeDir, day) {
  const parts = [];
  for (const file of SITE_FILES) {
    try { const stat = await fsp.stat(path.join(universeDir, day, 'sites', file)); parts.push(`${stat.size}:${Math.round(stat.mtimeMs)}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; parts.push('-'); }
  }
  return parts.every(part => part === '-') ? null : `${BUILT_RULE}|${parts.join('|')}`;
}

async function listSiteDays(universeDir) {
  let entries;
  try { entries = await fsp.readdir(universeDir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const days = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !DAY_PATTERN.test(entry.name)) continue;
    const signature = await siteSignature(universeDir, entry.name);
    if (signature) days.push({ day: entry.name, signature });
  }
  return days.sort((left, right) => left.day.localeCompare(right.day)).slice(-INDEX_DAYS);
}

/**
 * Writes each day's ai / built / aibuilt name files from its site records (see SERIES).
 * A day is rewritten only when its records changed. Returns { day: signature }.
 */
async function deriveLiveTapes(universeDir, { log = () => {} } = {}) {
  const signatures = {};
  for (const { day, signature } of await listSiteDays(universeDir)) {
    signatures[day] = signature;
    const receipt = path.join(liveDir(universeDir, day), 'source.json');
    try { if (JSON.parse(await fsp.readFile(receipt, 'utf8')).signature === signature) continue; } catch { /* not written yet */ }
    const started = Date.now();
    const ai = new Set();
    const aiBuilt = new Set();
    const built = new Set();
    // One publishable row a domain, chosen as the feed chooses it: the daily stage's row
    // (observations) owns a domain, the certificate journal fills in the rest.
    const sites = new Map();
    const readFiles = [];
    for (const file of SITE_FILES) {
      const ct = file === 'ct-launches.jsonl';
      const full = path.join(universeDir, day, 'sites', file);
      try { await fsp.access(full); } catch { continue; }
      readFiles.push(full);
      const lines = readline.createInterface({ input: fs.createReadStream(full), crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; } // a line still being written
        const zone = String(row.zone || '').toLowerCase();
        const domain = String(row.domain || '').toLowerCase();
        if (!zone || !domain.endsWith(`.${zone}`)) continue;
        const label = domain.slice(0, -(zone.length + 1));
        if (!label || label.includes('.') || label.startsWith('xn--')) continue;
        if (zone === 'ai') ai.add(label);
        if (!isPublishable(row)) continue;
        const existing = sites.get(domain);
        if (existing && (ct || !existing.ct)) continue;
        sites.set(domain, { label, zone, ct, title: row.title.trim().toLowerCase() });
      }
    }
    const titles = new Map();
    for (const site of sites.values()) titles.set(site.title, (titles.get(site.title) || 0) + 1);
    for (const site of sites.values()) {
      if (titles.get(site.title) >= KIT_TITLE_SITES) continue;
      built.add(`${site.label}\t${site.zone}`);
      if (site.zone === 'ai') aiBuilt.add(site.label);
    }
    sites.clear();
    titles.clear();
    const body = (names, zone) => [...names].sort().map(name => `${name}${zone ? `\t${zone}` : ''}\t${day}`).join('\n') + '\n';
    await writeAtomic(tapePath(universeDir, day, 'ai'), body(ai, 'ai'));
    await writeAtomic(tapePath(universeDir, day, 'aibuilt'), body(aiBuilt, 'ai'));
    await writeAtomic(tapePath(universeDir, day, 'built'), body(built, ''));
    await writeAtomic(receipt, JSON.stringify({ signature, ai: ai.size, built: built.size, aibuilt: aiBuilt.size }));
    if (readFiles.length) await releaseOwnFileCache(readFiles).catch(() => {});
    log(`[EmergentKeywords] site names for ${day}: ${ai.size} .ai, ${built.size} built, in ${Date.now() - started} ms`);
  }
  return signatures;
}

/** Brings the day indexes and rankings up to the newest settled tape. Runs in the child process. */
async function build(universeDir, { log = () => {}, now = Date.now() } = {}) {
  const tapeDays = (await listTapeDays(universeDir, now)).slice(-INDEX_DAYS);
  if (!tapeDays.length) return { ok: true, days: 0, built: 0, latestDay: null };
  const dictionary = loadDictionary();
  const liveSources = await deriveLiveTapes(universeDir, { log });
  let built = 0;
  const rankSeries = async series => {
    const sources = series === 'reg' ? tapeDays : (await listTapeDays(universeDir, now, series)).slice(-INDEX_DAYS);
    if (!sources.length) return null;
    // Newest first: if the pass is cut short the most recent days are already indexed.
    for (const source of [...sources].reverse()) {
      if (await readDayIndex(universeDir, source, series)) continue;
      const started = Date.now();
      const sourceFile = tapePath(universeDir, source.day, series);
      const index = indexDayText(await fsp.readFile(sourceFile, 'utf8'), dictionary);
      await writeAtomic(dayIndexPath(universeDir, source.day, series), zlib.gzipSync(JSON.stringify({ version: INDEX_VERSION, day: source.day, source: { size: source.size, mtimeMs: source.mtimeMs }, ...index })));
      await releaseOwnFileCache([sourceFile]).catch(() => {});
      built += 1;
      if (series === 'reg') log(`[EmergentKeywords] indexed ${source.day}: ${index.total} names in ${Date.now() - started} ms`);
    }
    const ranked = await rankDaysStreaming(sources, async source => {
      const index = await readDayIndex(universeDir, source, series);
      if (!index) throw new Error(`${series} day index for ${source.day} is missing after the build`);
      return index;
    }, SERIES[series]);
    ranked.sources = sources;
    return ranked;
  };
  const rankings = await rankSeries('reg');
  rankings.series = {};
  for (const series of LIVE_SERIES) {
    const ranked = await rankSeries(series);
    if (ranked) rankings.series[series] = ranked;
  }
  rankings.builtAt = new Date().toISOString();
  await writeAtomic(rankingsPath(universeDir), JSON.stringify(rankings));
  await writeAtomic(statePath(universeDir), JSON.stringify({ version: INDEX_VERSION, rankVersion: RANK_VERSION, builtAt: rankings.builtAt, latestDay: rankings.latestDay, sources: tapeDays, liveSources }));
  // Earlier index versions are no longer read once this one is in place.
  for (let version = 1; version < INDEX_VERSION; version++) {
    await fsp.rm(path.join(universeDir, 'keywords', `v${version}`), { recursive: true, force: true });
  }
  return { ok: true, days: tapeDays.length, built, latestDay: rankings.latestDay };
}

/**
 * Every name that uses `term`, newest day first, with per-day counts. Reads the
 * tapes; `kind` (word/phrase/coined) makes the result match a ranked row
 * exactly. mode=contains returns every name containing the letters instead.
 */
async function lookupTerm(universeDir, { term, kind = '', mode = 'word', scope = 'all', series = 'reg', days, maxNames = 5000 }) {
  const dictionary = mode === 'contains' ? null : loadDictionary();
  const needle = Buffer.from(term, 'latin1');
  const perDay = [];
  const names = [];
  let total = 0;
  for (const day of [...days].sort().reverse()) {
    let buffer;
    try { buffer = await fsp.readFile(tapePath(universeDir, day, series)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const labels = new Map();
    let position = 0;
    while (position < buffer.length) {
      const hit = buffer.indexOf(needle, position);
      if (hit === -1) break;
      const lineStart = buffer.lastIndexOf(10, hit) + 1;
      let lineEnd = buffer.indexOf(10, hit);
      if (lineEnd === -1) lineEnd = buffer.length;
      position = lineEnd + 1;
      const fields = buffer.toString('latin1', lineStart, lineEnd).split('\t');
      const label = (fields[0] || '').toLowerCase();
      const zone = (fields[1] || '').trim().toLowerCase().replace(/^\./, '');
      if (!label || !zone || label.startsWith('xn--') || !label.includes(term) || signalWeight(zone) <= 0) continue;
      if (scope === 'com' && zone !== 'com') continue;
      const zones = labels.get(label);
      if (zones) zones.push(zone); else labels.set(label, [zone]);
    }
    const matched = [];
    for (const [label, zones] of labels) {
      if (dictionary && !labelUsesTerm(label, term, kind, dictionary)) continue;
      matched.push({ label, extensions: zones.sort((left, right) => (right === 'com') - (left === 'com') || left.localeCompare(right)), day });
    }
    // Within a day: names registered in .com first, then alphabetical.
    matched.sort((left, right) => (right.extensions[0] === 'com') - (left.extensions[0] === 'com') || left.label.localeCompare(right.label));
    for (const name of matched) { if (names.length >= maxNames) break; names.push(name); }
    perDay.push({ day, names: matched.length });
    total += matched.length;
  }
  return { term, kind: kind || null, mode, scope, series, total, days: perDay.reverse(), names, truncated: total > names.length };
}

// ── web process side ─────────────────────────────────────────────────────────

function requestError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function createEmergentKeywords(options = {}) {
  const universeDir = options.universeDir;
  const log = options.log || console;
  const gate = options.gate || null;
  const recheckMs = options.recheckMs || 10 * 60_000;
  let building = null;
  let lastBuild = null;
  let lastError = null;
  let rankingsCache = null;
  let worker = null;
  let nextRequest = 1;
  const pending = new Map();
  const lookupCache = new Map();

  async function loadRankings() {
    // While a new index version is being built for the first time, the previous version's rankings keep serving.
    let stat = null;
    let file = null;
    for (const candidate of [rankingsPath(universeDir), path.join(universeDir, 'keywords', `v${INDEX_VERSION - 1}`, 'rankings.json')]) {
      try { stat = await fsp.stat(candidate); file = candidate; break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!file) return null;
    if (rankingsCache && rankingsCache.file === file && rankingsCache.mtimeMs === stat.mtimeMs) return rankingsCache.value;
    const value = JSON.parse(await fsp.readFile(file, 'utf8'));
    rankingsCache = { file, mtimeMs: stat.mtimeMs, value };
    lookupCache.clear();
    return value;
  }

  /** True when the newest settled tape is not what the rankings were built from. */
  async function behind() {
    const tapeDays = (await listTapeDays(universeDir)).slice(-INDEX_DAYS);
    if (!tapeDays.length) return false;
    let state = null;
    try { state = JSON.parse(await fsp.readFile(statePath(universeDir), 'utf8')); } catch { /* never built */ }
    if (!state || state.version !== INDEX_VERSION || state.rankVersion !== RANK_VERSION || JSON.stringify(state.sources) !== JSON.stringify(tapeDays)) return true;
    // Site records changed since the last build: picked up at most once per LIVE_REFRESH_MS.
    if (Date.now() - Date.parse(state.builtAt) < LIVE_REFRESH_MS) return false;
    return (await listSiteDays(universeDir)).some(({ day, signature }) => state.liveSources?.[day] !== signature);
  }

  function runBuild() {
    if (building) return building;
    building = (async () => {
      const release = gate && typeof gate.wait === 'function'
        ? await gate.wait('emergent-keywords-build')
        : null;
      try {
        return await new Promise(resolve => {
          const startedAt = new Date().toISOString();
          const emergentHeapMb = Math.max(512, parseInt(process.env.DOMAINSCOUT_EMERGENT_KEYWORDS_HEAP_MB || '1024', 10) || 1024);
          const child = child_process.fork(__filename, ['--build', universeDir], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [`--max-old-space-size=${emergentHeapMb}`] });
          let result = null;
          child.on('message', message => { result = message; });
          child.on('error', error => { result = { ok: false, error: error.message }; });
          child.on('exit', code => {
            const outcome = result || { ok: false, error: `build exited with code ${code}` };
            lastBuild = { startedAt, finishedAt: new Date().toISOString(), ...outcome };
            lastError = outcome.ok ? null : outcome.error;
            if (!outcome.ok) log.error(`[EmergentKeywords] build failed: ${outcome.error}`);
            resolve(outcome);
          });
        });
      } finally {
        if (release) release();
        building = null;
      }
    })();
    return building;
  }

  async function ensureCurrent() {
    try { if (await behind()) return await runBuild(); return { ok: true, current: true }; }
    catch (error) { lastError = error.message; log.error(`[EmergentKeywords] check failed: ${error.message}`); return { ok: false, error: error.message }; }
  }

  function start() {
    const defaultDelay = Number(process.env.DOMAINSCOUT_EMERGENT_KEYWORDS_BOOT_DELAY_MS) || 180_000;
    setTimeout(() => { void ensureCurrent(); }, options.bootDelayMs ?? defaultDelay).unref();
    setInterval(() => { void ensureCurrent(); }, recheckMs).unref();
  }

  async function status() {
    const rankings = await loadRankings();
    const tapeDays = await listTapeDays(universeDir);
    const latestTapeDay = tapeDays.at(-1)?.day || null;
    return {
      latestDay: rankings?.latestDay || null,
      latestTapeDay,
      current: Boolean(rankings && rankings.latestDay === latestTapeDay),
      builtAt: rankings?.builtAt || null,
      indexedDays: rankings?.indexedDays?.length || 0,
      // Latest day counted for each site-based source (see SERIES).
      siteSources: Object.fromEntries(LIVE_SERIES.map(series => [series, rankings?.series?.[series]?.latestDay || null])),
      building: Boolean(building),
      lastBuild,
      lastError,
    };
  }

  /** scope (all | com | ai) and sites (any | built) pick the source and its column. */
  function resolveSource(query) {
    const scope = String(query.scope || 'all');
    if (!['all', 'com', 'ai'].includes(scope)) throw requestError('scope must be "all", "com" or "ai"');
    const sites = String(query.sites || 'any');
    if (!['any', 'built'].includes(sites)) throw requestError('sites must be "any" or "built"');
    const series = scope === 'ai' ? (sites === 'built' ? 'aibuilt' : 'ai') : (sites === 'built' ? 'built' : 'reg');
    return { scope, sites, series, column: scope === 'com' ? 'com' : 'all' };
  }

  function listRows(rankings, { window, scope, view, q, limit, offset }) {
    const list = rankings.lists[`${window}:${scope}`];
    if (!list) return { list: null, total: 0, rows: [] };
    const seriesKey = scope === 'com' ? 'com' : 'all';
    let rows = list.rows.map(([key, names, shapes, baselineNames, expected, score, activeDays, gain = 0, daysAbove = 0, held = 0, heldPercent = 0]) => {
      const term = rankings.terms[key];
      return {
        term: term.term, kind: term.kind, names, shapes, baselineNames, expected, score, activeDays,
        isNew: baselineNames === 0,
        // How many times the usual: the window's independent uses against what the prior share predicts.
        timesUsual: baselineNames === 0 ? null : Number((shapes / Math.max(expected, 0.5)).toFixed(1)),
        // Gaining: spreads above the term's own normal range, and the independent uses beyond usual.
        gain, daysAbove,
        // Holding: the last 28 days against the 28 before, by the same measure.
        held, heldPercent,
        extra: Math.max(0, Math.round(shapes - expected)),
        percentOver: expected > 0 ? Math.round((shapes / expected - 1) * 100) : null,
        series: term[seriesKey], examples: term.examples,
      };
    });
    const spread = row => window === 1 || row.activeDays >= 2;
    const byScore = (left, right) => right.score - left.score || right.names - left.names || left.term.localeCompare(right.term);
    const byNames = (left, right) => right.names - left.names || left.term.localeCompare(right.term);
    // Rising: at least twice the usual. Anything less is ordinary day-to-day movement.
    const risen = row => row.score > 0 && spread(row) && (row.isNew || row.timesUsual >= RISING_TIMES_USUAL);
    const gainingNow = row => row.gain >= GAIN_MIN_SCORE && row.expected > 0 && row.shapes >= GAIN_MIN_LIFT * row.expected
      && row.daysAbove >= Math.ceil(GAIN_DAYS_ABOVE_SHARE * window);
    const holding = row => row.held >= GAIN_MIN_SCORE && row.heldPercent >= (GAIN_MIN_LIFT - 1) * 100;
    if (view === 'gaining') {
      rows = rows.filter(row => row.kind !== 'coined').map(row => ({ ...row, gainingNow: gainingNow(row), holding: holding(row) }));
      // Terms gaining in this period lead, strongest first; terms only holding an earlier gain follow.
      const qualifying = [
        ...rows.filter(row => row.gainingNow).sort((left, right) => right.gain - left.gain || right.names - left.names || left.term.localeCompare(right.term)),
        ...rows.filter(row => !row.gainingNow && row.holding).sort((left, right) => right.held - left.held || right.names - left.names || left.term.localeCompare(right.term)),
      ];
      // A search also shows established terms inside their normal range, after those. Terms at
      // twice their usual or more without steady prior use belong to Rising, not here.
      const steady = row => !row.gainingNow && !row.holding && row.baselineNames > 0 && row.timesUsual < RISING_TIMES_USUAL;
      rows = q ? [...qualifying, ...rows.filter(steady).sort(byNames)] : qualifying;
    }
    else if (view === 'rising') rows = rows.filter(row => row.kind !== 'coined' && risen(row)).sort(byScore);
    else if (view === 'coined') rows = rows.filter(row => row.kind === 'coined' && risen(row)).sort(byScore);
    else if (view === 'new') rows = rows.filter(row => row.isNew && row.score > 0 && spread(row)).sort(byScore);
    else rows = rows.filter(row => row.kind !== 'coined').sort(byNames);
    if (q) rows = rows.filter(row => row.term.includes(q));
    return { list, total: rows.length, rows: rows.slice(offset, offset + limit) };
  }

  async function list(query = {}) {
    const window = Number(query.window || 3);
    if (!WINDOWS.includes(window)) throw requestError(`window must be one of ${WINDOWS.join(', ')}`);
    const { scope, sites, series, column } = resolveSource(query);
    const view = String(query.view || 'gaining');
    if (!['gaining', 'rising', 'new', 'top', 'coined'].includes(view)) throw requestError('view must be gaining, rising, new, top or coined');
    const q = String(query.q || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(query.limit) || 100)));
    const offset = Math.max(0, Math.trunc(Number(query.offset) || 0));
    const rankings = await loadRankings();
    if (!rankings) {
      void ensureCurrent();
      return { status: 'building', building: true, rows: [], total: 0, lastError };
    }
    const source = series === 'reg' ? rankings : rankings.series?.[series];
    if (!source) {
      // The site-based sources are counted after the registrations; until then this view has nothing to show.
      void ensureCurrent();
      return { status: 'building', building: true, scope, sites, source: series, rows: [], total: 0, lastError };
    }
    const { list: chosen, total, rows } = listRows(source, { window, scope: column, view, q, limit, offset });
    return {
      status: 'ok',
      window, scope, sites, source: series, view, q,
      latestDay: source.latestDay,
      windowDays: source.indexedDays.slice(-window),
      baselineDays: chosen?.baselineDays || 0,
      windowTotal: chosen?.windowTotal || 0,
      seriesDays: source.seriesDays,
      excludedExtensions: rankings.excludedExtensions,
      builtAt: rankings.builtAt,
      building: Boolean(building),
      total, offset, limit, rows,
    };
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(__filename, { workerData: { emergentKeywordsLookup: true, universeDir } });
    const fail = error => {
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
      worker = null;
    };
    worker.on('message', ({ id, result, error }) => {
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      // An idle lookup worker must not hold the process open; one with work owed must.
      if (!pending.size) worker?.unref();
      if (error) waiter.reject(new Error(error)); else waiter.resolve(result);
    });
    worker.on('error', fail);
    worker.on('exit', () => fail(new Error('keyword lookup worker stopped')));
    worker.unref();
    return worker;
  }

  async function detail(query = {}) {
    const term = String(query.term || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (term.length < 2) throw requestError('term must have at least two letters or digits');
    if (term.length > 40) throw requestError('term is too long');
    const { scope, sites, series, column } = resolveSource(query);
    const mode = String(query.mode || 'word');
    if (!['word', 'contains'].includes(mode)) throw requestError('mode must be "word" or "contains"');
    const kind = String(query.kind || '');
    if (kind && !Object.values(KINDS).includes(kind)) throw requestError('kind must be word, phrase or coined');
    const span = Math.max(1, Math.min(90, Math.trunc(Number(query.days) || 30)));
    const limit = Math.max(1, Math.min(1000, Math.trunc(Number(query.limit) || 200)));
    const offset = Math.max(0, Math.trunc(Number(query.offset) || 0));
    const tapeDays = (await listTapeDays(universeDir, Date.now(), series)).slice(-span).map(day => day.day);
    if (!tapeDays.length) throw requestError('No days are available for this source yet', 503);
    const cacheKey = JSON.stringify([term, kind, mode, series, column, tapeDays[0], tapeDays.at(-1), tapeDays.length, series === 'reg' ? '' : rankingsCache?.mtimeMs]);
    let result = lookupCache.get(cacheKey);
    if (!result) {
      result = new Promise((resolve, reject) => {
        const id = nextRequest++;
        pending.set(id, { resolve, reject });
        const lookupWorker = ensureWorker();
        lookupWorker.ref();
        lookupWorker.postMessage({ id, term, kind, mode, scope: column, series, days: tapeDays });
      });
      lookupCache.set(cacheKey, result);
      result.catch(() => lookupCache.delete(cacheKey));
      if (lookupCache.size > 60) lookupCache.delete(lookupCache.keys().next().value);
    }
    const found = await result;
    return {
      term, kind: found.kind, mode, scope, sites, source: series,
      total: found.total,
      latestDay: tapeDays.at(-1), oldestDay: tapeDays[0],
      days: found.days,
      truncated: found.truncated,
      offset, limit,
      names: found.names.slice(offset, offset + limit),
      listed: found.names.length,
    };
  }

  return { start, status, list, detail, ensureCurrent, universeDir };
}

function registerEmergentKeywordRoutes(app, engine) {
  const route = handler => async (req, res) => {
    try { res.set('Cache-Control', 'no-store'); res.json(await handler(req.query || {})); }
    catch (error) { res.status(error.statusCode || 500).json({ error: error.message || 'Keyword query failed' }); }
  };
  app.get('/api/keywords/emergent', route(query => engine.list(query)));
  app.get('/api/keywords/names', route(query => engine.detail(query)));
  app.get('/api/keywords/status', route(() => engine.status()));
}

module.exports = {
  createEmergentKeywords, registerEmergentKeywordRoutes,
  termsOfLabel, labelUsesTerm, loadDictionary, indexDayText, rankDays, build, lookupTerm, listTapeDays, deriveLiveTapes,
  INDEX_VERSION, WINDOWS, SCOPES, BASELINE_DAYS, MIN_NAMES,
};

if (!isMainThread && workerData?.emergentKeywordsLookup) {
  parentPort.on('message', async ({ id, ...request }) => {
    try { parentPort.postMessage({ id, result: await lookupTerm(workerData.universeDir, request) }); }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
  });
} else if (require.main === module && process.argv[2] === '--build') {
  // The build shares the machine with the site: lowest scheduling priority.
  try { os.setPriority(19); } catch { /* advisory */ }
  build(process.argv[3], { log: line => console.log(line) })
    .then(result => { if (process.send) process.send(result); else console.log(JSON.stringify(result)); })
    .catch(error => { if (process.send) process.send({ ok: false, error: error.message }); else console.error(error); process.exitCode = 1; });
}
