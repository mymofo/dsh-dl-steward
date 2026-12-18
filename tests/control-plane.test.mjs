import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DownloadManager,
  parseHuggingFaceResolveUrl,
  parseNpmTarballUrl,
  parseStrongIntegrity,
  parsePypiArtifactUrl,
} from '../lib/downloader.js'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest('hex')
const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-control-')); tempDirs.push(dir); return dir }
async function makeManager(root, options = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl,
    stateDir: path.join(root, 'state'),
    allowPrivateNetwork: true,
    connections: 1,
    autoSpeedUp: false,
    minFreeBytes: 0,
    maxRetries: 0,
    multiConnectionMinSize: 64 * 1024,
    minSegmentSize: 64 * 1024,
    requestTimeoutMs: 5000,
    ...options,
  })
}
function serveRange(req, res, payload) {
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
    res.end(payload.subarray(start, end + 1))
  } else {
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' })
    res.end(payload)
  }
}
async function listen(server) {
  await listenSafe(server)
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

test('provider integrity: parsers, adoption, completion proof and mismatch rejection', async () => {
  const payload = crypto.randomBytes(180 * 1024)
  const server = http.createServer((req, res) => serveRange(req, res, payload))
  const base = await listen(server)
  const root = await tempDir()
  const good = await makeManager(root, { connections: 1 })
  try {
    const npm = parseNpmTarballUrl('https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz')
    assert.deepEqual(npm, { packageName: 'left-pad', version: '1.3.0', filename: 'left-pad-1.3.0.tgz' })
    assert.equal(parseNpmTarballUrl('https://registry.npmmirror.com/@scope/demo/-/demo-2.0.0-beta.1.tgz').packageName, '@scope/demo')
    assert.deepEqual(
      (() => { const h = parseHuggingFaceResolveUrl('https://huggingface.co/org/model/resolve/main/sub/file.gguf?download=true'); return h && [h.kind, h.repo, h.revision, h.filePath] })(),
      ['models', 'org/model', 'main', 'sub/file.gguf'],
    )
    assert.equal(parseHuggingFaceResolveUrl('https://huggingface.co/org/model/blob/main/file.gguf'), null)
    assert.equal(parseStrongIntegrity('sha512-' + crypto.createHash('sha512').update(payload).digest('base64')).algorithm, 'sha512')
    assert.deepEqual(parsePypiArtifactUrl('https://files.pythonhosted.org/packages/aa/bb/six-1.16.0-py2.py3-none-any.whl'), { name: 'six', version: '1.16.0', filename: 'six-1.16.0-py2.py3-none-any.whl' })

    const expected = sha512(payload)
    good._verifyProviderMetadata = async function (task) {
      if (task._providerMetadataChecked) return
      task._providerMetadataChecked = true
      this._adoptProviderIntegrity(task, 'sha512', expected, 'npm_registry_integrity')
      task._diagnostics.providerIntegrityStatus = 'metadata_verified'
    }
    const task = good.submit(base + '/demo-pkg/-/demo-pkg-1.0.0.tgz', { name: 'provider-good.tgz' })
    const final = (await good.wait(task.id, 5000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.equal(final.completionProof.integrity.algorithm, 'sha512')
    assert.equal(final.completionProof.integrity.expected, expected)
    assert.equal(final.completionProof.integrity.verified, true)
    assert.equal(final.diagnostics.providerIntegrityStatus, 'verified')
    assert.equal(sha512(await fsp.readFile(final.filePath)), expected)

    const conflictTask = { _diagnostics: {}, _expectedSha256: 'a'.repeat(64), _sha256Source: 'caller_sha256' }
    assert.throws(() => good._adoptProviderIntegrity(conflictTask, 'sha256', sha256(payload), 'pypi_project_digest'), (error) => error.code === 'STEWARD_INTEGRITY_CONFLICT')
    assert.match(conflictTask._providerIntegrityError, /校验冲突/)

    const bad = await makeManager(path.join(root, 'bad'), { connections: 1 })
    try {
      bad._verifyProviderMetadata = async function (task) {
        if (task._providerMetadataChecked) return
        task._providerMetadataChecked = true
        this._adoptProviderIntegrity(task, 'sha512', '0'.repeat(128), 'npm_registry_integrity')
      }
      const wrong = bad.submit(base + '/demo-pkg/-/demo-pkg-1.0.0.tgz', { name: 'provider-bad.tgz' })
      const failed = (await bad.wait(wrong.id, 5000)).tasks[0]
      assert.equal(failed.status, 'failed', JSON.stringify(failed))
      assert.equal(failed.errorCode, 'STEWARD_INTEGRITY_MISMATCH')
      assert.equal(failed.verified, false)
      assert.ok(String(failed.filePath || '').endsWith('provider-bad.tgz'))
      assert.equal(await fsp.stat(path.join(bad.defaultDir, 'provider-bad.tgz')).then(() => true, () => false), false)
    } finally { bad.dispose() }
  } finally { good.dispose(); await close(server) }
})

test('provider integrity: HuggingFace LFS oid is adopted as SHA-256, never a git blob id', async () => {
  const payload = crypto.randomBytes(1024)
  const digest = sha256(payload)
  const server = http.createServer((req, res) => {
    assert.match(req.url, /^\/api\/models\/org\/repo\/tree\/main\?recursive=true&expand=false$/)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify([
      { type: 'file', path: 'tiny.txt', oid: '0123456789abcdef0123456789abcdef01234567' },
      { type: 'file', path: 'weights.gguf', oid: 'fedcba9876543210fedcba9876543210fedcba98', lfs: { oid: digest, size: payload.length, pointerSize: 134 } },
    ]))
  })
  const base = await listen(server)
  const root = await tempDir()
  const manager = await makeManager(root, { huggingFaceMetadataBase: base })
  try {
    const lfsTask = { url: 'https://huggingface.co/org/repo/resolve/main/weights.gguf?download=true', _diagnostics: {} }
    await manager._verifyProviderMetadata(lfsTask)
    assert.equal(lfsTask._providerKind, 'huggingface')
    assert.deepEqual(lfsTask._expectedIntegrity, { algorithm: 'sha256', digestHex: digest, source: 'huggingface_lfs_oid' })
    assert.equal(lfsTask._expectedSha256, digest)
    assert.equal(lfsTask._diagnostics.providerIntegrityStatus, 'metadata_verified')

    const smallTask = { url: 'https://huggingface.co/org/repo/resolve/main/tiny.txt', _diagnostics: {} }
    await manager._verifyProviderMetadata(smallTask)
    assert.equal(smallTask._expectedIntegrity, undefined)
    assert.equal(smallTask._diagnostics.providerIntegrityStatus, 'unavailable')
  } finally { manager.dispose(); await close(server) }
})

test('host intelligence: 429 shrinks the budget and cooldown/intelligence survive restart', async () => {
  const root = await tempDir()
  const first = await makeManager(root, { sourceCooldownMs: 60000 })
  try {
    for (let i = 0; i < 3; i++) first._recordHostOutcome('rate.example', false, 'HTTP 429', 60000)
    const profile = first.getHostProfile('rate.example')
    assert.ok(profile.adaptiveLimit < 64, JSON.stringify(profile))
    assert.ok(profile.rateLimited429 === 3)
    assert.ok(first._hostCooldownRemaining('rate.example') > 0)
    await first.flushHostProfiles()
  } finally { first.dispose() }
  const second = await makeManager(root, { sourceCooldownMs: 60000 })
  try {
    const restored = second.getHostProfile('rate.example')
    assert.ok(restored && restored.adaptiveLimit < 64, JSON.stringify(restored))
    assert.equal(second._hostAdaptiveLimit('rate.example'), restored.adaptiveLimit)
    assert.ok(second._hostCooldownRemaining('rate.example') > 0)
    const before = restored.adaptiveLimit
    for (let i = 0; i < 24; i++) second._recordHostOutcome('rate.example', true)
    assert.ok(second.getHostProfile('rate.example').adaptiveLimit > before)
  } finally { second.dispose() }
})

test('hot reload: dispose hands an active task to disk and the next manager resumes it automatically', async () => {
  const payload = crypto.randomBytes(1024 * 1024 + 333)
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
    let pos = start
    const timer = setInterval(() => {
      if (res.destroyed || pos > end) { clearInterval(timer); if (!res.destroyed) res.end(); return }
      const len = Math.min(8 * 1024, end - pos + 1)
      res.write(payload.subarray(pos, pos + len))
      pos += len
      if (pos > end) { clearInterval(timer); res.end() }
    }, 8)
    res.on('close', () => clearInterval(timer))
  })
  const base = await listen(server)
  const root = await tempDir()
  const options = { connections: 1, resumeInterrupted: true, segmentStallMs: 2000, minSegmentBytesPerSec: 0 }
  const first = await makeManager(root, options)
  let id
  let second = null
  try {
    const task = first.submit(base + '/reload.bin', { name: 'reload.bin', sha256: sha256(payload) })
    id = task.id
    const raw = first.tasks.get(id)
    for (let i = 0; i < 400 && raw.received < 96 * 1024; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(raw.received >= 96 * 1024 && raw.received < payload.length, 'received=' + raw.received)
    first.dispose()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const saved = JSON.parse(await fsp.readFile(path.join(root, 'state', 'tasks.json'), 'utf8'))
    const entry = saved.tasks.find((item) => item.id === id)
    assert.equal(entry.status, 'paused')
    assert.equal(entry.resumeOnReload, true)

    second = await makeManager(root, options)
    const final = (await second.wait(id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.equal(final.received, payload.length)
    assert.equal(sha256(await fsp.readFile(final.filePath)), sha256(payload))
    assert.ok(final.attempts >= 2, 'reload should start a new attempt: ' + final.attempts)
  } finally {
    if (second) second.dispose()
    else { try { first.dispose() } catch { /* already disposed */ } }
    await close(server)
  }
})

test('tail hedge: a speculative final-range request takes over only after it has a complete body', async () => {
  const payload = crypto.randomBytes(4 * 1024 * 1024)
  const slowFrom = payload.length / 2
  const tailRequests = []
  const timers = new Set()
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    const start = match ? Number(match[1]) : 0
    let end = payload.length - 1
    if (match && match[2] !== '') end = Math.min(end, Number(match[2]))
    res.writeHead(match ? 206 : 200, {
      'content-length': end - start + 1,
      ...(match ? { 'content-range': 'bytes ' + start + '-' + end + '/' + payload.length } : {}),
      'accept-ranges': 'bytes',
      'content-type': 'application/octet-stream',
    })
    if (start < slowFrom) { res.end(payload.subarray(start, end + 1)); return }
    tailRequests.push(start)
    // The first two ranged requests are the two real workers (the original
    // slow segment and the tail created by rebalancing). Any later request
    // for the tail is a speculative hedge and responds quickly.
    const original = tailRequests.length <= 2
    if (!original) { res.end(payload.subarray(start, end + 1)); return }
    let pos = start
    const timer = setInterval(() => {
      if (res.destroyed || pos > end) { clearInterval(timer); timers.delete(timer); if (!res.destroyed) res.end(); return }
      const len = Math.min(8 * 1024, end - pos + 1)
      res.write(payload.subarray(pos, pos + len))
      pos += len
      if (pos > end) { clearInterval(timer); timers.delete(timer); res.end() }
    }, 180)
    timers.add(timer)
    res.on('close', () => { clearInterval(timer); timers.delete(timer) })
  })
  const base = await listen(server)
  const root = await tempDir()
  const manager = await makeManager(root, {
    connections: 2,
    tailHedgeEnabled: true,
    tailHedgeDelayMs: 150,
    tailHedgeSlowBps: 512 * 1024,
    tailHedgeMaxBytes: 8 * 1024 * 1024,
    tailHedgeMaxRatio: 1,
    segmentStallMs: 5000,
  })
  try {
    const task = manager.submit(base + '/hedge.bin', { name: 'hedge.bin', sha256: sha256(payload) })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    const d = final.diagnostics
    assert.equal(final.status, 'completed', JSON.stringify({ status: final.status, received: final.received, error: final.error, errorCode: final.errorCode, d }))
    assert.equal(final.verified, true)
    assert.equal(final.received, payload.length)
    assert.equal(sha256(await fsp.readFile(final.filePath)), sha256(payload))
    assert.ok((d.tailHedges || 0) >= 1, JSON.stringify(d))
    assert.ok((d.tailHedgeWins || 0) >= 1, JSON.stringify(d))
    assert.ok(tailRequests.length >= 2, JSON.stringify(tailRequests))
  } finally {
    manager.dispose()
    for (const timer of timers) clearInterval(timer)
    await close(server)
  }
})
