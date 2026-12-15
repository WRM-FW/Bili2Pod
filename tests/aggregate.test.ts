import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { handleApi } from "../src/api.ts";
import { deleteSourceCascade } from "../src/cleanup.ts";
import {
  aggregateCoverUrl,
  aggregateRssEpisodes,
  buildAggregateRssXml,
  getAggregateRss,
} from "../src/rss.ts";
import type { AggregateRow, Env } from "../src/types.ts";
import {
  aggregateTokenSubject,
  deriveToken,
  parseAggregateLimit,
  parseCoverUrl,
} from "../src/util.ts";

// 真 SQLite（node:sqlite）适配 D1 接口，跑真实迁移与 SQL（含窗口函数/外键）
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of [
    "0001_init.sql",
    "0002_rss_cache.sql",
    "0003_source_keep_limit.sql",
    "0004_aggregates.sql",
    "0005_aggregate_limit_all.sql",
    "0006_audio_skipped.sql",
  ]) {
    db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  }
  const r2 = new Map<string, { body: Uint8Array; type?: string }>();
  const DB = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return stmt; },
        async all() {
          const rows = db.prepare(sql).all(...(args as never[]));
          return { results: rows };
        },
        async first() {
          return db.prepare(sql).get(...(args as never[])) ?? null;
        },
        async run() {
          const r = db.prepare(sql).run(...(args as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
        _run: () => db.prepare(sql).run(...(args as never[])),
      };
      return stmt;
    },
    async batch(stmts: Array<{ _run: () => { changes: number | bigint } }>) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => ({ meta: { changes: Number(s._run().changes) } }));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const env = {
    DB,
    AUDIO: {
      async put(key: string, body: ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }) {
        r2.set(key, { body: new Uint8Array(body), type: opts?.httpMetadata?.contentType });
      },
      async get(key: string) {
        const o = r2.get(key);
        if (!o) return null;
        return {
          body: new Response(o.body as BodyInit).body,
          size: o.body.byteLength,
          httpMetadata: { contentType: o.type },
        };
      },
      async delete(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k);
      },
    },
    CACHE_KV: { async delete() {} },
    ADMIN_TOKEN: "admin-test",
    TOKEN_SECRET: "token-secret",
    ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    PUBLIC_ORIGIN: "https://podcast.example.com",
    OWNER_EMAIL: "owner@example.com",
    STORAGE_MODE: "r2",
  } as unknown as Env;
  return { env, db, r2 };
}

function seed(ctx: ReturnType<typeof makeEnv>) {
  const { db } = ctx;
  const ins = (sql: string, ...a: unknown[]) => db.prepare(sql).run(...(a as never[]));
  ins("INSERT INTO sources (id,type,external_id,title,cover,enabled,token_version,keep_limit,created_at) VALUES ('s1','up','1','频道甲','',1,1,10,100)");
  ins("INSERT INTO sources (id,type,external_id,title,cover,enabled,token_version,keep_limit,created_at) VALUES ('s2','up','2','频道乙','',1,1,10,200)");
  const ep = (id: string, bvid: string, title: string, pubdate: number) => {
    ins("INSERT INTO episodes (id,bvid,cid,title,description,cover,pubdate,duration,created_at) VALUES (?,?,1,?,'简介','',?,600,100)",
      id, bvid, title, pubdate);
    ins("INSERT INTO audio (id,episode_id,r2_key,size,status,storage,cached,fetched_at,expires_at) VALUES (?,?,?,1000,'ready','r2',1,100,9999999999)",
      `au-${id}`, id, `audio/${id}.m4a`);
    ctx.r2.set(`audio/${id}.m4a`, { body: new Uint8Array(1000) });
  };
  ep("e1", "BV1111111111", "甲旧集", 1000);
  ep("e2", "BV2222222222", "共享集", 3000);
  ep("e3", "BV3333333333", "乙新集", 4000);
  ep("e4", "BV4444444444", "乙中集", 2000);
  const link = (s: string, e: string, added: number) =>
    ins("INSERT INTO source_episodes (source_id,episode_id,added_at) VALUES (?,?,?)", s, e, added);
  link("s1", "e1", 10); link("s1", "e2", 20);
  link("s2", "e2", 30); link("s2", "e3", 40); link("s2", "e4", 50);
}

