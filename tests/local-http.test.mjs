import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createLocalHttpTool, localHttpRequest, parseRequestUrl, LocalHttpError } from '../lib/local-http.js'
import { __testing as pluginTesting } from '../index.js'

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

test('steward_local_http: declares the host output contract and renders JSON text', () => {
  const tool = createLocalHttpTool()
  assert.equal(typeof tool.output, 'object')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(tool.output.schema.type, 'object')
  assert.equal(tool.output.schema.properties.headers.additionalProperties, true)
  assert.equal(tool.parameters.properties.headers.additionalProperties, true)
  const value = { ok: true, status: 200, httpOk: true, headers: { 'content-type': 'text/plain' }, body: 'pong' }
  assert.deepEqual(tool.output.render({ url: 'http://127.0.0.1:1/' }, value), [{ type: 'text', text: JSON.stringify(value) }])
  const failed = { ok: false, errorCode: 'STEWARD_LOCAL_HTTP_TIMEOUT', error: 'timeout' }
  assert.deepEqual(tool.output.render({}, failed), [{ type: 'text', text: JSON.stringify(failed) }])
})

test('steward_local_http: registered tool only accepts an explicit URL; never remote hosts or embedded credentials', async () => {
  const tool = createLocalHttpTool()
  assert.equal(tool.name, 'steward_local_http')
  assert.equal(pluginTesting.createLocalHttpTool().name, 'steward_local_http')
  assert.deepEqual(tool.parameters.required, ['url'])
  assert.match(tool.description, /不是下载工具/)
  assert.equal('method' in tool.parameters.properties, false)
  assert.equal('body' in tool.parameters.properties, false)
  for (const url of ['http://127.0.0.1:1234/a', 'http://localhost/a', 'http://[::1]:99/a', 'https://localhost:8443/a']) {
    assert.equal(parseRequestUrl(url).protocol.startsWith('http'), true, url)
  }
  for (const url of [
    'http://127.0.0.1@evil.example/api',
    'file:///C:/Windows/win.ini',
    'ftp://127.0.0.1/a',
    'http://user:pass@127.0.0.1:1234/a',
    'not a url',
  ]) {
    const result = await tool.execute({ url })
    assert.equal(result.ok, false, url)
    assert.equal(result.errorCode, 'STEWARD_LOCAL_HTTP_INVALID_URL', url)
    assert.equal(JSON.stringify(result).includes('user:pass'), false)
  }
  const remote = await tool.execute({ url: 'https://example.org/api' })
  assert.equal(remote.ok, false)
  assert.equal(remote.errorCode, 'STEWARD_LOCAL_HTTP_NOT_LOOPBACK')
  assert.match(remote.error, /steward_download/)
  const lookalike = await tool.execute({ url: 'http://localhost.evil.example/api' })
  assert.equal(lookalike.ok, false)
  assert.equal(lookalike.errorCode, 'STEWARD_LOCAL_HTTP_NOT_LOOPBACK')
  const mapped = await tool.execute({ url: 'http://[::ffff:127.0.0.1]/api' })
  assert.equal(mapped.ok, false)
  assert.equal(mapped.errorCode, 'STEWARD_LOCAL_HTTP_NOT_LOOPBACK')
})

