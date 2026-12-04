'use strict';
// Preset storage (incident 2026-12-04): split rows, checked + retried writes,
// and the save gate that never lets an unrebuilt placeholder replace a valid
// stored preset. Fake Supabase client, no server.
const assert = require('assert');
const store = require('../../sync/presetStore');

function fakeClient(rows, { failIds = {}, timeoutFor = new Set() } = {}) {
  const writes = [];
  const client = {
    writes,
    from() {
      const q = { filters: [] };
      const api = {
        select() { return api; },
        in(col, vals) { q.filters.push(r => vals.includes(r[col])); return api; },
        eq(col, v) { q.filters.push(r => r[col] === v); return api; },
        maybeSingle() { q.maybe = true; return api; },
        upsert(row) {
          return Promise.resolve().then(() => {
            if (timeoutFor.has(row.id)) return { error: { message: 'canceling statement due to statement timeout' } };
            if (failIds[row.id] > 0) { failIds[row.id]--; return { error: { message: 'canceling statement due to statement timeout' } }; }
            writes.push(row.id);
            const i = rows.findIndex(r => r.id === row.id);
            if (i >= 0) rows[i] = { ...rows[i], ...row }; else rows.push(row);
            return { error: null };
          });
        },
        then(res) {
          const out = rows.filter(r => q.filters.every(f => f(r)));
          return res(q.maybe ? { data: out[0] || null, error: null } : { data: out, error: null });
        },
      };
      return api;
    },
  };
  return client;
}
const good = (n) => ({ startDate: '2026-12-01', endDate: '2026-12-03', rebuiltAt: '2026-12-04T13:00:00Z', brands: { z: { summary: { byMp: { CA: { units: n, sales: n * 10, currency: 'CAD' } } } } } });
const placeholder = () => ({ startDate: '2026-12-01', endDate: '2026-12-03', brands: { z: { summary: { revenueCad: 0 }, skus: [] } } });

(async () => {
  assert.strictEqual(store.presetIsValid(good(1)), true);
  assert.strictEqual(store.presetIsValid(placeholder()), false);
  assert.strictEqual(store.presetIsValid({ brands: { z: { summary: { byMp: { CA: {} } } } } }), true, 'legacy preset with byMp is valid');

  // Legacy single-row blob reads; split rows win over it.
  const rows = [{ id: 'main', data: { lastSync: 'L', presets: { mtd: placeholder(), ytd: good(5) } } }, { id: 'preset:mtd', data: good(7) }];
  let c = fakeClient(rows);
  let pm = await store.loadPresets(c);
  assert.strictEqual(pm.lastSync, 'L');
  assert.strictEqual(pm.presets.mtd.brands.z.summary.byMp.CA.units, 7, 'split row wins');
  assert.strictEqual(pm.presets.ytd.brands.z.summary.byMp.CA.units, 5, 'legacy-only key still reads');

  // Save gate: a placeholder never replaces a valid stored preset.
  const r1 = await store.savePresets(c, { lastSync: 'L2', presets: { mtd: placeholder(), last7d: good(3) } });
  assert.deepStrictEqual(r1.rejected, ['mtd']);
  assert.deepStrictEqual(r1.written, ['last7d']);
  pm = await store.loadPresets(c);
  assert.strictEqual(pm.presets.mtd.brands.z.summary.byMp.CA.units, 7, 'stored mtd kept');
  assert.strictEqual(pm.lastSync, 'L2');
  assert.deepStrictEqual(rows.find(r => r.id === 'main').data.presets, {}, 'legacy inline copy retired');

  // ...but a placeholder may fill a slot that has nothing valid.
  const r2 = await store.savePresets(c, { presets: { last90d: placeholder() } });
  assert.deepStrictEqual(r2.written, ['last90d']);

  // A transient statement timeout is retried; a persistent one throws (never swallowed).
  c = fakeClient([{ id: 'main', data: {} }], { failIds: { 'preset:mtd': 1 } });
  const r3 = await store.savePresets(c, { presets: { mtd: good(9) } });
  assert.deepStrictEqual(r3.written, ['mtd'], 'retried after one timeout');
  c = fakeClient([{ id: 'main', data: {} }], { timeoutFor: new Set(['preset:ytd']) });
  await assert.rejects(store.savePresets(c, { presets: { ytd: good(1), mtd: good(2) } }), /preset save failed — ytd: canceling statement/);
  assert.ok(c.writes.includes('preset:mtd'), 'other presets still written');

  // saveMeta touches only main.
  c = fakeClient([{ id: 'main', data: { lastSync: 'A', presets: {} } }, { id: 'preset:mtd', data: good(1) }]);
  await store.saveMeta(c, { lastSyncAttempt: 'T' });
  assert.deepStrictEqual(c.writes, ['main']);
  assert.strictEqual((await store.loadPresets(c)).lastSyncAttempt, 'T');
  console.log('preset store: OK');
})().catch(e => { console.error(e); process.exit(1); });
