/**
 * dsh-dl-steward / downloader.js
 * In-process download engine (P1): queue, redirects, streaming to .part,
 * resumable single/multi-connection Range downloads, SHA-256 verification,
 * per-task rate limit, retries, task persistence, pause/resume/cancel, conflict handling.
 * Uses only Node built-ins (http/https/fs). No fetch/undici here.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { randomBytes, createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { StewardError, structuredError, resolveSafeTarget, isPrivateAddress, assertHeaderAllowed, headersForRedirect, assertNoHttpsDowngrade } from './security.js'
import { buildSpeedReceipt } from './explain.js'
import { migrateState, STATE_SCHEMA_VERSION } from './state-schema.js'
import { StewardEventBus } from './event-bus.js'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])
let _secureTlsOptions = null
function tlsRequestOptions(verifySsl) {
  if (verifySsl === false) return { rejectUnauthorized: false }
  if (_secureTlsOptions) return _secureTlsOptions
  const opts = { rejectUnauthorized: true }
  try {
    const bundled = Array.isArray(tls.rootCertificates) ? tls.rootCertificates : []
    const system = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : []
    if (Array.isArray(system) && system.length > 0) opts.ca = Array.from(new Set([...bundled, ...system]))
  } catch { /* keep Node default trust store */ }
  _secureTlsOptions = opts
  return opts
}
const STATE_VERSION = STATE_SCHEMA_VERSION
const ACTIVE_STATES = new Set(['queued', 'connecting', 'downloading'])

export function normalizeConflictPolicy(value) {
  if (value === 'overwrite') return 'overwrite'
  if (value === 'skip') return 'skip'
  return 'keepBoth'
}

export class ConflictSkipError extends Error {
  constructor(fileName) {
    super('同名文件已存在，按设置跳过：' + fileName)
    this.name = 'ConflictSkipError'
    this.code = 'STEWARD_CONFLICT_SKIP'
  }
}

export class InterruptedError extends Error {
  constructor(status) {
    super('download interrupted: ' + status)
    this.name = 'InterruptedError'
    this.status = status
    this.code = 'STEWARD_INTERRUPTED'
  }
}

export function validateDownloadUrl(value) {
  let u
  try { u = new URL(String(value).trim()) } catch { throw new Error('无效的 URL：' + String(value)) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 HTTP/HTTPS 下载链接：' + String(value))
  if (u.username || u.password) throw new Error('URL 不允许包含凭据（username/password）')
  if (String(value).length > 8192) throw new Error('URL 过长')
  return u
}

export function parseGitHubReleaseUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return null
  const segs = u.pathname.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x) } catch { return x } })
  if (segs.length !== 6 || segs[2] !== 'releases' || segs[3] !== 'download') return null
  return { owner: segs[0], repo: segs[1], tag: segs[4], assetName: segs.slice(5).join('/'), original: u.toString() }
}

/** Raw files on GitHub are transport-eligible for the same public prefixes as Release assets. */
export function parseGitHubRawUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  const host = u.hostname.toLowerCase()
  if (u.protocol !== 'https:' || (host !== 'raw.githubusercontent.com' && host !== 'raw.github.com')) return null
  const segs = u.pathname.split('/').filter(Boolean)
  if (segs.length < 3) return null
  return { owner: segs[0], repo: segs[1], ref: segs[2], path: segs.slice(3).join('/'), original: u.toString() }
}

export function parseHuggingFaceResolveUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  const host = u.hostname.toLowerCase()
  if (host !== 'huggingface.co' && host !== 'www.huggingface.co') return null
  const segs = u.pathname.split('/').filter(Boolean)
  const kind = ['datasets', 'spaces'].includes(segs[0]) ? segs[0] : 'models'
  const repoStart = kind === 'models' ? 0 : 1
  const resolveAt = segs.indexOf('resolve', repoStart)
  if (resolveAt < repoStart + 2 || resolveAt >= segs.length - 2) return null
  const repo = segs.slice(repoStart, resolveAt).join('/')
  let filePath
  try { filePath = segs.slice(resolveAt + 2).map(decodeURIComponent).join('/') } catch { return null }
  return {
    original: u.toString(), pathAndQuery: u.pathname + u.search, repoPath: segs.slice(0, resolveAt).join('/'),
    kind, repo, revision: segs[resolveAt + 1], filePath,
  }
}

/**
 * A redirect target is eligible for a signature refresh only when it is not
 * the URL we originally asked for and it looks like a time-limited transport
 * URL (a query-bearing CDN link or a different authority). This check runs
 * only after a HuggingFace /resolve/ request received 401/403/410, so a
 * permanent access denial at the root URL is never mistaken for expiry.
 */
export function isSignedRedirectUrl(rootValue, finalValue) {
  try {
    const root = new URL(String(rootValue))
    const final = new URL(String(finalValue))
    if (root.href === final.href) return false
    if (final.search && final.search.length > 1) return true
    return final.origin !== root.origin
  } catch { return false }
}

/** Parse an npm registry tarball URL into the package/version it claims to be. */
export function parseNpmTarballUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  const host = u.hostname.toLowerCase()
  if (u.protocol !== 'https:' || !['registry.npmjs.org', 'registry.npmmirror.com'].includes(host)) return null
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length < 3) return null
  let packageName
  let base
  let fileRaw
  if (parts[0].startsWith('@')) {
    if (parts.length < 4) return null
    packageName = parts[0] + '/' + parts[1]
    base = parts[2]
    fileRaw = parts[parts.length - 1]
  } else {
    packageName = parts[0]
    base = parts[1]
    fileRaw = parts[parts.length - 1]
  }
  let filename
  try { packageName = decodeURIComponent(packageName); filename = decodeURIComponent(fileRaw) } catch { return null }
  const unscoped = packageName.split('/').pop()
  // npm registry tarball URLs always use the literal "-" segment before the
  // filename, e.g. /left-pad/-/left-pad-1.3.0.tgz or
  // /@scope/demo/-/demo-2.0.0.tgz (the filename itself is unscoped).
  if (!filename.endsWith('.tgz') || base !== '-') return null
  const prefix = unscoped + '-'
  if (!filename.startsWith(prefix)) return null
  const version = filename.slice(prefix.length, -4)
  if (!version || /[\\/]/.test(version)) return null
  return { packageName, version, filename }
}

/** Decode one SRI token to lowercase hex; sha1 is intentionally not treated as strong integrity. */
export function parseStrongIntegrity(value) {
  const tokens = String(value || '').trim().split(/\s+/).filter(Boolean)
  for (const algorithm of ['sha512', 'sha384', 'sha256']) {
    for (const token of tokens) {
      const match = token.match(new RegExp('^' + algorithm + '-([A-Za-z0-9+/=]+)(?:\\?.*)?$'))
      if (!match) continue
      try {
        const bytes = Buffer.from(match[1], 'base64')
        const expectedBytes = algorithm === 'sha512' ? 64 : algorithm === 'sha384' ? 48 : 32
        if (bytes.length === expectedBytes) return { algorithm, digestHex: bytes.toString('hex') }
      } catch { /* try next token */ }
    }
  }
  return null
}

/** Parse a files.pythonhosted.org artifact URL and recover its distribution name/version. */
export function parsePypiArtifactUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'files.pythonhosted.org') return null
  const match = u.pathname.match(/^\/packages\/.+\/([^/]+)$/)
  if (!match) return null
  let filename
  try { filename = decodeURIComponent(match[1]) } catch { return null }
  const normalize = (name) => name.replace(/[-_.]+/g, '-').toLowerCase()
  let name = ''
  let version = ''
  if (filename.endsWith('.tar.gz')) {
    const stem = filename.slice(0, -7)
    const m = stem.match(/^(.+?)-(\d[^-]*)$/)
    if (m) { name = m[1]; version = m[2] }
  } else if (filename.endsWith('.zip')) {
    const stem = filename.slice(0, -4)
    const m = stem.match(/^(.+?)-(\d[^-]*)$/)
    if (m) { name = m[1]; version = m[2] }
  } else if (filename.endsWith('.whl')) {
    const parts = filename.slice(0, -4).split('-')
    if (parts.length >= 5) { name = parts[0]; version = parts[1] }
  }
  if (!name || !version) return null
  return { name: normalize(name), version, filename }
}

/** Rewrite official HuggingFace /resolve/ asset URLs to the configured mirror (default hf-mirror.com). */
export function rewriteHuggingFaceUrl(value, mirrorBase = 'https://hf-mirror.com') {
  const raw = mirrorBase === undefined || mirrorBase === null ? '' : String(mirrorBase).trim()
  if (!raw || /^(off|none|false|0|direct)$/i.test(raw)) return value
  const parsed = parseHuggingFaceResolveUrl(value)
  if (!parsed) return value
  let base
  try { base = validateDownloadUrl(raw) } catch { return value }
  const prefix = base.origin + base.pathname.replace(/\/+$/, '')
  return prefix + parsed.pathAndQuery
}

/**
 * Public acceleration mirrors for GitHub Release assets and raw files. They are transport routes only:
 * repository metadata and the release digest, when available, are always fetched from the
 * official GitHub API directly. A mirror never receives Authorization or caller headers.
 */
export const DEFAULT_GITHUB_MIRROR_PREFIXES = Object.freeze([
  'https://gh-proxy.org/',
  'https://gh-proxy.com/',
  'https://cdn.gh-proxy.org/',
  'https://edgeone.gh-proxy.org/',
  'https://hk.gh-proxy.org/',
])

export function normalizeGithubMirrorPrefixes(values) {
  const source = values == null ? DEFAULT_GITHUB_MIRROR_PREFIXES : (Array.isArray(values) ? values : String(values).split(/[\s,]+/))
  const result = []
  for (const entry of source) {
    const raw = String(entry || '').trim()
    if (!raw || /^(off|none|false|0|direct)$/i.test(raw)) continue
    let parsed
    try { parsed = validateDownloadUrl(raw) } catch { continue }
    if (parsed.username || parsed.password) continue
    // A prefix is scheme + authority (+ optional path); query/hash are not meaningful here.
    const normalized = parsed.origin + parsed.pathname.replace(/\/+$/, '') + '/'
    if (!result.includes(normalized)) result.push(normalized)
  }
  return result
}

/** Ordered, de-duplicated transport plan for a public GitHub release asset or raw file URL. */
export function buildGitHubMirrorPlan(value, prefixes = DEFAULT_GITHUB_MIRROR_PREFIXES) {
  const original = String(value || '').trim()
  if (!parseGitHubReleaseUrl(original) && !parseGitHubRawUrl(original)) return []
  const result = []
  for (const prefix of normalizeGithubMirrorPrefixes(prefixes)) {
    const url = prefix + original
    if (!result.includes(url)) result.push(url)
  }
  if (!result.includes(original)) result.push(original)
  return result
}

/** Explicit same-resource alternates only. Never inferred from URL similarity. */
export function normalizeAlternateUrls(values, primaryUrl, maxItems = 8) {
  if (values == null) return []
  if (!Array.isArray(values)) throw new StewardError('STEWARD_INVALID_ARGUMENT', 'alternateUrls 必须是 URL 字符串数组')
  if (values.length > maxItems) throw new StewardError('STEWARD_INVALID_ARGUMENT', 'alternateUrls 最多允许 ' + maxItems + ' 个备用直链')
  const seen = new Set(primaryUrl ? [String(primaryUrl).trim()] : [])
  const result = []
  for (const entry of values) {
    if (typeof entry !== 'string') throw new StewardError('STEWARD_INVALID_ARGUMENT', 'alternateUrls 的每一项都必须是字符串')
    const value = entry.trim()
    if (!value) continue
    try { validateDownloadUrl(value) } catch {
      throw new StewardError('STEWARD_INVALID_ARGUMENT', 'alternateUrls 第 ' + (result.length + 1) + ' 项不是可用的 HTTP(S) 下载链接', { action: '仅传入可直接下载的 HTTP(S) 直链，不要包含凭据、脚本或其他协议' })
    }
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

export function parseHeaderLines(lines) {
  const headers = {}
  if (!Array.isArray(lines)) return headers
  if (lines.length > 32) throw new StewardError('STEWARD_HEADER_INVALID', '最多允许 32 个自定义请求头')
  const seen = new Set()
  for (const line of lines) {
    if (typeof line !== 'string') throw new Error('headers 的每一项都必须是字符串')
    const i = line.indexOf(':')
    if (i <= 0) throw new Error('无效的请求头（应形如 Name: value）：' + line)
    const name = line.slice(0, i).trim()
    const value = line.slice(i + 1).trim()
    if (!/^[A-Za-z0-9!#$%&'*+.^_\x60|~-]+$/.test(name)) throw new Error('无效的请求头名称：' + name)
    if (/[\r\n\x00]/.test(value)) throw new Error('请求头值不能包含换行或 NUL：' + name)
    assertHeaderAllowed(name)
    if (value.length > 8192) throw new StewardError('STEWARD_HEADER_INVALID', '请求头值过长：' + name)
    const lower = name.toLowerCase()
    if (seen.has(lower)) {
      for (const existing of Object.keys(headers)) if (existing.toLowerCase() === lower) delete headers[existing]
    }
    seen.add(lower)
    headers[name] = value
  }
  return headers
}

export function sanitizeFileName(input) {
  let name = String(input == null ? '' : input).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  name = name.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '')
  if (name === '' || name === '.' || name === '..') name = 'download'
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
  if (reserved.test(name)) name = '_' + name
  if (name.length > 180) {
    const ext = path.extname(name)
    const keepExt = ext.length > 0 && ext.length <= 24 ? ext : ''
    name = name.slice(0, 180 - keepExt.length) + keepExt
  }
  return name
}

export function fileNameFromDisposition(header) {
  const value = String(header || '')
  if (value === '') return ''
  let m = value.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i)
  if (m) {
    let raw = m[2].trim().replace(/^"|"$/g, '')
    try { raw = decodeURIComponent(raw) } catch { /* keep raw */ }
    const clean = sanitizeFileName(raw)
    if (clean !== '') return clean
  }
  m = value.match(/filename\s*=\s*"([^"]*)"/i) || value.match(/filename\s*=\s*([^;]+)/i)
  if (m) {
    let raw = m[1].trim().replace(/^"|"$/g, '')
    try { raw = decodeURIComponent(raw) } catch { /* keep raw */ }
    const clean = sanitizeFileName(raw)
    if (clean !== '') return clean
  }
  return ''
}

export function guessFileName(urlValue) {
  let u
  try { u = new URL(String(urlValue)) } catch { return 'download' }
  const segs = u.pathname.split('/').filter(Boolean)
  let raw = segs.length > 0 ? segs[segs.length - 1] : ''
  try { raw = decodeURIComponent(raw) } catch { /* keep raw */ }
  raw = raw.replace(/[?#].*$/, '')
  if (raw === '') return 'download-' + Date.now().toString(36)
  return sanitizeFileName(raw)
}

export function parseContentRange(header) {
  const m = String(header || '').match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!m) return null
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) }
}

export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '?'
  if (n < 1024) return n + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + ' ' + units[i]
}

export function normalizeSha256(value) {
  if (value === undefined || value === null || String(value).trim() === '') return ''
  let s = String(value).trim().toLowerCase()
  if (s.startsWith('sha256:')) s = s.slice(7).trim()
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error('sha256 必须是 64 位十六进制 SHA-256 值（可带 sha256: 前缀）')
  return s
}

/**
 * Remember which DSH entry point asked for a download. This is deliberately
 * small, serialisable metadata used for audit/labelling only; it must never
 * carry credentials or URL query strings.
 */
