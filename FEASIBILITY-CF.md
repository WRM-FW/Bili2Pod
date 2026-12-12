# Cloudflare 免费计划限制核实报告（Bili2Pod 私人播客）

- 核实日期：2026-12-12
- 来源：仅 Cloudflare 官方文档 developers.cloudflare.com（每项附 URL）
- 项目假设：Workers + D1 + R2 + Cron + Pages/Static Assets；每日同步 B 站 UP 主/收藏夹/稍后再看，音频流式存 R2，RSS + Range 音频服务，Apple Podcasts 播放，音频保留 ≥30 天。

## 结论先行

**免费可行，但架构必须按三个硬限制设计，不能把同步当普通服务器脚本写：**

1. **CPU 10ms/次调用**（HTTP、Cron、Workflow step、Queue consumer 均为 Workers Free 的 10ms CPU）。等网络 I/O 不计 CPU，所以流式下载/转发本身不吃 CPU；但 JSON 解析、WBI 签名、RSS XML 拼装、哈希都吃。必须拆小步、缓存 RSS、分页增量，避免单次调用做重活。
2. **单次调用外部子请求 50 个**（另有 1,000 个 Cloudflare 内部服务子请求）。Cron 一次同步 10 个源 × 多页 + 多个音频下载必然超限 → Cron 只负责派发，实际工作拆到 Workflows steps 或 Queues 消息，一源/一期一步。
3. **R2 免费存储 10 GB-month**。30 天保留下，持续新增上限约 333 MB/天；按每天 5 期 × 30MB = 4.5GB 稳态，免费内；超了不是停服而是按量扣费（须绑支付方式），所以必须做容量保护暂停新增、绝不提前删未满 30 天。

另：**R2 开通需要完成订阅 checkout、账户须有带支付方式的 billing profile**（免费额度内 $0，但超额自动扣费）；**Workflows 与 Queues 在 2026 年均已进入 Workers Free**，可直接用，不必为分批付费。

---

## 1. Workers Free

| 项目 | Free 限制 | 说明/对本项目影响 |
|---|---|---|
| 请求数 | 100,000/天（UTC 00:00 重置），突发 1,000/分钟 | RSS 轮询+音频 Range+后台 API 私人用量远低于此 |
| CPU 时间（HTTP） | **10 ms/次调用** | 只算 CPU 执行，等 fetch/KV/D1 不计 |
| CPU 时间（Cron） | **10 ms/次调用** | Cron 只能派发任务，不能自己跑同步 |
| Duration/wall time（HTTP） | 无硬上限（客户端保持连接期间）；`waitUntil()` 响应后最多延 30 秒 | 音频 Range 流式响应可长；不能靠 waitUntil 在后台下载大文件 |
| Duration（Cron） | **15 分钟 wall time/次** | 配合 10ms CPU，Cron 内只能做轻量派发 |
| 内存 | 128 MB/isolate | 禁止把整期音频读入内存再 put，必须流式 |
| 子请求 | **50 个外部/次调用**；1,000 个 Cloudflare 内部服务/次 | B 站 API+音频 fetch 算外部；D1/R2 绑定算内部 |
| 同时出站连接 | 6/请求 | 并发下载要限流 |
| 请求体大小 | 100 MB（Free 账户计划） | 指入站请求体；出站 fetch 下载音频不受此限（受流式与 wall time 约束） |
| 响应体大小 | 无强制上限（CDN 缓存上限 512MB） | Range 响应没问题 |
| Cron Triggers 数量 | **5/账户** | 每日同步 1 个 + 清理可合并同一 Cron，够用 |
| Worker 数量/大小 | 100 个；64 MiB（未压缩） | 够用 |
| 环境变量+Secrets | 64/Worker，单个 ≤5 KB | B 站 Cookie 若超 5KB 需拆分或存 D1 加密字段——**实测 Cookie 长度** |
| workers.dev 子域 | 每账户一个 `<account>.workers.dev`，Worker 为 `<name>.<account>.workers.dev`，自动 HTTPS；官方定位个人/爱好项目，生产建议自定义域名 | 私人播客可直接用，无需买域名；注意 Browser Integrity Check 作用于该域，Apple Podcasts 抓取需真机验证 |
| Secrets | `wrangler secret put` 加密存储，部署后不可见；与 vars 同名互斥；本地 `.dev.vars` | Cookie/管理口令放 Secret；更新 Cookie 需重新 put（会生成新版本并立即部署） |

