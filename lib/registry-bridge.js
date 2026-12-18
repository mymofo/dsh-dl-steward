/**
 * Local npm registry bridge used while pnpm installs a plugin bundle.
 *
 * pnpm talks to this loopback-only registry instead of the configured upstream
 * registry. Package metadata is proxied with every dist.tarball rewritten to
 * its canonical path under this loopback registry; when pnpm requests a
 * tarball, Steward downloads it through DownloadManager and the bridge serves the
 * cached bytes back.
 *
 * The canonical path matters: pnpm omits `resolution.tarball` from
 * pnpm-lock.yaml when a tarball URL is the standard `<registry>/<name>/-/...`
 * URL for the registry it installed from. A token URL is not canonical, so it
 * used to leak the temporary loopback address into the profile lockfile.
 */
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { sanitizeFileName } from './downloader.js'

const PREFIX = '/r/'
const MAX_METADATA_BYTES = 64 * 1024 * 1024
const MAX_TOKENS = 20000
const DEFAULT_METADATA_TIMEOUT_MS = 12000
const DEFAULT_METADATA_BACKOFF_MS = 60000

export function normalizeRegistryUrl(input) {
  let value = String(input == null ? '' : input).trim()
  if (value === '') value = 'https://registry.npmjs.org/'
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = 'https://' + value
  let u
  try { u = new URL(value) } catch { throw new Error('无效的 npm registry 地址：' + value) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('npm registry 只支持 http/https：' + value)
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  u.search = ''
  u.hash = ''
  return u.toString()
}

function encodeRegistryBase(upstream) {
  return Buffer.from(upstream, 'utf8').toString('base64url')
}

function decodeRegistryBase(encoded) {
  return normalizeRegistryUrl(Buffer.from(String(encoded || ''), 'base64url').toString('utf8'))
}

/**
 * Return the registry-relative tarball path pnpm expects for this package
 * version, or null when the metadata cannot be represented canonically.
 * Mirrors pnpm's getNpmTarballUrl(): the filename uses the unscoped package
 * name and the version without semver build metadata.
 */
function canonicalTarballPath(packageName, version) {
  if (typeof packageName !== 'string' || typeof version !== 'string') return null
  const name = packageName
  let shortName = name
  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    if (slash <= 1 || slash !== name.lastIndexOf('/') || slash === name.length - 1) return null
    shortName = name.slice(slash + 1)
  } else if (name === '' || name.includes('/')) {
    return null
  }
  const bareVersion = version.replace(/\+.*$/, '')
  if (!shortName || !bareVersion) return null
  return name + '/-/' + shortName + '-' + bareVersion + '.tgz'
}

