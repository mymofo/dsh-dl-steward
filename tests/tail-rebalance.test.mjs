import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// Small deterministic model of GHD's tail stealing: the final quarter of the
// file is served slowly per connection, while every other range is fast. Once
// the fast workers finish they must split the slow remaining range and keep
// helping, rather than leaving a single connection to drain the tail alone.
test('tail rebalance: finished workers split a slow range without increasing configured concurrency', async () => {
  const payload = crypto.randomBytes(8 * 1024 * 1024 + 123)
  const slowFrom = Math.floor(payload.length * 0.75)
  const requests = []
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    let start = 0
    let end = payload.length - 1
    if (match) {
      start = Number(match[1])
      if (match[2] !== '') end = Math.min(end, Number(match[2]))
    }
    if (match) {
      res.writeHead(206, {
        'content-length': end - start + 1,
        'content-range': 'bytes ' + start + '-' + end + '/' + payload.length,
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
      })
    } else {
      res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' })
    }
    const slow = start >= slowFrom
    requests.push({ start, end, slow })
    let pos = start
    const chunkBytes = 32 * 1024
    const send = () => {
      if (res.destroyed || pos > end) return false
      const len = Math.min(chunkBytes, end - pos + 1)
      res.write(payload.subarray(pos, pos + len))
      pos += len
      if (pos > end) { res.end(); return false }
      return true
    }
    send()
    if (pos <= end) {
      const timer = setInterval(() => { if (!send()) clearInterval(timer) }, slow ? 40 : 5)
      res.on('close', () => clearInterval(timer))
    }
  })
  await listenSafe(server)
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-tail-'))
  const manager = new DownloadManager({
    defaultDir: path.join(root, 'downloads'),
    stateDir: path.join(root, 'state'),
    allowPrivateNetwork: true,
    connections: 4,
    autoSpeedUp: false,
    minFreeBytes: 0,
    maxRetries: 0,
    multiConnectionMinSize: 64 * 1024,
    minSegmentSize: 64 * 1024,
    requestTimeoutMs: 5000,
    autoSpeedMinSegmentBytes: 64 * 1024,
  })
  try {
    const task = manager.submit('http://127.0.0.1:' + server.address().port + '/tail.bin', { name: 'tail.bin', sha256: sha256(payload) })
    const final = (await manager.wait(task.id, 10000)).tasks[0]
    const d = final.diagnostics
    assert.equal(final.status, 'completed', JSON.stringify({ status: final.status, received: final.received, error: final.error, d }))
    assert.equal(final.verified, true)
    assert.equal(final.received, payload.length)
    assert.equal(sha256(await fsp.readFile(final.filePath)), sha256(payload))
    assert.equal(d.autoSpeedUpEnabled, false)
    assert.ok((d.tailRebalances || 0) > 0, JSON.stringify(d))
    assert.ok((d.peakConnections || 0) <= 4, JSON.stringify(d))
    assert.ok(requests.filter((r) => r.slow).length > 1, JSON.stringify(requests.filter((r) => r.slow)))
  } finally {
    manager.dispose()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

test('tail rebalance: resume re-splits a single unfinished range back up to the configured concurrency', async () => {
  const payload = crypto.randomBytes(6 * 1024 * 1024 + 17)
  let ranges = 0
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    let start = 0
    let end = payload.length - 1
    if (match) {
      ranges += 1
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
      const len = Math.min(64 * 1024, end - pos + 1)
      res.write(payload.subarray(pos, pos + len))
      pos += len
      if (pos > end) { clearInterval(timer); res.end() }
    }, 5)
    res.on('close', () => clearInterval(timer))
  })
  await listenSafe(server)
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-resume-fanout-'))
  const manager = new DownloadManager({
    defaultDir: path.join(root, 'downloads'),
    stateDir: path.join(root, 'state'),
    allowPrivateNetwork: true,
    connections: 1,
    autoSpeedUp: false,
    minFreeBytes: 0,
    maxRetries: 0,
    multiConnectionMinSize: 64 * 1024,
    minSegmentSize: 64 * 1024,
    requestTimeoutMs: 5000,
    autoSpeedMinSegmentBytes: 64 * 1024,
  })
  try {
    const task = manager.submit('http://127.0.0.1:' + server.address().port + '/resume.bin', { name: 'resume.bin', sha256: sha256(payload) })
    const raw = manager.tasks.get(task.id)
    for (let i = 0; i < 200 && raw.received < 512 * 1024; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    manager.pause(task.id)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.ok(raw.received > 0 && raw.received < payload.length)
    // Same persisted situation as the live task: configured for four
    // connections, the prefix is complete, but only one large unfinished
    // range survived the pause. Extend the part to its preallocated size.
    const prefix = raw.received
    await fsp.truncate(raw._partPath, payload.length)
    raw._connections = 4; raw._activeConnections = 0; raw.size = payload.length; raw._sizeVerified = true
    raw._segments = [
      { index: 0, start: 0, end: prefix - 1, received: prefix, done: true },
      { index: 1, start: prefix, end: payload.length - 1, received: 0, done: false },
    ]
    ranges = 0
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify({ status: final.status, received: final.received, error: final.error }))
    assert.equal(final.verified, true)
    assert.equal(sha256(await fsp.readFile(final.filePath)), sha256(payload))
    assert.ok((final.diagnostics.peakConnections || 0) >= 4, JSON.stringify(final.diagnostics))
    assert.ok(ranges >= 5, 'resume should keep the already downloaded prefix and issue four new tail ranges: ' + ranges)
  } finally {
    manager.dispose()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})
