/**
 * Public, renderer-agnostic download API for other DSH plugins.
 *
 * A plugin receives this object through `ctx.stewardDownloadSdk` (or calls
 * `createStewardSdk(manager, { caller })` with the `stewardDownload` service).
 * It keeps the task queue, directory authorization, checksum checks and
 * progress events on the same code path as the built-in tools.
 */
import { EventEmitter } from 'node:events'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])
const MUTABLE_OPTIONS = ['folder', 'name', 'headers', 'conflict', 'sha256', 'alternateUrls', 'parallelSources', 'clientRequestId', 'connections', 'autoSpeedUp', 'speedLimit', 'rateLimit', 'preserveLastModified']

export class StewardSdkError extends Error {
  constructor(message, code, details = {}) {
    super(message || code || 'STEWARD_SDK_ERROR')
    this.name = 'StewardSdkError'
    this.code = code || 'STEWARD_SDK_ERROR'
    if (details.task) this.task = details.task
    if (details.cause) this.cause = details.cause
  }
}

function splitRequest(urlOrRequest, options) {
  if (typeof urlOrRequest === 'string') return { url: urlOrRequest, options: options || {} }
  if (!urlOrRequest || typeof urlOrRequest !== 'object') throw new StewardSdkError('download() 需要 URL 字符串或 { url, ... }', 'STEWARD_SDK_BAD_REQUEST')
  return { url: urlOrRequest.url, options: Object.assign({}, urlOrRequest) }
}

function managerCall(manager, action, ...args) {
  try { return manager[action](...args) } catch (error) {
    const code = (error && error.code) || 'STEWARD_SDK_' + String(action).toUpperCase()
    throw new StewardSdkError(String(error && error.message ? error.message : error), code, { cause: error })
  }
}

export class StewardSdk extends EventEmitter {
  constructor(manager, { caller = 'dsh-plugin', label = '' } = {}) {
    super()
    if (!manager || typeof manager.submit !== 'function' || typeof manager.snapshot !== 'function') throw new TypeError('createStewardSdk() 需要下载管家 DownloadManager')
    this.manager = manager
    this.caller = String(caller || 'dsh-plugin').trim().slice(0, 48) || 'dsh-plugin'
    this.label = String(label || '').trim().slice(0, 48)
    this.version = 1
    this._forward = (snapshot) => this.emit('task', snapshot)
    if (typeof manager.on === 'function') manager.on('task', this._forward)
  }

  /** Create a namespaced view; every task is labelled with that plugin's name. */
  bind(caller, { label = '' } = {}) {
    if (this._disposed) throw new StewardSdkError('SDK 已释放', 'STEWARD_SDK_DISPOSED')
    return createStewardSdk(this.manager, { caller, label })
  }

  /** Submit immediately and return the public task snapshot (not an internal task object). */
  submit(urlOrRequest, options = {}) {
    if (this._disposed) throw new StewardSdkError('SDK 已释放', 'STEWARD_SDK_DISPOSED')
    const request = splitRequest(urlOrRequest, options)
    if (!request.url || typeof request.url !== 'string') throw new StewardSdkError('缺少下载 URL', 'STEWARD_SDK_BAD_REQUEST')
    const submitted = {}
    for (const key of MUTABLE_OPTIONS) if (request.options[key] !== undefined) submitted[key] = request.options[key]
    const suffix = String(request.options.label || '').trim()
    const originLabel = '插件 SDK · ' + this.caller + (this.label ? ' · ' + this.label : '') + (suffix ? ' · ' + suffix : '')
    submitted.origin = { kind: 'plugin_sdk', label: originLabel.slice(0, 160) }
    const task = managerCall(this.manager, 'submit', request.url, submitted)
    return this.manager.snapshot(task)
  }

  get(taskId) { return this.manager.get(taskId) }
  list() { return this.manager.list() }
  pause(taskId) { return managerCall(this.manager, 'pause', taskId) }
  resume(taskId) { return managerCall(this.manager, 'resume', taskId) }
  async cancel(taskId) { return managerCall(this.manager, 'cancel', taskId) }
  async remove(taskId, { deleteFile = false } = {}) { return managerCall(this.manager, 'remove', taskId, { deleteFile: deleteFile === true }) }

  /** Subscribe to updates for one task; returns an unsubscribe function. */
  watch(taskId, listener) {
    if (typeof listener !== 'function') throw new StewardSdkError('watch() 需要回调函数', 'STEWARD_SDK_BAD_REQUEST')
    const current = this.manager.get(taskId)
    if (current) queueMicrotask(() => { try { listener(current) } catch { /* isolate caller errors */ } })
    const onTask = (snapshot) => { if (snapshot && snapshot.id === taskId) { try { listener(snapshot) } catch { /* isolate caller errors */ } } }
    this.manager.on('task', onTask)
    return () => this.manager.removeListener('task', onTask)
  }

  /**
   * Download and await the final snapshot.
   * `onProgress(snapshot)` is optional; `signal` (AbortSignal) cancels the task.
   * A non-completed terminal state rejects with StewardSdkError carrying `.task`.
   */
  download(urlOrRequest, options = {}) {
    let snapshot
    try { snapshot = this.submit(urlOrRequest, options) } catch (error) { return Promise.reject(error) }
    const request = (urlOrRequest && typeof urlOrRequest === 'object') ? urlOrRequest : (options || {})
    const onProgress = typeof request.onProgress === 'function' ? request.onProgress : (typeof options.onProgress === 'function' ? options.onProgress : null)
    const signal = request.signal || options.signal || null
    const taskId = snapshot.id
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      let abortRequested = false
      const cleanup = () => {
        this.manager.removeListener('task', onTask)
        if (timer) clearTimeout(timer)
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      const inspect = (current) => {
        if (settled || !current) return
        if (onProgress) { try { onProgress(current) } catch { /* isolate UI callback */ } }
        if (!TERMINAL.has(current.status)) return
        if (current.status === 'completed' || current.status === 'skipped') finish(resolve, current)
        else finish(reject, new StewardSdkError(abortRequested ? '下载已被 AbortSignal 取消' : (current.error || ('下载任务' + current.status)), abortRequested ? 'STEWARD_SDK_ABORTED' : (current.errorCode || 'STEWARD_SDK_' + String(current.status).toUpperCase()), { task: current }))
      }
      const onTask = (next) => { if (next && next.id === taskId) inspect(next) }
      const onAbort = () => {
        if (settled) return
        abortRequested = true
        Promise.resolve(this.manager.cancel(taskId)).then((task) => {
          const current = task || this.manager.get(taskId)
          finish(reject, new StewardSdkError('下载已被 AbortSignal 取消', 'STEWARD_SDK_ABORTED', { task: current }))
        }, (error) => finish(reject, new StewardSdkError(String(error && error.message ? error.message : error), 'STEWARD_SDK_ABORTED', { cause: error, task: this.manager.get(taskId) })))
      }
      this.manager.on('task', onTask)
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
      }
      inspect(this.manager.get(taskId) || snapshot)
      const timeoutMs = Number(request.timeoutMs || options.timeoutMs || 0)
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(reject, new StewardSdkError('等待下载超时；任务仍保留在下载管家队列中', 'STEWARD_SDK_TIMEOUT', { task: this.manager.get(taskId) })), Math.min(timeoutMs, 0x7fffffff))
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  }

  dispose() {
    if (this._disposed) return
    this._disposed = true
    this.manager.removeListener('task', this._forward)
  }
}

export function createStewardSdk(manager, options) {
  return new StewardSdk(manager, options)
}