async function api(ctx: ReturnType<typeof makeEnv>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const req = new Request(`https://podcast.example.com${path}`, {
    method,
    headers: { Authorization: "Bearer admin-test", "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined
      : body instanceof Uint8Array ? (body as BodyInit)
      : JSON.stringify(body),
  });
  const res = await handleApi(req, ctx.env, new URL(req.url));
  return { status: res.status, data: await res.json() as Record<string, never> };
}

test("聚合上限与封面 URL 解析", () => {
  assert.deepEqual(parseAggregateLimit(undefined), { ok: true, value: null }); // 默认全部=各频道之和
  assert.deepEqual(parseAggregateLimit("all"), { ok: true, value: null });
  assert.deepEqual(parseAggregateLimit(null), { ok: true, value: null });
  assert.deepEqual(parseAggregateLimit(20), { ok: true, value: 20 });
  assert.equal(parseAggregateLimit(0).ok, false);
  assert.equal(parseAggregateLimit(10001).ok, false);
  assert.deepEqual(parseCoverUrl(" https://example.com/a.jpg "), { ok: true, value: "https://example.com/a.jpg" });
  assert.deepEqual(parseCoverUrl(""), { ok: true, value: "" });
  assert.equal(parseCoverUrl("http://example.com/a.jpg").ok, false);
  assert.equal(parseCoverUrl("javascript:alert(1)").ok, false);
});

test("聚合 RSS：集数=各频道之和、pubdate 混排、频道名前缀、可选上限、封面优先级", async () => {
  const ctx = makeEnv();
  seed(ctx);
  const created = await api(ctx, "POST", "/api/aggregates", {
    title: "我的聚合", sourceIds: ["s2", "s1", "s2"], episodeLimit: 3,
    coverUrl: "https://example.com/cover.jpg",
  });
  assert.equal(created.status, 201);
  const agg = (created.data as { aggregate: AggregateRow & { rssUrl: string; readyEpisodeCount: number; sourceIds: string[] } }).aggregate;
  assert.deepEqual(agg.sourceIds, ["s2", "s1"]); // 去重保序
  assert.equal(agg.readyEpisodeCount, 3); // 可选上限 3 截断（频道和为 5）
  assert.match(agg.rssUrl, /^https:\/\/podcast\.example\.com\/rss\/[A-Za-z0-9]+\/[A-Za-z0-9_-]+\.xml$/);

  const eps = await aggregateRssEpisodes(ctx.env, agg);
  assert.deepEqual(eps.map((e) => e.episode_id), ["e3", "e2", "e2"]); // 上限 3，pubdate DESC，共享集两频道各一
  assert.equal(eps[1].source_title, "频道乙"); // position 靠前（s2 在前）

  const xml = await getAggregateRss(ctx.env, agg, "https://podcast.example.com");
  assert.ok(xml.includes("<title>我的聚合</title>"));
  assert.ok(xml.includes("聚合自 频道乙、频道甲"));
  assert.ok(xml.includes("<title>频道乙 · 乙新集</title>"));
  assert.ok(xml.includes("https://example.com/cover.jpg"));
  assert.ok(xml.includes("原视频：https://www.bilibili.com/video/BV3333333333"));
  assert.equal((xml.match(/<item>/g) ?? []).length, 3);
  // 缓存命中同文
  assert.equal(await getAggregateRss(ctx.env, agg, "https://podcast.example.com"), xml);

  // 全部上限
  const patched = await api(ctx, "PATCH", `/api/aggregates/${agg.id}`, { episodeLimit: "all" });
  assert.equal(patched.status, 200);
  const fresh = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(agg.id) as unknown as AggregateRow;
  assert.equal((await aggregateRssEpisodes(ctx.env, fresh)).length, 5); // 全部 = s1 的 2 + s2 的 3

  // 暂停 -> 空频道；恢复 -> 回集
  await api(ctx, "PATCH", `/api/aggregates/${agg.id}`, { enabled: false });
  const paused = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(agg.id) as unknown as AggregateRow;
  const pausedXml = await getAggregateRss(ctx.env, paused, "https://podcast.example.com");
  assert.equal((pausedXml.match(/<item>/g) ?? []).length, 0);
  assert.ok(pausedXml.includes("<title>我的聚合</title>"));
  await api(ctx, "PATCH", `/api/aggregates/${agg.id}`, { enabled: true });
  const resumed = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(agg.id) as unknown as AggregateRow;
  assert.equal(((await getAggregateRss(ctx.env, resumed, "https://podcast.example.com")).match(/<item>/g) ?? []).length, 5);
});

test("聚合封面：上传覆盖 URL、填 URL 覆盖上传、清除回默认", async () => {
  const ctx = makeEnv();
  seed(ctx);
  const created = await api(ctx, "POST", "/api/aggregates", {
    title: "封面聚合", sourceIds: ["s1"], coverUrl: "https://example.com/a.jpg",
  });
  const id = (created.data as { aggregate: { id: string } }).aggregate.id;

  const up = await api(ctx, "POST", `/api/aggregates/${id}/cover`,
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { "Content-Type": "image/jpeg" });
  assert.equal(up.status, 200);
  let row = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id) as unknown as AggregateRow;
  assert.equal(row.cover_url, "");
  assert.ok(row.cover_r2_key?.startsWith("covers/aggregate-"));
  assert.ok(ctx.r2.has(row.cover_r2_key!));
  assert.match(aggregateCoverUrl(row, "https://podcast.example.com"),
    new RegExp(`^https://podcast\\.example\\.com/aggregate-cover/${id}\\?v=\\d+$`));
  const oldKey = row.cover_r2_key!;

  // 非图片拒绝
  const bad = await api(ctx, "POST", `/api/aggregates/${id}/cover`,
    new Uint8Array([1, 2, 3]), { "Content-Type": "text/plain" });
  assert.equal(bad.status, 400);

  // 填 URL 覆盖上传图并删 R2 对象
  await api(ctx, "PATCH", `/api/aggregates/${id}`, { coverUrl: "https://example.com/b.png" });
  row = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id) as unknown as AggregateRow;
  assert.equal(row.cover_url, "https://example.com/b.png");
  assert.equal(row.cover_r2_key, null);
  assert.ok(!ctx.r2.has(oldKey));

  // 清除回默认原版封面
  await api(ctx, "DELETE", `/api/aggregates/${id}/cover`);
  row = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id) as unknown as AggregateRow;
  assert.equal(aggregateCoverUrl(row, "https://podcast.example.com"),
    "https://podcast.example.com/podcast-cover.jpg?v=5");
});

