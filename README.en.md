# dsh-dl-steward · 下载管家

**[English](README.en.md) · [简体中文](README.md)**

![npm version](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License: MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="dsh-dl-steward icon" width="112" align="right">

**An HTTP(S) download control plane for DeepSeek Harness agents.** Hand links to `steward_download`; the steward handles multi-connection transfers, resume, mirror selection, integrity checks and task management, with progress right beside the conversation.

Requirements: DSH `0.3.x–0.4.x` · Node.js ≥ 20 · current version `0.5.4` · MIT

## Interface

| Task strip in chat | Settings · General |
| --- | --- |
| ![Task strip](docs/screenshots/task-strip.png) | ![General settings](docs/screenshots/settings-general.png) |
| **Settings · Network & mirrors** | **Settings · Integrations & takeover** |
| ![Network settings](docs/screenshots/settings-network.png) | ![Integrations settings](docs/screenshots/settings-linkage.png) |

## Highlights

- **Agent-native tools**: `steward_download` accepts up to 32 URLs per call; `steward_tasks` handles summaries, inspection, waiting, pause/resume, cancel, removal, diagnostics and route probes. Includes idempotency keys, origin attribution and machine-readable error codes.
- **Fast, resilient transfers**: 8 connections by default and up to 64, verified auto speed-up, slow-tail rebalancing and resumable downloads. Servers without Range support fall back to one stream with a clear reason.
- **Sources and integrity**: caller SHA-256, alternate URLs and checksum-gated cross-source range sharding. Automatically adopts GitHub Release `digest`, npm `integrity`, PyPI `sha256` and HuggingFace LFS OIDs when available.
- **Mirrors and signed URLs**: configurable HuggingFace and GitHub Release/Raw mirrors; GitHub archive links also get the equivalent official `codeload.github.com` route; expired signed URLs are re-resolved while preserving Range progress.
- **Task centre**: search and status filters, overall progress ring, file/folder/origin actions, record management, redacted diagnostics, orphan-part scanning and cleanup. Completed downloads can be marked as used automatically when opened through the plugin or manually from the row's More panel; a single red trash icon in the top strip opens the unified Cleanup card. Its Task cleanup section uses a button instead of a heading, with a one-line hint beside it, and removes only completed records whose file is gone or already cleaned (grey rows), while File deletion uses one concise line and lists used/transferred files still in the download folder as compact single-line rows with per-file selection. Cleanup only moves files to the Windows system Recycle Bin: if the operation fails, is unsupported, unconfirmed or leaves the source file in place, the item reports an explicit error and keeps both the original file and its task record, with no quarantine fallback or extra moves. The cleanup card has a fixed 352px height, the file list scrolls in the remaining space, and the footer below it provides a “全选” button (select all / clear all), a “清理记录” checkbox to its right (unchecked by default; when checked, file deletion also removes the corresponding task records, otherwise the Task cleanup button above handles them) plus the selected file count and total size, while the primary action is “删除（n 项）”; light/dark styling is supported. After cleanup rows show a “已清理” badge; if the file is later restored from the Recycle Bin to its original download path, the row automatically reverts to “已使用”, reappears in the File deletion candidates, and no longer counts as a Task cleanup candidate. A Cleanup / Recycle Bin tab switch shows only files cleaned by the download steward in the system Recycle Bin, with restore, single permanent delete and purge-all that never touch other Recycle Bin items. Task cards use compact two-line rows with a full-height square left rail and five theme-aware task identity colours by task order; no row number is shown, status text and icons are centred in the status column, and the status text stays readable on normal widths while switching to one shared inline SVG status icon at very narrow widths (container ≤480px), covering all nine states (queued, connecting, downloading, paused, waiting for network, completed, failed, cancelled, skipped). Expanding a card keeps the 20px row height and 4px task spacing. Actions reflect the actual disk state of completed files, retained partials and removed files: available Open / Folder actions stay enabled, while unavailable ones are greyed out with a reason. DSH conversation downloads (Desktop save) and conversation-tool downloads automatically drop their original task record once the file has been moved away (the relocated file is never deleted); DSH plugin-manager downloads automatically remove the cached tarball and `plugin_manager` task records after the install/extract step completes (including cache-hit leftovers and transitive dependency tarballs from the same install); if a self-update or uninstall leaves the install bridge bound to a stopped download service, it automatically restores the host installer and delegates later install requests back to the host so plugin-market installs are no longer blocked. Manually created “自建下载” downloads are excluded; Recycle-Bin-cleaned records keep their “已清理” badge.
- **Extensible**: download takeover, plugin-manager bridge, GHD-compatible broker, host `fetch` and subprocess preload. Other plugins can reuse the engine through `ctx.stewardDownloadSdk.bind('my-plugin')` or `dsh-dl-steward/sdk`.
- **Local links stay readable**: `127.0.0.1`, `localhost`, and `::1` name local services, not remote file downloads. Plain read-only curl / PowerShell / Python / Node GET/HEAD commands that can be statically proven local are allowed directly; dynamically constructed local reads can be allowed by the preload-protected DSH Node worker at the actual connection target. `steward_local_http` remains a narrower read-only text fallback: it neither handles file downloads nor relaxes remote-download restrictions.

> Background tasks do not interrupt the conversation by default. Only an explicit `wake:true` notifies an idle calling agent once on completion, failure or source-needed status.

## Install

From npm (or search for `dsh-dl-steward` in the plugin marketplace / DSH plugin manager):

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.5.4
```

Restart DSH once if the entry does not appear after first install or upgrade. For development, link a clone with `dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward`.

### Recovering after a failed update from 0.5.0–0.5.2

`0.5.0`–`0.5.2` are deprecated on npm: if an in-market self-update fails midway, those versions can leave an install bridge attached to the stopped download service. Later installs then fail with `[下载管家接管插件下载失败] 下载服务已停止` and the plugin may temporarily disappear. New installs of `0.5.4` are unaffected; affected users can recover once with these steps:

1. Fully quit DSH from the tray and confirm no `DeepSeek Harness` process remains.
2. Back up and clear the interrupted-update record at `%USERPROFILE%\.dsh\profiles\desktop\.dsh-market\pending-updates.json` (otherwise DSH tries to reinstall `0.5.0` on startup):

   ```powershell
   $pending = "$env:USERPROFILE\.dsh\profiles\desktop\.dsh-market\pending-updates.json"
   Copy-Item -LiteralPath $pending -Destination "$pending.bak" -Force
   Set-Content -LiteralPath $pending -Value '{"version":1,"operations":[]}' -Encoding utf8
   ```

3. Reopen DSH and install `dsh-dl-steward` `0.5.4` from the plugin marketplace, or quit DSH and install it with `dsh plugin --profile desktop add dsh-dl-steward@0.5.4`. The marketplace catalog is the third-party `awesome-dsh-plugin` index, refreshed daily: if the card still shows an older version right after a release, do not install from that card; wait for the next catalog refresh or use the explicit `0.5.4` CLI command instead. Later marketplace updates work normally; no repeat of this procedure is needed.

## Usage

Give the agent a download link in chat, or ask it to call `steward_download` directly:

```json
{
  "urls": ["https://example.com/model.safetensors"],
  "sha256": "optional 64-character hex SHA-256 digest",
  "connections": 8,
  "speedLimit": "2MB/s",
  "wake": true
}
```

| Tool | Purpose |
| --- | --- |
| `steward_download` | Submit links. Optional fields: `folder`, `name`, `headers`, `conflict`, `connections`, `autoSpeedUp`, `speedLimit`, `sha256`, `alternateUrls`, `parallelSources`, `clientRequestId`, `wait` / `timeoutMs`, `wake`. |
| `steward_tasks` | `summary` / `list` / `get` / `wait` / `pause` / `resume` / `cancel` / `remove` / `mark_used` / `unmark_used` / `cleanup_used` / `quarantine_list` / `quarantine_restore` / `quarantine_purge` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` / `events` / `orphan_policy`. |
| `steward_local_http` | Read-only `GET` against textual HTTP(S) APIs on loopback. Takes `url` plus optional `headers` / `timeoutMs` / `maxBytes`; refuses binaries, attachments, compressed responses, embedded credentials, and redirects outside loopback. |

Ordinary web pages remain readable through `web_fetch`. Explicit plain-text GitHub Raw documents, source and config files may also be read directly. Responses verified to be file downloads, explicit binary/archive/model direct links and remote download commands still go through the download steward. Loopback pages, APIs and test links are local reads, not remote downloads; local scripts that upload, write files, use non-GET/HEAD methods or reach non-loopback addresses remain subject to the corresponding rules.

## Resume, failover and integrity

- **Manual continue probes the original route first**: after a pause or a failure, clicking Continue with resumable bytes probes the existing route directly instead of re-sampling every route; another route is tried only when the original route is actually unavailable (or no resumable bytes remain).
- **Park instead of truncating**: if a resume probe gets a full 200, a rejected 416, a new total size, or changed ETag/Last-Modified, the old part is parked as a same-route resumable lane and a fresh part is started; up to two parked lanes are retained by default.
- **Cross-route rule**: the same route can resume. Without a strong digest, bytes from different routes are never concatenated: switching routes starts the new route from zero, preserves the old route's bytes, and records a failover notice. Cross-route continuation is allowed only with a strong digest (caller SHA-256/SHA-512, or GitHub Release `digest`, npm `integrity`, PyPI `sha256`, HuggingFace LFS OID from the provider).
- **No digest and mutable `latest` assets**: GitHub `digest` is fetched directly from the official API and silently degrades to no digest on failure. Completed tasks without a digest but with a declared size checked against the file are reported in DSH query details as “仅校验大小，未校验内容”; when the source provided neither a usable length nor a digest (for example a chunked response), the label is “源未提供长度与摘要，未校验完整性”. Mutable assets such as GitHub `releases/download/latest/` are additionally marked “latest 可变资产：换线默认不可续传” and callers are advised to pass `sha256`.
- **DSH query details (not rendered in the task UI)**: the task UI stays compact and does not show route cooldowns, source health or integrity badges. For troubleshooting, call `steward_tasks get` in DSH to see the active route, per-source health with cooldown time remaining, next retry countdown, failover notice, preserved old-route progress, integrity state, `sizeVerified` and `routeSelectionSkippedForResume`. `sizeVerified` and the resume route-skip flag are persisted with task state so they survive restarts; internal cooperative handoffs such as a winning tail hedge do not count as source-health failures. The UI “copy diagnostics” action still includes redacted `sourceHealth`, `routeReport`, `routeSelection`, failover notice, resume reset reason and integrity fields.
- **Manual continue and cooldowns**: a manual retry resets this task's source-health counters; inspect cooldowns and wait times through DSH `steward_tasks get` to decide whether to wait or switch routes.

## Safety and scope

The steward is an **assistive download guard, not an OS-wide network sandbox**. Settings and the task API report capabilities observed in the running installation, and the UI uses three honest levels:

| Boundary | Typical case | Behaviour |
| --- | --- | --- |
| **Guaranteed interception** (only when the relevant hook is installed and observed active) | Registered DSH remote-download tool calls; clear remote file direct links; non-loopback network access from a preload-protected Node worker | Hand off to `steward_download` or reject that remote request. Ordinary reads of loopback services do not take this interception path. |
| **Best effort** | Detecting download commands/targets in shell or scripts; statically proving local-only reads through varied syntax; dynamically assembled requests at runtime | Proven local reads are allowed; proven remote downloads are intercepted; uncertain cases are not misrepresented as blocked and receive tool-appropriate guidance to `steward_download` or `steward_local_http`. |
| **Not guaranteed** | Terminals, browsers or desktop applications outside DSH; native addons and non-Node runtimes; arbitrary plugin code using cached or lower-level network APIs; `child_process` bypassing the DSH subprocess service; system-level calls | In-process hooks cannot see or constrain them. Use OS accounts/sandboxes or a network firewall when a hard boundary is required. |

- The downloader itself still **downloads only public HTTP(S) files into authorized directories**. Rejecting private, loopback and unsafe redirects is an outbound safety rule for downloads, separate from allowing agents to read services already running locally. If a Hosts-mode accelerator such as Watt Toolkit maps a public domain to loopback/private addresses, the downloader defaults to a trusted DoH fallback and accepts only answers that pass the public-address check; real local/private targets remain blocked. Set `STEWARD_DOH_FALLBACK=0` to disable it or `STEWARD_DOH_ENDPOINTS` to customize endpoints.
- Loopback read allowance is narrow: ordinary GET/HEAD only. It cannot be used to smuggle uploads, disk writes, proxy access to remote hosts or non-read-only methods. `steward_local_http` reads text only, writes no files, sends no user credentials and refuses binaries, attachments, compressed responses, redirects leaving loopback and HTTPS downgrades.
- Built for ordinary HTTP(S) files, not BitTorrent, HLS sniffing or stream recording.

## Acknowledgements

Thanks to Bilibili creator [赤枭_](https://space.bilibili.com/3546732648466499) for field-testing `0.5.2` and `0.5.3`. Comparing both versions on the same machine, network and URL with a 199 MB `ffmpeg-master-latest-win64-gpl.zip` over gh-proxy, the feedback documented tail stalls where reconnecting or switching routes reset `received`, manual-resume progress, limited visibility of source health and cooldowns, and missing labels for no-digest and mutable `latest` assets. That feedback directly shaped `0.5.4`: manual continue preserves progress first, resume probes park old parts instead of truncating them, no-digest failover keeps old-route progress with a notice, integrity and `latest` labels were added, and route/source-health details moved into DSH queries and diagnostics rather than the task UI.

## Development

```powershell
node --check index.js
node --check client.js
npm test
```

`npm test` runs in the source repository (tests are not shipped in the npm package; inside an installed npm package it exits with a clear error rather than reporting zero passing tests). The npm package ships only the runtime files, icons and docs listed in `package.json#files`; real-world speed varies by route, time and origin.

## Docs

[简体中文 README](README.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
