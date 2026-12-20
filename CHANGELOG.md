# Changelog

## 0.3.7 — 2026-12-20

### Fixed
- **插件热重载后设置页在线更新失效**：在 0.3.5 的设置页实测能发现 0.3.6，但点击「安装新版本」会报「下载管家接管插件下载失败：下载服务已停止」。旧作用域留下的 `installBundle` 包装仍闭包着已经释放的下载管理器，新作用域看到包装标记后直接跳过，于是之后每次更新都打到失效实例。现在每次新作用域都用原始安装器重新包装并绑定当前管理器；旧包装暴露原始方法以兼容旧版本，旧作用域清理时也不会覆盖新包装，并在仍有安装请求在途时延迟释放回环 npm 注册表桥。旧包装即使没有保存原始方法句柄，也会从实例原型恢复真正的安装器。

### Tests
- 新增 `tests/plugin-bridge-reload.test.mjs`（2 项）：覆盖新作用域先挂载、旧作用域随后清理时仍使用新管理器，旧清理不恢复失效包装，以及仅有标记的旧版包装可从原型恢复；重复清理幂等。
- 全量 Node 回归 **198 项：197 通过、1 项环境性跳过、0 失败**。
- 真实在线往返验证：从 npm 安装的 0.3.5 设置页点击「检测更新」发现 0.3.6，再点击「安装新版本」；下载管家记录由 DSH 插件管理器发起的 `dsh-dl-steward-0.3.6.tgz` 任务并校验 SHA-256，随后安装完成并自动重载到 0.3.6。

## 0.3.6 — 2026-12-20

### Fixed
- **任务中心交互收尾**：现在点击下载任务行的任意位置（状态、文件名、进度、大小等）都能展开或收起下方详情，「更多」按钮、键盘焦点与 Esc 收起方式仍然保留；按钮会阻止事件冒泡，不会误折叠。「移除记录」从右端移到「复制文件名」正后方，采用红色文字与红色细边框，操作顺序与按钮视觉位置一致。状态计数、清理和折叠按钮始终成组贴右，不管有没有下载都不再随进度轨出现或消失而跑位；下载进行中左侧 17px 进度圆环以 1.4 秒缓入缓出的轻微闪烁提示仍在运行（只改 transform/opacity，不用 JS 定时器；暂停、空闲与系统减少动效模式不播放）。顶部进度轨只在确有进行中、排队、等待网络、暂停或失败任务时显示；列表为空或只剩已完成、已取消记录时，不再渲染那条空的灰色进度条。
- **取消与清理弹窗收为紧凑的单次确认**：两种操作都只弹出一张约 320px 宽的主题卡片，保留 30px 图标、16px 标题、一句 12px 后果说明和两个 30px 按钮；去掉两步进度点、指标卡、重复警示与长段描述，卡片高度由 262px 降到约 130px。取消下载用红色危险主按钮「取消下载」，一次说明会停止下载、删除已下载的临时文件且无法恢复，安全选项为「继续下载」；清理记录用主题蓝主按钮「清理记录」，一次说明只清界面记录、不删已下载文件，安全选项为「取消」。单击一次确认立即执行；初始焦点仍在安全按钮，Esc、点击遮罩和 Tab 循环焦点保持原样，取消或确认前不发请求。清理按钮不再因为数量变化显示步骤或统计卡，取消也不再保留第二步确认。
- **清理入口在各种宽度都保留**：旧断点在容器不超过 520px 时把清理按钮整个隐藏；现在宽、中、窄布局都保留同一个 20×20px 可点击图标，不再出现某个宽度找不到清理入口的情况。最终视觉收为无框、无底色、无文字的纯线条垃圾桶，悬停只把线条变红；可访问名称、动态数量提示与单击确认弹窗完整保留。
- **GitHub Raw 的纯文本被误当作附件强制下载**：`web_fetch` 之前只要遇到 `raw.githubusercontent.com` / `raw.github.com` 就一律拦截，连几 KB 的 README 也只能交给下载管家落盘。现在 Raw 上**明确属于纯文本**的文档、源码、配置与常见脚本后缀走正常网页读取；压缩包、可执行文件、模型权重、音视频、图片/SVG、字体、办公文档、数据库以及未知或无法解码的后缀仍交 `steward_download`。例如 `README.md`、`README.en.md`、`lib/index.js`、`package.json`、`src/app.ts`、`LICENSE` 可读；`release.zip`、`tool.exe`、`model.gguf`、`logo.png`、`icon.svg`、`payload.xyz` 仍被接管。带明确肯定值下载参数的文本直链（如 `README.md?raw=1` 或 `?download=true`）仍按下载处理。
- **`.ts` 被误判为 MPEG-TS 视频流**：从通用 `DIRECT_EXT` 移除 `ts`，普通网站与 GitHub Raw 上的 TypeScript 源文件不再被拦截。代价是只带裸 `.ts` 后缀、没有其他下载信号的 MPEG-TS 地址不再自动接管；这类流请使用显式下载参数，或直接交由 `steward_download`。带 `?download=1`、发布页 `/releases/download/` 等显式信号的地址仍会拦截。
- **下载查询参数没有值边界**：用 `URLSearchParams` 取代宽松正则，只匹配键名精确为 `download` / `dl` / `raw` / `attachment` 且值为空、`1`、`true`、`yes`、`on` 的参数（键名与值不区分大小写）。`?download=0`、`?download=false`、`?raw=0`、`?dl=no`、`?downloader=1`、`?my_download=1` 不再误判；明确的肯定参数仍然触发接管。
- **guard 与宿主全局 `fetch` 边界一致**：两者共用 `isDirectDownloadUrl`。宿主 `fetch` 读取 Raw 上的文本时直接走原生 `fetch`，不创建下载任务、不写磁盘；Raw 上的二进制仍由管家下载并以本地文件响应用于原有消费方。无需额外内容嗅探或网络探测。
- **切换窗口大小时任务条宽度跟随延迟**：此前只监听 `window.resize` 并每 1200ms 兜底轮询，拖动或过渡中的连续宽度变化会滞后。现在用 `ResizeObserver` 直接观察真实宿主输入卡片（按圆角、背景与宽度定位）和根文档，以 `requestAnimationFrame` 合并尺寸通知，只重设宽度确实变化的组件状态；窗口 resize、visualViewport 与非 ResizeObserver 宿主轮询作为兜底，卸载时取消待执行帧并断开观察器。实测真实页面从 576 调到 900px 时任务条由 510px 到 676px 约 16ms 内完成；单独把宿主卡片从 537px 改到 500px，任务条在无窗口 resize 的情况下约 16ms 内由 510px 跟到 475px。
- **任务表统一为页脚同高的 20px 紧凑节奏**：表头、空状态、每条任务（运行/完成/取消/失败）、展开的操作条、顶栏遥测、空状态与底部「任务由下载管家托管」全部对齐 20px；搜索与状态筛选行单独留高为 24px，但行内输入框与筛选按钮收为 18px 并垂直居中，让检索区有上下留白又不显笨重；行内文件名、状态、大小与速度重新分配宽度，窄任务条将大小与速度合成一行并保留完整可读数字，展开的操作按钮收为 16px 高、维持单行居中且不撑高 20px 操作条。文件进度条与填充均改方角；行内状态胶囊收为 16px 高并略收水平内边距，窄屏的图标勾选徽标同步收为 16×16、圆角4px，两种形态都保持在 20px 行内居中；行内「更多」去掉边框与底色，只留纯文字入口，整行仍可点击展开。
- **顶栏计数与清理按钮统一精简**：进行中/已完成/失败计数去掉边框与填充底色，只保留彩色 LED 圆点和数字；清理按钮不再显示「清理 N」文字或被断点改变宽度，始终是无边框、无底色、无圆角的 20×20px 透明线稿图标，默认随主题取 muted 灰，悬停只把描边变红，不恢复底色或边框。保留 `aria-label` 与动态 `title`，宽窄布局均有独立间距，不再挤压右侧折叠箭头。
- **进度圆环与页脚标识精修**：顶栏 17px 进度圆环描边由 2.2 加粗到 3.2，半径由 8 收到 7.5，外径与占位不变，加粗全部向内收、内孔由约 11.7px 收到 10px。发光只属于有下载或等待动作的状态：下载中为随呼吸闪动一同明暗的蓝色柔光，暂停待处理时为稳定琥珀色柔光；初始待机时圆环等比缩小到 88%（外径约 13.6px），一有下载或暂停待处理即恢复完整尺寸；空闲、全部完成与仅失败时不发光，静态 `drop-shadow` 不参与关键帧或布局。页脚「下载管家」前加入透明无底色的线条标识，随主题取蓝并保持 16px 图标与 20px 页脚高度。
- **验收发现的本机边界与守卫误放行已修正**：整条命令含 `http://127.0.0.1` 不再让同一命令里追加的远程下载、FTP、远程 shell、`git clone` 或 `pip install <URL>` 获得豁免；`scp`、带远程目标的 `rsync`、远程 Git/pip/uv install 取得明确的接管路径。本机判定统一接受 `localhost.`、`[::1]`、`0.0.0.0` 与 IPv4-mapped 回环地址，并补全 `http.request/get`、`require('http(s)')` 以及解构导入的 `net/tls` 守卫；代理地址即使是回环也不能替明文远程目标洗白，脚本注释不再被当作真实 URL。uv 机器接管不再携带本机 API 地址，子进程拦截报错不回显 URL 的账号或签名参数。IPv6 6to4 中内嵌的私网 IPv4 改为正确取 `2002:` 后的前两个 hextet 并拒绝解析。
- **本机 API 与日志检查被误拦截、提示张冠李戴**：旧策略把去掉 `http://127.0.0.1:17891` 后的命令文本继续做域名样式匹配，`[System.IO.File]::ReadAllText(...)`、`System.Text.Encoding.UTF8` 等正常 .NET 类型或引号里的示例域名会被当成远程下载信号，纯本机命令仍落入命令行联网规则。现在纯 loopback 命令只保留真正的绕过检查（直接调用 GHD、uv 自下载等仍拦截），本机 API 与日志读取正常放行；对仍被拦截的命令，按真实原因区分直链抓取、旧下载工具、GHD 绕过、uv 工具链下载、编码混淆与一般命令行联网，不再把正常本机查询误报成“文件直链”或要求把它交给下载管家。远程下载接管边界不变，可见报错不回显原始链接。
- **任务条每次重新加载没有稳定从最小化开始**：展开状态以前写入 `localStorage` 并在挂载时读回，重新打开或刷新页面后还保留上次展开的完整面板。现在每个新挂载固定从最小化单行开始，不再读写任何浏览器存储；展开只保留在当前这次页面生命周期内，刷新或重新进入后自动收起。

