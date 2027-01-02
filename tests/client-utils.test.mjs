import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { validateSettingsPatch } from '../lib/settings.js'

let definition
globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
await import('../client.js')
const fakeReact = { createElement() {}, useState(value) { return [value, () => {}] }, useEffect() {}, useCallback(fn) { return fn }, useRef(value) { return { current: value } } }
const plugin = definition.factory((name) => name === 'react' ? fakeReact : {})
const { chooseDirectory, mergePickedDirectory, settingsDraft, buildTaskDiagnostics, filterTasks, validateSettingsDraft, fieldForSettingsError, sameDraft, headlineTasks, taskTransferMetrics, overallDownloadPercent } = plugin.__testing

test('folder picker: native desktop chooser wins, workspace chooser is the browser fallback', async () => {
  let workspaceCalled = 0
  globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => 'F:\\Chosen Models' }
  const selected = await chooseDirectory({ get(name) { if (name === 'uiWorkspace') { workspaceCalled++; return { pickDirectory: async () => 'G:\\Wrong' } } } })
  assert.equal(selected, 'F:\\Chosen Models')
  assert.equal(workspaceCalled, 0)

  delete globalThis.__DSH_DIRECTORY_PICKER__
  const fromWorkspace = await chooseDirectory({ get(name) { return name === 'uiWorkspace' ? { pickDirectory: async () => 'G:\\Workspace Models' } : undefined } })
  assert.equal(fromWorkspace, 'G:\\Workspace Models')
  await assert.rejects(chooseDirectory(null), /当前环境无法打开系统文件夹选择器/)
  await assert.rejects(chooseDirectory({ get() { throw new Error('not injected') } }), /请直接输入绝对路径/)
})

test('folder picker: selected default directory is added to allowed roots once without mutating the draft', () => {
  const draft = { defaultDir: 'C:\\Downloads', allowedRoots: 'C:\\Downloads\r\nD:\\Archive', hfMirror: 'https://hf-mirror.com' }
  const first = mergePickedDirectory(draft, 'E:\\Models\\New\\')
  assert.notEqual(first, draft)
  assert.equal(draft.defaultDir, 'C:\\Downloads'); assert.equal(draft.allowedRoots, 'C:\\Downloads\r\nD:\\Archive')
  assert.equal(first.defaultDir, 'E:\\Models\\New\\'); assert.equal(first.hfMirror, draft.hfMirror)
  assert.deepEqual(first.allowedRoots.split('\n'), ['C:\\Downloads', 'D:\\Archive', 'E:\\Models\\New\\'])
  const again = mergePickedDirectory(first, 'e:\\models\\new')
  assert.equal(again.allowedRoots, first.allowedRoots)
  const empty = mergePickedDirectory(first, '   ')
  assert.equal(empty.defaultDir, first.defaultDir); assert.equal(empty.allowedRoots, first.allowedRoots)
})

test('folder picker: picked directory survives real settings validation and grants submission access', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-picker-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const oldDir = path.join(root, 'downloads'); const picked = path.join(root, 'models', 'new')
  await fsp.mkdir(oldDir); await fsp.mkdir(picked, { recursive: true })
  const oldKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value
  const manager = { defaultDir: oldDir, allowedRoots: [oldDir], _pathKey: oldKey }
  const draft = settingsDraft({ defaultDir: oldDir, allowedRoots: [oldDir] })
  const merged = mergePickedDirectory(draft, picked)
  const patch = { defaultDir: merged.defaultDir, allowedRoots: merged.allowedRoots.split(/\r?\n/).filter(Boolean) }
  const next = validateSettingsPatch(manager, patch)
  const realOld = oldKey(await fsp.realpath(oldDir)); const realPicked = oldKey(await fsp.realpath(picked))
  assert.equal(oldKey(next.defaultDir), realPicked)
  assert.equal(next.allowedRoots.length, 2)
  assert.ok(next.allowedRoots.some((r) => oldKey(r) === realOld))
  assert.ok(next.allowedRoots.some((r) => oldKey(r) === realPicked))
})

