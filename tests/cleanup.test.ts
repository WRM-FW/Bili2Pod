import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cleanupOrphans,
  cleanupStorage,
  deleteSourceCascade,
  episodesToPrune,
  evictOldestForCapacity,
  planCapacityEviction,
} from "../src/cleanup.ts";
import { R2_CAPACITY_LIMIT, R2_CLEANUP_TARGET } from "../src/download.ts";
import type { Env } from "../src/types.ts";

const GB = 1024 * 1024 * 1024;

// ---- 纯逻辑 ----

test("容量淘汰计划：最旧优先删到目标、单次上限", () => {
  const rows = [{ size: 300 }, { size: 300 }, { size: 300 }, { size: 300 }];
  assert.deepEqual(planCapacityEviction(rows, 1200, 700), rows.slice(0, 2));
  assert.deepEqual(planCapacityEviction(rows, 600, 700), []); // 未超不删
  assert.equal(planCapacityEviction(rows, 1200, 0, 2).length, 2); // 上限
  assert.equal(R2_CAPACITY_LIMIT, 9 * GB);
  assert.equal(R2_CLEANUP_TARGET, 8.5 * GB);
});

test("修剪计划：共享集任一源保留范围内则保留", () => {
  const a = Array.from({ length: 25 }, (_, i) => `a${i}`);
  const b = ["a24", "b0", "b1"]; // a24 在 A 超出 20，但在 B 前 20
  const { keepIds, pruneIds } = episodesToPrune([a, b], 20);
  assert.ok(keepIds.has("a24"));
  assert.ok(keepIds.has("a19") && !keepIds.has("a20"));
  assert.deepEqual(pruneIds.sort(), ["a20", "a21", "a22", "a23"]);
});

// ---- 假 D1/R2 集成 ----

interface Row { [k: string]: unknown }

