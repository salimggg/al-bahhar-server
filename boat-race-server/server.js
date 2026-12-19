'use strict';
/* سباق البحار — API server.
   With DATABASE_URL (Neon Postgres): full persistence.
   Without it: local JSON file DB (for testing only). No secrets in code. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8791;
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false } });
}
const DB_FILE = path.join(__dirname, 'local-db.json');
let local = { players: {}, results: [], rooms: {} };
if (!pool && fs.existsSync(DB_FILE)) {
  try { local = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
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
    stars: p.stars || {}, best: p.best || {}, up: p.up || {} };
  if (!row.pid) throw new Error('pid required');
  if (pool) {
    await pool.query(
      `INSERT INTO players(pid,name,coins,owned,sel,unlocked_stage,stars,best,upgrades)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(pid) DO UPDATE SET name=$2,coins=$3,owned=$4,sel=$5,
         unlocked_stage=$6,stars=$7,best=$8,upgrades=$9,updated_at=now()`,
      [row.pid, row.name, row.coins, JSON.stringify(row.owned), row.sel,
       row.unlockedStage, JSON.stringify(row.stars), JSON.stringify(row.best),
       JSON.stringify(row.up)]);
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
async function leaderboard() {
  if (pool) {
    const q = await pool.query(
      `SELECT p.name, r.stage, MIN(r.time_seconds) AS time
       FROM race_results r JOIN players p ON p.pid=r.pid
       GROUP BY p.name, r.stage ORDER BY time ASC LIMIT 20`);
    return q.rows.map(r => ({ name: r.name || 'لاعب', stage: r.stage, time: +r.time }));
  }
  return local.results.slice().sort((a, b) => a.time - b.time).slice(0, 20)
    .map(r => ({ name: (local.players[r.pid] || {}).name || 'لاعب', stage: r.stage, time: r.time }));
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
