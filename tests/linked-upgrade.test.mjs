import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { wrapPluginManager, normalizeRegistryLockfile } from '../lib/plugin-manager-bridge.js'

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

packages:

  keep-dependency@1.2.3:
    resolution: {integrity: sha512-keep}

snapshots:

  keep-dependency@1.2.3: {}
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
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE], '0.4.6')
  assert.equal(result.stewardTakeover.registrySpecNormalized, true)
  for (const lock of profile.locks) {
    const text = fs.readFileSync(lock, 'utf8')
    assert.match(text, /keep-dependency:/)
    assert.match(text, /specifier: 1\.2\.3/)
    assert.match(text, /dsh-dl-steward:\n        specifier: 0\.4\.6\n        version: 0\.4\.6/)
    assert.match(text, /dsh-dl-steward@0\.4\.6:/)
    assert.doesNotMatch(text, /specifier: link:/)
    assert.doesNotMatch(text, /dsh-dl-steward@(?:file|link):/)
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
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE], '0.4.6')
  assert.equal(result.stewardTakeover.registrySpecNormalized, true)
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /dsh-dl-steward@0\.4\.6:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /dsh-dl-steward@0\.4\.6:/)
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
  assert.equal(result.stewardTakeover.registrySpecNormalized, true)
  assert.equal(JSON.parse(fs.readFileSync(profile.manifestPath, 'utf8')).dependencies[PACKAGE], '0.4.6')
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /keep-dependency:/)
  assert.match(fs.readFileSync(profile.locks[0], 'utf8'), /dsh-dl-steward@0\.4\.6:/)
  assert.match(fs.readFileSync(profile.locks[1], 'utf8'), /dsh-dl-steward@0\.4\.6:/)
  assert.deepEqual(backupFiles(profile), [])
})

function makeFreshPackageProfile(t, { packageName = 'dsh-free-search', version = '1.8.4', dependencies } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-fresh-install-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const profile = path.join(base, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const cache = path.join(base, 'cache')
  fs.mkdirSync(cache, { recursive: true })
  const source = path.join(cache, 'package')
  fs.mkdirSync(source, { recursive: true })
  const staged = { name: packageName, version, dsh: { bundle: { patch: './cordis.patch.yml' } } }
  if (dependencies) staged.dependencies = dependencies
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify(staged))
  fs.writeFileSync(path.join(source, 'cordis.patch.yml'), '[]\n')
  const cached = path.join(cache, packageName + '-' + version + '.tgz')
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-czf', cached, '-C', cache, 'package'])
  const bytes = fs.readFileSync(cached)
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64')
  const manifestPath = path.join(profile, 'package.json')
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: 'test-profile', private: true,
    dependencies: { 'keep-dependency': '1.2.3' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2) + '\n')
  fs.mkdirSync(path.join(profile, 'node_modules', '.pnpm'), { recursive: true })
  const lockText = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keep-dependency:
        specifier: 1.2.3
        version: 1.2.3

packages:

  keep-dependency@1.2.3:
    resolution: {integrity: sha512-keep}

snapshots:

  keep-dependency@1.2.3: {}
`
  const locks = [path.join(profile, 'pnpm-lock.yaml'), path.join(profile, 'node_modules', '.pnpm', 'lock.yaml')]
  for (const lock of locks) fs.writeFileSync(lock, lockText)
  const fetchJson = async () => ({
    'dist-tags': { latest: version },
    versions: { [version]: { version, dist: { tarball: `https://registry.npmjs.org/${packageName}/-/${packageName}-${version}.tgz`, integrity } } },
  })
  return { base, profile, cache, cached, manifestPath, fetchJson, packageName, version, integrity, locks }
}

