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
import { createPluginDownloadBroker } from '../lib/plugin-download-broker.js'

async function makeDirLink(t, target, link) {
  await fsp.mkdir(path.dirname(link), { recursive: true })
  try {
    await fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
      t.skip('directory junction unavailable: ' + error.code)
      return false
    }
    throw error
  }
}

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
  let installedBytes = null
  const pluginManager = {
    async installBundle(spec) {
      originalInstalledSpec = spec
      installedBytes = await fsp.readFile(spec)
      return { ok: true }
    },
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
  assert.deepEqual(installedBytes, payload, 'installer reads the verified cache tarball')
  assert.equal(await fsp.readFile(expected).then(() => true, (error) => error.code), 'ENOENT',
    'cache tarball is auto-deleted after the install completes')
  assert.equal(manager.list().length, 0, 'plugin_manager task record is auto-cleaned')

  // Publishing this one internal root must not widen user settings or allow
  // sibling/unrelated destination directories.
  assert.deepEqual(manager.allowedRoots, [downloads])
  assert.throws(() => manager.submit(packageUrl, { folder: otherDir }), (error) => error.code === 'STEWARD_FOLDER_FORBIDDEN')
})

test('plugin install bridge: resolves a junctioned ~/.dsh cache before submitting plugin downloads', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-plugin-cache-junction-'))
  const downloads = path.join(base, 'Downloads')
  const realDsh = path.join(base, 'real-drive', '.dsh')
  const linkedDsh = path.join(base, 'c-drive', '.dsh')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(realDsh, { recursive: true })
  if (!await makeDirLink(t, realDsh, linkedDsh)) {
    await fsp.rm(base, { recursive: true, force: true })
    return
  }
  const cacheDir = path.join(linkedDsh, 'dl-steward', 'plugin-cache')
  const realCacheDir = path.join(realDsh, 'dl-steward', 'plugin-cache')
  const payload = crypto.randomBytes(16 * 1024)
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/mymofo/dsh-github-desk/-/dsh-github-desk-0.2.1.tgz') {
      res.writeHead(404); res.end(); return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const packageUrl = `http://127.0.0.1:${server.address().port}/mymofo/dsh-github-desk/-/dsh-github-desk-0.2.1.tgz`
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
  let installedSpec = ''
  let installedBytes = null
  const pluginManager = {
    async installBundle(spec) {
      installedSpec = spec
      installedBytes = await fsp.readFile(spec)
      return { ok: true }
    },
  }
  const bridge = wrapPluginManager(pluginManager, manager, { cacheDir, registryBridge: false })
  t.after(() => bridge.dispose())
  const integrity = 'sha512-' + crypto.createHash('sha512').update(payload).digest('base64')
  const result = await pluginManager.installBundle(packageUrl, { integrity })
  const installed = result.stewardTakeover.localPath
  assert.equal(path.dirname(installed), realCacheDir)
  assert.equal(installedSpec, installed)
  assert.deepEqual(installedBytes, payload)
  assert.equal(await fsp.readFile(installed).then(() => true, (error) => error.code), 'ENOENT',
    'junction-resolved cache tarball is auto-deleted after install')
  assert.equal(manager.list().length, 0, 'plugin_manager task record is auto-cleaned')
})

test('plugin download broker: resolves a junctioned authorized cache root before checking the target', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-broker-junction-'))
  const downloads = path.join(base, 'Downloads')
  const realDsh = path.join(base, 'real-drive', '.dsh')
  const linkedDsh = path.join(base, 'c-drive', '.dsh')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(realDsh, { recursive: true })
  if (!await makeDirLink(t, realDsh, linkedDsh)) {
    await fsp.rm(base, { recursive: true, force: true })
    return
  }
  const payload = crypto.randomBytes(12 * 1024)
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const url = `http://127.0.0.1:${server.address().port}/tool.zip`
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
  const authorized = path.join(linkedDsh, 'drawai-ffmpeg')
  const realAuthorized = path.join(realDsh, 'drawai-ffmpeg')
  const broker = createPluginDownloadBroker(manager, { authorizedRoots: [authorized] })
  const result = await broker.download({ url, to: path.join(authorized, 'tool.zip') })
  assert.equal(result.ok, true)
  assert.equal(result.path, path.join(realAuthorized, 'tool.zip'))
  assert.equal(result.outputFolder, realAuthorized)
  assert.deepEqual(await fsp.readFile(path.join(realAuthorized, 'tool.zip')), payload)
  await assert.rejects(broker.download({ url, to: path.join(linkedDsh, 'outside', 'bad.zip') }),
    (error) => error.code === 'GHD_BAD_DESTINATION')
})
