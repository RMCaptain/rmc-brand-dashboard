/* Loading indicator (Mike, 2026-12-31): "right now you don't know if things
 * are loading or stuck". Watches every app data request (fetch to /api/…)
 * and, once one has been pending a moment, shows:
 *   - a thin animated bar across the top of the screen;
 *   - a pill bottom-right, "Loading data… 7s", with a live timer so a long
 *     load visibly keeps going; after 15 s it adds that large date ranges
 *     take longer;
 *   - on a failed request (network error or HTTP 5xx), "Something didn't
 *     load — refresh to retry" for a few seconds instead of silence.
 * Fast requests (under 400 ms) never show it, so it doesn't flicker.
 * Background polls that already have their own progress UI are ignored.
 * Saves (POST / PUT / DELETE) read "Saving…". Screen only, never printed.
 */
(function () {
  if (window.__rmcLoading) return;
  window.__rmcLoading = true;

  const SHOW_AFTER_MS = 400;     // below this, no indicator at all
  const PILL_AFTER_MS = 1200;    // the pill (with timer) joins the bar
  const LONG_AFTER_MS = 15000;   // "large date ranges take longer"
  const IGNORE = [/\/api\/sync\/status/, /\/api\/pdf-warm/];

  const pending = new Map();     // id → { start, write }
  let seq = 0, tick = 0, errTimer = 0;

  const css = document.createElement('style');
  css.textContent = `
    .rmc-load-bar { position: fixed; top: 0; left: 0; right: 0; height: 3px; z-index: 9999; overflow: hidden;
      pointer-events: none; opacity: 0; transition: opacity .2s; }
    .rmc-load-bar.on { opacity: 1; }
    .rmc-load-bar::before { content: ''; position: absolute; top: 0; bottom: 0; left: -40%; width: 40%;
      background: linear-gradient(90deg, transparent, var(--brand, #7fb83a), transparent);
      animation: rmc-load-slide 1.1s ease-in-out infinite; }
    @keyframes rmc-load-slide { 0% { left: -40%; } 100% { left: 100%; } }
    .rmc-load-pill { position: fixed; right: 16px; bottom: 16px; z-index: 9999; display: none; align-items: center; gap: 10px;
      max-width: calc(100vw - 32px); padding: 9px 14px; border-radius: 999px; font: 500 13px/1.3 Inter, system-ui, sans-serif;
      color: var(--text, #e2e8f0); background: var(--bg-surface, #111827); border: 1px solid var(--border, rgba(255,255,255,.12));
      box-shadow: 0 8px 24px rgba(0,0,0,.45); }
    .rmc-load-pill.on { display: inline-flex; }
    .rmc-load-pill.err { color: #fecaca; border-color: rgba(248,113,113,.5); }
    .rmc-load-spin { width: 14px; height: 14px; flex: none; border-radius: 50%;
      border: 2px solid rgba(255,255,255,.18); border-top-color: var(--brand, #7fb83a); animation: rmc-load-spin .8s linear infinite; }
    .rmc-load-pill.err .rmc-load-spin { display: none; }
    .rmc-load-sub { color: var(--text-3, #94a3b8); font-weight: 400; }
    @keyframes rmc-load-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .rmc-load-bar::before { animation-duration: 3s; } .rmc-load-spin { animation-duration: 2s; } }
    @media print { .rmc-load-bar, .rmc-load-pill { display: none !important; } }`;
  document.head.appendChild(css);

  let bar, pill, label, sub;
  function ensureUi() {
    if (bar || !document.body) return !!bar;
    bar = document.createElement('div'); bar.className = 'rmc-load-bar'; bar.setAttribute('aria-hidden', 'true');
    pill = document.createElement('div'); pill.className = 'rmc-load-pill'; pill.setAttribute('role', 'status'); pill.setAttribute('aria-live', 'polite');
    const spin = document.createElement('span'); spin.className = 'rmc-load-spin';
    const text = document.createElement('span');
    label = document.createElement('span'); sub = document.createElement('span'); sub.className = 'rmc-load-sub';
    text.append(label, sub);
    pill.append(spin, text);
    document.body.append(bar, pill);
    return true;
  }

  function render() {
    if (!ensureUi()) return;
    const now = Date.now();
    let oldest = Infinity, writes = 0, shown = 0;
    for (const p of pending.values()) {
      if (now - p.start < SHOW_AFTER_MS) continue;
      shown++; if (p.write) writes++;
      if (p.start < oldest) oldest = p.start;
    }
    if (errTimer) return;   // an error message is on screen; leave it up
    if (!shown) { bar.classList.remove('on'); pill.classList.remove('on'); return; }
    bar.classList.add('on');
    const age = now - oldest;
    if (age < PILL_AFTER_MS) { pill.classList.remove('on'); return; }
    pill.classList.remove('err');
    pill.classList.add('on');
    const secs = Math.floor(age / 1000);
    label.textContent = `${writes === shown ? 'Saving' : 'Loading data'}… ${secs}s`;
    sub.textContent = age >= LONG_AFTER_MS ? ' · large date ranges can take up to a minute' : '';
  }

  function startTick() { if (!tick) tick = setInterval(() => { render(); if (!pending.size) { clearInterval(tick); tick = 0; } }, 250); }

  function showError() {
    if (!ensureUi()) return;
    clearTimeout(errTimer);
    bar.classList.remove('on');
    pill.classList.add('on', 'err');
    label.textContent = 'Something didn\u2019t load';
    sub.textContent = ' · refresh the page to retry';
    errTimer = setTimeout(() => { errTimer = 0; pill.classList.remove('err'); render(); }, 6000);
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    let url = '';
    try { url = typeof input === 'string' ? input : (input && input.url) || String(input); } catch {}
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const tracked = /\/api\//.test(url) && !IGNORE.some(re => re.test(url));
    if (!tracked) return origFetch(input, init);
    const id = ++seq;
    pending.set(id, { start: Date.now(), write: method !== 'GET' && method !== 'HEAD' });
    startTick();
    const done = () => { pending.delete(id); render(); };
    return origFetch(input, init).then(res => {
      done();
      if (res.status >= 500) showError();
      return res;
    }, err => {
      done();
      if (!(err && err.name === 'AbortError')) showError();
      throw err;
    });
  };
})();
