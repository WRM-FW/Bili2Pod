# Bili2Pod

<p align="center">
  <a href="README_EN.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/WRM-FW/Bili2Pod/actions/workflows/sync.yml"><img src="https://github.com/WRM-FW/Bili2Pod/actions/workflows/sync.yml/badge.svg" alt="Sync workflow"></a>
  <a href="https://github.com/WRM-FW/Bili2Pod/blob/main/LICENSE"><img src="https://img.shields.io/github/license/WRM-FW/Bili2Pod" alt="License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white" alt="Node.js 20+"></a>
  <a href="https://developers.cloudflare.com/workers/"><img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workers"></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-Remote%20Server-6E56CF" alt="Remote MCP Server"></a>
</p>

Bili2Pod 是一个自托管的私人播客工具：把哔哩哔哩（B 站）UP 主投稿、个人收藏夹和「稍后再看」转换成各自独立的 RSS 订阅源，音频以 AAC 保存到自己的 Cloudflare R2，再用 Apple Podcasts 等支持 RSS 的播客客户端通过 URL 订阅收听。

它面向个人使用，不需要自己维护一台常驻服务器。抓取由 GitHub Actions 运行（每晚 23:30 北京时间由 Muse 主动触发，不用 GitHub 自带 schedule 定时），Cloudflare Worker 负责数据写入、RSS 和音频播放。日常控制推荐通过云端 MCP Server 交给 AI Agent 完成（查状态、加源、改保留集数、触发同步、创建聚合 RSS），手机上没电脑也能用；网页管理后台作为辅助，用于登录配置、复制 RSS 等操作。

