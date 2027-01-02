import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { listenSafe } from './helpers/safe-listen.mjs'
import { DownloadManager } from '../lib/downloader.js'
import { StewardError } from '../lib/security.js'

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tempDirs = []

async function tempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-resilience-044-'))
  tempDirs.push(dir)
  return dir
}
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })

async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server, '127.0.0.1')
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}

function rangeResponse(req, res, buf, etag = '"v1"') {
  const range = req.headers.range
  if (!range) {
    res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', etag })
    res.end(buf)
    return
  }
  const m = /^bytes=(\d+)-(\d*)$/.exec(range)
  if (!m) { res.writeHead(416); res.end(); return }
  const start = Number(m[1])
  const end = m[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, Number(m[2]))
  res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'accept-ranges': 'bytes', etag })
  res.end(buf.subarray(start, end + 1))
}

async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0,
    multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024,
    requestTimeoutMs: 2500, segmentStallMs: 1200, ...extra,
  })
}

function startTask(manager, task) {
  manager.queue.push(task)
  manager._emit(task, true)
  manager._pump()
}

test('0.4.4: 无分片的失败任务也可手动继续，恢复后正常完成', async () => {
  const payload = crypto.randomBytes(192 * 1024 + 17)
  let healthy = false
  const srv = await startServer((req, res) => {
    if (!healthy) { res.writeHead(503, { 'retry-after': '1' }); res.end('temporarily unavailable'); return }
    rangeResponse(req, res, payload)
  })
  const manager = await makeManager(await tempDir(), { connections: 1, segmentMaxRecoveries: 0, routeRetryBaseDelayMs: 20 })
  try {
    const task = manager.submit(srv.url + '/asset.bin', { name: 'asset.bin' })
    const failed = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(failed.status, 'failed')
    assert.equal(failed.received, 0)
    assert.equal(failed.canResume, true, '失败且没有已写入字节时仍应允许手动重试')
    healthy = true
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { manager.dispose(); await srv.close() }
})

test('0.4.4: 自动线路中解析到本机的官方线路被跳过并记录原因，镜像仍可完成', async () => {
  const payload = crypto.randomBytes(200 * 1024)
  const mirrorA = await startServer((req, res) => rangeResponse(req, res, payload))
  const mirrorB = await startServer((req, res) => rangeResponse(req, res, payload))
  const manager = await makeManager(await tempDir(), {
    connections: 1, githubMirrors: [], githubAutoProbeBytes: 4096, githubAutoProbeTimeoutMs: 1500,
  })
  const originalResolve = manager._resolveSafeTarget.bind(manager)
  manager._resolveSafeTarget = async (urlValue) => {
    const host = new URL(urlValue).hostname.toLowerCase()
    if (host === 'github.com' || host === 'api.github.com') {
      const error = new StewardError('STEWARD_URL_BLOCKED', '本机地址解析被安全策略拦截（测试模拟）')
      error.code = 'STEWARD_URL_BLOCKED'
      throw error
    }
    return originalResolve(urlValue)
  }
  try {
    const original = 'https://github.com/sfumato-ai/tela/releases/download/v0.5.26/tela-windows-x86_64.zip'
    const task = manager.createTask(original, { name: 'tela.zip' })
    task._githubMetadataChecked = true
    task._routeCandidates = [original, mirrorA.url + '/tela.zip', mirrorB.url + '/tela.zip']
    task._primaryRouteUrl = ''
    task._alternates = []
    task._userAlternates = []
    task._routeSelectionDone = false
    startTask(manager, task)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    const probe = final.diagnostics.routeSelection
    assert.equal(probe.candidates.find((r) => r.route === 'official').state, 'skipped_policy')
    assert.equal(probe.selectedRole, 'mirror')
    const report = final.diagnostics.routeReport
    assert.equal(report.state, 'completed')
    const official = report.routes.find((r) => r.role === 'official')
    assert.equal(official.state, 'skipped_policy')
    assert.equal(official.errorCode, 'STEWARD_URL_BLOCKED')
    assert.match(official.routeKey, /^[a-f0-9]{12}$/)
    assert.equal('url' in official, false, '持久化线路台账不暴露完整 URL')
    assert.equal(report.routes.filter((r) => r.role === 'mirror').length, 2)
    assert.ok(report.routes.some((r) => r.state === 'completed'))
  } finally { manager.dispose(); await mirrorA.close(); await mirrorB.close() }
})

test('0.4.4: 所有自动线路都被策略拦截时不再回退到127地址，并保留手动重试', async () => {
  const manager = await makeManager(await tempDir(), { connections: 1, githubMirrors: [] })
  const originalResolve = manager._resolveSafeTarget.bind(manager)
  const blockedHosts = new Set(['github.com', 'api.github.com', 'mirror.invalid'])
  manager._resolveSafeTarget = async (urlValue) => {
    if (blockedHosts.has(new URL(urlValue).hostname.toLowerCase())) {
      const error = new StewardError('STEWARD_URL_BLOCKED', '本机地址解析被安全策略拦截（测试模拟）')
      error.code = 'STEWARD_URL_BLOCKED'
      throw error
    }
    return originalResolve(urlValue)
  }
  try {
    const original = 'https://github.com/sfumato-ai/tela/releases/download/v0.5.26/tela-windows-x86_64.zip'
    const task = manager.createTask(original, { name: 'tela.zip' })
    task._githubMetadataChecked = true
    task._routeCandidates = [original, 'https://mirror.invalid/tela.zip']
    task._primaryRouteUrl = ''
    task._alternates = []
    task._userAlternates = []
    task._routeSelectionDone = false
    startTask(manager, task)
    const final = (await manager.wait(task.id, 8000)).tasks[0]
    assert.equal(final.status, 'failed', JSON.stringify(final))
    assert.equal(final.errorCode, 'STEWARD_ROUTES_EXHAUSTED')
    assert.equal(final.retryable, false)
    assert.equal(final.canResume, true)
    assert.match(final.error, /被安全策略拦截/)
    assert.match(final.errorAction, /未绕过安全校验/)
    assert.equal(final.diagnostics.routeReport.state, 'exhausted')
    assert.equal(final.diagnostics.routeReport.routes.length, 2)
    assert.ok(final.diagnostics.routeReport.routes.every((r) => r.state === 'skipped_policy'))
  } finally { manager.dispose() }
})

test('0.4.4: 自动加速峰值28连接遇到故障后按真实峰值降载，有进展也不重新放开扩速', async () => {
  const manager = await makeManager(await tempDir(), { autoSpeedUp: true, connections: 4, routeRetryBaseDelayMs: 25 })
  try {
    const task = manager.createTask('http://127.0.0.1:9/never-requested.bin', { name: 'never-requested.bin' })
    task._routeCandidates = [task.url, 'http://127.0.0.1:10/alternate.bin']
    task._primaryRouteUrl = task.url
    task.size = 10000
    task.received = 100
    task._diagnostics.attemptPeakConnections = 28

    const first = manager._routeRecoveryDelay(task, { code: 'STEWARD_STALL', message: 'stalled' })
    assert.equal(first, 25)
    assert.equal(task._connections, 16)
    assert.equal(task._diagnostics.connectionsReducedForRecovery, 1)
    assert.equal(task._diagnostics.speedUpStoppedReason, 'route_instability_backoff')
    assert.equal(task._routeInstability, true)

    // 下一轮从降载后的16出发、没有任何净进展：继续减少，而不是盯着旧配置值。
    task._diagnostics.attemptPeakConnections = 16
    assert.equal(manager._routeRecoveryDelay(task, { code: 'STEWARD_EARLY_EOF', message: 'reset' }), 50)
    assert.equal(task._connections, 9)
    assert.equal(task._diagnostics.connectionsReducedForRecovery, 2)

    // 即便之后产生了净进展，本线路的恢复周期内也不重新开启自动扩速。
    task._diagnostics.attemptPeakConnections = 9
    task.received = 2048
    assert.equal(manager._routeRecoveryDelay(task, { code: 'STEWARD_EARLY_EOF', message: 'reset again' }), 25)
    assert.equal(task._routeRecovery.strikes, 1, '有净进展会重置连续无进展计数')
    assert.equal(task._connections, 5)
    assert.equal(task._diagnostics.connectionsReducedForRecovery, 3)
    assert.equal(task._routeInstability, true)
    assert.equal(task._diagnostics.routeRecoveredBytes, 2048)
  } finally { manager.dispose() }
})

test('0.4.4: 同一镜像断流后退避重试并沿用已写入分片，不丢失已有字节', async () => {
  const payload = crypto.randomBytes(768 * 1024)
  const segmentSize = payload.length / 4
  let faulty = true
  let faultResponses = 0
  const healthyStarts = []
  const srv = await startServer((req, res) => {
    const range = String(req.headers.range || '')
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (!m) { rangeResponse(req, res, payload); return }
    const start = Number(m[1])
    const end = Math.min(payload.length - 1, Number(m[2]))
    if (start === 0 && end === 0 && req.headers['if-range'] === undefined) { rangeResponse(req, res, payload); return }
    if (faulty) {
      faultResponses += 1
      if (faultResponses >= 4) faulty = false
      res.writeHead(206, {
        'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`,
        'accept-ranges': 'bytes', etag: '"v1"',
      })
      // Flush a real prefix into each worker, then make the origin drop the connection.
      res.write(payload.subarray(start, start + 4096))
      setTimeout(() => { try { res.destroy() } catch { /* already closed */ } }, 35)
      return
    }
    healthyStarts.push(start)
    rangeResponse(req, res, payload)
  })
  const manager = await makeManager(await tempDir(), {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeRetryBaseDelayMs: 25, routeRetryMaxDelayMs: 50, githubAutoSelect: false,
  })
  try {
    const task = manager.createTask(srv.url + '/resume.bin', { name: 'resume.bin', connections: 4 })
    task._routeCandidates = [task.url, srv.url + '/unused-second-route.bin']
    task._primaryRouteUrl = ''
    task._alternates = [srv.url + '/unused-second-route.bin']
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.diagnostics.routeRetries, 1)
    assert.ok(final.diagnostics.routeBackoffs >= 1)
    assert.ok(final.diagnostics.routeRecoveredBytes > 0, '重试前写入的字节数应被报告为可恢复进度')
    assert.equal(final.diagnostics.lastRouteRetryReason, 'STEWARD_DOWNLOAD_FAILED')
    assert.equal(final.attempts, 2)
    assert.equal(final.diagnostics.routeReport.routes.find((r) => r.role === 'official').attempts, 1)
    assert.ok(healthyStarts.some((start) => start > 0 && start % segmentSize === 4096), `第二轮应从首轮偏移后继续，实际起点=${healthyStarts.join(',')}`)
    assert.equal(faultResponses, 4)
  } finally { manager.dispose(); await srv.close() }
})

