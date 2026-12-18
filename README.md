# dsh-dl-steward · 下载管家

**[简体中文](README.md) · [English](README.en.md)**

![npm 版本](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![npm 月下载量](https://img.shields.io/npm/dm/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License：MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

![下载管家图标：紫蓝渐变底上三张向右上方规则叠放的任务卡，前景冰白卡带下载箭头](assets/icon-180.png)

**给 DSH Agent 的下载控制面：一个入口提交，统一管理来源、速度、校验与交付。**

`dsh-dl-steward`（下载管家）是面向 DeepSeek Harness 的 HTTP(S) 下载接管插件。它让 AI 把下载链接交给 `steward_download`，把后台传输、断点续传、完整性校验和进度控制收拢到同一处，并在对话旁实时展示。

适用：DSH `0.3.x` · Node.js ≥ 20 · 源码版本 `0.3.5` · MIT

> 发布状态：当前版本 **v0.3.5**；npm 公开版本以官方 registry 的 `latest` 为准。插件市场收录由 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 审核，本项目的[收录申请 #24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085) 状态以该 PR 为准。

- **R2 韧性升级（0.3.0）**：任务状态 schema `v3` 无损迁移；统一领域事件总线驱动唤醒与审计；新增 `events` 与 `orphan_policy`：按保留天数生成孤儿分片清理计划，默认只读 dry-run，必须明确 `dryRun:false` + `confirm:true` 才删除。
- **一键安装更新（0.3.1）**：检测到新版本后，底部主按钮变为「安装新版本」；宿主重新核对受信任更新源并只安装固定的 `dsh-dl-steward@<latest>` 包，安装过程防重复触发并显示进度，完成后自动刷新界面。GitHub 图标左侧新增「给作者加⭐」入口。
- **安装桥超时与回退（0.3.2）**：插件安装的 npm metadata 代理增加 12 秒绝对总时限、慢源回退 npmmirror、60 秒冷却和认证头隔离，修复 pnpm 校验 500+ 条 lockfile 时被单个慢响应拖到约 10 分钟的问题。
- **设置页与任务中心体验精修（0.3.3）**：保存栏三态反馈与按钮禁用联动；表单错误就地定位并聚焦；任务条改为轨道式聚合状态条及带数量的筛选；失败建议直接跟在失败行下方，主操作与次级操作分层；策略 Tooltip、折叠摘要、HTTPS 风险二次确认、HuggingFace 分段选择与任务栏无障碍语义同步完善。
- **唤醒兼容与界面精修（0.3.4）**：修复下载完成、失败或换源唤醒在 DSH Session V4 触发「本轮运行失败」的问题；V4 及未知版本使用 producer-owned `plugin:dsh-dl-steward` source，仅 pre-V4 会话保留历史写法。任务条改为按字节加权的总体完成进度环、文件名优先的七列重排，以及无边框整行浅底的紧凑「更多」操作条。
- **通知默认不打扰与任务条收尾（0.3.5）**：`wake` 改为显式 opt-in，仅 `wake:true` 且发起 Agent 空闲时通知一次，忙碌或状态未知时直接丢弃，不写入对话排队消息；任务条使用 17px 总体进度圆环（空闲灰、运行蓝、仅暂停橙），运行中显示总体完成百分比，并加宽文件名列；任务列表滚动槽底色由表头、任务行、悬停高亮与「更多」完整铺满；复制和打开成功不再弹绿色提示；取消任务经两次确认后中止，并只清理本任务自己的未完成文件与临时分片。

## 界面一览

| 对话内任务条 | 常规设置 |
| --- | --- |
| ![任务条与下载胶囊](docs/screenshots/task-strip.png) | ![常规设置](docs/screenshots/settings-general.png) |
| **网络与镜像** | **联动与接管** |
| ![网络与镜像设置](docs/screenshots/settings-network.png) | ![联动与接管设置](docs/screenshots/settings-linkage.png) |

任务条支持按文件/状态/来源搜索、状态筛选、暂停/继续/取消/移除、打开文件或目录，以及一键复制脱敏诊断。设置页提供紧凑单页布局，并在深浅外观切换时实时跟随。

## 核心能力

- **Agent 原生**：提供 `steward_download` / `steward_tasks`，带来源追踪、机器可读错误码、取消与幂等键；`guard` 与子进程 preload 负责拦截常见绕过。
- **可控的多连接引擎**：默认 8 个初始连接、最高 64；支持自动提速、主机画像与 429 冷却、慢尾再平衡、尾段有界对冲与热重载安全续传。服务器不支持 Range 时回退单流并明确说明原因。
- **来源与完整性**：支持调用方 SHA-256、备用直链故障转移、带强校验的跨源并行分片；可自动采用 GitHub Release `digest`、npm `integrity`（优先 SHA-512）、PyPI `sha256`、HuggingFace LFS OID 并写入完成回执。
- **签名与镜像**：HuggingFace `/resolve/` 签名 CDN 过期（401/403/410）时保留 Range 现状重新解析；支持 HuggingFace 镜像、GitHub Release/Raw 备用线路与有界测速选线。
- **更广的接管面**：DSH 插件管理器 tarball / registry 依赖、桌面保存、GHD 兼容 broker（如 DrawAI `ghdDownload`）、宿主全局 `fetch` 外网直链 GET、uv 工具链下载。
- **可观测与治理**：任务中心 2.0、脱敏诊断包、孤儿 `.steward.part` 扫描与按闲置时间清理；公开 `stewardDownloadSdk` 服务供其它插件接入。
- **Agent 原生控制面（0.2.0；0.3.5 起唤醒改为显式选择）**：后台进度始终在任务中心和 `steward_tasks` 中可见；默认不向对话投递完成/失败/需换源消息，只有显式 `wake:true` 且发起 Agent 空闲时才唤醒一次；一行全局摘要；`get` 提供可解释提速回执；`doctor` 环境体检与 `probe` 有界线路探测；append-only 本地审计账本记录状态迁移与完整性结果且不保存 URL/请求头。

## 安装与使用

通过 npm 安装（当前版本 `@0.3.5`）：

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.3.5
```

也可以从 GitHub 获取源码后在本地挂载：

```powershell
git clone https://github.com/mymofo/dsh-dl-steward.git
dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward
```

首次加载或升级包含 `client.js` 的版本后，如任务条未出现，请重启一次 DSH。

在对话中直接给出下载链接即可；也可显式指定保存目录、校验值或限速：

```json
{
  "urls": ["https://example.com/model.safetensors"],
  "sha256": "可选的 64 位 SHA-256 十六进制摘要",
  "connections": 8
}
```

| 工具 | 说明 |
| --- | --- |
| `steward_download` | 一次提交 1–32 个 URL；可选 `folder`、`name`、`headers`、`conflict`、`connections`、`autoSpeedUp`、`speedLimit`、`sha256`、`alternateUrls`、`parallelSources`、`clientRequestId`、`wait` / `timeoutMs`、`wake`（默认不唤醒；仅显式 `true` 才在 Agent 空闲时通知一次终态/需换源；忙碌或状态未知时直接丢弃，不进入排队消息；`wait` 模式不订阅） |
| `steward_tasks` | `summary` / `list` / `get`（含逐轮提速回执）/ `wait` / `pause` / `resume` / `cancel` / `remove` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` |

其它插件可通过 `ctx.stewardDownloadSdk.bind('my-plugin')` 或 `import { createStewardSdk } from 'dsh-dl-steward/sdk'` 复用同一引擎、校验与任务中心。

## 安全与边界

- 目标仅限公网 HTTP(S)；拒绝私网/回环等受限目标与危险重定向。保存目录必须位于授权根目录内，写接口校验同源/CSRF，并使用跨进程状态锁。
- 接管的是常见下载入口，**不宣称接管任意插件代码**：直接 `import node:http(s)`、提前缓存的 `fetch`、自带原生下载器或绕过 DSH 子进程服务直接 `import node:child_process` 的插件可能绕过；进程内策略不能替代系统级网络沙箱。
- 当前专注普通 HTTP(S) 文件下载，不是 BT、HLS 流媒体嗅探或录制器。

## 开发、测试与发布边界

本项目把**线上运行所需文件**与**本地开发/验收产物**明确分开：

| 范围 | 内容与约定 |
| --- | --- |
| 插件运行包（由 `package.json#files` 白名单控制） | `index.js`、`client.js`、`lib/`、`assets/` 图标、`docs/screenshots/` 文档截图、`cordis.patch.yml`、`open.ps1`、双语 README、CHANGELOG、LICENSE |
| GitHub 仓库源码 | 上述运行文件与文档，加上 `tests/`、`benchmarks/download-benchmark.mjs`、设计规范、`RELEASING.md` 与 `.gitignore` |
| 仅本地保留，不上传 | 本机验收日志与截图（`docs/acceptance-*`）、开发报告（`docs/*-report.md`）、`design/` 草稿与预览、`benchmarks/results/` 生成结果、`.local/`、`.previews/`、运行期 `node_modules/` |

```powershell
# 语法检查与离线回归（回环地址本地服务，不访问线上生产环境）
node --check index.js
node --check client.js
npm test

# 可选：本机基准；结果写到被忽略的 benchmarks/results/latest.json
node benchmarks/download-benchmark.mjs --runs=3 --size-mb=8
```

自动化测试与基准只反映本地验证结果；真实公网速度会随线路、时段和源站变化，不等同于线上 SLA。开发或排障时也不要在本地 profile 中直接修改已发布包源码，应使用 `link:` 挂载开发目录。

## 文档

- [English README](README.en.md)
- [完整更新日志](CHANGELOG.md)
- [发布与上架清单](RELEASING.md)
- [MIT License](LICENSE)

**下载管家，把每一次下载变成可检查、可控制、可交付的任务。**
