'use strict';

// Static descriptor of DomainScout\'s token-readable GET API for agent clients.
// Built from the route handlers in server/index.js, server/domainlab.js,
// server/universe-lane.js, and server/zone-intelligence.js. Documents only the
// req.query fields those handlers actually read. Never includes real tokens,
// credentials, or env values.

const AUTH_NOTE = 'Authenticate with header `x-domainscout-token: <token>` or `?token=<token>` on any GET /api/* route. All documented routes are read-only GET endpoints. Any unrecognized /api/* path answers a JSON 404 (never HTML).';

const ENDPOINTS = [
  {
    path: '/api/auction-top',
    summary: 'Top names at auction ranked by how many extensions the same name is registered in. Example: venue=namecheap&tld=ai&when=tomorrow',
    params: [
      { name: 'venue', type: 'string', required: true, description: 'godaddy, namecheap or dynadot.' },
      { name: 'tld', type: 'string', required: false, description: 'The names\' own extension (ai, com). Default: all.' },
      { name: 'when', type: 'string', required: false, description: 'Auctions ending today, tomorrow, next24h or on a YYYY-MM-DD date. Default: every open auction.' },
      { name: 'takenIn', type: 'string', required: false, description: 'Another extension the same name must also be registered in (com).' },
      { name: 'limit', type: 'integer', required: false, description: 'Names to return, 1-50. Default 10.' },
    ],
    response: 'JSON { venue, tld, when, total, ranking, names: [{ domain, extensionsTaken, verified, price, bids, ends }], coverage }. verified=false means extensionsTaken is not an exact count. coverage appears only with takenIn; complete=false means the list is a lower bound.',
  },
  {
    path: '/api/domains',
    summary: 'Paged, filterable, sortable domain search (the core research grid). For a current provider board, always set stream to one venue (`godaddy-auction`, `namecheap-auction`, or `dynadot-auction`) and make one paged query per venue; omitted stream/`all` is the materialized database view, not a union or completeness claim over the snapshot-authoritative provider boards. Example, GoDaddy auction .com names also registered in .ai, most extensions taken first, top 10: stream=godaddy-auction&tld=.com&takenIn=.ai&sortField=tlds_taken&sortDir=DESC&limit=10&fields=domain,tlds_taken,auction_price,bid_count,auction_end (fields works through api_get and keeps only those row keys). When takenIn is used, read `siblingCoverage` in the answer: complete=false means the list is only a lower bound',
    params: [
      { name: 'stream', type: 'string', required: false, description: 'Restrict results to a named inventory stream (e.g. godaddy-auction, godaddy-closeout, namecheap-auction, dynadot-auction, or a virtual _expiringNN/_expiredNN stream).' },
      { name: 'tld', type: 'string', required: false, description: 'Keep only names whose own extension is in this comma-separated list (leading dot optional). `tld=.com` returns .com names only; `tld=.com,.ai` returns both. Omit or `all` for every extension.' },
      { name: 'q', type: 'string', required: false, description: 'Base-name text search term.' },
      { name: 'searchMode', type: 'string', required: false, description: 'How q matches the base name: `contains`, `prefix`, or `suffix`.' },
      { name: 'page', type: 'integer', required: false, description: 'Page number, 1-based. Default 1.' },
      { name: 'limit', type: 'integer', required: false, description: 'Rows per page. Default 100.' },
      { name: 'sortField', type: 'string', required: false, description: 'Column to sort by. `tlds_taken` = number of extensions the name is registered in. Auction snapshot streams (godaddy-auction, godaddy-closeout, namecheap-auction, dynadot-auction) accept: tlds_taken, auction_end, expiring_at, auction_price, bid_count, age_years, length, domain, taken_in_status; anything else (including the default) is replaced by auction_end ASC and reported in `sortApplied`. Other streams accept: discovered_at (default), tlds_taken, auction_end, expiring_at, auction_price, bid_count, age_years, length, domain, taken_in_status, wayback_snapshots, expiry_date, drop_date, first_available_at, quality_score; anything else answers 400. `taken_in_status` needs takenIn.' },
      { name: 'sortDir', type: 'string', required: false, description: '`ASC` or `DESC` (case-insensitive). Default DESC.' },
      { name: 'dateWindow', type: 'string', required: false, description: 'Keeps auctions ending in a window: today, tomorrow, next24h, nextN (N days, 1-31) or a YYYY-MM-DD date; any other value is ignored. Ignored for the godaddy-closeout snapshot.' },
      { name: 'takenIn', type: 'string', required: false, description: 'Comma-separated list of OTHER extensions (up to 8, e.g. .ai or .ai,.io) the same base name must be registered in. This is not the name\'s own extension: use `tld` for that.' },
      { name: 'takenInMode', type: 'string', required: false, description: 'One of `taken`, `not_taken`, or `any`. Default taken.' },
      { name: 'includeUnavailable', type: 'string', required: false, description: 'Value `1` includes unavailable/dropped rows in a virtual expiring/expired stream.' },
    ],
    response: 'JSON page: { total, page, limit, domains }. Each row carries `tlds_taken`. Auction snapshot streams additionally echo `sortApplied`, describing the sort actually used.',
  },
  {
    path: '/api/portfolio-radar',
    summary: 'Unified, bounded acquisition radar across current auctions, closeouts, pending-delete and dropped lanes. It joins only materialized extension evidence, exact indexed live-site observations and precomputed word-aligned keyword momentum; it never starts a whole-root check or crawl.',
    params: [
      { name: 'q', type: 'string', required: false, description: 'Optional literal base-name filter.' },
      { name: 'streams', type: 'string', required: false, description: 'Comma-separated lanes. Default: godaddy-auction,godaddy-closeout,namecheap-auction,dropcatch-auction,pending-delete,dropped.' },
      { name: 'tld', type: 'string', required: false, description: 'Candidate extension. Default .com.' },
      { name: 'maxPrice', type: 'number', required: false, description: 'Maximum observed current listing price.' },
      { name: 'minTlds', type: 'integer', required: false, description: 'Minimum concrete non-excluded materialized extension count.' },
      { name: 'endingWithinHours', type: 'number', required: false, description: 'Keep candidates with a real future end/drop timestamp inside this window.' },
      { name: 'onlyWithLiveSibling', type: 'string', required: false, description: '1 requires an exact matching built sibling site in the indexed live-sites observations; 0 is the default.' },
      { name: 'sortBy', type: 'string', required: false, description: 'signal, tlds_taken, auction_end, auction_price or bid_count. Default signal.' },
      { name: 'limit', type: 'integer', required: false, description: 'Rows to return, 1-200. Default 50.' },
    ],
    response: 'JSON { generatedAt, query, coverage: { complete, partial, asOf, streams, liveSites, keywordMomentum, excludedZeroWeightTlds }, candidateCount, candidates }. Each candidate includes venue/currentPrice/bidCount/auctionEnd/venueUrl, a concrete tldEvidence.tlds list whose cardinality equals tldsTaken, a non-source siblingTlds subset, high-value sibling flags, liveSiblingSites, descriptive brandProfile, word-aligned keywordMomentum and a transparent signal formula/components. .xyz/.shop/.info contribute zero.',
  },
  {
    path: '/api/live-keywords',
    summary: 'Keyword breakdown of the sites that went live on one day in one extension, already counted: use this for "what are today\'s new .ai sites about". Example: zone=ai (today) or zone=ai&day=2026-11-29.',
    params: [
      { name: 'zone', type: 'string', required: true, description: 'Extension without the dot (ai, com, io).' },
      { name: 'day', type: 'string', required: false, description: 'YYYY-MM-DD. Default: the newest day the feed holds for that extension.' },
      { name: 'limit', type: 'integer', required: false, description: 'Words per list, 1-200. Default 30.' },
    ],
    response: 'JSON { zone, day, complete, sites, coinedNames, wordsInNames: [{ word, sites, examples }], wordsOnPages: [{ word, sites }], phrasesOnPages: [{ word, sites }], counting }. Each word counts once per site.',
  },
  {
    path: '/api/stats',
    summary: 'Cached dashboard stats snapshot (counts by stream, saved/seen/skipped, provider overlays).',
    params: [],
    response: 'JSON stats object; includes cached/stale/statsUpdatedAt metadata and a live saved count.',
  },
  {
    path: '/api/namecheap-inventory',
    summary: 'Namecheap auction-board health and freshness, including the distinct venue row total, verified as-of time, current/stale state, and last refresh error.',
    params: [],
    response: 'JSON { venue, stream, running, coverage, inventory }. `inventory` carries status, current, serveable, count, generatedAt, verifiedAt, ageMs, maxAgeMs, reason and lastAttempt. `coverage` says this is the complete active-auction feed when current, that the feed does not distinguish registration expiry from auction lifecycle, and that pending-delete, registry drop and available-to-register inventory are separate DomainScout datasets.',
  },
  {
    path: '/api/dynadot-inventory',
    summary: 'Dynadot auction-board health and freshness, including the distinct venue row total, verified as-of time, configuration/coverage limits, and last refresh error.',
    params: [],
    response: 'JSON { venue, stream, running, coverage, inventory }. `inventory` carries status, current, serveable, count, generatedAt, verifiedAt, ageMs, maxAgeMs, reason and lastAttempt. `coverage` distinguishes the complete expired/user auction board from the paced flagged-name-only fallback, and states that registration expiry, pending-delete, registry drop and available-to-register inventory are separate DomainScout datasets.',
  },
  {
    path: '/api/drop-watch/status',
    summary: 'Registry drop watch health: names that left an observed zone (e.g. .co, where registrars may no longer auction expired names) followed through the registry lifecycle until release.',
    params: [],
    response: 'JSON { ok, zones: { <tld>: { ok, reason, watching: { expired, redemption, "pending-delete", registered, new }, releasedLast7Days, dueNow, firstLookBacklog, lastZoneDay, lastCheckAt, lastError, cooldownUntil } } }. The watched names themselves are rows of the `pending-delete` stream (source "Registry Drop Watch"): `lifecycle_stage` is expired (still renewable), redemption or pending-delete, `auction_end` is the estimated release time, `registry_expiry` the expiry the registry recorded. Released names move to `just-dropped`.',
  },
  {
    path: '/api/name-research',
    summary: 'Unique base names matching a search term, ranked by cross-TLD registration count (zone index plus internal DB).',
    params: [
      { name: 'term', type: 'string', required: true, description: 'Search term, 2+ characters (also accepted as `prefix`). Multiple terms may be separated by spaces/punctuation; each must be 2+ chars.' },
      { name: 'mode', type: 'string', required: false, description: 'One of `prefix`, `suffix`, `contains`, or `exact` (aliases such as start/starts/ends accepted). Default prefix.' },
      { name: 'limit', type: 'integer', required: false, description: 'Result page size (also accepted as pageSize/resultLimit).' },
      { name: 'offset', type: 'integer', required: false, description: 'Result page offset for deterministic paging.' },
    ],
    response: 'JSON rows of { base_name, tlds_taken, tld_list, com, ai }. `tlds_taken` is only an exact whole-root count when `tlds_verified` is true for that row; otherwise it is a lower-bound zone/DB observation.',
  },
  {
    path: '/api/tlds-check',
    summary: 'Hybrid (cached plus queued) cross-TLD availability check for one base name.',
    params: [
      { name: 'baseName', type: 'string', required: true, description: 'Base name to check (also accepted as `domain`). Must match [a-z0-9-]+.' },
      { name: 'force', type: 'boolean', required: false, description: 'Force a fresh coverage refresh instead of serving the cached receipt.' },
    ],
    response: 'JSON coverage projection: { baseName, count, lowerBound, label, taken, coverage, status, queued, tldUniverse }.',
  },
  {
    path: '/api/tlds-lookup-full',
    summary: 'Full IANA-root TLD lookup for one base name; returns a queued receipt while whole-root coverage is still running.',
    params: [
      { name: 'baseName', type: 'string', required: true, description: 'Base name to check (also accepted as `domain`).' },
      { name: 'force', type: 'boolean', required: false, description: 'Force a fresh coverage refresh instead of serving the cached receipt.' },
    ],
    response: '200 JSON { baseName, taken, count, all, allCount, coverage, checkedAt } when complete; 202 JSON with a queued receipt and no exact count while whole-root coverage is pending.',
  },
  {
    path: '/api/lander-check',
    summary: 'Detects whether a single domain currently resolves to a for-sale marketplace lander page.',
    params: [
      { name: 'domain', type: 'string', required: true, description: 'Fully-qualified domain to check (must match a valid domain shape).' },
    ],
    response: 'JSON lander detection result (platform match, for-sale phrase match, final URL).',
  },
  {
    path: '/api/universe/days',
    summary: 'Lists the zone-universe day snapshots available on the universe lane tape store.',
    params: [],
    response: 'JSON { days: [{ day, adds, zones, nsMovement }, ...] }. `nsMovement` is true when that day also has an imported nameserver-movement tape (ns/summary.json).',
  },
  {
    path: '/api/universe/search',
    summary: 'Searches one universe-lane day snapshot for matching zone names.',
    params: [
      { name: 'day', type: 'string', required: true, description: 'Universe day to search, YYYY-MM-DD.' },
      { name: 'q', type: 'string', required: false, description: 'Search text; required for all modes except regex; restricted to a-z, 0-9, dot, hyphen.' },
      { name: 'mode', type: 'string', required: false, description: 'One of `contains` (default), `prefix`, `suffix`, `exact`, or `regex`.' },
      { name: 'zone', type: 'string', required: false, description: 'Restrict matches to one zone/TLD (without leading dot).' },
      { name: 'limit', type: 'integer', required: false, description: 'Max items to return per page (1-500). Default 100.' },
      { name: 'cursor', type: 'integer', required: false, description: 'Opaque paging cursor from a previous response; 0 to start.' },
    ],
    response: 'JSON { day, total, items, nextCursor, partial, tookMs }. `partial: true` means a regex search timed out before scanning the full day.',
  },
  {
    path: '/api/universe/sample',
    summary: 'Returns a deterministic random sample of names from one universe-lane day snapshot.',
    params: [
      { name: 'day', type: 'string', required: true, description: 'Universe day to sample, YYYY-MM-DD.' },
      { name: 'zone', type: 'string', required: false, description: 'Restrict the sample pool to one zone/TLD (without leading dot).' },
      { name: 'n', type: 'integer', required: false, description: 'Sample size (1-500). Default 10.' },
    ],
    response: 'JSON { day, items }. Sampling is seeded by the day, so a given day plus zone plus n is reproducible.',
  },
  {
    path: '/api/universe/ns-movement',
    summary: 'Queries the nameserver-movement tape for one universe day: names whose nameservers/DNS class changed (departures, went-live, or listed-for-sale probes).',
    params: [
      { name: 'day', type: 'string', required: false, description: 'Universe day to query, YYYY-MM-DD. Defaults to the latest day that has an imported NS-movement tape.' },
      { name: 'selection', type: 'string', required: false, description: 'One of `departures`, `went-live`, or `listed`; restricts rows to that movement selection.' },
      { name: 'from', type: 'string', required: false, description: 'Comma-separated list of previous nameserver classes to require (seller, parking, registrar, hosting, other).' },
      { name: 'to', type: 'string', required: false, description: 'Comma-separated list of current nameserver classes to require (seller, parking, registrar, hosting, other).' },
      { name: 'state', type: 'string', required: false, description: 'Restrict to rows whose probe.state equals this value (e.g. `built`).' },
      { name: 'q', type: 'string', required: false, description: 'Domain text search term; restricted to a-z, 0-9, dot, hyphen.' },
      { name: 'zone', type: 'string', required: false, description: 'Restrict matches to one zone/TLD (without leading dot).' },
      { name: 'limit', type: 'integer', required: false, description: 'Max items to return per page (1-500). Default 200.' },
      { name: 'cursor', type: 'integer', required: false, description: 'Opaque paging cursor from a previous response; 0 to start.' },
    ],
    response: 'JSON { day, selection, total, items, nextCursor }. Each item is a movement row: { domain, prev_class, today_class, selection, probe: { state, ... }, ... }.',
  },
  {
    path: '/api/universe/ns-movement/summary',
    summary: 'Returns the day-level nameserver-movement summary totals recorded alongside the movement tape for one universe day.',
    params: [
      { name: 'day', type: 'string', required: false, description: 'Universe day to summarize, YYYY-MM-DD. Defaults to the latest day that has an imported NS-movement tape.' },
    ],
    response: 'JSON summary object exactly as imported for that day (the `summary` object from the first line of the ns-movement import).',
  },
  {
    path: '/api/universe/ns-movement/import',
    summary: 'POST-only write endpoint (not a token-readable GET route): imports one day\'s nameserver-movement tape. Body is JSON-lines; the first line must be {"summary": {...}} and remaining lines are individual movement rows. Requires an import token, distinct from the standard read token.',
    params: [
      { name: 'day', type: 'string', required: true, description: 'Universe day the import applies to, YYYY-MM-DD.' },
      { name: 'token', type: 'string', required: false, description: 'Import token (also accepted via the x-domainscout-token header); must match DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN or DOMAINSCOUT_AGENT_TOKEN.' },
    ],
    response: 'JSON { day, rows, bytes, summary } on success. Responds 400 if the first body line is not {"summary": {...}}, or 401 if the token does not match.',
  },
  {
    path: '/api/universe/observed/run',
    summary: 'POST-only operator trigger (token-gated like /api/universe/ns-movement/import): runs one observed-zone capture now for a TLD listed in DOMAINSCOUT_OBSERVED_ZONES (default `si`). The capture asks the TLD\'s own authoritative nameservers for the NS delegation of every roster name, writes a canonical zone snapshot and feeds it through the same capture/diff/movement-tape/Sale Watch path as CZDS zones. The first good day for a TLD is a baseline (no movement); every later day produces movement. A day whose unknown-answer share exceeds DOMAINSCOUT_OBSERVED_MAX_UNKNOWN_RATIO (default 0.05) fails and publishes nothing.',
    params: [
      { name: 'tld', type: 'string', required: true, description: 'Observed zone to capture, without the leading dot (e.g. `si`). Must be listed in DOMAINSCOUT_OBSERVED_ZONES.' },
      { name: 'force', type: 'boolean', required: false, description: '`1` re-runs the current expected day even when it already completed.' },
      { name: 'token', type: 'string', required: false, description: 'Import token (also accepted via the x-domainscout-token header); must match DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN or DOMAINSCOUT_AGENT_TOKEN.' },
    ],
    response: '202 JSON { started, tld, day, pid } when a worker starts; 200 JSON { complete: true, tld, day } when the day is already good; 409 when a capture for that TLD is already running; 400 for a TLD that is not configured; 401 without a valid token; 503 when no token is configured.',
  },
  {
    path: '/api/universe/observed/status',
    summary: 'Token-gated status of one observed zone: whether a capture is running, plus its latest health record (roster size, queried, delegated, nxdomain, unknown, unknown ratio, carried-forward count, retired names, duration, last good day, failure reason, baseline/movement counts, feeder report). The same per-zone health also appears under `observed` in GET /api/universe/health and GET /api/universe/summary/status.',
    params: [
      { name: 'tld', type: 'string', required: true, description: 'Observed zone without the leading dot (e.g. `si`).' },
      { name: 'token', type: 'string', required: false, description: 'Import token (also accepted via the x-domainscout-token header); must match DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN or DOMAINSCOUT_AGENT_TOKEN.' },
    ],
    response: 'JSON { tld, expectedDay, running, health } where health is null before the first capture. 400 for a TLD that is not configured, 401 without a valid token.',
  },
  {
    path: '/api/universe/ct/replay',
    summary: 'Token-gated operator route for the Certificate Transparency log tail (server/ct-launches.js). The tail keeps only its current position in each log, so entries it moved past without recording are gone unless that index range is read again. POST queues ranges to read again: JSON body { ranges: [{ log, start, end }], reason } where `log` is the name or id of a log the tail follows and the range is [start, end) in that log\'s entry index. At most 1,000 ranges a request and 50,000,000 entries a range. The tail reads queued ranges beside the live logs, at its own rate and only while no live log is behind; names already recorded are duplicates, so nothing is stored twice. A live log that falls too far behind queues the range it moved past here by itself (source \'tail\'), so nothing is dropped. GET reports every range, asked for or queued by the tail, and how far it has been read. The same report appears under liveSites.ctLaunches.replay in GET /api/universe/health.',
    params: [
      { name: 'token', type: 'string', required: false, description: 'Operator token (also accepted via the x-domainscout-token header). POST accepts DOMAINSCOUT_UNIVERSE_IMPORT_TOKEN or DOMAINSCOUT_AGENT_TOKEN; GET needs DOMAINSCOUT_AGENT_TOKEN, like every other token-read route.' },
    ],
    response: 'GET: JSON { ranges: [{ id, name, start, end, source, position, remaining, entries, parseErrors, domains, launches, errors, lastError, startedAt, updatedAt, completedAt }], pending, remaining }. POST: 202 JSON { queued, duplicates, replay }; 400 for an unknown log or an invalid range; 401 without a valid token.',
  },
  {
    path: "/api/keywords/emergent",
    summary: "Words, two-word phrases and coined terms in newly registered names, ranked by how far the period sits above the share each term held in the 28 days before (server/emergent-keywords.js). Source: every name added to every zone each day. A term counts only where the name uses it as a word. Ranking weighs independent uses, so one registrant's batch is not a rise; names is the plain count and always equals the list from /api/keywords/names for the same term, kind, scope and days.",
    params: [
      { name: "window", type: "integer", required: false, description: "Days in the period, ending on the latest day: 1, 3, 7 or 14. Default 3." },
      { name: "scope", type: "string", required: false, description: "\"all\" (default; every extension that carries signal), \"com\" or \"ai\". .ai publishes no zone file, so \"ai\" counts each .ai name the first time it is seen with a live certificate." },
      { name: "sites", type: "string", required: false, description: "\"any\" (default) or \"built\": count only names whose site was observed that day as a built site (not parked, for sale, a placeholder, spam or one of a template kit)." },
      { name: "view", type: "string", required: false, description: "\"gaining\" (default; established words and phrases, registered on at least three of every four baseline days, now running above the day-to-day range of their own share; ranked by how many of those ranges above usual), \"rising\" (words and phrases at least twice their usual share), \"new\" (no registrations in the 28 days before), \"coined\" (terms that are not dictionary words) or \"top\" (most registered)." },
      { name: "q", type: "string", required: false, description: "Keep only terms containing these letters." },
      { name: "limit", type: "integer", required: false, description: "Rows to return (1-500). Default 100." },
      { name: "offset", type: "integer", required: false, description: "Rows to skip. Default 0." },
    ],
    response: "200 JSON { status: \"ok\", window, scope, view, latestDay, windowDays, baselineDays, windowTotal, seriesDays, excludedExtensions, builtAt, total, offset, limit, rows: [{ term, kind: \"word\" | \"phrase\" | \"coined\", names, shapes (independent uses), baselineNames, expected, score, activeDays, isNew, timesUsual, gain (normal ranges above usual; 0 unless established), daysAbove, held and heldPercent (the last 28 days against the 28 before, by the same measure), gainingNow and holding (Gaining view only; a search there also returns established terms with both false), extra (independent uses beyond usual), percentOver, series (names per day over seriesDays), examples }] }. While the first index is being built: { status: \"building\", rows: [] }.",
  },
  {
    path: "/api/keywords/names",
    summary: "Every newly registered name that uses one keyword, newest day first (.com first within a day), with the count per day. Reads the daily zone-addition tapes directly, so any keyword can be looked up whether or not it is ranked.",
    params: [
      { name: "term", type: "string", required: true, description: "The keyword: letters and digits, 2 to 40 characters." },
      { name: "mode", type: "string", required: false, description: "\"word\" (default; names that use the term as a word) or \"contains\" (names with those letters anywhere)." },
      { name: "kind", type: "string", required: false, description: "With mode=word: \"word\", \"phrase\" or \"coined\", to match a ranked row exactly. Omit to accept any." },
      { name: "scope", type: "string", required: false, description: "\"all\" (default), \"com\" or \"ai\"." },
      { name: "sites", type: "string", required: false, description: "\"any\" (default) or \"built\", as for /api/keywords/emergent." },
      { name: "days", type: "integer", required: false, description: "Days to read, ending on the latest day (1-90). Default 30." },
      { name: "limit", type: "integer", required: false, description: "Names to return (1-1000). Default 200." },
      { name: "offset", type: "integer", required: false, description: "Names to skip. Default 0." },
    ],
    response: "200 JSON { term, kind, mode, scope, total, latestDay, oldestDay, days: [{ day, names }], names: [{ label, extensions, day }], listed, truncated (true when more than 5,000 names match; total still counts all of them), offset, limit }.",
  },
  {
    path: "/api/keywords/status",
    summary: "Whether the keyword rankings cover the latest day of zone additions.",
    params: [
    ],
    response: "200 JSON { latestDay, latestTapeDay, current, builtAt, indexedDays, building, lastBuild, lastError }.",
  },
  {
    path: '/api/universe/themes',
    summary: 'Serves the vendored theme-convergence engine (independence-breadth scoring with single-actor-kit collapse) precomputed from the cloud registration-universe tapes, or (source=sales) from the Sale Watch likely-sale ledger.',
    params: [
      { name: 'source', type: 'string', required: false, description: 'Engine input: "registrations" (default, unchanged) uses the cloud universe lane\'s daily CZDS registration-add tapes. "sales" uses the Sale Watch likely-sale ledger: entries whose tier is verified, probable or suspected AND whose classification is not owner-migration or portfolio-kit (a single-actor bulk-adoption "platform" row), whose reportDate falls within the span; the reference span uses the identical rule over its own dates. "candidates" uses the FULL Sale Watch candidate tape underneath that ledger (the same reader GET /api/sale-watch/candidates pages, over the requested from/to and the reference span, walked end to end server-side rather than sampled): a three-day window holds thousands of built candidates and tens of thousands eligible, far more than any caller can read, so theme convergence over the whole tape is computed here. Default input is BUILT candidates (probed, and the probe found an operating site); see builtOnly.' },
      { name: 'builtOnly', type: 'boolean', required: false, description: 'source=candidates only (a 400 on any other source). Default true: the engine input is built candidates (probed, and the probe found an operating site). false widens the input to every eligible candidate in the window, including unprobed ones.' },
      { name: 'from', type: 'string', required: false, description: 'Current span start day, YYYY-MM-DD. Omit both from and to to use the default 7-day window ending on the latest complete universe day.' },
      { name: 'to', type: 'string', required: false, description: 'Current span end day, YYYY-MM-DD.' },
      { name: 'refFrom', type: 'string', required: false, description: 'Reference span start day, YYYY-MM-DD. Defaults to a preceding window of equal length immediately before `from`.' },
      { name: 'refTo', type: 'string', required: false, description: 'Reference span end day, YYYY-MM-DD.' },
      { name: 'limit', type: 'integer', required: false, description: 'Maximum themes to return (1-200). Default 50.' },
      { name: 'q', type: 'string', required: false, description: 'Substring filter applied to the theme token.' },
    ],
    response: '200 JSON { range, referenceRange, coverage: { daysPresent, daysMissing, zonesPerDay, comPresent }, referenceCoverage: { daysPresent, daysMissing, zonesPerDay, comPresent } (same shape as coverage, for the reference span every theme\'s `rise` is computed against), riseBasis: "complete-reference" | "partial-reference" (partial when referenceCoverage.daysMissing is non-empty), computedAt, engineVersion, themes: [ { theme, convergence, rise, labels, distinctRoots, distinctConstructions, distinctZones, topZones, kitCollapsed, examples } ] } once computed for source=registrations. For source=sales the top level additionally carries `source: "sales"` and `classifierVersion` (the sale-watch-evidence classifier version the ledger rows were assessed under; a version bump invalidates any stored sales result and forces recompute), and each theme additionally carries `buyers` (count of distinct destination nameserver sets among its likely-sale names), `topBuyerShare` (the largest such set\'s share of the theme\'s names), `builtCount` (names whose destination is an operating site), and `buyerIndependence` (0-1 Gini-Simpson diversity across destination sets; 0 when every name shares one destination regardless of count, approaching 1 across many similarly sized independent destinations) -- sales themes are ranked by buyerIndependence first, then builtCount, then convergence, so a theme carried by many independent built buyers ranks above one carried by a single destination set. For source=sales each example is `{ label, zones, reportDate, tier, fromProvider, toProvider, buyerTitle }` instead of the registrations example shape. For source=candidates the top level additionally carries `source: "candidates"`, `builtOnly` and `inputDigest` (a digest of the candidate reader\'s own window-wide input: per-day ingest receipts and cursor completeness, the eligible census, what the receipts excluded and why, and every batch destination set with its count -- new ingest changes it and invalidates any stored result for the same range), and each theme carries `independentBuyers` (distinct destination nameserver sets, EXCLUDING every set the reader reports as a batch of >=10 names in the window, so one actor moving a block counts as zero independent buyers), `names` and `builtNames` (batch names ARE still listed here), `examples` as `{ domain, departureDay, buyerTitle, destination }` rows diversified across independent destinations first, `rise` versus the reference span, and `batchesCollapsed` (each excluded batch set with its names in this theme and its window-wide count, so the collapse is auditable). Candidate themes are ranked by independentBuyers first, then builtNames, then convergence x rise, so a theme several independent buyers converge on always outranks one actor\'s kit however many names the kit holds. 202 JSON { status: "pending", range, referenceRange, startedAt } while a deduplicated background job computes an on-demand (source, range); poll again until 200.',
  },
  {
    path: '/api/domainlab/daily',
    summary: 'Daily-diff token/keyword registration counts across the zone index (DomainLab).',
    params: [
      { name: 'limit', type: 'integer', required: false, description: 'Maximum rows to return; bounded internally by computeDailyTokens.' },
    ],
    response: 'JSON { ok: true, ... } from computeDailyTokens describing per-token daily registration activity.',
  },
  {
    path: '/api/domainlab/trending',
    summary: 'Currently trending fragments/tokens across newly registered names (DomainLab).',
    params: [
      { name: 'limit', type: 'integer', required: false, description: 'Maximum rows to return; bounded internally by computeTrending.' },
    ],
    response: 'JSON { ok: true, ... } from computeTrending: ranked terms with momentum, quality score, and zone spread.',
  },
  {
    path: '/api/domainlab/term/:term',
    summary: 'Cross-TLD ownership and registration history for one exact token/term (DomainLab).',
    params: [
      { name: 'term', type: 'path', required: true, description: 'Lowercase token/term, [a-z0-9-]+, path segment (max 80 chars).' },
    ],
    response: 'JSON { ok: true, term, history, currentZones, exampleLiveDomains, crossTldOwnership, words }.',
  },
  {
    path: '/api/zone-intelligence',
    summary: 'Zone-diff evidence: token movement, per-token domains, drop events, gem ranking, or availability gaps.',
    params: [
      { name: 'from', type: 'string', required: false, description: 'Range start date, YYYY-MM-DD.' },
      { name: 'to', type: 'string', required: false, description: 'Range end date, YYYY-MM-DD.' },
      { name: 'mode', type: 'string', required: false, description: 'One of `movement` (default), `token-domains`, `drops`, `gems`, or `gaps`.' },
      { name: 'limit', type: 'integer', required: false, description: 'Maximum rows to return.' },
      { name: 'token', type: 'string', required: false, description: 'Token to look up; required when mode is token-domains.' },
      { name: 'onlyConfirmed', type: 'boolean', required: false, description: 'For mode gaps: only return rows with a confirmed availability gap.' },
    ],
    response: 'JSON { mode, range, rows, evidence } with a receipted completeness object describing source coverage for the range.',
  },
  {
    path: '/api/sale-watch/daily/trends',
    summary: 'Fast in-memory reverse-engineering rollup over recent DNS-detected end-user sales (14, 30, or 90 days): breakout segmented words, suffix/prefix roots ([Word]+Root formulas), semantic themes, and recent hand-registrations that already converted into real branded businesses. Example: window=30&tape=aftermarket&soldOnly=1&tld=com',
    params: [
      { name: 'window', type: 'integer', required: false, description: 'Window in days: 14, 30, or 90. Default 30.' },
      { name: 'tape', type: 'string', required: false, description: 'aftermarket (default), builder, or all.' },
      { name: 'soldOnly', type: 'boolean', required: false, description: '1 (default) keeps only sold names; 0 also includes leads.' },
      { name: 'tld', type: 'string', required: false, description: 'Optional bare extension filter, e.g. com or ai.' },
      { name: 'theme', type: 'string', required: false, description: 'Optional semantic theme filter, e.g. ai, developer, security, finance.' },
      { name: 'recentRegYears', type: 'integer', required: false, description: 'How many recent registration years count as a recent hand-reg sale (1-15). Default 3.' },
      { name: 'minCount', type: 'integer', required: false, description: 'Minimum sales required for a word/suffix/prefix/theme row (1-20). Default 2.' },
      { name: 'limit', type: 'integer', required: false, description: 'Max rows per section (1-100). Default 30.' },
    ],
    response: 'JSON { schema: "domainscout.sale-watch-daily-trends/v1", from, to, windowDays, totals, topWords, topSuffixes, topPrefixes, topThemes, recentHandRegSales }. Filters out spam/kit rows and glue stop words.',
  },
  {
    path: '/api/sale-watch/daily',
    summary: 'Fast in-memory daily feed of DNS-detected end-user domain sales (14, 30, or 90 days), newest first, with original registration date, marketplace venue, segmented words, cross-TLD count, and scraped buyer website title/copy. Use tape=aftermarket for real aftermarket sales or scope=ledger&verdict=sold for full departure ledger.',
    params: [
      { name: 'window', type: 'integer', required: false, description: 'Window in days: 14 (default), 30, or 90.' },
      { name: 'tape', type: 'string', required: false, description: 'aftermarket, builder, noise, or all (default).' },
      { name: 'scope', type: 'string', required: false, description: 'leads (default in-memory snapshot) or ledger (complete departure ledger).' },
      { name: 'verdict', type: 'string', required: false, description: 'With scope=ledger: comma-separated verdicts such as sold or lead.' },
      { name: 'q', type: 'string', required: false, description: 'Optional search term matching domain, segmented words, buyer title, or theme.' },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque pagination.nextCursor from the previous page.' },
    ],
    response: 'JSON { schema: "domainscout.sale-watch-daily/v1", from, to, windowDays, days: [{ day, counts, sold, rows: [{ domain, reportDate, tier, derived: { tape, registeredDate, sold, soldReason, venue, words, otherExtensions }, buyerTitle, siteText, search }] }], pagination }.',
  },
  {
    path: '/api/sale-watch/daily/evidence',
    summary: 'Full stored DNS/RDAP/site evidence for one domain from the Sale Watch daily feed.',
    params: [
      { name: 'domain', type: 'string', required: true, description: 'Lowercase domain name, e.g. storybind.com.' },
    ],
    response: 'JSON forensic evidence record for that domain, or 404 if not stored.',
  },
  {
    path: '/api/sale-watch/trends',
    summary: 'Fast in-memory keyword trends across adjudicated aftermarket sales, with an equal prior-window baseline, seller venues, buyer-built confirmations, and recent hand-reg conversions.',
    params: [
      { name: 'days', type: 'integer', required: false, description: '7, 14, or 30. Default 30.' },
      { name: 'scope', type: 'string', required: false, description: 'sellers (default), built, or all. Sellers keeps recognized seller departures plus confirmed buyer-built sites; all includes raw departures.' },
      { name: 'origin', type: 'string', required: false, description: 'Alias for scope for clients that describe the filter as origin.' },
      { name: 'tld', type: 'string', required: false, description: 'Optional bare extension such as com, ai, or io.' },
      { name: 'q', type: 'string', required: false, description: 'Optional keyword substring filter.' },
      { name: 'sort', type: 'string', required: false, description: 'score, count, built, or lift. Default score.' },
      { name: 'limit', type: 'integer', required: false, description: 'Rows to return, 1-200. Default 50.' },
    ],
    response: 'JSON { keywords: [{ keyword, score, salesCount, builtCount, recentHandRegCount, currentCount, priorCount, delta, liftRatio, isNew, tldBreakdown, venues, examples }], meta: { source, windowDays, currentWindow, priorWindow, matchedSales, venueCounts, excludedExpiredRows, excludedLowQualityTldRows, coverage } }. Served from the in-memory daily snapshot; no search-document scan.',
  },
  {
    path: '/api/sale-watch/trend/rising',
    summary: 'Precomputed rising words in sold domains across the Sale Watch ledger (last 7 days vs prior 21 days).',
    params: [],
    response: 'JSON { schema: "domainscout.sale-watch-trend-rising/v1", to, days, recentDays, priorDays, soldNames: { recent, prior }, words: [{ word, recent, prior, priorPerWindow, rise, ratio }] }.',
  },
  {
    path: '/api/sale-watch/trend',
    summary: '90-day daily sold, lead, and moved count series for one exact word in the Sale Watch ledger. Example: q=compute',
    params: [
      { name: 'q', type: 'string', required: true, description: 'Single keyword of 2 to 40 letters or digits, e.g. compute.' },
    ],
    response: 'JSON { schema: "domainscout.sale-watch-trend/v1", q, days, from, to, byDay: [{ day, sold, lead, moved, expired, total }] }.',
  },
  {
    path: '/api/sale-watch/freshness',
    summary: 'Sale Watch freshness contract: one verdict (current | degraded | stale) for whether the Probably sold page is current, plus the parts it was derived from. Read-only, token-authenticated like the other agent reads, answered from cheap indexed reads in the off-main db-read worker. The Probably sold status line and the out-of-process watchdog (bin/sale-watch-watchdog.js) read this same contract.',
    params: [],
    response: 'JSON { schema: "domainscout.sale-watch-freshness/v1", verdict, checkedAt, reasons[], checks: [{ name, status: ok|pending|degraded|stale, detail }], pending: [check names not yet cheaply readable, e.g. seller-backlog while candidate keys backfill; pending never raises the verdict], waveRunning: { healthy, startedAt, lastHeartbeatAt, stage } | null, parts: { wave: { lastCleanFinishedAt, consecutiveFailures, failingSince, failingStages, lastFailureReason, inProgressSince, inProgressStage }, movement: { latestImportedDay, importedDays, newestAvailableDay, availableDays, expectedDay }, discovery: { bytes, limitBytes }, wal: { bytes, limitBytes }, assessments: { dirtyBacklog, oldestDirtyAt, version, currentVersion, versionComplete }, probableList: { newestReportDate }, disk: { freeBytes, totalBytes } }, thresholds }. Stale when no clean wave finished within 2 hours, two or more consecutive waves failed, a running wave stopped heartbeating, any movement day up to the expected day (today from 09:00 UTC, else yesterday) is missing, the dirty assessment backlog is older than 1 hour, the discovery file exceeds its limit, or disk/wal are critical. A missing movement day is never a pass. Cache-Control: no-store. An unreadable contract answers 503 with verdict "stale"; a read-worker timeout or busy read lane is never a stale verdict: it answers 200 with readPending and the last real verdict marked refreshing (verdictFromReads true), or before any verdict a degraded reply whose only check, freshness-read, is pending. Also carries rebuild (classifier rebuild progress, informational) and reader (the plain status sentence the page shows).',
  },
  {
    path: '/api/sale-watch',
    summary: 'Native end-user sale-ledger projection over AgentForge-collected sale evidence.',
    params: [],
    response: 'JSON sale-watch ledger projection for the current user. A departure from registrar-default or hosting DNS (never a marketplace/parking listing) straight onto a registrar that mandates its own nameservers (e.g. Cloudflare), with a matching registry transfer to that registrar, is classified `owner-migration` and excluded from verified/probable/suspected: this is an existing owner migrating registrars, not a sale footprint. Prior parked/for-sale site evidence or an observed aftermarket listing can still promote such a row into the ordinary tiers. owner-migration rows remain visible in excludedEntries with a counterEvidence line explaining the exclusion. `coverage.reconstruction.intakeCoverage` is an array of per-day zone-movement intake receipts (most recent first), each `{ day, departures, platformExcluded, topLearnedPlatforms: [{provider, nsKey, count}] (up to 10, highest count first), expiryExcluded, ownerMigrationExcluded, eligible, probed, probeFailures, cursorComplete, tiers: { probable, suspected, transfer } }`: `departures` is that day\'s total zone-movement departures observed; `platformExcluded`/`expiryExcluded` are departures excluded at ingest because their destination nameservers are a known or newly-learned marketplace/parking platform, or a known expiry/suspension lander, respectively (never counted as `eligible`); `eligible` is what remains after platform, expiry, and policy exclusions; `probed`/`probeFailures`/`ownerMigrationExcluded`/`tiers` are counted from the current state of that day\'s candidates, so they grow as later probe waves adjudicate them. An optional `q` filter on this projection uses the same buyer-meaningful matching as /api/sale-watch/candidates (domain, label words, observed site text, theme families; never evidence prose, nameservers or registrars), and matching entries carry `matchedOn` and `matchedTerm`. Paging: follow `pagination.nextCursor` (pass it as `cursor`) until it is null. A page read stops at its deadline and answers the rows it has; such a page carries `pagination.partial: true`, may hold fewer rows than `pageSize`, and its cursor continues at the next row, so a search always answers and the cursor walk returns every row once.',
  },
  {
    path: '/api/sale-watch/candidates',
    summary: 'The full weekly sale-candidate tape: every departure in the window that survived the same platform/parking-batch and expiry exclusions the Sale Watch ledger applies, pageable, before any evidence-tier scoring narrows it.',
    params: [
      { name: 'days', type: 'integer', required: false, description: 'Window length in days, 1-14. Default 7. Ignored when from/to are supplied.' },
      { name: 'from', type: 'string', required: false, description: 'Window start day, YYYY-MM-DD. Must be supplied together with to.' },
      { name: 'to', type: 'string', required: false, description: 'Window end day, YYYY-MM-DD. Must be supplied together with from.' },
      { name: 'q', type: 'string', required: false, description: 'Case-insensitive buyer-meaningful search, max 100 chars. Matches ONLY the domain (substring), its label split into words, what a probe observed on the site (homepage title, description/headline text, buyer title), and theme families from server/movement-report-semantics.js: when q names a family member (e.g. `inference`) every row tagged with that family matches too (llm, gpu, tensor, embeddings, model-serving, tokens...). Never matches JSON keys, classifier reasons, counterEvidence, nameserver hostnames or registrar names. Served from a persisted search column and FTS5 index written by the ingest/probe/boot writer; it never scans evidence JSON.' },
      { name: 'tld', type: 'string', required: false, description: 'Restrict rows to one bare suffix, e.g. `com`.' },
      { name: 'built', type: 'boolean', required: false, description: 'true/false restricts to rows a probe has already adjudicated as buyer-built or not. Unprobed rows are unknown and are excluded by either value.' },
      { name: 'limit', type: 'integer', required: false, description: 'Rows per page, 1-1000. Default 500.' },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque pagination.nextCursor from the previous page. It encodes the last (departureDay, cohortSize, domain), plus the match rank when q is present, and a digest of the query; a cursor minted for a different query is rejected with 400 instead of silently paging a different result set. There is no offset ceiling, so a caller can page the whole window.' },
    ],
    response: 'JSON { schema: "domainscout.sale-watch-candidates/v1", generatedAt, query, coverage, batches, matched, rows, pagination }. `rows` are ordered newest departureDay first, then domain as the stable tie-break; each row carries domain, tld, departureDay + departureDaySource, sellerNameservers + marketplace, destinationNameservers, cohortSize (how many names in the window share that destination nameserver set), probeState (unprobed/probed/probe-failed), built + siteClass + buyerTitle once probed, registrar + transferAt when RDAP has them, and ledgerTier when the name also carries an adjudicated Sale Watch tier. When q is present each row additionally carries `matchedOn` ("name" | "site" | "theme": why it matched) and `matchedTerm` (the matched query or family term), rows are ranked by result tier (buyer-built sites on the query theme, then alpha-quality names, then the rest, with destination batches and portfolio kits last), within a tier name hits, then site, then theme, then the default order above; name words are label segments from the segmenter (compute never matches computer), theme matches require a non-weak name and short members as whole segments, and spam/adult/gambling rows match only by name; `query.matchMode` describes the matching applied. `coverage` is { from, to, departures, eligible, excludedByReason, days } read from the ingest receipts that recorded those exclusions; additionally, departures FROM expiry/renewal/redemption nameservers (seller nameservers classified as expiry by server/nameserver-classes.js) are a renewal, not a sale: they are dropped from the tape, counted under excludedByReason.expiry, and reported separately as coverage.expiryOriginExcluded. `batches` lists destination nameserver sets taking >=10 names in the window with their counts, so a caller can collapse a single actor moving a block. Cache-Control: no-store. A failing store read returns 503 { error, detail } and never an empty list; an invalid query or mismatched cursor returns 400.',
  },
  {
    path: '/api/site-evidence',
    summary: 'Stored built-site evidence (homepage classification: built/parked/for-sale/placeholder/dead/unknown) for a domain list, with an optional on-demand background refresh.',
    params: [
      { name: 'domains', type: 'string', required: true, description: 'Comma-separated domain list. Max 50 without probe=1, max 100 with probe=1.' },
      { name: 'probe', type: 'string', required: false, description: 'Value `1` also enqueues any requested domain that is missing or stale for a background homepage refresh; the response still returns immediately with whatever is stored right now.' },
      { name: 'maxAgeDays', type: 'integer', required: false, description: 'Only used with probe=1: skip enqueueing a domain whose stored evidence is newer than this many days. Clamped to 0-365. Default 7.' },
    ],
    response: 'Without probe: JSON { rows }. With probe=1: JSON { rows, pending, queued } where queued is how many of this request just entered the background queue and pending is the queue depth right now. Polling contract: call again (with or without probe=1) until pending is 0; rows always reflects the latest stored evidence, not the in-flight probe.',
  },
  {
    path: '/api/sales-comps',
    summary: 'Comparable-sale rows for a domain shape (TLD, word count, theme regex, recency).',
    params: [
      { name: 'theme', type: 'string', required: false, description: 'A regex string (max 64 chars) matched against comp base names.' },
      { name: 'tld', type: 'string', required: false, description: 'Restrict comps to one TLD.' },
      { name: 'wordCount', type: 'integer', required: false, description: 'Restrict comps to a specific word count.' },
      { name: 'since', type: 'string', required: false, description: 'Only include comps sold on or after this date.' },
    ],
    response: 'JSON array of comparable sale rows, or 503 { error: "comps-unavailable" } if the comps DB is disabled or unreachable.',
  },
  {
    path: '/api/trends',
    summary: 'Combined TLD and keyword trend payload, backed by observed zone diffs.',
    params: [
      { name: 'tldLimit', type: 'integer', required: false, description: 'Max TLD trend rows (1-1000). Default 500.' },
      { name: 'keywordLimit', type: 'integer', required: false, description: 'Max keyword trend rows (1-1000). Default 300.' },
    ],
    response: 'JSON trend payload; 503 { error: "trend-read-unavailable" } if the read fails.',
  },
  {
    path: '/api/keyword-trends',
    summary: 'Keyword-only trend payload, backed by observed zone diffs.',
    params: [
      { name: 'limit', type: 'integer', required: false, description: 'Max keyword trend rows (1-1000). Default 300.' },
    ],
    response: 'JSON keyword trend payload; 503 { error: "trend-read-unavailable" } if the read fails.',
  },
  {
    path: '/api/config-status',
    summary: 'Operational configuration/health census (CZDS, registrar availability, drop feed, expired-market coverage).',
    params: [
      { name: 'lightweight', type: 'boolean', required: false, description: 'Value `1` returns a cheap subset (czds/prefix-scan flags only) instead of the full census.' },
      { name: 'full', type: 'boolean', required: false, description: 'Value `1` forces the full census even for an auction-desktop referer that would otherwise get the lightweight response.' },
    ],
    response: 'JSON configuration/status census object; shape varies with lightweight.',
  },
  {
    path: '/api/agentforge/streams',
    summary: 'Per-stream inventory summary (counts, price range, date range, latest scrape) for agent clients.',
    params: [],
    response: 'JSON { source, generatedAt, streams, aliases }. Each stream entry includes a ready-to-use queryUrl into /api/agentforge/domain-candidates.',
  },
  {
    path: '/api/market-sibling-scan',
    summary: 'Reports (and, with start=1, starts) a date-window scoped or whole-stream market sibling-TLD scan: whether every candidate base name in a provider snapshot has been checked for registration across a set of target TLDs.',
    params: [
      { name: 'stream', type: 'string', required: true, description: 'Inventory stream to scan: godaddy-auction or godaddy-closeout. Any other value answers 400.' },
      { name: 'sourceTlds', type: 'string', required: false, description: 'Comma-separated source TLD(s) to restrict candidate base names to (e.g. .com). Empty means every source TLD in the stream.' },
      { name: 'targetTlds', type: 'string', required: true, description: 'Comma-separated target TLD(s) to check each candidate base name against (e.g. .io,.co).' },
      { name: 'dateWindow', type: 'string', required: false, description: 'Restricts candidates to those whose auction_end falls in this local calendar window: today, tomorrow, next24h, or an exact YYYY-MM-DD date. Empty scans the whole stream.' },
      { name: 'start', type: 'boolean', required: false, description: 'Value `1` starts the scan if one with the same stream/sourceTlds/targetTlds/dateWindow identity is not already running or already complete for the current snapshot. Without it the route only reports current status.' },
    ],
    response: 'JSON { stream, sourceTlds, targetTlds, dateWindow, snapshotSha256, started, running, disabled, complete, state }. `state` (null if the scan has never run) includes status, candidate_count, checked_count, pair_count, unknown_count, snapshot_sha256, date_window, started_at, updated_at.',
  },
  {
    path: '/api/health',
    summary: 'Lightweight liveness check plus separate auction-venue health for GoDaddy, Namecheap and Dynadot.',
    params: [],
    response: 'JSON liveness payload used for uptime/health monitoring. `auctionVenues.venues` reports each venue separately with board coverage, status, current, rows, lastSuccessAt, ageMinutes, maxAgeMinutes, reason, refreshing and lastAttempt; `auctionVenues.flaggedNameWatch` reports the paced Dynadot by-name fallback.',
  },
  {
    path: '/api/zone-tlds-batch',
    summary: 'Bulk zone-TLD lookup for up to 500 base names in one request.',
    params: [
      { name: 'baseNames', type: 'string', required: true, description: 'Comma-separated list of 1..500 base names; each is normalized the same way as /api/zone-tlds baseName.' },
      { name: 'tlds', type: 'string', required: false, description: 'Optional membership filter: comma-separated 1..12 extensions (e.g. run,ai). Rows then carry taken/free for just those zones instead of the full zone list.' },
      { name: 'only', type: 'string', required: false, description: 'With tlds: free (rows free in at least one listed zone) or taken (rows taken in at least one).' },
      { name: 'compact', type: 'string', required: false, description: '1 omits the full tlds list and returns only the count.' },
    ],
    response: 'JSON { source, asOf, rows: [{ baseName, exact, count, tlds }] } in request order. With tlds: rows are { baseName, exact, count, taken, free } plus top-level tlds and counts { baseNames, returned }; free is empty when zone truth cannot prove absence.',
  },
  {
    path: '/api/dns-taken-batch',
    summary: 'Bulk live DNS NS-record check. Legacy domains= mode checks up to 200 fully-qualified domains; grouped baseNames=+tlds= mode screens up to 1000 base names across up to 12 TLDs (max 3000 lookups) and returns one compact row per base name.',
    params: [
      { name: 'domains', type: 'string', required: false, description: 'Legacy mode: comma-separated list of 1..200 lowercase fully-qualified domains (e.g. example.io,example.co). Used whenever present.' },
      { name: 'baseNames', type: 'string', required: false, description: 'Grouped mode: comma-separated list of 1..1000 DNS labels (lowercase a-z, digits, hyphen; no leading/trailing hyphen; max 63 chars).' },
      { name: 'tlds', type: 'string', required: false, description: 'Grouped mode: comma-separated list of 1..12 DNS labels or dotted suffixes (e.g. ai,io,co.uk). Total baseNames x tlds lookups must be at most 3000.' },
      { name: 'only', type: 'string', required: false, description: 'Grouped mode row filter: undelegated (rows with at least one undelegated tld), delegated (rows with all tlds delegated), or errors (rows with any errored tld). counts always describe the whole request.' },
    ],
    response: 'Legacy: JSON { checkedAt, rows: [{ domain, taken, ns, error }] }. taken is true/false/null (null with error set when the DNS lookup itself failed rather than proving absence). Grouped: JSON { checkedAt, tlds, counts: { baseNames, lookups, delegated, undelegated, errors }, rows: [{ base, delegated?, undelegated?, errors? }] } with rows in input order and empty arrays omitted.',
  },
  {
    path: '/api/public/live-sites',
    public: true,
    summary: 'Sites that went live recently (newly launched websites), newest first: search them by any text or by name only. Example, sites with compute in the name over the last 2 days: q=compute&in=name&window=2d. PUBLIC (no authentication, CORS `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=60`, rate-limited per client with 429 + Retry-After). Stream of newly live websites: names from the daily went-live nameserver-movement tape whose site observation classified them as a built, distinct (non-kit) site with a real title. Newest day first. This is the only /api path that bypasses the token gate.',
    params: [
      { name: 'limit', type: 'integer', required: false, description: 'Items per page, 1-1000. Default 50.' },
      { name: 'cursor', type: 'string', required: false, description: 'Opaque nextCursor from a previous response with the same q/in/zone. Invalid or mismatched cursors answer 400 {error}.' },
      { name: 'q', type: 'string', required: false, description: 'Case-insensitive text matched against domain or title.' },
      { name: 'in', type: 'string', required: false, description: 'Where q is matched: all (default) matches the domain, title, description and page text; name matches the domain name only (e.g. q=inference&in=name returns only sites with inference in the domain). Any other value answers 400 {error}. A cursor belongs to the mode that issued it.' },
      { name: 'zone', type: 'string', required: false, description: 'Extension without the dot (e.g. com, io, co.uk).' },
      { name: 'window', type: 'string', required: false, description: 'How far back: 1d, 2d or 7d.' },
    ],
    response: 'JSON { items: [{ domain, zone, day: "YYYY-MM-DD", title, description: string|null, url, observedAt }], nextCursor: string|null, days: ["YYYY-MM-DD", ...], progress: [{ day, status: "queued"|"running"|"complete"|"failed", checked, total, kept, updatedAt: string|null }] }. progress (newest day first) lets consumers tell "still checking" from "broken" while items is empty; checked/total/kept are plain counts. Errors are non-200 JSON { error }.',
    responseSchema: {
      type: 'object',
      required: ['items', 'nextCursor', 'days', 'progress'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['domain', 'zone', 'day', 'title', 'description', 'url', 'observedAt'],
            additionalProperties: false,
            properties: {
              domain: { type: 'string' },
              zone: { type: 'string' },
              day: { type: 'string', format: 'date' },
              title: { type: 'string' },
              description: { type: 'string', nullable: true },
              url: { type: 'string' },
              observedAt: { type: 'string', format: 'date-time' },
            },
          },
        },
        nextCursor: { type: 'string', nullable: true },
        days: { type: 'array', items: { type: 'string', format: 'date' } },
        progress: {
          type: 'array',
          items: {
            type: 'object',
            required: ['day', 'status', 'checked', 'total', 'kept', 'updatedAt'],
            additionalProperties: false,
            properties: {
              day: { type: 'string', format: 'date' },
              status: { type: 'string', enum: ['queued', 'running', 'complete', 'failed'] },
              checked: { type: 'integer', minimum: 0 },
              total: { type: 'integer', minimum: 0 },
              kept: { type: 'integer', minimum: 0 },
              updatedAt: { type: 'string', format: 'date-time', nullable: true },
            },
          },
        },
      },
    },
  },
];

