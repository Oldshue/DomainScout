'use strict';

const { parentPort, workerData } = require('node:worker_threads');
require('./provider-snapshot-registry');
const { getLargeProviderDescriptor, visitLargeProviderSnapshotRows } = require('./large-provider-snapshot');
const { compileQueryFilter, compareNullableValues, rowMatchesQuery } = require('./godaddy-query');

function tupleToRow(tuple, columns) {
  const row = {};
  for (let index = 0; index < columns.length; index += 1) row[columns[index]] = tuple[index] ?? null;
  row.bid_count = row.bid_count ?? 0;
  return row;
}

function run(input) {
  const descriptor = getLargeProviderDescriptor(input.stream);
  if (!descriptor) throw new Error('unknown provider stream');
  const capacity = Math.max(1, Math.min(2_000, Number(input.limit) || 250));
  const sortBy = input.sortBy;
  const direction = String(input.sortDir).toUpperCase() === 'ASC' ? 1 : -1;
  const heap = [];
  let total = 0;
  let columns = null;
  let columnIndex = null;
  const compiled = compileQueryFilter(input.query);
  const compare = (a, b) => compareNullableValues(a.primary, b.primary, direction, sortBy === 'domain')
    || compareNullableValues(a.end, b.end, 1)
    || String(a.domain).localeCompare(String(b.domain));
  const worse = (a, b) => compare(a, b) > 0;
  const swap = (a, b) => { const value = heap[a]; heap[a] = heap[b]; heap[b] = value; };
  const retain = value => {
    if (heap.length < capacity) {
      heap.push(value);
      let child = heap.length - 1;
      while (child > 0) {
        const parent = (child - 1) >> 1;
        if (!worse(heap[child], heap[parent])) break;
        swap(child, parent);
        child = parent;
      }
      return;
    }
    if (compare(value, heap[0]) >= 0) return;
    heap[0] = value;
    let parent = 0;
    for (;;) {
      const left = parent * 2 + 1;
      if (left >= heap.length) break;
      const right = left + 1;
      let child = left;
      if (right < heap.length && worse(heap[right], heap[left])) child = right;
      if (!worse(heap[child], heap[parent])) break;
      swap(parent, child);
      parent = child;
    }
  };

  const snapshot = visitLargeProviderSnapshotRows(input.stream, (tuple, header) => {
    if (!columns) {
      columns = header.columns;
      columnIndex = Object.fromEntries(columns.map((column, index) => [column, index]));
    }
    if (!rowMatchesQuery(tuple, input.query, {
      excludeEnded: descriptor.excludeEnded === true,
      dateWindow: input.dateWindow,
      ignoreDateFilter: Boolean(input.dateFilterIgnoredReason),
      compiled,
      nowMs: input.nowMs,
      compactColumnIndex: columnIndex,
    })) return;
    const domain = String(tuple[columnIndex.domain] || '');
    retain({
      tuple,
      domain,
      primary: tuple[columnIndex[sortBy]],
      end: tuple[columnIndex.auction_end],
    });
    total += 1;
  });
  if (!snapshot) return { ok: true, missing: true };
  heap.sort(compare);
  return {
    ok: true,
    total,
    generatedAt: snapshot.generatedAt || null,
    pageRows: heap.map(entry => tupleToRow(entry.tuple, columns)),
  };
}

try {
  parentPort.postMessage(run(workerData));
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message || error).slice(0, 1000) });
}
