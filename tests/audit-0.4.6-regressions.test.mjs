// 0.4.6 acceptance regressions: credential boundary, owned-file reclamation,
// and an irrevocable publication commit. All servers are loopback-only.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DownloadManager } from '../lib/downloader.js'

const roots = []
async function tempRoot() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-046-'))
  roots.push(root)
  return root
}
test.after(async () => { for (const root of roots) await fsp.rm(root, { recursive: true, force: true }).catch(() => {}) })

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) }) }
}
async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}
function makeManager(root, extra = {}) {
  const defaultDir = path.join(root, 'downloads')
  fs.mkdirSync(defaultDir, { recursive: true })
  return new DownloadManager({
    defaultDir, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, persist: false,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024,
    requestTimeoutMs: 3000, segmentStallMs: 1500, ...extra,
  })
}
function deferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}
function patchPromiseMethod(name, factory) {
  const original = fsp[name]
  fsp[name] = factory(original)
  return () => { fsp[name] = original }
}
function tinyPublisher(payload, received) {
  return (req, res) => {
    if (received) received.push({ url: req.url, headers: req.headers })
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' })
    res.end(payload)
  }
}

test('P0 credential boundary: automatic Hugging Face mirror rewrite strips origin credentials on the first hop', async () => {
  const payload = crypto.randomBytes(4096)
  const received = []
  const mirror = await startServer(tinyPublisher(payload, received))
  // This regression isolates the download credential boundary against a
  // loopback mirror. Provider metadata is optional and normally consults the
  // public Hugging Face API; disable it here so the test never needs Internet.
  const manager = makeManager(await tempRoot(), { hfMirror: mirror.url, providerVerification: false })
  try {
    const task = manager.submit('https://huggingface.co/datasets/private-org/private-repo/resolve/main/secret.bin', {
      name: 'private.bin',
      headers: ['Authorization: Bearer hf_PRIVATE_CREDENTIAL', 'Cookie: session=PRIVATE_COOKIE', 'X-Api-Key: PRIVATE_CUSTOM', 'X-Custom-Token: PRIVATE_TRACE', 'User-Agent: steward-acceptance'],
    })
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(done.filePath), payload)
    assert.equal(received.length, 1)
    const h = received[0].headers
    assert.equal(h.authorization, undefined, 'Authorization must never reach a mirror')
    assert.equal(h.cookie, undefined, 'Cookie must never reach a mirror')
    assert.equal(h['x-api-key'], undefined)
    assert.equal(h['x-custom-token'], undefined)
    assert.equal(h['user-agent'], 'steward-acceptance', 'ordinary request headers remain usable')
  } finally { await manager.dispose(); await mirror.close() }
})

test('P0 credential boundary: an explicitly trusted same-origin download still receives its configured headers', async () => {
  const payload = crypto.randomBytes(4096)
  const received = []
  const origin = await startServer(tinyPublisher(payload, received))
  const manager = makeManager(await tempRoot())
  try {
    const task = manager.submit(origin.url + '/private/same-origin.bin', {
      name: 'same-origin.bin',
      headers: ['Authorization: Bearer SAME_ORIGIN_OK', 'Cookie: sid=SAME_ORIGIN_COOKIE', 'X-Api-Key: SAME_ORIGIN_KEY', 'User-Agent: steward-acceptance'],
    })
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(done.filePath), payload)
    assert.equal(received.length, 1)
    const h = received[0].headers
    assert.equal(h.authorization, 'Bearer SAME_ORIGIN_OK')
    assert.equal(h.cookie, 'sid=SAME_ORIGIN_COOKIE')
    assert.equal(h['x-api-key'], 'SAME_ORIGIN_KEY')
  } finally { await manager.dispose(); await origin.close() }
})

test('P1 persistence: active segment transports never leak into a state checkpoint', async () => {
  const payload = crypto.randomBytes(512 * 1024)
  let active = 0
  const origin = await startServer((req, res) => {
    active += 1
    res.once('close', () => { active -= 1 })
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    const start = match ? Number(match[1]) : 0
    const end = match && match[2] !== '' ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1
    const body = payload.subarray(start, end + 1)
    const headers = { 'content-length': body.length, 'accept-ranges': 'bytes', etag: '"v1"' }
    if (match) headers['content-range'] = `bytes ${start}-${end}/${payload.length}`
    res.writeHead(match ? 206 : 200, headers)
    let offset = 0
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return }
      const piece = body.subarray(offset, Math.min(body.length, offset + 8 * 1024))
      offset += piece.length
      res.write(piece)
      if (offset >= body.length) { clearInterval(timer); res.end() }
    }, 4)
    res.once('close', () => clearInterval(timer))
  })
  const root = await tempRoot()
  const manager = makeManager(root, { persist: true, connections: 2, maxConnectionsPerHost: 2, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, tailHedgeEnabled: false })
  try {
    const task = manager.submit(origin.url + '/live-state.bin', { name: 'live-state.bin' })
    await waitFor(() => {
      const live = manager.tasks.get(task.id)
      return active > 0 && Array.isArray(live?._segments) && live._segments.some((seg) => seg._activeRes)
    }, 4000, 'an active segment transport')
    await manager.flushState()
    const persisted = JSON.parse(await fsp.readFile(manager.stateFile, 'utf8'))
    const savedSegments = persisted.tasks.find((item) => item.id === task.id).segments
    assert.equal(savedSegments.length, 2)
    for (const seg of savedSegments) {
      assert.deepEqual(Object.keys(seg).sort(), ['done', 'end', 'index', 'received', 'sourceIndex', 'start'])
    }
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(done.filePath), payload)
  } finally { await manager.dispose(); await origin.close() }
})

