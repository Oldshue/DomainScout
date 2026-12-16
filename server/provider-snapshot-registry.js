'use strict';

const {
  getLargeProviderDescriptor,
  registerLargeProviderStream,
} = require('./large-provider-snapshot');

const DOMAIN_COLUMNS = [
  'domain', 'tld', 'stream', 'source', 'auction_price', 'auction_end', 'auction_url',
  'age_years', 'bid_count', 'length', 'has_numbers', 'has_hyphens', 'tlds_taken',
  'tlds_lower_bound', 'tlds_verified', 'source_feed', 'metrics',
];

const STREAM_DESCRIPTORS = [
  { stream: 'godaddy-auction', minCount: 10_000, legacyFileStem: 'godaddy-auction-cache', excludeEnded: true },
  { stream: 'godaddy-closeout', minCount: 1_000, legacyFileStem: 'godaddy-closeout-cache' },
  { stream: 'namecheap-auction', minCount: 100_000, excludeEnded: true },
  // Dynadot's board is read in public filter slices a few times a day; it stays
  // serveable across one missed run.
  { stream: 'dynadot-auction', minCount: 50_000, excludeEnded: true, maxAgeMs: 10 * 60 * 60 * 1000 },
  // DropCatch active Dropped (public auctions) + PreRelease expiring auctions.
  { stream: 'dropcatch-auction', minCount: 2_000, excludeEnded: true, maxAgeMs: 8 * 60 * 60 * 1000 },
  // Complete next-5-to-6-day Pending Delete drop queue (SnapNames deletinglist.zip).
  { stream: 'pending-delete-drops', minCount: 50_000, excludeEnded: true, maxAgeMs: 12 * 60 * 60 * 1000 },
];

for (const descriptor of STREAM_DESCRIPTORS) {
  registerLargeProviderStream({
    ...descriptor,
    columns: DOMAIN_COLUMNS,
    maxAgeMs: descriptor.maxAgeMs || 2 * 60 * 60 * 1000,
    maxDropFraction: 0.6,
    minTimestampRatio: 0.98,
    maxSnapshotBytes: 2 * 1024 * 1024 * 1024,
    // Publication is validated and pointer-swapped atomically. Keep only the current
    // hot generation on the small query volume; the in-flight replacement is the
    // sole temporary second copy, so refreshes cannot accumulate full-board history.
    retainGenerations: 1,
  });
}

module.exports = {
  DOMAIN_COLUMNS,
  STREAM_DESCRIPTORS,
  getProviderSnapshotDescriptor: getLargeProviderDescriptor,
};
