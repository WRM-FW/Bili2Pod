// RSS 2.0 + iTunes Podcast Namespace 生成与 D1 缓存（零 R2 依赖）。
// 同步后预生成存 D1 rss_cache 表，请求时只校验 token 后转发，
// 避免节目多时现拼 XML 吃掉免费档 10ms CPU。

import type { Env, SourceRow } from "./types.ts";
import {
  deriveToken,
  escapeXml,
  formatDuration,
  nowSeconds,
  rssLimitForKeep,
  sourceEpisodeOrderBy,
} from "./util.ts";

export interface RssEpisode {
  episode_id: string;
  audio_id: string;
  bvid: string;
  cid: number;
  title: string;
  description: string;
  cover: string;
  pubdate: number;
  added_at: number;
  duration: number;
  size: number;
}

/** RSS 集数上限：按每源 keep_limit（null=全部，默认 10）。-1 = SQLite 无上限。 */
export { rssLimitForKeep };

export async function rssEpisodes(
  env: Env,
  source: Pick<SourceRow, "id" | "type" | "keep_limit">,
): Promise<RssEpisode[]> {
  const { results } = await env.DB.prepare(
    `SELECT e.id AS episode_id, a.id AS audio_id, e.bvid, e.cid, e.title,
            e.description, e.cover, e.pubdate, se.added_at, e.duration, a.size
     FROM source_episodes se
     JOIN episodes e ON e.id = se.episode_id
     JOIN audio a ON a.episode_id = e.id AND a.status = 'ready'
     WHERE se.source_id = ?
     ORDER BY ${sourceEpisodeOrderBy(source.type)}
     LIMIT ?`,
  )
    .bind(source.id, rssLimitForKeep(source.keep_limit))
    .all<RssEpisode>();
  return results;
}

export function httpsUrl(url: string): string {
  return url.startsWith("http://") ? "https://" + url.slice(7) : url;
}

/** hdslb 图床有防盗链，后台与 Apple 直链都会被挡，统一走 Worker /img 代理。 */
export function proxiedImageUrl(origin: string, url: string): string {
  const u = httpsUrl(url);
  try {
    const parsed = new URL(u);
    if (parsed.hostname === "hdslb.com" || parsed.hostname.endsWith(".hdslb.com")) {
      return `${origin}/img?u=${encodeURIComponent(u)}`;
    }
  } catch { /* 非法 URL 原样返回 */ }
  return u;
}

/** RSS 内链固定域名：优先 PUBLIC_ORIGIN，避免经 workers.dev 请求时漂移。 */
export function publicOrigin(env: Env, fallback: string): string {
  return (env.PUBLIC_ORIGIN || fallback).replace(/\/$/, "");
}

export function buildRssXml(
  source: SourceRow,
  episodes: RssEpisode[],
  origin: string,
  token: string,
  ownerEmail = "owner@example.com",
): string {
  // 稍后再看用专属声波图标（1400x1400）；其余源优先源封面（UP 头像），无封面用默认图。
  const cover = source.type === "watchlater"
    ? `${origin}/watchlater-cover.jpg?v=1`
    : source.cover ? proxiedImageUrl(origin, source.cover) : `${origin}/podcast-cover.jpg?v=4`;
  const rssUrl = `${origin}/rss/${source.id}/${token}.xml`;
  const title = source.title || "Bili2Pod";
  const summary = `${title} - Bili2Pod 私人播客`;
  const items = episodes
    .map((ep) => {
      const audioUrl = `${origin}/a/${source.id}/${token}/${ep.audio_id}.m4a`;
      // 收藏夹/稍后再看 pubDate 用加入时间，Apple 按加入先后排新集在前；UP 用发布时间
      const pubTs = source.type === "up" ? ep.pubdate : ep.added_at || ep.pubdate;
      const pub = new Date(pubTs * 1000).toUTCString();
      const desc = `${ep.description || ep.title}\n\n原视频：https://www.bilibili.com/video/${ep.bvid}`;
      return `    <item>
      <title>${escapeXml(ep.title)}</title>
      <description>${escapeXml(desc)}</description>
      <itunes:summary>${escapeXml(desc)}</itunes:summary>
      <guid isPermaLink="false">${escapeXml(ep.bvid)}:${ep.cid}</guid>
      <pubDate>${pub}</pubDate>
      <enclosure url="${escapeXml(audioUrl)}" length="${ep.size}" type="audio/x-m4a"/>
      <itunes:duration>${formatDuration(ep.duration)}</itunes:duration>
      <itunes:episodeType>full</itunes:episodeType>
      <itunes:explicit>false</itunes:explicit>
      <itunes:image href="${escapeXml(ep.cover ? proxiedImageUrl(origin, ep.cover) : cover)}"/>
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- bili2pod-rss-v13 -->
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>https://www.bilibili.com/</link>
    <atom:link href="${escapeXml(rssUrl)}" rel="self" type="application/rss+xml"/>
    <description>${escapeXml(summary)}</description>
    <language>zh-CN</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <image>
      <url>${escapeXml(cover)}</url>
      <title>${escapeXml(title)}</title>
      <link>https://www.bilibili.com/</link>
    </image>
    <itunes:author>Bili2Pod</itunes:author>
    <itunes:summary>${escapeXml(summary)}</itunes:summary>
    <itunes:owner>
      <itunes:name>Bili2Pod</itunes:name>
      <itunes:email>${escapeXml(ownerEmail)}</itunes:email>
    </itunes:owner>
    <itunes:image href="${escapeXml(cover)}"/>
    <itunes:category text="Leisure"/>
    <itunes:type>episodic</itunes:type>
    <itunes:block>Yes</itunes:block>
    <itunes:explicit>false</itunes:explicit>
${items}
  </channel>
</rss>
`;
}

/** 生成并缓存到 D1 rss_cache；返回 XML。origin/token 变化时需重新生成。 */
export async function regenerateRss(
  env: Env,
  source: SourceRow,
  origin: string,
): Promise<string> {
  origin = publicOrigin(env, origin);
  const token = await deriveToken(env.TOKEN_SECRET, source.id, source.token_version);
  const episodes = await rssEpisodes(env, source);
  const xml = buildRssXml(source, episodes, origin, token, env.OWNER_EMAIL);
  await env.DB.prepare(
    `INSERT INTO rss_cache (source_id, origin, token_version, xml, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source_id) DO UPDATE SET
       origin = excluded.origin,
       token_version = excluded.token_version,
       xml = excluded.xml,
       updated_at = excluded.updated_at`,
  )
    .bind(source.id, origin, source.token_version, xml, nowSeconds())
    .run();
  return xml;
}

/**
 * 读 D1 缓存 RSS：校验缓存的 origin/token_version 与当前一致才用，
 * 否则现生成并回写（域名或 token 轮换后自动修正）。
 */
export async function getRss(
  env: Env,
  source: SourceRow,
  origin: string,
): Promise<string> {
  origin = publicOrigin(env, origin);
  const cached = await env.DB.prepare(
    "SELECT origin, token_version, xml FROM rss_cache WHERE source_id = ?",
  )
    .bind(source.id)
    .first<{ origin: string; token_version: number; xml: string }>();
  if (
    cached &&
    cached.origin === origin &&
    cached.token_version === source.token_version &&
    cached.xml.includes("bili2pod-rss-v13")
  ) {
    return cached.xml;
  }
  return regenerateRss(env, source, origin);
}

/** 删除订阅源时清掉其 RSS 缓存（与源删除同批执行也可直接调此函数） */
export async function deleteRssCache(env: Env, sourceId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM rss_cache WHERE source_id = ?")
    .bind(sourceId)
    .run();
}