### Tests
- 新增 `tests/guard-raw-text.test.mjs`（5 项）：覆盖两个 Raw 域的文档/源码/配置放行、归档/可执行文件/模型/媒体/图片/字体/数据库/未知后缀拦截、文本直链上的肯定与否定查询值、`.ts` 与普通/显式下载 URL 分类，以及宿主 `fetch` 的文本透传与二进制接管。
- `tests/ui-task-interaction.test.mjs`、`tests/ui-refinement.test.mjs`、`tests/ui-confirm-dialog.test.mjs` 与 `tests/ui-feedback-layout.test.mjs` 覆盖行点击与焦点、空进度轨、圆环粗细和动画、紧凑单次确认模型、取消/清理单击执行、关闭证书校验改用主题弹窗，以及取消入口的焦点返回与同步重复点击锁。反馈布局测试已同步新的透明纯线稿清理按钮。
- `tests/ui-density-20261220.test.mjs`（6 项）约束 ResizeObserver/rAF 宽度跟随、20px 表头/行/操作/页脚节奏与 24px 搜索筛选行、16px 状态胶囊、方角进度条与无边框「更多」、顶栏计数去边框去底色、清理按钮始终无框无底色纯线稿，以及页脚透明线稿标识。
- 新增 `tests/guard-local-api.test.mjs`（3 项）：验证带 `[System.IO.File]`、`System.Text.Encoding.UTF8` 与引号域名的 loopback 状态/日志命令被识别为本机读取；远程 HTTP 客户端仍被拦截且可见报错准确、不回显 URL，机器可读交接保留原 URL；本机调用夹带远程请求、代理下载或 GHD 绕过时仍被拦截。
- 新增 `tests/ui-startup-minimized.test.mjs`（2 项）：约束任务条初始状态固定为收起，展开/收起不读写 `localStorage`、`sessionStorage` 或旧持久化键，只有显式点击标题路径才能展开。
- 新增 `tests/acceptance-20261220.test.mjs`（8 项）：覆盖混合本机/远程命令绕过、IPv6 回环与映射地址、uv 接管脱敏、6to4 私网拒绝与公网不误杀、远程获取识别、子进程 preload 的本机放行、错误脱敏与注释/代理/追加远程命令拦截。
- 全量 Node 回归 **196 项：195 通过、1 项环境性跳过、0 失败**。

## 0.3.5 — 2026-12-19

### Fixed
- **后台下载完成通知变成对话里的「排队消息」**：`steward_download` 之前默认订阅完成/失败/换源事件，并调用 `agent.followup()`；即使 source 合法，`followup()` 在 Agent 正在执行时仍会写入 durable next-turn 队列，导致每完成一个文件就多一条「[下载管家] 下载已完成…请继续后续步骤」排队消息。现在默认不订阅、不向对话投递任何通知；只有调用方显式传 `wake:true` 才订阅。`AgentWakeup` 投递前检查 `agent.status === 'idle'`，忙碌、维护中或状态未知时直接丢弃并计入 `suppressed`，绝不排队；终态仍会清理监听，`steward_tasks` 查询与一次性 `wait` 不受影响。
- 回归测试更新：默认提交不注册 watcher；显式 `wake:true` 才注册；活跃/未知状态 Agent 收不到 followup 且不增加 delivered；原有 V2–V5 的 source 构造仍保留给显式唤醒。
- **展开任务列表右侧滚动槽底色未铺满**：槽位由固定的 `scrollbar-gutter:stable` 预留，原先表头、「更多」和悬停行只画内容盒。现在用 `ResizeObserver` 实测 `offsetWidth - clientWidth`，以透明右边框加等量负外边距把表头、每一行和「更多」的真实盒子延伸到槽位右缘，底色和悬停高亮由元素自身铺满，不改变内容列宽，也不拦截滚动条操作。
- **复制/打开成功后重复的绿色提示条已移除**：复制链接、复制文件名和打开不再弹出底部绿色提示；复制失败仍保留错误提示。
- **取消下载改为连续两次确认**：点击「取消」后先确认是否停止该任务，再明确提示取消会删除已经写入的临时分片或尚未交付的文件且无法恢复；任一次选择取消都不发送取消请求、不删除文件，连续同意两次才真正中止并清理任务自己的未完成文件。

### Tests
- 全量 Node 回归 **163 项：162 通过、1 项环境性跳过、0 失败**；覆盖取消两次确认与定向清理、唤醒显式授权及忙碌时不排队、滚动槽延展、进度环与列宽布局等本次改动。

## 0.3.4 — 2026-12-18

### Fixed
- **下载完成后唤醒 Agent 导致 DSH 报「本轮运行失败」**：`lib/agent-wakeup.js` 的 `AgentWakeup` 把唤醒消息的 `source` 固定成退役的 `{ kind: 'plugin', plugin: 'dsh-dl-steward' }`，DSH 0.3.0 的 Session V4 明确拒绝该旧 wrapper，抛出 `SessionFormatError: format v4 message requires a producer-owned source kind`；下载本身已完成，坏的是完成/失败/换源通知的注入。现在按被唤醒 Agent 的 `session.header.version` 选择 source：V4 及未知版本使用 producer-owned `{ kind: 'plugin:dsh-dl-steward' }`（与 DSH 的 V3→V4 迁移及 DrawAI 的写法一致），仅 pre-V4 会话保留历史 wrapper。队列、去重、唤醒时机和通知文本均未改动。
- 新增/更新 `tests/r1-native.test.mjs`：断言唤醒消息带 `steward-wake-` 前缀 id 与 `plugin:dsh-dl-steward` source；覆盖 V4/V5/未知版本 → producer-owned、V2/V3 → 旧 wrapper。

### Tests
- 全量 Node 回归 **158 项：157 通过、1 环境性跳过、0 失败**。另用 DSH 0.3.0 生产包内的 `assertV4RowAdmission` 实测：旧 wrapper 复现原报错，新 source 通过（验证脚本位于工作区 `_diag_31dd/verify-asar-validator.mjs`，不属于插件产物）。

### Changed
- **顶栏总体进度圆环**：无未结束任务时只显示默认灰色空环；有下载中、排队、连接、等待网络或暂停的任务时，显示按字节加权的总体完成百分比（数字紧邻圆环右侧，整数四舍五入；已完成、已失败与已取消任务不计入）。已知大小任务按已下载/总大小汇总；未知大小任务单独出现时按各自进度等权；与已知大小任务混合时按已知任务的平均大小折算权重。最终圆环 17px、描边加粗到 2.2，运行态蓝色、仅暂停态橙色，圆环旁同步显示百分比。
- **任务行宽屏列宽重排**：保持七列等宽网格对齐，压缩状态、进度、大小、速度、剩余时间、操作列固定宽度/权重，把释放的宽度让给文件名列，长文件名更不容易被截断。
- **「更多」操作区改为整行浅底色条**：无边框、无圆角，背景铺满任务列整宽；按钮高度由 22px 降到 18px，改由底色条上下各 4.5px 内边距撑起总高 27px，展开时整体行高不变且按钮垂直居中。

## 0.3.3 — 2026-12-18

### Fixed
- **插件更新在主包元数据阶段被失效代理拦死**：`pluginManager.installBundle` 接管原先用宿主全局 `fetch` 查询 npm 元数据，它会跟随已失效的本机代理（`127.0.0.1:17890 ECONNREFUSED`），在几十毫秒内抛 `TypeError: fetch failed`；pnpm 与下载管家都没真正开始工作，市场却把它显示成「拉取依赖网络临时失败」。现改为用独立 Node `http/https` 直连读取元数据，设覆盖响应头与完整正文的绝对时限、64 MiB 上限，并在官方 npm registry 网络错误／超时／429／5xx 时自动回退到 npmmirror；私有 registry 不回退、不泄露包名。实际 tarball 仍交 Steward 下载与校验。
- 新增 `tests/plugin-metadata-fetch.test.mjs`：覆盖宿主 `fetch` 不可用时元数据仍可读取、主源 503 自动回退、官方 npm 解析附带 npmmirror 回退地址、私有 registry 不带公共回退。

