'use strict';

// What counts as a built site (server/site-evidence.js classifySite). Page
// shapes are the ones seen on alternate extensions on 2026-12-05.

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifySite } = require('../server/site-evidence');

const page = (domain, fields) => async () => ({
  finalUrl: `https://${fields.finalHost || domain}/`, finalHost: fields.finalHost || domain, status: 200,
  parked: false, placeholder: false, active: true, purpose: { kind: 'operating' }, ...fields,
});
const verdict = async (domain, fields) => (await classifySite(domain, { inspect: page(domain, fields), retryDelaysMs: [] })).status;

test('an operating site with a real title is built, on its own host or forwarded to another', async () => {
  assert.equal(await verdict('fluentdesk.uk', { title: 'FluentDesk — Multilingual chat for charities', textSample: 'Pricing Docs Sign in' }), 'built');
  assert.equal(await verdict('quillharbor.org', { title: 'QuillHarbor', textSample: '' }), 'built');
  assert.equal(await verdict('brewpal.net', { title: 'Brew Companion | Recipes and calculators', finalHost: 'brewcompanion.com' }), 'built');
});

test('registrar and host pages are never built, titled or not', async () => {
  const text = 'has been recently registered with namecheap.com Want a domain name like this? Discover domains and more today.';
  assert.equal(await verdict('quillharbor.live', { title: null, textSample: text, active: false, purpose: { kind: 'unknown' } }), 'parked');
  assert.equal(await verdict('quillharbor.nl', { title: 'TransIP - Reserved domain', textSample: 'Bezet! Controlepaneel' }), 'parked');
  assert.equal(await verdict('quillharbor.ru', { title: 'quillharbor.ru', textSample: 'quillharbor.ru Домен зарегистрирован в Рег.ру' }), 'parked');
  assert.equal(await verdict('quillharbor.se', { title: 'Parked at Loopia', textSample: '' }), 'parked');
  assert.equal(await verdict('quillharbor.world', { title: 'Registrant WHOIS contact information verification | Namecheap.com' }), 'parked');
  assert.equal(await verdict('quillharbor.org', { title: 'This site is under development' }), 'parked');
  assert.equal(await verdict('quillharbor.dev', { title: 'quillharbor.dev', textSample: 'quillharbor.dev quillharbor.dev Launching Soon Launching Soon Contact Us Drop us a line Name Email Send This site is protected' }), 'parked');
});

test('a page with no title is not built', async () => {
  assert.equal(await verdict('quillharbor.app', { title: null, textSample: 'x'.repeat(200), active: false, purpose: { kind: 'unknown' } }), 'unknown');
});

test('a title that is only the address is a placeholder unless the page says more', async () => {
  assert.equal(await verdict('quillharbor.us', { title: 'quillharbor.us', textSample: 'quillharbor.us quillharbor.us quillharbor.us' }), 'placeholder');
  assert.equal(await verdict('quillharbor.dk', { title: 'quillharbor.dk', textSample: 'quillharbor.dk Forside Klubben Bestyrelsen Trænere Vedtægter Kalender Kontakt Nyheder Medlemmer' }), 'built');
  assert.equal(await verdict('quillharbor.ca', { title: 'Page Title', textSample: 'Hello' }), 'placeholder');
});

test('spam under another brand is spam; a site trading under the name is built; planted slot pages are spam', async () => {
  assert.equal(await verdict('quillharbor.app', { title: 'Betwinner mirror — official site login', active: false, purpose: { kind: 'spam' } }), 'spam');
  assert.equal(await verdict('quillharbor.fun', { title: 'quillharbor – Online Casino, Slots & Sports Betting', active: false, purpose: { kind: 'spam' } }), 'built');
  assert.equal(await verdict('quillharbor.net', { title: 'SLOT GACOR X QUILLHARBOR : Update Slot Zeus', active: false, purpose: { kind: 'spam' } }), 'spam');
});

test('a fetch with no response is tried again before the site is called dead', async () => {
  let calls = 0;
  const flaky = async () => { calls += 1; return calls < 3 ? { error: 'fetch failed' } : { finalUrl: 'https://quillharbor.page/', finalHost: 'quillharbor.page', status: 200, title: 'QuillHarbor: private links for agents', active: true, purpose: { kind: 'operating' } }; };
  assert.equal((await classifySite('quillharbor.page', { inspect: flaky, retryDelaysMs: [0, 0] })).status, 'built');
  assert.equal(calls, 3);
  let silent = 0;
  assert.equal((await classifySite('quillharbor.gone', { inspect: async () => { silent += 1; return { error: 'fetch failed' }; }, retryDelaysMs: [0, 0] })).status, 'dead');
  assert.equal(silent, 3);
  let answered = 0;
  assert.equal((await classifySite('quillharbor.err', { inspect: async () => { answered += 1; return { error: '404 Not Found', status: null }; }, retryDelaysMs: [0, 0] })).status, 'dead');
  assert.equal(answered, 1);
  assert.equal((await classifySite('quillharbor.wall', { inspect: async () => ({ error: '403 Forbidden', status: null }), retryDelaysMs: [0, 0] })).status, 'unknown');
});
