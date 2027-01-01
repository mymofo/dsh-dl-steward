/**
 * Audit 0.3.7 remediation — platform/security module (0.4.0).
 * REL-04 (update-check body budget), REL-08 (probe redirects), SEC-05 (tarball
 * integrity), REL-10/SEC-06 (registry bridge capability + immutable cache),
 * REL-09/doctor read-only, audit ledger sanitisation/rotation, settings backup.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as updateCheck from '../lib/update-check.js'
import * as operations from '../lib/operations.js'
import * as pluginBridge from '../lib/plugin-manager-bridge.js'
import * as registry from '../lib/registry-bridge.js'
import * as settings from '../lib/settings.js'
import { AuditLedger, formatAudit } from '../lib/audit-ledger.js'
import { DownloadManager } from '../lib/downloader.js'

const { checkForUpdate, UpdateCheckError } = updateCheck
const { runDoctor, probeUrl } = operations
const { wrapPluginManager, prepareInstallSpec, selectStrongIntegrity } = pluginBridge
const { createRegistryBridge, downloadWithSteward } = { createRegistryBridge: registry.createRegistryBridge, downloadWithSteward: pluginBridge.downloadWithSteward }

const tempDirs = []
async function makeTemp(prefix = 'steward-platform-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
test.after(async () => {
  for (const dir of tempDirs) { try { await fsp.rm(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function sri(algorithm, data) {
  return algorithm + '-' + crypto.createHash(algorithm).update(data).digest('base64')
}

function makeManager(base) {
  const downloads = path.join(base, 'downloads')
  fs.mkdirSync(downloads, { recursive: true })
  return new DownloadManager({
    defaultDir: downloads, allowedRoots: [downloads], persist: false, allowPrivateNetwork: true,
    autoSpeedUp: false, maxRetries: 0, minFreeBytes: 0, requestTimeoutMs: 5000,
  })
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({ server, port, origin: 'http://127.0.0.1:' + port, close: () => new Promise((r) => server.close(() => r())) })
    })
  })
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: options.method || 'GET', headers: options.headers || {} }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => { const body = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8') }) })
    })
    req.on('error', reject)
    req.end()
  })
}

/* ------------------------------------------------------------------ REL-04 */

test('REL-04: npm 200 with a never-ending body rejects within timeoutMs and aborts the request', { timeout: 6000 }, async () => {
  let signalSeen = null
  let cancelled = false
  let calls = 0
  const fetchImpl = (url, init) => {
    calls += 1
    signalSeen = init.signal
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"version":"0.4.0')); /* never closes */ },
      cancel() { cancelled = true },
    })
    return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }))
  }
  const started = Date.now()
  await assert.rejects(() => checkForUpdate({ currentVersion: '0.3.7', fetchImpl, timeoutMs: 1000 }), (error) => {
    assert.ok(error instanceof UpdateCheckError)
    assert.equal(error.code, 'STEWARD_UPDATE_CHECK_TIMEOUT')
    return true
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 900, 'timed out too early: ' + elapsed)
  assert.ok(elapsed < 2500, 'timed out too late: ' + elapsed)
  assert.equal(signalSeen && signalSeen.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(cancelled, true)
  assert.ok(calls <= 2, 'overall budget must stop further source calls, calls=' + calls)
})

test('REL-04: an oversized release response is rejected (TOO_LARGE) and aborted, without waiting for stream end', async () => {
  const limit = updateCheck.UPDATE_RESPONSE_MAX_BYTES || 1024 * 1024
  let cancelled = false
  let releaseSignal = null
  const chunk = new Uint8Array(64 * 1024).fill(0x20) // whitespace keeps the JSON parser busy if not capped
  const fetchImpl = (url, init) => {
    if (url === updateCheck.UPDATE_NPM_URL) return Promise.resolve(new Response('{}', { status: 404 }))
    if (url.includes('/releases/latest')) {
      releaseSignal = init.signal
      let sent = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (sent > limit + chunk.length) { controller.close(); return }
          sent += chunk.length
          controller.enqueue(chunk.slice())
        },
        cancel() { cancelled = true },
      })
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    throw new Error('unexpected fetch ' + url)
  }
  await assert.rejects(() => checkForUpdate({ currentVersion: '0.3.7', fetchImpl, timeoutMs: 5000 }), (error) => {
    assert.equal(error.code, 'STEWARD_UPDATE_CHECK_TOO_LARGE')
    return true
  })
  assert.equal(releaseSignal && releaseSignal.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(cancelled, true)
})