来源：
- https://developers.cloudflare.com/workers/platform/limits
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/configuration/secrets/
- https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
- https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/

## 2. D1 Free

| 项目 | Free 限制 |
|---|---|
| 存储 | 5 GB 总量（账户级）；单库最大 500 MB；最多 10 个库 |
| 行读 | 5,000,000/天 |
| 行写 | 100,000/天 |
| 单行/字符串/BLOB | ≤2,000,000 bytes（2 MB） |
| 单条 SQL 长度 | ≤100,000 bytes |
| 每表列数 | ≤100 |
| 每 Worker 调用查询数 | 受子请求限：Free 50（内部服务口径见 Workers limits） |
| 查询结果大小 | 50 MB 上限（2026-11-04 起执行） |
| Time Travel | 7 天（Free） |
| 超限行为 | 当日查询直接报错至 UTC 午夜重置，数据不受影响 |

本项目元数据量（源/节目/任务）远低于上限；注意索引计入存储与行写，查询加索引避免全表扫描虚增行读。

来源：
- https://developers.cloudflare.com/d1/platform/pricing
- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/d1/reference/faq

## 3. R2 Free

| 项目 | Free/价格 |
|---|---|
| 存储 | **10 GB-month/月免费**；Standard 超额 $0.015/GB-month（2027-01-01 新订阅涨至 $0.0185，存量 2027-03-15） |
| Class A 操作（Put/List/CreateMultipart/UploadPart/Complete 等写类） | 1,000,000/月免费；超额 $4.50/百万 |
| Class B 操作（Get/Head 等读类） | 10,000,000/月免费；超额 $0.36/百万 |
| Delete/AbortMultipart | 免费操作 |
| 出站流量（egress） | **免费**（所有存储类） |
| 开通条件 | 须有 R2 订阅：Dashboard 完成 checkout flow 添加订阅；CLI/MCP 激活要求账户已有 **带支付方式的 billing profile**。免费额度内账单 $0，超额按量扣费；支付方式失效可能暂停 R2 访问（数据保留，30 天不更新可能删除） |
| 单对象大小 | 最大 5 TiB；单次 PUT ≤5 GiB；multipart ≤4.995 TiB |
| Multipart | 每 part 5 MiB–5 GiB（末 part 除外），最多 10,000 parts；各非末 part 须等大；未完成上传默认 7 天过期；每 part 计 1 次 Class A，multipart 至少 3 次 Class A |
| 同 key 并发写 | 1 次/秒 |
| Presigned URL | 支持（S3 API 签名，GET/PUT 均可，自定义过期）；需 R2 API token/access key。**本项目不建议**：音频访问控制应走 Worker token 校验+Range，presigned 链接泄露即公开且过期与 RSS 长期地址冲突 |
| Workers 绑定 put | `put(key, ReadableStream)` **要求流长度已知**：带 Content-Length 的请求/响应体，或 FixedLengthStream 的 readable 半边；chunked/TransformStream readable 会抛 TypeError。`uploadPart` 同理 |
| Workers 绑定 get Range | `get(key, {range})`，range 可传 `R2Range`（offset/length/suffix）或直接传请求 `Headers`；范围不可满足抛错（10039）。返回对象含实际 `range`，据此构造 206/Content-Range |

来源：
- https://developers.cloudflare.com/r2/pricing
- https://developers.cloudflare.com/r2/get-started
- https://developers.cloudflare.com/r2/platform/limits/
- https://developers.cloudflare.com/r2/objects/upload-objects
- https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
- https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/
- https://developers.cloudflare.com/changelog/product/agents （2026-11-25 CLI 激活订阅：须 billing profile 带支付方式）

## 4. Workflows Free

**免费可用**（官方 FAQ 明示 Yes）。

| 项目 | Workers Free |
|---|---|
| Steps | 3,000/天 |
| 请求 | 100,000/天，与 Workers 请求共享 |
| CPU | 10 ms/次调用（每 step） |
| Step wall time | 无上限（等 I/O 不受限） |
| 状态存储 | 1 GB-month |
| 每 Workflow 最大 steps | 1,024 |
| 并发实例 | 100/账户；排队上限 100,000 |
| 执行次数 | 100,000/天（与 Workers 日限共享） |
| 实例状态保留 | 完成后 3 天 |
| step 结果/事件 payload | ≤1 MiB |
| step.sleep | 最长 365 天 |

