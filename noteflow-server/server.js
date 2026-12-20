'use strict';
/**
 * NoteFlow server — one place for users, notes, subscriptions, admin.
 * Production DB: Neon PostgreSQL via DATABASE_URL (postgresql://...).
 * Local dev fallback: node:sqlite file (data/noteflow.db) — dev only.
 * Google login: client sends Google ID token; server verifies it with Google
 *   and checks audience == GOOGLE_CLIENT_ID. No passwords stored.
 * Subscription: Google Play product "noteflow_premium_monthly" ($1.50/month).
 *   Purchase verification needs a Play service account (env below); without it
 *   the endpoint returns 503 — premium is NEVER activated without verified payment.
 *   Admins may grant premium manually from the admin API (testing/support).
 *
 * Env: PORT, DATABASE_URL, GOOGLE_CLIENT_ID, JWT_SECRET, ADMIN_EMAILS (comma list),
 *      GOOGLE_PLAY_PACKAGE, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (for purchase verify),
 *      FREE_NOTE_LIMIT (default 50), PREMIUM_PRICE_USD (default 1.5),
 *      FIREBASE_SERVICE_ACCOUNT_JSON (FCM push send; secret, Render only),
 *      FIREBASE_API_KEY / FIREBASE_APP_ID / FIREBASE_PROJECT_ID /
 *      FIREBASE_SENDER_ID (public client config served via /api/app-config),
 *      PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_PLAN_ID,
 *      PAYPAL_WEBHOOK_ID, PAYPAL_ENV=sandbox|live, PAYPAL_PRICE_USD (default 1.5)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'); // set JWT_SECRET in production so sessions survive restarts
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase().replace(/@gamil\.com$/, '@gmail.com')).filter(Boolean);
const FREE_LIMIT = parseInt(process.env.FREE_NOTE_LIMIT || '50', 10);
const PRICE = parseFloat(process.env.PREMIUM_PRICE_USD || '1.5');
const PLAY_PACKAGE = process.env.GOOGLE_PLAY_PACKAGE || 'com.salimgggg.noteflow';
const PLAY_BASE_PLAN = 'monthly';
const PLAY_PRODUCT = 'noteflow_premium_monthly';
const PAYPAL_PRICE = parseFloat(process.env.PAYPAL_PRICE_USD || '1.5');
const PAYPAL_API_BASE = (process.env.PAYPAL_API_BASE || (process.env.PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com')).replace(/\/$/, '');
const paypalConfigured = () => !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET && process.env.PAYPAL_PLAN_ID);

/* ---------------- DB layer (pg / sqlite, same SQL subset) ---------------- */
class DB {
  constructor() {
    this.kind = 'sqlite'; this.pg = null; this.warning = '';
    const url = process.env.DATABASE_URL || '';
    if (/^postgres(ql)?:\/\/.+@.+\/.+/.test(url)) {
      try {
        const { Pool } = require('pg');
        this.pg = new Pool({ connectionString: url, ssl: /neon\.tech|render\.com/.test(url) ? { rejectUnauthorized: false } : undefined, max: 10 });
        this.pg.on('error', e => console.error('pg pool error', e.message));
        this.kind = 'postgresql';
      } catch (e) { this.warning = 'pg module missing: npm install'; }
    } else if (url) this.warning = 'DATABASE_URL غير صالح: الصق رابط Neon الكامل';
    if (!this.pg) {
      const { DatabaseSync } = require('node:sqlite');
      fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
      this.sqlite = new DatabaseSync(path.join(__dirname, 'data', 'noteflow.db'));
      this.sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    }
  }
  // sql uses ? placeholders; converted to $n for pg
  async q(sql, params = []) {
    if (this.pg) {
      let i = 0; const text = sql.replace(/\?/g, () => '$' + (++i));
      const r = await this.pg.query(text, params);
      return r.rows;
    }
    const stmt = this.sqlite.prepare(sql);
    if (/^\s*(select|pragma)/i.test(sql)) return stmt.all(...params);
    const info = stmt.run(...params);
    return [{ changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) }];
  }
  async init() {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, google_sub TEXT UNIQUE, email TEXT UNIQUE, name TEXT, picture TEXT, role TEXT DEFAULT 'user', suspended BIGINT DEFAULT 0, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, user_id TEXT, title TEXT, body TEXT, folder TEXT, tags TEXT, pinned BIGINT DEFAULT 0, favorite BIGINT DEFAULT 0, archived BIGINT DEFAULT 0, locked BIGINT DEFAULT 0, deleted_at BIGINT DEFAULT 0, created_at BIGINT, updated_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, user_id TEXT, plan TEXT, status TEXT, source TEXT, purchase_token TEXT, started_at BIGINT, expires_at BIGINT, updated_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, user_id TEXT, amount REAL, currency TEXT, source TEXT, status TEXT, ref TEXT, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS support(id TEXT PRIMARY KEY, user_id TEXT, email TEXT, message TEXT, status TEXT DEFAULT 'open', created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS announcements(id TEXT PRIMARY KEY, title TEXT, body TEXT, active BIGINT DEFAULT 1, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS pending_grants(email TEXT PRIMARY KEY, days BIGINT, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS backups(id TEXT PRIMARY KEY, user_id TEXT, note_count BIGINT DEFAULT 0, data TEXT, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS purged_notes(id TEXT, user_id TEXT, purged_at BIGINT, PRIMARY KEY(id, user_id))`,
      `CREATE TABLE IF NOT EXISTS auth_codes(code_hash TEXT PRIMARY KEY, user_id TEXT, expires_at BIGINT, used BIGINT DEFAULT 0, created_at BIGINT)`,
      `CREATE TABLE IF NOT EXISTS device_tokens(token TEXT PRIMARY KEY, user_id TEXT, platform TEXT, updated_at BIGINT)`, 
    ];
    for (const s of stmts) await this.q(s);
    // migration: locked notes (premium) on pre-existing databases
    try { await this.q(this.pg
      ? 'ALTER TABLE notes ADD COLUMN IF NOT EXISTS locked BIGINT DEFAULT 0'
      : 'ALTER TABLE notes ADD COLUMN locked BIGINT DEFAULT 0'); } catch (e) { /* column exists */ }
    // migration: deferred account deletion (30-day restore window, 3.29)
    try { await this.q(this.pg
      ? 'ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at BIGINT DEFAULT 0'
      : 'ALTER TABLE users ADD COLUMN deleted_at BIGINT DEFAULT 0'); } catch (e) { /* column exists */ }
    if (this.pg) { try { await this.q('SELECT 1'); } catch (e) { this.warning = 'تعذر الاتصال بـNeon: ' + e.message; } }
  }
}
const db = new DB();
const ANIMATIONS = ['wheel', 'pulse', 'slide', 'spin', 'off']; // admin-chosen app animation
const uid = () => crypto.randomUUID();
const now = () => Date.now();

/* ---------------- auth tokens (HMAC) ---------------- */
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > now() ? p : null; } catch { return null; }
}
async function userFromReq(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const p = verify(t); if (!p) return null;
  const rows = await db.q('SELECT * FROM users WHERE id=?', [p.sub]);
  return rows[0] || null;
}
const isAdmin = u => u && (u.role === 'admin' || ADMIN_EMAILS.includes((u.email || '').toLowerCase()));

async function premiumUntil(userId) {
  const rows = await db.q("SELECT MAX(expires_at) AS e FROM subscriptions WHERE user_id=? AND status='active'", [userId]);
  return rows[0] && rows[0].e ? Number(rows[0].e) : 0;
}
/* Premium source matters (3.47, Salem's rule): a manual admin grant may be
   revoked by the admin, but a paid Google Play subscription may NEVER be
   cancelled from the admin side — only by the user in Google Play, or by
   expiring. premiumSource reports 'google_play' whenever a Google
   subscription is active, even if a manual grant also exists. */
async function premiumInfo(userId) {
  const rows = await db.q("SELECT source, MAX(expires_at) AS e FROM subscriptions WHERE user_id=? AND status='active' GROUP BY source", [userId]);
  let googleUntil = 0, adminUntil = 0, paypalUntil = 0;
  for (const r of rows) {
    if (r.source === 'google_play') googleUntil = Math.max(googleUntil, Number(r.e) || 0);
    else if (r.source === 'admin') adminUntil = Math.max(adminUntil, Number(r.e) || 0);
    else if (r.source === 'paypal') paypalUntil = Math.max(paypalUntil, Number(r.e) || 0);
  }
  const t = now();
  return { googleUntil, adminUntil, paypalUntil,
    source: googleUntil > t ? 'google_play' : (paypalUntil > t ? 'paypal' : (adminUntil > t ? 'admin' : '')) };
}
async function publicUser(u) {
  const exp = await premiumUntil(u.id);
  const pinfo = await premiumInfo(u.id);
  const cnt = await db.q('SELECT COUNT(*) AS c FROM notes WHERE user_id=? AND deleted_at=0', [u.id]);
  return { id: u.id, email: u.email, name: u.name, picture: u.picture, role: isAdmin(u) ? 'admin' : 'user',
    premium: exp > now(), premiumExpiresAt: exp,
    premiumSource: pinfo.source, premiumGoogleUntil: pinfo.googleUntil, premiumAdminUntil: pinfo.adminUntil, premiumPaypalUntil: pinfo.paypalUntil, deletedAt: Number(u.deleted_at) || 0, restoreUntil: Number(u.deleted_at) ? Number(u.deleted_at) + DELETE_GRACE_MS : 0, noteCount: Number(cnt[0].c), freeLimit: FREE_LIMIT, priceUsd: PRICE };
}

/* ---- deferred account deletion: 30 days to restore by signing in,
        then everything is purged and the email registers as new ---- */
const DELETE_GRACE_MS = 30 * 24 * 3600 * 1000;
async function purgeUserData(userId) {
  for (const t of ['notes', 'subscriptions', 'payments', 'support', 'backups', 'purged_notes', 'auth_codes'])
    await db.q(`DELETE FROM ${t} WHERE user_id=?`, [userId]);
  await db.q('DELETE FROM users WHERE id=?', [userId]);
}
async function purgeExpiredDeletedAccounts() {
  try {
    const rows = await db.q('SELECT id FROM users WHERE deleted_at>0 AND deleted_at<?', [now() - DELETE_GRACE_MS]);
    for (const r of rows) await purgeUserData(r.id);
    return rows.length;
  } catch (e) { return 0; }
}
/* On sign-in: within grace -> restore; past grace -> purge (caller then
   treats the person as a brand-new registration). */
async function handleDeletedOnLogin(u) {
  if (!u || !Number(u.deleted_at)) return 'ok';
  if (Number(u.deleted_at) > now() - DELETE_GRACE_MS) {
    await db.q('UPDATE users SET deleted_at=0 WHERE id=?', [u.id]);
    u.deleted_at = 0;
    return 'restored';
  }
  await purgeUserData(u.id);
  return 'purged';
}


/* ---------------- FCM push (admin announcements, app closed) ----------------
   Works only when FIREBASE_SERVICE_ACCOUNT_JSON is set in Render.
   Without it, announcements still show in-app + 15-min polling. */
function firebaseServiceAccount() {
  try {
    let raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
    if (!raw) { try { raw = fs.readFileSync('/etc/secrets/firebase-service-account.json', 'utf8'); } catch { return null; } }
    if (!raw) return null;
    const sa = JSON.parse(raw);
    return sa && sa.client_email && sa.private_key && sa.project_id ? sa : null;
  } catch { return null; }
}
function firebasePublicConfig() {
  const c = {
    apiKey: process.env.FIREBASE_API_KEY || '',
    appId: process.env.FIREBASE_APP_ID || '',
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    senderId: process.env.FIREBASE_SENDER_ID || '',
  };
  return c.apiKey && c.appId && c.projectId && c.senderId ? c : null;
}
let fcmTokenCache = { token: '', exp: 0 };
async function fcmAccessToken(sa) {
  if (fcmTokenCache.token && fcmTokenCache.exp > now() + 60000) return fcmTokenCache.token;
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(now() / 1000);
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned)
    .sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + sig }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('FCM auth failed');
  fcmTokenCache = { token: d.access_token, exp: now() + (d.expires_in || 3600) * 1000 };
  return d.access_token;
}
/** Send one announcement to device tokens. Re-checks the announcement is
 *  still active before each batch, so deleting it stops later sends.
 *  A notification already delivered to a phone cannot be recalled. */
async function sendPush(ann, tokens) {
  const sa = firebaseServiceAccount();
  if (!sa) return { configured: false, sent: 0, failed: 0, devices: tokens.length };
  let access;
  try { access = await fcmAccessToken(sa); }
  catch { return { configured: true, sent: 0, failed: tokens.length, devices: tokens.length, error: 'auth' }; }
  let sent = 0, failed = 0;
  for (let i = 0; i < tokens.length; i += 20) {
    if (ann.id) {
      const rows = await db.q('SELECT active FROM announcements WHERE id=?', [ann.id]);
      if (!rows[0] || !Number(rows[0].active)) break; /* deleted: stop sending */
    }
    await Promise.all(tokens.slice(i, i + 20).map(async token => {
      try {
        const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
          body: JSON.stringify({ message: {
            token,
            data: { announcementId: String(ann.id || ''), title: ann.title, body: ann.body },
            android: { priority: 'HIGH' },
          } }) });
        if (r.ok) sent++;
        else {
          failed++;
          const d = await r.json().catch(() => ({}));
          const status = d && d.error && d.error.status;
          if (status === 'UNREGISTERED' || status === 'NOT_FOUND')
            await db.q('DELETE FROM device_tokens WHERE token=?', [token]).catch(() => {});
        }
      } catch { failed++; }
    }));
  }
  return { configured: true, sent, failed, devices: tokens.length };
}
async function sendPushToAll(ann) {
  const rows = await db.q('SELECT token FROM device_tokens');
  return sendPush(ann, rows.map(r => r.token).filter(Boolean));
}


/* ---- PayPal subscriptions (alternative stores only; Play build never calls
        these endpoints). Premium is granted only after PayPal itself reports
        an ACTIVE subscription for our configured plan. Secrets stay in env. */
let paypalTokenCache = { token: '', exp: 0 };
async function paypalAccessToken() {
  if (!paypalConfigured()) return '';
  if (paypalTokenCache.token && paypalTokenCache.exp > now() + 60000) return paypalTokenCache.token;
  const basic = Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_CLIENT_SECRET).toString('base64');
  const r = await fetch(PAYPAL_API_BASE + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('paypal auth ' + r.status);
  paypalTokenCache = { token: d.access_token, exp: now() + Math.max(60, Number(d.expires_in) || 3600) * 1000 };
  return d.access_token;
}
async function paypalApi(method, apiPath, body) {
  const access = await paypalAccessToken();
  const r = await fetch(PAYPAL_API_BASE + apiPath, {
    method,
    headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json', 'PayPal-Request-Id': uid() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('paypal ' + r.status + ' ' + (d.name || '') + ' ' + (d.debug_id || '') + ' ' + ((d.details || []).map(x => [x.field, x.issue].filter(Boolean).join(':')).join(','))); e.status = r.status; e.data = d; throw e; }
  return d;
}
function paypalExpiry(sub) {
  const next = sub && sub.billing_info && sub.billing_info.next_billing_time;
  const t = next ? Date.parse(next) : 0;
  if (t > now()) return t;
  // ACTIVE but no next billing time in response: one monthly cycle from start/last payment.
  const base = Date.parse((sub && sub.billing_info && sub.billing_info.last_payment && sub.billing_info.last_payment.time) || (sub && sub.start_time) || '') || now();
  return base + 32 * 24 * 3600 * 1000;
}
async function savePaypalSubscription(userId, sub) {
  const subId = clean(sub && sub.id, 128);
  if (!subId) throw new Error('paypal subscription id missing');
  if (sub.plan_id && sub.plan_id !== process.env.PAYPAL_PLAN_ID) throw new Error('wrong paypal plan');
  const tokenHash = sha256('paypal:' + subId);
  const existing = await db.q('SELECT * FROM subscriptions WHERE purchase_token=?', [tokenHash]);
  if (existing.length && existing[0].user_id !== userId) { const e = new Error('linked to another account'); e.status = 409; throw e; }
  const active = sub.status === 'ACTIVE';
  const status = active ? 'active' : 'expired';
  const expiry = active ? paypalExpiry(sub) : now();
  const start = Date.parse(sub.start_time || '') || now();
  if (existing.length) {
    await db.q('UPDATE subscriptions SET status=?, expires_at=?, updated_at=? WHERE id=?', [status, expiry, now(), existing[0].id]);
  } else {
    await db.q('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [uid(), userId, 'premium', status, 'paypal', tokenHash, start, expiry, now()]);
  }
  return { entitled: active && expiry > now(), expiry, status: sub.status || '' };
}
async function verifyPaypalWebhook(req, event) {
  if (!process.env.PAYPAL_WEBHOOK_ID) return false;
  const h = req.headers;
  const d = await paypalApi('POST', '/v1/notifications/verify-webhook-signature', {
    auth_algo: h['paypal-auth-algo'] || '', cert_url: h['paypal-cert-url'] || '',
    transmission_id: h['paypal-transmission-id'] || '', transmission_sig: h['paypal-transmission-sig'] || '',
    transmission_time: h['paypal-transmission-time'] || '', webhook_id: process.env.PAYPAL_WEBHOOK_ID,
    webhook_event: event,
  });
  return d.verification_status === 'SUCCESS';
}

/* ---------------- http helpers ---------------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''; req.on('data', c => { data += c; if (data.length > 8 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const clean = (v, max = 500) => String(v == null ? '' : v).slice(0, max);


/* ---- Google login via server page (GSI needs an authorized https origin;
        the Android WebView runs from file://, which Google rejects) ---- */
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');
function authPage(state, web) {
  const esc = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>تسجيل الدخول — NoteFlow</title>
<script src="https://accounts.google.com/gsi/client" async defer></script>
<style>body{margin:0;font-family:system-ui,sans-serif;background:linear-gradient(160deg,#050f2b,#0a2a6b 55%,#1d4ed8);color:#fff;min-height:100vh;display:grid;place-items:center}
.card{background:#fff;color:#0f1a33;border-radius:24px;padding:32px 26px;margin:20px;max-width:380px;width:calc(100% - 40px);text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.35)}
h1{margin:0 0 6px;font-size:30px}.sub{color:#5b6b8c;margin:0 0 24px}
#gbtn{display:flex;justify-content:center;min-height:44px}
#msg{margin-top:18px;color:#5b6b8c;min-height:22px}
#back{display:none;margin-top:14px;background:#0a2a6b;color:#fff;text-decoration:none;padding:14px 20px;border-radius:14px;font-weight:700}</style>
<div class="card"><h1>NoteFlow</h1><p class="sub">التقط • نظّم • أنجز</p>
<p>سجّل دخولك بحساب Google لحفظ ملاحظاتك ومزامنتها.</p>
<div id="gbtn"></div><div id="msg">جارٍ التحميل…</div>
<a id="back" href="#">العودة إلى تطبيق NoteFlow</a></div>
<script>
const STATE=${JSON.stringify(state)};
const msg=document.getElementById('msg');
function fail(t){msg.textContent=t}
window.onload=()=>{
 if(!window.google||!google.accounts){fail('تعذّر تحميل Google. تحقق من الإنترنت ثم حدّث الصفحة.');return}
 google.accounts.id.initialize({client_id:${JSON.stringify(GOOGLE_CLIENT_ID)},callback:async resp=>{
  msg.textContent='جارٍ تسجيل الدخول…';
  try{
   const r=await fetch('/api/auth/google',{method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({idToken:resp.credential,state:STATE,mode:'code'})});
   const d=await r.json().catch(()=>({}));
   if(!r.ok||!d.code)throw new Error(d.error||'تعذّر تسجيل الدخول');
   const deep=${JSON.stringify(web ? '/app/?code=' : 'noteflow://auth?code=')}+encodeURIComponent(d.code)+'&state='+encodeURIComponent(STATE);
   const back=document.getElementById('back');back.href=deep;back.style.display='block';
   msg.textContent='تم تسجيل الدخول ✓ جارٍ العودة إلى التطبيق…';
   location.href=deep;
  }catch(e){fail(e.message||'تعذّر تسجيل الدخول، حاول مرة أخرى.')}
 }});
 google.accounts.id.renderButton(document.getElementById('gbtn'),
   {theme:'outline',size:'large',width:320,text:'continue_with',locale:'ar'});
 msg.textContent='';
};
</script></html>`;
}


/* ---- Google Play purchase verification (Developer API) ----
   Premium is granted ONLY from a subscriptionsv2 response fetched with a
   service-account access token. Without GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
   the endpoint stays closed (503) and nothing is activated. The service
   account JSON lives only in Render env — never in the app or chat.
   Env overrides GOOGLE_PLAY_API_BASE / GOOGLE_PLAY_TOKEN_URL exist so the
   test-suite can point at a local mock; production uses Google defaults. */
let playTokenCache = { token: '', exp: 0 };
function playServiceAccount() {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '';
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw
      : Buffer.from(raw.trim(), 'base64').toString('utf8');
    const sa = JSON.parse(text);
    if (!sa.client_email || !sa.private_key) return null;
    return sa;
  } catch { return null; }
}
async function playAccessToken() {
  if (playTokenCache.token && playTokenCache.exp > now() + 60000)
    return playTokenCache.token;
  const sa = playServiceAccount();
  if (!sa) return '';
  const tokenUrl = process.env.GOOGLE_PLAY_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const iat = Math.floor(now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: tokenUrl, iat, exp: iat + 3600,
  })).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claims);
  const jwt = header + '.' + claims + '.' +
    signer.sign(sa.private_key.replace(/\\n/g, '\n')).toString('base64url');
  const r = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt,
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('play token exchange failed: ' + r.status);
  playTokenCache = { token: d.access_token, exp: now() + (Number(d.expires_in) || 3600) * 1000 };
  return playTokenCache.token;
}
function playApiBase() {
  return (process.env.GOOGLE_PLAY_API_BASE || 'https://androidpublisher.googleapis.com').replace(/\/$/, '');
}
// States in which the user keeps Premium (paid period still running).
// CANCELED = auto-renew off but expiry still in the future.
// Not entitled: ON_HOLD, PAUSED, EXPIRED, PENDING, UNSPECIFIED.
const PLAY_ENTITLED_STATES = new Set([
  'SUBSCRIPTION_STATE_ACTIVE',
  'SUBSCRIPTION_STATE_CANCELED',
  'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
]);
async function verifyPlaySubscription(purchaseToken) {
  const access = await playAccessToken();
  if (!access) return null;
  const url = playApiBase() + '/androidpublisher/v3/applications/'
    + encodeURIComponent(PLAY_PACKAGE) + '/purchases/subscriptionsv2/tokens/'
    + encodeURIComponent(purchaseToken);
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + access } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error('play verify failed: ' + r.status);
    e.status = r.status;
    throw e;
  }
  const items = Array.isArray(d.lineItems) ? d.lineItems : [];
  const item = items.find(i => i.productId === PLAY_PRODUCT);
  if (!item) return { entitled: false, reason: 'wrong-product', state: d.subscriptionState || '' };
  const expiry = Date.parse(item.expiryTime || '') || 0;
  const entitled = PLAY_ENTITLED_STATES.has(d.subscriptionState) && expiry > now();
  return {
    entitled,
    state: d.subscriptionState || '',
    expiry,
    basePlanId: (item.offerDetails && item.offerDetails.basePlanId) || '',
    orderId: item.latestSuccessfulOrderId || d.latestOrderId || '',
    acknowledgementState: d.acknowledgementState || '',
    startTime: Date.parse(d.startTime || '') || now(),
  };
}
async function acknowledgePlaySubscription(purchaseToken) {
  // Backstop acknowledgement via the Developer API (the app also
  // acknowledges after this server grants Premium). Best-effort only.
  try {
    const access = await playAccessToken();
    if (!access) return false;
    const url = playApiBase() + '/androidpublisher/v3/applications/'
      + encodeURIComponent(PLAY_PACKAGE) + '/purchases/subscriptions/'
      + encodeURIComponent(PLAY_PRODUCT) + '/tokens/'
      + encodeURIComponent(purchaseToken) + ':acknowledge';
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: '{}',
    });
    return r.ok;
  } catch { return false; }
}

