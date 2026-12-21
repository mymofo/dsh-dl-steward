// Audit 0.4.0 downloader regression: REL-01, REL-02, REL-03, REL-05, REL-07, REL-09, REL-06, SEC-04.
// Every fault/gate here is local loopback or an injected fs fault; no external network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DownloadManager } from '../lib/downloader.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const roots = []
const TEST_BASE = process.platform === 'win32' && fs.existsSync('D:/AI/Deepseek/work/test')
  ? path.join('D:/AI/Deepseek/work/test', 'dl-steward-0.4.0-downloader-tmp')
  : os.tmpdir()

async function tempRoot() {
  await fsp.mkdir(TEST_BASE, { recursive: true })
  const root = await fsp.mkdtemp(path.join(TEST_BASE, 'case-'))
  roots.push(root)
  return root
}
test.after(async () => { for (const root of roots) await fsp.rm(root, { recursive: true, force: true }).catch(() => {}) })

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  return {
    port, url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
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
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(10)
  }
  assert.fail(`timed out waiting for ${typeof label === 'function' ? label() : label}`)
}

async function patchPromiseMethod(name, factory) {
  const original = fsp[name]
  const restore = () => { fsp[name] = original }
  fsp[name] = factory(original)
  return restore
}

function rangePublisher(getPayload, headersExtra = {}) {
  return (req, res) => {
    const buf = getPayload()
    const etag = getPayload.etag
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) {
      res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', ...(etag ? { etag } : {}), ...headersExtra })
      res.end(buf)
      return
    }
    const start = Number(m[1]); const end = m[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, Number(m[2]))
    if (start >= buf.length || start > end) { res.writeHead(416); res.end(); return }
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'accept-ranges': 'bytes', ...(etag ? { etag } : {}), ...headersExtra })
    res.end(buf.subarray(start, end + 1))
  }
}

function slowPublisher(payload, { firstChunk = 8 * 1024, interval = 8, etag = '"v1"' } = {}) {
  return (req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    let start = 0; let end = payload.length - 1
    if (m) { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])) }
    const headers = { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(etag ? { etag } : {}) }
    if (m) headers['content-range'] = `bytes ${start}-${end}/${payload.length}`
    res.writeHead(m ? 206 : 200, headers)
    let pos = start
    const first = Math.min(end + 1, start + firstChunk)
    if (first > pos) { res.write(payload.subarray(pos, first)); pos = first }
    if (pos > end) { res.end(); return }
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return }
      const len = Math.min(interval === 0 ? 4096 : 4096, end - pos + 1)
      res.write(payload.subarray(pos, pos + len)); pos += len
      if (pos > end) { clearInterval(timer); res.end() }
    }, interval)
    res.on('close', () => clearInterval(timer))
  }
}

