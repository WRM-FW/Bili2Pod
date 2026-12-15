// 存储清理与删源级联（2026-12-12 用户新策略，覆盖旧「未满 30 天绝不删」）：
//
// - 每源保留候选关联 = keep_limit + 10 缓冲（keep_limit 默认 10、null=全部不修剪），
//   超出关联删除；无任何源引用的 episode/audio 为孤儿，删 R2/KV + DB 行。
//   被其他源共享（任一源保留范围内）的 episode/audio 保留。
// - 音频满 30 天（expires_at 到期）删除副本，元数据保留、播放降级 proxy。
// - R2 总用量 > 9GB 时按 fetched_at 最旧优先删除副本（可未满 30 天），
//   删到 ≤8.5GB 为止留缓冲；单次清理上限 MAX_CLEANUP_PER_RUN 集。
// - 删源级联：仅属于该源的 episode/audio 一并删除，共享集保留。

import {
  deleteKvChunks,
  R2_CAPACITY_LIMIT,
  R2_CLEANUP_TARGET,
} from "./download.ts";
import type { Env } from "./types.ts";
import { candidateCapForKeep, isExpired, nowSeconds, sourceEpisodeOrderBy } from "./util.ts";

export const KEEP_EPISODES_PER_SOURCE = 20;
export const MAX_CLEANUP_PER_RUN = 500;

export interface AudioObjectRow {
  id: string;
  episode_id: string;
  r2_key: string | null;
  size: number | null;
  storage: string;
  cached: number;
  fetched_at: number | null;
  expires_at: number | null;
}

export interface CleanupReport {
  expired: number;
  capacityEvicted: number;
  prunedAssociations: number;
  watchlaterMultiPartUnlinked: number;
  orphanEpisodes: number;
  orphanAudio: number;
  freedBytes: number;
  r2UsedBytes: number;
}

// ---- 纯逻辑（单测覆盖） ----

/**
 * 容量淘汰计划：rows 须已按 fetched_at 最旧优先排序；
 * 从最旧开始删，直到用量 ≤ target 或达到上限。返回要删的行。
 */
export function planCapacityEviction<T extends { size: number | null }>(
  rowsOldestFirst: T[],
  usedBytes: number,
  targetBytes: number,
  maxDelete: number = MAX_CLEANUP_PER_RUN,
): T[] {
  const plan: T[] = [];
  let used = usedBytes;
  for (const row of rowsOldestFirst) {
    if (used <= targetBytes || plan.length >= maxDelete) break;
    plan.push(row);
    used -= row.size ?? 0;
  }
  return plan;
}

/**
 * 修剪计划：perSourceEpisodeIds 为每源按最新优先排序的 episode id 列表；
 * 每源保留前 keep 个，任一源保留范围内的 id 都保留，
 * 其余（所有源都超出范围）为可删孤儿候选。
 */
export function episodesToPrune(
  perSourceEpisodeIds: string[][],
  keep: number = KEEP_EPISODES_PER_SOURCE,
): { keepIds: Set<string>; pruneIds: string[] } {
  const keepIds = new Set<string>();
  const all = new Set<string>();
  for (const ids of perSourceEpisodeIds) {
    ids.forEach((id, i) => {
      all.add(id);
      if (i < keep) keepIds.add(id);
    });
  }
  return { keepIds, pruneIds: [...all].filter((id) => !keepIds.has(id)) };
}

// ---- DB / 对象存储操作 ----

export async function r2UsedBytes(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(size), 0) AS total FROM audio WHERE status = 'ready' AND cached = 1 AND storage = 'r2'",
  ).first<{ total: number }>();
  return row?.total ?? 0;
}

