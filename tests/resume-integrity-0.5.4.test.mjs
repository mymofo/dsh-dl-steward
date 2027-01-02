import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { listenSafe } from './helpers/safe-listen.mjs'
import { DownloadManager } from '../lib/downloader.js'
import { __testing as pluginTesting } from '../index.js'

const tempDirs = []
async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-resume-054-'))
  tempDirs.push(dir)
  return dir
}
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })

async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server, '127.0.0.1')
  const sockets = new Set()
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { for (const socket of sockets) { try { socket.destroy() } catch { /* ignore */ } } server.close(resolve) }),
  }
}

async function makeManager(root, extra = {}) {
  const downloads = path.join(root, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })
  return new DownloadManager({
    defaultDir: downloads, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, requestTimeoutMs: 4000, segmentStallMs: 1500, ...extra,
  })
}

function fileIdentity(file) {
  const st = fs.lstatSync(file, { bigint: true })
  return { dev: String(st.dev), ino: String(st.ino) }
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for ' + label)
}

test('0.5.4: 手动继续有原线路进度时直接复验原线路，不会因重新采样改走更快的备用线路', async () => {
  const payload = crypto.randomBytes(320 * 1024 + 37)
  const prefix = 192 * 1024
  const aRanges = []
  const a = await startServer((req, res) => {
    aRanges.push(String(req.headers.range || ''))
    const range = String(req.headers.range || '')
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!m || req.headers['if-range'] !== '"a"') { res.writeHead(200, { 'content-length': payload.length, etag: '"a"', 'accept-ranges': 'bytes' }); res.end(payload); return }
    const start = Number(m[1])
    const body = payload.subarray(start)
    res.writeHead(206, { 'content-length': body.length, 'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"a"' })
    res.end(body)
  })
  let bRequests = 0
  const b = await startServer((req, res) => {
    bRequests += 1
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', etag: '"b"' })
    res.end(payload)
  })
  const manager = await makeManager(await tempDir(), { connections: 1, routeRetryBaseDelayMs: 20, githubAutoSelect: true, githubAutoProbeBytes: 1024, githubAutoProbeTimeoutMs: 1000 })
  try {
    const aUrl = a.url + '/asset.bin'
    const bUrl = b.url + '/asset.bin'
    const task = manager.createTask(aUrl, { name: 'resume-a.bin', connections: 1 })
    manager._reservePath(task, 'resume-a.bin')
    task._partPath = manager._lanePartPath(task, aUrl)
    await fsp.writeFile(task._partPath, payload.subarray(0, prefix))
    task._partIdentity = fileIdentity(task._partPath)
    task.received = prefix
    task.size = payload.length
    task._etag = '"a"'
    task._lastModified = null
    task._routeCandidates = [aUrl, bUrl]
    task._primaryRouteUrl = ''
    task._alternates = [bUrl]
    task._userAlternates = []
    task._routeSelectionDone = false
    task.status = 'failed'
    task.error = '上次网络失败'
    task.errorCode = 'STEWARD_NETWORK_UNAVAILABLE'
    task.retryable = true
    task._diagnostics = { stage: 'failed', sourceIndex: 0, retries: 0 }
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 10000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(bRequests, 0, '手动继续不应为选线去请求备用线路')
    assert.ok(aRanges.some((range) => range.startsWith('bytes=' + prefix + '-')), '应直接向原线路续传：' + aRanges.join(','))
    assert.equal(final.diagnostics.routeSelectionSkippedForResume, true)
    assert.equal(final.diagnostics.resumeResetReason, null)
  } finally { manager.dispose(); await a.close(); await b.close() }
})

