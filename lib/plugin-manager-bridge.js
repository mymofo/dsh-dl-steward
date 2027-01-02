/**
 * dsh-dl-steward ↔ dsh-plugin-manager bridge.
 *
 * DSH's plugin manager installs bundles with pnpm directly, so guard hooks and
 * child-process preload never see those downloads. This module wraps the live
 * pluginManager.installBundle(spec, options) instance method, resolves remote
 * bundle specs to tarball URLs, downloads those tarballs through the Steward
 * DownloadManager, then hands pnpm a local absolute .tgz path.
 *
 * Transitive dependencies are routed through a loopback npm registry bridge:
 * pnpm receives a local registry URL, metadata tarball URLs are rewritten to
 * Steward token URLs, and each tarball is downloaded by DownloadManager before it
 * is served back to pnpm. Direct git/URL dependencies may still bypass this.
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { guessFileName, sanitizeFileName } from './downloader.js'
import { createRegistryBridge, normalizeRegistryUrl, selectStrongIntegrity } from './registry-bridge.js'

export { selectStrongIntegrity }

const GITHUB_SHORTHAND = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[^\s]*)?$/
const TARBALL_URL = /\.(?:tgz|tar\.gz|tar)(?:[?#].*)?$/i
const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

function decode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

function parseGitHubRepoSpec(input) {
  let s = String(input || '').trim().replace(/^github:/i, '')
  if (/^https?:\/\//i.test(s)) {
    let u
    try { u = new URL(s) } catch { return null }
    if (u.hostname.toLowerCase() !== 'github.com' && u.hostname.toLowerCase() !== 'www.github.com') return null
    const segs = u.pathname.split('/').filter(Boolean).map(decode)
    if (segs.length < 2) return null
    const owner = segs[0]
    const repo = segs[1].replace(/\.git$/i, '')
    let ref = u.hash ? decode(u.hash.slice(1)) : ''
    if (segs[2] === 'tree' && segs.length >= 4) ref = segs.slice(3).join('/')
    if (!owner || !repo) return null
    return { owner, repo, ref, original: input }
  }
  s = s.replace(/^github\.com\//i, '')
  let ref = ''
  const hash = s.indexOf('#')
  if (hash >= 0) { ref = decode(s.slice(hash + 1)); s = s.slice(0, hash) }
  s = s.replace(/\.git$/i, '').replace(/\/+$/, '')
  const segs = s.split('/').filter(Boolean)
  if (segs.length !== 2) return null
  return { owner: segs[0], repo: segs[1], ref, original: input }
}

export function githubTarballUrl(info) {
  const base = 'https://api.github.com/repos/' + encodeURIComponent(info.owner) + '/' + encodeURIComponent(info.repo) + '/tarball'
  if (!info.ref) return base
  return base + '/' + String(info.ref).split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

function parseRegistrySpec(spec) {
  let name = spec
  let range = ''
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/')
    if (slash <= 1) return null
    const at = spec.indexOf('@', slash + 1)
    if (at >= 0) { name = spec.slice(0, at); range = spec.slice(at + 1) }
  } else {
    const at = spec.indexOf('@', 1)
    if (at >= 0) { name = spec.slice(0, at); range = spec.slice(at + 1) }
  }
  if (!PACKAGE_NAME.test(name)) return null
  if (range === '') return { kind: 'registry', name, range: '' }
  if (EXACT_SEMVER.test(range)) return { kind: 'registry', name, range }
  if (DIST_TAG.test(range)) return { kind: 'registry', name, range }
  return { kind: 'unsupported', original: spec, reason: '不支持的 npm 版本范围（请用精确版本或 dist-tag）' }
}

/** Classify one plugin-manager install spec without network or filesystem IO. */
export function classifyInstallSpec(raw) {
  const spec = String(raw == null ? '' : raw).trim()
  if (spec === '') return { kind: 'local', original: raw, reason: 'empty' }
  const localPath = spec.replace(/^(?:file|link):/i, '')
  if (/^(?:file|link):/i.test(spec) || path.isAbsolute(localPath) || /^\.{1,2}(?:[\\/]|$)/.test(spec)) {
    return { kind: 'local', original: spec }
  }
  if (/^git\+|^git:/i.test(spec)) return { kind: 'unsupported', original: spec, reason: 'git 协议安装暂不接管' }
  if (/^https?:\/\//i.test(spec)) {
    if (TARBALL_URL.test(spec)) return { kind: 'tarball', original: spec, url: spec }
    const gh = parseGitHubRepoSpec(spec)
    if (gh) return { kind: 'github', original: spec, owner: gh.owner, repo: gh.repo, ref: gh.ref }
    return { kind: 'unsupported', original: spec, reason: '该 HTTP(S) 地址不是插件 tarball 或 GitHub 仓库' }
  }
  if (/^github:/i.test(spec)) {
    const gh = parseGitHubRepoSpec(spec)
    if (gh) return { kind: 'github', original: spec, owner: gh.owner, repo: gh.repo, ref: gh.ref }
    return { kind: 'unsupported', original: spec, reason: '无法解析 GitHub 插件地址' }
  }
  if (/^(?:gitlab:|bitbucket:|gist:)/i.test(spec)) return { kind: 'unsupported', original: spec, reason: '暂只接管 GitHub 仓库与 npm 包' }
  if (GITHUB_SHORTHAND.test(spec)) {
    const gh = parseGitHubRepoSpec(spec)
    if (gh) return { kind: 'github', original: spec, owner: gh.owner, repo: gh.repo, ref: gh.ref }
  }
  return parseRegistrySpec(spec) || { kind: 'unsupported', original: spec, reason: '无法识别的插件安装格式' }
}

const MAX_METADATA_BYTES = 64 * 1024 * 1024

/**
 * Read npm registry metadata with Node's own HTTP transport. The host's global
 * fetch follows its HTTP(S)_PROXY settings; a dead desktop proxy used to make
 * every plugin update fail before Steward could download the tarball. Node's
 * http/https modules connect directly, just like registry-bridge's pnpm
 * metadata proxy. The deadline covers headers and the complete body.
 */
function fetchJsonOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('只支持 http/https')
    } catch (error) {
      reject(new Error('无效的 npm registry 地址：' + url + '（' + error.message + '）'))
      return
    }
    const lib = target.protocol === 'https:' ? https : http
    let req
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      timer = null
      if (error) reject(error)
      else resolve(value)
    }
    timer = setTimeout(() => {
      const error = new Error('npm 元数据请求超时（' + timeoutMs + ' ms，' + url + '）')
      error.code = 'STEWARD_METADATA_TIMEOUT'
      finish(error)
      try { req && req.destroy() } catch { /* ignore */ }
    }, timeoutMs)
    try {
      req = lib.get(target, { headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'User-Agent': 'steward-plugin-manager' } })
    } catch (error) {
      finish(new Error('npm 元数据请求失败（' + url + '）：' + error.message))
      return
    }
    req.on('error', (error) => finish(new Error('npm 元数据请求失败（' + url + '）：' + (error.code || error.message))))
    req.on('response', (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_METADATA_BYTES) {
          const error = new Error('npm 元数据响应过大（' + url + '）')
          error.code = 'STEWARD_METADATA_TOO_LARGE'
          finish(error)
          try { req.destroy() } catch { /* ignore */ }
          return
        }
        chunks.push(chunk)
      })
      res.on('error', (error) => finish(new Error('npm 元数据读取失败（' + url + '）：' + (error.code || error.message))))
      res.on('end', () => {
        if (settled) return
        const status = res.statusCode || 0
        if (status < 200 || status >= 300) {
          const error = new Error('HTTP ' + status + '（' + url + '）')
          error.status = status
          finish(error)
          return
        }
        try {
          finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          finish(new Error('npm 元数据不是有效 JSON（' + url + '）：' + error.message))
        }
      })
    })
  })
}

export async function defaultFetchJson(url, options = {}) {
  const timeout = Math.max(1000, Math.min(120000, Number(options.timeoutMs) || 15000))
  const fallbackUrls = Array.isArray(options.fallbackUrls)
    ? options.fallbackUrls.filter((value) => typeof value === 'string' && value !== '' && value !== url)
    : []
  const urls = [url, ...fallbackUrls]
  let lastError = null
  for (let index = 0; index < urls.length; index += 1) {
    try {
      return await fetchJsonOnce(urls[index], timeout)
    } catch (error) {
      lastError = error
      // A definitive client error from a registry is an answer, not a reason
      // to hide it behind a second registry. Rate limits and server failures
      // are transient and may use the fallback.
      if (error && typeof error.status === 'number' && error.status < 500 && error.status !== 429) throw error
    }
  }
  throw lastError || new Error('npm 元数据请求失败：' + url)
}

export async function resolveRegistryTarball(info, deps = {}, registry = 'https://registry.npmjs.org') {
  const base = String(registry || 'https://registry.npmjs.org').replace(/\/+$/, '')
  const packagePath = '/' + encodeURIComponent(info.name).replace(/%40/g, '@').replace(/%2F/gi, '%2f')
  const url = base + packagePath
  // Same trust boundary as registry-bridge: only the public npm registry may
  // fail over to its public mirror; private registries never leak package names.
  const fallbackUrls = base === 'https://registry.npmjs.org' ? ['https://registry.npmmirror.com' + packagePath] : []
  const meta = await (deps.fetchJson || defaultFetchJson)(url, { timeoutMs: 15000, fallbackUrls })
  const versions = meta && typeof meta.versions === 'object' && meta.versions ? meta.versions : {}
  const tags = meta && typeof meta['dist-tags'] === 'object' && meta['dist-tags'] ? meta['dist-tags'] : {}
  let version = ''
  if (info.range === '') version = tags.latest || meta['dist-tags']?.latest || meta.version || ''
  else if (EXACT_SEMVER.test(info.range)) version = info.range
  else version = tags[info.range] || info.range
  const manifest = version ? versions[version] : undefined
  const tarball = manifest && manifest.dist && manifest.dist.tarball
  if (typeof tarball !== 'string' || tarball === '') throw new Error('npm 元数据中没有 ' + info.name + (info.range ? '@' + info.range : '') + ' 的 tarball 地址')
  let integrity
  try {
    integrity = selectStrongIntegrity(manifest.dist.integrity)
  } catch (error) {
    throw new Error('npm 元数据缺少可验证的 dist.integrity 摘要，拒绝下载 ' + info.name + (info.range ? '@' + info.range : '') + '：' + error.message)
  }
  return { url: tarball, version: manifest.version || version, integrity }
}

export function pluginTarballFileName(url, fallback) {
  let name = fallback || guessFileName(url)
  if (/\.tar\.gz$/i.test(name)) name = name.replace(/\.tar\.gz$/i, '.tgz')
  else if (!/\.(?:tgz|tar)$/i.test(name)) name = name + '.tgz'
  return sanitizeFileName(name)
}

/** Validate a { algorithm, digestHex } object or SRI string into the canonical hex form. */
function normalizeIntegrity(value) {
  if (value && typeof value === 'object' && typeof value.algorithm === 'string' && typeof value.digestHex === 'string') {
    const algorithm = value.algorithm.toLowerCase()
    const hexLength = algorithm === 'sha512' ? 128 : algorithm === 'sha384' ? 96 : algorithm === 'sha256' ? 64 : 0
    const digestHex = value.digestHex.toLowerCase()
    if (!hexLength || !new RegExp('^[0-9a-f]{' + hexLength + '}$').test(digestHex)) throw new Error('integrity 摘要格式无效（' + value.algorithm + '）')
    return { algorithm, digestHex }
  }
  return selectStrongIntegrity(value)
}

/**
 * Content-addressed, immutable cache name for a plugin tarball. The key binds
 * the complete canonical tarball URL, package name, version and strongest
 * integrity digest, so same-basename tarballs from different scopes/registries
 * or with different bytes can never overwrite each other.
 */
export function pluginCacheFileName(request = {}) {
  const integrity = normalizeIntegrity(request.integrity)
  let canonicalUrl
  try {
    const parsed = new URL(String(request.url || ''))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    parsed.hash = ''
    canonicalUrl = parsed.toString()
  } catch { throw new Error('插件 tarball URL 无效，无法生成缓存键') }
  const packageName = typeof request.packageName === 'string' ? request.packageName : ''
  const version = typeof request.version === 'string' ? request.version : ''
  const urlBase = path.posix.basename(new URL(canonicalUrl).pathname) || 'package.tgz'
  let readable = packageName && version ? packageName.replace(/^@/, '').replace(/\//g, '-') + '-' + version : urlBase
  readable = readable.replace(/\.(?:tgz|tar\.gz|tar)$/i, '')
  readable = sanitizeFileName(readable).replace(/^\.+/, '').replace(/[\\/:*?"<>|]/g, '-').slice(0, 64) || 'package'
  const key = crypto.createHash('sha256').update(JSON.stringify([canonicalUrl, packageName, version, integrity.algorithm, integrity.digestHex])).digest('hex')
  return readable + '-' + key.slice(0, 32) + '.tgz'
}

/** Verify the complete file bytes against the pinned digest; throws on mismatch. */
function verifyTarballFile(filePath, integrity) {
  const hash = crypto.createHash(integrity.algorithm)
  const fd = fs.openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!bytesRead) break
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead))
    }
  } finally { fs.closeSync(fd) }
  const actual = hash.digest()
  const expected = Buffer.from(integrity.digestHex, 'hex')
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error('插件 tarball 摘要校验失败（integrity ' + integrity.algorithm + ' 不匹配）')
  }
  return true
}

