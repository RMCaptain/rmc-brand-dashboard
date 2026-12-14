/**
 * Amazon SP-API Integration — Rocky Mountain Co.
 * Pulls: Sales & Traffic, Listing Status, FBA Inventory
 * Region: North America (US + CA)
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { pstDateStr, pstSubtractDays, pstMidnightAsUTC, pstEndOfDayAsUTC } = require('./dateUtils');

const LISTINGS_CACHE_PATH = path.join(__dirname, '../data/listings-cache.json');
const LISTINGS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Bump when the SHAPE of cached listingsData/inventory changes, so a cache
// written by older code (e.g. one that survives a warm-instance redeploy) is
// treated as stale and refetched instead of serving a missing field forever.
// v2 (2026-11-10): inventory objects gained reservedBreakdown.
// v3 (2026-12-03): per-marketplace inventory (inventoryByMp).
const LISTINGS_CACHE_VERSION = 3;
const IMAGE_CACHE_PATH = path.join(__dirname, '../data/image-cache.json');

// Marketplace facts (currency, code, region, hosts) come from the registry —
// single source of truth for every marketplace the dashboard knows about.
const MP = require('./marketplaces');

const MARKETPLACE_CURRENCY = MP.currencyMap();
const MARKETPLACE_CODE = MP.codeMap();

// EU-region marketplaces this account reads (UK = separate seller account on
// the EU endpoint). Empty unless the full EU credential set is present.
function euMarketplaceIds() {
  const has = !!(process.env.SP_API_REFRESH_TOKEN_EU && process.env.SP_API_CLIENT_ID_EU && process.env.SP_API_CLIENT_SECRET_EU);
  if (!has) return [];
  return (process.env.SP_API_MARKETPLACE_IDS_EU || 'A1F83G8C2ARO7P').split(',').map(x => x.trim()).filter(Boolean);
}

function getMarketplaceIds() {
  return (process.env.SP_API_MARKETPLACE_IDS || 'ATVPDKIKX0DER')
    .split(',').map(s => s.trim()).filter(Boolean);
}

// ─── HTTP Helpers ────────────────────────────────────────────────────────────

// Per-REGION token cache: refresh tokens (and for the separate UK account,
// the whole LWA app) are region-scoped. 'na' uses the existing env vars so
// every current call site behaves exactly as before; 'eu' activates when the
// _EU credential set lands (see MARKETPLACE-EXPANSION-PLAN.md).
const _regionTokens = {}; // region -> { token, expiry }

async function getAccessToken(region = 'na') {
  const c = _regionTokens[region];
  if (c && Date.now() < c.expiry) return c.token;
  const token = await _fetchAccessToken(region);
  _regionTokens[region] = { token, expiry: Date.now() + 50 * 60 * 1000 }; // tokens last 1h
  return token;
}

// Credential set per region. UK is a SEPARATE seller account with its own app
// registration, so eu carries its own client id/secret, not just a token.
function _regionCreds(region) {
  if (region === 'na') return {
    refresh_token: process.env.SP_API_REFRESH_TOKEN,
    client_id: process.env.SP_API_CLIENT_ID,
    client_secret: process.env.SP_API_CLIENT_SECRET,
  };
  const suffix = '_' + region.toUpperCase();
  const creds = {
    refresh_token: process.env['SP_API_REFRESH_TOKEN' + suffix],
    client_id: process.env['SP_API_CLIENT_ID' + suffix],
    client_secret: process.env['SP_API_CLIENT_SECRET' + suffix],
  };
  if (!creds.refresh_token || !creds.client_id || !creds.client_secret) {
    throw new Error(`SP-API credentials for region '${region}' are not configured (need SP_API_*${suffix} env vars)`);
  }
  return creds;
}

async function _fetchAccessToken(region = 'na') {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      ..._regionCreds(region)
    }).toString();

    const req = https.request({
      hostname: 'api.amazon.com',
      path: '/auth/o2/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        const json = JSON.parse(data);
        if (res.statusCode !== 200) reject(new Error(`LWA error: ${json.error_description || json.error}`));
        else resolve(json.access_token);
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function spRequest(method, path, token, body = null, timeoutMs = 45000, { region = 'na' } = {}) {
  const request = new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : null;
    const headers = {
      'x-amz-access-token': token,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    if (bodyStr) headers['Content-Length'] = Buffer.byteLength(bodyStr);

    const req = https.request({ hostname: MP.SP_API_HOSTS[region] || MP.SP_API_HOSTS.na, path, method, headers }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`SP-API request timed out after ${timeoutMs / 1000}s`)), timeoutMs)
  );
  return Promise.race([request, timeout]);
}

async function downloadUrl(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return downloadUrl(res.headers.location).then(resolve).catch(reject);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Reports API ─────────────────────────────────────────────────────────────

// Sales & Traffic reads the DATE portion of dataStartTime / dataEndTime and
// returns whole marketplace days for every date it covers. Callers pass a
// PST day as PST midnight → PST 23:59:59 in UTC (08:00Z D → 07:59:59Z D+1),
// whose UTC dates span D AND D+1: every request carried the next day too.
// Harmless on the first "yesterday" pull (D+1 had a few hours of data,
// ~3% high), but the day-2..4 traffic re-pull (added 2026-11-24) ran once
// D+1 was complete and wrote ~2x sessions / page views from Nov 20 on
// (weekly audit 2026-12-14: CA app 3,205 vs Sellerboard 1,288 on Dec 8).
// Normalize every S&T request to whole UTC days of the intended PST dates.
function stDataRange(dataRange) {
  const pstDate = v => {
    const str = String(v || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d);
  };
  const from = pstDate(dataRange.startDate || dataRange.start);
  const to = pstDate(dataRange.endDate || dataRange.end);
  if (!from || !to) return dataRange;
  return { start: `${from}T00:00:00Z`, end: `${to}T23:59:59Z` };
}

async function createReport(reportType, marketplaceIds, reportOptions, dataRange, token, { region = 'na' } = {}) {
  const body = { reportType, marketplaceIds };
  if (reportOptions) body.reportOptions = reportOptions;
  if (dataRange) {
    const range = reportType === 'GET_SALES_AND_TRAFFIC_REPORT' ? stDataRange(dataRange) : dataRange;
    body.dataStartTime = range.start;
    body.dataEndTime = range.end;
  }

  for (let attempt = 1; attempt <= 5; attempt++) {
    const currentToken = await getAccessToken(region);
    const res = await spRequest('POST', '/reports/2021-06-30/reports', currentToken, body, 45000, { region });
    if (res.status === 202) return res.body.reportId;
    const errCode = res.body?.errors?.[0]?.code;
    const isQuota = errCode === 'QuotaExceeded' || res.status === 429;
    const isTransient = errCode === 'InternalFailure' || (res.status >= 500 && res.status !== 501);
    if (attempt < 5 && (isQuota || isTransient)) {
      // Quota: short wait only — don't burn retries sitting in a loop for hours.
      // If quota is genuinely depleted, the backup cron (9am) will pick it up.
      const wait = isQuota ? 90000 : Math.min(attempt * 15000, 60000); // quota: 90s flat, transient: 15-60s
      const label = isQuota ? '90s' : `${Math.round(wait / 1000)}s`;
      console.warn(`[Reports] ${errCode} for ${reportType} — retrying in ${label} (attempt ${attempt}/5)`);
      await sleep(wait);
    } else {
      throw new Error(`Failed to create ${reportType}: ${JSON.stringify(res.body)}`);
    }
  }
}

async function waitForReport(reportId, token, maxWaitMs = 900000, { region = 'na' } = {}) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const res = await spRequest('GET', `/reports/2021-06-30/reports/${reportId}`, token, null, 45000, { region });
    const { processingStatus, reportDocumentId } = res.body;

    if (processingStatus === 'DONE') return reportDocumentId;
    if (processingStatus === 'FATAL' || processingStatus === 'CANCELLED') {
      throw new Error(`Report ${reportId} ended with status: ${processingStatus}`);
    }

    console.log(`[Sync] Report ${reportId} status: ${processingStatus || JSON.stringify(res.body).slice(0, 100)}`);
    await sleep(15000); // Poll every 15 seconds
  }
  throw new Error(`Report ${reportId} timed out`);
}

async function downloadReport(documentId, token, { region = 'na' } = {}) {
  const res = await spRequest('GET', `/reports/2021-06-30/documents/${documentId}`, token, null, 45000, { region });
  if (res.status !== 200) throw new Error(`Failed to get document ${documentId}: ${JSON.stringify(res.body)}`);

  const { url, compressionAlgorithm } = res.body;
  const buffer = await downloadUrl(url);

  if (compressionAlgorithm === 'GZIP') {
    return new Promise((resolve, reject) => {
      zlib.gunzip(buffer, (err, result) => {
        if (err) reject(err);
        else resolve(result.toString('utf8'));
      });
    });
  }
  return buffer.toString('utf8');
}

// ─── Report Parsers ──────────────────────────────────────────────────────────

function parseSalesTrafficReport(jsonStr) {
  const data = JSON.parse(jsonStr);
  const byAsin = {};

  // salesAndTrafficByAsin has one entry per child ASIN (aggregated across the date range)
  for (const item of (data.salesAndTrafficByAsin || [])) {
    const asin = item.childAsin || item.parentAsin;
    if (!asin) continue;

    const sales = item.salesByAsin || {};
    const traffic = item.trafficByAsin || {};

    if (!byAsin[asin]) byAsin[asin] = { revenue: 0, units: 0, sessions: 0, pageViews: 0, buyBoxPcts: [], cvrs: [] };

    byAsin[asin].revenue += sales.orderedProductSales?.amount || 0;
    byAsin[asin].units += sales.unitsOrdered || 0;
    // Sessions = browserSessions + mobileAppSessions SUMMED — Sellerboard's
    // definition (decision 2026-09-10: SB numbers are precedent). Amazon's
    // own `sessions` field deduplicates a visitor who used both device types
    // and reads ~15% lower; comparing it to SB made CVR look 3pts better
    // than SB showed. Fall back to `sessions` on reports without the split.
    const sess = (traffic.browserSessions != null || traffic.mobileAppSessions != null)
      ? (traffic.browserSessions || 0) + (traffic.mobileAppSessions || 0)
      : (traffic.sessions || 0);
    byAsin[asin].sessions += sess;
    byAsin[asin].pageViews += traffic.pageViews || 0;

    // API returns these as percentages (0–100), not decimals
    if (traffic.buyBoxPercentage != null) byAsin[asin].buyBoxPcts.push(traffic.buyBoxPercentage);
    if (traffic.unitSessionPercentage != null) byAsin[asin].cvrs.push(traffic.unitSessionPercentage);
  }

  const result = {};
  for (const [asin, d] of Object.entries(byAsin)) {
    result[asin] = {
      revenue: Math.round(d.revenue * 100) / 100,
      units: d.units,
      sessions: d.sessions,
      pageViews: d.pageViews,
      buyBox: d.buyBoxPcts.length ? avg(d.buyBoxPcts, 1) : null,
      cvr: d.cvrs.length ? avg(d.cvrs, 2) : null
    };
  }
  return result;
}

// Returns { byAsin, skus }.
//
// byAsin: one display record per ASIN, PREFERRING ACTIVE rows — ASINs commonly
// carry several SKUs (relaunches, old listings, merged catalog entries) and the
// old last-row-wins collapse could leave an Inactive SKU representing the ASIN.
// That was the root of the inventory-shows-0 bug: B004EB5C6I's 417 units sat on
// its Active SKU while an Inactive sibling SKU won the collapse and got queried
// instead.
//
// skus: EVERY seller SKU in the report. Inventory must be fetched for all of
// them — the FBA inventory response carries each SKU's true ASIN, so
// parseInventoryItems aggregates correctly no matter how many SKUs an ASIN has.
function parseListingsReport(tsvStr) {
  const lines = tsvStr.split('\n').filter(Boolean);
  if (lines.length < 2) return { byAsin: {}, skus: [] };

  const headers = lines[0].split('\t').map(h => h.trim().toLowerCase());
  const col = name => headers.indexOf(name);

  const byAsin = {};
  const skus = new Set();
  for (const line of lines.slice(1)) {
    const cols = line.split('\t');
    const sku  = cols[col('seller-sku')]?.trim() || '';
    if (sku) skus.add(sku);

    const asin = cols[col('asin1')]?.trim();
    if (!asin) continue;
    const status = (cols[col('status')]?.trim() || 'unknown').toLowerCase();
    // Keep the first row per ASIN, but let an active row replace an inactive one.
    if (byAsin[asin] && !(status === 'active' && byAsin[asin].status !== 'active')) continue;
    const productId   = cols[col('product-id')]?.trim() || '';
    const productType = cols[col('product-id-type')]?.trim() || '';
    // product-id-type: 1=ASIN, 2=ISBN, 3=UPC, 4=EAN
    const upc = (productType === '3' || productType === '4') ? productId : '';
    byAsin[asin] = {
      title: cols[col('item-name')]?.trim() || '',
      status,
      sellerSku: sku,
      imageUrl: cols[col('image-url')]?.trim() || '',
      upc
    };
  }
  return { byAsin, skus: [...skus] };
}

// ─── Catalog Items API ───────────────────────────────────────────────────────

// Fetch main product image URLs for a list of ASINs using individual lookups.
// Individual endpoint returns any catalog ASIN (not restricted to seller's active listings like the batch endpoint).
async function getAsinImages(asins, marketplaceIds, token) {
  const result = {};
  const mpIds = Array.isArray(marketplaceIds) ? marketplaceIds : [marketplaceIds];
  const mpParam = mpIds.join(',');
  let found = 0, missing = 0;

  console.log(`[Images] Fetching images for ${asins.length} ASINs (individual lookups)...`);

  for (const asin of asins) {
    if (result[asin]) continue;
    const path = `/catalog/2022-04-01/items/${encodeURIComponent(asin)}?marketplaceIds=${mpParam}&includedData=images`;
    try {
      const res = await spRequest('GET', path, token);
      if (res.status === 200 && res.body.images) {
        const allImgs = (res.body.images || []).flatMap(mp => mp.images || []);
        const main = allImgs.find(img => img.variant === 'MAIN') || allImgs[0];
        if (main?.link) { result[asin] = main.link; found++; }
        else missing++;
      } else if (res.status === 429) {
        console.warn(`[Images] Rate limited — waiting 5s`);
        await sleep(5000);
        const retry = await spRequest('GET', path, token);
        if (retry.status === 200 && retry.body.images) {
          const allImgs = (retry.body.images || []).flatMap(mp => mp.images || []);
          const main = allImgs.find(img => img.variant === 'MAIN') || allImgs[0];
          if (main?.link) { result[asin] = main.link; found++; }
        }
      }
    } catch (err) {
      console.warn(`[Images] ${asin} error: ${err.message}`);
    }
    await sleep(600); // 600ms between calls — stays within 2 req/s catalog limit
  }

  console.log(`[Images] Done: ${found} found, ${missing + (asins.length - found - missing)} not in catalog`);
  return result;
}

// Fetch brand names for a list of ASINs using Catalog Items API
// Pass 1: batch queries (faster) — Pass 2: individual lookups for anything still missing
async function getBrandsByAsin(asins, marketplaceIds, token) {
  const result = {};
  const batchSize = 20;

  // Pass 1 — batch queries per marketplace
  for (const marketplaceId of marketplaceIds) {
    const remaining = asins.filter(a => !result[a]);
    if (remaining.length === 0) break;

    for (let i = 0; i < remaining.length; i += batchSize) {
      const batch = remaining.slice(i, i + batchSize);
      const identifiers = batch.map(a => `identifiers=${encodeURIComponent(a)}`).join('&');
      const path = `/catalog/2022-04-01/items?marketplaceIds=${marketplaceId}&${identifiers}&identifiersType=ASIN&includedData=summaries,attributes`;

      const res = await spRequest('GET', path, token);
      if (res.status !== 200) continue;

      for (const item of (res.body.items || [])) {
        const asin = item.asin;
        if (!asin || result[asin]) continue;
        const summary = item.summaries?.[0];
        const brand =
          summary?.brandName?.trim() ||
          item.attributes?.brand?.[0]?.value?.trim() ||
          null;
        const title = summary?.itemName?.trim() || '';
        if (brand) result[asin] = { brand, title };
        else if (title) result[asin] = { brand: null, title }; // save title even without brand
      }

      if (i + batchSize < remaining.length) await sleep(600);
    }
  }

  // Pass 2 — individual lookups for ASINs still missing brand data
  const stillMissing = asins.filter(a => !result[a] || !result[a].brand);
  if (stillMissing.length > 0) {
    console.log(`[Import] Batch missed ${stillMissing.length} ASINs — trying individual lookups...`);
    const mpParam = marketplaceIds.join(',');
    for (const asin of stillMissing) {
      try {
        const path = `/catalog/2022-04-01/items/${asin}?marketplaceIds=${mpParam}&includedData=summaries,attributes`;
        const res = await spRequest('GET', path, token);
        if (res.status !== 200) continue;
        const item = res.body;
        const summary = item.summaries?.[0];
        const brand =
          summary?.brandName?.trim() ||
          item.attributes?.brand?.[0]?.value?.trim() ||
          null;
        const title = summary?.itemName?.trim() || result[asin]?.title || '';
        if (brand || title) result[asin] = { brand: brand || null, title };
      } catch {}
      await sleep(500); // stay under 2 req/sec rate limit
    }
  }

  return result;
}

// Pull all active ASINs from listings + enrich with brand names from Catalog API
// Returns: { "Brand Name": ["ASIN1", "ASIN2", ...], ... }
async function importBrandsFromAmazon() {
  const token = await getAccessToken();
  const marketplaceIds = getMarketplaceIds();

  // Get all active listings per marketplace
  console.log('[Import] Fetching listings from all marketplaces...');
  const listingsReportIds = await Promise.all(
    marketplaceIds.map(mpId => createReport('GET_MERCHANT_LISTINGS_ALL_DATA', [mpId], null, null, token))
  );
  const listingsDocIds = await Promise.all(listingsReportIds.map(id => waitForReport(id, token)));
  const listingsDatasets = await Promise.all(listingsDocIds.map(docId => downloadReport(docId, token).then(raw => parseListingsReport(raw).byAsin)));

  // Merge listings — collect all unique active ASINs
  const allAsins = new Set();
  for (const dataset of listingsDatasets) {
    for (const [asin, d] of Object.entries(dataset)) {
      if (d.status === 'active') allAsins.add(asin);
    }
  }

  const asinList = [...allAsins];
  console.log(`[Import] Found ${asinList.length} active ASINs. Fetching brand names...`);

  // Build a title map from listings data (already fetched)
  const titleMap = {};
  for (const dataset of listingsDatasets) {
    for (const [asin, d] of Object.entries(dataset)) {
      if (d.title) titleMap[asin] = d.title;
    }
  }

  // Enrich with brand names — batch first, then individual lookups for misses
  const catalogData = await getBrandsByAsin(asinList, marketplaceIds, token);

  // Group by brand name — normalize to avoid "ACURE" vs "Acure" splits
  const grouped = {};
  for (const asin of asinList) {
    const info = catalogData[asin];
    const rawBrand = info?.brand || 'Unknown Brand';
    const brandName = rawBrand.trim().replace(/\w\S*/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    if (!grouped[brandName]) grouped[brandName] = { asins: [], titles: {} };
    grouped[brandName].asins.push(asin);
    // Store title from catalog API or listings report fallback
    const title = info?.title || titleMap[asin] || '';
    if (title) grouped[brandName].titles[asin] = title;
  }

  console.log(`[Import] Grouped into ${Object.keys(grouped).length} brands.`);
  return grouped;
}

