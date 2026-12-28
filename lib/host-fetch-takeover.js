import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { isDirectDownloadUrl, isLoopbackUrl } from './policy.js'

export const HOST_FETCH_STATE = Symbol.for('dsh-dl-steward.host-fetch-takeover.v1')
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const SKIP_HEADERS = new Set([
  'host', 'connection', 'content-length', 'range', 'if-range', 'accept-encoding',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])
const MIME = {
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tgz': 'application/gzip',
  '.tar': 'application/x-tar', '.pdf': 'application/pdf', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.whl': 'application/octet-stream',
  '.7z': 'application/x-7z-compressed', '.exe': 'application/vnd.microsoft.portable-executable',
  '.bin': 'application/octet-stream', '.wasm': 'application/wasm',
}

// These extensions cannot prove that the response is a file by themselves:
// `.so` is also a common API route suffix (for example Bilibili's legacy
// /x/v1/dm/list.so), and data/script suffixes are often served as JSON or XML.
// Such candidates, and URLs matched only by a download-like path/query, are
// verified from the real response before anything is submitted to Steward.
const DEFINITE_DOWNLOAD_EXT = /\.(?:zip|7z|rar|tar|gz|tgz|bz2|xz|zst|lz4|exe|msi|msix|appx|msixbundle|dmg|pkg|deb|rpm|apk|apks|ipa|iso|pdf|docx?|xlsx?|pptx?|epub|mobi|azw3|mp3|flac|wav|aac|ogg|m4a|mp4|mkv|mov|avi|webm|m3u8|torrent|onnx|safetensors|gguf|pt|pth|ckpt|nupkg|vsix|crx|xpi|sqlite|zipx|parquet|parq|arrow|feather|npy|npz|h5|hdf5|tflite|msgpack|mdb|accdb)$/i

function needsResponseProbe(rawUrl) {
  try {
    return !DEFINITE_DOWNLOAD_EXT.test(new URL(rawUrl).pathname)
  } catch { return true }
}

function isStructuredTextType(value) {
  const mime = String(value || '').split(';', 1)[0].trim().toLowerCase()
  return mime === 'application/json' || mime === 'text/json' || mime === 'application/xml'
    || mime === 'text/xml' || mime === 'application/javascript' || mime === 'text/javascript'
    || mime.endsWith('+json') || mime.endsWith('+xml')
}

function looksLikeStructuredText(bytes) {
  let text
  try { text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').trimStart() } catch { return false }
  if (!text) return false
  return text.startsWith('{') || text.startsWith('[') || text.startsWith('<')
}

async function isApiResponse(response) {
  const disposition = String(response.headers.get('content-disposition') || '')
  if (/\battachment\b/i.test(disposition)) return false
  const type = response.headers.get('content-type') || ''
  if (isStructuredTextType(type)) return true
  const mime = type.split(';', 1)[0].trim().toLowerCase()
  // Let the real bytes distinguish mislabelled XML/JSON APIs (the legacy
  // Bilibili endpoint has historically used unusual content types) from a
  // real ELF/PE/archive body. Only an exploratory clone is read; the original
  // Response stays intact for the caller when this turns out to be an API.
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream'
    || mime === 'text/plain' || mime === 'application/x-download') {
    if (!response.body) return false
    const probe = response.clone()
    const reader = probe.body.getReader()
    try {
      const first = await reader.read()
      if (first.done) return false
      const bytes = first.value instanceof Uint8Array ? first.value.subarray(0, 512) : new Uint8Array(first.value).subarray(0, 512)
      return looksLikeStructuredText(bytes)
    } catch { return false } finally {
      // Do not block on cancel: undici's tee may wait for backpressure from
      // the intact original branch when only one side is cancelled.
      try { void reader.cancel().catch(() => {}) } catch { /* ignore */ }
    }
  }
  return false
}

function abortError(reason) {
  const message = reason instanceof Error ? reason.message : (reason ? String(reason) : 'The operation was aborted')
  return new DOMException(message, 'AbortError')
}

function requestDetails(input, init) {
  const isRequest = input && typeof input === 'object' && typeof input.url === 'string'
  const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : (isRequest ? input.url : '')
  if (!rawUrl) return null
  const method = String(init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase()
  if (method !== 'GET') return null
  if (init && init.body !== undefined && init.body !== null) return null
  let url
  try { url = new URL(rawUrl) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  let headers
  try { headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined) ?? {}) } catch { return null }
  if (headers.has('range')) return null
  const signal = init?.signal ?? (isRequest ? input.signal : undefined) ?? null
  return { url: url.href, headers, signal }
}

function headerLines(headers) {
  const lines = []
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase()
    if (SKIP_HEADERS.has(lower) || lower.startsWith('sec-')) continue
    const clean = String(value).replace(/[\r\n]+/g, ' ').trim()
    if (clean) lines.push(name + ': ' + clean)
  }
  return lines.slice(0, 32)
}

