'use strict';
/* سباق البحار — API server.
   With DATABASE_URL (Neon Postgres): full persistence.
   Without it: local JSON file DB (for testing only). No secrets in code. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

const PORT = process.env.PORT || 8791;
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false } });
}
const DB_FILE = path.join(__dirname, 'local-db.json');
let local = { players: {}, results: [], rooms: {}, accounts: {}, suspicious: [], nonces: {}, sessions: {}, purchases: [], announcement: '', matchQueue: [], usernames: {}, chatReports: [], tournWeeks:{}, tournEntries:{}, tournRaces:[], tournPrizes:[] };
if (!pool && fs.existsSync(DB_FILE)) {
  try { local = Object.assign(local, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
}
function saveLocal() { if (!pool) fs.writeFileSync(DB_FILE, JSON.stringify(local)); }

async function initDb() {
  if (!pool) return;
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  await pool.query("ALTER TABLE players ADD COLUMN IF NOT EXISTS gems INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE players ADD COLUMN IF NOT EXISTS wear JSONB NOT NULL DEFAULT '{}'");
  await pool.query("ALTER TABLE players ADD COLUMN IF NOT EXISTS adventure JSONB NOT NULL DEFAULT '{}'");
  await pool.query("ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_until BIGINT NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_claim_day TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE purchases ADD COLUMN IF NOT EXISTS gems INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE purchases ADD COLUMN IF NOT EXISTS amount_usd REAL");
  await pool.query("ALTER TABLE purchases ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT ''");
  // v4.2 email verification (additive only; existing accounts stay verified)
  await pool.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE");
  await pool.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_code_hash TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_expires BIGINT NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_attempts INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_sent_at BIGINT NOT NULL DEFAULT 0");
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 900000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
const clean = (v, max) => String(v == null ? '' : v).slice(0, max || 40);

async function syncPlayer(p) {
  const row = { pid: clean(p.pid, 64), name: clean(p.name, 20),
    coins: Math.max(0, Math.min(1e9, +p.coins || 0)),
    owned: Array.isArray(p.owned) ? p.owned.slice(0, 20) : [0],
    gems: Math.max(0, Math.min(1e6, +p.gems || 0)), wear: (p.wear&&typeof p.wear==='object')?p.wear:{}, adventure: (p.adv&&typeof p.adv==='object')?p.adv:{},
    sel: +p.sel || 0, unlockedStage: Math.max(1, Math.min(24, +p.unlockedStage || 1)),
    stars: p.stars || {}, best: p.best || {}, up: p.up || {}, email: clean(p.email,80).toLowerCase(), xp:+p.xp||0, wins:+(p.stats&&p.stats.wins)||0, races:+(p.stats&&p.stats.races)||0, points:+p.points||(+p.xp||0), boat:Math.max(0,Math.min(19,+p.sel||0)), isAdmin:!!(ADMIN_EMAIL&&clean(p.email,80).toLowerCase()===ADMIN_EMAIL), vipUntil:Math.max(0,+p.vipUntil||0) };
  if (!row.pid) throw new Error('pid required');
  if (pool) {
    await pool.query(
      `INSERT INTO players(pid,name,coins,owned,sel,unlocked_stage,stars,best,upgrades,email,xp,wins,races,points,boat,is_admin,gems,wear,adventure,vip_until)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT(pid) DO UPDATE SET name=$2,coins=$3,owned=$4,sel=$5,
         unlocked_stage=$6,stars=$7,best=$8,upgrades=$9,email=$10,xp=$11,wins=$12,races=$13,points=$14,boat=$15,is_admin=$16,gems=$17,wear=$18,adventure=$19,vip_until=GREATEST(COALESCE(players.vip_until,0),$20),updated_at=now()`,
      [row.pid, row.name, row.coins, JSON.stringify(row.owned), row.sel,
       row.unlockedStage, JSON.stringify(row.stars), JSON.stringify(row.best),
       JSON.stringify(row.up), row.email, row.xp, row.wins, row.races, row.points, row.boat, row.isAdmin,
       row.gems, JSON.stringify(row.wear), JSON.stringify(row.adventure), row.vipUntil]);
    for (const [stage, time] of Object.entries(row.best)) {
      await pool.query(
        `INSERT INTO race_results(pid,stage,time_seconds)
         SELECT $1,$2,$3 WHERE NOT EXISTS
           (SELECT 1 FROM race_results WHERE pid=$1 AND stage=$2 AND time_seconds<=$3)`,
        [row.pid, +stage, +time]);
    }
  } else {
    row.vipUntil=Math.max(row.vipUntil,(local.players[row.pid]||{}).vipUntil||0);
    row.vipClaimDay=(local.players[row.pid]||{}).vipClaimDay||'';
    local.players[row.pid] = row;
    for (const [stage, time] of Object.entries(row.best)) {
      const ex = local.results.find(r => r.pid === row.pid && r.stage === +stage);
      if (!ex) local.results.push({ pid: row.pid, stage: +stage, time: +time });
      else if (+time < ex.time) ex.time = +time;
    }
    saveLocal();
  }
  return row;
}

/* ---------- anti-cheat ---------- */
const rateMap=new Map();
function rateLimited(key,limit,windowMs){const now=Date.now();
  const arr=(rateMap.get(key)||[]).filter(t=>now-t<windowMs);arr.push(now);rateMap.set(key,arr);
  return arr.length>limit;}
function stageLen(n){return Math.round((900+n*70)*2.1*(1.20+n*0.015));} // v4.0 stages longer gradually (2475m..8452m)
function onlineLen(n){return Math.round(stageLen(n)*1.5);} // v4.0 online long distance: +50% over stage
const ISLAND_LENS=[2520,3352,4250,5216,6451,7980]; // v4.0 adventure islands
const ISLAND_CHESTS=[5,6,7,8,9,10];
function stageGates(n){const f=1.20+n*0.015;return Math.round((6+Math.floor(n*0.45))*(1+(f-1)*0.55));}
function validateResult(b){
  const stage=+b.stage,time=+b.time,dist=+b.dist,avg=+b.avgSpeed,max=+b.maxSpeed;
  const coins=+b.coins||0,gates=+b.gates||0,pos=+b.position||0;
  if(!(stage>=1&&stage<=24))return 'bad stage';
  if(!(time>=8&&time<=900))return 'impossible time';
  const adv=(b.adv==null?null:+b.adv);
  const len=b.online?onlineLen(stage):(adv!=null&&adv>=0&&adv<6?ISLAND_LENS[adv]:stageLen(stage));
  if(Math.abs(dist-len)>2)return 'teleport: distance mismatch';
  const isAdm=!!(ADMIN_EMAIL&&String(b.email||'').toLowerCase()===ADMIN_EMAIL);
  const realAvg=len/time;
  if(Math.abs(avg-realAvg)>Math.max(2,realAvg*0.15))return 'speed mismatch';
  // fastest legit: admin golden boat turbo ceiling ~220; normal ~90
  if(!(max>0&&max<=320))return 'impossible max speed';
  if(realAvg>(isAdm?320:200))return 'impossible average speed';
  const maxGates=b.online?Math.round(stageGates(stage)*1.35)+1
    :(adv!=null&&adv>=0&&adv<6?5+adv:stageGates(stage));
  const chestCoins=(adv!=null&&adv>=0&&adv<6)?120*ISLAND_CHESTS[adv]:0;
  if(coins<0||coins>Math.floor(len/90)*10+25*maxGates+chestCoins)return 'impossible coins';
  if(gates<0||gates>maxGates)return 'impossible gates';
  if(pos<1||pos>4)return 'bad position';
  const boat=+b.boat||0;
  if(!(boat>=0&&boat<=19))return 'bad boat'; // 20 boats since v3.8
  // checkpoints (3.1+ clients always send 0/25/50/75/100%): monotonic,
  // evenly spaced, and no segment faster than a legit turbo boat
  if(b.checkpoints!=null){
    const cp=b.checkpoints;
    if(!Array.isArray(cp)||cp.length<3||cp.length>12)return 'bad checkpoints';
    let pd=-1,pt=-1;
    for(const c of cp){const d=+c.d,t=+c.t;
      if(!(d>=0&&d<=len+2&&t>=0&&t<=time+1))return 'checkpoint out of range';
      if(d<pd||t<pt)return 'checkpoint not monotonic';
      if(pd>=0&&t>pt&&(d-pd)/(t-pt)>(isAdm?340:110))return 'checkpoint segment too fast';
      if(pd>=0&&d-pd>len*0.45)return 'checkpoint gap too large';
      pd=d;pt=t;}
    if(Math.abs(pd-len)>2)return 'checkpoint finish mismatch';
    if(Math.abs(pt-time)>Math.max(2,time*0.1))return 'checkpoint time mismatch';
  }
  if(!b.nonce||String(b.nonce).length<8)return 'missing nonce';
  return null;
}
const ADMIN_EMAIL=(process.env.ADMIN_EMAIL||'').trim().toLowerCase();
async function isAdminAccount(email){
  if(!email)return false;
  if(ADMIN_EMAIL&&email===ADMIN_EMAIL)return true;
  if(pool){const q=await pool.query('SELECT role FROM accounts WHERE email=$1',[email]);
    return !!(q.rows[0]&&q.rows[0].role==='admin');}
  const a=local.accounts[email];return !!(a&&a.role==='admin');
}
async function flagSuspicious(pid,email,stage,reason,payload){
  try{
    // v4.3: the admin (Speed Mode, fastest by design) is NEVER flagged suspicious
    email=clean(email||'',80).toLowerCase();
    if(await isAdminAccount(email))return;
    if(pid){
      if(pool){const q=await pool.query("SELECT 1 FROM players p LEFT JOIN accounts a ON a.email=p.email WHERE p.pid=$1 AND (p.is_admin=TRUE OR a.role='admin' OR ($2<>'' AND LOWER(COALESCE(p.email,''))=$2))",[pid,ADMIN_EMAIL]);
        if(q.rows.length)return;}
      else{const pl=local.players[pid];if(pl&&isAdminEmail(pl.email))return;}
    }
    if(pool)await pool.query('INSERT INTO suspicious_results(pid,email,stage,time_seconds,reason,payload) VALUES($1,$2,$3,$4,$5,$6)',
      [pid||'',email||'',+stage||null,null,reason,JSON.stringify(payload||{})]);
    else{local.suspicious.push({pid,email,stage:+stage,reason,at:Date.now()});saveLocal();}
  }catch(e){}
}
function isAdminEmail(email){email=String(email||'').toLowerCase();
  return !!((ADMIN_EMAIL&&email===ADMIN_EMAIL)||roleFor(email,(local.accounts[email]||{}).role)==='admin');}
async function submitResult(b,ip){
  const pid=clean(b.pid,64),email=clean(b.email,80).toLowerCase();
  if(!pid)throw Object.assign(new Error('pid required'),{code:400});
  if(rateLimited('res:'+pid,30,60000)||rateLimited('ip:'+ip,120,60000))
    throw Object.assign(new Error('rate limited'),{code:429});
  const admin=await isAdminAccount(email);
  if(admin)return {verified:true,admin:true,counted:false}; // v4.3 admin speed is by design, never suspicious, never ranked
  const reason=validateResult(b);
  // non-admin claiming admin-level speed is suspicious
  const speedReason=(!admin&&+b.maxSpeed>95)?'admin speed without admin role':null;
  const bad=reason||speedReason;
  if(bad){
    if(pool)await pool.query('INSERT INTO suspicious_results(pid,email,stage,time_seconds,reason,payload) VALUES($1,$2,$3,$4,$5,$6)',
      [pid,email,+b.stage||null,+b.time||null,bad,JSON.stringify(b)]).catch(()=>{});
    else{local.suspicious.push({pid,email,stage:+b.stage,time:+b.time,reason:bad,at:Date.now()});saveLocal();}
    throw Object.assign(new Error('rejected: '+bad),{code:422});
  }
  if(pool){
    const dup=await pool.query('SELECT id FROM race_results WHERE nonce=$1',[String(b.nonce)]);
    if(dup.rows.length)throw Object.assign(new Error('duplicate/replay'),{code:409});
    await pool.query(`INSERT INTO race_results(pid,stage,time_seconds,position,verified,nonce,avg_speed,max_speed,coins,gates,boat)
      VALUES($1,$2,$3,$4,TRUE,$5,$6,$7,$8,$9,$10)`,
      [pid,+b.stage,+b.time,+b.position,String(b.nonce),+b.avgSpeed,+b.maxSpeed,+b.coins||0,+b.gates||0,+b.boat||0]);
  }else{
    if(local.nonces[b.nonce])throw Object.assign(new Error('duplicate/replay'),{code:409});
    local.nonces[b.nonce]=Date.now();
    local.results.push({pid,stage:+b.stage,time:+b.time,position:+b.position,verified:true,
      nonce:String(b.nonce),avgSpeed:+b.avgSpeed,maxSpeed:+b.maxSpeed,coins:+b.coins||0,gates:+b.gates||0,boat:+b.boat||0});
    saveLocal();
  }
  return {verified:true,admin};
}

async function leaderboard() {
  if (pool) {
    const q = await pool.query(
      `SELECT p.name, p.email, p.coins, p.xp, p.wins, p.races, p.points, p.boat, FALSE AS is_admin,
              r.stage, MIN(r.time_seconds) AS time
       FROM race_results r JOIN players p ON p.pid=r.pid LEFT JOIN accounts a ON a.email=p.email
       WHERE r.verified=TRUE AND COALESCE(a.role,'')<>'admin'
         AND ($1='' OR LOWER(COALESCE(p.email,''))<>$1)
       GROUP BY p.pid,p.name,p.email,p.coins,p.xp,p.wins,p.races,p.points,p.boat,a.role,r.stage
       ORDER BY p.points DESC, time ASC LIMIT 30`,[ADMIN_EMAIL]);
    return q.rows.map(r => ({ name: r.name || 'لاعب', stage: r.stage, time: +r.time,
      coins:+r.coins||0, xp:+r.xp||0, wins:+r.wins||0, races:+r.races||0,
      points:+r.points||0, boat:+r.boat||0, isAdmin:!!r.is_admin, verified:true }));
  }
  return local.results.filter(r=>r.verified&&!isAdminEmail((local.players[r.pid]||{}).email)).slice().sort((a,b)=>(((local.players[b.pid]||{}).points||0)-((local.players[a.pid]||{}).points||0))||a.time-b.time).slice(0,30)
    .map(r => { const p=local.players[r.pid]||{}; return { name:p.name||'لاعب', stage:r.stage, time:r.time,
      coins:p.coins||0, xp:p.xp||0, wins:p.wins||0, races:p.races||0, points:p.points||0,
      boat:(r.boat!=null?r.boat:p.boat)||0, isAdmin:!!((local.accounts[p.email]||{}).role==='admin'), verified:true }; });
}
const validEmail=e=>/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
function hashPw(password,salt){return crypto.scryptSync(String(password),salt,64).toString('hex');}

/* ---------- email verification code (v4.2) ----------
   يُفعَّل الإرسال عند ضبط MAIL_FROM مع واحد من: RESEND_API_KEY أو
   SENDGRID_API_KEY أو SMTP_HOST (+SMTP_PORT/SMTP_USER/SMTP_PASS).
   دون ضبطها لا يُنشأ حساب إيميل مباشرة أبداً: يُطلب من اللاعب الدخول
   بـGoogle (الأساسي). MAIL_OUTBOX_FILE وضع اختبار يكتب الرسائل في ملف. */
