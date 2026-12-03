/* Brand promo credits — brand page card (Mike, 2026-12-03).
 * Brands reimburse event discounts + event fees as a deduction on the next
 * due invoice. Terms per brand; each event drafts a claim from real sales,
 * the team confirms the actual deduction, and the credit lands in margin on
 * the event days. API: /api/promo-credits/*. Server math: sync/promoCredits.js.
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
  const state = { brandId: null, brandName: '', rule: null, events: [], openId: null, creating: false, busy: false, msg: null };

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, cur) => v == null ? '—' : (v < 0 ? '-' : '') + (SYM[cur] || '') + Math.abs(v).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = d => d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const el = () => document.getElementById('promoCreditsBody');
  const val = id => document.getElementById(id)?.value ?? '';

  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  async function load() {
    try {
      const j = await api('GET', `/api/promo-credits/${encodeURIComponent(state.brandId)}`);
      state.rule = j.rule; state.events = j.events || [];
    } catch (e) { state.msg = { err: true, text: 'Could not load promo credits: ' + e.message }; }
    render();
  }

  async function act(fn, okText) {
    if (state.busy) return;
    state.busy = true; state.msg = { text: 'Working… (drafting reads the event\'s sales)' }; render();
    try { await fn(); state.msg = okText ? { text: okText } : null; await load(); if (window.PromoCredits?.onChange) window.PromoCredits.onChange(); }
    catch (e) { state.msg = { err: true, text: e.message }; }
    finally { state.busy = false; render(); }
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  function saveRule() {
    act(() => api('PUT', `/api/promo-credits/${encodeURIComponent(state.brandId)}/rule`, {
      discountPct: Number(val('pcRulePct')), feesCovered: document.getElementById('pcRuleFees').checked, notes: val('pcRuleNotes'),
    }), 'Terms saved. New events start from these terms.');
  }
  function createEvent() {
    act(async () => {
      const j = await api('POST', `/api/promo-credits/${encodeURIComponent(state.brandId)}/events`, {
        name: val('pcNewName'), mp: val('pcNewMp'), start: val('pcNewStart'), end: val('pcNewEnd'),
        baselineFrom: val('pcNewBFrom') || null, baselineTo: val('pcNewBTo') || null,
        eventFees: val('pcNewFees') || 0, cap: val('pcNewCap') || null,
      });
      state.creating = false; state.openId = j.event?.id || null;
    }, 'Event drafted.');
  }
  function saveSettings(id) {
    act(() => api('PUT', `/api/promo-credits/events/${id}`, {
      name: val('pcEdName'), start: val('pcEdStart'), end: val('pcEdEnd'),
      baselineFrom: val('pcEdBFrom') || null, baselineTo: val('pcEdBTo') || null,
      discountPct: Number(val('pcEdPct')), feesCovered: document.getElementById('pcEdFeesCov').checked,
      eventFees: val('pcEdFees') || 0, cap: val('pcEdCap') === '' ? null : val('pcEdCap'), notes: val('pcEdNotes'),
    }), 'Saved and recalculated.');
  }
  function saveLines(id) {
    const overrides = {}, excluded = [];
    document.querySelectorAll('[data-pc-base]').forEach(i => { if (i.value !== '') overrides[i.dataset.pcBase] = Number(i.value); });
    document.querySelectorAll('[data-pc-inc]').forEach(c => { if (!c.checked) excluded.push(c.dataset.pcInc); });
    act(() => api('PUT', `/api/promo-credits/events/${id}`, { baseOverrides: overrides, excludedAsins: excluded }), 'Prices saved and recalculated.');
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
    if (!confirm(`Delete "${ev?.name}"? Its credit comes out of margin.`)) return;
    act(async () => { await api('DELETE', `/api/promo-credits/events/${id}`); state.openId = null; }, 'Event deleted.');
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function render() {
    const root = el();
    if (!root) return;
    const r = state.rule;
    const msg = state.msg ? `<div class="text-xs mb-3" style="color:${state.msg.err ? '#f87171' : 'var(--text-2)'}">${esc(state.msg.text)}</div>` : '';
    const rule = `
      <div class="flex items-end gap-3 flex-wrap mb-3">
        <div><label class="block text-xs mb-1" style="color:var(--text-3)">Brand covers (% of discount)</label>
          <input id="pcRulePct" type="number" min="0" max="100" step="1" class="rmc-input" style="width:110px" value="${esc(r?.discount_pct ?? 100)}"></div>
        <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcRuleFees" type="checkbox" ${r?.fees_covered === false ? '' : 'checked'}> Covers event fees</label>
        <div class="flex-1" style="min-width:200px"><label class="block text-xs mb-1" style="color:var(--text-3)">Deal notes</label>
          <input id="pcRuleNotes" type="text" class="rmc-input w-full" placeholder="e.g. 100% of BF/CM discount, deducted from next PO invoice" value="${esc(r?.notes || '')}"></div>
        <button class="btn-ghost" style="font-size:12px" data-pc="saveRule">Save terms</button>
      </div>
      <div class="text-xs mb-4" style="color:var(--text-3)">${r ? `Terms set by ${esc(r.updated_by || 'team')} on ${fmtDate(String(r.updated_at).slice(0, 10))}.` : 'No terms saved yet: new events default to 100% of the discount plus event fees.'}
        Keep product costs at the full invoice price. The deduction is counted here; entering the lower, deducted price as product cost counts it twice.</div>`;

    const rows = state.events.map(e => {
      const st = STATUS[e.status] || STATUS.draft;
      const open = state.openId === e.id;
      return `<tr style="border-top:1px solid var(--border);${open ? 'background:rgba(255,255,255,0.03)' : ''}" class="cursor-pointer" data-pc="open" data-id="${e.id}">
        <td class="px-3 py-2" style="color:var(--text)">${esc(e.name)}</td>
        <td class="px-3 py-2">${MP_CODE[e.mp_id] || e.mp_id}</td>
        <td class="px-3 py-2">${fmtDate(e.start_date)} – ${fmtDate(e.end_date)}</td>
        <td class="px-3 py-2"><span style="color:${st.color}" title="${st.hint}">${st.label}</span></td>
        <td class="px-3 py-2 text-right">${money(Number(e.draft_total), e.currency)}</td>
        <td class="px-3 py-2 text-right">${e.actual_amount != null ? money(Number(e.actual_amount), e.currency) : '—'}</td>
        <td class="px-3 py-2">${esc(e.invoice_ref || '')}</td>
        <td class="px-3 py-2 text-right" style="color:var(--brand)">${open ? 'Close' : 'Open'}</td>
      </tr>`;
    }).join('');
    const table = state.events.length ? `
      <div class="overflow-x-auto"><table class="w-full text-xs" style="color:var(--text-2)">
        <thead><tr style="color:var(--text-3)"><th class="px-3 py-2 text-left font-medium">Event</th><th class="px-3 py-2 text-left font-medium">Mkt</th><th class="px-3 py-2 text-left font-medium">Dates</th><th class="px-3 py-2 text-left font-medium">Status</th><th class="px-3 py-2 text-right font-medium">Claim</th><th class="px-3 py-2 text-right font-medium">Deducted</th><th class="px-3 py-2 text-left font-medium">Invoice</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : `<p class="text-xs" style="color:var(--text-3)">No events yet.</p>`;

    const today = new Date().toISOString().slice(0, 10);
    const create = state.creating ? `
      <div class="mt-4 p-3" style="border:1px solid var(--border);border-radius:8px">
        <div class="flex items-end gap-3 flex-wrap">
          ${inp('pcNewName', 'Event', 'text', '', 'Black Friday / Cyber Monday 2026', 220)}
          <div><label class="block text-xs mb-1" style="color:var(--text-3)">Marketplace</label>
            <select id="pcNewMp" class="rmc-input" style="width:90px">${MPS.map(c => `<option>${c}</option>`).join('')}</select></div>
          ${inp('pcNewStart', 'Start', 'date', '', '', 150, today)}
          ${inp('pcNewEnd', 'End', 'date', '', '', 150, today)}
          ${inp('pcNewBFrom', 'Normal price from', 'date', '', '', 150, today)}
          ${inp('pcNewBTo', 'Normal price to', 'date', '', '', 150, today)}
          ${inp('pcNewFees', 'Event fees', 'number', '', '0.00', 110)}
          ${inp('pcNewCap', 'Cap (optional)', 'number', '', 'none', 110)}
          <button class="btn-primary" style="font-size:12px" data-pc="create">Create + draft</button>
          <button class="btn-ghost" style="font-size:12px" data-pc="cancelCreate">Cancel</button>
        </div>
        <p class="text-xs mt-2" style="color:var(--text-3)">Normal price window is optional: blank uses the 14 days before the event. Set it earlier when the run-up was already discounted. Fees and cap are in the marketplace's currency.</p>
      </div>` : `<button class="btn-primary mt-4" style="font-size:12px" data-pc="newEvent">New event</button>`;

    const open = state.events.find(e => e.id === state.openId);
    root.innerHTML = msg + rule + table + create + (open ? detail(open) : '');
  }

  function inp(id, label, type, value, ph, w, max) {
    return `<div><label class="block text-xs mb-1" style="color:var(--text-3)">${label}</label>
      <input id="${id}" type="${type}" ${type === 'number' ? 'step="0.01" min="0"' : ''} ${max ? `max="${max}"` : ''} class="rmc-input" style="width:${w}px" placeholder="${esc(ph)}" value="${esc(value ?? '')}"></div>`;
  }

  function detail(e) {
    const cur = e.currency;
    const lines = e.lines || [];
    const inc = lines.filter(l => !l.excluded);
    const sum = k => inc.reduce((s, l) => s + (Number(l[k]) || 0), 0);
    const needs = inc.filter(l => l.baseSource === 'missing' && l.units > 0);
    const stat = (lbl, v, color) => `<div><p class="text-xs" style="color:var(--text-3)">${lbl}</p><p class="text-sm font-semibold" style="color:${color || 'var(--text)'}">${v}</p></div>`;
    const credited = sum('credit');
    const st = STATUS[e.status] || STATUS.draft;
    const strip = `
      <div class="grid gap-4 mt-5 mb-4" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr))">
        ${stat('Units', sum('units').toLocaleString())}
        ${stat('Sales', money(sum('sales'), cur))}
        ${stat('Discount given', money(sum('discount'), cur))}
        ${stat('Promotions', money(sum('promo'), cur))}
        ${stat(`Covered (${Number(e.discount_pct)}%)`, money(Number(e.discount_pct) / 100 * (sum('discount') + sum('promo')), cur))}
        ${stat('Event fees', e.fees_covered ? money(Number(e.event_fees), cur) : 'not covered')}
        ${stat('Claim', money(Number(e.draft_total), cur), '#34d399')}
        ${stat('In margin', money(credited, cur) + (e.status === 'deducted' ? '' : ' est.'), '#34d399')}
      </div>`;
    const status = e.status === 'deducted'
      ? `<div class="flex items-center gap-3 flex-wrap text-xs" style="color:var(--text-2)">Deducted ${money(Number(e.actual_amount), cur)}${e.invoice_ref ? ' on invoice ' + esc(e.invoice_ref) : ''}.
          <button class="btn-ghost" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="claimed">Undo deduction</button></div>`
      : `<div class="flex items-end gap-3 flex-wrap">
          ${e.status === 'draft' ? `<button class="btn-ghost" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="claimed">Mark claimed (sent to brand)</button>`
            : `<button class="btn-ghost" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="draft">Back to draft</button>`}
          ${inp('pcDedAmt', `Amount deducted (${cur})`, 'number', '', Number(e.draft_total).toFixed(2), 150)}
          ${inp('pcDedInv', 'Invoice #', 'text', e.invoice_ref || '', '', 130)}
          <button class="btn-primary" style="font-size:12px" data-pc="status" data-id="${e.id}" data-status="deducted">Confirm deduction</button>
        </div>`;
    const settings = `
      <details class="mt-4"><summary class="text-xs cursor-pointer" style="color:var(--text-2)">Event settings</summary>
        <div class="flex items-end gap-3 flex-wrap mt-3">
          ${inp('pcEdName', 'Event', 'text', e.name, '', 220)}
          ${inp('pcEdStart', 'Start', 'date', e.start_date, '', 150)}
          ${inp('pcEdEnd', 'End', 'date', e.end_date, '', 150)}
          ${inp('pcEdBFrom', 'Normal price from', 'date', e.baseline_from || '', '', 150)}
          ${inp('pcEdBTo', 'Normal price to', 'date', e.baseline_to || '', '', 150)}
          <div><label class="block text-xs mb-1" style="color:var(--text-3)">Covers %</label>
            <input id="pcEdPct" type="number" min="0" max="100" class="rmc-input" style="width:80px" value="${esc(e.discount_pct)}"></div>
          <label class="flex items-center gap-2 text-xs pb-2" style="color:var(--text-2)"><input id="pcEdFeesCov" type="checkbox" ${e.fees_covered ? 'checked' : ''}> Fees covered</label>
          ${inp('pcEdFees', 'Event fees', 'number', e.event_fees, '0.00', 110)}
          ${inp('pcEdCap', 'Cap', 'number', e.cap ?? '', 'none', 110)}
          <div class="flex-1" style="min-width:200px"><label class="block text-xs mb-1" style="color:var(--text-3)">Notes</label>
            <input id="pcEdNotes" type="text" class="rmc-input w-full" value="${esc(e.notes || '')}"></div>
          <button class="btn-primary" style="font-size:12px" data-pc="saveSettings" data-id="${e.id}">Save + recalculate</button>
        </div>
      </details>`;
    const lineRows = lines.map(l => `
      <tr style="border-top:1px solid var(--border);${l.excluded ? 'opacity:0.45' : ''}">
        <td class="px-2 py-1.5"><input type="checkbox" data-pc-inc="${l.asin}" ${l.excluded ? '' : 'checked'} title="Include in the claim"></td>
        <td class="px-2 py-1.5 font-mono">${l.asin}</td>
        <td class="px-2 py-1.5" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(l.title || '')}">${esc(l.title || '')}</td>
        <td class="px-2 py-1.5 text-right">${l.units}</td>
        <td class="px-2 py-1.5 text-right">${money(l.sales, cur)}</td>
        <td class="px-2 py-1.5 text-right"><input type="number" step="0.01" min="0" data-pc-base="${l.asin}" class="rmc-input text-right" style="width:90px;padding:2px 6px;${l.baseSource === 'missing' && !l.excluded ? 'border-color:#fbbf24' : ''}"
          value="${l.baseSource === 'override' ? l.basePrice : ''}" placeholder="${l.baselinePrice != null ? l.baselinePrice.toFixed(2) : 'needed'}" title="${l.baselinePrice != null ? `Average over the normal-price window (${l.baselineUnits} units). Type a price to override.` : 'Too few sales in the normal-price window. Type the normal price.'}"></td>
        <td class="px-2 py-1.5 text-right">${money(l.eventPrice, cur)}</td>
        <td class="px-2 py-1.5 text-right">${money(l.discount, cur)}</td>
        <td class="px-2 py-1.5 text-right">${money(l.promo, cur)}</td>
        <td class="px-2 py-1.5 text-right" style="color:#34d399">${money(l.credit, cur)}</td>
      </tr>`).join('');
    return `
      <div class="mt-5 pt-4" style="border-top:1px solid var(--border)">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div><span class="text-sm font-semibold" style="color:var(--text)">${esc(e.name)}</span>
            <span class="text-xs ml-2" style="color:var(--text-3)">${MP_CODE[e.mp_id] || ''} · ${fmtDate(e.start_date)} – ${fmtDate(e.end_date)} · <span style="color:${st.color}">${st.label}</span> · calculated ${e.computed_at ? new Date(e.computed_at).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}</span></div>
          <div class="flex gap-2">
            <a class="btn-ghost" style="font-size:12px" href="/api/promo-credits/events/${e.id}/claim.csv">Claim sheet (CSV)</a>
            <button class="btn-ghost" style="font-size:12px" data-pc="recalc" data-id="${e.id}">Recalculate</button>
            <button class="btn-ghost" style="font-size:12px;color:#f87171" data-pc="delete" data-id="${e.id}">Delete</button>
          </div>
        </div>
        ${strip}
        ${needs.length ? `<p class="text-xs mb-3" style="color:#fbbf24">${needs.length} product${needs.length > 1 ? 's' : ''} sold during the event with too little history for a normal price. Type one in the highlighted boxes or the discount on ${needs.length > 1 ? 'them' : 'it'} counts as zero.</p>` : ''}
        ${status}
        ${settings}
        <div class="overflow-x-auto mt-4"><table class="w-full text-xs" style="color:var(--text-2)">
          <thead><tr style="color:var(--text-3)"><th></th><th class="px-2 py-1.5 text-left font-medium">ASIN</th><th class="px-2 py-1.5 text-left font-medium">Product</th><th class="px-2 py-1.5 text-right font-medium">Units</th><th class="px-2 py-1.5 text-right font-medium">Sales</th><th class="px-2 py-1.5 text-right font-medium">Normal price</th><th class="px-2 py-1.5 text-right font-medium">Avg event price</th><th class="px-2 py-1.5 text-right font-medium">Discount</th><th class="px-2 py-1.5 text-right font-medium">Promotions</th><th class="px-2 py-1.5 text-right font-medium">Credit</th></tr></thead>
          <tbody>${lineRows || '<tr><td colspan="10" class="px-2 py-3" style="color:var(--text-3)">No sales in the event window yet.</td></tr>'}</tbody></table></div>
        ${lines.length ? `<button class="btn-ghost mt-3" style="font-size:12px" data-pc="saveLines" data-id="${e.id}">Save prices + inclusions</button>` : ''}
      </div>`;
  }

  function onClick(ev) {
    const t = ev.target.closest('[data-pc]');
    if (!t || state.busy) return;
    const id = t.dataset.id;
    switch (t.dataset.pc) {
      case 'saveRule': return saveRule();
      case 'newEvent': state.creating = true; state.msg = null; return render();
      case 'cancelCreate': state.creating = false; return render();
      case 'create': return createEvent();
      case 'open': state.openId = state.openId === id ? null : id; state.msg = null; return render();
      case 'saveSettings': return saveSettings(id);
      case 'saveLines': return saveLines(id);
      case 'status': return setStatus(id, t.dataset.status);
      case 'recalc': return recalc(id);
      case 'delete': return del(id);
    }
  }

  window.PromoCredits = {
    init(brandId, brandName) {
      state.brandId = brandId; state.brandName = brandName || brandId;
      const root = el();
      if (!root) return;
      if (!root.dataset.wired) { root.addEventListener('click', onClick); root.dataset.wired = '1'; }
      load();
    },
    onChange: null,
  };
})();
