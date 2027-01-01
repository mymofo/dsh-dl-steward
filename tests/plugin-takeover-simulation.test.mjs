import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'

const sri = (algorithm, payload) => `${algorithm}-${crypto.createHash(algorithm).update(payload).digest('base64')}`

test('plugin download takeover simulation: five install specs are downloaded by Steward before the original installer', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-plugin-sim-'))
  const downloads = path.join(base, 'Downloads')
  const cacheDir = path.join(base, 'plugin-cache')
  await fsp.mkdir(downloads, { recursive: true })

  const cases = [
    { requested: 'steward-sim-alpha@1.2.3', name: 'steward-sim-alpha', version: '1.2.3', range: '1.2.3' },
    { requested: 'steward-sim-beta', name: 'steward-sim-beta', version: '1.0.0', range: '' },
    { requested: 'steward-sim-delta@stable', name: 'steward-sim-delta', version: '2.5.0', range: 'stable' },
    { requested: 'direct-tarball', name: 'steward-sim-gamma', version: '2.0.0', tarballPath: '/gamma-2.0.0.tgz', direct: true },
    { requested: '@steward-sim/epsilon@3.1.4', name: '@steward-sim/epsilon', version: '3.1.4', range: '3.1.4' },
  ]
  for (const item of cases) {
    item.payload = crypto.randomBytes(24 * 1024 + item.version.length)
    item.tarballPath = item.tarballPath || '/' + item.name.replace(/^@/, '').replace(/\//g, '-') + '/-/' + item.name.replace(/^@/, '').replace(/\//g, '-') + '-' + item.version + '.tgz'
  }
  const payloads = new Map(cases.map((item) => [item.tarballPath, item.payload]))
  const server = http.createServer((req, res) => {
    const payload = payloads.get(req.url)
    if (req.method !== 'GET' || !payload) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const { port } = server.address()
  cases[3].requested = `http://127.0.0.1:${port}${cases[3].tarballPath}`

  const manager = new DownloadManager({
    defaultDir: downloads,
    allowedRoots: [downloads],
    persist: false,
    allowPrivateNetwork: true,
    autoSpeedUp: false,
    maxRetries: 0,
    minFreeBytes: 0,
    requestTimeoutMs: 5000,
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
      const task = manager.list().find((item) => item.filePath === spec)
      originalCalls.push({
        spec, options, task, payload: await fsp.readFile(spec),
      })
      return { ok: true, installedFrom: spec }
    },
  }
  const original = pluginManager.installBundle
  const byName = new Map(cases.filter((item) => !item.direct).map((item) => [item.name, item]))
  const bridge = wrapPluginManager(pluginManager, manager, {
    cacheDir,
    registryBridge: false,
    async fetchJson(url) {
      const name = decodeURIComponent(new URL(url).pathname.slice(1))
      const item = byName.get(name)
      assert.ok(item, 'unexpected metadata lookup: ' + url)
      const versions = { [item.version]: { version: item.version, dist: { tarball: `http://127.0.0.1:${port}${item.tarballPath}`, integrity: sri('sha512', item.payload) } } }
      return {
        name,
        'dist-tags': { latest: item.version, stable: item.version },
        versions,
      }
    },
  })
  t.after(() => bridge.dispose())

  const evidence = []
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index]
    const installOptions = { requestId: 'plugin-takeover-simulation-' + (index + 1) }
    if (item.direct) installOptions.integrity = sri('sha512', item.payload)
    const result = await pluginManager.installBundle(item.requested, installOptions)
    const installed = originalCalls.at(-1)
    const task = installed.task
    const expectedPath = result.stewardTakeover.localPath
    assert.equal(result.ok, true)
    assert.equal(result.stewardTakeover.original, item.requested)
    assert.equal(result.stewardTakeover.localPath, expectedPath)
    assert.equal(path.dirname(expectedPath), cacheDir)
    assert.notEqual(path.basename(expectedPath), path.basename(item.tarballPath), 'cache name must be a content-addressed, collision-free key')
    assert.ok(path.basename(expectedPath).endsWith('.tgz'))
    assert.equal(installed.spec, expectedPath, 'original installer must receive Steward cache path')
    assert.equal(installed.options.requestId, 'plugin-takeover-simulation-' + (index + 1))
    assert.equal(task.status, 'completed')
    assert.equal(task.filePath, expectedPath)
    assert.deepEqual(installed.payload, item.payload, 'cached tarball bytes must match simulated registry payload')
    assert.equal(await fsp.readFile(expectedPath).then(() => true, (error) => error.code), 'ENOENT',
      'tarball must be auto-deleted once the installer finishes extracting it')
    assert.equal(manager.list().length, 0, 'plugin_manager download records must be auto-cleaned')
    evidence.push({
      run: index + 1,
      requested: item.requested,
      localTarball: path.basename(expectedPath),
      status: task.status,
      received: task.received,
      size: task.size,
    })
  }
  assert.equal(originalCalls.length, 5)
  assert.equal(evidence.length, 5)
  console.log('PLUGIN_TAKEOVER_SIMULATION ' + JSON.stringify(evidence))
  bridge.dispose()
  assert.equal(pluginManager.installBundle, original, 'dispose must restore original installBundle')
})
