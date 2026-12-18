import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DownloadManager } from '../lib/downloader.js'
import { GHD_BROKER_SYMBOL, installPluginDownloadBroker } from '../lib/plugin-download-broker.js'
import { HOST_FETCH_STATE, installHostFetchTakeover } from '../lib/host-fetch-takeover.js'
import { inspectGhdPlugin } from '../lib/conflict.js'
import { __testing as stewardTesting } from '../index.js'
import { loadSettings, updateSettings } from '../lib/settings.js'
import { analyzeCommand } from '../lib/policy.js'

const { settingsPayload } = stewardTesting
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-cross-plugin-')); tempDirs.push(dir); return dir }
async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server)
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}
async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    multiConnectionMinSize: 1024 * 1024, minSegmentSize: 1024 * 1024,
    requestTimeoutMs: 3000, segmentStallMs: 1500, ...extra,
  })
}
async function waitFor(predicate, timeoutMs = 6000, stepMs = 10) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await predicate()
    if (value) return value
    await delay(stepMs)
  }
  throw new Error('waitFor timed out')
}

test('settings: GHD presence controls disableGhd availability without rewriting stored preference', async () => {
  assert.deepEqual(await inspectGhdPlugin(null), { available: false, installed: null, enabled: null, error: '' })
  assert.deepEqual(await inspectGhdPlugin({ listPlugins: async () => [{ moduleName: 'dsh-other' }] }), { available: true, installed: false, enabled: false, error: '' })
  assert.deepEqual(await inspectGhdPlugin({ listPlugins: async () => [{ moduleName: 'dsh-ghd-freedownload', enabled: false }] }), { available: true, installed: true, enabled: false, error: '' })
  const errored = await inspectGhdPlugin({ listPlugins: async () => { throw new Error('registry unavailable') } })
  assert.equal(errored.available, true)
  assert.equal(errored.installed, null)
  assert.match(errored.error, /registry unavailable/)

  const root = await tempDir(); const manager = await makeManager(root)
  try {
    updateSettings(manager, { disableGhd: true })
    manager.__stewardInspectGhd = async () => ({ available: true, installed: false, enabled: false, error: '' })
    const missing = await settingsPayload(manager, 'csrf')
    assert.equal(missing.csrfToken, 'csrf')
    assert.equal(missing.settings.disableGhd, false)
    assert.equal(missing.ghd.installed, false)
    assert.equal(manager.__stewardDisableGhd, true, 'display override must not mutate stored/live preference')
    manager.__stewardInspectGhd = async () => ({ available: true, installed: true, enabled: true, error: '' })
    const installed = await settingsPayload(manager, 'csrf')
    assert.equal(installed.settings.disableGhd, true)
    assert.equal(installed.ghd.installed, true)
    manager.__stewardInspectGhd = async () => ({ available: false, installed: null, enabled: null, error: '' })
    const unknown = await settingsPayload(manager, 'csrf')
    assert.equal(unknown.settings.disableGhd, true)
    assert.equal(unknown.ghd.available, false)
  } finally { manager.dispose() }
})

test('settings: installed-GHD default turns on for legacy implicit false; explicit opt-out still persists', async () => {
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    updateSettings(manager, { disableGhd: false })
    const file = path.join(path.dirname(manager.stateFile), 'settings.json')
    const legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete legacy.disableGhdExplicit
    legacy.disableGhd = false
    fs.writeFileSync(file, JSON.stringify(legacy, null, 2), 'utf8')
    const migrated = loadSettings(manager)
    assert.equal(migrated.disableGhd, true)
    assert.equal(migrated.disableGhdExplicit, false)
    assert.equal(manager.__stewardDisableGhd, true)

    updateSettings(manager, { disableGhd: false })
    const optedOut = loadSettings(manager)
    assert.equal(optedOut.disableGhd, false)
    assert.equal(optedOut.disableGhdExplicit, true)
    assert.equal(manager.__stewardDisableGhd, false)
  } finally { manager.dispose() }
})