// ---------------------------------------------------------------------------
// REL-01: disposal retires the state owner only after the old run loop and its
// file writes settle. The successor must reopen the same partial prefix safely.
// ---------------------------------------------------------------------------
test('REL-01 dispose during an in-flight fh.write: old generation cannot overwrite successor state, emit, or count bytes', async () => {
  const oldPayload = crypto.randomBytes(192 * 1024)
  const srv = await startServer((req, res) => { res.writeHead(200, { 'content-length': oldPayload.length, etag: '"v1"' }); res.end(oldPayload) })
  const root = await tempRoot()
  const first = makeManager(root, { persist: true, connections: 1 })
  let second = null
  let disposing = null
  const gate = deferred(); const writeStarted = deferred()
  let restoreOpen = null
  try {
    const oldPart = path.join(root, 'downloads', 'old.bin.steward.part')
    restoreOpen = await patchPromiseMethod('open', (orig) => async function (p, flags, mode) {
      const fh = await orig.call(fsp, p, flags, mode)
      if (path.resolve(String(p)) !== path.resolve(oldPart)) return fh
      let gated = false
      return new Proxy(fh, {
        get(target, prop) {
          if (prop === 'write') return async (...args) => {
            if (!gated) { gated = true; writeStarted.resolve(); await gate.promise }
            return target.write(...args)
          }
          const value = target[prop]
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    })
    const task = first.submit(srv.url + '/old-model.bin', { name: 'old.bin', conflict: 'overwrite' })
    await writeStarted.promise
    const oldRaw = first.tasks.get(task.id)
    const receivedAtDispose = oldRaw.received
    const oldEvents = []
    first.on('task', (snap) => oldEvents.push(snap.status))
    const oldRevision = first.revision
    disposing = first.dispose()
    assert.equal(first.dispose(), disposing, 'dispose must be idempotent while retirement is pending')
    assert.equal(oldRaw.status, 'paused')
    // The old generation loses publication rights synchronously. Its run loop
    // may still be unwinding an in-flight file write until the gate is opened.
    first._emit(oldRaw, true)
    first._updateSpeed(oldRaw)
    first._schedulePersist(true)
    await first.flushState().catch(() => {})
    assert.equal(first.revision, oldRevision, '_emit after dispose must not advance the old owner revision')
    assert.equal(oldRaw.received, receivedAtDispose)
    assert.throws(() => makeManager(root, { persist: true }), (error) => error.code === 'STEWARD_STATE_LOCKED',
      'successor acquired the state lock while an old file write was still in flight')
    gate.resolve()
    await disposing
    assert.equal(first._dirty, false, 'the final flush should leave the retired manager clean')

    // The same partial file must now be resumed from the prefix the old write
    // actually committed, not while that write is racing a second file handle.
    second = makeManager(root, { persist: true, connections: 1, resumeInterrupted: true })
    await waitFor(() => ['completed', 'failed'].includes(second.get(task.id).status), 8000, 'successor resume settlement')
    const done = second.get(task.id)
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(path.join(root, 'downloads', 'old.bin')), oldPayload)
    await second.flushState()
    const after = await fsp.readFile(second.stateFile, 'utf8')
    const parsedAfter = JSON.parse(after)
    assert.equal(parsedAfter.owner, second._instanceId, 'disposed generation replaced successor state')
    assert.ok(parsedAfter.tasks.some((t) => t.id === task.id && t.status === 'completed'))
    assert.equal(oldEvents.length, 0, 'disposed generation emitted task events: ' + oldEvents.join(','))
    assert.equal(oldRaw.received, receivedAtDispose, 'in-flight write after dispose must not mutate progress')
    assert.equal(oldRaw.status, 'paused')
  } finally {
    gate.resolve()
    if (restoreOpen) restoreOpen()
    try { await (disposing || first.dispose()) } catch {}
    if (second) await second.dispose()
    await srv.close()
  }
})

test('REL-01 dispose retires an in-flight async state publish before releasing the successor lock', async () => {
  const payload = crypto.randomBytes(32 * 1024)
  const srv = await startServer((req, res) => { res.writeHead(200, { 'content-length': payload.length, etag: '"v1"' }); res.end(payload) })
  const root = await tempRoot()
  const first = makeManager(root, { persist: true })
  let second = null
  const gate = deferred(); const renameStarted = deferred()
  let restoreRename = null
  let gatedFrom = null
  try {
    const a = first.submit(srv.url + '/a.bin', { name: 'a.bin' })
    assert.equal((await first.wait(a.id, 5000)).tasks[0].status, 'completed')
    // Quiesce the automatic completion save before installing the fault gate;
    // otherwise the gate could catch that earlier save instead of this flush.
    await first.flushState()
    await sleep(20)
    const stateDir = path.dirname(first.stateFile)
    restoreRename = await patchPromiseMethod('rename', (orig) => async function (from, to) {
      if (String(to) === first.stateFile && path.dirname(String(from)) === stateDir && path.basename(String(from)).includes('.tmp-')) {
        if (gatedFrom === null) {
          gatedFrom = String(from)
          renameStarted.resolve()
          await gate.promise
        }
      }
      return orig.call(fsp, from, to)
    })
    const staleSave = first.flushState().then(() => null, (e) => e)
    await renameStarted.promise
    // Add a pending change so dispose writes a state that differs from the stale snapshot.
    first._emit(first.tasks.get(a.id), true)
    const disposing = first.dispose()
    gate.resolve()
    await disposing
    await staleSave
    second = makeManager(root, { persist: true, resumeInterrupted: false })
    const b = second.submit(srv.url + '/b.bin', { name: 'b.bin' })
    assert.equal((await second.wait(b.id, 5000)).tasks[0].status, 'completed')
    await second.flushState()
    const before = await fsp.readFile(second.stateFile, 'utf8')
    assert.ok(JSON.parse(before).tasks.some((t) => t.id === b.id && t.status === 'completed'))
    await sleep(150)
    const after = await fsp.readFile(second.stateFile, 'utf8')
    assert.equal(after, before, 'stale async flush renamed its temp file over the successor state')
    assert.ok(JSON.parse(after).tasks.some((t) => t.id === b.id && t.status === 'completed'))
    assert.equal(JSON.parse(after).owner, second._instanceId)
  } finally {
    gate.resolve()
    if (restoreRename) restoreRename()
    try { await first.dispose() } catch {}
    if (second) await second.dispose()
    await srv.close()
  }
})

// ---------------------------------------------------------------------------
// REL-02: HTTP 5xx/429 are budgeted; only true offline errors wait for network.
// ---------------------------------------------------------------------------
test('REL-02 loopback permanent 503 exhausts maxRetries, ends as failed, and wait() resolves', async () => {
  let requests = 0
  const srv = await startServer((req, res) => { requests += 1; res.writeHead(503, { 'content-length': '0' }); res.end() })
  const root = await tempRoot()
  const manager = makeManager(root, { maxRetries: 1, networkRetryIntervalMs: 100, sourceCooldownMs: 100 })
  try {
    const task = manager.submit(srv.url + '/always-503.bin', { name: 'always-503.bin' })
    const result = await manager.wait(task.id, 6000)
    assert.equal(result.timedOut, false, 'wait() must end when retries are exhausted')
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_HTTP_TRANSIENT')
    assert.equal(final.attempts, 2)
    assert.equal(requests, 2)
    await sleep(350)
    assert.equal(manager.get(task.id).status, 'failed')
    assert.equal(requests, 2, 'failed 503 task must not be auto-rearmed')
  } finally { manager.dispose(); await srv.close() }
})

test('REL-02 loopback permanent 429 is rate-limit budgeted, ends failed, and is not rearmed forever', async () => {
  let requests = 0
  const srv = await startServer((req, res) => { requests += 1; res.writeHead(429, { 'retry-after': '0', 'content-length': '0' }); res.end() })
  const root = await tempRoot()
  const manager = makeManager(root, { maxRetries: 0, networkRetryIntervalMs: 100, sourceCooldownMs: 100, persist: false })
  try {
    const task = manager.submit(srv.url + '/always-429.bin', { name: 'always-429.bin' })
    const result = await manager.wait(task.id, 4000)
    assert.equal(result.timedOut, false)
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.ok(['STEWARD_HTTP_RATE_LIMITED', 'STEWARD_SOURCE_COOLDOWN'].includes(final.errorCode), JSON.stringify(final))
    assert.ok(final.attempts >= 1)
    assert.ok(requests <= 2)
    const seen = requests
    await sleep(1100)
    assert.equal(manager.get(task.id).status, 'failed')
    assert.equal(requests, seen)
  } finally { manager.dispose(); await srv.close() }
})

test('REL-02 true offline (ECONNREFUSED loopback) enters waiting_network and auto-recovers when the port comes back', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const root = await tempRoot()
  const manager = makeManager(root, { connections: 1, networkRetryIntervalMs: 100, maxRetries: 0, requestTimeoutMs: 1000 })
  let srv = null
  try {
    const task = manager.submit(`http://127.0.0.1:${port}/comes-online.bin`, { name: 'comes-online.bin' })
    await waitFor(() => manager.get(task.id).status === 'waiting_network', 4000, 'waiting_network after ECONNREFUSED')
    const waiting = manager.get(task.id)
    assert.equal(waiting.errorCode, 'STEWARD_NETWORK_UNAVAILABLE', JSON.stringify(waiting))
    assert.equal(waiting.retryable, true)
    assert.equal(waiting.canResume, true)
    srv = http.createServer(rangePublisher(() => payload))
    await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', resolve) })
    const result = await manager.wait(task.id, 6000)
    assert.equal(result.timedOut, false)
    const final = result.tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(final.attempts >= 2)
    assert.ok(final.diagnostics.networkRecoveries >= 1, JSON.stringify(final.diagnostics))
  } finally { manager.dispose(); if (srv) await new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(resolve) }) }
})

test('REL-02 waiting_network recovery budget is bounded by total recoveries and can be resumed manually', async () => {
  const payload = crypto.randomBytes(48 * 1024)
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const root = await tempRoot()
  const manager = makeManager(root, { networkRetryIntervalMs: 100, maxRetries: 0, networkMaxRecoveries: 2, networkRecoveryWindowMs: 60000, requestTimeoutMs: 800 })
  let srv = null
  try {
    const task = manager.submit(`http://127.0.0.1:${port}/bounded.bin`, { name: 'bounded.bin' })
    const result = await manager.wait(task.id, 6000)
    assert.equal(result.timedOut, false, 'offline recovery must eventually exhaust its budget')
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_NETWORK_UNAVAILABLE')
    assert.equal(final.retryable, true)
    assert.equal(final.diagnostics.networkRecoveryExhausted, true)
    assert.ok(final.diagnostics.networkRecoveries <= 2, JSON.stringify(final.diagnostics))
    assert.equal(final.canResume, true)
    const attemptsAtFailure = final.attempts
    srv = http.createServer(rangePublisher(() => payload))
    await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', resolve) })
    manager.resume(task.id)
    const resumed = await manager.wait(task.id, 6000)
    assert.equal(resumed.timedOut, false)
    assert.equal(resumed.tasks[0].status, 'completed', JSON.stringify(resumed.tasks[0]))
    assert.deepEqual(await fsp.readFile(resumed.tasks[0].filePath), payload)
    assert.ok(resumed.tasks[0].attempts > attemptsAtFailure)
  } finally { manager.dispose(); if (srv) await new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(resolve) }) }
})

test('REL-02 waiting_network recovery window bounds auto-recovery even with a high count budget', async () => {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const root = await tempRoot()
  const manager = makeManager(root, { networkRetryIntervalMs: 100, maxRetries: 0, networkMaxRecoveries: 1000, networkRecoveryWindowMs: 250, requestTimeoutMs: 800 })
  try {
    const task = manager.submit(`http://127.0.0.1:${port}/window.bin`, { name: 'window.bin' })
    const result = await manager.wait(task.id, 5000)
    assert.equal(result.timedOut, false)
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_NETWORK_UNAVAILABLE')
    assert.equal(final.diagnostics.networkRecoveryExhausted, true)
  } finally { manager.dispose() }
})

