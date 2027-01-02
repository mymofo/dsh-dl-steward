# 发布与上架清单

面向维护者。`dsh-dl-steward` 有三个对外交付面：GitHub 源码、npm 包、DSH 插件市场条目。每次发布要保证三处的版本、能力说明与 `CHANGELOG.md` 一致。

## 0.5.4 发布快照（2027-01-03）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.5.4`，发布提交 `7c0b681a9d7567bc96ce153ea7d7c3e2781de819`，默认分支 `main`；修复手动继续先全线路测速清零高进度、续传探针直接截断旧分片；无摘要换线保留旧分片并记录通知；线路冷却/源健康/完整性详情仅在 DSH `steward_tasks get` 查询与按需复制诊断中提供，任务界面不渲染；`sizeVerified`/恢复跳选线标志持久化，旧版多连接完成任务按完整分片兼容推断；尾段对冲内部让出不记源健康失败；新增完整性状态与 `latest` 可变资产标注；中英文 README、`CHANGELOG.md` 与 Release 正文加入对 B 站 UP 主 [赤枭_](https://space.bilibili.com/3546732648466499) 实测反馈的致谢 |
| GitHub `main` | 发布提交 `7c0b681a9d7567bc96ce153ea7d7c3e2781de819`；标签 `v0.5.4`（标签对象 `5732d92a880e239aff2505c83f828241893bd30c`）指向该提交 |
| npm | `dsh-dl-steward@0.5.4`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；48 个文件，tarball 972,029 字节，解包大小 1,854,044 字节，SHA-512 integrity `sha512-s09EZwTrXMUpUPXWzyYe1YzB9VI7vov/Jvz9FmvGvrUMCV6Zx8kOdkXbce2SZwop3ab/00FP6YGudpcZA3QO9Q==`，SHA-1 shasum `d07b5fd5cb05b8f7cd4cecb3f1e043136a917903`，SHA-256 `c6b85516fcb7f5a5e6c33d6299a9b24b042258e0f39708af176f35f5985222ef` |
| GitHub Release | [`v0.5.4`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.5.4) 已发布并设为 Latest（Release ID `507907687`）；正文取自仓库 `CHANGELOG.md` 的 `0.5.4` 节并与之一致，含致谢内容 |
| 本地验收 | 全量 Node 回归 **387 项：386 通过、1 项环境性跳过、0 失败**；发布包解包核对 `package.json` 版本 `0.5.4`、中英文 README/CHANGELOG 致谢内容与任务界面已移除详情块，远端 tarball 的 SHA-256/SHA-1 与本地发布包一致；本机 DSH 已同步 `0.5.4` |
| 插件市场 | 本轮未重复提交收录申请；市场目录由第三方 `awesome-dsh-plugin` 每日刷新，未核实上架状态，不把申请当作已收录 |

## 0.5.3 发布快照（2027-01-02）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.5.3`，发布提交 `d7ef3f493051769745cbb4f52e59e29f89db7c14`，默认分支 `main`；修复插件自更新/卸载后桥接仍绑定已停止下载服务的问题，失效桥接自动恢复宿主安装器并交还后续安装请求，准备阶段失效同样回退 |
| GitHub `main` | 发布提交 `d7ef3f493051769745cbb4f52e59e29f89db7c14`；标签 `v0.5.3`（标签对象 `a6a7135704cd52efcb639b2ac85b9788c87cfb28`）指向该提交 |
| npm | `dsh-dl-steward@0.5.3`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；48 个文件，1,822,599 字节解包大小，SHA-512 integrity `sha512-z4cqSVf98xsgNeHZrOWgBjp2xt1N3l2p26IUELhiAg+Q1f9AATnxpCYeC40Az0I4S5ovRFqwMbkcddYCv60F2Q==`，SHA-1 shasum `e385cdc3b88ec77dd12c1eff3d6aa30258952eaf`，SHA-256 `c1b3c80483b0ea2e119bcf1c605502ea8101337eb582e3db15d94231e68faaa7` |
| GitHub Release | [`v0.5.3`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.5.3) 已发布并设为 Latest（Release ID `507647973`）；正文取自仓库 `CHANGELOG.md` 的 `0.5.3` 节并与之一致 |
| 本地验收 | 全量 Node 回归 **377 项：376 通过、1 项环境性跳过、0 失败**；npm tarball 解包后 `package.json`、`client.js`、`index.js`、`lib/downloader.js`、`lib/plugin-manager-bridge.js`、中英文 README 与 `CHANGELOG.md` 均与仓库发布提交一致；本机 DSH 因旧桥接故障暂缺插件，需一次性恢复安装 0.5.3 |
| 插件市场 | 此前收录申请未在本轮重复提交；未核实市场上架状态，不把申请当作已收录。npm 已将 `0.5.0`–`0.5.2` 标记 deprecated，提示旧版本更新失败后直接安装 `0.5.3` 并按 README 恢复步骤清理 pending-updates |

