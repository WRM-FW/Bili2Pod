// 同步编排：Cron/手动触发 -> Workflow（一源一步拉列表，一期一步下载）。
//
// 免费档约束驱动设计：CPU 10ms/step、外部子请求 50/step、steps 3000/天。
// 不变量：
// - 只增不删：源中移除/接口失败绝不删除已收录节目；
// - 一源失败不影响其他源，错误记 sources.last_error；
// - 下载失败重试上限 3 次（audio.attempts），之后保留 failed 待人工/下轮；
// - 存储清理见 cleanup.ts：每源候选 keep_limit+2、孤儿全删、30 天到期删副本、
//   R2 > 9GB 最旧优先淘汰（含未满 30 天）删到 ≤8.5GB。

import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { BiliClient } from "./bili.ts";
import { cleanupExpired } from "./cleanup.ts";
import { prepareAudio } from "./download.ts";
import { invalidateAggregatesForSource, publicOrigin, regenerateRss } from "./rss.ts";
import { getSetting, loadBiliCookie } from "./store.ts";
import type {
  BiliVideoItem,
  Env,
  EpisodeRow,
  SourceRow,
  SyncParams,
} from "./types.ts";
import { cachePriorityForSourceType, candidateCapForKeep, nowSeconds, randomId } from "./util.ts";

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
  // 视频拉取数 = 候选上限（每视频至少 1 集）；全部拉取则分页拉完
  const maxVideos = candidateCapForKeep(source.keep_limit);
  switch (source.type) {
    case "up":
      return bili.upVideos(source.external_id, maxVideos);
    case "fav":
      return bili.favoriteVideos(source.external_id, maxVideos);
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
  // 候选上限：keep_limit + 2 缓冲；全部拉取（null）不限
  const episodeCap = candidateCapForKeep(source.keep_limit);
  let candidates = 0;

  for (const item of items) {
    if (!item.bvid || candidates >= episodeCap) continue;
    const existing = await env.DB.prepare(
      "SELECT id FROM episodes WHERE bvid = ? LIMIT 1",
    )
      .bind(item.bvid)
      .first<{ id: string }>();

    if (!existing) {
      if (expanded >= 20) continue; // 本轮展开配额用完，下轮继续
      expanded++;
      const detail = await bili.videoPages(item.bvid);
      // 稍后再看多 P 整条跳过（不建 episode 不下载不进 RSS）
      if (source.type === "watchlater" && detail.pages.length > 1) continue;
      const pages = detail.pages.length
        ? detail.pages
        : [{ cid: 0, page: 1, part: "", duration: item.duration }];
      for (const page of pages) {
        if (!page.cid || candidates >= episodeCap) continue;
        candidates++;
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
        const linked = await linkEpisode(
          env, source.id, ep.id, source.type === "up" ? now : now - (candidates - 1),
          source.type !== "up",
        );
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
      // 稍后再看多 P 整条跳过（已知多 cid 即多 P）
      if (source.type === "watchlater" && results.length > 1) continue;
      for (const ep of results) {
        if (candidates >= episodeCap) break;
        candidates++;
        const linked = await linkEpisode(
          env, source.id, ep.id, source.type === "up" ? now : now - (candidates - 1),
          source.type !== "up",
        );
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
  addedAt: number,
  refreshOrder = false,
): Promise<boolean> {
  const res = await env.DB.prepare(
    refreshOrder
      ? `INSERT INTO source_episodes (source_id, episode_id, added_at) VALUES (?, ?, ?)
         ON CONFLICT(source_id, episode_id) DO UPDATE SET added_at = excluded.added_at`
      : "INSERT OR IGNORE INTO source_episodes (source_id, episode_id, added_at) VALUES (?, ?, ?)",
  )
    .bind(sourceId, episodeId, addedAt)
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
  if (row.status === "ready" || row.status === "skipped") return { ok: true };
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
          if (fresh) {
            await regenerateRss(env, fresh, origin);
            await invalidateAggregatesForSource(env, fresh.id);
          }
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
