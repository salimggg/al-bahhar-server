'use strict';
/**
 * Build the NoteFlow web/PWA edition from the exact Android UI source
 * (noteflow-apk/assets/index.html) so identity, fonts, RTL/LTR, themes,
 * templates, shifts and diary stay identical. Only the small web
 * adaptations below are applied; every replacement is asserted so a
 * future Android UI change fails the build instead of silently
 * shipping a broken web edition.
 *
 * Usage: node scripts/build-web.js [path-to-apk-assets]
 * Output: public/app/ (committed; Render serves it from this server)
 */
const fs = require('fs');
const path = require('path');

const serverDir = path.join(__dirname, '..');
const assets = process.argv[2] || path.join(serverDir, '..', 'noteflow-apk', 'assets');
const out = path.join(serverDir, 'public', 'app');
if (!fs.existsSync(path.join(assets, 'index.html'))) {
  console.error('Android UI source not found at ' + assets);
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });

let html = fs.readFileSync(path.join(assets, 'index.html'), 'utf8');
function mustReplace(from, to, label) {
  if (!html.includes(from)) { console.error('BUILD FAILED, pattern missing: ' + label); process.exit(1); }
  html = html.split(from).join(to);
}

/* --- PWA / iPhone Safari head --- */
mustReplace('<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">',
  '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">\n' +
  '<meta name="theme-color" content="#0a2a6b">\n' +
  '<meta name="mobile-web-app-capable" content="yes">\n' +
  '<meta name="apple-mobile-web-app-capable" content="yes">\n' +
  '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n' +
  '<meta name="apple-mobile-web-app-title" content="NoteFlow">\n' +
  '<meta name="description" content="NoteFlow — مفكرة ذكية: ملاحظات ومذكرات وقوالب وشفتات عمل، بنفس حسابك وبياناتك على كل أجهزتك.">\n' +
  '<link rel="manifest" href="manifest.webmanifest">\n' +
  '<link rel="icon" type="image/png" sizes="192x192" href="icon-192.png">\n' +
  '<link rel="apple-touch-icon" sizes="180x180" href="apple-touch-icon.png">',
  'viewport/PWA head');

mustReplace('<div class="sver">NoteFlow v3.58</div>', '<div class="sver">NoteFlow Web</div>', 'splash version');
mustReplace('NoteFlow 3.58</p>', 'NoteFlow Web</p>', 'settings version');

/* Same-origin API: the web edition is served by the NoteFlow server
   itself, so notes/accounts/sync are literally the same backend. */
mustReplace("const DEFAULT_SERVER='https://noteflow-server-8w6y.onrender.com';",
  "const DEFAULT_SERVER=location.origin;", 'same-origin server');

/* Honest web wording for Play-only purchase (no fake web checkout). */
mustReplace("playNeed:'الاشتراك يفتح من تطبيق NoteFlow المنشور في Google Play بعد ربط منتج الاشتراك'",
  "playNeed:'الشراء يتم من تطبيق NoteFlow على أندرويد عبر Google Play، وبعدها يظهر Premium مفعّلاً هنا تلقائياً بنفس حسابك'",
  'playNeed ar');
mustReplace("playNeed:'Subscription opens in the Play-published NoteFlow app after the Play product is linked'",
  "playNeed:'Subscribe from the NoteFlow Android app via Google Play; Premium then appears here automatically on the same account'",
  'playNeed en');
mustReplace("subNote:'الاشتراك عبر Google Play ويتجدد شهرياً، ويمكنك إلغاؤه أي وقت من متجر Play. لا يُفعَّل Premium إلا بعد تأكيد الدفع.'",
  "subNote:'الشراء من تطبيق أندرويد عبر Google Play (1.50 دولار شهرياً، إلغاء أي وقت من Play). إن كنت مشتركاً أصلاً فسيظهر Premium مفعّلاً هنا بنفس حسابك، ولا يُفعَّل إلا بعد تأكيد الدفع.'",
  'subNote ar');
mustReplace("subNote:'Subscription via Google Play, renews monthly, cancel anytime in Play. Premium activates only after verified payment.'",
  "subNote:'Purchase in the Android app via Google Play ($1.50/month, cancel anytime in Play). If you already subscribed, Premium shows active here on the same account; it activates only after verified payment.'",
  'subNote en');

