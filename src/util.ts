// 通用工具：token 派生、Range 解析、过期判定、XML 转义、Cookie 加解密。
// 本模块不依赖 Workers 专有 API（仅 Web Crypto），可在 Node 中单测。

export const RETENTION_DAYS = 30;
export const DAY_SECONDS = 86400;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function randomId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 20);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * RSS/音频访问 token：HMAC-SHA256(TOKEN_SECRET, `${sourceId}:${tokenVersion}`)
 * 撤销 = 递增 sources.token_version，旧链接立即失效。
 */
export async function deriveToken(
  secret: string,
  sourceId: string,
  tokenVersion: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${sourceId}:${tokenVersion}`),
  );
  return bytesToBase64Url(new Uint8Array(sig)).slice(0, 32);
}

/** 常量时间字符串比较（长度不同直接 false，token 长度固定） */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface ParsedRange {
  start: number;
  end: number; // 含端点
}

/**
 * 解析单段 Range 头。返回 null 表示无 Range 或不可满足/格式非法，
 * 调用方区分：无头 -> 200 全量；有头但返回 null -> 416。
 */
export function parseRange(
  header: string | null,
  totalSize: number,
): ParsedRange | null {
  if (!header || totalSize <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, startStr, endStr] = m;
  if (startStr === "" && endStr === "") return null;
  let start: number;
  let end: number;
  if (startStr === "") {
    // 后缀区间 bytes=-N
    const suffix = Number(endStr);
    if (suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
  }
  if (start > end || start >= totalSize) return null;
  return { start, end };
}

export function isExpired(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && now >= expiresAt;
}

export function expiresAtFrom(fetchedAt: number): number {
  return fetchedAt + RETENTION_DAYS * DAY_SECONDS;
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** "02:07" / "1:02:03" -> 秒；非法返回 0 */
export function parseDurationString(s: string | undefined | null): number {
  if (!s) return 0;
  const parts = s.split(":").map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** 秒 -> iTunes duration "HH:MM:SS" 或 "MM:SS" */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ---- B 站 Cookie 的 AES-GCM 加解密（ENCRYPTION_KEY 为 32 字节 base64） ----

async function importAesKey(keyBase64: string): Promise<CryptoKey> {
  const raw = base64ToBytes(keyBase64);
  if (raw.length !== 32) {
    throw new Error("ENCRYPTION_KEY 必须是 32 字节的 base64");
  }
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** 返回 base64(iv || ciphertext) */
export async function encryptText(
  keyBase64: string,
  plaintext: string,
): Promise<string> {
  const key = await importAesKey(keyBase64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.length);
  let bin = "";
  for (const b of combined) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function decryptText(
  keyBase64: string,
  encoded: string,
): Promise<string> {
  const key = await importAesKey(keyBase64);
  const combined = base64ToBytes(encoded);
  const iv = combined.slice(0, 12);
  const cipher = combined.slice(12);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    cipher as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

/** 从 UP 主主页 URL 或纯数字提取 UID */
export function parseUpInput(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const m = /space\.bilibili\.com\/(\d+)/.exec(trimmed);
  return m ? m[1] : null;
}

/**
 * 从收藏夹输入提取 media_id。注意 media_id ≠ UID，也 ≠ URL 里的 fid：
 * media_id = fid * 100 + (mid % 100)（如 mid=431068283、fid=4653264
 * → media_id=465326483）。误填 UID 会拉到别人同号的空收藏夹、0 集无报错。
 */
export function parseFavInput(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const mediaId = /[?&]media_id=(\d+)/.exec(trimmed);
  if (mediaId) return mediaId[1];
  const fid = /[?&]fid=(\d+)/.exec(trimmed);
  const mid = /space\.bilibili\.com\/(\d+)/.exec(trimmed);
  if (fid && mid) {
    return String(Number(fid[1]) * 100 + (Number(mid[1]) % 100));
  }
  return null;
}

/**
 * KV 缓存优先级（数字越小越先缓存）：收藏夹/稍后再看是用户主动留存内容，
 * 优先于 UP 源新节目占用有限的 1GB KV 空间。
 */
export function cachePriorityForSourceType(type: string): number {
  return type === "fav" || type === "watchlater" ? 0 : 1;
}

/**
 * 每源节目排序（RSS 取最新 10 与 cleanup 修剪 20 共用，防两处漂移）：
 * UP 源按视频发布时间；收藏夹/稍后再看按加入时间（新加入的旧视频也要排前），
 * 同批 added_at 相同则 rowid ASC（插入顺序即列表新→旧）。
 * 要求查询中 source_episodes 别名 se、episodes 别名 e。
 */
export function sourceEpisodeOrderBy(type: string): string {
  return type === "up"
    ? "e.pubdate DESC, se.added_at DESC, se.rowid ASC"
    : "se.added_at DESC, se.rowid ASC, e.pubdate DESC";
}

// ---- 每源保留集数（用户自指定，2026-12-13） ----
// keep_limit: null = 全部拉取；正整数 N = RSS 保留最新 N 集。
// 候选集 = N + 缓冲（下载失败/未落盘时 RSS 仍能凑满 N 集；
// 默认 10 -> 候选 20，与改造前行为一致，现有数据不丢）。

export const DEFAULT_KEEP_LIMIT = 10;
export const KEEP_BUFFER_EPISODES = 10;
export const MAX_KEEP_LIMIT = 10000;

/** 解析用户输入：undefined -> 默认 10；null/"all" -> 全部(null)；正整数 -> N；非法 -> undefined 哨兵用 {ok:false}。 */
export function parseKeepLimit(
  input: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: DEFAULT_KEEP_LIMIT };
  if (input === null || input === "all") return { ok: true, value: null };
  const n = typeof input === "string" && /^\d+$/.test(input.trim())
    ? Number(input.trim())
    : input;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_KEEP_LIMIT) {
    return { ok: false, error: `保留集数必须是 1-${MAX_KEEP_LIMIT} 的整数，或选择全部拉取` };
  }
  return { ok: true, value: n };
}

/** RSS 集数上限（SQLite LIMIT，-1 = 无上限）。 */
export function rssLimitForKeep(keepLimit: number | null | undefined): number {
  return keepLimit === undefined ? DEFAULT_KEEP_LIMIT : keepLimit === null ? -1 : keepLimit;
}

/** 候选集上限（抓取/修剪保留关联数）：全部 -> Infinity；N -> N + 缓冲。 */
export function candidateCapForKeep(keepLimit: number | null | undefined): number {
  return keepLimit === null ? Infinity : (keepLimit ?? DEFAULT_KEEP_LIMIT) + KEEP_BUFFER_EPISODES;
}

// ---- 聚合 RSS（2026-12-15） ----
// episode_limit: null = 全部；正整数 N = 混合后取最新 N 集。默认 50。

export const DEFAULT_AGGREGATE_LIMIT = 50;

/** 解析聚合集数上限：undefined -> 默认 50；null/"all" -> 全部(null)；正整数 -> N。 */
export function parseAggregateLimit(
  input: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: DEFAULT_AGGREGATE_LIMIT };
  if (input === null || input === "all") return { ok: true, value: null };
  const n = typeof input === "string" && /^\d+$/.test(input.trim())
    ? Number(input.trim())
    : input;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_KEEP_LIMIT) {
    return { ok: false, error: `聚合集数上限必须是 1-${MAX_KEEP_LIMIT} 的整数，或选择全部` };
  }
  return { ok: true, value: n };
}

/** 聚合 token 派生域：与源 token 分离，避免 id 撞车时互通。 */
export function aggregateTokenSubject(aggregateId: string): string {
  return `agg:${aggregateId}`;
}

/** 校验封面图片 URL：只允许 https 且长度受限；空串 = 清除。 */
export function parseCoverUrl(
  input: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof input !== "string") return { ok: false, error: "封面 URL 必须是字符串" };
  const v = input.trim();
  if (v === "") return { ok: true, value: "" };
  if (v.length > 2000) return { ok: false, error: "封面 URL 太长" };
  let u: URL;
  try { u = new URL(v); } catch { return { ok: false, error: "封面 URL 不合法" }; }
  if (u.protocol !== "https:") return { ok: false, error: "封面 URL 必须是 https 图片链接" };
  return { ok: true, value: v };
}
