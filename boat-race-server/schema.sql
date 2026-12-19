-- سباق البحار — قاعدة بيانات منفصلة تماماً عن NoteFlow/البحار/القرآن
CREATE TABLE IF NOT EXISTS players (
  pid TEXT PRIMARY KEY,
  name TEXT DEFAULT '',
  coins INTEGER NOT NULL DEFAULT 500,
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