test('guard: plain upload commands are allowed, downloads and disguised commands remain blocked', () => {
  const uploads = [
    'curl -F "file=@report.zip" https://upload.example.org/upload',
    'curl --upload-file report.zip https://upload.example.org/files/report.zip',
    'curl -X POST -d "hello=world" https://api.example.org/submit',
    'Invoke-WebRequest -Uri https://upload.example.org/api -Method Post -InFile report.zip',
    `python -c "import requests; requests.post('https://upload.example.org/api', data={'x': 1})"`,
    `node -e "fetch('https://upload.example.org/api',{method:'POST',headers:{'x-test':'1'},body:'hello'}).then(r=>console.log(r.status))"`,
  ]
  for (const command of uploads) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
  }
  const downloadsOrMixed = [
    'curl -F "file=@report.zip" https://upload.example.org/upload -o response.txt',
    'curl --upload-file report.zip https://upload.example.org/files/report.zip -o out.html',
    'Invoke-WebRequest -Uri https://example.org/download -Method Post -InFile report.zip -OutFile result.bin',
    'curl https://example.org/file.zip',
    `& 'ghd' add https://example.org/file.zip`,
    `Invoke-WebRequest -Uri https://example.org/file.zip -OutFile x.zip`,
  ]
  for (const command of downloadsOrMixed) {
    assert.equal(analyzeCommand(command).blocked, true, command + ' -> ' + JSON.stringify(analyzeCommand(command)))
  }
})

test('broker: DrawAI-compatible symbol download goes through Steward, emits progress, and restores previous broker', async () => {
  const payload = crypto.randomBytes(180 * 1024)
  let seenHeader = ''
  const srv = await startServer((req, res) => {
    seenHeader = String(req.headers['x-test-broker'] || '')
    res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/zip', etag: '"broker-v1"' })
    res.write(payload.subarray(0, 32 * 1024))
    setTimeout(() => { if (!res.destroyed) res.end(payload.subarray(32 * 1024)) }, 120)
  })
  const root = await tempDir(); const manager = await makeManager(root)
  const hadPrevious = Object.prototype.hasOwnProperty.call(globalThis, GHD_BROKER_SYMBOL)
  const previous = globalThis[GHD_BROKER_SYMBOL]
  const oldBroker = { version: 1, provider: 'previous-broker', download: async () => ({ ok: true, provider: 'previous' }) }
  globalThis[GHD_BROKER_SYMBOL] = oldBroker
  const dispose = installPluginDownloadBroker(manager)
  try {
    const broker = globalThis[GHD_BROKER_SYMBOL]
    assert.equal(broker.version, 1)
    assert.equal(broker.provider, 'dsh-dl-steward')
    assert.ok(Object.isFrozen(broker))
    const to = path.join(root, 'external-tool-cache', 'drawai-demo.zip')
    const progress = []
    const result = await broker.download({
      url: srv.url + '/optional-dependency.zip', to, headers: ['X-Test-Broker: accepted'],
      onProgress: (p) => progress.push(p),
    })
    assert.deepEqual({ ok: result.ok, status: result.status, path: result.path, name: result.name, outputFolder: result.outputFolder, bytes: result.bytes },
      { ok: true, status: 'completed', path: to, name: 'drawai-demo.zip', outputFolder: path.dirname(to), bytes: payload.length })
    assert.deepEqual(await fsp.readFile(to), payload)
    assert.equal(seenHeader, 'accepted')
    assert.ok(progress.length > 0)
    assert.ok(progress.every((p) => Object.isFrozen(p)))
    assert.ok(progress.some((p) => p.phase === 'completed'))
    assert.equal(manager.get(result.taskId).status, 'completed')
    assert.equal(manager.get(result.taskId).filePath, to)
  } finally {
    dispose()
    assert.equal(globalThis[GHD_BROKER_SYMBOL], oldBroker)
    manager.dispose(); await srv.close()
    if (hadPrevious) globalThis[GHD_BROKER_SYMBOL] = previous
    else { try { delete globalThis[GHD_BROKER_SYMBOL] } catch { /* ignore */ } }
  }
})

