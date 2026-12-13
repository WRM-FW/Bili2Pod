// Bili2Pod MCP Server — 独立 Worker，Streamable HTTP（无状态 JSON-RPC）。
// 内部 HTTPS 转发生产 Admin API；ADMIN_TOKEN 只存本 Worker secret，不下发客户端。
// 工具分级：只读 + 普通写。删源/换 RSS Token/清理/写 Cookie/写 GitHub Token/ingest 不暴露。

const SYNC_COOLDOWN_MS = 10 * 60 * 1000;
// isolate 内冷却记录（无状态部署下为尽力而为，足够防 AI 连环触发）
const lastSyncAt = new Map();

export function checkCooldown(key, now = Date.now()) {
  const last = lastSyncAt.get(key) ?? 0;
  const remain = SYNC_COOLDOWN_MS - (now - last);
  if (remain > 0) return { ok: false, retryAfterSeconds: Math.ceil(remain / 1000) };
  lastSyncAt.set(key, now);
  return { ok: true };
}
export function _resetCooldown() { lastSyncAt.clear(); }

const TOOLS = [
  { name: "get_stats", description: "Bili2Pod 总览：源数量、节目数、音频状态、R2 存储占用、上次同步、Cookie/GitHub Token 是否已设置", inputSchema: { type: "object", properties: {} } },
  { name: "list_sources", description: "列出全部订阅源及每源集数/落盘/待下载/存储占用（RSS 私链脱敏，用 get_rss_url 单独取）", inputSchema: { type: "object", properties: {} } },
  { name: "list_episodes", description: "列出某订阅源的节目（标题、时长、大小、落盘状态）", inputSchema: { type: "object", properties: { source_id: { type: "string" }, limit: { type: "number" } }, required: ["source_id"] } },
  { name: "list_sync_runs", description: "最近同步运行记录", inputSchema: { type: "object", properties: {} } },
  { name: "cookie_status", description: "B 站 Cookie 是否已设置/登录态（不返回 Cookie 本身）", inputSchema: { type: "object", properties: {} } },
  { name: "gh_token_status", description: "GitHub Token 是否已设置", inputSchema: { type: "object", properties: {} } },
  { name: "list_fav_folders", description: "列出账号收藏夹（需 Cookie 有效；Worker 出口可能被 B 站风控拦截）", inputSchema: { type: "object", properties: {} } },
  { name: "get_rss_url", description: "取某订阅源的私人 RSS 链接（含 token，勿外传）", inputSchema: { type: "object", properties: { source_id: { type: "string" } }, required: ["source_id"] } },
  { name: "add_source", description: "添加订阅源（type: up/fav/watchlater；input: UID/主页URL/收藏夹URL或media_id；keep_limit: 数字或 'all'，默认10）。添加后不自动同步。加源后如需拉取再调用 sync_source 提交同步；提交后不要等待 Action 运行完成（耗时长），直接用 get_rss_url 取链接给用户即可", inputSchema: { type: "object", properties: { type: { type: "string", enum: ["up", "fav", "watchlater"] }, input: { type: "string" }, title: { type: "string" }, keep_limit: {} }, required: ["type"] } },
  { name: "set_keep_limit", description: "设置某源保留集数（数字或 'all' 全部拉取）", inputSchema: { type: "object", properties: { source_id: { type: "string" }, keep_limit: {} }, required: ["source_id", "keep_limit"] } },
  { name: "pause_source", description: "暂停某订阅源（同步时跳过）", inputSchema: { type: "object", properties: { source_id: { type: "string" } }, required: ["source_id"] } },
  { name: "resume_source", description: "恢复某订阅源", inputSchema: { type: "object", properties: { source_id: { type: "string" } }, required: ["source_id"] } },
  { name: "sync_source", description: "手动触发同步（GitHub Actions，10 分钟冷却）。提交成功后不要等待 Action 运行完成（耗时长），直接用 get_rss_url 取 RSS 订阅链接给用户即可", inputSchema: { type: "object", properties: { source_id: { type: "string" } }, required: ["source_id"] } },
  { name: "sync_all", description: "手动触发全部源同步（GitHub Actions，10 分钟冷却）。提交成功后不要等待 Action 运行完成（耗时长），直接把相关源的 RSS 订阅链接（get_rss_url）给用户即可", inputSchema: { type: "object", properties: {} } },
];

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function api(env, method, path, body) {
  const base = (env.API_BASE || "https://bili2pod.cc.cd").replace(/\/$/, "");
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) throw new Error(data.error || `Admin API HTTP ${res.status}`);
  return data;
}