test('REL-04: valid JSON larger than the body cap is rejected, not parsed', async () => {
  const limit = updateCheck.UPDATE_RESPONSE_MAX_BYTES || 1024 * 1024
  const big = JSON.stringify({ version: '0.4.0', pad: 'x'.repeat(limit + 2048) })
  const fetchImpl = async (url) => {
    if (url === updateCheck.UPDATE_NPM_URL) return new Response('{}', { status: 404 })
    if (url.includes('/releases/latest')) return new Response(big, { status: 200 })
    return new Response('[]', { status: 200 })
  }
  await assert.rejects(() => checkForUpdate({ currentVersion: '0.3.7', fetchImpl, timeoutMs: 5000 }), (error) => {
    assert.equal(error.code, 'STEWARD_UPDATE_CHECK_TOO_LARGE')
    return true
  })
})

test('REL-04: normal npm response still parses inside the new helper', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ version: '0.4.0' }), { status: 200, headers: { 'content-type': 'application/json' } })
  const result = await checkForUpdate({ currentVersion: '0.3.7', fetchImpl, timeoutMs: 3000 })
  assert.equal(result.source, 'npm')
  assert.equal(result.latestVersion, '0.4.0')
  assert.equal(result.updateAvailable, true)
})

/* ------------------------------------------------------------------ REL-08 */

test('REL-08: invalid / missing redirect Location is a failed candidate and never recommended; valid redirect resolves', async () => {
  const base = await makeTemp()
  const manager = makeManager(base)
  const dir = path.join(base, 'downloads')
  const server = await startServer((req, res) => {
    if (req.url === '/bad') { res.writeHead(302, { Location: 'http://[::1' }); res.end(); return }
    if (req.url === '/bad-proto') { res.writeHead(302, { Location: 'javascript:alert(1)' }); res.end(); return }
    if (req.url === '/no-location') { res.writeHead(302); res.end(); return }
    if (req.url === '/good') { res.writeHead(302, { Location: '/final' }); res.end(); return }
    if (req.url === '/final') {
      res.writeHead(206, { 'Content-Range': 'bytes 0-1/2', 'Content-Length': '2' })
      res.end('ok')
      return
    }
    res.writeHead(404); res.end()
  })
  try {
    for (const badPath of ['/bad', '/bad-proto', '/no-location']) {
      const report = await probeUrl(manager, server.origin + badPath, { bytes: 4096, timeoutMs: 3000 })
      const row = report.candidates[0]
      assert.equal(row.ok, false, badPath + ' must not be ok')
      assert.ok(row.errorCode, badPath + ' must expose an errorCode')
      assert.equal(report.recommended, null, badPath + ' must never be recommended')
    }
    const good = await probeUrl(manager, server.origin + '/good', { bytes: 4096, timeoutMs: 3000 })
    assert.equal(good.candidates[0].ok, true)
    assert.equal(good.candidates[0].status, 206)
    assert.equal(good.candidates[0].rangeSupported, true)
    assert.equal(good.recommended && good.recommended.host, '127.0.0.1:' + server.port)
    assert.equal(manager.list().length, 0)
    assert.equal(fs.existsSync(path.join(dir, 'final')), false)
  } finally {
    await server.close()
  }
})

/* ------------------------------------------------------------------ SEC-05 */

test('SEC-05: strongest SRI digest is selected and malformed/missing integrity fails closed', () => {
  const data = Buffer.from('steward-integrity-fixture')
  const s256 = sri('sha256', data)
  const s384 = sri('sha384', data)
  const s512 = sri('sha512', data)
  const hex = (alg) => crypto.createHash(alg).update(data).digest('hex')
  assert.deepEqual(selectStrongIntegrity([s256, s384, s512].join(' ')), { algorithm: 'sha512', digestHex: hex('sha512') })
  assert.deepEqual(selectStrongIntegrity(s384 + ' ' + s256), { algorithm: 'sha384', digestHex: hex('sha384') })
  assert.deepEqual(selectStrongIntegrity(s256), { algorithm: 'sha256', digestHex: hex('sha256') })
  assert.throws(() => selectStrongIntegrity(''), /integrity|摘要/)
  assert.throws(() => selectStrongIntegrity('md5-AAAA'), /integrity|摘要/)
  assert.throws(() => selectStrongIntegrity('sha512-not-base64!!'), /integrity|摘要/)
  assert.throws(() => selectStrongIntegrity('sha512-AAAA'), /integrity|摘要/)
})

test('SEC-05: metadata without integrity is rejected before any download', async () => {
  const base = await makeTemp()
  const manager = makeManager(base)
  let downloads = 0
  const fetchJson = async (url) => ({
    name: 'no-integrity-pkg', 'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { name: 'no-integrity-pkg', version: '1.0.0', dist: { tarball: 'https://registry.npmjs.org/no-integrity-pkg/-/no-integrity-pkg-1.0.0.tgz' } } },
  })
  await assert.rejects(() => prepareInstallSpec('no-integrity-pkg@1.0.0', manager, {
    cacheDir: path.join(base, 'cache'), fetchJson, download: async () => { downloads += 1; return path.join(base, 'x.tgz') },
  }), /integrity|摘要/)
  assert.equal(downloads, 0)
  await assert.rejects(() => prepareInstallSpec('no-integrity-pkg@1.0.0', manager, {
    cacheDir: path.join(base, 'cache'),
    fetchJson: async () => ({
      name: 'no-integrity-pkg', 'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'no-integrity-pkg', version: '1.0.0', dist: { tarball: 'https://registry.npmjs.org/no-integrity-pkg/-/no-integrity-pkg-1.0.0.tgz', integrity: 'sha1-deadbeef' } } },
    }),
    download: async () => { downloads += 1; return path.join(base, 'x.tgz') },
  }), /integrity|摘要/)
  assert.equal(downloads, 0)
})

