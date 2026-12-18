/**
 * Persistent runtime settings for dsh-dl-steward (shared by host routes + client settings panel).
 */
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_GITHUB_MIRROR_PREFIXES, normalizeGithubMirrorPrefixes, parseByteRate, validateDownloadUrl } from './downloader.js'

export const DEFAULT_SETTINGS = Object.freeze({
  defaultDir: '',
  allowedRoots: [],
  maxConcurrent: 3,
  connections: 8,
  autoSpeedUp: true,
  maxRetries: 1,
  requestTimeoutMs: 30000,
  speedLimit: 0,
  hfMirror: 'https://hf-mirror.com',
  githubMirrors: DEFAULT_GITHUB_MIRROR_PREFIXES.join('\n'),
  githubAutoSelect: true,
  disableGhd: true,
  conflictPolicy: 'keepBoth',
  preserveLastModified: false,
  verifySsl: true,
})

export function settingsFilePath(manager) {
  const stateDir = manager && manager.stateFile ? path.dirname(manager.stateFile) : path.join(manager.defaultDir, '.dl-steward')
  return path.join(stateDir, 'settings.json')
}

function currentSnapshot(manager) {
  const disableGhdExplicit = manager.__stewardDisableGhdExplicit === true
  const disableGhd = disableGhdExplicit ? manager.__stewardDisableGhd !== false : true
  return {
    defaultDir: manager.defaultDir,
    allowedRoots: Array.isArray(manager.allowedRoots) ? manager.allowedRoots.slice() : [manager.defaultDir],
    maxConcurrent: manager.maxConcurrent,
    connections: manager.connections,
    autoSpeedUp: manager.autoSpeedUp !== false,
    maxRetries: manager.maxRetries,
    requestTimeoutMs: manager.requestTimeoutMs,
    speedLimit: manager.defaultSpeedLimit || 0,
    hfMirror: manager.hfMirror || '',
    githubMirrors: Array.isArray(manager.githubMirrors) ? normalizeGithubMirrorPrefixes(manager.githubMirrors).join('\n') : '',
    githubAutoSelect: manager.githubAutoSelect !== false,
    disableGhd,
    disableGhdExplicit,
    conflictPolicy: manager.defaultConflictPolicy || 'keepBoth',
    preserveLastModified: manager.preserveLastModified === true,
    verifySsl: manager.verifySsl !== false,
  }
}

function canonicalDir(value, label) {
  const raw = String(value || '').trim()
  if (raw === '' || !path.isAbsolute(raw)) throw new Error(label + '必须是绝对路径')
  let real
  try { real = fs.realpathSync.native(path.resolve(raw)) } catch { throw new Error(label + '不存在或无法访问：' + raw) }
  if (!fs.statSync(real).isDirectory()) throw new Error(label + '不是目录：' + raw)
  return real
}

