'use strict';

// Out-of-process watchdog (bin/sale-watch-watchdog.js): repair escalation,
// its bound, issue open/update/close and loud secret failures. The freshness
// route, wave request, Railway restart and GitHub API are all injected; the
// clock is fake (sleep advances it), so nothing touches the network or rots.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const w = require('../bin/sale-watch-watchdog');

const T0 = Date.parse('2026-11-07T10:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const ENV = {
  DOMAINSCOUT_AGENT_TOKEN: 'agent-read-token-0000001',
  RAILWAY_API_TOKEN: 'railway-token-0000000001',
  DOMAINSCOUT_URL: 'https://domainscout.example',
  RAILWAY_SERVICE_ID: 'svc', RAILWAY_ENVIRONMENT_ID: 'env',
  GITHUB_TOKEN: 'gh-token', GITHUB_REPOSITORY: 'Oldshue/DomainScout',
};

function body(verdict, { checks = [], waveRunning = null } = {}) {
  return { schema: 'domainscout.sale-watch-freshness/v1', verdict, reasons: checks.filter(c => c.status !== 'ok').map(c => `${c.name}: ${c.detail}`), checks, waveRunning };
}
const STALE_WAVE = body('stale', { checks: [{ name: 'wave', status: 'stale', detail: 'last clean wave finished 300 min ago' }] });
const CURRENT = body('current', { checks: [{ name: 'wave', status: 'ok', detail: 'clean wave 10 min ago' }] });

// freshness: array of bodies (or 'down', or { http, raw } for a non-contract
// reply; raw undefined = a non-JSON body), consumed in order; the last repeats.
function harness({ freshness, waveStatus = 202, openIssue = null, restartAfter = null, restartError = null, health = null }) {
  let t = T0;
  let seq = [...freshness];
  const calls = { freshness: 0, wave: 0, restart: 0 };
  const extra = { health: 0, restartAt: null };
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith(w.HEALTH_ROUTE)) {
      extra.health += 1;
      const h = health ? health(t, extra.restartAt) : { status: 200, body: { ok: true, uptimeSeconds: 99999 } };
      if (h === 'down') throw new Error('connect ECONNREFUSED');
      return { status: h.status, json: async () => h.body };
    }
    if (url.endsWith(w.WAVE_ROUTE)) {
      assert.equal(opts.method, 'POST');
      calls.wave += 1;
      return { status: waveStatus, json: async () => (waveStatus === 202 ? { started: true } : { started: false, reason: 'running' }) };
    }
    assert.ok(url.startsWith('https://domainscout.example' + w.FRESHNESS_ROUTE), url);
    assert.equal(opts.headers['x-domainscout-token'], ENV.DOMAINSCOUT_AGENT_TOKEN);
    calls.freshness += 1;
    const next = seq.length > 1 ? seq.shift() : seq[0];
    if (next === 'down') throw new Error('connect ECONNREFUSED');
    if (next && next.http) return { status: next.http, json: async () => { if (next.raw === undefined) throw new SyntaxError('Unexpected token <'); return next.raw; } };
    return { status: next.verdict === 'stale' && next.http503 ? 503 : 200, json: async () => next };
  };
  const railway = {
    restart: async () => {
      calls.restart += 1;
      extra.restartAt = t;
      if (restartAfter) { seq.length = 0; seq.push(...restartAfter); }
      if (restartError) throw restartError;
      return { deploymentId: 'dep-1' };
    },
  };
  const gh = {
    open: openIssue, events: [],
    async findOpenIssue() { return this.open; },
    async createIssue(title, text) { this.events.push(['create', title, text]); this.open = { number: 41 }; return { number: 41 }; },
    async updateIssue(n, text) { this.events.push(['update', n, text]); },
    async comment(n, text) { this.events.push(['comment', n, text]); },
    async closeIssue(n) { this.events.push(['close', n]); this.open = null; },
  };
  const errors = [];
  const run = state => w.runWatchdog({ env: ENV, fetchImpl, railway, github: gh, state, now: () => t, sleep: async ms => { t += ms; }, log: { log() {}, error(m) { errors.push(m); } } });
  return { run, calls, extra, errors, gh, fetchImpl, railway, advance: ms => { t += ms; }, now: () => t, setFreshness: list => { seq = [...list]; } };
}

