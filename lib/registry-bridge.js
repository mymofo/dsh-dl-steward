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
import net from 'node:net'
import dns from 'node:dns'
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

const SRI_ALGORITHMS = Object.freeze({
  sha512: { strength: 3, bytes: 64 },
  sha384: { strength: 2, bytes: 48 },
  sha256: { strength: 1, bytes: 32 },
})

function integrityError(message) {
  const error = new Error(message)
  error.code = 'STEWARD_INTEGRITY_INVALID'
  return error
}

/**
 * Parse Subresource Integrity (SRI) and return the strongest supported digest
 * as lowercase hex. Supported: sha512 > sha384 > sha256. Missing, malformed,
 * wrong-length, conflicting or unsupported-only values fail closed.
 */
export function selectStrongIntegrity(value) {
  if (typeof value !== 'string' || value.trim() === '') throw integrityError('缺少可验证的 integrity 摘要（支持 sha512/sha384/sha256）')
  const chosen = new Map()
  for (const raw of value.trim().split(/\s+/)) {
    if (!raw) continue
    const dash = raw.indexOf('-')
    if (dash <= 0) throw integrityError('integrity 摘要格式无效')
    const algorithm = raw.slice(0, dash).toLowerCase()
    const spec = SRI_ALGORITHMS[algorithm]
    if (!spec) continue // unsupported (e.g. md5/sha1) never wins
    let encoded = raw.slice(dash + 1).split('?')[0]
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw integrityError('integrity 摘要格式无效（不是有效的 base64）')
    if (encoded.length % 4 !== 0) throw integrityError('integrity 摘要格式无效（base64 长度错误）')
    const digest = Buffer.from(encoded, 'base64')
    if (digest.toString('base64') !== encoded) throw integrityError('integrity 摘要格式无效（base64 无法规范化解析）')
    if (digest.length !== spec.bytes) throw integrityError('integrity 摘要长度与算法不匹配（' + algorithm + '）')
    const digestHex = digest.toString('hex')
    const previous = chosen.get(algorithm)
    if (previous && previous.digestHex !== digestHex) throw integrityError('integrity 摘要冲突（同一算法出现多个不同摘要）')
    chosen.set(algorithm, { algorithm, digestHex })
  }
  if (chosen.size === 0) throw integrityError('integrity 摘要缺少受支持的强算法（需要 sha512、sha384 或 sha256）')
  const best = [...chosen.keys()].sort((a, b) => SRI_ALGORITHMS[b].strength - SRI_ALGORITHMS[a].strength)[0]
  return chosen.get(best)
}

function isPrivateIPv4(address) {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0)
}

