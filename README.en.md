# dsh-dl-steward · 下载管家

**[English](README.en.md) · [简体中文](README.md)**

![npm version: v0.3.2](https://img.shields.io/badge/npm-v0.3.2-blue?style=plastic) ![npm downloads: 0/month](https://img.shields.io/badge/downloads-0%2Fmonth-brightgreen?style=plastic) ![GitHub stars: 0](https://img.shields.io/badge/stars-0-blue?style=plastic) ![License: MIT](https://img.shields.io/badge/license-MIT-brightgreen?style=plastic)

![dsh-dl-steward icon: three task cards stacked regularly toward the upper right on a violet-blue gradient, with a dark download arrow on the ice-white front card](assets/icon-180.png)

**A download control plane for DSH agents: submit through one tool, then manage sources, speed, verification, and delivery in one place.**

`dsh-dl-steward` (下载管家, “Download Steward”) is an HTTP(S) download takeover plugin for DeepSeek Harness. It routes download links from AI agents through `steward_download`, bringing resumable transfers, integrity checks, source failover, and progress controls together beside the conversation.

Requirements: DSH `0.3.x` · Node.js ≥ 20 · Version `0.3.2` · MIT

> Release status: the GitHub source, v0.1.x, v0.2.0, v0.3.0, v0.3.1 and v0.3.2 releases, and npm package `dsh-dl-steward@0.3.2` are published. Marketplace inclusion is reviewed by [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin).

## Screenshots

| Task strip in conversation | General settings |
| --- | --- |
| ![Task strip and download pill](docs/screenshots/task-strip.png) | ![General settings](docs/screenshots/settings-general.png) |
| **Network & mirrors** | **Integrations & takeover** |
| ![Network and mirror settings](docs/screenshots/settings-network.png) | ![Integrations and takeover settings](docs/screenshots/settings-linkage.png) |

The task strip offers search by file/status/origin, status filters, pause/resume/cancel/remove, open-file or open-folder actions, and one-click copy of a redacted diagnostic report. Settings use a compact single-page layout and follow light/dark appearance changes immediately.

## Highlights

- **Agent-native**: `steward_download` and `steward_tasks` provide origin attribution, machine-readable error codes, cancellation, and idempotency keys. The command guard and subprocess preload intercept common bypasses.
- **Controllable multi-connection engine**: 8 initial connections by default, up to 64; verified auto speed-up, persistent host profiles with 429 cooldown, slow-tail rebalancing, bounded tail hedging, and hot-reload-safe resume. Servers without Range support fall back to a single stream with an explicit reason.
- **Source integrity**: caller-supplied SHA-256, explicit alternate-URL failover, and checksum-gated cross-source range sharding. GitHub Release `digest`, npm `integrity` (SHA-512 preferred), PyPI `sha256`, and HuggingFace LFS OIDs can be verified automatically and recorded in the completion proof.
- **Signed URLs and mirrors**: refresh expired HuggingFace `/resolve/` CDN redirects on 401/403/410 while preserving Range state. Configurable HF mirror, GitHub Release/Raw mirror prefixes, and bounded speed sampling for route selection.
- **Broader takeover surface**: DSH plugin-manager tarballs and registry dependencies, Desktop file-save bridge, GHD-compatible broker (`ghdDownload`, e.g. DrawAI), host global `fetch` direct GETs, and uv toolchain downloads.
- **Observable and governable**: task center 2.0, redacted diagnostic bundles, orphan `.steward.part` scanning and age-based cleanup, plus a public `stewardDownloadSdk` service for other plugins.
- **Agent-native control plane (0.2.0)**: one-shot wakeups when background tasks complete, fail, or need a new source; a one-line global summary; per-round speed receipts; read-only `doctor` and bounded `probe`; and an append-only local audit ledger that never stores URLs or headers.
- **One-click in-app update (0.3.1)**: when a newer release is found, the footer button becomes **Install new version**. The host rechecks the trusted update source, installs only the fixed `dsh-dl-steward@<latest>` package, prevents duplicate installs, reports progress, and refreshes the UI when finished. A **Star the author** link now sits beside GitHub in the footer.
- **Install-bridge deadline and fallback (0.3.2)**: npm metadata proxying during plugin installs now has a 12-second absolute total deadline, falls back to npmmirror only for the public npm registry, cools down for 60 seconds, and never forwards authorization headers to the fallback. This fixes pnpm's lockfile-policy verification stalling for roughly ten minutes on a single slow metadata response.

## Install and use

Install from npm (current release `@0.3.2`):

```powershell
dsh plugin --profile desktop add dsh-dl-steward@0.3.2
```

You can also clone the GitHub source and link it into a local profile:

```powershell
git clone https://github.com/mymofo/dsh-dl-steward.git
dsh plugin --profile desktop add link:C:/path/to/dsh-dl-steward
```

Restart DSH once if the task strip or settings entry is missing after loading or upgrading a version that changes `client.js`.

Give the agent a download link in chat, or specify a destination directory, checksum, or rate limit explicitly:

```json
{
  "urls": ["https://example.com/model.safetensors"],
  "sha256": "optional 64-character hex SHA-256 digest",
  "connections": 8
}
```

| Tool | Purpose |
| --- | --- |
| `steward_download` | Submit 1–32 URLs with optional `folder`, `name`, `headers`, `conflict`, `connections`, `autoSpeedUp`, `speedLimit`, `sha256`, `alternateUrls`, `parallelSources`, `clientRequestId`, `wait` / `timeoutMs`, and `wake` (wake the calling agent once on terminal/source-needed state; default on, suppressed for `wait`) |
| `steward_tasks` | `summary` / `list` / `get` (with per-round speed receipts) / `wait` / `pause` / `resume` / `cancel` / `remove` / `diagnostics` / `doctor` / `probe` / `audit` / `orphans` / `cleanup_orphans` |

Other plugins can reuse the same engine, verification, and task center via `ctx.stewardDownloadSdk.bind('my-plugin')` or `import { createStewardSdk } from 'dsh-dl-steward/sdk'`.

## Security and boundaries

- Targets are limited to public HTTP(S) URLs; private/loopback targets and unsafe redirects are rejected. Writes must stay under authorized download roots, mutating APIs enforce same-origin/CSRF checks, and a cross-process lock protects task state.
- Steward takes over common entry points, **not arbitrary code inside every plugin**. Code that directly imports `node:http(s)`, caches native `fetch` early, ships its own native downloader, or bypasses DSH subprocess services with its own `import node:child_process` may escape. In-process policy is not a replacement for an OS network sandbox.
- Scope is ordinary HTTP(S) files, not BitTorrent, HLS stream sniffing, or recording.

## Development, tests, and release boundary

The repository keeps **runtime distribution files** separate from **local development and acceptance artifacts**:

| Scope | Contents and rules |
| --- | --- |
| Runtime package (`package.json#files` allowlist) | `index.js`, `client.js`, `lib/`, icon `assets/`, documentation screenshots under `docs/screenshots/`, `cordis.patch.yml`, `open.ps1`, both READMEs, CHANGELOG, LICENSE |
| GitHub source tree | Runtime files and docs above, plus `tests/`, `benchmarks/download-benchmark.mjs`, design specifications, and `.gitignore` |
| Local only — never uploaded | Local acceptance logs/screenshots (`docs/acceptance-*`), development reports (`docs/*-report.md`), `design/` drafts and previews, generated `benchmarks/results/`, `.local/`, `.previews/`, and runtime `node_modules/` |

```powershell
# Syntax checks and offline regression (local servers on loopback only)
node --check index.js
node --check client.js
npm test

# Optional local benchmark; writes ignored output to benchmarks/results/latest.json
node benchmarks/download-benchmark.mjs --runs=3 --size-mb=8
```

Automated tests and benchmarks reflect local verification only. Real-world throughput varies with route, time, and origin, and is not an online SLA. For development, mount a `link:` copy instead of editing the published package inside a profile.

## Documents

- [中文 README](README.md)
- [Full changelog](CHANGELOG.md)
- [MIT License](LICENSE)

**Download Steward turns every download into a task you can inspect, control, and deliver.**
