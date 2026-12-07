// Remote MCP endpoint for claude.ai custom connectors (Streamable HTTP, JSON responses).
//
// Lets team chats on claude.ai pull dashboard data directly instead of pasting
// exports into the RMC skills. Hand-rolled JSON-RPC handler — no MCP SDK
// dependency (the SDK is ESM-first and this app is CommonJS).
//
// Auth model: the endpoint is mounted BEFORE basicAuth and the secret URL path
// is the credential (claude.ai custom connectors can't send Basic Auth or
// custom headers). Read-only tools, plus (2026-12-07) promo-credit writes:
// create/update promo events and brand terms — nothing else is writable. Override the path secret with the
// MCP_TOKEN env var on Render; the committed fallback keeps the private-repo
// deploy simple.
//
// claude.ai setup: Settings → Connectors → Add custom connector →
//   https://app.rockymountainco.ca/mcp/<token>

const express = require('express');

// Env-only, NO fallback: the previous committed token was a standing read
// bypass for anyone with repo access (rotated 2026-08-24). Unset = the MCP
// endpoint simply doesn't mount — fail closed, dashboard unaffected.
const TOKEN = process.env.MCP_TOKEN || null;
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// Tool results land in a chat context window — clamp anything huge.
const MAX_RESULT_CHARS = 400000;

// Set by mountMcp: per-boot internal token replaces the Basic header so the
// bridge keeps working when TEAM_BASIC_AUTH=off.
let _internalToken = null;
function localApi(pathname, { method = 'GET', body } = {}) {
  const port = process.env.PORT || 3000;
  const headers = { 'x-rmc-actor': 'Claude (RMC App connector)' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (_internalToken) headers['x-internal-token'] = _internalToken;
  else if (process.env.AUTH_USERNAME && process.env.AUTH_PASSWORD) {
    headers.Authorization = 'Basic ' +
      Buffer.from(`${process.env.AUTH_USERNAME}:${process.env.AUTH_PASSWORD}`).toString('base64');
  }
  return fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }).then(async res => {
    if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  });
}

// Promo event as returned to chat: everything but the bulky raw lines are
// kept; lines are trimmed to the fields a person reads.
function slimEvent(ev) {
  if (!ev) return ev;
  const lines = (ev.lines || []).map(l => ({ asin: l.asin, title: l.title, units: l.units, sales: l.sales, normalPrice: l.basePrice, normalPriceSource: l.baseSource, eventPrice: l.eventPrice, discount: l.discount, promo: l.promo, coveragePct: l.pct, dealFees: l.feeCost, credit: l.credit, excluded: l.excluded }));
  return { ...ev, lines };
}

const qs = params => {
  const clean = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return clean.length ? '?' + new URLSearchParams(clean).toString() : '';
};

// ── Tools ────────────────────────────────────────────────────────────────────
// Coverage per skill: asin-audit + brand-audit (get_brand_report, get_listing_health),
// ppc-report (get_brand_report per period), ppc-deep-dive (get_brand_report +
// get_ads_campaigns), ppc-search-terms (get_search_terms + get_ads_campaigns),
// listing-copy + ppc-campaign-builder (get_datadive), all (list_brands).

