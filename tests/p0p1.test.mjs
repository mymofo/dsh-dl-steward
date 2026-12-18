import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { DownloadManager, parseHeaderLines, normalizeAlternateUrls } from '../lib/downloader.js'
import { StewardError, resolveSafeTarget, assertHeaderAllowed, headersForRedirect, assertNoHttpsDowngrade } from '../lib/security.js'
import { createTasksHandler } from '../index.js'
import { guardToolCall, guardToolCallDetailed } from '../lib/policy.js'
import { validateSettingsPatch, updateSettings } from '../lib/settings.js'

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const tempDirs = []

async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-p0p1-'))
  tempDirs.push(dir)
  return dir
}
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })

async function startServer(handler, host = '127.0.0.1') {
  const server = http.createServer(handler)
  await listenSafe(server, host)
  const { port } = server.address()
  return { url: `http://${host === '0.0.0.0' ? '127.0.0.2' : host}:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}

function rangeResponse(req, res, buf) {
  const range = req.headers.range
  if (!range) {
    res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', etag: '"v1"' })
    res.end(buf)
    return
  }
  const m = /^bytes=(\d+)-(\d*)$/.exec(range)
  if (!m) { res.writeHead(416); res.end(); return }
  const start = Number(m[1]); const end = m[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, Number(m[2]))
  res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'accept-ranges': 'bytes', etag: '"v1"' })
  res.end(buf.subarray(start, end + 1))
}

async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 1,
    multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024,
    requestTimeoutMs: 2500, segmentStallMs: 1200, ...extra,
  })
}

test('security: SSRF, DNS rebinding, redirect credential stripping, header allowlist', async () => {
  await assert.rejects(resolveSafeTarget('http://127.0.0.1/x', { allowPrivateNetwork: false }), (e) => e instanceof StewardError && e.code === 'STEWARD_URL_BLOCKED')
  await assert.rejects(resolveSafeTarget('https://public.example/x', { allowPrivateNetwork: false, lookupFn: async () => [{ address: '10.0.0.9', family: 4 }] }), (e) => e.code === 'STEWARD_URL_BLOCKED')
  const ok = await resolveSafeTarget('https://public.example/x', { allowPrivateNetwork: false, lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] })
  assert.equal(ok.address, '93.184.216.34')
  assert.equal(typeof ok.lookup, 'function')
  assert.throws(() => assertHeaderAllowed('Range'), (e) => e.code === 'STEWARD_HEADER_FORBIDDEN')
  assert.throws(() => parseHeaderLines(['Host: evil.example']), (e) => e.code === 'STEWARD_HEADER_FORBIDDEN')
  assert.throws(() => assertNoHttpsDowngrade('https://a.example/x', 'http://a.example/x'), (e) => e.code === 'STEWARD_HTTPS_DOWNGRADE')
  const headers = headersForRedirect({ Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-API-Key': 'k', 'User-Agent': 'steward', Accept: '*/*' }, 'https://a.example/x', 'https://b.example/y')
  assert.equal(headers.Authorization, undefined)
  assert.equal(headers.Cookie, undefined)
  assert.equal(headers['X-API-Key'], undefined)
  assert.equal(headers['User-Agent'], 'steward')
})

test('engine: multi-connection Range download verifies SHA and final size', async () => {
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 123)
  let requests = 0
  const srv = await startServer((req, res) => { requests++; rangeResponse(req, res, payload) })
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const task = manager.submit(srv.url + '/model.bin', { name: 'model.bin', sha256: sha(payload), clientRequestId: 'normal-1' })
    const result = await manager.wait(task.id, 15000)
    const final = result.tasks[0]
    assert.equal(final.timedOut, undefined)
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true); assert.equal(final.received, payload.length); assert.equal(final.error, null)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.sizeVerified, true)
    assert.equal(final.completionProof.knownSize, true)
    assert.equal(final.completionProof.expectedSize, payload.length)
    assert.equal(final.completionProof.actualSize, payload.length)
    assert.equal(final.completionProof.sizeVerified, true)
    assert.equal(final.completionProof.sha256Verified, true)
    assert.equal(final.completionProof.sha256, sha(payload))
    assert.equal(final.completionProof.finalPath, final.filePath)
    assert.ok(final.completionProof.segments.length >= 2)
    let covered = 0
    for (const seg of final.completionProof.segments) {
      assert.equal(seg.start, covered); assert.equal(seg.received, seg.end - seg.start + 1)
      covered = seg.end + 1
    }
    assert.equal(covered, payload.length)
    assert.ok(requests >= 3); assert.ok(final.diagnostics.peakConnections >= 2)
    const again = manager.submit(srv.url + '/model.bin', { name: 'model.bin', clientRequestId: 'normal-1' })
    assert.equal(again.id, task.id); assert.equal(manager.list().length, 1)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: mid-flight Range ignored by CDN falls back to single stream without corrupting bytes', async () => {
  const payload = crypto.randomBytes(1024 * 1024 + 777)
  let ignored = 0
  const srv = await startServer((req, res) => {
    if (req.headers.range && req.headers.range !== 'bytes=0-0') {
      ignored++
      res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', etag: '"v1"' })
      res.end(payload)
      return
    }
    rangeResponse(req, res, payload)
  })
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const task = manager.submit(srv.url + '/cdn-ignores-range.bin', { name: 'cdn.bin', sha256: sha(payload) })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true); assert.equal(final.received, payload.length)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(ignored >= 1); assert.equal(final.diagnostics.fallbackSingle, true)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: premature EOF retries then completes with exact bytes', async () => {
  const payload = crypto.randomBytes(220 * 1024)
  let attempts = 0
  const srv = await startServer((req, res) => {
    attempts++
    if (attempts === 1) {
      res.writeHead(200, { 'content-length': payload.length })
      res.write(payload.subarray(0, 70 * 1024))
      setTimeout(() => res.destroy(), 15)
      return
    }
    res.writeHead(200, { 'content-length': payload.length })
    res.end(payload)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1 })
  try {
    const task = manager.submit(srv.url + '/flaky.bin', { name: 'flaky.bin', sha256: sha(payload) })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.ok(final.attempts >= 2, JSON.stringify({ requests: attempts, status: final.status, attempts: final.attempts, diagnostics: final.diagnostics }))
    assert.equal(final.verified, true); assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: unknown chunked length completes without claiming size verification', async () => {
  const payload = crypto.randomBytes(180 * 1024)
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'transfer-encoding': 'chunked', etag: '"chunked-v1"' })
    res.write(payload.subarray(0, 70 * 1024))
    setTimeout(() => { res.write(payload.subarray(70 * 1024)); res.end() }, 20)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1 })
  try {
    const task = manager.submit(srv.url + '/chunked.bin', { name: 'chunked.bin' })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.received, payload.length); assert.equal(final.size, payload.length)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, false); assert.equal(final.sizeVerified, false)
    assert.equal(final.completionProof.knownSize, false)
    assert.equal(final.completionProof.sizeVerified, false)
    assert.equal(final.completionProof.actualSize, payload.length)
    assert.equal(final.completionProof.sha256Verified, false)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: mid-flight ETag change on a 206 response resets instead of mixing generations', async () => {
  const oldPayload = crypto.randomBytes(2 * 1024 * 1024 + 321)
  const newPayload = crypto.randomBytes(2 * 1024 * 1024 + 321)
  let rotated = false
  const srv = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (m && m[1] === '0' && m[2] === '0') {
      rangeResponse(req, res, oldPayload)
      return
    }
    if (m) {
      // Misbehaving source: ignores If-Range and answers with a new generation but a 206.
      rotated = true
      const start = Number(m[1]); const end = m[2] === '' ? newPayload.length - 1 : Math.min(newPayload.length - 1, Number(m[2]))
      res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${newPayload.length}`, 'accept-ranges': 'bytes', etag: '"v2"' })
      res.end(newPayload.subarray(start, end + 1))
      return
    }
    res.writeHead(200, { 'content-length': newPayload.length, 'accept-ranges': 'bytes', etag: '"v2"' })
    res.end(newPayload)
  })
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const task = manager.submit(srv.url + '/rotates.bin', { name: 'rotates.bin' })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(rotated, true)
    assert.equal(final.etag, '"v2"'); assert.equal(final.diagnostics.fallbackSingle, true)
    assert.deepEqual(await fsp.readFile(final.filePath), newPayload)
    assert.notDeepEqual(newPayload, oldPayload)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: single-stream resume with ignored If-Range does not append a different generation', async () => {
  const oldPayload = crypto.randomBytes(360 * 1024)
  const newPayload = crypto.randomBytes(360 * 1024)
  let rotated = false
  let first = true
  const srv = await startServer((req, res) => {
    const range = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    if (range) {
      rotated = true
      const start = Number(range[1])
      res.writeHead(206, { 'content-length': newPayload.length - start, 'content-range': `bytes ${start}-${newPayload.length - 1}/${newPayload.length}`, etag: '"v2"' })
      res.end(newPayload.subarray(start))
      return
    }
    const body = first ? oldPayload : newPayload
    const etag = first ? '"v1"' : '"v2"'
    first = false
    res.writeHead(200, { 'content-length': body.length, etag, 'accept-ranges': 'none' })
    let offset = 0
    const timer = setInterval(() => {
      if (offset >= body.length) { clearInterval(timer); res.end(); return }
      const end = Math.min(body.length, offset + 24 * 1024)
      res.write(body.subarray(offset, end)); offset = end
    }, 20)
    req.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1 })
  try {
    const task = manager.submit(srv.url + '/single-rotates.bin', { name: 'single-rotates.bin' })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (manager.get(task.id).received || 0) < 48 * 1024) await delay(15)
    assert.ok(manager.get(task.id).received >= 48 * 1024)
    manager.pause(task.id)
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(rotated, true); assert.equal(final.etag, '"v2"')
    assert.equal(final.diagnostics.resumeResetReason, 'source_changed_validator_on_206')
    assert.deepEqual(await fsp.readFile(final.filePath), newPayload)
    assert.notDeepEqual(newPayload, oldPayload)
  } finally { manager.dispose(); await srv.close() }
})

