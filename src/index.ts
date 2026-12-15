// Bili2Pod Worker 入口：管理 API、RSS、音频（KV 缓存/代理，R2 可选）、封面代理、Cron。
// 私人访问控制：RSS/音频/封面 URL 内嵌 HMAC token，撤销靠递增 token_version。

import { handleApi } from "./api.ts";
import {
  CDN_HEADERS,
  KV_CHUNK_SIZE,
  freshAudioStream,
} from "./download.ts";
import { getAggregateRss, getRss } from "./rss.ts";
import { cleanupExpired } from "./cleanup.ts";
import { SyncWorkflow } from "./sync.ts";
import type { AggregateRow, AudioRow, Env, EpisodeRow, SourceRow } from "./types.ts";
import { aggregateTokenSubject, deriveToken, parseRange, timingSafeEqual } from "./util.ts";

export { SyncWorkflow };

async function verifySourceToken(
  env: Env,
  sourceId: string,
  token: string,
): Promise<SourceRow | null> {
  const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
    .bind(sourceId)
    .first<SourceRow>();
  if (!source) return null;
  const expected = await deriveToken(
    env.TOKEN_SECRET,
    source.id,
    source.token_version,
  );
  return timingSafeEqual(token, expected) ? source : null;
}

async function verifyAggregateToken(
  env: Env,
  aggregateId: string,
  token: string,
): Promise<AggregateRow | null> {
  let agg: AggregateRow | null = null;
  try {
    agg = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
      .bind(aggregateId)
      .first<AggregateRow>();
  } catch {
    return null; // 聚合表未迁移
  }
  if (!agg) return null;
  const expected = await deriveToken(
    env.TOKEN_SECRET,
    aggregateTokenSubject(agg.id),
    agg.token_version,
  );
  return timingSafeEqual(token, expected) ? agg : null;
}

function audioHeaders(size: number): Headers {
  const h = new Headers();
  h.set("Content-Type", "audio/mp4");
  h.set("Accept-Ranges", "bytes");
  h.set("Content-Length", String(size));
  h.set("Cache-Control", "private, max-age=3600");
  return h;
}

async function serveAudio(
  req: Request,
  env: Env,
  owner: SourceRow | AggregateRow,
  audioId: string,
  isAggregate = false,
): Promise<Response> {
  // 聚合暂停时音频一并不可播（RSS 空频道）；恢复即回
  if (isAggregate && !(owner as AggregateRow).enabled) {
    return new Response("Not Found", { status: 404 });
  }
  const membership = isAggregate
    ? `EXISTS (
         SELECT 1 FROM aggregate_sources ags
         JOIN source_episodes se ON se.source_id = ags.source_id
         WHERE ags.aggregate_id = ? AND se.episode_id = e.id
       )`
    : `EXISTS (
         SELECT 1 FROM source_episodes se
         WHERE se.source_id = ? AND se.episode_id = e.id
       )`;
  const row = await env.DB.prepare(
    `SELECT a.*, e.bvid, e.cid, e.id AS ep_id
     FROM audio a
     JOIN episodes e ON e.id = a.episode_id
     WHERE a.id = ? AND a.status = 'ready' AND ${membership}`,
  )
    .bind(audioId, owner.id)
    .first<AudioRow & { bvid: string; cid: number; ep_id: string }>();
  if (!row || !row.size) return new Response("Not Found", { status: 404 });
  const size = row.size;

  // HEAD 由 Worker 自行应答（用 D1 存的大小），不向 CDN 发 HEAD（实测 567）
  if (req.method === "HEAD") {
    return new Response(null, { status: 200, headers: audioHeaders(size) });
  }

  const rangeHeader = req.headers.get("Range");
  const range = parseRange(rangeHeader, size);
  if (rangeHeader && !range) {
    const h = audioHeaders(size);
    h.set("Content-Range", `bytes */${size}`);
    h.delete("Content-Length");
    return new Response(null, { status: 416, headers: h });
  }

  // 1) R2 落盘副本（可选模式，零绑卡定版默认无此副本）
  if (row.cached && row.storage === "r2" && row.r2_key && env.AUDIO) {
    const obj = range
      ? await env.AUDIO.get(row.r2_key, {
          range: { offset: range.start, length: range.end - range.start + 1 },
        })
      : await env.AUDIO.get(row.r2_key);
    if (obj) {
      const h = audioHeaders(range ? range.end - range.start + 1 : size);
      if (range) {
        h.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        return new Response(obj.body, { status: 206, headers: h });
      }
      return new Response(obj.body, { status: 200, headers: h });
    }
    // R2 对象丢失则降级代理兜底
  }

  // 2) KV 分块缓存
  if (row.cached && row.storage === "kv" && env.CACHE_KV) {
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const firstChunk = Math.floor(start / KV_CHUNK_SIZE);
    const lastChunk = Math.floor(end / KV_CHUNK_SIZE);
    const kv = env.CACHE_KV;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // pull 逐块拉取，避免整期进内存
        const state = (this as unknown as { idx?: number });
        state.idx = state.idx ?? firstChunk;
        if (state.idx > lastChunk) {
          controller.close();
          return;
        }
        const idx = state.idx++;
        const buf = await kv.get(`audio:${audioId}:${idx}`, "arrayBuffer");
        if (!buf) {
          controller.error(new Error("KV 分块缺失"));
          return;
        }
        const chunkStart = idx * KV_CHUNK_SIZE;
        const sliceStart = Math.max(0, start - chunkStart);
        const sliceEnd = Math.min(buf.byteLength, end - chunkStart + 1);
        controller.enqueue(new Uint8Array(buf.slice(sliceStart, sliceEnd)));
      },
    });
    const h = audioHeaders(end - start + 1);
    if (range) {
      h.set("Content-Range", `bytes ${start}-${end}/${size}`);
      return new Response(stream, { status: 206, headers: h });
    }
    return new Response(stream, { status: 200, headers: h });
  }

  // 3) 代理兜底：实时取新鲜直链，转发客户端 Range（带 Referer），
  //    无 Range 时用 bytes=0- 避开 CDN 567，再改写为 200。
  const episode: EpisodeRow = {
    id: row.ep_id,
    bvid: row.bvid,
    cid: row.cid,
    aid: null,
    title: "",
    description: "",
    cover: "",
    pubdate: 0,
    duration: 0,
    created_at: 0,
  };
  const streamInfo = await freshAudioStream(env, episode);
  const urls = [streamInfo.baseUrl, ...streamInfo.backupUrls];
  let upstream: Response | null = null;
  for (const url of urls) {
    const res = await fetch(url, {
      headers: {
        ...CDN_HEADERS,
        Range: range ? `bytes=${range.start}-${range.end}` : "bytes=0-",
      },
    });
    if (res.status === 206 && res.body) {
      upstream = res;
      break;
    }
    await res.body?.cancel().catch(() => undefined);
  }
  if (!upstream) {
    return new Response("音频源暂时不可用", { status: 502 });
  }
  if (range) {
    const h = audioHeaders(range.end - range.start + 1);
    h.set(
      "Content-Range",
      upstream.headers.get("Content-Range") ??
        `bytes ${range.start}-${range.end}/${size}`,
    );
    return new Response(upstream.body, { status: 206, headers: h });
  }
  return new Response(upstream.body, { status: 200, headers: audioHeaders(size) });
}