test('0.5.4: 同线路续传探针返回 200 全量时先封存旧分片并换新分片，旧进度不再被截断', async () => {
  const oldBytes = crypto.randomBytes(96 * 1024)
  const fresh = crypto.randomBytes(240 * 1024)
  let holdSocket = null
  const srv = await startServer((req, res) => {
    if (String(req.headers.range || '') === 'bytes=0-0' && req.headers['if-range'] === '"old"') {
      // Simulate a proxy/origin that ignores If-Range and returns the full replacement body.
      res.writeHead(200, { 'content-length': fresh.length, 'accept-ranges': 'bytes', etag: '"new"' })
      res.write(fresh.subarray(0, 48 * 1024))
      holdSocket = res
      return
    }
    res.writeHead(500)
    res.end('unexpected request ' + String(req.headers.range || ''))
  })
  const manager = await makeManager(await tempDir(), { connections: 4, routeRetryBaseDelayMs: 20 })
  try {
    const url = srv.url + '/probe.bin'
    const task = manager.createTask(url, { name: 'probe.bin', connections: 4 })
    manager._reservePath(task, 'probe.bin')
    task._partPath = task._finalPath + '.steward.part'
    await fsp.writeFile(task._partPath, oldBytes)
    const oldPath = task._partPath
    task._partIdentity = fileIdentity(oldPath)
    task.received = oldBytes.length
    task.size = oldBytes.length + 128 * 1024
    task._segments = [{ index: 0, start: 0, end: task.size - 1, received: oldBytes.length, done: false, sourceIndex: 0 }]
    task._etag = '"old"'
    task._lastModified = null
    task._sizeVerified = false
    task._routeSelectionDone = true
    task._connections = 4
    task.status = 'paused'
    task._diagnostics = { stage: 'paused', sourceIndex: 0, retries: 0 }
    manager.resume(task.id)
    const snapshot = await waitFor(() => {
      const snap = manager.snapshot(task)
      return snap && snap.parkedLaneCount === 1 && snap.diagnostics.resumeResetPreservedBytes === oldBytes.length ? snap : null
    }, 5000, 'parked lane after 200 resume probe')
    assert.equal(snapshot.diagnostics.resumeResetReason, 'range_not_honored_on_resume')
    assert.equal(snapshot.parkedLaneCount, 1)
    assert.equal(snapshot.bestParkedReceived, oldBytes.length)
    assert.equal(snapshot.bestParkedRouteHost, new URL(url).host)
    assert.notEqual(task._partPath, oldPath, '新响应必须写入新的分片路径')
    assert.deepEqual(await fsp.readFile(oldPath), oldBytes, '旧分片必须按原字节保留，不得被截断')
    assert.equal((await fsp.stat(oldPath)).size, oldBytes.length)
    assert.equal(task._diagnostics.routeParkedLanes, 1)
    assert.equal(task._segments, null)
    assert.ok(task.received > 0 && task.received <= 48 * 1024, '新分片应只计入本次新响应已写入的字节：' + task.received)
    await manager.cancel(task.id)
    assert.equal((await manager.wait(task.id, 5000)).tasks[0].status, 'cancelled')
  } finally { try { holdSocket?.destroy() } catch { /* ignore */ } manager.dispose(); await srv.close() }
})

