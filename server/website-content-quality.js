'use strict';

// Text-only counterpart of websitePurpose's content-quality check. Both fresh
// observations and retained public-feed rows must use the same rule: a legacy
// `spam: false` flag does not establish that its current title/description is
// usable business-adoption evidence. Keep this pure so replay needs no fetching,
// DOM parsing, corpus join or keyword-seeded research job on the HTTP thread.
const LATIN_SPAM = /\b(?:casino|gacor|togel|judi|maxwin|hoki|spin manual|scatter hitam|slot\s?(?:88|online|dana|thailand|resmi)|toto\s?(?:gel|slot|macau)|poker|sportsbook|betting|jackpot|lottery|rtp\s*live|porn|xxx|sex videos|escort|viagra|cialis|levitra|without prescription|online pharmacy(?! in)|semalt|indexjump|news insider|crypto exchange|обмен крипт|域名|出售)\b/i;
// Ordinary appointment slots and Indonesian situs (website) are not gambling.
const GAMBLING_CONTEXT = /\b(?:slots?\s+(?:gacor|casino|machines?|jackpot)|(?:play|online|casino)\s+(?:online\s+)?slots?|(?:bandar|situs)\s+(?:togel|judi|gacor|slots?)|cassinos?\s+e\s+apostas|apostas\s+esportivas)\b/iu;
// Indonesian cloaked slot-brand pairings ("TOTO20 x RAWIT128", "TOTONAVI x SUNEO4D",
// "AZTEC88 x MEDIASLOT78", "NET77 x BADAK178") and Thai direct-slot spam.
const INDO_SLOT_PAIR = /\b(?:toto[a-z0-9]{2,}|[a-z]+slot\d+|[a-z]{3,}(?:4d|77|88|99|128|138|168|178|188|303|777))\s+x\s+[a-z]{3,}(?:4d|77|88|99|128|138|168|178|188|303|777|slot\d*)\b/i;
const EXPLICIT_NON_LATIN_GAMBLING = /(?:赌场|賭場|博彩|六合彩|老虎机|老虎機|体育投注|體育投注|体育博彩|體育博彩|真人娱乐场|真人娛樂場|казино|игровые автоматы|ставки на спорт|كازينو|القمار|المراهنات|พนันออนไลน์|คาสิโน|เว็บตรง.{0,24}(?:ปั่นง่าย|จ่ายจริง|สล็อต)|ปั่นง่าย\s*จ่ายจริง)/iu;
const GAME_PROMOTION = /(?:棋牌|捕鱼|捕魚|真人游戏|真人遊戲|真人娱乐|真人娛樂)/u;
const MONEY_PROMOTION = /(?:投注|体彩|體彩|彩票|注册即送|註冊即送|注册送|註冊送|返点|返點|充值|儲值|提现|提現|真钱|真錢)/u;

function isSpamText(value) {
  const text = String(value || '');
  return LATIN_SPAM.test(text) || GAMBLING_CONTEXT.test(text) || INDO_SLOT_PAIR.test(text) || EXPLICIT_NON_LATIN_GAMBLING.test(text)
    || (GAME_PROMOTION.test(text) && MONEY_PROMOTION.test(text));
}

// Exact hosting defaults and access challenges observed in otherwise HTTP-200
// retained pages. Anchoring avoids excluding real brands containing these words.
function isDefaultOrChallengeTitle(value) {
  return /^(?:site is created successfully!?|website (?:has been |is )?created successfully!?|(?:please verify|请验证|請驗證)(?:[.。…!！\s]|\/)*(?:(?:please verify|请验证|請驗證)(?:[.。…!！\s]|\/)*)?|verify (?:you are human|your (?:identity|browser))\.?|security verification|安全验证|安全驗證)$/iu.test(String(value || '').trim());
}

