'use strict';
/**
 * Brand promo claims (Mike, 2026-12-10). Replaces the promo-credit calculator.
 *
 * Brands reimburse RMC for event discounts plus Amazon's deal fees, as a
 * deduction on the next due invoice. The claim itself is worked out elsewhere
 * (a Claude chat builds the reconciliation the brand receives); the app just
 * records the totals and puts them in margin:
 *
 *   claim  = brand, name, claim currency (the invoice currency, usually CAD),
 *            one or more event periods [{label, start, end}],
 *            lines per marketplace [{mp CA|US|UK, period (1-based, or null =
 *            every period), discount owed, deal fees, fx}], status, plus
 *            other_amount: the non-Amazon part of the claim (Walmart...),
 *            in the total and the deduction match, never in margin.
 *   fx     = claim-currency units per 1 unit of the marketplace currency
 *            (e.g. GBP→CAD 1.8474 from the claim doc). Omitted: 1 when the
 *            currencies match, else the stored daily rate on the period start.
 *
 * Margin: each line is converted to the marketplace's native currency and
 * spread over the brand's sales per ASIN per day in its period(s)
 * (Sellerboard where it has rows that day, else Amazon). Credit = discount +
 * fees; the fees are also booked as a cost (the per-product feed never
 * carries deal fees), so they net to zero and the discount is the margin
 * lift. Counted once claimed (Mike: "count once it's been claimed"); a draft
 * is not in margin. Deducted with a different amount → the credit rescales to
 * what the brand actually deducted (vs the full claim, other channels incl.); the fee cost is Amazon's charge and stays.
 * Walmart and other non-Amazon channels are tracked outside the app.
 */

const MP = require('./marketplaces');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODES = ['CA', 'US', 'UK'];
const CURRENCIES = ['CAD', 'USD', 'GBP'];
const STATUSES = ['draft', 'claimed', 'deducted'];