test('P1 owned cleanup: removing a completed task with deleteFile reclaims its file and frees the name for a fresh download', async () => {
  let payload = Buffer.from('first-download-'.repeat(256))
  const origin = await startServer((req, res) => tinyPublisher(payload)(req, res))
  const manager = makeManager(await tempRoot())
  try {
    const first = manager.submit(origin.url + '/reuse.bin', { name: 'reuse.bin', conflict: 'overwrite' })
    const done1 = (await manager.wait(first.id, 6000)).tasks[0]
    assert.equal(done1.status, 'completed', JSON.stringify(done1))
    const removed = await manager.remove(done1.id, { deleteFile: true })
    assert.equal(removed.fileDeleted, true)
    assert.equal(fs.existsSync(done1.filePath), false, 'completed garbage must be reclaimable')
    payload = Buffer.from('second-download-'.repeat(256))
    const second = manager.submit(origin.url + '/reuse.bin', { name: 'reuse.bin', conflict: 'overwrite' })
    const done2 = (await manager.wait(second.id, 6000)).tasks[0]
    assert.equal(done2.status, 'completed', JSON.stringify(done2))
    assert.deepEqual(await fsp.readFile(done2.filePath), payload)
  } finally { await manager.dispose(); await origin.close() }
})

test('P1 owned cleanup: remove(deleteFile) preserves a different file that replaced the completed output at the same path', async () => {
  const payload = crypto.randomBytes(8192)
  const replacement = Buffer.from('external-replacement-' + 'r'.repeat(2048))
  const origin = await startServer(tinyPublisher(payload))
  const manager = makeManager(await tempRoot())
  try {
    const task = manager.submit(origin.url + '/owned.bin', { name: 'owned.bin', conflict: 'overwrite' })
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    await fsp.unlink(done.filePath)
    await fsp.writeFile(done.filePath, replacement)
    const removed = await manager.remove(done.id, { deleteFile: true })
    assert.equal(removed.fileDeleted, false)
    assert.deepEqual(await fsp.readFile(done.filePath), replacement, 'a same-path foreign file is never deleted')
  } finally { await manager.dispose(); await origin.close() }
})

test('P1 irrevocable commit: dispose during finalization waits for the verified publish and never reports a revocable pause', async () => {
  const oldBytes = Buffer.from('old-file-' + 'o'.repeat(2048))
  const newBytes = crypto.randomBytes(72 * 1024)
  const origin = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    const start = m ? Number(m[1]) : 0
    const end = m && m[2] !== '' ? Math.min(newBytes.length - 1, Number(m[2])) : newBytes.length - 1
    const headers = { 'content-length': end - start + 1, 'accept-ranges': 'bytes' }
    if (m) headers['content-range'] = `bytes ${start}-${end}/${newBytes.length}`
    res.writeHead(m ? 206 : 200, headers)
    res.end(newBytes.subarray(start, end + 1))
  })
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'dispose.bin')
  const part = final + '.steward.part'
  const manager = makeManager(root)
  await fsp.writeFile(final, oldBytes)
  const gate = deferred(); const publishStarted = deferred(); let armed = true
  const restore = patchPromiseMethod('link', (orig) => async function (from, to) {
    if (armed && String(from) === part && String(to) === final) { armed = false; publishStarted.resolve(); await gate.promise }
    return orig.call(this, from, to)
  })
  try {
    const task = manager.submit(origin.url + '/dispose.bin', { name: 'dispose.bin', conflict: 'overwrite' })
    await publishStarted.promise
    const disposing = manager.dispose()
    assert.equal(manager.get(task.id).status, 'downloading', 'dispose must not turn an active commit into a paused task')
    gate.resolve()
    await disposing
    assert.equal(manager.get(task.id).status, 'completed')
    assert.deepEqual(await fsp.readFile(final), newBytes)
    assert.equal(fs.existsSync(part), false)
    assert.deepEqual((await fsp.readdir(path.dirname(final))).filter((n) => n.includes('.steward.bak')), [])
  } finally { gate.resolve(); restore(); await manager.dispose(); await origin.close() }
})

test('P1 pause during finalization leaves no contradiction and resumes only by reporting completed', async () => {
  const newBytes = crypto.randomBytes(72 * 1024)
  const origin = await startServer(tinyPublisher(newBytes))
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'pause-commit.bin')
  const part = final + '.steward.part'
  const manager = makeManager(root)
  const gate = deferred(); const publishStarted = deferred(); let armed = true
  const restore = patchPromiseMethod('link', (orig) => async function (from, to) {
    if (armed && String(from) === part && String(to) === final) { armed = false; publishStarted.resolve(); await gate.promise }
    return orig.call(this, from, to)
  })
  try {
    const task = manager.submit(origin.url + '/pause-commit.bin', { name: 'pause-commit.bin', conflict: 'overwrite' })
    await publishStarted.promise
    manager.pause(task.id)
    gate.resolve()
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.throws(() => manager.pause(task.id), /不能暂停/)
    assert.deepEqual(await fsp.readFile(final), newBytes)
    assert.equal(fs.existsSync(part), false)
    assert.ok(!(manager.list()).some((t) => t.status === 'paused'))
  } finally { gate.resolve(); restore(); await manager.dispose(); await origin.close() }
})