test('0.5.4: 无强摘要高进度换线自动封存旧分片并记录可见通知；有强摘要时允许跨线续传', async () => {
  const manager = await makeManager(await tempDir(), { githubAutoSelect: true })
  try {
    const official = 'https://github.com/example/tool/releases/download/latest/tool.zip'
    const fromUrl = 'https://gh-proxy.org/https://github.com/example/tool/releases/download/latest/tool.zip'
    const toUrl = 'https://gh-proxy.com/https://github.com/example/tool/releases/download/latest/tool.zip'
    const task = manager.createTask(official, { name: 'tool.zip', connections: 4 })
    manager._reservePath(task, 'tool.zip')
    task._partPath = manager._lanePartPath(task, fromUrl)
    const oldBytes = crypto.randomBytes(600)
    await fsp.writeFile(task._partPath, oldBytes)
    const oldPath = task._partPath
    task._partIdentity = fileIdentity(oldPath)
    task.received = 600
    task.size = 1000
    task._segments = null
    task._etag = '"same"'
    task._routeCandidates = [fromUrl, toUrl]
    task._primaryRouteUrl = fromUrl
    task._alternates = [toUrl]
    task._candidateIndex = 0
    task._routeSelectionDone = true
    task.status = 'downloading'
    task._diagnostics = { stage: 'multi', sourceIndex: 0, retries: 0 }
    const switched = manager._switchCandidate(task, 'STEWARD_HTTP_TRANSIENT')
    assert.equal(switched, true)
    assert.equal(task._candidateIndex, 1)
    assert.equal(task.received, 0)
    assert.equal(task._parkedLanes.length, 1)
    assert.equal(task._parkedLanes[0].received, 600)
    assert.deepEqual(await fsp.readFile(oldPath), oldBytes)
    assert.notEqual(task._partPath, oldPath)
    const notice = task._diagnostics.crossSourceRestart
    assert.ok(notice, '换线应产生可见通知数据')
    assert.equal(notice.fromHost, new URL(fromUrl).host)
    assert.equal(notice.toHost, new URL(toUrl).host)
    assert.equal(notice.fromBytes, 600)
    assert.equal(notice.fromPct, 60)
    assert.equal(notice.preservedBytes, 600)
    assert.equal(notice.highProgress, true)
    assert.equal(notice.reason, 'cross_source_without_strong_digest_lane_isolated')
    assert.equal(task._diagnostics.resumeResetReason, 'cross_source_without_caller_sha256_lane_isolated')

    const strong = manager.createTask(official, { name: 'strong.zip', connections: 4, sha256: 'a'.repeat(64) })
    manager._reservePath(strong, 'strong.zip')
    strong._partPath = manager._lanePartPath(strong, fromUrl)
    await fsp.writeFile(strong._partPath, oldBytes)
    const strongPath = strong._partPath
    strong._partIdentity = fileIdentity(strongPath)
    strong.received = 600
    strong.size = 1000
    strong._etag = '"same"'
    strong._routeCandidates = [fromUrl, toUrl]
    strong._primaryRouteUrl = fromUrl
    strong._alternates = [toUrl]
    strong._candidateIndex = 0
    strong._routeSelectionDone = true
    strong.status = 'downloading'
    strong._diagnostics = { stage: 'multi', sourceIndex: 0, retries: 0 }
    assert.equal(manager._switchCandidate(strong, 'STEWARD_HTTP_TRANSIENT'), true)
    assert.equal(strong._parkedLanes.length, 0)
    assert.equal(strong.received, 600, '有强摘要时应保留进度并允许跨线续传')
    assert.equal(strong._partPath, strongPath)
    assert.equal(strong._diagnostics.crossSourceResume, true)
    assert.equal(strong._diagnostics.crossSourceRestart, undefined)
  } finally { manager.dispose() }
})

test('0.5.4: 快照区分强摘要验证、仅大小校验与待校验，并标记 latest 可变资产', async () => {
  const manager = await makeManager(await tempDir(), { githubAutoSelect: false })
  try {
    const latest = 'https://github.com/example/tool/releases/download/latest/tool.zip'
    const verified = manager.createTask(latest, { name: 'verified.zip' })
    verified.status = 'completed'
    verified._verified = true
    verified._expectedSha256 = 'b'.repeat(64)
    verified._sha256Source = 'github_release_digest'
    verified._completionProof = { integrity: { algorithm: 'sha256', source: 'github_release_digest', verified: true } }
    const vs = manager.snapshot(verified)
    assert.equal(vs.integrityState, 'verified')
    assert.equal(vs.digestSource, 'github_release_digest')
    assert.equal(vs.mutableAsset, true)

    const sizeOnly = manager.createTask('https://example.com/file.bin', { name: 'plain.bin' })
    sizeOnly.status = 'completed'
    sizeOnly._sizeVerified = true
    const ss = manager.snapshot(sizeOnly)
    assert.equal(ss.integrityState, 'size_only')
    assert.equal(ss.digestSource, '')
    assert.equal(ss.mutableAsset, false)

    const pinned = manager.createTask('https://example.com/pinned.bin', { name: 'pinned.bin', sha256: 'c'.repeat(64) })
    pinned._sizeVerified = false
    pinned.status = 'completed'
    const ps = manager.snapshot(pinned)
    assert.equal(ps.integrityState, 'unverified')
    assert.equal(ps.digestSource, 'caller_sha256')

    const pending = manager.createTask(latest, { name: 'pending.zip', sha256: 'd'.repeat(64) })
    const ds = manager.snapshot(pending)
    assert.equal(ds.integrityState, 'pending')
    assert.equal(ds.mutableAsset, true)
  } finally { manager.dispose() }
})