// ---------------------------------------------------------------------------
// REL-03: overwrite is a rollback-capable publish; never deletes the only old file.
// ---------------------------------------------------------------------------
async function leftovers(root, name) {
  const dir = path.join(root, 'downloads')
  return (await fsp.readdir(dir)).filter((entry) => entry.startsWith(name + '.steward.bak') || entry.startsWith(name + '.steward.part'))
}

test('REL-03 overwrite: atomic link failure keeps old final intact and leaves the new bytes resumable; eventual failure is visible', async () => {
  const oldBytes = Buffer.from('OLD-FINAL-' + 'x'.repeat(4096))
  const newBytes = crypto.randomBytes(80 * 1024)
  const srv = await startServer(rangePublisher(() => newBytes))
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'app.bin')
  await fsp.mkdir(path.dirname(final), { recursive: true })
  await fsp.writeFile(final, oldBytes)
  const manager = makeManager(root, { conflict: undefined })
  let restore = null
  let restoreOpen = null
  try {
    restore = await patchPromiseMethod('link', (orig) => async function (from, to) {
      if (String(to) === final && String(from).endsWith('.steward.part')) {
        throw Object.assign(new Error('simulated sharing violation'), { code: 'EPERM' })
      }
      return orig.call(fsp, from, to)
    })
    restoreOpen = await patchPromiseMethod('open', (orig) => async function (file, flags, ...rest) {
      if (String(file) === final && String(flags).includes('x')) throw Object.assign(new Error('simulated publish denial'), { code: 'EACCES' })
      return orig.call(fsp, file, flags, ...rest)
    })
    const task = manager.submit(srv.url + '/app.bin', { name: 'app.bin', conflict: 'overwrite' })
    const result = await manager.wait(task.id, 6000)
    assert.equal(result.timedOut, false)
    const failed = result.tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    assert.equal(failed.errorCode, 'STEWARD_FINALIZE_FAILED')
    assert.deepEqual(await fsp.readFile(final), oldBytes, 'old final was lost on a failed publish')
    const part = final + '.steward.part'
    assert.deepEqual(await fsp.readFile(part), newBytes, 'verified new bytes must remain available for retry')
    const names = await fsp.readdir(path.join(root, 'downloads'))
    assert.deepEqual(names.filter((n) => n.includes('.steward.bak')), [], 'rollback must not leave backup behind after restoring')
    assert.equal(failed.canResume, true)
    // A manual resume after the transient fault succeeds and publishes the new bytes.
    restore(); restore = null
    manager.resume(task.id)
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(final), newBytes)
    assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward')), [])
  } finally { if (restore) restore(); restoreOpen?.(); manager.dispose(); await srv.close() }
})

test('REL-03 overwrite on a volume without hard links publishes through the exclusive copy fallback', async () => {
  const oldBytes = Buffer.from('OLD-NO-HARDLINK-' + 'h'.repeat(2048))
  const newBytes = crypto.randomBytes(80 * 1024)
  const srv = await startServer(rangePublisher(() => newBytes))
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'removable.bin')
  await fsp.mkdir(path.dirname(final), { recursive: true })
  await fsp.writeFile(final, oldBytes)
  const manager = makeManager(root)
  let restore = null
  try {
    restore = await patchPromiseMethod('link', (orig) => async function (from, to) {
      if (String(to) === final) throw Object.assign(new Error('hard links unsupported on this volume'), { code: 'ENOTSUP' })
      return orig.call(fsp, from, to)
    })
    const task = manager.submit(srv.url + '/removable.bin', { name: 'removable.bin', conflict: 'overwrite' })
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(final), newBytes)
    assert.deepEqual((await fsp.readdir(path.dirname(final))).filter((n) => n.includes('.steward')), [])
  } finally { restore?.(); manager.dispose(); await srv.close() }
})

test('REL-03 overwrite: failure while moving the old final to backup touches nothing; success replaces and removes backup', async () => {
  const oldBytes = Buffer.from('OLD-CONTENT-' + '7'.repeat(2048))
  const newBytes = crypto.randomBytes(70 * 1024)
  const srv = await startServer(rangePublisher(() => newBytes))
  for (const mode of ['backup-rename-fails', 'success']) {
    const root = await tempRoot()
    const final = path.join(root, 'downloads', 'release.bin')
    await fsp.mkdir(path.dirname(final), { recursive: true })
    await fsp.writeFile(final, oldBytes)
    const manager = makeManager(root)
    let restore = null
    try {
      if (mode === 'backup-rename-fails') {
        restore = await patchPromiseMethod('rename', (orig) => async function (from, to) {
          if (String(from) === final && String(to).includes('.steward.bak')) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' })
          return orig.call(fsp, from, to)
        })
      }
      const task = manager.submit(srv.url + '/release.bin?token=SECRET', { name: 'release.bin', conflict: 'overwrite' })
      const done = (await manager.wait(task.id, 6000)).tasks[0]
      if (mode === 'backup-rename-fails') {
        assert.equal(done.status, 'failed', JSON.stringify(done))
        assert.equal(done.errorCode, 'STEWARD_FINALIZE_FAILED')
        assert.deepEqual(await fsp.readFile(final), oldBytes)
        assert.deepEqual(await fsp.readFile(final + '.steward.part'), newBytes)
        assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward.bak')), [])
      } else {
        assert.equal(done.status, 'completed', JSON.stringify(done))
        assert.deepEqual(await fsp.readFile(final), newBytes)
        assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward')), [], 'successful replacement must leave no backup or part')
      }
    } finally { if (restore) restore(); manager.dispose() }
  }
  await srv.close()
})

test('REL-03 pause during in-flight publish rolls the final back to the old file and keeps new bytes in part for resume', async () => {
  const oldBytes = Buffer.from('OLD-PAUSE-FINAL-' + 'p'.repeat(2048))
  const newBytes = crypto.randomBytes(72 * 1024)
  const srv = await startServer(rangePublisher(() => newBytes))
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'paused.bin')
  const part = final + '.steward.part'
  await fsp.mkdir(path.dirname(final), { recursive: true })
  await fsp.writeFile(final, oldBytes)
  const manager = makeManager(root)
  const gate = deferred(); const publishStarted = deferred(); let armed = true
  let restore = null
  try {
    restore = await patchPromiseMethod('link', (orig) => async function (from, to) {
      if (armed && String(from) === part && String(to) === final) {
        armed = false; publishStarted.resolve(); await gate.promise
      }
      return orig.call(fsp, from, to)
    })
    const task = manager.submit(srv.url + '/paused.bin', { name: 'paused.bin', conflict: 'overwrite' })
    await publishStarted.promise
    const paused = manager.pause(task.id)
    assert.equal(paused.status, 'paused')
    gate.resolve()
    await waitFor(() => fs.existsSync(part) && fs.existsSync(final) && fs.readFileSync(final).equals(oldBytes), 4000, 'rollback after pause during publish')
    assert.equal(manager.get(task.id).status, 'paused')
    assert.deepEqual(await fsp.readFile(final), oldBytes)
    assert.deepEqual(await fsp.readFile(part), newBytes)
    assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward.bak')), [])
    manager.resume(task.id)
    const done = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(final), newBytes)
    assert.equal(fs.existsSync(part), false)
    assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward.bak')), [])
  } finally { gate.resolve(); if (restore) restore(); manager.dispose(); await srv.close() }
})

