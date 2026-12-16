'use strict';

// Build the bounded soonest-expiring projection on a read worker. Each segment
// walks its own ordered index, then the small bounded batches are merged and
// de-duplicated in worker memory. This is the same algorithm formerly embedded
// on the HTTP thread, where cold disk or a busy writer could freeze every route.
function readFastExpiringPage(db, options = {}) {
  const days = Math.max(1, Math.min(365, Number(options.days) || 90));
  const offset = Math.max(0, Number(options.offset) || 0);
  const limit = Math.max(1, Math.min(10_000, Number(options.limit) || 100));
  if (offset + limit > 5000) return null;
  const params = options.params && typeof options.params === 'object' ? options.params : {};
  const tld = String(options.tld || '');
  const target = offset + limit;
  let fetchLimit = Math.min(5000, Math.max(250, target * 3));
  const nowIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const cutoffIso = `strftime('%Y-%m-%dT%H:%M:%fZ','now','+${days} days')`;
  const today = `date('now')`;
  const cutoffDate = `date('now','+${days} days')`;
  const tldList = tld && tld !== 'all' ? tld.split(',').map(value => value.trim()).filter(Boolean) : [];
  const tldVariants = tldList.length === 0 ? ['']
    : tldList.length === 1 ? [' AND tld = @tld']
    : tldList.map((_, index) => ` AND tld = @tld${index}`);
  const segments = [
    { expiringExpr: 'auction_end', priority: 0, where: `stream = 'godaddy-auction' AND auction_end IS NOT NULL AND auction_end > ${nowIso} AND auction_end <= ${cutoffIso}` },
    { expiringExpr: 'auction_end', priority: 0, where: `stream = 'namecheap-auction' AND auction_end IS NOT NULL AND auction_end > ${nowIso} AND auction_end <= ${cutoffIso}` },
    { expiringExpr: 'expiry_date', priority: 3, where: `stream = 'discovered' AND domain NOT IN (SELECT domain FROM domains WHERE stream = 'pending-delete') AND expiry_date IS NOT NULL AND expiry_date > ${nowIso} AND expiry_date <= ${cutoffIso}` },
    { expiringExpr: 'expiry_date', priority: 0, where: `stream = 'pending-delete' AND expiry_date IS NOT NULL AND expiry_date > ${nowIso} AND expiry_date <= ${cutoffIso}` },
    { expiringExpr: 'auction_end', priority: 0, where: `stream = 'pending-delete' AND expiry_date IS NULL AND auction_end IS NOT NULL AND auction_end > ${nowIso} AND auction_end <= ${cutoffIso}` },
    { expiringExpr: 'drop_date', priority: 0, where: `stream = 'pending-delete' AND expiry_date IS NULL AND auction_end IS NULL AND drop_date IS NOT NULL AND date(drop_date) >= ${today} AND date(drop_date) <= ${cutoffDate}` },
  ];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const batches = segments.flatMap(segment => tldVariants.map(variant => db.prepare(`
      SELECT domains.*, ${segment.expiringExpr} AS expiring_at, ${segment.priority} AS _priority
      FROM domains
      WHERE ${segment.where} ${variant}
      ORDER BY ${segment.expiringExpr} ASC, domain ASC, COALESCE(auction_price, 9999999) ASC, id ASC
      LIMIT ${fetchLimit}
    `).all(params)));
    const rows = batches.flat();
    rows.sort((a, b) => {
      const at = String(a.expiring_at || '');
      const bt = String(b.expiring_at || '');
      if (at !== bt) return at < bt ? -1 : 1;
      if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
      if (a._priority !== b._priority) return a._priority - b._priority;
      return (a.id || 0) - (b.id || 0);
    });
    const seen = new Set();
    const unique = [];
    for (const row of rows) {
      if (seen.has(row.domain)) continue;
      seen.add(row.domain);
      unique.push(row);
      if (unique.length >= target) break;
    }
    const exhausted = batches.every(batch => batch.length < fetchLimit);
    if (unique.length >= target || exhausted) return unique.slice(offset, offset + limit);
    fetchLimit = Math.min(5000, fetchLimit * 2);
  }
  return null;
}

module.exports = { readFastExpiringPage };
