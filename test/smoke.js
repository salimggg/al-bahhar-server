'use strict';
/* اختبار دخان + حمل: يشغّل الخادم على منفذ مؤقت بقاعدة مؤقتة */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18099;
const BASE = 'http://127.0.0.1:' + PORT;
const dbFile = path.join(os.tmpdir(), 'sailor-test-' + Date.now() + '.db');
const outboxFile = path.join(os.tmpdir(), 'sailor-outbox-' + Date.now() + '.jsonl');
function lastCodeFor(email) {
  const lines = fs.readFileSync(outboxFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const mine = lines.filter(m => m.to === email);
  const m = mine[mine.length - 1];
  return m && (m.text.match(/\b(\d{6})\b/) || [])[1];
}
async function registerVerified(name, email, password) {
  const r = await call('POST', '/api/auth/register', { name, email, password });
  if (!(r.status === 201 && r.j.needsVerification && r.j.mailSent)) return r;
  const code = lastCodeFor(email);
  const v = await call('POST', '/api/auth/verify', { email, code });
  return { status: v.status, j: v.j, reg: r };
}

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
function assert(cond, label) {
  if (!cond) throw new Error('FAIL: ' + label);
  console.log('✓', label);
}

(async () => {
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: dbFile, ADMIN_EMAIL: 'admin@test.local', JWT_SECRET: 'test-secret', MAIL_FROM: 'Al Bahhar <no-reply@test.local>', MAIL_OUTBOX_FILE: outboxFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { const h = await call('GET', '/api/health'); if (h.j.ok) break; } catch (e) {}
      await new Promise(r => setTimeout(r, 200));
    }
    const health = await call('GET', '/api/health');
    assert(health.j.ok && health.j.db === 'sqlite', 'health');

    const adminReg = await call('POST', '/api/auth/register', { name: 'المدير', email: 'admin@test.local', password: 'admin123' });
    assert(adminReg.status === 201 && adminReg.j.needsVerification && adminReg.j.mailSent && !adminReg.j.token,
      'register sends confirmation email, no token before verify');
    assert(!!lastCodeFor('admin@test.local'), 'confirmation email in outbox with 6-digit code');
    const badCode = await call('POST', '/api/auth/verify', { email: 'admin@test.local', code: '000000' === lastCodeFor('admin@test.local') ? '111111' : '000000' });
    assert(badCode.status === 400, 'wrong verification code rejected');
    const earlyLogin = await call('POST', '/api/auth/login', { email: 'admin@test.local', password: 'admin123' });
    assert(earlyLogin.status === 403 && earlyLogin.j.needsVerification, 'login blocked until email confirmed');
    const admin = await call('POST', '/api/auth/verify', { email: 'admin@test.local', code: lastCodeFor('admin@test.local') });
    assert(admin.status === 200 && admin.j.token && admin.j.user.admin === true && admin.j.user.emailVerified,
      'verify code -> token + admin flag');
    const dup = await call('POST', '/api/auth/register', { email: 'admin@test.local', password: 'x1234' });
    assert(dup.status === 409, 'duplicate email rejected');
    const bad = await call('POST', '/api/auth/login', { email: 'admin@test.local', password: 'wrong' });
    assert(bad.status === 401, 'wrong password rejected');

    const user = await registerVerified('بحّار', 'user@test.local', 'user123');
    assert(user.status === 200 && user.j.user.admin === false && user.j.user.emailVerified, 'user register + email verified');
    const login = await call('POST', '/api/auth/login', { email: 'user@test.local', password: 'user123' });
    assert(login.status === 200 && login.j.token, 'user login');
    const tok = login.j.token, atok = admin.j.token;

    const msg = await call('POST', '/api/messages', { body: 'سلام يا بحّارة' }, tok);
    assert(msg.status === 201, 'post message');
    const msgs = await call('GET', '/api/messages', null, tok);
    assert(msgs.j.messages.length === 1 && msgs.j.messages[0].body.includes('سلام'), 'shared chat read');
    const noAuth = await call('GET', '/api/messages');
    assert(noAuth.status === 401, 'chat requires auth');

    const c = await call('POST', '/api/catches', { type: 'كنعد', weight: 5.5, count: 2, place: 'صور' }, tok);
    assert(c.status === 201, 'add catch');
    const catches = await call('GET', '/api/catches', null, tok);
    assert(catches.j.catches.length === 1, 'list catches');
    const pub = await call('GET', '/api/catches/public', null, atok);
    assert(pub.j.catches.length === 1 && pub.j.catches[0].name === 'بحّار' && pub.j.catches[0].type === 'كنعد',
      'public catch sharing: other user sees the catch');

    const sp = await call('POST', '/api/spots', { name: 'شعاب', lat: 23.6, lon: 58.6 }, tok);
    assert(sp.status === 201, 'add spot');
    await call('PUT', '/api/favorites', { favorites: ['مسقط', 'صور'] }, tok);
    const favs = await call('GET', '/api/favorites', null, tok);
    assert(favs.j.favorites.length === 2, 'favorites sync');

    const annForbidden = await call('PUT', '/api/announcement', { announcement: 'x' }, tok);
    assert(annForbidden.status === 403, 'announcement admin-only');
    await call('PUT', '/api/announcement', { announcement: 'أهلاً بالبحّارة' }, atok);
    const ann = await call('GET', '/api/announcement');
    assert(ann.j.announcement.includes('أهلاً'), 'announcement published');

    const stats = await call('GET', '/api/admin/stats', null, atok);
    assert(stats.j.users === 2 && stats.j.messages === 1, 'admin stats');
    const users = await call('GET', '/api/admin/users', null, atok);
    assert(users.j.users.length === 2, 'admin users list');

    /* استعادة كلمة المرور بالإيميل */
    const forgotUnknown = await call('POST', '/api/auth/forgot-password', { email: 'nobody@test.local' });
    assert(forgotUnknown.status === 200 && forgotUnknown.j.ok, 'forgot-password generic reply for unknown email');
    const forgot = await call('POST', '/api/auth/forgot-password', { email: 'user@test.local' });
    assert(forgot.status === 200 && forgot.j.ok, 'forgot-password accepted');
    const resetCode = lastCodeFor('user@test.local');
    assert(!!resetCode, 'password reset email in outbox with 6-digit code');
    const badReset = await call('POST', '/api/auth/reset-password',
      { email: 'user@test.local', code: resetCode === '000000' ? '111111' : '000000', password: 'newpass123' });
    assert(badReset.status === 400, 'wrong reset code rejected');
    const reset = await call('POST', '/api/auth/reset-password',
      { email: 'user@test.local', code: resetCode, password: 'newpass123' });
    assert(reset.status === 200 && reset.j.token && reset.j.user.email === 'user@test.local',
      'reset code -> password changed + token');
    const reuse = await call('POST', '/api/auth/reset-password',
      { email: 'user@test.local', code: resetCode, password: 'another123' });
    assert(reuse.status === 400, 'reset code cannot be reused');
    const oldPassLogin = await call('POST', '/api/auth/login', { email: 'user@test.local', password: 'user123' });
    assert(oldPassLogin.status === 401, 'old password no longer works after reset');
    const newPassLogin = await call('POST', '/api/auth/login', { email: 'user@test.local', password: 'newpass123' });
    assert(newPassLogin.status === 200 && newPassLogin.j.token, 'login with new password after reset');
    const oldTokenUse = await call('GET', '/api/messages', null, tok);
    assert(oldTokenUse.status === 401, 'old sessions invalidated after password reset');

    /* حمل: 200 مستخدم يسجلون ويكتبون بالتوازي */
    const t0 = Date.now();
    const N = 200;
    const results = await Promise.all(Array.from({ length: N }, async (_, i) => {
      const r = await registerVerified('مستخدم ' + i, 'load' + i + '@test.local', 'pass1234');
      if (r.status !== 200 || !r.j.token) return false;
      const m = await call('POST', '/api/messages', { body: 'رسالة حمل ' + i }, r.j.token);
      return m.status === 201;
    }));
    const okCount = results.filter(Boolean).length;
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    assert(okCount === N, 'load: ' + N + ' users registered + posted in ' + secs + 's');
    const stats2 = await call('GET', '/api/admin/stats', null, atok);
    assert(stats2.j.users === N + 2 && stats2.j.messages === N + 1, 'load persisted: ' + stats2.j.users + ' users, ' + stats2.j.messages + ' messages');
    const page = await call('GET', '/api/messages?limit=100', null, atok);
    assert(page.j.messages.length === 100, 'pagination caps at 100');

    console.log('\nALL TESTS PASSED');
  } finally {
    srv.kill();
    try { fs.unlinkSync(dbFile); fs.unlinkSync(outboxFile); } catch (e) {}
  }
})().catch(e => { console.error(e); process.exit(1); });
