'use strict';
// Long ranges scan in 31-day date windows (weekly audit 2026-12-28: deep
// OFFSET pages timed out). A 400-day range spans 13 windows; the stub's data
// sits in the last few days, so it must give exactly the same numbers as a
// 30-day range (one window) — nothing lost or double-counted at the seams.
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { pstDateStr, pstSubtractDays } = require(ROOT + '/sync/dateUtils.js');
const PORT = String(Number(process.env.PORT || 3699) + 15);
const BASE = `http://127.0.0.1:${PORT}`;
const fp = body => {
  const out = {};
  for (const [id, b] of Object.entries(body.brands || {})) {
    for (const [mp, m] of Object.entries(b.summary?.byMp || {})) for (const [k, v] of Object.entries(m)) if (typeof v === 'number') out[`${id}|${mp}|${k}`] = v;
    for (const s of b.skus || []) for (const [mp, m] of Object.entries(s.byMp || {})) for (const [k, v] of Object.entries(m)) if (typeof v === 'number') out[`${id}|${s.asin}|${mp}|${k}`] = v;
  }
  return out;
};
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'pipe', env: { ...process.env, PORT } });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await new Promise(r => setTimeout(r, 250)); try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {} }
    assert.ok(up, 'stub did not come up');
    const to = pstSubtractDays(pstDateStr(), 1);
    const short = await fetch(`${BASE}/api/metrics?from=${pstSubtractDays(to, 29)}&to=${to}`).then(r => r.json());
    const long = await fetch(`${BASE}/api/metrics?from=${pstSubtractDays(to, 399)}&to=${to}`).then(r => r.json());
    assert.ok(!long.degraded, 'long range not degraded');
    const a = fp(short), b = fp(long);
    assert.ok(Object.keys(a).length > 20, 'fingerprint has substance');
    // Days-in-range driven fields (coverage, averages) may differ; money, units and traffic must not.
    const keyed = k => /\|(units|sales|adSpend|attributedSales|refunds|refundAmount|fees|netProfit|cogsSb|sessions|pageViews)$/.test(k);
    for (const k of Object.keys(a).filter(keyed)) assert.strictEqual(b[k], a[k], `${k}: 30-day ${a[k]} vs 400-day ${b[k]}`);
    console.log('range windows: OK');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
