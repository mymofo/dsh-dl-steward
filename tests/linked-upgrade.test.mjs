import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'

const PACKAGE = 'dsh-dl-steward'
const fixture = Buffer.from('package fixture')
const fixtureIntegrity = 'sha512-' + crypto.createHash('sha512').update(fixture).digest('base64')

function makeProfile(t, { linked = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-linked-upgrade-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const profile = path.join(base, 'profile')
  const packageDir = path.join(profile, 'node_modules', PACKAGE)
  const oldDir = path.join(base, 'old-' + PACKAGE)
  fs.mkdirSync(path.dirname(packageDir), { recursive: true })
  fs.mkdirSync(path.join(profile, 'node_modules', '.pnpm'), { recursive: true })
  fs.mkdirSync(oldDir, { recursive: true })
  fs.writeFileSync(path.join(oldDir, 'package.json'), JSON.stringify({ name: PACKAGE, version: '0.4.5' }))
  const declared = linked ? 'link:' + oldDir.replace(/\\/g, '/') : '0.4.5'
  if (linked) fs.symlinkSync(oldDir, packageDir, 'junction')
  else {
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: PACKAGE, version: '0.4.5' }))
  }
  const manifestPath = path.join(profile, 'package.json')
  fs.writeFileSync(manifestPath, JSON.stringify({ name: 'test-profile', private: true, dependencies: { [PACKAGE]: declared } }))
  const locks = [path.join(profile, 'pnpm-lock.yaml'), path.join(profile, 'node_modules', '.pnpm', 'lock.yaml')]
  for (const lock of locks) fs.writeFileSync(lock, 'old-' + path.basename(path.dirname(lock)) + '\n')
  return { base, profile, packageDir, oldDir, manifestPath, locks }
}

function installScope(t, profile, original, behaviour = 'normal') {
  const cache = path.join(profile.base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const cached = path.join(cache, PACKAGE + '-0.4.6.tgz')
  fs.writeFileSync(cached, fixture)
  const calls = []
  const pm = {
    profile: { dir: profile.profile },
    async installBundle(spec, options) {
      calls.push({ spec, options: options || {} })
      const manifest = JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8'))
      if (behaviour === 'fail') {
        manifest.dependencies[PACKAGE] = 'link:' + profile.oldDir.replace(/\\/g, '/')
        fs.writeFileSync(profile.manifestPath, JSON.stringify(manifest))
        throw new Error('pnpm install failed')
      }
      manifest.dependencies[PACKAGE] = 'file:' + spec.replace(/\\/g, '/')
      fs.writeFileSync(profile.manifestPath, JSON.stringify(manifest))
      if (behaviour === 'stale' || (behaviour === 'pnpm-bug' && profile.locks.some((lock) => fs.existsSync(lock)))) {
        return { ok: true, version: '0.4.5' }
      }
      if (fs.lstatSync(profile.packageDir).isSymbolicLink()) fs.unlinkSync(profile.packageDir)
      fs.rmSync(profile.packageDir, { recursive: true, force: true })
      fs.mkdirSync(profile.packageDir, { recursive: true })
      fs.writeFileSync(path.join(profile.packageDir, 'package.json'), JSON.stringify({ name: PACKAGE, version: '0.4.6' }))
      if (behaviour === 'pnpm-bug') {
        fs.writeFileSync(profile.locks[0], 'new-root\n')
        fs.writeFileSync(profile.locks[1], 'new-modules\n')
      }
      return { ok: true, version: '0.4.6' }
    },
  }
  const bridge = wrapPluginManager(pm, { name: 'test-manager' }, {
    cacheDir: cache,
    registryBridge: false,
    timeoutMs: 10000,
    fetchJson: async () => ({
      'dist-tags': { latest: '0.4.6' },
      versions: { '0.4.6': { version: '0.4.6', dist: { tarball: 'https://registry.npmjs.org/dsh-dl-steward/-/dsh-dl-steward-0.4.6.tgz', integrity: fixtureIntegrity } } },
    }),
    download: async () => cached,
  })
  t.after(() => bridge.dispose())
  return { pm, calls, cached }
}

function backupFiles(profile) {
  return fs.readdirSync(profile.profile, { recursive: true }).filter((name) => String(name).includes('.steward-linked-upgrade-'))
}

test('online upgrade replaces a link: package and its stale lock resolution even when pnpm otherwise keeps the old link', async (t) => {
  const profile = makeProfile(t)
  const { pm, calls, cached } = installScope(t, profile, null, 'pnpm-bug')
  const result = await pm.installBundle(PACKAGE + '@0.4.6', { requestId: 'linked-upgrade' })
  assert.equal(result.version, '0.4.6')
  assert.equal(result.stewardTakeover.linkedUpgradeRepaired, true)
  assert.equal(result.stewardTakeover.installedVersion, '0.4.6')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].spec, cached)
  assert.deepEqual(calls[0].options.expected, { name: PACKAGE, version: '0.4.6' })
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile.packageDir, 'package.json'), 'utf8')).version, '0.4.6')
  assert.equal(fs.readFileSync(profile.locks[0], 'utf8'), 'new-root\n')
  assert.equal(fs.readFileSync(profile.locks[1], 'utf8'), 'new-modules\n')
  assert.deepEqual(backupFiles(profile), [])
})

