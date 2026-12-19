'use strict';
/* أسئلة رمضان — live online quiz server. Separate DB: DATABASE_URL (Neon) stores
   whole state in ramadan_state JSONB; without it local JSON (testing). No secrets in code. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||8792,ADMIN=(process.env.ADMIN_EMAIL||'salimgggggss@gmail.com').toLowerCase();
let pool=null;
if(process.env.DATABASE_URL){const{Pool}=require('pg');pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}})}
const DB_FILE=path.join(__dirname,'local-db.json');
let S={accounts:{},sessions:{},questions:require('./questions'),rooms:{},schedule:null,seq:1000};
if(!pool&&fs.existsSync(DB_FILE)){try{S=Object.assign(S,JSON.parse(fs.readFileSync(DB_FILE,'utf8')))}catch(e){}}
let saveT=null;
function save(){if(pool){clearTimeout(saveT);saveT=setTimeout(()=>{pool.query("INSERT INTO ramadan_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=$1",[JSON.stringify(S)]).catch(()=>{})},150)}
 else fs.writeFileSync(DB_FILE,JSON.stringify(S))}
async function initDb(){if(!pool)return;await pool.query("CREATE TABLE IF NOT EXISTS ramadan_state(id INT PRIMARY KEY,data JSONB NOT NULL)");
 const r=await pool.query("SELECT data FROM ramadan_state WHERE id=1");
 if(r.rows[0])S=Object.assign(S,r.rows[0].data);else save()}
const clean=(v,m)=>String(v==null?'':v).slice(0,m||60).trim();
const tok=()=>crypto.randomBytes(24).toString('hex');
function hash(p,salt){return crypto.scryptSync(p,salt,32).toString('hex')}
function send(res,code,obj){res.writeHead(code,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(obj))}
function body(req){return new Promise(r=>{let d='';req.on('data',c=>{d+=c;if(d.length>400000)req.destroy()});req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch(e){r({})}})})}
function auth(req){const t=(req.headers.authorization||'').replace('Bearer ','');const email=S.sessions[t];return email?S.accounts[email]:null}
function pub(a){return{name:a.name,email:a.email,points:a.points||0,coins:a.coins||0,gems:a.gems||0,wins:a.wins||0,isAdmin:a.email===ADMIN}}
function newAccount(name,email,pass){const salt=crypto.randomBytes(8).toString('hex');
 const a={name:clean(name,24)||'متسابق',email,pass:pass?hash(pass,salt):'',salt,points:0,coins:200,gems:5,wins:0,suspended:false,lastSeen:Date.now()};
 S.accounts[email]=a;return a}
function session(a){const t=tok();S.sessions[t]=a.email;save();return t}
function onlineCount(){const now=Date.now();return Object.values(S.accounts).filter(a=>now-(a.lastSeen||0)<120000).length}
const QTIME=+process.env.QTIME_MS||15000,RTIME=+process.env.RTIME_MS||5000;
function pickQuestions(cat,seedStr){let qs=S.questions.filter(q=>!cat||cat==='all'||q.cat===cat);
 if(qs.length<10)qs=S.questions.slice();
 let seed=0;for(const c of String(seedStr))seed=(seed*31+c.charCodeAt(0))>>>0;
 const rnd=()=>{seed=(seed*1103515245+12345)>>>0;return seed/4294967296};
 qs=qs.slice();for(let i=qs.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[qs[i],qs[j]]=[qs[j],qs[i]]}
 return qs.slice(0,10).map(q=>q.id)}
function makeRoom(host,cat,kind){let code;do{code=Array.from({length:6},()=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random()*32)]).join('')}while(S.rooms[code]);
 const room={code,host:host.email,cat:cat||'all',kind:kind||'private',players:{},phase:'lobby',qIds:[],startAt:0,answers:{},prized:false,created:Date.now()};
 room.players[host.email]={name:host.name,score:0};S.rooms[code]=room;save();return room}
function roomPhase(room){if(room.phase==='lobby')return{phase:'lobby'};
 const el=Date.now()-room.startAt;
 if(el<0)return{phase:'starting',startsInMs:-el};
 const idx=Math.floor(el/(QTIME+RTIME));
 if(idx>=room.qIds.length)return{phase:'done'};
 const inQ=el%(QTIME+RTIME);
 return inQ<QTIME?{phase:'question',qIndex:idx,phaseEndsAt:room.startAt+idx*(QTIME+RTIME)+QTIME}
   :{phase:'reveal',qIndex:idx,phaseEndsAt:room.startAt+(idx+1)*(QTIME+RTIME)}}
function finishRoom(room){if(room.prized)return;room.prized=true;
 const ranked=Object.entries(room.players).sort((a,b)=>b[1].score-a[1].score);
 const prizes=[[500,5],[300,2],[200,1]];
 ranked.forEach(([email,p],i)=>{const a=S.accounts[email];if(!a)return;
  a.points=(a.points||0)+p.score;
  if(i<3&&p.score>0){a.coins=(a.coins||0)+prizes[i][0];a.gems=(a.gems||0)+prizes[i][1];if(i===0)a.wins=(a.wins||0)+1;
   room.prizeFor=room.prizeFor||{};room.prizeFor[email]={coins:prizes[i][0],gems:prizes[i][1]}}});
 save()}
function roomState(room,me){const ph=roomPhase(room);
 if(ph.phase==='done')finishRoom(room);
 const players=Object.values(room.players).sort((a,b)=>b.score-a.score);
 const out={code:room.code,phase:ph.phase,players,isHost:me&&room.host===me.email,total:room.qIds.length,qTimeMs:QTIME,rTimeMs:RTIME,startsInMs:ph.startsInMs||0};
 if(ph.qIndex!=null){const q=S.questions.find(x=>x.id===room.qIds[ph.qIndex]);
  out.qIndex=ph.qIndex;out.phaseEndsAt=ph.phaseEndsAt;
  out.myAnswer=me&&room.answers[ph.qIndex]&&room.answers[ph.qIndex][me.email]!=null?room.answers[ph.qIndex][me.email].choice:null;
  out.question={q:q.q,qEn:q.qEn,options:q.options,optionsEn:q.optionsEn,cat:q.cat};
  if(ph.phase==='reveal'){out.question.answer=q.answer;out.question.explain=q.explain;out.question.explainEn=q.explainEn}}
 if(ph.phase==='done'&&me&&room.prizeFor&&room.prizeFor[me.email])out.prize=room.prizeFor[me.email];
 return out}
function joinRoom(room,me){if(!room.players[me.email])room.players[me.email]={name:me.name,score:0};save()}
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://x'),p=u.pathname;
 if(req.method==='OPTIONS')return send(res,200,{});
 try{
 if(p==='/'||p==='/app'||p==='/app/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'app','index.html')))}
 if(p==='/admin'||p==='/admin/'){res.writeHead(302,{Location:'/app/'});return res.end()}
 if(p==='/health')return send(res,200,{ok:true,db:pool?'postgres':'local',app:'ramadan-quiz',questions:S.questions.length});
 if(p==='/privacy'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<meta charset=utf-8><h1>أسئلة رمضان — الخصوصية</h1><p>نحفظ الاسم والبريد والنقاط والجوائز فقط لتشغيل المسابقة. لا إعلانات خادشة ولا بيع للبيانات.</p>')}
 if(p==='/api/auth/google'){
   if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET)return send(res,503,{error:'Google login not configured yet'});
   const proto=req.headers['x-forwarded-proto']||'https',host=req.headers.host;
   const red=`${proto}://${host}/api/auth/google/callback`;
   const app=u.searchParams.get('app')||'web';
   const gu='https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({client_id:process.env.GOOGLE_CLIENT_ID,redirect_uri:red,response_type:'code',scope:'openid email profile',state:app,prompt:'select_account'});
   res.writeHead(302,{Location:gu});return res.end()}
 if(p==='/api/auth/google/callback'){
   const code=u.searchParams.get('code'),app=u.searchParams.get('state')||'web';
   const proto=req.headers['x-forwarded-proto']||'https',host=req.headers.host;
   const tr=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
     body:new URLSearchParams({code,client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:`${proto}://${host}/api/auth/google/callback`,grant_type:'authorization_code'})});
   const tj=await tr.json();if(!tj.access_token)return send(res,401,{error:'google failed'});
   const ur=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:'Bearer '+tj.access_token}});
   const ui=await ur.json(),email=clean(ui.email,80).toLowerCase();
   if(!email)return send(res,401,{error:'no email'});
   let a=S.accounts[email]||newAccount(ui.name||'متسابق',email,'');
   if(a.suspended)return send(res,403,{error:'account suspended'});
   const t=session(a);
   const dest=app==='android'?`ramadanquiz://auth?session=${t}`:`/app/?session=${t}`;
   res.writeHead(302,{Location:dest});return res.end()}
 const b=req.method==='POST'?await body(req):{};
 if(p==='/api/auth/register'||p==='/api/auth/login'||p==='/api/auth/guest'){
   let a;
   if(p.endsWith('guest')){const email='guest'+tok().slice(0,10)+'@guest.local';a=newAccount(clean(b.name,24)||'ضيف',email,'')}
   else{const email=clean(b.email,80).toLowerCase(),pass=String(b.password||'');
     if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||pass.length<6)return send(res,400,{error:'بريد صحيح وكلمة مرور 6 أحرف على الأقل'});
     if(p.endsWith('register')){if(S.accounts[email])return send(res,409,{error:'الحساب موجود، سجّل دخولك'});a=newAccount(b.name,email,pass)}
     else{a=S.accounts[email];if(!a||!a.pass||a.pass!==hash(pass,a.salt))return send(res,401,{error:'البريد أو كلمة المرور غير صحيحة'})}}
   if(a.suspended)return send(res,403,{error:'الحساب موقوف'});
   a.lastSeen=Date.now();return send(res,200,{token:session(a),me:pub(a)})}
 const me=auth(req);
 if(!me)return send(res,401,{error:'سجّل دخولك أولاً'});
 if(me.suspended)return send(res,403,{error:'الحساب موقوف'});
 me.lastSeen=Date.now();
 if(p==='/api/me'){const now=Date.now();
   const onlinePlayers=Object.values(S.accounts).filter(a=>now-(a.lastSeen||0)<120000)
     .sort((x,y)=>(y.points||0)-(x.points||0)).slice(0,12).map(a=>({name:a.name,points:a.points||0}));
   return send(res,200,{me:pub(me),online:onlineCount(),onlinePlayers,schedule:S.schedule})}
 if(p==='/api/leaderboard'){const board=Object.values(S.accounts).filter(a=>!a.email.endsWith('@guest.local'))
   .sort((x,y)=>(y.points||0)-(x.points||0)).slice(0,30).map(a=>({name:a.name,points:a.points||0,wins:a.wins||0}));
   return send(res,200,{board})}
 if(p==='/api/room/live'||p==='/api/room/daily'){
   const kind=p.endsWith('live')?'live':'daily';
   const day=new Date().toISOString().slice(0,10);
   let room=Object.values(S.rooms).find(r=>r.kind===kind&&(kind==='live'?roomPhase(r).phase!=='done':r.day===day));
   if(!room){room=makeRoom(me,b.cat,kind);room.day=day;
     if(kind==='live'){room.qIds=pickQuestions(b.cat,room.code);room.startAt=Date.now()+20000;room.phase='playing'}}
   joinRoom(room,me);return send(res,200,{code:room.code})}
 if(p==='/api/room/create'){const room=makeRoom(me,b.cat,'private');return send(res,200,{code:room.code})}
 if(p==='/api/room/join'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   if(roomPhase(room).phase==='done')return send(res,410,{error:'انتهت هذه المسابقة'});
   joinRoom(room,me);return send(res,200,{code:room.code})}
 if(p==='/api/room/start'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||room.host!==me.email)return send(res,403,{error:'المضيف فقط يبدأ'});
   if(room.phase==='lobby'){room.qIds=pickQuestions(room.cat,room.code+Date.now());room.startAt=Date.now()+3000;room.phase='playing';save()}
   return send(res,200,{ok:true})}
 if(p==='/api/room/state'){const room=S.rooms[clean(u.searchParams.get('code'),6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   return send(res,200,{room:roomState(room,me)})}
 if(p==='/api/room/answer'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||!room.players[me.email])return send(res,403,{error:'لست في الغرفة'});
   const ph=roomPhase(room);
   if(ph.phase!=='question'||ph.qIndex!==+b.qIndex)return send(res,409,{error:'انتهى وقت هذا السؤال'});
   room.answers[ph.qIndex]=room.answers[ph.qIndex]||{};
   if(room.answers[ph.qIndex][me.email]!=null)return send(res,409,{error:'أجبت مسبقاً'});
   const q=S.questions.find(x=>x.id===room.qIds[ph.qIndex]);
   const choice=+b.choice,correct=choice===q.answer;
   const remain=ph.phaseEndsAt-Date.now();
   const gained=correct?100+Math.round(remain/QTIME*50):0;
   room.answers[ph.qIndex][me.email]={choice,at:Date.now(),gained};
   room.players[me.email].score+=gained;save();
   return send(res,200,{correct,gained})}
 if(p.startsWith('/api/admin/')){
   if(me.email!==ADMIN)return send(res,403,{error:'admin only'});
   if(p==='/api/admin/overview')return send(res,200,{players:Object.keys(S.accounts).length,rooms:Object.keys(S.rooms).length,questions:S.questions});
   if(p==='/api/admin/question'){const opts=(b.options||[]).map(o=>clean(o,80)).filter(Boolean);
     if(!clean(b.q,200)||opts.length<2)return send(res,400,{error:'سؤال وخياران على الأقل'});
     const q={id:'q'+(++S.seq),cat:clean(b.cat,20)||'general',q:clean(b.q,200),options:opts,qEn:clean(b.qEn,200)||clean(b.q,200),
       optionsEn:(b.optionsEn||opts).map(o=>clean(o,80)),answer:Math.min(opts.length-1,Math.max(0,+b.answer||0)),
       explain:clean(b.explain,300),explainEn:clean(b.explainEn,300)||clean(b.explain,300)};
     S.questions.push(q);save();return send(res,200,{ok:true,id:q.id})}
   if(p==='/api/admin/question/delete'){S.questions=S.questions.filter(q=>q.id!==b.id);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/schedule'){S.schedule=+b.at||null;save();return send(res,200,{ok:true})}
   if(p==='/api/admin/suspend'){const a=S.accounts[clean(b.email,80).toLowerCase()];
     if(!a)return send(res,404,{error:'غير موجود'});a.suspended=!!b.suspend;save();return send(res,200,{ok:true})}
 }
 return send(res,404,{error:'not found'});
 }catch(e){return send(res,500,{error:String(e.message||e)})}
});
initDb().then(()=>server.listen(PORT,()=>console.log('ramadan-quiz on',PORT,'db',pool?'postgres':'local')));