### Changed
- **设置页保存反馈**：底部保存条改为真实三态（未修改 / 有未保存更改 / 已保存），有改动时显示强调点与“有未保存的更改”，保存成功短暂显示“已保存，新任务将使用此配置”；「保存设置」按是否有未保存改动启用，「恢复默认」在已与默认值一致时禁用。
- **表单就地校验**：默认下载目录、允许保存的根目录、并发/连接/重试/超时范围、限速格式与镜像地址在对应字段下就近提示；错误字段标红并设置 `aria-invalid` / `aria-describedby`，保存时滚动聚焦到第一个错误字段。数字步进按钮到达上下限时置灰禁用。
- **顶部进度条按任务等分显示**：任务中心顶栏的 6px 轨道改为逐个呈现未完成且仍值得跟踪的任务——下载中、排队中、连接中、等待网络、已暂停和失败均在列，按 `createdAt` 从早到晚排列（同时间保持原顺序），每段等宽并显示该任务自己的进度与状态色（运行蓝、暂停橙、失败红）；已完成、已取消、已跳过不占段，任务完成后的下一次刷新自动移除该段，无段时回到空轨。顶栏仍保留 14px 状态环、进行中/已完成/失败数量胶囊与清理/折叠入口；每段有独立 `role="progressbar"`、`aria-valuenow` 与「文件名 · 状态 百分比」标签，外层用 `role="group"` 汇总全部段，筛选页签同时显示各状态数量。
- **任务操作分层**：行内只保留「更多」入口（展开后显示「收起」），全部操作集中到展开卡片：暂停／继续（进行中或已暂停时可用，暂停为蓝色强调、继续为主按钮）、换源（进行中/失败可用，已完成或已取消时禁用）、取消（终态禁用并置灰）、打开（仅已完成且已落盘）、文件夹、复制链接、复制文件名、移除记录（靠右排列）；「打开文件」改名「打开」，「打开所在文件夹」改名「文件夹」。取消直接中止任务并删除已落盘的下载文件及分片（保留非本任务写入的既有文件）。行内诊断正文、失败建议文本与「复制脱敏诊断」入口全部移除。
- **任务行拆分大小、速度、剩余时间三列**：常规桌面停靠宽度（约 676px，容器大于 660px）使用「状态 / 文件 / 进度 / 大小 / 速度 / 剩余时间 / 操作」七列，表头与数据逐列居中同位；大小只显示已下载量/总量，速度为下载中的蓝色读数，剩余时间为独立一列，暂停、排队、失败等非下载状态显示 `—` 而不是残留速度或旧预计时间，取消与终态行同样不显示速度。只有更窄（容器 ≤ 660px）时才退回图标、文件名、大小/速度双行压缩布局。
- **网络与镜像交互**：HuggingFace 改为「使用镜像 / 直连官方」分段选择，地址框只在镜像模式显示；GitHub 镜像列表补充“越靠前越优先”；关闭 HTTPS 证书校验前必须二次确认，关闭后持续显示橙色风险警示。
- **页签、策略卡片与遥测条收尾**：激活页签改为主题主色实底白字并保留轻投影；窄屏导航与内容统一 14px 水平留白并隐藏内容滚动条占位，两个策略卡片合计外边界与下方详情卡片精确一致（均为 14–658px）。遥测条移除前置活动数字与百分比文字，保留 `progressbar` 的 `aria-valuenow` 无障碍语义；填充条改用蓝／绿／橙／红的半透明状态边框色（与数量标签同一浅色背景体系），不再使用高饱和实色。
- **任务表头与数据列居中对齐**：宽屏表头移入与任务行共用的滚动容器，二者共享扣除滚动条后的同一内容宽度、10px 内边距、10px 列间距与同一套七列轨道；「状态」「文件」「进度」「大小」「速度」「剩余时间」「操作」的标题中心与下方数据逐列精确对齐。表头改为吸顶并使用不透明的主题底色，滚动任务时不会被下方行文字透出；宽屏滚动区高度保留原表头加列表的 169px，窄屏隐藏表头时仍为 145px。
- **「更多」操作条更轻更紧凑**：移除展开操作区的卡片边框、底色、内边距与圆角，按钮高度从 26px 降到 22px，整体保持一行紧凑排列，不再增加任务行视觉高度。
- **搜索框聚焦改为单层细边**：移除聚焦时额外叠加的 `box-shadow` 光环和 `outline`，只保留 1px 淡色细边框（深色 `rgba(131,181,255,.68)`、浅色 `rgba(37,99,235,.62)`）；筛选按钮保留原有 `:focus-visible` 轮廓。
- **更新按钮与下载策略卡片**：检测更新完成后，「已是最新版本」直接显示在加宽至 112px 的按钮内并置为不可点击（`is-current` 成功态保留清晰对比度），不再在按钮下方另占一行；有新版本、安装中、错误等状态仍沿用原有更新流程。左侧「下载策略」改为两张各自独立的卡片（移动端左右并排、桌面端纵向排列），每张卡片只承载一个开关，卡片之间保留 8px 间距，不再合并在同一张卡片里。
- **策略说明、页脚与可访问性**：为自动提速与自动选线补充精确的悬停说明；「更多选项」折叠时摘要显示非默认的限速 / 同名策略 / 修改时间设置；页脚保留「加星标」链接且悬停不出现下划线，GitHub 仅保留图标作为可访问链接；极窄宽度下页脚状态文案占一行、两个操作按钮在下一行各占一半宽度；窄屏仍由内容区内部滚动，页脚始终位于底行而不随溢出内容浮到中部。窄屏导航压缩成约 100px 高的三行紧凑区（品牌与更新入口同行、三页签横向铺开），品牌使用真实应用图标，把主要高度留给设置内容。任务展开按钮补充 `aria-expanded` / `aria-controls`、Esc 收起并恢复焦点，任务进度补充 `progressbar` 语义。

### Tests
- 新增并更新 `tests/ui-refinement.test.mjs`、`tests/client-utils.test.mjs` 与 `tests/cancel-cleanup.test.mjs`：覆盖顶部多任务筛选/时间排序/不修改输入、每段等分与状态色、下载状态读数拆分与空值 `—`、七列表头与数据同位、660px 以下紧凑回退、无边框紧凑「更多」操作区、保存三态、就地校验、展开卡片操作顺序、取消即删文件（含已落盘竞态）、窄屏紧凑导航、任务表头共用滚动容器与吸顶不透明底、搜索框单层细边与可访问性契约；全量 **155 项测试：154 通过、0 失败、1 环境性跳过**。

## 0.3.2 — 2026-12-18

### Fixed
- **插件安装耗时异常（约 9–10 分钟）**：pnpm 安装前校验 lockfile 时，内部 registry bridge 代理 `billion-context` 等大体积 metadata 会被上游慢速滴流长期占住；旧实现只有 30 秒空闲超时且必须缓冲完整个 JSON 才回包，pnpm 的请求超时重试叠加后拖成近十分钟。现为每个 metadata 请求设置独立绝对总时限（默认 12 秒，覆盖响应头与完整正文），到点立即中止上游并返回 504；从官方 npm registry 请求超时、网络错误、429 或 5xx 时自动回退到 npmmirror 仅获取公开 metadata，并在 60 秒冷却窗口内优先走回退源，不再让每个包重复等待。客户端断开时同步销毁上游请求；回退请求绝不携带 `Authorization`，私有 registry 不启用公共镜像回退；实际 tarball 仍经 Steward 下载并沿用原始 integrity 校验。
- 新增 `tests/registry-bridge-hardening.test.mjs`：覆盖慢速滴流触发绝对超时并快速回退、回退不泄漏认证头、回退 metadata 的 tarball 仍重写为 Steward 本地地址、冷却期内不重复撞慢源、无回退源时 504 快速失败、健康主源不触碰回退源。

### Tests
- 全量 **133 项测试通过**。

## 0.3.1 — 2026-12-18

### Added
- **应用内一键安装更新**：更新检查发现新版本后，底部按钮由「检测更新」切换为高亮的「安装新版本」。点击后宿主重新查询受信任的 npm 更新源，只接受合法的 semver 并构造固定的 `dsh-dl-steward@<latest>` 安装请求，经 `pluginManager.installBundle` 安装；服务端串行防重入，UI 展示安装中/失败/完成状态，完成后自动刷新到新版本。
- **给作者加星标入口**：设置页页脚 GitHub 图标左侧新增「给作者加⭐」链接，直接打开项目仓库。

### Tests
- 新增 `tests/self-update.test.mjs`，覆盖服务状态转换、固定安装 spec、双击防重入、非法/过期版本拒绝、失败重试及宿主/前端契约；全量 **130 项测试通过**。

## 0.3.0 — 2026-12-18

### Added
- **R2 状态 schema v3 与无损迁移**：新增纯函数状态迁移层，旧 v1/v2 任务文件加载时保留已收字节、分片、校验与来源字段，并原子写回 v3；未知未来版本或损坏状态不会被猜测覆盖。
- **统一领域事件总线**：任务快照统一发布为 `task.updated/completed/failed/waiting_network/source.degraded`，Agent 唤醒与审计账本都从同一总线消费，新增 `steward_tasks({action:"events"})` 读取最近事件。
- **孤儿分片保留策略**：新增 `orphan_policy` / `orphanPolicy()`，按保留天数生成 dry-run 清理计划；必须同时传 `dryRun:false` 与 `confirm:true` 才会删除，且只清理未被任何任务引用的旧 `.steward.part`。

### Changed
- **R3 温和拆模块**：将 24 个纯 URL／文件名／响应头／限速解析工具提取到 `lib/protocol-utils.js`，`lib/downloader.js` 保留同名导出（同一函数引用），引擎方法与对外 API 不变；新增 `tests/r3-compat.test.mjs` 锁定兼容性。

### Tests
- 新增 `tests/r2-resilience.test.mjs` 与 `tests/r3-compat.test.mjs`；全量 **125 项测试通过**。

## 0.2.0 — 2026-12-18

### Added
- **Agent 原生唤醒（R1.1）**：`steward_download` 在调用方允许时会携带 `exec.agent` 订阅任务状态；同一任务只在 `completed` / `failed` / 需要换源的 `waiting_network` 时唤醒一次，已唤醒终态清理，`wait:true` 不重复订阅，`wake:false` 可退出。`steward_tasks({action:"summary"})` 提供一行全局进度摘要。
- **可解释提速回执（R1.2）**：任务诊断新增逐轮 `speedProbeHistory` 与 `speedReceipt`，`steward_tasks get` 直接输出基线、稳定性样本、每轮连接变化、实测增益对比要求、通过/失败、停止原因、尾段有界对冲与接管次数、429 冷却以及完整性回执。
- **环境体检与有界线路探测（R1.2）**：新增只读 `doctor`（代理变量名、TLS、默认目录/授权根可写性、磁盘余量、主机画像，不联网）与 `probe`（按真实规划顺序对官方/镜像候选读取有界前缀，报告 HTTP 状态、Range、速度与推荐线路，不创建任务、不写磁盘、不更新画像）。
- **append-only 本地审计账本（R1.3）**：新增 `lib/audit-ledger.js`，订阅任务事件记录创建/状态迁移/终态与校验回执，不记录 URL、请求头或凭据；支持按阈值轮转和 `steward_tasks({action:"audit"})` 查询/过滤。
- **文档**：新增 `docs/roadmap-2026-12-18.md` 中长期路线与 `docs/audit-ledger.jsonl` 事件样例。