function makeEnv() {
  const db = {
    sources: [] as Row[],
    episodes: [] as Row[],
    audio: [] as Row[],
    source_episodes: [] as Row[],
    rss_cache: [] as Row[],
    aggregate_sources: [] as Row[],
    aggregate_rss_cache: [] as Row[],
  };
  const r2 = new Map<string, number>();
  const kv = new Set<string>();

  const referenced = () => new Set(db.source_episodes.map((r) => r.episode_id));
  const exclusiveIds = (sourceId: string) => {
    const others = new Set(
      db.source_episodes.filter((r) => r.source_id !== sourceId).map((r) => r.episode_id),
    );
    return new Set(
      db.source_episodes
        .filter((r) => r.source_id === sourceId && !others.has(r.episode_id))
        .map((r) => r.episode_id),
    );
  };

  function exec(sql: string, args: unknown[]): { results: Row[]; changes: number } {
    const q = sql.replace(/\s+/g, " ");
    if (q.includes("SUM(size)") && q.includes("storage = 'r2'")) {
      const total = db.audio
        .filter((a) => a.status === "ready" && a.cached === 1 && a.storage === "r2")
        .reduce((s, a) => s + Number(a.size ?? 0), 0);
      return { results: [{ total }], changes: 0 };
    }
    if (q.startsWith("SELECT id, type, keep_limit FROM sources")) {
      return { results: db.sources.map((s) => ({
        id: s.id, type: s.type ?? "up",
        keep_limit: s.keep_limit === undefined
          ? (s.type === "watchlater" ? null : 10) : s.keep_limit,
      })), changes: 0 };
    }
    if (q.startsWith("DELETE FROM source_episodes") && q.includes("type = 'watchlater'")) {
      const wlIds = new Set(
        db.sources.filter((s) => s.type === "watchlater").map((s) => s.id),
      );
      const cidsByBvid = new Map<string, Set<unknown>>();
      for (const e of db.episodes) {
        const set = cidsByBvid.get(String(e.bvid)) ?? new Set();
        set.add(e.cid);
        cidsByBvid.set(String(e.bvid), set);
      }
      const multiEpIds = new Set(
        db.episodes
          .filter((e) => (cidsByBvid.get(String(e.bvid))?.size ?? 0) > 1)
          .map((e) => e.id),
      );
      const before = db.source_episodes.length;
      db.source_episodes = db.source_episodes.filter(
        (r) => !(wlIds.has(r.source_id) && multiEpIds.has(r.episode_id)),
      );
      return { results: [], changes: before - db.source_episodes.length };
    }
    if (q.startsWith("DELETE FROM source_episodes") && q.includes("LIMIT ?")) {
      const [sourceId, , keep] = args as [string, string, number];
      const type = db.sources.find((s) => s.id === sourceId)?.type ?? "up";
      const mine = db.source_episodes
        .map((r, rowid) => ({ r, rowid }))
        .filter(({ r }) => r.source_id === sourceId)
        .map(({ r, rowid }) => ({
          r,
          rowid,
          ep: db.episodes.find((e) => e.id === r.episode_id),
        }))
        .sort((x, y) =>
          type === "up"
            ? Number(y.ep?.pubdate ?? 0) - Number(x.ep?.pubdate ?? 0) ||
              Number(y.r.added_at) - Number(x.r.added_at) ||
              x.rowid - y.rowid
            : Number(y.r.added_at) - Number(x.r.added_at) ||
              x.rowid - y.rowid ||
              Number(y.ep?.pubdate ?? 0) - Number(x.ep?.pubdate ?? 0));
      const keepIds = new Set(mine.slice(0, keep).map((m) => m.r.episode_id));
      const before = db.source_episodes.length;
      db.source_episodes = db.source_episodes.filter(
        (r) => r.source_id !== sourceId || keepIds.has(r.episode_id),
      );
      return { results: [], changes: before - db.source_episodes.length };
    }
    if (q.includes("FROM audio") && q.includes("WHERE episode_id NOT IN (SELECT episode_id FROM source_episodes)")) {
      const ref = referenced();
      return { results: db.audio.filter((a) => !ref.has(a.episode_id)), changes: 0 };
    }
    if (q.includes("COUNT(*)") && q.includes("FROM episodes WHERE id NOT IN")) {
      const ref = referenced();
      return { results: [{ n: db.episodes.filter((e) => !ref.has(e.id)).length }], changes: 0 };
    }
    if (q.startsWith("DELETE FROM audio WHERE episode_id NOT IN")) {
      const ref = referenced();
      const before = db.audio.length;
      db.audio = db.audio.filter((a) => ref.has(a.episode_id));
      return { results: [], changes: before - db.audio.length };
    }
    if (q.startsWith("DELETE FROM episodes WHERE id NOT IN")) {
      const ref = referenced();
      const before = db.episodes.length;
      db.episodes = db.episodes.filter((e) => ref.has(e.id));
      return { results: [], changes: before - db.episodes.length };
    }
    if (q.startsWith("SELECT episode_id FROM source_episodes")) {
      return { results: [...exclusiveIds(args[0] as string)].map((episode_id) => ({ episode_id })), changes: 0 };
    }
    if (q.includes("FROM audio") && q.includes("episode_id IN (SELECT episode_id FROM source_episodes")) {
      const ex = exclusiveIds(args[0] as string);
      return { results: db.audio.filter((a) => ex.has(a.episode_id)), changes: 0 };
    }
    if (q.startsWith("SELECT") && q.includes("FROM audio") && q.includes("episode_id IN (?")) {
      const ids = new Set(args);
      return { results: db.audio.filter((a) => ids.has(a.episode_id)), changes: 0 };
    }
    if (q.includes("COUNT(*)") && q.includes("FROM episodes WHERE id IN")) {
      const ex = exclusiveIds(args[0] as string);
      return { results: [{ n: db.episodes.filter((e) => ex.has(e.id)).length }], changes: 0 };
    }
    if (q.startsWith("DELETE FROM audio WHERE episode_id IN")) {
      const ex = q.includes("SELECT") ? exclusiveIds(args[0] as string) : new Set(args);
      const before = db.audio.length;
      db.audio = db.audio.filter((a) => !ex.has(a.episode_id));
      return { results: [], changes: before - db.audio.length };
    }
    if (q.startsWith("DELETE FROM episodes WHERE id IN")) {
      const ex = q.includes("SELECT") ? exclusiveIds(args[0] as string) : new Set(args);
      // 外键：source_episodes/audio 仍引用时 D1 报 FOREIGN KEY constraint failed
      if (db.source_episodes.some((r) => ex.has(r.episode_id)) ||
          db.audio.some((a) => ex.has(a.episode_id))) {
        throw new Error("D1_ERROR: FOREIGN KEY constraint failed");
      }
      const before = db.episodes.length;
      db.episodes = db.episodes.filter((e) => !ex.has(e.id));
      return { results: [], changes: before - db.episodes.length };
    }
    if (q.startsWith("DELETE FROM aggregate_rss_cache")) {
      if (q.includes("aggregate_sources")) {
        const aggIds = new Set(
          db.aggregate_sources.filter((r) => r.source_id === args[0]).map((r) => r.aggregate_id),
        );
        db.aggregate_rss_cache = db.aggregate_rss_cache.filter((r) => !aggIds.has(r.aggregate_id));
      } else if (args.length) {
        db.aggregate_rss_cache = db.aggregate_rss_cache.filter((r) => r.aggregate_id !== args[0]);
      } else {
        db.aggregate_rss_cache = [];
      }
      return { results: [], changes: 1 };
    }
    if (q.startsWith("DELETE FROM aggregate_sources")) {
      const before = db.aggregate_sources.length;
      db.aggregate_sources = db.aggregate_sources.filter((r) => r.source_id !== args[0]);
      return { results: [], changes: before - db.aggregate_sources.length };
    }
    if (q.startsWith("DELETE FROM rss_cache")) {
      db.rss_cache = db.rss_cache.filter((r) => r.source_id !== args[0]);
      return { results: [], changes: 1 };
    }
    if (q.startsWith("DELETE FROM source_episodes WHERE source_id = ?")) {
      const before = db.source_episodes.length;
      db.source_episodes = db.source_episodes.filter((r) => r.source_id !== args[0]);
      return { results: [], changes: before - db.source_episodes.length };
    }
    if (q.startsWith("DELETE FROM sources")) {
      if (db.source_episodes.some((r) => r.source_id === args[0]) ||
          db.aggregate_sources.some((r) => r.source_id === args[0]) ||
          db.rss_cache.some((r) => r.source_id === args[0])) {
        throw new Error("D1_ERROR: FOREIGN KEY constraint failed");
      }
      db.sources = db.sources.filter((r) => r.id !== args[0]);
      return { results: [], changes: 1 };
    }
    if (q.includes("FROM audio") && q.includes("expires_at <=")) {
      const now = args[0] as number;
      return {
        results: db.audio.filter(
          (a) => a.cached === 1 && a.expires_at != null && Number(a.expires_at) <= now,
        ),
        changes: 0,
      };
    }
    if (q.includes("FROM audio") && q.includes("storage = 'r2'") && q.includes("ORDER BY")) {
      const exclude = args[0] as string | null;
      return {
        results: db.audio
          .filter((a) => a.status === "ready" && a.cached === 1 && a.storage === "r2" &&
            (!exclude || a.episode_id !== exclude))
          .sort((x, y) => Number(x.fetched_at ?? 0) - Number(y.fetched_at ?? 0)),
        changes: 0,
      };
    }
    if (q.startsWith("UPDATE audio SET cached = 0")) {
      const row = db.audio.find((a) => a.id === args[0]);
      if (row) { row.cached = 0; row.storage = "proxy"; row.r2_key = null; }
      return { results: [], changes: row ? 1 : 0 };
    }
    throw new Error(`fake D1 未实现 SQL: ${q.slice(0, 120)}`);
  }

  const DB = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return stmt; },
        async all() { return { results: exec(sql, args).results }; },
        async first() { return exec(sql, args).results[0] ?? null; },
        async run() { return { meta: { changes: exec(sql, args).changes } }; },
        _exec: () => exec(sql, args),
      };
      return stmt;
    },
    async batch(stmts: Array<{ _exec: () => { changes: number } }>) {
      return stmts.map((s) => ({ meta: { changes: s._exec().changes } }));
    },
  };

  const env = {
    DB,
    AUDIO: {
      async delete(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k);
      },
    },
    CACHE_KV: { async delete(k: string) { kv.delete(k); } },
  } as unknown as Env;
  return { env, db, r2, kv };
}

