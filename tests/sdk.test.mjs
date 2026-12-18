import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { createStewardSdk, StewardSdkError } from '../lib/sdk.js'

const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
})
async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-sdk-'))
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

test('public plugin SDK: submit/download are labelled, stream progress and verify SHA-256', async () => {
  const payload = crypto.randomBytes(80 * 1024)
  const digest = crypto.createHash('sha256').update(payload).digest('hex')
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
    if (m) {
      const start = Number(m[1]), end = Math.min(payload.length - 1, Number(m[2]))
      res.writeHead(206, { 'content-length': end - start + 1, 'content-range': 'bytes ' + start + '-' + end + '/' + payload.length, 'accept-ranges': 'bytes' })
      res.end(payload.subarray(start, end + 1))
    } else {
      res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' })
      res.end(payload)
    }
  })
  const base = await listen(server)
  const root = await tempDir()
  const downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  const manager = new DownloadManager({ defaultDir: downloads, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 2, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 5000, providerVerification: false })
  const sdk = createStewardSdk(manager, { caller: 'demo-plugin' })
  try {
    const progress = []
    const final = await sdk.download({ url: base + '/file.bin', name: 'sdk-success.bin', sha256: digest, onProgress: (task) => progress.push(task.status) })
    assert.equal(final.status, 'completed')
    assert.equal(final.verified, true)
    assert.equal(final.origin.kind, 'plugin_sdk')
    assert.match(final.origin.label, /demo-plugin/)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(progress.length > 0)
    assert.deepEqual(sdk.get(final.id).id, final.id)
    assert.equal(sdk.list().some((task) => task.id === final.id), true)
    assert.equal(sdk.version, 1)
  } finally {
    sdk.dispose()
    manager.dispose()
    await close(server)
  }
})

test('public plugin SDK: bound callers reject checksum failures with task evidence; AbortSignal cancels', async () => {
  const payload = crypto.randomBytes(64 * 1024)
  const server = http.createServer((req, res) => {
    if (req.url === '/slow.bin') {
      res.writeHead(200, { 'content-length': 10_000_000, 'accept-ranges': 'none' })
      const chunk = Buffer.alloc(4096)
      const timer = setInterval(() => { if (!res.destroyed) res.write(chunk) }, 25)
      res.on('close', () => clearInterval(timer))
      return
    }
    res.writeHead(200, { 'content-length': payload.length })
    res.end(payload)
  })
  const base = await listen(server)
  const root = await tempDir()
  const downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  const manager = new DownloadManager({ defaultDir: downloads, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 5000, providerVerification: false })
  const sdk = createStewardSdk(manager, { caller: 'parent-plugin' }).bind('pdf-adapter')
  try {
    await assert.rejects(
      sdk.download(base + '/bad.bin', { name: 'bad.bin', sha256: '0'.repeat(64) }),
      (error) => error instanceof StewardSdkError && /SHA-256|摘要|校验/.test(error.message) && error.task && error.task.status === 'failed',
    )
    assert.equal(await fsp.access(path.join(downloads, 'bad.bin')).then(() => true, () => false), false)

    const controller = new AbortController()
    const pending = sdk.download({ url: base + '/slow.bin', name: 'cancelled.bin', signal: controller.signal, onProgress: () => { controller.abort() } })
    await assert.rejects(pending, (error) => error instanceof StewardSdkError && error.code === 'STEWARD_SDK_ABORTED' && ['cancelled', 'failed'].includes(error.task?.status))
    const tasks = manager.list()
    assert.equal(tasks.length, 2)
    assert.match(tasks[1].origin.label, /pdf-adapter/)
    assert.equal(tasks[1].origin.kind, 'plugin_sdk')
  } finally {
    sdk.dispose()
    manager.dispose()
    await close(server)
  }
})
