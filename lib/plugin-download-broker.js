import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * dsh-drawai (and other plugins that know the GHD broker contract) ask the
 * host for a file download through this process-wide symbol. Providing the
 * same v1 contract lets Steward own those downloads without forking the other
 * plugin: the task goes through Steward's queue, persistence, progress UI and
 * file placement rules, while the caller receives the same result shape.
 */
export const GHD_BROKER_SYMBOL = Symbol.for('dsh.ghd-download-broker.v1')
export const BROKER_PROVIDER = 'dsh-dl-steward'
export const BROKER_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
export const BROKER_MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

function brokerError(message, code, extra = {}) {
  const error = new Error(message)
  error.name = 'GhdBrokerError'
  error.code = code
  Object.assign(error, extra)
  return error
}

function brokerAbortError(reason) {
  if (reason && reason.name === 'AbortError' && reason.code === 'ABORT_ERR') return reason
  const cause = reason instanceof Error ? reason : new Error(reason ? String(reason) : '下载已取消')
  const error = new Error(cause.message || '下载已取消')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  error.cause = cause
  return error
}

function timeoutFrom(request) {
  const raw = request.timeoutMs ?? process.env.DSH_STEWARD_BROKER_TIMEOUT_MS
  const parsed = Number(raw)
  if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(parsed) && parsed > 0) {
    return Math.max(1, Math.min(BROKER_MAX_TIMEOUT_MS, Math.floor(parsed)))
  }
  return BROKER_DEFAULT_TIMEOUT_MS
}

function brokerProgress(snapshot) {
  return Object.freeze({
    phase: snapshot.status,
    taskId: snapshot.id,
    status: snapshot.status,
    receivedBytes: Number(snapshot.received) || 0,
    totalBytes: snapshot.size == null ? null : Number(snapshot.size) || 0,
    progress: snapshot.progress == null ? null : Number(snapshot.progress),
    speed: Number(snapshot.speed) || 0,
    eta: snapshot.eta == null ? null : Number(snapshot.eta),
  })
}

async function discardTask(manager, taskId, deleteFile = true) {
  try { await manager.remove(taskId, { deleteFile }) } catch { /* task may already be gone */ }
}

function defaultAuthorizedRoots() {
  const configured = String(process.env.DRAWAI_FFMPEG_DIR || '').trim()
  return [configured ? path.resolve(configured) : path.join(os.homedir(), '.dsh', 'drawai-ffmpeg')]
}

function realPathLoose(value) {
  let current = path.resolve(String(value || ''))
  const tail = []
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    tail.unshift(path.basename(current))
    current = parent
  }
  let real = current
  try { real = fs.realpathSync.native(current) } catch { /* keep the existing lexical ancestor */ }
  return path.join(real, ...tail)
}

function normalizeAuthorizedRoots(manager, options) {
  const input = options && options.authorizedRoots !== undefined ? options.authorizedRoots : defaultAuthorizedRoots()
  if (!Array.isArray(input) || input.length === 0 || input.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw brokerError('插件下载代理需要显式的授权目录', 'GHD_BAD_DESTINATION')
  }
  const roots = []
  for (const item of input) {
    const resolved = path.resolve(item.trim())
    let canonical = resolved
    try {
      const registered = manager.registerInternalRoot(resolved)
      if (typeof registered === 'string' && registered.trim() !== '') canonical = path.resolve(registered)
    } catch (error) {
      throw brokerError('无法授权插件下载代理目录：' + (error?.message || String(error)), 'GHD_BAD_DESTINATION', { cause: error })
    }
    if (!roots.includes(canonical)) roots.push(canonical)
  }
  return roots
}

function isInsideRoots(target, roots) {
  return roots.some((root) => {
    const rel = path.relative(root, target)
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
  })
}

