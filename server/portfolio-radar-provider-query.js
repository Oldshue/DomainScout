'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

function query(input, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'portfolio-radar-provider-worker.js'), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 },
    });
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => {
      const error = new Error('portfolio provider projection exceeded its bounded deadline');
      error.code = 'PORTFOLIO_PROVIDER_TIMEOUT';
      void worker.terminate();
      finish(error);
    }, timeoutMs);
    timer.unref();
    worker.once('message', result => finish(null, result));
    worker.once('error', error => finish(error));
    worker.once('exit', code => {
      if (!settled) finish(new Error(`portfolio provider worker exited ${code}`));
    });
  });
}

module.exports = { query };