test('a missing secret fails loudly (exit 2, summary says unknown), never a pass', async () => {
  for (const name of w.REQUIRED_SECRETS) {
    const env = { ...ENV, [name]: '' };
    assert.throws(() => w.checkConfig(env), err => err instanceof w.WatchdogConfigError && err.message.includes(name) && !err.message.includes(ENV[name] || '\u0000'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-watchdog-'));
    const summary = path.join(dir, 'summary.md');
    const code = await w.main({ ...env, GITHUB_STEP_SUMMARY: summary, WATCHDOG_STATE_PATH: path.join(dir, 'state.json') });
    assert.equal(code, 2);
    assert.match(fs.readFileSync(summary, 'utf8'), /freshness: `unknown`[\s\S]*missing required secret/);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => w.checkConfig({ ...ENV, DOMAINSCOUT_URL: 'http://plain.example' }), /https/);
});

test('current: no repair, exit 0, verdict in the summary', async () => {
  const h = harness({ freshness: [CURRENT] });
  const r = await h.run(null);
  assert.equal(r.exitCode, 0);
  assert.equal(r.verdict, 'current');
  assert.deepEqual(h.calls, { freshness: 1, wave: 0, restart: 0 });
  assert.match(r.summary, /^## Sale Watch freshness: `current`/);
  assert.equal(r.issue, null);
});

test('step 1: stale requests a wave; when the wave restores current there is no restart', async () => {
  const h = harness({ freshness: [STALE_WAVE, STALE_WAVE, CURRENT] });
  const r = await h.run(null);
  assert.equal(h.calls.wave, 1);
  assert.equal(h.calls.restart, 0);
  assert.equal(r.verdict, 'current');
  assert.equal(r.exitCode, 0);
  assert.equal(r.state.failingSince, null);
  assert.equal(r.state.waveRequestedSince, null);
});

test('step 2: waves still stale 75 min after the first request escalate to a Railway restart, even though later runs re-requested waves', async () => {
  const h = harness({ freshness: [STALE_WAVE], restartAfter: [CURRENT] });
  let state = null;
  // Runs every 15 minutes; each one re-requests a wave once the 30 min cooldown passes.
  for (let i = 0; i < 6; i += 1) {
    const r = await h.run(state);
    state = r.state;
    if (h.calls.restart) break;
    assert.equal(r.exitCode, 1);
    h.advance(15 * 60000);
  }
  assert.equal(h.calls.restart, 1, 'restarted once');
  assert.ok(h.calls.wave >= 2, 'waves were requested first');
  assert.equal(state.restarts.length, 1);
  assert.equal(state.lastVerdict, 'current');
});

test('an unreachable route: one blip never restarts, an outage that lasts the whole bounded wait is restarted by the same run', async () => {
  const blip = harness({ freshness: ['down', CURRENT] });
  const b = await blip.run(null);
  assert.equal(blip.calls.restart, 0, 'one failed read followed by an answer is not an outage');
  assert.equal(b.verdict, 'current');
  assert.equal(b.state.unreachableSince, null);
  const h = harness({ freshness: ['down'], restartAfter: [CURRENT] });
  const first = await h.run(null);
  assert.ok(h.calls.freshness >= w.OBSERVE_ATTEMPTS + w.UNREACHABLE_WAIT_MS / w.POLL_INTERVAL_MS, 'retried, then asked for the bounded wait, before declaring it unreachable');
  assert.equal(h.calls.restart, 1, 'the run that saw the outage restarts it; it does not wait for the next scheduled run');
  assert.equal(first.verdict, 'current');
  assert.equal(first.exitCode, 0);
});

test('the restart bound: a site that is down is restarted past the daily cap after a short cooldown; a stale site keeps the cooldown and the cap', async () => {
  // Down, three restarts in 24 h, the newest 30 min ago: restarted anyway.
  const down = harness({ freshness: ['down'], restartAfter: [CURRENT] });
  const d = await down.run({ schema: w.STATE_SCHEMA, failingSince: iso(T0 - 60 * 60000), unreachableSince: iso(T0 - 60 * 60000), restarts: [iso(T0 - 20 * 3600000), iso(T0 - 12 * 3600000), iso(T0 - 30 * 60000)] });
  assert.equal(down.calls.restart, 1, 'a site that answers nothing is never left down behind the daily cap');
  assert.equal(d.verdict, 'current');
  // Down, restarted 3 min ago: the boot gets its time.
  const boot = harness({ freshness: ['down'] });
  const b = await boot.run({ schema: w.STATE_SCHEMA, failingSince: iso(T0 - 60 * 60000), unreachableSince: iso(T0 - 60 * 60000), restarts: [iso(T0 - 3 * 60000)] });
  assert.equal(boot.calls.restart, 0);
  assert.ok(b.actions.some(a => /cooldown 12 min while down/.test(a)), b.actions.join('|'));
  // Answering but stale: the two-hour cooldown and the daily cap still hold.
  const unreachable = { kind: 'unreachable' }, stale = { kind: 'answered' };
  const three = w.normalizeState({ schema: w.STATE_SCHEMA, restarts: [iso(T0 - 20 * 3600000), iso(T0 - 12 * 3600000), iso(T0 - 4 * 3600000)] });
  assert.match(w.restartBudget(three, T0, stale).reason, /3 restarts in 24 h \(cap 3\)/);
  assert.equal(w.restartBudget(three, T0, unreachable).allowed, true);
  assert.match(w.restartBudget(w.normalizeState({ schema: w.STATE_SCHEMA, restarts: [iso(T0 - 30 * 60000)] }), T0, stale).reason, /cooldown 120 min/);
  // Restarts older than 24 h fall out of the budget.
  assert.equal(w.restartBudget(w.normalizeState({ schema: w.STATE_SCHEMA, restarts: [iso(T0 - 25 * 3600000)] }), T0).allowed, true);
});

test('a healthy long pass is never restarted and gets no overlapping wave request; a stuck heartbeat is restarted', async () => {
  const longPass = body('stale', { checks: [{ name: 'wave', status: 'stale', detail: 'last clean wave finished 130 min ago' }], waveRunning: { healthy: true, stage: 'probe', startedAt: iso(T0 - 50 * 60000), lastHeartbeatAt: iso(T0 - 5000) } });
  const h = harness({ freshness: [longPass] });
  const r = await h.run({ schema: w.STATE_SCHEMA, failingSince: iso(T0 - 3 * 3600000), waveRequestedSince: iso(T0 - 3 * 3600000), lastWaveRequestAt: iso(T0 - 3 * 3600000) });
  assert.equal(h.calls.restart, 0);
  assert.equal(h.calls.wave, 0);
  assert.ok(r.actions.some(a => /healthy long pass/.test(a)));
  const stuck = body('stale', { checks: [{ name: 'wave-heartbeat', status: 'stale', detail: 'running wave silent for 600 s in probe' }], waveRunning: { healthy: false, stage: 'probe' } });
  const s = harness({ freshness: [stuck], waveStatus: 409, restartAfter: [CURRENT] });
  const rs = await s.run(null);
  assert.equal(s.calls.restart, 1, 'a stuck wave is restarted');
  assert.equal(rs.verdict, 'current');
});

test('degraded with a healthy pass in flight passes the run inside the repair bound, then fails and opens the issue; stale with a healthy pass fails as before', async () => {
  const running = { healthy: true, stage: 'searchIndex', startedAt: iso(T0 - 8 * 60000), lastHeartbeatAt: iso(T0 - 5000) };
  const check = { name: 'seller-backlog', status: 'degraded', detail: '3 unchecked seller departures, oldest 121 min (2026-11-07)' };
  const degradedPass = body('degraded', { checks: [check], waveRunning: running });
  const lines = [];
  const h = harness({ freshness: [degradedPass] });
  const runWith = state => w.runWatchdog({ env: ENV, fetchImpl: h.fetchImpl, railway: h.railway, github: h.gh, state, now: h.now, sleep: async ms => h.advance(ms), log: { log: m => lines.push(m), error() {} } });

  // Under the bound: exit 0, no wave request, no restart, no issue, and the log line names the failing check.
  const first = await runWith(null);
  assert.equal(first.exitCode, 0, 'a degraded verdict with a healthy pass in flight passes inside the bound');
  assert.equal(first.verdict, 'degraded');
  assert.equal(first.issue, null);
  assert.equal(first.state.lastFailedRunAt, null, 'a passing run is not recorded as a failed one');
  assert.ok(first.state.failingSince, 'the episode still counts from its first not-current observation');
  assert.ok(first.actions.some(a => /healthy pass in flight.*this run passes/.test(a)));
  assert.match(lines[0], /verdict degraded .*seller-backlog: 3 unchecked seller departures/);
  h.advance(w.ISSUE_AFTER_FAILING_MS - 60000);
  const still = await runWith(first.state);
  assert.equal(still.exitCode, 0, 'still inside the bound');
  assert.equal(still.issue, null);

  // Over the bound: exit 1 and the issue opens, exactly as for any other degraded verdict.
  h.advance(60000);
  const late = await runWith(still.state);
  assert.equal(late.exitCode, 1, 'past the bound the run fails even though the pass is healthy');
  assert.equal(late.issue.action, 'opened');
  assert.match(h.gh.events.find(e => e[0] === 'create')[2], /seller-backlog/);
  assert.ok(!late.actions.some(a => /this run passes/.test(a)));
  assert.equal(h.calls.wave, 0);
  assert.equal(h.calls.restart, 0);

  // Degraded with no pass running is not covered: it requests a wave and fails as before.
  const idle = harness({ freshness: [body('degraded', { checks: [check] })], waveStatus: 409 });
  const idleRun = await idle.run(null);
  assert.equal(idleRun.exitCode, 1);
  assert.equal(idle.calls.wave, 1);

  // The wave this run requested is itself a healthy pass once it is under way: same rule, same bound.
  const asked = harness({ freshness: [body('degraded', { checks: [check] }), degradedPass] });
  const askedRun = await asked.run(null);
  assert.equal(asked.calls.wave, 1);
  assert.equal(askedRun.exitCode, 0);
  assert.equal(asked.calls.restart, 0);

  // Stale with a healthy pass: unchanged (fails from the first run, no wave request, no restart).
  const stalePass = body('stale', { checks: [{ name: 'wave', status: 'stale', detail: 'last clean wave finished 130 min ago' }], waveRunning: running });
  const s = harness({ freshness: [stalePass] });
  const staleRun = await s.run(null);
  assert.equal(staleRun.exitCode, 1, 'a stale verdict fails the run with or without a healthy pass');
  assert.equal(staleRun.issue, null);
  assert.ok(staleRun.state.lastFailedRunAt);
  assert.equal(s.calls.wave, 0);
  assert.equal(s.calls.restart, 0);
  assert.ok(!staleRun.actions.some(a => /this run passes/.test(a)));
});

test('issue: opened once not current past the bound, updated while failing, closed automatically on recovery', async () => {
  const degraded = body('degraded', { checks: [{ name: 'assessment-version', status: 'degraded', detail: 'stored assessments on v15, current v16' }] });
  const h = harness({ freshness: [degraded], waveStatus: 409 });
  const early = await h.run(null);
  assert.equal(early.issue, null, 'no issue before the repair bound');
  h.advance(w.ISSUE_AFTER_FAILING_MS);
  const opened = await h.run(early.state);
  assert.equal(opened.issue.action, 'opened');
  const created = h.gh.events.find(e => e[0] === 'create');
  assert.equal(created[1], w.ISSUE_TITLE);
  assert.match(created[2], /assessment-version/);
  h.advance(15 * 60000);
  const updated = await h.run(opened.state);
  assert.equal(updated.issue.action, 'updated');
  const rec = harness({ freshness: [CURRENT], openIssue: { number: 41 } });
  const closed = await rec.run(updated.state);
  assert.equal(closed.issue.action, 'closed');
  assert.deepEqual(rec.gh.events.map(e => e[0]), ['comment', 'close']);
  assert.equal(closed.state.failingSince, null);
});

test('a rejected agent token is reported and escalated, never restarted', async () => {
  const h = harness({ freshness: [CURRENT] });
  const r = await w.runWatchdog({
    env: ENV, railway: { restart: async () => { throw new Error('must not restart'); } }, github: h.gh,
    fetchImpl: async () => ({ status: 401, json: async () => ({ error: 'Unauthorized' }) }),
    now: () => T0, sleep: async () => {}, log: { log() {} },
  });
  assert.equal(r.exitCode, 1);
  assert.equal(r.issue.action, 'opened');
});

test('a reachable site whose route answers 404 has no freshness contract: reported loudly, never restarted, even past the window', async () => {
  const NOT_FOUND = { http: 404, raw: { error: 'not_found', path: w.FRESHNESS_ROUTE } };
  const h = harness({ freshness: [NOT_FOUND], restartAfter: [CURRENT] });
  let state = null;
  for (let i = 0; i < 4; i += 1) { // 45+ minutes of 404s
    const r = await h.run(state);
    state = r.state;
    assert.equal(r.verdict, 'no-contract');
    assert.equal(r.exitCode, 1);
    assert.ok(r.actions.some(a => /NO FRESHNESS CONTRACT \(not restarting\)/.test(a) && /HTTP 404/.test(a)), r.actions.join('|'));
    assert.equal(r.state.unreachableSince, null);
    assert.ok(r.issue && ['opened', 'updated'].includes(r.issue.action), 'issue opened/updated loudly');
    h.advance(15 * 60000);
  }
  assert.equal(h.calls.restart, 0, 'never restarted');
  assert.equal(h.calls.wave, 0, 'no wave request either');
  assert.equal(h.calls.freshness, 4, 'a definite answer is not retried');
  assert.ok(h.errors.some(m => /::error::/.test(m) && /no freshness contract/.test(m)));
  // A 200 SPA shell (non-JSON) and off-contract JSON are no-contract too.
  for (const reply of [{ http: 200 }, { http: 200, raw: { ok: true } }, { http: 410, raw: null }]) {
    const s = harness({ freshness: [reply] });
    const r = await s.run({ schema: w.STATE_SCHEMA, failingSince: iso(T0 - 3600000), unreachableSince: iso(T0 - 3600000) });
    assert.equal(r.verdict, 'no-contract', JSON.stringify(reply));
    assert.equal(s.calls.restart, 0);
    assert.equal(r.state.unreachableSince, null, 'a reachable reply resets the unreachable window');
  }
});

test('5xx without the contract is unreachable: a sustained 5xx is restarted; a reachable reply resets the window', async () => {
  const BAD_GATEWAY = { http: 502, raw: { status: 'error', message: 'Application failed to respond' } };
  // A 404 after an unreachable reading: the site is reachable, the window resets, nothing restarts.
  const r = harness({ freshness: [{ http: 404, raw: { error: 'not_found' } }] });
  const mid = await r.run({ schema: w.STATE_SCHEMA, failingSince: iso(T0 - 3 * 60000), unreachableSince: iso(T0 - 3 * 60000) });
  assert.equal(mid.state.unreachableSince, null);
  assert.equal(r.calls.restart, 0);
  const h = harness({ freshness: [BAD_GATEWAY], restartAfter: [CURRENT] });
  const sustained = await h.run(null);
  assert.ok(h.calls.freshness >= w.OBSERVE_ATTEMPTS + w.UNREACHABLE_WAIT_MS / w.POLL_INTERVAL_MS, '5xx is retried like a connection failure');
  assert.equal(h.calls.restart, 1, 'sustained 5xx restarts');
  assert.equal(sustained.verdict, 'current');
  assert.equal(sustained.state.lastRestart.confirmed, true);
});

test('a restart call that times out counts against the budget, is reported unconfirmed, and is confirmed from /api/health uptime', async () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const unreachable = { schema: w.STATE_SCHEMA, failingSince: iso(T0 - 3600000), unreachableSince: iso(T0 - 3600000) };
  // Fresh process: uptime counts from the restart request.
  const ok = harness({
    freshness: ['down'], restartAfter: [CURRENT], restartError: timeout,
    health: (t, at) => ({ status: 200, body: { ok: true, uptimeSeconds: Math.floor((t - at) / 1000) } }),
  });
  const r = await ok.run(unreachable);
  assert.equal(ok.calls.restart, 1);
  assert.equal(r.state.restarts.length, 1, 'counted against the budget');
  assert.ok(r.actions.some(a => /restart unconfirmed/.test(a)), r.actions.join('|'));
  assert.ok(r.actions.some(a => /restart confirmed: \/api\/health uptime/.test(a)), r.actions.join('|'));
  assert.ok(!r.actions.some(a => /restart failed/.test(a)), 'never logged as failed');
  assert.equal(r.state.lastRestart.confirmed, true);
  assert.equal(r.verdict, 'current');
  assert.ok(ok.extra.health >= 1);
  // The budget it spent blocks an immediate second restart.
  assert.equal(w.restartBudget(r.state, ok.now()).allowed, false);

  // Old process still serving: the restart stays unconfirmed and escalates.
  const stale = harness({ freshness: ['down'], restartError: timeout, health: () => ({ status: 200, body: { ok: true, uptimeSeconds: 99999 } }) });
  const s = await stale.run(unreachable);
  assert.equal(s.state.restarts.length, 1, 'still counted');
  assert.equal(s.state.lastRestart.confirmed, false);
  assert.ok(s.actions.some(a => /restart still unconfirmed: no fresh process/.test(a)), s.actions.join('|'));
  assert.equal(s.issue.action, 'opened');
  assert.match(stale.gh.events[0][2], /UNCONFIRMED/);

  // A definite failure (restart never sent) does not spend budget.
  const definite = Object.assign(new Error('Railway API HTTP 401'), { unconfirmed: false });
  const d = harness({ freshness: ['down'], restartError: definite });
  const rd = await d.run(unreachable);
  assert.equal(rd.state.restarts.length, 0);
  assert.ok(rd.actions.some(a => /restart failed: Railway API HTTP 401/.test(a)));
});

test('railwayClient marks a timed-out deploymentRestart unconfirmed and a failed lookup definite', async () => {
  const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) return { ok: true, status: 200, json: async () => ({ data: { deployments: { edges: [{ node: { id: 'dep-9', status: 'SUCCESS' } }] } } }) };
    throw timeout();
  };
  const client = w.railwayClient({ token: 't', serviceId: 's', environmentId: 'e', fetchImpl });
  await assert.rejects(client.restart(), err => err.unconfirmed === true && err.deploymentId === 'dep-9' && w.isRestartUnconfirmed(err));
  const lookupFails = w.railwayClient({ token: 't', serviceId: 's', environmentId: 'e', fetchImpl: async () => { throw timeout(); } });
  await assert.rejects(lookupFails.restart(), err => err.unconfirmed === false && !w.isRestartUnconfirmed(err));
});