const TOOLS = [
  {
    name: 'list_brands',
    description: 'List all RMC brands with their ids (use the id in every other tool). Returns id, name, marketplace (home marketplace) and marketplaces (every marketplace the brand sells in or lists on: CA, US, UK) per brand.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const data = await localApi('/api/brands?preset=last30d'); // '30d' was never a valid preset key
      const CODE = { A2EUQ1WTGCTBG2: 'CA', ATVPDKIKX0DER: 'US', A1F83G8C2ARO7P: 'UK' };
      // Every marketplace the brand is active in: its configured list, any
      // marketplace with 30-day sales, and stores it has listings or stock in
      // (UK lives on the separate RMCo Intl account).
      const marketsOf = b => {
        const set = new Set(String(b.marketplace || 'CA').split(',').map(x => x.trim().toUpperCase()).filter(Boolean));
        for (const [mp, m] of Object.entries(b.metrics?.summary?.byMp || {})) if ((m.units || 0) > 0 || (m.sales || 0) > 0) set.add(m.code || CODE[mp] || mp);
        for (const store of [b.asinListingsByMp, b.asinInventoryByMp]) {
          for (const [mp, v] of Object.entries(store || {})) {
            const n = Object.keys(v || {}).filter(k => !k.startsWith('_')).length;
            if (n && CODE[mp]) set.add(CODE[mp]);
          }
        }
        return ['CA', 'US', 'UK'].filter(c => set.has(c)).concat([...set].filter(c => !['CA', 'US', 'UK'].includes(c)));
      };
      const brands = (data.brands || []).map(b => ({ id: b.id, name: b.name, marketplace: (b.marketplace || 'CA').split(',')[0].trim(), marketplaces: marketsOf(b) }));
      return {
        lastSync: data.lastSync,
        count: brands.length,
        note: 'This is the complete brand list — always present all of them, including internal buckets like unknown-brand and general-wholesale.',
        brands,
      };
    },
  },
  {
    name: 'get_brand_report',
    description: 'Full report dataset for one brand and period: summary (units, revenue CAD/USD, sessions, CVR, Buy Box, refunds, ad summary with spend/sales/clicks/impressions/ACOS/TACOS), per-ASIN products, true order counts, inventory, and a prior comparison period. Defaults to last calendar month vs the month before. Pass from/to (YYYY-MM-DD) for a custom window; compFrom/compTo for a custom comparison. Set includeDaily=true only when you need day-by-day series (large). Ads data is Sponsored Products only, CA+US, 7-day attribution (14-day fallback for pre-May-2026 rows; dataset.adAttribution says which).',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand id from list_brands, e.g. "zellies"' },
        from: { type: 'string', description: 'Period start YYYY-MM-DD' },
        to: { type: 'string', description: 'Period end YYYY-MM-DD' },
        compFrom: { type: 'string', description: 'Comparison start YYYY-MM-DD (with compTo)' },
        compTo: { type: 'string', description: 'Comparison end YYYY-MM-DD (with compFrom)' },
        includeDaily: { type: 'boolean', description: 'Include daily revenue/units series (default false — large)' },
      },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: async args => {
      const data = await localApi(`/api/brand-report-dataset/${encodeURIComponent(args.brandId)}` +
        qs({ from: args.from, to: args.to, compFrom: args.compFrom, compTo: args.compTo }));
      if (!args.includeDaily) {
        delete data.dailySeries; delete data.dailySeriesPrev;
        delete data.ytdSeries; delete data.ytdSeriesPrev;
      }
      return data;
    },
  },
  {
    name: 'get_brand_ads',
    description: 'All-ad-types rollup for a brand and period: Sponsored Products (ASIN-level, 7-day attribution), Sponsored Brands and Sponsored Display (campaign-level from daily_brand_ads, tracked since Jun 2026), combined totals, and TACOS (total ad spend \u00f7 total sales revenue) per marketplace — the master-sheet "ALL AD TYPES" numbers without the sheet. Defaults to the last 30 days. Use this for true TACOS; get_brand_report ad summary is SP only.',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand id from list_brands' },
        from: { type: 'string', description: 'Period start YYYY-MM-DD (default: 30 days ago)' },
        to: { type: 'string', description: 'Period end YYYY-MM-DD (default: today PST)' },
      },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: args => localApi(`/api/brand-ads/${encodeURIComponent(args.brandId)}` +
      qs({ from: args.from, to: args.to })),
  },
  {
    name: 'get_ads_campaigns',
    description: 'Sponsored Products campaign structure snapshot for a brand: campaigns with budgets, states, targeting type, ASINs, keyword/negative counts. Set full=true for complete keywords/targets/negatives detail (large — only when designing or auditing structure). Refreshed daily.',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        profile: { type: 'string', enum: ['CA', 'US'], description: 'Ads profile, default CA' },
        full: { type: 'boolean', description: 'Include full keyword/target/negative detail (default false)' },
      },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: args => localApi('/api/ads/campaigns' +
      qs({ brand: args.brandId, profile: args.profile || 'CA', full: args.full ? 1 : undefined })),
  },
  {
    name: 'get_search_terms',
    description: 'Rolling 30-day clicked search terms for a brand (Sponsored Products) with campaign/ad-group/keyword context — spend, clicks, orders per term. Refreshed Mondays; response includes the data window. Use for negation lists, exact-match harvest, and match-type migration.',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        profile: { type: 'string', enum: ['CA', 'US'], description: 'Ads profile, default CA' },
      },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: args => localApi('/api/ads/search-terms' + qs({ brand: args.brandId, profile: args.profile || 'CA' })),
  },
  {
    name: 'get_datadive',
    description: 'ORGANIC keyword data for a brand from Data Dive: per-keyword current rank, 30d-ago rank, trend, search volume, relevancy, and SQP where present. Contains NO advertising metrics by design — ads data comes only from get_brand_report, get_ads_campaigns, and get_search_terms (Amazon-direct). Refreshed Mondays. First stop for keyword tiers (Defend/Strike/Index gap/Long shot) and rank-movement tables.',
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: args => localApi(`/api/datadive/${encodeURIComponent(args.brandId)}`),
  },
  {
    name: 'get_listing_content',
    description: 'Full listing content per ASIN for a brand, pulled read-only from Amazon weekly: variant relationships (parent ASIN + variation theme), structured attributes (flavour/size/count), image count, bullets, description, BACKEND SEARCH TERMS (seller-private — never show in client-facing output), listing status and suppression issues. Pass asin for one listing with the full description. First stop for seo-asin-audit and listing-copy catalog audit mode — no pasting from Seller Central needed.',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        asin: { type: 'string', description: 'Optional — narrow to one ASIN and include the full description' },
      },
      required: ['brandId'],
      additionalProperties: false,
    },
    handler: args => localApi(`/api/listing-content/${encodeURIComponent(args.brandId)}` + qs({ asin: args.asin })),
  },
  {
    name: 'get_listing_health',
    description: 'Current listing-health report across all brands: Buy Box losses (with winning seller and price), suppressed/stranded/inactive listings, unfulfillable units. Use for the catalog-health dimension of audits.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => localApi('/api/health'),
  },
  {
    name: 'get_reconciliation',
    description: 'INTERNAL (never client-facing): the nightly Amazon-vs-Sellerboard reconciliation ledger. Rows per day × marketplace × scope (account | account_7d | brand | asin) × metric with amazon_value, sellerboard_value, delta, delta_pct and status (match | flag | sb_only | amz_only). Tolerance: money max($25, 1%), counts max(2, 1%); fees and refunds 10% because Sellerboard books them to the order day and Amazon posts them a day or two later, so daily rows lag each other — read account_7d for the real signal. Sellerboard money is converted from the account currency (RMC = USD) to each marketplace\'s own. Defaults to the last 7 days; pass status=flag to see only disagreements.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'YYYY-MM-DD (default: 7 days ago)' },
        to: { type: 'string', description: 'YYYY-MM-DD (default: yesterday)' },
        scope: { type: 'string', enum: ['account', 'account_7d', 'brand', 'asin'] },
        mp: { type: 'string', description: 'Marketplace code (CA, US, UK, WMCA) or "*" for blended sessions rows' },
        status: { type: 'string', enum: ['match', 'flag', 'sb_only', 'amz_only'] },
        metric: { type: 'string', description: 'units | sales | ad_spend (Sponsored Products only, both sides) | refunds | refund_amount | amazon_fees (charges excluding storage, both sides)' },
        limit: { type: 'number', description: 'Max rows (default 500, max 5000)' },
      },
      additionalProperties: false,
    },
    handler: args => localApi('/api/reconciliation' + qs({ from: args.from, to: args.to, scope: args.scope, mp: args.mp, status: args.status, metric: args.metric, limit: args.limit })),
  },
  // ── FBA fee audit (Mike, 2026-11-27): settlements + fee preview, CA|US|UK (UK added 2026-12-04) ──

  // ── Promo credits (Mike, 2026-12-07): the chat is the front door ─────────
  // Paste Seller Central deal screenshots into the chat; Claude reads them,
  // pulls the real deal fees from settlements, and logs one event per brand
  // per marketplace here. The app owns the record: credit + deal fees land in
  // margin on the event days, the Promos page tracks claimed / deducted.
  {
    name: 'get_promo_events',
    description: 'Brand promo credit events (brand-funded event discounts + Amazon deal fees, claimed back from the brand as a deduction on the next invoice). Without brandId: every brand\'s events + terms. Each event: id, brand_id, mp_id, currency, name, dates, scope + asins, discount_pct, asin_pct, base_overrides (normal price per ASIN), fee fields, status (draft|claimed|deducted), draft_total (the claim), actual_amount, invoice_ref, the three confirmations (dates_/pct_/fees_confirmed_at), totals (discount, coveredDiscount, feeCost, coveredFees, netEffect) and lines (per ASIN: units, sales, basePrice, eventPrice, discount, credit).',
    inputSchema: { type: 'object', properties: { brandId: { type: 'string', description: 'Brand id from list_brands (optional)' } }, additionalProperties: false },
    handler: async args => {
      const data = await localApi('/api/promo-credits' + (args.brandId ? '/' + encodeURIComponent(args.brandId) : ''));
      return data;
    },
  },
  {
    name: 'get_deal_fees',
    description: 'The fees Amazon actually charged for deals and coupons around an event, read from settlement reports: one row per deal (dealId = Amazon\'s deal UUID, kind deal|coupon, participationFee = flat per deal, performanceFee = % of the deal\'s sales, total, postedDates). Fees post a few days after a deal ends; the scan covers from..to+21 days. Settlement rows carry NO ASIN or brand — match deals to brands by the deal ID shown in the user\'s Seller Central screenshots; if IDs aren\'t visible, ask the user which deals belong to which brand (never guess).',
    inputSchema: {
      type: 'object',
      properties: {
        marketplace: { type: 'string', enum: ['CA', 'US', 'UK'] },
        from: { type: 'string', description: 'Event start YYYY-MM-DD' },
        to: { type: 'string', description: 'Event end YYYY-MM-DD' },
      },
      required: ['marketplace', 'from', 'to'], additionalProperties: false,
    },
    handler: args => localApi('/api/settlements/deal-fees' + qs({ marketplace: args.marketplace, from: args.from, to: args.to })),
  },
  {
    name: 'create_promo_event',
    description: 'Log ONE brand-funded promo event for one brand on one marketplace and draft its claim. Workflow from deal screenshots: (1) read each deal: ASINs, deal price, the reference/was price it discounts FROM, start/end, deal ID if shown; (2) list_brands → map ASINs to brands; (3) get_deal_fees for the event dates → each deal\'s real fees; (4) call this once per brand+marketplace with scope "asins", the deal ASINs, normalPrices = the reference price per ASIN, eventFees = that brand\'s deals\' total fees (Amazon\'s actual charges), and the coverage % from the brand\'s terms (get_promo_events) unless the user says otherwise; (5) show the user the returned claim (totals + per-ASIN lines) and ask them to confirm dates, coverage % and fee coverage with the brand — only then set the confirmations via update_promo_event. Never invent prices, fees or percentages: missing → ask. The draft re-computes from real sales: discount = (normal price − realized event price) × units, + promotions, × coverage %, + covered fees.',
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        marketplace: { type: 'string', enum: ['CA', 'US', 'UK'] },
        name: { type: 'string', description: 'e.g. "Black Friday / Cyber Monday 2026"' },
        start: { type: 'string', description: 'YYYY-MM-DD, first deal day (PST)' },
        end: { type: 'string', description: 'YYYY-MM-DD, last deal day (PST)' },
        scope: { type: 'string', enum: ['asins', 'catalog'], description: '"asins" (the deal ASINs — use this for deals) or "catalog"' },
        asins: { type: 'array', items: { type: 'string' } },
        normalPrices: { type: 'object', additionalProperties: { type: 'number' }, description: 'ASIN → the price the deal discounts FROM (reference / was price), marketplace currency' },
        discountPct: { type: 'number', description: '% of the discount the brand covers (0-100); default = brand terms' },
        asinPct: { type: 'object', additionalProperties: { type: 'number' }, description: 'Per-ASIN coverage % overrides' },
        eventFees: { type: 'number', description: 'Total actual deal fees for this brand\'s deals (from get_deal_fees), marketplace currency' },
        feesCovered: { type: 'boolean', description: 'Brand covers the deal fees (default = brand terms)' },
        feePct: { type: 'number', description: 'Only if NOT using actual fees: % of deal sales' },
        feeDaily: { type: 'number', description: 'Only if NOT using actual fees: base fee per day' },
        cap: { type: 'number', description: 'Optional max credit' },
        baselineFrom: { type: 'string', description: 'Optional normal-price window start (used only for ASINs without normalPrices)' },
        baselineTo: { type: 'string' },
        notes: { type: 'string', description: 'Source, e.g. "From Seller Central deal screenshots; deal IDs …"' },
      },
      required: ['brandId', 'marketplace', 'name', 'start', 'end'], additionalProperties: false,
    },
    handler: async args => {
      const body = {
        mp: args.marketplace, name: args.name, start: args.start, end: args.end,
        scope: args.scope || (args.asins?.length ? 'asins' : 'catalog'), asins: args.asins || [],
        baseOverrides: args.normalPrices, asinPct: args.asinPct, discountPct: args.discountPct,
        eventFees: args.eventFees, feesCovered: args.feesCovered, feePct: args.feePct, feeDaily: args.feeDaily,
        cap: args.cap, baselineFrom: args.baselineFrom, baselineTo: args.baselineTo, notes: args.notes,
      };
      for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
      const out = await localApi(`/api/promo-credits/${encodeURIComponent(args.brandId)}/events`, { method: 'POST', body });
      return { event: slimEvent(out.event), totals: out.totals, url: 'https://app.rockymountainco.ca/promos.html' };
    },
  },
  {
    name: 'update_promo_event',
    description: 'Change a promo event (re-drafts the claim). Use for: corrections (dates, ASINs, normal prices, %, fees), the three confirmations once the USER says the brand agreed (confirmDates / confirmPct / confirmFees = true), status "claimed" when the claim was sent (needs all three confirmations), and status "deducted" with actualAmount + invoiceRef when the brand deducted it on an invoice. Changing dates, % or fees clears that confirmation automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        eventId: { type: 'string' },
        name: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
        scope: { type: 'string', enum: ['asins', 'catalog'] }, asins: { type: 'array', items: { type: 'string' } },
        normalPrices: { type: 'object', additionalProperties: { type: 'number' } },
        discountPct: { type: 'number' }, asinPct: { type: 'object', additionalProperties: { type: 'number' } },
        excludedAsins: { type: 'array', items: { type: 'string' } },
        eventFees: { type: 'number' }, feesCovered: { type: 'boolean' }, feePct: { type: 'number' }, feePctCovered: { type: 'boolean' }, feeDaily: { type: 'number' },
        cap: { type: 'number' },
        confirmDates: { type: 'boolean' }, confirmPct: { type: 'boolean' }, confirmFees: { type: 'boolean' },
        status: { type: 'string', enum: ['draft', 'claimed', 'deducted'] },
        actualAmount: { type: 'number', description: 'What the brand actually deducted (marketplace currency)' },
        invoiceRef: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['eventId'], additionalProperties: false,
    },
    handler: async args => {
      const { eventId, normalPrices, ...rest } = args;
      const body = { ...rest };
      if (normalPrices) body.baseOverrides = normalPrices;
      const out = await localApi(`/api/promo-credits/events/${encodeURIComponent(eventId)}`, { method: 'PUT', body });
      return { event: slimEvent(out.event), totals: out.totals, url: 'https://app.rockymountainco.ca/promos.html' };
    },
  },
  {
    name: 'set_promo_terms',
    description: 'Save a brand\'s negotiated promo terms (new events start from them): discountPct = % of the discount the brand covers, feePctCovered = covers the % deal fee, feesCovered = covers daily/flat deal fees, notes. Only when the user states the terms.',
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' }, discountPct: { type: 'number' }, feePctCovered: { type: 'boolean' }, feesCovered: { type: 'boolean' }, notes: { type: 'string' } },
      required: ['brandId', 'discountPct'], additionalProperties: false,
    },
    handler: args => localApi(`/api/promo-credits/${encodeURIComponent(args.brandId)}/rule`, { method: 'PUT', body: { discountPct: args.discountPct, feePctCovered: args.feePctCovered, feesCovered: args.feesCovered, notes: args.notes } }),
  },
  {
    name: 'list_settlements',
    description: 'Amazon settlement reports (V2 flat file, auto-generated by Amazon) for one marketplace, newest first: reportId, settlementId, settlementStartDate, settlementEndDate, depositDate, totalAmount, currency. Use the reportId with get_settlement_fees (same marketplace). CA|US = NA account; UK = RMCo Intl (EU endpoint), GBP.',
    inputSchema: {
      type: 'object',
      properties: {
        marketplace: { type: 'string', enum: ['CA', 'US', 'UK'], description: 'CA (CAD) and US (USD) read the NA account; UK reads RMCo Intl on the EU endpoint and returns GBP' },
        limit: { type: 'number', description: 'How many settlements (default 6, max 20)' },
      },
      required: ['marketplace'],
      additionalProperties: false,
    },
    handler: args => localApi('/api/settlements' + qs({ marketplace: args.marketplace, limit: args.limit })),
  },
  {
    name: 'get_settlement_fees',
    description: 'Per order-line FBA fees from ONE settlement report (the week being audited), filtered to SKUs starting with skuPrefix. lines: one per order-id + order-item-code, transaction-type Order, with postedDate, orderId, orderItemCode, sku, qty (Σ quantity-purchased on ItemPrice/Principal), principal (Σ ItemPrice/Principal), tax (Σ ItemPrice/Tax), fbaFee (Σ FBAPerUnitFulfillmentFee), marketplaceName — only lines with a non-zero FBA fee, capped at 2,000 (truncated:true past that). credits: Fee Adjustment rows from the audited report (orderId, sku, amount, amountDescription). Fee Adjustment rows often carry a blank SKU; it is filled from any row with the same order-id across the audited report AND extraReportIds (prior weeks) — the extra reports are used only for that mapping.',
    inputSchema: {
      type: 'object',
      properties: {
        marketplace: { type: 'string', enum: ['CA', 'US', 'UK'], description: 'CA (CAD) and US (USD) read the NA account; UK reads RMCo Intl on the EU endpoint and returns GBP' },
        reportId: { type: 'string', description: 'reportId of the settlement being audited (from list_settlements)' },
        skuPrefix: { type: 'string', description: 'Keep SKUs starting with this, e.g. "ZE-"' },
        extraReportIds: { type: 'array', items: { type: 'string' }, description: 'Prior-week settlement reportIds, used only to map blank-SKU credits back to SKUs' },
      },
      required: ['marketplace', 'reportId', 'skuPrefix'],
      additionalProperties: false,
    },
    handler: args => localApi('/api/settlements/fees' + qs({ marketplace: args.marketplace, reportId: args.reportId, skuPrefix: args.skuPrefix, extra: (args.extraReportIds || []).join(',') })),
  },
  {
    name: 'get_fee_preview',
    description: 'Amazon Fee Preview (GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA) per SKU for one marketplace, filtered by skuPrefix or brandId: sku, asin, longest/median/shortest side, unit-of-dimension, item-package-weight, unit-of-weight, product-size-weight-band (or tier), your-price, currency, plus EVERY fee column in the report passed through as-is (estimated-pick-pack-fee-per-unit, expected-fulfillment-fee-per-unit, estimated-fee-total, …; the list is in feeColumns). Rows are routed by Amazon store (amazon-store column), not SKU prefix: UK returns only Amazon.co.uk rows in GBP even where SKUs share a prefix with CA (Zellies ZE-...-UK). Cached up to 24h per seller account; reportGeneratedAt says when Amazon produced it.',
    inputSchema: {
      type: 'object',
      properties: {
        marketplace: { type: 'string', enum: ['CA', 'US', 'UK'], description: 'CA (CAD) and US (USD) read the NA account; UK reads RMCo Intl on the EU endpoint and returns GBP' },
        skuPrefix: { type: 'string', description: 'Keep SKUs starting with this, e.g. "ZE-"' },
        brandId: { type: 'string', description: 'Brand id from list_brands — keeps that brand\'s ASINs' },
      },
      required: ['marketplace'],
      additionalProperties: false,
    },
    handler: args => localApi('/api/fee-preview' + qs({ marketplace: args.marketplace, skuPrefix: args.skuPrefix, brandId: args.brandId })),
  },
];

