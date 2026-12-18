import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { DEFAULT_SETTINGS } from '../lib/settings.js'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-speed-')); tempDirs.push(dir); return dir }

// Each response gets its own paced stream: more parallel requests really do
// deliver proportionally more bytes. With shared=true a single fixed budget is
// divided among all active responses, so extra connections cannot add speed.
async function startRateServer(payload, { chunkBytes = 32 * 1024, intervalMs = 80, shared = false } = {}) {
  const states = new Map()
  let nextId = 1
  let sharedTimer = null
  let cursor = 0
  const sendOne = (state) => {
    if (state.closed) return false
    if (state.pos > state.end) {
      state.closed = true
      states.delete(state.id)
      if (state.timer) clearInterval(state.timer)
      state.res.end()
      return false
    }
    const len = Math.min(chunkBytes, state.end - state.pos + 1)
    state.res.write(payload.subarray(state.pos, state.pos + len))
    state.pos += len
    if (state.pos > state.end) {
      state.closed = true
      states.delete(state.id)
      if (state.timer) clearInterval(state.timer)
      state.res.end()
    }
    return true
  }
  if (shared) {
    sharedTimer = setInterval(() => {
      const live = [...states.values()].filter((state) => !state.closed)
      if (!live.length) return
      let sent = false
      for (let i = 0; i < live.length && !sent; i++) {
        const state = live[cursor % live.length]
        cursor += 1
        sent = sendOne(state)
      }
    }, intervalMs)
  }
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    let start = 0
    let end = payload.length - 1
    if (match) {
      start = Number(match[1])
      if (match[2] !== '') end = Math.min(end, Number(match[2]))
      res.writeHead(206, {
        'content-length': end - start + 1,
        'content-range': 'bytes ' + start + '-' + end + '/' + payload.length,
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
      })
    } else {
      res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' })
    }
    const state = { id: nextId++, res, pos: start, end, closed: false, timer: null }
    states.set(state.id, state)
    res.on('close', () => {
      state.closed = true
      states.delete(state.id)
      if (state.timer) clearInterval(state.timer)
    })
    if (!shared) {
      sendOne(state)
      if (!state.closed) state.timer = setInterval(() => sendOne(state), intervalMs)
    }
  })
  await listenSafe(server)
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((resolve) => {
      if (sharedTimer) clearInterval(sharedTimer)
      for (const state of states.values()) if (state.timer) clearInterval(state.timer)
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl,
    stateDir: path.join(root, 'state'),
    allowPrivateNetwork: true,
    connections: 8,
    autoSpeedUp: true,
    minFreeBytes: 0,
    maxRetries: 0,
    multiConnectionMinSize: 64 * 1024,
    minSegmentSize: 64 * 1024,
    requestTimeoutMs: 5000,
    autoSpeedSampleMs: 100,
    autoSpeedProbeWindowMs: 400,
    autoSpeedMinSegmentBytes: 64 * 1024,
    autoSpeedSplitsPerProbe: 4,
    autoSpeedRetryCooldownMs: 200,
    ...extra,
  })
}

test('speed defaults: new tasks start with 8 connections and a 64-connection per-host budget', async () => {
  const root = await tempDir()
  const dl = path.join(root, 'downloads')
  const manager = new DownloadManager({ defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, minFreeBytes: 0 })
  try {
    assert.equal(DEFAULT_SETTINGS.connections, 8)
    assert.equal(manager.autoSpeedUp, true)
    assert.equal(manager.autoSpeedMaxConnections, 64)
    assert.equal(manager.maxConnectionsPerHost, 64)
    assert.equal(manager.autoSpeedMinGain, 0.05)
    assert.equal(manager.autoSpeedEfficiency, 0.25)
    assert.equal(manager.autoSpeedRetryCooldownMs, 12000)
    assert.equal(manager.autoSpeedMaxFailedProbes, 2)
    assert.equal(manager.autoSpeedEvidenceWindows, 1)
  } finally { manager.dispose() }
})

