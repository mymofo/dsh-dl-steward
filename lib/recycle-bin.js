/**
 * Move downloaded files to the Windows Recycle Bin.
 *
 * Cleanup has exactly one destination: the system Recycle Bin. If the
 * Recycle Bin command fails, is unsupported, or the source file is still
 * present afterwards, the operation fails and leaves the file untouched.
 * Legacy quarantine helpers below are retained only to recover or purge
 * entries created by older versions; new cleanup never writes there.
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
export const META_NAME = '.steward-quarantine.json'

function errorText(error) {
  const raw = error && (error.stderr || error.stdout || error.message) ? String(error.stderr || error.stdout || error.message) : String(error)
  return raw.replace(/^error:\s*/i, '').trim().slice(0, 300)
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

const UNSUPPORTED_ERROR = '当前系统不支持系统回收站清理（仅支持 Windows）'

/**
 * @param {string} filePath absolute downloaded file path
 * @param {{ platform?: string, powershell?: string, script?: string, execFile?: Function, timeoutMs?: number }} options
 */
export async function moveFileToRecycleBin(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('缺少要清理的文件路径')
  const platform = options.platform || process.platform
  if (platform !== 'win32') {
    return { ok: false, via: 'recycle', path: filePath, error: UNSUPPORTED_ERROR }
  }
  if (!fs.existsSync(filePath)) {
    return { ok: false, via: 'recycle', path: filePath, error: '原文件不存在，无法移入系统回收站' }
  }
  try {
    const exec = typeof options.execFile === 'function' ? options.execFile : execFileAsync
    await exec(options.powershell || 'powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', options.script || RECYCLE_SCRIPT, '-Path', filePath,
    ], { windowsHide: true, timeout: options.timeoutMs || 20000 })
    if (fs.existsSync(filePath)) {
      return { ok: false, via: 'recycle', path: filePath, error: '回收站操作后原文件仍存在' }
    }
    return { ok: true, via: 'recycle', path: filePath }
  } catch (error) {
    return { ok: false, via: 'recycle', path: filePath, error: errorText(error) || '移入系统回收站失败' }
  }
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
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim()
  if (text === '') return map
  try {
    const parsed = JSON.parse(text)
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (row && typeof row.path === 'string') map.set(path.resolve(row.path), { ok: row.ok === true, error: row.error ? String(row.error) : '' })
    }
  } catch { /* no row means the file is reported as unconfirmed, never silently removed */ }
  return map
}

/**
 * Move several files with one PowerShell startup on Windows. Per-file failures
 * stay failures: the source file is left untouched and every item gets its own
 * explicit error. Returns results in the same order as `files`.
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
      return [{ ok: false, via: 'recycle', path: item.filePath, error: errorText(error) || '移入系统回收站失败' }]
    }
  }
  const platform = options.platform || process.platform
  if (platform !== 'win32') {
    return items.map((item) => ({ ok: false, via: 'recycle', path: item.filePath, error: UNSUPPORTED_ERROR }))
  }
  const exec = typeof options.execFile === 'function' ? options.execFile : execFileAsync
  const results = new Array(items.length)
  let batchMap = new Map()
  let batchError = ''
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
    batchError = errorText(error) || '回收站脚本执行失败'
  } finally {
    if (tempDir) { try { await fsp.rm(tempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (batchError) {
      results[i] = { ok: false, via: 'recycle', path: item.filePath, error: batchError }
      continue
    }
    const row = batchMap.get(path.resolve(item.filePath))
    if (!row) {
      results[i] = { ok: false, via: 'recycle', path: item.filePath, error: '回收站脚本未确认该文件' }
      continue
    }
    if (!row.ok) {
      results[i] = { ok: false, via: 'recycle', path: item.filePath, error: row.error || '回收站操作失败' }
      continue
    }
    if (fs.existsSync(item.filePath)) {
      results[i] = { ok: false, via: 'recycle', path: item.filePath, error: '回收站操作后原文件仍存在' }
      continue
    }
    results[i] = { ok: true, via: 'recycle', path: item.filePath }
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

/** Legacy entries only (created by versions before 0.5.2). */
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