test('0.5.4: 探针失败轮换出的同线路封存分片在重启后仍可恢复与续传', async () => {
  const root = await tempDir()
  const options = { maxParkedLanes: 2, maxRetries: 0 }
  const routeUrl = 'https://example.com/big.zip'
  const bytes = crypto.randomBytes(4096)
  let manager = await makeManager(root, options)
  let restarted = null
  try {
    const task = manager.createTask(routeUrl, { name: 'big.zip', connections: 1 })
    manager._reservePath(task, 'big.zip')
    const rotated = `${task._finalPath}.steward.t${'a'.repeat(24)}.part`
    await fsp.writeFile(rotated, bytes)
    const identity = { dev: 0, ino: 0, size: bytes.length }
    task._partPath = rotated
    task._partToken = path.basename(rotated).slice(path.basename(rotated).length - 29, -5)
    task._partIdentity = identity
    task.received = bytes.length
    task.size = bytes.length * 4
    task._etag = '"v1"'
    task._routeCandidates = [routeUrl]
    task._primaryRouteUrl = routeUrl
    task._alternates = []
    task._routeSelectionDone = true
    task.status = 'downloading'
    task._parkedLanes = [{
      routeKey: manager._routeKey(routeUrl), host: new URL(routeUrl).host, routeUrl, partPath: rotated,
      identity, received: bytes.length, size: task.size, etag: '"v1"', lastModified: '', sizeVerified: true,
      parkedAt: new Date().toISOString(),
    }]
    task._diagnostics.resumeResetPreservedBytes = bytes.length
    task._diagnostics.resumeResetPreservedLaneCount = 1
    task._diagnostics.routeParkedLanes = 1
    const id = task.id
    await manager.dispose()
    manager = null

    restarted = await makeManager(root, options)
    const restored = restarted.tasks.get(id)
    assert.ok(restored, '重启后应恢复暂停任务')
    assert.equal((restored._parkedLanes || []).length, 1, '轮换出的同线路封存分片不能在重启时被丢弃')
    assert.equal(restored._parkedLanes[0].partPath, rotated)
    assert.equal(restored._parkedLanes[0].routeUrl, routeUrl, '同源封存线路的 URL 应保留，便于优先恢复高进度线路')
    assert.ok(restarted.reserved.has(restarted._pathKey(task._finalPath)), '重启后必须继续预留最终文件路径')
    assert.ok(fs.existsSync(rotated), '封存分片文件本身不得被清理')
  } finally {
    if (manager) await manager.dispose()
    if (restarted) await restarted.dispose()
  }
})

