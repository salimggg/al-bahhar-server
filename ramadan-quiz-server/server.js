'use strict';
/* مسابقة رمضان – Ramadan Quiz. Real online contests.
   Storage: Neon PostgreSQL via DATABASE_URL (state JSONB, preserved/migrated in place);
   local JSON only for tests. Equivalent real DB/auth/realtime-polling to requested Supabase
   stack, because this service/database are already live and separate. No secrets in code. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||8792;
const ADMIN=(process.env.ADMIN_EMAIL||'salimgggggss@gmail.com').toLowerCase();
const CATS=['ramadan','quran','seerah','islamic','history','general','riddles'];
let pool=null;
if(process.env.DATABASE_URL){const{Pool}=require('pg');pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}})}
const DB_FILE=path.join(__dirname,'local-db.json');
const seedQuestions=()=>require('./questions');
let S={accounts:{},sessions:{},questions:seedQuestions(),rooms:{},schedule:null,seq:1000,
 settings:{timezone:'Asia/Muscat',registrationEnabled:true,contestsEnabled:true,logoUrl:'/logo.jpg',banner:'',colors:{cream:'#fff8ec',navy:'#071f4d',gold:'#c9971c'}},
 prizes:[],contests:[],notifications:[],winners:[],liveCode:null,seedVersion:0,nextPublicId:100001};
if(!pool&&fs.existsSync(DB_FILE)){try{S=Object.assign(S,JSON.parse(fs.readFileSync(DB_FILE,'utf8')))}catch(e){}}
let saveT=null,dirty=false;
function save(){dirty=true;if(pool){clearTimeout(saveT);saveT=setTimeout(async()=>{try{await pool.query("INSERT INTO ramadan_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=$1",[JSON.stringify(S)]);dirty=false}catch(e){console.error('db save',e.message)}},120)}
 else{fs.writeFileSync(DB_FILE,JSON.stringify(S));dirty=false}}
function migrate(){
 S.settings=Object.assign({timezone:'Asia/Muscat',registrationEnabled:true,contestsEnabled:true,logoUrl:'/logo.jpg',banner:'',colors:{cream:'#fff8ec',navy:'#071f4d',gold:'#c9971c'}},S.settings||{});
 S.prizes=S.prizes||[];S.contests=S.contests||[];S.notifications=S.notifications||[];S.winners=S.winners||[];S.rooms=S.rooms||{};
 // Merge the 100 reviewable seed questions without deleting admin questions/accounts.
 const have=new Set((S.questions||[]).map(q=>q.q));
 for(const q of seedQuestions())if(!have.has(q.q))S.questions.push(q);
 for(const q of S.questions){if(q.cat==='prophets')q.cat='seerah';if(!CATS.includes(q.cat))q.cat='general';q.status=q.status||'approved'}
 S.nextPublicId=S.nextPublicId||100001;
 const used=new Set(Object.values(S.accounts).map(a=>a.publicId).filter(Boolean));
 for(const a of Object.values(S.accounts).sort((x,y)=>(x.created||0)-(y.created||0)||x.email.localeCompare(y.email))){
  if(!a.publicId){while(used.has('RQ-'+S.nextPublicId))S.nextPublicId++;a.publicId='RQ-'+(S.nextPublicId++);used.add(a.publicId)}
  a.points=a.points||0;a.wins=a.wins||0;a.participations=a.participations||0;a.history=a.history||[];a.periods=a.periods||{};a.photo=a.photo||'';a.badges=a.badges||[]}
 // Drop only long-finished rooms to keep state bounded; never accounts/questions.
 const cut=Date.now()-7*864e5;for(const [c,r] of Object.entries(S.rooms))if((r.created||0)<cut&&roomPhase(r).phase==='done')delete S.rooms[c];
 S.seedVersion=2;save();
}
async function initDb(){if(!pool){migrate();return}
 await pool.query("CREATE TABLE IF NOT EXISTS ramadan_state(id INT PRIMARY KEY,data JSONB NOT NULL)");
 const r=await pool.query("SELECT data FROM ramadan_state WHERE id=1");
 if(r.rows[0])S=Object.assign(S,r.rows[0].data);migrate()}
const clean=(v,m)=>String(v==null?'':v).slice(0,m||60).trim();
const tok=()=>crypto.randomBytes(24).toString('hex');
const hash=(p,salt)=>crypto.scryptSync(p,salt,32).toString('hex');
function send(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Cache-Control':'no-store'});res.end(JSON.stringify(obj))}
function body(req){return new Promise(r=>{let d='';req.on('data',c=>{d+=c;if(d.length>2500000)req.destroy()});req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch(e){r({})}})})}
function auth(req){const t=(req.headers.authorization||'').replace('Bearer ','');const email=S.sessions[t];return email?S.accounts[email]:null}
function rankOf(a){const arr=Object.values(S.accounts).filter(x=>!x.email.endsWith('@guest.local')).sort((x,y)=>(y.points||0)-(x.points||0));const i=arr.findIndex(x=>x.email===a.email);return i<0?null:i+1}
function badges(a){const b=[];if((a.wins||0)>=1)b.push('🏆 بطل مسابقة');if((a.participations||0)>=5)b.push('🌙 متسابق نشيط');if((a.points||0)>=1000)b.push('⭐ 1000 نقطة');if((a.points||0)>=5000)b.push('👑 نجم رمضان');return b}
function pub(a){return{publicId:a.publicId||'',name:a.name,email:a.email,photo:a.photo||'',points:a.points||0,coins:a.coins||0,gems:a.gems||0,wins:a.wins||0,participations:a.participations||0,rank:rankOf(a),badges:badges(a),history:(a.history||[]).slice(-20).reverse(),isAdmin:a.email===ADMIN,isGuest:a.email.endsWith('@guest.local')}}
function newAccount(name,email,pass,photo){const salt=crypto.randomBytes(8).toString('hex');
 const a={publicId:'RQ-'+((S.nextPublicId=(S.nextPublicId||100001)+1)-1),name:clean(name,40)||'متسابق',email,photo:clean(photo,500),pass:pass?hash(pass,salt):'',salt,points:0,coins:0,gems:0,wins:0,participations:0,history:[],periods:{},suspended:false,lastSeen:Date.now(),created:Date.now()};
 S.accounts[email]=a;return a}
function session(a){const t=tok();S.sessions[t]=a.email;save();return t}
function onlineList(){const now=Date.now();return Object.values(S.accounts).filter(a=>now-(a.lastSeen||0)<120000)}
function periodKeys(at){const d=new Date(at||Date.now());const tz=S.settings.timezone||'Asia/Muscat';
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);
 const g=t=>parts.find(p=>p.type===t).value;const day=`${g('year')}-${g('month')}-${g('day')}`;
 const dt=new Date(day+'T12:00:00Z');const dow=(dt.getUTCDay()+6)%7;dt.setUTCDate(dt.getUTCDate()-dow);
 return{day,week:dt.toISOString().slice(0,10),month:day.slice(0,7)}}
function addPoints(a,pts){a.points=(a.points||0)+pts;const k=periodKeys();a.periods=a.periods||{};
 for(const p of['day','week','month']){if(!a.periods[p]||a.periods[p].key!==k[p])a.periods[p]={key:k[p],points:0};a.periods[p].points+=pts}}
function board(period,me){const k=periodKeys();return Object.values(S.accounts).filter(a=>!a.email.endsWith('@guest.local'))
 .map(a=>({publicId:a.publicId||'',name:a.name,photo:a.photo||'',wins:a.wins||0,me:!!me&&a.email===me.email,
   points:period==='all'?(a.points||0):(a.periods&&a.periods[period]&&a.periods[period].key===k[period]?a.periods[period].points:0)}))
 .sort((x,y)=>y.points-x.points).slice(0,30)}
const RTIME=+process.env.RTIME_MS||5000;
function pickQuestions(cat,seedStr,count){let qs=S.questions.filter(q=>q.status!=='disabled'&&(!cat||cat==='all'||q.cat===cat));
 if(qs.length<Math.min(10,count||10))qs=S.questions.filter(q=>q.status!=='disabled');
 let seed=0;for(const c of String(seedStr))seed=(seed*31+c.charCodeAt(0))>>>0;
 const rnd=()=>{seed=(seed*1103515245+12345)>>>0;return seed/4294967296};
 qs=qs.slice();for(let i=qs.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[qs[i],qs[j]]=[qs[j],qs[i]]}
 return qs.slice(0,Math.max(1,Math.min(30,count||10))).map(q=>q.id)}
function makeRoom(host,cat,kind,opts){opts=opts||{};let code;do{code=Array.from({length:6},()=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random()*32)]).join('')}while(S.rooms[code]);
 const room={code,host:host.email,cat:cat||'all',kind:kind||'private',title:clean(opts.title,80),players:{},phase:'lobby',qIds:[],startAt:0,answers:{},prized:false,created:Date.now(),
  qSeconds:Math.max(5,Math.min(120,+opts.seconds||15)),qCount:Math.max(1,Math.min(30,+opts.count||10)),manual:!!opts.manual,current:null,contestId:opts.contestId||null};
 if(kind!=='adminlive')room.players[host.email]={publicId:host.publicId||'',name:host.name,photo:host.photo||'',score:0};S.rooms[code]=room;save();return room}
function roomQuestions(room){return room.qIds.map(id=>S.questions.find(q=>q.id===id)).filter(Boolean)}
function roomPhase(room){
 if(room.manual){ // admin-controlled live: lobby -> question -> reveal -> next/done, by admin taps
   if(room.phase==='lobby')return{phase:'lobby'};
   if(room.phase==='done')return{phase:'done'};
   const idx=room.qIndex||0;
   if(room.phase==='reveal')return{phase:'reveal',qIndex:idx,phaseEndsAt:room.revealEndsAt||0};
   if(Date.now()>=room.phaseEndsAt)return{phase:'reveal',qIndex:idx,phaseEndsAt:room.revealEndsAt||0,autoReveal:true};
   return{phase:'question',qIndex:idx,phaseEndsAt:room.phaseEndsAt}}
 if(room.phase==='lobby')return{phase:'lobby'};
 const qMs=(room.qSeconds||15)*1000,el=Date.now()-room.startAt;
 if(el<0)return{phase:'starting',startsInMs:-el};
 const idx=Math.floor(el/(qMs+RTIME));
 if(idx>=room.qIds.length)return{phase:'done'};
 const inQ=el%(qMs+RTIME);
 return inQ<qMs?{phase:'question',qIndex:idx,phaseEndsAt:room.startAt+idx*(qMs+RTIME)+qMs}
   :{phase:'reveal',qIndex:idx,phaseEndsAt:room.startAt+(idx+1)*(qMs+RTIME)}}
function finishRoom(room){if(room.prized)return;room.prized=true;room.phase='done';room.finishedAt=Date.now();
 const ranked=Object.entries(room.players).sort((a,b)=>b[1].score-a[1].score);
 const winners=ranked.slice(0,3).map(([email,p],i)=>({rank:i+1,publicId:p.publicId||(S.accounts[email]||{}).publicId||'',name:p.name,photo:p.photo||'',score:p.score,
   prize:(S.prizes.find(z=>+z.rank===i+1)||null)}));
 room.winners=winners;
 ranked.forEach(([email,p],i)=>{const a=S.accounts[email];if(!a)return;
  addPoints(a,p.score);a.participations=(a.participations||0)+1;
  if(i===0&&p.score>0)a.wins=(a.wins||0)+1;
  a.history=a.history||[];a.history.push({at:Date.now(),title:room.title||(room.kind==='daily'?'تحدي اليوم':room.kind==='live'||room.kind==='adminlive'?'مسابقة مباشرة':'غرفة أصدقاء'),score:p.score,rank:i+1,total:ranked.length});
  const prize=S.prizes.find(z=>+z.rank===i+1);
  if(prize&&p.score>0){room.prizeFor=room.prizeFor||{};room.prizeFor[email]={title:prize.title,rank:i+1,note:'استلام الجائزة بالتنسيق مع الإدارة'}}});
 if(winners.some(w=>w.score>0))S.winners.unshift({at:Date.now(),title:room.title||'مسابقة رمضان',winners});
 S.winners=S.winners.slice(0,30);
 if(S.liveCode===room.code)S.liveCode=null;
 save()}
function currentQuestion(room,idx){if(room.manual&&room.current)return room.current;
 return S.questions.find(x=>x.id===room.qIds[idx])}
function roomState(room,me){let ph=roomPhase(room);
 if(ph.autoReveal){room.phase='reveal';room.revealEndsAt=Date.now()+RTIME;save();ph=roomPhase(room)}
 if(ph.phase==='done')finishRoom(room);
 const contestants=Object.values(room.players).sort((a,b)=>b.score-a.score);
 const out={code:room.code,kind:room.kind,title:room.title||'',phase:ph.phase,contestants,players:contestants,
  isHost:!!me&&room.host===me.email,total:room.manual?Math.max(room.qCount||0,(room.qIndex||0)+1):room.qIds.length,
  qTimeMs:(room.qSeconds||15)*1000,rTimeMs:RTIME,startsInMs:ph.startsInMs||0,serverNow:Date.now(),manual:!!room.manual};
 if(ph.qIndex!=null){const q=currentQuestion(room,ph.qIndex);
  if(q){out.qIndex=ph.qIndex;out.phaseEndsAt=ph.phaseEndsAt;
   out.myAnswer=me&&room.answers[ph.qIndex]&&room.answers[ph.qIndex][me.email]!=null?room.answers[ph.qIndex][me.email].choice:null;
   out.question={q:q.q,qEn:q.qEn||q.q,options:q.options,optionsEn:q.optionsEn||q.options,cat:q.cat};
   if(ph.phase==='reveal'){out.question.answer=q.answer;out.question.explain=q.explain||'';out.question.explainEn=q.explainEn||q.explain||''}}}
 if(ph.phase==='done'){out.winners=room.winners||[];if(me&&room.prizeFor&&room.prizeFor[me.email])out.prize=room.prizeFor[me.email]}
 return out}
function joinRoom(room,me){if(room.kind==='adminlive'&&me.email===ADMIN)return;if(!room.players[me.email])room.players[me.email]={publicId:me.publicId||'',name:me.name,photo:me.photo||'',score:0};
 else{room.players[me.email].publicId=me.publicId||'';room.players[me.email].name=me.name;room.players[me.email].photo=me.photo||''}save()}
function liveRoom(){if(S.liveCode&&S.rooms[S.liveCode]&&roomPhase(S.rooms[S.liveCode]).phase!=='done')return S.rooms[S.liveCode];
 // scheduled contest due now becomes the live room (host = admin account placeholder)
 const now=Date.now();const due=(S.contests||[]).filter(c=>c.at<=now&&!c.roomCode).sort((a,b)=>a.at-b.at)[0];
 if(due){const host=S.accounts[ADMIN]||{email:ADMIN,name:'الإدارة',photo:''};
  const room=makeRoom(host,due.cat,'adminlive',{title:due.title,seconds:due.seconds,count:due.count,manual:true,contestId:due.id});
  room.qIds=pickQuestions(due.cat,room.code,due.count);due.roomCode=room.code;S.liveCode=room.code;save();return room}
 return null}
function publicData(){const live=liveRoom();return{settings:S.settings,prizes:S.prizes.slice().sort((a,b)=>a.rank-b.rank),
 schedule:S.schedule,contests:(S.contests||[]).filter(c=>c.at>Date.now()-3600e3).sort((a,b)=>a.at-b.at),
 winners:S.winners.slice(0,10),googleConfigured:!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET),
 serverNow:Date.now(),online:onlineList().length,
 live:live?{code:live.code,title:live.title||'مسابقة مباشرة',phase:roomPhase(live).phase,contestants:Object.keys(live.players).length}:null}}
function cleanQuestion(b,existing){const opts=(b.options||[]).map(o=>clean(o,120)).filter(Boolean).slice(0,4);
 if(!clean(b.q,300)||opts.length!==4)return null;
 return{id:existing?existing.id:'q'+(++S.seq),cat:CATS.includes(b.cat)?b.cat:'general',q:clean(b.q,300),options:opts,
  qEn:clean(b.qEn,300)||clean(b.q,300),optionsEn:((b.optionsEn&&b.optionsEn.length===4)?b.optionsEn:opts).map(o=>clean(o,120)),
  answer:Math.min(3,Math.max(0,+b.answer||0)),explain:clean(b.explain,500),explainEn:clean(b.explainEn,500)||clean(b.explain,500),
  status:['review','approved','disabled'].includes(b.status)?b.status:(existing?existing.status:'approved')}}
function parseCSV(text){const rows=[];let row=[],cur='',q=false;
 for(let i=0;i<text.length;i++){const c=text[i];
  if(q){if(c==='"'){if(text[i+1]==='"'){cur+='"';i++}else q=false}else cur+=c}
  else if(c==='"')q=true;else if(c===','){row.push(cur);cur=''}
  else if(c==='\n'){row.push(cur);rows.push(row);row=[];cur=''}else if(c!=='\r')cur+=c}
 if(cur||row.length){row.push(cur);rows.push(row)}return rows}
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://x'),p=u.pathname;
 if(req.method==='OPTIONS')return send(res,200,{});
 try{
 if(p==='/'||p==='/app'||p==='/app/'||p==='/admin'||p==='/admin/'){
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
   return res.end(fs.readFileSync(path.join(__dirname,'app','index.html')))}
 if(p==='/logo.jpg'){const f=path.join(__dirname,'app','logo.jpg'),b64=path.join(__dirname,'app','logo.jpg.b64');
   res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'public,max-age=86400'});
   if(fs.existsSync(f))return res.end(fs.readFileSync(f));
   if(fs.existsSync(b64))return res.end(Buffer.from(fs.readFileSync(b64,'utf8'),'base64'));
   res.writeHead(404);return res.end()}
 if(p==='/manifest.webmanifest')return send(res,200,{name:'مسابقة رمضان – Ramadan Quiz',short_name:'مسابقة رمضان',start_url:'/app/',display:'standalone',dir:'rtl',lang:'ar',background_color:'#fff8ec',theme_color:'#071f4d',icons:[{src:'/logo.jpg',sizes:'1254x1254',type:'image/jpeg',purpose:'any'}]});
 if(p==='/sw.js'){res.writeHead(200,{'Content-Type':'application/javascript'});return res.end("self.addEventListener('install',e=>{e.waitUntil(caches.open('rq2').then(c=>c.addAll(['/app/','/logo.jpg','/manifest.webmanifest'])));self.skipWaiting()});self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{if(e.request.url.includes('/api/'))return;e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)))})")}
 if(p==='/health')return send(res,200,{ok:true,db:pool?'postgres':'local',app:'ramadan-quiz',version:'2.0',questions:S.questions.length,googleConfigured:publicData().googleConfigured});
 if(p==='/privacy'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<meta charset=utf-8><h1>مسابقة رمضان — الخصوصية</h1><p>نحفظ الاسم والصورة والبريد والنقاط وسجل المسابقات فقط لتشغيل المسابقة. لا بيع للبيانات.</p>')}
 if(p==='/api/public')return send(res,200,publicData());
 if(p==='/api/auth/google'){
   if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET)return send(res,503,{error:'تسجيل Google غير مضبوط بعد من الإدارة'});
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
   const tj=await tr.json();if(!tj.access_token)return send(res,401,{error:'فشل دخول Google'});
   const ur=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:'Bearer '+tj.access_token}});
   const ui=await ur.json(),email=clean(ui.email,80).toLowerCase();
   if(!email||ui.email_verified===false)return send(res,401,{error:'بريد Google غير موثق'});
   let a=S.accounts[email]||newAccount(ui.name||'متسابق',email,'',ui.picture||'');
   if(ui.picture)a.photo=ui.picture;if(ui.name)a.name=clean(ui.name,40);
   if(a.suspended)return send(res,403,{error:'الحساب موقوف'});
   a.lastSeen=Date.now();const t=session(a);
   const dest=app==='android'?`ramadanquiz://auth?session=${t}`:`/app/?session=${t}`;
   res.writeHead(302,{Location:dest});return res.end()}
 const b=req.method==='POST'?await body(req):{};
 if(p==='/api/auth/register'||p==='/api/auth/login'||p==='/api/auth/guest'){
   let a;
   if(p.endsWith('guest')){const email='guest'+tok().slice(0,10)+'@guest.local';a=newAccount(clean(b.name,40)||'ضيف',email,'')}
   else{const email=clean(b.email,80).toLowerCase(),pass=String(b.password||'');
     if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||pass.length<6)return send(res,400,{error:'بريد صحيح وكلمة مرور 6 أحرف على الأقل'});
     if(p.endsWith('register')){if(!S.settings.registrationEnabled)return send(res,403,{error:'التسجيل متوقف حالياً'});
       if(S.accounts[email])return send(res,409,{error:'الحساب موجود، سجّل دخولك'});a=newAccount(b.name,email,pass)}
     else{a=S.accounts[email];if(!a||!a.pass||a.pass!==hash(pass,a.salt))return send(res,401,{error:'البريد أو كلمة المرور غير صحيحة'})}}
   if(a.suspended)return send(res,403,{error:'الحساب موقوف'});
   a.lastSeen=Date.now();return send(res,200,{token:session(a),me:pub(a)})}
 const me=auth(req);
 if(!me)return send(res,401,{error:'سجّل دخولك أولاً'});
 if(me.suspended)return send(res,403,{error:'الحساب موقوف'});
 me.lastSeen=Date.now();
 if(p==='/api/me'){const pubd=publicData();
   return send(res,200,{me:pub(me),online:pubd.online,
    onlineContestants:onlineList().sort((x,y)=>(y.points||0)-(x.points||0)).slice(0,12).map(a=>({publicId:a.publicId||'',name:a.name,photo:a.photo||'',points:a.points||0})),
    schedule:pubd.schedule,contests:pubd.contests,prizes:pubd.prizes,winners:pubd.winners,settings:S.settings,live:pubd.live,
    notifications:S.notifications.slice(0,20),unread:S.notifications.filter(n=>n.at>(me.notifSeen||0)).length,serverNow:Date.now()})}
 if(p==='/api/notifications/read'){me.notifSeen=Date.now();save();return send(res,200,{ok:true})}
 if(p==='/api/me/photo'){const ph=String(b.photo||'');
   if(ph&&(!/^data:image\/(jpeg|png|webp);base64,/.test(ph)||ph.length>400000))return send(res,400,{error:'صورة غير صالحة أو كبيرة'});
   me.photo=ph;save();return send(res,200,{ok:true,me:pub(me)})}
 if(p==='/api/leaderboard'){const period=['day','week','month','all'].includes(u.searchParams.get('period'))?u.searchParams.get('period'):'all';
   return send(res,200,{period,board:board(period,me)})}
 if(p==='/api/room/live'||p==='/api/room/daily'){
   if(!S.settings.contestsEnabled)return send(res,403,{error:'المسابقات متوقفة حالياً'});
   const kind=p.endsWith('live')?'live':'daily';
   if(kind==='live'){const live=liveRoom();if(live){joinRoom(live,me);return send(res,200,{code:live.code})}}
   const day=periodKeys().day;
   let room=Object.values(S.rooms).find(r=>r.kind===kind&&(kind==='live'?roomPhase(r).phase!=='done':r.day===day));
   if(!room){room=makeRoom(me,b.cat,kind,{seconds:b.seconds,count:b.count});room.day=day;
     if(kind==='live'){room.qIds=pickQuestions(b.cat,room.code,room.qCount);room.startAt=Date.now()+20000;room.phase='playing';S.liveCode=room.code}}
   joinRoom(room,me);save();return send(res,200,{code:room.code})}
 if(p==='/api/room/create'){if(!S.settings.contestsEnabled)return send(res,403,{error:'المسابقات متوقفة حالياً'});
   const room=makeRoom(me,b.cat,'private',{seconds:b.seconds,count:b.count});return send(res,200,{code:room.code})}
 if(p==='/api/room/join'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   if(roomPhase(room).phase==='done')return send(res,410,{error:'انتهت هذه المسابقة'});
   joinRoom(room,me);return send(res,200,{code:room.code})}
 if(p==='/api/room/start'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||(room.host!==me.email&&me.email!==ADMIN))return send(res,403,{error:'المضيف فقط يبدأ'});
   if(room.phase==='lobby'&&!room.manual){room.qIds=pickQuestions(room.cat,room.code+Date.now(),room.qCount);room.startAt=Date.now()+3000;room.phase='playing';save()}
   return send(res,200,{ok:true})}
 if(p==='/api/room/state'){const room=S.rooms[clean(u.searchParams.get('code'),6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   if(room.players[me.email]||roomPhase(room).phase==='lobby')joinRoom(room,me); // reconnect / late lobby join
   return send(res,200,{room:roomState(room,me)})}
 if(p==='/api/room/answer'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||!room.players[me.email])return send(res,403,{error:'لست في المسابقة'});
   const ph=roomPhase(room);
   if(ph.phase!=='question'||ph.qIndex!==+b.qIndex)return send(res,409,{error:'انتهى وقت هذا السؤال'});
   room.answers[ph.qIndex]=room.answers[ph.qIndex]||{};
   if(room.answers[ph.qIndex][me.email]!=null)return send(res,409,{error:'أجبت مسبقاً'});
   const q=currentQuestion(room,ph.qIndex);if(!q)return send(res,409,{error:'لا سؤال الآن'});
   const choice=+b.choice;if(!(choice>=0&&choice<q.options.length))return send(res,400,{error:'اختيار غير صحيح'});
   const correct=choice===q.answer;
   const remain=Math.max(0,ph.phaseEndsAt-Date.now()),qMs=(room.qSeconds||15)*1000;
   const gained=correct?100+Math.round(remain/qMs*50):0;
   room.answers[ph.qIndex][me.email]={choice,at:Date.now(),gained};
   room.players[me.email].score+=gained;save();
   return send(res,200,{correct,gained})}
 if(p.startsWith('/api/admin/')){
   if(me.email!==ADMIN)return send(res,403,{error:'للإدارة فقط'});
   const live=liveRoom();
   if(p==='/api/admin/overview')return send(res,200,{
     stats:{users:Object.keys(S.accounts).length,online:onlineList().length,rooms:Object.keys(S.rooms).length,
       questions:S.questions.length,review:S.questions.filter(q=>q.status==='review').length,
       participations:Object.values(S.accounts).reduce((s,a)=>s+(a.participations||0),0)},
     users:Object.values(S.accounts).map(a=>({publicId:a.publicId||'',name:a.name,email:a.email,photo:a.photo||'',points:a.points||0,wins:a.wins||0,participations:a.participations||0,suspended:!!a.suspended,lastSeen:a.lastSeen||0})),
     questions:S.questions,prizes:S.prizes,contests:S.contests,notifications:S.notifications,settings:S.settings,winners:S.winners,
     live:live?roomState(live,me):null});
   if(p==='/api/admin/live/state')return send(res,200,{live:live?roomState(live,me):null});
   if(p==='/api/admin/live/start'){
     let room=live;
     if(!room||roomPhase(room).phase==='done'){room=makeRoom(me,b.cat||'all','adminlive',{title:b.title||'مسابقة رمضان المباشرة',seconds:b.seconds,count:b.count,manual:true});
       room.qIds=pickQuestions(room.cat,room.code,room.qCount);S.liveCode=room.code}
     room.title=clean(b.title,80)||room.title||'مسابقة رمضان المباشرة';
     if(b.seconds)room.qSeconds=Math.max(5,Math.min(120,+b.seconds));
     if(b.count)room.qCount=Math.max(1,Math.min(30,+b.count));
     // Start first queued question immediately for everyone.
     if(room.qIds.length<room.qCount)room.qIds=room.qIds.concat(pickQuestions(room.cat,room.code+Date.now(),room.qCount)).slice(0,room.qCount);
     room.qIndex=0;room.answers={};room.prized=false;
     room.current=S.questions.find(q=>q.id===room.qIds[0])||room.current;
     if(!room.current)return send(res,400,{error:'أضف سؤالاً أولاً'});
     room.phase='question';room.phaseEndsAt=Date.now()+room.qSeconds*1000;room.revealEndsAt=0;save();
     return send(res,200,{ok:true,live:roomState(room,me)})}
   if(p==='/api/admin/live/question'){
     const q=cleanQuestion(b,null);if(!q)return send(res,400,{error:'اكتب السؤال و4 خيارات'});
     q.status='approved';S.questions.push(q);
     let room=live;
     if(!room||roomPhase(room).phase==='done'){room=makeRoom(me,q.cat,'adminlive',{title:b.title||'مسابقة رمضان المباشرة',seconds:b.seconds,count:b.count||10,manual:true});S.liveCode=room.code}
     if(b.seconds)room.qSeconds=Math.max(5,Math.min(120,+b.seconds));
     if(room.qIds.length<room.qCount)room.qIds=room.qIds.concat(pickQuestions(room.cat,room.code+Date.now(),room.qCount)).slice(0,room.qCount);
     if(b.publishNow!==false){ // push instantly: becomes current question for all contestants
       room.qIndex=(room.phase==='lobby'?0:(room.qIndex||0)+1);
       room.current=q;room.qIds[room.qIndex]=q.id;room.phase='question';
       room.phaseEndsAt=Date.now()+room.qSeconds*1000;room.revealEndsAt=0;room.prized=false}
     save();return send(res,200,{ok:true,id:q.id,live:roomState(room,me)})}
   if(p==='/api/admin/live/next'){if(!live)return send(res,404,{error:'لا مسابقة مباشرة'});
     const ph=roomPhase(live);
     if(ph.phase==='question'){live.phase='reveal';live.revealEndsAt=Date.now()+RTIME;save();return send(res,200,{ok:true,live:roomState(live,me)})}
     const next=(live.qIndex||0)+1;
     if(next>=(live.qCount||10)||!live.qIds[next]){finishRoom(live);return send(res,200,{ok:true,live:roomState(live,me)})}
     live.qIndex=next;live.current=S.questions.find(q=>q.id===live.qIds[next]);
     live.phase='question';live.phaseEndsAt=Date.now()+live.qSeconds*1000;live.revealEndsAt=0;save();
     return send(res,200,{ok:true,live:roomState(live,me)})}
   if(p==='/api/admin/live/end'){if(!live)return send(res,404,{error:'لا مسابقة مباشرة'});
     finishRoom(live);return send(res,200,{ok:true,live:roomState(live,me)})}
   if(p==='/api/admin/question'){const existing=b.id?S.questions.find(q=>q.id===b.id):null;
     const q=cleanQuestion(b,existing);if(!q)return send(res,400,{error:'سؤال و4 خيارات مطلوبة'});
     if(existing)Object.assign(existing,q);else S.questions.push(q);save();return send(res,200,{ok:true,id:q.id})}
   if(p==='/api/admin/question/delete'){S.questions=S.questions.filter(q=>q.id!==b.id);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/question/import'){let items=[];
     try{if(b.format==='json'){const j=JSON.parse(b.text||'[]');items=Array.isArray(j)?j:(j.questions||[])}
       else{const rows=parseCSV(String(b.text||''));const head=rows.shift().map(h=>h.trim().toLowerCase());
         items=rows.filter(r=>r.join('').trim()).map(r=>{const o={};head.forEach((h,i)=>o[h]=r[i]);
           return{cat:o.cat||o.category,q:o.q||o.question,options:[o.a||o.option1,o.b||o.option2,o.c||o.option3,o.d||o.option4],
             answer:+(o.answer||0),explain:o.explain||o.explanation||''}})}}
     catch(e){return send(res,400,{error:'ملف غير صالح: '+e.message})}
     let added=0;for(const it of items.slice(0,500)){const q=cleanQuestion(it,null);if(q){q.status='review';S.questions.push(q);added++}}
     save();return send(res,200,{ok:true,added})}
   if(p==='/api/admin/prize'){const prize={id:b.id||'pz'+(++S.seq),rank:Math.max(1,Math.min(10,+b.rank||1)),
       title:clean(b.title,100),description:clean(b.description,300),image:clean(b.image,600000),terms:clean(b.terms,500)};
     if(!prize.title)return send(res,400,{error:'اكتب اسم الجائزة'});
     const i=S.prizes.findIndex(z=>z.id===prize.id);if(i>=0)S.prizes[i]=prize;else S.prizes.push(prize);
     save();return send(res,200,{ok:true,prize})}
   if(p==='/api/admin/prize/delete'){S.prizes=S.prizes.filter(z=>z.id!==b.id);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/notification'){const n={id:'n'+(++S.seq),title:clean(b.title,100),body:clean(b.body,500),at:Date.now()};
     if(!n.title)return send(res,400,{error:'اكتب عنوان الإشعار'});
     S.notifications.unshift(n);S.notifications=S.notifications.slice(0,50);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/contest'){const c={id:b.id||'c'+(++S.seq),title:clean(b.title,80)||'مسابقة رمضان',at:+b.at||0,
       cat:CATS.includes(b.cat)?b.cat:'all',seconds:Math.max(5,Math.min(120,+b.seconds||15)),count:Math.max(1,Math.min(30,+b.count||10)),roomCode:null};
     if(!c.at)return send(res,400,{error:'اختر وقت المسابقة'});
     const i=S.contests.findIndex(x=>x.id===c.id);if(i>=0)S.contests[i]=c;else S.contests.push(c);
     S.schedule=Math.min(...S.contests.filter(x=>x.at>Date.now()).map(x=>x.at).concat([Infinity]));if(!isFinite(S.schedule))S.schedule=null;
     save();return send(res,200,{ok:true,contest:c})}
   if(p==='/api/admin/contest/delete'){S.contests=S.contests.filter(x=>x.id!==b.id);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/schedule'){S.schedule=+b.at||null;save();return send(res,200,{ok:true})}
   if(p==='/api/admin/settings'){const s=S.settings;
     if(b.timezone)s.timezone=clean(b.timezone,60);
     if(b.logoUrl!==undefined)s.logoUrl=clean(b.logoUrl,600000)||'/logo.jpg';
     if(b.banner!==undefined)s.banner=clean(b.banner,600000);
     if(b.colors)s.colors=Object.assign({},s.colors,b.colors);
     if(b.registrationEnabled!==undefined)s.registrationEnabled=!!b.registrationEnabled;
     if(b.contestsEnabled!==undefined)s.contestsEnabled=!!b.contestsEnabled;
     save();return send(res,200,{ok:true,settings:s})}
   if(p==='/api/admin/suspend'){const a=S.accounts[clean(b.email,80).toLowerCase()];
     if(!a)return send(res,404,{error:'غير موجود'});if(a.email===ADMIN)return send(res,400,{error:'لا يمكن إيقاف المدير'});
     a.suspended=!!b.suspend;save();return send(res,200,{ok:true})}
   if(p==='/api/admin/export'){const fmt=u.searchParams.get('format')||'json';
     const data={exportedAt:new Date().toISOString(),users:Object.values(S.accounts).map(a=>({publicId:a.publicId||'',name:a.name,email:a.email,points:a.points,wins:a.wins,participations:a.participations})),
       winners:S.winners,questions:S.questions.map(q=>({cat:q.cat,q:q.q,options:q.options,answer:q.answer,status:q.status}))};
     if(fmt==='csv'){const esc=v=>'"'+String(v==null?'':v).replace(/"/g,'""')+'"';
       const csv='name,email,points,wins,participations\n'+data.users.map(x=>[x.name,x.email,x.points,x.wins,x.participations].map(esc).join(',')).join('\n');
       res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="ramadan-results.csv"','Access-Control-Allow-Origin':'*'});
       return res.end('\ufeff'+csv)}
     res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':'attachment; filename="ramadan-results.json"','Access-Control-Allow-Origin':'*'});
     return res.end(JSON.stringify(data,null,2))}
 }
 return send(res,404,{error:'not found'});
 }catch(e){console.error(e);return send(res,500,{error:String(e.message||e)})}
});
initDb().then(()=>server.listen(PORT,()=>console.log('ramadan-quiz 2.0 on',PORT,'db',pool?'postgres':'local','questions',S.questions.length)))
 .catch(e=>{console.error('init failed',e);process.exit(1)});
