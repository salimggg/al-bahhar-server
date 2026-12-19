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
 settings:{timezone:'Asia/Muscat',registrationEnabled:true,contestsEnabled:true,autoApproveRegistrations:true,logoUrl:'/logo.jpg',banner:'',colors:{cream:'#fff8ec',navy:'#071f4d',gold:'#c9971c'}},
 prizes:[],contests:[],notifications:[],winners:[],liveCode:null,seedVersion:0,nextPublicId:100001,questionManagers:[],auditLog:[],contestRegistrations:[],autoTable:null,autoConfig:null,groups:[]};
if(!pool&&fs.existsSync(DB_FILE)){try{S=Object.assign(S,JSON.parse(fs.readFileSync(DB_FILE,'utf8')))}catch(e){}}
let saveT=null,dirty=false;
function save(){dirty=true;if(pool){clearTimeout(saveT);saveT=setTimeout(async()=>{try{await pool.query("INSERT INTO ramadan_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=$1",[JSON.stringify(S)]);dirty=false}catch(e){console.error('db save',e.message)}},120)}
 else{fs.writeFileSync(DB_FILE,JSON.stringify(S));dirty=false}}
function migrate(){
 S.settings=Object.assign({timezone:'Asia/Muscat',registrationEnabled:true,contestsEnabled:true,autoApproveRegistrations:true,logoUrl:'/logo.jpg',banner:'',colors:{cream:'#fff8ec',navy:'#071f4d',gold:'#c9971c'}},S.settings||{});
 S.prizes=S.prizes||[];S.contests=S.contests||[];S.notifications=S.notifications||[];S.winners=S.winners||[];S.rooms=S.rooms||{};S.questionManagers=S.questionManagers||[];S.auditLog=S.auditLog||[];S.contestRegistrations=S.contestRegistrations||[];S.autoTable=S.autoTable||null;S.autoConfig=S.autoConfig||null;S.groups=Array.isArray(S.groups)?S.groups:[];
 for(const g of S.groups){g.id=g.id||('grp'+(++S.seq));g.name=clean(g.name,50)||'مجموعة';g.color=clean(g.color,20)||'#0b7a55';g.members=Array.isArray(g.members)?[...new Set(g.members.filter(e=>S.accounts[e]&&!isGuest(S.accounts[e])))]:[];g.created=g.created||Date.now();g.updated=g.updated||g.created}
 for(const r of S.contestRegistrations){if(!r.status)r.status='approved'} // old registrations stay confirmed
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
 // Live contests are for registered contestants only: move any old guest
 // players in live rooms to spectators; guests may watch, never answer.
 for(const r of Object.values(S.rooms||{}))if(r.kind==='live'||r.kind==='adminlive'){
   r.spectators=r.spectators||{};
   for(const email of Object.keys(r.players||{}))if(email.endsWith('@guest.local')){
     const gp=r.players[email];delete r.players[email];
     r.spectators[email]={publicId:gp.publicId||'',name:gp.name||'ضيف',photo:gp.photo||'',lastSeen:Date.now()}}}
 S.contestRegistrations=(S.contestRegistrations||[]).filter(r=>!String(r.email||'').endsWith('@guest.local'));
 S.seedVersion=3;save();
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
function isMainAdmin(a){return !!a&&a.email===ADMIN}
function isGuest(a){return !!a&&String(a.email||'').endsWith('@guest.local')}
function isLiveRoom(room){return !!room&&(room.kind==='live'||room.kind==='adminlive')}
function managerRecord(a){if(!a)return null;return (S.questionManagers||[]).find(m=>m.email===a.email||(a.publicId&&m.publicId===a.publicId))||null}
function isQuestionManager(a){return !!a&&!isMainAdmin(a)&&!!managerRecord(a)}
function canManageQuestions(a){return isMainAdmin(a)||isQuestionManager(a)}
function roleOf(a){return isMainAdmin(a)?'main-admin':isQuestionManager(a)?'question-manager':'contestant'}
function audit(actor,action,details){S.auditLog=S.auditLog||[];S.auditLog.unshift({id:'au'+(++S.seq),at:Date.now(),actorEmail:actor?actor.email:'',actorPublicId:actor?(actor.publicId||''):'',actorName:actor?actor.name:'',role:roleOf(actor),action,details:clean(details,300)});S.auditLog=S.auditLog.slice(0,500)}
function managerView(m){const a=S.accounts[m.email];return{email:m.email,publicId:(a&&a.publicId)||m.publicId||'',name:(a&&a.name)||m.name||'',photo:(a&&a.photo)||'',pending:!a,addedBy:m.addedBy||'',addedAt:m.addedAt||0}}
function groupMemberView(email){const a=S.accounts[email];if(!a)return null;return{email:a.email,publicId:a.publicId||'',name:a.name,photo:a.photo||'',points:a.points||0,wins:a.wins||0,suspended:!!a.suspended}}
function groupView(g){return{id:g.id,name:g.name,color:g.color||'#0b7a55',created:g.created||0,updated:g.updated||0,memberCount:(g.members||[]).length,members:(g.members||[]).map(groupMemberView).filter(Boolean)}}
function groupsView(){return (S.groups||[]).map(groupView)}
function myGroups(a){if(!a)return[];return (S.groups||[]).filter(g=>(g.members||[]).includes(a.email)).map(g=>({id:g.id,name:g.name,color:g.color||'#0b7a55',memberCount:(g.members||[]).length}))}
function groupNamesFor(email){return (S.groups||[]).filter(g=>(g.members||[]).includes(email)).map(g=>g.name)}
/* registration requests: auto-suggested group -> admin approve/reject/move */
function ensureDefaultGroups(){S.groups=S.groups||[];
 if(!S.groups.length){S.groups.push({id:'grp'+(++S.seq),name:'مجموعة الهلال',color:'#0b7a55',members:[],created:Date.now(),updated:Date.now()},
  {id:'grp'+(++S.seq),name:'مجموعة النجوم',color:'#b7791f',members:[],created:Date.now(),updated:Date.now()})}
 return S.groups}
function suggestGroup(account){const gs=ensureDefaultGroups();
 const load=g=>(g.members||[]).length+(S.contestRegistrations||[]).filter(r=>r.status==='pending'&&r.suggestedGroupId===g.id&&r.email!==account.email).length;
 const pts=g=>(g.members||[]).reduce((s,e)=>s+((S.accounts[e]||{}).points||0),0);
 return gs.slice().sort((a,b)=>load(a)-load(b)||pts(a)-pts(b)||a.name.localeCompare(b.name))[0]}
function registrationView(r){const a=S.accounts[r.email];const g=(S.groups||[]).find(x=>x.id===r.suggestedGroupId);
 return{email:r.email,publicId:a?(a.publicId||r.publicId||''):(r.publicId||''),name:a?a.name:r.name,photo:a?(a.photo||''):'',
  points:a?(a.points||0):0,at:r.at,status:r.status||'approved',suggestedGroupId:r.suggestedGroupId||null,
  suggestedGroupName:g?g.name:'',decidedAt:r.decidedAt||0,decidedBy:r.decidedBy||''}}
function registrationsView(){return (S.contestRegistrations||[]).map(registrationView)}
function myRegistration(email){const r=(S.contestRegistrations||[]).find(x=>x.email===email);return r?registrationView(r):null}
function findContestant(identRaw){const ident=clean(identRaw,100),low=ident.toLowerCase();if(!ident)return{error:'اكتب الاسم أو البريد أو رقم RQ-…'};
 let a=S.accounts[low]||Object.values(S.accounts).find(x=>(x.publicId||'').toLowerCase()===low);
 if(!a){const byName=Object.values(S.accounts).filter(x=>!isGuest(x)&&x.name.toLowerCase()===low);
  if(byName.length===1)a=byName[0];else if(byName.length>1)return{error:'يوجد أكثر من متسابق بهذا الاسم — ابحث واختر بالبريد أو رقم RQ-…',ambiguous:byName.map(x=>({name:x.name,email:x.email,publicId:x.publicId||''}))}}
 if(!a)return{error:'متسابق غير موجود — تأكد أنه سجّل حساباً أولاً'};
 if(isGuest(a))return{error:'لا يمكن إضافة حساب ضيف إلى مجموعة — يجب أن يسجّل أولاً'};
 if(a.suspended)return{error:'هذا المتسابق موقوف حالياً'};
 return{account:a}}
function groupTop4(g){return (g.members||[]).map(e=>S.accounts[e]).filter(a=>a&&!a.suspended&&!isGuest(a))
 .sort((x,y)=>(y.points||0)-(x.points||0)||x.name.localeCompare(y.name)).slice(0,4)}
function rankOf(a){const arr=Object.values(S.accounts).filter(x=>!x.email.endsWith('@guest.local')).sort((x,y)=>(y.points||0)-(x.points||0));const i=arr.findIndex(x=>x.email===a.email);return i<0?null:i+1}
function badges(a){const b=[];if((a.wins||0)>=1)b.push('🏆 بطل مسابقة');if((a.participations||0)>=5)b.push('🌙 متسابق نشيط');if((a.points||0)>=1000)b.push('⭐ 1000 نقطة');if((a.points||0)>=5000)b.push('👑 نجم رمضان');return b}
function pub(a){return{publicId:a.publicId||'',name:a.name,email:a.email,photo:a.photo||'',points:a.points||0,coins:a.coins||0,gems:a.gems||0,wins:a.wins||0,participations:a.participations||0,rank:rankOf(a),badges:badges(a),history:(a.history||[]).slice(-20).reverse(),isAdmin:isMainAdmin(a),isMainAdmin:isMainAdmin(a),isQuestionManager:isQuestionManager(a),canManageQuestions:canManageQuestions(a),role:roleOf(a),isGuest:a.email.endsWith('@guest.local'),groups:myGroups(a),country:a.country||''}}
function newAccount(name,email,pass,photo){const salt=crypto.randomBytes(8).toString('hex');
 const a={publicId:'RQ-'+((S.nextPublicId=(S.nextPublicId||100001)+1)-1),name:clean(name,40)||'متسابق',email,photo:clean(photo,500),pass:pass?hash(pass,salt):'',salt,points:0,coins:0,gems:0,wins:0,participations:0,country:'',history:[],periods:{},suspended:false,lastSeen:Date.now(),created:Date.now()};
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
   points:period==='all'?(a.points||0):(a.periods&&a.periods[period]&&a.periods[period].key===k[period]?a.periods[period].points:0),groups:groupNamesFor(a.email)}))
 .sort((x,y)=>y.points-x.points).slice(0,30)}
