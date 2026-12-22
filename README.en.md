# dsh-dl-steward · 下载管家

**[English](README.en.md) · [简体中文](README.md)**

![npm version](https://img.shields.io/npm/v/dsh-dl-steward?style=plastic) ![GitHub stars](https://img.shields.io/github/stars/mymofo/dsh-dl-steward?style=plastic) ![License: MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

<img src="assets/icon-180.png" alt="dsh-dl-steward icon" width="112" align="right">

**An HTTP(S) download control plane for DeepSeek Harness agents.** Hand links to `steward_download`; the steward handles multi-connection transfers, resume, mirror selection, integrity checks and task management, with progress right beside the conversation.

Requirements: DSH `0.3.x` · Node.js ≥ 20 · current version `0.4.5` · MIT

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
- **Mirrors and signed URLs**: configurable HuggingFace and GitHub Release/Raw mirrors. Expired signed URLs are re-resolved while preserving Range progress.
- **Task centre**: search and status filters, overall progress ring, file/folder/origin actions, record management, redacted diagnostics, orphan-part scanning and cleanup. Actions reflect the actual disk state of completed files, retained partials and removed files: available Open / Folder actions stay enabled, while unavailable ones are greyed out with a reason. Available in light or dark appearance.
- **Extensible**: download takeover, plugin-manager bridge, GHD-compatible broker, host `fetch` and subprocess preload. Other plugins can reuse the engine through `ctx.stewardDownloadSdk.bind('my-plugin')` or `dsh-dl-steward/sdk`.
- **Local API queries**: `steward_local_http` gives agents a read-only GET channel restricted to textual APIs on `127.0.0.1`, `localhost`, or `::1`. It accepts no request body, writes no files, and refuses redirects that leave loopback or downgrade HTTPS. It neither replaces `steward_download` nor relaxes remote-download restrictions.

> Background tasks do not interrupt the conversation by default. Only an explicit `wake:true` notifies an idle calling agent once on completion, failure or source-needed status.

## Install

From npm (or search for `dsh-dl-steward` in the plugin marketplace / DSH plugin manager):

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.4.5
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
| `steward_tasks` | `summary` / `list` / `get` / `wait` / `pause` / `resume` / `cancel` / `remove` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` / `events` / `orphan_policy`. |
| `steward_local_http` | Read-only `GET` against textual HTTP(S) APIs on loopback. Takes `url` plus optional `headers` / `timeoutMs` / `maxBytes`; refuses binaries, attachments, compressed responses, embedded credentials, and redirects outside loopback. |

Ordinary web pages remain readable through `web_fetch`. Explicit plain-text GitHub Raw documents, source and config files may also be read directly; binaries, archives, executables, models, media, fonts, office files and unknown formats go through the download steward.

## Safety and scope

- Public HTTP(S) only. Private, loopback and restricted targets and unsafe redirects are rejected; destinations must stay inside authorized roots.
- The command guard and subprocess preload intercept common bypasses, but **this is not a guarantee over arbitrary plugin code**: direct `node:http(s)`, pre-cached `fetch`, native downloaders, or `child_process` bypassing the DSH subprocess service may not be intercepted. In-process policy is not a replacement for OS-level network sandboxing.
- Scripts statically proven to reach only loopback remain allowed. Loopback attempts from terminals through `curl`, `Invoke-RestMethod`, `requests`, `uvx`, and similar clients receive a neutral hint to use `steward_local_http`; they are not executed, not labelled downloads, and never silently fall back to remote downloading. Unproven targets are not executed.
- Built for ordinary HTTP(S) files, not BitTorrent, HLS sniffing or stream recording.

## Development

```powershell
node --check index.js
node --check client.js
npm test
node benchmarks/download-benchmark.mjs --runs=3 --size-mb=8
```

The npm package ships only the runtime files, icons and docs listed in `package.json#files`. Tests and benchmarks are local verification; real-world speed varies by route, time and origin.

## Docs

[简体中文 README](README.md) · [Changelog](CHANGELOG.md) · [Release checklist](RELEASING.md) · [MIT License](LICENSE)
