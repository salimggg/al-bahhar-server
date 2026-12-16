'use strict';
/* Admin Premium grant/revoke rules (3.47): manual grants are revocable,
   paid Google Play subscriptions are never cancellable from admin. */
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DAY = 24 * 3600 * 1000;
const PORT = 18147;
const base = `http://127.0.0.1:${PORT}`;
const sign = sub => {
  const body = Buffer.from(JSON.stringify({ sub, exp: Date.now() + DAY })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', 'test-secret').update(body).digest('base64url');
};
async function j(pathname, user, body) {
  const r = await fetch(base + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sign(user) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'noteflow-admin-premium-'));
  fs.copyFileSync(path.join(__dirname, '..', 'server.js'), path.join(tmp, 'server.js'));
  const srv = spawn('node', ['server.js'], {
    cwd: tmp,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', GOOGLE_CLIENT_ID: '', JWT_SECRET: 'test-secret', ADMIN_EMAILS: 'admin@test' },
  });
  try {
    for (let i = 0; i < 60; i++) {
      try { const h = await fetch(base + '/api/health').then(r => r.json()); if (h.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(tmp, 'data', 'noteflow.db'));
    const ins = db.prepare('INSERT INTO users(id,google_sub,email,name,picture,role,suspended,created_at) VALUES(?,?,?,?,?,?,0,?)');
    ins.run('admin1', 'ga', 'admin@test', 'Admin', '', 'admin', Date.now());
    ins.run('manual1', 'gm', 'manual@test', 'Manual', '', 'user', Date.now());
    ins.run('google1', 'gg', 'google@test', 'Google Buyer', '', 'user', Date.now());
    ins.run('free1', 'gf', 'free@test', 'Free', '', 'user', Date.now());
    // simulated paid Google Play subscription (no real purchase)
    db.prepare('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('sub-g', 'google1', 'premium', 'active', 'google_play', 'hash', Date.now() - DAY, Date.now() + 30 * DAY, Date.now());
    db.close();

    const users = async () => (await j('/api/admin/users', 'admin1')).body.users;
    const find = async id => (await users()).find(u => u.id === id);

    // free user is granted manually
    let r = await j('/api/admin/grant-premium', 'admin1', { userId: 'free1', days: 30 });
    assert.strictEqual(r.status, 200);
    let u = await find('free1');
    assert.strictEqual(u.premium, true); assert.strictEqual(u.premiumSource, 'admin');
    console.log('free user granted manually ok');

    // manual grant then revoked -> back to free
    r = await j('/api/admin/grant-premium', 'admin1', { userId: 'manual1', days: 30 });
    assert.strictEqual(r.status, 200);
    u = await find('manual1');
    assert.strictEqual(u.premium, true); assert.strictEqual(u.premiumSource, 'admin');
    r = await j('/api/admin/revoke-premium', 'admin1', { userId: 'manual1' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.premium, false);
    u = await find('manual1');
    assert.strictEqual(u.premium, false, 'revoked manual grant returns to free');
    assert.strictEqual(u.premiumSource, '');
    console.log('manual grant revoked -> free ok');

    // Google subscription: source shown, revoke refused by API, stays premium
    u = await find('google1');
    assert.strictEqual(u.premium, true); assert.strictEqual(u.premiumSource, 'google_play');
    assert.ok(u.premiumGoogleUntil > Date.now());
    r = await j('/api/admin/revoke-premium', 'admin1', { userId: 'google1' });
    assert.strictEqual(r.status, 403, 'admin cannot cancel a Google subscription');
    assert.ok(r.body.error.includes('Google Play'));
    u = await find('google1');
    assert.strictEqual(u.premium, true, 'Google subscription untouched');
    assert.strictEqual(u.premiumSource, 'google_play');
    console.log('google subscription cannot be revoked from admin ok');

    // both sources: revoking manual leaves Google premium intact
    r = await j('/api/admin/grant-premium', 'admin1', { userId: 'google1', days: 10 });
    assert.strictEqual(r.status, 200);
    r = await j('/api/admin/revoke-premium', 'admin1', { userId: 'google1' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.premium, true);
    assert.strictEqual(r.body.premiumSource, 'google_play');
    u = await find('google1');
    assert.strictEqual(u.premium, true); assert.strictEqual(u.premiumSource, 'google_play');
    console.log('revoking manual grant leaves google premium ok');

    // non-admin cannot use the endpoint at all
    r = await j('/api/admin/revoke-premium', 'free1', { userId: 'free1' });
    assert.strictEqual(r.status, 403);
    console.log('non-admin blocked ok');
    console.log('ALL ADMIN PREMIUM TESTS PASSED');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
