'use strict';
// Brand promo credits — draft math (sync/promoCredits.computeEvent), claim
// sheet, and the period-card forecast's handling of credits. Pure, no server.
const assert = require('assert');
const ROOT = require('path').resolve(__dirname, '..', '..');
const pc = require(ROOT + '/sync/promoCredits.js');
const PC = require(ROOT + '/public/period-cards.js');

const ev = {
  start_date: '2026-11-27', end_date: '2026-11-28', baseline_days: 14,
  discount_pct: 100, fees_covered: true, event_fees: 0, cap: null,
  base_overrides: {}, excluded_asins: [], status: 'draft', currency: 'CAD',
};
// Baseline Nov 13-26: A sold 10 @ 20 = normal 20. B sold 2 units (too few).
// C sold 10 @ 10.
const rows = [
  { date: '2026-11-13', asin: 'A', units: 6, sales: 120, promo: 0 },
  { date: '2026-11-20', asin: 'A', units: 4, sales: 80, promo: 0 },
  { date: '2026-11-20', asin: 'B', units: 2, sales: 60, promo: 0 },
  { date: '2026-11-21', asin: 'C', units: 10, sales: 100, promo: 0 },
  { date: '2026-11-12', asin: 'A', units: 50, sales: 50, promo: 0 },   // outside the window: ignored
  // Event: A at 15 (drop 5/unit), C at 9.95 (0.5% drop = noise), B no base.
  { date: '2026-11-27', asin: 'A', units: 10, sales: 150, promo: 4 },
  { date: '2026-11-28', asin: 'A', units: 10, sales: 160, promo: 0 },   // 16 → drop 4/unit
  { date: '2026-11-27', asin: 'C', units: 20, sales: 199, promo: 0 },
  { date: '2026-11-27', asin: 'B', units: 5, sales: 125, promo: 0 },
];

let r = pc.computeEvent(ev, rows);
const line = a => r.lines.find(l => l.asin === a);
assert.strictEqual(line('A').basePrice, 20);
assert.strictEqual(line('A').baseSource, 'baseline');
assert.strictEqual(line('A').discount, 90, 'A: 10×5 + 10×4');
assert.strictEqual(line('A').promo, 4);
assert.strictEqual(line('A').credit, 94);
assert.strictEqual(line('C').discount, 0, 'a sub-1% drop is noise');
assert.strictEqual(line('B').baseSource, 'missing', '2 baseline units is too few');
assert.strictEqual(line('B').discount, 0);
assert.deepStrictEqual(r.totals.needsBase, ['B']);
assert.strictEqual(r.totals.draftTotal, 94);
assert.strictEqual(r.totals.creditTotal, 94);
assert.strictEqual(r.daily.length, 2, 'one allocation row per A event day');
assert.deepStrictEqual(r.daily.find(d => d.date === '2026-11-27'), { date: '2026-11-27', asin: 'A', amount: 54 });

// Override B's normal price; 60% coverage; 20 of event fees weighted by what was given.
r = pc.computeEvent({ ...ev, base_overrides: { b: 30 }, discount_pct: 60, event_fees: 20 }, rows);
assert.strictEqual(line('B').baseSource, 'override');
assert.strictEqual(line('B').discount, 25, 'B: 5 × (30 - 25)');
// given = A 94 + B 25 = 119 → 60% = 71.4, + fees 20 = 91.4
assert.strictEqual(r.totals.draftTotal, 91.4);
assert.strictEqual(line('A').credit, Math.round((0.6 * 94 + 20 * 94 / 119) * 100) / 100);

// Fees not covered → ignored.
r = pc.computeEvent({ ...ev, event_fees: 500, fees_covered: false }, rows);
assert.strictEqual(r.totals.draftTotal, 94);

// Cap scales every allocation.
r = pc.computeEvent({ ...ev, cap: 47 }, rows);
assert.strictEqual(r.totals.draftTotal, 47);
assert.strictEqual(r.totals.capped, true);
assert.strictEqual(r.daily.reduce((s, d) => s + d.amount, 0), 47);

// Excluded ASIN: shown, never credited.
r = pc.computeEvent({ ...ev, excluded_asins: ['A'] }, rows);
assert.strictEqual(line('A').excluded, true);
assert.strictEqual(line('A').credit, 0);
assert.strictEqual(r.totals.draftTotal, 0);

// Confirmed deduction rescales the allocation to the real amount; draft kept.
r = pc.computeEvent({ ...ev, status: 'deducted', actual_amount: 188 }, rows);
assert.strictEqual(r.totals.draftTotal, 94);
assert.strictEqual(r.totals.creditTotal, 188);
assert.strictEqual(r.totals.confirmed, true);
// ...and with nothing drafted, the deduction spreads by sales.
r = pc.computeEvent({ ...ev, excluded_asins: [], status: 'deducted', actual_amount: 100, discount_pct: 0 }, rows);
assert.strictEqual(r.totals.creditTotal, 100);

// Explicit normal-price window wins over baseline_days.
r = pc.computeEvent({ ...ev, baseline_from: '2026-11-12', baseline_to: '2026-11-12' }, rows);
assert.strictEqual(line('A').basePrice, 1, 'only the Nov 12 rows (50 @ 1)');
assert.strictEqual(line('A').discount, 0, 'event price above normal = no discount');

// Claim sheet.
r = pc.computeEvent(ev, rows);
const csv = pc.claimCsv({ ...ev, name: 'BF', brand_id: 'acme', lines: r.lines, draft_total: r.totals.draftTotal, status: 'deducted', actual_amount: 90, invoice_ref: 'INV-7' }, 'Acme');
assert.ok(csv.startsWith('Acme - BF\n'), csv);
assert.ok(/\nA,,20,310\.00,20\.00,15\.50,90\.00,4\.00,94\.00\n/.test(csv), csv);
assert.ok(/Total claim,,,,,,,,94\.00/.test(csv));
assert.ok(/Deducted on invoice INV-7,,,,,,,,90\.00/.test(csv));

// Forecast: credits are carried as-is, never extrapolated.
const mtd = { sales: 1000, units: 100, refundUnits: 5, refundAmount: 50, adSpend: 80, fees: 250, cogs: 300, cogsOk: true, promo: 10, netProfit: 300, promoCredit: 100 };
const l7 = { sales: 700, units: 70, refundUnits: 7, refundAmount: 35, adSpend: 70, fees: 175, cogs: 210, cogsOk: true, promo: 7, netProfit: 140, promoCredit: 0 };
const f = PC.forecastFrom(mtd, l7, '2026-09-20', '2026-09-21');
assert.strictEqual(f.netProfit, 500, '(300-100) + 20×10 + 100 carried');
assert.strictEqual(f.promoCredit, 100);

console.log('promo credits: OK');