test('engine: pause + immediate resume cannot let the old run overwrite state; cancel is terminal and cleans partial', async () => {
  const payload = crypto.randomBytes(480 * 1024)
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'none' })
    let offset = 0
    const timer = setInterval(() => {
      if (offset >= payload.length) { clearInterval(timer); res.end(); return }
      const end = Math.min(payload.length, offset + 32 * 1024)
      res.write(payload.subarray(offset, end)); offset = end
    }, 25)
    req.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1 })
  try {
    const task = manager.submit(srv.url + '/slow.bin', { name: 'slow.bin' })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (manager.get(task.id).received || 0) < 64 * 1024) await delay(15)
    assert.ok(manager.get(task.id).received >= 64 * 1024)
    const paused = manager.pause(task.id)
    assert.equal(paused.status, 'paused'); assert.equal(paused.canResume, true)
    const resumed = manager.resume(task.id)
    assert.ok(['queued', 'connecting'].includes(resumed.status))
    let final
    const waitDeadline = Date.now() + 15000
    while (Date.now() < waitDeadline) {
      final = manager.get(task.id)
      if (['completed', 'failed', 'waiting_network'].includes(final.status)) break
      await delay(50)
    }
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, false)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    const second = manager.submit(srv.url + '/slow2.bin', { name: 'slow2.bin' })
    const until = Date.now() + 5000
    while (Date.now() < until && manager.get(second.id).received < 32 * 1024) await delay(15)
    const cancelled = await manager.cancel(second.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal((await manager.cancel(second.id)).status, 'cancelled')
    assert.equal(fs.existsSync(second._partPath || ''), false)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'slow2.bin')), false)
  } finally { manager.dispose(); await srv.close() }
})

