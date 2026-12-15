'use strict';
/**
 * خادم تطبيق البحّار — API أونلاين وقاعدة بيانات للمستخدمين
 * - الإنتاج: PostgreSQL عند ضبط DATABASE_URL (يتحمل آلاف المستخدمين)
 * - التطوير/التجربة: SQLite (WAL) دون أي تثبيت
 * - دخول بالإيميل + كلمة مرور مشفرة scrypt + توكن موقّع HMAC
 * - شات مشترك، سجل صيد، مواقع، مفضلة، إعلانات، مناطق، لوحة إدارة
 * - حدّ معدّل للطلبات، ترقيم صفحات، فهارس، كاش لبيانات البحر
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');

const PORT = process.env.PORT || 8080;
let apkCache = null; // APK التطبيق لفك ترميزه مرة واحدة عند أول تنزيل
let noteflowApkCache = null;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const nowISO = () => new Date().toISOString();

/* ---------------- قاعدة البيانات ----------------
   DATABASE_URL يجب أن يكون رابط PostgreSQL كاملاً بصيغة:
   postgresql://user:password@host:5432/dbname
   (في Render: Internal Database URL من صفحة قاعدة البيانات، يُلصق كاملاً
   في VALUE — لا كلمة postgresql وحدها). إن كان الرابط ناقصاً/خاطئاً أو
   تعذّر الاتصال، لا ينهار الخادم ولا يفشل النشر: يرجع مؤقتاً إلى SQLite
   ويُظهر ذلك في /api/health (db + dbWarning) حتى يُصحَّح الرابط ويُعاد النشر. */
function parseDatabaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch (e) { return { invalid: true }; }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname || !url.username ||
      !url.pathname || url.pathname === '/') return { invalid: true };
  const sslMode = (url.searchParams.get('sslmode') || '').toLowerCase();
  url.searchParams.delete('sslmode'); // نضبط SSL بأنفسنا أدناه
  /* رابط Render الخارجي (*.render.com) يحتاج SSL، والداخلي لا يحتاجه */
  const needSsl = process.env.DB_SSL === '1' ||
    (process.env.DB_SSL !== '0' &&
     (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full' ||
      /\.render\.com$/i.test(url.hostname)));
  return { connectionString: url.toString(), ssl: needSsl ? { rejectUnauthorized: false } : undefined };
}

