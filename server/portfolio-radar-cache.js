'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCHEMA = 1;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 24;
const memory = new Map();

function remember(key, entry, maxEntries = DEFAULT_MAX_ENTRIES) {
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > maxEntries) memory.delete(memory.keys().next().value);
}

function keyFor(input) {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function cacheDirectory(dataDir) {
  return path.join(dataDir, 'portfolio-radar-cache');
}

function cachePath(dataDir, key) {
  if (!/^[a-f0-9]{64}$/.test(String(key || ''))) throw new Error('invalid portfolio radar cache key');
  return path.join(cacheDirectory(dataDir), `${key}.json`);
}

async function ensureDirectory(dataDir) {
  const dir = cacheDirectory(dataDir);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe portfolio radar cache directory');
  return dir;
}

function isFresh(entry, nowMs, ttlMs) {
  const storedMs = Date.parse(entry?.storedAt || '');
  if (entry?.schema !== SCHEMA || !entry?.result || !Number.isFinite(storedMs)) return false;
  if (nowMs - storedMs < 0 || nowMs - storedMs > ttlMs) return false;
  return !(entry.result.candidates || []).some(row => {
    const endMs = Date.parse(row?.auctionEnd || '');
    return Number.isFinite(endMs) && endMs <= nowMs;
  });
}

function projectHit(entry) {
  return {
    ...entry.result,
    cache: { hit: true, storedAt: entry.storedAt, ttlMs: entry.ttlMs },
  };
}

async function read({ dataDir, key, nowMs = Date.now(), ttlMs = DEFAULT_TTL_MS, maxBytes = DEFAULT_MAX_BYTES }) {
  const cached = memory.get(key);
  if (isFresh(cached, nowMs, ttlMs)) return projectHit(cached);
  memory.delete(key);

  let handle;
  try {
    const file = cachePath(dataDir, key);
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) return null;
    handle = await fs.promises.open(file, 'r');
    const entry = JSON.parse(await handle.readFile('utf8'));
    if (!isFresh(entry, nowMs, ttlMs)) return null;
    remember(key, entry);
    return projectHit(entry);
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function prune(dir, maxEntries) {
  const entries = [];
  for (const name of await fs.promises.readdir(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      const stat = await fs.promises.lstat(path.join(dir, name));
      if (stat.isFile() && !stat.isSymbolicLink()) entries.push({ name, mtimeMs: stat.mtimeMs });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  await Promise.all(entries.slice(maxEntries).map(entry => fs.promises.unlink(path.join(dir, entry.name)).catch(error => {
    if (error?.code !== 'ENOENT') throw error;
  })));
}

async function write({ dataDir, key, result, nowMs = Date.now(), ttlMs = DEFAULT_TTL_MS, maxBytes = DEFAULT_MAX_BYTES, maxEntries = DEFAULT_MAX_ENTRIES }) {
  const dir = await ensureDirectory(dataDir);
  const entry = { schema: SCHEMA, storedAt: new Date(nowMs).toISOString(), ttlMs, result };
  const bytes = Buffer.from(JSON.stringify(entry));
  if (bytes.length > maxBytes) return false;
  const file = cachePath(dataDir, key);
  const temp = path.join(dir, `.${key}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temp, file);
    remember(key, entry, maxEntries);
    await prune(dir, maxEntries);
    return true;
  } finally {
    await fs.promises.unlink(temp).catch(error => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
}

function clearMemoryForTests() {
  memory.clear();
}

module.exports = {
  DEFAULT_TTL_MS,
  clearMemoryForTests,
  keyFor,
  read,
  write,
};
