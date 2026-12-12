// 同步编排：Cron/手动触发 -> Workflow（一源一步拉列表，一期一步下载）。
//
// 免费档约束驱动设计：CPU 10ms/step、外部子请求 50/step、steps 3000/天。
// 不变量：
// - 只增不删：源中移除/接口失败绝不删除已收录节目；
// - 一源失败不影响其他源，错误记 sources.last_error；
// - 下载失败重试上限 3 次（audio.attempts），之后保留 failed 待人工/下轮；
// - 过期清理只删超过 30 天的缓存副本，元数据与 RSS 条目永久保留，
//   清理后播放自动降级 proxy 兜底。

import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { BiliClient } from "./bili.ts";
import { deleteKvChunks, prepareAudio } from "./download.ts";
import { publicOrigin, regenerateRss } from "./rss.ts";
import { getSetting, loadBiliCookie } from "./store.ts";
import type {
  BiliVideoItem,
  Env,
  EpisodeRow,
  SourceRow,
  SyncParams,
} from "./types.ts";
import { cachePriorityForSourceType, isExpired, nowSeconds, randomId } from "./util.ts";

const MAX_DOWNLOADS_PER_RUN = 100;
const MAX_ATTEMPTS = 3;

export async function dispatchSync(
  env: Env,
  params: SyncParams,
): Promise<string> {
  const instance = await env.SYNC_WORKFLOW.create({ params });
  return instance.id;
}

async function fetchSourceItems(
  bili: BiliClient,
  source: SourceRow,
): Promise<BiliVideoItem[]> {
  switch (source.type) {
    case "up":
      return bili.upVideos(source.external_id);
    case "fav":
      return bili.favoriteVideos(source.external_id);
    case "watchlater":
      return bili.watchLater();
  }
}

/**
 * 同步单个源：拉列表 -> 展开分 P -> upsert episodes/source_episodes
 * -> 为新节目建 pending audio。返回待下载 audio id 列表。
 * 分 P 展开需逐视频 view 调用，为守子请求上限，只对新视频展开，
 * 且单源单次最多展开 20 个新视频，其余下轮继续（列表只增不删保证不漏）。
 */
