# DSH 下载插件横向分析与 dsh-dl-steward 优化报告

> 调研快照：2026-12-18。依据 npm registry 元数据、8 个已发布包的源码/README，以及 DSH Hub / dsh.deepseek404 的公开页面。未将竞品安装进当前 profile。下载的 tarball 和解压目录已清理。性能数字如无特别说明均为作者自述，未独立复测。

## 1. 名称与实际包

| 用户给的名称 | 实际 npm 包 / 版本 | 仓库 | 备注 |
|---|---|---|---|
| dsh-download-server | `dsh-dl-server@0.10.7` | Jestions-dev/dsh-download-server | MIT，39 文件 |
| dsh-smart-download | `@leisureyu/dsh-smart-dl@2.1.0` | LeiSureYu/dsh-smart-download | MIT，含跨平台 aria2 可选子包 |
| dsh-multithread-downloader | `dsh-multithread-downloader@2.0.0` | NONON01/dsh-multithread-downloader | MIT，undici |
| dsh-download-router | `dsh-multiroute-dl@1.1.1`（DSH 适配壳） | Elgwia-dsh/dsh-download-router | MIT，内核是 `multiroute-dl` |
| dsh-dl-router-go | `@xinhailaopo/dsh-dl-router-go@0.2.3` | xinhailaopo/dsh-dl-router-go | MIT |
| dsh-downloads | `@philomelcc/dsh-downloads@0.1.7` | philomelcc/dsh-downloads | MIT，DSH workbench 下载中心 |
| dsh-gopeed-downloader | `dsh-gopeed-downloader@0.3.4` | Keridium/dsh-gopeed-downloader | MIT，Gopeed 本地管理器适配 |
| dsh-gh-downloader | `dsh-gh-downloader@0.1.5` | —（README 指向 LPRabdusamat/dsh-gh-downloader） | MIT，GitHub 代理专用 |
| dsh-download-nexus | npm 同名未检出；经 GitHub `zeki520/dsh-download-nexus` 安装 | zeki520/dsh-download-nexus | 仅依据 DSH Hub/市场说明，未看到可解包源码 |

## 2. 逐个分析

### dsh-dl-server（DLS）
- **定位**：全局、session-aware、跨会话持久下载队列；口号是“下载不应活在会话里”。
- **引擎**：自研分段 HTTP 引擎；aria2 仅作可选兜底，按需懒启动。另实现约 3.6k 行 Node BitTorrent 引擎，支持 magnet、.torrent、DHT/tracker/web seed。
- **Agent 设计**：`download_enqueue`（立即返回 J#id）、`download_wait`（阻塞等待，默认 60 秒，禁止轮询 status）、`download_status`、`download_cancel`。系统提示会自报家门并给“在飞任务”实时状态，几乎不占提示词。
- **工程点**：持久队列、会话归属、存储/访问边界、adoption、限速、校验、恢复。当前 README 称 v3 才计划面向前端的人机 UI，因此主要是 Agent 后端。
- **可借鉴**：① 工具描述内建“别轮询，用 wait”契约；② 每轮在系统提示里嵌一行在飞摘要；③ session-aware 但全局排队/限速；④ 协议后端可扩展，但保持统一调度。

### @leisureyu/dsh-smart-dl
- **定位**：开箱即用的 aria2 + curl 多线程下载。
- **机制**：aria2c 作为可选平台子包打包（Windows/Linux/macOS 的 x64/arm64；HarmonyOS 需 PATH/环境变量），探测文件大小与 Range → 大文件且支持 Range 用 aria2 4/8 连接，否则 curl 单线程；aria2 失败自动回退 curl。支持 `mirror:"auto"`、代理、请求头、超时、整批并发/限速、SHA-256/checksum、尺寸校验、后台任务、清理临时。
- **优点**：对非技术用户零安装、降级路径清楚，错误附带 reason；有中英文文档与较多更新。
- **代价**：体积/平台矩阵大、外部 GPL 二进制许可、依赖子进程；核心算法不如自研灵活。
- **可借鉴**：① 外部引擎“健康检查→选择→失败原因可见→降级”；② 给每项加速结果写明确 reason；③ 下载前后磁盘/容量体检与清理。

