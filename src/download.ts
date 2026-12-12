// 音频获取与落盘。
//
// CDN 行为（2026-12-12 实测，见 FEASIBILITY-BILI.md）：
// - 无 Range 的 GET 与 HEAD 返回 HTTP 567，必须带 Referer + Range；
// - Range: bytes=0- 可一次流式拿全文件，206，Content-Range 给总大小；
// - 文件为 fragmented MP4（ftyp iso5/dash + 头部 moov），AAC-LC。
//
// 存储模式（零绑卡定版）：proxy（默认，播放时实时取直链转发 + 新节目优先
// 20MiB 分块缓存进 KV）/ kv（同 proxy）/ r2（可选落盘，需绑卡）。
// 缓存失败或容量不足时节目仍可经 proxy 兜底播放，不算同步失败。

import { BiliClient } from "./bili.ts";
import { getSetting, loadBiliCookie, setSetting } from "./store.ts";
import type { AudioStreamInfo, Env, EpisodeRow } from "./types.ts";
import { storageMode } from "./types.ts";
import { expiresAtFrom, nowSeconds } from "./util.ts";

export const R2_CAPACITY_LIMIT = 9 * 1024 * 1024 * 1024; // 9GB 硬上限：超限先淘汰最旧副本（见 cleanup.ts），仍超才暂停新增
export const R2_CLEANUP_TARGET = 8.5 * 1024 * 1024 * 1024; // 容量清理删到 8.5GB 留缓冲
export const KV_CAPACITY_LIMIT = 900 * 1024 * 1024; // KV 免费 1GB，留余量
export const KV_CHUNK_SIZE = 20 * 1024 * 1024; // 单值上限 25MiB
export const KV_MAX_EPISODE = 200 * 1024 * 1024;

const CDN_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Referer: "https://www.bilibili.com/",
};

export interface ProbeResult {
  size: number;
  isFtyp: boolean;
}

/** Range bytes=0-31 探针：取 Content-Range 总大小并校验 ftyp box */
export async function probeAudio(url: string): Promise<ProbeResult> {
  const res = await fetch(url, {
    headers: { ...CDN_HEADERS, Range: "bytes=0-31" },
  });
  if (res.status !== 206) {
    throw new Error(`音频探针失败 HTTP ${res.status}`);
  }
  const range = res.headers.get("Content-Range") ?? "";
  const m = /\/(\d+)$/.exec(range);
  if (!m) throw new Error("音频探针未返回 Content-Range 总大小");
  const head = new Uint8Array(await res.arrayBuffer());
  const isFtyp =
    head.length >= 8 &&
    String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp";
  return { size: Number(m[1]), isFtyp };
}

/** 带 Range 的全量 GET，567/403 时依次换 backupUrl */
async function fetchAudioFull(
  stream: AudioStreamInfo,
): Promise<{ res: Response; url: string }> {
  const urls = [stream.baseUrl, ...stream.backupUrls];
  let lastStatus = 0;
  for (const url of urls) {
    const res = await fetch(url, {
      headers: { ...CDN_HEADERS, Range: "bytes=0-" },
    });
    if (res.status === 206 && res.body) return { res, url };
    lastStatus = res.status;
    await res.body?.cancel().catch(() => undefined);
  }
  throw new Error(`音频下载失败 HTTP ${lastStatus}（已尝试全部直链）`);
}

async function usedBytes(env: Env, storage: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(size), 0) AS total FROM audio WHERE status = 'ready' AND cached = 1 AND storage = ?",
  )
    .bind(storage)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

export interface PrepareResult {
  size: number;
  cached: boolean;
  storage: string;
  note?: string;
}

/**
 * 为一期节目准备音频：取直链 -> 探针大小/ftyp -> 按模式缓存或仅登记。
 * 零绑卡默认：优先缓存进 KV（已用 <900MB 且单期 <=200MB），
 * 收藏夹/稍后再看源的下载排队优先于 UP 源（见 sync.ts 排序）；
 * 容量不足/超限/写 KV 失败则跳过缓存走代理。
 * 容量超 9GB 时由 cleanup.ts 最旧优先淘汰（含未满 30 天，2026-12-12 新策略）。
 */