function paramsForOpenApi(endpoint) {
  return (endpoint.params || []).map(p => ({
    name: p.name,
    in: endpoint.path.indexOf(':' + p.name) !== -1 ? 'path' : 'query',
    required: !!p.required,
    description: p.description,
    schema: { type: p.type === 'integer' ? 'integer' : p.type === 'boolean' ? 'boolean' : 'string' },
  }));
}

function openApiPathFor(endpoint) {
  return endpoint.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

function describeApi() {
  const paths = {};
  for (const endpoint of ENDPOINTS) {
    const ok = { description: endpoint.response || 'Successful response.' };
    if (endpoint.responseSchema) ok.content = { 'application/json': { schema: endpoint.responseSchema } };
    const get = {
      summary: endpoint.summary,
      parameters: paramsForOpenApi(endpoint),
      responses: { 200: ok },
    };
    if (endpoint.public) {
      get.security = [];
      const error = { description: 'JSON { error }', content: { 'application/json': { schema: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } } } } };
      get.responses[400] = error;
      get.responses[429] = error;
      get.responses[503] = error;
    }
    paths[openApiPathFor(endpoint)] = { get };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'DomainScout API',
      version: '1.0.0',
      description: AUTH_NOTE,
    },
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'x-domainscout-token',
        },
      },
    },
    security: [{ apiKey: [] }],
  };
}