test('storage/API: folder confinement, single writer lock, CSRF, origin, structured errors, idempotency', async () => {
  const payload = Buffer.from('hello steward structured downloads\n'.repeat(200))
  const srv = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir(); const manager = await makeManager(root)
  const handler = createTasksHandler(manager, { token: 'test-csrf-token' })
  const api = await startServer((req, res) => handler(req, res))
  try {
    const other = path.join(root, 'outside')
    await fsp.mkdir(other)
    assert.throws(() => manager.submit(srv.url + '/f.bin', { folder: other }), (e) => e.code === 'STEWARD_FOLDER_FORBIDDEN')
    assert.throws(() => new DownloadManager({ defaultDir: path.join(root, 'downloads'), stateDir: path.join(root, 'state') }), (e) => e.code === 'STEWARD_STATE_LOCKED')
    const get = await fetch(api.url + '/dl-steward/tasks'); const boot = await get.json()
    assert.equal(get.status, 200); assert.equal(boot.csrfToken, 'test-csrf-token'); assert.equal(boot.ok, true)
    const body = JSON.stringify({ urls: [srv.url + '/small.bin'], clientRequestId: 'api-idem-1' })
    // The desktop HTTP bridge strips Origin after validating dsh-app://app, then
    // attaches its private host cookie. Keep CSRF mandatory on that trusted path.
    const desktopForward = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'test-csrf-token' }, body })
    const forwarded = await desktopForward.json()
    assert.equal(desktopForward.status, 200, JSON.stringify(forwarded)); assert.equal(forwarded.created, 1)
    for (const site of ['cross-site', 'same-site']) {
      const rejected = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'test-csrf-token', 'sec-fetch-site': site }, body })
      assert.equal(rejected.status, 403); assert.equal((await rejected.json()).errorCode, 'STEWARD_CROSS_ORIGIN')
    }
    for (const origin of ['null', 'https://evil.example']) {
      const rejected = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-steward-csrf': 'test-csrf-token' }, body })
      assert.equal(rejected.status, 403); assert.equal((await rejected.json()).errorCode, 'STEWARD_CROSS_ORIGIN')
    }
    const forwardedNoToken = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    assert.equal(forwardedNoToken.status, 403); assert.equal((await forwardedNoToken.json()).errorCode, 'STEWARD_CSRF_REJECTED')
    const noToken = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', origin: api.url }, body })
    assert.equal(noToken.status, 403); assert.equal((await noToken.json()).errorCode, 'STEWARD_CSRF_REJECTED')
    const cross = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-steward-csrf': 'test-csrf-token' }, body })
    assert.equal(cross.status, 403); assert.equal((await cross.json()).errorCode, 'STEWARD_CROSS_ORIGIN')
    const post = () => fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', origin: api.url, 'x-steward-csrf': 'test-csrf-token' }, body })
    const one = forwarded; assert.equal(one.idempotent, false); assert.equal(one.tasks.length, 1)
    const second = await post(); const two = await second.json()
    assert.equal(two.created, 0); assert.equal(two.idempotent, true); assert.equal(two.tasks[0].id, one.tasks[0].id)
    const forbidden = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', origin: api.url, 'x-steward-csrf': 'test-csrf-token' }, body: JSON.stringify({ urls: [srv.url + '/x.bin'], folder: other }) })
    const denied = await forbidden.json()
    assert.equal(forbidden.status, 400); assert.equal(denied.ok, false); assert.equal(denied.errorCode, 'STEWARD_FOLDER_FORBIDDEN'); assert.equal(typeof denied.retryable, 'boolean')
    const settingsDenied = await fetch(api.url + '/dl-steward/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(settingsDenied.status, 403)
    const actionDenied = await fetch(api.url + '/dl-steward/tasks/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"clear"}' })
    assert.equal(actionDenied.status, 403)
    const final = (await manager.wait(one.tasks[0].id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    const clear = await fetch(api.url + '/dl-steward/tasks/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'test-csrf-token' }, body: JSON.stringify({ action: 'clear' }) })
    assert.equal(clear.status, 200, await clear.clone().text()); assert.equal((await clear.json()).ok, true)
    assert.equal(manager.list().length, 0); assert.equal(fs.existsSync(final.filePath), true)
  } finally { manager.dispose(); await api.close(); await srv.close() }
})