test('a boot-time schema migration still running is reported pending: no wave request, no restart, even past the window', async () => {
  const PENDING = { ...body('stale'), http503: true, error: 'Sale Watch schema migration pending', migrationPending: { status: 'running', startedAt: iso(T0 - 3600000), attempts: 1, error: null } };
  const h = harness({ freshness: [PENDING], restartAfter: [CURRENT] });
  let state = { schema: w.STATE_SCHEMA, failingSince: iso(T0 - 3 * 3600000), unreachableSince: null };
  for (let i = 0; i < 3; i += 1) {
    const r = await h.run(state);
    state = r.state;
    assert.equal(r.verdict, 'stale');
    assert.ok(r.actions.some(a => /schema migration pending/.test(a) && /no restart/.test(a)), r.actions.join('|'));
    assert.equal(r.state.unreachableSince, null, 'a contract reply is reachable');
    h.advance(15 * 60000);
  }
  assert.equal(h.calls.restart, 0);
  assert.equal(h.calls.wave, 0);
  assert.equal(w.migrationPending({ body: PENDING }), true);
  assert.equal(w.restartReason({ kind: 'answered', verdict: 'stale', body: PENDING }, state, h.now()), null);
  // A finished (failed) migration is not pending: normal repair applies.
  assert.equal(w.migrationPending({ body: { ...PENDING, migrationPending: { status: 'failed' } } }), false);
});