function responseFromFile(snapshot, url) {
  const filePath = snapshot.filePath
  let stat
  try { stat = fs.statSync(filePath) } catch { /* handled below */ }
  if (!stat || !stat.isFile()) {
    const error = new Error('下载完成但文件不存在：' + filePath)
    error.code = 'STEWARD_OUTPUT_MISSING'
    throw error
  }
  const headers = new Headers()
  headers.set('content-length', String(stat.size))
  headers.set('content-type', MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream')
  headers.set('x-steward-task-id', snapshot.id)
  const nodeBody = fs.createReadStream(filePath)
  const response = new Response(Readable.toWeb(nodeBody), { status: 200, statusText: 'OK', headers })
  try { Object.defineProperty(response, 'url', { value: url, configurable: true }) } catch { /* native Response.url remains empty */ }
  return response
}

async function downloadThroughManager(manager, details, allowLoopback) {
  if (!isDirectDownloadUrl(details.url)) return null
  if (!allowLoopback && isLoopbackUrl(details.url)) return null
  if (details.signal?.aborted) throw abortError(details.signal.reason)
  let task
  try {
    task = manager.submit(details.url, {
      folder: manager.defaultDir,
      headers: headerLines(details.headers),
      conflict: 'keepBoth',
      origin: { kind: 'host_fetch', label: '宿主 fetch 直链' },
    })
  } catch (error) {
    // A URL that Steward's policy rejects must surface as a real failure, not
    // silently fall through to the host's own fetch (which would bypass the
    // download guard). Non-download API URLs never reach this branch.
    throw error
  }
  const taskId = task.id
  let onTask
  let onAbort
  let abortResolve
  const terminal = new Promise((resolve) => {
    onTask = (snapshot) => { if (snapshot.id === taskId && TERMINAL.has(snapshot.status)) resolve(snapshot) }
  })
  manager.on('task', onTask)
  const aborted = details.signal ? new Promise((resolve) => {
    abortResolve = () => resolve({ aborted: true })
    if (details.signal.aborted) abortResolve()
    else details.signal.addEventListener('abort', abortResolve, { once: true })
  }) : new Promise(() => {})
  try {
    let current = manager.get(taskId)
    if (!current) throw Object.assign(new Error('任务已被移除'), { code: 'STEWARD_TASK_REMOVED' })
    if (!TERMINAL.has(current.status)) {
      const outcome = await Promise.race([terminal.then((snapshot) => ({ snapshot })), aborted.then(() => ({ aborted: true }))])
      if (outcome.aborted) {
        const latest = manager.get(taskId)
        if (latest && !TERMINAL.has(latest.status)) {
          try { await manager.cancel(taskId) } catch { /* ignore */ }
        }
        const after = manager.get(taskId)
        if (after && !['completed', 'failed'].includes(after.status)) {
          try { await manager.remove(taskId, { deleteFile: true }) } catch { /* ignore */ }
        }
        throw abortError(details.signal?.reason)
      }
      current = outcome.snapshot
    }
    if (current.status === 'completed') return responseFromFile(current, details.url)
    if (current.status === 'cancelled') {
      const error = new Error('下载已取消')
      error.name = 'AbortError'
      error.code = 'STEWARD_CANCELLED'
      throw error
    }
    const error = new Error(current.error || '下载管家下载失败')
    error.code = current.errorCode || 'STEWARD_FETCH_FAILED'
    error.taskId = taskId
    throw error
  } finally {
    manager.off('task', onTask)
    if (details.signal && abortResolve) details.signal.removeEventListener('abort', abortResolve)
  }
}

/**
 * Host plugins commonly use globalThis.fetch directly for built-in runtime
 * downloads. Only GETs that look like direct file downloads are taken over;
 * JSON/API calls, uploads, range requests, loopback and non-HTTP schemes
 * continue to the original fetch untouched. The returned Response is backed
 * by the completed local file, so existing response.arrayBuffer()/blob()/
 * bytes()/stream consumers keep working.
 */
export function installHostFetchTakeover(manager, options = {}) {
  const original = globalThis.fetch
  if (typeof original !== 'function') return () => {}
  if (globalThis[HOST_FETCH_STATE]?.active) return () => {}
  const state = { active: true, manager, allowLoopback: options.allowLoopback === true }
  const wrapper = async function stewardHostFetch(input, init) {
    const details = requestDetails(input, init)
    if (state.manager && details) {
      const candidate = isDirectDownloadUrl(details.url) && (state.allowLoopback || !isLoopbackUrl(details.url))
      if (candidate && needsResponseProbe(details.url)) {
        if (details.signal?.aborted) throw abortError(details.signal.reason)
        // Let the real request decide whether this is an API call. Failed
        // HTTP responses (for example a JSON 404) stay native as well: only
        // a successful binary/file response is handed to Steward.
        const nativeResponse = await original.apply(this, arguments)
        if (!nativeResponse.ok || await isApiResponse(nativeResponse)) return nativeResponse
        try { void nativeResponse.body?.cancel().catch(() => {}) } catch { /* ignore */ }
      }
      const response = await downloadThroughManager(state.manager, details, state.allowLoopback)
      if (response) return response
    }
    return original.apply(this, arguments)
  }
  Object.defineProperty(wrapper, '__stewardFetchTakeover', { value: true })
  globalThis.fetch = wrapper
  globalThis[HOST_FETCH_STATE] = state
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    state.active = false
    state.manager = null
    if (globalThis[HOST_FETCH_STATE] === state) {
      try { delete globalThis[HOST_FETCH_STATE] } catch { globalThis[HOST_FETCH_STATE] = undefined }
    }
    if (globalThis.fetch === wrapper) globalThis.fetch = original
  }
}
