'use strict';

/**
 * "What are the top names at auction, by extensions taken?" in one call.
 *
 * The general grid route (/api/domains) answers this, but only once the caller
 * has put together a stream, an extension filter, a date window, a sort field
 * and a sort direction; an agent with little room to read got that wrong three
 * times running. This route takes plain words (venue, tld, when), asks
 * /api/domains the one right question over the loopback, and hands back a
 * short list. It holds no query logic of its own: /api/domains stays the only
 * place the inventory is filtered and ranked.
 */

const { STREAM_DESCRIPTORS } = require('./provider-snapshot-registry');

const PATH = '/api/auction-top';
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const RANKING = 'most extensions taken first';
const WHEN_WORDS = ['today', 'tomorrow', 'next24h'];
const WHEN_HELP = 'when must be today, tomorrow, next24h or a YYYY-MM-DD date; leave it out for every auction still open';
const EXTENSION = /^[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9-]{1,63})?$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

// godaddy-auction -> godaddy, and so on: every auction board the server holds.
const VENUES = Object.freeze(Object.fromEntries(STREAM_DESCRIPTORS
  .map(descriptor => descriptor.stream)
  .filter(stream => stream.endsWith('-auction'))
  .map(stream => [stream.slice(0, -'-auction'.length), stream])));

function requestError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

const one = value => (Array.isArray(value) ? value[0] : value);
const word = value => String(one(value) ?? '').trim().toLowerCase();

function extension(raw, name) {
  const bare = raw.replace(/^\./, '');
  if (!EXTENSION.test(bare)) throw requestError(`${name} must be an extension such as ai or com`);
  return '.' + bare;
}

function realDay(raw) {
  const match = raw.match(DAY);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function parseQuery(query = {}) {
  const venue = word(query.venue);
  const venues = Object.keys(VENUES);
  if (!Object.hasOwn(VENUES, venue)) throw requestError(`venue is required: ${venues.slice(0, -1).join(', ')} or ${venues.at(-1)}`);
  const rawTld = word(query.tld);
  const tld = rawTld && rawTld !== 'all' ? extension(rawTld, 'tld') : null;
  const rawTakenIn = word(query.takenIn);
  const takenIn = rawTakenIn ? extension(rawTakenIn, 'takenIn') : null;
  const rawWhen = word(query.when);
  if (rawWhen && !WHEN_WORDS.includes(rawWhen) && !realDay(rawWhen)) throw requestError(WHEN_HELP);
  let limit = DEFAULT_LIMIT;
  const rawLimit = one(query.limit);
  if (rawLimit !== undefined && rawLimit !== '') {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw requestError(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
  }
  return { venue, stream: VENUES[venue], tld, takenIn, when: rawWhen || null, limit };
}

/** The one /api/domains question this route asks. The ranking is fixed. */
function upstreamQuery({ stream, tld, takenIn, when, limit }) {
  return {
    stream,
    ...(tld ? { tld } : {}),
    ...(takenIn ? { takenIn } : {}),
    ...(when ? { dateWindow: when } : {}),
    sortField: 'tlds_taken',
    sortDir: 'DESC',
    limit: String(limit),
  };
}

function shortTime(value) {
  return typeof value === 'string' ? value.replace(/\.\d{3}Z$/, 'Z') : null;
}

/** The short answer, from an /api/domains page. Everything else is left out. */
function answer(parsed, page) {
  const body = {
    venue: parsed.venue,
    tld: parsed.tld ? parsed.tld.slice(1) : 'all',
    when: parsed.when || 'all open auctions',
    total: Number(page.total) || 0,
    ranking: RANKING,
    names: (Array.isArray(page.domains) ? page.domains : []).slice(0, parsed.limit).map(row => ({
      domain: row.domain,
      extensionsTaken: row.tlds_taken ?? null,
      // false: the count is not confirmed across every extension; never show it as exact.
      verified: row.tlds_verified === true || row.tlds_verified === 1,
      price: row.auction_price ?? null,
      bids: row.bid_count ?? null,
      ends: shortTime(row.auction_end),
    })),
  };
  if (parsed.takenIn) {
    const complete = page.siblingCoverage?.complete === true;
    body.coverage = complete
      ? { complete: true }
      : { complete: false, note: 'this list is a lower bound until the scan completes' };
  }
  return body;
}

function createAuctionTop({ port, fetchImpl = (...args) => fetch(...args), timeoutMs = 90_000 } = {}) {
  /** Resolves { status, body }; throws only for a bad request (statusCode 400). */
  async function query(rawQuery = {}, { signal } = {}) {
    const parsed = parseQuery(rawQuery);
    const url = new URL(`http://127.0.0.1:${port}/api/domains`);
    for (const [key, value] of Object.entries(upstreamQuery(parsed))) url.searchParams.set(key, value);
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    let response;
    let page;
    try {
      response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.any(signals) });
      page = await response.json();
    } catch (error) {
      return { status: 503, body: { error: 'auction-inventory-unreachable', message: 'The auction inventory did not answer. Retry shortly.', retryable: true } };
    }
    if (response.status === 503) {
      return { status: 503, body: {
        error: page?.error || 'inventory-unavailable',
        message: page?.message || 'The auction inventory is not ready. Retry shortly.',
        retryable: true,
      } };
    }
    if (response.status === 400) return { status: 400, body: { error: String(page?.error || 'bad request') } };
    if (!response.ok) return { status: 502, body: { error: page?.error || 'auction-inventory-failed', retryable: false } };
    // The answer promises one ranking. If the grid ranked some other way, say so rather than send a wrong list.
    const sort = page?.sortApplied;
    if (sort && (sort.sortBy !== 'tlds_taken' || sort.sortDir !== 'DESC')) {
      return { status: 502, body: { error: 'auction-ranking-unavailable', message: 'The inventory could not be ranked by extensions taken.', retryable: false } };
    }
    return { status: 200, body: answer(parsed, page || {}) };
  }
  return { query };
}

function registerAuctionTopRoutes(app, auctionTop) {
  app.get(PATH, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const controller = new AbortController();
      res.once?.('close', () => { if (!res.writableEnded) controller.abort(); });
      const { status, body } = await auctionTop.query(req.query || {}, { signal: controller.signal });
      return res.status(status).json(body);
    } catch (error) {
      if (error.statusCode === 400) return res.status(400).json({ error: error.message });
      console.error(`[AuctionTop] read failed: ${error.message}`);
      return res.status(503).json({ error: 'auction top unavailable', retryable: true });
    }
  });
}

module.exports = { PATH, VENUES, WHEN_WORDS, RANKING, parseQuery, upstreamQuery, answer, createAuctionTop, registerAuctionTopRoutes };