test("聚合校验与删聚合不动源音频；删源级联清聚合关联", async () => {
  const ctx = makeEnv();
  seed(ctx);
  assert.equal((await api(ctx, "POST", "/api/aggregates", { title: "", sourceIds: ["s1"] })).status, 400);
  assert.equal((await api(ctx, "POST", "/api/aggregates", { title: "x", sourceIds: [] })).status, 400);
  assert.equal((await api(ctx, "POST", "/api/aggregates", { title: "x", sourceIds: ["nope"] })).status, 400);
  assert.equal((await api(ctx, "POST", "/api/aggregates", { title: "x", sourceIds: ["s1"], coverUrl: "http://a/b.jpg" })).status, 400);

  const created = await api(ctx, "POST", "/api/aggregates", { title: "待删", sourceIds: ["s1", "s2"] });
  const id = (created.data as { aggregate: { id: string } }).aggregate.id;
  await getAggregateRss(ctx.env,
    ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id) as unknown as AggregateRow,
    "https://podcast.example.com");
  assert.equal((await api(ctx, "DELETE", `/api/aggregates/${id}`)).status, 200);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM aggregates").get()?.n, 0);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM aggregate_sources").get()?.n, 0);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM sources").get()?.n, 2);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM episodes").get()?.n, 4);

  // 删源：聚合关联与缓存清掉，聚合保留其余频道
  const c2 = await api(ctx, "POST", "/api/aggregates", { title: "保留", sourceIds: ["s1", "s2"] });
  const id2 = (c2.data as { aggregate: { id: string } }).aggregate.id;
  await getAggregateRss(ctx.env,
    ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id2) as unknown as AggregateRow,
    "https://podcast.example.com");
  const r = await deleteSourceCascade(ctx.env, "s1");
  assert.equal(r.deletedEpisodes, 1); // e1 独占
  assert.deepEqual(
    ctx.db.prepare("SELECT source_id FROM aggregate_sources WHERE aggregate_id=?").all(id2)
      .map((x) => (x as { source_id: string }).source_id),
    ["s2"],
  );
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM aggregate_rss_cache").get()?.n, 0);
  const agg2 = ctx.db.prepare("SELECT * FROM aggregates WHERE id=?").get(id2) as unknown as AggregateRow;
  const eps = await aggregateRssEpisodes(ctx.env, agg2);
  assert.deepEqual(eps.map((e) => e.episode_id), ["e3", "e2", "e4"]);
});

