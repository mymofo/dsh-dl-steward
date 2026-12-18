import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { createStewardSdk } from '../lib/sdk.js'

const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
})
async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-multi-src-'))
  tempDirs.push(dir)
  return dir
}
async function listen(server) {
  await listenSafe(server)
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}
function rangeServer(payload, onRange, { delayMs = 0, sizeDelta = 0, reject = false } = {}) {
  return http.createServer((req, res) => {
    if (reject) { res.writeHead(503).end('unavailable'); return }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
    if (!m) { res.writeHead(200, { 'content-length': payload.length }); res.end(payload); return }
    const start = Number(m[1]), end = Math.min(payload.length - 1, Number(m[2]))
    onRange?.(start, end, req)
    res.writeHead(206, {
      'content-length': end - start + 1, 'accept-ranges': 'bytes',
      'content-range': 'bytes ' + start + '-' + end + '/' + (payload.length + sizeDelta),
    })
    const body = payload.subarray(start, end + 1)
    if (!delayMs) { res.end(body); return }
    let off = 0
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return }
      const next = Math.min(body.length, off + 4096)
      res.write(body.subarray(off, next))
      off = next
      if (off >= body.length) { clearInterval(timer); res.end() }
    }, delayMs)
    res.on('close', () => clearInterval(timer))
  })
}

test('cross-origin parallel segments require SHA-256, combine both sources and verify the whole file', async () => {
  const payload = crypto.randomBytes(512 * 1024)
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const primary = { ranges: 0, bytes: 0 }
  const alternate = { ranges: 0, bytes: 0 }
  const a = rangeServer(payload, (s, e) => { primary.ranges += 1; primary.bytes += e - s + 1 }, { delayMs: 25 })
  const b = rangeServer(payload, (s, e) => { alternate.ranges += 1; alternate.bytes += e - s + 1 }, { delayMs: 1 })
  const baseA = await listen(a), baseB = await listen(b)
  const root = await tempDir(), downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  const manager = new DownloadManager({ defaultDir: downloads, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 5000, providerVerification: false, tailHedgeEnabled: false, multiConnectionMinSize: 256 * 1024 })
  const sdk = createStewardSdk(manager, { caller: 'dual-source-test' })
  try {
    const final = await sdk.download({
      url: baseA + '/model.bin', alternateUrls: [baseB + '/model.bin'], parallelSources: true, sha256,
      connections: 4, name: 'dual-source.bin',
    })
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(primary.ranges > 0 && alternate.ranges > 0, 'both origins must serve segments: ' + JSON.stringify({ primary, alternate, diag: final.diagnostics }))
    assert.ok(primary.bytes > 0 && alternate.bytes > 0)
    assert.equal(final.diagnostics.parallelSources, 2)
    assert.ok(final.diagnostics.parallelSourceRequests > 0)
  } finally {
    sdk.dispose(); manager.dispose(); await close(a); await close(b)
  }
})

test('parallelSources is ignored without a caller SHA-256; a bad alternate falls back to primary and still verifies', async () => {
  const payload = crypto.randomBytes(384 * 1024)
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const primary = rangeServer(payload, () => {})
  const alternate = rangeServer(payload, () => {})
  const baseA = await listen(primary), baseB = await listen(alternate)
  const root = await tempDir(), downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  const manager = new DownloadManager({ defaultDir: downloads, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 5000, providerVerification: false, tailHedgeEnabled: false, multiConnectionMinSize: 256 * 1024 })
  try {
    const noSha = await createStewardSdk(manager).download({ url: baseA + '/x.bin', alternateUrls: [baseB + '/x.bin'], parallelSources: true, connections: 4, name: 'no-sha.bin' })
    assert.equal(noSha.status, 'completed')
    assert.equal(noSha.verified, false)
    assert.equal(noSha.diagnostics.parallelSources || 0, 0)
  } finally { manager.dispose(); await close(alternate) }

  const bad = rangeServer(payload, () => {}, { sizeDelta: 1024 })
  const baseBad = await listen(bad)
  const manager2 = new DownloadManager({ defaultDir: downloads, stateDir: path.join(root, 'state2'), allowPrivateNetwork: true, connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 5000, providerVerification: false, tailHedgeEnabled: false, multiConnectionMinSize: 256 * 1024 })
  try {
    const final = await createStewardSdk(manager2).download({ url: baseA + '/x.bin', alternateUrls: [baseBad + '/x.bin'], parallelSources: true, sha256, connections: 4, name: 'bad-alt.bin' })
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(final.diagnostics.parallelSourceFallbacks > 0, JSON.stringify(final.diagnostics))
    assert.match(final.diagnostics.lastParallelSourceFallback.code, /STEWARD_ALT_SOURCE|STEWARD_RANGE/)
  } finally { manager2.dispose(); await close(bad); await close(primary) }
})