// ─── Inventory API ───────────────────────────────────────────────────────────

function parseInventoryItems(items, inventory) {
  for (const item of (items || [])) {
    if (!item.asin) continue;
    const d = item.inventoryDetails || {};
    const rq = d.reservedQuantity || {};
    const existing = inventory[item.asin] || { onHand: 0, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 };
    inventory[item.asin] = {
      onHand:        existing.onHand        + (d.fulfillableQuantity || 0),
      inbound:       existing.inbound       + (d.inboundWorkingQuantity || 0) + (d.inboundShippedQuantity || 0) + (d.inboundReceivingQuantity || 0),
      reserved:      existing.reserved      + (rq.totalReservedQuantity || 0),
      // Reserved split — sold-awaiting-ship vs FC transfer vs FC processing.
      reservedBreakdown: {
        customerOrders: (existing.reservedBreakdown?.customerOrders || 0) + (rq.pendingCustomerOrderQuantity || 0),
        fcTransfer:     (existing.reservedBreakdown?.fcTransfer     || 0) + (rq.pendingTransshipmentQuantity || 0),
        fcProcessing:   (existing.reservedBreakdown?.fcProcessing   || 0) + (rq.fcProcessingQuantity || 0),
      },
      researching:   existing.researching   + (d.researchingQuantity?.totalResearchingQuantity || 0),
      unfulfillable: existing.unfulfillable + (d.unfulfillableQuantity?.totalUnfulfillableQuantity || 0),
      fbaTracked:    true, // ASIN appeared in FBA inventory response (vs absent = FBM-only)
    };
  }
}

// Fetch FBA inventory for a specific list of seller SKUs (up to 50 per call).
// Much faster than full pagination — use when seller SKUs are known.
async function getInventoryBySkus(marketplaceId, sellerSkus, token, { region = 'na' } = {}) {
  const inventory = {};
  const batchSize = 50;
  const base = `/fba/inventory/v1/summaries?details=true&granularityType=Marketplace&granularityId=${marketplaceId}&marketplaceIds=${marketplaceId}`;

  for (let i = 0; i < sellerSkus.length; i += batchSize) {
    if (i > 0) await sleep(600);
    const batch = sellerSkus.slice(i, i + batchSize);
    const skuParam = `sellerSkus=${encodeURIComponent(batch.join(','))}`;
    const path = `${base}&${skuParam}`;

    // A skipped batch silently zeroes ~50 SKUs' inventory in the app — exactly
    // the false-stockout class of bug. Retry hard before giving up: sustained
    // 429s happen when anything else shares the FBA quota during a sync.
    let res = await spRequest('GET', path, token, null, 45000, { region });
    for (const backoffMs of [10000, 30000, 60000]) {
      if (res.status === 200) break;
      console.warn(`[Inventory] HTTP ${res.status} on SKU batch ${Math.floor(i/batchSize)+1} — retrying in ${backoffMs/1000}s`);
      await sleep(backoffMs);
      res = await spRequest('GET', path, token, null, 45000, { region });
    }
    if (res.status !== 200) {
      console.warn(`[Inventory] SKU batch ${Math.floor(i/batchSize)+1} FAILED after retries (HTTP ${res.status}) — ${batch.length} SKUs will show stale/zero inventory this sync`);
      continue;
    }
    parseInventoryItems(res.body.payload?.inventorySummaries, inventory);

    // Handle pagination within a SKU batch (rare but possible)
    let nextToken = res.body.pagination?.nextToken || null;
    while (nextToken) {
      await sleep(600);
      const pageRes = await spRequest('GET', `${base}&nextToken=${encodeURIComponent(nextToken)}`, token, null, 45000, { region });
      if (pageRes.status !== 200) break;
      parseInventoryItems(pageRes.body.payload?.inventorySummaries, inventory);
      nextToken = pageRes.body.pagination?.nextToken || null;
    }
  }

  console.log(`[Inventory] ${marketplaceId}: ${Object.keys(inventory).length} ASINs via SKU lookup (${Math.ceil(sellerSkus.length/batchSize)} calls)`);
  return inventory;
}

// ─── Finances API ────────────────────────────────────────────────────────────

// Fee type → display group mapping
const FEE_GROUPS = {
  FBAPerUnitFulfillmentFee:          'FBA Fulfillment',
  FBAPerOrderFulfillmentFee:         'FBA Fulfillment',
  FBAWeightBasedFee:                 'FBA Fulfillment',
  Commission:                        'Referral Fee',
  FixedClosingFee:                   'Closing Fee',
  VariableClosingFee:                'Closing Fee',
  // Service fee types
  FBAStorageExpirationBillingFee:    'Storage',
  FBALongTermStorageFee:             'Storage',
  StorageRenewalBillingFee:          'Storage',
  FBAInboundTransportationFee:       'Inbound',
  FBAInboundTransportationProgramFee:'Inbound',
  FBAInboundConvenienceFee:          'Inbound',
  FBARemovalFee:                     'Removal',
  FBADisposalFee:                    'Removal',
  Vine:                              'Vine',
  CouponRedemptionFee:               'Coupons',
};

function feeGroup(type) {
  if (!type) return 'Other';
  for (const [key, group] of Object.entries(FEE_GROUPS)) {
    if (type.includes(key) || key.includes(type)) return group;
  }
  if (type.toLowerCase().includes('storage')) return 'Storage';
  if (type.toLowerCase().includes('inbound')) return 'Inbound';
  if (type.toLowerCase().includes('removal') || type.toLowerCase().includes('disposal')) return 'Removal';
  return 'Other';
}

