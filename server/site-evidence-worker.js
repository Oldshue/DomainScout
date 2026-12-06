'use strict';

// Site reader for the site-evidence probe queue (server/site-evidence.js
// createSiteProbeWorker), run as its own process. The server's main thread is
// regularly busy for 10-20 s at a time and its libuv thread pool (DNS lookups)
// is shared with worker threads, so a fetch started anywhere inside the server
// process can time out while it waits and the site reads as dead. A separate
// process has its own event loop and its own thread pool.

const { classifySite } = require('./site-evidence');

process.on('message', async (message) => {
  const { id, domain } = message || {};
  try {
    process.send({ id, result: await classifySite(domain) });
  } catch (error) {
    process.send({ id, error: String((error && error.message) || error) });
  }
});
// The server going away takes this reader with it.
process.on('disconnect', () => process.exit(0));