const RTIME=+process.env.RTIME_MS||5000;
function pickQuestions(cat,seedStr,count){let qs=S.questions.filter(q=>q.status!=='disabled'&&(!cat||cat==='all'||q.cat===cat));
 if(qs.length<Math.min(10,count||10))qs=S.questions.filter(q=>q.status!=='disabled');
 let seed=0;for(const c of String(seedStr))seed=(seed*31+c.charCodeAt(0))>>>0;
 const rnd=()=>{seed=(seed*1103515245+12345)>>>0;return seed/4294967296};
 qs=qs.slice();for(let i=qs.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[qs[i],qs[j]]=[qs[j],qs[i]]}
 return qs.slice(0,Math.max(1,Math.min(30,count||10))).map(q=>q.id)}
function makeRoom(host,cat,kind,opts){opts=opts||{};let code;do{code=Array.from({length:6},()=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random()*32)]).join('')}while(S.rooms[code]);
 const room={code,host:host.email,cat:cat||'all',kind:kind||'private',title:clean(opts.title,80),players:{},spectators:{},phase:'lobby',qIds:[],startAt:0,answers:{},prized:false,created:Date.now(),
  qSeconds:Math.max(5,Math.min(120,+opts.seconds||15)),qCount:Math.max(1,Math.min(30,+opts.count||10)),manual:!!opts.manual,current:null,contestId:opts.contestId||null,
  mode:opts.mode==='team4v4'?'team4v4':'solo',splitMode:opts.splitMode==='manual'?'manual':'auto',capacity:opts.mode==='team4v4'?8:0,
  teams:opts.mode==='team4v4'?[{id:0,name:clean((opts.teamNames||[])[0],30)||'فريق الهلال',color:'#0b7a55'},{id:1,name:clean((opts.teamNames||[])[1],30)||'فريق النجوم',color:'#b7791f'}]:[]};
 if(kind!=='adminlive')room.players[host.email]={publicId:host.publicId||'',name:host.name,photo:host.photo||'',score:0,team:room.mode==='team4v4'?0:null};S.rooms[code]=room;save();return room}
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
function autoConfig(){const c=S.autoConfig||{};return{title:clean(c.title,80)||'مسابقة الفرق 4 ضد 4',at:+c.at||null,
 cat:(CATS.includes(c.cat)||c.cat==='all')?c.cat:'all',count:Math.max(1,Math.min(30,+c.count||10)),
 seconds:Math.max(5,Math.min(120,+c.seconds||20)),
 questionIds:Array.isArray(c.questionIds)?c.questionIds.filter(id=>S.questions.some(q=>q.id===id&&q.status!=='disabled')).slice(0,30):[],
 teamNames:[clean((c.teamNames||[])[0],30)||'فريق الهلال',clean((c.teamNames||[])[1],30)||'فريق النجوم'],
 groupIds:Array.isArray(c.groupIds)?c.groupIds.slice(0,2):[],startedRoomCode:c.startedRoomCode||null}}
function autoTableView(){const cfg=autoConfig();
 const regs=(S.contestRegistrations||[]).filter(r=>(r.status||'approved')==='approved').map(r=>{const a=S.accounts[r.email];
  return{email:r.email,publicId:a?(a.publicId||r.publicId||''):(r.publicId||''),name:a?a.name:r.name,photo:a?(a.photo||''):'',
   points:a?(a.points||0):0,at:r.at,groups:groupNamesFor(r.email)}}).filter(r=>S.accounts[r.email]&&!S.accounts[r.email].suspended&&!isGuest(S.accounts[r.email]));
 if(S.autoTable&&S.autoTable.manual){
   const selected=S.autoTable.selected.filter(x=>S.accounts[x.email]);
   const selEmails=new Set(selected.map(x=>x.email));
   return{status:(selected.length===8&&selected.filter(x=>x.team===0).length===4&&selected.filter(x=>x.team===1).length===4)?'ready':'waiting',registered:regs.length,manual:true,generatedAt:S.autoTable.generatedAt,config:cfg,
    teams:[0,1].map(id=>({id,name:cfg.teamNames[id],groupId:(cfg.groupIds||[])[id]||null,color:id?'#b7791f':'#0b7a55',
      members:selected.filter(x=>x.team===id).map(x=>regs.find(r=>r.email===x.email)||x)})),
    waitlist:regs.filter(r=>!selEmails.has(r.email))}}
 const sorted=regs.slice().sort((a,b)=>b.points-a.points||a.at-b.at);
 const chosen=sorted.slice(0,8),order=[0,1,1,0,0,1,1,0];
 const selected=chosen.map((r,i)=>Object.assign({},r,{team:order[i]}));
 return{status:chosen.length===8?'ready':'waiting',registered:regs.length,manual:false,generatedAt:Date.now(),config:cfg,
  teams:[0,1].map(id=>({id,name:cfg.teamNames[id],groupId:(cfg.groupIds||[])[id]||null,color:id?'#b7791f':'#0b7a55',
    members:selected.filter(x=>x.team===id)})),
  waitlist:sorted.slice(8)}}
function notify(title,body,type,to){const n={id:'n'+(++S.seq),title:clean(title,120),body:clean(body,500),
 type:type||'admin',to:to||null,at:Date.now()};
 S.notifications=S.notifications||[];S.notifications.unshift(n);S.notifications=S.notifications.slice(0,300);return n}
function visibleNotifications(me){return (S.notifications||[]).filter(n=>!n.to||n.to===me.email||(n.to==='registered'&&!isGuest(me)))}
function notifyContestStarting(room){if(!isLiveRoom(room)||room.notifiedStart)return;room.notifiedStart=true;
 notify('🔴 بدأت المسابقة المباشرة',(room.title||'مسابقة رمضان')+' بدأت الآن — ادخل وأجب مع المتسابقين. المسجلون ينافسون والضيوف يشاهدون فقط.','contest-start','registered')}
function checkSelectedNotifications(){const t=autoTableView();if(t.status!=='ready')return;
 const members=[];t.teams.forEach(team=>team.members.forEach(m=>members.push({email:m.email,team:team.id,teamName:team.name})));
 const sig=members.map(m=>m.email+':'+m.team).sort().join('|')+'@'+(t.config.at||'');
 if(S.autoTableNotifiedSig===sig)return;S.autoTableNotifiedSig=sig;
 for(const m of members)notify('⚔️ تم اختيارك في مسابقة الفرق',
  'مبروك! اخترت ضمن 8 متسابقين في '+(t.config.title||'مسابقة الفرق 4 ضد 4')+' مع '+m.teamName+
  (t.config.at?(' — الموعد: '+new Date(t.config.at).toLocaleString('ar-OM',{timeZone:S.settings.timezone||'Asia/Muscat'})):' — تابع الجدول لمعرفة الموعد')+'.','selected-team',m.email);
 save()}
function viewerCount(room){const now=Date.now();return Object.values(room.spectators||{}).filter(v=>now-(v.lastSeen||0)<30000).length}
function watchRoom(room,me){room.spectators=room.spectators||{};if(room.players[me.email])return false;room.spectators[me.email]={publicId:me.publicId||'',name:me.name,photo:me.photo||'',lastSeen:Date.now()};save();return true}
function teamCounts(room){const c=[0,0];for(const p of Object.values(room.players))if(p.team===0||p.team===1)c[p.team]++;return c}
function teamScores(room){if(room.mode!=='team4v4')return[];
 return room.teams.map(t=>{const members=Object.values(room.players).filter(p=>p.team===t.id);
  return{id:t.id,name:t.name,color:t.color,count:members.length,score:members.reduce((s,p)=>s+(p.score||0),0),
   members:members.map(p=>({publicId:p.publicId||'',name:p.name,photo:p.photo||'',score:p.score||0,team:t.id}))}})}
