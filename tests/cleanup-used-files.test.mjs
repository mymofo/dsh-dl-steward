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
        return { ok: true, via: 'recycle', path: target }
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.equal(result.bytes, payload.length)
    assert.equal(result.failed.length, 0)
    assert.ok(call && call.meta.taskId === submitted.id)
    assert.equal(Object.prototype.hasOwnProperty.call(call.meta, 'fallbackDir'), false, '清理器不能再收到隔离区回退目录')
    assert.equal(fs.existsSync(completed.filePath), false)
    const after = manager.get(submitted.id)
    assert.equal(after.fileExists, false)
    assert.equal(after.cleanupEligible, false)
    assert.equal(after.cleanedBy, 'cleanup-used')
    assert.equal(after.cleanedResult, 'recycle')
    assert.equal(manager.get(second.id).cleanupEligible, false)
    assert.equal(fs.existsSync(manager.get(second.id).filePath), true)

    // Restored from the Windows Recycle Bin behind the steward's back: the file
    // is back at the original path, so the task must revert from 已清理 to 已使用.
    await fsp.rename(path.join(movedDir, completed.fileName), completed.filePath)
    const restored = manager.get(submitted.id)
    assert.equal(restored.fileExists, true)
    assert.equal(restored.cleanedAt, null)
    assert.equal(restored.cleanedBy, '')
    assert.equal(restored.cleanedResult, '')
    assert.equal(restored.quarantineEntry, '')
    assert.equal(restored.usageState, 'used', '回收站恢复回原下载位置后应恢复为已使用')
    assert.equal(restored.cleanupEligible, true, '恢复后的文件仍可再次清理')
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
      return { ok: true, via: 'recycle', path: target }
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