// ── A web host's or registrar's own page ─────────────────────────────────
// What a host or registrar serves on a name its customer has not built yet:
// "TransIP - Reserved domain", one.com's "Parked", "Bezet!". Every customer of
// that company shows the same title, so it is neither a site (no buyer use)
// nor one operator's brand (never an adoption kit). Two tests:
//   * the whole title is a stock phrase a host uses (anchored, so a real site
//     whose title merely contains the word is untouched);
//   * the title names the company that runs the name's nameservers, or the
//     registrar that holds it, and does not name the domain itself.
const HOST_STOCK_TITLE = /^(?:parked|bezet!?|gereserveerd|reserved|registered|your domains|private domain|domain (?:is |has been |name )?(?:reserved|registered|parked)|(?:reserved|registered|parked|default|new) domain(?: name)?|(?:this |the )?(?:domain|website|site|web ?page)(?: name)? (?:has been|is|was)(?: just| already| successfully)? (?:registered|reserved|parked|taken|activated)(?:\b.*)?|domain(?: name)? registered (?:at|with|by|via) .+|domein (?:is )?(?:gereserveerd|geregistreerd|bezet)(?:\b.*)?|domain (?:ist )?(?:reserviert|registriert|geparkt)(?:\b.*)?|diese domain (?:ist|wurde) .+|(?:nom de )?domaine (?:est )?(?:r[ée]serv[ée]|enregistr[ée]|parqu[ée])(?:\b.*)?|dominio (?:est[aá] )?(?:registrado|reservado|aparcado|parcheggiato|registrato)(?:\b.*)?|web ?hosting(?: default)?(?: page)?|hosting default page|default (?:parallels |plesk )?page|domain default page|webspace(?: default page)?|page par d[ée]faut|standaard ?pagina|.{1,40}\s[-–—|:]\s(?:reserved domain|domain reserved|parked domain|domain parked|registered domain|domain registered|default page|placeholder(?: page)?|domain parking|web ?hosting|webhosting))$/iu;
const HOST_BRAND_STOP = new Set(['domains', 'domain', 'registrar', 'registry', 'hosting', 'internet', 'online', 'network', 'networks', 'solutions', 'services', 'limited', 'company', 'group', 'media', 'digital', 'technology', 'technologies', 'global', 'cloud', 'names', 'name', 'host', 'server', 'servers', 'gmbh', 'corp', 'corporation', 'holdings', 'international', 'communications', 'systems', 'information', 'data', 'site', 'sites', 'webs', 'email', 'mail', 'secure', 'public', 'the', 'register', 'registrar', 'domain', 'world', 'first', 'united', 'american', 'china', 'beijing', 'shanghai', 'hong', 'xiamen', 'chengdu', 'guangdong', 'tucows', 'google', 'amazon', 'alibaba', 'tencent', 'microsoft']);
function compactText(value) { return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
/** The brand words of the companies behind a name: its nameservers' registrable-domain labels and its registrar's name. */
function hostBrands({ nameservers = [], registrar = '' } = {}) {
  const brands = new Set();
  for (const raw of nameservers || []) {
    const parts = String(raw || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
    if (parts.length < 2) continue;
    // ns1.transip.net -> transip; ns1.livedns.co.uk -> livedns
    const second = parts[parts.length - 2];
    const label = parts.length >= 3 && /^(?:co|com|net|org|ac|gov)$/.test(second) && parts[parts.length - 1].length === 2 ? parts[parts.length - 3] : second;
    const word = label.replace(/[^a-z0-9]/g, '');
    if (word.length >= 5 && !HOST_BRAND_STOP.has(word)) brands.add(word);
    // squarespacedns -> squarespace, wixdomains -> wix (too short, dropped), namecheaphosting -> namecheap
    const stem = word.replace(/(?:dns|domains|hosting|servers|parking|ns)\d*$/, '');
    if (stem !== word && stem.length >= 5 && !HOST_BRAND_STOP.has(stem)) brands.add(stem);
  }
  // The registrar's own name is its first word ("HOSTINGER operations, UAB",
  // "Amazon Registrar, Inc."); the words after it are ordinary ones a real
  // site's title can carry (sagestoneinc.com: "... Remote Operations Support").
  const first = String(registrar || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] || '';
  if (first.length >= 5 && !HOST_BRAND_STOP.has(first)) brands.add(first);
  return [...brands];
}
/**
 * True when `title` is a host's or registrar's own page for a name nothing is
 * built on. `nameservers` are the name's current ones, `registrar` the
 * registry record's; both optional (the stock-phrase test needs neither).
 */
function isHostDefaultTitle(title, { domain = '', nameservers = [], registrar = '' } = {}) {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (HOST_STOCK_TITLE.test(text)) return true;
  const label = compactText(String(domain).split('.')[0]);
  const compact = compactText(text);
  if (label.length >= 4 && compact.includes(label)) return false;
  const wordList = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // A host's page has a short title; a long one that mentions the company is somebody's writing.
  if (wordList.length > 8) return false;
  const words = new Set(wordList);
  return hostBrands({ nameservers, registrar }).some(brand => brand !== label && !label.includes(brand) && (words.has(brand) || (brand.length >= 7 && compact.includes(brand))));
}

module.exports = { isSpamText, isDefaultOrChallengeTitle, isHostDefaultTitle, hostBrands };
