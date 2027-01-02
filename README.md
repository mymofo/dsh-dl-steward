# dsh-dl-steward · 下载管家

**[简体中文](README.md) · [English](README.en.md)**

![npm 版本](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License：MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="下载管家图标" width="112" align="right">

**给 DeepSeek Harness Agent 的 HTTP(S) 下载控制面。** 把链接交给 `steward_download`，由下载管家统一处理多连接传输、续传、镜像选线、完整性校验与任务管理，进度就在对话旁。

适用：DSH `0.3.x–0.4.x` · Node.js ≥ 20 · 当前版本 `0.5.4` · MIT

## 界面

| 对话内任务条 | 设置 · 常规 |
| --- | --- |
| ![任务条](docs/screenshots/task-strip.png) | ![常规设置](docs/screenshots/settings-general.png) |
| **设置 · 网络与镜像** | **设置 · 联动与接管** |
| ![网络与镜像](docs/screenshots/settings-network.png) | ![联动与接管](docs/screenshots/settings-linkage.png) |

## 主要能力

- **Agent 原生**：`steward_download` 一次提交最多 32 个链接；`steward_tasks` 负责查询、等待、暂停、继续、取消、移除、诊断与线路探测。支持幂等键、来源追踪和机器可读错误码。
- **更快、更稳的传输**：默认 8 个初始连接、最高 64，自动提速、慢尾再平衡、断点续传；服务器不支持分段时回退单流并说明原因。
- **来源与校验**：支持 SHA-256、备用直链、校验保护的跨源并行分片；自动采用 GitHub Release `digest`、npm `integrity`、PyPI `sha256` 与 HuggingFace LFS OID。
- **镜像与签名 URL**：支持 HuggingFace、GitHub Release / Raw 镜像前缀和备用线路；GitHub 归档链接自动附带官方 `codeload.github.com` 候选线路；签名地址过期时自动重新解析并保留断点。
- **任务中心**：搜索与状态筛选、总体进度环、文件/目录/来源操作、复制记录、脱敏诊断包、孤儿分片扫描与清理。按磁盘实际状态区分成品、残留分片与已删除文件：可用的「打开 / 文件夹」保持可点，其余入口置灰并说明原因。可手动标记文件“已使用”；顶部只保留一个红色垃圾桶按钮打开统一的“清理”卡片：上半区“任务清理”以按钮替代标题，右侧一行极简说明，只清理已完成且不在磁盘或已清理（灰色显示）的任务记录；下半区“文件删除”用一行精简说明，仅列出仍留在下载目录的已使用/已转移文件，文件名与元信息单行紧凑显示，支持逐个勾选，只移入系统回收站（失败时保留原文件与任务记录并明确报错，不回退隔离区或做额外移动）；清理卡固定高度 352px，文件列表在剩余高度内滚动，列表下方提供“全选”按钮（可一键全选/取消全选）、右侧“清理记录”勾选框（默认不勾选；勾选后删除成功会同步删除对应任务记录，不勾选则任务记录留给上方“任务清理”按钮处理）和已选文件数量/容量，底部主按钮为“删除（n 项）”；清理完成后任务行显示“已清理”徽标；若该文件随后从回收站恢复到原下载位置，任务行自动改回“已使用”并重新进入“文件删除”候选，不再计入“任务清理”。卡片内提供“清理 / 回收站”页签，回收站只展示经下载管家清理到系统回收站的文件，可恢复原位置（不覆盖同名文件）、单条彻底删除或一键清理（不影响系统回收站里的其他文件）。任务卡片采用紧凑双行与通高直角左侧色条，按任务顺序区分五组深浅主题身份色；任务行不再显示序号，状态文字和图标在状态列内居中，宽屏保留状态文字，极窄宽度（容器 ≤480px）改为显示统一的内联 SVG 状态图标（覆盖排队、连接、下载、暂停、等待网络、完成、失败、取消、跳过全部 9 种状态）；展开后行高与 4px 任务间距不变。清理卡片宽 400px，适配深色/浅色主题。DSH 对话下载（Desktop 保存）与对话工具下载在文件被移动走后自动移除原任务记录（不删除已移动文件）；DSH 插件管理器下载在安装解压完成后自动删除插件缓存 tarball 及对应任务记录（含缓存命中残留与同一安装的传递依赖下载）；插件自更新或卸载后若原接管桥接仍绑定已停止的下载服务，会自动恢复宿主安装器并把后续安装请求交还宿主，不再阻塞插件市场安装；设置页手动创建的“自建下载”不参与自动清理，回收站已清理记录保留“已清理”徽标。
- **可扩展**：提供下载接管、插件管理器桥、GHD 兼容 broker、宿主 `fetch` 与子进程 preload；其它插件可通过 `ctx.stewardDownloadSdk.bind('my-plugin')` 或 `dsh-dl-steward/sdk` 接入同一引擎。
- **本机链接照常读取**：`127.0.0.1` / `localhost` / `::1` 是本地服务地址，不再按“远程文件下载”拦截。能静态证明只读的本机 curl / PowerShell / Python / Node GET/HEAD 直接放行；目标动态拼接或运行时生成的只读请求，可由受 preload 保护的 DSH Node 工作进程按实际连接地址放行。`steward_local_http` 则提供范围更窄、更稳妥的只读文本读取兜底；它不处理文件下载，也不会放宽远程下载限制。

> 后台任务默认不打断对话。仅在调用时显式传 `wake:true`、且发起 Agent 空闲时，完成/失败/需换源才通知一次。

## 安装

从 npm 安装（插件市场 / DSH 插件管理器中搜索 `dsh-dl-steward` 亦可）：

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.5.4
```

首次安装或升级后若未出现入口，重启一次 DSH。开发时可在源码目录执行 `dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward` 本地挂载。

### 旧版本更新失败后的恢复（0.5.0–0.5.2）

`0.5.0`–`0.5.2` 已在 npm 标记弃用：这些版本从插件市场自更新时若中途失败，可能残留绑定旧下载服务的安装桥接，使后续安装报 `[下载管家接管插件下载失败] 下载服务已停止`、插件暂时缺失。新安装用户直接安装 `0.5.4` 不受影响；遇到该问题的旧版本用户按以下步骤一次性恢复：

1. 从托盘彻底退出 DSH，确认没有残留的 `DeepSeek Harness` 进程。
2. 备份并清空中断更新记录（文件路径为 `%USERPROFILE%\.dsh\profiles\desktop\.dsh-market\pending-updates.json`，避免启动时自动装回旧版 `0.5.0`）：

   ```powershell
   $pending = "$env:USERPROFILE\.dsh\profiles\desktop\.dsh-market\pending-updates.json"
   Copy-Item -LiteralPath $pending -Destination "$pending.bak" -Force
   Set-Content -LiteralPath $pending -Value '{"version":1,"operations":[]}' -Encoding utf8
   ```

3. 重新打开 DSH，在插件市场安装 `dsh-dl-steward` `0.5.4`；或先退出 DSH，用上面的 `dsh plugin --profile desktop add dsh-dl-steward@0.5.4` 命令安装。插件市场目录由第三方 `awesome-dsh-plugin` 每日刷新，发布后若卡片暂仍显示旧版本，请不要从旧卡片安装，可等次日目录刷新后再装或用命令行指定 `0.5.4`。装好后后续市场更新即恢复正常，无需重复操作。

## 使用

在对话里直接给下载链接即可；需要更精细的控制时，让 Agent 调用：

```json
{
  "urls": ["https://example.com/model.safetensors"],
  "sha256": "可选的 64 位 SHA-256 十六进制摘要",
  "connections": 8,
  "speedLimit": "2MB/s",
  "wake": true
}
```

| 工具 | 作用 |
| --- | --- |
| `steward_download` | 提交链接。可选 `folder`、`name`、`headers`、`conflict`、`connections`、`autoSpeedUp`、`speedLimit`、`sha256`、`alternateUrls`、`parallelSources`、`clientRequestId`、`wait` / `timeoutMs`、`wake`。 |
| `steward_tasks` | `summary` / `list` / `get` / `wait` / `pause` / `resume` / `cancel` / `remove` / `mark_used` / `unmark_used` / `cleanup_used` / `quarantine_list` / `quarantine_restore` / `quarantine_purge` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` / `events` / `orphan_policy`。 |
| `steward_local_http` | 只读 `GET` 本机回环 HTTP(S) 文本 API。只接受 `url` 及可选的 `headers` / `timeoutMs` / `maxBytes`；拒绝二进制、附件、压缩响应、URL 内嵌凭据和离开回环的重定向。 |

普通网页仍可用 `web_fetch` 阅读；GitHub Raw 上明确的纯文本、源码与配置文件也允许直接读取。经验证属于下载的文件响应、明确的二进制/归档/模型等直链，以及远程文件下载命令仍交给下载管家。本机回环里的网页、接口与测试链接不属于远程下载；但带上传、写盘、非 GET/HEAD 方法或访问非回环地址的本地脚本仍受相应规则约束。

## 续传、换线与完整性

- **手动继续优先原线路**：暂停恢复或失败后点击“继续”，只要仍有可续传分片，就先直接复验原线路的 Range/校验器，不再先做全线路测速；只有原线路确实不可用（或任务已经没有可续传字节）时才换线。
- **探针失败先封存旧分片**：续传探针返回 200 全量、416 拒绝、总大小变化或 ETag/Last-Modified 变化时，旧分片会先封存为待续分片并切换到新分片，不再原地截断；默认最多保留 2 条封存分片。
- **换线规则**：同线路可续传；无强摘要时跨线路不会拼接字节，换线后新线路从头下载，原线路进度保留并记录换线提示。提供强摘要（调用方 SHA-256/SHA-512，或来源提供的 GitHub Release `digest`、npm `integrity`、PyPI `sha256`、HuggingFace LFS OID）后，才允许跨线路续传。
- **无摘要与 `latest` 可变资产**：GitHub `digest` 通过官方 API 直连获取，获取失败会退化为无摘要；无摘要但源声明了大小并校验通过的任务在 DSH 查询详情中标注“仅校验大小，未校验内容”；源既未提供长度也未提供摘要（如 chunked 响应）时标注“源未提供长度与摘要，未校验完整性”。GitHub `releases/download/latest/` 等可变资产额外标注“latest 可变资产：换线默认不可续传”，并提示调用方提供 `sha256`。
- **DSH 查询详情（不在任务界面展示）**：任务界面保持简洁，不渲染线路冷却、源健康或完整性标注；需要排查时在 DSH 中调用 `steward_tasks get` 查看当前线路、各来源健康状态与冷却剩余秒数、待重试倒计时、换线通知、已保留旧线路进度、完整性状态、`sizeVerified` 和 `routeSelectionSkippedForResume` 等详情。`sizeVerified` 与恢复跳选线标志随任务状态持久化，重启后不会丢失；尾段对冲获胜等内部连接让出不记入源健康失败。界面“复制诊断”仍包含脱敏后的 `sourceHealth`、`routeReport`、`routeSelection`、换线通知、续传重置原因和完整性字段。
- **手动继续与冷却**：手动重试会重新开始本任务的线路健康计数；线路冷却与等待时间可通过 DSH 的 `steward_tasks get` 查询，便于判断等待还是换源。

## 安全与边界

下载管家是**辅助下载守卫**，不是系统级全量网络接管。设置页与任务接口会返回按当前安装实测的能力，界面按以下三类如实展示：

| 边界 | 典型场景 | 行为 |
| --- | --- | --- |
| **保证拦截**（相应钩子已安装且实测生效时） | DSH 已注册的远程下载工具调用、明确的远程文件直链、受 preload 保护的 Node 工作进程访问非回环网络 | 交给 `steward_download`，或拒绝该次远程请求；本机回环的普通读取不经此路径拦截 |
| **尽力拦截** | 命令行、脚本中的下载命令/目标识别、语法多变的已证明本机只读请求、运行时动态拼接的请求 | 能证明是普通本机读取时放行；能证明是远程下载时接管；无法判断时不冒充“已拦截”，按工具能力提示改用 `steward_download` 或 `steward_local_http` |
| **明确不保证** | DSH 之外的终端/浏览器/桌面程序、原生扩展及非 Node 运行时、任意插件代码直接使用已缓存或底层网络能力、绕过 DSH 子进程服务的 `child_process`、系统级调用 | 进程内钩子看不到或无法约束；需要强制边界时请使用操作系统账户/沙箱或网络防火墙 |

- 下载器本身仍**只下载公网 HTTP(S) 文件到授权目录**；拒绝私网、回环及危险重定向是下载器的出站安全规则，与是否放行 Agent 读取本机已有服务是两回事。若 Watt Toolkit 等工具的 Hosts 模式把公网域名映射到本机/内网，默认会通过可信 DoH 回退查询公网 IP，只采用通过公网校验的地址，真实本机/内网目标仍会被拒绝；可用 `STEWARD_DOH_FALLBACK=0` 关闭或 `STEWARD_DOH_ENDPOINTS` 自定义端点。
- 本机只读放行有边界：只认回环地址的普通 GET/HEAD，不能借本机地址夹带上传、写盘、代理到远程或非只读方法；`steward_local_http` 只读文本、不落盘、不携带凭据，并拒绝二进制/附件/压缩响应及离开回环或降级 HTTPS 的重定向。
- 面向普通 HTTP(S) 文件；不是 BT、HLS 流媒体嗅探或录制器。

## 致谢

感谢 B 站 UP 主 [赤枭_](https://space.bilibili.com/3546732648466499) 对 `0.5.2` / `0.5.3` 的实测反馈。他在真实网络环境下对比两版下载 199 MB 的 `ffmpeg-master-latest-win64-gpl.zip`，记录了经 gh-proxy 下载时尾段停滞后重连或换线进度归零、手动恢复进度、源健康与冷却信息不便观察，以及无摘要与 `latest` 可变资产缺少明确标注等问题。这些反馈直接推动了 `0.5.4` 的手动继续优先保留原进度、续传探针先封存旧分片、无摘要换线保留旧进度并提示、完整性/`latest` 标注，以及把线路与源健康详情集中到 DSH 查询和诊断中的改进。

## 开发

```powershell
node --check index.js
node --check client.js
npm test
```

`npm test` 在源码仓库中运行（测试目录不随 npm 包发布；在已安装的 npm 包中会明确报错而不是显示“0 项通过”）。npm 包只包含 `package.json#files` 白名单中的运行文件、图标与文档；真实下载速度随线路、时段与源站变化。

## 文档

[English README](README.en.md) · [更新日志](CHANGELOG.md) · [MIT License](LICENSE)