/* --- Web adaptations, appended after the app script ---
   Function declarations are global, so these overrides are what the
   existing buttons call. Android-only features say so plainly. */
const webPatch = `
<script>
/* ===== NoteFlow Web/PWA adaptations (iPhone Safari) ===== */
window.__NF_WEB=true;
(function(){
 const ar=()=>cfg.lang!=='en';
 /* Google sign-in: same server flow + one-time code, returning to this
    same origin (/app/) only — the server never honours a caller URL. */
 startGoogleLogin=function(){
  const bytes=new Uint8Array(24);crypto.getRandomValues(bytes);
  const state=[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
  try{localStorage.setItem('nf_auth_state',state)}catch(e){}
  toast(ar()?'جارٍ فتح تسجيل دخول Google…':'Opening Google sign-in…');
  location.href=location.origin+'/auth/google?return=web&state='+state;
 };
 /* After web sign-in land on Home (the Android flow lands on
    Settings because the user started there in the app). */
 const _nfAuthCode=window.__nfAuthCode;
 window.__nfAuthCode=async function(code,state){await _nfAuthCode(code,state);if(token)go('home')};
 /* Pick up the one-time code returned to /app/?code=..&state=.. and
    scrub it from the address bar/history immediately. */
 try{
  const q=new URLSearchParams(location.search);
  if(q.get('code')&&q.get('state')){
   const code=q.get('code'),state=q.get('state');
   history.replaceState(null,'',location.pathname);
   setTimeout(()=>window.__nfAuthCode(code,state),350);
  }
 }catch(e){}
 /* Notifications: real Web Notification API while the app is open.
    iOS has no background alarm for a web app without Web Push, so the
    settings card below says exactly that instead of faking it. */
 notifAllowed=function(){return ('Notification' in window)&&Notification.permission==='granted'};
 ensureReminderPermission=function(){
  if(!('Notification' in window))return false;
  if(Notification.permission==='default'){Notification.requestPermission().catch(()=>{})}
  return Notification.permission==='granted';
 };
 warnIfNotifBlocked=function(){
  if(notifAllowed())return false;
  toast(ar()?'⚠️ التنبيه محفوظ. على نسخة الويب يظهر التنبيه عند فتح التطبيق، واسمح بالإشعارات ليظهر كإشعار أيضاً. للتنبيه والهاتف مغلق استخدم تطبيق أندرويد.'
             :'⚠️ Reminder saved. On the web it appears when the app is open; allow notifications to also see it as a notification. For alerts while the phone is closed, use the Android app.');
  return true;
 };
 window.__nfWebNotify=function(title,body){
  try{
   if(notifAllowed()){
    if(navigator.serviceWorker&&navigator.serviceWorker.controller){
     navigator.serviceWorker.ready.then(r=>r.showNotification(title,{body:body||'',icon:'icon-192.png',badge:'icon-192.png'})).catch(()=>{});
    }else new Notification(title,{body:body||'',icon:'icon-192.png'});
   }
  }catch(e){}
 };
 /* Purchase/restore/manage: no web checkout, never fake Premium. */
 subscribe=function(){
  if(isPremium()){toast(ar()?'Premium مفعّل على حسابك ✓ إدارة الاشتراك أو إلغاؤه من Google Play على أندرويد.':'Premium is active on your account ✓ Manage or cancel it in Google Play on Android.');return}
  if(!token||!user){toast(t().signInFirst);go('settings');return}
  toast(t().playNeed);go('subscription');
 };
 restoreSubscription=function(manual){
  if(!token||!user){if(manual){toast(t().signInFirst);go('settings')}return}
  refreshMe();
  if(manual)toast(ar()?'جارٍ التحقق من اشتراك حسابك… إن كنت مشتركاً من أندرويد سيظهر Premium مفعّلاً هنا.':'Checking your account subscription… if you subscribed on Android, Premium will show active here.');
 };
 /* WhatsApp sticker packs can be viewed here; adding a pack to
    WhatsApp is an Android intent, so say so plainly. */
 addStickerPack=function(id){
  if(!requirePremium())return;
  toast(ar()?'إضافة حزم الملصقات إلى واتساب تعمل من تطبيق NoteFlow على أندرويد. هنا يمكنك مشاهدة الحزم، واشتراكك نفسه يعمل في كل مكان.':'Adding sticker packs to WhatsApp works from the NoteFlow Android app. You can view the packs here, and your subscription works everywhere.');
 };
 /* Document scan (Premium): real in-browser OCR. The photo never
    leaves the device; the Tesseract library (bundled in public/app/ocr,
    loaded only on this tap) and language data are served by this server. */
 let scanInput=null,tessLoading=null;
 function loadTesseract(){
  if(window.Tesseract)return Promise.resolve();
  if(tessLoading)return tessLoading;
  tessLoading=new Promise((resolve,reject)=>{
   const s=document.createElement('script');
   s.src='ocr/tesseract.min.js';
   s.onload=resolve;s.onerror=()=>reject(new Error('load'));
   document.head.appendChild(s);
  });
  return tessLoading;
 }
 scanDocument=function(){
  if(!scanGate())return;
  if(!token){toast(ar()?'سجّل دخولك بإيميلك أولاً لحفظ ملاحظاتك':'Sign in with your email first');go('settings');return}
  if(!scanInput){
   scanInput=document.createElement('input');
   scanInput.type='file';scanInput.accept='image/*';
   scanInput.setAttribute('capture','environment');
   scanInput.style.display='none';document.body.appendChild(scanInput);
   scanInput.onchange=async()=>{
    const file=scanInput.files&&scanInput.files[0];scanInput.value='';
    if(!file)return;
    toast(ar()?'📷 جارٍ قراءة المستند على جهازك… قد تأخذ أول مرة وقتاً لتحميل لغة القراءة':'📷 Reading the document on your device… first time may take a while to load the reading language');
    try{
     const dataUrl=await new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=rej;r.readAsDataURL(file)});
     await loadTesseract();
     /* 3.53: upscale + grayscale contrast, same as Android, so table
        cell text is read instead of missed. */
     const ocrUrl=await new Promise(res=>{const im=new Image();
      im.onload=()=>{try{const k=Math.min(2.2,1900/Math.max(1,im.naturalWidth));
        const W=Math.round(im.naturalWidth*k),H=Math.round(im.naturalHeight*k);
        const cv=document.createElement('canvas');cv.width=W;cv.height=H;
        const ctx=cv.getContext('2d',{willReadFrequently:true});
        ctx.fillStyle='#fff';ctx.fillRect(0,0,W,H);ctx.drawImage(im,0,0,W,H);
        const d=ctx.getImageData(0,0,W,H),px=d.data;
        for(let i=0;i<px.length;i+=4){const v=Math.max(0,Math.min(255,((px[i]+px[i+1]+px[i+2])/3-20)*1.25));
         px[i]=px[i+1]=px[i+2]=v}
        ctx.putImageData(d,0,0);res(cv.toDataURL('image/png'))}catch(e){res(dataUrl)}};
      im.onerror=()=>res(dataUrl);im.src=dataUrl});
     const out=await Tesseract.recognize(ocrUrl,'ara+eng',{
      workerPath:location.origin+'/app/ocr/worker.min.js',
      corePath:location.origin+'/app/ocr',
      langPath:location.origin+'/app/tessdata',gzip:false});
     const text=(out&&out.data&&out.data.text)||'';
     /* 3.53: word boxes (normalised) so table cells can be filled. */
     let wordsJson='[]';
     try{
      const dim=await new Promise(res=>{const im=new Image();im.onload=()=>res([im.naturalWidth||1,im.naturalHeight||1]);im.onerror=()=>res([1,1]);im.src=ocrUrl});
      const ws=((out&&out.data&&out.data.words)||[]).map(w=>({t:String(w.text||'').trim(),
       x:(w.bbox?w.bbox.x0:0)/dim[0],y:(w.bbox?w.bbox.y0:0)/dim[1],
       x1:(w.bbox?w.bbox.x1:0)/dim[0],y1:(w.bbox?w.bbox.y1:0)/dim[1],c:w.confidence||0}))
       .filter(w=>w.t);
      wordsJson=JSON.stringify(ws);
     }catch(e){}
     /* 3.48: even with no readable text the full image (shapes/tables/handwriting) is saved and can be marked up. */
     window.onScanResult(text,dataUrl,wordsJson);
    }catch(e){
     toast(ar()?'⚠️ تعذّر مسح المستند على الويب الآن. تحقق من الإنترنت وحاول مرة أخرى، أو امسح من تطبيق أندرويد.':'⚠️ Web scanning failed just now. Check your connection and retry, or scan from the Android app.');
    }
   };
  }
  toast(ar()?'📷 اختر الكاميرا أو صورة المستند':'📷 Choose the camera or a document photo');
  scanInput.click();
 };
 /* Mouse/trackpad users (desktop, iPad) get card click-to-open; the
    Android UI opens cards from its touch engine only. Touch devices
    keep the original tap/swipe behaviour untouched. */
 {
  let tx=0,ty=0,tt=0;
  document.addEventListener('touchstart',e=>{const t=e.touches[0];tx=t.clientX;ty=t.clientY;tt=Date.now()},{passive:true});
  document.addEventListener('click',e=>{
   const card=e.target.closest&&e.target.closest('.note');
   if(!card||!card.dataset.id||e.target.closest('button')||view==='trash')return;
   /* Ignore the click that follows a swipe or a long-press. */
   if(tt&&(Date.now()-tt>520||Math.abs(e.clientX-tx)>12||Math.abs(e.clientY-ty)>12))return;
   if(!$('editorModal').classList.contains('on'))openEditor(card.dataset.id);
  });
 }
 /* Install + honest web limits card in Settings (Arabic/English). */
 function webCard(){
  const view=document.getElementById('view-settings');if(!view)return;
  let card=document.getElementById('nfWebCard');
  if(!card){card=document.createElement('div');card.className='card';card.id='nfWebCard';
   const first=view.querySelector('.group-title');view.insertBefore(card,first||null)}
  const standalone=window.matchMedia('(display-mode: standalone)').matches||navigator.standalone===true;
  card.innerHTML=ar()
   ?'<h4>📱 NoteFlow على الآيفون</h4><p class="muted" style="line-height:2">'+
     (standalone?'أنت تستخدم النسخة المثبتة على الشاشة الرئيسية ✓ بنفس حساب Google وبياناتك ومزامنتك.':'لإضافتها كتطبيق على شاشتك الرئيسية: اضغط زر المشاركة في Safari ثم «إضافة إلى الشاشة الرئيسية». ستعمل بنفس حساب Google وبياناتك ومزامنتك.')+
     '<br>• الشراء وإضافة ملصقات واتساب من تطبيق أندرويد، وPremium يظهر هنا تلقائياً.<br>• التنبيهات تظهر عند فتح التطبيق هنا؛ للتنبيه والهاتف مغلق استخدم أندرويد.<br>• مسح المستند يعمل هنا بالكاميرا أو الصورة ويقرأ على جهازك.</p>'
   :'<h4>📱 NoteFlow on iPhone</h4><p class="muted" style="line-height:2">'+
     (standalone?'You are using the installed Home Screen version ✓ with the same Google account, data and sync.':'To add it as an app: tap Share in Safari, then “Add to Home Screen”. It uses the same Google account, data and sync.')+
     '<br>• Purchase and WhatsApp sticker packs are done in the Android app; Premium appears here automatically.<br>• Reminders appear while this app is open; for alerts with the phone closed, use Android.<br>• Document scanning works here from camera or photo, read on your device.</p>';
 }
 const _applyLang=applyLang;applyLang=function(){_applyLang();webCard()};
 webCard();
 /* Service worker: app shell only, never API/account data. */
 if('serviceWorker' in navigator){
  window.addEventListener('load',()=>{navigator.serviceWorker.register('sw.js').catch(()=>{})});
 }
})();
</script>
`;
/* Replace only the LAST </body>: the PDF export template inside the
   app script contains its own </body></html> string. */
{
  const at = html.lastIndexOf('</body>');
  if (at < 0) { console.error('BUILD FAILED, pattern missing: web patch injection'); process.exit(1); }
  html = html.slice(0, at) + webPatch + html.slice(at);
}

fs.writeFileSync(path.join(out, 'index.html'), html);

/* Copy identity assets unchanged: logo, distinctive fonts, sticker
   packs (viewable on web), OCR language data (served same-origin). */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}
fs.copyFileSync(path.join(assets, 'logo.jpg'), path.join(out, 'logo.jpg'));
copyDir(path.join(assets, 'fonts'), path.join(out, 'fonts'));
copyDir(path.join(assets, 'stickers'), path.join(out, 'stickers'));
copyDir(path.join(assets, 'tessdata'), path.join(out, 'tessdata'));
console.log('Web edition built into public/app from ' + assets);