function withinDir(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function intInRange(value, min, max, label) {
  const n = Number(value)
  if (!Number.isFinite(n) || Math.floor(n) !== n || n < min || n > max) {
    throw new Error(label + ' 必须是 ' + min + '–' + max + ' 的整数')
  }
  return n
}

/** Validate a partial settings patch without touching the manager. */
export function validateSettingsPatch(manager, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置参数必须是对象')
  const next = currentSnapshot(manager)
  if (patch.defaultDir !== undefined) {
    const raw = String(patch.defaultDir || '').trim()
    if (raw === '' || !path.isAbsolute(raw)) throw new Error('默认下载目录必须是绝对路径')
    next.defaultDir = path.resolve(raw)
    if (patch.allowedRoots === undefined) next.allowedRoots = [next.defaultDir]
  }
  if (patch.allowedRoots !== undefined) {
    if (!Array.isArray(patch.allowedRoots)) throw new Error('允许写入的根目录必须是数组')
    const roots = []
    for (const root of patch.allowedRoots) {
      const canonical = canonicalDir(root, '允许写入的根目录')
      if (!roots.some((old) => manager._pathKey(old) === manager._pathKey(canonical))) roots.push(canonical)
    }
    if (roots.length === 0) throw new Error('至少需要保留一个允许写入的根目录')
    next.allowedRoots = roots
  }
  if (patch.maxConcurrent !== undefined) next.maxConcurrent = intInRange(patch.maxConcurrent, 1, 16, '并发任务数')
  if (patch.connections !== undefined) next.connections = intInRange(patch.connections, 1, 64, '单任务连接数')
  if (patch.autoSpeedUp !== undefined) next.autoSpeedUp = patch.autoSpeedUp === true
  if (patch.maxRetries !== undefined) next.maxRetries = intInRange(patch.maxRetries, 0, 10, '失败重试次数')
  if (patch.requestTimeoutMs !== undefined) next.requestTimeoutMs = intInRange(patch.requestTimeoutMs, 3000, 300000, '请求超时（毫秒）')
  if (patch.speedLimit !== undefined) next.speedLimit = parseByteRate(patch.speedLimit)
  if (patch.hfMirror !== undefined) {
    const raw = String(patch.hfMirror || '').trim()
    if (raw === '' || /^(off|none|false|0|direct)$/i.test(raw)) next.hfMirror = ''
    else {
      const url = validateDownloadUrl(raw)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('HF 镜像地址必须是 HTTP(S) URL')
      next.hfMirror = url.origin + url.pathname.replace(/\/+$/, '')
    }
  }
  if (patch.githubMirrors !== undefined) {
    if (!Array.isArray(patch.githubMirrors) && typeof patch.githubMirrors !== 'string') throw new Error('GitHub 加速镜像必须是前缀列表或每行一个地址')
    next.githubMirrors = normalizeGithubMirrorPrefixes(patch.githubMirrors).join('\n')
  }
  if (patch.githubAutoSelect !== undefined) next.githubAutoSelect = patch.githubAutoSelect === true
  if (patch.disableGhd !== undefined) {
    next.disableGhd = patch.disableGhd === true
    next.disableGhdExplicit = true
  }
  if (patch.conflictPolicy !== undefined) {
    var policy = String(patch.conflictPolicy)
    if (policy === 'keep') policy = 'keepBoth'
    if (policy !== 'keepBoth' && policy !== 'overwrite' && policy !== 'skip') throw new Error('同名文件处理必须是 keepBoth、overwrite 或 skip')
    next.conflictPolicy = policy
  }
  if (patch.preserveLastModified !== undefined) next.preserveLastModified = patch.preserveLastModified === true
  if (patch.verifySsl !== undefined) next.verifySsl = patch.verifySsl === true
  if (!Array.isArray(next.allowedRoots) || next.allowedRoots.length === 0) next.allowedRoots = [next.defaultDir]
  if (!next.allowedRoots.some((root) => {
    const r = path.relative(root, next.defaultDir)
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
  })) throw new Error('默认下载目录必须位于允许写入的根目录内')
  return next
}

function applySnapshot(manager, snapshot) {
  manager.defaultDir = snapshot.defaultDir
  manager.allowedRoots = snapshot.allowedRoots.slice()
  manager.maxConcurrent = snapshot.maxConcurrent
  manager.connections = snapshot.connections
  manager.autoSpeedUp = snapshot.autoSpeedUp !== false
  manager.maxRetries = snapshot.maxRetries
  manager.requestTimeoutMs = snapshot.requestTimeoutMs
  manager.defaultSpeedLimit = snapshot.speedLimit
  manager.hfMirror = snapshot.hfMirror
  manager.githubMirrors = normalizeGithubMirrorPrefixes(snapshot.githubMirrors)
  manager.githubAutoSelect = snapshot.githubAutoSelect !== false
  manager.__stewardDisableGhd = snapshot.disableGhd
  manager.__stewardDisableGhdExplicit = snapshot.disableGhdExplicit === true
  manager.defaultConflictPolicy = snapshot.conflictPolicy
  manager.preserveLastModified = snapshot.preserveLastModified
  manager.verifySsl = snapshot.verifySsl
}

/** Load persisted settings (if any) into a freshly constructed DownloadManager. */
export function loadSettings(manager) {
  let saved = {}
  try {
    const file = settingsFilePath(manager)
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed
    }
  } catch { /* corrupt settings file falls back to current defaults */ }
  try {
    const merged = validateSettingsPatch(manager, saved)
    // Legacy files wrote `disableGhd:false` as an old implicit default. Only a
    // choice saved with the explicit marker is a real opt-out; otherwise the
    // installed-GHD default (on) must win.
    merged.disableGhdExplicit = saved.disableGhdExplicit === true
    merged.disableGhd = merged.disableGhdExplicit ? saved.disableGhd !== false : true
    applySnapshot(manager, merged)
  } catch { /* ignore invalid persisted values */ }
  return currentSnapshot(manager)
}

export function readSettings(manager) {
  return currentSnapshot(manager)
}

/** Validate, persist and apply a settings patch. Throws on bad input/IO errors. */
export function updateSettings(manager, patch) {
  const next = validateSettingsPatch(manager, patch)
  try { fs.mkdirSync(next.defaultDir, { recursive: true }) } catch (error) { throw new Error('无法创建默认下载目录：' + String(error && error.message ? error.message : error)) }
  const file = settingsFilePath(manager)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw error
  }
  applySnapshot(manager, next)
  try { manager._pump?.() } catch { /* ignore */ }
  try { manager._schedulePersist?.(true) } catch { /* ignore */ }
  return next
}