export function createPluginDownloadBroker(manager, options = {}) {
  // Registration happens once, from an explicit host allowlist. A broker call
  // must never be able to authorize an arbitrary path merely by asking for it.
  const authorizedRoots = normalizeAuthorizedRoots(manager, options)
  return Object.freeze({
    version: 1,
    provider: BROKER_PROVIDER,
    async download(request = {}) {
      if (!request || typeof request !== 'object') throw brokerError('下载请求必须是对象', 'GHD_BAD_REQUEST')
      if (typeof request.url !== 'string' || request.url.trim() === '') throw brokerError('缺少下载地址', 'GHD_BAD_REQUEST')
      if (typeof request.to !== 'string' || request.to.trim() === '') throw brokerError('缺少目标文件路径', 'GHD_BAD_DESTINATION')
      if (request.headers !== undefined && !Array.isArray(request.headers)) throw brokerError('headers 必须是字符串数组', 'GHD_BAD_REQUEST')
      if (request.onProgress !== undefined && typeof request.onProgress !== 'function') throw brokerError('onProgress 必须是函数', 'GHD_BAD_REQUEST')
      const to = realPathLoose(request.to)
      const folder = path.dirname(to)
      const name = path.basename(to)
      if (!name || to === folder) throw brokerError('目标文件路径无效：' + request.to, 'GHD_BAD_DESTINATION')
      const signal = request.signal
      if (signal && signal.aborted) throw brokerAbortError(signal.reason)
      if (manager.disposed) throw brokerError('下载管家当前不可用', 'GHD_BROKER_UNAVAILABLE')

      if (!isInsideRoots(to, authorizedRoots)) throw brokerError('插件下载目标不在宿主预先授权的缓存目录内', 'GHD_BAD_DESTINATION')
      const existedBefore = fs.existsSync(to)
      let task
      try {
        task = manager.submit(request.url.trim(), { folder, name, headers: request.headers || [], conflict: 'overwrite', origin: { kind: 'plugin_broker', label: 'DrawAI / 插件 ghdDownload' } })
      } catch (error) {
        throw brokerError(String(error?.message || error), error?.code || 'GHD_SUBMIT_FAILED', { cause: error })
      }
      const taskId = task.id

      let lastProgressKey = ''
      let settle
      const terminal = new Promise((resolve) => { settle = resolve })
      const notify = (snapshot) => {
        if (request.onProgress) {
          const progress = brokerProgress(snapshot)
          const key = [progress.phase, progress.receivedBytes, progress.totalBytes, progress.speed].join('|')
          if (key !== lastProgressKey) {
            lastProgressKey = key
            try { request.onProgress(progress) } catch { /* observer must not break downloads */ }
          }
        }
        if (TERMINAL.has(snapshot.status)) settle(snapshot)
      }
      const onTask = (snapshot) => { if (snapshot.id === taskId) notify(snapshot) }
      manager.on('task', onTask)
      let current = manager.get(taskId)
      if (current) notify(current)

      let abortResolve
      const onAbort = () => { abortResolve({ aborted: true }) }
      const aborted = signal ? new Promise((resolve) => {
        abortResolve = resolve
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }) : new Promise(() => {})
      const timeoutMs = timeoutFrom(request)
      let timeoutHandle
      const timedOut = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
        timeoutHandle.unref?.()
      })
      let outcome
      try {
        outcome = await Promise.race([
          terminal.then((snapshot) => ({ snapshot })),
          aborted.then(() => ({ aborted: true })),
          timedOut.then(() => ({ timedOut: true })),
        ])
      } finally {
        clearTimeout(timeoutHandle)
        manager.off('task', onTask)
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      if (outcome.snapshot) {
        const snapshot = outcome.snapshot
        if (snapshot.status === 'completed') {
          let stat
          try { stat = fs.statSync(to) } catch { /* reported below */ }
          if (!stat || !stat.isFile()) {
            throw brokerError('下载完成但目标文件不存在：' + to, 'GHD_OUTPUT_MISSING', { taskId, status: snapshot.status })
          }
          return { ok: true, taskId, status: 'completed', path: to, name, outputFolder: folder, bytes: stat.size }
        }
        if (snapshot.status === 'cancelled') {
          throw brokerAbortError('下载已取消')
        }
        const detail = [snapshot.errorCode, snapshot.error].filter(Boolean).join('：')
        await discardTask(manager, taskId, !existedBefore)
        throw brokerError(detail || '插件下载失败', 'GHD_DOWNLOAD_FAILED', {
          taskId, status: snapshot.status, details: { code: snapshot.errorCode || '', taskId },
        })
      }

      if (outcome.timedOut) {
        const snapshot = manager.get(taskId)
        if (snapshot && !TERMINAL.has(snapshot.status)) {
          try { await manager.cancel(taskId) } catch { /* completion may have won the race */ }
        }
        const latest = manager.get(taskId)
        if (latest?.status === 'completed') {
          return { ok: true, taskId, status: 'completed', path: to, name, outputFolder: folder, bytes: fs.statSync(to).size }
        }
        await discardTask(manager, taskId, !existedBefore)
        throw brokerError('下载超时（' + timeoutMs + ' ms）', 'GHD_DOWNLOAD_TIMEOUT', { taskId, status: 'cancelled' })
      }

      const snapshot = manager.get(taskId)
      if (snapshot && !TERMINAL.has(snapshot.status)) {
        try { await manager.cancel(taskId) } catch { /* ignore */ }
      }
      await discardTask(manager, taskId, !existedBefore)
      throw brokerAbortError(signal?.reason)
    },
  })
}

/** Install Steward as the process broker, replacing a previous GHD broker if present. */
export function installPluginDownloadBroker(manager, options = {}) {
  const broker = createPluginDownloadBroker(manager, options)
  const hadPrevious = Object.prototype.hasOwnProperty.call(globalThis, GHD_BROKER_SYMBOL)
  const previous = globalThis[GHD_BROKER_SYMBOL]
  globalThis[GHD_BROKER_SYMBOL] = broker
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (globalThis[GHD_BROKER_SYMBOL] !== broker) return
    if (hadPrevious) globalThis[GHD_BROKER_SYMBOL] = previous
    else {
      try { delete globalThis[GHD_BROKER_SYMBOL] } catch { globalThis[GHD_BROKER_SYMBOL] = undefined }
    }
  }
}
