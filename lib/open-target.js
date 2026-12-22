/**
 * Resolve and open a Steward task's file/folder.
 * Windows uses open.ps1 to open via ShellExecute and reveal the file in Explorer.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)
export const OPEN_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'open.ps1')
export const OPEN_WHAT = new Set(['file', 'folder', 'reveal'])

function httpError(message, statusCode) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

export function resolveOpenTarget(manager, id, what = 'folder', options = {}) {
  const exists = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync
  const isFile = typeof options.isFileSync === 'function' ? options.isFileSync : (candidate) => {
    try { return fs.statSync(candidate).isFile() } catch { return false }
  }
  if (!OPEN_WHAT.has(what)) throw httpError('what 必须是 file、folder 或 reveal', 400)
  if (typeof id !== 'string' || id.trim() === '') throw httpError('缺少任务 ID', 400)
  const task = manager && typeof manager.get === 'function' ? manager.get(id.trim()) : null
  if (!task) throw httpError('任务不存在：' + id, 404)

  const completed = task.status === 'completed'
  const partialExists = task.partialExists === true
  const file = task.filePath ? String(task.filePath) : ''
  const missingFinalFile = file === '' || !isFile(file)
  if (what === 'folder') {
    if (completed && missingFinalFile && !partialExists) throw httpError('下载文件已被删除或移动，无法打开所在文件夹：' + (file || '(未记录)'), 404)
    if (!completed && !partialExists) {
      const reason = task.status === 'failed'
        ? '下载失败，没有找到残留或可查看的文件，无法打开所在文件夹'
        : '下载尚未完成，没有找到临时文件，无法打开所在文件夹'
      throw httpError(reason, 409)
    }
    const folder = task.folder ? String(task.folder) : (task.filePath ? path.dirname(String(task.filePath)) : (task.partPath ? path.dirname(String(task.partPath)) : ''))
    if (folder === '' || !exists(folder)) throw httpError('目录不存在：' + (folder || '(未记录)'), 404)
    return folder
  }

  if (!completed) {
    const reason = task.status === 'failed'
      ? '下载失败，没有已完成的文件，无法打开或定位'
      : '下载尚未完成，没有已完成的文件，无法打开或定位'
    throw httpError(reason, 409)
  }
  if (missingFinalFile) throw httpError('下载文件已被删除或移动，无法' + (what === 'reveal' ? '定位' : '打开') + '：' + (file || '(未记录)'), 404)
  return file
}

function commandError(error) {
  const raw = error && (error.stderr || error.stdout || error.message) ? String(error.stderr || error.stdout || error.message) : String(error)
  return raw.replace(/^error:\s*/i, '').trim()
}

/** Open a folder, reveal a file in the file manager, or open a file with the default app. */
export async function openWithDefaultApp(what, target, options = {}) {
  const platform = options.platform || process.platform
  const exec = typeof options.execFile === 'function' ? options.execFile : execFileAsync
  let command
  let args
  if (platform === 'win32') {
    command = options.powershell || 'powershell.exe'
    args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', options.script || OPEN_SCRIPT, '-Mode', what, '-Path', target]
  } else if (platform === 'darwin') {
    command = 'open'
    args = what === 'reveal' ? ['-R', target] : [target]
  } else {
    command = 'xdg-open'
    args = [what === 'file' ? target : (what === 'reveal' ? path.dirname(target) : target)]
  }
  try {
    await exec(command, args, { windowsHide: true, timeout: options.timeoutMs || 15000 })
    return { ok: true, via: platform === 'win32' ? 'powershell-open.ps1' : command }
  } catch (error) {
    throw httpError('打开失败：' + commandError(error), 500)
  }
}
