'use strict';
const assert = require('assert');
const { guardDayWrite } = require('../../sync/dayWriteGuard');
const day = (o) => Object.entries(o).map(([asin, units]) => ({ asin, units }));

// Nov 28 2026: complete day 406 units overwritten by a partial pull of 243.
const ex = day({ A: 200, B: 150, C: 56 });              // 406
let g = guardDayWrite(ex, day({ A: 120, B: 90, C: 33 }));  // 243
assert.strictEqual(g.ok, false, '40% shrink refused');
assert.match(g.reason, /406 → 243/);

// Normal cancellations (~3%) on a complete pull go through, including decreases.
g = guardDayWrite(ex, day({ A: 195, B: 150, C: 50 }));
assert.strictEqual(g.ok, true); assert.strictEqual(g.rows.length, 3);

// Growth (today's persists) always fine.
g = guardDayWrite(ex, day({ A: 260, B: 170, C: 60, D: 4 }));
assert.strictEqual(g.ok, true); assert.strictEqual(g.rows.length, 4);

// Incomplete pull: per-ASIN decreases are dropped, increases applied.
g = guardDayWrite(ex, day({ A: 210, B: 140, C: 56 }), { incomplete: true });
assert.strictEqual(g.ok, true); assert.deepStrictEqual(g.rows.map(r => r.asin).sort(), ['A', 'C']); assert.strictEqual(g.keptLower, 1);

// Tiny days are not guarded (noise), first writes are never blocked, force overrides.
assert.strictEqual(guardDayWrite(day({ A: 5 }), day({ A: 1 })).ok, true);
assert.strictEqual(guardDayWrite([], day({ A: 300 })).ok, true);
assert.strictEqual(guardDayWrite(ex, day({ A: 1 }), { force: true }).ok, true);

console.log('day write guard: refuses partial-pull shrinks, allows cancellations/growth, protects ASINs on incomplete pulls OK');
