'use strict';

// Names what is using memory before the container runs out of it. A crash from
// memory leaves no log of its own (the kernel kills the process), so without
// this line the cause of a restart has to be guessed (2026-12-10).
const fs = require('node:fs');

const MIB = 1024 * 1024;

function readNumber(file, readFile = fs.readFileSync) {
  try { const value = Number(String(readFile(file, 'utf8')).trim()); return Number.isFinite(value) ? value : null; } catch (_) { return null; }
}

/** { limit, anon, file } in bytes from the container's own accounting, or null off Linux. */
function containerMemory(readFile = fs.readFileSync) {
  let stat;
  try { stat = String(readFile('/sys/fs/cgroup/memory.stat', 'utf8')); } catch (_) { return null; }
  const field = name => { const row = stat.split('\n').find(line => line.startsWith(`${name} `)); return row ? Number(row.slice(name.length + 1)) : null; };
  return { limit: readNumber('/sys/fs/cgroup/memory.max', readFile), anon: field('anon'), file: field('file') };
}

/** The processes holding the most memory: [{ pid, mib, command }]. */
function topProcesses(count = 5, io = fs) {
  const rows = [];
  let pids = [];
  try { pids = io.readdirSync('/proc').filter(name => /^\d+$/.test(name)); } catch (_) { return rows; }
  for (const pid of pids) {
    try {
      const rss = /^VmRSS:\s+(\d+) kB/m.exec(String(io.readFileSync(`/proc/${pid}/status`, 'utf8')));
      if (!rss) continue;
      const command = String(io.readFileSync(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean).map(part => part.split('/').pop()).slice(0, 4).join(' ');
      rows.push({ pid: Number(pid), mib: Math.round(Number(rss[1]) / 1024), command });
    } catch (_) { /* the process ended between the two reads */ }
  }
  return rows.sort((a, b) => b.mib - a.mib).slice(0, count);
}

/** The log line for a reading, or null when memory in use is under the share that is worth a line. */
function memoryLine(reading, processes, share = 0.6) {
  if (!reading || !(reading.limit > 0) || !(reading.anon >= 0) || reading.anon < reading.limit * share) return null;
  return `[MemoryWatch] ${Math.round(reading.anon / MIB)} MB in use of ${Math.round(reading.limit / MIB)} MB (${Math.round(100 * reading.anon / reading.limit)}%): `
    + processes.map(row => `${row.command} [${row.pid}] ${row.mib} MB`).join('; ');
}

function startMemoryWatch({ intervalMs = 60_000, log = console.error } = {}) {
  const timer = setInterval(() => {
    const line = memoryLine(containerMemory(), topProcesses());
    if (line) log(line);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { containerMemory, topProcesses, memoryLine, startMemoryWatch };