export async function syncSource(
  env: Env,
  source: SourceRow,
): Promise<{ found: number; added: number; pendingAudioIds: string[] }> {
  const cookie = await loadBiliCookie(env);
  if ((source.type === "fav" || source.type === "watchlater") && !cookie) {
    throw new Error("未设置 B 站 Cookie，无法同步收藏夹/稍后再看");
  }
  const bili = new BiliClient(env, cookie);
  const items = await fetchSourceItems(bili, source);
  const now = nowSeconds();
  let added = 0;
  let expanded = 0;

  for (const item of items) {
    if (!item.bvid) continue;
    const existing = await env.DB.prepare(
      "SELECT id FROM episodes WHERE bvid = ? LIMIT 1",
    )
      .bind(item.bvid)
      .first<{ id: string }>();

    if (!existing) {
      if (expanded >= 20) continue; // 本轮展开配额用完，下轮继续
      expanded++;
      const detail = await bili.videoPages(item.bvid);
      const pages = detail.pages.length
        ? detail.pages
        : [{ cid: 0, page: 1, part: "", duration: item.duration }];
      for (const page of pages) {
        if (!page.cid) continue;
        const episodeId = randomId();
        const title =
          pages.length > 1 && page.part
            ? `${item.title || detail.title} - ${page.part}`
            : item.title || detail.title;
        await env.DB.prepare(
          `INSERT OR IGNORE INTO episodes
             (id, bvid, cid, aid, title, description, cover, pubdate, duration, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            episodeId, item.bvid, page.cid, item.aid ?? detail.aid, title,
            item.description || detail.desc, item.cover || detail.pic,
            item.pubdate || detail.pubdate,
            page.duration || item.duration, now,
          )
          .run();
        const ep = await env.DB.prepare(
          "SELECT id FROM episodes WHERE bvid = ? AND cid = ?",
        )
          .bind(item.bvid, page.cid)
          .first<{ id: string }>();
        if (!ep) continue;
        const linked = await linkEpisode(env, source.id, ep.id, now);
        if (linked) added++;
        await ensureAudioRow(env, ep.id);
      }
    } else {
      // 已收录：只补源关联（同一视频出现在多个源时共享音频）
      const { results } = await env.DB.prepare(
        "SELECT id FROM episodes WHERE bvid = ?",
      )
        .bind(item.bvid)
        .all<{ id: string }>();
      for (const ep of results) {
        const linked = await linkEpisode(env, source.id, ep.id, now);
        if (linked) added++;
        await ensureAudioRow(env, ep.id);
      }
    }
  }

  await env.DB.prepare(
    "UPDATE sources SET last_sync_at = ?, last_error = NULL WHERE id = ?",
  )
    .bind(now, source.id)
    .run();

  const pending = await pendingAudioIds(env, source.id);
  return { found: items.length, added, pendingAudioIds: pending };
}

async function linkEpisode(
  env: Env,
  sourceId: string,
  episodeId: string,
  now: number,
): Promise<boolean> {
  const res = await env.DB.prepare(
    "INSERT OR IGNORE INTO source_episodes (source_id, episode_id, added_at) VALUES (?, ?, ?)",
  )
    .bind(sourceId, episodeId, now)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

async function ensureAudioRow(env: Env, episodeId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO audio (id, episode_id, status) VALUES (?, ?, 'pending')",
  )
    .bind(randomId(), episodeId)
    .run();
}

async function pendingAudioIds(env: Env, sourceId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.id FROM audio a
     JOIN source_episodes se ON se.episode_id = a.episode_id
     WHERE se.source_id = ? AND a.attempts < ?
       AND a.status IN ('pending', 'failed')
     ORDER BY a.attempts ASC, se.added_at ASC
     LIMIT ?`,
  )
    .bind(sourceId, MAX_ATTEMPTS, MAX_DOWNLOADS_PER_RUN)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** 下载一期（Workflow 一步）。失败记 error+attempts，不抛错中断整轮。 */
export async function downloadOne(
  env: Env,
  audioId: string,
): Promise<{ ok: boolean; error?: string }> {
  const row = await env.DB.prepare(
    `SELECT a.id AS audio_id, a.status, a.attempts, e.*
     FROM audio a JOIN episodes e ON e.id = a.episode_id WHERE a.id = ?`,
  )
    .bind(audioId)
    .first<EpisodeRow & { audio_id: string; status: string; attempts: number }>();
  if (!row) return { ok: false, error: "audio 记录不存在" };
  if (row.status === "ready") return { ok: true };
  await env.DB.prepare(
    "UPDATE audio SET status = 'downloading', attempts = attempts + 1 WHERE id = ?",
  )
    .bind(audioId)
    .run();
  try {
    await prepareAudio(env, row, audioId);
    return { ok: true };
  } catch (e) {
    const message = (e as Error).message.slice(0, 500);
    await env.DB.prepare(
      "UPDATE audio SET status = 'failed', error = ? WHERE id = ?",
    )
      .bind(message, audioId)
      .run();
    return { ok: false, error: message };
  }
}

/**
 * 过期清理：只删 fetched_at 超过 30 天的缓存副本（KV 分块/R2 对象），
 * audio 置 cached=0、storage='proxy'，节目元数据与 RSS 条目保留，
 * 播放降级 proxy 兜底。未满 30 天绝不触碰。
 */
export async function cleanupExpired(env: Env): Promise<number> {
  const now = nowSeconds();
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key, size, storage, expires_at FROM audio
     WHERE cached = 1 AND expires_at IS NOT NULL AND expires_at <= ?
     LIMIT 100`,
  )
    .bind(now)
    .all<{
      id: string;
      r2_key: string | null;
      size: number | null;
      storage: string;
      expires_at: number;
    }>();
  let cleaned = 0;
  for (const row of results) {
    if (!isExpired(row.expires_at, now)) continue; // 双重校验
    if (row.storage === "r2" && row.r2_key && env.AUDIO) {
      await env.AUDIO.delete(row.r2_key);
    } else if (row.storage === "kv" && row.size) {
      await deleteKvChunks(env, row.id, row.size);
    }
    await env.DB.prepare(
      "UPDATE audio SET cached = 0, storage = 'proxy', r2_key = NULL WHERE id = ?",
    )
      .bind(row.id)
      .run();
    cleaned++;
  }
  return cleaned;
}

export class SyncWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
  async run(
    event: Readonly<WorkflowEvent<SyncParams>>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const env = this.env;
    const params = event.payload;
    const runId = randomId();

    const sources = await step.do("list-sources", async () => {
      await env.DB.prepare(
        "INSERT INTO sync_runs (id, started_at, status, detail) VALUES (?, ?, 'running', ?)",
      )
        .bind(runId, nowSeconds(), JSON.stringify(params))
        .run();
      const query = params.sourceId
        ? env.DB.prepare("SELECT * FROM sources WHERE id = ?").bind(params.sourceId)
        : env.DB.prepare("SELECT * FROM sources WHERE enabled = 1");
      const { results } = await query.all<SourceRow>();
      // KV 空间有限：收藏夹/稍后再看先同步先入下载队列，优先占缓存
      return results.sort(
        (a, b) =>
          cachePriorityForSourceType(a.type) -
          cachePriorityForSourceType(b.type),
      );
    });

    const report: Array<Record<string, unknown>> = [];
    const downloadQueue = new Set<string>();

    for (const source of sources) {
      try {
        const result = await step.do(
          `sync-source-${source.id}`,
          { retries: { limit: 1, delay: "30 seconds", backoff: "exponential" } },
          async () => syncSource(env, source),
        );
        report.push({ source: source.id, ok: true, ...result, pendingAudioIds: undefined });
        for (const id of result.pendingAudioIds) downloadQueue.add(id);
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        report.push({ source: source.id, ok: false, error: message });
        await step.do(`mark-error-${source.id}`, async () => {
          await env.DB.prepare(
            "UPDATE sources SET last_error = ? WHERE id = ?",
          )
            .bind(message, source.id)
            .run();
        });
      }
    }

    let downloaded = 0;
    let failed = 0;
    for (const audioId of [...downloadQueue].slice(0, MAX_DOWNLOADS_PER_RUN)) {
      const result = await step.do(
        `download-${audioId}`,
        { retries: { limit: 1, delay: "20 seconds", backoff: "exponential" } },
        async () => downloadOne(env, audioId),
      );
      if (result.ok) downloaded++;
      else failed++;
    }

    const cleaned = await step.do("cleanup-expired", async () =>
      cleanupExpired(env),
    );

    await step.do("refresh-rss-and-report", async () => {
      const origin = publicOrigin(env, (await getSetting(env, "public_origin")) ?? "");
      if (origin) {
        for (const source of sources) {
          const fresh = await env.DB.prepare(
            "SELECT * FROM sources WHERE id = ?",
          )
            .bind(source.id)
            .first<SourceRow>();
          if (fresh) await regenerateRss(env, fresh, origin);
        }
      }
      await env.DB.prepare(
        "UPDATE sync_runs SET finished_at = ?, status = 'complete', detail = ? WHERE id = ?",
      )
        .bind(
          nowSeconds(),
          JSON.stringify({ sources: report, downloaded, failed, cleaned }),
          runId,
        )
        .run();
    });

    return { runId, downloaded, failed, cleaned };
  }
}