async function serveCover(
  env: Env,
  source: SourceRow,
  episodeId: string,
): Promise<Response> {
  let coverUrl = source.cover;
  if (episodeId !== "channel") {
    const ep = await env.DB.prepare(
      `SELECT e.cover FROM episodes e
       JOIN source_episodes se ON se.episode_id = e.id AND se.source_id = ?
       WHERE e.id = ?`,
    )
      .bind(source.id, episodeId)
      .first<{ cover: string }>();
    coverUrl = ep?.cover ?? "";
  }
  if (!coverUrl) return new Response("Not Found", { status: 404 });
  if (coverUrl.startsWith("http://")) coverUrl = "https://" + coverUrl.slice(7);
  // B 站图床需 Referer；代理转发并允许边缘缓存
  const res = await fetch(coverUrl, {
    headers: { ...CDN_HEADERS },
    cf: { cacheTtl: 86400, cacheEverything: true },
  } as RequestInit);
  if (!res.ok || !res.body) return new Response("封面不可用", { status: 502 });
  const h = new Headers();
  h.set("Content-Type", res.headers.get("Content-Type") ?? "image/jpeg");
  h.set("Cache-Control", "private, max-age=86400");
  const len = res.headers.get("Content-Length");
  if (len) h.set("Content-Length", len);
  return new Response(res.body, { status: 200, headers: h });
}

