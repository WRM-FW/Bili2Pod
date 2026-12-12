# Bili2Pod

把 B 站 UP 主投稿、个人收藏夹、「稍后再看」转换为独立的 RSS 播客订阅源，
在 iPhone Apple Podcasts 中收听。整个系统运行在 Cloudflare 免费计划上，
**零绑卡、不用 R2**，不依赖本地电脑常驻。

## 架构

| 模块 | 技术 |
|---|---|
| 后端 | 单个 Cloudflare Worker（TypeScript） |
| 管理后台 | Workers Static Assets（`public/` 原生 HTML/CSS/JS 中文界面） |
| 数据库 | D1（订阅源、节目、音频状态、RSS 缓存、同步记录、加密 Cookie） |
| 音频 | 代理转发（播放时实时取 B 站直链 Range 转发）+ KV 分块缓存 |
| 定时同步 | Cron Triggers 派发 Workflows（一源一步、一期一步） |

设计受免费档硬限制驱动：CPU 10ms/次调用、外部子请求 50/次。
Cron 只派发 Workflow；RSS 同步后预生成缓存到 D1 `rss_cache` 表，
请求时只校验 token 转发；音频流式转发不进内存。
详见 `FEASIBILITY-CF.md`（免费额度核实）与
`FEASIBILITY-BILI.md`（B 站接口真实验证）。

## 零绑卡定版：代理 + KV 缓存（默认 `STORAGE_MODE=proxy`）

- **代理播放**：同步时只存元数据、时长与音频大小；播放时 Worker 实时向
  B 站 playurl 取新鲜直链（约 2 小时过期问题由此解决），把客户端 Range
  带 Referer 转发给 CDN，流式返回 206。HEAD 由 Worker 用已存大小应答
  （CDN 对 HEAD 返回 567 拦截页，实测）。
- **KV 缓存**：新节目优先按 20MiB 分块缓存进 KV（免费 1GB、单值 25MiB、
  写 1000 次/天，无需绑卡）。策略：KV 已用 <900MB 且单期 ≤200MB 才缓存；
  **收藏夹/稍后再看源优先于 UP 源**占用缓存；容量不足或写失败自动跳过
  走代理，不算同步失败。播放优先读 KV 分块，未缓存走代理。
  1GB 约缓存 23 小时（95kbps）到 33 小时（66kbps）音频。
- **可选 `r2` 模式**：代码保留，默认不用。开通 R2 需绑支付方式；
  如将来绑卡，取消 `wrangler.toml` 中 R2 注释并改 `STORAGE_MODE="r2"`。

## 功能边界（能 / 不能）

| 能力 | 零绑卡定版 |
|---|---|
| UP 主 / 收藏夹 / 稍后再看独立 RSS | ✅ 每源独立 token RSS |
| 每日自动同步（日本时间 09:00）+ 手动同步 | ✅ Cron 派发 Workflow |
| Apple Podcasts 播放/快进/断点续播 | ✅ Range/206/HEAD 正确实现（fMP4 真机待验，见下） |
| 节目元数据与 RSS 条目保留 | ✅ 永久保留，同步只增不删 |
| KV 缓存住的音频保留 ≥30 天 | ✅ 只删超过 30 天的缓存，绝不提前删腾位 |
| **全部音频落盘保证保留 30 天** | ❌ **降级**：未被 KV 缓存的节目音频源头在 B 站，UP 主删视频/转私密后该期不可播。Apple Podcasts 自动下载到 iPhone 的节目不受影响 |
| 历史视频无限回填落盘 | ❌ 元数据可回填（单源单次展开 20 个新视频逐日累积），音频受 KV 1GB 限制只缓存一部分 |
| 完全免费、零绑卡 | ✅ Workers/D1/KV/Workflows/Cron 均在免费档内 |

## 30 天保留策略（降级版，须知）

- 每期 `expires_at = fetched_at + 30 天`（首次成功拉取时间，非发布时间）。
- KV 缓存副本未满 30 天绝不删除：UP 主删视频、收藏夹/稍后再看移除、
  同步失败都不删；超过 30 天清理只删缓存分块，元数据与 RSS 条目永久保留，
  播放自动降级代理。
- 容量不足时暂停新增缓存（新节目走代理），绝不提前删未满 30 天缓存腾位。
- 未缓存节目的可播性取决于 B 站源头是否还在——这是零绑卡不用 R2 的
  明确代价，不等同落盘保证。

## 每日同步

Cron `0 0 * * *`（UTC 00:00 = 日本时间 09:00）派发 Workflow：
收藏夹/稍后再看源先行 → 逐源拉列表 → 展开分 P → 去重入库 →
逐期探针并优先缓存 KV → 过期清理（只删 >30 天）→ 刷新 RSS 缓存。
后台可手动触发全部或单源同步。下载/探针失败重试上限 3 次；
一源失败不影响其他源，错误记录在订阅源上。

## GitHub Actions 抓取（现行同步通道）

2026-12-12 生产实测：B 站对 Cloudflare Workers 出口 IP 全面 HTTP 412
（带有效登录 Cookie 也拦），Worker 内同步不可用。现行架构改为
GitHub Actions 定时抓取、Worker 只负责存储/RSS/播放：

- `.github/workflows/sync.yml`：每日 UTC 00:00（日本 09:00）+
  手动触发，Node 20 运行 `scripts/fetch.mjs`（零第三方依赖）。
  仓库 Secrets 需配置 `BILI_COOKIE`（B 站登录 Cookie）与
  `INGEST_TOKEN`（Worker 的 `ADMIN_TOKEN`），均不入代码/日志。
