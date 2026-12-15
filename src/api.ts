// 管理 API /api/*，ADMIN_TOKEN Bearer 鉴权。
// Cookie 只进不出：更新接口校验登录态后加密存 D1，状态接口只回是否有效/昵称。

import { BiliClient } from "./bili.ts";
import { cleanupStorage, deleteSourceCascade } from "./cleanup.ts";
import { handleIngest } from "./ingest.ts";
import {
  aggregateCoverUrl,
  invalidateAggregateRss,
  publicOrigin,
  regenerateRss,
} from "./rss.ts";
import {
  deleteGhToken,
  hasBiliCookie,
  hasGhToken,
  loadBiliCookie,
  loadGhToken,
  saveBiliCookie,
  saveGhToken,
} from "./store.ts";
import type { AggregateRow, Env, SourceRow, SourceType } from "./types.ts";
import { storageMode } from "./types.ts";
import {
  aggregateTokenSubject,
  deriveToken,
  nowSeconds,
  parseAggregateLimit,
  parseCoverUrl,
  parseFavInput,
  parseKeepLimit,
  parseUpInput,
  randomId,
  sourceEpisodeOrderBy,
  timingSafeEqual,
} from "./util.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export interface DispatchResult { dispatched: boolean; error?: string }

/** 触发 GitHub Actions bili2pod-sync（workflow_dispatch）。无 token 时明确返回未配置。 */
export async function dispatchGhSync(env: Env): Promise<DispatchResult> {
  const token = await loadGhToken(env);
  if (!token) return { dispatched: false, error: "未设置 GitHub Token，请在后台「GitHub Token」处填入（需 Actions 写权限），或到仓库 Actions 页手动运行 bili2pod-sync" };
  try {
    const res = await fetch(
      "https://api.github.com/repos/WRM-FW/Bili2Pod/actions/workflows/sync.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Bili2Pod",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main" }),
      },
    );
    if (res.status === 204) return { dispatched: true };
    const text = (await res.text()).slice(0, 200);
    return { dispatched: false, error: `GitHub dispatch 失败 HTTP ${res.status}: ${text}` };
  } catch (e) {
    return { dispatched: false, error: `GitHub dispatch 请求失败: ${(e as Error).message.slice(0, 200)}` };
  }
}

export function isAdmin(req: Request, env: Env): boolean {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return token.length > 0 && timingSafeEqual(token, env.ADMIN_TOKEN);
}

export interface SourceStats {
  episodeCount: number;
  readyCount: number;
  pendingCount: number;
  failedCount: number;
  skippedCount: number;
  storageBytes: number;
}

const EMPTY_STATS: SourceStats = {
  episodeCount: 0, readyCount: 0, pendingCount: 0, failedCount: 0, skippedCount: 0, storageBytes: 0,
};

/** 每源拉取数量与存储占用（共享集在各源分别计入该源占用）。 */
async function sourceStats(env: Env): Promise<Map<string, SourceStats>> {
  const { results } = await env.DB.prepare(
    `SELECT se.source_id AS source_id,
            COUNT(*) AS episode_count,
            SUM(CASE WHEN a.status = 'ready' AND a.cached = 1 THEN 1 ELSE 0 END) AS ready_count,
            SUM(CASE WHEN a.status IN ('pending', 'downloading') OR a.id IS NULL THEN 1 ELSE 0 END) AS pending_count,
            SUM(CASE WHEN a.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
            SUM(CASE WHEN a.status = 'skipped' THEN 1 ELSE 0 END) AS skipped_count,
            COALESCE(SUM(CASE WHEN a.status = 'ready' AND a.cached = 1 THEN a.size ELSE 0 END), 0) AS storage_bytes
     FROM source_episodes se
     LEFT JOIN audio a ON a.episode_id = se.episode_id
     GROUP BY se.source_id`,
  ).all<{
    source_id: string; episode_count: number; ready_count: number;
    pending_count: number; failed_count: number; skipped_count: number; storage_bytes: number;
  }>();
  return new Map(results.map((r) => [r.source_id, {
    episodeCount: r.episode_count ?? 0,
    readyCount: r.ready_count ?? 0,
    pendingCount: r.pending_count ?? 0,
    failedCount: r.failed_count ?? 0,
    skippedCount: r.skipped_count ?? 0,
    storageBytes: r.storage_bytes ?? 0,
  }]));
}