test('0.4.4: 连续无进展的重试有明确上限，达到上限后才切换镜像并解释原因', async () => {
  const payload = crypto.randomBytes(256 * 1024)
  const dead = await startServer((req, res) => {
    const range = String(req.headers.range || '')
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (!m) { rangeResponse(req, res, payload); return }
    const start = Number(m[1])
    const end = Math.min(payload.length - 1, Number(m[2]))
    if (start === 0 && end === 0) { rangeResponse(req, res, payload); return }
    // Accept the response headers, then immediately drop the socket without a byte.
    res.writeHead(206, {
      'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`,
      'accept-ranges': 'bytes', etag: '"v1"',
    })
    res.flushHeaders()
    res.destroy()
  })
  const healthy = await startServer((req, res) => rangeResponse(req, res, payload))
  const manager = await makeManager(await tempDir(), {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeMaxNoProgressRetries: 2, routeRetryBaseDelayMs: 20, routeRetryMaxDelayMs: 40, githubAutoSelect: false,
  })
  try {
    const deadUrl = dead.url + '/asset.bin'
    const healthyUrl = healthy.url + '/asset.bin'
    const task = manager.createTask(deadUrl, { name: 'asset.bin', connections: 4 })
    task._routeCandidates = [deadUrl, healthyUrl]
    task._primaryRouteUrl = ''
    task._alternates = [healthyUrl]
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.attempts, 4, '首轮 + 两次同源退避 + 切换后成功')
    assert.equal(final.diagnostics.routeRetries, 2)
    assert.equal(final.diagnostics.routeBackoffs, 2)
    assert.equal(final.diagnostics.lastRouteRetryDelayMs, 40)
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.equal(final.diagnostics.routeRecoveredBytes, 0)
    const report = final.diagnostics.routeReport
    assert.equal(report.state, 'completed')
    const first = report.routes.find((r) => r.role === 'official')
    const second = report.routes.find((r) => r.role === 'mirror')
    assert.equal(first.state, 'exhausted')
    assert.equal(first.strikes, 2)
    assert.equal(first.attempts, 3)
    assert.notEqual(first.errorCode, '')
    assert.equal(second.state, 'completed')
    assert.equal(second.routeKey.length, 12)
    assert.notEqual(first.routeKey, second.routeKey)
  } finally { manager.dispose(); await dead.close(); await healthy.close() }
})

