import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveSafeTarget } from '../lib/security.js'
import { DownloadManager } from '../lib/downloader.js'
import { normalizeDohEndpoints, DEFAULT_DOH_ENDPOINTS } from '../lib/doh-resolver.js'

const HIJACKED_URL = 'https://github.com/mymofo/dsh-github-desk/archive/refs/tags/v0.3.0.zip'
const PUBLIC_ADDRESS = '20.205.243.166'

test('DoH fallback: hosts-hijacked domain resolves to a public IP and pins it', async () => {
  let asked = ''
  const target = await resolveSafeTarget(HIJACKED_URL, {
    allowPrivateNetwork: false,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    dohFallback: true,
    dohResolveFn: async (host) => {
      asked = host
      return [{ address: PUBLIC_ADDRESS, family: 4 }]
    },
  })
  assert.equal(asked, 'github.com')
  assert.equal(target.address, PUBLIC_ADDRESS)
  assert.equal(target.family, 4)
  assert.equal(target.resolvedVia, 'doh')
  await new Promise((resolve, reject) => {
    target.lookup('github.com', { all: true }, (error, records) => {
      if (error) reject(error)
      else {
        assert.deepEqual(records, [{ address: PUBLIC_ADDRESS, family: 4 }])
        resolve()
      }
    })
  })
})

test('DoH fallback: private-only or failed DoH answers keep the original block', async () => {
  for (const dohResolveFn of [
    async () => [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.8', family: 4 }],
    async () => { throw new Error('DoH unavailable') },
    async () => [],
  ]) {
    await assert.rejects(resolveSafeTarget(HIJACKED_URL, {
      allowPrivateNetwork: false,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      dohFallback: true,
      dohResolveFn,
    }), (error) => {
      assert.equal(error.code, 'STEWARD_URL_BLOCKED')
      assert.match(error.message, /127\.0\.0\.1/)
      return true
    })
  }
})

test('DoH fallback: numeric private IPs and local-only hostnames never use DoH', async () => {
  let calls = 0
  const dohResolveFn = async () => {
    calls += 1
    return [{ address: PUBLIC_ADDRESS, family: 4 }]
  }
  await assert.rejects(resolveSafeTarget('http://127.0.0.1/x', { allowPrivateNetwork: false, dohFallback: true, dohResolveFn }), (error) => error.code === 'STEWARD_URL_BLOCKED')
  await assert.rejects(resolveSafeTarget('http://localhost/x', {
    allowPrivateNetwork: false,
    dohFallback: true,
    dohResolveFn,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  }), (error) => error.code === 'STEWARD_URL_BLOCKED')
  assert.equal(calls, 0)
})

test('DownloadManager enables DoH fallback by default and allows disabling it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-doh-'))
  const manager = new DownloadManager({
    defaultDir: path.join(root, 'downloads'),
    allowedRoots: [root],
    allowPrivateNetwork: false,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    dohResolver: async () => [{ address: PUBLIC_ADDRESS, family: 4 }],
  })
  const disabled = new DownloadManager({
    defaultDir: path.join(root, 'disabled'),
    allowedRoots: [root],
    allowPrivateNetwork: false,
    dohFallback: false,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    dohResolver: async () => [{ address: PUBLIC_ADDRESS, family: 4 }],
  })
  try {
    const target = await manager._resolveSafeTarget(HIJACKED_URL)
    assert.equal(target.address, PUBLIC_ADDRESS)
    assert.equal(target.resolvedVia, 'doh')
    await assert.rejects(disabled._resolveSafeTarget(HIJACKED_URL), (error) => error.code === 'STEWARD_URL_BLOCKED')
  } finally {
    manager.dispose()
    disabled.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('DoH endpoints are normalized to HTTPS only with safe defaults', () => {
  assert.deepEqual(DEFAULT_DOH_ENDPOINTS, ['https://doh.pub/dns-query', 'https://dns.alidns.com/resolve'])
  assert.deepEqual(normalizeDohEndpoints('https://doh.pub/dns-query, http://insecure.example/dns, https://dns.alidns.com/resolve'), [
    'https://doh.pub/dns-query',
    'https://dns.alidns.com/resolve',
  ])
  assert.deepEqual(normalizeDohEndpoints('http://insecure.example/dns'), [...DEFAULT_DOH_ENDPOINTS])
})