function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function datesIn(start, end) {
  const out = [];
  for (let d = start; d <= end && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

// Round each value to cents and put the residual on the largest, so the parts
// always sum to the exact total.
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

const badRequest = msg => { const e = new Error(msg); e.status = 400; return e; };

/**
 * Request body → claim columns (only fields present). Throws status-400
 * errors with a message a person (or the chat) can act on.
 */
function claimFields(b, { creating = false } = {}) {
  const f = {};
  if (b.name !== undefined) { const n = String(b.name || '').trim(); if (!n) throw badRequest('name required'); f.name = n.slice(0, 160); }
  if (b.currency !== undefined) {
    const c = String(b.currency || '').toUpperCase();
    if (!CURRENCIES.includes(c)) throw badRequest(`currency must be ${CURRENCIES.join(', ')}`);
    f.currency = c;
  }
  if (b.periods !== undefined) {
    if (!Array.isArray(b.periods) || !b.periods.length) throw badRequest('at least one event period (start, end) is required');
    if (b.periods.length > 12) throw badRequest('at most 12 periods');
    f.periods = b.periods.map((p, i) => {
      const start = String(p?.start || ''), end = String(p?.end || p?.start || '');
      if (!DATE.test(start) || !DATE.test(end)) throw badRequest(`period ${i + 1}: start and end must be YYYY-MM-DD`);
      if (end < start) throw badRequest(`period ${i + 1}: end is before start`);
      if (datesIn(start, end).length > 120) throw badRequest(`period ${i + 1}: longer than 120 days`);
      return { label: String(p.label || `Event ${i + 1}`).trim().slice(0, 80) || `Event ${i + 1}`, start, end };
    });
  }
  if (b.lines !== undefined) {
    if (!Array.isArray(b.lines) || !b.lines.length) throw badRequest('at least one marketplace line is required');
    f.lines = b.lines.map((l, i) => {
      const mp = String(l?.mp || l?.marketplace || '').toUpperCase().trim();
      if (!CODES.includes(mp)) {
        throw badRequest(`line ${i + 1}: marketplace must be CA, US or UK` + (/WAL/i.test(mp) ? ' (put Walmart in otherAmount: in the claim total, never in Amazon margin)' : ''));
      }
      const discount = num(l.discount), fees = num(l.fees);
      if (discount < 0 || fees < 0) throw badRequest(`line ${i + 1}: discount and fees must be 0 or more`);
      if (!(discount > 0 || fees > 0)) throw badRequest(`line ${i + 1}: discount or fees must be more than 0`);
      let period = null;
      if (l.period != null && l.period !== '' && l.period !== 0) {
        period = parseInt(l.period, 10);
        if (!(period >= 1)) throw badRequest(`line ${i + 1}: period must be a period number (1, 2…) or empty for every period`);
      }
      let fx = null;
      if (l.fx != null && l.fx !== '') { fx = Number(l.fx); if (!(fx > 0)) throw badRequest(`line ${i + 1}: fx must be more than 0`); }
      return { mp, period, discount: r2(discount), fees: r2(fees), fx, note: l.note ? String(l.note).slice(0, 200) : undefined };
    });
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) throw badRequest('status must be draft, claimed or deducted');
    f.status = b.status;
  }
  if (b.actualAmount !== undefined) {
    if (b.actualAmount === null || b.actualAmount === '') f.actual_amount = null;
    else { const v = Number(b.actualAmount); if (!(v >= 0)) throw badRequest('actualAmount must be 0 or more'); f.actual_amount = r2(v); }
  }
  if (b.otherAmount !== undefined) {
    if (b.otherAmount === null || b.otherAmount === '') f.other_amount = 0;
    else { const v = Number(b.otherAmount); if (!(v >= 0)) throw badRequest('otherAmount must be 0 or more'); f.other_amount = r2(v); }
  }
  if (b.otherNote !== undefined) f.other_note = String(b.otherNote || '').trim().slice(0, 200) || null;
  if (b.invoiceRef !== undefined) f.invoice_ref = String(b.invoiceRef || '').trim().slice(0, 80) || null;
  if (b.notes !== undefined) f.notes = String(b.notes || '').slice(0, 4000) || null;
  if (b.link !== undefined) {
    const s = String(b.link || '').trim();
    if (s && !/^https?:\/\//i.test(s)) throw badRequest('link must start with http(s)://');
    f.link = s.slice(0, 1000) || null;
  }
  if (creating && (!f.name || !f.periods || !f.lines)) throw badRequest('name, periods and lines are required');
  return f;
}

/** Whole-claim checks on the merged row. */
function validateClaim(c) {
  for (const [i, l] of (c.lines || []).entries()) {
    if (l.period != null && l.period > (c.periods || []).length) throw badRequest(`line ${i + 1}: period ${l.period} does not exist (claim has ${(c.periods || []).length})`);
  }
  if (c.status === 'deducted' && c.actual_amount == null) throw badRequest('enter the amount the brand deducted (actualAmount) before marking it deducted');
}

const claimTotal = lines => r2((lines || []).reduce((s, l) => s + num(l.discount) + num(l.fees), 0));
// The whole claim as the brand sees it: Amazon lines + other channels
// (Walmart...), which are part of the total and the deduction but never margin.
const fullTotal = c => r2(claimTotal(c.lines) + num(c.other_amount));

function lineDates(claim, line) {
  const ps = line.period != null ? [claim.periods[line.period - 1]].filter(Boolean) : (claim.periods || []);
  const set = new Set();
  for (const p of ps) for (const d of datesIn(p.start, p.end)) set.add(d);
  return [...set].sort();
}

/**
 * Pure allocation.
 * @param claim  { currency, periods, lines, status, actual_amount, total }
 * @param ctx    { salesByMp: { mpId: [{date, asin, units, sales}] },
 *                 asins: brand ASINs (even-spread fallback),
 *                 rateFor(date, from, to) → { rate } }
 * @returns { daily: [{date, asin, mpId, currency, amount, feeCost}], lines: [...per-line summary] }
 */
function allocateClaim(claim, { salesByMp = {}, asins = [], rateFor = null } = {}) {
  const amazonTotal = claimTotal(claim.lines);
  const total = fullTotal(claim);
  const deducted = claim.status === 'deducted' && claim.actual_amount != null && claim.actual_amount !== '';
  const factor = deducted ? (total > 0 ? num(claim.actual_amount) / total : 0) : 1;
  const counted = claim.status === 'claimed' || claim.status === 'deducted';
  const merged = new Map();
  const summary = [];
  for (const line of claim.lines || []) {
    const mpId = MP.idByCode(line.mp);
    const native = MP.currencyOf(mpId);
    const dates = lineDates(claim, line);
    let fx = line.fx != null ? Number(line.fx) : null, fxSource = 'claim';
    if (fx == null) {
      if (native === claim.currency) { fx = 1; fxSource = 'same'; }
      else { const r = rateFor ? rateFor(dates[0], native, claim.currency) : null; fx = r?.rate || null; fxSource = r?.source || 'missing'; }
    }
    const s = { mp: line.mp, period: line.period ?? null, currency: native, fx: fx ? Math.round(fx * 1e6) / 1e6 : null, fxSource,
      discount: line.discount, fees: line.fees,
      discountNative: fx ? r2(line.discount / fx) : null, feesNative: fx ? r2(line.fees / fx) : null,
      creditNative: null, days: dates.length, asins: 0, basis: 'none' };
    summary.push(s);
    if (!fx || !dates.length) continue;
    const dateSet = new Set(dates);
    const rows = (salesByMp[mpId] || []).filter(r => dateSet.has(r.date) && (num(r.sales) > 0 || num(r.units) > 0));
    let parts = [];
    const sumSales = rows.reduce((t, r) => t + Math.max(0, num(r.sales)), 0);
    const sumUnits = rows.reduce((t, r) => t + Math.max(0, num(r.units)), 0);
    if (sumSales > 0) { s.basis = 'sales'; parts = rows.map(r => ({ date: r.date, asin: r.asin, w: Math.max(0, num(r.sales)) / sumSales })); }
    else if (sumUnits > 0) { s.basis = 'units'; parts = rows.map(r => ({ date: r.date, asin: r.asin, w: Math.max(0, num(r.units)) / sumUnits })); }
    else if (asins.length) {
      // No sales recorded for those days (yet): spread evenly so the claim
      // still lands in the right period; re-spread once sales arrive.
      s.basis = 'even';
      const n = dates.length * asins.length;
      for (const date of dates) for (const asin of asins) parts.push({ date, asin, w: 1 / n });
    }
    if (!parts.length) continue;
    s.asins = new Set(parts.map(p => p.asin)).size;
    const credit = (line.discount + line.fees) / fx * factor;
    const fee = line.fees / fx;
    s.creditNative = r2(credit);
    const amounts = centsExact(parts.map(p => credit * p.w));
    const fees = centsExact(parts.map(p => fee * p.w));
    parts.forEach((p, i) => {
      const k = `${p.date}|${p.asin}|${mpId}`;
      const m = merged.get(k) || { date: p.date, asin: p.asin, mpId, currency: native, amount: 0, feeCost: 0 };
      m.amount += amounts[i]; m.feeCost += fees[i];
      merged.set(k, m);
    });
  }
  const daily = counted
    ? [...merged.values()].map(m => ({ ...m, amount: r2(m.amount), feeCost: r2(m.feeCost) })).filter(m => m.amount || m.feeCost)
    : [];
  return { total, amazonTotal, counted, factor: r2(factor * 1e4) / 1e4, daily, lines: summary };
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
 * it has rows for the brand that day, else Amazon. [{date, asin, units, sales}]
 */
async function loadSales(supabase, { mpId, asins, from, to }) {
  const list = [...new Set((asins || []).map(a => String(a).toUpperCase()))];
  if (!list.length) return [];
  const sb = [], amz = [];
  for (let i = 0; i < list.length; i += 80) {
    const chunk = list.slice(i, i + 80);
    sb.push(...await readAll(() => supabase.from('sellerboard_daily')
      .select('date,asin,units,sales')
      .eq('mp_id', mpId).gte('date', from).lte('date', to).in('asin', chunk)
      .order('date', { ascending: true }).order('asin', { ascending: true })));
    amz.push(...await readAll(() => supabase.from('daily_metrics_mp')
      .select('date,asin,units,revenue')
      .eq('mp_id', mpId).gte('date', from).lte('date', to).in('asin', chunk)
      .order('date', { ascending: true }).order('asin', { ascending: true })));
  }
  const sbDates = new Set(sb.map(r => r.date));
  const rows = sb.map(r => ({ date: r.date, asin: r.asin, units: num(r.units), sales: num(r.sales) }));
  for (const r of amz) {
    if (sbDates.has(r.date)) continue;
    if (r.units == null && r.revenue == null) continue;
    rows.push({ date: r.date, asin: r.asin, units: num(r.units), sales: num(r.revenue) });
  }
  return rows;
}

/** Re-spread a claim and rewrite its daily rows. Returns the saved claim. */
async function recomputeClaim(supabase, claim, { asins = [] } = {}) {
  const fxRates = require('./fxRates');
  const all = (claim.periods || []).flatMap(p => [p.start, p.end]).sort();
  const from = all[0], to = all[all.length - 1];
  const salesByMp = {};
  for (const code of [...new Set((claim.lines || []).map(l => l.mp))]) {
    const mpId = MP.idByCode(code);
    salesByMp[mpId] = await loadSales(supabase, { mpId, asins, from, to });
  }
  const rateFor = fxRates.makeRateResolver({ daily: await fxRates.loadDailyRates(supabase, from, to) });
  const out = allocateClaim(claim, { salesByMp, asins, rateFor });
  const now = new Date().toISOString();
  const { data: saved, error } = await supabase.from('promo_claims')
    .update({ total: out.total, allocation: { at: now, counted: out.counted, factor: out.factor, lines: out.lines }, updated_at: now })
    .eq('id', claim.id).select('*').single();
  if (error) throw new Error(`claim save failed: ${error.message}`);
  const { error: delErr } = await supabase.from('promo_claim_daily').delete().eq('claim_id', claim.id);
  if (delErr) throw new Error(`allocation clear failed: ${delErr.message}`);
  const rows = out.daily.map(d => ({
    claim_id: claim.id, date: d.date, asin: d.asin, mp_id: d.mpId, brand_id: claim.brand_id,
    currency: d.currency, amount: d.amount, fee_cost: d.feeCost, estimated: false,
  }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error: insErr } = await supabase.from('promo_claim_daily').insert(rows.slice(i, i + 500));
    if (insErr) throw new Error(`allocation write failed: ${insErr.message}`);
  }
  return { claim: saved, allocation: saved?.allocation, rows: rows.length };
}

/**
 * Credits for a date range, for the range builder:
 * asin -> mpId -> { amount, feeCost, estimated }. A missing table or any
 * read error returns {} so pages never break over claims.
 */
async function loadCreditsForRange(supabase, from, to) {
  try {
    const rows = await readAll(() => supabase.from('promo_claim_daily')
      .select('date,asin,mp_id,amount,fee_cost,estimated,claim_id')
      .gte('date', from).lte('date', to)
      .order('date', { ascending: true }).order('claim_id', { ascending: true }).order('asin', { ascending: true }).order('mp_id', { ascending: true }));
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
    if (!/does not exist|schema cache/i.test(e.message)) console.warn('[PromoClaims] range read failed:', e.message);
    return {};
  }
}

module.exports = { claimFields, validateClaim, claimTotal, fullTotal, allocateClaim, loadSales, recomputeClaim, loadCreditsForRange, centsExact, addDays, CODES };
