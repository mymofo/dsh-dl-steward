import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'

const fixtureIntegrity = 'sha512-' + crypto.createHash('sha512').update('package fixture').digest('base64')

class FakePluginManager {
  constructor() { this.installed = [] }
  async installBundle(spec, options) {
    this.installed.push({ spec, options })
    return { ok: true, installedFrom: spec }
  }
}

function installOptions(manager, cacheDir, used) {
  return {
    cacheDir,
    registryBridge: false,
    timeoutMs: 30000,
    fetchJson: async () => ({
      'dist-tags': { latest: '1.2.3' },
      versions: { '1.2.3': { version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/demo/-/demo-1.2.3.tgz', integrity: fixtureIntegrity } } },
    }),
    download: async (received, request) => {
      used.push({ manager: received.name, url: request.url })
      if (received.disposed) throw new Error('下载服务已停止')
      return request.localPath || path.join(cacheDir, request.fileName)
    },
  }
}

test('plugin hot reload rebinds installBundle to the new manager and never restores a stale wrapper', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-bridge-reload-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const cache = path.join(base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const cached = path.join(cache, 'demo-1.2.3.tgz')
  fs.writeFileSync(cached, 'package fixture')
  const pm = new FakePluginManager()
  const original = pm.installBundle
  const used = []
  const oldManager = { name: 'disposed-scope', disposed: true }
  const newManager = { name: 'reloaded-scope', disposed: false }
  const opts = (manager) => {
    const o = installOptions(manager, cache, used)
    o.download = async (received, request) => {
      used.push({ manager: received.name, url: request.url })
      if (received.disposed) throw new Error('下载服务已停止')
      return cached
    }
    return o
  }

  const oldScope = wrapPluginManager(pm, oldManager, opts(oldManager))
  assert.equal(oldScope.wrapped, true)
  const oldWrapper = pm.installBundle
  assert.notEqual(oldWrapper, original)

  // DSH's new scope can attach before the old scope's cleanup runs. The live
  // manager must win; the old callback still closes over a disposed manager.
  const newScope = wrapPluginManager(pm, newManager, opts(newManager))
  assert.equal(newScope.wrapped, true)
  assert.notEqual(pm.installBundle, oldWrapper)
  oldScope.dispose()

  const result = await pm.installBundle('demo@1.2.3', { requestId: 'reload-1' })
  assert.equal(result.ok, true)
  assert.equal(result.stewardTakeover.version, '1.2.3')
  assert.equal(pm.installed.length, 1)
  assert.equal(pm.installed[0].spec, cached)
  assert.deepEqual(used, [{ manager: 'reloaded-scope', url: 'https://registry.npmjs.org/demo/-/demo-1.2.3.tgz' }])

  newScope.dispose()
  newScope.dispose()
  assert.equal(pm.installBundle, original, 'cleanup of the current scope restores the original installer')
})

test('plugin bridge recovers the prototype installer from a legacy wrapper without an unbound handle', async (t) => {  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-bridge-legacy-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const cache = path.join(base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const cached = path.join(cache, 'demo-1.2.3.tgz')
  fs.writeFileSync(cached, 'package fixture')
  const pm = new FakePluginManager()
  const original = pm.installBundle
  const legacy = async function staleStewardWrapper() { throw new Error('下载服务已停止') }
  Object.defineProperty(legacy, '__stewardInstallBridge', { value: true })
  pm.installBundle = legacy
  const used = []
  const manager = { name: 'fresh-scope', disposed: false }
  const legacyOpts = installOptions(manager, cache, used)
  legacyOpts.download = async (received, request) => {
    used.push({ manager: received.name, url: request.url })
    if (received.disposed) throw new Error('下载服务已停止')
    return cached
  }
  const scope = wrapPluginManager(pm, manager, legacyOpts)
  assert.equal(scope.wrapped, true)
  assert.notEqual(pm.installBundle, legacy)
  const result = await pm.installBundle('demo@1.2.3')
  assert.equal(result.ok, true)
  assert.equal(pm.installed[0].spec, cached)
  assert.equal(used[0].manager, 'fresh-scope')
  scope.dispose()
  assert.equal(pm.installBundle, original)
})

test('plugin bridge self-heals when a failed self-update left it attached to a disposed download manager', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-bridge-stale-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const cache = path.join(base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const pm = new FakePluginManager()
  const original = pm.installBundle
  const used = []
  const manager = { name: 'unloaded-scope', disposed: false }
  const scope = wrapPluginManager(pm, manager, installOptions(manager, cache, used))
  assert.equal(scope.wrapped, true)
  const staleWrapper = pm.installBundle

  // Simulate the plugin being removed/unloaded while pluginManager keeps the
  // old wrapper; the bridge cleanup did not get a chance to restore it.
  manager.disposed = true
  pm.installBundle = staleWrapper
  const result = await pm.installBundle('demo@1.2.3', { requestId: 'market-install-after-failed-update' })
  assert.equal(result.ok, true)
  assert.equal(result.installedFrom, 'demo@1.2.3', 'must delegate the original spec to the host installer')
  assert.equal(pm.installBundle, original, 'stale wrapper must unwrap itself')
  assert.deepEqual(used, [], 'disposed steward must not intercept downloads')
  assert.equal(pm.installed.length, 1)
  scope.dispose()
  assert.equal(pm.installBundle, original)
})

test('plugin bridge falls back to the host installer if the download manager is disposed mid-prepare', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-bridge-race-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const cache = path.join(base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const pm = new FakePluginManager()
  const original = pm.installBundle
  const used = []
  const manager = { name: 'unloading-scope', disposed: false }
  const opts = installOptions(manager, cache, used)
  opts.download = async () => {
    manager.disposed = true
    throw new Error('下载服务已停止')
  }
  const scope = wrapPluginManager(pm, manager, opts)
  const result = await pm.installBundle('demo@1.2.3')
  assert.equal(result.ok, true)
  assert.equal(result.installedFrom, 'demo@1.2.3')
  assert.equal(pm.installBundle, original)
  assert.equal(pm.installed.length, 1)
  scope.dispose()
  assert.equal(pm.installBundle, original)
})
