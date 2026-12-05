'use strict';

// Worker thread for the site-evidence probe queue (server/site-evidence.js
// createSiteProbeWorker). The main thread of the server is regularly busy for
// 10-20 s at a time; a fetch started there times out while it waits and the
// site reads as dead. Fetching and classifying here keeps its own event loop.

const { parentPort } = require('node:worker_threads');
const { classifySite } = require('./site-evidence');

parentPort.on('message', async (message) => {
  const { id, domain } = message || {};
  try {
    parentPort.postMessage({ id, result: await classifySite(domain) });
  } catch (error) {
    parentPort.postMessage({ id, error: String((error && error.message) || error) });
  }
});
