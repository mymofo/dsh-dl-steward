import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { DownloadManager } from '../lib/downloader.js'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'
import { FILE_SAVE_CHANNEL, installDesktopTakeover } from '../lib/desktop-takeover.js'
import { installSubprocessGuard, prepareSubprocessSpec } from '../index.js'

const execFileAsync = promisify(execFile)

test('other plugin install path: npm spec through a wrapped pluginManager is downloaded by Steward first', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-other-plugin-'))
  const downloads = path.join(base, 'Downloads')
  const cacheDir = path.join(base, '.dsh', 'dl-steward', 'plugin-cache')
  await fsp.mkdir(downloads, { recursive: true })
  const payload = crypto.randomBytes(36 * 1024)
  const tarballPath = '/tiny-steward-probe/-/tiny-steward-probe-1.2.3.tgz'
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== tarballPath) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const { port } = server.address()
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

  const originalCalls = []
  const pluginManager = {
    async installBundle(spec, options) {
      originalCalls.push({ spec, options, payload: await fsp.readFile(spec) })
      return { ok: true }
    },
  }
  const original = pluginManager.installBundle
  let metadataUrl = ''
  const bridge = wrapPluginManager(pluginManager, manager, {
    cacheDir,
    registryBridge: false,
    async fetchJson(url) {
      metadataUrl = url
      return {
        'dist-tags': { latest: '1.2.3' },
        versions: {
          '1.2.3': {
            version: '1.2.3',
            dist: {
              tarball: `http://127.0.0.1:${port}${tarballPath}`,
              integrity: 'sha512-' + crypto.createHash('sha512').update(payload).digest('base64'),
            },
          },
        },
      }
    },
  })
  t.after(() => bridge.dispose())

  const result = await pluginManager.installBundle('tiny-steward-probe@1.2.3', { requestId: 'other-plugin-test' })
  const expected = result.stewardTakeover.localPath
  assert.equal(path.dirname(expected), cacheDir)
  assert.ok(path.basename(expected).endsWith('.tgz'))
  assert.notEqual(path.basename(expected), 'tiny-steward-probe-1.2.3.tgz', 'cache file name is content-addressed, not a bare basename')
  assert.equal(metadataUrl, 'https://registry.npmjs.org/tiny-steward-probe')
  assert.equal(originalCalls.length, 1)
  assert.equal(originalCalls[0].spec, expected, 'original installer must receive the Steward-cached local tarball')
  assert.deepEqual(originalCalls[0].payload, payload, 'installer must read the verified bytes before cleanup')
  assert.equal(result.ok, true)
  assert.equal(result.stewardTakeover.version, '1.2.3')
  assert.equal(result.stewardTakeover.localPath, expected)
  assert.equal(result.stewardTakeover.original, 'tiny-steward-probe@1.2.3')
  assert.equal(await fsp.readFile(expected).then(() => true, (error) => error.code), 'ENOENT',
    'plugin cache tarball must be auto-deleted after the install task completes')
  assert.equal(manager.list().length, 0, 'plugin_manager task record must be auto-cleaned after extraction')

  // A pre-existing content-addressed cache hit creates no new task, but the
  // leftover cache tarball must still be removed after the install completes.
  await fsp.writeFile(expected, payload)
  const reused = await pluginManager.installBundle('tiny-steward-probe@1.2.3', { requestId: 'other-plugin-reuse' })
  assert.equal(reused.stewardTakeover.localPath, expected)
  assert.equal(originalCalls.length, 2)
  assert.deepEqual(originalCalls[1].payload, payload)
  assert.equal(await fsp.readFile(expected).then(() => true, (error) => error.code), 'ENOENT',
    'reused plugin cache tarball must be auto-deleted after install')
  assert.equal(manager.list().length, 0)

  bridge.dispose()
  assert.equal(pluginManager.installBundle, original, 'dispose must restore the original manager method')
})

