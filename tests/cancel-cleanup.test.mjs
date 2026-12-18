import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DownloadManager } from '../lib/downloader.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('engine: cancelling after the final file was materialised deletes that file', async () => {
  const payload = crypto.randomBytes(12 * 1024)
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'none' })
    res.end(payload)
  })
  await listenSafe(server, '127.0.0.1')
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-cancel-cleanup-'))
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  const manager = new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    multiConnectionMinSize: 1024 * 1024, requestTimeoutMs: 2500, segmentStallMs: 1200,
  })
  try {
    let cancelPromise = null
    let finalPath = null
    const originalFinalize = manager._verifyAndFinalizePart.bind(manager)
    manager._verifyAndFinalizePart = async function (task, ...args) {
      const result = await originalFinalize(task, ...args)
      finalPath = task._finalPath
      assert.equal(task._finalMaterialized, true, 'rename must mark the final artifact as owned by this run')
      assert.equal(fs.existsSync(finalPath), true, 'the materialised file must exist before cancel is requested')
      cancelPromise = manager.cancel(task.id)
      return result
    }
    const task = manager.submit(`http://127.0.0.1:${server.address().port}/materialised.bin`, { name: 'materialised.bin' })
    const deadline = Date.now() + 5000
    while (!cancelPromise && Date.now() < deadline) await delay(5)
    assert.ok(cancelPromise, 'finalisation hook should have requested cancellation')
    const cancelled = await cancelPromise
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(finalPath, path.join(dl, 'materialised.bin'))
    assert.equal(fs.existsSync(path.join(dl, 'materialised.bin')), false, 'cancelling must remove the downloaded file')
    assert.equal(fs.existsSync(task._partPath || ''), false, 'no partial file should remain after cancellation')
  } finally {
    manager.dispose()
    await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) })
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})