function tarballFileName(url) {
  try {
    const u = new URL(url)
    let name = decodeURIComponent(path.posix.basename(u.pathname)) || 'package.tgz'
    if (/\.tar\.gz$/i.test(name)) name = name.replace(/\.tar\.gz$/i, '.tgz')
    else if (!/\.(?:tgz|tar)$/i.test(name)) name += '.tgz'
    return sanitizeFileName(name)
  } catch { return 'package.tgz' }
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  if (res.headersSent) { try { res.destroy() } catch { /* ignore */ } return }
  res.statusCode = status
  res.setHeader('content-type', contentType)
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/**
 * Start one loopback npm registry bridge for a fixed upstream registry.
 * options: { manager, download, registry, cacheDir?, timeoutMs? }
 * download(manager, request, { cacheDir, timeoutMs }) => path to downloaded file
 */
export function createRegistryBridge(options = {}) {
  const manager = options.manager
  const download = options.download
  if (typeof download !== 'function') throw new Error('registry bridge 需要 download 函数')
  const upstream = normalizeRegistryUrl(options.registry)
  const upstreamUrl = new URL(upstream)
  const cacheDir = options.cacheDir || path.join(os.homedir(), '.dsh', 'dl-steward', 'plugin-cache')
  const timeoutMs = Math.max(30000, Math.min(1800000, Number(options.timeoutMs) || 600000))
  // A metadata request must finish within one request budget, not merely emit
  // a byte every 30 seconds. pnpm waits on the complete metadata document while
  // verifying its lockfile; a trickling upstream used to turn that into a
  // multi-minute stall before pnpm's own retry/timeout logic kicked in.
  const metadataTimeoutMs = Math.max(20, Math.min(120000, Number(options.metadataTimeoutMs) || DEFAULT_METADATA_TIMEOUT_MS))
  const metadataBackoffMs = Math.max(0, Number(options.metadataBackoffMs ?? DEFAULT_METADATA_BACKOFF_MS))
  const configuredFallbacks = Array.isArray(options.metadataFallbacks)
    ? options.metadataFallbacks.filter((value) => typeof value === 'string' && value.trim() !== '')
    // Never send private registry package names to a public mirror. The public
    // npm registry is mirrored by npmmirror, so only this well-known pair uses
    // the built-in metadata fallback.
    : upstream === 'https://registry.npmjs.org/' ? ['https://registry.npmmirror.com/'] : []
  const metadataFallbacks = configuredFallbacks
    .map((value) => normalizeRegistryUrl(value))
    .filter((value, index, list) => value !== upstream && list.indexOf(value) === index)
  let primaryMetadataUnavailableUntil = 0

  const tokens = new Map()
  const canonicalTarballs = new Map()
  const jobs = new Map()
  const sockets = new Set()
  let server = null
  let starting = null
  let origin = ''
  let localUrl = ''

  function rewriteMetadata(meta, sourceRegistry = upstream) {
    if (!meta || typeof meta !== 'object') return 0
    const versions = meta.versions && typeof meta.versions === 'object' ? meta.versions : {}
    let count = 0
    if (!localUrl) return 0
    for (const [versionKey, manifest] of Object.entries(versions)) {
      const dist = manifest && typeof manifest === 'object' ? manifest.dist : null
      if (!dist || typeof dist.tarball !== 'string' || dist.tarball === '') continue
      try {
        const abs = new URL(dist.tarball, sourceRegistry).toString()
        const parsed = new URL(abs)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
        const packageName = typeof manifest.name === 'string' && manifest.name ? manifest.name : meta.name
        const version = typeof manifest.version === 'string' && manifest.version ? manifest.version : versionKey
        const tarballPath = canonicalTarballPath(packageName, version)
        // Never hand pnpm a non-canonical loopback URL: leave unusual metadata
        // pointing at the upstream registry instead of risking another leak.
        if (!tarballPath) continue
        const canonicalUrl = new URL(localUrl + tarballPath)
        const canonicalPath = canonicalUrl.pathname
        const token = crypto.randomBytes(18).toString('hex')
        const fileName = tarballFileName(abs)
        tokens.set(token, { url: abs, fileName, canonicalPath })
        canonicalTarballs.set(canonicalPath, token)
        while (tokens.size > MAX_TOKENS) {
          const oldest = tokens.keys().next().value
          const oldEntry = tokens.get(oldest)
          tokens.delete(oldest)
          jobs.delete(oldest)
          if (oldEntry && oldEntry.canonicalPath && canonicalTarballs.get(oldEntry.canonicalPath) === oldest) {
            canonicalTarballs.delete(oldEntry.canonicalPath)
          }
        }
        dist.tarball = canonicalUrl.toString()
        count += 1
      } catch { /* leave this tarball URL untouched */ }
    }
    return count
  }

  function metadataUrl(registry, pkgPath, search) {
    const target = new URL(registry)
    target.pathname = new URL(registry).pathname.replace(/\/+$/, '') + pkgPath
    target.search = search || ''
    return target
  }

  function metadataError(message, code) {
    const error = new Error(message)
    error.code = code
    return error
  }

  /**
   * Read one complete metadata response with an absolute deadline. The old
   * implementation used only socket idle time plus buffered the body before
   * replying, so a slow trickle could hold pnpm hostage indefinitely. The
   * timer here covers response headers *and* body and is cleared on every
   * success, error, or client abort.
   */
  function fetchMetadata(req, res, target, sendAuthorization) {
    return new Promise((resolve, reject) => {
      const lib = target.protocol === 'https:' ? https : http
      const headers = {
        accept: req.headers.accept || 'application/json',
        'accept-encoding': 'identity',
        'user-agent': req.headers['user-agent'] || 'steward-npm-registry-bridge',
      }
      if (sendAuthorization && typeof req.headers.authorization === 'string' && req.headers.authorization) {
        headers.authorization = req.headers.authorization
      }
      let upReq
      let upRes = null
      let settled = false
      let timer = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        timer = null
        res.removeListener('close', onClientClose)
      }
      const finish = (error, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve(value)
      }
      const fail = (error) => {
        if (settled) return
        try { upRes && upRes.destroy() } catch { /* ignore */ }
        try { upReq && upReq.destroy() } catch { /* ignore */ }
        finish(error)
      }
      const onClientClose = () => {
        if (!res.writableEnded) fail(metadataError('client closed metadata request', 'STEWARD_METADATA_CLIENT_CLOSED'))
      }
      res.once('close', onClientClose)
      timer = setTimeout(() => fail(metadataError('upstream metadata deadline exceeded (' + metadataTimeoutMs + ' ms)', 'STEWARD_METADATA_TIMEOUT')), metadataTimeoutMs)
      try { upReq = lib.request(target, { method: 'GET', headers }) } catch (error) {
        finish(metadataError('Upstream request failed: ' + error.message, 'STEWARD_METADATA_NETWORK'))
        return
      }
      upReq.on('error', (error) => finish(metadataError('Upstream metadata error: ' + error.message, 'STEWARD_METADATA_NETWORK')))
      upReq.on('response', (incoming) => {
        upRes = incoming
        const status = incoming.statusCode || 502
        const responseHeaders = incoming.headers || {}
        const chunks = []
        let size = 0
        incoming.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_METADATA_BYTES) {
            fail(metadataError('metadata too large', 'STEWARD_METADATA_TOO_LARGE'))
            return
          }
          chunks.push(chunk)
        })
        incoming.on('error', (error) => finish(metadataError('Upstream metadata stream error: ' + error.message, 'STEWARD_METADATA_NETWORK')))
        incoming.on('end', () => finish(null, { status, headers: responseHeaders, body: Buffer.concat(chunks) }))
      })
      upReq.end()
    })
  }

  async function proxyMetadata(req, res, target, pkgPath, search) {
    const fallbacks = metadataFallbacks.map((registry) => ({ registry, target: metadataUrl(registry, pkgPath, search) }))
    const now = Date.now()
    // After one confirmed upstream failure, skip the known-slow primary for a
    // short cooling window. This avoids paying the deadline once per package
    // while pnpm checks a large lockfile.
    const primaryCoolingDown = now < primaryMetadataUnavailableUntil
    const candidates = [{ registry: upstream, target, sendAuthorization: true, primary: true }, ...fallbacks.map((item) => ({ ...item, sendAuthorization: false, primary: false }))]
    if (primaryCoolingDown && fallbacks.length > 0) candidates.sort((a, b) => Number(a.primary) - Number(b.primary))
    let lastError = null
    let lastStatus = 0
    for (const candidate of candidates) {
      let result
      try {
        result = await fetchMetadata(req, res, candidate.target, candidate.sendAuthorization)
      } catch (error) {
        if (error && error.code === 'STEWARD_METADATA_CLIENT_CLOSED') return
        lastError = error
        if (candidate.primary) primaryMetadataUnavailableUntil = Date.now() + metadataBackoffMs
        continue
      }
      const { status: upstreamStatus, headers: upstreamHeaders, body } = result
      if (upstreamStatus !== 200) {
        lastStatus = upstreamStatus
        if (candidate.primary && (upstreamStatus >= 500 || upstreamStatus === 429)) primaryMetadataUnavailableUntil = Date.now() + metadataBackoffMs
        // A real client error (404/401/403/400) is authoritative; do not mask it with a mirror's possibly stale data.
        if (upstreamStatus >= 400 && upstreamStatus < 500 && upstreamStatus !== 429) {
          if (!res.headersSent && !res.writableEnded) {
            res.statusCode = upstreamStatus
            if (upstreamHeaders['content-type']) res.setHeader('content-type', upstreamHeaders['content-type'])
            res.setHeader('cache-control', 'no-store')
          }
          if (!res.writableEnded) res.end(body)
          return
        }
        continue
      }
      let meta
      try { meta = JSON.parse(body.toString('utf8')) } catch (error) {
        lastError = metadataError('Upstream registry returned invalid JSON: ' + error.message, 'STEWARD_METADATA_BAD_JSON')
        continue
      }
      if (candidate.primary) primaryMetadataUnavailableUntil = 0
      const count = rewriteMetadata(meta, candidate.registry)
      const payload = Buffer.from(JSON.stringify(meta), 'utf8')
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.setHeader('content-length', String(payload.length))
        res.setHeader('cache-control', 'no-store')
        res.setHeader('x-steward-rewritten-tarballs', String(count))
        res.setHeader('x-steward-metadata-registry', new URL(candidate.registry).origin)
      }
      if (!res.writableEnded) {
        if (req.method === 'HEAD') res.end()
        else res.end(payload)
      }
      return
    }
    const timedOut = lastError && lastError.code === 'STEWARD_METADATA_TIMEOUT'
    const reason = lastError ? lastError.message : (lastStatus ? 'upstream HTTP ' + lastStatus : 'no metadata upstream available')
    if (!res.headersSent && !res.writableEnded) {
      res.setHeader('retry-after', '1')
      sendText(res, timedOut ? 504 : 502, 'Steward registry metadata unavailable: ' + reason)
    }
  }

  async function serveTarball(req, res, token) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { sendText(res, 405, 'Method Not Allowed'); return }
    const entry = tokens.get(token)
    if (!entry) { sendText(res, 404, 'Unknown Steward tarball token'); return }
    let job = jobs.get(token)
    if (!job) {
      job = Promise.resolve()
        .then(() => download(manager, { url: entry.url, fileName: entry.fileName }, { cacheDir, timeoutMs }))
        .then(
          (value) => value,
          (error) => { if (jobs.get(token) === job) jobs.delete(token); throw error }
        )
      jobs.set(token, job)
    }
    let filePath
    try { filePath = await job } catch (error) { sendText(res, 502, 'Steward tarball download failed: ' + (error && error.message ? error.message : error)); return }
    let stat
    try { stat = await fsp.stat(filePath) } catch (error) { sendText(res, 500, 'Downloaded tarball missing: ' + error.message); return }
    res.statusCode = 200
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('content-length', String(stat.size))
    res.setHeader('cache-control', 'no-store')
    if (req.method === 'HEAD') { res.end(); return }
    await new Promise((resolve) => {
      const stream = fs.createReadStream(filePath)
      let done = false
      const finish = () => { if (done) return; done = true; resolve() }
      stream.on('error', () => { if (!res.headersSent) res.statusCode = 500; try { res.end() } catch { /* ignore */ } finish() })
      res.on('finish', finish)
      res.on('close', () => { stream.destroy(); finish() })
      stream.pipe(res)
    })
  }

  async function handle(req, res) {
    try {
      const incoming = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = incoming.pathname
      if (pathname === '/-/ping' || pathname === '/-/ping/') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ ok: true, bridge: 'steward' }))
        return
      }
      if (pathname.startsWith('/t/')) {
        const parts = pathname.slice(3).split('/')
        await serveTarball(req, res, parts[0] || '')
        return
      }
      if (pathname.startsWith(PREFIX)) {
        const restPath = pathname.slice(PREFIX.length)
        const slash = restPath.indexOf('/')
        if (slash < 0) { sendText(res, 404, 'Registry base missing'); return }
        const encodedBase = restPath.slice(0, slash)
        let base
        try { base = decodeRegistryBase(encodedBase) } catch { sendText(res, 400, 'Invalid registry base'); return }
        if (base !== upstream) { sendText(res, 400, 'Unexpected registry base'); return }
        const token = canonicalTarballs.get(pathname)
        if (token) {
          await serveTarball(req, res, token)
          return
        }
        const pkgPath = restPath.slice(slash)
        if (!pkgPath || pkgPath === '/') { sendText(res, 404, 'Package path missing'); return }
        const target = new URL(upstream)
        target.pathname = upstreamUrl.pathname.replace(/\/+$/, '') + pkgPath
        target.search = incoming.search || ''
        if (target.origin !== upstreamUrl.origin) { sendText(res, 400, 'Invalid upstream path'); return }
        await proxyMetadata(req, res, target, pkgPath, incoming.search || '')
        return
      }
      sendText(res, 404, 'Not found')
    } catch (error) {
      sendText(res, 502, 'Steward registry bridge error: ' + (error && error.message ? error.message : error))
    }
  }

  async function start() {
    if (server) return localUrl
    if (starting) return starting
    starting = new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => { void handle(req, res) })
      s.on('connection', (socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      const onError = (error) => { try { s.close() } catch { /* ignore */ } reject(error) }
      s.once('error', onError)
      s.listen(0, '127.0.0.1', () => {
        s.removeListener('error', onError)
        s.on('error', () => { /* runtime errors are handled per request */ })
        server = s
        const address = s.address()
        origin = 'http://127.0.0.1:' + address.port
        localUrl = origin + PREFIX + encodeRegistryBase(upstream) + '/'
        if (typeof s.unref === 'function') s.unref()
        resolve(localUrl)
      })
    }).finally(() => { starting = null })
    return starting
  }

  function dispose() {
    for (const socket of sockets) { try { socket.destroy() } catch { /* ignore */ } }
    sockets.clear()
    const s = server
    server = null
    localUrl = ''
    if (s) { try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections() } catch { /* ignore */ } try { s.close() } catch { /* ignore */ } }
    tokens.clear()
    canonicalTarballs.clear()
    jobs.clear()
  }

  return { upstream, start, dispose, rewriteMetadata, _tokens: tokens, _canonicalTarballs: canonicalTarballs }
}