test('REL-03 cancel during in-flight publish restores old final, deletes only the staged new file, and stays cancelled', async () => {
  const oldBytes = Buffer.from('OLD-CANCEL-FINAL-' + 'c'.repeat(2048))
  const newBytes = crypto.randomBytes(72 * 1024)
  const srv = await startServer(rangePublisher(() => newBytes))
  const root = await tempRoot()
  const final = path.join(root, 'downloads', 'cancelled.bin')
  const part = final + '.steward.part'
  await fsp.mkdir(path.dirname(final), { recursive: true })
  await fsp.writeFile(final, oldBytes)
  const manager = makeManager(root)
  const gate = deferred(); const publishStarted = deferred(); let armed = true
  let restore = null
  try {
    restore = await patchPromiseMethod('link', (orig) => async function (from, to) {
      if (armed && String(from) === part && String(to) === final) {
        armed = false; publishStarted.resolve(); await gate.promise
      }
      return orig.call(fsp, from, to)
    })
    const task = manager.submit(srv.url + '/cancelled.bin', { name: 'cancelled.bin', conflict: 'overwrite' })
    await publishStarted.promise
    const cancelling = manager.cancel(task.id)
    assert.equal(manager.get(task.id).status, 'cancelled')
    gate.resolve()
    const cancelled = await cancelling
    assert.equal(cancelled.status, 'cancelled')
    assert.deepEqual(await fsp.readFile(final), oldBytes, 'cancel during publish must not destroy the old final')
    assert.equal(fs.existsSync(part), false, 'cancelled task must not keep its partial')
    assert.deepEqual((await fsp.readdir(path.join(root, 'downloads'))).filter((n) => n.includes('.steward.bak')), [])
    await sleep(100)
    assert.equal(manager.get(task.id).status, 'cancelled')
  } finally { gate.resolve(); if (restore) restore(); manager.dispose(); await srv.close() }
})

// ---------------------------------------------------------------------------
// REL-05: resume validators are fail-closed.
// ---------------------------------------------------------------------------
async function pausePartialSingle(manager, url, name, receivedAtLeast) {
  const task = manager.submit(url, { name, conflict: 'overwrite' })
  await waitFor(() => (manager.get(task.id)?.received || 0) >= receivedAtLeast, 5000, 'partial bytes')
  manager.pause(task.id)
  await sleep(120)
  return task
}

test('REL-05 single resume: missing or type-switched validators force a fresh download instead of mixing bytes', async () => {
  for (const variant of ['etag-missing', 'etag-to-lastmod', 'lastmod-missing', 'lastmod-to-etag']) {
    const v1 = crypto.randomBytes(144 * 1024)
    const v2 = crypto.randomBytes(144 * 1024)
    const lastMod = 'Wed, 21 Oct 2015 07:28:00 GMT'
    let generation = 1; let resumeHits = 0; let freshHits = 0
    const srv = await startServer((req, res) => {
      if (req.headers.range) {
        resumeHits += 1
        const start = Number(/^bytes=(\d+)-/.exec(req.headers.range)[1])
        const body = v2.subarray(start)
        const validators = variant === 'etag-missing' || variant === 'etag-to-lastmod'
          ? (variant === 'etag-to-lastmod' ? { 'last-modified': lastMod } : {})
          : { etag: '"v2"' }
        res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${v2.length - 1}/${v2.length}`, 'accept-ranges': 'bytes', ...validators })
        res.end(body)
        return
      }
      freshHits += 1
      const etagFirst = variant === 'etag-missing' || variant === 'etag-to-lastmod'
      const buf = generation === 1 ? v1 : v2
      const headers = { 'content-length': buf.length, 'accept-ranges': 'none', ...(etagFirst ? { etag: '"v1"' } : { 'last-modified': lastMod }) }
      res.writeHead(200, headers)
      if (generation === 1) { res.write(v1.subarray(0, 24 * 1024)) }
      else { generation = 2; res.end(buf) }
    })
    const root = await tempRoot()
    const manager = makeManager(root, { maxRetries: 1, requestTimeoutMs: 3000 })
    try {
      // First response is a 200; after the pause we flip generation so the guard's 206 carries v2 bytes.
      const task = manager.submit(srv.url + '/rolling.bin', { name: `rolling-${variant}.bin`, conflict: 'overwrite' })
      await waitFor(() => (manager.get(task.id)?.received || 0) >= 16 * 1024, 4000, 'first generation bytes')
      manager.pause(task.id)
      await sleep(80)
      generation = 2
      manager.resume(task.id)
      const final = (await manager.wait(task.id, 6000)).tasks[0]
      assert.equal(final.status, 'completed', variant + ' ' + JSON.stringify(final))
      assert.deepEqual(await fsp.readFile(final.filePath), v2, variant + ' mixed old and new generations')
      assert.equal(resumeHits, 1, variant + ' should probe the validator once then reset')
      assert.ok(freshHits >= 2, variant + ' should issue a fresh full GET after rejecting the 206')
      assert.equal(final.diagnostics.resumeResetReason, 'source_changed_validator_on_206', variant)
    } finally { manager.dispose(); await srv.close() }
  }
})

test('REL-05 multi resume: probe with local ETag present and remote ETag missing is treated as changed and resets to a fresh generation', async () => {
  const v1 = crypto.randomBytes(384 * 1024)
  const v2 = crypto.randomBytes(384 * 1024)
  let generation = 1; let pausedOnce = false
  const srv = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) {
      const buf = generation === 1 ? v1 : v2
      res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', etag: generation === 1 ? '"m1"' : '"m2"' })
      res.end(buf)
      return
    }
    const start = Number(m[1]); const end = m[2] === '' ? v1.length - 1 : Math.min(v1.length - 1, Number(m[2]))
    const body = v1.subarray(start, end + 1)
    if (generation === 1) {
      // Probe is small and fast; worker ranges of generation 1 are slow so the task pauses mid-flight.
      const small = start === 0 && end === 0
      res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${end}/${v1.length}`, 'accept-ranges': 'bytes', etag: '"m1"' })
      if (small) { res.end(body); return }
      let pos = 0
      const timer = setInterval(() => {
        if (res.destroyed || pos >= body.length) { clearInterval(timer); if (!res.destroyed) { try { res.end() } catch {} } return }
        const piece = body.subarray(pos, Math.min(body.length, pos + 2048)); pos += piece.length
        if (!pausedOnce) res.write(piece)
      }, 12)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (start === 0 && end === 0) {
      // Validator stripped on the resume probe; fail-closed must report a changed source.
      res.writeHead(206, { 'content-length': 1, 'content-range': `bytes 0-0/${v2.length}`, 'accept-ranges': 'bytes' })
      res.end(v2.subarray(0, 1))
      return
    }
    const freshEnd = m[2] === '' ? v2.length - 1 : Math.min(v2.length - 1, Number(m[2]))
    res.writeHead(206, { 'content-length': freshEnd - start + 1, 'content-range': `bytes ${start}-${freshEnd}/${v2.length}`, 'accept-ranges': 'bytes', etag: '"m2"' })
    res.end(v2.subarray(start, freshEnd + 1))
  })
  const root = await tempRoot()
  const manager = makeManager(root, { connections: 2, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, requestTimeoutMs: 3000 })
  try {
    const task = manager.submit(srv.url + '/multi-rolling.bin', { name: 'multi-rolling.bin', conflict: 'overwrite' })
    await waitFor(() => {
      const t = manager.get(task.id)
      return Array.isArray(t.segmentDetails) && t.segmentDetails.some((s) => s.received > 0) && t.received > 0
    }, 5000, () => JSON.stringify((() => { const t = manager.get(task.id); return { status: t.status, error: t.error, errorCode: t.errorCode, received: t.received, size: t.size, attempts: t.attempts, stage: t.diagnostics.stage, fallbackSingle: t.diagnostics.fallbackSingle, segments: t.segmentDetails } })()))
    manager.pause(task.id)
    pausedOnce = true
    await sleep(160)
    const paused = manager.get(task.id)
    assert.equal(paused.status, 'paused')
    assert.ok(paused.received < v1.length, 'task should have paused mid-flight, received=' + paused.received)
    const partStat = await fsp.stat(paused.filePath + '.steward.part')
    assert.equal(partStat.size, v1.length, 'multi part should be preallocated before resume')
    generation = 2
    manager.resume(task.id)
    const done = (await manager.wait(task.id, 7000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(done.filePath), v2, 'resumed multi download mixed v1 and v2')
    assert.equal(done.diagnostics.resumeResetReason, 'source_changed_validator_total', JSON.stringify(done.diagnostics))
    assert.equal(done.etag, '"m2"')
  } finally { manager.dispose(); await srv.close() }
})

// ---------------------------------------------------------------------------
// REL-07: disk preflight must not double-charge a preallocated multi part,
// while still rejecting real shortage for append and preallocation.
// ---------------------------------------------------------------------------
async function patchStatfsAvailable(controller) {
  return patchPromiseMethod('statfs', (orig) => async function (...args) {
    if (controller.value != null) return { bavail: BigInt(controller.value), bfree: BigInt(controller.value), blocks: BigInt(1_000_000), bsize: BigInt(1), type: 0 }
    return orig.apply(fsp, args)
  })
}

test('REL-07 resumed multi with a preallocated part is not rejected as DISK_FULL when remaining bytes exceed free space', async () => {
  const payload = crypto.randomBytes(640 * 1024)
  const srv = await startServer(slowPublisher(payload, { firstChunk: 16 * 1024, interval: 10, etag: '"v1"' }))
  const root = await tempRoot()
  const manager = makeManager(root, { connections: 2, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, minFreeBytes: 4096, maxRetries: 0 })
  const ctl = { value: 32 * 1024 * 1024 }
  const restore = await patchStatfsAvailable(ctl)
  try {
    const task = manager.submit(srv.url + '/preallocated.bin', { name: 'preallocated.bin', conflict: 'overwrite' })
    await waitFor(() => { const t = manager.get(task.id); return t && t.received >= 48 * 1024 && t.received < payload.length - 64 * 1024 }, 5000, 'multi partial progress')
    manager.pause(task.id)
    await sleep(200)
    const paused = manager.get(task.id)
    const partPath = paused.filePath + '.steward.part'
    const onDisk = (await fsp.stat(partPath)).size
    assert.equal(onDisk, payload.length, 'part is already fully allocated')
    assert.ok(payload.length - paused.received > 200 * 1024, JSON.stringify({ received: paused.received }))
    // Positive headroom above minFree, but far less than the naive size-received charge.
    ctl.value = 4096 + 1024
    manager.resume(task.id)
    const done = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(done.filePath), payload)
  } finally { restore(); manager.dispose(); await srv.close() }
})

