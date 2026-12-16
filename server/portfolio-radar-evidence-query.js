'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

function query(input, { timeoutMs = 30_000, WorkerImpl = Worker } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new WorkerImpl(path.join(__dirname, 'portfolio-radar-evidence-worker.js'), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    let settled = false;
    let extensionEvidence = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => {
      const error = new Error('portfolio evidence projection exceeded its bounded deadline');
      error.code = 'PORTFOLIO_EVIDENCE_TIMEOUT';
      void worker.terminate();
      if (extensionEvidence.length) {
        finish(null, {
          ok: false,
          error: error.message,
          extensionEvidence,
          liveSites: [],
          liveReceipts: [{ day: null, complete: false, indexed: false, reason: error.message }],
        });
      } else {
        finish(error);
      }
    }, timeoutMs);
    timer.unref();
    worker.on('message', result => {
      if (result?.stage === 'extensions') {
        extensionEvidence = Array.isArray(result.extensionEvidence) ? result.extensionEvidence : [];
        return;
      }
      finish(null, result);
    });
    worker.once('error', error => finish(error));
    worker.once('exit', code => {
      if (!settled) finish(new Error(`portfolio evidence worker exited ${code}`));
    });
  });
}

module.exports = { query };