test('0.4.4: 无强摘要换源时旧字节独立封存，新源从零开始，完成后清掉孤片', async () => {
  const payload = crypto.randomBytes(768 * 1024)
  const segmentSize = payload.length / 4
  let partialRequests = 0
  const dead = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
    if (!m) { rangeResponse(req, res, payload); return }
    const start = Number(m[1])
    const end = Math.min(payload.length - 1, Number(m[2]))
    if (start === 0 && end === 0 && req.headers['if-range'] === undefined) { rangeResponse(req, res, payload, '"lane-a"'); return }
    partialRequests += 1
    res.writeHead(206, {
      'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`,
      'accept-ranges': 'bytes', etag: '"lane-a"',
    })
    if (partialRequests <= 4) {
      // Each worker commits a real prefix on the first round, then this origin
      // drops every later connection without sending another byte.
      res.write(payload.subarray(start, start + 4096))
      setTimeout(() => { try { res.destroy() } catch { /* closed */ } }, 30)
    } else {
      res.destroy()
    }
  })
  const healthyStarts = []
  const healthy = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
    if (m && !(Number(m[1]) === 0 && Number(m[2]) === 0)) healthyStarts.push(Number(m[1]))
    rangeResponse(req, res, payload, '"lane-b"')
  })
  const root = await tempDir()
  const manager = await makeManager(root, {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeMaxNoProgressRetries: 2, routeRetryBaseDelayMs: 20, routeRetryMaxDelayMs: 40,
    githubAutoSelect: false, maxParkedLanes: 2,
  })
  try {
    const deadUrl = dead.url + '/asset.bin'
    const healthyUrl = healthy.url + '/asset.bin'
    const task = manager.createTask(deadUrl, { name: 'asset.bin', connections: 4 })
    task._routeCandidates = [deadUrl, healthyUrl]
    task._primaryRouteUrl = ''
    task._alternates = [healthyUrl]
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, false, '没有调用方摘要时不能宣称内容已校验')
    assert.equal(final.diagnostics.resumeResetReason, 'cross_source_without_caller_sha256_lane_isolated', JSON.stringify(final.diagnostics))
    assert.equal(final.diagnostics.sourceSwitches, 1)
    assert.ok(final.diagnostics.routeRecoveredBytes >= 4 * 4096)
    assert.ok(healthyStarts.length > 0)
    assert.ok(healthyStarts.every((start) => start === 0 || start % segmentSize === 0), '新源不得请求旧源的续传偏移：' + healthyStarts.join(','))
    assert.equal((manager.tasks.get(task.id)._parkedLanes || []).length, 0)
    const leftovers = (await fsp.readdir(path.join(root, 'downloads'))).filter((name) => name !== 'asset.bin')
    assert.deepEqual(leftovers, [], '完成后不应留下任何线路的孤片')
    const report = final.diagnostics.routeReport
    assert.equal(report.state, 'completed')
    assert.equal(report.routes.find((r) => r.role === 'official').state, 'exhausted')
    assert.ok(report.routes.find((r) => r.role === 'official').bytesReceived >= 4 * 4096)
    assert.equal(report.routes.find((r) => r.role === 'mirror').state, 'completed')
  } finally { manager.dispose(); await dead.close(); await healthy.close() }
})