function assignTeam(room,email,preferred){
 if(room.mode!=='team4v4')return true;
 const p=room.players[email];if(!p)return false;
 if(p.team===0||p.team===1)return true;
 const c=teamCounts(room);
 let team=null;
 if((preferred===0||preferred===1)&&c[preferred]<4)team=preferred;
 else if(room.splitMode==='manual'&&(preferred===0||preferred===1))return false;
 else team=c[0]<=c[1]?(c[0]<4?0:1):(c[1]<4?1:0);
 if(c[team]>=4)return false;
 p.team=team;return true}
function moveTeam(room,email,team){
 if(room.mode!=='team4v4'||(team!==0&&team!==1))return false;
 const p=room.players[email];if(!p)return false;
 if(p.team===team)return true;
 if(teamCounts(room)[team]>=4)return false;
 p.team=team;return true}
function finishRoom(room){if(room.prized)return;room.prized=true;room.phase='done';room.finishedAt=Date.now();
 const ranked=Object.entries(room.players).sort((a,b)=>b[1].score-a[1].score);
 const winners=ranked.slice(0,3).map(([email,p],i)=>({rank:i+1,publicId:p.publicId||(S.accounts[email]||{}).publicId||'',name:p.name,photo:p.photo||'',score:p.score,
   prize:(S.prizes.find(z=>+z.rank===i+1)||null)}));
 room.winners=winners;
 if(room.mode==='team4v4'){const ts=teamScores(room);room.teamScores=ts;
  room.teamWinner=ts[0].score===ts[1].score?null:(ts[0].score>ts[1].score?ts[0]:ts[1])}
 ranked.forEach(([email,p],i)=>{const a=S.accounts[email];if(!a)return;
  addPoints(a,p.score);a.participations=(a.participations||0)+1;
  if(i===0&&p.score>0)a.wins=(a.wins||0)+1;
  a.history=a.history||[];a.history.push({at:Date.now(),title:room.title||(room.kind==='daily'?'تحدي اليوم':room.kind==='live'||room.kind==='adminlive'?'مسابقة مباشرة':'غرفة أصدقاء'),score:p.score,rank:i+1,total:ranked.length});
  const prize=S.prizes.find(z=>+z.rank===i+1);
  if(prize&&p.score>0){room.prizeFor=room.prizeFor||{};room.prizeFor[email]={title:prize.title,rank:i+1,note:'استلام الجائزة بالتنسيق مع الإدارة'}}});
 if(winners.some(w=>w.score>0))S.winners.unshift({at:Date.now(),title:room.title||'مسابقة رمضان',winners,mode:room.mode||'solo',teamWinner:room.teamWinner||null,teamScores:room.teamScores||[]});
 S.winners=S.winners.slice(0,30);
 if(S.liveCode===room.code)S.liveCode=null;
 if(isLiveRoom(room)&&winners.length&&winners[0].score>0){
  notify('🏆 أُعلن فائز المسابقة المباشرة','الفائز: '+winners[0].name+' بـ '+winners[0].score+' نقطة'+
   (room.teamWinner?(' — والفريق الفائز: '+room.teamWinner.name):'')+'.','winner','registered');
  ranked.slice(0,3).forEach(([email,p],i)=>{if(p.score>0&&!email.endsWith('@guest.local'))
   notify(i===0?'🏆 مبروك! أنت الفائز':'🏅 مبروك! من الأوائل',
    'حصلت على المركز '+(i+1)+' في '+(room.title||'المسابقة المباشرة')+' بـ '+p.score+' نقطة'+
    (room.prizeFor&&room.prizeFor[email]?(' — جائزتك: '+room.prizeFor[email].title+'، الاستلام بالتنسيق مع الإدارة'):'')+'.','winner',email)});
  if(room.teamWinner)for(const email of Object.keys(room.players))
   if(room.players[email].team===room.teamWinner.id&&!email.endsWith('@guest.local'))
    notify('⚔️ فريقك فاز!','فاز '+room.teamWinner.name+' في '+(room.title||'مسابقة الفرق')+' بـ '+room.teamWinner.score+' نقطة.','winner',email)}
 save()}
function currentQuestion(room,idx){if(room.manual&&room.current)return room.current;
 return S.questions.find(x=>x.id===room.qIds[idx])}
function roomState(room,me){let ph=roomPhase(room);
 if(ph.autoReveal){room.phase='reveal';room.revealEndsAt=Date.now()+RTIME;save();ph=roomPhase(room)}
 if(ph.phase==='done')finishRoom(room);
 const contestants=Object.values(room.players).sort((a,b)=>b.score-a.score);
 const out={code:room.code,kind:room.kind,title:room.title||'',phase:ph.phase,contestants,players:contestants,
  isHost:!!me&&room.host===me.email,total:room.manual?Math.max(room.qCount||0,(room.qIndex||0)+1):room.qIds.length,
  qTimeMs:(room.qSeconds||15)*1000,rTimeMs:RTIME,startsInMs:ph.startsInMs||0,serverNow:Date.now(),manual:!!room.manual,
  mode:room.mode||'solo',splitMode:room.splitMode||'auto',capacity:room.capacity||0,teams:teamScores(room),
  myTeam:me&&room.players[me.email]?room.players[me.email].team:null,hostEmail:room.host,
  viewerCount:viewerCount(room),isSpectator:!!(me&&room.spectators&&room.spectators[me.email]&&!room.players[me.email])};
 if(ph.qIndex!=null){const q=currentQuestion(room,ph.qIndex);
  if(q){out.qIndex=ph.qIndex;out.phaseEndsAt=ph.phaseEndsAt;
   out.myAnswer=me&&room.answers[ph.qIndex]&&room.answers[ph.qIndex][me.email]!=null?room.answers[ph.qIndex][me.email].choice:null;
   const qStart=(ph.phaseEndsAt||Date.now())-(room.qSeconds||15)*1000;
   out.answeredContestants=Object.entries(room.answers[ph.qIndex]||{}).map(([email,a])=>{
     const p=room.players[email]||{};
     return{publicId:p.publicId||'',name:p.name||'متسابق',photo:p.photo||'',team:p.team==null?null:p.team,
      answered:true,answeredAt:a.at,answerSeconds:Math.max(0,Math.round((a.at-qStart)/100)/10),
      points:ph.phase==='reveal'?a.gained:null,
      correct:ph.phase==='reveal'&&q?a.choice===q.answer:null,
      score:p.score||0}}).sort((x,y)=>x.answeredAt-y.answeredAt);
   out.answeredCount=out.answeredContestants.length;
   out.question={q:q.q,qEn:q.qEn||q.q,options:q.options,optionsEn:q.optionsEn||q.options,cat:q.cat};
   if(ph.phase==='reveal'){out.question.answer=q.answer;out.question.explain=q.explain||'';out.question.explainEn=q.explainEn||q.explain||''}}}
 if(ph.phase==='done'){out.winners=room.winners||[];out.teamWinner=room.teamWinner||null;out.teamScores=room.teamScores||teamScores(room);if(me&&room.prizeFor&&room.prizeFor[me.email])out.prize=room.prizeFor[me.email]}
 return out}
function joinRoom(room,me,preferredTeam){if(room.kind==='adminlive'&&canManageQuestions(me))return true;
 if(isLiveRoom(room)&&isGuest(me)){if(room.players[me.email])delete room.players[me.email];watchRoom(room,me);return false}
 if(!room.players[me.email]){
  if(room.mode==='team4v4'&&Object.keys(room.players).length>=8)return false;
  room.players[me.email]={publicId:me.publicId||'',name:me.name,photo:me.photo||'',score:0,team:null};
  if(!assignTeam(room,me.email,preferredTeam)){delete room.players[me.email];return false}}
 else{room.players[me.email].publicId=me.publicId||'';room.players[me.email].name=me.name;room.players[me.email].photo=me.photo||'';
  if(room.mode==='team4v4'&&room.players[me.email].team==null&&!assignTeam(room,me.email,preferredTeam))return false}
 if(room.spectators)delete room.spectators[me.email];save();return true}