function resolvePluginCacheDir(manager, rawCacheDir) {
  let cacheDir = path.resolve(rawCacheDir || path.join(os.homedir(), '.dsh', 'dl-steward', 'plugin-cache'))
  fs.mkdirSync(cacheDir, { recursive: true })
  // The tarball cache is owned by Steward's host-side plugin installer, not chosen
  // by the user or the model. Authorize exactly this canonical directory so the
  // installer works with the default allowedRoots (usually just Downloads) while
  // arbitrary submit() destinations remain confined. Internal caches can sit
  // under a junctioned profile root (for example ~/.dsh linked to another disk),
  // so continue with the resolved directory; otherwise the strict no-junction
  // write guard sees the lexical alias and rejects every plugin upgrade.
  if (typeof manager.registerInternalRoot === 'function') {
    const canonicalCacheDir = manager.registerInternalRoot(cacheDir)
    if (typeof canonicalCacheDir === 'string' && canonicalCacheDir.trim() !== '') cacheDir = path.resolve(canonicalCacheDir)
  }
  return cacheDir
}

function isPathInside(parentDir, filePath) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(filePath))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

export async function downloadWithSteward(manager, request, options = {}) {
  const integrity = normalizeIntegrity(request.integrity)
  const cacheDir = resolvePluginCacheDir(manager, options.cacheDir)
  const cacheName = pluginCacheFileName({ url: request.url, fileName: request.fileName, packageName: request.packageName, version: request.version, integrity })
  const finalPath = path.join(cacheDir, cacheName)
  // Immutable reuse: only an existing file whose bytes still match the pinned
  // digest may be reused; anything else is removed before a fresh download.
  if (fs.existsSync(finalPath)) {
    try {
      if (fs.statSync(finalPath).isFile()) {
        verifyTarballFile(finalPath, integrity)
        return finalPath
      }
    } catch (error) {
      try { fs.rmSync(finalPath, { force: true }) } catch { throw new Error('插件缓存中的 tarball 摘要不匹配且无法移除：' + cacheName) }
    }
  }
  const submitOptions = {
    folder: cacheDir,
    name: cacheName,
    conflict: 'overwrite',
    headers: request.headers || [],
    origin: { kind: 'plugin_manager', label: 'DSH 插件管理器' },
  }
  // DownloadManager natively verifies only SHA-256. Stronger digests are
  // verified locally below before the path is returned to the host installer.
  if (integrity.algorithm === 'sha256') submitOptions.sha256 = integrity.digestHex
  const task = manager.submit(request.url, submitOptions)
  const timeoutMs = Math.max(30000, Math.min(1800000, Number(options.timeoutMs) || 600000))
  let snapshot = null
  try {
    const result = await manager.wait([task.id], timeoutMs)
    snapshot = (result.tasks || []).find((item) => item.id === task.id) || manager.get(task.id)
    if (result.timedOut) {
      try { await manager.cancel(task.id) } catch { /* ignore */ }
      throw new Error('下载管家插件超时：' + request.url)
    }
    if (!snapshot || snapshot.status !== 'completed' || !snapshot.filePath) {
      throw new Error('下载管家插件下载或 integrity 校验失败：' + ((snapshot && snapshot.error) || (snapshot && snapshot.status) || '未知错误'))
    }
    if (!fs.existsSync(snapshot.filePath)) throw new Error('下载管家未返回已下载的插件 tarball：' + request.url)
    verifyTarballFile(snapshot.filePath, integrity)
    return snapshot.filePath
  } catch (error) {
    // Fail closed: never leave unverified or mismatching bytes under the cache name.
    try { fs.rmSync(finalPath, { force: true }) } catch { /* ignore */ }
    if (snapshot && snapshot.filePath && snapshot.filePath !== finalPath) {
      try { if (fs.statSync(snapshot.filePath).isFile()) fs.rmSync(snapshot.filePath, { force: true }) } catch { /* ignore */ }
    }
    throw error
  }
}

