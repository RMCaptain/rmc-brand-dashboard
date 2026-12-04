'use strict';
/**
 * Preset snapshot storage (incident 2026-12-04).
 *
 * The preset blob (every period's per-brand / per-SKU metrics, ~0.7 MB each)
 * lived in ONE jsonb row. At ~6 MB a single update ran past Postgres'
 * statement timeout, savePresetMetrics never checked the error, and the
 * sync's raw S&T placeholder presets (no byMp, $0 sales) stayed published:
 * every period card read CA$0.00. Fixed by:
 *
 *   - one row per preset (`preset:<key>`), meta in `main` — each write small
 *   - every write checked, retried, and failures thrown, never swallowed
 *   - a save gate: a preset that isn't a real rebuild (no rebuiltAt and no
 *     per-marketplace data) never replaces a valid stored one
 *
 * Reads assemble `main` + split rows; a legacy `main.presets` (pre-split)
 * still reads, with split rows winning.
 */

const MAIN = 'main';
const PREFIX = 'preset:';
const KNOWN_KEYS = ['yesterday', 'last7d', 'last14d', 'last30d', 'last60d', 'last90d', 'mtd', 'lastMonth', 'ytd'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A preset is publishable when it came out of the daily rebuild (rebuiltAt)
// or carries resolved per-marketplace data for at least one brand. The sync's
// raw S&T presets have neither — they're placeholders that must never be
// what the app shows.
function presetIsValid(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.rebuiltAt) return true;
  return Object.values(p.brands || {}).some(bm => bm?.summary?.byMp && Object.keys(bm.summary.byMp).length > 0);
}

async function withRetry(fn, { attempts = 3, label = 'write' } = {}) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try {
      const { error } = await fn();
      if (!error) return;
      last = new Error(error.message || String(error));
    } catch (e) { last = e; }
    if (i < attempts) {
      console.warn(`[PresetStore] ${label} failed (attempt ${i}/${attempts}): ${last.message}`);
      await sleep(i * 3000);
    }
  }
  throw last;
}

async function loadPresets(supabase) {
  const ids = [MAIN, ...KNOWN_KEYS.map(k => PREFIX + k)];
  const { data, error } = await supabase.from('preset_metrics').select('id,data,updated_at').in('id', ids);
  if (error) throw new Error(`preset_metrics read failed: ${error.message}`);
  const rows = data || [];
  const main = rows.find(r => r.id === MAIN)?.data || {};
  const presets = { ...(main.presets || {}) };   // legacy single-row shape
  for (const r of rows) {
    if (!r.id.startsWith(PREFIX) || !r.data) continue;
    presets[r.id.slice(PREFIX.length)] = r.data;
  }
  const meta = { ...main };
  delete meta.presets;
  return { ...meta, presets };
}

/**
 * Save presets. Writes `main` meta + one row per preset in payload.presets.
 * A preset that fails presetIsValid is NOT written over a valid stored one
 * (it is reported in `rejected`). Throws if any row write fails after
 * retries. Returns { written, rejected }.
 */
async function savePresets(supabase, payload, { current = null } = {}) {
  const presets = payload.presets || {};
  const stored = current || await loadPresets(supabase).catch(() => ({ presets: {} }));
  const now = new Date().toISOString();
  const written = [], rejected = [], failures = [];
  for (const [key, p] of Object.entries(presets)) {
    if (!presetIsValid(p) && presetIsValid(stored.presets?.[key])) {
      rejected.push(key);
      continue;
    }
    try {
      await withRetry(() => supabase.from('preset_metrics').upsert({ id: PREFIX + key, data: p, updated_at: now }, { onConflict: 'id' }), { label: `preset ${key}` });
      written.push(key);
    } catch (e) { failures.push(`${key}: ${e.message}`); }
  }
  if (rejected.length) console.warn(`[PresetStore] kept the stored ${rejected.join(', ')} — refused to replace valid data with an unrebuilt placeholder`);
  // Meta last; `presets: {}` retires the legacy single-row copy.
  const meta = { ...payload };
  delete meta.presets;
  try {
    await withRetry(() => supabase.from('preset_metrics').upsert({ id: MAIN, data: { ...meta, presets: {}, storage: 'split-v1', presetKeys: Object.keys({ ...stored.presets, ...presets }) }, updated_at: now }, { onConflict: 'id' }), { label: 'preset meta' });
  } catch (e) { failures.push(`meta: ${e.message}`); }
  if (failures.length) throw new Error(`preset save failed — ${failures.join('; ')}`);
  return { written, rejected };
}

/** Merge fields into `main` meta only (lastSyncAttempt etc.) — no preset rows touched. */
async function saveMeta(supabase, patch) {
  const { data, error } = await supabase.from('preset_metrics').select('data').eq('id', MAIN).maybeSingle();
  if (error) throw new Error(`preset meta read failed: ${error.message}`);
  const cur = data?.data || {};
  // Keep a legacy inline presets object only if nothing has been split yet.
  const next = { ...cur, ...patch };
  await withRetry(() => supabase.from('preset_metrics').upsert({ id: MAIN, data: next, updated_at: new Date().toISOString() }, { onConflict: 'id' }), { label: 'preset meta' });
}

module.exports = { loadPresets, savePresets, saveMeta, presetIsValid, KNOWN_KEYS, PREFIX };
