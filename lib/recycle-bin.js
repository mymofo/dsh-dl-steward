/**
 * Move downloaded files to the platform trash when available.
 * Windows uses the Recycle Bin through a fixed PowerShell script (batch list
 * file when cleaning multiple files); when that fails (or on other platforms)
 * each file is moved into a same-plugin quarantine directory with a small
 * metadata record so it can be listed and restored later.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFileCallback)
export const RECYCLE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'recycle.ps1')
const META_NAME = '.steward-quarantine.json'

function errorText(error) {
  const raw = error && (error.stderr || error.stdout || error.message) ? String(error.stderr || error.stdout || error.message) : String(error)
  return raw.replace(/^error:\s*/i, '').trim().slice(0, 300)
}

function safeSegment(value) {
  return String(value == null ? '' : value).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'file'
}

function isInside(base, candidate) {
  const rel = path.relative(path.resolve(base), path.resolve(candidate))
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
}

function readMeta(dir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, META_NAME), 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch { return null }
}

async function writeMeta(dir, meta) {
  try {
    await fsp.writeFile(path.join(dir, META_NAME), JSON.stringify(meta), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch { /* metadata is best-effort for legacy/odd filesystems */ }
}

async function moveIntoQuarantine(filePath, options = {}) {
  const base = options.fallbackDir
  if (!base) throw new Error('没有可用的隔离区目录')
  const stamp = String(options.stamp || Date.now())
  const dirName = stamp + '-' + safeSegment(options.taskId || 'task')
  const dir = path.join(base, dirName)
  await fsp.mkdir(dir, { recursive: true })
  const baseName = path.basename(filePath)
  let target = path.join(dir, baseName)
  for (let n = 1; fs.existsSync(target); n += 1) target = path.join(dir, baseName + '.' + n)
  try {
    await fsp.rename(filePath, target)
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
    await fsp.copyFile(filePath, target, fs.constants.COPYFILE_EXCL)
    try { await fsp.unlink(filePath) } catch (unlinkError) {
      try { await fsp.unlink(target) } catch { /* best-effort rollback */ }
      throw unlinkError
    }
  }
  if (fs.existsSync(filePath)) throw new Error('隔离区操作后原文件仍存在')
  const entryId = dirName + '/' + path.basename(target)
  await writeMeta(dir, {
    version: 1,
    taskId: options.taskId ? String(options.taskId) : '',
    fileName: path.basename(target),
    originalPath: path.resolve(filePath),
    size: Number(options.size) || (() => { try { return fs.lstatSync(target).size } catch { return 0 } })(),
    quarantinedAt: new Date().toISOString(),
  })
  return { ok: true, via: 'quarantine', path: target, entry: entryId }
}

/**
 * @param {string} filePath absolute downloaded file path
 * @param {{ fallbackDir?: string, taskId?: string, stamp?: number|string, platform?: string, powershell?: string, script?: string, execFile?: Function, timeoutMs?: number }} options
 */
export async function moveFileToRecycleBin(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('缺少要清理的文件路径')
  const platform = options.platform || process.platform
  let recycleError = null
  if (platform === 'win32') {
    try {
      const exec = typeof options.execFile === 'function' ? options.execFile : execFileAsync
      await exec(options.powershell || 'powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', options.script || RECYCLE_SCRIPT, '-Path', filePath,
      ], { windowsHide: true, timeout: options.timeoutMs || 20000 })
      if (fs.existsSync(filePath)) throw new Error('回收站操作后原文件仍存在')
      return { ok: true, via: 'recycle', path: filePath }
    } catch (error) {
      recycleError = error
    }
  }
  const moved = await moveIntoQuarantine(filePath, options)
  if (recycleError) moved.recycleError = errorText(recycleError)
  return moved
}

function normalizeBatchFiles(files) {
  const list = Array.isArray(files) ? files : []
  return list.map((item) => {
    if (typeof item === 'string') return { filePath: item }
    const src = item && typeof item === 'object' ? item : {}
    return {
      filePath: typeof src.filePath === 'string' ? src.filePath : (typeof src.path === 'string' ? src.path : ''),
      taskId: src.taskId,
      fileName: src.fileName,
      size: src.size,
    }
  }).filter((item) => item.filePath.trim() !== '')
}

function parseBatchOutput(stdout) {
  const map = new Map()
  const text = String(stdout || '').trim()
  if (text === '') return map
  try {
    const parsed = JSON.parse(text)
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (row && typeof row.path === 'string') map.set(path.resolve(row.path), { ok: row.ok === true, error: row.error ? String(row.error) : '' })
    }
  } catch { /* fall back to filesystem existence checks */ }
  return map
}

/**
 * Move several files with one PowerShell startup on Windows. Per-file failures
 * fall back to quarantine independently so one locked file never blocks the
 * rest of the batch. Returns results in the same order as `files`.
 */