const DRAWAI_BROKER = 'C:/Users/Administrator/.dsh/profiles/desktop/node_modules/dsh-drawai/lib/ghd-broker.js'
test('broker: real installed DrawAI ghdDownload resolves the Steward broker without changing DrawAI', { skip: !fs.existsSync(DRAWAI_BROKER) }, async () => {
  const drawai = await import(pathToFileURL(DRAWAI_BROKER).href)
  const payload = Buffer.from('real DrawAI broker consumer payload')
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream', etag: '"drawai-v1"' })
    res.end(payload)
  })
  const root = await tempDir(); const manager = await makeManager(root)
  const hadPrevious = Object.prototype.hasOwnProperty.call(globalThis, GHD_BROKER_SYMBOL)
  const previous = globalThis[GHD_BROKER_SYMBOL]
  try { delete globalThis[GHD_BROKER_SYMBOL] } catch { /* ignore */ }
  const dispose = installPluginDownloadBroker(manager)
  try {
    assert.equal(drawai.ghdBroker()?.provider, 'dsh-dl-steward')
    const to = path.join(root, 'drawai-ffmpeg-cache', 'ffmpeg-test.zip')
    const result = await drawai.ghdDownload({ url: srv.url + '/ffmpeg-test.zip', to })
    assert.equal(result.ok, true)
    assert.equal(result.path, to)
    assert.equal(result.bytes, payload.length)
    assert.deepEqual(await fsp.readFile(to), payload)
    assert.equal(manager.get(result.taskId).status, 'completed')
  } finally {
    dispose(); manager.dispose(); await srv.close()
    if (hadPrevious) globalThis[GHD_BROKER_SYMBOL] = previous
    else { try { delete globalThis[GHD_BROKER_SYMBOL] } catch { /* ignore */ } }
  }
})

test('broker: failure and timeout remove owned task and never leave a target file', async () => {
  const srv = await startServer((req, res) => {
    if (req.url === '/missing.zip') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('missing'); return }
    res.writeHead(200, { 'content-length': 1024 * 1024, 'content-type': 'application/octet-stream', etag: '"slow-v1"' })
    const timer = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(1024)); }, 30)
    req.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root)
  const dispose = installPluginDownloadBroker(manager)
  try {
    const broker = globalThis[GHD_BROKER_SYMBOL]
    const failedPath = path.join(root, 'owned-fail', 'missing.zip')
    await assert.rejects(broker.download({ url: srv.url + '/missing.zip', to: failedPath }), (error) => {
      assert.equal(error.code, 'GHD_DOWNLOAD_FAILED')
      assert.equal(error.status, 'failed')
      return true
    })
    assert.equal(fs.existsSync(failedPath), false)
    assert.deepEqual(manager.list(), [])
    const slowPath = path.join(root, 'owned-timeout', 'slow.zip')
    await assert.rejects(broker.download({ url: srv.url + '/slow.zip', to: slowPath, timeoutMs: 120 }), (error) => {
      assert.equal(error.code, 'GHD_DOWNLOAD_TIMEOUT')
      return true
    })
    assert.equal(fs.existsSync(slowPath), false)
    assert.deepEqual(manager.list(), [])
    const leftovers = (await fsp.readdir(path.dirname(slowPath))).filter((name) => name.includes('steward'))
    assert.deepEqual(leftovers, [])
  } finally { dispose(); manager.dispose(); await srv.close() }
})

test('broker: abort cancels the Steward task and preserves an existing target file', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': 1024 * 1024, 'content-type': 'application/octet-stream', etag: '"abort-v1"' })
    const timer = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(2048)); }, 25)
    req.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root)
  const dispose = installPluginDownloadBroker(manager)
  try {
    const broker = globalThis[GHD_BROKER_SYMBOL]
    const dir = path.join(root, 'owned-abort'); await fsp.mkdir(dir, { recursive: true })
    const to = path.join(dir, 'existing.bin')
    await fsp.writeFile(to, 'original-content')
    const controller = new AbortController()
    let submitted = false
    await assert.rejects(broker.download({
      url: srv.url + '/existing.bin', to, signal: controller.signal,
      onProgress: (p) => { if (p.phase === 'downloading' && !submitted) { submitted = true; controller.abort('stop-test') } },
    }), (error) => {
      assert.equal(error.name, 'AbortError')
      assert.equal(error.code, 'ABORT_ERR')
      return true
    })
    assert.equal(await fsp.readFile(to, 'utf8'), 'original-content')
    assert.deepEqual(manager.list(), [])
    assert.deepEqual((await fsp.readdir(dir)).filter((name) => name.includes('steward')), [])
  } finally { dispose(); manager.dispose(); await srv.close() }
})