### Changed
- 版本、页面版本徽章、包元数据与安装说明升至 `0.2.0`；继续沿用 0.1.x 的持久化状态格式与公开 SDK，无破坏性迁移。

## 0.1.1 — 2026-12-18

### Fixed
- **「检测更新」在 GitHub API 不可达时误报网络错误**：更新检查改为优先读取可达的 npm 官方 registry `latest` 版本（一个固定来源、只读 GET）；当 npm 未收录或暂时不可用时再回退到固定仓库的 GitHub Releases/Tag API。遇到 TLS、DNS 或代理导致 `api.github.com` 不可达时，不再阻断更新检查；全部来源失败才显示「无法连接 GitHub 或 npm 检查更新」。新增 npm 正常/回退 GitHub 两条回归用例。

## 0.1.0 — 2026-12-17

### Added
- **正式发布**：版本保持 `0.1.0`，GitHub 公开仓库与 [v0.1.0 Release](https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.1.0)、npm 包 `dsh-dl-steward@0.1.0` 同步发布；中英双语 README 与安装说明同步更新，不再标注“发布前预览”。
- **双语项目文档与发布分层**：重写精简中文 `README.md` 并新增完整英文 [README.en.md](README.en.md)，两版均包含四枚发布徽章、图标与 4 张真实界面截图（任务条、常规设置、网络与镜像、联动与接管）。`package.json#files` 仅发布运行文件、运行资源、双语 README、CHANGELOG、LICENSE 与 `docs/screenshots/`；本地验收日志/截图、旧开发报告、`design/` 草稿、生成的 `benchmarks/results/` 均移至仓库外本地开发档案并加入 `.gitignore`，避免与线上运行内容混淆。
- **设置页版本与更新检查**：左侧栏底部显示当前插件版本、GitHub 仓库链接（`https://github.com/mymofo/dsh-dl-steward`）和「检测更新」按钮。宿主通过 `GET /dl-steward/update-check` 用固定仓库地址读取 GitHub 最新 Release（无 Release 时回退 Tag），只做只读版本比较，不接受渲染层传入的任意 URL。项目尚未上传 / 尚无 Release 或 Tag 时显示「暂未发现已发布版本」；发现新版本显示版本号与发布页链接；失败时显示明确错误。新增 `lib/update-check.js` 与 `tests/theme-update.test.mjs`。
- **设置页紧凑重构**：设置页改为独立的 204px 分组侧栏 + 主区三行网格（标题/滚动内容/贴底操作栏），常规页在一屏内收纳手动下载、保存位置、下载性能与更多选项。速度预设卡片化、四列数字字段、自动提速开关、`<details>` 折叠的限速/同名策略/修改时间保留全部真实能力；空状态与按钮禁用、保存/恢复默认、错误反馈和切换页签回到顶部均保留。使用统一的钴蓝主按钮、13px 卡片圆角、34px 控件、更少字号层级和 11px 起的辅助文字，明暗两套 tokens 同步重做，桌面分栏 912px 与窄视口均可滚动且操作栏始终贴底。按反馈移除「工作方式与边界」卡片与左下角「下载引擎运行中」状态卡；手动下载输入框继续增高到四行（约 96px）并占满卡片宽度，「开始下载」按钮收紧到 34px 高并移到输入框下方左侧、与输入框左边缘对齐，按钮内下载图标放大到 18px，侧栏品牌图标放大到 40px／内联 22px，把更多纵向空间留给输入与核心配置。进一步去掉页头顶部小标题与说明副文案、网络页「传输与提速诊断」卡片和镜像页冗长解释；品牌图标放大到 48px（内联 26px），「开始下载」与说明合并到同一行；自动提速提升到下载性能卡顶部并用强调底色突出；GitHub Release 备用线路卡片排到 HuggingFace 镜像之前；四个数字字段框内新增减／加调节按钮。随后把「自动提速」和「自动选线」两个开关移入左侧「下载策略」卡片并紧接菜单下方，分别为其增加闪电与 GitHub 官方标志图标；删除自动提速的长解释，把「自动选择最快线路」精简为「自动选线」（辅助技术标签仍为「GitHub 自动选线」），常规页与网络页不再重复放置。任务表格进一步调优：表头五列全部居中，状态列（圆点/状态图标与文字）移至最左侧且窄屏保留图标在最前；传输诊断行缩小为 10px 字号、14px 行高与 2px/6px 内边距。任务行内状态徽标、文件名、进度百分比、大小/速度、来源与校验详情及操作按钮均在各列居中；筛选无匹配时的空状态改为与单行任务相同的 29px 高并垂直居中。
- **测试套件稳定性加固**：新增 `tests/helpers/safe-listen.mjs` 的 `listenSafe(server, host='127.0.0.1')`，把所有 14 个使用本地 HTTP 服务的测试文件共 16 处监听调用从系统临时端口 `listen(0)` 统一改为 `20000–29999` 的安全随机端口（避开 WHATWG fetch bad-port 黑名单并仅对端口冲突重试）。自动提速 8→12→20→36→64 集成测试改用 64 MiB 测试负载与 32 KiB/100 ms 受控节拍、30 秒等待上限，确保能完整观察四轮真实提速后再完成，不断言降级；新增 `tests/safe-listen.test.mjs`。全量 **99/99 通过**，并连续两轮串行全量各 99/99 通过，自动提速用例额外连续 3 次独立通过。
- **公开插件下载 SDK**：宿主注册 `stewardDownloadSdk` Cordis 服务，并从 `dsh-dl-steward/sdk` 导出 `createStewardSdk` / `StewardSdk` / `StewardSdkError`。支持 `submit`、`download`（进度回调、AbortSignal 取消、超时）、`bind(caller)` 调用方署名、`get/list/pause/resume/cancel/remove/watch`；所有请求复用目录授权、SHA-256、防 SSRF、主机限额、任务中心与脱敏诊断，来源记为 `plugin_sdk`。
- **强校验跨源并行分片**：`steward_download` 与公开 SDK 新增 `parallelSources: true`，仅在同时提供调用方 `sha256` 和非空 `alternateUrls` 时启用。初始 Range 分片轮询分配给主源与备用源，最终整文件必须通过 SHA-256 才交付；备用源返回 200、大小或偏移不符、网络失败时该分片保留已有字节并自动退回主源，不因一个坏镜像拖垮任务。跨源请求不携带主源的 ETag/If-Range 验证器，也不会发送自定义敏感头。
- **签名下载 URL 自动刷新**：HuggingFace `/resolve/` 重定向到限时 CDN 后，分段/续传请求若收到 401、403 或 410，在同一请求内保留原 Range / If-Range 等头从公开入口透明重解析；每任务有界预算并写入诊断，根地址拒绝访问不会被误判为签名过期。
- **任务中心 2.0 基础能力**：任务面板新增文件/状态/来源搜索与状态筛选，任务行直接显示调用来源；更多面板展示尾段对冲、签名刷新与稳定性门控诊断，并支持复制脱敏任务诊断 JSON。
- **浅色主题 / 高 DPI / 可访问性完善**：设置页按宿主实际明暗主题切换显式高对比语义色板，浅色下主按钮、聚焦圈、状态徽章与提示条改用更深的蓝绿红并提高文字对比；补充 `:focus-visible` 键盘焦点、`prefers-reduced-motion` 减少动效、1120px/760px 窄视口断点与抗锯齿文字渲染，适配 125%–150% 桌面缩放后的逻辑宽度。紧凑任务条原有的深/浅两套语义令牌与减少动效规则继续保留。
- **离线基准夹具**：`benchmarks/download-benchmark.mjs` 使用本地 Range 限速服务器比较单流、固定 8 连接、自适应 8→64，输出中位/P95 耗时、吞吐、请求数与峰值连接至 `benchmarks/results/latest.json`，无需外网或第三方依赖。8 MiB×3 次基线结果：单流中位 12.25 秒（约 0.65 MiB/s，受本机定时器节拍影响），固定 8 连接 1.62 秒（4.94 MiB/s），自适应 1.54 秒（5.21 MiB/s、峰值 16 连接）。
- **下载控制面（主机画像与稳定性门控）**：每个主机跨任务、跨重启记忆 Range 能力、已验证连接数、自适应连接预算、429 计数、最近成功吞吐与冷却截止时间。连续 429 会收缩预算并协同冷却；自动提速每轮用 5 个采样窗口检查离散度，抖动超过阈值时只观察不扩容。`_sourceHealth` 的瞬时结果会回写到持久画像，续传优先按已验证的主机连接数起步。
- **尾段有界对冲**：空闲连接接管和续传 fan-out 之外，对低活跃的 ≤8 MiB 慢尾段发起有限次数的投机 Range 请求（最多 2 次、单次响应体上限 32 MiB）。投机响应先完整落在内存并校验状态码、Content-Range、总长度和本分片完整性，只有更快且完整才持锁原子切换并替换 `.steward.part`；旧慢流随后退休，绝不并发写同一分片，失败或超时自动放弃并回报诊断。
- **热重载安全交接**：`dispose` 停止接受新写入，把运行中任务的已完成偏移、分片表、连接/主机画像与检查点原子落盘后退出。重新启用时继承磁盘进度的任务会自动恢复，不再停在暂停状态或从头重下。
- **Provider 自动完整性校验**：新增 npm `dist.integrity`（SRI 多摘要、优先 SHA-512；npmmirror 任务使用同源版本元数据）、PyPI 项目文件 `digests.sha256` 与 HuggingFace LFS `lfs.oid`（仅 64 位十六进制 LFS 摘要，绝不采用 git blob id）的自动核验；Web 与设置页可展示摘要来源和校验状态，成功后写入 `completionProof.integrity`，失败不发布文件。与调用方 SHA-256 冲突时拒绝，不能把弱哈希当强校验。
- **新版“有序交付”软件图标**：以靛蓝到亮蓝的渐变圆角底板、三张叠放的任务卡与最前方冰白卡上的深色下载箭头组成标识。层叠任务卡表达下载队列与统一调度，前景箭头表达清晰交付，不再使用拟人卡通或盾牌安全意象。提供 SVG 矢量主稿、1024／512／180／64／32 PNG 与 512 WebP，README、包入口以及插件侧边栏和设置页的内联品牌标识同步启用新版图形。
- **自动提速与尾段再平衡**：结合 GHD 4.6.6 的分片再分配策略与实测对照升级下载引擎。默认初始连接由 4 调至 8，最多 64；5 秒基线后按实测净增益逐轮扩容，未达标冷却重试。新完成的连接会拆分并接管剩余最多的活跃慢分片；暂停后继续时重新均分未完大分片以恢复配置并发，避免最后一条慢连接拖尾。真实 Qwen2.5-0.5B GGUF 续传测试最高达到约 8.6 MB/s／活跃 60 连接，同源 GHD 31 线程对照约 3.24 MB/s；Qwen2.5-1.5B Q4_K_M（940 MB）完整下载并达到 64 活跃连接，下载后段观测约 5.7 MB/s。以上为真实网络观测，非严格受控带宽基准。
- **跨插件下载接管扩展**：新增与 GHD 兼容的进程内下载 broker（`Symbol.for('dsh.ghd-download-broker.v1')`）。DrawAI 等通过 `ghdDownload(request)` 获取外部工具的插件，无需修改自身代码，下载会进入下载管家的任务队列、限速与进度事件；支持取消、超时、中断和失败清理，且任务失败或取消时不会误删调用方已有的目标文件。已验证真实的已安装 DrawAI `ghdDownload` 消费者。
- **宿主全局 `fetch` 直链下载接管**：仅接管外网、GET、无请求体、非 Range 的直接下载地址，下载完成后返回由本地文件流构造的标准 `Response`；API/JSON、POST/PUT/PATCH 上传、回环地址与非直链仍走原生 `fetch`。支持 `AbortSignal` 取消与优雅卸载恢复。
- **设置页 GHD 联动状态**：实时检测 `dsh-ghd-freedownload` 是否安装及是否启用。检测到已安装时「启动时自动停用 GHD 下载插件」默认开启；未检测到安装时开关固定关闭并置灰，不再显示无效的开启状态；提示文案说明检测结果、启用状态及关闭后的共存方式和生效时机。
- **任务来源审计标注**：任务新增持久化 `origin: {kind, label}`，自动区分对话工具、设置页手动粘贴、宿主 fetch 直链、DSH Desktop 保存、DrawAI/插件 ghdDownload 代理、DSH 插件管理器等入口；工具列表与任务快照可读，跨重启保留。
- **脱敏诊断包**：`steward_tasks({action:"diagnostics"})` 可导出 JSON，含运行环境、插件版本、任务摘要、诊断、主机画像与校验回执；递归移除 URL 查询参数、用户信息、Authorization/Cookie/token 类字段、请求头及本地绝对路径。
- **孤儿分片治理**：`steward_tasks({action:"orphans"})` 在授权下载根内识别未被任务引用的 `.steward.part`，跳过符号链接、普通文件和任何任务仍登记的续传分片；`cleanup_orphans` 默认只清理闲置满 24 小时者（`minAgeMs` 可调），并回报释放空间与剩余数量。

