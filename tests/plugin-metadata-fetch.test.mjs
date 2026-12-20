import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { defaultFetchJson, resolveRegistryTarball } from '../lib/plugin-manager-bridge.js'

const integrity = 'sha512-' + crypto.createHash('sha512').update('steward-metadata-fixture').digest('base64')

async function withServer(t, handler) {
  const server = http.createServer(handler)
  await listenSafe(server)
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('registry metadata fetch does not depend on the host global fetch', async (t) => {
  const base = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: 'steward-metadata-probe', 'dist-tags': { latest: '1.2.3' } }))
  })
  const originalFetch = globalThis.fetch
  let hostFetchCalls = 0
  globalThis.fetch = async () => {
    hostFetchCalls += 1
    const error = new TypeError('fetch failed')
    error.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:17890'), { code: 'ECONNREFUSED' })
    throw error
  }
  try {
    const meta = await defaultFetchJson(base + '/steward-metadata-probe', { timeoutMs: 2000 })
    assert.equal(meta.name, 'steward-metadata-probe')
    assert.equal(hostFetchCalls, 0, 'metadata must use its own Node HTTP transport instead of the possibly broken host fetch/proxy')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('registry metadata fetch falls back when the primary registry fails', async (t) => {
  const unavailable = await withServer(t, (req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end('{"error":"temporarily unavailable"}')
  })
  const mirror = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: 'steward-metadata-probe', 'dist-tags': { latest: '1.2.3' } }))
  })
  const meta = await defaultFetchJson(unavailable + '/steward-metadata-probe', {
    timeoutMs: 2000,
    fallbackUrls: [mirror + '/steward-metadata-probe'],
  })
  assert.equal(meta.name, 'steward-metadata-probe')
  assert.equal(meta['dist-tags'].latest, '1.2.3')
})

test('official npm package resolution offers the public mirror as metadata fallback', async () => {
  let seen = null
  const resolved = await resolveRegistryTarball(
    { kind: 'registry', name: 'dsh-cost-meter', range: '' },
    {
      async fetchJson(url, options) {
        seen = { url, options }
        return {
          'dist-tags': { latest: '1.9.119' },
          versions: { '1.9.119': { version: '1.9.119', dist: { tarball: 'https://registry.npmmirror.com/dsh-cost-meter/-/dsh-cost-meter-1.9.119.tgz', integrity } } },
        }
      },
    }
  )
  assert.equal(seen.url, 'https://registry.npmjs.org/dsh-cost-meter')
  assert.deepEqual(seen.options.fallbackUrls, ['https://registry.npmmirror.com/dsh-cost-meter'])
  assert.equal(resolved.version, '1.9.119')
  assert.equal(resolved.url, 'https://registry.npmmirror.com/dsh-cost-meter/-/dsh-cost-meter-1.9.119.tgz')
  assert.equal(resolved.integrity.algorithm, 'sha512')
})

test('private registry package resolution never offers the public npm mirror', async () => {
  let seen = null
  await resolveRegistryTarball(
    { kind: 'registry', name: '@corp/private-plugin', range: '' },
    {
      async fetchJson(url, options) {
        seen = { url, options }
        return {
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { version: '1.0.0', dist: { tarball: 'https://npm.corp.example/@corp/private-plugin/-/private-plugin-1.0.0.tgz', integrity } } },
        }
      },
    },
    'https://npm.corp.example/'
  )
  assert.equal(seen.url, 'https://npm.corp.example/@corp%2fprivate-plugin')
  assert.deepEqual(seen.options.fallbackUrls, [])
})