async function installFixture({ integrityAlgorithm, tamper }) {
  const base = await makeTemp()
  const manager = makeManager(base)
  const cacheDir = path.join(base, 'cache')
  const payload = crypto.randomBytes(24 * 1024 + 17)
  const served = tamper ? Buffer.concat([payload.subarray(0, -1), Buffer.from([payload.at(-1) ^ 0xff])]) : payload
  const algorithm = integrityAlgorithm
  const integrity = sri(algorithm, payload)
  const server = await startServer((req, res) => {
    if (req.url === '/pkg/-/pkg-1.2.3.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(served.length) })
      res.end(served)
      return
    }
    res.writeHead(404); res.end()
  })
  const installed = []
  class FakePluginManager {
    async installBundle(spec, options) {
      installed.push({ spec, options, payload: fs.readFileSync(spec) })
      return { ok: true, installedFrom: spec }
    }
  }
  const pm = new FakePluginManager()
  const fetchJson = async (url) => ({
    name: 'pkg', 'dist-tags': { latest: '1.2.3' },
    versions: { '1.2.3': { name: 'pkg', version: '1.2.3', dist: { tarball: server.origin + '/pkg/-/pkg-1.2.3.tgz', integrity } } },
  })
  const scope = wrapPluginManager(pm, manager, { cacheDir, registryBridge: false, fetchJson })
  return { base, manager, cacheDir, payload, integrity, algorithm, server, installed, pm, scope }
}

test('SEC-05: sha512 registry integrity is bound and verified locally before installBundle', async () => {
  const fixture = await installFixture({ integrityAlgorithm: 'sha512', tamper: false })
  try {
    const result = await fixture.pm.installBundle('pkg@1.2.3', { requestId: 'sha512-happy' })
    assert.equal(result.ok, true)
    assert.equal(fixture.installed.length, 1)
    const localPath = fixture.installed[0].spec
    assert.equal(result.stewardTakeover.localPath, localPath)
    assert.deepEqual(fixture.installed[0].payload, fixture.payload)
    assert.notEqual(path.basename(localPath), 'pkg-1.2.3.tgz', 'cache file must not be the bare basename')
    assert.ok(path.basename(localPath).length <= 180)
    assert.equal(fs.existsSync(localPath), false, 'verified tarball is auto-deleted after the install completes')
    assert.equal(fixture.manager.list().length, 0, 'plugin_manager task record is auto-cleaned')
  } finally {
    fixture.scope.dispose()
    await fixture.server.close()
  }
})

test('SEC-05: tampered sha512 tarball is deleted and never passed to installBundle', async () => {
  const fixture = await installFixture({ integrityAlgorithm: 'sha512', tamper: true })
  try {
    await assert.rejects(() => fixture.pm.installBundle('pkg@1.2.3', { requestId: 'sha512-tampered' }), /integrity|摘要|校验/i)
    assert.equal(fixture.installed.length, 0)
    const left = fs.existsSync(fixture.cacheDir) ? fs.readdirSync(fixture.cacheDir).filter((name) => name.endsWith('.tgz')) : []
    assert.deepEqual(left, [], 'mismatching tarball must be removed from the cache')
  } finally {
    fixture.scope.dispose()
    await fixture.server.close()
  }
})

test('SEC-05: sha256 SRI is forwarded to DownloadManager as hex sha256; tampered sha256 download never installs', async () => {
  const fixture = await installFixture({ integrityAlgorithm: 'sha256', tamper: false })
  try {
    let submitted = null
    const originalSubmit = fixture.manager.submit.bind(fixture.manager)
    fixture.manager.submit = (url, options) => { submitted = options; return originalSubmit(url, options) }
    const result = await fixture.pm.installBundle('pkg@1.2.3', { requestId: 'sha256-happy' })
    assert.equal(result.ok, true)
    assert.equal(fixture.installed.length, 1)
    assert.equal(submitted && submitted.sha256, crypto.createHash('sha256').update(fixture.payload).digest('hex'))
  } finally {
    fixture.scope.dispose()
    await fixture.server.close()
  }
  const bad = await installFixture({ integrityAlgorithm: 'sha256', tamper: true })
  try {
    await assert.rejects(() => bad.pm.installBundle('pkg@1.2.3', { requestId: 'sha256-tampered' }), /SHA-256|校验|integrity|摘要/i)
    assert.equal(bad.installed.length, 0)
  } finally {
    bad.scope.dispose()
    await bad.server.close()
  }
})