## 0.5.2 发布快照（2027-01-01）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.5.2`，发布提交 `17d9b2316ef10753a4363971c67e24f1fa848311`，默认分支 `main`；清理统一合并为 400px 宽“清理”卡片（352px 固定高度、文件删除列表滚动、全选与“清理记录”勾选框），回收站只展示下载管家清理的条目并支持恢复/单条彻底删除/一键清理；任务行去序号、状态文字与图标居中、极窄宽度 9 种 SVG 状态图标；回收站恢复回原下载位置的任务自动改回“已使用”，不再计入任务清理；接管 DSH 对话/插件下载完成后自动清理原下载记录 |
| GitHub `main` | 发布提交 `17d9b2316ef10753a4363971c67e24f1fa848311`；标签 `v0.5.2`（标签对象 `e16d30ad9d24b9a9e748991f03e82b03c11ea427`）指向该提交 |
| npm | `dsh-dl-steward@0.5.2`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；48 个文件，1,820,559 字节解包大小，SHA-512 integrity `sha512-egJZjgfSh9lNg1DgJzez5yP7s3SMSVmjvApRNgJr1ND6iuxmbKQxTkQE/DeU/ftUJc7ereiGifzU9MpM0LGcdg==`，SHA-1 shasum `db29776a860eea61eb8c3e2a786f905adcda8982`，SHA-256 `4bc4cfe4491bb0513ad22f13cc4d1d087e7327201a5831bfac279e02180d8061` |
| GitHub Release | [`v0.5.2`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.5.2) 已发布并设为 Latest（Release ID `506632624`）；正文取自仓库 `CHANGELOG.md` 的 `0.5.2` 节并与之一致 |
| 本地验收 | 全量 Node 回归 **375 项：374 通过、1 项环境性跳过、0 失败**；npm tarball 解包后 `package.json`、`client.js`、`index.js`、`lib/downloader.js`、中英文 README 与 `CHANGELOG.md` 均与仓库发布提交一致；本机 DSH 副本已同步 `0.5.2` |
| 插件市场 | 此前收录申请未在本轮重复提交；未核实市场上架状态，不把申请当作已收录 |

