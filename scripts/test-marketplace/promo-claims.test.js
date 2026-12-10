'use strict';
// Promo claims (sync/promoClaims.js): validation and the spread of claim
// totals over a brand's ASIN-days. Pure, no DB.
const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const PC = require(ROOT + '/sync/promoClaims.js');
const CA = 'A2EUQ1WTGCTBG2', UK = 'A1F83G8C2ARO7P', US = 'ATVPDKIKX0DER';
const sum = (rows, k) => Math.round(rows.reduce((s, r) => s + r[k], 0) * 100) / 100;
const throws400 = (fn, re) => assert.throws(fn, e => e.status === 400 && re.test(e.message), re.toString());

// ── Validation ──────────────────────────────────────────────────────────────
const good = {
  name: 'BFCM 2026', currency: 'CAD',
  periods: [{ label: 'Event 1', start: '2026-11-19', end: '2026-11-20' }, { label: 'Event 2', start: '2026-11-27', end: '2026-11-30' }],
  lines: [{ mp: 'CA', discount: 8013.74, fees: 374.45 }, { mp: 'uk', period: 1, discount: 494.48, fees: 56.93, fx: 1.8474 }, { mp: 'UK', period: 2, discount: 1091.21, fees: 117.51, fx: 1.8474 }],
};
const f = PC.claimFields(good, { creating: true });
assert.strictEqual(f.lines[1].mp, 'UK', 'marketplace code normalized');
assert.strictEqual(f.lines[0].period, null, 'no period = every period');
assert.strictEqual(PC.claimTotal(f.lines), 10148.32);
throws400(() => PC.claimFields({ ...good, lines: [{ mp: 'Walmart', discount: 68.05 }] }, { creating: true }), /otherAmount/);
throws400(() => PC.claimFields({ otherAmount: -1 }), /otherAmount/);
assert.strictEqual(PC.claimFields({ otherAmount: '' }).other_amount, 0);
assert.strictEqual(PC.fullTotal({ lines: f.lines, other_amount: 68.05 }), 10216.37, 'claim total incl. Walmart');
throws400(() => PC.claimFields({ ...good, lines: [{ mp: 'CA', discount: -1 }] }), /0 or more/);
throws400(() => PC.claimFields({ ...good, lines: [{ mp: 'CA' }] }), /more than 0/);
throws400(() => PC.claimFields({ ...good, periods: [{ start: '2026-11-30', end: '2026-11-27' }] }), /before start/);
throws400(() => PC.claimFields({ ...good, periods: [] }), /at least one/);
throws400(() => PC.claimFields({ name: 'x' }, { creating: true }), /required/);
throws400(() => PC.claimFields({ status: 'paid' }), /status/);
throws400(() => PC.claimFields({ link: 'drive.google.com/x' }), /http/);
throws400(() => PC.validateClaim({ ...f, lines: [{ mp: 'CA', period: 3, discount: 1, fees: 0 }] }), /period 3 does not exist/);
throws400(() => PC.validateClaim({ ...f, status: 'deducted', actual_amount: null }), /actualAmount/);
assert.strictEqual(PC.claimFields({ period: 1, end: '2026-11-19', start: '2026-11-19' }).periods, undefined, 'only sent fields');
assert.deepStrictEqual(PC.claimFields({ periods: [{ start: '2026-11-19' }] }).periods, [{ label: 'Event 1', start: '2026-11-19', end: '2026-11-19' }], 'end defaults to start');

// ── Allocation ──────────────────────────────────────────────────────────────
const sales = {
  [CA]: [
    { date: '2026-11-19', asin: 'A', units: 10, sales: 100 },
    { date: '2026-11-19', asin: 'B', units: 5, sales: 300 },
    { date: '2026-11-28', asin: 'A', units: 1, sales: 600 },
    { date: '2026-11-25', asin: 'A', units: 50, sales: 9999 },   // between periods: never spread on
  ],
  [UK]: [
    { date: '2026-11-20', asin: 'A', units: 2, sales: 20 },
    { date: '2026-11-27', asin: 'B', units: 3, sales: 30 },
  ],
};
const claim = { ...f, status: 'claimed', brand_id: 'zellies' };
const out = PC.allocateClaim(claim, { salesByMp: sales, asins: ['A', 'B'] });
assert.strictEqual(out.counted, true);
assert.ok(!out.daily.some(d => d.date === '2026-11-25'), 'no day outside the periods');
const ca = out.daily.filter(d => d.mpId === CA), uk = out.daily.filter(d => d.mpId === UK);
assert.strictEqual(sum(ca, 'amount'), 8388.19, 'CA credit = discount + fees, CAD native');
assert.strictEqual(sum(ca, 'feeCost'), 374.45, 'CA fees booked as cost');
// CA spread by sales: 100 / 300 / 600 of 1000.
const caA19 = ca.find(d => d.date === '2026-11-19' && d.asin === 'A');
assert.strictEqual(caA19.amount, Math.round(8388.19 * 0.1 * 100) / 100);
assert.strictEqual(ca.find(d => d.date === '2026-11-28').amount, Math.round(8388.19 * 0.6 * 100) / 100);
// UK: per-period lines, GBP = CAD / 1.8474. Period 1 → Nov 20 only; period 2 → Nov 27 only.
const uk1 = uk.find(d => d.date === '2026-11-20'), uk2 = uk.find(d => d.date === '2026-11-27');
assert.strictEqual(uk1.currency, 'GBP');
assert.strictEqual(uk1.amount, Math.round((494.48 + 56.93) / 1.8474 * 100) / 100);
assert.strictEqual(uk2.amount, Math.round((1091.21 + 117.51) / 1.8474 * 100) / 100);
assert.strictEqual(uk2.feeCost, Math.round(117.51 / 1.8474 * 100) / 100);
assert.strictEqual(out.lines[1].basis, 'sales');
assert.strictEqual(out.lines[1].fxSource, 'claim');
assert.strictEqual(out.lines[0].fx, 1, 'CA in a CAD claim: no conversion');
// Margin effect = credit - fee cost = the discount owed.
assert.strictEqual(Math.round((sum(ca, 'amount') - sum(ca, 'feeCost')) * 100) / 100, 8013.74);

