-- سباق البحار — قاعدة بيانات منفصلة تماماً عن NoteFlow/البحار/القرآن
CREATE TABLE IF NOT EXISTS players (
  pid TEXT PRIMARY KEY,
  name TEXT DEFAULT '',
  coins INTEGER NOT NULL DEFAULT 500,
  gems INTEGER NOT NULL DEFAULT 0,
  wear JSONB NOT NULL DEFAULT '{}',
  owned JSONB NOT NULL DEFAULT '[0]',
  sel INTEGER NOT NULL DEFAULT 0,
  unlocked_stage INTEGER NOT NULL DEFAULT 1,
  stars JSONB NOT NULL DEFAULT '{}',
  best JSONB NOT NULL DEFAULT '{}',
  upgrades JSONB NOT NULL DEFAULT '{"engine":0,"turbo":0,"stab":0}',
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS race_results (
  id BIGSERIAL PRIMARY KEY,
  pid TEXT NOT NULL REFERENCES players(pid),
  stage INTEGER NOT NULL,
  time_seconds REAL NOT NULL,
  position INTEGER,
  ghost JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_results_stage_time ON race_results(stage, time_seconds);
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  host_pid TEXT NOT NULL,
  stage INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'waiting',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS room_players (
  code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  pid TEXT NOT NULL,
  name TEXT DEFAULT '',
  dist REAL NOT NULL DEFAULT 0,
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (code, pid)
);
CREATE TABLE IF NOT EXISTS purchases (
  id BIGSERIAL PRIMARY KEY,
  pid TEXT NOT NULL REFERENCES players(pid),
  product_id TEXT NOT NULL,
  coins INTEGER NOT NULL,
  play_token TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2 email accounts + rich leaderboard (idempotent migration)
CREATE TABLE IF NOT EXISTS accounts (
  email TEXT PRIMARY KEY,
  pid TEXT NOT NULL UNIQUE,
  name TEXT DEFAULT '',
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE players ADD COLUMN IF NOT EXISTS email TEXT DEFAULT '';
ALTER TABLE players ADD COLUMN IF NOT EXISTS xp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS wins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS races INTEGER NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS points INTEGER NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS boat INTEGER NOT NULL DEFAULT 0;

-- v2 anti-cheat: verified results, replay protection, suspicious review
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS nonce TEXT UNIQUE;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS avg_speed REAL;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS max_speed REAL;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS coins INTEGER DEFAULT 0;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS gates INTEGER DEFAULT 0;
ALTER TABLE race_results ADD COLUMN IF NOT EXISTS boat INTEGER DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'player';
CREATE TABLE IF NOT EXISTS suspicious_results (
  id BIGSERIAL PRIMARY KEY, pid TEXT, email TEXT, stage INTEGER, time_seconds REAL,
  reason TEXT, payload JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2.1 Google sign-in, sessions, announcement
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS google_sub TEXT UNIQUE;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'email';
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  pid TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS game_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2.4 unique usernames + admin suspension
CREATE TABLE IF NOT EXISTS usernames (
  username_key TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  pid TEXT NOT NULL,
  email TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS username TEXT DEFAULT '';
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS suspended_reason TEXT DEFAULT '';

-- v2.6 opponent chat reports (admin review; voice itself is live relay only)
CREATE TABLE IF NOT EXISTS chat_reports (
  id BIGSERIAL PRIMARY KEY, code TEXT, reporter_pid TEXT, reporter_name TEXT,
  reported_pid TEXT, reported_name TEXT, reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2.9 weekly online tournament (Mon-Sun Oman time), separate tables, players preserved
CREATE TABLE IF NOT EXISTS tournament_weeks (
  week_key TEXT PRIMARY KEY,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tournament_entries (
  week_key TEXT NOT NULL,
  pid TEXT NOT NULL,
  name TEXT DEFAULT '',
  email TEXT DEFAULT '',
  points INTEGER NOT NULL DEFAULT 0,
  races INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  best_time REAL,
  disqualified BOOLEAN NOT NULL DEFAULT FALSE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week_key, pid)
);
CREATE TABLE IF NOT EXISTS tournament_races (
  id BIGSERIAL PRIMARY KEY,
  week_key TEXT NOT NULL,
  code TEXT NOT NULL,
  pid TEXT NOT NULL,
  opponent_pid TEXT DEFAULT '',
  stage INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 2,
  time_seconds REAL,
  points INTEGER NOT NULL DEFAULT 0,
  counted BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (code, pid)
);
CREATE INDEX IF NOT EXISTS idx_tourn_races_week_pid ON tournament_races(week_key, pid);
CREATE TABLE IF NOT EXISTS tournament_prizes (
  id BIGSERIAL PRIMARY KEY,
  week_key TEXT NOT NULL,
  pid TEXT NOT NULL,
  name TEXT DEFAULT '',
  rank INTEGER NOT NULL,
  coins INTEGER NOT NULL,
  claimed BOOLEAN NOT NULL DEFAULT FALSE,
  claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (week_key, pid)
);

-- v3.0 auto prize delivery + champions names frozen 2h
ALTER TABLE tournament_weeks ADD COLUMN IF NOT EXISTS champions JSONB NOT NULL DEFAULT '[]';
ALTER TABLE tournament_weeks ADD COLUMN IF NOT EXISTS champions_until TIMESTAMPTZ;
ALTER TABLE tournament_prizes ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE tournament_prizes ADD COLUMN IF NOT EXISTS auto_delivered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tournament_prizes ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
ALTER TABLE tournament_prizes ADD COLUMN IF NOT EXISTS credited_at TIMESTAMPTZ;

-- v3.7 organized shop + alt-store PayPal purchases + VIP pass (additive only)
ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_until BIGINT NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS vip_claim_day TEXT NOT NULL DEFAULT '';
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS gems INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS amount_usd REAL;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT '';

-- v4.2 email verification code (additive only; existing accounts stay verified)
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_code_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_expires BIGINT NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verify_sent_at BIGINT NOT NULL DEFAULT 0;
