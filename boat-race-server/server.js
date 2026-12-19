'use strict';
/* سباق البحار — API server.
   With DATABASE_URL (Neon Postgres): full persistence.
   Without it: local JSON file DB (for testing only). No secrets in code. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8791;
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false } });
}
const DB_FILE = path.join(__dirname, 'local-db.json');
let local = { players: {}, results: [], rooms: {}, accounts: {}, suspicious: [], nonces: {} };
if (!pool && fs.existsSync(DB_FILE)) {
  try { local = Object.assign(local, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
}
function saveLocal() { if (!pool) fs.writeFileSync(DB_FILE, JSON.stringify(local)); }

async function initDb() {
  if (!pool) return;
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
const clean = (v, max) => String(v == null ? '' : v).slice(0, max || 40);

async function syncPlayer(p) {
  const row = { pid: clean(p.pid, 64), name: clean(p.name, 20),
    coins: Math.max(0, Math.min(1e9, +p.coins || 0)),
    owned: Array.isArray(p.owned) ? p.owned.slice(0, 6) : [0],
    sel: +p.sel || 0, unlockedStage: Math.max(1, Math.min(24, +p.unlockedStage || 1)),
    stars: p.stars || {}, best: p.best || {}, up: p.up || {}, email: clean(p.email,80).toLowerCase(), xp:+p.xp||0, wins:+(p.stats&&p.stats.wins)||0, races:+(p.stats&&p.stats.races)||0, points:+p.points||(+p.xp||0), boat:+p.sel||0, isAdmin:false };
  if (!row.pid) throw new Error('pid required');
  if (pool) {
    await pool.query(
      `INSERT INTO players(pid,name,coins,owned,sel,unlocked_stage,stars,best,upgrades,email,xp,wins,races,points,boat,is_admin)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT(pid) DO UPDATE SET name=$2,coins=$3,owned=$4,sel=$5,
         unlocked_stage=$6,stars=$7,best=$8,upgrades=$9,email=$10,xp=$11,wins=$12,races=$13,points=$14,boat=$15,is_admin=$16,updated_at=now()`,
      [row.pid, row.name, row.coins, JSON.stringify(row.owned), row.sel,
       row.unlockedStage, JSON.stringify(row.stars), JSON.stringify(row.best),
       JSON.stringify(row.up), row.email, row.xp, row.wins, row.races, row.points, row.boat, row.isAdmin]);
    for (const [stage, time] of Object.entries(row.best)) {
      await pool.query(
        `INSERT INTO race_results(pid,stage,time_seconds)
         SELECT $1,$2,$3 WHERE NOT EXISTS
           (SELECT 1 FROM race_results WHERE pid=$1 AND stage=$2 AND time_seconds<=$3)`,
        [row.pid, +stage, +time]);
    }
  } else {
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
function stageLen(n){return 900+n*70;}
function validateResult(b){
  const stage=+b.stage,time=+b.time,dist=+b.dist,avg=+b.avgSpeed,max=+b.maxSpeed;
  const coins=+b.coins||0,gates=+b.gates||0,pos=+b.position||0;
  if(!(stage>=1&&stage<=24))return 'bad stage';
  if(!(time>=8&&time<=600))return 'impossible time';
  const len=stageLen(stage);
  if(Math.abs(dist-len)>2)return 'teleport: distance mismatch';
  const realAvg=len/time;
  if(Math.abs(avg-realAvg)>Math.max(2,realAvg*0.15))return 'speed mismatch';
  // fastest legit: admin golden boat turbo ceiling ~220; normal ~90
  if(!(max>0&&max<=260))return 'impossible max speed';
  if(realAvg>170)return 'impossible average speed';
  if(coins<0||coins>Math.floor(len/90)*10+25*8)return 'impossible coins';
  if(gates<0||gates>3+Math.floor(stage/3))return 'impossible gates';
  if(pos<1||pos>4)return 'bad position';
  if(!b.nonce||String(b.nonce).length<8)return 'missing nonce';
  return null;
}
async function isAdminAccount(email){
  if(!email)return false;
  if(pool){const q=await pool.query('SELECT role FROM accounts WHERE email=$1',[email]);
    return !!(q.rows[0]&&q.rows[0].role==='admin');}
  const a=local.accounts[email];return !!(a&&a.role==='admin');
}
async function submitResult(b,ip){
  const pid=clean(b.pid,64),email=clean(b.email,80).toLowerCase();
  if(!pid)throw Object.assign(new Error('pid required'),{code:400});
  if(rateLimited('res:'+pid,30,60000)||rateLimited('ip:'+ip,120,60000))
    throw Object.assign(new Error('rate limited'),{code:429});
  const reason=validateResult(b);
  const admin=await isAdminAccount(email);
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
      `SELECT p.name, p.email, p.coins, p.xp, p.wins, p.races, p.points, p.boat, (a.role='admin') AS is_admin,
              r.stage, MIN(r.time_seconds) AS time
       FROM race_results r JOIN players p ON p.pid=r.pid LEFT JOIN accounts a ON a.email=p.email WHERE r.verified=TRUE
       GROUP BY p.pid,p.name,p.email,p.coins,p.xp,p.wins,p.races,p.points,p.boat,a.role,r.stage
       ORDER BY p.points DESC, time ASC LIMIT 30`);
    return q.rows.map(r => ({ name: r.name || 'لاعب', stage: r.stage, time: +r.time,
      coins:+r.coins||0, xp:+r.xp||0, wins:+r.wins||0, races:+r.races||0,
      points:+r.points||0, boat:+r.boat||0, isAdmin:!!r.is_admin, verified:true }));
  }
  return local.results.filter(r=>r.verified).slice().sort((a,b)=>(((local.players[b.pid]||{}).points||0)-((local.players[a.pid]||{}).points||0))||a.time-b.time).slice(0,30)
    .map(r => { const p=local.players[r.pid]||{}; return { name:p.name||'لاعب', stage:r.stage, time:r.time,
      coins:p.coins||0, xp:p.xp||0, wins:p.wins||0, races:p.races||0, points:p.points||0,
      boat:(r.boat!=null?r.boat:p.boat)||0, isAdmin:!!((local.accounts[p.email]||{}).role==='admin'), verified:true }; });
}
const validEmail=e=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
function hashPw(password,salt){return crypto.scryptSync(String(password),salt,64).toString('hex');}
async function authAccount(b,register){
  const email=clean(b.email,80).trim().toLowerCase(), password=String(b.password||'');
  if(!validEmail(email)) throw Object.assign(new Error('invalid email'),{code:400});
  if(password.length<6) throw Object.assign(new Error('password too short'),{code:400});
  if(pool){
    const q=await pool.query('SELECT * FROM accounts WHERE email=$1',[email]);
    if(register){
      if(q.rows.length) throw Object.assign(new Error('email already registered'),{code:409});
      const pid=clean(b.pid,64)||('p'+crypto.randomBytes(6).toString('hex'));
      const salt=crypto.randomBytes(16).toString('hex');
      await pool.query('INSERT INTO accounts(email,pid,name,salt,password_hash) VALUES($1,$2,$3,$4,$5)',
        [email,pid,clean(b.name,20),salt,hashPw(password,salt)]);
      return {email,pid,name:clean(b.name,20)};
    }
    if(!q.rows.length) throw Object.assign(new Error('account not found'),{code:404});
    const a=q.rows[0],calc=hashPw(password,a.salt);
    if(!crypto.timingSafeEqual(Buffer.from(calc),Buffer.from(a.password_hash)))
      throw Object.assign(new Error('wrong password'),{code:401});
    return {email,pid:a.pid,name:a.name||''};
  }
  const ex=local.accounts[email];
  if(register){
    if(ex) throw Object.assign(new Error('email already registered'),{code:409});
    const pid=clean(b.pid,64)||('p'+crypto.randomBytes(6).toString('hex'));
    const salt=crypto.randomBytes(16).toString('hex');
    local.accounts[email]={email,pid,name:clean(b.name,20),salt,password_hash:hashPw(password,salt)};
    saveLocal();return {email,pid,name:clean(b.name,20)};
  }
  if(!ex) throw Object.assign(new Error('account not found'),{code:404});
  const calc=hashPw(password,ex.salt);
  if(!crypto.timingSafeEqual(Buffer.from(calc),Buffer.from(ex.password_hash)))
    throw Object.assign(new Error('wrong password'),{code:401});
  return {email,pid:ex.pid,name:ex.name||''};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (url.pathname === '/health')
      return send(res, 200, { ok: true, db: pool ? 'postgres' : 'local-json',
        players: pool ? undefined : Object.keys(local.players).length });
    if (url.pathname === '/api/players/sync' && req.method === 'POST') {
      const p = await readBody(req); const row = await syncPlayer(p);
      return send(res, 200, { ok: true, pid: row.pid });
    }
    if ((url.pathname === '/api/auth/register' || url.pathname === '/api/auth/login') && req.method === 'POST') {
      const b = await readBody(req);
      try { const a = await authAccount(b, url.pathname.endsWith('register'));
        return send(res, 200, { ok:true, email:a.email, pid:a.pid, name:a.name }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e) }); }
    }
    if (url.pathname === '/api/results' && req.method === 'POST') {
      const b = await readBody(req);
      try { const r = await submitResult(b, req.socket.remoteAddress||'');
        return send(res, 200, { ok:true, verified:r.verified }); }
      catch(e){ return send(res, e.code||400, { error:String(e.message||e) }); }
    }
    if (url.pathname === '/api/leaderboard')
      return send(res, 200, { rows: await leaderboard() });
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const b = await readBody(req); const code = clean(b.code, 6).toUpperCase();
      if (!code) return send(res, 400, { error: 'code required' });
      if (pool) {
        await pool.query(`INSERT INTO rooms(code,host_pid,stage) VALUES($1,$2,$3)
          ON CONFLICT(code) DO NOTHING`, [code, clean(b.host, 64), +b.stage || 1]);
        await pool.query(`INSERT INTO room_players(code,pid,name) VALUES($1,$2,$3)
          ON CONFLICT DO NOTHING`, [code, clean(b.host, 64), clean(b.name, 20)]);
      } else {
        local.rooms[code] = { code, host: b.host, players: [{ pid: b.host, name: b.name || '' }] };
        saveLocal();
      }
      return send(res, 200, { ok: true, code });
    }
    const joinM = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{4,6})\/join$/);
    if (joinM && req.method === 'POST') {
      const b = await readBody(req); const code = joinM[1];
      if (pool) {
        const r = await pool.query('SELECT code FROM rooms WHERE code=$1', [code]);
        if (!r.rows.length) return send(res, 404, { error: 'room not found' });
        await pool.query(`INSERT INTO room_players(code,pid,name) VALUES($1,$2,$3)
          ON CONFLICT DO NOTHING`, [code, clean(b.pid, 64), clean(b.name, 20)]);
        const pl = await pool.query('SELECT pid,name,dist FROM room_players WHERE code=$1', [code]);
        return send(res, 200, { ok: true, code, players: pl.rows });
      }
      const room = local.rooms[code];
      if (!room) return send(res, 404, { error: 'room not found' });
      if (!room.players.find(p => p.pid === b.pid))
        room.players.push({ pid: b.pid, name: b.name || '' });
      saveLocal();
      return send(res, 200, { ok: true, code, players: room.players });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});
initDb().then(() => server.listen(PORT, () =>
  console.log('boat-race-server on', PORT, pool ? '(postgres)' : '(local json)')))
  .catch(e => { console.error('db init failed', e.message); process.exit(1); });