test('REL-07 real disk shortage is still rejected: single append leaves the existing part untouched', async () => {
  const payload = crypto.randomBytes(160 * 1024)
  const srv = await startServer(slowPublisher(payload, { firstChunk: 16 * 1024, interval: 12, etag: '"v1"' }))
  const root = await tempRoot()
  const manager = makeManager(root, { connections: 1, maxRetries: 0, minFreeBytes: 8192 })
  const ctl = { value: 16 * 1024 * 1024 }
  const restore = await patchStatfsAvailable(ctl)
  try {
    const task = manager.submit(srv.url + '/append-space.bin', { name: 'append-space.bin', conflict: 'overwrite' })
    await waitFor(() => (manager.get(task.id)?.received || 0) >= 24 * 1024, 5000, 'single partial bytes')
    manager.pause(task.id)
    await sleep(150)
    const paused = manager.get(task.id)
    const partPath = paused.filePath + '.steward.part'
    const sizeAtPause = (await fsp.stat(partPath)).size
    assert.ok(sizeAtPause < payload.length)
    ctl.value = 8192 + (payload.length - sizeAtPause) - 1
    manager.resume(task.id)
    const failed = (await manager.wait(task.id, 5000)).tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    assert.equal(failed.errorCode, 'STEWARD_DISK_FULL')
    assert.equal((await fsp.stat(partPath)).size, sizeAtPause, 'preflight must reject before appending')
  } finally { restore(); manager.dispose(); await srv.close() }
})

test('REL-07 fresh multi preallocation requires space for the whole file before truncating the part', async () => {
  const payload = crypto.randomBytes(640 * 1024)
  const srv = await startServer(rangePublisher(() => payload))
  const root = await tempRoot()
  const manager = makeManager(root, { connections: 2, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, minFreeBytes: 4096 })
  const ctl = { value: 4096 + payload.length - 1 }
  const restore = await patchStatfsAvailable(ctl)
  try {
    const task = manager.submit(srv.url + '/fresh-multi.bin', { name: 'fresh-multi.bin', conflict: 'overwrite' })
    const failed = (await manager.wait(task.id, 6000)).tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    assert.equal(failed.errorCode, 'STEWARD_DISK_FULL')
    assert.equal(fs.existsSync(failed.filePath + '.steward.part'), false, 'no part should be preallocated when the preflight fails')
  } finally { restore(); manager.dispose(); await srv.close() }
})

