# Bili2Pod 阶段 1A/1C 前半：B 站公开接口真实验证报告

- 验证时间：2026-12-12 15:24–15:27 CST（07:24–07:27 UTC）
- 验证方式：本机沙箱 Python `requests` 真实请求，**无 B 站登录 Cookie**（仅 `buvid3/buvid4` 设备指纹 Cookie），未伪造任何数据
- 样本 UP 主：UID 2「碧诗」（公开大 UP，粉丝 1,442,767，投稿 44 条）
- 样本视频：`BV18eyUzJEHm`（127 秒，单 P）
- **重要限制：沙箱出口 IP ≠ Cloudflare Workers 出口 IP。** 本报告证明「接口与签名方式本身可行」，不证明 Workers 出口 IP 不被风控；Workers 部署后必须用真实 Worker 再测一遍（阶段 1 的 Worker 探针）。B 站对机房 IP 段的风控强度与沙箱可能不同。

## 结论表

| 项目 | 结果 | 限制/备注 |
|---|---|---|
| UP 主投稿列表 | ✅ 通（WBI 签名后 code=0） | 必须签名；未签名 -403；高频触发 -799/-352/HTTP 412，间隔数秒可恢复 |
| UP 主信息（昵称/头像） | ✅ 通 | `x/web-interface/card` 无需签名、无需登录 |
| 视频信息/多 P | ✅ 通 | `x/web-interface/view` 无需签名；`pages[]` 给每 P 的 cid/duration/part |
| 音频流地址 | ✅ 通 | `x/player/wbi/playurl` fnval=4048/16 均返回 DASH；无登录只有 AAC 三档 |
| AAC 格式 | ✅ AAC-LC（mp4a.40.2），48kHz 立体声 | 容器是 fragmented MP4（.m4s），非普通 M4A；见下 |
| 音频下载 | ⚠️ 通但有坑 | **无 Range 的完整 GET 与 HEAD 返回 HTTP 567**；必须带 Referer + Range 分块下载 |
| Range 请求 | ✅ CDN 侧 206 正常 | 开放区间、后缀区间、中间区间均 206；无 Referer 403 |
| moov 位置 | ✅ 在文件头 | ftyp→moov→sidx→moof/mdat，流式播放友好 |
| Cookie 登录/收藏夹/稍后再看 | ⏳ 本次未测 | 需用户真实 Cookie，属阶段 1B |
| R2 上传/Apple Podcasts | ⏳ 本次未测 | 需 Cloudflare 部署后验证 |

## 1. 设备指纹与 WBI 密钥（前置）

### 1.1 buvid3/buvid4
`GET https://api.bilibili.com/x/frontend/finger/spi` → HTTP 200，code=0，`data.b_3`/`data.b_4`（UUID 形态）。设为 `.bilibili.com` 域 Cookie 后续请求携带。本次全部请求都带了 buvid，未做「无 buvid」对照组（建议 Worker 探针补测）。

### 1.2 WBI 密钥
`GET https://api.bilibili.com/x/web-interface/nav` → HTTP 200，code=-101（账号未登录，预期内），但 `data.wbi_img.img_url/sub_url` 正常返回。取文件名去扩展名得 img_key/sub_key，经官方 64 位重排表取前 32 位得 mixin_key。签名算法：参数加 `wts`（秒级时间戳）、过滤 `!'()*` 字符、按 key 排序 URL 编码、拼 mixin_key 后 MD5 得 `w_rid`。本次实现一次通过。密钥会轮换，Worker 侧应缓存数小时并在签名失败（-403）时刷新重试。

## 2. UP 主投稿列表

`GET https://api.bilibili.com/x/space/wbi/arc/search`
参数：`mid=2, ps=5, tid=0, pn=1, keyword=, order=pubdate, platform=web, web_location=1550101, order_avoided=true` + `wts/w_rid`；Header 带浏览器 UA、`Referer: https://space.bilibili.com/2/video`。

