'use strict';
// Pending-order revenue estimation ladder (sync/orders.estimateDay).
// Deal days broke the old order: listing price (pre-deal) beat the same-day
// realized price, overstating Black Friday 2026 revenue +8-13% with units exact.
const assert = require('assert');
const { estimateDay } = require('../../sync/orders');

const deal = estimateDay({ A: { unitsCa: 5, pricedCa: 3, revenueCad: 60 } }, { A: { ca: 30 } }, { A: { ca: 28 } });
assert.strictEqual(deal.byAsin.A.revenueCad, 100, 'pending units priced at same-day realized (20), not listing (30)');
assert.strictEqual(deal.meta.estUnits, 2);

const fresh = estimateDay({ B: { unitsCa: 2, pricedCa: 0, revenueCad: 0 } }, { B: { ca: 30 } }, { B: { ca: 28 } });
assert.strictEqual(fresh.byAsin.B.revenueCad, 60, 'nothing realized yet today → listing price');

const tail = estimateDay({ C: { unitsUs: 1, pricedUs: 0 } }, {}, { C: { us: 12.5 } });
assert.strictEqual(tail.byAsin.C.revenueUsd, 12.5, 'no listing, no same-day → trailing');

const none = estimateDay({ D: { unitsUs: 4, pricedUs: 0 } }, {}, {});
assert.strictEqual(none.meta.unresolvedUnits, 4, 'unpriceable units are reported, never guessed');

const done = estimateDay({ E: { unitsCa: 2, pricedCa: 2, revenueCad: 50 } }, { E: { ca: 99 } }, {});
assert.strictEqual(done.byAsin.E.revenueCad, 50, 'fully priced ASINs untouched');

console.log('estimateDay ladder: same-day realized > listing > trailing; unresolved reported OK');
