'use strict';
// Brand promo credits end to end on a dedicated stub (STUB_PROMO=1): the range
// payload carries slice.promoCredit, Sellerboard netProfit has it folded in,
// and MpScope.skuNet (the shared page math) adds it on component slices.
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const fs = require('fs');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { pstDateStr, pstSubtractDays } = require(ROOT + '/sync/dateUtils.js');
const CA = 'A2EUQ1WTGCTBG2', US = 'ATVPDKIKX0DER';
const y = pstSubtractDays(pstDateStr(), 1);
const d = n => pstSubtractDays(y, n);
const D1 = d(2), D3 = d(0);
const PORT = String(Number(process.env.PORT || 3699) + 7);
const BASE = `http://127.0.0.1:${PORT}`;

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'pipe', env: { ...process.env, PORT, STUB_PROMO: '1' } });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise(r => setTimeout(r, 250));
      try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {}
    }
    assert.ok(up, 'promo stub did not come up');
    const body = await (await fetch(`${BASE}/api/metrics?from=${D1}&to=${D3}`)).json();
    const z = body.brands.zellies;
    const z1 = z.skus.find(s => s.asin === 'Z1');
    const ca = z1.byMp[CA], us = z1.byMp[US];
    assert.strictEqual(ca.promoCredit, 7);
    assert.strictEqual(ca.promoCreditEstimated, true);
    assert.strictEqual(ca.source, 'sellerboard');
    assert.strictEqual(ca.dealFees, 2);
    assert.strictEqual(ca.netProfit, 17, 'Sellerboard net 12 + credit 7 - deal fees 2');
    assert.strictEqual(us.promoCredit, 3, 'out-of-range credit (d30) not counted');
    assert.strictEqual(us.promoCreditEstimated, undefined);
    assert.strictEqual(us.netProfit, null, 'Amazon slice: no SB net to fold into');
    assert.strictEqual(z.summary.byMp[CA].promoCredit, 7);
    assert.strictEqual(z.summary.byMp[CA].netProfit, 17);
    assert.strictEqual(z.summary.byMp[CA].dealFees, 2);
    assert.strictEqual(z.summary.byMp[US].promoCredit, 3);
    // Untouched brand.
    const a1 = body.brands.acure.skus.find(s => s.asin === 'A1');
    assert.strictEqual(a1.byMp[CA].promoCredit, undefined);

    // Shared page math: MpScope.skuNet in a browser-ish sandbox.
    const store = { mpFilter: 'all', currency: 'CAD' };
    const sandbox = { localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } }, console };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(ROOT + '/public/mp-scope.js', 'utf8'), sandbox);
    const M = sandbox.MpScope;
    const brand = { id: 'zellies', marketplace: 'CA,US', cogsPerMarketplace: { Z1: { CA: 3, US: 2.5, UK: 2 } } };
    // CA only: a pure Sellerboard slice → SB net with the credit folded in.
    store.mpFilter = 'CA'; M.state.filter = 'CA';
    let n = M.skuNet(brand, z1);
    assert.strictEqual(n.netProfit, 17);
    assert.strictEqual(n.promoCredit, 7);
    assert.strictEqual(n.dealFees, 2);
    // US only: component math must ADD the credit. Compare against the same
    // sku with the credit stripped.
    store.mpFilter = 'US'; M.state.filter = 'US';
    const stripped = JSON.parse(JSON.stringify(z1));
    delete stripped.byMp[US].promoCredit;
    const base = M.skuNet(brand, stripped), withCredit = M.skuNet(brand, z1);
    if (base.netProfit != null) {
      const rate = M.toDisplay(1, 'USD');
      assert.ok(Math.abs(withCredit.netProfit - base.netProfit - 3 * rate) < 1e-9, `US component net +credit: ${base.netProfit} → ${withCredit.netProfit}`);
    } else {
      assert.strictEqual(withCredit.netProfit, null, 'no fees → still no fake net');
    }
    assert.ok(M.activeSlice({ promoCredit: 5 }), 'a credit-only slice is active');
    assert.ok(M.activeSlice({ dealFees: 5 }), 'a fee-only slice is active');
    // Component path subtracts deal fees.
    const feeSku = JSON.parse(JSON.stringify(stripped)); feeSku.byMp[US].dealFees = 1;
    const withFee = M.skuNet(brand, feeSku);
    if (base.netProfit != null) assert.ok(Math.abs(base.netProfit - withFee.netProfit - M.toDisplay(1, 'USD')) < 1e-9, 'deal fees reduce component net');
    console.log('promo credits api: OK');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