// 2026-11-10: one cause the watchdog could not repair failed 100 runs (and sent
// 100 emails) in 25 hours. The open issue is the record; the run fails daily.
test('a verdict the watchdog cannot repair fails until the issue records it, then once a day, and recovery passes', async () => {
  const stuck = body('stale', { checks: [{ name: 'seller-backlog', status: 'stale', detail: '3944 unchecked seller departures' }] });
  const h = harness({ freshness: [stuck] });
  let state = null;
  const codes = [];
  const issues = [];
  for (let i = 0; i < 100; i += 1) {
    const r = await h.run(state);
    state = r.state;
    codes.push(r.exitCode);
    issues.push(r.issue ? r.issue.action : null);
    assert.equal(r.verdict, 'stale');
    h.advance(15 * 60000);
  }
  assert.equal(codes[0], 1, 'the first not-current run fails');
  const firstRecorded = issues.findIndex(a => a === 'opened' || a === 'updated');
  assert.ok(firstRecorded > 0, 'the issue opens after the repair bound');
  const firstQuiet = codes.indexOf(0);
  assert.ok(firstQuiet > firstRecorded, `runs fail until the issue is recorded and the repair window has passed: ${codes.join('')}`);
  const failed = codes.slice(firstQuiet).filter(c => c === 1).length;
  assert.ok(failed <= 2, `about one failed run a day after that, got ${failed}: ${codes.join('')}`);
  assert.ok(issues.slice(firstRecorded).every(a => a === 'opened' || a === 'updated'), 'the issue is refreshed on every run');

  h.setFreshness([CURRENT]);
  const recovered = await h.run(state);
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.issue.action, 'closed');
  assert.equal(recovered.state.lastFailedRunAt, null);
});