test('SEC-05: unsigned direct tarball URL fails closed without an explicit integrity pin', async () => {
  const base = await makeTemp()
  const manager = makeManager(base)
  const payload = Buffer.from('direct-tarball-bytes')
  const server = await startServer((req, res) => { res.writeHead(200, { 'Content-Length': String(payload.length) }); res.end(payload) })
  try {
    class FakePluginManager { async installBundle(spec) { this.spec = spec; return { ok: true } } }
    const pm = new FakePluginManager()
    const scope = wrapPluginManager(pm, manager, { cacheDir: path.join(base, 'cache'), registryBridge: false })
    await assert.rejects(() => pm.installBundle(server.origin + '/pkg/-/pkg-1.0.0.tgz', {}), /integrity|摘要/)
    assert.equal(pm.spec, undefined)
    assert.equal(manager.list().length, 0)
    scope.dispose()
  } finally {
    await server.close()
  }
})

/* ----------------------------------------------------------- REL-10 / SEC-06 */

test('REL-10: registry cache names are content-addressed and unique per scope/url/integrity', () => {
  const nameA = pluginBridge.pluginCacheFileName({ url: 'https://registry.npmjs.org/@scope-a/shared/-/shared-1.0.0.tgz', fileName: 'shared-1.0.0.tgz', packageName: '@scope-a/shared', version: '1.0.0', integrity: { algorithm: 'sha512', digestHex: 'a'.repeat(128) } })
  const nameB = pluginBridge.pluginCacheFileName({ url: 'https://registry.npmjs.org/@scope-b/shared/-/shared-1.0.0.tgz', fileName: 'shared-1.0.0.tgz', packageName: '@scope-b/shared', version: '1.0.0', integrity: { algorithm: 'sha512', digestHex: 'b'.repeat(128) } })
  const nameA2 = pluginBridge.pluginCacheFileName({ url: 'https://registry.npmjs.org/@scope-a/shared/-/shared-1.0.0.tgz', fileName: 'shared-1.0.0.tgz', packageName: '@scope-a/shared', version: '1.0.0', integrity: { algorithm: 'sha512', digestHex: 'a'.repeat(128) } })
  const nameUrl = pluginBridge.pluginCacheFileName({ url: 'https://mirror.example/@scope-a/shared/-/shared-1.0.0.tgz', fileName: 'shared-1.0.0.tgz', packageName: '@scope-a/shared', version: '1.0.0', integrity: { algorithm: 'sha512', digestHex: 'a'.repeat(128) } })
  const nameDigest = pluginBridge.pluginCacheFileName({ url: 'https://registry.npmjs.org/@scope-a/shared/-/shared-1.0.0.tgz', fileName: 'shared-1.0.0.tgz', packageName: '@scope-a/shared', version: '1.0.0', integrity: { algorithm: 'sha512', digestHex: 'c'.repeat(128) } })
  assert.equal(typeof nameA, 'string')
  assert.equal(nameA, nameA2)
  assert.notEqual(nameA, nameB)
  assert.notEqual(nameA, nameUrl)
  assert.notEqual(nameA, nameDigest)
  for (const name of [nameA, nameB, nameUrl, nameDigest]) {
    assert.ok(name.endsWith('.tgz'))
    assert.ok(name.length <= 180)
    assert.equal(path.basename(name), name)
    assert.notEqual(name, 'shared-1.0.0.tgz')
  }
})