### dsh-multithread-downloader
- **定位**：功能最全的纯 HTTP/HTTPS 面板型多线程下载器，与 steward 重叠最大。
- **能力**：Host 端分片并发、断点续传、请求头 Cookie/Referer/Authorization；平台预设 Referer（GitHub、Google Drive、百度网盘、COS/OSS、MEGA、B站、HuggingFace 等，不覆盖显式值）；可选 DoH 解析；`fingerprintResume` 续传前/收尾校验 ETag/Last-Modified；限速与自适应、停滞看门狗、连接数爬升；任务列表、暂停/恢复、重试、设置。明确不支持 BT/FTP/HLS/代理配置。
- **Cookie 亮点**：Chromium 通过扩展桥用 `chrome.cookies` 在浏览器内解密后回环传输；Firefox 只读 cookies.sqlite（明文）；拒绝离线破解 Chrome/Edge DPAPI/App-Bound。Cookie 只在 Host 流转，不返回 UI。
- **可借鉴**：① Cookie 桥的隐私模型与“用户显式选择”流程；② 预设 Referer 但永不覆盖显式值；③ ETag/Last-Modified 指纹防“续传出错文件”；④ 停滞看门狗解释（stallNote/stallResets/slow 无 ETA）；⑤ lib 子路径暴露给其他插件，但比 steward SDK 更偏工具库。

### dsh-multiroute-dl / dsh-download-router
- **定位**：DSH 薄适配层 + 独立调度器 `multiroute-dl`，目标是“多路径下载”。
- **能力**：三工具 `download` / `download_status` / `download_baseline`；会话头部下载面板显示 phase（probing / measuring baseline / downloading / verifying）、route 与镜像标签、速度进度。
- **安全**：每次调用通过宿主 `sandboxPolicy` 服务取当前会话策略，未知回答按只读；下载与 baseline 共用同一权限判定；代理默认继承 HTTPS_PROXY/HTTP_PROXY，兜底本机 7890；内核在独立进程。
- **可借鉴**：① 下载前测“当前线路基线”，下载后对照净收益（可与我们自动提速验证合并成可解释回执）；② 把目标目录限制真正落到 Host session 权限；③ 任务 UI 显式展示阶段，而不仅是速度条。

### @xinhailaopo/dsh-dl-router-go
- **定位**：下载选路、分段并发、环境体检。
- **预探测**：`dl_probe` 并发测最多 8 个“渠道 × 传输”（GitHub 官方 / 国内镜像 / 中转 / 本机代理），每路只读前 256 KB、2–4 秒，给排名、速度、死活原因与分段方案；`dl_doctor` 查 registry、代理、磁盘。
- **下载**：`dl_get` 最多等 15 秒，未完即返回 jobId；分段并发 + 断点续传 + 摘要校验；来源摘要：GitHub digest、npm SRI、PyPI sha256、HF lfs.oid；不匹配删文件报错；无摘要标 verified:false；签名直链过期时续传重解析。
- **可借鉴**：① 预下载短读并发测渠道路由，不浪费流量；② dl_get 限时返回 jobId 的防阻塞体验；③ doctor 环境体检（代理、DNS、磁盘、可执行引擎）；④ 签名过期重解析思路与我方一致，但可学习其明确 verified:false 语义。

### @philomelcc/dsh-downloads
- **定位**：DSH 工作台里的“下载中心”。
- **能力**：任务队列、进度、暂停/继续/取消、磁力；每会话历史；探找 aria2（环境变量 ARIA2C_PATH / ~/.dsh/download-center/bin/aria2c / PATH）但不自带；可选迅雷 P2SP（HTTP/磁力，需 SDK 与密钥）；迅雷 worker 独立进程，dll 崩不带 Host；可选 Chrome 扩展接管浏览器默认下载；健康端点 `/wb/downloads/health` 可读说明。
- **可借鉴**：① 每会话下载历史/审计视图；② 引擎独立 worker 的故障隔离；③ 浏览器默认下载接管扩张场景（需显式安装扩展、可撤销）；④ 引擎不可用时仍能开页面，并给出可读原因。

### dsh-gopeed-downloader
- **定位**：把本地 Gopeed 1.9.3+ 变成 Agent 可用的 7 个工具。
- **能力**：HTTP/magnet/.torrent；gopeed_add、list、status、pause/resume/remove、process/launch 等；通过本机回环 REST 与 Gopeed 通信，文件/网络交给 Gopeed；随机端口自动发现；webhook 监听 127.0.0.1；下载完成事件可唤醒空闲 Agent（background job）；进程重启只能用户点红色按钮，Agent 无重启/杀进程工具；有 verdict 错误 playbook、do-not-poll 规则、保存位置优先级；进程控制 Windows-only。
- **可借鉴**：① **完成事件唤醒 Agent** 是最值得抄的产品能力；② webhook 仅回环 + 明确不暴露远端；③ Agent 工具与不可逆运维操作隔离；④ 文档专门给 Agent 合同（AGENTS.md），减少误用。