### Fixed
- **切换外观后设置页未及时同步主题**：设置页与任务条改为通过宿主 `theme/change` 事件实时更新主题状态，并保留 DOM 属性与 `prefers-color-scheme` 监听作为回退。在宿主外观由深色切到浅色时无需刷新，插件页面立即切换为浅色高对比语义色；切回深色同样即时生效。
- **无害文本里的 “GHD” 被误判为下载命令**：将 `ghd` 从大小写不敏感的通用下载程序名单移出，仅由 `ghd add/probe` 显式规则拦截；因此读取/打印含 “GHD presence controls disableGhd” 的测试文件、PowerShell 日志不再触发下载接管警告，真实 `ghd add/probe`、带引号的 `& 'ghd' add ...` 及其它网络下载命令仍会被拦。
- **GHD 已安装但「启动时自动停用 GHD」未默认开启**：新增 `disableGhdExplicit` 选择标记并迁移旧设置文件；历史遗留的隐式 `disableGhd:false` 不再压制 GHD 安装时的默认开启（本轮重载后有效值为 `true`、GHD 被自动停用）。只有用户在 GHD 存在时明确关闭才持久化为 opt-out；GHD 缺失时前端与后端均不再把置灰开关的 `false` 写为显式选择。
- **设置页保存条与底边留缝**：页面改为纵向弹性布局并移除底部内边距，内容较短时由自动外边距把操作条推到底部，内容较长时保持 `position:sticky; bottom:0` 贴住滚动视口底边；窄视口断点同步保留零底部内边距。操作条改用独立的浅色 `#edf1f9` / 深色 `#1b2236` 背景 tokens，并增加顶部边框与上向投影，与白色/深色页面背景明确分层。
- **内联品牌图标在侧边栏中发黑成块**：侧边栏与设置页共用的 `StewardPanelIcon` 改为纯描边线稿，移除可见的 `currentColor` 填充，只保留叠卡轮廓与向下箭头线条，适配明暗主题与 16–20px 小尺寸展示。
- **纯上传命令被误判为下载**：`curl`/PowerShell 上传、带 `body` 的 `fetch` POST/PUT/PATCH 等只上传数据的命令不再被拦截；带输出文件参数或真实下载行为的混合命令仍会被守护层拦截，故意混淆的 `& 'ghd' add ...` 也仍会拦截。
- **GitHub Raw 直链无法进入镜像计划**：为 `raw.githubusercontent.com` 与 `raw.github.com` 的合法文件直链生成镜像前缀、官方回退和自动选线；`blob` 网页与普通 API URL 不会被误当作下载计划。DNS 污染或代理劫持被拦截时，错误信息会明确提示可能原因和排查方向，而不是笼统归为内网地址。
- **守护层误拦合法脚本/命令行**：程序调用识别改为区分命令位置、shell 执行符与进程启动参数，并遮蔽 `node -e`、PowerShell、Python 中的正则字面量和普通字符串数据，不再把无害文本解析命令当成真实下载命令；实际网络程序调用、`child_process`/进程 runner 仍会被拦。
- **暂停/续传速度显示与限速瞬间超速**：暂停后立即把 `speed`/`eta` 清零，不再残留暂停前的速率与预计时间；限速改为先等待配额再写入和累加进度，单连接与多连接都生效，续传瞬间的观测速度不会超过设定限速。

### Tests
- 全量 Node 回归 **93 项：93 通过、0 失败、0 跳过**（在清除宿主 preload 相关环境变量后运行）：覆盖 GHD 安装检测与置灰、上传放行/下载拦截、真实 DrawAI broker、broker 取消/超时/旧文件保护、全局 `fetch` 接管与卸载、Raw 镜像与选线、守护层正则误报、限速与暂停速度、插件管理器与子进程/桌面桥接管。新增 `tests/auto-speed.test.mjs`（8→12→20→36→64 实测净增益、无收益冷却停止）、`tests/tail-rebalance.test.mjs`（慢尾段接管、续传重新拆分并发）、`tests/control-plane.test.mjs`（provider SRI/PyPI/HuggingFace LFS 采用、主机 429 缩容与冷却跨重启、热重载检查点自动续传、尾段投机请求只在完整返回后接管）、`tests/audit-governance.test.mjs`（来源标注与跨重启持久化、脱敏诊断包、孤儿分片边界与按闲置时长清理）、`tests/cross-plugin-download.test.mjs`（真实 DrawAI broker、全局 fetch、子进程守卫与桌面桥）、`tests/plugin-takeover-simulation.test.mjs`（模拟 npm 精确版本、latest、dist-tag、直接 tarball 与 scoped 包共 5 次插件安装，均由下载管家先下载并交给原安装器）、`tests/next-stage.test.mjs`（HuggingFace 签名 CDN 过期自动刷新、预算、分类器）、`tests/client-utils.test.mjs`（任务中心搜索/状态/来源筛选、脱敏任务诊断 JSON）、`tests/sdk.test.mjs`（公开 SDK 进度/校验/署名、错哈希拒绝与 AbortSignal 取消）、`tests/parallel-sources.test.mjs`（双源并行分片全文件强校验，无 SHA 不混源，坏备用源分片回退主源）与 `tests/ui-theme.test.mjs`（明暗主题语义色、高对比主按钮与 WCAG AA 对比度、键盘焦点、减少动效、响应式断点、保存条贴底、三行主布局、页签滚动重置与线稿内联图标）。

### 接管边界
- 目前已接入：AI 工具、DSH 子进程/终端服务、DSH 插件安装（主 tarball 与可解析 npm 传递依赖）、桌面保存桥、GHD 兼容 broker、宿主全局 `fetch` 直链 GET。
- 仍不能保证接管任意插件内建下载：直接 `import node:http(s)`、在模块加载时提前缓存原生 `fetch`、自带原生下载器、绕过 DSH `subprocess` 服务直接 `import node:child_process` 的插件代码可能绕过。进程内接管也不能替代操作系统级网络沙箱。

### Changed
- **项目更名与独立版本线**：项目正式更名为 **下载管家（dsh-dl-steward）**，作为新项目名下的首个版本，版本号重置为 `0.1.0`。包名、包元数据、插件入口、工具名 `steward_download` / `steward_tasks`、系统提示段、路由、任务与设置目录 `.dl-steward`、缓存目录、环境变量、错误码、界面品牌及项目文档标识统一迁移；GitHub 作者 `mymofo` 与 MIT 版权保留，旧版本历史记录保留如下。
- **软件图标焕新**：旧版 M 图标已替换为“有序交付”图标；界面截图暂沿用原项目资源，后续单独更新。