test('REL-10: same-basename tarballs of two scopes keep separate immutable cache bytes; old token keeps serving its own package', async () => {
  const base = await makeTemp()
  const manager = makeManager(base)
  const cacheDir = path.join(base, 'cache')
  const payloadA = crypto.randomBytes(12 * 1024 + 1)
  const payloadB = crypto.randomBytes(12 * 1024 + 2)
  let tarballOrigin = ''
  const tarServer = await startServer((req, res) => {
    const payload = req.url === '/scope-a/shared-1.0.0.tgz' ? payloadA : req.url === '/scope-b/shared-1.0.0.tgz' ? payloadB : null
    if (!payload) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Length': String(payload.length) }); res.end(payload)
  })
  tarballOrigin = tarServer.origin
  const bridge = createRegistryBridge({ manager, download: downloadWithSteward, cacheDir, registry: 'https://registry.npmjs.org/', timeoutMs: 30000 })
  try {
    const localUrl = await bridge.start()
    const localSegments = new URL(localUrl).pathname.split('/').filter(Boolean)
    assert.equal(localSegments[0], 'r')
    assert.ok(localSegments[1] && localSegments[1].length >= 24, 'capability must be part of the URL path')
    assert.ok(localSegments.length >= 3, 'the registry base must follow the capability segment')
    const makeMeta = (scope, origin, payload) => ({
      name: '@' + scope + '/shared', 'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: '@' + scope + '/shared', version: '1.0.0', dist: { tarball: origin + '/' + scope + '/shared-1.0.0.tgz', integrity: sri('sha512', payload) } } },
    })
    const metaA = makeMeta('scope-a', tarballOrigin, payloadA)
    const metaB = makeMeta('scope-b', tarballOrigin, payloadB)
    assert.equal(bridge.rewriteMetadata(metaA), 1)
    assert.equal(bridge.rewriteMetadata(metaB), 1)
    const urlA = metaA.versions['1.0.0'].dist.tarball
    const urlB = metaB.versions['1.0.0'].dist.tarball
    assert.notEqual(urlA, urlB)
    assert.ok(urlA.startsWith(localUrl) && urlA.endsWith('/@scope-a/shared/-/shared-1.0.0.tgz'))
    assert.ok(urlB.startsWith(localUrl) && urlB.endsWith('/@scope-b/shared/-/shared-1.0.0.tgz'))
    const tokenA = [...bridge._tokens.entries()].find(([, entry]) => entry.canonicalPath === new URL(urlA).pathname)
    const tokenB = [...bridge._tokens.entries()].find(([, entry]) => entry.canonicalPath === new URL(urlB).pathname)
    assert.ok(tokenA && tokenB)
    const resA = await httpRequest(urlA)
    assert.equal(resA.status, 200)
    assert.ok(Buffer.from(resA.body).equals(payloadA))
    const resB = await httpRequest(urlB)
    assert.equal(resB.status, 200)
    assert.ok(Buffer.from(resB.body).equals(payloadB))
    // Old token/job keeps pointing at the original package bytes.
    const resOldToken = await httpRequest(new URL('/t/' + tokenA[0], localUrl).toString())
    assert.equal(resOldToken.status, 200)
    assert.ok(Buffer.from(resOldToken.body).equals(payloadA))
    const resAAgain = await httpRequest(urlA)
    assert.ok(Buffer.from(resAAgain.body).equals(payloadA))
    const files = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.tgz')).sort()
    assert.equal(files.length, 2)
    assert.ok(files.every((name) => name !== 'shared-1.0.0.tgz'))
    for (const file of files) {
      const bytes = fs.readFileSync(path.join(cacheDir, file))
      assert.ok(payloadA.equals(bytes) || payloadB.equals(bytes), 'cached file must be one of the two original payloads')
    }
  } finally {
    bridge.dispose()
    await tarServer.close()
  }
})

test('SEC-06: loopback bridge requires the random capability and loopback Host, and rejects write methods', async () => {
  const base = await makeTemp()
  const manager = makeManager(base)
  const tarball = path.join(base, 'tar.tgz')
  fs.writeFileSync(tarball, 'steward-tarball-bytes')
  const bridge = createRegistryBridge({ registry: 'https://registry.npmjs.org/', metadataFallbacks: [], metadataTimeoutMs: 500, download: async () => tarball })
  try {
    const localUrl = await bridge.start()
    const u = new URL(localUrl)
    const segments = u.pathname.split('/').filter(Boolean)
    // Expected path: /r/<capability>/<encodedUpstream>/
    assert.equal(segments[0], 'r')
    const capability = segments[1]
    assert.ok(capability && capability.length >= 24, 'capability segment should be a long random secret')
    const withoutCap = new URL(localUrl)
    withoutCap.pathname = '/r/' + segments.slice(2).join('/') + 'x'
    const denied = await httpRequest(withoutCap.toString())
    assert.ok(denied.status === 403 || denied.status === 404, 'missing capability must not be served: ' + denied.status)
    const forged = new URL(localUrl); forged.pathname = forged.pathname.replace('/' + capability + '/', '/' + 'A'.repeat(capability.length) + '/')
    const forgedRes = await httpRequest(forged.toString())
    assert.ok(forgedRes.status === 403 || forgedRes.status === 404, 'forged capability must not be served: ' + forgedRes.status)
    const badHost = await httpRequest(localUrl + '-/ping', { headers: { Host: 'evil.example' } })
    assert.notEqual(badHost.status, 200)
    const badOrigin = await httpRequest(localUrl + '-/ping', { headers: { Origin: 'https://evil.example' } })
    assert.equal(badOrigin.status, 403, 'cross-origin browser callers must be rejected')
    const post = await httpRequest(localUrl + 'some-pkg', { method: 'POST' })
    assert.equal(post.status, 405)
    const postRoot = await httpRequest(localUrl + '-/ping', { method: 'POST' })
    assert.equal(postRoot.status, 405)
  } finally {
    bridge.dispose()
  }
})

