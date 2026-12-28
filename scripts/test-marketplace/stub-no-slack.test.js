'use strict';
// A stub server must never post to the real Slack (2026-12-28 incident: every
// test run posted "Dashboard period numbers could not be rebuilt"). The stub
// is started with SLACK_WEBHOOK_URL pointing at a local listener — it must
// strip it — and runs its boot preset watchdog; the listener must stay silent.
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const PORT = String(Number(process.env.PORT || 3699) + 17);
const BASE = `http://127.0.0.1:${PORT}`;
(async () => {
  let hits = 0;
  const hook = http.createServer((req, res) => { hits++; res.end('ok'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/hook`;
  const srv = spawn(process.execPath, [path.join(__dirname, 'stub-server.js')], { stdio: 'ignore',
    env: { ...process.env, PORT, SLACK_WEBHOOK_URL: url, SLACK_INTEGRITY_WEBHOOK_URL: url, SLACK_DIGEST_ENABLED: 'true' } });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await new Promise(r => setTimeout(r, 250)); try { up = (await fetch(`${BASE}/api/marketplaces`)).ok; } catch {} }
    assert.ok(up, 'stub did not come up');
    // The boot watchdog + serve guard run on their own; also force a check.
    await fetch(`${BASE}/api/presets/check`, { method: 'POST' }).catch(() => {});
    await fetch(`${BASE}/api/preset-metrics`).catch(() => {});
    await new Promise(r => setTimeout(r, 6000));
    assert.strictEqual(hits, 0, `stub posted ${hits} Slack message(s)`);
    console.log('stub never posts to Slack: OK');
  } finally { srv.kill(); hook.close(); }
})().catch(e => { console.error(e); process.exit(1); });
