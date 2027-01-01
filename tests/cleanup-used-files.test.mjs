import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { DownloadManager } from '../lib/downloader.js'
import { moveFileToRecycleBin, moveFilesToRecycleBin, listQuarantine, restoreQuarantineEntry, purgeQuarantineEntry } from '../lib/recycle-bin.js'
import { AuditLedger, formatAudit } from '../lib/audit-ledger.js'
import { createTasksHandler, createTasksTool } from '../index.js'

function makePayload(size = 160 * 1024) {
  return Buffer.alloc(size, 0x5a)
}

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

function payloadServer(payload) {
  return startServer((req, res) => {
    const range = req.headers && req.headers.range
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(String(range))
      if (match) {
        const start = Number(match[1])
        const end = match[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(match[2]))
        if (start <= end && start < payload.length) {
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': end - start + 1,
            'content-range': 'bytes ' + start + '-' + end + '/' + payload.length,
            'accept-ranges': 'bytes',
          })
          res.end(payload.subarray(start, end + 1))
          return
        }
      }
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length, 'accept-ranges': 'bytes' })
    res.end(payload)
  })
}

async function makeTempRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'steward-cleanup-'))
}

async function waitCompleted(manager, id, timeoutMs = 15000) {
  const result = await manager.wait([id], timeoutMs)
  const task = manager.get(id)
  assert.equal(task && task.status, 'completed', JSON.stringify(result && result.tasks && result.tasks[0]))
  return task
}

