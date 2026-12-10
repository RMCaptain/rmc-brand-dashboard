/* Brand promo claims UI (Mike, 2026-12-10) — promos.html (every brand) and
 * brand.html (one brand). Replaces the promo-credit calculator.
 * A claim is worked out elsewhere (the claim chat) and logged here as totals:
 * per marketplace, the discount owed and the deal fees, over the event
 * period(s). Claimed = counted in margin on the event days; draft = not yet
 * sent, not counted; deducted = the brand took it off an invoice.
 * API: /api/promo-claims. Allocation: sync/promoClaims.js.
 */
(function () {
  const SYM = { CAD: 'C$', USD: 'US$', GBP: '£' };
  const MPS = ['CA', 'US', 'UK'];
  const NATIVE = { CA: 'CAD', US: 'USD', UK: 'GBP' };
  const STATUS = {
    draft:    { label: 'Draft',    color: 'var(--text-2)', hint: 'Not sent yet, not in margin' },
    claimed:  { label: 'Claimed',  color: '#fbbf24',       hint: 'Sent to the brand, counted in margin' },
    deducted: { label: 'Deducted', color: '#34d399',       hint: 'Taken off an invoice' },
  };
  const state = { mode: 'all', brandId: null, brands: [], claims: [], filter: { brand: '' }, openId: null, form: null, busy: false, msg: null };

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, cur) => v == null || !Number.isFinite(Number(v)) ? '—' : (v < 0 ? '-' : '') + (SYM[cur] || '') + Math.abs(Number(v)).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = d => d ? new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }) : '';
  const fmtYear = d => d ? String(d).slice(0, 4) : '';
  const range = p => p.start === p.end ? fmtDate(p.start) : `${fmtDate(p.start)} – ${fmtDate(p.end)}`;
  const root = () => document.getElementById('promoClaimsBody');
  const brandName = id => state.brands.find(b => b.id === id)?.name || id;
  const lbl = t => `<label class="block text-xs mb-1" style="color:var(--text-3)">${t}</label>`;
  const n2 = v => Math.round((Number(v) || 0) * 100) / 100;

  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  async function load() {
    try {
      const j = await api('GET', '/api/promo-claims' + (state.mode === 'brand' ? '?brand=' + encodeURIComponent(state.brandId) : ''));
      state.claims = j.claims || [];
      state.brands = j.brands || [];
    } catch (e) { state.msg = { err: true, text: 'Could not load promo claims: ' + e.message }; }
    render();
  }

  async function act(fn, okText) {
    if (state.busy) return;
    state.busy = true; state.msg = { text: 'Saving…' }; render();
    try {
      await fn();
      state.msg = okText ? { text: okText } : null;
      await load();
      if (window.PromoClaims?.onChange) window.PromoClaims.onChange();
    } catch (e) { state.msg = { err: true, text: e.message }; }
    state.busy = false;
    render();
  }

  // ── Form ────────────────────────────────────────────────────────────────
  function blankForm(claim) {
    if (claim) {
      return {
        id: claim.id, brandId: claim.brand_id, name: claim.name, currency: claim.currency, status: claim.status,
        periods: (claim.periods || []).map(p => ({ ...p })),
        lines: (claim.lines || []).map(l => ({ mp: l.mp, period: l.period ?? '', discount: l.discount, fees: l.fees, fx: l.fx ?? '' })),
        notes: claim.notes || '', link: claim.link || '',
        otherAmount: Number(claim.other_amount) ? claim.other_amount : '', otherNote: claim.other_note || '',
      };
    }
    return {
      id: null, brandId: state.mode === 'brand' ? state.brandId : (state.filter.brand || ''), name: '', currency: 'CAD', status: 'claimed',
      periods: [{ label: 'Event 1', start: '', end: '' }],
      lines: [{ mp: 'CA', period: '', discount: '', fees: '', fx: '' }],
      notes: '', link: '', otherAmount: '', otherNote: '',
    };
  }

  function readForm() {
    const f = state.form;
    const q = s => root().querySelector(s);
    if (q('#pcf-brand')) f.brandId = q('#pcf-brand').value;
    f.name = q('#pcf-name').value; f.currency = q('#pcf-cur').value; f.status = q('#pcf-status').value;
    f.notes = q('#pcf-notes').value; f.link = q('#pcf-link').value;
    f.otherAmount = q('#pcf-oa').value; f.otherNote = q('#pcf-on').value;
    f.periods = f.periods.map((p, i) => ({ label: q(`#pcf-pl-${i}`).value, start: q(`#pcf-ps-${i}`).value, end: q(`#pcf-pe-${i}`).value }));
    f.lines = f.lines.map((l, i) => ({ mp: q(`#pcf-lm-${i}`).value, period: q(`#pcf-lp-${i}`).value, discount: q(`#pcf-ld-${i}`).value, fees: q(`#pcf-lf-${i}`).value, fx: q(`#pcf-lx-${i}`).value }));
  }

  function formBody() {
    const f = state.form;
    return {
      brandId: f.brandId, name: f.name, currency: f.currency, status: f.status, notes: f.notes, link: f.link,
      otherAmount: f.otherAmount === '' ? 0 : Number(f.otherAmount), otherNote: f.otherNote,
      periods: f.periods.map(p => ({ label: p.label, start: p.start, end: p.end || p.start })),
      lines: f.lines.filter(l => Number(l.discount) || Number(l.fees)).map(l => ({
        mp: l.mp, period: l.period === '' ? null : Number(l.period), discount: Number(l.discount) || 0, fees: Number(l.fees) || 0,
        fx: l.fx === '' ? null : Number(l.fx),
      })),
    };
  }

  function renderForm() {
    const f = state.form;
    const total = f.lines.reduce((s, l) => s + (Number(l.discount) || 0) + (Number(l.fees) || 0), 0) + (Number(f.otherAmount) || 0);
    const brandSel = state.mode === 'brand' ? '' : `<div>${lbl('Brand')}<select id="pcf-brand" class="rmc-input" style="min-width:180px"><option value="">Pick a brand…</option>${state.brands.map(b => `<option value="${esc(b.id)}" ${b.id === f.brandId ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>`;
    const periodOpts = sel => `<option value="" ${sel === '' || sel == null ? 'selected' : ''}>All periods</option>` + f.periods.map((p, i) => `<option value="${i + 1}" ${String(sel) === String(i + 1) ? 'selected' : ''}>${esc(p.label || 'Event ' + (i + 1))}</option>`).join('');
    return `
      <div class="rmc-card px-4 py-4 mb-5" style="border-color:var(--border-strong, var(--border))">
        <div class="text-sm font-semibold mb-3" style="color:var(--text)">${f.id ? 'Edit claim' : 'Add claim'}</div>
        <div class="flex items-end gap-3 flex-wrap mb-4">
          ${brandSel}
          <div>${lbl('Claim name')}<input id="pcf-name" class="rmc-input" style="min-width:220px" placeholder="BFCM 2026" value="${esc(f.name)}"></div>
          <div>${lbl('Currency (as on the claim)')}<select id="pcf-cur" class="rmc-input">${['CAD', 'USD', 'GBP'].map(c => `<option ${c === f.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
          <div>${lbl('Status')}<select id="pcf-status" class="rmc-input">${['claimed', 'draft'].concat(f.status === 'deducted' ? ['deducted'] : []).map(s => `<option value="${s}" ${s === f.status ? 'selected' : ''}>${STATUS[s].label} — ${STATUS[s].hint}</option>`).join('')}</select></div>
        </div>
        <div class="text-xs font-semibold mb-2" style="color:var(--text-2)">Event periods</div>
        ${f.periods.map((p, i) => `
          <div class="flex items-end gap-3 flex-wrap mb-2">
            <div>${i === 0 ? lbl('Label') : ''}<input id="pcf-pl-${i}" class="rmc-input" style="width:140px" value="${esc(p.label)}"></div>
            <div>${i === 0 ? lbl('Start') : ''}<input id="pcf-ps-${i}" type="date" class="rmc-input" value="${esc(p.start)}"></div>
            <div>${i === 0 ? lbl('End') : ''}<input id="pcf-pe-${i}" type="date" class="rmc-input" value="${esc(p.end)}"></div>
            ${f.periods.length > 1 ? `<button class="btn-ghost text-xs" data-act="rm-period" data-i="${i}">Remove</button>` : ''}
          </div>`).join('')}
        <button class="btn-ghost text-xs mb-4" data-act="add-period">+ Add period</button>
        <div class="text-xs font-semibold mb-2" style="color:var(--text-2)">Amazon amounts per marketplace (in ${esc(f.currency)})</div>
        ${f.lines.map((l, i) => `
          <div class="flex items-end gap-3 flex-wrap mb-2">
            <div>${i === 0 ? lbl('Marketplace') : ''}<select id="pcf-lm-${i}" class="rmc-input">${MPS.map(m => `<option ${m === l.mp ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
            <div>${i === 0 ? lbl('Period') : ''}<select id="pcf-lp-${i}" class="rmc-input">${periodOpts(l.period)}</select></div>
            <div>${i === 0 ? lbl('Discount owed') : ''}<input id="pcf-ld-${i}" type="number" step="0.01" min="0" class="rmc-input" style="width:130px" value="${esc(l.discount)}"></div>
            <div>${i === 0 ? lbl('Deal fees') : ''}<input id="pcf-lf-${i}" type="number" step="0.01" min="0" class="rmc-input" style="width:120px" value="${esc(l.fees)}"></div>
            <div>${i === 0 ? lbl('FX (optional)') : ''}<input id="pcf-lx-${i}" type="number" step="0.0001" min="0" class="rmc-input" style="width:110px" placeholder="${NATIVE[l.mp] === f.currency ? '—' : 'daily rate'}" value="${esc(l.fx)}" title="${esc(f.currency)} per 1 ${NATIVE[l.mp]}, as used on the claim"></div>
            ${f.lines.length > 1 ? `<button class="btn-ghost text-xs" data-act="rm-line" data-i="${i}">Remove</button>` : ''}
          </div>`).join('')}
        <button class="btn-ghost text-xs mb-4" data-act="add-line">+ Add marketplace line</button>
        <div class="flex items-end gap-3 flex-wrap mb-4">
          <div>${lbl(`Other channels, e.g. Walmart (${esc(f.currency)})`)}<input id="pcf-oa" type="number" step="0.01" min="0" class="rmc-input" style="width:150px" value="${esc(f.otherAmount)}"></div>
          <div>${lbl('Which')}<input id="pcf-on" class="rmc-input" style="width:160px" placeholder="Walmart" value="${esc(f.otherNote)}"></div>
          <span class="text-xs pb-2" style="color:var(--text-3)">In the claim total and the deduction, never in Amazon margin</span>
        </div>
        <div class="flex items-end gap-3 flex-wrap mb-4">
          <div style="flex:1;min-width:240px">${lbl('Notes')}<input id="pcf-notes" class="rmc-input w-full" placeholder="Method, fee formula, anything excluded" value="${esc(f.notes)}"></div>
          <div style="flex:1;min-width:240px">${lbl('Link to claim document (optional)')}<input id="pcf-link" class="rmc-input w-full" placeholder="https://…" value="${esc(f.link)}"></div>
        </div>
        <div class="flex items-center gap-3 flex-wrap">
          <button class="btn-primary text-sm" data-act="save" ${state.busy ? 'disabled' : ''}>${f.id ? 'Save changes' : 'Save claim'}</button>
          <button class="btn-ghost text-sm" data-act="cancel">Cancel</button>
          <span class="text-sm" style="color:var(--text-2)">Total ${money(total, f.currency)}</span>
        </div>
      </div>`;
  }

  // ── Detail ──────────────────────────────────────────────────────────────
  function renderDetail(c) {
    const alloc = c.allocation?.lines || [];
    const lines = (c.lines || []).map((l, i) => {
      const a = alloc[i] || {};
      const per = l.period ? (c.periods?.[l.period - 1]?.label || `Period ${l.period}`) : 'All periods';
      const spread = a.basis === 'sales' ? `${a.days}d × ${a.asins} ASINs, by sales` : a.basis === 'units' ? `${a.days}d × ${a.asins} ASINs, by units` : a.basis === 'even' ? `${a.days}d, evenly (no sales yet)` : 'not spread — no ASINs';
      const fx = a.currency && a.currency !== c.currency ? `${a.fx ?? '—'}${a.fxSource && a.fxSource !== 'claim' ? ' (' + a.fxSource + ')' : ''}` : '—';
      return `<tr>
        <td>${esc(l.mp)}</td><td>${esc(per)}</td>
        <td class="text-right">${money(l.discount, c.currency)}</td><td class="text-right">${money(l.fees, c.currency)}</td>
        <td class="text-right">${money(n2(l.discount) + n2(l.fees), c.currency)}</td>
        <td class="text-right">${fx}</td>
        <td class="text-right">${a.currency && a.currency !== c.currency ? money(n2((a.discountNative || 0) + (a.feesNative || 0)), a.currency) : '—'}</td>
        <td style="color:var(--text-3)">${c.status === 'draft' ? 'not counted (draft)' : esc(spread)}</td>
      </tr>`;
    }).join('');
    const deducting = state.deductFor === c.id;
    return `
      <tr><td colspan="7" style="background:rgba(255,255,255,0.02)">
        <div class="px-2 py-3">
          <div class="text-xs mb-2" style="color:var(--text-3)">${(c.periods || []).map(p => `${esc(p.label)}: ${range(p)}, ${fmtYear(p.start)}`).join(' · ')}</div>
          <div class="overflow-x-auto"><table class="rmc-table text-xs mb-3">
            <thead><tr><th>MP</th><th>Period</th><th class="text-right">Discount owed</th><th class="text-right">Deal fees</th><th class="text-right">Line total</th><th class="text-right">FX</th><th class="text-right">Native</th><th>In margin</th></tr></thead>
            <tbody>${lines}${Number(c.other_amount) ? `<tr><td colspan="4">${esc(c.other_note || 'Other channels')}</td><td class="text-right">${money(c.other_amount, c.currency)}</td><td></td><td></td><td style="color:var(--text-3)">not in margin</td></tr>` : ''}</tbody>
          </table></div>
          ${c.notes ? `<div class="text-xs mb-2" style="color:var(--text-2);white-space:pre-wrap">${esc(c.notes)}</div>` : ''}
          ${c.link ? `<div class="text-xs mb-2"><a href="${esc(c.link)}" target="_blank" rel="noopener" style="color:var(--brand)">Claim document ↗</a></div>` : ''}
          ${c.status === 'deducted' ? `<div class="text-xs mb-2" style="color:#34d399">Deducted ${money(c.actual_amount, c.currency)}${c.invoice_ref ? ' on invoice ' + esc(c.invoice_ref) : ''}${n2(c.actual_amount) !== n2(c.total) ? ` (claimed ${money(c.total, c.currency)}; margin uses the deducted amount)` : ''}</div>` : ''}
          <div class="text-xs mb-3" style="color:var(--text-3)">Logged by ${esc(c.created_by || '—')}${c.updated_by && c.updated_by !== c.created_by ? ' · last edit ' + esc(c.updated_by) : ''}</div>
          ${deducting ? `
            <div class="flex items-end gap-3 flex-wrap mb-3">
              <div>${lbl(`Amount deducted (${esc(c.currency)})`)}<input id="pcd-amt" type="number" step="0.01" min="0" class="rmc-input" style="width:140px" value="${esc(c.actual_amount ?? c.total)}"></div>
              <div>${lbl('Invoice #')}<input id="pcd-inv" class="rmc-input" style="width:140px" value="${esc(c.invoice_ref || '')}"></div>
              <button class="btn-primary text-xs" data-act="deduct-save" data-id="${c.id}">Mark deducted</button>
              <button class="btn-ghost text-xs" data-act="deduct-cancel">Cancel</button>
            </div>` : ''}
          <div class="flex items-center gap-2 flex-wrap">
            ${c.status === 'draft' ? `<button class="btn-primary text-xs" data-act="status" data-id="${c.id}" data-status="claimed">Mark claimed (sent)</button>` : ''}
            ${c.status !== 'deducted' && !deducting ? `<button class="btn-ghost text-xs" data-act="deduct" data-id="${c.id}">Mark deducted…</button>` : ''}
            ${c.status === 'deducted' ? `<button class="btn-ghost text-xs" data-act="status" data-id="${c.id}" data-status="claimed">Back to claimed</button>` : ''}
            ${c.status === 'claimed' ? `<button class="btn-ghost text-xs" data-act="status" data-id="${c.id}" data-status="draft">Back to draft</button>` : ''}
            <button class="btn-ghost text-xs" data-act="edit" data-id="${c.id}">Edit</button>
            <button class="btn-ghost text-xs" data-act="delete" data-id="${c.id}" style="color:#f87171">Delete</button>
          </div>
        </div>
      </td></tr>`;
  }

  function render() {
    const el = root();
    if (!el) return;
    const list = state.claims.filter(c => !state.filter.brand || c.brand_id === state.filter.brand);
    const outstanding = {};
    for (const c of list) if (c.status === 'claimed') outstanding[c.currency] = (outstanding[c.currency] || 0) + Number(c.total || 0);
    const msg = state.msg ? `<div class="text-xs mb-3" style="color:${state.msg.err ? '#f87171' : 'var(--text-2)'}">${esc(state.msg.text)}</div>` : '';
    const filter = state.mode === 'brand' ? '' : `<div>${lbl('Brand')}<select id="pc-filter" class="rmc-input" style="min-width:180px"><option value="">All brands</option>${state.brands.filter(b => state.claims.some(c => c.brand_id === b.id) || b.id === state.filter.brand).map(b => `<option value="${esc(b.id)}" ${b.id === state.filter.brand ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>`;
    const rows = list.map(c => {
      const st = STATUS[c.status] || STATUS.claimed;
      const mps = [...new Set((c.lines || []).map(l => l.mp))].join(', ');
      const periods = (c.periods || []).map(range).join(', ') + (c.periods?.[0] ? ', ' + fmtYear(c.periods[0].start) : '');
      const shown = c.status === 'deducted' && c.actual_amount != null ? c.actual_amount : c.total;
      return `<tr style="cursor:pointer" data-act="open" data-id="${c.id}">
          ${state.mode === 'brand' ? '' : `<td>${esc(brandName(c.brand_id))}</td>`}
          <td style="color:var(--text)">${esc(c.name)}</td>
          <td>${esc(periods)}</td>
          <td>${esc(mps)}</td>
          <td class="text-right" style="color:var(--text)">${money(shown, c.currency)}</td>
          <td><span style="color:${st.color}" title="${esc(st.hint)}">${st.label}</span></td>
          <td class="text-right" style="color:var(--text-3)">${state.openId === c.id ? '▾' : '▸'}</td>
        </tr>${state.openId === c.id ? renderDetail(c) : ''}`;
    }).join('');
    el.innerHTML = `
      ${msg}
      ${state.form ? renderForm() : ''}
      <div class="flex items-end gap-3 flex-wrap mb-4">
        ${filter}
        ${state.form ? '' : `<button class="btn-ghost text-sm" data-act="new">+ Add claim manually</button>`}
        <span class="text-xs" style="color:var(--text-3)">Fastest: in the chat where you build the claim, ask Claude to log it with the RMC App connector.</span>
      </div>
      ${list.length ? `<div class="overflow-x-auto"><table class="rmc-table text-sm">
        <thead><tr>${state.mode === 'brand' ? '' : '<th>Brand</th>'}<th>Claim</th><th>Periods</th><th>MPs</th><th class="text-right">Total</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : `<div class="text-sm py-4" style="color:var(--text-2)">No promo claims logged${state.filter.brand ? ' for this brand' : ''} yet.</div>`}
      ${Object.keys(outstanding).length ? `<div class="text-xs mt-3" style="color:var(--text-3)">Claimed, not yet deducted: ${Object.entries(outstanding).map(([cur, v]) => money(v, cur)).join(' · ')}</div>` : ''}
      <div class="text-xs mt-2" style="color:var(--text-3)">Claimed and deducted claims count in margin on the event days, spread over the brand's sales. Deal fees count as a cost and a credit, so the discount is the margin lift.</div>`;
  }

  function onClick(e) {
    const t = e.target.closest('[data-act]');
    if (!t || !root()?.contains(t)) return;
    const a = t.dataset.act, id = t.dataset.id;
    if (t.tagName === 'BUTTON') e.preventDefault();
    if (a === 'open') { state.openId = state.openId === id ? null : id; state.deductFor = null; return render(); }
    if (a === 'new') { state.form = blankForm(); state.msg = null; return render(); }
    if (a === 'cancel') { state.form = null; return render(); }
    if (a === 'edit') { state.form = blankForm(state.claims.find(c => c.id === id)); window.scrollTo({ top: root().getBoundingClientRect().top + window.scrollY - 80, behavior: 'smooth' }); return render(); }
    if (a === 'add-period') { readForm(); state.form.periods.push({ label: `Event ${state.form.periods.length + 1}`, start: '', end: '' }); return render(); }
    if (a === 'rm-period') { readForm(); const i = +t.dataset.i; state.form.periods.splice(i, 1); state.form.lines.forEach(l => { if (l.period !== '' && +l.period === i + 1) l.period = ''; else if (l.period !== '' && +l.period > i + 1) l.period = String(+l.period - 1); }); return render(); }
    if (a === 'add-line') { readForm(); state.form.lines.push({ mp: 'CA', period: '', discount: '', fees: '', fx: '' }); return render(); }
    if (a === 'rm-line') { readForm(); state.form.lines.splice(+t.dataset.i, 1); return render(); }
    if (a === 'save') {
      readForm();
      const f = state.form, body = formBody();
      if (!body.brandId) { state.msg = { err: true, text: 'Pick a brand.' }; return render(); }
      return act(async () => {
        if (f.id) { const { brandId, ...rest } = body; await api('PUT', `/api/promo-claims/${f.id}`, state.mode === 'brand' ? rest : body); }
        else { const out = await api('POST', '/api/promo-claims', body); state.openId = out.claim?.id || null; }
        state.form = null;
      }, f.id ? 'Claim updated.' : 'Claim saved.');
    }
    if (a === 'status') return act(() => api('PUT', `/api/promo-claims/${id}`, { status: t.dataset.status }), 'Status updated.');
    if (a === 'deduct') { state.deductFor = id; return render(); }
    if (a === 'deduct-cancel') { state.deductFor = null; return render(); }
    if (a === 'deduct-save') {
      const amt = root().querySelector('#pcd-amt').value, inv = root().querySelector('#pcd-inv').value;
      return act(async () => { await api('PUT', `/api/promo-claims/${id}`, { status: 'deducted', actualAmount: amt === '' ? null : Number(amt), invoiceRef: inv }); state.deductFor = null; }, 'Marked deducted.');
    }
    if (a === 'delete') {
      const c = state.claims.find(x => x.id === id);
      if (!confirm(`Delete "${c?.name}" for ${brandName(c?.brand_id)}? Its credit comes out of margin.`)) return;
      return act(async () => { await api('DELETE', `/api/promo-claims/${id}`); state.openId = null; }, 'Claim deleted.');
    }
  }

  function onChange(e) {
    if (e.target.id === 'pc-filter') { state.filter.brand = e.target.value; state.openId = null; return render(); }
    if (state.form && (e.target.id === 'pcf-cur' || /^pcf-lm-/.test(e.target.id))) { readForm(); render(); }
  }

  let wired = false;
  function init(brandId, opts = {}) {
    state.mode = brandId ? 'brand' : 'all';
    state.brandId = brandId || null;
    if (opts.brand) state.filter.brand = opts.brand;
    if (!wired) { document.addEventListener('click', onClick); document.addEventListener('change', onChange); wired = true; }
    load();
  }

  window.PromoClaims = { init, _state: state, onChange: null };
})();
