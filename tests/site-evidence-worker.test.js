'use strict';

// Site checks run in their own process (server/site-evidence.js createSiteProbeWorker)
// so a busy main thread cannot turn a live site into a dead one.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createSiteProbeWorker, refreshSiteEvidence, ensureSiteEvidenceSchema } = require('../server/site-evidence');
const { openSqlite } = require('../server/ct-launches');

test('a site is read correctly while the main thread is blocked', async (t) => {
  // The page is served from a child process so the blocked main thread is not also the web server.
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', `
    const http=require('node:http');
    const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<html><head><title>QuillHarbor — private links for agents</title></head><body><h1>QuillHarbor</h1><p>Ask your agent, get a private link.</p></body></html>');});
    server.listen(0,'127.0.0.1',()=>console.log(server.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const port = await new Promise((resolve) => child.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim()))));
  const worker = createSiteProbeWorker();
  t.after(() => worker.close());
  const pending = worker.classify(`127.0.0.1:${port}`);
  // Block this thread for longer than a fetch started here would survive in production terms.
  await new Promise((resolve) => setImmediate(resolve));
  const until = Date.now() + 2500;
  while (Date.now() < until) { /* busy */ }
  const result = await pending;
  assert.equal(result.status, 'built');
  assert.match(result.title, /QuillHarbor/);
});

test('a check that fails itself leaves the stored verdict alone', async () => {
  const { db } = openSqlite(':memory:');
  ensureSiteEvidenceSchema(db);
  db.prepare(`INSERT INTO site_evidence (domain, checked_at, status, title, final_host, http_status, source) VALUES ('quillharbor.page', '2026-12-01T00:00:00.000Z', 'built', 'QuillHarbor', 'quillharbor.page', 200, 'site-evidence')`).run();
  const summary = await refreshSiteEvidence(db, ['quillharbor.page'], { budget: 5, spacingMs: 0, maxAgeDays: 0, classify: async () => { throw new Error('site probe worker exited'); } });
  assert.equal(summary.failed, 1);
  assert.equal(db.prepare(`SELECT status FROM site_evidence WHERE domain = 'quillharbor.page'`).get().status, 'built');
});