// 2026-11-12 21:19 UTC: a scheduled run sampled the service 40 s before a new
// deployment's process answered its first contract read and failed. A boot is
// not staleness; a boot that never finishes is.
test('a contract read still pending on a freshly booted process passes the run; an old process or a long pending episode fails it', async () => {
  const PENDING = { ...body('degraded'), pending: ['freshness-read'], readPending: { error: 'db-read-worker-timeout', at: iso(T0) } };
  assert.equal(w.bootPending({ kind: 'answered', verdict: 'degraded', body: PENDING }), true);
  assert.equal(w.bootPending({ kind: 'answered', verdict: 'stale', body: STALE_WAVE }), false, 'a verdict read from the data is never a boot');

  // Young process: passes, no wave, no restart, no issue.
  const young = harness({ freshness: [PENDING], health: () => ({ status: 200, body: { ok: true, uptimeSeconds: 126 } }) });
  let r = await young.run(null);
  assert.equal(r.exitCode, 0, r.actions.join('|'));
  assert.equal(r.verdict, 'degraded');
  assert.ok(r.actions.some(a => /^booting: process up 126 s/.test(a)), r.actions.join('|'));
  assert.deepEqual([young.calls.wave, young.calls.restart, young.gh.events.length], [0, 0, 0]);
  assert.ok(r.state.bootPendingSince);

  // The same episode still pending on the next run, 15 min later (a restart loop keeps uptime young): fails.
  young.advance(15 * 60000);
  r = await young.run(r.state);
  assert.equal(r.exitCode, 1, r.actions.join('|'));
  assert.ok(r.actions.some(a => /pending outside the boot grace/.test(a)), r.actions.join('|'));

  // The read lands during the run: the verdict from the data decides, and the episode ends.
  const lands = harness({ freshness: [PENDING, PENDING, CURRENT], health: () => ({ status: 200, body: { ok: true, uptimeSeconds: 60 } }) });
  r = await lands.run(null);
  assert.deepEqual([r.exitCode, r.verdict, r.state.bootPendingSince], [0, 'current', null]);
  const landsStale = harness({ freshness: [PENDING, STALE_WAVE], health: () => ({ status: 200, body: { ok: true, uptimeSeconds: 60 } }) });
  r = await landsStale.run(null);
  assert.deepEqual([r.exitCode, r.verdict], [1, 'stale'], 'real staleness behind a boot is not hidden');

  // A process that has been up for hours with a pending read is not booting.
  const old = harness({ freshness: [PENDING] });
  r = await old.run(null);
  assert.equal(r.exitCode, 1);
  // Health unreadable: no grace.
  const blind = harness({ freshness: [PENDING], health: () => 'down' });
  r = await blind.run(null);
  assert.equal(r.exitCode, 1);
});

