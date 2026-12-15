-- 音频跳过状态（2026-12-15 用户定版）：体积 >100MB、需充电/付费的集
-- 无需落盘，status='skipped' + error 标注原因（如「体积超限」「充电/付费」），
-- 后续同步不再尝试。SQLite 改 CHECK 需重建表。
PRAGMA foreign_keys = OFF;
CREATE TABLE audio_new (
  id         TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL UNIQUE REFERENCES episodes (id),
  r2_key     TEXT,
  size       INTEGER,
  mime       TEXT,
  codec      TEXT,
  bitrate    INTEGER,
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'downloading', 'ready', 'failed', 'expired', 'skipped')),
  fetched_at INTEGER,
  expires_at INTEGER,
  error      TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  storage    TEXT NOT NULL DEFAULT 'proxy'
             CHECK (storage IN ('proxy', 'kv', 'r2')),
  cached     INTEGER NOT NULL DEFAULT 0
);
INSERT INTO audio_new SELECT * FROM audio;
DROP TABLE audio;
ALTER TABLE audio_new RENAME TO audio;
CREATE INDEX IF NOT EXISTS idx_audio_status ON audio (status);
CREATE INDEX IF NOT EXISTS idx_audio_expires ON audio (expires_at);
PRAGMA foreign_keys = ON;
