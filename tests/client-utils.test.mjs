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
const { chooseDirectory, mergePickedDirectory, settingsDraft, buildTaskDiagnostics, filterTasks } = plugin.__testing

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
})