/** Parse a Windows Recycle Bin `$I*` metadata file into original path/size/deletion time. */
export function parseRecycleBinInfo(buffer) {
  if (!buffer || buffer.length < 28) return null
  const version = Number(buffer.readBigUInt64LE(0))
  if (version !== 1 && version !== 2) return null
  const size = Number(buffer.readBigInt64LE(8))
  const fileTime = buffer.readBigInt64LE(16)
  const unixMs = Number(fileTime / 10000n - 11644473600000n)
  if (!Number.isFinite(unixMs) || unixMs <= 0) return null
  let originalPath = buffer.subarray(28).toString('utf16le')
  const nul = originalPath.indexOf('\u0000')
  if (nul >= 0) originalPath = originalPath.slice(0, nul)
  originalPath = originalPath.trim()
  if (!originalPath || !path.isAbsolute(originalPath)) return null
  return { version, size: Number.isFinite(size) && size >= 0 ? size : 0, deletedAt: new Date(unixMs).toISOString(), originalPath }
}

function recycleBinVolumes(options = {}) {
  if (Array.isArray(options.volumes)) return options.volumes.map((item) => String(item))
  if (options.volume) return [String(options.volume)]
  const volumes = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = letter + ':\\$Recycle.Bin'
    try { if (fs.existsSync(root)) volumes.push(root) } catch { /* ignore unreadable drive */ }
  }
  return volumes
}

/** Enumerate the current user's accessible Windows Recycle Bin items by parsing `$I` metadata. */
export function listSystemRecycleBin(options = {}) {
  const platform = options.platform || process.platform
  if (platform !== 'win32') return []
  const out = []
  for (const volume of recycleBinVolumes(options)) {
    let sids = []
    try { sids = fs.readdirSync(volume, { withFileTypes: true }) } catch { continue }
    for (const sid of sids) {
      if (!sid.isDirectory()) continue
      const dir = path.join(volume, sid.name)
      let names = []
      try { names = fs.readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (!/^\$I/i.test(name)) continue
        const metaPath = path.join(dir, name)
        const binPath = path.join(dir, '$R' + name.slice(2))
        try {
          const st = fs.lstatSync(metaPath)
          if (!st.isFile() || st.size < 28) continue
          const info = parseRecycleBinInfo(fs.readFileSync(metaPath))
          if (!info) continue
          const dataStat = fs.lstatSync(binPath)
          out.push({
            binPath, metaPath, originalPath: path.resolve(info.originalPath),
            fileName: path.basename(info.originalPath), size: dataStat.size, deletedAt: info.deletedAt,
          })
        } catch { /* item vanished or inaccessible */ }
      }
    }
  }
  out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
  return out
}

function assertRecycleBinEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new Error('回收站条目无效')
  const binPath = path.resolve(String(entry.binPath || ''))
  const metaPath = path.resolve(String(entry.metaPath || ''))
  const originalPath = path.resolve(String(entry.originalPath || ''))
  const dir = path.dirname(binPath)
  if (path.dirname(metaPath).toLowerCase() !== dir.toLowerCase()) throw new Error('回收站条目元数据不匹配')
  if (!/^\$R/i.test(path.basename(binPath)) || !/^\$I/i.test(path.basename(metaPath))) throw new Error('回收站条目路径无效')
  if (!/(^|[\\/])\$Recycle\.Bin([\\/]|$)/i.test(binPath)) throw new Error('回收站条目不在系统回收站内')
  if (!path.isAbsolute(originalPath) || isInside(dir, originalPath)) throw new Error('回收站条目原始路径无效')
  return { binPath, metaPath, originalPath, dir }
}

export async function restoreRecycleBinEntry(entry, options = {}) {
  const { binPath, metaPath, originalPath } = assertRecycleBinEntry(entry)
  if (options.platform && options.platform !== 'win32') throw new Error(UNSUPPORTED_ERROR)
  if (targetExists(originalPath)) {
    const error = new Error('原位置已有同名文件，未覆盖：' + path.basename(originalPath))
    error.code = 'STEWARD_RESTORE_CONFLICT'
    throw error
  }
  const st = await fsp.lstat(binPath)
  if (!st.isFile()) throw new Error('回收站条目不是普通文件')
  await fsp.mkdir(path.dirname(originalPath), { recursive: true })
  await fsp.rename(binPath, originalPath)
  try { await fsp.unlink(metaPath) } catch { /* metadata cleanup is best-effort */ }
  return { ok: true, restoredPath: originalPath, fileName: path.basename(originalPath), size: st.size }
}

export async function purgeRecycleBinEntry(entry, options = {}) {
  const { binPath, metaPath } = assertRecycleBinEntry(entry)
  if (options.platform && options.platform !== 'win32') throw new Error(UNSUPPORTED_ERROR)
  let size = 0
  try { size = (await fsp.lstat(binPath)).size } catch { /* already removed */ }
  await fsp.rm(binPath, { force: true })
  try { await fsp.rm(metaPath, { force: true }) } catch { /* metadata cleanup is best-effort */ }
  return { ok: true, size }
}
