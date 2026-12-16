'use strict';
/* Web/PWA edition tests: static shell, traversal guard, same-origin
   auth return, and two-account sync isolation through the exact API
   the web page uses. Test users are created directly in the local
   sqlite DB with one-time codes (no Google, no real user data) and
   removed afterwards. */
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 18098;
const base = `http://127.0.0.1:${PORT}`;
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const suffix = Date.now().toString(36);
const userA = { id: 'webtest-a-' + suffix, email: `webtest-a-${suffix}@example.test` };
const userB = { id: 'webtest-b-' + suffix, email: `webtest-b-${suffix}@example.test` };
const codeA = 'webtest-code-a-' + suffix, codeB = 'webtest-code-b-' + suffix;

async function j(p, opts = {}) {
  const r = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function seed() {
  const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'noteflow.db'));
  const now = Date.now();
  for (const [u, code, premium] of [[userA, codeA, 1], [userB, codeB, 0]]) {
    db.prepare('INSERT INTO users(id,google_sub,email,name,picture,role,suspended,created_at) VALUES(?,?,?,?,?,?,0,?)')
      .run(u.id, 'sub-' + u.id, u.email, 'Web Test', '', 'user', now);
    db.prepare('INSERT INTO auth_codes(code_hash,user_id,expires_at,used,created_at) VALUES(?,?,?,0,?)')
      .run(sha256(code), u.id, now + 5 * 60 * 1000, now);
    if (premium) db.prepare('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('sub-' + u.id, u.id, 'premium', 'active', 'admin', '', now, now + 30 * 864e5, now);
  }
  db.close();
}
function cleanup() {
  try {
    const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'noteflow.db'));
    for (const u of [userA, userB]) {
      db.prepare('DELETE FROM notes WHERE user_id=?').run(u.id);
      db.prepare('DELETE FROM subscriptions WHERE user_id=?').run(u.id);
      db.prepare('DELETE FROM auth_codes WHERE user_id=?').run(u.id);
      db.prepare('DELETE FROM users WHERE id=?').run(u.id);
    }
    db.close();
  } catch {}
}

(async () => {
  seed();
  const srv = spawn('node', ['server.js'], {
    cwd: __dirname + '/..',
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', GOOGLE_CLIENT_ID: 'web-test-client', JWT_SECRET: 'web-test-secret' },
  });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await j('/api/health'); if (h.body.ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }

    const page = await fetch(base + '/app/');
    assert.strictEqual(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.strictEqual(page.headers.get('cache-control'), 'no-cache');
    const html = await page.text();
    for (const needle of ['apple-mobile-web-app-capable', 'manifest.webmanifest', 'apple-touch-icon.png',
      '__NF_WEB', 'إضافة إلى الشاشة الرئيسية', 'location.origin', 'NoteFlow Web'])
      assert.ok(html.includes(needle), 'web page missing: ' + needle);
    console.log('web shell + iPhone meta ok');

    const man = await (await fetch(base + '/app/manifest.webmanifest')).json();
    assert.strictEqual(man.start_url, '/app/'); assert.strictEqual(man.display, 'standalone');
    assert.ok(man.icons.some(i => i.sizes === '512x512'));
    const sw = await (await fetch(base + '/app/sw.js')).text();
    assert.ok(sw.includes("startsWith('/app/')") && sw.includes('never /api/'), 'sw must skip API');
    for (const asset of ['/app/icon-192.png', '/app/icon-512.png', '/app/apple-touch-icon.png',
      '/app/logo.jpg', '/app/fonts/kufi-bold.woff2', '/app/stickers/pack1/tray.png', '/app/tessdata/ara.traineddata']) {
      const r = await fetch(base + asset); assert.strictEqual(r.status, 200, asset);
    }
    console.log('manifest + service worker + icons/fonts/stickers/ocr-data ok');

    for (const evil of ['/app/../server.js', '/app/%2e%2e/server.js', '/app/..%2fserver.js', '/app/nope.exe']) {
      const r = await fetch(base + evil);
      assert.notStrictEqual(r.status, 200, 'traversal must not serve: ' + evil);
    }
    console.log('path traversal guard ok');

    const authWeb = await (await fetch(base + '/auth/google?return=web&state=abcdefghijklmnop1234')).text();
    assert.ok(authWeb.includes('"/app/?code="'), 'web auth must return to /app/');
    const authEvil = await (await fetch(base + '/auth/google?return=https://evil.example/&state=abcdefghijklmnop1234')).text();
    assert.ok(!authEvil.includes('evil.example'), 'open redirect must not be honoured');
    assert.ok(authEvil.includes('noteflow://auth?code='), 'non-web return keeps Android deep link');
    console.log('auth return same-origin only ok');

    // Two accounts through the exact exchange + sync API the page uses.
    const exA = await j('/api/auth/exchange', { method: 'POST', body: JSON.stringify({ code: codeA }) });
    assert.strictEqual(exA.status, 200); assert.ok(exA.body.token);
    assert.strictEqual(exA.body.user.email, userA.email);
    assert.strictEqual(exA.body.user.premium, true, 'existing Premium shows on web');
    const reuse = await j('/api/auth/exchange', { method: 'POST', body: JSON.stringify({ code: codeA }) });
    assert.strictEqual(reuse.status, 401, 'one-time code cannot be reused');
    const exB = await j('/api/auth/exchange', { method: 'POST', body: JSON.stringify({ code: codeB }) });
    assert.strictEqual(exB.status, 200); assert.strictEqual(exB.body.user.premium, false);

    const note = { id: 'webtest-note-' + suffix, title: 'Web sync test', body: '<p>hello</p>', folder: '', tags: '',
      pinned: 0, favorite: 0, archived: 0, locked: 0, deleted_at: 0, created_at: Date.now(), updated_at: Date.now() };
    const syncA = await j('/api/notes/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + exA.body.token },
      body: JSON.stringify({ notes: [note], purged: [] }) });
    assert.strictEqual(syncA.status, 200);
    assert.ok(syncA.body.notes.some(n => n.id === note.id), 'note synced for A');
    const notesB = await j('/api/notes', { headers: { Authorization: 'Bearer ' + exB.body.token } });
    assert.ok(!notesB.body.notes.some(n => n.id === note.id), 'B must never see A notes');
    const notesA = await j('/api/notes', { headers: { Authorization: 'Bearer ' + exA.body.token } });
    assert.ok(notesA.body.notes.some(n => n.id === note.id), 'A note returns on re-login sync');
    console.log('two-account sync isolation + premium state ok');

    const privacy = await fetch(base + '/privacy'); assert.strictEqual(privacy.status, 200);
    const root = await (await fetch(base + '/')).text();
    assert.ok(root.includes('/app/'), 'root links the web app');
    console.log('privacy + root ok');
    console.log('ALL WEB TESTS PASSED');
  } finally { srv.kill(); cleanup(); }
})().catch(e => { console.error(e); cleanup(); process.exit(1); });
