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