function addEpisode(
  ctx: ReturnType<typeof makeEnv>,
  id: string,
  pubdate: number,
  size = 100,
  fetchedAt = 1000,
  bvid = id,
  cid = 1,
) {
  ctx.db.episodes.push({ id, pubdate, bvid, cid });
  ctx.db.audio.push({
    id: `au-${id}`, episode_id: id, r2_key: `audio/${id}.m4a`, size,
    storage: "r2", cached: 1, status: "ready",
    fetched_at: fetchedAt, expires_at: fetchedAt + 30 * 86400,
  });
  ctx.r2.set(`audio/${id}.m4a`, size);
}
function link(ctx: ReturnType<typeof makeEnv>, sourceId: string, epId: string, addedAt = 1) {
  ctx.db.source_episodes.push({ source_id: sourceId, episode_id: epId, added_at: addedAt });
}

test("删源级联：独占集删对象+DB，共享集保留", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "s1" }, { id: "s2" });
  ctx.db.rss_cache.push({ source_id: "s1" });
  addEpisode(ctx, "only1", 300, 500);
  addEpisode(ctx, "shared", 200, 700);
  addEpisode(ctx, "only2", 100, 900);
  link(ctx, "s1", "only1"); link(ctx, "s1", "shared");
  link(ctx, "s2", "shared"); link(ctx, "s2", "only2");

  const r = await deleteSourceCascade(ctx.env, "s1");
  assert.equal(r.deletedEpisodes, 1);
  assert.equal(r.freedBytes, 500);
  assert.deepEqual(ctx.db.sources.map((s) => s.id), ["s2"]);
  assert.deepEqual(ctx.db.episodes.map((e) => e.id).sort(), ["only2", "shared"]);
  assert.ok(!ctx.r2.has("audio/only1.m4a"));
  assert.ok(ctx.r2.has("audio/shared.m4a"));
  assert.equal(ctx.db.rss_cache.length, 0);
  assert.equal(ctx.db.source_episodes.length, 2);
});

