// Ingest 接口：GitHub Actions fetcher 抓取后回写 D1/R2。
//
// 背景（2026-12-12 实测）：B 站对 Cloudflare Workers 出口 IP 全面 HTTP 412
//（带有效登录 Cookie 也拦），Worker 内同步不可用；抓取改由 GitHub Actions
// 定时运行 scripts/fetch.mjs，Worker 只负责存储、RSS 与播放。
//
// 鉴权：复用 ADMIN_TOKEN（api.ts isAdmin 校验后才进入本模块）。
// 不变量：add-only、去重、失败不清数据；音频落盘 status='ready' +
// cached=1 + storage='r2'（与既有播放/RSS 查询一致，schema 无 'stored' 枚举）；
// R2 容量：硬上限 9GB；新增会超限时先最旧优先淘汰副本（含未满 30 天）
// 删到 ≤8.5GB 再放行，仍超才 507 拒绝，避免新下载卡住。

import { evictOldestForCapacity, r2UsedBytes } from "./cleanup.ts";
import { R2_CAPACITY_LIMIT, R2_CLEANUP_TARGET } from "./download.ts";
import { invalidateAggregatesForSource, regenerateRss } from "./rss.ts";
import type { Env, SourceRow } from "./types.ts";
import { expiresAtFrom, nowSeconds, randomId } from "./util.ts";

/** 单集音频上限：>100MB 无需落盘（2026-12-15 用户定版），预检跳过标注。 */
export const MAX_AUDIO_BYTES = 100_000_000;
export const SKIP_REASON_OVERSIZE = "体积超限（>100MB）";
export const SKIP_REASON_PAID = "充电/付费内容";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// ---- 纯逻辑（单测覆盖） ----

export interface IngestEpisodeInput {
  bvid: string;
  cid: number;
  aid: number | null;
  title: string;
  description: string;
  cover: string;
  pubdate: number;
  duration: number;
  /** 列表位置（0=最新）；收藏夹/稍后再看据此刷新 added_at 排序 */
  position: number | null;
  /** fetcher 已识别的跳过原因（充电/付费）；落库 status='skipped' 不再尝试 */
  skipReason: string | null;
}

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;

export function validateEpisodeInput(
  raw: unknown,
): { ok: true; value: IngestEpisodeInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "条目不是对象" };
  const v = raw as Record<string, unknown>;
  const bvid = typeof v.bvid === "string" ? v.bvid.trim() : "";
  if (!BVID_RE.test(bvid)) return { ok: false, error: `bvid 非法: ${bvid.slice(0, 20)}` };
  const cid = Number(v.cid);
  if (!Number.isInteger(cid) || cid <= 0) return { ok: false, error: "cid 必须是正整数" };
  const str = (x: unknown, max: number) =>
    typeof x === "string" ? x.slice(0, max) : "";
  const num = (x: unknown) => {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    ok: true,
    value: {
      bvid,
      cid,
      aid: num(v.aid) || null,
      title: str(v.title, 500),
      description: str(v.description, 5000),
      cover: str(v.cover, 1000),
      pubdate: num(v.pubdate),
      duration: num(v.duration),
      position:
        Number.isInteger(Number(v.position)) && Number(v.position) >= 0
          ? Math.min(Number(v.position), 100000)
          : null,
      skipReason: v.skipReason === "paid" ? SKIP_REASON_PAID : null,
    },
  };
}

/**
 * 列表位置 -> added_at：必须以整轮同步固定的 orderBase 为基准，
 * 不能用每批 ingest 的 now——逐集下载耗时数分钟，后处理集的 now 更大，
 * 会把列表顺序冲反。orderBase 非法/过旧/未来时回退 now。
 */
export function orderAddedAt(
  orderBase: unknown,
  position: number,
  now: number,
): number {
  const base = Number(orderBase);
  const valid =
    Number.isInteger(base) && base > now - 7 * 86400 && base <= now + 300;
  return (valid ? base : now) - position;
}

/** 容量守卫：已用 + 新增 超过上限则拒绝（替换同集旧副本时旧大小先扣除）。 */
export function capacityAllows(
  usedBytes: number,
  incomingBytes: number,
  replaceBytes = 0,
  limit: number = R2_CAPACITY_LIMIT,
): boolean {
  return usedBytes - replaceBytes + incomingBytes <= limit;
}