## 0.3.4 — 2026-12-17

### Added
- **软件图标与市场资料**：新增蓝紫渐变圆角底板上的纯白 M 图标（SVG 主资源，附 512 PNG、WebP 与 180 PNG），接入 `package.json` 的 `icon` 与 `./icon` 导出；README 增加英文简介并按 GitHub、npm 与插件市场首屏阅读重新组织。

### Fixed
- **插件管理器安装接管误报保存目录未授权**：宿主桥原先由 `pluginManager.installBundle` 提交到下载管家自有持久缓存 `~/.dsh/dl-steward/plugin-cache`，但该目录不在用户 `allowedRoots`（默认只有下载目录）内，被目录边界拒绝。现在仅由宿主桥通过 `DownloadManager.registerInternalRoot()` 注册其规范化内部缓存根，内部根不写入设置、不出现在下载工具/路由参数中，也不放宽普通 `submit()` 对其它目录的限制。修复 `[下载管家接管插件下载失败] 保存目录不在授权下载根目录内`。

### Tests
- 新增真实 HTTP + 默认仅授权 `Downloads` 的回归：插件管理器安装接管可写入自有缓存并将本地 tarball 交给原安装器；同级的其它目录与注册前的缓存目录仍被 `STEWARD_FOLDER_FORBIDDEN` 拒绝。全量 Node 回归 **45/45**。

## 0.3.3 — 2026-12-17

### Added
- **默认目录选择器**：设置页默认下载目录旁新增「选择文件夹」按钮；桌面端优先使用 DSH 原生目录选择器，失败/不可用时回退共享工作区选择器，并给出可读错误。选中目录会自动去重加入允许保存根目录，点击保存后持久化并立即生效。

### Fixed
- **清理、取消下载等操作误报 `STEWARD_CROSS_ORIGIN`**：DSH 桌面桥会校验 renderer 来源后移除 Origin 并添加私有 Host cookie；下载管家现在仅对缺少 Origin 且无请求元数据或 `same-origin`/`none` 的受信转发放行写请求，仍强制校验 CSRF token；显式外部 Origin、`null`、`same-site`/`cross-site` 或元数据冲突继续拒绝。覆盖清理、取消、暂停/继续、换源、保存设置和打开操作。
- **设置页底部保存条背景穿透**：将透明渐变替换为不透明主题背景并留出顶部过渡阴影，滚动时底层表单不再从按钮/状态文字后透出。

### Tests
- Node 全量回归增加桌面受信转发清理/取消集成测试、原生/工作区目录选择回退、授权根去重与真实 settings 校验；保留恶意跨站拒绝及 CSRF 强制。真实运行态收尾验收与清理记录保留在本地开发档案中，不随 npm 包或 GitHub 仓库发布。

## 0.3.2 — 2026-12-17

### Added
- **启动时自动选线**：GitHub Release 新任务在正式传输前，对配置的镜像及官方直链做有界的并发只读 Range 采样（默认每条最多 128 KiB、单条最多 2.5 秒）；按实测采样吞吐选择最快可用线路。采样会核验状态码、真实 Range 响应、内容范围与长度，失败线路不会中选；平局优先支持 Range、首字节更快、原配置顺序。全过程不携带调用方凭据或自定义请求头，采样上限也约束不支持 Range 的响应，最终仍由真实传输与完整性校验负责。
- **手动选线可关闭、自定义镜像参与实测**：设置页新增「自动选择最快线路」开关；关闭后按用户列表 + 官方直链的既定顺序回退。自定义镜像与非官方主机参与同一选线，最快者成为主线路，其余保留为显式回退源。自动选线选择仅影响路线，不把采样速度宣称为正式下载速度或多连接验证。
- **可读选线诊断**：`steward_tasks get` 与设置面板/回执展示 `routeSelection` 的采样状态、选择原因、各候选的主机/角色/状态/耗时/首字节/吞吐/是否支持 Range；未选中的线路可解释失败原因。
- **版本可见**：任务栏页脚右侧显示当前插件版本号，窄屏仍保留版本。

### Fixed
- **终态提速诊断**：多连接任务在净增益观察窗口结束前完成、甚至尚未尝试拆分时，不再显示「当前非多连接」；终态统一收敛为未证实提速，活跃连接保持真实值，并补充快速完成场景的回归测试。真实 0.3.2 自动选线任务完成后已复核该回执。

### Tests
- 全量 Node 回归 **33 项通过**，新增覆盖最快可用线路自动中选与慢线回退保留、关闭自动选线保持配置顺序、自定义镜像持久化与规划、快速多连接完成的终态加速回执。真实 Edge 渲染检查 **42 个场景**：页脚版本显示、分段摘要、单行省略、无容器溢出均通过。未上传或发布。
- **真实运行态复测**：更新本地到 0.3.2 并重载后，以原 PowerShell Release 链接提交新任务 `steward-mxradbly-1-dc29`；6 条候选线路中自动选出 `gh-proxy.org`，真实 16 连接完成，115,465,936 B 的 SHA-256 与官方/GHD 样本一致，界面页脚显示 `v0.3.2`。对照记录保留在本地开发档案中，不随发布内容提供。

## 0.3.1 — 2026-12-17

### Added
- **GitHub Release 可完成性**：默认按 `gh-proxy.org → gh-proxy.com → cdn.gh-proxy.org → edgeone.gh-proxy.org → hk.gh-proxy.org → 官方直链` 的顺序尝试；仅在当前线路确实失败时切换，保留官方直链保底且绝不携带调用方自定义/敏感请求头访问镜像。设置页新增「GitHub Release 镜像前缀」，可自定义有序列表、恢复默认或关闭镜像；仅接受不带凭据的 HTTP(S) 前缀。公开 GitHub Release 资产大小与官方 SHA-256 独立从官方 API 获取，摘要校验不依赖镜像可信。
- **真实的线路与加速回执**：任务快照与 `steward_tasks get` 新增路线主机、真实 Range 探测结果、传输模式、活跃/峰值连接、自动提速启用/实际生效/验证状态、重试与停滞恢复次数、无进展健康状态。增连只有在真实 Range 206 下发生并达到证据门槛才可标为生效；单流回退、仅测试未证实、任务结束仍未证实都有明确措辞。客户端更多面板同步展示。
- **真实对照验收**：同一 PowerShell 7.7.1 GitHub Release（115,465,936 B），旧下载管家在官方线路回退单流、19 秒后仅约 0.44 MB；新下载管家自动走 gh-proxy.org，以真实 16 连接完成，26.000 秒（约 4.44 MB/s）。GHD 约 36 秒，但两次不是同时开跑，只作观测对照；两份文件 SHA-256 相同。对照记录保留在本地开发档案中，不随发布内容提供。

### Fixed
- **完成任务不再显示“提速验证中”**：任务完成/失败/取消时若仍未通过净增益验证，收敛为 `unconfirmed`，避免终态误导。
- **线路故障留痕**：请求层 ECONNREFUSED/EHOSTUNREACH 等失败也写入对应主机的 `sourceHealth`，镜像故障转移后可解释原因。新增不可达首镜像自动切到下一镜像并完成校验的回归测试。
- **收尾清理**：移除 `steward_tasks remove` 成功却称“当前没有任务”的旧回执；失败提示区分正在校验的不确定状态与确定不存在。

### Tests
- 全量 36 项通过，覆盖真实本地 HTTP Range、镜像故障转移、单流回退、自动增连证据、代理/SSRF 边界、文件完整性、并发状态、崩溃恢复、显式多源与 Agent 回执。未上传或发布。

## 0.3.0 — 2026-12-17

### Added
- **下载完整性证明**：任务完成后携带 `completionProof`，包含预期/实际长度、写入区间覆盖、SHA-256 校验结果与最终路径。拒绝短 206、提前 EOF 与不一致 Content-Range；未知长度的单流仍可完成，但明确标记 `sizeVerified=false`。
- **可恢复性与源治理**：持久化分片进度并在重启后只续传缺失区间；同源连接预算、来源失败熔断、429/503 `Retry-After` 感知退避、慢滴流分片独立中断与重试、自动提速连续证据门槛。
- **安全边界**：逐跳 DNS 校验与 SSRF 防护、跨域重定向剥离凭据、请求头允许列表、目录授权根、单写者锁、CSRF 与会话令牌校验、结构化错误码。
- **可观测诊断**：任务快照及 `steward_tasks get` 返回 `diagnostics`、`sourceHealth`、`nextRetryAt`、阶段与校验证明；磁盘满/只读目录映射到稳定错误码。
- **显式备用源与故障转移**：`steward_download` 新增 `alternateUrls`（仅单 URL，最多 8 个，去重且拒绝非 HTTP(S) 或带凭据链接）。主源遇到可归因于候选源的网络/HTTP 错误、范围/编码/长度不符或校验失败时按序切换；换源不泄漏跨域自定义头。无调用方 SHA-256 时丢弃旧分片；提供 SHA-256 时分片经授权复用，最终必须校验通过才发布。
- **幂等与恢复**：新增 `clientRequestId` 幂等提交；真实跨进程写锁及异常退出后陈旧锁恢复；暂停后立即继续、取消与其他迟到回调不能覆盖新一代任务状态。
- **回归套件**：新增 `tests/p0p1.test.mjs`，覆盖完整性、安全、并发、状态恢复、故障注入与显式备用源（含多连接分片跨源续传）；当前 29 项全部通过。

### Changed
- 直链 `web_fetch` 的策略拒绝改为结构化 `ToolGuardDenial`（简短中文原因与机器可读 code/info/handoff），不再把完整链接或内部长指令拼进主提示；在旧宿主中仍受其通用失败卡样式限制，自动成功转交需宿主协议支持。
- 允许写入目录改为显式 `allowedRoots` 白名单并规范化持久化；默认目录必须位于授权根内。
- 恢复 `steward_tasks` 注册：工具参数改用宿主接受的 `oneOf` 联合类型。
- 暂停状态的图标统一使用 `⏸`；任务中心、窄屏单行布局、顶部按进行中任务分段的进度摘要以及文件名栏进度底色保持可用。

