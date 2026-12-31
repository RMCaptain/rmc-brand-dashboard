'use strict';
// resolveByAsin must stay linear (2026-12-31: a per-fee-key wideRows.some()
// made a 1-year build take ~25 s of CPU and froze the server for up to 55 s).
// 90k wide rows + 45k fee keys: the quadratic version takes ~10 s, linear ~0.2 s.
const assert = require('assert');
const path = require('path');
const { resolveByAsin } = require(path.resolve(__dirname, '..', '..', 'sync/metricsResolver.js'));
const CA = 'A2EUQ1WTGCTBG2';
const wideRows = [], fees = {};
const day = i => new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString().slice(0, 10);
for (let d = 0; d < 300; d++) for (let a = 0; a < 300; a++) {
  const asin = 'B' + String(a).padStart(9, '0');
  wideRows.push({ date: day(d), asin, units_ca: 1, revenue_cad: 10 });
  if (a % 2 === 0) fees[`${asin}|${CA}|${day(d)}`] = 1.5;
}
fees[`BNOWIDEROW0|${CA}|${day(3)}`] = 2;   // fee on a no-sale day
const t0 = Date.now();
const out = resolveByAsin({ wideRows, sbRows: [], feeByAsinMpDate: fees, from: day(0), to: day(299) });
const ms = Date.now() - t0;
assert.ok(ms < 1500, `resolveByAsin took ${ms} ms on 90k rows / 45k fee keys`);
assert.strictEqual(out.byAsin.B000000000[CA].resolved.fees, 450, 'fees on sale days counted once');
assert.strictEqual(out.byAsin.BNOWIDEROW0[CA].resolved.fees, 2, 'fee on a no-sale day still counted');
console.log(`resolver speed: OK (${ms} ms)`);