## 0.4.5 发布快照（2026-12-22）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.4.5`，发布提交 `a00db1a353f50beb811a44a6c48883383f280507`（tree `f0d8f87a5320979d539a89af8303c3d1bb77b580`），默认分支 `main`；如实显示成品与临时分片的本地状态、紧凑任务栏与列宽、恢复品牌线稿图标和线性页脚 |
| GitHub `main` | 发布提交 `a00db1a353f50beb811a44a6c48883383f280507`；标签 `v0.4.5`（标签对象 `e68437346b35082bcbbd6bccf99424e9f6cbb8e5`）指向该提交 |
| npm | `dsh-dl-steward@0.4.5`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；43 个文件，1,640,338 字节解包大小，SHA-512 integrity `sha512-3NIsv9lfW/PAtetS+YzBzUx8O2Tq07/ekgjDf9EZfzQPE3XtU8kaiq5MM+FNE3JHgJ6BEwAEzMJRhexqr2GefQ==`，SHA-1 shasum `a71dc861dd9a7939e448ccdfb45c3cead3768523`，SHA-256 `5442f590210e7ff6cab486dbdd790cc8758971b42cf8aaf92c68b0d8c6508463` |
| GitHub Release | [`v0.4.5`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.4.5) 已发布并设为 Latest（Release ID `492977469`，发布时间 `2026-12-22T14:26:14Z`）；更新日志精简后，正文已同步为仓库 `CHANGELOG.md` 的 `0.4.5` 节 |
| 本地验收 | 全量 Node 回归 **315 项：313 通过、2 项环境性跳过、0 失败**；发布时 tarball 与仓库的发布运行文件及中英文 README、更新日志 SHA-256 一致；本机 DSH 已更新并确认运行 `0.4.5`（页脚采用与品牌图标对应的线性叠卡 + 下载箭头）。之后仅精简更新日志，不再改动 npm 已发布的 0.4.5 包。 |
| 插件市场 | [收录申请 #24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085) 仍为 `open`、未合并，市场目录条目不存在，因此尚未上架；0.4.5 未重复提交申请，也不把申请当作已收录。上架后需把市场卡片简介与更新日志同步到 0.4.5 |

发布辅助脚本、凭据中继和临时解包目录只用于本次发布，完成后已删除；不要把 token、cookie 或认证头写入仓库、命令行历史、tarball 或发布说明。

## 0.4.4 发布快照（2026-12-22）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.4.4`，发布提交 `6e5cbbb7585ea4a5535fb84b6e395f4e6883bc2a`，默认分支 `main`；标签与 Release 均为 `v0.4.4`：自动选线终态治理、同源有限退避恢复、无摘要按线路隔离分片、统一可解释失败与手动重试、重启后线路归属恢复 |
| GitHub `main` | 发布提交 `6e5cbbb7585ea4a5535fb84b6e395f4e6883bc2a`，标签 `v0.4.4` 指向该提交 |
| npm | `dsh-dl-steward@0.4.4`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；43 个文件，SHA-512 integrity `sha512-whfL2AZJmPu7UxFEUq9DjCFbQX6P8KeeIzRelxgZQE9l/33XX/OI0kn2LuIO7ihV+DLNr2liLKd5dLf75pMYqA==` |
| GitHub Release | [`v0.4.4`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.4.4) 已发布并设为 Latest（Release ID `491577279`），正文取自本仓库 `CHANGELOG.md` 的 `0.4.4` 节 |
| 本地验收 | 全量 Node 回归 **307 项：305 通过、2 项环境性跳过、0 失败**（含新增 10 项韧性用例）；本机 DSH 已更新并确认运行 `0.4.4` |
| 插件市场 | [收录申请 #24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085) 仍为 `open`、未合并，因此尚未上架；0.4.4 未重复提交申请，也不把申请当作已收录。上架后需把市场卡片简介与更新日志同步到 0.4.4 |

## 0.4.3 发布快照（2026-12-22）

| 位置 | 版本 / 状态 |
| --- | --- |
| 源码 | `0.4.3`，本机请求中性提示与未证明目标不执行、运行时目标守卫收敛到 DSH PTC `run_code` 与 preload、重定向逐跳校验及跨源剥离敏感头、新增只读 `steward_local_http` |
| GitHub `main` | 发布提交 `d4695e1f3caf41074895ef77f5b4f434e0babbf8`，默认分支 `main`；标签与 Release 均为 `v0.4.3` |
| npm | `dsh-dl-steward@0.4.3`，registry `https://registry.npmjs.org/`，`access: public`，npm `latest`；43 个文件，SHA-512 integrity `sha512-ncHJBjgptK7EAZM2BQNq+YvesP9+cfiwauJa2c+LnDKnuOuczCubBM9zWsnDrjgyXPMY95z9cmgiUs2taHRSrw==` |
| GitHub Release | [`v0.4.3`](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.4.3) 已发布并设为 Latest，正文取自本仓库 `CHANGELOG.md` 的 `0.4.3` 节 |
| 插件市场 | [收录申请 #24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085) 仍为 `open`、未合并，因此尚未上架；0.4.3 未重复提交申请，也不把申请当作已收录。上架后需把市场卡片简介与更新日志同步到 0.4.3 |

凭据只保存在本机：GitHub PAT 在 `~/.dsh/github-desk.json`，npm 登录信息在用户 `.npmrc`。不要把 token、cookie 或认证头写入仓库、命令行历史、tarball 或发布说明。

## 发布前检查

1. `package.json` 的 `name/version/private/publishConfig` 正确，`files` 只包含运行文件、图标与文档；测试、基准结果、`.local`、`design` 草稿、`RELEASING.md` 不进 npm 包。
2. 更新 `CHANGELOG.md` 对应版本节；中英文 README 的版本、安装命令和功能说明保持一致。
3. 跑全量 Node 回归：0.4.5 为 **315 项：313 通过、2 项环境性跳过、0 失败**（0.4.4 为 307 项：305 通过、2 项环境性跳过、0 失败；0.4.3 为 297 项：295 通过、2 项环境性跳过、0 失败）。
4. `node --check index.js`、`node --check client.js`、`git diff --check` 通过；`npm pack --dry-run --json` 文件清单包含运行文件、图标与文档共 43 个发布文件，不包含测试或本清单。
5. 确认仓库目录没有忽略文件（尤其是 `design/`）：GitHub 工作台按目录上传，跳过列表只有 `.git`、`node_modules`、`.next`、`dist`、`build`、`.cache`。临时移走被忽略的草稿，推送后再恢复。

## 发布流程（0.3.6 起采用，0.4.0 沿用）

1. **GitHub**：在 DSH 中验证 GitHub 工作台状态为已登录且 token 有效；通过其 `POST /github-desk/push` 提交 `mymofo/dsh-dl-steward` 的 `main`。返回 `ok:true, complete:true, remoteChanged:true` 后记录 commit SHA。工作台使用 Git Data API 生成远端提交，不经本机 `git push`；不要强推或覆盖他人提交。
   - **注意上传语义**：工作台以远端最新 tree 为 `base_tree` 新增或覆盖同名文件，**不删除**本地已删除但远端仍存在的文件。0.3.6 从工作树删去 `.local` 两个旧开发备份后，工作台提交仍继承了它们；随后用 GitHub Git Data API 创建显式删除这两个路径的提交并快进 `main`，再 `git fetch origin main` 核对最终 tree 与本地发布提交一致。以后发布前先列出 `git status --ignored`；有历史误传文件时，用 GitHub API 显式删除，不要只在本地删除后就宣称 GitHub 已同步。
2. **npm**：从同一最终工作树 `npm.cmd pack --pack-destination <仓库外备件目录>`，记录本地 SHA-256/SHA-512；在用户已授权发布该版本的前提下 `npm.cmd publish <tarball> --access public`。
3. **发布后核对**：
   - npm registry 的 `dist-tags.latest` 与发布版本一致；对应版本的 `dist.integrity`、`dist.shasum` 与本地 tarball 计算值一致。公共镜像或本机 npm 缓存可能短暂滞后，以 registry 版本元数据为准。
   - 在隔离目录解包 npm tarball，核对 `package.json.version` 与本次发布版本一致，且包内 `CHANGELOG.md` 与仓库同版；不执行包脚本。
   - 确认 GitHub `main` 最新提交的 tree 与本地发布内容一致；GitHub Release / tag 的正文使用同一份 `CHANGELOG.md` 对应版本节，不另写一套更新日志，并确认 Release 为 Latest。
   - 从线上安装 npm 对应版本，重载并验证实际运行版本、任务中心与设置页；有条件时走一次设置页的检测更新→安装新版本，并核对下载管家由「DSH 插件管理器」发起的 tarball 任务。
4. **插件市场**：不要重复提交收录 PR。若条目已上架，把市场卡片简介与更新日志同步到对应版本；若收录申请仍为 `open` 或条目仍不存在，如实说明尚未上架。

## 失败处理

npm 已发布版本不可覆盖或重发同名 tarball。发现问题应修复后升下一个版本；需要止损可用 `npm deprecate dsh-dl-steward@<版本> "原因"`，并同步 GitHub 与市场说明。
