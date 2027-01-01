import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { DownloadManager } from '../lib/downloader.js'
import { parseRecycleBinInfo } from '../lib/recycle-bin.js'

function fakeInfoBuffer(originalPath, deletedAtIso, size = 0) {
  const payload = Buffer.from(originalPath, 'utf16le')
  const buf = Buffer.alloc(28 + payload.length)
  buf.writeBigUInt64LE(2n, 0)
  buf.writeBigInt64LE(BigInt(size), 8)
  const unixMs = Date.parse(deletedAtIso)
  const fileTime = BigInt(unixMs + 11644473600000) * 10000n
  buf.writeBigInt64LE(fileTime, 16)
  buf.writeInt32LE(originalPath.length + 1, 24)
  payload.copy(buf, 28)
  return buf
}

test('recycle-bin: parses Windows $I metadata (version 2) into original path, size and deletion time', () => {
  const original = 'D:\\Downloads\\资料 包.zip'
  const deletedAt = '2027-01-01T12:34:56.000Z'
  const parsed = parseRecycleBinInfo(fakeInfoBuffer(original, deletedAt, 4096))
  assert.equal(parsed.version, 2)
  assert.equal(parsed.originalPath, original)
  assert.equal(parsed.size, 4096)
  assert.equal(parsed.deletedAt, deletedAt)
  assert.equal(parseRecycleBinInfo(Buffer.alloc(10)), null)
})

async function makeTempRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'steward-managed-recycle-'))
}

async function waitCompleted(manager, id, timeoutMs = 15000) {
  const result = await manager.wait([id], timeoutMs)
  const task = manager.get(id)
  assert.equal(task && task.status, 'completed', JSON.stringify(result && result.tasks && result.tasks[0]))
  return task
}

test('managed recycle bin: tracks only steward-cleaned files, restores without overwrite, and purges selectively', async () => {
  const root = await makeTempRoot()
  const downloads = path.join(root, 'downloads')
  const stateDir = path.join(root, 'state')
  await fsp.mkdir(downloads, { recursive: true })
  const binItems = []
  const ops = {
    list: () => binItems.map((item) => ({ ...item })),
    restore: async (entry) => {
      const index = binItems.findIndex((item) => item.binPath === entry.binPath)
      assert.ok(index >= 0)
      if (fs.existsSync(entry.originalPath)) throw new Error('原位置已有同名文件，未覆盖')
      await fsp.mkdir(path.dirname(entry.originalPath), { recursive: true })
      await fsp.writeFile(entry.originalPath, 'restored')
      binItems.splice(index, 1)
      return { ok: true, restoredPath: entry.originalPath }
    },
    purge: async (entry) => {
      const index = binItems.findIndex((item) => item.binPath === entry.binPath)
      assert.ok(index >= 0)
      const size = binItems[index].size
      binItems.splice(index, 1)
      return { ok: true, size }
    },
  }
  const payload = Buffer.alloc(8192, 0x33)
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  let manager = new DownloadManager({
    defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true,
    allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1,
    recycleBinOps: ops,
  })
  try {
    const submitted = manager.submit(base + '/a.bin', { name: 'a.bin' })
    const completed = await waitCompleted(manager, submitted.id)
    manager.markTaskUsed(submitted.id, 'used', { by: 'manual' })
    let cleanedAt = ''
    const cleanup = await manager.cleanupUsedFiles({
      confirm: true, ids: [submitted.id],
      trashFile: async (filePath) => {
        cleanedAt = new Date().toISOString()
        const binPath = path.join(root, '$Recycle.Bin', 'S-1-5-21-test', '$RAAAA.bin')
        binItems.push({ binPath, metaPath: binPath.replace('$R', '$I'), originalPath: path.resolve(filePath), fileName: 'a.bin', size: payload.length, deletedAt: cleanedAt })
        await fsp.unlink(filePath)
        return { ok: true, via: 'recycle', path: filePath }
      },
    })
    assert.equal(cleanup.count, 1)
    // An unrelated system Recycle Bin item must never be listed or touched.
    binItems.push({ binPath: path.join(root, '$Recycle.Bin', 'S-1-5-21-test', '$RBBBB.txt'), metaPath: path.join(root, '$Recycle.Bin', 'S-1-5-21-test', '$IBBBB.txt'), originalPath: path.join(root, 'other.txt'), fileName: 'other.txt', size: 1, deletedAt: new Date().toISOString() })
    const listed = manager.listManagedRecycleBin()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].fileName, 'a.bin')
    assert.equal(listed[0].size, payload.length)
    assert.equal(listed[0].originalPath, path.resolve(completed.filePath))

    // Persisted ledger survives manager restart.
    await manager.flushState()
    await manager.dispose()
    manager = new DownloadManager({
      defaultDir: downloads, allowedRoots: [downloads], stateDir, persist: true,
      allowPrivateNetwork: true, minFreeBytes: 0, autoSpeedUp: false, multiConnectionMinSize: 64 * 1024, maxConcurrent: 1, connections: 1,
      recycleBinOps: ops,
    })
    assert.equal(manager.listManagedRecycleBin().length, 1)

    // Restore refuses to overwrite an existing file, then succeeds when clear.
    await fsp.writeFile(completed.filePath, 'occupied')
    await assert.rejects(() => manager.restoreManagedRecycle(listed[0].id), /同名文件|未覆盖/)
    await fsp.unlink(completed.filePath)
    await manager.restoreManagedRecycle(listed[0].id)
    assert.equal(await fsp.readFile(completed.filePath, 'utf8'), 'restored')
    assert.equal(manager.get(submitted.id).cleanedResult, '')
    assert.equal(manager.listManagedRecycleBin().length, 0)
    assert.equal(binItems.length, 1, 'unrelated recycle bin item remains untouched')

    // Purging requires explicit confirmation and only removes managed records.
    manager._recordRecycleCleanup({ originalPath: path.join(downloads, 'b.bin'), fileName: 'b.bin', size: 2048, taskId: 't2', cleanedAt: new Date().toISOString() })
    binItems.push({ binPath: path.join(root, '$Recycle.Bin', 'S-1-5-21-test', '$RCCCC.bin'), metaPath: path.join(root, '$Recycle.Bin', 'S-1-5-21-test', '$ICCCC.bin'), originalPath: path.join(downloads, 'b.bin'), fileName: 'b.bin', size: 2048, deletedAt: new Date().toISOString() })
    const beforePurge = manager.listManagedRecycleBin()
    assert.equal(beforePurge.length, 1)
    await assert.rejects(() => manager.purgeManagedRecycle({}), /确认/)
    const purged = await manager.purgeManagedRecycle({ confirm: true, entry: beforePurge[0].id })
    assert.equal(purged.purged, 1)
    assert.equal(purged.bytes, 2048)
    assert.equal(manager.listManagedRecycleBin().length, 0)
    assert.equal(binItems.length, 1, 'unrelated recycle bin item is still untouched after purge')
  } finally {
    try { await manager.dispose() } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(root, { recursive: true, force: true })
  }
})