test('auto speed: verified net gains grow 8→12→20→36→64 connections and keep the payload intact', async () => {
  // Pacing is deliberately slower and the payload larger than the old 24 MiB
  // fixture: the complete 8→64 ramp needs four verified probes, and a fast
  // machine must not finish the download before the final doubling is probed.
  const payload = crypto.randomBytes(64 * 1024 * 1024 + 123)
  const server = await startRateServer(payload, { chunkBytes: 32 * 1024, intervalMs: 100, shared: false })
  const root = await tempDir()
  const manager = await makeManager(root)
  try {
    const task = manager.submit(server.url + '/large.bin', { name: 'large.bin', sha256: sha256(payload) })
    const final = (await manager.wait(task.id, 30000)).tasks[0]
    const d = final.diagnostics
    assert.equal(final.status, 'completed', JSON.stringify({ status: final.status, received: final.received, error: final.error, diagnostics: d }))
    assert.equal(final.size, payload.length)
    assert.equal(final.received, payload.length)
    assert.equal(final.verified, true)
    assert.equal(sha256(await fsp.readFile(final.filePath)), sha256(payload))
    assert.equal(d.autoSpeedUpEnabled, true)
    assert.ok(d.peakConnections >= 64, JSON.stringify(d))
    assert.ok(d.verifiedSpeedUps >= 56, JSON.stringify(d))
    assert.ok(d.acceptedSpeedProbes >= 4, JSON.stringify(d))
    assert.ok(d.lastSpeedProbe, JSON.stringify(d))
    assert.ok(d.lastSpeedProbe.observedBytesPerSec > d.lastSpeedProbe.baselineBytesPerSec, JSON.stringify(d.lastSpeedProbe))
    assert.ok(d.lastSpeedProbe.speedGainRatio >= d.lastSpeedProbe.requiredGainRatio, JSON.stringify(d.lastSpeedProbe))
    assert.equal(d.speedUpStoppedReason, 'max_connections_reached')
    assert.equal(final.autoSpeedUp, true)
  } finally { manager.dispose(); await server.close() }
})

test('auto speed: zero-gain probes cool down, retry, then stop without permanently disabling the option', async () => {
  const payload = crypto.randomBytes(6 * 1024 * 1024 + 7)
  const server = await startRateServer(payload, { chunkBytes: 16 * 1024, intervalMs: 10, shared: true })
  const root = await tempDir()
  const manager = await makeManager(root, {
    autoSpeedRetryCooldownMs: 150,
    autoSpeedProbeWindowMs: 400,
    autoSpeedSampleMs: 100,
  })
  try {
    const task = manager.submit(server.url + '/fixed-throughput.bin', { name: 'fixed-throughput.bin', sha256: sha256(payload) })
    const final = (await manager.wait(task.id, 20000)).tasks[0]
    const d = final.diagnostics
    assert.equal(final.status, 'completed', JSON.stringify({ status: final.status, received: final.received, error: final.error, diagnostics: d }))
    assert.equal(final.verified, true)
    assert.equal(final.autoSpeedUp, true)
    assert.equal(d.autoSpeedUpEnabled, true)
    assert.equal(d.autoSpeedUpActive, false)
    assert.equal(d.accelerationState, 'stopped')
    assert.equal(d.speedUpStoppedReason, 'probe_no_positive_net_gain')
    assert.equal(d.failedSpeedProbes, 2)
    assert.equal(d.acceptedSpeedProbes || 0, 0)
    assert.equal(d.verifiedSpeedUps || 0, 0)
    assert.ok(d.peakConnections >= 16, JSON.stringify(d))
    assert.ok(d.lastSpeedProbe, JSON.stringify(d))
    assert.ok(d.lastSpeedProbe.speedGainRatio < d.lastSpeedProbe.requiredGainRatio, JSON.stringify(d.lastSpeedProbe))
  } finally { manager.dispose(); await server.close() }
})
