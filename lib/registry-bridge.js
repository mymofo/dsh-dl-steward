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

  const tokens = new Map()
  const canonicalTarballs = new Map()
  const jobs = new Map()
  const sockets = new Set()
  let server = null
  let starting = null
  let origin = ''
  let localUrl = ''

  function rewriteMetadata(meta) {
    if (!meta || typeof meta !== 'object') return 0
    const versions = meta.versions && typeof meta.versions === 'object' ? meta.versions : {}
    let count = 0
    if (!localUrl) return 0
    for (const [versionKey, manifest] of Object.entries(versions)) {
      const dist = manifest && typeof manifest === 'object' ? manifest.dist : null
      if (!dist || typeof dist.tarball !== 'string' || dist.tarball === '') continue
      try {
        const abs = new URL(dist.tarball, upstream).toString()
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

  function proxyMetadata(req, res, target) {
    return new Promise((resolve) => {
      const lib = target.protocol === 'https:' ? https : http
      const headers = {
        accept: req.headers.accept || 'application/json',
        'accept-encoding': 'identity',
        'user-agent': req.headers['user-agent'] || 'steward-npm-registry-bridge',
      }
      if (typeof req.headers.authorization === 'string' && req.headers.authorization) headers.authorization = req.headers.authorization
      let upReq
      try { upReq = lib.request(target, { method: 'GET', headers }) } catch (error) { sendText(res, 502, 'Upstream request failed: ' + error.message); resolve(); return }
      upReq.setTimeout(30000, () => { try { upReq.destroy(new Error('upstream metadata timeout')) } catch { /* ignore */ } })
      upReq.on('error', (error) => { sendText(res, 502, 'Upstream metadata error: ' + error.message); resolve() })
      upReq.on('response', (upRes) => {
        const status = upRes.statusCode || 502
        if (status !== 200) {
          if (!res.headersSent) {
            res.statusCode = status
            if (upRes.headers['content-type']) res.setHeader('content-type', upRes.headers['content-type'])
            res.setHeader('cache-control', 'no-store')
          }
          upRes.pipe(res)
          upRes.on('end', resolve)
          upRes.on('error', () => { try { res.destroy() } catch { /* ignore */ } resolve() })
          return
        }
        const chunks = []
        let size = 0
        upRes.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_METADATA_BYTES) { try { upReq.destroy(new Error('metadata too large')) } catch { /* ignore */ } return }
          chunks.push(chunk)
        })
        upRes.on('error', (error) => { sendText(res, 502, 'Upstream metadata stream error: ' + error.message); resolve() })
        upRes.on('end', () => {
          if (res.writableEnded) { resolve(); return }
          let meta
          try { meta = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch (error) { sendText(res, 502, 'Upstream registry returned invalid JSON: ' + error.message); resolve(); return }
          const count = rewriteMetadata(meta)
          const body = Buffer.from(JSON.stringify(meta), 'utf8')
          if (!res.headersSent) {
            res.statusCode = 200
            res.setHeader('content-type', 'application/json')
            res.setHeader('content-length', String(body.length))
            res.setHeader('cache-control', 'no-store')
            res.setHeader('x-steward-rewritten-tarballs', String(count))
          }
          if (req.method === 'HEAD') res.end()
          else res.end(body)
          resolve()
        })
      })
      upReq.end()
    })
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
        await proxyMetadata(req, res, target)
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