## 0.2.9 — 2026-12-17

### Changed
- **任务中心重做**：底部任务栏改为紧凑表格，统一展示文件名、状态、进度、大小/速度与操作；固定各列宽度，让表头与各行内容对齐；进度底色只填充文件名一栏。窄屏任务行始终保持单行：状态收为图标徽标，大小/速度省略显示，行内按档位保留常用操作，其余收进「更多」。
- **头部摘要进度条**：顶部信息栏按进行中的任务分段显示各任务进度（最多 5 段，暂停为琥珀色、排队为灰色、传输为蓝色）；超过 5 个进行中任务时显示「另有 N 个任务」，折叠与展开状态均可见。
- **空白会话与异常状态**：没有任务时不再渲染压缩的空白条；本地服务异常时显示可读的错误提示。
- **任务列表滚动**：展开后宽屏同时显示 5 行、窄屏同时显示 5 行，超出后在列表内部纵向滚动，表头和底部说明保持固定。
- **清理提示**：去掉「点击清理 8」提示，保留有可清理记录时的清理按钮与数量。

### Fixed
- **样式隔离**：任务栏样式限定在自身容器内，避免影响设置页等宿主界面。
- **窄屏列对齐**：紧凑布局固定状态与操作列宽，不同状态、不同按钮数量的任务行中状态徽标和大小列保持纵向对齐，右侧按钮统一右对齐。

## Unreleased — 2026-12-17

### Fixed
- **`pnpm-lock.yaml` 被写入本地回环 tarball URL**：registry bridge 不再把 `dist.tarball` 改写为 `/t/<token>/...`，改为本地 registry 下的规范包路径；pnpm 识别为标准 registry tarball 后只记录 integrity，仍由下载管家下载并回传 tarball。主 tarball 下载方式不变，Git/URL 依赖和脚本内联网仍不由 bridge 接管；未显式开启 pnpm 的 `lockfileIncludeTarballUrl` 时不再产生回环 tarball 记录。

## 0.2.8 — 2026-12-16

### Changed
- **任务栏胶囊**：宽度改为跟随会话输入框卡片的 95%，与输入框间距收紧至约 5px；任务行保持单行紧凑布局。
- **换源请求**：移除二次确认要求，换源请求直接交给 AI 查找可用替代源并重新下载。

### Fixed
- **浅色主题对比度**：设置页「常规」等当前选中标签改用自适应文字色；成功/错误提示、徽标与链接计数在浅色和深色主题下均保持清晰可读。
- **Range 分片回退**：当并发 Range 分片请求收到 HTTP 200（服务器忽略 Range）时，自动停止拆分并回退单连接整文件下载，避免多个并发响应覆盖同一分片导致失败。

## 0.2.7-p5 — 2026-12-16

### Changed
- **任务栏紧凑布局**：任务行改为单行显示（文件名、状态、进度/速度/连接数、操作按钮同排），降低行高与按钮尺寸，移除独立 meta/error 行（错误信息内联显示）。
- **胶囊与输入框更紧凑**：胶囊下边距通过负外边距抵消容器间距，进一步贴近输入框；标题栏与底部说明同步压缩。
- 任务列表最大高度 300 → 220；版本同步更新为 `0.2.7-p5`。

## 0.2.6-p5 — 2026-12-16

### Added
- **左侧功能栏「下载管家」入口与独立设置页**：注册 `sidebar.panellist` + `main` 槽位，页面保留设计稿的常规 / 网络与镜像 / 联动与接管三组设置，支持手动粘贴多行链接并立即开始下载。
- **同源任务创建接口**：一次提交 1–32 个去重链接，返回创建的任务列表。

### Fixed
- **任务栏胶囊 UI**：修正为与输入框卡片同宽居中（最大 912px，间距 8px），修复此前铺满整个主面板导致的错位；任务行改为单行布局与固定操作列对齐。

## 0.2.5-p5 — 2026-12-16

### Fixed
- **Windows 下 GitHub HTTPS 证书校验失败**：Electron/Node 默认信任库不包含 Windows 系统 CA，现通过 `tls.getCACertificates('system')` 合并系统根证书到下载请求（包括 GitHub API 与重定向后的 release 下载），修复 `unable to verify the first certificate`。

## 0.2.4-p5 — 2026-12-16

### Fixed
- **断点续传偏移校验**：`_downloadSingle()` 对 HTTP 206 的 `Content-Range` 起点做严格校验——起点为 0 时重置并截断旧分片；起点与本地分片大小一致才续传；其他偏移直接报错，避免拼接触发损坏文件。
- **空文件 Range 探测回退**：`_downloadAttempt()` 在 1 字节 Range 探测收到 HTTP 416 时回退普通 GET，修复 0 字节文件多连接下载失败。
- **并发 overwrite 分片冲突**：`_reservePath()` 在目标已被其他任务占用时自动生成唯一文件名，禁止多个任务共享同一 `.steward.part`。
- **失败任务预留泄漏**：SHA-256 校验失败等无分片残留的最终失败会释放 `reserved` 记录，不再阻塞后续同名任务。
- **子进程 preload 绕过修复**：修正字符串 host、数字端口重载、空 host 误判为 loopback 等问题，并包装 `net.Socket.prototype.connect` / `tls.TLSSocket.prototype.connect`；新增对 `http.request('host')`、`net.connect(host,80)`、`tls.connect(443,host)`、`new net.Socket().connect(...)` 的拦截，同时放行 loopback 与命名管道。
- **设置文件原子写入**：`updateSettings()` 改为临时文件 + rename，避免进程中断留下半写 JSON。
- **插件版本号统一**：`/dl-steward/tasks` 的 `plugin.version` 读取 `package.json`，不再硬编码旧版本。
- **wait 未知任务立即返回**：`steward_download({ action:'wait', taskId })` 对不存在的 taskId 立即返回错误，不再等到超时。
- **客户端 openTask 超时**：`client.js` 的打开任务请求加入 AbortController 超时保护。

### Changed
- 版本更新为 `0.2.4-p5`；临时回归测试 **11/11 通过**，项目 12 个 JS/CJS/MJS 文件 `node --check` 全部通过。

## 0.2.3-p5 — 2026-12-16

### Added
- **单任务连接数提升到 64**（设置面板、工具参数、DownloadManager 校验与任务快照同步更新），并在设置页与设计稿中加入高并发风险提示。
- **自动提速（借鉴 GHD AI 优化速度）**：默认开启。连续 5 个稳定速度样本（1s 间隔，偏差 ≤15%）后开始探测；每轮拆分最慢活动分片、最多新增 4 个连接；探测窗口 5s，若总速度增幅不足连接数增幅的 0.8 倍则停止；最高 64 连接。限速任务、单连接任务和不可 Range 任务不启用。
- 新增 3 个下载器测试（线性带宽增益自动拆片、共享瓶颈一次即停、关闭自动提速保持固定分片），并扩充设置测试对 64 上限与 autoSpeedUp 的覆盖。

### Fixed
- **HuggingFace 单段模型路径镜像改写**：`parseHuggingFaceResolveUrl()` 识别条件由 `resolveAt >= 2` 放宽为 `resolveAt >= 1`，`https://huggingface.co/gpt2/resolve/...` 现在会正确改写为 `https://hf-mirror.com/gpt2/resolve/...`；标准 `owner/repo` 路径行为不变。

### Changed
- 版本更新为 `0.2.3-p5`；全量测试 **70/70 通过**。
- README、设计稿 `design/index.html`（连接数 1–64 提示与自动提速开关）同步更新；README 说明 GHD 高连接数差异与自动提速实现。

## 0.2.2-p5 — 2026-12-16

### Added
- **任务栏换源（借鉴 GHD）**：未完成任务行内显示「换源」，失败任务显示「失败 · 换源」、速度低于 200 KB/s 的慢速任务显示「太慢 · 换源」并高亮；点击构造【换源请求】并优先写入当前会话输入框自动发送，退化到宿主 `conversation.input` 会话服务，最终可复制提示词手动发送。
- **打开与复制**：已完成任务支持「打开」；「更多」面板支持打开文件、打开所在文件夹/下载文件夹、复制链接、复制文件名、移除记录。新增 `POST /dl-steward/open`（同源校验）及 `lib/open-target.js`，Windows 通过 `open.ps1` 打开文件/目录/定位。
- 新增测试 `test/open-target.test.mjs`、`test/switch-source.test.mjs`，扩充 `test/ui.test.mjs` 对 dock 槽位 `inject` 的断言。
- 设计稿 `design/index.html` 的任务行加入换源按钮与慢速高亮样式。

### Changed
- 版本更新为 `0.2.2-p5`；`package.json` 的 `files` 包含 `open.ps1`，`scripts.test` 纳入两个新测试文件；全量测试 **67/67 通过**。
- README、P5 报告同步更新。

### Known Limits
- 换源依赖当前会话输入框可写且处于 plain 状态；若输入框不可用则退化为复制提示词，由用户粘贴发送。
- 打开/定位接口只接受服务端记录的任务 ID，且要求同源；未完成任务不能打开文件本体（可打开目录）。

## 0.2.1-p5 — 2026-12-16

### Added
- **pnpm 传递依赖接管**（`lib/registry-bridge.js`）：插件管理器每次安装时启动 loopback 本地 npm registry，向原 `installBundle` 传入本地 registry URL；bridge 回源包元数据并把每个 `dist.tarball` 改写为一次性 token 的本地地址，pnpm 下载 tarball 时由下载管家 `DownloadManager` 下载并回传。支持多 registry（按 upstream 分别启动）和 custom registry path prefix。
- **GHD 设置项借鉴**：名称冲突策略 `conflictPolicy`（keepBoth / overwrite / skip）、保留服务器 `Last-Modified` 时间、HTTPS 证书校验；客户端加入速度预设、同名文件处理、保留修改时间、校验 HTTPS 证书。
- **防混淆绕过**（`lib/guard-common.cjs` + policy/preload）：只展开不执行地处理 PowerShell `EncodedCommand`、base64、字符串拼接、反引号/caret、`[char]` 链；PTC/shell 子进程 preload 会扫描命令中引用的 `.js/.py/.ps1/.sh/.bat/.cmd` 等脚本文件内容。
- 新增测试：`test/registry-bridge.test.mjs`；扩充 downloader（skip / preserveLastModified / verifySsl）、settings、policy（混淆编码）、preload（脚本文件与编码 spawn）、ui（新按钮名/字段）。