// ---------------------------------------------------------------------------
// REL-09: state durability, corruption quarantine, terminal secret stripping.
// ---------------------------------------------------------------------------
test('REL-09 dirty clears only after a successful publish; failed async save is visible, keeps old state, and retries', async () => {
  const payload = Buffer.from('durable-state\n'.repeat(1024))
  const srv = await startServer(rangePublisher(() => payload))
  const root = await tempRoot()
  const manager = makeManager(root, { persist: true, maxRetries: 0 })
  let failRenames = 2
  let statePublishAttempts = 0
  const restore = await patchPromiseMethod('rename', (orig) => async function (from, to) {
    if (String(to) === manager.stateFile && path.basename(String(from)).includes('.tmp-')) {
      statePublishAttempts += 1
      if (failRenames > 0) { failRenames -= 1; throw Object.assign(new Error('simulated state publish EPERM'), { code: 'EPERM' }) }
    }
    return orig.call(fsp, from, to)
  })
  try {
    const task = manager.submit(srv.url + '/durable.bin', { name: 'durable.bin' })
    assert.equal((await manager.wait(task.id, 5000)).tasks[0].status, 'completed')
    await manager.flushState()
    assert.equal(manager._dirty, false)
    const savedBefore = JSON.parse(await fsp.readFile(manager.stateFile, 'utf8'))
    const rawBefore = await fsp.readFile(manager.stateFile, 'utf8')
    // The task's own completion saves above have already consumed the fault budget once;
    // re-arm it right before the deliberate change so this test controls the injected failures.
    failRenames = 2
    statePublishAttempts = 0
    manager._emit(task, true)
    assert.equal(manager._dirty, true)
    await waitFor(() => manager.persistenceDiagnostics().failures >= 1, 1500, 'first persistence failure')
    assert.equal(fs.existsSync(manager.stateFile), true, 'failed save must not delete the only old state file')
    assert.equal(await fsp.readFile(manager.stateFile, 'utf8'), rawBefore, 'old state must survive byte-for-byte')
    assert.equal(manager._dirty, true, 'dirty must remain set after a failed save')
    const diag1 = manager.persistenceDiagnostics()
    assert.ok(diag1.failures >= 1, JSON.stringify(diag1))
    assert.ok(diag1.lastError && diag1.lastError.code, JSON.stringify(diag1))
    assert.equal(diag1.dirty, true)
    // Second scheduled retry fails too; dirty and the old file remain intact.
    await waitFor(() => manager.persistenceDiagnostics().failures >= 2, 4000, 'second persistence failure')
    assert.equal(await fsp.readFile(manager.stateFile, 'utf8'), rawBefore)
    assert.equal(manager._dirty, true)
    assert.equal(statePublishAttempts >= 2, true)
    // Once the fault clears, the retained retry publishes and clears dirty.
    await waitFor(() => manager._dirty === false, 6000, 'automatic persistence retry to succeed')
    const rawAfter = await fsp.readFile(manager.stateFile, 'utf8')
    assert.notEqual(rawAfter, rawBefore)
    const savedAfter = JSON.parse(rawAfter)
    assert.ok(savedAfter.revision > savedBefore.revision, JSON.stringify({ before: savedBefore.revision, after: savedAfter.revision }))
    const diag2 = manager.persistenceDiagnostics()
    assert.equal(diag2.dirty, false)
    assert.equal(diag2.lastError, null)
    assert.equal(diag2.failures, 0)
    const leftovers = (await fsp.readdir(path.dirname(manager.stateFile))).filter((n) => n.includes('.tmp-') || n.includes('.bak'))
    assert.deepEqual(leftovers, [], 'successful state publish must clean temp/backup')
  } finally { restore(); manager.dispose(); await srv.close() }
})

test('REL-09 corrupt or unmigratable state is quarantined as .corrupt-<timestamp>, never silently discarded, and visible in diagnostics', async () => {
  for (const [label, content] of [
    ['invalid-json', '{"version":3,"tasks":[{"url":"https://example.test/a?token=TOPSECRET"'],
    ['unsupported-schema', JSON.stringify({ version: 999, tasks: [{ id: 'x', url: 'https://example.test/?token=TOPSECRET' }] })],
  ]) {
    const root = await tempRoot()
    const stateDir = path.join(root, 'state')
    await fsp.mkdir(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, 'tasks.json')
    await fsp.writeFile(stateFile, content)
    const events = []
    const manager = makeManager(root, { persist: true })
    manager.on('state-corrupt', (info) => events.push(info))
    try {
      assert.equal(manager.tasks.size, 0, label + ' should start from a fresh in-memory state')
      const names = await fsp.readdir(stateDir)
      const quarantined = names.filter((n) => /^tasks\.json\.corrupt-\d+/.test(n))
      assert.equal(quarantined.length, 1, label + ' files=' + names.join(','))
      assert.equal(await fsp.readFile(path.join(stateDir, quarantined[0]), 'utf8'), content, 'quarantine must preserve the original bytes')
      assert.equal(fs.existsSync(stateFile), false, 'damaged state must be moved aside, not left as the live state')
      const issue = manager.stateDiagnostics().loadIssue
      assert.equal(issue.code, 'STEWARD_STATE_CORRUPT')
      assert.ok(quarantined.includes(issue.quarantineFile))
      assert.ok(issue.reason && issue.reason.length > 0)
      const bundle = JSON.stringify(manager.diagnosticBundle())
      assert.ok(bundle.includes('.corrupt-'), 'diagnostic bundle must expose quarantine')
      assert.ok(!bundle.includes('TOPSECRET'), 'diagnostic bundle must not echo damaged secret content')
      await manager.flushState()
      const fresh = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
      assert.equal(fresh.tasks.length, 0)
      assert.equal(fresh.owner, manager._instanceId)
    } finally { manager.dispose() }
  }
})

test('REL-09 terminal persisted tasks strip Authorization/Cookie headers and signed query; active tasks keep resume headers', async () => {
  const payload = crypto.randomBytes(64 * 1024)
  let observedAuth = null
  const srv = await startServer((req, res) => {
    if (req.headers.authorization) observedAuth = req.headers.authorization
    rangePublisher(() => payload)(req, res)
  })
  const root = await tempRoot()
  const manager = makeManager(root, { persist: true, timeoutMs: 5000 })
  try {
    const terminalUrl = srv.url + '/model.bin?token=SECRET-QUERY&sig=SECRET-SIG'
    const done = manager.submit(terminalUrl, {
      name: 'terminal.bin',
      headers: ['Authorization: Bearer SECRET-AUTH', 'Cookie: sid=SECRET-COOKIE', 'X-Api-Key: SECRET-KEY', 'User-Agent: steward-test'],
    })
    assert.equal((await manager.wait(done.id, 5000)).tasks[0].status, 'completed')
    await manager.flushState()
    const raw = await fsp.readFile(manager.stateFile, 'utf8')
    for (const forbidden of ['SECRET-AUTH', 'SECRET-COOKIE', 'SECRET-QUERY', 'SECRET-SIG', 'SECRET-KEY', 'Bearer ', 'sid=', 'token=', 'Authorization', 'Cookie']) {
      assert.ok(!raw.includes(forbidden), `persisted terminal state leaked ${forbidden}`)
    }
    const persisted = JSON.parse(raw).tasks.find((t) => t.id === done.id)
    assert.equal(persisted.status, 'completed')
    assert.equal(Object.keys(persisted.headers || {}).length, 0, 'terminal headers must be stripped: ' + JSON.stringify(persisted.headers))
    assert.equal(persisted.url, srv.url + '/model.bin', 'signed query must be stripped from terminal url')
    // Snapshot still reports the live task normally.
    assert.equal(manager.get(done.id).status, 'completed')
    assert.equal(manager.get(done.id).filePath, done.filePath)
  } finally { manager.dispose() }

  // Active paused tasks keep what they need to resume, and none of it is printed by diagnostics.
  const slowSrv = await startServer((req, res) => {
    observedAuth = req.headers.authorization || null
    slowPublisher(payload, { firstChunk: 8 * 1024, interval: 8, etag: '"v1"' })(req, res)
  })
  const root2 = await tempRoot()
  const second = makeManager(root2, { persist: true })
  try {
    const active = second.submit(slowSrv.url + '/resume-auth.bin', { name: 'resume-auth.bin', headers: ['Authorization: Bearer ACTIVE-SECRET', 'Cookie: sid=ACTIVE-COOKIE'] })
    await waitFor(() => (second.get(active.id)?.received || 0) > 0, 5000, 'active task start')
    second.pause(active.id)
    await sleep(100)
    await second.flushState()
    const rawActive = await fsp.readFile(second.stateFile, 'utf8')
    const persistedActive = JSON.parse(rawActive).tasks.find((t) => t.id === active.id)
    assert.equal(persistedActive.status, 'paused')
    assert.equal(persistedActive.headers.Authorization, 'Bearer ACTIVE-SECRET')
    assert.equal(persistedActive.headers.Cookie, 'sid=ACTIVE-COOKIE')
    assert.ok(!JSON.stringify(second.diagnosticBundle()).includes('ACTIVE-SECRET'), 'diagnostics must not leak active auth')
    observedAuth = null
    second.resume(active.id)
    const resumed = (await second.wait(active.id, 6000)).tasks[0]
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed))
    await second.flushState()
  } finally {
    second.dispose(); await slowSrv.close(); await srv.close()
  }
})

