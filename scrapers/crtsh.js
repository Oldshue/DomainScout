/**
 * Certificate Transparency discovery via crt.sh
 *
 * PURPOSE: Seed our RDAP poll queue with .ai/.io/.sh/.bot domains.
 *
 * Why crt.sh for this?
 *   - .ai/.io/.sh/.bot have NO public zone files (ccTLDs)
 *   - Every real domain eventually gets an SSL cert
 *   - crt.sh logs ~all SSL certs ever issued → great domain discovery corpus
 *   - We return domains as "discovered" stream so WHOIS/RDAP polling picks them up
 *
 * What crt.sh is NOT:
 *   - It does NOT tell you a domain expired or dropped
 *   - A new cert = new registration OR renewal — the opposite of dropping
 *   - Do NOT classify crt.sh results as "just-dropped"
 *
 * No auth required. Free public API. https://crt.sh
 */
const axios = require('axios');

const CT_TLDS = ['.ai', '.io', '.sh', '.bot'];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Short, single-line body excerpt for failure logs (HTML tags stripped).
function bodySnippet(data, max = 200) {
  if (data === undefined || data === null) return '';
  let text;
  if (typeof data === 'string') text = data;
  else if (Buffer.isBuffer(data)) text = data.toString('utf8');
  else { try { text = JSON.stringify(data); } catch (_) { text = String(data); } }
  return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Normalises an axios/network failure into an Error carrying the HTTP status
// and a body snippet, so callers can log why crt.sh refused a request.
function describeCrtshFailure(err) {
  if (err && err.crtsh) return err;
  const status = err?.response?.status || null;
  const snippet = status ? bodySnippet(err.response.data) : '';
  const reason = status
    ? `HTTP ${status}${snippet ? ` body "${snippet}"` : ''}`
    : (err?.code ? `${err.code}: ${err.message}` : String(err?.message || err));
  return Object.assign(new Error(reason), { crtsh: true, status, bodySnippet: snippet || null, cause: err });
}

function validDomainLabel(label) {
  const value = String(label || '');
  if (value.length < 2 || value.length > 63) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function parseDomain(domain, allowedTlds = CT_TLDS) {
  const lower = String(domain || '').toLowerCase().trim()
    .replace(/^\*\./, '') // strip wildcards
    .replace(/\.$/, '');
  if (!lower || lower.includes('@') || /\s/.test(lower)) return null;
  const dotIdx = lower.lastIndexOf('.');
  const tld = dotIdx >= 0 ? lower.slice(dotIdx) : '';
  const name = dotIdx >= 0 ? lower.slice(0, dotIdx) : lower;
  if (name.includes('.')) return null; // skip subdomains
  if (!tld || !allowedTlds.includes(tld)) return null;
  if (!validDomainLabel(name)) return null;
  return {
    domain: lower,
    tld,
    length: name.length,
    has_numbers: /\d/.test(name) ? 1 : 0,
    has_hyphens: /-/.test(name) ? 1 : 0,
  };
}

/**
 * Fetch unique domains for a TLD from crt.sh.
 *
 * crt.sh answers a wildcard identity search (`%.tld`) from the first 10,000
 * identity rows its index returns and has no date or paging parameters:
 * `not_before` / `not_after` are ignored, so every "window" is the same
 * capped slice (measured 2026-12-01: 2,945 certificates dated 2002-2015 for
 * `%.ai`, byte-identical with and without dates). It is a small discovery
 * sample, never an enumeration of a zone; whole-zone certificate coverage
 * comes from DomainScout's own CT log tail (server/ct-launches.js).
 */
async function fetchDiscoveryForTLD(tld, opts = {}) {
  const cleanTld = tld.replace('.', '');
  // opts.tlds widens the accepted suffixes;
  // opts.throwOnError lets resumable callers distinguish an outage from an
  // empty answer instead of receiving [] for both.
  const allowedTlds = Array.isArray(opts.tlds) && opts.tlds.length ? opts.tlds : CT_TLDS;
  const url = `https://crt.sh/?q=%25.${cleanTld}&output=json`;

  try {
    const resp = await axios.get(url, {
      timeout: 45000,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'DomainScout/1.0 (domain expiry tracker)',
      },
    });

    if (!Array.isArray(resp.data)) {
      if (opts.throwOnError) {
        const snippet = bodySnippet(resp.data);
        throw Object.assign(new Error(`HTTP ${resp.status} non-array body${snippet ? ` "${snippet}"` : ''}`), { crtsh: true, status: resp.status, bodySnippet: snippet || null });
      }
      return [];
    }

    const seen = new Set();
    const results = [];

    for (const cert of resp.data) {
      // cert.name_value may contain multiple domains separated by newlines
      const names = (cert.name_value || cert.common_name || '').split('\n');
      for (const name of names) {
        const parsed = parseDomain(name.trim(), allowedTlds);
        if (!parsed || seen.has(parsed.domain)) continue;
        seen.add(parsed.domain);
        results.push({
          ...parsed,
          stream: 'discovered',
          source: 'crt.sh discovery',
          auction_url: null,
        });
      }
    }

    return results;
  } catch (err) {
    const failure = describeCrtshFailure(err);
    if (opts.throwOnError) throw failure;
    console.error(`[crt.sh/${tld}]:`, failure.message);
    return [];
  }
}

async function runCRTSH() {
  console.log('[crt.sh] Discovering ccTLD domain corpus (.ai/.io/.sh/.bot)...');
  const results = [];

  for (const tld of CT_TLDS) {
    const r = await fetchDiscoveryForTLD(tld);
    console.log(`[crt.sh] ${tld}: ${r.length} domains discovered`);
    results.push(...r);
    await sleep(2000);
  }

  // Deduplicate
  const seen = new Set();
  const unique = results.filter(d => {
    if (seen.has(d.domain)) return false;
    seen.add(d.domain);
    return true;
  });

  console.log(`[crt.sh] Total: ${unique.length} unique domains (${results.length - unique.length} dupes removed)`);
  return unique;
}

module.exports = { runCRTSH, parseDomain, fetchDiscoveryForTLD, bodySnippet, describeCrtshFailure };
