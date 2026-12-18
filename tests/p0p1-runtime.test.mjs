import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager, DEFAULT_GITHUB_MIRROR_PREFIXES, normalizeGithubMirrorPrefixes, buildGitHubMirrorPlan } from '../lib/downloader.js'
import { validateSettingsPatch, updateSettings } from '../lib/settings.js'
import { createTasksTool, createDownloadTool } from '../index.js'

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-net-')); tempDirs.push(dir); return dir }
async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server)
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}
async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({ defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 4, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 1, multiConnectionMinSize: 64 * 1024, minSegmentSize: 64 * 1024, requestTimeoutMs: 3000, ...extra })
}
function rangeResponse(req, res, buf) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
  if (!m) { res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', etag: '"g1"' }); res.end(buf); return }
  const start = Number(m[1]); const end = m[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, Number(m[2]))
  res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'accept-ranges': 'bytes', etag: '"g1"' })
  res.end(buf.subarray(start, end + 1))
}

test('github plan: ordered, normalized, release-only and preserves official last resort', () => {
  assert.deepEqual(DEFAULT_GITHUB_MIRROR_PREFIXES, ['https://gh-proxy.org/', 'https://gh-proxy.com/', 'https://cdn.gh-proxy.org/', 'https://edgeone.gh-proxy.org/', 'https://hk.gh-proxy.org/'])
  assert.deepEqual(normalizeGithubMirrorPrefixes(['https://Mirror.example/base', 'https://mirror.example/base/', 'off', 'ftp://ignored', 'https://user:pass@ignored.example/']), ['https://mirror.example/base/'])
  const original = 'https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip'
  assert.deepEqual(buildGitHubMirrorPlan(original, ['https://m1.example/', 'https://m2.example/base']), [
    'https://m1.example/' + original, 'https://m2.example/base/' + original, original,
  ])
  assert.deepEqual(buildGitHubMirrorPlan('https://github.com/owner/repo/archive/refs/heads/main.zip', ['https://m1.example/']), [])
  assert.deepEqual(buildGitHubMirrorPlan(original, ''), [original])
})

test('github transport: digest is independent of mirror route and diagnostics report real transport', async () => {
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 111)
  const original = 'https://github.com/example/project/releases/download/v1/model.bin'
  const seen = []
  const srv = await startServer((req, res) => { seen.push(req.url); rangeResponse(req, res, payload) })
  const root = await tempDir()
  const manager = await makeManager(root, { githubMirrors: [srv.url + '/'] })
  let metadataCalls = 0
  // Offline proof of the production metadata contract: digest/source are supplied independently of mirror transport.
  manager._resolveGitHubAsset = async (task) => {
    metadataCalls += 1; task._githubMetadataChecked = true
    task._expectedSha256 = sha(payload); task._sha256Source = 'github_release_digest'
  }
  try {
    const task = manager.submit(original, { name: 'model.bin', clientRequestId: 'mirror-contract' })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true); assert.equal(metadataCalls, 1)
    assert.equal(final.candidateCount, 2); assert.equal(final.candidateIndex, 0)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(seen.length >= 3, true); assert.equal(seen.every((url) => url === '/' + original), true)
    assert.equal(final.diagnostics.sha256Source, 'github_release_digest')
    assert.equal(final.diagnostics.transportMode, 'multi_connection')
    assert.equal(final.diagnostics.rangeSupported, true)
    assert.equal(final.diagnostics.rangeProbeStatus, 206)
    assert.equal(final.diagnostics.routeHost, new URL(srv.url).host)
    assert.equal(final.diagnostics.autoSpeedUpEnabled, false)
    assert.equal(final.diagnostics.autoSpeedUpActive, false)
  } finally { manager.dispose(); await srv.close() }
})