test('storage/API: desktop-forwarded clear and cancel work without weakening CSRF or cross-site checks', async () => {
  const payload = Buffer.alloc(1024 * 1024, 0x5a)
  const slow = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream', 'accept-ranges': 'none' })
    let sent = 0
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return }
      const next = payload.subarray(sent, Math.min(payload.length, sent + 4096))
      sent += next.length
      res.write(next)
      if (sent >= payload.length) { clearInterval(timer); res.end() }
    }, 15)
    res.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, multiConnectionMinSize: Number.MAX_SAFE_INTEGER })
  const handler = createTasksHandler(manager, { token: 'desktop-csrf' })
  const api = await startServer((req, res) => handler(req, res))
  try {
    const submit = await fetch(api.url + '/dl-steward/tasks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'desktop-csrf' }, body: JSON.stringify({ urls: [slow.url + '/slow.bin'], clientRequestId: 'desktop-cancel-1' }) })
    const created = await submit.json(); assert.equal(submit.status, 200, JSON.stringify(created))
    const id = created.tasks[0].id
    for (let i = 0; i < 100; i++) {
      const current = manager.get(id)
      if (current && current.received > 0 && current.status === 'downloading') break
      await delay(20)
    }
    const cross = await fetch(api.url + '/dl-steward/tasks/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'desktop-csrf', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ action: 'cancel', id }) })
    assert.equal(cross.status, 403); assert.equal((await cross.json()).errorCode, 'STEWARD_CROSS_ORIGIN')
    const cancel = await fetch(api.url + '/dl-steward/tasks/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'desktop-csrf' }, body: JSON.stringify({ action: 'cancel', id }) })
    const result = await cancel.json(); assert.equal(cancel.status, 200, JSON.stringify(result)); assert.equal(result.ok, true); assert.equal(result.task.id, id); assert.equal(result.task.status, 'cancelled')
    assert.equal(fs.existsSync(result.task.filePath), false); assert.equal(fs.existsSync(result.task.filePath + '.steward.part'), false)
    const clear = await fetch(api.url + '/dl-steward/tasks/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'desktop-csrf' }, body: JSON.stringify({ action: 'clear' }) })
    const cleared = await clear.json(); assert.equal(clear.status, 200, JSON.stringify(cleared)); assert.equal(cleared.ok, true); assert.equal(cleared.removed, 1); assert.equal(cleared.tasks.length, 0)
  } finally { manager.dispose(); await api.close(); await slow.close() }
})

test('storage: single-writer lock is enforced across real OS processes and a crashed writer leaves a recoverable lock', async () => {
  const root = await tempDir()
  const downloads = path.join(root, 'downloads'); const state = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  const moduleUrl = pathToFileURL(path.resolve('lib/downloader.js')).href
  const code = [
    `import { DownloadManager } from ${JSON.stringify(moduleUrl)}`,
    `const child = new DownloadManager({ defaultDir: ${JSON.stringify(downloads)}, stateDir: ${JSON.stringify(state)} })`,
    `console.log('STEWARD_LOCK_READY:' + process.pid)`,
    `setInterval(() => {}, 1000)`,
  ].join(';')
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  try {
    const pid = await new Promise((resolve, reject) => {
      let stdout = ''
      const timer = setTimeout(() => reject(new Error('child writer did not acquire its lock: ' + stderr)), 5000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        const match = /STEWARD_LOCK_READY:(\d+)/.exec(stdout)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
      })
      child.once('exit', (exitCode) => { clearTimeout(timer); reject(new Error(`child writer exited early (${exitCode}): ` + stderr)) })
    })
    assert.ok(pid > 0)
    assert.throws(() => new DownloadManager({ defaultDir: downloads, stateDir: state }), (e) => e.code === 'STEWARD_STATE_LOCKED' && e.message.includes(String(pid)))
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    const lockPath = path.join(state, 'tasks.json.lock')
    assert.equal(fs.existsSync(lockPath), true, 'abrupt termination should leave the lock for stale-lock recovery')
    const recovered = new DownloadManager({ defaultDir: downloads, stateDir: state })
    try { assert.equal(recovered.get('missing'), null); assert.equal(fs.existsSync(lockPath), true) } finally { recovered.dispose() }
    assert.equal(fs.existsSync(lockPath), false, 'owner disposal should release the recovered lock')
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited.catch(() => {})
    }
  }
})

test('settings: allowed roots are explicit, canonicalized, persisted and enforced by submissions', async () => {
  const payload = Buffer.from('explicit allowed root test\n'.repeat(80))
  const srv = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const other = path.join(root, 'extra-root'); await fsp.mkdir(other)
    assert.throws(() => manager.submit(srv.url + '/before.bin', { folder: other }), (e) => e.code === 'STEWARD_FOLDER_FORBIDDEN')
    assert.throws(() => validateSettingsPatch(manager, { allowedRoots: [] }), /至少需要保留一个/)
    assert.throws(() => validateSettingsPatch(manager, { allowedRoots: ['relative/path'] }), /绝对路径/)
    assert.throws(() => validateSettingsPatch(manager, { defaultDir: other, allowedRoots: [path.join(root, 'downloads')] }), /默认下载目录必须位于允许写入的根目录内/)
    const saved = updateSettings(manager, { allowedRoots: [path.join(root, 'downloads'), other] })
    assert.equal(saved.allowedRoots.length, 2)
    assert.ok(manager.allowedRoots.includes(await fsp.realpath(other)))
    const task = manager.submit(srv.url + '/extra.bin', { folder: other, name: 'extra.bin' })
    const final = (await manager.wait(task.id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(path.dirname(final.filePath), await fsp.realpath(other))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { manager.dispose(); await srv.close() }
})

test('policy: expected takeover handoff is structured rather than a downloader failure', () => {
  const url = 'https://example.org/model.safetensors?download=1'
  const denial = guardToolCall({ name: 'web_fetch', arguments: { url } })
  assert.match(denial.reason, /steward_download/)
  assert.equal(denial.info.name, 'dsh-dl-steward Guard')
  assert.equal(denial.info.code, 'STEWARD_DIRECT_DOWNLOAD_REQUIRED')
  assert.equal(denial.reason.includes(url), false)
  assert.equal(JSON.stringify(denial).includes('download=1'), false)
  assert.equal(guardToolCall({ name: 'web_fetch', arguments: { url: 'https://example.org/article' } }), undefined)
  const d = guardToolCallDetailed({ name: 'web_fetch', arguments: { url } })
  assert.equal(d.category, 'policy'); assert.equal(d.code, 'STEWARD_DIRECT_DOWNLOAD_REQUIRED'); assert.equal(d.retryable, false)
  assert.equal(d.handoff.tool, 'steward_download'); assert.deepEqual(d.handoff.arguments, { urls: [url] })
  assert.equal(guardToolCallDetailed({ name: 'steward_download', arguments: { urls: [url] } }), undefined)
})

test('integrity: a short HTTP 206 never becomes completed or gets renamed to the final path', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  const srv = await startServer((req, res) => {
    res.writeHead(206, {
      'content-length': payload.length,
      'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
      'accept-ranges': 'bytes', etag: '"short"',
    })
    res.write(payload.subarray(0, Math.floor(payload.length / 3)))
    res.destroy()
  })
  const root = await tempDir(); const manager = await makeManager(root, { maxRetries: 0, connections: 1 })
  try {
    const task = manager.submit(srv.url + '/short.bin', { name: 'short.bin' })
    let current = null
    const until = Date.now() + 5000
    while (Date.now() < until) {
      current = manager.get(task.id)
      if (current && current.status !== 'downloading' && current.status !== 'connecting' && current.status !== 'queued') break
      await delay(20)
    }
    assert.ok(current && ['failed', 'waiting_network'].includes(current.status), JSON.stringify(current))
    assert.notEqual(current.status, 'completed')
    assert.equal(current.completionProof, null)
    assert.equal(current.verified, false)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'short.bin')), false)
    const cancelled = await manager.cancel(task.id)
    assert.equal(cancelled.status, 'cancelled')
  } finally { manager.dispose(); await srv.close() }
})