test('task center 2.0: search covers file/status/origin and status filters compose', () => {
  const tasks = [
    { id: 'a', fileName: 'model-q4.gguf', status: 'downloading', origin: { label: '对话工具 steward_download' } },
    { id: 'b', fileName: 'setup.exe', status: 'completed', origin: { label: 'DSH 插件管理器' } },
    { id: 'c', fileName: 'broken.zip', status: 'failed', origin: { label: '设置页 / 手动粘贴' } },
  ]
  assert.deepEqual(filterTasks(tasks, '', 'all').map((t) => t.id), ['a', 'b', 'c'])
  assert.deepEqual(filterTasks(tasks, 'gguf', 'all').map((t) => t.id), ['a'])
  assert.deepEqual(filterTasks(tasks, '插件管理器', 'all').map((t) => t.id), ['b'])
  assert.deepEqual(filterTasks(tasks, '失败', 'all').map((t) => t.id), ['c'])
  assert.deepEqual(filterTasks(tasks, '', 'failed').map((t) => t.id), ['c'])
  assert.deepEqual(filterTasks(tasks, '', 'completed').map((t) => t.id), ['b'])
  assert.deepEqual(filterTasks(tasks, 'setup', 'failed'), [])
})

test('task center 2.0: copied diagnostics is useful, versioned and redacts signed tokens/paths', () => {
  const text = buildTaskDiagnostics({
    id: 'steward-test', fileName: 'model.gguf', status: 'downloading', received: 1024, size: 2048, filePath: 'C:\\Users\\Private\\model.gguf', url: 'https://huggingface.co/a/b/resolve/main/model.gguf?token=secret',
    origin: { kind: 'tool', label: '对话工具 steward_download' },
    error: 'GET https://cdn.example/x?signature=SECRET&expires=1 failed',
    diagnostics: { transportMode: 'multi_connection', activeConnections: 16, peakConnections: 36, tailHedges: 2, tailHedgeWins: 1, signedUrlRefreshes: 3, speedUps: 4, autoSpeedUpActive: true, unexpectedSecret: 'do-not-export' },
  })
  const parsed = JSON.parse(text)
  assert.equal(parsed.schema, 'dsh-dl-steward-task-diagnostics/v1')
  assert.equal(parsed.diagnostics.peakConnections, 36)
  assert.equal(parsed.diagnostics.signedUrlRefreshes, 3)
  assert.equal(parsed.diagnostics.unexpectedSecret, undefined)
  assert.ok(!text.includes('Private'))
  assert.ok(!text.includes('SECRET'))
  assert.ok(!text.includes('do-not-export'))
  assert.match(text, /<redacted>/)
  assert.ok(!text.includes('Private'))
})

test('0.5.4: 线路健康、换线和完整性详情不再渲染到任务界面，复制诊断仍保留字段并脱敏', () => {
  const raw = buildTaskDiagnostics({
    id: 'task-054', fileName: 'tool.zip', status: 'completed', received: 200, size: 200, verified: false, sizeVerified: false,
    integrityState: 'unverified', digestSource: '', mutableAsset: true,
    parkedLaneCount: 1, bestParkedReceived: 180, bestParkedRouteHost: 'gh-proxy.org',
    sourceHealth: { 'gh-proxy.org': { successes: 3, failures: 2, openUntil: 123456789, lastError: 'GET https://x/y?token=SECRET failed' } },
    diagnostics: {
      routeHost: 'gh-proxy.org',
      routeSelectionSkippedForResume: true,
      crossSourceRestart: { at: 1, fromHost: 'gh-proxy.org', toHost: 'gh-proxy.com', fromPct: 90, preservedBytes: 180, reason: 'cross_source_without_strong_digest_lane_isolated' },
      resumeResetReason: 'range_not_honored_on_resume', resumeResetPreservedBytes: 180, unexpectedSecret: 'do-not-export',
      routeReport: { state: 'exhausted', selectedHost: 'gh-proxy.org', routes: [{ host: 'gh-proxy.org', state: 'exhausted', errorCode: 'STEWARD_STALL', error: 'https://x?signature=SECRET', attempts: 3, strikes: 2, bytesReceived: 180 }] },
      routeSelection: { state: 'selected', selectedHost: 'gh-proxy.org', candidates: [{ host: 'gh-proxy.org', reachable: true, bytesPerSec: 1024 }] },
    },
  })
  const parsed = JSON.parse(raw)
  assert.equal(parsed.diagnostics.routeReport.routes[0].errorCode, 'STEWARD_STALL')
  assert.equal(parsed.diagnostics.routeSelection.candidates[0].bytesPerSec, 1024)
  assert.equal(parsed.diagnostics.routeSelectionSkippedForResume, true)
  assert.equal(parsed.diagnostics.crossSourceRestart.preservedBytes, 180)
  assert.equal(parsed.sizeVerified, false)
  assert.equal(parsed.sourceHealth['gh-proxy.org'].openUntil, 123456789)
  assert.equal(parsed.parkedLaneCount, 1)
  assert.equal(parsed.mutableAsset, true)
  assert.equal(parsed.diagnostics.unexpectedSecret, undefined)
  assert.ok(!raw.includes('SECRET'))
  assert.ok(!raw.includes('do-not-export'))
  assert.ok(!raw.includes('https://x'))
  assert.equal(plugin.__testing.buildRouteHealthLines, undefined)
  assert.equal(plugin.__testing.buildCrossSourceNotice, undefined)
  assert.equal(plugin.__testing.buildIntegrityInfoText, undefined)
})