export function audioR2Key(bvid: string, cid: number): string {
  return `audio/${bvid}-${cid}.m4a`;
}

/** 占位标题判定（保留供测试/兼容；report 现已用 fetcher 真实值直接覆盖）。 */
export function isPlaceholderTitle(title: string): boolean {
  return /^UP \d+$/.test(title) || /^收藏夹 \d+$/.test(title) || title === "";
}

export interface IngestReportSource {
  sourceId: string;
  ok: boolean;
  error?: string | null;
  title?: string;
  cover?: string;
  [key: string]: unknown;
}

export function validateReport(raw: unknown): {
  startedAt: number;
  finishedAt: number;
  trigger: string;
  sources: IngestReportSource[];
} | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const sources = Array.isArray(v.sources)
    ? v.sources.filter(
        (s): s is IngestReportSource =>
          !!s && typeof s === "object" &&
          typeof (s as Record<string, unknown>).sourceId === "string" &&
          typeof (s as Record<string, unknown>).ok === "boolean",
      )
    : [];
  const num = (x: unknown) => {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    startedAt: num(v.startedAt),
    finishedAt: num(v.finishedAt),
    trigger: typeof v.trigger === "string" ? v.trigger.slice(0, 50) : "actions",
    sources: sources.slice(0, 100),
  };
}

export interface AudioStatusInput {
  bvid: string;
  cid: number;
  status: "skipped" | "failed";
  error: string;
  size: number | null;
}

/** fetcher 回写下载结果：跳过（超限/付费）或失败原因落库，后台可见、不再盲重试。 */
export function validateAudioStatusInput(
  raw: unknown,
): { ok: true; value: AudioStatusInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "条目不是对象" };
  const v = raw as Record<string, unknown>;
  const bvid = typeof v.bvid === "string" ? v.bvid.trim() : "";
  if (!BVID_RE.test(bvid)) return { ok: false, error: "bvid 非法" };
  const cid = Number(v.cid);
  if (!Number.isInteger(cid) || cid <= 0) return { ok: false, error: "cid 必须是正整数" };
  if (v.status !== "skipped" && v.status !== "failed") {
    return { ok: false, error: "status 必须是 skipped 或 failed" };
  }
  const size = Number(v.size);
  return {
    ok: true,
    value: {
      bvid, cid, status: v.status,
      error: typeof v.error === "string" ? v.error.slice(0, 500) : "",
      size: Number.isInteger(size) && size > 0 ? size : null,
    },
  };
}

// ---- 接口实现 ----

/** GET /api/ingest/sources：启用源 + 按源已存节目清单 + R2 已用。 */
async function ingestSources(env: Env): Promise<Response> {
  const { results: sources } = await env.DB.prepare(
    "SELECT id, type, external_id, title, cover, keep_limit FROM sources WHERE enabled = 1 ORDER BY created_at ASC",
  ).all<Pick<SourceRow, "id" | "type" | "external_id" | "title" | "cover" | "keep_limit">>();

  const { results: eps } = await env.DB.prepare(
    `SELECT se.source_id, e.bvid, e.cid, a.status AS audio_status,
            a.cached, a.storage, a.attempts, a.error AS audio_error
     FROM source_episodes se
     JOIN episodes e ON e.id = se.episode_id
     LEFT JOIN audio a ON a.episode_id = e.id`,
  ).all<{
    source_id: string;
    bvid: string;
    cid: number;
    audio_status: string | null;
    cached: number | null;
    storage: string | null;
    attempts: number | null;
    audio_error: string | null;
  }>();

  const bySource = new Map<string, Array<Record<string, unknown>>>();
  const storedAudioKeys: string[] = [];
  for (const ep of eps) {
    const stored =
      ep.audio_status === "ready" && ep.cached === 1 && ep.storage === "r2";
    if (stored) storedAudioKeys.push(`${ep.bvid}:${ep.cid}`);
    const list = bySource.get(ep.source_id) ?? [];
    list.push({
      bvid: ep.bvid,
      cid: ep.cid,
      audioStatus: ep.audio_status ?? "pending",
      attempts: ep.attempts ?? 0,
      audioError: ep.audio_error ?? null,
      stored,
    });
    bySource.set(ep.source_id, list);
  }

  return json({
    sources: sources.map((s) => ({
      id: s.id,
      type: s.type,
      externalId: s.external_id,
      title: s.title,
      cover: s.cover,
      keepLimit: s.keep_limit,
      episodes: bySource.get(s.id) ?? [],
    })),
    storedAudioKeys: [...new Set(storedAudioKeys)],
    r2UsedBytes: await r2UsedBytes(env),
    r2CapacityLimitBytes: R2_CAPACITY_LIMIT,
  });
}