test('0.4.4: 有强摘要时坏前缀不得发布，鉴权失败清片后手动重试仍可完成', async () => {
  const payload = crypto.randomBytes(512 * 1024)
  const wrong = Buffer.alloc(payload.length, 0x5a)
  let badAlive = true
  let badPartialRequests = 0
  const bad = await startServer((req, res) => {
    if (!badAlive) { res.destroy(); return }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) { rangeResponse(req, res, wrong, '"bad"'); return }
    const start = Number(m[1]); const end = m[2] === '' ? wrong.length - 1 : Math.min(wrong.length - 1, Number(m[2]))
    if (start === 0 && end === 0 && req.headers['if-range'] === undefined) { rangeResponse(req, res, wrong, '"bad"'); return }
    badPartialRequests += 1
    if (badPartialRequests > 4) { res.destroy(); return }
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${wrong.length}`, 'accept-ranges': 'bytes', etag: '"bad"' })
    res.write(wrong.subarray(start, start + Math.min(4096, end - start + 1)), () => setTimeout(() => res.destroy(), 25))
  })
  const healthyStarts = []
  const good = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (m && !(Number(m[1]) === 0 && Number(m[2]) === 0)) healthyStarts.push(Number(m[1]))
    rangeResponse(req, res, payload, '"good"')
  })
  const manager = await makeManager(await tempDir(), {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeMaxNoProgressRetries: 2, routeMaxRounds: 4, routeRetryBaseDelayMs: 20, routeRetryMaxDelayMs: 40, githubAutoSelect: false,
  })
  try {
    const badUrl = bad.url + '/asset.bin'
    const goodUrl = good.url + '/asset.bin'
    const task = manager.createTask(badUrl, { name: 'asset.bin', connections: 4, sha256: sha(payload) })
    task._routeCandidates = [badUrl, goodUrl]
    task._primaryRouteUrl = ''
    task._alternates = [goodUrl]
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const failed = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    assert.equal(failed.verified, false)
    assert.match(failed.error, /SHA-256 校验失败/)
    assert.equal(failed.diagnostics.crossSourceResume, true, '强摘要允许换源续传剩余字节')
    assert.equal((manager.tasks.get(task.id)._parkedLanes || []).length, 0)
    assert.ok(healthyStarts.some((start) => start % (64 * 1024) !== 0), '故障源已写入的前缀应被后续源复用，再由摘要否决')
    const leftovers = (await fsp.readdir(path.join(task.folder))).filter((name) => name.startsWith('asset.bin'))
    assert.deepEqual(leftovers, [], '摘要不匹配后不能继续保留可能损坏的文件供重试')
    assert.equal(failed.canResume, true)
    badAlive = false
    healthyStarts.length = 0
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(healthyStarts.every((start) => start === 0 || start % (64 * 1024) === 0), '失败重试必须从干净分片边界重新下载：' + healthyStarts.join(','))
  } finally { manager.dispose(); await bad.close(); await good.close() }
})

test('0.4.4: 手动重试先沿原线路续传；原线路真的不可用才换线、封存旧进度并通知', async () => {
  const payload = crypto.randomBytes(768 * 1024)
  let deadAlive = true
  let deadPartialRequests = 0
  let deadRequestsAfterResume = 0
  const dead = await startServer((req, res) => {
    if (!deadAlive) { deadRequestsAfterResume += 1; res.destroy(); return }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) { rangeResponse(req, res, payload, '"dead"'); return }
    const start = Number(m[1]); const end = m[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(m[2]))
    if (start === 0 && end === 0 && req.headers['if-range'] === undefined) { rangeResponse(req, res, payload, '"dead"'); return }
    deadPartialRequests += 1
    if (deadPartialRequests > 4) { res.destroy(); return }
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"dead"' })
    res.write(payload.subarray(start, start + Math.min(4096, end - start + 1)), () => setTimeout(() => res.destroy(), 25))
  })
  let healthyUp = false
  const healthyStarts = []
  const healthy = await startServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (m && !(Number(m[1]) === 0 && Number(m[2]) === 0)) healthyStarts.push(Number(m[1]))
    if (!healthyUp) { res.writeHead(503, { 'retry-after': '1' }); res.end('not yet'); return }
    rangeResponse(req, res, payload, '"healthy"')
  })
  const manager = await makeManager(await tempDir(), {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeMaxNoProgressRetries: 2, routeMaxRounds: 4, routeRetryBaseDelayMs: 20, routeRetryMaxDelayMs: 40,
    githubAutoSelect: true, githubAutoProbeBytes: 4096, githubAutoProbeTimeoutMs: 1500,
  })
  try {
    const deadUrl = dead.url + '/asset.bin'
    const healthyUrl = healthy.url + '/asset.bin'
    const task = manager.createTask(deadUrl, { name: 'asset.bin', connections: 4 })
    task._routeCandidates = [deadUrl, healthyUrl]
    task._primaryRouteUrl = ''
    task._alternates = [healthyUrl]
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const failed = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    assert.equal(failed.errorCode, 'STEWARD_ROUTES_EXHAUSTED')
    assert.ok(failed.received === 0)
    const raw = manager.tasks.get(task.id)
    const parked = raw._parkedLanes || []
    assert.equal(parked.length, 1)
    assert.ok(parked[0].received >= 4 * 4096)
    assert.equal(parked[0].etag, '"dead"')
    assert.equal(failed.canResume, true)
    const parkedBytes = parked[0].received
    deadAlive = false
    healthyUp = true
    healthyStarts.length = 0
    manager.resume(task.id)
    const resumed = await manager.wait(task.id, 15000)
    const final = resumed.tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.verified, false)
    assert.equal(final.diagnostics.routeRound, 1)
    assert.equal(final.diagnostics.routeSelectionSkippedForResume, true, '有可续传进度时不应先全线路测速')
    assert.ok(deadRequestsAfterResume > 0, '手动继续应先直接复验原线路')
    assert.equal(final.diagnostics.resumeResetReason, 'cross_source_without_caller_sha256_lane_isolated')
    assert.ok(final.diagnostics.crossSourceRestart, '自动换线应记录可见通知')
    assert.equal(final.diagnostics.crossSourceRestart.fromHost, new URL(deadUrl).host)
    assert.equal(final.diagnostics.crossSourceRestart.toHost, new URL(healthyUrl).host)
    assert.ok(final.diagnostics.crossSourceRestart.preservedBytes >= parkedBytes)
    assert.equal(final.diagnostics.crossSourceRestart.reason, 'cross_source_without_strong_digest_lane_isolated')
    assert.ok(healthyStarts.length > 0)
    assert.ok(healthyStarts.every((start) => start === 0 || start % (64 * 1024) === 0), '新线路不得续写旧来源的字节：' + healthyStarts.join(','))
    assert.equal((manager.tasks.get(task.id)._parkedLanes || []).length, 0)
    const leftovers = (await fsp.readdir(task.folder)).filter((name) => name !== 'asset.bin')
    assert.deepEqual(leftovers, [], '完成后应清理被封存的其他线路孤片')
  } finally { manager.dispose(); await dead.close(); await healthy.close() }
})

test('0.4.4: 重启后保留封存线路的归属，新任务不复用同名路径，旧任务仍可继续', async () => {
  const payload = crypto.randomBytes(384 * 1024)
  let deadAlive = true
  let deadPartialRequests = 0
  const dead = await startServer((req, res) => {
    if (!deadAlive) { res.destroy(); return }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) { rangeResponse(req, res, payload, '"dead-restart"'); return }
    const start = Number(m[1]); const end = m[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(m[2]))
    if (start === 0 && end === 0 && req.headers['if-range'] === undefined) { rangeResponse(req, res, payload, '"dead-restart"'); return }
    deadPartialRequests += 1
    if (deadPartialRequests > 4) { res.destroy(); return }
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${payload.length}`, 'accept-ranges': 'bytes', etag: '"dead-restart"' })
    res.write(payload.subarray(start, start + Math.min(4096, end - start + 1)), () => setTimeout(() => res.destroy(), 25))
  })
  let healthyUp = false
  const healthy = await startServer((req, res) => {
    if (!healthyUp) { res.writeHead(503, { 'retry-after': '1' }); res.end('not yet'); return }
    rangeResponse(req, res, payload, '"healthy-restart"')
  })
  const root = await tempDir()
  const options = {
    connections: 4, autoSpeedUp: false, maxRetries: 0, segmentMaxRecoveries: 0,
    routeMaxNoProgressRetries: 2, routeMaxRounds: 4, routeRetryBaseDelayMs: 20, routeRetryMaxDelayMs: 40,
    githubAutoSelect: true, githubAutoProbeBytes: 4096, githubAutoProbeTimeoutMs: 1500, maxParkedLanes: 2,
  }
  let manager = await makeManager(root, options)
  let restarted = null
  try {
    const deadUrl = dead.url + '/asset.bin'
    const healthyUrl = healthy.url + '/asset.bin'
    const task = manager.createTask(deadUrl, { name: 'asset.bin', connections: 4 })
    task._routeCandidates = [deadUrl, healthyUrl]
    task._primaryRouteUrl = ''
    task._alternates = [healthyUrl]
    task._userAlternates = []
    task._routeSelectionDone = true
    startTask(manager, task)
    const failed = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(failed.status, 'failed', JSON.stringify(failed))
    const raw = manager.tasks.get(task.id)
    const parkedBefore = raw._parkedLanes || []
    assert.equal(parkedBefore.length, 1)
    assert.match(parkedBefore[0].routeKey, /^[a-f0-9]{12}$/)
    assert.ok(parkedBefore[0].received >= 4 * 4096)
    const finalPath = failed.filePath
    await manager.dispose()
    manager = null

    restarted = await makeManager(root, options)
    const restored = restarted.tasks.get(task.id)
    assert.ok(restored, '重启后应恢复失败任务')
    assert.equal(restored.status, 'failed')
    const parkedAfter = restored._parkedLanes || []
    assert.equal(parkedAfter.length, 1)
    assert.equal(parkedAfter[0].routeKey, parkedBefore[0].routeKey, '带查询参数的线路标识不能因持久化脱敏而改变')
    assert.equal(parkedAfter[0].partPath, parkedBefore[0].partPath)
    assert.ok(restarted.reserved.has(restarted._pathKey(finalPath)), '仍持有可恢复封存文件的任务必须恢复 finalPath 预留')

    const newcomer = restarted.createTask(deadUrl, { name: 'asset.bin' })
    restarted._reservePath(newcomer, 'asset.bin')
    assert.notEqual(path.resolve(newcomer._finalPath), path.resolve(finalPath), '新任务不得占用旧任务仍可恢复的文件名')
    assert.equal(path.basename(newcomer._finalPath), 'asset (1).bin')

    deadAlive = false
    healthyUp = true
    restarted.resume(task.id)
    const final = (await restarted.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(final.diagnostics.routeRound, 1)
    assert.equal((restarted.tasks.get(task.id)._parkedLanes || []).length, 0)
    const leftovers = (await fsp.readdir(task.folder)).filter((name) => !['asset.bin', 'asset (1).bin'].includes(name))
    assert.deepEqual(leftovers, [], '重启并完成后不应留下旧任务的线路孤片')
  } finally {
    if (manager) await manager.dispose()
    if (restarted) await restarted.dispose()
    await dead.close(); await healthy.close()
  }
})
