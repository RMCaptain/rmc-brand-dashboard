'use strict';
// Since 2026-12-04 presets are split (one row per preset, `main` = meta only).
// Any code reading preset_metrics directly sees no presets: the master-sheet
// Inventory tab, listing-content SKU map and image backfill all went blank
// that way until 2026-12-14. Only sync/presetStore.js may touch the table.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const files = ['server.js', ...fs.readdirSync(path.join(ROOT, 'sync')).filter(f => f.endsWith('.js')).map(f => 'sync/' + f),
  ...fs.readdirSync(path.join(ROOT, 'mcp')).filter(f => f.endsWith('.js')).map(f => 'mcp/' + f)];
const offenders = files.filter(f => f !== 'sync/presetStore.js' && /from\(\s*['"]preset_metrics['"]\s*\)/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
assert.deepStrictEqual(offenders, [], `read presets via sync/presetStore.js, not preset_metrics directly: ${offenders.join(', ')}`);
console.log('preset readers: OK');
