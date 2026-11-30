'use strict';

/**
 * Says what the web process was doing whenever it stops answering.
 *
 * Every request is served by the main thread, so one long synchronous job
 * there leaves the whole site silent while the background workers keep
 * logging as if nothing were wrong. A second thread watches a heartbeat the
 * main thread advances; when the heartbeat stops for `thresholdMs` it pauses
 * the main thread for an instant, writes the code location it was stuck in
 * to the log, and lets it carry on. It repeats every `repeatMs` for as long
 * as the stall lasts and writes one line when the thread comes back.
 *
 * A site can also go silent with the main thread still beating. So the
 * watcher also asks the site a question from inside the process every
 * `probeMs` (GET `probePath` on its own port). When that fails while the
 * heartbeat is fine, it reports how long a trivial file read took on the
 * main thread: slow means the thread pool every lookup and file read shares
 * is full; fast means requests are being held somewhere else. If the site
 * answers inside while people outside get nothing, no line is written and
 * the fault is in front of the process.
 *
 * The watcher writes straight to stderr: a worker's console goes through the
 * main thread and would stay silent for exactly as long as the stall.
 */

const { Worker, isMainThread, workerData } = require('worker_threads');

const DEFAULT_THRESHOLD_MS = 5000;
const DEFAULT_REPEAT_MS = 10000;
const BEAT_MS = 250;
const DEFAULT_PROBE_MS = 10000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const FRAMES = 14;

function startMainThreadStallWatch({
  thresholdMs = Number(process.env.DOMAINSCOUT_STALL_WATCH_THRESHOLD_MS) || DEFAULT_THRESHOLD_MS,
  repeatMs = Number(process.env.DOMAINSCOUT_STALL_WATCH_REPEAT_MS) || DEFAULT_REPEAT_MS,
  // Which process this is, when it is not the web server: a worker process
  // has a main thread too, and its lines say whose.
  label = '',
  port = null,
  probePath = '/api/health',
  probeMs = DEFAULT_PROBE_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  if (!isMainThread || process.env.DOMAINSCOUT_STALL_WATCH === '0') return null;
  // [0] heartbeat; [1] how long the last trivial file read took on the main
  // thread, in ms (-1 while one is still waiting for a pool thread).
  const beat = new SharedArrayBuffer(8);
  const view = new Int32Array(beat);
  const fs = require('fs');
  let reading = 0;
  const timer = setInterval(() => {
    Atomics.add(view, 0, 1);
    if (reading) { Atomics.store(view, 1, -Math.max(1, Date.now() - reading)); return; }
    reading = Date.now();
    fs.stat(__filename, () => { Atomics.store(view, 1, Date.now() - reading); reading = 0; });
  }, BEAT_MS);
  timer.unref();
  const worker = new Worker(__filename, { workerData: { stallWatch: true, beat, thresholdMs, repeatMs, label: String(label || ''), port: Number(port) || 0, probePath, probeMs, probeTimeoutMs } });
  worker.unref();
  worker.on('error', error => console.error(`[StallWatch] watcher stopped: ${error.message}`));
  return { stop() { clearInterval(timer); return worker.terminate(); } };
}

function watch({ beat, thresholdMs, repeatMs, label, port, probePath, probeMs, probeTimeoutMs }) {
  const fs = require('fs');
  const inspector = require('inspector');
  const view = new Int32Array(beat);
  const tag = label ? `[StallWatch ${label}]` : '[StallWatch]';
  const say = line => { try { fs.writeSync(2, line.replace('[StallWatch]', tag) + '\n'); } catch { /* nowhere to write */ } };
  let seen = Atomics.load(view, 0);
  let since = Date.now();
  let reportedAt = 0;
  let capturing = false;

  function capture(stalledMs) {
    if (capturing) return;
    capturing = true;
    const session = new inspector.Session();
    const done = () => { capturing = false; try { session.disconnect(); } catch { /* already closed */ } };
    try {
      session.connectToMainThread();
    } catch (error) {
      say(`[StallWatch] main thread silent for ${Math.round(stalledMs / 1000)}s; could not attach: ${error.message}`);
      capturing = false;
      return;
    }
    const files = new Map();
    session.on('Debugger.scriptParsed', ({ params }) => { files.set(params.scriptId, params.url); });
    session.once('Debugger.paused', ({ params }) => {
      const frames = (params.callFrames || []).slice(0, FRAMES).map(frame => {
        const file = String(frame.url || files.get(frame.location?.scriptId) || '').replace(/^file:\/\//, '').replace(/^.*\/(?=server\/|node_modules\/)/, '');
        return `${frame.functionName || '(anonymous)'} ${file}:${(frame.location?.lineNumber ?? -1) + 1}`;
      });
      // Measured now: a thread stuck in native code only stops here when it returns.
      const silentMs = Date.now() - since;
      say(`[StallWatch] main thread silent for ${Math.round(silentMs / 1000)}s in: ${frames.join(' <- ') || '(no JavaScript frames)'}`);
      session.post('Debugger.resume', done);
    });
    session.post('Debugger.enable', () => session.post('Debugger.pause'));
  }

  // The site, asked from inside. Only reported while the heartbeat is fine:
  // a stalled main thread is already named above.
  let unanswered = 0;
  let unansweredSince = 0;
  let lastSaid = 0;
  function probe() {
    const http = require('http');
    const started = Date.now();
    let settled = false;
    const settle = failure => {
      if (settled) return;
      settled = true;
      const now = Date.now();
      if (!failure) {
        if (unanswered && lastSaid) say(`[StallWatch] site answering inside the process again after ${Math.round((now - unansweredSince) / 1000)}s`);
        unanswered = 0; unansweredSince = 0; lastSaid = 0;
        return;
      }
      if (!unanswered) unansweredSince = started;
      unanswered += 1;
      if (reportedAt || now - since >= thresholdMs) return;
      if (lastSaid && now - lastSaid < repeatMs) return;
      lastSaid = now;
      const read = Atomics.load(view, 1);
      const pool = read < 0 ? `a file read has been waiting ${-read}ms for a pool thread (thread pool full)` : `a file read took ${read}ms (thread pool free)`;
      say(`[StallWatch] site not answering inside the process for ${Math.round((now - unansweredSince) / 1000)}s (${failure}) while the main thread is running; ${pool}`);
    };
    const request = http.get({ host: '127.0.0.1', port, path: probePath, timeout: probeTimeoutMs, agent: false }, response => {
      response.resume();
      response.once('end', () => settle(response.statusCode >= 500 ? `HTTP ${response.statusCode}` : ''));
      response.once('error', error => settle(error.code || error.message));
    });
    request.once('timeout', () => { request.destroy(); settle(`no answer in ${Math.round(probeTimeoutMs / 1000)}s`); });
    request.once('error', error => settle(error.code || error.message));
  }
  if (port) setInterval(probe, probeMs);

  setInterval(() => {
    const now = Date.now();
    const value = Atomics.load(view, 0);
    if (value !== seen) {
      if (reportedAt) say(`[StallWatch] main thread answering again after ${Math.round((now - since) / 1000)}s`);
      seen = value;
      since = now;
      reportedAt = 0;
      return;
    }
    const stalledMs = now - since;
    if (stalledMs < thresholdMs) return;
    if (reportedAt && now - reportedAt < repeatMs) return;
    reportedAt = now;
    capture(stalledMs);
  }, 500);
}

if (!isMainThread && workerData && workerData.stallWatch) watch(workerData);

module.exports = { startMainThreadStallWatch };
