#!/usr/bin/env node
/**
 * Reproducible, offline benchmark fixture for dsh-dl-steward.
 *
 * It serves a deterministic payload from loopback with Range support and a
 * per-connection byte-rate shaped in small timer-paced writes. No package,
 * browser or public network is involved. Run:
 *
 *   node benchmarks/download-benchmark.mjs --runs=3 --size-mb=8
 *
 * The reported numbers are useful for regression comparison on the same
 * machine, not as a universal WAN speed claim.
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DownloadManager } from '../lib/downloader.js'

function argValue(name, fallback) {
  const hit = process.argv.find((arg) => arg.startsWith('--' + name + '='))
  return hit ? hit.slice(name.length + 3) : fallback
}
const RUNS = Math.max(1, Number(argValue('runs', 3)) || 3)
const SIZE_MB = Math.max(1, Number(argValue('size-mb', 8)) || 8)
const SIZE = SIZE_MB * 1024 * 1024
const CHUNK_BYTES = 16 * 1024
const CHUNK_INTERVAL_MS = 16 // 16 KiB / 16ms ~= 1 MiB/s per connection on this fixture
const PAYLOAD = Buffer.allocUnsafe(SIZE)
for (let offset = 0; offset < SIZE; offset += 32 * 1024) {
  const block = crypto.createHash('sha256').update('steward-bench:' + Math.floor(offset / (32 * 1024))).digest()
  for (let i = 0; i < 32 * 1024 && offset + i < SIZE; i += 32) block.copy(PAYLOAD, offset + i, 0, Math.min(32, SIZE - offset - i))
}
const EXPECTED_SHA256 = crypto.createHash('sha256').update(PAYLOAD).digest('hex')

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}
function median(values) { return percentile(values, 50) }
function round(value, digits = 2) { const f = 10 ** digits; return Math.round(value * f) / f }

function createFixtureServer() {
  const stats = { requests: 0, bytes: 0, active: 0, peakActive: 0 }
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    let start = 0
    let end = PAYLOAD.length - 1
    if (match) {
      start = Number(match[1])
      if (match[2] !== '') end = Math.min(end, Number(match[2]))
    }
    if (start < 0 || end < start || start >= PAYLOAD.length) {
      res.writeHead(416, { 'content-range': 'bytes */' + PAYLOAD.length }).end()
      return
    }
    stats.requests += 1
    stats.active += 1
    stats.peakActive = Math.max(stats.peakActive, stats.active)
    let closed = false
    const release = () => { if (!closed) { closed = true; stats.active = Math.max(0, stats.active - 1) } }
    res.on('close', release)
    req.on('aborted', release)
    const headers = {
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      'content-type': 'application/octet-stream',
      'etag': '"steward-benchmark-v1"',
    }
    if (match) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + PAYLOAD.length
    res.writeHead(match ? 206 : 200, headers)
    let position = start
    const pump = () => {
      if (closed || res.destroyed) return release()
      const next = Math.min(end + 1, position + CHUNK_BYTES)
      const slice = PAYLOAD.subarray(position, next)
      stats.bytes += slice.length
      position = next
      if (position > end) { res.end(slice); return }
      res.write(slice)
      setTimeout(pump, CHUNK_INTERVAL_MS)
    }
    pump()
  })
  return { server, stats }
}
async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

const SCENARIOS = [
  {
    id: 'single-stream',
    label: '单流 · 1 连接 · 自动提速关',
    manager: { connections: 1, autoSpeedUp: false, multiConnectionMinSize: SIZE + 1 },
  },
  {
    id: 'fixed-8',
    label: '并发 · 8 连接 · 自动提速关',
    manager: { connections: 8, autoSpeedUp: false, minSegmentSize: 512 * 1024 },
  },
  {
    id: 'adaptive-8-to-64',
    label: '自适应 · 8 起 · 上限 64',
    manager: {
      connections: 8,
      autoSpeedUp: true,
      minSegmentSize: 256 * 1024,
      autoSpeedSampleMs: 100,
      autoSpeedProbeWindowMs: 350,
      autoSpeedSplitsPerProbe: 4,
      autoSpeedRetryCooldownMs: 200,
    },
  },
]

