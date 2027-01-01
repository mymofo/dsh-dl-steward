/**
 * Pure URL parsing, filename handling, and download header utilities.
 * Extracted from downloader.js for R3; the engine re-exports every helper.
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

/**
 * Convert a public GitHub archive page URL (…/archive/refs/tags/v1.zip) to its
 * equivalent official codeload endpoint (codeload.github.com/…/zip/refs/tags/v1).
 * This is the same GitHub artifact on an official host, useful when github.com
 * itself is slow or unreachable while codeload is available.
 */
export function parseGitHubArchiveUrl(value) {
  let u
  try { u = validateDownloadUrl(value) } catch { return null }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.port || u.username || u.password) return null
  if (u.search || u.hash) return null
  const match = u.pathname.match(/^\/([^/]+)\/([^/]+)\/archive\/(refs\/(?:heads|tags)\/[^/]+)\.(zip|tar\.gz)$/)
  if (!match) return null
  const format = match[4] === 'zip' ? 'zip' : 'tar.gz'
  return 'https://codeload.github.com/' + match[1] + '/' + match[2] + '/' + format + '/' + match[3]
}

/** Ordered, de-duplicated transport plan for a public GitHub release asset, raw file or archive URL. */
export function buildGitHubMirrorPlan(value, prefixes = DEFAULT_GITHUB_MIRROR_PREFIXES) {
  const original = String(value || '').trim()
  const archiveCodeload = parseGitHubArchiveUrl(original)
  if (!parseGitHubReleaseUrl(original) && !parseGitHubRawUrl(original) && !archiveCodeload) return []
  if (archiveCodeload) {
    const archivePlan = [archiveCodeload]
    if (!archivePlan.includes(original)) archivePlan.push(original)
    return archivePlan
  }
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

export function sanitizeDiagnosticValue(value) {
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
