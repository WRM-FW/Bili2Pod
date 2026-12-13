// Bili2Pod fetcher：在 GitHub Actions 上抓取 B 站并回写 Worker ingest 接口。
//
// 背景（2026-12-12 实测）：Cloudflare Workers 出口被 B 站全面 HTTP 412，
// Actions 出口 nav/view 可通。Worker 只负责存储/RSS/播放，抓取在此完成。
//
// 环境变量：
//   BILI_COOKIE   B 站登录 Cookie（Actions Secret，绝不打印）
//   INGEST_TOKEN  Worker ADMIN_TOKEN（Actions Secret，绝不打印）
//   WORKER_BASE   Worker 地址（必填，如 https://bili2pod.<你的子域>.workers.dev）
//   MAX_DOWNLOADS_PER_RUN / MAX_EXPAND_PER_SOURCE  可选上限（默认 50/15）
//   SOURCE_ID     可选，只同步指定订阅源 id
//
// 行为：每晚 23:30（北京时间）定时或手动触发 ->
// 拉启用源与已存清单 -> 按每源 keepLimit 拉取（默认 RSS 10 集、
// 候选 20 集；全部拉取则分页拉完），稍后再看多 P 视频整条跳过
// （不建 episode 不下载不进 RSS）->
// 超出不建 episode 不下载 -> 逐集先 POST 元数据再 PUT 音频落 R2 ->
// 单源失败不影响其他源 -> 最后 POST report。节流 >=1.5s，风控退避有限重试。
// 日志绝不打印 Cookie/token/带签名直链。

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const API = "https://api.bilibili.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MIN_INTERVAL_MS = 1500;
const MAX_RETRIES = 3;
export const MAX_VIDEOS_PER_SOURCE = 15;
export const MAX_EPISODES_PER_SOURCE = 20;
export const DEFAULT_KEEP_LIMIT = 10;
export const KEEP_BUFFER_EPISODES = 10;

/** 候选集上限：keepLimit null=全部不限；N -> N+10 缓冲；缺省按默认 10。 */
export function candidateCapForKeep(keepLimit) {
  return keepLimit === null
    ? Infinity
    : (keepLimit ?? DEFAULT_KEEP_LIMIT) + KEEP_BUFFER_EPISODES;
}

/** 只取最新 max 个视频条目（列表接口已按最新优先排序）。 */
export function limitCandidates(items, max = MAX_VIDEOS_PER_SOURCE) {
  return (items ?? []).slice(0, max);
}

/** 多 P 页按每源候选剩余额度截断。 */
export function takeEpisodePages(pages, remaining) {
  return (pages ?? []).slice(0, Math.max(0, remaining));
}