- fetcher 复用 Worker 版 B 站逻辑（WBI 签名、UP ps=30、收藏夹 ps=20、
  稍后再看、多 P 展开、playurl fnval=16 选最高 AAC、Range+Referer
  下载、backupUrl 兜底），节流 ≥1.5s，-352/-799/412 退避有限重试；
  单源失败不影响其他源，失败不清已有数据。
- Worker ingest 接口（`ADMIN_TOKEN` 鉴权）：`GET /api/ingest/sources`
  （启用源+已存清单+R2 已用）、`POST /api/ingest/episodes`
  （元数据 add-only upsert）、`PUT /api/ingest/audio/:bvid/:cid`
  （流式转存 R2，>8GB 容量守卫拒绝）、`POST /api/ingest/report`
  （记同步运行、更新源状态、刷新 RSS 缓存）。
- 音频落 R2 后 `expires_at = fetched_at + 30 天`，未满 30 天不删除；
  容量不足暂停新增并回报，绝不提前删腾位。

## 私人 RSS 与安全

- 每个订阅源独立 RSS：`/rss/{sourceId}/{token}.xml`，token 为
  HMAC-SHA256(TOKEN_SECRET, sourceId:tokenVersion) 派生；
  后台「重新生成 Token」递增版本，旧链接立即失效。
- 音频 `/a/{sourceId}/{token}/{audioId}.m4a`、封面同理受 token 保护；
  RSS 带 `itunes:block` 防目录收录。
- 管理 API 用 `ADMIN_TOKEN` Bearer 鉴权。
- B 站 Cookie 经后台更新，AES-GCM（`ENCRYPTION_KEY`）加密存 D1，
  永不回显、不打日志、不进 RSS/Git。
- 音频服务正确实现 GET/HEAD/Range/206/Content-Range/Accept-Ranges。

## 部署（零绑卡主线）

前置：Cloudflare 账户（免费计划即可）、Node.js 22+、`npm install`。
不需要绑卡，不需要开通 R2。

```bash
# 1. 创建 D1，把返回的 database_id 填入 wrangler.toml
npx wrangler d1 create bili2pod
npx wrangler d1 migrations apply bili2pod --remote

# 2. 创建 KV 命名空间，把返回的 id 填入 wrangler.toml 的 CACHE_KV
npx wrangler kv namespace create CACHE_KV

# 3. 设置 Secrets（不要写进代码/Git）
npx wrangler secret put ADMIN_TOKEN       # 后台登录令牌，自行生成长随机串
npx wrangler secret put TOKEN_SECRET      # RSS token 派生密钥，长随机串
npx wrangler secret put ENCRYPTION_KEY    # openssl rand -base64 32

# 4. 部署
npx wrangler deploy
```

部署后打开 `https://bili2pod.<你的子域>.workers.dev/`，用 `ADMIN_TOKEN` 登录：
先在「B 站 Cookie」区粘贴登录 bilibili.com 后的 Cookie（需含 `SESSDATA`，
系统校验登录态后加密保存），再添加 UP 主/收藏夹/稍后再看，
手动同步一次，复制 RSS 地址到 Apple Podcasts「通过 URL 添加节目」。

本地开发：复制 `.dev.vars.example` 为 `.dev.vars` 填占位值，
`npx wrangler d1 migrations apply bili2pod --local` 后 `npm run dev`
（D1/KV 均为本地模拟，不需要真实 id）。

## 测试

```bash
npm test           # node:test 纯模块测试（MD5/WBI/token/Range/过期/RSS/缓存优先级）
npm run typecheck  # tsc --noEmit
```

## 已知限制与未验证项

- **30 天落盘保证降级**：见「功能边界」。KV 只缓存得下约 23–33 小时音频，
  收藏夹/稍后再看优先；其余节目依赖 B 站源头 + Apple Podcasts 本地下载。
- **fMP4 兼容性待真机验证**：B 站 DASH 音频是 fragmented MP4
  （ftyp iso5/dash + 头部 moov，AAC-LC），Apple Podcasts 能否直接播放
  尚未真机测试；若不能播，需做容器重封装（纯 box 层操作，不转码）。
- **收藏夹/稍后再看接口待真实 Cookie 验证**：接口路径与字段按社区文档
  实现并做防御式解析，部署后需用真实 Cookie 验证并按实际返回修正。
- **Workers 出口 IP 风控未验证**：B 站接口已在沙箱真实验证（WBI 签名、
  ps=30 分页、Range+Referer 下载、567/412 处置），但 Workers 出口 IP
  的风控强度可能不同，部署后需实测；代码已内置节流与退避。
- 历史回填：单源单次最多展开 20 个新视频、处理 100 期，多日同步累积补全。
- 多 P 视频每 P 一期节目；同一视频多源共享一份音频记录与缓存。

## 故障排查

- 同步失败：后台订阅源卡片显示 `last_error`；-352/-799/412 为风控，
  等待下轮或手动重试；Cookie 失效在后台重新粘贴。
- 节目音频 failed：节目表显示错误原因；attempts 达 3 后不再自动重试，
  可在 D1 中把该行 attempts 清零后手动同步。
- RSS 不更新：确认订阅源启用、最近同步成功；token 轮换后需重新订阅。
- 播放 502：代理取直链失败（源头删除/Cookie 失效/风控）；
  已 KV 缓存的节目不受影响。
- KV 缓存满：后台首页看「KV 缓存音频」用量；满后新节目自动走代理，
  超过 30 天的缓存会在每日同步时自动清理。
