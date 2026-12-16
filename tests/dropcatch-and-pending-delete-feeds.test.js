'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  STREAM: PD_STREAM,
  splitDomain,
  parseEasternDateToUtcIso,
  parseDeletingListText,
} = require('../scrapers/pending-delete-feed');
const { scrapeDropCatchAuctions, DROPCATCH_AUCTION_STREAM } = require('../scrapers/dropcatch');
const { STREAM_DESCRIPTORS } = require('../server/provider-snapshot-registry');
const { ACTIVE_AUCTION_STREAMS } = require('../server/auction-cleanup');

test('pending-delete-feed splits .com and multi-part .co.uk domains accurately', () => {
  assert.deepEqual(splitDomain('DentalCRM.com', '.com'), {
    domain: 'dentalcrm.com',
    base_name: 'dentalcrm',
    tld: '.com',
    length: 9,
    has_numbers: 0,
    has_hyphens: 0,
  });
  assert.deepEqual(splitDomain('handheld.co.uk', '.co.uk'), {
    domain: 'handheld.co.uk',
    base_name: 'handheld',
    tld: '.co.uk',
    length: 8,
    has_numbers: 0,
    has_hyphens: 0,
  });
  assert.equal(splitDomain('bad-9.com', '.com').has_numbers, 1);
  assert.equal(splitDomain('bad-9.com', '.com').has_hyphens, 1);
});

test('pending-delete-feed converts Eastern Time (EST and EDT) to UTC ISO', () => {
  // Dec 17 2026 is EST (UTC-5)
  assert.equal(parseEasternDateToUtcIso('12/17/2026 14:30'), '2026-12-17T19:30:00.000Z');
  // Jul 17 2026 is EDT (UTC-4)
  assert.equal(parseEasternDateToUtcIso('07/17/2026 14:30'), '2026-07-17T18:30:00.000Z');
});

test('parseDeletingListText parses upcoming rows, dedupes, and drops stale entries', () => {
  const sample = [
    'Domain Name\tCurrent Bid\tJoin By Date (ET)\tJoin By Date (PT)\tBidders\tSeller\tTLD\tLength\tWords\tWord Count\tCategories\tHyphens\tNumbers\tAuction Type',
    'alpha.com\t79\t12/18/2026 13:00\t12/18/2026 10:00\t4\tDrop\t.com\t5\talpha\t1\tTech\tNo\tNo\tAvailable Soon',
    'alpha.com\t79\t12/18/2026 13:00\t12/18/2026 10:00\t4\tDrop\t.com\t5\talpha\t1\tTech\tNo\tNo\tAvailable Soon',
    'stale.com\t79\t12/10/2026 13:00\t12/10/2026 10:00\t0\tDrop\t.com\t5\tstale\t1\t\tNo\tNo\tAvailable Soon',
    'mesa.co.uk\t79\t12/19/2026 09:00\t12/19/2026 06:00\t\tDrop\t.co.uk\t4\t\t\t\tNo\tNo\tAvailable Soon',
  ].join('\n');
  const rows = parseDeletingListText(sample, { nowMs: Date.parse('2026-12-16T17:00:00.000Z') });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].domain, 'alpha.com');
  assert.equal(rows[0].stream, PD_STREAM);
  assert.equal(rows[0].auction_end, '2026-12-18T18:00:00.000Z');
  assert.equal(rows[0].auction_price, 79);
  assert.equal(rows[0].bid_count, 4);
  assert.equal(rows[0].auction_url, 'https://www.dropcatch.com/domain/alpha.com');
  assert.equal(rows[1].domain, 'mesa.co.uk');
  assert.equal(rows[1].tld, '.co.uk');
  assert.equal(rows.snapshotEvidence.totalRows, 2);
});

test('scrapeDropCatchAuctions merges Dropped and PreRelease preferring Dropped and filtering expired rows', async () => {
  const futureIso = '2099-12-18T20:00:00Z';
  const pastIso = '2020-01-01T20:00:00Z';
  const mockClient = {
    async post(_url, body) {
      const rt = body.filters.find(f => f.Name === 'RecordType')?.values?.[0]?.Value;
      if (rt === 'Dropped') {
        return {
          data: {
            result: {
              totalRecords: 2,
              items: [
                { name: 'ClaimSimple.com', highBid: 165, numberOfBidders: 10, expirationDate: futureIso, recordType: 'Dropped' },
                { name: 'OldDrop.com', highBid: 99, numberOfBidders: 2, expirationDate: pastIso, recordType: 'Dropped' },
              ],
            },
          },
        };
      }
      return {
        data: {
          result: {
            totalRecords: 2,
            items: [
              { name: 'ClaimSimple.com', highBid: 13, numberOfBidders: 0, expirationDate: futureIso, recordType: 'PreRelease' },
              { name: 'GridVault.com', highBid: 50, numberOfBidders: 3, expirationDate: futureIso, recordType: 'PreRelease' },
            ],
          },
        },
      };
    },
  };

  const rows = await scrapeDropCatchAuctions({ client: mockClient, paceMs: 0 });
  assert.equal(rows.length, 2);
  const byDom = Object.fromEntries(rows.map(r => [r.domain, r]));
  assert.equal(byDom['claimsimple.com'].stream, DROPCATCH_AUCTION_STREAM);
  assert.equal(byDom['claimsimple.com'].source, 'DropCatch Auction');
  assert.equal(byDom['claimsimple.com'].auction_price, 165);
  assert.equal(byDom['gridvault.com'].source, 'DropCatch PreRelease');
  assert.equal(byDom['gridvault.com'].bid_count, 3);
  assert.equal(byDom['olddrop.com'], undefined);
});

test('dropcatch-auction and pending-delete-drops are registered in snapshot registry and server lanes', () => {
  assert.ok(STREAM_DESCRIPTORS.some(d => d.stream === 'dropcatch-auction'));
  assert.ok(STREAM_DESCRIPTORS.some(d => d.stream === 'pending-delete-drops'));
  assert.ok(ACTIVE_AUCTION_STREAMS.includes('dropcatch-auction'));
  const server = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  assert.match(server, /'dropcatch-auction': \{ maxHeartbeatAgeMs:/);
  assert.match(server, /'pending-delete-drops': \{ maxHeartbeatAgeMs:/);
  assert.match(server, /app\.get\('\/api\/dropcatch-inventory'/);
  assert.match(server, /app\.get\('\/api\/pending-delete-inventory'/);
});
