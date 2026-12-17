'use strict';

(() => {
  const trends = { days: 30, scope: 'sellers', tld: '', sort: 'score', q: '', data: null, request: 0, timer: null };
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const fmt = value => Number(value || 0).toLocaleString();

  function readUrl() {
    const p = new URLSearchParams(location.search);
    if ([7, 14, 30].includes(Number(p.get('days')))) trends.days = Number(p.get('days'));
    if (['sellers', 'built', 'all'].includes(p.get('scope'))) trends.scope = p.get('scope');
    if (/^[a-z0-9-]{2,24}$/.test(p.get('tld') || '')) trends.tld = p.get('tld');
    if (['score', 'count', 'built', 'lift'].includes(p.get('sort'))) trends.sort = p.get('sort');
    trends.q = (p.get('q') || '').slice(0, 40).toLowerCase();
  }

  function syncUrl(replace = false) {
    const p = new URLSearchParams();
    p.set('stream', '_sale_trends');
    if (trends.days !== 30) p.set('days', trends.days);
    if (trends.scope !== 'sellers') p.set('scope', trends.scope);
    if (trends.tld) p.set('tld', trends.tld);
    if (trends.sort !== 'score') p.set('sort', trends.sort);
    if (trends.q) p.set('q', trends.q);
    history[replace ? 'replaceState' : 'pushState'](null, '', `/?${p}`);
  }

  function syncControls() {
    document.querySelectorAll('[data-sale-trends-days]').forEach(button => button.setAttribute('aria-pressed', String(Number(button.dataset.saleTrendsDays) === trends.days)));
    document.querySelectorAll('[data-sale-trends-scope]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.saleTrendsScope === trends.scope)));
    const tld = document.getElementById('sale-trends-tld'); if (tld) tld.value = trends.tld;
    const sort = document.getElementById('sale-trends-sort'); if (sort) sort.value = trends.sort;
    const q = document.getElementById('sale-trends-filter'); if (q && q.value !== trends.q) q.value = trends.q;
  }

  function lift(row) {
    if (row.isNew) return '<span class="sale-trends-lift is-new">NEW</span>';
    const pct = Math.round((Number(row.liftRatio || 0) - 1) * 100);
    return `<span class="sale-trends-lift ${pct >= 0 ? 'is-up' : 'is-down'}">${pct >= 0 ? '+' : ''}${pct}%</span>`;
  }

  function render() {
    const host = document.getElementById('sale-trends-list');
    const status = document.getElementById('sale-trends-coverage');
    if (!host) return;
    const data = trends.data;
    if (!data) { host.innerHTML = '<div class="sale-trends-empty">Loading trends…</div>'; return; }
    const meta = data.meta || {};
    if (status) status.textContent = `${fmt(meta.indexedRowsInWindow)} matched sales through ${meta.latestIndexedDay || '—'} · ${meta.coverage || 'partial'} ${meta.windowDays || trends.days}-day snapshot coverage`;
    if (!data.keywords.length) { host.innerHTML = '<div class="sale-trends-empty">No clean indexed keywords match these controls yet.</div>'; return; }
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

  async function load() {
    const generation = ++trends.request;
    const status = document.getElementById('sale-trends-coverage');
    if (status) status.textContent = 'Loading indexed trends…';
    const p = new URLSearchParams({ days: trends.days, scope: trends.scope, sort: trends.sort, limit: '100' });
    if (trends.tld) p.set('tld', trends.tld);
    if (trends.q) p.set('q', trends.q);
    try {
      const response = await fetch(`/api/sale-watch/trends?${p}`, { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      if (generation !== trends.request || state.stream !== '_sale_trends') return;
      trends.data = body;
      render();
    } catch (error) {
      if (generation !== trends.request) return;
      if (status) status.textContent = 'Trends could not load';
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
    setSaleTrendsDays(days) { trends.days = Number(days); syncControls(); syncUrl(); load(); },
    setSaleTrendsScope(scope) { trends.scope = scope; syncControls(); syncUrl(); load(); },
    setSaleTrendsTld(tld) { trends.tld = tld; syncUrl(); load(); },
    setSaleTrendsSort(sort) { trends.sort = sort; syncUrl(); load(); },
    filterSaleTrends(value) { trends.q = String(value || '').trim().toLowerCase(); clearTimeout(trends.timer); trends.timer = setTimeout(() => { syncUrl(); load(); }, 220); },
    openSaleTrendKeyword(event, keyword) {
      event?.preventDefault?.();
      const input = document.getElementById('sale-watch-search'); if (input) input.value = keyword;
      history.pushState(null, '', `/?stream=_salewatch&q=${encodeURIComponent(keyword)}`);
      this.setStream('_salewatch');
      return false;
    },
  });
})();
