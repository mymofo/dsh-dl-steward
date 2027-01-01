# dsh-dl-steward · 下载管家

**[简体中文](README.md) · [English](README.en.md)**

![npm 版本](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License：MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="下载管家图标" width="112" align="right">

**给 DeepSeek Harness Agent 的 HTTP(S) 下载控制面。** 把链接交给 `steward_download`，由下载管家统一处理多连接传输、续传、镜像选线、完整性校验与任务管理，进度就在对话旁。

适用：DSH `0.3.x–0.4.x` · Node.js ≥ 20 · 当前版本 `0.5.1` · MIT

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
- **任务中心**：搜索与状态筛选、总体进度环、文件/目录/来源操作、复制记录、脱敏诊断包、孤儿分片扫描与清理。按磁盘实际状态区分成品、残留分片与已删除文件：可用的「打开 / 文件夹」保持可点，其余入口置灰并说明原因。可手动标记文件“已使用”，或通过顶部图标按钮一键清理仍留在下载目录的已使用/已转移成品（含外链下载）：红色垃圾桶按钮悬停提示数量与容量，清理前可逐个勾选、移入回收站（失败回退隔离区可恢复），列表限高滚动不会超出窗口；清理完成后任务行显示“已清理”徽标并可在“更多”里恢复隔离区文件，清理弹窗提供“可清理 / 隔离区”两个页签查看、恢复或清空隔离区；清任务记录与清理文件弹窗均适配深色/浅色主题。
- **可扩展**：提供下载接管、插件管理器桥、GHD 兼容 broker、宿主 `fetch` 与子进程 preload；其它插件可通过 `ctx.stewardDownloadSdk.bind('my-plugin')` 或 `dsh-dl-steward/sdk` 接入同一引擎。
- **本机链接照常读取**：`127.0.0.1` / `localhost` / `::1` 是本地服务地址，不再按“远程文件下载”拦截。能静态证明只读的本机 curl / PowerShell / Python / Node GET/HEAD 直接放行；目标动态拼接或运行时生成的只读请求，可由受 preload 保护的 DSH Node 工作进程按实际连接地址放行。`steward_local_http` 则提供范围更窄、更稳妥的只读文本读取兜底；它不处理文件下载，也不会放宽远程下载限制。

> 后台任务默认不打断对话。仅在调用时显式传 `wake:true`、且发起 Agent 空闲时，完成/失败/需换源才通知一次。

## 安装

从 npm 安装（插件市场 / DSH 插件管理器中搜索 `dsh-dl-steward` 亦可）：

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.5.1
```

首次安装或升级后若未出现入口，重启一次 DSH。开发时可在源码目录执行 `dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward` 本地挂载。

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

## 开发

```powershell
node --check index.js
node --check client.js
npm test
```

`npm test` 在源码仓库中运行（测试目录不随 npm 包发布；在已安装的 npm 包中会明确报错而不是显示“0 项通过”）。npm 包只包含 `package.json#files` 白名单中的运行文件、图标与文档；真实下载速度随线路、时段与源站变化。

## 文档

[English README](README.en.md) · [更新日志](CHANGELOG.md) · [MIT License](LICENSE)