function llmsText(baseUrl) {
  const raw = String(baseUrl || '');
  const base = raw.length && raw.charAt(raw.length - 1) === '/' ? raw.slice(0, -1) : raw;
  const lines = [];
  lines.push('# DomainScout API - agent guide');
  lines.push('');
  lines.push('## Authentication');
  lines.push('Send header `x-domainscout-token: <token>` OR append `?token=<token>` to any GET /api/* request. There is no other supported auth mechanism for read-only agent access.');
  lines.push('');
  lines.push('## Machine-readable schema');
  lines.push('Fetch ' + base + '/openapi.json for the full OpenAPI 3.0.3 document (built by describeApi()).');
  lines.push('');
  lines.push('## Errors');
  lines.push('Every request path under /api/ that does not match a known route answers a JSON 404 (never an HTML page). All documented routes below are GET-only.');
  lines.push('');
  lines.push('## Pending extension counts');
  lines.push('An extension/TLD count can be labeled pending (or carry a lower-bound/partial-coverage flag) until whole-root verification finishes for that base name. Pending means the count shown is real evidence observed so far (zone index and/or cache), but it is not yet proven to be the exact count across every accessible TLD. Once whole-root verification completes, the count is replaced by the exact, receipted value.');
  lines.push('');
  lines.push('## Endpoints');
  for (const endpoint of ENDPOINTS) {
    lines.push('### ' + endpoint.path);
    lines.push(endpoint.summary);
    const queryParams = (endpoint.params || []).filter(p => endpoint.path.indexOf(':' + p.name) === -1);
    const examplePath = endpoint.path.replace(/:([a-zA-Z0-9_]+)/g, 'example');
    if (endpoint.public) {
      lines.push('No token required.');
      lines.push('curl "' + base + examplePath + '?limit=50&zone=com&q=coffee"');
      lines.push('');
      continue;
    }
    const parts = queryParams.map(p => p.name + '=VALUE');
    parts.push('token=YOUR_TOKEN');
    const qs = '?' + parts.join('&');
    lines.push('curl -H "x-domainscout-token: YOUR_TOKEN" "' + base + examplePath + qs + '"');
    lines.push('');
  }
  lines.push('## Off-market sale detection via nameserver movement');
  lines.push('A name that leaves seller or parking nameservers and serves a built site is an unconfirmed use change, not evidence of an off-market sale. Owner development and private sales landers can produce the same footprint; consult /api/sale-watch for corroborated evidence and exclusions. Use GET /api/universe/ns-movement with selection=departures, from=seller,parking, and state=built to surface exactly those candidates for one universe day:');
  lines.push('curl -H "x-domainscout-token: YOUR_TOKEN" "' + base + '/api/universe/ns-movement?day=2026-09-04&selection=departures&from=seller,parking&state=built&limit=100&token=YOUR_TOKEN"');
  lines.push('');
  lines.push('## Public feed: newly live websites');
  lines.push('GET /api/public/live-sites is the single unauthenticated route. It returns only { items: [{ domain, zone, day, title, description, url, observedAt }], nextCursor, days, progress }: built, non-kit sites with a real title from the went-live movement tape, newest day first. progress is an array (newest day first) of { day, status: queued|running|complete|failed, checked, total, kept, updatedAt } plain counts for recent tape days, so an empty items list can be told apart from a stage that is still checking or has failed. Page by passing nextCursor back as cursor (keep q, in and zone unchanged); nextCursor null means the end. Responses are CORS-open, cacheable for 60s and rate-limited per client (429 with Retry-After).');
  lines.push('curl "' + base + '/api/public/live-sites?limit=50"');
  lines.push('');
  return lines.join('\n');
}