test("聚合 token 与源 token 域分离；buildAggregateRssXml 转义", async () => {
  const aggTok = await deriveToken("s", aggregateTokenSubject("abc"), 1);
  const srcTok = await deriveToken("s", "abc", 1);
  assert.notEqual(aggTok, srcTok);
  const agg = {
    id: "agg1", title: "A&B", cover_url: "", cover_r2_key: null, cover_mime: null,
    cover_updated_at: null, enabled: 1, token_version: 1, episode_limit: 50,
    created_at: 1, updated_at: 1,
  } satisfies AggregateRow;
  const xml = buildAggregateRssXml(agg, ["甲"], [], "https://podcast.example.com", "tok");
  assert.ok(xml.includes("<title>A&amp;B</title>"));
  assert.ok(xml.includes("/podcast-cover.jpg?v=5"));
});

test("聚合默认全部且集数=各频道之和，跨源同集 GUID 区分，0005 迁移改不限", async () => {
  const ctx = makeEnv();
  seed(ctx);
  const created = await api(ctx, "POST", "/api/aggregates", { title: "默认聚合", sourceIds: ["s1", "s2"] });
  assert.equal(created.status, 201);
  const agg = (created.data as { aggregate: AggregateRow & { readyEpisodeCount: number } }).aggregate;
  assert.equal(agg.episode_limit, null);
  assert.equal(agg.readyEpisodeCount, 5); // 2 + 3
  const xml = await getAggregateRss(ctx.env, agg, "https://podcast.example.com");
  assert.equal((xml.match(/<item>/g) ?? []).length, 5);
  const guids = [...xml.matchAll(/<guid[^>]*>([^<]+)<\/guid>/g)].map((m) => m[1]);
  assert.equal(new Set(guids).size, 5); // 共享集两条 GUID 不同
  // 模拟旧数据 episode_limit=50，跑 0005 后变不限且缓存清空
  ctx.db.prepare("UPDATE aggregates SET episode_limit=50").run();
  ctx.db.exec(readFileSync(new URL("../migrations/0005_aggregate_limit_all.sql", import.meta.url), "utf8"));
  const row = ctx.db.prepare("SELECT episode_limit FROM aggregates WHERE id=?").get(agg.id) as unknown as { episode_limit: number | null };
  assert.equal(row.episode_limit, null);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM aggregate_rss_cache").get()?.n, 0);
});