### Fixed
- `lib/preload.cjs` 的 `inspectScriptFiles` 原先把 `inspectTextBlock` 也包在 try/catch 中，导致拦截异常被吞掉；现在只捕获文件读取错误，拦截异常正常抛给调用方。
- `lib/guard-common.cjs` 的 PowerShell 编码参数正则改为捕获任意非空白 token，无法解码时 `decodePowerShellEncoded` 记为 invalid，policy 按 fail-closed 拦截。
- `lib/downloader.js` 保留修改时间在单流分支不生效的问题已修复。

### Changed
- 设置按钮名称由「下载管家设置」改为「下载设置」，面板分为「下载设置」与「网络与兼容」两组，宽度 410px。
- 版本更新为 `0.2.1-p5`；全量测试 **61/61 通过**。

### Known Limits
- 本地 registry bridge 只覆盖 pnpm 通过 registry 解析的依赖；Git/URL 传递依赖与直接执行 `pnpm add` 仍可能绕过。
- 没有系统级浏览器/全局代理接管（按项目定位不做）；原生程序/未知加密载荷仍可能绕过规则检测。

## 0.2.0-p5 — 2026-12-16

### Added
- **插件管理器安装接管**（`lib/plugin-manager-bridge.js`）：包装 `pluginManager.installBundle(spec, options)`，识别 GitHub 简写/仓库 URL、tarball 直链、npm 包名/精确版本/dist-tag，先由下载管家下载主 tarball（持久缓存 `~/.dsh/dl-steward/plugin-cache`），再把本地路径交给原 `installBundle` 完成安装；`updateBundle` 内部调用同一方法，主 tarball 同样接管；卸载时还原原方法。
- **设置面板**（`client.js` + `lib/settings.js`）：挂载在 `conversation.header.leading`（工作区顶部标题栏），支持默认下载目录、并发任务数、单任务连接数、失败重试次数、请求超时、默认限速、HuggingFace 镜像、自动停用 GHD；新增 `GET/POST /dl-steward/settings`（同源校验 + 持久化 + 立即应用到新任务）。
- **DSH Desktop file-save 接管**（`lib/desktop-takeover.js`）：包装 Electron `dsh-desktop:file-save` handler，远程 http(s) 保存改走下载管家，支持 saveAs 对话框，本地/blob/data 原样交给原 handler。
- **uv 运行时/工具链拦截**（`lib/policy.js`）：拦截 `uv python install`、`uv venv --python <版本/别名>`、`uv tool install/run`、`uvx`；允许 `uv pip install`、`uv sync` 与指向本地解释器的 `uv venv --python <绝对/相对路径>`。
- 新增 `test/settings.test.mjs`、`test/plugin-manager-bridge.test.mjs`、`test/desktop-takeover.test.mjs`，并扩充 `test/policy.test.mjs`、`test/preload.test.mjs`、`test/ui.test.mjs`。

### Fixed
- 修复 `lib/preload.cjs` 包管理器豁免误判：原逻辑因继承 `npm_execpath` 会把通过 `npm test`/`npm run` 启动的普通 Node 脚本也当包管理器放行；现只按真实入口脚本判断豁免。
- `plugin-manager-bridge` 正确读取 `pluginManager.registries()` 的对象结构（`registry`/`fallbackRegistries`/`resolved`）与安装选项里的 `registry`；修 scoped 包名 registry URL 编码与 tarball 文件名归一化。

### Changed
- 版本更新为 `0.2.0-p5`；全量测试 **53/53 通过**。
- README 增补 P5 调研结论、接管方式与边界、设置面板说明、与 GHD 1.6.6 对比表。

### Verified / Known Limits
- 单元测试覆盖桥接分类、GitHub/npm/tarball URL 解析、下载管家下载等待、原方法还原、registry 解析、Desktop IPC 包装/取消/还原、设置校验/持久化/同源路由、uv 拦截与 preload 入口判断。
- 插件传递依赖仍由 pnpm 直连；包管理器记录的依赖 spec 是本地持久缓存 tarball 路径；Git 协议、版本范围、GitLab/Bitbucket 暂不接管；DSH 升级改动 `installBundle` 接口时需回归。
## 0.1.0-p4 社区源补丁 — 2026-12-16

### Added
- HuggingFace `/resolve/` 链接默认镜像改写（`hfMirror` / `STEWARD_HF_MIRROR`，可关闭），并保留原始 `task.url`。
- ModelScope 下载兼容 HTTP 200 + `Content-Range` 的 Range 响应（探测回退与多分片下载）。
- `test/downloader.test.mjs` 新增 4 个社区源测试（HF 解析/改写、Manager 镜像映射、ModelScope 200+Content-Range 小文件/多分片）；全量测试 35/35。
- 完成社区源实机验收（记录保留在本地开发档案，不随仓库发布）。

### Fixed
- 修复 ModelScope 小文件 Range 探测只收到 1 byte 就被截断的问题；修复多分片把 200+Content-Range 当不支持 Range 的问题。

### Verified
- 实机 8 个社区源文件完成：HuggingFace config/tokenizer/GGUF、ModelScope config/tokenizer、Ollama manifest/blob、llama.cpp GitHub zip（SHA-256 校验通过）。
- DSH 插件管理器 npm/GitHub tarball 安装实测不产生下载管家任务（pnpm 直接下载）——记录为已知边界。

## 0.1.0-p4 — 2026-12-16

### Added
- GitHub Release 下载链接解析：通过 GitHub API 获取 release asset id 并跟随 302 到 release-assets 下载，修复部分网络下直连 `github.com` 超时。
- 下载任务中心 UI（`client.js`）：输入框上方进度药丸、展开任务列表、进度/大小显示、清理界面按钮、错误提示自动消失。
- P4 实机验收（记录保留本地）：4 个真实 GitHub 链接下载成功并完成文件完整性/可执行性校验。
- `test/downloader.test.mjs` 新增 GitHub URL 解析与 mock API 解析下载用例；新增 `test/ui.test.mjs`。

### Changed
- 版本更新为 `0.1.0-p4`；全量测试 31/31 通过。
- 验收后已移除临时诊断路由并恢复 profile 与环境。

## 0.1.0-p3 — 2026-12-16

### Added
- P1 下载引擎（`lib/downloader.js`）：大文件 Range 探测与多连接分片下载（1–16 连接，默认 4；不支持 Range 自动回退单流）、分片持久化续传。
- 下载完成后 SHA-256 校验（`sha256` 参数，支持可选 `sha256:` 前缀）；不匹配时删除临时文件并报错/重试。
- 每任务整任务限速（`speedLimit`，字节/秒或 `2MB/s` 等写法，多连接共享限速配额）。
- 任务状态持久化到 `<下载目录>/.dl-steward/tasks.json`（原子写入；重启后暂停/失败任务可续传；`persist: false` 可关闭）。
- `steward_download` 工具新增 `connections`、`speedLimit`、`sha256` 参数；任务输出新增 `verified`、`segments`、`sha256` 等字段。
- 新增本地 P3 验收记录（未发布）；`test/downloader.test.mjs` 新增 5 个引擎用例。

### Changed
- 版本更新为 `0.1.0-p3`；下载队列默认并发任务仍为 3，默认连接数 4。
- 全量测试：27/27 通过。

## 0.1.0-p2 — 2026-12-16

### Added
- P2 插件冲突联动（`lib/conflict.js`）：启动 `dsh-dl-steward` 后自动停用已启用的 `dsh-ghd-freedownload`，并持久化到 profile 的 `cordis.patch.yml`。
- 新增 `test/conflict.test.mjs`（6 个用例）：目标过滤、错误处理、`appReady` 延迟调度、HMR 上下文逃逸、`apply` 生命周期集成、失败结果检测。
- 完成 P2 阶段验收（记录保留本地，未发布）。

### Fixed
- 修复 HMR 挂载插件时定时器继承 `AsyncLocalStorage` 事务上下文，导致 `pluginManager.setPluginEnabled` 返回 `application: "failed"`（`operation-error: HMR transactions cannot be nested`）的问题。
- `disableGhdIfEnabled` 现在检查 `setPluginEnabled` 的 settled 结果：`application: "failed"` / `"overridden"` 计入 `errors`，不再误报为已停用。

### Changed
- 版本更新为 `0.1.0-p2`；README 更新 P2 联动说明与测试命令。
- 全量测试：21/21 通过。

## 0.1.0-p1 — 2026-12-16

### Added
- 强制下载接管（P1）：`steward_download` / `steward_tasks` 工具、系统提示接管、`tools.guard` 工具层硬闸门。
- 子进程/PTC 预加载注入：`lib/preload.cjs`，通过包裹 `subprocess.spawn` / `spawnTerminal` 注入 `NODE_OPTIONS=--require`。
- 内置下载队列 `DownloadManager`：重定向、`.steward.part` 断点续传、pause/resume/cancel、重试、冲突策略、进度/速度/ETA。
- 拒绝旧下载工具 `ghd_download` 与 `ghd add/probe`，避免绕过到 `dsh-ghd-freedownload`。
- P1 单元测试覆盖 policy/downloader/preload/plugin（15/15）。

### Changed
- README 更新为 P1 状态；P1 验收记录保留本地，不随仓库发布。

## 0.1.0-p0 — 2026-12-16

### Added
- P0 能力探针：Host 进程模型、`tools/pre-execute` deny 验证、PTC 子进程隔离确认、probe 工具与实验日志。