// Draft: summarized but not in margin.
const draft = PC.allocateClaim({ ...claim, status: 'draft' }, { salesByMp: sales, asins: ['A', 'B'] });
assert.strictEqual(draft.counted, false);
assert.deepStrictEqual(draft.daily, []);
assert.strictEqual(draft.lines[0].creditNative, 8388.19);

// Deducted at a different amount: credit rescales, fee cost does not.
const ded = PC.allocateClaim({ ...claim, status: 'deducted', actual_amount: PC.claimTotal(f.lines) / 2 }, { salesByMp: sales, asins: ['A', 'B'] });
const dca = ded.daily.filter(d => d.mpId === CA);
assert.ok(Math.abs(sum(dca, 'amount') - 8388.19 / 2) <= 0.011, 'CA credit halves');
assert.strictEqual(sum(dca, 'feeCost'), 374.45);
assert.strictEqual(ded.factor, 0.5);

// No sales in the period yet: spread evenly over the brand's ASINs x days.
const even = PC.allocateClaim({ ...claim, lines: [{ mp: 'US', period: 2, discount: 80, fees: 0, fx: 1.4 }] }, { salesByMp: {}, asins: ['A', 'B'] });
assert.strictEqual(even.lines[0].basis, 'even');
assert.strictEqual(even.daily.length, 8, '4 days x 2 ASINs');
assert.strictEqual(sum(even.daily, 'amount'), Math.round(80 / 1.4 * 100) / 100, 'cents-exact');
assert.ok(even.daily.every(d => d.mpId === US && d.currency === 'USD'));

// No fx given and currencies differ: the daily rate resolver is used.
const viaRate = PC.allocateClaim({ ...claim, lines: [{ mp: 'US', discount: 140, fees: 0 }] }, { salesByMp: { [US]: [{ date: '2026-11-19', asin: 'A', units: 1, sales: 10 }] }, asins: ['A'], rateFor: (d, from, to) => ({ rate: from === 'USD' && to === 'CAD' ? 1.4 : 0, source: 'daily' }) });
assert.strictEqual(viaRate.daily[0].amount, 100);
assert.strictEqual(viaRate.lines[0].fxSource, 'daily');

// Overlapping lines on the same ASIN-day merge into one row.
const overlap = PC.allocateClaim({ ...claim, lines: [{ mp: 'CA', period: 1, discount: 10, fees: 0 }, { mp: 'CA', period: 1, discount: 5, fees: 1 }] }, { salesByMp: { [CA]: [{ date: '2026-11-19', asin: 'A', units: 1, sales: 1 }] }, asins: ['A'] });
assert.strictEqual(overlap.daily.length, 1);
assert.strictEqual(overlap.daily[0].amount, 16);
assert.strictEqual(overlap.daily[0].feeCost, 1);

// No ASINs and no sales: nothing to spread on, reported as such.
const none = PC.allocateClaim({ ...claim, lines: [{ mp: 'CA', discount: 10, fees: 0 }] }, { salesByMp: {}, asins: [] });
assert.strictEqual(none.lines[0].basis, 'none');
assert.deepStrictEqual(none.daily, []);

assert.deepStrictEqual(PC.centsExact([0.333, 0.333, 0.334]).reduce((s, v) => s + v, 0).toFixed(2), '1.00');
// Other channels: in the total and the deduction match, never in margin.
const withWm = { ...claim, other_amount: 68.05, other_note: 'Walmart' };
const wm = PC.allocateClaim(withWm, { salesByMp: sales, asins: ['A', 'B'] });
assert.strictEqual(wm.total, 10216.37);
assert.strictEqual(wm.amazonTotal, 10148.32);
assert.strictEqual(sum(wm.daily.filter(d => d.mpId === CA), 'amount'), 8388.19, 'Walmart never lands on Amazon');
// Brand deducts the full claim: Amazon credit unchanged (factor 1).
const wmDed = PC.allocateClaim({ ...withWm, status: 'deducted', actual_amount: 10216.37 }, { salesByMp: sales, asins: ['A', 'B'] });
assert.strictEqual(wmDed.factor, 1);
assert.strictEqual(sum(wmDed.daily.filter(d => d.mpId === CA), 'amount'), 8388.19);
console.log('promo claims: OK');