/** POST /api/ingest/episodes：批量 upsert 元数据并关联源（add-only）。 */
async function ingestEpisodes(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    sourceId?: string;
    episodes?: unknown[];
    orderBase?: unknown;
  } | null;
  if (!body?.sourceId || !Array.isArray(body.episodes)) {
    return json({ error: "需要 {sourceId, episodes[]}" }, 400);
  }
  if (body.episodes.length > 200) {
    return json({ error: "单批最多 200 集" }, 400);
  }
  const source = await env.DB.prepare("SELECT id, type FROM sources WHERE id = ?")
    .bind(body.sourceId)
    .first<{ id: string; type: string }>();
  if (!source) return json({ error: "订阅源不存在" }, 404);

  const now = nowSeconds();
  let created = 0;
  let existing = 0;
  let linked = 0;
  const results: Array<Record<string, unknown>> = [];
  const errors: string[] = [];

  for (const raw of body.episodes) {
    const check = validateEpisodeInput(raw);
    if (!check.ok) {
      errors.push(check.error);
      continue;
    }
    const ep = check.value;
    const before = await env.DB.prepare(
      "SELECT id FROM episodes WHERE bvid = ? AND cid = ?",
    )
      .bind(ep.bvid, ep.cid)
      .first<{ id: string }>();

    if (!before) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO episodes
           (id, bvid, cid, aid, title, description, cover, pubdate, duration, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          randomId(), ep.bvid, ep.cid, ep.aid, ep.title, ep.description,
          ep.cover, ep.pubdate, ep.duration, now,
        )
        .run();
    } else {
      // 已存在：只补空字段/更新非空元数据，绝不删改关联
      await env.DB.prepare(
        `UPDATE episodes SET
           aid = COALESCE(aid, ?),
           title = CASE WHEN ? != '' THEN ? ELSE title END,
           description = CASE WHEN ? != '' THEN ? ELSE description END,
           cover = CASE WHEN ? != '' THEN ? ELSE cover END,
           pubdate = CASE WHEN pubdate = 0 THEN ? ELSE pubdate END,
           duration = CASE WHEN duration = 0 THEN ? ELSE duration END
         WHERE bvid = ? AND cid = ?`,
      )
        .bind(
          ep.aid, ep.title, ep.title, ep.description, ep.description,
          ep.cover, ep.cover, ep.pubdate, ep.duration, ep.bvid, ep.cid,
        )
        .run();
    }

    const row = await env.DB.prepare(
      `SELECT e.id AS episode_id, a.id AS audio_id, a.status AS audio_status,
              a.cached, a.storage, a.attempts, a.error AS audio_error
       FROM episodes e LEFT JOIN audio a ON a.episode_id = e.id
       WHERE e.bvid = ? AND e.cid = ?`,
    )
      .bind(ep.bvid, ep.cid)
      .first<{
        episode_id: string;
        audio_id: string | null;
        audio_status: string | null;
        cached: number | null;
        storage: string | null;
        attempts: number | null;
        audio_error: string | null;
      }>();
    if (!row) {
      errors.push(`upsert 后查不到 ${ep.bvid}:${ep.cid}`);
      continue;
    }
    if (before) existing++;
    else created++;

    if (!row.audio_id) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO audio (id, episode_id, status) VALUES (?, ?, 'pending')",
      )
        .bind(randomId(), row.episode_id)
        .run();
    }
    // 充电/付费：标记跳过（已落盘的不动），后续同步不再尝试
    if (ep.skipReason && row.audio_status !== "ready") {
      await env.DB.prepare(
        `UPDATE audio SET status = 'skipped', error = ?, cached = 0, storage = 'proxy'
         WHERE episode_id = ? AND status != 'ready'`,
      ).bind(ep.skipReason, row.episode_id).run();
      row.audio_status = "skipped";
      row.audio_error = ep.skipReason;
    }
    // 收藏夹/稍后再看按列表位置刷新 added_at（orderBase-position，
    // orderBase 为整轮同步固定基准），使排序恒等于列表新→旧。
    const refreshOrder = source.type !== "up" && ep.position !== null;
    const addedAt = refreshOrder
      ? orderAddedAt(body.orderBase, ep.position as number, now)
      : now;
    const link = await env.DB.prepare(
      refreshOrder
        ? `INSERT INTO source_episodes (source_id, episode_id, added_at) VALUES (?, ?, ?)
           ON CONFLICT(source_id, episode_id) DO UPDATE SET added_at = excluded.added_at`
        : "INSERT OR IGNORE INTO source_episodes (source_id, episode_id, added_at) VALUES (?, ?, ?)",
    )
      .bind(body.sourceId, row.episode_id, addedAt)
      .run();
    if ((link.meta.changes ?? 0) > 0) linked++;

    results.push({
      bvid: ep.bvid,
      cid: ep.cid,
      episodeId: row.episode_id,
      created: !before,
      audioStatus: row.audio_status ?? "pending",
      attempts: row.attempts ?? 0,
      audioError: row.audio_error ?? null,
      stored:
        row.audio_status === "ready" && row.cached === 1 && row.storage === "r2",
    });
  }

  return json({ ok: true, created, existing, linked, results, errors });
}