test('settings form: invalid fields map to inline errors instead of only a generic toast', () => {
  const good = settingsDraft({
    defaultDir: 'C:\\Users\\Administrator\\Downloads',
    allowedRoots: ['C:\\Users\\Administrator\\Downloads'],
    maxConcurrent: 6, connections: 16, maxRetries: 3, requestTimeoutMs: 30000,
    speedLimit: '2MB/s', hfMirror: 'https://hf-mirror.com', githubMirrors: 'https://gh-proxy.org/',
  })
  assert.deepEqual(validateSettingsDraft(good), {})

  const bad = settingsDraft({
    defaultDir: 'downloads', allowedRoots: ['relative\\root', 'C:\\Allowed'],
    maxConcurrent: 0, connections: 99, maxRetries: -1, requestTimeoutMs: 500,
    speedLimit: 'fast', hfMirror: 'ftp://bad', githubMirrors: 'https://ok.example/\nnot-a-url',
  })
  const errors = validateSettingsDraft(bad)
  for (const key of ['defaultDir', 'allowedRoots', 'maxConcurrent', 'connections', 'maxRetries', 'requestTimeoutMs', 'speedLimit', 'hfMirror', 'githubMirrors']) {
    assert.equal(typeof errors[key], 'string', `expected inline error for ${key}`)
  }
  assert.match(errors.defaultDir, /绝对路径/)
  assert.match(errors.allowedRoots, /绝对路径/)
  assert.match(errors.requestTimeoutMs, /3000–300000/)
})

test('settings form: server-side path errors are routed back to their fields and dirty comparison is exact', () => {
  assert.equal(fieldForSettingsError('默认下载目录必须是绝对路径'), 'defaultDir')
  assert.equal(fieldForSettingsError('保存目录不在授权下载根目录内：D:\\x'), 'allowedRoots')
  assert.equal(fieldForSettingsError('HF 镜像地址无效'), 'hfMirror')
  assert.equal(fieldForSettingsError('请求超时必须在范围内'), 'requestTimeoutMs')
  assert.equal(fieldForSettingsError('网络连接关闭'), '')
  const base = settingsDraft({ defaultDir: 'C:\\Downloads', allowedRoots: ['C:\\Downloads'] })
  assert.equal(sameDraft(base, settingsDraft({ defaultDir: 'C:\\Downloads', allowedRoots: ['C:\\Downloads'] })), true)
  assert.equal(sameDraft(base, { ...base, preserveLastModified: true }), false)
})

test('顶部任务条：下载/排队/连接/等待网络、暂停和失败全部按创建时间由旧到新等权显示，完成与取消退出', () => {
  const tasks = [
    { id: 'done-old', status: 'completed', createdAt: '2026-12-18T10:00:00Z' },
    { id: 'fail-b', status: 'failed', createdAt: '2026-12-18T10:03:00Z' },
    { id: 'paused-a', status: 'paused', createdAt: '2026-12-18T10:01:00Z' },
    { id: 'cancel-b', status: 'cancelled', createdAt: '2026-12-18T10:02:00Z' },
    { id: 'download-d', status: 'downloading', createdAt: '2026-12-18T10:04:00Z' },
    { id: 'queued-c', status: 'queued', createdAt: '2026-12-18T10:02:00Z' },
    { id: 'missing-time', status: 'paused' },
    { id: 'connecting-e', status: 'connecting', createdAt: '2026-12-18T18:05:00+08:00' },
    { id: 'waiting-f', status: 'waiting_network', createdAt: '2026-12-18T10:06:00Z' },
    { id: 'skipped-z', status: 'skipped', createdAt: '2026-12-18T10:00:00Z' },
  ]
  const before = tasks.map((task) => task.id)
  assert.deepEqual(headlineTasks(tasks).map((task) => task.id), ['missing-time', 'paused-a', 'queued-c', 'fail-b', 'download-d', 'connecting-e', 'waiting-f'])
  assert.deepEqual(tasks.map((task) => task.id), before)
  assert.deepEqual(headlineTasks(null), [])
})