test('integrity: SHA mismatch removes the candidate and never publishes it', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  const srv = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir(); const manager = await makeManager(root, { maxRetries: 0, connections: 1 })
  try {
    const task = manager.submit(srv.url + '/bad-digest.bin', { name: 'bad-digest.bin', sha256: '0'.repeat(64) })
    const result = await manager.wait(task.id, 5000)
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_SHA_MISMATCH')
    assert.equal(final.verified, false)
    assert.equal(final.completionProof, null)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'bad-digest.bin')), false)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'bad-digest.bin.steward.part')), false)
  } finally { manager.dispose(); await srv.close() }
})

test('integrity: preflight disk budget blocks the task before writing any bytes', async () => {
  const payload = crypto.randomBytes(32 * 1024)
  const srv = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir(); const manager = await makeManager(root, { maxRetries: 0, minFreeBytes: Number.MAX_SAFE_INTEGER })
  try {
    const task = manager.submit(srv.url + '/no-space.bin', { name: 'no-space.bin' })
    const final = (await manager.wait(task.id, 5000)).tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_DISK_FULL')
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'no-space.bin')), false)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'no-space.bin.steward.part')), false)
  } finally { manager.dispose(); await srv.close() }
})

test('state: persisted segment offsets survive a manager restart and resume without redownloading completed ranges', async () => {
  const payload = crypto.randomBytes(1024 * 1024)
  let bytesServed = 0
  const srv = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
    if (!m) { rangeResponse(req, res, payload); return }
    const start = Number(m[1]); const end = m[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(m[2]))
    let body = payload.subarray(start, end + 1)
    res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${end}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"v1"' })
    bytesServed += body.length
    const slow = start > 0
    if (!slow) { res.end(body); return }
    const timer = setInterval(() => {
      if (res.destroyed || body.length === 0) { clearInterval(timer); try { res.end() } catch {} ; return }
      const piece = body.subarray(0, 4096); body = body.subarray(piece.length)
      res.write(piece)
    }, 4)
    res.on('close', () => clearInterval(timer))
  })
  const root = await tempDir()
  let first = await makeManager(root, { connections: 2 })
  let second = null
  try {
    const task = first.submit(srv.url + '/resume.bin', { name: 'resume.bin', sha256: sha(payload) })
    const until = Date.now() + 5000
    while (Date.now() < until && first.get(task.id).received < 160 * 1024) await delay(10)
    const paused = first.get(task.id)
    assert.ok(paused.received >= 160 * 1024 && paused.received < payload.length, JSON.stringify({ received: paused.received, status: paused.status }))
    first.pause(task.id)
    await delay(150)
    const before = first.get(task.id)
    assert.equal(before.status, 'paused')
    const committed = before.received
    const servedBeforeRestart = bytesServed
    first.dispose(); first = null
    second = await makeManager(root, { connections: 2 })
    const restored = second.get(task.id)
    assert.equal(restored.status, 'paused')
    assert.ok(restored.received > 0)
    second.resume(task.id)
    const done = (await second.wait(task.id, 15000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.equal(done.verified, true)
    assert.deepEqual(await fsp.readFile(done.filePath), payload)
    assert.ok(bytesServed - servedBeforeRestart < payload.length - committed + 8192, 'restart must not redownload already committed bytes')
    assert.ok(done.completionProof.segments.length >= 2)
  } finally { if (first) first.dispose(); if (second) second.dispose(); await srv.close() }
})

test('governance: multiple tasks share one per-host connection budget and report waiting', async () => {
  const payload = crypto.randomBytes(768 * 1024)
  let active = 0
  let peak = 0
  const srv = await startServer((req, res) => {
    active += 1; peak = Math.max(peak, active)
    res.once('close', () => { active -= 1 })
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
    if (!m) { res.writeHead(200, { 'content-length': payload.length, etag: '"v1"' }); res.end(payload); return }
    const start = Number(m[1]); const end = m[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(m[2]))
    const body = payload.subarray(start, end + 1)
    res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${end}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"v1"' })
    if (body.length < 2) { res.end(body); return }
    let pos = 0
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return }
      const piece = body.subarray(pos, Math.min(body.length, pos + 16 * 1024)); pos += piece.length
      res.write(piece)
      if (pos >= body.length) { clearInterval(timer); res.end() }
    }, 3)
    res.once('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 2, maxConnectionsPerHost: 2, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024 })
  try {
    const a = manager.submit(srv.url + '/a.bin', { name: 'a.bin' })
    const b = manager.submit(srv.url + '/b.bin', { name: 'b.bin' })
    const result = await manager.wait([a.id, b.id], 20000)
    assert.equal(result.timedOut, false)
    for (const task of result.tasks) {
      assert.equal(task.status, 'completed', JSON.stringify(task))
      assert.deepEqual(await fsp.readFile(task.filePath), payload)
    }
    assert.ok(peak <= 2, 'observed host concurrency peak=' + peak)
    assert.ok(result.tasks.reduce((n, t) => n + (t.diagnostics.hostThrottleWaits || 0), 0) >= 1, 'host budget wait should be observable')
  } finally { manager.dispose(); await srv.close() }
})

test('resilience: HTTP 429 Retry-After controls backoff and remains observable', async () => {
  const payload = Buffer.from('rate-limit recovery\n'.repeat(4200))
  let requests = 0
  const srv = await startServer((req, res) => {
    requests += 1
    if (requests === 1) {
      res.writeHead(429, { 'retry-after': '1', 'content-length': '0' })
      res.end()
      return
    }
    rangeResponse(req, res, payload)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1 })
  try {
    const began = Date.now()
    const task = manager.submit(srv.url + '/limited.bin', { name: 'limited.bin' })
    const final = (await manager.wait(task.id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.attempts, 2)
    assert.ok(Date.now() - began >= 900, 'must wait according to Retry-After')
    assert.equal(final.diagnostics.retryAfterMs, 1000)
    assert.ok(final.diagnostics.nextRetryAt > began)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(manager._retryAfterMs('invalid'), 0)
    assert.ok(manager._retryAfterMs(new Date(Date.now() + 5000).toUTCString()) > 0)
  } finally { manager.dispose(); await srv.close() }
})

test('integrity: server-forced Content-Encoding is rejected instead of storing compressed bytes', async () => {
  const wire = crypto.randomBytes(48 * 1024)
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': wire.length, 'content-encoding': 'gzip', etag: '"encoded"' })
    res.end(wire)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(srv.url + '/encoded.bin', { name: 'encoded.bin' })
    const final = (await manager.wait(task.id, 5000)).tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_CONTENT_ENCODING')
    assert.equal(final.completionProof, null)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'encoded.bin')), false)
  } finally { manager.dispose(); await srv.close() }
})

