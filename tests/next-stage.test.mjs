import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager, isSignedRedirectUrl } from '../lib/downloader.js'

const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
})
async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-next-'))
  tempDirs.push(dir)
  return dir
}
async function makeManager(root, options = {}) {
  const downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  return new DownloadManager({
    defaultDir: downloads,
    stateDir: path.join(root, 'state'),
    allowPrivateNetwork: true,
    connections: 1,
    autoSpeedUp: false,
    minFreeBytes: 0,
    maxRetries: 0,
    multiConnectionMinSize: 64 * 1024,
    minSegmentSize: 32 * 1024,
    requestTimeoutMs: 5000,
    hfMirror: '', // test sets the local mirror explicitly below
    providerVerification: false,
    ...options,
  })
}
async function listen(server) {
  await listenSafe(server)
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

test('signed URL refresh: stale HuggingFace CDN redirect is re-resolved with the same Range', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  const ranges = []
  let token = 0
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/org/repo/resolve/main/model.bin') {
      token += 1
      const variant = String(token)
      res.writeHead(302, { location: '/signed/model.bin?token=' + variant + '&expires=short' })
      res.end()
      return
    }
    if (u.pathname === '/signed/model.bin') {
      ranges.push(String(req.headers.range || ''))
      // The first redirected signature is already stale. The retry issued by
      // the transparent refresh gets token=2 and succeeds.
      if (u.searchParams.get('token') === '1') {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('expired signature')
        return
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
      if (!m) {
        res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' })
        res.end(payload)
        return
      }
      const start = Number(m[1])
      const end = Math.min(payload.length - 1, Number(m[2]))
      res.writeHead(206, {
        'content-length': end - start + 1,
        'content-range': 'bytes ' + start + '-' + end + '/' + payload.length,
        'accept-ranges': 'bytes',
      })
      res.end(payload.subarray(start, end + 1))
      return
    }
    res.writeHead(404).end()
  })
  const base = await listen(server)
  const root = await tempDir()
  const manager = await makeManager(root, { hfMirror: base, connections: 2 })
  try {
    const url = 'https://huggingface.co/org/repo/resolve/main/model.bin?download=true'
    const task = manager.submit(url, { name: 'refreshed.bin' })
    const final = (await manager.wait(task.id, 5000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.error, null)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.diagnostics.signedUrlRefreshes, 1)
    assert.equal(final.diagnostics.lastSignedUrlRefreshStatus, 403)
    assert.match(final.diagnostics.lastSignedUrlRefreshHost, /^127\.0\.0\.1:\d+$/)
    // First signed request failed; the refreshed request kept the exact same
    // request headers (including whatever Range the caller had supplied).
    assert.ok(ranges.length >= 2)
    assert.match(ranges[0], /^bytes=\d+-\d+$/)
    assert.equal(ranges[1], ranges[0])
    assert.ok(token >= 2)
  } finally {
    manager.dispose()
    await close(server)
  }
})

test('signed URL refresh: disabled budget never retries a stale signature', async () => {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/org/repo/resolve/main/model.bin') {
      res.writeHead(302, { location: '/signed/model.bin?token=stale&expires=1' })
      res.end()
      return
    }
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('expired signature')
  })
  const base = await listen(server)
  const root = await tempDir()
  const manager = await makeManager(root, { hfMirror: base, signedUrlMaxRefreshes: 0 })
  try {
    const task = manager.submit('https://huggingface.co/org/repo/resolve/main/model.bin', { name: 'no-refresh.bin' })
    const final = (await manager.wait(task.id, 5000)).tasks[0]
    assert.equal(final.status, 'failed')
    assert.equal(final.errorCode, 'STEWARD_HTTP_ACCESS')
    assert.equal(final.diagnostics.signedUrlRefreshes, 0)
  } finally {
    manager.dispose()
    await close(server)
  }
})

test('signed redirect classifier only treats changed signed-looking URLs as refreshable', () => {
  assert.equal(isSignedRedirectUrl('https://huggingface.co/a/b/resolve/main/x', 'https://cas-bridge.xethub.hf.co/x?X-Amz-Signature=abc'), true)
  assert.equal(isSignedRedirectUrl('https://huggingface.co/a/b/resolve/main/x', 'https://huggingface.co/a/b/resolve/main/x'), false)
  assert.equal(isSignedRedirectUrl('https://huggingface.co/a/b/resolve/main/x', 'https://cdn.example/x'), true)
  assert.equal(isSignedRedirectUrl('not-a-url', 'https://cdn.example/x?token=1'), false)
})