/** 删除音频对象本体（R2 对象 / KV 分块），返回释放字节数（仅计 cached 副本）。 */
async function deleteAudioObjects(
  env: Env,
  rows: AudioObjectRow[],
): Promise<number> {
  let freed = 0;
  const r2Keys: string[] = [];
  for (const row of rows) {
    if (!row.cached) continue;
    if (row.storage === "r2" && row.r2_key) {
      r2Keys.push(row.r2_key);
      freed += row.size ?? 0;
    } else if (row.storage === "kv" && row.size) {
      await deleteKvChunks(env, row.id, row.size);
      freed += row.size;
    }
  }
  if (env.AUDIO) {
    // R2 delete 支持批量 key（上限 1000）
    for (let i = 0; i < r2Keys.length; i += 1000) {
      await env.AUDIO.delete(r2Keys.slice(i, i + 1000));
    }
  }
  return freed;
}

const AUDIO_COLS =
  "id, episode_id, r2_key, size, storage, cached, fetched_at, expires_at";

/** 删副本但保留元数据：audio 置 cached=0、storage='proxy'，播放降级 proxy。 */
async function evictAudioCopies(
  env: Env,
  rows: AudioObjectRow[],
): Promise<number> {
  if (!rows.length) return 0;
  const freed = await deleteAudioObjects(env, rows);
  for (let i = 0; i < rows.length; i += 50) {
    await env.DB.batch(
      rows
        .slice(i, i + 50)
        .map((r) =>
          env.DB.prepare(
            "UPDATE audio SET cached = 0, storage = 'proxy', r2_key = NULL WHERE id = ?",
          ).bind(r.id),
        ),
    );
  }
  return freed;
}

/**
 * 容量淘汰：R2 用量超过 target 时按 fetched_at 最旧优先删副本，
 * 删到 ≤ target 或单次上限。excludeEpisodeId 保护正在写入的集不被误删。
 */
export async function evictOldestForCapacity(
  env: Env,
  targetBytes: number = R2_CLEANUP_TARGET,
  excludeEpisodeId?: string,
): Promise<{ evicted: number; freedBytes: number; r2UsedBytes: number }> {
  const used = await r2UsedBytes(env);
  if (used <= targetBytes) return { evicted: 0, freedBytes: 0, r2UsedBytes: used };
  const { results } = await env.DB.prepare(
    `SELECT ${AUDIO_COLS} FROM audio
     WHERE status = 'ready' AND cached = 1 AND storage = 'r2'
       AND (? IS NULL OR episode_id != ?)
     ORDER BY COALESCE(fetched_at, 0) ASC, id ASC
     LIMIT ?`,
  )
    .bind(excludeEpisodeId ?? null, excludeEpisodeId ?? null, MAX_CLEANUP_PER_RUN)
    .all<AudioObjectRow>();
  const plan = planCapacityEviction(results, used, targetBytes);
  const freedBytes = await evictAudioCopies(env, plan);
  return {
    evicted: plan.length,
    freedBytes,
    r2UsedBytes: await r2UsedBytes(env),
  };
}

/** 孤儿清理：无任何 source_episodes 引用的 episode/audio 全删（对象 + DB 行）。 */
export async function cleanupOrphans(
  env: Env,
): Promise<{ orphanEpisodes: number; orphanAudio: number; freedBytes: number }> {
  const { results: audioRows } = await env.DB.prepare(
    `SELECT ${AUDIO_COLS} FROM audio
     WHERE episode_id NOT IN (SELECT episode_id FROM source_episodes)`,
  ).all<AudioObjectRow>();
  const freedBytes = await deleteAudioObjects(env, audioRows);
  const epCount = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM episodes WHERE id NOT IN (SELECT episode_id FROM source_episodes)",
  ).first<{ n: number }>();
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM audio WHERE episode_id NOT IN (SELECT episode_id FROM source_episodes)",
    ),
    env.DB.prepare(
      "DELETE FROM episodes WHERE id NOT IN (SELECT episode_id FROM source_episodes)",
    ),
  ]);
  return {
    orphanEpisodes: epCount?.n ?? 0,
    orphanAudio: audioRows.length,
    freedBytes,
  };
}

