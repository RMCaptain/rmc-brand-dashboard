'use strict';
/**
 * Shrink guard for orders-sourced day writes (persistOrdersDay).
 *
 * Weekly audit 2026-11-30: a re-pull of Nov 28 during Cyber-weekend volume
 * came back partial and overwrote a complete day (CA 406 units, matching
 * Sellerboard exactly) with 243. The writer only skipped the stale-row
 * CLEAR on incomplete pulls; the upsert itself still lowered every ASIN it
 * under-counted. Same shape as the post-restart Today state (147 vs the true
 * 447) being persisted over better data.
 *
 * Rules:
 *  1. Whole-day shrink: if the new day total is below MAX_SHRINK of the
 *     existing total (and the existing day is non-trivial), refuse the write.
 *     Real cancellations move a day a few percent; a 15%+ drop is a partial
 *     pull. A refused write leaves the day high, which the Sellerboard
 *     reconciliation surfaces — never silent.
 *  2. Incomplete pull: no individual ASIN may go DOWN (keep the existing row);
 *     increases still apply.
 */
const MAX_SHRINK = 0.85;
const MIN_EXISTING_UNITS = 20;

function guardDayWrite(existingRows, newRows, { incomplete = false, force = false } = {}) {
  const ex = new Map((existingRows || []).map(r => [r.asin, r]));
  const existingUnits = (existingRows || []).reduce((s, r) => s + (Number(r.units) || 0), 0);
  let rows = newRows;
  let keptLower = 0;
  if (incomplete && !force) {
    rows = newRows.filter(r => {
      const e = ex.get(r.asin);
      if (e && (Number(r.units) || 0) < (Number(e.units) || 0)) { keptLower++; return false; }
      return true;
    });
  }
  // Day total after the write = untouched existing rows + written rows.
  const written = new Set(rows.map(r => r.asin));
  let afterUnits = rows.reduce((s, r) => s + (Number(r.units) || 0), 0);
  for (const [asin, e] of ex) if (!written.has(asin)) afterUnits += Number(e.units) || 0;
  // The shrink test compares what THIS pull says against what is stored.
  const newUnits = newRows.reduce((s, r) => s + (Number(r.units) || 0), 0);
  if (!force && existingUnits >= MIN_EXISTING_UNITS && newUnits < existingUnits * MAX_SHRINK) {
    return { ok: false, rows: [], reason: `day would shrink ${existingUnits} → ${newUnits} units (${Math.round((1 - newUnits / existingUnits) * 100)}% drop)`, existingUnits, newUnits, keptLower };
  }
  // Always a NEW array: the caller empties its own rows array and refills it
  // from this one. Returning the input array itself (the complete-pull path)
  // made that refill write NOTHING — every complete day write from Nov 30 to
  // Dec 7 2026 was silently dropped (weekly audit 2026-12-07).
  return { ok: true, rows: rows.slice(), existingUnits, newUnits, afterUnits, keptLower };
}

module.exports = { guardDayWrite, MAX_SHRINK, MIN_EXISTING_UNITS };