test('任务明细：大小、速度、剩余时间拆成独立字段，非下载状态用占位符而不是继承旧速度', () => {
  assert.deepEqual(taskTransferMetrics({ status: 'downloading', speed: 1024 * 1024, eta: 65 }), { speedValue: '1.0 MB/s', etaValue: '1分05秒' })
  assert.deepEqual(taskTransferMetrics({ status: 'downloading', speed: 0, eta: null }), { speedValue: '—', etaValue: '—' })
  assert.deepEqual(taskTransferMetrics({ status: 'downloading', speed: 2048, eta: 0 }), { speedValue: '2.0 KB/s', etaValue: '—' })
  for (const status of ['paused', 'failed', 'queued', 'connecting', 'waiting_network', 'completed', 'cancelled']) {
    assert.deepEqual(taskTransferMetrics({ status, speed: 4096, eta: 30 }), { speedValue: '—', etaValue: '—' }, status)
  }
})

test('顶栏圆环总体进度：无未结束任务时为 null（灰色默认），多任务按字节加权而不是按任务数平均', () => {
  assert.equal(overallDownloadPercent([]), null)
  assert.equal(overallDownloadPercent(null), null)
  assert.equal(overallDownloadPercent([
    { status: 'completed', size: 1000, received: 1000, progress: 100 },
    { status: 'failed', size: 1000, received: 900, progress: 90 },
    { status: 'cancelled', size: 1000, received: 500, progress: 50 },
    { status: 'skipped', size: 1000, received: 0, progress: 0 },
  ]), null)
  // 1GB 下了 500MB + 100MB 下了 100MB：总体 600/1100，而不是两个任务进度的简单平均 75%。
  const mixed = [
    { status: 'downloading', size: 1000 * 1024 * 1024, received: 500 * 1024 * 1024, progress: 50 },
    { status: 'downloading', size: 100 * 1024 * 1024, received: 100 * 1024 * 1024, progress: 100 },
    { status: 'completed', size: 9999, received: 9999, progress: 100 },
  ]
  assert.ok(Math.abs(overallDownloadPercent(mixed) - 600 / 1100 * 100) < 1e-9)
  // 暂停、排队、连接中、等待网络都仍属于未结束任务；失败/完成/取消/跳过不参与。
  for (const status of ['queued', 'connecting', 'downloading', 'paused', 'waiting_network']) {
    assert.equal(overallDownloadPercent([{ status, size: 200, received: 50, progress: 25 }]), 25, status)
  }
  for (const status of ['completed', 'failed', 'cancelled', 'skipped']) {
    assert.equal(overallDownloadPercent([{ status, size: 200, received: 50, progress: 25 }]), null, status)
  }
})

test('顶栏圆环总体进度：异常字节被夹紧；未知大小按进度计入，混合时以已知任务平均大小加权', () => {
  assert.equal(overallDownloadPercent([{ status: 'downloading', size: 100, received: 250, progress: 100 }]), 100)
  assert.equal(overallDownloadPercent([{ status: 'downloading', size: 100, received: -50 }]), 0)
  assert.equal(overallDownloadPercent([{ status: 'downloading', size: 0, received: 0 }]), 0)
  // 两个未知大小任务（60%、20%）→ 平均 40%；一个已知 100/1000 与一个未知 50% 的应用按平均大小 1000 计入：
  // (100 + 1000*0.5) / (1000 + 1000) = 30%。
  assert.equal(overallDownloadPercent([{ status: 'downloading', progress: 60 }, { status: 'paused', progress: 20 }]), 40)
  assert.equal(overallDownloadPercent([{ status: 'downloading', size: 1000, received: 100, progress: 10 }, { status: 'downloading', size: 0, received: 0, progress: 50 }]), 30)
})