const MAIL_FROM=(process.env.MAIL_FROM||'').trim();
const mailConfigured=()=>!!(MAIL_FROM&&(process.env.RESEND_API_KEY||process.env.SENDGRID_API_KEY||process.env.SMTP_HOST||process.env.MAIL_OUTBOX_FILE));
async function sendMail(to,subject,text){
  if(process.env.MAIL_OUTBOX_FILE){
    fs.appendFileSync(process.env.MAIL_OUTBOX_FILE,JSON.stringify({to,from:MAIL_FROM,subject,text,at:new Date().toISOString()})+'\n');
    return true;
  }
  if(process.env.RESEND_API_KEY){
    const r=await fetch('https://api.resend.com/emails',{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.RESEND_API_KEY},
      body:JSON.stringify({from:MAIL_FROM,to:[to],subject,text})});
    if(!r.ok)throw new Error('resend '+r.status);
    return true;
  }
  if(process.env.SENDGRID_API_KEY){
    const r=await fetch('https://api.sendgrid.com/v3/mail/send',{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.SENDGRID_API_KEY},
      body:JSON.stringify({personalizations:[{to:[{email:to}]}],
        from:{email:(MAIL_FROM.match(/<([^>]+)>/)||[null,MAIL_FROM])[1]},subject,
        content:[{type:'text/plain',value:text}]})});
    if(!r.ok)throw new Error('sendgrid '+r.status);
    return true;
  }
  if(process.env.SMTP_HOST)return smtpSend(to,subject,text);
  throw new Error('mail not configured');
}
function smtpSend(to,subject,text){
  const host=process.env.SMTP_HOST,port=parseInt(process.env.SMTP_PORT||'587',10);
  const user=process.env.SMTP_USER||'',pass=process.env.SMTP_PASS||'';
  const fromAddr=(MAIL_FROM.match(/<([^>]+)>/)||[null,MAIL_FROM])[1];
  const msg=['From: '+MAIL_FROM,'To: '+to,
    'Subject: =?UTF-8?B?'+Buffer.from(subject).toString('base64')+'?=',
    'MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64','',
    Buffer.from(text).toString('base64').replace(/(.{76})/g,'$1\r\n')].join('\r\n');
  return new Promise((resolve,reject)=>{
    let sock,buf='',waiter=null,done=false;
    const fail=e=>{if(!done){done=true;try{sock.destroy();}catch(_){}reject(e);}};
    const timer=setTimeout(()=>fail(new Error('smtp timeout')),20000);
    function onData(d){buf+=d.toString();const lines=buf.split('\r\n');
      for(let i=0;i<lines.length-1;i++){if(/^\d{3} /.test(lines[i])){
        const line=lines[i];buf=lines.slice(i+1).join('\r\n');
        if(waiter){const w=waiter;waiter=null;w(line);}return;}}}
    const readReply=()=>new Promise(r=>{waiter=r;});
    const cmd=async c=>{sock.write(c+'\r\n');return readReply();};
    const expect=(line,codes)=>{if(!codes.includes(parseInt(line.slice(0,3),10)))throw new Error('smtp: '+line);};
    async function session(){
      expect(await readReply(),[220]);
      expect(await cmd('EHLO boat-race'),[250]);
      if(port!==465&&process.env.SMTP_SECURE!=='1'){
        expect(await cmd('STARTTLS'),[220]);
        sock.removeListener('data',onData);
        sock=tls.connect({socket:sock,servername:host});
        sock.on('data',onData);sock.on('error',fail);
        await new Promise((r,j)=>{sock.once('secureConnect',r);sock.once('error',j);});
        expect(await cmd('EHLO boat-race'),[250]);
      }
      if(user){expect(await cmd('AUTH LOGIN'),[334]);
        expect(await cmd(Buffer.from(user).toString('base64')),[334]);
        expect(await cmd(Buffer.from(pass).toString('base64')),[235]);}
      expect(await cmd('MAIL FROM:<'+fromAddr+'>'),[250]);
      expect(await cmd('RCPT TO:<'+to+'>'),[250,251]);
      expect(await cmd('DATA'),[354]);
      sock.write(msg+'\r\n.\r\n');
      expect(await readReply(),[250]);
      try{await cmd('QUIT');}catch(e){}
      clearTimeout(timer);done=true;sock.end();resolve(true);
    }
    sock=(port===465||process.env.SMTP_SECURE==='1')
      ?tls.connect({host,port,servername:host}):net.connect({host,port});
    sock.on('data',onData);sock.on('error',fail);
    session().catch(fail);
  });
}
const codeHash=(email,code)=>crypto.createHmac('sha256',
  process.env.VERIFY_SECRET||process.env.GOOGLE_CLIENT_SECRET||'boat-race-verify')
  .update(email+':'+code).digest('hex');
async function getAccount(email){
  if(pool){const q=await pool.query('SELECT * FROM accounts WHERE email=$1',[email]);return q.rows[0]||null;}
  return local.accounts[email]||null;
}
async function saveVerify(email,fields){
  if(pool)await pool.query(
    'UPDATE accounts SET verify_code_hash=$1,verify_expires=$2,verify_attempts=$3,verify_sent_at=$4,updated_at=now() WHERE email=$5',
    [fields.hash,fields.expires,fields.attempts,fields.sentAt,email]);
  else{const a=local.accounts[email];if(a){a.verify_code_hash=fields.hash;a.verify_expires=fields.expires;
    a.verify_attempts=fields.attempts;a.verify_sent_at=fields.sentAt;saveLocal();}}
}
/* يولّد رمز 6 أرقام، يحفظ بصمته فقط، ويرسله. إعادة الإرسال بعد 60 ثانية. */
async function issueVerifyCode(email,name){
  const acc=await getAccount(email);
  const lastSent=acc?+(acc.verify_sent_at||0):0;
  if(Date.now()-lastSent<60000)return {sent:false,cooldown:true};
  const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  await saveVerify(email,{hash:codeHash(email,code),expires:Date.now()+15*60*1000,attempts:0,sentAt:Date.now()});
  const subject='رمز تأكيد حسابك في سباق البحار 🚤';
  const text='أهلاً '+(name||'')+'،\n\nرمز تأكيد إيميلك في لعبة سباق البحار هو:\n\n'+code+
    '\n\nالرمز صالح 15 دقيقة. أدخله داخل اللعبة لإتمام إنشاء حسابك.\n'+
    'إن لم تطلب هذا الرمز فتجاهل هذه الرسالة.\n\n'+
    'Your Sailor Boat Race verification code is: '+code+' (valid 15 minutes).';
  await sendMail(email,subject,text);
  return {sent:true};
}
function pwMatches(password,acc){
  if(!acc||!acc.salt||!acc.password_hash)return false;
  const calc=hashPw(password,acc.salt);
  return calc.length===acc.password_hash.length&&
    crypto.timingSafeEqual(Buffer.from(calc),Buffer.from(acc.password_hash));
}
async function authAccount(b,register){
  const email=clean(b.email,80).trim().toLowerCase(), password=String(b.password||'');
  if(!validEmail(email)) throw Object.assign(new Error('invalid email'),{code:400});
  if(password.length<6) throw Object.assign(new Error('password too short'),{code:400});
  const acc=await getAccount(email);
  if(register){
    // لا حساب إيميل مباشرة دون تأكيد: إن لم تُضبط خدمة الإرسال، Google هو الطريق.
    if(!mailConfigured())throw Object.assign(new Error('email verification not configured'),
      {code:503,mailNotConfigured:true});
    if(acc&&acc.email_verified!==false)
      throw Object.assign(new Error('email already registered'),{code:409});
    const salt=crypto.randomBytes(16).toString('hex'),name=clean(b.name,20);
    if(acc){ // حساب غير مؤكد سابق: حدّث كلمة السر والاسم ثم أرسل رمزاً جديداً
      if(pool)await pool.query('UPDATE accounts SET name=$1,salt=$2,password_hash=$3,updated_at=now() WHERE email=$4',
        [name,salt,hashPw(password,salt),email]);
      else{acc.name=name;acc.salt=salt;acc.password_hash=hashPw(password,salt);saveLocal();}
    }else{
      const pid=clean(b.pid,64)||('p'+crypto.randomBytes(6).toString('hex'));
      if(pool)await pool.query(
        'INSERT INTO accounts(email,pid,name,salt,password_hash,email_verified) VALUES($1,$2,$3,$4,$5,FALSE)',
        [email,pid,name,salt,hashPw(password,salt)]);
      else{local.accounts[email]={email,pid,name,salt,password_hash:hashPw(password,salt),email_verified:false};saveLocal();}
    }
    try{await issueVerifyCode(email,name);}
    catch(e){throw Object.assign(new Error('verification email failed'),
      {code:502,verificationRequired:true,email});}
    return {verificationRequired:true,email};
  }
  if(!acc) throw Object.assign(new Error('account not found'),{code:404});
  if(acc.suspended) throw Object.assign(new Error('account suspended'),{code:403});
  if(!pwMatches(password,acc)) throw Object.assign(new Error('wrong password'),{code:401});
  if(acc.email_verified===false){
    if(!mailConfigured())throw Object.assign(new Error('email verification not configured'),
      {code:503,mailNotConfigured:true,verificationRequired:true,email});
    try{await issueVerifyCode(email,acc.name||'');}catch(e){}
    throw Object.assign(new Error('email not verified'),{code:403,verificationRequired:true,email});
  }
  return {email,pid:acc.pid,name:acc.name||''};
}
async function verifyEmailCode(b){
  const email=clean(b.email,80).trim().toLowerCase(),code=clean(b.code,10).trim();
  if(!validEmail(email)||!/^\d{6}$/.test(code))
    throw Object.assign(new Error('invalid code'),{code:400});
  const acc=await getAccount(email);
  if(!acc)throw Object.assign(new Error('account not found'),{code:404});
  if(acc.suspended)throw Object.assign(new Error('account suspended'),{code:403});
  if(acc.email_verified!==false)return {email,pid:acc.pid,name:acc.name||''};
  const attempts=+(acc.verify_attempts||0);
  if(attempts>=5)throw Object.assign(new Error('too many attempts'),{code:429,verificationRequired:true,email});
  if(!acc.verify_code_hash||+(acc.verify_expires||0)<Date.now())
    throw Object.assign(new Error('code expired'),{code:410,verificationRequired:true,email});
  const calc=codeHash(email,code);
  const ok=calc.length===String(acc.verify_code_hash).length&&
    crypto.timingSafeEqual(Buffer.from(calc),Buffer.from(String(acc.verify_code_hash)));
  if(!ok){
    await saveVerify(email,{hash:acc.verify_code_hash,expires:+acc.verify_expires,
      attempts:attempts+1,sentAt:+(acc.verify_sent_at||0)});
    throw Object.assign(new Error('wrong code'),{code:401,verificationRequired:true,email,
      attemptsLeft:Math.max(0,4-attempts)});
  }
  if(pool)await pool.query(
    "UPDATE accounts SET email_verified=TRUE,verify_code_hash='',verify_expires=0,verify_attempts=0,updated_at=now() WHERE email=$1",[email]);
  else{acc.email_verified=true;acc.verify_code_hash='';acc.verify_expires=0;acc.verify_attempts=0;saveLocal();}
  return {email,pid:acc.pid,name:acc.name||''};
}
async function resendVerifyCode(b){
  const email=clean(b.email,80).trim().toLowerCase(),password=String(b.password||'');
  if(!validEmail(email))throw Object.assign(new Error('invalid email'),{code:400});
  if(!mailConfigured())throw Object.assign(new Error('email verification not configured'),
    {code:503,mailNotConfigured:true});
  const acc=await getAccount(email);
  if(!acc||acc.email_verified!==false||!pwMatches(password,acc))
    throw Object.assign(new Error('cannot resend'),{code:401});
  const r=await issueVerifyCode(email,acc.name||'');
  return {email,sent:!!r.sent,cooldown:!!r.cooldown};
}


/* ---------- sessions, Google sign-in, admin panel, matchmaking ---------- */
function roleFor(email,stored){return (ADMIN_EMAIL&&email===ADMIN_EMAIL)||stored==='admin'?'admin':'player';}
async function createSession(email,pid){
  const token=crypto.randomBytes(32).toString('hex');
  const hash=crypto.createHash('sha256').update(token).digest('hex');
  const expires=new Date(Date.now()+30*24*3600*1000);
  if(pool)await pool.query('INSERT INTO sessions(token_hash,email,pid,expires_at) VALUES($1,$2,$3,$4)',[hash,email,pid,expires]);
  else{local.sessions[hash]={email,pid,expires:expires.getTime()};saveLocal();}
  return token;
}
async function sessionUser(req){
  const m=String(req.headers.authorization||'').match(/^Bearer\s+(.+)$/);if(!m)return null;
  const hash=crypto.createHash('sha256').update(m[1]).digest('hex');
  let sess=null;
  if(pool){const q=await pool.query('SELECT * FROM sessions WHERE token_hash=$1 AND expires_at>now()',[hash]);sess=q.rows[0];}
  else{sess=local.sessions[hash];if(sess&&sess.expires<Date.now())sess=null;}
  if(!sess)return null;
  let acc=null;
  if(pool){const q=await pool.query('SELECT * FROM accounts WHERE email=$1',[sess.email]);acc=q.rows[0];}
  else acc=local.accounts[sess.email];
  if(!acc)return null;
  if(acc.suspended)return {suspended:true,email:sess.email,pid:sess.pid||acc.pid};
  return {email:sess.email,pid:sess.pid||acc.pid,name:acc.name||'',role:roleFor(sess.email,acc.role),provider:acc.auth_provider||'email'};
}
async function requireAdmin(req,res){
  const u=await sessionUser(req);
  // Separate admin panel/APIs: only the configured admin Google/email account.
  if(!u||u.suspended||!ADMIN_EMAIL||u.email!==ADMIN_EMAIL){
    send(res,403,{error:u&&u.suspended?'account suspended':'admin only'});return null;}
  return u;
}
async function suspendedCheck(req,pid,email){
  const u=await sessionUser(req).catch(()=>null);
  if(u&&u.suspended)return true;
  const em=clean(email||(u&&u.email)||'',80).toLowerCase();
  if(pool){
    const q=await pool.query('SELECT suspended FROM accounts WHERE ($1<>\'\' AND email=$1) OR ($2<>\'\' AND pid=$2)',[em,clean(pid,64)]);
    return q.rows.some(r=>r.suspended);
  }
  return Object.values(local.accounts).some(a=>a.suspended&&((em&&a.email===em)||(pid&&a.pid===pid)));
}
let googleCerts=null,googleCertsAt=0;
async function verifyGoogleIdToken(idToken){
  const clientIds=(process.env.GOOGLE_CLIENT_ID||'').split(',').map(x=>x.trim()).filter(Boolean);
  if(!clientIds.length)throw Object.assign(new Error('google oauth not configured'),{code:503});
  const parts=String(idToken||'').split('.');if(parts.length!==3)throw Object.assign(new Error('bad google token'),{code:401});
  const head=JSON.parse(Buffer.from(parts[0],'base64url').toString());
  const payload=JSON.parse(Buffer.from(parts[1],'base64url').toString());
  if(head.alg!=='RS256')throw Object.assign(new Error('bad google token alg'),{code:401});
  if(!googleCerts||Date.now()-googleCertsAt>3600000){
    const r=await fetch('https://www.googleapis.com/oauth2/v3/certs');
    if(!r.ok)throw Object.assign(new Error('google certs unavailable'),{code:503});
    googleCerts=await r.json();googleCertsAt=Date.now();
  }
  const jwk=(googleCerts.keys||[]).find(k=>k.kid===head.kid);
  if(!jwk)throw Object.assign(new Error('google key not found'),{code:401});
  const key=crypto.createPublicKey({key:jwk,format:'jwk'});
  const ok=crypto.verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),key,Buffer.from(parts[2],'base64url'));
  if(!ok)throw Object.assign(new Error('bad google signature'),{code:401});
  if(!['accounts.google.com','https://accounts.google.com'].includes(payload.iss))throw Object.assign(new Error('bad google issuer'),{code:401});
  if(!clientIds.includes(payload.aud))throw Object.assign(new Error('bad google audience'),{code:401});
  if(!payload.exp||payload.exp*1000<Date.now())throw Object.assign(new Error('google token expired'),{code:401});
  if(!payload.email||payload.email_verified!==true&&payload.email_verified!=='true')throw Object.assign(new Error('google email not verified'),{code:401});
  return payload;
}
async function googleAccount(payload,fallbackPid){
  const email=clean(payload.email,80).trim().toLowerCase(),sub=clean(payload.sub,128),name=clean(payload.name,20);
  const role=roleFor(email);
  if(pool){
    let q=await pool.query('SELECT * FROM accounts WHERE google_sub=$1 OR email=$2',[sub,email]);
    let acc=q.rows[0];
    if(acc&&acc.suspended)throw Object.assign(new Error('account suspended'),{code:403});
    if(!acc){
      const pid=clean(fallbackPid,64)||('p'+crypto.randomBytes(6).toString('hex'));
      await pool.query("INSERT INTO accounts(email,pid,name,salt,password_hash,role,google_sub,auth_provider,email_verified) VALUES($1,$2,$3,'','',$4,$5,'google',TRUE)",
        [email,pid,name,role,sub]);
      acc={email,pid,name,role};
    }else{
      await pool.query('UPDATE accounts SET google_sub=$1,auth_provider=$2,role=$3,email_verified=TRUE,name=CASE WHEN $4<>\'\' THEN $4 ELSE name END,updated_at=now() WHERE email=$5',
        [sub,'google',role,name,acc.email]);
      acc.role=role;if(name)acc.name=name;
    }
    const session=await createSession(acc.email,acc.pid);
    return {email:acc.email,pid:acc.pid,name:acc.name||name,role,session,provider:'google'};
  }
  let acc=Object.values(local.accounts).find(a=>a.google_sub===sub)||local.accounts[email];
  if(acc&&acc.suspended)throw Object.assign(new Error('account suspended'),{code:403});
  if(!acc){
    const pid=clean(fallbackPid,64)||('p'+crypto.randomBytes(6).toString('hex'));
    acc={email,pid,name,salt:'',password_hash:'',role,google_sub:sub,auth_provider:'google',email_verified:true};
    local.accounts[email]=acc;
  }else{acc.google_sub=sub;acc.auth_provider='google';acc.role=role;acc.email_verified=true;if(name)acc.name=name;}
  saveLocal();
  const session=await createSession(acc.email,acc.pid);
  return {email:acc.email,pid:acc.pid,name:acc.name||name,role,session,provider:'google'};
}
/* OAuth state is stateless + HMAC-signed (not kept in memory): Render free
   sleeps/restarts between /start and Google's callback, which used to lose
   the in-memory Map and show {"error":"bad oauth state"}. The signing key
   comes from env already on the server, so state survives restarts. */