test('github route: auto selection skips an unavailable first mirror and reports the evidence', async () => {
  const payload = crypto.randomBytes(1024 * 1024 + 37)
  const original = 'https://github.com/example/project/releases/download/v1/fallback.bin'
  const unavailable = await startServer((_req, res) => res.end())
  const unavailableUrl = unavailable.url
  await unavailable.close()
  const seen = []
  const good = await startServer((req, res) => { seen.push(req.url); rangeResponse(req, res, payload) })
  const root = await tempDir()
  const manager = await makeManager(root, { githubMirrors: [unavailableUrl + '/', good.url + '/'] })
  manager._resolveGitHubAsset = async (task) => {
    task._githubMetadataChecked = true; task._expectedSha256 = sha(payload); task._sha256Source = 'github_release_digest'
  }
  try {
    const task = manager.submit(original, { name: 'fallback.bin', clientRequestId: 'mirror-failover' })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    // Auto route selection promotes the fastest sampled route into the primary slot (index 0)
    // and keeps the remaining routes as fallbacks; the rejected first mirror is still reported.
    assert.equal(final.candidateCount, 3); assert.equal(final.candidateIndex, 0)
    assert.equal(final.diagnostics.routeSelection.state, 'selected')
    assert.equal(final.diagnostics.routeSelection.candidates[0].ok, false)
    assert.match(final.diagnostics.routeSelection.candidates[0].errorCode, /ECONNREFUSED|EADDRNOTAVAIL|ENOTFOUND|ETIMEDOUT/)
    assert.equal(final.diagnostics.routeSelection.candidates[1].ok, true)
    assert.equal(final.diagnostics.routeHost, new URL(good.url).host)
    assert.equal(final.diagnostics.transportMode, 'multi_connection')
    assert.equal(final.diagnostics.rangeProbeStatus, 206)
    assert.equal(final.sourceHealth[new URL(good.url).host].failures, 0)
    assert.equal(final.sourceHealth[new URL(good.url).host].successes >= 1, true)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.equal(seen.every((url) => url === '/' + original), true)
  } finally { manager.dispose(); await good.close() }
})

test('single-stream diagnosis: a 200-only CDN never advertises configured multi-connection acceleration', async () => {
  const payload = crypto.randomBytes(240 * 1024)
  const srv = await startServer((req, res) => { res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'none' }); res.end(payload) })
  const root = await tempDir(); const manager = await makeManager(root, { connections: 16, autoSpeedUp: true })
  try {
    const task = manager.submit(srv.url + '/single.bin', { name: 'single.bin', sha256: sha(payload) })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.received, payload.length); assert.equal(final.verified, true)
    assert.equal(final.connections, 16)
    assert.ok(final.diagnostics.peakConnections <= 1)
    assert.equal(final.diagnostics.transportMode, 'single_connection')
    assert.equal(final.diagnostics.effectiveConnections, 0)
    assert.equal(final.diagnostics.rangeProbeStatus, 200)
    assert.equal(final.diagnostics.rangeSupported, false)
    assert.equal(final.diagnostics.fallbackSingle, true)
    assert.equal(final.diagnostics.accelerationState, 'disabled')
    assert.equal(final.diagnostics.autoSpeedUpActive, false)
    assert.equal(final.diagnostics.accelerated, false)
    assert.equal(final.diagnostics.speedUps, 0)
    assert.equal(final.diagnostics.speedUpStoppedReason, 'range_not_honored_by_source')
  } finally { manager.dispose(); await srv.close() }
})

test('acceleration receipts: a split attempt under test is not reported as active or proven', async () => {
  const root = await tempDir(); const manager = await makeManager(root)
  const task = { _connections: 8, _autoSpeedUp: true, _activeConnections: 5, _diagnostics: { stage: 'multi', speedUps: 2, verifiedSpeedUps: 0, accelerationState: 'testing', peakConnections: 5, routeHost: 'cdn.test' }, status: 'downloading', received: 1000, startedAt: new Date(Date.now() - 10000).toISOString() }
  try {
    let d = manager._diagnosticsSnapshot(task)
    assert.equal(d.autoSpeedUpEnabled, true); assert.equal(d.autoSpeedUpActive, false); assert.equal(d.accelerated, false); assert.equal(d.effectiveConnections, 5); assert.equal(d.transportMode, 'multi_connection')
    task._diagnostics.accelerationState = 'accepted'; task._diagnostics.verifiedSpeedUps = 1
    d = manager._diagnosticsSnapshot(task)
    assert.equal(d.autoSpeedUpActive, true); assert.equal(d.accelerated, true)
    task._diagnostics.accelerationState = 'stopped'; task._diagnostics.speedUpStoppedReason = 'probe_no_positive_net_gain'; task._activeConnections = 0
    d = manager._diagnosticsSnapshot(task)
    assert.equal(d.autoSpeedUpActive, false); assert.equal(d.accelerated, false); assert.equal(d.speedUps, 2)
    task._diagnostics.accelerationState = 'testing'; task.status = 'completed'
    d = manager._diagnosticsSnapshot(task)
    assert.equal(d.accelerationState, 'unconfirmed')
    assert.equal(d.autoSpeedUpActive, false)
    assert.equal(d.accelerated, false)
  } finally { manager.dispose() }
})