test("删收藏夹源回归：独占集+共享集+rss_cache 不触发外键失败", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "fav1", type: "fav" }, { id: "wl", type: "watchlater" });
  ctx.db.rss_cache.push({ source_id: "fav1" }, { source_id: "wl" });
  for (let i = 0; i < 15; i++) {
    addEpisode(ctx, `f${i}`, 5000 + i, 100);
    link(ctx, "fav1", `f${i}`, 9000 - i);
  }
  link(ctx, "wl", "f0"); // 共享集保留
  const r = await deleteSourceCascade(ctx.env, "fav1");
  assert.equal(r.deletedEpisodes, 14);
  assert.deepEqual(ctx.db.sources.map((s) => s.id), ["wl"]);
  assert.deepEqual(ctx.db.episodes.map((e) => e.id), ["f0"]);
  assert.ok(ctx.r2.has("audio/f0.m4a") && !ctx.r2.has("audio/f1.m4a"));
  assert.deepEqual(ctx.db.rss_cache.map((x) => x.source_id), ["wl"]);
  assert.equal(ctx.db.source_episodes.length, 1);
});

test("修剪+孤儿：每源留最新20，共享保留，孤儿删对象", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "s1" }, { id: "s2" });
  for (let i = 0; i < 25; i++) {
    addEpisode(ctx, `e${i}`, 1000 + i); // e24 最新
    link(ctx, "s1", `e${i}`);
  }
  link(ctx, "s2", "e0"); // e0 在 s1 超范围但 s2 保留
  addEpisode(ctx, "orphan", 1, 1234); // 无关联

  const r = await cleanupStorage(ctx.env);
  assert.equal(r.prunedAssociations, 5); // e0..e4 从 s1 移除
  assert.equal(r.orphanEpisodes, 5); // e1..e4 + orphan（e0 被 s2 保留）
  assert.ok(ctx.db.episodes.some((e) => e.id === "e0"));
  assert.ok(ctx.db.episodes.some((e) => e.id === "e24"));
  assert.ok(!ctx.r2.has("audio/orphan.m4a"));
  assert.equal(ctx.db.episodes.length, 21);
});

test("孤儿清理单独调用", async () => {
  const ctx = makeEnv();
  addEpisode(ctx, "o1", 1, 10);
  const r = await cleanupOrphans(ctx.env);
  assert.equal(r.orphanEpisodes, 1);
  assert.equal(r.freedBytes, 10);
  assert.equal(ctx.r2.size, 0);
});

test("容量淘汰：超9GB最旧优先删到8.5GB，含未满30天，排除正在写入集", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "s1" });
  // 10 集各 1GB，fetched_at 递增（都未满 30 天：expires 在未来）
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 10; i++) {
    addEpisode(ctx, `c${i}`, 2000 + i, GB, now - 3600 + i * 60);
    link(ctx, "s1", `c${i}`);
  }
  const r = await evictOldestForCapacity(ctx.env, R2_CLEANUP_TARGET, "c0");
  // 用量 10GB -> 删到 ≤8.5GB 需删 2 集；c0 被排除，删 c1、c2
  assert.equal(r.evicted, 2);
  assert.ok(ctx.r2.has("audio/c0.m4a"));
  assert.ok(!ctx.r2.has("audio/c1.m4a") && !ctx.r2.has("audio/c2.m4a"));
  assert.equal(r.r2UsedBytes, 8 * GB);
  // 元数据保留，副本标记 proxy
  const c1 = ctx.db.audio.find((a) => a.episode_id === "c1");
  assert.equal(c1?.cached, 0);
  assert.equal(c1?.storage, "proxy");
});