test('fresh install falls back to the verified tarball when DSH 0.4 returns a pnpm operation-error result', async (t) => {
  const fx = makeFreshPackageProfile(t)
  const reloads = []
  let hostCalls = 0
  let configureCalls = 0
  let inConfigure = false
  const pm = {
    profile: { dir: fx.profile },
    async configure(operation) {
      configureCalls += 1
      inConfigure = true
      try { return await operation() } finally { inConfigure = false }
    },
    bundleRows(name) { return [{ id: 'free-search', name }] },
    async publishAndReload(ids) {
      if (!inConfigure) throw new Error('HMR profile reconciliation must run inside runExclusive')
      reloads.push(ids)
      return { warnings: [] }
    },
    async installBundle() {
      hostCalls += 1
      return { application: 'failed', changed: false, error: { code: 'operation-error', diagnostic: 'EBADF: bad file descriptor, symlink' } }
    },
  }
  const bridge = wrapPluginManager(pm, { name: 'test-manager' }, {
    cacheDir: fx.cache, registryBridge: false, timeoutMs: 10000, fetchJson: fx.fetchJson, download: async () => fx.cached,
  })
  t.after(() => bridge.dispose())
  const result = await pm.installBundle(fx.packageName + '@' + fx.version)
  assert.equal(hostCalls, 1)
  assert.equal(configureCalls, 1)
  assert.equal(result.version, fx.version)
  assert.equal(result.application, 'applied')
  assert.equal(result.changed, true)
  assert.equal(result.stewardTakeover.hostInstallerFallback, true)
  assert.equal(result.stewardTakeover.installedVersion, fx.version)
  assert.equal(result.stewardTakeover.registrySpecNormalized, true)
  const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'))
  assert.equal(manifest.dependencies[fx.packageName], fx.version)
  assert.equal(manifest.dependencies['keep-dependency'], '1.2.3')
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', fx.packageName])
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.profile, 'node_modules', fx.packageName, 'package.json'), 'utf8')).version, fx.version)
  for (const lock of fx.locks) {
    const text = fs.readFileSync(lock, 'utf8')
    assert.match(text, /keep-dependency:/)
    assert.match(text, new RegExp(fx.packageName + ':\\n        specifier: ' + fx.version.replaceAll('.', '\\.') + '\\n        version: ' + fx.version.replaceAll('.', '\\.')))
    assert.match(text, new RegExp(fx.packageName + '@' + fx.version.replaceAll('.', '\\.') + ':[\\s\\S]*?resolution: \\{integrity: ' + fx.integrity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\}'))
    assert.match(text, new RegExp(fx.packageName + '@' + fx.version.replaceAll('.', '\\.') + ': \\{\\}'))
    assert.doesNotMatch(text, new RegExp(fx.packageName + '@(?:file|link):'))
  }
  assert.deepEqual(reloads, [['free-search']])
  assert.deepEqual(fs.readdirSync(fx.profile, { recursive: true }).filter((name) => String(name).includes('.steward-')), [])
})

test('host failure result with a non-fallback code surfaces the real installer error', async (t) => {
  const fx = makeFreshPackageProfile(t)
  const pm = {
    profile: { dir: fx.profile },
    async installBundle() {
      return { application: 'failed', changed: false, error: { code: 'incompatible-version' } }
    },
  }
  const bridge = wrapPluginManager(pm, { name: 'test-manager' }, {
    cacheDir: fx.cache, registryBridge: false, timeoutMs: 10000, fetchJson: fx.fetchJson, download: async () => fx.cached,
  })
  t.after(() => bridge.dispose())
  await assert.rejects(pm.installBundle(fx.packageName + '@' + fx.version), /\[下载管家\] 安装器失败：incompatible-version/)
  assert.equal(fs.existsSync(path.join(fx.profile, 'node_modules', fx.packageName)), false)
  const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'))
  assert.equal(manifest.dependencies[fx.packageName], undefined)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base'])
})

