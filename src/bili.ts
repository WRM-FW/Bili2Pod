// B 站 API 客户端。
//
// 已真实验证（2026-12-12 沙箱无登录态，见 FEASIBILITY-BILI.md）：
//   finger/spi 取 buvid、nav 取 WBI 密钥、space/wbi/arc/search（ps=30）、
//   web-interface/card、web-interface/view、player/wbi/playurl fnval=16。
// 未经真实 Cookie 验证（待阶段 1B 用用户 Cookie 验证，字段映射做防御式解析）：
//   收藏夹列表/资源、稍后再看、nav 登录态字段。
//
// 风控处置（实测）：-352/-799/HTTP 412 间歇出现，间隔数秒+退避可恢复；
// -403 为签名失效，刷新 WBI 密钥重签。请求间隔 >=1.2s。

import { md5 } from "./md5.ts";
import { getSetting, setSetting } from "./store.ts";
import type {
  AudioStreamInfo,
  BiliPage,
  BiliVideoItem,
  Env,
} from "./types.ts";
import { nowSeconds, parseDurationString } from "./util.ts";

const API = "https://api.bilibili.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MIN_INTERVAL_MS = 1200;
const MAX_RETRIES = 3;

export class BiliError extends Error {
  code: number;
  kind: "risk" | "auth" | "sign" | "param" | "network" | "unknown";
  constructor(code: number, message: string, kind: BiliError["kind"]) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

function classify(code: number): BiliError["kind"] {
  if (code === -352 || code === -799 || code === 412) return "risk";
  if (code === -101 || code === -111) return "auth";
  if (code === -403) return "sign";
  if (code === -400) return "param";
  return "unknown";
}

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export function mixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((i) => raw[i]).join("").slice(0, 32);
}

