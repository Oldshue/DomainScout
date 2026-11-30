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
 * The watcher writes straight to stderr: a worker's console goes through the
 * main thread and would stay silent for exactly as long as the stall.
 */

const { Worker, isMainThread, workerData } = require('worker_threads');

const DEFAULT_THRESHOLD_MS = 5000;
const DEFAULT_REPEAT_MS = 30000;
const BEAT_MS = 250;
const FRAMES = 14;

function startMainThreadStallWatch({
  thresholdMs = Number(process.env.DOMAINSCOUT_STALL_WATCH_THRESHOLD_MS) || DEFAULT_THRESHOLD_MS,
  repeatMs = Number(process.env.DOMAINSCOUT_STALL_WATCH_REPEAT_MS) || DEFAULT_REPEAT_MS,
} = {}) {
  if (!isMainThread || process.env.DOMAINSCOUT_STALL_WATCH === '0') return null;
  const beat = new SharedArrayBuffer(4);
  const view = new Int32Array(beat);
  const timer = setInterval(() => { Atomics.add(view, 0, 1); }, BEAT_MS);
  timer.unref();
  const worker = new Worker(__filename, { workerData: { stallWatch: true, beat, thresholdMs, repeatMs } });
  worker.unref();
  worker.on('error', error => console.error(`[StallWatch] watcher stopped: ${error.message}`));
  return { stop() { clearInterval(timer); return worker.terminate(); } };
}

function watch({ beat, thresholdMs, repeatMs }) {
  const fs = require('fs');
  const inspector = require('inspector');
  const view = new Int32Array(beat);
  const say = line => { try { fs.writeSync(2, line + '\n'); } catch { /* nowhere to write */ } };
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
