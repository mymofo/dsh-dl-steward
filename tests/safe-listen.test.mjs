import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { listenSafe, SAFE_TEST_PORT_MIN, SAFE_TEST_PORT_MAX } from './helpers/safe-listen.mjs'

test('local test servers bind only random ports outside the WHATWG fetch blocked list', async () => {
  assert.equal(SAFE_TEST_PORT_MIN, 20000)
  assert.equal(SAFE_TEST_PORT_MAX, 29999)
  const servers = []
  try {
    for (let i = 0; i < 4; i += 1) {
      const server = http.createServer((_req, res) => res.end('ok'))
      servers.push(server)
      const address = await listenSafe(server)
      assert.ok(address.port >= SAFE_TEST_PORT_MIN && address.port <= SAFE_TEST_PORT_MAX)
    }
    const ports = servers.map((server) => server.address().port)
    assert.equal(new Set(ports).size, ports.length)
    const response = await fetch('http://127.0.0.1:' + ports[0] + '/')
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'ok')
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  }
})