/** POST /api/ingest/audio-status：回写跳过/失败（原因落库，不覆盖已落盘）。 */
async function ingestAudioStatus(req: Request, env: Env): Promise<Response> {
  const check = validateAudioStatusInput(await req.json().catch(() => null));
  if (!check.ok) return json({ error: check.error }, 400);
  const v = check.value;
  const row = await env.DB.prepare(
    `SELECT e.id AS episode_id, a.id AS audio_id, a.status
     FROM episodes e LEFT JOIN audio a ON a.episode_id = e.id
     WHERE e.bvid = ? AND e.cid = ?`,
  ).bind(v.bvid, v.cid).first<{
    episode_id: string; audio_id: string | null; status: string | null;
  }>();
  if (!row) return json({ error: "节目不存在" }, 404);
  if (row.status === "ready") return json({ ok: true, skipped: true, reason: "已落盘" });
  if (!row.audio_id) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO audio (id, episode_id, status) VALUES (?, ?, 'pending')",
    ).bind(randomId(), row.episode_id).run();
  }
  await env.DB.prepare(
    `UPDATE audio SET status = ?, error = ?,
       size = COALESCE(?, size), cached = 0, storage = 'proxy', r2_key = NULL,
       attempts = attempts + ?
     WHERE episode_id = ? AND status != 'ready'`,
  ).bind(v.status, v.error || null, v.size, v.status === "failed" ? 1 : 0, row.episode_id).run();
  return json({ ok: true, status: v.status });
}