test('settings: GitHub mirror prefixes validate, canonicalize and persist without enabling credentials', async () => {
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const next = validateSettingsPatch(manager, { githubMirrors: 'https://mirror.example, https://mirror.example/\nhttps://user:pass@bad.example/\nhttp://second.example/base/' })
    assert.equal(next.githubMirrors, 'https://mirror.example/\nhttp://second.example/base/')
    assert.throws(() => validateSettingsPatch(manager, { githubMirrors: 42 }), /GitHub 加速镜像/)
    const saved = await updateSettings(manager, { githubMirrors: ['https://mirror.example/', 'off'] })
    assert.equal(saved.githubMirrors, 'https://mirror.example/')
    assert.deepEqual(manager.githubMirrors, ['https://mirror.example/'])
    manager.dispose()
    const reloaded = await makeManager(root)
    try {
      const { loadSettings } = await import('../lib/settings.js')
      const snap = loadSettings(reloaded)
      assert.equal(snap.githubMirrors, 'https://mirror.example/')
      assert.deepEqual(reloaded.githubMirrors, ['https://mirror.example/'])
    } finally { reloaded.dispose() }
  } finally { try { manager.dispose() } catch { /* already disposed for reload */ } }
})

test('agent receipts: get exposes actionable diagnostics and successful remove is not reported as no-task', async () => {
  const task = {
    id: 'task-demo', status: 'failed', progress: 12.5, speed: 0, received: 100, size: 1000, connections: 16, activeConnections: 0,
    autoSpeedUp: true, filePath: null, error: 'HTTP 403 Forbidden', errorCode: 'STEWARD_HTTP', errorAction: '尝试可用备用源',
    diagnostics: {
      transportMode: 'single_connection', activeConnections: 0, peakConnections: 1, effectiveConnections: 0, rangeSupported: false, rangeProbeStatus: 200,
      accelerationState: 'disabled', autoSpeedUpActive: false, speedUps: 0, verifiedSpeedUps: 0, fallbackSingle: true, routeHost: 'cdn.example', sourceIndex: 2,
      progressHealth: 'failed', retries: 2, stallRecoveries: 1, sha256Source: 'github_release_digest',
    }, sourceHealth: { 'https://mirror.example': { failures: 1, lastError: 'timeout' } },
  }
  const tasksTool = createTasksTool({ get: () => task })
  const getText = tasksTool.output.render({ action: 'get', taskId: task.id }, { ok: true, task })[0].text
  assert.match(getText, /单流/)
  assert.match(getText, /Range：不支持/)
  assert.match(getText, /HTTP 200/)
  assert.match(getText, /配置连接 16/)
  assert.match(getText, /峰值活跃 1/)
  assert.match(getText, /自动提速：未启用/)
  assert.match(getText, /是否正在生效 否/)
  assert.match(getText, /单连接|单流/)
  assert.match(getText, /重试 2 次/)
  assert.match(getText, /停滞恢复 1 次/)
  assert.match(getText, /源健康/)
  let removedOptions = null
  const remover = createTasksTool({ remove: async (_id, opts) => { removedOptions = opts; return { ok: true, id: _id, fileDeleted: false, partialDeleted: true } } })
  const removed = await remover.execute({ action: 'remove', taskId: task.id })
  assert.equal(removed.ok, true); assert.deepEqual(removedOptions, { deleteFile: false }); assert.equal(removed.removed.partialDeleted, true)
  const removeText = remover.output.render({ action: 'remove', taskId: task.id }, removed)[0].text
  assert.match(removeText, /已成功移除任务 task-demo/)
  assert.match(removeText, /仅移除任务记录，未删除已下载文件/)
  assert.equal(/当前没有任务/.test(removeText), false)
  const submitTool = createDownloadTool({})
  assert.match(submitTool.description, /回退单流/)
  assert.equal(/大文件自动使用多连接/.test(submitTool.description), false)
})
