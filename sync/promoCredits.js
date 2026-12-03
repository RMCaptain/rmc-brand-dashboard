'use strict';
/**
 * Brand promo credits (Mike, 2026-12-03).
 *
 * Brands reimburse RMC for event discounts (Black Friday, Cyber Monday, Prime
 * Day...) plus the event's fees, as a deduction on the next due invoice. Terms
 * are negotiated per brand (promo_credit_rules). An event drafts its claim
 * from real sales and the credit is allocated per ASIN per event day
 * (promo_credit_daily), so it lands in margin on the days the discount was
 * given. The range builder reads promo_credit_daily and adds the credit as
 * its own income line (slice.promoCredit).
 *
 * Why price drops and not Sellerboard's PromoValue: BF/CM 2026 deals were
 * almost all straight price cuts. PromoValue caught C$87 for Zellies CA over
 * Nov 27 - Dec 1; event price vs the prior 14 days found C$4,252.
 *
 * Draft per ASIN per event day:
 *   discount = max(0, normalPrice - eventDayPrice) x units   (drops under 1% are noise)
 *   promo    = Sellerboard promo value (coupons / promotions), positive = given away
 *   credit   = pct x (discount + promo) + fee share (when the brand covers fees)
 *   normalPrice = average realized price over the baseline window before the
 *                 event (>= 3 units), or the team's override.
 * A cap scales every allocation down; a confirmed deduction (status
 * 'deducted' + actual_amount) rescales the allocation to the real number.
 *
 * Money is native marketplace currency throughout. Sales come from
 * Sellerboard per marketplace-day where it has rows for the brand, else
 * Amazon (daily_metrics_mp) — the same source rule as the resolver.
 */

const NOISE_PCT = 0.01;       // a price "drop" under 1% is rounding, not a discount
const MIN_BASE_UNITS = 3;     // fewer baseline units = no reliable normal price

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function baselineWindow(ev) {
  // Explicit window wins: the days right before an event can already be
  // discounted (Amazon's Black Friday Week opened Nov 20 2026), which would
  // drag the "normal" price down.
  if (ev.baseline_from && ev.baseline_to && ev.baseline_from <= ev.baseline_to) return { from: ev.baseline_from, to: ev.baseline_to };
  const days = Math.max(1, Math.min(90, parseInt(ev.baseline_days, 10) || 14));
  return { from: addDays(ev.start_date, -days), to: addDays(ev.start_date, -1) };
}

/** Inclusive day count of an event. */
function eventDays(ev) {
  return Math.max(1, Math.round((Date.parse(ev.end_date + 'T00:00:00Z') - Date.parse(ev.start_date + 'T00:00:00Z')) / 86400000) + 1);
}

// Round each row to cents and put the residual on the largest row, so the
// rows always sum to the exact total (a confirmed C$100 deduction lands as
// C$100.00, not C$100.01).
function centsExact(values) {
  const target = r2(values.reduce((s, v) => s + v, 0));
  const out = values.map(r2);
  const residual = r2(target - out.reduce((s, v) => s + v, 0));
  if (residual && out.length) {
    let k = 0;
    for (let i = 1; i < out.length; i++) if (Math.abs(out[i]) > Math.abs(out[k])) k = i;
    out[k] = r2(out[k] + residual);
  }
  return out;
}

/**
 * Pure draft calculation.
 * @param ev    event row: start_date, end_date, baseline window, scope
 *              ('catalog' | 'asins') + asins, discount_pct + asin_pct
 *              overrides, base_overrides, excluded_asins, cap, deal fees
 *              (fee_pct of deal sales, fee_daily x fee_days, event_fees =
 *              flat per event) with fee_pct_covered / fees_covered (base
 *              fees), status, actual_amount
 * @param rows  [{ date, asin, units, sales, promo }] covering baseline + event
 * @returns { lines, daily: [{date, asin, amount, feeCost}], totals }
 *
 * Deal fees are a real Amazon cost that the per-product feed never carries,
 * so the event books them as a cost (feeCost) AND credits the share the brand
 * covers. Covered or not, margin ends up right.
 */