- ✅ 首次请求即 code=0：`data.page={pn:1, ps:5, count:44}`，`data.list.vlist` 5 条。
- vlist 字段齐全：`title / description / pic / bvid / aid / created`（秒级时间戳）`/ length`（"02:07" 字符串，需解析）`/ play / comment / typeid` 等。样本首条：BV18eyUzJEHm，created=1795681027（2026-11-26 UTC），length="02:07"。
- 分页：`pn=2, ps=30` 返回剩余 14 条 ✅；`ps=30` 单页正常；`ps=50` 两次均触发风控（HTTP 412 / -352），未能确认是 ps 上限还是频率所致；`ps=100` 返回 -400 请求错误。**建议 ps=30 分页。**
- 未签名请求同一接口：code=-403「访问权限不足」→ WBI 签名是硬要求。
- 旧接口 `x/space/arc/search`（无 wbi）：code=-799「请求过于频繁」→ 不可用，不要用。
- 风控实测：约 1 分钟内连续十余次请求后出现 -799、-352「风控校验失败」、HTTP 412（HTML 拦截页）；等待 20 秒并放慢到间隔 3 秒后恢复 code=0。-352 为间歇性，同一参数重试可成功。**Worker 侧必须：请求间隔 ≥1–2 秒、失败指数退避、-352/412 时整源延后而非清空数据。**
- `dm_img_*` 风控参数：本次不带也能成功（pn=1/2 均验证），带了也不报错；可作为 -352 时的重试变体保留。

UP 主信息补充：`GET x/web-interface/card?mid=2&photo=true` 无签名 code=0，返回 `card.name/face/sign/fans` 与 `archive_count=45`（与 arc 的 count=44 差 1，口径不同，勿混用）。`x/space/wbi/acc/info` 签名后同样可用。

## 3. 视频信息与多 P

`GET https://api.bilibili.com/x/web-interface/view?bvid=BV18eyUzJEHm` → code=0，**无需签名、无需登录**。
关键字段：`aid / cid / title / desc / pubdate / duration`（秒，整数）`/ pic / videos`（分 P 数）`/ owner{mid,name,face} / pages[] / stat{}`。
`pages[]` 每项：`cid / page / part`（分 P 标题）`/ duration / dimension / first_frame / ctime`。多 P 视频对每 P 用各自 cid 调 playurl 即可，本样本为单 P（videos=1），多 P 结构由 pages 数组形态确认、未用真实多 P 样本验证（建议阶段 2 用真实多 P 视频补测）。
`x/player/pagelist?bvid=` 同样 code=0 返回 pages 数组，可作轻量替代。

## 4. 音频流（DASH）

`GET https://api.bilibili.com/x/player/wbi/playurl`
参数：`bvid, cid=43938090184, qn=64, fnval=4048, fnver=0, fourk=1, platform=web` + 签名；Referer 为视频页。
- ✅ code=0，`data.timelength=126212`（毫秒），`data.dash{duration:127, video:[6 路], audio:[3 路], dolby, flac}`。
- 音频三档（无登录态）：

| id | codecs | bandwidth | mimeType | 主机 |
|---|---|---|---|---|
| 30232 | mp4a.40.2 | 95,321 | audio/mp4 | upos-hz-mirrorakam.akamaized.net |
| 30280 | mp4a.40.2 | 95,321 | audio/mp4 | upos-sz-mirrorcosov.bilivideo.com |
| 30216 | mp4a.40.2 | 65,811 | audio/mp4 | upos-sz-mirrorcosov.bilivideo.com |

  每路含 `baseUrl` + 1 个 `backupUrl`，及 `SegmentBase{Initialization:"0-836", indexRange:"837-1188"}`（与实际文件头结构吻合，见下）。
- `fnval=16` 返回的音频三档与 4048 相同；4048 额外包含更高规格视频流与 dolby/flac 字段，本项目只需音频，**fnval=16 足够**，响应更小。
- 旧接口 `x/player/playurl` 未签名 fnval=16 本次也返回 code=0，但属未文档化旧路径，随时可能收紧，**正式实现用 wbi 版**。
- baseUrl 为签名临时地址：query 含 `deadline`（本次为签发后约 2 小时过期）、`upsig`、`buvid`、`mid=0`（未登录）等。**拿到后必须立即下载，不能存库后慢慢下；过期需重新调 playurl。**

## 5. 音频下载探针（最重要发现）

对 30280 路 baseUrl 实测（UA + `Referer: https://www.bilibili.com/`）：

