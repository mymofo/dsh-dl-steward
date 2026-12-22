import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../lib/downloader.js'
import { resolveOpenTarget } from '../lib/open-target.js'

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-available-'))
  const folder = path.join(root, 'downloads')
  await fsp.mkdir(folder, { recursive: true })
  const manager = new DownloadManager({
    defaultDir: folder,
    stateDir: path.join(root, 'state'),
    persist: false,
    allowPrivateNetwork: true,
    minFreeBytes: 0,
  })
  t.after(async () => {
    await manager.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  })
  return { folder, manager }
}

function completed(manager, folder, filePath) {
  const id = 'completed-file'
  const bytes = fs.existsSync(filePath) ? fs.statSync(filePath).size : 5
  manager.tasks.set(id, Object.assign(manager._baseTaskFields(), {
    id,
    url: 'https://example.test/file.txt',
    folder,
    fileName: path.basename(filePath),
    filePath,
    status: 'completed',
    size: bytes,
    received: bytes,
  }))
  return id
}

test('任务快照实时反映已完成文件的存在状态，删除与恢复无需等到重启', async (t) => {
  const { folder, manager } = await fixture(t)
  const file = path.join(folder, 'kept.txt')
  await fsp.writeFile(file, 'hello')
  const id = completed(manager, folder, file)

  assert.equal(manager.get(id).fileExists, true)
  assert.equal(manager.list().find((task) => task.id === id).fileExists, true)

  await fsp.rm(file)
  assert.equal(manager.get(id).fileExists, false, '删除后下一次查询必须立即反映')
  assert.equal(manager.list().find((task) => task.id === id).fileExists, false)

  await fsp.writeFile(file, 'back again')
  assert.equal(manager.get(id).fileExists, true, '同一路径重新出现文件后应恢复可用')

  await fsp.rm(file)
  await fsp.mkdir(file)
  assert.equal(manager.get(id).fileExists, false, '同名目录不能被误认为可打开的下载文件')
})

test('打开文件、定位文件和打开文件夹都拒绝已完成但已丢失的文件', async (t) => {
  const { folder, manager } = await fixture(t)
  const file = path.join(folder, 'artifact.zip')
  await fsp.writeFile(file, 'zip-bytes')
  const id = completed(manager, folder, file)

  assert.equal(resolveOpenTarget(manager, id, 'file'), file)
  assert.equal(resolveOpenTarget(manager, id, 'reveal'), file)
  assert.equal(resolveOpenTarget(manager, id, 'folder'), folder)

  await fsp.rm(file)
  for (const what of ['file', 'reveal', 'folder']) {
    assert.throws(
      () => resolveOpenTarget(manager, id, what),
      (error) => error.statusCode === 404 && /文件.*(不存在|删除|移动)/.test(error.message),
      `完成后文件丢失时 ${what} 必须拒绝`,
    )
  }

  // 同一路径换成目录也不是可打开的下载成品（与 snapshot 的 fileExists 一致）。
  await fsp.mkdir(file)
  assert.equal(manager.get(id).fileExists, false)
  for (const what of ['file', 'reveal', 'folder']) {
    assert.throws(
      () => resolveOpenTarget(manager, id, what),
      (error) => error.statusCode === 404,
      `完成后文件被目录取代时 ${what} 必须拒绝`,
    )
  }
})

test('没有任何落盘文件的任务拒绝打开文件、定位文件和目录', async (t) => {
  const { folder, manager } = await fixture(t)
  for (const status of ['queued', 'connecting', 'downloading', 'paused', 'waiting_network', 'failed', 'cancelled', 'skipped']) {
    const id = 'unfinished-' + status
    manager.tasks.set(id, Object.assign(manager._baseTaskFields(), {
      id,
      url: 'https://example.test/large.bin',
      folder,
      fileName: 'large.bin',
      filePath: status === 'failed' ? null : path.join(folder, 'large.bin'),
      status,
      size: 100,
      received: status === 'downloading' ? 10 : 0,
    }))

    assert.equal(manager.get(id).fileExists, false)
    assert.equal(manager.get(id).partialExists, false)
    for (const what of ['file', 'reveal', 'folder']) {
      assert.throws(
        () => resolveOpenTarget(manager, id, what),
        (error) => error.statusCode === 409 && /(?:失败|尚未完成).*没有.*(?:文件|临时文件)/.test(error.message),
        `${status} 状态不能通过 ${what} 打开不存在的成品或任务目录`,
      )
    }
  }
  await fsp.writeFile(path.join(folder, 'large.bin'), 'stale-result')
  for (const what of ['file', 'reveal', 'folder']) {
    assert.throws(() => resolveOpenTarget(manager, 'unfinished-failed', what), (error) => error.statusCode === 409)
  }
})

