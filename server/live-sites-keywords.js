'use strict';

/**
 * Keyword breakdown of the sites that went live on one day in one extension:
 * which words builders put in their names and on their pages, counted by
 * site, with examples. Computed on request from the live-sites feed (a few
 * thousand rows at most) and kept for five minutes; nothing runs in the
 * background. The counting is done here so that whoever asks (a person, or
 * an agent with little room to read) gets the whole day in one small answer
 * instead of a thousand rows to tally.
 */

const { segmentDomainLabel, textTerms } = require('./live-trends');

const PATH = '/api/live-keywords';
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;
const MAX_PAGES = 40; // 40,000 sites: far more than one extension sees in a day
const KEEP_MS = 5 * 60_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function requestError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function parseQuery(query = {}) {
  const one = value => (Array.isArray(value) ? value[0] : value);
  const zone = String(one(query.zone) ?? '').trim().toLowerCase().replace(/^\./, '');
  if (!zone || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(zone)) throw requestError('zone is required: an extension such as ai or com');
  const rawDay = String(one(query.day) ?? '').trim().toLowerCase();
  if (rawDay && rawDay !== 'today' && rawDay !== 'latest' && !DAY.test(rawDay)) throw requestError('day must be YYYY-MM-DD, today or latest');
  let limit = DEFAULT_LIMIT;
  const rawLimit = one(query.limit);
  if (rawLimit !== undefined && rawLimit !== '') {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw requestError(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return { zone, day: DAY.test(rawDay) ? rawDay : null, limit };
}

/** The part of a domain a builder chose: everything before the extension. */
function labelOf(domain, zone) {
  const name = String(domain || '').toLowerCase();
  const suffix = '.' + zone;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name.split('.')[0];
}

/**
 * Counts, by site, the words in the names and on the pages of `items`
 * ({ domain, title, description }). A word counts once for a site however
 * often that site uses it.
 */
function keywordBreakdown(items, { zone, limit = DEFAULT_LIMIT } = {}) {
  const names = new Map();
  const pages = new Map();
  const phrases = new Map();
  const add = (map, word, domain) => {
    let entry = map.get(word);
    if (!entry) map.set(word, entry = { sites: 0, examples: [] });
    entry.sites += 1;
    if (entry.examples.length < 3) entry.examples.push(domain);
  };
  let coined = 0;
  for (const item of items) {
    const label = labelOf(item.domain, zone);
    const inName = new Set(segmentDomainLabel(label).filter(word => word !== '?' && word.length >= 3 && word !== zone));
    if (!inName.size) coined += 1;
    for (const word of inName) add(names, word, item.domain);
    for (const term of new Set(textTerms(item.title, item.description, ''))) {
      if (term === label || term === zone) continue;
      add(term.includes(' ') ? phrases : pages, term, item.domain);
    }
  }
  const top = (map, min) => [...map]
    .filter(([, entry]) => entry.sites >= min)
    .sort((a, b) => b[1].sites - a[1].sites || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([word, entry]) => ({ word, sites: entry.sites, examples: entry.examples }));
  return {
    sites: items.length,
    // Names with no dictionary word in them: invented or foreign.
    coinedNames: coined,
    wordsInNames: top(names, 1),
    wordsOnPages: top(pages, 2).map(({ word, sites }) => ({ word, sites })),
    phrasesOnPages: top(phrases, 2).map(({ word, sites }) => ({ word, sites })),
  };
}

function createLiveSitesKeywords({ feed, now = () => Date.now() } = {}) {
  const kept = new Map();
  async function query(rawQuery = {}, { signal } = {}) {
    const { zone, day: wanted, limit } = parseQuery(rawQuery);
    const key = `${zone}|${wanted || ''}|${limit}`;
    const hit = kept.get(key);
    if (hit && now() - hit.at < KEEP_MS) return hit.body;
    const items = [];
    let day = wanted;
    let cursor;
    let complete = false;
    let oldest = null;
    // The feed is newest first. With no day named, the newest day it holds for
    // this extension is the day; reading stops at the first older site.
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await feed.query({ zone, limit: '1000', window: '7d', ...(cursor ? { cursor } : {}) }, { signal });
      const rows = body.items || [];
      if (!day && rows.length) day = rows[0].day;
      let older = false;
      for (const row of rows) {
        if (row.day && (!oldest || row.day < oldest)) oldest = row.day;
        if (row.day === day) items.push(row);
        else if (row.day < day) older = true;
      }
      cursor = body.nextCursor;
      if (older || !cursor || !rows.length) { complete = true; break; }
    }
    // A named day the pages never reached is not a day with no sites: say how
    // far back this did read instead of answering with a count of zero.
    if (wanted && !complete && !items.length) {
      const error = new Error(`.${zone} has more sites than one answer reads back to ${wanted}; the oldest day read was ${oldest || 'none'}. Ask for that day or a later one.`);
      error.statusCode = 400;
      throw error;
    }
    const body = {
      zone,
      day: day || null,
      // false only if the day held more sites than this reads in one answer.
      complete,
      ...keywordBreakdown(items, { zone, limit }),
      counting: 'Each word counts once per site. wordsInNames are words inside the domain name; wordsOnPages and phrasesOnPages come from site titles and descriptions and are listed when two or more sites share them.',
    };
    kept.set(key, { at: now(), body });
    if (kept.size > 200) kept.delete(kept.keys().next().value);
    return body;
  }
  return { query };
}

function registerLiveSitesKeywordsRoutes(app, keywords) {
  app.get(PATH, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const controller = new AbortController();
      res.once?.('close', () => { if (!res.writableEnded) controller.abort(); });
      return res.json(await keywords.query(req.query || {}, { signal: controller.signal }));
    } catch (error) {
      const status = error.statusCode === 400 ? 400 : 503;
      if (status === 503) console.error(`[LiveSitesKeywords] read failed: ${error.message}`);
      return res.status(status).json(status === 400
        ? { error: error.message }
        : { error: 'live sites keywords unavailable', retryable: true });
    }
  });
}

module.exports = { PATH, parseQuery, labelOf, keywordBreakdown, createLiveSitesKeywords, registerLiveSitesKeywordsRoutes };
