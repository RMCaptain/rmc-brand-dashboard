require('dotenv').config();
if (process.stdout._handle) process.stdout._handle.setBlocking(true);
if (process.stderr._handle) process.stderr._handle.setBlocking(true);
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { createClient } = require('@supabase/supabase-js');
const ordersPoller = require('./sync/orders');
const { pstDateStr, pstSubtractDays } = require('./sync/dateUtils');
const { loadAllImages, setImageManual, backfillMissingImages, migrateLegacyImages } = require('./sync/images');

// In-memory image map, refreshed from Supabase. Used by /api/metrics responses
// to attach imageUrl to every SKU without a per-request DB roundtrip.
let imagesByAsin = {};
let imagesLastLoaded = 0;
async function refreshImagesCache() {
  try {
    const fresh = await loadAllImages(supabase);
    imagesByAsin = Object.fromEntries(Object.entries(fresh).map(([asin, v]) => [asin, v.url]));
    imagesLastLoaded = Date.now();
    console.log(`[Images] In-memory cache refreshed: ${Object.keys(imagesByAsin).length} ASINs`);
  } catch (e) {
    console.warn('[Images] Cache refresh failed (keeping old cache):', e.message);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// Render sits one proxy in front of us: trust it so req.ip reflects the real
// client (portal rate limiting keys on it) instead of the proxy address.
app.set('trust proxy', 1);

// Safety net: Express 4 does NOT catch throws from async route handlers — an
// uncaught rejection would kill the whole process (default Node behavior),
// taking the in-memory orders-poller state with it. Individual handlers should
// still try/catch (the request hangs otherwise); this stops the crash.
process.on('unhandledRejection', (err) => {
  console.error('[UnhandledRejection]', err?.stack || err);
});

// Supabase client (service role — server-side only)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// In-memory sync state (resets on redeploy, which is fine)
let syncState = { status: 'idle', lastSync: null, error: null };
// Whether the last sync's preset rebuild succeeded. It's the step that makes
// brand figures correct, so its failure is worth surfacing on /api/sync/status
// rather than only in a log line.
let presetRebuildState = { ok: null, at: null, error: null };

// CORS restricted to our own origins (was a blanket `*`, which made the
// no-cookie MCP endpoint script-readable from any origin and answered OPTIONS
// for every path pre-auth). Same-origin pages don't need CORS at all; the
// claude.ai MCP connector calls server-side, where CORS doesn't apply.
app.use(cors({
  origin: ['https://app.rockymountainco.ca', 'https://rmc-brand-dashboard-1.onrender.com',
           /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/],
}));

// Gzip every response — the preset-metrics payload alone is megabytes of
// highly repetitive JSON that shipped uncompressed on every dashboard load
// (2026-09-26). ~10x smaller over the wire, noticeably faster page loads.
app.use(require('compression')());

// Baseline security headers. No full CSP yet — the pages use inline scripts
// throughout; revisit alongside a templating pass.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Remote MCP connector for claude.ai team chats (read-only dashboard tools).
// Mounted BEFORE basicAuth: claude.ai can't send Basic Auth, so the secret URL
// path is the credential. See mcp/mcp-server.js.
// Per-boot internal API token: loopback callers (MCP bridge, AI-summary
// dataset fetch, Puppeteer PDF render) authenticate with this instead of the
// shared Basic password, so setting TEAM_BASIC_AUTH=off no longer breaks them.
// Never leaves the process; regenerated every boot.
const INTERNAL_API_TOKEN = require('crypto').randomBytes(32).toString('hex');

require('./mcp/mcp-server').mountMcp(app, { internalToken: INTERNAL_API_TOKEN });

// OAuth discovery probes from claude.ai's connector setup must get a clean 404,
// not basicAuth's 401 — a 401 here makes claude.ai assume the MCP server is
// OAuth-protected and attempt dynamic client registration, which fails with
// "Couldn't register with sign-in service". No auth exists on /mcp beyond the
// secret path, so declare "no OAuth metadata" explicitly.
app.use('/.well-known', (req, res) => res.status(404).end());

// Brand portal — PUBLIC surface (login page, magic-link endpoints, and the
// session-guarded portal pages/APIs). Mounted BEFORE basicAuth because brands
// don't have team credentials; identity here is the magic-link session cookie,
// and every data route scopes to the session's brand_id (no brand parameter
// exists to tamper with). Admin management routes mount after basicAuth below.
// loadBrands/generateBrandReportPdf are hoisted function declarations, so
// referencing them here is safe.
require('./portal/routes').mountPublic(app, {
  supabase, express,
  loadBrands: (...a) => loadBrands(...a),
  generateBrandReportPdf: (...a) => generateBrandReportPdf(...a),
  buildBrandReportDataset: (...a) => buildBrandReportDataset(...a),
  trySelectSummary: (...a) => trySelectSummary(...a),
});

// Team auth. Humans: Google sign-in (team-login.html → session cookie, see
// portal/teamAuth.js). Machines + break-glass: HTTP Basic Auth, accepted until
// TEAM_BASIC_AUTH=off (external tooling — e.g. saved curl, bookmarks — sends
// it). Both unset (local dev) = no gate, same as always.
//
// basicAuthOk is the shared-password CHECK ONLY — challenge/deny responses
// live in the gate, which prefers the Google session when configured.
function basicAuthOk(req) {
  const expectedUser = process.env.AUTH_USERNAME;
  const expectedPass = process.env.AUTH_PASSWORD;
  if (!expectedUser || !expectedPass) return false;

  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;

  let user = '', pass = '';
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString();
    const idx = decoded.indexOf(':');
    user = decoded.slice(0, idx);
    pass = decoded.slice(idx + 1);
  } catch {}

  const crypto = require('crypto');
  const a = Buffer.from(user);
  const b = Buffer.from(expectedUser);
  const c = Buffer.from(pass);
  const d = Buffer.from(expectedPass);
  return a.length === b.length && crypto.timingSafeEqual(a, b)
      && c.length === d.length && crypto.timingSafeEqual(c, d);
}

// Public team-auth surface (login page + its endpoints) — before the gate.
const teamAuth = require('./portal/teamAuth');
teamAuth.mountTeamAuth(app, { supabase, express });
app.get('/team-login.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'team-login.html')));
app.get('/rmc-logo.png',    (req, res) => res.sendFile(path.join(__dirname, 'public', 'rmc-logo.png')));

app.use(teamAuth.teamAuthGate({ supabase, basicAuthCheck: basicAuthOk, internalToken: INTERNAL_API_TOKEN }));

// ── Admin tier (Mike, 2026-09-26) ─────────────────────────────────────────
// Structure changes are admin-only once TEAM_ADMIN_EMAILS is set (see
// portal/teamAuth.isTeamAdmin — unset means everyone on the allowlist stays
// admin, so deploying this can't lock anyone out). Gated: brand
// create/rename/delete, ASIN mapping (add/remove/move/bulk-move), ad-spend
// surgery, and the mapping page itself. Deliberately NOT gated: per-ASIN
// operational fields (buy cost, lead time, UPC, casepack, supplier…) — the
// specialists' daily work — and every read.
const ADMIN_ONLY = [
  ['GET',    /^\/admin\.html$/],
  ['POST',   /^\/api\/patch-ad-spend$/],
  ['POST',   /^\/api\/brands$/],
  ['PUT',    /^\/api\/brands\/[^/]+$/],
  ['DELETE', /^\/api\/brands\/[^/]+$/],
  ['POST',   /^\/api\/brands\/[^/]+\/asins$/],
  ['DELETE', /^\/api\/brands\/[^/]+\/asins\/[^/]+$/],
  ['PUT',    /^\/api\/brands\/[^/]+\/asins\/[^/]+\/move$/],
  ['POST',   /^\/api\/brands\/[^/]+\/asins\/bulk-move$/],
  ['GET',    /^\/api\/admin\/mcp-url$/],
  ['POST',   /^\/api\/traffic\/refresh$/],
  ['POST',   /^\/api\/orders\/(repull|heal)$/],
  ['GET',    /^\/api\/ads\/(connect|connections)$/],
  ['POST',   /^\/api\/ads\/sync-other$/],
];
app.use((req, res, next) => {
  if (!ADMIN_ONLY.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  if (teamAuth.isTeamAdmin(req)) return next();
  console.warn(`[TeamAuth] non-admin ${req.teamUser?.email || '?'} blocked from ${req.method} ${req.path}`);
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Admin only — ask Mike to add you to TEAM_ADMIN_EMAILS.' });
  return res.status(403).send('Admin only — ask Mike to add you to TEAM_ADMIN_EMAILS.');
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Admin-only: re-pull one completed day's S&T traffic (sessions / page views /
// buy box) and rewrite traffic columns only — see sync/trafficRefresh.js.
// ?date=YYYY-MM-DD (PST day). Money columns are never touched.
app.post('/api/traffic/refresh', async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  if (!(process.env.SP_API_CLIENT_ID && process.env.SP_API_REFRESH_TOKEN)) return res.status(503).json({ error: 'SP-API credentials not configured' });
  try {
    const { refreshTrafficDay } = require('./sync/trafficRefresh');
    const asinBrand = {};
    for (const b of (await loadBrands()).brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;
    // ?mp=UK (or CA,US,UK) limits the pull; default = every marketplace with creds.
    const marketplaceIds = req.query.mp ? String(req.query.mp).split(',').map(c => require('./sync/marketplaces').idByCode(c.trim())).filter(Boolean) : undefined;
    const result = await refreshTrafficDay(supabase, date, { tag: 'TrafficRefresh-manual', asinBrand, marketplaceIds, requireBuyBox: req.query.force !== '1' });
    clearRangeCache();
    res.json(result);
  } catch (e) {
    console.error('[traffic/refresh]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Admin-only: the claude.ai custom-connector URL (the /mcp path secret).
// Exists so reconnecting the connector never requires digging through
// Render's env panel. Gated via ADMIN_ONLY above.
app.get('/api/admin/mcp-url', (req, res) => {
  const token = process.env.MCP_TOKEN || null;
  res.json(token
    ? { configured: true, url: `https://app.rockymountainco.ca/mcp/${token}` }
    : { configured: false, url: null });
});

// Brand portal — ADMIN surface (create/list/revoke portal users, mint invite
// links). Team-only: sits behind basicAuth like every other management route.
require('./portal/routes').mountAdmin(app, {
  supabase,
  loadBrands: (...a) => loadBrands(...a),
});

// --- Data helpers (Supabase) ---

// ── Blob cache ──────────────────────────────────────────────────────────────
// brands and preset_metrics are single-row JSON blobs (the presets one runs
// to megabytes) that were re-fetched from Supabase on EVERY request — the
// presets blob alone was pulled by /api/preset-metrics, every range build,
// and both live endpoints. That pattern, times three dashboards and the
// crons, is what blew the September egress quota (project restricted
// 2026-09-26). Same-process writes invalidate immediately; the TTL only
// bounds staleness from out-of-band writers (one-off scripts), which these
// blobs tolerate. Every hit hands back a CLONE: callers mutate these blobs
// in place (mutateBrands, preset rebuilds) and must never share an object.
const BLOB_TTL_MS = 60 * 1000;
const blobCache = { brands: null, presets: null };   // { data, rev, at }

async function loadBrands({ fresh = false } = {}) {
  const c = blobCache.brands;
  if (!fresh && c && Date.now() - c.at < BLOB_TTL_MS) {
    const out = structuredClone(c.data);
    Object.defineProperty(out, '_rev', { value: c.rev, enumerable: false, configurable: true });
    return out;
  }
  const { data, error } = await supabase
    .from('brands')
    .select('data,updated_at')
    .eq('id', 'main')
    .single();
  if (error || !data?.data?.brands) return { brands: [] };
  blobCache.brands = { data: structuredClone(data.data), rev: data.updated_at, at: Date.now() };
  const out = data.data;
  // Revision marker for optimistic locking (non-enumerable: never serialized
  // back into the blob, invisible to JSON.stringify and Object.keys).
  Object.defineProperty(out, '_rev', { value: data.updated_at, enumerable: false, configurable: true });
  return out;
}

/**
 * Read-modify-write the brands blob with optimistic locking. `mutator(data)`
 * mutates in place and returns a truthy result (or false to abort without
 * saving). On a concurrent write the mutation is REPLAYED against fresh
 * state — the fix for 2026-09-10, where background writers (boot mappings,
 * COGS refresh, unknown-brand reconcile) doing plain load→save clobbered
 * admin edits made mid-deploy and made a brand create/delete look haunted.
 */
async function mutateBrands(mutator, { retries = 3, tag = 'mutateBrands' } = {}) {
  for (let attempt = 0; ; attempt++) {
    // Fresh read: the optimistic lock needs the LIVE updated_at, never a
    // cached revision.
    const data = await loadBrands({ fresh: true });
    const result = await mutator(data);
    if (!result) return { saved: false, result };
    const saved = await saveBrands(data);
    if (saved) return { saved: true, result };
    if (attempt >= retries) throw new Error(`${tag}: brands blob kept changing under us (${retries + 1} attempts)`);
    console.warn(`[${tag}] concurrent brands write detected — replaying mutation (attempt ${attempt + 2})`);
  }
}

// Returns true on success, false when the blob changed since this payload
// was loaded (optimistic-lock conflict — caller decides: mutateBrands
// replays; legacy callers without _rev keep last-write-wins).
// A statement timeout on the ~3.5 MB row is transient (weekly audit
// 2026-12-21: an ASIN mapping failed once, then saved on the retry), so it is
// retried. Safe: a cancelled statement rolls back, and if one did commit, the
// _rev check below finds updated_at moved and returns false (mutateBrands
// replays the mutation) instead of writing twice.
const BRANDS_SAVE_TRANSIENT = /statement timeout|canceling statement|schema cache|fetch failed|ECONNRESET|socket hang up/i;
async function saveBrands(payload) {
  let data, error;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let q = supabase
      .from('brands')
      .update({ data: payload, updated_at: new Date().toISOString() })
      .eq('id', 'main');
    if (payload._rev) q = q.eq('updated_at', payload._rev);
    ({ data, error } = await q.select('updated_at'));
    if (!error || !BRANDS_SAVE_TRANSIENT.test(error.message) || attempt === 3) break;
    console.warn(`[saveBrands] transient write failure (attempt ${attempt}/3): ${error.message} — retrying`);
    await new Promise(r => setTimeout(r, attempt * 3000));
  }
  if (error) throw new Error(`saveBrands: ${error.message}`);
  if (payload._rev && (!data || !data.length)) return false;
  if (data?.[0]?.updated_at) Object.defineProperty(payload, '_rev', { value: data[0].updated_at, enumerable: false, configurable: true });
  blobCache.brands = null;   // written — next read refetches
  return true;
}

// Presets live one row per period (sync/presetStore.js, incident
// 2026-12-04: the single ~6 MB row stopped saving — statement timeout — and
// the unchecked write left $0 placeholder presets published app-wide).
const presetStore = require('./sync/presetStore');
async function loadPresetMetrics() {
  const c = blobCache.presets;
  if (c && Date.now() - c.at < BLOB_TTL_MS) return structuredClone(c.data);
  try {
    const data = await presetStore.loadPresets(supabase);
    blobCache.presets = { data: structuredClone(data), at: Date.now() };
    return data;
  } catch (e) {
    console.error('[Presets] load failed:', e.message);
    if (c) return structuredClone(c.data);   // stale beats empty
    return { lastSync: null, presets: {} };
  }
}

// Throws when a write fails (after retries) — callers must not assume success.
// Unrebuilt placeholder presets never replace valid stored ones (save gate).
async function savePresetMetrics(payload) {
  try {
    return await presetStore.savePresets(supabase, payload);
  } finally {
    blobCache.presets = null;   // written (or partly) — next read refetches
    clearRangeCache();          // new day data → cached ranges are stale
  }
}

// Reload the latest brands from Supabase and merge only what the sync produced.
// This prevents a long-running sync from overwriting user changes made during it.
async function saveSyncResults(syncBrands) {
  const fresh = await loadBrands();

  const syncById = {};
  for (const b of syncBrands) syncById[b.id] = b;

  // Merge asinTitles and upcs into the fresh brands (add-only, never overwrite)
  for (const fb of fresh.brands) {
    const sb = syncById[fb.id];
    if (!sb) continue;
    fb.asinTitles = fb.asinTitles || {};
    fb.upcs = fb.upcs || {};
    for (const asin of fb.asins) {
      if (sb.asinTitles?.[asin] && !fb.asinTitles[asin]) fb.asinTitles[asin] = sb.asinTitles[asin];
      if (asin in (sb.upcs || {}) && !(asin in fb.upcs)) fb.upcs[asin] = sb.upcs[asin];
    }
    if (sb.asinPromos) fb.asinPromos = sb.asinPromos;
    if (sb.asinSns)   fb.asinSns   = sb.asinSns;
    if (sb.asinSnsRevenue) fb.asinSnsRevenue = sb.asinSnsRevenue;
    // Per-marketplace S&S store — computed every sync since 2026-09 but
    // dropped right here by the whitelist merge, which is why the S&S metric
    // never reacted to the marketplace picker (found 2026-10-23).
    if (sb.asinSnsByMp) fb.asinSnsByMp = sb.asinSnsByMp;
    // Per-marketplace inventory (CA/US/UK) + EU listing status — same
    // whitelist trap that hid asinSnsByMp for months; carry them explicitly.
    if (sb.asinInventoryByMp) fb.asinInventoryByMp = sb.asinInventoryByMp;
    if (sb.asinListingsByMp) fb.asinListingsByMp = sb.asinListingsByMp;
    if (sb.repeatPurchase) fb.repeatPurchase = sb.repeatPurchase;
    // SKU + marketplace maps are written by the listings phase of the sync —
    // they were silently dropped here for months (431/431 ASINs had no stored
    // SKU), which is what let the inventory bug hide.
    if (sb.asinSkus && Object.keys(sb.asinSkus).length) fb.asinSkus = sb.asinSkus;
    if (sb.asinMarketplaces && Object.keys(sb.asinMarketplaces).length) fb.asinMarketplaces = sb.asinMarketplaces;
  }

  // Merge unknown-brand: only add ASINs not already tracked anywhere in fresh data
  const syncUnknown = syncById['unknown-brand'];
  if (syncUnknown?.asins?.length) {
    const allFreshAsins = new Set(fresh.brands.filter(b => b.id !== 'unknown-brand').flatMap(b => b.asins));
    let freshUnknown = fresh.brands.find(b => b.id === 'unknown-brand');
    if (!freshUnknown) {
      freshUnknown = { id: 'unknown-brand', name: 'Unknown Brand', marketplace: 'CA', color: '#f59e0b', asins: [], asinTitles: {}, createdAt: new Date().toISOString().split('T')[0] };
      fresh.brands.push(freshUnknown);
    }
    freshUnknown.asinTitles = freshUnknown.asinTitles || {};
    for (const asin of syncUnknown.asins) {
      if (!allFreshAsins.has(asin) && !freshUnknown.asins.includes(asin)) {
        freshUnknown.asins.push(asin);
      }
      // Title backfill also covers ASINs already on the list (e.g. seeded by a
      // script before any sync saw them) — the card is useless without names.
      if (freshUnknown.asins.includes(asin) && !freshUnknown.asinTitles[asin] && syncUnknown.asinTitles?.[asin]) {
        freshUnknown.asinTitles[asin] = syncUnknown.asinTitles[asin];
      }
    }
  }

  await saveBrands(fresh);
  return fresh;
}

// --- FX (still file-cached locally — avoids hammering external API) ---

function loadFx() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fx.json'), 'utf8'));
    if (data.fetched && (Date.now() - new Date(data.fetched)) < 24 * 60 * 60 * 1000) return data;
  } catch {}
  return null;
}

function saveFx(data) {
  try { fs.writeFileSync(path.join(DATA_DIR, 'fx.json'), JSON.stringify(data, null, 2)); } catch {}
}

// Enrich a completed day's daily_metrics rows with S&T TRAFFIC only —
// sessions, page views, buy box, inventory snapshot. Called after each sync
// for "yesterday".
//
// AUTHORITY MODEL: the Orders API is the single source of truth for units &
// revenue (it matches Sellerboard). S&T lags 24-48h and counts differently, so
// this writer must NEVER touch units/revenue columns — it only upserts traffic
// columns. On conflict, Supabase updates only the provided columns, leaving the
// orders-sourced units/revenue intact.
async function writeDailyMetrics(yesterdayBrands, date) {
  if (!yesterdayBrands || !date) return;

  const rows = [];
  for (const [brandId, brandData] of Object.entries(yesterdayBrands)) {
    for (const sku of (brandData.skus || [])) {
      const hasTraffic =
        sku.sessions != null || sku.pageViews != null || sku.buyBox != null ||
        sku.inventory?.onHand != null;
      if (!hasTraffic) continue;
      rows.push({
        asin:              sku.asin,
        date,
        brand_id:          brandId,
        sessions:          sku.sessions         ?? null,
        page_views:        sku.pageViews        ?? null,
        buy_box_pct:       sku.buyBox           ?? null,
        inventory_on_hand: sku.inventory?.onHand  ?? null,
        inventory_inbound: sku.inventory?.inbound ?? null,
        inventory_reserved:      sku.inventory?.reserved      ?? null,
        inventory_unfulfillable: sku.inventory?.unfulfillable ?? null,
        reserved_customer_orders: sku.inventory?.reservedBreakdown?.customerOrders ?? null,
        reserved_fc_transfer:     sku.inventory?.reservedBreakdown?.fcTransfer     ?? null,
        reserved_fc_processing:   sku.inventory?.reservedBreakdown?.fcProcessing   ?? null,
      });
    }
  }
  if (rows.length === 0) return;
  // Immature report (no buy box anywhere, zero sessions — Amazon hasn't
  // posted the day yet): write inventory only. Zeros here read as "0
  // sessions / 0% CVR" until the day-2..4 traffic self-heal replaced them
  // (Dec 5 2026). Omitted columns are left untouched by the upsert.
  const immature = rows.every(r => r.buy_box_pct == null) && rows.reduce((t, r) => t + (Number(r.sessions) || 0) + (Number(r.page_views) || 0), 0) === 0;
  if (immature) {
    for (const r of rows) { delete r.sessions; delete r.page_views; delete r.buy_box_pct; }
    console.log(`[DailyMetrics] ${date}: S&T traffic not posted yet — inventory only; traffic self-heal fills it`);
  }
  const { error } = await supabase.from('daily_metrics').upsert(rows, { onConflict: 'asin,date' });
  if (error) console.warn('[DailyMetrics] Traffic write error:', error.message);
  else console.log(`[DailyMetrics] Wrote traffic for ${rows.length} rows on ${date} (units/revenue owned by Orders API)`);
}

// FX: USD-base quote → every currency the registry knows, expressed as
// "1 unit of X in CAD" (`toCad`) so the frontend blends any marketplace mix
// into the display currency. usdToCad/cadToUsd kept for existing callers.
const FX_FALLBACK = { usdToCad: 1.38, cadToUsd: 0.724, toCad: { CAD: 1, USD: 1.38, GBP: 1.75, EUR: 1.62, SEK: 0.147, PLN: 0.38, AED: 0.376 } };
let fxRecordedFor = null; // PST day whose rate is already in fx_rates (one write per day)
async function fetchFxRate() {
  const cached = loadFx();
  if (cached && cached.toCad) {
    if (fxRecordedFor !== pstDateStr()) {
      fxRecordedFor = pstDateStr();
      require('./sync/fxRates').recordRate(supabase, fxRecordedFor, cached.toCad).catch(() => {});
    }
    return cached;
  }
  const reg = require('./sync/marketplaces');
  const wanted = [...new Set(reg.all().map(m => m.currency))];
  return new Promise(resolve => {
    const https = require('https');
    const fallback = () => resolve({ ...FX_FALLBACK, fetched: new Date().toISOString(), fallback: true });
    https.get('https://open.er-api.com/v6/latest/USD', res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          const usdToCad = json.rates?.CAD || FX_FALLBACK.usdToCad;
          const toCad = { CAD: 1, USD: usdToCad };
          for (const cur of wanted) {
            if (toCad[cur] != null) continue;
            const perUsd = json.rates?.[cur];             // 1 USD = perUsd units of cur
            toCad[cur] = perUsd ? Math.round(usdToCad / perUsd * 10000) / 10000 : (FX_FALLBACK.toCad[cur] ?? null);
          }
          const result = { usdToCad, cadToUsd: Math.round(1 / usdToCad * 10000) / 10000, toCad, fetched: new Date().toISOString() };
          saveFx(result);
          // Keep the day's rate for the Sellerboard ingest (feed → native currency).
          fxRecordedFor = pstDateStr();
          require('./sync/fxRates').recordRate(supabase, fxRecordedFor, toCad).catch(() => {});
          resolve(result);
        } catch { fallback(); }
      });
    }).on('error', fallback);
  });
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// HTML-escape for safe interpolation into PDF template literals
function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Prevent Excel/CSV formula injection — prefix risky leading chars with '
function safeExcelString(s) {
  if (s == null) return '';
  const str = String(s);
  if (/^[=+\-@\t\r]/.test(str)) return "'" + str;
  return str;
}

const BRAND_COLORS = [
  '#6366f1', '#ec4899', '#f59e0b', '#10b981',
  '#3b82f6', '#8b5cf6', '#ef4444', '#14b8a6',
  '#f97316', '#84cc16', '#06b6d4', '#a855f7'
];

// --- Brand Routes ---

// Marketplaces present in a stored preset, derived from the brands' byMp
// slices (registry shape, same as buildBrandMetricsForRange's `marketplaces`).
// The preset rebuild never stored the range-level list, so the picker on
// preset-driven pages only ever saw registry actives — UK had live
// Sellerboard sales but no picker entry (Mike, 2026-09-12). Deriving from
// byMp keeps the list in lockstep with the data actually served.
function presetMarketplaces(preset) {
  const MPreg = require('./sync/marketplaces');
  const ids = new Set();
  for (const bm of Object.values(preset?.brands || {})) {
    for (const id of Object.keys(bm?.summary?.byMp || {})) ids.add(id);
  }
  return [...ids].map(id => ({ id, code: MPreg.codeOf(id) || id, currency: MPreg.currencyOf(id), label: MPreg.byId(id)?.label || id }));
}

// Serving guard (2026-12-04): a preset that is missing, a placeholder, or
// covers the wrong dates is built live from the range builder (cached) for
// this response and a rebuild is scheduled — the app never shows $0 for a
// period that has data. If even the live build fails, the preset is served
// as { unavailable: true } so pages say so instead of rendering zeros.
async function servablePresets(pm, keys = null) {
  const { getAllPresetRanges } = require('./sync/amazon');
  const ranges = getAllPresetRanges();
  const out = { ...pm, presets: { ...(pm.presets || {}) } };
  let healed = 0;
  for (const [key, r] of Object.entries(ranges)) {
    if (keys && !keys.includes(key)) continue;
    const p = out.presets[key];
    if (presetStore.presetIsValid(p) && p.startDate === r.startDate && p.endDate === r.endDate) continue;
    healed++;
    try {
      const live = await buildBrandMetricsForRange(r.startDate, r.endDate, key);
      if (live.degraded?.includes('sellerboard')) throw new Error('Sellerboard rows unavailable');
      // Keep the stored preset's listing alerts / titles where it had them.
      const brands = live.brands || {};
      for (const [id, bm] of Object.entries(brands)) {
        const old = p?.brands?.[id];
        if (old?.summary?.alerts && bm.summary) bm.summary.alerts = old.summary.alerts;
      }
      out.presets[key] = { ...(p || {}), ...live, label: r.label, startDate: r.startDate, endDate: r.endDate, brands, servedLive: true };
    } catch (e) {
      console.error(`[Presets] ${key}: stored copy unusable and live build failed — serving unavailable:`, e.message);
      out.presets[key] = { label: r.label, startDate: r.startDate, endDate: r.endDate, brands: {}, unavailable: true };
    }
  }
  if (healed) { console.warn(`[Presets] served ${healed} preset(s) live — scheduling a rebuild`); schedulePresetHeal(); }
  return out;
}
let presetHealTimer = null;
function schedulePresetHeal() {
  if (presetHealTimer) return;
  presetHealTimer = setTimeout(() => { presetHealTimer = null; presetWatchdog('serve-guard').catch(e => console.warn('[PresetWatchdog]', e.message)); }, 15000);
}

app.get('/api/brands', async (req, res) => {
  const { brands } = await loadBrands();
  const presetKey = req.query.preset || 'last7d';
  const pm = await servablePresets(await loadPresetMetrics(), [presetKey]);
  const presetData = pm.presets?.[presetKey]?.brands || {};
  const result = brands.map(b => ({ ...b, metrics: presetData[b.id] || null }));
  const presetMeta = Object.fromEntries(
    Object.entries(pm.presets || {}).map(([k, v]) => [k, { label: v.label, startDate: v.startDate, endDate: v.endDate, marketplaces: presetMarketplaces(v) }])
  );
  res.json({ brands: result, lastSync: pm.lastSync, presets: presetMeta });
});

app.get('/api/brands/:id', async (req, res) => {
  const { brands } = await loadBrands();
  const presetKey = req.query.preset || 'last7d';
  const pm = await servablePresets(await loadPresetMetrics(), [presetKey]);
  const presetData = pm.presets?.[presetKey]?.brands || {};
  const brand = brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  const presetMeta = Object.fromEntries(
    Object.entries(pm.presets || {}).map(([k, v]) => [k, { label: v.label, startDate: v.startDate, endDate: v.endDate, marketplaces: presetMarketplaces(v) }])
  );

  // Inventory snapshot per ASIN — most recent non-null on-hand + inbound from
  // daily_metrics. The PO Builder subtracts BOTH from auto-suggested quantities:
  // don't reorder what's already on the shelf (on-hand) or already in transit
  // (inbound). On-hand and inbound are read independently — a row can have one
  // without the other — so each takes its own newest-non-null value.
  const inboundByAsin = {};
  const onHandByAsin = {};
  if (brand.asins?.length) {
    const todayPst = pstDateStr();
    const since = pstSubtractDays(todayPst, 14); // most recent 2 weeks is enough
    // Paginated + asin tiebreaker: 14 days × N ASINs crosses the 1000-row cap
    // at ~72 ASINs, and date-only ordering shreds page boundaries. A missed
    // row here makes the PO Builder skip the on-hand deduction and over-order.
    for (let off = 0; ; off += 1000) {
      const { data: invRows, error } = await supabase
        .from('daily_metrics')
        .select('asin,inventory_inbound,inventory_on_hand,date')
        .in('asin', brand.asins)
        .gte('date', since)
        .order('date', { ascending: false })
        .order('asin', { ascending: true })
        .range(off, off + 999);
      if (error) { console.warn('[BrandAPI] inventory query failed:', error.message); break; }
      for (const r of (invRows || [])) {
        // First (newest) non-null per ASIN wins; subsequent rows ignored.
        if (inboundByAsin[r.asin] == null && r.inventory_inbound  != null) inboundByAsin[r.asin] = r.inventory_inbound;
        if (onHandByAsin[r.asin]  == null && r.inventory_on_hand  != null) onHandByAsin[r.asin]  = r.inventory_on_hand;
      }
      if (!invRows || invRows.length < 1000) break;
    }
  }

  res.json({
    ...brand,
    metrics: presetData[brand.id] || null,
    lastSync: pm.lastSync,
    presets: presetMeta,
    inboundByAsin,
    onHandByAsin,
  });
});

// Normalized identity for duplicate detection: "Zellie's" / "Zellies " /
// "ZELLIES" are all the same brand. slugify alone let "Zellie's" (zellie-s)
// slip past the exact-id check on 2026-09-10 and mint a lookalike card.
const brandKey = name => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

app.post('/api/brands', async (req, res) => {
  const { name, marketplace } = req.body;
  if (!name) return res.status(400).json({ error: 'Brand name is required' });
  const id = slugify(name);
  try {
    const { result } = await mutateBrands(data => {
      const clash = data.brands.find(b => b.id === id || brandKey(b.name) === brandKey(name));
      if (clash) return { clash };
      const color = BRAND_COLORS[data.brands.length % BRAND_COLORS.length];
      const newBrand = { id, name, marketplace: marketplace || 'CA', color, asins: [], createdAt: new Date().toISOString().split('T')[0] };
      data.brands.push(newBrand);
      return { newBrand };
    }, { tag: 'brand-create' });
    if (result.clash) {
      return res.status(409).json({ error: `A brand with that name already exists ('${result.clash.name}', id ${result.clash.id}) — map ASINs to it instead of creating a duplicate` });
    }
    res.json(result.newBrand);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/brands/:id', async (req, res) => {
  try {
    const { result } = await mutateBrands(data => {
      const brand = data.brands.find(b => b.id === req.params.id);
      if (!brand) return { missing: true };
      const { name, marketplace, color } = req.body;
      if (name) brand.name = name;
      if (marketplace) brand.marketplace = marketplace;
      if (color) brand.color = color;
      return { brand };
    }, { tag: 'brand-update' });
    if (result.missing) return res.status(404).json({ error: 'Brand not found' });
    res.json(result.brand);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/brands/:id', async (req, res) => {
  try {
    const { result } = await mutateBrands(data => {
      const idx = data.brands.findIndex(b => b.id === req.params.id);
      if (idx === -1) return { missing: true };
      const removed = data.brands.splice(idx, 1)[0];
      return { removed: { id: removed.id, name: removed.name, asins: (removed.asins || []).length } };
    }, { tag: 'brand-delete' });
    if (result.missing) return res.status(404).json({ error: 'Brand not found (already deleted?)' });
    console.log(`[BrandDelete] removed ${result.removed.id} ('${result.removed.name}', ${result.removed.asins} ASINs)`);
    res.json({ success: true, removed: result.removed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// When an ASIN gets mapped to a brand, its unknown-brand metric history follows.
// Attribution is stamped at sync time, so sales from before the mapping sit
// under unknown-brand forever without this (how $9.8k of Zellies revenue went
// missing — found 2026-08-06). Deliberately scoped to unknown-brand/NULL rows
// only: moving an ASIN between two real brands must NOT rewrite history — the
// old brand really did earn that revenue while it owned the ASIN.
async function reattributeUnknownHistory(asins, toBrandId, tag) {
  if (toBrandId === 'unknown-brand') return 0;
  let moved = 0;
  for (const raw of asins) {
    const asin = String(raw).trim().toUpperCase();
    for (const table of ['daily_metrics', 'daily_metrics_mp']) {
      try {
        const { data, error } = await supabase.from(table)
          .update({ brand_id: toBrandId })
          .eq('asin', asin)
          .or('brand_id.eq.unknown-brand,brand_id.is.null')
          .select('date');
        if (error) console.warn(`[Reattribute] ${tag} ${table} ${asin}:`, error.message);
        else moved += (data || []).length;
      } catch (e) { console.warn(`[Reattribute] ${tag} ${table} ${asin}:`, e.message); }
    }
  }
  if (moved) console.log(`[Reattribute] ${tag}: ${moved} row(s) moved to ${toBrandId}`);
  return moved;
}

app.post('/api/brands/:id/asins', async (req, res) => {
  const { asin } = req.body;
  if (!asin || typeof asin !== 'string' || !/^[A-Z0-9]{10}$/.test(asin.trim().toUpperCase())) {
    return res.status(400).json({ error: 'Invalid ASIN format (must be 10 alphanumeric characters)' });
  }

  const normalized = asin.trim().toUpperCase();
  try {
    const { result } = await mutateBrands(data => {
      const brand = data.brands.find(b => b.id === req.params.id);
      if (!brand) return { missing: true };
      const conflict = data.brands.find(b => b.id !== req.params.id && b.asins.includes(normalized));
      if (conflict) return { conflict: conflict.name };
      if (!brand.asins.includes(normalized)) brand.asins.push(normalized);
      return { brand };
    }, { tag: 'add-asin' });
    if (result.missing) return res.status(404).json({ error: 'Brand not found' });
    if (result.conflict) return res.status(409).json({ error: `ASIN already assigned to "${result.conflict}"` });
    const movedRows = await reattributeUnknownHistory([normalized], result.brand.id, 'add-asin');
    res.json({ ...result.brand, movedRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/brands/:id/asins/:asin/move', async (req, res) => {
  const { toBrandId } = req.body;
  if (!toBrandId) return res.status(400).json({ error: 'toBrandId required' });

  const asin = req.params.asin.toUpperCase();
  try {
    const { result } = await mutateBrands(data => {
      const fromBrand = data.brands.find(b => b.id === req.params.id);
      const toBrand = data.brands.find(b => b.id === toBrandId);
      if (!fromBrand) return { error: 'Source brand not found' };
      if (!toBrand) return { error: 'Destination brand not found' };
      fromBrand.asins = fromBrand.asins.filter(a => a !== asin);
      if (!toBrand.asins.includes(asin)) toBrand.asins.push(asin);
      return { fromBrand, toBrand };
    }, { tag: 'move-asin' });
    if (result.error) return res.status(404).json({ error: result.error });
    const movedRows = await reattributeUnknownHistory([asin], result.toBrand.id, 'move-asin');
    res.json({ success: true, from: result.fromBrand, to: result.toBrand, movedRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/brands/:id/asins/bulk-move', async (req, res) => {
  const { asins, toBrandId } = req.body;
  if (!Array.isArray(asins) || !toBrandId) return res.status(400).json({ error: 'Invalid payload' });

  try {
    const { result } = await mutateBrands(data => {
      const fromBrand = data.brands.find(b => b.id === req.params.id);
      const toBrand = data.brands.find(b => b.id === toBrandId);
      if (!fromBrand) return { error: 'Source brand not found' };
      if (!toBrand) return { error: 'Destination brand not found' };
      for (const asin of asins) {
        const upper = asin.toUpperCase();
        fromBrand.asins = fromBrand.asins.filter(a => a !== upper);
        if (!toBrand.asins.includes(upper)) toBrand.asins.push(upper);
        if (fromBrand.asinTitles?.[upper]) {
          toBrand.asinTitles = toBrand.asinTitles || {};
          toBrand.asinTitles[upper] = fromBrand.asinTitles[upper];
          delete fromBrand.asinTitles[upper];
        }
      }
      return { fromBrand, toBrand };
    }, { tag: 'bulk-move' });
    if (result.error) return res.status(404).json({ error: result.error });
    const movedRows = await reattributeUnknownHistory(asins, result.toBrand.id, 'bulk-move');
    res.json({ success: true, from: result.fromBrand, to: result.toBrand, movedRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/brands/:id/asins/:asin', async (req, res) => {
  try {
    const { result } = await mutateBrands(data => {
      const brand = data.brands.find(b => b.id === req.params.id);
      if (!brand) return { missing: true };
      brand.asins = brand.asins.filter(a => a !== req.params.asin.toUpperCase());
      return { brand };
    }, { tag: 'remove-asin' });
    if (result.missing) return res.status(404).json({ error: 'Brand not found' });
    res.json(result.brand);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT set per-marketplace COGS for an ASIN
app.put('/api/brands/:id/asins/:asin/cogs-marketplace', async (req, res) => {
  const { marketplace, cost } = req.body;
  if (!marketplace || cost == null || isNaN(cost) || cost < 0) return res.status(400).json({ error: 'Invalid input' });

  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });

  brand.cogsPerMarketplace = brand.cogsPerMarketplace || {};
  const asin = req.params.asin.toUpperCase();
  brand.cogsPerMarketplace[asin] = brand.cogsPerMarketplace[asin] || {};
  brand.cogsPerMarketplace[asin][marketplace] = Number(cost);
  await saveBrands(data);
  res.json({ success: true });
});

// DEPRECATED 2026-07-15. This wrote brand.cogs — a single COGS value per ASIN,
// with no marketplace dimension. COGS is per-marketplace (CA in CAD, US in
// USD), so one value can't be right for a brand selling in both.
//
// Every reader already prefers brand.cogsPerMarketplace and treats brand.cogs
// as a fallback (brand.html calls it `legacyCogs`). It's 0/419 account-wide —
// nothing has ever been written through here.
//
// Gone rather than fixed: it was one of two ways to enter COGS, and the wrong
// one. Its only live caller was cogs.html, an orphaned page nothing linked to.
// Leaving it would keep a trap where entering 419 values through the wrong
// screen silently lands them in a deprecated field.
//
// Enter COGS via the Products page (per-marketplace inputs) or the bulk CSV.
// brand.cogs is still READ as a fallback in case legacy data ever appears.
app.put('/api/brands/:id/asins/:asin/cogs', async (req, res) => {
  res.status(410).json({
    error: 'Deprecated: COGS is per-marketplace. Use PUT /api/brands/:id/asins/:asin/cogs-marketplace with { marketplace: "CA"|"US", cost }, the Products page, or the bulk CSV.',
  });
});

// PUT set buy cost (supplier invoice price) for an ASIN
app.put('/api/brands/:id/asins/:asin/buy-cost', async (req, res) => {
  const { cost } = req.body;
  if (cost == null || isNaN(cost) || cost < 0) return res.status(400).json({ error: 'Invalid cost value' });
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.buyCost = brand.buyCost || {};
  brand.buyCost[req.params.asin.toUpperCase()] = Number(cost);
  await saveBrands(data);
  res.json({ success: true });
});

// Per-brand PPC meta — TACOS target (%) and a free-text note, edited inline
// on the PPC page's By Brand table (Mike, 2026-10-25). Operational fields,
// deliberately open like the other per-ASIN inputs.
app.put('/api/brands/:id/ppc-meta', async (req, res) => {
  try {
    const { tacosTarget, note } = req.body || {};
    if (tacosTarget !== undefined && tacosTarget !== null && (isNaN(tacosTarget) || Number(tacosTarget) < 0 || Number(tacosTarget) > 100)) {
      return res.status(400).json({ error: 'tacosTarget must be a percentage 0–100, or null to clear' });
    }
    const { result } = await mutateBrands(data => {
      const brand = data.brands.find(b => b.id === req.params.id);
      if (!brand) return null;
      if (tacosTarget !== undefined) {
        if (tacosTarget === null) delete brand.tacosTarget;
        else brand.tacosTarget = Math.round(Number(tacosTarget) * 100) / 100;
      }
      if (note !== undefined) {
        const n = String(note || '').slice(0, 500);
        if (n) brand.ppcNote = n; else delete brand.ppcNote;
      }
      return { tacosTarget: brand.tacosTarget ?? null, ppcNote: brand.ppcNote ?? '' };
    }, { tag: 'ppc-meta' });
    if (!result) return res.status(404).json({ error: 'Brand not found' });
    res.json({ success: true, ...result });
  } catch (e) {
    console.error('[ppc-meta]', e);
    res.status(500).json({ error: e.message });
  }
});

// PUT set lead time for an ASIN
app.put('/api/brands/:id/asins/:asin/leadtime', async (req, res) => {
  const { days } = req.body;
  if (days == null || isNaN(days) || days < 0) return res.status(400).json({ error: 'Invalid days value' });

  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });

  brand.leadTimes = brand.leadTimes || {};
  brand.leadTimes[req.params.asin.toUpperCase()] = Number(days);
  await saveBrands(data);
  res.json({ success: true });
});

// PUT set UPC for an ASIN
app.put('/api/brands/:id/asins/:asin/upc', async (req, res) => {
  const { upc } = req.body;
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.upcs = brand.upcs || {};
  brand.upcs[req.params.asin.toUpperCase()] = String(upc || '').trim();
  await saveBrands(data);
  res.json({ success: true });
});

// PUT set case pack size for an ASIN
app.put('/api/brands/:id/asins/:asin/casepack', async (req, res) => {
  const { size } = req.body;
  if (size == null || isNaN(size) || size < 1) return res.status(400).json({ error: 'Invalid case pack size' });
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.casePacks = brand.casePacks || {};
  brand.casePacks[req.params.asin.toUpperCase()] = Number(size);
  await saveBrands(data);
  res.json({ success: true });
});

// POST scrape UPCs for all ASINs in a brand (or all brands if no id)
app.post('/api/brands/:id/scrape-upcs', async (req, res) => {
  try {
    const { fetchUpcsForAsins } = require('./sync/amazon');
    const data = await loadBrands();
    const brand = data.brands.find(b => b.id === req.params.id);
    if (!brand) return res.status(404).json({ error: 'Brand not found' });

    // Only scrape ASINs not yet checked (key absence = never checked; "" = checked, not found)
    brand.upcs = brand.upcs || {};
    const missing = brand.asins.filter(a => !(a in brand.upcs));
    if (missing.length === 0) return res.json({ updated: 0, message: 'All ASINs already checked' });

    const upcMap = await fetchUpcsForAsins(missing);
    // Re-load AFTER the slow scrape and merge only UPCs — saving the pre-scrape
    // blob would overwrite any edits made during the minutes it ran.
    const fresh = await loadBrands();
    const freshBrand = fresh.brands.find(b => b.id === req.params.id);
    if (!freshBrand) return res.status(404).json({ error: 'Brand not found' });
    freshBrand.upcs = freshBrand.upcs || {};
    let updated = 0;
    for (const asin of missing) {
      const upc = upcMap[asin];
      if (!(asin in freshBrand.upcs) || !freshBrand.upcs[asin]) freshBrand.upcs[asin] = upc || '';
      if (upc) updated++;
    }
    await saveBrands(fresh);
    res.json({ updated, total: missing.length });
  } catch (err) {
    console.error('[scrape-upcs]', err);
    res.status(500).json({ error: err.message });
  }
});

// POST scrape UPCs for ALL brands
app.post('/api/scrape-upcs', async (req, res) => {
  try {
    const { fetchUpcsForAsins } = require('./sync/amazon');
    const data = await loadBrands();

    // Scrape any ASIN with no UPC yet (missing key OR empty string from a previous failed attempt)
    const toScrape = [];
    for (const brand of data.brands) {
      brand.upcs = brand.upcs || {};
      for (const asin of brand.asins) {
        if (!brand.upcs[asin]) toScrape.push(asin);
      }
    }

    if (toScrape.length === 0) return res.json({ updated: 0, message: 'All ASINs have UPCs already' });

    const uniqueAsins = [...new Set(toScrape)];
    const upcMap = await fetchUpcsForAsins(uniqueAsins);

    // Re-load AFTER the slow scrape and merge only UPCs (lost-update guard).
    const fresh = await loadBrands();
    let updated = 0;
    for (const brand of fresh.brands) {
      brand.upcs = brand.upcs || {};
      for (const asin of brand.asins) {
        if (!brand.upcs[asin]) {
          brand.upcs[asin] = upcMap[asin] || '';
          if (upcMap[asin]) updated++;
        }
      }
    }
    await saveBrands(fresh);
    res.json({ updated, total: uniqueAsins.length });
  } catch (err) {
    console.error('[scrape-upcs-all]', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT set ASIN config (type: single | multipack | bundle)
app.put('/api/brands/:id/asins/:asin/config', async (req, res) => {
  const { type, unitsPerPack, baseProductAsin, components } = req.body;
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.asinConfig = brand.asinConfig || {};
  brand.asinConfig[req.params.asin.toUpperCase()] = {
    type: type || 'single',
    unitsPerPack: unitsPerPack ? Number(unitsPerPack) : null,
    baseProductAsin: baseProductAsin || null,
    components: components || []
  };
  await saveBrands(data);
  res.json({ success: true });
});

// PUT supplier name for an ASIN
app.put('/api/brands/:id/asins/:asin/suppliername', async (req, res) => {
  const { supplierName } = req.body;
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.asinConfig = brand.asinConfig || {};
  const asin = req.params.asin.toUpperCase();
  brand.asinConfig[asin] = brand.asinConfig[asin] || {};
  brand.asinConfig[asin].supplierName = supplierName || '';
  await saveBrands(data);
  res.json({ success: true });
});

// PUT stock number for an ASIN
app.put('/api/brands/:id/asins/:asin/stocknumber', async (req, res) => {
  const { stockNumber } = req.body;
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.asinConfig = brand.asinConfig || {};
  const asin = req.params.asin.toUpperCase();
  brand.asinConfig[asin] = brand.asinConfig[asin] || {};
  brand.asinConfig[asin].stockNumber = stockNumber || '';
  await saveBrands(data);
  res.json({ success: true });
});

// PUT vendor info for a brand
app.put('/api/brands/:id/vendor', async (req, res) => {
  const { name, address, city, phone } = req.body;
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.vendor = { name: name || '', address: address || '', city: city || '', phone: phone || '' };
  await saveBrands(data);
  res.json({ success: true });
});

// PUT reorder buffer days for a brand
app.put('/api/brands/:id/reorder-buffer', async (req, res) => {
  const { days } = req.body;
  if (days == null || isNaN(days) || days < 0) return res.status(400).json({ error: 'Invalid days value' });
  const data = await loadBrands();
  const brand = data.brands.find(b => b.id === req.params.id);
  if (!brand) return res.status(404).json({ error: 'Brand not found' });
  brand.reorderBuffer = Number(days);
  await saveBrands(data);
  res.json({ success: true });
});

// --- PO Settings ---

async function loadPoSettings() {
  const defaults = {
    lastPoNumber: 6065,
    billTo: { name: '2207192 Alberta Ltd.', address: '3620 98 Street NW', city: 'Edmonton, Alberta T6E 6B4', phone: '780-218-7540', email: 'finance@rockymountainco.ca' },
    shipTo: { name: 'RockyMountainCo', address: '3620 98 Street NW', city: 'Edmonton, Alberta T6E 6B4', phone: '780-218-7540', email: 'niklas@rockymountainco.ca' }
  };
  const { data, error } = await supabase.from('po_settings').select('data').eq('id', 'main').maybeSingle();
  // PGRST116 = no rows; otherwise it's a real DB error and we should fail loud
  if (error) throw new Error('po_settings unavailable: ' + error.message);
  if (!data?.data) return defaults;
  return {
    ...defaults,
    ...data.data,
    billTo: { ...defaults.billTo, ...(data.data.billTo || {}) },
    shipTo: { ...defaults.shipTo, ...(data.data.shipTo || {}) },
  };
}

async function savePoSettings(payload) {
  const { error } = await supabase.from('po_settings').upsert({ id: 'main', data: payload, updated_at: new Date().toISOString() });
  if (error) throw error;
}

// ─── Seller Names Cache ────────────────────────────────────────────────────────
// Caches seller IDs → display names so the digest can render "Won by QuickShip" instead
// of "Won by A1LKQ3UQVG7Q72". Populated by scraping Amazon seller profile pages
// (SP-API doesn't return seller display names).
async function loadSellerNames() {
  const { data, error } = await supabase.from('po_settings').select('data').eq('id', 'seller_names').maybeSingle();
  if (error) {
    console.warn('[SellerNames] load error:', error.message);
    return {};
  }
  return data?.data || {};
}

async function saveSellerNames(map) {
  const { error } = await supabase.from('po_settings').upsert({ id: 'seller_names', data: map, updated_at: new Date().toISOString() });
  if (error) throw error;
}

// Seller IDs that need a (re)scrape, grouped by the marketplace CODE whose
// storefront the buy-box reading came from. Each history entry carries the
// marketplace it was captured on (sync/amazon.js enrichListingHealth); older
// entries pre-dating that field fall back to the ASIN's listed marketplace,
// then the brand's first marketplace. Returns { CA: Set, US: Set, ... } with
// only non-empty groups.
function sellerIdsToScrape(brands, sellerNames, { skip = new Set(), ourSellerId = null, refreshMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const MP = require('./sync/marketplaces');
  const idsByMp = {};
  for (const b of brands || []) {
    if (skip.has(b.id)) continue;
    for (const [asin, hist] of Object.entries(b.buyBoxOwnerHistory || {})) {
      for (const h of hist || []) {
        if (!h.sellerId || h.sellerId === ourSellerId) continue;
        const cached = sellerNames[h.sellerId];
        const stale = cached?.scrapedAt && (Date.now() - new Date(cached.scrapedAt).getTime() > refreshMs);
        if (cached && !stale) continue;
        const mp = h.marketplace || MP.codeForAsin(b, asin, 'SellerScrape');
        (idsByMp[mp] = idsByMp[mp] || new Set()).add(h.sellerId);
      }
    }
  }
  return idsByMp;
}

// Brands to exclude from the health digest entirely (still tracked elsewhere in dashboard,
// just not noisy in the daily Slack ping).
const DIGEST_EXCLUDE_BRANDS = new Set(['unknown-brand', 'general-wholesale']);

// Atomic optimistic update of lastPoNumber. Returns true on success, false on conflict
// (someone else changed lastPoNumber between our read and write). The single UPDATE with
// a WHERE on the current value is atomic at the DB level — no two callers can both succeed.
async function tryCommitLastPoNumber(expectedCurrent, newValue) {
  const current = await loadPoSettings();
  const newSettings = { ...current, lastPoNumber: newValue };
  const { data, error } = await supabase
    .from('po_settings')
    .update({ data: newSettings, updated_at: new Date().toISOString() })
    .eq('id', 'main')
    .eq('data->>lastPoNumber', String(expectedCurrent))
    .select();
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}

// Update po_settings WITHOUT ever clobbering lastPoNumber. Any full-blob save
// (settings edit, digest timestamp) that loaded the row before a PO generation
// committed a new number would write the old counter back — and the next PO
// would reuse a number already sent to a supplier. This writes guarded by a
// WHERE on the counter it read; if the counter moved mid-flight, retry fresh.
async function updatePoSettings(mutate, { retries = 3 } = {}) {
  for (let i = 0; i < retries; i++) {
    const current = await loadPoSettings();
    const next = mutate({ ...current });
    next.lastPoNumber = current.lastPoNumber; // counter is owned by tryCommitLastPoNumber only
    const { data, error } = await supabase
      .from('po_settings')
      .update({ data: next, updated_at: new Date().toISOString() })
      .eq('id', 'main')
      .eq('data->>lastPoNumber', String(current.lastPoNumber))
      .select();
    if (error) throw error;
    if (Array.isArray(data) && data.length > 0) return next;
    // 0 rows matched: either the counter moved (retry) or the row doesn't exist yet
    const { data: row } = await supabase.from('po_settings').select('id').eq('id', 'main').maybeSingle();
    if (!row) { await savePoSettings(next); return next; }
  }
  throw new Error('po_settings update kept conflicting with PO number commits — try again');
}

app.get('/api/po/settings', async (req, res) => {
  try {
    res.json(await loadPoSettings());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/po/settings', async (req, res) => {
  // Only billTo / shipTo are editable here. lastPoNumber is managed atomically inside
  // the PO generation routes via tryCommitLastPoNumber — accepting it from a request body
  // would let any caller rewind or skip the counter.
  try {
    const { billTo, shipTo } = req.body || {};
    const settings = await updatePoSettings(s => {
      if (billTo) s.billTo = { ...s.billTo, ...billTo };
      if (shipTo) s.shipTo = { ...s.shipTo, ...shipTo };
      return s;
    });
    res.json(settings);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Purchase Order CRUD ──────────────────────────────────────────────────────

// Caller identity for the PO audit log. Google team sessions carry an email
// (req.teamUser, set by teamAuthGate); Basic Auth is a shared credential with
// no personal identity, so fall back to the frontend-supplied actor header,
// then a generic 'team' label. (req.user was never set by anything — every
// audit entry used to read 'anonymous'.)
function actorFrom(req) {
  // Loopback callers (the claude.ai connector) name themselves via x-rmc-actor.
  if (req.teamUser?.email === 'internal@loopback' && req.headers['x-rmc-actor']) return String(req.headers['x-rmc-actor']).slice(0, 80);
  return req.teamUser?.email || req.headers['x-rmc-actor'] || req.headers['x-rmc-user'] || 'team';
}

// Append an entry to a PO's audit_log JSONB array. Each entry: who, when, what.
// Action: 'create' | 'update' | 'soft_delete' | 'restore' | 'generate_pdf' | 'generate_xlsx' | 'force_save'.
// For 'update', diff is { changedFields: ['status', 'lines', ...] } so we can show what changed in the UI.
async function appendAuditEntry(poId, actor, action, diff = {}) {
  if (!poId) return;
  const { data: row } = await supabase
    .from('purchase_orders')
    .select('audit_log')
    .eq('id', poId)
    .maybeSingle();
  const log = Array.isArray(row?.audit_log) ? row.audit_log : [];
  log.push({ at: new Date().toISOString(), actor, action, ...diff });
  // Cap at 200 entries per PO to keep row size bounded; oldest entries trimmed first.
  const trimmed = log.length > 200 ? log.slice(-200) : log;
  await supabase.from('purchase_orders').update({ audit_log: trimmed }).eq('id', poId);
}

// Rebuild the purchase_order_lines projection for a PO from its data.lines.
// The lines table is a derived read-model for reporting; purchase_orders.data
// stays the source of truth. We delete + reinsert from the in-memory array we
// just persisted, so the projection can never drift from the blob. Strips the
// display-only _-prefixed meta fields, keeping the queryable business fields.
async function syncPoLines(poId, data) {
  if (!poId) return;
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  const { error: delErr } = await supabase.from('purchase_order_lines').delete().eq('po_id', poId);
  if (delErr) throw delErr;
  if (!lines.length) return;
  const toInt = (v) => (v != null && v !== '' ? Math.round(Number(v)) : null);
  const rows = lines.map((ln, i) => ({
    po_id:        poId,
    seq:          i,
    line_type:    ln._type || 'single',
    asin:         ln.asin || null,
    description:  ln.description || null,
    upc:          ln.upc || null,
    stock_number: ln.stockNumber || null,
    unit_price:   Number(ln.price) || 0,
    quantity:     toInt(ln.quantity) || 0,
    case_pack:    toInt(ln.casePack),
    cases:        toInt(ln.cases),
  }));
  const { error: insErr } = await supabase.from('purchase_order_lines').insert(rows);
  if (insErr) throw insErr;
}

// Best-effort wrapper: the projection is secondary to the data blob, so a sync
// failure (e.g. table not yet migrated) must never fail the PO save. The
// projection self-heals on the next save or a backfill re-run.
async function syncPoLinesSafe(poId, data) {
  try { await syncPoLines(poId, data); }
  catch (err) { console.warn(`[POLines] projection sync failed for ${poId}:`, err.message); }
}

// Compare two PO records and return the list of fields that meaningfully changed.
// Used by the update handler to record what an actor edited.
function poDiff(prev, next) {
  const changed = [];
  for (const k of ['po_number', 'brand_id', 'brand_name', 'status']) {
    if ((prev?.[k] ?? null) !== (next?.[k] ?? null)) changed.push(k);
  }
  // data is a JSONB blob — compare serialized
  const prevD = JSON.stringify(prev?.data || {});
  const nextD = JSON.stringify(next?.data || {});
  if (prevD !== nextD) changed.push('data');
  return changed;
}

// All listings exclude soft-deleted rows by default. Pass ?includeDeleted=true to see them.
app.get('/api/pos', async (req, res) => {
  try {
    const includeDeleted = req.query.includeDeleted === 'true';
    const out = [];
    for (let off = 0; ; off += 1000) { // paginated — the saved-PO list truncates past 1000 POs otherwise
      let q = supabase
        .from('purchase_orders')
        .select('id, po_number, brand_id, brand_name, status, created_at, updated_at, deleted_at, deleted_by')
        .order('updated_at', { ascending: false })
        .order('id', { ascending: true })
        .range(off, off + 999);
      if (!includeDeleted) q = q.is('deleted_at', null);
      const { data, error } = await q;
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/pos', async (req, res) => {
  try {
    const { po_number, brand_id, brand_name, status, data } = req.body;
    const poNum = po_number != null && po_number !== '' ? Number(po_number) : null;
    if (poNum != null && (!Number.isFinite(poNum) || poNum < 0)) {
      return res.status(400).json({ error: 'po_number must be a non-negative number' });
    }
    const actor = actorFrom(req);

    // Idempotency guard: if a non-deleted row with the same po_number + brand exists, update it.
    if (poNum != null && brand_id) {
      const { data: existing } = await supabase
        .from('purchase_orders')
        .select('id, po_number, brand_id, brand_name, status, data')
        .eq('po_number', poNum)
        .eq('brand_id', brand_id)
        .is('deleted_at', null)
        .maybeSingle();
      if (existing?.id) {
        const changed = poDiff(existing, { po_number: poNum, brand_id, brand_name, status: status || 'draft', data });
        const { data: updated, error: uerr } = await supabase
          .from('purchase_orders')
          .update({ brand_name, status: status || 'draft', data, updated_at: new Date().toISOString() })
          .eq('id', existing.id)
          .select().single();
        if (uerr) throw uerr;
        await appendAuditEntry(existing.id, actor, 'update', { changedFields: changed });
        await syncPoLinesSafe(existing.id, data);
        return res.json(updated);
      }
    }

    const { data: row, error } = await supabase
      .from('purchase_orders')
      .insert({ po_number: poNum, brand_id, brand_name, status: status || 'draft', data, updated_at: new Date().toISOString() })
      .select().single();
    if (error) throw error;
    await appendAuditEntry(row.id, actor, 'create', { po_number: poNum });
    await syncPoLinesSafe(row.id, data);
    res.json(row);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// NOTE: /api/pos/trash must be declared BEFORE /api/pos/:id since Express
// matches routes in order — otherwise :id matches "trash" literally.
app.get('/api/pos/trash', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('id, po_number, brand_id, brand_name, status, created_at, updated_at, deleted_at, deleted_by')
      .not('deleted_at', 'is', null)
      .order('deleted_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/pos/:id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('purchase_orders').select('*').eq('id', req.params.id).single();
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Lightweight audit history — returns just the audit_log array (newest first),
// avoiding the full PO data blob. Powers the per-PO History modal.
app.get('/api/pos/:id/audit', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('audit_log')
      .eq('id', req.params.id)
      .single();
    if (error) throw error;
    const log = Array.isArray(data?.audit_log) ? data.audit_log : [];
    res.json(log.slice().reverse());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── P3: PO spend reporting ──────────────────────────────────────────────────
// Spend grouped by brand over a date range. Joins the line projection to parent
// POs in app code (low PO volume; avoids an RPC migration). The PO date lives in
// data->>'date'; soft-deleted POs are excluded. Bundle-header rows carry $0 so
// summing extended_cost never double-counts; they're also excluded from units.

// Paginated fetch of non-deleted PO headers — the parent list must page like
// the lines do, or past 1000 POs the spend reports silently drop rows.
async function fetchAllPoHeaders(select, status) {
  const out = [];
  for (let off = 0; ; off += 1000) {
    let pq = supabase.from('purchase_orders').select(select)
      .is('deleted_at', null)
      .order('id', { ascending: true })
      .range(off, off + 999);
    if (status) pq = pq.eq('status', status);
    const { data, error } = await pq;
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// One shared date accessor so both spend endpoints agree: PO's own date, else
// created_at (a PO with no data.date must not vanish from one view only).
const poDateOf = po => po.podate || (po.created_at ? po.created_at.split('T')[0] : null);

app.get('/api/po-report/spend-by-brand', async (req, res) => {
  try {
    const { from, to, status } = req.query;
    const pos = await fetchAllPoHeaders('id, brand_id, brand_name, status, created_at, podate:data->>date', status);

    const inRange = (d) => (!from || (d && d >= from)) && (!to || (d && d <= to));
    const poMeta = new Map();
    for (const po of pos) {
      if (inRange(poDateOf(po))) poMeta.set(po.id, po);
    }

    // Lines for in-range POs — paginate past Supabase's 1000-row cap.
    const lines = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase
        .from('purchase_order_lines')
        .select('po_id, line_type, extended_cost, quantity')
        .range(off, off + 999);
      if (error) throw error;
      lines.push(...data);
      if (data.length < 1000) break;
    }

    const byBrand = new Map();
    for (const ln of lines) {
      const po = poMeta.get(ln.po_id);
      if (!po) continue;
      const key = po.brand_id || 'unknown';
      if (!byBrand.has(key)) byBrand.set(key, { brand_id: po.brand_id, brand_name: po.brand_name || 'Unknown', spend: 0, units: 0, poIds: new Set() });
      const b = byBrand.get(key);
      b.spend += Number(ln.extended_cost || 0);
      if (ln.line_type !== 'bundle-header') b.units += Number(ln.quantity || 0);
      b.poIds.add(ln.po_id);
    }

    const brands = [...byBrand.values()]
      .map(b => ({ brand_id: b.brand_id, brand_name: b.brand_name, spend: b.spend, units: b.units, po_count: b.poIds.size }))
      .sort((a, b) => b.spend - a.spend || b.units - a.units);

    res.json({
      from: from || null, to: to || null, status: status || null,
      brands,
      totals: {
        spend: brands.reduce((s, r) => s + r.spend, 0),
        units: brands.reduce((s, r) => s + r.units, 0),
        po_count: brands.reduce((s, r) => s + r.po_count, 0),
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Generalized PO spend report — same numbers, grouped by brand / month / PO.
// spend-by-brand above stays for back-compat; this is what the toggle uses.
// The three views differ only in the grouping key + label, so one query.
app.get('/api/po-report/spend', async (req, res) => {
  try {
    const { from, to, status } = req.query;
    const groupBy = ['brand', 'month', 'po'].includes(req.query.groupBy) ? req.query.groupBy : 'brand';

    const pos = await fetchAllPoHeaders('id, po_number, brand_id, brand_name, status, created_at, podate:data->>date', status);

    // poDateOf (shared, above): PO's own date, else created_at — a PO with no
    // date still lands in a month bucket rather than vanishing.
    const inRange = (d) => (!from || (d && d >= from)) && (!to || (d && d <= to));
    const poMeta = new Map();
    for (const po of pos) {
      if (inRange(poDateOf(po))) poMeta.set(po.id, po);
    }

    const lines = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase
        .from('purchase_order_lines')
        .select('po_id, line_type, extended_cost, quantity')
        .range(off, off + 999);
      if (error) throw error;
      lines.push(...data);
      if (data.length < 1000) break;
    }

    const fmtMonth = ym => {
      const [y, m] = ym.split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    };
    const keyOf = (po) => {
      if (groupBy === 'month') { const d = poDateOf(po); return d ? d.slice(0, 7) : 'no-date'; }
      if (groupBy === 'po')    return po.id;
      return po.brand_id || 'unknown';
    };
    const labelOf = (po, key) => {
      if (groupBy === 'month') return key === 'no-date' ? 'No date' : fmtMonth(key);
      if (groupBy === 'po')    return `PO #${po.po_number ?? '—'}`;
      return po.brand_name || 'Unknown';
    };
    const subOf = (po) => {
      if (groupBy === 'po')    return `${po.brand_name || 'Unknown'} · ${poDateOf(po) || 'no date'}`;
      return null;
    };

    const groups = new Map();
    for (const ln of lines) {
      const po = poMeta.get(ln.po_id);
      if (!po) continue;
      const key = keyOf(po);
      if (!groups.has(key)) groups.set(key, { key, label: labelOf(po, key), sublabel: subOf(po), spend: 0, units: 0, poIds: new Set() });
      const g = groups.get(key);
      g.spend += Number(ln.extended_cost || 0);
      if (ln.line_type !== 'bundle-header') g.units += Number(ln.quantity || 0);
      g.poIds.add(ln.po_id);
    }

    let rows = [...groups.values()].map(g => ({
      key: g.key, label: g.label, sublabel: g.sublabel, spend: g.spend, units: g.units, po_count: g.poIds.size,
    }));
    // Month reads chronologically (newest first); brand/PO by spend.
    if (groupBy === 'month') rows.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
    else rows.sort((a, b) => b.spend - a.spend || b.units - a.units);

    res.json({
      groupBy, from: from || null, to: to || null, status: status || null,
      groups: rows,
      totals: {
        spend: rows.reduce((s, r) => s + r.spend, 0),
        units: rows.reduce((s, r) => s + r.units, 0),
        po_count: new Set(lines.filter(l => poMeta.has(l.po_id)).map(l => l.po_id)).size,
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/pos/:id', async (req, res) => {
  try {
    const { po_number, brand_id, brand_name, status, data } = req.body;
    const poNum = po_number != null && po_number !== '' ? Number(po_number) : null;
    if (poNum != null && (!Number.isFinite(poNum) || poNum < 0)) {
      return res.status(400).json({ error: 'po_number must be a non-negative number' });
    }
    const actor = actorFrom(req);
    // Pull prior state for diff
    const { data: prev } = await supabase.from('purchase_orders').select('po_number,brand_id,brand_name,status,data').eq('id', req.params.id).maybeSingle();
    const next = { po_number: poNum, brand_id, brand_name, status, data };
    const changed = poDiff(prev, next);

    const { data: row, error } = await supabase
      .from('purchase_orders')
      .update({ po_number: poNum, brand_id, brand_name, status, data, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) throw error;
    if (changed.length) await appendAuditEntry(row.id, actor, 'update', { changedFields: changed });
    await syncPoLinesSafe(row.id, data);
    res.json(row);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Soft-delete: marks deleted_at, preserves row. Recoverable via /api/pos/:id/restore.
app.delete('/api/pos/:id', async (req, res) => {
  try {
    const actor = actorFrom(req);
    const { data: row, error } = await supabase
      .from('purchase_orders')
      .update({ deleted_at: new Date().toISOString(), deleted_by: actor })
      .eq('id', req.params.id)
      .is('deleted_at', null)
      .select().maybeSingle();
    if (error) throw error;
    if (!row) return res.status(404).json({ error: 'PO not found or already deleted' });
    await appendAuditEntry(row.id, actor, 'soft_delete');
    res.json({ success: true, id: row.id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Restore a soft-deleted PO. Admin recovery.
app.post('/api/pos/:id/restore', async (req, res) => {
  try {
    const actor = actorFrom(req);
    const { data: row, error } = await supabase
      .from('purchase_orders')
      .update({ deleted_at: null, deleted_by: null })
      .eq('id', req.params.id)
      .not('deleted_at', 'is', null)
      .select().maybeSingle();
    if (error) throw error;
    if (!row) return res.status(404).json({ error: 'PO not found or not deleted' });
    await appendAuditEntry(row.id, actor, 'restore');
    res.json({ success: true, po: row });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Hard-purge — permanent delete. Only allowed for already-soft-deleted POs.
app.delete('/api/pos/:id/purge', async (req, res) => {
  try {
    const actor = actorFrom(req);
    const { data: existing } = await supabase
      .from('purchase_orders')
      .select('id, deleted_at, po_number, brand_id')
      .eq('id', req.params.id)
      .maybeSingle();
    if (!existing) return res.status(404).json({ error: 'PO not found' });
    if (!existing.deleted_at) return res.status(400).json({ error: 'PO must be soft-deleted before purge' });
    const { error } = await supabase.from('purchase_orders').delete().eq('id', req.params.id);
    if (error) throw error;
    console.log(`[PO] ${actor} purged PO ${existing.po_number} (${existing.brand_id})`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Refresh bundle-component prices from live brand data. Each bundle component's
// `buyCost` (per the brand record) is the source of truth at PO generation time.
// Without this, a bundle generated today and again next month would use the same
// captured price even if the underlying buy cost changed.
//
// Only touches bundle-component lines. Single + multipack rows keep whatever
// price was set on the PO (operator can override manually in the line editor).
function refreshBundleComponentPrices(lines, brands) {
  if (!Array.isArray(lines) || !brands?.length) return lines || [];
  return lines.map(line => {
    if (line._type !== 'bundle-component' || !line.asin) return line;
    const compBrand = brands.find(b => b.asins?.includes(line.asin));
    if (!compBrand) return line;
    const fresh = compBrand.buyCost?.[line.asin] ?? compBrand.cogs?.[line.asin];
    if (fresh == null) return line;
    return { ...line, price: Number(fresh) };
  });
}

// POST generate PO PDF
// Consolidates PO lines for supplier download:
// - Strips bundle-header rows (display only)
// - Merges lines by Stock # → ASIN → description (UPC dropped — too unreliable when stored as scientific notation)
function consolidatePOLines(lines) {
  const supplierLines = (lines || []).filter(l => l._type !== 'bundle-header');
  const groups = new Map();
  let blankCounter = 0;
  for (const line of supplierLines) {
    if (!line.description && !line.asin) continue;
    // Composite key: stockNumber|upc|asin|description. Each part is included so two lines
    // only merge if every key field matches. A blank line (no stock#, no UPC, no ASIN, no
    // description) gets a unique counter so blank rows don't collapse into each other.
    const stockNumber = (line.stockNumber || '').trim();
    const upc = (line.upc || '').trim();
    const asin = (line.asin || '').trim();
    const description = (line.description || '').trim();
    if (!stockNumber && !upc && !asin && !description) continue;
    let key = `${stockNumber}|${upc}|${asin}|${description}`;
    if (!stockNumber && !upc && !asin) key = `${key}|__blank_${blankCounter++}`;
    if (!groups.has(key)) {
      groups.set(key, { ...line, quantity: 0, cases: 0 });
    }
    const g = groups.get(key);
    g.quantity += Number(line.quantity) || 0;
    const cp = Number(g.casePack) || 1;
    g.cases = cp > 0 ? Math.ceil(g.quantity / cp) : 0;
  }
  return [...groups.values()];
}

// Ensure Puppeteer's Chrome is present, installing it at runtime the first
// time if the build didn't. Render only persists the project dir from build
// to runtime and its node_modules cache makes `npm install` skip Puppeteer's
// download, so the browser can be missing at runtime. .puppeteerrc.cjs points
// the cache into the project dir; this installs into it on demand. Memoized
// so concurrent PDF requests share a single install.
let _browserInstallPromise = null;
async function ensureBrowserInstalled() {
  const puppeteer = require('puppeteer');
  const fs = require('fs');
  const explicit = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (explicit && fs.existsSync(explicit)) return explicit;
  let expected;
  try { expected = puppeteer.executablePath(); } catch { expected = null; }
  if (expected && fs.existsSync(expected)) return expected;

  if (!_browserInstallPromise) {
    _browserInstallPromise = new Promise((resolve, reject) => {
      const { exec } = require('child_process');
      console.log('[Puppeteer] Chrome missing — installing at runtime (one-time, ~30-60s)...');
      exec('npx puppeteer browsers install chrome', { cwd: __dirname, timeout: 5 * 60 * 1000 }, (err, stdout) => {
        if (err) { _browserInstallPromise = null; return reject(new Error('Runtime Chrome install failed: ' + err.message)); }
        const line = String(stdout || '').trim().split('\n').pop();
        console.log('[Puppeteer] Chrome installed:', line);
        let p;
        try { p = process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath(); } catch { p = null; }
        resolve(p);
      });
    });
  }
  return _browserInstallPromise;
}

// Shared headless Chrome for all PDF rendering (brand reports + POs).
// Launching Chrome costs several seconds on Render's half-CPU Starter
// instance, so one browser is launched and reused across requests; an idle
// timer closes it 5 minutes after the last render so Chrome's ~100MB RSS
// isn't held around the clock on the 512MB plan. Callers get a fresh page
// per render via withPdfPage and must never close the browser themselves.
let _sharedBrowser = null;        // Promise<Browser> while launching/launched
let _activePdfPages = 0;
let _browserIdleTimer = null;
const BROWSER_IDLE_MS = 5 * 60 * 1000;

async function getSharedBrowser() {
  const puppeteer = require('puppeteer');
  if (_sharedBrowser) {
    try {
      const b = await _sharedBrowser;
      if (b.connected) return b;
    } catch {}
    _sharedBrowser = null;   // crashed or failed launch — relaunch below
  }
  const execPath = await ensureBrowserInstalled();
  _sharedBrowser = puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--renderer-process-limit=2'],
    executablePath: execPath || (process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath()),
  });
  try { return await _sharedBrowser; }
  catch (e) { _sharedBrowser = null; throw e; }
}

// Run fn(page) on the shared browser. Always closes the PAGE (a leaked page
// used to mean a leaked whole Chrome; now it would pin the shared browser's
// memory), then arms the idle shutdown once nothing is rendering.
let _pdfQueue = Promise.resolve();
async function withPdfPage(fn) {
  // Serialize renders: one headless page at a time. Concurrent renders on the
  // 512MB instance OOM-kill the whole process (Render answers 502 for the
  // request that was in flight). Queued requests just wait their turn.
  const run = _pdfQueue.then(() => withPdfPageNow(fn));
  _pdfQueue = run.catch(() => {});
  return run;
}
async function withPdfPageNow(fn) {
  const browser = await getSharedBrowser();
  _activePdfPages++;
  if (_browserIdleTimer) { clearTimeout(_browserIdleTimer); _browserIdleTimer = null; }
  let page;
  try {
    page = await browser.newPage();
    return await fn(page);
  } finally {
    if (page) { try { await page.close(); } catch {} }
    _activePdfPages--;
    if (_activePdfPages <= 0 && !_browserIdleTimer) {
      _browserIdleTimer = setTimeout(async () => {
        _browserIdleTimer = null;
        if (_activePdfPages > 0) return;
        const b = _sharedBrowser; _sharedBrowser = null;
        try { (await b)?.close(); } catch {}
      }, BROWSER_IDLE_MS);
      if (_browserIdleTimer.unref) _browserIdleTimer.unref();
    }
  }
}

// PO documents are priced in the currency of the brand's PRIMARY marketplace
// (first code in brand.marketplace). Registry-driven so a UK brand prints GBP.
function brandPoCurrency(brand) {
  const reg = require('./sync/marketplaces');
  const code = reg.codesForBrand(brand, 'PO')[0] || 'CA';
  return reg.byCode(code)?.currency || 'CAD';
}

async function renderPoPdf({ brand, settings, poNum, lines, status, notes, date, optionalCols }) {
  const poDate = date || pstDateStr(); // PST business day, not server-UTC (POs created evening MT were stamped tomorrow)
    const statusVal = status || 'Working';
    const isSubmitted = statusVal.toLowerCase() === 'submitted';
    const currency = brandPoCurrency(brand);

    const extras = optionalCols || {};
    const colHeaders = ['Item Description', 'UPC'];
    if (extras.stockNumber) colHeaders.push('Stock #');
    colHeaders.push('# of Cases', 'Price');
    if (extras.qtyPerCase)  colHeaders.push('Qty/Case');
    colHeaders.push('Quantity', 'Total');

    let subtotal = 0;
    const validLines = consolidatePOLines(lines).filter(l => l.description || l.asin);
    const lineRows = validLines.map(line => {
      const qty   = Number(line.quantity) || 0;
      const price = Number(line.price)    || 0;
      const total = qty * price;
      subtotal += total;
      const fmt = v => '$' + Number(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      const cells = [
        `<td class="desc">${escapeHtml(line.description || line.asin || '')}</td>`,
        `<td>${escapeHtml(line.upc || '')}</td>`,
        extras.stockNumber ? `<td>${escapeHtml(line.stockNumber || '')}</td>` : '',
        `<td>${line.cases || 0}</td>`,
        `<td>${fmt(price)}</td>`,
        extras.qtyPerCase  ? `<td>${line.casePack || ''}</td>` : '',
        `<td>${qty}</td>`,
        `<td>${fmt(total)}</td>`,
      ].join('');
      return `<tr>${cells}</tr>`;
    }).join('');

    const fmt = v => '$' + Number(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    const logoPath = path.join(__dirname, 'public', 'rmc-logo.png');
    let logoDataUrl = '';
    try {
      const imgBuf = fs.readFileSync(logoPath);
      logoDataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
    } catch (e) {
      console.warn('[PO PDF] Logo not found at', logoPath, '-', e.message);
    }

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Calibri', Arial, sans-serif; font-size: 10pt; color: #1a1a1a; background: white; }
  .page { padding: 28px 32px; }

  /* Header */
  .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; }
  .logo { height: 112px; width: auto; }
  .po-meta { display: flex; align-items: center; gap: 24px; flex: 1; justify-content: flex-end; }
  .po-number-block { display: flex; align-items: baseline; gap: 10px; }
  .po-number-label { font-size: 11pt; font-weight: 700; color: #1a1a1a; }
  .po-number-val { font-size: 16pt; font-weight: 700; color: #1a1a1a; border-bottom: 2px solid #333; padding-bottom: 1px; min-width: 60px; }
  .status-block { display: flex; align-items: center; gap: 8px; }
  .status-label { font-size: 10pt; font-weight: 700; color: #1a1a1a; }
  .status-badge { padding: 3px 14px; border-radius: 3px; font-size: 10pt; font-weight: 700;
    background: ${isSubmitted ? '#70AD47' : '#D9E1F2'}; color: ${isSubmitted ? '#fff' : '#1F3864'}; }
  .date-block { display: flex; align-items: baseline; gap: 8px; }
  .date-label { font-size: 10pt; font-weight: 700; color: #1a1a1a; }
  .date-val { font-size: 10pt; color: #1a1a1a; }

  /* Info grid */
  .info-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 0; border: 1px solid #ccc; margin-bottom: 16px; }
  .info-col { padding: 0; }
  .info-col + .info-col { border-left: 1px solid #ccc; }
  .info-row { display: flex; border-bottom: 1px solid #eee; min-height: 22px; }
  .info-row:last-child { border-bottom: none; }
  .info-lbl { font-size: 8.5pt; font-weight: 700; color: #555; text-align: right; padding: 3px 6px; width: 46%; white-space: nowrap; }
  .info-val { font-size: 9pt; color: #1a1a1a; padding: 3px 6px; flex: 1; }

  /* Table */
  table { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  thead tr { background: #1F3864; color: white; }
  thead th { padding: 6px 8px; font-size: 9.5pt; font-weight: 700; text-align: center; }
  thead th.desc { text-align: left; }
  tbody tr:nth-child(even) { background: #f8f9fb; }
  tbody td { padding: 4px 8px; font-size: 9pt; text-align: center; border-bottom: 1px solid #e8edf3; }
  tbody td.desc { text-align: left; }

  /* Totals */
  .totals { display: flex; justify-content: flex-end; margin-bottom: 16px; }
  .totals-table { width: 260px; border-collapse: collapse; }
  .totals-table td { padding: 4px 10px; font-size: 10pt; }
  .totals-table .lbl { text-align: right; color: #444; }
  .totals-table .val { text-align: right; font-family: 'Courier New', monospace; font-size: 9.5pt; }
  .totals-table .grand { background: #D9E1F2; font-weight: 700; }

  /* Notes */
  .notes-header { background: #1F3864; color: white; font-weight: 700; font-size: 9.5pt; padding: 5px 10px; }
  .notes-body { background: #FCE4D6; min-height: 60px; padding: 8px 10px; font-size: 9.5pt; color: #333; }
</style>
</head>
<body>
<div class="page">

  <!-- Header row -->
  <div class="header">
    ${logoDataUrl ? `<img class="logo" src="${logoDataUrl}">` : '<div style="width:80px"></div>'}
    <div class="po-meta">
      <div class="po-number-block">
        <span class="po-number-label">Purchase Order #:</span>
        <span class="po-number-val">${poNum}</span>
      </div>
      <div class="status-block">
        <span class="status-label">PO Status</span>
        <span class="status-badge">${escapeHtml(statusVal)}</span>
      </div>
      <div class="date-block">
        <span class="date-label">Date:</span>
        <span class="date-val">${escapeHtml(poDate)}</span>
      </div>
    </div>
  </div>

  <!-- Info grid -->
  <div class="info-grid">
    <div class="info-col">
      <div class="info-row"><span class="info-lbl">Name of Vendor:</span><span class="info-val">${escapeHtml(brand.vendor?.name || '')}</span></div>
      <div class="info-row"><span class="info-lbl">Vendor Address:</span><span class="info-val">${escapeHtml(brand.vendor?.address || '')}</span></div>
      <div class="info-row"><span class="info-lbl">City/Province/Postal:</span><span class="info-val">${escapeHtml(brand.vendor?.city || '')}</span></div>
      <div class="info-row"><span class="info-lbl">Vendor Phone:</span><span class="info-val">${escapeHtml(brand.vendor?.phone || '')}</span></div>
      <div class="info-row"><span class="info-lbl">&nbsp;</span><span class="info-val"></span></div>
    </div>
    <div class="info-col">
      <div class="info-row"><span class="info-lbl">Bill To (Name):</span><span class="info-val">${escapeHtml(settings.billTo.name)}</span></div>
      <div class="info-row"><span class="info-lbl">Bill To Address:</span><span class="info-val">${escapeHtml(settings.billTo.address)}</span></div>
      <div class="info-row"><span class="info-lbl">Bill To City/State/Zip:</span><span class="info-val">${escapeHtml(settings.billTo.city)}</span></div>
      <div class="info-row"><span class="info-lbl">Bill To Phone:</span><span class="info-val">${escapeHtml(settings.billTo.phone)}</span></div>
      <div class="info-row"><span class="info-lbl">Bill To Email:</span><span class="info-val">${escapeHtml(settings.billTo.email)}</span></div>
    </div>
    <div class="info-col">
      <div class="info-row"><span class="info-lbl">Ship To (Name):</span><span class="info-val">${escapeHtml(settings.shipTo.name)}</span></div>
      <div class="info-row"><span class="info-lbl">Ship To Address:</span><span class="info-val">${escapeHtml(settings.shipTo.address)}</span></div>
      <div class="info-row"><span class="info-lbl">Ship To City/State/Zip:</span><span class="info-val">${escapeHtml(settings.shipTo.city)}</span></div>
      <div class="info-row"><span class="info-lbl">Ship To Phone:</span><span class="info-val">${escapeHtml(settings.shipTo.phone)}</span></div>
      <div class="info-row"><span class="info-lbl">Ship To Email:</span><span class="info-val">${escapeHtml(settings.shipTo.email)}</span></div>
    </div>
  </div>

  <!-- Line items table -->
  <table>
    <thead>
      <tr>
        <th class="desc">Item Description</th>
        <th>UPC</th>
        ${extras.stockNumber ? '<th>Stock #</th>' : ''}
        <th># of Cases</th>
        <th>Price</th>
        ${extras.qtyPerCase  ? '<th>Qty/Case</th>' : ''}
        <th>Quantity</th>
        <th>Total</th>
      </tr>
    </thead>
    <tbody>${lineRows}</tbody>
  </table>

  <!-- Totals -->
  <div class="totals">
    <table class="totals-table">
      <tr><td class="lbl">Currency</td><td class="val">${currency}</td></tr>
      <tr><td class="lbl">Subtotal</td><td class="val">${fmt(subtotal)}</td></tr>
      <tr><td class="lbl">Tax</td><td class="val">$0.00</td></tr>
      <tr><td class="lbl">Shipping</td><td class="val">$0.00</td></tr>
      <tr class="grand"><td class="lbl">Grand Total</td><td class="val">${fmt(subtotal)}</td></tr>
    </table>
  </div>

  <!-- Notes -->
  <div class="notes-header">Comments / Notes</div>
  <div class="notes-body">${escapeHtml(notes || '')}</div>

</div>
</body>
</html>`;

    return withPdfPage(async (page) => {
      // 'load' is enough — HTML has no external resources (logo is inlined base64).
      await page.setContent(html, { waitUntil: 'load' });
      // Measure actual content height so PDF never clips regardless of item count
      const contentHeight = await page.evaluate(() => document.body.scrollHeight);
      const pdfData = await page.pdf({
        width: '8.5in',
        height: (contentHeight + 40) + 'px',
        printBackground: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' }
      });
      return Buffer.isBuffer(pdfData) ? pdfData : Buffer.from(pdfData);
    });
}

// Force-save the PO record before returning a generated file. Production guarantee:
// any PO that gets emailed to a supplier MUST exist in the database. Caller passes
// existingPoId when updating an existing PO; otherwise we create a new row.
async function forceSavePO({ existingPoId, po_number, brand_id, brand_name, status, data, actor, generatedFormat }) {
  const update = { brand_name, status: status || 'draft', data, updated_at: new Date().toISOString() };
  if (po_number != null) update.po_number = po_number;

  if (existingPoId) {
    const { data: prev } = await supabase.from('purchase_orders').select('po_number,brand_id,brand_name,status,data').eq('id', existingPoId).maybeSingle();
    const changed = poDiff(prev, { po_number, brand_id, brand_name, status, data });
    const { data: row, error } = await supabase
      .from('purchase_orders')
      .update(update)
      .eq('id', existingPoId)
      .select().single();
    if (error) throw error;
    if (changed.length) await appendAuditEntry(row.id, actor, 'update', { changedFields: changed });
    await appendAuditEntry(row.id, actor, generatedFormat === 'pdf' ? 'generate_pdf' : 'generate_xlsx', { po_number });
    await syncPoLinesSafe(row.id, data);
    return row;
  }

  // Look for an existing non-deleted PO with this (po_number, brand_id) to avoid duplicates
  if (po_number != null && brand_id) {
    const { data: existing } = await supabase
      .from('purchase_orders')
      .select('id, po_number, brand_id, brand_name, status, data')
      .eq('po_number', po_number)
      .eq('brand_id', brand_id)
      .is('deleted_at', null)
      .maybeSingle();
    if (existing?.id) {
      const changed = poDiff(existing, { po_number, brand_id, brand_name, status, data });
      const { data: row, error } = await supabase
        .from('purchase_orders').update(update).eq('id', existing.id).select().single();
      if (error) throw error;
      if (changed.length) await appendAuditEntry(row.id, actor, 'update', { changedFields: changed });
      await appendAuditEntry(row.id, actor, generatedFormat === 'pdf' ? 'generate_pdf' : 'generate_xlsx', { po_number });
      await syncPoLinesSafe(row.id, data);
      return row;
    }
  }

  const { data: row, error } = await supabase
    .from('purchase_orders')
    .insert({ po_number, brand_id, brand_name, status: status || 'draft', data, updated_at: new Date().toISOString() })
    .select().single();
  if (error) throw error;
  await appendAuditEntry(row.id, actor, 'create', { po_number, viaForceSave: true });
  await appendAuditEntry(row.id, actor, generatedFormat === 'pdf' ? 'generate_pdf' : 'generate_xlsx', { po_number });
  await syncPoLinesSafe(row.id, data);
  return row;
}

app.post('/api/po/generate-pdf', async (req, res) => {
  try {
    const { brandId, lines: rawLines, status, notes, poNumber, date, optionalCols, existingPoId } = req.body;
    const { brands } = await loadBrands();
    const brand = brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ error: 'Brand not found' });
    // Refresh bundle component prices from live brand data right before render
    const lines = refreshBundleComponentPrices(rawLines, brands);

    for (let attempt = 0; attempt < 5; attempt++) {
      const settings = await loadPoSettings();
      const expected = settings.lastPoNumber;
      const poNum = poNumber || (expected + 1);

      const pdfBuf = await renderPoPdf({ brand, settings, poNum, lines, status, notes, date, optionalCols });

      // Atomically commit the new lastPoNumber. If user provided a custom poNumber, only bump
      // the counter forward (never roll back). Skip the commit if no bump is needed.
      const targetLastPo = poNumber ? Math.max(expected, Number(poNum)) : poNum;
      if (targetLastPo > expected) {
        const committed = await tryCommitLastPoNumber(expected, targetLastPo);
        if (!committed) {
          console.warn(`[PO PDF] PO# ${poNum} conflict on attempt ${attempt + 1}, retrying`);
          continue;
        }
      }

      // FORCE SAVE — every generated PO writes to the database so the supplier copy
      // is always traceable. Failure here doesn't block the download but is logged.
      try {
        const saved = await forceSavePO({
          existingPoId,
          po_number: Number(poNum),
          brand_id:  brand.id,
          brand_name: brand.name,
          status,
          data: { lines, notes, date, optionalCols, poDate: date, poStatus: status, poNumber: poNum },
          actor: actorFrom(req),
          generatedFormat: 'pdf',
        });
        res.setHeader('X-PO-Saved-Id', saved.id);
      } catch (saveErr) {
        console.error('[PO PDF] Force-save failed (file still returned):', saveErr.message);
        res.setHeader('X-PO-Save-Error', saveErr.message);
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', pdfBuf.length);
      res.setHeader('Content-Disposition', `attachment; filename="PO-${poNum}-${brand.name.replace(/[^a-z0-9]/gi, '-')}.pdf"`);
      return res.end(pdfBuf);
    }

    res.status(409).json({ error: 'Could not allocate PO number due to concurrent updates. Please try again.' });
  } catch (err) {
    console.error('[PO PDF] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

async function renderPoExcel({ brand, settings, poNum, lines, status, notes, date, optionalCols }) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Purchase Order');
    const currency = brandPoCurrency(brand);

    // Optional columns config
    const extras = optionalCols || {};

    // Build column header list early so we can calculate lastDataCol
    const colHeaders = ['Item Description', 'UPC'];
    if (extras.stockNumber)    colHeaders.push('Stock #');
    colHeaders.push('# of Cases', 'Price');
    if (extras.qtyPerCase) colHeaders.push('Qty/Case');
    colHeaders.push('Quantity', 'Total');
    const lastDataCol = 2 + colHeaders.length; // data cols start at 3, so last = 2 + count

    // ── Column widths ────────────────────────────────────────────────
    const colDefs = [
      { key: 'a', width: 2 },
      { key: 'b', width: 16 },  // logo column
      { key: 'c', width: 38 },  // Item Description
      { key: 'd', width: 18 },  // UPC
      ...(extras.stockNumber ? [{ key: 'sn', width: 14 }] : []),
      { key: 'e', width: 12 },  // # of Cases
      { key: 'f', width: 14 },  // Price
      ...(extras.qtyPerCase  ? [{ key: 'qc', width: 14 }] : []),
      { key: 'g', width: 12 },  // Quantity
      { key: 'h', width: 16 },  // Total
    ];
    // Info block (rows 5-9) extends to col K(11) — pad so those cells exist
    while (colDefs.length < 11) colDefs.push({ width: 14 });
    ws.columns = colDefs;

    const BLUE   = '1F3864';
    const LBLUE  = 'D9E1F2';
    const GREEN  = '70AD47';
    const WHITE  = 'FFFFFF';
    const SALMON = 'FCE4D6';

    const hdrFont  = { name: 'Calibri', bold: true, color: { argb: 'FF' + WHITE }, size: 10 };
    const bodyFont = { name: 'Calibri', size: 10 };
    const labelFont = { name: 'Calibri', bold: true, size: 9, color: { argb: 'FF555555' } };
    const mono = { name: 'Courier New', size: 9 };

    const money = '"$"#,##0.00';
    const center = { horizontal: 'center', vertical: 'middle' };
    const left   = { horizontal: 'left',   vertical: 'middle' };
    const right  = { horizontal: 'right',  vertical: 'middle' };

    function cell(r, c) { return ws.getCell(r, c); }
    function mergeStyle(r, c1, c2, value, font, fill, alignment, numFmt) {
      ws.mergeCells(r, c1, r, c2);
      const cl = cell(r, c1);
      cl.value = value;
      if (font) cl.font = font;
      if (fill) cl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + fill } };
      if (alignment) cl.alignment = alignment;
      if (numFmt) cl.numFmt = numFmt;
    }

    const totalCols = ws.columns.length;
    const lastCol   = totalCols;

    // ── Logo ─────────────────────────────────────────────────────────
    const logoPath = path.join(__dirname, 'public', 'rmc-logo.png');
    try {
      const logoId = wb.addImage({ filename: logoPath, extension: 'png' });
      ws.addImage(logoId, { tl: { col: 0, row: 0 }, br: { col: 2, row: 5 }, editAs: 'oneCell' });
    } catch (e) {
      console.warn('[PO Excel] Logo not found at', logoPath, '-', e.message);
    }

    // ── Row 1: blank ─────────────────────────────────────────────────
    ws.getRow(1).height = 8;

    // ── Row 2: PO number, status, date ───────────────────────────────
    ws.getRow(2).height = 22;
    mergeStyle(2, 1, 2, null, null, null, null);

    // "Purchase Order #:" label in C only, number in D
    const poLabelCell = cell(2, 3);
    poLabelCell.value = 'Purchase Order #:';
    poLabelCell.font = { name: 'Calibri', bold: true, size: 11 };
    poLabelCell.alignment = left;
    const poNumCell = cell(2, 4);
    poNumCell.value = poNum;
    poNumCell.font = { name: 'Calibri', bold: true, size: 14 };
    poNumCell.alignment = left;
    poNumCell.border = { bottom: { style: 'medium', color: { argb: 'FF333333' } } };

    // "PO Status" label in F(6), colored status value merged G-H(7-8)
    const statusColor = (status || '').toLowerCase() === 'submitted' ? GREEN : LBLUE;
    const statusTextColor = (status || '').toLowerCase() === 'submitted' ? WHITE : '1F3864';
    const poStatusLabel = cell(2, 6);
    poStatusLabel.value = 'PO Status';
    poStatusLabel.font = { name: 'Calibri', bold: true, size: 10 };
    poStatusLabel.alignment = right;
    mergeStyle(2, 7, 8, safeExcelString(status || 'Working'), { name: 'Calibri', bold: true, size: 10, color: { argb: 'FF' + statusTextColor } }, statusColor, center);

    // "Date:" label in I(9), date value in J(10)
    const dateLabelCell = cell(2, 9);
    dateLabelCell.value = 'Date:';
    dateLabelCell.font = { name: 'Calibri', bold: true, size: 10 };
    dateLabelCell.alignment = right;
    const dateValCell = cell(2, 10);
    dateValCell.value = safeExcelString(date || pstDateStr());
    dateValCell.font = { name: 'Calibri', bold: true, size: 10 };
    dateValCell.alignment = left;

    // ── Rows 3-4: blank ──────────────────────────────────────────────
    ws.getRow(3).height = 6;
    ws.getRow(4).height = 6;

    // ── Rows 5-9: Vendor | Bill To | Ship To ─────────────────────────
    const infoRows = [
      ['Name of Vendor:', safeExcelString(brand.vendor?.name || ''), 'Bill To (Name):', safeExcelString(settings.billTo.name), 'Ship To (Name):', safeExcelString(settings.shipTo.name)],
      ['Vendor Address:', safeExcelString(brand.vendor?.address || ''), 'Bill To Address:', safeExcelString(settings.billTo.address), 'Ship To Address:', safeExcelString(settings.shipTo.address)],
      ['Vendor City/Province/Area Code:', safeExcelString(brand.vendor?.city || ''), 'Bill To City/State/Zip:', safeExcelString(settings.billTo.city), 'Ship To City/State/Zip:', safeExcelString(settings.shipTo.city)],
      ['Vendor Phone:', safeExcelString(brand.vendor?.phone || ''), 'Bill To Phone:', safeExcelString(settings.billTo.phone), 'Ship To Phone:', safeExcelString(settings.shipTo.phone)],
      ['', '', 'Bill To Email:', safeExcelString(settings.billTo.email), 'Ship To Email:', safeExcelString(settings.shipTo.email)],
    ];

    // 3-block layout: [labelCol, valStart, valEnd]
    // Block 1: label in C(3), value in D-E(4-5)
    // Block 2: label in F(6), value in G-H(7-8)
    // Block 3: label in I(9), value in J-K(10-11)
    const infoBlocks = [[3, 4, 5], [6, 7, 8], [9, 10, 11]];
    infoRows.forEach((rowData, i) => {
      const r = 5 + i;
      ws.getRow(r).height = 18;
      infoBlocks.forEach(([lc, vs, ve], bi) => {
        const label = rowData[bi * 2];
        const value = rowData[bi * 2 + 1];

        const labelCell = cell(r, lc);
        labelCell.value = label;
        labelCell.font = labelFont;
        labelCell.alignment = right;

        ws.mergeCells(r, vs, r, ve);
        const valCell = cell(r, vs);
        valCell.value = value;
        valCell.font = bodyFont;
        valCell.alignment = left;
      });
    });

    // ── Row 10-11: spacer ────────────────────────────────────────────
    ws.getRow(10).height = 6;
    ws.getRow(11).height = 6;

    // ── Row 12: column headers ────────────────────────────────────────
    const headerRow = 12;
    ws.getRow(headerRow).height = 20;

    // Map header labels to actual column indices (starting at col 3)
    let ci = 3;
    const colMap = {}; // label → col index
    colHeaders.forEach(h => { colMap[h] = ci; ci++; });

    colHeaders.forEach((h, idx) => {
      const c = cell(headerRow, 3 + idx);
      c.value = h;
      c.font = hdrFont;
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + BLUE } };
      c.alignment = center;
      c.border = { bottom: { style: 'thin', color: { argb: 'FFAAAAAA' } } };
    });

    // ── Rows 13+: line items ──────────────────────────────────────────
    let dataRow = headerRow + 1;
    let subtotal = 0;

    for (const line of consolidatePOLines(lines)) {
      if (!line.description && !line.asin) continue;
      ws.getRow(dataRow).height = 16;

      const qty    = Number(line.quantity) || 0;
      const price  = Number(line.price)    || 0;
      const total  = qty * price;
      subtotal += total;

      const setCell = (label, value, fmt) => {
        const c = colMap[label];
        if (!c) return;
        const cl = cell(dataRow, c);
        cl.value = value;
        cl.font = label === 'Item Description' ? bodyFont : mono;
        cl.alignment = ['Item Description'].includes(label) ? left : center;
        if (fmt) cl.numFmt = fmt;
        cl.border = { bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } } };
      };

      setCell('Item Description', safeExcelString(line.description || line.asin));
      setCell('UPC', safeExcelString(line.upc || ''));
      if (extras.stockNumber)    setCell('Stock #',         safeExcelString(line.stockNumber || ''));
      setCell('# of Cases',      line.cases || 0);
      setCell('Price',           price,  money);
      if (extras.qtyPerCase)     setCell('Qty/Case',        line.casePack || '');
      setCell('Quantity',        qty);
      setCell('Total',           total, money);

      dataRow++;
    }

    // ── Spacer ────────────────────────────────────────────────────────
    dataRow++;

    // ── Totals block ──────────────────────────────────────────────────
    // Rows: ['label', value, isMoney]
    const totals = [
      ['Currency', currency, false],
      ['Subtotal', subtotal, true],
      ['Tax', 0, true],
      ['Shipping', 0, true],
      ['Grand Total', subtotal, true],
    ];

    const totalLabelCol = lastDataCol - 1;  // Quantity col = second-to-last data col
    const totalValueCol = lastDataCol;      // Total col = last data col

    totals.forEach(([label, value, isMoney], i) => {
      const r = dataRow + i;
      ws.getRow(r).height = 16;
      const lc = cell(r, totalLabelCol);
      lc.value = label;
      lc.font = { name: 'Calibri', bold: label === 'Grand Total', size: 10 };
      lc.alignment = right;

      const vc = cell(r, totalValueCol);
      vc.value = value;
      vc.font = { name: 'Calibri', bold: label === 'Grand Total', size: 10 };
      if (isMoney) vc.numFmt = money;
      vc.alignment = right;

      if (label === 'Grand Total') {
        lc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + LBLUE } };
        vc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + LBLUE } };
      }
    });

    dataRow += totals.length + 1;

    // ── Comments / Notes ──────────────────────────────────────────────
    ws.getRow(dataRow).height = 18;
    mergeStyle(dataRow, 3, lastDataCol, 'Comments / Notes', hdrFont, BLUE, left);
    dataRow++;
    ws.getRow(dataRow).height = 60;
    mergeStyle(dataRow, 3, lastDataCol, safeExcelString(notes || ''), bodyFont, SALMON, { ...left, wrapText: true });

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
}

app.post('/api/po/generate', async (req, res) => {
  try {
    const { brandId, lines: rawLines, status, notes, poNumber, date, optionalCols, existingPoId } = req.body;
    const { brands } = await loadBrands();
    const brand = brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ error: 'Brand not found' });
    const lines = refreshBundleComponentPrices(rawLines, brands);

    for (let attempt = 0; attempt < 5; attempt++) {
      const settings = await loadPoSettings();
      const expected = settings.lastPoNumber;
      const poNum = poNumber || (expected + 1);

      const xlsxBuf = await renderPoExcel({ brand, settings, poNum, lines, status, notes, date, optionalCols });

      const targetLastPo = poNumber ? Math.max(expected, Number(poNum)) : poNum;
      if (targetLastPo > expected) {
        const committed = await tryCommitLastPoNumber(expected, targetLastPo);
        if (!committed) {
          console.warn(`[PO Excel] PO# ${poNum} conflict on attempt ${attempt + 1}, retrying`);
          continue;
        }
      }

      // FORCE SAVE — every generated PO writes to the database. Same guarantee
      // as the PDF route: no PO can leave the system without a record.
      try {
        const saved = await forceSavePO({
          existingPoId,
          po_number: Number(poNum),
          brand_id:  brand.id,
          brand_name: brand.name,
          status,
          data: { lines, notes, date, optionalCols, poDate: date, poStatus: status, poNumber: poNum },
          actor: actorFrom(req),
          generatedFormat: 'xlsx',
        });
        res.setHeader('X-PO-Saved-Id', saved.id);
      } catch (saveErr) {
        console.error('[PO Excel] Force-save failed (file still returned):', saveErr.message);
        res.setHeader('X-PO-Save-Error', saveErr.message);
      }

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Length', xlsxBuf.length);
      res.setHeader('Content-Disposition', `attachment; filename="PO-${poNum}-${brand.name.replace(/[^a-z0-9]/gi, '-')}.xlsx"`);
      return res.end(xlsxBuf);
    }

    res.status(409).json({ error: 'Could not allocate PO number due to concurrent updates. Please try again.' });
  } catch (err) {
    console.error('[PO Excel] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Cloud drafts — replaces localStorage so drafts work cross-machine ───────
// Keyed by 'new:<brandId>' (fresh draft) or 'po:<poId>' (editing existing).
// One row per key; latest data wins (no concurrent-edit protection — by design).
app.get('/api/po-drafts/:key', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('po_drafts').select('*').eq('key', req.params.key).maybeSingle();
    if (error) throw error;
    res.json(data || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/po-drafts/:key', async (req, res) => {
  try {
    const { brand_id, current_po_id, data } = req.body;
    const row = {
      key: req.params.key,
      brand_id: brand_id || null,
      current_po_id: current_po_id || null,
      data,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase.from('po_drafts').upsert(row, { onConflict: 'key' });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/po-drafts/:key', async (req, res) => {
  try {
    const { error } = await supabase.from('po_drafts').delete().eq('key', req.params.key);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// List all drafts (for "pick up where you left off" UI). Returns newest first.
app.get('/api/po-drafts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('po_drafts').select('key, brand_id, current_po_id, updated_at')
      .order('updated_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- Import Routes ---

app.get('/api/import/preview', async (req, res) => {
  try {
    const { importBrandsFromAmazon } = require('./sync/amazon');
    const grouped = await importBrandsFromAmazon();
    res.json({ success: true, grouped });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/import/all', async (req, res) => {
  try {
    const { importBrandsFromAmazon } = require('./sync/amazon');
    const grouped = await importBrandsFromAmazon();
    const data = await loadBrands();

    const alreadyAssigned = new Set(data.brands.flatMap(b => b.asins));

    for (const [brandName, info] of Object.entries(grouped)) {
      const id = brandName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const newAsins = info.asins.filter(a => !alreadyAssigned.has(a));
      if (newAsins.length === 0) continue;

      const newTitles = Object.fromEntries(newAsins.filter(a => info.titles?.[a]).map(a => [a, info.titles[a]]));
      const existing = data.brands.find(b => b.id === id);
      if (existing) {
        existing.asins = [...new Set([...existing.asins, ...newAsins])];
        existing.asinTitles = { ...(existing.asinTitles || {}), ...newTitles };
      } else {
        const color = BRAND_COLORS[data.brands.length % BRAND_COLORS.length];
        data.brands.push({
          id, name: brandName, marketplace: 'CA', color,
          asins: newAsins, asinTitles: newTitles,
          createdAt: new Date().toISOString().split('T')[0]
        });
      }
    }

    await saveBrands(data);
    res.json({ success: true, brands: data.brands, imported: Object.keys(grouped).length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/import/confirm', async (req, res) => {
  const { brands: incoming } = req.body;
  if (!Array.isArray(incoming)) return res.status(400).json({ error: 'Invalid payload' });

  const data = await loadBrands();

  for (const item of incoming) {
    if (!item || typeof item.name !== 'string' || !item.name.trim() || !Array.isArray(item.asins)) {
      return res.status(400).json({ error: 'Each brand needs a name (string) and asins (array)' });
    }
    const id = item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const existing = data.brands.find(b => b.id === id);

    if (existing) {
      existing.asins = [...new Set([...existing.asins, ...item.asins])];
    } else {
      const color = BRAND_COLORS[data.brands.length % BRAND_COLORS.length];
      data.brands.push({
        id, name: item.name,
        marketplace: item.marketplace || 'CA',
        color, asins: item.asins,
        createdAt: new Date().toISOString().split('T')[0]
      });
    }
  }

  await saveBrands(data);
  res.json({ success: true, brands: data.brands });
});

// --- Sync Routes ---

app.post('/api/sync', (req, res) => {
  const hasCredentials =
    process.env.SP_API_CLIENT_ID &&
    process.env.SP_API_CLIENT_SECRET &&
    process.env.SP_API_REFRESH_TOKEN;

  if (!hasCredentials) {
    return res.status(503).json({ success: false, message: 'SP-API credentials not configured.' });
  }

  if (syncState.status === 'syncing') {
    return res.json({ success: true, status: 'syncing', message: 'Sync already in progress' });
  }

  res.json({ success: true, status: 'started' });
  runFullSync('Sync');
});

app.get('/api/sync/status', (req, res) => {
  // presetRebuild rides along: a sync can report "done" while the rebuild that
  // makes the numbers correct failed, which is exactly how every brand card sat
  // at $0 unnoticed on 2026-07-15.
  //
  // ordersToday: the live poller's heartbeat. On 2026-07-22 the poller froze
  // at 1:45am PST and nobody could see it — today/yesterday quietly served a
  // frozen snapshot all day. A stale updatedAt here is the tell.
  const ot = ordersPoller.getState();
  res.json({
    ...syncState,
    presetRebuild: presetRebuildState,
    presetHealth: presetHealthState,
    ordersToday: { date: ot.date, updatedAt: ot.updatedAt, asinCount: ot.asinCount },
    // Which SP-API credential sets exist (booleans only, never values). EU
    // gates UK traffic (buy box / sessions) — see the EU S&T block in
    // sync/amazon.js.
    spApiRegions: {
      na: !!(process.env.SP_API_REFRESH_TOKEN && process.env.SP_API_CLIENT_ID),
      eu: !!(process.env.SP_API_REFRESH_TOKEN_EU && process.env.SP_API_CLIENT_ID_EU && process.env.SP_API_CLIENT_SECRET_EU),
    },
  });
});

// One-time patch: re-derive preset-level adSpend from brand adSummary already in Supabase
app.post('/api/patch-ad-spend', async (req, res) => {
  try {
    const pm = await loadPresetMetrics();
    let patched = 0;
    for (const [presetKey, preset] of Object.entries(pm.presets || {})) {
      let totalCad = 0, totalUsd = 0;
      for (const bm of Object.values(preset.brands || {})) {
        totalCad += bm.adSummary?.spendCad || 0;
        totalUsd += bm.adSummary?.spendUsd || 0;
      }
      if (totalCad > 0 || totalUsd > 0) {
        preset.financials = preset.financials || {};
        preset.financials.CAD = preset.financials.CAD || {};
        preset.financials.USD = preset.financials.USD || {};
        preset.financials.CAD.adSpend = Math.round(totalCad * 100) / 100;
        preset.financials.USD.adSpend = Math.round(totalUsd * 100) / 100;
        patched++;
        console.log(`[patch-ad-spend] ${presetKey}: CAD=${preset.financials.CAD.adSpend} USD=${preset.financials.USD.adSpend}`);
      }
    }
    await savePresetMetrics(pm);
    res.json({ success: true, patched, message: `Updated adSpend for ${patched} preset(s)` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/fx', async (req, res) => res.json(await fetchFxRate()));

// Marketplace registry for the UI (switcher menus, badges, storefront links).
// Single source of truth: sync/marketplaces.js — a new marketplace activated
// there appears in every registry-driven menu without frontend edits.
app.get('/api/marketplaces', (req, res) => {
  const reg = require('./sync/marketplaces');
  res.json(reg.all().map(m => ({
    id: m.id, code: m.code, label: m.label, flag: m.flag,
    platform: m.platform, currency: m.currency, storefront: m.storefront,
    sellerCentral: m.sellerCentral, active: m.active,
  })));
});

app.get('/api/download/settlement', (req, res) => {
  const filePath = path.join(DATA_DIR, 'settlement-report.txt');
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'No settlement report found. Run the download script first.' });
  res.setHeader('Content-Type', 'text/tab-separated-values');
  res.setHeader('Content-Disposition', 'attachment; filename="settlement-report.tsv"');
  res.sendFile(filePath);
});

app.get('/api/preset-metrics', async (req, res) => {
  const pm = await servablePresets(await loadPresetMetrics());
  // Attach the derived marketplace list per preset (see presetMarketplaces):
  // pages hand these preset objects to the picker as datasets, and without
  // the list a Sellerboard-only marketplace (UK) never surfaced as an option.
  const presets = Object.fromEntries(
    Object.entries(pm.presets || {}).map(([k, v]) => [k, { ...v, marketplaces: presetMarketplaces(v) }])
  );
  res.json({ ...pm, presets });
});

// Per-ASIN posted Amazon fees + refund money for a date range (daily_fees_asin).
// Returns { byAsin: { asin: { feesCad, feesUsd, refundCad, refundUsd } }, days }
// where days = distinct dates with rows (coverage signal — the backfill may not
// have reached the whole range). Refund figures include non-returned commission
// (refund_fees). Missing table / failure → { byAsin: {}, days: 0 }: callers
// attach nulls and the frontend shows — instead of a fee-less fake margin.
async function fetchFeesByAsin(fromDate, toDate) {
  const byAsin = {};
  const days = new Set();
  // Per (asin, marketplace, day) fees — the resolver (sync/metricsResolver)
  // needs day granularity to decide Sellerboard-vs-Amazon per marketplace-day.
  const byAsinMpDate = {};
  try {
    // Ordered paging (unordered .range() shreds across pages under load),
    // wave-parallel via pagedScan.
    await pagedScanByDate(fromDate, toDate,
      (wFrom, wTo, lo, hi) => supabase.from('daily_fees_asin')
        .select('date,asin,mp_id,currency,fees,refund_amount,refund_fees')
        .gte('date', wFrom).lte('date', wTo)
        .order('date', { ascending: true }).order('asin', { ascending: true }).order('mp_id', { ascending: true })
        .range(lo, hi),
      data => {
        for (const r of data) {
          days.add(r.date);
          const a = byAsin[r.asin] || (byAsin[r.asin] = { feesCad: 0, feesUsd: 0, refundCad: 0, refundUsd: 0 });
          const refund = (Number(r.refund_amount) || 0) + (Number(r.refund_fees) || 0);
          if (r.currency === 'CAD')      { a.feesCad += Number(r.fees) || 0; a.refundCad += refund; }
          else if (r.currency === 'USD') { a.feesUsd += Number(r.fees) || 0; a.refundUsd += refund; }
          if (r.mp_id) {
            const k = `${r.asin}|${r.mp_id}|${r.date}`;
            byAsinMpDate[k] = (byAsinMpDate[k] || 0) + (Number(r.fees) || 0);
          }
        }
      },
      { maxRows: 600000, label: 'daily_fees_asin' }
    );
  } catch (e) {
    console.warn('[FeesByAsin] unavailable:', e.message);
    return { byAsin: {}, days: 0, byAsinMpDate: {} };
  }
  for (const a of Object.values(byAsin)) {
    for (const k of Object.keys(a)) a[k] = Math.round(a[k] * 100) / 100;
  }
  return { byAsin, days: days.size, byAsinMpDate };
}

// sellerboard_daily rows for a range — the Sellerboard side of the resolver.
// Returns [] (never throws) so a missing table or a fetch failure degrades to
// Amazon-only numbers, loudly.
async function fetchSellerboardRows(fromDate, toDate) {
  const rows = [];
  try {
    await pagedScanByDate(fromDate, toDate,
      (wFrom, wTo, lo, hi) => supabase.from('sellerboard_daily')
        .select('date,mp_id,asin,sku,units,sales,ad_spend,refunds,refund_amount,amazon_fees,net_profit,promo_value,product_costs,sessions,sellable_returns_pct')
        .gte('date', wFrom).lte('date', wTo)
        .order('date', { ascending: true }).order('mp_id', { ascending: true }).order('sku', { ascending: true })
        .range(lo, hi),
      data => { rows.push(...data); },
      { maxRows: 300000, label: 'sellerboard_daily' }
    );
  } catch (e) {
    console.warn('[Sellerboard] rows unavailable for resolver — Amazon-only numbers:', e.message);
    // Flag the failure so a degraded build is never cached or baked into
    // presets (2026-12-03: a schema-cache reload blip served Amazon-only
    // money app-wide from the 30-min range cache).
    const out = [];
    Object.defineProperty(out, 'failed', { value: true });
    return out;
  }
  return rows;
}

// Attach per-ASIN fee fields to a sku object. FULL range coverage is required:
// with the old any-coverage check, a 31-day window backed by only a few days
// of daily_fees_asin rows charged the whole window's revenue a fraction of its
// fees — a real-looking, inflated margin. Full coverage → an ASIN with no row
// genuinely posted $0 (posted-date semantics). Partial/none → nulls, and the
// frontend renders — plus the ⚠ coverage warning.
const FEES_ASIN_EPOCH = '2025-12-31'; // earliest backfilled daily_fees_asin day
function attachSkuFees(sku, feesData, asin, fromDate, toDate) {
  const effFrom = fromDate && fromDate > FEES_ASIN_EPOCH ? fromDate : FEES_ASIN_EPOCH;
  const expected = toDate && toDate >= effFrom
    ? Math.round((new Date(toDate) - new Date(effFrom)) / 864e5) + 1
    : 0;
  const covered = expected > 0 && feesData.days >= expected;
  const fa = feesData.byAsin[asin];
  // An ASIN that SOLD in a covered window but has no posted fee rows has
  // fees that haven't posted yet (Amazon lags a day or two), not $0. Zero-
  // filling understated the Yesterday card's fees by ~95% (2026-11-26);
  // null flows downstream as "unpriced"/"~" instead of fake profit.
  const feesKnown = covered && !(!fa && (sku.units || 0) > 0);
  sku.feesCad         = feesKnown ? (fa?.feesCad   || 0) : null;
  sku.feesUsd         = feesKnown ? (fa?.feesUsd   || 0) : null;
  sku.refundPostedCad = covered ? (fa?.refundCad || 0) : null;
  sku.refundPostedUsd = covered ? (fa?.refundUsd || 0) : null;
}

// Yesterday data — sourced from daily_metrics (Supabase). Persistent across restarts.
// Sync writes daily_metrics 3x/day (6/9/12 UTC crons). For listing-health alerts and
// title/image fallbacks, we still consult the S&T preset cache.
// Yesterday rides the same Sellerboard-first range build as every other
// period (Mike, 2026-11-26: the Yesterday card showed $152 of Amazon fees
// against $3.2k of itemized Sellerboard fees — Amazon had posted fees for 44
// of 93 sold ASINs and the rest were zero-filled, inflating payout and net
// profit). Alerts, titles, images and listing status overlay from the
// yesterday preset exactly as rebuildPresetSummariesFromDaily does. The
// Amazon-only builder stays reachable at /api/metrics/yesterday-legacy.
app.get('/api/metrics/yesterday', async (req, res) => {
  const yest = pstSubtractDays(pstDateStr(), 1);
  try {
    const [built, pm] = await Promise.all([buildBrandMetricsForRange(yest, yest, 'yesterday'), loadPresetMetrics()]);
    const old = pm.presets?.yesterday?.brands || {};
    for (const [brandId, bm] of Object.entries(built.brands || {})) {
      const ob = old[brandId];
      if (!ob) continue;
      bm.summary = bm.summary || {};
      bm.summary.alerts = ob.summary?.alerts || bm.summary.alerts || {};
      const oldSku = Object.fromEntries((ob.skus || []).map(x => [x.asin, x]));
      for (const sku of (bm.skus || [])) {
        const o = oldSku[sku.asin];
        if (!o) continue;
        sku.title     = sku.title     || o.title     || '';
        sku.imageUrl  = sku.imageUrl  || o.imageUrl  || null;
        sku.status    = o.status      || sku.status  || 'active';
        sku.sellerSku = sku.sellerSku || o.sellerSku || '';
      }
    }
    res.json({ date: yest, updatedAt: new Date().toISOString(), label: 'Yesterday', startDate: yest, endDate: yest, ...built });
  } catch (err) {
    console.error('[YesterdayAPI] range build failed:', err.message);
    res.status(500).json({ error: 'Failed to load yesterday data' });
  }
});

app.get('/api/metrics/yesterday-legacy', async (req, res) => {
  const yest = pstSubtractDays(pstDateStr(), 1);
  const { brands } = await loadBrands();
  const pm = await loadPresetMetrics();
  const fx = await fetchFxRate();
  const stPreset = pm.presets?.yesterday || {};
  const feesData = await fetchFeesByAsin(yest, yest);

  // Paginate the day scan: one row per ASIN per day — past 1000 tracked ASINs
  // an unpaginated select would silently truncate three aggregations at once.
  const rows = [];
  try {
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase
        .from('daily_metrics')
        .select(DM_RANGE_COLS)
        .eq('date', yest)
        .order('asin', { ascending: true })
        .range(off, off + 999);
      if (error) throw new Error(error.message);
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
  } catch (err) {
    console.error('[YesterdayAPI] daily_metrics query failed:', err.message);
    return res.status(500).json({ error: 'Failed to load yesterday data' });
  }

  // Index by ASIN for O(1) lookup
  const dmByAsin = {};
  for (const r of (rows || [])) dmByAsin[r.asin] = r;

  // Find any preset that has imageUrl/title for an ASIN (last30d is most populated)
  function lookupSkuMeta(brandId, asin) {
    for (const key of ['last30d', 'last7d', 'lastMonth', 'mtd']) {
      const sku = (pm.presets?.[key]?.brands?.[brandId]?.skus || []).find(s => s.asin === asin);
      if (sku && (sku.title || sku.imageUrl)) return sku;
    }
    return {};
  }

  const byBrand = {};
  for (const brand of brands) {
    const stBrand   = stPreset.brands?.[brand.id] || {};
    const stSummary = stBrand.summary || {};
    let units = 0, unitsCa = 0, unitsUs = 0, revCad = 0, revUsd = 0, sessions = 0;
    let spendCad = 0, spendUsd = 0, attrSalesCad = 0, attrSalesUsd = 0;
    let adClicks = 0, adImpressions = 0, adOrders = 0;
    const buyBoxSamples = [];
    const skus = [];

    for (const asin of (brand.asins || [])) {
      const dm   = dmByAsin[asin];
      const meta = lookupSkuMeta(brand.id, asin);

      const u    = dm?.units        || 0;
      const ca   = dm?.units_ca     || 0;
      const us   = dm?.units_us     || 0;
      const rc   = dm?.revenue_cad  || 0;
      const ru   = dm?.revenue_usd  || 0;
      const sess = dm?.sessions     || 0;
      const sCad = dm?.spend_cad    || 0;
      const sUsd = dm?.spend_usd    || 0;
      const aCad = (dm?.attributed_sales_7d_cad ?? dm?.attributed_sales_cad) || 0;
      const aUsd = (dm?.attributed_sales_7d_usd ?? dm?.attributed_sales_usd) || 0;
      const bb   = dm?.buy_box_pct;

      units += u; unitsCa += ca; unitsUs += us; revCad += rc; revUsd += ru;
      sessions += sess; spendCad += sCad; spendUsd += sUsd;
      attrSalesCad += aCad; attrSalesUsd += aUsd;
      adClicks += dm?.ad_clicks || 0; adImpressions += dm?.ad_impressions || 0; adOrders += (dm?.ad_orders_7d ?? dm?.ad_orders) || 0;
      if (bb != null && bb > 0) buyBoxSamples.push(bb);

      const spendTotal = sCad + sUsd * fx.usdToCad;
      const attrTotal  = aCad + aUsd * fx.usdToCad;

      const skuRow = {
        asin,
        units: u,
        // Frontend (COGS calc) reads unitsCad/unitsUsd; keep both naming styles for safety.
        unitsCa: ca, unitsUs: us, unitsCad: ca, unitsUsd: us,
        revenueCad:         Math.round(rc * 100) / 100,
        revenueUsd:         Math.round(ru * 100) / 100,
        sessions:           sess || null,
        pageViews:          dm?.page_views || null,
        buyBox:             bb,
        cvr:                (u && sess) ? Math.round(u / sess * 10000) / 100 : null,
        spendCad:           sCad,
        spendUsd:           sUsd,
        attributedSalesCad: aCad,
        attributedSalesUsd: aUsd,
        acos:               (spendTotal > 0 && attrTotal > 0)
                              ? Math.round(spendTotal / attrTotal * 10000) / 100
                              : null,
        title:              meta.title    || brand.asinTitles?.[asin] || '',
        imageUrl:           imagesByAsin[asin] || meta.imageUrl || null,
        inventory:          dm?.inventory_on_hand != null
                              ? { onHand: dm.inventory_on_hand, inbound: dm.inventory_inbound || 0,
                                  reserved: dm.inventory_reserved ?? null, unfulfillable: dm.inventory_unfulfillable ?? null,
                                  reservedBreakdown: reservedBreakdownOf(dm) }
                              : (meta.inventory ?? null),
        marketplaces:       [...(ca > 0 ? ['CA'] : []), ...(us > 0 ? ['US'] : [])],
      };
      attachSkuFees(skuRow, feesData, asin, yest, yest);
      skus.push(skuRow);
    }

    const avgBuyBox = buyBoxSamples.length
      ? Math.round(buyBoxSamples.reduce((a, b) => a + b, 0) / buyBoxSamples.length * 10) / 10
      : null;

    byBrand[brand.id] = {
      summary: {
        units, unitsCa, unitsUs,
        revenueCad: Math.round(revCad * 100) / 100,
        revenueUsd: Math.round(revUsd * 100) / 100,
        sessions:   sessions || null,
        buyBox:     avgBuyBox,
        avgCvr:     (units && sessions) ? Math.round(units / sessions * 10000) / 100 : null,
        adSummary:  (spendCad + spendUsd) > 0 || adClicks > 0 ? (() => {
          // Full shape, matching buildBrandMetricsForRange — the brand page
          // reads acos/roas/clicks/ctr/adCvr and used to blank them all out.
          const totalSpend = spendCad + spendUsd;
          const totalAttr  = attrSalesCad + attrSalesUsd;
          const totalRev   = revCad + revUsd;
          return {
            spendCad:           Math.round(spendCad * 100) / 100,
            spendUsd:           Math.round(spendUsd * 100) / 100,
            attributedSalesCad: Math.round(attrSalesCad * 100) / 100,
            attributedSalesUsd: Math.round(attrSalesUsd * 100) / 100,
            clicks:      adClicks,
            impressions: adImpressions,
            orders:      adOrders,
            acos:  (totalSpend > 0 && totalAttr > 0) ? Math.round(totalSpend / totalAttr * 10000) / 100 : null,
            roas:  totalSpend > 0 ? Math.round(totalAttr / totalSpend * 100) / 100 : null,
            tacos: totalRev > 0   ? Math.round(totalSpend / totalRev * 10000) / 100 : null,
            ctr:   adImpressions > 0 ? Math.round(adClicks / adImpressions * 100000) / 1000 : null,
            cpc:   adClicks > 0   ? Math.round(totalSpend / adClicks * 10000) / 10000 : null,
            adCvr: adClicks > 0   ? Math.round(adOrders / adClicks * 10000) / 100 : null,
          };
        })() : null,
        alerts:     stSummary.alerts ?? {},
      },
      skus,
    };
  }

  // Safety net: roll up any ASINs with daily_metrics rows that aren't mapped to a brand,
  // so unmapped sales still show up in the top-line totals. These should be assigned via
  // the Mapping tab — this bucket just prevents silent revenue loss.
  const mappedAsins = new Set();
  for (const brand of brands) for (const a of (brand.asins || [])) mappedAsins.add(a);

  let uUnits = 0, uCa = 0, uUs = 0, uRevCad = 0, uRevUsd = 0;
  const uSkus = [];
  for (const r of (rows || [])) {
    if (mappedAsins.has(r.asin)) continue;
    if (!r.units && !r.revenue_cad && !r.revenue_usd) continue;
    uUnits  += r.units       || 0;
    uCa     += r.units_ca    || 0;
    uUs     += r.units_us    || 0;
    uRevCad += r.revenue_cad || 0;
    uRevUsd += r.revenue_usd || 0;
    uSkus.push({
      asin:       r.asin,
      units:      r.units || 0,
      unitsCa:    r.units_ca || 0, unitsUs: r.units_us || 0,
      unitsCad:   r.units_ca || 0, unitsUsd: r.units_us || 0,
      revenueCad: Math.round((r.revenue_cad || 0) * 100) / 100,
      revenueUsd: Math.round((r.revenue_usd || 0) * 100) / 100,
      sessions:   r.sessions || null,
      pageViews:  r.page_views || null,
      buyBox:     r.buy_box_pct,
      cvr: null, spendCad: null, spendUsd: null, attributedSalesCad: null, attributedSalesUsd: null, acos: null,
      title: '', imageUrl: imagesByAsin[r.asin] || null,
      inventory: r.inventory_on_hand != null
        ? { onHand: r.inventory_on_hand, inbound: r.inventory_inbound || 0,
            reserved: r.inventory_reserved ?? null, unfulfillable: r.inventory_unfulfillable ?? null,
            reservedBreakdown: reservedBreakdownOf(r) }
        : null,
      marketplaces: [...((r.units_ca||0) > 0 ? ['CA'] : []), ...((r.units_us||0) > 0 ? ['US'] : [])],
    });
  }
  if (uSkus.length > 0) {
    byBrand['unknown-brand'] = {
      summary: {
        units: uUnits, unitsCa: uCa, unitsUs: uUs,
        revenueCad: Math.round(uRevCad * 100) / 100,
        revenueUsd: Math.round(uRevUsd * 100) / 100,
        sessions: null, buyBox: null, avgCvr: null, adSummary: null, alerts: {},
      },
      skus: uSkus,
    };
  }

  // Roll up daily_metrics into the financials block the tile expects.
  // Ad spend + refunds come from daily_metrics (authoritative). amazonFees +
  // serviceFees still passthrough from preset_metrics until financial events
  // get persisted per-day.
  let topSpendCad=0, topSpendUsd=0, topRefundCad=0, topRefundUsd=0, topRefundCount=0;
  for (const r of (rows || [])) {
    topSpendCad    += r.spend_cad           || 0;
    topSpendUsd    += r.spend_usd           || 0;
    topRefundCad   += r.refund_amount_cad   || 0;
    topRefundUsd   += r.refund_amount_usd   || 0;
    topRefundCount += r.refund_count        || 0;
  }
  const ystFinancialsPT = stPreset.financials || {};
  const financialsOut = {
    CAD: {
      adSpend:      Math.round(topSpendCad * 100) / 100,
      refundAmount: Math.round(topRefundCad * 100) / 100,
      amazonFees:   ystFinancialsPT.CAD?.amazonFees  || 0,
      serviceFees:  ystFinancialsPT.CAD?.serviceFees || 0,
      refundFees:   ystFinancialsPT.CAD?.refundFees  || 0,
      breakdown:    ystFinancialsPT.CAD?.breakdown   || {},
    },
    USD: {
      adSpend:      Math.round(topSpendUsd * 100) / 100,
      refundAmount: Math.round(topRefundUsd * 100) / 100,
      amazonFees:   ystFinancialsPT.USD?.amazonFees  || 0,
      serviceFees:  ystFinancialsPT.USD?.serviceFees || 0,
      refundFees:   ystFinancialsPT.USD?.refundFees  || 0,
      breakdown:    ystFinancialsPT.USD?.breakdown   || {},
    },
    refundCount: topRefundCount,
  };

  res.json({
    date:       yest,
    updatedAt:  new Date().toISOString(),
    label:      'Yesterday',
    startDate:  yest,
    endDate:    yest,
    brands:     byBrand,
    financials: financialsOut,
  });
});

// Trailing per-ASIN fee rates for intraday estimation — same philosophy as the
// Pending-order revenue ladder: estimate from known history, then the real
// posted fees replace the estimate within 24-48h (10:00 UTC fees cron).
// Rate = fees ÷ units over the trailing 14 full days (fees/unit is stable for
// FBA: flat fulfillment fee + referral % of a stable price). Fallback for
// ASINs with thin history: account-level fee-% of revenue per currency.
// Cached 10 min — the dashboard polls /api/metrics/today frequently.
let _feeRatesCache = { at: 0, rates: null };
async function getTrailingFeeRates() {
  if (_feeRatesCache.rates && Date.now() - _feeRatesCache.at < 10 * 60 * 1000) return _feeRatesCache.rates;
  const yest = pstSubtractDays(pstDateStr(), 1);
  const from = pstSubtractDays(yest, 13);
  const empty = { perAsin: {}, acctPct: { CAD: 0.22, USD: 0.22 } }; // conservative default if no history
  try {
    const fees = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase.from('daily_fees_asin')
        .select('asin,currency,fees').gte('date', from).lte('date', yest).range(off, off + 999);
      if (error) throw new Error(error.message);
      fees.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    if (!fees.length) return empty;
    const units = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase.from('daily_metrics')
        .select('asin,units_ca,units_us,revenue_cad,revenue_usd').gte('date', from).lte('date', yest).range(off, off + 999);
      if (error) throw new Error(error.message);
      units.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const agg = {}; // asin -> { feesCad, feesUsd, unitsCa, unitsUs }
    let totFeesCad = 0, totFeesUsd = 0, totRevCad = 0, totRevUsd = 0;
    for (const r of fees) {
      const a = agg[r.asin] || (agg[r.asin] = { feesCad: 0, feesUsd: 0, unitsCa: 0, unitsUs: 0 });
      if (r.currency === 'CAD') { a.feesCad += Number(r.fees) || 0; totFeesCad += Number(r.fees) || 0; }
      else if (r.currency === 'USD') { a.feesUsd += Number(r.fees) || 0; totFeesUsd += Number(r.fees) || 0; }
    }
    for (const r of units) {
      const a = agg[r.asin] || (agg[r.asin] = { feesCad: 0, feesUsd: 0, unitsCa: 0, unitsUs: 0 });
      a.unitsCa += r.units_ca || 0; a.unitsUs += r.units_us || 0;
      totRevCad += r.revenue_cad || 0; totRevUsd += r.revenue_usd || 0;
    }
    const perAsin = {};
    for (const [asin, a] of Object.entries(agg)) {
      perAsin[asin] = {
        // Need a few units of history for a trustworthy per-unit rate
        cadPerUnit: a.unitsCa >= 3 && a.feesCad > 0 ? a.feesCad / a.unitsCa : null,
        usdPerUnit: a.unitsUs >= 3 && a.feesUsd > 0 ? a.feesUsd / a.unitsUs : null,
      };
    }
    const rates = {
      perAsin,
      acctPct: {
        CAD: totRevCad > 0 ? totFeesCad / totRevCad : 0.22,
        USD: totRevUsd > 0 ? totFeesUsd / totRevUsd : 0.22,
      },
    };
    _feeRatesCache = { at: Date.now(), rates };
    return rates;
  } catch (e) {
    console.warn('[FeeRates] estimation unavailable:', e.message);
    return empty;
  }
}

// Today data — prefers in-memory orders poller state (most current), falls back to
// daily_metrics (persisted across restarts) when the in-memory state hasn't rebuilt yet.
// Persistence is written after every poll/rebuild via persistOrdersTodayState().
app.get('/api/metrics/today', async (req, res) => {
  const today      = pstDateStr();
  // Estimated view: Pending-order units priced via the estimateDay ladder
  // (listing price -> same-day avg -> trailing avg). Raw state would
  // systematically understate today by whatever hasn't shipped yet.
  const todayState = await ordersPoller.getEstimatedState();
  const { brands } = await loadBrands();

  // Intraday margin inputs: trailing fee rates (estimation) + today's REAL ad
  // spend (the 2-hourly ads cron writes today's spend_cad/spend_usd into
  // daily_metrics — it was just never passed through here).
  async function fetchTodaySpendRows() {
    // Paginated: one row per ASIN today — latent truncation past 1000 ASINs.
    const out = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase.from('daily_metrics')
        .select('asin,spend_cad,spend_usd').eq('date', today)
        .order('asin', { ascending: true }).range(off, off + 999);
      if (error) { console.warn('[TodayAPI] spend query failed:', error.message); break; }
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  const [feeRates, todaySpendRows] = await Promise.all([
    getTrailingFeeRates(),
    fetchTodaySpendRows(),
  ]);
  const spendByAsin = {};
  for (const r of todaySpendRows) spendByAsin[r.asin] = { cad: r.spend_cad || 0, usd: r.spend_usd || 0 };

  // Estimated fees for one sku: per-unit trailing rate, else account fee-% of
  // revenue. Marked feesEstimated so the UI renders ~ and explains itself.
  // Replaced by Amazon-posted reality within 24-48h; refunds excluded intraday.
  const r2c = v => Math.round(v * 100) / 100;
  function attachIntradayEconomics(sku, asin, unitsCa, unitsUs, revCad, revUsd) {
    const pr = feeRates.perAsin[asin] || {};
    sku.feesCad = r2c(unitsCa > 0 ? (pr.cadPerUnit != null ? unitsCa * pr.cadPerUnit : revCad * feeRates.acctPct.CAD) : 0);
    sku.feesUsd = r2c(unitsUs > 0 ? (pr.usdPerUnit != null ? unitsUs * pr.usdPerUnit : revUsd * feeRates.acctPct.USD) : 0);
    sku.feesEstimated = true;
    sku.refundPostedCad = 0;
    sku.refundPostedUsd = 0;
    const sp = spendByAsin[asin];
    sku.spendCad = sp ? r2c(sp.cad) : 0;
    sku.spendUsd = sp ? r2c(sp.usd) : 0;
  }

  // Build ASIN lookup — prefer in-memory if populated, else load from daily_metrics
  let byAsin = {};
  const hasInMemory = todayState.date === today && Object.keys(todayState.byAsin).length > 0;
  if (hasInMemory) {
    byAsin = todayState.byAsin;
  } else {
    for (let off = 0; ; off += 1000) { // paginated — latent truncation past 1000 ASINs
      const { data: rows, error } = await supabase
        .from('daily_metrics')
        .select('asin,units,units_ca,units_us,revenue_cad,revenue_usd')
        .eq('date', today)
        .order('asin', { ascending: true })
        .range(off, off + 999);
      if (error) { console.warn('[TodayAPI] fallback query failed:', error.message); break; }
      for (const r of (rows || [])) {
        byAsin[r.asin] = {
          units:      r.units,
          unitsCa:    r.units_ca,
          unitsUs:    r.units_us,
          revenueCad: r.revenue_cad,
          revenueUsd: r.revenue_usd,
        };
      }
      if (!rows || rows.length < 1000) break;
    }
  }

  const byBrand = {};
  for (const brand of brands) {
    let units = 0, unitsCa = 0, unitsUs = 0, revCad = 0, revUsd = 0;
    const skus = [];
    for (const asin of (brand.asins || [])) {
      const d = byAsin[asin];
      const u = d?.units || 0, ca = d?.unitsCa || 0, us = d?.unitsUs || 0;
      const rc = d?.revenueCad || 0, ru = d?.revenueUsd || 0;
      units += u; unitsCa += ca; unitsUs += us; revCad += rc; revUsd += ru;
      const skuRow = {
        asin,
        units: u,
        unitsCa: ca, unitsUs: us, unitsCad: ca, unitsUsd: us,
        revenueCad: Math.round(rc * 100) / 100,
        revenueUsd: Math.round(ru * 100) / 100,
        // Fields not available intraday — frontend shows —
        sessions: null, pageViews: null, buyBox: null, cvr: null,
        attributedSalesCad: null, attributedSalesUsd: null, acos: null,
        title: brand.asinTitles?.[asin] || '',
        imageUrl: imagesByAsin[asin] || null,
        marketplaces: [...(ca > 0 ? ['CA'] : []), ...(us > 0 ? ['US'] : [])],
        inventory: null,
      };
      attachIntradayEconomics(skuRow, asin, ca, us, rc, ru);
      skus.push(skuRow);
    }
    // Brand-level ad rollup from the per-SKU rows (real intraday spend from the
    // 2-hourly ads cron) — the tiles/brand page read summary.adSummary and used
    // to show $0/— while the table below showed real per-product numbers.
    let bSpendCad = 0, bSpendUsd = 0;
    for (const s of skus) { bSpendCad += s.spendCad || 0; bSpendUsd += s.spendUsd || 0; }
    byBrand[brand.id] = {
      summary: {
        units, unitsCa, unitsUs,
        revenueCad: Math.round(revCad * 100) / 100,
        revenueUsd: Math.round(revUsd * 100) / 100,
        sessions: null, buyBox: null, avgCvr: null,
        adSummary: (bSpendCad + bSpendUsd) > 0 ? {
          spendCad: Math.round(bSpendCad * 100) / 100,
          spendUsd: Math.round(bSpendUsd * 100) / 100,
          attributedSalesCad: null, attributedSalesUsd: null,
          acos: null, roas: null, // attribution lags intraday — never fake it
        } : null,
        alerts: {},
      },
      skus,
    };
  }

  // Safety net: roll up unmapped ASINs (any asin with data not in a brand's asins[]).
  const mappedAsins = new Set();
  for (const b of brands) for (const a of (b.asins || [])) mappedAsins.add(a);
  let uUnits = 0, uCa = 0, uUs = 0, uRevCad = 0, uRevUsd = 0;
  const uSkus = [];
  for (const [asin, d] of Object.entries(byAsin)) {
    if (mappedAsins.has(asin)) continue;
    const u = d?.units || 0, ca = d?.unitsCa || 0, us = d?.unitsUs || 0;
    const rc = d?.revenueCad || 0, ru = d?.revenueUsd || 0;
    if (!u && !rc && !ru) continue;
    uUnits += u; uCa += ca; uUs += us; uRevCad += rc; uRevUsd += ru;
    const uSkuRow = {
      asin, units: u,
      unitsCa: ca, unitsUs: us, unitsCad: ca, unitsUsd: us,
      revenueCad: Math.round(rc * 100) / 100,
      revenueUsd: Math.round(ru * 100) / 100,
      sessions: null, pageViews: null, buyBox: null, cvr: null,
      attributedSalesCad: null, attributedSalesUsd: null, acos: null,
      title: '', imageUrl: imagesByAsin[asin] || null, inventory: null,
      marketplaces: [...(ca > 0 ? ['CA'] : []), ...(us > 0 ? ['US'] : [])],
    };
    attachIntradayEconomics(uSkuRow, asin, ca, us, rc, ru);
    uSkus.push(uSkuRow);
  }
  if (uSkus.length > 0) {
    byBrand['unknown-brand'] = {
      summary: {
        units: uUnits, unitsCa: uCa, unitsUs: uUs,
        revenueCad: Math.round(uRevCad * 100) / 100,
        revenueUsd: Math.round(uRevUsd * 100) / 100,
        sessions: null, buyBox: null, avgCvr: null, adSummary: null, alerts: {},
      },
      skus: uSkus,
    };
  }

  res.json({
    date:      today,
    updatedAt: todayState.updatedAt,
    label:     'Today',
    startDate: today,
    endDate:   today,
    brands:    byBrand,
    // Intraday financials for the dashboard tile: real ad spend + ESTIMATED
    // Amazon fees (trailing per-unit rates; the same numbers the product rows
    // show). Without this block the tile claimed $0 fees/$0 ads while the
    // table below it showed real amounts. Refunds/service fees excluded —
    // they don't post intraday. financialsEstimated tells the UI to render ~.
    financials: (() => {
      let feesCad = 0, feesUsd = 0, adCad = 0, adUsd = 0;
      for (const bm of Object.values(byBrand)) {
        for (const s of bm.skus) {
          feesCad += s.feesCad || 0; feesUsd += s.feesUsd || 0;
          adCad += s.spendCad || 0;  adUsd += s.spendUsd || 0;
        }
      }
      const r2f = v => Math.round(v * 100) / 100;
      const side = (fees, ad) => ({ adSpend: r2f(ad), amazonFees: r2f(fees), serviceFees: 0, refundAmount: 0, refundFees: 0, breakdown: {} });
      return { CAD: side(feesCad, adCad), USD: side(feesUsd, adUsd), refundCount: 0 };
    })(),
    financialsEstimated: true,
    // Present only on the in-memory path: how much of today's revenue is
    // estimated (Pending orders priced by the ladder) vs API-reported.
    estimated: hasInMemory ? (todayState.estimateMeta || null) : null,
  });
});

// Upsert orders-sourced units/revenue for a single day into daily_metrics.
// This is the AUTHORITATIVE write for units/revenue (matches Sellerboard).
// Writes only the units/revenue columns — leaves S&T traffic columns intact.
//
// Callers pass the ESTIMATED byAsin (getEstimatedState / byAsinEstimated from
// computeDayFromOrders) — Pending-order revenue is already priced via the
// estimateDay ladder, so no extrapolation happens here.
// Why the last persist of each day wrote what it did (diagnostics for
// /api/orders/repull — a write that silently returned 0 kept partial days in
// place for a week, audit 2026-12-07).
const persistOutcome = {};   // date → { at, written, reason }
const PERSIST_RETRYABLE = /timeout|schema cache|fetch failed|ECONNRESET|socket|502|503|504/i;
async function withDbRetry(fn, label) {
  for (let attempt = 1; ; attempt++) {
    const res = await fn();
    if (!res.error || attempt >= 4 || !PERSIST_RETRYABLE.test(res.error.message || '')) return res;
    console.warn(`[Orders] ${label}: ${res.error.message} — retry ${attempt}/3`);
    await new Promise(r => setTimeout(r, attempt * 3000));
  }
}
async function persistOrdersDay(date, byAsin, opts = {}) {
  const out = await persistOrdersDayInner(date, byAsin, opts);
  persistOutcome[date] = { at: new Date().toISOString(), ...out };
  return out.written;
}
async function persistOrdersDayInner(date, byAsin, { allowClear = true, force = false } = {}) {
  if (!date || !byAsin || Object.keys(byAsin).length === 0) return { written: 0, reason: 'empty pull' };
  const { brands } = await loadBrands();
  const asinBrand = {};
  for (const b of brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;

  // num(): one NaN anywhere in the payload becomes null on the wire and
  // atomically fails the ENTIRE day's upsert — a whole day of revenue then
  // silently freezes (exactly what happened to 2026-07-22).
  const num = v => (Number.isFinite(v) ? v : 0);
  const rows = Object.entries(byAsin)
    .filter(([, d]) => num(d.units) > 0 || num(d.revenueCad) > 0 || num(d.revenueUsd) > 0)
    .map(([asin, d]) => ({
      asin,
      date,
      brand_id:    asinBrand[asin] || 'unknown-brand',
      units:       num(d.units),
      units_ca:    num(d.unitsCa),
      units_us:    num(d.unitsUs),
      revenue_cad: Math.round(num(d.revenueCad) * 100) / 100,
      revenue_usd: Math.round(num(d.revenueUsd) * 100) / 100,
    }));
  if (rows.length === 0) return { written: 0, reason: 'no rows with units or revenue' };

  // Shrink guard (sync/dayWriteGuard): a partial Orders pull must never
  // overwrite a fuller day — Nov 28 2026 went 406 → 243 CA units this way.
  {
    const existing = [];
    for (let off = 0; ; off += 1000) {
      const { data: ex, error: exErr } = await withDbRetry(() => supabase.from('daily_metrics')
        .select('asin,units').eq('date', date).order('asin', { ascending: true }).range(off, off + 999), `${date} shrink-guard read`);
      if (exErr) { console.warn(`[Orders] ${date}: shrink-guard read failed (${exErr.message}) — not writing`); return { written: 0, reason: `shrink-guard read failed: ${exErr.message}` }; }
      existing.push(...(ex || []));
      if (!ex || ex.length < 1000) break;
    }
    const g = require('./sync/dayWriteGuard').guardDayWrite(existing, rows, { incomplete: !allowClear, force });
    if (!g.ok) {
      console.warn(`[Orders] ${date}: write REFUSED by shrink guard — ${g.reason}. Existing data kept.`);
      return { written: 0, reason: `shrink guard: ${g.reason}` };
    }
    if (g.keptLower) console.warn(`[Orders] ${date}: incomplete pull — kept ${g.keptLower} existing ASIN rows that this pull under-counted`);
    const guarded = g.rows.slice();   // copy BEFORE clearing: g.rows may alias rows (Nov 30–Dec 7 2026 bug)
    rows.length = 0; rows.push(...guarded);
    if (rows.length === 0) return { written: 0, reason: 'guard kept every existing row (incomplete pull)' };
  }

  const { error } = await withDbRetry(() => supabase
    .from('daily_metrics')
    .upsert(rows, { onConflict: 'asin,date' }), `${date} upsert`);
  if (error) {
    // A failed day-write is silent revenue loss on every dashboard view —
    // surface it where someone will actually see it.
    console.warn(`[Orders] persist error for ${date}:`, error.message);
    const { postSlackAlert } = require('./slack/alert');
    await postSlackAlert(
      `:rotating_light: *daily_metrics write failed for ${date}* — revenue for that day is stale until a reconcile succeeds.`,
      error.message
    );
    return { written: 0, reason: `upsert failed: ${error.message}` };
  }

  // Clear orders-owned columns on rows this rebuild no longer produces. An
  // ASIN whose only orders for the day were canceled is ABSENT from byAsin,
  // and an upsert-only write left its stale units/revenue forever — the
  // wide-table twin of the mirror-drift bug (found via trimax +9% vs S&T:
  // canceled single-order days never cleared). Orders-owned columns only;
  // sessions/ads/refunds belong to other syncs.
  //
  // allowClear=false when the rebuild dropped orders to rate limits: absence
  // from an INCOMPLETE rebuild proves nothing, and clearing on it would turn
  // a transient fetch failure into deleted revenue. Upsert-only in that case;
  // the next complete pass (tomorrow's sweep/finalize) does the clearing.
  if (!allowClear) {
    console.warn(`[Orders] ${date}: skipping stale-row clear — rebuild was incomplete`);
  } else try {
    // Compute the stale set in JS and clear in bounded chunks. The old
    // .not('asin','in',(all-kept-asins)) filter rode the query string — past
    // ~8KB of ASINs it would 414/truncate and the clear silently stopped
    // working (stale revenue on canceled-order days, the trimax +9% bug).
    const keptSet = new Set(rows.map(r => r.asin));
    const staleAsins = [];
    for (let off = 0; ; off += 1000) {
      const { data: existing, error: exErr } = await supabase
        .from('daily_metrics')
        .select('asin,units,revenue_cad,revenue_usd')
        .eq('date', date)
        .order('asin', { ascending: true })
        .range(off, off + 999);
      if (exErr) throw exErr;
      for (const r of (existing || [])) {
        if (!keptSet.has(r.asin) && ((r.units || 0) !== 0 || (r.revenue_cad || 0) !== 0 || (r.revenue_usd || 0) !== 0)) {
          staleAsins.push(r.asin);
        }
      }
      if (!existing || existing.length < 1000) break;
    }
    const clearedAsins = [];
    for (let i = 0; i < staleAsins.length; i += 200) {
      const chunk = staleAsins.slice(i, i + 200);
      const { data: cleared, error: clearErr } = await supabase
        .from('daily_metrics')
        .update({ units: 0, units_ca: 0, units_us: 0, revenue_cad: 0, revenue_usd: 0 })
        .eq('date', date)
        .in('asin', chunk)
        .select('asin');
      if (clearErr) { console.warn(`[Orders] stale-row clear failed for ${date}:`, clearErr.message); break; }
      for (const r of (cleared || [])) clearedAsins.push(r.asin);
    }
    if (clearedAsins.length) console.log(`[Orders] ${date}: cleared ${clearedAsins.length} stale row(s) (all orders canceled): ${clearedAsins.join(', ')}`);
  } catch (e) { console.warn(`[Orders] stale-row clear exception for ${date}:`, e.message); }

  const metricsMp = require('./sync/metricsMp');
  await metricsMp.replaceDay(supabase, date, 'orders', metricsMp.ordersRows(date, byAsin, asinBrand), `orders ${date}`);

  return { written: rows.length, reason: 'ok' };
}

// Write the orders poller's current today state into daily_metrics. Lets the today
// endpoint serve persisted data immediately on restart, no waiting for rebuild.
//
// Stale-state guard: if state.date doesn't match the current PST date, the
// in-memory state is left over from a prior day (e.g., resetIfNewDay hasn't
// fired yet during a midnight rollover). Writing it to daily_metrics would
// pin yesterday's running totals to today's row — abort.
async function persistOrdersTodayState() {
  try {
    const st = await ordersPoller.getEstimatedState();
    const today = pstDateStr();
    if (st.date && st.date !== today) {
      console.warn(`[Orders] Skipping persist — state.date=${st.date} but today=${today} (stale state, rollover pending)`);
      return;
    }
    // allowClear only on a COMPLETE state: a rate-limited/truncated rebuild
    // resolving "successfully" with a partial byAsin used to zero today's
    // revenue for every ASIN it failed to re-fetch.
    const n = await persistOrdersDay(st.date, st.byAsin, { allowClear: !st.incomplete });
    if (n > 0) console.log(`[Orders] Persisted ${n} today rows for ${st.date}`);
  } catch (e) {
    console.warn('[Orders] persist exception:', e.message);
  }
}

// Re-pull yesterday in full from the Orders API and persist as the authoritative
// units/revenue for that day. Runs nightly after the PST rollover to capture the
// final orders of the day plus any late status changes the 15-min poller missed.
//
// NO ZERO-STALE. The zero-stale step (zeroing existing rows whose ASIN isn't in
// the new pull) was repeatedly the source of catastrophic wipes when SP-API
// returned partial data. My threshold-based safeguards kept getting bypassed:
//   - Jun 10: incoming=17 ASINs slipped past asin-count threshold
//   - Jun 16: existingCount<50 because previous partial had narrowed it,
//             so threshold never fired
//
// Cosmetic cost of removing it: an ASIN whose orders were all cancelled
// between two finalizes shows stale (non-zero) units for ~24h until the
// next finalize confirms. Trivial vs the wipe risk.
//
// All we do now: bail if empty, otherwise upsert. The "zero" path is gone.
// Per-brand distinct order counts for one day → daily_brand_orders (AOV needs
// them; see sql/daily-brand-orders.sql for why they can't live on daily_metrics).
//
// Non-fatal by design: if the table is missing or the write fails, the caller's
// revenue persistence must still stand. AOV degrades to "—", which the report
// already handles as "no data" rather than inventing a zero.
async function persistBrandOrderCounts(date, orderContrib) {
  try {
    if (!orderContrib) return 0;
    const { brands } = await loadBrands();
    const asinBrand = {};
    for (const b of (brands || [])) for (const a of (b.asins || [])) asinBrand[a] = b.id;

    const counts = ordersPoller.brandOrderCounts(orderContrib, asinBrand);
    const rows = Object.entries(counts).map(([brand_id, c]) => ({
      brand_id, date, ...c, updated_at: new Date().toISOString(),
    }));
    if (!rows.length) return 0;

    const { error } = await supabase.from('daily_brand_orders').upsert(rows, { onConflict: 'brand_id,date' });
    if (error) { console.warn(`[Orders] brand order-counts ${date} not stored:`, error.message); return 0; }
    return rows.length;
  } catch (e) {
    console.warn(`[Orders] brand order-counts ${date} failed:`, e.message);
    return 0;
  }
}

// Re-pull one PST day in full from the Orders API and re-persist it as the
// authoritative units/revenue. Idempotent; refuses to write when the API
// returns nothing (rate limit must not wipe a populated day). Returns true
// on a successful write.
// Admin: re-pull ONE PST day from the Orders API, persist it (shrink guard
// still applies), and return the pull's diagnostics — Amazon errors,
// truncation, units per marketplace — next to Sellerboard's units for the
// same day. Added by the 2026-12-07 audit: Amazon-side days had been landing
// partial since Dec 2 and the reason only existed in Render logs.
// Self-heal (2026-12-07 audit): Sellerboard is the reference. After each
// feed ingest, any of the last 8 completed days where the Amazon-side units
// (daily_metrics, Orders API) sit below 85% of Sellerboard's — per
// marketplace, Sellerboard >= 20 CA / 10 US units — is re-pulled (worst
// first, max 3 per run). Dec 2/3/5 2026 had sat at 0-20% for days: nothing
// re-pulled a day once its rolling day-1/2/7 passes were spent.
async function healAmazonDaysFromSellerboard(tag = 'OrdersHeal') {
  const CA = 'A2EUQ1WTGCTBG2', US = 'ATVPDKIKX0DER';
  const today = pstDateStr();
  const from = pstSubtractDays(today, 8), to = pstSubtractDays(today, 1);
  const amz = {}, sbu = {};
  for (let off = 0; ; off += 1000) {
    const { data, error } = await supabase.from('daily_metrics').select('date,asin,units_ca,units_us')
      .gte('date', from).lte('date', to).order('date').order('asin').range(off, off + 999);
    if (error) throw new Error(`daily_metrics read: ${error.message}`);
    for (const r of data || []) { const d = amz[r.date] || (amz[r.date] = { ca: 0, us: 0 }); d.ca += r.units_ca || 0; d.us += r.units_us || 0; }
    if (!data || data.length < 1000) break;
  }
  for (let off = 0; ; off += 1000) {
    const { data, error } = await supabase.from('sellerboard_daily').select('date,mp_id,sku,units')
      .gte('date', from).lte('date', to).in('mp_id', [CA, US]).order('date').order('mp_id').order('sku').range(off, off + 999);
    if (error) throw new Error(`sellerboard_daily read: ${error.message}`);
    for (const r of data || []) { const d = sbu[r.date] || (sbu[r.date] = { ca: 0, us: 0 }); d[r.mp_id === CA ? 'ca' : 'us'] += r.units || 0; }
    if (!data || data.length < 1000) break;
  }
  const short = [];
  for (const [date, sb] of Object.entries(sbu)) {
    const a = amz[date] || { ca: 0, us: 0 };
    const gapCa = sb.ca >= 20 && a.ca < sb.ca * 0.85 ? 1 - a.ca / sb.ca : 0;
    const gapUs = sb.us >= 10 && a.us < sb.us * 0.85 ? 1 - a.us / sb.us : 0;
    if (gapCa || gapUs) short.push({ date, gap: Math.max(gapCa, gapUs), amazon: a, sellerboard: sb });
  }
  short.sort((x, y) => y.gap - x.gap);
  if (!short.length) { console.log(`[${tag}] Amazon days ${from}..${to} all within 15% of Sellerboard`); return { healed: [], short: [] }; }
  console.warn(`[${tag}] ${short.length} short day(s): ${short.map(s => `${s.date} CA ${s.amazon.ca}/${s.sellerboard.ca} US ${s.amazon.us}/${s.sellerboard.us}`).join('; ')} — re-pulling up to 3`);
  const healed = [];
  for (const s of short.slice(0, 3)) if (await reconcileDayFromOrders(s.date, tag)) healed.push(s.date);
  if (healed.length) rebuildPresetSummariesFromDaily(`${tag}-PresetRebuild`).catch(e => console.warn(`[${tag}] preset rebuild after heal failed:`, e.message));
  return { healed, short };
}

const orderRepullJobs = {};   // date → { state, startedAt, finishedAt, result | error }
app.post('/api/orders/repull', (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  if (orderRepullJobs[date]?.state === 'running') return res.status(409).json({ error: 'already running', job: orderRepullJobs[date] });
  const write = req.query.write !== '0';
  const job = orderRepullJobs[date] = { state: 'running', write, startedAt: new Date().toISOString() };
  // A full day pull takes 5-10 min (Orders API quota) — run it detached and
  // poll GET /api/orders/repull/status?date=.
  serialOrderPull(async () => {
    const r = await ordersPoller.computeDayFromOrders(date);
    const sum = by => Object.values(by || {}).reduce((t, d) => ({ ca: t.ca + (d.unitsCa || 0), us: t.us + (d.unitsUs || 0) }), { ca: 0, us: 0 });
    const { data: sbRows } = await supabase.from('sellerboard_daily').select('mp_id,units').eq('date', date).limit(5000);
    const sbUnits = { ca: 0, us: 0 };
    for (const x of sbRows || []) { if (x.mp_id === 'A2EUQ1WTGCTBG2') sbUnits.ca += x.units || 0; else if (x.mp_id === 'ATVPDKIKX0DER') sbUnits.us += x.units || 0; }
    let written = 0;
    if (write && Object.keys(r.byAsin || {}).length) {
      written = await persistOrdersDay(date, r.byAsinEstimated || r.byAsin, { allowClear: !r.unrecoveredOrders });
      await persistBrandOrderCounts(date, r.orderContrib);
      clearRangeCache();
    }
    return { date, orderCount: r.orderCount, units: sum(r.byAsin), sellerboardUnits: sbUnits, unrecoveredOrders: r.unrecoveredOrders, diagnostics: r.diagnostics, written, persist: persistOutcome[date] || null };
  }).then(result => Object.assign(job, { state: 'done', finishedAt: new Date().toISOString(), result }))
    .catch(e => { console.error('[orders/repull]', e.message); Object.assign(job, { state: 'error', finishedAt: new Date().toISOString(), error: e.message }); });
  res.status(202).json({ started: true, date, write, poll: `/api/orders/repull/status?date=${date}` });
});
app.post('/api/orders/heal', (req, res) => {
  healAmazonDaysFromSellerboard('OrdersHeal-manual')
    .then(r => console.log('[OrdersHeal-manual] done', JSON.stringify(r.healed)))
    .catch(e => console.warn('[OrdersHeal-manual] failed:', e.message));
  res.status(202).json({ started: true, note: 'runs in the background; serialized with other day pulls' });
});
app.get('/api/orders/repull/status', (req, res) => {
  const date = String(req.query.date || '');
  res.json(date ? { ...(orderRepullJobs[date] || { state: 'none' }), lastPersist: persistOutcome[date] || null } : { jobs: orderRepullJobs, lastPersist: persistOutcome });
});

// Day re-pulls run ONE AT A TIME. Each is a full Orders pull (~15 min at
// current volume) and the sync queues day-1, day-2 and day-7 while the
// 15-min poller, the nightly finalize, cancel sweeps and the Sellerboard
// self-heal all want the same small Orders quota. Overlapping pulls were the
// prime suspect for the partial days found by the 2026-12-07 audit.
let orderPullChain = Promise.resolve();
function serialOrderPull(fn) {
  const run = orderPullChain.then(fn);
  orderPullChain = run.catch(() => {});
  return run;
}
function reconcileDayFromOrders(pstDate, tag = 'Reconcile') {
  return serialOrderPull(() => reconcileDayFromOrdersInner(pstDate, tag));
}
async function reconcileDayFromOrdersInner(pstDate, tag = 'Reconcile') {
  try {
    const { byAsin, byAsinEstimated, orderCount, orderContrib, estimateMeta, unrecoveredOrders } =
      await ordersPoller.computeDayFromOrders(pstDate);

    const realEntries = Object.values(byAsin || {}).filter(d =>
      (d.units || 0) > 0 || (d.revenueCad || 0) > 0 || (d.revenueUsd || 0) > 0
    );
    if (realEntries.length === 0) {
      console.warn(`[${tag}] ${pstDate}: Orders API returned no usable rows. NOT writing — preserving prior data.`);
      return false;
    }

    const n = await persistOrdersDay(pstDate, byAsinEstimated || byAsin, { allowClear: !unrecoveredOrders });
    const o = await persistBrandOrderCounts(pstDate, orderContrib);
    const estNote = estimateMeta?.estUnits ? `, ${estimateMeta.estUnits} units still estimated` : '';
    console.log(`[${tag}] ${pstDate}: ${n} ASIN rows written, ${orderCount} orders, ${o} brand order-counts${estNote}`);
    return true;
  } catch (e) {
    console.warn(`[${tag}] ${pstDate} failed:`, e.message);
    return false;
  }
}

async function finalizeYesterdayFromOrders() {
  await reconcileDayFromOrders(pstSubtractDays(pstDateStr(), 1), 'Finalize');
}

// Trigger historical daily_metrics backfill — responds immediately, runs in background
// Manually trigger the daily data-integrity audit + self-improvement loop.
// Findings + Claude review + proposed code improvements all written to
// audit/history/<date>/ on disk. Returns a summary.
app.post('/api/audit/run', async (req, res) => {
  try {
    const { runDailyAudit } = require('./audit');
    const result = await runDailyAudit(supabase);
    res.json({
      ok: true,
      runDir:          result.runDir,
      findings:        result.audit.findings,
      findingsBySev:   result.audit.findingsBySeverity,
      totals:          result.audit.totals,
      agent: {
        skipped: result.agentResult?.skipped ?? true,
        text:    result.agentResult?.text || null,
      },
      improvements: {
        skipped: result.improvements?.skipped ?? true,
        reason:  result.improvements?.reason || null,
        filesReviewed: result.improvements?.filesReviewed || [],
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Image management endpoints ───────────────────────────────────────────────

// Return the full ASIN → imageUrl map. Used by the dashboard to populate
// images independent of which preset is active.
app.get('/api/asins/images', (req, res) => {
  res.json({
    images: imagesByAsin,
    count: Object.keys(imagesByAsin).length,
    lastLoaded: imagesLastLoaded ? new Date(imagesLastLoaded).toISOString() : null,
  });
});

// Manual override — set an image URL for one ASIN. Locks it from automated overwrite.
app.put('/api/asins/:asin/image', async (req, res) => {
  const { asin } = req.params;
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url required in body' });
  try {
    await setImageManual(supabase, asin, url);
    imagesByAsin[asin] = url; // hot-update local cache
    res.json({ ok: true, asin, url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger for catalog API backfill — fetches up to N missing/stale ASINs.
app.post('/api/asins/images/backfill', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  const limit = Math.min(parseInt(req.query.limit || '100', 10), 200);
  res.json({ status: 'started', limit });
  setImmediate(async () => {
    try {
      const { brands } = await loadBrands();
      const result = await backfillMissingImages(supabase, brands, { limit });
      await refreshImagesCache();
      console.log('[Images] Backfill complete:', JSON.stringify(result));
    } catch (e) { console.error('[Images] Backfill error:', e.message); }
  });
});

// One-shot migration — seed asin_images from existing preset_metrics + image-cache.json.
app.post('/api/asins/images/migrate', async (req, res) => {
  try {
    const result = await migrateLegacyImages(supabase);
    await refreshImagesCache();
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Daily ad-spend sync — pulls Amazon Ads with timeUnit:DAILY for a window,
// then upserts spend_cad / spend_usd / attributed_sales_* / ad_clicks /
// ad_impressions / ad_orders per (asin, date) into daily_metrics. Sales/
// refund columns are preserved via Supabase's column-level upsert.
// Persisting clicks/impressions/orders (added 2026-06-30) means reports can
// read them instantly instead of triggering a fresh 1-5 min Ads API bake.
// Amazon Ads rejects any report whose date range exceeds 31 days:
//   "startDate to endDate range (89 days) must not exceed maximum range (31 days)"
// Requesting more fails the whole pull with a 400, which the caller treats as
// non-fatal — so a too-wide backfill silently writes nothing while reporting
// success. That's exactly what happened to two 90-day backfills (2026-07-01 and
// 2026-07-14): both were rejected on the spot and nothing was ever stored.
// Chunk instead, so any window works regardless of size.
const ADS_MAX_RANGE_DAYS = 31;

function adsDateChunks(from, to) {
  const chunks = [];
  let start = from;
  while (start <= to) {
    // -(N) adds days. Stay a day inside the limit; the API counts the span,
    // not inclusive days, so 31 exactly is the edge.
    let end = pstSubtractDays(start, -(ADS_MAX_RANGE_DAYS - 1));
    if (end > to) end = to;
    chunks.push([start, end]);
    start = pstSubtractDays(end, -1);
  }
  return chunks;
}

// In-process lock: the 9:10 30-day run bakes reports serially and can overrun
// the next 2-hourly refresh — two concurrent runs interleaved writes on the
// same rows and the daily_brand_ads delete/insert pairs.
let _adsDailyRunning = false;
async function syncDailyAdSpend({ windowDays = 30, includeToday = true } = {}) {
  if (_adsDailyRunning) {
    console.warn('[AdsDaily] previous run still in progress — skipping this trigger');
    return;
  }
  _adsDailyRunning = true;
  try {
    return await _syncDailyAdSpendInner({ windowDays, includeToday });
  } finally {
    _adsDailyRunning = false;
  }
}

async function _syncDailyAdSpendInner({ windowDays = 30, includeToday = true } = {}) {
  const { pullAdSpendDaily, pullBrandAdsDaily } = require('./sync/ads');
  const today = pstDateStr();
  const endDate = includeToday ? today : pstSubtractDays(today, 1);
  const from    = pstSubtractDays(today, windowDays);

  const chunks = adsDateChunks(from, endDate);
  if (chunks.length > 1) console.log(`[AdsDaily] ${from} → ${endDate} split into ${chunks.length} chunks (Amazon caps ranges at ${ADS_MAX_RANGE_DAYS} days)`);

  const merged = {};
  const brandAds = {};
  const brandAdsWindows = []; // chunks whose SB/SD pull succeeded — safe to clear stale dates in
  for (const [cFrom, cTo] of chunks) {
    console.log(`[AdsDaily] pulling ${cFrom} → ${cTo}...`);
    const part = await pullAdSpendDaily(cFrom, cTo);   // throws on failure — do NOT swallow
    Object.assign(merged, part);
    // SB/SD are secondary — a failure there must not lose the SP write.
    try {
      Object.assign(brandAds, await pullBrandAdsDaily(cFrom, cTo));
      brandAdsWindows.push([cFrom, cTo]);
    } catch (e) { console.warn(`[AdsDaily] SB/SD pull failed for ${cFrom} → ${cTo}:`, e.message); }
  }

  const { brands } = await loadBrands();
  const asinBrand = {};
  for (const b of brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;

  let rowCount = 0;
  const AD_ZEROS = { spend_cad: 0, spend_usd: 0, attributed_sales_cad: 0, attributed_sales_usd: 0,
                     attributed_sales_7d_cad: 0, attributed_sales_7d_usd: 0,
                     ad_clicks: 0, ad_impressions: 0, ad_orders: 0, ad_orders_7d: 0 };
  for (const [date, asins] of Object.entries(merged)) {
    // Existing rows for the date: powers the wide-table stale-ad clear AND
    // brand_id preservation (upserting 'unknown-brand' mid-remap used to
    // clobber the Orders path's correct attribution).
    const existingRows = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase.from('daily_metrics')
        .select('asin,brand_id,spend_cad,spend_usd,ad_clicks,ad_impressions,ad_orders,attributed_sales_cad,attributed_sales_usd')
        .eq('date', date).order('asin', { ascending: true }).range(off, off + 999);
      if (error) { console.warn(`[AdsDaily] ${date} existing-rows read failed:`, error.message); break; }
      existingRows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const existingBrand = {};
    for (const r of existingRows) existingBrand[r.asin] = r.brand_id;

    const rows = Object.entries(asins).map(([asin, d]) => ({
      asin, date,
      brand_id: asinBrand[asin] || existingBrand[asin] || 'unknown-brand',
      spend_cad:            Math.round((d.spendCad || 0) * 100) / 100,
      spend_usd:            Math.round((d.spendUsd || 0) * 100) / 100,
      attributed_sales_cad: Math.round((d.salesCad || 0) * 100) / 100,
      attributed_sales_usd: Math.round((d.salesUsd || 0) * 100) / 100,
      attributed_sales_7d_cad: Math.round((d.sales7Cad || 0) * 100) / 100,
      attributed_sales_7d_usd: Math.round((d.sales7Usd || 0) * 100) / 100,
      ad_clicks:      d.clicks      || 0,
      ad_impressions: d.impressions || 0,
      ad_orders:      d.orders      || 0,
      ad_orders_7d:   d.orders7     || 0,
    })).filter(r =>
      r.spend_cad > 0 || r.spend_usd > 0 ||
      r.ad_clicks > 0 || r.ad_impressions > 0 || r.ad_orders > 0 ||
      // Attribution can land on days with no clicks/spend (late conversions) —
      // the mp table kept these while the wide filter dropped them (mirror drift).
      r.attributed_sales_cad > 0 || r.attributed_sales_usd > 0
    );
    if (rows.length > 0) {
      const { error } = await supabase.from('daily_metrics').upsert(rows, { onConflict: 'asin,date' });
      if (error) console.warn(`[AdsDaily] ${date} upsert error:`, error.message);
      else { rowCount += rows.length; }
    }

    // Wide-table stale-ad clear — the twin of metricsMp.replaceDay's zero pass.
    // The full-window pull throws on failure, so reaching here means the fresh
    // set is authoritative: existing rows with ad values whose ASIN isn't in it
    // are restatement leftovers. Without this, the mp side got zeroed while the
    // wide side kept stale ad numbers forever (invisible to mp_mirror, which
    // doesn't compare attributed_sales).
    const freshSet = new Set(rows.map(r => r.asin));
    const staleAds = existingRows.filter(r => !freshSet.has(r.asin) && (
      (r.spend_cad || 0) > 0 || (r.spend_usd || 0) > 0 ||
      (r.ad_clicks || 0) > 0 || (r.ad_impressions || 0) > 0 || (r.ad_orders || 0) > 0 ||
      (r.attributed_sales_cad || 0) > 0 || (r.attributed_sales_usd || 0) > 0
    )).map(r => r.asin);
    for (let i = 0; i < staleAds.length; i += 200) {
      const { error: clrErr } = await supabase.from('daily_metrics')
        .update(AD_ZEROS).eq('date', date).in('asin', staleAds.slice(i, i + 200));
      if (clrErr) { console.warn(`[AdsDaily] ${date} stale-ad clear failed:`, clrErr.message); break; }
    }
    if (staleAds.length) console.log(`[AdsDaily] ${date}: cleared stale ad values on ${staleAds.length} row(s)`);

    const metricsMp = require('./sync/metricsMp');
    await metricsMp.replaceDay(supabase, date, 'ads', metricsMp.adsRows(date, asins, asinBrand), `ads ${date}`);
  }
  console.log(`[AdsDaily] Wrote ad spend + engagement on ${rowCount} (asin,date) rows`);

  // SB/SD → daily_brand_ads, delete-then-insert per date so campaigns that
  // vanish from a re-pull don't leave stale rows. Every date inside a
  // successfully pulled window gets cleared — including dates the report
  // returned no rows for (all campaigns quiet that day).
  let brandAdRows = 0;
  const brandAdDates = new Set(Object.keys(brandAds));
  for (const [wFrom, wTo] of brandAdsWindows) {
    for (let d = wFrom; d <= wTo; d = pstSubtractDays(d, -1)) brandAdDates.add(d);
  }
  for (const date of brandAdDates) {
    const byBrand = brandAds[date] || {};
    const rows = [];
    for (const [brand_id, kinds] of Object.entries(byBrand)) {
      for (const [ad_product, e] of Object.entries(kinds)) {
        rows.push({
          date, brand_id, ad_product,
          spend_cad: Math.round(e.spendCad * 100) / 100,
          spend_usd: Math.round(e.spendUsd * 100) / 100,
          sales_cad: Math.round(e.salesCad * 100) / 100,
          sales_usd: Math.round(e.salesUsd * 100) / 100,
          clicks: e.clicks, impressions: e.impressions, orders: e.orders,
        });
      }
    }
    const { error: delErr } = await supabase.from('daily_brand_ads').delete().eq('date', date);
    if (delErr) { console.warn(`[AdsDaily] daily_brand_ads clear error ${date}:`, delErr.message); continue; }
    if (rows.length) {
      const { error: insErr } = await supabase.from('daily_brand_ads').insert(rows);
      if (insErr) console.warn(`[AdsDaily] daily_brand_ads insert error ${date}:`, insErr.message);
      else brandAdRows += rows.length;
    }
  }
  if (brandAdRows) console.log(`[AdsDaily] Wrote ${brandAdRows} SB/SD (date,brand,product) rows`);

  // UK (and any other non-North-America ads marketplace with a connected
  // login). Separate pull, separate tables; a failure here never touches
  // the CA/US write above.
  const other = await syncOtherMarketplaceAds(chunks, asinBrand);

  return { rowCount, brandAdRows, datesTouched: Object.keys(merged).length, other };
}

// ── Non-North-America ads (UK…) — Mike, 2026-12-15 ───────────────────────────
// Sponsored Products per ASIN → daily_metrics_mp (native currency, full
// engagement, 7d + 14d attribution); Sponsored Brands / Display per brand →
// daily_brand_ads_mp. Each marketplace is independent; errors are logged and
// returned, never thrown.
let _otherAdsRunning = false;
async function syncOtherMarketplaceAds(chunks, asinBrand) {
  if (_otherAdsRunning) { console.warn('[AdsDaily] UK/other ads pull already running — skipped'); return { skipped: 'already running' }; }
  _otherAdsRunning = true;
  try { return await _syncOtherMarketplaceAdsInner(chunks, asinBrand); }
  finally { _otherAdsRunning = false; }
}

// UK/other-marketplace pull on its own (first load after connecting, manual).
async function pullOtherAdsNow(windowDays = 60) {
  const today = pstDateStr();
  const { brands } = await loadBrands();
  const asinBrand = {};
  for (const b of brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;
  return syncOtherMarketplaceAds(adsDateChunks(pstSubtractDays(today, windowDays), today), asinBrand);
}

async function _syncOtherMarketplaceAdsInner(chunks, asinBrand) {
  const ads = require('./sync/ads');
  const metricsMp = require('./sync/metricsMp');
  const out = {};
  for (const [code, p] of Object.entries(ads.marketplaceProfiles())) {
    if (p.region === 'na') continue;
    if (!ads.hasAdsLogin(p.region)) { out[code] = { skipped: 'no login' }; continue; }
    const res = out[code] = { spRows: 0, sbsdRows: 0, dates: 0 };
    try {
      for (const [cFrom, cTo] of chunks) {
        const pulled = await ads.pullMarketplaceAds(code, cFrom, cTo);
        for (let d = cFrom; d <= cTo; d = pstSubtractDays(d, -1)) {
          // Every date in a pulled window is rewritten — a day with no rows
          // means no ad activity, and must clear any earlier restatement.
          res.spRows += await metricsMp.replaceDay(supabase, d, 'adsMp', metricsMp.adsMpRows(d, p.mpId, p.currency, pulled.sp[d] || {}, asinBrand), `ads ${code} ${d}`, [p.mpId]);
          res.dates++;
          if (!pulled.sbsd) continue;
          const rows = [];
          for (const [brand_id, kinds] of Object.entries(pulled.sbsd[d] || {})) {
            for (const [ad_product, e] of Object.entries(kinds)) {
              rows.push({ date: d, mp_id: p.mpId, brand_id, ad_product, currency: p.currency,
                spend: Math.round(e.spend * 100) / 100, sales: Math.round(e.sales * 100) / 100,
                clicks: e.clicks, impressions: e.impressions, orders: e.orders, updated_at: new Date().toISOString() });
            }
          }
          const { error: delErr } = await supabase.from('daily_brand_ads_mp').delete().eq('date', d).eq('mp_id', p.mpId);
          if (delErr) { console.warn(`[AdsDaily] ${code} ${d} SB/SD clear failed:`, delErr.message); continue; }
          if (rows.length) {
            const { error } = await supabase.from('daily_brand_ads_mp').insert(rows);
            if (error) console.warn(`[AdsDaily] ${code} ${d} SB/SD insert failed:`, error.message);
            else res.sbsdRows += rows.length;
          }
        }
        if (pulled.sbsdError) res.sbsdError = pulled.sbsdError;
      }
      console.log(`[AdsDaily] ${code}: ${res.spRows} SP rows, ${res.sbsdRows} SB/SD rows over ${res.dates} days`);
      await recordAdsLoginError(p.region, null);
    } catch (e) {
      res.error = e.message;
      console.warn(`[AdsDaily] ${code} ads pull failed:`, e.message);
      await recordAdsLoginError(p.region, e.message);
    }
  }
  if (Object.keys(out).length) clearRangeCache();
  return out;
}

// ── Connect an Amazon Ads login from the admin page ──────────────────────────
// Login with Amazon authorization-code grant. The refresh token is stored in
// ads_credentials (service-key only) and never returned to any client.
const adsOauthStates = new Map();   // state -> { region, email, exp }
const ADS_CONNECT_REGIONS = ['eu'];
function adsRedirectUri(req) {
  let origin = null;
  try { if (process.env.DASHBOARD_URL) origin = new URL(process.env.DASHBOARD_URL).origin; } catch {}
  if (!origin) origin = `${req.protocol}://${req.get('host')}`;
  return `${origin}/api/ads/oauth/callback`;
}

async function loadStoredAdsCredentials() {
  try {
    const { data, error } = await supabase.from('ads_credentials').select('region,refresh_token,profiles');
    if (error) { if (!/does not exist|schema cache/i.test(error.message)) console.warn('[AdsConnect] load failed:', error.message); return; }
    const ads = require('./sync/ads');
    for (const r of data || []) ads.setStoredCredentials(r.region, { refreshToken: r.refresh_token, profiles: r.profiles || {} });
    if ((data || []).length) console.log(`[AdsConnect] loaded saved ads login(s): ${(data || []).map(r => `${r.region} → ${Object.keys(r.profiles || {}).join(',') || 'no profile'}`).join('; ')}`);
  } catch (e) { console.warn('[AdsConnect] load failed:', e.message); }
}

async function recordAdsLoginError(region, message) {
  try { await supabase.from('ads_credentials').update({ last_error: message ? String(message).slice(0, 500) : null, updated_at: new Date().toISOString() }).eq('region', region); }
  catch {}
}

// Manual UK/other-marketplace ads pull (fire and forget; reports bake for
// minutes). Check /api/ads/connections lastError and the data afterwards.
app.post('/api/ads/sync-other', (req, res) => {
  const windowDays = Math.min(Math.max(parseInt(req.query.windowDays || '30', 10) || 30, 1), 95);
  res.json({ status: 'started', windowDays });
  setImmediate(() => pullOtherAdsNow(windowDays).then(r => console.log('[AdsDaily] manual UK/other pull:', JSON.stringify(r))).catch(e => console.warn('[AdsDaily] manual UK/other pull failed:', e.message)));
});

// Status per region — never includes the token.
app.get('/api/ads/connections', async (req, res) => {
  try {
    const ads = require('./sync/ads');
    const { data } = await supabase.from('ads_credentials').select('region,profiles,seen_profiles,connected_by,connected_at,last_error,updated_at');
    const saved = Object.fromEntries((data || []).map(r => [r.region, r]));
    const profiles = ads.marketplaceProfiles();
    const regions = ['na', ...ADS_CONNECT_REGIONS].map(region => {
      const envLogin = !!process.env['ADS_REFRESH_TOKEN' + (region === 'na' ? '' : '_' + region.toUpperCase())];
      const r = saved[region];
      return {
        region,
        marketplaces: Object.entries(profiles).filter(([, p]) => p.region === region).map(([code, p]) => ({ code, profileId: p.profileId })),
        login: envLogin ? 'env' : r ? 'connected' : null,
        connectable: ADS_CONNECT_REGIONS.includes(region),
        connectedBy: r?.connected_by || null, connectedAt: r?.connected_at || null,
        lastError: r?.last_error || null,
        seenProfiles: (r?.seen_profiles || []).map(p => ({ profileId: p.profileId, countryCode: p.countryCode, name: p.name, type: p.type })),
      };
    });
    res.json({ redirectUri: adsRedirectUri(req), regions });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/ads/connect', (req, res) => {
  const region = String(req.query.region || 'eu');
  if (!ADS_CONNECT_REGIONS.includes(region)) return res.status(400).send('region must be eu');
  if (!process.env.ADS_CLIENT_ID || !process.env.ADS_CLIENT_SECRET) return res.status(503).send('ADS_CLIENT_ID / ADS_CLIENT_SECRET are not set on the server');
  const state = require('crypto').randomBytes(24).toString('hex');
  const now = Date.now();
  for (const [k, v] of adsOauthStates) if (v.exp < now) adsOauthStates.delete(k);
  adsOauthStates.set(state, { region, email: actorFrom(req), exp: now + 15 * 60e3 });
  res.redirect(require('./sync/ads').authorizeUrl(region, adsRedirectUri(req), state));
});

app.get('/api/ads/oauth/callback', async (req, res) => {
  const back = (ok, msg) => res.redirect(`/admin.html?ads=${ok ? 'connected' : 'error'}&msg=${encodeURIComponent(msg).slice(0, 600)}#ads`);
  const st = adsOauthStates.get(String(req.query.state || ''));
  adsOauthStates.delete(String(req.query.state || ''));
  if (!st || st.exp < Date.now()) return back(false, 'This connect link expired or was not started from the admin page. Click Connect again.');
  if (req.query.error) return back(false, `Amazon: ${req.query.error_description || req.query.error}`);
  if (!req.query.code) return back(false, 'Amazon returned no authorization code.');
  try {
    const ads = require('./sync/ads');
    const { refreshToken, accessToken } = await ads.exchangeCode(st.region, String(req.query.code), adsRedirectUri(req));
    let seen = [], profiles = {}, profileError = null;
    try {
      const list = await ads.listProfiles(st.region, accessToken);
      seen = list.map(p => ({ profileId: String(p.profileId), countryCode: p.countryCode, currencyCode: p.currencyCode, name: p.accountInfo?.name || null, type: p.accountInfo?.type || null }));
      profiles = ads.pickProfiles(st.region, list);
    } catch (e) { profileError = e.message; }
    const row = { region: st.region, refresh_token: refreshToken, profiles, seen_profiles: seen, connected_by: st.email,
      connected_at: new Date().toISOString(), last_error: profileError, updated_at: new Date().toISOString() };
    const { error } = await supabase.from('ads_credentials').upsert(row, { onConflict: 'region' });
    if (error) throw new Error(`saving the login failed: ${error.message}`);
    ads.setStoredCredentials(st.region, { refreshToken, profiles });
    console.log(`[AdsConnect] ${st.region} login connected by ${st.email}: profiles ${JSON.stringify(profiles)} (saw ${seen.length})`);
    const codes = Object.keys(profiles);
    if (!codes.length) return back(false, `Connected, but this login sees no UK seller ad account (it sees: ${seen.map(p => `${p.countryCode} ${p.name || ''}`.trim()).join(', ') || 'none'}). Sign in with the login that has the UK ad account.`);
    // First pull in the background: last 60 days.
    setImmediate(() => pullOtherAdsNow(60).then(r => console.log('[AdsConnect] first pull done:', JSON.stringify(r))).catch(e => console.warn('[AdsConnect] first pull failed:', e.message)));
    back(true, `Connected ${codes.join(', ')} ads. The first 60 days are loading now (about 15-30 minutes).`);
  } catch (e) {
    console.warn('[AdsConnect] callback failed:', e.message);
    back(false, e.message);
  }
});

// Manual trigger. The window is chunked internally (see syncDailyAdSpend), so
// it's bounded only by Amazon's ~95-day report retention, not the 31-day range
// limit.
//
// Necessarily fire-and-forget: Amazon takes 12-15 MINUTES to bake each report,
// even a 1-day one, and Render's proxy closes the connection long before that.
// A synchronous version was tried and returns an empty body 100% of the time.
//
// So the HTTP response cannot tell you whether this worked. It only tells you
// the job started. To find out what actually happened, check the DATA — compare
// days-with-spend against days-with-clicks in daily_metrics. `scripts/backfill-ads.js`
// does the same job locally with visible per-chunk progress, which is the better
// tool for any large or one-off backfill.
app.post('/api/ads/sync-daily', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  const windowDays = Math.min(parseInt(req.query.windowDays || '30', 10), 95);
  res.json({ status: 'started', windowDays, note: 'Takes ~12-15 min per 31-day chunk. Verify via daily_metrics, not this response.' });
  setImmediate(async () => {
    try { const r = await syncDailyAdSpend({ windowDays }); console.log('[AdsDaily] Done:', JSON.stringify(r)); }
    catch (e) { console.error('[AdsDaily] Manual sync error:', e.message); }
  });
});

// Ads-accuracy check — fresh Amazon reports vs daily_metrics. Reports bake
// ~15 min, so POST fires and forgets; GET returns the last completed result.
let lastAdsAccuracy = null;
app.get('/api/ads/verify', (req, res) => res.json(lastAdsAccuracy || { state: 'never-run' }));
app.post('/api/ads/verify', (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  res.json({ status: 'started', note: 'Reports take ~15 min. Poll GET /api/ads/verify for the result.' });
  setImmediate(async () => {
    try {
      const { verifyAdsAccuracy } = require('./sync/adsAccuracy');
      lastAdsAccuracy = await verifyAdsAccuracy(supabase);
    } catch (e) { console.error('[AdsAccuracy] Manual run error:', e.message); lastAdsAccuracy = { error: e.message, checkedAt: new Date().toISOString() }; }
  });
});

// Master-sheet ads tabs — manual trigger. Synchronous (a full run is ~15s:
// Supabase reads + 4 Sheets API calls per brand), returns the per-brand result.
app.post('/api/master-sheets/sync', async (req, res) => {
  try {
    const { syncMasterSheets } = require('./sync/masterSheets');
    res.json(await syncMasterSheets(supabase));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Ads API expansion: search terms + campaign structure ────────────────────
// Feeds the team's ppc-* skills. Tables: ads_search_terms (rolling 30d clicked
// terms, wipe-and-replace per profile) and ads_campaign_snapshot (JSONB per
// profile: campaigns/adGroups/keywords/targets/negativeKeywords/productAds).

// Campaign→brand mapping: product ads carry the ASIN; ASINs map to brands.
// A campaign belongs to every brand whose ASIN it advertises (normally one).
function campaignBrandMap(snapshot, asinBrand) {
  const map = {}; // campaignId -> Set(brandId)
  for (const pa of (snapshot?.productAds || [])) {
    const brand = asinBrand[pa.asin];
    if (!brand || pa.campaignId == null) continue;
    const cid = String(pa.campaignId);
    if (!map[cid]) map[cid] = new Set();
    map[cid].add(brand);
  }
  return map;
}

async function loadSnapshots(profileFilter) {
  let q = supabase.from('ads_campaign_snapshot').select('profile,snapshot,pulled_at');
  if (profileFilter) q = q.eq('profile', profileFilter);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

// Search terms for the ppc-search-terms skill. Optional ?brand=<id> (filters
// via campaign→brand map from the structure snapshot) and ?profile=CA|US.
app.get('/api/ads/search-terms', async (req, res) => {
  try {
    const { brand, profile } = req.query;
    // Paginate: PostgREST caps every response at 1000 rows regardless of
    // .limit(10000) — a multi-campaign 30-day table is 5k+ rows, and cost-DESC
    // truncation made small brands read as "no search terms".
    const rowsAll = [];
    for (let off = 0; off < 50000; off += 1000) {
      let q = supabase.from('ads_search_terms').select('*')
        .order('cost', { ascending: false }).order('id', { ascending: true })
        .range(off, off + 999);
      if (profile) q = q.eq('profile', String(profile).toUpperCase());
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      rowsAll.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    let rows = rowsAll;
    let brandFilter = null;
    if (brand) {
      const { brands } = await loadBrands();
      const asinBrand = {};
      for (const b of brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;
      const snapshots = await loadSnapshots(profile ? String(profile).toUpperCase() : null);
      const allowed = new Set();
      for (const s of snapshots) {
        const map = campaignBrandMap(s.snapshot, asinBrand);
        for (const [cid, brandsSet] of Object.entries(map)) if (brandsSet.has(brand)) allowed.add(cid);
      }
      rows = rows.filter(r => r.campaign_id && allowed.has(r.campaign_id));
      brandFilter = { brand, campaigns: allowed.size };
      if (!snapshots.length) brandFilter.warning = 'no structure snapshot yet — run POST /api/ads/sync-structure';
    }
    const window = rows[0] ? { start: rows[0].report_start, end: rows[0].report_end, pulledAt: rows[0].pulled_at } : null;
    res.json({ count: rows.length, window, brandFilter, terms: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Campaign structure for the ppc skills. Summary by default; ?full=1 includes
// keywords/targets/negatives detail. Optional ?brand=<id>, ?profile=CA|US.
app.get('/api/ads/campaigns', async (req, res) => {
  try {
    const { brand, profile, full } = req.query;
    const snapshots = await loadSnapshots(profile ? String(profile).toUpperCase() : null);
    if (!snapshots.length) return res.status(404).json({ error: 'no structure snapshot yet — run POST /api/ads/sync-structure' });
    const { brands } = await loadBrands();
    const asinBrand = {};
    for (const b of brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;

    const out = [];
    for (const s of snapshots) {
      const snap = s.snapshot;
      const cbMap = campaignBrandMap(snap, asinBrand);
      const byCampaign = (list, idKey = 'campaignId') => {
        const m = {};
        for (const item of (list || [])) {
          const cid = String(item[idKey]);
          if (!m[cid]) m[cid] = [];
          m[cid].push(item);
        }
        return m;
      };
      const adGroups  = byCampaign(snap.adGroups);
      const keywords  = byCampaign(snap.keywords);
      const targets   = byCampaign(snap.targets);
      const negatives = byCampaign(snap.negativeKeywords);
      const prodAds   = byCampaign(snap.productAds);

      for (const c of (snap.campaigns || [])) {
        const cid = String(c.campaignId);
        const cBrands = [...(cbMap[cid] || [])];
        if (brand && !cBrands.includes(brand)) continue;
        const entry = {
          profile: s.profile,
          campaignId: cid,
          name: c.name,
          state: c.state,
          targetingType: c.targetingType,
          budget: c.budget,
          dynamicBidding: c.dynamicBidding,
          startDate: c.startDate,
          brands: cBrands,
          asins: [...new Set((prodAds[cid] || []).map(p => p.asin).filter(Boolean))],
          adGroupCount: (adGroups[cid] || []).length,
          keywordCount: (keywords[cid] || []).length,
          targetCount: (targets[cid] || []).length,
          negativeCount: (negatives[cid] || []).length,
        };
        if (full === '1') {
          entry.adGroups = adGroups[cid] || [];
          entry.keywords = keywords[cid] || [];
          entry.targets = targets[cid] || [];
          entry.negativeKeywords = negatives[cid] || [];
        }
        out.push(entry);
      }
    }
    res.json({ count: out.length, pulledAt: snapshots[0].pulled_at, campaigns: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual triggers. Search terms bake 12-15 min per report — fire-and-forget
// like sync-daily; verify via GET /api/ads/search-terms afterwards. Structure
// is management-API only (seconds) so it runs inline and returns counts.
app.post('/api/ads/sync-search-terms', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  const today = pstDateStr();
  const endDate = pstSubtractDays(today, 1);
  const startDate = pstSubtractDays(endDate, 29);
  res.json({ status: 'started', window: `${startDate} → ${endDate}`, note: 'Bakes ~12-15 min. Verify via GET /api/ads/search-terms.' });
  setImmediate(async () => {
    try {
      const { syncSearchTerms } = require('./sync/adsSearchTerms');
      const r = await syncSearchTerms(supabase, startDate, endDate);
      console.log('[AdsTerms] Done:', JSON.stringify(r));
    } catch (e) { console.error('[AdsTerms] Manual sync error:', e.message); }
  });
});

app.post('/api/ads/sync-structure', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  try {
    const { syncCampaignStructure } = require('./sync/adsCampaigns');
    const r = await syncCampaignStructure(supabase);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Data Dive (read-only) ────────────────────────────────────────────────────
// Rank Radar + niche keyword snapshots per brand, synced weekly by
// sync/datadive.js. Serves the team skills' keyword tiers and rank checks.
// Compact by default: one row per keyword (latest rank + 30d-ago + trend),
// which is what the skills' tier logic needs. ?full=1 returns stored payloads
// (daily rank arrays). Data Dive data is ORGANIC ONLY by policy — adData is
// stripped at sync; ads metrics come from the Amazon-direct endpoints.
app.get('/api/datadive/:brandId', async (req, res) => {
  try {
    const { data, error } = await supabase.from('datadive_snapshots')
      .select('kind,key,asin,meta,payload,pulled_at')
      .eq('brand_id', req.params.brandId);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) {
      return res.status(404).json({ error: 'no Data Dive snapshots for this brand — radar ASINs may not map to it, or the sync has not run (POST /api/datadive/sync)' });
    }
    const radars = data.filter(d => d.kind === 'radar');
    const nicheKeywords = data.filter(d => d.kind === 'niche_keywords');
    if (req.query.full === '1') {
      return res.json({ brandId: req.params.brandId, radars, nicheKeywords });
    }
    const condense = (kw) => {
      const ranks = (kw.ranks || []).filter(r => r.organicRank != null);
      const latest = ranks[ranks.length - 1] || null;
      const first = ranks[0] || null;
      const out = {
        keyword: kw.keyword,
        vol: kw.searchVolume ?? null,
        rel: kw.relevancy ?? null,
        rank: latest ? latest.organicRank : null,
        rankDate: latest ? latest.date : null,
        rank30dAgo: first ? first.organicRank : null,
      };
      if (out.rank != null && out.rank30dAgo != null) {
        out.trend = out.rank < out.rank30dAgo ? 'up' : out.rank > out.rank30dAgo ? 'down' : 'flat';
      }
      if (kw.sqpData) out.sqp = kw.sqpData; // organic search-query performance — keep when present
      return out;
    };
    res.json({
      brandId: req.params.brandId,
      note: 'organic keyword data only (ranks/volume/relevancy/SQP) — ads metrics come from the Amazon-direct endpoints. ?full=1 for daily rank histories.',
      radars: radars.map(r => ({
        asin: r.asin,
        title: r.meta?.title,
        window: r.meta?.window,
        pulledAt: r.pulled_at,
        keywords: (Array.isArray(r.payload) ? r.payload : []).map(condense),
      })),
      nicheKeywords,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/datadive/sync', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  const { ddEnabled } = require('./sync/datadive');
  if (!ddEnabled()) return res.status(400).json({ error: 'DATADIVE_API_KEY not set' });
  res.json({ status: 'started', note: 'Read-only pull. Verify via GET /api/datadive/:brandId.' });
  setImmediate(async () => {
    try {
      const { syncDataDive } = require('./sync/datadive');
      const { brands } = await loadBrands();
      const r = await syncDataDive(supabase, brands);
      console.log('[DataDive] Done:', JSON.stringify(r));
    } catch (e) { console.error('[DataDive] Manual sync error:', e.message); }
  });
});

// Listing content per ASIN for a brand — variant relationships, structured
// attributes, bullets/description, backend keywords, status/issues. Pulled
// read-only from SP-API weekly (sync/listingContent.js). ?asin= narrows to one.
// Feeds seo-asin-audit + listing-copy catalog audit mode.
app.get('/api/listing-content/:brandId', async (req, res) => {
  try {
    let q = supabase.from('listing_content').select('*').eq('brand_id', req.params.brandId).order('asin');
    if (req.query.asin) q = q.eq('asin', String(req.query.asin).toUpperCase());
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    if (!data?.length) {
      return res.status(404).json({ error: 'no listing content for this brand — sync has not run (POST /api/listing-content/sync) or brand id is wrong' });
    }
    // Descriptions can be several KB each; brand-wide calls get a preview,
    // single-ASIN calls (?asin=) get everything.
    const full = Boolean(req.query.asin);
    res.json({
      brandId: req.params.brandId,
      count: data.length,
      syncedAt: data[0].synced_at,
      note: 'backend_keywords is seller-private — never show it in client-facing output. Own-listing bullets/description where available, catalog fallback otherwise.',
      asins: data.map(r => ({
        asin: r.asin, sku: r.seller_sku, marketplace: r.marketplace,
        parentAsin: r.parent_asin, variationTheme: r.variation_theme,
        title: r.title, attributes: r.attributes, imageCount: r.image_count,
        bullets: r.bullets, description: full ? r.description : (r.description ? r.description.slice(0, 200) + (r.description.length > 200 ? '…' : '') : null),
        descriptionLength: r.description ? r.description.length : 0,
        backendKeywords: r.backend_keywords, status: r.status, issues: r.issues,
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/listing-content/sync', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  res.json({ status: 'started', note: 'Read-only SP-API pull (~5 min). Verify via GET /api/listing-content/:brandId.' });
  setImmediate(async () => {
    try {
      const { syncListingContent } = require('./sync/listingContent');
      const { brands } = await loadBrands();
      const r = await syncListingContent(supabase, brands);
      console.log('[ListingContent] Done:', JSON.stringify(r));
    } catch (e) { console.error('[ListingContent] Manual sync error:', e.message); }
  });
});

// Manually trigger refund sync. Returns when complete (can take ~5-15 min depending
// on how many fresh refund events). For ad-hoc runs after the initial schema migration.
app.post('/api/refunds/sync', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') {
    return res.status(403).json({ error: 'SYNC_ENABLED is false — refunds sync disabled locally' });
  }
  const windowDays = Math.min(parseInt(req.query.windowDays || '60', 10), 180);
  res.json({ status: 'started', windowDays, message: 'Refund sync running in background — check server logs' });
  setImmediate(async () => {
    try {
      const { syncRefunds } = require('./sync/refunds');
      const { brands } = await loadBrands();
      const r = await syncRefunds(supabase, brands, { windowDays });
      console.log('[Refunds] Manual sync complete:', JSON.stringify(r));
    } catch (e) {
      console.error('[Refunds] Manual sync error:', e.message);
    }
  });
});

app.post('/api/backfill', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') {
    return res.status(403).json({ error: 'SYNC_ENABLED is false — backfill disabled locally' });
  }
  const { backfillDays, isBackfillRunning } = require('./sync/backfill');
  if (isBackfillRunning()) {
    return res.json({ status: 'already_running', message: 'A backfill job is already in progress — wait for it to complete' });
  }
  const limit = Math.min(parseInt(req.query.limit || '7', 10), 7);
  res.json({ status: 'started', limit, message: 'Backfill running in background — check server logs for progress' });
  setImmediate(async () => {
    try {
      const { brands } = await loadBrands();
      const result = await backfillDays(supabase, brands, limit);
      console.log('[Backfill] Complete:', JSON.stringify(result));
    } catch (err) {
      console.error('[Backfill] Error:', err.message);
    }
  });
});

// Shared aggregation: builds per-brand summary + skus + financials from daily_metrics
// for any date range. Used by /api/metrics (live request) AND by the preset rebuild
// (which corrects the cached preset_metrics summaries that were drifting from
// daily_metrics). The aggregation is the canonical "what does daily_metrics say"
// computation — anything else that needs per-brand totals should call this.
// First date with 7d attribution data (Amazon retention limit at the
// 2026-05 backfill). Before this, 7d columns are NULL and reads fall back 14d.
const AD_ATTR_7D_SINCE = '2026-05-08';

// Every daily_metrics column the range builder, the resolver's wide-row
// parts, and the Yesterday endpoint actually read — the exhaustive union as
// of 2026-09-26. select('*') pulled the full row width on every range scan
// (10k+ rows per 30-day view), a steady egress leak on top of the blob one.
// Adding a consumer of a NEW column? Add it here — the stub Supabase honors
// select lists, so the marketplace suite fails loudly if you forget.
const DM_RANGE_COLS = [
  'asin', 'date', 'brand_id',
  'units', 'units_ca', 'units_us', 'revenue_cad', 'revenue_usd',
  'spend_cad', 'spend_usd', 'attributed_sales_cad', 'attributed_sales_usd',
  'attributed_sales_7d_cad', 'attributed_sales_7d_usd',
  'ad_clicks', 'ad_impressions', 'ad_orders', 'ad_orders_7d',
  'refunded_units', 'refund_amount_cad', 'refund_amount_usd', 'refund_count',
  'sessions', 'page_views', 'buy_box_pct',
  'inventory_on_hand', 'inventory_inbound', 'inventory_reserved', 'inventory_unfulfillable',
  'reserved_customer_orders', 'reserved_fc_transfer', 'reserved_fc_processing',
].join(',');

// Reserved-inventory split from a daily_metrics row — null until the first
// sync after the inventory-reserved-detail migration populates the columns.
function reservedBreakdownOf(r) {
  return (r.reserved_customer_orders != null || r.reserved_fc_transfer != null || r.reserved_fc_processing != null)
    ? { customerOrders: r.reserved_customer_orders || 0, fcTransfer: r.reserved_fc_transfer || 0, fcProcessing: r.reserved_fc_processing || 0 }
    : null;
}

// Range-payload cache: the dashboard re-requests the same ranges constantly
// (every tile click, every reload rebuilds a ~10k-row scan plus Sellerboard
// and fee reads). Two-minute TTL; sync completion clears it via
// savePresetMetrics so post-sync reads rebuild, and the preset rebuild
// itself bypasses with { fresh } so staleness is never baked into the
// cached presets. Hits return clones — report/digest callers decorate the
// payload in place.
const rangeCache = new Map();   // `${from}|${to}|${presetKey}` → { data, at }
const RANGE_TTL_MS = 2 * 60 * 1000;
function clearRangeCache() { rangeCache.clear(); }

// ── Wave-parallel pagination ────────────────────────────────────────────────
// Supabase REST caps responses at 1000 rows, and the range scans used to walk
// pages ONE round trip at a time — a 1-year custom range was hundreds of
// serial Supabase calls and took minutes (Mike, 2026-11-15: "waited over
// 5 mins and never loaded"). pagedScan fires SCAN_WAVE page requests at once
// and hands completed pages to onPage IN OFFSET ORDER, so order-dependent
// consumers (latest-inventory-snapshot logic) behave exactly like the old
// serial loop. makeQuery MUST build a fully ordered query — an unstable sort
// shreds rows across .range() pages.
const SCAN_PAGE = 1000;
const SCAN_WAVE = 10;
// A page that hits a statement timeout / transient error is retried (the
// 2026-12-04 12:47 UTC preset rebuild died on one "canceling statement due
// to statement timeout" while the sync was still writing).
const SCAN_RETRYABLE = /statement timeout|timeout|schema cache|fetch failed|ECONNRESET|socket|503|502|504|Bad Gateway|Service Unavailable/i;
async function scanPage(makeQuery, lo, hi, label) {
  for (let attempt = 1; ; attempt++) {
    const res = await makeQuery(lo, hi);
    if (!res.error || attempt >= 3 || !SCAN_RETRYABLE.test(res.error.message || '')) return res;
    console.warn(`[Metrics] ${label} rows ${lo}-${hi}: ${res.error.message} — retry ${attempt}/2`);
    await new Promise(r => setTimeout(r, attempt * 2500));
  }
}
async function pagedScan(makeQuery, onPage, { maxRows = 300000, label = 'scan' } = {}) {
  for (let base = 0; ; base += SCAN_WAVE * SCAN_PAGE) {
    if (base >= maxRows) { console.warn(`[Metrics] ${label} pagination cap hit at ${maxRows} rows`); return; }
    const batch = await Promise.all(
      Array.from({ length: SCAN_WAVE }, (_, i) => {
        const off = base + i * SCAN_PAGE;
        return scanPage(makeQuery, off, off + SCAN_PAGE - 1, label);
      })
    );
    for (const { data, error } of batch) {
      if (error) throw new Error(error.message);
      if (data && data.length) onPage(data);
      if (!data || data.length < SCAN_PAGE) return;   // short page = end of result set
    }
  }
}

// Date-windowed pagedScan (weekly audit 2026-12-28): OFFSET paging walks every
// earlier row, so deep pages of a long range got slow — sellerboard_daily at
// offset 50,000 took 6.9 s (1.1 s a week before), ten of them in parallel hit
// the statement timeout, the 1-year build came back degraded (uncached) and
// cold builds ran 175-184 s. Splitting [from, to] into windows keeps every
// offset shallow. Windows run in date order, one after another, so rows still
// arrive in (date, …) order; a range within one window is exactly pagedScan.
// makeQuery(wFrom, wTo, lo, hi) must filter on the window, not the full range.
const SCAN_WINDOW_DAYS = 31;
function dateWindows(from, to, days = SCAN_WINDOW_DAYS) {
  const out = [];
  for (let s = from; s <= to; ) {
    let e = pstSubtractDays(s, -(days - 1));
    if (e > to) e = to;
    out.push([s, e]);
    s = pstSubtractDays(e, -1);
  }
  return out;
}
async function pagedScanByDate(from, to, makeQuery, onPage, opts = {}) {
  for (const [wFrom, wTo] of dateWindows(from, to, opts.windowDays)) {
    await pagedScan((lo, hi) => makeQuery(wFrom, wTo, lo, hi), onPage, { ...opts, label: `${opts.label || 'scan'} ${wFrom}..${wTo}` });
  }
}

// In-flight dedupe: with no dedupe, every impatient reload of a slow range
// started ANOTHER full build of the same range — on a half-CPU box the
// duplicates piled up until the whole app crawled. Identical concurrent
// requests now share one build.
const rangeInflight = new Map();   // cacheKey → Promise<payload>

async function buildBrandMetricsForRange(from, to, presetKey = null, { fresh = false } = {}) {
  const cacheKey = `${from}|${to}|${presetKey || ''}`;
  if (!fresh) {
    const hit = rangeCache.get(cacheKey);
    if (hit && Date.now() - hit.at < (hit.ttl || RANGE_TTL_MS)) return structuredClone(hit.data);
    const inflight = rangeInflight.get(cacheKey);
    if (inflight) return structuredClone(await inflight);
  }
  const t0 = Date.now();
  const p = buildBrandMetricsForRangeUncached(from, to, presetKey);
  if (!fresh) rangeInflight.set(cacheKey, p);
  try {
    const built = await p;
    // Cost-aware TTL: an expensive build (a 1-year range takes ~a minute)
    // would be evicted after the default 2 minutes and paid again on the
    // next click. Keep costly builds for 30 min — safe because every sync
    // and Sellerboard ingest calls clearRangeCache(), so staleness is
    // bounded by data arrival, not the clock.
    const buildMs = Date.now() - t0;
    const ttl = buildMs > 15000 ? 30 * 60 * 1000 : RANGE_TTL_MS;
    if (built?.degraded?.length) {
      console.warn(`[Metrics] ${from}..${to}: degraded build (${built.degraded.join(', ')} unavailable) — not cached`);
      return built;
    }
    rangeCache.set(cacheKey, { data: structuredClone(built), at: Date.now(), ttl });
    if (rangeCache.size > 40) rangeCache.delete(rangeCache.keys().next().value);
    return built;
  } finally {
    if (rangeInflight.get(cacheKey) === p) rangeInflight.delete(cacheKey);
  }
}

async function buildBrandMetricsForRangeUncached(from, to, presetKey = null) {
  const [built, credits] = await Promise.all([
    buildBrandMetricsForRangeCore(from, to, presetKey),
    require('./sync/promoClaims').loadCreditsForRange(supabase, from, to),
  ]);
  return applyPromoCredits(built, credits);
}

// Brand promo claims (sync/promoClaims.js) as their own income line:
// slice.promoCredit (native currency) on each sku / brand-summary marketplace
// slice in the range. A Sellerboard-resolved slice's netProfit is THE number
// every page and digest sums, so the credit is folded into it; component
// formulas (revenue - COGS - fees - ads - refunds) add slice.promoCredit
// explicitly.
function applyPromoCredits(built, credits) {
  if (!built?.brands || !credits || !Object.keys(credits).length) return built;
  const MPreg = require('./sync/marketplaces');
  const r2 = v => Math.round(v * 100) / 100;
  const blank = mp => ({
    code: MPreg.codeOf(mp) || mp, currency: MPreg.currencyOf(mp),
    units: 0, sales: 0, adSpend: 0, attributedSales: 0, refunds: 0, refundAmount: 0,
    fees: null, netProfit: null, promo: null, cogsSb: null,
    sellableReturns: null, sellableBasis: null, sellablePct: null,
    source: 'amazon', sbDays: 0, flags: {},
  });
  // Event deal fees (fee) are a cost the per-product feed never carries;
  // the brand's covered share is inside amount. Net = amount - fee.
  const add = (m, amount, fee, estimated) => {
    if (amount) m.promoCredit = r2((m.promoCredit || 0) + amount);
    if (fee) m.dealFees = r2((m.dealFees || 0) + fee);
    if (estimated) m.promoCreditEstimated = true;
    if (m.netProfit != null) m.netProfit = r2(m.netProfit + amount - fee);
  };
  for (const bm of Object.values(built.brands)) {
    for (const sku of (bm.skus || [])) {
      const c = credits[sku.asin];
      if (!c) continue;
      sku.byMp = sku.byMp || {};
      bm.summary = bm.summary || {};
      bm.summary.byMp = bm.summary.byMp || {};
      for (const [mp, { amount, feeCost = 0, estimated }] of Object.entries(c)) {
        if (!amount && !feeCost) continue;
        add(sku.byMp[mp] || (sku.byMp[mp] = blank(mp)), amount, feeCost, estimated);
        add(bm.summary.byMp[mp] || (bm.summary.byMp[mp] = blank(mp)), amount, feeCost, estimated);
      }
    }
  }
  return built;
}

async function buildBrandMetricsForRangeCore(from, to, presetKey = null) {
  const [{ brands }, pm] = await Promise.all([loadBrands(), loadPresetMetrics()]);
  const degraded = [];   // source reads that failed during this build (see payload.degraded)

    // ── The four range scans run CONCURRENTLY, each wave-paginated via
    // pagedScan. They used to run one after another, one 1000-row page per
    // round trip — a 1-year range was hundreds of serial Supabase calls.
    const rows = [];                // wide daily_metrics rows (resolver + per-ASIN aggregation)
    const trafficByAsin = {};       // asin → mp_id → { sessions, anySess, pageViews, bbSum, bbCount }

    const wideScan = pagedScanByDate(from, to,
      (wFrom, wTo, lo, hi) => supabase
        .from('daily_metrics')
        .select(DM_RANGE_COLS)
        .gte('date', wFrom)
        .lte('date', wTo)
        // Secondary order on asin: date-only ordering is unstable within a
        // day, and an unstable sort shreds rows across .range() pages.
        .order('date', { ascending: true }).order('asin', { ascending: true })
        .range(lo, hi),
      data => { rows.push(...data); },
      { maxRows: 300000, label: 'daily_metrics' }
    );

    // ── Per-marketplace traffic (Mike, 2026-10-23: Buy Box / sessions / S&S
    // didn't react to the marketplace picker). daily_metrics_mp carries
    // sessions / page views / Buy Box as a real marketplace dimension — read
    // it so byMp slices can carry scoped traffic. Amazon stays the only
    // traffic source; days before the mp writer shipped simply have no rows,
    // and the blended wide-row figures below remain the all-marketplaces view.
    // Aggregated per page, never buffered; a failure degrades to blended
    // traffic (same behavior as the old inline loop).
    const trafficScan = pagedScanByDate(from, to,
      (wFrom, wTo, lo, hi) => supabase
        .from('daily_metrics_mp')
        .select('date,asin,mp_id,sessions,page_views,buy_box_pct')
        .gte('date', wFrom).lte('date', wTo)
        .or('sessions.not.is.null,page_views.not.is.null,buy_box_pct.not.is.null')
        .order('date', { ascending: true }).order('asin', { ascending: true }).order('mp_id', { ascending: true })
        .range(lo, hi),
      data => {
        for (const r of data) {
          const t = trafficByAsin[r.asin] || (trafficByAsin[r.asin] = {});
          const e = t[r.mp_id] || (t[r.mp_id] = { sessions: 0, anySess: false, pageViews: 0, bbSum: 0, bbCount: 0 });
          if (r.sessions != null) { e.sessions += Number(r.sessions) || 0; e.anySess = true; }
          if (r.page_views != null) e.pageViews += Number(r.page_views) || 0;
          if (r.buy_box_pct != null) { e.bbSum += Number(r.buy_box_pct) || 0; e.bbCount++; }
        }
      },
      { maxRows: 600000, label: 'daily_metrics_mp traffic' }
    ).catch(e => { degraded.push('traffic'); console.warn('[Metrics] daily_metrics_mp traffic read failed (blended traffic only):', e.message); });

    // Per-ASIN posted fees + Sellerboard rows for the resolver, fetched
    // alongside the two scans above.
    const [feesData, sbRows] = await Promise.all([
      fetchFeesByAsin(from, to),
      fetchSellerboardRows(from, to),
      wideScan,
      trafficScan,
    ]);
    if (sbRows.failed) degraded.push('sellerboard');
    const mpTrafficOf = (asin, mp) => {
      const tr = trafficByAsin[asin]?.[mp];
      if (!tr) return null;
      return {
        sessions: tr.anySess ? tr.sessions : null,
        pageViews: tr.pageViews || null,
        buyBox: tr.bbCount > 0 ? Math.round(tr.bbSum / tr.bbCount * 100) / 100 : null,
      };
    };

    // ── Source-of-truth resolution (sync/metricsResolver) ──────────────────
    // Sellerboard first, Amazon otherwise, per marketplace-day. Everything
    // money-shaped below (units/revenue/spend/refunds/fees) comes out of
    // `resolved`; traffic, inventory and ad engagement stay on the wide rows.
    const { resolveByAsin, aggregateMp, resolveFinancials } = require('./sync/metricsResolver');
    const MPreg = require('./sync/marketplaces');
    const MP_CA = MPreg.idByCode('CA'), MP_US = MPreg.idByCode('US');
    const resolved = resolveByAsin({ wideRows: rows, sbRows, feeByAsinMpDate: feesData.byAsinMpDate || {}, from, to });
    const slotFor = (asin, mp) => resolved.byAsin[asin]?.[mp] || null;
    const sourceOf = asin => {
      const mps = Object.values(resolved.byAsin[asin] || {});
      if (!mps.length) return 'amazon';
      const set = new Set(mps.map(s => s.source));
      return set.size === 1 ? [...set][0] : 'mixed';
    };

    // Sum all fields per ASIN across days
    const byAsin = {};
    for (const row of (rows || [])) {
      if (!byAsin[row.asin]) {
        byAsin[row.asin] = {
          brand_id: row.brand_id,
          units: 0, units_ca: 0, units_us: 0,
          revenue_cad: 0, revenue_usd: 0,
          sessions: 0, page_views: 0,
          bb_sum: 0, bb_count: 0,
          spend_cad: 0, spend_usd: 0,
          attr_sales_cad: 0, attr_sales_usd: 0,
          ad_clicks: 0, ad_impressions: 0, ad_orders: 0,
          inv_onhand: null, inv_inbound: null, inv_reserved: null, inv_unfulfillable: null,
        };
      }
      const a = byAsin[row.asin];
      a.units       += row.units       || 0;
      a.units_ca    += row.units_ca    || 0;
      a.units_us    += row.units_us    || 0;
      a.revenue_cad += row.revenue_cad || 0;
      a.revenue_usd += row.revenue_usd || 0;
      a.spend_cad      += row.spend_cad             || 0;
      a.spend_usd      += row.spend_usd             || 0;
      a.attr_sales_cad += (row.attributed_sales_7d_cad ?? row.attributed_sales_cad) || 0;
      a.attr_sales_usd += (row.attributed_sales_7d_usd ?? row.attributed_sales_usd) || 0;
      a.ad_clicks      += row.ad_clicks             || 0;
      a.ad_impressions += row.ad_impressions        || 0;
      a.ad_orders      += (row.ad_orders_7d ?? row.ad_orders) || 0;
      a.refunded_units     = (a.refunded_units     || 0) + (row.refunded_units    || 0);
      a.refund_amount_cad  = (a.refund_amount_cad  || 0) + (row.refund_amount_cad || 0);
      a.refund_amount_usd  = (a.refund_amount_usd  || 0) + (row.refund_amount_usd || 0);
      a.refund_count       = (a.refund_count       || 0) + (row.refund_count     || 0);
      if (row.sessions    != null) a.sessions    += row.sessions;
      if (row.page_views  != null) a.page_views  += row.page_views;
      if (row.buy_box_pct != null) { a.bb_sum += row.buy_box_pct; a.bb_count++; }
      // Use latest inventory snapshot in window
      if (row.inventory_on_hand != null) a.inv_onhand = row.inventory_on_hand;
      if (row.inventory_inbound != null) a.inv_inbound = row.inventory_inbound;
      if (row.inventory_reserved      != null) a.inv_reserved      = row.inventory_reserved;
      if (row.inventory_unfulfillable != null) a.inv_unfulfillable = row.inventory_unfulfillable;
      { const rb = reservedBreakdownOf(row); if (rb) a.inv_rb = rb; }
    }

    // Wide rows are fully consumed (resolver input + the accumulator loop
    // above). A 1-year range holds ~150k of them — tens of MB on a 512MB
    // box — so release before the heavy merge work below.
    rows.length = 0;

    // Overlay resolved money metrics onto the per-ASIN accumulator. ASINs that
    // exist only on the Sellerboard side (e.g. UK-only) get a fresh entry with
    // no traffic. Legacy cad/usd fields = the CA/US marketplace slices, so
    // every existing consumer keeps working; byMp carries the rest.
    for (const [asin, mps] of Object.entries(resolved.byAsin)) {
      if (!byAsin[asin]) {
        byAsin[asin] = {
          brand_id: null, units: 0, units_ca: 0, units_us: 0, revenue_cad: 0, revenue_usd: 0,
          sessions: 0, page_views: 0, bb_sum: 0, bb_count: 0, spend_cad: 0, spend_usd: 0,
          attr_sales_cad: 0, attr_sales_usd: 0, ad_clicks: 0, ad_impressions: 0, ad_orders: 0,
          inv_onhand: null, inv_inbound: null, inv_reserved: null, inv_unfulfillable: null,
          traffic: false,
        };
      }
      const a = byAsin[asin];
      a.mp = mps;
      const ca = mps[MP_CA]?.resolved, us = mps[MP_US]?.resolved;
      a.units_ca = ca ? ca.units : 0;            a.units_us = us ? us.units : 0;
      a.revenue_cad = ca ? ca.sales : 0;         a.revenue_usd = us ? us.sales : 0;
      a.spend_cad = ca ? ca.adSpend : 0;         a.spend_usd = us ? us.adSpend : 0;
      a.attr_sales_cad = ca ? ca.attributedSales : 0; a.attr_sales_usd = us ? us.attributedSales : 0;
      a.refund_amount_cad = ca ? ca.refundAmount : 0; a.refund_amount_usd = us ? us.refundAmount : 0;
      // Blended units/refunds = every marketplace, UK included.
      a.units = Object.values(mps).reduce((s, m) => s + m.resolved.units, 0);
      a.refunded_units = Object.values(mps).reduce((s, m) => s + m.resolved.refunds, 0);
    }

    // Brand-level per-marketplace aggregate (native currency) with source +
    // flags computed on the brand's summed Amazon vs Sellerboard sides.
    function brandByMp(slotsByMp) {
      const out = {};
      for (const [mp, slots] of Object.entries(slotsByMp)) {
        const g = aggregateMp(slots);
        out[mp] = {
          code: MPreg.codeOf(mp) || mp, currency: MPreg.currencyOf(mp),
          units: g.units, sales: g.sales, adSpend: g.adSpend, attributedSales: g.attributedSales,
          refunds: g.refunds, refundAmount: g.refundAmount,
          fees: g.sbDays ? g.fees : null, netProfit: g.sbDays ? g.netProfit : null, promo: g.sbDays ? g.promo : null,
          cogsSb: g.sbDays ? g.cogsSb : null,
          sellableReturns: g.sellableBasis > 0 ? Math.round(g.sellableReturns * 100) / 100 : null,
          sellableBasis: g.sellableBasis || null,
          sellablePct: g.sellableBasis > 0 ? Math.round(g.sellableReturns / g.sellableBasis * 1000) / 10 : null,
          source: g.source, sbDays: g.sbDays, flags: g.flags,
        };
      }
      return out;
    }

    function lookupSkuMeta(brandId, asin) {
      for (const key of ['last30d', 'last7d', 'lastMonth', 'mtd', 'yesterday']) {
        const sku = (pm.presets?.[key]?.brands?.[brandId]?.skus || []).find(s => s.asin === asin);
        if (sku && (sku.title || sku.imageUrl)) return sku;
      }
      return {};
    }

    function buildSku(asin, brandId, a, title) {
      const spendTotal = (a.spend_cad || 0) + (a.spend_usd || 0);
      const attrTotal  = (a.attr_sales_cad || 0) + (a.attr_sales_usd || 0);
      const clicks     = a.ad_clicks      || 0;
      const impressions= a.ad_impressions || 0;
      const adOrders   = a.ad_orders      || 0;
      return {
        asin,
        title,
        units:      a.units,
        unitsCa:    a.units_ca, unitsUs: a.units_us,
        unitsCad:   a.units_ca, unitsUsd: a.units_us,
        revenueCad: Math.round(a.revenue_cad * 100) / 100,
        revenueUsd: Math.round(a.revenue_usd * 100) / 100,
        sessions:   a.sessions   || null,
        pageViews:  a.page_views || null,
        buyBox:     a.bb_count > 0 ? Math.round(a.bb_sum / a.bb_count * 100) / 100 : null,
        cvr:        (a.units && a.sessions) ? Math.round(a.units / a.sessions * 10000) / 100 : null,
        spendCad:           Math.round((a.spend_cad || 0) * 100) / 100,
        spendUsd:           Math.round((a.spend_usd || 0) * 100) / 100,
        attributedSalesCad: Math.round((a.attr_sales_cad || 0) * 100) / 100,
        attributedSalesUsd: Math.round((a.attr_sales_usd || 0) * 100) / 100,
        adClicks:      clicks      || null,
        adImpressions: impressions || null,
        adOrders:      adOrders    || null,
        acos: (spendTotal > 0 && attrTotal > 0) ? Math.round(spendTotal / attrTotal * 10000) / 100 : null,
        roas: spendTotal > 0 ? Math.round(attrTotal / spendTotal * 100) / 100 : null,
        ctr:  impressions > 0 ? Math.round(clicks / impressions * 100000) / 1000 : null,
        cpc:  clicks > 0      ? Math.round(spendTotal / clicks * 10000) / 10000 : null,
        adCvr: clicks > 0     ? Math.round(adOrders / clicks * 10000) / 100 : null,
        inventory: a.inv_onhand != null
          ? { onHand: a.inv_onhand, inbound: a.inv_inbound || 0,
              reserved: a.inv_reserved ?? null, unfulfillable: a.inv_unfulfillable ?? null,
              reservedBreakdown: a.inv_rb ?? null }
          : null,
        marketplaces: Object.entries(a.mp || {})
          .filter(([, m]) => m.resolved.units > 0 || m.resolved.sales > 0)
          .map(([mp]) => MPreg.codeOf(mp) || mp),
        imageUrl: imagesByAsin[asin] || null,
        // Per-marketplace slice in native currency + where it came from.
        // flags: metrics where Amazon and Sellerboard disagree on the days
        // both have data (absent = agree or only one source).
        byMp: (() => {
          const out = Object.fromEntries(Object.entries(a.mp || {}).map(([mp, m]) => [mp, {
            code: MPreg.codeOf(mp) || mp, currency: MPreg.currencyOf(mp),
            units: m.resolved.units, sales: m.resolved.sales, adSpend: m.resolved.adSpend,
            attributedSales: m.resolved.attributedSales, refunds: m.resolved.refunds,
            refundAmount: m.resolved.refundAmount, fees: m.sbDays ? m.resolved.fees : null,
            netProfit: m.sbDays ? m.resolved.netProfit : null, promo: m.sbDays ? m.resolved.promo : null,
            cogsSb: m.sbDays ? m.resolved.cogsSb : null,
            sellableReturns: m.resolved.sellableBasis > 0 ? Math.round(m.resolved.sellableReturns * 100) / 100 : null,
            sellableBasis: m.resolved.sellableBasis || null,
            sellablePct: m.resolved.sellableBasis > 0 ? Math.round(m.resolved.sellableReturns / m.resolved.sellableBasis * 1000) / 10 : null,
            source: m.source, sbDays: m.sbDays, flags: m.flags,
          }]));
          // Marketplace-scoped traffic rides the slice (Amazon-only data). A
          // marketplace with sessions but no sales still gets a slice — zero
          // money, so activeSlice/profit math ignores it.
          for (const [mp, tr] of Object.entries(trafficByAsin[asin] || {})) {
            const t = mpTrafficOf(asin, mp);
            if (!t || (t.sessions == null && t.buyBox == null && !t.pageViews)) continue;
            const e = out[mp] || (out[mp] = {
              code: MPreg.codeOf(mp) || mp, currency: MPreg.currencyOf(mp),
              units: 0, sales: 0, adSpend: 0, attributedSales: 0, refunds: 0, refundAmount: 0,
              fees: null, netProfit: null, promo: null, cogsSb: null,
              sellableReturns: null, sellableBasis: null, sellablePct: null,
              source: 'amazon', sbDays: 0, flags: {},
            });
            e.sessions = t.sessions; e.pageViews = t.pageViews; e.buyBox = t.buyBox;
            e.cvr = (e.units && t.sessions) ? Math.round(e.units / t.sessions * 10000) / 100 : null;
          }
          return out;
        })(),
        source: sourceOf(asin),
        flagged: Object.values(a.mp || {}).some(m => Object.keys(m.flags || {}).length > 0),
      };
    }

    // Build brand-keyed result — same shape as preset_metrics brands
    const resultBrands = {};
    const mappedAsins = new Set();
    for (const brand of brands) {
      let bUnits=0, bUnitsCa=0, bUnitsUs=0, bRevCad=0, bRevUsd=0, bSessions=0, bPageViews=0;
      let bSpendCad=0, bSpendUsd=0, bAttrCad=0, bAttrUsd=0;
      let bAdClicks=0, bAdImpressions=0, bAdOrders=0;
      let bRefundedUnits=0, bRefundCad=0, bRefundUsd=0, bRefundCount=0;
      const buyBoxSamples = [];
      const skus = [];
      const brandSlots = {}; // mp → resolver slots, for the brand-level byMp

      for (const asin of (brand.asins || [])) {
        mappedAsins.add(asin);
        const a = byAsin[asin];
        if (!a) continue;
        for (const [mp, s] of Object.entries(a.mp || {})) (brandSlots[mp] = brandSlots[mp] || []).push(s);
        const meta = lookupSkuMeta(brand.id, asin);
        // Product name priority: the supplier's own name (set on the Products
        // page) wins, because that's what the brand calls the product. Fall
        // back to the Amazon listing title, then the raw ASIN.
        const supplierName = brand.asinConfig?.[asin]?.supplierName?.trim();
        const displayName  = supplierName || meta.title || brand.asinTitles?.[asin] || '';
        const sku = buildSku(asin, brand.id, a, displayName);
        sku.supplierName = supplierName || null;
        sku.amazonTitle  = meta.title || brand.asinTitles?.[asin] || '';
        sku.imageUrl = imagesByAsin[asin] || meta.imageUrl || null;
        attachSkuFees(sku, feesData, asin, from, to);
        // Sellerboard-covered marketplaces carry their own per-product fees —
        // those win over the daily_fees_asin coverage rule.
        if (a.mp?.[MP_CA]?.sbDays) sku.feesCad = a.mp[MP_CA].resolved.fees;
        if (a.mp?.[MP_US]?.sbDays) sku.feesUsd = a.mp[MP_US].resolved.fees;
        skus.push(sku);
        bUnits += a.units; bUnitsCa += a.units_ca; bUnitsUs += a.units_us;
        bRevCad += a.revenue_cad; bRevUsd += a.revenue_usd;
        bSessions += a.sessions; bPageViews += a.page_views;
        bSpendCad += a.spend_cad; bSpendUsd += a.spend_usd;
        bAttrCad += a.attr_sales_cad; bAttrUsd += a.attr_sales_usd;
        bAdClicks      += a.ad_clicks      || 0;
        bAdImpressions += a.ad_impressions || 0;
        bAdOrders      += a.ad_orders      || 0;
        bRefundedUnits += a.refunded_units    || 0;
        bRefundCad     += a.refund_amount_cad || 0;
        bRefundUsd     += a.refund_amount_usd || 0;
        bRefundCount   += a.refund_count      || 0;
        if (sku.buyBox != null) buyBoxSamples.push(sku.buyBox);
      }

      if (!skus.length) continue;
      const avgBuyBox = buyBoxSamples.length
        ? Math.round(buyBoxSamples.reduce((s, v) => s + v, 0) / buyBoxSamples.length * 100) / 100
        : null;
      const stSummary = pm.presets?.yesterday?.brands?.[brand.id]?.summary || {};

      // Brand-level per-marketplace traffic: sessions summed, Buy Box = mean
      // of the brand's per-ASIN averages (same convention as blended
      // avgBuyBox). Merged into the summary byMp so the marketplace picker
      // scopes traffic like everything else.
      const summaryByMp = brandByMp(brandSlots);
      {
        const bMpTraffic = {};
        for (const sku of skus) for (const [mpKey, m] of Object.entries(sku.byMp || {})) {
          if (m.sessions == null && m.buyBox == null) continue;
          const e = bMpTraffic[mpKey] || (bMpTraffic[mpKey] = { sessions: 0, anySess: false, bb: [] });
          if (m.sessions != null) { e.sessions += m.sessions; e.anySess = true; }
          if (m.buyBox != null) e.bb.push(m.buyBox);
        }
        for (const [mpKey, t] of Object.entries(bMpTraffic)) {
          const e = summaryByMp[mpKey] || (summaryByMp[mpKey] = {
            code: MPreg.codeOf(mpKey) || mpKey, currency: MPreg.currencyOf(mpKey),
            units: 0, sales: 0, adSpend: 0, attributedSales: 0, refunds: 0, refundAmount: 0,
            fees: null, netProfit: null, promo: null, cogsSb: null,
            sellableReturns: null, sellableBasis: null, sellablePct: null,
            source: 'amazon', sbDays: 0, flags: {},
          });
          e.sessions = t.anySess ? t.sessions : null;
          e.buyBox = t.bb.length ? Math.round(t.bb.reduce((s, v) => s + v, 0) / t.bb.length * 100) / 100 : null;
          e.avgCvr = (e.units && e.sessions) ? Math.round(e.units / e.sessions * 10000) / 100 : null;
        }
      }

      resultBrands[brand.id] = {
        summary: {
          units:    bUnits,
          unitsCa:  bUnitsCa, unitsUs: bUnitsUs,
          unitsCad: bUnitsCa, unitsUsd: bUnitsUs,
          revenueCad: Math.round(bRevCad * 100) / 100,
          revenueUsd: Math.round(bRevUsd * 100) / 100,
          sessions:   bSessions   || null,
          pageViews:  bPageViews  || null,
          buyBox:     avgBuyBox,
          avgCvr:     (bUnits && bSessions) ? Math.round(bUnits / bSessions * 10000) / 100 : null,
          refundedUnits:  bRefundedUnits,
          refundAmountCad: Math.round(bRefundCad * 100) / 100,
          refundAmountUsd: Math.round(bRefundUsd * 100) / 100,
          refundCount:    bRefundCount,
          adSummary:  (bSpendCad + bSpendUsd) > 0 || bAdClicks > 0 || bAdImpressions > 0 ? (() => {
            const totalSpend = bSpendCad + bSpendUsd;
            const totalAttr  = bAttrCad + bAttrUsd;
            const totalRev   = bRevCad + bRevUsd;
            return {
              spendCad:           Math.round(bSpendCad * 100) / 100,
              spendUsd:           Math.round(bSpendUsd * 100) / 100,
              attributedSalesCad: Math.round(bAttrCad * 100) / 100,
              attributedSalesUsd: Math.round(bAttrUsd * 100) / 100,
              clicks:      bAdClicks,
              impressions: bAdImpressions,
              orders:      bAdOrders,
              acos:  totalAttr > 0  ? Math.round(totalSpend / totalAttr * 10000) / 100 : null,
              roas:  totalSpend > 0 ? Math.round(totalAttr / totalSpend * 100) / 100 : null,
              // TACOS: ad spend as a share of TOTAL sales (organic + ad-attributed),
              // i.e. ad cost against the whole business rather than just the
              // ad-driven slice. TROAS was dropped 2026-07-14 — Mike's call, it
              // wasn't earning its space next to ROAS.
              tacos: totalRev > 0   ? Math.round(totalSpend / totalRev * 10000) / 100 : null,
              ctr:   bAdImpressions > 0 ? Math.round(bAdClicks / bAdImpressions * 100000) / 1000 : null,
              cpc:   bAdClicks > 0      ? Math.round(totalSpend / bAdClicks * 10000) / 10000 : null,
              adCvr: bAdClicks > 0      ? Math.round(bAdOrders / bAdClicks * 10000) / 100 : null,
            };
          })() : null,
          alerts: stSummary.alerts || {},
          byMp: summaryByMp,
        },
        skus,
      };
    }

    // Safety net: roll any unmapped ASINs into unknown-brand
    let uUnits=0, uCa=0, uUs=0, uRevCad=0, uRevUsd=0;
    const uSkus = [];
    const uSlots = {};
    for (const [asin, a] of Object.entries(byAsin)) {
      if (mappedAsins.has(asin)) continue;
      if (!a.units && !a.revenue_cad && !a.revenue_usd) continue;
      uUnits += a.units; uCa += a.units_ca; uUs += a.units_us;
      uRevCad += a.revenue_cad; uRevUsd += a.revenue_usd;
      for (const [mp, s] of Object.entries(a.mp || {})) (uSlots[mp] = uSlots[mp] || []).push(s);
      uSkus.push(buildSku(asin, 'unknown-brand', a, ''));
    }
    if (uSkus.length > 0) {
      resultBrands['unknown-brand'] = {
        summary: {
          units: uUnits,
          unitsCa: uCa, unitsUs: uUs,
          unitsCad: uCa, unitsUsd: uUs,
          revenueCad: Math.round(uRevCad * 100) / 100,
          revenueUsd: Math.round(uRevUsd * 100) / 100,
          sessions: null, buyBox: null, avgCvr: null, adSummary: null, alerts: {},
          byMp: brandByMp(uSlots),
        },
        skus: uSkus,
      };
    }

    // Top-level financials block — what the tile renderer reads to compute
    // refunds, ad cost, profit. Ad spend + refunds come from daily_metrics
    // (authoritative per-day). amazonFees + serviceFees still come from the
    // preset_metrics cache via passthrough (S&T-sourced financial events).
    let topSpendCad=0, topSpendUsd=0, topRefundCad=0, topRefundUsd=0, topRefundCount=0;
    for (const a of Object.values(byAsin)) {
      topSpendCad     += a.spend_cad           || 0;
      topSpendUsd     += a.spend_usd           || 0;
      topRefundCad    += a.refund_amount_cad   || 0;
      topRefundUsd    += a.refund_amount_usd   || 0;
      topRefundCount  += a.refund_count        || 0;
    }
    // Fees + refunds for the range from daily_fees (Finances API, posted-date
    // semantics — matches Sellerboard). Before daily_fees existed, amazonFees
    // came from a per-preset passthrough and CUSTOM ranges silently got $0
    // fees — overstating profit ~4x (Jul 1-29: $127k shown vs $31k real).
    // Passthrough remains only as a fallback for ranges with no daily_fees
    // rows (pre-backfill history).
    let feeDays = 0;
    let fFeesCad = 0, fFeesUsd = 0, fSvcCad = 0, fSvcUsd = 0;
    let fRefCad = 0, fRefUsd = 0, fRefFeeCad = 0, fRefFeeUsd = 0, fRefCount = 0;
    const fBreakCad = {}, fBreakUsd = {};
    let feeRowsAll = [];
    try {
      const { data: feeRows } = await supabase
        .from('daily_fees').select('*').gte('date', from).lte('date', to);
      feeRowsAll = feeRows || [];
      for (const r of (feeRows || [])) {
        feeDays++;
        fFeesCad += r.fees_cad || 0;           fFeesUsd += r.fees_usd || 0;
        fSvcCad  += r.service_fees_cad || 0;   fSvcUsd  += r.service_fees_usd || 0;
        fRefCad  += r.refund_amount_cad || 0;  fRefUsd  += r.refund_amount_usd || 0;
        fRefFeeCad += r.refund_fees_cad || 0;  fRefFeeUsd += r.refund_fees_usd || 0;
        fRefCount  += r.refund_count || 0;
        for (const [k, v] of Object.entries(r.breakdown_cad || {})) fBreakCad[k] = (fBreakCad[k] || 0) + v;
        for (const [k, v] of Object.entries(r.breakdown_usd || {})) fBreakUsd[k] = (fBreakUsd[k] || 0) + v;
      }
    } catch (e) {
      console.warn('[Metrics] daily_fees read failed — falling back to preset passthrough:', e.message);
    }

    const passthrough = pm.presets?.[presetKey]?.financials || {};
    const r2 = v => Math.round(v * 100) / 100;
    const financials = feeDays > 0 ? {
      CAD: {
        adSpend:      r2(topSpendCad),
        refundAmount: r2(fRefCad),
        amazonFees:   r2(fFeesCad),
        serviceFees:  r2(fSvcCad),
        refundFees:   r2(fRefFeeCad),
        breakdown:    fBreakCad,
      },
      USD: {
        adSpend:      r2(topSpendUsd),
        refundAmount: r2(fRefUsd),
        amazonFees:   r2(fFeesUsd),
        serviceFees:  r2(fSvcUsd),
        refundFees:   r2(fRefFeeUsd),
        breakdown:    fBreakUsd,
      },
      refundCount: fRefCount,
      feeDaysCovered: feeDays,
      feeSource: 'daily_fees',
    } : {
      // No daily_fees coverage for this range. When a preset passthrough
      // exists, use it; when it doesn't (report ranges call this with no
      // presetKey), emit NULL fees — a literal $0 here fabricated profit
      // (the exact $127k-vs-$31k failure this block's fix history documents).
      // Renderers format null as '—'.
      CAD: {
        adSpend:      r2(topSpendCad),
        refundAmount: r2(topRefundCad),
        amazonFees:   passthrough.CAD?.amazonFees   ?? null,
        serviceFees:  passthrough.CAD?.serviceFees  ?? null,
        refundFees:   passthrough.CAD?.refundFees   ?? null,
        breakdown:    passthrough.CAD?.breakdown    || {},
      },
      USD: {
        adSpend:      r2(topSpendUsd),
        refundAmount: r2(topRefundUsd),
        amazonFees:   passthrough.USD?.amazonFees   ?? null,
        serviceFees:  passthrough.USD?.serviceFees  ?? null,
        refundFees:   passthrough.USD?.refundFees   ?? null,
        breakdown:    passthrough.USD?.breakdown    || {},
      },
      refundCount: topRefundCount,
      feeSource: Object.keys(passthrough).length ? 'preset_passthrough' : 'none',
    };

    // Per-marketplace financials, Sellerboard first (account-level fees /
    // refunds / net profit in native currency). Where Sellerboard covers a
    // CA/US day, the legacy CAD/USD block follows it too, so tiles and the
    // byMp view never disagree with each other.
    const finByMp = resolveFinancials({ feeRows: feeRowsAll, sbRows, coverageDates: resolved.coverageDates, from, to });
    for (const [mp, f] of Object.entries(finByMp)) {
      const slots = [];
      for (const a of Object.values(byAsin)) if (a.mp?.[mp]) slots.push(a.mp[mp]);
      const g = aggregateMp(slots);
      f.adSpend = g.adSpend; f.sales = g.sales; f.units = g.units;
      f.code = MPreg.codeOf(mp) || mp;
      delete f.amazonSide; delete f.sellerboardSide;
    }
    financials.byMp = finByMp;
    for (const [mp, cur] of [[MP_CA, 'CAD'], [MP_US, 'USD']]) {
      const f = finByMp[mp];
      if (!f || !f.sbDays) continue;
      financials[cur].amazonFees   = f.amazonFees;
      financials[cur].serviceFees  = f.serviceFees;
      financials[cur].refundAmount = f.refundAmount;
      financials[cur].refundFees   = f.refundFees;
      financials[cur].source       = f.source;
      financials[cur].flags        = f.flags;
    }
    if (Object.values(finByMp).some(f => f.sbDays)) financials.feeSource = `sellerboard+${financials.feeSource}`;

    // Account-level flag roll-up for the header badge: any marketplace where
    // the two sources disagree on the days both have data.
    const accountFlags = {};
    for (const [mp, f] of Object.entries(finByMp)) {
      const slots = [];
      for (const a of Object.values(byAsin)) if (a.mp?.[mp]) slots.push(a.mp[mp]);
      const g = aggregateMp(slots);
      const merged = { ...g.flags, ...Object.fromEntries(Object.entries(f.flags || {}).map(([k, v]) => [k === 'amazonFees' ? 'fees' : k, v])) };
      if (Object.keys(merged).length) accountFlags[mp] = merged;
    }

    const fmtD = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' });
    return {
      from, to,
      label: `${fmtD(from)} – ${fmtD(to)}`,
      startDate: from, endDate: to,
      brands: resultBrands,
      financials,
      // Fee-coverage signal: distinct days with per-ASIN fee rows vs days in
      // range. Frontend flags partial coverage instead of showing a fee-less
      // fake margin (backfill may not have reached the whole range yet).
      feesDays: feesData.days,
      rangeDays: Math.round((new Date(to) - new Date(from)) / 86400000) + 1,
      // Multi-marketplace + source-of-truth metadata (see sync/metricsResolver):
      // marketplaces present in this range, Sellerboard coverage per
      // marketplace, and account-level flags where the sources disagree.
      marketplaces: resolved.marketplaces.map(mp => ({ id: mp, code: MPreg.codeOf(mp) || mp, currency: MPreg.currencyOf(mp), label: MPreg.byId(mp)?.label || mp })),
      sources: { sellerboard: resolved.coverage },
      flags: accountFlags,
      // Ad-sales attribution window. 7d everywhere (decision 2026-08-13);
      // rows before 2026-05-08 predate the 7d backfill and fall back to 14d
      // per row, so ranges touching that boundary are 'mixed'.
      adAttribution: to < AD_ATTR_7D_SINCE ? '14d' : (from < AD_ATTR_7D_SINCE ? 'mixed' : '7d'),
      // A source read failed mid-build: served once, never cached or baked.
      ...(degraded.length ? { degraded } : {}),
    };
}

// Thin wrapper — keep the route stable while the aggregation is callable from sync code too.
app.get('/api/metrics', async (req, res) => {
  const { from, to } = req.query;
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ error: 'from and to params required (YYYY-MM-DD)' });
  }
  if (from > to) return res.status(400).json({ error: 'from must be ≤ to' });
  try {
    const result = await buildBrandMetricsForRange(from, to, req.query.presetKey);
    res.json(result);
  } catch (err) {
    console.error('[Metrics] Custom range error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Rebuild preset_metrics summaries from daily_metrics. Fixes drift between the
// S&T-sourced preset cache (which silently fails for many brands → $0 on brand
// cards) and the live daily_metrics totals (which the report uses). Per-brand
// summary + sales/traffic SKU fields get overwritten; ad clicks/impressions/
// orders (not yet in daily_metrics) and metadata (titles, image URLs) are
// preserved from the existing cache.
// ── Preset watchdog (2026-12-04) ──────────────────────────────────────────
// Every 15 min (+ after a failed sync rebuild, + when the serving guard had
// to build live): every preset must be a real rebuild, cover today's dates,
// be newer than the last sync, and Yesterday must match a fresh live build
// (units + sales per currency, money max($25, 1%), units max(2, 1%)). Any
// miss → rebuild → re-check; still bad → Slack alert (max one per 3h).
let presetHealthState = { ok: null, checkedAt: null, issues: [], healed: [], lastAlertAt: null };
function presetTotals(preset) {
  const t = { units: 0, sales: {} };
  for (const bm of Object.values(preset?.brands || {})) {
    for (const m of Object.values(bm?.summary?.byMp || {})) {
      t.units += m.units || 0;
      t.sales[m.currency] = (t.sales[m.currency] || 0) + (m.sales || 0);
    }
  }
  return t;
}
async function presetIssues({ integrity = true } = {}) {
  const { getAllPresetRanges } = require('./sync/amazon');
  const ranges = getAllPresetRanges();
  blobCache.presets = null;
  const pm = await loadPresetMetrics();
  const issues = [];
  for (const [key, r] of Object.entries(ranges)) {
    const p = pm.presets?.[key];
    if (!presetStore.presetIsValid(p)) issues.push(`${key}: missing or placeholder`);
    else if (p.startDate !== r.startDate || p.endDate !== r.endDate) issues.push(`${key}: covers ${p.startDate}..${p.endDate}, expected ${r.startDate}..${r.endDate}`);
    else if (pm.lastSync && (!p.rebuiltAt || p.rebuiltAt < pm.lastSync)) issues.push(`${key}: not rebuilt since the last sync`);
  }
  if (integrity && !issues.some(i => i.startsWith('yesterday'))) {
    const r = ranges.yesterday;
    const live = await buildBrandMetricsForRange(r.startDate, r.endDate, 'yesterday', { fresh: true });
    if (!live.degraded?.length) {
      const a = presetTotals(pm.presets.yesterday), b = presetTotals(live);
      if (Math.abs(a.units - b.units) > Math.max(2, b.units * 0.01)) issues.push(`yesterday: ${a.units} units stored vs ${b.units} live`);
      for (const cur of new Set([...Object.keys(a.sales), ...Object.keys(b.sales)])) {
        const x = a.sales[cur] || 0, y = b.sales[cur] || 0;
        if (Math.abs(x - y) > Math.max(25, Math.abs(y) * 0.01)) issues.push(`yesterday: ${cur} ${x.toFixed(2)} stored vs ${y.toFixed(2)} live`);
      }
    }
  }
  return issues;
}
async function presetWatchdog(reason = 'cron') {
  if (syncState.status === 'syncing' || presetRebuildRunning) return presetHealthState;
  const first = await presetIssues();
  let remaining = first;
  if (first.length) {
    console.warn(`[PresetWatchdog:${reason}] ${first.length} issue(s): ${first.join('; ')} — rebuilding`);
    try {
      await rebuildPresetSummariesFromDaily(`Watchdog-${reason}`);
      presetRebuildState = { ok: true, at: new Date().toISOString(), error: null };
    } catch (e) {
      presetRebuildState = { ok: false, at: new Date().toISOString(), error: e.message };
    }
    remaining = await presetIssues({ integrity: false });
  }
  const now = new Date().toISOString();
  presetHealthState = { ...presetHealthState, ok: remaining.length === 0, checkedAt: now, issues: remaining, healed: first.filter(i => !remaining.includes(i)) };
  if (remaining.length) {
    console.error(`[PresetWatchdog:${reason}] UNRESOLVED: ${remaining.join('; ')}`);
    const last = presetHealthState.lastAlertAt ? Date.parse(presetHealthState.lastAlertAt) : 0;
    if (Date.now() - last > 3 * 3600 * 1000) {
      presetHealthState.lastAlertAt = now;
      const { postSlackAlert } = require('./slack/alert');
      await postSlackAlert(':rotating_light: *Dashboard period numbers could not be rebuilt*\nThe app is serving the last good numbers (or building them live). Automatic retries continue every 15 minutes.', remaining.join('\n')).catch(() => {});
    }
  } else if (first.length) {
    console.log(`[PresetWatchdog:${reason}] healed: ${first.join('; ')}`);
  }
  return presetHealthState;
}

// One rebuild at a time (sync, watchdog, promo-credit edits and the manual
// endpoint can all ask): calls queue behind the running one.
let rebuildChain = Promise.resolve();
let presetRebuildRunning = false;
function rebuildPresetSummariesFromDaily(tag = 'PresetRebuild', opts = {}) {
  const run = rebuildChain.then(async () => {
    presetRebuildRunning = true;
    try { return await rebuildPresetsInner(tag, opts); }
    finally { presetRebuildRunning = false; }
  });
  rebuildChain = run.catch(() => {});
  return run;
}

// base: the sync's freshly built S&T presets (merge source for alerts,
// titles, images, status, financials) — never published as-is.
// Per preset: up to 3 build attempts; a preset that still fails keeps its
// last good stored version (nothing written) and the rebuild reports it.
async function rebuildPresetsInner(tag = 'PresetRebuild', { base = null } = {}) {
  // ALL presets, not getPresetRanges()' five. That cap limits S&T API reports
  // per sync; this reads daily_metrics, so it costs nothing extra. Reusing the
  // cap left last14d/last60d/last90d/ytd — all offered in the UI — permanently
  // at $0 for every brand, looking like real reported figures.
  const { getAllPresetRanges } = require('./sync/amazon');
  const ranges = getAllPresetRanges();

  blobCache.presets = null;
  const stored = await loadPresetMetrics();
  const existingPm = base
    ? { ...stored, ...base, presets: { ...(stored.presets || {}), ...(base.presets || {}) } }
    : stored;
  const updatedPresets = { ...(existingPm.presets || {}) };
  const rebuilt = [], failed = [];

  for (const [presetKey, range] of Object.entries(ranges)) {
    const from = range.startDate, to = range.endDate;
    console.log(`[${tag}] Rebuilding ${presetKey} (${from} → ${to})...`);

    // fresh: the rebuild runs right after sync writes — a cached range here
    // would bake up-to-2-min-stale data into the presets everyone reads.
    let built = null, lastErr = null;
    for (let attempt = 1; attempt <= 3 && !built; attempt++) {
      try {
        const b = await buildBrandMetricsForRange(from, to, presetKey, { fresh: true });
        if (b.degraded?.includes('sellerboard')) throw new Error('Sellerboard rows unavailable (degraded build)');
        built = b;
      } catch (e) {
        lastErr = e;
        console.warn(`[${tag}] ${presetKey} build attempt ${attempt}/3 failed: ${e.message}`);
        if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 10000));
      }
    }
    if (!built) {
      failed.push(`${presetKey}: ${lastErr?.message || 'unknown'}`);
      console.error(`[${tag}] ${presetKey}: rebuild failed — the last good stored version stays published`);
      continue;
    }
    const existingPreset = existingPm.presets?.[presetKey] || { brands: {} };
    const mergedBrands = {};

    // Preserve ad fields (clicks/impressions/orders/cpc/ctr/adCvr) — those aren't
    // in daily_metrics yet (see Build Log: "Extend daily + 15-min ad syncs to
    // persist clicks, impressions, orders"). Until that ships, the Ads merge
    // step in runFullSync is the only source of those values.
    for (const [brandId, newBm] of Object.entries(built.brands || {})) {
      const oldBm = existingPreset.brands?.[brandId] || {};
      const oldSkuByAsin = Object.fromEntries((oldBm.skus || []).map(s => [s.asin, s]));

      const mergedSkus = (newBm.skus || []).map(newSku => {
        const oldSku = oldSkuByAsin[newSku.asin] || {};
        return {
          ...newSku,
          // Prefer daily_metrics-sourced ad fields (now persisted as of
          // 2026-06-30 migration); fall back to cached values only when
          // daily_metrics has no data for that ASIN.
          adClicks:      newSku.adClicks      ?? oldSku.adClicks      ?? null,
          adImpressions: newSku.adImpressions ?? oldSku.adImpressions ?? null,
          adOrders:      newSku.adOrders      ?? oldSku.adOrders      ?? null,
          cpc:           newSku.cpc           ?? oldSku.cpc           ?? null,
          ctr:           newSku.ctr           ?? oldSku.ctr           ?? null,
          adCvr:         newSku.adCvr         ?? oldSku.adCvr         ?? null,
          acos:          newSku.acos          ?? oldSku.acos          ?? null,
          roas:          newSku.roas          ?? oldSku.roas          ?? null,
          // Metadata: prefer existing title/image (set during SP-API listings sync)
          title:         oldSku.title || newSku.title || '',
          imageUrl:      oldSku.imageUrl || newSku.imageUrl || null,
          // Listing status from existing (set by listings sync)
          status:        oldSku.status || 'active',
          sellerSku:     oldSku.sellerSku || '',
          marketplace:   oldSku.marketplace || newSku.marketplace || 'CA',
        };
      });

      // Merge brand adSummary: prefer daily_metrics-sourced values (now
      // including clicks/impressions/orders), fall back to old cache only
      // when daily_metrics has nothing for that brand.
      const oldAd = oldBm.summary?.adSummary || null;
      const newAd = newBm.summary?.adSummary || null;
      let mergedAd = null;
      if (newAd) {
        mergedAd = {
          ...newAd,
          clicks:      newAd.clicks      ?? oldAd?.clicks      ?? null,
          impressions: newAd.impressions ?? oldAd?.impressions ?? null,
          orders:      newAd.orders      ?? oldAd?.orders      ?? null,
          acos:        newAd.acos        ?? oldAd?.acos        ?? null,
          roas:        newAd.roas        ?? oldAd?.roas        ?? null,
          ctr:         newAd.ctr         ?? oldAd?.ctr         ?? null,
          cpc:         newAd.cpc         ?? oldAd?.cpc         ?? null,
          adCvr:       newAd.adCvr       ?? oldAd?.adCvr       ?? null,
        };
      } else if (oldAd) {
        mergedAd = oldAd;
      }

      mergedBrands[brandId] = {
        summary: {
          ...newBm.summary,
          adSummary: mergedAd,
          // Preserve alerts (suppressedListings, lostBuyBox) — set by listings sync
          alerts: oldBm.summary?.alerts || newBm.summary?.alerts || {},
        },
        skus: mergedSkus,
      };
    }

    // Carry forward any brands present in the old preset that the new aggregation
    // didn't produce (rare — usually means no daily_metrics rows for that brand).
    // Stamped carriedOver so consumers can distinguish "last known data" from
    // current data — unmarked, a dormant brand's card silently showed stale
    // numbers as if fresh, forever.
    for (const [brandId, oldBm] of Object.entries(existingPreset.brands || {})) {
      if (!mergedBrands[brandId]) {
        mergedBrands[brandId] = {
          ...oldBm,
          summary: { ...(oldBm.summary || {}), carriedOver: true },
        };
      }
    }

    updatedPresets[presetKey] = {
      ...existingPreset,
      label:     range.label,
      startDate: range.startDate,
      endDate:   range.endDate,
      brands:    mergedBrands,
      rebuiltAt: new Date().toISOString(),   // marks a real rebuild (the save gate + serving guard key off it)
    };
    rebuilt.push(presetKey);
  }

  // Only rebuilt presets are written; a failed one keeps its stored version.
  const toWrite = Object.fromEntries(rebuilt.map(k => [k, updatedPresets[k]]));
  const meta = { ...existingPm };
  delete meta.presets;
  const saved = await savePresetMetrics({ ...meta, presets: toWrite });   // throws if a write fails
  console.log(`[${tag}] Done — rebuilt ${rebuilt.length}/${Object.keys(ranges).length} presets from daily_metrics${failed.length ? ` (FAILED: ${failed.join('; ')})` : ''}`);
  if (failed.length) throw new Error(`rebuild incomplete — ${failed.join('; ')}`);
  return { rebuilt, written: saved.written, rejected: saved.rejected };
}

// Manual trigger: rebuild preset summaries from daily_metrics without running a full sync.
// Useful for verifying the fix without burning SP-API quota.
// Preset health: run the watchdog now and return its verdict.
app.post('/api/presets/check', async (req, res) => {
  try { res.json(await presetWatchdog('manual')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sync/rebuild-presets', async (req, res) => {
  try {
    const result = await rebuildPresetSummariesFromDaily('ManualRebuild');
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[ManualRebuild] error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Brand report config (per-brand section toggles) ───────────────────────────
// Phase 1 — Stream B1. Lets each brand hide specific sections of the brand
// report. Default = nothing hidden (every section visible). Section keys
// are advisory — the renderer ignores ones it doesn't know about, so adding
// a new section in code is safe without a migration.
//
// Schema (sql/brand-report-configs.sql):
//   brand_id (PK), hidden_sections (jsonb array of strings), updated_at

const REPORT_SECTION_KEYS = [
  'executive_summary',    // AI-generated narrative
  'headline_tiles',       // revenue/units/sessions/CVR/buy box
  'sales_trend',          // 30-day daily chart vs comparison
  'ytd_chart',            // current year vs prior year
  'top_sellers',          // top 10 products by revenue
  'revenue_share_pie',    // revenue share by ASIN — OPTIONAL, off by default
  'ad_trend',             // ad sales vs organic chart
  'ad_summary',           // TACOS / TROAS / ACOS / ROAS / CTR / CPC
  'refunds',              // returns & refunds: units, $, rate, top-refunded ASINs
  'inventory_status',     // days of cover, stockouts, inbound
  'per_asin_detail',      // full paginated per-ASIN table
];

// Sections hidden on a fresh brand. The section stays fully built and
// available — it's just off by default, so turning it back on for a brand is
// a config change rather than a code change.
//   inventory_status — Mike 2026-07-14: useful internally, not what brands
//   want in their monthly report. Kept for a future internal/ops view.
// Off for a fresh brand. Both are built and working — they're opt-in, not
// unfinished. inventory_status: useful internally, not what brands want in a
// monthly report (Mike). revenue_share_pie: the first OPTIONAL section, outside
// the standard report — turn it on per brand from the report sidebar.
const DEFAULT_HIDDEN_SECTIONS = ['inventory_status', 'revenue_share_pie'];

// Structural sections. Fixed in place AND always on (Mike, 2026-07-15): they
// can't be dragged and have no on/off toggle. A report without its summary or
// its per-ASIN table isn't a variant of the report — it's a different document.
const PINNED_FIRST_SECTION = 'executive_summary';
const PINNED_LAST_SECTION  = 'per_asin_detail';
const PINNED_SECTIONS = [PINNED_FIRST_SECTION, PINNED_LAST_SECTION];

const MOVABLE_SECTION_KEYS = REPORT_SECTION_KEYS.filter(k => !PINNED_SECTIONS.includes(k));

/**
 * Resolve a brand's stored section order into the real render order.
 *
 * Defensive on both ends:
 * - Drops unknown keys and any pinned section that leaked into the stored array,
 *   so a stale or hand-edited row can't float the summary into the middle.
 * - APPENDS any movable section missing from the stored order, so adding a new
 *   section later doesn't need every brand's row rewritten — and, more
 *   importantly, a stale order can't make a new section silently invisible.
 */
function resolveSectionOrder(storedOrder) {
  const stored = Array.isArray(storedOrder) ? storedOrder : [];
  const clean  = stored.filter(k => MOVABLE_SECTION_KEYS.includes(k));
  const seen   = new Set(clean);
  const missing = MOVABLE_SECTION_KEYS.filter(k => !seen.has(k));
  return [...new Set([...clean, ...missing])];
}

/** Full render order: summary pinned first, per-ASIN pinned last. */
function fullSectionOrder(storedOrder) {
  return [PINNED_FIRST_SECTION, ...resolveSectionOrder(storedOrder), PINNED_LAST_SECTION];
}

function defaultBrandReportConfig(brandId) {
  return { brand_id: brandId, hidden_sections: [...DEFAULT_HIDDEN_SECTIONS], updated_at: null };
}

// GET — return a brand's config, or defaults if no row.
app.get('/api/brand-report-config/:brandId', async (req, res) => {
  const { brandId } = req.params;
  try {
    const { data, error } = await supabase
      .from('brand_report_configs')
      .select('brand_id, hidden_sections, updated_at')
      .eq('brand_id', brandId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    res.json({
      ...defaultBrandReportConfig(brandId),
      ...(data || {}),
      available_sections: REPORT_SECTION_KEYS,
    });
  } catch (err) {
    console.error('[BrandReportConfig] GET error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT — upsert. Body: { hidden_sections: ['ytd_chart', 'ad_trend', ...] }
// Unknown keys are tolerated (renderer ignores them); we just normalize
// and persist whatever the caller sent.
app.put('/api/brand-report-config/:brandId', async (req, res) => {
  const { brandId } = req.params;
  const body = req.body || {};
  if (!Array.isArray(body.hidden_sections)) {
    return res.status(400).json({ error: 'hidden_sections must be an array of strings' });
  }
  const hidden = [...new Set(body.hidden_sections.filter(s => typeof s === 'string'))];

  // Reject rather than silently strip: a caller trying to hide the summary or
  // the per-ASIN table has a wrong idea about the report, and quietly ignoring
  // it would let that wrong idea persist while appearing to work.
  const pinnedHidden = hidden.filter(s => PINNED_SECTIONS.includes(s));
  if (pinnedHidden.length) {
    return res.status(400).json({ error: `These sections are always on and cannot be hidden: ${pinnedHidden.join(', ')}` });
  }
  const unknown = hidden.filter(s => !REPORT_SECTION_KEYS.includes(s));
  if (unknown.length) {
    return res.status(400).json({ error: `Unknown section(s): ${unknown.join(', ')}` });
  }

  // section_order is optional — a client that only toggles visibility shouldn't
  // have to send an order, and must not wipe the stored one by omitting it.
  //
  // An EMPTY array is stored as-is rather than expanded, because "no custom
  // order" and "an explicit order that happens to match the default" only look
  // identical until a new section is added: the empty one puts it in its
  // natural position, an explicit one appends it to the end. A brand that never
  // customised should get the natural position.
  let orderPatch = {};
  if (body.section_order !== undefined) {
    if (!Array.isArray(body.section_order)) {
      return res.status(400).json({ error: 'section_order must be an array of strings' });
    }
    orderPatch = { section_order: body.section_order.length ? resolveSectionOrder(body.section_order) : [] };
  }

  try {
    const { brands } = await loadBrands();
    if (!brands.find(b => b.id === brandId)) {
      return res.status(404).json({ error: `Brand '${brandId}' not found` });
    }
    const { data, error } = await supabase
      .from('brand_report_configs')
      .upsert(
        { brand_id: brandId, hidden_sections: hidden, ...orderPatch, updated_at: new Date().toISOString() },
        { onConflict: 'brand_id' }
      )
      .select()
      .single();
    if (error) {
      if (/section_order/i.test(String(error.message))) {
        return res.status(503).json({ error: 'Run sql/brand-report-section-order.sql first — the section_order column is missing.' });
      }
      throw new Error(error.message);
    }
    res.json({
      success: true, ...data,
      available_sections: REPORT_SECTION_KEYS,
      movable_sections:   MOVABLE_SECTION_KEYS,
      pinned_sections:    PINNED_SECTIONS,
    });
  } catch (err) {
    console.error('[BrandReportConfig] PUT error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// One-shot: insert an empty config row for every brand that doesn't already
// have one. Idempotent — re-running is safe. Useful after the initial
// migration so every brand has a row even if nobody's toggled anything.
app.post('/api/brand-report-config/seed-defaults', async (req, res) => {
  try {
    const { brands } = await loadBrands();
    const realBrands = brands.filter(b => b.id && b.id !== 'unknown-brand');
    if (!realBrands.length) return res.json({ seeded: 0, message: 'no brands to seed' });

    const { data: existing, error: readErr } = await supabase
      .from('brand_report_configs')
      .select('brand_id');
    if (readErr) throw new Error(readErr.message);

    const have = new Set((existing || []).map(r => r.brand_id));
    const missing = realBrands.filter(b => !have.has(b.id));
    if (missing.length === 0) {
      return res.json({ seeded: 0, message: 'all brands already have configs' });
    }
    const rows = missing.map(b => ({
      brand_id: b.id,
      hidden_sections: [...DEFAULT_HIDDEN_SECTIONS],
      updated_at: new Date().toISOString(),
    }));
    const { error: insertErr } = await supabase
      .from('brand_report_configs')
      .insert(rows);
    if (insertErr) throw new Error(insertErr.message);
    res.json({ seeded: rows.length, brand_ids: rows.map(r => r.brand_id) });
  } catch (err) {
    console.error('[BrandReportConfig] seed error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Report period resolution ─────────────────────────────────────────────────
// Single source of truth for turning a ?period= preset (or explicit from/to)
// into a date window PLUS its comparison window. Both the dataset endpoint and
// the AI-summary endpoint call this, so their cache keys always agree.
//
// Calendar presets (lastMonth / mtd) compare against the PRIOR CALENDAR MONTH,
// not "the same number of days immediately before". Comparing June 1-30 against
// May 2-31 would be wrong — it should be May 1-31. Rolling presets (last7d etc)
// keep the same-length-immediately-prior behaviour, which is correct for them.
//
// Default is lastMonth: that's the report RMC actually sends brands.
const REPORT_ROLLING_DAYS = { last7d: 7, last14d: 14, last30d: 30, last90d: 90 };

// These dates arrive straight from user input, so they're validated rather than
// trusted. A malformed date silently becoming Invalid Date would produce a
// report full of confident nonsense — the failure mode this codebase keeps
// hitting. Throws {status:400} for the route to surface.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseReportDate(value, label) {
  if (!ISO_DATE_RE.test(String(value || ''))) {
    const e = new Error(`${label} must be a date in YYYY-MM-DD format`); e.status = 400; throw e;
  }
  const d = new Date(`${value}T12:00:00Z`);
  if (isNaN(d.getTime())) { const e = new Error(`${label} is not a real date`); e.status = 400; throw e; }
  // Round-trip catches 2026-02-31 and friends, which Date happily rolls over.
  if (d.toISOString().split('T')[0] !== value) {
    const e = new Error(`${label} is not a real date (${value})`); e.status = 400; throw e;
  }
  return value;
}

function resolveReportPeriod(query = {}) {
  const msDay  = 86400000;
  const fmtISO = d => d.toISOString().split('T')[0];
  const utc    = (y, m, d) => new Date(Date.UTC(y, m, d));

  // Explicit from/to always wins.
  if (query.from && query.to) {
    const from = parseReportDate(query.from, 'from');
    const to   = parseReportDate(query.to,   'to');
    if (from > to) { const e = new Error('from must be on or before to'); e.status = 400; throw e; }

    let compFrom, compTo;
    if (query.compFrom || query.compTo) {
      // A custom comparison needs BOTH ends — half of one would silently fall
      // back to the default window and compare against something the caller
      // never asked for.
      if (!query.compFrom || !query.compTo) {
        const e = new Error('compFrom and compTo must be provided together'); e.status = 400; throw e;
      }
      compFrom = parseReportDate(query.compFrom, 'compFrom');
      compTo   = parseReportDate(query.compTo,   'compTo');
      if (compFrom > compTo) { const e = new Error('compFrom must be on or before compTo'); e.status = 400; throw e; }
    } else {
      // Default: the same-length window immediately before.
      const days = Math.round((new Date(to) - new Date(from)) / msDay) + 1;
      compTo   = fmtISO(new Date(new Date(from) - msDay));
      compFrom = fmtISO(new Date(new Date(compTo) - (days - 1) * msDay));
    }
    return { from, to, compFrom, compTo, preset: 'custom' };
  }

  // from/to only make sense as a pair.
  if (query.from || query.to) {
    const e = new Error('from and to must be provided together'); e.status = 400; throw e;
  }

  const preset = query.period || 'lastMonth';
  // PST calendar, not UTC: every daily_metrics date is a PST day. With UTC
  // parts, the 16:00-24:00 PST window (when UTC is a day ahead) shifted every
  // rolling preset by a day, made MTD read ~$0 at month-end, and rolled the
  // default lastMonth report a month early for the last hours of each month —
  // then froze the wrong period into saved snapshots.
  const [y, mHuman, d] = pstDateStr().split('-').map(Number);
  const m = mHuman - 1; // 0-based month for the utc() calendar helper

  if (preset === 'lastMonth') {
    // Full previous calendar month; compare to the month before that.
    const from     = fmtISO(utc(y, m - 1, 1));
    const to       = fmtISO(utc(y, m, 0));      // day 0 = last day of prev month
    const compFrom = fmtISO(utc(y, m - 2, 1));
    const compTo   = fmtISO(utc(y, m - 1, 0));
    return { from, to, compFrom, compTo, preset };
  }

  if (preset === 'mtd') {
    // 1st of this month → today; compare to the same span of last month.
    const from     = fmtISO(utc(y, m, 1));
    const to       = fmtISO(utc(y, m, d));
    const compFrom = fmtISO(utc(y, m - 1, 1));
    const lastMonthEnd = utc(y, m, 0).getUTCDate();   // clamp: Mar 31 → Feb 28
    const compTo   = fmtISO(utc(y, m - 1, Math.min(d, lastMonthEnd)));
    return { from, to, compFrom, compTo, preset };
  }

  // Rolling windows, ending PST-yesterday (today is always partial).
  const days = REPORT_ROLLING_DAYS[preset] || 30;
  const to       = pstSubtractDays(pstDateStr(), 1);
  const from     = pstSubtractDays(to, days - 1);
  const compTo   = pstSubtractDays(from, 1);
  const compFrom = pstSubtractDays(compTo, days - 1);
  return { from, to, compFrom, compTo, preset };
}

// Download-filename label for the covered range: an exact calendar month reads
// "July 2026"; any other range spells out the dates (Mike, 2026-08-06).
const REPORT_MONTH_NAMES = ['January','February','March','April','May','June',
  'July','August','September','October','November','December'];
function reportRangeLabel(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(ty, tm, 0)).getUTCDate(); // day 0 of next month
  if (fy === ty && fm === tm && fd === 1 && td === monthEnd) {
    return `${REPORT_MONTH_NAMES[fm - 1]} ${fy}`;
  }
  if (fy === ty) return `${REPORT_MONTH_NAMES[fm - 1]} ${fd} to ${REPORT_MONTH_NAMES[tm - 1]} ${td}, ${fy}`;
  return `${REPORT_MONTH_NAMES[fm - 1]} ${fd}, ${fy} to ${REPORT_MONTH_NAMES[tm - 1]} ${td}, ${ty}`;
}

// ── Brand report PDF export (Phase 2 slice 2.4) ──────────────────────────────
// Server-side PDF render using Puppeteer (same pattern as the PO Builder PDF
// path). Navigates headless Chrome to the brand-report page with ?print=1
// (which hides nav + toolbar via CSS), waits for charts + summary to finish
// rendering (window.reportReady flag), then returns the PDF buffer.
// Core PDF generation, shared by the team route below and the brand portal
// (portal/routes.js) — extracted so the portal reuses the exact pipeline
// rather than a parallel one that could drift.
async function generateBrandReportPdf({ brandId, period, from, to, compFrom, compTo }) {
  from = from || ''; to = to || '';
  compFrom = compFrom || ''; compTo = compTo || '';
  // Only default the preset when there's no custom range. Setting `period`
  // alongside from/to makes the page resolve the preset and ignore the dates,
  // so the PDF would quietly cover a different period than what's on screen.
  const effPeriod = (from && to) ? '' : (period || 'last30d');

  // Resolve brand name for the download filename. Don't 404 here — if the
  // dataset endpoint can render, we should be able to PDF it too.
  const { brands } = await loadBrands();
  const brand = brands.find(b => b.id === brandId);
  const brandName = brand?.name || brandId;

  // Build the in-app URL Puppeteer will navigate to. We hit localhost
  // (same Node process) so there's no network round-trip; auth bypassed.
  const port = process.env.PORT || 3000;
  const params = new URLSearchParams({ brand: brandId, print: '1' });
  if (effPeriod) params.set('period', effPeriod);
  if (from)   params.set('from', from);
  if (to)     params.set('to',   to);
  if (compFrom) params.set('compFrom', compFrom);
  if (compTo)   params.set('compTo',   compTo);
  const url = `http://127.0.0.1:${port}/brand-report.html?${params}`;

  const pdfData = await withPdfPage(async (page) => {
    // Attach Basic Auth up front on loopback requests. page.authenticate()
    // waits for a 401 challenge that never comes: since Google sign-in, the
    // team gate 302s unauthenticated HTML navigations to the login page, so
    // Chrome would render team-login.html and reportReady never fires.
    // Scoped to 127.0.0.1 — the page also loads fonts.googleapis/jsdelivr,
    // which must not receive our credentials.
    // Internal token, not Basic — survives TEAM_BASIC_AUTH=off. Scoped to
    // loopback requests only; CDN subresources never see it.
    await page.setRequestInterception(true);
    page.on('request', r => {
      const sameOrigin = r.url().startsWith(`http://127.0.0.1:${port}/`);
      r.continue(sameOrigin ? { headers: { ...r.headers(), 'x-internal-token': INTERNAL_API_TOKEN } } : undefined);
    });

    // Diagnostics: keep the page's own errors so a failed render names its
    // cause instead of a blind timeout (2026-11-04 — "Waiting failed: 120000ms
    // exceeded" told us nothing).
    const pageLog = [];
    page.on('pageerror', e => pageLog.push(`pageerror: ${String(e?.message || e).slice(0, 300)}`));
    page.on('console', m => { if (m.type() === 'error') pageLog.push(`console: ${m.text().slice(0, 300)}`); });
    page.on('requestfailed', r => pageLog.push(`requestfailed: ${r.url().slice(0, 140)} ${r.failure()?.errorText || ''}`));

    await page.setViewport({ width: 1100, height: 1600, deviceScaleFactor: 1.5 });
    // domcontentloaded, NOT networkidle0: the page fires its dataset/summary
    // fetches on load, and a slow query keeps the network busy past the nav
    // timeout — networkidle0 then throws "Navigation timeout exceeded" before
    // reportReady ever gets a chance. Readiness is signaled explicitly below.
    // 60s: the page's scripts are now self-hosted (/vendor), so navigation is
    // loopback-only — but Render's half CPU can still be slow under load, and
    // a nav timeout kills the export where a slow one just takes longer.
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Wait until the report HTML JS signals it's done rendering charts +
    // the executive summary (window.reportReady, set after render()), or the
    // page itself reports a failure — both the render() catch ("Render
    // failed") and the init catch ("Failed to load") — so a dead report
    // surfaces its message instead of burning the full timeout.
    try {
      await page.waitForFunction(
        `window.reportReady === true || /Render failed|Failed to load/.test(document.getElementById('loading')?.textContent || '')`,
        { timeout: 120000 }
      );
    } catch (e) {
      const state = await page.evaluate(() => ({
        loading: (document.getElementById('loading')?.textContent || '').trim().slice(0, 200),
        ready: window.reportReady,
      })).catch(() => ({}));
      throw new Error(`Report never became ready. loading="${state.loading}" ready=${state.ready}. Page log: ${pageLog.slice(-6).join(' | ') || '(empty)'}`);
    }
    const renderErr = await page.evaluate(() => {
      if (window.reportReady === true) return null;
      return (document.getElementById('loading')?.textContent || '').trim();
    });
    if (renderErr) throw new Error(`Report page failed to render: ${renderErr}${pageLog.length ? ` | Page log: ${pageLog.slice(-6).join(' | ')}` : ''}`);

    // Tiny extra beat for layout to settle (chart animations are disabled
    // globally in print mode).
    await new Promise(r => setTimeout(r, 150));

    return page.pdf({
      format: 'Letter',
      printBackground: true,
      margin: { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' },
    });
  });

  // Real brand name + human period, e.g. "Zellies - July 2026.pdf". Presets
  // resolve to their concrete dates so "last month" names the month it covered.
  const range    = (from && to) ? { from, to } : resolveReportPeriod({ period: effPeriod });
  const safeName = String(brandName).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim() || brandId;
  const filename = `${safeName} - ${reportRangeLabel(range.from, range.to)}.pdf`;

  return { pdfData: Buffer.isBuffer(pdfData) ? pdfData : Buffer.from(pdfData), filename };
}

// Fire-and-forget Chrome pre-warm: the report page pings this on load so
// the shared headless browser is already running by the time Export is
// clicked — the cold launch costs 10-20s on Render's half CPU.
app.get('/api/pdf-warm', (req, res) => {
  getSharedBrowser().catch(e => console.warn('[PdfWarm] launch failed:', e.message));
  res.json({ warming: true });
});

app.get('/api/brand-report-pdf/:brandId', async (req, res) => {
  try {
    console.log(`[BrandReportPDF] start rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
    const { pdfData, filename } = await generateBrandReportPdf({
      brandId: req.params.brandId,
      period: req.query.period,
      from: req.query.from, to: req.query.to,
      compFrom: req.query.compFrom, compTo: req.query.compTo,
    });

    // NOTE: generating a PDF no longer creates a history row. Saving is now an
    // explicit action (POST /api/brand-report-archives/:brandId) so the history
    // is a list of kept records rather than a log of every render — you can
    // download a PDF to eyeball it without polluting the record.

    console.log(`[BrandReportPDF] done rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdfData);
  } catch (err) {
    console.error('[BrandReportPDF] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Saved reports ────────────────────────────────────────────────────────────
// Snapshot format version. A saved report freezes its data but is rendered by
// whatever the renderer looks like at view time — so if the report's shape
// changes (a section added, a field renamed, a metric recomputed), an old
// snapshot can be rendered by code expecting fields it doesn't have.
//
// Stamping the version into the snapshot means a future renderer can detect an
// old format and either render it faithfully or say plainly that it was saved
// under an earlier report format — rather than silently showing something wrong.
//
// BUMP THIS whenever the dataset shape changes in a way an older snapshot
// wouldn't satisfy.
const REPORT_SCHEMA_VERSION = 1;

// A saved report is a POINT-IN-TIME RECORD: the numbers and the summary frozen
// at the moment it was saved. That's the opposite of the live view on purpose —
// a record of a period shouldn't move afterwards just because the data did.
// (Nothing here sends anything; saving and sending are unrelated.)
//
// Live view  → /api/brand-report-dataset (always fresh, free, no snapshot)
// Saved report → this table (immutable, what the client actually got)

// List saved reports for a brand (newest first). Snapshot bodies are excluded
// so the dropdown stays light — fetch a single report to get its snapshot.
app.get('/api/brand-report-archives/:brandId', async (req, res) => {
  const { brandId } = req.params;
  const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
  try {
    const { data, error } = await supabase
      .from('brand_report_archives')
      .select('id, brand_id, period_from, period_to, period_label, summary_text_snapshot, generated_by, generated_at, is_saved_report')
      .eq('brand_id', brandId)
      .order('generated_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (String(error.message).match(/relation .* does not exist|brand_report_archives|is_saved_report/i)) {
        return res.json({ brand_id: brandId, archives: [], note: 'archive table not migrated yet — run sql/brand-report-snapshots.sql' });
      }
      throw new Error(error.message);
    }
    res.json({ brand_id: brandId, archives: data || [] });
  } catch (err) {
    console.error('[SavedReports] list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Load one saved report, including its frozen dataset snapshot.
app.get('/api/brand-report-archives/:brandId/:reportId', async (req, res) => {
  const { brandId, reportId } = req.params;
  try {
    const { data, error } = await supabase
      .from('brand_report_archives')
      .select('*')
      .eq('brand_id', brandId).eq('id', reportId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ error: 'Saved report not found' });
    res.json(data);
  } catch (err) {
    console.error('[SavedReports] get error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete a saved report. Permanent — it destroys the frozen record of that
// period, so the UI confirms hard before calling this.
app.delete('/api/brand-report-archives/:brandId/:reportId', async (req, res) => {
  const { brandId, reportId } = req.params;
  try {
    const { data, error } = await supabase
      .from('brand_report_archives')
      .delete()
      .eq('brand_id', brandId).eq('id', reportId)
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ error: 'Saved report not found' });
    res.json({ success: true, id: data.id });
  } catch (err) {
    console.error('[SavedReports] delete error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Save the current report — freezes the dataset + whatever summary is cached.
// A summary is NOT required: the numbers are worth freezing on their own, and
// you might well want to snapshot the period now and write the narrative later.
// Freeze a report as a permanent record. Shared by the Save button and the
// monthly cron so both produce byte-identical rows — an auto-saved report must
// be indistinguishable from a hand-saved one apart from `generated_by`.
//
// Never generates a summary: trySelectSummary only reads one that already
// exists. Opening or saving a report must not cost money.
async function saveBrandReportSnapshot(brandId, query, actor = 'system') {
  const { from, to } = resolveReportPeriod(query);
  const summaryRow = await trySelectSummary(brandId, from, to);
  const dataset    = await buildBrandReportDataset(brandId, query);

  const row = {
    brand_id:              brandId,
    period_from:           from,
    period_to:             to,
    period_label:          dataset.period?.label || `${from} → ${to}`,
    summary_text_snapshot: summaryRow?.summary_text || null,
    // schemaVersion rides inside the JSONB so this needs no migration.
    dataset_snapshot:      { ...dataset, schemaVersion: REPORT_SCHEMA_VERSION },
    is_saved_report:       true,
    generated_by:          actor,
    generated_at:          new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('brand_report_archives')
    .insert(row)
    .select('id, brand_id, period_from, period_to, period_label, generated_at, generated_by, is_saved_report')
    .single();
  if (error) {
    if (String(error.message).match(/dataset_snapshot|is_saved_report/i)) {
      const e = new Error('Run sql/brand-report-snapshots.sql first — the snapshot columns are missing.');
      e.status = 503; throw e;
    }
    throw new Error(error.message);
  }
  return data;
}

app.post('/api/brand-report-archives/:brandId', async (req, res) => {
  try {
    const data = await saveBrandReportSnapshot(req.params.brandId, req.query, req.headers['x-rmc-actor'] || 'system');
    res.json({ success: true, ...data });
  } catch (err) {
    console.error('[SavedReports] save error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── AI executive summary (Phase 2 slice 2.3) ─────────────────────────────────
// Generates a 2-3 paragraph narrative summary in Mike's voice using Claude.
// Cached per (brand_id, period_from, period_to) in brand_report_summaries so
// repeated views don't burn API tokens. When the table is missing, the code
// degrades to "regenerate every call" — so the migration is non-blocking.

// Haiku by default: the summary is a summarising job, not a reasoning one —
// the fact sheet in buildSummaryPrompt() has already done the analysis, so the
// model just has to write it up in voice. Overridable via env so the model can
// be swapped on Render without a deploy (useful for A/B-ing voice quality).
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';

async function trySelectSummary(brandId, fromS, toS) {
  try {
    const { data, error } = await supabase
      .from('brand_report_summaries')
      .select('summary_text, edited, generated_at, updated_at')
      .eq('brand_id', brandId).eq('period_from', fromS).eq('period_to', toS)
      .maybeSingle();
    if (error) {
      // Missing table → undefined column → silently return null (caller will
      // regenerate). Real errors still bubble up.
      if (String(error.message).match(/relation .* does not exist|brand_report_summaries/i)) return null;
      throw new Error(error.message);
    }
    return data;
  } catch (e) {
    console.warn('[Summary] cache read skipped:', e.message);
    return null;
  }
}

async function trySaveSummary(row) {
  try {
    const { error } = await supabase
      .from('brand_report_summaries')
      .upsert(row, { onConflict: 'brand_id,period_from,period_to' });
    if (error && !String(error.message).match(/relation .* does not exist/i)) throw new Error(error.message);
  } catch (e) {
    console.warn('[Summary] cache write skipped:', e.message);
  }
}

function buildSummaryPrompt(dataset) {
  const s   = dataset.summary || {};
  const sp  = dataset.summaryPrev || {};
  const ad  = s.adSummary || {};

  // Combined figures are CAD-converted so the summary's totals and growth
  // match the report's combined tile; per-marketplace facts stay native.
  // Until 2026-10-08 this read only the legacy CAD/USD fields, so a UK (or
  // any non-CA/US) slice never reached the model — the summary literally
  // could not mention a marketplace the tiles were showing.
  const toCad = (v, cur) => (v || 0) * (dataset.fx?.toCad?.[cur] ?? (cur === 'USD' ? (dataset.fx?.usdToCad ?? 1.38) : 1));
  const mpRevCad = by => Object.values(by || {}).reduce((t, m) => t + toCad(m.sales, m.currency), 0);
  const prodRevCad = p => (p.byMp && Object.keys(p.byMp).length)
    ? mpRevCad(p.byMp)
    : toCad(p.revenueCad, 'CAD') + toCad(p.revenueUsd, 'USD');
  const products = (dataset.products || []).filter(p => prodRevCad(p) > 0);

  // Top product by combined (CAD-converted) revenue — all marketplaces.
  const top = [...products].sort((a, b) => prodRevCad(b) - prodRevCad(a))[0];

  // Best mover by unit growth vs prior period (require both non-zero to avoid div/0).
  const movers = products
    .filter(p => p.prev?.units > 0 && p.units > 0 && p.units !== p.prev.units)
    .map(p => ({ p, growth: (p.units - p.prev.units) / p.prev.units }))
    .sort((a, b) => b.growth - a.growth);
  const mover = movers[0]?.p;
  const moverGrowth = movers[0] ? Math.round(movers[0].growth * 1000) / 10 : null;

  // Period deltas — growth computed on CAD-converted combined revenue so the
  // percentage agrees with the report's combined tile.
  const pct = (curr, prev) => (!prev || prev === 0) ? null : Math.round((curr - prev) / prev * 1000) / 10;
  const hasBy = s.byMp && Object.keys(s.byMp).length;
  const totalRev  = hasBy ? mpRevCad(s.byMp)  : toCad(s.revenueCad, 'CAD') + toCad(s.revenueUsd, 'USD');
  const totalPrev = (sp.byMp && Object.keys(sp.byMp).length) ? mpRevCad(sp.byMp) : toCad(sp.revenueCad, 'CAD') + toCad(sp.revenueUsd, 'USD');
  const revGrowth   = pct(totalRev, totalPrev);
  const unitsGrowth = pct(s.units,  sp.units);
  const cvr = s.sessions ? Math.round(s.units / s.sessions * 1000) / 10 : null;
  const growthStr = revGrowth != null ? (revGrowth >= 0 ? '+' : '') + revGrowth + '%' : 'no prior comparison';

  // Revenue facts: combined CAD headline, then one native-currency line per
  // marketplace with sales — the model must see (and may name) every channel.
  const MP_NAME = { CA: 'Amazon.ca', US: 'Amazon.com', UK: 'Amazon.co.uk', WMCA: 'Walmart.ca' };
  const revFacts = hasBy
    ? [
        `Revenue (all marketplaces combined, in CAD): $${Math.round(totalRev).toLocaleString()} CAD (${growthStr} vs prior period)`,
        ...Object.values(s.byMp)
          .filter(m => (m.sales || 0) > 0)
          .sort((a, b) => toCad(b.sales, b.currency) - toCad(a.sales, a.currency))
          .map(m => `  - ${MP_NAME[m.code] || m.code}: ${Math.round(m.sales).toLocaleString()} ${m.currency}`),
      ]
    : [`Revenue: $${Math.round(s.revenueCad || 0).toLocaleString()} CAD${s.revenueUsd ? ` and $${Math.round(s.revenueUsd).toLocaleString()} USD` : ''} (${growthStr} vs prior period)`];

  const facts = [
    `Brand: ${dataset.brand.name}`,
    `Period: ${dataset.period.label}`,
    `Comparison period: ${dataset.comparison.label}`,
    ``,
    ...revFacts,
    `Units sold: ${(s.units || 0).toLocaleString()} (${unitsGrowth != null ? (unitsGrowth >= 0 ? '+' : '') + unitsGrowth + '%' : 'no prior comparison'})`,
    `Sessions: ${(s.sessions || 0).toLocaleString()}, conversion rate ${cvr != null ? cvr + '%' : 'n/a'}`,
    `Buy Box %: ${s.buyBox != null ? s.buyBox.toFixed(1) + '%' : 'n/a'}`,
  ];

  if (ad.spendCad != null || ad.spendUsd != null) {
    const spendTotal = (ad.spendCad || 0) + (ad.spendUsd || 0);
    facts.push(``);
    facts.push(`Ad spend: $${Math.round(spendTotal).toLocaleString()}, TACOS ${ad.tacos != null ? ad.tacos + '%' : 'n/a'}, ACOS ${ad.acos != null ? ad.acos + '%' : 'n/a'}, ROAS ${ad.roas != null ? ad.roas.toFixed(2) + 'x' : 'n/a'}`);
  }

  if (top) {
    facts.push(``);
    facts.push(`Top product: ${top.title || top.asin} — $${Math.round(prodRevCad(top)).toLocaleString()} CAD (all marketplaces) from ${(top.units || 0).toLocaleString()} units, CVR ${top.cvr != null ? top.cvr + '%' : 'n/a'}, Buy Box ${top.buyBox != null ? top.buyBox + '%' : 'n/a'}`);
  }
  if (mover && mover !== top && moverGrowth != null) {
    facts.push(`Notable mover: ${mover.title || mover.asin} — ${moverGrowth >= 0 ? '+' : ''}${moverGrowth}% unit growth vs prior period (${mover.prev.units} → ${mover.units} units)`);
  }

  // No inventory facts, by design (Mike, 2026-12-08): inventory is RMC's to
  // manage and is never discussed with brands. The model gets no stock data
  // and is told not to raise it; summaryMentionsInventory() is the backstop.

  return `You are writing the executive summary section of a monthly Amazon performance report. The report is sent by Rocky Mountain Co. (RMC) — the Amazon partner that runs the brand's Amazon channel — to the brand.

VOICE: Professional, technical, approachable. Mike Sieben's voice: direct, concise, NO hype, NO corporate fluff, NO emojis, NO marketing language like "exciting" / "amazing" / "incredible". Give context and drivers, not just numbers. Trust the reader knows e-commerce. Write like a smart analyst briefing a peer.

STRUCTURE: 2-3 short paragraphs. NO headings. NO bullet lists. NO "Here is the summary:" preamble. Just the paragraphs. The first paragraph leads with the headline numbers and what drove them. The second covers product-level callouts (top product, emerging mover). The third covers advertising performance and a brief forward outlook (one sentence — what's the next signal to watch).

DO NOT speculate about events you don't know about (Prime Day dates, holiday calendars, etc). Stick to the data provided.

NEVER mention inventory in any form: stock levels, units on hand, low stock, stockouts, out-of-stock, restocking, replenishment, inventory planning, supply, availability constraints or inventory runway. RMC manages inventory internally and does not discuss it with brands. Do not attribute any change in sales, sessions or Buy Box to inventory or availability.

DATA:
${facts.join('\n')}

Write the summary now.`;
}

// Backstop for the no-inventory rule: a generated summary that still raises
// inventory is regenerated once with a reminder; if it still does, the
// offending sentences are dropped. Product names are excluded from the test
// (a title can legitimately contain words like "stock").
const INVENTORY_RE = /\binventor(y|ies)\b|stock-?outs?|out[- ]of[- ]stock|low[- ]stock|in[- ]stock|\brestock|units on hand|\breplenish|sold out|sell(ing)? out|stock levels?|supply chain|\bsupply\b|availability/i;
function summaryMentionsInventory(text) { return INVENTORY_RE.test(String(text || '')); }
function stripInventorySentences(text) {
  return String(text || '').split(/\n{2,}/).map(par => par.split(/(?<=[.!?])\s+/).filter(sen => !INVENTORY_RE.test(sen)).join(' ')).filter(p => p.trim()).join('\n\n');
}
async function generateSummaryNoInventory(prompt) {
  let text = await callClaudeForSummary(prompt);
  if (!summaryMentionsInventory(text)) return text;
  console.warn('[Summary] draft mentioned inventory — regenerating once');
  text = await callClaudeForSummary(prompt + '\n\nREMINDER: your previous draft mentioned inventory or stock. Rewrite without ANY reference to inventory, stock, supply or availability.');
  if (!summaryMentionsInventory(text)) return text;
  console.warn('[Summary] second draft still mentioned inventory — dropping those sentences');
  return stripInventorySentences(text);
}

async function callClaudeForSummary(prompt) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is not set — add it to Render env vars to enable AI summaries');
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type':      'application/json',
      'x-api-key':         process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model:      ANTHROPIC_MODEL,
      max_tokens: 1024,
      messages:   [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Anthropic API ${res.status}: ${errBody.slice(0, 400)}`);
  }
  const body = await res.json();
  const text = (body.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
  if (!text) throw new Error('Anthropic returned no text content');
  return text;
}

// Summary cache keys must match the dataset window exactly, so both go through
// the same resolver.
function resolveSummaryRange(req) {
  const { from, to } = resolveReportPeriod(req.query);
  return { from, to };
}

// GET — returns cached summary or null if none exists yet.
app.get('/api/brand-report-summary/:brandId', async (req, res) => {
  const { brandId } = req.params;
  // resolveSummaryRange throws {status:400} on bad params — it MUST be inside
  // the try. Express 4 doesn't catch async throws: outside the try this was a
  // hung request AND a process-killing unhandled rejection.
  try {
    const { from, to } = resolveSummaryRange(req);
    const row = await trySelectSummary(brandId, from, to);
    res.json({ brand_id: brandId, period_from: from, period_to: to, ...(row || { summary_text: null, edited: false }) });
  } catch (err) {
    console.error('[Summary] GET error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST — generates a fresh summary via Claude. Pass ?force=true to regenerate
// over a previously-saved one (caution: clobbers edited content).
app.post('/api/brand-report-summary/:brandId', async (req, res) => {
  const { brandId } = req.params;
  const force = req.query.force === 'true';

  try {
    const { from, to } = resolveSummaryRange(req); // throws {status:400} — keep inside try
    // Respect edited cache unless force=true
    if (!force) {
      const cached = await trySelectSummary(brandId, from, to);
      if (cached?.edited && cached.summary_text) {
        return res.json({ brand_id: brandId, period_from: from, period_to: to, ...cached, from_cache: true });
      }
    }

    // Pull the dataset (reuse the same internal logic). We hit the local
    // endpoint via fetch — simpler than refactoring the route handler into
    // a callable, and the localhost roundtrip is sub-millisecond.
    // When Basic Auth is enabled (production), the internal fetch must send
    // credentials or it 401s — the auth middleware applies to all routes
    // including localhost-originated requests.
    const port = process.env.PORT || 3000;
    const dsHeaders = { 'x-internal-token': INTERNAL_API_TOKEN }; // survives TEAM_BASIC_AUTH=off
    const dsRes = await fetch(`http://localhost:${port}/api/brand-report-dataset/${encodeURIComponent(brandId)}?from=${from}&to=${to}`, { headers: dsHeaders });
    if (!dsRes.ok) throw new Error(`Dataset fetch failed: ${dsRes.status}`);
    const dataset = await dsRes.json();
    if (dataset.error) throw new Error(dataset.error);

    const prompt = buildSummaryPrompt(dataset);
    // ?dry=1 — return the built fact sheet without calling Claude or touching
    // the cache. For inspecting what the model will see (voice tuning, and
    // catching gaps like the 2026-10-08 missing-UK one).
    if (req.query.dry === '1') return res.json({ brand_id: brandId, period_from: from, period_to: to, dry: true, prompt });
    const text   = await generateSummaryNoInventory(prompt);
    const now    = new Date().toISOString();

    await trySaveSummary({
      brand_id: brandId, period_from: from, period_to: to,
      summary_text: text, edited: false,
      generated_at: now, updated_at: now,
    });

    res.json({ brand_id: brandId, period_from: from, period_to: to, summary_text: text, edited: false, generated_at: now, updated_at: now });
  } catch (err) {
    console.error('[Summary] POST error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// PUT — save an edited summary. Marks edited=true so future POSTs without
// force=true won't clobber it.
app.put('/api/brand-report-summary/:brandId', async (req, res) => {
  const { brandId } = req.params;
  const text = (req.body || {}).summary_text;
  if (typeof text !== 'string') return res.status(400).json({ error: 'summary_text (string) required in body' });
  try {
    const { from, to } = resolveSummaryRange(req); // throws {status:400} — keep inside try
    const now = new Date().toISOString();
    await trySaveSummary({
      brand_id: brandId, period_from: from, period_to: to,
      summary_text: text, edited: true, updated_at: now,
    });
    res.json({ brand_id: brandId, period_from: from, period_to: to, summary_text: text, edited: true, updated_at: now });
  } catch (err) {
    console.error('[Summary] PUT error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Unified brand report dataset (Stream B2) ─────────────────────────────────
// One endpoint, one response. Replaces /api/report-data + /api/report-ads for
// new consumers (Phase 2 PDF, Phase 3 UI, Phase 4 internal agent, Phase 5
// auto-generated reports). Reads per-brand hidden_sections from B1's config
// table and exposes enabled_sections in the response so consumers can render
// without per-section conditionals.
//
// Ads are no longer baked on-demand here — they come from daily_metrics
// (which the ad-sync cron persists), so this endpoint returns in milliseconds
// instead of the 1-5 min /api/report-ads bake.
// Builds the full report dataset for a brand+period. Extracted from the route
// so the save-report path can freeze a snapshot without an HTTP round-trip.
// Throws { status, message } on failure so the caller can map it to a response.
// When did our data actually start?
//
// daily_metrics stores 0, not NULL, for revenue and ad spend — so "we never
// fetched this" and "genuinely sold/spent nothing" are byte-identical in the
// table. No amount of reading a row tells them apart. That conflation is what
// let a report announce "Prior YTD $0" to a brand for a year we simply had no
// data for.
//
// What we CAN establish is the boundary: the earliest date any brand has data
// of each kind. These are account-wide pulls, so the boundary is a property of
// our collection history, not of any one brand. A period entirely before the
// boundary is unknowable — say so instead of rendering a confident zero.
//
// Known boundaries as of 2026-07: ads start 2026-04-11 (Amazon retains ~95
// days of report data and the rest aged out before we ever pulled it — gone
// permanently). Revenue starts 2026-01-01 via Orders API backfill.
let _coverageCache = { at: 0, val: null };
const COVERAGE_TTL_MS = 5 * 60 * 1000;

async function getDataCoverage() {
  if (_coverageCache.val && (Date.now() - _coverageCache.at) < COVERAGE_TTL_MS) return _coverageCache.val;
  const earliest = async (orFilter) => {
    const { data, error } = await supabase
      .from('daily_metrics').select('date').or(orFilter)
      .order('date', { ascending: true }).limit(1);
    if (error) { console.warn('[Coverage] query failed:', error.message); return null; }
    return data?.[0]?.date || null;
  };
  const ordersEarliest = async () => {
    const { data, error } = await supabase
      .from('daily_brand_orders').select('date').gt('order_count', 0)
      .order('date', { ascending: true }).limit(1);
    if (error) { console.warn('[Coverage] orders query failed:', error.message); return null; }
    return data?.[0]?.date || null;
  };
  const [adsFrom, revenueFrom, ordersFrom] = await Promise.all([
    earliest('ad_clicks.gt.0,ad_impressions.gt.0,spend_cad.gt.0,spend_usd.gt.0'),
    earliest('revenue_cad.gt.0,revenue_usd.gt.0,units.gt.0'),
    ordersEarliest(),
  ]);
  const val = { adsFrom, revenueFrom, ordersFrom };
  _coverageCache = { at: Date.now(), val };
  return val;
}

/**
 * Order counts for one brand over a date range, for AOV.
 *
 * Returns null-ish safely if daily_brand_orders is missing or empty, so AOV
 * degrades to "—" rather than 500ing the report.
 *
 * `daysWithOrders` is what makes AOV honest: AOV = period revenue / period
 * orders, so if orders cover fewer days than revenue does, the ratio inflates —
 * full-month revenue over part-month orders. Zellies June read $54 mid-backfill
 * vs $37 complete. The renderer compares this against the revenue day count and
 * shows "—" when they don't line up. See coverageState() in brand-report.html.
 */
async function fetchBrandOrders(brandId, fromStr, toStr) {
  try {
    const { data, error } = await supabase
      .from('daily_brand_orders')
      .select('date, order_count, order_count_ca, order_count_us')
      .eq('brand_id', brandId).gte('date', fromStr).lte('date', toStr);
    if (error) {
      if (/daily_brand_orders/i.test(String(error.message))) return null; // table not migrated
      console.warn('[Orders] fetchBrandOrders failed:', error.message);
      return null;
    }
    const days = new Set();
    let total = 0, ca = 0, us = 0;
    for (const r of (data || [])) {
      const n = r.order_count || 0;
      total += n; ca += r.order_count_ca || 0; us += r.order_count_us || 0;
      if (n > 0) days.add(r.date);
    }
    return { orderCount: total, orderCountCa: ca, orderCountUs: us, daysWithOrders: days.size };
  } catch (e) {
    console.warn('[Orders] fetchBrandOrders threw:', e.message);
    return null;
  }
}

async function buildBrandReportDataset(brandId, query = {}) {
  const msDay = 86400000;
  const fmtISO  = d => d.toISOString().split('T')[0];
  const fmtLabel = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-US',
    { month: 'short', day: 'numeric', year: 'numeric' });

  {
    // ── 1. Resolve brand
    const { brands } = await loadBrands();
    const brand = brands.find(b => b.id === brandId);
    if (!brand) { const e = new Error(`Brand '${brandId}' not found`); e.status = 404; throw e; }

    // ── 2. Resolve period + comparison via the shared resolver (defaults to
    //      lastMonth, and compares calendar months against calendar months).
    const { from: fromStr, to: toStr, compFrom: compFromStr, compTo: compToStr } =
      resolveReportPeriod(query);

    // ── 3. Pull both periods from daily_metrics (uses the shared aggregator
    //      so output matches /api/metrics + the preset_metrics rebuild).
    const [currAll, prevAll] = await Promise.all([
      buildBrandMetricsForRange(fromStr,    toStr),
      buildBrandMetricsForRange(compFromStr, compToStr),
    ]);

    const curr = currAll.brands?.[brandId];
    const prev = prevAll.brands?.[brandId];
    if (!curr) {
      return {
        brand: { id: brand.id, name: brand.name, marketplace: brand.marketplace || 'CA' },
        period:     { from: fromStr,    to: toStr,    label: `${fmtLabel(fromStr)} – ${fmtLabel(toStr)}` },
        comparison: { from: compFromStr, to: compToStr, label: `${fmtLabel(compFromStr)} – ${fmtLabel(compToStr)}` },
        config: { hidden_sections: [], available_sections: REPORT_SECTION_KEYS, enabled_sections: REPORT_SECTION_KEYS },
        summary: null, summaryPrev: null, products: [], dailySeries: [], dailySeriesPrev: [],
        note: 'No daily_metrics rows for this brand in the requested window',
        generatedAt: new Date().toISOString(),
      };
    }

    // ── 4. Per-brand config (hidden_sections + section_order). Missing row →
    //      empty defaults. Selected defensively: if the section_order migration
    //      hasn't run, fall back rather than 500 the whole report over a column.
    let cfgRow = null;
    {
      const sel = await supabase
        .from('brand_report_configs')
        .select('hidden_sections, section_order, updated_at')
        .eq('brand_id', brandId)
        .maybeSingle();
      if (sel.error && /section_order/i.test(String(sel.error.message))) {
        const fallback = await supabase
          .from('brand_report_configs')
          .select('hidden_sections, updated_at')
          .eq('brand_id', brandId)
          .maybeSingle();
        cfgRow = fallback.data;
      } else {
        cfgRow = sel.data;
      }
    }
    const hidden = Array.isArray(cfgRow?.hidden_sections) ? cfgRow.hidden_sections : [];
    const hiddenSet = new Set(hidden);
    // Pinned sections are always on — a stale row that hides one must not win.
    for (const k of PINNED_SECTIONS) hiddenSet.delete(k);
    // Enabled in the brand's OWN order, not REPORT_SECTION_KEYS order.
    const enabledSections = fullSectionOrder(cfgRow?.section_order).filter(k => !hiddenSet.has(k));

    // ── 5. Daily series for the chart sections — re-query daily_metrics so
    //      we get per-day breakdown (buildBrandMetricsForRange aggregates).
    //      Pulls revenue + units (organic sales chart) AND ad spend/sales
    //      (ad-trend chart with ROAS overlay).
    const brandAsinSet = new Set(brand.asins || []);
    async function fetchDailySeries(fromS, toS) {
      if (!brandAsinSet.size) return [];
      const out = [];
      for (let off = 0; ; off += 1000) {
        const { data, error } = await supabase.from('daily_metrics')
          .select('asin,date,revenue_cad,revenue_usd,units,spend_cad,spend_usd,attributed_sales_cad,attributed_sales_usd,attributed_sales_7d_cad,attributed_sales_7d_usd')
          .in('asin', [...brandAsinSet]).gte('date', fromS).lte('date', toS)
          .order('date').range(off, off + 999);
        if (error) throw new Error(error.message);
        out.push(...data);
        if (data.length < 1000) break;
      }
      const byDate = {};
      for (const r of out) {
        if (!byDate[r.date]) byDate[r.date] = {
          date: r.date, revCad: 0, revUsd: 0, units: 0,
          spendCad: 0, spendUsd: 0, adSalesCad: 0, adSalesUsd: 0,
        };
        byDate[r.date].revCad     += r.revenue_cad          || 0;
        byDate[r.date].revUsd     += r.revenue_usd          || 0;
        byDate[r.date].units      += r.units                || 0;
        byDate[r.date].spendCad   += r.spend_cad            || 0;
        byDate[r.date].spendUsd   += r.spend_usd            || 0;
        byDate[r.date].adSalesCad += (r.attributed_sales_7d_cad ?? r.attributed_sales_cad) || 0;
        byDate[r.date].adSalesUsd += (r.attributed_sales_7d_usd ?? r.attributed_sales_usd) || 0;
      }
      // Round monetary values so the client doesn't show .000001 artifacts.
      return Object.values(byDate)
        .map(d => ({
          ...d,
          revCad: Math.round(d.revCad * 100) / 100,
          revUsd: Math.round(d.revUsd * 100) / 100,
          spendCad: Math.round(d.spendCad * 100) / 100,
          spendUsd: Math.round(d.spendUsd * 100) / 100,
          adSalesCad: Math.round(d.adSalesCad * 100) / 100,
          adSalesUsd: Math.round(d.adSalesUsd * 100) / 100,
        }))
        .sort((a, b) => a.date.localeCompare(b.date));
    }

    // YTD series — only fetch if the ytd_chart section is enabled (saves a
    // year-of-rows query for brands that have it hidden).
    async function fetchYtdSeries() {
      if (!brandAsinSet.size) return { current: [], prior: [] };
      const today = new Date(toStr + 'T12:00:00Z');
      const yearStartCurr  = fmtISO(new Date(Date.UTC(today.getUTCFullYear(),     0, 1)));
      const yearStartPrior = fmtISO(new Date(Date.UTC(today.getUTCFullYear() - 1, 0, 1)));
      const yearEndPrior   = fmtISO(new Date(Date.UTC(today.getUTCFullYear() - 1, today.getUTCMonth(), today.getUTCDate())));
      const [curr, prior] = await Promise.all([
        fetchDailySeries(yearStartCurr,  toStr),
        fetchDailySeries(yearStartPrior, yearEndPrior),
      ]);
      return { current: curr, prior };
    }

    const wantYtd = !hiddenSet.has('ytd_chart');
    const [dailySeries, dailySeriesPrev, ytd, orders, ordersPrev] = await Promise.all([
      fetchDailySeries(fromStr,    toStr),
      fetchDailySeries(compFromStr, compToStr),
      wantYtd ? fetchYtdSeries() : Promise.resolve({ current: [], prior: [] }),
      fetchBrandOrders(brandId, fromStr,     toStr),
      fetchBrandOrders(brandId, compFromStr, compToStr),
    ]);

    // Days of revenue in each period — the denominator AOV coverage is checked
    // against. A day with revenue but no orders (or vice versa) is the mismatch
    // that inflates AOV, so both are counted the same way (days with activity).
    const revenueDays     = new Set((dailySeries     || []).filter(d => (d.revCad + d.revUsd) > 0).map(d => d.date)).size;
    const revenueDaysPrev = new Set((dailySeriesPrev || []).filter(d => (d.revCad + d.revUsd) > 0).map(d => d.date)).size;

    // ── 6. Assemble
    return {
      brand: { id: brand.id, name: brand.name, marketplace: brand.marketplace || 'CA' },
      // FX at generation time — frozen into saved snapshots with the rest of
      // the dataset. Powers the combined like-currency revenue (tile + AI
      // summary): per-marketplace figures stay native, the combined view is
      // CAD (Mike, 2026-10-08).
      fx: await fetchFxRate(),
      // Subscribe & Save (seller-scoped, current) and repeat purchase (Brand
      // Analytics, last full month, marketplace-scoped — null when the brand
      // has no BA coverage). Distinct metrics: never derive one from the other.
      snsSubs:        Object.values(brand.asinSns || {}).reduce((a, x) => a + x, 0) || null,
      repeatPurchase: brand.repeatPurchase || null,
      period:     { from: fromStr,    to: toStr,    label: `${fmtLabel(fromStr)} – ${fmtLabel(toStr)}` },
      comparison: { from: compFromStr, to: compToStr, label: `${fmtLabel(compFromStr)} – ${fmtLabel(compToStr)}` },
      config: {
        hidden_sections:    hidden,
        available_sections: REPORT_SECTION_KEYS,
        enabled_sections:   enabledSections,   // already in the brand's order
        section_order:      resolveSectionOrder(cfgRow?.section_order),
        movable_sections:   MOVABLE_SECTION_KEYS,
        pinned_sections:    PINNED_SECTIONS,
        updated_at:         cfgRow?.updated_at || null,
      },
      summary:     curr.summary,
      summaryPrev: prev?.summary || null,
      // Attach each product's prior-period figures so per-product deltas can be
      // shown. The comparison period is already aggregated above — this just
      // maps it on by ASIN. (Without it p.prev is undefined and every delta
      // renders as a dash, which is exactly what it did until 2026-07-14.)
      products:    (() => {
        const prevByAsin = Object.fromEntries((prev?.skus || []).map(s => [s.asin, s]));
        return (curr.skus || []).map(s => {
          const p = prevByAsin[s.asin];
          return { ...s, prev: p ? { units: p.units, revenueCad: p.revenueCad, revenueUsd: p.revenueUsd } : null };
        });
      })(),
      dailySeries,
      dailySeriesPrev,
      ytdSeries:     ytd.current,
      ytdSeriesPrev: ytd.prior,
      // Order counts + the day-coverage the renderer needs to decide whether AOV
      // is honest for this period. revenueDays is the denominator to match.
      orders: orders ? {
        count: orders.orderCount, countCa: orders.orderCountCa, countUs: orders.orderCountUs,
        daysWithOrders: orders.daysWithOrders, revenueDays,
      } : null,
      ordersPrev: ordersPrev ? {
        count: ordersPrev.orderCount, daysWithOrders: ordersPrev.daysWithOrders, revenueDays: revenueDaysPrev,
      } : null,
      // Lets the renderer tell "no data" apart from "zero" — see getDataCoverage.
      coverage: await getDataCoverage(),
      // Ad-sales attribution window for this period (7d | mixed | 14d).
      adAttribution: currAll.adAttribution,
      generatedAt: new Date().toISOString(),
    };
  }
}

// Live dataset — always fresh from daily_metrics. Deliberately NOT cached:
// re-querying is cheap and it means data corrections propagate to every
// historical view. Saved reports are the frozen counterpart (see below).
// All-ad-types rollup for one brand and period: SP (ASIN-level, from
// daily_metrics, 7d attribution) + SB/SD (campaign-level, from
// daily_brand_ads — can't be ASIN-keyed, see the migration comment) +
// combined totals and TACOS per marketplace, mirroring the master sheet's
// "ALL AD TYPES + TACOS" block (total ad spend ÷ total sales revenue).
// Built for the PPC skills via the MCP get_brand_ads tool.
// ── PPC performance page (Mike, 2026-10-22) ─────────────────────────────────
// GET /api/ppc?from&to — daily ad series + per-brand PPC rollups across the
// whole account, from the tables the existing syncs already fill:
//   SP (+ total revenue): daily_metrics (7d attribution, console-matching)
//   SB/SD:                daily_brand_ads
//   PPC units:            sellerboard_daily.units_ppc
// CA money rides *_cad, US rides *_usd (ads run on CA/US profiles only); the
// client scopes/converts like every other page.
const ppcCache = new Map();
const PPC_CACHE_MS = 2 * 60 * 1000;
app.get('/api/ppc', async (req, res) => {
  try {
    const to = req.query.to || pstDateStr();
    const from = req.query.from || pstSubtractDays(to, 29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return res.status(400).json({ error: 'from/to must be YYYY-MM-DD with from <= to' });
    }
    // Optional brand scope: daily series + rollup for one brand only.
    const brandId = req.query.brandId || null;
    const key = `${from}|${to}|${brandId || ''}`;
    const hit = ppcCache.get(key);
    if (hit && Date.now() - hit.at < PPC_CACHE_MS) return res.json(hit.data);
    const scope = q => brandId ? q.eq('brand_id', brandId) : q;

    const r2 = v => Math.round(v * 100) / 100;
    const zero = () => ({ spendCad: 0, spendUsd: 0, salesCad: 0, salesUsd: 0, clicks: 0, impressions: 0, orders: 0 });
    const dailyMap = {};
    const dayAt = d => dailyMap[d] || (dailyMap[d] = { date: d, spendCad: 0, spendUsd: 0, salesCad: 0, salesUsd: 0, revCad: 0, revUsd: 0, clicks: 0, orders: 0 });
    const brandMap = {};
    const brandAt = id => brandMap[id] || (brandMap[id] = { brandId: id, sp: zero(), sb: zero(), sd: zero(), revCad: 0, revUsd: 0, ppcUnits: 0 });

    // SP + total revenue (paginated — a 30d account window is >1 page)
    for (let off = 0; ; off += 1000) {
      const { data, error } = await scope(supabase.from('daily_metrics')
        .select('date,brand_id,spend_cad,spend_usd,attributed_sales_cad,attributed_sales_usd,attributed_sales_7d_cad,attributed_sales_7d_usd,ad_clicks,ad_impressions,ad_orders,ad_orders_7d,revenue_cad,revenue_usd')
        .gte('date', from).lte('date', to)
        .order('date').order('asin').range(off, off + 999));
      if (error) throw new Error(`daily_metrics read failed: ${error.message}`);
      for (const r of (data || [])) {
        const b = brandAt(r.brand_id || 'unknown-brand');
        const sCad = Number(r.spend_cad || 0), sUsd = Number(r.spend_usd || 0);
        const aCad = Number(r.attributed_sales_7d_cad ?? r.attributed_sales_cad ?? 0);
        const aUsd = Number(r.attributed_sales_7d_usd ?? r.attributed_sales_usd ?? 0);
        b.sp.spendCad += sCad; b.sp.spendUsd += sUsd;
        b.sp.salesCad += aCad; b.sp.salesUsd += aUsd;
        b.sp.clicks += Number(r.ad_clicks || 0);
        b.sp.impressions += Number(r.ad_impressions || 0);
        b.sp.orders += Number(r.ad_orders_7d ?? r.ad_orders ?? 0);
        b.revCad += Number(r.revenue_cad || 0); b.revUsd += Number(r.revenue_usd || 0);
        const d = dayAt(r.date);
        d.spendCad += sCad; d.spendUsd += sUsd; d.salesCad += aCad; d.salesUsd += aUsd;
        d.revCad += Number(r.revenue_cad || 0); d.revUsd += Number(r.revenue_usd || 0);   // daily TACOS base
        d.clicks += Number(r.ad_clicks || 0); d.orders += Number(r.ad_orders_7d ?? r.ad_orders ?? 0);
      }
      if (!data || data.length < 1000) break;
    }

    // SB + SD
    for (let off = 0; ; off += 1000) {
      const { data, error } = await scope(supabase.from('daily_brand_ads')
        .select('date,brand_id,ad_product,spend_cad,spend_usd,sales_cad,sales_usd,clicks,impressions,orders')
        .gte('date', from).lte('date', to)
        .order('date').order('brand_id').range(off, off + 999));
      if (error) throw new Error(`daily_brand_ads read failed: ${error.message}`);
      for (const r of (data || [])) {
        const slot = r.ad_product === 'SB' ? 'sb' : r.ad_product === 'SD' ? 'sd' : null;
        if (!slot) continue;
        const e = brandAt(r.brand_id || 'unknown-brand')[slot];
        e.spendCad += Number(r.spend_cad || 0); e.spendUsd += Number(r.spend_usd || 0);
        e.salesCad += Number(r.sales_cad || 0); e.salesUsd += Number(r.sales_usd || 0);
        e.clicks += Number(r.clicks || 0); e.impressions += Number(r.impressions || 0); e.orders += Number(r.orders || 0);
        const d = dayAt(r.date);
        d.spendCad += Number(r.spend_cad || 0); d.spendUsd += Number(r.spend_usd || 0);
        d.salesCad += Number(r.sales_cad || 0); d.salesUsd += Number(r.sales_usd || 0);
        d.clicks += Number(r.clicks || 0); d.orders += Number(r.orders || 0);
      }
      if (!data || data.length < 1000) break;
    }

    // PPC units (Sellerboard attribution — labeled as such in the UI), plus
    // per-marketplace revenue for marketplaces OUTSIDE the CA/US ads
    // profiles (UK, Walmart…): they run no Amazon Ads, but their total
    // sales still belong on the PPC page with true zeros for ad metrics
    // (Mike, 2026-10-28). Sellerboard is their revenue source.
    const MPcode = require('./sync/marketplaces').codeOf;
    for (let off = 0; ; off += 1000) {
      const { data, error } = await scope(supabase.from('sellerboard_daily')
        .select('date,brand_id,mp_id,currency,units_ppc,sales')
        .gte('date', from).lte('date', to)
        .order('date').order('sku').range(off, off + 999));
      if (error) throw new Error(`sellerboard_daily read failed: ${error.message}`);
      for (const r of (data || [])) {
        const b = brandAt(r.brand_id || 'unknown-brand');
        b.ppcUnits += Number(r.units_ppc || 0);
        const code = MPcode(r.mp_id) || r.mp_id;
        if (code === 'CA' || code === 'US') continue;   // CA/US revenue already rides the wide table
        if (!(Number(r.sales) > 0)) continue;
        const be = (b.revByMp = b.revByMp || {});
        const bs = be[code] || (be[code] = { currency: r.currency, sales: 0 });
        bs.sales += Number(r.sales) || 0;
        const d = dayAt(r.date);
        const de = (d.revByMp = d.revByMp || {});
        const ds = de[code] || (de[code] = { currency: r.currency, sales: 0 });
        ds.sales += Number(r.sales) || 0;
      }
      if (!data || data.length < 1000) break;
    }

    // Ads on marketplaces outside the CA/US wide tables (UK…), native
    // currency: SP from daily_metrics_mp (7d attribution, matching the
    // CA/US columns above), SB/SD from daily_brand_ads_mp.
    //   brand.adsByMp[code] = { currency, sp, sb, sd }  (each {spend,sales,clicks,impressions,orders})
    //   day.adsByMp[code]   = { currency, spend, sales, clicks, orders }
    const MPreg = require('./sync/marketplaces');
    const wideMps = new Set(['CA', 'US']);
    const otherMpIds = MPreg.all().filter(m => !wideMps.has(m.code) && m.adsProfileEnv).map(m => m.id);
    const mpAds = (b, code, currency, kind) => {
      const m = (b.adsByMp = b.adsByMp || {})[code] || (b.adsByMp[code] = { currency, sp: zeroMp(), sb: zeroMp(), sd: zeroMp() });
      return m[kind];
    };
    const zeroMp = () => ({ spend: 0, sales: 0, clicks: 0, impressions: 0, orders: 0 });
    const dayMp = (date, code, currency) => { const d = dayAt(date); const e = (d.adsByMp = d.adsByMp || {}); return e[code] || (e[code] = { currency, spend: 0, sales: 0, clicks: 0, orders: 0 }); };
    if (otherMpIds.length) {
      try {
        for (let off = 0; ; off += 1000) {
          const { data, error } = await scope(supabase.from('daily_metrics_mp')
            .select('date,asin,brand_id,mp_id,currency,ad_spend,ad_attributed_sales,ad_attributed_sales_7d,ad_clicks,ad_impressions,ad_orders,ad_orders_7d')
            .in('mp_id', otherMpIds).gte('date', from).lte('date', to)
            .or('ad_spend.gt.0,ad_clicks.gt.0,ad_attributed_sales.gt.0')
            .order('date').order('asin').order('mp_id').range(off, off + 999));
          if (error) throw new Error(error.message);
          for (const r of (data || [])) {
            const code = MPcode(r.mp_id) || r.mp_id;
            const e = mpAds(brandAt(r.brand_id || 'unknown-brand'), code, r.currency, 'sp');
            const sales = Number(r.ad_attributed_sales_7d ?? r.ad_attributed_sales ?? 0);
            const orders = Number(r.ad_orders_7d ?? r.ad_orders ?? 0);
            e.spend += Number(r.ad_spend || 0); e.sales += sales; e.clicks += Number(r.ad_clicks || 0);
            e.impressions += Number(r.ad_impressions || 0); e.orders += orders;
            const d = dayMp(r.date, code, r.currency);
            d.spend += Number(r.ad_spend || 0); d.sales += sales; d.clicks += Number(r.ad_clicks || 0); d.orders += orders;
          }
          if (!data || data.length < 1000) break;
        }
        for (let off = 0; ; off += 1000) {
          const { data, error } = await scope(supabase.from('daily_brand_ads_mp')
            .select('date,brand_id,mp_id,currency,ad_product,spend,sales,clicks,impressions,orders')
            .gte('date', from).lte('date', to)
            .order('date').order('brand_id').order('mp_id').order('ad_product').range(off, off + 999));
          if (error) throw new Error(error.message);
          for (const r of (data || [])) {
            const kind = r.ad_product === 'SB' ? 'sb' : r.ad_product === 'SD' ? 'sd' : null;
            if (!kind) continue;
            const code = MPcode(r.mp_id) || r.mp_id;
            const e = mpAds(brandAt(r.brand_id || 'unknown-brand'), code, r.currency, kind);
            for (const k of ['spend', 'sales', 'clicks', 'impressions', 'orders']) e[k] += Number(r[k] || 0);
            const d = dayMp(r.date, code, r.currency);
            d.spend += Number(r.spend || 0); d.sales += Number(r.sales || 0); d.clicks += Number(r.clicks || 0); d.orders += Number(r.orders || 0);
          }
          if (!data || data.length < 1000) break;
        }
      } catch (e) {
        if (!/does not exist|schema cache|ad_attributed_sales_7d|ad_orders_7d/i.test(e.message)) console.warn('[ppc] non-CA/US ads read failed:', e.message);
      }
    }

    for (const b of Object.values(brandMap)) {
      for (const m of Object.values(b.adsByMp || {})) for (const k of ['sp', 'sb', 'sd']) { m[k].spend = r2(m[k].spend); m[k].sales = r2(m[k].sales); }
      for (const slot of ['sp', 'sb', 'sd']) for (const k of ['spendCad', 'spendUsd', 'salesCad', 'salesUsd']) b[slot][k] = r2(b[slot][k]);
      b.revCad = r2(b.revCad); b.revUsd = r2(b.revUsd);
      for (const e of Object.values(b.revByMp || {})) e.sales = r2(e.sales);
    }
    const daily = Object.values(dailyMap).sort((a, b) => a.date < b.date ? -1 : 1)
      .map(d => {
        for (const e of Object.values(d.revByMp || {})) e.sales = r2(e.sales);
        for (const e of Object.values(d.adsByMp || {})) { e.spend = r2(e.spend); e.sales = r2(e.sales); }
        return { ...d, spendCad: r2(d.spendCad), spendUsd: r2(d.spendUsd), salesCad: r2(d.salesCad), salesUsd: r2(d.salesUsd), revCad: r2(d.revCad), revUsd: r2(d.revUsd) };
      });

    const data = { from, to, brandId, daily, brands: Object.values(brandMap) };
    ppcCache.set(key, { data, at: Date.now() });
    if (ppcCache.size > 30) { const oldest = [...ppcCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]; ppcCache.delete(oldest[0]); }
    res.json(data);
  } catch (err) {
    console.error('[ppc]', err);
    res.status(500).json({ error: err.message });
  }
});

// Campaign-level rollup: ads_search_terms aggregated per campaign (Sponsored
// Products, the report's rolling ~30-day window — fixed regardless of the
// page's selected range, and labeled so in the UI), joined with the structure
// snapshot for state/budget/brands.
app.get('/api/ppc/campaigns', async (req, res) => {
  try {
    const byCampaign = {};
    for (let off = 0; off < 50000; off += 1000) {
      const { data, error } = await supabase.from('ads_search_terms')
        .select('profile,campaign_id,campaign_name,impressions,clicks,cost,orders,sales,report_start,report_end')
        .order('id', { ascending: true }).range(off, off + 999);
      if (error) throw new Error(error.message);
      for (const r of (data || [])) {
        if (!r.campaign_id) continue;
        const c = byCampaign[r.campaign_id] || (byCampaign[r.campaign_id] = {
          campaignId: r.campaign_id, name: r.campaign_name, profile: r.profile,
          impressions: 0, clicks: 0, cost: 0, orders: 0, sales: 0,
          window: { start: r.report_start, end: r.report_end },
        });
        c.impressions += Number(r.impressions || 0); c.clicks += Number(r.clicks || 0);
        c.cost += Number(r.cost || 0); c.orders += Number(r.orders || 0); c.sales += Number(r.sales || 0);
      }
      if (!data || data.length < 1000) break;
    }
    // State/budget/brand mapping from the structure snapshot (best effort).
    try {
      const { brands } = await loadBrands();
      const asinBrand = {};
      for (const b of brands || []) for (const a of (b.asins || [])) asinBrand[a] = b.id;
      const snapshots = await loadSnapshots(null);
      for (const s of snapshots) {
        const cbMap = campaignBrandMap(s.snapshot, asinBrand);
        for (const c of (s.snapshot.campaigns || [])) {
          const e = byCampaign[String(c.campaignId)];
          if (!e) continue;
          e.state = c.state; e.budget = c.budget;
          e.brands = [...(cbMap[String(c.campaignId)] || [])];
        }
      }
    } catch (e) { console.warn('[ppc/campaigns] snapshot join skipped:', e.message); }
    const campaigns = Object.values(byCampaign).map(c => ({ ...c, cost: Math.round(c.cost * 100) / 100, sales: Math.round(c.sales * 100) / 100 }))
      .sort((a, b) => b.cost - a.cost);
    res.json({ count: campaigns.length, campaigns });
  } catch (err) {
    console.error('[ppc/campaigns]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/brand-ads/:brandId', async (req, res) => {
  try {
    const { brandId } = req.params;
    const { brands } = await loadBrands();
    if (!brands.find(b => b.id === brandId)) {
      return res.status(404).json({ error: `Brand '${brandId}' not found` });
    }
    const to   = req.query.to   || pstDateStr();
    const from = req.query.from || pstSubtractDays(to, 29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return res.status(400).json({ error: 'from/to must be YYYY-MM-DD with from <= to' });
    }

    const zero = () => ({ spendCad: 0, spendUsd: 0, salesCad: 0, salesUsd: 0, clicks: 0, impressions: 0, orders: 0 });
    const r2 = v => Math.round(v * 100) / 100;

    // SP + revenue from daily_metrics (paginated — same shred guard rationale
    // as masterSheets: a 30d window on a big brand can exceed one page).
    const sp = zero();
    let revCad = 0, revUsd = 0;
    for (let off = 0; ; off += 1000) {
      const { data, error } = await supabase.from('daily_metrics')
        .select('spend_cad,spend_usd,attributed_sales_cad,attributed_sales_usd,attributed_sales_7d_cad,attributed_sales_7d_usd,ad_clicks,ad_impressions,ad_orders,ad_orders_7d,revenue_cad,revenue_usd')
        .eq('brand_id', brandId).gte('date', from).lte('date', to)
        .order('date').order('asin').range(off, off + 999);
      if (error) throw new Error(error.message);
      for (const r of (data || [])) {
        sp.spendCad    += Number(r.spend_cad || 0);
        sp.spendUsd    += Number(r.spend_usd || 0);
        sp.salesCad    += Number(r.attributed_sales_7d_cad ?? r.attributed_sales_cad ?? 0);
        sp.salesUsd    += Number(r.attributed_sales_7d_usd ?? r.attributed_sales_usd ?? 0);
        sp.clicks      += Number(r.ad_clicks || 0);
        sp.impressions += Number(r.ad_impressions || 0);
        sp.orders      += Number(r.ad_orders_7d ?? r.ad_orders ?? 0);
        revCad         += Number(r.revenue_cad || 0);
        revUsd         += Number(r.revenue_usd || 0);
      }
      if (!data || data.length < 1000) break;
    }

    // SB/SD from daily_brand_ads (small table — brand+range fits one page).
    const byProduct = { SB: zero(), SD: zero() };
    const coverage = { SB: 0, SD: 0 };
    {
      const { data, error } = await supabase.from('daily_brand_ads')
        .select('date,ad_product,spend_cad,spend_usd,sales_cad,sales_usd,clicks,impressions,orders')
        .eq('brand_id', brandId).gte('date', from).lte('date', to);
      if (error) throw new Error(error.message);
      for (const r of (data || [])) {
        const e = byProduct[r.ad_product];
        if (!e) continue;
        e.spendCad += Number(r.spend_cad || 0); e.spendUsd += Number(r.spend_usd || 0);
        e.salesCad += Number(r.sales_cad || 0); e.salesUsd += Number(r.sales_usd || 0);
        e.clicks += Number(r.clicks || 0); e.impressions += Number(r.impressions || 0);
        e.orders += Number(r.orders || 0);
        coverage[r.ad_product]++;
      }
    }

    const finish = t => {
      const spend = t.spendCad + t.spendUsd, sales = t.salesCad + t.salesUsd;
      return {
        spendCad: r2(t.spendCad), spendUsd: r2(t.spendUsd),
        salesCad: r2(t.salesCad), salesUsd: r2(t.salesUsd),
        clicks: t.clicks, impressions: t.impressions, orders: t.orders,
        acos: sales > 0 ? Math.round(spend / sales * 10000) / 100 : null,
      };
    };
    const totalSpendCad = sp.spendCad + byProduct.SB.spendCad + byProduct.SD.spendCad;
    const totalSpendUsd = sp.spendUsd + byProduct.SB.spendUsd + byProduct.SD.spendUsd;
    const totalSalesCad = sp.salesCad + byProduct.SB.salesCad + byProduct.SD.salesCad;
    const totalSalesUsd = sp.salesUsd + byProduct.SB.salesUsd + byProduct.SD.salesUsd;

    res.json({
      brandId, from, to,
      // SP columns are 7d-first with pre-2026-05-08 rows falling back to 14d;
      // SB/SD are console-native attribution from campaign reports.
      adAttribution: to < AD_ATTR_7D_SINCE ? '14d' : (from < AD_ATTR_7D_SINCE ? 'mixed' : '7d'),
      sp: finish(sp),
      sb: { ...finish(byProduct.SB), daysWithData: coverage.SB },
      sd: { ...finish(byProduct.SD), daysWithData: coverage.SD },
      total: {
        spendCad: r2(totalSpendCad), spendUsd: r2(totalSpendUsd),
        salesCad: r2(totalSalesCad), salesUsd: r2(totalSalesUsd),
        acos: (totalSalesCad + totalSalesUsd) > 0
          ? Math.round((totalSpendCad + totalSpendUsd) / (totalSalesCad + totalSalesUsd) * 10000) / 100 : null,
      },
      revenue: { revCad: r2(revCad), revUsd: r2(revUsd) },
      // Master-sheet convention: TACOS = total ad spend / total sales revenue,
      // per marketplace; blended sums both sides without FX (same as the sheet).
      tacos: {
        ca:      revCad > 0 ? Math.round(totalSpendCad / revCad * 10000) / 100 : null,
        us:      revUsd > 0 ? Math.round(totalSpendUsd / revUsd * 10000) / 100 : null,
        blended: (revCad + revUsd) > 0 ? Math.round((totalSpendCad + totalSpendUsd) / (revCad + revUsd) * 10000) / 100 : null,
      },
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[BrandAds] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

const reportDatasetCache = new Map();   // brand+query → { data, at }
const REPORT_DATASET_CACHE_MS = 3 * 60 * 1000;
app.get('/api/brand-report-dataset/:brandId', async (req, res) => {
  try {
    // 3-min TTL: the PDF export re-opens this page in headless Chrome right
    // after the user rendered it on screen — same brand, same range. Serving
    // the cached dataset cuts several seconds off every export (2026-11-04).
    const key = `${req.params.brandId}|${JSON.stringify(req.query || {})}`;
    const hit = reportDatasetCache.get(key);
    if (hit && Date.now() - hit.at < REPORT_DATASET_CACHE_MS) return res.json(hit.data);
    const dataset = await buildBrandReportDataset(req.params.brandId, req.query);
    reportDatasetCache.set(key, { data: dataset, at: Date.now() });
    if (reportDatasetCache.size > 40) { const o = [...reportDatasetCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]; reportDatasetCache.delete(o[0]); }
    res.json(dataset);
  } catch (err) {
    console.error('[BrandReportDataset] error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Brand report data — assembles current + comparison period, ads, inventory for a single brand
app.get('/api/report-data/:brandId', async (req, res) => {
  const { brandId } = req.params;

  try {
    const msDay = 86400000;
    const fmtISO = d => d.toISOString().split('T')[0];
    const fmtLabel = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

    const todayStr = pstDateStr(); // PST day — daily_metrics dates are PST, UTC default shifted the window in the evening
    const toStr    = req.query.to   || todayStr;
    const fromStr  = req.query.from || fmtISO(new Date(new Date(toStr) - 29 * msDay));

    const periodDays = Math.round((new Date(toStr) - new Date(fromStr)) / msDay);
    const compToDate   = new Date(new Date(fromStr) - msDay);
    const compFromDate = new Date(compToDate - periodDays * msDay);
    const compToStr   = fmtISO(compToDate);
    const compFromStr = fmtISO(compFromDate);

    // Load brand config
    const { brands } = await loadBrands();
    const brand = brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ error: `Brand '${brandId}' not found` });

    // Query daily_metrics for this brand's ASINs, paginated. CRITICAL: filter by
    // ASIN and paginate past Supabase's 1000-row cap. An unfiltered/unpaginated
    // query returns only the first 1000 of 10k+ rows (all brands, full window),
    // silently truncating the report to ~10% of the data. See Learnings: 1000-row cap.
    const reportAsins = brand.asins || [];

    async function fetchBrandDaily(select, fromS, toS) {
      if (!reportAsins.length) return [];
      const out = [];
      for (let off = 0; ; off += 1000) {
        const { data, error } = await supabase.from('daily_metrics').select(select)
          .in('asin', reportAsins).gte('date', fromS).lte('date', toS)
          .order('asin').order('date').range(off, off + 999);
        if (error) throw error;
        out.push(...data);
        if (data.length < 1000) break;
      }
      return out;
    }

    // Latest non-null inventory snapshot per ASIN (this brand only, paginated).
    // Returns the full snapshot object (onHand + inbound + reserved with its
    // breakdown) — exposed as products[].inventory in the report dataset and
    // the get_brand_report MCP tool.
    async function fetchLatestInventory(toS) {
      if (!reportAsins.length) return {};
      const out = [];
      for (let off = 0; ; off += 1000) {
        const { data, error } = await supabase.from('daily_metrics')
          .select('asin,inventory_on_hand,inventory_inbound,inventory_reserved,inventory_unfulfillable,reserved_customer_orders,reserved_fc_transfer,reserved_fc_processing,date')
          .in('asin', reportAsins).lte('date', toS)
          .not('inventory_on_hand', 'is', null)
          .order('date', { ascending: false }).range(off, off + 999);
        if (error) throw error;
        out.push(...data);
        if (data.length < 1000) break;
      }
      const inv = {};
      for (const r of out) if (!(r.asin in inv)) inv[r.asin] = {
        onHand: r.inventory_on_hand, inbound: r.inventory_inbound || 0,
        reserved: r.inventory_reserved ?? null, unfulfillable: r.inventory_unfulfillable ?? null,
        reservedBreakdown: reservedBreakdownOf(r),
      };
      return inv;
    }

    const [currRows, prevRows, invByAsin] = await Promise.all([
      fetchBrandDaily('asin,date,units,units_ca,units_us,revenue_cad,revenue_usd,sessions,page_views,buy_box_pct', fromStr, toStr),
      fetchBrandDaily('asin,date,units,units_ca,units_us,revenue_cad,revenue_usd', compFromStr, compToStr),
      fetchLatestInventory(toStr),
    ]);

    // Aggregate helpers
    function aggregateRows(rows) {
      const byAsin = {};
      for (const r of (rows || [])) {
        if (!byAsin[r.asin]) byAsin[r.asin] = { units: 0, unitsCa: 0, unitsUs: 0, revCad: 0, revUsd: 0, sessions: 0, pv: 0, bbSum: 0, bbCount: 0 };
        const a = byAsin[r.asin];
        a.units   += r.units        || 0;
        a.unitsCa += r.units_ca     || 0;
        a.unitsUs += r.units_us     || 0;
        a.revCad  += r.revenue_cad  || 0;
        a.revUsd  += r.revenue_usd  || 0;
        if (r.sessions   != null) a.sessions += r.sessions;
        if (r.page_views != null) a.pv       += r.page_views;
        if (r.buy_box_pct != null) { a.bbSum += r.buy_box_pct; a.bbCount++; }
      }
      return byAsin;
    }

    const currByAsin = aggregateRows(currRows);
    const prevByAsin = aggregateRows(prevRows);

    // Daily series for chart — sum all brand ASINs per date
    const brandAsinSet = new Set(brand.asins || []);
    const dailyMap = {};
    for (const r of (currRows || [])) {
      if (!brandAsinSet.has(r.asin)) continue;
      if (!dailyMap[r.date]) dailyMap[r.date] = { revCad: 0, revUsd: 0, units: 0 };
      dailyMap[r.date].revCad += r.revenue_cad || 0;
      dailyMap[r.date].revUsd += r.revenue_usd || 0;
      dailyMap[r.date].units  += r.units        || 0;
    }
    const prevDailyMap = {};
    for (const r of (prevRows || [])) {
      if (!brandAsinSet.has(r.asin)) continue;
      if (!prevDailyMap[r.date]) prevDailyMap[r.date] = { revCad: 0, revUsd: 0, units: 0 };
      prevDailyMap[r.date].revCad += r.revenue_cad || 0;
      prevDailyMap[r.date].revUsd += r.revenue_usd || 0;
      prevDailyMap[r.date].units  += r.units        || 0;
    }

    // Assemble product rows
    let sumCurr = { revCad: 0, revUsd: 0, units: 0, sessions: 0, pv: 0 };
    let sumPrev = { revCad: 0, revUsd: 0, units: 0 };
    const products = [];

    for (const asin of (brand.asins || [])) {
      const c = currByAsin[asin];
      const p = prevByAsin[asin];
      if (!c && !p) continue;
      const buyBox = c?.bbCount > 0 ? Math.round(c.bbSum / c.bbCount * 10) / 10 : null;
      products.push({
        asin,
        title:      brand.asinTitles?.[asin] || asin,
        revenueCad: Math.round((c?.revCad || 0) * 100) / 100,
        revenueUsd: Math.round((c?.revUsd || 0) * 100) / 100,
        units:      c?.units  || 0,
        sessions:   c?.sessions || null,
        pageViews:  c?.pv     || null,
        buyBox,
        inventory:  invByAsin[asin] ?? null,
        prev: {
          revenueCad: Math.round((p?.revCad || 0) * 100) / 100,
          revenueUsd: Math.round((p?.revUsd || 0) * 100) / 100,
          units:      p?.units  || 0,
        },
      });
      if (c) {
        sumCurr.revCad   += c.revCad;
        sumCurr.revUsd   += c.revUsd;
        sumCurr.units    += c.units;
        sumCurr.sessions += c.sessions;
        sumCurr.pv       += c.pv;
      }
      if (p) { sumPrev.revCad += p.revCad; sumPrev.revUsd += p.revUsd; sumPrev.units += p.units; }
    }

    // Sort by combined revenue desc
    products.sort((a, b) => (b.revenueCad + b.revenueUsd) - (a.revenueCad + a.revenueUsd));

    res.json({
      brand:   { id: brand.id, name: brand.name },
      period:  { from: fromStr,    to: toStr,    label: `${fmtLabel(fromStr)} – ${fmtLabel(toStr)}` },
      comparison: { from: compFromStr, to: compToStr, label: `${fmtLabel(compFromStr)} – ${fmtLabel(compToStr)}` },
      summary: {
        revenueCad: Math.round(sumCurr.revCad * 100) / 100,
        revenueUsd: Math.round(sumCurr.revUsd * 100) / 100,
        units:      sumCurr.units,
        sessions:   sumCurr.sessions || null,
        pageViews:  sumCurr.pv       || null,
      },
      summaryPrev: {
        revenueCad: Math.round(sumPrev.revCad * 100) / 100,
        revenueUsd: Math.round(sumPrev.revUsd * 100) / 100,
        units:      sumPrev.units,
      },
      dailySeries:     Object.entries(dailyMap).sort().map(([d, v]) => ({ date: d, ...v })),
      dailySeriesPrev: Object.entries(prevDailyMap).sort().map(([d, v]) => ({ date: d, ...v })),
      products,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[Report] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Ads data for report — separate endpoint because it takes 1-5 min (ads report must bake)
app.get('/api/report-ads/:brandId', async (req, res) => {
  const { brandId } = req.params;
  const msDay = 86400000;
  const fmtISO = d => d.toISOString().split('T')[0];
  const todayStr = pstDateStr(); // PST day, matching daily_metrics keys
  const toStr   = req.query.to   || todayStr;
  const fromStr = req.query.from || fmtISO(new Date(new Date(toStr) - 29 * msDay));

  try {
    const { brands } = await loadBrands();
    const brand = brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ error: `Brand '${brandId}' not found` });

    const { syncAdMetrics } = require('./sync/ads');
    const adByAsin = await syncAdMetrics(fromStr, toStr);

    let spendCad = 0, spendUsd = 0, salesCad = 0, salesUsd = 0, clicks = 0, impressions = 0, orders = 0;
    const byAsin = {};
    for (const asin of (brand.asins || [])) {
      const d = adByAsin[asin];
      if (!d) continue;
      spendCad    += d.spendCad           || 0;
      spendUsd    += d.spendUsd           || 0;
      salesCad    += d.attributedSalesCad || 0;
      salesUsd    += d.attributedSalesUsd || 0;
      clicks      += d.clicks             || 0;
      impressions += d.impressions        || 0;
      orders      += d.orders             || 0;
      byAsin[asin] = { spendCad: d.spendCad, spendUsd: d.spendUsd, acos: d.acos, roas: d.roas };
    }
    const totalSpend = spendCad + spendUsd;
    const totalSales = salesCad + salesUsd;

    res.json({
      summary: {
        spendCad: Math.round(spendCad * 100) / 100,
        spendUsd: Math.round(spendUsd * 100) / 100,
        salesCad: Math.round(salesCad * 100) / 100,
        salesUsd: Math.round(salesUsd * 100) / 100,
        clicks, impressions, orders,
        acos:  totalSales > 0 ? Math.round(totalSpend / totalSales * 10000) / 100 : null,
        roas:  totalSpend > 0 ? Math.round(totalSales / totalSpend * 100) / 100    : null,
        cpc:   clicks > 0     ? Math.round(totalSpend / clicks * 10000) / 10000   : null,
      },
      byAsin,
    });
  } catch (err) {
    console.error('[Report] Ads error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

async function computeHealthReport({ sinceIso = null } = {}) {
  const [{ brands }, pm, sellerNames] = await Promise.all([loadBrands(), loadPresetMetrics(), loadSellerNames()]);
  const preset = pm.presets?.last30d || pm.presets?.[Object.keys(pm.presets || {})[0]];
  const brandMetrics = preset?.brands || {};
  // Last 7d preset used to gate OOS alert (only fire if actively selling)
  const last7dBrandMetrics = pm.presets?.last7d?.brands || {};
  const alerts = [];

  for (const brand of brands) {
    if (DIGEST_EXCLUDE_BRANDS.has(brand.id)) continue;
    const bm = brandMetrics[brand.id];

    // ── Event-based alerts from enrichment (content changed, variation broken, etc.) ──
    // Only include alerts since `sinceIso` to avoid re-firing old events in the digest.
    // Dedupe by (asin, type) — multiple syncs in the window can record the same event;
    // we only want one row per ASIN per change-type, keeping the most recent.
    const eventByKey = new Map();
    for (const ev of (brand.recentAlerts || [])) {
      if (sinceIso && ev.detectedAt && ev.detectedAt <= sinceIso) continue;
      const key = `${ev.asin}|${ev.type}`;
      const prev = eventByKey.get(key);
      if (!prev || new Date(ev.detectedAt) > new Date(prev.detectedAt)) {
        eventByKey.set(key, ev);
      }
    }
    const EXCLUDED_RECENT_TYPES = new Set(['content_changed', 'variation_broken', 'low_stock']);
    const IGNORE_RECENT_STATUSES = new Set(['incomplete', 'unknown']);
    for (const ev of eventByKey.values()) {
      if (EXCLUDED_RECENT_TYPES.has(ev.type)) continue;
      if (ev.type === 'suppressed' && ev.detail?.status && IGNORE_RECENT_STATUSES.has((ev.detail.status || '').toLowerCase())) continue;
      const title = brand.asinTitles?.[ev.asin] || ev.asin;
      alerts.push({
        brandId: brand.id, brandName: brand.name, brandColor: brand.color,
        asin: ev.asin, title,
        severity: ev.severity, type: ev.type,
        message: ev.message,
        detail: ev.detail,
        detectedAt: ev.detectedAt,
        marketplace: brand.marketplace || 'CA',
      });
    }

    if (!bm?.skus?.length) continue;

    // Index 7d sales per ASIN for this brand (used by OOS gate)
    const last7dByAsin = {};
    for (const s of (last7dBrandMetrics[brand.id]?.skus || [])) {
      last7dByAsin[s.asin] = s.units || 0;
    }

    // ── State-based alerts from current sync data ─────────────────────────────────────
    for (const sku of bm.skus) {
      const asin = sku.asin;
      const title = sku.title || brand.asinTitles?.[asin] || asin;
      const leadTime = brand.leadTimes?.[asin] || 30;
      const inv = sku.inventory || {};
      const onHand = inv.onHand || 0;
      const inbound = inv.inbound || 0;
      const units = sku.units || 0;
      const dailyVelocity = units / 30;
      const daysOfStock = dailyVelocity > 0 ? Math.round(onHand / dailyVelocity) : null;
      const bbOwner = brand.buyBoxOwners?.[asin];

      // Amazon returns "active" / "Active" / sometimes other cases — normalize
      const statusNorm = (sku.status || '').toLowerCase();
      // Statuses that mean the listing is dead vs. just missing some attributes:
      //   critical: inactive, suppressed, restricted, blocked
      //   warning:  incomplete, unknown, anything else non-active
      // "incomplete" often appears on new/setup ASINs that are still sellable on Amazon —
      // not a critical-grade alert.
      // Only alert on statuses that actually hide or disable the listing.
      // "incomplete" = missing optional attributes, listing is live — ignore.
      // "unknown" = SP-API returned no status, not actionable — ignore.
      const CRITICAL_STATUSES = new Set(['suppressed', 'restricted', 'blocked']);
      const IGNORE_STATUSES = new Set(['incomplete', 'unknown', 'inactive', '']);
      if (statusNorm && statusNorm !== 'active' && !IGNORE_STATUSES.has(statusNorm)) {
        {
          const isCritical = CRITICAL_STATUSES.has(statusNorm);
          alerts.push({
            brandId: brand.id, brandName: brand.name, brandColor: brand.color,
            asin, title, severity: isCritical ? 'critical' : 'warning', type: 'suppressed',
            message: `Listing status: ${sku.status}`,
            detail: { status: sku.status },
            marketplace: brand.marketplace || 'CA',
          });
        }
      }

      // Buy Box lost — look at the captured winner history over the last 24h.
      // Fire ONLY if we have at least one captured snapshot where a non-RMC seller won.
      // The S&T buyBox % is a 30-day average and not actionable on its own.
      const ourSellerId = process.env.SP_API_SELLER_ID;
      const hist = brand.buyBoxOwnerHistory?.[asin] || [];
      const cutoff48h = Date.now() - 48 * 60 * 60 * 1000;
      const recent = hist.filter(h => new Date(h.capturedAt).getTime() > cutoff48h && h.sellerId && h.sellerId !== ourSellerId);
      if (recent.length > 0) {
        // Dedupe by sellerId, keep most recent occurrence's name
        const seen = new Map();
        for (const h of recent) {
          if (!seen.has(h.sellerId)) seen.set(h.sellerId, h);
        }
        const winners = [...seen.values()];
        // Resolve seller display names from the cache (populated by scraping in sync).
        // Fall back to seller ID with a profile link if we don't have a name yet.
        const MPreg = require('./sync/marketplaces');
        const brandHost = MPreg.storefrontHost(MPreg.codeForAsin(brand, asin, 'Health')) || 'www.amazon.ca';
        const winnerStr = winners
          .map(w => {
            const cached = sellerNames[w.sellerId];
            const name = cached?.name || w.sellerName || null;
            const label = name || w.sellerId;
            // Link to the storefront the reading was captured on (entries
            // pre-dating the field fall back to the ASIN's listed marketplace).
            const host = (w.marketplace && MPreg.storefrontHost(w.marketplace)) || brandHost;
            const url = `https://${host}/sp?seller=${w.sellerId}`;
            const linked = w.sellerId ? `<${url}|${label}>` : label;
            return `${linked}${w.isFba ? ' (FBA)' : ''}`;
          })
          .join(', ');
        alerts.push({
          brandId: brand.id, brandName: brand.name, brandColor: brand.color,
          asin, title, severity: 'warning', type: 'buybox_lost',
          message: `Won by ${winnerStr}`,
          detail: { winners, snapshots: recent.length },
          marketplace: brand.marketplace || 'CA',
        });
      }

      if ((inv.unfulfillable || 0) > 0) {
        alerts.push({
          brandId: brand.id, brandName: brand.name, brandColor: brand.color,
          asin, title, severity: 'warning', type: 'unfulfillable',
          message: `${inv.unfulfillable} unfulfillable units`,
          detail: { unfulfillable: inv.unfulfillable },
          marketplace: brand.marketplace || 'CA',
        });
      }

      // Out of stock — onHand=0 with recent velocity (last 7d sales > 0).
      // Gates: FBA-tracked (FBM stock isn't visible) AND sold in last 7 days (not a slow mover).
      const units7d = last7dByAsin[asin] || 0;
      if (inv.fbaTracked && onHand === 0 && units7d > 0) {
        alerts.push({
          brandId: brand.id, brandName: brand.name, brandColor: brand.color,
          asin, title, severity: 'critical', type: 'out_of_stock',
          message: `Out of stock${inbound > 0 ? ` · ${inbound} inbound` : ' · NO inbound'}`,
          detail: { onHand, inbound, units7d, dailyVelocity: units7d / 7 },
          marketplace: brand.marketplace || 'CA',
        });
      }

      // low_stock alert removed — handled by reorder/PO flow elsewhere
    }

    // ── Stranded inventory alerts (from GET_STRANDED_INVENTORY_UI_DATA report) ──
    for (const [asin, s] of Object.entries(brand.strandedInventory || {})) {
      const title = brand.asinTitles?.[asin] || asin;
      alerts.push({
        brandId: brand.id, brandName: brand.name, brandColor: brand.color,
        asin, title, severity: 'critical', type: 'stranded',
        message: `${s.qty} stranded unit${s.qty !== 1 ? 's' : ''}${s.reason ? ` — ${s.reason}` : ''}`,
        detail: { qty: s.qty, reason: s.reason, marketplace: s.marketplace },
        marketplace: s.marketplace || brand.marketplace || 'CA',
      });
    }
  }

  alerts.sort((a, b) => {
    const sev = { critical: 0, warning: 1, info: 2 };
    if (sev[a.severity] !== sev[b.severity]) return sev[a.severity] - sev[b.severity];
    return a.brandName.localeCompare(b.brandName);
  });

  const critical = alerts.filter(a => a.severity === 'critical').length;
  const warning  = alerts.filter(a => a.severity === 'warning').length;
  const brandsAffected = new Set(alerts.map(a => a.brandId)).size;

  return {
    generatedAt: new Date().toISOString(),
    alerts,
    summary: { critical, warning, total: alerts.length, brandsAffected }
  };
}

// Revenue diagnostic: breakdown per brand for a given preset
app.get('/api/revenue-check', async (req, res) => {
  const presetKey = req.query.preset || 'lastMonth';
  const pm = await loadPresetMetrics();
  const preset = pm.presets?.[presetKey];
  if (!preset) return res.status(404).json({ error: `Preset '${presetKey}' not found` });
  const rows = [];
  let totalCad = 0, totalUsd = 0;
  for (const [brandId, bm] of Object.entries(preset.brands || {})) {
    const cad = bm.summary?.revenueCad || 0;
    const usd = bm.summary?.revenueUsd || 0;
    totalCad += cad; totalUsd += usd;
    rows.push({ brand: bm.summary?.name || brandId, revenueCad: cad, revenueUsd: usd, skus: bm.skus?.length || 0 });
  }
  rows.sort((a, b) => (b.revenueCad + b.revenueUsd) - (a.revenueCad + a.revenueUsd));
  res.json({ preset: presetKey, label: preset.label, totalCad, totalUsd, brands: rows });
});

// ── Sellerboard feed + reconciliation ────────────────────────────────────────
// Manual ingest (same path as the 10:45 UTC cron). Gated like the other
// sync triggers so a local machine never burns a fetch against prod feeds.
app.post('/api/sellerboard/sync', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  try {
    const { syncSellerboardFeeds } = require('./sync/sellerboard');
    const { reconcileSellerboard } = require('./sync/reconcileSellerboard');
    const liveToCad = (await fetchFxRate().catch(() => null))?.toCad || null;
    const ingest = await syncSellerboardFeeds({ supabase, loadBrands, label: 'Sellerboard-manual', liveToCad });
    if (ingest.feeds.some(f => f.status === 'ok')) {
      clearRangeCache();   // fresh Sellerboard days invalidate cached ranges (incl. long-TTL big ranges)
      await require('./sync/cogsSb').syncCogsFromSellerboard({ supabase, mutateBrands, label: 'Sellerboard-manual-Cogs' })
        .catch(e => console.warn('[sellerboard/sync] SB COGS refresh failed (non-fatal):', e.message));
      await require('./sync/titlesSb').syncTitlesFromSellerboard({ supabase, mutateBrands, label: 'Sellerboard-manual-Titles' })
        .catch(e => console.warn('[sellerboard/sync] SB title fill failed (non-fatal):', e.message));
      await respreadRecentPromoClaims('Sellerboard-manual-PromoClaims');
    }
    const recon = ingest.feeds.some(f => f.status === 'ok') && req.query.reconcile !== '0'
      ? await reconcileSellerboard({ supabase, loadBrands, label: 'Reconcile-manual' })
      : null;
    res.json({ ingest, recon });
  } catch (err) {
    console.error('[sellerboard/sync]', err);
    res.status(500).json({ error: err.message });
  }
});

// Reconciliation ledger. ?from&to (YYYY-MM-DD, default last 7 days), ?scope
// (account|account_7d|brand|asin), ?mp (registry id or code, '*' = blended),
// ?status (flag|match|sb_only|amz_only), ?metric, ?limit (default 500).
app.get('/api/reconciliation', async (req, res) => {
  try {
    const reg = require('./sync/marketplaces');
    const to = req.query.to || pstSubtractDays(pstDateStr(), 1);
    const from = req.query.from || pstSubtractDays(to, 6);
    let q = supabase.from('metric_reconciliation').select('*').gte('date', from).lte('date', to)
      .order('date', { ascending: false }).order('scope').order('scope_id').order('metric');
    if (req.query.scope)  q = q.eq('scope', req.query.scope);
    if (req.query.status) q = q.eq('status', req.query.status);
    if (req.query.metric) q = q.eq('metric', req.query.metric);
    if (req.query.mp) {
      const m = req.query.mp === '*' ? '*' : (reg.byId(req.query.mp) ? req.query.mp : reg.idByCode(req.query.mp));
      if (!m) return res.status(400).json({ error: `unknown marketplace ${req.query.mp}` });
      q = q.eq('mp_id', m);
    }
    const limit = Math.min(parseInt(req.query.limit || '500', 10) || 500, 5000);
    const { data, error } = await q.range(0, limit - 1);
    if (error) throw new Error(error.message);
    const counts = {};
    for (const r of data) counts[`${r.scope}:${r.status}`] = (counts[`${r.scope}:${r.status}`] || 0) + 1;
    res.json({ from, to, count: data.length, counts, rows: data });
  } catch (err) {
    console.error('[reconciliation]', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Fee breakdown + Sellerboard-vs-Amazon fee recon ─────────────────────────
// GET /api/fees?from&to[&brandId] — per-marketplace native-currency slices:
// Sellerboard per-fee-type granularity (sellerboard_daily.fee_detail) beside
// Amazon's Finances-walk fee groups. Brand scope compares per-item fees via
// daily_fees_asin; account scope uses daily_fees_mp (adds storage/inbound/
// removal service fees). Aggregation lives in sync/feeBreakdown.js; the
// client converts to display currency and lays out the recon.
const feeCache = new Map();   // `${from}|${to}|${brandId}` → { data, at }
const FEE_CACHE_MS = 2 * 60 * 1000;
// ── Brand promo claims (Mike, 2026-12-10) ───────────────────────────────────
// Brands reimburse event discounts + Amazon deal fees as a deduction on the
// next due invoice. The claim is worked out elsewhere (a Claude chat builds
// the reconciliation sent to the brand) and logged here as totals per
// marketplace over the event period(s); once claimed it lands in margin on
// the event days (promo_claim_daily → range builder slice.promoCredit).
// Replaces the 2026-12-03 calculator. See sync/promoClaims.js.
const promoClaims = require('./sync/promoClaims');

async function claimRecompute(claim) {
  const { brands } = await loadBrands();
  const brand = brands.find(b => b.id === claim.brand_id);
  if (!brand) throw new Error(`brand ${claim.brand_id} not found`);
  const out = await promoClaims.recomputeClaim(supabase, claim, { asins: brand.asins || [] });
  clearRangeCache();
  schedulePromoPresetRebuild();
  return out;
}

// Preset views (brand page, period cards) read the cached preset blob, which
// only rebuilds after a sync. A claim change re-bakes it in the background,
// debounced so a burst of edits costs one rebuild, never alongside a sync
// (the sync rebuilds presets itself when it finishes).
let pcRebuildTimer = null;
function schedulePromoPresetRebuild() {
  if (pcRebuildTimer) clearTimeout(pcRebuildTimer);
  pcRebuildTimer = setTimeout(async () => {
    pcRebuildTimer = null;
    if (syncState.status === 'syncing') return;
    try { await rebuildPresetSummariesFromDaily('PromoClaims-PresetRebuild'); }
    catch (e) { console.warn('[PromoClaims] preset rebuild failed:', e.message); }
  }, 20000);
}

// Re-spread recent claims after fresh sales land (Sellerboard ingest): the
// totals never change, only which ASIN-days carry them.
async function respreadRecentPromoClaims(tag = 'PromoClaims') {
  try {
    const { data, error } = await supabase.from('promo_claims').select('*').in('status', ['claimed', 'deducted']);
    if (error) { if (!/does not exist|schema cache/i.test(error.message)) console.warn(`[${tag}] claims read failed:`, error.message); return; }
    const since = pstSubtractDays(pstDateStr(), 45);
    const recent = (data || []).filter(c => (c.periods || []).some(p => p.end >= since));
    for (const c of recent) {
      try { await claimRecompute(c); } catch (e) { console.warn(`[${tag}] re-spread ${c.id} failed:`, e.message); }
    }
    if (recent.length) console.log(`[${tag}] re-spread ${recent.length} claim(s)`);
  } catch (e) { console.warn(`[${tag}] re-spread failed:`, e.message); }
}

const claimBrandList = brands => brands.filter(b => b.id !== 'unknown-brand').map(b => ({ id: b.id, name: b.name })).sort((a, b) => a.name.localeCompare(b.name));

// Every brand's claims (Promos page), or one brand's (?brand=).
app.get('/api/promo-claims', async (req, res) => {
  try {
    let q = supabase.from('promo_claims').select('*').order('created_at', { ascending: false });
    if (req.query.brand) q = q.eq('brand_id', String(req.query.brand));
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const { brands } = await loadBrands();
    const claims = (data || []).sort((a, b) => String(b.periods?.[0]?.start || '').localeCompare(String(a.periods?.[0]?.start || '')));
    res.json({ claims, brands: claimBrandList(brands) });
  } catch (e) { console.error('[promo-claims]', e.message); res.status(500).json({ error: e.message }); }
});

app.post('/api/promo-claims', async (req, res) => {
  try {
    const b = req.body || {};
    const { brands } = await loadBrands();
    if (!brands.some(x => x.id === b.brandId)) return res.status(400).json({ error: `brandId "${b.brandId || ''}" not found (use list_brands ids)` });
    const f = promoClaims.claimFields(b, { creating: true });
    const actor = actorFrom(req);
    const row = { brand_id: b.brandId, currency: 'CAD', status: 'claimed', ...f, created_by: actor, updated_by: actor };
    row.total = promoClaims.claimTotal(row.lines);
    promoClaims.validateClaim(row);
    const { data: claim, error } = await supabase.from('promo_claims').insert(row).select('*').single();
    if (error) throw new Error(error.message);
    res.json(await claimRecompute(claim));
  } catch (e) { console.error('[promo-claims/create]', e.message); res.status(e.status || 500).json({ error: e.message }); }
});

app.put('/api/promo-claims/:id', async (req, res) => {
  try {
    const { data: cur, error } = await supabase.from('promo_claims').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!cur) return res.status(404).json({ error: 'claim not found' });
    const f = promoClaims.claimFields(req.body || {});
    if (req.body?.brandId !== undefined) {
      const { brands } = await loadBrands();
      if (!brands.some(x => x.id === req.body.brandId)) return res.status(400).json({ error: 'brand not found' });
      f.brand_id = req.body.brandId;
    }
    const next = { ...cur, ...f };
    next.total = promoClaims.claimTotal(next.lines);
    promoClaims.validateClaim(next);
    const { data: claim, error: uErr } = await supabase.from('promo_claims')
      .update({ ...f, total: next.total, updated_by: actorFrom(req), updated_at: new Date().toISOString() }).eq('id', cur.id).select('*').single();
    if (uErr) throw new Error(uErr.message);
    res.json(await claimRecompute(claim));
  } catch (e) { console.error('[promo-claims/update]', e.message); res.status(e.status || 500).json({ error: e.message }); }
});

app.delete('/api/promo-claims/:id', async (req, res) => {
  try {
    const { error } = await supabase.from('promo_claims').delete().eq('id', req.params.id);
    if (error) throw new Error(error.message);
    clearRangeCache();
    schedulePromoPresetRebuild();
    res.json({ ok: true });
  } catch (e) { console.error('[promo-claims/delete]', e.message); res.status(500).json({ error: e.message }); }
});


// ── Settlement + fee-preview readers (FBA fee audit skill, Mike 2026-11-27) ──
// Read-only, NA credentials, marketplace CA|US, filtered server-side so the
// MCP responses stay small. See sync/settlements.js.
const settlementsApi = require('./sync/settlements');
// Per-marketplace credential check: UK reads RMCo Intl on the EU endpoint
// (SP_API_*_EU), CA/US the NA account.
const spApiConfigured = (marketplace) => {
  const sfx = String(marketplace || '').toUpperCase() === 'UK' ? '_EU' : '';
  return !!(process.env['SP_API_CLIENT_ID' + sfx] && process.env['SP_API_CLIENT_SECRET' + sfx] && process.env['SP_API_REFRESH_TOKEN' + sfx]);
};

app.get('/api/settlements', async (req, res) => {
  if (!spApiConfigured(req.query.marketplace)) return res.status(503).json({ error: `SP-API credentials not configured for ${req.query.marketplace || 'this marketplace'}` });
  try {
    res.json(await settlementsApi.listSettlements(req.query.marketplace, { limit: req.query.limit }));
  } catch (e) { console.error('[settlements]', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/settlements/deal-fees', async (req, res) => {
  if (!spApiConfigured(req.query.marketplace)) return res.status(503).json({ error: `SP-API credentials not configured for ${req.query.marketplace || 'this marketplace'}` });
  try { res.json(await settlementsApi.getDealFees(req.query.marketplace, { from: req.query.from, to: req.query.to })); }
  catch (e) { console.error('[settlements/deal-fees]', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/settlements/summary', async (req, res) => {
  if (!spApiConfigured(req.query.marketplace)) return res.status(503).json({ error: `SP-API credentials not configured for ${req.query.marketplace || 'this marketplace'}` });
  try { res.json(await settlementsApi.summarizeSettlement(req.query.marketplace, { reportId: req.query.reportId, match: req.query.match })); }
  catch (e) { console.error('[settlements/summary]', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/settlements/fees', async (req, res) => {
  if (!spApiConfigured(req.query.marketplace)) return res.status(503).json({ error: `SP-API credentials not configured for ${req.query.marketplace || 'this marketplace'}` });
  try {
    res.json(await settlementsApi.getSettlementFees(req.query.marketplace, {
      reportId: req.query.reportId, skuPrefix: req.query.skuPrefix, extraReportIds: req.query.extra || [],
    }));
  } catch (e) { console.error('[settlements/fees]', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/fee-preview', async (req, res) => {
  if (!spApiConfigured(req.query.marketplace)) return res.status(503).json({ error: `SP-API credentials not configured for ${req.query.marketplace || 'this marketplace'}` });
  try {
    let asinSet = null;
    if (req.query.brandId) {
      const b = (await loadBrands()).brands.find(x => x.id === req.query.brandId);
      if (!b) return res.status(404).json({ error: `unknown brandId ${req.query.brandId}` });
      asinSet = new Set(b.asins || []);
    }
    res.json(await settlementsApi.getFeePreview(req.query.marketplace, { skuPrefix: req.query.skuPrefix || null, asinSet, brandId: req.query.brandId || null }));
  } catch (e) { console.error('[fee-preview]', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/fees', async (req, res) => {
  try {
    const { aggSellerboard, aggAmazonAsin, aggAmazonMp } = require('./sync/feeBreakdown');
    const to = req.query.to || pstSubtractDays(pstDateStr(), 1);
    const from = req.query.from || pstSubtractDays(to, 29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return res.status(400).json({ error: 'from/to must be YYYY-MM-DD with from <= to' });
    }
    const brandId = req.query.brandId || null;
    const key = `${from}|${to}|${brandId || ''}`;
    const hit = feeCache.get(key);
    if (hit && Date.now() - hit.at < FEE_CACHE_MS) return res.json(hit.data);

    const fetchAll = async (table, select, decorate) => {
      const out = [];
      for (let off = 0; ; off += 1000) {
        let q = supabase.from(table).select(select).gte('date', from).lte('date', to)
          .order('date', { ascending: true }).range(off, off + 999);
        if (decorate) q = decorate(q);
        const { data, error } = await q;
        if (error) throw new Error(`${table} read failed: ${error.message}`);
        out.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      return out;
    };

    const sbRows = await fetchAll('sellerboard_daily',
      'date,mp_id,currency,sales,units,refunds,refund_amount,promo_value,ad_spend,ad_spend_sp,ad_spend_sb,ad_spend_sbv,ad_spend_sd,amazon_fees,fee_charges,reimbursements,product_costs,fee_detail',
      brandId ? q => q.eq('brand_id', brandId) : null);

    let amzByMp, amzScope;
    if (brandId) {
      const { brands } = await loadBrands();
      const brand = (brands || []).find(b => b.id === brandId);
      if (!brand) return res.status(404).json({ error: `unknown brand ${brandId}` });
      const asinSet = new Set(brand.asins || []);
      const rows = await fetchAll('daily_fees_asin', 'date,asin,mp_id,currency,fees,refund_amount,refund_fees,refund_count,breakdown');
      amzByMp = aggAmazonAsin(rows, asinSet);
      amzScope = 'brand';   // per-item fees only — storage/inbound/removal are account-level
    } else {
      const rows = await fetchAll('daily_fees_mp', 'date,mp_id,currency,fees,service_fees,refund_amount,refund_fees,refund_count,breakdown');
      amzByMp = aggAmazonMp(rows);
      amzScope = 'account';
    }

    const data = { from, to, brandId, sb: { byMp: aggSellerboard(sbRows) }, amz: { scope: amzScope, byMp: amzByMp } };
    feeCache.set(key, { data, at: Date.now() });
    if (feeCache.size > 50) { const oldest = [...feeCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]; feeCache.delete(oldest[0]); }
    res.json(data);
  } catch (err) {
    console.error('[fees]', err);
    res.status(500).json({ error: err.message });
  }
});

// On-demand run of the nightly data-integrity checks (see sync/integrityCheck).
// Read-only by default — the cron owns alerting. ?post=1 additionally sends
// the result to the integrity Slack channel (webhook wiring test / manual ping).
app.get('/api/integrity', async (req, res) => {
  try {
    const { runIntegrityChecks, postIntegrityAlert } = require('./sync/integrityCheck');
    const result = await runIntegrityChecks({ supabase, loadBrands });
    if (req.query.post === '1') result.slack = await postIntegrityAlert(result);
    res.json(result);
  } catch (err) {
    console.error('[integrity]', err);
    res.status(500).json({ error: err.message });
  }
});

// External reconcile: dashboard vs Amazon's own S&T report. S&T reports take
// minutes to bake, so this kicks off in the background and delivers the result
// to Slack (#data-integrity) — pass or fail, it always posts. Defaults to the
// previous calendar month; ?from&to for any custom range.
let reconcileRunning = false;
app.get('/api/reconcile', async (req, res) => {
  try {
    if (reconcileRunning) return res.status(409).json({ error: 'A reconcile is already running' });
    let from = req.query.from, to = req.query.to;
    if (from || to) {
      from = parseReportDate(from, 'from'); to = parseReportDate(to, 'to');
      if (from > to) return res.status(400).json({ error: 'from must be on or before to' });
    } else {
      ({ from, to } = resolveReportPeriod({ period: 'lastMonth' }));
    }
    reconcileRunning = true;
    const { runRevenueReconcile, postReconcile } = require('./sync/reconcile');
    runRevenueReconcile({ supabase, loadBrands, from, to })
      .then(async result => {
        const posted = await postReconcile(result);
        console.log(`[Reconcile] ${from} → ${to}: ${result.pass ? 'PASS' : `FAIL (${result.failures.length})`}, Slack posted:`, posted.posted);
      })
      .catch(err => console.error('[Reconcile] failed:', err.message))
      .finally(() => { reconcileRunning = false; });
    res.json({ started: true, from, to, deliversTo: 'Slack #data-integrity in a few minutes' });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Manual late-cancellation sweep, for catch-up over a longer window than the
// daily cron's 48h (e.g. ?hours=1440 to clean 60 days of history). Runs in
// the background — each affected day is a full re-finalize from the Orders
// API, which takes minutes per day. Progress in server logs.
let cancelSweepRunning = false;
// Persistent record of the last/current manual sweep — Render logs aren't
// reachable from a session, so the job must be observable via HTTP.
let cancelSweepStatus = { state: 'never-run' };
app.get('/api/cancel-sweep/status', (req, res) => res.json(cancelSweepStatus));
app.get('/api/cancel-sweep', async (req, res) => {
  if (process.env.SYNC_ENABLED !== 'true') return res.status(403).json({ error: 'SYNC_ENABLED is false' });
  if (cancelSweepRunning) return res.status(409).json({ error: 'A sweep is already running', status: cancelSweepStatus });
  const hours = Math.min(parseInt(req.query.hours || '48', 10) || 48, 24 * 120);
  cancelSweepRunning = true;
  cancelSweepStatus = { state: 'fetching', hours, startedAt: new Date().toISOString() };
  res.json({ started: true, hours });
  setImmediate(async () => {
    try {
      const { dates, count, errors } = await ordersPoller.fetchCanceledOrderDates(hours);
      const today = pstDateStr();
      const targets = [...dates].filter(d => d < today).sort();
      Object.assign(cancelSweepStatus, { state: 'rebuilding', canceledOrders: count, fetchErrors: errors, targets, done: [], failed: [] });
      console.log(`[CancelSweep] manual (${hours}h): ${count} canceled order(s), ${targets.length} day(s) to re-finalize`);
      for (const d of targets) {
        const ok = await reconcileDayFromOrders(d, 'CancelSweep');
        cancelSweepStatus[ok ? 'done' : 'failed'].push(d);
      }
      cancelSweepStatus.state = 'complete';
      cancelSweepStatus.finishedAt = new Date().toISOString();
      console.log(`[CancelSweep] manual sweep complete: ${cancelSweepStatus.done.length}/${targets.length} day(s) re-finalized`);
    } catch (err) {
      cancelSweepStatus.state = 'error';
      cancelSweepStatus.error = err.message;
      console.error('[CancelSweep] manual error:', err.message);
    } finally {
      cancelSweepRunning = false;
    }
  });
});

app.get('/api/health', async (req, res) => {
  try {
    // Browser view shows recent events from the last 7 days
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    res.json(await computeHealthReport({ sinceIso: sevenDaysAgo }));
  } catch (err) {
    console.error('[health]', err);
    res.status(500).json({ error: err.message });
  }
});

// One-time cleanup: filter specific alert types out of brand.recentAlerts. Used to
// clear stale false-positive events after fixing detection logic.
//   POST /api/health/clear-alerts  { "types": ["content_changed"] }
app.post('/api/health/clear-alerts', async (req, res) => {
  try {
    const types = Array.isArray(req.body?.types) ? new Set(req.body.types) : null;
    if (!types || types.size === 0) return res.status(400).json({ error: 'body.types required (array of alert types to clear)' });

    const data = await loadBrands();
    let removed = 0;
    for (const b of data.brands) {
      if (!b.recentAlerts?.length) continue;
      const before = b.recentAlerts.length;
      b.recentAlerts = b.recentAlerts.filter(a => !types.has(a.type));
      removed += before - b.recentAlerts.length;
    }
    await saveBrands(data);
    res.json({ removed, types: [...types] });
  } catch (err) {
    console.error('[health/clear-alerts]', err);
    res.status(500).json({ error: err.message });
  }
});

// Trigger seller name scraping on-demand. Scrapes any non-cached or stale seller IDs
// that appear in buyBoxOwnerHistory (excluding General Wholesale + Unknown Brand).
app.post('/api/health/scrape-seller-names', async (req, res) => {
  try {
    const { scrapeSellerNames } = require('./sync/amazon');
    const { brands } = await loadBrands();
    const sellerNames = await loadSellerNames();
    const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
    const ourSellerId = process.env.SP_API_SELLER_ID;
    const skip = new Set(['general-wholesale', 'unknown-brand']);
    const idsByMp = sellerIdsToScrape(brands, sellerNames, { skip, ourSellerId, refreshMs: REFRESH_MS });
    const scrapedByMp = {};
    for (const [mp, ids] of Object.entries(idsByMp)) {
      scrapedByMp[mp] = await scrapeSellerNames([...ids], mp);
    }
    const updated = Object.assign({ ...sellerNames }, ...Object.values(scrapedByMp));
    await saveSellerNames(updated);
    res.json({
      scraped:   Object.fromEntries(Object.entries(scrapedByMp).map(([mp, n]) => [mp, Object.keys(n).length])),
      attempted: Object.fromEntries(Object.entries(idsByMp).map(([mp, s]) => [mp, s.size])),
      cacheSize: Object.keys(updated).length,
    });
  } catch (err) {
    console.error('[health/scrape-seller-names]', err);
    res.status(500).json({ error: err.message });
  }
});

// Trigger the Slack digest manually. Requires SLACK_DIGEST_ENABLED=true in .env.
app.post('/api/health/digest', async (req, res) => {
  if (process.env.SLACK_DIGEST_ENABLED !== 'true') {
    return res.status(403).json({ error: 'Slack digest is disabled. Set SLACK_DIGEST_ENABLED=true to enable.' });
  }
  try {
    const settings = await loadPoSettings();
    const sinceIso = settings.lastDigestAt || new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const report = await computeHealthReport({ sinceIso });
    const { postSlackDigest } = require('./slack/digest');
    const result = await postSlackDigest({
      ...report,
      dashboardUrl: process.env.DASHBOARD_URL || 'http://localhost:3000/brands.html'
    });
    if (result.posted) {
      await updatePoSettings(s => ({ ...s, lastDigestAt: new Date().toISOString() }));
    }
    res.json({ ...result, summary: report.summary });
  } catch (err) {
    console.error('[health/digest]', err);
    res.status(500).json({ error: err.message });
  }
});

// Weekly performance digest — last full Mon–Sun week vs the week before,
// per brand, to Slack. ?dry=1 returns the lines without posting (preview).
// Cron fires Monday 13:00 UTC (6am PT); this endpoint is the manual trigger.
async function runWeeklyDigest({ dry = false } = {}) {
  const { weekRanges, buildWeeklyDigest, cogsGaps } = require('./slack/weeklyDigest');
  const range = weekRanges();
  const [curPayload, prevPayload, { brands }, fx, pm] = await Promise.all([
    buildBrandMetricsForRange(range.cur.from, range.cur.to),
    buildBrandMetricsForRange(range.prev.from, range.prev.to),
    loadBrands(),
    fetchFxRate(),
    loadPresetMetrics(),
  ]);
  const digest = buildWeeklyDigest({
    curPayload, prevPayload, brands, fx, range,
    gaps: cogsGaps(pm.presets?.last30d, brands, fx),
    dashboardUrl: process.env.DASHBOARD_URL || 'http://localhost:3000/brands.html',
  });
  if (dry) return { posted: false, dry: true, range, fallback: digest.fallback, lines: digest.lines };
  const { postBlocks } = require('./slack/digest');
  const result = await postBlocks(digest);
  return { ...result, range, fallback: digest.fallback };
}

app.post('/api/digest/weekly', async (req, res) => {
  if (process.env.SLACK_DIGEST_ENABLED !== 'true' && req.query.dry !== '1') {
    return res.status(403).json({ error: 'Slack digest is disabled. Set SLACK_DIGEST_ENABLED=true to enable.' });
  }
  try {
    res.json(await runWeeklyDigest({ dry: req.query.dry === '1' }));
  } catch (err) {
    console.error('[digest/weekly]', err);
    res.status(500).json({ error: err.message });
  }
});

// Missing-Sellerboard-cost worklist (admin page): every ASIN/marketplace
// that sold in the trailing 30d without a Sellerboard unit cost, ranked by
// revenue. These rows are what trips the profit guardrails; the fix is
// entering the cost in Sellerboard → Products (self-heals on the next feed).
app.get('/api/cogs-gaps', async (req, res) => {
  try {
    const [{ brands }, pm, fx] = await Promise.all([loadBrands(), loadPresetMetrics(), fetchFxRate()]);
    const preset = pm.presets?.last30d;
    const { cogsGaps } = require('./slack/weeklyDigest');
    const gaps = cogsGaps(preset, brands, fx);
    res.json({
      window: preset ? { from: preset.startDate, to: preset.endDate } : null,
      gaps,
      totalRevenueCad: gaps.reduce((s, g) => s + g.revenueCad, 0),
    });
  } catch (err) {
    console.error('[cogs-gaps]', err);
    res.status(500).json({ error: err.message });
  }
});

// Margin guard — daily anomaly check (slack/marginGuard.js): trailing 7 full
// days vs the prior 28 per brand; posts to Slack ONLY when something is off
// baseline. ?dry=1 evaluates without posting. Cron: 13:30 UTC daily, after
// the Sellerboard feed crons, gated like the other digests.
async function runMarginGuard({ dry = false } = {}) {
  const { checkAnomalies, buildGuardMessage } = require('./slack/marginGuard');
  const to7 = pstSubtractDays(pstDateStr(), 1), from7 = pstSubtractDays(to7, 6);
  const toB = pstSubtractDays(from7, 1), fromB = pstSubtractDays(toB, 27);
  const [curPayload, basePayload, { brands }, fx] = await Promise.all([
    buildBrandMetricsForRange(from7, to7),
    buildBrandMetricsForRange(fromB, toB),
    loadBrands(),
    fetchFxRate(),
  ]);
  const opts = {};
  for (const [env, key] of [['MG_MIN_SALES7', 'minSales7'], ['MG_MIN_ADSPEND7', 'minAdSpend7'], ['MG_MARGIN_DROP_PTS', 'marginDropPts'], ['MG_TACOS_RISE_PTS', 'tacosRisePts']]) {
    if (process.env[env] != null && process.env[env] !== '') opts[key] = Number(process.env[env]);
  }
  const anomalies = checkAnomalies({ curPayload, basePayload, brands, fx, opts });
  const ranges = { cur: { from: from7, to: to7 }, base: { from: fromB, to: toB } };
  if (!anomalies.length) return { posted: false, clean: true, ranges, anomalies };
  if (dry) return { posted: false, dry: true, ranges, anomalies };
  const { postBlocks } = require('./slack/digest');
  const result = await postBlocks(buildGuardMessage(anomalies, ranges));
  return { ...result, ranges, anomalies };
}

app.post('/api/digest/margin-guard', async (req, res) => {
  if (process.env.SLACK_DIGEST_ENABLED !== 'true' && req.query.dry !== '1') {
    return res.status(403).json({ error: 'Slack digest is disabled. Set SLACK_DIGEST_ENABLED=true to enable.' });
  }
  try {
    res.json(await runMarginGuard({ dry: req.query.dry === '1' }));
  } catch (err) {
    console.error('[digest/margin-guard]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bulk-template', async (req, res) => {
  try {
    const [brandData, pm] = await Promise.all([loadBrands(), loadPresetMetrics()]);
    const { brands } = brandData;
    const preset = pm.presets?.last30d || pm.presets?.[Object.keys(pm.presets || {})[0]];
    const brandMetrics = preset?.brands || {};

    // Buy Cost and COGS are DIFFERENT and both are needed (Mike, 2026-07-15):
    // Buy Cost is the item cost on the supplier invoice; COGS is the landed
    // cost — buy cost plus prep, freight, customs. Buy Cost was missing from
    // this template, so it was the one field of the three that couldn't be
    // filled from a spreadsheet: 341 ASINs, one at a time.
    //
    // ?missing=1 filters to rows missing any of the big three: Supplier
    // Product Name, Buy Cost, or COGS (CA and US both empty — one marketplace
    // filled counts as set, since single-marketplace products legitimately
    // leave the other blank). ?missing=1&countOnly=1 returns just the count
    // for the button badge. Same columns either way, so the existing upload
    // path handles both files identically.
    const missingOnly = req.query.missing === '1';
    const headers = ['Brand', 'ASIN', 'Title', 'SKU', 'UPC', 'Lead Time (days)', 'Case Pack Size (units)', 'Stock #', 'Supplier Product Name', 'Buy Cost (item only)', 'COGS (CA)', 'COGS (US)'];
    const csvRows = [headers];
    const blank = v => v == null || v === '';

    for (const brand of brands.filter(b => b.id !== 'unknown-brand').sort((a, b) => a.name.localeCompare(b.name))) {
      const skuMap = Object.fromEntries((brandMetrics[brand.id]?.skus || []).map(s => [s.asin, s]));
      for (const asin of brand.asins) {
        const sku = skuMap[asin];
        const cfg = brand.asinConfig?.[asin] || {};
        const supplierName = cfg.supplierName || '';
        const buyCost = brand.buyCost?.[asin] ?? '';
        const cogsCa  = brand.cogsPerMarketplace?.[asin]?.CA ?? brand.cogs?.[asin] ?? '';
        const cogsUs  = brand.cogsPerMarketplace?.[asin]?.US ?? '';
        if (missingOnly && !(blank(supplierName) || blank(buyCost) || (blank(cogsCa) && blank(cogsUs)))) continue;
        csvRows.push([
          brand.name,
          asin,
          sku?.title || brand.asinTitles?.[asin] || '',
          sku?.sellerSku || brand.asinSkus?.[asin] || '',
          brand.upcs?.[asin] || '',
          brand.leadTimes?.[asin] ?? '',
          brand.casePacks?.[asin] ?? '',
          cfg.stockNumber || '',
          supplierName,
          buyCost,
          cogsCa,
          cogsUs
        ]);
      }
    }

    if (req.query.countOnly === '1') {
      return res.json({ count: csvRows.length - 1 });
    }

    const escape = v => {
      const s = String(v ?? '');
      return (s.includes(',') || s.includes('"') || s.includes('\n')) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const csv = csvRows.map(r => r.map(escape).join(',')).join('\r\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${missingOnly ? 'rmc-product-data-missing.csv' : 'rmc-product-data.csv'}"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bulk-update', async (req, res) => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates) || !updates.length) return res.status(400).json({ error: 'No updates provided' });

    const brandData = await loadBrands();
    const { brands } = brandData;
    let updatedAsins = 0;

    for (const u of updates) {
      const brand = brands.find(b => b.id === u.brandId);
      if (!brand || !brand.asins.includes(u.asin)) continue;

      const { asin } = u;
      if (u.leadTime !== '' && u.leadTime != null) {
        brand.leadTimes = brand.leadTimes || {};
        brand.leadTimes[asin] = Number(u.leadTime);
      }
      if (u.casePack !== '' && u.casePack != null) {
        brand.casePacks = brand.casePacks || {};
        brand.casePacks[asin] = Number(u.casePack);
      }
      if (u.upc != null) {
        brand.upcs = brand.upcs || {};
        brand.upcs[asin] = u.upc;
      }
      if (u.stockNumber != null || u.supplierName != null) {
        brand.asinConfig = brand.asinConfig || {};
        brand.asinConfig[asin] = brand.asinConfig[asin] || {};
        if (u.stockNumber != null) brand.asinConfig[asin].stockNumber = u.stockNumber;
        if (u.supplierName != null) brand.asinConfig[asin].supplierName = u.supplierName;
      }
      // Buy Cost = item cost on the supplier invoice. Distinct from COGS, which
      // is the landed cost (buy cost + prep, freight, customs). Both are real
      // and both are needed — do not collapse them.
      if (u.buyCost !== '' && u.buyCost != null) {
        const n = Number(u.buyCost);
        if (!isNaN(n) && n >= 0) {
          brand.buyCost = brand.buyCost || {};
          brand.buyCost[asin] = n;
        }
      }
      if (u.cogsCa !== '' && u.cogsCa != null) {
        brand.cogsPerMarketplace = brand.cogsPerMarketplace || {};
        brand.cogsPerMarketplace[asin] = brand.cogsPerMarketplace[asin] || {};
        brand.cogsPerMarketplace[asin].CA = Number(u.cogsCa);
      }
      if (u.cogsUs !== '' && u.cogsUs != null) {
        brand.cogsPerMarketplace = brand.cogsPerMarketplace || {};
        brand.cogsPerMarketplace[asin] = brand.cogsPerMarketplace[asin] || {};
        brand.cogsPerMarketplace[asin].US = Number(u.cogsUs);
      }
      updatedAsins++;
    }

    await saveBrands(brandData);
    res.json({ success: true, updatedAsins });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Boot-time schema ensure ───────────────────────────────────────────────────
// Runs idempotent migrations from sql/ when DATABASE_URL is present in the
// environment (Render). Machines without the db password skip cleanly — the
// standing scripts/run-migration.js flow still covers everything else. Only
// migrations listed here run, and each MUST be safe to re-run on every boot
// (CREATE TABLE / CREATE INDEX IF NOT EXISTS only — no data rewrites).
const BOOT_MIGRATIONS = ['sql/daily-fees-asin.sql', 'sql/fx-rates.sql', 'sql/sellerboard-daily.sql', 'sql/metric-reconciliation.sql', 'sql/perf-indexes.sql', 'sql/promo-credits.sql', 'sql/promo-claims.sql', 'sql/enable-rls.sql', 'sql/sellerboard-fee-detail.sql', 'sql/inventory-reserved-detail.sql', 'sql/ads-uk.sql'];
async function ensureBootMigrations() {
  if (!process.env.DATABASE_URL) {
    console.log('[BootMigrate] DATABASE_URL not set — skipped (use scripts/run-migration.js)');
    return;
  }
  const { Client } = require('pg');
  const fsMod = require('fs');
  const pathMod = require('path');
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    await client.connect();
    for (const file of BOOT_MIGRATIONS) {
      const sql = fsMod.readFileSync(pathMod.join(__dirname, file), 'utf8');
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
      console.log(`[BootMigrate] ensured ${file}`);
    }
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('[BootMigrate] failed (non-fatal, dashboard runs without it):', e.message);
  } finally {
    try { await client.end(); } catch {}
  }
}

// One-shot ASIN mappings applied at boot (idempotent: no-op once the ASIN
// is in the target brand). The remote build session can't reach the authed
// admin API, but a deploy runs here WITH credentials — so a mapping decided
// in chat ships as code and self-applies. Root-caused 2026-09-10: both had
// real sales but were in no brand's asins[] (the 'invisibles' bug).
const BOOT_ASIN_MAPPINGS = [
  { asin: 'B0GLZ1448F', brandId: 'zellies' },  // 540ct Spearmint Mints — Zellies' missing 23 Aug units
  { asin: 'B007ACZW1I', brandId: 'trimax' },   // TDBC22516 Double Tow Ball Mount
  // Mike, 2026-09-10: Omega Alpha / Pacha / Jr Watkins are wholesale SKUs.
  { asin: 'B00CORLP2Y', brandId: 'general-wholesale' }, // Omega Alpha Liver Flush
  { asin: 'B0032FDNRM', brandId: 'general-wholesale' }, // Omega Alpha GlucosaPet
  { asin: 'B07ZMGTYS7', brandId: 'general-wholesale' }, // Omega Alpha Probiotic 8 Plus 1kg
  { asin: 'B01DOCYG28', brandId: 'general-wholesale' }, // Omega Alpha Kidney Plus
  { asin: 'B007YNHVOY', brandId: 'general-wholesale' }, // Omega Alpha Probiotic 8 Plus Dog
  { asin: 'B0884WMQ45', brandId: 'general-wholesale' }, // Pacha Soap Whipped Soap Scrub
  { asin: 'B07TTDJ6B3', brandId: 'general-wholesale' }, // Jr Watkins Hand Soap Refill
  { asin: 'B0FPTLTZ4H', brandId: 'supreme-petfoods' },  // Tiny Friends Farm Bathing Sand
  // Zollipops recovery (Mike, 2026-09-10): the brand card was created, ASINs
  // assigned, then both duplicate cards got deleted — so the orphan repair had
  // no live brand to restamp into and parked everything in unknown-brand.
  // BOOT_BRANDS below recreates the brand; the full SKU list comes from the
  // Sellerboard catalog (all ZP-* SKUs in the RMC account).
  { asin: 'B0CSDXL3MZ', brandId: 'zollipops' }, // Zolli Caramelz Chocolate Caramel 142g
  { asin: 'B0HFKQKGT4', brandId: 'zollipops' }, // Zolli Caramelz Chocolate Caramel 85g
  { asin: 'B00NUW6GHG', brandId: 'zollipops' }, // Clean Teeth Lollipops Variety 147g
  { asin: 'B076QRBRLS', brandId: 'zollipops' }, // Clean Teeth Lollipops Variety 88g
  { asin: 'B00NUW6DYW', brandId: 'zollipops' }, // Clean Teeth Pops Raspberry 15ct
  { asin: 'B0DFRSQGDF', brandId: 'zollipops' }, // Sour Zaffi Taffy 141g
  { asin: 'B0HFKFC9JF', brandId: 'zollipops' }, // Sour Zaffi Taffy 85g
  { asin: 'B0C6W88TZ5', brandId: 'zollipops' }, // Lollipops Variety 88g 2-Pack
  { asin: 'B0B3B4JTWL', brandId: 'zollipops' }, // Vitamin C Lollipops Variety 226g
  { asin: 'B0198DHO76', brandId: 'zollipops' }, // Hexagon Variety Jar 150ct
];
// Brands recreated at boot (same chat-decision-ships-as-code pattern as the
// mappings). Idempotent: skipped when a brand with the same id or normalized
// name already exists.
const BOOT_BRANDS = [
  { id: 'zollipops', name: 'Zollipops', marketplace: 'CA' },
];
async function applyBootAsinMappings() {
  const mapped = []; // { asin, brandId } actually added this boot
  try {
    await mutateBrands(data => {
      let changed = false;
      mapped.length = 0; // replay-safe: recomputed against fresh state
      for (const spec of BOOT_BRANDS) {
        if (data.brands.some(b => b.id === spec.id || brandKey(b.name) === brandKey(spec.name))) continue;
        const color = BRAND_COLORS[data.brands.length % BRAND_COLORS.length];
        data.brands.push({ ...spec, color, asins: [], createdAt: new Date().toISOString().split('T')[0] });
        changed = true;
        console.log(`[BootMap] created brand '${spec.id}'`);
      }
      for (const { asin, brandId } of BOOT_ASIN_MAPPINGS) {
        const brand = data.brands.find(b => b.id === brandId);
        if (!brand) { console.warn(`[BootMap] brand '${brandId}' not found — ${asin} skipped`); continue; }
        if (brand.asins.includes(asin)) continue;
        // Respect a manual assignment made after this list was written.
        const holder = data.brands.find(b => b.id !== brandId && b.id !== 'unknown-brand' && b.asins.includes(asin));
        if (holder) { console.log(`[BootMap] ${asin} already in '${holder.id}' — left alone`); continue; }
        brand.asins.push(asin);
        const ub = data.brands.find(b => b.id === 'unknown-brand');
        if (ub?.asins) ub.asins = ub.asins.filter(a => a !== asin);
        mapped.push({ asin, brandId });
        changed = true;
        console.log(`[BootMap] ${asin} → ${brandId}`);
      }
      return changed;
    }, { tag: 'BootMap' });
    // Restamp history rows parked under unknown-brand/null so the brand's
    // reports pick up the past days (mirrors the admin add-asin flow).
    for (const { asin, brandId } of mapped) {
      await reattributeUnknownHistory([asin], brandId, 'BootMap');
    }
  } catch (e) {
    console.warn('[BootMap] failed (non-fatal):', e.message);
  }
}

// One-shot Sellerboard history seed. Sellerboard offers no longer-period
// Automation link (Mike, 2026-09-11), so the pre-feed coverage gap
// (Aug 1–7, before the standard feed's first ingest on Aug 8) was pulled
// through the Sellerboard dashboard API instead and ships as
// data/sb-backfill-2026-08.json: per-(UTC day, marketplace, SKU) rows in
// account currency (USD), validated to the cent against Sellerboard's own
// account-day totals (the account-level FBAInboundTransportationFee, which
// the dashboard doesn't attach to products, is allocated across that day's
// unit-selling rows so account/brand profit closes exactly). The loader
// mirrors the feed ingest: brand ids stamped from the live brands blob,
// money converted USD → marketplace-native at each day's rate, upserted on
// (date, mp_id, sku). A (day, marketplace) that already has ANY
// sellerboard_daily rows is skipped — real feed data always wins, so this
// is a no-op everywhere except the seeded gap, and safe on every boot.
// Known limit: dashboard days are UTC, feed days are PST — boundary-hour
// orders can sit one day off; block totals are exact.
async function applySellerboardBackfill() {
  const tag = 'SbBackfill';
  try {
    const fsMod = require('fs');
    const file = path.join(__dirname, 'data', 'sb-backfill-2026-08.json');
    if (!fsMod.existsSync(file)) return;
    const seed = JSON.parse(fsMod.readFileSync(file, 'utf8'));
    const groups = {};
    for (const r of seed.rows || []) (groups[`${r.date}|${r.mp_id}`] = groups[`${r.date}|${r.mp_id}`] || []).push(r);
    const pending = [];
    for (const [key, rows] of Object.entries(groups)) {
      const [date, mpId] = key.split('|');
      const { data, error } = await supabase.from('sellerboard_daily')
        .select('sku').eq('date', date).eq('mp_id', mpId).limit(1);
      if (error) { console.warn(`[${tag}] coverage check ${key}: ${error.message} — seed skipped`); return; }
      if (data && data.length) continue; // real feed rows present — never overwrite
      pending.push(...rows);
    }
    if (!pending.length) return; // all seeded days already covered
    const asinBrand = {};
    try {
      const { brands } = await loadBrands();
      for (const b of brands || []) for (const a of (b.asins || [])) asinBrand[a] = b.id;
    } catch (e) { console.warn(`[${tag}] brands blob unavailable (${e.message}) — rows stamped unknown-brand`); }
    const fetchedAt = new Date().toISOString();
    for (const r of pending) { r.brand_id = asinBrand[r.asin] || 'unknown-brand'; r.fetched_at = fetchedAt; }
    const dates = pending.map(r => r.date);
    const from = dates.reduce((a, b) => (a < b ? a : b)), to = dates.reduce((a, b) => (a > b ? a : b));
    const FX = require('./sync/fxRates');
    const SB = require('./sync/sellerboard');
    const daily = await FX.loadDailyRates(supabase, from, to);
    const live = await FX.fetchLatestToCad();
    const { stats } = SB.convertRows(pending, { rateFor: FX.makeRateResolver({ daily, live }) });
    const written = await SB.upsertRows(supabase, pending, tag);
    console.log(`[${tag}] seeded ${written} rows for ${from}..${to} (fx: ${Object.entries(stats).map(([k, v]) => `${k}=${v}`).join(' ') || 'native'})`);
  } catch (e) {
    console.warn(`[${tag}] failed (non-fatal):`, e.message);
  }
}

// Repair rows stamped with a brand_id that no longer exists — the residue of
// a deleted (or lookalike-slug) brand. ASIN assignment restamps history via
// reattributeUnknownHistory, so a brand deleted minutes after mapping leaves
// its rows orphaned under a dead id (Zollipops, 2026-09-10) — invisible in
// Admin, excluded from every report. Recovery: a dead id whose normalized
// name matches a live brand restamps to that brand and
// the orphaned ASINs join it; anything else restamps to unknown-brand, where
// the reconcile pass will surface it for a human decision. Idempotent.
async function repairOrphanBrandIds() {
  try {
    const data = await loadBrands();
    const liveIds = new Set(data.brands.map(b => b.id));
    const byKey = Object.fromEntries(data.brands.map(b => [brandKey(b.name), b.id]));
    const orphans = {}; // deadId → Set(asins)
    for (const table of ['daily_metrics', 'daily_metrics_mp', 'sellerboard_daily']) {
      for (let off = 0; ; off += 1000) {
        const { data: rows, error } = await supabase.from(table).select('asin,brand_id')
          .not('brand_id', 'is', null).range(off, off + 999);
        if (error) { console.warn(`[OrphanRepair] ${table}:`, error.message); break; }
        for (const r of (rows || [])) {
          if (!liveIds.has(r.brand_id)) (orphans[r.brand_id] = orphans[r.brand_id] || new Set()).add(r.asin);
        }
        if (!rows || rows.length < 1000) break;
      }
    }
    const deadIds = Object.keys(orphans);
    if (!deadIds.length) return;
    for (const deadId of deadIds) {
      const target = byKey[brandKey(deadId)] || 'unknown-brand';
      const asins = [...orphans[deadId]];
      for (const table of ['daily_metrics', 'daily_metrics_mp', 'sellerboard_daily']) {
        const { error } = await supabase.from(table).update({ brand_id: target }).eq('brand_id', deadId);
        if (error) console.warn(`[OrphanRepair] ${table} ${deadId}→${target}:`, error.message);
      }
      if (target !== 'unknown-brand') {
        await mutateBrands(d => {
          const brand = d.brands.find(b => b.id === target);
          if (!brand) return false;
          const before = new Set(brand.asins);
          for (const a of asins) if (!before.has(a)) brand.asins.push(a);
          const ub = d.brands.find(b => b.id === 'unknown-brand');
          if (ub?.asins) ub.asins = ub.asins.filter(a => !asins.includes(a));
          return brand.asins.length !== before.size;
        }, { tag: 'OrphanRepair' });
      }
      console.log(`[OrphanRepair] dead brand_id '${deadId}' → '${target}' (${asins.length} ASINs: ${asins.slice(0, 8).join(', ')}${asins.length > 8 ? '…' : ''})`);
    }
  } catch (e) {
    console.warn('[OrphanRepair] failed (non-fatal):', e.message);
  }
}

app.listen(PORT, () => {
  console.log(`RMC Brand Dashboard → http://localhost:${PORT}`);
  ensureBootMigrations().then(() => applySellerboardBackfill()).then(() => loadStoredAdsCredentials());
  applyBootAsinMappings().then(() => repairOrphanBrandIds());
  // Warm the Puppeteer Chrome install at boot: Render doesn't persist the
  // browser from build to runtime, so without this the FIRST PDF after every
  // deploy pays a 30-60s runtime install on the user's click.
  ensureBrowserInstalled().catch(e => console.warn('[Puppeteer] boot warm-install failed (will retry on first PDF):', e.message));
  if (process.env.SYNC_ENABLED === 'true') {
    scheduleDailySync();
  } else {
    console.log('[AutoSync] Disabled (SYNC_ENABLED != true) — set SYNC_ENABLED=true on Render to enable');
  }
});

// ── Background financial events patch (runs after core sync completes) ────────
async function backgroundUpdateFinancials(tag = 'Finances') {
  console.log(`[${tag}] Background financial events fetch starting...`);
  try {
    const { fetchFinancialEvents } = require('./sync/amazon');
    const financialsMap = await fetchFinancialEvents();
    if (syncState.status === 'syncing') {
      console.log(`[${tag}] New sync started while fetching financials — skipping patch to avoid overwrite`);
      return;
    }
    blobCache.presets = null;
    const pm = await loadPresetMetrics();
    const touched = {};
    for (const [presetKey, financials] of Object.entries(financialsMap)) {
      if (pm.presets?.[presetKey]) {
        touched[presetKey] = true;
        // Preserve adSpend set by Phase 3 ads sync — financial events adSpend is unreliable
        // (often 0 for this account). Keep whichever source has the higher value.
        const existing = pm.presets[presetKey].financials || {};
        for (const cur of ['CAD', 'USD']) {
          const existingSpend = existing[cur]?.adSpend || 0;
          const incomingSpend = financials[cur]?.adSpend || 0;
          if (existingSpend > incomingSpend) {
            financials[cur] = financials[cur] || {};
            financials[cur].adSpend = existingSpend;
          }
        }
        pm.presets[presetKey].financials = financials;
      }
    }
    await savePresetMetrics({ ...pm, presets: Object.fromEntries(Object.keys(touched).map(k => [k, pm.presets[k]])) });
    console.log(`[${tag}] Financial events patched into preset-metrics`);
  } catch (err) {
    console.warn(`[${tag}] Background financials failed:`, err.message);
  }
}

// ── Shared full-sync runner (used by manual /api/sync and auto-sync) ──────────
async function runFullSync(tag = 'Sync') {
  if (syncState.status === 'syncing') {
    console.log(`[${tag}] Skipped — sync already in progress`);
    return;
  }
  console.log(`[${tag}] Starting...`);
  syncState = { status: 'syncing', lastSync: null, error: null };

  // Stamp attempt time before anything else so restarts don't re-trigger immediately
  try {
    await presetStore.saveMeta(supabase, { lastSyncAttempt: new Date().toISOString() });
    blobCache.presets = null;
  } catch (e) { console.warn(`[${tag}] lastSyncAttempt stamp failed:`, e.message); }

  try {
    const { syncBrandMetrics, fetchUpcsForAsins } = require('./sync/amazon');
    const { startAdReports, finishAdReports } = require('./sync/ads');
    const data = await loadBrands();

    // Phase 1: kick off ads reports before SP sync starts
    let adHandles = {};
    let adsPopulated = false;
    try {
      const todayPst = pstDateStr();
      const yest     = pstSubtractDays(todayPst, 1);
      const [ty, tm] = todayPst.split('-').map(Number);
      const lmsStr   = `${tm === 1 ? ty - 1 : ty}-${String(tm === 1 ? 12 : tm - 1).padStart(2, '0')}-01`;
      const lmeStr   = pstSubtractDays(`${String(ty).padStart(4,'0')}-${String(tm).padStart(2,'0')}-01`, 1);
      const ranges = {
        yesterday: { startDate: yest,                        endDate: yest  },
        last7d:    { startDate: pstSubtractDays(yest, 6),    endDate: yest  },
        last14d:   { startDate: pstSubtractDays(yest, 13),   endDate: yest  },
        last30d:   { startDate: pstSubtractDays(yest, 29),   endDate: yest  },
        lastMonth: { startDate: lmsStr,                      endDate: lmeStr },
      };
      const entries = [];
      for (const [key, { startDate, endDate }] of Object.entries(ranges)) {
        const handles = await startAdReports(startDate, endDate);
        entries.push([key, { handles, startDate, endDate }]);
        await new Promise(r => setTimeout(r, 1000)); // 1s between ad report creates
      }
      adHandles = Object.fromEntries(entries);
      console.log(`[${tag}] Ads reports submitted — baking while SP sync runs...`);
    } catch (adsCreateErr) {
      console.warn(`[${tag}] Ads report creation failed (non-fatal):`, adsCreateErr.message);
    }

    // Seed image cache from Supabase so amazon.js doesn't try to re-fetch images already stored
    try {
      const existingPm = await loadPresetMetrics();
      const supabaseImages = {};
      for (const preset of Object.values(existingPm.presets || {})) {
        for (const bm of Object.values(preset.brands || {})) {
          for (const sku of (bm.skus || [])) {
            if (sku.asin && sku.imageUrl) supabaseImages[sku.asin] = sku.imageUrl;
          }
        }
      }
      if (Object.keys(supabaseImages).length > 0) {
        const imgCachePath = path.join(DATA_DIR, 'image-cache.json');
        let existingCache = {};
        try { existingCache = JSON.parse(fs.readFileSync(imgCachePath, 'utf8')); } catch {}
        const merged = { ...supabaseImages, ...existingCache }; // disk wins if both have it
        fs.writeFileSync(imgCachePath, JSON.stringify(merged));
        console.log(`[${tag}] Seeded image cache: ${Object.keys(supabaseImages).length} from Supabase, ${Object.keys(merged).length} total`);
      }
    } catch (imgSeedErr) {
      console.warn(`[${tag}] Image cache seed failed (non-fatal):`, imgSeedErr.message);
    }

    // Phase 2: SP-API sync
    const { presets, updatedBrands, stTrafficByMp } = await syncBrandMetrics(data.brands);
    await saveSyncResults(updatedBrands);

    // Phase 3: collect ads results and merge
    try {
      const adResultEntries = await Promise.all(
        Object.entries(adHandles).map(async ([key, { handles, startDate, endDate }]) => {
          const adData = await finishAdReports(handles, startDate, endDate);
          return [key, adData];
        })
      );
      const adDataByPreset = Object.fromEntries(adResultEntries);

      for (const [presetKey, preset] of Object.entries(presets)) {
        const adData = adDataByPreset[presetKey] || {};
        let totalSpendCad = 0, totalSpendUsd = 0;

        for (const brandMetrics of Object.values(preset.brands)) {
          let bSpendCad = 0, bSpendUsd = 0, bSalesCad = 0, bSalesUsd = 0;
          let bClicks = 0, bImpressions = 0, bOrders = 0;

          for (const sku of (brandMetrics.skus || [])) {
            const ad = adData[sku.asin];
            if (ad) {
              sku.spendCad           = ad.spendCad;
              sku.spendUsd           = ad.spendUsd;
              sku.attributedSalesCad = ad.attributedSalesCad;
              sku.attributedSalesUsd = ad.attributedSalesUsd;
              sku.adClicks           = ad.clicks;
              sku.adImpressions      = ad.impressions;
              sku.adOrders           = ad.orders;
              sku.acos               = ad.acos;
              sku.roas               = ad.roas;
              sku.cpc                = ad.cpc;
              sku.ctr                = ad.ctr;
              sku.adCvr              = ad.adCvr;
              bSpendCad    += ad.spendCad           || 0;
              bSpendUsd    += ad.spendUsd           || 0;
              bSalesCad    += ad.attributedSalesCad || 0;
              bSalesUsd    += ad.attributedSalesUsd || 0;
              bClicks      += ad.clicks      || 0;
              bImpressions += ad.impressions || 0;
              bOrders      += ad.orders      || 0;
            }
          }

          const bSpend = bSpendCad + bSpendUsd;
          const bSales = bSalesCad + bSalesUsd;
          brandMetrics.adSummary = {
            spendCad: Math.round(bSpendCad * 100) / 100,
            spendUsd: Math.round(bSpendUsd * 100) / 100,
            attributedSalesCad: Math.round(bSalesCad * 100) / 100,
            attributedSalesUsd: Math.round(bSalesUsd * 100) / 100,
            clicks: bClicks, impressions: bImpressions, orders: bOrders,
            acos:  bSales > 0 ? Math.round(bSpend / bSales * 10000) / 100 : null,
            roas:  bSpend > 0 ? Math.round(bSales / bSpend * 100) / 100 : null,
            ctr:   bImpressions > 0 ? Math.round(bClicks / bImpressions * 100000) / 1000 : null,
            cpc:   bClicks > 0 ? Math.round(bSpend / bClicks * 10000) / 10000 : null,
            adCvr: bClicks > 0 ? Math.round(bOrders / bClicks * 10000) / 100 : null,
          };
          totalSpendCad += bSpendCad;
          totalSpendUsd += bSpendUsd;
        }

        preset.financials = preset.financials || {};
        preset.financials.CAD = preset.financials.CAD || {};
        preset.financials.USD = preset.financials.USD || {};
        if (totalSpendCad > 0) preset.financials.CAD.adSpend = Math.round(totalSpendCad * 100) / 100;
        if (totalSpendUsd > 0) preset.financials.USD.adSpend = Math.round(totalSpendUsd * 100) / 100;
      }
      adsPopulated = true;
      console.log(`[${tag}] Ads data merged`);
    } catch (adsErr) {
      console.warn(`[${tag}] Ads collection failed (non-fatal):`, adsErr.message);
    }

    const lastSync = new Date().toISOString();
    // Merge new preset data into existing (don't wipe presets not included in this sync)
    const existing = await loadPresetMetrics();

    // If ads failed this sync, carry forward ad data from the previous sync
    if (!adsPopulated) {
      for (const [presetKey, preset] of Object.entries(presets)) {
        const prev = existing.presets?.[presetKey];
        if (!prev) continue;
        // Preserve preset-level ad spend in financials
        if (prev.financials?.CAD?.adSpend > 0 && !(preset.financials?.CAD?.adSpend > 0)) {
          preset.financials = preset.financials || {};
          preset.financials.CAD = preset.financials.CAD || {};
          preset.financials.CAD.adSpend = prev.financials.CAD.adSpend;
        }
        if (prev.financials?.USD?.adSpend > 0 && !(preset.financials?.USD?.adSpend > 0)) {
          preset.financials = preset.financials || {};
          preset.financials.USD = preset.financials.USD || {};
          preset.financials.USD.adSpend = prev.financials.USD.adSpend;
        }
        // Preserve per-brand adSummary + per-SKU ad fields
        for (const [brandId, bm] of Object.entries(preset.brands || {})) {
          const prevBm = prev.brands?.[brandId];
          if (!prevBm) continue;
          if (!bm.adSummary && prevBm.adSummary) bm.adSummary = prevBm.adSummary;
          for (const sku of (bm.skus || [])) {
            if (sku.spendCad != null) continue;
            const prevSku = prevBm.skus?.find(s => s.asin === sku.asin);
            if (!prevSku || prevSku.spendCad == null) continue;
            sku.spendCad           = prevSku.spendCad;
            sku.spendUsd           = prevSku.spendUsd;
            sku.attributedSalesCad = prevSku.attributedSalesCad;
            sku.attributedSalesUsd = prevSku.attributedSalesUsd;
            sku.adClicks           = prevSku.adClicks;
            sku.adImpressions      = prevSku.adImpressions;
            sku.adOrders           = prevSku.adOrders;
            sku.acos               = prevSku.acos;
            sku.roas               = prevSku.roas;
            sku.cpc                = prevSku.cpc;
            sku.ctr                = prevSku.ctr;
            sku.adCvr              = prevSku.adCvr;
          }
        }
      }
      console.log(`[${tag}] Ads creation failed — carried forward ad data from previous sync`);
    }

    const mergedPresets = { ...(existing.presets || {}), ...presets };
    // The S&T presets above are placeholders (no per-marketplace money; they
    // read $0). They are the rebuild's merge BASE (alerts, titles, images,
    // listing status, financials) and are never published on their own —
    // publishing them first is what showed $0 app-wide on 2026-12-04 when
    // the rebuild then failed. Only lastSync is written here.
    await presetStore.saveMeta(supabase, { lastSync });
    blobCache.presets = null;

    // Overlay corrected per-brand summaries from daily_metrics. The S&T-sourced
    // build above silently fails for many brands (e.g. brand card $0 bug); this
    // rebuild aligns preset_metrics with the live daily_metrics source of truth.
    //
    // This is not an enhancement — it is what makes the numbers CORRECT. The
    // save above has already published the S&T build's zeros, so if this step
    // fails, every brand card reads $0 until the next sync happens to succeed.
    // It stayed "non-fatal" with a console.warn nobody reads, and on 2026-07-15
    // it failed and left all 15 brands at $0 across every preset. A silent
    // safety net is not a safety net.
    try {
      await rebuildPresetSummariesFromDaily(`${tag}-PresetRebuild`, { base: { lastSync, presets: mergedPresets } });
      presetRebuildState = { ok: true, at: new Date().toISOString(), error: null };
    } catch (rebuildErr) {
      presetRebuildState = { ok: false, at: new Date().toISOString(), error: rebuildErr.message };
      console.error(`[${tag}] PRESET REBUILD FAILED — the last good presets stay published; the watchdog retries:`, rebuildErr.message);
      // Since 2026-12-04 a failed rebuild keeps the last good numbers
      // published (save gate + serving guard), and the preset watchdog retries
      // within 15 minutes, alerting only if it can't recover.
      setTimeout(() => presetWatchdog('post-sync').catch(() => {}), 3 * 60 * 1000);
    }

    syncState = { status: 'done', lastSync, error: null };
    console.log(`[${tag}] Done:`, lastSync);

    // Reconcile unknown-brand to EXACTLY the active-but-unmapped set.
    // Two failure modes this kills (both hit 2026-09-10):
    //  - ghosts: Amazon's account-level S&T emits rows for ASINs whose
    //    listings are gone (variation-merge ghosts, deleted duplicates,
    //    drafts with a few bot sessions); the auto-map parked them in
    //    unknown-brand where they sat titleless in Admin forever.
    //  - invisibles: ASINs with real sales (B0GLZ1448F, B007ACZW1I) that
    //    never got parked at all — they showed up in report safety-net
    //    metrics as "Unknown Brand" but were in NO brand's asins[], so
    //    Admin had nothing to remap. Un-actionable money.
    // After every sync: unknown-brand.asins = every ASIN with money
    // activity or inventory in the trailing 90 days (Amazon + Sellerboard
    // sides) that no real brand claims. Self-healing in both directions —
    // mapping an ASIN to a brand removes it here, new activity adds it.
    try {
      const from90 = pstSubtractDays(pstDateStr(), 90);
      const active = new Set();
      for (const [table, cols, live] of [
        ['daily_metrics', 'asin,units,revenue_cad,revenue_usd,inventory_on_hand,inventory_inbound',
          r => r.units > 0 || r.revenue_cad > 0 || r.revenue_usd > 0 || r.inventory_on_hand > 0 || r.inventory_inbound > 0],
        ['sellerboard_daily', 'asin,units,sales', r => r.units > 0 || r.sales > 0],
      ]) {
        for (let off = 0; ; off += 1000) {
          const { data: rows, error } = await supabase.from(table).select(cols)
            .gte('date', from90).range(off, off + 999);
          if (error) throw new Error(`${table}: ${error.message}`);
          for (const r of (rows || [])) if (r.asin && live(r)) active.add(r.asin);
          if (!rows || rows.length < 1000) break;
        }
      }
      // Mutation replays against fresh state on a concurrent admin edit —
      // `mapped` is derived INSIDE so a just-mapped ASIN never bounces back.
      await mutateBrands(dataUb => {
        const ub = dataUb.brands.find(b => b.id === 'unknown-brand');
        if (!ub) return false;
        const mapped = new Set(dataUb.brands.filter(b => b.id !== 'unknown-brand').flatMap(b => b.asins || []));
        const next = [...active].filter(a => !mapped.has(a)).sort();
        const before = new Set(ub.asins || []);
        const added = next.filter(a => !before.has(a));
        const dropped = [...before].filter(a => !active.has(a));
        if (!added.length && !dropped.length) return false;
        ub.asins = next;
        console.log(`[${tag}] unknown-brand reconciled: +${added.length} active unmapped (${added.slice(0, 5).join(', ')}${added.length > 5 ? '…' : ''}), -${dropped.length} dead (${dropped.slice(0, 5).join(', ')}${dropped.length > 5 ? '…' : ''})`);
        return true;
      }, { tag: `${tag}-UnknownReconcile` });
    } catch (pruneErr) {
      console.warn(`[${tag}] unknown-brand reconcile failed (non-fatal):`, pruneErr.message);
    }

    // Write yesterday's per-ASIN data to daily_metrics for rolling history
    try {
      const yesterdayPreset = presets.yesterday;
      if (yesterdayPreset?.brands) {
        const dateStr = pstSubtractDays(pstDateStr(), 1);
        await writeDailyMetrics(yesterdayPreset.brands, dateStr);

        // Phase 2b step 1 — mirror yesterday's traffic per marketplace into
        // daily_metrics_mp (forward-only; wide history is blended CA+US and
        // cannot be split). Zero pass covers exactly the marketplaces whose
        // S&T reports came back, so a failed report never wipes a good day.
        try {
          const { trafficRows, replaceDay } = require('./sync/metricsMp');
          const asinBrand = {};
          for (const [brandId, bm] of Object.entries(yesterdayPreset.brands)) {
            for (const sku of (bm.skus || [])) asinBrand[sku.asin] = brandId;
          }
          const mpIds = Object.keys(stTrafficByMp || {});
          if (mpIds.length) {
            const rows = trafficRows(dateStr, stTrafficByMp, asinBrand);
            const n = await replaceDay(supabase, dateStr, 'traffic', rows, `${tag}-TrafficMp`, mpIds);
            console.log(`[${tag}] daily_metrics_mp traffic: ${n} rows across ${mpIds.length} marketplaces for ${dateStr}`);
          }
        } catch (mpErr) {
          console.warn(`[${tag}] daily_metrics_mp traffic write failed (non-fatal):`, mpErr.message);
        }
      }
    } catch (dmErr) {
      console.warn(`[${tag}] daily_metrics write failed (non-fatal):`, dmErr.message);
    }

    // Rolling reconcile: re-pull yesterday + day-2 from the Orders API and
    // re-persist. The 8:30 UTC finalize catches most of a day, but orders
    // still Pending at that moment get their real prices hours later — without
    // this they'd stay estimates forever (and cancellations would linger).
    // Background: each day is a full Orders pull (~5-10 min). Presets refresh
    // again afterward so brand cards pick up the corrected numbers.
    setImmediate(async () => {
      try {
        const ok1 = await reconcileDayFromOrders(pstSubtractDays(pstDateStr(), 1), `${tag}-Reconcile`);
        const ok2 = await reconcileDayFromOrders(pstSubtractDays(pstDateStr(), 2), `${tag}-Reconcile`);
        // Day-7 pass: orders can cancel DAYS after our day-2 pass, and those
        // phantom units previously lingered forever (units ran ~5% over
        // Sellerboard). One extra day-pull per sync means every day gets a
        // final wash a week out, after virtually all cancellations settle.
        const ok7 = await reconcileDayFromOrders(pstSubtractDays(pstDateStr(), 7), `${tag}-Reconcile`);
        if (ok1 || ok2 || ok7) await rebuildPresetSummariesFromDaily(`${tag}-PostReconcile`);
        // Traffic self-heal: Amazon's buy box % lags the first yesterday pull
        // by a day or two (Nov 20 2026 had none at all). Re-pull days 2–4
        // and rewrite traffic columns only; a day whose report still has no
        // buy box is left untouched. 6 extra S&T reports per sync.
        try {
          const { refreshTrafficDay } = require('./sync/trafficRefresh');
          const asinBrand = {};
          for (const b of (await loadBrands()).brands) for (const a of (b.asins || [])) asinBrand[a] = b.id;
          for (const back of [2, 3, 4]) {
            await refreshTrafficDay(supabase, pstSubtractDays(pstDateStr(), back), { tag: `${tag}-TrafficRefresh`, asinBrand });
          }
          clearRangeCache();
        } catch (e) {
          console.warn(`[${tag}] traffic refresh failed (non-fatal):`, e.message);
        }
      } catch (e) {
        console.warn(`[${tag}] rolling reconcile failed:`, e.message);
      }
    });

    // Financial events run in background — fees data can take 30-60 min (100+ API pages)
    // so we don't block the core S&T sync on them. They'll patch preset-metrics when done.
    setImmediate(() => backgroundUpdateFinancials(tag));

    // Scrape UPCs for any ASINs not yet checked.
    // LOST-UPDATE GUARD: the scrape takes minutes. Saving the blob we loaded
    // BEFORE it would overwrite any edit made meanwhile (COGS uploads, ASIN
    // remaps). So: scrape first, then re-load FRESH and merge only the upcs
    // this pass produced — same discipline as saveSyncResults.
    const upcScan = await loadBrands();
    const missingUpcs = [];
    for (const b of upcScan.brands) {
      const upcs = b.upcs || {};
      for (const asin of b.asins) { if (!(asin in upcs)) missingUpcs.push(asin); }
    }
    if (missingUpcs.length > 0) {
      const { fetchUpcsForAsins } = require('./sync/amazon');
      const upcMap = await fetchUpcsForAsins([...new Set(missingUpcs)]);
      const freshForUpc = await loadBrands(); // re-read AFTER the slow scrape
      for (const b of freshForUpc.brands) {
        b.upcs = b.upcs || {};
        for (const asin of b.asins) { if (!(asin in b.upcs)) b.upcs[asin] = upcMap[asin] || ''; }
      }
      await saveBrands(freshForUpc);
      console.log(`[${tag}] UPC scrape done — ${Object.values(upcMap).filter(Boolean).length} new UPCs`);
    }

    // Listing health enrichment — buy box owners, content snapshots, variations.
    // Mutates brands.buyBoxOwners / listingSnapshots / recentAlerts in place.
    // LOST-UPDATE GUARD: enrichment is the longest blob window in the file
    // (minutes of per-ASIN API calls). Enrich a working copy, then re-load
    // FRESH and graft only the health-owned fields onto it, so a bulk COGS
    // upload landing mid-enrichment isn't wiped by the save.
    try {
      const { enrichListingHealth, scrapeSellerNames } = require('./sync/amazon');
      const healthWork = await loadBrands();
      await enrichListingHealth(healthWork.brands);
      const HEALTH_FIELDS = ['buyBoxOwners', 'buyBoxOwnerHistory', 'listingSnapshots', 'recentAlerts', 'strandedInventory'];
      const freshForHealth = await loadBrands(); // re-read AFTER the slow enrichment
      const workById = Object.fromEntries(healthWork.brands.map(b => [b.id, b]));
      for (const b of freshForHealth.brands) {
        const w = workById[b.id];
        if (!w) continue;
        for (const f of HEALTH_FIELDS) { if (w[f] !== undefined) b[f] = w[f]; }
      }
      await saveBrands(freshForHealth);
      console.log(`[${tag}] Listing health enrichment complete`);

      // Scrape seller names for any non-RMC winners we don't have a name for yet.
      // Ignore General Wholesale + Unknown Brand to keep the scrape list short.
      const sellerNames = await loadSellerNames();
      const REFRESH_MS = 30 * 24 * 60 * 60 * 1000; // refresh names >30 days old
      const ourSellerId = process.env.SP_API_SELLER_ID;
      const skip = new Set(['general-wholesale', 'unknown-brand']);
      const idsByMp = sellerIdsToScrape(freshForHealth.brands, sellerNames, { skip, ourSellerId, refreshMs: REFRESH_MS });
      if (Object.keys(idsByMp).length) {
        const scraped = [];
        for (const [mp, ids] of Object.entries(idsByMp)) scraped.push(await scrapeSellerNames([...ids], mp));
        const updated = Object.assign({ ...sellerNames }, ...scraped);
        await saveSellerNames(updated);
        console.log(`[${tag}] Seller name cache updated: +${scraped.reduce((n, s) => n + Object.keys(s).length, 0)} new`);
      } else {
        console.log(`[${tag}] Seller name cache up to date — no new IDs to scrape`);
      }
    } catch (healthErr) {
      console.warn(`[${tag}] Listing health enrichment failed (non-fatal):`, healthErr.message);
    }
  } catch (err) {
    syncState = { status: 'error', lastSync: null, error: err.message };
    console.error(`[${tag}] Error:`, err.message);
  }
}

// ── Monthly report auto-save ─────────────────────────────────────────────────
//
// Freezes last month's report for every brand into saved history, so the record
// exists whether or not anyone remembered to click Save.
//
// Runs on the 4TH, not the 1st. Amazon's Sales & Traffic data lags ~2 days —
// on 2026-07-15 the 14th still had 0 sessions. Snapshots are immutable by
// design, so saving on the 1st would permanently freeze last month's final days
// with zero sessions and an understated CVR, and the report would look
// authoritative while being quietly wrong. Three days of buffer avoids that.
//
// Costs nothing: reads daily_metrics, writes one row per brand (~79 KB each).
// No SP-API, no Ads API, and no Claude — an existing summary is captured if
// someone wrote one, but none is ever generated.
async function autoSaveMonthlyReports(tag = 'AutoReport') {
  const query = { period: 'lastMonth' };
  const { from, to } = resolveReportPeriod(query);
  console.log(`[${tag}] Auto-saving reports for ${from} → ${to}`);

  let saved = 0, skipped = 0, failed = 0;
  try {
    const { brands } = await loadBrands();
    for (const b of (brands || [])) {
      if (!b.id || b.id === 'unknown-brand') continue;
      try {
        // Idempotent: a re-run, or a month someone already saved by hand, must
        // not produce a duplicate record for the same period.
        const { data: existing } = await supabase
          .from('brand_report_archives')
          .select('id')
          .eq('brand_id', b.id).eq('period_from', from).eq('period_to', to)
          .eq('is_saved_report', true)
          .maybeSingle();
        if (existing) { skipped++; continue; }

        await saveBrandReportSnapshot(b.id, query, 'auto-monthly');
        saved++;
      } catch (e) {
        // One brand's failure must not cost the other fourteen their record.
        failed++;
        console.error(`[${tag}] ${b.id} failed:`, e.message);
      }
    }
  } catch (e) {
    console.error(`[${tag}] Fatal:`, e.message);
    return { saved, skipped, failed, error: e.message };
  }
  console.log(`[${tag}] Done — ${saved} saved, ${skipped} already existed, ${failed} failed`);
  return { saved, skipped, failed, from, to };
}

// Manual trigger — same code path, so testing it tests the real thing.
app.post('/api/reports/auto-save-monthly', async (req, res) => {
  try { res.json({ success: true, ...(await autoSaveMonthlyReports('AutoReport-manual')) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Daily auto-sync at 6am server time ───────────────────────────────────────
function scheduleDailySync() {
  // Primary sync: 6am UTC (midnight MDT). Backup: 9am UTC (3am MDT) and 12pm UTC (6am MDT).
  // If the 6am sync succeeds, the 9am and 12pm ones are instant no-ops (sync guard + 23h check).
  cron.schedule('0 6 * * *', () => {
    console.log('[AutoSync] 6am UTC cron fired');
    runFullSync('AutoSync-6am');
  });
  cron.schedule('0 9 * * *', () => {
    console.log('[AutoSync] 9am UTC backup cron fired');
    runFullSync('AutoSync-9am');
  });
  cron.schedule('0 12 * * *', () => {
    console.log('[AutoSync] 12pm UTC backup cron fired');
    runFullSync('AutoSync-12pm');
  });

  // Monthly report auto-save — 1pm UTC on the 4th, after the noon sync has
  // landed so the snapshot freezes the freshest data. See autoSaveMonthlyReports
  // for why the 4th and not the 1st.
  cron.schedule('0 13 4 * *', () => {
    console.log('[AutoReport] 4th-of-month cron fired');
    autoSaveMonthlyReports('AutoReport-cron');
  });

  // Slack health digest — 7am UTC daily → #account-health
  if (process.env.SLACK_DIGEST_ENABLED === 'true') {
    cron.schedule('0 7 * * *', async () => {
      console.log('[SlackDigest] 7am UTC cron fired');
      try {
        const settings = await loadPoSettings();
        const sinceIso = settings.lastDigestAt || new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        const report = await computeHealthReport({ sinceIso });
        const { postSlackDigest } = require('./slack/digest');
        const result = await postSlackDigest({
          ...report,
          dashboardUrl: process.env.DASHBOARD_URL || 'http://localhost:3000/brands.html'
        });
        if (result.posted) {
          await updatePoSettings(s => ({ ...s, lastDigestAt: new Date().toISOString() }));
        }
      } catch (err) {
        console.error('[SlackDigest] cron error:', err.message);
      }
    });
    console.log('[AutoSync] Slack digest enabled — fires 7am UTC → #account-health');

    // Weekly performance digest — Monday 13:00 UTC (6am PT), after the
    // Sellerboard feed crons (10:45/12:45 UTC) so the closing Sunday is
    // Sellerboard-covered and per-brand profit is exact.
    cron.schedule('0 13 * * 1', async () => {
      console.log('[WeeklyDigest] Monday 13:00 UTC cron fired');
      try {
        await runWeeklyDigest();
      } catch (err) {
        console.error('[WeeklyDigest] cron error:', err.message);
      }
    });
    console.log('[AutoSync] Weekly performance digest enabled — Mondays 13:00 UTC');

    // Margin guard — daily 13:30 UTC, after the Sellerboard feeds, so the
    // trailing-7d window is fully covered. Posts only on anomalies.
    cron.schedule('30 13 * * *', async () => {
      console.log('[MarginGuard] 13:30 UTC cron fired');
      try {
        const r = await runMarginGuard();
        if (r.clean) console.log('[MarginGuard] all brands within baseline');
      } catch (err) {
        console.error('[MarginGuard] cron error:', err.message);
      }
    });
    console.log('[AutoSync] Margin guard enabled — daily 13:30 UTC, alerts only on anomalies');
  }

  // Orders poller: every 15 min for intraday revenue/units (~15 min lag)
  cron.schedule('*/15 * * * *', () => {
    ordersPoller.poll()
      .then(() => persistOrdersTodayState())
      .catch(err => console.warn('[Orders] Poll error:', err.message));
  });

  // Hourly fresh rebuildToday — wipes today's in-memory state and re-fetches
  // every order from scratch (with the retry pass) so any rate-limit drops from
  // the 15-min incremental polls are caught the same day, not 24h later.
  // Runs at :05 so it doesn't clash with the *:00 / *:15 / *:30 / *:45 polls.
  cron.schedule('5 * * * *', () => {
    ordersPoller.rebuildToday()
      .then(() => persistOrdersTodayState())
      .catch(err => console.warn('[Orders] Hourly rebuild error:', err.message));
  });

  // Yesterday finalize: 8:30am UTC (~1:30am PDT, after PST rollover). Re-pulls
  // yesterday from Orders API so its units/revenue are complete & authoritative.
  cron.schedule('30 8 * * *', () => {
    finalizeYesterdayFromOrders()
      .catch(err => console.warn('[Orders] Yesterday finalize error:', err.message));
  });

  // Late-cancellation sweep: 9:00 UTC, after finalize. Orders canceled AFTER
  // their day was finalized vanish from every Pending..Shipped query, leaving
  // phantom revenue in daily_metrics. Ask Amazon for anything canceled in the
  // last 48h (24h cadence + overlap) and re-finalize just the affected days.
  // 09:40, not 09:00 — three jobs used to fire at 0 9 * * * on the same SP-API
  // pool (full sync + this sweep + audit); the resulting 429/503 storm was the
  // trigger for partial order pulls. Staggered so the sweep runs after the 9am
  // sync's heaviest phase.
  cron.schedule('40 9 * * *', async () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    try {
      const { dates, count } = await ordersPoller.fetchCanceledOrderDates(48);
      const today = pstDateStr();
      const targets = [...dates].filter(d => d < today).sort();
      if (!targets.length) { console.log('[CancelSweep] no finalized days affected'); return; }
      console.log(`[CancelSweep] ${count} canceled order(s) touching ${targets.length} day(s): ${targets.join(', ')}`);
      for (const d of targets.slice(0, 20)) await reconcileDayFromOrders(d, 'CancelSweep');
      if (targets.length > 20) console.warn(`[CancelSweep] capped at 20 days — rest picked up next run`);
    } catch (err) {
      console.error('[CancelSweep] cron error:', err.message);
    }
  });

  // SKU listing-price snapshot: 13:30 UTC daily (~6:30am PST — most items in
  // stock). Prices every known SKU on both marketplaces so the Pending-order
  // estimation ladder can price a SOLD-OUT item at this morning's listing
  // price (the live Pricing lookup returns nothing once the offer is gone).
  cron.schedule('30 13 * * *', () => {
    const { refreshSkuPriceSnapshot } = require('./sync/priceCache');
    refreshSkuPriceSnapshot()
      .catch(err => console.warn('[PriceCache] snapshot cron error:', err.message));
  });

  // Daily fees refresh: 10am UTC — re-collect trailing 8 posted-days from the
  // Finances API (fees/refunds keep posting after order day; the Sellerboard
  // reconciliation showed refund rows 4–6 days old still catching up, so the
  // window went 4 → 8 on 2026-09-10). Sundays sweep the trailing 40 days so
  // late-posting refunds are eventually captured.
  cron.schedule('0 10 * * *', () => {
    const { syncDailyFees, trailingDates } = require('./sync/dailyFees');
    const isSunday = new Date().getUTCDay() === 0;
    const days = trailingDates(isSunday ? 40 : 8);
    syncDailyFees(supabase, days, { label: isSunday ? 'FeesSweep' : 'FeesRefresh' })
      .catch(err => console.warn('[DailyFees] cron error:', err.message));
  });

  // Data integrity checks: 11:30 UTC — after syncs (6/9), finalize (8:30) and
  // fees refresh (10), so a quiet night means every invariant should hold.
  // Failures post to Slack immediately; warnings (e.g. known missing COGS)
  // ride along Mondays only so unchanged gaps don't spam daily. Same env gate
  // as the health digest: prod posts, local runs stay silent.
  if (process.env.SLACK_DIGEST_ENABLED === 'true') {
    cron.schedule('30 11 * * *', async () => {
      console.log('[Integrity] 11:30 UTC cron fired');
      try {
        const { runIntegrityChecks, postIntegrityAlert } = require('./sync/integrityCheck');
        const result = await runIntegrityChecks({ supabase, loadBrands });
        const fails = result.findings.filter(f => f.level === 'fail');
        const isMonday = new Date().getUTCDay() === 1;
        if (fails.length || (isMonday && result.findings.length)) {
          const posted = await postIntegrityAlert(result);
          console.log('[Integrity]', result.findings.length, 'finding(s), Slack posted:', posted.posted);
        } else {
          console.log('[Integrity] clean —', result.findings.length, 'warning(s) held for Monday');
        }
      } catch (err) {
        console.error('[Integrity] cron error:', err.message);
      }
    });
  }

  // Sellerboard feed ingest + reconciliation: 10:45 UTC daily (after the 10:00
  // fees refresh so daily_fees_asin for yesterday exists). Sellerboard builds
  // the automation report on its own schedule; if the link still says "not
  // ready", the 12:45 backup re-fetches. Both runs are idempotent upserts.
  const runSellerboard = async (tag) => {
    const { syncSellerboardFeeds } = require('./sync/sellerboard');
    const { reconcileSellerboard } = require('./sync/reconcileSellerboard');
    const liveToCad = (await fetchFxRate().catch(() => null))?.toCad || null;
    const ingest = await syncSellerboardFeeds({ supabase, loadBrands, label: tag, liveToCad });
    const ok = ingest.feeds.some(f => f.status === 'ok');
    if (!ok) { console.warn(`[${tag}] no feed ingested (${ingest.feeds.map(f => `${f.key}=${f.status}`).join(' ')}) — reconciliation skipped`); return { ingest }; }
    clearRangeCache();   // fresh Sellerboard days invalidate cached ranges (incl. long-TTL big ranges)
    // Sellerboard is the COGS source of truth (2026-09-10): refresh the
    // per-ASIN unit costs the dashboard reads. Non-fatal — margins fall
    // back to the previous values if this pass fails.
    let cogs = null;
    try {
      cogs = await require('./sync/cogsSb').syncCogsFromSellerboard({ supabase, mutateBrands, label: `${tag}-Cogs` });
    } catch (e) { console.warn(`[${tag}] SB COGS refresh failed (non-fatal):`, e.message); }
    // Titles the listings report / Catalog API never produced — the feed
    // carries every product name (audit 2026-11-23). Add-only, non-fatal.
    try {
      await require('./sync/titlesSb').syncTitlesFromSellerboard({ supabase, mutateBrands, label: `${tag}-Titles` });
    } catch (e) { console.warn(`[${tag}] SB title fill failed (non-fatal):`, e.message); }
    await respreadRecentPromoClaims(`${tag}-PromoClaims`);
    const recon = await reconcileSellerboard({ supabase, loadBrands, label: tag });
    // Background: re-pull Amazon days that fell short of Sellerboard.
    setImmediate(() => healAmazonDaysFromSellerboard(`${tag}-OrdersHeal`).catch(e => console.warn(`[${tag}] orders heal failed:`, e.message)));
    return { ingest, cogs, recon };
  };
  // Preset watchdog — keeps every period card a real, current rebuild.
  cron.schedule('*/15 * * * *', () => { presetWatchdog('cron').catch(e => console.warn('[PresetWatchdog] failed:', e.message)); });
  setTimeout(() => presetWatchdog('boot').catch(e => console.warn('[PresetWatchdog] boot check failed:', e.message)), 2 * 60 * 1000);
  cron.schedule('45 10 * * *', () => {
    runSellerboard('Sellerboard-10:45').catch(err => console.error('[Sellerboard] cron error:', err.message));
  });
  cron.schedule('45 12 * * *', () => {
    runSellerboard('Sellerboard-12:45').catch(err => console.error('[Sellerboard] backup cron error:', err.message));
  });

  // Monthly external reconcile: 3rd of the month 13:00 UTC, previous calendar
  // month vs Amazon's own S&T report — the day BEFORE the 4th-of-month auto
  // reports, so brand reports are generated from verified data. Posts to Slack
  // pass or fail: silence never means "unchecked". Internal checks prove the
  // DB is self-consistent; only this proves it matches Amazon.
  if (process.env.SLACK_DIGEST_ENABLED === 'true') {
    cron.schedule('0 13 3 * *', async () => {
      console.log('[Reconcile] monthly cron fired');
      try {
        const { runRevenueReconcile, postReconcile } = require('./sync/reconcile');
        const { from, to } = resolveReportPeriod({ period: 'lastMonth' });
        const result = await runRevenueReconcile({ supabase, loadBrands, from, to });
        const posted = await postReconcile(result);
        console.log(`[Reconcile] ${from} → ${to}: ${result.pass ? 'PASS' : `FAIL (${result.failures.length})`}, Slack posted:`, posted.posted);
      } catch (err) {
        console.error('[Reconcile] cron error:', err.message);
      }
    });
  }

  // Backfill: 8am UTC daily — fills any missing daily_metrics gaps (runs 2h after main sync)
  cron.schedule('0 8 * * *', () => {
    const { backfillDays } = require('./sync/backfill');
    loadBrands().then(({ brands }) => backfillDays(supabase, brands, 7))
      .catch(err => console.warn('[Backfill] cron error:', err.message));
  });

  // Image backfill: 10:40 UTC daily (staggered off DailyFees at 10:00 — both
  // hold SP-API tokens and the Sunday fees sweep runs ~90s+). Fetches images
  // for up to 100 missing/stale ASINs via Catalog API. Bounded per run; full
  // catalog refreshes every ~4 days.
  cron.schedule('40 10 * * *', () => {
    console.log('[Images] 10:40 UTC cron fired');
    (async () => {
      const { brands } = await loadBrands();
      await backfillMissingImages(supabase, brands, { limit: 100 });
      await refreshImagesCache();
    })().catch(err => console.warn('[Images] cron error:', err.message));
  });

  // Image cache refresh: hourly. Pulls latest asin_images map into memory so
  // /api/metrics responses always see fresh URLs (in case manual overrides
  // were set or another instance updated rows).
  cron.schedule('30 * * * *', () => {
    refreshImagesCache().catch(err => console.warn('[Images] hourly refresh:', err.message));
  });

  // Daily ad-spend sync: 9:10am UTC — pulls last 30 days of Sponsored Products
  // spend with timeUnit:DAILY, writes spend_cad/spend_usd into daily_metrics.
  cron.schedule('10 9 * * *', () => {
    console.log('[AdsDaily] 9:10 UTC daily-30d cron fired');
    syncDailyAdSpend({ windowDays: 30, includeToday: true })
      .catch(err => console.warn('[AdsDaily] cron error:', err.message));
  });

  // Today + yesterday only, every 2 hours (at :20). Lightweight — pulls
  // just 2 days of data so today's tile populates throughout the day as
  // Amazon publishes spend (typically 1-3h lag from the impression/click).
  cron.schedule('20 */2 * * *', () => {
    console.log('[AdsDaily] :20 hourly today+yesterday cron fired');
    syncDailyAdSpend({ windowDays: 1, includeToday: true })
      .catch(err => console.warn('[AdsDaily] hourly error:', err.message));
  });

  // Refunds sync: 9:15am UTC daily — pulls last 60 days of refund events,
  // attributes each to the original order's PST date, writes per-(asin,date)
  // refund totals to daily_metrics. Idempotent via refund_events PK.
  cron.schedule('15 9 * * *', () => {
    console.log('[Refunds] 9:15am UTC cron fired');
    (async () => {
      const { syncRefunds } = require('./sync/refunds');
      const { brands } = await loadBrands();
      await syncRefunds(supabase, brands, { windowDays: 60 });
    })().catch(err => console.warn('[Refunds] cron error:', err.message));
  });

  // Daily data-integrity audit: 09:50 UTC (after the 8:30 finalize and clear of
  // the 9:00 full sync + 9:40 cancel sweep — no longer stacked on 0 9 * * *).
  cron.schedule('50 9 * * *', () => {
    console.log('[Audit] 9:50am UTC cron fired');
    const { runDailyAudit } = require('./audit');
    runDailyAudit(supabase)
      .catch(err => console.warn('[Audit] cron error:', err.message));
  });

  // Search terms: weekly Monday 11am UTC — rolling 30d clicked terms per
  // profile into ads_search_terms (feeds the ppc-search-terms skill).
  // SYNC_ENABLED-gated so local dev doesn't burn Ads API quota.
  cron.schedule('0 11 * * 1', () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    console.log('[AdsTerms] Monday 11 UTC cron fired');
    const today = pstDateStr();
    const endDate = pstSubtractDays(today, 1);
    const { syncSearchTerms } = require('./sync/adsSearchTerms');
    syncSearchTerms(supabase, pstSubtractDays(endDate, 29), endDate)
      .catch(err => console.warn('[AdsTerms] cron error:', err.message));
  });

  // Campaign structure snapshot: daily 11:15am UTC — management API only
  // (seconds, no report baking). Keeps budgets/bids/negatives current for
  // /api/ads/campaigns and brand filtering of search terms.
  cron.schedule('15 11 * * *', () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    console.log('[AdsStructure] 11:15 UTC cron fired');
    const { syncCampaignStructure } = require('./sync/adsCampaigns');
    syncCampaignStructure(supabase)
      .catch(err => console.warn('[AdsStructure] cron error:', err.message));
  });

  // Data Dive snapshots: weekly Monday 11:45am UTC — read-only Rank Radar +
  // niche keyword pulls per brand (skips cleanly if DATADIVE_API_KEY unset).
  cron.schedule('45 11 * * 1', () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    const { syncDataDive, ddEnabled } = require('./sync/datadive');
    if (!ddEnabled()) return;
    console.log('[DataDive] Monday 11:45 UTC cron fired');
    loadBrands().then(({ brands }) => syncDataDive(supabase, brands))
      .catch(err => console.warn('[DataDive] cron error:', err.message));
  });

  // Listing content: weekly Monday 12:15pm UTC (after Data Dive) — read-only
  // Catalog + Listings Items pull per managed ASIN into listing_content.
  cron.schedule('15 12 * * 1', () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    console.log('[ListingContent] Monday 12:15 UTC cron fired');
    const { syncListingContent } = require('./sync/listingContent');
    loadBrands().then(({ brands }) => syncListingContent(supabase, brands))
      .catch(err => console.warn('[ListingContent] cron error:', err.message));
  });

  // Master-sheet tabs: DAILY at 13:07 UTC with a 15:37 UTC backup — rebuilds
  // the "Ads (auto)" and "Inventory (auto)" tabs in each brand's Master Google
  // Sheet. Writes to OUR sheets only, never Amazon.
  // Was a single weekly Monday 13:00 tick with no backup; node-cron 4 skips a
  // tick outright when the event loop is busy at that second, and Monday 13:00
  // is the busiest slot (orders poll :00, 12:45 Sellerboard, DataDive/listing
  // pulls) — the tabs silently froze from 2026-11-09 to 2026-12-03 with no
  // Slack alert, because a skipped tick never reaches the failure path. Now:
  // off-the-hour minute, a backup that only runs if today's run didn't
  // succeed, and a Slack alert if the whole run throws.
  let masterSheetsOkDate = null;
  const runMasterSheets = (tag) => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    const today = new Date().toISOString().slice(0, 10);
    if (masterSheetsOkDate === today) { console.log(`[MasterSheets] ${tag}: already ran OK today — skipping`); return; }
    console.log(`[MasterSheets] ${tag} cron fired`);
    const { syncMasterSheets } = require('./sync/masterSheets');
    syncMasterSheets(supabase)
      .then(r => { if (r && !r.skipped && !(r.failed || []).length) masterSheetsOkDate = today; })
      .catch(async err => {
        console.warn('[MasterSheets] cron error:', err.message);
        try {
          const { postDataIntegrityAlert } = require('./slack/alert');
          await postDataIntegrityAlert(':warning: *Master-sheet run crashed* — Ads (auto) / Inventory (auto) tabs were NOT refreshed.', `${tag}: ${err.message}`);
        } catch (e) { console.warn('[MasterSheets] Slack alert failed:', e.message); }
      });
  };
  cron.schedule('7 13 * * *', () => runMasterSheets('13:07 UTC'));
  cron.schedule('37 15 * * *', () => runMasterSheets('15:37 UTC backup'));

  // Ads-accuracy loop: Monday 13:20 UTC, right after the master-sheet write.
  // Pulls fresh SUMMARY reports from the Ads API (read-only) and diffs them
  // against daily_metrics — Slack alert on any drift. Reports take ~15 min to
  // bake, so this finishes mid-afternoon UTC; the result is also kept for
  // GET /api/ads/verify.
  cron.schedule('20 13 * * 1', () => {
    if (process.env.SYNC_ENABLED !== 'true') return;
    console.log('[AdsAccuracy] Monday 13:20 UTC cron fired');
    const { verifyAdsAccuracy } = require('./sync/adsAccuracy');
    verifyAdsAccuracy(supabase)
      .then(r => { lastAdsAccuracy = r; })
      .catch(err => console.warn('[AdsAccuracy] cron error:', err.message));
  });

  console.log('[AutoSync] Crons scheduled: sync 6am/9am/12pm UTC, Slack digest 7am UTC, Orders poll */15min, Orders hourly-rebuild :05, Yesterday-finalize 8:30 UTC, Backfill 8am UTC, Audit 9am UTC, AdsDaily 9:10 UTC + */2h :20, Refunds 9:15 UTC, Images backfill 10 UTC + :30 hourly refresh, AdsTerms Mon 11 UTC, AdsStructure 11:15 UTC, DataDive Mon 11:45 UTC, ListingContent Mon 12:15 UTC, MasterSheets daily 13:07 + 15:37 backup UTC, AdsAccuracy Mon 13:20 UTC');

  // Load image cache at startup so first requests see images.
  refreshImagesCache().catch(err => console.warn('[Images] Startup load:', err.message));

  // On startup: catch-up if data is more than 23h old AND no attempt in last 4h
  (async () => {
    try {
      const pm = await loadPresetMetrics();
      const lastSyncTime    = pm.lastSync        ? new Date(pm.lastSync).getTime()        : 0;
      const lastAttemptTime = pm.lastSyncAttempt ? new Date(pm.lastSyncAttempt).getTime() : 0;
      const hoursSince      = (Date.now() - lastSyncTime)    / (1000 * 60 * 60);
      const hoursSinceAttempt = (Date.now() - lastAttemptTime) / (1000 * 60 * 60);

      if (hoursSince < 23) {
        console.log(`[AutoSync] Data is ${Math.round(hoursSince)}h old — no catch-up needed`);
      } else if (hoursSinceAttempt < 4) {
        console.log(`[AutoSync] Data is ${Math.round(hoursSince)}h old but sync attempted ${Math.round(hoursSinceAttempt * 60)}min ago — skipping to avoid quota burn`);
      } else {
        console.log(`[AutoSync] Data is ${Math.round(hoursSince)}h old — running catch-up sync now`);
        setTimeout(() => runFullSync('CatchUp'), 5000);
      }
    } catch (e) {
      console.warn('[AutoSync] Could not check last sync time:', e.message);
    }

    // Rebuild today's intraday state on startup, then persist to daily_metrics.
    // Yesterday is served directly from daily_metrics — no in-memory rebuild needed.
    setTimeout(() => {
      ordersPoller.rebuildToday()
        .then(() => persistOrdersTodayState())
        .catch(err => console.warn('[Orders] Startup rebuild error:', err.message));
    }, 10000);

    // Startup backfill: fill up to 7 missing days (14 report creates, safely under burst quota of 15)
    setTimeout(() => {
      const { backfillDays } = require('./sync/backfill');
      loadBrands().then(({ brands }) => backfillDays(supabase, brands, 7))
        .catch(err => console.warn('[Backfill] startup error:', err.message));
    }, 30000);
  })();
}
