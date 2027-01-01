# dsh-dl-steward · 下载管家

**[English](README.en.md) · [简体中文](README.md)**

![npm version](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License: MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="dsh-dl-steward icon" width="112" align="right">

**An HTTP(S) download control plane for DeepSeek Harness agents.** Hand links to `steward_download`; the steward handles multi-connection transfers, resume, mirror selection, integrity checks and task management, with progress right beside the conversation.

Requirements: DSH `0.3.x–0.4.x` · Node.js ≥ 20 · current version `0.5.1` · MIT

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
- **Task centre**: search and status filters, overall progress ring, file/folder/origin actions, record management, redacted diagnostics, orphan-part scanning and cleanup. Completed downloads can be marked as used automatically when opened through the plugin or manually from the row's More panel; a red trash icon in the top strip (hover shows count and size) opens a compact cleanup dialog for files still in the download folder (including manual external-link downloads), with per-file selection, Recycle Bin batch handoff with reversible quarantine fallback, optional record removal, bounded scrolling for long lists, and light/dark styling. After cleanup rows show a “已清理” badge; quarantine files can be restored from the row or from the dialog's 可清理 / 隔离区 tabs, and clearing the quarantine requires explicit confirmation. Actions reflect the actual disk state of completed files, retained partials and removed files: available Open / Folder actions stay enabled, while unavailable ones are greyed out with a reason.
- **Extensible**: download takeover, plugin-manager bridge, GHD-compatible broker, host `fetch` and subprocess preload. Other plugins can reuse the engine through `ctx.stewardDownloadSdk.bind('my-plugin')` or `dsh-dl-steward/sdk`.
- **Local links stay readable**: `127.0.0.1`, `localhost`, and `::1` name local services, not remote file downloads. Plain read-only curl / PowerShell / Python / Node GET/HEAD commands that can be statically proven local are allowed directly; dynamically constructed local reads can be allowed by the preload-protected DSH Node worker at the actual connection target. `steward_local_http` remains a narrower read-only text fallback: it neither handles file downloads nor relaxes remote-download restrictions.

> Background tasks do not interrupt the conversation by default. Only an explicit `wake:true` notifies an idle calling agent once on completion, failure or source-needed status.

## Install

From npm (or search for `dsh-dl-steward` in the plugin marketplace / DSH plugin manager):

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.5.1
```

Restart DSH once if the entry does not appear after first install or upgrade. For development, link a clone with `dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward`.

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

## Development

```powershell
node --check index.js
node --check client.js
npm test
```

`npm test` runs in the source repository (tests are not shipped in the npm package; inside an installed npm package it exits with a clear error rather than reporting zero passing tests). The npm package ships only the runtime files, icons and docs listed in `package.json#files`; real-world speed varies by route, time and origin.

## Docs

[简体中文 README](README.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