对本项目：每日同步 = 1 个 Workflow 实例，一源一步、一期音频下载一步，每天几十 steps，远低于 3,000/天；step 内流式下载音频 wall time 无上限、I/O 不计 CPU，是免费档下最合适的长任务载体。注意 step 结果不能回传大对象，只回元数据。

来源：
- https://developers.cloudflare.com/workflows/reference/pricing
- https://developers.cloudflare.com/workflows/reference/limits

## 5. Queues Free

**2026-02-04 起进入 Workers Free**（此前需 Paid，旧文档页可能残留「You need a Workers Paid plan」字样，以 pricing 页与 changelog 为准）。

| 项目 | Workers Free |
|---|---|
| 标准操作 | 10,000/天（每 64KB 写/读/删各计 1；一条消息典型 3 操作） |
| 队列数 | 10,000/账户 |
| 消息保留 | 24 小时（不可配置） |
| Consumer wall time | 15 分钟/次调用；CPU 仍 10ms（Free） |

评估：每天几十条下载消息 ≈ 百余操作，免费内绰绰有余；但消息只保留 24 小时、失败重试窗口短，且多步编排（源→列表→逐期下载→汇总报告）不如 Workflows 直观。推荐 **Workflows 为主**；Queues 可作备选/削峰，不必两者都上。

来源：
- https://developers.cloudflare.com/queues/pricing/
- https://developers.cloudflare.com/queues/platform/pricing
- https://developers.cloudflare.com/changelog/2026-02-04-queues-free-plan/

## 6. Pages Free 与 Static Assets

| 项目 | Free |
|---|---|
| 静态资源请求 | 免费、无限（Pages 与 Workers Static Assets 均然） |
| Pages Functions 请求 | 计入 Workers 额度（与 Workers 请求共享 100,000/天、10ms CPU）——Functions 本质就是 Worker |
| Pages 构建 | 500 次/月，1 个并发构建 |
| Pages 文件 | 20,000/站，单文件 ≤25 MiB；项目 100/账户 |
| Workers Static Assets | 20,000 文件/版本，单文件 ≤25 MiB，存储不另收费；命中静态资源不调用 Worker、不计请求；`run_worker_first` 命中的路径每次都调用 Worker 并计额度 |

**建议：管理后台直接放同一 Worker 的 Static Assets**，省一个 Pages 项目与跨域；后台 API 走 Worker 路由计入 100k/天（私人用量无压力）。注意后台页面本身若需鉴权，静态资源默认公开可达——页面壳可公开，数据全走带鉴权的 API；或对 `/admin/*` 用 run_worker_first 先鉴权再发资源（计请求数，量小可接受）。

来源：
- https://developers.cloudflare.com/pages/platform/limits/index.md
- https://developers.cloudflare.com/pages/functions/pricing
- https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/

## 7. 关键架构问题

### 7.1 fetch 大文件流式写 R2
- `env.BUCKET.put(key, response.body)` 可行**当且仅当**上游响应带 Content-Length（B 站 DASH 音频 CDN 通常带，须实测）；流长度已知时运行时直接流式转发，不占 128MB 内存、不计 CPU（I/O 等待）。
- 上游若 chunked 无长度：put 抛 TypeError。解法按优先级：① 若能从 B 站 API 拿到确切 size，用 `new FixedLengthStream(size)` 中转（写入字节数多/少都会报错，正好做完整性校验）；② multipart 分 part（每 part 同样要求已知长度，须先按 Range 分段 fetch 或缓冲 5MiB+ 再 uploadPart，缓冲吃内存但 8–16MiB 可控）；③ 整文件 arrayBuffer 缓冲——30MB 级在 128MB 内勉强、长音频危险，不推荐。
- FixedLengthStream 用法：`const {readable, writable} = new FixedLengthStream(len); response.body.pipeTo(writable); await bucket.put(key, readable)`（pipeTo 与 put 并发，勿串行 await）。

来源：https://developers.cloudflare.com/r2/api/workers/workers-api-reference/ ；https://developers.cloudflare.com/workers/runtime-apis/streams/transformstream/index.md

### 7.2 长下载时间限制
- HTTP 调用：wall time 无硬上限（客户端连着）；但响应发出后 `waitUntil` 只延 30 秒——**不能**在请求里回个 200 再后台慢慢下载。
- Cron：wall 15 分钟、CPU 10ms——只能派发。
- Workflow step：wall 无上限、CPU 10ms/step——**下载一期音频放一个 step**，流式 put 期间全是 I/O 等待，CPU 只花在建连/解析头部，10ms 够用（须实测 CPU 消耗，签名/解析别放同一步堆叠）。
- Queue consumer：wall 15 分钟/次，同样可下单期音频。

