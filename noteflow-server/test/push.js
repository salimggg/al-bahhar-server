'use strict';
/* Push/announcement tests without Firebase config: device token register,
   announce reports push not configured, delete hides announcement,
   non-admin blocked. Test users only, cleaned up. */
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const PORT = 18097, base = `http://127.0.0.1:${PORT}`;
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const suf = Date.now().toString(36);
const admin = { id: 'push-admin-' + suf, email: `push-admin-${suf}@example.test` };
const user = { id: 'push-user-' + suf, email: `push-user-${suf}@example.test` };
async function j(p, opts = {}) {
  const r = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function seed() {
  const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'noteflow.db'));
  const now = Date.now();
  for (const [u, role] of [[admin, 'admin'], [user, 'user']]) {
    db.prepare('INSERT INTO users(id,google_sub,email,name,picture,role,suspended,created_at) VALUES(?,?,?,?,?,?,0,?)')
      .run(u.id, 'sub-' + u.id, u.email, 'Push Test', '', role, now);
    db.prepare('INSERT INTO auth_codes(code_hash,user_id,expires_at,used,created_at) VALUES(?,?,?,?,?)')
      .run(sha256('code-' + u.id), u.id, now + 5 * 60 * 1000, 0, now);
  }
  db.close();
}
function cleanup(annId) {
  try {
    const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'noteflow.db'));
    db.prepare('DELETE FROM device_tokens WHERE user_id IN (?,?)').run(admin.id, user.id);
    if (annId) db.prepare('DELETE FROM announcements WHERE id=?').run(annId);
    db.prepare('DELETE FROM auth_codes WHERE user_id IN (?,?)').run(admin.id, user.id);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(admin.id, user.id);
    db.close();
  } catch {}
}
(async () => {
  seed();
  const srv = spawn('node', ['server.js'], { cwd: __dirname + '/..',
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', GOOGLE_CLIENT_ID: 'push-test',
      JWT_SECRET: 'push-test-secret', FIREBASE_SERVICE_ACCOUNT_JSON: '',
      FIREBASE_API_KEY: '', FIREBASE_APP_ID: '', FIREBASE_PROJECT_ID: '', FIREBASE_SENDER_ID: '' } });
  let annId = '';
  try {
    for (let i = 0; i < 50; i++) { try { const h = await j('/api/health'); if (h.body.ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
    const login = async u => (await j('/api/auth/exchange', { method: 'POST', body: JSON.stringify({ code: 'code-' + u.id }) })).body.token;
    const at = await login(admin), ut = await login(user);
    assert(at && ut, 'login tokens');
    const cfg = await j('/api/app-config');
    assert.strictEqual(cfg.body.firebase, null); assert.strictEqual(cfg.body.pushConfigured, false);
    console.log('no firebase config -> push off, in-app only ok');
    const reg = await j('/api/push/register', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ut }, body: JSON.stringify({ token: 'test-device-token-' + suf, platform: 'android' }) });
    assert.strictEqual(reg.status, 200); assert.strictEqual(reg.body.pushConfigured, false);
    console.log('device token register ok');
    const noauth = await j('/api/push/register', { method: 'POST', body: JSON.stringify({ token: 'x' }) });
    assert.strictEqual(noauth.status, 401); console.log('register requires auth ok');
    const ann = await j('/api/admin/announce', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + at }, body: JSON.stringify({ title: 'اختبار', body: 'نص' }) });
    assert.strictEqual(ann.status, 200); annId = ann.body.id;
    assert.strictEqual(ann.body.push.configured, false);
    console.log('announce without firebase reports not configured ok');
    let list = (await j('/api/announcements')).body.announcements;
    assert(list.some(a => a.id === annId)); console.log('announcement visible in-app ok');
    const blocked = await j('/api/admin/announce-delete', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ut }, body: JSON.stringify({ id: annId }) });
    assert.strictEqual(blocked.status, 403); console.log('non-admin cannot delete ok');
    const del = await j('/api/admin/announce-delete', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + at }, body: JSON.stringify({ id: annId }) });
    assert.strictEqual(del.status, 200); assert.strictEqual(del.body.deleted, true);
    list = (await j('/api/announcements')).body.announcements;
    assert(!list.some(a => a.id === annId)); console.log('deleted announcement hidden from users ok');
    console.log('ALL PUSH TESTS PASSED');
  } finally { srv.kill(); cleanup(annId); }
})().catch(e => { console.error(e); process.exit(1); });
