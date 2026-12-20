import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRegistryBridge } from '../lib/registry-bridge.js'

const tarballIntegrity = 'sha512-' + crypto.createHash('sha512').update('steward-tarball-bytes').digest('base64')

function httpGet(url, headers = {}, signal) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, signal }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

test('registry bridge: trickling primary times out by absolute deadline and falls back without leaking authorization', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-bridge-fallback-'))
  const tarball = path.join(dir, 'pkg.tgz')
  await fsp.writeFile(tarball, 'steward-tarball-bytes')
  const authSeen = { primary: null, fallback: null }
  let primaryHits = 0
  let fallbackHits = 0
  const primary = http.createServer((req, res) => {
    primaryHits += 1
    authSeen.primary = req.headers.authorization || null
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"name":"steward-slow-pkg","versions":{')
    const timer = setInterval(() => { if (!res.destroyed) res.write(' ') }, 20)
    res.on('close', () => clearInterval(timer))
  })
  const fallback = http.createServer((req, res) => {
    fallbackHits += 1
    authSeen.fallback = req.headers.authorization || null
    if (req.url === '/steward-slow-pkg') {
      const base = `http://127.0.0.1:${fallback.address().port}`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name: 'steward-slow-pkg',
        'dist-tags': { latest: '1.2.3' },
        versions: { '1.2.3': { name: 'steward-slow-pkg', version: '1.2.3', dist: { tarball: `${base}/steward-slow-pkg/-/steward-slow-pkg-1.2.3.tgz`, integrity: tarballIntegrity } } },
      }))
      return
    }
    res.writeHead(404); res.end()
  })
  await listenSafe(primary)
  await listenSafe(fallback)
  const downloadCalls = []
  const bridge = createRegistryBridge({
    registry: `http://127.0.0.1:${primary.address().port}/`,
    metadataFallbacks: [`http://127.0.0.1:${fallback.address().port}/`],
    metadataTimeoutMs: 120,
    metadataBackoffMs: 5000,
    download: async (_manager, request) => { downloadCalls.push(request.url); return tarball },
  })
  t.after(async () => {
    bridge.dispose()
    await closeServer(primary)
    await closeServer(fallback)
    await fsp.rm(dir, { recursive: true, force: true })
  })
  const localUrl = await bridge.start()

  const started = Date.now()
  const first = await httpGet(localUrl + 'steward-slow-pkg', { authorization: 'Bearer primary-only-secret' })
  const elapsed = Date.now() - started
  assert.equal(first.status, 200)
  assert.equal(first.headers['x-steward-metadata-registry'], `http://127.0.0.1:${fallback.address().port}`)
  assert.equal(first.headers['x-steward-rewritten-tarballs'], '1')
  assert.ok(elapsed >= 100 && elapsed < 2500, `fallback must happen promptly after the 120 ms deadline (took ${elapsed} ms)`)
  // SEC-06: credentials are only forwarded to public HTTPS upstreams. The
  // primary here is plain HTTP on loopback, so the caller's authorization
  // header must be dropped instead of leaked to the local registry.
  assert.equal(authSeen.primary, null, 'authorization must not be sent to an HTTP loopback registry')
  assert.equal(authSeen.fallback, null, 'authorization must never be copied to the metadata fallback registry')
  const meta = JSON.parse(first.body.toString('utf8'))
  const rewritten = meta.versions['1.2.3'].dist.tarball
  assert.equal(rewritten, `${localUrl}steward-slow-pkg/-/steward-slow-pkg-1.2.3.tgz`)

  // The rewritten canonical tarball URL still downloads through Steward, even
  // though its metadata (and therefore source URL) came from the fallback.
  const tarballResponse = await httpGet(rewritten)
  assert.equal(tarballResponse.status, 200)
  assert.equal(tarballResponse.body.toString('utf8'), 'steward-tarball-bytes')
  assert.deepEqual(downloadCalls, [`http://127.0.0.1:${fallback.address().port}/steward-slow-pkg/-/steward-slow-pkg-1.2.3.tgz`])

  // After the first timeout the primary is cooling down: another package
  // lookup must go straight to the fallback instead of paying another 120 ms.
  fallbackHits = 0
  const second = await httpGet(localUrl + 'steward-slow-pkg')
  assert.equal(second.status, 200)
  assert.equal(fallbackHits, 1)
  assert.equal(primaryHits, 1, 'primary must not be retried during the cooldown window')
})

test('registry bridge: metadata deadline fails fast with 504 when no fallback exists', async (t) => {
  const primary = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"name":"steward-hanging-pkg","versions":{')
    const timer = setInterval(() => { if (!res.destroyed) res.write(' ') }, 20)
    res.on('close', () => clearInterval(timer))
  })
  await listenSafe(primary)
  const bridge = createRegistryBridge({
    registry: `http://127.0.0.1:${primary.address().port}/`,
    metadataFallbacks: [],
    metadataTimeoutMs: 120,
    download: async () => { throw new Error('must not download') },
  })
  t.after(async () => { bridge.dispose(); await closeServer(primary) })
  const localUrl = await bridge.start()
  const started = Date.now()
  const response = await httpGet(localUrl + 'steward-hanging-pkg')
  const elapsed = Date.now() - started
  assert.equal(response.status, 504)
  assert.match(response.body.toString('utf8'), /metadata deadline exceeded/)
  assert.equal(response.headers['retry-after'], '1')
  assert.ok(elapsed >= 100 && elapsed < 2500, `bridge must reject the trickle itself, not wait for pnpm's timeout (took ${elapsed} ms)`)
})

test('registry bridge: healthy primary keeps serving rewritten metadata without touching fallback', async (t) => {
  const authSeen = []
  let fallbackHits = 0
  const primary = http.createServer((req, res) => {
    authSeen.push(req.headers.authorization || null)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: 'steward-fast-pkg',
      versions: { '2.0.0': { name: 'steward-fast-pkg', version: '2.0.0', dist: { tarball: '/steward-fast-pkg/-/steward-fast-pkg-2.0.0.tgz', integrity: tarballIntegrity } } },
    }))
  })
  const fallback = http.createServer((req, res) => { fallbackHits += 1; res.writeHead(500); res.end('unused') })
  await listenSafe(primary)
  await listenSafe(fallback)
  const bridge = createRegistryBridge({
    registry: `http://127.0.0.1:${primary.address().port}/`,
    metadataFallbacks: [`http://127.0.0.1:${fallback.address().port}/`],
    metadataTimeoutMs: 500,
    download: async () => { throw new Error('must not download') },
  })
  t.after(async () => { bridge.dispose(); await closeServer(primary); await closeServer(fallback) })
  const localUrl = await bridge.start()
  const response = await httpGet(localUrl + 'steward-fast-pkg', { authorization: 'Bearer intended-for-primary' })
  assert.equal(response.status, 200)
  assert.equal(response.headers['x-steward-metadata-registry'], `http://127.0.0.1:${primary.address().port}`)
  assert.equal(fallbackHits, 0)
  // SEC-06: the upstream is HTTP loopback, so the bearer token is not forwarded.
  assert.deepEqual(authSeen, [null])
  const meta = JSON.parse(response.body.toString('utf8'))
  assert.equal(meta.versions['2.0.0'].dist.tarball, `${localUrl}steward-fast-pkg/-/steward-fast-pkg-2.0.0.tgz`)
})