/** WBI 签名：加 wts、过滤 !'()*、按键排序编码、拼 mixin_key 后 MD5。 */
export function signWbi(
  params: Record<string, string | number>,
  mixin: string,
  wts: number = nowSeconds(),
): Record<string, string> {
  const all: Record<string, string> = {};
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface BiliResponse<T> {
  code: number;
  message?: string;
  data: T;
}

export interface NavData {
  isLogin?: boolean;
  uname?: string;
  mid?: number;
}

export interface LoginCheck {
  loggedIn: boolean;
  uname: string | null;
  mid: number | null;
  /** 风控/网络等原因无法判定登录态（不等于 Cookie 失效） */
  inconclusive: boolean;
  status: number | null;
  code: number | null;
  message: string | null;
}

/** nav 响应 -> 登录判定。412/-352/-799/非 JSON 为 inconclusive。 */
export function interpretNavLogin(
  status: number,
  json: BiliResponse<NavData> | null,
): LoginCheck {
  const code = json?.code ?? null;
  if (status === 412 || code === -352 || code === -799 || !json) {
    return {
      loggedIn: false,
      uname: null,
      mid: null,
      inconclusive: true,
      status,
      code,
      message:
        json?.message ||
        (status === 412
          ? "HTTP 412 风控拦截"
          : `校验请求异常 HTTP ${status}${code !== null ? ` code=${code}` : " 非 JSON 响应"}`),
    };
  }
  if (json.code === 0 && json.data?.isLogin) {
    return {
      loggedIn: true,
      uname: json.data.uname ?? null,
      mid: json.data.mid ?? null,
      inconclusive: false,
      status,
      code,
      message: null,
    };
  }
  if (json.code === 0 || json.code === -101) {
    // 明确未登录
    return {
      loggedIn: false,
      uname: null,
      mid: null,
      inconclusive: false,
      status,
      code,
      message: json.message || "未登录",
    };
  }
  return {
    loggedIn: false,
    uname: null,
    mid: null,
    inconclusive: true,
    status,
    code,
    message: json.message || `校验请求异常 code=${json.code}`,
  };
}

export class BiliClient {
  private env: Env;
  private cookie: string | null;
  private buvid: string | null = null;
  private mixin: string | null = null;
  private lastRequestAt = 0;

  constructor(env: Env, cookie: string | null) {
    this.env = env;
    this.cookie = cookie;
  }

  private async throttle(): Promise<void> {
    const wait = this.lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private headers(referer: string): HeadersInit {
    const parts: string[] = [];
    if (this.buvid) parts.push(this.buvid);
    if (this.cookie) parts.push(this.cookie);
    const h: Record<string, string> = {
      "User-Agent": UA,
      Referer: referer,
      Accept: "application/json, text/plain, */*",
    };
    if (parts.length) h.Cookie = parts.join("; ");
    return h;
  }

  /** buvid3/buvid4 设备指纹，缓存进 D1 settings（7 天刷新） */
  async ensureBuvid(): Promise<void> {
    if (this.buvid) return;
    const cached = await getSetting(this.env, "buvid");
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as { v: string; at: number };
        if (nowSeconds() - parsed.at < 7 * 86400) {
          this.buvid = parsed.v;
          return;
        }
      } catch { /* 缓存损坏则重新获取 */ }
    }
    await this.throttle();
    try {
      const res = await fetch(`${API}/x/frontend/finger/spi`, {
        headers: this.headers("https://www.bilibili.com/"),
      });
      const json = (await res.json()) as BiliResponse<{ b_3: string; b_4: string }>;
      if (json.code !== 0 || !json.data?.b_3) throw new Error(`spi code=${json.code} status=${res.status}`);
      this.buvid = `buvid3=${json.data.b_3}; buvid4=${json.data.b_4}`;
    } catch {
      // Workers 出口 IP 下 spi 可能被风控（2026-12-12 生产实测）；buvid 只是设备
      // 指纹 cookie，本地生成同格式值兜底，不阻断后续接口。
      this.buvid = `buvid3=${crypto.randomUUID().toUpperCase()}infoc`;
    }
    await setSetting(
      this.env,
      "buvid",
      JSON.stringify({ v: this.buvid, at: nowSeconds() }),
    );
  }

  /** WBI mixin key，缓存 6 小时；force 时强制刷新（签名 -403 后） */
  async ensureMixin(force = false): Promise<string> {
    if (this.mixin && !force) return this.mixin;
    if (!force) {
      const cached = await getSetting(this.env, "wbi_mixin");
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { v: string; at: number };
          if (nowSeconds() - parsed.at < 6 * 3600) {
            this.mixin = parsed.v;
            return parsed.v;
          }
        } catch { /* 重新获取 */ }
      }
    }
    await this.ensureBuvid();
    await this.throttle();
    const res = await fetch(`${API}/x/web-interface/nav`, {
      headers: this.headers("https://www.bilibili.com/"),
    });
    let json: BiliResponse<{
      wbi_img?: { img_url: string; sub_url: string };
    }> | null = null;
    try {
      json = (await res.json()) as BiliResponse<{
        wbi_img?: { img_url: string; sub_url: string };
      }>;
    } catch { /* 412 风控页为非 JSON，下面按 HTTP 状态抛错保留原文 */ }
    // 未登录 code=-101 但 wbi_img 正常返回（实测）
    const img = json?.data?.wbi_img;
    if (!img) {
      const code = json?.code ?? res.status;
      throw new BiliError(
        code,
        json?.message || `获取 WBI 密钥失败 HTTP ${res.status}${json ? ` code=${json.code}` : " 非 JSON 响应"}`,
        classify(code),
      );
    }
    const keyOf = (url: string) =>
      url.split("/").pop()?.split(".")[0] ?? "";
    this.mixin = mixinKey(keyOf(img.img_url), keyOf(img.sub_url));
    await setSetting(
      this.env,
      "wbi_mixin",
      JSON.stringify({ v: this.mixin, at: nowSeconds() }),
    );
    return this.mixin;
  }

  private async request<T>(
    path: string,
    params: Record<string, string | number>,
    referer: string,
    signed: boolean,
  ): Promise<T> {
    await this.ensureBuvid();
    let lastErr: BiliError | null = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(2000 * 2 ** (attempt - 1)); // 2s/4s/8s 退避
      const finalParams = signed
        ? signWbi(params, await this.ensureMixin(attempt > 0 && lastErr?.kind === "sign"))
        : Object.fromEntries(
            Object.entries(params).map(([k, v]) => [k, String(v)]),
          );
      const qs = new URLSearchParams(finalParams).toString();
      await this.throttle();
      let res: Response;
      try {
        res = await fetch(`${API}${path}?${qs}`, {
          headers: this.headers(referer),
        });
      } catch (e) {
        lastErr = new BiliError(0, `网络错误: ${(e as Error).message}`, "network");
        continue;
      }
      if (res.status === 412) {
        lastErr = new BiliError(412, "HTTP 412 风控拦截", "risk");
        continue;
      }
      let json: BiliResponse<T>;
      try {
        json = (await res.json()) as BiliResponse<T>;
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
      // 参数/登录类错误重试无意义
      if (lastErr.kind === "param" || lastErr.kind === "auth") break;
    }
    throw lastErr ?? new BiliError(0, "请求失败", "unknown");
  }

  /**
   * 校验登录态：nav isLogin/uname。
   * Workers 出口 IP 可能被 B 站 412/-352/-799 风控，此时无法判定 Cookie
   * 是否有效，返回 inconclusive=true，调用方应先保存、待同步时再验证，
   * 不能把风控误判为 Cookie 失效而拒绝保存。
   */
  async checkLogin(): Promise<LoginCheck> {
    try {
      await this.ensureBuvid();
      await this.throttle();
      const res = await fetch(`${API}/x/web-interface/nav`, {
        headers: this.headers("https://www.bilibili.com/"),
      });
      let json: BiliResponse<NavData> | null = null;
      try {
        json = (await res.json()) as BiliResponse<NavData>;
      } catch { /* 412 风控页为非 JSON */ }
      return interpretNavLogin(res.status, json);
    } catch (e) {
      return {
        loggedIn: false,
        uname: null,
        mid: null,
        inconclusive: true,
        status: null,
        code: null,
        message: `网络错误: ${(e as Error).message}`,
      };
    }
  }

  /** UP 主信息（昵称/头像），无需签名（实测） */
  async upInfo(mid: string): Promise<{ name: string; face: string }> {
    const data = await this.request<{
      card: { name: string; face: string };
    }>(
      "/x/web-interface/card",
      { mid, photo: "true" },
      `https://space.bilibili.com/${mid}`,
      false,
    );
    return { name: data.card?.name ?? `UP ${mid}`, face: data.card?.face ?? "" };
  }

  /** UP 主投稿按最新优先分页拉取，直到凑够 maxVideos（全部拉取时 Infinity 拉完）。 */
  async upVideos(mid: string, maxVideos = 15): Promise<BiliVideoItem[]> {
    const items: BiliVideoItem[] = [];
    for (let pn = 1; items.length < maxVideos; pn++) {
      const data = await this.request<{
        list?: { vlist?: Array<Record<string, unknown>> };
        page?: { count?: number };
      }>(
        "/x/space/wbi/arc/search",
        {
          mid,
          ps: 30,
          tid: 0,
          pn,
          keyword: "",
          order: "pubdate",
          platform: "web",
          web_location: 1550101,
          order_avoided: "true",
        },
        `https://space.bilibili.com/${mid}/video`,
        true,
      );
      const vlist = data.list?.vlist ?? [];
      for (const v of vlist) items.push(normalizeVideo(v));
      const count = data.page?.count ?? 0;
      if (vlist.length === 0 || pn * 30 >= count) break;
    }
    return items.slice(0, maxVideos);
  }

  /** 视频详情与分 P（实测无需签名） */
  async videoPages(bvid: string): Promise<{
    aid: number | null;
    title: string;
    desc: string;
    pic: string;
    pubdate: number;
    pages: BiliPage[];
  }> {
    const data = await this.request<{
      aid?: number;
      title?: string;
      desc?: string;
      pic?: string;
      pubdate?: number;
      pages?: Array<{ cid: number; page: number; part: string; duration: number }>;
    }>(
      "/x/web-interface/view",
      { bvid },
      `https://www.bilibili.com/video/${bvid}`,
      false,
    );
    return {
      aid: data.aid ?? null,
      title: data.title ?? "",
      desc: data.desc ?? "",
      pic: data.pic ?? "",
      pubdate: data.pubdate ?? 0,
      pages: (data.pages ?? []).map((p) => ({
        cid: p.cid,
        page: p.page,
        part: p.part ?? "",
        duration: p.duration ?? 0,
      })),
    };
  }

  /**
   * DASH 音频流（fnval=16，实测三档 AAC）。选最高 bandwidth 的 AAC（mp4a）。
   * baseUrl 约 2 小时过期，拿到后立即下载/转发，勿长期存库。
   */
  async audioStream(bvid: string, cid: number): Promise<AudioStreamInfo> {
    const data = await this.request<{
      dash?: {
        audio?: Array<{
          baseUrl?: string;
          base_url?: string;
          backupUrl?: string[];
          backup_url?: string[];
          codecs?: string;
          bandwidth?: number;
          mimeType?: string;
          mime_type?: string;
        }>;
      };
    }>(
      "/x/player/wbi/playurl",
      { bvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 1, platform: "web" },
      `https://www.bilibili.com/video/${bvid}`,
      true,
    );
    const audios = (data.dash?.audio ?? [])
      .map((a) => ({
        baseUrl: a.baseUrl ?? a.base_url ?? "",
        backupUrls: a.backupUrl ?? a.backup_url ?? [],
        codecs: a.codecs ?? "",
        bandwidth: a.bandwidth ?? 0,
        mimeType: a.mimeType ?? a.mime_type ?? "audio/mp4",
      }))
      .filter((a) => a.baseUrl);
    if (audios.length === 0) {
      throw new BiliError(0, "playurl 未返回音频流", "unknown");
    }
    const aac = audios.filter((a) => a.codecs.startsWith("mp4a"));
    const pool = aac.length ? aac : audios;
    pool.sort((x, y) => y.bandwidth - x.bandwidth);
    return pool[0];
  }

  /**
   * 我的收藏夹列表。⚠️ 未经真实 Cookie 验证：接口
   * x/v3/fav/folder/created/list-all?up_mid= 为社区文档记载，
   * 字段防御式解析，待阶段 1B 验证后修正。
   */
  async favoriteFolders(
    mid: number,
  ): Promise<Array<{ id: string; title: string; count: number }>> {
    const data = await this.request<{
      list?: Array<{ id?: number; title?: string; media_count?: number }>;
    }>(
      "/x/v3/fav/folder/created/list-all",
      { up_mid: mid },
      `https://space.bilibili.com/${mid}/favlist`,
      false,
    );
    return (data.list ?? [])
      .filter((f) => f.id)
      .map((f) => ({
        id: String(f.id),
        title: f.title ?? `收藏夹 ${f.id}`,
        count: f.media_count ?? 0,
      }));
  }

  /**
   * 收藏夹内视频，ps=20 分页。⚠️ 未经真实 Cookie 验证：
   * x/v3/fav/resource/list?media_id=&pn=&ps=&order=mtime，
   * medias[] 字段（bvid/title/cover/intro/pubtime/duration）防御式解析。
   */
  async favoriteVideos(mediaId: string, maxVideos = 15): Promise<BiliVideoItem[]> {
    const items: BiliVideoItem[] = [];
    for (let pn = 1; items.length < maxVideos; pn++) {
      const data = await this.request<{
        medias?: Array<Record<string, unknown>> | null;
        has_more?: boolean;
      }>(
        "/x/v3/fav/resource/list",
        { media_id: mediaId, pn, ps: 20, order: "mtime", platform: "web" },
        "https://www.bilibili.com/",
        false,
      );
      const medias = data.medias ?? [];
      for (const m of medias) items.push(normalizeVideo(m));
      if (!data.has_more || medias.length === 0) break;
    }
    return items.filter((i) => i.bvid).slice(0, maxVideos);
  }

  /**
   * 稍后再看完整列表。⚠️ 未经真实 Cookie 验证：
   * x/v2/history/toview 返回 data.list[]（bvid/title/pic/desc/pubdate/duration），
   * 社区文档记载无分页参数一次返回全部，防御式解析，待阶段 1B 验证。
   */
  async watchLater(): Promise<BiliVideoItem[]> {
    const data = await this.request<{
      list?: Array<Record<string, unknown>>;
    }>("/x/v2/history/toview", {}, "https://www.bilibili.com/watchlater", false);
    return (data.list ?? []).map(normalizeVideo).filter((i) => i.bvid); // 稍后再看全部条目，不截断
  }
}

/** 不同列表接口字段名不一，统一归一化（防御式，缺字段给默认值） */
export function normalizeVideo(v: Record<string, unknown>): BiliVideoItem {
  const str = (x: unknown) => (typeof x === "string" ? x : "");
  const num = (x: unknown) => (typeof x === "number" ? x : 0);
  const durationRaw = v.duration ?? v.length;
  return {
    bvid: str(v.bvid),
    aid: typeof v.aid === "number" ? v.aid : typeof v.id === "number" ? v.id : null,
    title: str(v.title),
    description: str(v.description ?? v.desc ?? v.intro),
    cover: str(v.pic ?? v.cover),
    pubdate: num(v.created ?? v.pubdate ?? v.pubtime ?? v.fav_time),
    duration:
      typeof durationRaw === "number"
        ? durationRaw
        : parseDurationString(str(durationRaw)),
  };
}