function liveRoom(){if(S.liveCode&&S.rooms[S.liveCode]&&roomPhase(S.rooms[S.liveCode]).phase!=='done')return S.rooms[S.liveCode];
 // scheduled contest due now becomes the live room (host = admin account placeholder)
 const now=Date.now();const cfg=autoConfig();const tbl=autoTableView();
 if(cfg.at&&cfg.at<=now&&!cfg.startedRoomCode&&tbl.status==='ready'){
  const host=S.accounts[ADMIN]||{email:ADMIN,name:'الإدارة',photo:''};
  const room=makeRoom(host,cfg.cat,'adminlive',{title:cfg.title,seconds:cfg.seconds,count:cfg.count,manual:true,mode:'team4v4',splitMode:'manual',teamNames:cfg.teamNames});
  room.qIds=cfg.questionIds.length?cfg.questionIds.slice(0,cfg.count):pickQuestions(cfg.cat,room.code,cfg.count);
  if(room.qIds.length<cfg.count)room.qIds=room.qIds.concat(pickQuestions(cfg.cat,room.code+'x',cfg.count).filter(id=>!room.qIds.includes(id))).slice(0,cfg.count);
  tbl.teams.forEach(t=>t.members.forEach(m=>{const a=S.accounts[m.email];if(a&&!a.suspended&&!isGuest(a))
   room.players[a.email]={publicId:a.publicId||'',name:a.name,photo:a.photo||'',score:0,team:t.id}}));
  S.autoConfig=Object.assign({},cfg,{startedRoomCode:room.code});S.liveCode=room.code;notifyContestStarting(room);save();return room}
 const due=(S.contests||[]).filter(c=>c.at<=now&&!c.roomCode).sort((a,b)=>a.at-b.at)[0];
 if(due){const host=S.accounts[ADMIN]||{email:ADMIN,name:'الإدارة',photo:''};
  const room=makeRoom(host,due.cat,'adminlive',{title:due.title,seconds:due.seconds,count:due.count,manual:true,contestId:due.id,mode:due.mode,splitMode:due.splitMode,teamNames:due.teamNames});
  room.qIds=(due.questionIds&&due.questionIds.length)?due.questionIds.slice(0,due.count):pickQuestions(due.cat,room.code,due.count);
  if(room.qIds.length<due.count)room.qIds=room.qIds.concat(pickQuestions(due.cat,room.code+'x',due.count).filter(id=>!room.qIds.includes(id))).slice(0,due.count);
  for(const sel of (due.contestants||[])){const a=S.accounts[sel.email];if(a&&!a.suspended&&!isGuest(a))
   room.players[a.email]={publicId:a.publicId||'',name:a.name,photo:a.photo||'',score:0,team:sel.team}}
  due.roomCode=room.code;S.liveCode=room.code;notifyContestStarting(room);save();return room}
 return null}