test('resilience: a slow-trickle segment is interrupted and only that segment is recovered', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  let slowStarted = false
  const srv = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m || (m[1] === '0' && m[2] === '0')) { rangeResponse(req, res, payload); return }
    const start = Number(m[1]); const end = Math.min(payload.length - 1, Number(m[2]))
    const body = payload.subarray(start, end + 1)
    res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${end}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"v1"' })
    if (start > 0 && !slowStarted) {
      slowStarted = true
      let pos = 0
      const timer = setInterval(() => {
        if (res.destroyed || pos >= body.length) { clearInterval(timer); return }
        res.write(body.subarray(pos, pos + 32)); pos += 32
      }, 50)
      res.once('close', () => clearInterval(timer))
      return
    }
    res.end(body)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 2, minSegmentBytesPerSec: 2048 })
  try {
    const task = manager.submit(srv.url + '/trickle.bin', { name: 'trickle.bin', sha256: sha(payload) })
    const final = (await manager.wait(task.id, 12000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(slowStarted, true)
    assert.ok(final.diagnostics.stallRecoveries >= 1, JSON.stringify(final.diagnostics))
    assert.equal(final.diagnostics.lastRecovery.code, 'STEWARD_STALL')
    assert.ok(final.diagnostics.slowTrickle.bytesPerSec < 2048)
    assert.equal(final.verified, true)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { manager.dispose(); await srv.close() }
})

test('diagnostics: storage exhaustion and read-only errors map to stable actionable codes', async () => {
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    assert.equal(manager._writeError(Object.assign(new Error('no space'), { code: 'ENOSPC' })).code, 'STEWARD_DISK_FULL')
    assert.equal(manager._writeError(Object.assign(new Error('denied'), { code: 'EPERM' })).code, 'STEWARD_DISK_WRITE_FAILED')
    const original = Object.assign(new Error('socket'), { code: 'ECONNRESET' })
    assert.equal(manager._writeError(original), original)
  } finally { manager.dispose() }
})

test('sources: retryable primary failure fails over to an explicit alternate without leaking cross-origin headers', async () => {
  const payload = crypto.randomBytes(180 * 1024)
  let primaryHeaders = null
  let alternateHeaders = null
  const primary = await startServer((req, res) => {
    primaryHeaders = req.headers
    res.writeHead(503, { 'retry-after': '2' }); res.end('busy')
  })
  const alternate = await startServer((req, res) => {
    alternateHeaders = req.headers
    rangeResponse(req, res, payload)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/model.bin', {
      name: 'model.bin', alternateUrls: [alternate.url + '/model.bin'], sha256: sha(payload),
      headers: ['Authorization: Bearer secret', 'Cookie: sid=1', 'X-API-Key: k', 'User-Agent: steward-test'],
    })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, true)
    assert.equal(final.candidateCount, 2); assert.equal(final.candidateIndex, 1)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.lastSourceSwitchReason, 'STEWARD_HTTP_TRANSIENT')
    assert.equal(final.diagnostics.crossSourceResume, undefined)
    assert.equal(primaryHeaders.authorization, 'Bearer secret')
    assert.equal(alternateHeaders.authorization, undefined)
    assert.equal(alternateHeaders.cookie, undefined)
    assert.equal(alternateHeaders['x-api-key'], undefined)
    assert.equal(alternateHeaders['user-agent'], 'steward-test')
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: a partial from the primary is discarded on failover when no caller SHA exists', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  let alternateRequests = 0
  const primary = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, etag: '"primary"' })
    res.write(payload.subarray(0, 90 * 1024))
    setTimeout(() => res.destroy(), 20)
  })
  const alternate = await startServer((req, res) => {
    alternateRequests += 1
    assert.equal(req.headers.range, undefined)
    rangeResponse(req, res, payload)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/same.bin', { name: 'same.bin', alternateUrls: [alternate.url + '/same.bin'] })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(alternateRequests, 1)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.crossSourceResume, false)
    assert.equal(final.diagnostics.crossSourceResumeProof, '')
    assert.equal(final.diagnostics.resumeResetReason, 'cross_source_without_caller_sha256')
    assert.equal(final.verified, false)
    assert.equal(final.completionProof.sha256Verified, false)
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: caller SHA permits cross-source partial reuse and verifies assembled bytes', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  let alternateRange = ''
  const primary = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, etag: '"primary"' })
    res.write(payload.subarray(0, 100 * 1024))
    setTimeout(() => res.destroy(), 20)
  })
  const alternate = await startServer((req, res) => {
    alternateRange = String(req.headers.range || '')
    assert.equal(req.headers['if-range'], undefined)
    const m = /^bytes=(\d+)-(\d*)$/.exec(alternateRange)
    assert.ok(m && Number(m[1]) > 0, alternateRange)
    const start = Number(m[1]); const end = payload.length - 1
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`, etag: '"alternate"' })
    res.end(payload.subarray(start, end + 1))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/verified.bin', { name: 'verified.bin', alternateUrls: [alternate.url + '/verified.bin'], sha256: sha(payload) })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, true); assert.equal(final.completionProof.sha256Verified, true)
    assert.match(alternateRange, /^bytes=\d+-$/)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.crossSourceResume, true)
    assert.equal(final.diagnostics.crossSourceResumeProof, 'caller_sha256')
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: a cross-source mixture that fails caller SHA is rejected and never published', async () => {
  const expected = crypto.randomBytes(220 * 1024)
  const wrong = crypto.randomBytes(expected.length)
  const primary = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': expected.length, etag: '"primary"' })
    res.write(expected.subarray(0, 80 * 1024))
    setTimeout(() => res.destroy(), 20)
  })
  const alternate = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    assert.ok(m && Number(m[1]) > 0)
    const start = Number(m[1]); const end = wrong.length - 1
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${wrong.length}`, etag: '"alternate"' })
    res.end(wrong.subarray(start, end + 1))
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/wrong.bin', { name: 'wrong.bin', alternateUrls: [alternate.url + '/wrong.bin'], sha256: sha(expected) })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_SHA_MISMATCH')
    assert.equal(final.completionProof, null)
    assert.equal(fs.existsSync(path.join(root, 'downloads', 'wrong.bin')), false)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.crossSourceResume, true)
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: explicit alternates are validated, deduplicated and capped', () => {
  const primary = 'https://primary.example/model.bin'
  assert.deepEqual(normalizeAlternateUrls([primary, ' https://mirror.example/model.bin ', 'https://mirror.example/model.bin', ''], primary), ['https://mirror.example/model.bin'])
  for (const bad of ['file:///C:/Windows/win.ini', 'ftp://mirror.example/model.bin', 'https://user:pass@mirror.example/model.bin', 42]) {
    assert.throws(() => normalizeAlternateUrls([bad], primary), (e) => e instanceof StewardError && e.code === 'STEWARD_INVALID_ARGUMENT')
  }
  assert.throws(() => normalizeAlternateUrls(Array.from({ length: 9 }, (_, i) => `https://mirror${i}.example/model.bin`), primary), (e) => e.code === 'STEWARD_INVALID_ARGUMENT')
})

