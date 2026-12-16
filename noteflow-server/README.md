# NoteFlow Server
Users, notes, subscriptions and admin in ONE place.
- DB: Neon PostgreSQL — set DATABASE_URL to the full Neon connection string.
  Without it, local dev uses data/noteflow.db (SQLite) — never for production users.
- Google login: set GOOGLE_CLIENT_ID (Web client ID). Server verifies ID tokens with Google.
- Admin: ADMIN_EMAILS=your@email — that Google account gets the admin dashboard/API.
- Subscription: Google Play product `noteflow_premium_monthly`, $1.50/month.
  Purchase verification needs GOOGLE_PLAY_SERVICE_ACCOUNT_JSON; until set, premium
  is not activated by purchase (no fake activation). Admin can grant premium manually.
- Free plan: 50 notes (FREE_NOTE_LIMIT). Premium: unlimited.
Run: npm install && npm start   Test: npm test

## Deploy on Render (exact steps, no secrets in Git)
1. This server lives in folder `noteflow-server/` of GitHub repo
   `salimggg/al-bahhar-server` (a dedicated repo can replace it later;
   then Root Directory becomes empty). Render Dashboard -> New -> Web Service
   -> connect `salimggg/al-bahhar-server` -> Name: noteflow-server,
   Root Directory: noteflow-server, Runtime: Node,
   Build: `npm install --omit=dev --no-audit --no-fund`, Start: `npm start`,
   Health Check Path: `/api/health`, Instance: Free.
   (`render.yaml` in this folder documents the same settings for Blueprint use
   once it sits at a repo root.)
2. In Environment, set values (never commit them):
   - DATABASE_URL = full Neon connection string copied with "Copy snippet"
     (starts with postgresql:// and includes the password; paste only in Render).
   - GOOGLE_CLIENT_ID = Google OAuth *Web* client ID (later step; login stays
     disabled until set — health shows googleLogin:false).
   - JWT_SECRET = long random value (Blueprint generates one automatically).
   - ADMIN_EMAILS = admin Google email(s), comma-separated.
   - GOOGLE_PLAY_PACKAGE = com.salimgggg.noteflow
   - GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = later, for Play purchase verification.
   - FREE_NOTE_LIMIT = 50, PREMIUM_PRICE_USD = 1.5, NODE_VERSION = 22.
   Do NOT set PORT — Render provides it; the server reads process.env.PORT.
3. Create Web Service / Apply Blueprint and wait for "Live".
4. Verify: open https://noteflow-server.onrender.com/api/health and check
   ok:true, db:"postgresql", no dbWarning. If db:"sqlite", DATABASE_URL is
   missing/invalid — fix it in Environment and redeploy; sqlite data is
   temporary and must not hold real users.
Note: the free instance sleeps when idle; first request can take ~50s.

## Web / iPhone PWA edition (/app/)
- Served by this same server at `/app/` (root `/` links to it), so the
  web edition uses the identical accounts, notes, subscriptions and
  sync API as Android. No App Store / Apple cost: on iPhone open the
  link in Safari -> Share -> Add to Home Screen.
- The page is generated from the Android UI source so identity, fonts,
  RTL/LTR, themes, templates, shifts and diary stay identical:
  `node scripts/build-web.js` (reads `../noteflow-apk/assets`).
  Output in `public/app/`; because the GitHub connector pushes text
  only, run `node scripts/pack-web.js` to pack it into
  `web-assets.tar.gz.b64.partN`, which the server unpacks at boot
  when `public/app` is absent (Dockerfile also copies `public/`).
- Google sign-in reuses `/auth/google?return=web&state=...`, which
  returns a one-time code to this origin's `/app/` only (no caller URL
  is honoured; Android keeps the `noteflow://` deep link).
- Service worker caches only the static shell, never `/api/` or
  account data. Sign-out wipes local notes/session immediately.
- Web limits, stated in the app: purchase and WhatsApp sticker-pack
  adding happen in the Android app (Premium then shows here);
  reminders appear while the web app is open (no background alarm
  without Web Push); document scan is Premium and runs in-browser
  with the bundled Tesseract engine in `public/app/ocr/` plus
  `public/app/tessdata/` — the photo never leaves the device.
- Tests: `node test/smoke.js`, `node test/billing.js`, `node test/web.js`.