### dsh-gh-downloader
- **定位**：很窄的 GitHub 资源加速下载器。
- **能力**：`github_download` / `github_download_status` 工具；左侧栏“GitHub 下载”面板分类、进度、实时速度、暂停/继续/重试/删除/打开文件夹；gh-proxy 主备/ghfast/直连多通道；域名白名单；/blob/ 自动改 raw；真实字节进度；Range 续传；tasks.json 重启恢复为暂停态；默认并发 3；面板粘贴链接/转换链接；在线更新。
- **优点**：单点场景体验细、面板可直接粘贴/选通道；**缺点**：范围窄、无我们这种强校验/多源/插件接管。
- **可借鉴**：① 链接转换预览所有候选并人工点选（适合给 steward 增加“高级换源”）；② 重启后中断任务明确回到可续传暂停态；③ 域名白名单先判定再交给引擎。

### dsh-download-nexus（zeki520，源码未解包）
- **公开说明**：把下载路由到 Motrix/aria2、yt-dlp、HuggingFace CLI 或加固直连 HTTP 引擎，并拦截会写文件的 shell 下载命令，使下载可追踪；toolPrefix 默认 `download`，可设前缀与旧插件共存。
- **价值**：按资源类型选专用后端（视频→yt-dlp、磁力→aria2/Motrix、大模型→HF CLI）而非自研万能引擎；与我们“shell 命令守卫/下载接管”思路同源。
- **结论**：方向值得借鉴，但此项目未在 npm 同名检索到、仅在 GitHub/市场可见，代码质量与维护活跃度置信度低，列为观察而非直接对标。

## 3. 与 dsh-dl-steward 的定位对比

| 维度 | dsh-dl-steward 现状 | 竞品相对强弱 |
|---|---|---|
| 核心传输 | 原生 Node HTTP(S)、Range 多连接、8→64 经验证自动提速、尾段再平衡/对冲 | 多线程下载器同样有爬升/看门狗，但我们的“验证净增益才加连接 + 主机画像/429 全局冷却 + 尾段对冲”更系统 |
| 完整性 | 自动取 npm/PyPI/GitHub/HF LFS 摘要 + 手动 SHA-256；可信摘要下并发多源、错则清文件 | 与 router-go 同级；优于 smart-dl（尺寸为主）、gh-downloader（无） |
| 接管范围 | 强：Agent 工具、宿主 fetch、子进程 preload、Python/uv 等、插件管理器、Desktop 保存、GHD 兼容 broker | 独有生态位；多数竞品只是“提供工具让 Agent 主动用”；nexus 也做 shell 拦截但未验证 |
| 任务中心 | 搜索/状态筛选、来源标签、诊断、脱敏复制、暂停/续传/重试/取消 | gopeed/multithread/gh 面板在细粒度操作也强；我们应补完成唤醒与更明确操作提示 |
| 协议/引擎 | HTTP(S) 自研内嵌；可选外部 GHD 兼容 | 弱于 DLS（自研 BT）、downloads/gopeed/nexus（磁力、迅雷、yt-dlp、HF CLI、aria2） |
| 鉴权/反盗链 | 自定义 headers 有基础，但无 Cookie 管理/Referer 预设/浏览器桥 | 明显弱于 multithread-downloader |
| 环境与路由预检 | 主机画像、源健康、备选源；无独立 doctor/全链路并发预探测 | 弱于 router-go 的 dl_doctor/dl_probe 与 multiroute baseline |
| 完成通知 | 任务栏实时展示；当前未见竞品式“完成后唤醒空闲 Agent/外部 webhook” | 弱于 gopeed 与 DLS 的 live prompt |
| 可靠性工程 | 状态持久化、热重载续传、脱敏、SDK、105 测试、离线基准 | 领先；但外部引擎隔离不如 downloads/xunlei worker 与 multiroute 独立进程 |
| 范围克制 | 专注下载控制面，但功能面已开始变大 | 与 multithread 一样要防臃肿；优先做“控制面/治理”而非重复造所有协议引擎 |

## 4. 最值得借鉴的优化（按投入产出）

