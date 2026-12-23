import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { wrapPluginManager } from '../lib/plugin-manager-bridge.js'

const PACKAGE = 'dsh-dl-steward'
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
  for (const lock of locks) {
    const label = path.basename(path.dirname(lock))
    const oldPosix = oldDir.replace(/\\/g, '/')
    fs.writeFileSync(lock, `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keep-dependency:
        specifier: 1.2.3
        version: 1.2.3
      dsh-dl-steward:
        specifier: link:${oldPosix}
        version: link:../../plugins-src/dsh-dl-steward-0.4.5

# keep-${label}
`)
  }
  return { base, profile, packageDir, oldDir, manifestPath, locks }
}

function installScope(t, profile, original, behaviour = 'normal') {
  const cache = path.join(profile.base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const cached = path.join(cache, PACKAGE + '-0.4.6.tgz')
  if (behaviour === 'corrupt') fs.writeFileSync(cached, 'not a tarball')
  else {
    const source = path.join(cache, 'package')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: PACKAGE, version: behaviour === 'stale' ? '0.4.5' : '0.4.6' }))
    execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-czf', cached, '-C', cache, 'package'])
  }
  const cacheBytes = fs.readFileSync(cached)
  const fixtureIntegrity = 'sha512-' + crypto.createHash('sha512').update(cacheBytes).digest('base64')
  const calls = []
  const pm = {
    profile: { dir: profile.profile },
    async publishAndReload() { return {} },
    async installBundle(spec, options) {
      calls.push({ spec, options: options || {} })
      const manifest = JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8'))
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
  assert.equal(calls.length, 0)
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile.packageDir, 'package.json'), 'utf8')).version, '0.4.6')
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE], 'file:' + path.join(profile.profile, 'node_modules', PACKAGE).replace(/\\/g, '/'))
  for (const lock of profile.locks) {
    const text = fs.readFileSync(lock, 'utf8')
    assert.match(text, /keep-dependency:/)
    assert.match(text, /specifier: 1\.2\.3/)
    assert.doesNotMatch(text, /dsh-dl-steward:/)
  }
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
  assert.equal(calls.length, 0)
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile.packageDir, 'package.json'), 'utf8')).version, '0.4.6')
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE], 'file:' + path.join(profile.profile, 'node_modules', PACKAGE).replace(/\\/g, '/'))
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /keep-dependency:/)
  assert.deepEqual(backupFiles(profile), [])
})

test('linked upgrade restores both original lockfiles when the installer fails', async (t) => {
  const profile = makeProfile(t)
  const { pm } = installScope(t, profile, null, 'corrupt')
  const before = profile.locks.map((lock) => fs.readFileSync(lock, 'utf8'))
  await assert.rejects(pm.installBundle(PACKAGE + '@0.4.6'))
  assert.deepEqual(profile.locks.map((lock) => fs.readFileSync(lock, 'utf8')), before)
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE].startsWith('link:'), true)
  assert.equal(fs.lstatSync(profile.packageDir).isSymbolicLink(), true)
  assert.deepEqual(backupFiles(profile), [])
})

test('linked upgrade refuses to report success while the installed package is still the old version', async (t) => {
  const profile = makeProfile(t)
  const { pm } = installScope(t, profile, null, 'stale')
  const before = profile.locks.map((lock) => fs.readFileSync(lock, 'utf8'))
  await assert.rejects(pm.installBundle(PACKAGE + '@0.4.6'), /内容与目标插件版本不一致/)
  assert.deepEqual(profile.locks.map((lock) => fs.readFileSync(lock, 'utf8')), before)
  assert.deepEqual(backupFiles(profile), [])
})

test('ordinary non-linked installs keep their lockfiles and are still version-checked', async (t) => {
  const profile = makeProfile(t, { linked: false })
  const { pm } = installScope(t, profile, null, 'normal')
  const result = await pm.installBundle(PACKAGE + '@0.4.6')
  assert.equal(result.version, '0.4.6')
  assert.equal(result.stewardTakeover.linkedUpgradeRepaired, undefined)
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /keep-dependency:/)
  assert.deepEqual(backupFiles(profile), [])
})