test('SEC-06: Authorization is never forwarded to an HTTP or private/loopback upstream; public HTTPS is allowed', async () => {
  assert.equal(typeof registry.authorizationAllowedForUpstream, 'function')
  assert.equal(registry.authorizationAllowedForUpstream('https://registry.npmjs.org/'), true)
  assert.equal(registry.authorizationAllowedForUpstream('http://registry.npmjs.org/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://127.0.0.1:4873/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://localhost:4873/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://[::1]:4873/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://10.0.0.8/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://192.168.1.20/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://169.254.169.254/'), false)
  assert.equal(registry.authorizationAllowedForUpstream('https://[fe80::1]/'), false)

  const base = await makeTemp()
  const manager = makeManager(base)
  const authSeen = []
  let metaOrigin = ''
  const server = await startServer((req, res) => {
    authSeen.push(req.headers.authorization || null)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: 'auth-probe', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'auth-probe', version: '1.0.0', dist: { tarball: metaOrigin + '/auth-probe/-/auth-probe-1.0.0.tgz', integrity: 'sha256-' + crypto.createHash('sha256').update('x').digest('base64') } } } }))
  })
  metaOrigin = server.origin
  const bridge = createRegistryBridge({ registry: server.origin + '/', metadataFallbacks: [], metadataTimeoutMs: 2000, download: async () => path.join(base, 'unused.tgz') })
  try {
    const localUrl = await bridge.start()
    const response = await httpRequest(localUrl + 'auth-probe', { headers: { authorization: 'Bearer registry-secret-token' } })
    assert.equal(response.status, 200)
    assert.equal(authSeen.length, 1)
    assert.equal(authSeen[0], null, 'credentials must not be forwarded over HTTP/loopback')
    assert.ok(!response.text.includes('registry-secret-token'))
  } finally {
    bridge.dispose()
    await server.close()
  }
})

/* --------------------------------------------------------------- doctor / E */

test('REL: doctor is strictly read-only for missing download dir and roots; reports warn with suggestion', async () => {
  const base = await makeTemp()
  const missing = path.join(base, 'not-created', 'downloads')
  const manager = {
    defaultDir: missing, allowedRoots: [missing], verifySsl: true, autoSpeedUp: true, connections: 8,
    autoSpeedMaxConnections: 16, minFreeBytes: 0, listHostProfiles: () => [],
  }
  const report = runDoctor(manager)
  assert.equal(fs.existsSync(path.join(base, 'not-created')), false, 'doctor must not create the missing directory')
  const dirCheck = report.checks.find((c) => c.id === 'download-dir')
  assert.equal(dirCheck.status, 'warn')
  assert.match(dirCheck.detail, /不存在/)
  const rootsCheck = report.checks.find((c) => c.id === 'roots')
  assert.equal(rootsCheck.status, 'warn')
  assert.equal(report.overall, 'warn')
  assert.ok(report.note.includes('不修改'))
  assert.equal(fs.existsSync(path.join(base, 'not-created')), false)
})

/* ------------------------------------------------------------------ audit / F */

test('SEC: audit ledger stores only allowlisted sanitised fields and drops URLs/headers/paths/credentials', async () => {
  const dir = await makeTemp()
  const file = path.join(dir, 'audit-ledger.jsonl')
  let tick = 0
  const ledger = new AuditLedger({ file, maxBytes: 64 * 1024, keep: 3, now: () => new Date(Date.parse('2026-12-19T00:00:00.000Z') + (tick++) * 1000) })
  ledger.record('task.observed', {
    taskId: 't-1', fileName: 'model.gguf', status: 'downloading', size: 10, received: 2,
    sha256: 'a'.repeat(64), verified: false, routeHost: 'cdn.example.test', acceleration: 'accepted',
    origin: { kind: 'tool', label: '对话工具 steward_download', url: 'https://evil.example/origin' },
    url: 'https://example.test/x?token=TOPSECRET', headers: { Authorization: 'Bearer TOPSECRET' }, authorization: 'Bearer TOPSECRET',
    cookie: 'sid=TOPSECRET', fullPath: 'C:\\Users\\Alice\\secret.txt', localPath: '/home/alice/secret', folder: 'C:\\Users\\Alice\\Downloads',
    token: 'TOPSECRET', password: 'TOPSECRET', nested: { safe: 'ok', token: 'TOPSECRET' },
    note: 'Bearer TOPSECRET', error: 'GET https://example.test/x?token=TOPSECRET failed', errorCode: 'ETIMEDOUT',
  })
  const raw = fs.readFileSync(file, 'utf8')
  // routeHost/candidates[].host are explicitly allowlisted host-only fields
  // (e.g. cdn.example.test below); the sensitive request URL must not survive.
  assert.ok(!/TOPSECRET|evil\.example|Authorization|Bearer|Alice|secret\.txt|localPath|fullPath/i.test(raw), 'raw ledger leaked sensitive data: ' + raw)
  const event = JSON.parse(raw.trim())
  assert.equal(event.taskId, 't-1')
  assert.equal(event.fileName, 'model.gguf')
  assert.equal(event.status, 'downloading')
  assert.equal(event.origin.kind, 'tool')
  assert.equal(event.origin.label, '对话工具 steward_download')
  assert.equal(event.origin.url, undefined)
  assert.equal(event.url, undefined)
  assert.equal(event.headers, undefined)
  assert.equal(event.cookie, undefined)
  assert.equal(event.fullPath, undefined)
  assert.equal(event.localPath, undefined)
  assert.equal(event.token, undefined)
  assert.equal(event.nested, undefined)
  assert.equal(event.note, undefined)
  assert.equal(event.error, undefined)
  assert.equal(event.errorCode, 'ETIMEDOUT')
  assert.equal(event.version, 1)
  assert.equal(event.type, 'task.observed')

  ledger.record('network.probe', {
    candidates: [{ host: 'cdn.example.test', role: 'official', ok: true, status: 206, rangeSupported: true, bytesPerSec: 1234, errorCode: null, url: 'https://secret.example/path' }],
    recommended: { host: 'cdn.example.test', role: 'official' },
  })
  const probeEvent = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1))
  assert.equal(probeEvent.candidates[0].host, 'cdn.example.test')
  assert.equal(probeEvent.candidates[0].url, undefined)
  assert.equal(probeEvent.recommended.host, 'cdn.example.test')
})