/* ---- Web/PWA edition (iPhone Safari), served by this same server so
        accounts, notes and sync are the identical backend. Only files
        under public/app with whitelisted extensions are served; the
        shell is network-first via the service worker, API/auth are
        never cached. ---- */
const WEB_DIR = path.join(__dirname, 'public', 'app');
/* The repo carries the web assets as web-assets.tar.gz.b64.partN text
   files (the GitHub connector cannot push binary). Unpack once at boot
   when public/app is absent; a present public/app is never overwritten. */
function ensureWebAssets() {
  try {
    if (fs.existsSync(path.join(WEB_DIR, 'index.html'))) return;
    const parts = fs.readdirSync(__dirname)
      .filter(f => /^web-assets\.tar\.gz\.b64\.part\d+$/.test(f))
      .sort((a, b) => Number(a.split('part')[1]) - Number(b.split('part')[1]));
    if (!parts.length) return;
    const b64 = parts.map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('');
    const tar = require('zlib').gunzipSync(Buffer.from(b64, 'base64'));
    const destRoot = path.join(__dirname, 'public');
    for (let off = 0; off + 512 <= tar.length;) {
      const header = tar.subarray(off, off + 512);
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      if (!name) break;
      const size = parseInt(header.subarray(124, 136).toString('ascii').trim() || '0', 8) || 0;
      const type = String.fromCharCode(header[156] || 48);
      const data = tar.subarray(off + 512, off + 512 + size);
      off += 512 + Math.ceil(size / 512) * 512;
      if (type !== '0' && type !== '\0') continue;
      const dest = path.resolve(destRoot, name);
      if (!dest.startsWith(destRoot + path.sep)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
    console.log('NoteFlow web assets unpacked (' + parts.length + ' parts)');
  } catch (e) { console.error('web assets unpack failed:', e.message); }
}
ensureWebAssets();
const WEB_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.traineddata': 'application/octet-stream',
};
function serveWeb(req, res, p) {
  let rel;
  try { rel = decodeURIComponent(p.slice('/app/'.length)); } catch { return false; }
  if (rel === '' || rel === 'index.html') rel = 'index.html';
  const ext = path.extname(rel).toLowerCase();
  if (!WEB_TYPES[ext]) return false;
  const file = path.resolve(WEB_DIR, rel);
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) return false;
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (!stat.isFile()) return false;
  const shell = rel === 'index.html' || rel === 'sw.js' || rel === 'manifest.webmanifest';
  res.writeHead(200, {
    'Content-Type': WEB_TYPES[ext],
    'Content-Length': stat.size,
    'Cache-Control': shell ? 'no-cache' : 'public, max-age=604800',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

/* ---------------- routes ---------------- */
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 200, { ok: true });

  if (p === '/api/health') {
    const users = await db.q('SELECT COUNT(*) AS c FROM users');
    return send(res, 200, { ok: true, app: 'NoteFlow', version: '1.0', db: db.kind, dbWarning: db.warning || undefined,
      googleLogin: !!GOOGLE_CLIENT_ID, googleClientId: GOOGLE_CLIENT_ID || undefined,
      playVerify: !!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, playPackage: PLAY_PACKAGE, playProduct: PLAY_PRODUCT,
      freeLimit: FREE_LIMIT, priceUsd: PRICE, paypalConfigured: paypalConfigured(), paypalEnv: process.env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox', paypalPriceUsd: PAYPAL_PRICE, users: Number(users[0].c) });
  }
  if (p === '/' ) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NoteFlow — مفكرة ذكية</title><body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 20px;background:linear-gradient(160deg,#050f2b,#0a2a6b 55%,#1d4ed8);color:#fff;min-height:100vh;margin:0;box-sizing:border-box"><img src="/app/icon-192.png" alt="NoteFlow" width="96" height="96" style="border-radius:24px"><h1>NoteFlow</h1><p>التقط • نظّم • أنجز</p><p>مفكرتك الذكية بنفس حسابك وبياناتك على الآيفون والأندرويد.</p><p><a href="/app/" style="display:inline-block;background:#fff;color:#0a2a6b;font-weight:800;text-decoration:none;padding:14px 28px;border-radius:14px">افتح NoteFlow</a></p><p style="opacity:.85">على الآيفون: افتح الرابط في Safari ثم زر المشاركة ← إضافة إلى الشاشة الرئيسية.</p><p><a href="/privacy" style="color:#bfdbfe">سياسة الخصوصية</a></p></body></html>');
  }
  if (p === '/app') { res.writeHead(301, { Location: '/app/' }); return res.end(); }
  if ((p === '/app/' || p.startsWith('/app/')) && (req.method === 'GET' || req.method === 'HEAD')) {
    if (serveWeb(req, res, p)) return;
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>NoteFlow</h2><p>الصفحة غير موجودة. <a href="/app/">افتح التطبيق</a></p></body></html>');
  }


  if (p === '/auth/google' && req.method === 'GET') {
    const state = clean(url.searchParams.get('state') || '', 128);
    if (!GOOGLE_CLIENT_ID || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>NoteFlow</h2><p>رابط تسجيل الدخول غير صالح. افتح التطبيق وحاول مرة أخرى.</p></body></html>');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    // return=web goes back to this origin's /app/ only; any other value
    // keeps the Android deep link. No caller-supplied URL is honoured.
    return res.end(authPage(state, url.searchParams.get('return') === 'web'));
  }

  // Exchange the one-time code from the deep link for the real session.
  if (p === '/api/auth/exchange' && req.method === 'POST') {
    const b = await readBody(req);
    const code = clean(b.code || '', 200);
    if (!code) return send(res, 400, { error: 'رمز الدخول مطلوب' });
    const rows = await db.q('SELECT * FROM auth_codes WHERE code_hash=?', [sha256(code)]);
    const row = rows[0];
    if (!row || Number(row.used) || Number(row.expires_at) < now())
      return send(res, 401, { error: 'انتهى رمز الدخول أو استُخدم. حاول تسجيل الدخول من التطبيق مرة أخرى.' });
    // burn it first: one-time only, even if a later step fails
    await db.q('UPDATE auth_codes SET used=1 WHERE code_hash=?', [sha256(code)]);
    const urows = await db.q('SELECT * FROM users WHERE id=?', [row.user_id]);
    const u = urows[0];
    if (!u) return send(res, 401, { error: 'الحساب غير موجود' });
    const delState = await handleDeletedOnLogin(u);
    if (delState === 'purged') return send(res, 401, { error: 'حُذف الحساب نهائياً بعد 30 يوماً. سجّل من جديد بإيميلك كحساب جديد.' });
    if (Number(u.suspended)) return send(res, 403, { error: 'الحساب موقوف' });
    if (b.mode === 'code') {
      // App flow: never put the 90-day session in a deep link. Issue a
      // one-time code (5 min, stored hashed); the app exchanges it over https.
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(clean(b.state || '', 128)))
        return send(res, 400, { error: 'طلب دخول غير صالح' });
      const code = crypto.randomBytes(32).toString('base64url');
      await db.q('DELETE FROM auth_codes WHERE expires_at<?', [now()]);
      await db.q('INSERT INTO auth_codes(code_hash,user_id,expires_at,used,created_at) VALUES(?,?,?,?,?)',
        [sha256(code), u.id, now() + 5 * 60 * 1000, 0, now()]);
      return send(res, 200, { code });
    }
    const token = sign({ sub: u.id, exp: now() + 90 * 24 * 3600 * 1000 });
    return send(res, 200, { token, restored: delState === 'restored', user: await publicUser(u) });
  }

  // Google sign-in: verify ID token with Google, upsert user
  if (p === '/api/auth/google' && req.method === 'POST') {
    const b = await readBody(req);
    if (!GOOGLE_CLIENT_ID) return send(res, 503, { error: 'دخول Google غير مضبوط بعد: ضع GOOGLE_CLIENT_ID في الخادم' });
    if (!b.idToken) return send(res, 400, { error: 'idToken مطلوب' });
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(b.idToken));
    const info = await r.json().catch(() => ({}));
    if (!r.ok || info.aud !== GOOGLE_CLIENT_ID || !info.sub) return send(res, 401, { error: 'رمز Google غير صالح' });
    let rows = await db.q('SELECT * FROM users WHERE google_sub=?', [info.sub]);
    let u = rows[0];
    let restored = false;
    if (u && Number(u.deleted_at)) {
      if (b.mode === 'code' && Number(u.deleted_at) > now() - DELETE_GRACE_MS) {
        // app flow: restore happens at code exchange so the app can
        // tell the user their account/data came back
      } else {
        const st = await handleDeletedOnLogin(u);
        if (st === 'purged') u = null; // grace over: register as new below
        else restored = st === 'restored';
      }
    }
    if (!u) {
      u = { id: uid(), google_sub: info.sub, email: info.email || '', name: info.name || '', picture: info.picture || '',
        role: ADMIN_EMAILS.includes((info.email || '').toLowerCase()) ? 'admin' : 'user', suspended: 0, created_at: now() };
      await db.q('INSERT INTO users(id,google_sub,email,name,picture,role,suspended,created_at) VALUES(?,?,?,?,?,?,?,?)',
        [u.id, u.google_sub, u.email, u.name, u.picture, u.role, 0, u.created_at]);
      const pg = await db.q('SELECT * FROM pending_grants WHERE email=?', [(u.email||'').toLowerCase()]);
      if (pg[0]) { const exp = now() + Number(pg[0].days) * 24 * 3600 * 1000;
        await db.q('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
          [uid(), u.id, 'premium', 'active', 'admin', '', now(), exp, now()]);
        await db.q('DELETE FROM pending_grants WHERE email=?', [(u.email||'').toLowerCase()]); }
    }
    if (Number(u.suspended)) return send(res, 403, { error: 'الحساب موقوف' });
    if (b.mode === 'code') {
      // App flow: never put the 90-day session in a deep link. Issue a
      // one-time code (5 min, stored hashed); the app exchanges it over https.
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(clean(b.state || '', 128)))
        return send(res, 400, { error: 'طلب دخول غير صالح' });
      const code = crypto.randomBytes(32).toString('base64url');
      await db.q('DELETE FROM auth_codes WHERE expires_at<?', [now()]);
      await db.q('INSERT INTO auth_codes(code_hash,user_id,expires_at,used,created_at) VALUES(?,?,?,?,?)',
        [sha256(code), u.id, now() + 5 * 60 * 1000, 0, now()]);
      return send(res, 200, { code });
    }
    const token = sign({ sub: u.id, exp: now() + 90 * 24 * 3600 * 1000 });
    return send(res, 200, { token, restored, user: await publicUser(u) });
  }

  const me = await userFromReq(req);
  const needAuth = () => { if (!me) { send(res, 401, { error: 'سجّل الدخول أولاً' }); return true; }
    if (Number(me.deleted_at)) { send(res, 403, { error: 'الحساب محذوف. سجّل الدخول من جديد خلال 30 يوماً لاستعادته، وبعدها يُحذف نهائياً.', accountDeleted: true, restoreUntil: Number(me.deleted_at) + DELETE_GRACE_MS }); return true; }
    if (Number(me.suspended)) { send(res, 403, { error: 'الحساب موقوف' }); return true; } return false; };

  if (p === '/api/me' && req.method === 'GET') { if (needAuth()) return; return send(res, 200, { user: await publicUser(me) }); }
  if (p === '/api/me/restore' && req.method === 'POST') { // undo deferred deletion within grace
    if (!me) return send(res, 401, { error: 'سجّل الدخول أولاً' });
    const st = await handleDeletedOnLogin(me);
    if (st === 'purged') return send(res, 410, { error: 'حُذف الحساب نهائياً بعد 30 يوماً. سجّل من جديد بإيميلك كحساب جديد.' });
    return send(res, 200, { ok: true, restored: st === 'restored', user: await publicUser(me) });
  }
  if (p === '/api/me' && req.method === 'DELETE') { // deferred delete: 30-day restore window
    if (needAuth()) return;
    const deletedAt = now();
    await db.q('UPDATE users SET deleted_at=? WHERE id=?', [deletedAt, me.id]);
    return send(res, 200, { ok: true, deferred: true, deletedAt, restoreUntil: deletedAt + DELETE_GRACE_MS,
      message: 'يمكنك الرجوع واستعادة حسابك وبياناتك بتسجيل الدخول خلال 30 يوماً. بعد 30 يوماً تُحذف البيانات نهائياً وتسجّل من جديد بإيميلك كحساب جديد.' });
  }

  // Notes sync (strict per-user isolation: every query scoped by user_id)
  if (p === '/api/notes' && req.method === 'GET') {
    if (needAuth()) return;
    const rows = await db.q('SELECT * FROM notes WHERE user_id=? ORDER BY updated_at DESC', [me.id]);
    return send(res, 200, { notes: rows });
  }
  if (p === '/api/notes/sync' && req.method === 'POST') {
    if (needAuth()) return;
    const b = await readBody(req);
    const incomingAll = Array.isArray(b.notes) ? b.notes.slice(0, 5000) : [];
    // Permanent-delete tombstones: once purged from trash, a note must
    // never come back, whatever any device re-uploads.
    const purgedIn = (Array.isArray(b.purged) ? b.purged : []).map(x => clean(x, 64)).filter(Boolean).slice(0, 5000);
    for (const pid of purgedIn) {
      const ex = await db.q('SELECT id FROM purged_notes WHERE id=? AND user_id=?', [pid, me.id]);
      if (!ex.length) await db.q('INSERT INTO purged_notes(id,user_id,purged_at) VALUES(?,?,?)', [pid, me.id, now()]);
      await db.q('DELETE FROM notes WHERE id=? AND user_id=?', [pid, me.id]);
    }
    const tombRows = await db.q('SELECT id FROM purged_notes WHERE user_id=?', [me.id]);
    const tomb = new Set(tombRows.map(r => r.id));
    const incoming = incomingAll.filter(n => !tomb.has(clean(n.id, 64)));
    const pu = await publicUser(me);
    const active = incoming.filter(n => !n.deleted_at).length;
    if (!pu.premium && active > FREE_LIMIT)
      return send(res, 402, { error: `الخطة المجانية حتى ${FREE_LIMIT} ملاحظة. اشترك بـ1.50 دولار شهرياً لملاحظات غير محدودة.`, freeLimit: FREE_LIMIT });
    for (const n of incoming) {
      const id = clean(n.id, 64); if (!id) continue;
      const vals = [clean(n.title, 300), clean(n.body, 3000000), clean(n.folder, 100), clean(n.tags, 300),
        n.pinned ? 1 : 0, n.favorite ? 1 : 0, n.archived ? 1 : 0, n.locked ? 1 : 0, Number(n.deleted_at) || 0,
        Number(n.created_at) || now(), Number(n.updated_at) || now()];
      const existing = await db.q('SELECT id FROM notes WHERE id=? AND user_id=?', [id, me.id]);
      if (existing.length)
        await db.q('UPDATE notes SET title=?,body=?,folder=?,tags=?,pinned=?,favorite=?,archived=?,locked=?,deleted_at=?,created_at=?,updated_at=? WHERE id=? AND user_id=?', [...vals, id, me.id]);
      else
        await db.q('INSERT INTO notes(title,body,folder,tags,pinned,favorite,archived,locked,deleted_at,created_at,updated_at,id,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', [...vals, id, me.id]);
    }
    // purge trash older than 30 days, leaving tombstones so other
    // devices drop their copies instead of re-uploading them
    const oldTrash = await db.q('SELECT id FROM notes WHERE user_id=? AND deleted_at>0 AND deleted_at<?', [me.id, now() - 30 * 24 * 3600 * 1000]);
    for (const r of oldTrash) if (!tomb.has(r.id)) {
      await db.q('INSERT INTO purged_notes(id,user_id,purged_at) VALUES(?,?,?)', [r.id, me.id, now()]);
      tomb.add(r.id);
    }
    await db.q('DELETE FROM notes WHERE user_id=? AND deleted_at>0 AND deleted_at<?', [me.id, now() - 30 * 24 * 3600 * 1000]);
    const rows = await db.q('SELECT * FROM notes WHERE user_id=? ORDER BY updated_at DESC', [me.id]);
    return send(res, 200, { ok: true, notes: rows, purged: [...tomb], user: await publicUser(me) });
  }

  // Premium cloud backup snapshots (free plan: 402, never fake)
  if (p === '/api/backup' && req.method === 'POST') {
    if (needAuth()) return;
    const pu = await publicUser(me);
    if (!pu.premium) return send(res, 402, { error: 'النسخ الاحتياطي السحابي ميزة Premium — اشترك بـ1.50 دولار شهرياً' });
    const b = await readBody(req);
    const list = Array.isArray(b.notes) ? b.notes.slice(0, 5000) : [];
    const id = uid();
    await db.q('INSERT INTO backups(id,user_id,note_count,data,created_at) VALUES(?,?,?,?,?)',
      [id, me.id, list.filter(n => !n.deleted_at).length, JSON.stringify(list).slice(0, 6000000), now()]);
    const old = await db.q('SELECT id FROM backups WHERE user_id=? ORDER BY created_at DESC', [me.id]);
    for (const o of old.slice(10)) await db.q('DELETE FROM backups WHERE id=? AND user_id=?', [o.id, me.id]);
    return send(res, 200, { ok: true, id });
  }
  if (p === '/api/backups' && req.method === 'GET') {
    if (needAuth()) return;
    const pu = await publicUser(me);
    if (!pu.premium) return send(res, 402, { error: 'النسخ الاحتياطي السحابي ميزة Premium — اشترك بـ1.50 دولار شهرياً' });
    const rows = await db.q('SELECT id,note_count,created_at FROM backups WHERE user_id=? ORDER BY created_at DESC', [me.id]);
    return send(res, 200, { backups: rows.map(r => ({ id: r.id, noteCount: Number(r.note_count), created_at: Number(r.created_at) })) });
  }
  if (p === '/api/backup/restore' && req.method === 'POST') {
    if (needAuth()) return;
    const pu = await publicUser(me);
    if (!pu.premium) return send(res, 402, { error: 'النسخ الاحتياطي السحابي ميزة Premium — اشترك بـ1.50 دولار شهرياً' });
    const b = await readBody(req);
    const rows = await db.q('SELECT data FROM backups WHERE id=? AND user_id=?', [clean(b.id, 64), me.id]);
    if (!rows.length) return send(res, 404, { error: 'النسخة الاحتياطية غير موجودة' });
    let list = []; try { list = JSON.parse(rows[0].data || '[]'); } catch {}
    return send(res, 200, { ok: true, notes: Array.isArray(list) ? list : [] });
  }

  // Subscription: verify Google Play purchase (never fake-activate).
  // Grants Premium only when Google's subscriptionsv2 response says the
  // subscription is entitled and unexpired. Cancelled-but-unexpired keeps
  // Premium until expiry; expired/on-hold/paused removes it.
  if (p === '/api/subscription/verify-play' && req.method === 'POST') {
    if (needAuth()) return;
    const b = await readBody(req);
    const purchaseToken = clean(b.purchaseToken || '', 2000);
    if (!purchaseToken) return send(res, 400, { error: 'purchaseToken مطلوب' });
    if (!playServiceAccount())
      return send(res, 503, { error: 'التحقق من شراء Google Play غير مضبوط بعد في الخادم', product: PLAY_PRODUCT, priceUsd: PRICE });
    // A purchase token belongs to exactly one NoteFlow account.
    const tokenHash = sha256(purchaseToken);
    const existing = await db.q('SELECT * FROM subscriptions WHERE purchase_token=?', [tokenHash]);
    if (existing.length && existing[0].user_id !== me.id)
      return send(res, 409, { error: 'هذا الاشتراك مرتبط بحساب NoteFlow آخر' });
    let v;
    try { v = await verifyPlaySubscription(purchaseToken); }
    catch (e) {
      if (e.status === 404 || e.status === 410)
        return send(res, 400, { error: 'رمز شراء غير صالح عند Google Play' });
      console.error('play verify error', e.message);
      return send(res, 502, { error: 'تعذّر التحقق من Google Play الآن، حاول لاحقاً' });
    }
    if (!v) return send(res, 503, { error: 'التحقق من شراء Google Play غير مضبوط بعد في الخادم', product: PLAY_PRODUCT });
    const status = v.entitled ? 'active' : 'expired';
    // Store only a hash of the purchase token, never the token itself.
    if (existing.length) {
      await db.q('UPDATE subscriptions SET status=?, expires_at=?, updated_at=? WHERE id=?',
        [status, v.expiry || now(), now(), existing[0].id]);
    } else {
      await db.q('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [uid(), me.id, 'premium', status, 'google_play', tokenHash, v.startTime || now(), v.expiry || now(), now()]);
    }
    let acknowledged = v.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
    if (v.entitled && !acknowledged)
      acknowledged = await acknowledgePlaySubscription(purchaseToken);
    return send(res, 200, {
      ok: true, entitled: v.entitled, state: v.state, acknowledged,
      product: PLAY_PRODUCT, basePlanId: v.basePlanId || PLAY_BASE_PLAN,
      user: await publicUser(me),
    });
  }
  if (p === '/api/subscription' && req.method === 'GET') {
    if (needAuth()) return;
    const rows = await db.q('SELECT * FROM subscriptions WHERE user_id=? ORDER BY updated_at DESC', [me.id]);
    const pays = await db.q('SELECT * FROM payments WHERE user_id=? ORDER BY created_at DESC', [me.id]);
    return send(res, 200, { user: await publicUser(me), subscriptions: rows, payments: pays, product: PLAY_PRODUCT, priceUsd: PRICE });
  }

  if (p === '/api/subscription/paypal/diagnose' && req.method === 'GET') {
    if (!paypalConfigured()) return send(res, 503, { ok: false, configured: false });
    try {
      const plan = await paypalApi('GET', '/v1/billing/plans/' + encodeURIComponent(process.env.PAYPAL_PLAN_ID));
      const cycle = (plan.billing_cycles || []).find(c => c.tenure_type === 'REGULAR') || {};
      const price = cycle.pricing_scheme && cycle.pricing_scheme.fixed_price || {};
      return send(res, 200, { ok: true, configured: true, env: process.env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox', planStatus: plan.status || '', price: price.value || '', currency: price.currency_code || '' });
    } catch (e) { console.error('paypal diagnose', e.message); return send(res, 502, { ok: false, configured: true, error: e.message }); }
  }
  if (p === '/api/subscription/paypal/create' && req.method === 'POST') {
    if (needAuth()) return;
    if (!paypalConfigured()) return send(res, 503, { error: 'PayPal غير مضبوط بعد في الخادم', priceUsd: PAYPAL_PRICE });
    try {
      // Android WebView (file://) sends Origin: null — PayPal rejects a
      // non-URL return_url, so only trust a real https origin.
      const rawOrigin = String(req.headers.origin || '').replace(/\/$/, '');
      const origin = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(rawOrigin) ? rawOrigin
        : 'https://' + (req.headers.host || 'noteflow-server-8w6y.onrender.com');
      const sub = await paypalApi('POST', '/v1/billing/subscriptions', {
        plan_id: process.env.PAYPAL_PLAN_ID,
        custom_id: me.id,
        subscriber: { email_address: me.email || undefined },
        application_context: {
          brand_name: 'NoteFlow', shipping_preference: 'NO_SHIPPING',
          user_action: 'SUBSCRIBE_NOW',
          return_url: origin + '/paypal/return', cancel_url: origin + '/paypal/cancel',
        },
      });
      const approve = (sub.links || []).find(l => l.rel === 'approve');
      if (!sub.id || !approve) return send(res, 502, { error: 'تعذر بدء اشتراك PayPal' });
      // Pending row binds this PayPal subscription to this account before approval.
      const tokenHash = sha256('paypal:' + sub.id);
      const existing = await db.q('SELECT * FROM subscriptions WHERE purchase_token=?', [tokenHash]);
      if (!existing.length) await db.q('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [uid(), me.id, 'premium', 'pending', 'paypal', tokenHash, now(), now(), now()]);
      return send(res, 200, { ok: true, subscriptionId: sub.id, approveUrl: approve.href, priceUsd: PAYPAL_PRICE });
    } catch (e) { console.error('paypal create', e.message); return send(res, 502, { error: 'تعذر بدء اشتراك PayPal الآن' }); }
  }
  if (p === '/api/subscription/paypal/verify' && req.method === 'POST') {
    if (needAuth()) return;
    if (!paypalConfigured()) return send(res, 503, { error: 'PayPal غير مضبوط بعد في الخادم', priceUsd: PAYPAL_PRICE });
    const b = await readBody(req);
    const subId = clean(b.subscriptionId || '', 128);
    if (!/^I-[A-Za-z0-9]+$/.test(subId)) return send(res, 400, { error: 'subscriptionId غير صالح' });
    try {
      const sub = await paypalApi('GET', '/v1/billing/subscriptions/' + encodeURIComponent(subId));
      if (sub.custom_id && sub.custom_id !== me.id) return send(res, 409, { error: 'هذا الاشتراك مرتبط بحساب NoteFlow آخر' });
      const saved = await savePaypalSubscription(me.id, sub);
      return send(res, 200, { ok: true, entitled: saved.entitled, state: saved.status, priceUsd: PAYPAL_PRICE, user: await publicUser(me) });
    } catch (e) {
      if (e.status === 409) return send(res, 409, { error: 'هذا الاشتراك مرتبط بحساب NoteFlow آخر' });
      console.error('paypal verify', e.message); return send(res, 502, { error: 'تعذر التحقق من PayPal الآن' });
    }
  }
  if (p === '/api/subscription/paypal/cancel' && req.method === 'POST') {
    if (needAuth()) return;
    if (!paypalConfigured()) return send(res, 503, { error: 'PayPal غير مضبوط بعد في الخادم' });
    const b = await readBody(req);
    const subId = clean(b.subscriptionId || '', 128);
    const rows = await db.q("SELECT * FROM subscriptions WHERE user_id=? AND source='paypal' AND purchase_token=?", [me.id, sha256('paypal:' + subId)]);
    if (!rows.length) return send(res, 404, { error: 'اشتراك PayPal غير موجود لهذا الحساب' });
    try {
      await paypalApi('POST', '/v1/billing/subscriptions/' + encodeURIComponent(subId) + '/cancel', { reason: 'Cancelled by user in NoteFlow' });
      const sub = await paypalApi('GET', '/v1/billing/subscriptions/' + encodeURIComponent(subId));
      // Cancelled keeps Premium until paid period ends if PayPal still reports future billing/expiry;
      // savePaypalSubscription only entitles ACTIVE, so preserve current expiry on cancel.
      await db.q('UPDATE subscriptions SET updated_at=? WHERE id=?', [now(), rows[0].id]);
      return send(res, 200, { ok: true, state: sub.status || 'CANCELLED', user: await publicUser(me) });
    } catch (e) { console.error('paypal cancel', e.message); return send(res, 502, { error: 'تعذر إلغاء اشتراك PayPal الآن' }); }
  }
  if (p === '/api/paypal/webhook' && req.method === 'POST') {
    const event = await readBody(req);
    if (!paypalConfigured() || !process.env.PAYPAL_WEBHOOK_ID) return send(res, 503, { error: 'PayPal webhook not configured' });
    let valid = false;
    try { valid = await verifyPaypalWebhook(req, event); } catch (e) { console.error('paypal webhook verify', e.message); }
    if (!valid) return send(res, 400, { error: 'invalid webhook signature' });
    const resource = event.resource || {};
    const subId = clean(resource.id || resource.billing_agreement_id || '', 128);
    if (subId) {
      const rows = await db.q("SELECT * FROM subscriptions WHERE source='paypal' AND purchase_token=?", [sha256('paypal:' + subId)]);
      if (rows.length) {
        try {
          const sub = await paypalApi('GET', '/v1/billing/subscriptions/' + encodeURIComponent(subId));
          if (String(event.event_type || '').includes('CANCELLED') || String(event.event_type || '').includes('SUSPENDED')) {
            // Do not cut a paid period short on cancel; suspension/expiry handled by expiry time.
            await db.q('UPDATE subscriptions SET updated_at=? WHERE id=?', [now(), rows[0].id]);
          } else await savePaypalSubscription(rows[0].user_id, sub);
        } catch (e) { console.error('paypal webhook sync', e.message); }
      }
    }
    return send(res, 200, { ok: true });
  }
  if ((p === '/paypal/return' || p === '/paypal/cancel') && req.method === 'GET') {
    const cancelled = p.endsWith('cancel');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NoteFlow Premium</title><body style="font-family:system-ui,sans-serif;text-align:center;padding:56px 20px"><h1>' + (cancelled ? 'أُلغي الدفع' : 'تم استلام موافقة PayPal ✓') + '</h1><p>ارجع إلى تطبيق NoteFlow واضغط «استعادة الاشتراك» لتفعيل Premium بعد التحقق.</p></body></html>');
  }


/* Support messages are forwarded to the admin inbox by email (Resend).
   The admin address lives only in server env (SUPPORT_EMAIL or the first
   ADMIN_EMAILS entry) and is never sent to users; Reply-To is the user. */
async function forwardSupportEmail(fromEmail, message) {
  const to = process.env.SUPPORT_EMAIL || ADMIN_EMAILS[0] || '';
  const key = process.env.RESEND_API_KEY || '';
  if (!to || !key) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.SUPPORT_FROM || 'NoteFlow Support <onboarding@resend.dev>',
        to: [to], reply_to: fromEmail || undefined,
        subject: 'رسالة دعم جديدة من NoteFlow',
        text: 'من: ' + (fromEmail || 'زائر') + '\n\n' + message }) });
    return r.ok;
  } catch { return false; }
}
const PRIVACY_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>سياسة الخصوصية — NoteFlow</title>
<body style="font-family:sans-serif;max-width:720px;margin:auto;padding:24px;line-height:1.9">
<h1>سياسة الخصوصية — NoteFlow</h1>
<p>آخر تحديث: 14 ديسمبر 2026</p>
<h3>ما الذي نجمعه؟</h3><p>عند تسجيل الدخول بحساب Google نجمع اسمك وبريدك الإلكتروني وصورة حسابك. ونحفظ ملاحظاتك (النصوص والصور والروابط والمجلدات) في قاعدة بيانات آمنة لكي تتزامن بين أجهزتك. لا نجمع كلمة مرورك أبداً.</p>
<h3>كيف نستخدم بياناتك؟</h3><p>فقط لتشغيل حسابك ومزامنة ملاحظاتك والرد على رسائل الدعم وإدارة اشتراكك. لا نبيع بياناتك ولا نشاركها مع أي طرف ثالث للإعلان.</p>
<h3>ملاحظاتك ملكك</h3><p>كل مستخدم يرى ملاحظاته فقط. عند تسجيل الخروج تُمسح ملاحظاتك من الهاتف وتبقى في حسابك، وتعود عند الدخول بنفس البريد.</p>
<h3>الاشتراك</h3><p>الاشتراك المميز بـ1.50 دولار شهرياً عبر Google Play، ويمكن إلغاؤه في أي وقت من متجر Play. لا نحفظ بيانات بطاقتك.</p>
<h3>حذف حسابك</h3><p>يمكنك حذف حسابك وكل بياناتك نهائياً من داخل التطبيق: الإعدادات ← حذف الحساب وكل البيانات.</p>
<h3>التواصل</h3><p>لأي سؤال عن الخصوصية راسلنا من قسم «المساعدة والدعم» داخل التطبيق، وسيصلك الرد على بريدك.</p>
<hr><div dir="ltr" style="text-align:left"><h2>Privacy Policy — NoteFlow</h2>
<p>When you sign in with Google we collect your name, email and profile picture, and store your notes in a secure database to sync across your devices. We never collect your password, never sell your data, and never share it for advertising. Your notes are visible only to you; signing out removes them from the phone and they return when you sign in with the same email. Premium is $1.50/month via Google Play and can be cancelled anytime; we never store card details. You can delete your account and all data permanently inside the app (Settings). For privacy questions, contact us from Help &amp; Support in the app.</p></div>
</body></html>`;

const TERMS_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>شروط الاستخدام — NoteFlow</title>
<body style="font-family:sans-serif;max-width:720px;margin:auto;padding:24px;line-height:1.9">
<h1>شروط استخدام NoteFlow</h1>
<p>آخر تحديث: 18 ديسمبر 2026</p>
<p>باستخدامك تطبيق NoteFlow فأنت توافق على هذه الشروط.</p>
<h3>الخدمة</h3><p>NoteFlow تطبيق لكتابة الملاحظات والمذكرات وتنظيمها ومزامنتها بين أجهزتك عند تسجيل الدخول. النسخة المجانية تتيح حتى 50 ملاحظة، ويتيح الاشتراك المميز مزايا إضافية.</p>
<h3>حسابك ومحتواك</h3><p>أنت مسؤول عن حسابك وعن المحتوى الذي تكتبه أو ترفعه. ملاحظاتك ملكك، ولا نستخدمها إلا لتشغيل الخدمة ومزامنتها ودعمك. لا تستخدم التطبيق في أي نشاط مخالف للقانون أو يضر بالآخرين أو بالخدمة.</p>
<h3>الاشتراك المميز</h3><p>الاشتراك المميز بـ1.50 دولار أمريكي شهرياً عبر Google Play، ويتجدد تلقائياً ما لم تُلغه. يمكنك إلغاؤه في أي وقت من إعدادات اشتراكات Google Play، ويبقى فعالاً حتى نهاية الفترة المدفوعة. لا نحفظ بيانات بطاقتك.</p>
<h3>توفر الخدمة</h3><p>نسعى لاستمرار الخدمة وحماية بياناتك، لكن قد تحدث انقطاعات للصيانة أو لأسباب خارجة عن إرادتنا. ننصحك بالاحتفاظ بنسخة من الملاحظات المهمة جداً.</p>
<h3>حذف الحساب</h3><p>يمكنك حذف حسابك وكل بياناتك نهائياً من داخل التطبيق: الإعدادات ← حذف الحساب وكل البيانات.</p>
<h3>التواصل</h3><p>لأي سؤال راسلنا من قسم «المساعدة والدعم» داخل التطبيق.</p>
<hr><div dir="ltr" style="text-align:left"><h2>NoteFlow Terms of Service</h2>
<p>Last updated: 18 December 2026</p>
<p>By using NoteFlow, you agree to these terms.</p>
<h3>The service</h3><p>NoteFlow is an app for writing, organising, and syncing notes and diaries across your devices when you sign in. The free version allows up to 50 notes; the Premium subscription unlocks additional features.</p>
<h3>Your account and content</h3><p>You are responsible for your account and for the content you write or upload. Your notes belong to you; we use them only to operate and sync the service and to support you. Do not use the app for any unlawful activity or to harm others or the service.</p>
<h3>Premium subscription</h3><p>Premium costs US$1.50 per month through Google Play, or US$1.50 per month through PayPal in the alternative-store edition and renews automatically unless cancelled. You can cancel anytime in your Google Play subscription settings; it stays active until the end of the paid period. We never store your card details.</p>
<h3>Availability</h3><p>We work to keep the service running and your data protected, but interruptions may occur for maintenance or reasons beyond our control. Keep your own copy of especially important notes.</p>
<h3>Deleting your account</h3><p>You can permanently delete your account and all your data inside the app: Settings → Delete account and all data.</p>
<h3>Contact</h3><p>For any question, message us from the Help &amp; Support section inside the app.</p></div>
</body></html>`;

  if (p === '/privacy' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PRIVACY_HTML); }
  if (p === '/terms' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(TERMS_HTML); }
  if (p === '/api/app-config' && req.method === 'GET') {
    const rows = await db.q("SELECT value FROM settings WHERE key='app_animation'");
    const animation = ANIMATIONS.includes(rows[0] && rows[0].value) ? rows[0].value : 'wheel';
    return send(res, 200, { animation, firebase: firebasePublicConfig(), pushConfigured: !!firebaseServiceAccount() });
  }
  if (p === '/api/push/register' && req.method === 'POST') {
    const u = await userFromReq(req); if (!u) return send(res, 401, { error: 'سجل الدخول أولاً' });
    const b = await readBody(req);
    const token = clean(b.token, 512);
    if (!token) return send(res, 400, { error: 'token required' });
    await db.q(db.pg
      ? 'INSERT INTO device_tokens(token,user_id,platform,updated_at) VALUES(?,?,?,?) ON CONFLICT(token) DO UPDATE SET user_id=EXCLUDED.user_id,platform=EXCLUDED.platform,updated_at=EXCLUDED.updated_at'
      : 'INSERT INTO device_tokens(token,user_id,platform,updated_at) VALUES(?,?,?,?) ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id,platform=excluded.platform,updated_at=excluded.updated_at',
      [token, u.id, clean(b.platform, 32) || 'android', now()]);
    return send(res, 200, { ok: true, pushConfigured: !!firebaseServiceAccount() });
  }
  if (p === '/api/push/unregister' && req.method === 'POST') {
    const u = await userFromReq(req); if (!u) return send(res, 401, { error: 'سجل الدخول أولاً' });
    const b = await readBody(req);
    await db.q('DELETE FROM device_tokens WHERE token=? AND user_id=?', [clean(b.token, 512), u.id]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/announcements' && req.method === 'GET') {
    const rows = await db.q('SELECT id,title,body,created_at FROM announcements WHERE active=1 ORDER BY created_at DESC');
    return send(res, 200, { announcements: rows.slice(0, 20) });
  }
  if (p === '/api/support' && req.method === 'POST') {
    const b = await readBody(req);
    if (!clean(b.message, 2000)) return send(res, 400, { error: 'اكتب رسالتك' });
    const fromEmail = me ? me.email : clean(b.email, 200);
    await db.q('INSERT INTO support(id,user_id,email,message,status,created_at) VALUES(?,?,?,?,?,?)',
      [uid(), me ? me.id : '', fromEmail, clean(b.message, 2000), 'open', now()]);
    const emailed = await forwardSupportEmail(fromEmail, clean(b.message, 2000));
    return send(res, 200, { ok: true, emailed });
  }

  /* ---------------- admin ---------------- */
  if (p.startsWith('/api/admin/')) {
    if (needAuth()) return;
    if (!isAdmin(me)) return send(res, 403, { error: 'للإدارة فقط' });
    if (p === '/api/admin/stats') {
      const [users, notes, subs, rev] = await Promise.all([
        db.q('SELECT COUNT(*) AS c FROM users'), db.q('SELECT COUNT(*) AS c FROM notes WHERE deleted_at=0'),
        db.q("SELECT COUNT(*) AS c FROM subscriptions WHERE status='active' AND expires_at>?", [now()]),
        db.q("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE status='paid' AND created_at>?", [now() - 30 * 24 * 3600 * 1000])]);
      return send(res, 200, { users: Number(users[0].c), notes: Number(notes[0].c),
        activeSubscribers: Number(subs[0].c), monthlyRevenueUsd: Number(rev[0].s), db: db.kind, priceUsd: PRICE, freeLimit: FREE_LIMIT,
        totalRevenueUsd: Number((await db.q("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE status='paid'"))[0].s),
        openSupport: Number((await db.q("SELECT COUNT(*) AS c FROM support WHERE status='open'"))[0].c),
        pushDevices: Number((await db.q('SELECT COUNT(*) AS c FROM device_tokens'))[0].c),
        pushConfigured: !!firebaseServiceAccount() });
    }
    if (p === '/api/admin/users') {
      const q = clean(url.searchParams.get('q') || '', 100).toLowerCase();
      let rows = await db.q('SELECT * FROM users ORDER BY created_at DESC');
      if (q) rows = rows.filter(u => (u.email + ' ' + u.name).toLowerCase().includes(q));
      const out = [];
      for (const u of rows.slice(0, 500)) out.push({ ...(await publicUser(u)), suspended: !!Number(u.suspended), createdAt: Number(u.created_at) });
      return send(res, 200, { users: out });
    }
    if (p === '/api/admin/subscriptions') {
      const rows = await db.q('SELECT s.*, u.email FROM subscriptions s LEFT JOIN users u ON u.id=s.user_id ORDER BY s.updated_at DESC');
      const pays = await db.q('SELECT p.*, u.email FROM payments p LEFT JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC');
      return send(res, 200, { subscriptions: rows, payments: pays });
    }
    if (p === '/api/admin/support') {
      return send(res, 200, { tickets: await db.q('SELECT s.*, u.name AS user_name FROM support s LEFT JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC') });
    }
    if (req.method === 'POST') {
      const b = await readBody(req);
      if (p === '/api/admin/user-suspend') {
        await db.q('UPDATE users SET suspended=? WHERE id=?', [b.suspended ? 1 : 0, clean(b.userId, 64)]);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/grant-premium') { // free Premium grant by userId or email (admin only)
        const days = Math.min(3660, Math.max(1, parseInt(b.days || '30', 10)));
        let target = null;
        if (b.email) { const rows = await db.q('SELECT * FROM users WHERE lower(email)=?', [clean(b.email,200).trim().toLowerCase()]); target = rows[0] || null;
          if (!target) { const em = clean(b.email,200).trim().toLowerCase();
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return send(res, 400, { error: 'إيميل غير صحيح' });
            await db.q(db.pg ? 'INSERT INTO pending_grants(email,days,created_at) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET days=pending_grants.days+EXCLUDED.days'
              : 'INSERT INTO pending_grants(email,days,created_at) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET days=days+excluded.days', [em, days, now()]);
            return send(res, 200, { ok: true, pending: true, email: em, days }); } }
        else if (b.userId) { const rows = await db.q('SELECT * FROM users WHERE id=?', [clean(b.userId,64)]); target = rows[0] || null; }
        if (!target) return send(res, 404, { error: 'المستخدم غير موجود' });
        const cur = await premiumUntil(target.id);
        const exp = Math.max(now(), cur) + days * 24 * 3600 * 1000;
        await db.q('INSERT INTO subscriptions(id,user_id,plan,status,source,purchase_token,started_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
          [uid(), target.id, 'premium', 'active', 'admin', '', now(), exp, now()]);
        return send(res, 200, { ok: true, email: target.email, expiresAt: exp });
      }
      if (p === '/api/admin/revoke-premium') { // revoke MANUAL grant only; Google Play subs are untouchable here
        let target = null;
        if (b.email) { const rows = await db.q('SELECT * FROM users WHERE lower(email)=?', [clean(b.email,200).trim().toLowerCase()]); target = rows[0] || null;
          if (!target) { const em = clean(b.email,200).trim().toLowerCase();
            const pend = await db.q('SELECT * FROM pending_grants WHERE email=?', [em]);
            if (!pend.length) return send(res, 404, { error: 'المستخدم غير موجود ولا يوجد منح معلّق لهذا الإيميل' });
            await db.q('DELETE FROM pending_grants WHERE email=?', [em]);
            return send(res, 200, { ok: true, pendingRevoked: true, email: em }); } }
        else if (b.userId) { const rows = await db.q('SELECT * FROM users WHERE id=?', [clean(b.userId,64)]); target = rows[0] || null; }
        if (!target) return send(res, 404, { error: 'المستخدم غير موجود' });
        const info = await premiumInfo(target.id);
        if (info.adminUntil <= now()) {
          if (info.googleUntil > now())
            return send(res, 403, { error: 'هذا اشتراك مدفوع عبر Google Play ولا يُلغى من الإدارة؛ إلغاؤه من حساب المستخدم في Google Play أو ينتهي بانتهاء مدته', premiumSource: 'google_play', premiumGoogleUntil: info.googleUntil });
          return send(res, 400, { error: 'لا يوجد منح يدوي نشط لهذا المستخدم' });
        }
        await db.q("UPDATE subscriptions SET status='revoked', expires_at=?, updated_at=? WHERE user_id=? AND source='admin' AND status='active'", [now(), now(), target.id]);
        const after = await premiumInfo(target.id);
        return send(res, 200, { ok: true, email: target.email, revoked: 'admin',
          premium: after.googleUntil > now(), premiumSource: after.source, premiumGoogleUntil: after.googleUntil });
      }
      if (p === '/api/admin/announce') {
        if (!clean(b.title, 200) || !clean(b.body, 2000)) return send(res, 400, { error: 'اكتب عنوان الإشعار ونصه' });
        const id = uid();
        const title = clean(b.title, 200), body = clean(b.body, 2000);
        await db.q('INSERT INTO announcements(id,title,body,active,created_at) VALUES(?,?,?,1,?)', [id, title, body, now()]);
        const push = await sendPushToAll({ id, title, body }).catch(() => ({ configured: !!firebaseServiceAccount(), sent: 0, failed: 0 }));
        return send(res, 200, { ok: true, id, push });
      }
      if (p === '/api/admin/announce-delete') {
        /* Hides it in-app for everyone and stops any later push send.
           A phone notification already delivered cannot be recalled. */
        await db.q('UPDATE announcements SET active=0 WHERE id=?', [clean(b.id, 64)]);
        return send(res, 200, { ok: true, deleted: true });
      }
      if (p === '/api/admin/push-test') {
        const rows = await db.q('SELECT token FROM device_tokens WHERE user_id=?', [me.id]);
        const push = await sendPush({ id: '', title: 'NoteFlow', body: 'إشعار تجريبي من الإدارة' },
          rows.map(r => r.token).filter(Boolean));
        return send(res, 200, { ok: true, push });
      }
      if (p === '/api/admin/support-close') {
        await db.q("UPDATE support SET status='closed' WHERE id=?", [clean(b.id, 64)]);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/settings') {
        if (b.settings && b.settings.app_animation !== undefined && !ANIMATIONS.includes(b.settings.app_animation))
          return send(res, 400, { error: 'حركة غير معروفة' });
        for (const [k, v] of Object.entries(b.settings || {}))
          await db.q(db.pg
            ? 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value'
            : 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [clean(k, 100), clean(v, 500)]);
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  return send(res, 404, { error: 'not found' });
}

db.init().then(async () => {
  await purgeExpiredDeletedAccounts();
  setInterval(purgeExpiredDeletedAccounts, 6 * 3600 * 1000).unref?.();
  http.createServer((req, res) => handle(req, res).catch(e => { console.error(e); send(res, 500, { error: 'خطأ في الخادم' }); }))
    .listen(PORT, () => console.log(`NoteFlow server on :${PORT} db=${db.kind} google=${!!GOOGLE_CLIENT_ID}`));
}).catch(e => { console.error('DB init failed', e); process.exit(1); });