/** 稍后再看多 P 视频整条跳过（不建 episode 不下载不进 RSS）；UP/收藏夹照常展开。 */
export function shouldSkipMultiPart(sourceType, pageCount) {
  return sourceType === "watchlater" && pageCount > 1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (s) => createHash("md5").update(s).digest("hex");

/** 错误信息脱敏：去掉 URL 查询串（直链签名参数）与长串疑似凭证。 */
export function sanitize(message) {
  return String(message ?? "")
    .replace(/https?:\/\/[^\s?]+(\?[^\s]*)?/g, (m) => m.split("?")[0])
    .replace(/[A-Za-z0-9%*_=-]{60,}/g, "[redacted]")
    .slice(0, 500);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---- WBI 签名（移植 src/bili.ts，MD5 用 node:crypto） ----

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export function mixinKey(imgKey, subKey) {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((i) => raw[i]).join("").slice(0, 32);
}

export function signWbi(params, mixin, wts = Math.floor(Date.now() / 1000)) {
  const all = {};
  for (const [k, v] of Object.entries(params)) {
    all[k] = String(v).replace(/[!'()*]/g, "");
  }
  all.wts = String(wts);
  const query = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(all[k])}`)
    .join("&");
  all.w_rid = md5(query + mixin);
  return all;
}

export function parseDurationString(s) {
  if (!s || typeof s !== "string") return 0;
  const parts = s.split(":").map(Number);
  if (parts.some(Number.isNaN)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** 不同列表接口字段归一化（与 src/bili.ts normalizeVideo 一致）。 */
export function normalizeVideo(v) {
  const str = (x) => (typeof x === "string" ? x : "");
  const num = (x) => (typeof x === "number" ? x : 0);
  const durationRaw = v.duration ?? v.length;
  return {
    bvid: str(v.bvid),
    aid: typeof v.aid === "number" ? v.aid : typeof v.id === "number" ? v.id : null,
    title: str(v.title),
    description: str(v.description ?? v.desc ?? v.intro),
    cover: str(v.pic ?? v.cover),
    pubdate: num(v.created ?? v.pubdate ?? v.pubtime ?? v.fav_time),
    duration:
      typeof durationRaw === "number" ? durationRaw : parseDurationString(str(durationRaw)),
  };
}

/** playurl dash.audio 选最高 bandwidth 的 AAC（mp4a），无 AAC 时取最高档。 */
export function selectAudioStream(audios) {
  const list = (audios ?? [])
    .map((a) => ({
      baseUrl: a.baseUrl ?? a.base_url ?? "",
      backupUrls: a.backupUrl ?? a.backup_url ?? [],
      codecs: a.codecs ?? "",
      bandwidth: a.bandwidth ?? 0,
      mimeType: a.mimeType ?? a.mime_type ?? "audio/mp4",
    }))
    .filter((a) => a.baseUrl);
  if (!list.length) return null;
  const aac = list.filter((a) => a.codecs.startsWith("mp4a"));
  const pool = aac.length ? aac : list;
  pool.sort((x, y) => y.bandwidth - x.bandwidth);
  return pool[0];
}

class BiliError extends Error {
  constructor(code, message, kind) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

function classify(code) {
  if (code === -352 || code === -799 || code === 412) return "risk";
  if (code === -101 || code === -111) return "auth";
  if (code === -403) return "sign";
  if (code === -400) return "param";
  return "unknown";
}

class BiliClient {
  constructor(cookie) {
    this.cookie = cookie || "";
    this.buvid = null;
    this.mixin = null;
    this.lastRequestAt = 0;
  }

  async throttle() {
    const wait = this.lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  headers(referer) {
    const parts = [];
    // Cookie 自带 buvid3 时不重复拼设备指纹
    if (this.buvid && !/(^|;\s*)buvid3=/.test(this.cookie)) parts.push(this.buvid);
    if (this.cookie) parts.push(this.cookie);
    const h = {
      "User-Agent": UA,
      Referer: referer,
      Accept: "application/json, text/plain, */*",
    };
    if (parts.length) h.Cookie = parts.join("; ");
    return h;
  }

  async ensureBuvid() {
    if (this.buvid) return;
    try {
      await this.throttle();
      const res = await fetch(`${API}/x/frontend/finger/spi`, {
        headers: this.headers("https://www.bilibili.com/"),
      });
      const json = await res.json();
      if (json.code !== 0 || !json.data?.b_3) throw new Error(`spi code=${json.code}`);
      this.buvid = `buvid3=${json.data.b_3}; buvid4=${json.data.b_4}`;
    } catch {
      this.buvid = `buvid3=${crypto.randomUUID().toUpperCase()}infoc`;
    }
  }

  /** nav：同时拿 WBI 密钥与登录态。返回 {loggedIn, uname, mid}。 */
  async nav(forceMixin = false) {
    if (this.mixin && !forceMixin && this.login) return this.login;
    await this.ensureBuvid();
    await this.throttle();
    const res = await fetch(`${API}/x/web-interface/nav`, {
      headers: this.headers("https://www.bilibili.com/"),
    });
    let json = null;
    try { json = await res.json(); } catch { /* 风控页非 JSON */ }
    const img = json?.data?.wbi_img;
    if (!img) {
      const code = json?.code ?? res.status;
      throw new BiliError(
        code,
        json?.message || `获取 WBI 密钥失败 HTTP ${res.status}${json ? ` code=${json.code}` : " 非 JSON 响应"}`,
        classify(code),
      );
    }
    const keyOf = (url) => url.split("/").pop()?.split(".")[0] ?? "";
    this.mixin = mixinKey(keyOf(img.img_url), keyOf(img.sub_url));
    this.login = {
      loggedIn: Boolean(json.data?.isLogin),
      uname: json.data?.uname ?? null,
      mid: json.data?.mid ?? null,
    };
    return this.login;
  }

  async request(path, params, referer, signed) {
    await this.ensureBuvid();
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        const backoff = 3000 * 2 ** (attempt - 1); // 3s/6s/12s
        log(`  重试 ${attempt}/${MAX_RETRIES}（${sanitize(lastErr?.message)}），退避 ${backoff / 1000}s`);
        await sleep(backoff);
      }
      let finalParams;
      if (signed) {
        await this.nav(attempt > 0 && lastErr?.kind === "sign");
        finalParams = signWbi(params, this.mixin);
      } else {
        finalParams = Object.fromEntries(
          Object.entries(params).map(([k, v]) => [k, String(v)]),
        );
      }
      const qs = new URLSearchParams(finalParams).toString();
      await this.throttle();
      let res;
      try {
        res = await fetch(`${API}${path}?${qs}`, { headers: this.headers(referer) });
      } catch (e) {
        lastErr = new BiliError(0, `网络错误: ${e.message}`, "network");
        continue;
      }
      if (res.status === 412) {
        lastErr = new BiliError(412, "HTTP 412 风控拦截", "risk");
        continue;
      }
      let json;
      try {
        json = await res.json();
      } catch {
        lastErr = new BiliError(res.status, `非 JSON 响应 HTTP ${res.status}`, "network");
        continue;
      }
      if (json.code === 0) return json.data;
      lastErr = new BiliError(
        json.code,
        json.message || `B 站接口错误 code=${json.code}`,
        classify(json.code),
      );
      if (lastErr.kind === "param" || lastErr.kind === "auth") break;
    }
    throw lastErr ?? new BiliError(0, "请求失败", "unknown");
  }

  async upInfo(mid) {
    const data = await this.request(
      "/x/web-interface/card", { mid, photo: "true" },
      `https://space.bilibili.com/${mid}`, false,
    );
    return { name: data.card?.name ?? `UP ${mid}`, face: data.card?.face ?? "" };
  }

  async upVideos(mid, maxVideos = MAX_VIDEOS_PER_SOURCE) {
    const items = [];
    for (let pn = 1; items.length < maxVideos; pn++) {
      const data = await this.request(
        "/x/space/wbi/arc/search",
        {
          mid, ps: 30, tid: 0, pn, keyword: "", order: "pubdate",
          platform: "web", web_location: 1550101, order_avoided: "true",
        },
        `https://space.bilibili.com/${mid}/video`, true,
      );
      const vlist = data.list?.vlist ?? [];
      for (const v of vlist) items.push(normalizeVideo(v));
      const count = data.page?.count ?? 0;
      if (vlist.length === 0 || pn * 30 >= count) break;
    }
    return limitCandidates(items.filter((i) => i.bvid), maxVideos);
  }

  async videoPages(bvid) {
    const data = await this.request(
      "/x/web-interface/view", { bvid },
      `https://www.bilibili.com/video/${bvid}`, false,
    );
    return {
      aid: data.aid ?? null,
      title: data.title ?? "",
      desc: data.desc ?? "",
      pic: data.pic ?? "",
      pubdate: data.pubdate ?? 0,
      pages: (data.pages ?? []).map((p) => ({
        cid: p.cid, page: p.page, part: p.part ?? "", duration: p.duration ?? 0,
      })),
    };
  }

  async audioStream(bvid, cid) {
    const data = await this.request(
      "/x/player/wbi/playurl",
      { bvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 1, platform: "web" },
      `https://www.bilibili.com/video/${bvid}`, true,
    );
    const stream = selectAudioStream(data.dash?.audio);
    if (!stream) throw new BiliError(0, "playurl 未返回音频流", "unknown");
    return stream;
  }

  async favoriteInfo(mediaId) {
    const data = await this.request(
      "/x/v3/fav/folder/info", { media_id: mediaId },
      "https://www.bilibili.com/", false,
    );
    return { title: data.title ?? "", cover: data.cover ?? "" };
  }

  async favoriteVideos(mediaId, maxVideos = MAX_VIDEOS_PER_SOURCE) {
    const items = [];
    for (let pn = 1; items.length < maxVideos; pn++) {
      const data = await this.request(
        "/x/v3/fav/resource/list",
        { media_id: mediaId, pn, ps: 20, order: "mtime", platform: "web" },
        "https://www.bilibili.com/", false,
      );
      const medias = data.medias ?? [];
      for (const m of medias) items.push(normalizeVideo(m));
      if (!data.has_more || medias.length === 0) break;
    }
    return limitCandidates(items.filter((i) => i.bvid), maxVideos);
  }

  async watchLater() {
    // toview 接口默认按最近添加排序（新→旧），全部条目不截断；新集 ingest 时
    // added_at 记本次同步时间，RSS 按 added_at 排序使其排在前列。
    const data = await this.request(
      "/x/v2/history/toview", {}, "https://www.bilibili.com/watchlater", false,
    );
    return (data.list ?? []).map(normalizeVideo).filter((i) => i.bvid);
  }
}

// ---- Worker ingest 客户端 ----

class IngestClient {
  constructor(base, token) {
    this.base = base.replace(/\/$/, "");
    this.token = token;
  }

  async call(method, path, body, extraHeaders = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "User-Agent": UA,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok) {
      const err = new Error(
        `ingest ${method} ${path} HTTP ${res.status}: ${sanitize(json?.error ?? "无响应体")}`,
      );
      err.status = res.status;
      throw err;
    }
    return json;
  }

  sources() {
    return this.call("GET", "/api/ingest/sources");
  }

  episodes(sourceId, episodes, orderBase) {
    return this.call("POST", "/api/ingest/episodes", { sourceId, episodes, orderBase });
  }

  report(payload) {
    return this.call("POST", "/api/ingest/report", payload);
  }

  /** 流式 PUT 音频：body 为 web ReadableStream，须带 Content-Length 与 duplex。 */
  async uploadAudio(bvid, cid, stream, size, codec, bitrate) {
    const res = await fetch(`${this.base}/api/ingest/audio/${bvid}/${cid}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "User-Agent": UA,
        "Content-Type": "audio/mp4",
        "Content-Length": String(size),
        "X-Audio-Codec": codec ?? "",
        "X-Audio-Bitrate": String(bitrate ?? 0),
      },
      body: stream,
      duplex: "half",
    });
    let json = null;
    try { json = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok) {
      const err = new Error(
        `ingest PUT audio ${bvid}:${cid} HTTP ${res.status}: ${sanitize(json?.error ?? "无响应体")}`,
      );
      err.status = res.status;
      throw err;
    }
    return json;
  }
}

// ---- 音频下载（CDN：必须 Range + Referer，HEAD/无 Range 实测 567） ----

const CDN_HEADERS = { "User-Agent": UA, Referer: "https://www.bilibili.com/" };

async function probeAudio(url) {
  const res = await fetch(url, { headers: { ...CDN_HEADERS, Range: "bytes=0-31" } });
  if (res.status !== 206) throw new Error(`音频探针失败 HTTP ${res.status}`);
  const m = /\/(\d+)$/.exec(res.headers.get("Content-Range") ?? "");
  if (!m) throw new Error("音频探针未返回 Content-Range 总大小");
  const head = new Uint8Array(await res.arrayBuffer());
  const isFtyp =
    head.length >= 8 &&
    String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp";
  if (!isFtyp) throw new Error("音频文件头不是 ftyp，格式异常");
  return Number(m[1]);
}

/** 下载一集并直传 Worker；主链失败依次换 backupUrl，整集最多两轮。 */
async function downloadAndUpload(bili, ingest, bvid, cid) {
  let lastErr = null;
  for (let round = 0; round < 2; round++) {
    const stream = await bili.audioStream(bvid, cid); // 直链约 2 小时过期，每轮取新
    for (const url of [stream.baseUrl, ...stream.backupUrls]) {
      try {
        const size = await probeAudio(url);
        const res = await fetch(url, {
          headers: { ...CDN_HEADERS, Range: "bytes=0-" },
        });
        if (res.status !== 206 || !res.body) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`音频下载失败 HTTP ${res.status}`);
        }
        const total =
          Number(/\/(\d+)$/.exec(res.headers.get("Content-Range") ?? "")?.[1]) || size;
        return await ingest.uploadAudio(
          bvid, cid, res.body, total, stream.codecs, stream.bandwidth,
        );
      } catch (e) {
        if (e.status === 507) throw e; // 容量守卫：上层停止新增，不重试
        lastErr = e;
        log(`  直链失败 ${bvid}:${cid}：${sanitize(e.message)}，换下一条`);
      }
    }
    if (round === 0) await sleep(3000);
  }
  throw lastErr ?? new Error("音频下载失败（全部直链）");
}

// ---- 主流程 ----

async function syncSource(bili, ingest, source, budget) {
  // 整轮固定排序基准：逐集下载耗时下 added_at 不漂移、列表顺序不冲反
  const orderBase = Math.floor(Date.now() / 1000);
  const result = {
    sourceId: source.id, ok: true, found: 0, added: 0,
    downloaded: 0, skippedStored: 0, failed: 0, error: null,
  };
  let items;
  if (source.type === "up") {
    items = await bili.upVideos(source.externalId, candidateCapForKeep(source.keepLimit));
    // 补源标题/封面：UP 昵称 + 头像，report 回写覆盖占位值
    try {
      const info = await bili.upInfo(source.externalId);
      if (info.name) result.title = info.name;
      if (info.face) result.cover = info.face;
    } catch { /* 昵称拉取失败不影响同步 */ }
  } else if (source.type === "fav") {
    items = await bili.favoriteVideos(source.externalId, candidateCapForKeep(source.keepLimit));
    try {
      const info = await bili.favoriteInfo(source.externalId);
      if (info.title) result.title = info.title;
      if (info.cover) result.cover = info.cover;
    } catch { /* 收藏夹信息拉取失败不影响同步 */ }
  } else {
    items = await bili.watchLater();
  }
  result.found = items.length;
  log(`源 ${source.type} 列表 ${items.length} 个视频`);
  if (source.type === "fav" && items.length === 0) {
    // 误填 UID 当 media_id 时接口返回别人同号空收藏夹、code=0 无报错，
    // 必须显式警告，否则用户只看到 0 集不知原因。
    result.error = "收藏夹为空或 media_id 不正确（注意不是 UID），请核对收藏夹 ID";
    log(`  警告：${result.error}`);
  }

  // 已知节目按 bvid 分组：全部已落盘的视频整段跳过，避免重复展开/下载
  const knownByBvid = new Map();
  for (const ep of source.episodes ?? []) {
    const list = knownByBvid.get(ep.bvid) ?? [];
    list.push(ep);
    knownByBvid.set(ep.bvid, list);
  }

  let expanded = 0;
  // 候选上限：keepLimit + 10 缓冲；全部拉取不限（下载配额 50/轮分批补齐）
  const episodeCap = candidateCapForKeep(source.keepLimit);
  const expandCap = Math.max(budget.maxExpand, episodeCap);
  let candidates = 0;
  for (const item of items) {
    if (candidates >= episodeCap) break;
    const known = knownByBvid.get(item.bvid);
    let pages;
    let detail = null;
    if (known?.length) {
      // 稍后再看多 P 整条跳过（已知多 cid 即多 P；单 cid 为单 P）
      if (shouldSkipMultiPart(source.type, known.length)) {
        result.skippedMultiPart = (result.skippedMultiPart ?? 0) + 1;
        continue;
      }
      // UP 已落盘整段跳过；收藏夹/稍后再看仍回写以刷新列表位置排序
      if (source.type === "up" && known.every((ep) => ep.stored)) {
        result.skippedStored += known.length;
        continue;
      }
      pages = known.map((ep) => ({ cid: ep.cid, page: 0, part: "", duration: 0 }));
    } else {
      if (expanded >= expandCap) continue; // 本轮展开配额用完，下轮继续
      expanded++;
      try {
        detail = await bili.videoPages(item.bvid);
      } catch (e) {
        result.failed++;
        log(`  展开分P失败 ${item.bvid}：${sanitize(e.message)}`);
        continue;
      }
      pages = detail.pages.filter((p) => p.cid);
      if (shouldSkipMultiPart(source.type, pages.length)) {
        result.skippedMultiPart = (result.skippedMultiPart ?? 0) + 1;
        log(`  稍后再看多 P 跳过 ${item.bvid}（${pages.length} P）`);
        continue;
      }
      if (!pages.length) {
        result.failed++;
        log(`  无分P ${item.bvid}，跳过`);
        continue;
      }
    }

    pages = takeEpisodePages(pages, episodeCap - candidates);
    if (!pages.length) break;
    const positionBase = candidates;
    candidates += pages.length;
    const episodes = pages.map((page, pageIdx) => ({
      position: positionBase + pageIdx,
      bvid: item.bvid,
      cid: page.cid,
      aid: item.aid ?? detail?.aid ?? null,
      title:
        pages.length > 1 && page.part
          ? `${item.title || detail?.title || ""} - ${page.part}`
          : item.title || detail?.title || "",
      description: item.description || detail?.desc || "",
      cover: item.cover || detail?.pic || "",
      pubdate: item.pubdate || detail?.pubdate || 0,
      duration: page.duration || item.duration || 0,
    }));

    let upsert;
    try {
      // ingest 单批上限 200 集，超长多 P 分批回写
      upsert = { created: 0, errors: [], results: [] };
      for (let i = 0; i < episodes.length; i += 200) {
        const part = await ingest.episodes(source.id, episodes.slice(i, i + 200), orderBase);
        upsert.created += part.created ?? 0;
        upsert.errors.push(...(part.errors ?? []));
        upsert.results.push(...(part.results ?? []));
      }
    } catch (e) {
      result.failed += episodes.length;
      log(`  元数据回写失败 ${item.bvid}：${sanitize(e.message)}`);
      continue;
    }
    result.added += upsert.created ?? 0;
    if (upsert.errors?.length) {
      log(`  元数据部分被拒 ${item.bvid}：${sanitize(upsert.errors.join("; "))}`);
    }

    for (const ep of upsert.results ?? []) {
      if (ep.stored) {
        result.skippedStored++;
        continue;
      }
      if (budget.downloadsLeft <= 0) {
        log(`  本轮下载配额用完，${ep.bvid}:${ep.cid} 留待下轮`);
        continue;
      }
      budget.downloadsLeft--;
      try {
        const up = await downloadAndUpload(bili, ingest, ep.bvid, ep.cid);
        if (up.skipped) result.skippedStored++;
        else {
          result.downloaded++;
          log(`  已落盘 ${ep.bvid}:${ep.cid} ${((up.size ?? 0) / 1048576).toFixed(1)}MiB`);
        }
      } catch (e) {
        if (e.status === 507) {
          budget.capacityFull = true;
          result.error = sanitize(e.message);
          log(`  容量守卫触发，停止新增下载：${result.error}`);
          return result;
        }
        result.failed++;
        log(`  下载失败 ${ep.bvid}:${ep.cid}：${sanitize(e.message)}`);
      }
    }
  }
  return result;
}

async function main() {
  const cookie = process.env.BILI_COOKIE ?? "";
  const token = process.env.INGEST_TOKEN || process.env.ADMIN_TOKEN || "";
  const base = process.env.WORKER_BASE || "";
  if (!base) throw new Error("缺少 WORKER_BASE 环境变量");
  if (!token) throw new Error("缺少 INGEST_TOKEN 环境变量");
  if (!cookie) log("警告：未设置 BILI_COOKIE，收藏夹/稍后再看将失败，UP 源也可能被风控");

  const budget = {
    downloadsLeft: Number(process.env.MAX_DOWNLOADS_PER_RUN || 50),
    maxExpand: Number(process.env.MAX_EXPAND_PER_SOURCE || MAX_VIDEOS_PER_SOURCE),
    capacityFull: false,
  };
  const startedAt = Math.floor(Date.now() / 1000);
  const ingest = new IngestClient(base, token);
  const bili = new BiliClient(cookie);

  const all = await ingest.sources();
  const { r2UsedBytes, r2CapacityLimitBytes } = all;
  const onlyId = (process.env.SOURCE_ID || "").trim();
  const sources = onlyId ? all.sources.filter((s) => s.id === onlyId) : all.sources;
  if (onlyId && !sources.length) throw new Error("SOURCE_ID 指定的订阅源不存在或未启用");
  log(
    `启用源 ${sources.length} 个；R2 已用 ${(r2UsedBytes / 1073741824).toFixed(2)}GiB / ` +
      `上限 ${(r2CapacityLimitBytes / 1073741824).toFixed(0)}GiB`,
  );

  try {
    const login = await bili.nav();
    log(login.loggedIn ? "B 站登录态有效" : "B 站未登录（Cookie 可能失效）");
  } catch (e) {
    log(`nav 校验异常：${sanitize(e.message)}（继续逐源尝试）`);
  }

  const reports = [];
  for (const source of sources) {
    if (budget.capacityFull) {
      reports.push({
        sourceId: source.id, ok: false, found: 0, added: 0, downloaded: 0,
        skippedStored: 0, failed: 0, error: "R2 容量保护，本轮未同步",
      });
      continue;
    }
    try {
      reports.push(await syncSource(bili, ingest, source, budget));
    } catch (e) {
      // 单源失败不影响其他源；失败不清已有数据（Worker 侧 add-only）
      const message = sanitize(e.message);
      log(`源 ${source.type} 同步失败：${message}`);
      reports.push({
        sourceId: source.id, ok: false, found: 0, added: 0, downloaded: 0,
        skippedStored: 0, failed: 0, error: message,
      });
    }
  }

  const finishedAt = Math.floor(Date.now() / 1000);
  const report = await ingest.report({
    startedAt, finishedAt, trigger: "github-actions", sources: reports,
  });
  const totals = reports.reduce(
    (acc, r) => ({
      added: acc.added + (r.added ?? 0),
      downloaded: acc.downloaded + (r.downloaded ?? 0),
      failed: acc.failed + (r.failed ?? 0),
    }),
    { added: 0, downloaded: 0, failed: 0 },
  );
  log(
    `完成：report=${report.status} 新增节目 ${totals.added}，落盘 ${totals.downloaded}，` +
      `失败 ${totals.failed}，RSS 刷新 ${report.rssRefreshed} 个源`,
  );

  if (sources.length > 0 && reports.every((r) => !r.ok)) {
    process.exitCode = 1; // 全部源失败让 Actions 变红提醒
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error("fetcher 致命错误:", sanitize(e.message));
    process.exitCode = 1;
  });
}