function maskSource(s) {
  const { rssUrl, ...rest } = s;
  return { ...rest, rssUrl: rssUrl ? rssUrl.replace(/\/rss\/([^/]+)\/[^.]+\.xml/, "/rss/$1/***.xml") : rssUrl };
}

async function callTool(env, name, args = {}) {
  switch (name) {
    case "get_stats": return api(env, "GET", "/api/stats");
    case "list_sources": {
      const d = await api(env, "GET", "/api/sources");
      return { sources: (d.sources || []).map(maskSource) };
    }
    case "list_episodes": {
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 1000);
      return api(env, "GET", `/api/sources/${encodeURIComponent(args.source_id)}/episodes?limit=${limit}`);
    }
    case "list_sync_runs": return api(env, "GET", "/api/sync-runs");
    case "cookie_status": return api(env, "GET", "/api/cookie/status");
    case "gh_token_status": return api(env, "GET", "/api/gh-token/status");
    case "list_fav_folders": return api(env, "GET", "/api/fav-folders");
    case "get_rss_url": {
      const d = await api(env, "GET", "/api/sources");
      const s = (d.sources || []).find((x) => x.id === args.source_id);
      if (!s) throw new Error("订阅源不存在");
      return { source_id: s.id, title: s.title, rssUrl: s.rssUrl };
    }
    case "add_source": {
      const d = await api(env, "POST", "/api/sources", {
        type: args.type, input: args.input ?? "", title: args.title,
        keepLimit: args.keep_limit === undefined ? 10 : args.keep_limit,
      });
      return { ...d, source: d.source ? maskSource(d.source) : d.source, note: "添加后不自动同步。如已提交同步，不要等待 Action 运行完成（耗时长），直接用 get_rss_url 取 RSS 订阅链接给用户即可。" };
    }
    case "set_keep_limit": {
      const d = await api(env, "PATCH", `/api/sources/${encodeURIComponent(args.source_id)}`, { keepLimit: args.keep_limit });
      return { source: maskSource(d.source) };
    }
    case "pause_source": case "resume_source": {
      const d = await api(env, "PATCH", `/api/sources/${encodeURIComponent(args.source_id)}`, { enabled: name === "resume_source" });
      return { source: maskSource(d.source) };
    }
    case "sync_source": case "sync_all": {
      const cd = checkCooldown("sync");
      if (!cd.ok) throw new Error(`同步冷却中，请 ${cd.retryAfterSeconds} 秒后再试（10 分钟内只允许触发一次）`);
      const path = name === "sync_all" ? "/api/sync" : `/api/sources/${encodeURIComponent(args.source_id)}/sync`;
      const d = await api(env, "POST", path);
      return { ...d, note: "同步已提交。不要等待 Action 运行完成（耗时长），直接用 get_rss_url 取 RSS 订阅链接给用户即可，节目会在后台陆续落盘。" };
    }
    default: throw new Error(`未知工具: ${name}`);
  }
}

function rpcResult(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "Content-Type": "application/json" },
  });
}
function rpcError(id, code, message) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    headers: { "Content-Type": "application/json" },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(JSON.stringify({ name: "bili2pod-mcp", ok: true, endpoint: "/mcp" }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!env.MCP_TOKEN || !token || !timingSafeEqual(token, env.MCP_TOKEN)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
      });
    }
    if (req.method === "GET") return new Response("method not allowed (stateless, use POST)", { status: 405 });
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

    let msg;
    try { msg = await req.json(); } catch { return rpcError(null, -32700, "parse error"); }
    const { id, method, params } = msg ?? {};
    if (id === undefined || id === null) return new Response(null, { status: 202 }); // notification

    try {
      if (method === "initialize") {
        return rpcResult(id, {
          protocolVersion: params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "bili2pod-mcp", version: "0.1.0" },
        });
      }
      if (method === "ping") return rpcResult(id, {});
      if (method === "tools/list") return rpcResult(id, { tools: TOOLS });
      if (method === "tools/call") {
        try {
          const out = await callTool(env, params?.name, params?.arguments ?? {});
          return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
        } catch (e) {
          return rpcResult(id, { content: [{ type: "text", text: String(e.message || e) }], isError: true });
        }
      }
      return rpcError(id, -32601, `method not found: ${method}`);
    } catch (e) {
      return rpcError(id, -32603, String(e.message || e).slice(0, 500));
    }
  },
};