来源：https://developers.cloudflare.com/workers/platform/limits ；https://developers.cloudflare.com/workflows/reference/limits

### 7.3 Cron 分批策略（推荐）
```
Cron（每日 00:00 UTC = 日本 09:00；另可同 Cron 顺带派发过期清理）
  └─ 仅创建 1 个 Workflow 实例（CPU 极小）
       ├─ step: 读 D1 启用源列表
       ├─ 每源一个 step: 拉 B 站列表（分页在 step 内，外部子请求 ≤50）
       ├─ step: 去重写 D1，生成待下载清单
       ├─ 每期一个 step: 取音频 URL → 流式 put R2 → 写 D1（失败自动重试，step 级幂等以 BV+cid 为键）
       ├─ step: 刷新各源 RSS 缓存、容量统计、过期清理（仅删 >30 天且无引用）
       └─ step: 写同步报告
```
- 手动同步 = 后台 API 创建同一 Workflow 实例。
- RSS 生成：请求时现拼 XML 可能吃 CPU（节目多时）；建议同步后预生成存 R2/KV，RSS 请求只做 token 校验+转发，CPU 近零。音频请求只做 token 校验+R2 range get 转发。
- 失败隔离：单源 step 失败不影响其他源；同步失败绝不删已有节目（只增不删，删除仅走 30 天清理 step）。

## 8. 成本估算（10 源、每天新增 5 期、每期 30MB、保留 30 天）

| 资源 | 估算用量 | 免费额度 | 结论 |
|---|---|---|---|
| R2 存储 | 稳态 5×30MB×30天 = **4.5 GB**（150 期）；爬坡期月均更低 | 10 GB-month | ✅ 45% |
| R2 Class A | put 150/月 + list/清理少量 ≈ <1,000/月 | 1,000,000/月 | ✅ |
| R2 Class B | 播放 Range get：假设每期被播 3 次、每次 20 个 Range 请求 ≈ 9,000/月；RSS 若存 R2 每日轮询另加少量 | 10,000,000/月 | ✅ |
| R2 egress | 播放流量任意 | 免费 | ✅ |
| Workers 请求 | RSS 轮询（10 源×每小时≈240/天）+ 音频 Range（数百/天）+ 后台 ≈ <2,000/天 | 100,000/天 | ✅ |
| Workers CPU | 每请求 10ms 上限是**单次**约束非总量；流式转发/缓存 RSS 可压在限内，须实测 | 10ms/次 | ⚠️ 设计约束 |
| D1 | 行读/写每日千级 | 5M 读/100k 写/天；5GB | ✅ |
| Workflows steps | 每日约 10 源 + 5 下载 + 若干汇总 ≈ <50/天 | 3,000/天 | ✅ |
| Cron | 1 个 | 5/账户 | ✅ |
| Pages/Static Assets | 后台静态页 | 免费无限 | ✅ |

**何时超免费：**
- 存储先超：持续新增 > **333 MB/天**（10GB÷30天）即超，如每天 >11 期×30MB、或 5 期×>66MB/期、或历史回填一次性灌入大量存量（回填须限速分批并计入容量保护）。
- 超额费用很小但会自动扣：多 5GB ≈ $0.075/月（2027 后 $0.0925）；Class A/B 在私人用量下几乎不可能超。
- 真正的免费档天花板是 **CPU 10ms/次** 与 **子请求 50/次**，不是请求总量；若实测 RSS 现拼/签名超 CPU，先缓存与拆步，仍不够再考虑 Workers Paid（$5/月，CPU 30s 默认/可至 5min、子请求 10,000）——不要预先开通。

## 9. 待实测确认（文档不能替代）
1. B 站 DASH 音频响应是否带 Content-Length（决定 put 直通还是 FixedLengthStream/multipart）。
2. 单 step 下载 30MB 的实际 CPU 消耗是否 <10ms。
3. workers.dev 域上 Apple Podcasts 抓 RSS/音频是否受 Browser Integrity Check 影响。
4. B 站 Cookie 长度是否 ≤5KB（Secret 上限）。
5. 账户当前是否已有 billing profile/支付方式（R2 开通前置）。