export function normalizeTaskOrigin(value) {
  const raw = value && typeof value === 'object' ? value : { kind: 'api', label: typeof value === 'string' ? value : '' }
  const clean = (text, max) => String(text == null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  const kind = clean(raw.kind || 'api', 32).toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'api'
  const label = clean(raw.label || '', 80) || ({
    tool: '对话工具', settings: '设置页 / 手动粘贴', host_fetch: '宿主 fetch 直链', desktop: 'DSH Desktop 保存',
    plugin_broker: '插件代理 ghdDownload', plugin_manager: 'DSH 插件管理器', api: 'DSH / API',
  }[kind] || kind)
  return { kind, label }
}

export function redactDiagnosticText(value) {
  return String(value == null ? '' : value)
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (raw) => redactDiagnosticUrl(raw))
    .replace(/\b[A-Za-z]:\\(?:[^\\\s"'<>|]+\\)*[^\\\s"'<>|]*/g, '<local-path>')
}

export function redactDiagnosticUrl(value) {
  try {
    const u = new URL(String(value))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '<redacted-url>'
    const name = u.pathname.split('/').filter(Boolean).pop() || ''
    return u.origin + '/' + (name ? '…/' + name.replace(/[?#].*$/, '') : '')
  } catch { return '<redacted-url>' }
}

function sanitizeDiagnosticValue(value) {
  if (typeof value === 'string') return redactDiagnosticText(value)
  if (Array.isArray(value)) return value.map(sanitizeDiagnosticValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (/authorization|cookie|token|secret|password/i.test(key)) out[key] = '<redacted>'
      else out[key] = sanitizeDiagnosticValue(item)
    }
    return out
  }
  return value
}

export function parseByteRate(value) {
  if (value === undefined || value === null || String(value).trim() === '' || value === 0 || value === '0') return 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error('speedLimit 必须是非负字节/秒')
    return value > 0 ? Math.max(1, Math.floor(value)) : 0
  }
  const s = String(value).trim().toLowerCase().replace(/\s+/g, '')
  if (s === '0' || s === 'off' || s === 'unlimited' || s === 'none') return 0
  const m = s.match(/^(\d+(?:\.\d+)?)(b|kb|kib|mb|mib|gb|gib)?(?:\/s|\/sec|ps)?$/)
  if (!m) throw new Error('speedLimit 格式无效（例：1048576 或 "2MB/s"）：' + String(value))
  const n = Number(m[1])
  const unit = m[2] || 'b'
  const mult = unit === 'kb' || unit === 'kib' ? 1024 : unit === 'mb' || unit === 'mib' ? 1024 * 1024 : unit === 'gb' || unit === 'gib' ? 1024 * 1024 * 1024 : 1
  const rate = Math.floor(n * mult)
  if (!Number.isFinite(rate) || rate < 0) throw new Error('speedLimit 数值无效')
  return rate > 0 ? Math.max(1, rate) : 0
}

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

async function hashFile(filePath, algorithm = 'sha256') {
  const hash = createHash(algorithm)
  const stream = createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function sha256File(filePath) { return hashFile(filePath, 'sha256') }

function normalizeIntegrityDigest(value) {
  let digest = String(value || '').trim().toLowerCase()
  if (digest.startsWith('sha256:')) digest = digest.slice(7)
  return /^[0-9a-f]{64}$/.test(digest) ? digest : ''
}

export class DownloadManager extends EventEmitter {
  constructor(options = {}) {
    super()
    this.defaultDir = path.resolve(options.defaultDir || process.env.STEWARD_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads'))
    this.maxConcurrent = Math.max(1, Math.floor(Number(options.maxConcurrent ?? 3)) || 3)
    this.maxRedirects = Math.max(0, Math.floor(Number(options.maxRedirects ?? 6)) || 0)
    this.maxRetries = Math.max(0, Math.floor(Number(options.maxRetries ?? 1)) || 0)
    this.requestTimeoutMs = Math.max(1000, Number(options.requestTimeoutMs ?? 30000) || 30000)
    this.connections = clampInt(options.connections ?? 8, 1, 64, 8)
    this.autoSpeedUp = options.autoSpeedUp === undefined ? true : options.autoSpeedUp !== false
    this.autoSpeedMaxConnections = clampInt(options.autoSpeedMaxConnections ?? 64, 1, 64, 64)
    this.autoSpeedSampleMs = Math.max(100, Math.floor(Number(options.autoSpeedSampleMs ?? 1000)) || 1000)
    this.autoSpeedProbeWindowMs = Math.max(100, Math.floor(Number(options.autoSpeedProbeWindowMs ?? 5000)) || 5000)
    this.autoSpeedSplitsPerProbe = clampInt(options.autoSpeedSplitsPerProbe ?? 4, 1, 8, 4)
    this.autoSpeedMinSegmentBytes = Math.max(4096, Math.floor(Number(options.autoSpeedMinSegmentBytes ?? 512 * 1024)) || 512 * 1024)
    this.autoSpeedMaxDeviation = Math.max(0, Number(options.autoSpeedMaxDeviation ?? 0.15) || 0)
    // Adaptive growth accepts a smaller but still real speed gain as the
    // connection count rises. Requiring near-linear speed-up rejects useful
    // sub-linear gains (for example +30% speed for +100% connections).
    this.autoSpeedMinGain = Math.max(0, Math.min(1, Number(options.autoSpeedMinGain ?? 0.05) || 0))
    this.autoSpeedEfficiency = Math.max(0, Math.min(1, Number(options.autoSpeedEfficiency ?? 0.25) || 0))
    this.autoSpeedRetryCooldownMs = Math.max(0, Math.floor(Number(options.autoSpeedRetryCooldownMs ?? 12000) || 0))
    this.autoSpeedMaxFailedProbes = Math.max(1, Math.floor(Number(options.autoSpeedMaxFailedProbes ?? 2) || 2))
    this.defaultSpeedLimit = parseByteRate(options.speedLimit ?? options.rateLimit ?? 0)
    this.multiConnectionMinSize = Math.max(0, Number(options.multiConnectionMinSize ?? 1024 * 1024) || 1024 * 1024)
    this.minSegmentSize = Math.max(64 * 1024, Number(options.minSegmentSize ?? 256 * 1024) || 256 * 1024)
    this.stateFile = options.persist === false ? null : path.resolve(options.stateFile || path.join(options.stateDir || path.join(this.defaultDir, '.dl-steward'), 'tasks.json'))
    this.githubApiBase = String(options.githubApiBase || 'https://api.github.com').replace(/\/+$/, '')
    const mirrorOption = options.hfMirror !== undefined ? options.hfMirror : (process.env.STEWARD_HF_MIRROR !== undefined ? process.env.STEWARD_HF_MIRROR : 'https://hf-mirror.com')
    this.hfMirror = mirrorOption === null ? '' : String(mirrorOption).trim()
    const githubOption = options.githubMirrors !== undefined ? options.githubMirrors : (process.env.STEWARD_GITHUB_MIRRORS !== undefined ? process.env.STEWARD_GITHUB_MIRRORS : DEFAULT_GITHUB_MIRROR_PREFIXES)
    this.githubMirrors = Array.isArray(githubOption) ? normalizeGithubMirrorPrefixes(githubOption) : normalizeGithubMirrorPrefixes(String(githubOption || ''))
    // Before a fresh GitHub Release task starts, take a bounded Range sample from every
    // configured mirror plus the official route. The fastest healthy route is then used
    // for the real transfer; an ordered fallback list is preserved. This is internal
    // route selection after submission, never a probe of user-supplied links for the guard.
    this.githubAutoSelect = options.githubAutoSelect !== false
    this.githubAutoProbeBytes = Math.max(1024, Math.floor(Number(options.githubAutoProbeBytes ?? 128 * 1024) || 128 * 1024))
    this.githubAutoProbeTimeoutMs = Math.max(100, Math.floor(Number(options.githubAutoProbeTimeoutMs ?? 2500) || 2500))
    this.defaultConflictPolicy = normalizeConflictPolicy(options.conflictPolicy ?? options.conflict ?? 'keepBoth')
    this.preserveLastModified = options.preserveLastModified === true
    this.verifySsl = options.verifySsl !== false
    this.allowPrivateNetwork = options.allowPrivateNetwork === true || process.env.STEWARD_ALLOW_PRIVATE_NETWORK === '1'
    this.lookupFn = typeof options.lookupFn === 'function' ? options.lookupFn : null
    this.allowedRoots = this._normalizeRoots(options.allowedRoots || [this.defaultDir])
    // Host-owned scratch/cache directories registered by trusted integrations.
    // They are deliberately separate from user-configured allowedRoots and are
    // never serialized or accepted from the download tool/API options.
    this._internalRoots = []
    this.minFreeBytes = Math.max(0, Number(options.minFreeBytes ?? 16 * 1024 * 1024) || 0)
    this.sourceFailureThreshold = Math.max(1, Math.floor(Number(options.sourceFailureThreshold ?? 2) || 2))
    this.sourceCooldownMs = Math.max(1000, Number(options.sourceCooldownMs ?? 30000) || 30000)
    this.segmentStallMs = Math.max(100, Number(options.segmentStallMs ?? 12000) || 12000)
    this.minSegmentBytesPerSec = Math.max(0, Number(options.minSegmentBytesPerSec ?? 1024) || 0)
    this.segmentMaxRecoveries = Math.max(0, Math.floor(Number(options.segmentMaxRecoveries ?? 3) || 0))
    this.autoSpeedEvidenceWindows = Math.max(1, Math.floor(Number(options.autoSpeedEvidenceWindows ?? 1) || 1))
    // Tail hedging is deliberately bounded: one speculative Range request is
    // allowed only for the slow final slice of a task, and only when the
    // measured aggregate rate is low. The original request keeps ownership
    // until the hedge has all of its bytes; progress is never double-counted.
    this.tailHedgeEnabled = options.tailHedgeEnabled !== false
    this.tailHedgeMaxBytes = Math.max(0, Math.floor(Number(options.tailHedgeMaxBytes ?? 8 * 1024 * 1024) || 0))
    this.tailHedgeMaxRatio = Math.max(0, Math.min(1, Number(options.tailHedgeMaxRatio ?? 0.1) || 0.1))
    this.tailHedgeSlowBps = Math.max(1, Number(options.tailHedgeSlowBps ?? 512 * 1024) || 512 * 1024)
    this.tailHedgeDelayMs = Math.max(100, Number(options.tailHedgeDelayMs ?? 2500) || 2500)
    this.providerVerification = options.providerVerification !== false
    const signedRefreshLimit = Number(options.signedUrlMaxRefreshes ?? 192)
    this.signedUrlMaxRefreshes = Number.isFinite(signedRefreshLimit) ? Math.max(0, Math.floor(signedRefreshLimit)) : 192
    this.npmRegistryBase = String(options.npmRegistryBase || 'https://registry.npmjs.org').replace(/\/+$/, '')
    this.pypiApiBase = String(options.pypiApiBase || 'https://pypi.org').replace(/\/+$/, '')
    this.huggingFaceMetadataBase = String(options.huggingFaceMetadataBase || 'https://huggingface.co').replace(/\/+$/, '')
    this.resumeInterrupted = options.resumeInterrupted === true
    // Process-wide per-origin socket budget. Same-host tasks share one budget.
    this.maxConnectionsPerHost = Math.max(1, Math.floor(Number(options.maxConnectionsPerHost ?? 64) || 64))
    this._hostSlots = new Map()
    this._hostProfiles = new Map()
    this.hostProfileFile = options.persist === false ? null : path.resolve(options.hostProfileFile || path.join(path.dirname(this.stateFile || path.join(this.defaultDir, '.dl-steward', 'tasks.json')), 'host-profiles.json'))
    this._hostProfilesTimer = null
    this._hostProfilesSaving = null
    this._hostProfilesDirty = false
    this._instanceId = randomBytes(12).toString('hex')
    this._lockToken = ''
    this._lockPath = null
    this.revision = 0
    this.events = new StewardEventBus()
    this.events.attach(this)
    this._stateMigrations = []
    this._lastStoppedReason = ''
    this.tasks = new Map()
    this.queue = []
    this.active = new Set()
    this.reserved = new Set()
    this.seq = 0
    this.disposed = false
    this._waiters = []
    this._persistTimer = null
    this._saving = null
    this._dirty = false
    this._acquireStateLock()
    this._loadHostProfiles()
    this._loadState()
    if (this.resumeInterrupted && this.queue.length > 0) {
      queueMicrotask(() => { if (!this.disposed) this._pump() })
    }
  }

  _newHostProfile(host) {
    const now = Date.now()
    return {
      host: String(host || '').toLowerCase(), firstSeenAt: now, updatedAt: now,
      requests: 0, successes: 0, failures: 0, consecutiveFailures: 0, rateLimited429: 0,
      cooldownUntil: 0, rangeSupported: null, adaptiveLimit: this.maxConnectionsPerHost,
      peakConnections: 0, totalBytes: 0, ewmaBytesPerSec: 0, recentRates: [],
      stabilityDeferrals: 0, lastError: '', lastSuccessAt: 0, last429At: 0,
    }
  }

  _loadHostProfiles() {
    if (!this.hostProfileFile) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.hostProfileFile, 'utf8'))
      if (!raw || raw.version !== 1 || !raw.hosts || typeof raw.hosts !== 'object') return
      for (const [key, value] of Object.entries(raw.hosts)) {
        if (!value || typeof value !== 'object' || key.length > 255) continue
        const p = Object.assign(this._newHostProfile(key), value)
        p.host = String(key).toLowerCase()
        p.adaptiveLimit = clampInt(p.adaptiveLimit, 1, this.maxConnectionsPerHost, this.maxConnectionsPerHost)
        p.peakConnections = clampInt(p.peakConnections, 0, 4096, 0)
        p.recentRates = Array.isArray(p.recentRates) ? p.recentRates.filter((n) => Number.isFinite(Number(n))).slice(-20).map(Number) : []
        this._hostProfiles.set(p.host, p)
      }
    } catch { /* missing or corrupt host profile is non-fatal */ }
  }

  _serializeHostProfiles() {
    return { version: 1, savedAt: new Date().toISOString(), hosts: Object.fromEntries(Array.from(this._hostProfiles.entries()).map(([key, value]) => [key, Object.assign({}, value, { recentRates: Array.isArray(value.recentRates) ? value.recentRates.slice(-20) : [] })])) }
  }

  _scheduleHostProfilesPersist() {
    if (!this.hostProfileFile) return
    this._hostProfilesDirty = true
    if (this._hostProfilesTimer) return
    this._hostProfilesTimer = setTimeout(() => {
      this._hostProfilesTimer = null
      this.flushHostProfiles().catch(() => { /* host profiling must never break downloads */ })
    }, 400)
    if (typeof this._hostProfilesTimer.unref === 'function') this._hostProfilesTimer.unref()
  }

  async flushHostProfiles() {
    if (!this.hostProfileFile) return
    if (this._hostProfilesTimer) { clearTimeout(this._hostProfilesTimer); this._hostProfilesTimer = null }
    if (this._hostProfilesSaving) { try { await this._hostProfilesSaving } catch { /* ignore */ } }
    const data = JSON.stringify(this._serializeHostProfiles(), null, 2)
    this._hostProfilesDirty = false
    const save = (async () => {
      await fsp.mkdir(path.dirname(this.hostProfileFile), { recursive: true })
      const tmp = this.hostProfileFile + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
      await fsp.writeFile(tmp, data, 'utf8')
      try { await fsp.rename(tmp, this.hostProfileFile) } catch { await fsp.rm(this.hostProfileFile, { force: true }); await fsp.rename(tmp, this.hostProfileFile) }
    })()
    this._hostProfilesSaving = save
    try { await save } finally { if (this._hostProfilesSaving === save) this._hostProfilesSaving = null }
    if (this._hostProfilesDirty && !this._hostProfilesTimer) this._scheduleHostProfilesPersist()
  }

  _flushHostProfilesSync() {
    if (!this.hostProfileFile) return
    if (this._hostProfilesTimer) { clearTimeout(this._hostProfilesTimer); this._hostProfilesTimer = null }
    try {
      fs.mkdirSync(path.dirname(this.hostProfileFile), { recursive: true })
      const tmp = this.hostProfileFile + '.tmp-sync-' + process.pid
      fs.writeFileSync(tmp, JSON.stringify(this._serializeHostProfiles(), null, 2), 'utf8')
      try { fs.renameSync(tmp, this.hostProfileFile) } catch { try { fs.rmSync(this.hostProfileFile, { force: true }) } catch { /* ignore */ } ; fs.renameSync(tmp, this.hostProfileFile) }
      this._hostProfilesDirty = false
    } catch { /* ignore */ }
  }

  /** Read-only snapshot of the cross-task host intelligence store. */
  getHostProfile(host) {
    const p = this._hostProfiles.get(String(host || '').toLowerCase())
    return p ? Object.assign({}, p, { recentRates: Array.isArray(p.recentRates) ? p.recentRates.slice() : [] }) : null
  }

  listHostProfiles() {
    return Array.from(this._hostProfiles.keys()).sort().map((host) => this.getHostProfile(host))
  }

  /** Copyable, redacted runtime report. Contains no full URLs, local paths or headers. */
  diagnosticBundle() {
    const tasks = this.list().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).map((t, index) => {
      const d = sanitizeDiagnosticValue(t.diagnostics || {})
      const origin = normalizeTaskOrigin(t.origin)
      return {
        index: index + 1, id: t.id, status: t.status, origin,
        size: t.size, received: t.received, progress: t.progress, attempts: t.attempts,
        errorCode: t.errorCode || null, error: t.error ? redactDiagnosticText(t.error) : null,
        errorAction: t.errorAction ? redactDiagnosticText(t.errorAction) : '', retryable: t.retryable === true,
        completedAndVerified: t.completionProof ? { sizeVerified: t.completionProof.sizeVerified === true, integrityVerified: t.completionProof.integrity ? t.completionProof.integrity.verified === true : undefined, integrityAlgorithm: t.completionProof.integrity ? t.completionProof.integrity.algorithm : undefined, integritySource: t.completionProof.integrity ? t.completionProof.integrity.source : undefined } : null,
        diagnostics: d,
      }
    })
    return {
      schema: 'dsh-dl-steward-diagnostics/v1', generatedAt: new Date().toISOString(),
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      plugin: this.pluginInfo ? { name: this.pluginInfo.name || 'dsh-dl-steward', version: this.pluginInfo.version || '' } : null,
      privacy: { urls: 'query/userinfo redacted; only host and final path segment retained when applicable', localPaths: 'omitted', requestHeaders: 'omitted' },
      taskCount: tasks.length, tasks,
      hostProfiles: Object.fromEntries(this.listHostProfiles().map((p) => [p.host, sanitizeDiagnosticValue(Object.assign({}, p, { recentRates: p.recentRates || [] }))])),
    }
  }

  /**
   * Find stale `.steward.part` files in authorised download roots. Symlinks and
   * junctions are never followed, and any partial still referenced by a task
   * (including paused/failed tasks that may resume) is not an orphan.
   */
  listOrphans(options = {}) {
    const now = Date.now()
    const maxFiles = clampInt(options.maxFiles ?? 5000, 1, 50000, 5000)
    const maxDepth = clampInt(options.maxDepth ?? 6, 0, 20, 6)
    const tracked = new Set()
    for (const task of this.tasks.values()) if (task._partPath) tracked.add(this._pathKey(task._partPath))
    const found = []
    let visited = 0
    const walk = (dir, depth, root) => {
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (visited >= maxFiles) return
        if (entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < maxDepth) walk(full, depth + 1, root)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.steward.part')) continue
        visited += 1
        if (tracked.has(this._pathKey(full))) continue
        let st
        try { st = fs.lstatSync(full) } catch { continue }
        if (!st.isFile()) continue
        found.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, ageMs: Math.max(0, now - st.mtimeMs), root })
      }
    }
    for (const rawRoot of this.allowedRoots) {
      const root = this._realPathLoose(rawRoot)
      let st
      try { st = fs.lstatSync(root) } catch { continue }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(root, 0, root)
    }
    found.sort((a, b) => b.ageMs - a.ageMs)
    return found
  }

  cleanupOrphans(options = {}) {
    const minAgeMs = options.minAgeMs === undefined ? 24 * 60 * 60 * 1000 : Math.max(0, Number(options.minAgeMs) || 0)
    const roots = Array.isArray(options.paths) && options.paths.length > 0 ? new Set(options.paths.map((p) => this._pathKey(p))) : null
    const candidates = this.listOrphans(options).filter((item) => item.ageMs >= minAgeMs && (!roots || roots.has(this._pathKey(item.path))))
    const removed = []
    const failed = []
    for (const item of candidates.slice(0, 200)) {
      try {
        this._assertAllowedFolder(path.dirname(item.path))
        fs.rmSync(item.path, { force: true })
        removed.push({ path: item.path, size: item.size })
      } catch (error) { failed.push({ path: item.path, error: String(error && error.message ? error.message : error) }) }
    }
    return { ok: failed.length === 0, removed, failed, removedCount: removed.length, freedBytes: removed.reduce((sum, item) => sum + item.size, 0), remaining: this.listOrphans(options).length }
  }

  /**
   * Age-based orphan retention with an explicit dry-run plan. Deletion is
   * never implicit: callers must pass dryRun:false AND confirm:true.
   */
  orphanPolicy(options = {}) {
    const retentionDays = Math.max(0, Math.min(3650, Number(options.retentionDays ?? 7) || 0))
    const minAgeMs = options.minAgeMs === undefined ? retentionDays * 24 * 60 * 60 * 1000 : Math.max(0, Number(options.minAgeMs) || 0)
    const dryRun = options.dryRun !== false
    if (!dryRun && options.confirm !== true) throw new StewardError('STEWARD_CONFIRM_REQUIRED', '删除孤儿分片需要明确确认：先 dryRun 查看计划，再传 dryRun:false 与 confirm:true', { action: '先查看计划；确认无误后再执行清理' })
    const maxBytes = options.maxBytes === undefined ? null : Math.max(0, Math.floor(Number(options.maxBytes) || 0))
    const eligible = this.listOrphans(options).filter((item) => item.ageMs >= minAgeMs).sort((a, b) => b.ageMs - a.ageMs)
    const selected = []
    let plannedBytes = 0
    for (const item of eligible) {
      if (selected.length >= 200) break
      if (maxBytes !== null && plannedBytes >= maxBytes) break
      selected.push(item)
      plannedBytes += item.size
    }
    const plan = {
      schema: 'dsh-dl-steward-orphan-policy/v1', generatedAt: new Date().toISOString(), dryRun,
      minAgeMs, retentionDays, maxBytes, eligibleCount: eligible.length, candidates: selected,
      plannedCount: selected.length, plannedBytes, keptCount: Math.max(0, this.listOrphans(options).length - selected.length),
    }
    if (dryRun) return { ok: true, ...plan, applied: false }
    const cleanup = this.cleanupOrphans({ ...options, minAgeMs, paths: selected.map((item) => item.path) })
    return { ok: cleanup.ok, ...plan, dryRun: false, applied: true, cleanup }
  }

  _hostAdaptiveLimit(hostKey) {
    const p = this._hostProfiles.get(String(hostKey || '').toLowerCase())
    return Math.max(1, Math.min(this.maxConnectionsPerHost, p ? p.adaptiveLimit : this.maxConnectionsPerHost))
  }

  _recordHostOutcome(host, ok, error, retryAfterMs = 0) {
    const key = String(host || '').toLowerCase()
    if (!key) return
    let p = this._hostProfiles.get(key)
    if (!p) { p = this._newHostProfile(key); this._hostProfiles.set(key, p) }
    const now = Date.now()
    p.updatedAt = now
    p.requests += 1
    if (ok) {
      p.successes += 1
      p.consecutiveFailures = 0
      p.lastSuccessAt = now
      if (p.cooldownUntil && p.cooldownUntil <= now) p.cooldownUntil = 0
      p.successesSinceRateLimit = (Number(p.successesSinceRateLimit) || 0) + 1
      // Slow additive recovery after a 429 gives the host breathing room while
      // still allowing later tasks to use more connections again.
      if (p.rateLimited429 > 0 && p.successesSinceRateLimit >= 24 && p.adaptiveLimit < this.maxConnectionsPerHost) {
        p.adaptiveLimit = Math.min(this.maxConnectionsPerHost, p.adaptiveLimit + 4)
        p.successesSinceRateLimit = 0
      }
    } else {
      p.failures += 1
      p.consecutiveFailures += 1
      p.lastError = String(error || '').slice(0, 200)
      const text = p.lastError
      if (/429|RATE_LIMITED/i.test(text)) {
        p.rateLimited429 += 1; p.last429At = now; p.successesSinceRateLimit = 0
        p.adaptiveLimit = Math.max(4, Math.min(p.adaptiveLimit - 1, Math.floor(p.adaptiveLimit * 0.65)))
        // A 429 is a host-wide signal, unlike a single bad URL. Cool the whole
        // host for Retry-After (or a bounded default) across all tasks.
        const pauseMs = Number(retryAfterMs) > 0
          ? Math.max(1000, Math.min(300000, Number(retryAfterMs)))
          : Math.max(1000, Math.min(this.sourceCooldownMs, 60000))
        p.cooldownUntil = Math.max(p.cooldownUntil || 0, now + pauseMs)
      }
    }
    this._scheduleHostProfilesPersist()
  }

  _hostCooldownRemaining(hostKey) {
    const p = this._hostProfiles.get(String(hostKey || '').toLowerCase())
    return p && p.cooldownUntil > Date.now() ? p.cooldownUntil - Date.now() : 0
  }

  _observeHostSample(task, hostKey, bytesPerSec) {
    const p = this._hostProfiles.get(String(hostKey || '').toLowerCase())
    if (!p || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return
    p.updatedAt = Date.now()
    p.recentRates.push(Math.round(bytesPerSec))
    if (p.recentRates.length > 20) p.recentRates.shift()
    p.ewmaBytesPerSec = p.ewmaBytesPerSec > 0 ? Math.round(p.ewmaBytesPerSec * 0.7 + bytesPerSec * 0.3) : Math.round(bytesPerSec)
    this._scheduleHostProfilesPersist()
  }

  _observeHostCapacity(task, connections, rangeSupported) {
    const host = task && task._diagnostics ? (task._diagnostics.sourceAuthority || task._diagnostics.sourceHost) : ''
    const p = this._hostProfiles.get(String(host || '').toLowerCase())
    if (!p) return
    if (rangeSupported === true) p.rangeSupported = true
    else if (rangeSupported === false && p.rangeSupported !== true) p.rangeSupported = false
    if (Number.isFinite(Number(connections))) p.peakConnections = Math.max(p.peakConnections || 0, Math.floor(Number(connections)))
    p.updatedAt = Date.now()
    this._scheduleHostProfilesPersist()
  }

  _normalizeRoots(roots) {
    const list = Array.isArray(roots) ? roots : [roots]
    return list.filter((r) => typeof r === 'string' && r.trim() !== '').map((r) => path.resolve(r))
  }

  /** Authorize one host-owned integration directory (for example Steward's plugin tarball cache). */
  registerInternalRoot(folder) {
    const resolved = path.resolve(String(folder || ''))
    fs.mkdirSync(resolved, { recursive: true })
    if (!fs.statSync(resolved).isDirectory()) throw new StewardError('STEWARD_FOLDER_INVALID', '内部缓存路径不是目录：' + resolved)
    // Pin the canonical directory. If the original path is later replaced by a
    // symlink/reparse point to another location, a lexical spelling of that path
    // will no longer resolve inside the registered root.
    const real = this._realPathLoose(resolved)
    if (!this._internalRoots.some((root) => this._pathKey(root) === this._pathKey(real))) this._internalRoots.push(real)
    return real
  }

  _acquireStateLock() {
    if (!this.stateFile) return
    const lockPath = this.stateFile + '.lock'
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    const payload = JSON.stringify({ pid: process.pid, token: this._instanceId, startedAt: new Date().toISOString() })
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600)
        try { fs.writeFileSync(fd, payload, 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        this._lockPath = lockPath
        this._lockToken = this._instanceId
        return
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw new StewardError('STEWARD_STATE_LOCK_FAILED', '无法取得任务状态写锁：' + String(error.message || error))
        let held = null
        try { held = JSON.parse(fs.readFileSync(lockPath, 'utf8')) } catch { /* stale/corrupt lock */ }
        let alive = false
        if (held && Number.isInteger(held.pid) && held.pid > 0) {
          try { process.kill(held.pid, 0); alive = true } catch (probeError) { alive = probeError && probeError.code === 'EPERM' }
        }
        if (alive) {
          throw new StewardError('STEWARD_STATE_LOCKED', '任务状态正由另一个下载管理器进程写入（PID ' + held.pid + '）。请等待该实例释放，或确认其已退出后重试。', { action: '不要同时运行两个写入者；如为崩溃残留锁，请删除 ' + lockPath })
        }
        try { fs.unlinkSync(lockPath) } catch { /* another contender may have removed it */ }
      }
    }
    throw new StewardError('STEWARD_STATE_LOCKED', '无法取得任务状态写锁')
  }

  _releaseStateLock() {
    if (!this._lockPath || !this._lockToken) return
    try {
      const held = JSON.parse(fs.readFileSync(this._lockPath, 'utf8'))
      if (held && held.token === this._lockToken) fs.unlinkSync(this._lockPath)
    } catch { /* lock is already gone or not ours */ }
    this._lockPath = null
    this._lockToken = ''
  }

  _nextId() {
    this.seq += 1
    return 'steward-' + Date.now().toString(36) + '-' + this.seq.toString(36) + '-' + randomBytes(2).toString('hex')
  }

  _baseTaskFields() {
    return {
      _req: null, _res: null, _reqs: new Set(), _resSet: new Set(), _stream: null,
      _running: false, _speedAt: 0, _speedBytes: 0, _lastEmit: 0,
      _rateAnchor: 0, _rateBytes: 0, _rateChain: Promise.resolve(),
      _generation: 0, _runPromise: null, _clientRequestId: '', _resolvedUrl: '', _resolvedAccept: '', _resolveError: '',
      _alternates: [], _candidateIndex: 0, _primaryRouteUrl: '', _routeCandidates: [], _userAlternates: [], _routeSelectionDone: false, _parallelSources: false,
      _expectedAssetSize: null, _githubMetadataChecked: false, _sha256Source: '', _expectedIntegrity: null,
      _providerKind: '', _providerMetadataChecked: false, _providerIntegrityError: '',
      _resumeOnReload: false,
      _sourceHealth: {}, _diagnostics: { stage: 'queued', sourceIndex: 0, retries: 0, stallRecoveries: 0, speedUps: 0, speedUpStoppedReason: '', fallbackSingle: false, rangeProbeStatus: 0, transportMode: 'queued', lastProgressAt: 0, peakConnections: 0, hostThrottleWaits: 0, lastHostWaitAt: 0, hostConcurrencyLimit: 0, tailHedges: 0, tailHedgeWins: 0, stabilityDeferred: 0, providerIntegritySource: '', signedUrlRefreshes: 0 },
      _responseMeta: null, _sizeVerified: false, _completionProof: null, _origin: normalizeTaskOrigin(),
    }
  }

  _loadState() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return
    try {
      const migrated = migrateState(JSON.parse(fs.readFileSync(this.stateFile, 'utf8')))
      if (!migrated) return
      const raw = migrated.state
      this._stateMigrations = migrated.migrations
      for (const item of raw.tasks) {
        if (!item || typeof item.id !== 'string' || typeof item.url !== 'string') continue
        const status = typeof item.status === 'string' ? item.status : 'paused'
        const wasInterrupted = ['downloading', 'connecting', 'queued', 'waiting_network'].includes(status)
        const autoResume = !TERMINAL.has(status) && this.resumeInterrupted && (item.resumeOnReload === true || (item.resumeOnReload === undefined && wasInterrupted))
        const restoredStatus = ['downloading', 'connecting', 'queued'].includes(status) ? 'paused' : status
        const task = Object.assign({
          id: item.id, url: item.url, folder: item.folder || this.defaultDir, fileName: item.fileName || 'download', filePath: item.filePath || null,
          status: restoredStatus, size: item.size == null ? null : Number(item.size), received: Number(item.received) || 0,
          speed: 0, eta: null, error: item.error || null, errorCode: item.errorCode || null, errorAction: item.errorAction || '', retryable: item.retryable === true, attempts: Number(item.attempts) || 0,
          createdAt: item.createdAt || new Date().toISOString(), startedAt: item.startedAt || null, finishedAt: item.finishedAt || null,
          _explicitName: item.explicitName || '', _headers: item.headers && typeof item.headers === 'object' ? item.headers : {},
          _conflict: normalizeConflictPolicy(item.conflict),
          _preserveLastModified: item.preserveLastModified === true,
          _finalPath: item.filePath || null, _partPath: item.partPath || null,
          _connections: clampInt(item.connections ?? this.connections, 1, 64, this.connections),
          _autoSpeedUp: item.autoSpeedUp === undefined ? this.autoSpeedUp !== false : item.autoSpeedUp === true,
          _speedLimit: Math.max(0, Math.floor(Number(item.speedLimit) || 0)),
          _expectedSha256: item.expectedSha256 || '', _verified: Boolean(item.verified),
          _segments: Array.isArray(item.segments) ? item.segments.filter((s) => s && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end))).map((s) => ({
            index: Number(s.index) || 0, start: Number(s.start), end: Number(s.end), received: Math.max(0, Number(s.received) || 0), done: Boolean(s.done),
            sourceIndex: Math.max(0, Math.floor(Number(s.sourceIndex) || 0)),
          })) : null,
          _etag: item.etag || null, _lastModified: item.lastModified || null,
        }, this._baseTaskFields())
        task._clientRequestId = typeof item.clientRequestId === 'string' ? item.clientRequestId : ''
        // Persisted alternateUrls may include the original GitHub URL after a mirror was used as
        // the primary transport route, so do not exclude task.url here. Every entry is validated.
        try { task._alternates = normalizeAlternateUrls(item.alternateUrls, '', 64) } catch { task._alternates = [] }
        if (typeof item.primaryRouteUrl === 'string' && item.primaryRouteUrl) {
          try { validateDownloadUrl(item.primaryRouteUrl); task._primaryRouteUrl = item.primaryRouteUrl } catch { task._primaryRouteUrl = '' }
        }
        try { task._routeCandidates = normalizeAlternateUrls(item.routeCandidates, '', 64) } catch { task._routeCandidates = [] }
        try { task._userAlternates = normalizeAlternateUrls(item.userAlternates, '', 64) } catch { task._userAlternates = [] }
        task._parallelSources = item.parallelSources === true && Boolean(task._expectedSha256) && task._userAlternates.length > 0
        task._routeSelectionDone = item.routeSelectionDone === true
        task._origin = normalizeTaskOrigin(item.origin)
        task._expectedAssetSize = Number.isFinite(Number(item.expectedAssetSize)) && Number(item.expectedAssetSize) > 0 ? Math.floor(Number(item.expectedAssetSize)) : null
        task._sha256Source = typeof item.sha256Source === 'string' ? item.sha256Source : ''
        if (item.expectedIntegrity && typeof item.expectedIntegrity === 'object' && ['sha512', 'sha384', 'sha256'].includes(String(item.expectedIntegrity.algorithm)) && /^[0-9a-f]+$/i.test(String(item.expectedIntegrity.digestHex || ''))) {
          task._expectedIntegrity = { algorithm: String(item.expectedIntegrity.algorithm), digestHex: String(item.expectedIntegrity.digestHex).toLowerCase(), source: String(item.expectedIntegrity.source || 'provider_integrity') }
        }
        task._providerKind = typeof item.providerKind === 'string' ? item.providerKind : ''
        task._providerMetadataChecked = item.providerMetadataChecked === true
        task._providerIntegrityError = typeof item.providerIntegrityError === 'string' ? item.providerIntegrityError : ''
        task._resumeOnReload = item.resumeOnReload === true
        if (item.expectedSha256 && !task._sha256Source) task._sha256Source = 'caller_sha256'
        const maxCandidate = task._alternates.length
        task._candidateIndex = Math.max(0, Math.min(maxCandidate, Math.floor(Number(item.candidateIndex) || 0)))
        task._sourceHealth = item.sourceHealth && typeof item.sourceHealth === 'object' ? item.sourceHealth : {}
        task._diagnostics = Object.assign(task._diagnostics, item.diagnostics && typeof item.diagnostics === 'object' ? item.diagnostics : {})
        task._generation = Number(item.generation) || 0
        if (restoredStatus === 'paused' && ['downloading', 'connecting', 'queued'].includes(status)) task._diagnostics.stage = 'paused'
        if (autoResume) {
          task.status = 'queued'
          task._diagnostics.stage = 'queued'
          task._resumeOnReload = true
          this.queue.push(task)
        }
        task._rateChain = Promise.resolve()
        if (task._partPath && restoredStatus === 'paused' && !task._finalPath) task._finalPath = task._partPath.replace(/\.steward\.part$/, '') || null
        if (task._finalPath && !TERMINAL.has(task.status)) this.reserved.add(this._pathKey(task._finalPath))
        this.tasks.set(task.id, task)
      }
      if (migrated.migrated) this._schedulePersist(true)
    } catch { /* corrupt state is ignored */ }
  }

  _serializeTask(task) {
    return {
      id: task.id, url: task.url, folder: task.folder, fileName: task.fileName, filePath: task.filePath || null,
      status: task.status, size: task.size, received: task.received, attempts: task.attempts,
      createdAt: task.createdAt, startedAt: task.startedAt || null, finishedAt: task.finishedAt || null, error: task.error || null,
      errorCode: task.errorCode || null, errorAction: task.errorAction || '', retryable: task.retryable === true,
      clientRequestId: task._clientRequestId || '', generation: task._generation || 0,
      alternateUrls: Array.isArray(task._alternates) ? task._alternates : [], candidateIndex: task._candidateIndex || 0,
      primaryRouteUrl: task._primaryRouteUrl || '', sha256Source: task._sha256Source || '',
      expectedIntegrity: task._expectedIntegrity || null, providerKind: task._providerKind || '',
      providerMetadataChecked: task._providerMetadataChecked === true, providerIntegrityError: task._providerIntegrityError || '',
      resumeOnReload: task._resumeOnReload === true,
      routeCandidates: Array.isArray(task._routeCandidates) ? task._routeCandidates : [], userAlternates: Array.isArray(task._userAlternates) ? task._userAlternates : [],
      parallelSources: task._parallelSources === true,
      routeSelectionDone: task._routeSelectionDone === true, expectedAssetSize: task._expectedAssetSize || null,
      sourceHealth: task._sourceHealth || {}, diagnostics: task._diagnostics || {}, origin: normalizeTaskOrigin(task._origin),
      explicitName: task._explicitName || '', headers: task._headers || {}, conflict: task._conflict,
      preserveLastModified: task._preserveLastModified === true,
      partPath: task._partPath || null, connections: task._connections, autoSpeedUp: task._autoSpeedUp !== false, speedLimit: task._speedLimit || 0,
      expectedSha256: task._expectedSha256 || '', verified: task._verified === true,
      segments: Array.isArray(task._segments) ? task._segments : null,
      etag: task._etag || null, lastModified: task._lastModified || null,
    }
  }

  _serializeState() {
    return { version: STATE_VERSION, schemaVersion: STATE_SCHEMA_VERSION, revision: this.revision, savedAt: new Date().toISOString(), owner: this._instanceId, tasks: Array.from(this.tasks.values()).map((t) => this._serializeTask(t)) }
  }

  _schedulePersist(immediate = false) {
    if (!this.stateFile) return
    this._dirty = true
    if (this._persistTimer) {
      if (!immediate) return
      clearTimeout(this._persistTimer)
      this._persistTimer = null
    }
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      this.flushState().catch(() => { /* persistence must never break downloads */ })
    }, immediate ? 0 : 250)
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref()
  }

  async flushState() {
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    if (!this.stateFile) return
    if (this._saving) { try { await this._saving } catch { /* ignore */ } }
    const data = JSON.stringify(this._serializeState(), null, 2)
    this._dirty = false
    const save = (async () => {
      await fsp.mkdir(path.dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
      const handle = await fsp.open(tmp, 'w', 0o600)
      try { await handle.writeFile(data, 'utf8'); await handle.sync() } finally { await handle.close() }
      try { await fsp.rename(tmp, this.stateFile) } catch { await fsp.rm(this.stateFile, { force: true }); await fsp.rename(tmp, this.stateFile) }
      try { const dir = await fsp.open(path.dirname(this.stateFile), 'r'); try { await dir.sync() } finally { await dir.close() } } catch { /* directory fsync is best-effort on Windows */ }
    })()
    this._saving = save
    try { await save } finally { if (this._saving === save) this._saving = null }
    if (this._dirty && !this._persistTimer) this._schedulePersist()
  }

  _flushStateSync() {
    if (!this.stateFile) return
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.tmp-sync-' + process.pid
      const fd = fs.openSync(tmp, 'w', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify(this._serializeState(), null, 2), 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      try { fs.renameSync(tmp, this.stateFile) } catch { try { fs.rmSync(this.stateFile, { force: true }) } catch { /* ignore */ } ; fs.renameSync(tmp, this.stateFile) }
      this._dirty = false
    } catch { /* ignore */ }
  }

  snapshot(task) {
    const percent = task.size && task.size > 0 ? Math.min(100, Math.round((task.received / task.size) * 10000) / 100) : null
    const hasPart = Boolean(task._partPath) && fs.existsSync(task._partPath)
    return {
      id: task.id, url: task.url, folder: task.folder, fileName: task.fileName, filePath: task.filePath,
      status: task.status, size: task.size, received: task.received, progress: percent, attempts: Number(task.attempts) || 0,
      speed: task.status === 'downloading' ? Math.max(0, Number(task.speed) || 0) : 0,
      eta: task.status === 'downloading' && task.eta != null ? task.eta : null,
      createdAt: task.createdAt, startedAt: task.startedAt || null, finishedAt: task.finishedAt || null,
      error: task.error || null, errorCode: task.errorCode || null, errorAction: task.errorAction || '', retryable: task.retryable === true,
      nextRetryAt: task._retryAt || null, origin: normalizeTaskOrigin(task._origin), sourceHealth: Object.assign({}, task._sourceHealth || {}),
      revision: task._revision || 0, generation: task._generation || 0, clientRequestId: task._clientRequestId || '',
      candidateCount: 1 + (Array.isArray(task._alternates) ? task._alternates.length : 0),
      candidateIndex: task._candidateIndex || 0,
      canPause: task.status === 'queued' || task.status === 'connecting' || task.status === 'downloading',
    canResume: task.status === 'paused' || task.status === 'waiting_network' || (task.status === 'failed' && hasPart),
      partPath: task._partPath || null,
      connections: task._connections, activeConnections: task._activeConnections || 0, autoSpeedUp: task._autoSpeedUp !== false, speedLimit: task._speedLimit || 0,
      sha256: task._expectedSha256 || null, verified: task._verified === true, sizeVerified: task._sizeVerified === true,
      etag: task._etag || null, lastModified: task._lastModified || null,
      completionProof: task.status === 'completed' && task._completionProof ? Object.assign({}, task._completionProof, { segments: task._completionProof.segments ? task._completionProof.segments.map((s) => Object.assign({}, s)) : null }) : null,
      conflictPolicy: task._conflict || 'keepBoth', preserveLastModified: task._preserveLastModified === true,
      segments: Array.isArray(task._segments) ? task._segments.length : 0, segmentDetails: Array.isArray(task._segments) ? task._segments.map((s) => ({ index: s.index, start: s.start, end: s.end, received: s.received, done: Boolean(s.done) })) : [],
      diagnostics: this._diagnosticsSnapshot(task),
      nextAction: task.errorAction || (task.status === 'waiting_network' ? '等待网络恢复后继续' : ''),
    }
  }

  _diagnosticsSnapshot(task) {
    const d = Object.assign({}, task._diagnostics || {})
    const stage = d.stage || 'queued'
    const active = Number(task._activeConnections) || 0
    const now = Date.now()
    d.configuredConnections = task._connections
    d.activeConnections = active
    d.routeHost = this._candidateHost(task)
    d.peakConnections = Math.max(0, Number(d.peakConnections) || 0)
    d.transportMode = stage === 'multi' ? 'multi_connection' : stage === 'single' ? 'single_connection' : (d.lastTransportMode || stage)
    d.effectiveConnections = stage === 'multi' ? active : stage === 'single' ? (active > 0 ? 1 : 0) : active
    d.rangeSupported = d.transportMode === 'multi_connection' ? true : d.fallbackSingle === true ? false : null
    d.autoSpeedUpEnabled = task._autoSpeedUp !== false
    d.autoSpeedUpActive = task.status === 'downloading' && stage === 'multi' && active > 0 && task._autoSpeedUp !== false && d.accelerationState === 'accepted'
    d.accelerated = d.autoSpeedUpActive
    const terminal = ['completed', 'failed', 'cancelled'].includes(task.status)
    if (!d.accelerationState) {
      const usedMulti = stage === 'multi' || d.lastTransportMode === 'multi_connection'
      d.accelerationState = usedMulti ? (task._autoSpeedUp === false ? 'disabled' : 'observing') : 'inactive'
    }
    // A transfer can finish before the net-gain observation window closes, or
    // before the first split is even attempted. Terminal multi-connection
    // tasks must never look as though they are still observing acceleration.
    if (terminal && ['testing', 'observing'].includes(d.accelerationState)) d.accelerationState = 'unconfirmed'
    d.lastProgressAgeMs = d.lastProgressAt > 0 && ['connecting', 'downloading', 'verifying'].includes(task.status) ? Math.max(0, now - d.lastProgressAt) : null
    const elapsed = task.startedAt && ['connecting', 'downloading'].includes(task.status) ? Math.max(0, now - Date.parse(task.startedAt)) : 0
    d.averageBytesPerSec = elapsed > 0 ? Math.round(Math.max(0, Number(task.received) || 0) / (elapsed / 1000)) : 0
    if (task.status === 'downloading' && elapsed >= 5000) {
      if (Number(d.lastProgressAgeMs) >= 12000) d.progressHealth = 'stalled'
      else if (Number(task.speed) > 0 && Number(task.speed) < 64 * 1024) d.progressHealth = 'slow'
      else d.progressHealth = 'progressing'
    } else d.progressHealth = ['completed', 'cancelled', 'failed', 'paused', 'waiting_network'].includes(task.status) ? task.status : 'starting'
    d.segmentsDone = Array.isArray(task._segments) ? task._segments.filter((s) => s.received >= s.end - s.start + 1).length : 0
    d.segmentsTotal = Array.isArray(task._segments) ? task._segments.length : 0
    if (task._sha256Source) d.sha256Source = task._sha256Source
    const profileHost = String(d.sourceAuthority || d.sourceHost || d.routeHost || '').toLowerCase()
    d.speedReceipt = buildSpeedReceipt({ diagnostics: d, completionProof: task._completionProof || null, observedAtMs: Date.now() }, this._hostProfiles ? this._hostProfiles.get(profileHost) : null)
    return d
  }

  _emit(task, force = false) {
    const now = Date.now()
    if (!force && task._lastEmit && now - task._lastEmit < 100) return
    task._lastEmit = now
    this.revision += 1
    task._revision = this.revision
    const snapshot = this.snapshot(task)
    this.emit('task', snapshot)
    this.events.publish(snapshot)
    this._schedulePersist(Boolean(force))
  }

  _updateSpeed(task) {
    const now = Date.now()
    if (!task._speedAt) { task._speedAt = now; task._speedBytes = task.received; task.speed = 0; return }
    const dt = (now - task._speedAt) / 1000
    if (dt >= 0.4) {
      const db = task.received - task._speedBytes
      const measured = Math.max(0, Math.round(db / dt))
      // The rate limiter is a leaky bucket with timer/rounding jitter. Never
      // advertise more than the configured wire limit between two snapshots.
      task.speed = task._speedLimit > 0 ? Math.min(measured, task._speedLimit) : measured
      task._speedAt = now
      task._speedBytes = task.received
    }
    task.eta = task.speed > 0 && task.size != null && task.size >= task.received ? Math.round((task.size - task.received) / task.speed) : null
  }

  _pathKey(value) {
    const resolved = path.resolve(String(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }

  _realPathLoose(value) {
    let current = path.resolve(value)
    const tail = []
    while (!fs.existsSync(current)) {
      const parent = path.dirname(current)
      if (parent === current) break
      tail.unshift(path.basename(current))
      current = parent
    }
    let real = current
    try { real = fs.realpathSync.native(current) } catch { /* keep lexical ancestor */ }
    return path.join(real, ...tail)
  }

  _isInside(root, candidate) {
    const rel = path.relative(this._pathKey(root), this._pathKey(candidate))
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }

  _assertAllowedFolder(folder) {
    let real
    try { real = this._realPathLoose(folder) } catch { real = path.resolve(folder) }
    const roots = this._normalizeRoots(this.allowedRoots).concat(this._internalRoots)
    const allowed = roots.some((root) => this._isInside(this._realPathLoose(root), real))
    if (!allowed) {
      throw new StewardError('STEWARD_FOLDER_FORBIDDEN', '保存目录不在授权下载根目录内：' + folder, { action: '改用已授权的下载根目录，或由管理员在设置中明确扩大 allowedRoots' })
    }
    try {
      const st = fs.statSync(folder)
      if (!st.isDirectory()) throw new StewardError('STEWARD_FOLDER_INVALID', '保存路径不是目录：' + folder)
    } catch (error) {
      if (error instanceof StewardError) throw error
      if (error && error.code !== 'ENOENT') throw new StewardError('STEWARD_FOLDER_INVALID', '无法访问保存目录：' + String(error.message || error))
    }
  }

  findByIdempotencyKey(key) {
    if (!key) return null
    for (const task of this.tasks.values()) if (task._clientRequestId === key) return task
    return null
  }

  createTask(urlValue, options = {}) {
    if (this.disposed) throw new Error('下载服务已停止')
    validateDownloadUrl(urlValue)
    let folder = options.folder
    if (folder === undefined || folder === null || String(folder).trim() === '') folder = this.defaultDir
    else {
      folder = String(folder).trim()
      if (!path.isAbsolute(folder)) throw new Error('folder 必须是绝对路径：' + folder)
    }
    folder = path.resolve(folder)
    this._assertAllowedFolder(folder)
    const headers = parseHeaderLines(options.headers)
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-dl-steward/0.1'
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'accept-encoding') delete headers[key]
    headers['Accept-Encoding'] = 'identity'
    let explicitName = ''
    if (typeof options.name === 'string' && options.name.trim() !== '') explicitName = sanitizeFileName(options.name)
    const connections = clampInt(options.connections ?? this.connections, 1, 64, this.connections)
    const autoSpeedUp = options.autoSpeedUp === undefined ? this.autoSpeedUp !== false : options.autoSpeedUp === true
    const speedLimit = parseByteRate(options.speedLimit ?? options.rateLimit ?? this.defaultSpeedLimit ?? 0)
    const expectedSha256 = normalizeSha256(options.sha256 ?? options.expectedSha256 ?? '')
    let alternates = normalizeAlternateUrls(options.alternateUrls, urlValue)
    const userAlternates = alternates.slice()
    const originalUrl = String(urlValue).trim()
    const githubPlan = buildGitHubMirrorPlan(originalUrl, this.githubMirrors)
    const routeCandidates = this.githubAutoSelect !== false && githubPlan.length > 1 ? githubPlan.slice() : []
    let primaryRouteUrl = ''
    if (githubPlan.length > 1) {
      primaryRouteUrl = githubPlan[0]
      const routes = githubPlan.slice(1)
      for (const alternate of alternates) if (!routes.includes(alternate) && alternate !== primaryRouteUrl) routes.push(alternate)
      alternates = routes
    }
    const id = this._nextId()
    const task = Object.assign({
      id, url: String(urlValue).trim(), folder, fileName: explicitName || guessFileName(urlValue), filePath: null,
      status: 'queued', size: null, received: 0, speed: 0, eta: null, error: null, errorCode: null, errorAction: '', retryable: false, attempts: 0,
      createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
      _explicitName: explicitName, _headers: headers, _conflict: normalizeConflictPolicy(options.conflict ?? this.defaultConflictPolicy),
      _finalPath: null, _partPath: null,
      _connections: connections, _autoSpeedUp: autoSpeedUp, _activeConnections: 0, _speedLimit: speedLimit, _expectedSha256: expectedSha256, _verified: false,
      _preserveLastModified: options.preserveLastModified === undefined ? this.preserveLastModified === true : options.preserveLastModified === true,
      _segments: null, _etag: null, _lastModified: null,
    }, this._baseTaskFields())
    task._alternates = alternates
    task._parallelSources = options.parallelSources === true && Boolean(expectedSha256) && userAlternates.length > 0
    task._primaryRouteUrl = primaryRouteUrl
    task._routeCandidates = routeCandidates
    task._userAlternates = userAlternates
    task._sha256Source = expectedSha256 ? 'caller_sha256' : ''
    task._candidateIndex = 0
    task._clientRequestId = typeof options.clientRequestId === 'string' ? options.clientRequestId.trim().slice(0, 160) : ''
    task._origin = normalizeTaskOrigin(options.origin)
    this.tasks.set(id, task)
    return task
  }

  submit(urlValue, options = {}) {
    const key = typeof options.clientRequestId === 'string' ? options.clientRequestId.trim().slice(0, 160) : ''
    if (key) {
      const existing = this.findByIdempotencyKey(key)
      if (existing) return existing
    }
    const task = this.createTask(urlValue, options)
    task._resumeOnReload = true
    this.queue.push(task)
    this._emit(task, true)
    this._pump()
    return task
  }

  _pump() {
    if (this.disposed) return
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const task = this.queue.shift()
      if (!task || task.status !== 'queued' || this.tasks.get(task.id) !== task) continue
      if (task._running) continue
      task._running = true
      task._resumeOnReload = true
      task._generation = (task._generation || 0) + 1
      const generation = task._generation
      task._runGen = generation
      this.active.add(task)
      const run = this._runTask(task, generation).catch((error) => {
        if (!this._owns(task, generation)) return
        const info = structuredError(error, 'STEWARD_INTERNAL')
        task.status = 'failed'; task.error = '内部错误：' + info.message; task.errorCode = info.code; task.errorAction = info.action; task.retryable = info.retryable
        task._resumeOnReload = false
        task.finishedAt = new Date().toISOString()
        this._releaseUnusedReservation(task)
        this._emit(task, true)
      }).finally(async () => {
        task._runPromise = null
        task._running = false
        this.active.delete(task)
        if (task.status === 'cancelled' && task._runGen === generation) { try { await this._cleanupCancelled(task) } catch { /* ignore */ } }
        if (task.status === 'queued' && this.tasks.get(task.id) === task && !this.queue.includes(task)) this.queue.push(task)
        this._notifyWaiters()
        this._pump()
      })
      task._runPromise = run
    }
  }

  _owns(task, generation) {
    return !this.disposed && this.tasks.get(task.id) === task && task._generation === generation && task._runGen === generation && !['paused', 'cancelled', 'waiting_network'].includes(task.status)
  }

  _isNetworkFailure(error, info) {
    const code = String((error && error.code) || info.code || '')
    return ['STEWARD_DNS_FAILED', 'STEWARD_TIMEOUT', 'STEWARD_STALL', 'STEWARD_EARLY_EOF', 'STEWARD_SOURCE_COOLDOWN', 'STEWARD_HTTP_TRANSIENT', 'STEWARD_HTTP_RATE_LIMITED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ECONNABORTED'].includes(code)
  }

  async _runTask(task, generation) {
    task.startedAt = task.startedAt || new Date().toISOString()
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false
    task.finishedAt = null
    const alternateBudget = Array.isArray(task._alternates) ? task._alternates.length : 0
    const maxAttempts = this.maxRetries + alternateBudget
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (!this._owns(task, generation)) return
      task.attempts += 1
      task.status = 'connecting'
      task._diagnostics.stage = 'connecting'
      task._diagnostics.retries = attempt
      task._retryAt = 0
      task._diagnostics.lastProgressAt = Date.now()
      task._speedAt = 0; task._speedBytes = task.received
      task._sizeVerified = false; task._completionProof = null
      this._emit(task, true)
      try {
        await this._downloadAttempt(task, generation)
        if (!this._owns(task, generation)) return
        task.status = 'completed'
        task._resumeOnReload = false
        task._diagnostics.stage = 'completed'
        task._retryAt = 0
        task.finishedAt = new Date().toISOString()
        task.speed = 0; task.eta = 0
        try { const st = await fsp.stat(task._finalPath); task.size = st.size; task.received = st.size } catch { /* keep */ }
        if (task._completionProof) { task._completionProof.finalPath = task._finalPath; task._completionProof.completedAt = Date.now() }
        this.reserved.delete(this._pathKey(task._finalPath))
        this._emit(task, true)
        return
      } catch (error) {
        if (!this._owns(task, generation)) return
        const info = structuredError(error, 'STEWARD_DOWNLOAD_FAILED')
        if (info.retryAfterMs > 0) task._diagnostics.retryAfterMs = info.retryAfterMs
        if (info.code === 'STEWARD_CONFLICT_SKIP') {
          task.status = 'skipped'
          task._resumeOnReload = false
          task.error = String(error.message || '同名文件已存在，已跳过')
          task.errorCode = info.code; task.errorAction = ''; task.retryable = false
          task._diagnostics.stage = 'skipped'
          task.finishedAt = new Date().toISOString()
          task.speed = 0; task.eta = null
          if (task._finalPath) this.reserved.delete(this._pathKey(task._finalPath))
          this._emit(task, true)
          return
        }
        const policyDenied = /^STEWARD_(URL_|FOLDER_|HEADER_|HTTPS_|STATE_|CONFLICT_|DISK_)/.test(info.code)
        const network = this._isNetworkFailure(error, info)
        // Candidate-scoped failures can be cured by another explicitly supplied source even when
        // retrying the same URL would be pointless or unsafe (wrong bytes, wrong encoding, 403).
        const candidateFailure = network || ['STEWARD_SHA_MISMATCH', 'STEWARD_SIZE_MISMATCH', 'STEWARD_PROOF_MISMATCH', 'STEWARD_HTTP_ACCESS', 'STEWARD_HTTP_NOT_FOUND', 'STEWARD_CONTENT_ENCODING', 'STEWARD_LENGTH_MISMATCH', 'STEWARD_LENGTH_UNKNOWN', 'STEWARD_RANGE_INVALID', 'STEWARD_RANGE_IGNORED', 'STEWARD_RANGE_MISMATCH', 'STEWARD_SIZE_CHANGED', 'STEWARD_RESUME_MISMATCH'].includes(info.code)
        if (!policyDenied && candidateFailure && attempt < maxAttempts) {
          if (!network) this._recordSource(task, this._candidateHost(task), false, info.code)
          if (this._switchCandidate(task, info.code)) {
            task.status = 'queued'
            task._retryAt = 0
            task._diagnostics.stage = 'retry_wait'
            task._diagnostics.nextRetryAt = null
            task._diagnostics.lastRetryReason = info.code
            this._emit(task, true)
            continue
          }
        }
        if (!policyDenied && (info.retryable === true || network) && attempt < maxAttempts) {
          task.status = 'queued'
          const delayMs = Math.max(500 * Math.pow(2, attempt), Math.min(info.retryAfterMs || 0, 15 * 60 * 1000))
          task._retryAt = Date.now() + delayMs
          task._diagnostics.stage = 'retry_wait'
          task._diagnostics.nextRetryAt = task._retryAt
          this._emit(task, true)
          await new Promise((r) => setTimeout(r, delayMs))
          if (!this._owns(task, generation)) return
          task.status = 'connecting'
          continue
        }
        if (network && !policyDenied && this.tasks.get(task.id) === task) {
          task.status = 'waiting_network'
          task.error = '网络暂不可用：' + info.message
          task.errorCode = 'STEWARD_NETWORK_UNAVAILABLE'
          task.retryable = true
          task.errorAction = '将自动探测网络并恢复；也可在恢复连接后点击继续'
          task.finishedAt = null
          task._diagnostics.stage = 'waiting_network'
          task._retryAt = Date.now() + Math.max(100, Number(this.networkRetryIntervalMs) || 3000, Math.min(info.retryAfterMs || 0, 15 * 60 * 1000))
          task._diagnostics.nextRetryAt = task._retryAt
          task.speed = 0; task.eta = null
          this._diagnosticsNetworkArmed = true
          this._armNetworkWatcher()
          this._emit(task, true)
          return
        }
        task.status = 'failed'
        task._resumeOnReload = false
        task.error = info.message
        task.errorCode = info.code
        task.errorAction = info.action || '可稍后点击继续重试；持续失败时更换来源或检查网络'
        task.retryable = info.retryable === true
        task.finishedAt = new Date().toISOString()
        task._diagnostics.stage = 'failed'
        task.speed = 0; task.eta = null
        this._releaseUnusedReservation(task)
        this._emit(task, true)
        return
      }
    }
  }

  _armNetworkWatcher() {
    if (this._networkTimer || this.disposed) return
    const interval = Math.max(100, Number(this.networkRetryIntervalMs) || 3000)
    this._networkTimer = setInterval(() => {
      if (this.disposed) return
      const now = Date.now()
      let pending = false
      for (const task of this.tasks.values()) {
        if (task.status !== 'waiting_network') continue
        pending = true
        if ((task._retryAt || 0) > now || task._running) continue
        task.status = 'queued'; task._retryAt = 0
        if (!this.queue.includes(task)) this.queue.push(task)
        this._emit(task, true)
      }
      if (pending) this._pump()
      else { clearInterval(this._networkTimer); this._networkTimer = null }
    }, Math.max(50, Math.floor(interval / 2)))
    if (typeof this._networkTimer.unref === 'function') this._networkTimer.unref()
  }

  _abortActive(task, reason) {
    for (const req of Array.from(task._reqs)) { try { req.destroy(new Error(reason)) } catch { /* ignore */ } }
    for (const res of Array.from(task._resSet)) { try { res.destroy() } catch { /* ignore */ } }
  }

  async _acquireHostSlot(hostKey, task, generation) {
    hostKey = String(hostKey || '').toLowerCase()
    let counted = false
    while (true) {
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      const used = this._hostSlots.get(hostKey) || 0
      const limit = this._hostAdaptiveLimit(hostKey)
      if (used < limit) {
        this._hostSlots.set(hostKey, used + 1)
        let released = false
        return () => {
          if (released) return
          released = true
          const left = (this._hostSlots.get(hostKey) || 1) - 1
          if (left > 0) this._hostSlots.set(hostKey, left)
          else this._hostSlots.delete(hostKey)
        }
      }
      if (!counted) {
        counted = true
        task._diagnostics.hostThrottleWaits = (task._diagnostics.hostThrottleWaits || 0) + 1
        task._diagnostics.lastHostWaitAt = Date.now()
        task._diagnostics.hostConcurrencyLimit = limit
        this._emit(task, true)
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  _resolveSafeTarget(urlValue) {
    return resolveSafeTarget(urlValue, { allowPrivateNetwork: this.allowPrivateNetwork, lookupFn: this.lookupFn })
  }

  _candidateUrl(task) {
    const index = Math.max(0, Number(task._candidateIndex) || 0)
    if (index > 0 && task._alternates[index - 1]) return task._alternates[index - 1]
    return task._primaryRouteUrl || task.url
  }

  _candidateHost(task, index = task._candidateIndex) {
    const raw = index > 0 && task._alternates[index - 1] ? task._alternates[index - 1] : (task._primaryRouteUrl || rewriteHuggingFaceUrl(task.url, this.hfMirror))
    try { return new URL(raw).host } catch { return '' }
  }

  /** User headers are only forwarded to an alternate on the same origin; cross-origin candidates get redirect-safe headers. */
  _candidateHeaders(task, extra = {}) {
    const candidate = this._candidateUrl(task)
    const base = headersForRedirect(task._headers, task.url, candidate)
    return Object.assign(base, extra)
  }

  /**
   * Advance to an explicitly supplied alternate. Partial bytes are reused only when the caller supplied
   * a strong content commitment (SHA-256); otherwise the old candidate is discarded before failover.
   */
  _switchCandidate(task, reason) {
    const current = Math.max(0, Number(task._candidateIndex) || 0)
    const total = 1 + (Array.isArray(task._alternates) ? task._alternates.length : 0)
    for (let next = current + 1; next < total; next++) {
      const host = this._candidateHost(task, next)
      const health = host && task._sourceHealth ? task._sourceHealth[host] : null
      if (health && health.openUntil > Date.now()) continue
      const partialBytes = Math.max(0, Number(task.received) || 0)
      let hasPartial = partialBytes > 0 || (Array.isArray(task._segments) && task._segments.some((s) => Number(s.received) > 0))
      const fromHost = task._diagnostics.sourceHost || this._candidateHost(task, current)
      const diagnostics = task._diagnostics
      diagnostics.sourceSwitches = (diagnostics.sourceSwitches || 0) + 1
      diagnostics.lastSourceSwitchAt = Date.now()
      diagnostics.lastSourceSwitchFrom = fromHost
      diagnostics.lastSourceSwitchTo = host
      diagnostics.lastSourceSwitchReason = String(reason || 'source_failure')
      diagnostics.sourceIndex = next
      if (task._parallelSources) {
        // Cross-source segments only ever existed under a strong caller digest.
        // On failover, restart those ranges from the new selected source.
        task._parallelSources = false
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        hasPartial = false
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'parallel_source_failover'
        try { if (task._partPath) fs.truncateSync(task._partPath, 0) } catch { /* no partial on disk */ }
      }
      if (hasPartial && task._expectedSha256) {
        // Same content commitment, new origin: never reuse the old origin's validator on the new source.
        diagnostics.crossSourceResume = true
        diagnostics.crossSourceResumeProof = task._sha256Source || 'caller_sha256'
      } else if (hasPartial) {
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'cross_source_without_caller_sha256'
        try { if (task._partPath) fs.truncateSync(task._partPath, 0) } catch { /* no partial on disk */ }
      }
      task._etag = null
      task._lastModified = null
      task._candidateIndex = next
      return true
    }
    return false
  }

  _recordSource(task, host, ok, error, retryAfterMs = 0) {
    if (!host) return
    const now = Date.now()
    const health = task._sourceHealth && typeof task._sourceHealth === 'object' ? task._sourceHealth : (task._sourceHealth = {})
    const item = health[host] || { successes: 0, failures: 0, openUntil: 0, lastError: '' }
    if (ok) {
      item.successes += 1; item.failures = 0; item.openUntil = 0; item.lastError = ''
    } else {
      item.failures += 1
      item.lastError = String(error || '')
      if (item.failures >= this.sourceFailureThreshold) item.openUntil = Math.max(now + this.sourceCooldownMs, now + Math.max(0, Number(retryAfterMs) || 0))
    }
    item.updatedAt = now
    health[host] = item
    this._recordHostOutcome(host, ok, error, retryAfterMs)
  }

  _retryAfterMs(value) {
    if (value == null) return 0
    const text = String(value).trim()
    if (/^\d+$/.test(text)) return Math.min(24 * 60 * 60, Number(text)) * 1000
    const when = Date.parse(text)
    return Number.isFinite(when) ? Math.min(24 * 60 * 60 * 1000, Math.max(0, when - Date.now())) : 0
  }

  _writeError(error) {
    if (!error) return error
    if (error.code === 'ENOSPC' || error.code === 'EDQUOT') return new StewardError('STEWARD_DISK_FULL', '磁盘空间不足，写入临时文件失败；已保留已写入的可恢复部分', { action: '释放磁盘空间后点击继续' })
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) return new StewardError('STEWARD_DISK_WRITE_FAILED', '保存目录不可写：' + String(error.message || error), { action: '检查保存目录权限与只读状态后重试' })
    return error
  }

  async _getGitHubJson(urlValue, headers) {
    const u = validateDownloadUrl(urlValue)
    const target = await this._resolveSafeTarget(u.toString())
    const lib = u.protocol === 'https:' ? https : http
    return new Promise((resolve, reject) => {
      let req
      let settled = false
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value) }
      try {
        req = lib.request(u, { method: 'GET', headers: Object.assign({}, headers), ...tlsRequestOptions(this.verifySsl), lookup: target.lookup }, (res) => {
          const chunks = []
          let total = 0
          res.on('data', (chunk) => {
            total += chunk.length
            if (total > 2 * 1024 * 1024) { try { res.destroy() } catch { /* ignore */ } ; finish(reject, new Error('GitHub API 响应过大')); return }
            chunks.push(chunk)
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode || 0) !== 200) { finish(reject, new Error('GitHub API HTTP ' + (res.statusCode || 0) + '：' + text.slice(0, 200))); return }
            try { finish(resolve, JSON.parse(text)) } catch { finish(reject, new Error('GitHub API 返回无效 JSON')) }
          })
          res.on('error', (error) => finish(reject, error))
        })
      } catch (error) { finish(reject, error); return }
      req.setTimeout(this.requestTimeoutMs, () => { try { req.destroy(new Error('GitHub API 连接超时（' + this.requestTimeoutMs + 'ms）')) } catch { /* ignore */ } })
      req.on('error', (error) => finish(reject, error))
      req.end()
    })
  }

  async _resolveGitHubAsset(task) {
    if (task._githubMetadataChecked) return
    task._githubMetadataChecked = true
    const g = parseGitHubReleaseUrl(task.url)
    if (!g) return
    const userKey = Object.keys(task._headers).find((k) => k.toLowerCase() === 'user-agent')
    const authKey = Object.keys(task._headers).find((k) => k.toLowerCase() === 'authorization')
    const headers = { 'User-Agent': userKey ? task._headers[userKey] : 'dsh-dl-steward/0.1', Accept: 'application/vnd.github+json' }
    if (authKey) headers.Authorization = task._headers[authKey]
    const repoPath = this.githubApiBase + '/repos/' + encodeURIComponent(g.owner) + '/' + encodeURIComponent(g.repo)
    try {
      const data = await this._getGitHubJson(repoPath + '/releases/tags/' + encodeURIComponent(g.tag), headers)
      const assets = Array.isArray(data && data.assets) ? data.assets : []
      const asset = assets.find((a) => a && a.name === g.assetName) || assets.find((a) => a && typeof a.name === 'string' && a.name.toLowerCase() === g.assetName.toLowerCase())
      if (!asset || asset.id == null) throw new Error('未找到资源：' + g.assetName)
      if (Number.isFinite(Number(asset.size)) && Number(asset.size) > 0) task._expectedAssetSize = Math.floor(Number(asset.size))
      // Metadata is fetched once from the official API. Binary bytes always go through a
      // normal content route (mirror or original release URL); the API asset endpoint is
      // rate-limited and is not a reliable CDN transport, nor is it always Range-capable.
      if (typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
        this._adoptProviderIntegrity(task, 'sha256', normalizeSha256(asset.digest), 'github_release_digest')
      }
      task._resolveError = ''
    } catch (error) {
      task._resolveError = String(error && error.message ? error.message : error)
    }
  }

  _adoptProviderIntegrity(task, algorithm, digestHex, source) {
    algorithm = String(algorithm || '').toLowerCase()
    digestHex = String(digestHex || '').toLowerCase()
    const hexLen = algorithm === 'sha512' ? 128 : algorithm === 'sha384' ? 96 : algorithm === 'sha256' ? 64 : 0
    if (!hexLen || !new RegExp('^[0-9a-f]{' + hexLen + '}$').test(digestHex)) return false
    const conflict = (message) => {
      task._providerIntegrityError = message
      throw new StewardError('STEWARD_INTEGRITY_CONFLICT', message, { action: '提供方校验值与调用方校验值不一致；拒绝用无法确认的字节完成任务' })
    }
    if (algorithm === 'sha256' && task._expectedSha256 && task._expectedSha256 !== digestHex) {
      conflict('校验冲突：调用方 SHA-256 ' + task._expectedSha256 + ' 与来源 ' + source + ' 提供的摘要不一致')
    }
    if (task._expectedIntegrity) {
      const old = task._expectedIntegrity
      if (old.algorithm === algorithm && old.digestHex !== digestHex) {
        conflict('校验冲突：来源 ' + old.source + ' 与 ' + source + ' 对同一算法的摘要不一致')
      }
      if (['sha512', 'sha384', 'sha256'].indexOf(algorithm) > ['sha512', 'sha384', 'sha256'].indexOf(old.algorithm)) {
        // Keep the stronger existing digest; still remember the source that supplied it.
        return true
      }
    }
    task._expectedIntegrity = { algorithm, digestHex, source }
    if (algorithm === 'sha256') {
      task._expectedSha256 = digestHex
      if (!task._sha256Source) task._sha256Source = source
    }
    task._providerIntegrityError = ''
    task._diagnostics.providerIntegritySource = source
    task._diagnostics.providerIntegrityAlgorithm = algorithm
    return true
  }

  async _getProviderJson(urlValue, headers) {
    const u = validateDownloadUrl(urlValue)
    const target = await this._resolveSafeTarget(u.toString())
    const lib = u.protocol === 'https:' ? https : http
    return new Promise((resolve, reject) => {
      let req
      let settled = false
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value) }
      try {
        req = lib.request(u, { method: 'GET', headers: Object.assign({}, headers), ...tlsRequestOptions(this.verifySsl), lookup: target.lookup, agent: false }, (res) => {
          const chunks = []
          let total = 0
          res.on('data', (chunk) => {
            total += chunk.length
            if (total > 4 * 1024 * 1024) { try { res.destroy() } catch { /* ignore */ } ; finish(reject, new StewardError('STEWARD_PROVIDER_METADATA', '提供方元数据响应过大', { retryable: true })); return }
            chunks.push(chunk)
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode || 0) !== 200) { finish(reject, new StewardError('STEWARD_PROVIDER_METADATA_HTTP', '提供方元数据 HTTP ' + (res.statusCode || 0), { retryable: (res.statusCode || 0) >= 500 || res.statusCode === 429 })); return }
            try { finish(resolve, JSON.parse(text)) } catch { finish(reject, new StewardError('STEWARD_PROVIDER_METADATA', '提供方元数据不是有效 JSON', { retryable: true })) }
          })
          res.on('error', (error) => finish(reject, error))
        })
      } catch (error) { finish(reject, error); return }
      req.setTimeout(Math.min(this.requestTimeoutMs, 30000), () => { try { req.destroy(new StewardError('STEWARD_TIMEOUT', '提供方元数据请求超时', { retryable: true })) } catch { /* ignore */ } })
      req.on('error', (error) => finish(reject, error))
      req.end()
    })
  }

  /**
   * Best-effort official metadata lookup for public npm and PyPI artifacts.
   * A provider outage only means "no provider digest"; a digest that conflicts
   * with a caller or GitHub digest is a hard integrity failure.
   */
  async _verifyProviderMetadata(task) {
    if (!this.providerVerification || task._providerMetadataChecked) return
    task._providerMetadataChecked = true
    if (task._providerIntegrityError) {
      throw new StewardError('STEWARD_INTEGRITY_CONFLICT', task._providerIntegrityError, { action: '校验值冲突，已拒绝下载；请核对调用方提供的哈希' })
    }
    const headers = { 'User-Agent': 'dsh-dl-steward/0.1', Accept: 'application/json' }
    const npm = parseNpmTarballUrl(task.url)
    const pypi = !npm ? parsePypiArtifactUrl(task.url) : null
    const hf = !npm && !pypi ? parseHuggingFaceResolveUrl(task.url) : null
    if (!npm && !pypi && !hf) return
    const provider = npm ? 'npm' : pypi ? 'pypi' : 'huggingface'
    task._providerKind = provider
    try {
      if (npm) {
        // npmmirror serves the same version document at its own origin. Use
        // the registry named by the task for that host so a mirror download
        // does not need a separate connection to registry.npmjs.org.
        const taskRegistry = new URL(task.url).origin
        const registryBase = new URL(task.url).hostname.toLowerCase() === 'registry.npmmirror.com' ? taskRegistry : this.npmRegistryBase
        const metaUrl = registryBase + '/' + encodeURIComponent(npm.packageName) + '/' + encodeURIComponent(npm.version)
        const meta = await this._getProviderJson(metaUrl, headers)
        const integrity = meta && meta.dist && parseStrongIntegrity(meta.dist.integrity)
        if (integrity) this._adoptProviderIntegrity(task, integrity.algorithm, integrity.digestHex, 'npm_registry_integrity')
        else {
          task._diagnostics.providerIntegritySource = ''
          task._diagnostics.providerIntegrityStatus = 'unavailable'
        }
      } else if (pypi) {
        const metaUrl = this.pypiApiBase + '/pypi/' + encodeURIComponent(pypi.name) + '/' + encodeURIComponent(pypi.version) + '/json'
        const meta = await this._getProviderJson(metaUrl, headers)
        const urls = Array.isArray(meta && meta.urls) ? meta.urls : []
        const entry = urls.find((item) => item && item.filename === pypi.filename)
        let adopted = false
        if (entry && entry.digests) {
          for (const algorithm of ['sha512', 'sha384', 'sha256']) {
            const hex = String(entry.digests[algorithm] || '').toLowerCase()
            if (this._adoptProviderIntegrity(task, algorithm, hex, 'pypi_project_digest')) { adopted = true; break }
          }
        }
        if (!adopted) task._diagnostics.providerIntegrityStatus = 'unavailable'
      } else {
        // HuggingFace LFS entries carry the SHA-256 of the exact file behind
        // /resolve/. Read the tree metadata from the official Hub and adopt
        // only the LFS oid; the git blob id of non-LFS files is not a content
        // SHA-256 and must never be treated as one.
        const apiRoot = this.huggingFaceMetadataBase + '/api/' + hf.kind
        const repoApi = hf.repo.split('/').map((part) => encodeURIComponent(part)).join('/')
        const metaUrl = apiRoot + '/' + repoApi + '/tree/' + encodeURIComponent(hf.revision) + '?recursive=true&expand=false'
        const meta = await this._getProviderJson(metaUrl, headers)
        const entries = Array.isArray(meta) ? meta : []
        const entry = entries.find((item) => item && item.path === hf.filePath)
        const lfsOid = entry && entry.lfs && /^[0-9a-f]{64}$/i.test(String(entry.lfs.oid || '')) ? String(entry.lfs.oid).toLowerCase() : ''
        if (lfsOid) this._adoptProviderIntegrity(task, 'sha256', lfsOid, 'huggingface_lfs_oid')
        else task._diagnostics.providerIntegrityStatus = 'unavailable'
      }
      if (task._expectedIntegrity && task._expectedIntegrity.source.includes(provider)) task._diagnostics.providerIntegrityStatus = 'metadata_verified'
    } catch (error) {
      if (error instanceof StewardError && error.code === 'STEWARD_INTEGRITY_CONFLICT') throw error
      task._diagnostics.providerIntegrityStatus = 'metadata_unavailable'
      task._diagnostics.providerIntegrityError = String(error && error.message ? error.message : error).slice(0, 200)
      // A metadata outage is not a permanent property of the artifact. Let a
      // later task retry or a resumed attempt ask the registry again.
      task._providerMetadataChecked = false
    }
  }

  /**
   * Bounded, read-only route sample used only to rank the configured GitHub Release
   * transports for a freshly submitted task. It never writes to the destination file,
   * never sends credentials to a mirror, and always stops at githubAutoProbeBytes.
   */
  async _probeGitHubRoute(task, urlValue, index, generation) {
    const startedAt = Date.now()
    const deadline = startedAt + this.githubAutoProbeTimeoutMs
    const limit = this.githubAutoProbeBytes
    const timeoutError = () => new StewardError('STEWARD_TIMEOUT', '线路采样超过 ' + this.githubAutoProbeTimeoutMs + 'ms 未完成', { retryable: true, action: '稍后重试或改用手动线路' })
    let current = urlValue
    let host = ''
    let redirects = 0
    let ttfbMs = null
    try {
      while (true) {
        if (!this._owns(task, generation)) throw new InterruptedError(task.status)
        if (Date.now() >= deadline) throw timeoutError()
        const u = validateDownloadUrl(current)
        host = u.hostname
        const target = await this._resolveSafeTarget(u.toString())
        if (!this._owns(task, generation)) throw new InterruptedError(task.status)
        const lib = u.protocol === 'https:' ? https : http
        const releaseSlot = await this._acquireHostSlot(u.host, task, generation)
        if (!this._owns(task, generation)) { releaseSlot(); throw new InterruptedError(task.status) }
        const headers = Object.assign(headersForRedirect(task._headers, task.url, u.toString()), { Range: 'bytes=0-' + (limit - 1), 'Accept-Encoding': 'identity' })
        const one = await new Promise((resolve) => {
          let req = null
          let res = null
          let finished = false
          let timer = null
          let bytes = 0
          let status = 0
          let responseHeaders = {}
          let kind = 'error'
          let failure = null
          const done = (why, error) => {
            if (finished) return
            finished = true
            if (why) kind = why
            if (error) failure = error
            if (timer) clearTimeout(timer)
            if (req) { task._reqs.delete(req); if (task._req === req) task._req = null }
            if (res) { task._resSet.delete(res); if (task._res === res) task._res = null }
            releaseSlot()
            try { if (res && !res.destroyed) res.destroy() } catch { /* ignore */ }
            try { if (req && !req.destroyed) req.destroy() } catch { /* ignore */ }
            resolve({ kind, status, headers: responseHeaders, bytes, ttfbMs, error: failure, finishedAt: Date.now() })
          }
          try {
            req = lib.request(u, { method: 'GET', headers, ...tlsRequestOptions(this.verifySsl), lookup: target.lookup, agent: false }, (incoming) => {
              if (finished) { try { incoming.destroy() } catch { /* ignore */ } ; return }
              res = incoming
              status = res.statusCode || 0
              responseHeaders = res.headers || {}
              if (ttfbMs == null) ttfbMs = Math.max(0, Date.now() - startedAt)
              task._resSet.add(res)
              task._res = res
              res.on('data', (chunk) => {
                if (finished) return
                bytes += chunk.length
                if (bytes >= limit) done('sampled')
              })
              res.on('end', () => done('end'))
              res.on('aborted', () => done('aborted', new Error('线路采样提前中断')))
              res.on('error', (error) => done('error', error))
              res.on('close', () => { if (!finished) done('closed', new Error('线路采样连接提前关闭')) })
            })
          } catch (error) { done('error', error); return }
          task._reqs.add(req)
          task._req = req
          const budget = Math.max(1, Math.min(this.requestTimeoutMs, deadline - Date.now()))
          req.setTimeout(budget, () => { try { req.destroy(timeoutError()) } catch { /* ignore */ } })
          timer = setTimeout(() => { try { req.destroy(timeoutError()) } catch { /* ignore */ } }, budget)
          req.on('error', (error) => done('error', error))
          req.end()
        })
        if (one.error) throw one.error
        if ([301, 302, 303, 307, 308].includes(one.status) && one.headers.location) {
          if (redirects >= this.maxRedirects) throw new StewardError('STEWARD_REDIRECT_LIMIT', '重定向次数过多', { action: '检查短链或源站跳转' })
          const next = new URL(one.headers.location, u)
          validateDownloadUrl(next.toString())
          assertNoHttpsDowngrade(u.toString(), next.toString())
          current = next.toString()
          redirects += 1
          continue
        }
        if (one.status !== 200 && one.status !== 206) {
          throw new StewardError(one.status === 401 || one.status === 403 ? 'STEWARD_HTTP_ACCESS' : 'STEWARD_HTTP_STATUS', '线路采样 HTTP ' + one.status + '：' + host, { httpStatus: one.status })
        }
        const encoding = String(one.headers['content-encoding'] || 'identity').trim().toLowerCase()
        if (encoding !== 'identity') throw new StewardError('STEWARD_CONTENT_ENCODING', '镜像返回了压缩内容：' + host)
        const expected = Number(task._expectedAssetSize) > 0 ? Number(task._expectedAssetSize) : null
        let total = null
        let expectedSample = null
        let rangeHonored = false
        if (one.status === 206) {
          const cr = parseContentRange(one.headers['content-range'])
          if (!cr || cr.start !== 0 || cr.total == null || cr.end < cr.start || cr.end >= cr.total) throw new StewardError('STEWARD_RANGE_INVALID', '镜像返回了无效的 Content-Range：' + host)
          if (expected != null && cr.total !== expected) throw new StewardError('STEWARD_SIZE_MISMATCH', '镜像声明的文件大小与官方 Release 不一致：' + host)
          total = cr.total
          expectedSample = Math.min(cr.end - cr.start + 1, limit)
          rangeHonored = true
        } else {
          const rawLength = one.headers['content-length']
          const declared = rawLength != null && /^\d+$/.test(String(rawLength)) ? Number(rawLength) : null
          if (declared == null && String(one.headers['transfer-encoding'] || '').toLowerCase() !== 'chunked') throw new StewardError('STEWARD_LENGTH_UNKNOWN', '镜像响应没有可确认的完整长度：' + host)
          if (expected != null && declared != null && declared !== expected) throw new StewardError('STEWARD_SIZE_MISMATCH', '镜像声明的文件大小与官方 Release 不一致：' + host)
          total = declared
          expectedSample = declared == null ? limit : Math.min(declared, limit)
        }
        const observed = Math.min(one.bytes, limit)
        if (observed <= 0) throw new StewardError('STEWARD_EMPTY_RESPONSE', '镜像采样没有返回文件字节：' + host)
        if (one.kind === 'end' && one.bytes !== expectedSample) throw new StewardError('STEWARD_EARLY_EOF', '镜像采样提前结束：' + host)
        const elapsedMs = Math.max(1, one.finishedAt - startedAt)
        return {
          index, url: urlValue, host, role: urlValue === task.url ? 'official' : 'mirror', ok: true,
          status: one.status, rangeHonored, bytes: observed, total, elapsedMs, ttfbMs: one.ttfbMs,
          bytesPerSec: Math.max(0, Math.round(observed * 1000 / elapsedMs)), redirects,
          error: '', errorCode: '',
        }
      }
    } catch (error) {
      if (error instanceof InterruptedError || !this._owns(task, generation)) throw new InterruptedError(task.status)
      return {
        index, url: urlValue, host: host || (() => { try { return new URL(urlValue).hostname } catch { return '' } })(),
        role: urlValue === task.url ? 'official' : 'mirror', ok: false, status: 0, rangeHonored: false, bytes: 0, total: null,
        elapsedMs: Math.max(1, Date.now() - startedAt), ttfbMs, bytesPerSec: 0, redirects,
        error: String(error && error.message ? error.message : error), errorCode: String(error && error.code ? error.code : ''),
      }
    }
  }

  async _selectFastestGitHubRoute(task, generation = task._generation) {
    if (task._routeSelectionDone) return
    const candidates = Array.isArray(task._routeCandidates) ? task._routeCandidates.slice() : []
    if (this.githubAutoSelect === false || candidates.length <= 1) {
      task._routeSelectionDone = true
      task._diagnostics.routeSelection = {
        enabled: this.githubAutoSelect !== false, state: 'not_applicable', method: 'bounded_range_sample',
        reason: this.githubAutoSelect === false ? 'disabled_by_user' : 'no_alternative_routes', candidates: [],
      }
      return
    }
    const startedAt = Date.now()
    const report = {
      enabled: true, state: 'probing', method: 'bounded_range_sample', sampleBytes: this.githubAutoProbeBytes,
      timeoutMs: this.githubAutoProbeTimeoutMs, startedAt: new Date(startedAt).toISOString(), durationMs: 0,
      candidates: [], selectedHost: '', selectedRole: '', selectedUrl: '', selectedBytesPerSec: 0, reason: '',
    }
    task._diagnostics.routeSelection = report
    this._emit(task, true)
    const results = await Promise.all(candidates.map((url, index) => this._probeGitHubRoute(task, url, index, generation)))
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    const usable = results.filter((r) => r.ok)
    usable.sort((a, b) => (b.bytesPerSec - a.bytesPerSec) || ((b.rangeHonored ? 1 : 0) - (a.rangeHonored ? 1 : 0)) || ((a.ttfbMs ?? Infinity) - (b.ttfbMs ?? Infinity)) || (a.index - b.index))
    const ordered = usable.slice().concat(results.filter((r) => !r.ok).sort((a, b) => a.index - b.index))
    report.durationMs = Date.now() - startedAt
    report.candidates = results.slice().sort((a, b) => a.index - b.index).map((r) => ({
      route: r.role, host: r.host, ok: r.ok, status: r.status, rangeHonored: r.rangeHonored,
      bytes: r.bytes, total: r.total, elapsedMs: r.elapsedMs, ttfbMs: r.ttfbMs, bytesPerSec: r.bytesPerSec,
      redirects: r.redirects, error: r.error, errorCode: r.errorCode,
    }))
    const selected = usable[0]
    if (selected) {
      report.state = 'selected'
      report.selectedHost = selected.host
      report.selectedRole = selected.role
      report.selectedUrl = selected.url
      report.selectedBytesPerSec = selected.bytesPerSec
      report.reason = 'fastest_usable_sample'
      task._primaryRouteUrl = selected.url === task.url ? '' : selected.url
      const rest = ordered.slice(1).map((r) => r.url)
      const explicit = Array.isArray(task._userAlternates) ? task._userAlternates : []
      for (const extra of explicit) {
        if (extra !== selected.url && extra !== task.url && !rest.includes(extra)) rest.push(extra)
      }
      task._alternates = rest
      task._candidateIndex = 0
    } else {
      report.state = 'fallback'
      report.reason = 'no_usable_route_sample'
      task._candidateIndex = 0
    }
    task._routeSelectionDone = true
    task._diagnostics.lastProgressAt = Date.now()
    this._emit(task, true)
    this._schedulePersist()
  }

  async _requestWithRedirects(task, urlValue, headers, redirectsLeft, generation = task._generation, refreshContext = null) {
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    // Keep the caller's original URL and headers for a transparent re-resolve.
    // Redirects are followed recursively, so every hop shares this context.
    const root = refreshContext || { originalUrl: urlValue, originalHeaders: Object.assign({}, headers), refreshed: false }
    let requestUrl = urlValue
    let requestHeaders = Object.assign({}, headers)
    if (urlValue === task.url) requestUrl = rewriteHuggingFaceUrl(urlValue, this.hfMirror)
    const u = validateDownloadUrl(requestUrl)
    const target = await this._resolveSafeTarget(u.toString())
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    const health = task._sourceHealth && task._sourceHealth[u.host]
    if (health && health.openUntil > Date.now()) {
      throw new StewardError('STEWARD_SOURCE_COOLDOWN', '来源 ' + u.hostname + ' 连续失败，已暂时熔断冷却', { retryable: true, action: '等待冷却结束或更换来源', retryAfterMs: Math.max(0, health.openUntil - Date.now()) })
    }
    const sharedCooldown = this._hostCooldownRemaining(u.host)
    if (sharedCooldown > 0) {
      throw new StewardError('STEWARD_SOURCE_COOLDOWN', '来源 ' + u.hostname + ' 正在全局冷却（429/源站限流），所有任务共享退避', { retryable: true, action: '等待 Retry-After 或换用其他来源', retryAfterMs: sharedCooldown })
    }
    const lib = u.protocol === 'https:' ? https : http
    const releaseSlot = await this._acquireHostSlot(u.host, task, generation)
    if (!this._owns(task, generation)) { releaseSlot(); throw new InterruptedError(task.status) }
    return await new Promise((resolve, reject) => {
      let req
      let slotHeld = true
      const releaseHost = () => { if (!slotHeld) return; slotHeld = false; releaseSlot() }
      try { req = lib.request(u, { method: 'GET', headers: requestHeaders, ...tlsRequestOptions(this.verifySsl), lookup: target.lookup, agent: false }) } catch (error) { releaseHost(); reject(error); return }
      if (!task._reqs) task._reqs = new Set()
      if (!task._resSet) task._resSet = new Set()
      task._reqs.add(req)
      task._req = req
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        task._reqs.delete(req)
        if (task._req === req) task._req = null
        fn(value)
      }
      req.on('close', () => { task._reqs.delete(req); if (task._req === req && !settled) task._req = null; if (!settled) releaseHost() })
      req.setTimeout(this.requestTimeoutMs, () => { try { req.destroy(new StewardError('STEWARD_TIMEOUT', '连接超时（' + this.requestTimeoutMs + 'ms）', { retryable: true, action: '检查网络或稍后重试' })) } catch { /* ignore */ } })
      req.on('error', (error) => {
        releaseHost()
        // Record every request-level failure (including ECONNREFUSED/EHOSTUNREACH) against the
        // route that actually failed, so candidate failover leaves an actionable health receipt.
        if (this._owns(task, generation) && error && (error.retryable === true || typeof error.code === 'string')) this._recordSource(task, u.host, false, error.message)
        finish(reject, error)
      })
      req.on('response', (res) => {
        task._resSet.add(res)
        res.once('close', () => {
          task._resSet.delete(res)
          if (task._res === res) task._res = null
          releaseHost()
        })
        const status = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume()
          task._reqs.delete(req)
          if (task._req === req) task._req = null
          if (redirectsLeft <= 0) { finish(reject, new StewardError('STEWARD_REDIRECT_LIMIT', '重定向次数过多', { action: '检查短链或源站跳转' })); return }
          let nextValue
          try {
            const next = new URL(res.headers.location, u)
            validateDownloadUrl(next.toString())
            assertNoHttpsDowngrade(u.toString(), next.toString())
            nextValue = next.toString()
          } catch (error) { finish(reject, error); return }
          const nextHeaders = headersForRedirect(requestHeaders, u.toString(), nextValue)
          this._requestWithRedirects(task, nextValue, nextHeaders, redirectsLeft - 1, generation, root).then((value) => finish(resolve, value), (error) => finish(reject, error))
          return
        }
        // HuggingFace /resolve/ redirects to a time-limited CDN URL. A resumed
        // or mirrored signature can already be stale (401/403/410). Re-resolve
        // once from the original public URL in the same request, keeping the
        // caller's Range/If-Range headers so already written bytes are reused.
        // The refresh budget is persisted with the task and bounded per task.
        if ([401, 403, 410].includes(status) && !root.refreshed && parseHuggingFaceResolveUrl(task.url)) {
          const used = Math.max(0, Number(task._diagnostics.signedUrlRefreshes) || 0)
          if (used < this.signedUrlMaxRefreshes && isSignedRedirectUrl(root.originalUrl, u.toString())) {
            res.resume()
            task._reqs.delete(req)
            if (task._req === req) task._req = null
            task._diagnostics.signedUrlRefreshes = used + 1
            task._diagnostics.signedUrlRefreshesRemaining = Math.max(0, this.signedUrlMaxRefreshes - used - 1)
            task._diagnostics.lastSignedUrlRefreshAt = Date.now()
            task._diagnostics.lastSignedUrlRefreshStatus = status
            task._diagnostics.lastSignedUrlRefreshHost = u.host
            this._emit(task, true)
            const freshHeaders = Object.assign({}, root.originalHeaders)
            const freshContext = { originalUrl: root.originalUrl, originalHeaders: root.originalHeaders, refreshed: true }
            this._requestWithRedirects(task, root.originalUrl, freshHeaders, this.maxRedirects, generation, freshContext)
              .then((value) => finish(resolve, value), (error) => finish(reject, error))
            return
          }
        }
        if (status !== 200 && status !== 206) {
          res.resume()
          const retryable = status === 408 || status === 429 || status >= 500
          const retryAfterMs = retryable ? this._retryAfterMs(res.headers['retry-after']) : 0
          if (retryable) this._recordSource(task, u.host, false, 'HTTP ' + status, retryAfterMs)
          const code = status === 416 ? 'STEWARD_HTTP_RANGE' : status === 401 || status === 403 ? 'STEWARD_HTTP_ACCESS' : status === 404 || status === 410 ? 'STEWARD_HTTP_NOT_FOUND' : retryable ? (status === 429 ? 'STEWARD_HTTP_RATE_LIMITED' : 'STEWARD_HTTP_TRANSIENT') : 'STEWARD_HTTP_STATUS'
          const action = status === 401 || status === 403 ? '检查链接是否过期或需要授权；不要跨站发送凭据'
            : status === 404 || status === 410 ? '确认资源仍存在或更换下载源'
              : status === 416 ? '服务器拒绝该字节范围，可取消后重新下载'
                : retryable ? '网络或源站暂时不可用，稍后自动重试' : '检查源站响应或更换下载源'
          finish(reject, new StewardError(code, 'HTTP ' + status + (res.statusMessage ? ' ' + res.statusMessage : '') + '：' + u.hostname, { retryable, action, stage: 'response', httpStatus: status, retryAfterMs }))
          return
        }
        const encoding = String(res.headers['content-encoding'] || 'identity').trim().toLowerCase()
        if (encoding !== 'identity') {
          res.resume()
          finish(reject, new StewardError('STEWARD_CONTENT_ENCODING', '源站返回了传输压缩内容（Content-Encoding: ' + encoding + '），不能把压缩字节当作原始文件保存', { action: '更换返回原始文件的下载源；不要以解压后的长度充当文件长度' }))
          return
        }
        task._res = res
        this._recordSource(task, u.host, true, '')
        task._responseMeta = { sourceHost: u.hostname, sourceAuthority: u.host, status, etag: res.headers.etag || null, lastModified: res.headers['last-modified'] || null }
        finish(resolve, { res, finalUrl: u.toString() })
      })
      req.end()
    })
  }

  _preferredName(task, finalUrl, headers) {
    let preferred = task._explicitName || task.fileName || guessFileName(finalUrl)
    if (!task._explicitName) {
      const cd = fileNameFromDisposition(headers && headers['content-disposition'])
      if (cd) preferred = cd
    }
    return preferred
  }

  _reservePath(task, preferredName) {
    if (task._finalPath) {
      if (!task._partPath) task._partPath = task._finalPath + '.steward.part'
      return task._finalPath
    }
    const name = sanitizeFileName(preferredName || task.fileName || 'download')
    let candidate = path.join(task.folder, name)
    const occupied = (value) => fs.existsSync(value) || fs.existsSync(value + '.steward.part') || this.reserved.has(this._pathKey(value))
    if (task._conflict === 'skip' && occupied(candidate)) {
      throw new ConflictSkipError(task.fileName || name)
    }
    const unique = () => {
      let n = 0
      while (occupied(candidate)) {
        n += 1
        const ext = path.extname(name)
        const stem = ext && ext.length < name.length ? name.slice(0, -ext.length) : name
        candidate = path.join(task.folder, stem + ' (' + n + ')' + ext)
        if (n > 9999) throw new Error('无法为文件生成唯一名称：' + name)
      }
    }
    if (task._conflict === 'overwrite') {
      // An active task already owns this exact target: never share a .part file.
      if (this.reserved.has(this._pathKey(candidate))) unique()
    } else if (task._conflict !== 'skip') {
      unique()
    }
    this.reserved.add(this._pathKey(candidate))
    task._finalPath = candidate
    task.fileName = path.basename(candidate)
    task.filePath = candidate
    task._partPath = candidate + '.steward.part'
    return candidate
  }

  _releaseUnusedReservation(task) {
    if (!task || !task._finalPath) return
    let hasPart = false
    try { hasPart = Boolean(task._partPath) && fs.existsSync(task._partPath) } catch { hasPart = false }
    if (!hasPart) this.reserved.delete(this._pathKey(task._finalPath))
  }

  _throttle(task, bytes) {
    if (!task._speedLimit || task._speedLimit <= 0) return Promise.resolve()
    task._rateChain = (task._rateChain || Promise.resolve()).then(async () => {
      if (task.status !== 'downloading') return
      if (!task._rateAnchor) task._rateAnchor = Date.now()
      task._rateBytes += Math.max(0, bytes)
      const target = (task._rateBytes / task._speedLimit) * 1000
      let wait = target - (Date.now() - task._rateAnchor)
      while (wait > 0 && task.status === 'downloading') {
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.ceil(wait), 200)))
        wait = target - (Date.now() - task._rateAnchor)
      }
    }).catch(() => { /* ignore */ })
    return task._rateChain
  }

  async _checkDiskSpace(task, additionalBytes = 0) {
    if (!this.minFreeBytes && !additionalBytes) return
    try {
      if (typeof fsp.statfs === 'function') {
        const stats = await fsp.statfs(task.folder)
        const available = Number(stats.bavail) * Number(stats.bsize)
        if (Number.isFinite(available) && available < this.minFreeBytes + Math.max(0, additionalBytes)) {
          throw new StewardError('STEWARD_DISK_FULL', '磁盘剩余空间不足：可用 ' + formatBytes(available) + '，需要至少保留 ' + formatBytes(this.minFreeBytes), { action: '释放磁盘空间或更改下载目录后重试' })
        }
      }
    } catch (error) {
      if (error instanceof StewardError) throw error
      // statfs is unavailable on some old filesystems; the final write still reports ENOSPC.
    }
  }

  _discardResponse(task, res) {
    try { res.destroy() } catch { /* ignore */ }
    if (task._res === res) task._res = null
  }

  async _downloadAttempt(task, generation = task._generation) {
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    fs.mkdirSync(task.folder, { recursive: true })
    await this._checkDiskSpace(task, task.size && task.received ? Math.max(0, task.size - task.received) : 0)
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    await this._resolveGitHubAsset(task)
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    if (task._providerIntegrityError) {
      throw new StewardError('STEWARD_INTEGRITY_CONFLICT', task._providerIntegrityError, { action: '校验值冲突，已拒绝下载；请核对调用方提供的哈希' })
    }
    await this._verifyProviderMetadata(task)
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    if (!task._routeSelectionDone) await this._selectFastestGitHubRoute(task, generation)
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    task._rateAnchor = 0
    task._rateBytes = 0
    task._rateChain = Promise.resolve()
    // Resume a multi-connection download from persisted segment offsets.
    if (Array.isArray(task._segments) && task._segments.length > 0 && task.size != null) {
      if (!task._finalPath) this._reservePath(task, task._preferredName(task, task.url, this._candidateHeaders(task)))
      const probeHeaders = this._candidateHeaders(task, { Range: 'bytes=0-0' })
      if (task._etag) probeHeaders['If-Range'] = task._etag
      else if (task._lastModified) probeHeaders['If-Range'] = task._lastModified
      let probe = null
      try { probe = await this._requestWithRedirects(task, this._candidateUrl(task), probeHeaders, this.maxRedirects, generation) } catch (error) {
        if (!(error instanceof StewardError && error.code === 'STEWARD_HTTP_RANGE')) throw error
      }
      if (probe) {
        const res = probe.res
        const status = res.statusCode || 0
        const cr = parseContentRange(res.headers['content-range'])
        const newTotal = cr && cr.total != null ? cr.total : (status === 200 && res.headers['content-length'] ? Number(res.headers['content-length']) : null)
        const newEtag = res.headers.etag || null
        const newLastModified = res.headers['last-modified'] || null
        const validatorChanged = (task._etag && newEtag && task._etag !== newEtag) ||
          (!task._etag && task._lastModified && newLastModified && task._lastModified !== newLastModified)
        const changed = status !== 206 ? true : (newTotal != null && newTotal !== task.size) || validatorChanged
        if (!changed) {
          task._etag = newEtag || task._etag; task._lastModified = newLastModified || task._lastModified
          this._discardResponse(task, res)
          if (!this._owns(task, generation)) throw new InterruptedError(task.status)
          await this._downloadMulti(task, task.size, generation)
          return
        }
        this._discardResponse(task, res)
        // Server data changed (or Range is no longer honored): never append mismatched bytes.
        task._segments = null; task.received = 0; task._etag = null; task._lastModified = null
        task._diagnostics.resumeResetReason = status !== 206 ? 'range_not_honored_on_resume' : 'source_changed_validator_total'
        try { await fsp.truncate(task._partPath, 0) } catch { /* open below recreates */ }
        if (status === 200) { await this._downloadSingle(task, probe, 0, generation); return }
      } else {
        task._segments = null; task.received = 0; task._etag = null; task._lastModified = null
        task._diagnostics.resumeResetReason = 'range_probe_rejected'
        try { await fsp.truncate(task._partPath, 0) } catch { /* ignore */ }
      }
    }
    let existingPart = 0
    if (task._partPath) {
      try { const st = await fsp.stat(task._partPath); if (st.isFile() && st.size > 0) existingPart = st.size } catch { existingPart = 0 }
    }
    let initial = null
    // Fresh (or zero-byte part) multi-connection capable tasks probe with a 1-byte Range request.
    // A server that ignores Range returns 200 with the full body; that response is reused as the single stream.
    if (existingPart === 0 && task._connections > 1) {
      const probeHeaders = this._candidateHeaders(task, { Range: 'bytes=0-0' })
      let probe = null
      try {
        probe = await this._requestWithRedirects(task, this._candidateUrl(task), probeHeaders, this.maxRedirects, generation)
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        // Empty files reject bytes=0-0 with 416; fall back to a normal GET below.
        if (!(error instanceof StewardError && error.code === 'STEWARD_HTTP_RANGE') && !/^HTTP 416(?:\s|$)/.test(message)) throw error
      }
      if (probe) {
        const res = probe.res
        const status = res.statusCode || 0
        task._diagnostics.rangeProbeStatus = status
        const probeCr = parseContentRange(res.headers['content-range'])
        // Some CDNs (notably ModelScope) honor Range but answer HTTP 200 with a valid Content-Range.
        if (status === 206 || (status === 200 && probeCr)) {
          const cr = probeCr
          const total = cr && cr.total != null ? cr.total : null
          if (total != null && total > 0 && total >= this.multiConnectionMinSize) {
            const preferred = this._preferredName(task, probe.finalUrl, res.headers)
            try { this._reservePath(task, preferred) } catch (error) { try { res.destroy() } catch { /* ignore */ } ; if (task._res === res) task._res = null; throw error }
            task._etag = res.headers.etag || null
            task._lastModified = res.headers['last-modified'] || null
            try { res.destroy() } catch { /* ignore */ }
            if (task._res === res) task._res = null
            await this._downloadMulti(task, total, generation)
            return
          }
          // Range supported, but small: discard probe and use a normal single stream.
          try { res.destroy() } catch { /* ignore */ }
          if (task._res === res) task._res = null
        } else if (status === 200) {
          initial = probe
          task._diagnostics.fallbackSingle = true
          task._diagnostics.rangeSupported = false
          task._diagnostics.speedUpStoppedReason = 'range_not_honored_by_source'
        }
      }
    }
    if (!initial) {
      const singleHeaders = this._candidateHeaders(task)
      if (existingPart > 0) {
        singleHeaders.Range = 'bytes=' + existingPart + '-'
        if (task._etag) singleHeaders['If-Range'] = task._etag
        else if (task._lastModified) singleHeaders['If-Range'] = task._lastModified
      }
      initial = await this._requestWithRedirects(task, this._candidateUrl(task), singleHeaders, this.maxRedirects, generation)
    }
    await this._downloadSingle(task, initial, existingPart, generation)
  }

  async _downloadSingle(task, initial, existingPart, generation = task._generation) {
    const { res, finalUrl } = initial
    let fh = null
    try {
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      if (!task._finalPath) this._reservePath(task, this._preferredName(task, finalUrl, res.headers))
      let partSize = 0
      try { const st = await fsp.stat(task._partPath); if (st.isFile()) partSize = st.size } catch { partSize = 0 }
      const status = res.statusCode || 0
      let append = false
      let expectedEnd = null
      let expectedBytes = null
      if (status === 206) {
        const cr = parseContentRange(res.headers['content-range'])
        if (!cr || cr.total == null || cr.end < cr.start || cr.end >= cr.total) throw new StewardError('STEWARD_RANGE_INVALID', '服务器返回了无效的 Content-Range，拒绝把不完整响应当作成功', { retryable: true, action: '重试或更换源站' })
        const remoteEtag = res.headers.etag || null
        const remoteLastModified = res.headers['last-modified'] || null
        const validatorChanged = partSize > 0 && ((task._etag && remoteEtag && task._etag !== remoteEtag) || (!task._etag && task._lastModified && remoteLastModified && task._lastModified !== remoteLastModified))
        if (validatorChanged) {
          // A server that ignores If-Range and returns 206 must not be allowed to mix two file generations.
          this._discardResponse(task, res)
          try { await fsp.truncate(task._partPath, 0) } catch { /* fresh response recreates it */ }
          task._segments = null; task.received = 0; task._etag = null; task._lastModified = null; task.size = null; task._sizeVerified = false
          task._diagnostics.resumeResetReason = 'source_changed_validator_on_206'
          const fresh = await this._requestWithRedirects(task, this._candidateUrl(task), this._candidateHeaders(task), this.maxRedirects, generation)
          return await this._downloadSingle(task, fresh, 0, generation)
        }
        const span = cr.end - cr.start + 1
        const cl = res.headers['content-length'] != null && /^\d+$/.test(String(res.headers['content-length'])) ? Number(res.headers['content-length']) : null
        if (cl != null && cl !== span) throw new StewardError('STEWARD_LENGTH_MISMATCH', 'Content-Length 与 Content-Range 跨度不一致（' + cl + ' vs ' + span + '）', { retryable: true, action: '检查源站或代理是否截断响应' })
        if (cr.start === 0) append = false
        else if (partSize > 0 && cr.start === partSize) append = true
        else throw new StewardError('STEWARD_RESUME_MISMATCH', '服务器返回的断点续传起点不匹配：本地已有 ' + partSize + ' 字节，服务器返回从 ' + cr.start + ' 开始', { action: '取消后重新下载，避免拼接错位数据' })
        if (cr.total != null && task.size != null && task.size !== cr.total) throw new StewardError('STEWARD_SIZE_CHANGED', '续传时远端文件总大小已变化（' + task.size + ' → ' + cr.total + '）', { action: '重新下载以取得一致版本' })
        task.size = cr.total
        task.received = append ? partSize : 0
        task._sizeVerified = cr.end + 1 === cr.total
        expectedEnd = cr.end
        expectedBytes = span
      } else {
        const hasLength = res.headers['content-length'] != null && /^\d+$/.test(String(res.headers['content-length']))
        const declared = hasLength ? Number(res.headers['content-length']) : null
        if (!hasLength && res.headers['transfer-encoding'] !== 'chunked') throw new StewardError('STEWARD_LENGTH_UNKNOWN', '响应既没有 Content-Length 也不是 chunked，无法确认完整性', { action: '更换支持长度校验的源站，或提供 SHA-256' })
        task.size = declared
        task.received = 0
        append = false
        expectedBytes = declared
        task._sizeVerified = declared != null
      }
      task._etag = res.headers.etag || task._etag || null
      task._lastModified = res.headers['last-modified'] || task._lastModified || null
      task.status = 'downloading'
      task._diagnostics.stage = 'single'
      task._diagnostics.lastTransportMode = 'single_connection'
      if (task._diagnostics.accelerationState !== 'accepted') task._diagnostics.accelerationState = 'disabled'
      task._activeConnections = 1
      task._diagnostics.sourceHost = task._responseMeta ? task._responseMeta.sourceHost : new URL(finalUrl).hostname
      task._diagnostics.lastProgressAt = Date.now()
      task.error = null
      task._verified = false
      task._speedAt = 0; task._speedBytes = task.received
      this._emit(task, true)
      try { fh = await fsp.open(task._partPath, append ? 'a' : 'w') } catch (error) { throw this._writeError(error) }
      let bytesThisResponse = 0
      for await (const chunk of res) {
        if (!this._owns(task, generation)) throw new InterruptedError(task.status)
        let text = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (expectedBytes != null && bytesThisResponse + text.length > expectedBytes) {
          text = text.subarray(0, Math.max(0, expectedBytes - bytesThisResponse))
        }
        if (text.length === 0) break
        // Charge the token bucket before touching the file or advancing progress.
        // The old order wrote and counted a full burst, then slept: large chunks
        // could therefore be reported as a rate far above the configured limit.
        await this._throttle(task, text.length)
        if (!this._owns(task, generation)) throw new InterruptedError(task.status)
        try { await fh.write(text) } catch (error) { throw this._writeError(error) }
        bytesThisResponse += text.length
        task.received += text.length
        task._diagnostics.lastProgressAt = Date.now()
        this._updateSpeed(task)
        this._emit(task)
      }
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      if (expectedBytes != null && bytesThisResponse !== expectedBytes) {
        throw new StewardError('STEWARD_EARLY_EOF', '响应提前结束：只收到 ' + bytesThisResponse + ' / ' + expectedBytes + ' 字节', { retryable: true, action: '可继续断点续传，或检查网络/源站' })
      }
      if (expectedEnd != null && task.size != null && expectedEnd + 1 === task.size) task.received = task.size
      await fh.close(); fh = null
      task._diagnostics.stage = 'verifying'
      await this._verifyAndFinalizePart(task, generation)
    } catch (error) {
      if (fh) { try { await fh.close() } catch { /* ignore */ } }
      try { if (res && !res.destroyed) res.destroy() } catch { /* ignore */ }
      throw error
    } finally {
      task._activeConnections = 0
      if (task._res === res) task._res = null
    }
  }

  _startTailHedge(task, fh, seg, generation) {
    const ctx = task._tailHedgeContext
    if (!this.tailHedgeEnabled || task._speedLimit > 0 || !ctx || ctx.stopping || task._parallelAbort || !this._owns(task, generation)) return
    if (seg._hedgeAttemptInFlight || seg._hedgeCommitted || seg.done) return
    const remaining = ctx.remainingBytes()
    const allowed = Math.max(0, Math.min(8, ctx.autoCap - Math.max(0, ctx.activeWorkers())))
    if (ctx.active.size >= allowed) return
    if (!(remaining > 0 && remaining <= this.tailHedgeMaxBytes && remaining <= (task.size || 0) * this.tailHedgeMaxRatio)) return
    const startOffset = seg.start + seg.received
    const expected = seg.end - startOffset + 1
    if (expected <= 0 || expected > this.tailHedgeMaxBytes) return
    seg._hedgeAttemptInFlight = true
    seg._hedgeCommitted = false
    let releaseHedgeDone
    seg._hedgeDone = new Promise((resolve) => { releaseHedgeDone = resolve })
    task._diagnostics.tailHedges = (task._diagnostics.tailHedges || 0) + 1
    this._emit(task, true)
    let res = null
    let committed = false
    const promise = (async () => {
      try {
        const headers = this._candidateHeaders(task, { Range: 'bytes=' + startOffset + '-' + seg.end })
        if (task._etag) headers['If-Range'] = task._etag
        else if (task._lastModified) headers['If-Range'] = task._lastModified
        const response = await this._requestWithRedirects(task, this._candidateUrl(task), headers, this.maxRedirects, generation)
        res = response.res
        ctx.responses.add(res)
        if (ctx.stopping || seg._hedgeCommitted || seg.done) { try { res.destroy() } catch { /* ignore */ } ; return }
        const status = res.statusCode || 0
        const cr = parseContentRange(res.headers['content-range'])
        if (!(status === 206 && cr && cr.start === startOffset && cr.end === seg.end && cr.total === task.size)) {
          throw new Error('hedge_range_mismatch')
        }
        const chunks = []
        let got = 0
        for await (const raw of res) {
          if (ctx.stopping || !this._owns(task, generation) || seg._hedgeCommitted || seg.done) { try { res.destroy() } catch { /* ignore */ } ; return }
          const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
          if (got + piece.length > expected) throw new Error('hedge_overflow')
          chunks.push(piece); got += piece.length
        }
        if (got !== expected) throw new Error('hedge_short_body')
        if (ctx.stopping || !this._owns(task, generation) || seg.done || seg._hedgeCommitted || ctx.stopping) return
        // Freeze the original response before touching the destination. The
        // original owns the segment until this point; after this flag its
        // write loop and recovery path both hand ownership to the hedge.
        seg._hedgeCommitted = true
        committed = true
        const exited = new Promise((resolve) => {
          if (!Array.isArray(seg._hedgeExitWaiters)) seg._hedgeExitWaiters = []
          seg._hedgeExitWaiters.push(resolve)
        })
        const active = seg._activeRes
        if (active && !active.destroyed) {
          try { active.destroy(new StewardError('STEWARD_HEDGE_WON', '尾段对冲已抢先完成，原连接让出分片', { retryable: false })) } catch { /* ignore */ }
        } else if (active && active.destroyed) {
          // Its finally has run or is about to; the waiter is resolved there.
        }
        await exited
        if (!this._owns(task, generation) || ctx.stopping) return
        if (seg.done) return
        seg._writing = true
        try {
          const whole = Buffer.concat(chunks, got)
          let written = 0
          while (written < whole.length) {
            let result
            try { result = await fh.write(whole, written, whole.length - written, startOffset + written) } catch (error) { throw this._writeError(error) }
            if (!result || !result.bytesWritten) throw new StewardError('STEWARD_WRITE_FAILED', '写入对冲尾段失败', { retryable: true })
            written += result.bytesWritten
          }
        } finally { seg._writing = false }
        if (!this._owns(task, generation) || ctx.stopping) return
        const totalBytes = seg.end - seg.start + 1
        const delta = Math.max(0, totalBytes - seg.received)
        seg.received += delta
        task.received += delta
        seg.done = true
        task._diagnostics.tailHedgeWins = (task._diagnostics.tailHedgeWins || 0) + 1
        task._diagnostics.lastProgressAt = Date.now()
        this._updateSpeed(task)
        this._emit(task, true)
      } catch (error) {
        if (!ctx.stopping && this._owns(task, generation)) {
          task._diagnostics.tailHedgeFailures = (task._diagnostics.tailHedgeFailures || 0) + 1
          task._diagnostics.lastTailHedgeError = String(error && error.message ? error.message : error).slice(0, 200)
        }
        if (committed && !seg.done && !ctx.stopping) {
          // No bytes were adopted (writes either did not start or failed
          // before completion); let the normal recovery path take over.
          seg._hedgeCommitted = false
          seg._hedgeFatalError = error
        }
      } finally {
        if (res) { ctx.responses.delete(res); try { if (!res.destroyed) res.destroy() } catch { /* ignore */ } }
        seg._hedgeAttemptInFlight = false
        releaseHedgeDone()
      }
    })()
    ctx.active.add(promise)
    promise.then(() => { ctx.active.delete(promise) }, () => { ctx.active.delete(promise) })
  }

  async _downloadMulti(task, total, generation = task._generation) {
    const partPath = task._partPath
    task.size = total
    let existingUsable = Array.isArray(task._segments) && task._segments.length > 0
    if (existingUsable) {
      try { const st = await fsp.stat(partPath); existingUsable = st.isFile() && st.size === total } catch { existingUsable = false }
    }
    if (!existingUsable) {
      const count = Math.max(1, Math.min(task._connections, Math.ceil(total / this.minSegmentSize)))
      const segSize = Math.ceil(total / count)
      const segments = []
      const parallelCount = task._parallelSources && task._expectedSha256 && Array.isArray(task._userAlternates) && task._userAlternates.length > 0 ? 1 + task._userAlternates.length : 1
      if (parallelCount > 1) task._diagnostics.parallelSources = parallelCount
      for (let start = 0, i = 0; start < total; start += segSize, i++) segments.push({ index: i, start, end: Math.min(total - 1, start + segSize - 1), received: 0, done: false, sourceIndex: i % parallelCount })
      task._segments = segments
      task.received = 0
      try {
        const fh0 = await fsp.open(partPath, 'w'); await fh0.close()
        await fsp.truncate(partPath, total)
      } catch (error) {
        throw this._writeError(error)
      }
    } else {
      task.received = task._segments.reduce((sum, seg) => sum + Math.max(0, Number(seg.received) || 0), 0)
    }
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    task.status = 'downloading'
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false
    task._verified = false
    task._diagnostics.stage = 'multi'
    task._diagnostics.lastTransportMode = 'multi_connection'
    task._diagnostics.sourceHost = task._responseMeta ? task._responseMeta.sourceHost : new URL(task.url).hostname
    task._diagnostics.sourceAuthority = task._responseMeta ? task._responseMeta.sourceAuthority : new URL(task.url).host
    task._diagnostics.lastProgressAt = Date.now()
    task._speedAt = 0; task._speedBytes = task.received
    task._parallelAbort = false
    this._emit(task, true)
    let fh
    try { fh = await fsp.open(partPath, 'r+') } catch (error) {
      if (error && error.code === 'ENOENT') { task._segments = null; throw new StewardError('STEWARD_PART_MISSING', '分片临时文件已不存在，需要重新下载', { action: '继续任务以重新取回完整文件' }) }
      throw this._writeError(error)
    }
    const pending = task._segments.filter((seg) => seg.received < (seg.end - seg.start + 1))
    let failed = null
    let rangeUnsupported = false
    const autoCap = Math.max(1, Math.min(this.autoSpeedMaxConnections, 64, this._hostAdaptiveLimit(task._diagnostics.sourceAuthority)))
    const initialWorkerTarget = Math.max(1, Math.min(task._connections, autoCap))
    let workerLimit = Math.max(1, Math.min(initialWorkerTarget, pending.length || 1))
    let activeWorkers = 0
    let spawnedWorkers = 0
    const activeSegments = new Set()
    const workers = new Set()
    let supervisor = null
    let accelerated = false
    // A bounded tail hedge for very slow final ranges. It borrows at most
    // min(8, autoCap - activeWorkers) host slots, never duplicates the whole
    // task, and is disabled under a task speed limit.
    const hedgeCtx = {
      autoCap,
      stopping: false,
      active: new Set(),
      responses: new Set(),
      activeWorkers: () => activeWorkers,
      remainingBytes: () => task._segments.reduce((sum, seg) => sum + Math.max(0, (seg.end - seg.start + 1) - (Number(seg.received) || 0)), 0),
    }
    task._tailHedgeContext = hedgeCtx
    const hasEligibleSegment = () => pending.some((candidate) => candidate && !activeSegments.has(candidate) && candidate.received < (candidate.end - candidate.start + 1))
    const stopWorkers = (reason) => {
      task._parallelAbort = true
      this._abortActive(task, reason)
    }
    const spawnWorker = () => {
      if (failed || rangeUnsupported || task._parallelAbort || activeWorkers >= workerLimit) return false
      if (!this._owns(task, generation)) return false
      if (!hasEligibleSegment()) return false
      activeWorkers += 1
      spawnedWorkers += 1
      task._activeConnections = activeWorkers
      task._diagnostics.peakConnections = Math.max(task._diagnostics.peakConnections || 0, activeWorkers)
      const run = (async () => {
        try {
          while (!failed && !rangeUnsupported && !task._parallelAbort) {
            if (!this._owns(task, generation)) throw new InterruptedError(task.status)
            let seg = null
            for (const candidate of pending) {
              if (candidate && !activeSegments.has(candidate) && candidate.received < (candidate.end - candidate.start + 1)) { seg = candidate; break }
            }
            // GHD-style tail stealing: a worker that finishes early must not idle
            // while one slow range still holds the remaining bytes. Split that
            // range in place and let this same worker take the new tail. This
            // keeps activeWorkers/workerLimit unchanged (unlike growth probes).
            if (!seg) {
              const rebalanced = splitSlowest(false)
              if (rebalanced === true) continue
              if (rebalanced === 'busy') {
                // The slowest range is inside its short fh.write() critical
                // section. Wait a tick instead of giving up and going idle.
                await new Promise((resolve) => setTimeout(resolve, 2))
                continue
              }
              break
            }
            activeSegments.add(seg)
            try { await this._downloadSegment(task, fh, seg, generation) }
            finally { activeSegments.delete(seg) }
          }
        } catch (error) {
          if (error && (error.code === 'STEWARD_RANGE_IGNORED' || error.code === 'STEWARD_SIZE_CHANGED') && !failed && !rangeUnsupported) {
            rangeUnsupported = true
            stopWorkers('STEWARD_RANGE_FALLBACK')
          } else if (!failed && !rangeUnsupported && !(error && error.code === 'STEWARD_PARALLEL_ABORTED') && task._parallelAbort !== true) {
            failed = error
            stopWorkers('STEWARD_SEGMENT_FAILED')
          }
        } finally {
          activeWorkers -= 1
          task._activeConnections = activeWorkers
        }
      })()
      const tracked = run.finally(() => { workers.delete(tracked) })
      workers.add(tracked)
      return true
    }
    const splitRange = (target) => {
      const remaining = (target.end - target.start + 1) - target.received
      if (remaining < this.autoSpeedMinSegmentBytes) return false
      const offset = target.start + target.received
      const oldEnd = target.end
      const half = Math.floor(remaining / 2)
      const splitStart = offset + half
      if (half < 1 || splitStart <= offset || splitStart > oldEnd) return false
      target.end = splitStart - 1
      const tail = { index: task._segments.length, start: splitStart, end: oldEnd, received: 0, done: false, sourceIndex: Math.max(0, Number(target.sourceIndex) || 0) }
      task._segments.push(tail)
      pending.push(tail)
      return true
    }
    const splitSlowest = (grow = true) => {
      if (failed || rangeUnsupported || task._parallelAbort || !this._owns(task, generation)) return false
      if (grow && workerLimit >= autoCap) return false
      let target = null
      let bestRemaining = 0
      let busy = false
      for (const seg of activeSegments) {
        const remaining = (seg.end - seg.start + 1) - seg.received
        if (seg._writing) {
          if (remaining >= this.autoSpeedMinSegmentBytes) busy = true
          continue
        }
        if (remaining > bestRemaining) { bestRemaining = remaining; target = seg }
      }
      if (!target) return !grow && busy ? 'busy' : false
      if (!splitRange(target)) return false
      if (grow) {
        workerLimit = Math.min(autoCap, workerLimit + 1)
        spawnWorker()
      } else {
        task._diagnostics.tailRebalances = (task._diagnostics.tailRebalances || 0) + 1
      }
      return true
    }
    // GHD restores the configured parallelism on resume by splitting the
    // largest unfinished range again. Without this a task paused near its tail
    // wakes up with one worker and can no longer accelerate.
    while (pending.length < initialWorkerTarget) {
      let largest = null
      let bestRemaining = 0
      for (const seg of pending) {
        if (!seg || activeSegments.has(seg) || seg.received >= (seg.end - seg.start + 1)) continue
        const remaining = (seg.end - seg.start + 1) - seg.received
        if (remaining > bestRemaining) { bestRemaining = remaining; largest = seg }
      }
      if (!largest || !splitRange(largest)) break
    }
    workerLimit = Math.max(1, Math.min(initialWorkerTarget, pending.length || 1))
    for (let i = 0; i < workerLimit; i++) spawnWorker()
    if (pending.length > 0 && task._autoSpeedUp !== false && !(task._speedLimit > 0)) {
      const sampleMs = this.autoSpeedSampleMs
      const windowSize = Math.max(2, Math.min(20, Math.ceil(this.autoSpeedProbeWindowMs / sampleMs)))
      let history = []
      let lastBytes = task.received
      let lastAt = Date.now()
      let probeStart = 0
      let initialWorkers = 0
      let initialSpeed = 0
      let probeAdded = 0
      let confirmedWindows = 0
      let acceptedRounds = 0
      let failedProbes = 0
      let cooldownUntil = 0
      let everAccepted = false
      const stopAcceleration = (reason) => {
        accelerated = true
        if (supervisor) { clearInterval(supervisor); supervisor = null }
        task._diagnostics.speedUpStoppedReason = reason
        if (task._diagnostics.accelerationState !== 'accepted') task._diagnostics.accelerationState = 'stopped'
        this._emit(task, true)
      }
      const assessStability = (values) => {
        const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
        const maxDeviation = values.length && mean > 0 ? Math.max(...values.map((value) => Math.abs(value - mean) / mean)) : 0
        return { mean, relativeDeviation: Number(maxDeviation.toFixed(4)), stable: mean > 0 && maxDeviation <= this.autoSpeedMaxDeviation + 1e-9 }
      }
      const launchProbe = (baseline) => {
        if (failed || rangeUnsupported || task._parallelAbort || task.status !== 'downloading' || accelerated) return
        initialWorkers = activeWorkers
        initialSpeed = baseline
        delete task._diagnostics.speedUpStoppedReason
        delete task._diagnostics.failedSpeedProbes
        confirmedWindows = 0
        probeStart = Date.now()
        history = []
        lastBytes = task.received
        lastAt = Date.now()
        cooldownUntil = 0
        delete task._diagnostics.nextSpeedProbeAt
        // Grow geometrically after every verified round: 4, 8, 16, 32...
        // until the cap. A single slow ramp should not leave most of the
        // available concurrency unused for the whole transfer.
        const splitBudget = Math.max(1, Math.min(
          this.autoSpeedSplitsPerProbe * Math.pow(2, Math.min(4, acceptedRounds)),
          autoCap - workerLimit,
        ))
        let splits = 0
        for (let i = 0; i < splitBudget; i++) {
          if (workerLimit >= autoCap || !splitSlowest()) break
          splits += 1
        }
        probeAdded = Math.max(0, activeWorkers - initialWorkers)
        if (splits > 0) {
          task._diagnostics.speedUps = (task._diagnostics.speedUps || 0) + probeAdded
          if (!everAccepted) task._diagnostics.accelerationState = 'testing'
          task._diagnostics.currentSpeedProbe = { startedAt: probeStart, baselineWorkers: initialWorkers, addedConnections: probeAdded, baselineBytesPerSec: Math.round(initialSpeed) }
          this._emit(task, true)
        } else if (workerLimit >= autoCap) stopAcceleration('max_connections_reached')
        else stopAcceleration('no_splittable_segment')
      }
      const tick = () => {
        if (failed || rangeUnsupported || task._parallelAbort || task.status !== 'downloading' || accelerated) return
        if (task._speedLimit > 0) { stopAcceleration('speed_limit_enabled'); return }
        const now = Date.now()
        const dt = (now - lastAt) / 1000
        if (dt <= 0) return
        const speed = Math.max(0, (task.received - lastBytes) / dt)
        lastBytes = task.received
        lastAt = now
        history.push(speed)
        if (history.length > windowSize) history.shift()
        this._observeHostSample(task, task._diagnostics.sourceAuthority || task._diagnostics.sourceHost, speed)
        if (probeStart === 0) {
          // Keep gathering a fresh baseline while cooling down. A transient
          // bad window gets another chance instead of disabling acceleration
          // permanently for the rest of a very large download.
          if (now < cooldownUntil || history.length < windowSize) return
          const baseline = history.reduce((sum, value) => sum + value, 0) / history.length
          const stability = assessStability(history)
          task._diagnostics.lastStabilityCheck = { at: now, bytesPerSec: Math.round(stability.mean), relativeDeviation: stability.relativeDeviation, stable: stability.stable, threshold: this.autoSpeedMaxDeviation }
          if (baseline > 0 && stability.stable) {
            history = []
            lastBytes = task.received
            lastAt = now
            launchProbe(baseline)
          } else if (baseline > 0) {
            // Noisy or still-warming throughput is not a sound baseline.
            // Keep observing; only expand after the samples settle within the
            // configured deviation band.
            task._diagnostics.stabilityDeferred = (task._diagnostics.stabilityDeferred || 0) + 1
            const hostProfile = this._hostProfiles.get(String(task._diagnostics.sourceAuthority || task._diagnostics.sourceHost || '').toLowerCase())
            if (hostProfile) hostProfile.stabilityDeferrals = (hostProfile.stabilityDeferrals || 0) + 1
            history = []
            lastBytes = task.received
            lastAt = now
            this._emit(task, true)
          }
          return
        }
        if (history.length < windowSize || now - probeStart < this.autoSpeedProbeWindowMs) return
        const avg = history.reduce((sum, value) => sum + value, 0) / history.length
        const workerRatio = initialWorkers > 0 ? probeAdded / initialWorkers : 0
        const speedRatio = initialSpeed > 0 ? (avg - initialSpeed) / initialSpeed : 0
        const requiredGain = Math.max(this.autoSpeedMinGain, this.autoSpeedEfficiency * workerRatio)
        task._diagnostics.lastSpeedProbe = {
          at: now,
          baselineWorkers: initialWorkers,
          addedConnections: probeAdded,
          baselineBytesPerSec: Math.round(initialSpeed),
          observedBytesPerSec: Math.round(avg),
          workerGainRatio: Number(workerRatio.toFixed(4)),
          speedGainRatio: Number(speedRatio.toFixed(4)),
          requiredGainRatio: Number(requiredGain.toFixed(4)),
          stabilityRelativeDeviation: assessStability(history).relativeDeviation,
        }
        const recordRound = (accepted, reason) => {
          const rows = Array.isArray(task._diagnostics.speedProbeHistory) ? task._diagnostics.speedProbeHistory.slice(-23) : []
          rows.push(Object.assign({}, task._diagnostics.lastSpeedProbe, { accepted, reason }))
          task._diagnostics.speedProbeHistory = rows
        }
        delete task._diagnostics.currentSpeedProbe
        if (workerRatio <= 0 || speedRatio < requiredGain) {
          recordRound(false, workerRatio <= 0 ? 'no_workers_added' : 'gain_below_required')
          failedProbes += 1
          task._diagnostics.failedSpeedProbes = failedProbes
          probeStart = 0
          if (workerLimit >= autoCap) { stopAcceleration('max_connections_reached'); return }
          if (failedProbes >= this.autoSpeedMaxFailedProbes) {
            // Leave _autoSpeedUp enabled so a later resume can probe again;
            // the stopped state makes the UI honest for this run.
            task._diagnostics.accelerationState = 'stopped'
            stopAcceleration('probe_no_positive_net_gain')
            return
          }
          cooldownUntil = now + this.autoSpeedRetryCooldownMs
          task._diagnostics.nextSpeedProbeAt = cooldownUntil
          history = []
          lastBytes = task.received
          lastAt = now
          if (!everAccepted) task._diagnostics.accelerationState = 'testing'
          this._emit(task, true)
          return
        }
        failedProbes = 0
        everAccepted = true
        task._diagnostics.failedSpeedProbes = 0
        task._diagnostics.accelerationState = 'accepted'
        confirmedWindows += 1
        if (confirmedWindows < this.autoSpeedEvidenceWindows) {
          probeStart = now
          history = []
          lastBytes = task.received
          lastAt = now
          return
        }
        task._diagnostics.verifiedSpeedUps = (task._diagnostics.verifiedSpeedUps || 0) + probeAdded
        task._diagnostics.acceptedSpeedProbes = (task._diagnostics.acceptedSpeedProbes || 0) + 1
        recordRound(true, 'net_gain_verified')
        acceptedRounds += 1
        if (workerLimit >= autoCap) { stopAcceleration('max_connections_reached'); return }
        // Verified gain buys the next, larger concurrency probe immediately.
        launchProbe(avg)
      }
      supervisor = setInterval(tick, sampleMs)
      if (typeof supervisor.unref === 'function') supervisor.unref()
    }
    try {
      while (true) {
        if (!this._owns(task, generation) || failed || rangeUnsupported || task._parallelAbort) {
          if (failed || rangeUnsupported || task._parallelAbort) stopWorkers('STEWARD_SEGMENT_STOP')
          await Promise.allSettled(Array.from(workers))
          break
        }
        if (workers.size === 0) {
          let restarted = false
          while (activeWorkers < workerLimit) { if (!spawnWorker()) break; restarted = true }
          if (!restarted) break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    } finally {
      if (supervisor) clearInterval(supervisor)
      await Promise.allSettled(Array.from(workers))
      hedgeCtx.stopping = true
      if (hedgeCtx.active.size > 0) {
        this._abortActive(task, 'STEWARD_HEDGE_CANCELLED')
        await Promise.allSettled(Array.from(hedgeCtx.active))
      }
      if (task._tailHedgeContext === hedgeCtx) delete task._tailHedgeContext
      try { await fh.close() } catch { /* ignore */ }
      task._activeConnections = 0
      task._parallelAbort = false
      this._observeHostCapacity(task, task._diagnostics.peakConnections || activeWorkers, !rangeUnsupported)
    }
    if (rangeUnsupported && !failed) {
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      task._diagnostics.fallbackSingle = true
      task._diagnostics.speedUpStoppedReason = 'range_not_supported_or_source_changed'
      task._autoSpeedUp = false
      task._segments = null; task.received = 0; task._etag = null; task._lastModified = null; task.size = null
      try { await fsp.truncate(partPath, 0) } catch { /* opening w below recreates */ }
      this._emit(task, true)
      const initial = await this._requestWithRedirects(task, this._candidateUrl(task), this._candidateHeaders(task), this.maxRedirects, generation)
      await this._downloadSingle(task, initial, 0, generation)
      return
    }
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    if (failed) throw failed
    for (const seg of task._segments) if (seg.received < (seg.end - seg.start + 1)) throw new StewardError('STEWARD_SEGMENT_INCOMPLETE', '分片下载未完成：segment ' + seg.index + '，可恢复续传', { retryable: true, action: '继续任务以从已保存的字节偏移恢复' })
    task.received = total
    task._sizeVerified = true
    task._diagnostics.stage = 'verifying'
    this._emit(task, true)
    await this._verifyAndFinalizePart(task, generation)
  }

  async _downloadSegment(task, fh, seg, generation) {
    let recoveries = 0
    while (seg.received < (seg.end - seg.start + 1)) {
      if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
      if (seg._hedgeCommitted) {
        if (seg._hedgeDone) await seg._hedgeDone
        if (seg._hedgeFatalError) throw seg._hedgeFatalError
        if (seg.done) return
      }
      try {
        await this._downloadSegmentOnce(task, fh, seg, generation)
      } catch (error) {
        if ((error && error.code === 'STEWARD_HEDGE_WON') || seg._hedgeCommitted) {
          if (seg._hedgeDone) await seg._hedgeDone
          if (seg._hedgeFatalError) throw seg._hedgeFatalError
          if (seg.done) return
          if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
          // The hedge failed before adoption. The original range still owns
          // its bytes and can continue with the normal recovery path.
          continue
        }
        if (Number(seg.sourceIndex) > 0 && task._parallelSources && this._owns(task, generation) && !task._parallelAbort) {
          const altUrl = Array.isArray(task._userAlternates) ? task._userAlternates[Number(seg.sourceIndex) - 1] : ''
          let altHost = ''
          try { altHost = altUrl ? new URL(altUrl).host : '' } catch { /* invalid alternate is ignored */ }
          if (altHost) {
            this._recordSource(task, altHost, false, String(error && error.message ? error.message : error))
            task._diagnostics.parallelSourceFallbacks = (task._diagnostics.parallelSourceFallbacks || 0) + 1
            task._diagnostics.lastParallelSourceFallback = { segment: seg.index, sourceHost: altHost, code: String((error && error.code) || 'STEWARD_ALT_SOURCE_ERROR'), reason: String(error && error.message ? error.message : error).slice(0, 160), at: Date.now() }
          }
          // A cross-origin alternate is opportunistic only. Preserve bytes in
          // this range and continue its remaining offset from the selected primary
          // (or explicit failover candidate); never abort the whole task for it.
          seg.sourceIndex = 0
          this._emit(task, true)
          continue
        }
        if (error && (error.code === 'STEWARD_RANGE_IGNORED' || error.code === 'STEWARD_SIZE_CHANGED')) throw error
        if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
        const retryable = (error instanceof StewardError && error.retryable === true) || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(String(error && error.code))
        if (!retryable || recoveries >= this.segmentMaxRecoveries) throw error
        recoveries += 1
        task._diagnostics.stallRecoveries = (task._diagnostics.stallRecoveries || 0) + 1
        task._diagnostics.lastRecovery = { segment: seg.index, code: (error && error.code) || 'STEWARD_SEGMENT_STALL', at: Date.now(), attempt: recoveries }
        this._emit(task, true)
        const waitMs = Math.min(2000, 200 * Math.pow(2, recoveries))
        const until = Date.now() + waitMs
        while (Date.now() < until) {
          if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
          await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, until - Date.now()))))
        }
      }
    }
    seg.done = true
  }

  async _downloadSegmentOnce(task, fh, seg, generation) {
    const requestEnd = seg.end
    if (seg.received >= (seg.end - seg.start + 1)) { seg.done = true; return }
    if (seg._hedgeCommitted) throw new StewardError('STEWARD_HEDGE_WON', '尾段对冲正在接管该分片', { retryable: false })
    let offset = seg.start + seg.received
    const altSourceIndex = task._parallelSources && task._expectedSha256 && Number(seg.sourceIndex) > 0 && Array.isArray(task._userAlternates) && task._userAlternates[Number(seg.sourceIndex) - 1]
      ? Math.floor(Number(seg.sourceIndex)) : 0
    const altUrl = altSourceIndex > 0 ? task._userAlternates[altSourceIndex - 1] : ''
    const headers = altUrl
      ? headersForRedirect(task._headers, task.url, altUrl)
      : this._candidateHeaders(task)
    headers.Range = 'bytes=' + offset + '-' + requestEnd
    // ETag / Last-Modified belong to one origin. Never send the primary's
    // validator to a different origin; the caller's SHA-256 is the cross-origin
    // content commitment that makes mixed-origin segments safe.
    if (altUrl) task._diagnostics.parallelSourceRequests = (task._diagnostics.parallelSourceRequests || 0) + 1
    else {
      if (task._etag) headers['If-Range'] = task._etag
      else if (task._lastModified) headers['If-Range'] = task._lastModified
    }
    const { res } = await this._requestWithRedirects(task, altUrl || this._candidateUrl(task), headers, this.maxRedirects, generation)
    seg._activeRes = res
    let watchdog = null
    let hedgeTimer = null
    let lastProgressAt = Date.now()
    let windowStartedAt = lastProgressAt
    let windowBytes = 0
    let progressed = false
    const armWatchdog = () => {
      if (watchdog) return
      const tick = Math.max(100, Math.min(1000, Math.floor(this.segmentStallMs / 4)))
      watchdog = setInterval(() => {
        const now = Date.now()
        if (now - lastProgressAt >= this.segmentStallMs) {
          try { res.destroy(new StewardError('STEWARD_STALL', '分片 ' + seg.index + ' 连续 ' + this.segmentStallMs + 'ms 没有新字节，判定停滞', { retryable: true, action: '已自动从断点恢复该分片' })) } catch { /* ignore */ }
          return
        }
        if (task._speedLimit || this.minSegmentBytesPerSec <= 0 || now - windowStartedAt < this.segmentStallMs) return
        const elapsed = now - windowStartedAt
        const rate = windowBytes * 1000 / elapsed
        if (rate < this.minSegmentBytesPerSec) {
          task._diagnostics.slowTrickle = { segment: seg.index, bytes: windowBytes, elapsedMs: elapsed, bytesPerSec: Math.round(rate), at: now }
          try { res.destroy(new StewardError('STEWARD_STALL', '分片 ' + seg.index + ' 有效速率仅 ' + Math.round(rate) + ' B/s，低于最低有效速率，已中断并交由分片恢复', { retryable: true, action: '将只重试该慢分片，不影响其他健康分片' })) } catch { /* ignore */ }
          return
        }
        windowStartedAt = now
        windowBytes = 0
      }, tick)
      if (typeof watchdog.unref === 'function') watchdog.unref()
    }
    const hedgeContext = task._tailHedgeContext
    if (hedgeContext && this.tailHedgeEnabled && !(task._speedLimit > 0)) {
      let hedgeLastAt = Date.now()
      let hedgeLastBytes = seg.received
      hedgeTimer = setInterval(() => {
        if (hedgeContext.stopping || seg.done || seg._hedgeCommitted || !this._owns(task, generation) || task._parallelAbort) return
        const now = Date.now()
        const elapsed = now - hedgeLastAt
        const bytes = seg.received - hedgeLastBytes
        const rate = elapsed > 0 ? bytes * 1000 / elapsed : 0
        hedgeLastAt = now
        hedgeLastBytes = seg.received
        if (rate < this.tailHedgeSlowBps) this._startTailHedge(task, fh, seg, generation)
      }, Math.max(50, this.tailHedgeDelayMs))
      if (typeof hedgeTimer.unref === 'function') hedgeTimer.unref()
    }
    try {
      const status = res.statusCode || 0
      const cr = parseContentRange(res.headers['content-range'])
      const remoteEtag = res.headers.etag || null
      const remoteLastModified = res.headers['last-modified'] || null
      const validatorChanged = !altUrl && ((task._etag && remoteEtag && task._etag !== remoteEtag) || (!task._etag && task._lastModified && remoteLastModified && task._lastModified !== remoteLastModified))
      if (validatorChanged) throw new StewardError('STEWARD_SIZE_CHANGED', '下载期间远端文件版本已变化，停止拼接并重新下载一致版本', { action: '自动从头下载最新版本' })
      if (status === 200 && !cr) {
        if (altUrl) throw new StewardError('STEWARD_ALT_SOURCE_INVALID', '备用源未按 Range 返回分片（HTTP 200），该分片将改由主源下载', { retryable: true })
        const error = new StewardError('STEWARD_RANGE_IGNORED', '服务器未按 Range 返回分片（HTTP 200），将自动退回单流下载', { retryable: false })
        throw error
      }
      if (!(status === 206 || (status === 200 && cr))) throw new StewardError('STEWARD_RANGE_INVALID', '服务器返回了意外的 Range 状态：HTTP ' + status, { retryable: true })
      if (altUrl && cr && cr.total != null && task.size != null && cr.total !== task.size) throw new StewardError('STEWARD_ALT_SOURCE_MISMATCH', '备用源文件大小与主源不一致，该分片将改由主源下载', { retryable: true })
      if (!cr || cr.start !== offset || cr.end > requestEnd || cr.total !== task.size || cr.end < cr.start) {
        if (cr && cr.total != null && task.size != null && cr.total !== task.size) throw new StewardError('STEWARD_SIZE_CHANGED', '下载期间远端文件大小已变化，停止拼接并需要重新校验', { action: '取消后重新下载' })
        if (cr && cr.start !== offset) throw new StewardError('STEWARD_RANGE_MISMATCH', '服务器返回的分片起点不匹配：需要 ' + offset + '，实际 ' + cr.start, { retryable: true, action: '已交由分片恢复重试；持续失败请更换来源' })
        throw new StewardError('STEWARD_RANGE_INVALID', '服务器返回的 Content-Range 与分片请求不匹配', { retryable: true })
      }
      const cl = res.headers['content-length'] != null && /^\d+$/.test(String(res.headers['content-length'])) ? Number(res.headers['content-length']) : null
      if (status === 206 && cl != null && cl !== cr.end - cr.start + 1) throw new StewardError('STEWARD_LENGTH_MISMATCH', '分片 Content-Length 与 Content-Range 不一致', { retryable: true, action: '已自动重试该分片' })
      task._diagnostics.lastProgressAt = Date.now()
      armWatchdog()
      for await (const chunk of res) {
        armWatchdog()
        if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
        if (seg._hedgeCommitted) throw new StewardError('STEWARD_HEDGE_WON', '尾段对冲已接管该分片', { retryable: false })
        const available = seg.end - offset + 1
        if (available <= 0) break
        let buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (buf.length > available) buf = buf.subarray(0, available)
        if (buf.length > 0) {
          // Pace before write/progress so resume bursts cannot bypass the
          // shared limit or make the displayed rate spike momentarily.
          await this._throttle(task, buf.length)
          if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
          if (seg._hedgeCommitted) throw new StewardError('STEWARD_HEDGE_WON', '尾段对冲已接管该分片', { retryable: false })
          seg._writing = true
          try {
            let written = 0
            while (written < buf.length) {
              let result
              try { result = await fh.write(buf, written, buf.length - written, offset + written) } catch (error) { throw this._writeError(error) }
              if (!result || !result.bytesWritten) throw new StewardError('STEWARD_WRITE_FAILED', '写入分片失败', { retryable: true })
              written += result.bytesWritten
            }
          } finally { seg._writing = false }
          if (!this._owns(task, generation) || task._parallelAbort) throw new StewardError('STEWARD_PARALLEL_ABORTED', '并行传输已停止')
          if (seg._hedgeCommitted) throw new StewardError('STEWARD_HEDGE_WON', '尾段对冲已接管该分片', { retryable: false })
          offset += buf.length
          seg.received += buf.length
          task.received += buf.length
          progressed = true
          lastProgressAt = Date.now()
          windowBytes += buf.length
          task._diagnostics.lastProgressAt = lastProgressAt
          this._updateSpeed(task)
          this._emit(task)
        }
        if (offset > seg.end) break
      }
      if (offset > seg.end) { seg.done = true; return }
      // A server may cap a response below the requested range. Continue from the received boundary.
      if (offset === cr.end + 1) return
      throw new StewardError('STEWARD_EARLY_EOF', '分片连接提前结束：' + Math.max(0, Math.min(seg.end, cr.end) - offset + 1) + ' 字节缺失', { retryable: true, action: '已保留正常字节，将仅重试该分片缺失部分' })
    } catch (error) {
      if (!progressed && !(error instanceof StewardError)) {
        // Node may surface a destroyed response as a bare error; keep a stable code for recovery policy.
        if (error && typeof error.code !== 'string') error.code = 'STEWARD_SEGMENT_STREAM_ERROR'
      }
      throw error
    } finally {
      if (watchdog) clearInterval(watchdog)
      if (hedgeTimer) clearInterval(hedgeTimer)
      try { if (!res.destroyed) res.destroy() } catch { /* ignore */ }
      if (task._res === res) task._res = null
      if (seg._activeRes === res) seg._activeRes = null
      if (Array.isArray(seg._hedgeExitWaiters) && seg._hedgeExitWaiters.length > 0) {
        const waiters = seg._hedgeExitWaiters.splice(0)
        for (const resolve of waiters) resolve()
      }
    }
  }

  async _verifyAndFinalizePart(task, generation = task._generation) {
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    const st = await fsp.stat(task._partPath).catch(() => null)
    if (!st || !st.isFile()) throw new StewardError('STEWARD_PART_MISSING', '临时文件不存在，无法完成校验', { retryable: true, action: '继续任务以重新取得文件' })
    if (task.size != null && st.size !== task.size) {
      throw new StewardError('STEWARD_SIZE_MISMATCH', '临时文件大小与预期不一致：' + st.size + ' / ' + task.size, { retryable: true, action: '已保留临时文件；继续任务只补齐缺失部分' })
    }
    if (task.size == null) task._sizeVerified = false
    let segments = null
    if (Array.isArray(task._segments)) {
      const sorted = task._segments.slice().sort((a, b) => a.start - b.start)
      let cursor = 0
      segments = []
      for (const seg of sorted) {
        if (seg.start !== cursor || seg.end < seg.start || seg.received !== seg.end - seg.start + 1) throw new StewardError('STEWARD_PROOF_MISMATCH', '分片映射存在空洞或重叠，拒绝完成文件', { retryable: true, action: '继续任务修复缺失分片' })
        segments.push({ index: seg.index, start: seg.start, end: seg.end, received: seg.received })
        cursor = seg.end + 1
      }
      if (task.size == null || cursor !== task.size) throw new StewardError('STEWARD_PROOF_MISMATCH', '分片未覆盖文件全长，拒绝完成文件', { retryable: true })
    }
    const clearAfterMismatch = async () => {
      task._verified = false
      try { await fsp.rm(task._partPath, { force: true }) } catch { /* ignore */ }
      task.received = 0
      task._segments = null
      task._etag = null
      task._lastModified = null
    }
    let sha256Verified = false
    let integrityProof = null
    if (task._expectedSha256) {
      const actual = await sha256File(task._partPath)
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      if (actual !== task._expectedSha256) {
        await clearAfterMismatch()
        throw new StewardError('STEWARD_SHA_MISMATCH', 'SHA-256 校验失败：期望 ' + task._expectedSha256 + '，实际 ' + actual, { retryable: true, action: '临时文件已清除，重试时会重新下载并再次校验' })
      }
      sha256Verified = true
      integrityProof = { algorithm: 'sha256', expected: task._expectedSha256, actual, source: task._sha256Source || (task._expectedIntegrity && task._expectedIntegrity.source) || 'caller_sha256', verified: true }
    }
    if (task._expectedIntegrity) {
      const expected = task._expectedIntegrity
      const alreadyChecked = expected.algorithm === 'sha256' && sha256Verified && task._expectedSha256 === expected.digestHex
      const actual = alreadyChecked ? expected.digestHex : await hashFile(task._partPath, expected.algorithm)
      if (!this._owns(task, generation)) throw new InterruptedError(task.status)
      if (actual !== expected.digestHex) {
        await clearAfterMismatch()
        const code = expected.algorithm === 'sha256' ? 'STEWARD_SHA_MISMATCH' : 'STEWARD_INTEGRITY_MISMATCH'
        throw new StewardError(code, expected.algorithm.toUpperCase() + ' 提供方完整性校验失败（' + expected.source + '）：期望 ' + expected.digestHex + '，实际 ' + actual, { retryable: true, action: '临时文件已清除，重试时会重新下载并再次校验' })
      }
      integrityProof = { algorithm: expected.algorithm, expected: expected.digestHex, actual, source: expected.source, verified: true }
      if (expected.algorithm === 'sha256' && !task._expectedSha256) { task._expectedSha256 = expected.digestHex; task._sha256Source = expected.source }
    }
    task._verified = sha256Verified || !!(integrityProof && integrityProof.verified)
    if (integrityProof && task._diagnostics.providerIntegritySource) task._diagnostics.providerIntegrityStatus = 'verified'
    task._completionProof = { knownSize: task.size != null, expectedSize: task.size, actualSize: st.size, sizeVerified: task._sizeVerified === true, sha256: sha256Verified ? task._expectedSha256 : null, sha256Verified, integrity: integrityProof, segments, verifiedAt: Date.now() }
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    if (task._conflict === 'overwrite') { try { await fsp.rm(task._finalPath, { force: true }) } catch { /* ignore */ } }
    try { await fsp.rename(task._partPath, task._finalPath) } catch (error) {
      if (task._conflict === 'overwrite' && (error.code === 'EEXIST' || error.code === 'EPERM')) {
        await fsp.rm(task._finalPath, { force: true })
        await fsp.rename(task._partPath, task._finalPath)
      } else throw error
    }
    if (task._preserveLastModified && task._lastModified) {
      const mtime = new Date(task._lastModified)
      if (!Number.isNaN(mtime.getTime())) { try { await fsp.utimes(task._finalPath, new Date(), mtime) } catch { /* mtime is best-effort */ } }
    }
  }

  _notifyWaiters() {
    for (const waiter of this._waiters.slice()) {
      const tasks = waiter.ids.map((id) => this.tasks.get(id)).filter(Boolean)
      const done = tasks.length === waiter.ids.length && tasks.every((t) => TERMINAL.has(t.status))
      if (!done) continue
      this._waiters = this._waiters.filter((w) => w !== waiter)
      clearTimeout(waiter.timer)
      waiter.resolve({ timedOut: false, tasks: tasks.map((t) => this.snapshot(t)) })
    }
  }

  wait(ids, timeoutMs = 60000) {
    const list = Array.isArray(ids) ? ids : [ids]
    const tasks = list.map((id) => this.tasks.get(id)).filter(Boolean)
    if (tasks.length > 0 && tasks.every((t) => TERMINAL.has(t.status))) return Promise.resolve({ timedOut: false, tasks: tasks.map((t) => this.snapshot(t)) })
    return new Promise((resolve) => {
      const waiter = { ids: list, resolve, timer: null }
      waiter.timer = setTimeout(() => {
        this._waiters = this._waiters.filter((w) => w !== waiter)
        const current = list.map((id) => this.tasks.get(id)).filter(Boolean).map((t) => this.snapshot(t))
        resolve({ timedOut: true, tasks: current })
      }, Math.max(1, Math.min(600000, Number(timeoutMs) || 60000)))
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref()
      this._waiters.push(waiter)
    })
  }

  list() { return Array.from(this.tasks.values()).map((t) => this.snapshot(t)) }
  get(id) { const t = this.tasks.get(id); return t ? this.snapshot(t) : null }

  pause(id) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('任务不存在：' + id)
    task._generation = (task._generation || 0) + 1
    if (task.status === 'queued') {
      task.status = 'paused'
      task._resumeOnReload = false
      this.queue = this.queue.filter((t) => t !== task)
      task.speed = 0; task.eta = null; task._speedAt = 0; task._speedBytes = task.received || 0
      this._emit(task, true); this._notifyWaiters()
      return this.snapshot(task)
    }
    if (task.status === 'downloading' || task.status === 'connecting') {
      task.status = 'paused'
      task._resumeOnReload = false
      task.error = null
      task.speed = 0; task.eta = null; task._speedAt = 0; task._speedBytes = task.received || 0
      this._emit(task, true)
      this._abortActive(task, 'STEWARD_PAUSED')
      return this.snapshot(task)
    }
    throw new Error('任务当前状态不能暂停：' + task.status)
  }

  resume(id) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('任务不存在：' + id)
    const hasPart = Boolean(task._partPath) && fs.existsSync(task._partPath)
    if (!(task.status === 'paused' || task.status === 'waiting_network' || (task.status === 'failed' && hasPart))) throw new Error('任务当前状态不能继续：' + task.status)
    task._generation = (task._generation || 0) + 1
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false; task.finishedAt = null; task.status = 'queued'
    task._resumeOnReload = true
    task._diagnostics.stage = 'queued'
    task._retryAt = 0
    task._rateAnchor = 0; task._rateBytes = 0; task._rateChain = Promise.resolve()
    if (!task._running && !this.queue.includes(task)) this.queue.push(task)
    this._emit(task, true)
    this._pump()
    return this.snapshot(task)
  }

  async cancel(id) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('任务不存在：' + id)
    if (task.status === 'completed') throw new Error('已完成的任务不能取消，请用 remove 删除')
    if (TERMINAL.has(task.status)) return this.snapshot(task)
    task._generation = (task._generation || 0) + 1
    task.status = 'cancelled'; task.finishedAt = new Date().toISOString(); task.speed = 0; task.eta = null
    task._resumeOnReload = false
    task._diagnostics.stage = 'cancelled'
    this.queue = this.queue.filter((t) => t !== task)
    this._emit(task, true); this._notifyWaiters()
    this._abortActive(task, 'STEWARD_CANCELLED')
    const running = task._runPromise
    if (running) { try { await running } catch { /* cleanup below is authoritative */ } }
    await this._cleanupCancelled(task)
    this._emit(task, true)
    return this.snapshot(task)
  }

  async _cleanupCancelled(task) {
    if (task._partPath) { try { await fsp.rm(task._partPath, { force: true }) } catch { /* ignore */ } }
    if (task._finalPath) this.reserved.delete(this._pathKey(task._finalPath))
    task._segments = null
    task._etag = null
    task._lastModified = null
  }

  async remove(id, options = {}) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('任务不存在：' + id)
    const partExisted = Boolean(task._partPath) && fs.existsSync(task._partPath)
    let fileDeleted = false
    if (!TERMINAL.has(task.status)) {
      await this.cancel(id)
      await this._cleanupCancelled(task)
    } else if (TERMINAL.has(task.status)) {
      await this._cleanupCancelled(task)
    }
    if (options.deleteFile === true) {
      if (task._finalPath && fs.existsSync(task._finalPath)) {
        try { await fsp.rm(task._finalPath, { force: true }); fileDeleted = !fs.existsSync(task._finalPath) } catch { /* report truthful state below */ }
      }
    }
    this.tasks.delete(id)
    if (task._finalPath) this.reserved.delete(this._pathKey(task._finalPath))
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return { ok: true, id, fileDeleted, partialDeleted: partExisted && !fs.existsSync(task._partPath || '') }
  }

  dispose() {
    this.disposed = true
    if (this._networkTimer) { clearInterval(this._networkTimer); this._networkTimer = null }
    for (const task of this.tasks.values()) {
      if (task.status === 'queued') {
        task.status = 'paused'
        task._resumeOnReload = true
        task._diagnostics.stage = 'paused'
        this.queue = this.queue.filter((t) => t !== task)
      }
      else if (task.status === 'connecting' || task.status === 'downloading' || task.status === 'waiting_network') {
        task.status = 'paused'
        task._resumeOnReload = true
        task._diagnostics.stage = 'paused'
        task.error = null
        task.speed = 0
        task.eta = null
        this._abortActive(task, 'STEWARD_DISPOSED')
      }
    }
    for (const waiter of this._waiters.splice(0)) { clearTimeout(waiter.timer); waiter.resolve({ timedOut: true, tasks: this.list() }) }
    this.queue = []
    this._flushStateSync()
    this._flushHostProfilesSync()
    this._releaseStateLock()
    this.events.dispose()
  }
}