test('sources: bad bytes from the primary trigger validation failover to a verified alternate', async () => {
  const expected = crypto.randomBytes(150 * 1024)
  const corrupt = crypto.randomBytes(expected.length)
  let primaryHits = 0
  const primary = await startServer((req, res) => { primaryHits += 1; rangeResponse(req, res, corrupt) })
  const alternate = await startServer((req, res) => rangeResponse(req, res, expected))
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/model.bin', { name: 'model.bin', alternateUrls: [alternate.url + '/model.bin'], sha256: sha(expected) })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), expected)
    assert.equal(final.verified, true); assert.equal(primaryHits, 1)
    assert.equal(final.candidateIndex, 1); assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.lastSourceSwitchReason, 'STEWARD_SHA_MISMATCH')
    assert.ok(final.sourceHealth[new URL(primary.url).host].failures >= 1)
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: an ordered candidate list skips a missing mirror and reaches the next healthy one', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  const primary = await startServer((req, res) => { res.writeHead(404); res.end('gone') })
  const missing = await startServer((req, res) => { res.writeHead(410); res.end('gone') })
  const healthy = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir(); const manager = await makeManager(root, { connections: 1, maxRetries: 0 })
  try {
    const task = manager.submit(primary.url + '/model.bin', { name: 'model.bin', alternateUrls: [missing.url + '/model.bin', healthy.url + '/model.bin'] })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.candidateCount, 3); assert.equal(final.candidateIndex, 2)
    assert.equal(final.diagnostics.sourceSwitches, 2)
    assert.equal(final.diagnostics.lastSourceSwitchReason, 'STEWARD_HTTP_NOT_FOUND')
  } finally { manager.dispose(); await primary.close(); await missing.close(); await healthy.close() }
})

