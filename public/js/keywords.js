// Keywords: words, phrases and coined terms rising in newly registered names,
// and the names behind any keyword. Data: /api/keywords/* (server/emergent-keywords.js).
(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Number(n || 0).toLocaleString();
  const shortDay = day => new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

  const kw = { window: 3, scope: 'all', sites: 'any', view: 'gaining', q: '', offset: 0, rows: [], total: 0, term: '', kind: '', mode: 'word', names: [], namesTotal: 0, request: 0, retry: null };
  const PAGE = 100;
  const NAME_PAGE = 200;
  const VIEW_NOTE = {
    gaining: 'Established words and phrases running above their own normal range',
    rising: 'Words and phrases at twice their usual share or more',
    new: 'Terms with no registrations in the 28 days before',
    top: 'Most registered words and phrases',
    coined: 'Terms that are not dictionary words, registered more than usual',
  };

  function bars(series, highlight) {
    const max = Math.max(1, ...series);
    const width = 3, gap = 1, height = 22;
    const rects = series.map((value, index) => {
      const h = value ? Math.max(1.5, (value / max) * height) : 0;
      const recent = index >= series.length - highlight;
      return `<rect x="${index * (width + gap)}" y="${(height - h).toFixed(1)}" width="${width}" height="${h.toFixed(1)}" class="${recent ? 'kw-bar-recent' : 'kw-bar'}"/>`;
    }).join('');
    return `<svg class="kw-spark" viewBox="0 0 ${series.length * (width + gap)} ${height}" width="${series.length * (width + gap)}" height="${height}" aria-hidden="true">${rects}</svg>`;
  }

  // What is being counted, by the chosen extensions and the Developed sites switch.
  function sourceWords() {
    const built = kw.sites === 'built';
    if (kw.scope === 'ai') return built
      ? { eyebrow: '.ai names with a built site', names: '.ai names with a built site', foot: 'Counts .ai names whose site was seen as a built site that day: not parked, for sale, a placeholder or one of a template kit.' }
      : { eyebrow: '.ai names going live', names: '.ai names first seen live', foot: '.ai publishes no list of registrations, so this counts each .ai name the first time it is seen with a live certificate. Sites that were already live before late October can still appear until late January.' };
    if (built) return { eyebrow: 'Names with a built site', names: `names with a built site${kw.scope === 'com' ? ' in .com' : ''}`, foot: 'Counts names whose site was seen as a built site that day: not parked, for sale, a placeholder or one of a template kit.' };
    return { eyebrow: 'New registrations, every zone', names: `new names${kw.scope === 'com' ? ' in .com' : ''}`, foot: '' };
  }

  function usualLabel(row) {
    if (kw.view === 'gaining' && row.percentOver != null && !row.gainingNow && row.holding) {
      return `<span class="kw-up" title="The last 28 days against the 28 days before">holding +${row.heldPercent}% on the month before</span>`;
    }
    if (kw.view === 'gaining' && row.percentOver != null && row.gainingNow === false) {
      const sign = row.percentOver > 0 ? '+' : '';
      return `<span class="kw-flat" title="${fmt(row.shapes)} independent uses against a usual ${fmt(Math.round(row.expected))}">within its usual range · ${sign}${row.percentOver}%</span>`;
    }
    if (kw.view === 'gaining' && row.percentOver != null) {
      const over = row.percentOver >= 1000 ? `${Math.round(row.percentOver / 100 + 1)}× usual` : `+${row.percentOver}%`;
      return `<span class="kw-up" title="${fmt(row.shapes)} independent uses against a usual ${fmt(Math.round(row.expected))}">${over} · ${fmt(row.extra)} over usual</span>`;
    }
    if (row.isNew) return '<span class="kw-new">new</span>';
    if (row.timesUsual == null) return '';
    if (row.timesUsual >= 100) return '<span class="kw-up">100×+ usual</span>';
    if (row.timesUsual >= 1.05) return `<span class="kw-up">${row.timesUsual >= 10 ? Math.round(row.timesUsual) : row.timesUsual}× usual</span>`;
    return `<span class="kw-flat">${row.timesUsual}× usual</span>`;
  }

  function rowHtml(row, index) {
    const kind = row.kind === 'word' ? '' : `<span class="kw-kind">${row.kind === 'phrase' ? 'phrase' : 'coined'}</span>`;
    const examples = (row.examples || []).slice(0, 3).map(esc).join(' · ');
    return `<button class="kw-row" data-term="${esc(row.term)}" data-kind="${esc(row.kind)}">
      <span class="kw-rank">${kw.offset + index + 1}</span>
      <span class="kw-main"><span class="kw-term">${esc(row.term)}</span>${kind}<span class="kw-examples">${examples}</span></span>
      <span class="kw-trend">${bars(row.series, kw.window)}</span>
      <span class="kw-count"><strong>${fmt(row.names)}</strong> names<br>${usualLabel(row)}</span>
    </button>`;
  }

  function setActive(group, value) {
    document.querySelectorAll(`#keywords-panel [data-${group}]`).forEach(button => button.classList.toggle('active', String(button.dataset[group]) === String(value)));
  }

  async function loadList(append) {
    const request = ++kw.request;
    clearTimeout(kw.retry);
    if (!append) { kw.offset = 0; el('kw-status').textContent = 'Loading…'; }
    const params = new URLSearchParams({ window: kw.window, scope: kw.scope, sites: kw.sites, view: kw.view, limit: PAGE, offset: kw.offset });
    const words = sourceWords();
    el('kw-eyebrow').textContent = words.eyebrow;
    if (kw.q) params.set('q', kw.q);
    let data;
    try {
      const response = await fetch(`/api/keywords/emergent?${params}`);
      data = await response.json();
      if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
    } catch (error) {
      if (request !== kw.request) return;
      el('kw-status').textContent = `Could not load keywords: ${error.message}. Retrying…`;
      kw.retry = setTimeout(() => loadList(false), 8000);
      return;
    }
    if (request !== kw.request) return;
    if (data.status === 'building') {
      el('kw-status').textContent = kw.scope === 'ai' || kw.sites === 'built' ? 'Counting site records for the first time. This page fills in by itself in a few minutes.' : 'Counting the last eight weeks of registrations for the first time. This page fills in by itself in a few minutes.';
      el('kw-list').innerHTML = '';
      el('kw-more').hidden = true;
      kw.retry = setTimeout(() => loadList(false), 15000);
      return;
    }
    kw.rows = append ? kw.rows.concat(data.rows) : data.rows;
    kw.total = data.total;
    const days = data.windowDays || [];
    const range = days.length > 1 ? `${shortDay(days[0])} to ${shortDay(days.at(-1))}` : days.length ? shortDay(days[0]) : '';
    el('kw-status').innerHTML = `${esc(VIEW_NOTE[kw.view])} · ${esc(range)} · ${fmt(data.windowTotal)} ${esc(words.names)} · compared with the ${data.baselineDays} days before`;
    el('kw-foot').textContent = words.foot ? `${words.foot} Through ${shortDay(data.latestDay)}. A keyword counts only where the name uses it as a word.` : `Every name added to a zone file, through ${shortDay(data.latestDay)}. Counts leave out ${data.excludedExtensions.map(zone => '.' + zone).join(', ')}. A keyword counts only where the name uses it as a word.`;
    const html = data.rows.map(rowHtml).join('');
    if (append) el('kw-list').insertAdjacentHTML('beforeend', html); else el('kw-list').innerHTML = html;
    if (!kw.rows.length) {
      el('kw-list').innerHTML = `<div class="kw-empty">${kw.q ? `Nothing in this list matches “${esc(kw.q)}”.` : 'Nothing in this list for this window.'}</div>`;
    }
    const lookup = el('kw-lookup');
    lookup.hidden = !kw.q;
    if (kw.q) lookup.textContent = `See every new name with “${kw.q}” →`;
    el('kw-more').hidden = kw.rows.length >= kw.total;
  }

  function nameRow(name) {
    // Each extension opens that site in a new tab; the arrow opens the .com when there is one, else the first.
    const site = zone => `https://${encodeURIComponent(name.label)}.${encodeURIComponent(zone)}`;
    const extensions = name.extensions.map(zone => `<a class="kw-ext${zone === 'com' ? ' kw-ext-com' : ''}" href="${site(zone)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(name.label)}.${esc(zone)} in a new tab">.${esc(zone)}</a>`).join('');
    const main = name.extensions.includes('com') ? 'com' : name.extensions[0];
    const open = main ? `<a class="kw-name-open" href="${site(main)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(name.label)}.${esc(main)} in a new tab" aria-label="Open ${esc(name.label)}.${esc(main)} in a new tab">↗</a>` : '';
    const at = name.label.indexOf(kw.term);
    const label = at === -1 ? esc(name.label) : `${esc(name.label.slice(0, at))}<mark>${esc(kw.term)}</mark>${esc(name.label.slice(at + kw.term.length))}`;
    return `<div class="kw-name"><span class="kw-name-label">${label}${open}</span><span class="kw-name-exts">${extensions}</span><span class="kw-name-day">${esc(shortDay(name.day))}</span></div>`;
  }

  async function loadDetail(append) {
    const request = ++kw.request;
    clearTimeout(kw.retry);
    if (!append) { kw.names = []; el('kw-detail-status').textContent = 'Reading the last 30 days…'; el('kw-names').innerHTML = ''; el('kw-chart').innerHTML = ''; el('kw-names-more').hidden = true; }
    const params = new URLSearchParams({ term: kw.term, scope: kw.scope, sites: kw.sites, mode: kw.mode, days: 30, limit: NAME_PAGE, offset: kw.names.length });
    if (kw.kind && kw.mode === 'word') params.set('kind', kw.kind);
    let data;
    try {
      const response = await fetch(`/api/keywords/names?${params}`);
      data = await response.json();
      if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
    } catch (error) {
      if (request !== kw.request) return;
      el('kw-detail-status').textContent = `Could not read names: ${error.message}`;
      return;
    }
    if (request !== kw.request) return;
    kw.names = kw.names.concat(data.names);
    kw.namesTotal = data.listed;
    const how = kw.mode === 'contains' ? `containing “${esc(kw.term)}” anywhere` : `using “${esc(kw.term)}” as a word`;
    el('kw-detail-status').innerHTML = `<strong>${fmt(data.total)}</strong> ${esc(sourceWords().names)} ${how}, ${esc(shortDay(data.oldestDay))} to ${esc(shortDay(data.latestDay))}`;
    if (!append) {
      const max = Math.max(1, ...data.days.map(day => day.names));
      el('kw-chart').innerHTML = data.days.map(day => `<div class="kw-chart-col" title="${esc(shortDay(day.day))}: ${fmt(day.names)}"><span class="kw-chart-n">${day.names ? fmt(day.names) : ''}</span><i style="height:${Math.max(day.names ? 2 : 0, (day.names / max) * 100).toFixed(1)}%"></i><b>${esc(shortDay(day.day).replace(/^\D+/, ''))}</b></div>`).join('');
    }
    el('kw-names').insertAdjacentHTML('beforeend', data.names.map(nameRow).join(''));
    if (!kw.names.length) el('kw-names').innerHTML = `<div class="kw-empty">No new names ${kw.mode === 'contains' ? 'contain' : 'use'} “${esc(kw.term)}” in this period.${kw.mode === 'word' ? ' Try “Anywhere in the name”.' : ''}</div>`;
    el('kw-names-more').hidden = kw.names.length >= kw.namesTotal;
    el('kw-names-cap').hidden = !(data.truncated && kw.names.length >= kw.namesTotal);
  }

  function showList() {
    kw.term = '';
    el('kw-detail').hidden = true;
    el('kw-browse').hidden = false;
  }

  function openTerm(term, kind) {
    kw.term = term;
    kw.kind = kind || '';
    kw.mode = 'word';
    setActive('mode', 'word');
    el('kw-detail-title').textContent = term;
    el('kw-browse').hidden = true;
    el('kw-detail').hidden = false;
    el('keywords-panel').scrollTop = 0;
    app.navigation?.record();
    return loadDetail(false);
  }

  function cleanQuery(value) { return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''); }

  function wire() {
    const panel = el('keywords-panel');
    panel.addEventListener('click', event => {
      const target = event.target.closest('button');
      if (!target) return;
      if (target.id === 'kw-sites') { kw.sites = kw.sites === 'built' ? 'any' : 'built'; target.classList.toggle('active', kw.sites === 'built'); target.setAttribute('aria-pressed', String(kw.sites === 'built')); if (kw.term) loadDetail(false); else loadList(false); }
      else if (target.dataset.window) { kw.window = Number(target.dataset.window); setActive('window', kw.window); loadList(false); }
      else if (target.dataset.scope) { kw.scope = target.dataset.scope; setActive('scope', kw.scope); if (kw.term) loadDetail(false); else loadList(false); }
      else if (target.dataset.view) { kw.view = target.dataset.view; setActive('view', kw.view); loadList(false); }
      else if (target.dataset.mode) { kw.mode = target.dataset.mode; setActive('mode', kw.mode); loadDetail(false); }
      else if (target.classList.contains('kw-row')) openTerm(target.dataset.term, target.dataset.kind);
      else if (target.id === 'kw-more') { kw.offset = kw.rows.length; loadList(true); }
      else if (target.id === 'kw-names-more') loadDetail(true);
      else if (target.id === 'kw-back') { showList(); app.navigation?.record(); loadList(false); }
      else if (target.id === 'kw-lookup') openTerm(kw.q, '');
      else if (target.id === 'kw-research') { const term = kw.term; app.setStream('_research'); el('research-prefix').value = term; app.setResearchMode('prefix'); app.runResearch(); }
    });
    let typing = null;
    el('kw-search').addEventListener('input', event => {
      kw.q = cleanQuery(event.target.value);
      clearTimeout(typing);
      typing = setTimeout(() => { if (!kw.term) loadList(false); }, 180);
    });
    el('kw-search').addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      kw.q = cleanQuery(event.target.value);
      if (kw.q.length >= 2) openTerm(kw.q, '');
    });
  }

  const oldHide = app._hideAllToolPanels.bind(app);
  app._hideAllToolPanels = function keywordsAwareHide() { oldHide(); el('keywords-panel').style.display = 'none'; };
  app._toolPanels.push('_keywords');
  const oldSetStream = app.setStream.bind(app);
  app.setStream = function keywordsAwareSetStream(stream) {
    if (stream !== '_keywords') { clearTimeout(kw.retry); return oldSetStream(stream); }
    state.stream = stream;
    document.querySelectorAll('.stream-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.stream === stream));
    app._hideAllToolPanels();
    document.querySelector('.toolbar').style.display = 'none';
    document.getElementById('table-wrap').style.display = 'none';
    document.querySelector('.pagination').style.display = 'none';
    el('keywords-panel').style.display = 'block';
    if (app._restoringFromUrl) return undefined;
    app.navigation?.record();
    return kw.term ? loadDetail(false) : loadList(false);
  };

  (app._navigationViews || (app._navigationViews = {}))._keywords = {
    capture: () => ({ window: kw.window, scope: kw.scope, view: kw.view, q: kw.q, term: kw.term, kind: kw.kind, mode: kw.mode }),
    apply: saved => {
      if (!saved) return;
      Object.assign(kw, saved);
      el('kw-search').value = kw.q || '';
      for (const group of ['window', 'scope', 'view', 'mode']) setActive(group, kw[group]);
    },
    restore: async saved => {
      if (saved?.term) { el('kw-detail-title').textContent = kw.term; el('kw-browse').hidden = true; el('kw-detail').hidden = false; await loadDetail(false); }
      else { showList(); await loadList(false); }
    },
  };

  wire();
})();
