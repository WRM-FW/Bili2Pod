-- 聚合集数规则修正（2026-12-15）：默认全部，总数 = 各频道集数之和，
-- 取消默认 50 截断；已有聚合一律改为不限（episode_limit = NULL），
-- 并清聚合 RSS 缓存强制按新规则重生成。
UPDATE aggregates SET episode_limit = NULL;
DELETE FROM aggregate_rss_cache;