test('sources: multi-connection partial segments survive SHA-authorized failover without redownloading completed ranges', async () => {
  const payload = crypto.randomBytes(1024 * 1024 + 321)
  const total = payload.length
  let probeHits = 0; let alternateHits = 0; let discarded = 0
  const primary = await startServer((req, res) => {
    const range = String(req.headers.range || '')
    if (range === 'bytes=0-0') {
      probeHits += 1
      res.writeHead(206, { 'content-length': 1, 'content-range': `bytes 0-0/${total}`, etag: '"primary"' })
      res.end(payload.subarray(0, 1))
      return
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (!m) { res.writeHead(400); res.end(); return }
    const start = Number(m[1]); const end = Math.min(total - 1, Number(m[2]))
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${total}`, etag: '"primary"' })
    // Give every worker a small verified prefix, then cut that candidate's connections.
    res.write(payload.subarray(start, start + 12 * 1024))
    setTimeout(() => { discarded += 1; res.destroy() }, 25)
  })
  const alternate = await startServer((req, res) => {
    alternateHits += 1
    const range = String(req.headers.range || '')
    assert.notEqual(req.headers['if-range'], '"primary"')
    if (range !== 'bytes=0-0') {
      const m = /^bytes=(\d+)-/.exec(range); assert.ok(m && Number(m[1]) > 0, range)
    }
    rangeResponse(req, res, payload)
  })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0 })
  try {
    const task = manager.submit(primary.url + '/large.bin', { name: 'large.bin', alternateUrls: [alternate.url + '/large.bin'], sha256: sha(payload), connections: 4 })
    const final = (await manager.wait(task.id, 12000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, true); assert.equal(final.completionProof.sha256Verified, true)
    assert.equal(probeHits, 1); assert.ok(discarded >= 2, String(discarded)); assert.ok(alternateHits >= 3, String(alternateHits))
    assert.equal(final.candidateCount, 2); assert.equal(final.candidateIndex, 1)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.crossSourceResume, true); assert.equal(final.diagnostics.crossSourceResumeProof, 'caller_sha256')
    assert.ok(final.completionProof.segments.length >= 3)
  } finally { manager.dispose(); await primary.close(); await alternate.close() }
})

test('sources: new GitHub task auto-samples bounded ranges, picks the fastest usable route and keeps fallbacks', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  const hits = { slow: 0, fast: 0 }
  const slow = await startServer((req, res) => setTimeout(() => { hits.slow += 1; rangeResponse(req, res, payload) }, 450))
  const fast = await startServer((req, res) => { hits.fast += 1; rangeResponse(req, res, payload) }, '0.0.0.0')
  const dead = await startServer((req, res) => { res.writeHead(503); res.end() })
  await dead.close()
  const slowUrl = slow.url + '/asset.bin'
  const fastUrl = fast.url + '/asset.bin'
  const root = await tempDir()
  const manager = await makeManager(root, { connections: 4, autoSpeedUp: false, maxRetries: 0, githubMirrors: [], githubAutoProbeBytes: 4096, githubAutoProbeTimeoutMs: 1800 })
  try {
    const task = manager.createTask(slowUrl, { name: 'picked.bin' })
    task._routeCandidates = [slowUrl, fastUrl, dead.url + '/asset.bin']
    task._primaryRouteUrl = ''
    task._alternates = []
    task._userAlternates = []
    task._routeSelectionDone = false
    manager.queue.push(task)
    manager._emit(task, true)
    manager._pump()
    const final = (await manager.wait(task.id, 12000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    const report = final.diagnostics.routeSelection
    assert.equal(report.state, 'selected')
    assert.equal(report.method, 'bounded_range_sample')
    assert.equal(report.sampleBytes, 4096)
    assert.equal(report.selectedRole, 'mirror')
    assert.equal(report.selectedHost, '127.0.0.2')
    assert.equal(report.selectedUrl, fastUrl)
    assert.equal(report.candidates.length, 3)
    assert.equal(report.candidates[0].ok, true)
    assert.equal(report.candidates[1].ok, true)
    assert.equal(report.candidates[2].ok, false)
    assert.ok(report.candidates[1].bytesPerSec > report.candidates[0].bytesPerSec)
    assert.equal(report.candidates[0].bytes, 4096)
    assert.equal(report.candidates[1].bytes, 4096)
    assert.equal(report.selectedBytesPerSec, report.candidates[1].bytesPerSec)
    assert.equal(task._primaryRouteUrl, fastUrl)
    assert.ok(task._alternates.includes(slowUrl), 'the original route remains as a fallback')
    assert.equal(hits.slow, 1, 'slow route is probed once but not used for the payload')
    assert.ok(hits.fast >= 2, 'fast route serves the durable transfer after the bounded probe')
  } finally { manager.dispose(); await slow.close(); await fast.close() }
})

test('sources: auto route selection can be disabled and keeps the configured order', async () => {
  const payload = crypto.randomBytes(128 * 1024)
  let alternateHits = 0
  const original = await startServer((req, res) => rangeResponse(req, res, payload))
  const alternate = await startServer((req, res) => { alternateHits += 1; rangeResponse(req, res, payload) })
  const root = await tempDir()
  const manager = await makeManager(root, { connections: 1, autoSpeedUp: false, maxRetries: 0, githubAutoSelect: false, githubAutoProbeBytes: 4096 })
  try {
    const task = manager.createTask(original.url + '/ordered.bin', { name: 'ordered.bin' })
    assert.deepEqual(task._routeCandidates, [], 'disabled automatic selection does not schedule probes')
    task._routeCandidates = [original.url + '/ordered.bin', alternate.url + '/ordered.bin']
    task._routeSelectionDone = false
    manager.queue.push(task)
    manager._emit(task, true)
    manager._pump()
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.diagnostics.routeSelection.state, 'not_applicable')
    assert.equal(final.diagnostics.routeSelection.reason, 'disabled_by_user')
    assert.equal(alternateHits, 0)
  } finally { manager.dispose(); await original.close(); await alternate.close() }
})

test('settings: automatic GitHub route selection and custom mirrors persist and shape new release plans', async () => {
  const root = await tempDir(); const manager = await makeManager(root, { githubAutoSelect: true, githubMirrors: [] })
  try {
    const release = 'https://github.com/example/project/releases/download/v1/tool.zip'
    const mirrors = 'https://mirror-one.example/\nhttps://mirror-two.example/prefix/'
    const saved = updateSettings(manager, { githubAutoSelect: false, githubMirrors: mirrors })
    assert.equal(saved.githubAutoSelect, false)
    assert.equal(manager.githubAutoSelect, false)
    assert.deepEqual(manager.githubMirrors, ['https://mirror-one.example/', 'https://mirror-two.example/prefix/'])
    const disk = JSON.parse(fs.readFileSync(path.join(root, 'state', 'settings.json'), 'utf8'))
    assert.equal(disk.githubAutoSelect, false)
    assert.equal(disk.githubMirrors, mirrors)
    const disabledTask = manager.createTask(release, {})
    assert.deepEqual(disabledTask._routeCandidates, [])
    assert.equal(disabledTask._primaryRouteUrl, 'https://mirror-one.example/' + release)
    assert.deepEqual(disabledTask._alternates, ['https://mirror-two.example/prefix/' + release, release])
    updateSettings(manager, { githubAutoSelect: true })
    assert.equal(manager.githubAutoSelect, true)
    const automaticTask = manager.createTask(release, {})
    assert.deepEqual(automaticTask._routeCandidates, ['https://mirror-one.example/' + release, 'https://mirror-two.example/prefix/' + release, release])
    assert.equal(automaticTask._primaryRouteUrl, 'https://mirror-one.example/' + release)
  } finally { manager.dispose() }
})

test('diagnostics: a fast multi-connection download converges acceleration to unconfirmed on completion', async () => {
  const payload = crypto.randomBytes(512 * 1024)
  const srv = await startServer((req, res) => rangeResponse(req, res, payload))
  const root = await tempDir()
  const manager = await makeManager(root, { connections: 4, autoSpeedUp: true })
  try {
    const task = manager.submit(srv.url + '/fast.bin', { name: 'fast.bin' })
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.diagnostics.transportMode, 'multi_connection')
    assert.equal(final.diagnostics.accelerationState, 'unconfirmed')
    assert.equal(final.diagnostics.autoSpeedUpActive, false)
    assert.equal(Number(final.diagnostics.verifiedSpeedUps || 0), 0)
  } finally { manager.dispose(); await srv.close() }
})