test('host fetch: external direct file GET is backed by Steward while API POST and JSON calls stay native', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  let binaryRequests = 0
  let sawEncoding = ''
  let sawHeader = ''
  const srv = await startServer((req, res) => {
    if (req.url === '/api/info') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
    if (req.method === 'POST') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('uploaded'); return }
    if (req.url === '/slow-runtime.bin') {
      res.writeHead(200, { 'content-length': 1024 * 1024, 'content-type': 'application/octet-stream', etag: '"slow-fetch"' })
      const timer = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(2048)); }, 25)
      req.on('close', () => clearInterval(timer))
      return
    }
    binaryRequests += 1
    sawEncoding = String(req.headers['accept-encoding'] || '')
    sawHeader = String(req.headers['x-test-fetch'] || '')
    res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/zip', etag: '"fetch-zip-v1"' })
    res.end(payload)
  })
  const root = await tempDir(); const manager = await makeManager(root)
  const originalFetch = globalThis.fetch
  const dispose = installHostFetchTakeover(manager, { allowLoopback: true })
  try {
    assert.notEqual(globalThis.fetch, originalFetch)
    assert.equal(globalThis.fetch.__stewardFetchTakeover, true)
    const response = await globalThis.fetch(srv.url + '/runtime-component.zip', { headers: { 'X-Test-Fetch': 'taken-over', 'Accept-Encoding': 'gzip' } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    const taskId = response.headers.get('x-steward-task-id')
    assert.ok(taskId)
    assert.equal(response.url, srv.url + '/runtime-component.zip')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload)
    assert.equal(binaryRequests, 1)
    assert.equal(sawHeader, 'taken-over')
    assert.equal(sawEncoding.includes('gzip'), false)
    const task = manager.get(taskId)
    assert.equal(task.status, 'completed')
    assert.equal(task.filePath, path.join(manager.defaultDir, 'runtime-component.zip'))
    assert.deepEqual(await fsp.readFile(task.filePath), payload)

    const api = await globalThis.fetch(srv.url + '/api/info')
    assert.deepEqual(await api.json(), { ok: true })
    const upload = await globalThis.fetch(srv.url + '/upload/artifact.zip', { method: 'POST', body: 'abc' })
    assert.equal(await upload.text(), 'uploaded')
    assert.equal(manager.list().length, 1, 'API/upload requests must not create Steward tasks')

    const controller = new AbortController()
    const pending = globalThis.fetch(srv.url + '/slow-runtime.bin', { signal: controller.signal })
    await waitFor(() => manager.list().some((t) => t.status === 'downloading' && t.fileName === 'slow-runtime.bin'))
    const slow = manager.list().find((t) => t.fileName === 'slow-runtime.bin')
    controller.abort('cancel-fetch-test')
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    await waitFor(() => manager.get(slow.id) === null)
    assert.equal(fs.existsSync(path.join(manager.defaultDir, 'slow-runtime.bin')), false)
  } finally {
    dispose()
    assert.equal(globalThis.fetch, originalFetch)
    assert.equal(globalThis[HOST_FETCH_STATE], undefined)
    manager.dispose(); await srv.close()
  }
})

test('host fetch: dispose restores native fetch and no-op on repeated install', async () => {
  const root = await tempDir(); const manager = await makeManager(root)
  const original = globalThis.fetch
  const dispose = installHostFetchTakeover(manager)
  try {
    const second = installHostFetchTakeover(manager)
    second()
    assert.notEqual(globalThis.fetch, original)
  } finally { dispose(); manager.dispose() }
  assert.equal(globalThis.fetch, original)
  assert.equal(globalThis[HOST_FETCH_STATE], undefined)
})