// ---------------------------------------------------------------------------
// REL-06: single exported terminal contract.
// ---------------------------------------------------------------------------
test('REL-06 exports isTerminalStatus and FINISHED_TASK_STATUSES including skipped', async () => {
  const downloader = await import('../lib/downloader.js')
  assert.equal(typeof downloader.isTerminalStatus, 'function')
  assert.ok(downloader.FINISHED_TASK_STATUSES)
  const finished = [...downloader.FINISHED_TASK_STATUSES]
  for (const status of ['completed', 'failed', 'cancelled', 'skipped']) {
    assert.equal(downloader.isTerminalStatus(status), true, status)
    assert.ok(finished.includes(status), status)
  }
  for (const status of ['queued', 'connecting', 'downloading', 'paused', 'waiting_network', 'retry_wait', undefined, null, '']) {
    assert.equal(downloader.isTerminalStatus(status), false, String(status))
  }
})

// ---------------------------------------------------------------------------
// SEC-04: reject symlink/junction/reparse targets and parents before writing/publishing.
// ---------------------------------------------------------------------------
async function trySymlinkFile(target, link) {
  try { await fsp.symlink(target, link, 'file') } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN', 'ENOSYS'].includes(error.code)) return false
    throw error
  }
  return true
}

test('SEC-04 refuses symlinked final and symlinked part, leaving the outside victim untouched', async (t) => {
  const root = await tempRoot()
  const victimDir = path.join(root, 'victim')
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(victimDir, { recursive: true }); await fsp.mkdir(dl, { recursive: true })
  const victim = path.join(victimDir, 'victim.txt')
  const victimBytes = Buffer.from('DO-NOT-TOUCH-VICTIM')
  await fsp.writeFile(victim, victimBytes)
  const payload = crypto.randomBytes(48 * 1024)
  let requests = 0
  const srv = await startServer((req, res) => { requests += 1; rangePublisher(() => payload)(req, res) })
  try {
    const finalLink = path.join(dl, 'linked-final.bin')
    if (!await trySymlinkFile(victim, finalLink)) { t.diagnostic('file symlink unavailable on this Windows host; covered by injection test'); return }
    const manager = makeManager(root)
    try {
    assert.throws(() => manager.submit(srv.url + '/linked-final.bin', { name: 'linked-final.bin', conflict: 'overwrite' }),
      (error) => error && error.code === 'STEWARD_PATH_UNSAFE')
      assert.deepEqual(await fsp.readFile(victim), victimBytes)
      assert.equal((await fsp.lstat(finalLink)).isSymbolicLink(), true, 'attacker symlink must not be replaced/removed')
      assert.equal(requests, 0, 'unsafe final must be rejected before any network request or write')
    } finally { manager.dispose() }

    const partLink = path.join(dl, 'linked-part.bin.steward.part')
    await fsp.symlink(victim, partLink, 'file')
    const manager2 = makeManager(root)
    try {
    assert.throws(() => manager2.submit(srv.url + '/linked-part.bin', { name: 'linked-part.bin', conflict: 'overwrite' }),
      (error) => error && error.code === 'STEWARD_PATH_UNSAFE')
      assert.deepEqual(await fsp.readFile(victim), victimBytes, 'symlinked part must never be opened for writing')
      assert.equal((await fsp.lstat(partLink)).isSymbolicLink(), true)
      assert.equal(requests, 0)
    } finally { manager2.dispose() }
  } finally { await srv.close() }
})

test('SEC-04 refuses a symlink/junction parent folder', async () => {
  const root = await tempRoot()
  const dl = path.join(root, 'downloads'); await fsp.mkdir(dl, { recursive: true })
  const real = path.join(dl, 'real-folder'); await fsp.mkdir(real)
  const linked = path.join(dl, 'linked-folder')
  try { await fsp.symlink(real, linked, process.platform === 'win32' ? 'junction' : 'dir') } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return
    throw error
  }
  const manager = makeManager(root)
  try {
    assert.throws(() => manager.submit('http://127.0.0.1:9/never-requested.bin', { name: 'never.bin', folder: linked }),
      (error) => error && error.code === 'STEWARD_PATH_UNSAFE')
    assert.deepEqual(await fsp.readdir(real), [])
    assert.equal(manager.list().length, 0)
  } finally { manager.dispose() }
})

test('SEC-04 replacing the part with a symlink during a pause is caught on resume before any write reaches the victim', async (t) => {
  const root = await tempRoot()
  const dl = path.join(root, 'downloads'); const victimDir = path.join(root, 'victim'); await fsp.mkdir(victimDir)
  const victim = path.join(victimDir, 'target.txt'); const victimBytes = Buffer.from('VICTIM-RESUME-BYTES'); await fsp.writeFile(victim, victimBytes)
  const payload = crypto.randomBytes(120 * 1024)
  const srv = await startServer(slowPublisher(payload, { firstChunk: 16 * 1024, interval: 10, etag: '"v1"' }))
  const manager = makeManager(root, { connections: 1 })
  try {
    const task = manager.submit(srv.url + '/swap-part.bin', { name: 'swap-part.bin', conflict: 'overwrite' })
    await waitFor(() => (manager.get(task.id)?.received || 0) >= 16 * 1024, 5000, 'partial before swap')
    manager.pause(task.id)
    await sleep(100)
    const partPath = manager.get(task.id).filePath + '.steward.part'
    await fsp.rm(partPath, { force: true })
    if (!await trySymlinkFile(victim, partPath)) { t.diagnostic('file symlink unavailable on this Windows host'); return }
    manager.resume(task.id)
    const result = await manager.wait(task.id, 5000)
    assert.equal(result.timedOut, false)
    const final = result.tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_PATH_UNSAFE')
    assert.deepEqual(await fsp.readFile(victim), victimBytes, 'resume followed a swapped symlink and corrupted the victim')
    assert.equal((await fsp.lstat(partPath)).isSymbolicLink(), true)
    assert.equal(fs.existsSync(final.filePath), false)
  } finally { manager.dispose(); await srv.close() }
})

test('SEC-04 replacing the final with a symlink while downloading is caught before publish and never touches the victim', async (t) => {
  const root = await tempRoot()
  const dl = path.join(root, 'downloads'); const victimDir = path.join(root, 'victim'); await fsp.mkdir(victimDir)
  const victim = path.join(victimDir, 'target.txt'); const victimBytes = Buffer.from('VICTIM-FINAL-BYTES'); await fsp.writeFile(victim, victimBytes)
  const oldBytes = Buffer.from('OLD-TARGET')
  const payload = crypto.randomBytes(96 * 1024)
  const srv = await startServer(slowPublisher(payload, { firstChunk: 8 * 1024, interval: 12, etag: '"v1"' }))
  const manager = makeManager(root)
  try {
    const final = path.join(dl, 'swap-final.bin')
    const task = manager.submit(srv.url + '/swap-final.bin', { name: 'swap-final.bin', conflict: 'overwrite' })
    await waitFor(() => fs.existsSync(final + '.steward.part'), 4000, 'part created')
    if (!await trySymlinkFile(victim, final)) { t.diagnostic('file symlink unavailable on this Windows host'); return }
    const result = await manager.wait(task.id, 6000)
    assert.equal(result.timedOut, false)
    const fail = result.tasks[0]
    assert.equal(fail.status, 'failed', JSON.stringify(fail))
    assert.equal(fail.errorCode, 'STEWARD_PATH_UNSAFE')
    assert.deepEqual(await fsp.readFile(victim), victimBytes)
    assert.equal((await fsp.lstat(final)).isSymbolicLink(), true)
    assert.ok(fs.existsSync(final + '.steward.part'))
  } finally { manager.dispose(); await srv.close() }
})

