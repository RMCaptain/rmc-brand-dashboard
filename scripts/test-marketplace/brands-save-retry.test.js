'use strict';
// saveBrands retries a transient statement timeout (weekly audit 2026-12-21:
// an ASIN mapping failed on one timeout and saved on the retry).
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const PORT = String(Number(process.env.PORT || 3699) + 13);
const BASE = `http://127.0.0.1:${PORT}`;
(async () => {
  let log = '';
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'pipe', env: { ...process.env, PORT, STUB_BRANDS_TIMEOUT: '1' } });
  srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await new Promise(r => setTimeout(r, 250)); try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {} }
    assert.ok(up, 'stub did not come up');
    const r = await fetch(`${BASE}/api/brands/acure`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ color: 'stub-timeout-marker' }) });
    const body = await r.text();
    assert.strictEqual(r.status, 200, `brand edit should survive one timeout: ${r.status} ${body.slice(0, 200)}`);
    assert.ok(/transient write failure \(attempt 1\/3\)/.test(log), 'retry was logged');
    console.log('brands save retry: OK');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