test('online upgrade also repairs a half-upgraded profile whose manifest is already a tarball while the installed package and locks still point at the old link', async (t) => {
  const profile = makeProfile(t)
  const manifest = JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8'))
  manifest.dependencies[PACKAGE] = 'file:' + path.join(profile.base, 'cache', PACKAGE + '-0.4.6.tgz').replace(/\\/g, '/')
  fs.writeFileSync(profile.manifestPath, JSON.stringify(manifest))
  const { pm, calls } = installScope(t, profile, null, 'pnpm-bug')
  const result = await pm.installBundle(PACKAGE + '@0.4.6')
  assert.equal(result.version, '0.4.6')
  assert.equal(result.stewardTakeover.linkedUpgradeRepaired, true)
  assert.equal(result.stewardTakeover.installedVersion, '0.4.6')
  assert.equal(calls.length, 1)
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile.packageDir, 'package.json'), 'utf8')).version, '0.4.6')
  assert.equal(fs.readFileSync(profile.locks[0], 'utf8'), 'new-root\n')
  assert.equal(fs.readFileSync(profile.locks[1], 'utf8'), 'new-modules\n')
  assert.deepEqual(backupFiles(profile), [])
})

test('linked upgrade restores both original lockfiles when the installer fails', async (t) => {
  const profile = makeProfile(t)
  const { pm } = installScope(t, profile, null, 'fail')
  await assert.rejects(pm.installBundle(PACKAGE + '@0.4.6'), /pnpm install failed/)
  assert.equal(fs.readFileSync(profile.locks[0], 'utf8'), 'old-profile\n')
  assert.equal(fs.readFileSync(profile.locks[1], 'utf8'), 'old-.pnpm\n')
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE].startsWith('link:'), true)
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), true)
  assert.deepEqual(backupFiles(profile), [])
})

test('linked upgrade refuses to report success while the installed package is still the old version', async (t) => {
  const profile = makeProfile(t)
  const { pm } = installScope(t, profile, null, 'stale')
  await assert.rejects(pm.installBundle(PACKAGE + '@0.4.6'), /实际安装的是 v0\.4\.5.*未达到目标 v0\.4\.6/)
  assert.equal(fs.readFileSync(profile.locks[0], 'utf8'), 'old-profile\n')
  assert.equal(fs.readFileSync(profile.locks[1], 'utf8'), 'old-.pnpm\n')
  assert.deepEqual(backupFiles(profile), [])
})

test('ordinary non-linked installs keep their lockfiles and are still version-checked', async (t) => {
  const profile = makeProfile(t, { linked: false })
  const { pm } = installScope(t, profile, null, 'normal')
  const result = await pm.installBundle(PACKAGE + '@0.4.6')
  assert.equal(result.version, '0.4.6')
  assert.equal(result.stewardTakeover.linkedUpgradeRepaired, undefined)
  assert.equal(fs.readFileSync(profile.locks[0], 'utf8'), 'old-profile\n')
  assert.equal(fs.readFileSync(profile.locks[1], 'utf8'), 'old-.pnpm\n')
  assert.deepEqual(backupFiles(profile), [])
})