function computeEvent(ev, rows, { titles = {} } = {}) {
  const { from: bFrom, to: bTo } = baselineWindow(ev);
  const excluded = new Set((ev.excluded_asins || []).map(a => String(a).toUpperCase()));
  const scoped = ev.scope === 'asins' ? new Set((ev.asins || []).map(a => String(a).toUpperCase())) : null;
  const overrides = {};
  for (const [a, v] of Object.entries(ev.base_overrides || {})) {
    if (v != null && v !== '' && Number(v) > 0) overrides[a.toUpperCase()] = Number(v);
  }
  const clampPct = v => Math.max(0, Math.min(100, num(v))) / 100;
  const pct = clampPct(ev.discount_pct ?? 100);
  const asinPct = {};
  for (const [a, v] of Object.entries(ev.asin_pct || {})) {
    if (v != null && v !== '' && Number.isFinite(Number(v))) asinPct[a.toUpperCase()] = clampPct(v);
  }

  const base = {};      // asin -> { units, sales }
  const evDays = {};    // asin -> date -> { units, sales, promo }
  for (const r of rows || []) {
    const asin = String(r.asin || '').toUpperCase();
    if (!asin || (scoped && !scoped.has(asin))) continue;
    const units = num(r.units), sales = num(r.sales), promo = num(r.promo);
    if (r.date >= bFrom && r.date <= bTo) {
      if (units > 0 && sales > 0) {
        const b = base[asin] || (base[asin] = { units: 0, sales: 0 });
        b.units += units; b.sales += sales;
      }
    } else if (r.date >= ev.start_date && r.date <= ev.end_date) {
      if (units === 0 && sales === 0 && promo === 0) continue;
      const d = (evDays[asin] || (evDays[asin] = {}));
      const e = d[r.date] || (d[r.date] = { units: 0, sales: 0, promo: 0 });
      e.units += units; e.sales += sales; e.promo += promo;
    }
  }
  // Picked ASINs with no event sales still show (zero line) so the team sees them.
  if (scoped) for (const a of scoped) if (!evDays[a]) evDays[a] = {};

  const lines = [];
  const alloc = [];   // { date, asin, given, sales, pct }
  for (const [asin, days] of Object.entries(evDays)) {
    const b = base[asin];
    const calcBase = b && b.units >= MIN_BASE_UNITS ? b.sales / b.units : null;
    const basePrice = overrides[asin] ?? calcBase;
    const baseSource = overrides[asin] != null ? 'override' : calcBase != null ? 'baseline' : 'missing';
    const isExcluded = excluded.has(asin);
    const linePct = asinPct[asin] ?? pct;
    let units = 0, sales = 0, discount = 0, promo = 0;
    for (const [date, e] of Object.entries(days)) {
      units += e.units; sales += e.sales; promo += e.promo;
      let disc = 0;
      if (basePrice != null && e.units > 0) {
        const dpu = basePrice - e.sales / e.units;
        if (dpu > basePrice * NOISE_PCT) disc = dpu * e.units;
      }
      discount += disc;
      if (!isExcluded) alloc.push({ date, asin, given: disc + e.promo, sales: e.sales, pct: linePct });
    }
    lines.push({
      asin, title: titles[asin] || null, units, sales: r2(sales),
      basePrice: basePrice != null ? r2(basePrice) : null,
      baselinePrice: calcBase != null ? r2(calcBase) : null,
      baselineUnits: b ? b.units : 0, baseSource,
      eventPrice: units > 0 ? r2(sales / units) : null,
      discount: r2(discount), promo: r2(promo), excluded: isExcluded,
      pct: r2(linePct * 100), pctOverride: asinPct[asin] != null,
      feeCost: 0, credit: 0,
    });
  }

  // Deal fees (native currency): % of deal sales lands on each row's sales;
  // base fees (daily x days + flat per event) spread by sales.
  const salesTotal = alloc.reduce((s, a) => s + a.sales, 0);
  const feePct = Math.max(0, num(ev.fee_pct)) / 100;
  const days = ev.fee_days != null && ev.fee_days !== '' ? Math.max(0, parseInt(ev.fee_days, 10) || 0) : eventDays(ev);
  const baseFees = Math.max(0, num(ev.fee_daily)) * days + Math.max(0, num(ev.event_fees));
  const pctCovered = ev.fee_pct_covered !== false;
  const baseCovered = ev.fees_covered !== false;
  for (const a of alloc) {
    const w = salesTotal > 0 ? a.sales / salesTotal : (alloc.length ? 1 / alloc.length : 0);
    a.pctFee = feePct * a.sales;
    a.baseFee = baseFees * w;
    a.feeCost = a.pctFee + a.baseFee;
    a.coveredDiscount = a.pct * a.given;
    a.coveredFees = (pctCovered ? a.pctFee : 0) + (baseCovered ? a.baseFee : 0);
    a.amount = a.coveredDiscount + a.coveredFees;
  }
  const uncapped = alloc.reduce((s, a) => s + a.amount, 0);
  const cap = ev.cap != null && ev.cap !== '' && Number(ev.cap) >= 0 ? Number(ev.cap) : null;
  const capFactor = cap != null && uncapped > cap ? (uncapped > 0 ? cap / uncapped : 0) : 1;
  for (const a of alloc) a.amount *= capFactor;
  const draftTotal = alloc.reduce((s, a) => s + a.amount, 0);

  // Confirmed deduction: the real number replaces the draft credit, spread
  // the same way (by sales if the draft found nothing to spread on). Fee
  // cost is Amazon's charge either way and does not move.
  const confirmed = ev.status === 'deducted' && ev.actual_amount != null && ev.actual_amount !== '';
  if (confirmed) {
    const actual = num(ev.actual_amount);
    if (draftTotal > 0) for (const a of alloc) a.amount *= actual / draftTotal;
    else for (const a of alloc) a.amount = salesTotal > 0 ? actual * a.sales / salesTotal : (alloc.length ? actual / alloc.length : 0);
  }

  const amounts = centsExact(alloc.map(a => a.amount));
  const fees = centsExact(alloc.map(a => a.feeCost));
  const daily = alloc.map((a, i) => ({ date: a.date, asin: a.asin, amount: amounts[i], feeCost: fees[i] }));
  const byAsin = {};
  for (const d of daily) {
    const t = byAsin[d.asin] || (byAsin[d.asin] = { credit: 0, fee: 0 });
    t.credit += d.amount; t.fee += d.feeCost;
  }
  for (const l of lines) { l.credit = r2(byAsin[l.asin]?.credit || 0); l.feeCost = r2(byAsin[l.asin]?.fee || 0); }
  lines.sort((x, y) => y.credit - x.credit || y.sales - x.sales);
  for (let i = daily.length - 1; i >= 0; i--) if (daily[i].amount === 0 && daily[i].feeCost === 0) daily.splice(i, 1);

  const inc = lines.filter(l => !l.excluded);
  const sumA = k => alloc.reduce((s, a) => s + a[k], 0);
  const creditTotal = r2(daily.reduce((s, d) => s + d.amount, 0));
  const feeCostTotal = r2(daily.reduce((s, d) => s + d.feeCost, 0));
  return {
    lines,
    daily,
    totals: {
      units: inc.reduce((s, l) => s + l.units, 0),
      sales: r2(inc.reduce((s, l) => s + l.sales, 0)),
      discount: r2(inc.reduce((s, l) => s + l.discount, 0)),
      promo: r2(inc.reduce((s, l) => s + l.promo, 0)),
      coveredDiscount: r2(sumA('coveredDiscount') * capFactor),
      feeDays: days,
      pctFees: r2(sumA('pctFee')),
      baseFees: r2(sumA('baseFee')),
      feeCost: feeCostTotal,
      coveredFees: r2(sumA('coveredFees') * capFactor),
      capped: capFactor < 1,
      draftTotal: r2(draftTotal),
      creditTotal,
      netEffect: r2(creditTotal - feeCostTotal),
      confirmed,
      needsBase: lines.filter(l => l.baseSource === 'missing' && !l.excluded && l.units > 0).map(l => l.asin),
    },
  };
}