test("修剪排序：收藏夹按加入时间保留，旧视频新加入不被剪", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "wl", type: "fav" });
  // 20 集旧加入（pubdate 很新），1 集旧视频刚加入（pubdate 最旧、added_at 最新）
  for (let i = 0; i < 20; i++) {
    addEpisode(ctx, `old${i}`, 9000 + i);
    link(ctx, "wl", `old${i}`, 1000);
  }
  addEpisode(ctx, "newlyAdded", 100);
  link(ctx, "wl", "newlyAdded", 2000);

  const r = await cleanupStorage(ctx.env);
  assert.equal(r.prunedAssociations, 1);
  assert.ok(ctx.db.episodes.some((e) => e.id === "newlyAdded"));
  // 同批 added_at 相同按插入顺序（列表新→旧）：最后插入的 old19 被剪
  assert.ok(!ctx.db.episodes.some((e) => e.id === "old19"));
  assert.equal(ctx.db.episodes.length, 20);
});

test("修剪跳过全部拉取（keep_limit=null）：超 20 集全保留", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "wl", type: "watchlater" });
  for (let i = 0; i < 25; i++) {
    addEpisode(ctx, `w${i}`, 1000 + i);
    link(ctx, "wl", `w${i}`, 1000 + i);
  }
  const r = await cleanupStorage(ctx.env);
  assert.equal(r.prunedAssociations, 0);
  assert.equal(ctx.db.episodes.length, 25);
  assert.equal(ctx.db.source_episodes.length, 25);
});

test("稍后再看多 P 清理：解除关联、独占删对象、共享与单 P 保留", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "wl", type: "watchlater" }, { id: "up1", type: "up" });
  // 多 P 视频 BVmulti 两集：p1 与 UP 共享，p2 仅稍后再看
  addEpisode(ctx, "mp1", 3000, 400, Math.floor(Date.now()/1000), "BVmulti", 11);
  addEpisode(ctx, "mp2", 3000, 600, Math.floor(Date.now()/1000), "BVmulti", 12);
  // 稍后再看单 P
  addEpisode(ctx, "single", 2000, 200, Math.floor(Date.now()/1000), "BVsingle", 21);
  link(ctx, "wl", "mp1"); link(ctx, "wl", "mp2"); link(ctx, "wl", "single");
  link(ctx, "up1", "mp1");

  const r = await cleanupStorage(ctx.env);
  assert.equal(r.watchlaterMultiPartUnlinked, 2);
  assert.equal(r.orphanEpisodes, 1); // mp2 独占被删
  assert.deepEqual(ctx.db.episodes.map((e) => e.id).sort(), ["mp1", "single"]);
  assert.ok(!ctx.r2.has("audio/mp2.m4a"));
  assert.ok(ctx.r2.has("audio/mp1.m4a") && ctx.r2.has("audio/single.m4a"));
  // 稍后再看只剩单 P 关联
  assert.deepEqual(
    ctx.db.source_episodes.filter((x) => x.source_id === "wl").map((x) => x.episode_id),
    ["single"],
  );
});

test("修剪按自定义 keep_limit：保留 5 集 RSS -> 候选 15 集", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "s1", type: "up", keep_limit: 5 });
  for (let i = 0; i < 20; i++) {
    addEpisode(ctx, `k${i}`, 1000 + i);
    link(ctx, "s1", `k${i}`);
  }
  const r = await cleanupStorage(ctx.env);
  assert.equal(r.prunedAssociations, 5);
  assert.equal(ctx.db.episodes.length, 15);
  assert.ok(ctx.db.episodes.some((e) => e.id === "k19"));
  assert.ok(!ctx.db.episodes.some((e) => e.id === "k4"));
});

test("修剪全部拉取的 UP 源不修剪", async () => {
  const ctx = makeEnv();
  ctx.db.sources.push({ id: "s1", type: "up", keep_limit: null });
  for (let i = 0; i < 30; i++) {
    addEpisode(ctx, `a${i}`, 1000 + i);
    link(ctx, "s1", `a${i}`);
  }
  const r = await cleanupStorage(ctx.env);
  assert.equal(r.prunedAssociations, 0);
  assert.equal(ctx.db.episodes.length, 30);
});