async function sourceView(
  env: Env, source: SourceRow, origin: string, stats?: SourceStats,
) {
  const token = await deriveToken(env.TOKEN_SECRET, source.id, source.token_version);
  return {
    ...source,
    rssUrl: `${origin}/rss/${source.id}/${token}.xml`,
    stats: stats ?? EMPTY_STATS,
  };
}


// ---- 聚合 RSS ----

async function aggregateView(env: Env, agg: AggregateRow, origin: string) {
  const token = await deriveToken(
    env.TOKEN_SECRET,
    aggregateTokenSubject(agg.id),
    agg.token_version,
  );
  const { results: chans } = await env.DB.prepare(
    `SELECT s.id, s.title, s.type, s.cover, s.enabled
     FROM aggregate_sources ags JOIN sources s ON s.id = ags.source_id
     WHERE ags.aggregate_id = ? ORDER BY ags.position ASC, s.created_at ASC`,
  ).bind(agg.id).all<{ id: string; title: string; type: string; cover: string; enabled: number }>();
  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS n
     FROM aggregate_sources ags
     JOIN source_episodes se ON se.source_id = ags.source_id
     JOIN episodes e ON e.id = se.episode_id
     JOIN audio a ON a.episode_id = e.id AND a.status = 'ready'
     WHERE ags.aggregate_id = ?`,
  ).bind(agg.id).first<{ n: number }>();
  return {
    ...agg,
    rssUrl: `${origin}/rss/${agg.id}/${token}.xml`,
    coverDisplayUrl: aggregateCoverUrl(agg, origin),
    sourceIds: chans.map((c) => c.id),
    channels: chans,
    readyEpisodeCount: agg.episode_limit === null ? (count?.n ?? 0) : Math.min(count?.n ?? 0, agg.episode_limit),
  };
}

/** 校验频道 id 列表：非空、去重保序、全部存在。 */
async function validateSourceIds(
  env: Env,
  input: unknown,
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: "请至少选择一个频道" };
  }
  if (input.length > 100) return { ok: false, error: "频道数量过多" };
  const ids: string[] = [];
  for (const v of input) {
    if (typeof v !== "string" || !v) return { ok: false, error: "频道 id 不合法" };
    if (!ids.includes(v)) ids.push(v);
  }
  const { results } = await env.DB.prepare(
    `SELECT id FROM sources WHERE id IN (${ids.map(() => "?").join(",")})`,
  ).bind(...ids).all<{ id: string }>();
  if (results.length !== ids.length) {
    return { ok: false, error: "包含不存在的订阅源" };
  }
  return { ok: true, ids };
}

async function replaceAggregateSources(env: Env, aggregateId: string, ids: string[]) {
  const stmts = [
    env.DB.prepare("DELETE FROM aggregate_sources WHERE aggregate_id = ?").bind(aggregateId),
    ...ids.map((sid, i) =>
      env.DB.prepare(
        "INSERT INTO aggregate_sources (aggregate_id, source_id, position) VALUES (?, ?, ?)",
      ).bind(aggregateId, sid, i),
    ),
  ];
  await env.DB.batch(stmts);
}

export async function handleApi(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (!isAdmin(req, env)) return json({ error: "未授权" }, 401);
  const origin = publicOrigin(env, url.origin);

  // GitHub Actions fetcher 回写接口（同 ADMIN_TOKEN 鉴权）
  const ingest = await handleIngest(req, env, url);
  if (ingest) return ingest;

  const path = url.pathname;
  const method = req.method;

  try {
    if (path === "/api/stats" && method === "GET") {
      const sources = await env.DB.prepare(
        `SELECT type, COUNT(*) AS n FROM sources GROUP BY type`,
      ).all<{ type: string; n: number }>();
      const episodes = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM episodes",
      ).first<{ n: number }>();
      const audio = await env.DB.prepare(
        `SELECT status, COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes
         FROM audio GROUP BY status`,
      ).all<{ status: string; n: number; bytes: number }>();
      const cached = await env.DB.prepare(
        `SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS n
         FROM audio WHERE cached = 1 AND status = 'ready'`,
      ).first<{ bytes: number; n: number }>();
      const kv = await env.DB.prepare(
        `SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS n
         FROM audio WHERE cached = 1 AND status = 'ready' AND storage = 'kv'`,
      ).first<{ bytes: number; n: number }>();
      const lastRun = await env.DB.prepare(
        "SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1",
      ).first();
      return json({
        storageMode: storageMode(env),
        sourcesByType: Object.fromEntries(
          sources.results.map((r) => [r.type, r.n]),
        ),
        episodeCount: episodes?.n ?? 0,
        audioByStatus: audio.results,
        cachedBytes: cached?.bytes ?? 0,
        cachedCount: cached?.n ?? 0,
        kvUsedBytes: kv?.bytes ?? 0,
        kvCachedCount: kv?.n ?? 0,
        kvCapacityBytes: 900 * 1024 * 1024,
        lastSyncRun: lastRun,
        cookieSet: await hasBiliCookie(env),
        ghTokenSet: await hasGhToken(env),
      });
    }

    if (path === "/api/sources" && method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM sources ORDER BY created_at ASC",
      ).all<SourceRow>();
      const stats = await sourceStats(env);
      const views = [];
      for (const s of results) {
        views.push(await sourceView(env, s, origin, stats.get(s.id)));
      }
      return json({ sources: views });
    }

    if (path === "/api/sources" && method === "POST") {
      const body = (await req.json()) as {
        type?: SourceType;
        input?: string;
        title?: string;
        keepLimit?: unknown;
      };
      const keep = parseKeepLimit(body.keepLimit);
      if (!keep.ok) return json({ error: keep.error }, 400);
      const type = body.type;
      if (type !== "up" && type !== "fav" && type !== "watchlater") {
        return json({ error: "type 必须是 up/fav/watchlater" }, 400);
      }
      let externalId = "";
      let title = body.title?.trim() ?? "";
      let cover = "";
      const cookie = await loadBiliCookie(env);
      const bili = new BiliClient(env, cookie);

      if (type === "up") {
        const uid = parseUpInput(body.input ?? "");
        if (!uid) return json({ error: "无法识别 UID，请输入 UID 或 UP 主主页 URL" }, 400);
        externalId = uid;
        try {
          const info = await bili.upInfo(uid);
          title = title || info.name;
          cover = info.face;
        } catch {
          // Workers 出口可能被 B 站 412 风控；添加源不依赖昵称拉取，
          // 同步成功后由视频列表补标题（或用户在后台改名）。
          title = title || `UP ${uid}`;
        }
      } else if (type === "fav") {
        const mediaId = parseFavInput(body.input ?? "");
        if (!mediaId) {
          return json({ error: "无法识别收藏夹：请拉取列表选择，或填收藏夹 URL / media_id（不是 UID）" }, 400);
        }
        externalId = mediaId;
        title = title || `收藏夹 ${externalId}`;
      } else {
        externalId = "watchlater";
        title = title || "稍后再看";
      }

      const id = randomId();
      try {
        await env.DB.prepare(
          `INSERT INTO sources (id, type, external_id, title, cover, enabled, token_version, keep_limit, created_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`,
        )
          .bind(id, type, externalId, title, cover, keep.value, nowSeconds())
          .run();
      } catch {
        return json({ error: "该订阅源已存在" }, 409);
      }
      const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
        .bind(id)
        .first<SourceRow>();
      // 所有 Action 由用户手动启动：加源不自动 dispatch，提示手动同步
      return json({
        source: await sourceView(env, source!, origin),
        sync: {
          dispatched: false,
          manual: true,
          message: "添加成功。同步不会自动启动，请手动点「同步」或「立即同步全部」拉取内容",
        },
      }, 201);
    }


    // ---- 聚合 RSS 管理 ----
    if (path === "/api/aggregates" && method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM aggregates ORDER BY created_at ASC",
      ).all<AggregateRow>();
      const views = [];
      for (const a of results) views.push(await aggregateView(env, a, origin));
      return json({ aggregates: views });
    }

    if (path === "/api/aggregates" && method === "POST") {
      const body = (await req.json()) as {
        title?: string; sourceIds?: unknown; episodeLimit?: unknown;
        coverUrl?: unknown; enabled?: boolean;
      };
      const title = body.title?.trim() ?? "";
      if (!title || title.length > 100) {
        return json({ error: "聚合名称必填且不超过 100 字" }, 400);
      }
      const chans = await validateSourceIds(env, body.sourceIds);
      if (!chans.ok) return json({ error: chans.error }, 400);
      const limit = parseAggregateLimit(body.episodeLimit);
      if (!limit.ok) return json({ error: limit.error }, 400);
      let coverUrl = "";
      if (body.coverUrl !== undefined) {
        const c = parseCoverUrl(body.coverUrl);
        if (!c.ok) return json({ error: c.error }, 400);
        coverUrl = c.value;
      }
      const id = randomId();
      const now = nowSeconds();
      await env.DB.prepare(
        `INSERT INTO aggregates
           (id, title, cover_url, enabled, token_version, episode_limit, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      ).bind(id, title, coverUrl, body.enabled === false ? 0 : 1, limit.value, now, now).run();
      await replaceAggregateSources(env, id, chans.ids);
      const agg = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
        .bind(id).first<AggregateRow>();
      return json({ aggregate: await aggregateView(env, agg!, origin) }, 201);
    }

    const aggMatch = /^\/api\/aggregates\/([A-Za-z0-9]+)(\/.*)?$/.exec(path);
    if (aggMatch) {
      const [, id, sub] = aggMatch;
      const agg = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
        .bind(id).first<AggregateRow>();
      if (!agg) return json({ error: "聚合 RSS 不存在" }, 404);

      if (!sub && method === "PATCH") {
        const body = (await req.json()) as {
          title?: string; sourceIds?: unknown; episodeLimit?: unknown;
          coverUrl?: unknown; enabled?: boolean;
        };
        const title = body.title === undefined ? agg.title : body.title.trim();
        if (!title || title.length > 100) {
          return json({ error: "聚合名称必填且不超过 100 字" }, 400);
        }
        const limit = body.episodeLimit === undefined
          ? { ok: true as const, value: agg.episode_limit }
          : parseAggregateLimit(body.episodeLimit);
        if (!limit.ok) return json({ error: limit.error }, 400);
        let chans: { ok: true; ids: string[] } | { ok: false; error: string } | null = null;
        if (body.sourceIds !== undefined) {
          chans = await validateSourceIds(env, body.sourceIds);
          if (!chans.ok) return json({ error: chans.error }, 400);
        }
        let coverUrl = agg.cover_url;
        let coverR2Key = agg.cover_r2_key;
        let coverMime = agg.cover_mime;
        if (body.coverUrl !== undefined) {
          const c = parseCoverUrl(body.coverUrl);
          if (!c.ok) return json({ error: c.error }, 400);
          coverUrl = c.value;
          // 填 URL 覆盖上传图（二选一，后写覆盖先写）
          if (c.value && coverR2Key && env.AUDIO) {
            await env.AUDIO.delete(coverR2Key).catch(() => undefined);
            coverR2Key = null;
            coverMime = null;
          }
        }
        await env.DB.prepare(
          `UPDATE aggregates SET title = ?, cover_url = ?, cover_r2_key = ?,
             cover_mime = ?, enabled = ?, episode_limit = ?, updated_at = ?
           WHERE id = ?`,
        ).bind(
          title, coverUrl, coverR2Key, coverMime,
          body.enabled === undefined ? agg.enabled : body.enabled ? 1 : 0,
          limit.value, nowSeconds(), id,
        ).run();
        if (chans && chans.ok) await replaceAggregateSources(env, id, chans.ids);
        await invalidateAggregateRss(env, id);
        const fresh = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
          .bind(id).first<AggregateRow>();
        return json({ aggregate: await aggregateView(env, fresh!, origin) });
      }

      if (!sub && method === "DELETE") {
        // 删聚合只删聚合本身与关联，源/节目/音频全保留；上传封面一并删
        if (agg.cover_r2_key && env.AUDIO) {
          await env.AUDIO.delete(agg.cover_r2_key).catch(() => undefined);
        }
        await env.DB.batch([
          env.DB.prepare("DELETE FROM aggregate_rss_cache WHERE aggregate_id = ?").bind(id),
          env.DB.prepare("DELETE FROM aggregate_sources WHERE aggregate_id = ?").bind(id),
          env.DB.prepare("DELETE FROM aggregates WHERE id = ?").bind(id),
        ]);
        return json({ ok: true });
      }

      if (sub === "/rotate-token" && method === "POST") {
        await env.DB.prepare(
          "UPDATE aggregates SET token_version = token_version + 1, updated_at = ? WHERE id = ?",
        ).bind(nowSeconds(), id).run();
        await invalidateAggregateRss(env, id);
        const fresh = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
          .bind(id).first<AggregateRow>();
        return json({ aggregate: await aggregateView(env, fresh!, origin) });
      }

      if (sub === "/cover" && method === "POST") {
        // 后台上传封面：原始图片字节存 R2（建议 1400×1400 JPG/PNG）
        if (!env.AUDIO) return json({ error: "未绑定 R2，无法上传封面，可改填图片 URL" }, 400);
        const mime = (req.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
        const extByMime: Record<string, string> = {
          "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
        };
        const ext = extByMime[mime];
        if (!ext) return json({ error: "封面只支持 JPG / PNG / WebP 图片" }, 400);
        const buf = await req.arrayBuffer();
        if (buf.byteLength === 0) return json({ error: "封面文件为空" }, 400);
        if (buf.byteLength > 5 * 1024 * 1024) {
          return json({ error: "封面图片不能超过 5MB" }, 400);
        }
        const now = nowSeconds();
        const key = `covers/aggregate-${id}-${now}.${ext}`;
        await env.AUDIO.put(key, buf, { httpMetadata: { contentType: mime } });
        if (agg.cover_r2_key && agg.cover_r2_key !== key) {
          await env.AUDIO.delete(agg.cover_r2_key).catch(() => undefined);
        }
        // 上传图覆盖 cover_url（二选一）
        await env.DB.prepare(
          `UPDATE aggregates SET cover_url = '', cover_r2_key = ?, cover_mime = ?,
             cover_updated_at = ?, updated_at = ? WHERE id = ?`,
        ).bind(key, mime, now, now, id).run();
        await invalidateAggregateRss(env, id);
        const fresh = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
          .bind(id).first<AggregateRow>();
        return json({ aggregate: await aggregateView(env, fresh!, origin) });
      }

      if (sub === "/cover" && method === "DELETE") {
        if (agg.cover_r2_key && env.AUDIO) {
          await env.AUDIO.delete(agg.cover_r2_key).catch(() => undefined);
        }
        await env.DB.prepare(
          `UPDATE aggregates SET cover_url = '', cover_r2_key = NULL, cover_mime = NULL,
             cover_updated_at = NULL, updated_at = ? WHERE id = ?`,
        ).bind(nowSeconds(), id).run();
        await invalidateAggregateRss(env, id);
        const fresh = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
          .bind(id).first<AggregateRow>();
        return json({ aggregate: await aggregateView(env, fresh!, origin) });
      }
    }

    const sourceMatch = /^\/api\/sources\/([A-Za-z0-9]+)(\/.*)?$/.exec(path);
    if (sourceMatch) {
      const [, id, sub] = sourceMatch;
      const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
        .bind(id)
        .first<SourceRow>();
      if (!source) return json({ error: "订阅源不存在" }, 404);

      if (!sub && method === "PATCH") {
        const body = (await req.json()) as {
          enabled?: boolean; title?: string; keepLimit?: unknown;
        };
        const keep = body.keepLimit === undefined
          ? { ok: true as const, value: source.keep_limit }
          : parseKeepLimit(body.keepLimit);
        if (!keep.ok) return json({ error: keep.error }, 400);
        await env.DB.prepare(
          "UPDATE sources SET enabled = ?, title = ?, keep_limit = ? WHERE id = ?",
        )
          .bind(
            body.enabled === undefined ? source.enabled : body.enabled ? 1 : 0,
            body.title?.trim() || source.title,
            keep.value,
            id,
          )
          .run();
        const fresh = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
          .bind(id)
          .first<SourceRow>();
        // 保留集数变化立即反映到 RSS；超范围候选由每日清理修剪，不自动触发同步
        if (fresh && fresh.keep_limit !== source.keep_limit) {
          await regenerateRss(env, fresh, origin);
        }
        const stats = await sourceStats(env);
        return json({ source: await sourceView(env, fresh!, origin, stats.get(id)) });
      }
      if (sub === "/episodes" && method === "GET") {
        const limit = Math.min(
          Math.max(Number(url.searchParams.get("limit") ?? 500) || 500, 1), 1000,
        );
        const { results } = await env.DB.prepare(
          `SELECT e.id, e.bvid, e.cid, e.title, e.cover, e.pubdate, e.duration,
                  se.added_at, a.id AS audio_id, a.status AS audio_status,
                  a.size, a.storage, a.cached, a.fetched_at, a.expires_at,
                  a.error AS audio_error
           FROM source_episodes se
           JOIN episodes e ON e.id = se.episode_id
           LEFT JOIN audio a ON a.episode_id = e.id
           WHERE se.source_id = ?
           ORDER BY ${sourceEpisodeOrderBy(source.type)}
           LIMIT ?`,
        ).bind(id, limit).all();
        const stats = await sourceStats(env);
        return json({ episodes: results, stats: stats.get(id) ?? EMPTY_STATS });
      }
      if (!sub && method === "DELETE") {
        // 级联删：仅属于该源的 episode/audio 一并删（R2/KV+DB），共享集保留
        const r = await deleteSourceCascade(env, id);
        return json({ ok: true, ...r });
      }
      if (sub === "/rotate-token" && method === "POST") {
        await env.DB.prepare(
          "UPDATE sources SET token_version = token_version + 1 WHERE id = ?",
        )
          .bind(id)
          .run();
        const fresh = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
          .bind(id)
          .first<SourceRow>();
        await regenerateRss(env, fresh!, origin);
        return json({ source: await sourceView(env, fresh!, origin) });
      }
      if (sub === "/sync" && method === "POST") {
        const sync = await dispatchGhSync(env);
        return sync.dispatched
          ? json({ ok: true, dispatched: true, message: "已触发 GitHub Actions 同步，约几分钟后刷新" })
          : json({ ok: false, dispatched: false, error: sync.error }, 409);
      }
    }

    if (path === "/api/cleanup" && method === "POST") {
      // 手动触发存储清理：按每源 keep_limit 修剪候选 + 孤儿 + 到期 + 容量淘汰
      return json({ ok: true, ...(await cleanupStorage(env)) });
    }

    if (path === "/api/sync" && method === "POST") {
      const sync = await dispatchGhSync(env);
      return sync.dispatched
        ? json({ ok: true, dispatched: true, message: "已触发 GitHub Actions 同步，约几分钟后刷新" })
        : json({ ok: false, dispatched: false, error: sync.error }, 409);
    }

    if (path === "/api/gh-token/status" && method === "GET") {
      return json({ set: await hasGhToken(env) });
    }
    if (path === "/api/gh-token" && method === "POST") {
      const body = (await req.json()) as { token?: string };
      const token = body.token?.trim() ?? "";
      if (token.length < 20) return json({ error: "GitHub Token 格式不对" }, 400);
      await saveGhToken(env, token);
      return json({ ok: true, set: true });
    }
    if (path === "/api/gh-token" && method === "DELETE") {
      await deleteGhToken(env);
      return json({ ok: true, set: false });
    }

    if (path === "/api/episodes" && method === "GET") {
      const sourceId = url.searchParams.get("sourceId");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
      const base = `SELECT e.*, a.id AS audio_id, a.status AS audio_status,
                     a.size, a.storage, a.cached, a.fetched_at, a.expires_at,
                     a.error AS audio_error
                   FROM episodes e LEFT JOIN audio a ON a.episode_id = e.id`;
      const stmt = sourceId
        ? env.DB.prepare(
            `${base} JOIN source_episodes se ON se.episode_id = e.id
             WHERE se.source_id = ? ORDER BY e.pubdate DESC LIMIT ?`,
          ).bind(sourceId, limit)
        : env.DB.prepare(`${base} ORDER BY e.pubdate DESC LIMIT ?`).bind(limit);
      const { results } = await stmt.all();
      return json({ episodes: results });
    }

    if (path === "/api/fav-folders" && method === "GET") {
      const cookie = await loadBiliCookie(env);
      if (!cookie) return json({ error: "未设置 B 站 Cookie" }, 400);
      const bili = new BiliClient(env, cookie);
      const login = await bili.checkLogin();
      if (!login.loggedIn || !login.mid) {
        return json(
          {
            error: login.inconclusive
              ? `校验被风控拦截，无法拉取收藏夹列表（${login.message ?? "未知"}）`
              : "Cookie 已失效，请更新",
            inconclusive: login.inconclusive,
            status: login.status,
            code: login.code,
          },
          400,
        );
      }
      const folders = await bili.favoriteFolders(login.mid);
      return json({ folders });
    }

    if (path === "/api/cookie" && method === "POST") {
      const body = (await req.json()) as { cookie?: string };
      const cookie = body.cookie?.trim();
      if (!cookie) return json({ error: "Cookie 为空" }, 400);
      const bili = new BiliClient(env, cookie);
      const login = await bili.checkLogin();
      if (!login.loggedIn && !login.inconclusive) {
        return json({ error: "Cookie 校验失败（未登录），未保存" }, 400);
      }
      await saveBiliCookie(env, cookie);
      if (login.inconclusive) {
        return json({
          ok: true,
          uname: null,
          inconclusive: true,
          status: login.status,
          code: login.code,
          warning: "校验被风控拦截，已保存待同步验证",
        });
      }
      return json({ ok: true, uname: login.uname });
    }

    if (path === "/api/cookie/status" && method === "GET") {
      const cookie = await loadBiliCookie(env);
      if (!cookie) {
        return json({ set: false, valid: false, inconclusive: false, uname: null });
      }
      const bili = new BiliClient(env, cookie);
      const login = await bili.checkLogin();
      return json({
        set: true,
        valid: login.loggedIn,
        inconclusive: login.inconclusive,
        uname: login.uname,
        status: login.status,
        code: login.code,
        ...(login.inconclusive
          ? { warning: "校验被风控拦截，已保存待同步验证" }
          : {}),
      });
    }

    if (path === "/api/sync-runs" && method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 20",
      ).all();
      return json({ runs: results });
    }

    return json({ error: "接口不存在" }, 404);
  } catch (e) {
    return json({ error: (e as Error).message.slice(0, 500) }, 500);
  }
}