export async function prepareAudio(
  env: Env,
  episode: EpisodeRow,
  audioId: string,
): Promise<PrepareResult> {
  const cookie = await loadBiliCookie(env);
  const bili = new BiliClient(env, cookie);
  const stream = await bili.audioStream(episode.bvid, episode.cid);
  const probe = await probeAudio(stream.baseUrl).catch(async () => {
    // 主链探针失败换 backup 再探
    for (const url of stream.backupUrls) {
      try {
        return await probeAudio(url);
      } catch { /* 继续 */ }
    }
    throw new Error("音频探针失败（全部直链）");
  });
  if (!probe.isFtyp) {
    throw new Error("音频文件头不是 ftyp，格式异常，拒绝登记");
  }

  const mode = storageMode(env);
  const base = { size: probe.size, codec: stream.codecs, bitrate: stream.bandwidth };

  if (mode === "r2" && env.AUDIO) {
    if ((await usedBytes(env, "r2")) + probe.size > R2_CAPACITY_LIMIT) {
      await markReady(env, audioId, base, "proxy", false, null);
      return { size: probe.size, cached: false, storage: "proxy", note: "R2 容量保护：暂停新增落盘，代理兜底" };
    }
    const { res } = await fetchAudioFull(stream);
    const key = `audio/${episode.bvid}-${episode.cid}.m4a`;
    // FixedLengthStream：流长度已知，完整性由字节数校验保证；
    // pipeTo 与 put 必须并发，勿串行 await。
    const { readable, writable } = new FixedLengthStream(probe.size);
    const piping = res.body!.pipeTo(writable);
    await env.AUDIO.put(key, readable, {
      httpMetadata: { contentType: "audio/mp4" },
    });
    await piping;
    await markReady(env, audioId, base, "r2", true, key);
    return { size: probe.size, cached: true, storage: "r2" };
  }

  // proxy/kv（零绑卡默认）：优先缓存进 KV，失败/超限跳过走代理
  if (env.CACHE_KV && probe.size <= KV_MAX_EPISODE) {
    if ((await usedBytes(env, "kv")) + probe.size > KV_CAPACITY_LIMIT) {
      await markReady(env, audioId, base, "proxy", false, null);
      return { size: probe.size, cached: false, storage: "proxy", note: "KV 容量不足，跳过缓存走代理" };
    }
    try {
      const { res } = await fetchAudioFull(stream);
      await writeKvChunks(env, audioId, res.body!, probe.size);
      await markReady(env, audioId, base, "kv", true, null);
      return { size: probe.size, cached: true, storage: "kv" };
    } catch (e) {
      // 缓存失败不算节目失败：清掉可能写了一半的分块，降级代理登记
      await deleteKvChunks(env, audioId, probe.size).catch(() => undefined);
      await markReady(env, audioId, base, "proxy", false, null);
      return {
        size: probe.size, cached: false, storage: "proxy",
        note: `KV 缓存失败走代理：${(e as Error).message.slice(0, 200)}`,
      };
    }
  }

  // 无 KV binding 或单期超 200MB：只登记元数据，播放走代理
  await markReady(env, audioId, base, "proxy", false, null);
  return { size: probe.size, cached: false, storage: "proxy" };
}

async function markReady(
  env: Env,
  audioId: string,
  info: { size: number; codec: string; bitrate: number },
  storage: string,
  cached: boolean,
  r2Key: string | null,
): Promise<void> {
  const now = nowSeconds();
  // fetched_at 首次成功时写；副本被清理后重拉则重置保留期，避免刚重拉就过期被删循环
  await env.DB.prepare(
    `UPDATE audio SET status = 'ready', size = ?, mime = 'audio/mp4',
       codec = ?, bitrate = ?, storage = ?, cached = ?, r2_key = ?,
       fetched_at = CASE WHEN cached = 0 THEN ? ELSE COALESCE(fetched_at, ?) END,
       expires_at = CASE WHEN cached = 0 THEN ? ELSE COALESCE(expires_at, ?) END,
       error = NULL
     WHERE id = ?`,
  )
    .bind(
      info.size, info.codec, info.bitrate, storage, cached ? 1 : 0, r2Key,
      now, now, expiresAtFrom(now), expiresAtFrom(now), audioId,
    )
    .run();
}

async function writeKvChunks(
  env: Env,
  audioId: string,
  body: ReadableStream<Uint8Array>,
  totalSize: number,
): Promise<void> {
  const reader = body.getReader();
  let chunkIndex = 0;
  let buffer = new Uint8Array(KV_CHUNK_SIZE);
  let filled = 0;
  let written = 0;
  const flush = async (len: number) => {
    await env.CACHE_KV!.put(
      `audio:${audioId}:${chunkIndex}`,
      buffer.slice(0, len).buffer as ArrayBuffer,
    );
    chunkIndex++;
    written += len;
    buffer = new Uint8Array(KV_CHUNK_SIZE);
    filled = 0;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let offset = 0;
    while (offset < value.length) {
      const take = Math.min(KV_CHUNK_SIZE - filled, value.length - offset);
      buffer.set(value.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === KV_CHUNK_SIZE) await flush(filled);
    }
  }
  if (filled > 0) await flush(filled);
  if (written !== totalSize) {
    throw new Error(`KV 写入字节数不符：${written} != ${totalSize}`);
  }
}

export function kvChunkCount(size: number): number {
  return Math.ceil(size / KV_CHUNK_SIZE);
}

export async function deleteKvChunks(
  env: Env,
  audioId: string,
  size: number,
): Promise<void> {
  if (!env.CACHE_KV) return;
  for (let i = 0; i < kvChunkCount(size); i++) {
    await env.CACHE_KV.delete(`audio:${audioId}:${i}`);
  }
}

/**
 * 播放兜底用：取新鲜直链（约 2 小时过期）。缓存 90 分钟进 settings，
 * 避免 Apple Podcasts 多次 Range 请求反复打 playurl 触发风控。
 * 直链含签名参数，不打日志、不进 RSS。
 */
export async function freshAudioStream(
  env: Env,
  episode: EpisodeRow,
): Promise<AudioStreamInfo> {
  const key = `playurl:${episode.id}`;
  const cached = await getSetting(env, key);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as { at: number; stream: AudioStreamInfo };
      if (nowSeconds() - parsed.at < 90 * 60) return parsed.stream;
    } catch { /* 重新获取 */ }
  }
  const cookie = await loadBiliCookie(env);
  const bili = new BiliClient(env, cookie);
  const stream = await bili.audioStream(episode.bvid, episode.cid);
  await setSetting(env, key, JSON.stringify({ at: nowSeconds(), stream }));
  return stream;
}

export { CDN_HEADERS };
