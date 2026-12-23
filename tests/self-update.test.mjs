import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUpdateService, UpdateInstallError, UPDATE_PACKAGE_NAME } from '../lib/update-check.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const host = fs.readFileSync(path.join(root, 'index.js'), 'utf8')

function harness({ latest = '0.3.1', install } = {}) {
  const scheduled = []
  const installs = []
  const checks = []
  const service = createUpdateService({
    currentVersion: '0.3.0',
    checkUpdate: async (options) => {
      checks.push(options)
      return {
        ok: true, currentVersion: options.currentVersion, latestVersion: latest,
        updateAvailable: latest !== '0.3.0', status: latest === '0.3.0' ? 'up-to-date' : 'update-available', source: 'npm',
      }
    },
    schedule: (fn) => scheduled.push(fn),
    installUpdate: async (request) => {
      installs.push(request)
      if (install) return install(request)
    },
  })
  return { service, scheduled, installs, checks }
}

test('update service: check leads to available state and install uses only the fixed package@latest spec', async () => {
  const { service, scheduled, installs } = harness()
  assert.equal(service.snapshot().status, 'idle')
  const checked = await service.check()
  assert.equal(checked.install.status, 'available')
  assert.equal(checked.install.targetVersion, '0.3.1')
  const starting = await service.beginInstall({ version: '0.3.1' })
  assert.equal(starting.status, 'installing')
  assert.equal(starting.targetVersion, '0.3.1')
  assert.equal(scheduled.length, 1)
  // A double click during installation must not schedule a second installer.
  assert.equal((await service.beginInstall({ version: '0.3.1' })).status, 'installing')
  assert.equal(scheduled.length, 1)
  await scheduled.shift()()
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0], { packageName: UPDATE_PACKAGE_NAME, version: '0.3.1', spec: 'dsh-dl-steward@0.3.1', source: 'npm' })
  assert.equal(service.snapshot().status, 'installed')
  assert.equal(service.snapshot().targetVersion, '0.3.1')
})

test('update service: rechecks latest version, rejects invalid or stale requested versions', async () => {
  const invalid = harness()
  await assert.rejects(invalid.service.beginInstall({ version: '../../evil' }), (e) => e instanceof UpdateInstallError && e.code === 'STEWARD_UPDATE_VERSION_INVALID' && e.statusCode === 400)
  assert.equal(invalid.checks.length, 0)

  const stale = harness({ latest: '0.3.2' })
  await assert.rejects(stale.service.beginInstall({ version: '0.3.1' }), (e) => e.code === 'STEWARD_UPDATE_VERSION_CHANGED' && e.statusCode === 409)
  assert.equal(stale.scheduled.length, 0)
  assert.equal(stale.service.snapshot().status, 'available')
  assert.equal(stale.service.snapshot().targetVersion, '0.3.2')

  const current = harness({ latest: '0.3.0' })
  await assert.rejects(current.service.beginInstall(), (e) => e.code === 'STEWARD_UPDATE_NOT_AVAILABLE' && e.statusCode === 409)
  assert.equal(current.scheduled.length, 0)
})

test('update service: installer failure is surfaced and can be retried; a running install reports failure through onError', async () => {
  let fail = true
  const errors = []
  const scheduled = []
  const calls = []
  const service = createUpdateService({
    currentVersion: '0.3.0',
    checkUpdate: async () => ({ updateAvailable: true, latestVersion: '0.3.1', status: 'update-available', source: 'npm' }),
    schedule: (fn) => scheduled.push(fn),
    installUpdate: async (request) => {
      calls.push(request.spec)
      if (fail) throw new Error('network unavailable')
    },
    onError: (error) => errors.push(error.message),
  })
  await service.check()
  await service.beginInstall()
  await scheduled.shift()()
  assert.equal(service.snapshot().status, 'failed')
  assert.equal(service.snapshot().error, 'network unavailable')
  assert.deepEqual(errors, ['network unavailable'])
  fail = false
  await service.beginInstall({ version: '0.3.1' })
  await scheduled.shift()()
  assert.equal(service.snapshot().status, 'installed')
  assert.deepEqual(calls, ['dsh-dl-steward@0.3.1', 'dsh-dl-steward@0.3.1'])
})