function publicData(){const live=liveRoom();return{settings:S.settings,prizes:S.prizes.slice().sort((a,b)=>a.rank-b.rank),
 schedule:S.schedule,contests:(S.contests||[]).filter(c=>c.at>Date.now()-3600e3).sort((a,b)=>a.at-b.at),
 winners:S.winners.slice(0,10),googleConfigured:!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET),
 serverNow:Date.now(),online:onlineList().length,
 groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,live:live?{code:live.code,title:live.title||'مسابقة مباشرة',phase:roomPhase(live).phase,contestants:Object.keys(live.players).length,viewers:viewerCount(live),mode:live.mode||'solo'}:null,autoTable:autoTableView()}}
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
 if(p==='/sw.js'){res.writeHead(200,{'Content-Type':'application/javascript'});return res.end("self.addEventListener('install',e=>{e.waitUntil(caches.open('rq25').then(c=>c.addAll(['/app/','/logo.jpg','/manifest.webmanifest'])));self.skipWaiting()});self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{if(e.request.url.includes('/api/'))return;e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)))})")}
 if(p==='/health')return send(res,200,{ok:true,db:pool?'postgres':'local',app:'ramadan-quiz',version:'2.7',questions:S.questions.length,googleConfigured:publicData().googleConfigured});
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
 if(p==='/api/me'){checkSelectedNotifications();const pubd=publicData();const myNotifs=visibleNotifications(me);
   return send(res,200,{me:pub(me),online:pubd.online,
    onlineContestants:onlineList().sort((x,y)=>(y.points||0)-(x.points||0)).slice(0,12).map(a=>({publicId:a.publicId||'',name:a.name,photo:a.photo||'',points:a.points||0})),
    schedule:pubd.schedule,contests:pubd.contests,prizes:pubd.prizes,winners:pubd.winners,settings:S.settings,live:pubd.live,
    autoTable:autoTableView(),groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,myGroups:myGroups(me),teamRegistered:(S.contestRegistrations||[]).some(r=>r.email===me.email),registration:myRegistration(me.email),notifications:myNotifs.slice(0,30).map(n=>Object.assign({},n,{read:n.at<=(me.notifSeen||0)})),unread:myNotifs.filter(n=>n.at>(me.notifSeen||0)).length,serverNow:Date.now()})}
 if(p==='/api/profile/country'){const c=String(b.country||'').trim().toUpperCase();
  if(c&&!/^[A-Z]{2}$/.test(c))return send(res,400,{error:'رمز دولة غير صحيح'});
  me.country=c;save();return send(res,200,{ok:true,me:pub(me)})}
 if(p==='/api/notifications/read'){me.notifSeen=Date.now();save();return send(res,200,{ok:true})}
 if(p==='/api/me/photo'){const ph=String(b.photo||'');
   if(ph&&(!/^data:image\/(jpeg|png|webp);base64,/.test(ph)||ph.length>400000))return send(res,400,{error:'صورة غير صالحة أو كبيرة'});
   me.photo=ph;save();return send(res,200,{ok:true,me:pub(me)})}
 if(p==='/api/leaderboard'){const period=['day','week','month','all'].includes(u.searchParams.get('period'))?u.searchParams.get('period'):'all';
   return send(res,200,{period,board:board(period,me)})}
 if(p==='/api/team/register'){
   if(me.email.endsWith('@guest.local'))return send(res,403,{error:'سجّل حساباً أولاً للمشاركة في الفرق'});
   let r=(S.contestRegistrations||[]).find(x=>x.email===me.email);
   if(!r||r.status==='rejected'){const g=suggestGroup(me);const auto=S.settings.autoApproveRegistrations!==false;
     r={email:me.email,publicId:me.publicId||'',name:me.name,at:Date.now(),status:auto?'approved':'pending',suggestedGroupId:g.id,decidedAt:auto?Date.now():0,decidedBy:auto?'auto':''};
     S.contestRegistrations=(S.contestRegistrations||[]).filter(x=>x.email!==me.email);S.contestRegistrations.push(r);
     if(auto){for(const og of S.groups)og.members=(og.members||[]).filter(e=>e!==me.email);
       g.members=[...new Set([...(g.members||[]),me.email])];g.updated=Date.now();
       notify('📥 تسجيل جديد وموافقة تلقائية',me.name+' ('+(me.publicId||'')+') سجّل في المسابقة ووُزّع تلقائياً على مجموعة «'+g.name+'» ووُوفق عليه. تقدر تنقله أو ترفضه من لوحة الإدارة.','registration-auto-approved',ADMIN);
       notify('✅ تمت الموافقة تلقائياً','وُوفق على تسجيلك في المسابقة فوراً، وأنت الآن في مجموعة «'+g.name+'» وفي جدول المسابقة.','registration-approved',me.email)}
     else{notify('📥 طلب تسجيل جديد في المسابقة',me.name+' ('+(me.publicId||'')+') سجّل في المسابقة، واقترح التطبيق مجموعة «'+g.name+'» — وافق أو ارفض أو انقله من لوحة الإدارة.','registration-request',ADMIN);
       notify('⏳ طلبك قيد المراجعة','وصل طلب تسجيلك في المسابقة، واقترح التطبيق مجموعة «'+g.name+'». بانتظار موافقة الإدارة.','registration-pending',me.email)}}
   save();checkSelectedNotifications();return send(res,200,{ok:true,registered:true,registration:registrationView(r),autoTable:autoTableView()})}
 if(p==='/api/team/unregister'){
   S.contestRegistrations=(S.contestRegistrations||[]).filter(r=>r.email!==me.email);
   if(S.autoTable)S.autoTable.selected=(S.autoTable.selected||[]).filter(x=>x.email!==me.email);
   save();return send(res,200,{ok:true,registered:false,autoTable:autoTableView()})}
 if(p==='/api/team/table')return send(res,200,{autoTable:autoTableView(),registered:(S.contestRegistrations||[]).some(r=>r.email===me.email),registration:myRegistration(me.email)});
 if(p==='/api/room/live'||p==='/api/room/daily'){
   if(!S.settings.contestsEnabled)return send(res,403,{error:'المسابقات متوقفة حالياً'});
   const kind=p.endsWith('live')?'live':'daily';
   if(kind==='live'){const live=liveRoom();
     if(isGuest(me)){if(b.watch&&live){watchRoom(live,me);return send(res,200,{code:live.code,spectator:true})}
       return send(res,403,{error:'المسابقة المباشرة للمسجلين فقط — سجّل بـ Google أو البريد للدخول والمنافسة، أو شاهد فقط',guestBlocked:true,canWatch:!!live,code:live?live.code:null})}
     if(live){if(b.watch||!joinRoom(live,me,b.team)){watchRoom(live,me);return send(res,200,{code:live.code,spectator:true})}return send(res,200,{code:live.code})}}
   const day=periodKeys().day;
   let room=Object.values(S.rooms).find(r=>r.kind===kind&&(kind==='live'?roomPhase(r).phase!=='done':r.day===day));
   if(!room){room=makeRoom(me,b.cat,kind,{seconds:b.seconds,count:b.count});room.day=day;
     if(kind==='live'){room.qIds=pickQuestions(b.cat,room.code,room.qCount);room.startAt=Date.now()+20000;room.phase='playing';S.liveCode=room.code;notifyContestStarting(room)}}
   if(!joinRoom(room,me,b.team))return send(res,409,{error:'اكتملت الفرق 4 ضد 4'});save();return send(res,200,{code:room.code})}
 if(p==='/api/room/watch'){const room=b.code?S.rooms[clean(b.code,6).toUpperCase()]:liveRoom();
   if(!room)return send(res,404,{error:'لا مسابقة مباشرة الآن للمشاهدة'});
   if(room.players[me.email])return send(res,200,{code:room.code,spectator:false});
   watchRoom(room,me);return send(res,200,{code:room.code,spectator:true})}
 if(p==='/api/room/create'){if(!S.settings.contestsEnabled)return send(res,403,{error:'المسابقات متوقفة حالياً'});
   const room=makeRoom(me,b.cat,'private',{seconds:b.seconds,count:b.count,mode:b.mode,splitMode:b.splitMode,teamNames:b.teamNames,title:b.title});return send(res,200,{code:room.code,mode:room.mode})}
 if(p==='/api/room/join'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   if(roomPhase(room).phase==='done')return send(res,410,{error:'انتهت هذه المسابقة'});
   if(isLiveRoom(room)&&isGuest(me)){watchRoom(room,me);return send(res,200,{code:room.code,spectator:true,guestBlocked:true})}
   if(!joinRoom(room,me,b.team)){watchRoom(room,me);return send(res,200,{code:room.code,spectator:true})}return send(res,200,{code:room.code})}
 if(p==='/api/room/team/choose'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||room.mode!=='team4v4'||!room.players[me.email])return send(res,404,{error:'غرفة فرق غير موجودة'});
   if(roomPhase(room).phase!=='lobby')return send(res,409,{error:'لا يمكن تغيير الفريق بعد البدء'});
   if(!moveTeam(room,me.email,+b.team))return send(res,409,{error:'هذا الفريق مكتمل 4'});
   save();return send(res,200,{ok:true,room:roomState(room,me)})}
 if(p==='/api/room/team/assign'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||room.mode!=='team4v4')return send(res,404,{error:'غرفة فرق غير موجودة'});
   if(room.host!==me.email&&!canManageQuestions(me))return send(res,403,{error:'صاحب الغرفة أو الإدارة فقط'});
   if(roomPhase(room).phase!=='lobby')return send(res,409,{error:'لا يمكن تغيير الفرق بعد البدء'});
   const ident=clean(b.identifier||b.email||b.publicId,100).toLowerCase();
   const email=Object.keys(room.players).find(e=>e===ident||(room.players[e].publicId||'').toLowerCase()===ident);
   if(!email||!moveTeam(room,email,+b.team))return send(res,409,{error:'تعذر النقل — الفريق مكتمل أو المتسابق غير موجود'});
   audit(me,'team.assign',ident+' -> '+(+b.team));save();return send(res,200,{ok:true,room:roomState(room,me)})}
 if(p==='/api/room/start'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(!room||(room.host!==me.email&&!canManageQuestions(me)))return send(res,403,{error:'المضيف فقط يبدأ'});
   if(room.mode==='team4v4'&&(Object.keys(room.players).length!==8||teamCounts(room)[0]!==4||teamCounts(room)[1]!==4))return send(res,409,{error:'مسابقة الفرق تحتاج 8 متسابقين: 4 ضد 4'});
   if(room.phase==='lobby'&&!room.manual){room.qIds=pickQuestions(room.cat,room.code+Date.now(),room.qCount);room.startAt=Date.now()+3000;room.phase='playing';save()}
   return send(res,200,{ok:true})}
 if(p==='/api/room/state'){const room=S.rooms[clean(u.searchParams.get('code'),6).toUpperCase()];
   if(!room)return send(res,404,{error:'الغرفة غير موجودة'});
   if(isLiveRoom(room)&&isGuest(me)){if(room.players[me.email])delete room.players[me.email];watchRoom(room,me)}
   else if(room.spectators&&room.spectators[me.email]&&!room.players[me.email]){room.spectators[me.email].lastSeen=Date.now()}
   else if(room.players[me.email]||roomPhase(room).phase==='lobby')joinRoom(room,me); // reconnect / late lobby join
   return send(res,200,{room:roomState(room,me)})}
 if(p==='/api/room/answer'){const room=S.rooms[clean(b.code,6).toUpperCase()];
   if(room&&isLiveRoom(room)&&isGuest(me))return send(res,403,{error:'المسابقة المباشرة للمسجلين فقط — الضيف يشاهد فقط',guestBlocked:true});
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
   const main=isMainAdmin(me),qm=isQuestionManager(me);
   const questionPaths=['/api/admin/overview','/api/admin/live/state','/api/admin/live/start','/api/admin/live/question','/api/admin/live/next','/api/admin/live/end','/api/admin/live/team/assign','/api/admin/question','/api/admin/question/delete','/api/admin/question/import'];
   if(!main&&!(qm&&questionPaths.includes(p)))return send(res,403,{error:qm?'صلاحيتك للأسئلة والنشر المباشر فقط':'للإدارة فقط'});
   const live=liveRoom();
   if(p==='/api/admin/registration/auto-approve'){
     S.settings.autoApproveRegistrations=!!b.enabled;
     audit(me,'registration.auto-approve',S.settings.autoApproveRegistrations?'on':'off');
     save();return send(res,200,{ok:true,autoApproveRegistrations:S.settings.autoApproveRegistrations,settings:S.settings})}
   if(p==='/api/admin/registration/decide'){
     const ident=clean(b.email||b.identifier||b.publicId,100).toLowerCase();
     const r=(S.contestRegistrations||[]).find(x=>x.email===ident||(x.publicId||'').toLowerCase()===ident);
     if(!r)return send(res,404,{error:'طلب التسجيل غير موجود'});
     const a=S.accounts[r.email];if(!a)return send(res,404,{error:'المتسابق غير موجود'});
     const action=clean(b.action,20);
     let g=(S.groups||[]).find(x=>x.id===(b.groupId||r.suggestedGroupId));
     if(action==='approve'||action==='move'){
       if(!g)g=suggestGroup(a);
       if(action==='move'&&b.groupId&&!(S.groups||[]).some(x=>x.id===b.groupId))return send(res,404,{error:'المجموعة غير موجودة'});
       r.suggestedGroupId=g.id;
       if(action==='approve'||r.status==='approved'){
         for(const og of S.groups)og.members=(og.members||[]).filter(e=>e!==a.email);
         g.members=[...new Set([...(g.members||[]),a.email])];g.updated=Date.now();r.status='approved';
         notify('✅ تمت الموافقة على تسجيلك','وافقت الإدارة على تسجيلك في المسابقة، وأنت الآن في مجموعة «'+g.name+'».','registration-approved',a.email);
       }else notify('👥 نُقل طلبك إلى مجموعة أخرى','نقلت الإدارة طلب تسجيلك إلى مجموعة «'+g.name+'» وهو بانتظار الموافقة.','registration-moved',a.email);
     }else if(action==='reject'){
       r.status='rejected';
       for(const og of S.groups)og.members=(og.members||[]).filter(e=>e!==a.email);
       if(S.autoTable)S.autoTable.selected=(S.autoTable.selected||[]).filter(x=>x.email!==a.email);
       notify('❌ لم تتم الموافقة على التسجيل','لم توافق الإدارة على طلب تسجيلك في المسابقة هذه المرة. يمكنك التسجيل من جديد لاحقاً.','registration-rejected',a.email);
     }else return send(res,400,{error:'إجراء غير معروف'});
     r.decidedAt=Date.now();r.decidedBy=me.email;
     audit(me,'registration.'+action,a.name+' ('+(a.publicId||'')+')'+(g?' -> '+g.name:''));
     save();checkSelectedNotifications();
     return send(res,200,{ok:true,registration:registrationView(r),registrations:registrationsView(),groups:groupsView(),autoTable:autoTableView()})}
   if(p==='/api/admin/group'){
     const name=clean(b.name,50);if(!name)return send(res,400,{error:'اكتب اسم المجموعة أولاً'});
     const dup=(S.groups||[]).find(g=>g.name.toLowerCase()===name.toLowerCase()&&g.id!==b.id);
     if(dup)return send(res,409,{error:'توجد مجموعة بهذا الاسم أصلاً'});
     let g=b.id?(S.groups||[]).find(x=>x.id===b.id):null;
     if(b.id&&!g)return send(res,404,{error:'المجموعة غير موجودة'});
     const isNew=!g;
     if(isNew){g={id:'grp'+(++S.seq),name,color:clean(b.color,20)||'#0b7a55',members:[],created:Date.now(),updated:Date.now()};S.groups.push(g)}
     else{g.name=name;if(b.color)g.color=clean(b.color,20);g.updated=Date.now()}
     // If this group is in the current auto table, keep team name in sync.
     const cfg0=autoConfig();const gi=(cfg0.groupIds||[]).indexOf(g.id);
     if(gi>=0){cfg0.teamNames[gi]=g.name;S.autoConfig=cfg0}
     audit(me,isNew?'group.create':'group.edit',g.name);save();
     return send(res,200,{ok:true,group:groupView(g),groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,autoTable:autoTableView()})}
   if(p==='/api/admin/group/delete'){
     const g=(S.groups||[]).find(x=>x.id===b.id);if(!g)return send(res,404,{error:'المجموعة غير موجودة'});
     S.groups=S.groups.filter(x=>x.id!==g.id);
     const cfg0=autoConfig();if((cfg0.groupIds||[]).includes(g.id)){cfg0.groupIds=[];S.autoConfig=cfg0}
     audit(me,'group.delete',g.name);save();
     return send(res,200,{ok:true,groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,autoTable:autoTableView()})}
   if(p==='/api/admin/group/member/add'||p==='/api/admin/group/member/remove'){
     const g=(S.groups||[]).find(x=>x.id===(b.groupId||b.id));
     if(!g)return send(res,404,{error:'اختر المجموعة أولاً'});
     const found=findContestant(b.identifier||b.email||b.publicId||b.name);
     if(found.error)return send(res,found.ambiguous?409:404,{error:found.error,ambiguous:found.ambiguous||null});
     const a=found.account;g.members=g.members||[];
     if(p.endsWith('/add')){
       if(g.members.includes(a.email))return send(res,409,{error:a.name+' موجود أصلاً في مجموعة '+g.name});
       g.members.push(a.email);g.updated=Date.now();
       notify('👥 أُضفت إلى مجموعة','أضافتك الإدارة إلى مجموعة «'+g.name+'» في مسابقة رمضان.','group',a.email);
       audit(me,'group.member.add',a.name+' ('+(a.publicId||'')+') -> '+g.name)}
     else{
       if(!g.members.includes(a.email))return send(res,404,{error:a.name+' ليس في مجموعة '+g.name});
       g.members=g.members.filter(e=>e!==a.email);g.updated=Date.now();
       audit(me,'group.member.remove',a.name+' ('+(a.publicId||'')+') <- '+g.name)}
     save();return send(res,200,{ok:true,group:groupView(g),groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true})}
   if(p==='/api/admin/group/use-auto'){
     const ids=Array.isArray(b.groupIds)?b.groupIds.slice(0,2):[b.groupA,b.groupB];
     if(!ids[0]||!ids[1])return send(res,400,{error:'اختر مجموعتين: مجموعة للفريق الأول ومجموعة للفريق الثاني'});
     if(ids[0]===ids[1])return send(res,400,{error:'اختر مجموعتين مختلفتين'});
     const gs=ids.map(id=>(S.groups||[]).find(g=>g.id===id));
     if(gs.some(g=>!g))return send(res,404,{error:'مجموعة غير موجودة'});
     const tops=gs.map(groupTop4);
     if(tops.some(t=>t.length<4))return send(res,400,{error:'كل مجموعة تحتاج 4 متسابقين مسجلين على الأقل — أضف متسابقين للمجموعة أولاً'});
     const overlap=tops[0].filter(a=>tops[1].some(x=>x.email===a.email));
     if(overlap.length)return send(res,400,{error:'المتسابق '+overlap[0].name+' موجود في المجموعتين — أزله من إحداهما أولاً'});
     const cfg=autoConfig();
     const selected=tops.flatMap((top,team)=>top.map(a=>({email:a.email,publicId:a.publicId||'',name:a.name,team})));
     for(const x of selected)if(!(S.contestRegistrations||[]).some(r=>r.email===x.email))
       S.contestRegistrations.push({email:x.email,publicId:x.publicId,name:x.name,at:Date.now()});
     S.autoTable={manual:true,generatedAt:Date.now(),selected};
     S.autoConfig=Object.assign({},cfg,{teamNames:[gs[0].name,gs[1].name],groupIds:ids,startedRoomCode:null,
       title:b.title!==undefined?(clean(b.title,80)||cfg.title):cfg.title,
       at:b.at!==undefined?(+b.at||null):cfg.at});
     audit(me,'group.use-auto',gs[0].name+' ضد '+gs[1].name);save();checkSelectedNotifications();
     return send(res,200,{ok:true,groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,autoTable:autoTableView()})}
   if(p==='/api/admin/managers/add'){
     const ident=clean(b.identifier||b.email||b.publicId,100),low=ident.toLowerCase();
     let target=null;
     if(/^rq-\d+$/i.test(ident))target=Object.values(S.accounts).find(a=>(a.publicId||'').toLowerCase()===low);
     else if(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(low))target=S.accounts[low]||null;
     else return send(res,400,{error:'اكتب بريداً صحيحاً أو رقم RQ-…'});
     if(/^rq-\d+$/i.test(ident)&&!target)return send(res,404,{error:'لا يوجد متسابق بهذا الرقم'});
     const email=target?target.email:low;
     if(email===ADMIN)return send(res,400,{error:'هذا هو المدير الرئيسي أصلاً'});
     if(email.endsWith('@guest.local'))return send(res,400,{error:'لا يمكن منح الصلاحية لحساب ضيف'});
     let rec=(S.questionManagers||[]).find(m=>m.email===email);
     if(!rec){rec={email,publicId:target?(target.publicId||''):'',name:target?target.name:'',addedBy:me.email,addedAt:Date.now()};S.questionManagers.push(rec)}
     else if(target){rec.publicId=target.publicId||rec.publicId;rec.name=target.name}
     audit(me,'manager.add',(target?target.name+' ':'')+email+(target&&target.publicId?' '+target.publicId:' (بانتظار التسجيل)'));
     save();return send(res,200,{ok:true,manager:managerView(rec),questionManagers:S.questionManagers.map(managerView),auditLog:S.auditLog.slice(0,100)})}
   if(p==='/api/admin/managers/remove'){
     const ident=clean(b.identifier||b.email||b.publicId,100),low=ident.toLowerCase();
     const before=S.questionManagers.length;
     S.questionManagers=S.questionManagers.filter(m=>m.email!==low&&(m.publicId||'').toLowerCase()!==low);
     if(S.questionManagers.length===before)return send(res,404,{error:'هذا الشخص ليس مدير أسئلة'});
     audit(me,'manager.remove',ident);save();
     return send(res,200,{ok:true,questionManagers:S.questionManagers.map(managerView),auditLog:S.auditLog.slice(0,100)})}
   if(p==='/api/admin/overview')return send(res,200,{
     role:roleOf(me),isMainAdmin:main,isQuestionManager:qm,
     stats:{users:Object.keys(S.accounts).length,online:onlineList().length,rooms:Object.keys(S.rooms).length,
       questions:S.questions.length,review:S.questions.filter(q=>q.status==='review').length,
       questionManagers:S.questionManagers.length,groups:(S.groups||[]).length,
       participations:Object.values(S.accounts).reduce((s,a)=>s+(a.participations||0),0)},
     users:main?Object.values(S.accounts).map(a=>({publicId:a.publicId||'',name:a.name,email:a.email,photo:a.photo||'',points:a.points||0,wins:a.wins||0,participations:a.participations||0,suspended:!!a.suspended,lastSeen:a.lastSeen||0,isAdmin:isMainAdmin(a),isQuestionManager:isQuestionManager(a),role:roleOf(a)})):[],
     questions:S.questions,prizes:main?S.prizes:[],contests:main?S.contests:[],notifications:main?S.notifications:[],settings:S.settings,winners:main?S.winners:[],
     questionManagers:main?S.questionManagers.map(managerView):[],groups:main?groupsView():[],autoTable:autoTableView(),contestRegistrations:main?registrationsView():[],
     auditLog:main?S.auditLog.slice(0,100):S.auditLog.filter(x=>x.actorEmail===me.email).slice(0,50),
     live:live?roomState(live,me):null});
   if(p==='/api/admin/auto-table/regenerate'){
     S.autoTable=null;if(S.autoConfig)S.autoConfig.startedRoomCode=null;audit(me,'auto-table.regenerate','');save();
     return send(res,200,{ok:true,autoTable:autoTableView()})}
   if(p==='/api/admin/auto-table/adjust'){
     const cur=autoTableView();
     let selected=[];
     cur.teams.forEach(t=>t.members.forEach(m=>selected.push({email:m.email,publicId:m.publicId||'',name:m.name,team:t.id})));
     const ident=clean(b.identifier||b.email||b.publicId,100).toLowerCase();
     const a=S.accounts[ident]||Object.values(S.accounts).find(x=>(x.publicId||'').toLowerCase()===ident);
     if(!a)return send(res,404,{error:'متسابق غير موجود'});
     const team=+b.team;
     if(team===-1)selected=selected.filter(x=>x.email!==a.email);
     else if(team===0||team===1){
       const existing=selected.find(x=>x.email===a.email);
       if(existing){
         if(existing.team!==team){
           const other=selected.find(x=>x.team===team);
           if(selected.filter(x=>x.team===team).length>=4&&other)other.team=existing.team;
           existing.team=team}}
       else{
         if(selected.length>=8){
           const replace=selected.filter(x=>x.team===team).pop();
           if(replace)selected=selected.filter(x=>x.email!==replace.email)}
         selected.push({email:a.email,publicId:a.publicId||'',name:a.name,team})}}
     else return send(res,400,{error:'فريق غير صحيح'});
     if(b.teamNames)S.autoConfig=Object.assign({},autoConfig(),{teamNames:b.teamNames});
     S.autoTable={manual:true,generatedAt:Date.now(),selected};
     if(!(S.contestRegistrations||[]).some(r=>r.email===a.email))
       S.contestRegistrations.push({email:a.email,publicId:a.publicId||'',name:a.name,at:Date.now()});
     audit(me,'auto-table.adjust',a.name+' -> '+team);save();
     return send(res,200,{ok:true,autoTable:autoTableView()})}
   if(p==='/api/admin/auto-table/edit'){
     const cur=autoTableView(),cfg=autoConfig();
     const nextCfg={title:b.title!==undefined?(clean(b.title,80)||cfg.title):cfg.title,
       at:b.at!==undefined?(+b.at||null):cfg.at,
       cat:b.cat!==undefined?((CATS.includes(b.cat)||b.cat==='all')?b.cat:'all'):cfg.cat,
       count:b.count!==undefined?Math.max(1,Math.min(30,+b.count||10)):cfg.count,
       seconds:b.seconds!==undefined?Math.max(5,Math.min(120,+b.seconds||20)):cfg.seconds,
       teamNames:Array.isArray(b.teamNames)?[clean(b.teamNames[0],30)||cfg.teamNames[0],clean(b.teamNames[1],30)||cfg.teamNames[1]]:cfg.teamNames,
       questionIds:cfg.questionIds,groupIds:Array.isArray(b.groupIds)?b.groupIds.slice(0,2):cfg.groupIds,startedRoomCode:null};
     if(b.questionIds!==undefined){
       if(!Array.isArray(b.questionIds))return send(res,400,{error:'الأسئلة المختارة غير صحيحة'});
       const ids=[...new Set(b.questionIds.map(x=>clean(x,40)))];
       const bad=ids.find(id=>!S.questions.some(q=>q.id===id&&q.status!=='disabled'));
       if(bad)return send(res,400,{error:'سؤال غير موجود أو معطّل: '+bad});
       nextCfg.questionIds=ids.slice(0,30)}
     if(b.selected!==undefined){
       if(!Array.isArray(b.selected))return send(res,400,{error:'الجدول غير صحيح'});
       const seen=new Set(),selected=[];
       for(const sel of b.selected){
         const ident=clean(sel.identifier||sel.email||sel.publicId,100).toLowerCase();
         const a=S.accounts[ident]||Object.values(S.accounts).find(x=>(x.publicId||'').toLowerCase()===ident);
         if(!a||a.email.endsWith('@guest.local')||a.suspended)return send(res,400,{error:'متسابق غير موجود: '+ident});
         if(seen.has(a.email))return send(res,400,{error:'متسابق مكرر: '+a.name});
         if(sel.team!==0&&sel.team!==1&&+sel.team!==0&&+sel.team!==1)return send(res,400,{error:'فريق غير صحيح لـ '+a.name});
         seen.add(a.email);selected.push({email:a.email,publicId:a.publicId||'',name:a.name,team:+sel.team})}
       if(selected.length>8||selected.filter(x=>x.team===0).length>4||selected.filter(x=>x.team===1).length>4)
         return send(res,400,{error:'كل فريق 4 متسابقين كحد أقصى، والمجموع 8'});
       if(b.requireReady&&!(selected.length===8&&selected.filter(x=>x.team===0).length===4&&selected.filter(x=>x.team===1).length===4))
         return send(res,400,{error:'اختر 8 متسابقين بالضبط: 4 في كل فريق'});
       S.autoTable={manual:true,generatedAt:Date.now(),selected};
       for(const x of selected)if(!(S.contestRegistrations||[]).some(r=>r.email===x.email))
         S.contestRegistrations.push({email:x.email,publicId:x.publicId,name:x.name,at:Date.now()});
     } else if(b.materialize!==false&&cur.teams.some(t=>t.members.length)){
       // Freeze the auto-generated table so later registrations don't reshuffle an edited table.
       const selected=[];cur.teams.forEach(t=>t.members.forEach(m=>selected.push({email:m.email,publicId:m.publicId||'',name:m.name,team:t.id})));
       S.autoTable={manual:true,generatedAt:Date.now(),selected}}
     S.autoConfig=nextCfg;
     audit(me,'auto-table.edit',nextCfg.title+' | '+(nextCfg.at?new Date(nextCfg.at).toISOString():'بدون موعد')+' | '+nextCfg.cat+' | '+nextCfg.count+' أسئلة | '+nextCfg.seconds+'ث | أسئلة محددة '+nextCfg.questionIds.length);
     save();return send(res,200,{ok:true,autoTable:autoTableView()})}
   if(p==='/api/admin/auto-table/clear'){
     S.contestRegistrations=[];S.autoTable=null;S.autoConfig=null;audit(me,'auto-table.clear','');save();
     return send(res,200,{ok:true,autoTable:autoTableView()})}
   if(p==='/api/admin/live/state')return send(res,200,{live:live?roomState(live,me):null});
   if(p==='/api/admin/live/start'){
     let room=live;
     if(!room||roomPhase(room).phase==='done'){room=makeRoom(me,b.cat||'all','adminlive',{title:b.title||'مسابقة رمضان المباشرة',seconds:b.seconds,count:b.count,manual:true,mode:b.mode,splitMode:b.splitMode,teamNames:b.teamNames});
       room.qIds=pickQuestions(room.cat,room.code,room.qCount);S.liveCode=room.code}
     room.title=clean(b.title,80)||room.title||'مسابقة رمضان المباشرة';
     if(b.mode==='team4v4'&&room.mode!=='team4v4'&&Object.keys(room.players).length===0){room.mode='team4v4';room.capacity=8;room.splitMode=b.splitMode==='manual'?'manual':'auto';
       room.teams=[{id:0,name:clean((b.teamNames||[])[0],30)||'فريق الهلال',color:'#0b7a55'},{id:1,name:clean((b.teamNames||[])[1],30)||'فريق النجوم',color:'#b7791f'}]}
     if(room.mode==='team4v4'&&b.teamNames)room.teams.forEach((t,i)=>{if(clean(b.teamNames[i],30))t.name=clean(b.teamNames[i],30)});
     if(room.mode==='team4v4'&&b.useAutoTable!==false&&Object.keys(room.players).length===0){
       const table=autoTableView();
       if(table.status==='ready'){const cfg=table.config;
         if(!b.title)room.title=cfg.title;room.cat=cfg.cat;room.qCount=cfg.count;room.qSeconds=cfg.seconds;
         room.qIds=cfg.questionIds.length?cfg.questionIds.slice(0,cfg.count):pickQuestions(cfg.cat,room.code,cfg.count);
         if(room.qIds.length<cfg.count)room.qIds=room.qIds.concat(pickQuestions(cfg.cat,room.code+'x',cfg.count).filter(id=>!room.qIds.includes(id))).slice(0,cfg.count);
         room.teams=table.teams.map(t=>({id:t.id,name:t.name,color:t.color}));
         table.teams.forEach(t=>t.members.forEach(m=>{const a=S.accounts[m.email];if(a)
           room.players[a.email]={publicId:a.publicId||'',name:a.name,photo:a.photo||'',score:0,team:t.id}}))}}
     if(room.mode==='team4v4'&&(Object.keys(room.players).length!==8||teamCounts(room)[0]!==4||teamCounts(room)[1]!==4)){
       room.phase='lobby';S.liveCode=room.code;audit(me,'live.team.lobby',room.title);save();
       return send(res,200,{ok:true,waiting:true,live:roomState(room,me)})}
     if(b.seconds)room.qSeconds=Math.max(5,Math.min(120,+b.seconds));
     if(b.count)room.qCount=Math.max(1,Math.min(30,+b.count));
     // Start first queued question immediately for everyone.
     if(room.qIds.length<room.qCount)room.qIds=room.qIds.concat(pickQuestions(room.cat,room.code+Date.now(),room.qCount)).slice(0,room.qCount);
     room.qIndex=0;room.answers={};room.prized=false;
     room.current=S.questions.find(q=>q.id===room.qIds[0])||room.current;
     if(!room.current)return send(res,400,{error:'أضف سؤالاً أولاً'});
     room.phase='question';room.phaseEndsAt=Date.now()+room.qSeconds*1000;room.revealEndsAt=0;notifyContestStarting(room);audit(me,'live.start',room.title);save();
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
     if(b.publishNow!==false)notifyContestStarting(room);audit(me,'live.question.publish',q.q);save();return send(res,200,{ok:true,id:q.id,live:roomState(room,me)})}
   if(p==='/api/admin/live/team/assign'){if(!live||live.mode!=='team4v4')return send(res,404,{error:'لا مسابقة فرق مباشرة'});
     if(roomPhase(live).phase!=='lobby')return send(res,409,{error:'لا يمكن تغيير الفرق بعد البدء'});
     const ident=clean(b.identifier||b.email||b.publicId,100).toLowerCase();
     const email=Object.keys(live.players).find(e=>e===ident||(live.players[e].publicId||'').toLowerCase()===ident);
     if(!email||!moveTeam(live,email,+b.team))return send(res,409,{error:'تعذر النقل — الفريق مكتمل أو المتسابق غير موجود'});
     audit(me,'live.team.assign',ident+' -> '+(+b.team));save();return send(res,200,{ok:true,live:roomState(live,me)})}
   if(p==='/api/admin/live/next'){if(!live)return send(res,404,{error:'لا مسابقة مباشرة'});
     const ph=roomPhase(live);
     if(ph.phase==='question'){live.phase='reveal';live.revealEndsAt=Date.now()+RTIME;audit(me,'live.reveal','');save();return send(res,200,{ok:true,live:roomState(live,me)})}
     const next=(live.qIndex||0)+1;
     if(next>=(live.qCount||10)||!live.qIds[next]){finishRoom(live);return send(res,200,{ok:true,live:roomState(live,me)})}
     live.qIndex=next;live.current=S.questions.find(q=>q.id===live.qIds[next]);
     live.phase='question';live.phaseEndsAt=Date.now()+live.qSeconds*1000;live.revealEndsAt=0;audit(me,'live.next','');save();
     return send(res,200,{ok:true,live:roomState(live,me)})}
   if(p==='/api/admin/live/end'){if(!live)return send(res,404,{error:'لا مسابقة مباشرة'});
     audit(me,'live.end',live.title||'');finishRoom(live);return send(res,200,{ok:true,live:roomState(live,me)})}
   if(p==='/api/admin/question'){const existing=b.id?S.questions.find(q=>q.id===b.id):null;
     const q=cleanQuestion(b,existing);if(!q)return send(res,400,{error:'سؤال و4 خيارات مطلوبة'});
     if(existing)Object.assign(existing,q);else S.questions.push(q);audit(me,existing?'question.edit':'question.add',q.q);save();return send(res,200,{ok:true,id:q.id})}
   if(p==='/api/admin/question/delete'){const dq=S.questions.find(q=>q.id===b.id);S.questions=S.questions.filter(q=>q.id!==b.id);audit(me,'question.delete',dq?dq.q:String(b.id||''));save();return send(res,200,{ok:true})}
   if(p==='/api/admin/question/import'){let items=[];
     try{if(b.format==='json'){const j=JSON.parse(b.text||'[]');items=Array.isArray(j)?j:(j.questions||[])}
       else{const rows=parseCSV(String(b.text||''));const head=rows.shift().map(h=>h.trim().toLowerCase());
         items=rows.filter(r=>r.join('').trim()).map(r=>{const o={};head.forEach((h,i)=>o[h]=r[i]);
           return{cat:o.cat||o.category,q:o.q||o.question,options:[o.a||o.option1,o.b||o.option2,o.c||o.option3,o.d||o.option4],
             answer:+(o.answer||0),explain:o.explain||o.explanation||''}})}}
     catch(e){return send(res,400,{error:'ملف غير صالح: '+e.message})}
     let added=0;for(const it of items.slice(0,500)){const q=cleanQuestion(it,null);if(q){q.status='review';S.questions.push(q);added++}}
     audit(me,'question.import',added+' سؤال');save();return send(res,200,{ok:true,added})}
   if(p==='/api/admin/prize'){const prize={id:b.id||'pz'+(++S.seq),rank:Math.max(1,Math.min(10,+b.rank||1)),
       title:clean(b.title,100),description:clean(b.description,300),image:clean(b.image,600000),terms:clean(b.terms,500)};
     if(!prize.title)return send(res,400,{error:'اكتب اسم الجائزة'});
     const i=S.prizes.findIndex(z=>z.id===prize.id);if(i>=0)S.prizes[i]=prize;else S.prizes.push(prize);
     save();return send(res,200,{ok:true,prize})}
   if(p==='/api/admin/prize/delete'){S.prizes=S.prizes.filter(z=>z.id!==b.id);save();return send(res,200,{ok:true})}
   if(p==='/api/admin/notification'){if(!clean(b.title,100))return send(res,400,{error:'اكتب عنوان الإشعار'});
     const audience=b.audience==='registered'?'registered':null;
     const n=notify(b.title,b.body,'admin',audience);audit(me,'notification.send',n.title);
     save();return send(res,200,{ok:true,notification:n})}
   if(p==='/api/admin/contest'){const c={id:b.id||'c'+(++S.seq),title:clean(b.title,80)||'مسابقة رمضان',at:+b.at||0,
       cat:CATS.includes(b.cat)?b.cat:'all',seconds:Math.max(5,Math.min(120,+b.seconds||15)),count:Math.max(1,Math.min(30,+b.count||10)),roomCode:null,mode:b.mode==='team4v4'?'team4v4':'solo',splitMode:b.splitMode==='manual'?'manual':'auto',teamNames:Array.isArray(b.teamNames)?b.teamNames.slice(0,2):[],contestants:[],questionIds:Array.isArray(b.questionIds)?[...new Set(b.questionIds.map(x=>clean(x,40)))].filter(id=>S.questions.some(q=>q.id===id&&q.status!=='disabled')).slice(0,30):[]};
     if(!c.at)return send(res,400,{error:'اختر وقت المسابقة'});
     c.groupIds=Array.isArray(b.groupIds)?b.groupIds.slice(0,2):[];
     if(c.mode==='team4v4'&&c.groupIds.length===2&&c.groupIds[0]&&c.groupIds[1]){
       if(c.groupIds[0]===c.groupIds[1])return send(res,400,{error:'اختر مجموعتين مختلفتين'});
       const gs=c.groupIds.map(id=>(S.groups||[]).find(g=>g.id===id));
       if(gs.some(g=>!g))return send(res,404,{error:'مجموعة غير موجودة'});
       const tops=gs.map(groupTop4);
       if(tops.some(t=>t.length<4))return send(res,400,{error:'كل مجموعة تحتاج 4 متسابقين مسجلين على الأقل — أضف متسابقين للمجموعة أولاً'});
       const overlap=tops[0].filter(a=>tops[1].some(x=>x.email===a.email));
       if(overlap.length)return send(res,400,{error:'المتسابق '+overlap[0].name+' موجود في المجموعتين — أزله من إحداهما أولاً'});
       c.teamNames=[gs[0].name,gs[1].name];c.groupNames=c.teamNames.slice();
       b.contestants=tops.flatMap((top,team)=>top.map(a=>({email:a.email,team})))}
     if(c.mode==='team4v4'&&Array.isArray(b.contestants)&&b.contestants.length){
       const seen=new Set();
       for(const sel of b.contestants){
         const ident=clean(sel.identifier||sel.email||sel.publicId,100).toLowerCase();
         const a=S.accounts[ident]||Object.values(S.accounts).find(x=>(x.publicId||'').toLowerCase()===ident);
         if(!a||a.email.endsWith('@guest.local'))return send(res,400,{error:'متسابق غير موجود: '+ident});
         if(seen.has(a.email))return send(res,400,{error:'متسابق مكرر: '+a.name});
         seen.add(a.email);
         c.contestants.push({email:a.email,publicId:a.publicId||'',name:a.name,team:+sel.team===1?1:0})}
       if(c.contestants.length!==8||c.contestants.filter(x=>x.team===0).length!==4||c.contestants.filter(x=>x.team===1).length!==4)
         return send(res,400,{error:'اختر 8 متسابقين بالضبط: 4 في كل فريق'});
       c.splitMode='manual'}
     const i=S.contests.findIndex(x=>x.id===c.id);if(i>=0){c.roomCode=S.contests[i].roomCode||null;S.contests[i]=c}else S.contests.push(c);audit(me,i>=0?'contest.edit':'contest.schedule',c.title+' '+(c.mode==='team4v4'?'4v4 '+c.contestants.map(x=>x.name).join('، '):''));
     S.schedule=Math.min(...S.contests.filter(x=>x.at>Date.now()).map(x=>x.at).concat([Infinity]));if(!isFinite(S.schedule))S.schedule=null;
     S.notifiedContests=S.notifiedContests||{};const nkey=c.id+'@'+c.at;
     if(!S.notifiedContests[nkey]){S.notifiedContests[nkey]=Date.now();
       notify('🗓️ مسابقة قادمة',c.title+' — الموعد: '+new Date(c.at).toLocaleString('ar-OM',{timeZone:S.settings.timezone||'Asia/Muscat'})+
        '. سجّل وكن جاهزاً، الدخول للمسجلين فقط.','contest-scheduled','registered');
       for(const sel of c.contestants)notify('⚔️ تم اختيارك في مسابقة الفرق',
        'اخترت ضمن 8 متسابقين في '+c.title+' مع '+((c.teamNames||[])[sel.team]||(sel.team?'فريق النجوم':'فريق الهلال'))+'.','selected-team',sel.email)}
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
       winners:S.winners,groups:groupsView(),questionCount:S.questions.filter(q=>q.status!=='disabled').length,global:true,questionManagers:S.questionManagers.map(managerView),auditLog:S.auditLog,questions:S.questions.map(q=>({cat:q.cat,q:q.q,options:q.options,answer:q.answer,status:q.status}))};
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
initDb().then(()=>server.listen(PORT,()=>console.log('ramadan-quiz 2.7 on',PORT,'db',pool?'postgres':'local','questions',S.questions.length)))
 .catch(e=>{console.error('init failed',e);process.exit(1)});