/**
 * 稍后再看多 P 清理：解除 watchlater 源与多 P 视频（同 bvid 多 cid）
 * episode 的关联；随后孤儿清理删独占 audio/episode，
 * 被其他源共享的保留。返回解除关联数。
 */
export async function unlinkWatchlaterMultiPart(env: Env): Promise<number> {
  const res = await env.DB.prepare(
    `DELETE FROM source_episodes
     WHERE source_id IN (SELECT id FROM sources WHERE type = 'watchlater')
       AND episode_id IN (
         SELECT e.id FROM episodes e
         WHERE (SELECT COUNT(DISTINCT cid) FROM episodes WHERE bvid = e.bvid) > 1
       )`,
  ).run();
  return res.meta.changes ?? 0;
}

/**
 * 每源修剪到候选上限（keep_limit + 10 缓冲，全部拉取不修剪；
 * 排序与 RSS 一致：UP 按发布时间，收藏夹/稍后再看按加入时间），
 * 随后孤儿清理。共享集只要在任一源保留范围内就保留。
 */
export async function pruneToLatestPerSource(
  env: Env,
  keepOverride?: number,
): Promise<{
  prunedAssociations: number;
  orphanEpisodes: number;
  orphanAudio: number;
  freedBytes: number;
}> {
  const { results: sources } = await env.DB.prepare(
    "SELECT id, type, keep_limit FROM sources",
  ).all<{ id: string; type: string; keep_limit: number | null }>();
  let prunedAssociations = 0;
  for (const source of sources) {
    // 每源候选上限 = keep_limit + 10 缓冲；全部拉取（null）不修剪
    const keep = keepOverride ?? candidateCapForKeep(source.keep_limit);
    if (!Number.isFinite(keep)) continue;
    const res = await env.DB.prepare(
      `DELETE FROM source_episodes
       WHERE source_id = ? AND episode_id NOT IN (
         SELECT se.episode_id FROM source_episodes se
         JOIN episodes e ON e.id = se.episode_id
         WHERE se.source_id = ?
         ORDER BY ${sourceEpisodeOrderBy(source.type)}
         LIMIT ?
       )`,
    )
      .bind(source.id, source.id, keep)
      .run();
    prunedAssociations += res.meta.changes ?? 0;
  }
  const orphans = await cleanupOrphans(env);
  return { prunedAssociations, ...orphans };
}

/**
 * 删源级联：删除源、RSS 缓存、关联；仅属于该源的 episode/audio
 * 一并删对象与 DB 行；被其他源共享的保留。
 */