async function getFinancialSummary(startDate, endDate, token) {
  const zero = () => ({ amazonFees: 0, serviceFees: 0, refundAmount: 0, refundFees: 0, adSpend: 0, refundCount: 0 });
  const result = { CAD: zero(), USD: zero(), refundCount: 0 };
  // Per-SKU aggregation of the SAME events (zero extra API calls) — feeds
  // daily_fees_asin for true per-product net margin. Keyed sku|currency;
  // currency doubles as the CA/US marketplace signal, matching the wide row.
  const perSku = new Map();
  const skuAcc = (sku, cur) => {
    const key = `${sku || ''}|${cur}`;
    if (!perSku.has(key)) perSku.set(key, { sku: sku || null, currency: cur, fees: 0, refundAmount: 0, refundFees: 0, refundCount: 0, breakdown: {} });
    return perSku.get(key);
  };
  // Currencies outside CAD/USD are dropped from this WIDE-shaped summary by
  // design (new marketplaces ride the mp tables) — but never silently: a GBP
  // event stream appearing here means UK is live and daily_fees_mp is the
  // table that must carry it.
  const droppedCur = new Map(); // currency -> count
  // feeBreakdown tracks totals per display group per currency
  const breakdown = { CAD: {}, USD: {} };
  const addBreakdown = (cur, group, amount) => {
    if (!breakdown[cur]) return;
    breakdown[cur][group] = (breakdown[cur][group] || 0) + amount;
  };
  let nextToken = null;
  let page = 0;

  do {
    const path = nextToken
      ? `/finances/v0/financialEvents?NextToken=${encodeURIComponent(nextToken)}&MaxResultsPerPage=100`
      : `/finances/v0/financialEvents?PostedAfter=${encodeURIComponent(startDate)}&PostedBefore=${encodeURIComponent(endDate)}&MaxResultsPerPage=100`;

    let res;
    try {
      res = await spRequest('GET', path, token, null, 90000); // 90s — API is slow on large result sets
    } catch (e) {
      console.warn(`[Finances] Request failed (page ${page}): ${e.message} — stopping pagination`);
      break;
    }
    if (res.status !== 200) {
      console.warn(`[Finances] HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
      break;
    }

    const events = res.body.payload?.FinancialEvents || {};

    // FBA fulfillment fees + referral fees (per-order)
    for (const shipment of (events.ShipmentEventList || [])) {
      for (const item of (shipment.ShipmentItemList || [])) {
        for (const fee of (item.ItemFeeList || [])) {
          const amount = Math.abs(fee.FeeAmount?.CurrencyAmount || 0);
          const cur = fee.FeeAmount?.CurrencyCode;
          if (!cur || amount === 0) continue;
          if (!result[cur]) { droppedCur.set(cur, (droppedCur.get(cur) || 0) + 1); continue; }
          result[cur].amazonFees += amount;
          addBreakdown(cur, feeGroup(fee.FeeType), amount);
          const acc = skuAcc(item.SellerSKU, cur);
          acc.fees += amount;
          const grp = feeGroup(fee.FeeType);
          acc.breakdown[grp] = (acc.breakdown[grp] || 0) + amount;
        }
      }
    }

    // Refunds — returned principal + refund processing fees.
    // Basis fixes (2026-09-11, CA account_7d refunds flag ran ~20-30% under
    // Sellerboard for a week straight):
    //  1. Count refunded UNITS (QuantityShipped), not adjustment rows — a
    //     2-unit refund is one ShipmentItemAdjustment but 2 in Sellerboard's
    //     refunds column, so the old ++ per item undercounted structurally.
    //  2. Fold in GuaranteeClaimEventList (A-to-z claims) and
    //     ChargebackEventList: same ShipmentItemAdjustmentList shape, money
    //     out that Sellerboard books as refunds, but never present in
    //     RefundEventList — invisible to the old walk entirely.
    const refundLikeEvents = [
      ...(events.RefundEventList || []),
      ...(events.GuaranteeClaimEventList || []),
      ...(events.ChargebackEventList || []),
    ];
    for (const refund of refundLikeEvents) {
      for (const item of (refund.ShipmentItemAdjustmentList || [])) {
        const qty = Math.abs(Number(item.QuantityShipped) || 0) || 1;
        result.refundCount += qty;
        for (const charge of (item.ItemChargeAdjustmentList || [])) {
          if (charge.ChargeType === 'Principal') {
            const amount = Math.abs(charge.ChargeAmount?.CurrencyAmount || 0);
            const cur = charge.ChargeAmount?.CurrencyCode;
            if (!cur) {} else if (result[cur]) {
              result[cur].refundAmount += amount; result[cur].refundCount += qty;
              const acc = skuAcc(item.SellerSKU, cur);
              acc.refundAmount += amount; acc.refundCount += qty;
            } else droppedCur.set(cur, (droppedCur.get(cur) || 0) + 1);
          }
        }
        for (const fee of (item.ItemFeeAdjustmentList || [])) {
          const raw = fee.FeeAmount?.CurrencyAmount || 0;
          if (raw < 0) {
            const cur = fee.FeeAmount?.CurrencyCode;
            if (!cur) {} else if (result[cur]) {
              result[cur].refundFees += Math.abs(raw);
              skuAcc(item.SellerSKU, cur).refundFees += Math.abs(raw);
            } else droppedCur.set(cur, (droppedCur.get(cur) || 0) + 1);
          }
        }
      }
    }

    // Service fees — storage, inbound, Vine, coupons, etc.
    for (const svc of (events.ServiceFeeEventList || [])) {
      for (const fee of (svc.FeeList || [])) {
        const amount = fee.FeeAmount?.CurrencyAmount || 0;
        const cur = fee.FeeAmount?.CurrencyCode;
        if (!cur || amount >= 0) continue;
        if (!result[cur]) { droppedCur.set(cur, (droppedCur.get(cur) || 0) + 1); continue; }
        result[cur].serviceFees += Math.abs(amount);
        addBreakdown(cur, feeGroup(fee.FeeType), Math.abs(amount));
      }
    }

    // Advertising spend — lives in ProductAdsPaymentEventList, not ServiceFeeEventList
    for (const adsEvent of (events.ProductAdsPaymentEventList || [])) {
      if ((adsEvent.TransactionType || '').toLowerCase() === 'charge') {
        const amount = Math.abs(adsEvent.TransactionValue?.CurrencyAmount || 0);
        const cur = adsEvent.TransactionValue?.CurrencyCode;
        if (!cur) {} else if (result[cur]) result[cur].adSpend += amount; else droppedCur.set(cur, (droppedCur.get(cur) || 0) + 1);
      }
    }

    nextToken = res.body.payload?.NextToken || res.body.nextToken || null;
    if (nextToken) {
      if (page % 10 === 0) console.log(`[Finances] Page ${page}...`);
      await sleep(4000); // 4s between pages — conservative to avoid rate-limit timeouts
    }
    page++;
  } while (nextToken && page < 100);

  for (const cur of Object.keys(result)) {
    for (const k of Object.keys(result[cur])) {
      result[cur][k] = Math.round(result[cur][k] * 100) / 100;
    }
  }
  // Round breakdown values
  for (const cur of Object.keys(breakdown)) {
    for (const k of Object.keys(breakdown[cur])) {
      breakdown[cur][k] = Math.round(breakdown[cur][k] * 100) / 100;
    }
  }
  result.CAD.breakdown = breakdown.CAD;
  result.USD.breakdown = breakdown.USD;
  // Per-SKU rows (rounded). Callers that don't care simply ignore this field.
  result.perSku = [...perSku.values()].map(a => ({
    ...a,
    fees:         Math.round(a.fees * 100) / 100,
    refundAmount: Math.round(a.refundAmount * 100) / 100,
    refundFees:   Math.round(a.refundFees * 100) / 100,
    breakdown:    Object.fromEntries(Object.entries(a.breakdown).map(([k, v]) => [k, Math.round(v * 100) / 100])),
  }));
  if (droppedCur.size) {
    console.error(`[Finances] getFinancialSummary DROPPED events in unsupported currencies: ${[...droppedCur.entries()].map(([c, n]) => `${c}×${n}`).join(', ')} — these belong in daily_fees_mp, not the wide summary`);
  }
  return result;
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function avg(arr, decimals = 1) {
  const val = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.round(val * Math.pow(10, decimals)) / Math.pow(10, decimals);
}

function getPresetRanges() {
  const todayPst     = pstDateStr();
  const yest         = pstSubtractDays(todayPst, 1);

  // PST-aware month boundaries
  const [ty, tm] = todayPst.split('-').map(Number);
  const lastMonthStart = `${tm === 1 ? ty - 1 : ty}-${String(tm === 1 ? 12 : tm - 1).padStart(2, '0')}-01`;
  const lastMonthEndDate = pstSubtractDays(`${String(ty).padStart(4,'0')}-${String(tm).padStart(2,'0')}-01`, 1);
  const thisMonthStart = `${String(ty).padStart(4,'0')}-${String(tm).padStart(2,'0')}-01`;

  function r(startDate, endDate, label) {
    // Clamp start to yesterday if it somehow overshoots (e.g., MTD on the 1st)
    const s = startDate > yest ? yest : startDate;
    return {
      start:     pstMidnightAsUTC(s),
      end:       pstEndOfDayAsUTC(endDate),
      startDate: s,
      endDate,
      label
    };
  }

  // Keep to 5 core presets × 2 markets = 10 S&T reports per sync.
  // Wider ranges (last60d, last90d, ytd) burn API quota fast and rarely add
  // actionable insight over last30d. Add them back if quota allows.
  //
  // This cap is about the S&T *API*. Do NOT reuse it for anything reading
  // daily_metrics — see getAllPresetRanges().
  return {
    yesterday:  r(yest,                          yest,            'Yesterday'),
    last7d:     r(pstSubtractDays(yest, 6),      yest,            'Last 7 Days'),
    last30d:    r(pstSubtractDays(yest, 29),     yest,            'Last 30 Days'),
    mtd:        r(thisMonthStart,                yest,            'Month to Date'),
    lastMonth:  r(lastMonthStart,                lastMonthEndDate,'Last Month'),
  };
}

/**
 * Every preset the UI offers — including the four the S&T sync skips.
 *
 * The 5-preset cap above exists to limit S&T API reports per sync. Anything
 * rebuilding from daily_metrics is a database query: zero API calls, so the cap
 * doesn't apply and inheriting it just leaves presets stale.
 *
 * It did exactly that. last14d/last60d/last90d/ytd are offered in the UI but
 * were dropped from the sync for quota, and the daily_metrics rebuild reused
 * getPresetRanges() — so those four were never corrected and sat at $0 for
 * every brand, permanently, while looking like real reported figures.
 */
function getAllPresetRanges() {
  const todayPst = pstDateStr();
  const yest     = pstSubtractDays(todayPst, 1);
  const [ty, tm] = todayPst.split('-').map(Number);
  const yearStart = `${String(ty).padStart(4, '0')}-01-01`;

  function r(startDate, endDate, label) {
    const s = startDate > yest ? yest : startDate;
    return { start: pstMidnightAsUTC(s), end: pstEndOfDayAsUTC(endDate), startDate: s, endDate, label };
  }

  return {
    ...getPresetRanges(),
    last14d: r(pstSubtractDays(yest, 13), yest, 'Last 14 Days'),
    last60d: r(pstSubtractDays(yest, 59), yest, 'Last 60 Days'),
    last90d: r(pstSubtractDays(yest, 89), yest, 'Last 90 Days'),
    ytd:     r(yearStart,                 yest, 'Year to Date'),
  };
}

// ─── Main Sync ───────────────────────────────────────────────────────────────

function buildPresetMetrics(brands, stDatasets, marketplaceIds, listingsData, inventory, imageUrls = {}) {
  // Merge S&T data — split revenue by currency
  const stData = {};
  for (let i = 0; i < stDatasets.length; i++) {
    const currency = MARKETPLACE_CURRENCY[marketplaceIds[i]];
    if (currency !== 'CAD' && currency !== 'USD') {
      // NEVER default another marketplace into the USD bucket — the else
      // branch below is binary CAD/USD, so GBP (or an unknown id) would be
      // silently booked as Amazon.com revenue. New marketplaces ride
      // daily_metrics_mp, not these currency-suffixed aggregates.
      console.error(`[Sync] buildPresetMetrics: marketplace ${marketplaceIds[i]} (currency ${currency || 'unknown'}) — skipping; wide-table path is CAD/USD only`);
      continue;
    }
    for (const [asin, d] of Object.entries(stDatasets[i])) {
      if (!stData[asin]) {
        stData[asin] = { revenueCad: 0, revenueUsd: 0, units: 0, unitsCad: 0, unitsUsd: 0, sessions: 0, sessionsCad: 0, sessionsUsd: 0, pageViews: 0, buyBoxSamples: [], cvrSamples: [] };
      }
      if (currency === 'CAD') {
        stData[asin].revenueCad += d.revenue;
        stData[asin].unitsCad += d.units;
        stData[asin].sessionsCad += d.sessions;
      } else {
        stData[asin].revenueUsd += d.revenue;
        stData[asin].unitsUsd += d.units;
        stData[asin].sessionsUsd += d.sessions;
      }
      stData[asin].units += d.units;
      stData[asin].sessions += d.sessions;
      stData[asin].pageViews += (d.pageViews || 0);
      if (d.buyBox != null) stData[asin].buyBoxSamples.push(d.buyBox);
      if (d.cvr != null) stData[asin].cvrSamples.push(d.cvr);
    }
  }
  for (const asin of Object.keys(stData)) {
    const d = stData[asin];
    stData[asin].buyBox = d.buyBoxSamples.length ? avg(d.buyBoxSamples, 1) : null;
    stData[asin].cvr = d.cvrSamples.length ? avg(d.cvrSamples, 2) : null;
  }

  const brandMetrics = {};
  for (const brand of brands) {
    const skus = brand.asins.map(asin => {
      const st = stData[asin] || {};
      const listing = listingsData[asin] || {};
      const inv = inventory[asin] || {};
      const effectiveStatus = (st.units > 0 || (inv.onHand > 0))
        ? 'active'
        : (listing.status || 'unknown');
      return {
        asin,
        sellerSku: listing.sellerSku || '',
        marketplace: listing.marketplace || brand.marketplace || 'CA',
        title: listing.title || brand.asinTitles?.[asin] || '',
        status: effectiveStatus,
        revenueCad: Math.round((st.revenueCad || 0) * 100) / 100,
        revenueUsd: Math.round((st.revenueUsd || 0) * 100) / 100,
        units: st.units || 0,
        unitsCad: st.unitsCad || 0,
        unitsUsd: st.unitsUsd || 0,
        sessions: st.sessions || 0,
        pageViews: st.pageViews || 0,
        buyBox: st.buyBox ?? null,
        cvr: st.cvr ?? null,
        marketplaces: [
          ...((st.unitsCad || 0) > 0 || (st.revenueCad || 0) > 0 ? ['CA'] : []),
          ...((st.unitsUsd || 0) > 0 || (st.revenueUsd || 0) > 0 ? ['US'] : [])
        ],
        inventory: inv.onHand !== undefined ? inv : { onHand: 0, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 },
        imageUrl: imageUrls[asin] || null
      };
    });

    const totalRevCad = skus.reduce((s, x) => s + x.revenueCad, 0);
    const totalRevUsd = skus.reduce((s, x) => s + x.revenueUsd, 0);
    const totalUnits = skus.reduce((s, x) => s + x.units, 0);
    const totalSessions = skus.reduce((s, x) => s + x.sessions, 0);
    const bbValues = skus.filter(s => s.buyBox != null).map(s => s.buyBox);
    const cvrValues = skus.filter(s => s.cvr != null).map(s => s.cvr);
    const suppressedListings = skus.filter(s => ['suppressed', 'inactive'].includes(s.status)).length;
    const lostBuyBox = skus.filter(s => s.buyBox != null && s.buyBox < 80).length;

    brandMetrics[brand.id] = {
      summary: {
        revenueCad: Math.round(totalRevCad * 100) / 100,
        revenueUsd: Math.round(totalRevUsd * 100) / 100,
        units: totalUnits,
        sessions: totalSessions,
        buyBox: bbValues.length ? avg(bbValues, 1) : null,
        avgCvr: cvrValues.length ? avg(cvrValues, 2) : null,
        alerts: { suppressedListings, lostBuyBox }
      },
      skus
    };
  }
  // Catch any ASINs in S&T data not assigned to any brand — fold into Unknown Brand
  // so aggregate revenue totals always match what Amazon reports
  const allTrackedAsins = new Set(brands.flatMap(b => b.asins));
  const orphaned = Object.entries(stData).filter(([asin]) => !allTrackedAsins.has(asin));

  if (orphaned.length > 0) {
    if (!brandMetrics['unknown-brand']) {
      brandMetrics['unknown-brand'] = {
        summary: { revenueCad: 0, revenueUsd: 0, units: 0, sessions: 0, buyBox: null, avgCvr: null, alerts: { suppressedListings: 0, lostBuyBox: 0 } },
        skus: []
      };
    }
    const ub = brandMetrics['unknown-brand'];
    for (const [asin, st] of orphaned) {
      ub.summary.revenueCad += st.revenueCad || 0;
      ub.summary.revenueUsd += st.revenueUsd || 0;
      ub.summary.units      += st.units || 0;
      ub.summary.sessions   += st.sessions || 0;
      ub.skus.push({
        asin,
        sellerSku:  listingsData[asin]?.sellerSku || '',
        marketplace: listingsData[asin]?.marketplace || 'CA',
        title:      listingsData[asin]?.title || '',
        status:     'untracked',
        revenueCad: Math.round((st.revenueCad || 0) * 100) / 100,
        revenueUsd: Math.round((st.revenueUsd || 0) * 100) / 100,
        units:      st.units || 0,
        unitsCad:   st.unitsCad || 0,
        unitsUsd:   st.unitsUsd || 0,
        sessions:   st.sessions || 0,
        pageViews:  st.pageViews || 0,
        buyBox:     st.buyBox ?? null,
        cvr:        st.cvr ?? null,
        marketplaces: [
          ...((st.unitsCad || 0) > 0 || (st.revenueCad || 0) > 0 ? ['CA'] : []),
          ...((st.unitsUsd || 0) > 0 || (st.revenueUsd || 0) > 0 ? ['US'] : [])
        ],
        inventory:  inventory[asin] || { onHand: 0, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 },
        imageUrl:   imageUrls[asin] || null
      });
    }
    ub.summary.revenueCad = Math.round(ub.summary.revenueCad * 100) / 100;
    ub.summary.revenueUsd = Math.round(ub.summary.revenueUsd * 100) / 100;
    console.log(`[Sync] ${orphaned.length} untracked ASINs folded into Unknown Brand metrics`);
  }

  return brandMetrics;
}

async function syncBrandMetrics(brands) {
  console.log('[Sync] Starting SP-API sync...');

  const token = await getAccessToken();
  const marketplaceIds = getMarketplaceIds();
  const presets = getPresetRanges();
  const presetKeys = Object.keys(presets);

  // ── Persistent image cache (merge-only, never overwritten) ──────────────────
  let persistedImages = {};
  try {
    persistedImages = JSON.parse(fs.readFileSync(IMAGE_CACHE_PATH, 'utf8'));
    console.log(`[Sync] Loaded ${Object.keys(persistedImages).length} images from persistent cache`);
  } catch {}

  // ── Listings + Inventory (cached 24h; stale fallback if Amazon reports hang) ──
  let listingsData, inventory, imageUrls;
  let inventoryByMp = null;   // mpId → asin → inventory, per marketplace (null = unknown this run)

  // Always load whatever cache exists so we have a fallback if fresh fetch times out
  let staleCache = null;
  try { staleCache = JSON.parse(fs.readFileSync(LISTINGS_CACHE_PATH, 'utf8')); } catch {}

  // A cache from an older shape version is unusable even if fresh — it is
  // missing fields the current code and consumers expect (reservedBreakdown).
  if (staleCache && staleCache.version !== LISTINGS_CACHE_VERSION) {
    console.log(`[Sync] Listings cache version ${staleCache.version || 'legacy'} != ${LISTINGS_CACHE_VERSION} — discarding, will refetch`);
    staleCache = null;
  }

  const cacheAgeMs = staleCache?.fetched ? Date.now() - new Date(staleCache.fetched) : Infinity;
  if (cacheAgeMs < LISTINGS_CACHE_TTL_MS) {
    console.log(`[Sync] Using cached listings data (${Math.round(cacheAgeMs / 3600000)}h old)`);
    listingsData = staleCache.listingsData;
    inventory    = staleCache.inventory;
    inventoryByMp = staleCache.inventoryByMp || null;
    imageUrls    = { ...(staleCache.imageUrls || {}), ...persistedImages };
  }

  if (!listingsData) {
    console.log('[Sync] Requesting listings + inventory reports...');

    const LISTINGS_HARD_TIMEOUT_MS = 20 * 60 * 1000; // 20 min — kills stuck reports
    const hardTimeout = new Promise((_, rej) =>
      setTimeout(() => rej(new Error('Listings fetch timed out after 20min')), LISTINGS_HARD_TIMEOUT_MS)
    );

    try {
      await Promise.race([
        (async () => {
          const listingsReportIds = await Promise.all(
            marketplaceIds.map(mpId => createReport('GET_MERCHANT_LISTINGS_ALL_DATA', [mpId], null, null, token))
          );
          const listingsDocIds = await Promise.all(listingsReportIds.map(id => waitForReport(id, token)));
          const listingsDatasets = await Promise.all(
            listingsDocIds.map((docId, i) =>
              downloadReport(docId, token).then(raw => ({
                mpId: marketplaceIds[i],
                marketplace: MARKETPLACE_CODE[marketplaceIds[i]] || 'CA',
                ...parseListingsReport(raw)   // { byAsin, skus }
              }))
            )
          );

          listingsData = {};
          for (const { marketplace, byAsin } of listingsDatasets) {
            for (const [asin, d] of Object.entries(byAsin)) {
              if (!listingsData[asin] || d.status === 'active') listingsData[asin] = { ...d, marketplace };
            }
          }

          // Query inventory for EVERY SKU in each marketplace's report — not the
          // one-per-ASIN survivors. The inventory response is keyed by its own
          // ASIN, so multi-SKU ASINs aggregate correctly and stock parked on
          // non-primary SKUs is never missed.
          const skusByMarketplace = {};
          for (const ds of listingsDatasets) {
            skusByMarketplace[ds.mpId] = ds.skus;
          }

          const inventoryResults = await Promise.all(
            marketplaceIds.map(mpId => getInventoryBySkus(mpId, skusByMarketplace[mpId], token))
          );
          inventory = {};
          inventoryByMp = {};
          marketplaceIds.forEach((mpId, i) => { inventoryByMp[mpId] = inventoryResults[i] || {}; });
          for (const inv of inventoryResults) {
            for (const [asin, data] of Object.entries(inv)) {
              if (!inventory[asin]) inventory[asin] = { onHand: 0, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 };
              inventory[asin].onHand        += data.onHand;
              inventory[asin].inbound       += data.inbound;
              inventory[asin].reserved      += data.reserved;
              inventory[asin].researching   += data.researching;
              inventory[asin].unfulfillable += data.unfulfillable;
              if (data.reservedBreakdown) {
                const t = inventory[asin].reservedBreakdown ||= { customerOrders: 0, fcTransfer: 0, fcProcessing: 0 };
                t.customerOrders += data.reservedBreakdown.customerOrders || 0;
                t.fcTransfer     += data.reservedBreakdown.fcTransfer     || 0;
                t.fcProcessing   += data.reservedBreakdown.fcProcessing   || 0;
              }
            }
          }

          let listingsUpcCount = 0;
          for (const brand of brands) {
            brand.upcs = brand.upcs || {};
            brand.asinSkus = brand.asinSkus || {};
            brand.asinMarketplaces = brand.asinMarketplaces || {};
            for (const asin of brand.asins) {
              const listing = listingsData[asin];
              if (!listing) continue;
              if (!(asin in brand.upcs) && listing.upc) { brand.upcs[asin] = listing.upc; listingsUpcCount++; }
              if (listing.sellerSku) brand.asinSkus[asin] = listing.sellerSku;
              if (listing.marketplace) brand.asinMarketplaces[asin] = listing.marketplace;
            }
          }
          if (listingsUpcCount > 0) console.log(`[Sync] Applied ${listingsUpcCount} UPCs from listings report`);

          imageUrls = {};
          for (const [asin, d] of Object.entries(listingsData)) {
            if (d.imageUrl) imageUrls[asin] = d.imageUrl;
          }
          console.log(`[Sync] Got ${Object.keys(imageUrls).length} images from listings report`);

          const allAsins = [...new Set(brands.flatMap(b => b.asins))];
          const catalogImages = await getAsinImages(allAsins, marketplaceIds, token);
          Object.assign(imageUrls, catalogImages);
          Object.assign(imageUrls, persistedImages);
          console.log(`[Sync] Total images after Catalog API overlay + persistent cache: ${Object.keys(imageUrls).length}`);

          fs.writeFileSync(LISTINGS_CACHE_PATH, JSON.stringify({ version: LISTINGS_CACHE_VERSION, fetched: new Date().toISOString(), listingsData, inventory, inventoryByMp, imageUrls }));
        })(),
        hardTimeout,
      ]);
    } catch (listingsErr) {
      console.warn(`[Sync] Listings fetch failed: ${listingsErr.message}`);
      if (staleCache?.listingsData) {
        console.log('[Sync] Falling back to stale listings cache — revenue data unaffected');
        listingsData = staleCache.listingsData;
        inventory    = staleCache.inventory;
    inventoryByMp = staleCache.inventoryByMp || null;
        imageUrls    = { ...(staleCache.imageUrls || {}), ...persistedImages };
      } else {
        console.warn('[Sync] No listings cache available — continuing with empty listings');
        listingsData = {};
        inventory    = {};
        imageUrls    = {};
      }
    }
  }

  imageUrls = imageUrls || {};

  // Financial events are fetched in the background after the sync completes
  // (see backgroundUpdateFinancials in server.js) to avoid blocking S&T reports.
  const financialsMap = {};

  // ── S&T reports for all presets × all marketplaces (parallel) ───────────────
  console.log(`[Sync] Requesting S&T reports for ${presetKeys.length} presets × ${marketplaceIds.length} marketplaces...`);

  // Create reports sequentially to avoid QuotaExceeded bursts
  const stReportMap = {}; // key: "presetKey_mpId" → reportId
  for (const presetKey of presetKeys) {
    for (const mpId of marketplaceIds) {
      const range = presets[presetKey];
      const id = await createReport(
        'GET_SALES_AND_TRAFFIC_REPORT', [mpId],
        { dateGranularity: 'SUMMARY', asinGranularity: 'CHILD' },
        range, token
      );
      stReportMap[`${presetKey}_${mpId}`] = id;
      await sleep(2000); // 2s between requests — well within quota
    }
  }

  // Wait for all reports (all running in parallel on Amazon's side)
  // Use allSettled so a single stuck/failed report doesn't kill the whole sync
  console.log('[Sync] Waiting for all S&T reports...');
  const stDocMap = {};
  const waitResults = await Promise.allSettled(
    Object.entries(stReportMap).map(async ([key, reportId]) => ({ key, docId: await waitForReport(reportId, token) }))
  );
  for (const r of waitResults) {
    if (r.status === 'fulfilled') stDocMap[r.value.key] = r.value.docId;
    else console.warn(`[Sync] Report skipped: ${r.reason?.message}`);
  }

  // Download + parse all (skip any that failed above)
  console.log('[Sync] Downloading and parsing S&T reports...');
  const stParsedMap = {};
  const downloadResults = await Promise.allSettled(
    Object.entries(stDocMap).map(async ([key, docId]) => ({ key, data: await downloadReport(docId, token).then(parseSalesTrafficReport) }))
  );
  for (const r of downloadResults) {
    if (r.status === 'fulfilled') stParsedMap[r.value.key] = r.value.data;
    else console.warn(`[Sync] Download skipped: ${r.reason?.message}`);
  }

  // ── Auto-map + clean up unassigned ASINs ────────────────────────────────────
  const allStAsins = new Set(Object.values(stParsedMap).flatMap(d => Object.keys(d)));
  const allBrandAsins = new Set(brands.filter(b => b.id !== 'unknown-brand').flatMap(b => b.asins));
  const unassigned = [...allStAsins].filter(a => !allBrandAsins.has(a));

  // Real brands sorted longest-name-first to avoid "Acure" matching before "Acure Organics"
  const realBrands = brands
    .filter(b => b.id !== 'unknown-brand')
    .sort((a, b) => b.name.length - a.name.length);

  const CORP_SUFFIXES = /\s+(co\.?|inc\.?|ltd\.?|corp\.?|llc\.?|co\b)$/i;
  const APOS_RE = /[\u0027\u2018\u2019\u0060]/g; // ', ', ', `
  function normalizeForMatch(s) {
    return s.toLowerCase().trim().replace(APOS_RE, '');
  }

  function tryAutoMap(asin, title) {
    if (!title) return false;
    const t = normalizeForMatch(title);
    for (const brand of realBrands) {
      const bn = normalizeForMatch(brand.name);
      const bnShort = bn.replace(CORP_SUFFIXES, '').trim();
      for (const name of [...new Set([bn, bnShort])]) {
        if (!name) continue;
        // Primary match only: title must START WITH the brand name.
        // The secondary "whole-word anywhere in first 60 chars" match was removed because
        // it caused false positives — e.g. "Acure" matching against unrelated titles
        // that happened to contain the word somewhere near the start.
        if (t.startsWith(name + ' ') || t.startsWith(name + ',') || t.startsWith(name + '-') || t.startsWith(name + '|') || t === name) {
          if (!brand.asins.includes(asin)) {
            brand.asins.push(asin);
            brand.asinTitles = brand.asinTitles || {};
            brand.asinTitles[asin] = title;
          }
          return brand.name;
        }
      }
    }
    return false;
  }

  // 1. Re-check existing unknown-brand ASINs — some may now be mappable
  let unknownBrand = brands.find(b => b.id === 'unknown-brand');
  if (unknownBrand?.asins?.length > 0) {
    const remapped = [], remaining = [];
    for (const asin of unknownBrand.asins) {
      const title = listingsData[asin]?.title || unknownBrand.asinTitles?.[asin] || '';
      const matched = tryAutoMap(asin, title);
      if (matched) remapped.push({ asin, brand: matched });
      else remaining.push(asin);
    }
    if (remapped.length > 0) {
      unknownBrand.asins = remaining;
      console.log(`[Sync] Auto-mapped ${remapped.length} existing unknown-brand ASINs by title`);
    }
  }

  // 2. Process newly unassigned ASINs (not in ANY brand yet, including unknown-brand).
  // We re-check brands.flatMap here (not the pre-built allBrandAsins set) so that ASINs
  // already moved to a real brand in step 1 are excluded — prevents double-processing.
  // This also ensures ASINs already in unknown-brand are never re-added here.
  const allAssignedAfterStep1 = new Set(brands.flatMap(b => b.asins));
  const newUnassigned = unassigned.filter(a => !allAssignedAfterStep1.has(a));
  const autoMapped = [], stillUnknown = [];

  for (const asin of newUnassigned) {
    const title = listingsData[asin]?.title || '';
    const matched = tryAutoMap(asin, title);
    if (matched) autoMapped.push({ asin, brand: matched });
    else stillUnknown.push(asin);
  }
  if (autoMapped.length > 0)
    console.log(`[Sync] Auto-mapped ${autoMapped.length} new ASINs by brand name in title`);

  // 3. Fetch missing titles from Catalog API for anything still titleless
  const needTitles = [...newUnassigned, ...(unknownBrand?.asins || [])]
    .filter(a => !listingsData[a]?.title);
  if (needTitles.length > 0) {
    console.log(`[Sync] Fetching titles for ${needTitles.length} ASINs missing titles...`);
    const catalogData = await getBrandsByAsin(needTitles, marketplaceIds, token);
    for (const [asin, data] of Object.entries(catalogData)) {
      if (!data.title) continue;
      if (!listingsData[asin]) listingsData[asin] = { title: '', status: 'unknown', sellerSku: '', imageUrl: '', upc: '' };
      listingsData[asin].title = data.title;
      // Update any brand that already has this ASIN
      for (const brand of brands) {
        if (brand.asins.includes(asin)) {
          brand.asinTitles = brand.asinTitles || {};
          brand.asinTitles[asin] = data.title;
        }
      }
      // Re-try auto-map now that we have a title
      if (stillUnknown.includes(asin)) {
        const matched = tryAutoMap(asin, data.title);
        if (matched) {
          stillUnknown.splice(stillUnknown.indexOf(asin), 1);
          autoMapped.push({ asin, brand: matched });
        }
      }
    }
    console.log(`[Sync] Title fetch complete`);
  }

  // 3b. Backfill titles for brand ASINs missing titles from the listings report
  const brandMissingTitles = brands
    .filter(b => b.id !== 'unknown-brand')
    .flatMap(b => b.asins.filter(a => !listingsData[a]?.title && !b.asinTitles?.[a]));
  if (brandMissingTitles.length > 0) {
    console.log(`[Sync] Backfilling titles for ${brandMissingTitles.length} brand ASINs via Catalog API...`);
    const catalogData = await getBrandsByAsin([...new Set(brandMissingTitles)], marketplaceIds, token);
    for (const [asin, data] of Object.entries(catalogData)) {
      if (!data.title) continue;
      if (!listingsData[asin]) listingsData[asin] = { title: '', status: 'unknown', sellerSku: '', imageUrl: '', upc: '' };
      listingsData[asin].title = data.title;
      for (const brand of brands) {
        if (brand.asins.includes(asin)) {
          brand.asinTitles = brand.asinTitles || {};
          brand.asinTitles[asin] = data.title;
        }
      }
    }
    console.log(`[Sync] Brand title backfill complete`);
  }

  // 4. Fetch images for newly discovered ASINs (cap at 50 to keep sync time reasonable)
  const needImages = newUnassigned.filter(a => !imageUrls[a]).slice(0, 50);
  if (needImages.length > 0) {
    console.log(`[Sync] Fetching images for ${needImages.length} newly discovered ASINs...`);
    const newImages = await getAsinImages(needImages, marketplaceIds, token);
    Object.assign(imageUrls, newImages);
    console.log(`[Sync] Got ${Object.keys(newImages).length} new images`);
  }

  // 5. Backfill images for brand ASINs still missing them (cap at 50 per sync)
  const missingImages = brands
    .filter(b => b.id !== 'unknown-brand')
    .flatMap(b => b.asins)
    .filter(a => !imageUrls[a])
    .slice(0, 50);
  if (missingImages.length > 0) {
    console.log(`[Sync] Backfilling images for ${missingImages.length} brand ASINs missing images...`);
    const backfilled = await getAsinImages(missingImages, marketplaceIds, token);
    Object.assign(imageUrls, backfilled);
    console.log(`[Sync] Backfilled ${Object.keys(backfilled).length} images`);
  }

  // 6. Dump truly unassigned into Unknown Brand
  if (stillUnknown.length > 0) {
    if (!unknownBrand) {
      unknownBrand = { id: 'unknown-brand', name: 'Unknown Brand', marketplace: 'CA', color: '#f59e0b', asins: [], asinTitles: {} };
      brands.push(unknownBrand);
    }
    for (const asin of stillUnknown) {
      if (!unknownBrand.asins.includes(asin)) {
        unknownBrand.asins.push(asin);
        const title = listingsData[asin]?.title;
        if (title) { unknownBrand.asinTitles = unknownBrand.asinTitles || {}; unknownBrand.asinTitles[asin] = title; }
      }
    }
    console.log(`[Sync] ${stillUnknown.length} ASINs remain in Unknown Brand`);
  }

  // 7. Persist images to dedicated image cache (merge-only — never loses previous entries)
  try {
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(IMAGE_CACHE_PATH, 'utf8')); } catch {}
    const merged = { ...existing, ...imageUrls };
    fs.writeFileSync(IMAGE_CACHE_PATH, JSON.stringify(merged));
    console.log(`[Sync] Image cache saved: ${Object.keys(merged).length} total images`);
  } catch (e) {
    console.warn('[Sync] Could not save image cache:', e.message);
  }

  // Update listings cache titles so next sync benefits (imageUrls intentionally excluded — see IMAGE_CACHE_PATH)
  try {
    const cache = JSON.parse(fs.readFileSync(LISTINGS_CACHE_PATH, 'utf8'));
    cache.listingsData = listingsData;
    fs.writeFileSync(LISTINGS_CACHE_PATH, JSON.stringify(cache));
  } catch (e) {
    console.warn('[Sync] Could not update listings cache:', e.message);
  }

  // ── Build per-preset brand metrics ──────────────────────────────────────────
  const result = {};
  for (const presetKey of presetKeys) {
    const stDatasets = marketplaceIds.map(mpId => stParsedMap[`${presetKey}_${mpId}`] || {});
    result[presetKey] = {
      label: presets[presetKey].label,
      startDate: presets[presetKey].startDate,
      endDate: presets[presetKey].endDate,
      financials: financialsMap[presetKey] || {
        CAD: { amazonFees: 0, refundAmount: 0, refundFees: 0, adSpend: 0 },
        USD: { amazonFees: 0, refundAmount: 0, refundFees: 0, adSpend: 0 }
      },
      brands: buildPresetMetrics(brands, stDatasets, marketplaceIds, listingsData, inventory, imageUrls)
    };
  }

  // ── Active Promotions (COUPON + PED) ────────────────────────────────────────
  // null = every promo call failed → keep each brand's previous badges rather
  // than wiping them for a transient API failure (same guard as S&S below).
  // An empty {} from a SUCCESSFUL fetch is real data: no active promos.
  const asinPromos = await fetchActivePromotions(marketplaceIds, token).catch(e => {
    console.log('[Sync] Promotions fetch skipped:', e.message);
    return null;
  });
  if (asinPromos !== null) {
    for (const brand of brands) {
      brand.asinPromos = {};
      for (const asin of brand.asins) {
        if (asinPromos[asin]?.length) brand.asinPromos[asin] = asinPromos[asin];
      }
    }
  } else {
    console.log('[Sync] Promotions: keeping previous badges (fetch failed everywhere)');
  }

  // ── Subscribe & Save subscriber counts ──────────────────────────────────────
  // null = fetch failed everywhere → keep each brand's previous asinSns rather
  // than wiping the metric to zero for a transient API failure.
  let snsData = await fetchSnsSubscriptions(marketplaceIds, token).catch(e => {
    console.log('[Sync] S&S fetch skipped:', e.message);
    return null;
  });
  // UK (EU account): same Replenishment API on the EU endpoint. Counts merge
  // into the per-marketplace store; revenue stays per-marketplace (non-wide).
  if (euMarketplaceIds().length) {
    try {
      const euToken = await getAccessToken('eu');
      const eu = await fetchSnsSubscriptions(euMarketplaceIds(), euToken, { region: 'eu' });
      if (eu?.byMp && Object.keys(eu.byMp).length) {
        snsData = snsData || { subs: {}, revenue: {}, byMp: {} };
        Object.assign(snsData.byMp, eu.byMp);
        for (const [asin, n2] of Object.entries(eu.subs || {})) snsData.subs[asin] = (snsData.subs[asin] || 0) + n2;
      }
    } catch (e) { console.warn('[Sync] EU S&S fetch failed (non-fatal):', e.message); }
  }
  if (snsData?.byMp && Object.keys(snsData.byMp).length) {
    // Daily S&S history: the API only reports current counts, so this
    // snapshot is the ONLY source of S&S trend data. Non-fatal by design.
    try {
      const asinBrandMap = {};
      for (const b of brands) for (const a of (b.asins || [])) asinBrandMap[a] = b.id;
      await require('./snsHistory').recordSnsSnapshot(snsData.byMp, asinBrandMap);
    } catch (e) {
      console.warn('[Sync] S&S history snapshot failed:', e.message);
    }
    // Merge PER MARKETPLACE: overwrite a marketplace's contribution only when
    // that marketplace's fetch succeeded; keep the stored value otherwise.
    // The old gate required BOTH marketplaces or stored NOTHING — and since the
    // Replenishment API 429s one of them routinely, that meant real data (559
    // CA subs on 2026-07-22) was discarded every sync and the metric sat null.
    for (const brand of brands) {
      brand.asinSnsByMp = brand.asinSnsByMp || {};
      for (const [mpId, mp] of Object.entries(snsData.byMp)) {
        const store = { subs: {}, revenue: {}, isCA: mp.isCA, currency: mp.currency || null, wide: mp.wide !== false, fetchedAt: new Date().toISOString() };
        for (const asin of brand.asins) {
          if (mp.subs[asin] > 0)  store.subs[asin]    = mp.subs[asin];
          if (mp.revenue[asin])   store.revenue[asin] = mp.revenue[asin];
        }
        brand.asinSnsByMp[mpId] = store;
      }
      // Derive the summed views every consumer already reads (asinSns,
      // asinSnsRevenue) from the per-marketplace store — freshest-per-mp.
      brand.asinSns = {};
      brand.asinSnsRevenue = {};
      for (const mp of Object.values(brand.asinSnsByMp)) {
        for (const [asin, n] of Object.entries(mp.subs || {})) {
          brand.asinSns[asin] = (brand.asinSns[asin] || 0) + n;
        }
        // Stores written before the `wide` flag existed are CA/US by
        // construction — treat a missing flag as wide.
        if (mp.wide === false) continue; // no cad/usd home for this marketplace's revenue
        for (const [asin, rev] of Object.entries(mp.revenue || {})) {
          if (!brand.asinSnsRevenue[asin]) brand.asinSnsRevenue[asin] = { cad: 0, usd: 0 };
          if (mp.isCA) brand.asinSnsRevenue[asin].cad += rev;
          else         brand.asinSnsRevenue[asin].usd += rev;
        }
      }
    }
    const got = Object.keys(snsData.byMp).join('+');
    if (!snsData.complete) console.warn(`[Sync] S&S partial: stored ${got}; kept previous data for the marketplace(s) that failed`);
  } else {
    console.warn('[Sync] S&S unavailable this run — keeping previous subscription counts');
  }

  // ── Repeat purchase rate ─────────────────────────────────────────────────────
  // Brand Analytics only (Amazon's real customer matching), scoped to each
  // brand's own selling marketplaces — no estimates, no S&S conflation.
  // Brands without BA coverage carry no repeatPurchase at all.
  // null = fetch failed → keep each brand's previous repeatPurchase.
  try {
    const { fetchRepeatPurchase, rollupBrandRepeatPurchase } = require('./repeatPurchase');
    const rp = await fetchRepeatPurchase(marketplaceIds, token);
    if (rp) {
      for (const brand of brands) {
        const rolled = rollupBrandRepeatPurchase(brand, rp);
        if (rolled) brand.repeatPurchase = rolled;
        // No rollup for this brand: only delete stale data when the fetch was
        // COMPLETE (every marketplace succeeded). On a partial fetch — e.g. US
        // BA timed out, CA succeeded — a US-only brand legitimately rolls up
        // to null and deleting would wipe good prior data on a transient error.
        else if (rp.complete) delete brand.repeatPurchase;
      }
      console.log(`[Sync] Repeat purchase rolled up (marketplace-scoped, BA only${rp.complete ? '' : ', partial — stale entries kept'})`);
    } else {
      console.warn('[Sync] Repeat purchase unavailable this run — keeping previous data');
    }
  } catch (e) {
    console.warn('[Sync] Repeat purchase skipped:', e.message);
  }

  // ── Surface orphaned ASINs ──────────────────────────────────────────────────
  // Any ASIN with sales/sessions that no brand claims gets APPENDED to the
  // Unknown Brand list here, so the Products page shows it as needing remapping.
  // Until 2026-08-06 orphans only accrued invisible unknown-brand metrics — the
  // list itself never grew after the one-time import, which is how $9.8k of
  // Zellies revenue went missing without any surface showing it.
  const claimedAsins = new Set(brands.filter(b => b.id !== 'unknown-brand').flatMap(b => b.asins));
  const orphanTitles = {};
  for (const preset of Object.values(result)) {
    for (const sku of (preset.brands?.['unknown-brand']?.skus || [])) {
      if (!claimedAsins.has(sku.asin)) orphanTitles[sku.asin] = sku.title || orphanTitles[sku.asin] || '';
    }
  }
  const orphanAsins = Object.keys(orphanTitles);
  if (orphanAsins.length) {
    let unknown = brands.find(b => b.id === 'unknown-brand');
    if (!unknown) {
      unknown = { id: 'unknown-brand', name: 'Unknown Brand', marketplace: 'CA', color: '#f59e0b',
                  asins: [], asinTitles: {}, createdAt: new Date().toISOString().split('T')[0] };
      brands.push(unknown);
    }
    unknown.asinTitles = unknown.asinTitles || {};
    let added = 0;
    for (const asin of orphanAsins) {
      if (!unknown.asins.includes(asin)) { unknown.asins.push(asin); added++; }
      if (!unknown.asinTitles[asin] && orphanTitles[asin]) unknown.asinTitles[asin] = orphanTitles[asin];
    }
    if (added) console.log(`[Sync] ${added} unmapped ASIN(s) with activity added to Unknown Brand for remapping`);
  }

  console.log('[Sync] Complete.');

  // ── EU-region yesterday traffic (UK — Mike, 2026-11-20: "UK buy boxes not
  // showing"). UK is a SEPARATE seller account on the EU endpoint; its money
  // flows in via the Sellerboard INTL feed, but buy box / sessions exist only
  // in Amazon's S&T report — which this sync never requested for UK. Fetch
  // yesterday only (all the daily_metrics_mp traffic writer consumes) and
  // keep these marketplaces OUT of `marketplaceIds`, so preset money math
  // never ingests GBP rows. Fails soft: missing creds or a dead report just
  // logs and CA/US behave exactly as before.
  const EU_TRAFFIC_MPS = (process.env.SP_API_MARKETPLACE_IDS_EU || 'A1F83G8C2ARO7P')
    .split(',').map(s => s.trim()).filter(Boolean);
  const hasEuCreds = !!(process.env.SP_API_REFRESH_TOKEN_EU &&
                        process.env.SP_API_CLIENT_ID_EU &&
                        process.env.SP_API_CLIENT_SECRET_EU);
  if (!hasEuCreds) {
    console.log('[Sync] EU S&T traffic skipped — SP_API_CLIENT_ID_EU / SP_API_CLIENT_SECRET_EU / SP_API_REFRESH_TOKEN_EU not set');
  } else if (presets.yesterday) {
    for (const mpId of EU_TRAFFIC_MPS) {
      try {
        const euToken = await getAccessToken('eu');
        const id = await createReport(
          'GET_SALES_AND_TRAFFIC_REPORT', [mpId],
          { dateGranularity: 'SUMMARY', asinGranularity: 'CHILD' },
          presets.yesterday, euToken, { region: 'eu' }
        );
        const docId = await waitForReport(id, euToken, 900000, { region: 'eu' });
        const parsed = parseSalesTrafficReport(await downloadReport(docId, euToken, { region: 'eu' }));
        stParsedMap[`yesterday_${mpId}`] = parsed;
        console.log(`[Sync] EU S&T yesterday: ${Object.keys(parsed).length} ASINs for ${MARKETPLACE_CODE[mpId] || mpId}`);
      } catch (e) {
        console.warn(`[Sync] EU S&T traffic for ${mpId} failed (non-fatal):`, e.message);
      }
    }
  }

  // ── EU (UK) listings + FBA inventory ─────────────────────────────────────
  // Separate seller account on the EU endpoint: its own listings report gives
  // the UK SKUs; inventory is queried for exactly those. Lands ONLY in the
  // per-marketplace store — the blended sku.inventory stays CA+US.
  if (euMarketplaceIds().length) {
    for (const mpId of euMarketplaceIds()) {
      try {
        const euToken = await getAccessToken('eu');
        const rid = await createReport('GET_MERCHANT_LISTINGS_ALL_DATA', [mpId], null, null, euToken, { region: 'eu' });
        const did = await waitForReport(rid, euToken, 900000, { region: 'eu' });
        const parsed = parseListingsReport(await downloadReport(did, euToken, { region: 'eu' }));
        const inv = parsed.skus.length ? await getInventoryBySkus(mpId, parsed.skus, euToken, { region: 'eu' }) : {};
        inventoryByMp = inventoryByMp || {};
        inventoryByMp[mpId] = inv;
        const code = MARKETPLACE_CODE[mpId] || mpId;
        for (const brand of brands) {
          brand.asinListingsByMp = brand.asinListingsByMp || {};
          const store = {};
          for (const asin of (brand.asins || [])) {
            const l = parsed.byAsin[asin];
            if (l) store[asin] = { sku: l.sellerSku || '', status: l.status || 'unknown', price: l.price ?? null };
          }
          brand.asinListingsByMp[mpId] = store;
        }
        console.log(`[Sync] EU listings/inventory ${code}: ${Object.keys(parsed.byAsin).length} listings, ${parsed.skus.length} SKUs, ${Object.keys(inv).length} ASINs with FBA stock data`);
      } catch (e) {
        console.warn(`[Sync] EU listings/inventory for ${mpId} failed (non-fatal):`, e.message);
      }
    }
  }
  // Per-brand per-marketplace inventory snapshot (CA, US, UK). Merged per
  // marketplace: a marketplace whose pull failed keeps its previous snapshot.
  if (inventoryByMp) {
    for (const brand of brands) {
      brand.asinInventoryByMp = brand.asinInventoryByMp || {};
      for (const [mpId, inv] of Object.entries(inventoryByMp)) {
        const store = {};
        for (const asin of (brand.asins || [])) if (inv[asin]) store[asin] = inv[asin];
        brand.asinInventoryByMp[mpId] = { ...store, _fetchedAt: new Date().toISOString() };
      }
    }
  }

  // Per-marketplace S&T for yesterday, un-blended — the traffic mp writer's
  // input (server.js writes it to daily_metrics_mp next to the wide traffic
  // write). Sibling of presets so it never lands in preset_metrics.
  const stTrafficByMp = {};
  for (const mpId of [...marketplaceIds, ...EU_TRAFFIC_MPS]) {
    const d = stParsedMap[`yesterday_${mpId}`];
    if (d) stTrafficByMp[mpId] = d;
  }

  return { presets: result, updatedBrands: brands, stTrafficByMp };
}

// ─── UPC Scraper ─────────────────────────────────────────────────────────────

function extractUpcFromIdentifiers(identifiers) {
  const allIds = [];
  for (const mp of (identifiers || [])) {
    for (const id of (mp.identifiers || [])) allIds.push(id);
  }
  const priority = ['UPC', 'EAN', 'GTIN'];
  for (const type of priority) {
    const match = allIds.find(id => id.identifierType === type);
    if (match) {
      let val = match.identifier;
      if (type === 'GTIN' && val.length === 14 && val.startsWith('00')) val = val.slice(2);
      return val;
    }
  }
  return null;
}

async function fetchUpcsForAsins(asins) {
  const token = await getAccessToken();
  const marketplaceIds = getMarketplaceIds();
  const mpParam = marketplaceIds.join(',');
  const result = {};
  let found = 0;

  // Individual lookups only — batch endpoint misses non-seller catalog ASINs
  console.log(`[UPC] Fetching UPCs for ${asins.length} ASINs via individual lookups...`);
  for (const asin of asins) {
    try {
      const path = `/catalog/2022-04-01/items/${asin}?marketplaceIds=${mpParam}&includedData=identifiers`;
      const res = await spRequest('GET', path, token);
      if (res.status === 200) {
        const upc = extractUpcFromIdentifiers(res.body.identifiers);
        if (upc) { result[asin] = upc; found++; }
      } else if (res.status === 429) {
        await sleep(5000);
        const retry = await spRequest('GET', path, token);
        if (retry.status === 200) {
          const upc = extractUpcFromIdentifiers(retry.body.identifiers);
          if (upc) { result[asin] = upc; found++; }
        }
      }
    } catch (e) {
      console.warn(`[UPC] ${asin} error: ${e.message}`);
    }
    await sleep(300);
  }

  console.log(`[UPC] Done: ${found}/${asins.length} UPCs found`);
  return result;
}

async function fetchFinancialEvents() {
  const token = await getAccessToken();
  const presets = getPresetRanges();
  const emptyF = () => ({
    CAD: { amazonFees: 0, refundAmount: 0, refundFees: 0, adSpend: 0 },
    USD: { amazonFees: 0, refundAmount: 0, refundFees: 0, adSpend: 0 }
  });
  const financialsMap = {};
  for (const [presetKey, range] of Object.entries(presets)) {
    try {
      financialsMap[presetKey] = await getFinancialSummary(range.start, range.end, token);
      const f = financialsMap[presetKey];
      console.log(`[Finances] OK for ${presetKey}: fees CAD=${f.CAD.amazonFees} USD=${f.USD.amazonFees}`);
    } catch (err) {
      console.warn(`[Finances] Failed for ${presetKey}: ${err.message}`);
      financialsMap[presetKey] = emptyF();
    }
    await sleep(2100);
  }
  return financialsMap;
}

// ───────────────────────────────────────────────────────────────────────────────
// Listing Health enrichment — buy box owners, catalog content snapshots, variations
// ───────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');

// Fetch the buy-box winning seller + total offer count per ASIN.
// Uses /products/pricing/v0/items/.../offers per-ASIN (the batch endpoint is rate-limited
// more aggressively in practice). Returns { [asin]: { sellerId, sellerName, price, offerCount, isFba } }
async function getBuyBoxOwners(asins, marketplaceId, token) {
  const result = {};
  if (!asins?.length) return result;
  console.log(`[Health] Fetching buy-box owners for ${asins.length} ASINs on ${marketplaceId}...`);
  let ok = 0, miss = 0;
  for (const asin of asins) {
    const path = `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers?MarketplaceId=${marketplaceId}&ItemCondition=New`;
    try {
      let res = await spRequest('GET', path, token);
      if (res.status === 429) {
        await sleep(5000);
        res = await spRequest('GET', path, token);
      }
      if (res.status !== 200) { miss++; continue; }
      const payload = res.body?.payload || res.body;
      const summary = payload?.Summary || {};
      const offers = payload?.Offers || [];
      const offerCount = summary?.TotalOfferCount ?? offers.length;
      const winner = offers.find(o => o?.IsBuyBoxWinner === true) || null;
      if (winner) {
        const price = (winner.ListingPrice?.Amount || 0) + (winner.Shipping?.Amount || 0);
        result[asin] = {
          sellerId:  winner.SellerId || null,
          sellerName: winner.SellerName || winner.SellerFeedbackRating?.SellerName || null,
          price,
          currency: winner.ListingPrice?.CurrencyCode || null,
          isFba: winner.IsFulfilledByAmazon === true,
          offerCount,
        };
      } else {
        result[asin] = { sellerId: null, sellerName: null, price: null, currency: null, isFba: null, offerCount };
      }
      ok++;
    } catch (err) {
      console.warn(`[Health] BB owner ${asin} error: ${err.message}`);
      miss++;
    }
    await sleep(700); // ~1.4 rps; Pricing API limit is 0.5 rps + burst 1
  }
  console.log(`[Health] Buy-box owners: ${ok} found, ${miss} missed`);
  return result;
}

// Fetch catalog content (title, bullets, main image, variation children) per ASIN.
// Uses searchCatalogItems batched up to 20 ASINs per call (2 rps limit).
async function getCatalogSnapshots(asins, marketplaceId, token) {
  const result = {};
  if (!asins?.length) return result;
  console.log(`[Health] Fetching catalog snapshots for ${asins.length} ASINs on ${marketplaceId}...`);

  const BATCH = 20;
  for (let i = 0; i < asins.length; i += BATCH) {
    const slice = asins.slice(i, i + BATCH);
    const ids = slice.join(',');
    // pageSize MUST match the batch size — the API defaults to 10 and silently
    // drops the rest of a 20-identifier batch (same trap listingContent.js
    // documents). Without it, half the catalog never got a snapshot, so
    // content_changed/variation_broken alerts never fired for those ASINs.
    const path = `/catalog/2022-04-01/items?identifiers=${ids}&identifiersType=ASIN&marketplaceIds=${marketplaceId}&pageSize=${BATCH}&includedData=attributes,images,relationships,summaries`;
    try {
      let res = await spRequest('GET', path, token);
      if (res.status === 429) {
        await sleep(5000);
        res = await spRequest('GET', path, token);
      }
      if (res.status !== 200) { console.warn(`[Health] Catalog batch failed: ${res.status}`); await sleep(600); continue; }
      const items = res.body?.items || [];
      for (const item of items) {
        const asin = item.asin;
        const summary = (item.summaries || []).find(s => s.marketplaceId === marketplaceId) || item.summaries?.[0] || {};
        const attrs = item.attributes || {};
        const title = summary.itemName || attrs.item_name?.[0]?.value || null;
        const bullets = (attrs.bullet_point || []).map(b => b.value).filter(Boolean);
        const imgs = (item.images || []).find(g => g.marketplaceId === marketplaceId)?.images || item.images?.[0]?.images || [];
        // Extract stable image ID from Amazon CDN URL (path /images/I/{id}.{ext}).
        const idOf = link => link?.match(/\/images\/I\/([A-Za-z0-9+-]+)/)?.[1] || null;
        // Amazon returns multiple MAIN entries at different resolutions, sometimes with
        // different actual image IDs. Order shuffles between API responses. Collect all
        // unique MAIN image IDs, sorted, so the set is stable across syncs.
        const mainIds = [...new Set(imgs.filter(i => i.variant === 'MAIN').map(i => idOf(i.link)).filter(Boolean))].sort();
        // Pick the largest MAIN for display (highest-resolution = original source).
        const mainSorted = imgs.filter(i => i.variant === 'MAIN').sort((a, b) => (b.height || 0) - (a.height || 0));
        const mainImage = mainSorted[0]?.link || imgs[0]?.link || null;
        const mainImageId = mainIds.length ? mainIds.join(',') : idOf(mainImage);
        // Variations: children of this parent
        const rels = (item.relationships || []).find(r => r.marketplaceId === marketplaceId)?.relationships || item.relationships?.[0]?.relationships || [];
        const varChildren = rels
          .filter(r => r.type === 'VARIATION' && Array.isArray(r.childAsins))
          .flatMap(r => r.childAsins)
          .filter(Boolean);

        const hash = crypto.createHash('sha256')
          .update(JSON.stringify({ title, bullets, mainImageId }))
          .digest('hex')
          .slice(0, 16);

        result[asin] = { title, bullets, mainImage, mainImageId, varChildren, hash };
      }
    } catch (err) {
      console.warn(`[Health] Catalog batch error: ${err.message}`);
    }
    await sleep(600); // 2 rps limit
  }
  console.log(`[Health] Catalog snapshots: ${Object.keys(result).length}/${asins.length}`);
  return result;
}

// Scrape seller display names from public Amazon seller profile pages.
// Returns { [sellerId]: { name, scrapedAt } }. Errors are caught per-seller; missing entries
// just stay un-named in the cache (caller falls back to seller ID).
async function scrapeSellerNames(sellerIds, marketplace) {
  const result = {};
  if (!sellerIds?.length) return result;
  const host = MP.storefrontHost(marketplace) || MP.storefrontHost('CA');
  console.log(`[SellerScrape] Fetching ${sellerIds.length} seller names from ${host}...`);

  for (const sellerId of sellerIds) {
    try {
      const html = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: host,
          path: `/sp?seller=${encodeURIComponent(sellerId)}`,
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-CA,en;q=0.9',
          }
        }, res => {
          let body = '';
          res.on('data', c => body += c);
          res.on('end', () => resolve(body));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
        req.end();
      });

      // Try several patterns — Amazon's profile page changes layout occasionally.
      let name = null;
      const h1 = html.match(/<h1[^>]*id=["']seller-name["'][^>]*>\s*([^<]+?)\s*<\/h1>/i);
      if (h1) name = h1[1];
      if (!name) {
        const t = html.match(/<title>\s*(?:Amazon\.[a-z.]+\s*Seller Profile:\s*)?([^<]+?)\s*(?:\s*[-:]\s*Amazon)?<\/title>/i);
        if (t) name = t[1];
      }
      if (!name) {
        // Some pages use a meta tag
        const meta = html.match(/<meta[^>]+name=["']title["'][^>]+content=["'](?:Amazon\.[a-z.]+\s*Seller Profile:\s*)?([^"']+?)["']/i);
        if (meta) name = meta[1];
      }
      // Sanitize: trim, collapse whitespace, drop trailing colons/separators
      if (name) {
        name = name.replace(/\s+/g, ' ').trim();
        if (/^amazon\b/i.test(name)) name = null; // generic "Amazon.ca" page = scrape failed
      }

      if (name) {
        result[sellerId] = { name, scrapedAt: new Date().toISOString(), marketplace };
        console.log(`[SellerScrape] ${sellerId} → ${name}`);
      } else {
        console.warn(`[SellerScrape] ${sellerId}: no name found in HTML`);
      }
    } catch (err) {
      console.warn(`[SellerScrape] ${sellerId} error: ${err.message}`);
    }
    await sleep(2000); // throttle — be polite + avoid bot detection
  }
  return result;
}

// Run the listing-health enrichment pass. Compares current snapshots to stored ones
// on each brand and emits change events. Returns the updated brands (caller persists).
//
// Mutates `brand.buyBoxOwners`, `brand.listingSnapshots`, and `brand.recentAlerts` (FIFO,
// capped at 500 per brand).
async function enrichListingHealth(brands) {
  const token = await getAccessToken();
  const mpIds = getMarketplaceIds();

  // Group ASINs by the marketplace each one should be checked on (registry
  // codeForAsin): the brand's declared marketplace for a single-marketplace
  // brand; for a 'CA,US' brand, the listings report's per-ASIN marketplace.
  // The old rule (`brand.marketplace === 'US' ? US : CA`) sent every 'CA,US'
  // brand to Amazon.ca only, so its US-listed ASINs never got a buy-box or
  // catalog check. buyBoxOwners / listingSnapshots are keyed by ASIN alone,
  // so each ASIN is checked on exactly one marketplace.
  const byMp = {};
  const asinMpCode = {};
  for (const brand of brands) {
    if (brand.id === 'unknown-brand') continue;
    for (const asin of brand.asins || []) {
      const code = MP.codeForAsin(brand, asin, 'Health');
      const mp = MP.idByCode(code);
      if (!mp || !mpIds.includes(mp)) {
        console.warn(`[Health] ${brand.id}/${asin}: marketplace ${code} not in SP_API_MARKETPLACE_IDS — skipped`);
        continue;
      }
      (byMp[mp] = byMp[mp] || new Set()).add(asin);
      asinMpCode[asin] = code;
    }
  }

  // Per-marketplace fetches — every marketplace that has ASINs, registry order.
  const buyBox = {};
  const catalog = {};
  for (const mp of Object.keys(MP.MARKETPLACES)) {
    const asins = [...(byMp[mp] || [])];
    if (!asins.length) continue;
    const [bb, cat] = await Promise.all([
      getBuyBoxOwners(asins, mp, token),
      getCatalogSnapshots(asins, mp, token),
    ]);
    for (const [asin, v] of Object.entries(bb)) buyBox[asin] = { ...v, marketplace: asinMpCode[asin] };
    Object.assign(catalog, cat);
  }
  console.log(`[Health] Checked ${Object.values(byMp).map(s => s.size).reduce((a, b) => a + b, 0)} ASINs across ${Object.keys(byMp).length} marketplace(s): ${Object.entries(byMp).map(([mp, s]) => `${MP.codeOf(mp) || mp}=${s.size}`).join(', ')}`);

  // Fetch stranded inventory once for all marketplaces
  let strandedByAsin = {};
  let strandedFetchOk = false;
  try {
    strandedByAsin = await fetchStrandedInventory();
    strandedFetchOk = true;
    console.log(`[Health] Stranded inventory: ${Object.keys(strandedByAsin).length} ASINs across all marketplaces`);
  } catch (err) {
    console.warn('[Health] Stranded inventory fetch failed (non-fatal) — keeping previous snapshots:', err.message);
  }

  const now = new Date().toISOString();

  for (const brand of brands) {
    if (brand.id === 'unknown-brand') continue;
    brand.buyBoxOwners     = brand.buyBoxOwners     || {};
    brand.listingSnapshots = brand.listingSnapshots || {};
    brand.recentAlerts     = brand.recentAlerts     || [];
    brand.strandedInventory = brand.strandedInventory || {};

    brand.buyBoxOwnerHistory = brand.buyBoxOwnerHistory || {};

    for (const asin of brand.asins || []) {
      // Capture the PREVIOUS reading before overwriting — the zero-offers
      // alert below compares against it; reading it after the overwrite made
      // that alert dead code (prev was always the current 0).
      const prevOfferCount = brand.buyBoxOwners[asin]?.offerCount;
      // ── Buy box owner update ────────────────────────────────────────────────
      if (buyBox[asin]) {
        brand.buyBoxOwners[asin] = { ...buyBox[asin], capturedAt: now };

        // Append to history (keep last 30 days; cap 50 entries per ASIN as safety)
        const hist = brand.buyBoxOwnerHistory[asin] = brand.buyBoxOwnerHistory[asin] || [];
        hist.push({
          sellerId: buyBox[asin].sellerId,
          sellerName: buyBox[asin].sellerName,
          isFba: buyBox[asin].isFba,
          price: buyBox[asin].price,
          marketplace: buyBox[asin].marketplace, // which storefront this reading came from
          capturedAt: now,
        });
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        brand.buyBoxOwnerHistory[asin] = hist
          .filter(h => new Date(h.capturedAt).getTime() > cutoff)
          .slice(-50);
      }

      // ── Catalog snapshot + change detection ─────────────────────────────────
      const cur = catalog[asin];
      if (!cur) continue;
      const prev = brand.listingSnapshots[asin];

      if (prev && prev.hash && prev.hash !== cur.hash) {
        const diff = [];
        if (prev.title !== cur.title) diff.push('title');
        const oldBullets = JSON.stringify(prev.bullets || []);
        const newBullets = JSON.stringify(cur.bullets || []);
        if (oldBullets !== newBullets) diff.push('bullets');
        // Only flag image changes when both snapshots have stable image IDs. Old snapshots
        // pre-dating the mainImageId field will silently re-baseline without alerting —
        // avoids a flood of false positives during migration.
        if (prev.mainImageId && cur.mainImageId && prev.mainImageId !== cur.mainImageId) {
          diff.push('main image');
        }
        if (diff.length > 0) {
          brand.recentAlerts.push({
            asin, severity: 'critical', type: 'content_changed',
            message: `Listing content changed (${diff.join(', ')})`,
            detail: { from: { title: prev.title }, to: { title: cur.title }, fields: diff },
            detectedAt: now,
          });
        }
      }

      // ── Variation tracking ──────────────────────────────────────────────────
      const prevKids = prev?.varChildren || [];
      const curKids  = cur.varChildren    || [];
      if (prevKids.length > 0 && curKids.length < prevKids.length) {
        const lost = prevKids.filter(c => !curKids.includes(c));
        brand.recentAlerts.push({
          asin, severity: 'critical', type: 'variation_broken',
          message: `Variation children dropped from ${prevKids.length} to ${curKids.length}` + (lost.length ? ` (lost: ${lost.slice(0, 3).join(', ')}${lost.length > 3 ? '…' : ''})` : ''),
          detail: { prevCount: prevKids.length, curCount: curKids.length, lost },
          detectedAt: now,
        });
      }

      // ── General "no offers" check — listing is restricted on marketplace ────
      const offerCount = buyBox[asin]?.offerCount;
      if (offerCount === 0) {
        // Only alert once per state-change: previously had offers, now zero.
        // Uses the reading captured BEFORE this pass overwrote buyBoxOwners.
        if (prevOfferCount == null || prevOfferCount > 0) {
          brand.recentAlerts.push({
            asin, severity: 'critical', type: 'general_inactive',
            message: `Listing has zero offers — restricted or delisted on marketplace`,
            detail: { offerCount: 0 },
            detectedAt: now,
          });
        }
      }

      brand.listingSnapshots[asin] = { ...cur, capturedAt: now };
    }

    // ── Stranded inventory — store snapshot per ASIN for this brand ─────────
    // Keep-previous guard: when the stranded report fetch failed entirely,
    // strandedFetchOk is false and we keep the prior snapshot instead of
    // wiping every brand to "0 stranded" (a Critical the digest then missed).
    if (strandedFetchOk) {
      brand.strandedInventory = {};
      for (const asin of brand.asins || []) {
        const s = strandedByAsin[asin];
        if (s) brand.strandedInventory[asin] = s;
      }
    }

    // Cap recentAlerts per brand at 500 (FIFO)
    if (brand.recentAlerts.length > 500) {
      brand.recentAlerts = brand.recentAlerts.slice(-500);
    }
  }

  return brands;
}

// Fetches Amazon's stranded inventory report for all active marketplaces.
// Returns { [asin]: { qty, reason, marketplace } } — ASIN-keyed, CA wins over US on collision.
async function fetchStrandedInventory() {
  const token = await getAccessToken();
  const mpIds = getMarketplaceIds();
  const result = {};

  for (const mpId of mpIds) {
    try {
      console.log(`[Stranded] Requesting stranded inventory report for ${mpId}…`);
      const reportId = await createReport('GET_STRANDED_INVENTORY_UI_DATA', [mpId], null, null, token);
      const docId = await waitForReport(reportId, token, 300000); // 5 min max
      const raw = await downloadReport(docId, token);

      // TSV: sku, fnsku, asin, product-name, condition, stranded-quantity, stranded-reason, ...
      const lines = raw.split('\n');
      if (lines.length < 2) continue;
      const headers = lines[0].split('\t').map(h => h.trim().toLowerCase());
      const col = h => headers.indexOf(h);

      const asinCol    = col('asin');
      const qtyCol     = col('stranded-quantity');
      const reasonCol  = col('stranded-reason');
      const mpCode     = MP.codeOf(mpId) || mpId;

      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split('\t');
        if (parts.length < 3) continue;
        const asin = (parts[asinCol] || '').trim().toUpperCase();
        const qty  = parseInt(parts[qtyCol] || '0', 10);
        const reason = (parts[reasonCol] || '').trim();
        if (!asin || qty <= 0) continue;
        // CA wins on collision (primary marketplace)
        if (!result[asin] || mpCode === 'CA') {
          result[asin] = { qty, reason, marketplace: mpCode };
        }
      }
      console.log(`[Stranded] ${mpCode}: ${Object.values(result).filter(v => v.marketplace === mpCode).length} stranded ASINs`);
    } catch (err) {
      console.warn(`[Stranded] Failed for ${mpId}:`, err.message);
    }
    await sleep(2000);
  }

  return result;
}

// Subscribe & Save active-subscription counts per ASIN, via the Replenishment
// API (2022-11-07). History: the original implementation requested the report
// type GET_FBA_FULFILLMENT_SNSGMC_DATA, which is NOT a valid SP-API report type
// (InvalidInput on every call — silently caught, so every sync stamped an empty
// asinSns on every brand and the metric showed 0 forever). The documented S&S
// report types (GET_FBA_SNS_FORECAST_DATA / GET_FBA_SNS_PERFORMANCE_DATA) get
// auto-CANCELLED on this account on both marketplaces. The Replenishment API is
// the path that actually returns data — verified 2026-07-20: 461 active US
// subscriptions, per-ASIN via offers/metrics/search.
//
// Returns { subs: { asin: count }, revenue: { asin: { cad, usd } } } on
// success (CA+US summed; revenue = month-to-date S&S revenue, used by the
// repeat-purchase estimate for non-Brand-Registry brands), or NULL if every
// marketplace failed — callers must treat null as "keep previous data", never
// as "zero subscriptions".
async function fetchSnsSubscriptions(marketplaceIds, token, { region = 'na' } = {}) {
  // Per-marketplace results, so ONE throttled marketplace no longer discards
  // the other's real data. byMp only contains marketplaces that SUCCEEDED —
  // callers keep their previous stored values for anything absent.
  const byMp = {};
  const asinSubs = {};
  const asinRev  = {};
  let successCount = 0;

  // One MONTH aggregation bucket: 1st of the current PST month → today. On the
  // 1st itself that window is a single day, which still resolves to the
  // month-to-date bucket. Dedupe below keeps the latest bucket per ASIN anyway.
  const today      = pstDateStr();
  const monthStart = today.slice(0, 8) + '01';

  for (const mpId of marketplaceIds) {
    try {
      const latestByAsin = {}; // asin → { start, subs } — keep newest bucket
      const limit = 100;
      for (let offset = 0; offset < 5000; offset += limit) {
        const body = {
          pagination: { limit, offset },
          filters: {
            timeInterval:         { startDate: monthStart, endDate: today },
            timePeriodType:       'PERFORMANCE',
            aggregationFrequency: 'MONTH',
            marketplaceId:        mpId,
            programTypes:         ['SUBSCRIBE_AND_SAVE'],
          },
        };
        // The Replenishment API's quota is TINY — a 429 on the first call is
        // normal when another marketplace's pagination just ran. Verified
        // 2026-07-22: CA succeeded while US 429'd on call one, and the old
        // all-or-nothing gate then discarded CA's 559 real subscriptions.
        // Back off and retry before declaring the marketplace failed.
        let res;
        for (let attempt = 1; ; attempt++) {
          res = await spRequest('POST', '/replenishment/2022-11-07/offers/metrics/search', token, body, 45000, { region });
          if (res.status !== 429 || attempt >= 4) break;
          const waitMs = attempt * 8000;   // 8s, 16s, 24s — quota restores slowly
          console.log(`[S&S] ${mpId} throttled (429) — retry ${attempt}/3 in ${waitMs / 1000}s`);
          await sleep(waitMs);
        }
        if (res.status !== 200) {
          throw new Error(`offers/metrics ${res.status}: ${JSON.stringify(res.body).slice(0, 160)}`);
        }
        const offers = res.body?.offers || [];
        for (const o of offers) {
          const asin = (o.asin || '').trim().toUpperCase();
          const subs = o.activeSubscriptions;
          if (!asin || subs == null) continue;
          const start = o.timeInterval?.startDate || '';
          const prev  = latestByAsin[asin];
          if (!prev || start > prev.start) {
            latestByAsin[asin] = { start, subs, rev: o.totalSubscriptionsRevenue || 0 };
          }
        }
        if (offers.length < limit) break;
        await sleep(1100); // Replenishment API is low-throughput — pace pagination
      }
      // Subscription COUNTS are currency-free and roll up for any marketplace.
      // REVENUE only has cad/usd homes (the brands blob is wide-shaped): a
      // third marketplace keeps its per-mp revenue in byMp but is excluded
      // from the summed cad/usd view, loudly, instead of landing in usd.
      const currency = MARKETPLACE_CURRENCY[mpId];
      const wide = MP.isWideTableMp(mpId);
      const isCA = wide ? MP.isCaMp(mpId, 'S&S') : false;
      if (!wide) console.error(`[S&S] ${mpId} (${currency || 'unknown currency'}): revenue kept per-marketplace only — no cad/usd bucket for it`);
      const mpSubs = {}, mpRev = {};
      for (const [asin, { subs, rev }] of Object.entries(latestByAsin)) {
        if (subs > 0) { asinSubs[asin] = (asinSubs[asin] || 0) + subs; mpSubs[asin] = subs; }
        if (rev > 0) {
          mpRev[asin] = rev;
          if (!wide) continue;
          if (!asinRev[asin]) asinRev[asin] = { cad: 0, usd: 0 };
          if (isCA) asinRev[asin].cad += rev; else asinRev[asin].usd += rev;
        }
      }
      byMp[mpId] = { subs: mpSubs, revenue: mpRev, isCA, currency, wide };
      successCount++;
      console.log(`[S&S] ${mpId}: ${Object.keys(latestByAsin).length} S&S offers via Replenishment API`);
    } catch (e) {
      console.warn(`[S&S] Replenishment fetch failed for ${mpId}: ${e.message}`);
    }
    await sleep(1100);
  }

  // byMp holds only the marketplaces that succeeded; callers merge per
  // marketplace and keep previous values for the ones that failed. `complete`
  // retained for logging/back-compat.
  return successCount > 0
    ? { subs: asinSubs, revenue: asinRev, byMp, complete: successCount === marketplaceIds.length }
    : null;
}

async function fetchActivePromotions(marketplaceIds, token) {
  const asinPromos = {};
  const now = Date.now();
  const TYPES = [['COUPON', 'COUPON'], ['PRIME_EXCLUSIVE_DISCOUNT', 'PED']];
  let successCount = 0;

  for (const mpId of marketplaceIds) {
    for (const [apiType, badge] of TYPES) {
      try {
        // spRequest resolves a {status, body} ENVELOPE and never throws on
        // HTTP errors. The original code read data.promotions off the envelope
        // (always undefined) — so this feature returned {} on every sync since
        // it shipped, and wiped all badges. Read .body and check .status.
        const res = await spRequest('GET', `/promotions/v2021-06-01/promotions?marketplaceId=${mpId}&promotionType=${apiType}`, token);
        if (res.status !== 200) {
          console.log(`[Promos] ${apiType} ${mpId}: HTTP ${res.status} — ${JSON.stringify(res.body).slice(0, 160)}`);
          continue; // not a success — successCount stays put so keep-previous can fire
        }
        successCount++;
        const active = (res.body?.promotions || []).filter(p => !p.endDate || new Date(p.endDate) > now);
        console.log(`[Promos] ${badge} ${mpId}: ${active.length} active`);
        for (const promo of active) {
          try {
            const detail = await spRequest('GET', `/promotions/v2021-06-01/promotions/${promo.promotionId}`, token);
            if (detail.status !== 200) continue;
            for (const cond of detail.body?.promotion?.promotionApplicabilityModel?.promotionConditions || []) {
              for (const asin of cond.applicableProductCondition?.includedEntitlements?.asinList || []) {
                if (!asinPromos[asin]) asinPromos[asin] = new Set();
                asinPromos[asin].add(badge);
              }
            }
            await sleep(300);
          } catch {}
        }
      } catch (e) {
        console.log(`[Promos] ${apiType} unavailable for ${mpId}: ${e.message}`);
      }
    }
  }

  // Every call failed (auth outage, throttle storm) → signal the caller to
  // keep previous badges instead of treating "no data" as "no promos".
  if (successCount === 0) throw new Error('all promotion list calls failed');
  return Object.fromEntries(Object.entries(asinPromos).map(([k, v]) => [k, [...v]]));
}

// Fetch listing prices via the SP-API Product Pricing endpoint.
// Pass `skus` for our specific seller-listing prices (most reliable for our
// own offers — works for active Pending order SKUs). Pass `asins` for general
// catalog pricing. Returns { [skuOrAsin]: { amount, currency } } — only
// entries with a populated ListingPrice are included.
async function fetchListingPrices(keys, mpId, token, { byType = 'Sku' } = {}) {
  if (!keys || keys.length === 0) return {};
  token = token || await getAccessToken();
  const out = {};
  const CHUNK = 20;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    // List params are COMMA-SEPARATED for this endpoint. Repeating the param
    // (Skus=A&Skus=B) silently prices only ONE item per batch — that bug made
    // the lookup resolve ~1 in 20 for months and looked like sold-out misses.
    const qs = new URLSearchParams({ MarketplaceId: mpId, ItemType: byType });
    qs.set(byType === 'Sku' ? 'Skus' : 'Asins', chunk.join(','));
    const path = `/products/pricing/v0/price?${qs.toString()}`;
    try {
      const res = await spRequest('GET', path, token, null, 30000);
      if (res.status === 429) { await sleep(10000); i -= CHUNK; continue; }
      if (res.status !== 200) { console.warn(`[Pricing] HTTP ${res.status}: ${JSON.stringify(res.body || {}).slice(0, 200)}`); continue; }
      for (const item of (res.body?.payload || [])) {
        const key = byType === 'Sku' ? item.SellerSKU : item.ASIN;
        const offer = item.Product?.Offers?.[0];
        const price = offer?.BuyingPrice?.ListingPrice || offer?.BuyingPrice?.LandedPrice;
        if (key && price && price.Amount > 0) {
          out[key] = { amount: Number(price.Amount), currency: price.CurrencyCode };
        }
      }
      await sleep(2500); // getPricing quota is small (~0.5 req/sec restore)
    } catch (e) {
      console.warn(`[Pricing] batch failed: ${e.message}`);
    }
  }
  return out;
}

module.exports = { stDataRange, euMarketplaceIds, syncBrandMetrics, getFinancialSummary, importBrandsFromAmazon, fetchUpcsForAsins, fetchFinancialEvents, enrichListingHealth, scrapeSellerNames, fetchStrandedInventory, getAccessToken, spRequest, getMarketplaceIds, MARKETPLACE_CODE, sleep, createReport, waitForReport, downloadReport, parseSalesTrafficReport, fetchListingPrices, getPresetRanges, getAllPresetRanges, fetchSnsSubscriptions, getInventoryBySkus };