test('other plugin subprocess path: shell/PTC specs get the guard, real child blocks external fetch but allows loopback', async (t) => {
  if (process.env.STEWARD_DOWNLOAD_GUARD_ACTIVE === '1') {
    t.skip('test runner already has the Steward child-process preload; run this case from a plain terminal')
    return
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('loopback-ok')
  })
  await listenSafe(server)
  const { port } = server.address()
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  })

  // Unsupported process types deliberately stay untouched: only shell/PTC
  // subprocesses get the preload that can enforce the network policy.
  const directNode = { argv: ['node.exe', 'worker.mjs'], env: {} }
  assert.equal(prepareSubprocessSpec(directNode), directNode)
  const shellSpec = prepareSubprocessSpec({ argv: ['cmd.exe', '/d', '/s', '/c', 'node worker.mjs'], env: {} })
  assert.equal(shellSpec.env.STEWARD_DOWNLOAD_GUARD, '1')
  assert.match(shellSpec.env.NODE_OPTIONS, /preload\.cjs/)

  const probe = [
    '(async () => {',
    'let blocked = "";',
    'try { await fetch("https://example.invalid/steward-probe"); } catch (error) { blocked = error.code || error.message; }',
    `const local = await fetch("http://127.0.0.1:${port}/loopback");`,
    'console.log(JSON.stringify({ blocked, loopback: await local.text() }));',
    '})().catch((error) => { console.error(error); process.exit(9); })',
  ].join('\n')
  // Keep the test's loopback HTTP server responsive while the child fetches it.
  const child = await execFileAsync(process.execPath, ['-e', probe], {
    env: { ...process.env, ...shellSpec.env },
    encoding: 'utf8',
    timeout: 20000,
  })
  const lastLine = child.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
  const result = JSON.parse(lastLine)
  assert.equal(result.blocked, 'STEWARD_DOWNLOAD_BLOCKED')
  assert.equal(result.loopback, 'loopback-ok')
})

test('subprocess service wrapper covers spawn and spawnTerminal and restores on dispose', () => {
  let spawned
  let terminal
  const runtime = {
    spawn(spec) { spawned = spec; return 'spawned' },
    spawnTerminal(spec) { terminal = spec; return 'terminal' },
  }
  const dispose = installSubprocessGuard({ subprocess: runtime })
  assert.equal(runtime.spawn({ argv: ['pwsh.exe', '-Command', 'Write-Output ok'], env: {} }), 'spawned')
  assert.equal(runtime.spawnTerminal({ argv: ['bash'], env: {} }), 'terminal')
  assert.equal(spawned.env.STEWARD_DOWNLOAD_GUARD, '1')
  assert.match(spawned.env.NODE_OPTIONS, /preload\.cjs/)
  assert.equal(terminal.env.STEWARD_DOWNLOAD_GUARD, '1')
  dispose()
  assert.notEqual(runtime.spawn({ argv: ['pwsh.exe'], env: {} }).env?.STEWARD_DOWNLOAD_GUARD, '1')
})

test('DSH desktop file-save bridge: remote URL uses Steward; loopback/local stays on the original handler', async (t) => {
  const handlers = new Map()
  const original = async (event, value) => ({ original: value })
  handlers.set(FILE_SAVE_CHANNEL, original)
  const ipcMain = {
    _invokeHandlers: handlers,
    handle(channel, handler) { handlers.set(channel, handler) },
    removeHandler(channel) { handlers.delete(channel) },
  }
  const requests = []
  const manager = {
    submit(url, options) {
      requests.push({ url, options })
      return { id: 'fake-task' }
    },
    async wait(ids) {
      return { tasks: [{ id: ids[0], status: 'completed', filePath: path.join(os.tmpdir(), 'steward-other-plugin-saved.bin') }] }
    },
    get(id) { return { id, status: 'completed' } },
  }
  const savePath = path.join(os.tmpdir(), 'steward-desktop-pick', 'renamed.bin')
  const electron = {
    ipcMain,
    dialog: { async showSaveDialog() { return { canceled: false, filePath: savePath } } },
    BrowserWindow: { fromWebContents() { return {} } },
  }
  const installed = installDesktopTakeover(electron, manager, { waitMs: 30000, isTrustedSender: () => true })
  t.after(() => installed.dispose())
  assert.equal(installed.installed, true)
  const handler = handlers.get(FILE_SAVE_CHANNEL)
  assert.notEqual(handler, original)

  const remote = await handler({ sender: {} }, { url: 'https://example.com/file.zip', name: 'file.zip' })
  assert.equal(remote.status, 'saved')
  assert.deepEqual(requests.map((item) => item.url), ['https://example.com/file.zip'])
  assert.equal(requests[0].options.name, 'file.zip')
  assert.equal(requests[0].options.conflict, 'keepBoth')

  const saveAs = await handler({ sender: {} }, { url: 'https://example.com/file2.zip', name: 'file2.zip', mode: 'saveAs' })
  assert.equal(saveAs.status, 'saved')
  assert.equal(requests[1].options.name, 'renamed.bin')
  assert.equal(requests[1].options.folder, path.dirname(savePath))
  assert.equal(requests[1].options.conflict, 'overwrite')

  const local = await handler({ sender: {} }, { url: 'blob:https://example.com/abc', name: 'local.bin' })
  assert.deepEqual(local, { original: { url: 'blob:https://example.com/abc', name: 'local.bin' } })
  const loopback = await handler({ sender: {} }, { url: 'http://127.0.0.1:8080/local.zip', name: 'local.zip' })
  assert.ok(loopback.original, 'loopback URL must not enter the download manager')
  assert.equal(requests.length, 2)

  installed.dispose()
  assert.equal(handlers.get(FILE_SAVE_CHANNEL), original)
})
