'use strict';

const cheerio = require('cheerio');
const { isSpamText, isDefaultOrChallengeTitle, isHostDefaultTitle } = require('./website-content-quality');
const landerHosts = require('../config/sale-watch-lander-hosts.json').hosts;
const { delegationEvidence } = require('./sale-watch-dns');
const { assessNameAlpha } = require('./domain-quality');
const {
  buildClassifier, classifyNameservers, CLASS_REGISTRAR, CLASS_HOSTING, CLASS_SELLER, CLASS_PARKING,
  isExpiryDestination, buildPlatformMatcher, learnedPlatformDecision, sharedDnsClass, nsSetKey, registrableNsDomain,
  registrarRunsNameservers, accountScopedDns, hostingCompanyDns,
} = require('./nameserver-classes');
const DAY = 86400000;
// v19: registration-anniversary expiries are classified as expirations (never
// likely sales), and every seller-origin row gets a ledger verdict.
// v20: shared DNS is not a platform. A destination on a registrar's default
// nameservers is never 'moved' because of the registrar's own parked page (a
// site that is not live is no evidence that the name did not sell), a
// volume-learned platform never includes registrar-default or ordinary shared
// hosting DNS, and a re-admitted departure is not called a likely sale before
// it has been checked once.
const VERSION = 'sale-evidence-v22';
// The sale rule's own revision. VERSION is deliberately NOT bumped for it: a
// VERSION change re-judges every stored row (4 million, at 8-20 rows a second),
// and only seller departures can change under this rule. The stored-assessment
// lane re-judges those alone, newest departure first, and records this number
// when it is done (server/sale-watch-assessments.js, sold-rule pass).
// 2 (2026-12-02): a name that was listed at a marketplace and left for
// nameservers its seller does not run is a sale, site or no site.
// 3 (2026-12-02): Spaceship's for-sale nameservers are a listing when the
// registry record sits at another registrar; a
// web host's or registrar's own page is neither a site nor a kit; TransIP's
// nameservers are a web host's.
// 4 (2026-12-02): a busy day on a shared registrar pair no longer holds an
// inventory seller's sale back (rows judged under 3 are judged again).
// 5 (2026-12-02): nor does a busy day on a web host's shared pair.
const SOLD_RULE = 5;
// Several marketplace departures on one exact nameserver set are one owner
// moving names, not buyers. Applied where one set means one owner: a private
// nameserver pair (three in a day or in the week around the departure), and a
// Cloudflare account pair or Route 53 zone set (three in a day, six in the
// week: unrelated accounts do share a pair by chance, about 0.17 arrivals a
// day per pair in use, so three in a week happens to one single buyer in six).
const ONE_OWNER_DAILY = 3;
const ONE_OWNER_WEEKLY = 3;
const ONE_OWNER_WEEKLY_SHARED_PAIR = 6;
const BUILT_BATCH_DAILY = 10;
// A private nameserver whose own name says what it serves: an expiry or
// redemption holding page, a parking page or a for-sale lander.
// 2026-12-02 audit: exp1.judns.com, ns1.exp.4cun.com, please-renew-your-domain-in-www.22.cn,
// ns1.domainreactivate.net, ns1.renewyourexpireddomain.com, parkpage.foundationapi.com.
const SALE_OR_EXPIRY_HOST = /expir|redemption|pendingdelete|for-?sale|parking|suspend|unused|verif(?:y|ication)|reactivat|(?:^|[.-])renew(?:al|als)?\d*(?=[.-]|$)|(?:^|[.-])(?:parked|park|parkpage|exp)\d*(?=[.-]|$)/i;
// On DNS every customer of a provider shares (a registrar's default set, Wix,
// Vercel), one day's marketplace arrivals say nothing unless they jump: at
// least this many, and more than this multiple of the week's daily average.
// (2026-11-20/21: one Atom seller moved about 300 names from eNom to GoDaddy,
// each with a registrar transfer; eNom's default set normally takes a handful.)
const SHARED_SET_SPIKE_MIN = 10;
const SHARED_SET_SPIKE_RATIO = 3;
// A name registered this recently is still its registrant's new registration
// (a drop catch being delivered, a hand registration being set up), not a
// listing that sold: 2026-11-18..12-01, 218 of 575 HugeDomains / NameBright
// internal departures and 84 of 91 Juming ones were under 30 days old, against
// 21 of 1,297 from Afternic.
const NEW_REGISTRATION_DAYS = 30;
// A name that leaves seller DNS within this many days after its registration
// anniversary, with no registrar transfer and no built site, lapsed: the
// registrar pulled the marketplace nameservers when the term ended.
// 21, not longer: observed lapses left 1 to 11 days after the anniversary
// (GoDaddy 6, Namecheap and DreamHost 1), and every extra day files about
// 0.3% of real no-transfer sales as expiries by coincidence.
const ANNIVERSARY_EXPIRY_DAYS = 21;
// Registry statuses that by themselves say the term ended. 'client renew
// prohibited' is deliberately NOT one: GoDaddy sets it on every name as a
// standing lock (godaddy.com itself carries it with an expiry in 2032), so on
// its own it would turn every GoDaddy off-market sale into an expiry. It is
// quoted as supporting evidence when the anniversary already matches.
const EXPIRY_STATUSES = Object.freeze(['autorenewperiod', 'redemptionperiod', 'pendingdelete']);
const EXPIRY_SUPPORT_STATUSES = Object.freeze(['clientrenewprohibited']);
const classifyDelegationHost = buildClassifier();
const REGISTRAR_DEFAULT_PARKING = /(?:^|\.)(?:launch\d*\.spaceship\.(?:net|com)|dyna-ns\.net|park\d*\.dynadot\.com)$/;
// launch1/launch2.spaceship.net carry two things at once: every name
// registered at Spaceship until its owner points it somewhere (2026-12-01:
// 34,846 names moved off the pair, 8,700 of them straight to Cloudflare), and
// every name listed on Spaceship's marketplace (SellerHub), including names
// held at other registrars and pointed there to be sold. The nameservers
// cannot tell the two apart; the registry record can. A name that left the
// pair and is held by another registrar was either pointed there to be listed
// or left Spaceship when it moved: that is a listing that ended, and the sale
// rule judges it like any other marketplace departure. A name still at
// Spaceship with no registrar change is its registrant setting it up (owner,
// 2026-11-12: registration age alone is not evidence of a purchase).
const SPACESHIP_LISTING_HOST = /^launch\d*\.spaceship\.(?:net|com)$/;
const SPACESHIP_REGISTRAR = /spaceship/i;
// ── Sellers that own their stock ──────────────────────────────────────────
// HugeDomains sells names it owns and keeps every one of them at its house
// registrars (NameBright, i.e. TurnCommerce, and the DropCatch.com NNN LLC
// family) on nsg1/nsg2.namebrightdns.com. Such a name never "delists to its
// registrar's default nameservers" the way a third party's Afternic listing
// does, and a lapsing one does not move to GoDaddy: once the registry record
// names a registrar outside the house family, the name was transferred out of
// the seller's account, which is the sale, site or no site and whatever the
// destination nameservers (2026-11-29..12-01: 31 of the 64 names maya.one
// listed and Sale Watch did not were this shape, e.g. methodmad.com to
// GoDaddy, arrhomes.com to Porkbun, ctkcc.com read as an expiry). Only
// sellers whose house registrar is known are listed; ns1/ns2.namebrightdns.com
// is NOT one (customers' own names and DropCatch wins sit there).
const INVENTORY_SELLERS = Object.freeze([
  { provider: 'HugeDomains', origin: /^(?:nsg\d*\.namebrightdns\.com|(?:[a-z0-9-]+\.)*hugedomainsdns\.com)$/, house: /namebright|turn ?commerce|drop ?catch|huge ?domains/i },
  // BuyDomains is Newfold inventory. Production records use the operating
  // brands below rather than one stable registrar label, so all Newfold house
  // labels are retained as the seller account and an outside registrar is the
  // transfer-out signal.
  { provider: 'BuyDomains', origin: /^(?:[a-z0-9-]+\.)*(?:buydomains\.com|this-domain-for-sale\.com)$/, house: /buy ?domains|newfold|network solutions|register\.com|web\.com|domain\.com|\bname\.com\b/i },
  // DomainMarket stock has historically sat in its GoDaddy/Wild West and
  // Network Solutions house accounts. These broad registrar labels are used
  // only negatively (they suppress an account-exit inference); a transfer to a
  // registrar outside the family is the positive signal.
  { provider: 'DomainMarket', origin: /^(?:[a-z0-9-]+\.)*domain-is-4-sale-at-domainmarket\.com$/, house: /domain ?market|godaddy|wild west domains|network solutions/i },
  { provider: 'GoDaddy NameFind', origin: /^(?:[a-z0-9-]+\.)*namefind\.com$/, house: /namefind|godaddy|wild west domains/i },
]);
// Single source of truth for "is this destination a static marketplace,
// parking or investor platform" -- the exact same table (and matcher shape)
// ingestMovementCandidates and rescoreExcludedCandidates use in
// server/sale-watch-reconstruction.js. Built once (pure, no I/O).
const platformDestinationMatcher = buildPlatformMatcher();
const MANDATORY_NAMESERVER_REGISTRARS = Object.freeze([
  { registrar: /cloudflare/i, nameserverSuffix: /(?:^|\.)ns\.cloudflare\.com$/i },
]);
const host = value => { try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const normalizedStatus = value => String(value).toLowerCase().replace(/[^a-z]/g, '');
const sameDayWindow = (a, b, days = 7) => Number.isFinite(Date.parse(a)) && Number.isFinite(Date.parse(b)) && Math.abs(Date.parse(a) - Date.parse(b)) <= days * DAY;

function websitePurpose({ html = '', title = '', finalUrl = '', status = 200, hosts = landerHosts } = {}) {
  const finalHost = host(finalUrl);
  const knownLander = hosts.some(value => finalHost === value || finalHost.endsWith(`.${value}`));
  const $ = html ? cheerio.load(String(html).slice(0, 250000)) : null;
  if ($) $('script, style, noscript, template, svg').remove();
  const text = `${title} ${$ ? $('*').contents().filter((_, node) => node.type === 'text').map((_, node) => $(node).text()).get().join(' ') : ''}`.replace(/\s+/g, ' ').trim();
  const domainSaleLatin = /\b(?:this domain (?:name )?(?:is |may be )?(?:for sale|available|can be yours)|buy (?:this|the) domain|purchase (?:this|the) domain|domain (?:name )?for sale|acquire (?:this|the) domain|inquire about this domain|make an offer (?:on|for) (?:this|the) domain|steht zum verkauf|domain kaufen|domain zu verkaufen|domaine (?:est )?[àa] vendre|acheter ce domaine|dominio (?:est[áa] )?en venta|comprar este dominio|dominio in vendita|domein te koop|dom[ííi]nio [àa] venda|sat[ıi]l[ıi]k (?:alan ad[ıi]|domain))\b/i.test(text);
  const domainSaleNonLatin = /(?<![a-z0-9])(?:домен продается|купить домен|域名出售|域名转让|出售此域名|转让出售|域名交易|域名售卖|売り出し中のドメイン|ドメイン(?:名)?(?:を)?(?:販売|売却|売り出し))(?![a-z0-9])/i.test(text);
  // "1fnd.com for sale | Spaceship.com": the name itself offered in the title, or
  // a for-sale title signed by a marketplace.
  const ownNameSale = !!finalHost && new RegExp(`(?:^|\\s)(?:www\\.)?${finalHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(?:is\\s+)?for sale\\b`, 'i').test(title);
  const marketplaceSale = /\bfor sale\s*[|\-–—:]\s*(?:spaceship|sedo|afternic|godaddy|dan\.com|atom|hugedomains|namecheap|dynadot|squadhelp|brandbucket|efty|saw)\b/i.test(title);
  const domainSale = domainSaleLatin || domainSaleNonLatin || ownNameSale || marketplaceSale;
  const storefront = /\b(?:premium domain (?:name |names )?(?:available|for (?:sale|your brand))|premium domains?\b.{0,40}\b(?:available|for sale|turnkey)|turnkey businesses\b.{0,30}\bpremium domains?|(?:business|company|brand) name generator|business name - company name|parking landing|domain parked|parked (?:domain|page)|domain is parked|this domain is (?:parked|reserved)|domain name for your brand)\b/i.test(text);
  const offer = /\b(?:make an offer|buy now|lease.to.own|inquire now|request (?:a )?price|purchase domain|acquire domain)\b/i.test(text);
  const domainContext = /\b(?:premium domain|domain name|domain acquisition|domain portfolio|domain marketplace|domain broker|brandable domain)\b/i.test(text);
  const campaign = /(?:portfolio_landers|domain_redirect)/i.test(finalUrl);
  const accessWall = /\b(?:cloudflare access|authentication required|login required|please (?:log|sign) in to continue|sign in to continue|401 unauthorized|access restricted|this site is password protected)\b/i.test(text.slice(0, 3000));
  const challenge = accessWall || /\b(?:access denied|checking your browser|just a moment|verify you are human|403 forbidden|404 not found|website not found|enable javascript and cookies|security verification)\b/i.test(text.slice(0, 3000));
  // A copy made with a site mirroring tool (HTTrack leaves its own title): an old site put back on a dropped name, not a business using it.
  const mirrored = /\bhttrack\b|website (?:copier|mirror utility)|^mirror(?:ed)? (?:of|from) /i.test(title);
  const placeholder = mirrored || /^(?:home|my wordpress(?: blog| site)?|hello world!?|welcome|index of\b.*|account suspended.*|suspended|untitled(?: page| document)?|new site|blog|test|vercel|netlify|github pages|maintenance.*|site (?:is )?(?:under|down for) maintenance.*|not found|error\b.*|default web site page|loading[.!… ]*|redirecting[.!… ]*|placeholder(?: .*|$)|welcome to [a-z0-9.-]+!?|apache2? .*default page.*|cyberpanel installed|default web page|it works!?|apache2? (?:ubuntu|debian )?default page|test page for the (?:apache|nginx).*|welcome to (?:nginx|caddy|litespeed|openresty|apache)!?|plesk (?:default|obsidian).*|cpanel|website is under construction|default backend|hostinger website builder|site not found|this site can.?t be reached|domain default page|your website is ready|useable site|home \| [a-z0-9]+|[a-z0-9]+ site)$/i.test(title.trim()) || isDefaultOrChallengeTitle(title) || /(?:域名已过期|域名已過期|域名停放|域名到期|domain (?:has |is )?expired|this domain has expired)/i.test(text.slice(0, 600)) || /\b(?:coming soon|under construction|site is being built|nothing here yet|future home of|website is coming|site en construction|en construcci[oó]n|em constru[cç][aã]o|website in aanbouw|seite im aufbau)\b/i.test(text.slice(0, 3000));
  const description = $ ? $('meta[name="description"],meta[property="og:description"]').map((_, node) => $(node).attr('content') || '').get().join(' ') : '';
  const spam = isSpamText(text.slice(0, 4000) + ' ' + title + ' ' + description);
  const forSale = knownLander || campaign || domainSale || storefront || (offer && domainContext);
  // offered: the page (or its host) puts THIS domain up for sale. A generic
  // parking / storefront phrase alone (a registrar's parked page) is not an offer.
  const offered = !!(knownLander || campaign || domainSale || (offer && domainContext));
  const baseKind = forSale ? 'sales-lander' : status < 200 || status >= 300 || challenge ? 'unavailable' : placeholder ? 'placeholder' : title.trim() ? 'operating' : 'unknown';
  const kind = spam && baseKind === 'operating' ? 'spam' : baseKind;
  return { kind, spam, forSale, offered, knownLander, finalHost, reason: knownLander ? `Destination is a cataloged domain storefront (${finalHost}).` : campaign ? 'Destination identifies a portfolio-lander redirect.' : forSale ? 'Visible page offers a domain for purchase or lease.' : kind === 'spam' ? 'Destination content is gambling, adult, pharma or SEO spam; not an end-user brand.' : kind === 'unavailable' ? (accessWall ? 'Destination is behind an access wall; buyer use cannot be observed.' : 'HTTP error or browser challenge; use could not be verified.') : kind === 'placeholder' ? 'Default or pre-launch page does not establish buyer use.' : null };
}

function destinationIdentity({ domain = '', title = '', finalUrl = '', brandText = '' } = {}) {
  const compact = value => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
  const label = compact(String(domain).split('.')[0]);
  const withoutDomain = value => String(value || '').replace(new RegExp(String(domain).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '');
  const matches = value => label.length >= 4 ? compact(value).includes(label)
    : label.length >= 2 && String(value).toLowerCase().split(/[^a-z0-9]+/).includes(label);
  const finalHost = host(finalUrl);
  const rawTitle = String(title || '').toLowerCase().trim();
  const escapedDomain = String(domain).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A title that opens with the domain itself and goes on to something that is
  // not the name is a host's or registrar's template ("name.top-…(www.west.cn)…",
  // "name.com - Coming soon"): any separator, spaced or not.
  const templateMatch = rawTitle.match(new RegExp(`^(?:www\\.)?${escapedDomain}(?:\\s*[-|—–:·•(（\\[【]\\s*|\\s+)(.*)$`));
  // ... but only when what follows reads as a host's wording, is undecodable, or is
  // up to three words. "lightcodex.com · Source code for humanity." is a real site's title.
  const templateRest = templateMatch ? templateMatch[1].trim() : '';
  const hostWording = /(?:\bdomain\b|\bwelcome\b|\bpark(?:ed|ing)\b|\bhost(?:ed|ing)\b|coming soon|under construction|\bdefault\b|\bregistrar\b|for sale|www\.|\.cn\b|index of|website builder|\uFFFD)/i.test(templateRest);
  const templateTitle = !!(templateMatch && (hostWording || (!matches(templateRest) && templateRest.split(/\s+/).filter(Boolean).length < 4)));
  // A title that is only the name ("Credtap", "4kate") is what a site builder or
  // a parked page shows before anything is built: it says nothing is there yet.
  const labelOnlyTitle = !!label && compact(withoutDomain(title)) === label;
  const titleAligned = templateTitle || labelOnlyTitle ? false : matches(withoutDomain(title));
  const headingAligned = templateTitle ? false : matches(withoutDomain(brandText));
  const redirectAligned = !!(finalHost && finalHost !== String(domain).toLowerCase().replace(/^www\./,'') && compact(finalHost.split('.')[0]) === label && label.length >= 2);
  // An unrelated destination can put the incoming label into a location/page
  // title ("Label by Other Brand") without operating under that label. That
  // attribution is not matching-brand adoption; the destination's own brand
  // and host are the identity evidence. Same-host pages remain unaffected.
  const displayLabel = String(domain).split('.')[0].replace(/[-_]+/g, ' ').trim();
  const escapedLabel = displayLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const attributed = escapedLabel && new RegExp(`^${escapedLabel}\\s+(?:by|at|from|inside)\\s+`, 'i');
  const attributedBrand = !!(!redirectAligned && finalHost && finalHost !== String(domain).toLowerCase().replace(/^www\./, '')
    && (attributed.test(String(title || '').trim()) || attributed.test(String(brandText || '').trim())));
  // A site served on the name itself is that name in use, whatever the business
  // calls itself: "Trace: Own your compute." on tracecompute.com, "… | COMPUTER
  // QUEST" on computequest.com, "… | DemoCompute.com" on democompute.com all
  // failed the spelled-out-label test above. The title must say something
  // beyond the domain (a bare domain or a "<domain> - …" host template is a
  // placeholder, judged elsewhere). A redirect to another host still needs
  // its brand to match.
  const ownHost = String(domain).toLowerCase().replace(/^www\./, '');
  const beyondDomain = withoutDomain(title).replace(/[\s|\-–—:·•,.!]+/g, ' ').trim();
  const genericTemplate = /^(?:latest (?:articles|posts|news)(?: from)?|recent (?:articles|posts)(?: from)?|welcome(?: to)?|home(?: ?page)?(?: of)?|official (?:site|website)(?: of)?|blog|news|index|website|site|just another wordpress site)$/i.test(beyondDomain);
  const sameHostSite = !!(finalHost && finalHost.replace(/^www\./, '') === ownHost && !templateTitle && !labelOnlyTitle && !genericTemplate && compact(beyondDomain).length >= 6);
  const safeTitleAligned = attributedBrand ? false : titleAligned;
  const safeHeadingAligned = attributedBrand ? false : headingAligned;
  return { aligned: safeTitleAligned || safeHeadingAligned || redirectAligned || sameHostSite, sameHostSite, labelOnlyTitle, titleAligned: safeTitleAligned, headingAligned: safeHeadingAligned, redirectAligned, finalHost, templateTitle, attributedBrand };
}

/** YYYY-MM-DD of the earliest stored RDAP event with this action, or null. */
function rdapEventDay(rdap, action) {
  const days = [];
  for (const e of Array.isArray(rdap?.events) ? rdap.events : []) {
    if (normalizedStatus(e?.action || e?.eventAction || '') !== action) continue;
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(e.date || e.eventDate || ''));
    if (m && Number.isFinite(Date.parse(`${m[1]}T00:00:00Z`))) days.push(m[1]);
  }
  return days.length ? days.sort()[0] : null;
}

/**
 * The registration anniversary a departure follows: { anniversary, daysAfter,
 * registeredDay } when `departureDay` is 0..ANNIVERSARY_EXPIRY_DAYS days after
 * the yearly end of the registration term: the month and day of the stored
 * RDAP expiration event (the term's real end, which a multi-year renewal or
 * a transfer can move off the registration date), else of the registration
 * event. A first-year name has no anniversary yet. Pure; stored evidence only.
 */
function anniversaryExpiry(rdap, departureDay) {
  const dep = Date.parse(`${String(departureDay || '').slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(dep)) return null;
  const registeredDay = rdapEventDay(rdap, 'registration');
  const expiryDay = rdapEventDay(rdap, 'expiration');
  const base = expiryDay || registeredDay;
  if (!base) return null;
  const [, month, dayOfMonth] = base.split('-').map(Number);
  const depYear = new Date(dep).getUTCFullYear();
  for (const year of [depYear, depYear - 1]) {
    const at = Date.UTC(year, month - 1, dayOfMonth);
    const daysAfter = Math.round((dep - at) / DAY);
    if (daysAfter < 0 || daysAfter > ANNIVERSARY_EXPIRY_DAYS) continue;
    // The registration day itself is not an anniversary.
    if (registeredDay && at <= Date.parse(`${registeredDay}T00:00:00Z`)) continue;
    return { anniversary: new Date(at).toISOString().slice(0, 10), daysAfter, registeredDay: registeredDay || null, basis: expiryDay ? 'expiration' : 'registration' };
  }
  return null;
}

function rdapEvidence(body, { checkedAt = new Date().toISOString(), sourceUrl = null } = {}) {
  const events = (Array.isArray(body?.events) ? body.events : []).filter(e => e.eventAction && Number.isFinite(Date.parse(e.eventDate))).map(e => ({ action: e.eventAction, date: e.eventDate }));
  const statuses = Array.isArray(body?.status) ? body.status : [];
  const registrar = body?.entities?.find(e => e.roles?.includes('registrar'));
  const registrarId = registrar?.publicIds?.find(e => /iana/i.test(e.type || ''))?.identifier || null;
  return { checkedAt, sourceUrl, events, statuses, registrarId,
    registrar: registrar?.vcardArray?.[1]?.find(e => e[0] === 'fn')?.[3] || null,
    lastChangedAt: events.filter(e => normalizedStatus(e.action) === 'lastchanged').map(e => e.date).sort().at(-1) || null,
    transferAt: events.filter(e => normalizedStatus(e.action) === 'transfer').map(e => e.date).sort().at(-1) || null,
    pendingTransfer: statuses.some(s => normalizedStatus(s) === 'pendingtransfer'),
    transferLocked: statuses.some(s => /^(?:client|server)?transferprohibited$/.test(normalizedStatus(s))),
  };
}

/**
 * Resolves the CURRENT destination nameserver set an entry's evidence
 * carries, exactly the way ingestMovementCandidates/rescoreExcludedCandidates
 * resolve it in server/sale-watch-reconstruction.js: prefer the recovered
 * movement window's currentNameservers (kept in sync on every follow-up
 * hop), falling back to the top-level buyerNameservers field. Kept as one
 * helper so ingest, rescore and assessSaleEntry can never quietly diverge
 * on which nameservers "the destination" means.
 */
function currentDestinationHosts(entry, movement) {
  const fromMovement = Array.isArray(movement?.currentNameservers) ? movement.currentNameservers : [];
  if (fromMovement.length) return fromMovement;
  return Array.isArray(entry.buyerNameservers) ? entry.buyerNameservers : [];
}

// A high cohort on an ordinary registrar/hosting nameserver set is not proof
// that one actor moved a portfolio; unrelated customers commonly share that
// infrastructure. Preserve cohortSize as evidence, but apply the portfolio
// exclusion only when the destination is not cataloged shared infrastructure.
function isCoordinatedMigration(entry, movement = entry?.discovery?.movement || {}) {
  if (Number(movement?.cohortSize || 0) < 10) return false;
  const statedClass = String(movement?.currentClass || '').toLowerCase();
  if ([CLASS_REGISTRAR, CLASS_HOSTING].includes(statedClass)) return false;
  const destinationClass = classifyNameservers(currentDestinationHosts(entry || {}, movement || {}), classifyDelegationHost).klass;
  return ![CLASS_REGISTRAR, CLASS_HOSTING].includes(destinationClass);
}

/**
 * The single "is this departure's destination a platform, not a buyer"
 * rule: static marketplace/parking/investor-platform nameservers (the same
 * STATIC_PLATFORM_HOSTS table ingestMovementCandidates/rescoreExcludedCandidates
 * match against) OR a destination nameserver SET that has been LEARNED as a
 * platform from volume alone (an uncataloged operator receiving many
 * departures in a short window -- the same daily/trailing thresholds ingest
 * and rescore apply). The learned check is a pure function of whatever
 * `learnedPlatformLookup(nsKey, day)` returns, so assessSaleEntry stays
 * dependency-free and testable: production callers (the startup reassessment
 * in server/sale-watch-reconstruction.js) inject a lookup backed by the
 * persisted sale_watch_learned_platform_days table; tests inject a plain
 * function returning fixed counts. Expiry destinations are handled
 * separately (delegationEvidence's `expiration` field, checked earlier in
 * assessSaleEntry) since they are today's owner-recovering-the-name signal,
 * not a platform-adoption signal, and must never be shadowed by this check.
 */
function classifyPlatformDestination(hosts, day, learnedPlatformLookup) {
  if (!hosts.length) return { isPlatform: false, provider: null, matchedHost: null, learned: false };
  const staticMatch = platformDestinationMatcher(hosts);
  if (staticMatch.isPlatform) return { ...staticMatch, learned: false };
  if (typeof learnedPlatformLookup !== 'function') return { isPlatform: false, provider: null, matchedHost: null, learned: false };
  const nsKey = nsSetKey(hosts);
  if (!nsKey) return { isPlatform: false, provider: null, matchedHost: null, learned: false };
  let counts;
  try { counts = learnedPlatformLookup(nsKey, day) || {}; } catch { counts = {}; }
  // Shared DNS (registrar default, hosting / CDN) is never a platform by volume alone.
  if (!learnedPlatformDecision(hosts, counts).learned) return { isPlatform: false, provider: null, matchedHost: null, learned: false };
  return { isPlatform: true, provider: registrableNsDomain(nsKey.split(',')[0]), matchedHost: nsKey.split(',')[0], learned: true };
}

function assessSaleEntry(entry, { now = new Date(), previous = null, learnedPlatformLookup = null, departureCohortLookup = null } = {}) {
  const d = entry.discovery || {};
  const hp = d.homepage || {};
  const rdap = d.rdap || {};
  const movement = d.movement || {};
  const storedDepartureDate = d.departureDate || entry.reportDate;
  const multiDayMovementWindow = !!(movement.prevDay && movement.day
    && Number.isFinite(Date.parse(movement.prevDay)) && Number.isFinite(Date.parse(movement.day))
    && Date.parse(movement.day) - Date.parse(movement.prevDay) > DAY);
  let observedDepartureDate = storedDepartureDate;
  let departureDaySource = 'tape';
  if (multiDayMovementWindow && rdap.lastChangedAt) {
    const lastChangedDay = String(rdap.lastChangedAt).slice(0, 10);
    if (Date.parse(lastChangedDay) > Date.parse(movement.prevDay) && Date.parse(lastChangedDay) <= Date.parse(movement.day)) {
      observedDepartureDate = lastChangedDay;
      departureDaySource = 'rdap-last-changed';
    }
  }
  const purpose = websitePurpose({ title: hp.title || entry.buyerTitle || '', finalUrl: hp.finalUrl || entry.buyerUrl || '', status: hp.status ?? 200 });
  const nameQuality = assessNameAlpha(entry.domain).tier;
  const delegation = delegationEvidence(entry);
  const destinationHosts = currentDestinationHosts(entry, movement);
  const platformDestination = classifyPlatformDestination(destinationHosts, observedDepartureDate, learnedPlatformLookup);
  const expiryMatch = destinationHosts.length ? isExpiryDestination(destinationHosts) : { isExpiry: false, provider: null, matchedHost: null };
  const priorNsPresent = (entry.sellerNameservers || []).length > 0;
  const priorExpiryOrigin = priorNsPresent && isExpiryDestination(entry.sellerNameservers).isExpiry;
  const priorSiteEvidenceStatus = d.priorSiteEvidence?.status || null;
  const priorForSaleEvidence = ['parked', 'for-sale'].includes(priorSiteEvidenceStatus) || !!d.priorAftermarketListing;
  const priorOriginClass = priorNsPresent ? classifyNameservers(entry.sellerNameservers, classifyDelegationHost) : null;
  const priorSellerOrParkingOrigin = !!priorOriginClass && [CLASS_SELLER, CLASS_PARKING].includes(priorOriginClass.klass);
  const hasSellerOrigin = priorSellerOrParkingOrigin || priorForSaleEvidence;
  const expiration = delegation.expiration || expiryMatch.isExpiry || priorExpiryOrigin || (rdap.statuses || []).some(s => ['redemptionperiod','pendingdelete'].includes(normalizedStatus(s)));
  // Nameserver-driven platform detection (platformDestination, computed above)
  // is its own rule, checked in the branch chain below; it is deliberately
  // NOT folded into forSale so there is exactly one rule deciding "this is a
  // platform destination" instead of two overlapping ones reaching the same
  // conclusion under different classifications.
  const anyForSale = purpose.forSale || hp.purpose?.forSale || hp.parked || d.parkingInfrastructure || d.stillSellerDelegated;
  // On a registrar's default nameservers the page is the registrar's own: its
  // parked placeholder is what a just-bought name shows until the buyer builds,
  // so it is not sale or parking evidence. Only an explicit offer of this
  // domain counts there: a cataloged sales lander, a for-sale page (title now,
  // or the stored probe's `offered`), or the name still delegated to its seller.
  // A stored probe from before `offered` existed keeps its for-sale reading.
  const registrarDefaultDestination = sharedDnsClass(destinationHosts) === CLASS_REGISTRAR;
  const forSale = registrarDefaultDestination
    ? !!(purpose.offered || hp.purpose?.knownLander || (hp.purpose?.forSale && hp.purpose.offered !== false) || d.stillSellerDelegated)
    : anyForSale;
  const registrarPlaceholder = registrarDefaultDestination && !!anyForSale && !forSale;
  const pending = rdap.pendingTransfer === true || (rdap.statuses || []).some(s => normalizedStatus(s) === 'pendingtransfer');
  const transferredAt = rdap.transferAt || (rdap.events || []).filter(e => normalizedStatus(e.action || e.eventAction) === 'transfer').map(e => e.date || e.eventDate).sort().at(-1);
  const prevRdap = previous?.discovery?.rdap;
  const previouslyPending = prevRdap?.pendingTransfer === true || (prevRdap?.statuses || []).some(s => normalizedStatus(s) === 'pendingtransfer');
  const changedIdentity = prevRdap?.registrarId && rdap.registrarId ? prevRdap.registrarId !== rdap.registrarId : previouslyPending && !pending && prevRdap?.registrar && rdap.registrar && prevRdap.registrar.toLowerCase() !== rdap.registrar.toLowerCase();
  const registrarChanged = !!(!rdap.error && changedIdentity && sameDayWindow(previous.lastObservedAt, rdap.checkedAt, 14));
  const recentTransfer = !!(transferredAt && sameDayWindow(transferredAt, observedDepartureDate));
  const previousTransfer = d.transferEvidence || previous?.discovery?.transferEvidence;
  const recordedRegistrarChange = !!(previousTransfer?.registrarChanged && sameDayWindow(previousTransfer.observedAt, observedDepartureDate, 30));
  const transfer = { pending, transferAt: transferredAt || null, recentTransfer, registrarChanged: registrarChanged || recordedRegistrarChange,
    fromRegistrar: registrarChanged ? prevRdap.registrar : previousTransfer?.fromRegistrar || null, toRegistrar: rdap.registrar || null,
    observedAt: registrarChanged ? rdap.checkedAt : previousTransfer?.observedAt || rdap.checkedAt || null, locked: rdap.transferLocked === true || (rdap.statuses || []).some(s => /^(?:client|server)?transferprohibited$/.test(normalizedStatus(s))) };
  const datedAt = entry.lastObservedAt || rdap.checkedAt;
  // stale only schedules a re-probe for a likely-sale verdict; it never downgrades one (2026-11-07).
  const stale = !Number.isFinite(Date.parse(datedAt)) || Date.parse(now) - Date.parse(datedAt) > 3 * DAY || Date.parse(datedAt) > Date.parse(now) + DAY;
  const reported = !entry.discovery && !!entry.sourceUrl && !/dns\.coffee|rdap\.org/i.test(entry.sourceUrl) && ['verified','probable'].includes(entry.tier);
  const moved = d.structurallyMoved === true;
  const bulkMigration = isCoordinatedMigration(entry, movement);
  const destinationHostsEarly = currentDestinationHosts(entry, movement);
  // A web host's or registrar's own page on a name nothing is built on yet.
  const hostDefaultPage = isHostDefaultTitle(hp.title || entry.buyerTitle || '', { domain: entry.domain, nameservers: destinationHostsEarly, registrar: rdap.registrar || '' });
  // Every customer of a host shows the host's page: such a title is not one
  // operator's brand, whatever a kit pass stored before this was known.
  const bulkAdoption = Number(d.kit?.size || 0) >= 3 && !(hostDefaultPage || isHostDefaultTitle(d.kit?.key || ''));
  const registrarOrigin = d.registrarOrigin === true;
  const identity = destinationIdentity({domain:entry.domain,title:hp.title || entry.buyerTitle,finalUrl:hp.finalUrl || entry.buyerUrl,brandText:hp.brandText || ''});
  const parkingOrigin = delegation.parkingOrigin;
  // The probe's own flags were set under the identity test of its day; a stored
  // probe that saw an operating page on the name (weakBuyerUse) is re-read here
  // under the current test, so a rule change re-judges it without a new probe.
  // A registrar's default parking (where Spaceship and Dynadot put every new
  // registration) is not a marketplace listing. Of the names that left it and
  // went on to run a site, most were under 30 days old: the registrant building
  // their own new name, not a buyer. Such an origin counts as a seller only for
  // a name at least a year old when it left, or one that changed registrar.
  const registrarParkingOrigin = (entry.sellerNameservers || []).length > 0
    && entry.sellerNameservers.every(ns => REGISTRAR_DEFAULT_PARKING.test(String(ns).toLowerCase().replace(/\.$/, '')));
  const registeredDay = rdapEventDay(rdap, 'registration');
  const ageAtDeparture = registeredDay && Number.isFinite(Date.parse(observedDepartureDate)) ? Math.floor((Date.parse(observedDepartureDate) - Date.parse(`${registeredDay}T00:00:00Z`)) / DAY) : null;
  const ownRegistration = registrarParkingOrigin && !(ageAtDeparture != null && ageAtDeparture >= 365) && !(recentTransfer || registrarChanged || recordedRegistrarChange || pending);
  const destinationShared = sharedDnsClass(destinationHosts);
  let cohort = null;
  if (typeof departureCohortLookup === 'function' && destinationHosts.length) {
    try { cohort = departureCohortLookup(nsSetKey(destinationHosts), movement.day || observedDepartureDate) || null; } catch { cohort = null; }
  }
  // dailyCount: the most seller departures this exact set took on one day (the
  // departure day or a day either side: a refined departure day can sit a day
  // off the tape's); weekCount: all of them from a week before to a day after.
  const cohortDaily = Number(cohort?.dailyCount) || 0;
  const cohortWeekly = Math.max(cohortDaily, Number(cohort?.weekCount) || 0);
  const cohortUsual = Math.max(0, cohortWeekly - cohortDaily) / 8;
  const oneOwnerSet = destinationShared === CLASS_HOSTING ? accountScopedDns(destinationHosts) : destinationShared == null;
  const sharedSetSpike = !oneOwnerSet && cohortDaily >= SHARED_SET_SPIKE_MIN && cohortDaily > SHARED_SET_SPIKE_RATIO * (cohortUsual + 1);
  // One exact set that means one owner (a private pair, a Cloudflare account pair, a Route 53 zone set) took a batch.
  const oneOwnerBatch = oneOwnerSet && (cohortDaily >= ONE_OWNER_DAILY || cohortWeekly >= (destinationShared == null ? ONE_OWNER_WEEKLY : ONE_OWNER_WEEKLY_SHARED_PAIR));
  const siteBuilt = moved && (d.buyerUse === true || (d.weakBuyerUse === true && !identity.labelOnlyTitle)) && identity.aligned && !hp.error && !hp.placeholder && !['placeholder','unavailable','unknown'].includes(hp.purpose?.kind) && purpose.kind === 'operating' && !hostDefaultPage && !forSale && !expiration && !delegation.suspended;
  // A built site on a name that only left its registrar's default parking as a new
  // registration is the registrant's own project, not a sale.
  // Nor are sites on names that landed together on one owner's nameservers:
  // one operator's batch, each with its own site (2026-11-30: hblimo.com,
  // mkslimo.com and limosofportland.com, three near-identical limo pages among
  // 50 Afternic names on one Cloudflare pair, each counted as a sale).
  // A site is stronger evidence than a bare departure, so the batch must be
  // unmistakable: BUILT_BATCH_DAILY names on the one set in a day (dry run
  // 2026-12-01: 55 of the 83 sites this would drop at three-a-day sat in four
  // Cloudflare accounts that took 18 to 34 names each; the rest were twos and
  // threes, which one real buyer does).
  const builtBatch = oneOwnerSet && cohortDaily >= BUILT_BATCH_DAILY;
  const buyerUse = siteBuilt && !ownRegistration && !builtBatch;
  const marketplaceOrigin = delegation.sellerOrigin === true;
  const recentTransfer14 = !!(transferredAt && sameDayWindow(transferredAt, observedDepartureDate, 14));
  const transferNearDeparture = recentTransfer14 || pending || registrarChanged || recordedRegistrarChange;
  const cleanDestination = !forSale && !expiration && !delegation.suspended && !platformDestination.isPlatform && !bulkMigration && !bulkAdoption;
  const sellerNsClass = classifyNameservers(entry.sellerNameservers, classifyDelegationHost);
  const registrarOrHostingOrigin = (entry.sellerNameservers || []).length > 0
    && [CLASS_REGISTRAR, CLASS_HOSTING].includes(sellerNsClass.klass)
    && !marketplaceOrigin && !parkingOrigin;
  const mandatedRegistrarRule = MANDATORY_NAMESERVER_REGISTRARS.find(rule => rule.registrar.test(transfer.toRegistrar || ''));
  const mandatedDestination = !!mandatedRegistrarRule && (entry.buyerNameservers || []).length > 0
    && entry.buyerNameservers.every(ns => mandatedRegistrarRule.nameserverSuffix.test(String(ns).toLowerCase()));
  const ownerMigration = moved && registrarOrHostingOrigin && mandatedDestination && transferNearDeparture && !priorForSaleEvidence;
  const rawDaysSinceDeparture = Math.floor((Date.parse(now) - Date.parse(observedDepartureDate)) / DAY);
  const daysSinceDeparture = Number.isFinite(rawDaysSinceDeparture) ? rawDaysSinceDeparture : 0;
  const relisted = ['seller', 'parking'].includes(d.followUpMovement?.currentClass) || d.followUpMovement?.relisted === true;
  // A departure re-admitted from an old tape has never been looked at: with no
  // registry record its registration anniversary cannot be read, so the
  // off-market rule waits for its first check instead of calling it a sale.
  const uncheckedReadmission = d.readmitted === true && !d.rdap && !d.homepage;
  const offMarketQuiet = marketplaceOrigin && moved && cleanDestination && !bulkMigration && ['registrar', 'hosting', 'other'].includes(d.movement?.currentClass) && daysSinceDeparture >= 14 && !relisted && !uncheckedReadmission;
  // Registration-anniversary expiry (2026-11-25: 22 GoDaddy names left Afternic
  // for registrar-default DNS six days after their anniversary and would have
  // been scored likely sales by the off-market rule). No transfer and no built
  // site: the term ended, nobody bought it.
  const anniversary = anniversaryExpiry(rdap, observedDepartureDate);
  const expiryStatus = (rdap.statuses || []).map(normalizedStatus).find(s => EXPIRY_STATUSES.includes(s))
    || (anniversary && (rdap.statuses || []).map(normalizedStatus).find(s => EXPIRY_SUPPORT_STATUSES.includes(s))) || null;
  // An inventory seller's name whose registry record, read on or after the day
  // it left, names a registrar outside the seller's house family.
  const inventorySeller = priorNsPresent ? INVENTORY_SELLERS.find(s => entry.sellerNameservers.every(ns => s.origin.test(String(ns).toLowerCase().replace(/\.$/, '')))) : null;
  const registryReadAfterDeparture = !!rdap.checkedAt && Number.isFinite(Date.parse(rdap.checkedAt)) && Number.isFinite(Date.parse(observedDepartureDate))
    && Date.parse(rdap.checkedAt) >= Date.parse(observedDepartureDate);
  const leftSellerAccount = !!inventorySeller && !rdap.error && !!rdap.registrar && !inventorySeller.house.test(rdap.registrar) && registryReadAfterDeparture;
  // A spike on a shared set (a registrar's default pair, a host's common pair)
  // reads as one owner's batch, except for an inventory seller's name now held
  // at an outside registrar: that is the seller's stock leaving its account,
  // name by name, to many buyers who land on the same registrar pairs. The
  // spike is the seller's busy day (2026-12-01, the day after Cyber Monday:
  // 161 departures on ns51/ns52.domaincontrol.com held a dozen HugeDomains
  // sales back as leads, mrdarcy.com and methodmad.com among them).
  // The same holds for the seller's stock pointed at a web host's shared pair
  // while the record stays at the seller's registrar: the buyer kept the name
  // where it was sold and set up hosting (breakcart.com, pay018.com on
  // dns1/dns2.namecheaphosting.com, 42 that day).
  const oneOwnerCohort = oneOwnerBatch || (sharedSetSpike && !leftSellerAccount && !(inventorySeller && (destinationShared === CLASS_HOSTING || hostingCompanyDns(destinationHosts))));
  const hardExpiryStatus = (rdap.statuses || []).map(normalizedStatus).some(s => EXPIRY_STATUSES.includes(s));
  const lapsed = !!(anniversary || expiryStatus) && !transferNearDeparture && !recentTransfer && !buyerUse && !(leftSellerAccount && !hardExpiryStatus);
  // ── Left the marketplace it was listed on (owner, 2026-12-02) ────────────
  // A name listed for sale at a marketplace (its nameservers were the
  // marketplace's) that now sits on nameservers the seller does not run was
  // sold or changed hands: a DNS / hosting provider, a private nameserver, or
  // another registrar's. No site is needed. What a seller does to their own
  // name leaves other footprints, and each stays excluded: the same
  // registrar's default nameservers with no registrar change (a delisted
  // listing), another marketplace or parking set, an expiry, a for-sale page
  // still up, and several names landing on one owner's nameservers at once.
  // Both first checks must be in: the registry record (anniversary, transfer,
  // registrar) and the site (a for-sale lander can sit on any nameserver).
  const lowerHost = ns => String(ns).toLowerCase().replace(/\.$/, '');
  const sedoListed = priorNsPresent && entry.sellerNameservers.every(ns => /(?:^|\.)(?:sedoparking\.com|sedopark\.net)$/.test(lowerHost(ns)));
  // ns1/ns2.namebrightdns.com is where a NameBright account's names sit: a
  // HugeDomains purchase after delivery, and every DropCatch win. A name under
  // a year old there is its registrant's own catch moving to its DNS, not a
  // listing that sold (2026-11-30: 8 of 25 such departures, all 58-81 days old).
  const accountDnsOrigin = priorNsPresent && entry.sellerNameservers.every(ns => /^ns[1-4]\.namebrightdns\.com$/.test(lowerHost(ns)));
  const spaceshipOrigin = priorNsPresent && entry.sellerNameservers.every(ns => SPACESHIP_LISTING_HOST.test(lowerHost(ns)));
  const heldElsewhere = !!rdap.registrar && !rdap.error && !SPACESHIP_REGISTRAR.test(rdap.registrar);
  // A transfer still pending is not enough: the record must already sit at the
  // other registrar, so that registrar's own nameservers can be told from a
  // buyer's (positiveconflict.net: Spaceship to Hostinger with Hostinger's DNS).
  const spaceshipListed = spaceshipOrigin && heldElsewhere;
  const listedOrigin = (marketplaceOrigin || sedoListed || spaceshipListed) && !(accountDnsOrigin && !(ageAtDeparture != null && ageAtDeparture >= 365));
  const saleNamedDestination = destinationShared == null && destinationHosts.some(ns => SALE_OR_EXPIRY_HOST.test(lowerHost(ns)));
  const registrarRuns = registrarRunsNameservers(destinationHosts, rdap.registrar);
  const registryChecked = !!d.rdap && !rdap.error && ((rdap.events || []).length > 0 || !!rdap.registrar);
  const siteChecked = !!d.homepage;
  // Nameservers under the name itself (ns1.<name>): each name has its own set,
  // so a batch cannot be seen as one. 2026-11-18..12-01: 319 of 668 private
  // destinations, in same-day runs of one registrar and one registration age.
  const ownLabelNameservers = destinationShared == null && destinationHosts.length > 0
    && destinationHosts.every(ns => lowerHost(ns).endsWith(`.${String(entry.domain).toLowerCase()}`));
  // The registrar's own DNS is where a delisted name lands, and where an owner
  // moving registrars lands too: neither is a sale without a site (the
  // built-site rule judges that). So a registrar's default set never counts
  // here, registrar change or not. 2026-11-18..12-01, a one-in-five sample of
  // such departures with a registrar change on record: 98 of 104 were two
  // sellers' portfolios (about 300 Atom names from eNom to GoDaddy, a run of
  // .tech names into Squarespace). A web host's nameservers count when the
  // registry record is at another company: a customer pointed the name there.
  const sellerCouldRunDestination = leftSellerAccount ? false : destinationShared === CLASS_REGISTRAR
    ? !(hostingCompanyDns(destinationHosts) && registrarRuns === false)
    : registrarRuns === true;
  const newRegistration = ageAtDeparture != null && ageAtDeparture < NEW_REGISTRATION_DAYS && !transferNearDeparture;
  const leftListedCandidate = listedOrigin && moved && destinationHosts.length > 0 && cleanDestination && !ownerMigration && !lapsed && !relisted && !uncheckedReadmission && !reported;
  const leftMarketplace = leftListedCandidate && !saleNamedDestination && !ownLabelNameservers && !oneOwnerCohort && !newRegistration && registryChecked && siteChecked
    && !sellerCouldRunDestination;
  const redirectedSite = purpose.kind === 'operating' && !!identity.finalHost && identity.finalHost !== String(entry.domain).toLowerCase().replace(/^www\./, '');
  let tier = 'suspected', classification = 'unconfirmed-move', reason, basis = null;
  if (reported) { tier = entry.tier; classification = 'reported-sale'; reason = entry.rationale; }
  else if (expiration) { tier = 'excluded'; classification = 'expiration'; reason = priorExpiryOrigin && !delegation.expiration ? 'Prior delegation was an expiry, renewal-reminder or redemption provider (e.g. expiry/redemption DNS or an expiration/renewal notice host). This reads as the owner renewing or recovering the name from expiry, not a marketplace sale; retain the history and recheck.' : `Current delegation or registry status indicates expiration or deletion processing${expiryMatch.isExpiry ? ` (destination nameservers are ${expiryMatch.provider || 'an expiry/redemption host'}${expiryMatch.matchedHost ? `, ${expiryMatch.matchedHost}` : ''})` : ''}. This is not evidence of an end-user purchase; retain the history and recheck.`; }
  else if (delegation.suspended) { tier = 'excluded'; classification = 'registry-hold'; reason = 'Destination nameservers indicate contact-verification failure or suspension. Keep following the domain, but this administrative change is not an acquisition lead.'; }
  else if ((bulkMigration || bulkAdoption) && !stale) { tier = 'suspected'; classification = 'portfolio-kit'; reason = bulkAdoption
    ? `${d.kit.size} names moved to the same destination brand within 30 days; one operator adopting many names is a portfolio or storefront, not an independent end-user acquisition.`
    : `${d.movement.cohortSize} departures share the same destination nameserver set; this coordinated batch is retained for follow-up but is not independent end-user alpha.`; }
  else if (pending && !stale) { tier = 'transfer'; classification = 'transfer-in-progress'; reason = 'Registry reports pending transfer to another registrar. Sale and ownership change are unconfirmed; a lander may remain during transfer.'; }
  else if (platformDestination.isPlatform) { tier = 'excluded'; classification = 'platform-destination'; reason = `Destination nameservers are ${platformDestination.provider || 'a cataloged platform'}${platformDestination.matchedHost ? ` (${platformDestination.matchedHost})` : ''}, a${platformDestination.learned ? ' newly-learned' : ' cataloged'} marketplace, parking or investor-platform destination, not a buyer. A later move off this platform to the buyer's own nameservers is a new departure and would be assessed then.`; }
  else if (forSale) { tier = 'excluded'; classification = 'lander-migration'; reason = purpose.reason || hp.purpose?.reason || 'Current evidence still points to sale or parking infrastructure; no buyer use established.'; }
  else if (ownerMigration) { tier = 'excluded'; classification = 'owner-migration'; reason = `Left ${sellerNsClass.provider || 'registrar-default'} nameservers directly for ${transfer.toRegistrar || 'the destination registrar'}'s own mandated nameservers, with a matching registry transfer to ${transfer.toRegistrar || 'that registrar'}. That registrar requires its own nameservers to register or transfer a domain there, so an existing owner migrating there produces exactly this footprint; this is not sale evidence.`; }
  else if (lapsed) { tier = 'excluded'; classification = 'expiration'; basis = 'anniversary'; reason = `${anniversary
    ? `Left seller DNS ${anniversary.daysAfter} day${anniversary.daysAfter === 1 ? '' : 's'} after its ${anniversary.basis === 'expiration' ? 'yearly expiry date' : 'registration anniversary'} on ${anniversary.anniversary}${anniversary.registeredDay ? ` (registered ${anniversary.registeredDay})` : ''}`
    : `Registry status "${(rdap.statuses || []).find(s => normalizedStatus(s) === expiryStatus)}" marks the end of the registration term`}${anniversary && expiryStatus ? `, with registry status "${(rdap.statuses || []).find(s => normalizedStatus(s) === expiryStatus)}"` : ''}. No registrar transfer and no built site followed: the registration lapsed or auto-renewed at the registrar and the marketplace nameservers were removed. This is an expiry, not a purchase.`; }
  else if (marketplaceOrigin && moved && transferNearDeparture && cleanDestination && !relisted) { tier = 'probable'; classification = 'likely-sale'; basis = 'transfer'; reason = 'Left marketplace DNS and the registry recorded a transfer to another registrar within 14 days. Buyer use is not required: the control change is the sale footprint. Owner consolidation across registrars remains possible.'; }
  else if (leftMarketplace) { tier = 'probable'; classification = 'likely-sale'; basis = 'left-marketplace'; reason = `Listed for sale at ${spaceshipListed ? 'Spaceship' : priorOriginClass?.provider || 'a marketplace'} and left for ${destinationShared === CLASS_HOSTING ? 'a DNS or hosting provider' : destinationShared === CLASS_REGISTRAR ? (leftSellerAccount ? 'a registrar\'s nameservers' : 'the nameservers of a registrar that does not hold the name') : 'private nameservers'}${platformLabel(destinationHosts)} that the seller does not run${leftSellerAccount ? `; the registry record is now at ${rdap.registrar}, outside ${inventorySeller.provider}'s own registrars, so the name left the seller's account` : ''}. That is what a sale or a change of hands looks like the day after it happens; no site is required${buyerUse ? ', and a site already runs on it' : redirectedSite ? `, and it redirects to a live site on ${identity.finalHost}` : ''}. Not an expiry, not a delisting to the registrar's default nameservers, not a move to another marketplace and not one owner moving a batch. Payment and the new owner are not observed.`; }
  else if (moved && (entry.sellerNameservers || []).length > 0 && !registrarOrigin && buyerUse && !bulkMigration && !bulkAdoption && (recentTransfer || registrarChanged || recordedRegistrarChange) && !relisted) { tier = 'probable'; classification = 'likely-sale'; basis = 'built'; reason = 'Seller-DNS departure and operating use are corroborated by a dated registrar transfer. A same-owner transfer or owner development remains possible; payment and ownership are not confirmed.'; }
  else if (offMarketQuiet) { tier = 'probable'; classification = 'likely-sale'; basis = 'off-market'; reason = `Left marketplace DNS for registrar-default or hosting nameservers in a small cohort and stayed off-market for ${daysSinceDeparture} days with no relisting or expiry. A same-registrar account transfer (marketplace fast transfer) leaves exactly this footprint; a withdrawn listing usually reappears on another marketplace instead.`; }
  else if (registrarOrigin && moved && buyerUse && (recentTransfer || registrarChanged || recordedRegistrarChange) && !bulkMigration && !bulkAdoption) { tier = 'suspected'; classification = 'transferred-and-built'; reason = 'The name changed registrar near its move off registrar-default DNS and now serves an operating site under its own brand. No marketplace listing was observed, so this may be a private sale or an owner consolidating registrars; treat as a lead, not a confirmed sale.'; }
  else if (moved && (registrarChanged || recordedRegistrarChange || recentTransfer) && !bulkAdoption && !stale) { tier='transfer'; classification='transfer-completed'; reason=`Seller-DNS departure is followed by a registrar transfer${transfer.fromRegistrar && transfer.toRegistrar ? ` from ${transfer.fromRegistrar} to ${transfer.toRegistrar}` : ''}. An end-user acquisition is not established; continue watching the destination. Payment and ownership remain unconfirmed.`; }
  else if (buyerUse && !registrarOrigin) { classification='acquisition-candidate'; reason='Observed seller departure followed by an operating destination. This is an unreported acquisition candidate, awaiting independent control-change evidence and follow-up; owner development is still possible.'; }
  else if (moved && delegation.sellerOrigin && delegation.destinationObserved && !bulkMigration && !stale && sameDayWindow(observedDepartureDate, now, 3)) { classification = 'seller-departure'; reason = 'Left identifiable sale infrastructure for a destination outside known parking and landers. This is an early lead, not a sale: owner development or an uncataloged migration remains possible. Follow-up is required.'; }
  else { reason = stale ? 'Historical observation is older than 72 hours; current sale or transfer status needs rechecking.' : 'DNS departure, a matching title, mail setup or an RDAP last-change timestamp cannot establish a sale. Independent transfer or transaction evidence is missing.'; }
  if (classification !== 'reported-sale' && ['verified', 'probable', 'suspected'].includes(tier) && priorNsPresent && !priorExpiryOrigin && !hasSellerOrigin) {
    tier = 'excluded';
    classification = 'no-seller-origin';
    basis = null;
    const priorDescription = priorOriginClass?.provider
      ? `${priorOriginClass.provider} (${priorOriginClass.klass} nameservers)`
      : `ordinary ${priorOriginClass?.klass || 'other'} nameservers`;
    reason = `Prior delegation was ${priorDescription}, not a marketplace or parking lander, and no independent prior for-sale evidence (parked/for-sale homepage classification or aftermarket listing) is on file. This reads as the existing owner moving hosts or registrars, not a sale.`;
  }
  return { ...entry, tier, classification, rationale: reason, reportDate: observedDepartureDate,
    assessment: { version: VERSION, assessedAt: new Date(now).toISOString(), stale, reprobeDue: stale, relisted, reported, delegation, buyerUse: !!buyerUse, ...(leftMarketplace ? { leftMarketplace: true } : {}), ownRegistration, ageAtDeparture, registrationDateNeeded: !!(siteBuilt && ownRegistration && ageAtDeparture == null), identity, parkingOrigin, transfer, basis, daysSinceDeparture, departureDay: observedDepartureDate, departureDaySource, nameQuality, contentQuality: purpose.spam ? 'spam' : 'ok',
      signals: [moved && 'Seller-DNS departure observed', leftSellerAccount && `Registry record now at ${rdap.registrar}, outside the seller's own registrars`, leftMarketplace && 'Left the marketplace it was listed on for nameservers the seller does not run', leftMarketplace && redirectedSite && `Redirects to a live site on ${identity.finalHost}`, stale && classification === 'likely-sale' && 'Re-probe due: last observation is older than 72 hours (verdict held until counter-evidence)', buyerUse && 'Matching-brand operating destination observed', pending && 'Registry pending transfer', recentTransfer && 'Dated registry transfer', (registrarChanged || recordedRegistrarChange) && 'Observed registrar change', rdap.lastChangedAt && 'RDAP last changed (not sale proof)', registrarOrigin && 'Registrar-default origin (no marketplace listing observed)', transferNearDeparture && 'Registry transfer within 14 days of departure', offMarketQuiet && 'Stayed off-market after leaving marketplace DNS', registrarPlaceholder && 'Registrar default DNS with the registrar\'s parked page (not sale or parking evidence)'].filter(Boolean),
      counterEvidence: [classification === 'expiration' && basis === 'anniversary' && reason,
        leftListedCandidate && sellerCouldRunDestination && !saleNamedDestination && !oneOwnerCohort && (registrarRuns === true
          ? `Left the marketplace for ${rdap.registrar}'s own nameservers: a delisted listing leaves exactly this footprint`
          : `Left the marketplace for a registrar's default nameservers${transferNearDeparture ? ' with a registrar change: an owner moving registrars leaves this footprint as often as a buyer does' : ': a delisted listing leaves this footprint'}`),
        (leftListedCandidate || (siteBuilt && builtBatch)) && oneOwnerCohort && `${sharedSetSpike ? `${cohortDaily} marketplace departures landed on this shared nameserver set in one day, against about ${Math.round(cohortUsual)} a day around it` : cohortDaily >= ONE_OWNER_DAILY ? `${cohortDaily} marketplace departures landed on this exact nameserver set that day` : `${cohortWeekly} marketplace departures landed on this exact nameserver set within a week`}: one owner moving names, not a buyer`,
        leftListedCandidate && saleNamedDestination && 'Destination nameservers are named for an expiry, parking, verification or for-sale page',
        leftListedCandidate && ownLabelNameservers && 'Destination nameservers sit under the name itself; batches set up this way cannot be told from one buyer',
        leftListedCandidate && newRegistration && `Left the marketplace ${ageAtDeparture} days after it was registered, with no registrar change: a new registration being set up or delivered, not a listing that sold`,
        leftListedCandidate && !saleNamedDestination && !ownLabelNameservers && !oneOwnerCohort && !registryChecked && 'Registry record not read yet: an expiry cannot be ruled out',
        leftListedCandidate && !saleNamedDestination && !ownLabelNameservers && !oneOwnerCohort && !newRegistration && registryChecked && !siteChecked && 'Site not checked yet: a for-sale page cannot be ruled out', expiration && `Expiration/deletion evidence contradicts a purchase inference${expiryMatch.isExpiry && expiryMatch.provider ? ` (destination is ${expiryMatch.provider}${expiryMatch.matchedHost ? `, ${expiryMatch.matchedHost}` : ''})` : ''}`, delegation.parking && 'Destination DNS remains on known parking or sale infrastructure', platformDestination.isPlatform && `Destination nameservers remain on ${platformDestination.provider || 'a cataloged platform'}${platformDestination.matchedHost ? ` (${platformDestination.matchedHost})` : ''}, ${platformDestination.learned ? 'a newly-learned platform destination' : 'known marketplace/parking/investor-platform infrastructure'}`, parkingOrigin && 'Prior delegation was parking infrastructure, not proof of a seller lander', !identity.aligned && moved && 'Destination branding does not establish adoption of this name', ownRegistration && `Left a registrar's default parking${ageAtDeparture != null ? ` ${ageAtDeparture} days after it was registered` : ' and its registration date is not known'}: a new registration being set up by its registrant, not a sale`, purpose.kind === 'placeholder' && purpose.reason, hostDefaultPage && purpose.kind === 'operating' && 'The page is the web host\'s or registrar\'s own, shown on every name nothing is built on yet', spaceshipOrigin && !spaceshipListed && moved && 'Left Spaceship\'s nameservers with the registry record still at Spaceship and no registrar change: a registrant setting up their own name, not a listing that sold', bulkMigration && `${d.movement.cohortSize} departures share this exact destination DNS set; a coordinated migration is possible`, bulkAdoption && `${d.kit.size} names share this destination brand; one operator adopting many names is a portfolio, not an end-user purchase`, rdap.error && `RDAP lookup unavailable: ${rdap.error}`, hp.error && `Website lookup unavailable: ${hp.error}`, forSale && (purpose.reason || 'Sale/parking destination persists'), ownerMigration && reason, classification === 'no-seller-origin' && reason, stale && classification !== 'likely-sale' && 'Current observation is stale', relisted && 'Name was relisted on marketplace or parking DNS after departure', !reported && 'Payment and change of owner are not observed', !transferNearDeparture && 'No dated registrar transfer evidence'].filter(Boolean),
    },
    ...(entry.discovery ? { discovery: { ...d, transferEvidence: transfer } } : {}),
  };
}
// " (Cloudflare)" for a cataloged destination, " (ns1.example.net)" for a private one.
function platformLabel(hosts) {
  const label = require('./nameserver-classes').destinationLabel(hosts);
  return label ? ` (${label})` : '';
}

function isAcquisitionLead(entry) {
  return ['likely-sale', 'acquisition-candidate', 'seller-departure', 'transfer-in-progress', 'transfer-completed', 'transferred-and-built'].includes(entry.classification) && !entry.assessment?.delegation?.expiration;
}

function isAlphaEntry(entry) {
  return ['likely-sale', 'acquisition-candidate'].includes(entry.classification)
    && entry.assessment?.nameQuality === 'alpha'
    && entry.assessment?.contentQuality !== 'spam'
    && !(Number(entry.discovery?.kit?.size || 0) >= 3 && !isHostDefaultTitle(entry.discovery?.kit?.key || ''));
}

const EVIDENCE_RANK_ORDER = ['likely-sale', 'transferred-and-built', 'acquisition-candidate', 'transfer-in-progress', 'transfer-completed', 'seller-departure', 'reported-sale'];
function evidenceRank(entry) {
  const idx = EVIDENCE_RANK_ORDER.indexOf(entry.classification);
  return idx === -1 ? 7 : idx;
}

// ── Ledger verdicts ──────────────────────────────────────────────────────
// The complete record of seller departures (server/sale-watch-ledger.js) keeps
// every name that left a marketplace or parking nameserver, whatever its
// strength, under exactly one verdict group. The order is the display order.
const LEDGER_VERDICTS = Object.freeze(['sold', 'lead', 'moved', 'expired', 'unknown', 'portfolio']);
const LEDGER_VERDICT_OF = Object.freeze({
  // Sold when the name left the marketplace it was listed on, or a built site runs on it (see ledgerVerdict); otherwise these are leads.
  'likely-sale': 'lead', 'transferred-and-built': 'lead', 'transfer-completed': 'lead',
  'acquisition-candidate': 'lead', 'seller-departure': 'lead', 'transfer-in-progress': 'lead',
  'platform-destination': 'moved', 'lander-migration': 'moved',
  expiration: 'expired',
  'unconfirmed-move': 'unknown', 'registry-hold': 'unknown',
  'portfolio-kit': 'portfolio',
});
// An actual sale (owner rule, 2026-11-30: "actual sales, no more, no less"; "this
// is supposed to perfectly capture non-reported sales"; 2026-12-02: "i need to
// know what sells", the day after it happens). Two ways in:
//   * the name was listed at a marketplace and left for nameservers its seller
//     does not run (assessment.leftMarketplace, decided in assessSaleEntry with
//     every exclusion applied). No site needed;
//   * the name left a seller or parking nameserver AND a built site runs on it.
// A sale someone reported is not what this ledger is for and has no verdict
// here. Leaving a marketplace for the same registrar's default nameservers and
// staying off it is not a sale: an owner pulling listings leaves that footprint
// (13 names of one owner left Afternic for registrar-default DNS on 2026-11-09
// and were all counted sold).
const BUILT_SALE_CLASSIFICATIONS = Object.freeze(['likely-sale', 'transferred-and-built', 'transfer-completed', 'acquisition-candidate', 'seller-departure', 'transfer-in-progress']);
/**
 * The ledger verdict group of an assessed entry, or null when the entry never
 * left a seller: its prior nameservers must classify as a marketplace or
 * parking host (the movement import's own departure test). No strength gate.
 */
function ledgerVerdict(entry) {
  let verdict = LEDGER_VERDICT_OF[entry?.classification];
  if (!verdict) return null;
  if (BUILT_SALE_CLASSIFICATIONS.includes(entry.classification) && (entry.assessment?.buyerUse === true || entry.assessment?.leftMarketplace === true)) verdict = 'sold';
  const prior = Array.isArray(entry.sellerNameservers) ? entry.sellerNameservers : [];
  if (!prior.length) return null;
  const klass = classifyNameservers(prior, classifyDelegationHost).klass;
  return [CLASS_SELLER, CLASS_PARKING].includes(klass) ? verdict : null;
}

function matchesSaleView(entry, view = 'all') {
  if (entry.classification === 'reported-sale') return false;
  if (view === 'leads') return isAcquisitionLead(entry);
  if (view === 'alpha') return isAlphaEntry(entry);
  if (view === 'focus') return ['likely-sale','acquisition-candidate','transfer-in-progress','transfer-completed','transferred-and-built'].includes(entry.classification);
  if (['transfer','probable','suspected','excluded'].includes(view)) return entry.tier === view;
  return true;
}

module.exports = { SOLD_RULE, ONE_OWNER_DAILY, LEDGER_VERDICTS, LEDGER_VERDICT_OF, ledgerVerdict, anniversaryExpiry, ANNIVERSARY_EXPIRY_DAYS, matchesSaleView, isAcquisitionLead, isAlphaEntry, evidenceRank, VERSION, websitePurpose, destinationIdentity, rdapEvidence, isCoordinatedMigration, assessSaleEntry };