// What each route answers, in the words someone would ask it in. The route
// list an agent reads first is built from these: a line of internal terms
// ("universe-lane day snapshot") told an agent nothing, and it concluded the
// data did not exist.
const ASKS = {
  "/api/auction-top": "Top names at auction by extensions taken. Example: venue=namecheap&tld=ai&when=tomorrow",
  "/api/domains": "Paged auction, closeout or expiry search. For current auction-board coverage, set stream and query each venue separately; omitted stream/all is not a complete union. New registrations use /api/universe/search.",
  "/api/portfolio-radar": "Best current acquisition candidates across auctions, closeouts, pending-delete and dropped lanes, with concrete extension, live-site and keyword evidence.",
  "/api/live-keywords": "Keyword breakdown of the sites that went live on one day in one extension: the words in their names and on their pages, already counted. One call is the whole answer. Example: zone=ai",
  "/api/stats": "How many names each inventory stream holds right now.",
  "/api/namecheap-inventory": "Whether the complete Namecheap auction board is current, how many rows it has, its true as-of time and its last refresh error.",
  "/api/dynadot-inventory": "Whether the complete Dynadot auction board is configured and current, how many rows it has, its true as-of time and its coverage limits.",
  "/api/drop-watch/status": "Expired names being followed to their release at the registry (.co): how many are in each stage and whether the watch is current. The names are the pending-delete stream.",
  "/api/name-research": "Names containing a word, ranked by how many extensions each is registered in. Example: term=inference",
  "/api/tlds-check": "Which extensions one name is registered in. Example: baseName=openinference",
  "/api/tlds-lookup-full": "Which of every extension that exists one name is registered in (slower; may answer queued).",
  "/api/lander-check": "Whether one domain shows a for-sale page right now. Example: domain=example.com",
  "/api/universe/days": "Which days of new domain registrations are held.",
  "/api/universe/search": "New domain registrations on one day: search the names registered that day. Example: day=2026-11-29&q=inference",
  "/api/universe/sample": "A random sample of the names registered on one day.",
  "/api/universe/ns-movement": "Names whose nameservers changed on one day, a sign a name was sold or put to use.",
  "/api/universe/ns-movement/summary": "Totals of nameserver changes for one day.",
  "/api/universe/ns-movement/import": "Operator write. Not for reading.",
  "/api/universe/observed/run": "Operator trigger. Not for reading.",
  "/api/universe/observed/status": "Operator status of one observed extension.",
  "/api/universe/ct/replay": "Operator route: read a past stretch of a certificate log again. Not for reading.",
  "/api/keywords/emergent": "Keywords rising in newly registered names over the last 1, 3, 7 or 14 days.",
  "/api/keywords/names": "Every newly registered name that uses one keyword, with counts per day.",
  "/api/keywords/status": "Whether the keyword rankings are up to date.",
  "/api/universe/themes": "Themes many independent people are registering or building names around, rising against the span before.",
  "/api/domainlab/daily": "Words counted in each day's new registrations.",
  "/api/domainlab/trending": "Words trending in newly registered names right now.",
  "/api/domainlab/term/:term": "Registration history of one exact word across extensions.",
  "/api/zone-intelligence": "Names that appeared or disappeared between two days of zone files.",
  "/api/sale-watch/daily/trends": "Breakout keywords, prefix/suffix roots, themes, and recent hand-reg aftermarket sales from the fast in-memory Sale Watch snapshot. Example: window=30&tape=aftermarket&soldOnly=1&tld=com",
  "/api/sale-watch/daily": "Fast in-memory daily feed of recent DNS-detected aftermarket sales with original registration dates, buyer site copy, and segmented words. Example: window=14&tape=aftermarket",
  "/api/sale-watch/daily/evidence": "Full stored DNS, RDAP, and buyer-site evidence for one domain in the Sale Watch feed.",
  "/api/sale-watch/trends": "Fast in-memory keywords, venues and breakout lift in aftermarket sales over 7, 14 or 30 days, compared with the prior equal window.",
  "/api/sale-watch/trend/rising": "Keywords rising fastest in sold domains over the last 7 days versus the prior 21 days.",
  "/api/sale-watch/trend": "90-day daily sold and lead count history for one exact keyword in Sale Watch. Example: q=compute",
  "/api/sale-watch/freshness": "Whether the sold-names data is current.",
  "/api/sale-watch": "Names that look sold to an end user recently.",
  "/api/sale-watch/candidates": "This week's candidates for names that were sold, with the evidence for each.",
  "/api/site-evidence": "What is on the websites of given domains: a built site, a parked page, a for-sale page.",
  "/api/sales-comps": "Past end-user sales comparable to a kind of name.",
  "/api/trends": "Extension and keyword trends in registrations.",
  "/api/keyword-trends": "Keyword trends in registrations.",
  "/api/config-status": "Health of DomainScout's data sources.",
  "/api/agentforge/streams": "Each inventory stream with its counts, price range and dates.",
  "/api/market-sibling-scan": "Progress of the check for which auction names are also registered in another extension.",
  "/api/health": "Whether DomainScout is up, with separate freshness and errors for each auction venue.",
  "/api/zone-tlds-batch": "Which extensions up to 500 names are registered in, in one request.",
  "/api/dns-taken-batch": "Live check of whether given domains are registered.",
  "/api/public/live-sites": "Which sites went live recently (newly launched websites), newest first; search by any text or by name only. Example: q=compute&in=name&window=2d. For a keyword breakdown or what they are about, use /api/live-keywords instead."
};
for (const endpoint of ENDPOINTS) if (ASKS[endpoint.path]) endpoint.ask = ASKS[endpoint.path];

// A list route whose rows people usually want counted, and the route that
// already holds the count. An agent given part of a long list is pointed
// there in the answer itself, at the moment it would otherwise start reading
// hundreds of rows to tally them by hand. `carry` names the parameters the
// two routes share.
const COUNTED_BY = {
  "/api/public/live-sites": { path: "/api/live-keywords", carry: ["zone"], needs: "zone", what: "which words these sites use in their names and on their pages, counted across the whole day" },
  "/api/sale-watch/daily": { path: "/api/sale-watch/daily/trends", carry: ["window", "tape"], what: "top keywords, suffix/prefix roots, themes, and recent hand-reg aftermarket sales across the full window" },
};
for (const endpoint of ENDPOINTS) if (COUNTED_BY[endpoint.path]) endpoint.countedBy = COUNTED_BY[endpoint.path];

module.exports = { ENDPOINTS, describeApi, llmsText };
