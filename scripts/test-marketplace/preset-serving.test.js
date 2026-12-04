'use strict';
// Serving guard (incident 2026-12-04): /api/preset-metrics never serves a
// missing / placeholder / wrong-dated preset — it builds it live instead.
const assert = require('assert');
const BASE = process.argv[2] || `http://127.0.0.1:${process.env.PORT || 3699}`;
(async () => {
  const pm = await (await fetch(`${BASE}/api/preset-metrics`)).json();
  // The stub stores mtd/last7d/yesterday/lastMonth only; last30d is missing.
  const l30 = pm.presets.last30d;
  assert.ok(l30, 'last30d served');
  assert.strictEqual(l30.servedLive, true, 'missing preset built live');
  const withByMp = Object.values(l30.brands || {}).filter(b => b.summary?.byMp && Object.keys(b.summary.byMp).length);
  assert.ok(withByMp.length > 0, 'live preset carries real per-marketplace data');
  const units = withByMp.reduce((s, b) => s + Object.values(b.summary.byMp).reduce((t, m) => t + (m.units || 0), 0), 0);
  assert.ok(units > 0, `live last30d has units (${units})`);
  assert.ok(!pm.presets.mtd.servedLive, 'a valid stored preset is served as stored');
  assert.strictEqual(pm.presets.mtd.brands.zellies.summary.byMp.A2EUQ1WTGCTBG2.sales, 1000);
  const b = await (await fetch(`${BASE}/api/brands?preset=ytd`)).json();
  assert.ok(b.brands.some(x => x.metrics?.summary?.byMp), '/api/brands builds a missing preset live too');
  console.log('preset serving guard: OK');
})().catch(e => { console.error(e); process.exit(1); });