test('audit: rotated history .1-.3 is merged in timestamp order and the 500-event window is explicit in summary', async () => {
  const dir = await makeTemp()
  const file = path.join(dir, 'audit-ledger.jsonl')
  let tick = 0
  const now = () => new Date(Date.parse('2026-12-19T00:00:00.000Z') + (tick++) * 1000)
  const rot = new AuditLedger({ file, maxBytes: 1300, keep: 3, now })
  const total = 40
  for (let i = 0; i < total; i++) rot.record('diagnostic.doctor', { overall: 'ok', i })
  assert.ok(fs.existsSync(file + '.1'), 'rotation should have produced .1')
  const merged = rot.events({ limit: 500 })
  assert.equal(merged.length, total)
  assert.deepEqual(merged.map((e) => e.i), Array.from({ length: total }, (_, i) => i), 'rotated history must be merged chronologically')
  const last3 = rot.events({ limit: 3 })
  assert.deepEqual(last3.map((e) => e.i), [total - 3, total - 2, total - 1])

  // 500-event window: old records are outside the window and must be reported as truncated.
  const bigFile = path.join(dir, 'big-ledger.jsonl')
  let tick2 = 0
  const big = new AuditLedger({ file: bigFile, maxBytes: 4 * 1024 * 1024, keep: 3, now: () => new Date(Date.parse('2026-12-20T00:00:00.000Z') + (tick2++) * 1000) })
  for (let i = 0; i < 530; i++) big.record('diagnostic.doctor', { overall: 'ok', i })
  const window = big.events({ limit: 500 })
  assert.equal(window.length, 500)
  assert.equal(window[0].i, 30)
  assert.equal(window.at(-1).i, 529)
  const summary = big.summary({ limit: 10 })
  assert.equal(summary.total, 500)
  assert.equal(summary.available, 530)
  assert.equal(summary.truncated, true)
  assert.equal(summary.events.length, 10)
  assert.match(formatAudit(summary), /530/)
})

/* --------------------------------------------------------------- settings / G */

