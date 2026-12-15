export type StorageMode = "proxy" | "kv" | "r2";

export interface Env {
  DB: D1Database;
  /** 可选：仅 STORAGE_MODE=r2 时绑定（零绑卡定版默认不绑定 R2） */
  AUDIO?: R2Bucket;
  /** KV 音频缓存（免费 1GB，无需绑卡；proxy 默认模式下优先缓存新节目） */
  CACHE_KV?: KVNamespace;
  ASSETS: Fetcher;
  SYNC_WORKFLOW: Workflow<SyncParams>;
  /** proxy（默认，零绑卡代理+KV缓存）| kv（同 proxy）| r2（可选，需绑卡） */
  STORAGE_MODE?: string;
  /** RSS 内链固定公开域名，避免 workers.dev 漂移 */
  PUBLIC_ORIGIN?: string;
  /** RSS itunes:owner email（部署时注入，不写进仓库） */
  OWNER_EMAIL?: string;
  /** GitHub workflow_dispatch token（可选 secret；后台 D1 加密保存优先） */
  GH_DISPATCH_TOKEN?: string;
  ADMIN_TOKEN: string;
  TOKEN_SECRET: string;
  ENCRYPTION_KEY: string;
}

export function storageMode(env: Env): StorageMode {
  const m = (env.STORAGE_MODE ?? "proxy").toLowerCase();
  return m === "kv" || m === "r2" ? m : "proxy";
}

export interface SyncParams {
  trigger: "cron" | "manual";
  sourceId?: string;
}

export type SourceType = "up" | "fav" | "watchlater";

export interface SourceRow {
  id: string;
  type: SourceType;
  external_id: string;
  title: string;
  cover: string;
  enabled: number;
  token_version: number;
  /** 保留集数：null = 全部拉取；正整数 N = RSS 最新 N 集（候选 N+2） */
  keep_limit: number | null;
  created_at: number;
  last_sync_at: number | null;
  last_error: string | null;
}

export interface AggregateRow {
  id: string;
  title: string;
  /** https 图片 URL 封面（MCP/后台填写）；与 cover_r2_key 二选一 */
  cover_url: string;
  /** 后台上传封面的 R2 key；与 cover_url 二选一 */
  cover_r2_key: string | null;
  cover_mime: string | null;
  cover_updated_at: number | null;
  enabled: number;
  token_version: number;
  /** 聚合 RSS 可选总集数上限：null = 全部（默认，各频道集数之和） */
  episode_limit: number | null;
  created_at: number;
  updated_at: number;
}

export interface EpisodeRow {
  id: string;
  bvid: string;
  cid: number;
  aid: number | null;
  title: string;
  description: string;
  cover: string;
  pubdate: number;
  duration: number;
  created_at: number;
}

export interface AudioRow {
  id: string;
  episode_id: string;
  r2_key: string | null;
  size: number | null;
  mime: string | null;
  codec: string | null;
  bitrate: number | null;
  status: "pending" | "downloading" | "ready" | "failed" | "expired" | "skipped";
  fetched_at: number | null;
  expires_at: number | null;
  error: string | null;
  attempts: number;
  /** 音频副本实际存放处：proxy=未落盘仅元数据，kv/r2=有缓存副本 */
  storage: StorageMode;
  cached: number;
}

/** B 站视频条目（列表接口归一化后） */
export interface BiliVideoItem {
  bvid: string;
  aid: number | null;
  title: string;
  description: string;
  cover: string;
  pubdate: number; // Unix 秒
  duration: number; // 秒，0 表示未知
}

export interface BiliPage {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

export interface AudioStreamInfo {
  baseUrl: string;
  backupUrls: string[];
  codecs: string;
  bandwidth: number;
  mimeType: string;
}