// ── JSON-RPC over Streamable HTTP ────────────────────────────────────────────

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id != null ? msg.id : null, -32600, 'Invalid request');
  }
  // Notifications (no id) get no response body.
  if (msg.id === undefined || msg.id === null) return null;

  switch (msg.method) {
    case 'initialize': {
      const requested = msg.params && msg.params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : '2025-03-26';
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'RMC Brand Dashboard', version: '1.0.0' },
        instructions: 'Tools over the RMC brand dashboard (read-only except promo credits: create_promo_event / update_promo_event / set_promo_terms log brand-funded event discounts — from Seller Central deal screenshots pasted into the chat — so they land in margin). Amazon CA/US/UK sales, sessions, ads, search terms, Data Dive keywords). Start with list_brands to get brand ids. Ad data: get_brand_report is Sponsored Products only (7-day attribution); get_brand_ads adds SB/SD + true TACOS. Always state the period and pull time next to any number you quote.',
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, {
        tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === (msg.params && msg.params.name));
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${msg.params && msg.params.name}`);
      try {
        const data = await tool.handler((msg.params && msg.params.arguments) || {});
        let text = JSON.stringify(data);
        if (text.length > MAX_RESULT_CHARS) {
          text = JSON.stringify({
            error: 'Result too large for chat context. Narrow the query (shorter period, full=false, includeDaily=false).',
            topLevelKeys: Object.keys(data || {}),
          });
        }
        return rpcResult(msg.id, { content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        // Tool execution errors are results, not protocol errors (MCP spec).
        return rpcResult(msg.id, { content: [{ type: 'text', text: `Tool failed: ${err.message}` }], isError: true });
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

function mountMcp(app, { internalToken } = {}) {
  _internalToken = internalToken || null;
  if (!TOKEN) {
    console.warn('[MCP] MCP_TOKEN not set — endpoint NOT mounted (fail closed)');
  } else {
    const path = `/mcp/${TOKEN}`;

    app.post(path, express.json({ limit: '2mb' }), async (req, res) => {
      try {
        const body = req.body;
        const response = Array.isArray(body)
          ? (await Promise.all(body.map(handleMessage))).filter(Boolean)
          : await handleMessage(body);
        if (response === null || (Array.isArray(response) && response.length === 0)) {
          return res.status(202).end();
        }
        res.json(response);
      } catch (err) {
        console.error('[MCP] handler error:', err.message);
        res.status(500).json(rpcError(null, -32603, 'Internal error'));
      }
    });

    // No server-initiated streams; sessions are stateless.
    app.get(path, (req, res) => res.status(405).end());
    app.delete(path, (req, res) => res.status(200).end());

    console.log('[MCP] endpoint mounted at /mcp/<token>');
  }

  // Any other /mcp path (stale/rotated token, bare /mcp, or token env unset)
  // must 404 here instead of falling through to basicAuth's 401: claude.ai's
  // connector setup reads a 401 from the MCP URL as "OAuth-protected" and
  // attempts dynamic client registration, which dies with the opaque
  // "Couldn't register with sign-in service" toast.
  app.all('/mcp', (req, res) => res.status(404).json({ error: 'not found' }));
  app.all('/mcp/*', (req, res) => res.status(404).json({ error: 'not found' }));
}

module.exports = { mountMcp };