test('settings: corrupt JSON is backed up (.corrupt timestamp, unique, finite) before default fallback and diagnostics stay clean', async () => {
  const base = await makeTemp()
  const downloads = path.join(base, 'downloads')
  fs.mkdirSync(downloads)
  const stateDir = path.join(base, '.dl-steward')
  fs.mkdirSync(stateDir)
  const file = path.join(stateDir, 'settings.json')
  const corrupt = '{"connections": 7, "token": "SETTINGS-SECRET-VALUE"'
  fs.writeFileSync(file, corrupt)
  const manager = {
    defaultDir: downloads, allowedRoots: [downloads], maxConcurrent: 3, connections: 7, autoSpeedUp: true, maxRetries: 1,
    requestTimeoutMs: 30000, defaultSpeedLimit: 0, hfMirror: 'https://hf-mirror.com', githubMirrors: ['https://github.com'], githubAutoSelect: true,
    defaultConflictPolicy: 'keepBoth', preserveLastModified: false, verifySsl: true, stateFile: path.join(stateDir, 'state.json'),
    _pathKey: (value) => path.resolve(value).toLowerCase(), _pump() {}, _schedulePersist() {},
  }
  const snap = settings.loadSettings(manager)
  assert.equal(snap.connections, 7, 'current manager values are the fallback')
  assert.equal(fs.readFileSync(file, 'utf8'), corrupt, 'corrupt original stays in place')
  const backups1 = fs.readdirSync(stateDir).filter((name) => /^settings\.json\.corrupt-\d{4}-\d{2}-\d{2}T/.test(name))
  assert.equal(backups1.length, 1)
  assert.equal(fs.readFileSync(path.join(stateDir, backups1[0]), 'utf8'), corrupt)
  const diag = manager.__stewardSettingsDiagnostic
  assert.ok(diag, 'diagnostic must be readable from manager')
  assert.equal(diag.status, 'recovered-defaults')
  assert.equal(diag.reason, 'invalid-json')
  assert.equal(diag.backup, backups1[0])
  assert.ok(!JSON.stringify(diag).includes('SETTINGS-SECRET-VALUE'))
  assert.ok(!JSON.stringify(diag).includes(base), 'diagnostic must not contain full paths')
  const snapDiag = Object.prototype.hasOwnProperty.call(snap, 'diagnostics') ? snap.diagnostics : null
  // diagnostics may be exposed as a non-enumerable property; readSettings exposes it too
  assert.ok(snapDiag === null || snapDiag.status === 'recovered-defaults')
  assert.equal(settings.settingsDiagnostics(manager).status, 'recovered-defaults')

  // A second load of the still-corrupt file must create another backup without overwriting the first.
  settings.loadSettings(manager)
  const backups2 = fs.readdirSync(stateDir).filter((name) => /^settings\.json\.corrupt-\d{4}-\d{2}-\d{2}T/.test(name))
  assert.equal(backups2.length, 2)
  for (const name of backups2) assert.equal(fs.readFileSync(path.join(stateDir, name), 'utf8'), corrupt)
})

test('settings: invalid values and apply failures are also backed up and leave the manager usable', async () => {
  const base = await makeTemp()
  const downloads = path.join(base, 'downloads')
  fs.mkdirSync(downloads)
  const stateDir = path.join(base, '.dl-steward')
  fs.mkdirSync(stateDir)
  const file = path.join(stateDir, 'settings.json')
  const state = { connections: 8 }
  const manager = {
    defaultDir: downloads, allowedRoots: [downloads], maxConcurrent: 3, autoSpeedUp: true, maxRetries: 1,
    get connections() { return state.connections }, set connections(value) { if (value === 9) throw new Error('C:\\SECRET-PATH\\boom'); state.connections = value },
    requestTimeoutMs: 30000, defaultSpeedLimit: 0, hfMirror: 'https://hf-mirror.com', githubMirrors: ['https://github.com'], githubAutoSelect: true,
    defaultConflictPolicy: 'keepBoth', preserveLastModified: false, verifySsl: true, stateFile: path.join(stateDir, 'state.json'),
    _pathKey: (value) => path.resolve(value).toLowerCase(), _pump() {}, _schedulePersist() {},
  }
  const invalidValues = JSON.stringify({ connections: 999, note: 'SETTINGS-SECRET-VALUE' })
  fs.writeFileSync(file, invalidValues)
  settings.loadSettings(manager)
  assert.equal(manager.connections, 8)
  assert.equal(manager.__stewardSettingsDiagnostic.status, 'recovered-defaults')
  assert.equal(manager.__stewardSettingsDiagnostic.reason, 'invalid-values')
  const backupNames = fs.readdirSync(stateDir).filter((name) => /^settings\.json\.corrupt-/.test(name))
  assert.equal(backupNames.length, 1)
  assert.equal(fs.readFileSync(path.join(stateDir, backupNames[0]), 'utf8'), invalidValues)

  const validButApplyFails = JSON.stringify({ connections: 9 })
  fs.writeFileSync(file, validButApplyFails)
  settings.loadSettings(manager)
  assert.equal(manager.connections, 8, 'failed apply must roll back to the previous snapshot')
  assert.equal(manager.maxConcurrent, 3)
  assert.equal(manager.__stewardSettingsDiagnostic.status, 'recovered-defaults')
  assert.equal(manager.__stewardSettingsDiagnostic.reason, 'apply-failed')
  assert.ok(!JSON.stringify(settings.settingsDiagnostics(manager)).includes('SECRET-PATH'))
  const backupNames2 = fs.readdirSync(stateDir).filter((name) => /^settings\.json\.corrupt-/.test(name))
  assert.equal(backupNames2.length, 2)
  assert.equal(fs.readFileSync(path.join(stateDir, backupNames2.find((name) => name !== backupNames[0])), 'utf8'), validButApplyFails)

  fs.writeFileSync(file, JSON.stringify({ connections: 6 }))
  const good = settings.loadSettings(manager)
  assert.equal(good.connections, 6)
  assert.equal(settings.settingsDiagnostics(manager).status, 'ok')
})