test('steward_local_http: GET text API, same-origin redirect and cross-origin credential stripping', async () => {
  const echo = await startServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
  })
  const front = await startServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true,"answer":42}')
    } else if (req.url === '/same') {
      res.writeHead(302, { Location: '/echo?from=same' })
      res.end()
    } else if (req.url?.startsWith('/echo')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ headers: req.headers }))
    } else if (req.url === '/cross') {
      res.writeHead(302, { Location: `${echo.base}/echo?from=cross` })
      res.end()
    } else if (req.url === '/vendor') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.api+json' })
      res.end('{"data":"textual vendor media type"}')
    } else if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('0123456789'.repeat(500))
    } else if (req.url === '/binary') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    } else if (req.url === '/attachment') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="x.txt"' })
      res.end('download me')
    } else if (req.url === '/packed') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' })
      res.end('not actually compressed')
    } else if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' })
      res.end()
    } else if (req.url === '/external') {
      res.writeHead(302, { Location: 'https://example.org/elsewhere' })
      res.end()
    } else if (req.url === '/cred') {
      res.writeHead(302, { Location: `http://user:pass@127.0.0.1:${front.port}/json` })
      res.end()
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('missing')
    }
  })
  const tool = createLocalHttpTool()
  try {
    const get = await tool.execute({ url: `${front.base}/json` })
    assert.equal(get.ok, true)
    assert.equal(get.status, 200)
    assert.equal(get.httpOk, true)
    assert.equal(get.body, '{"ok":true,"answer":42}')
    assert.equal(get.redirected, false)
    assert.equal(get.bytes, Buffer.byteLength(get.body))
    assert.equal(get.url, `${front.base}/json`)
    assert.equal(get.headers['set-cookie'], undefined)

    const missing = await tool.execute({ url: `${front.base}/missing?dry=1` })
    assert.equal(missing.status, 404)
    assert.equal(missing.httpOk, false)
    assert.equal(missing.headers['content-type'], 'text/plain')

    const same = await localHttpRequest({ url: `${front.base}/same`, headers: { Authorization: 'Bearer same-origin' } })
    assert.equal(same.status, 200)
    assert.equal(same.redirected, true)
    assert.equal(same.url, `${front.base}/echo`)
    assert.equal(JSON.parse(same.body).headers.authorization, 'Bearer same-origin')

    const cross = await localHttpRequest({
      url: `${front.base}/cross`,
      headers: { Authorization: 'Bearer secret', Cookie: 'sid=secret', 'X-Trace': 'drop-me', 'User-Agent': 'steward-test' },
    })
    assert.equal(cross.status, 200)
    assert.equal(cross.redirected, true)
    const seen = JSON.parse(cross.body)
    assert.equal(seen.url, '/echo?from=cross')
    assert.equal(seen.headers.authorization, undefined)
    assert.equal(seen.headers.cookie, undefined)
    assert.equal(seen.headers['x-trace'], undefined)
    assert.equal(seen.headers['user-agent'], 'steward-test')
    assert.match(seen.headers.accept, /application\/json/)

    const vendor = await tool.execute({ url: `${front.base}/vendor` })
    assert.equal(vendor.ok, true)
    assert.equal(vendor.body, '{"data":"textual vendor media type"}')

    const large = await tool.execute({ url: `${front.base}/large`, maxBytes: 256 })
    assert.equal(large.ok, true)
    assert.equal(large.truncated, true)
    assert.equal(large.bytes, 256)
    assert.equal(large.body, '0123456789'.repeat(500).slice(0, 256))

    for (const [path, code] of [['/binary', 'STEWARD_LOCAL_HTTP_NOT_TEXT'], ['/attachment', 'STEWARD_LOCAL_HTTP_NOT_TEXT'], ['/packed', 'STEWARD_LOCAL_HTTP_ENCODING_UNSUPPORTED']]) {
      const denied = await tool.execute({ url: front.base + path })
      assert.equal(denied.ok, false, path)
      assert.equal(denied.errorCode, code, path)
    }
    const loop = await tool.execute({ url: `${front.base}/loop` })
    assert.equal(loop.ok, false)
    assert.equal(loop.errorCode, 'STEWARD_LOCAL_HTTP_TOO_MANY_REDIRECTS')
    const external = await tool.execute({ url: `${front.base}/external` })
    assert.equal(external.ok, false)
    assert.equal(external.errorCode, 'STEWARD_LOCAL_HTTP_REDIRECT_BLOCKED')
    assert.equal(external.error.includes('example.org'), false)
    const cred = await tool.execute({ url: `${front.base}/cred` })
    assert.equal(cred.ok, false)
    assert.equal(cred.errorCode, 'STEWARD_LOCAL_HTTP_BAD_REDIRECT')
    assert.equal(JSON.stringify(cred).includes('user:pass'), false)
  } finally {
    await front.close()
    await echo.close()
  }
})

test('steward_local_http: only GET is accepted; headers are validated and loopback failure is contained', async () => {
  let echoedRequests = 0
  const server = await startServer((req, res) => {
    if (req.url === '/bounce') {
      res.writeHead(302, { Location: '/echo' })
      res.end()
      return
    }
    echoedRequests += 1
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('echo')
  })
  const tool = createLocalHttpTool()
  try {
    const bounced = await tool.execute({ url: `${server.base}/bounce` })
    assert.equal(bounced.ok, true)
    assert.equal(bounced.redirected, true)
    assert.equal(echoedRequests, 1)
    const post = await tool.execute({ url: `${server.base}/bounce`, method: 'POST', body: '{"a":1}' })
    assert.equal(post.ok, false)
    assert.equal(post.errorCode, 'STEWARD_LOCAL_HTTP_BAD_METHOD')
    assert.equal(echoedRequests, 1)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'CONNECT', 'TRACE']) {
      const res = await tool.execute({ url: `${server.base}/x`, method })
      assert.equal(res.ok, false, method)
      assert.equal(res.errorCode, 'STEWARD_LOCAL_HTTP_BAD_METHOD', method)
    }
    const badHeader = await tool.execute({ url: `${server.base}/x`, headers: { 'X-A': 'ok\r\nInjected: yes' } })
    assert.equal(badHeader.errorCode, 'STEWARD_LOCAL_HTTP_BAD_HEADER')
    const hostHeader = await tool.execute({ url: `${server.base}/x`, headers: { Host: 'evil.example' } })
    assert.equal(hostHeader.errorCode, 'STEWARD_LOCAL_HTTP_BAD_HEADER')
    const refused = await tool.execute({ url: 'http://127.0.0.1:1/' , timeoutMs: 500 })
    assert.equal(refused.ok, false)
    assert.match(refused.errorCode, /^STEWARD_LOCAL_HTTP_/)
  } finally {
    await server.close()
  }
})

test('steward_local_http: unroutable hostname is unreachable without DNS; slow loopback request times out', async () => {
  const server = await startServer((req, res) => {
    // Deliberately never finishes the response: the client-side timeout must win.
    setTimeout(() => { try { res.end('late') } catch { /* closed */ } }, 5000).unref()
  })
  try {
    const slow = await createLocalHttpTool().execute({ url: `${server.base}/forever`, timeoutMs: 500 })
    assert.equal(slow.ok, false)
    assert.equal(slow.errorCode, 'STEWARD_LOCAL_HTTP_TIMEOUT')
    const started = Date.now()
    await assert.rejects(localHttpRequest({ url: 'http://localhost.:1/' }), (e) => e instanceof LocalHttpError && /^STEWARD_LOCAL_HTTP_/.test(e.code))
    assert.ok(Date.now() - started < 5000)
  } finally {
    await server.close()
  }
})