function isPrivateIPv6(address) {
  let host = address.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (host.includes('.')) {
    // Embedded dotted IPv4 form such as ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1
    const last = host.slice(host.lastIndexOf(':') + 1)
    if (!net.isIPv4(last) || isPrivateIPv4(last)) return true
    return host.startsWith('::') || host.startsWith('64:ff9b:') || host.startsWith('2002:')
  }
  if (!net.isIPv6(host)) return true
  const groups = host.split('::')
  const expand = (part) => (part ? part.split(':') : [])
  let words
  if (groups.length === 2) {
    const head = expand(groups[0]); const tail = expand(groups[1])
    words = [...head, ...new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
  } else words = expand(host)
  if (words.length !== 8) return true
  const nums = words.map((w) => parseInt(w, 16))
  if (nums.some((n) => !Number.isFinite(n))) return true
  const first = nums[0]
  if (first === 0) return true // ::, ::1, IPv4-compatible, etc.
  if ((first & 0xfe00) === 0xfc00) return true // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true // multicast
  if (first >= 0xe000) return true
  if (first >= 0x2000 && first <= 0x3fff) {
    // global unicast minus documentation, 6to4 and Teredo (which embed IPv4).
    if (first === 0x2001 && nums[1] === 0x0db8) return true
    if (first === 0x2002 || (first === 0x2001 && nums[1] === 0)) return true
    return false
  }
  return true
}

/**
 * Credentials may only be sent to public HTTPS registries. Loopback, RFC1918,
 * link-local, CGNAT, multicast/reserved and IPv6 ULA/link-local targets are
 * rejected, as are plain HTTP upstreams (including localhost mirrors).
 */
export function authorizationAllowedForUpstream(input) {
  let u
  try { u = input instanceof URL ? input : new URL(String(input == null ? '' : input)) } catch { return false }
  if (u.protocol !== 'https:') return false
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host.endsWith('.')) host = host.replace(/\.+$/, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false
  const family = net.isIP(host)
  if (family === 4) return !isPrivateIPv4(host)
  if (family === 6) return !isPrivateIPv6(host)
  return true
}

/**
 * Extra check before forwarding a caller's credentials to a hostname: resolve
 * it and refuse when any answer is a private/loopback address. A lookup error
 * is treated as "no extra evidence" (the request itself will then fail if DNS
 * is truly unavailable) rather than blocking public HTTPS registries offline.
 * Literal IPs and localhost names are already rejected synchronously above.
 */
async function mayForwardCredentials(target) {
  if (!authorizationAllowedForUpstream(target)) return false
  const host = String(target.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || net.isIP(host)) return true
  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true })
    if (!Array.isArray(records) || records.length === 0) return true
    return records.every((record) => record && (record.family === 6 ? !isPrivateIPv6(record.address) : record.family === 4 ? !isPrivateIPv4(record.address) : false))
  } catch { return true }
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
  let capability = ''
  let capabilityBuffer = null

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
        // Only prefetch tarballs whose bytes are pinned by a strong digest from
        // the registry metadata. Missing/weak/malformed integrity stays on the
        // upstream URL instead of entering the Steward token pipeline unbound.
        let integrity
        try { integrity = selectStrongIntegrity(dist.integrity) } catch { continue }
        const canonicalUrl = new URL(localUrl + tarballPath)
        const canonicalPath = canonicalUrl.pathname
        const token = crypto.randomBytes(18).toString('hex')
        const fileName = tarballFileName(abs)
        tokens.set(token, { url: abs, fileName, canonicalPath, packageName, version, integrity })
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
      if (sendAuthorization && authorizationAllowedForUpstream(target) && typeof req.headers.authorization === 'string' && req.headers.authorization) {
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
    const primaryMaySendAuth = typeof req.headers.authorization === 'string' && req.headers.authorization !== '' && await mayForwardCredentials(target)
    const candidates = [{ registry: upstream, target, sendAuthorization: primaryMaySendAuth, primary: true }, ...fallbacks.map((item) => ({ ...item, sendAuthorization: false, primary: false }))]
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
        .then(() => download(manager, { url: entry.url, fileName: entry.fileName, packageName: entry.packageName, version: entry.version, integrity: entry.integrity }, { cacheDir, timeoutMs }))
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
      // Loopback-only bridge: require the exact loopback authority we bound and
      // never accept credential-bearing/write methods (pnpm only needs GET/HEAD).
      if (!server || !origin || String(req.headers.host || '') !== origin.replace(/^http:\/\//, '')) {
        sendText(res, 403, 'Forbidden')
        return
      }
      // pnpm is not a browser and never sends Origin. Reject cross-origin web
      // callers outright (even when they somehow learned the capability), so a
      // visited page cannot drive metadata reads or tarball prefetches via the
      // loopback listener. Same-origin is tolerated for tooling/tests.
      if (req.headers.origin !== undefined && String(req.headers.origin) !== origin) {
        sendText(res, 403, 'Forbidden')
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        sendText(res, 405, 'Method Not Allowed')
        return
      }
      const incoming = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = incoming.pathname
      if (pathname.startsWith('/t/')) {
        const parts = pathname.slice(3).split('/')
        await serveTarball(req, res, parts[0] || '')
        return
      }
      if (!capabilityBuffer || !pathname.startsWith(PREFIX)) { sendText(res, 404, 'Not found'); return }
      const afterPrefix = pathname.slice(PREFIX.length)
      const capSlash = afterPrefix.indexOf('/')
      if (capSlash <= 0) { sendText(res, 404, 'Not found'); return }
      const supplied = Buffer.from(afterPrefix.slice(0, capSlash), 'utf8')
      // Unforgeable per-bridge capability embedded in the registry base path;
      // constant-time comparison avoids acting as a capability oracle.
      if (supplied.length !== capabilityBuffer.length || !crypto.timingSafeEqual(supplied, capabilityBuffer)) {
        sendText(res, 404, 'Not found')
        return
      }
      const restPath = afterPrefix.slice(capSlash + 1)
      const slash = restPath.indexOf('/')
      if (slash < 0) { sendText(res, 404, 'Registry base missing'); return }
      const encodedBase = restPath.slice(0, slash)
      let base
      try { base = decodeRegistryBase(encodedBase) } catch { sendText(res, 400, 'Invalid registry base'); return }
      if (base !== upstream) { sendText(res, 400, 'Unexpected registry base'); return }
      const basePath = PREFIX + capability + '/' + encodedBase + '/'
      if (pathname === basePath + '-/ping' || pathname === basePath + '-/ping/') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, bridge: 'steward' }))
        return
      }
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
        capability = crypto.randomBytes(24).toString('base64url')
        capabilityBuffer = Buffer.from(capability, 'utf8')
        localUrl = origin + PREFIX + capability + '/' + encodeRegistryBase(upstream) + '/'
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
    capability = ''
    capabilityBuffer = null
    if (s) { try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections() } catch { /* ignore */ } try { s.close() } catch { /* ignore */ } }
    tokens.clear()
    canonicalTarballs.clear()
    jobs.clear()
  }

  return { upstream, start, dispose, rewriteMetadata, _tokens: tokens, _canonicalTarballs: canonicalTarballs }
}
