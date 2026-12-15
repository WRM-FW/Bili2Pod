import assert from "node:assert/strict";
import { test } from "node:test";

import {
  candidateCapForKeep,
  isOversizeAudio,
  isPaidVideo,
  roundRobinQueues,
  limitCandidates,
  MAX_EPISODES_PER_SOURCE,
  MAX_VIDEOS_PER_SOURCE,
  mixinKey,
  normalizeVideo,
  parseDurationString,
  sanitize,
  selectAudioStream,
  shouldSkipMultiPart,
  signWbi,
  takeEpisodePages,
} from "../scripts/fetch.mjs";

test("fetcher WBI 签名与 Worker 版一致（官方示例 mixin）", () => {
  const mixin = mixinKey(
    "7cd084941338484aae1ad9425b84077c",
    "4932caff0ff746eab6f01bf08b70ac45",
  );
  assert.equal(mixin, "ea1db124af3c7062474693fa704f4ff8");
  const signed = signWbi({ mid: 2, ps: 30 }, mixin, 1700000000);
  assert.equal(signed.wts, "1700000000");
  assert.match(signed.w_rid, /^[0-9a-f]{32}$/);
  assert.equal(signWbi({ ps: 30, mid: 2 }, mixin, 1700000000).w_rid, signed.w_rid);
});

test("fetcher 条目归一化与时长解析", () => {
  assert.deepEqual(
    normalizeVideo({ bvid: "BV1", aid: 1, title: "t", pic: "p", created: 100, length: "02:07" }),
    { bvid: "BV1", aid: 1, title: "t", description: "", cover: "p", pubdate: 100, duration: 127, paid: false },
  );
  assert.equal(parseDurationString("1:02:03"), 3723);
  assert.equal(parseDurationString(""), 0);
});

test("fetcher 音频流选择：最高 AAC，字段双命名兼容", () => {
  const stream = selectAudioStream([
    { baseUrl: "https://cdn/a", codecs: "mp4a.40.2", bandwidth: 66000 },
    { base_url: "https://cdn/b", backup_url: ["https://cdn/b2"], codecs: "mp4a.40.2", bandwidth: 95300 },
    { baseUrl: "https://cdn/c", codecs: "ec-3", bandwidth: 200000 },
  ]);
  assert.equal(stream.baseUrl, "https://cdn/b");
  assert.deepEqual(stream.backupUrls, ["https://cdn/b2"]);
  assert.equal(selectAudioStream([]), null);
  assert.equal(selectAudioStream(undefined), null);
});

test("fetcher 日志脱敏：去直链签名与长串凭证", () => {
  const out = sanitize(
    "GET https://cdn.example.com/a.m4a?e=abc&deadline=123 失败 SESSDATA=" + "x".repeat(80),
  );
  assert.ok(!out.includes("deadline"));
  assert.ok(!out.includes("x".repeat(80)));
  assert.match(out, /\[redacted\]/);
});

test("fetcher 抓取范围：每源最新15视频、12集候选截断", () => {
  assert.equal(MAX_VIDEOS_PER_SOURCE, 15);
  assert.equal(MAX_EPISODES_PER_SOURCE, 12);
  const items = Array.from({ length: 71 }, (_, i) => i);
  assert.deepEqual(limitCandidates(items), items.slice(0, 15));
  assert.deepEqual(takeEpisodePages([1, 2, 3, 4], 2), [1, 2]);
  assert.deepEqual(takeEpisodePages([1, 2], 0), []);
  assert.deepEqual(takeEpisodePages([1, 2], -1), []);
});

test("fetcher 稍后再看多 P 整条跳过，UP/收藏夹照常展开", () => {
  assert.equal(shouldSkipMultiPart("watchlater", 2), true);
  assert.equal(shouldSkipMultiPart("watchlater", 100), true);
  assert.equal(shouldSkipMultiPart("watchlater", 1), false);
  assert.equal(shouldSkipMultiPart("watchlater", 0), false);
  assert.equal(shouldSkipMultiPart("up", 5), false);
  assert.equal(shouldSkipMultiPart("fav", 5), false);
});

test("fetcher 候选上限按 keepLimit：全部不限，默认 12，自定义 N+2", () => {
  assert.equal(candidateCapForKeep(null), Infinity);
  assert.equal(candidateCapForKeep(undefined), 12);
  assert.equal(candidateCapForKeep(10), 12);
  assert.equal(candidateCapForKeep(30), 32);
});

test("fetcher 跳过判定：>100MB 超限、充电/付费识别、源间轮转", () => {
  assert.equal(isOversizeAudio(100_000_000), false);
  assert.equal(isOversizeAudio(100_000_001), true);
  assert.equal(isPaidVideo({ is_pay: 1 }), true);
  assert.equal(isPaidVideo({ rights: { ugc_pay: 1 } }), true);
  assert.equal(isPaidVideo({ rights: { pay: 1 } }), true);
  assert.equal(isPaidVideo({ title: "【充电专享】x" }), true);
  assert.equal(isPaidVideo({ title: "普通视频", rights: { pay: 0, ugc_pay: 0 } }), false);
  assert.deepEqual(
    roundRobinQueues([["a1", "a2", "a3"], ["b1"], ["c1", "c2"]]),
    ["a1", "b1", "c1", "a2", "c2", "a3"],
  );
});
