// Filter bar and tool menu behaviour: the "More filters" panel, the count of
// filters in use, Clear, the phone-size Filters button, and the highlight of
// the "More" tab. Filtering itself stays in app.js; this file only reads the
// controls and never keeps a second copy of their values.
(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const bar = el('filter-bar');
  const more = el('filter-more');
  const moreButton = el('filter-more-btn');
  const toggle = el('filter-toggle');
  const MORE_STREAMS = ['_lookup', '_trending', '_zoneintel', '_tldgrowth', '_domainlab'];
  // Controls that set how the list is shown, not which names are in it.
  const NOT_FILTERS = new Set(['limit-select', 'taken-in-custom', 'taken-in-match', 'taken-in-mode', 'dnsAvailable', 'expiryToday']);

  function inUse(root) {
    let count = 0;
    root.querySelectorAll('input, select').forEach(control => {
      if (NOT_FILTERS.has(control.id)) return;
      if (control.type === 'checkbox') { if (control.checked) count += 1; }
      else if (control.tagName === 'SELECT') { if (control.value !== control.options[0].value) count += 1; }
      else if (String(control.value).trim()) count += 1;
    });
    count += root.querySelectorAll('.taken-in-pill.active').length;
    return count;
  }

  function showCount(node, count) {
    node.hidden = !count;
    node.textContent = count ? String(count) : '';
  }

  // Price, auction end and bids describe auction and marketplace listings only.
  function listingStream(stream) {
    return stream === 'all' || stream === 'marketplace' || /auction|closeout|premium/.test(stream) || stream === '_saved' || stream === '_unseen';
  }

  function refresh() {
    const folded = inUse(more);
    showCount(el('filter-more-count'), folded);
    moreButton.classList.toggle('active', folded > 0);
    const tld = document.querySelector('.tld-pill.active')?.dataset.tld || 'all';
    const total = inUse(bar) + (tld !== 'all' ? 1 : 0);
    showCount(el('filter-toggle-count'), total);
    el('filter-clear').hidden = total === 0;
    const listings = listingStream(state.stream);
    bar.querySelectorAll('[data-listings-only]').forEach(node => {
      node.classList.toggle('filter-off', !listings && inUse(node) === 0);
    });
    const group = el('more-tab');
    const inMore = MORE_STREAMS.includes(state.stream);
    group.classList.toggle('active', inMore);
    document.querySelectorAll('#more-dropdown .stream-dropdown-item').forEach(item => item.classList.toggle('active', item.dataset.stream === state.stream));
  }
  const refreshSoon = () => queueMicrotask(refresh);

  function placeMore() {
    const rect = bar.getBoundingClientRect();
    more.style.top = `${rect.bottom}px`;
    more.style.right = `${Math.max(12, window.innerWidth - rect.right + 12)}px`;
  }
  function setMore(open) {
    more.hidden = !open;
    moreButton.setAttribute('aria-expanded', String(open));
    if (open) placeMore();
  }
  moreButton.addEventListener('click', event => { event.stopPropagation(); setMore(more.hidden); });
  document.addEventListener('click', event => { if (!more.hidden && !more.contains(event.target) && !moreButton.contains(event.target)) setMore(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !more.hidden) { setMore(false); moreButton.focus(); } });
  window.addEventListener('resize', () => { if (!more.hidden) placeMore(); });

  toggle.addEventListener('click', () => {
    const open = !bar.classList.contains('filters-open');
    bar.classList.toggle('filters-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  });

  // Clear every filter and stay on the current tab.
  el('filter-clear').onclick = () => {
    bar.querySelectorAll('input, select').forEach(control => {
      if (control.id === 'limit-select') return;
      if (control.type === 'checkbox') control.checked = false;
      else if (control.tagName === 'SELECT') control.value = control.options[0].value;
      else control.value = '';
    });
    state.takenInTlds = new Set();
    state.takenInMode = 'taken';
    state.takenInMatch = 'all';
    app.syncTakenInControls();
    if (state.tld !== 'all') app.setTLD('all'); else app.applyFilters();
    refreshSoon();
  };

  bar.addEventListener('change', refreshSoon);
  bar.addEventListener('click', refreshSoon);
  for (const name of ['setStream', 'applyFilters', 'syncControlsFromState', 'syncTakenInControls', 'resetFilters', 'setTLD']) {
    const original = app[name];
    if (typeof original !== 'function') continue;
    app[name] = function filterBarAware(...args) {
      const result = original.apply(this, args);
      refreshSoon();
      if (result && typeof result.then === 'function') result.then(refresh, refresh);
      return result;
    };
  }
  refresh();
})();