const oauthStateKey=process.env.OAUTH_STATE_SECRET||process.env.GOOGLE_CLIENT_SECRET||crypto.randomBytes(32).toString('hex');
function makeOAuthState(web,admin){
  const payload=Buffer.from(JSON.stringify({exp:Date.now()+30*60*1000,web:!!web,admin:!!admin,
    n:crypto.randomBytes(12).toString('hex')})).toString('base64url');
  const sig=crypto.createHmac('sha256',oauthStateKey).update(payload).digest('base64url');
  return payload+'.'+sig;
}
function parseOAuthState(state){
  const parts=String(state||'').split('.');
  if(parts.length!==2)return null;
  const expected=crypto.createHmac('sha256',oauthStateKey).update(parts[0]).digest('base64url');
  const a=Buffer.from(parts[1]),b=Buffer.from(expected);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return null;
  try{const st=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
    if(!st||st.exp<Date.now())return null;return st;}catch(e){return null;}
}
function sendOAuthRetry(res){
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
  res.end(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>سباق البحار</title>
<style>body{margin:0;font-family:system-ui,Tahoma,Arial,sans-serif;background:linear-gradient(180deg,#e8f7ff,#fff8ec);color:#073b5c;text-align:center;padding:48px 20px}
a{display:inline-block;margin:10px;padding:14px 28px;border-radius:14px;background:#0284c7;color:#fff;text-decoration:none;font-size:1.1rem;font-weight:700}
a.alt{background:#fff;color:#0369a1;border:2px solid #0284c7}</style></head><body>
<h1>⛵ سباق البحار</h1><p>انتهت جلسة الدخول أو تأخرت. اضغط الزر وحاول مرة أخرى، سيعمل مباشرة.</p>
<a href="/api/auth/google/start?return=admin">دخول لوحة التحكم بـ Google</a><br>
<a class="alt" href="/api/auth/google/start?return=web">دخول اللعبة بـ Google</a>
</body></html>`);
}
function publicBase(req){return (process.env.PUBLIC_BASE_URL||('https://'+req.headers.host)).replace(/\/$/,'');}
async function adminOverview(){
  if(pool){
    const players=await pool.query(`SELECT p.pid,p.name,p.email,p.coins,COALESCE(p.gems,0) AS gems,COALESCE(p.wear,'{}'::jsonb) AS wear,p.unlocked_stage AS "unlockedStage",p.boat,p.points,p.wins,p.races,(a.role='admin' OR p.email=$1) AS "isAdmin"
      FROM players p LEFT JOIN accounts a ON a.email=p.email ORDER BY p.points DESC LIMIT 200`,[ADMIN_EMAIL]);
    const verified=await pool.query(`SELECT r.id,r.nonce,r.pid,r.stage,r.time_seconds AS time,r.verified,COALESCE(p.name,'') AS name
      FROM race_results r LEFT JOIN players p ON p.pid=r.pid WHERE r.verified=TRUE ORDER BY r.created_at DESC LIMIT 50`);
    const suspicious=await pool.query(`SELECT s.id,s.pid,s.email,s.stage,s.time_seconds AS time,s.reason FROM suspicious_results s
      WHERE ($1='' OR LOWER(COALESCE(s.email,''))<>$1)
        AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.email=s.email AND a.role='admin')
        AND NOT EXISTS (SELECT 1 FROM players p WHERE p.pid=s.pid AND p.is_admin=TRUE)
      ORDER BY s.created_at DESC LIMIT 50`,[ADMIN_EMAIL]);
    const rooms=await pool.query('SELECT code,host_pid AS host,stage,status FROM rooms ORDER BY created_at DESC LIMIT 50');
    const purchases=await pool.query('SELECT id,pid,product_id AS product,coins FROM purchases ORDER BY created_at DESC LIMIT 50');
    const ann=await pool.query("SELECT value FROM game_settings WHERE key='announcement'");
    let chatReports=[];try{const cr=await pool.query('SELECT id,code,reporter_pid AS "reporterPid",reporter_name AS "reporterName",reported_pid AS "reportedPid",reported_name AS "reportedName",reason,created_at AS at FROM chat_reports ORDER BY created_at DESC LIMIT 50');chatReports=cr.rows;}catch(e){chatReports=chatReportsMem;}
    const accounts=await pool.query(`SELECT email,pid,name,CASE WHEN email=$1 THEN 'admin' ELSE role END AS role,COALESCE(username,'') AS username,
      COALESCE(suspended,FALSE) AS suspended FROM accounts ORDER BY created_at DESC LIMIT 200`,[ADMIN_EMAIL]);
    return {players:players.rows,accounts:accounts.rows,verified:verified.rows,suspicious:suspicious.rows,rooms:rooms.rows,purchases:purchases.rows,chatReports,
      announcement:ann.rows[0]?ann.rows[0].value:'',status:{db:'postgres'}};
  }
  return {players:Object.values(local.players).map(p=>({...p,isAdmin:roleFor(p.email,(local.accounts[p.email]||{}).role)==='admin'})),
    accounts:Object.values(local.accounts).map(a=>({email:a.email,pid:a.pid,name:a.name||'',role:roleFor(a.email,a.role),username:a.username||'',suspended:!!a.suspended})),
    verified:local.results.filter(r=>r.verified).slice(-50).reverse().map(r=>({...r,name:(local.players[r.pid]||{}).name||''})),
    suspicious:local.suspicious.filter(r=>!isAdminEmail(r.email)&&!isAdminEmail((local.players[r.pid]||{}).email)).slice(-50).reverse(),
    rooms:Object.values(local.rooms),purchases:local.purchases||[],chatReports:(local.chatReports||chatReportsMem),announcement:local.announcement||'',status:{db:'local-json'}};
}


/* ---------- live online matchmaking (real players only, no computer/ghost) ----------
   Presence queue + race state in memory (single Render instance); rooms/players
   are also persisted to Postgres for the admin panel. A player is matched ONLY
   with another real online player who is actively searching right now. If nobody
   is online, the player stays in the queue (heartbeat via status polling). */
const mmQueue = new Map();   // pid -> {pid,name,stage,level,boat,at,lastSeen}
const mmRaces = new Map();   // code -> {code,stage,startAt,createdAt,players:Map pid->state}
const mmByPid = new Map();   // pid -> code
const MM_QUEUE_TTL = 20000;  // searching presence expires without heartbeat
const MM_RACE_TTL = 15*60*1000;
function mmCleanup(){
  const now=Date.now();
  for(const [pid,q] of mmQueue) if(now-q.lastSeen>MM_QUEUE_TTL) mmQueue.delete(pid);
  for(const [code,r] of mmRaces){
    const alive=[...r.players.values()].some(pl=>now-pl.lastSeen<120000);
    if(now-r.createdAt>MM_RACE_TTL||!alive){
      for(const pid of r.players.keys()) if(mmByPid.get(pid)===code) mmByPid.delete(pid);
      mmRaces.delete(code);
    }
  }
}
function mmOnlineCount(){
  mmCleanup();
  const set=new Set(mmQueue.keys());
  for(const r of mmRaces.values()) for(const pl of r.players.values())
    if(Date.now()-pl.lastSeen<30000) set.add(pl.pid);
  return set.size;
}
function mmPlayerView(pl){return {pid:pl.pid,name:pl.name,boat:pl.boat,dist:Math.round(pl.dist*10)/10,
  x:Math.round(pl.x*100)/100,speed:Math.round(pl.speed*10)/10,finished:!!pl.finished,
  finishTime:pl.finishTime||null,online:Date.now()-pl.lastSeen<15000};}
/* ---------- opponent voice/text chat (real online only) ---------- */
const chatReportsMem=[];
const BAD_WORDS=['كس','زب','شرموط','قحبة','منيوك','خول','عرص','fuck','shit','bitch','asshole','bastard','dick','pussy','whore','nigger'];
function filterChatText(t){let out=clean(t,120).trim();
  for(const w of BAD_WORDS){const re=new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi');
    out=out.replace(re,'***');}
  return out;}
function chatView(race,pid,after){
  const blocked=(race.blocks&&race.blocks.get(pid))||new Set();
  return (race.chat||[]).filter(m=>m.id>(+after||0)&&!blocked.has(m.pid))
    .map(m=>({id:m.id,pid:m.pid,name:m.name,kind:m.kind,text:m.text||'',
      audio:m.audio||'',mime:m.mime||'',dur:m.dur||0,at:m.at}));}
function mmRaceView(race,pid,chatAfter){
  const players=[...race.players.values()].map(mmPlayerView);
  const opponent=players.find(x=>x.pid!==pid)||null;
  const me=players.find(x=>x.pid===pid)||null;
  let position=null;
  if(me&&opponent){
    if(me.finished&&opponent.finished) position=me.finishTime<=opponent.finishTime?1:2;
    else if(me.finished) position=1;
    else if(opponent.finished) position=2;
    else position=me.dist>=opponent.dist?1:2;
  }
  return {code:race.code,stage:race.stage,startAt:race.startAt,serverNow:Date.now(),
    players,opponent,position,total:players.length,
    chat:chatView(race,pid,chatAfter),chatSeq:race.chatSeq||0,tournament:!!race.tournament,
    voiceReady:!!(race.voiceReady&&race.voiceReady.get(pid)),
    oppVoiceReady:!!(opponent&&race.voiceReady&&race.voiceReady.get(opponent.pid))};
}
async function mmPersistRoom(race,status){
  try{
    if(pool){
      await pool.query('INSERT INTO rooms(code,host_pid,stage,status) VALUES($1,$2,$3,$4) ON CONFLICT(code) DO UPDATE SET status=$4,stage=$3',
        [race.code,[...race.players.keys()][0]||'',race.stage,status]);
      for(const pl of race.players.values())
        await pool.query('INSERT INTO room_players(code,pid,name,dist) VALUES($1,$2,$3,$4) ON CONFLICT(code,pid) DO UPDATE SET name=$3,dist=$4',
          [race.code,pl.pid,pl.name,pl.dist]);
    }else{
      local.rooms[race.code]={code:race.code,host:[...race.players.keys()][0]||'',stage:race.stage,status,
        players:[...race.players.values()].map(pl=>({pid:pl.pid,name:pl.name,dist:pl.dist}))};
      saveLocal();
    }
  }catch(e){/* live state stays authoritative */}
}
function mmCreateRace(a,b,stage,code){
  code=code||('R'+crypto.randomBytes(3).toString('hex').toUpperCase());
  const now=Date.now();
  const mk=q=>({pid:q.pid,name:q.name||'لاعب',email:q.email||'',isAdmin:!!q.isAdmin,cheatFlags:0,boat:Math.max(0,Math.min(19,+q.boat||0)),
    dist:0,x:0,speed:0,finished:false,finishTime:null,lastSeen:now,lastDistAt:now});
  const race={code,stage,startAt:now+6000,createdAt:now,tournament:!!(a.tournament||b.tournament),chat:[],chatSeq:0,blocks:new Map(),voiceReady:new Map(),
    players:new Map([[a.pid,mk(a)],[b.pid,mk(b)]])};
  mmRaces.set(code,race);
  mmByPid.set(a.pid,code);mmByPid.set(b.pid,code);
  mmQueue.delete(a.pid);mmQueue.delete(b.pid);
  mmPersistRoom(race,'racing');
  return race;
}
function mmFind(b){
  mmCleanup();
  const pid=clean(b.pid,64);
  if(!pid) throw Object.assign(new Error('pid required'),{code:400});
  // already in a live race? return it (reconnect)
  const existing=mmByPid.get(pid);
  if(existing&&mmRaces.has(existing)){
    const race=mmRaces.get(existing),me=race.players.get(pid);
    if(me&&race.players.size>=2&&race.startAt>0){me.lastSeen=Date.now();
      return {ok:true,status:'matched',matched:true,online:mmOnlineCount(),...mmRaceView(race,pid)};}
  }
  const me={pid,name:clean(b.name,20)||'لاعب',stage:Math.max(1,Math.min(24,+b.stage||1)),
    level:+b.level||1,boat:Math.max(0,Math.min(19,+b.boat||0)),tournament:!!b.tournament,email:clean(b._email||'',80).toLowerCase(),isAdmin:!!b._admin,
    tournPoints:Math.max(0,Math.min(100000,+b.tournPoints||0)),at:Date.now(),lastSeen:Date.now()};
  if(me.tournament)me.stage=Math.max(me.stage,tournTier(me.tournPoints).minStage);
  // match ONLY a real player who is searching right now; prefer closest stage/level
  const peers=[...mmQueue.values()].filter(q=>q.pid!==pid&&Date.now()-q.lastSeen<=MM_QUEUE_TTL)
    .sort((x,y)=>(((!!x.tournament)===(!!me.tournament)?0:1000)+(Math.abs(x.stage-me.stage)+Math.abs(x.level-me.level)*0.5))
                -(((!!y.tournament)===(!!me.tournament)?0:1000)+(Math.abs(y.stage-me.stage)+Math.abs(y.level-me.level)*0.5))||x.at-y.at);
  if(peers.length){
    const peer=peers[0];
    let stage=Math.max(1,Math.min(24,Math.round((peer.stage+me.stage)/2)));
    if(me.tournament||peer.tournament)stage=Math.max(stage,
      tournTier(Math.max(me.tournPoints||0,peer.tournPoints||0)).minStage);
    const race=mmCreateRace(peer,me,stage);
    return {ok:true,status:'matched',matched:true,online:mmOnlineCount(),...mmRaceView(race,pid)};
  }
  const prev=mmQueue.get(pid);
  if(prev){prev.lastSeen=Date.now();prev.name=me.name;prev.boat=me.boat;}
  else mmQueue.set(pid,me);
  return {ok:true,status:'searching',matched:false,online:mmOnlineCount(),
    queue:mmQueue.size,serverNow:Date.now()};
}
function mmStatus(pid){
  mmCleanup();
  const code=mmByPid.get(pid);
  if(code&&mmRaces.has(code)){
    const race=mmRaces.get(code),me=race.players.get(pid);
    if(me&&race.players.size>=2&&race.startAt>0){me.lastSeen=Date.now();
      return {ok:true,status:'matched',matched:true,online:mmOnlineCount(),...mmRaceView(race,pid)};}
  }
  const q=mmQueue.get(pid);
  if(q){q.lastSeen=Date.now();
    return {ok:true,status:'searching',matched:false,online:mmOnlineCount(),
      queue:mmQueue.size,serverNow:Date.now()};}
  return {ok:true,status:'idle',matched:false,online:mmOnlineCount(),serverNow:Date.now()};
}
function mmProgress(b){
  mmCleanup();
  const pid=clean(b.pid,64),code=clean(b.code,12).toUpperCase();
  const race=mmRaces.get(code);
  if(!race) throw Object.assign(new Error('race not found'),{code:404});
  const me=race.players.get(pid);
  if(!me) throw Object.assign(new Error('not in race'),{code:403});
  const now=Date.now(),len=onlineLen(race.stage); // v4.0 online long distance
  me.lastSeen=now;
  // anti-cheat: distance is monotonic and cannot jump faster than a legit boat
  const dt=Math.min(1.5,Math.max(0.05,(now-me.lastDistAt)/1000)); // cap: countdown/lag cannot bank distance
  let dist=Math.max(0,Math.min(len,+b.dist||0));
  // anti-cheat: legit ceiling ~95 (jet turbo), admin ceiling 320.
  // Admin identity comes from the verified session flag set at match time,
  // never from a client-claimed speed. Impossible jumps are clamped AND
  // counted; repeated jumps flag the player suspicious and void tournament.
  const ceiling=me.isAdmin?320:100;
  const maxGain=ceiling*dt+25; // slack for poll interval
  if(!race.startAt||now<race.startAt){dist=0;me.lastDistAt=now;}
  else if(dist>me.dist+maxGain){
    if(me.isAdmin){/* v4.3 Speed Mode: clamp only, never flag */ }
    else me.cheatFlags=(me.cheatFlags||0)+1;
    if(me.cheatFlags===3||me.cheatFlags===8)flagSuspicious(me.pid,me.email||'',race.stage,
      'impossible distance jump x'+me.cheatFlags,{code:race.code,claimed:dist,allowed:Math.round(me.dist+maxGain)});
    dist=me.dist+maxGain;
  }
  if(dist<me.dist) dist=me.dist;
  me.dist=dist;me.lastDistAt=now;
  me.x=Math.max(-1.2,Math.min(1.2,+b.x||0));
  me.speed=Math.max(0,Math.min(me.isAdmin?320:100,+b.speed||0));
  if(b.finished&&dist>=len-2&&!me.finished){
    me.finished=true;
    me.finishTime=Math.max(1,(now-race.startAt)/1000);
    mmPersistRoom(race,'finished');
  }
  tournFinalizeRace(race).catch(()=>{});
  const view=mmRaceView(race,pid,b.chatAfter);
  view.tournPoints=me.tournPoints==null?null:me.tournPoints;view.tournament=!!race.tournament;
  return {ok:true,status:'racing',online:mmOnlineCount(),...view};
}


async function chatSend(b,req){
  const pid=clean(b.pid,64),code=clean(b.code,12).toUpperCase();
  const race=mmRaces.get(code);
  if(!race)throw Object.assign(new Error('race not found'),{code:404});
  const me=race.players.get(pid);
  if(!me)throw Object.assign(new Error('not in race'),{code:403});
  if(race.players.size<2)throw Object.assign(new Error('no opponent'),{code:409});
  if(await suspendedCheck(req,pid,b.email))throw Object.assign(new Error('account suspended'),{code:403});
  if(rateLimited('chat:'+pid,20,60000))throw Object.assign(new Error('rate limited'),{code:429});
  const opp=[...race.players.values()].find(x=>x.pid!==pid);
  if(opp&&race.blocks&&race.blocks.get(opp.pid)&&race.blocks.get(opp.pid).has(pid))
    throw Object.assign(new Error('blocked'),{code:403});
  race.chat=race.chat||[];race.chatSeq=(race.chatSeq||0)+1;
  let msg;
  if(b.kind==='voice'){
    const audio=String(b.audio||'');
    if(!audio||audio.length>520000||!/^[A-Za-z0-9+/=]+$/.test(audio))
      throw Object.assign(new Error('bad audio'),{code:400});
    const mime=['audio/webm','audio/ogg','audio/mp4','audio/mpeg','audio/wav'].includes(b.mime)?b.mime:'audio/webm';
    msg={id:race.chatSeq,pid,name:me.name,kind:'voice',audio,mime,
      dur:Math.max(0,Math.min(10,+b.dur||0)),at:Date.now()};
  }else{
    const text=filterChatText(b.text);
    if(!text)throw Object.assign(new Error('empty'),{code:400});
    msg={id:race.chatSeq,pid,name:me.name,kind:'text',text,at:Date.now()};
  }
  race.chat.push(msg);if(race.chat.length>60)race.chat.splice(0,race.chat.length-60);
  me.lastSeen=Date.now();
  return {ok:true,id:msg.id,chatSeq:race.chatSeq};
}
async function chatReport(b,req){
  const pid=clean(b.pid,64),code=clean(b.code,12).toUpperCase();
  const race=mmRaces.get(code);
  if(!race||!race.players.has(pid))throw Object.assign(new Error('not in race'),{code:403});
  const opp=[...race.players.values()].find(x=>x.pid!==pid);
  const rep={id:Date.now(),code,reporterPid:pid,reporterName:race.players.get(pid).name,
    reportedPid:opp?opp.pid:'',reportedName:opp?opp.name:'',
    reason:clean(b.reason,120)||'chat abuse',at:Date.now()};
  chatReportsMem.unshift(rep);if(chatReportsMem.length>100)chatReportsMem.pop();
  if(pool)await pool.query('INSERT INTO chat_reports(code,reporter_pid,reporter_name,reported_pid,reported_name,reason) VALUES($1,$2,$3,$4,$5,$6)',
    [rep.code,rep.reporterPid,rep.reporterName,rep.reportedPid,rep.reportedName,rep.reason]).catch(()=>{});
  else{local.chatReports=local.chatReports||[];local.chatReports.unshift(rep);saveLocal();}
  return {ok:true,reported:true};
}
/* ---------- unique usernames: reserved to owner, freed on change/delete ---------- */
function usernameKey(u){return clean(u,24).trim().toLowerCase();}
function validUsername(u){const v=clean(u,24).trim();
  return v.length>=3&&v.length<=20&&/^[\p{L}\p{N}_-]+$/u.test(v);}
async function usernameOwner(key){
  if(pool){const q=await pool.query('SELECT * FROM usernames WHERE username_key=$1',[key]);return q.rows[0]||null;}
  return (local.usernames||{})[key]||null;
}
async function claimUsername(b,req){
  const username=clean(b.username,24).trim(),key=usernameKey(username);
  if(!validUsername(username))throw Object.assign(new Error('invalid username'),{code:400});
  const u=await sessionUser(req).catch(()=>null);
  if(u&&u.suspended)throw Object.assign(new Error('account suspended'),{code:403});
  const pid=clean((u&&u.pid)||b.pid,64),email=clean((u&&u.email)||b.email,80).toLowerCase();
  if(!pid)throw Object.assign(new Error('pid required'),{code:400});
  if(await suspendedCheck(req,pid,email))throw Object.assign(new Error('account suspended'),{code:403});
  const owner=await usernameOwner(key);
  if(owner&&owner.pid!==pid)throw Object.assign(new Error('username taken'),{code:409});
  if(pool){
    await pool.query('DELETE FROM usernames WHERE pid=$1 AND username_key<>$2',[pid,key]); // old name freed
    await pool.query(`INSERT INTO usernames(username_key,username,pid,email) VALUES($1,$2,$3,$4)
      ON CONFLICT(username_key) DO UPDATE SET username=$2,pid=$3,email=$4`,[key,username,pid,email]);
    if(email)await pool.query('UPDATE accounts SET username=$1,name=$1 WHERE email=$2',[username,email]);
    await pool.query('UPDATE players SET name=$1 WHERE pid=$2',[username,pid]).catch(()=>{});
  }else{
    local.usernames=local.usernames||{};
    for(const k of Object.keys(local.usernames))
      if(local.usernames[k].pid===pid&&k!==key)delete local.usernames[k];
    local.usernames[key]={username_key:key,username,pid,email};
    if(email&&local.accounts[email]){local.accounts[email].username=username;local.accounts[email].name=username;}
    if(local.players[pid])local.players[pid].name=username;
    saveLocal();
  }
  return {ok:true,username,reserved:true};
}
async function deleteUsername(b,req){
  const u=await sessionUser(req).catch(()=>null);
  const pid=clean((u&&u.pid)||b.pid,64),email=clean((u&&u.email)||b.email,80).toLowerCase();
  if(!pid&&!email)throw Object.assign(new Error('pid required'),{code:400});
  if(pool){
    await pool.query('DELETE FROM usernames WHERE pid=$1 OR ($2<>\'\' AND email=$2)',[pid,email]);
    if(email)await pool.query("UPDATE accounts SET username='' WHERE email=$1",[email]);
  }else{
    local.usernames=local.usernames||{};
    for(const k of Object.keys(local.usernames)){
      const o=local.usernames[k];
      if(o.pid===pid||(email&&o.email===email))delete local.usernames[k];}
    if(email&&local.accounts[email])local.accounts[email].username='';
    saveLocal();
  }
  return {ok:true,deleted:true};
}


/* ---------- v3.0 weekly online tournament (Mon 00:00 – Sun 23:59 Oman, UTC+4) ----------
   REAL online races only earn points, awarded ONLY by the server from tracked
   distance/time with anti-teleport checks — client claims never set points.
   HARDER: win 60+stage / finish 25+stage, max 12 counted races/day, max 3 vs
   same opponent/day, prizes need 5+ counted races (qualifying/top cut),
   tiers Bronze/Silver/Gold/Champion raise the minimum tournament stage.
   Prizes AUTO-DELIVER at week end (credited once, no claim button; the game
   shows a notice on next open). Winner names stay frozen/displayed for
   2 hours after week end before the new-week leaderboard is shown. */
const TOURN_PRIZES=[10000,6000,4000,2000,2000,1000,1000,1000,1000,1000];
const TOURN_DAILY_CAP=12,TOURN_PAIR_CAP=3,TOURN_QUALIFY_RACES=5;
const TOURN_CHAMPIONS_MS=2*3600*1000;
const TOURN_TIERS=[{key:'bronze',ar:'برونزي',en:'Bronze',min:0,minStage:8},
  {key:'silver',ar:'فضي',en:'Silver',min:250,minStage:12},
  {key:'gold',ar:'ذهبي',en:'Gold',min:700,minStage:16},
  {key:'champion',ar:'بطل',en:'Champion',min:1400,minStage:20}];
function tournTier(points){let t=TOURN_TIERS[0];for(const x of TOURN_TIERS)if((+points||0)>=x.min)t=x;return t;}
function omanWeek(nowMs){
  const om=new Date((nowMs||Date.now())+4*3600*1000); // Oman wall clock as UTC fields
  const dow=(om.getUTCDay()+6)%7; // Mon=0..Sun=6
  const mon=new Date(Date.UTC(om.getUTCFullYear(),om.getUTCMonth(),om.getUTCDate()-dow));
  const key=mon.toISOString().slice(0,10);
  const startsAt=mon.getTime()-4*3600*1000;
  return {key,startsAt,endsAt:startsAt+7*24*3600*1000-1000};
}
function omanDayKey(nowMs){return new Date((nowMs||Date.now())+4*3600*1000).toISOString().slice(0,10);}
async function tournEnsureWeek(w){
  if(pool)await pool.query(`INSERT INTO tournament_weeks(week_key,starts_at,ends_at) VALUES($1,$2,$3)
    ON CONFLICT(week_key) DO NOTHING`,[w.key,new Date(w.startsAt),new Date(w.endsAt)]);
  else{local.tournWeeks=local.tournWeeks||{};
    if(!local.tournWeeks[w.key])local.tournWeeks[w.key]={week_key:w.key,startsAt:w.startsAt,endsAt:w.endsAt,status:'open'};
    saveLocal();}
}
async function tournEntry(weekKey,pid){
  if(pool){const q=await pool.query('SELECT * FROM tournament_entries WHERE week_key=$1 AND pid=$2',[weekKey,pid]);
    return q.rows[0]||null;}
  return ((local.tournEntries||{})[weekKey+'|'+pid])||null;
}
async function tournStandings(weekKey,limit){
  if(pool){const q=await pool.query(`SELECT e.pid,e.name,e.points,e.races,e.wins,e.best_time AS "bestTime",e.disqualified
      FROM tournament_entries e LEFT JOIN accounts a ON a.email=e.email
      WHERE e.week_key=$1 AND e.disqualified=FALSE AND COALESCE(a.role,'')<>'admin'
        AND ($3='' OR LOWER(COALESCE(e.email,''))<>$3)
      ORDER BY e.points DESC,e.wins DESC,e.best_time ASC NULLS LAST,e.joined_at ASC LIMIT $2`,[weekKey,limit||20,ADMIN_EMAIL]);
    return q.rows.map((r,i)=>({rank:i+1,pid:r.pid,name:r.name||'لاعب',points:+r.points,races:+r.races,wins:+r.wins,bestTime:r.bestTime==null?null:+r.bestTime,tier:tournTier(r.points).key,qualified:+r.races>=TOURN_QUALIFY_RACES}));}
  return Object.values(local.tournEntries||{}).filter(e=>e.week_key===weekKey&&!e.disqualified&&!isAdminEmail(e.email))
    .sort((a,b)=>b.points-a.points||b.wins-a.wins||((a.best_time||1e9)-(b.best_time||1e9)))
    .slice(0,limit||20).map((e,i)=>({rank:i+1,pid:e.pid,name:e.name||'لاعب',points:e.points,races:e.races,wins:e.wins,bestTime:e.best_time==null?null:e.best_time,tier:tournTier(e.points).key,qualified:e.races>=TOURN_QUALIFY_RACES}));
}
async function tournWeekInfo(weekKey){
  const w=omanWeek(Date.parse(weekKey+'T00:00:00+04:00'));
  let champions=null,championsUntil=w.endsAt+TOURN_CHAMPIONS_MS,status='open';
  if(pool){const q=await pool.query('SELECT status,champions,champions_until FROM tournament_weeks WHERE week_key=$1',[weekKey]);
    if(q.rows[0]){status=q.rows[0].status;champions=q.rows[0].champions;
      if(q.rows[0].champions_until)championsUntil=new Date(q.rows[0].champions_until).getTime();}}
  else{const wk=(local.tournWeeks||{})[weekKey];
    if(wk){status=wk.status;champions=wk.champions;if(wk.championsUntil)championsUntil=wk.championsUntil;}}
  return {weekKey,startsAt:w.startsAt,endsAt:w.endsAt,status,
    champions:Array.isArray(champions)?champions:[],championsUntil};
}
async function tournSettleWeek(weekKey){
  // AUTO-DELIVER prizes to qualified top 10 exactly once (idempotent, incl.
  // legacy unclaimed prizes) and freeze winner names for 2h after week end.
  const w=omanWeek(Date.parse(weekKey+'T00:00:00+04:00'));
  await tournEnsureWeek(w);
  const all=await tournStandings(weekKey,50);
  const winners=all.filter(r=>r.qualified).slice(0,10)
    .map((r,i)=>({...r,rank:i+1,coins:TOURN_PRIZES[i]||1000}));
  const championsUntil=w.endsAt+TOURN_CHAMPIONS_MS;
  if(pool){
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      const wk=await client.query('SELECT status,champions FROM tournament_weeks WHERE week_key=$1 FOR UPDATE',[weekKey]);
      const already=wk.rows[0]&&wk.rows[0].status==='settled';
      const frozen=(already&&Array.isArray(wk.rows[0].champions)&&wk.rows[0].champions.length)
        ?wk.rows[0].champions:winners;
      let delivered=0;
      for(const r of frozen){
        const ins=await client.query(`INSERT INTO tournament_prizes(week_key,pid,name,rank,coins,claimed,claimed_at,delivered_at,auto_delivered)
          VALUES($1,$2,$3,$4,$5,TRUE,now(),now(),TRUE)
          ON CONFLICT(week_key,pid) DO UPDATE SET claimed=TRUE,
            claimed_at=COALESCE(tournament_prizes.claimed_at,now()),
            delivered_at=COALESCE(tournament_prizes.delivered_at,now()),auto_delivered=TRUE
          RETURNING (xmax=0) AS inserted,delivered_at`,[weekKey,r.pid,r.name,r.rank,r.coins||TOURN_PRIZES[r.rank-1]||1000]);
        // credit exactly once: credited_at marker flips NULL->now() once
        const cred=await client.query(`UPDATE tournament_prizes SET credited_at=now()
          WHERE week_key=$1 AND pid=$2 AND credited_at IS NULL RETURNING coins`,[weekKey,r.pid]);
        if(cred.rows.length){
          await client.query(`INSERT INTO players(pid,name,coins) VALUES($1,$2,$3)
            ON CONFLICT(pid) DO UPDATE SET coins=players.coins+EXCLUDED.coins,updated_at=now()`,
            [r.pid,r.name,r.coins||TOURN_PRIZES[r.rank-1]||1000]);
          delivered++;
        }
      }
      await client.query(`UPDATE tournament_weeks SET status='settled',
        settled_at=COALESCE(settled_at,now()),champions=$2::jsonb,champions_until=$3
        WHERE week_key=$1`,[weekKey,JSON.stringify(frozen),new Date(championsUntil)]);
      await client.query('COMMIT');
      return {settled:true,already:!!already,prizes:frozen.length,delivered,championsUntil,autoDelivered:true};
    }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}
    finally{client.release();}
  }
  local.tournWeeks=local.tournWeeks||{};local.tournPrizes=local.tournPrizes||[];
  const wk=local.tournWeeks[weekKey];
  const already=wk&&wk.status==='settled';
  const frozen=(already&&Array.isArray(wk.champions)&&wk.champions.length)?wk.champions:winners;
  let delivered=0;
  for(const r of frozen){
    let pr=local.tournPrizes.find(p=>p.week_key===weekKey&&p.pid===r.pid);
    if(!pr){pr={id:Date.now()+r.rank,week_key:weekKey,pid:r.pid,name:r.name,rank:r.rank,
      coins:r.coins||TOURN_PRIZES[r.rank-1]||1000,claimed:false,notified:false};
      local.tournPrizes.push(pr);}
    if(!pr.claimed){pr.claimed=true;pr.claimedAt=Date.now();pr.deliveredAt=Date.now();
      pr.autoDelivered=true;delivered++;
      if(!local.players[r.pid])local.players[r.pid]={pid:r.pid,name:r.name,coins:0};
      local.players[r.pid].coins=(local.players[r.pid].coins||0)+pr.coins;}
  }
  if(wk){wk.status='settled';wk.settledAt=wk.settledAt||Date.now();
    wk.champions=frozen;wk.championsUntil=championsUntil;}
  saveLocal();
  return {settled:true,already:!!already,prizes:frozen.length,delivered,championsUntil,autoDelivered:true};
}
async function tournLazySettle(){
  // settle past open weeks + auto-deliver any legacy unclaimed prizes
  const cur=omanWeek();
  try{
    if(pool){
      const q=await pool.query(`SELECT week_key FROM tournament_weeks
        WHERE ends_at<now() AND (status='open' OR EXISTS
          (SELECT 1 FROM tournament_prizes p WHERE p.week_key=tournament_weeks.week_key AND p.claimed=FALSE))`);
      for(const r of q.rows)await tournSettleWeek(r.week_key);
    }else{
      for(const wk of Object.values(local.tournWeeks||{}))
        if(wk.endsAt<Date.now()&&wk.week_key!==cur.key&&
           (wk.status==='open'||(local.tournPrizes||[]).some(p=>p.week_key===wk.week_key&&!p.claimed)))
          await tournSettleWeek(wk.week_key);
    }
  }catch(e){/* settlement retries on next request / interval */}
}
async function tournMyPrizes(pid){
  if(pool){const q=await pool.query(`SELECT id,week_key AS "weekKey",rank,coins,claimed,
        delivered_at,auto_delivered,notified_at
      FROM tournament_prizes WHERE pid=$1 ORDER BY created_at DESC LIMIT 10`,[pid]);
    return q.rows.map(r=>({id:+r.id,weekKey:r.weekKey,rank:+r.rank,coins:+r.coins,
      claimed:!!r.claimed,delivered:!!r.claimed,autoDelivered:!!r.auto_delivered,
      deliveredAt:r.delivered_at?new Date(r.delivered_at).getTime():null,
      notified:!!r.notified_at}));}
  return (local.tournPrizes||[]).filter(p=>p.pid===pid).slice(-10).reverse()
    .map(p=>({id:p.id,weekKey:p.week_key,rank:p.rank,coins:p.coins,claimed:!!p.claimed,
      delivered:!!p.claimed,autoDelivered:!!p.autoDelivered,
      deliveredAt:p.deliveredAt||null,notified:!!p.notified}));
}
async function tournPrizeAck(b,req){
  const pid=clean(b.pid,64);
  const ids=(Array.isArray(b.ids)?b.ids:[b.id]).map(x=>+x).filter(x=>x>0).slice(0,20);
  if(!pid||!ids.length)throw Object.assign(new Error('pid/ids required'),{code:400});
  if(await suspendedCheck(req,pid,b.email))throw Object.assign(new Error('account suspended'),{code:403});
  if(pool)await pool.query('UPDATE tournament_prizes SET notified_at=COALESCE(notified_at,now()) WHERE pid=$1 AND id=ANY($2::bigint[])',[pid,ids]);
  else{for(const p of local.tournPrizes||[])if(p.pid===pid&&ids.includes(+p.id))p.notified=true;saveLocal();}
  return {ok:true,acked:ids.length};
}
async function tournStatus(pid){
  await tournLazySettle();
  const w=omanWeek();await tournEnsureWeek(w);
  const rows=await tournStandings(w.key,20);
  let me=null;
  if(pid){
    const e=await tournEntry(w.key,pid);
    if(e){const all=await tournStandings(w.key,500);
      const mine=all.find(r=>r.pid===pid);
      me={entered:true,points:+e.points,races:+e.races,wins:+e.wins,
        rank:mine?mine.rank:null,disqualified:!!e.disqualified,
        tier:tournTier(e.points).key,qualified:+e.races>=TOURN_QUALIFY_RACES,isAdmin:await isAdminAccount(e.email||'')};}
    else me={entered:false,points:0,races:0,wins:0,rank:null};
  }
  const prevKey=omanWeek(w.startsAt-1000).key;
  const prevInfo=await tournWeekInfo(prevKey);
  const prev=prevInfo.champions.length?prevInfo.champions:await tournStandings(prevKey,10);
  const championsPhase=prev.length>0&&Date.now()<prevInfo.championsUntil;
  return {ok:true,weekKey:w.key,startsAt:w.startsAt,endsAt:w.endsAt,serverNow:Date.now(),
    prizes:TOURN_PRIZES,pointsWin:60,pointsFinish:25,standings:rows,me,
    dailyCap:TOURN_DAILY_CAP,pairCap:TOURN_PAIR_CAP,qualifyRaces:TOURN_QUALIFY_RACES,
    tiers:TOURN_TIERS,autoDelivery:true,
    phase:championsPhase?'champions':'open',
    champions:championsPhase?prev:[],championsUntil:prevInfo.championsUntil,
    myPrizes:pid?await tournMyPrizes(pid):[],prevWeekKey:prevKey,prevStandings:prev};
}
async function tournEnter(b,req){
  const pid=clean(b.pid,64),name=clean(b.name,20)||'لاعب',
    email=clean(b.email,80).toLowerCase();
  if(!pid)throw Object.assign(new Error('pid required'),{code:400});
  if(await suspendedCheck(req,pid,email))throw Object.assign(new Error('account suspended'),{code:403});
  await tournLazySettle();
  const w=omanWeek();await tournEnsureWeek(w);
  if(pool)await pool.query(`INSERT INTO tournament_entries(week_key,pid,name,email) VALUES($1,$2,$3,$4)
      ON CONFLICT(week_key,pid) DO UPDATE SET name=$3,email=CASE WHEN $4<>'' THEN $4 ELSE tournament_entries.email END,updated_at=now()`,
    [w.key,pid,name,email]);
  else{local.tournEntries=local.tournEntries||{};
    const k=w.key+'|'+pid,ex=local.tournEntries[k];
    if(ex){ex.name=name;if(email)ex.email=email;}
    else local.tournEntries[k]={week_key:w.key,pid,name,email,points:0,races:0,wins:0,best_time:null,disqualified:false,joined_at:Date.now()};
    saveLocal();}
  return tournStatus(pid);
}
async function tournClaim(b,req){
  // v3.0: prizes auto-deliver; this only acknowledges the in-game notice
  // (kept so older game versions still receive their coins exactly once).
  const pid=clean(b.pid,64);
  if(!pid)throw Object.assign(new Error('pid required'),{code:400});
  if(await suspendedCheck(req,pid,b.email))throw Object.assign(new Error('account suspended'),{code:403});
  await tournLazySettle();
  let prize=null;
  if(pool){
    const q=await pool.query(`UPDATE tournament_prizes SET notified_at=now()
      WHERE id=(SELECT id FROM tournament_prizes WHERE pid=$1 AND claimed=TRUE AND notified_at IS NULL ORDER BY created_at ASC LIMIT 1)
      RETURNING id,week_key,rank,coins`,[pid]);
    prize=q.rows[0]||null;
  }else{
    prize=(local.tournPrizes||[]).find(p=>p.pid===pid&&p.claimed&&!p.notified)||null;
    if(prize){prize.notified=true;saveLocal();}
  }
  if(!prize)throw Object.assign(new Error('no prize notice'),{code:404});
  return {ok:true,claimed:true,autoDelivered:true,coins:+prize.coins,rank:+prize.rank,weekKey:prize.week_key};
}
async function tournCountedToday(weekKey,pid,oppPid){
  const day=omanDayKey();
  if(pool){
    const q=await pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE opponent_pid=$3)::int AS pair
      FROM tournament_races WHERE week_key=$1 AND pid=$2 AND counted=TRUE
        AND (created_at AT TIME ZONE 'Asia/Muscat')::date=$4::date`,[weekKey,pid,oppPid,day]);
    return {total:q.rows[0].total,pair:q.rows[0].pair};
  }
  const rows=(local.tournRaces||[]).filter(r=>r.week_key===weekKey&&r.pid===pid&&r.counted&&omanDayKey(r.at)===day);
  return {total:rows.length,pair:rows.filter(r=>r.opponent_pid===oppPid).length};
}
async function tournFinalizeRace(race){
  // Called from progress polls; awards once per (code,pid) to entered players.
  if(!race||race.players.size<2||race.tournDone)return;
  const players=[...race.players.values()];
  const now=Date.now();
  const finished=players.filter(p=>p.finished);
  if(!finished.length)return;
  const bothDone=finished.length>=2;
  const firstFinishAt=Math.min(...finished.map(p=>race.startAt+p.finishTime*1000));
  const oppStale=players.some(p=>!p.finished&&now-p.lastSeen>45000);
  if(!bothDone&&!oppStale&&now-firstFinishAt<90000)return; // wait for opponent
  race.tournDone=true;
  const w=omanWeek(race.startAt||now);
  // only count races that started inside this week and before week end
  if((race.startAt||now)>w.endsAt)return;
  await tournEnsureWeek(w);
  const winner=finished.slice().sort((a,b)=>a.finishTime-b.finishTime)[0];
  for(const p of players){
    try{
      const entry=await tournEntry(w.key,p.pid);
      if(!entry||entry.disqualified)continue;
      const opp=players.find(x=>x.pid!==p.pid);
      const pos=(p===winner)?1:2;
      const pAdmin=!!p.isAdmin||await isAdminAccount(p.email||entry.email||'');
      if(!pAdmin&&(p.cheatFlags||0)>=3){ // unverified: no tournament points, flagged for review
        await flagSuspicious(p.pid,p.email||'',race.stage,'tournament void: cheat flags '+p.cheatFlags,{code:race.code});
        p.tournPoints=0;p.tournCounted=false;continue;}
      let pts=p.finished?(pos===1?60:25)+Math.min(24,race.stage):0;
      const caps=await tournCountedToday(w.key,p.pid,opp?opp.pid:'');
      const counted=!pAdmin&&pts>0&&caps.total<TOURN_DAILY_CAP&&caps.pair<TOURN_PAIR_CAP; // admin wins, never ranked
      if(!counted)pts=0;
      let inserted=false;
      if(pool){
        const q=await pool.query(`INSERT INTO tournament_races(week_key,code,pid,opponent_pid,stage,position,time_seconds,points,counted)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(code,pid) DO NOTHING RETURNING id`,
          [w.key,race.code,p.pid,opp?opp.pid:'',race.stage,pos,p.finished?p.finishTime:null,pts,counted]);
        inserted=q.rows.length>0;
        if(inserted&&counted)await pool.query(`UPDATE tournament_entries SET
            points=points+$3,races=races+1,wins=wins+$4,
            best_time=CASE WHEN $5::real IS NULL THEN best_time
              WHEN best_time IS NULL OR $5<best_time THEN $5 ELSE best_time END,
            updated_at=now() WHERE week_key=$1 AND pid=$2`,
          [w.key,p.pid,pts,pos===1?1:0,p.finished?p.finishTime:null]);
      }else{
        local.tournRaces=local.tournRaces||[];
        if(!local.tournRaces.some(r=>r.code===race.code&&r.pid===p.pid)){
          local.tournRaces.push({week_key:w.key,code:race.code,pid:p.pid,opponent_pid:opp?opp.pid:'',
            stage:race.stage,position:pos,time_seconds:p.finished?p.finishTime:null,points:pts,counted,at:Date.now()});
          inserted=true;
          if(counted){entry.points+=pts;entry.races+=1;if(pos===1)entry.wins+=1;
            if(p.finished&&(entry.best_time==null||p.finishTime<entry.best_time))entry.best_time=p.finishTime;}
          saveLocal();
        }
      }
      p.tournPoints=counted?pts:0;p.tournCounted=counted;
    }catch(e){/* retry not possible after tournDone; logged via suspicious path not needed */}
  }
}
async function tournAdminData(){
  await tournLazySettle();
  const w=omanWeek();await tournEnsureWeek(w);
  const prevKey=omanWeek(w.startsAt-1000).key;
  let prizes=[];
  if(pool){const q=await pool.query(`SELECT id,week_key AS "weekKey",pid,name,rank,coins,claimed,
        auto_delivered,notified_at,delivered_at
      FROM tournament_prizes ORDER BY created_at DESC LIMIT 30`);
    prizes=q.rows.map(r=>({...r,delivered:!!r.claimed,autoDelivered:!!r.auto_delivered,notified:!!r.notified_at}));}
  else prizes=(local.tournPrizes||[]).slice(-30).reverse()
    .map(p=>({id:p.id,weekKey:p.week_key,pid:p.pid,name:p.name,rank:p.rank,coins:p.coins,
      claimed:!!p.claimed,delivered:!!p.claimed,autoDelivered:!!p.autoDelivered,notified:!!p.notified}));
  const prevInfo=await tournWeekInfo(prevKey);
  return {weekKey:w.key,startsAt:w.startsAt,endsAt:w.endsAt,prizes:TOURN_PRIZES,
    dailyCap:TOURN_DAILY_CAP,pairCap:TOURN_PAIR_CAP,qualifyRaces:TOURN_QUALIFY_RACES,tiers:TOURN_TIERS,
    standings:await tournStandings(w.key,50),prevWeekKey:prevKey,
    champions:prevInfo.champions,championsUntil:prevInfo.championsUntil,
    phase:(prevInfo.champions.length&&Date.now()<prevInfo.championsUntil)?'champions':'open',
    prevStandings:prevInfo.champions.length?prevInfo.champions:await tournStandings(prevKey,10),
    prizeRows:prizes};
}

/* ---------- public pages (Google OAuth homepage + privacy) ---------- */
function sendHtml(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=3600' });
  res.end(html);
}
/* Separate web admin panel at /admin/ (Google admin account only) */
let adminHtmlCache = null;
function sendAdmin(res) {
  try {
    if (!adminHtmlCache) adminHtmlCache = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" });
    res.end(adminHtmlCache);
  } catch (e) { send(res, 404, { error: 'admin panel not found' }); }
}
/* iPhone/web playable game at /app/ (same account, online, admin rules) */
let appHtmlCache = null;
function sendApp(res) {
  try {
    if (!appHtmlCache) appHtmlCache = fs.readFileSync(path.join(__dirname, 'app', 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache' });
    res.end(appHtmlCache);
  } catch (e) { send(res, 404, { error: 'app not found' }); }
}
const SUPPORT_EMAIL = (process.env.SUPPORT_EMAIL || '').trim();
const supportLine = SUPPORT_EMAIL
  ? `<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>`
  : 'عبر صفحة اللعبة في متجر Google Play / via the game listing on Google Play';
const pageCss = `*{box-sizing:border-box}body{margin:0;font-family:system-ui,'Segoe UI',Tahoma,Arial,sans-serif;background:linear-gradient(180deg,#e8f7ff,#fff8ec);color:#073b5c;line-height:1.8}
main{max-width:760px;margin:0 auto;padding:40px 20px 60px}h1{font-size:2.2rem;margin:.2em 0;color:#0369a1}h2{color:#0369a1;margin-top:1.4em}
.card{background:#fff;border-radius:18px;padding:22px 26px;box-shadow:0 6px 24px rgba(3,105,161,.12);margin:18px 0}
a{color:#0284c7}.badge{display:inline-block;background:#fef3c7;color:#92400e;border-radius:999px;padding:2px 14px;font-weight:700}
footer{text-align:center;color:#5b7a8c;font-size:.9rem;margin-top:30px}[dir=ltr]{text-align:left}`;

/* ---------- v3.9 reasonable-price shop products (max $9.99) + alt-store PayPal (Play version has no PayPal) ---------- */
const SHOP_PRODUCTS={
 gems40:{gems:40,price:0.99},gems100:{gems:100,price:1.99},gems250:{gems:250,price:3.99},
 gems600:{gems:600,price:5.99},gems1400:{gems:1400,price:7.99},gems3000:{gems:3000,price:9.99},
 coins2000:{coins:2000,price:0.99},coins5000:{coins:5000,price:1.99},coins12000:{coins:12000,price:3.99},
 coins30000:{coins:30000,price:5.99},coins70000:{coins:70000,price:7.99},coins150000:{coins:150000,price:9.99},
 chest_sailor:{coins:6000,gems:80,price:1.99},chest_treasure:{coins:14000,gems:200,price:3.99},
 chest_gold:{coins:32000,gems:500,price:5.99},vip30:{price:1.99,vipDays:30}};
function paypalConfigured(){return !!(process.env.PAYPAL_CLIENT_ID&&process.env.PAYPAL_CLIENT_SECRET);}
function paypalBase(){return process.env.PAYPAL_API_BASE||(process.env.PAYPAL_ENV==='sandbox'
  ?'https://api-m.sandbox.paypal.com':'https://api-m.paypal.com');}
let ppToken=null,ppTokenExp=0;
async function paypalToken(){
  if(ppToken&&Date.now()<ppTokenExp-60000)return ppToken;
  const auth=Buffer.from(process.env.PAYPAL_CLIENT_ID+':'+process.env.PAYPAL_CLIENT_SECRET).toString('base64');
  const r=await fetch(paypalBase()+'/v1/oauth2/token',{method:'POST',
    headers:{Authorization:'Basic '+auth,'Content-Type':'application/x-www-form-urlencoded'},
    body:'grant_type=client_credentials'});
  const d=await r.json().catch(()=>({}));
  if(!r.ok||!d.access_token)throw Object.assign(new Error('paypal auth failed'),{code:502});
  ppToken=d.access_token;ppTokenExp=Date.now()+(+d.expires_in||3000)*1000;return ppToken;}
async function paypalApi(pathname,method,body){
  const tok=await paypalToken();
  const r=await fetch(paypalBase()+pathname,{method:method||'GET',
    headers:{Authorization:'Bearer '+tok,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined});
  const d=await r.json().catch(()=>({}));
  return {status:r.status,data:d};}
async function ensurePlayerRow(pid,name){
  if(pool)await pool.query("INSERT INTO players(pid,name) VALUES($1,$2) ON CONFLICT(pid) DO NOTHING",[pid,name||'']);
  else if(!local.players[pid]){local.players[pid]={pid,name:name||'',coins:500,gems:25,vipUntil:0,vipClaimDay:''};saveLocal();}}
/* Credit exactly once: purchases.play_token UNIQUE stores the PayPal order id. */
async function fulfillPurchase(orderId,pid,productId,amount){
  const prod=SHOP_PRODUCTS[productId];if(!prod)return {ok:false,error:'unknown product'};
  await ensurePlayerRow(pid,'');
  const vipUntil=prod.vipDays?Date.now()+prod.vipDays*86400000:0;
  if(pool){
    const ins=await pool.query(
      `INSERT INTO purchases(pid,product_id,coins,gems,amount_usd,channel,play_token)
       VALUES($1,$2,$3,$4,$5,'paypal',$6) ON CONFLICT(play_token) DO NOTHING RETURNING id`,
      [pid,productId,prod.coins||0,prod.gems||0,amount,orderId]);
    if(!ins.rows.length){ // already fulfilled
      const q=await pool.query('SELECT vip_until FROM players WHERE pid=$1',[pid]);
      return {ok:true,fulfilled:true,already:true,productId,vipUntil:+(q.rows[0]||{}).vip_until||0};}
    const upd=await pool.query(
      `UPDATE players SET coins=coins+$1,gems=COALESCE(gems,0)+$2,
       vip_until=GREATEST(COALESCE(vip_until,0),$3),updated_at=now() WHERE pid=$4 RETURNING vip_until`,
      [prod.coins||0,prod.gems||0,vipUntil,pid]);
    return {ok:true,fulfilled:true,productId,coins:prod.coins||0,gems:prod.gems||0,
      vipUntil:+(upd.rows[0]||{}).vip_until||0};
  }
  if((local.purchases||[]).some(x=>x.play_token===orderId))
    return {ok:true,fulfilled:true,already:true,productId,vipUntil:(local.players[pid]||{}).vipUntil||0};
  local.purchases.push({id:Date.now(),pid,product:productId,product_id:productId,
    coins:prod.coins||0,gems:prod.gems||0,amount_usd:amount,channel:'paypal',play_token:orderId});
  const pl=local.players[pid];pl.coins=(pl.coins||0)+(prod.coins||0);pl.gems=(pl.gems||0)+(prod.gems||0);
  if(vipUntil)pl.vipUntil=Math.max(pl.vipUntil||0,vipUntil);
  saveLocal();
  return {ok:true,fulfilled:true,productId,coins:prod.coins||0,gems:prod.gems||0,vipUntil:pl.vipUntil||0};}
async function paypalCaptureAndFulfill(orderId){
  const got=await paypalApi('/v2/checkout/orders/'+encodeURIComponent(orderId));
  if(got.status>=400)return {ok:false,error:'order not found',code:404};
  let order=got.data;
  if(order.status==='APPROVED'){
    const cap=await paypalApi('/v2/checkout/orders/'+encodeURIComponent(orderId)+'/capture','POST',{});
    if(cap.status<400)order=cap.data;
    else { // capture may have raced; re-read
      const again=await paypalApi('/v2/checkout/orders/'+encodeURIComponent(orderId));
      if(again.status<400)order=again.data;}
  }
  if(order.status!=='COMPLETED')return {ok:true,fulfilled:false,status:order.status||'PENDING'};
  const unit=(order.purchase_units||[])[0]||{};
  const custom=String(unit.custom_id||'');const sep=custom.lastIndexOf('|');
  const pid=sep>0?custom.slice(0,sep):'',productId=sep>0?custom.slice(sep+1):'';
  const prod=SHOP_PRODUCTS[productId];
  const amt=parseFloat(unit.amount&&unit.amount.value);
  const cur=unit.amount&&unit.amount.currency_code;
  if(!pid||!prod||cur!=='USD'||Math.abs(amt-prod.price)>0.001)
    return {ok:false,error:'order mismatch',code:400};
  return fulfillPurchase(orderId,pid,productId,amt);}
function omanDayStr(){try{return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Muscat'}).format(new Date());}
  catch(e){return new Date().toISOString().slice(0,10);}}
async function vipClaim(pid){
  const today=omanDayStr();
  if(pool){
    const q=await pool.query('SELECT vip_until,vip_claim_day FROM players WHERE pid=$1',[pid]);
    const row=q.rows[0];if(!row||+row.vip_until<Date.now())return {ok:false,error:'vip not active',code:403};
    if(row.vip_claim_day===today)return {ok:false,error:'already claimed',code:409};
    const upd=await pool.query(
      `UPDATE players SET vip_claim_day=$1,coins=coins+500,gems=COALESCE(gems,0)+5,updated_at=now()
       WHERE pid=$2 AND vip_claim_day<>$1 RETURNING pid`,[today,pid]);
    if(!upd.rows.length)return {ok:false,error:'already claimed',code:409};
    return {ok:true,coins:500,gems:5};
  }
  const pl=local.players[pid];
  if(!pl||(pl.vipUntil||0)<Date.now())return {ok:false,error:'vip not active',code:403};
  if(pl.vipClaimDay===today)return {ok:false,error:'already claimed',code:409};
  pl.vipClaimDay=today;pl.coins=(pl.coins||0)+500;pl.gems=(pl.gems||0)+5;saveLocal();
  return {ok:true,coins:500,gems:5};}

function homePage() {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>سباق البحار | Boat Race</title>
<meta name="description" content="سباق البحار — لعبة سباق قوارب أونلاين فاتحة وممتعة، بدون إعلانات. Boat Race — a bright online boat racing game, no ads.">
<style>${pageCss}</style></head><body><main>
<div style="text-align:center;font-size:3.2rem">🚤</div>
<h1 style="text-align:center">سباق البحار</h1>
<p style="text-align:center"><span class="badge">بدون إعلانات نهائياً · No ads</span></p>
<p style="text-align:center"><a href="/app/" style="display:inline-block;background:linear-gradient(180deg,#ffb62e,#ff8a00);color:#fff;font-weight:800;font-size:1.3rem;border-radius:16px;padding:14px 42px;text-decoration:none;box-shadow:0 5px 0 #d96f00">🚤 العب الآن · Play now</a></p>
<p style="text-align:center">على الآيفون والآيباد والمتصفح مباشرة، دون تنزيل · On iPhone, iPad and browser, no download</p>
<div class="card"><p>لعبة سباق قوارب أونلاين بالعربية والإنجليزية: ٦ قوارب، ٢٤ مرحلة في ٤ خرائط بحرية فاتحة، سباق مباشر مع لاعبين حقيقيين، صدارة، مهام يومية، وتطوير للقوارب بالعملات التي تربحها باللعب. التنزيل مجاني، والشراء اختياري للعملات فقط.</p>
<p>سجّل دخولك بحساب Google أو بالإيميل لحفظ تقدمك وعملاتك وقواربك على كل أجهزتك.</p>
<p>الدعم والتواصل: ${supportLine}</p>
<p><a href="/privacy">سياسة الخصوصية</a></p></div>
<div class="card" dir="ltr"><h2>Boat Race</h2>
<p>A bright online boat racing game in Arabic and English: 10 boats, 24 stages across 4 sunny sea maps, direct races against real players, leaderboards, daily missions, and boat upgrades with coins you earn by playing. Free to download; optional coin purchases only, and no ads at all.</p>
<p>Sign in with Google or email to keep your progress, coins and boats synced across devices.</p>
<p>Support &amp; contact: ${supportLine}</p>
<p><a href="/privacy">Privacy Policy</a></p></div>
<footer>سباق البحار · Boat Race</footer></main></body></html>`;
}
function privacyPage() {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>سياسة الخصوصية | سباق البحار — Privacy Policy | Boat Race</title>
<style>${pageCss}</style></head><body><main>
<h1>سياسة الخصوصية — سباق البحار</h1>
<div class="card">
<h2>ما الذي نجمعه</h2>
<ul>
<li><b>الدخول بحساب Google:</b> الاسم والبريد الإلكتروني وصورة الملف الشخصي (إن وُجدت) ومعرّف حساب Google، لغرض إنشاء حسابك في اللعبة وتسجيل دخولك فقط. لا نصل إلى كلمة مرور Google ولا إلى بريدك أو ملفاتك.</li>
<li><b>بيانات اللعب:</b> تقدمك في المراحل، عملاتك وقواربك وتطويراتك، نتائج سباقاتك وترتيبك في الصدارة.</li>
<li><b>المشتريات:</b> سجل شراء العملات الاختياري داخل اللعبة (عبر Google Play)، دون أي بيانات بطاقة دفع لدينا.</li>
</ul>
<h2>كيف نستخدمها</h2>
<p>لتشغيل اللعبة وحفظ تقدمك ومزامنته بين أجهزتك، وإظهار الصدارة، ومنع الغش، وتقديم الدعم. <b>لا نبيع بياناتك ولا نشاركها لأغراض إعلانية، واللعبة بدون إعلانات.</b></p>
<h2>حذف بياناتك</h2>
<p>لطلب حذف حسابك وكل بياناتك، تواصل معنا ${supportLine} من بريد حسابك نفسه، وسنحذفها خلال ٣٠ يوماً.</p>
<p>للاستفسار عن الخصوصية: ${supportLine}</p>
</div>
<div class="card" dir="ltr"><h2>Privacy Policy — Boat Race</h2>
<h3>What we collect</h3>
<ul>
<li><b>Google sign-in:</b> your name, email address, profile picture (if any) and Google account ID, used only to create your game account and sign you in. We never access your Google password, mail or files.</li>
<li><b>Gameplay data:</b> stage progress, coins, boats and upgrades, race results and leaderboard ranking.</li>
<li><b>Purchases:</b> records of optional in-game purchases (via Google Play, or via PayPal in alternative-store versions); we never receive your payment card details.</li>
</ul>
<h3>How we use it</h3>
<p>To run the game, save and sync your progress across devices, show leaderboards, prevent cheating, and provide support. <b>We do not sell your data or share it for advertising, and the game has no ads.</b></p>
<h3>Deleting your data</h3>
<p>To delete your account and all your data, contact us ${supportLine} from your account email and we will delete it within 30 days.</p>
<p>Privacy questions: ${supportLine}</p>
</div>
<footer><a href="/">سباق البحار · Boat Race</a></footer></main></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (url.pathname === '/' && req.method === 'GET') return sendHtml(res, homePage());
    if (url.pathname === '/privacy' && req.method === 'GET') return sendHtml(res, privacyPage());
    if ((url.pathname === '/app' || url.pathname === '/app/' || url.pathname === '/app/index.html') && req.method === 'GET') return sendApp(res);
    if (url.pathname === '/admin' && req.method === 'GET') {
      res.writeHead(302,{Location:'/admin/'});return res.end();
    }
    if ((url.pathname === '/admin/' || url.pathname === '/admin/index.html') && req.method === 'GET') return sendAdmin(res);
    if (url.pathname === '/health')
      return send(res, 200, { ok: true, db: pool ? 'postgres' : 'local-json',
        players: pool ? undefined : Object.keys(local.players).length, paypalConfigured: paypalConfigured(),
        mailConfigured: mailConfigured(), googleConfigured: !!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET), version:'4.3' });
    if (url.pathname === '/api/players/sync' && req.method === 'POST') {
      const p = await readBody(req); const row = await syncPlayer(p);
      return send(res, 200, { ok: true, pid: row.pid });
    }
    if ((url.pathname === '/api/auth/register' || url.pathname === '/api/auth/login') && req.method === 'POST') {
      const b = await readBody(req);
      try { const a = await authAccount(b, url.pathname.endsWith('register'));
        if(a.verificationRequired)
          return send(res, 200, { ok:true, verificationRequired:true, email:a.email });
        const role=roleFor(a.email,a.role),session=await createSession(a.email,a.pid);
        return send(res, 200, { ok:true, email:a.email, pid:a.pid, name:a.name, role, session, provider:'email' }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e),
        verificationRequired:!!e.verificationRequired, mailNotConfigured:!!e.mailNotConfigured,
        email:e.email||undefined }); }
    }
    if (url.pathname === '/api/auth/verify-email' && req.method === 'POST') {
      const b = await readBody(req);
      try { const a = await verifyEmailCode(b);
        const role=roleFor(a.email,a.role),session=await createSession(a.email,a.pid);
        return send(res, 200, { ok:true, email:a.email, pid:a.pid, name:a.name, role, session, provider:'email' }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e),
        verificationRequired:!!e.verificationRequired, attemptsLeft:e.attemptsLeft }); }
    }
    if (url.pathname === '/api/auth/resend-code' && req.method === 'POST') {
      const b = await readBody(req);
      try { const a = await resendVerifyCode(b);
        return send(res, 200, { ok:true, verificationRequired:true, ...a }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e),
        mailNotConfigured:!!e.mailNotConfigured }); }
    }

    if (url.pathname === '/api/auth/google' && req.method === 'POST') {
      const b = await readBody(req);
      try { const payload = await verifyGoogleIdToken(b.idToken);
        const a = await googleAccount(payload,b.pid);
        return send(res, 200, { ok:true, ...a }); }
      catch(e){ return send(res, e.code||401, { error:String(e.message||e) }); }
    }
    if (url.pathname === '/api/auth/google/start' && req.method === 'GET') {
      const clientId=(process.env.GOOGLE_CLIENT_ID||'').split(',')[0].trim();
      if(!clientId||!process.env.GOOGLE_CLIENT_SECRET) return send(res,503,{error:'google oauth not configured'});
      const state=makeOAuthState(url.searchParams.get('return')==='web',
        url.searchParams.get('return')==='admin');
      const redirect=process.env.GOOGLE_REDIRECT_URI||(publicBase(req)+'/api/auth/google/callback');
      const q=new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:'code',
        scope:'openid email profile',state,prompt:'select_account'});
      const hint=clean(url.searchParams.get('hint')||'',80).trim().toLowerCase();
      if(validEmail(hint))q.set('login_hint',hint);
      res.writeHead(302,{Location:'https://accounts.google.com/o/oauth2/v2/auth?'+q});return res.end();
    }
    if (url.pathname === '/api/auth/google/callback' && req.method === 'GET') {
      try{
        const state=url.searchParams.get('state')||'',code=url.searchParams.get('code')||'';
        const st=parseOAuthState(state);
        if(!st||!code)return sendOAuthRetry(res);
        const redirect=process.env.GOOGLE_REDIRECT_URI||(publicBase(req)+'/api/auth/google/callback');
        const tr=await fetch('https://oauth2.googleapis.com/token',{method:'POST',
          headers:{'Content-Type':'application/x-www-form-urlencoded'},
          body:new URLSearchParams({code,client_id:(process.env.GOOGLE_CLIENT_ID||'').split(',')[0].trim(),
            client_secret:process.env.GOOGLE_CLIENT_SECRET||'',redirect_uri:redirect,grant_type:'authorization_code'})});
        const td=await tr.json();if(!tr.ok||!td.id_token)throw new Error('google token exchange failed');
        const payload=await verifyGoogleIdToken(td.id_token);
        const a=await googleAccount(payload,'');
        const dest=st.admin?('/admin/?session='+encodeURIComponent(a.session))
          :st.web?('/app/?session='+encodeURIComponent(a.session))
          :('boatrace://auth?session='+encodeURIComponent(a.session));
        res.writeHead(302,{Location:dest});return res.end();
      }catch(e){ return sendOAuthRetry(res); }
    }
    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const u=await sessionUser(req);
      if(!u)return send(res,401,{error:'not signed in'});
      if(u.suspended)return send(res,403,{error:'account suspended'});
      return send(res,200,{ok:true,...u});
    }
    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      const m=String(req.headers.authorization||'').match(/^Bearer\s+(.+)$/);
      if(m){
        const hash=crypto.createHash('sha256').update(m[1]).digest('hex');
        if(pool)await pool.query('DELETE FROM sessions WHERE token_hash=$1',[hash]);
        else{delete local.sessions[hash];saveLocal();}
      }
      return send(res,200,{ok:true});
    }
    if (url.pathname === '/api/username/check' && req.method === 'POST') {
      const b=await readBody(req),username=clean(b.username,24).trim();
      if(!validUsername(username))return send(res,400,{ok:false,available:false,error:'invalid username'});
      const owner=await usernameOwner(usernameKey(username));
      const mine=!!(owner&&clean(b.pid,64)&&owner.pid===clean(b.pid,64));
      return send(res,200,{ok:true,username,available:!owner||mine,mine});
    }
    if (url.pathname === '/api/username/claim' && req.method === 'POST') {
      const b=await readBody(req);
      try{return send(res,200,await claimUsername(b,req));}
      catch(e){return send(res,e.code||400,{ok:false,error:String(e.message||e)});}
    }
    if (url.pathname === '/api/username/delete' && req.method === 'POST') {
      const b=await readBody(req);
      try{return send(res,200,await deleteUsername(b,req));}
      catch(e){return send(res,e.code||400,{ok:false,error:String(e.message||e)});}
    }
    if (url.pathname === '/api/account/delete' && req.method === 'POST') {
      const u=await sessionUser(req);
      if(!u||u.suspended)return send(res,401,{error:'not signed in'});
      await deleteUsername({pid:u.pid,email:u.email},req);
      if(pool){
        await pool.query('DELETE FROM sessions WHERE email=$1',[u.email]);
        await pool.query('DELETE FROM accounts WHERE email=$1',[u.email]);
      }else{
        for(const k of Object.keys(local.sessions))if(local.sessions[k].email===u.email)delete local.sessions[k];
        delete local.accounts[u.email];saveLocal();
      }
      return send(res,200,{ok:true,deleted:true,usernameFreed:true});
    }
    if (url.pathname === '/api/announcement'  && req.method === 'GET') {
      if(pool){const q=await pool.query("SELECT value FROM game_settings WHERE key='announcement'");
        return send(res,200,{ok:true,text:q.rows[0]?q.rows[0].value:''});}
      return send(res,200,{ok:true,text:local.announcement||''});
    }
    if (url.pathname === '/api/matchmaking/find' && req.method === 'POST') {
      const b=await readBody(req);
      if(await suspendedCheck(req,b.pid,b.email))return send(res,403,{ok:false,error:'account suspended'});
      if(rateLimited('match:'+clean(b.pid,64),60,60000))return send(res,429,{error:'rate limited'});
      const su=await sessionUser(req).catch(()=>null);
      b._email=su?su.email:'';b._admin=!!(su&&su.role==='admin');
      try{ return send(res,200,mmFind(b)); }
      catch(e){ return send(res,e.code||400,{error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/matchmaking/status' && req.method === 'GET') {
      const pid=clean(url.searchParams.get('pid'),64);
      if(!pid)return send(res,400,{error:'pid required'});
      return send(res,200,mmStatus(pid));
    }
    if (url.pathname === '/api/matchmaking/cancel' && req.method === 'POST') {
      const b=await readBody(req),pid=clean(b.pid,64);
      mmQueue.delete(pid);
      return send(res,200,{ok:true,status:'cancelled',online:mmOnlineCount()});
    }
    if (url.pathname === '/api/matchmaking/progress' && req.method === 'POST') {
      const b=await readBody(req);
      if(await suspendedCheck(req,b.pid,b.email))return send(res,403,{ok:false,error:'account suspended'});
      try{ return send(res,200,mmProgress(b)); }
      catch(e){ return send(res,e.code||400,{error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/matchmaking/leave' && req.method === 'POST') {
      const b=await readBody(req),pid=clean(b.pid,64);
      mmQueue.delete(pid);
      const code=mmByPid.get(pid);
      if(code&&mmRaces.has(code)){const me=mmRaces.get(code).players.get(pid);
        if(me)me.lastSeen=0;}
      mmByPid.delete(pid);
      return send(res,200,{ok:true,status:'left',online:mmOnlineCount()});
    }
    if (url.pathname === '/api/chat/send' && req.method === 'POST') {
      const b=await readBody(req);
      try{ return send(res,200,await chatSend(b,req)); }
      catch(e){ return send(res,e.code||400,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/chat/list' && req.method === 'GET') {
      const pid=clean(url.searchParams.get('pid'),64),code=clean(url.searchParams.get('code'),12).toUpperCase();
      const race=mmRaces.get(code);
      if(!race)return send(res,404,{ok:false,error:'race not found'});
      if(!race.players.has(pid))return send(res,403,{ok:false,error:'not in race'});
      race.players.get(pid).lastSeen=Date.now();
      const opp=[...race.players.values()].find(x=>x.pid!==pid);
      return send(res,200,{ok:true,chat:chatView(race,pid,url.searchParams.get('after')),
        chatSeq:race.chatSeq||0,opponent:opp?mmPlayerView(opp):null,
        voiceReady:!!(race.voiceReady&&race.voiceReady.get(pid)),
        oppVoiceReady:!!(opp&&race.voiceReady&&race.voiceReady.get(opp.pid))});
    }
    if (url.pathname === '/api/chat/voice-ready' && req.method === 'POST') {
      const b=await readBody(req),pid=clean(b.pid,64),code=clean(b.code,12).toUpperCase();
      const race=mmRaces.get(code);
      if(!race||!race.players.has(pid))return send(res,403,{ok:false,error:'not in race'});
      race.voiceReady=race.voiceReady||new Map();
      race.voiceReady.set(pid,!!b.ready);
      const opp=[...race.players.values()].find(x=>x.pid!==pid);
      return send(res,200,{ok:true,voiceReady:!!b.ready,
        oppVoiceReady:!!(opp&&race.voiceReady.get(opp.pid))});
    }
    if (url.pathname === '/api/chat/block' && req.method === 'POST') {
      const b=await readBody(req),pid=clean(b.pid,64),code=clean(b.code,12).toUpperCase();
      const race=mmRaces.get(code);
      if(!race||!race.players.has(pid))return send(res,403,{ok:false,error:'not in race'});
      const opp=[...race.players.values()].find(x=>x.pid!==pid);
      race.blocks=race.blocks||new Map();
      if(!race.blocks.has(pid))race.blocks.set(pid,new Set());
      if(opp){if(b.blocked)race.blocks.get(pid).add(opp.pid);else race.blocks.get(pid).delete(opp.pid);}
      return send(res,200,{ok:true,blocked:!!b.blocked});
    }
    if (url.pathname === '/api/chat/report' && req.method === 'POST') {
      const b=await readBody(req);
      try{ return send(res,200,await chatReport(b,req)); }
      catch(e){ return send(res,e.code||400,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/tournament' && req.method === 'GET') {
      const pid=clean(url.searchParams.get('pid'),64);
      try{ return send(res,200,await tournStatus(pid)); }
      catch(e){ return send(res,e.code||500,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/tournament/enter' && req.method === 'POST') {
      const b=await readBody(req);
      if(rateLimited('tourn:'+clean(b.pid,64),30,60000))return send(res,429,{error:'rate limited'});
      try{ return send(res,200,await tournEnter(b,req)); }
      catch(e){ return send(res,e.code||400,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/tournament/prize-ack' && req.method === 'POST') {
      const b=await readBody(req);
      try{ return send(res,200,await tournPrizeAck(b,req)); }
      catch(e){ return send(res,e.code||400,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/tournament/claim' && req.method === 'POST') {
      const b=await readBody(req);
      try{ return send(res,200,await tournClaim(b,req)); }
      catch(e){ return send(res,e.code||400,{ok:false,error:String(e.message||e)}); }
    }
    if (url.pathname === '/api/online' && req.method === 'GET') {
      return send(res,200,{ok:true,online:mmOnlineCount(),queue:mmQueue.size,
        races:mmRaces.size,serverNow:Date.now()});
    }
    if (url.pathname.startsWith('/api/admin/')) {
      const admin=await requireAdmin(req,res);if(!admin)return;
      if(url.pathname==='/api/admin/overview'&&req.method==='GET'){
        const ov=await adminOverview();mmCleanup();ov.tournament=await tournAdminData().catch(()=>null);
        return send(res,200,{ok:true,...ov,
          online:{online:mmOnlineCount(),queue:mmQueue.size,races:mmRaces.size,
            queuePlayers:[...mmQueue.values()].map(q=>({pid:q.pid,name:q.name,stage:q.stage,boat:q.boat})),
            liveRaces:[...mmRaces.values()].map(r=>({code:r.code,stage:r.stage,
              players:[...r.players.values()].map(mmPlayerView)}))},
          status:{...ov.status,server:'live',googleConfigured:!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET),
            adminConfigured:!!ADMIN_EMAIL}});
      }
      const b=await readBody(req);
      const coinM=url.pathname.match(/^\/api\/admin\/players\/([^/]+)\/coins$/);
      if(coinM&&req.method==='POST'){
        const pid=decodeURIComponent(coinM[1]),delta=Math.max(-1000000,Math.min(1000000,+b.delta||0));
        if(pool)await pool.query('UPDATE players SET coins=GREATEST(0,coins+$1),updated_at=now() WHERE pid=$2',[delta,pid]);
        else if(local.players[pid]){local.players[pid].coins=Math.max(0,(local.players[pid].coins||0)+delta);saveLocal();}
        return send(res,200,{ok:true});
      }
      const gemM=url.pathname.match(/^\/api\/admin\/players\/([^/]+)\/gems$/);
      if(gemM&&req.method==='POST'){
        const pid=decodeURIComponent(gemM[1]),delta=Math.max(-100000,Math.min(100000,+b.delta||0));
        if(pool)await pool.query('UPDATE players SET gems=GREATEST(0,COALESCE(gems,0)+$1),updated_at=now() WHERE pid=$2',[delta,pid]);
        else if(local.players[pid]){local.players[pid].gems=Math.max(0,(local.players[pid].gems||0)+delta);saveLocal();}
        return send(res,200,{ok:true});
      }
      const repM=url.pathname.match(/^\/api\/admin\/players\/([^/]+)\/repair$/);
      if(repM&&req.method==='POST'){
        const pid=decodeURIComponent(repM[1]);
        if(pool)await pool.query("UPDATE players SET wear='{}'::jsonb,updated_at=now() WHERE pid=$1",[pid]);
        else if(local.players[pid]){local.players[pid].wear={};saveLocal();}
        return send(res,200,{ok:true});
      }
      const unlockM=url.pathname.match(/^\/api\/admin\/players\/([^/]+)\/unlock$/);
      if(unlockM&&req.method==='POST'){
        const pid=decodeURIComponent(unlockM[1]);
        if(pool)await pool.query('UPDATE players SET owned=$1,unlocked_stage=24,updated_at=now() WHERE pid=$2',[JSON.stringify([0,1,2,3,4,5,6,7,8,9]),pid]);
        else if(local.players[pid]){local.players[pid].owned=[0,1,2,3,4,5,6,7,8,9];local.players[pid].unlockedStage=24;saveLocal();}
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/results/remove'&&req.method==='POST'){
        if(pool){if(b.id)await pool.query('DELETE FROM race_results WHERE id=$1',[+b.id]);
          else if(b.nonce)await pool.query('DELETE FROM race_results WHERE nonce=$1',[String(b.nonce)]);}
        else{local.results=local.results.filter(r=>!(b.nonce&&r.nonce===b.nonce));saveLocal();}
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/suspicious/dismiss'&&req.method==='POST'){
        if(pool)await pool.query('DELETE FROM suspicious_results WHERE id=$1',[+b.id]);
        else{local.suspicious=local.suspicious.filter((r,i)=>i!==+b.id);saveLocal();}
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/accounts/suspend'&&req.method==='POST'){
        const email=clean(b.email,80).trim().toLowerCase(),suspended=!!b.suspended;
        if(!validEmail(email))return send(res,400,{error:'invalid email'});
        if(ADMIN_EMAIL&&email===ADMIN_EMAIL)return send(res,400,{error:'cannot suspend admin'});
        let found=false;
        if(pool){
          const q=await pool.query('UPDATE accounts SET suspended=$1,suspended_reason=$2,updated_at=now() WHERE email=$3 RETURNING email',
            [suspended,clean(b.reason,120),email]);
          found=q.rows.length>0;
          if(suspended)await pool.query('DELETE FROM sessions WHERE email=$1',[email]);
        }else if(local.accounts[email]){
          local.accounts[email].suspended=suspended;
          local.accounts[email].suspended_reason=clean(b.reason,120);
          if(suspended)for(const k of Object.keys(local.sessions))
            if(local.sessions[k].email===email)delete local.sessions[k];
          found=true;saveLocal();
        }
        if(!found)return send(res,404,{error:'account not found'});
        // kick from queue/live race presence
        const accPid=pool?(await pool.query('SELECT pid FROM accounts WHERE email=$1',[email])).rows[0]?.pid
          :(local.accounts[email]||{}).pid;
        if(suspended&&accPid){mmQueue.delete(accPid);
          const code=mmByPid.get(accPid);
          if(code&&mmRaces.has(code)){const me=mmRaces.get(code).players.get(accPid);if(me)me.lastSeen=0;}
          mmByPid.delete(accPid);}
        return send(res,200,{ok:true,email,suspended});
      }
      if(url.pathname==='/api/admin/usernames/delete'&&req.method==='POST'){
        // admin deletes a username -> freed for another person
        const key=usernameKey(b.username||'');
        if(pool){await pool.query('DELETE FROM usernames WHERE username_key=$1',[key]);
          await pool.query("UPDATE accounts SET username='' WHERE lower(username)=$1",[key]);}
        else{if(local.usernames)delete local.usernames[key];
          for(const a of Object.values(local.accounts))
            if(usernameKey(a.username||'')===key)a.username='';
          saveLocal();}
        return send(res,200,{ok:true,deleted:true});
      }
      if(url.pathname==='/api/admin/chat-reports/dismiss'&&req.method==='POST'){
        if(pool)await pool.query('DELETE FROM chat_reports WHERE id=$1',[+b.id]).catch(()=>{});
        else{local.chatReports=(local.chatReports||[]).filter(r=>r.id!==+b.id);saveLocal();}
        const i=chatReportsMem.findIndex(r=>r.id===+b.id);if(i>=0)chatReportsMem.splice(i,1);
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/tournament/settle'&&req.method==='POST'){
        const wk=clean(b.weekKey,10)||omanWeek(Date.now()-7*24*3600*1000).key;
        await tournEnsureWeek(omanWeek(Date.parse(wk+'T00:00:00+04:00')));
        return send(res,200,{ok:true,...await tournSettleWeek(wk)});
      }
      if(url.pathname==='/api/admin/tournament/disqualify'&&req.method==='POST'){
        const wk=clean(b.weekKey,10)||omanWeek().key,pid=clean(b.pid,64),dq=b.disqualified!==false;
        if(pool)await pool.query('UPDATE tournament_entries SET disqualified=$3,updated_at=now() WHERE week_key=$1 AND pid=$2',[wk,pid,dq]);
        else{const e=(local.tournEntries||{})[wk+'|'+pid];if(e){e.disqualified=dq;saveLocal();}}
        return send(res,200,{ok:true,disqualified:dq});
      }
      if(url.pathname==='/api/admin/tournament/points'&&req.method==='POST'){
        const wk=clean(b.weekKey,10)||omanWeek().key,pid=clean(b.pid,64);
        const delta=Math.max(-100000,Math.min(100000,+b.delta||0));
        if(pool)await pool.query('UPDATE tournament_entries SET points=GREATEST(0,points+$3),updated_at=now() WHERE week_key=$1 AND pid=$2',[wk,pid,delta]);
        else{const e=(local.tournEntries||{})[wk+'|'+pid];if(e){e.points=Math.max(0,e.points+delta);saveLocal();}}
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/tournament/prize-claimed'&&req.method==='POST'){
        if(pool)await pool.query('UPDATE tournament_prizes SET notified_at=COALESCE(notified_at,now()) WHERE id=$1',[+b.id]);
        else{const pr=(local.tournPrizes||[]).find(x=>x.id===+b.id);if(pr){pr.notified=true;saveLocal();}}
        return send(res,200,{ok:true});
      }
      if(url.pathname==='/api/admin/announcement'&&req.method==='POST'){
        const text=clean(b.text,160);
        if(pool)await pool.query("INSERT INTO game_settings(key,value) VALUES('announcement',$1) ON CONFLICT(key) DO UPDATE SET value=$1,updated_at=now()",[text]);
        else{local.announcement=text;saveLocal();}
        return send(res,200,{ok:true,text});
      }
      return send(res,404,{error:'admin route not found'});
    }

    if (url.pathname === '/api/paypal/create-order' && req.method === 'POST') {
      const b = await readBody(req);
      const u = await sessionUser(req).catch(()=>null);
      if (!u || u.suspended) return send(res, 401, { ok:false, error:'sign in required' });
      if (!paypalConfigured()) return send(res, 503, { ok:false, error:'paypal not configured' });
      const productId = clean(b.productId, 40), prod = SHOP_PRODUCTS[productId];
      if (!prod) return send(res, 400, { ok:false, error:'unknown product' });
      if (rateLimited('pp:'+u.pid, 20, 3600000)) return send(res, 429, { ok:false, error:'too many orders' });
      const base = publicBase(req);
      const created = await paypalApi('/v2/checkout/orders','POST',{
        intent:'CAPTURE',
        purchase_units:[{amount:{currency_code:'USD',value:prod.price.toFixed(2)},
          custom_id:u.pid+'|'+productId, description:'Sailor Boat Race '+productId}],
        application_context:{brand_name:'Sailor Boat Race',user_action:'PAY_NOW',
          return_url:base+'/api/paypal/return',cancel_url:base+'/api/paypal/cancel'}});
      const approve=((created.data.links)||[]).find(l=>l.rel==='approve');
      if (created.status>=400 || !approve) return send(res, 502, { ok:false, error:'paypal order failed' });
      return send(res, 200, { ok:true, orderId:created.data.id, approveUrl:approve.href });
    }
    if (url.pathname === '/api/paypal/status' && req.method === 'GET') {
      const u = await sessionUser(req).catch(()=>null);
      if (!u || u.suspended) return send(res, 401, { ok:false, error:'sign in required' });
      if (!paypalConfigured()) return send(res, 503, { ok:false, error:'paypal not configured' });
      const orderId = clean(url.searchParams.get('orderId'), 64);
      if (!orderId) return send(res, 400, { ok:false, error:'orderId required' });
      const r = await paypalCaptureAndFulfill(orderId);
      return send(res, r.ok?200:(r.code||400), r);
    }
    if ((url.pathname === '/api/paypal/return' || url.pathname === '/api/paypal/cancel') && req.method === 'GET') {
      const orderId = clean(url.searchParams.get('token'), 64);
      let status = url.pathname.endsWith('cancel') ? 'cancelled' : 'pending';
      if (status==='pending' && orderId && paypalConfigured()) {
        try { const r = await paypalCaptureAndFulfill(orderId);
          status = r.fulfilled ? 'ok' : 'pending'; } catch(e) {}
      }
      res.writeHead(302,{Location:'boatrace://paypal?status='+status});
      return res.end();
    }
    if (url.pathname === '/api/vip/claim' && req.method === 'POST') {
      const b = await readBody(req);
      const u = await sessionUser(req).catch(()=>null);
      if (!u || u.suspended) return send(res, 401, { ok:false, error:'sign in required' });
      const r = await vipClaim(u.pid);
      return send(res, r.ok?200:(r.code||400), r);
    }
    if (url.pathname === '/api/results' && req.method === 'POST') {
      const b = await readBody(req);
      try { const r = await submitResult(b, req.socket.remoteAddress||'');
        return send(res, 200, { ok:true, verified:r.verified, counted:r.counted!==false, admin:!!r.admin }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e) }); }
    }
    if (url.pathname === '/api/leaderboard')
      return send(res, 200, { rows: await leaderboard() });
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      // Invite room: host waits (presence heartbeat) until a real friend joins
      // with the code, then both enter the race together. No computer opponent.
      const b = await readBody(req); const code = clean(b.code, 12).trim().toUpperCase();
      const su2=await sessionUser(req).catch(()=>null);b._email=su2?su2.email:'';b._admin=!!(su2&&su2.role==='admin');
      const pid=clean(b.host||b.pid,64);
      if(await suspendedCheck(req,pid,b.email))return send(res,403,{ok:false,error:'account suspended'});
      if (!/^[A-Z0-9]{4,12}$/.test(code)) return send(res, 400, { error: 'code required' });
      if (!pid) return send(res, 400, { error: 'pid required' });
      mmCleanup();
      const stage=Math.max(1,Math.min(24,+b.stage||1));
      let race=mmRaces.get(code);
      if(race&&race.players.has(pid)){
        race.players.get(pid).lastSeen=Date.now();
        const view=mmRaceView(race,pid);
        return send(res,200,{ok:true,status:race.players.size>=2?'matched':'waiting',
          matched:race.players.size>=2,online:mmOnlineCount(),...view});
      }
      if(!race){
        const now=Date.now();
        race={code,stage,startAt:0,createdAt:now,waiting:true,tournament:!!b.tournament,chat:[],chatSeq:0,blocks:new Map(),voiceReady:new Map(),
          players:new Map([[pid,{pid,name:clean(b.name,20)||'لاعب',
            boat:Math.max(0,Math.min(19,+b.boat||0)),email:clean(b._email||'',80).toLowerCase(),isAdmin:!!b._admin,cheatFlags:0,dist:0,x:0,speed:0,
            finished:false,finishTime:null,lastSeen:now,lastDistAt:now}]])};
        mmRaces.set(code,race);mmByPid.set(pid,code);mmQueue.delete(pid);
        mmPersistRoom(race,'waiting');
      }
      return send(res, 200, { ok:true,status:'waiting',matched:false,code,stage:race.stage,
        online:mmOnlineCount(),serverNow:Date.now(),
        players:[...race.players.values()].map(mmPlayerView) });
    }
    const roomM = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})(\/join)?$/);
    if (roomM && ((roomM[2] && req.method === 'POST') || (!roomM[2] && req.method === 'GET'))) {
      const code = roomM[1].toUpperCase();
      mmCleanup();
      let race=mmRaces.get(code);
      if (roomM[2]) {
        const b = await readBody(req),pid=clean(b.pid,64);
        const su3=await sessionUser(req).catch(()=>null);b._email=su3?su3.email:'';b._admin=!!(su3&&su3.role==='admin');
        if (!pid) return send(res, 400, { error: 'pid required' });
        if (!race) return send(res, 404, { error: 'room not found' });
        if (!race.players.has(pid)) {
          if (race.players.size>=2) return send(res, 409, { error: 'room full' });
          const now=Date.now();
          race.players.set(pid,{pid,name:clean(b.name,20)||'لاعب',
            boat:Math.max(0,Math.min(19,+b.boat||0)),email:clean(b._email||'',80).toLowerCase(),isAdmin:!!b._admin,cheatFlags:0,dist:0,x:0,speed:0,
            finished:false,finishTime:null,lastSeen:now,lastDistAt:now});
          mmByPid.set(pid,code);mmQueue.delete(pid);
          race.waiting=false;race.startAt=now+6000; // synchronized start for both
          for(const pl of race.players.values()){pl.dist=0;pl.finished=false;pl.finishTime=null;pl.lastSeen=now;pl.lastDistAt=now;}
          mmPersistRoom(race,'racing');
        } else race.players.get(pid).lastSeen=Date.now();
        return send(res,200,{ok:true,status:'matched',matched:true,
          online:mmOnlineCount(),...mmRaceView(race,pid)});
      }
      // GET: host heartbeat / poll while waiting for the friend
      const pid=clean(url.searchParams.get('pid'),64);
      if (!race) {
        if (pool) {
          const r = await pool.query('SELECT code,host_pid AS host,stage,status FROM rooms WHERE code=$1', [code]);
          if (!r.rows.length) return send(res, 404, { error: 'room not found' });
          const pl = await pool.query('SELECT pid,name,dist FROM room_players WHERE code=$1', [code]);
          return send(res, 200, { ok:true,status:'waiting',matched:false,code,
            room:r.rows[0],players:pl.rows,online:mmOnlineCount(),serverNow:Date.now() });
        }
        const room = local.rooms[code];
        if (!room) return send(res, 404, { error: 'room not found' });
        return send(res, 200, { ok:true,status:'waiting',matched:false,code,room,
          players:room.players,online:mmOnlineCount(),serverNow:Date.now() });
      }
      if(pid&&race.players.has(pid)) race.players.get(pid).lastSeen=Date.now();
      const matched=race.players.size>=2&&race.startAt>0;
      return send(res,200,{ok:true,status:matched?'matched':'waiting',matched,
        online:mmOnlineCount(),...mmRaceView(race,pid)});
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});
initDb().then(() => server.listen(PORT, () => {
  console.log('boat-race-server on', PORT, pool ? '(postgres)' : '(local json)');
  tournLazySettle().catch(()=>{});
  setInterval(()=>tournLazySettle().catch(()=>{}),60000); // auto-delivery cron while awake
}))
  .catch(e => { console.error('db init failed', e.message); process.exit(1); });
