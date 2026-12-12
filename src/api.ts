// 管理 API /api/*，ADMIN_TOKEN Bearer 鉴权。
// Cookie 只进不出：更新接口校验登录态后加密存 D1，状态接口只回是否有效/昵称。

import { BiliClient } from "./bili.ts";
import { cleanupStorage, deleteSourceCascade } from "./cleanup.ts";
import { handleIngest } from "./ingest.ts";
import { publicOrigin, regenerateRss } from "./rss.ts";
import {
  deleteGhToken,
  hasBiliCookie,
  hasGhToken,
  loadBiliCookie,
  loadGhToken,
  saveBiliCookie,
  saveGhToken,
} from "./store.ts";
import type { Env, SourceRow, SourceType } from "./types.ts";
import { storageMode } from "./types.ts";
import { deriveToken, nowSeconds, parseUpInput, randomId, timingSafeEqual } from "./util.ts";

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

async function sourceView(env: Env, source: SourceRow, origin: string) {
  const token = await deriveToken(env.TOKEN_SECRET, source.id, source.token_version);
  return {
    ...source,
    rssUrl: `${origin}/rss/${source.id}/${token}.xml`,
  };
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
      const views = [];
      for (const s of results) views.push(await sourceView(env, s, origin));
      return json({ sources: views });
    }

    if (path === "/api/sources" && method === "POST") {
      const body = (await req.json()) as {
        type?: SourceType;
        input?: string;
        title?: string;
      };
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
        externalId = (body.input ?? "").trim();
        if (!/^\d+$/.test(externalId)) {
          return json({ error: "收藏夹 ID 必须是数字，可先在后台拉取收藏夹列表" }, 400);
        }
        title = title || `收藏夹 ${externalId}`;
      } else {
        externalId = "watchlater";
        title = title || "稍后再看";
      }

      const id = randomId();
      try {
        await env.DB.prepare(
          `INSERT INTO sources (id, type, external_id, title, cover, enabled, token_version, created_at)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
        )
          .bind(id, type, externalId, title, cover, nowSeconds())
          .run();
      } catch {
        return json({ error: "该订阅源已存在" }, 409);
      }
      const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
        .bind(id)
        .first<SourceRow>();
      const sync = await dispatchGhSync(env);
      return json({ source: await sourceView(env, source!, origin), sync }, 201);
    }

    const sourceMatch = /^\/api\/sources\/([A-Za-z0-9]+)(\/.*)?$/.exec(path);
    if (sourceMatch) {
      const [, id, sub] = sourceMatch;
      const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
        .bind(id)
        .first<SourceRow>();
      if (!source) return json({ error: "订阅源不存在" }, 404);

      if (!sub && method === "PATCH") {
        const body = (await req.json()) as { enabled?: boolean; title?: string };
        await env.DB.prepare(
          "UPDATE sources SET enabled = ?, title = ? WHERE id = ?",
        )
          .bind(
            body.enabled === undefined ? source.enabled : body.enabled ? 1 : 0,
            body.title?.trim() || source.title,
            id,
          )
          .run();
        const fresh = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
          .bind(id)
          .first<SourceRow>();
        return json({ source: await sourceView(env, fresh!, origin) });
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
      // 手动触发存储清理：修剪每源最新 20 集 + 孤儿 + 到期 + 容量淘汰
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
