// 本地单元测试：mock Admin API，验证鉴权/工具/脱敏/冷却。不连生产。
import assert from "node:assert";
import worker, { checkCooldown, _resetCooldown } from "../src/index.js";

const env = { MCP_TOKEN: "test-mcp", ADMIN_TOKEN: "test-admin", API_BASE: "https://api.example.com" };
let syncCalls = 0;
globalThis.fetch = async (url, opts) => {
  assert.equal(opts.headers.Authorization, "Bearer test-admin");
  const u = String(url);
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
  if (u.endsWith("/api/stats")) return json({ episodeCount: 1 });
  if (u.endsWith("/api/sources") && opts.method === "GET")
    return json({ sources: [{ id: "abc", title: "t", rssUrl: "https://bili2pod.cc.cd/rss/abc/SECRET.xml" }] });
  if (u.endsWith("/api/sync")) { syncCalls++; return json({ ok: true, dispatched: true }); }
  return json({ error: "nf" }, 404);
};
const rpc = async (body, token = "test-mcp") => {
  const r = await worker.fetch(new Request("https://mcp.example.com/mcp", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  return { status: r.status, body: r.status === 202 ? null : await r.json() };
};

// 未授权 401
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "wrong")).status, 401);
// initialize / tools/list
const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
assert.equal(init.body.result.serverInfo.name, "bili2pod-mcp");
const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const names = list.body.result.tools.map((t) => t.name);
assert.equal(names.length, 14);
for (const bad of ["delete_source", "rotate_rss_token", "cleanup_now"]) assert.ok(!names.includes(bad));
// notification 202
assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
// list_sources 脱敏
const ls = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sources", arguments: {} } });
assert.ok(!ls.body.result.content[0].text.includes("SECRET"));
assert.ok(ls.body.result.content[0].text.includes("***.xml"));
// get_rss_url 返回真链
const gr = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_rss_url", arguments: { source_id: "abc" } } });
assert.ok(gr.body.result.content[0].text.includes("SECRET"));
// 同步冷却：第一次放行，第二次拦截
_resetCooldown();
const s1 = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sync_all", arguments: {} } });
assert.ok(!s1.body.result.isError);
const s2 = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "sync_all", arguments: {} } });
assert.ok(s2.body.result.isError && s2.body.result.content[0].text.includes("冷却"));
assert.equal(syncCalls, 1);
assert.equal(checkCooldown("x", Date.now() + 11 * 60 * 1000).ok, true);
console.log("mcp tests OK");
