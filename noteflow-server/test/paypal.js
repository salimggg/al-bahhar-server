'use strict';
/* PayPal subscription tests with local mock PayPal. No real money. */
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const DAY = 86400000;
let status = 'APPROVAL_PENDING';
async function main() {
  const mock = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, {'Content-Type':'application/json'}); res.end(JSON.stringify(obj)); };
    let body=''; req.on('data',c=>body+=c); req.on('end',()=>{
      let b = {}; try { b = body ? JSON.parse(body) : {}; } catch {}
      if (req.url === '/v1/oauth2/token') return send(200,{access_token:'mock',expires_in:3600});
      if (req.headers.authorization !== 'Bearer mock') return send(401,{});
      if (req.url === '/v1/billing/subscriptions' && req.method === 'POST') {
        assert.strictEqual(b.plan_id,'P-TEST'); assert.strictEqual(b.custom_id,'u1');
        return send(201,{id:'I-TEST123',status,links:[{rel:'approve',href:'https://paypal.example/approve'}]});
      }
      if (req.url === '/v1/billing/subscriptions/I-TEST123' && req.method === 'GET') {
        return send(200,{id:'I-TEST123',plan_id:'P-TEST',custom_id:'u1',status,start_time:new Date().toISOString(),
          billing_info:{next_billing_time:new Date(Date.now()+30*DAY).toISOString()}});
      }
      if (req.url === '/v1/billing/subscriptions/I-TEST123/cancel') { status='CANCELLED'; return send(204,{}); }
      if (req.url === '/v1/notifications/verify-webhook-signature') {
        return send(200,{verification_status:b.webhook_id==='WH-TEST'?'SUCCESS':'FAILURE'});
      }
      send(404,{});
    });
  });
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'noteflow-paypal-test-'));
  fs.copyFileSync(path.join(__dirname,'..','server.js'),path.join(tmp,'server.js'));
  const srv=spawn('node',['server.js'],{cwd:tmp,env:{...process.env,PORT:'18103',DATABASE_URL:'',GOOGLE_CLIENT_ID:'',JWT_SECRET:'test-secret',
    PAYPAL_CLIENT_ID:'id',PAYPAL_CLIENT_SECRET:'secret',PAYPAL_PLAN_ID:'P-TEST',PAYPAL_WEBHOOK_ID:'WH-TEST',
    PAYPAL_API_BASE:`http://127.0.0.1:${mock.address().port}`,PAYPAL_PRICE_USD:'1.2'}});
  const sign=sub=>{const body=Buffer.from(JSON.stringify({sub,exp:Date.now()+DAY})).toString('base64url');
    return body+'.'+crypto.createHmac('sha256','test-secret').update(body).digest('base64url');};
  try {
    let healthy=false; for(let i=0;i<60;i++){try{const r=await fetch('http://127.0.0.1:18103/api/health');const d=await r.json();
      if(d.ok){assert.strictEqual(d.paypalConfigured,true);assert.strictEqual(d.paypalPriceUsd,1.2);healthy=true;break;}}catch{} await new Promise(r=>setTimeout(r,200));}
    assert.ok(healthy,'server health'); const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(path.join(tmp,'data','noteflow.db'));
    for(const id of ['u1','u2']) db.prepare('INSERT INTO users(id,google_sub,email,name,picture,role,suspended,created_at) VALUES(?,?,?,?,?,?,0,?)')
      .run(id,'g'+id,id+'@test',id,'','user',Date.now());
    db.prepare("INSERT INTO notes(id,user_id,title,body,folder,tags,pinned,favorite,archived,locked,deleted_at,created_at,updated_at) VALUES('n1','u1','Keep','data','','',0,0,0,0,0,?,?)").run(Date.now(),Date.now());
    db.close();
    const call=async(user,pathName,body={})=>{const r=await fetch('http://127.0.0.1:18103'+pathName,{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+sign(user)},body:JSON.stringify(body)});
      return {status:r.status,body:await r.json()};};
    let r=await call('u1','/api/subscription/paypal/create');
    assert.strictEqual(r.status,200); assert.strictEqual(r.body.subscriptionId,'I-TEST123');
    r=await call('u1','/api/subscription/paypal/verify',{subscriptionId:'I-TEST123'});
    assert.strictEqual(r.body.entitled,false,'pending does not grant');
    status='ACTIVE';
    r=await call('u2','/api/subscription/paypal/verify',{subscriptionId:'I-TEST123'});
    assert.strictEqual(r.status,409,'cannot move account');
    r=await call('u1','/api/subscription/paypal/verify',{subscriptionId:'I-TEST123'});
    assert.strictEqual(r.body.entitled,true); assert.strictEqual(r.body.user.premium,true);
    assert.strictEqual(r.body.user.premiumSource,'paypal'); assert.strictEqual(r.body.user.noteCount,1,'data preserved');
    r=await call('u1','/api/subscription/paypal/cancel',{subscriptionId:'I-TEST123'});
    assert.strictEqual(r.status,200); assert.strictEqual(r.body.user.premium,true,'cancel keeps paid period');
    const wh=await fetch('http://127.0.0.1:18103/api/paypal/webhook',{method:'POST',headers:{'Content-Type':'application/json',
      'paypal-auth-algo':'SHA256withRSA','paypal-cert-url':'https://paypal.example/cert','paypal-transmission-id':'t',
      'paypal-transmission-sig':'sig','paypal-transmission-time':new Date().toISOString()},
      body:JSON.stringify({event_type:'BILLING.SUBSCRIPTION.CANCELLED',resource:{id:'I-TEST123'}})});
    assert.strictEqual(wh.status,200);
    console.log('ALL PAYPAL TESTS PASSED');
  } finally { srv.kill(); mock.close(); }
}
main().catch(e=>{console.error(e);process.exit(1);});