test('host failure fallback refuses a package with runtime dependencies instead of installing an incomplete copy', async (t) => {
  const fx = makeFreshPackageProfile(t, { dependencies: { 'left-pad': '1.0.0' } })
  const pm = {
    profile: { dir: fx.profile },
    async installBundle() {
      return { application: 'failed', changed: false, error: { code: 'operation-error', diagnostic: 'EBADF: bad file descriptor, symlink' } }
    },
  }
  const bridge = wrapPluginManager(pm, { name: 'test-manager' }, {
    cacheDir: fx.cache, registryBridge: false, timeoutMs: 10000, fetchJson: fx.fetchJson, download: async () => fx.cached,
  })
  t.after(() => bridge.dispose())
  await assert.rejects(pm.installBundle(fx.packageName + '@' + fx.version), /安装器失败，且本地回退安装未成功[\s\S]*运行时依赖[\s\S]*left-pad/)
  assert.equal(fs.existsSync(path.join(fx.profile, 'node_modules', fx.packageName)), false)
  const manifest = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'))
  assert.equal(manifest.dependencies[fx.packageName], undefined)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base'])
})

test('registry lock normalization converts file tarball entries to online entries, including scoped packages', () => {
  const integrity = 'sha512-' + crypto.createHash('sha512').update('normalized-package').digest('base64')
  const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      dsh-notify-me:
        specifier: file:C:/cache/dsh-notify-me-1.29.1.tgz
        version: file:../../cache/dsh-notify-me-1.29.1.tgz
      '@scope/plugin':
        specifier: file:C:/cache/scope-plugin-2.0.0.tgz
        version: file:../../cache/scope-plugin-2.0.0.tgz
      keep-dependency:
        specifier: 1.2.3
        version: 1.2.3

packages:

  keep-dependency@1.2.3:
    resolution: {integrity: sha512-keep}

  dsh-notify-me@file:../../cache/dsh-notify-me-1.29.1.tgz:
    resolution: {integrity: sha512-old, tarball: file:../../cache/dsh-notify-me-1.29.1.tgz}
    version: 1.29.1
    engines: {node: '>=18'}
    peerDependencies:
      '@deepseek-ai/dsh-client-locale': ^0.1.0

  '@scope/plugin@file:../../cache/scope-plugin-2.0.0.tgz':
    resolution: {integrity: sha512-old, tarball: file:../../cache/scope-plugin-2.0.0.tgz}
    version: 2.0.0

snapshots:

  keep-dependency@1.2.3: {}

  dsh-notify-me@file:../../cache/dsh-notify-me-1.29.1.tgz: {}

  '@scope/plugin@file:../../cache/scope-plugin-2.0.0.tgz': {}
`
  const escaped = integrity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const plain = normalizeRegistryLockfile(lock, 'dsh-notify-me', '1.29.1', integrity)
  assert.equal(plain.ok, true)
  assert.match(plain.text, /dsh-notify-me:\n        specifier: 1\.29\.1\n        version: 1\.29\.1/)
  assert.match(plain.text, new RegExp('dsh-notify-me@1\\.29\\.1:\\n    resolution: \\{integrity: ' + escaped + '\\}'))
  assert.match(plain.text, /engines: \{node: '>=18'\}/)
  assert.match(plain.text, /peerDependencies:\n      '@deepseek-ai\/dsh-client-locale': \^0\.1\.0/)
  assert.match(plain.text, /dsh-notify-me@1\.29\.1: \{\}/)
  assert.doesNotMatch(plain.text, /dsh-notify-me@file:|tarball: file:[^\n]*dsh-notify-me/)
  assert.match(plain.text, /keep-dependency:\n        specifier: 1\.2\.3/)
  const scoped = normalizeRegistryLockfile(lock, '@scope/plugin', '2.0.0', integrity)
  assert.equal(scoped.ok, true)
  assert.match(scoped.text, /'@scope\/plugin':\n        specifier: 2\.0\.0\n        version: 2\.0\.0/)
  assert.match(scoped.text, new RegExp("'@scope/plugin@2\\.0\\.0':\\n    resolution: \\{integrity: " + escaped + '\\}'))
  assert.match(scoped.text, /'@scope\/plugin@2\.0\.0': \{\}/)
  assert.doesNotMatch(scoped.text, /@scope\/plugin@file:/)
})