test('cleanup-used: only explicitly marked completed files are eligible; cleanup moves them and revalidates identity', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  const movedDir = path.join(root, 'moved')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(movedDir, { recursive: true })
  const payload = makePayload()
  const srv = await payloadServer(payload)
  let manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
  let second = null
  try {
    const submitted = manager.submit(srv.url + '/外链素材.bin', { name: '外链素材.bin', origin: { kind: 'settings', label: '设置页外链' } })
    const completed = await waitCompleted(manager, submitted.id)
    assert.equal(completed.fileExists, true)
    assert.equal(completed.cleanupEligible, false, 'completed but unused downloads must not be eligible')
    assert.equal(manager.listCleanupCandidates().length, 0)

    const marked = manager.markTaskUsed(submitted.id, 'used', { by: 'manual' })
    assert.equal(marked.usageState, 'used')
    assert.equal(marked.usedBy, 'manual')
    assert.equal(marked.cleanupEligible, true)
    assert.equal(marked.cleanupSize, payload.length)
    assert.equal(manager.listCleanupCandidates().length, 1)

    // State reload keeps the explicit usage marker and candidate identity.
    await manager.flushState()
    await manager.dispose()
    manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
    const reloaded = manager.get(submitted.id)
    assert.equal(reloaded.usageState, 'used')
    assert.equal(reloaded.cleanupEligible, true)

    // A second unmarked file stays untouched.
    second = manager.submit(srv.url + '/未使用.bin', { name: '未使用.bin' })
    await waitCompleted(manager, second.id)
    assert.equal(manager.listCleanupCandidates().length, 1)

    const dryRun = await manager.cleanupUsedFiles({})
    assert.equal(dryRun.dryRun, true)
    assert.equal(dryRun.count, 1)
    assert.equal(dryRun.bytes, payload.length)

    let call = null
    const result = await manager.cleanupUsedFiles({
      confirm: true,
      ids: [submitted.id],
      trashFile: async (filePath, meta) => {
        call = { filePath, meta }
        const target = path.join(movedDir, meta.fileName)
        await fsp.rename(filePath, target)
        return { ok: true, via: 'test-move', path: target }
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.equal(result.bytes, payload.length)
    assert.equal(result.failed.length, 0)
    assert.ok(call && call.meta.taskId === submitted.id)
    assert.equal(fs.existsSync(completed.filePath), false)
    const after = manager.get(submitted.id)
    assert.equal(after.fileExists, false)
    assert.equal(after.cleanupEligible, false)
    assert.equal(after.cleanedBy, 'cleanup-used')
    assert.equal(after.cleanedResult, 'test-move')
    assert.equal(manager.get(second.id).cleanupEligible, false)
    assert.equal(fs.existsSync(manager.get(second.id).filePath), true)
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('cleanup-used: a replaced file with the same path is never deleted and cleanup-route returns updated tasks', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  const movedDir = path.join(root, 'moved')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(movedDir, { recursive: true })
  const payload = makePayload(96 * 1024)
  const srv = await payloadServer(payload)
  const trashCalls = []
  const manager = new DownloadManager({
    defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1,
    trashFile: async (filePath, meta) => {
      trashCalls.push({ filePath, meta })
      const target = path.join(movedDir, meta.taskId + '-' + meta.fileName)
      await fsp.rename(filePath, target)
      return { ok: true, via: 'test-move', path: target }
    },
  })
  let api = null
  try {
    const first = manager.submit(srv.url + '/replace.bin', { name: 'replace.bin' })
    const firstDone = await waitCompleted(manager, first.id)
    manager.markTaskUsed(first.id, 'used', { by: 'manual' })
    assert.equal(manager.get(first.id).cleanupEligible, true)

    // Simulate the user deleting our download and putting a different file at the same path.
    await fsp.unlink(firstDone.filePath)
    await fsp.writeFile(firstDone.filePath, 'new user replacement file')
    const replaced = manager.get(first.id)
    assert.equal(replaced.cleanupEligible, false, 'replacement inode must not be eligible')
    const result = await manager.cleanupUsedFiles({ confirm: true, ids: [first.id] })
    assert.equal(result.count, 0, 'replacement must not be moved')
    assert.equal(trashCalls.length, 0)
    assert.equal(await fsp.readFile(firstDone.filePath, 'utf8'), 'new user replacement file')

    // Route flow: mark -> cleanup-used with confirm:true and removeRecords:true.
    const second = manager.submit(srv.url + '/route.bin', { name: 'route.bin', origin: { kind: 'settings', label: '设置页外链' } })
    await waitCompleted(manager, second.id)
    const handler = createTasksHandler(manager, { token: 'cleanup-csrf' })
    api = await startServer((req, res) => handler(req, res))
    const markRes = await fetch(api.url + '/dl-steward/tasks/action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'cleanup-csrf' },
      body: JSON.stringify({ action: 'mark-used', id: second.id }),
    })
    const marked = await markRes.json()
    assert.equal(markRes.status, 200, JSON.stringify(marked))
    assert.equal(marked.task.usageState, 'used')
    assert.equal(marked.task.cleanupEligible, true)

    const cleanupRes = await fetch(api.url + '/dl-steward/tasks/action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'cleanup-csrf' },
      body: JSON.stringify({ action: 'cleanup-used', confirm: true, ids: [second.id], removeRecords: true }),
    })
    const cleaned = await cleanupRes.json()
    assert.equal(cleanupRes.status, 200, JSON.stringify(cleaned))
    assert.equal(cleaned.ok, true)
    assert.equal(cleaned.cleanup.count, 1)
    assert.equal(cleaned.cleanup.removedRecords, true)
    assert.equal(manager.get(second.id), null, 'record removed only when explicitly requested')
    assert.equal(fs.existsSync(path.join(movedDir, second.id + '-route.bin')), true)
    assert.equal(trashCalls.length, 1)
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    if (api) await api.close()
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('open route: opening a completed file marks it used with source open; reveal/folder does not', async () => {  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  const srv = await payloadServer(makePayload(64 * 1024))
  const manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
  const opened = []
  const handler = createTasksHandler(manager, { token: 'open-csrf', openTarget: async (what, target) => { opened.push({ what, target }); return { ok: true, via: 'test' } } })
  const api = await startServer((req, res) => handler(req, res))
  try {
    const task = manager.submit(srv.url + '/open-me.bin', { name: 'open-me.bin' })
    await waitCompleted(manager, task.id)
    assert.equal(manager.get(task.id).usageState, '')

    const folderRes = await fetch(api.url + '/dl-steward/open?what=reveal&id=' + encodeURIComponent(task.id), {
      method: 'POST', headers: { 'x-steward-csrf': 'open-csrf' },
    })
    assert.equal(folderRes.status, 200, await folderRes.text())
    assert.equal(manager.get(task.id).usageState, '', 'reveal alone must not mark the file used')

    const openRes = await fetch(api.url + '/dl-steward/open?what=file&id=' + encodeURIComponent(task.id), {
      method: 'POST', headers: { 'x-steward-csrf': 'open-csrf' },
    })
    assert.equal(openRes.status, 200, await openRes.text())
    const after = manager.get(task.id)
    assert.equal(after.usageState, 'used')
    assert.equal(after.usedBy, 'open')
    assert.equal(after.cleanupEligible, true)
    assert.equal(opened.length, 2)
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await api.close()
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('recycle-bin helper uses Recycle Bin on Windows and falls back to recoverable quarantine when it fails', async () => {
  const root = await makeTempRoot()
  try {
    const okFile = path.join(root, 'ok.bin')
    await fsp.writeFile(okFile, 'ok')
    const okCalls = []
    const ok = await moveFileToRecycleBin(okFile, {
      platform: 'win32', fallbackDir: path.join(root, 'quarantine'), taskId: 'ok',
      execFile: async (command, args) => {
        okCalls.push({ command, args })
        await fsp.unlink(okFile)
      },
    })
    assert.equal(ok.via, 'recycle')
    assert.equal(fs.existsSync(okFile), false)
    assert.equal(okCalls.length, 1)
    assert.ok(okCalls[0].args.includes(okFile))

    const badFile = path.join(root, 'fallback.bin')
    await fsp.writeFile(badFile, 'fallback-content')
    const fallback = await moveFileToRecycleBin(badFile, {
      platform: 'win32', fallbackDir: path.join(root, 'quarantine'), taskId: 't-1',
      execFile: async () => { throw new Error('recycle unavailable') },
    })
    assert.equal(fallback.via, 'quarantine')
    assert.equal(fs.existsSync(badFile), false)
    assert.equal(fs.existsSync(fallback.path), true)
    assert.equal(await fsp.readFile(fallback.path, 'utf8'), 'fallback-content')
    assert.match(fallback.recycleError || '', /recycle unavailable/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('batch recycle: one PowerShell run falls back per file when the recycle script fails', async () => {
  const root = await makeTempRoot()
  const quarantineDir = path.join(root, 'quarantine')
  try {
    const first = path.join(root, 'first.bin')
    const second = path.join(root, 'second.bin')
    await fsp.writeFile(first, 'first-content')
    await fsp.writeFile(second, 'second-bytes')
    const calls = []
    const results = await moveFilesToRecycleBin([
      { filePath: first, taskId: 'batch-a', size: 13 },
      { filePath: second, taskId: 'batch-b', size: 12 },
    ], {
      platform: 'win32', fallbackDir: quarantineDir, stamp: 'batch',
      execFile: async (command, args) => { calls.push({ command, args }); throw new Error('mock recycle failure') },
    })
    assert.equal(calls.length, 1, '批量失败只启动一次 PowerShell，不为每个文件重复启动')
    assert.ok(calls[0].args.includes('-ListFile'))
    assert.equal(results.length, 2)
    assert.equal(results[0].via, 'quarantine')
    assert.equal(results[1].via, 'quarantine')
    assert.match(results[0].recycleError || '', /mock recycle failure/)
    assert.equal(fs.existsSync(first), false)
    assert.equal(fs.existsSync(second), false)
    const entries = listQuarantine(quarantineDir)
    assert.equal(entries.length, 2)
    assert.deepEqual(new Set(entries.map((item) => item.originalPath)), new Set([path.resolve(first), path.resolve(second)]))

    const restoredPath = path.join(root, 'restored-first.bin')
    const restored = await restoreQuarantineEntry(quarantineDir, entries.find((item) => item.fileName === 'first.bin').id, { targetPath: restoredPath })
    assert.equal(restored.ok, true)
    assert.equal(await fsp.readFile(restoredPath, 'utf8'), 'first-content')
    const remaining = listQuarantine(quarantineDir)
    assert.equal(remaining.length, 1)
    const purged = await purgeQuarantineEntry(quarantineDir, remaining[0].id)
    assert.equal(purged.ok, true)
    assert.equal(listQuarantine(quarantineDir).length, 0)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('quarantine lifecycle: cleanup records entry, restore clears cleaned state without overwrite, purge requires confirm', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  const payload = makePayload(16 * 1024)
  const srv = await payloadServer(payload)
  const manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
  try {
    const submitted = manager.submit(srv.url + '/隔离区样本.bin', { name: '隔离区样本.bin' })
    const completed = await waitCompleted(manager, submitted.id)
    manager.markTaskUsed(submitted.id, 'used', { by: 'manual' })

    const empty = await manager.cleanupUsedFiles({ confirm: true, ids: [] })
    assert.equal(empty.ok, true)
    assert.equal(empty.count, 0, '显式 ids: [] 不能误当成全部候选')
    assert.equal(empty.total, 0)
    assert.equal(fs.existsSync(completed.filePath), true)
    assert.equal(manager.get(submitted.id).usageState, 'used')

    const quarantineMover = (filePath, meta) => moveFileToRecycleBin(filePath, { ...meta, platform: 'linux' })
    const cleaned = await manager.cleanupUsedFiles({ confirm: true, ids: [submitted.id], trashFile: quarantineMover })
    assert.equal(cleaned.count, 1)
    assert.equal(cleaned.failed.length, 0)
    assert.equal(cleaned.results[0].via, 'quarantine')
    const entryId = cleaned.results[0].quarantineEntry
    assert.ok(entryId && entryId.includes('/'))
    const afterClean = manager.get(submitted.id)
    assert.equal(afterClean.cleanedBy, 'cleanup-used')
    assert.equal(afterClean.quarantineEntry, entryId)
    assert.equal(afterClean.fileExists, false)
    const listed = manager.listQuarantine()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, entryId)
    assert.equal(listed[0].originalPath, path.resolve(completed.filePath))

    // 恢复遇到同名文件时拒绝覆盖。
    await fsp.writeFile(completed.filePath, 'existing-user-file')
    await assert.rejects(() => manager.restoreQuarantine(entryId), /同名文件/)
    assert.equal(await fsp.readFile(completed.filePath, 'utf8'), 'existing-user-file')
    assert.equal(manager.listQuarantine().length, 1, '冲突失败后隔离区条目必须保留')

    await fsp.unlink(completed.filePath)
    const restored = await manager.restoreQuarantine(entryId)
    assert.equal(restored.ok, true)
    assert.equal(fs.existsSync(completed.filePath), true)
    assert.equal((await fsp.readFile(completed.filePath)).equals(payload), true)
    const afterRestore = manager.get(submitted.id)
    assert.equal(afterRestore.cleanedBy, '')
    assert.equal(afterRestore.quarantineEntry, '')
    assert.equal(afterRestore.fileExists, true)
    assert.equal(afterRestore.cleanupEligible, true, '恢复后仍保持已使用标记，可再次清理')
    assert.equal(manager.listQuarantine().length, 0)

    const cleanedAgain = await manager.cleanupUsedFiles({ confirm: true, ids: [submitted.id], trashFile: quarantineMover })
    assert.equal(cleanedAgain.count, 1)
    assert.equal(manager.listQuarantine().length, 1)
    await assert.rejects(() => manager.purgeQuarantine({}), /确认/)
    assert.equal(manager.listQuarantine().length, 1, '未确认不能删除隔离区文件')
    const purged = await manager.purgeQuarantine({ confirm: true })
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, payload.length)
    assert.equal(manager.listQuarantine().length, 0)
    assert.equal(manager.get(submitted.id).quarantineEntry, '')
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('tasks tool enforces confirmation and exposes quarantine list/restore/purge with id fallback on HTTP', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  const payload = makePayload(16 * 1024)
  const srv = await payloadServer(payload)
  const ledger = new AuditLedger({ file: path.join(root, 'audit.jsonl') })
  const manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
  manager.auditLedger = ledger
  const tool = createTasksTool(manager, { ledger })
  const handler = createTasksHandler(manager, { token: 'quarantine-csrf' })
  const api = await startServer((req, res) => handler(req, res))
  try {
    const submitted = manager.submit(srv.url + '/工具隔离区.bin', { name: '工具隔离区.bin' })
    await waitCompleted(manager, submitted.id)
    manager.markTaskUsed(submitted.id, 'used', { by: 'manual' })

    const emptyPlan = await tool.execute({ action: 'cleanup_used', dryRun: true, ids: [] })
    assert.equal(emptyPlan.ok, true)
    assert.equal(emptyPlan.cleanup.count, 0)
    assert.equal(emptyPlan.cleanup.total, 0)

    const quarantineMover = (filePath, meta) => moveFileToRecycleBin(filePath, { ...meta, platform: 'linux' })
    await manager.cleanupUsedFiles({ confirm: true, ids: [submitted.id], trashFile: quarantineMover })
    const listed = await tool.execute({ action: 'quarantine_list' })
    assert.equal(listed.quarantine.length, 1)
    const entryId = listed.quarantine[0].id

    const purgePlan = await tool.execute({ action: 'quarantine_purge' })
    assert.equal(purgePlan.purge.dryRun, true, '工具未确认时只返回隔离区清理计划')
    assert.equal(purgePlan.purge.count, 1)
    assert.match(tool.output.render({ action: 'quarantine_purge' }, purgePlan)[0].text, /待清理 1 个/)

    const auditEvent = ledger.summary({ limit: 50, type: 'cleanup.used' }).events.find((event) => event.type === 'cleanup.used')
    assert.ok(auditEvent, 'cleanup.used 审计事件必须保留字段')
    assert.equal(auditEvent.moved, 1)
    assert.equal(auditEvent.results.length, 1)
    assert.equal(auditEvent.results[0].via, 'quarantine')
    assert.match(formatAudit(ledger.summary({ limit: 50, type: 'cleanup.used' })), /移动 1 项/)

    // HTTP 动作兼容把条目 ID 放在 id 字段（客户端 feed.act 的默认形状）。
    const restoreRes = await fetch(api.url + '/dl-steward/tasks/action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'quarantine-csrf' },
      body: JSON.stringify({ action: 'quarantine-restore', id: entryId }),
    })
    const restored = await restoreRes.json()
    assert.equal(restoreRes.status, 200, JSON.stringify(restored))
    assert.equal(restored.ok, true)
    assert.equal(restored.quarantine.length, 0)
    assert.equal(fs.existsSync(path.join(downloads, '工具隔离区.bin')), true)

    await manager.cleanupUsedFiles({ confirm: true, ids: [submitted.id], trashFile: quarantineMover })
    const purgeRes = await fetch(api.url + '/dl-steward/tasks/action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'quarantine-csrf' },
      body: JSON.stringify({ action: 'quarantine-purge', confirm: true }),
    })
    const purged = await purgeRes.json()
    assert.equal(purgeRes.status, 200, JSON.stringify(purged))
    assert.equal(purged.ok, true)
    assert.equal(purged.purge.purged, 1)
    assert.equal(Array.isArray(purged.quarantine) && purged.quarantine.length, 0)
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await api.close()
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