test('0.5.4: sizeVerified 与恢复跳选线标志持久化，重启后完整性判定不回退', async () => {
  const root = await tempDir()
  let manager = await makeManager(root, { maxRetries: 0 })
  let restarted = null
  try {
    const done = manager.createTask('https://example.com/plain.bin', { name: 'plain.bin' })
    manager._reservePath(done, 'plain.bin')
    done.status = 'completed'
    done.size = 12
    done.received = 12
    done._verified = false
    done._sizeVerified = true
    done.finishedAt = new Date().toISOString()
    const doneId = done.id
    assert.equal(manager.snapshot(done).integrityState, 'size_only')

    const resumed = manager.createTask('https://example.com/big.bin', { name: 'big.bin' })
    resumed.status = 'cancelled'
    resumed._routeSelectionSkippedForResume = true
    resumed.finishedAt = new Date().toISOString()
    const resumedId = resumed.id
    assert.equal(manager.snapshot(resumed).diagnostics.routeSelectionSkippedForResume, true)

    await manager.dispose()
    manager = null
    restarted = await makeManager(root, { maxRetries: 0 })
    const doneSnap = restarted.snapshot(restarted.tasks.get(doneId))
    assert.equal(doneSnap.sizeVerified, true, '重启后必须保留已做大小校验的标记')
    assert.equal(doneSnap.integrityState, 'size_only', '重启后不能从 size_only 退化成 unverified')
    const resumedSnap = restarted.snapshot(restarted.tasks.get(resumedId))
    assert.equal(resumedSnap.diagnostics.routeSelectionSkippedForResume, true, '取消/重启后仍应保留最后一次恢复是否跳过选线')
  } finally {
    if (manager) await manager.dispose()
    if (restarted) await restarted.dispose()
  }
})

test('0.5.4: DSH 文本摘要显示 sizeVerified 与恢复跳选线，无长度无摘要任务明确标注原因', () => {
  const noLength = {
    id: 'steward-test-unverified', status: 'completed', received: 1216800, size: 1216800,
    verified: false, sizeVerified: false, integrityState: 'unverified', digestSource: '', mutableAsset: true,
    diagnostics: { routeHost: 'codeload.github.com', routeSelectionSkippedForResume: false },
  }
  const line = pluginTesting.taskStatusLine(noLength)
  assert.match(line, /源未提供长度与摘要，未校验完整性/)
  assert.match(line, /latest 可变资产/)
  const text = pluginTesting.taskDiagnosticsText(noLength)
  assert.match(text, /integrityState=unverified/)
  assert.match(text, /sizeVerified=false/)
  assert.match(text, /源未提供长度与摘要，未校验完整性/)
  assert.match(text, /routeSelectionSkippedForResume=false/)

  const resumed = {
    id: 'steward-test-resumed', status: 'cancelled', received: 100, size: 200,
    verified: false, sizeVerified: false, integrityState: 'unverified', digestSource: '',
    diagnostics: { routeSelectionSkippedForResume: true },
  }
  assert.match(pluginTesting.taskDiagnosticsText(resumed), /routeSelectionSkippedForResume=true/)
  assert.match(pluginTesting.taskDiagnosticsText(resumed), /已跳过全线路重采样/)
})

test('0.5.4: 尾段对冲获胜的内部让出不记入源健康失败', async () => {
  const server = await startServer(() => { /* hold the request open until destroyed */ })
  const manager = await makeManager(await tempDir())
  try {
    const url = server.url + '/slow.bin'
    const task = manager.createTask(url, { name: 'slow.bin' })
    task._runGen = task._generation
    const pending = manager._requestWithRedirects(task, url, {}, 5, task._generation)
    for (let i = 0; i < 100 && (!task._reqs || task._reqs.size === 0); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(task._reqs && task._reqs.size > 0, '请求应已建立并挂起')
    const req = Array.from(task._reqs)[0]
    req.destroy(Object.assign(new Error('尾段对冲已抢先完成，原连接让出分片'), { code: 'STEWARD_HEDGE_WON' }))
    await assert.rejects(pending)
    const health = task._sourceHealth[new URL(url).host]
    assert.ok(!health || Number(health.failures) === 0, '内部对冲让出不应计入线路失败: ' + JSON.stringify(health))
  } finally {
    await manager.dispose()
    await server.close()
  }
})