async function runOne(scenario, runIndex, root) {
  const { server, stats } = createFixtureServer()
  const base = await listen(server)
  const downloads = path.join(root, scenario.id + '-' + runIndex)
  const stateDir = path.join(root, 'state-' + scenario.id + '-' + runIndex)
  await fsp.mkdir(downloads, { recursive: true })
  const manager = new DownloadManager({
    defaultDir: downloads,
    stateDir,
    allowPrivateNetwork: true,
    minFreeBytes: 0,
    maxRetries: 0,
    requestTimeoutMs: 5000,
    verifySsl: false,
    ...scenario.manager,
  })
  let ttfbMs = null
  let peakObserved = 0
  manager.on('task', (snapshot) => {
    if (ttfbMs == null && snapshot.received > 0) ttfbMs = performance.now() - started
    peakObserved = Math.max(peakObserved, snapshot.diagnostics?.peakConnections || 0)
  })
  let snapshot = null
  let started = performance.now()
  try {
    const task = manager.submit(base + '/fixture.bin', { name: 'fixture-' + runIndex + '.bin' })
    started = performance.now()
    snapshot = (await manager.wait(task.id, 120000)).tasks[0]
    const wallMs = performance.now() - started
    const actual = crypto.createHash('sha256').update(await fsp.readFile(snapshot.filePath)).digest('hex')
    if (snapshot.status !== 'completed' || actual !== EXPECTED_SHA256) throw new Error('benchmark verification failed for ' + scenario.id)
    return {
      wallMs,
      ttfbMs: ttfbMs == null ? null : ttfbMs,
      throughputMBps: SIZE_MB / (wallMs / 1000),
      requests: stats.requests,
      peakConnections: Math.max(peakObserved, snapshot.diagnostics?.peakConnections || 0),
      serverPeakActive: stats.peakActive,
      speedUps: snapshot.diagnostics?.speedUps || 0,
      averageMBpsReported: snapshot.diagnostics?.averageSpeedBps ? snapshot.diagnostics.averageSpeedBps / 1024 / 1024 : null,
    }
  } finally {
    manager.dispose()
    await close(server)
  }
}

function aggregate(results) {
  const pick = (key) => results.map((r) => r[key]).filter((n) => typeof n === 'number')
  const wall = pick('wallMs')
  const ttfb = pick('ttfbMs')
  return {
    runs: results.length,
    medianMs: round(median(wall), 1),
    p95Ms: round(percentile(wall, 95), 1),
    medianTtfbMs: round(median(ttfb), 1),
    medianThroughputMBps: round(median(pick('throughputMBps')), 2),
    medianRequests: round(median(pick('requests')), 1),
    peakConnections: Math.max(...pick('peakConnections'), 0),
    maxSpeedUps: Math.max(...pick('speedUps'), 0),
    samples: results.map((r) => ({ wallMs: round(r.wallMs, 1), ttfbMs: r.ttfbMs == null ? null : round(r.ttfbMs, 1), throughputMBps: round(r.throughputMBps, 2), requests: r.requests, peakConnections: r.peakConnections, speedUps: r.speedUps })),
  }
}

export async function runBenchmark(options = {}) {
  const runs = options.runs || RUNS
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-benchmark-'))
  const scenarios = []
  try {
    for (const scenario of SCENARIOS) {
      const results = []
      for (let i = 0; i < runs; i += 1) results.push(await runOne(scenario, i, root))
      scenarios.push({ id: scenario.id, label: scenario.label, ...aggregate(results) })
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
  const report = {
    schema: 'dsh-dl-steward-benchmark/v1',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform + '-' + process.arch,
    fixture: { sizeMB: SIZE_MB, chunkBytes: CHUNK_BYTES, chunkIntervalMs: CHUNK_INTERVAL_MS, perConnectionMBps: 1, payloadSha256: EXPECTED_SHA256 },
    scenarios,
  }
  const output = path.resolve(argValue('out', path.join(path.dirname(fileURLToPath(import.meta.url)), 'results', 'latest.json')))
  await fsp.mkdir(path.dirname(output), { recursive: true })
  await fsp.writeFile(output, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return { report, output }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { report, output } = await runBenchmark({ runs: RUNS })
  console.log('下载管家 · 离线基准夹具  ' + report.fixture.sizeMB + ' MiB / 每连接 ~' + report.fixture.perConnectionMBps + ' MiB/s / ' + RUNS + ' 次')
  for (const scenario of report.scenarios) {
    console.log([
      scenario.id.padEnd(20),
      '中位 ' + String(scenario.medianMs).padStart(7) + ' ms',
      'P95 ' + String(scenario.p95Ms).padStart(7) + ' ms',
      '吞吐 ' + String(scenario.medianThroughputMBps).padStart(5) + ' MiB/s',
      '峰值连接 ' + String(scenario.peakConnections).padStart(2),
      '请求 ' + String(scenario.medianRequests).padStart(3),
    ].join('  '))
  }
  console.log('JSON: ' + output)
}
