'use strict';
/**
 * daily_metrics_mp double-writes — the expand phase of the multi-marketplace
 * migration (see sql/daily-metrics-mp.sql for the full plan).
 *
 * Each existing writer keeps its wide daily_metrics upsert untouched and
 * additionally emits long rows here: one row per (date, asin, mp_id), with
 * currency as an attribute of the marketplace. Amazon mp_ids are the raw
 * SP-API ids, matching sns_daily / sku_prices.
 *
 * Every entry point is NON-FATAL by design: the wide table is still the
 * source of truth, so a failed long write must never break the sync path
 * that feeds the dashboards. Failures log loudly and return 0.
 */

const { idByCode } = require('./marketplaces');
const MP_CA = idByCode('CA'); // amazon.ca  (CAD)
const MP_US = idByCode('US'); // amazon.com (USD)

// One NaN in a payload becomes null on the wire and fails the whole batch
// atomically — same lesson as persistOrdersDay (the 2026-07-22 wipe).
const num   = v => (Number.isFinite(v) ? v : 0);
const money = v => Math.round(num(v) * 100) / 100;

async function upsertMpRows(supabase, rows, tag) {
  if (!rows || rows.length === 0) return 0;
  try {
    let written = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500);
      const { error } = await supabase
        .from('daily_metrics_mp')
        .upsert(batch, { onConflict: 'date,asin,mp_id' });
      if (error) {
        console.warn(`[MetricsMp] ${tag} upsert failed (${batch.length} rows):`, error.message);
        continue;
      }
      written += batch.length;
    }
    return written;
  } catch (e) {
    console.warn(`[MetricsMp] ${tag} exception:`, e.message);
    return 0;
  }
}

// Day rewriters call this instead of upsertMpRows. A rewritten day that
// SHRANK (canceled orders, ads restatements, refund recomputes) must not
// leave stale mirror rows behind — the upsert alone never removes values.
// Zero the group's columns for the date first, then upsert. The zero is
// semantically true, not a NULL-discipline violation: every caller rewrites
// its full day, so an ASIN absent from the new data genuinely did 0 that day.
// Two steps, not atomic — a failure in between leaves zeros, which the
// integrity check + backfill script repair; stale non-zero values would lie.
const DAY_COLUMN_GROUPS = {
  orders:  { units: 0, revenue: 0 },
  ads:     { ad_spend: 0, ad_attributed_sales: 0 },
  // Full ads columns for single-marketplace writers (UK…): engagement is not
  // blended across profiles there, so it is written and zeroed per marketplace.
  adsMp:   { ad_spend: 0, ad_attributed_sales: 0, ad_attributed_sales_7d: 0, ad_clicks: 0, ad_impressions: 0, ad_orders: 0, ad_orders_7d: 0 },
  refunds: { refunded_units: 0, refund_amount: 0, refund_count: 0 },
  // Traffic: an ASIN absent from a day's S&T report genuinely had 0 sessions,
  // but buy box % has no zero — absence means "no data", so it zeroes to NULL.
  traffic: { sessions: 0, page_views: 0, buy_box_pct: null },
};

async function replaceDay(supabase, date, group, rows, tag, mpIds = [MP_CA, MP_US]) {
  const zeros = DAY_COLUMN_GROUPS[group];
  if (!zeros) { console.warn(`[MetricsMp] ${tag}: unknown group '${group}'`); return 0; }
  try {
    // MULTI-MARKETPLACE GUARD: zero only the marketplaces this writer's run
    // actually covers (default CA/US for the legacy money writers). An
    // unqualified date-wide zero would erase rows for marketplaces that write
    // ONLY to this table every time another marketplace's rewriter ran.
    // Traffic callers pass the exact mp ids their S&T reports came back for.
    const { error } = await supabase.from('daily_metrics_mp')
      .update(zeros).eq('date', date).in('mp_id', mpIds);
    if (error) { console.warn(`[MetricsMp] ${tag} zero pass failed:`, error.message); return 0; }
  } catch (e) {
    console.warn(`[MetricsMp] ${tag} zero pass exception:`, e.message);
    return 0;
  }
  return upsertMpRows(supabase, rows, tag);
}

// Orders shape: byAsin[asin] = { unitsCa, unitsUs, revenueCad, revenueUsd }.
// A marketplace with no activity gets no row (absence = no recorded sales,
// same semantics as the wide table's row filter).
function ordersRows(date, byAsin, asinBrand) {
  const rows = [];
  for (const [asin, d] of Object.entries(byAsin || {})) {
    const brand_id = asinBrand[asin] || 'unknown-brand';
    if (num(d.unitsCa) > 0 || num(d.revenueCad) > 0) {
      rows.push({ date, asin, mp_id: MP_CA, currency: 'CAD', brand_id,
                  units: num(d.unitsCa), revenue: money(d.revenueCad) });
    }
    if (num(d.unitsUs) > 0 || num(d.revenueUsd) > 0) {
      rows.push({ date, asin, mp_id: MP_US, currency: 'USD', brand_id,
                  units: num(d.unitsUs), revenue: money(d.revenueUsd) });
    }
  }
  return rows;
}

