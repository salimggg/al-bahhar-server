# خادم سباق البحار — الربط بقاعدة البيانات

قاعدة منفصلة تماماً عن NoteFlow والبحار والقرآن. لا أسرار في الكود.

## خطوات الربط (مرة واحدة، من لوحات سالم)
1. Neon: مشروع جديد باسم `boat-race` → انسخ رابط الاتصال (DATABASE_URL) — يُلصق في Render فقط، لا في المحادثة.
2. Render: خدمة ويب جديدة من مجلد `boat-race-server` (Node، أمر التشغيل `npm start`)، وأضف متغير بيئة `DATABASE_URL` من الخطوة 1.
3. عند أول تشغيل ينشئ الخادم الجداول تلقائياً من `schema.sql` (players, race_results, rooms, room_players, purchases).
4. ضع رابط خدمة Render في `API_BASE` داخل `boat-race/assets/index.html` ثم أعد بناء APK (`boat-race/build.sh`).

## API
- `GET /health`
- `POST /api/players/sync` — حفظ اللاعب والتقدم والعملات والقوارب وأفضل الأوقات
- `GET /api/leaderboard`
- `POST /api/rooms` + `POST /api/rooms/:code/join`

## محلياً للتجربة
`node server.js` بدون DATABASE_URL يستخدم `local-db.json`.

## دخول Google ولوحة المدير وبحث السباق (2.1)
- متغيرات Render فقط: `DATABASE_URL`, `ADMIN_EMAIL` (بريد المدير), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, واختياري `PUBLIC_BASE_URL` و`GOOGLE_REDIRECT_URI`.
- في Google Cloud Console: OAuth client نوع Web application، وAuthorized redirect URI هو `https://<render-service>/api/auth/google/callback`.
- اللاعب يضغط «الدخول بحساب Google» فيختار Gmail من هاتفه، ثم يعود للعبة عبر `boatrace://auth` دون كتابة كلمة سر Gmail داخل اللعبة.
- لوحة المدير تظهر فقط إذا كان البريد الموثق هو `ADMIN_EMAIL` أو دور الحساب admin، وكل `/api/admin/*` يتحقق من جلسة المدير في الخادم.
- بحث السباق: `POST /api/matchmaking/find` يطابق حسب المرحلة والمستوى ثم تبدأ اللعبة السباق مباشرة دون غرفة انتظار.

## أونلاين حقيقي فقط (2.4)
- «ابحث عن سباق» يطابق لاعباً حقيقياً متصلاً الآن فقط — لا كمبيوتر ولا أشباح في الأونلاين.
- إن لم يوجد لاعب، يبقى البحث شغالاً مع زر إلغاء وعدد المتصلين حتى يتصل لاعب.
- `POST /api/matchmaking/find` + `GET /api/matchmaking/status?pid=` + `POST /api/matchmaking/cancel`
- تقدم الخصم الحقيقي: `POST /api/matchmaking/progress` (اسم/قارب/مسافة، بداية متزامنة، ضد قفزات الغش)
- الغرفة بالرمز: المضيف ينتظر، وعند دخول الصديق يبدأ السباق معاً. `GET /api/online` لعدد المتصلين.
- اسم المستخدم محجوز لصاحبه وحده (`/api/username/claim|check|delete`)؛ تغييره أو حذفه أو حذف الحساب يحرّره لغيره.
- المدير يوقف/يرفع إيقاف أي إيميل من لوحة التحكم (`/api/admin/accounts/suspend`)؛ الموقوف لا يدخل ولا يلعب أونلاين.
- ماء ورذاذ واضحان مع حركة القارب، وسرعة المدير دائماً الأسرع (+140%، تيربو ×2).