export async function moveFilesToRecycleBin(files, options = {}) {
  const items = normalizeBatchFiles(files)
  if (items.length === 0) return []
  if (items.length === 1) {
    const item = items[0]
    try {
      const moved = await moveFileToRecycleBin(item.filePath, {
        ...options, taskId: item.taskId, fileName: item.fileName, size: item.size,
      })
      return [moved]
    } catch (error) {
      return [{ ok: false, error: errorText(error) }]
    }
  }
  const platform = options.platform || process.platform
  const exec = typeof options.execFile === 'function' ? options.execFile : execFileAsync
  const results = new Array(items.length)
  let batchMap = new Map()
  let batchError = ''
  if (platform === 'win32') {
    let tempDir = ''
    try {
      tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-recycle-'))
      const listFile = path.join(tempDir, 'paths.json')
      await fsp.writeFile(listFile, JSON.stringify(items.map((item) => item.filePath)), { encoding: 'utf8', mode: 0o600 })
      const out = await exec(options.powershell || 'powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', options.script || RECYCLE_SCRIPT, '-ListFile', listFile,
      ], { windowsHide: true, timeout: options.timeoutMs || 60000, maxBuffer: 4 * 1024 * 1024 })
      batchMap = parseBatchOutput(out && out.stdout)
    } catch (error) {
      batchError = errorText(error)
    } finally {
      if (tempDir) { try { await fsp.rm(tempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }
  const stampBase = String(options.stamp || Date.now())
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    let recycleError = batchError
    if (platform === 'win32' && !recycleError) {
      const row = batchMap.get(path.resolve(item.filePath))
      if (row) {
        if (row.ok && !fs.existsSync(item.filePath)) {
          results[i] = { ok: true, via: 'recycle', path: item.filePath }
          continue
        }
        recycleError = row.error || '回收站操作失败'
      } else if (!fs.existsSync(item.filePath)) {
        // A mocked or older script may succeed without JSON output.
        results[i] = { ok: true, via: 'recycle', path: item.filePath }
        continue
      } else {
        recycleError = '回收站脚本未确认该文件'
      }
    } else if (platform !== 'win32' && recycleError) {
      recycleError = ''
    }
    try {
      const moved = await moveIntoQuarantine(item.filePath, {
        fallbackDir: options.fallbackDir,
        taskId: item.taskId || 'task',
        stamp: stampBase + '-' + i,
        size: item.size,
      })
      if (recycleError) moved.recycleError = recycleError
      results[i] = moved
    } catch (error) {
      results[i] = { ok: false, error: errorText(error) || '清理失败' }
    }
  }
  return results
}

function resolveQuarantineFile(base, id) {
  if (!base) throw new Error('没有可用的隔离区目录')
  const root = path.resolve(base)
  const raw = String(id == null ? '' : id).trim()
  if (!raw || path.isAbsolute(raw) || raw.includes('\0')) throw new Error('隔离区条目无效')
  const full = path.resolve(root, raw)
  if (!isInside(root, full)) throw new Error('隔离区条目越界')
  const dir = path.dirname(full)
  let dirStat
  try { dirStat = fs.lstatSync(dir) } catch { throw new Error('隔离区条目不存在') }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('隔离区条目无效')
  let st
  try { st = fs.lstatSync(full) } catch { throw new Error('隔离区条目不存在') }
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('隔离区条目不是普通文件')
  return { full, dir, st, meta: readMeta(dir) }
}

export function listQuarantine(base) {
  if (!base) return []
  const root = path.resolve(base)
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) continue
    const dir = path.join(root, dirEntry.name)
    let files
    try { files = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    const meta = readMeta(dir)
    for (const fileEntry of files) {
      if (fileEntry.name === META_NAME || fileEntry.isSymbolicLink() || !fileEntry.isFile()) continue
      const full = path.join(dir, fileEntry.name)
      let st
      try { st = fs.lstatSync(full) } catch { continue }
      if (!st.isFile()) continue
      out.push({
        id: dirEntry.name + '/' + fileEntry.name,
        fileName: fileEntry.name,
        size: st.size,
        modifiedAt: new Date(st.mtimeMs).toISOString(),
        originalPath: meta && typeof meta.originalPath === 'string' ? meta.originalPath : '',
        taskId: meta && typeof meta.taskId === 'string' ? meta.taskId : '',
        recoverable: Boolean(meta && typeof meta.originalPath === 'string' && meta.originalPath),
      })
    }
  }
  out.sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)))
  return out
}

async function cleanupEntryDir(dir) {
  let remaining = []
  try { remaining = fs.readdirSync(dir).filter((name) => name !== META_NAME) } catch { return }
  if (remaining.length > 0) return
  try { await fsp.unlink(path.join(dir, META_NAME)) } catch { /* ignore */ }
  try { await fsp.rmdir(dir) } catch { /* keep directory when another process added a file */ }
}

function targetExists(target) {
  try { fs.lstatSync(target); return true } catch { return false }
}

export async function restoreQuarantineEntry(base, id, options = {}) {
  const { full, dir, st, meta } = resolveQuarantineFile(base, id)
  const targetRaw = typeof options.targetPath === 'string' && options.targetPath.trim() !== ''
    ? options.targetPath.trim()
    : (meta && typeof meta.originalPath === 'string' ? meta.originalPath : '')
  if (!targetRaw) throw new Error('隔离区条目缺少原始路径，请指定恢复位置')
  if (!path.isAbsolute(targetRaw)) throw new Error('恢复位置必须是绝对路径')
  const target = path.resolve(targetRaw)
  if (isInside(base, target)) throw new Error('恢复位置不能位于隔离区内')
  if (targetExists(target)) { const error = new Error('恢复位置已有同名文件，未覆盖'); error.code = 'STEWARD_RESTORE_CONFLICT'; throw error }
  await fsp.mkdir(path.dirname(target), { recursive: true })
  try {
    await fsp.rename(full, target)
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
    await fsp.copyFile(full, target, fs.constants.COPYFILE_EXCL)
    try { await fsp.unlink(full) } catch (unlinkError) { try { await fsp.unlink(target) } catch { /* ignore */ } throw unlinkError }
  }
  await cleanupEntryDir(dir)
  return { ok: true, id, fileName: path.basename(target), restoredPath: target, size: st.size }
}

export async function purgeQuarantineEntry(base, id) {
  const { full, dir, st } = resolveQuarantineFile(base, id)
  await fsp.rm(full, { force: true })
  await cleanupEntryDir(dir)
  return { ok: true, id, size: st.size }
}
