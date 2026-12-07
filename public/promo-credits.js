/* Brand promo credits UI (Mike, 2026-12-03) — used by brand.html (one brand)
 * and promos.html (every brand).
 * Brands reimburse event discounts and, when agreed, Amazon's deal fees as a
 * deduction on the next due invoice. An event covers the entire catalog or
 * picked ASINs, with a coverage % (per-ASIN overrides), deal fees (% of deal
 * sales, daily base x days, flat per event, each with its own covered
 * switch), and three confirmations (dates, %, fees) required before the claim
 * can be sent. API: /api/promo-credits/*. Math: sync/promoCredits.js.
 */
(function () {
  const SYM = { CAD: 'C$', USD: '$', GBP: '£', EUR: '€' };
  const MPS = ['CA', 'US', 'UK'];
  const MP_CODE = { A2EUQ1WTGCTBG2: 'CA', ATVPDKIKX0DER: 'US', A1F83G8C2ARO7P: 'UK' };
  const STATUS = {
    draft:    { label: 'Draft',    color: 'var(--text-2)', hint: 'Estimate, counted in margin as est.' },
    claimed:  { label: 'Claimed',  color: '#fbbf24',       hint: 'Sent to the brand' },
    deducted: { label: 'Deducted', color: '#34d399',       hint: 'Confirmed on an invoice' },
  };
  const CONFIRMS = [
    ['dates', 'confirmDates', 'Dates confirmed with brand'],
    ['pct',   'confirmPct',   'Coverage % confirmed'],
    ['fees',  'confirmFees',  'Deal fee coverage confirmed'],
  ];
  const state = {
    mode: 'brand', brandId: null, brands: [], rules: {}, events: [], asins: {},
    filter: { brand: '', status: '' }, openId: null, creating: false, form: null, busy: false, msg: null,
  };

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, cur) => v == null || !Number.isFinite(Number(v)) ? '—' : (v < 0 ? '-' : '') + (SYM[cur] || '') + Math.abs(Number(v)).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = d => d ? new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const root = () => document.getElementById('promoCreditsBody');
  const val = id => document.getElementById(id)?.value ?? '';
  const checked = id => !!document.getElementById(id)?.checked;
  const brandName = id => state.brands.find(b => b.id === id)?.name || id;
  const activeBrand = () => state.mode === 'brand' ? state.brandId : state.filter.brand;
  const confirmedAll = e => CONFIRMS.every(([n]) => e[`${n}_confirmed_at`]);
  const lbl = t => `<label class="block text-xs mb-1" style="color:var(--text-3)">${t}</label>`;

  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  async function loadBrandAsins(id) {
    if (!id || state.asins[id]) return;
    const j = await api('GET', `/api/promo-credits/${encodeURIComponent(id)}`);
    state.asins[id] = j.asins || [];
    if (j.rule) state.rules[id] = j.rule;
    if (j.brand && !state.brands.some(b => b.id === j.brand.id)) state.brands.push(j.brand);
  }

  async function load() {
    try {
      if (state.mode === 'brand') {
        const j = await api('GET', `/api/promo-credits/${encodeURIComponent(state.brandId)}`);
        state.events = j.events || [];
        state.asins[state.brandId] = j.asins || [];
        state.rules = j.rule ? { [state.brandId]: j.rule } : {};
        state.brands = j.brand ? [j.brand] : [{ id: state.brandId, name: state.brandId }];
      } else {
        const j = await api('GET', '/api/promo-credits');
        state.events = j.events || [];
        state.brands = j.brands || [];
        state.rules = Object.fromEntries((j.rules || []).map(r => [r.brand_id, r]));
      }
    } catch (e) { state.msg = { err: true, text: 'Could not load promo credits: ' + e.message }; }
    render();
  }

  async function act(fn, okText) {
    if (state.busy) return;
    state.busy = true; state.msg = { text: 'Working… (drafting reads the event\'s sales)' }; render();
    try {
      await fn();
      state.msg = okText ? { text: okText } : null;
      await load();
      if (window.PromoCredits?.onChange) window.PromoCredits.onChange();
    } catch (e) { state.msg = { err: true, text: e.message }; }
    finally { state.busy = false; render(); }
  }

  // ── Create form state (kept across re-renders) ─────────────────────────────
  function newForm(brandId) {
    const rule = state.rules[brandId] || {};
    return {
      brand: brandId || '', name: '', mp: 'CA', start: '', end: '', bFrom: '', bTo: '',
      scope: 'catalog', asins: new Set(), paste: '', search: '',
      pct: rule.discount_pct ?? 100, feePct: '', feePctCovered: rule.fee_pct_covered !== false,
      feeDaily: '', feeDays: '', flat: '', baseCovered: rule.fees_covered !== false, cap: '',
      confirmDates: false, confirmPct: false, confirmFees: false,
    };
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  function saveRule(id) {
    act(() => api('PUT', `/api/promo-credits/${encodeURIComponent(id)}/rule`, {
      discountPct: Number(val('pcRulePct')), feePctCovered: checked('pcRuleFeePct'), feesCovered: checked('pcRuleFees'), notes: val('pcRuleNotes'),
    }), 'Terms saved. New events start from these terms.');
  }
  function createEvent() {
    const f = state.form;
    const pasted = String(f.paste || '').toUpperCase().split(/[\s,;]+/).filter(a => /^[A-Z0-9]{10}$/.test(a));
    const asins = [...new Set([...f.asins, ...pasted])];
    if (!f.brand) { state.msg = { err: true, text: 'Pick a brand.' }; return render(); }
    act(async () => {
      const j = await api('POST', `/api/promo-credits/${encodeURIComponent(f.brand)}/events`, {
        name: f.name, mp: f.mp, start: f.start, end: f.end, baselineFrom: f.bFrom || null, baselineTo: f.bTo || null,
        scope: f.scope, asins: f.scope === 'asins' ? asins : [], discountPct: Number(f.pct),
        feePct: f.feePct || 0, feePctCovered: f.feePctCovered, feeDaily: f.feeDaily || 0, feeDays: f.feeDays === '' ? null : f.feeDays,
        eventFees: f.flat || 0, feesCovered: f.baseCovered, cap: f.cap === '' ? null : f.cap,
        confirmDates: f.confirmDates, confirmPct: f.confirmPct, confirmFees: f.confirmFees,
      });
      state.creating = false; state.form = null; state.openId = j.event?.id || null;
    }, 'Event drafted.');
  }
  function saveSettings(id) {
    const ev = state.events.find(e => e.id === id);
    const scope = val('pcEdScope');
    act(() => api('PUT', `/api/promo-credits/events/${id}`, {
      name: val('pcEdName'), start: val('pcEdStart'), end: val('pcEdEnd'),
      baselineFrom: val('pcEdBFrom') || null, baselineTo: val('pcEdBTo') || null,
      scope, asins: scope === 'asins' ? val('pcEdAsins') : (ev?.asins || []),
      discountPct: Number(val('pcEdPct')),
      feePct: val('pcEdFeePct') || 0, feePctCovered: checked('pcEdFeePctCov'),
      feeDaily: val('pcEdFeeDaily') || 0, feeDays: val('pcEdFeeDays') === '' ? null : val('pcEdFeeDays'),
      eventFees: val('pcEdFlat') || 0, feesCovered: checked('pcEdBaseCov'),
      cap: val('pcEdCap') === '' ? null : val('pcEdCap'), notes: val('pcEdNotes'),
    }), 'Saved and recalculated. Anything you changed needs re-confirming with the brand.');
  }
  function saveLines(id) {
    const overrides = {}, excluded = [], asinPct = {};
    document.querySelectorAll('[data-pc-base]').forEach(i => { if (i.value !== '') overrides[i.dataset.pcBase] = Number(i.value); });
    document.querySelectorAll('[data-pc-pct]').forEach(i => { if (i.value !== '') asinPct[i.dataset.pcPct] = Number(i.value); });
    document.querySelectorAll('[data-pc-inc]').forEach(c => { if (!c.checked) excluded.push(c.dataset.pcInc); });
    act(() => api('PUT', `/api/promo-credits/events/${id}`, { baseOverrides: overrides, excludedAsins: excluded, asinPct }), 'Saved and recalculated.');
  }
  function toggleConfirm(id, key, on) {
    act(() => api('PUT', `/api/promo-credits/events/${id}`, { [key]: on }), null);
  }
  function setStatus(id, status) {
    const body = { status };
    if (status === 'deducted') {
      const amt = val('pcDedAmt');
      if (amt === '' || !Number.isFinite(Number(amt))) { state.msg = { err: true, text: 'Enter the amount the brand deducted.' }; return render(); }
      body.actualAmount = Number(amt); body.invoiceRef = val('pcDedInv');
    }
    act(() => api('PUT', `/api/promo-credits/events/${id}`, body), status === 'deducted' ? 'Deduction confirmed. Margin now uses the real amount.' : null);
  }
  function recalc(id) { act(() => api('POST', `/api/promo-credits/events/${id}/recalculate`), 'Recalculated from the latest sales.'); }
  function del(id) {
    const ev = state.events.find(e => e.id === id);
    if (!confirm(`Delete "${ev?.name}"? Its credit and deal fees come out of margin.`)) return;
    act(async () => { await api('DELETE', `/api/promo-credits/events/${id}`); state.openId = null; }, 'Event deleted.');
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function render() {
    const el = root();
    if (!el) return;
    const msg = state.msg ? `<div class="text-xs mb-3" style="color:${state.msg.err ? '#f87171' : 'var(--text-2)'}">${esc(state.msg.text)}</div>` : '';
    const events = state.events.filter(e => (state.mode === 'brand' || !state.filter.brand || e.brand_id === state.filter.brand)
      && (!state.filter.status || (state.filter.status === 'unconfirmed' ? !confirmedAll(e) && e.status === 'draft' : e.status === state.filter.status)));
    const open = state.events.find(e => e.id === state.openId);
    el.innerHTML = msg + (state.mode === 'all' ? summary() + filters() : '') + ruleBlock() + table(events)
      + (state.creating ? createForm() : `<div class="mt-4 flex items-center gap-3 flex-wrap">
          <span class="text-xs" style="color:var(--text-2)">To log an event: paste the Seller Central deal screenshots into Claude (RMC App connector) and say "log these as promo events". Claude reads the deals, pulls Amazon's actual deal fees and drafts the claim here.</span>
          <button class="btn-ghost" style="font-size:11px;padding:4px 10px" data-pc="newEvent">Add manually</button>
        </div>`)
      + (open ? detail(open) : '');
  }

  function summary() {
    const by = {};
    for (const e of state.events) {
      const t = by[e.currency] || (by[e.currency] = { open: 0, deducted: 0 });
      if (e.status === 'deducted') t.deducted += Number(e.actual_amount) || 0; else t.open += Number(e.draft_total) || 0;
    }
    const unconfirmed = state.events.filter(e => e.status === 'draft' && !confirmedAll(e)).length;
    const curs = Object.keys(by);
    const tile = (l, v) => `<div class="rmc-card px-4 py-3"><p class="text-xs" style="color:var(--text-3)">${l}</p><p class="text-lg font-semibold" style="color:var(--text)">${v}</p></div>`;
    return `<div class="grid gap-3 mb-5" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      ${tile('Open claims', curs.length ? curs.map(c => money(by[c].open, c)).join(' · ') : '—')}
      ${tile('Deducted', curs.length ? curs.map(c => money(by[c].deducted, c)).join(' · ') : '—')}
      ${tile('Events', state.events.length)}
      ${tile('Need confirmation', unconfirmed)}
    </div>`;
  }

  function filters() {
    return `<div class="flex items-end gap-3 flex-wrap mb-4">
      <div>${lbl('Brand')}<select class="rmc-input" style="width:200px" data-pc-filter="brand">
        <option value="">All brands</option>${state.brands.map(b => `<option value="${esc(b.id)}" ${state.filter.brand === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>
      <div>${lbl('Status')}<select class="rmc-input" style="width:180px" data-pc-filter="status">
        ${[['', 'All'], ['unconfirmed', 'Needs confirmation'], ['draft', 'Draft'], ['claimed', 'Claimed'], ['deducted', 'Deducted']].map(([v, l]) => `<option value="${v}" ${state.filter.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>`;
  }

  function ruleBlock() {
    const id = activeBrand();
    if (!id) return `<p class="text-xs mb-4" style="color:var(--text-3)">Pick a brand to see or set its negotiated terms. Keep product costs at the full invoice price: the deduction is counted here, so entering the lower, deducted price as product cost counts it twice.</p>`;
    const r = state.rules[id];
    return `
      <div class="text-xs font-semibold mb-2" style="color:var(--text-2)">${state.mode === 'all' ? esc(brandName(id)) + ' terms' : 'Brand terms'}</div>
      <div class="flex items-end gap-3 flex-wrap mb-2">
        <div>${lbl('Brand covers (% of discount)')}<input id="pcRulePct" type="number" min="0" max="100" step="1" class="rmc-input" style="width:110px" value="${esc(r?.discount_pct ?? 100)}"></div>
        <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcRuleFeePct" type="checkbox" ${r?.fee_pct_covered === false ? '' : 'checked'}> Covers % deal fees</label>
        <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcRuleFees" type="checkbox" ${r?.fees_covered === false ? '' : 'checked'}> Covers daily / event base fees</label>
        <div class="flex-1" style="min-width:200px">${lbl('Deal notes')}<input id="pcRuleNotes" type="text" class="rmc-input w-full" placeholder="e.g. 100% of BF/CM discount + deal fees, deducted from next PO invoice" value="${esc(r?.notes || '')}"></div>
        <button class="btn-ghost" style="font-size:12px" data-pc="saveRule" data-id="${esc(id)}">Save terms</button>
      </div>
      <div class="text-xs mb-4" style="color:var(--text-3)">${r ? `Terms set by ${esc(r.updated_by || 'team')} on ${fmtDate(r.updated_at)}. New events start from these; each event can differ.` : 'No terms saved yet: new events default to 100% of the discount plus all deal fees.'}
        Keep product costs at the full invoice price: the deduction is counted here, so entering the lower, deducted price as product cost counts it twice.</div>`;
  }

  function table(events) {
    if (!events.length) return `<p class="text-xs" style="color:var(--text-3)">No events${state.filter.brand || state.filter.status ? ' match these filters' : ' yet'}.</p>`;
    const all = state.mode === 'all';
    const rows = events.map(e => {
      const st = STATUS[e.status] || STATUS.draft;
      const isOpen = state.openId === e.id;
      const conf = CONFIRMS.filter(([n]) => e[`${n}_confirmed_at`]).length;
      return `<tr style="border-top:1px solid var(--border);${isOpen ? 'background:rgba(255,255,255,0.03)' : ''}" class="cursor-pointer" data-pc="open" data-id="${e.id}">
        ${all ? `<td class="px-3 py-2">${esc(brandName(e.brand_id))}</td>` : ''}
        <td class="px-3 py-2" style="color:var(--text)">${esc(e.name)}</td>
        <td class="px-3 py-2">${MP_CODE[e.mp_id] || e.mp_id}</td>
        <td class="px-3 py-2">${fmtDate(e.start_date)} – ${fmtDate(e.end_date)}</td>
        <td class="px-3 py-2">${e.scope === 'asins' ? `${(e.asins || []).length} ASIN${(e.asins || []).length === 1 ? '' : 's'}` : 'Catalog'}</td>
        <td class="px-3 py-2" style="color:${conf === 3 ? '#34d399' : '#fbbf24'}" title="Dates, coverage %, deal fees">${conf}/3</td>
        <td class="px-3 py-2"><span style="color:${st.color}" title="${st.hint}">${st.label}</span></td>
        <td class="px-3 py-2 text-right">${money(e.draft_total, e.currency)}</td>
        <td class="px-3 py-2 text-right">${e.actual_amount != null ? money(e.actual_amount, e.currency) : '—'}</td>
        <td class="px-3 py-2">${esc(e.invoice_ref || '')}</td>
        <td class="px-3 py-2 text-right" style="color:var(--brand)">${isOpen ? 'Close' : 'Open'}</td>
      </tr>`;
    }).join('');
    const th = (t, r) => `<th class="px-3 py-2 ${r ? 'text-right' : 'text-left'} font-medium">${t}</th>`;
    return `<div class="overflow-x-auto"><table class="w-full text-xs" style="color:var(--text-2)">
      <thead><tr style="color:var(--text-3)">${all ? th('Brand') : ''}${th('Event')}${th('Mkt')}${th('Dates')}${th('Scope')}${th('Confirmed')}${th('Status')}${th('Claim', 1)}${th('Deducted', 1)}${th('Invoice')}<th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
  }

  function fIn(field, label, type, w, ph = '') {
    const f = state.form;
    return `<div>${lbl(label)}<input data-f="${field}" type="${type}" ${type === 'number' ? 'step="0.01" min="0"' : ''} class="rmc-input" style="width:${w}px" placeholder="${esc(ph)}" value="${esc(f[field] ?? '')}"></div>`;
  }
  function fChk(field, label) {
    return `<label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input data-f="${field}" type="checkbox" ${state.form[field] ? 'checked' : ''}> ${label}</label>`;
  }

  function createForm() {
    const f = state.form;
    const brandAsins = state.asins[f.brand] || [];
    const q = (f.search || '').toLowerCase();
    const shown = brandAsins.filter(a => !q || a.asin.toLowerCase().includes(q) || (a.title || '').toLowerCase().includes(q));
    const picker = f.scope !== 'asins' ? '' : `
      <div class="mt-3 p-3" style="border:1px solid var(--border);border-radius:8px">
        <div class="flex items-center gap-3 flex-wrap mb-2">
          <input data-f="search" type="text" class="rmc-input" style="width:240px" placeholder="Search ASIN or product" value="${esc(f.search)}">
          <button class="btn-ghost" style="font-size:11px;padding:4px 10px" data-pc="pickAll">Select shown</button>
          <button class="btn-ghost" style="font-size:11px;padding:4px 10px" data-pc="pickNone">Clear</button>
          <span class="text-xs" style="color:var(--text-3)">${f.asins.size} selected</span>
        </div>
        <div style="max-height:220px;overflow:auto" class="text-xs">
          ${f.brand ? (shown.length ? shown.map(a => `<label class="flex items-center gap-2 py-1" style="color:var(--text-2)"><input type="checkbox" data-pc-pick="${a.asin}" ${f.asins.has(a.asin) ? 'checked' : ''}><span class="font-mono">${a.asin}</span><span style="color:var(--text-3)">${esc(a.title || '')}</span></label>`).join('') : '<span style="color:var(--text-3)">No ASINs match.</span>') : '<span style="color:var(--text-3)">Pick a brand first.</span>'}
        </div>
        <div class="mt-2">${lbl('Or paste ASINs (any separator)')}<textarea data-f="paste" class="rmc-input w-full" rows="2" placeholder="B0B26HWF2Z, B004EB5C6I …">${esc(f.paste)}</textarea></div>
      </div>`;
    return `
      <div class="mt-4 p-4" style="border:1px solid var(--border);border-radius:8px">
        <div class="text-xs font-semibold mb-3" style="color:var(--text-2)">New event</div>
        <div class="flex items-end gap-3 flex-wrap">
          ${state.mode === 'all' ? `<div>${lbl('Brand')}<select data-f="brand" class="rmc-input" style="width:200px"><option value="">Pick a brand</option>${state.brands.map(b => `<option value="${esc(b.id)}" ${f.brand === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>` : ''}
          ${fIn('name', 'Event', 'text', 240, 'Black Friday / Cyber Monday 2026')}
          <div>${lbl('Marketplace')}<select data-f="mp" class="rmc-input" style="width:90px">${MPS.map(c => `<option ${f.mp === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
          ${fIn('start', 'Start', 'date', 150)}
          ${fIn('end', 'End', 'date', 150)}
          ${fIn('bFrom', 'Normal price from', 'date', 150)}
          ${fIn('bTo', 'Normal price to', 'date', 150)}
        </div>
        <div class="flex items-end gap-4 flex-wrap mt-3">
          <div>${lbl('Products')}<div class="flex gap-3 text-xs pb-2" style="color:var(--text-2)">
            <label class="flex items-center gap-1"><input type="radio" name="pcScope" data-f="scope" value="catalog" ${f.scope === 'catalog' ? 'checked' : ''}> Entire catalog</label>
            <label class="flex items-center gap-1"><input type="radio" name="pcScope" data-f="scope" value="asins" ${f.scope === 'asins' ? 'checked' : ''}> Selected ASINs</label></div></div>
          ${fIn('pct', 'Brand covers (% of discount)', 'number', 120)}
          ${fIn('cap', 'Cap on credit (optional)', 'number', 140, 'none')}
        </div>
        ${picker}
        <div class="text-xs font-semibold mt-4 mb-2" style="color:var(--text-2)">Amazon deal fees <span class="font-normal" style="color:var(--text-3)">(in the marketplace's currency)</span></div>
        <div class="flex items-end gap-3 flex-wrap">
          ${fIn('feePct', '% of deal sales', 'number', 110, '0')}
          ${fChk('feePctCovered', 'Brand covers % fee')}
          ${fIn('feeDaily', 'Base fee per day', 'number', 120, '0.00')}
          ${fIn('feeDays', 'Days charged', 'number', 100, 'event length')}
          ${fIn('flat', 'Flat fee per event', 'number', 130, '0.00')}
          ${fChk('baseCovered', 'Brand covers base fees')}
        </div>
        <div class="text-xs font-semibold mt-4 mb-2" style="color:var(--text-2)">Confirmed with the brand <span class="font-normal" style="color:var(--text-3)">(all three needed before the claim is sent; you can tick them later)</span></div>
        <div class="flex gap-5 flex-wrap">${CONFIRMS.map(([, key, label]) => fChk(key, label)).join('')}</div>
        <div class="flex gap-2 mt-4">
          <button class="btn-primary" style="font-size:12px" data-pc="create">Create + draft</button>
          <button class="btn-ghost" style="font-size:12px" data-pc="cancelCreate">Cancel</button>
        </div>
        <p class="text-xs mt-2" style="color:var(--text-3)">Normal price window is optional: blank uses the 14 days before the event. Set it earlier when the run-up was already discounted. Deal fees are booked as a cost on the event days, and the share the brand covers is added to the credit.</p>
      </div>`;
  }

  function inp(id, label, type, value, ph, w) {
    return `<div>${lbl(label)}<input id="${id}" type="${type}" ${type === 'number' ? 'step="0.01" min="0"' : ''} class="rmc-input" style="width:${w}px" placeholder="${esc(ph)}" value="${esc(value ?? '')}"></div>`;
  }

  function detail(e) {
    const cur = e.currency;
    const lines = e.lines || [];
    const t = e.totals || {};
    const inc = lines.filter(l => !l.excluded);
    const sum = k => inc.reduce((s, l) => s + (Number(l[k]) || 0), 0);
    const needs = inc.filter(l => l.baseSource === 'missing' && l.units > 0);
    const stat = (l, v, color) => `<div><p class="text-xs" style="color:var(--text-3)">${l}</p><p class="text-sm font-semibold" style="color:${color || 'var(--text)'}">${v}</p></div>`;
    const credit = sum('credit'), feeCost = sum('feeCost');
    const est = e.status === 'deducted' ? '' : ' est.';
    const st = STATUS[e.status] || STATUS.draft;
    const allConf = confirmedAll(e);
    const strip = `
      <div class="grid gap-4 mt-5 mb-4" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr))">
        ${stat('Units', sum('units').toLocaleString())}
        ${stat('Sales', money(sum('sales'), cur))}
        ${stat('Discount given', money(sum('discount') + sum('promo'), cur))}
        ${stat('Discount covered', money(t.coveredDiscount, cur))}
        ${stat('Deal fees charged', money(feeCost, cur), feeCost ? '#f87171' : undefined)}
        ${stat('Deal fees covered', money(t.coveredFees, cur))}
        ${stat('Claim', money(e.draft_total, cur), '#34d399')}
        ${stat('Margin effect', money(credit - feeCost, cur) + est, credit - feeCost >= 0 ? '#34d399' : '#f87171')}
      </div>`;
    const confirms = `
      <div class="flex gap-6 flex-wrap mb-4">${CONFIRMS.map(([n, key, label]) => {
        const at = e[`${n}_confirmed_at`];
        return `<label class="flex items-center gap-2 text-xs" style="color:${at ? '#34d399' : 'var(--text-2)'}">
          <input type="checkbox" data-pc="confirm" data-id="${e.id}" data-key="${key}" ${at ? 'checked' : ''}> ${label}
          ${at ? `<span style="color:var(--text-3)">· ${esc(e[`${n}_confirmed_by`] || '')} ${fmtDate(at)}</span>` : ''}</label>`;
      }).join('')}</div>`;
    const status = e.status === 'deducted'
      ? `<div class="flex items-center gap-3 flex-wrap text-xs" style="color:var(--text-2)">Deducted ${money(e.actual_amount, cur)}${e.invoice_ref ? ' on invoice ' + esc(e.invoice_ref) : ''}.
          <button class="btn-ghost" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="claimed">Undo deduction</button></div>`
      : `<div class="flex items-end gap-3 flex-wrap">
          ${e.status === 'draft'
            ? `<button class="btn-ghost" style="font-size:12px;${allConf ? '' : 'opacity:.45;cursor:not-allowed'}" data-pc="status" data-id="${e.id}" data-status="claimed" ${allConf ? '' : 'disabled title="Confirm dates, coverage % and deal fees first"'}>Mark claimed (sent to brand)</button>`
            : `<button class="btn-ghost" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="draft">Back to draft</button>`}
          ${inp('pcDedAmt', `Amount deducted (${cur})`, 'number', '', Number(e.draft_total || 0).toFixed(2), 150)}
          ${inp('pcDedInv', 'Invoice #', 'text', e.invoice_ref || '', '', 130)}
          <button class="btn-primary" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="deducted" ${allConf ? '' : 'disabled title="Confirm dates, coverage % and deal fees first"'}>Confirm deduction</button>
          ${allConf ? '' : '<span class="text-xs pb-2" style="color:#fbbf24">Confirm all three with the brand to send the claim.</span>'}
        </div>`;
    const settings = `
      <details class="mt-4"><summary class="text-xs cursor-pointer" style="color:var(--text-2)">Event settings</summary>
        <div class="flex items-end gap-3 flex-wrap mt-3">
          ${inp('pcEdName', 'Event', 'text', e.name, '', 220)}
          ${inp('pcEdStart', 'Start', 'date', e.start_date, '', 150)}
          ${inp('pcEdEnd', 'End', 'date', e.end_date, '', 150)}
          ${inp('pcEdBFrom', 'Normal price from', 'date', e.baseline_from || '', '', 150)}
          ${inp('pcEdBTo', 'Normal price to', 'date', e.baseline_to || '', '', 150)}
          <div>${lbl('Products')}<select id="pcEdScope" class="rmc-input" style="width:150px"><option value="catalog" ${e.scope !== 'asins' ? 'selected' : ''}>Entire catalog</option><option value="asins" ${e.scope === 'asins' ? 'selected' : ''}>Selected ASINs</option></select></div>
          <div class="flex-1" style="min-width:240px">${lbl('Selected ASINs (when scope is selected)')}<input id="pcEdAsins" type="text" class="rmc-input w-full" value="${esc((e.asins || []).join(', '))}"></div>
        </div>
        <div class="flex items-end gap-3 flex-wrap mt-3">
          ${inp('pcEdPct', 'Covers % of discount', 'number', e.discount_pct, '', 110)}
          ${inp('pcEdFeePct', '% of deal sales', 'number', e.fee_pct ?? 0, '0', 110)}
          <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcEdFeePctCov" type="checkbox" ${e.fee_pct_covered !== false ? 'checked' : ''}> Brand covers % fee</label>
          ${inp('pcEdFeeDaily', 'Base fee per day', 'number', e.fee_daily ?? 0, '0.00', 110)}
          ${inp('pcEdFeeDays', 'Days charged', 'number', e.fee_days ?? '', `${t.feeDays ?? ''} (event)`, 100)}
          ${inp('pcEdFlat', 'Flat fee per event', 'number', e.event_fees ?? 0, '0.00', 120)}
          <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcEdBaseCov" type="checkbox" ${e.fees_covered !== false ? 'checked' : ''}> Brand covers base fees</label>
          ${inp('pcEdCap', 'Cap', 'number', e.cap ?? '', 'none', 100)}
          <div class="flex-1" style="min-width:200px">${lbl('Notes')}<input id="pcEdNotes" type="text" class="rmc-input w-full" value="${esc(e.notes || '')}"></div>
          <button class="btn-primary" style="font-size:12px" data-pc="saveSettings" data-id="${e.id}">Save + recalculate</button>
        </div>
      </details>`;
    const lineRows = lines.map(l => `
      <tr style="border-top:1px solid var(--border);${l.excluded ? 'opacity:0.45' : ''}">
        <td class="px-2 py-1.5"><input type="checkbox" data-pc-inc="${l.asin}" ${l.excluded ? '' : 'checked'} title="Include in the claim"></td>
        <td class="px-2 py-1.5 font-mono">${l.asin}</td>
        <td class="px-2 py-1.5" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(l.title || '')}">${esc(l.title || '')}</td>
        <td class="px-2 py-1.5 text-right">${l.units}</td>
        <td class="px-2 py-1.5 text-right">${money(l.sales, cur)}</td>
        <td class="px-2 py-1.5 text-right"><input type="number" step="0.01" min="0" data-pc-base="${l.asin}" class="rmc-input text-right" style="width:88px;padding:2px 6px;${l.baseSource === 'missing' && !l.excluded && l.units > 0 ? 'border-color:#fbbf24' : ''}"
          value="${l.baseSource === 'override' ? l.basePrice : ''}" placeholder="${l.baselinePrice != null ? l.baselinePrice.toFixed(2) : 'needed'}" title="${l.baselinePrice != null ? `Average over the normal-price window (${l.baselineUnits} units). Type a price to override.` : 'Too few sales in the normal-price window. Type the normal price.'}"></td>
        <td class="px-2 py-1.5 text-right">${money(l.eventPrice, cur)}</td>
        <td class="px-2 py-1.5 text-right">${money(l.discount + l.promo, cur)}</td>
        <td class="px-2 py-1.5 text-right"><input type="number" step="1" min="0" max="100" data-pc-pct="${l.asin}" class="rmc-input text-right" style="width:64px;padding:2px 6px" value="${l.pctOverride ? l.pct : ''}" placeholder="${Number(e.discount_pct)}" title="Coverage % for this ASIN. Blank = the event's %."></td>
        <td class="px-2 py-1.5 text-right">${money(l.feeCost || 0, cur)}</td>
        <td class="px-2 py-1.5 text-right" style="color:#34d399">${money(l.credit, cur)}</td>
      </tr>`).join('');
    const th = (t, r) => `<th class="px-2 py-1.5 ${r ? 'text-right' : 'text-left'} font-medium">${t}</th>`;
    return `
      <div class="mt-5 pt-4" style="border-top:1px solid var(--border)">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div><span class="text-sm font-semibold" style="color:var(--text)">${state.mode === 'all' ? esc(brandName(e.brand_id)) + ' · ' : ''}${esc(e.name)}</span>
            <span class="text-xs ml-2" style="color:var(--text-3)">${MP_CODE[e.mp_id] || ''} · ${fmtDate(e.start_date)} – ${fmtDate(e.end_date)} · ${e.scope === 'asins' ? `${(e.asins || []).length} selected ASINs` : 'entire catalog'} · <span style="color:${st.color}">${st.label}</span> · calculated ${e.computed_at ? new Date(e.computed_at).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}</span></div>
          <div class="flex gap-2">
            <a class="btn-ghost" style="font-size:12px" href="/api/promo-credits/events/${e.id}/claim.csv">Claim sheet (CSV)</a>
            <button class="btn-ghost" style="font-size:12px" data-pc="recalc" data-id="${e.id}">Recalculate</button>
            <button class="btn-ghost" style="font-size:12px;color:#f87171" data-pc="delete" data-id="${e.id}">Delete</button>
          </div>
        </div>
        ${strip}
        ${confirms}
        ${needs.length ? `<p class="text-xs mb-3" style="color:#fbbf24">${needs.length} product${needs.length > 1 ? 's' : ''} sold during the event with too little history for a normal price. Type one in the highlighted boxes or the discount on ${needs.length > 1 ? 'them' : 'it'} counts as zero.</p>` : ''}
        ${status}
        ${settings}
        <div class="overflow-x-auto mt-4"><table class="w-full text-xs" style="color:var(--text-2)">
          <thead><tr style="color:var(--text-3)"><th></th>${th('ASIN')}${th('Product')}${th('Units', 1)}${th('Sales', 1)}${th('Normal price', 1)}${th('Avg event price', 1)}${th('Discount', 1)}${th('Covers %', 1)}${th('Deal fees', 1)}${th('Credit', 1)}</tr></thead>
          <tbody>${lineRows || '<tr><td colspan="11" class="px-2 py-3" style="color:var(--text-3)">No sales in the event window yet.</td></tr>'}</tbody></table></div>
        ${lines.length ? `<button class="btn-ghost mt-3" style="font-size:12px" data-pc="saveLines" data-id="${e.id}">Save prices, % + inclusions</button>` : ''}
      </div>`;
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  function onClick(ev) {
    const t = ev.target.closest('[data-pc]');
    if (!t || state.busy) return;
    if (t.dataset.pc === 'confirm') return;   // handled on change
    const id = t.dataset.id;
    switch (t.dataset.pc) {
      case 'saveRule': return saveRule(id);
      case 'newEvent': {
        const b = activeBrand() || '';
        state.creating = true; state.msg = null; state.form = newForm(b);
        if (b) loadBrandAsins(b).then(render).catch(() => {});
        return render();
      }
      case 'cancelCreate': state.creating = false; state.form = null; return render();
      case 'create': return createEvent();
      case 'pickAll': {
        const q = (state.form.search || '').toLowerCase();
        for (const a of (state.asins[state.form.brand] || [])) if (!q || a.asin.toLowerCase().includes(q) || (a.title || '').toLowerCase().includes(q)) state.form.asins.add(a.asin);
        return render();
      }
      case 'pickNone': state.form.asins.clear(); return render();
      case 'open': state.openId = state.openId === id ? null : id; state.msg = null; return render();
      case 'saveSettings': return saveSettings(id);
      case 'saveLines': return saveLines(id);
      case 'status': if (t.disabled) return; return setStatus(id, t.dataset.status);
      case 'recalc': return recalc(id);
      case 'delete': return del(id);
    }
  }
  function onChange(ev) {
    const t = ev.target;
    if (t.dataset.pc === 'confirm') return toggleConfirm(t.dataset.id, t.dataset.key, t.checked);
    if (t.dataset.pcFilter) {
      state.filter[t.dataset.pcFilter] = t.value;
      if (t.dataset.pcFilter === 'brand' && t.value) loadBrandAsins(t.value).then(render).catch(() => {});
      return render();
    }
    if (t.dataset.pcPick && state.form) { t.checked ? state.form.asins.add(t.dataset.pcPick) : state.form.asins.delete(t.dataset.pcPick); return render(); }
    if (t.dataset.f && state.form) {
      const k = t.dataset.f;
      state.form[k] = t.type === 'checkbox' ? t.checked : t.value;
      if (k === 'brand') {
        state.form.asins = new Set();
        loadBrandAsins(t.value).then(() => {
          const r = state.rules[t.value] || {};
          Object.assign(state.form, { pct: r.discount_pct ?? 100, feePctCovered: r.fee_pct_covered !== false, baseCovered: r.fees_covered !== false });
          render();
        }).catch(() => {});
      }
      if (k === 'scope' || k === 'brand') render();
    }
  }
  function onInput(ev) {
    const t = ev.target;
    if (!t.dataset.f || !state.form || t.type === 'checkbox' || t.type === 'radio') return;
    state.form[t.dataset.f] = t.value;
    if (t.dataset.f === 'search') {
      const pos = t.selectionStart;
      render();
      const s = root().querySelector('[data-f="search"]');
      if (s) { s.focus(); try { s.setSelectionRange(pos, pos); } catch {} }
    }
  }

  window.PromoCredits = {
    // init(brandId) on a brand page; init(null, { all: true }) on the Promos page.
    init(brandId, { all = false } = {}) {
      state.mode = all ? 'all' : 'brand';
      state.brandId = brandId || null;
      const el = root();
      if (!el) return;
      if (!el.dataset.wired) {
        el.addEventListener('click', onClick);
        el.addEventListener('change', onChange);
        el.addEventListener('input', onInput);
        el.dataset.wired = '1';
      }
      load();
    },
    onChange: null,
    _state: state,
  };
})();
