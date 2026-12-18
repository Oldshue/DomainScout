'use strict';

(() => {
  const VALID_VIEWS = ['thesis', 'emergent', 'top', 'all'];
  const trends = {
    view: 'thesis',
    days: 7,
    allDays: 30,
    scope: 'sellers',
    tld: '',
    sort: 'score',
    q: '',
    data: null,
    request: 0,
    timer: null,
  };
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const fmt = value => Number(value || 0).toLocaleString();

  function activeDays() {
    return trends.view === 'all' ? trends.allDays : trends.days;
  }

  function readUrl() {
    const p = new URLSearchParams(location.search);
    const v = p.get('view');
    if (VALID_VIEWS.includes(v)) {
      trends.view = v;
    } else if (p.get('scope') || p.get('sort')) {
      trends.view = 'all';
    } else {
      trends.view = 'thesis';
    }
    if ([7, 14, 30].includes(Number(p.get('days')))) {
      const d = Number(p.get('days'));
      if (trends.view === 'all') trends.allDays = d;
      else trends.days = d;
    }
    if (['sellers', 'built', 'all'].includes(p.get('scope'))) trends.scope = p.get('scope');
    if (/^[a-z0-9-]{2,24}$/.test(p.get('tld') || '')) trends.tld = p.get('tld');
    else trends.tld = '';
    if (['score', 'count', 'built', 'lift'].includes(p.get('sort'))) trends.sort = p.get('sort');
    trends.q = (p.get('q') || '').slice(0, 40).toLowerCase();
  }

  function syncUrl(replace = false) {
    const p = new URLSearchParams();
    p.set('stream', '_sale_trends');
    if (trends.view !== 'thesis') p.set('view', trends.view);
    if (trends.view === 'all') {
      if (trends.allDays !== 30) p.set('days', trends.allDays);
      if (trends.scope !== 'sellers') p.set('scope', trends.scope);
      if (trends.sort !== 'score') p.set('sort', trends.sort);
    } else if (trends.view === 'emergent' || trends.view === 'top') {
      if (trends.days !== 7) p.set('days', trends.days);
    }
    if (trends.tld) p.set('tld', trends.tld);
    if (trends.q) p.set('q', trends.q);
    history[replace ? 'replaceState' : 'pushState'](null, '', `/?${p}`);
  }

  function syncControls() {
    document.querySelectorAll('[data-sale-trends-view]').forEach(btn => {
      const active = btn.dataset.saleTrendsView === trends.view;
      btn.setAttribute('aria-selected', String(active));
      btn.classList.toggle('is-active', active);
    });
    const d = activeDays();
    document.querySelectorAll('[data-sale-trends-days]').forEach(button => {
      button.setAttribute('aria-pressed', String(Number(button.dataset.saleTrendsDays) === d));
    });
    document.querySelectorAll('[data-sale-trends-scope]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.saleTrendsScope === trends.scope));
    });
    const thesisForm = document.getElementById('sale-trends-thesis-form');
    if (thesisForm) thesisForm.style.display = trends.view === 'thesis' ? 'flex' : 'none';
    const daysGroup = document.getElementById('sale-trends-days-group');
    if (daysGroup) daysGroup.style.display = trends.view === 'thesis' ? 'none' : 'flex';
    const scopeGroup = document.getElementById('sale-trends-scope-group');
    if (scopeGroup) scopeGroup.style.display = trends.view === 'all' ? 'flex' : 'none';
    const sort = document.getElementById('sale-trends-sort');
    if (sort) {
      sort.style.display = trends.view === 'all' ? '' : 'none';
      sort.value = trends.sort;
    }
    const tld = document.getElementById('sale-trends-tld');
    if (tld) {
      tld.value = trends.tld;
      const firstOpt = tld.options && tld.options[0];
      if (firstOpt) firstOpt.textContent = trends.view === 'all' ? 'All TLDs' : '.com + .ai';
    }
    const q = document.getElementById('sale-trends-filter');
    if (q) {
      q.style.display = trends.view === 'thesis' ? 'none' : '';
      q.placeholder = trends.view === 'top' ? 'Filter domain, badge, or stack…' : 'Filter keywords…';
      if (q.value !== trends.q) q.value = trends.q;
    }
  }

  function lift(row) {
    if (row.isNew) return '<span class="sale-trends-lift is-new">NEW</span>';
    const pct = Math.round((Number(row.liftRatio || 0) - 1) * 100);
    return `<span class="sale-trends-lift ${pct >= 0 ? 'is-up' : 'is-down'}">${pct >= 0 ? '+' : ''}${pct}%</span>`;
  }

  function ratioBadge(ratio) {
    const r = Number(ratio || 0);
    if (r >= 9.5) return '<span class="sale-trends-lift is-new">BREAKOUT</span>';
    if (r >= 1.5) return `<span class="sale-trends-lift is-up">${r.toFixed(1)}×</span>`;
    if (r >= 0.9) return `<span class="sale-trends-lift is-flat">${r.toFixed(1)}×</span>`;
    return `<span class="sale-trends-lift is-down">${r.toFixed(1)}×</span>`;
  }

  function renderSparkline(weeks) {
    if (!Array.isArray(weeks) || !weeks.length) return '';
    const max = Math.max(1, ...weeks.map(w => Number(w.sold || 0)));
    return `<div class="sale-trends-spark" aria-label="12-week sales trend">${weeks.map((w, idx) => {
      const val = Number(w.sold || 0);
      const pct = val > 0 ? Math.max(14, Math.round((val / max) * 100)) : 5;
      const isLast = idx === weeks.length - 1;
      return `<span class="sale-trends-spark-bar${isLast ? ' is-current' : ''}${val === 0 ? ' is-zero' : ''}" style="height:${pct}%" title="Week of ${esc(w.label)}: ${fmt(val)} sold"></span>`;
    }).join('')}</div>`;
  }

  function renderExamples(examples) {
    if (!Array.isArray(examples) || !examples.length) return '<small class="sale-trends-muted">No recent .com/.ai examples</small>';
    return `<div class="sale-trends-examples">${examples.map(ex => {
      const dom = esc(ex.domain);
      const dest = ex.dest ? ` <em>${esc(ex.dest)}</em>` : '';
      const cls = ex.listingClosed ? ' is-closed' : '';
      return `<span class="sale-trends-ex${cls}"><a href="https://${dom}/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" title="${esc(ex.day)}${ex.dest ? ` · ${esc(ex.dest)}` : ''}">${dom}</a>${dest}</span>`;
    }).join('')}</div>`;
  }

  function renderThesis(host, status, data) {
    const terms = Array.isArray(data.terms) ? data.terms : [];
    const scopeLabel = data.tld && data.tld !== 'com,ai' ? `.${data.tld}` : 'all TLDs (examples .com/.ai)';
    if (status) status.textContent = `${terms.length} tracked thesis terms · ledger through ${data.latestDay || '—'} · ${scopeLabel}`;
    if (!terms.length) {
      host.innerHTML = '<div class="sale-trends-empty">Pin keywords above (like robotics, compute, agent) to track weekly velocity, supply, and STR.</div>';
      return;
    }
    host.innerHTML = terms.map(row => {
      const href = `/?stream=_salewatch&q=${encodeURIComponent(row.word)}`;
      const supplyText = Number.isFinite(row.listedSupply)
        ? `<strong>${row.annualizedStrPct != null ? `${row.annualizedStrPct}%` : '—'}</strong><span>est. STR</span><small>${fmt(row.listedSupply)} listed</small>`
        : '<strong>—</strong><span>supply</span><small>scanning…</small>';
      return `<article class="sale-trends-row sale-trends-row-thesis">
        <div class="sale-trends-keyword">
          <div class="sale-trends-kw-head">
            <a href="${href}" onclick="return app.openSaleTrendKeyword(event,'${esc(row.word)}')">${esc(row.word)}</a>
            <button type="button" class="sale-trends-untrack" title="Remove ${esc(row.word)} from My Thesis" onclick="app.removeThesisTerm('${esc(row.word)}')">×</button>
          </div>
          ${renderSparkline(row.weeks)}
          <small>12-week cadence · avg ${Number(row.priorWeeklyAvg || 0).toFixed(1)}/wk prior</small>
        </div>
        <div class="sale-trends-velocity">
          <div><strong>${fmt(row.sold7d)}</strong><span>7d</span></div>
          <div><strong>${fmt(row.sold30d)}</strong><span>30d</span></div>
          <div><strong>${fmt(row.sold90d)}</strong><span>90d</span></div>
          ${ratioBadge(row.liftRatio)}
        </div>
        <div class="sale-trends-str">${supplyText}</div>
        <div class="sale-trends-mix">${renderExamples(row.examples)}</div>
      </article>`;
    }).join('');
  }

  function renderEmergent(host, status, data) {
    let rows = Array.isArray(data.keywords) ? data.keywords : [];
    if (trends.q) rows = rows.filter(r => r.word.includes(trends.q));
    if (status) {
      status.textContent = `${rows.length} accelerating non-evergreen keywords · last ${data.recentDays || trends.days}d vs prior ${data.priorDays || trends.days * 4}d · through ${data.latestDay || '—'}`;
    }
    if (!rows.length) {
      host.innerHTML = '<div class="sale-trends-empty">No accelerating emergent keywords match this filter yet.</div>';
      return;
    }
    host.innerHTML = rows.map(row => {
      const href = `/?stream=_salewatch&q=${encodeURIComponent(row.word)}`;
      const btn = row.tracked
        ? `<button type="button" class="sale-trends-track-btn is-tracked" onclick="app.toggleEmergentTrack('${esc(row.word)}', true)">Tracked ✓</button>`
        : `<button type="button" class="sale-trends-track-btn" onclick="app.toggleEmergentTrack('${esc(row.word)}', false)">+ Track</button>`;
      return `<article class="sale-trends-row sale-trends-row-emergent">
        <div class="sale-trends-keyword">
          <div class="sale-trends-kw-head">
            <a href="${href}" onclick="return app.openSaleTrendKeyword(event,'${esc(row.word)}')">${esc(row.word)}</a>
            ${btn}
          </div>
          <small>Breakout score ${Number(row.score || 0).toFixed(1)}${row.recentLeads ? ` · ${fmt(row.recentLeads)} leads` : ''}</small>
        </div>
        <div class="sale-trends-sales">
          <strong>${fmt(row.recent)}</strong><span>sold (${data.recentDays || trends.days}d)</span>
          ${ratioBadge(row.ratio)}
          <small>${Number(row.priorPerWindow || 0).toFixed(1)}/window prior</small>
        </div>
        <div class="sale-trends-mix">${renderExamples(row.examples)}</div>
      </article>`;
    }).join('');
  }

  function renderTopSales(host, status, data) {
    let rows = Array.isArray(data.sales) ? data.sales : [];
    if (trends.q) {
      rows = rows.filter(r =>
        r.domain.includes(trends.q)
        || (r.dest && r.dest.toLowerCase().includes(trends.q))
        || (r.badges || []).some(b => b.tag.toLowerCase().includes(trends.q))
      );
    }
    if (status) {
      status.textContent = `Top ${rows.length} of ${fmt(data.examined)} ${data.tld === 'com,ai' ? '.com + .ai' : `.${data.tld}`} end-user sales · last ${data.days || trends.days}d through ${data.latestDay || '—'}`;
    }
    if (!rows.length) {
      host.innerHTML = '<div class="sale-trends-empty">No high-signal sales match this filter.</div>';
      return;
    }
    host.innerHTML = rows.map(row => {
      const dom = esc(row.domain);
      const swHref = `/?stream=_salewatch&q=${encodeURIComponent(row.domain)}`;
      const badges = (row.badges || []).map(b => `<span class="sale-badge tone-${esc(b.tone || 'neutral')}">${esc(b.tag)}</span>`).join('');
      return `<article class="sale-trends-row sale-trends-row-top">
        <div class="sale-trends-top-domain">
          <div class="sale-trends-kw-head">
            <a href="https://${dom}/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${dom}</a>
            <a class="sale-trends-evidence-link" href="${swHref}" onclick="return app.openSaleTrendKeyword(event,'${dom}')" title="Inspect in Sale Watch">Sale Watch ↗</a>
          </div>
          <small>${esc(row.day)} · ${row.length} chars${row.dest ? ` · moved to ${esc(row.dest)}` : ''}</small>
        </div>
        <div class="sale-trends-badges">${badges}</div>
        <div class="sale-trends-score"><strong>${fmt(row.score)}</strong><span>signal</span></div>
      </article>`;
    }).join('');
  }

  function renderAllTrends(host, status, data) {
    const meta = data.meta || {};
    if (status) status.textContent = `${fmt(meta.indexedRowsInWindow)} matched sales through ${meta.latestIndexedDay || '—'} · ${meta.coverage || 'partial'} ${meta.windowDays || trends.allDays}-day snapshot coverage`;
    if (!data.keywords || !data.keywords.length) {
      host.innerHTML = '<div class="sale-trends-empty">No clean indexed keywords match these controls yet.</div>';
      return;
    }
    host.innerHTML = data.keywords.map(row => {
      const href = `/?stream=_salewatch&q=${encodeURIComponent(row.keyword)}`;
      const mix = Object.entries(row.tldBreakdown || {}).filter(([, count]) => count).map(([tld, count]) => `.${esc(tld)} ${fmt(count)}`).join(' · ');
      const venues = (row.venues || []).map(item => `<span class="sale-trends-venue">${esc(item.venue || item)}${item.count ? ` ${fmt(item.count)}` : ''}</span>`).join(' ');
      const samples = (row.examples || []).map(example => `<span><a href="${esc(example.destinationUrl || `https://${example.domain}/`)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" title="${esc(example.destinationTitle || example.domain)}">${esc(example.domain)}</a>${example.venue ? ` <em>from ${esc(example.venue)}</em>` : ''}</span>`).join(' · ');
      return `<article class="sale-trends-row">
        <div class="sale-trends-keyword"><a href="${href}" onclick="return app.openSaleTrendKeyword(event,'${esc(row.keyword)}')">${esc(row.keyword)}</a><small>Trend score ${Number(row.score || 0).toFixed(1)}</small></div>
        <div class="sale-trends-sales"><strong>${fmt(row.currentCount)}</strong><span>${trends.scope === 'all' ? 'departures' : trends.scope === 'built' ? 'buyer-built' : 'end-user sales'}</span>${lift(row)}<small>${fmt(row.priorCount)} prior</small></div>
        <div class="sale-trends-built"><strong>${fmt(row.builtCount)}</strong><span>buyer-built</span><small>${fmt(row.recentHandRegCount)} recent hand-regs</small></div>
        <div class="sale-trends-mix"><span>${mix || '—'}</span><div class="sale-trends-venues">${venues || ''}</div><small>${samples || 'No destination sample yet'}</small></div>
      </article>`;
    }).join('');
  }

  function render() {
    const host = document.getElementById('sale-trends-list');
    const status = document.getElementById('sale-trends-coverage');
    if (!host) return;
    const data = trends.data;
    if (!data) { host.innerHTML = '<div class="sale-trends-empty">Loading…</div>'; return; }
    if (trends.view === 'thesis') return renderThesis(host, status, data);
    if (trends.view === 'emergent') return renderEmergent(host, status, data);
    if (trends.view === 'top') return renderTopSales(host, status, data);
    return renderAllTrends(host, status, data);
  }

  function buildEndpointUrl() {
    const p = new URLSearchParams();
    if (trends.view === 'thesis') {
      if (trends.tld) p.set('tld', trends.tld);
      return `/api/sale-watch/thesis?${p}`;
    }
    if (trends.view === 'emergent') {
      p.set('days', String(trends.days));
      p.set('limit', '40');
      if (trends.tld) p.set('tld', trends.tld);
      return `/api/sale-watch/emergent?${p}`;
    }
    if (trends.view === 'top') {
      p.set('days', String(trends.days));
      p.set('limit', '60');
      if (trends.tld) p.set('tld', trends.tld);
      return `/api/sale-watch/top-sales?${p}`;
    }
    p.set('days', String(trends.allDays));
    p.set('scope', trends.scope);
    p.set('sort', trends.sort);
    p.set('limit', '100');
    if (trends.tld) p.set('tld', trends.tld);
    if (trends.q) p.set('q', trends.q);
    return `/api/sale-watch/trends?${p}`;
  }

  async function load() {
    const generation = ++trends.request;
    const status = document.getElementById('sale-trends-coverage');
    if (status) status.textContent = 'Loading…';
    try {
      const response = await fetch(buildEndpointUrl(), { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      if (generation !== trends.request || state.stream !== '_sale_trends') return;
      trends.data = body;
      render();
    } catch (error) {
      if (generation !== trends.request) return;
      if (status) status.textContent = 'Sale Watch intelligence could not load';
      document.getElementById('sale-trends-list').innerHTML = `<div class="sale-trends-empty">${esc(error.message)}. Retry by changing a control.</div>`;
    }
  }

  Object.assign(app, {
    showSaleTrendsPanel() {
      document.querySelector('.toolbar').style.display = 'none';
      document.getElementById('table-wrap').style.display = 'none';
      document.getElementById('loading-bar').style.display = 'none';
      document.querySelector('.pagination').style.display = 'none';
      document.getElementById('filter-bar').style.display = 'none';
      document.getElementById('sale-trends-panel').style.display = 'block';
      readUrl(); syncControls(); syncUrl(true);
      document.getElementById('sale-trends-title').focus?.();
      load();
    },
    setSaleTrendsView(view) {
      if (!VALID_VIEWS.includes(view)) return;
      trends.view = view;
      trends.data = null;
      syncControls(); syncUrl(); render(); load();
    },
    setSaleTrendsDays(days) {
      const d = Number(days);
      if (trends.view === 'all') trends.allDays = d;
      else trends.days = d;
      syncControls(); syncUrl(); load();
    },
    setSaleTrendsScope(scope) { trends.scope = scope; syncControls(); syncUrl(); load(); },
    setSaleTrendsTld(tld) { trends.tld = tld; syncUrl(); load(); },
    setSaleTrendsSort(sort) { trends.sort = sort; syncUrl(); load(); },
    filterSaleTrends(value) {
      trends.q = String(value || '').trim().toLowerCase();
      clearTimeout(trends.timer);
      if (trends.view === 'emergent' || trends.view === 'top') {
        trends.timer = setTimeout(() => { syncUrl(true); render(); }, 100);
        return;
      }
      trends.timer = setTimeout(() => { syncUrl(); load(); }, 220);
    },
    async addThesisTerm(event) {
      event?.preventDefault?.();
      const input = document.getElementById('sale-trends-thesis-input');
      const word = String(input?.value || '').trim().toLowerCase();
      if (!word) return false;
      try {
        const res = await fetch('/api/sale-watch/thesis', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ word }),
        });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        if (input) input.value = '';
        load();
      } catch (err) {
        const status = document.getElementById('sale-trends-coverage');
        if (status) status.textContent = `Could not track "${word}": ${err.message}`;
      }
      return false;
    },
    async removeThesisTerm(word) {
      try {
        const res = await fetch(`/api/sale-watch/thesis/${encodeURIComponent(word)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        load();
      } catch (err) {
        const status = document.getElementById('sale-trends-coverage');
        if (status) status.textContent = `Could not remove "${word}": ${err.message}`;
      }
    },
    async toggleEmergentTrack(word, isTracked) {
      try {
        const res = isTracked
          ? await fetch(`/api/sale-watch/thesis/${encodeURIComponent(word)}`, { method: 'DELETE' })
          : await fetch('/api/sale-watch/thesis', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ word }) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (trends.data && Array.isArray(trends.data.keywords)) {
          for (const item of trends.data.keywords) {
            if (item.word === word) item.tracked = !isTracked;
          }
          render();
        }
      } catch (err) {
        const status = document.getElementById('sale-trends-coverage');
        if (status) status.textContent = `Could not update "${word}": ${err.message}`;
      }
    },
    openSaleTrendKeyword(event, keyword) {
      event?.preventDefault?.();
      const input = document.getElementById('sale-watch-search'); if (input) input.value = keyword;
      history.pushState(null, '', `/?stream=_salewatch&q=${encodeURIComponent(keyword)}`);
      this.setStream('_salewatch');
      return false;
    },
  });
})();