// v0.4.1 review regression: a file that appears at the reserved final path
// after the download began is user data. Only explicit overwrite may replace it.
function gatedPublisher(payload, firstChunk, firstSent, gate) {
  return (req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', etag: '"gate-v1"' })
    res.write(payload.subarray(0, firstChunk))
    firstSent.resolve()
    gate.promise.then(() => { if (!res.destroyed) res.end(payload.subarray(firstChunk)) })
    res.on('close', () => {})
  }
}

for (const conflict of ['keepBoth', 'skip']) {
  test(`CONFLICT-01 ${conflict} never replaces a user file that appears at the reserved path while downloading`, async () => {
    const root = await tempRoot()
    const payload = crypto.randomBytes(96 * 1024)
    const firstSent = deferred()
    const gate = deferred()
    const srv = await startServer(gatedPublisher(payload, 8 * 1024, firstSent, gate))
    const manager = makeManager(root)
    try {
      const target = path.join(root, 'downloads', `appeared-${conflict}.bin`)
      const task = manager.submit(srv.url + `/appeared-${conflict}.bin`, { name: path.basename(target), conflict })
      await firstSent.promise
      await waitFor(() => task.received >= 8 * 1024, 4000, 'first chunk written')
      const userBytes = Buffer.from('USER-CREATED-WHILE-DOWNLOADING-' + conflict)
      await fsp.writeFile(target, userBytes)
      gate.resolve()
      const result = await manager.wait(task.id, 5000)
      assert.equal(result.timedOut, false)
      const failed = result.tasks[0]
      assert.equal(failed.status, 'failed', JSON.stringify(failed))
      assert.equal(failed.errorCode, 'STEWARD_CONFLICT_APPEARED')
      assert.equal(failed.retryable, false)
      assert.deepEqual(await fsp.readFile(target), userBytes, 'user file is byte-for-byte untouched')
      assert.deepEqual(await fsp.readFile(target + '.steward.part'), payload, 'completed part remains resumable/recoverable')
      const backups = (await fsp.readdir(path.dirname(target))).filter((name) => name.includes('.steward.bak-'))
      assert.deepEqual(backups, [], 'the user file was never renamed into a disposable backup')
    } finally { await manager.dispose(); gate.resolve(); await srv.close() }
  })
}

test('CONFLICT-02 overwrite keeps explicit backup-and-replace behaviour for a file that appeared mid-download', async () => {
  const root = await tempRoot()
  const payload = crypto.randomBytes(96 * 1024)
  const firstSent = deferred()
  const gate = deferred()
  const srv = await startServer(gatedPublisher(payload, 8 * 1024, firstSent, gate))
  const manager = makeManager(root)
  try {
    const target = path.join(root, 'downloads', 'appeared-overwrite.bin')
    const task = manager.submit(srv.url + '/appeared-overwrite.bin', { name: path.basename(target), conflict: 'overwrite' })
    await firstSent.promise
    await waitFor(() => task.received >= 8 * 1024, 4000, 'first chunk written')
    const userBytes = Buffer.from('EXPLICIT-OVERWRITE-TARGET')
    await fsp.writeFile(target, userBytes)
    gate.resolve()
    const result = await manager.wait(task.id, 5000)
    assert.equal(result.timedOut, false)
    const done = result.tasks[0]
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.deepEqual(await fsp.readFile(target), payload)
    const backups = (await fsp.readdir(path.dirname(target))).filter((name) => name.includes('.steward.bak-'))
    assert.deepEqual(backups, [], 'overwrite still removes its own backup after successful publish')
  } finally { await manager.dispose(); gate.resolve(); await srv.close() }
})

for (const scenario of [
  { conflict: 'keepBoth', hadOriginal: false },
  { conflict: 'skip', hadOriginal: false },
  { conflict: 'overwrite', hadOriginal: false },
  { conflict: 'overwrite', hadOriginal: true },
]) {
  test(`REL-03 link race: ${scenario.conflict} with ${scenario.hadOriginal ? 'an original file' : 'no target'} never clobbers a file created after lstat`, async () => {
    const root = await tempRoot()
    const payload = crypto.randomBytes(96 * 1024)
    const srv = await startServer((req, res) => { res.writeHead(200, { 'content-length': payload.length, etag: '"race-v1"' }); res.end(payload) })
    const manager = makeManager(root)
    const final = path.join(root, 'downloads', 'link-race.bin')
    const part = final + '.steward.part'
    const original = Buffer.from('ORIGINAL-FILE-BEFORE-DOWNLOAD')
    const thirdParty = Buffer.from('THIRD-PARTY-FILE-CREATED-BETWEEN-LSTAT-AND-LINK')
    if (scenario.hadOriginal) await fsp.writeFile(final, original)
    let injected = false
    const restoreLink = await patchPromiseMethod('link', (orig) => async function (from, to) {
      if (!injected && path.resolve(String(to)) === path.resolve(final) && String(from).endsWith('.steward.part')) {
        injected = true
        // Model another process winning the no-replace race in the gap between
        // the finalizer's lstat and its publication syscall.
        await fsp.writeFile(final, thirdParty, { flag: 'wx' })
      }
      return orig.call(fsp, from, to)
    })
    try {
      const task = manager.submit(srv.url + '/link-race.bin', { name: 'link-race.bin', conflict: scenario.conflict })
      const result = await manager.wait(task.id, 5000)
      assert.equal(result.timedOut, false)
      assert.equal(injected, true, 'publication reached the injected race window')
      const failed = result.tasks[0]
      assert.equal(failed.status, 'failed', JSON.stringify(failed))
      assert.equal(failed.errorCode, 'STEWARD_CONFLICT_APPEARED')
      assert.equal(failed.retryable, false)
      assert.deepEqual(await fsp.readFile(final), thirdParty, 'the newly appeared file is byte-for-byte untouched')
      assert.deepEqual(await fsp.readFile(part), payload, 'the verified download remains at the part path for explicit recovery')
      const backups = (await fsp.readdir(path.dirname(final))).filter((name) => name.includes('.steward.bak-'))
      if (scenario.hadOriginal) {
        assert.equal(backups.length, 1, 'explicit-overwrite original is kept in a backup rather than deleted')
        const backupPath = path.join(path.dirname(final), backups[0])
        assert.deepEqual(await fsp.readFile(backupPath), original)
        assert.ok((failed.errorAction || '').includes(backupPath) || (failed.error || '').includes(backupPath), 'the failure tells the user where the original backup is')
      } else {
        assert.deepEqual(backups, [], 'no backup was manufactured for a file that was never owned by this task')
      }
    } finally { await restoreLink(); await manager.dispose(); await srv.close() }
  })
}
