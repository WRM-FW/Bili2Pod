import assert from "node:assert/strict";
import { test } from "node:test";

import { interpretNavLogin, mixinKey, normalizeVideo, signWbi } from "../src/bili.ts";
import { md5 } from "../src/md5.ts";
import { buildRssXml, rssLimitForKeep } from "../src/rss.ts";
import type { SourceRow } from "../src/types.ts";
import {
  cachePriorityForSourceType,
  candidateCapForKeep,
  decryptText,
  deriveToken,
  encryptText,
  expiresAtFrom,
  formatDuration,
  isExpired,
  parseDurationString,
  parseRange,
  parseFavInput,
  parseKeepLimit,
  parseUpInput,
  sourceEpisodeOrderBy,
} from "../src/util.ts";

test("MD5 标准向量", () => {
  assert.equal(md5(""), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5("abc"), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(
    md5("The quick brown fox jumps over the lazy dog"),
    "9e107d9d372bb6826bd81d3542a419d6",
  );
  // 跨 64 字节块
  assert.equal(md5("a".repeat(1000)), "cabe45dcc9ae5b66ba86600cca6b8ba8");
});

test("WBI mixin key 与签名确定性", () => {
  const img = "7cd084941338484aae1ad9425b84077c";
  const sub = "4932caff0ff746eab6f01bf08b70ac45";
  const mixin = mixinKey(img, sub);
  assert.equal(mixin.length, 32);
  // 官方文档示例的 mixin key
  assert.equal(mixin, "ea1db124af3c7062474693fa704f4ff8");
  const signed = signWbi({ mid: 2, ps: 30 }, mixin, 1700000000);
  assert.equal(signed.wts, "1700000000");
  assert.match(signed.w_rid, /^[0-9a-f]{32}$/);
  const again = signWbi({ ps: 30, mid: 2 }, mixin, 1700000000);
  assert.equal(signed.w_rid, again.w_rid); // 参数顺序无关
  const filtered = signWbi({ keyword: "a!'()*b" }, mixin, 1700000000);
  assert.equal(filtered.keyword, "ab"); // 特殊字符被过滤
});

test("token 派生：版本变化即撤销", async () => {
  const t1 = await deriveToken("secret", "src1", 1);
  const t1again = await deriveToken("secret", "src1", 1);
  const t2 = await deriveToken("secret", "src1", 2);
  const other = await deriveToken("secret", "src2", 1);
  assert.equal(t1, t1again);
  assert.notEqual(t1, t2);
  assert.notEqual(t1, other);
  assert.equal(t1.length, 32);
});

test("Range 解析", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=100-", 1000), { start: 100, end: 999 });
  assert.deepEqual(parseRange("bytes=-50", 1000), { start: 950, end: 999 });
  assert.deepEqual(parseRange("bytes=0-9999", 1000), { start: 0, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), null); // 不可满足
  assert.equal(parseRange("bytes=500-400", 1000), null);
  assert.equal(parseRange("bytes=-0", 1000), null);
  assert.equal(parseRange(null, 1000), null);
  assert.equal(parseRange("items=0-1", 1000), null);
});

test("30 天过期判定", () => {
  const fetched = 1700000000;
  const expires = expiresAtFrom(fetched);
  assert.equal(expires - fetched, 30 * 86400);
  assert.equal(isExpired(expires, expires - 1), false);
  assert.equal(isExpired(expires, expires), true);
  assert.equal(isExpired(null, expires + 99999), false);
});

test("时长解析与格式化", () => {
  assert.equal(parseDurationString("02:07"), 127);
  assert.equal(parseDurationString("1:02:03"), 3723);
  assert.equal(parseDurationString(""), 0);
  assert.equal(formatDuration(127), "2:07");
  assert.equal(formatDuration(3723), "1:02:03");
});

test("Cookie AES-GCM 加解密往返", async () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  const plain = "SESSDATA=abc123; bili_jct=xyz";
  const enc = await encryptText(key, plain);
  assert.notEqual(enc, plain);
  assert.equal(await decryptText(key, enc), plain);
  const wrongKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
  await assert.rejects(decryptText(wrongKey, enc));
});

test("UP 输入解析", () => {
  assert.equal(parseUpInput("12345"), "12345");
  assert.equal(parseUpInput("https://space.bilibili.com/67890/video"), "67890");
  assert.equal(parseUpInput("not-a-uid"), null);
});