/** PUT /api/ingest/audio/:bvid/:cid：流式转存 R2。 */
async function ingestAudio(
  req: Request,
  env: Env,
  bvid: string,
  cid: number,
): Promise<Response> {
  if (!env.AUDIO) return json({ error: "R2 未绑定" }, 503);
  const length = Number(req.headers.get("Content-Length"));
  if (!Number.isInteger(length) || length <= 0) {
    return json({ error: "必须带有效的 Content-Length" }, 411);
  }
  if (!req.body) return json({ error: "请求体为空" }, 400);

  const row = await env.DB.prepare(
    `SELECT e.id AS episode_id, a.id AS audio_id, a.status, a.cached,
            a.storage, a.size, a.r2_key
     FROM episodes e LEFT JOIN audio a ON a.episode_id = e.id
     WHERE e.bvid = ? AND e.cid = ?`,
  )
    .bind(bvid, cid)
    .first<{
      episode_id: string;
      audio_id: string | null;
      status: string | null;
      cached: number | null;
      storage: string | null;
      size: number | null;
      r2_key: string | null;
    }>();
  if (!row) {
    return json({ error: "节目不存在，请先 POST /api/ingest/episodes" }, 404);
  }

  if (length > MAX_AUDIO_BYTES) {
    // >100MB 无需落盘：标注跳过，fetcher 不应重试
    await req.body.cancel().catch(() => undefined);
    if (row.audio_id && row.status !== "ready") {
      await env.DB.prepare(
        `UPDATE audio SET status = 'skipped', error = ?, size = ?,
           cached = 0, storage = 'proxy' WHERE id = ?`,
      ).bind(SKIP_REASON_OVERSIZE, length, row.audio_id).run();
    }
    return json({ error: SKIP_REASON_OVERSIZE, skipped: true, size: length }, 413);
  }

  const key = audioR2Key(bvid, cid);
  const alreadyStored =
    row.status === "ready" && row.cached === 1 && row.storage === "r2";
  if (alreadyStored) {
    const head = await env.AUDIO.head(row.r2_key ?? key);
    if (head && head.size === row.size) {
      await req.body.cancel().catch(() => undefined);
      return json({ ok: true, skipped: true, reason: "已落盘", size: row.size });
    }
    // DB 标记已存但对象丢失/大小不符：允许重传覆盖
  }

  let used = await r2UsedBytes(env);
  const replaceBytes = alreadyStored ? (row.size ?? 0) : 0;
  if (!capacityAllows(used, length, replaceBytes)) {
    // 先淘汰最旧副本腾位（删到 ≤8.5GB 且足够容纳本集），不让新下载卡住
    const target = Math.min(
      R2_CLEANUP_TARGET,
      R2_CAPACITY_LIMIT - length + replaceBytes,
    );
    const evict = await evictOldestForCapacity(env, target, row.episode_id);
    used = evict.r2UsedBytes;
  }
  if (!capacityAllows(used, length, replaceBytes)) {
    await req.body.cancel().catch(() => undefined);
    return json(
      {
        error: "R2 容量保护：淘汰最旧副本后仍超 9GB 上限，暂停新增落盘",
        r2UsedBytes: used,
        r2CapacityLimitBytes: R2_CAPACITY_LIMIT,
        incomingBytes: length,
      },
      507,
    );
  }

  // FixedLengthStream 保证 R2 put 拿到已知长度；pipe 与 put 并发
  const { readable, writable } = new FixedLengthStream(length);
  const piping = req.body.pipeTo(writable);
  try {
    await env.AUDIO.put(key, readable, {
      httpMetadata: { contentType: "audio/mp4" },
      customMetadata: { bvid, cid: String(cid) },
    });
    await piping;
  } catch (e) {
    await piping.catch(() => undefined);
    if (!alreadyStored) await env.AUDIO.delete(key).catch(() => undefined);
    return json(
      { error: `R2 写入失败: ${(e as Error).message.slice(0, 300)}` },
      502,
    );
  }
  const head = await env.AUDIO.head(key);
  if (!head || head.size !== length) {
    if (!alreadyStored) await env.AUDIO.delete(key).catch(() => undefined);
    return json(
      { error: `R2 对象大小不符: ${head?.size ?? "缺失"} != ${length}` },
      502,
    );
  }

  const now = nowSeconds();
  const codec = (req.headers.get("X-Audio-Codec") ?? "").slice(0, 50) || null;
  const bitrateRaw = Number(req.headers.get("X-Audio-Bitrate"));
  const bitrate = Number.isInteger(bitrateRaw) && bitrateRaw > 0 ? bitrateRaw : null;
  if (row.audio_id) {
    await env.DB.prepare(
      `UPDATE audio SET status = 'ready', size = ?, mime = 'audio/mp4',
         codec = COALESCE(?, codec), bitrate = COALESCE(?, bitrate),
         storage = 'r2', cached = 1, r2_key = ?,
         fetched_at = CASE WHEN cached = 0 THEN ? ELSE COALESCE(fetched_at, ?) END,
         expires_at = CASE WHEN cached = 0 THEN ? ELSE COALESCE(expires_at, ?) END,
         error = NULL, attempts = attempts + 1
       WHERE id = ?`,
    )
      .bind(length, codec, bitrate, key, now, now, expiresAtFrom(now), expiresAtFrom(now), row.audio_id)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO audio
         (id, episode_id, r2_key, size, mime, codec, bitrate, status,
          fetched_at, expires_at, attempts, storage, cached)
       VALUES (?, ?, ?, ?, 'audio/mp4', ?, ?, 'ready', ?, ?, 1, 'r2', 1)`,
    )
      .bind(
        randomId(), row.episode_id, key, length, codec, bitrate,
        now, expiresAtFrom(now),
      )
      .run();
  }

  return json({
    ok: true,
    stored: true,
    size: length,
    fetchedAt: now,
    expiresAt: expiresAtFrom(now),
    r2UsedBytes: used - replaceBytes + length,
  });
}

/** POST /api/ingest/report：记 sync_runs、更新源状态、刷新 RSS 缓存。 */
async function ingestReport(
  req: Request,
  env: Env,
  origin: string,
): Promise<Response> {
  const report = validateReport(await req.json().catch(() => null));
  if (!report) return json({ error: "报告格式非法" }, 400);
  const now = nowSeconds();
  const finishedAt = report.finishedAt || now;
  const startedAt = report.startedAt || finishedAt;
  const allOk = report.sources.every((s) => s.ok);
  const runId = randomId();

  await env.DB.prepare(
    "INSERT INTO sync_runs (id, started_at, finished_at, status, detail) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(
      runId, startedAt, finishedAt, allOk ? "complete" : "partial",
      JSON.stringify({ trigger: report.trigger, via: "actions-ingest", sources: report.sources }),
    )
    .run();

  let updated = 0;
  let rssRefreshed = 0;
  for (const s of report.sources) {
    const source = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
      .bind(s.sourceId)
      .first<SourceRow>();
    if (!source) continue;
    const title =
      typeof s.title === "string" && s.title.trim()
        ? s.title.trim().slice(0, 200)
        : source.title;
    const cover =
      typeof s.cover === "string" && s.cover.trim()
        ? s.cover.trim().slice(0, 1000)
        : source.cover;
    await env.DB.prepare(
      "UPDATE sources SET last_sync_at = ?, last_error = ?, title = ?, cover = ? WHERE id = ?",
    )
      .bind(
        finishedAt,
        s.ok ? null : String(s.error ?? "同步失败").slice(0, 500),
        title, cover, s.sourceId,
      )
      .run();
    updated++;
    const fresh = await env.DB.prepare("SELECT * FROM sources WHERE id = ?")
      .bind(s.sourceId)
      .first<SourceRow>();
    if (fresh) {
      await regenerateRss(env, fresh, origin);
      await invalidateAggregatesForSource(env, fresh.id);
      rssRefreshed++;
    }
  }

  return json({ ok: true, runId, status: allOk ? "complete" : "partial", updated, rssRefreshed });
}

/** 路由分发；非 ingest 路径返回 null 交回 api.ts。调用前须已过 ADMIN_TOKEN 鉴权。 */
export async function handleIngest(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/ingest/")) return null;
  try {
    if (path === "/api/ingest/sources" && req.method === "GET") {
      return await ingestSources(env);
    }
    if (path === "/api/ingest/episodes" && req.method === "POST") {
      return await ingestEpisodes(req, env);
    }
    const audioMatch = /^\/api\/ingest\/audio\/(BV[0-9A-Za-z]{10})\/(\d+)$/.exec(path);
    if (audioMatch && req.method === "PUT") {
      return await ingestAudio(req, env, audioMatch[1], Number(audioMatch[2]));
    }
    if (path === "/api/ingest/audio-status" && req.method === "POST") {
      return await ingestAudioStatus(req, env);
    }
    if (path === "/api/ingest/report" && req.method === "POST") {
      return await ingestReport(req, env, url.origin);
    }
    return json({ error: "ingest 接口不存在" }, 404);
  } catch (e) {
    return json({ error: (e as Error).message.slice(0, 500) }, 500);
  }
}
