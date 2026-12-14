'use strict';
// Sales & Traffic request range (weekly audit 2026-12-14): Amazon reads the
// date portion of the timestamps, so a PST day sent as 08:00Z D → 07:59:59Z
// D+1 pulled two days. Every S&T request must cover exactly the PST dates.
const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const { stDataRange } = require(ROOT + '/sync/amazon.js');
const { pstMidnightAsUTC, pstEndOfDayAsUTC } = require(ROOT + '/sync/dateUtils.js');
for (const d of ['2026-12-08', '2026-07-15', '2026-11-01', '2026-03-08', '2026-12-31']) {
  assert.deepStrictEqual(stDataRange({ start: pstMidnightAsUTC(d), end: pstEndOfDayAsUTC(d) }), { start: `${d}T00:00:00Z`, end: `${d}T23:59:59Z` }, d);
}
assert.deepStrictEqual(stDataRange({ start: pstMidnightAsUTC('2026-11-01'), end: pstEndOfDayAsUTC('2026-11-30') }), { start: '2026-11-01T00:00:00Z', end: '2026-11-30T23:59:59Z' }, 'multi-day');
assert.deepStrictEqual(stDataRange({ start: 'x', end: pstEndOfDayAsUTC('2026-12-08'), startDate: '2026-12-01', endDate: '2026-12-08' }), { start: '2026-12-01T00:00:00Z', end: '2026-12-08T23:59:59Z' }, 'explicit dates win');
assert.deepStrictEqual(stDataRange({ start: 'garbage', end: 'garbage' }), { start: 'garbage', end: 'garbage' }, 'unparseable passes through');
console.log('S&T range: OK');