test("收藏夹输入解析（media_id ≠ UID ≠ fid）", () => {
  assert.equal(parseFavInput("465326483"), "465326483");
  assert.equal(
    parseFavInput("https://space.bilibili.com/431068283/favlist?fid=4653264"),
    "465326483",
  );
  assert.equal(parseFavInput("https://www.bilibili.com/list/ml465326483?media_id=465326483"), "465326483");
  assert.equal(parseFavInput("not-a-fav"), null);
});

test("视频条目归一化（多接口字段）", () => {
  const up = normalizeVideo({
    bvid: "BV1", aid: 1, title: "t", description: "d", pic: "p",
    created: 100, length: "02:07",
  });
  assert.deepEqual(up, {
    bvid: "BV1", aid: 1, title: "t", description: "d", cover: "p",
    pubdate: 100, duration: 127,
  });
  const fav = normalizeVideo({
    bvid: "BV2", id: 2, title: "t2", intro: "i", cover: "c",
    pubtime: 200, duration: 60,
  });
  assert.equal(fav.description, "i");
  assert.equal(fav.pubdate, 200);
  assert.equal(fav.duration, 60);
});

test("RSS 生成：guid 稳定、enclosure 真实大小、itunes:block", () => {
  const source: SourceRow = {
    id: "src1", type: "up", external_id: "2", title: "测试<UP>",
    cover: "https://i0.hdslb.com/x.jpg", enabled: 1, token_version: 1,
    created_at: 0, last_sync_at: null, last_error: null,
  };
  const xml = buildRssXml(
    source,
    [{
      episode_id: "ep1", audio_id: "au1", bvid: "BV18eyUzJEHm", cid: 123,
      title: "标题 & 符号", description: "简介", cover: "https://i0.hdslb.com/y.jpg",
      pubdate: 1700000000, added_at: 1700003600, duration: 127, size: 1504137,
    }],
    "https://bili2pod.example.workers.dev",
    "tok123",
  );
  assert.match(xml, /<itunes:block>Yes<\/itunes:block>/);
  assert.match(xml, /<guid isPermaLink="false">BV18eyUzJEHm:123<\/guid>/);
  assert.match(xml, /length="1504137" type="audio\/x-m4a"/);
  assert.match(xml, /\/a\/src1\/tok123\/au1\.m4a/);
  assert.match(xml, /<itunes:duration>2:07<\/itunes:duration>/);
  assert.match(xml, /测试&lt;UP&gt;/);
  assert.match(xml, /标题 &amp; 符号/);
  assert.match(xml, /<pubDate>Tue, 14 Nov 2023 22:13:20 GMT<\/pubDate>/);
  assert.match(xml, /<itunes:image href="https:\/\/bili2pod\.example\.workers\.dev\/img\?u=https%3A%2F%2Fi0\.hdslb\.com%2Fx\.jpg"\/>/);
  assert.match(xml, /<itunes:image href="https:\/\/bili2pod\.example\.workers\.dev\/img\?u=https%3A%2F%2Fi0\.hdslb\.com%2Fy\.jpg"\/>/);
  assert.match(xml, /<itunes:category text="Leisure"\/>/);
  assert.match(xml, /<itunes:summary>/);
  assert.match(xml, /<itunes:owner>/);
  assert.match(xml, /<language>zh-CN<\/language>/);
  assert.match(xml, /<itunes:email>owner@example\.com<\/itunes:email>/);
  assert.match(xml, /<itunes:type>episodic<\/itunes:type>/);
  assert.match(xml, /<atom:link href="https:\/\/bili2pod\.example\.workers\.dev\/rss\/src1\/tok123\.xml" rel="self"/);
  assert.match(xml, /<itunes:episodeType>full<\/itunes:episodeType>/);
  assert.match(xml, /<description>简介\n\n原视频：https:\/\/www\.bilibili\.com\/video\/BV18eyUzJEHm<\/description>/);
  assert.match(xml, /<itunes:summary>简介\n\n原视频：https:\/\/www\.bilibili\.com\/video\/BV18eyUzJEHm<\/itunes:summary>/);
  assert.match(xml, /bili2pod-rss-v15/);
  assert.doesNotMatch(xml, /\/cover\//);
});

test("KV 缓存优先级：收藏夹/稍后再看先于 UP", () => {
  assert.ok(cachePriorityForSourceType("fav") < cachePriorityForSourceType("up"));
  assert.ok(cachePriorityForSourceType("watchlater") < cachePriorityForSourceType("up"));
  assert.equal(cachePriorityForSourceType("fav"), cachePriorityForSourceType("watchlater"));
});

test("nav 登录判定：风控 inconclusive、明确未登录才失效", () => {
  const ok = interpretNavLogin(200, { code: 0, data: { isLogin: true, uname: "u", mid: 1 } });
  assert.equal(ok.loggedIn, true);
  assert.equal(ok.inconclusive, false);
  const out = interpretNavLogin(200, { code: 0, data: { isLogin: false } });
  assert.equal(out.loggedIn, false);
  assert.equal(out.inconclusive, false);
  for (const [status, json] of [
    [412, null],
    [200, { code: -352, message: "风控", data: {} }],
    [200, { code: -799, message: "请求频繁", data: {} }],
    [503, null],
  ] as const) {
    const r = interpretNavLogin(status, json);
    assert.equal(r.loggedIn, false);
    assert.equal(r.inconclusive, true);
    assert.equal(r.status, status);
  }
});

test("排序：UP 按发布时间，稍后再看/收藏夹按加入时间", () => {
  assert.match(sourceEpisodeOrderBy("up"), /^e\.pubdate DESC/);
  assert.equal(
    sourceEpisodeOrderBy("watchlater"),
    "se.added_at DESC, se.rowid ASC, e.pubdate DESC",
  );
  assert.equal(sourceEpisodeOrderBy("fav"), sourceEpisodeOrderBy("watchlater"));
});

test("RSS pubDate：稍后再看用加入时间，UP 用发布时间", () => {
  const ep = {
    episode_id: "ep1", audio_id: "au1", bvid: "BV1", cid: 1,
    title: "旧视频", description: "", cover: "",
    pubdate: 1700000000, added_at: 1700003600, duration: 60, size: 100,
  };
  const base: SourceRow = {
    id: "src1", type: "watchlater", external_id: "watchlater", title: "稍后再看",
    cover: "", enabled: 1, token_version: 1, keep_limit: null,
    created_at: 0, last_sync_at: null, last_error: null,
  };
  const wl = buildRssXml(base, [ep], "https://example.com", "tok");
  assert.match(wl, /<pubDate>Tue, 14 Nov 2023 23:13:20 GMT<\/pubDate>/);
  assert.match(wl, /podcast-cover\.jpg\?v=5/);
  assert.doesNotMatch(wl, /watchlater-(logo|cover)/);
  const up = buildRssXml({ ...base, type: "up" }, [ep], "https://example.com", "tok");
  assert.match(up, /<pubDate>Tue, 14 Nov 2023 22:13:20 GMT<\/pubDate>/);
});

test("保留集数：默认10、全部、自定义与非法输入", () => {
  assert.deepEqual(parseKeepLimit(undefined), { ok: true, value: 10 });
  assert.deepEqual(parseKeepLimit(null), { ok: true, value: null });
  assert.deepEqual(parseKeepLimit("all"), { ok: true, value: null });
  assert.deepEqual(parseKeepLimit(25), { ok: true, value: 25 });
  assert.deepEqual(parseKeepLimit("5"), { ok: true, value: 5 });
  assert.equal(parseKeepLimit(0).ok, false);
  assert.equal(parseKeepLimit(-3).ok, false);
  assert.equal(parseKeepLimit(1.5).ok, false);
  assert.equal(parseKeepLimit("abc").ok, false);
  assert.equal(parseKeepLimit(10001).ok, false);
});

test("RSS/候选上限按 keep_limit：全部不限，N 集 RSS + 10 缓冲候选", () => {
  assert.equal(rssLimitForKeep(null), -1);
  assert.equal(rssLimitForKeep(10), 10);
  assert.equal(rssLimitForKeep(25), 25);
  assert.equal(rssLimitForKeep(undefined), 10);
  assert.equal(candidateCapForKeep(null), Infinity);
  assert.equal(candidateCapForKeep(10), 20);
  assert.equal(candidateCapForKeep(5), 15);
  assert.equal(candidateCapForKeep(undefined), 20);
});
