'use strict';
// Precompiled Tailwind (2026-12-31): public/tw.css must match a fresh build of
// the current sources (a class added without `npm run build:css` would ship
// unstyled), and no page may load the in-browser Play CDN again.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const pages = fs.readdirSync(path.join(ROOT, 'public')).filter(f => f.endsWith('.html'));
const cdn = pages.filter(f => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8').includes('cdn.tailwindcss.com'));
assert.deepStrictEqual(cdn, [], `pages still load the Tailwind Play CDN: ${cdn.join(', ')}`);
const bin = path.join(ROOT, 'node_modules', '.bin', 'tailwindcss');
if (!fs.existsSync(bin)) { console.log('tailwind build: SKIP (tailwindcss not installed)'); process.exit(0); }
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')), 'tw.css');
execFileSync(bin, ['-c', 'tailwind.config.js', '-i', 'styles/tailwind.css', '-o', out, '--minify'], { cwd: ROOT, stdio: 'ignore' });
const fresh = fs.readFileSync(out, 'utf8'), committed = fs.readFileSync(path.join(ROOT, 'public', 'tw.css'), 'utf8');
assert.ok(fresh === committed, 'public/tw.css is stale — run `npm run build:css` and commit it');
console.log('tailwind build: OK');
