/* Frozen table headers (Mike, 2026-12-28): when a data table's header row
 * scrolls up under the nav, a copy of it pins just below the nav so the
 * column names stay visible further down the table.
 *
 * Why a copy and not `position: sticky` on <th>: every data table sits in an
 * `overflow-x: auto` wrapper (wide metric columns scroll sideways), and a
 * sticky cell sticks to its nearest scroll container — the wrapper, which
 * never scrolls vertically — so it never sticks to the page.
 *
 * The copy:
 *  - mirrors the real column widths and the wrapper's sideways scroll (its own
 *    overflow box synced by scrollLeft, so the phone layout's pinned first
 *    column still pins);
 *  - forwards clicks to the matching real header cell (sorting, select-all…);
 *  - rebuilds when the real header changes (sort arrows, re-rendered heads);
 *  - is screen-only (hidden in print / PDF).
 * Applies to every `table.rmc-table` (and any `table[data-sticky-head]`) with
 * a <thead>, except tables inside a fixed overlay (modals scroll on their
 * own). Opt out with `data-no-sticky-head` on the table.
 */
(function () {
  const PAD = 0;               // gap under the nav
  const tracked = new Map();   // table -> state

  function navBottom() {
    const nav = document.querySelector('.rmc-nav');
    if (!nav) return 0;
    const r = nav.getBoundingClientRect();
    return Math.max(0, r.bottom) + PAD;
  }

  function scrollParent(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox === 'auto' || ox === 'scroll') return p;
    }
    return null;
  }

  function build(state) {
    const { table } = state;
    const clone = table.cloneNode(false);
    clone.removeAttribute('id');
    clone.setAttribute('aria-hidden', 'true');
    clone.style.margin = '0';
    clone.style.tableLayout = 'fixed';
    // Same border model as the real table, or bordered cells come out wider.
    const cs = getComputedStyle(table);
    clone.style.borderCollapse = cs.borderCollapse;
    clone.style.borderSpacing = cs.borderSpacing;
    const head = table.tHead.cloneNode(true);
    head.removeAttribute('id');
    head.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
    head.querySelectorAll('[onclick]').forEach(n => n.removeAttribute('onclick'));
    head.querySelectorAll('input,button,select').forEach(n => n.setAttribute('tabindex', '-1'));
    clone.appendChild(head);
    state.inner.replaceChildren(clone);
    state.clone = clone;
    state.dirty = false;
  }

  function syncWidths(state) {
    const { table, clone, box } = state;
    const src = table.tHead.rows, dst = clone.tHead.rows;
    clone.style.width = table.getBoundingClientRect().width + 'px';
    for (let r = 0; r < src.length && r < dst.length; r++) {
      const a = src[r].cells, b = dst[r].cells;
      for (let c = 0; c < a.length && c < b.length; c++) {
        // !important: the phone layout pins the first column with
        // !important widths that would otherwise beat the mirrored width.
        const w = a[c].getBoundingClientRect().width + 'px';
        for (const prop of ['width', 'min-width', 'max-width']) b[c].style.setProperty(prop, w, 'important');
        b[c].style.setProperty('box-sizing', 'border-box', 'important');
      }
    }
    const view = (state.wrap || table).getBoundingClientRect();
    box.style.left = view.left + 'px';
    box.style.width = view.width + 'px';
  }

  function update(state) {
    const { table, box } = state;
    if (!table.isConnected || !table.tHead || table.offsetParent === null) { box.style.display = 'none'; return; }
    const top = navBottom();
    const head = table.tHead.getBoundingClientRect();
    const body = table.getBoundingClientRect();
    const show = head.top < top && body.bottom - head.height > top;
    if (!show) { box.style.display = 'none'; return; }
    if (state.dirty || !state.clone) build(state);
    box.style.display = 'block';
    box.style.top = top + 'px';
    syncWidths(state);
    box.scrollLeft = state.wrap ? state.wrap.scrollLeft : 0;
  }

  function forwardClick(state, e) {
    const path = [];
    for (let n = e.target; n && n !== state.clone.tHead; n = n.parentNode) {
      path.unshift(Array.prototype.indexOf.call(n.parentNode.children, n));
    }
    let target = state.table.tHead;
    for (const i of path) { if (!target || !target.children[i]) return; target = target.children[i]; }
    e.preventDefault();
    if (target && target !== state.table.tHead) target.click();
  }

  function inOverlay(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).position === 'fixed') return true;
    }
    return false;
  }

  function track(table) {
    if (tracked.has(table) || table.hasAttribute('data-no-sticky-head') || !table.tHead || inOverlay(table)) return;
    const box = document.createElement('div');
    box.className = 'sticky-thead-float';
    box.setAttribute('aria-hidden', 'true');
    const inner = document.createElement('div');
    inner.className = 'sticky-thead-inner';
    box.appendChild(inner);
    document.body.appendChild(box);
    const state = { table, box, inner, wrap: scrollParent(table), clone: null, dirty: true };
    box.addEventListener('click', e => forwardClick(state, e));
    if (state.wrap) state.wrap.addEventListener('scroll', () => schedule(), { passive: true });
    new MutationObserver(() => { state.dirty = true; schedule(); })
      .observe(table.tHead, { subtree: true, childList: true, characterData: true, attributes: true });
    tracked.set(table, state);
  }

  function scan() { document.querySelectorAll('table.rmc-table, table[data-sticky-head]').forEach(track); }

  let raf = 0;
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const [table, state] of tracked) {
        if (!table.isConnected) { state.box.remove(); tracked.delete(table); continue; }
        update(state);
      }
    });
  }

  const style = document.createElement('style');
  style.textContent = `
    .sticky-thead-float { position: fixed; display: none; overflow: hidden; z-index: 40;
      background: var(--bg-surface, #0D1120); border-bottom: 1px solid var(--border, rgba(255,255,255,0.08));
      box-shadow: 0 6px 12px -8px rgba(0,0,0,0.6); pointer-events: auto; }
    .sticky-thead-float th { background: var(--bg-surface, #0D1120); }
    @media print { .sticky-thead-float { display: none !important; } }`;
  document.head.appendChild(style);

  function start() {
    scan();
    // Tables that render later (tabs, async loads) and tables whose head
    // is rebuilt from scratch (ppc.html fills its <thead> by script).
    new MutationObserver(() => { scan(); schedule(); }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', () => { for (const s of tracked.values()) s.dirty = true; schedule(); });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