// 2026-11-12 21:34 UTC: a scheduled run started during a deployment swap, saw
// the route unreachable for its three quick attempts and failed, a minute
// before the new process answered.
test('a route that does not answer during a deployment swap is asked again for a bounded time; the answer decides the run', async () => {
  const PENDING = { ...body('degraded'), pending: ['freshness-read'], readPending: { error: 'db-read-worker-timeout', at: iso(T0) } };
  const young = () => ({ status: 200, body: { ok: true, uptimeSeconds: 90 } });
  // Unreachable, then the new process boots and reads current.
  const swap = harness({ freshness: ['down', 'down', 'down', 'down', PENDING, CURRENT], health: young });
  let r = await swap.run(null);
  assert.deepEqual([r.exitCode, r.verdict, r.initialVerdict], [0, 'current', 'unreachable'], r.actions.join('|'));
  assert.ok(r.actions.some(a => /route did not answer for \d+ s, then answered/.test(a)), r.actions.join('|'));
  assert.deepEqual([swap.calls.restart, swap.calls.wave, r.state.unreachableSince, r.state.failingSince], [0, 0, null, null]);
  // Unreachable, then answering but still booting at the end of the run: passes under the boot grace.
  const slow = harness({ freshness: ['down', 'down', 'down', 'down', PENDING], health: young });
  r = await slow.run(null);
  assert.deepEqual([r.exitCode, r.verdict], [0, 'degraded'], r.actions.join('|'));
  // Unreachable, then a stale verdict read from the data: fails.
  const stale = harness({ freshness: ['down', 'down', 'down', 'down', STALE_WAVE], health: young });
  r = await stale.run(null);
  assert.deepEqual([r.exitCode, r.verdict], [1, 'stale']);
  // Still unreachable after the wait: an outage, as before.
  const out = harness({ freshness: ['down'], health: young });
  r = await out.run(null);
  assert.deepEqual([r.exitCode, r.verdict], [1, 'unreachable']);
  assert.ok(r.state.unreachableSince);
});
