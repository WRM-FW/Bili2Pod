-- 每源保留集数（2026-12-13 用户自指定）：keep_limit NULL = 全部拉取，
-- 正整数 N = RSS 保留最新 N 集（候选 N+10 缓冲）。默认 10。
-- 现有源迁移保持现状：稍后再看此前不限集数 -> NULL；UP/收藏夹此前 RSS 10 集 -> 10。
ALTER TABLE sources ADD COLUMN keep_limit INTEGER DEFAULT 10;
UPDATE sources SET keep_limit = NULL WHERE type = 'watchlater';