| 请求 | 结果 |
|---|---|
| `HEAD` | ❌ HTTP 567，text/html（7351 字节拦截页，Server: TencentEdgeOne） |
| `GET` 无 Range | ❌ HTTP 567，同上（两次一致） |
| `GET Range: bytes=0-65535` | ✅ 206，Content-Range: bytes 0-65535/1504137，Content-Type: video/mp4（注意：不是 audio/mp4） |
| `GET Range: bytes=0-`（开放区间） | ✅ 206，完整 1,504,137 字节 |
| `GET Range: bytes=0-1504136` | ✅ 206 完整文件 |
| `GET Range: bytes=-1024`（后缀） | ✅ 206 |
| `GET Range` 中间段 | ✅ 206，Content-Range 正确 |
| `GET Range` 无 Referer | ❌ 403 |
| 256KB 分块 Range 拼接 | ✅ 6 块拼回完整文件，大小与 Content-Range 总长一致 |

**结论：下载器必须用 Range 请求（哪怕 `bytes=0-` 一次拿全），且必须带 Referer；不能用普通 GET，更不能靠 HEAD 探大小（大小从首个 Range 响应的 Content-Range 取）。** 这是 CDN 防盗链行为，不同 CDN 节点（akamai/cosov 等）行为可能不同，Worker 侧应统一按 Range 方式实现并对 567/403 做换 backupUrl 重试。

文件结构（完整文件 1,504,137 字节，ffprobe 验证）：
- box 顺序：`ftyp`(32B, major=iso5, compat=iso5/iso6/mp41/dash) → **`moov`(805B) 在头部** → `sidx`(352B) → `moof/mdat` 分片重复。尾部无 moov/mfra。**头部 moov + sidx 对流式播放和 Range seek 友好。**
- 这是 fragmented MP4（DASH 分片），不是普通 M4A：brand 为 iso5/dash 而非 M4A 。ffprobe 识别 format=mov,mp4,m4a，codec=aac LC（mp4a.40.2），48kHz 立体声，时长 126.208s，实际码率约 89.7kbps（bandwidth 标称 95.3kbps）。
- **Apple Podcasts 能否直接播 fMP4/AAC 未验证**，是阶段 5 真机测试的头号问题；若不能播，需在 Worker 内做容器重封装（fMP4→普通 MP4/M4A，纯 box 层操作、不转码，理论可行但需单独验证）或改走其他音频源。此风险必须提前知晓。
- 体量参考：约 95kbps → 每小时约 43MB，30 分钟节目约 21MB。R2 免费 10GB 约可存 230 小时音频（未计保留策略轮换）。

## 6. 异常码与限流汇总

| 码 | 含义（实测） | 处置建议 |
|---|---|---|
| -101 | nav 未登录（正常，仍给 wbi 密钥） | 忽略 |
| -400 | 参数错误（ps=100） | ps≤30 |
| -403 | 未签名/签名失效 | 刷新 wbi 密钥重签 |
| -352 | 风控校验失败（间歇） | 退避重试、带 dm_img 参数变体 |
| -799 | 请求过于频繁 | 降频、退避 |
| HTTP 412 | 风控拦截页（HTML） | 整源延后，勿连续重试 |
| HTTP 567 | CDN 无 Range GET/HEAD 拦截 | 改 Range 下载 |
| HTTP 403（CDN） | 无 Referer | 带 Referer |

## 7. 对 Worker 架构的直接影响

1. WBI 签名需在 Worker 内实现（MD5 用 Web Crypto 不支持 MD5，需自带纯 JS MD5 实现，体积小、无障碍）。
2. buvid3/4 与 wbi 密钥放 KV/D1 缓存，定期刷新；请求节流与退避是同步任务的必备逻辑，不是优化项。
3. 音频下载：playurl 拿到地址后立即以 Range 方式流式写入 R2（`bytes=0-` 一次流式转发或分块 multipart）；地址 2 小时过期，任务重试时重新取址。
4. 存入 R2 时 Content-Type 应写 `audio/mp4`（CDN 返回的 video/mp4 不可透传给 Apple Podcasts），扩展名用 `.m4a`。
5. 最大未验证风险排序：① Workers 出口 IP 风控强度；② fMP4 在 Apple Podcasts 的可播性；③ 登录态接口（收藏夹/稍后再看）与 Cookie 在 Worker 出口 IP 下的可用性。三者都需部署最小 Worker 探针 + 用户 Cookie + iPhone 真机才能关闭。