// ── Data access ──────────────────────────────────────────────────────────────

async function readAll(makeQuery) {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await makeQuery().range(off, off + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/**
 * Daily sales rows for a brand's ASINs on one marketplace: Sellerboard where
 * it has rows for the brand that day, else Amazon. [{date, asin, units, sales, promo}]
 */
async function loadSales(supabase, { mpId, asins, from, to }) {
  const list = [...new Set((asins || []).map(a => String(a).toUpperCase()))];
  if (!list.length) return [];
  const sb = [], amz = [];
  for (let i = 0; i < list.length; i += 80) {
    const chunk = list.slice(i, i + 80);
    sb.push(...await readAll(() => supabase.from('sellerboard_daily')
      .select('date,asin,units,sales,promo_value')
      .eq('mp_id', mpId).gte('date', from).lte('date', to).in('asin', chunk)
      .order('date', { ascending: true }).order('asin', { ascending: true })));
    amz.push(...await readAll(() => supabase.from('daily_metrics_mp')
      .select('date,asin,units,revenue')
      .eq('mp_id', mpId).gte('date', from).lte('date', to).in('asin', chunk)
      .order('date', { ascending: true }).order('asin', { ascending: true })));
  }
  const sbDates = new Set(sb.map(r => r.date));
  const rows = sb.map(r => ({ date: r.date, asin: r.asin, units: num(r.units), sales: num(r.sales), promo: num(r.promo_value) }));
  for (const r of amz) {
    if (sbDates.has(r.date)) continue;
    if (r.units == null && r.revenue == null) continue;
    rows.push({ date: r.date, asin: r.asin, units: num(r.units), sales: num(r.revenue), promo: 0 });
  }
  return rows;
}

/** Recompute an event's draft and rewrite its daily allocation. Returns the saved row. */
async function recomputeEvent(supabase, ev, { asins, titles } = {}) {
  const { from, to } = baselineWindow(ev);
  const rows = await loadSales(supabase, { mpId: ev.mp_id, asins, from: from < ev.start_date ? from : ev.start_date, to: to > ev.end_date ? to : ev.end_date });
  const result = computeEvent(ev, rows, { titles });
  const patch = {
    lines: result.lines,
    totals: result.totals,
    draft_total: result.totals.draftTotal,
    computed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const { data: saved, error } = await supabase.from('promo_credit_events').update(patch).eq('id', ev.id).select('*').single();
  if (error) throw new Error(`event save failed: ${error.message}`);
  const { error: delErr } = await supabase.from('promo_credit_daily').delete().eq('event_id', ev.id);
  if (delErr) throw new Error(`allocation clear failed: ${delErr.message}`);
  const estimated = !result.totals.confirmed;
  const dailyRows = result.daily.map(d => ({
    event_id: ev.id, date: d.date, asin: d.asin, mp_id: ev.mp_id, brand_id: ev.brand_id,
    currency: ev.currency, amount: d.amount, fee_cost: d.feeCost, estimated,
  }));
  for (let i = 0; i < dailyRows.length; i += 500) {
    const { error: insErr } = await supabase.from('promo_credit_daily').insert(dailyRows.slice(i, i + 500));
    if (insErr) throw new Error(`allocation write failed: ${insErr.message}`);
  }
  return { event: saved, totals: result.totals };
}

/**
 * Credits for a date range, for the range builder:
 * asin -> mpId -> { amount, estimated }. Absent table (before the migration)
 * or any read error returns {} so pages never break over credits.
 */
async function loadCreditsForRange(supabase, from, to) {
  try {
    const rows = await readAll(() => supabase.from('promo_credit_daily')
      .select('date,asin,mp_id,amount,fee_cost,estimated,event_id')
      .gte('date', from).lte('date', to)
      .order('date', { ascending: true }).order('event_id', { ascending: true }).order('asin', { ascending: true }));
    const out = {};
    for (const r of rows) {
      const a = (out[r.asin] || (out[r.asin] = {}));
      const m = a[r.mp_id] || (a[r.mp_id] = { amount: 0, feeCost: 0, estimated: false });
      m.amount += num(r.amount);
      m.feeCost += num(r.fee_cost);
      if (r.estimated) m.estimated = true;
    }
    for (const a of Object.values(out)) for (const m of Object.values(a)) { m.amount = r2(m.amount); m.feeCost = r2(m.feeCost); }
    return out;
  } catch (e) {
    if (!/does not exist|schema cache/i.test(e.message)) console.warn('[PromoCredits] range read failed:', e.message);
    return {};
  }
}

/** Claim sheet CSV for one event. */
function claimCsv(ev, brandName) {
  const esc = v => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const cur = ev.currency;
  const t = ev.totals || {};
  const yes = b => (b === false ? 'not covered' : 'covered');
  const out = [
    [`${brandName || ev.brand_id} - ${ev.name}`],
    [`Event ${ev.start_date} to ${ev.end_date}`, `Currency ${cur}`, `Scope ${ev.scope === 'asins' ? 'selected ASINs' : 'entire catalog'}`, `Coverage ${num(ev.discount_pct)}% of discount (per-ASIN overrides below)`],
    [`Deal fees: ${num(ev.fee_pct)}% of deal sales (${yes(ev.fee_pct_covered)})`, `${num(ev.fee_daily)}/day x ${t.feeDays ?? ''} days + ${num(ev.event_fees)} flat (${yes(ev.fees_covered)})`],
    [],
    ['ASIN', 'Product', 'Units', 'Sales', 'Normal price', 'Avg event price', 'Discount given', 'Promotions', 'Covered %', 'Deal fees', 'Credit'],
  ];
  for (const l of (ev.lines || []).filter(l => !l.excluded && (l.credit || l.discount || l.promo || l.feeCost))) {
    out.push([l.asin, l.title || '', l.units, l.sales.toFixed(2), l.basePrice != null ? l.basePrice.toFixed(2) : '', l.eventPrice != null ? l.eventPrice.toFixed(2) : '',
      l.discount.toFixed(2), l.promo.toFixed(2), l.pct ?? num(ev.discount_pct), (l.feeCost || 0).toFixed(2), l.credit.toFixed(2)]);
  }
  const sum = k => (ev.lines || []).filter(l => !l.excluded).reduce((s, l) => s + (l[k] || 0), 0);
  const row = (label, v) => out.push([label, '', '', '', '', '', '', '', '', '', num(v).toFixed(2)]);
  out.push([]);
  out.push(['Total discount given', '', '', '', '', '', sum('discount').toFixed(2), sum('promo').toFixed(2)]);
  if (t.coveredDiscount != null) row('Discount covered', t.coveredDiscount);
  if (t.feeCost) { row('Deal fees charged', t.feeCost); row('Deal fees covered', t.coveredFees || 0); }
  if (ev.cap != null) row('Cap', ev.cap);
  row('Total claim', ev.draft_total);
  if (ev.status === 'deducted' && ev.actual_amount != null) row(`Deducted${ev.invoice_ref ? ' on invoice ' + ev.invoice_ref : ''}`, ev.actual_amount);
  return out.map(r => r.map(esc).join(',')).join('\n') + '\n';
}

module.exports = { computeEvent, loadSales, recomputeEvent, loadCreditsForRange, claimCsv, baselineWindow, addDays, NOISE_PCT, MIN_BASE_UNITS };
