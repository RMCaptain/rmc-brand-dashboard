'use strict';
/**
 * Settlement + fee-preview readers for the FBA fee audit skill (Mike,
 * 2026-11-27). Read-only, marketplace CA|US|UK. CA/US read the NA seller
 * account (NA endpoint); UK reads RMCo Intl, a separate seller account on the
 * EU endpoint with its own credential set (SP_API_*_EU), and returns GBP.
 *
 *  - listSettlements:   Amazon's auto-generated V2 settlement flat files
 *                       (getReports — never createReport), newest first.
 *  - getSettlementFees: per order-line principal / tax / FBA fee for SKUs
 *                       under a prefix, plus Fee Adjustment credits. Prior
 *                       weeks' files are used ONLY to map blank-SKU credits
 *                       back to a SKU via order-id.
 *  - getFeePreview:     GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA per SKU, every
 *                       fee column passed through, cached 24h.
 *
 * Settlement documents are immutable once DONE, so parsed files are cached
 * in memory by reportId (small LRU). Roles: settlements need Finance &
 * Accounting; the fee preview report needs Amazon Fulfillment — a 403 from
 * Amazon surfaces as a clear error naming the role.
 */
const { getAccessToken, spRequest, createReport, waitForReport, downloadReport, sleep } = require('./amazon');
const MP = require('./marketplaces');

const SETTLEMENT_TYPE = 'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2';
const FEE_PREVIEW_TYPE = 'GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA';
const CURRENCY_OF = { CA: 'CAD', US: 'USD', UK: 'GBP' };

function mpIdFor(marketplace) {
  const code = String(marketplace || '').toUpperCase();
  if (!CURRENCY_OF[code]) throw new Error(`marketplace must be CA, US or UK (got "${marketplace}")`);
  const mpId = MP.idByCode(code);
  return { code, mpId, currency: CURRENCY_OF[code], region: MP.byId(mpId)?.region || 'na' };
}

// ── TSV parsing (Amazon flat files: tab-separated, header row first) ────────
function parseTsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.length);
  if (!lines.length) return { header: [], rows: [] };
  const header = lines[0].split('\t').map(h => h.trim().toLowerCase());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split('\t');
    const row = {};
    for (let c = 0; c < header.length; c++) row[header[c]] = (cells[c] ?? '').trim();
    rows.push(row);
  }
  return { header, rows };
}
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };

// ── Report document cache ───────────────────────────────────────────────────
const docCache = new Map();   // `${region}:${reportId}` → { header, rows, fetchedAt }
const DOC_CACHE_MAX = 12;
async function loadReportRows(reportId, token, { region = 'na' } = {}) {
  const key = `${region}:${reportId}`;
  const hit = docCache.get(key);
  if (hit) return hit;
  const res = await spRequest('GET', `/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`, token, null, 45000, { region });
  if (res.status === 403) throw new Error('SP-API 403 reading report — the app lacks the Finance & Accounting role (settlements) or Amazon Fulfillment role (fee preview)');
  if (res.status !== 200) throw new Error(`getReport ${reportId}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  const docId = res.body.reportDocumentId;
  if (!docId) throw new Error(`report ${reportId} has no document (status ${res.body.processingStatus})`);
  let text;
  for (let attempt = 1; ; attempt++) {
    try { text = await downloadReport(docId, token, { region }); break; }
    catch (e) {
      if (attempt >= 4 || !/QuotaExceeded|429/.test(e.message)) throw e;
      console.warn(`[Settlements] document quota hit (${reportId}) — retry ${attempt}/3 in ${attempt * 20}s`);
      await sleep(attempt * 20000);
    }
  }
  const parsed = parseTsv(text);
  parsed.fetchedAt = new Date().toISOString();
  parsed.createdTime = res.body.createdTime;
  parsed.processingEndTime = res.body.processingEndTime;
  docCache.set(key, parsed);
  if (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value);
  return parsed;
}

async function getReportsList(token, { reportTypes, mpId, pageSize = 20, processingStatuses = 'DONE', createdSince, region = 'na' } = {}) {
  const q = new URLSearchParams({ reportTypes, pageSize: String(pageSize), processingStatuses });
  if (mpId) q.set('marketplaceIds', mpId);
  if (createdSince) q.set('createdSince', createdSince);
  const res = await spRequest('GET', `/reports/2021-06-30/reports?${q}`, token, null, 45000, { region });
  if (res.status === 403) {
    const e = new Error(`SP-API 403 listing ${reportTypes} (${region.toUpperCase()} account) — check the app roles (Finance & Accounting for settlements, Amazon Fulfillment for fee preview). Amazon said: ${JSON.stringify(res.body).slice(0, 300)}`);
    e.status = 403;
    throw e;
  }
  if (res.status !== 200) throw new Error(`getReports: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  return res.body.reports || [];
}

// ── 1. list_settlements ─────────────────────────────────────────────────────
async function listSettlements(marketplace, { limit = 6 } = {}) {
  const { mpId, currency, code, region } = mpIdFor(marketplace);
  const token = await getAccessToken(region);
  const cap = Math.max(1, Math.min(Number(limit) || 6, 20));
  // Over-fetch: the marketplaceIds filter is advisory for settlement files
  // (they are per settlement group), so confirm by the file's own currency.
  const reports = await getReportsList(token, { reportTypes: SETTLEMENT_TYPE, mpId, pageSize: Math.min(cap * 3, 60), region });
  const out = [];
  for (const r of reports) {
    if (out.length >= cap) break;
    try {
      const doc = await loadReportRows(r.reportId, token, { region });
      const head = doc.rows[0] || {};
      if ((head['currency'] || '').toUpperCase() !== currency) continue;
      out.push({
        reportId: r.reportId,
        settlementId: head['settlement-id'] || null,
        settlementStartDate: head['settlement-start-date'] || null,
        settlementEndDate: head['settlement-end-date'] || null,
        depositDate: head['deposit-date'] || null,
        totalAmount: num(head['total-amount']),
        currency: head['currency'] || currency,
        rows: doc.rows.length,
        createdTime: r.createdTime,
      });
    } catch (e) {
      console.warn(`[Settlements] skip ${r.reportId}: ${e.message}`);
    }
    await sleep(300);
  }
  out.sort((a, b) => String(b.settlementEndDate || '').localeCompare(String(a.settlementEndDate || '')));
  return { marketplace: code, currency, region, count: out.length, settlements: out };
}

// ── 2. get_settlement_fees ──────────────────────────────────────────────────
function computeSettlementFees(auditedRows, extraRowSets, skuPrefix, { cap = 2000 } = {}) {
  const prefix = String(skuPrefix || '');
  const matches = sku => prefix ? sku.startsWith(prefix) : true;
  // order-id → sku, from every file (credits often arrive with a blank SKU).
  const skuByOrder = {};
  for (const rows of [auditedRows, ...extraRowSets]) {
    for (const r of rows) {
      const sku = r['sku'];
      const oid = r['order-id'];
      if (sku && oid && !skuByOrder[oid]) skuByOrder[oid] = sku;
    }
  }
  const skuOf = r => r['sku'] || skuByOrder[r['order-id']] || '';

  const lineMap = new Map();
  const credits = [];
  for (const r of auditedRows) {
    const sku = skuOf(r);
    if (!matches(sku)) continue;
    const tt = r['transaction-type'];
    if (tt === 'Order') {
      const key = `${r['order-id']}|${r['order-item-code']}`;
      const l = lineMap.get(key) || (lineMap.set(key, {
        postedDate: r['posted-date'] || null, orderId: r['order-id'], orderItemCode: r['order-item-code'] || null,
        sku, qty: 0, principal: 0, tax: 0, fbaFee: 0, marketplaceName: r['marketplace-name'] || null,
      }), lineMap.get(key));
      const at = r['amount-type'], ad = r['amount-description'], amt = num(r['amount']);
      if (at === 'ItemPrice' && ad === 'Principal') { l.qty += num(r['quantity-purchased']); l.principal += amt; }
      else if (at === 'ItemPrice' && ad === 'Tax') l.tax += amt;
      if (ad === 'FBAPerUnitFulfillmentFee') l.fbaFee += amt;
    } else if (tt === 'Fee Adjustment') {
      credits.push({ postedDate: r['posted-date'] || null, orderId: r['order-id'] || null, sku, amount: num(r['amount']), amountDescription: r['amount-description'] || null });
    }
  }
  const round = v => Math.round(v * 100) / 100;
  let lines = [...lineMap.values()].filter(l => Math.abs(l.fbaFee) >= 0.005)
    .map(l => ({ ...l, principal: round(l.principal), tax: round(l.tax), fbaFee: round(l.fbaFee) }));
  const truncated = lines.length > cap;
  if (truncated) lines = lines.slice(0, cap);
  return { lines, credits, truncated, lineCount: lineMap.size };
}

async function getSettlementFees(marketplace, { reportId, skuPrefix, extraReportIds = [] } = {}) {
  const { code, currency, region } = mpIdFor(marketplace);
  if (!reportId) throw new Error('reportId required');
  if (!skuPrefix) throw new Error('skuPrefix required (e.g. "ZE-")');
  const token = await getAccessToken(region);
  const audited = await loadReportRows(reportId, token, { region });
  // Wrong-account guard: a CA/US reportId asked for as UK (or the reverse)
  // would 404 on the other endpoint; a same-account file in the wrong
  // currency (CA vs US) is refused here.
  const fileCurrency = (audited.rows[0]?.['currency'] || '').toUpperCase();
  if (fileCurrency && fileCurrency !== currency) throw new Error(`settlement ${reportId} is in ${fileCurrency}, not ${currency} — pick a ${code} reportId from list_settlements`);
  const extras = [];
  for (const id of (Array.isArray(extraReportIds) ? extraReportIds : String(extraReportIds).split(',')).map(s => String(s).trim()).filter(Boolean)) {
    try { extras.push((await loadReportRows(id, token, { region })).rows); }
    catch (e) { console.warn(`[Settlements] extra ${id} skipped: ${e.message}`); }
  }
  const head = audited.rows[0] || {};
  const result = computeSettlementFees(audited.rows, extras, skuPrefix);
  return {
    marketplace: code, currency: head['currency'] || currency, reportId, skuPrefix,
    settlementId: head['settlement-id'] || null, settlementStartDate: head['settlement-start-date'] || null, settlementEndDate: head['settlement-end-date'] || null,
    extraReportsUsed: extras.length,
    ...result,
  };
}

// ── 3. get_fee_preview ──────────────────────────────────────────────────────
const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
const DIM_COLS = ['longest-side', 'median-side', 'shortest-side', 'unit-of-dimension', 'item-package-weight', 'unit-of-weight', 'product-size-weight-band', 'product-size-tier', 'your-price', 'sales-price', 'currency'];

// Amazon's Fee Preview for a unified NA account is ONE account-wide file:
// a row per SKU PER STORE (amazon-store column; CA rows in CAD/cm/g, US rows
// in USD/in/lb). Verified 2026-11-27: the "CA" document carried USD rows for
// SKUs listed in both stores. So: cache one document for the account and
// filter ROWS per request — never pick a document per marketplace.
// UK (RMCo Intl, EU account) works the same way: its document can carry a row
// per SKU per EU store, and Zellies UK SKUs share the ZE- prefix with CA, so
// the STORE column is what separates them, never the SKU prefix. A row whose
// store names some other marketplace (DE, FR...) is null and never returned.
const STORE_MATCH = {
  UK: v => /^(uk|gb|amazon\.co\.uk|united kingdom|great britain)$/i.test(v) || /\.co\.uk$/i.test(v),
  CA: v => /^(ca|amazon\.ca|canada)$/i.test(v) || /\.ca$/i.test(v),
  US: v => /^(us|amazon\.com|united states)$/i.test(v) || /\.com$/i.test(v),
};
const CODE_BY_CURRENCY = { CAD: 'CA', USD: 'US', GBP: 'UK' };
function rowMarketplace(r) {
  const store = (r['amazon-store'] || r['marketplace'] || r['marketplace-name'] || '').trim();
  if (store) {
    for (const code of Object.keys(STORE_MATCH)) if (STORE_MATCH[code](store)) return code;
    return null;   // a store we don't sell from as CA/US/UK — never guess from currency
  }
  return CODE_BY_CURRENCY[(r['currency'] || '').toUpperCase()] || null;
}
function previewCurrencyOf(rows) {
  for (const r of rows) { const c = (r['currency'] || '').toUpperCase(); if (c) return c; }
  return null;
}

// One cached document per seller account (region): NA (CA+US), EU (UK).
const accountPreview = {};   // region → { at, reportId, generatedAt, header, rows }
const PREVIEW_MPS = { na: ['CA', 'US'], eu: ['UK'] };
async function loadFeePreview(token, { force = false, region = 'na' } = {}) {
  const cached = accountPreview[region];
  if (!force && cached && Date.now() - cached.at < PREVIEW_TTL_MS) return cached;
  // Reusing a recent document needs getReports; if that's refused, go
  // straight to createReport (its own error then names the real problem).
  let recent = [];
  try { recent = await getReportsList(token, { reportTypes: FEE_PREVIEW_TYPE, pageSize: 5, createdSince: new Date(Date.now() - 2 * 864e5).toISOString(), region }); }
  catch (e) { if (e.status !== 403) throw e; console.warn(`[FeePreview] ${region}: ${e.message} — requesting a fresh report`); }
  let entry = null;
  for (const report of recent) {
    try {
      const parsed = await loadReportRows(report.reportId, token, { region });
      if (!parsed.rows.length) continue;
      entry = { at: Date.now(), reportId: report.reportId, generatedAt: report.processingEndTime || report.createdTime, header: parsed.header, rows: parsed.rows };
      break;
    } catch (e) { console.warn(`[FeePreview] reusing ${report.reportId} failed: ${e.message}`); }
  }
  if (!entry) {
    const id = await createReport(FEE_PREVIEW_TYPE, PREVIEW_MPS[region].map(c => MP.idByCode(c)), null, null, token, { region });
    const docId = await waitForReport(id, token, 20 * 60 * 1000, { region });
    const parsed = parseTsv(await downloadReport(docId, token, { region }));
    entry = { at: Date.now(), reportId: id, generatedAt: new Date().toISOString(), header: parsed.header, rows: parsed.rows };
  }
  accountPreview[region] = entry;
  return entry;
}

function shapePreviewRows(rows, header, { skuPrefix, asinSet, marketplace } = {}) {
  const feeCols = header.filter(h => /fee/.test(h) && !DIM_COLS.includes(h));
  const out = [];
  for (const r of rows) {
    if (marketplace && rowMarketplace(r) !== marketplace) continue;
    const sku = r['sku'] || '', asin = r['asin'] || '';
    if (skuPrefix && !sku.startsWith(skuPrefix)) continue;
    if (asinSet && !asinSet.has(asin)) continue;
    const o = { sku, asin, fnsku: r['fnsku'] || null, productName: r['product-name'] || null, fulfilledBy: r['fulfilled-by'] || null, store: r['amazon-store'] || null };
    for (const col of DIM_COLS) if (col in r) o[col] = r[col] === '' ? null : (isNaN(Number(r[col])) ? r[col] : Number(r[col]));
    for (const col of feeCols) o[col] = r[col] === '' ? null : (isNaN(Number(r[col])) ? r[col] : Number(r[col]));
    out.push(o);
  }
  return { rows: out, feeColumns: feeCols };
}

async function getFeePreview(marketplace, { skuPrefix, asinSet, brandId } = {}) {
  const { code, currency, region } = mpIdFor(marketplace);
  if (!skuPrefix && !asinSet) throw new Error('skuPrefix or brandId required');
  const token = await getAccessToken(region);
  const prev = await loadFeePreview(token, { region });
  const marketRows = prev.rows.filter(r => rowMarketplace(r) === code);
  if (!marketRows.length) throw new Error(`Fee Preview document ${prev.reportId} has no ${code} (${currency}) rows — nothing returned`);
  // Hard guard: every returned row must carry the marketplace's currency.
  const offCurrency = marketRows.filter(r => (r['currency'] || '').toUpperCase() !== currency);
  if (offCurrency.length) throw new Error(`Fee Preview ${code}: ${offCurrency.length} rows carry a currency other than ${currency} — refusing to mix marketplaces`);
  const shaped = shapePreviewRows(marketRows, prev.header, { skuPrefix, asinSet });
  const otherStores = prev.rows.length - marketRows.length;
  return { marketplace: code, currency, region, otherStoreRowsExcluded: otherStores, reportId: prev.reportId, reportGeneratedAt: prev.generatedAt, cachedAt: new Date(prev.at).toISOString(), skuPrefix: skuPrefix || null, brandId: brandId || null, count: shaped.rows.length, marketplaceRowsInDocument: marketRows.length, feeColumns: shaped.feeColumns, skus: shaped.rows };
}

// ── Settlement breakdown (promo audit, 2026-12-07) ──────────────────────────
// Totals per transaction-type / amount-type / amount-description for one
// settlement, plus the raw rows whose description matches `match` (default:
// deal / coupon / promotion / lightning / vine). Read-only.
async function summarizeSettlement(marketplace, { reportId, match } = {}) {
  const { code, currency, region } = mpIdFor(marketplace);
  if (!reportId) throw new Error('reportId required');
  const token = await getAccessToken(region);
  const doc = await loadReportRows(reportId, token, { region });
  const re = new RegExp(match || 'deal|coupon|promo|lightning|vine|event', 'i');
  const totals = {};
  const matches = [];
  for (const r of doc.rows.slice(1)) {
    const key = [r['transaction-type'] || '', r['amount-type'] || '', r['amount-description'] || ''].join(' | ');
    const t = totals[key] || (totals[key] = { count: 0, amount: 0 });
    t.count++; t.amount += num(r['amount']);
    if (re.test(key) && matches.length < 500) {
      matches.push({ postedDate: r['posted-date'] || r['posted-date-time'] || null, transactionType: r['transaction-type'], amountType: r['amount-type'], amountDescription: r['amount-description'], amount: num(r['amount']), sku: r['sku'] || null, orderId: r['order-id'] || null, promotionId: r['promotion-id'] || null });
    }
  }
  const head = doc.rows[0] || {};
  return {
    marketplace: code, currency: head['currency'] || currency, reportId,
    settlementStartDate: head['settlement-start-date'] || null, settlementEndDate: head['settlement-end-date'] || null,
    columns: doc.header,
    totals: Object.entries(totals).map(([k, v]) => ({ key: k, count: v.count, amount: Math.round(v.amount * 100) / 100 })).sort((a, b) => a.amount - b.amount),
    matches,
  };
}

// ── Deal / coupon fees per deal (promo credits, 2026-12-07) ─────────────────
// Amazon books each deal's fees as AmazonFees rows: "Deal Participation Fee"
// (flat per deal) and "Deal Performance Based Fee" (% of the deal's sales),
// keyed by the deal's UUID in the order-id column, no SKU/ASIN. Fees post a
// few days AFTER the deal ends, so the scan runs to `to` + 21 days. Coupons
// follow the same shape ("Coupon Participation/Performance Based Fee").
function settlementDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);           // CA/UK: dd.mm.yyyy
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);                   // US: yyyy-mm-dd
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function collectDealFees(rows, { from, to }) {
  const deals = {};
  for (const r of rows) {
    if ((r['transaction-type'] || '') !== 'AmazonFees') continue;
    const at = r['amount-type'] || '';
    const kind = /^Deal /i.test(at) ? 'deal' : /^Coupon /i.test(at) ? 'coupon' : null;
    if (!kind) continue;
    const posted = settlementDate(r['posted-date'] || r['posted-date-time']);
    if (from && posted && posted < from) continue;
    if (to && posted && posted > to) continue;
    const id = r['order-id'] || '(no id)';
    const d = deals[id] || (deals[id] = { dealId: id, kind, participationFee: 0, performanceFee: 0, otherFee: 0, postedDates: [] });
    const amt = -num(r['amount']);   // fees are negative in the file; report as positive cost
    if (/Participation/i.test(at)) d.participationFee += amt;
    else if (/Performance/i.test(at)) d.performanceFee += amt;
    else d.otherFee += amt;
    if (posted && !d.postedDates.includes(posted)) d.postedDates.push(posted);
  }
  const r2 = v => Math.round(v * 100) / 100;
  return Object.values(deals).map(d => ({ ...d, participationFee: r2(d.participationFee), performanceFee: r2(d.performanceFee), otherFee: r2(d.otherFee), total: r2(d.participationFee + d.performanceFee + d.otherFee) }))
    .sort((a, b) => b.total - a.total);
}
async function getDealFees(marketplace, { from, to } = {}) {
  const { code, currency, region } = mpIdFor(marketplace);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) throw new Error('from and to (YYYY-MM-DD) required — the event dates');
  const scanTo = new Date(Date.parse(to + 'T00:00:00Z') + 21 * 864e5).toISOString().slice(0, 10);
  // Pick settlements by the report's own data window (report metadata) and
  // download ONLY those — reading every file to find its dates ran into
  // Amazon's getReportDocument quota.
  const token = await getAccessToken(region);
  const { mpId } = mpIdFor(code);
  const reports = await getReportsList(token, { reportTypes: SETTLEMENT_TYPE, mpId, pageSize: 40, region });
  const used = [];
  const rows = [];
  const createdMax = new Date(Date.parse(scanTo + 'T00:00:00Z') + 10 * 864e5).toISOString().slice(0, 10);
  for (const rep of reports) {
    let s = String(rep.dataStartTime || '').slice(0, 10), e = String(rep.dataEndTime || '').slice(0, 10);
    if (s && e) { if (e < from || s > scanTo) continue; }
    else {
      // No data window in the metadata (seen on fresh settlements): decide by
      // creation date, then confirm from the file's own header.
      const created = String(rep.createdTime || '').slice(0, 10);
      if (!created || created < from || created > createdMax) continue;
    }
    const doc = await loadReportRows(rep.reportId, token, { region });
    const head = doc.rows[0] || {};
    if ((head['currency'] || '').toUpperCase() !== currency) continue;   // other settlement group
    s = settlementDate(head['settlement-start-date']) || s; e = settlementDate(head['settlement-end-date']) || e;
    if (!s || !e || e < from || s > scanTo) continue;
    rows.push(...doc.rows);
    used.push({ reportId: rep.reportId, start: s, end: e });
    await sleep(500);
  }
  const deals = collectDealFees(rows, { from, to: scanTo });
  const sum = k => Math.round(deals.filter(d => d.kind === k).reduce((t, d) => t + d.total, 0) * 100) / 100;
  return { marketplace: code, currency, eventFrom: from, eventTo: to, feesPostedThrough: scanTo, settlementsScanned: used, dealCount: deals.filter(d => d.kind === 'deal').length, couponCount: deals.filter(d => d.kind === 'coupon').length, dealFeesTotal: sum('deal'), couponFeesTotal: sum('coupon'), deals };
}

module.exports = { getDealFees, collectDealFees, settlementDate, summarizeSettlement, listSettlements, getSettlementFees, getFeePreview, computeSettlementFees, shapePreviewRows, parseTsv, previewCurrencyOf, rowMarketplace };