// Ads shape (merged daily): d = { spendCad, spendUsd, salesCad, salesUsd }.
// Engagement (clicks/impressions/orders) is blended across profiles before
// this point, so those columns stay NULL until sync/ads.js keeps per-profile
// engagement — never write a blended number into a per-marketplace row.
function adsRows(date, asins, asinBrand) {
  const rows = [];
  for (const [asin, d] of Object.entries(asins || {})) {
    const brand_id = asinBrand[asin] || 'unknown-brand';
    if (num(d.spendCad) > 0 || num(d.salesCad) > 0) {
      rows.push({ date, asin, mp_id: MP_CA, currency: 'CAD', brand_id,
                  ad_spend: money(d.spendCad), ad_attributed_sales: money(d.salesCad) });
    }
    if (num(d.spendUsd) > 0 || num(d.salesUsd) > 0) {
      rows.push({ date, asin, mp_id: MP_US, currency: 'USD', brand_id,
                  ad_spend: money(d.spendUsd), ad_attributed_sales: money(d.salesUsd) });
    }
  }
  return rows;
}

// Refunds shape: byAsin[asin] = { ca: {units, amount, count}, us: {...} },
// split per marketplace at the event level by recomputeRefundAggregates.
function refundRows(date, byAsin, asinBrand) {
  const rows = [];
  for (const [asin, v] of Object.entries(byAsin || {})) {
    const brand_id = asinBrand[asin] || 'unknown-brand';
    if (v.ca && (num(v.ca.units) > 0 || num(v.ca.amount) > 0 || num(v.ca.count) > 0)) {
      rows.push({ date, asin, mp_id: MP_CA, currency: 'CAD', brand_id,
                  refunded_units: num(v.ca.units), refund_amount: money(v.ca.amount),
                  refund_count: num(v.ca.count) });
    }
    if (v.us && (num(v.us.units) > 0 || num(v.us.amount) > 0 || num(v.us.count) > 0)) {
      rows.push({ date, asin, mp_id: MP_US, currency: 'USD', brand_id,
                  refunded_units: num(v.us.units), refund_amount: money(v.us.amount),
                  refund_count: num(v.us.count) });
    }
  }
  return rows;
}

// Traffic shape: stByMp = { [mp_id]: { [asin]: { sessions, pageViews, buyBox } } }
// — the per-marketplace S&T parse (parseSalesTrafficReport /
// parseSalesTrafficDay output) BEFORE buildPresetMetrics blends it. Generic
// over marketplaces: currency comes from the registry, so a UK dataset lands
// as a GBP-marketplace row with no code changes here.
function trafficRows(date, stByMp, asinBrand) {
  const { byId } = require('./marketplaces');
  const rows = [];
  for (const [mpId, byAsin] of Object.entries(stByMp || {})) {
    const mp = byId(mpId);
    if (!mp) { console.warn(`[MetricsMp] trafficRows: unknown mp_id ${mpId} — skipped`); continue; }
    for (const [asin, d] of Object.entries(byAsin || {})) {
      const sessions = num(d.sessions), pageViews = num(d.pageViews);
      const buyBox = Number.isFinite(d.buyBox) ? d.buyBox : null;
      // No traffic → the buy box % is meaningless (an immature report returns
      // 0% with zero sessions). Write nothing; absence reads as "no data".
      if (sessions === 0 && pageViews === 0) continue;
      rows.push({ date, asin, mp_id: mpId, currency: mp.currency,
                  brand_id: asinBrand[asin] || 'unknown-brand',
                  sessions, page_views: pageViews, buy_box_pct: buyBox });
    }
  }
  return rows;
}

// One non-NA ads marketplace, native currency: parseDailyAdReport shape
// ({ asin: {spend,sales,sales7,clicks,impressions,orders,orders7} }) → rows.
function adsMpRows(date, mpId, currency, asins, asinBrand) {
  const rows = [];
  const m2 = v => Math.round((Number(v) || 0) * 100) / 100;
  for (const [asin, d] of Object.entries(asins || {})) {
    const row = { date, asin, mp_id: mpId, currency, brand_id: asinBrand[asin] || 'unknown-brand',
      ad_spend: m2(d.spend), ad_attributed_sales: m2(d.sales), ad_attributed_sales_7d: m2(d.sales7),
      ad_clicks: num(d.clicks), ad_impressions: num(d.impressions), ad_orders: num(d.orders), ad_orders_7d: num(d.orders7) };
    if (row.ad_spend || row.ad_attributed_sales || row.ad_attributed_sales_7d || row.ad_clicks || row.ad_impressions || row.ad_orders) rows.push(row);
  }
  return rows;
}

module.exports = { MP_CA, MP_US, upsertMpRows, replaceDay, ordersRows, adsRows, adsMpRows, refundRows, trafficRows };
