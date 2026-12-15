'use strict';
const { spawn } = require('child_process');
const assert = require('assert');
const PORT = 18099;
const base = `http://127.0.0.1:${PORT}`;
async function j(path, opts = {}) {
  const r = await fetch(base + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname + '/..', env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', GOOGLE_CLIENT_ID: '' } });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await j('/api/health'); if (h.body.ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
    const h = await j('/api/health');
    assert.strictEqual(h.body.ok, true); assert.strictEqual(h.body.freeLimit, 50); assert.strictEqual(h.body.priceUsd, 1.5);
    console.log('health ok db=' + h.body.db);
    const unauth = await j('/api/notes'); assert.strictEqual(unauth.status, 401); console.log('notes require auth ok');
    const g = await j('/api/auth/google', { method: 'POST', body: JSON.stringify({ idToken: 'x' }) });
    assert.strictEqual(g.status, 503); console.log('google not-configured returns 503 (no fake login) ok');
    const page = await fetch(base + '/auth/google?state=abcdefghijklmnop1234');
    assert.strictEqual(page.status, 400); console.log('auth page without client id returns 400 ok');
    const exch = await j('/api/auth/exchange', { method: 'POST', body: JSON.stringify({ code: 'nope' }) });
    assert.strictEqual(exch.status, 401); console.log('exchange rejects unknown code ok');
    const sup = await j('/api/support', { method: 'POST', body: JSON.stringify({ email: 'a@b.c', message: 'test' }) });
    assert.strictEqual(sup.body.ok, true); console.log('support ok');
    const adm = await j('/api/admin/stats'); assert.strictEqual(adm.status, 401); console.log('admin protected ok');
    console.log('ALL TESTS PASSED');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
