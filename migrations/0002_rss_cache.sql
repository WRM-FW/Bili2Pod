-- RSS 预生成缓存改存 D1（零绑卡定版：不依赖 R2）。
-- origin/token_version 与当前请求不一致时视为失效并重新生成，
-- 保证换域名或轮换 token 后缓存自动修正。
CREATE TABLE IF NOT EXISTS rss_cache (
  source_id     TEXT PRIMARY KEY REFERENCES sources (id),
  origin        TEXT NOT NULL,
  token_version INTEGER NOT NULL,
  xml           TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
