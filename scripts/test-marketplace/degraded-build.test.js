'use strict';
// A range build whose Sellerboard read fails (schema-cache reload, outage) is
// served once, flagged payload.degraded, and never cached: the next request
// rebuilds instead of serving Amazon-only money for 30 minutes.
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { pstDateStr, pstSubtractDays } = require(ROOT + '/sync/dateUtils.js');
const y = pstSubtractDays(pstDateStr(), 1);
const D1 = pstSubtractDays(y, 2), D3 = y;
const PORT = String(Number(process.env.PORT || 3699) + 8);
const BASE = `http://127.0.0.1:${PORT}`;

(async () => {
  let log = '';
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'pipe', env: { ...process.env, PORT, STUB_SB_FAIL: '1' } });
  srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise(r => setTimeout(r, 250));
      try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {}
    }
    assert.ok(up, 'stub did not come up');
    const a = await (await fetch(`${BASE}/api/metrics?from=${D1}&to=${D3}`)).json();
    assert.deepStrictEqual(a.degraded, ['sellerboard']);
    assert.ok(!a.sources.sellerboard || !Object.keys(a.sources.sellerboard).length, 'no Sellerboard coverage claimed');
    await fetch(`${BASE}/api/metrics?from=${D1}&to=${D3}`);
    const notCached = (log.match(/degraded build \(sellerboard unavailable\) — not cached/g) || []).length;
    assert.strictEqual(notCached, 2, 'both requests rebuilt; nothing cached');
    console.log('degraded build: OK');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