test('失败或暂停的任务保留部分文件时，文件夹可用于查看和清理，但仍不能当成品打开', async (t) => {
  const { folder, manager } = await fixture(t)
  for (const status of ['downloading', 'paused', 'waiting_network', 'failed', 'cancelled', 'skipped']) {
    const id = 'partial-' + status
    const partPath = path.join(folder, status + '.zip.steward.part')
    await fsp.writeFile(partPath, 'partial-bytes')
    manager.tasks.set(id, Object.assign(manager._baseTaskFields(), {
      id,
      url: 'https://example.test/archive.zip',
      folder,
      fileName: status + '.zip',
      filePath: path.join(folder, status + '.zip'),
      _partPath: partPath,
      status,
      size: 100,
      received: 13,
    }))

    const snapshot = manager.get(id)
    assert.equal(snapshot.fileExists, false, '部分文件不是已完成成品')
    assert.equal(snapshot.partialExists, true, '磁盘上仍有非空临时分片')
    assert.equal(resolveOpenTarget(manager, id, 'folder'), folder, `${status} 应能打开所在文件夹查看或清理`)
    for (const what of ['file', 'reveal']) {
      assert.throws(
        () => resolveOpenTarget(manager, id, what),
        (error) => error.statusCode === 409 && /(?:失败|尚未完成).*没有已完成的文件|尚未完成/.test(error.message),
        `${status} 的部分文件不能作为成品 ${what}`,
      )
    }

    await fsp.rm(partPath)
    assert.equal(manager.get(id).partialExists, false, '分片被删除后立即反映到快照')
    assert.throws(() => resolveOpenTarget(manager, id, 'folder'), (error) => error.statusCode === 409)
  }
})

test('零字节分片、同名目录或仅残留失败任务的目标路径不开放文件夹，备用线路的分片也算落盘文件', async (t) => {
  const { folder, manager } = await fixture(t)
  const id = 'failed-part-check'
  const partPath = path.join(folder, 'large.bin.steward.part')
  const lanePath = path.join(folder, 'large.bin.steward.lane.part')
  const task = Object.assign(manager._baseTaskFields(), {
    id,
    url: 'https://example.test/large.bin',
    folder,
    fileName: 'large.bin',
    filePath: path.join(folder, 'large.bin'),
    _partPath: partPath,
    _parkedLanes: [{ partPath: lanePath }],
    status: 'failed',
    size: 100,
    received: 0,
  })
  manager.tasks.set(id, task)
  await fsp.writeFile(path.join(folder, 'large.bin'), 'stale-result')
  await fsp.writeFile(partPath, '')
  assert.equal(manager.get(id).partialExists, false, '零字节临时文件不算已保留的下载内容')
  assert.throws(() => resolveOpenTarget(manager, id, 'folder'), (error) => error.statusCode === 409)

  await fsp.rm(partPath)
  await fsp.mkdir(partPath)
  assert.equal(manager.get(id).partialExists, false, '同名目录不是下载分片')
  assert.throws(() => resolveOpenTarget(manager, id, 'folder'), (error) => error.statusCode === 409)

  await fsp.rm(partPath, { recursive: true })
  await fsp.writeFile(lanePath, 'parked-lane-bytes')
  assert.equal(manager.get(id).partialExists, true, '主分片不在时仍应检查备用线路保留的分片')
  assert.equal(resolveOpenTarget(manager, id, 'folder'), folder)
})
