import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'

test('plugin install bridge: only its own cache is authorized outside user allowedRoots', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-plugin-cache-'))
  const downloads = path.join(base, 'Downloads')
  const cacheDir = path.join(base, '.dsh', 'dl-steward', 'plugin-cache')
  const otherDir = path.join(base, 'not-authorized')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(otherDir, { recursive: true })
  const payload = crypto.randomBytes(24 * 1024)
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/mymofo/dsh-github-desk/-/dsh-github-desk-0.2.1.tgz') {
      res.writeHead(404); res.end(); return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const { port } = server.address()
  const packageUrl = `http://127.0.0.1:${port}/mymofo/dsh-github-desk/-/dsh-github-desk-0.2.1.tgz`
  // Mirrors the real host defaults: the user has only authorized Downloads.
  const manager = new DownloadManager({
    defaultDir: downloads, allowedRoots: [downloads], persist: false,
    allowPrivateNetwork: true, autoSpeedUp: false, maxRetries: 0,
    minFreeBytes: 0, requestTimeoutMs: 5000,
  })
  t.after(async () => {
    manager.dispose()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(base, { recursive: true, force: true })
  })

  // Before the bridge touches its cache, neither the cache nor a neighboring
  // directory is implicitly writable through ordinary submit requests.
  for (const folder of [cacheDir, otherDir]) {
    assert.throws(() => manager.submit(packageUrl, { folder }), (error) => error.code === 'STEWARD_FOLDER_FORBIDDEN')
  }

  let originalInstalledSpec = ''
  const pluginManager = {
    async installBundle(spec) { originalInstalledSpec = spec; return { ok: true } },
  }
  const bridge = wrapPluginManager(pluginManager, manager, { cacheDir, registryBridge: false })
  t.after(() => bridge.dispose())
  const result = await pluginManager.installBundle(packageUrl, { integrity: 'sha512-' + crypto.createHash('sha512').update(payload).digest('base64') })
  const expected = result.stewardTakeover.localPath
  assert.equal(path.dirname(expected), cacheDir)
  assert.ok(path.basename(expected).endsWith('.tgz'))
  assert.notEqual(path.basename(expected), 'dsh-github-desk-0.2.1.tgz', 'cache names are content-addressed keys')
  assert.equal(originalInstalledSpec, expected)
  assert.equal(result.stewardTakeover.localPath, expected)
  assert.deepEqual(fs.readFileSync(expected), payload)

  // Publishing this one internal root must not widen user settings or allow
  // sibling/unrelated destination directories.
  assert.deepEqual(manager.allowedRoots, [downloads])
  assert.throws(() => manager.submit(packageUrl, { folder: otherDir }), (error) => error.code === 'STEWARD_FOLDER_FORBIDDEN')
})