test('update service: an installer result for the old version is a failure, not a successful update', async () => {
  const errors = []
  const scheduled = []
  const service = createUpdateService({
    currentVersion: '0.4.5',
    checkUpdate: async () => ({ updateAvailable: true, latestVersion: '0.4.6', status: 'update-available', source: 'npm' }),
    schedule: (fn) => scheduled.push(fn),
    installUpdate: async () => ({ ok: true, version: '0.4.5' }),
    onError: (error) => errors.push(error),
  })
  await service.check()
  await service.beginInstall()
  await scheduled.shift()()
  assert.equal(service.snapshot().status, 'failed')
  assert.equal(service.snapshot().targetVersion, '0.4.6')
  assert.match(service.snapshot().error, /已安装 v0\.4\.5.*目标 v0\.4\.6.*未生效/)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, 'STEWARD_UPDATE_NOT_INSTALLED')
})

test('update service: matching actual installer version completes the update', async () => {
  const scheduled = []
  const service = createUpdateService({
    currentVersion: '0.4.5',
    checkUpdate: async () => ({ updateAvailable: true, latestVersion: '0.4.6', status: 'update-available', source: 'npm' }),
    schedule: (fn) => scheduled.push(fn),
    installUpdate: async () => ({ ok: true, version: '0.4.6' }),
  })
  await service.check()
  await service.beginInstall()
  await scheduled.shift()()
  assert.equal(service.snapshot().status, 'installed')
  assert.equal(service.snapshot().targetVersion, '0.4.6')
})

test('update service: missing pluginManager fails clearly without touching the network in default installer', async () => {
  const scheduled = []
  const checked = { updateAvailable: true, latestVersion: '0.3.1', status: 'update-available', source: 'npm' }
  const service = createUpdateService({ currentVersion: '0.3.0', checkUpdate: async () => checked, schedule: (fn) => scheduled.push(fn) })
  await service.check()
  await service.beginInstall()
  await scheduled.shift()()
  assert.equal(service.snapshot().status, 'failed')
  assert.match(service.snapshot().error, /不支持自动安装更新/)
})

test('host and client expose the guarded self-update route, star link and install button state', () => {
  assert.match(host, /UPDATE_INSTALL_ROUTE = '\/dl-steward\/update\/install'/)
  assert.match(host, /UPDATE_STATUS_ROUTE = '\/dl-steward\/update\/status'/)
  assert.match(host, /service\.beginInstall\(body\.value \|\| \{\}\)/)
  assert.match(host, /createUpdateService\(\{ currentVersion: PACKAGE_VERSION, pluginManager \}\)/)
  assert.match(host, /if \(pathname === UPDATE_INSTALL_ROUTE\)/)
  assert.match(host, /if \(pathname === UPDATE_STATUS_ROUTE\)/)
  assert.match(client, /UPDATE_INSTALL_URL = '\/dl-steward\/update\/install'/)
  assert.match(client, /function runUpdateInstall\(\)/)
  assert.match(client, /function pollUpdateInstall\(target, startedAt\)/)
  assert.match(client, /'在 GitHub 给 dsh-dl-steward 加星标'/)
  assert.match(client, /className: 'steward-fd-star-label' \}, '加星标'\)/)
  assert.match(client, /'安装新版本'/)
  assert.match(client, /'正在安装 v'/)
  assert.match(client, /className: 'steward-fd-update-btn' \+ \(updateAvailable \? ' is-install' : ''\)/)
  assert.match(client, /onClick: updateAvailable \? runUpdateInstall : runUpdateCheck/)
  assert.match(client, /\.steward-fd-star\{/)
  assert.match(client, /\.steward-fd-update-btn\.is-install\{/)
})

test('client does not claim the target is running merely because the installer status says installed', () => {
  assert.match(client, /function reloadUpdateInstallForVerification\(target\)/)
  assert.match(client, /if \(install\.status === 'installed'\) \{ reloadUpdateInstallForVerification\(target\); return true \}/)
  assert.match(client, /正在刷新并核对实际版本/)
  assert.doesNotMatch(client, /if \(install\.status === 'installed'\) \{ finishUpdateInstall\(target\)/)
})