test('recycle-bin helper uses only the system Recycle Bin and leaves the file in place on failure', async () => {
  const root = await makeTempRoot()
  try {
    const okFile = path.join(root, 'ok.bin')
    await fsp.writeFile(okFile, 'ok')
    const okCalls = []
    const ok = await moveFileToRecycleBin(okFile, {
      platform: 'win32',
      execFile: async (command, args) => {
        okCalls.push({ command, args })
        await fsp.unlink(okFile)
      },
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.via, 'recycle')
    assert.equal(fs.existsSync(okFile), false)
    assert.equal(okCalls.length, 1)
    assert.ok(okCalls[0].args.includes(okFile))

    const badFile = path.join(root, 'failure.bin')
    await fsp.writeFile(badFile, 'failure-content')
    const failed = await moveFileToRecycleBin(badFile, {
      platform: 'win32',
      execFile: async () => { throw new Error('recycle unavailable') },
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.error, 'recycle unavailable')
    assert.equal(fs.existsSync(badFile), true, '回收站失败必须保留原文件')
    assert.equal(await fsp.readFile(badFile, 'utf8'), 'failure-content')
    assert.equal(fs.existsSync(path.join(root, 'quarantine')), false, '不得创建隔离区目录')

    const stillFile = path.join(root, 'still-present.bin')
    await fsp.writeFile(stillFile, 'still-here')
    const still = await moveFileToRecycleBin(stillFile, {
      platform: 'win32',
      execFile: async () => {},
    })
    assert.equal(still.ok, false)
    assert.match(still.error, /仍存在/)
    assert.equal(fs.existsSync(stillFile), true, '脚本未移走文件时必须判失败')

    const linuxFile = path.join(root, 'linux.bin')
    await fsp.writeFile(linuxFile, 'linux')
    const unsupported = await moveFileToRecycleBin(linuxFile, { platform: 'linux' })
    assert.equal(unsupported.ok, false)
    assert.match(unsupported.error, /不支持/)
    assert.equal(fs.existsSync(linuxFile), true)
    assert.deepEqual(fs.readdirSync(root).filter((name) => name === 'quarantine'), [])
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('batch recycle: one PowerShell run reports per-file failures without moving files anywhere', async () => {
  const root = await makeTempRoot()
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
      platform: 'win32',
      execFile: async (command, args) => { calls.push({ command, args }); throw new Error('mock recycle failure') },
    })
    assert.equal(calls.length, 1, '批量失败只启动一次 PowerShell，不为每个文件重复启动')
    assert.ok(calls[0].args.includes('-ListFile'))
    assert.equal(results.length, 2)
    assert.equal(results[0].ok, false)
    assert.equal(results[1].ok, false)
    assert.equal(results[0].via, 'recycle')
    assert.equal(results[1].via, 'recycle')
    assert.match(results[0].error || '', /mock recycle failure/)
    assert.match(results[1].error || '', /mock recycle failure/)
    assert.equal(await fsp.readFile(first, 'utf8'), 'first-content')
    assert.equal(await fsp.readFile(second, 'utf8'), 'second-bytes')
    assert.equal(fs.existsSync(path.join(root, 'quarantine')), false, '批量失败也不得创建隔离区')

    const okFirst = path.join(root, 'ok-first.bin')
    const okSecond = path.join(root, 'ok-second.bin')
    await fsp.writeFile(okFirst, 'a')
    await fsp.writeFile(okSecond, 'b')
    const confirmed = await moveFilesToRecycleBin([
      { filePath: okFirst, taskId: 'batch-ok-a' },
      { filePath: okSecond, taskId: 'batch-ok-b' },
    ], {
      platform: 'win32',
      execFile: async (command, args) => {
        const listFile = args[args.indexOf('-ListFile') + 1]
        const paths = JSON.parse(await fsp.readFile(listFile, 'utf8'))
        assert.equal(paths.length, 2, '批量列表必须把 JSON 数组展开成逐项路径')
        for (const p of paths) await fsp.unlink(p)
        return { stdout: JSON.stringify(paths.map((p) => ({ path: p, ok: true, error: '' }))), stderr: '' }
      },
    })
    assert.equal(confirmed.length, 2)
    assert.ok(confirmed.every((item) => item.ok === true && item.via === 'recycle'))
    assert.equal(fs.existsSync(okFirst), false)
    assert.equal(fs.existsSync(okSecond), false)

    const unconfirmed = path.join(root, 'unconfirmed.bin')
    await fsp.writeFile(unconfirmed, 'u')
    const silent = await moveFilesToRecycleBin([{ filePath: unconfirmed }, { filePath: unconfirmed + '.missing' }], {
      platform: 'win32',
      execFile: async () => ({ stdout: '', stderr: '' }),
    })
    assert.equal(silent[0].ok, false, '脚本没有确认成功就不能标记为已清理')
    assert.match(silent[0].error || '', /未确认/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('legacy quarantine helpers: fixtures from older versions can still be listed, restored without overwrite, and purged', async () => {
  const root = await makeTempRoot()
  const quarantineDir = path.join(root, 'quarantine')
  async function addLegacyEntry(name, fileName, originalPath, content) {
    const dir = path.join(quarantineDir, name)
    await fsp.mkdir(dir, { recursive: true })
    const full = path.join(dir, fileName)
    await fsp.writeFile(full, content)
    await fsp.writeFile(path.join(dir, '.steward-quarantine.json'), JSON.stringify({
      version: 1, taskId: 'legacy-task', fileName, originalPath: path.resolve(originalPath), size: Buffer.byteLength(content), quarantinedAt: new Date().toISOString(),
    }))
    return name + '/' + fileName
  }
  try {
    const first = path.join(root, 'legacy-first.bin')
    const second = path.join(root, 'legacy-second.bin')
    const firstId = await addLegacyEntry('old-1', 'legacy-first.bin', first, 'first-content')
    await addLegacyEntry('old-2', 'legacy-second.bin', second, 'second-bytes')
    const entries = listQuarantine(quarantineDir)
    assert.equal(entries.length, 2)
    assert.equal(entries.some((item) => item.id === firstId && item.originalPath === path.resolve(first)), true)

    await fsp.writeFile(first, 'existing-user-file')
    await assert.rejects(() => restoreQuarantineEntry(quarantineDir, firstId), /同名文件/)
    assert.equal(await fsp.readFile(first, 'utf8'), 'existing-user-file')
    await fsp.unlink(first)
    const restored = await restoreQuarantineEntry(quarantineDir, firstId)
    assert.equal(restored.ok, true)
    assert.equal(await fsp.readFile(first, 'utf8'), 'first-content')
    const remaining = listQuarantine(quarantineDir)
    assert.equal(remaining.length, 1)
    const purged = await purgeQuarantineEntry(quarantineDir, remaining[0].id)
    assert.equal(purged.ok, true)
    assert.equal(listQuarantine(quarantineDir).length, 0)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('cleanup failure keeps the original file, task record, and cleanup eligibility; legacy quarantine restore still works', async () => {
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

    const failed = await manager.cleanupUsedFiles({
      confirm: true, ids: [submitted.id],
      trashFile: (filePath, meta) => moveFileToRecycleBin(filePath, { ...meta, platform: 'linux' }),
    })
    assert.equal(failed.count, 0, '回收站失败不能计为已清理')
    assert.equal(failed.failed.length, 1)
    assert.equal(failed.results[0].ok, false)
    assert.match(failed.results[0].error || '', /不支持/)
    assert.equal(fs.existsSync(completed.filePath), true, '失败后文件必须留在原下载目录')
    const afterFail = manager.get(submitted.id)
    assert.equal(afterFail.cleanedBy, '')
    assert.equal(afterFail.usageState, 'used')
    assert.equal(afterFail.cleanupEligible, true, '失败后保留任务记录与再次清理资格')
    assert.equal(manager.listQuarantine().length, 0, '清理失败不得写入隔离区')

    // Legacy fixture: an old version may have left a file in quarantine with metadata.
    const legacyDir = 'legacy-old-entry'
    const legacyPath = path.join(manager.quarantineDir, legacyDir, '隔离区样本.bin')
    await fsp.mkdir(path.dirname(legacyPath), { recursive: true })
    await fsp.rename(completed.filePath, legacyPath)
    await fsp.writeFile(path.join(path.dirname(legacyPath), '.steward-quarantine.json'), JSON.stringify({
      version: 1, taskId: submitted.id, fileName: '隔离区样本.bin', originalPath: path.resolve(completed.filePath), size: payload.length, quarantinedAt: new Date().toISOString(),
    }))
    const entryId = legacyDir + '/隔离区样本.bin'
    const task = manager.get(submitted.id)
    task._cleanedAt = new Date().toISOString()
    task._cleanedBy = 'cleanup-used'
    task._cleanedResult = 'quarantine'
    task._quarantineEntry = entryId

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

    // A legacy entry can still be purged, but only with explicit confirmation.
    const purgeDir = 'legacy-purge-entry'
    const purgePath = path.join(manager.quarantineDir, purgeDir, 'old.bin')
    await fsp.mkdir(path.dirname(purgePath), { recursive: true })
    await fsp.writeFile(purgePath, 'old')
    await fsp.writeFile(path.join(path.dirname(purgePath), '.steward-quarantine.json'), JSON.stringify({
      version: 1, taskId: submitted.id, fileName: 'old.bin', originalPath: path.join(downloads, 'old.bin'), size: 3, quarantinedAt: new Date().toISOString(),
    }))
    await assert.rejects(() => manager.purgeQuarantine({}), /确认/)
    assert.equal(manager.listQuarantine().length, 1, '未确认不能删除隔离区文件')
    const purged = await manager.purgeQuarantine({ confirm: true })
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 3)
    assert.equal(manager.listQuarantine().length, 0)
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await srv.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('tasks tool enforces confirmation and exposes legacy quarantine list/restore/purge with id fallback on HTTP', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const movedDir = path.join(root, 'moved')
  const stateDir = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  await fsp.mkdir(movedDir, { recursive: true })
  const payload = makePayload(16 * 1024)
  const srv = await payloadServer(payload)
  const ledger = new AuditLedger({ file: path.join(root, 'audit.jsonl') })
  const manager = new DownloadManager({ defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true, allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1 })
  manager.auditLedger = ledger
  const tool = createTasksTool(manager, { ledger })
  const handler = createTasksHandler(manager, { token: 'quarantine-csrf' })
  const api = await startServer((req, res) => handler(req, res))
  async function addLegacyEntry(name, fileName, originalPath, content) {
    const dir = path.join(manager.quarantineDir, name)
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, fileName), content)
    await fsp.writeFile(path.join(dir, '.steward-quarantine.json'), JSON.stringify({
      version: 1, taskId: 'legacy-tool-task', fileName, originalPath: path.resolve(originalPath), size: Buffer.byteLength(content), quarantinedAt: new Date().toISOString(),
    }))
    return name + '/' + fileName
  }
  try {
    const submitted = manager.submit(srv.url + '/工具清理.bin', { name: '工具清理.bin' })
    await waitCompleted(manager, submitted.id)
    manager.markTaskUsed(submitted.id, 'used', { by: 'manual' })

    const emptyPlan = await tool.execute({ action: 'cleanup_used', dryRun: true, ids: [] })
    assert.equal(emptyPlan.ok, true)
    assert.equal(emptyPlan.cleanup.count, 0)
    assert.equal(emptyPlan.cleanup.total, 0)

    const cleaned = await manager.cleanupUsedFiles({
      confirm: true, ids: [submitted.id],
      trashFile: async (filePath, meta) => {
        const target = path.join(movedDir, meta.fileName)
        await fsp.rename(filePath, target)
        return { ok: true, via: 'recycle', path: target }
      },
    })
    assert.equal(cleaned.count, 1)
    assert.equal(cleaned.failed.length, 0)
    assert.equal(cleaned.results[0].via, 'recycle')

    const auditEvent = ledger.summary({ limit: 50, type: 'cleanup.used' }).events.find((event) => event.type === 'cleanup.used')
    assert.ok(auditEvent, 'cleanup.used 审计事件必须保留字段')
    assert.equal(auditEvent.moved, 1)
    assert.equal(auditEvent.results.length, 1)
    assert.equal(auditEvent.results[0].via, 'recycle')
    assert.match(formatAudit(ledger.summary({ limit: 50, type: 'cleanup.used' })), /移动 1 项/)

    // Legacy quarantine entries remain visible/restorable/purgeable through the tool and HTTP.
    const legacyOriginal = path.join(downloads, '工具隔离区.bin')
    const entryId = await addLegacyEntry('legacy-tool', '工具隔离区.bin', legacyOriginal, 'legacy-content')
    const listed = await tool.execute({ action: 'quarantine_list' })
    assert.equal(listed.quarantine.length, 1)
    assert.equal(listed.quarantine[0].id, entryId)

    const purgePlan = await tool.execute({ action: 'quarantine_purge' })
    assert.equal(purgePlan.purge.dryRun, true, '工具未确认时只返回隔离区清理计划')
    assert.equal(purgePlan.purge.count, 1)
    assert.match(tool.output.render({ action: 'quarantine_purge' }, purgePlan)[0].text, /待清理 1 个/)

    // HTTP 动作兼容把条目 ID 放在 id 字段（客户端 feed.act 的默认形状）。
    const restoreRes = await fetch(api.url + '/dl-steward/tasks/action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-steward-csrf': 'quarantine-csrf' },
      body: JSON.stringify({ action: 'quarantine-restore', id: entryId }),
    })
    const restored = await restoreRes.json()
    assert.equal(restoreRes.status, 200, JSON.stringify(restored))
    assert.equal(restored.ok, true)
    assert.equal(restored.quarantine.length, 0)
    assert.equal(await fsp.readFile(legacyOriginal, 'utf8'), 'legacy-content')

    await addLegacyEntry('legacy-tool-purge', '旧文件.bin', path.join(downloads, '旧文件.bin'), 'old')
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

test('real PowerShell batch recycling removes every listed file via the Windows Recycle Bin', { skip: process.platform !== 'win32' }, async () => {
  const root = await makeTempRoot()
  const first = path.join(root, 'steward-recycle-real-a.bin')
  const second = path.join(root, 'steward-recycle-real-b.bin')
  try {
    await fsp.writeFile(first, 'real-a')
    await fsp.writeFile(second, 'real-b')
    const results = await moveFilesToRecycleBin([{ filePath: first }, { filePath: second }], { timeoutMs: 30000 })
    assert.equal(results.length, 2)
    for (const item of results) {
      assert.equal(item.ok, true, JSON.stringify(item))
      assert.equal(item.via, 'recycle')
    }
    assert.equal(fs.existsSync(first), false)
    assert.equal(fs.existsSync(second), false)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