> 本项目与哔哩哔哩无隶属或合作关系。部署前请先阅读文末的[隐私与安全](#隐私与安全)、[免责声明](#免责声明)和[许可证](#许可证)。

## 功能

- 三类订阅源：UP 主、收藏夹、「稍后再看」，每个源生成一条独立的私人 RSS。
- UP/收藏夹多 P 视频按分 P 展开，每 P 对应一期节目；「稍后再看」中的多 P 视频整条跳过，不下载、不进 RSS。同一视频被多个源引用时共享同一份音频。
- 每源保留集数可自定：默认 RSS 最新 10 集，可选全部拉取或自定义个数（加源时选，已有源可在卡片上改）；节目简介中附原视频链接。UP 源按视频发布时间排序，收藏夹/「稍后再看」按加入时间排序（新加入的旧视频也会排在前面）。
- 管理后台采用液态玻璃风格（半透明毛玻璃卡片、胶囊控件），桌面与手机均可使用；导航为「概览 / 订阅源 / 聚合源 / 设置」四个页签（手机为底部 dock），聚合源有独立页签。
- 同步每晚 23:30（北京时间）由 Muse 主动触发（经 MCP `sync_all` dispatch GitHub Actions；GitHub 自带 schedule 定时实测延迟严重，已取消），也可随时手动启动：后台点「同步」或在 GitHub Actions 页面手动运行；添加订阅源不会自动触发。自行部署时可用自己的调度器/Agent 在固定时间调用 MCP `sync_all`，或手动触发。
- 音频落盘到 R2，支持 Range 请求，可在播客客户端中拖动进度、断点续播。
- 抓取范围按保留集数：保留 N 集时抓取多 P 展开后最多 N+2 集候选（2 集失败缓冲），超出不建节目不下载，多余集数在清理时删除；全部拉取时分页拉完、候选不限（下载每轮成功配额 150 集、源间轮转、失败/跳过不扣配额）。「稍后再看」多 P 整条跳过；音频超过 100MB 或需充电/付费的集不落盘，后台标注「体积超限」/「充电/付费」且不再重试。每日清理把每源关联修剪到候选上限（全部拉取不修剪集数，但解除稍后再看多 P 关联），无源引用的孤儿节目与音频一并删除。
- 音频保留 30 天（自拉取起算），到期删副本、元数据保留；R2 总用量超过 9 GB 时按拉取时间最旧优先删副本（含未满 30 天）到 8.5 GB 以下，避免新下载卡住。删除订阅源会级联删除仅属于该源的节目与音频，被其他源共享的保留。
- RSS、音频和封面地址均带每源独立 token；后台可重新生成 token，旧 RSS 地址随即失效。
- **云端 MCP Server（推荐的主要控制方式）**：独立 Worker 部署在自己的域名下，AI Agent 连上后即可用自然语言查统计、列订阅源与每集占用、添加订阅源、改保留集数、暂停/恢复、手动同步、创建/编辑/暂停聚合 RSS。工具分级与安全边界见[MCP Server](#mcp-server推荐)。
- **聚合型 RSS**：可创建多个聚合，把多个频道混合成一条 RSS（名称自定义、频道自选、集数默认包含各频道全部已落盘集、总数为各频道集数之和（可选自定义上限）、按视频发布时间混排、标题带频道名前缀）。封面可自定义：网页后台上传图片（存 R2）或填 https 图片 URL，MCP 创建/编辑时也可填 `cover_url`，不设置用默认封面（建议 1400×1400）。聚合可暂停（RSS 输出空频道，链接不变）/恢复/删除，删聚合不影响频道与音频；创建后直接复制链接订阅，无需等同步。
- 中文管理后台（辅助）：添加、启用/停用、删除订阅源，设置每源保留集数，查看每源拉取集数/已落盘/待下载/存储占用并展开每集占用，复制 RSS 地址；创建、编辑、暂停、删除聚合 RSS 并自定义封面。

## 架构

```text
GitHub Actions（scripts/fetch.mjs，每晚 23:30 由 Muse 主动触发 / 手动触发）
    │  抓取 B 站列表与音频（使用自己的登录 Cookie）
    ▼
Cloudflare Worker ingest 接口（ADMIN_TOKEN 鉴权）
    │  写入元数据、流式转存音频
    ▼
D1（订阅源 / 节目 / 同步记录 / RSS 缓存）   R2（AAC 音频）   KV（绑定保留）
    │
    ▼
Cloudflare Worker（管理后台 / 私人 RSS / 音频播放） ──▶ Apple Podcasts 等播客客户端
    ▲
    │  Admin API（内部转发）
独立 MCP Worker（mcp/，MCP_TOKEN 鉴权） ◀── AI Agent（电脑 / 手机）
```

为什么抓取不放在 Worker 里：实测 B 站会对 Cloudflare Workers 出口 IP 返回 HTTP 412 拦截，即使带有效登录 Cookie 也一样。因此现行架构把抓取放在 GitHub Actions 出口完成，Worker 只负责 ingest、存储、RSS 与播放，不直接请求 B 站抓取接口。

为什么需要自定义域名：`*.workers.dev` 在中国大陆通常无法访问，手机上的播客客户端拉不到 RSS 和音频。给 Worker 绑定自己域名下的子域名（例如 `pod.example.com`）后，后台、RSS 和音频都走该域名即可正常使用。GitHub Actions 回写 ingest 时可使用 `workers.dev` 地址或自定义域名。

各组件分工：

| 组件 | 用途 |
|---|---|
| GitHub Actions | 由外部调度或手动运行 `scripts/fetch.mjs`，抓取列表、下载音频、回写 Worker |
| Cloudflare Worker | 管理后台静态页、管理 API、ingest 接口、RSS、音频/封面播放 |
| 独立 MCP Worker（`mcp/`） | 云端 MCP Server，AI Agent 的控制入口，内部转发 Admin API |
| Cloudflare D1 | 订阅源、节目与音频元数据、同步记录、RSS 缓存、加密保存的 B 站 Cookie |
| Cloudflare R2 | AAC 音频文件（`bili2pod-audio` bucket） |
| Cloudflare KV | `CACHE_KV` 绑定，当前配置要求创建并绑定 |

## 部署

### 前置条件

- 一个 Cloudflare 账户，并已开通 R2（开通 R2 需要绑定支付方式，见[费用与免费额度](#费用与免费额度)）。
- 一个 GitHub 账户和本仓库的副本（Fork 或克隆后推到自己的仓库），用于运行 Actions 同步。
- 本地 Node.js 20 或更新版本。
- 一个自己可管理的域名，并已把该域名接入 Cloudflare（用于给 Worker 绑自定义域名；仅在大陆以外使用时可省略，但仍建议绑定）。
- 一个 B 站账号的登录 Cookie（含 `SESSDATA`），收藏夹和「稍后再看」必须使用。

### 1. 创建 Cloudflare 资源

```bash
npm install

# D1 数据库：把命令输出的 database_id 填入 wrangler.toml
npx wrangler d1 create bili2pod
npx wrangler d1 migrations apply bili2pod --remote

# KV 命名空间：把输出的 id 填入 wrangler.toml 的 CACHE_KV
npx wrangler kv namespace create CACHE_KV

# R2 存储桶（名称须与 wrangler.toml 中 bucket_name 一致）
npx wrangler r2 bucket create bili2pod-audio
```

然后编辑 `wrangler.toml`：把 `database_id` 和 KV 的 `id` 换成自己账户下刚创建资源的值，确认 `STORAGE_MODE = "r2"`，R2 绑定 `AUDIO` 指向自己的 bucket。不要沿用仓库里可能留下的示例 ID。

### 2. 设置 Worker Secrets

以下 Secret 只通过 Wrangler 设置，不要写进代码、配置文件或 Git：

```bash
npx wrangler secret put ADMIN_TOKEN       # 后台登录令牌，自行生成足够长的随机字符串
npx wrangler secret put TOKEN_SECRET      # RSS token 派生密钥，另一串长随机字符串
npx wrangler secret put ENCRYPTION_KEY    # 32 字节随机数的 base64，例如 openssl rand -base64 32 的输出
npx wrangler secret put OWNER_EMAIL       # 可选，RSS 中 itunes:owner 的邮箱
```

| Secret | 用途 |
|---|---|
| `ADMIN_TOKEN` | 管理后台登录与管理 API 鉴权；GitHub Actions 的 `INGEST_TOKEN` 填同一个值 |
| `TOKEN_SECRET` | 派生每个订阅源的 RSS/音频访问 token；更换后所有旧 RSS 地址失效 |
| `ENCRYPTION_KEY` | AES-GCM 加密 D1 中保存的 B 站 Cookie 和 GitHub Token；丢失或更换后已保存的 Cookie 与 Token 无法解密，需重新填写 |
| `OWNER_EMAIL` | 可选，写入 RSS 的 `itunes:owner` 邮箱，Apple Podcasts 建议填写 |

另有一个非 Secret 的变量 `PUBLIC_ORIGIN`，在 `wrangler.toml` 中设置（见下一步），用于固定 RSS 内链域名。

### 3. 部署 Worker 并绑定自定义域名

仓库不包含二进制封面资产，部署前先生成默认封面与图标：

```bash
python3 scripts/make-cover.py   # 生成 public/podcast-cover.jpg、favicon.jpg、apple-touch-icon.jpg
npx wrangler deploy
```

部署后先用 `https://bili2pod.<你的子域>.workers.dev/` 验证后台能打开，再绑定自定义域名：在 Cloudflare 控制台进入该 Worker 的 Settings → Domains & Routes → Add Custom Domain，填入自己的域名或子域名（例如 `podcast.example.com`），按提示完成 DNS。同时把 `wrangler.toml` 中的 `PUBLIC_ORIGIN` 改成该域名（例如 `https://podcast.example.com`）并重新部署，RSS 内链（音频、封面、self link）才会固定走新域名。之后后台、RSS 和音频统一使用该自定义域名；旧域名可保留一段时间过渡，但新订阅应使用新域名生成的 RSS。

### 4. 配置 GitHub Actions 同步

同步工作流是仓库中的 `.github/workflows/sync.yml`，只保留手动触发（`workflow_dispatch`），不设 GitHub `schedule` 定时（实测延迟可达数小时至逾十小时）。每晚 23:30（北京时间）由 Muse 定时任务经 MCP `sync_all` 主动 dispatch；自行部署可用自己的调度器/Agent 定时调用 MCP `sync_all`，或手动触发。部署到自己的仓库后需要做两件事：

1. 修改工作流中的 `WORKER_BASE`，改成自己的 Worker 地址（`https://bili2pod.<你的子域>.workers.dev` 或自定义域名 `https://pod.example.com`）。
2. 在仓库 Settings → Secrets and variables → Actions 中添加两个 Secret：

| Actions Secret | 值 |
|---|---|
| `BILI_COOKIE` | 自己 B 站账号的登录 Cookie，需含 `SESSDATA` |
| `INGEST_TOKEN` | 与 Worker 的 `ADMIN_TOKEN` 相同的值 |

Cookie 和 token 只放在 Secrets 中，不要提交到仓库，也不要出现在日志里。Fork 的仓库默认可能禁用 Actions，需在 Actions 标签页手动启用工作流。

### 5. 首次验证

在 GitHub 仓库的 Actions 页面手动运行一次 `bili2pod-sync` 工作流，确认运行成功、后台能看到节目和同步记录，再把 RSS 添加到播客客户端。

本地开发：把 `.dev.vars.example` 复制为 `.dev.vars` 并填入占位值，执行 `npx wrangler d1 migrations apply bili2pod --local` 后运行 `npm run dev`。`.dev.vars` 已被 `.gitignore` 忽略，不要提交真实值。

## 使用方法

日常控制推荐走 [MCP Server](#mcp-server推荐) 交给 AI Agent；以下网页后台流程用于首次配置和 MCP 不暴露的操作（删源、换 Token、填 Cookie/GitHub Token、复制 RSS）。

1. 打开后台 `https://pod.example.com/`，用 `ADMIN_TOKEN` 登录。
2. 添加订阅源：
   - **UP 主**：输入 UID 或 UP 主主页 URL。
   - **收藏夹**：输入收藏夹 ID（数字）；如需在后台拉取自己的收藏夹列表选择，先在后台「B 站 Cookie」区保存登录 Cookie。注意后台保存的 Cookie 与 Actions 的 `BILI_COOKIE` 是两处独立配置，实际抓取用的是 Actions Secret，Cookie 更新或轮换时两处都要改。
   - **稍后再看**：无需输入，直接添加。
3. 同步：每晚 23:30（北京时间）由 Muse 主动触发自动同步；添加订阅源不会自动同步，新源需手动触发一次或等当晚 23:30。手动触发：点后台「同步」/「立即同步全部」通过 GitHub Actions 触发，前提是已在后台「GitHub Token（同步触发）」卡片填入 Fine-grained token（仅授权本仓库、Actions 权限 Read and write），token 加密保存在 D1 中。未填时点同步会提示先配置；也可直接在 GitHub Actions 页面手动运行 `bili2pod-sync` 工作流。
4. 同步完成后，在后台订阅源卡片上点「复制 RSS」。
5. 在 iPhone 的 Apple Podcasts 中打开「资料库」，选择通过 URL 添加节目，粘贴 RSS 地址即可订阅。其他支持 RSS 的播客客户端同理。
6. 聚合 RSS（可选）：在后台「聚合源」页签点「创建聚合」，填名称、勾选频道、集数默认全部（各频道集数之和，可选自定义上限），封面可上传图片或填 https 图片 URL；或直接让 AI Agent 通过 MCP 创建。聚合按视频发布时间混合各频道全部已落盘节目（总数为各频道集数之和，跨源同集各出一集），创建后复制链接订阅即可，不必等同步。暂停聚合后 RSS 输出空频道，恢复后集数回来，链接不变。

使用须知：

- RSS 包含的集数由每源保留设置决定（默认最新 10 集，全部拉取则包含全部已落盘集）；改设置后 RSS 立即生效，拉取范围在下次同步（每晚 23:30 主动触发或手动）/每日清理时调整。已下载到客户端的节目不受影响。
- 音频在 R2 中保留 30 天（自拉取起算）；到期或 R2 超 9 GB 容量淘汰时音频副本会被清理（最旧优先），该集仍在 RSS 候选内时下轮同步可重新拉取。
- 抓取范围由保留集数决定：保留 N 集只抓最新 N+2 集候选，更早内容不建节目、不下载；选全部拉取则分页拉完（稍后再看多 P 仍整条跳过）。
- RSS 地址包含访问 token，等同于密码：不要公开分享。怀疑泄露时在后台对该源点「重新生成 Token」，然后用新地址重新订阅。
- Cookie 失效（改密码、退出登录、风控等）会导致同步失败，更新 Actions Secret `BILI_COOKIE`（以及后台保存的 Cookie，如有）后重新运行工作流即可。

## 费用与免费额度

个人使用通常可以落在各服务的免费额度内，但有一个前提：**开通 Cloudflare R2 需要绑定支付方式**，即使实际用量在免费额度内、账单为 0，也必须先完成绑卡订阅。没有绑卡就无法创建 R2 bucket，本项目的音频落盘也就无从谈起。

以下为撰写时各服务的免费额度，平台规则可能调整，请以 Cloudflare 与 GitHub 官方定价页为准：

| 服务 | 免费额度（约） | 超出后 |
|---|---|---|
| Cloudflare Workers | 100,000 次请求/天 | 免费计划下超限请求会被拒绝，次日恢复 |
| Cloudflare D1 | 5 GB 存储、500 万行读/天、10 万行写/天 | 免费计划下超限查询会被拒绝 |
| Cloudflare KV | 1 GB 存储、10 万次读/天、1,000 次写/天 | 免费计划下超限操作会失败 |
| Cloudflare R2 | 10 GB-月存储、100 万次 Class A 操作/月、1,000 万次 Class B 操作/月，出站流量免费 | 按量计费（存储约 0.015 美元/GB-月，操作按百万次计），从绑定的支付方式扣款 |
| GitHub Actions | 公开仓库免费；私有仓库每月有免费分钟数（视账户计划而定） | 超出后按分钟计费或暂停运行 |

为避免 R2 超额产生费用，程序内置了容量清理：R2 总用量超过 9 GB 时（每日清理或新音频写入前）按拉取时间最旧优先删除音频副本、含未满 30 天的，删到 8.5 GB 以下再放行新下载；淘汰后仍超 9 GB 才暂停新增并回报。注意这只是程序层面的保护，不是 Cloudflare 侧的消费上限；请自行在 Cloudflare 控制台关注用量和账单，必要时设置用量告警。

## 隐私与安全

- 本项目是单用户自托管工具：后台只有一个 `ADMIN_TOKEN`，没有多用户和权限分级，不要把后台地址和 token 交给他人。
- B 站 Cookie 是账号登录凭证。Actions 侧只存放在 GitHub Secrets；后台保存的 Cookie 经 AES-GCM 加密后存入 D1，不回显、不写入 RSS 和日志。仍然不要把 Cookie 提交到 Git、发到聊天或贴到任何公开位置；怀疑泄露时立即退出 B 站登录以使旧 Cookie 失效，并更新两处配置。
- RSS、音频、封面地址中的 token 由 `TOKEN_SECRET` 派生。拿到 RSS 地址的人就能收听该源的全部节目，请按密码对待；泄露后在后台重新生成 token。
- `ADMIN_TOKEN`、`TOKEN_SECRET`、`ENCRYPTION_KEY` 只存放在 Cloudflare Secrets 中；`BILI_COOKIE`、`INGEST_TOKEN` 只存放在 GitHub Actions Secrets 中。任何一处泄露都应立即轮换，并同步更新关联配置（例如改 `ADMIN_TOKEN` 后要改 Actions 的 `INGEST_TOKEN`）。
- 音频和元数据保存在自己的 Cloudflare 账户中，RSS 带防目录收录标记，不会被播客目录主动收录；但知道地址的人仍可直接访问，这不是访问控制之外的额外保护。
- 请勿把真实域名、token、RSS 地址、Cookie、邮箱或账户 ID 写进公开仓库的 README、Issue 或截图中。

## MCP Server（推荐）

推荐把 MCP 作为主要使用路径：部署一次云端 MCP Server 后，日常操作直接对 AI Agent 说即可，不必打开后台网页。`mcp/` 是独立部署的云端 MCP Server（单独一个 Worker，原 Bili2Pod Worker 不动），支持远程 MCP（Streamable HTTP）的 AI 客户端均可连接，包括手机端，没电脑也能控制自己的服务。它内部通过 HTTPS 转发 Admin API，`ADMIN_TOKEN` 只存放在该 Worker 的 Secret 中；客户端用独立的 `MCP_TOKEN` 以 Bearer 方式鉴权。

### 工具清单

- 只读：`get_stats`（总览统计）、`list_sources`（源列表与每源占用，RSS 私链脱敏）、`list_episodes`（某源每集占用）、`list_sync_runs`（同步记录）、`cookie_status`、`gh_token_status`、`list_fav_folders`（收藏夹列表）、`get_rss_url`（单独取某源 RSS 私链）、`list_aggregates`（聚合列表，私链脱敏）、`get_aggregate_rss_url`（单独取聚合 RSS 私链）。
- 普通写：`add_source`（添加订阅源，不自动同步）、`set_keep_limit`（改保留集数）、`pause_source` / `resume_source`、`sync_source` / `sync_all`（手动同步，10 分钟冷却防滥触发）、`create_aggregate` / `update_aggregate`（创建/编辑聚合，可填 `cover_url` https 封面）、`pause_aggregate` / `resume_aggregate`、`delete_aggregate`（需 `confirm: true`，只删聚合本身）。
- 不暴露：删源、换 RSS Token、立即清理；写 Cookie、写 GitHub Token、ingest 接口永不暴露。这些操作请用网页后台完成。聚合封面上传图片也在网页后台完成。

### 部署 MCP Worker

在主 Worker 已部署的前提下：

```bash
cd mcp
# 编辑 wrangler.toml：把 Admin API 地址改为自己的域名，例如 https://podcast.example.com
npx wrangler deploy
npx wrangler secret put ADMIN_TOKEN   # 与主 Worker 相同的 ADMIN_TOKEN
npx wrangler secret put MCP_TOKEN     # 自己生成一串长随机字符串，例如 openssl rand -base64 32
```

再给该 Worker 绑定自己的子域名（例如 `mcp.podcast.example.com`）：Cloudflare 控制台进入该 Worker 的 Settings → Domains & Routes → Add Custom Domain。`MCP_TOKEN` 只填进客户端配置，不要写进代码或 Git；泄露后重新 `wrangler secret put MCP_TOKEN` 轮换即可。

### 客户端配置与使用

把域名和 token 换成自己的：

```json
{
  "mcpServers": {
    "bili2pod": {
      "url": "https://mcp.podcast.example.com/mcp",
      "headers": { "Authorization": "Bearer <MCP_TOKEN>" }
    }
  }
}
```

连上后 Agent 会自动读到工具列表与说明，直接用自然语言下达即可，例如「查一下 Bili2Pod 状态」「把这个 UP 主加为订阅源，保留 20 集」「同步全部」「把这三个频道做成一个聚合 RSS，叫通勤精选」。注意拿到 `MCP_TOKEN` 就能加源和触发同步，只填进自己使用的 Agent，不要外传。 Agent 提交同步 Action 后不需要等待运行完成（耗时较长），提交后直接把 RSS 订阅链接给用户即可，节目会在后台陆续落盘。

## 故障排查

- **同步失败 / 工作流报错**：先看 GitHub Actions 运行日志和后台订阅源上的错误信息。B 站风控类错误（如 -352、-799、412）通常稍后手动重试即可；Cookie 失效则更新 `BILI_COOKIE` 后重跑。一源失败不影响其他源，失败不会清空已有数据。
- **大陆打不开后台或 RSS**：确认已给 Worker 绑定自定义域名，并用自定义域名访问，而不是 `workers.dev` 地址。
- **Apple Podcasts 添加失败或不更新**：确认 RSS 地址完整、token 未被重新生成、最近一次同步成功；RSS 集数由每源保留设置决定，旧集消失属于正常行为。
- **某集无法播放**：可能是音频已超过 30 天被清理，或当时同步未成功落盘；查看后台节目状态，必要时等下一轮同步补齐。
- **新节目迟迟不落盘**：检查 R2 用量与同步日志中的容量淘汰/507 信息，或该集是否超出该源保留集数 + 2 的候选范围、是否被标注为「体积超限」（>100MB）/「充电/付费」跳过（这两类不落盘）；全部拉取无候选限制，下载每轮成功配额 150 集；确认已手动点过「同步」或等每晚 23:30 主动触发同步。

## 开发与测试

```bash
npm test           # node:test 单元测试
npm run typecheck  # tsc --noEmit
```

## 免责声明

- 本项目为个人学习与自用工具，与哔哩哔哩无任何隶属、授权或合作关系；文中出现的名称与商标归各自权利方所有。
- 通过本工具获取的音频及节目内容，其版权归原作者及相关权利方所有。本项目仅提供技术手段，不授予任何内容权利；请勿将抓取到的内容再分发、公开传播或用于商业用途。
- 本工具使用的是非官方接口，接口字段、风控策略和可用性随时可能变化，功能可能部分或全部失效，作者不保证持续可用。
- 使用自己的账号 Cookie 自动化访问可能违反平台服务条款，并可能导致账号被限制、封禁或其他后果；是否使用、如何使用以及由此产生的一切风险与责任，均由使用者自行承担。
- 本软件按「现状」提供，不附带任何明示或默示担保；因使用本软件产生的任何损失，作者不承担责任（详见 LICENSE 中 GPL-3.0 第 15、16 条）。

## 许可证

本项目采用 [GNU General Public License v3.0](LICENSE)（SPDX：`GPL-3.0-only`）发布。GPL-3.0 是 copyleft 许可证，简要来说：

- 你可以自由使用、复制、修改和分发本软件，也可以用于商业用途并收费。
- 如果你分发本软件或其衍生作品（包括修改版），必须以 GPL-3.0 同一许可证开源，并向接收者提供对应源代码，保留版权与许可证声明。
- 你不能把本软件或其衍生作品改成闭源或附加与 GPL-3.0 冲突的限制。

以上只是便于理解的摘要，不构成法律意见；具体权利义务以 [LICENSE](LICENSE) 全文为准。
