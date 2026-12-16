'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { readFastExpiringPage } = require('../server/fast-expiring-page');

test('bounded expiring merge is provider-neutral, ordered, and deduplicated', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE domains (
      id INTEGER PRIMARY KEY, domain TEXT, tld TEXT, stream TEXT,
      auction_end TEXT, expiry_date TEXT, drop_date TEXT, auction_price REAL
    );
    CREATE INDEX idx_stream_auction_end ON domains(stream, auction_end);
    CREATE INDEX idx_stream_expiry ON domains(stream, expiry_date);
  `);
  const future = hours => new Date(Date.now() + hours * 3600_000).toISOString();
  const insert = db.prepare('INSERT INTO domains(domain,tld,stream,auction_end,expiry_date,drop_date,auction_price) VALUES (?,?,?,?,?,?,?)');
  insert.run('lantern.com', '.com', 'godaddy-auction', future(2), null, null, 20);
  insert.run('orchard.com', '.com', 'namecheap-auction', future(1), null, null, 10);
  // Same name in a lower-priority observed-expiry lane must appear only once.
  insert.run('orchard.com', '.com', 'discovered', null, future(3), null, null);
  insert.run('later.net', '.net', 'pending-delete', null, future(4), null, null);

  const rows = readFastExpiringPage(db, { days: 7, offset: 0, limit: 10, params: {} });
  assert.deepEqual(rows.map(row => row.domain), ['orchard.com', 'lantern.com', 'later.net']);
  assert.equal(new Set(rows.map(row => row.domain)).size, rows.length);
  const comRows = readFastExpiringPage(db, { days: 7, offset: 0, limit: 10, tld: '.com', params: { tld: '.com' } });
  assert.deepEqual(comRows.map(row => row.domain), ['orchard.com', 'lantern.com']);
  db.close();
});

test('deep pages fall through instead of widening the bounded worker read', () => {
  const db = new Database(':memory:');
  assert.equal(readFastExpiringPage(db, { offset: 5000, limit: 1 }), null);
  db.close();
});