export async function deleteSourceCascade(
  env: Env,
  sourceId: string,
): Promise<{ deletedEpisodes: number; freedBytes: number }> {
  const { results: exclusiveRows } = await env.DB.prepare(
    `SELECT episode_id FROM source_episodes
     WHERE source_id = ?
       AND episode_id NOT IN (
         SELECT episode_id FROM source_episodes WHERE source_id != ?
       )`,
  )
    .bind(sourceId, sourceId)
    .all<{ episode_id: string }>();
  const exclusiveIds = exclusiveRows.map((r) => r.episode_id);
  const audioRows: AudioObjectRow[] = [];
  for (let i = 0; i < exclusiveIds.length; i += 50) {
    const chunk = exclusiveIds.slice(i, i + 50);
    const { results } = await env.DB.prepare(
      `SELECT ${AUDIO_COLS} FROM audio WHERE episode_id IN (${chunk.map(() => "?").join(",")})`,
    )
      .bind(...chunk)
      .all<AudioObjectRow>();
    audioRows.push(...results);
  }
  const freedBytes = await deleteAudioObjects(env, audioRows);
  // 顺序关键（外键）：audio.episode_id 与 source_episodes.episode_id 都引用
  // episodes，source_episodes/rss_cache 引用 sources。独占集 ID 已物化，
  // 必须先删 audio 与关联行，再删 episodes，最后删 rss_cache 与源本身；
  // 若先删 episodes，关联行仍引用会触发 FOREIGN KEY constraint failed。
  const stmts = [];
  for (let i = 0; i < exclusiveIds.length; i += 50) {
    const chunk = exclusiveIds.slice(i, i + 50);
    const marks = chunk.map(() => "?").join(",");
    stmts.push(
      env.DB.prepare(`DELETE FROM audio WHERE episode_id IN (${marks})`).bind(...chunk),
    );
  }
  stmts.push(
    env.DB.prepare("DELETE FROM source_episodes WHERE source_id = ?").bind(sourceId),
  );
  for (let i = 0; i < exclusiveIds.length; i += 50) {
    const chunk = exclusiveIds.slice(i, i + 50);
    const marks = chunk.map(() => "?").join(",");
    stmts.push(
      env.DB.prepare(`DELETE FROM episodes WHERE id IN (${marks})`).bind(...chunk),
    );
  }
  // 聚合关联：先失效含该源的聚合缓存，再删关联行（外键引用 sources）
  stmts.push(
    env.DB.prepare(
      `DELETE FROM aggregate_rss_cache
       WHERE aggregate_id IN (
         SELECT aggregate_id FROM aggregate_sources WHERE source_id = ?
       )`,
    ).bind(sourceId),
    env.DB.prepare("DELETE FROM aggregate_sources WHERE source_id = ?").bind(sourceId),
    env.DB.prepare("DELETE FROM rss_cache WHERE source_id = ?").bind(sourceId),
    env.DB.prepare("DELETE FROM sources WHERE id = ?").bind(sourceId),
  );
  await env.DB.batch(stmts);
  return { deletedEpisodes: exclusiveIds.length, freedBytes };
}

/**
 * 每日清理（Cron）：按每源 keep_limit 修剪候选 + 孤儿清理 -> 30 天到期删副本
 * -> R2 > 9GB 时最旧优先删到 ≤8.5GB。返回完整报告。
 */
export async function cleanupStorage(env: Env): Promise<CleanupReport> {
  const watchlaterMultiPartUnlinked = await unlinkWatchlaterMultiPart(env);
  const prune = await pruneToLatestPerSource(env);

  const now = nowSeconds();
  const { results: expiredRows } = await env.DB.prepare(
    `SELECT ${AUDIO_COLS} FROM audio
     WHERE cached = 1 AND expires_at IS NOT NULL AND expires_at <= ?
     ORDER BY expires_at ASC LIMIT ?`,
  )
    .bind(now, MAX_CLEANUP_PER_RUN)
    .all<AudioObjectRow>();
  const expired = expiredRows.filter((r) => isExpired(r.expires_at, now));
  const expiredFreed = await evictAudioCopies(env, expired);

  let capacityEvicted = 0;
  let capacityFreed = 0;
  if ((await r2UsedBytes(env)) > R2_CAPACITY_LIMIT) {
    const r = await evictOldestForCapacity(env, R2_CLEANUP_TARGET);
    capacityEvicted = r.evicted;
    capacityFreed = r.freedBytes;
  }

  // 修剪/孤儿可能改变聚合集集合，失效全部聚合缓存（下次请求现生成）
  try {
    await env.DB.prepare("DELETE FROM aggregate_rss_cache").run();
  } catch {
    // 聚合表未迁移时忽略
  }

  return {
    expired: expired.length,
    capacityEvicted,
    prunedAssociations: prune.prunedAssociations,
    watchlaterMultiPartUnlinked,
    orphanEpisodes: prune.orphanEpisodes,
    orphanAudio: prune.orphanAudio,
    freedBytes: prune.freedBytes + expiredFreed + capacityFreed,
    r2UsedBytes: await r2UsedBytes(env),
  };
}

/** 兼容旧调用（Cron/Workflow）：返回本次清理集数。 */
export async function cleanupExpired(env: Env): Promise<number> {
  const r = await cleanupStorage(env);
  return r.expired + r.capacityEvicted + r.orphanEpisodes;
}
