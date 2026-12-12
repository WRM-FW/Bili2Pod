-- Bili2Pod 初始 Schema
-- 时间戳统一为 Unix 秒。音频保留策略：expires_at = fetched_at + 30 天，
-- 未满 30 天绝不删除（清理逻辑在 src/sync.ts）。

CREATE TABLE IF NOT EXISTS sources (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL CHECK (type IN ('up', 'fav', 'watchlater')),
  external_id   TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  cover         TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_sync_at  INTEGER,
  last_error    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_type_external
  ON sources (type, external_id);

CREATE TABLE IF NOT EXISTS episodes (
  id          TEXT PRIMARY KEY,
  bvid        TEXT NOT NULL,
  cid         INTEGER NOT NULL,
  aid         INTEGER,
  title       TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL DEFAULT '',
  pubdate     INTEGER NOT NULL DEFAULT 0,
  duration    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  UNIQUE (bvid, cid)
);
CREATE INDEX IF NOT EXISTS idx_episodes_pubdate ON episodes (pubdate DESC);

-- status: pending / downloading / ready / failed / expired
CREATE TABLE IF NOT EXISTS audio (
  id         TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL UNIQUE REFERENCES episodes (id),
  r2_key     TEXT,
  size       INTEGER,
  mime       TEXT,
  codec      TEXT,
  bitrate    INTEGER,
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'downloading', 'ready', 'failed', 'expired')),
  fetched_at INTEGER,
  expires_at INTEGER,
  error      TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  storage    TEXT NOT NULL DEFAULT 'proxy'
             CHECK (storage IN ('proxy', 'kv', 'r2')),
  cached     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audio_status ON audio (status);
CREATE INDEX IF NOT EXISTS idx_audio_expires ON audio (expires_at);

-- 只增不删：源中移除视频不删除关联，已收录节目不因同步丢失
CREATE TABLE IF NOT EXISTS source_episodes (
  source_id  TEXT NOT NULL REFERENCES sources (id),
  episode_id TEXT NOT NULL REFERENCES episodes (id),
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (source_id, episode_id)
);
CREATE INDEX IF NOT EXISTS idx_source_episodes_episode
  ON source_episodes (episode_id);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          TEXT PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL DEFAULT 'running',
  detail      TEXT
);

-- key/value：B 站 Cookie（AES-GCM 加密后存 bili_cookie_enc）、buvid、WBI 密钥缓存等
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
