# 发布与上架清单

面向维护者。`dsh-dl-steward` 同时有三个对外交付面：GitHub 源码与 Release、npm 包、DSH 插件市场条目。发布不是一次 `npm publish` 就结束；三处的版本和更新日志必须一起核对。

## 本次准备快照（2026-12-19）

| 位置 | 状态 |
| --- | --- |
| 本地源码 | `0.3.5` 候选，已打包并校验；尚未 `git push`、打 tag 或 `npm publish` |
| GitHub `main` | `848a4af`（`v0.3.2` 提交）；工作区的新提交领先于它 |
| GitHub tag / Release | 已有 `v0.3.0`、`v0.2.0`、`v0.1.1`、`v0.1.0`；`v0.3.1`、`v0.3.2` 没有单独 tag / Release |
| npm `latest` | `0.3.2`；`0.3.5` 只在本地备件目录，未上传 |
| 插件市场 | [收录 PR #24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085) 为 open、未合并、0 评论；市场详情页尚为 404 |

凭据只在本机检查过：`npm whoami` 为 `mymofo`；Git 可以匿名读取公开仓库，但本次没有实际 `git push`，不能把“已登录 npm”当作“Git 推送一定免登录”。Git 的仓库本地 `http.sslBackend=openssl` 是本机 TLS 环境的配置，不是所有平台都需要。凭据、token 不写入仓库或发布文档。

## 发布前已完成

- `package.json`：版本 `0.3.5`、`private:false`、MIT、`publishConfig` 指向 `https://registry.npmjs.org/` 且 `access: public`。
- 中英文 README：安装版本、源码版本和发布状态统一到 `0.3.5`，补上 `0.3.4`、`0.3.5` 的能力说明与市场 PR 链接；npm / GitHub 徽章读取真实指标。
- `CHANGELOG.md`：`0.3.5` 与 `0.3.4` 的修复、界面变化和测试结果已记录；npm 包内含同一份文件。
- npm 包白名单不包含测试、`.local`、`RELEASING.md` 或临时文件；`RELEASING.md` 只随 GitHub 源码提供。
- 全量 Node 回归 `163` 项：`162` 通过、`1` 项环境性跳过、`0` 失败；语法检查通过。
- 发布备件位于仓库外的 `release/dsh-dl-steward-0.3.5/`（工作区交付目录），包含 tarball、SHA-256 文件与 Release 正文草稿。

本次打包结果：

| 字段 | 值 |
| --- | --- |
| 文件 | `dsh-dl-steward-0.3.5.tgz` |
| npm 包内文件数 | `42` |
| 压缩 / 解压大小 | `1,206,646` / `1,754,333` 字节 |
| tarball SHA-256 | `6bacc75c84ec42c59961d93c5f91793a18aa2f7c2b8b8f30636f444fb87d730c` |
| npm integrity | `sha512-dC754vKZFDDum44zt6Lr++iXmHbr7IxeVjG9JHhGY/2uw6JdsnnLFk8dIYIP/VJpXf2e8LuX4h7SRtFQR7g4WQ==` |

已解包核对：`package.json` 的发布配置正确，中英文 README 与 CHANGELOG 可读，42 个打包文件与工作树逐个 SHA-256 一致，不含测试、构建残留或私人目录。重新打包后哈希会变；以发布备件目录中的校验文件为准。

## 确认发布后的顺序

以下操作会修改远端，本次准备**没有执行**，应由维护者明确放行。

1. **最后复查**
   ```powershell
   git status --short
   node --test tests/*.test.mjs
   npm pack --dry-run
   ```
   工作树应为干净状态，版本仍为 `0.3.5`。测试如在本工具沙箱内报 `spawn EPERM`，那是启动测试子进程受限；在可启动子进程的普通终端重跑，不要把环境错误当成产品失败。

2. **推送源码与 tag**
   ```powershell
   git push origin main
   git tag -a v0.3.5 -m "dsh-dl-steward v0.3.5"
   git push origin v0.3.5
   ```
   若推送要求登录，在本机凭据管理器或 GitHub 登录流程中处理，不把令牌写进仓库、命令行历史或文档。

3. **发布已经验收的 npm 包**
   ```powershell
   npm whoami
   npm publish "<备件目录>\dsh-dl-steward-0.3.5.tgz" --access public
   ```
   也可以从当前干净源码 `npm publish --access public` 重新打包；两者以内容一致为前提。`0.3.5` 一旦公开不可覆盖，若内容有变先重跑验收、改版本再发布。

4. **验证公开结果**
   ```powershell
   npm view dsh-dl-steward dist-tags version
   npm view dsh-dl-steward@0.3.5 dist.integrity dist.shasum
   ```
   对照上面的 integrity / shasum（`shasum` 为 SHA-1 `246c083b0796d3455691f1eb3f6072e91e5b39f3`）。再在一个干净目录从 registry 安装一次，确认 `dsh-dl-steward@0.3.5` 可解析且包内版本正确。

5. **创建 GitHub Release**
   以 `v0.3.5` tag 新建 Release，标题用 `dsh-dl-steward v0.3.5`，正文用备件目录的 `RELEASE_NOTES.md`（来自本仓库 CHANGELOG 的 `0.3.5` 节）。历史欠的 `v0.3.1`、`v0.3.2` tag 不应在没有对应提交/说明时补造。

6. **补齐插件市场展示**
   - 不要重复提收录 PR；已有 [#24085](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24085)。其描述还停在 `0.1.0`，获批或临近合并时可更新为 `0.3.5` 并指向 npm / GitHub Release。
   - 合并后等待市场自动抓取，打开 `https://awesome-dsh-plugin.com/p/mymofo/dsh-dl-steward/` 核对版本、中英文简介、图标与安装入口；若仍为 404 或未更新，先查收录项目的抓取日志/提 issue，不要宣称已经上架。
   - **三处更新日志一致**：仓库 `CHANGELOG.md` 的 `0.3.5` 节、npm tarball 里的 `CHANGELOG.md`、市场条目卡的更新日志。市场收录前没有卡片可改；上架后必须把同一份 `0.3.5` 内容同步到卡片，不能只改仓库或只改 npm。GitHub Release 正文也使用同一份，避免第四个版本。

## 失败时

npm 已发布版本不可覆盖：发现代码问题应修后发 `0.3.6`，不要把重打的同版本 tarball 当成已发布内容。需要止损可 `npm deprecate dsh-dl-steward@0.3.5 "原因"`；插件市场和 GitHub Release 同步标注受影响版本。
