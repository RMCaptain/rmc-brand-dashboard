'use strict';
// UK ads (Mike, 2026-12-15): helpers in sync/ads.js + sync/metricsMp.js, and
// /api/ppc carrying UK per marketplace (adsByMp) on a dedicated stub
// (STUB_UKADS=1) without moving any CA/US number.
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { pstDateStr, pstSubtractDays } = require(ROOT + '/sync/dateUtils.js');
const near = (a, b, m) => assert.ok(Math.abs((a || 0) - b) < 1e-6, `${m}: ${a} vs ${b}`);

// ── Helpers ──────────────────────────────────────────────────────────────────
process.env.ADS_PROFILE_UK = '';
const ads = require(ROOT + '/sync/ads.js');
assert.ok(!('UK' in ads.PROFILES), 'UK never joins the NA PROFILES set');
assert.strictEqual(ads.adsRegionFor('UK'), 'eu');
const picked = ads.pickProfiles('eu', [
  { profileId: 111, countryCode: 'DE', accountInfo: { type: 'seller' } },
  { profileId: 222, countryCode: 'UK', accountInfo: { type: 'vendor' } },
  { profileId: 333, countryCode: 'UK', accountInfo: { type: 'seller' } },
]);
assert.deepStrictEqual(picked, { UK: '333' }, 'UK seller profile preferred over vendor');
assert.deepStrictEqual(ads.pickProfiles('eu', [{ profileId: 9, countryCode: 'GB', accountInfo: { type: 'seller' } }]), { UK: '9' }, 'GB accepted');
assert.ok(!ads.hasAdsLogin('eu'), 'no EU login before connect');
ads.setStoredCredentials('eu', { refreshToken: 'stub-refresh', profiles: { UK: '333' } });
assert.ok(ads.hasAdsLogin('eu'), 'connected login counts');
assert.deepStrictEqual(ads.marketplaceProfiles().UK, { profileId: '333', region: 'eu', currency: 'GBP', mpId: 'A1F83G8C2ARO7P' });
assert.ok(!('UK' in ads.PROFILES), 'still not in NA PROFILES after connect');
const url = new URL(ads.authorizeUrl('eu', 'https://app.example/api/ads/oauth/callback', 'st'));
assert.strictEqual(url.origin + url.pathname, 'https://eu.account.amazon.com/ap/oa');
assert.strictEqual(url.searchParams.get('scope'), 'advertising::campaign_management');
assert.strictEqual(url.searchParams.get('state'), 'st');
ads.setStoredCredentials('eu', null);
assert.ok(!ads.hasAdsLogin('eu'), 'disconnect clears');
const parsed = ads.parseDailyAdReport([
  { date: '2026-12-10', advertisedAsin: 'Z1', cost: 2.5, sales14d: 20, sales7d: 15, clicks: 4, impressions: 100, purchases14d: 2, purchases7d: 1 },
  { date: '2026-12-10', advertisedAsin: 'Z1', cost: 1, sales14d: 0, sales7d: 0, clicks: 1, impressions: 50, purchases14d: 0, purchases7d: 0 },
]);
const rows = require(ROOT + '/sync/metricsMp.js').adsMpRows('2026-12-10', 'A1F83G8C2ARO7P', 'GBP', parsed['2026-12-10'], { Z1: 'zellies' });
assert.deepStrictEqual(rows, [{ date: '2026-12-10', asin: 'Z1', mp_id: 'A1F83G8C2ARO7P', currency: 'GBP', brand_id: 'zellies',
  ad_spend: 3.5, ad_attributed_sales: 20, ad_attributed_sales_7d: 15, ad_clicks: 5, ad_impressions: 150, ad_orders: 2, ad_orders_7d: 1 }]);

// ── /api/ppc on a UK-seeded stub ─────────────────────────────────────────────
const PORT = String(Number(process.env.PORT || 3699) + 11);
const BASE = `http://127.0.0.1:${PORT}`;
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'pipe', env: { ...process.env, PORT, STUB_UKADS: '1' } });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await new Promise(r => setTimeout(r, 250)); try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {} }
    assert.ok(up, 'uk-ads stub did not come up');
    const to = pstSubtractDays(pstDateStr(), 1), from = pstSubtractDays(to, 29);
    const ppc = await fetch(`${BASE}/api/ppc?from=${from}&to=${to}`).then(r => r.json());
    const z = ppc.brands.find(b => b.brandId === 'zellies');
    const uk = z.adsByMp?.UK;
    assert.ok(uk, 'zellies carries UK ads');
    assert.strictEqual(uk.currency, 'GBP');
    near(uk.sp.spend, 5, 'UK SP spend'); near(uk.sp.sales, 25, 'UK SP sales = 7d attribution'); near(uk.sp.orders, 2, 'UK SP orders 7d');
    assert.strictEqual(uk.sp.clicks, 10); assert.strictEqual(uk.sp.impressions, 500);
    near(uk.sb.spend, 4, 'UK SB spend'); near(uk.sb.sales, 20, 'UK SB sales'); near(uk.sd.spend, 0, 'out-of-range SD excluded');
    // CA/US numbers unchanged by UK.
    near(z.sp.spendUsd, 10, 'zellies US SP spend unchanged'); near(z.sp.salesUsd, 40, 'zellies US SP sales unchanged');
    const day = ppc.daily.find(d => d.adsByMp?.UK);
    assert.ok(day, 'daily row carries UK ads');
    near(day.adsByMp.UK.spend, 9, 'UK day spend = SP 5 + SB 4'); near(day.adsByMp.UK.sales, 45, 'UK day sales = 25 + 20');
    assert.ok(!ppc.brands.find(b => b.brandId === 'acure').adsByMp, 'brands without UK ads carry none');
    const scoped = await fetch(`${BASE}/api/ppc?from=${from}&to=${to}&brandId=acure`).then(r => r.json());
    assert.ok(!scoped.brands[0].adsByMp && !scoped.daily.some(d => d.adsByMp), 'brand scope keeps other brands\' UK ads out');
    console.log('uk ads: OK');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
