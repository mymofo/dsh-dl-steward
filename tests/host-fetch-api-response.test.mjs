import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { installHostFetchTakeover } from '../lib/host-fetch-takeover.js'

async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server)
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}

async function makeManager(root) {
  const dir = path.join(root, 'downloads')
  await fsp.mkdir(dir, { recursive: true })
  return new DownloadManager({
    defaultDir: dir, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    requestTimeoutMs: 3000, segmentStallMs: 1500,
  })
}

test('host fetch: .so XML/JSON APIs and direct-looking JSON responses stay native and create no tasks', async () => {
  const xml = '<?xml version="1.0"?><i><chatid>123</chatid><d p="1,2,3,4:5">老弹幕</d></i>'
  const payloads = [
    ['/x/v1/dm/list.so?oid=123', 'text/xml; charset=utf-8', xml],
    ['/x/v1/dm/list.so?oid=456', 'application/octet-stream', xml],
    ['/api/export?file=feed', 'application/json; charset=utf-8', '{"ok":true,"items":[1,2]}'],
    ['/api/export?file=atom', 'application/atom+xml; charset=utf-8', '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"/>'],
    ['/not-found.so?oid=789', 'application/problem+json', '{"code":-404}'],
  ]
  const srv = await startServer((req, res) => {
    const i = payloads.findIndex(([route]) => route === req.url)
    if (i < 0) { res.writeHead(500); res.end(); return }
    if (i === 4) { res.writeHead(404, { 'content-type': payloads[i][1] }); res.end(payloads[i][2]); return }
    res.writeHead(200, { 'content-type': payloads[i][1] })
    res.end(payloads[i][2])
  })
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-host-api-'))
  const manager = await makeManager(root)
  const dispose = installHostFetchTakeover(manager, { allowLoopback: true })
  try {
    for (let i = 0; i < payloads.length; i += 1) {
      const [route, type, expected] = payloads[i]
      const response = await globalThis.fetch(srv.url + route)
      assert.equal(response.status, i === 4 ? 404 : 200)
      assert.equal(response.headers.get('content-type'), type)
      assert.equal(response.headers.get('x-steward-task-id'), null)
      if (type.includes('json')) assert.deepEqual(await response.json(), JSON.parse(expected))
      else assert.equal(await response.text(), expected)
    }
    assert.deepEqual(manager.list(), [], 'API responses must not be registered as downloads')
  } finally {
    dispose(); manager.dispose(); await srv.close(); await fsp.rm(root, { recursive: true, force: true })
  }
})

test('host fetch: real binary .so and explicit attachment responses are still taken over by Steward', async () => {
  const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 0x5a)])
  const attachment = Buffer.from('{"export":true,"rows":[1,2,3]}')
  let elfRequests = 0
  let attachmentRequests = 0
  const srv = await startServer((req, res) => {
    if (req.url === '/cdn/libnative.so') {
      elfRequests += 1
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': elf.length })
      res.end(elf); return
    }
    if (req.url === '/api/export?file=data') {
      attachmentRequests += 1
      res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="export.json"', 'content-length': attachment.length })
      res.end(attachment); return
    }
    res.writeHead(404); res.end()
  })
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-host-binary-'))
  const manager = await makeManager(root)
  const dispose = installHostFetchTakeover(manager, { allowLoopback: true })
  try {
    for (const [route, data] of [['/cdn/libnative.so', elf], ['/api/export?file=data', attachment]]) {
      const response = await globalThis.fetch(srv.url + route)
      const id = response.headers.get('x-steward-task-id')
      assert.ok(id, route + ' should carry a Steward task id')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
      assert.equal(manager.get(id).status, 'completed')
    }
    assert.equal(elfRequests, 2, 'one header probe plus the Steward download')
    assert.equal(attachmentRequests, 2)
    assert.equal(manager.list().length, 2)
    assert.equal(manager.list().filter((task) => task.fileName === 'list.so').length, 0)
  } finally {
    dispose(); manager.dispose(); await srv.close(); await fsp.rm(root, { recursive: true, force: true })
  }
})