async function serveImg(req: Request, url: URL): Promise<Response> {
  const target = url.searchParams.get("u") ?? "";
  let parsed: URL;
  try { parsed = new URL(target); } catch { return new Response("Bad Request", { status: 400 }); }
  // 防 SSRF：仅 https + hdslb.com 及其子域
  if (parsed.protocol !== "https:" ||
      !(parsed.hostname === "hdslb.com" || parsed.hostname.endsWith(".hdslb.com"))) {
    return new Response("Forbidden", { status: 403 });
  }
  const res = await fetch(parsed.toString(), {
    method: req.method === "HEAD" ? "GET" : "GET",
    headers: { ...CDN_HEADERS, Referer: "https://www.bilibili.com/" },
    cf: { cacheTtl: 604800, cacheEverything: true },
  } as RequestInit);
  if (!res.ok || !res.body) return new Response("图片不可用", { status: 502 });
  const h = new Headers();
  h.set("Content-Type", res.headers.get("Content-Type") ?? "image/jpeg");
  h.set("Cache-Control", "public, max-age=604800, immutable");
  const len = res.headers.get("Content-Length");
  if (len) h.set("Content-Length", len);
  if (req.method === "HEAD") { await res.body.cancel().catch(() => undefined); return new Response(null, { status: 200, headers: h }); }
  return new Response(res.body, { status: 200, headers: h });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) return handleApi(req, env, url);

    if (path === "/img" && (req.method === "GET" || req.method === "HEAD")) {
      return serveImg(req, url);
    }

    const rssMatch = /^\/rss\/([A-Za-z0-9]+)\/([A-Za-z0-9_-]+)\.xml$/.exec(path);
    if (rssMatch && (req.method === "GET" || req.method === "HEAD")) {
      const source = await verifySourceToken(env, rssMatch[1], rssMatch[2]);
      const aggregate = source
        ? null
        : await verifyAggregateToken(env, rssMatch[1], rssMatch[2]);
      if (!source && !aggregate) return new Response("Not Found", { status: 404 });
      const xml = source
        ? await getRss(env, source, url.origin)
        : await getAggregateRss(env, aggregate!, url.origin);
      const h = new Headers({
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": "private, max-age=1800",
      });
      if (req.method === "HEAD") {
        h.set("Content-Length", String(new TextEncoder().encode(xml).length));
        return new Response(null, { status: 200, headers: h });
      }
      return new Response(xml, { status: 200, headers: h });
    }

    const audioMatch = /^\/a\/([A-Za-z0-9]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9]+)\.m4a$/.exec(path);
    if (audioMatch && (req.method === "GET" || req.method === "HEAD")) {
      const source = await verifySourceToken(env, audioMatch[1], audioMatch[2]);
      if (source) return serveAudio(req, env, source, audioMatch[3]);
      const aggregate = await verifyAggregateToken(env, audioMatch[1], audioMatch[2]);
      if (!aggregate) return new Response("Not Found", { status: 404 });
      return serveAudio(req, env, aggregate, audioMatch[3], true);
    }

    // 聚合自定义封面（后台上传存 R2）：公开图片，Apple 直取
    const aggCoverMatch = /^\/aggregate-cover\/([A-Za-z0-9]+)$/.exec(path);
    if (aggCoverMatch && (req.method === "GET" || req.method === "HEAD")) {
      let agg: AggregateRow | null = null;
      try {
        agg = await env.DB.prepare("SELECT * FROM aggregates WHERE id = ?")
          .bind(aggCoverMatch[1])
          .first<AggregateRow>();
      } catch { /* 聚合表未迁移 */ }
      if (!agg?.cover_r2_key || !env.AUDIO) {
        return new Response("Not Found", { status: 404 });
      }
      const obj = await env.AUDIO.get(agg.cover_r2_key);
      if (!obj) return new Response("Not Found", { status: 404 });
      const h = new Headers();
      h.set("Content-Type", agg.cover_mime || obj.httpMetadata?.contentType || "image/jpeg");
      h.set("Cache-Control", "public, max-age=86400");
      if (obj.size) h.set("Content-Length", String(obj.size));
      if (req.method === "HEAD") {
        await obj.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 200, headers: h });
      }
      return new Response(obj.body, { status: 200, headers: h });
    }

    const coverMatch = /^\/cover\/([A-Za-z0-9]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9]+)\.jpg$/.exec(path);
    if (coverMatch && req.method === "GET") {
      const source = await verifySourceToken(env, coverMatch[1], coverMatch[2]);
      if (!source) return new Response("Not Found", { status: 404 });
      return serveCover(env, source, coverMatch[3]);
    }

    // 其余路径交静态资源（管理后台）。部署通道可能把静态资源
    // Content-Type 丢成 application/octet-stream，导致浏览器下载
    // index 而非渲染；按扩展名重写 MIME。
    const assetRes = await env.ASSETS.fetch(req);
    const mimeByExt: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".png": "image/png",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
      ".json": "application/json; charset=utf-8",
    };
    const ext = path === "/" ? ".html" : path.slice(path.lastIndexOf(".")).toLowerCase();
    const mime = mimeByExt[ext];
    if (!mime) return assetRes;
    const h = new Headers(assetRes.headers);
    h.set("Content-Type", mime);
    h.delete("Content-Disposition");
    return new Response(assetRes.body, { status: assetRes.status, headers: h });
  },

  // Cron（UTC 00:00 = 日本 09:00）只做存储清理（修剪/孤儿/到期/容量，见 cleanup.ts）；同步由 GitHub
  // Actions 执行（Workers 出口被 B 站 412，派发同步只会写 last_error）。
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(cleanupExpired(env));
  },
} satisfies ExportedHandler<Env>;
