'use strict';
// Boots server.js on a stubbed in-memory Supabase (same seed as e2e-metrics.test.js)
// and keeps it running for the render harness. Usage: PORT=3632 node stub-server.js
const ROOT = require('path').resolve(__dirname, '..', '..') + '';
const { pstDateStr, pstSubtractDays } = require(ROOT + '/sync/dateUtils.js');
const CA = 'A2EUQ1WTGCTBG2', US = 'ATVPDKIKX0DER', UK = 'A1F83G8C2ARO7P';
const y = pstSubtractDays(pstDateStr(), 1);
const d = n => pstSubtractDays(y, n);
const D1 = d(2), D2 = d(1), D3 = d(0);
const T = {
  brands: [{ id: 'main', data: { brands: [
    { id: 'acure',   name: 'Acure',   marketplace: 'CA', color: '#111', asins: ['A1', 'A2'], asinTitles: { A1: 'Acure One' }, cogs: { A1: 2 } },
    { id: 'zellies', name: 'Zellies', marketplace: 'CA,US', color: '#222', asins: ['Z1'], cogsPerMarketplace: { Z1: { CA: 3, US: 2.5, UK: 2 } },
      asinSns: { Z1: 12 },
      asinSnsByMp: { A2EUQ1WTGCTBG2: { subs: { Z1: 5 }, revenue: {}, isCA: true }, ATVPDKIKX0DER: { subs: { Z1: 7 }, revenue: {} }, A1F83G8C2ARO7P: { subs: { Z1: 3 }, revenue: {}, wide: false } },
      asinInventoryByMp: { A2EUQ1WTGCTBG2: { Z1: { onHand: 30, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 } }, ATVPDKIKX0DER: { Z1: { onHand: 10, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 } }, A1F83G8C2ARO7P: { Z1: { onHand: 7, inbound: 2, reserved: 0, researching: 0, unfulfillable: 0 } } } },
  ] } }],
  preset_metrics: [{ id: 'main', data: { presets: (() => {
    // Minimal cached presets for the PeriodCards row: one Sellerboard-covered
    // CA slice for zellies. mtd spans 10 elapsed days ending yesterday so the
    // forecast math has room; last7d is the run-rate window.
    const mkBm = (sales, units, np, cogs, fees, ads) => ({
      summary: { byMp: { A2EUQ1WTGCTBG2: { code: 'CA', currency: 'CAD', units, sales, adSpend: ads, fees, netProfit: np, promo: 0, cogsSb: cogs, refunds: 1, refundAmount: 10, source: 'sellerboard', sbDays: 7, flags: {} } } },
      skus: [{ asin: 'Z1', byMp: { A2EUQ1WTGCTBG2: { code: 'CA', currency: 'CAD', units, sales, adSpend: ads, fees, netProfit: np, promo: 0, cogsSb: cogs, refunds: 1, refundAmount: 10, source: 'sellerboard', sbDays: 7, flags: {} } } }],
    });
    const mtdEnd = y;
    const mtdStart = mtdEnd.slice(0, 8) + '01';
    return {
      mtd:       { label: 'Month to Date', startDate: mtdStart, endDate: mtdEnd, brands: { zellies: mkBm(1000, 100, 200, 300, 250, 50) } },
      last7d:    { label: 'Last 7 Days',   startDate: d(6),     endDate: y,      brands: { zellies: mkBm(700, 70, 140, 210, 175, 35) } },
      yesterday: { label: 'Yesterday',     startDate: y,        endDate: y,      brands: { zellies: mkBm(100, 10, 20, 30, 25, 5) } },
      // Real last-month dates: the serving guard (2026-12-04) live-builds any
      // preset whose dates don't match the current period.
      lastMonth: (() => { const { lastMonth } = require(ROOT + '/sync/amazon.js').getAllPresetRanges(); return { label: 'Last Month', startDate: lastMonth.startDate, endDate: lastMonth.endDate, brands: { zellies: mkBm(3000, 300, 600, 900, 750, 150) } }; })(),
    };
  })(), lastSync: null } }],
  daily_metrics: [
    { date: D1, asin: 'A1', brand_id: 'acure', units: 10, units_ca: 10, units_us: 0, revenue_cad: 100, revenue_usd: 0, spend_cad: 5, spend_usd: 0, attributed_sales_cad: 20, attributed_sales_usd: 0, attributed_sales_7d_cad: 18, attributed_sales_7d_usd: 0, refunded_units: 1, refund_amount_cad: 10, refund_amount_usd: 0, refund_count: 1, sessions: 50, page_views: 60, buy_box_pct: 90, inventory_on_hand: 100 },
    { date: D2, asin: 'A1', brand_id: 'acure', units: 7,  units_ca: 7,  units_us: 0, revenue_cad: 70,  revenue_usd: 0, spend_cad: 3, spend_usd: 0, attributed_sales_cad: 14, attributed_sales_usd: 0, refunded_units: 0, refund_amount_cad: 0, refund_amount_usd: 0, refund_count: 0, sessions: 40, page_views: 45, buy_box_pct: 95, inventory_on_hand: 93 },
    { date: D3, asin: 'A1', brand_id: 'acure', units: 8,  units_ca: 8,  units_us: 0, revenue_cad: 90,  revenue_usd: 0, spend_cad: 4, spend_usd: 0, attributed_sales_cad: 0,  attributed_sales_usd: 0, refunded_units: 2, refund_amount_cad: 0, refund_amount_usd: 0, refund_count: 1, sessions: 45, page_views: 50, buy_box_pct: 92, inventory_on_hand: 85, inventory_reserved: 12, reserved_customer_orders: 7, reserved_fc_transfer: 4, reserved_fc_processing: 1 },
    { date: D3, asin: 'Z1', brand_id: 'zellies', units: 9, units_ca: 3, units_us: 6, revenue_cad: 30, revenue_usd: 120, spend_cad: 0, spend_usd: 10, attributed_sales_cad: 0, attributed_sales_usd: 40, refunded_units: 0, refund_amount_cad: 0, refund_amount_usd: 0, refund_count: 0, sessions: 30, page_views: 33, buy_box_pct: 80, inventory_on_hand: 40 },
  ],
  sellerboard_daily: [
    { date: D2, mp_id: CA, asin: 'A1', sku: 'A1-SKU', brand_id: 'acure', currency: 'CAD', units: 7,  sales: 70,  ad_spend: 3, ad_spend_sp: 3, refunds: 0, refund_amount: 0, amazon_fees: 20, fee_charges: 20, reimbursements: 0, net_profit: 30, promo_value: 1, product_costs: 20, sessions: 39,
      fee_detail: { commission: -12, fbaperunitfulfillmentfee: -8, 'productcost sales': -20 } },
    { date: D3, mp_id: CA, asin: 'A1', sku: 'A1-SKU', brand_id: 'acure', currency: 'CAD', units: 20, sales: 200, ad_spend: 4, ad_spend_sp: 4, refunds: 2, refund_amount: 0, amazon_fees: 50, fee_charges: 52, reimbursements: 2, net_profit: 90, promo_value: 0, product_costs: 60, sessions: null, sellable_returns_pct: 50,
      fee_detail: { commission: -30, fbaperunitfulfillmentfee: -20, fbastoragefee: -2, reversal_reimbursement: 2, 'productcost sales': -60 } },
    { date: D3, mp_id: CA, asin: 'A1', sku: 'A1-SKU2', brand_id: 'acure', currency: 'CAD', units: 1, sales: 10,  ad_spend: 0, refunds: 0, refund_amount: 0, amazon_fees: 3,  fee_charges: 3, reimbursements: 0, net_profit: 4,  promo_value: 0, product_costs: 3, sessions: null,
      fee_detail: { commission: -2, fbaperunitfulfillmentfee: -1, 'productcost sales': -3 } },
    { date: D3, mp_id: CA, asin: 'Z1', sku: 'Z1-SKU', brand_id: 'zellies', currency: 'CAD', units: 3,  sales: 30,  ad_spend: 0, refunds: 0, refund_amount: 0, amazon_fees: 9,  fee_charges: 9, reimbursements: 0, net_profit: 12, promo_value: 0, product_costs: 6, sessions: null,
      fee_detail: { commission: -5, fbaperunitfulfillmentfee: -4, 'productcost sales': -6 } },
    { date: D3, mp_id: UK, asin: 'Z1', sku: 'Z1-UK',  brand_id: 'zellies', currency: 'GBP', units: 4,  sales: 40,  ad_spend: 1, ad_spend_sp: 1, refunds: 0, refund_amount: 0, amazon_fees: 12, fee_charges: 12, reimbursements: 0, net_profit: 15, promo_value: 0, product_costs: 10, sessions: null,
      fee_detail: { amazonfees: -12, 'cost of goods': -10 } },
  ],
  // Brand promo credits — seeded only for promo-credits-api.test.js (its own
  // stub instance) so every other suite's profit fixtures stay untouched.
  promo_credit_daily: process.env.STUB_PROMO === '1' ? [
    { event_id: 'e1', date: D3, asin: 'Z1', mp_id: CA, brand_id: 'zellies', currency: 'CAD', amount: 7, fee_cost: 2, estimated: true },
    { event_id: 'e1', date: D3, asin: 'Z1', mp_id: US, brand_id: 'zellies', currency: 'USD', amount: 3, estimated: false },
    { event_id: 'e1', date: d(30), asin: 'Z1', mp_id: CA, brand_id: 'zellies', currency: 'CAD', amount: 1000, estimated: false },  // outside the range
  ] : [],
  promo_credit_events: process.env.STUB_PROMO === '1' ? [{
    id: 'e1', brand_id: 'zellies', mp_id: CA, currency: 'CAD', name: 'Black Friday / Cyber Monday', start_date: D3, end_date: D3,
    baseline_days: 14, baseline_from: null, baseline_to: null, discount_pct: 100, fees_covered: true, event_fees: 2, cap: null,
    base_overrides: {}, excluded_asins: [], status: 'draft', actual_amount: null, invoice_ref: null, notes: null, draft_total: 7,
    scope: 'catalog', asins: [], asin_pct: {}, fee_pct: 1, fee_pct_covered: true, fee_daily: 1.52, fee_days: null,
    dates_confirmed_at: new Date().toISOString(), dates_confirmed_by: 'sarah@example.com',
    totals: { coveredDiscount: 5, coveredFees: 2, feeCost: 2, feeDays: 1 },
    computed_at: new Date().toISOString(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    lines: [
      { asin: 'Z1', title: 'Zellies Mints', units: 3, sales: 30, basePrice: 11.67, baselinePrice: 11.67, baselineUnits: 9, baseSource: 'baseline', eventPrice: 10, discount: 5, promo: 0, excluded: false, pct: 100, pctOverride: false, feeCost: 2, credit: 7 },
      { asin: 'Z2', title: 'Zellies Gum', units: 2, sales: 18, basePrice: null, baselinePrice: null, baselineUnits: 1, baseSource: 'missing', eventPrice: 9, discount: 0, promo: 0, excluded: false, pct: 50, pctOverride: true, feeCost: 0, credit: 0 },
    ],
  }] : [],
  daily_brand_ads: [
    { date: D2, brand_id: 'acure', ad_product: 'SB', spend_cad: 6, spend_usd: 0, sales_cad: 24, sales_usd: 0, clicks: 10, impressions: 500, orders: 2 },
    { date: D3, brand_id: 'acure', ad_product: 'SD', spend_cad: 2, spend_usd: 0, sales_cad: 8,  sales_usd: 0, clicks: 4,  impressions: 300, orders: 1 },
  ],
  daily_metrics_mp: [
    // Per-marketplace traffic rows (sessions / page views / Buy Box).
    { date: D1, asin: 'A1', mp_id: CA, currency: 'CAD', sessions: 50, page_views: 60, buy_box_pct: 90 },
    { date: D2, asin: 'A1', mp_id: CA, currency: 'CAD', sessions: 40, page_views: 45, buy_box_pct: 95 },
    { date: D3, asin: 'A1', mp_id: CA, currency: 'CAD', sessions: 45, page_views: 50, buy_box_pct: 92 },
    { date: D3, asin: 'Z1', mp_id: CA, currency: 'CAD', sessions: 10, page_views: 11, buy_box_pct: 80 },
    { date: D3, asin: 'Z1', mp_id: US, currency: 'USD', sessions: 20, page_views: 22, buy_box_pct: 85 },
  ],
  daily_fees_asin: [
    { date: D1, asin: 'A1', mp_id: CA, currency: 'CAD', fees: 25, refund_amount: 10, refund_fees: 1, refund_count: 1, breakdown: { 'Referral Fee': 15, 'FBA Fulfillment': 10 } },
    { date: D2, asin: 'A1', mp_id: CA, currency: 'CAD', fees: 21, refund_amount: 0,  refund_fees: 0, refund_count: 0, breakdown: { 'Referral Fee': 13, 'FBA Fulfillment': 8 } },
    { date: D3, asin: 'A1', mp_id: CA, currency: 'CAD', fees: 22, refund_amount: 0,  refund_fees: 0, refund_count: 0, breakdown: { 'Referral Fee': 14, 'FBA Fulfillment': 8 } },
    { date: D3, asin: 'Z1', mp_id: CA, currency: 'CAD', fees: 9,  refund_amount: 0,  refund_fees: 0, refund_count: 0, breakdown: { 'Referral Fee': 5, 'FBA Fulfillment': 4 } },
    { date: D3, asin: 'Z1', mp_id: US, currency: 'USD', fees: 30, refund_amount: 0,  refund_fees: 0, refund_count: 0, breakdown: { 'Referral Fee': 18, 'FBA Fulfillment': 12 } },
  ],
  daily_fees_mp: [
    { date: D1, mp_id: CA, currency: 'CAD', fees: 25, service_fees: 10, refund_amount: 10, refund_fees: 1, refund_count: 1, ad_spend: 5, breakdown: { 'Referral Fee': 15, 'FBA Fulfillment': 10, Storage: 4, Inbound: 6 } },
    { date: D2, mp_id: CA, currency: 'CAD', fees: 21, service_fees: 9,  refund_amount: 0,  refund_fees: 0, refund_count: 0, ad_spend: 3, breakdown: { 'Referral Fee': 13, 'FBA Fulfillment': 8, Storage: 3, Inbound: 6 } },
    { date: D3, mp_id: CA, currency: 'CAD', fees: 31, service_fees: 8,  refund_amount: 0,  refund_fees: 0, refund_count: 0, ad_spend: 4, breakdown: { 'Referral Fee': 19, 'FBA Fulfillment': 12, Storage: 2, Inbound: 6 } },
    { date: D3, mp_id: US, currency: 'USD', fees: 30, service_fees: 2,  refund_amount: 0,  refund_fees: 0, refund_count: 0, ad_spend: 10, breakdown: { 'Referral Fee': 18, 'FBA Fulfillment': 12, Storage: 2 } },
  ],
  daily_fees: [
    { date: D1, fees_cad: 25, fees_usd: 0,  service_fees_cad: 10, service_fees_usd: 0, refund_amount_cad: 10, refund_amount_usd: 0, refund_fees_cad: 1, refund_fees_usd: 0, refund_count: 1, breakdown_cad: { Storage: 4, Referral: 15 }, breakdown_usd: {} },
    { date: D2, fees_cad: 21, fees_usd: 0,  service_fees_cad: 9,  service_fees_usd: 0, refund_amount_cad: 0,  refund_amount_usd: 0, refund_fees_cad: 0, refund_fees_usd: 0, refund_count: 0, breakdown_cad: { Storage: 3 }, breakdown_usd: {} },
    { date: D3, fees_cad: 31, fees_usd: 30, service_fees_cad: 8,  service_fees_usd: 2, refund_amount_cad: 0,  refund_amount_usd: 0, refund_fees_cad: 0, refund_fees_usd: 0, refund_count: 0, breakdown_cad: { Storage: 2 }, breakdown_usd: { Storage: 1 } },
  ],
};
function makeBuilder(table) {
  const rows = T[table] || [];
  const filters = []; let single = false, maybe = false, rangeArg = null; const orders = [];
  let proj = null;   // column list from select('a,b,c') — honored like PostgREST, so a narrowed select that misses a consumed column fails the suite
  const b = {
    select(cols) {
      if (cols && cols !== '*' && !/[()]/.test(cols)) proj = cols.split(',').map(s => s.trim());
      return b;
    }, order(col, o) { orders.push([col, o?.ascending !== false]); return b; },
    eq(c, v) { filters.push(r => r[c] === v); return b; }, neq(c, v) { filters.push(r => r[c] !== v); return b; },
    gte(c, v) { filters.push(r => r[c] >= v); return b; }, lte(c, v) { filters.push(r => r[c] <= v); return b; },
    gt(c, v) { filters.push(r => r[c] > v); return b; },  lt(c, v) { filters.push(r => r[c] < v); return b; },
    in(c, vs) { filters.push(r => vs.includes(r[c])); return b; }, is(c, v) { filters.push(r => r[c] == v); return b; },
    or() { return b; }, like() { return b; }, ilike() { return b; }, limit(n) { rangeArg = [0, n - 1]; return b; },
    range(a, z) { rangeArg = [a, z]; return b; }, single() { single = true; return b; }, maybeSingle() { maybe = true; return b; },
    upsert() { return { select: () => Promise.resolve({ data: [], error: null }), then: res => res({ data: [], error: null }) }; },
    insert() { return { select: () => Promise.resolve({ data: [], error: null }), then: res => res({ data: [], error: null }) }; },
    update() { return b; }, delete() { return b; },
    then(resolve) {
      // STUB_SB_FAIL=1: Sellerboard reads fail like a schema-cache reload.
      if (process.env.STUB_SB_FAIL === '1' && table === 'sellerboard_daily') return resolve({ data: null, error: { message: 'Could not query the database for the schema cache. Retrying.' } });
      let out = rows.filter(r => filters.every(f => f(r)));
      for (const [col, asc] of orders.reverse()) out = [...out].sort((p, q) => (p[col] < q[col] ? -1 : p[col] > q[col] ? 1 : 0) * (asc ? 1 : -1));
      if (rangeArg) out = out.slice(rangeArg[0], rangeArg[1] + 1);
      if (proj) out = out.map(r => Object.fromEntries(proj.filter(c => c in r).map(c => [c, r[c]])));
      if (single) return resolve(out.length ? { data: out[0], error: null } : { data: null, error: { message: 'no rows' } });
      if (maybe) return resolve({ data: out[0] || null, error: null });
      return resolve({ data: out, error: null });
    },
  };
  return b;
}
const stubClient = { from: t => makeBuilder(t), rpc: () => Promise.resolve({ data: null, error: null }) };
const sbPath = require.resolve('@supabase/supabase-js', { paths: [ROOT] });
require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: { createClient: () => stubClient } };
process.env.SUPABASE_URL = 'https://stub.supabase.co'; process.env.SUPABASE_SERVICE_KEY = 'stub';
process.env.SYNC_ENABLED = 'false'; process.env.PORT = process.env.PORT || '3632';
delete process.env.AUTH_USERNAME; delete process.env.AUTH_PASSWORD; delete process.env.GOOGLE_CLIENT_ID; delete process.env.NODE_ENV;
process.chdir(ROOT);
require(ROOT + '/server.js');
module.exports = { D1, D2, D3 };