class DB {
  constructor() {
    this.kind = 'sqlite';
    this.warning = null; // سبب عدم استخدام PostgreSQL إن وُجد (دون أي سر)
    const parsed = parseDatabaseUrl(process.env.DATABASE_URL);
    if (parsed && !parsed.invalid) {
      let Pool;
      try { ({ Pool } = require('pg')); }
      catch (e) {
        this.warning = 'مكتبة pg غير مثبّتة، الخادم على SQLite مؤقتاً';
        console.error('pg module missing, falling back to SQLite');
        this.openSqlite();
        return;
      }
      this.pg = new Pool({
        connectionString: parsed.connectionString,
        max: parseInt(process.env.DB_POOL_MAX || '10', 10),
        ssl: parsed.ssl,
        connectionTimeoutMillis: 10000,
        idleTimeoutMillis: 30000,
      });
      /* خطأ عميل خامل في الـPool يجب ألا يُسقط العملية كلها */
      this.pg.on('error', e => console.error('pg pool error:', e.message));
      this.kind = 'postgresql';
    } else {
      if (parsed && parsed.invalid) {
        this.warning = 'DATABASE_URL غير صالح: الصق رابط PostgreSQL الكامل في Render';
        console.error('DATABASE_URL is set but is not a full postgresql:// URL; falling back to SQLite');
      }
      this.openSqlite();
    }
  }
  openSqlite() {
    const { DatabaseSync } = require('node:sqlite');
    const file = process.env.DB_PATH || path.join(__dirname, 'data', 'sailor.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.sqlite = new DatabaseSync(file);
    this.sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
    this.kind = 'sqlite';
  }
  /* إن تعذّر الوصول إلى PostgreSQL عند الإقلاع (رابط خاطئ/منطقة مختلفة/القاعدة
     لم تجهز) نعيد المحاولة قليلاً ثم نرجع إلى SQLite بدل فشل نشر Render. */
  async initWithFallback() {
    if (!this.pg) { await this.init(); return; }
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try { await this.init(); console.log('PostgreSQL connected'); return; }
      catch (e) {
        lastErr = e;
        console.error('PostgreSQL init attempt ' + attempt + ' failed:', e.message);
        if (attempt < 5) await new Promise(r => setTimeout(r, attempt * 2000));
      }
    }
    console.error('PostgreSQL unreachable, falling back to SQLite:', lastErr && lastErr.message);
    this.warning = 'تعذّر الاتصال بـPostgreSQL، الخادم على SQLite مؤقتاً: صحّح DATABASE_URL في Render';
    try { await this.pg.end(); } catch (e) {}
    this.pg = null;
    this.openSqlite();
    await this.init();
  }
  async init() {
    const id = this.pg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    const stmts = [
      `CREATE TABLE IF NOT EXISTS users(
         id ${id}, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
         pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
         is_admin INTEGER NOT NULL DEFAULT 0,
         token_version INTEGER NOT NULL DEFAULT 0,
         email_verified INTEGER NOT NULL DEFAULT 0,
         verify_code_hash TEXT, verify_expires BIGINT,
         verify_attempts INTEGER NOT NULL DEFAULT 0,
         reset_code_hash TEXT, reset_expires BIGINT,
         reset_attempts INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL, last_login TEXT)`,
      `CREATE TABLE IF NOT EXISTS messages(
         id ${id}, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS catches(
         id ${id}, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         type TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 1,
         place TEXT, when_at TEXT, notes TEXT, photo TEXT, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS spots(
         id ${id}, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         name TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS favorites(
         user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         coast TEXT NOT NULL, PRIMARY KEY(user_id, coast))`,
      `CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS regions(
         id ${id}, name_ar TEXT NOT NULL, name_en TEXT, lat REAL NOT NULL, lon REAL NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS sea_cache(
         cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, fetched_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_catches_user ON catches(user_id, id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_spots_user ON spots(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    ];
    for (const s of stmts) await this.query(s);
    /* ترحيل قواعد قديمة: أعمدة تأكيد الإيميل واستعادة كلمة المرور */
    for (const col of ['email_verified INTEGER NOT NULL DEFAULT 0', 'verify_code_hash TEXT',
                       'verify_expires BIGINT', 'verify_attempts INTEGER NOT NULL DEFAULT 0',
                       'reset_code_hash TEXT', 'reset_expires BIGINT',
                       'reset_attempts INTEGER NOT NULL DEFAULT 0']) {
      try { await this.query('ALTER TABLE users ADD COLUMN ' + col); } catch (e) { /* موجود أصلاً */ }
    }
    /* قواعد PostgreSQL أُنشئت بنسخة أقدم: أعمدة الوقت بالميلي ثانية تحتاج BIGINT */
    if (this.pg) {
      for (const stmt of [
        'ALTER TABLE users ALTER COLUMN verify_expires TYPE BIGINT',
        'ALTER TABLE users ALTER COLUMN reset_expires TYPE BIGINT',
        'ALTER TABLE sea_cache ALTER COLUMN fetched_at TYPE BIGINT',
      ]) { try { await this.query(stmt); } catch (e) { /* لا حاجة */ } }
    }
  }
  async query(sql, params = []) {
    if (this.pg) {
      let i = 0;
      const text = sql.replace(/\?/g, () => '$' + (++i));
      const r = await this.pg.query(text, params);
      return { rows: r.rows, changes: r.rowCount };
    }
    const stmt = this.sqlite.prepare(sql);
    if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return { rows: stmt.all(...params), changes: 0 };
    const r = stmt.run(...params);
    return { rows: [], changes: r.changes, lastId: Number(r.lastInsertRowid) };
  }
  async one(sql, params) { const r = await this.query(sql, params); return r.rows[0] || null; }
  async insert(sql, params) {
    if (this.pg) { const r = await this.query(sql + ' RETURNING id', params); return r.rows[0].id; }
    const r = await this.query(sql, params); return r.lastId;
  }
}
const db = new DB();

/* سر توقيع التوكن: من البيئة، أو يُولّد ويُحفظ في القاعدة */
let JWT_SECRET = process.env.JWT_SECRET || '';
async function ensureSecret() {
  if (JWT_SECRET) return;
  const row = await db.one("SELECT value FROM settings WHERE key='jwt_secret'");
  if (row) { JWT_SECRET = row.value; return; }
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  await db.query("INSERT INTO settings(key,value) VALUES('jwt_secret',?)", [JWT_SECRET]);
}

/* ---------------- الأمان ---------------- */
function hashPass(pass, salt) {
  /* غير متزامن حتى لا يجمّد الخادم عند تسجيل كثيرين معاً */
  return new Promise((resolve, reject) => {
    crypto.scrypt(pass, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) =>
      err ? reject(err) : resolve(key.toString('hex')));
  });
}
function makeToken(user) {
  const payload = Buffer.from(JSON.stringify({
    uid: user.id, email: user.email, admin: !!user.is_admin,
    tv: user.token_version, exp: Date.now() + 30 * 24 * 3600 * 1000,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
async function authUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const [payload, sig] = h.slice(7).split('.');
  if (!payload || !sig) return null;
  const expect = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  let data; try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch (e) { return null; }
  if (!data.exp || data.exp < Date.now()) return null;
  const user = await db.one('SELECT * FROM users WHERE id=?', [data.uid]);
  if (!user || user.token_version !== data.tv) return null;
  return user;
}
const rateMap = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateMap.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rateMap.set(key, arr);
  if (rateMap.size > 50000) rateMap.clear();
  return arr.length <= max;
}

/* ---------------- أدوات HTTP ---------------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 3 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const pubUser = u => ({ id: u.id, name: u.name, email: u.email, admin: !!u.is_admin, emailVerified: !!u.email_verified, created_at: u.created_at });


/* ---------------- إيميل تأكيد التسجيل ----------------
   يُفعَّل عند ضبط MAIL_FROM مع واحد من: RESEND_API_KEY أو SENDGRID_API_KEY
   أو SMTP_HOST (+SMTP_PORT/SMTP_USER/SMTP_PASS). دون ضبطها لا يُدَّعى إرسال
   أي إيميل، ويعمل التسجيل كما كان مع verificationRequired:false.
   MAIL_OUTBOX_FILE: وضع تجربة/اختبار يكتب الرسائل في ملف بدل إرسالها. */
const MAIL_FROM = (process.env.MAIL_FROM || '').trim();
const mailConfigured = () => !!(MAIL_FROM &&
  (process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY ||
   process.env.SMTP_HOST || process.env.MAIL_OUTBOX_FILE));

async function sendMail(to, subject, text) {
  if (process.env.MAIL_OUTBOX_FILE) {
    fs.appendFileSync(process.env.MAIL_OUTBOX_FILE,
      JSON.stringify({ to, from: MAIL_FROM, subject, text, at: nowISO() }) + '\n');
    return true;
  }
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text }),
    });
    if (!r.ok) throw new Error('resend ' + r.status);
    return true;
  }
  if (process.env.SENDGRID_API_KEY) {
    const r = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.SENDGRID_API_KEY },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: MAIL_FROM }, subject,
        content: [{ type: 'text/plain', value: text }],
      }),
    });
    if (!r.ok) throw new Error('sendgrid ' + r.status);
    return true;
  }
  if (process.env.SMTP_HOST) return smtpSend(to, subject, text);
  throw new Error('mail not configured');
}

/* عميل SMTP بسيط دون مكتبات: TLS مباشر (465) أو STARTTLS (587) + AUTH LOGIN */
function smtpSend(to, subject, text) {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  const fromAddr = (MAIL_FROM.match(/<([^>]+)>/) || [null, MAIL_FROM])[1];
  const msg = [
    'From: ' + MAIL_FROM, 'To: ' + to,
    'Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64', '',
    Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n');
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiter = null, done = false;
    const fail = e => { if (!done) { done = true; try { sock.destroy(); } catch (_) {} reject(e); } };
    const timer = setTimeout(() => fail(new Error('smtp timeout')), 20000);
    function onData(d) {
      buf += d.toString();
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) { // سطر أخير من الرد
          const line = lines[i]; buf = lines.slice(i + 1).join('\r\n');
          if (waiter) { const w = waiter; waiter = null; w(line); }
          return;
        }
      }
      buf = lines[lines.length - 1] === '' ? buf : buf; // انتظر بقية الرد
    }
    const readReply = () => new Promise(r => { waiter = r; });
    const cmd = async c => { sock.write(c + '\r\n'); return readReply(); };
    const expect = (line, codes) => {
      if (!codes.includes(parseInt(line.slice(0, 3), 10))) throw new Error('smtp: ' + line);
    };
    async function session() {
      expect(await readReply(), [220]);
      let ehlo = await cmd('EHLO al-bahhar');
      expect(ehlo, [250]);
      if (port !== 465 && process.env.SMTP_SECURE !== '1') {
        expect(await cmd('STARTTLS'), [220]);
        sock.removeListener('data', onData);
        sock = tls.connect({ socket: sock, servername: host });
        sock.on('data', onData); sock.on('error', fail);
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        expect(await cmd('EHLO al-bahhar'), [250]);
      }
      if (user) {
        expect(await cmd('AUTH LOGIN'), [334]);
        expect(await cmd(Buffer.from(user).toString('base64')), [334]);
        expect(await cmd(Buffer.from(pass).toString('base64')), [235]);
      }
      expect(await cmd('MAIL FROM:<' + fromAddr + '>'), [250]);
      expect(await cmd('RCPT TO:<' + to + '>'), [250, 251]);
      expect(await cmd('DATA'), [354]);
      sock.write(msg + '\r\n.\r\n');
      expect(await readReply(), [250]);
      try { await cmd('QUIT'); } catch (e) {}
      clearTimeout(timer); done = true; sock.end(); resolve(true);
    }
    sock = (port === 465 || process.env.SMTP_SECURE === '1')
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    sock.on('data', onData); sock.on('error', fail);
    session().catch(fail);
  });
}

const verifyHash = (email, code) =>
  crypto.createHmac('sha256', JWT_SECRET).update(email + ':' + code).digest('hex');

/* يولّد رمز تأكيد من 6 أرقام، يحفظ بصمته فقط، ويرسله لإيميل المستخدم */
async function issueVerification(user) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.query(
    'UPDATE users SET verify_code_hash=?,verify_expires=?,verify_attempts=0 WHERE id=?',
    [verifyHash(user.email, code), Date.now() + 15 * 60 * 1000, user.id]);
  const subject = 'رمز تأكيد حسابك في تطبيق البحّار ⚓';
  const text =
    'أهلاً ' + user.name + '،\n\n' +
    'رمز تأكيد إيميلك في تطبيق البحّار هو: ' + code + '\n' +
    'الرمز صالح 15 دقيقة. أدخله في التطبيق لإتمام التسجيل.\n' +
    'إن لم تكن أنت من سجّل، تجاهل هذه الرسالة.\n\n' +
    'Your Al Bahhar verification code is: ' + code + ' (valid 15 minutes).';
  await sendMail(user.email, subject, text);
  return true;
}

const resetHash = (email, code) =>
  crypto.createHmac('sha256', JWT_SECRET).update('reset:' + email + ':' + code).digest('hex');

/* يولّد رمز استعادة كلمة مرور من 6 أرقام، يحفظ بصمته فقط، ويرسله لإيميل المستخدم */
async function issuePasswordReset(user) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.query(
    'UPDATE users SET reset_code_hash=?,reset_expires=?,reset_attempts=0 WHERE id=?',
    [resetHash(user.email, code), Date.now() + 15 * 60 * 1000, user.id]);
  const subject = 'رمز استعادة كلمة المرور في تطبيق البحّار ⚓';
  const text =
    'أهلاً ' + user.name + '،\n\n' +
    'رمز استعادة كلمة مرورك في تطبيق البحّار هو: ' + code + '\n' +
    'الرمز صالح 15 دقيقة. أدخله في التطبيق مع كلمة المرور الجديدة.\n' +
    'إن لم تطلب استعادة كلمة المرور، تجاهل هذه الرسالة ولن يتغير حسابك.\n\n' +
    'Your Al Bahhar password reset code is: ' + code + ' (valid 15 minutes).';
  await sendMail(user.email, subject, text);
  return true;
}

/* ---------------- المسارات ---------------- */
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || '?';

  if (method === 'OPTIONS') return send(res, 204, {});
  if (p === '/' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>خادم البحّار</title></head>' +
      '<body style="font-family:system-ui;background:#06283d;color:#fff;text-align:center;padding:60px 20px">' +
      '<div style="font-size:64px">⚓</div><h1>خادم تطبيق البحّار يعمل</h1>' +
      '<p><a style="color:#f6cf6b;font-size:20px" href="/sailor-app.apk">تنزيل تطبيق البحّار</a></p>' +
      '<p>قاعدة البيانات: ' + db.kind + '</p><p><a style="color:#f6cf6b" href="/api/health">فحص الحالة</a></p></body></html>');
  }
  if (p === '/update.json' && (method === 'GET' || method === 'HEAD')) {
    let manifest;
    try { manifest = fs.readFileSync(path.join(__dirname, 'update.json'), 'utf8'); }
    catch (e) { return send(res, 404, { error: 'update manifest not available' }); }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(manifest),
      'Cache-Control': 'no-cache, no-store, must-revalidate',
    });
    return res.end(method === 'HEAD' ? undefined : manifest);
  }
  if ((p === '/sailor-app.apk' || p === '/download') && (method === 'GET' || method === 'HEAD')) {
    try {
      if (!apkCache) {
        const b64 = fs.readFileSync(path.join(__dirname, 'sailor-app.apk.b64'), 'utf8').replace(/\s+/g, '');
        apkCache = Buffer.from(b64, 'base64');
      }
    } catch (e) { return send(res, 404, { error: 'apk not available' }); }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="sailor-app.apk"',
      'Content-Length': apkCache.length,
      'Cache-Control': 'public, max-age=3600',
    });
    return res.end(method === 'HEAD' ? undefined : apkCache);
  }
  if (p === '/noteflow-app.apk' && (method === 'GET' || method === 'HEAD')) {
    try {
      if (!noteflowApkCache) {
        // APK base64 may be split into .partN files (GitHub push size limit)
        let b64 = '';
        for (let i = 0; ; i++) {
          const part = path.join(__dirname, 'noteflow-app.apk.b64.part' + i);
          if (!fs.existsSync(part)) break;
          b64 += fs.readFileSync(part, 'utf8');
        }
        if (!b64) b64 = fs.readFileSync(path.join(__dirname, 'noteflow-app.apk.b64'), 'utf8');
        noteflowApkCache = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
      }
    } catch (e) { return send(res, 404, { error: 'apk not available' }); }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="noteflow-app.apk"',
      'Content-Length': noteflowApkCache.length,
      'Cache-Control': 'public, max-age=3600',
    });
    return res.end(method === 'HEAD' ? undefined : noteflowApkCache);
  }
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
  if (!rateLimit('ip:' + ip, 1200, 60000)) return send(res, 429, { error: 'طلبات كثيرة، انتظر قليلاً' });

  if (p === '/api/health' && method === 'GET') {
    const u = await db.one('SELECT COUNT(*) AS c FROM users');
    return send(res, 200, { ok: true, app: 'al-bahhar-server', version: '1.3', db: db.kind, dbWarning: db.warning || undefined, mail: mailConfigured(), users: Number(u.c), time: nowISO() });
  }

  /* --- الحسابات --- */
  if (p === '/api/auth/register' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    const pass = String(b.password || '');
    const name = clean(b.name, 60) || email.split('@')[0];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { error: 'إيميل غير صحيح' });
    if (pass.length < 4) return send(res, 400, { error: 'كلمة المرور 4 أحرف على الأقل' });
    if (!rateLimit('reg:' + ip, 300, 3600000)) return send(res, 429, { error: 'محاولات كثيرة' });
    const exists = await db.one('SELECT id FROM users WHERE email=?', [email]);
    if (exists) return send(res, 409, { error: 'هذا الإيميل مسجل، سجّل الدخول' });
    const salt = crypto.randomBytes(16).toString('hex');
    const isAdmin = ADMIN_EMAIL && email === ADMIN_EMAIL ? 1 : 0;
    const needVerify = mailConfigured();
    const id = await db.insert(
      'INSERT INTO users(email,name,pass_hash,salt,is_admin,email_verified,created_at,last_login) VALUES(?,?,?,?,?,?,?,?)',
      [email, name, await hashPass(pass, salt), salt, isAdmin, needVerify ? 0 : 1, nowISO(), nowISO()]);
    const user = await db.one('SELECT * FROM users WHERE id=?', [id]);
    if (needVerify) {
      let mailSent = true;
      try { await issueVerification(user); }
      catch (e) { mailSent = false; console.error('verification mail failed:', e.message); }
      return send(res, 201, {
        needsVerification: true, verificationRequired: true, mailSent,
        email, user: pubUser(user),
        message: mailSent ? 'أرسلنا رمز تأكيد إلى إيميلك' : 'تعذّر إرسال إيميل التأكيد الآن، اضغط إعادة الإرسال',
      });
    }
    return send(res, 201, { token: makeToken(user), verificationRequired: false, user: pubUser(user) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    const pass = String(b.password || '');
    if (!rateLimit('login:' + ip + ':' + email, 30, 900000)) return send(res, 429, { error: 'محاولات دخول كثيرة، انتظر قليلاً' });
    const user = await db.one('SELECT * FROM users WHERE email=?', [email]);
    if (!user) return send(res, 401, { error: 'الإيميل غير مسجل' });
    const h = await hashPass(pass, user.salt);
    if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(user.pass_hash))) {
      return send(res, 401, { error: 'كلمة المرور غير صحيحة' });
    }
    if (ADMIN_EMAIL && email === ADMIN_EMAIL && !user.is_admin) {
      await db.query('UPDATE users SET is_admin=1 WHERE id=?', [user.id]); user.is_admin = 1;
    }
    if (mailConfigured() && !user.email_verified) {
      let mailSent = true;
      if (rateLimit('verify-send:' + email, 5, 3600000)) {
        try { await issueVerification(user); }
        catch (e) { mailSent = false; console.error('verification mail failed:', e.message); }
      }
      return send(res, 403, {
        needsVerification: true, verificationRequired: true, mailSent, email,
        error: 'أكّد إيميلك أولاً: أرسلنا رمز تأكيد إلى إيميلك',
      });
    }
    await db.query('UPDATE users SET last_login=? WHERE id=?', [nowISO(), user.id]);
    return send(res, 200, { token: makeToken(user), user: pubUser(user) });
  }
  if (p === '/api/auth/verify' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    const code = clean(b.code, 10);
    if (!rateLimit('verify:' + ip + ':' + email, 20, 900000)) return send(res, 429, { error: 'محاولات كثيرة، انتظر قليلاً' });
    const user = await db.one('SELECT * FROM users WHERE email=?', [email]);
    if (!user) return send(res, 401, { error: 'الإيميل غير مسجل' });
    if (user.email_verified) return send(res, 200, { token: makeToken(user), user: pubUser(user) });
    if (!user.verify_code_hash || !user.verify_expires || Number(user.verify_expires) < Date.now())
      return send(res, 400, { error: 'انتهت صلاحية الرمز، اطلب رمزاً جديداً', needsVerification: true, email });
    if ((user.verify_attempts || 0) >= 5)
      return send(res, 429, { error: 'محاولات خاطئة كثيرة، اطلب رمزاً جديداً', needsVerification: true, email });
    const ok = crypto.timingSafeEqual(
      Buffer.from(verifyHash(email, code)), Buffer.from(user.verify_code_hash));
    if (!ok) {
      await db.query('UPDATE users SET verify_attempts=verify_attempts+1 WHERE id=?', [user.id]);
      return send(res, 400, { error: 'رمز التأكيد غير صحيح', needsVerification: true, email });
    }
    await db.query(
      'UPDATE users SET email_verified=1,verify_code_hash=NULL,verify_expires=NULL,verify_attempts=0,last_login=? WHERE id=?',
      [nowISO(), user.id]);
    const fresh = await db.one('SELECT * FROM users WHERE id=?', [user.id]);
    return send(res, 200, { token: makeToken(fresh), user: pubUser(fresh) });
  }
  if (p === '/api/auth/resend-verification' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    if (rateLimit('verify-send:' + email, 5, 3600000) && rateLimit('verify-send-ip:' + ip, 20, 3600000)) {
      const user = await db.one('SELECT * FROM users WHERE email=?', [email]);
      if (user && !user.email_verified && mailConfigured()) {
        try { await issueVerification(user); }
        catch (e) { console.error('verification mail failed:', e.message); }
      }
    }
    return send(res, 200, { ok: true, message: 'إن كان الإيميل مسجلاً وغير مؤكد، أرسلنا رمز تأكيد جديداً' });
  }

  if (p === '/api/auth/forgot-password' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { error: 'إيميل غير صحيح' });
    if (!mailConfigured())
      return send(res, 503, { error: 'خدمة إيميل الاستعادة غير مهيأة على الخادم بعد', mailConfigured: false });
    /* رد عام دائماً حتى لا يُكشف هل الإيميل مسجل أم لا */
    if (rateLimit('reset-send:' + email, 5, 3600000) && rateLimit('reset-send-ip:' + ip, 20, 3600000)) {
      const user = await db.one('SELECT * FROM users WHERE email=?', [email]);
      if (user) {
        try { await issuePasswordReset(user); }
        catch (e) { console.error('password reset mail failed:', e.message); }
      }
    }
    return send(res, 200, { ok: true, message: 'إن كان الإيميل مسجلاً، أرسلنا رمز استعادة كلمة المرور إلى إيميلك' });
  }
  if (p === '/api/auth/reset-password' && method === 'POST') {
    const b = await readBody(req);
    const email = clean(b.email, 120).toLowerCase();
    const code = clean(b.code, 10);
    const pass = String(b.password || '');
    if (pass.length < 4) return send(res, 400, { error: 'كلمة المرور 4 أحرف على الأقل' });
    if (!rateLimit('reset:' + ip + ':' + email, 20, 900000)) return send(res, 429, { error: 'محاولات كثيرة، انتظر قليلاً' });
    const user = await db.one('SELECT * FROM users WHERE email=?', [email]);
    if (!user || !user.reset_code_hash || !user.reset_expires || Number(user.reset_expires) < Date.now())
      return send(res, 400, { error: 'رمز الاستعادة غير صحيح أو انتهت صلاحيته، اطلب رمزاً جديداً' });
    if ((user.reset_attempts || 0) >= 5)
      return send(res, 429, { error: 'محاولات خاطئة كثيرة، اطلب رمز استعادة جديداً' });
    const ok = crypto.timingSafeEqual(
      Buffer.from(resetHash(email, code)), Buffer.from(user.reset_code_hash));
    if (!ok) {
      await db.query('UPDATE users SET reset_attempts=reset_attempts+1 WHERE id=?', [user.id]);
      return send(res, 400, { error: 'رمز الاستعادة غير صحيح' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    /* تغيير كلمة المرور + إبطال كل الجلسات القديمة + تأكيد الإيميل (أثبت ملكيته) */
    await db.query(
      'UPDATE users SET pass_hash=?,salt=?,token_version=token_version+1,email_verified=1,' +
      'reset_code_hash=NULL,reset_expires=NULL,reset_attempts=0,' +
      'verify_code_hash=NULL,verify_expires=NULL,verify_attempts=0,last_login=? WHERE id=?',
      [await hashPass(pass, salt), salt, nowISO(), user.id]);
    const fresh = await db.one('SELECT * FROM users WHERE id=?', [user.id]);
    return send(res, 200, { token: makeToken(fresh), user: pubUser(fresh), message: 'تم تغيير كلمة المرور' });
  }

  const me = await authUser(req);
  const needAuth = () => { if (!me) { send(res, 401, { error: 'سجّل الدخول أولاً' }); return true; } return false; };
  const needAdmin = () => { if (needAuth()) return true; if (!me.is_admin) { send(res, 403, { error: 'للإدارة فقط' }); return true; } return false; };

  if (p === '/api/auth/me' && method === 'GET') { if (needAuth()) return; return send(res, 200, { user: pubUser(me) }); }
  if (p === '/api/auth/logout' && method === 'POST') {
    if (needAuth()) return;
    await db.query('UPDATE users SET token_version=token_version+1 WHERE id=?', [me.id]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/auth/password' && method === 'POST') {
    if (needAuth()) return;
    const b = await readBody(req);
    if (String(b.password || '').length < 4) return send(res, 400, { error: 'كلمة المرور 4 أحرف على الأقل' });
    const salt = crypto.randomBytes(16).toString('hex');
    await db.query('UPDATE users SET pass_hash=?,salt=?,token_version=token_version+1 WHERE id=?',
      [await hashPass(String(b.password), salt), salt, me.id]);
    const user = await db.one('SELECT * FROM users WHERE id=?', [me.id]);
    return send(res, 200, { token: makeToken(user), user: pubUser(user) });
  }

  /* --- الشات المشترك --- */
  if (p === '/api/messages' && method === 'GET') {
    if (needAuth()) return;
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10)));
    const before = parseInt(url.searchParams.get('before') || '0', 10);
    const rows = before
      ? (await db.query('SELECT id,user_id,name,body,created_at FROM messages WHERE id<? ORDER BY id DESC LIMIT ?', [before, limit])).rows
      : (await db.query('SELECT id,user_id,name,body,created_at FROM messages ORDER BY id DESC LIMIT ?', [limit])).rows;
    return send(res, 200, { messages: rows.reverse() });
  }
  if (p === '/api/messages' && method === 'POST') {
    if (needAuth()) return;
    if (!rateLimit('msg:' + me.id, 60, 60000)) return send(res, 429, { error: 'رسائل كثيرة بسرعة' });
    const b = await readBody(req);
    const body = clean(b.body, 1000);
    if (!body) return send(res, 400, { error: 'رسالة فارغة' });
    const id = await db.insert('INSERT INTO messages(user_id,name,body,created_at) VALUES(?,?,?,?)',
      [me.id, me.name, body, nowISO()]);
    return send(res, 201, { message: { id, user_id: me.id, name: me.name, body, created_at: nowISO() } });
  }
  let m;
  if ((m = p.match(/^\/api\/messages\/(\d+)$/)) && method === 'DELETE') {
    if (needAuth()) return;
    const row = await db.one('SELECT * FROM messages WHERE id=?', [m[1]]);
    if (!row) return send(res, 404, { error: 'غير موجودة' });
    if (row.user_id !== me.id && !me.is_admin) return send(res, 403, { error: 'ليست رسالتك' });
    await db.query('DELETE FROM messages WHERE id=?', [m[1]]);
    return send(res, 200, { ok: true });
  }

  /* --- سجل الصيد: مشاركة عامة لجميع المستخدمين، دون خاص --- */
  if (p === '/api/catches/public' && method === 'GET') {
    /* مشاركة عامة فعلاً: تُعرض دون تسجيل دخول، فلا تنكسر بجلسة قديمة */

    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10)));
    const rows = (await db.query(
      'SELECT c.id,c.user_id,u.name,c.type,c.weight,c.count,c.place,c.when_at,c.notes,c.photo,c.created_at ' +
      'FROM catches c JOIN users u ON u.id=c.user_id ORDER BY c.id DESC LIMIT ?',
      [limit])).rows;
    return send(res, 200, { catches: rows });
  }
  if (p === '/api/catches' && method === 'GET') {
    if (needAuth()) return;
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10)));
    const rows = (await db.query(
      'SELECT id,type,weight,count,place,when_at,notes,photo,created_at FROM catches WHERE user_id=? ORDER BY id DESC LIMIT ?',
      [me.id, limit])).rows;
    return send(res, 200, { catches: rows });
  }
  if (p === '/api/catches' && method === 'POST') {
    if (needAuth()) return;
    const b = await readBody(req);
    const type = clean(b.type, 80);
    if (!type) return send(res, 400, { error: 'اكتب نوع السمك' });
    const photo = typeof b.photo === 'string' && b.photo.startsWith('data:image/') && b.photo.length < 2000000 ? b.photo : '';
    const id = await db.insert(
      'INSERT INTO catches(user_id,type,weight,count,place,when_at,notes,photo,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [me.id, type, Math.max(0, parseFloat(b.weight) || 0), Math.max(1, parseInt(b.count, 10) || 1),
       clean(b.place, 80), clean(b.when_at, 40), clean(b.notes, 500), photo, nowISO()]);
    return send(res, 201, { id });
  }
  if ((m = p.match(/^\/api\/catches\/(\d+)$/)) && method === 'DELETE') {
    if (needAuth()) return;
    const r = me.is_admin
      ? await db.query('DELETE FROM catches WHERE id=?', [m[1]])
      : await db.query('DELETE FROM catches WHERE id=? AND user_id=?', [m[1], me.id]);
    return send(res, r.changes ? 200 : 404, { ok: !!r.changes });
  }

  /* --- مواقع الصيد والمفضلة --- */
  if (p === '/api/spots' && method === 'GET') {
    if (needAuth()) return;
    const rows = (await db.query('SELECT id,name,lat,lon FROM spots WHERE user_id=? ORDER BY id DESC', [me.id])).rows;
    return send(res, 200, { spots: rows });
  }
  if (p === '/api/spots' && method === 'POST') {
    if (needAuth()) return;
    const b = await readBody(req);
    const lat = parseFloat(b.lat), lon = parseFloat(b.lon);
    if (isNaN(lat) || isNaN(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return send(res, 400, { error: 'إحداثيات غير صحيحة' });
    const id = await db.insert('INSERT INTO spots(user_id,name,lat,lon,created_at) VALUES(?,?,?,?,?)',
      [me.id, clean(b.name, 80) || 'موقع صيد', lat, lon, nowISO()]);
    return send(res, 201, { id });
  }
  if ((m = p.match(/^\/api\/spots\/(\d+)$/)) && method === 'DELETE') {
    if (needAuth()) return;
    const r = await db.query('DELETE FROM spots WHERE id=? AND user_id=?', [m[1], me.id]);
    return send(res, r.changes ? 200 : 404, { ok: !!r.changes });
  }
  if (p === '/api/favorites' && method === 'GET') {
    if (needAuth()) return;
    const rows = (await db.query('SELECT coast FROM favorites WHERE user_id=?', [me.id])).rows;
    return send(res, 200, { favorites: rows.map(r => r.coast) });
  }
  if (p === '/api/favorites' && method === 'PUT') {
    if (needAuth()) return;
    const b = await readBody(req);
    const favs = Array.isArray(b.favorites) ? [...new Set(b.favorites.slice(0, 100).map(x => clean(x, 60)).filter(Boolean))] : [];
    await db.query('DELETE FROM favorites WHERE user_id=?', [me.id]);
    for (const f of favs) await db.query('INSERT INTO favorites(user_id,coast) VALUES(?,?)', [me.id, f]);
    return send(res, 200, { favorites: favs });
  }

  /* --- الإعلان والمناطق --- */
  if (p === '/api/announcement' && method === 'GET') {
    const row = await db.one("SELECT value FROM settings WHERE key='announcement'");
    return send(res, 200, { announcement: row ? row.value : '' });
  }
  if (p === '/api/announcement' && method === 'PUT') {
    if (needAdmin()) return;
    const b = await readBody(req);
    const val = clean(b.announcement, 500);
    const exists = await db.one("SELECT key FROM settings WHERE key='announcement'");
    if (exists) await db.query("UPDATE settings SET value=? WHERE key='announcement'", [val]);
    else await db.query("INSERT INTO settings(key,value) VALUES('announcement',?)", [val]);
    return send(res, 200, { announcement: val });
  }
  if (p === '/api/regions' && method === 'GET') {
    const rows = (await db.query('SELECT id,name_ar,name_en,lat,lon FROM regions ORDER BY id')).rows;
    return send(res, 200, { regions: rows });
  }
  if (p === '/api/regions' && method === 'POST') {
    if (needAdmin()) return;
    const b = await readBody(req);
    const lat = parseFloat(b.lat), lon = parseFloat(b.lon);
    if (!clean(b.name_ar, 60) || isNaN(lat) || isNaN(lon)) return send(res, 400, { error: 'بيانات ناقصة' });
    const id = await db.insert('INSERT INTO regions(name_ar,name_en,lat,lon) VALUES(?,?,?,?)',
      [clean(b.name_ar, 60), clean(b.name_en, 60), lat, lon]);
    return send(res, 201, { id });
  }
  if ((m = p.match(/^\/api\/regions\/(\d+)$/)) && method === 'DELETE') {
    if (needAdmin()) return;
    await db.query('DELETE FROM regions WHERE id=?', [m[1]]);
    return send(res, 200, { ok: true });
  }

  /* --- بيانات البحر مع كاش مشترك يخفف الضغط --- */
  if (p === '/api/sea' && method === 'GET') {
    const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
    if (isNaN(lat) || isNaN(lon)) return send(res, 400, { error: 'lat/lon مطلوبة' });
    const key = lat.toFixed(2) + ',' + lon.toFixed(2);
    const cached = await db.one('SELECT payload,fetched_at FROM sea_cache WHERE cache_key=?', [key]);
    if (cached && Date.now() - Number(cached.fetched_at) < 30 * 60000) {
      return send(res, 200, { cached: true, data: JSON.parse(cached.payload) });
    }
    try {
      const marine = await (await fetch('https://marine-api.open-meteo.com/v1/marine?latitude=' + lat + '&longitude=' + lon +
        '&hourly=wave_height,wave_direction,wave_period,sea_surface_temperature,sea_level_height_msl,ocean_current_velocity,ocean_current_direction&timezone=Asia%2FMuscat&forecast_days=3')).json();
      let wx = null;
      try {
        wx = await (await fetch('https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
          '&current=temperature_2m,relative_humidity_2m,weather_code,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m&hourly=wind_speed_10m,pressure_msl,precipitation_probability&daily=sunrise,sunset&timezone=Asia%2FMuscat&forecast_days=3')).json();
        if (wx.error) wx = null;
      } catch (e) { wx = null; }
      const data = { marine: marine.hourly, wx, fetched_at: nowISO() };
      const exists = await db.one('SELECT cache_key FROM sea_cache WHERE cache_key=?', [key]);
      if (exists) await db.query('UPDATE sea_cache SET payload=?,fetched_at=? WHERE cache_key=?', [JSON.stringify(data), Date.now(), key]);
      else await db.query('INSERT INTO sea_cache(cache_key,payload,fetched_at) VALUES(?,?,?)', [key, JSON.stringify(data), Date.now()]);
      return send(res, 200, { cached: false, data });
    } catch (e) {
      if (cached) return send(res, 200, { cached: true, stale: true, data: JSON.parse(cached.payload) });
      return send(res, 502, { error: 'تعذّر جلب بيانات البحر' });
    }
  }

  /* --- لوحة الإدارة --- */
  if (p === '/api/admin/stats' && method === 'GET') {
    if (needAdmin()) return;
    const c = async sql => Number((await db.one(sql)).c);
    return send(res, 200, {
      users: await c('SELECT COUNT(*) AS c FROM users'),
      messages: await c('SELECT COUNT(*) AS c FROM messages'),
      catches: await c('SELECT COUNT(*) AS c FROM catches'),
      spots: await c('SELECT COUNT(*) AS c FROM spots'),
      db: db.kind,
    });
  }
  if (p === '/api/admin/users' && method === 'GET') {
    if (needAdmin()) return;
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10)));
    const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10));
    const rows = (await db.query(
      'SELECT id,name,email,is_admin,created_at,last_login FROM users ORDER BY id DESC LIMIT ? OFFSET ?',
      [limit, offset])).rows;
    return send(res, 200, { users: rows.map(u => ({ ...u, admin: !!u.is_admin })) });
  }
  if ((m = p.match(/^\/api\/admin\/users\/(\d+)$/)) && method === 'DELETE') {
    if (needAdmin()) return;
    const target = await db.one('SELECT * FROM users WHERE id=?', [m[1]]);
    if (!target) return send(res, 404, { error: 'غير موجود' });
    if (target.is_admin) return send(res, 403, { error: 'لا يمكن حذف الإدارة' });
    await db.query('DELETE FROM users WHERE id=?', [m[1]]);
    return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/api\/admin\/users\/(\d+)\/password$/)) && method === 'POST') {
    if (needAdmin()) return;
    const b = await readBody(req);
    if (String(b.password || '').length < 4) return send(res, 400, { error: 'كلمة المرور 4 أحرف على الأقل' });
    const salt = crypto.randomBytes(16).toString('hex');
    await db.query('UPDATE users SET pass_hash=?,salt=?,token_version=token_version+1 WHERE id=?',
      [await hashPass(String(b.password), salt), salt, m[1]]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/clear' && method === 'POST') {
    if (needAdmin()) return;
    const b = await readBody(req);
    if (b.what === 'messages') await db.query('DELETE FROM messages');
    else if (b.what === 'catches') await db.query('DELETE FROM catches');
    else return send(res, 400, { error: 'what غير معروف' });
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch(e => {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'خطأ في الخادم' });
  });
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

(async () => {
  await db.initWithFallback();
  await ensureSecret();
  server.listen(PORT, () => console.log('Al Bahhar server on :' + PORT + ' db=' + db.kind));
})();
