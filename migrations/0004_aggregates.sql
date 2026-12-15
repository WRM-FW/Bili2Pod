-- 聚合型 RSS（2026-12-15）：多频道混合成一条 RSS，独立于 sources，
-- 不参与抓取/清理。episode_limit NULL = 全部，默认 50。
-- 封面：cover_url（https 图片 URL，MCP/后台可填）与 cover_r2_key
-- （后台上传存 R2）二选一，后写覆盖先写；都空用原版默认封面。

CREATE TABLE IF NOT EXISTS aggregates (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  cover_url        TEXT NOT NULL DEFAULT '',
  cover_r2_key     TEXT,
  cover_mime       TEXT,
  cover_updated_at INTEGER,
  enabled          INTEGER NOT NULL DEFAULT 1,
  token_version    INTEGER NOT NULL DEFAULT 1,
  episode_limit    INTEGER DEFAULT 50,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aggregate_sources (
  aggregate_id TEXT NOT NULL REFERENCES aggregates (id),
  source_id    TEXT NOT NULL REFERENCES sources (id),
  position     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (aggregate_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_aggregate_sources_source
  ON aggregate_sources (source_id);

CREATE TABLE IF NOT EXISTS aggregate_rss_cache (
  aggregate_id  TEXT PRIMARY KEY REFERENCES aggregates (id),
  origin        TEXT NOT NULL,
  token_version INTEGER NOT NULL,
  xml           TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
