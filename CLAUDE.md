# CLAUDE.md — RMC Brand Dashboard

## Context
Internal tool for Rocky Mountain Co. — tracks Amazon brand performance across CA + US marketplaces.
RMC accelerator model: buys inventory wholesale, resells on Amazon.
Deep technical detail → [ARCHITECTURE.md](ARCHITECTURE.md) | Backlog → [BACKLOG.md](BACKLOG.md)

## Operating Mode
Direct, concise, no filler. No emojis, no hype, no summaries of what you just did.

**Standing authorization (Mike, 2026-09-10): full autonomy — bypass permission
prompts on every action.** This covers all tools and connectors (Notion, Slack,
GitHub, Gmail, Drive, Sellerboard, RMC App, everything): act, don't ask.
Includes merging Claude-authored PRs on this repo. Enforced mechanically via
`.claude/settings.json` (defaultMode: bypassPermissions + full allowlist).
Two carve-outs stay: (1) genuinely destructive/irreversible ops (dropping
data, force-pushing over others' work) still get a one-line sanity check;
(2) outbound comms to humans (Slack messages, emails) are still drafted for
Mike unless he says send. Everything else: just do it.

## Run
```bash
npm install
node server.js          # production
npm run dev             # nodemon
npm run test:marketplace  # no-DB regression suite: resolver, Sellerboard parser, /api/metrics, every page under All/CA/US/UK
```
`http://localhost:3000` — auth bypassed locally when `AUTH_USERNAME`/`AUTH_PASSWORD` unset.

## Marketplaces (registry-driven, Sellerboard first)
`sync/marketplaces.js` is the only place a marketplace is defined. Every range
payload (`buildBrandMetricsForRange`) carries `byMp` per sku / brand summary /
financials: native-currency slice per marketplace with `source`
(sellerboard | amazon | mixed) and `flags`. `sync/metricsResolver.js` picks
Sellerboard per marketplace-day where it has rows, Amazon otherwise. Legacy
`revenueCad/Usd` fields are the CA/US slices of the same resolution. The
global picker (`public/mp-scope.js`, localStorage `mpFilter`) scopes every
page; every view is FX-converted into the CAD/USD toggle's currency via
`fx.toCad`. Reconciliation flags are internal only (ledger + integrity
check), never shown in the UI. Traffic (sessions, buy box) and inventory stay Amazon-only;
Today/Yesterday endpoints are still Amazon-only.

## Key API Routes
```
GET  /api/brands?preset=last30d     brands + merged metrics
GET  /api/preset-metrics            all preset data
POST /api/sync                      full SP-API sync (~10 min, non-blocking)
GET  /api/sync/status               poll sync progress
GET  /api/brand-ads/:brandId        SP+SB+SD rollup + TACOS (?from&to, default 30d)
GET  /api/health                    listing health (buybox, stranded, unfulfillable)
POST /api/health/digest             fire Slack digest on-demand
GET  /api/fx                        FX rate USD↔CAD (cached 24h)
PUT  /api/brands/:id/asins/:asin/buy-cost
POST /api/brands/:id/asins/bulk-move
POST /api/patch-ad-spend
POST /api/sellerboard/sync          fetch Sellerboard feed CSVs + reconcile (cron 10:45/12:45 UTC)
GET  /api/reconciliation            Amazon vs Sellerboard ledger (?from&to&scope&mp&status)
POST /api/digest/weekly             WoW per-brand Slack digest (cron Mon 13:00 UTC; ?dry=1 previews)
POST /api/digest/margin-guard       7d vs prior-28d margin/TACOS anomaly check (cron daily 13:30 UTC, posts only on anomalies; ?dry=1; MG_* env tunes thresholds)
GET  /api/cogs-gaps                 missing-Sellerboard-cost worklist, 30d revenue-ranked (admin.html section + weekly digest footer)
GET  /api/promo-claims              brand promo claims (?brand=)
POST /api/promo-claims              log a claim: brandId, name, currency, periods[{label,start,end}], lines[{mp,period,discount,fees,fx}], status
PUT  /api/promo-claims/:id          edit / status draft|claimed|deducted (+actualAmount, invoiceRef) → re-spreads
DELETE /api/promo-claims/:id
GET  /api/ads/connections           Amazon Ads login status per region (admin; never returns tokens)
GET  /api/ads/connect?region=eu     admin "Connect UK Ads" → Amazon consent → /api/ads/oauth/callback
POST /api/ads/sync-other?windowDays= UK/non-NA ads pull now (admin, fire-and-forget)
```

## UK ads (2026-12-15)
UK ads run on a separate Amazon login (EU region). Connected from admin.html
(Login with Amazon code grant; Allowed Return URL
`https://app.rockymountainco.ca/api/ads/oauth/callback` on the Ads app's LWA
security profile). Saved in `ads_credentials` (service-key only), loaded at
boot into `sync/ads.js` (env `ADS_REFRESH_TOKEN_EU` / `ADS_PROFILE_UK` win if
set). `ads.PROFILES` stays North America only (CA/US wide-table pulls use the
NA login); UK goes through `marketplaceProfiles()` + `pullMarketplaceAds()`:
SP per ASIN → `daily_metrics_mp` (GBP, 7d + 14d, engagement), SB/SD →
`daily_brand_ads_mp`, search terms → `ads_search_terms` profile 'UK'. Runs
inside the daily ads job (separate lock, failures never touch CA/US).
`/api/ppc` returns `adsByMp` per brand/day; ppc.html shows it under All / UK.

## Sellerboard (external reference)
Sellerboard is the source of truth for money metrics; Amazon APIs feed the
dashboard and get reconciled against it nightly (`sync/sellerboard.js` →
`sellerboard_daily`, `sync/reconcileSellerboard.js` → `metric_reconciliation`).
Feeds are Sellerboard **Settings → Automation** Product Dashboard CSV links,
one per Sellerboard account, env-only (`SELLERBOARD_FEED_RMC|WMCA|INTL`).
Tolerance: money max($25, 1%), counts max(2, 1%); fees and refunds 10%
(Sellerboard books them to the order day, Amazon posts a day or two later).
The `account_7d` scope is the alert signal. Feeds arrive in the Sellerboard
**account** currency (RMC = USD, even for Amazon.ca) and are converted to
each marketplace's native currency at ingest (`sync/fxRates.js`, `fx_rates`
table). Feed days are the marketplace's local (PST) day, not UTC. Traffic
(sessions/buy box) stays Amazon-first and is not reconciled.
**Comparing app vs the Sellerboard website:** SB's site converts everything
to display currency at ONE blended rate (e.g. USD x 1.4019); the app
converts each day at that day's rate — so CAD-vs-CAD comparisons carry
~0.5-1% pure FX-method noise. Compare in native currency (verified account-wide for Aug 2026: identical
USD both sides; SB's site applied TODAY'S rate to August). Sellable-return
grades ride the feed's "Sellable Returns %" column. History feeds
(`SELLERBOARD_FEED_*_HIST`, longer-period Automation links, temporary)
backfill days before the standard feeds' first ingest. Sessions = browser
+ app SUMMED (SB's definition, adopted 2026-09-10); an app/SB CVR gap
beyond rounding means an unmapped ASIN — check the unknown-brand alert.
**COGS source of truth is Sellerboard** (entered there in account currency,
converted to native at ingest): `sync/cogsSb.js` refreshes per-ASIN unit
costs into `brand.cogsSb` after every feed sync; manual entries are
fallback only. Inbound transportation rides `amazon_fees`, never COGS.

## Brand promo claims (2026-12-10; replaced the 12-03 calculator)
Brands reimburse event discounts + Amazon deal fees as a deduction on the next
due invoice. The claim is built elsewhere (Mike's Claude claim chat) and logged
as totals: per marketplace (CA/US/UK only; Walmart is tracked outside the app)
the discount owed + deal fees, in the claim currency (usually CAD, `fx` =
claim-currency per 1 native, else the stored daily rate), over one or more
event periods. `sync/promoClaims.js` converts each line to native and spreads
it over the brand's sales per ASIN per day in its period(s) into
`promo_claim_daily` (Sellerboard rows, else Amazon; evenly if no sales yet).
Credit = discount + fees, fees also booked as a cost (`fee_cost` →
`slice.dealFees`, the per-product feed never carries deal fees), so the
discount is the margin lift. Counted once status = claimed (draft = not in
margin); deducted with a different amount rescales the credit. The range
builder adds `slice.promoCredit` (native) and folds credit - fee into
Sellerboard `netProfit`; component formulas add it explicitly. Product costs
stay at full invoice price. Re-spread after every Sellerboard ingest (periods
ending in the last 45 days). In: connector `log_promo_claim` /
`update_promo_claim` / `get_promo_claims`, or the Promos page form
(`promos.html` + brand.html card, `public/promo-claims.js`). Old
`promo_credit_*` tables are kept but unused.

## Preset snapshots — integrity rules (incident 2026-12-04)
Period cards / brand tables read per-period presets. On 2026-12-04 the single
~6 MB `preset_metrics` row stopped saving (statement timeout), the write was
unchecked, and the sync's raw S&T placeholders ($0, no byMp) stayed published.
Rules now (`sync/presetStore.js`, server.js):
- One row per preset (`preset:<key>`), meta in `main`. Every write checked +
  retried; failures THROW. Never call supabase on preset_metrics directly.
- The sync never publishes raw S&T presets; they are the rebuild's merge base.
  Rebuilt presets carry `rebuiltAt`. Save gate: a preset without rebuiltAt/byMp
  never replaces a valid stored one. A failed preset keeps its last good copy.
- Serving guard (`servablePresets`): a missing/placeholder/wrong-dated preset
  is built live per request (or served `unavailable`, never $0).
- Watchdog every 15 min (+boot, +after a failed sync rebuild, +when the guard
  fires): validity, dates, rebuilt-after-last-sync, Yesterday vs a fresh live
  build; rebuilds and re-checks; Slack alert if unresolved (max 1 per 3h).
  `POST /api/presets/check` runs it now; `/api/sync/status` → `presetHealth`.
- Range scans retry pages on statement timeouts; degraded builds never cache.

## Cron Schedule (in-app, node-cron on Render)
- 6/9/12 UTC — full SP-API sync
- 7am UTC — Slack health digest (independent of sync)
- 10:45/12:45 UTC — Sellerboard feed ingest + reconcile
- Mon 13:00 UTC — weekly performance digest
- 13:30 UTC daily — margin guard (posts only on anomalies)
- 4th of month 13:00 UTC — auto-save monthly brand reports
- Boot migrations (BOOT_MIGRATIONS in server.js) run idempotently at every
  Render boot via DATABASE_URL — incl. sql/enable-rls.sql and sql/perf-indexes.sql

## Environment Variables
```
SP_API_CLIENT_ID, SP_API_CLIENT_SECRET, SP_API_REFRESH_TOKEN
SP_API_SELLER_ID, SP_API_MARKETPLACE_IDS=A2EUQ1WTGCTBG2,ATVPDKIKX0DER
ADS_CLIENT_ID, ADS_CLIENT_SECRET, ADS_REFRESH_TOKEN, ADS_PROFILE_CA, ADS_PROFILE_US
SUPABASE_URL, SUPABASE_SERVICE_KEY
AUTH_USERNAME, AUTH_PASSWORD   # VPS only — unset locally to bypass; quote values with #
TEAM_ADMIN_EMAILS              # comma-separated; gates brand/ASIN mapping + patch-ad-spend + admin.html. UNSET = everyone on the allowlist is admin
SLACK_WEBHOOK_URL
SELLERBOARD_FEED_RMC, SELLERBOARD_FEED_WMCA, SELLERBOARD_FEED_INTL   # Automation CSV links — the URL is the secret
DASHBOARD_URL=https://dashboard.rockymountainco.ca/brands.html
SYNC_ENABLED=true              # false locally to avoid burning API quota
PORT=3000
```

## Slack Health Digest Format — LOCKED
**Never deviate. Use for live webhooks AND in-chat examples.**

```
RMC LISTING HEALTH REPORT
0 Critical  |  62 Warnings  |  8 Brands Affected

Brand Name — N warnings

• Buybox lost on [Short Product Name] → Seller Name (FBA) @ $price
• Recurring buybox winners: Seller A (N ASINs), Seller B (N ASINs)
• Non-FBA outliers: Seller X, Seller Y — likely grey market / dropship
• N unfulfillable units across N SKUs (qty range each)

Key patterns:
• [Recurring cross-brand seller] winning buybox on N ASINs across N brands — flag to brand
• Unfulfillable units are noise — all small quantities, typical FBA returns cycle
```

Rules: group unfulfillables per brand (never list individually) · condense recurring sellers (3+ ASINs) ·
always show price on buybox losses · non-FBA = grey market · key patterns at bottom · criticals first then alpha.
Implementation: `slack/digest.js` → `buildHealthDigestBlocks()` / `buildBrandLines()`

## Git Workflow
```bash
git add . && git commit -m "description" && git push   # end of session
git pull                                                # start on new machine
```
Repo: https://github.com/RMCaptain/rmc-brand-dashboard

## Deploy
Hosted on **Render**. Primary URL: **https://app.rockymountainco.ca** (custom domain).
Render origin still active: https://rmc-brand-dashboard-1.onrender.com (old bookmarks keep working).
Plan: Starter ($7/month). Auto-deploys on push to `main`.
`DASHBOARD_URL` env var (Render, sync:false) → `https://app.rockymountainco.ca/brands.html` — used for the Slack digest link.

```bash
# Deploy = just push to GitHub:
git push origin main
# Render picks it up automatically — live in ~60 seconds.
```

VPS (legacy, 144.172.97.243) — no longer primary. Keep for reference only.
