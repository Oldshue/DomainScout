(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const model = { rows: [], coverage: null, loading: false };

  function query() {
    const params = new URLSearchParams({ tld: '.com', limit: '100', sortBy: el('radar-sort').value });
    const values = [
      ['q', el('radar-q').value.trim()],
      ['maxPrice', el('radar-max-price').value],
      ['minTlds', el('radar-min-tlds').value],
      ['endingWithinHours', el('radar-hours').value],
    ];
    for (const [name, value] of values) if (value !== '') params.set(name, value);
    if (el('radar-live-only').checked) params.set('onlyWithLiveSibling', '1');
    return params;
  }

  function money(value) {
    return value == null ? '—' : `$${Number(value).toLocaleString()}`;
  }

  function end(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '—';
    const hours = (date.getTime() - Date.now()) / 3600000;
    return hours > 0 && hours < 48 ? `${Math.floor(hours)}h` : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function render(data) {
    model.rows = data.candidates || [];
    model.coverage = data.coverage || null;
    const partial = data.coverage?.partial === true;
    el('radar-status').textContent = `${model.rows.length.toLocaleString()} candidates${partial ? ' · partial coverage' : ' · complete coverage'}`;
    const streams = (data.coverage?.streams || []).map(item => `${item.stream}: ${item.complete ? 'complete' : 'partial'}${item.asOf ? ` (${String(item.asOf).slice(0, 10)})` : ''}`);
    el('radar-coverage').textContent = `${streams.join(' · ')}. .xyz, .shop and .info carry zero signal weight. Counts are concrete materialized extensions; partial means stronger evidence may exist.`;
    el('radar-body').innerHTML = model.rows.map(row => {
      const domain = escapeHtml(row.domain);
      const domainCell = row.venueUrl
        ? `<a href="${escapeHtml(row.venueUrl)}" target="_blank" rel="noopener">${domain} ↗</a>`
        : domain;
      const extensions = (row.tldEvidence?.tlds || []).map(escapeHtml).join(' ');
      const high = (row.tldEvidence?.highValueTaken || []).length ? ` · high: ${row.tldEvidence.highValueTaken.map(escapeHtml).join(' ')}` : '';
      const live = (row.liveSiblingSites || []).map(site => `<a href="${escapeHtml(site.url)}" target="_blank" rel="noopener" title="${escapeHtml(site.title)}">${escapeHtml(site.domain)}</a>`).join('<br>') || '—';
      const momentum = (row.keywordMomentum || []).map(item => `${escapeHtml(item.term)} (${Number(item.names || 0).toLocaleString()})`).join('<br>') || '—';
      const components = row.signal?.components || {};
      const signalTitle = `${row.signal?.formula || ''}; breadth ${components.breadth || 0}, high-value ${components.highValue || 0}, bids ${components.bids || 0}, momentum ${components.momentum || 0}; live sibling sites are neutral`;
      return `<tr>
        <td>${domainCell}<small>${escapeHtml(row.brandProfile?.lexicalShape || '')}</small></td>
        <td>${escapeHtml(row.stream)}</td>
        <td>${money(row.currentPrice)}</td>
        <td>${row.bidCount == null ? '—' : Number(row.bidCount).toLocaleString()}</td>
        <td>${end(row.auctionEnd)}</td>
        <td title="${escapeHtml(extensions + high)}"><strong>${Number(row.tldsTaken || 0)}</strong><small>${escapeHtml((row.tldEvidence?.highValueTaken || []).join(' '))}</small></td>
        <td>${live}</td>
        <td>${momentum}</td>
        <td title="${escapeHtml(signalTitle)}"><strong>${Number(row.signal?.total || 0)}</strong><small>details</small></td>
      </tr>`;
    }).join('') || '<tr><td colspan="9" class="radar-empty">No candidate matched these bounded indexed signals.</td></tr>';
  }

  async function load() {
    if (model.loading) return;
    model.loading = true;
    el('radar-status').textContent = 'Reading current indexed lanes…';
    try {
      const response = await fetch(`/api/portfolio-radar?${query()}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
      render(data);
    } catch (error) {
      el('radar-status').textContent = `Radar unavailable: ${error.message}`;
      el('radar-body').innerHTML = '<tr><td colspan="9" class="radar-empty">The current indexed evidence could not be read.</td></tr>';
    } finally {
      model.loading = false;
    }
  }

  el('radar-form').addEventListener('submit', event => { event.preventDefault(); void load(); });
  const oldHide = app._hideAllToolPanels.bind(app);
  app._hideAllToolPanels = function radarAwareHide() { oldHide(); el('radar-panel').style.display = 'none'; };
  app._toolPanels.push('_radar');
  const oldSetStream = app.setStream.bind(app);
  app.setStream = function radarAwareSetStream(stream) {
    if (stream !== '_radar') return oldSetStream(stream);
    app.cancelDomainLoad();
    state.stream = stream;
    document.querySelectorAll('.stream-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.stream === stream));
    app._hideAllToolPanels();
    document.querySelector('.toolbar').style.display = 'none';
    document.getElementById('table-wrap').style.display = 'none';
    document.querySelector('.pagination').style.display = 'none';
    el('radar-panel').style.display = 'block';
    if (app._restoringFromUrl) return undefined;
    app.navigation?.record('?stream=_radar');
    return load();
  };

  (app._navigationViews || (app._navigationViews = {}))._radar = {
    capture: () => ({ inputs: ['radar-q', 'radar-max-price', 'radar-min-tlds', 'radar-hours', 'radar-sort', 'radar-live-only'].map(id => ({ id, value: el(id).value, checked: el(id).checked })) }),
    apply: saved => { for (const input of saved?.inputs || []) { el(input.id).value = input.value; el(input.id).checked = input.checked; } },
    restore: () => load(),
  };
})();
