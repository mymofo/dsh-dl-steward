import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'

async function waitFor(check, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return false
}

async function makeFixture(t) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-auto-clean-'))
  const downloads = path.join(base, 'Downloads')
  const movedDir = path.join(base, 'moved')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(movedDir, { recursive: true })
  const payloads = new Map([
    ['/conversation.bin', Buffer.from('dsh-conversation-download-payload')],
    ['/tool.bin', Buffer.from('dsh-tool-download-payload')],
    ['/manual.bin', Buffer.from('manual-download-payload')],
    ['/plugin.tgz', Buffer.from('dsh-plugin-tarball-payload')],
  ])
  const server = http.createServer((req, res) => {
    const payload = payloads.get(req.url)
    if (req.method !== 'GET' || !payload) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await listenSafe(server)
  const origin = `http://127.0.0.1:${server.address().port}`
  const manager = new DownloadManager({
    defaultDir: downloads, allowedRoots: [downloads], persist: false,
    allowPrivateNetwork: true, autoSpeedUp: false, maxRetries: 0,
    minFreeBytes: 0, requestTimeoutMs: 5000, autoCleanIntervalMs: 25,
  })
  t.after(async () => {
    await manager.dispose()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(base, { recursive: true, force: true })
  })
  return { base, downloads, movedDir, origin, manager }
}

test('DSH conversation/tool downloads auto-clean moved records; manual downloads and live files stay', async (t) => {
  const f = await makeFixture(t)
  const submit = (file, name, origin) => f.manager.submit(f.origin + file, { name, origin })
  const desktop = submit('/conversation.bin', 'conversation.bin', { kind: 'desktop', label: 'DSH Desktop 对话下载' })
  const tool = submit('/tool.bin', 'tool.bin', { kind: 'tool', label: '对话工具 steward_download' })
  const manual = submit('/manual.bin', 'manual.bin', { kind: 'settings', label: '设置页手动粘贴' })
  const plugin = submit('/plugin.tgz', 'plugin.tgz', { kind: 'plugin_manager', label: 'DSH 插件管理器' })
  const waited = await f.manager.wait([desktop.id, tool.id, manual.id, plugin.id], 6000)
  assert.equal(waited.tasks.every((task) => task.status === 'completed'), true)
  assert.equal(f.manager.list().length, 4)

  // While files are still in the download folder no record is auto-removed.
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(f.manager.list().length, 4, 'existing files must stay even for takeover origins')

  const moved = new Map()
  for (const [taskId, name] of [[desktop.id, 'conversation.bin'], [tool.id, 'tool.bin'], [manual.id, 'manual.bin']]) {
    const task = f.manager.get(taskId)
    const target = path.join(f.movedDir, name)
    await fsp.rename(task.filePath, target)
    moved.set(taskId, target)
  }

  assert.equal(await waitFor(() => !f.manager.get(desktop.id) && !f.manager.get(tool.id)), true,
    'moved DSH conversation and conversation-tool records must be auto-cleaned')
  assert.ok(f.manager.get(manual.id), 'self-created settings downloads must never be auto-cleaned')
  assert.ok(f.manager.get(plugin.id), 'plugin download stays until extraction cleanup is triggered')
  for (const target of moved.values()) assert.equal(fs.existsSync(target), true, 'the relocated file itself must never be deleted')
})

test('plugin-manager cleanup deletes consumed tarballs and their task records only for plugin_manager', async (t) => {
  const f = await makeFixture(t)
  const plugin = f.manager.submit(f.origin + '/plugin.tgz', { name: 'plugin.tgz', origin: { kind: 'plugin_manager', label: 'DSH 插件管理器' } })
  const manual = f.manager.submit(f.origin + '/manual.bin', { name: 'manual.bin', origin: { kind: 'settings', label: '设置页手动粘贴' } })
  await f.manager.wait([plugin.id, manual.id], 6000)
  const pluginPath = f.manager.get(plugin.id).filePath
  const manualPath = f.manager.get(manual.id).filePath

  const result = await f.manager.cleanupConsumedDownloads({ originKind: 'plugin_manager' })
  assert.deepEqual(result.skipped, [])
  assert.equal(result.removed, 1)
  assert.equal(result.deletedFiles, 1)
  assert.equal(fs.existsSync(pluginPath), false, 'consumed plugin tarball must be deleted')
  assert.equal(f.manager.get(plugin.id), null, 'plugin_manager task record must be removed')
  assert.equal(fs.existsSync(manualPath), true, 'manual download file must remain')
  assert.ok(f.manager.get(manual.id), 'manual download task must remain')
})

test('auto-clean never removes records already cleaned to the system Recycle Bin', async (t) => {
  const f = await makeFixture(t)
  const task = f.manager.submit(f.origin + '/conversation.bin', {
    name: 'conversation.bin', origin: { kind: 'desktop', label: 'DSH Desktop 对话下载' },
  })
  await f.manager.wait(task.id, 6000)
  const filePath = f.manager.get(task.id).filePath
  f.manager.markTaskUsed(task.id, 'used', { by: 'manual' })
  const cleaned = await f.manager.cleanupUsedFiles({
    confirm: true, ids: [task.id],
    trashFile: async (source, meta) => {
      const target = path.join(f.movedDir, meta.fileName)
      await fsp.rename(source, target)
      return { ok: true, via: 'recycle', path: target }
    },
  })
  assert.equal(cleaned.ok, true)
  assert.equal(fs.existsSync(filePath), false)
  await new Promise((resolve) => setTimeout(resolve, 120))
  const record = f.manager.get(task.id)
  assert.ok(record, 'cleaned record must remain visible with its 已清理 badge')
  assert.equal(record.cleanedBy, 'cleanup-used')
})
