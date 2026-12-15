import assert from "node:assert/strict";
import { test } from "node:test";

import {
  audioR2Key,
  capacityAllows,
  isPlaceholderTitle,
  validateAudioStatusInput,
  validateEpisodeInput,
  validateReport,
} from "../src/ingest.ts";

const GB = 1024 * 1024 * 1024;

test("ingest 节目校验：合法条目归一化", () => {
  const r = validateEpisodeInput({
    bvid: "BV18eyUzJEHm", cid: 123, aid: 456, title: "t",
    description: "d", cover: "https://i0.hdslb.com/x.jpg",
    pubdate: 1700000000, duration: 127,
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.bvid, "BV18eyUzJEHm");
    assert.equal(r.value.cid, 123);
    assert.equal(r.value.aid, 456);
  }
});

test("ingest 节目校验：非法 bvid/cid 拒绝，缺字段给默认值", () => {
  assert.equal(validateEpisodeInput({ bvid: "bad", cid: 1 }).ok, false);
  assert.equal(validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 0 }).ok, false);
  assert.equal(validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 1.5 }).ok, false);
  assert.equal(validateEpisodeInput(null).ok, false);
  const minimal = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: "9" });
  assert.equal(minimal.ok, true);
  if (minimal.ok) {
    assert.equal(minimal.value.title, "");
    assert.equal(minimal.value.aid, null);
    assert.equal(minimal.value.pubdate, 0);
  }
});

test("ingest 容量守卫：9GB 上限、替换扣除旧副本", () => {
  assert.equal(capacityAllows(0, 100), true);
  assert.equal(capacityAllows(9 * GB - 100, 100), true); // 恰好到上限
  assert.equal(capacityAllows(9 * GB - 100, 101), false);
  assert.equal(capacityAllows(9 * GB, 1), false);
  // 重传同集：旧副本 200 扣除后可容纳 200
  assert.equal(capacityAllows(9 * GB, 200, 200), true);
  assert.equal(capacityAllows(9 * GB, 201, 200), false);
});

test("ingest R2 key 与占位标题判定", () => {
  assert.equal(audioR2Key("BV18eyUzJEHm", 123), "audio/BV18eyUzJEHm-123.m4a");
  assert.equal(isPlaceholderTitle("UP 2"), true);
  assert.equal(isPlaceholderTitle("收藏夹 12345"), true);
  assert.equal(isPlaceholderTitle(""), true);
  assert.equal(isPlaceholderTitle("某UP主"), false);
  assert.equal(isPlaceholderTitle("稍后再看"), false);
});

test("ingest report 校验：过滤非法源条目", () => {
  const r = validateReport({
    startedAt: 100, finishedAt: 200, trigger: "github-actions",
    sources: [
      { sourceId: "a", ok: true },
      { sourceId: "b", ok: false, error: "412" },
      { ok: true },
      "junk",
      { sourceId: "c", ok: "yes" },
    ],
  });
  assert.ok(r);
  assert.equal(r.startedAt, 100);
  assert.equal(r.sources.length, 2);
  assert.equal(validateReport(null), null);
  assert.equal(validateReport("x"), null);
  const empty = validateReport({});
  assert.ok(empty);
  assert.deepEqual(empty.sources, []);
  assert.equal(empty.trigger, "actions");
});

test("ingest position 校验：合法位置保留，非法置 null", () => {
  const ok = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 1, position: 0 });
  assert.equal(ok.ok && ok.value.position, 0);
  const bad = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 1, position: -1 });
  assert.equal(bad.ok && bad.value.position, null);
  const none = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 1 });
  assert.equal(none.ok && none.value.position, null);
});

test("ingest 排序基准：orderBase 固定不随下载耗时漂移", async () => {
  const { orderAddedAt } = await import("../src/ingest.ts");
  const base = 1700000000;
  // 后处理集 ingest 时 now 已晚 10 分钟，added_at 仍按 base-position
  assert.equal(orderAddedAt(base, 0, base + 600), base);
  assert.equal(orderAddedAt(base, 5, base + 600), base - 5);
  assert.ok(orderAddedAt(base, 0, base + 600) > orderAddedAt(base, 5, base + 60));
  // 非法/过旧/未来 orderBase 回退 now
  assert.equal(orderAddedAt(undefined, 3, base), base - 3);
  assert.equal(orderAddedAt(base - 8 * 86400, 3, base), base - 3);
  assert.equal(orderAddedAt(base + 3600, 3, base), base - 3);
});

test("ingest 跳过/失败回写校验与付费标记", () => {
  const skip = validateAudioStatusInput({
    bvid: "BV18eyUzJEHm", cid: 9, status: "skipped",
    error: "体积超限（>100MB）", size: 200_000_000,
  });
  assert.equal(skip.ok && skip.value.status, "skipped");
  assert.equal(skip.ok && skip.value.size, 200_000_000);
  assert.equal(validateAudioStatusInput({ bvid: "BV18eyUzJEHm", cid: 9, status: "ready" }).ok, false);
  const paid = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 9, skipReason: "paid" });
  assert.equal(paid.ok && paid.value.skipReason, "充电/付费内容");
  const normal = validateEpisodeInput({ bvid: "BV18eyUzJEHm", cid: 9, skipReason: "x" });
  assert.equal(normal.ok && normal.value.skipReason, null);
});