### P0：马上能做、差异化强
1. **完成后事件唤醒 Agent + 极简系统提示状态条**（借鉴 gopeed / DLS）
   - 任务完成/失败时触发一次会话事件或后台 job，唤醒等待中的 Agent；不是让 Agent 轮询。
   - 系统提示只附一行“正在下载 N 个：最大任务 进度 速度 ETA”，忙碌时极低 token。
   - 现有 steward_tasks get/list 保持供人/诊断，工具说明写“不要轮询，用 wait/等完成事件”。
2. **下载体检 doctor + 预下载路由探测 probe**（借鉴 dl-router-go / multiroute）
   - doctor：HTTP 代理变量、DNS、TLS、本机 gateways、磁盘剩余、目录权限、可选引擎可用性。
   - probe：对大任务先并发短读测试候选线路（每路 Range 0–256KB，2–4 秒）给速度/失败原因/估计连接方案；可把当前主机画像升格。
3. **认证下载能力（隐私优先）**（借鉴 multithread）
   - 支持 `headers`/secret-ref；可选浏览器扩展桥获取 Cookie；**不做离线破解**；默认永不回显/持久化凭证。
   - 平台预设 Referer 只在未显式给时补；覆盖 GitHub、HuggingFace、云盘等。
4. **工具合同 & 错误 playbook**（借鉴 gopeed AGENTS.md）
   - 每个错误码配“可能原因/用户下一步/Agent 下一步”；例如 downloader_unavailable 时建议调用哪个参数，而不是泛泛失败。
   - `steward_tasks diagnose` 输出可复制的摘要+建议；verdict 可枚举。

### P1：显著扩大适用范围
5. **可选引擎路由层**：将 HTTP 自研保持默认；可选后端适配器：
   - BT/magnet/远程 .torrent → Gopeed/aria2/DLS（不自研整套 DHT，控制体量）
   - 视频页 → yt-dlp（需明确安装与安全边界）
   - HuggingFace 大仓库 → hf CLI 或我们的 HTTP 逐文件
   - 每个后端 capability/health/version/隔离进程，一个后端挂了不影响 host；UI 统一任务中心。
6. **每会话下载历史与“来自哪个 Agent 会话/插件”账本**（借鉴 downloads / DLS）
   - 已有 origin 字段，可加按会话/插件过滤、保留策略、导出；权限按 session sandbox 判定。
7. **浏览器默认下载接管**（借鉴 downloads，高成本高侵入）：
   - 仅作为可选扩展/显式授权开关，默认关闭；能不用则不做，避免膨胀。

### P2：锦上添花
8. **磁盘配额/自动清理策略**：任务结束后按保留天数清临时；设置磁盘低水位预警；现在只有孤儿记录清理，可升级自动治理。
9. **引擎子进程化**：可选外部后端隔离；自研核心留主线程，避免无必要 IPC 开销。
10. **通道面板/人工换源**：借鉴 gh-downloader 展示候选镜像、健康状态、复制/手动选路；我们目前自动选，可加“高级换源”。
11. **基准扩展**：把当前离线夹具扩成路由器 A/B：单流/固定连接/自适应/预探测后选路；测 TTFB、尾 1% 时间、重试次数、总流量。

## 5. 不建议照搬
- **不要打包/依赖 aria2/迅雷/yt-dlp 二进制作为默认路径**：许可、平台矩阵、供应链、Defender 误报、体积；仅在用户显式需要特定协议时按需外部集成。
- **不要自研完整 BitTorrent/视频解析**：维护成本与风险不成比例；做统一控制面与可信后端路由更符合 steward。
- **不要离线解密浏览器 Cookie**：只走扩展桥或用户手动提供的凭证，避免安全与合规风险。
- **不要为了“大而全”把 steward 做成万能下载器**：核心护城河仍是：最懂 DSH 的统一接管、可信校验、可解释自适应速度、可恢复与可审计。

## 6. 结论
- 纯 HTTP 多线程 + 断点续传已不是差异点：smart-dl/multithread/dl-server/router-go 都有。
- steward 的领先在 **自动提速可信验证、生态级接管、强摘要+多源并行、热重载续传、任务可观测性**。
- 最大可借鉴三件事：**事件驱动完成唤醒（gopeed/DLS）**、**预下载线路体检+短读探测（router-go/multiroute）**、**隐私优先的 Cookie/Referer 认证能力（multithread）**。
- 协议范围上采取“**自研 HTTP 核心 + 可选专用后端路由**”比一把梭重写全部协议更稳。
