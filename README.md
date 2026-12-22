# dsh-dl-steward · 下载管家

**[简体中文](README.md) · [English](README.en.md)**

![npm 版本](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License：MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="下载管家图标" width="112" align="right">

**给 DeepSeek Harness Agent 的 HTTP(S) 下载控制面。** 把链接交给 `steward_download`，由下载管家统一处理多连接传输、续传、镜像选线、完整性校验与任务管理，进度就在对话旁。

适用：DSH `0.3.x` · Node.js ≥ 20 · 当前版本 `0.4.5` · MIT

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
- **镜像与签名 URL**：支持 HuggingFace、GitHub Release / Raw 镜像前缀和备用线路；签名地址过期时自动重新解析并保留断点。
- **任务中心**：搜索与状态筛选、总体进度环、文件/目录/来源操作、复制记录、脱敏诊断包、孤儿分片扫描与清理。按磁盘实际状态区分成品、残留分片与已删除文件：可用的「打开 / 文件夹」保持可点，其余入口置灰并说明原因。支持深色/浅色主题。
- **可扩展**：提供下载接管、插件管理器桥、GHD 兼容 broker、宿主 `fetch` 与子进程 preload；其它插件可通过 `ctx.stewardDownloadSdk.bind('my-plugin')` 或 `dsh-dl-steward/sdk` 接入同一引擎。
- **本机 API 查询**：`steward_local_http` 为 Agent 提供只读 GET 通道，仅访问 `127.0.0.1` / `localhost` / `::1` 上的文本 API；不接受请求体，不落盘，不跟随离开回环或降级 HTTPS 的重定向。它不代替 `steward_download`，也不会放宽远程下载限制。

> 后台任务默认不打断对话。仅在调用时显式传 `wake:true`、且发起 Agent 空闲时，完成/失败/需换源才通知一次。

## 安装

从 npm 安装（插件市场 / DSH 插件管理器中搜索 `dsh-dl-steward` 亦可）：

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.4.5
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
| `steward_tasks` | `summary` / `list` / `get` / `wait` / `pause` / `resume` / `cancel` / `remove` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` / `events` / `orphan_policy`。 |
| `steward_local_http` | 只读 `GET` 本机回环 HTTP(S) 文本 API。只接受 `url` 及可选的 `headers` / `timeoutMs` / `maxBytes`；拒绝二进制、附件、压缩响应、URL 内嵌凭据和离开回环的重定向。 |

普通网页仍可用 `web_fetch` 阅读；GitHub Raw 上明确的纯文本、源码与配置文件也允许直接读取。二进制、归档、可执行文件、模型、媒体、字体、办公文档及未知格式仍交给下载管家。

## 安全与边界

- 仅下载公网 HTTP(S)；拒绝私网、回环、危险重定向等受限目标，保存位置必须位于授权目录内。
- 命令 guard 与子进程 preload 拦截常见绕过，但**不宣称接管任意插件代码**：直接使用 `node:http(s)`、提前缓存的 `fetch`、原生下载器、或绕过 DSH 子进程服务直接 `child_process` 的代码可能不被接管。进程内防护不能替代系统级网络沙箱。
- 能够静态证明只访问本机的脚本按原规则放行；终端里的 `curl` / `Invoke-RestMethod` / `requests` / `uvx` 等回环请求会得到中性的改用 `steward_local_http` 提示，不执行、不称作下载，也不自动回退到远程下载。无法证明目标时不执行。
- 面向普通 HTTP(S) 文件；不是 BT、HLS 流媒体嗅探或录制器。

## 开发

```powershell
node --check index.js
node --check client.js
npm test
node benchmarks/download-benchmark.mjs --runs=3 --size-mb=8
```

npm 包只包含 `package.json#files` 白名单中的运行文件、图标与文档。测试/基准属于本地验证，真实下载速度随线路、时段与源站变化。

## 文档

[English README](README.en.md) · [更新日志](CHANGELOG.md) · [发布与上架清单](RELEASING.md) · [MIT License](LICENSE)