/** Resolve a spec and, when remote, download its tarball through Steward. */
export async function prepareInstallSpec(spec, manager, options = {}) {
  const info = classifyInstallSpec(spec)
  if (info.kind !== 'github' && info.kind !== 'tarball' && info.kind !== 'registry') {
    return Object.assign({ localPath: null }, info)
  }
  const download = options.download || downloadWithSteward
  const deps = { fetchJson: options.fetchJson || defaultFetchJson }
  let url = ''
  let fileName = ''
  let version = ''
  let packageName = ''
  let integrity = null
  if (info.kind === 'github') {
    url = githubTarballUrl(info)
    fileName = pluginTarballFileName(url, info.repo + '-' + (info.ref || 'HEAD').replace(/[\\/:#?]+/g, '-') + '.tgz')
    if (options.integrity === undefined || options.integrity === null || options.integrity === '') throw new Error('未提供 integrity 摘要，拒绝下载未绑定校验和的 GitHub tarball：' + url)
    integrity = normalizeIntegrity(options.integrity)
  } else if (info.kind === 'tarball') {
    url = info.url
    fileName = pluginTarballFileName(url)
    if (options.integrity === undefined || options.integrity === null || options.integrity === '') throw new Error('未提供 integrity 摘要，拒绝下载未绑定校验和的 tarball：' + url)
    integrity = normalizeIntegrity(options.integrity)
  } else {
    const resolved = await resolveRegistryTarball(info, deps, options.registry)
    url = resolved.url
    version = resolved.version
    packageName = info.name
    integrity = normalizeIntegrity(resolved.integrity)
    if (options.integrity !== undefined && options.integrity !== null && options.integrity !== '') {
      const pinned = normalizeIntegrity(options.integrity)
      if (pinned.algorithm !== integrity.algorithm || pinned.digestHex !== integrity.digestHex) throw new Error('显式 integrity 摘要与注册表 dist.integrity 不一致，拒绝安装：' + info.name)
    }
    fileName = pluginTarballFileName(url, info.name.replace(/^@/, '').replace(/\//g, '-') + '-' + version + '.tgz')
  }
  const cacheName = pluginCacheFileName({ url, fileName, packageName, version, integrity })
  const localPath = await download(manager, { url, fileName: cacheName, packageName, version, integrity }, { cacheDir: options.cacheDir, timeoutMs: options.timeoutMs })
  if (typeof localPath !== 'string' || localPath === '' || !fs.existsSync(localPath)) throw new Error('下载管家未返回已下载的插件 tarball：' + url)
  try {
    verifyTarballFile(localPath, integrity)
  } catch (error) {
    try { fs.rmSync(localPath, { force: true }) } catch { /* ignore */ }
    throw error
  }
  return { kind: info.kind, original: String(spec), url, fileName: cacheName, version, packageName, integrity, localPath }
}

/**
 * Remove one dependency stanza from the root importer of a pnpm v9 lockfile.
 * Only that stanza is dropped; every other dependency, package and integrity
 * stays locked. pnpm can then resolve the replacement tarball without having
 * to contact registries for unrelated profile dependencies.
 */
export function stripImporterDependency(lockText, packageName) {
  if (typeof lockText !== 'string' || typeof packageName !== 'string' || !PACKAGE_NAME.test(packageName)) return { text: lockText, removed: 0 }
  const lines = lockText.split('\n')
  const out = []
  let inImporters = false
  let section = ''
  let removed = 0
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const bare = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const trimmed = bare.trim()
    if (trimmed && !/^\s/.test(bare)) {
      if (trimmed === 'importers:') inImporters = true
      else if (inImporters) inImporters = false
      section = ''
      out.push(raw)
      continue
    }
    if (!inImporters) {
      out.push(raw)
      continue
    }
    if (trimmed && !/^ {6}/.test(bare)) {
      const match = /^ {4}(dependencies|devDependencies|optionalDependencies):\s*(?:#.*)?$/.exec(bare)
      section = match ? match[1] : ''
    }
    if (section && /^ {6}\S/.test(bare)) {
      const keyMatch = /^ {6}(.+?):\s*$/.exec(bare)
      let key = keyMatch ? keyMatch[1] : ''
      if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) key = key.slice(1, -1)
      if (key === packageName) {
        // Drop the dependency key and its indented specifier/version lines.
        // The matched key line is not pushed; continuation lines are skipped
        // until indentation returns to the importer's next dependency.
        removed++
        while (i + 1 < lines.length) {
          const next = lines[i + 1]
          const nextBare = next.endsWith('\r') ? next.slice(0, -1) : next
          if (nextBare.trim() && !/^ {8,}/.test(nextBare)) break
          i++
        }
        continue
      }
    }
    out.push(raw)
  }
  return { text: out.join('\n'), removed }
}

function yamlKey(value) {
  const text = String(value)
  return /^[A-Za-z0-9_.-][A-Za-z0-9_.@/+-]*$/.test(text) ? text : "'" + text.replace(/'/g, "''") + "'"
}

function yamlScalar(value) {
  return /^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(value) ? value : "'" + String(value).replace(/'/g, "''") + "'"
}

function unquoteYaml(value) {
  const trimmed = String(value || '').trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'")
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replace(/\\"/g, '"')
  return trimmed
}

function lockfileSection(lines, name) {
  const start = lines.findIndex((line) => line === name + ':')
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] !== '' && !/^\s/.test(lines[i])) { end = i; break }
  }
  return { start, end }
}

function rewriteLockImporter(lines, packageName, version) {
  const range = lockfileSection(lines, 'importers')
  if (!range) return false
  let rootStart = -1
  for (let i = range.start + 1; i < range.end; i++) {
    if (lines[i] === '  .:') { rootStart = i; break }
  }
  if (rootStart < 0) return false
  let depsStart = -1
  for (let i = rootStart + 1; i < range.end; i++) {
    if (lines[i] !== '' && /^ {0,2}\S/.test(lines[i])) break
    if (lines[i] === '    dependencies:') { depsStart = i; break }
  }
  if (depsStart < 0) return false
  let depsEnd = depsStart + 1
  while (depsEnd < range.end && lines[depsEnd] !== '' && /^ {6,}/.test(lines[depsEnd])) depsEnd++
  let stanzaStart = -1
  let stanzaEnd = -1
  for (let i = depsStart + 1; i < depsEnd; i++) {
    if (!/^ {6}\S/.test(lines[i])) continue
    const match = /^ {6}(.+?):\s*$/.exec(lines[i])
    if (!match || unquoteYaml(match[1]) !== packageName) continue
    stanzaStart = i
    let j = i + 1
    while (j < depsEnd && /^ {8,}/.test(lines[j])) j++
    stanzaEnd = j
    break
  }
  const stanza = [
    `      ${yamlKey(packageName)}:`,
    `        specifier: ${yamlScalar(version)}`,
    `        version: ${yamlScalar(version)}`,
  ]
  if (stanzaStart >= 0) lines.splice(stanzaStart, stanzaEnd - stanzaStart, ...stanza)
  else lines.splice(depsEnd, 0, ...stanza)
  return true
}

function lockEntryKey(line) {
  if (!/^ {2}\S/.test(line)) return null
  if (line.endsWith(': {}')) return unquoteYaml(line.slice(2, -4).trim())
  if (line.endsWith(':')) return unquoteYaml(line.slice(2, -1).trim())
  const index = line.indexOf(': ', 2)
  return index > 2 ? unquoteYaml(line.slice(2, index).trim()) : null
}

function rewriteLockSection(lines, sectionName, packageName, version, sri, snapshot) {
  const range = lockfileSection(lines, sectionName)
  if (!range) return false
  const targetKey = packageName + '@' + version
  const entries = []
  for (let i = range.start + 1; i < range.end;) {
    if (!/^ {2}\S/.test(lines[i])) { i++; continue }
    const key = lockEntryKey(lines[i])
    if (key === null) { i++; continue }
    let end = i + 1
    while (end < range.end && lines[end] !== '' && /^ {4,}/.test(lines[end])) end++
    entries.push({ key, start: i, end })
    i = end
  }
  const ours = entries.filter((entry) => entry.key === targetKey || entry.key.startsWith(packageName + '@file:') || entry.key.startsWith(packageName + '@link:'))
  const target = ours.find((entry) => entry.key === targetKey)
  const fileEntries = ours.filter((entry) => entry.key !== targetKey)
  if (!target && fileEntries.length === 0) {
    const keyLine = `  ${yamlKey(targetKey)}:`
    const entryLines = snapshot ? [keyLine + ' {}'] : [keyLine, `    resolution: {integrity: ${sri}}`]
    let insertAt = range.end
    while (insertAt > range.start + 1 && lines[insertAt - 1].trim() === '') insertAt--
    const block = insertAt > range.start + 1 && lines[insertAt - 1].trim() !== '' ? ['', ...entryLines] : entryLines
    lines.splice(insertAt, 0, ...block)
    return true
  }
  if (target) {
    for (let i = fileEntries.length - 1; i >= 0; i--) {
      const entry = fileEntries[i]
      lines.splice(entry.start, entry.end - entry.start)
    }
    return true
  }
  const first = fileEntries[0]
  let converted
  if (snapshot) {
    const inline = lines[first.start].endsWith(': {}')
    converted = inline || first.end === first.start + 1
      ? [`  ${yamlKey(targetKey)}: {}`]
      : [`  ${yamlKey(targetKey)}:`, ...lines.slice(first.start + 1, first.end)]
  } else {
    const body = lines.slice(first.start + 1, first.end)
    const nextBody = []
    let sawResolution = false
    for (const line of body) {
      if (/^    version:/.test(line)) continue
      if (/^    resolution:/.test(line)) {
        nextBody.push(`    resolution: {integrity: ${sri}}`)
        sawResolution = true
      } else nextBody.push(line)
    }
    if (!sawResolution) nextBody.unshift(`    resolution: {integrity: ${sri}}`)
    converted = [`  ${yamlKey(targetKey)}:`, ...nextBody]
  }
  for (let i = fileEntries.length - 1; i >= 1; i--) {
    const entry = fileEntries[i]
    lines.splice(entry.start, entry.end - entry.start)
  }
  lines.splice(first.start, first.end - first.start, ...converted)
  return true
}

/** Rewrite one pnpm v9 lockfile from a local file tarball/link dependency to a registry version entry. */
export function normalizeRegistryLockfile(lockText, packageName, version, integrity) {
  if (typeof lockText !== 'string' || typeof packageName !== 'string' || !PACKAGE_NAME.test(packageName)) return { ok: false, text: lockText, reason: 'invalid package name' }
  if (typeof version !== 'string' || !EXACT_SEMVER.test(version)) return { ok: false, text: lockText, reason: 'invalid version' }
  let normalizedIntegrity
  try { normalizedIntegrity = normalizeIntegrity(integrity) } catch (error) { return { ok: false, text: lockText, reason: String(error.message || error) } }
  const sri = normalizedIntegrity.algorithm + '-' + Buffer.from(normalizedIntegrity.digestHex, 'hex').toString('base64')
  const eol = lockText.includes('\r\n') ? '\r\n' : '\n'
  const lines = lockText.split(/\r?\n/)
  if (!rewriteLockImporter(lines, packageName, version)) return { ok: false, text: lockText, reason: 'root importer missing' }
  if (!rewriteLockSection(lines, 'packages', packageName, version, sri, false)) return { ok: false, text: lockText, reason: 'packages section missing' }
  if (!rewriteLockSection(lines, 'snapshots', packageName, version, sri, true)) return { ok: false, text: lockText, reason: 'snapshots section missing' }
  return { ok: true, text: lines.join(eol) }
}

/**
 * Convert a registry install in the official profile from a local `file:` spec
 * back to its online version and keep both pnpm lockfiles consistent. This is
 * deliberately all-or-nothing: if the lockfile shape cannot be updated safely,
 * the manifest is left untouched rather than creating a manifest/lock drift.
 */
export function normalizeRegistryDependency(profileDir, packageName, version, integrity) {
  if (typeof profileDir !== 'string' || !profileDir || typeof packageName !== 'string' || !PACKAGE_NAME.test(packageName)) return { ok: false, reason: 'invalid profile or package' }
  if (typeof version !== 'string' || !EXACT_SEMVER.test(version)) return { ok: false, reason: 'invalid version' }
  const manifestPath = path.join(profileDir, 'package.json')
  let originalManifest
  let manifest
  try {
    originalManifest = fs.readFileSync(manifestPath, 'utf8')
    manifest = JSON.parse(originalManifest)
  } catch (error) { return { ok: false, reason: String(error.message || error) } }
  if (!manifest || typeof manifest !== 'object' || !manifest.dependencies || typeof manifest.dependencies !== 'object') return { ok: false, reason: 'dependencies missing' }
  if (!Object.prototype.hasOwnProperty.call(manifest.dependencies, packageName)) return { ok: false, reason: 'dependency missing' }
  const lockPaths = [
    path.join(profileDir, 'pnpm-lock.yaml'),
    path.join(profileDir, 'node_modules', '.pnpm', 'lock.yaml'),
  ].filter((lockPath) => fs.existsSync(lockPath))
  if (lockPaths.length === 0) return { ok: false, reason: 'lockfile missing' }
  const updates = []
  for (const lockPath of lockPaths) {
    const original = fs.readFileSync(lockPath, 'utf8')
    const normalized = normalizeRegistryLockfile(original, packageName, version, integrity)
    if (!normalized.ok) return { ok: false, reason: normalized.reason }
    updates.push({ path: lockPath, original, next: normalized.text })
  }
  manifest.dependencies[packageName] = version
  const nextManifest = JSON.stringify(manifest, null, 2) + '\n'
  const written = []
  try {
    for (const update of updates) {
      fs.writeFileSync(update.path, update.next, 'utf8')
      written.push(update)
    }
    fs.writeFileSync(manifestPath, nextManifest, 'utf8')
    return { ok: true }
  } catch (error) {
    for (let i = written.length - 1; i >= 0; i--) {
      try { fs.writeFileSync(written[i].path, written[i].original, 'utf8') } catch { /* best-effort rollback */ }
    }
    try { fs.writeFileSync(manifestPath, originalManifest, 'utf8') } catch { /* best-effort rollback */ }
    return { ok: false, reason: String(error.message || error) }
  }
}

/**
 * pnpm can silently keep an old `link:` dependency when `pnpm add <tarball>`
 * is run in a profile that still has its previous lockfiles. It rewrites
 * package.json to the new tarball and exits 0, while the root importer in the
 * lockfile still resolves to the linked directory. For a linked package,
 * remove only that package's importer stanza from each existing lockfile.
 * pnpm then resolves just the local replacement tarball and keeps the rest of
 * the dependency graph, including all integrity hashes, intact. Back up the
 * manifest and both lockfiles so a failed install restores the exact prior
 * state instead of leaving another half-upgraded profile behind.
 */
export function suspendLinkedUpgradeLocks(profileDir, packageName) {
  const inactive = { active: false, commit() {}, rollback() {} }
  if (typeof profileDir !== 'string' || !profileDir || !PACKAGE_NAME.test(String(packageName || ''))) return inactive
  const packageDir = path.join(profileDir, 'node_modules', ...String(packageName).split('/'))
  // Check what is actually installed, not only package.json: after a failed
  // upgrade the manifest may already name a tarball while node_modules and the
  // lockfiles still point at the old linked directory. An update for that
  // half-repaired profile must suspend the same stale locks too.
  let wasLinked = false
  try { wasLinked = fs.lstatSync(packageDir).isSymbolicLink() } catch { return inactive }
  // A repaired install is a real directory, but its manifest still points at
  // Steward's local cache tarball. Keep managing that installation ourselves:
  // pnpm's old link resolution can survive in lockfiles until a full reinstall.
  let stewardManaged = false
  try {
    const spec = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')).dependencies?.[packageName]
    // A direct install keeps a real package directory; the manifest must name
    // that directory (never a tarball or symlink) so the host can reload it.
    const normalizedSpec = typeof spec === 'string' ? spec.replace(/\\/g, '/') : ''
    const directDir = 'file:' + path.join(profileDir, 'node_modules', packageName).replace(/\\/g, '/')
    stewardManaged = normalizedSpec === directDir || /^file:.*\.tgz$/i.test(normalizedSpec)
  } catch { /* absent manifest is handled by the caller */ }
  if (!wasLinked && !stewardManaged) return inactive
  const backups = []
  const token = process.pid + '-' + crypto.randomBytes(6).toString('hex')
  const restore = () => {
    for (const backup of backups.reverse()) {
      try {
        if (!fs.existsSync(backup.backup)) continue
        fs.rmSync(backup.original, { force: true })
        fs.renameSync(backup.backup, backup.original)
      } catch { /* best-effort rollback; keep the original install error visible */ }
    }
  }
  let changed = false
  let settled = false
  try {
    const manifestPath = path.join(profileDir, 'package.json')
    if (fs.existsSync(manifestPath)) {
      const manifestBackup = manifestPath + '.steward-linked-upgrade-' + token + '.bak'
      fs.copyFileSync(manifestPath, manifestBackup, fs.constants.COPYFILE_EXCL)
      backups.push({ original: manifestPath, backup: manifestBackup })
    }
    for (const lockPath of [
      path.join(profileDir, 'pnpm-lock.yaml'),
      path.join(profileDir, 'node_modules', '.pnpm', 'lock.yaml'),
    ]) {
      if (!fs.existsSync(lockPath)) continue
      const original = fs.readFileSync(lockPath, 'utf8')
      const cleaned = stripImporterDependency(original, packageName)
      if (cleaned.removed === 0) continue
      const backup = lockPath + '.steward-linked-upgrade-' + token + '.bak'
      fs.renameSync(lockPath, backup)
      backups.push({ original: lockPath, backup })
      fs.writeFileSync(lockPath, cleaned.text, 'utf8')
      changed = true
    }
  } catch (error) {
    restore()
    throw new Error('[下载管家接管插件下载失败] 无法修复旧链接依赖的锁文件，已取消升级以免假成功：' + (error && error.message ? error.message : error))
  }
  if (!backups.length || !changed) {
    if (backups.length) {
      // No stale importer found: leave everything as it was.
      restore()
      settled = true
    }
    return inactive
  }
  return {
    active: true,
    commit() {
      if (settled) return
      settled = true
      for (const backup of backups) { try { fs.rmSync(backup.backup, { force: true }) } catch { /* a later cleanup may remove it */ } }
    },
    rollback() {
      if (settled) return
      settled = true
      restore()
    },
  }
}

/**
 * Install a verified Steward tarball without asking pnpm to re-resolve the
 * whole profile. Used only for a package that is already Steward-managed
 * (`link:` or a tarball in Steward's cache), where pnpm can retain the old
 * link. Staging, manifest update, atomic swap and rollback are local file
 * operations; no dependency or external package is fetched here.
 */
export function installStewardTarball(profileDir, packageName, tarballPath, expectedVersion, options = {}) {
  if (typeof profileDir !== 'string' || !profileDir || !PACKAGE_NAME.test(String(packageName || ''))) throw new Error('无效的插件安装目标')
  if (typeof tarballPath !== 'string' || !fs.existsSync(tarballPath)) throw new Error('插件安装包不存在：' + tarballPath)
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(expectedVersion || ''))) throw new Error('无效的目标版本')
  const nodeModules = path.join(profileDir, 'node_modules')
  const target = path.join(nodeModules, ...packageName.split('/'))
  const token = process.pid + '-' + crypto.randomBytes(6).toString('hex')
  const staging = path.join(nodeModules, '.steward-stage-' + token)
  const oldTarget = path.join(nodeModules, '.steward-old-' + token)
  const manifestPath = path.join(profileDir, 'package.json')
  const beforeManifest = fs.readFileSync(manifestPath)
  const suspension = suspendLinkedUpgradeLocks(profileDir, packageName)
  let movedOld = false
  let placedNew = false
  try {
    fs.mkdirSync(staging, { recursive: false })
    const tarExecutable = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    execFileSync(tarExecutable, ['-xzf', tarballPath, '-C', staging, '--strip-components=1'], { stdio: 'ignore', windowsHide: true })
    const stagedManifest = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'))
    if (stagedManifest.name !== packageName || stagedManifest.version !== expectedVersion) throw new Error('安装包内容与目标插件版本不一致')
    if (options.selfContained) {
      const runtimeDependencies = Object.keys(stagedManifest.dependencies || {}).concat(Object.keys(stagedManifest.optionalDependencies || {}))
      if (runtimeDependencies.length > 0) throw new Error('该插件包含运行时依赖，无法在宿主安装器失败后直接本地解压安装：' + runtimeDependencies.join(', '))
    }
    if (options.requireBundle && !(stagedManifest.dsh && stagedManifest.dsh.bundle)) throw new Error('安装包未声明 dsh bundle 入口')
    const manifest = JSON.parse(beforeManifest.toString('utf8'))
    if (!manifest.dependencies || typeof manifest.dependencies !== 'object') manifest.dependencies = {}
    manifest.dependencies[packageName] = 'file:' + path.join(profileDir, 'node_modules', packageName).replace(/\\/g, '/')
    if (options.registerBundle && stagedManifest.dsh && stagedManifest.dsh.bundle) {
      if (!manifest.dsh || typeof manifest.dsh !== 'object') manifest.dsh = {}
      if (!manifest.dsh.profile || typeof manifest.dsh.profile !== 'object') manifest.dsh.profile = {}
      const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles.slice() : []
      if (!bundles.includes(packageName)) bundles.push(packageName)
      manifest.dsh.profile.bundles = bundles
    }
    if (fs.existsSync(target)) { fs.renameSync(target, oldTarget); movedOld = true }
    fs.renameSync(staging, target)
    placedNew = true
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    return {
      ok: true,
      bundle: packageName,
      target: packageName,
      version: expectedVersion,
      finished() { suspension.commit(); try { fs.rmSync(oldTarget, { recursive: true, force: true }) } catch { /* cleanup can retry later */ } },
      rollback() {
        try { fs.writeFileSync(manifestPath, beforeManifest) } catch { /* original error wins */ }
        suspension.rollback()
        try { if (placedNew) fs.rmSync(target, { recursive: true, force: true }) } catch { /* ignore */ }
        try { if (movedOld && fs.existsSync(oldTarget)) fs.renameSync(oldTarget, target) } catch { /* ignore */ }
      },
    }
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
    try { if (placedNew) fs.rmSync(target, { recursive: true, force: true }) } catch { /* ignore */ }
    try { if (movedOld && fs.existsSync(oldTarget)) fs.renameSync(oldTarget, target) } catch { /* ignore */ }
    try { fs.writeFileSync(manifestPath, beforeManifest) } catch { /* ignore */ }
    suspension.rollback()
    throw error
  }
}

function installedPluginVersion(profileDir, packageName) {
  if (typeof profileDir !== 'string' || !profileDir || !PACKAGE_NAME.test(String(packageName || ''))) return null
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', ...String(packageName).split('/'), 'package.json'), 'utf8'))
    return manifest && manifest.version ? String(manifest.version) : null
  } catch { return null }
}

// DSH 0.4's plugin manager folds install errors into the returned result
// (`application: 'failed'`, `error: { code, diagnostic }`) instead of rejecting.
// Older versions return plain objects and reject on failure.
function hostInstallerFailure(result) {
  if (!result || typeof result !== 'object') return null
  if (result.application !== 'failed' && result.ok !== false && result.error === undefined) return null
  const error = result.error
  let code = ''
  let message = ''
  if (typeof error === 'string') message = error
  else if (error && typeof error === 'object') {
    code = typeof error.code === 'string' ? error.code : ''
    message = [error.diagnostic, error.message].find((value) => typeof value === 'string' && value.trim() !== '') || code
  }
  if (message === '' && result.application === 'failed') message = '宿主插件管理器返回失败'
  return message === '' && code === '' ? null : { code, message }
}

// DSH 0.4's HMR requires profile reconciliation to run inside runExclusive,
// which the plugin manager exposes as configure(). Older managers have no
// configure() and can reload directly.
async function reloadDirectInstall(pluginManager, packageName) {
  if (typeof pluginManager.bundleRows !== 'function' || typeof pluginManager.publishAndReload !== 'function') return null
  const ids = pluginManager.bundleRows(packageName).map((row) => row.id)
  const operation = () => pluginManager.publishAndReload(ids)
  if (typeof pluginManager.configure === 'function') return await pluginManager.configure(operation)
  return await operation()
}

function directInstallResult(pluginManager, packageName, version, reload) {
  let hasHmr = true
  try {
    if (typeof pluginManager?.ownerContext?.get === 'function') hasHmr = pluginManager.ownerContext.get('hmr') !== undefined
  } catch { /* keep live as the default for managers without ownerContext */ }
  const result = {
    application: hasHmr ? 'applied' : 'restart-required',
    changed: true,
    ok: true,
    bundle: packageName,
    target: packageName,
    version,
  }
  if (reload && typeof reload === 'object') {
    Object.assign(result, reload)
    if (result.restartReason !== undefined) result.application = 'restart-required'
  }
  return result
}

/**
 * Wrap pluginManager.installBundle on the live service instance.
 * Returns { wrapped, dispose, prepare }. Calling dispose restores the original method.
 */
export function wrapPluginManager(pluginManager, manager, options = {}) {
  if (!pluginManager || typeof pluginManager.installBundle !== 'function') {
    return { wrapped: false, dispose() {}, prepare: null }
  }
  let original = pluginManager.installBundle
  if (original.__stewardInstallBridge === true) {
    // DSH hot-reloads plugins in place and keeps the same pluginManager
    // instance. The previous scope's wrapper closes over its DownloadManager,
    // which has just been disposed. Reusing that wrapper makes the in-app
    // "安装新版本" action fail with “下载服务已停止”. Recover the unwrapped
    // installer instead and install a fresh wrapper bound to this scope.
    if (typeof original.__stewardOriginal === 'function') {
      original = original.__stewardOriginal
    } else {
      // Compatibility with wrappers created before __stewardOriginal existed:
      // the real installer is the prototype method hidden by our own wrapper.
      let cursor = Object.getPrototypeOf(pluginManager)
      let recovered = null
      while (cursor && !recovered) {
        const descriptor = Object.getOwnPropertyDescriptor(cursor, 'installBundle')
        if (descriptor && typeof descriptor.value === 'function' && descriptor.value !== original && descriptor.value.__stewardInstallBridge !== true) recovered = descriptor.value
        cursor = Object.getPrototypeOf(cursor)
      }
      if (!recovered) return { wrapped: false, dispose() {}, prepare: null }
      original = recovered
    }
  }
  const registryBridges = new Map()
  let inFlight = 0
  let released = false
  let pendingPluginCleanup = false
  const pendingCleanupPaths = new Set()
  const releaseRegistryBridges = () => {
    if (!released || inFlight > 0) return
    for (const bridge of registryBridges.values()) { try { bridge.dispose() } catch { /* ignore */ } }
    registryBridges.clear()
  }
  const detachStaleWrapper = () => {
    released = true
    try { if (pluginManager.installBundle === wrapped) pluginManager.installBundle = original } catch { /* ignore */ }
    releaseRegistryBridges()
  }
  async function ensureRegistryBridge(registryValue) {
    const normalized = normalizeRegistryUrl(registryValue)
    let bridge = registryBridges.get(normalized)
    if (!bridge) {
      bridge = createRegistryBridge({
        manager,
        download: options.download || downloadWithSteward,
        registry: normalized,
        cacheDir: options.cacheDir,
        timeoutMs: options.timeoutMs,
        metadataTimeoutMs: options.metadataTimeoutMs,
        metadataBackoffMs: options.metadataBackoffMs,
        metadataFallbacks: options.metadataFallbacks,
      })
      registryBridges.set(normalized, bridge)
    }
    return await bridge.start()
  }
  const wrapped = async function installBundleWithSteward(spec, installOptions) {
    // A failed self-update can unload this plugin without running the bridge
    // cleanup promptly, leaving this wrapper attached to pluginManager while
    // its DownloadManager is already disposed. Every later market install
    // would then fail with "下载服务已停止". Self-heal by restoring the host
    // installer and letting it perform this install without interception.
    if (released || (manager && manager.disposed === true)) {
      detachStaleWrapper()
      return await original.call(this, spec, installOptions)
    }
    inFlight++
    let preparedLocalPath = ''
    try {
      if (typeof spec !== 'string') return await original.call(this, spec, installOptions)
      let registry = (installOptions && typeof installOptions.registry === 'string' && installOptions.registry) || options.registry
      if (!registry && typeof this.registries === 'function') {
        try {
          const registries = await this.registries()
          if (typeof registries === 'string' && registries !== '') registry = registries
          else if (registries && typeof registries === 'object') {
            if (typeof registries.registry === 'string' && registries.registry !== '') registry = registries.registry
            else if (typeof registries.resolved === 'string' && registries.resolved !== '') registry = registries.resolved
            else if (Array.isArray(registries.fallbackRegistries) && typeof registries.fallbackRegistries[0] === 'string' && registries.fallbackRegistries[0] !== '') registry = registries.fallbackRegistries[0]
          }
        } catch { /* use default registry */ }
      }
      let prepared
      try {
        const pinned = installOptions && installOptions.integrity !== undefined ? installOptions.integrity : options.integrity
        prepared = await prepareInstallSpec(spec, manager, Object.assign({}, options, { registry, integrity: pinned }))
      } catch (error) {
        if (released || (manager && manager.disposed === true)) {
          detachStaleWrapper()
          return await original.call(this, spec, installOptions)
        }
        const message = String(error && error.message ? error.message : error)
        throw new Error('[下载管家接管插件下载失败] ' + message)
      }
      let callOptions = installOptions
      let registryBridgeUrl = null
      if (prepared && typeof prepared.localPath === 'string' && prepared.localPath) preparedLocalPath = prepared.localPath
      if (options.registryBridge !== false) {
        try {
          registryBridgeUrl = await ensureRegistryBridge(registry)
          callOptions = Object.assign({}, installOptions || {}, { registry: registryBridgeUrl })
        } catch { /* fall back to original registry */ }
      }
      const registryPackage = prepared && prepared.kind === 'registry' ? prepared.packageName : ''
      if (registryPackage && prepared.version) {
        callOptions = Object.assign({}, callOptions || {}, { expected: { name: registryPackage, version: prepared.version } })
      }
      const profileDir = this && this.profile && typeof this.profile.dir === 'string' ? this.profile.dir : ''
      let linkedUpgrade = { active: false, commit() {}, rollback() {} }
      let directInstall = null
      let hostFallback = false
      let installedVersion = null
      let registrySpecNormalized = false
      let result
      try {
        if (prepared && prepared.localPath) {
          if (registryPackage && prepared.version) {
            linkedUpgrade = suspendLinkedUpgradeLocks(profileDir, registryPackage)
          }
          if (linkedUpgrade.active) {
            // Undo the probe rename; installStewardTarball takes its own
            // backups and keeps them until the host confirms the reload.
            linkedUpgrade.rollback()
            directInstall = installStewardTarball(profileDir, registryPackage, prepared.localPath, prepared.version)
            const reload = await reloadDirectInstall(this, registryPackage)
            result = directInstallResult(this, registryPackage, prepared.version, reload)
            directInstall.finished()
            directInstall = null
          } else {
            result = await original.call(this, prepared.localPath, callOptions)
            const hostFailure = hostInstallerFailure(result)
            if (hostFailure) {
              // DSH 0.4 can report a pnpm failure as a returned result. For a
              // self-contained bundle the verified tarball is already local, so
              // finish the install without asking pnpm to relink the profile.
              if (hostFailure.code === 'operation-error' && registryPackage && prepared.version && profileDir) {
                try {
                  directInstall = installStewardTarball(profileDir, registryPackage, prepared.localPath, prepared.version, {
                    selfContained: true, requireBundle: true, registerBundle: true,
                  })
                  const reload = await reloadDirectInstall(this, registryPackage)
                  result = directInstallResult(this, registryPackage, prepared.version, reload)
                  directInstall.finished()
                  directInstall = null
                  hostFallback = true
                } catch (fallbackError) {
                  throw new Error('[下载管家] 安装器失败，且本地回退安装未成功：' + hostFailure.message + '；' + (fallbackError && fallbackError.message ? fallbackError.message : fallbackError))
                }
              } else {
                const codeSuffix = hostFailure.code && hostFailure.message !== hostFailure.code ? '（' + hostFailure.code + '）' : ''
                throw new Error('[下载管家] 安装器失败：' + hostFailure.message + codeSuffix)
              }
            }
          }
        } else {
          result = await original.call(this, spec, callOptions)
        }
        if (registryPackage && prepared.version && profileDir) {
          installedVersion = installedPluginVersion(profileDir, registryPackage)
          if (installedVersion !== prepared.version) {
            throw new Error('[下载管家] 安装器返回成功，但实际安装的是 ' + (installedVersion ? 'v' + installedVersion : '未知版本') + '，未达到目标 v' + prepared.version + '；更新未生效。')
          }
          if (result && typeof result.version === 'string' && result.version.replace(/^v/i, '') !== prepared.version.replace(/^v/i, '')) {
            throw new Error('[下载管家] 安装器报告版本 v' + result.version + '，与目标 v' + prepared.version + ' 不一致；更新未生效。')
          }
          // pnpm records a locally downloaded tarball as `file:...`, which the
          // plugin market treats as a local development install. Once the real
          // version is verified, restore the online semver declaration and keep
          // both lockfiles in sync so normal online updates keep working.
          const normalization = normalizeRegistryDependency(profileDir, registryPackage, prepared.version, prepared.integrity)
          registrySpecNormalized = normalization.ok === true
        }
        if (!directInstall) linkedUpgrade.commit()
      } catch (error) {
        if (directInstall) directInstall.rollback()
        else linkedUpgrade.rollback()
        throw error
      }
      if (result && typeof result === 'object') {
        try {
          result.stewardTakeover = Object.assign(
            { original: String(spec), registryBridge: registryBridgeUrl },
            prepared && prepared.localPath ? { url: prepared.url, localPath: prepared.localPath, version: prepared.version || null } : {},
            linkedUpgrade.active ? { linkedUpgradeRepaired: true } : {},
            hostFallback ? { hostInstallerFallback: true } : {},
            registrySpecNormalized ? { registrySpecNormalized: true } : {},
            installedVersion ? { installedVersion } : {}
          )
        } catch { /* frozen result */ }
      }
      pendingPluginCleanup = true
      if (preparedLocalPath) pendingCleanupPaths.add(preparedLocalPath)
      return result
    } finally {
      inFlight--
      if (inFlight === 0 && (pendingPluginCleanup || pendingCleanupPaths.size > 0) && typeof manager.cleanupConsumedDownloads === 'function') {
        pendingPluginCleanup = false
        // The plugin manager has already extracted/installed the verified
        // tarball(s). Remove those transient cache files and their plugin_manager
        // task records automatically; cleanup failure never falsifies the install.
        try { await manager.cleanupConsumedDownloads({ originKind: 'plugin_manager' }) } catch { /* best effort */ }
        // A content-addressed cache hit has no task record of its own; remove
        // that leftover cache file as well once no install is still reading it.
        for (const consumedPath of pendingCleanupPaths) {
          try {
            const cacheDir = resolvePluginCacheDir(manager, options.cacheDir)
            if (isPathInside(cacheDir, consumedPath) && fs.existsSync(consumedPath) && fs.statSync(consumedPath).isFile()) {
              fs.rmSync(consumedPath, { force: true })
            }
            if (!fs.existsSync(consumedPath)) pendingCleanupPaths.delete(consumedPath)
          } catch { /* best effort; a later install or cleanup can retry */ }
        }
      }
      releaseRegistryBridges()
    }
  }
  try {
    Object.defineProperty(wrapped, '__stewardInstallBridge', { value: true })
    Object.defineProperty(wrapped, '__stewardOriginal', { value: original })
  } catch { /* ignore */ }
  try { pluginManager.installBundle = wrapped } catch { return { wrapped: false, dispose() {}, prepare: null } }
  return {
    wrapped: pluginManager.installBundle === wrapped,
    prepare: (spec, opts) => prepareInstallSpec(spec, manager, Object.assign({}, options, opts)),
    dispose() {
      if (released) return
      released = true
      // A previous scope may already have been replaced by a newer wrapper.
      // Never restore over it; only release resources this scope still owns.
      try { if (pluginManager.installBundle === wrapped) pluginManager.installBundle = original } catch { /* ignore */ }
      releaseRegistryBridges()
    },
  }
}
