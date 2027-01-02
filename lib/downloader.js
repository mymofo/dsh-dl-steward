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
import { createDohResolver, normalizeDohEndpoints, DEFAULT_DOH_ENDPOINTS } from './doh-resolver.js'
import { buildSpeedReceipt } from './explain.js'
import { migrateState, STATE_SCHEMA_VERSION } from './state-schema.js'
import { StewardEventBus } from './event-bus.js'
import { moveFileToRecycleBin, moveFilesToRecycleBin, listQuarantine, restoreQuarantineEntry, purgeQuarantineEntry, listSystemRecycleBin, restoreRecycleBinEntry, purgeRecycleBinEntry } from './recycle-bin.js'
import { MAX_CLEANUP_BATCH, normalizeCleanupRequest, cleanupSkipReasonText, cleanupAuditResults } from './cleanup.js'

// Single source of truth for finished task states. `skipped` is terminal:
// waiters must resolve and callers must never treat it as resumable.
export const FINISHED_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled', 'skipped'])
export function isTerminalStatus(status) { return FINISHED_TASK_STATUSES.has(status) }
const TERMINAL = FINISHED_TASK_STATUSES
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
const RECYCLE_RECORD_LIMIT = 500
const RECYCLE_MATCH_WINDOW_MS = 15 * 60 * 1000
// DSH takeovers only: conversation downloads (DSH Desktop save / steward_download
// tool) and plugin-manager tarballs may be cleaned automatically after the caller
// moves or extracts them. Manually created downloads (origin kind "settings") and
// other API callers stay under explicit user control.
const AUTO_CLEAN_STALE_ORIGINS = new Set(['desktop', 'tool', 'plugin_manager'])
const DEFAULT_AUTO_CLEAN_INTERVAL_MS = 5000

function recyclePathKey(value) {
  return path.resolve(String(value || '')).toLowerCase()
}

function normalizeRecycleRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const originalPath = typeof raw.originalPath === 'string' ? raw.originalPath.trim() : ''
  if (!originalPath || !path.isAbsolute(originalPath)) return null
  const cleanedAt = typeof raw.cleanedAt === 'string' && raw.cleanedAt ? raw.cleanedAt : new Date().toISOString()
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 100) : 'rb-' + randomBytes(8).toString('hex'),
    originalPath: path.resolve(originalPath),
    fileName: (typeof raw.fileName === 'string' && raw.fileName) ? raw.fileName.slice(0, 300) : path.basename(originalPath),
    size: Math.max(0, Number(raw.size) || 0),
    taskId: typeof raw.taskId === 'string' ? raw.taskId.slice(0, 120) : '',
    cleanedAt,
  }
}

export function normalizeConflictPolicy(value) {
  if (value === 'overwrite') return 'overwrite'
  if (value === 'skip') return 'skip'
  return 'keepBoth'
}

export function normalizeUsageState(value) {
  if (value === 'transferred') return 'transferred'
  if (value === 'used') return 'used'
  return ''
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

import { validateDownloadUrl, parseGitHubReleaseUrl, parseGitHubRawUrl, parseHuggingFaceResolveUrl, isSignedRedirectUrl, parseNpmTarballUrl, parseStrongIntegrity, parsePypiArtifactUrl, rewriteHuggingFaceUrl, DEFAULT_GITHUB_MIRROR_PREFIXES, normalizeGithubMirrorPrefixes, buildGitHubMirrorPlan, normalizeAlternateUrls, parseHeaderLines, sanitizeFileName, fileNameFromDisposition, guessFileName, parseContentRange, formatBytes, normalizeSha256, normalizeTaskOrigin, redactDiagnosticText, redactDiagnosticUrl, parseByteRate } from './protocol-utils.js'
import { sanitizeDiagnosticValue } from './protocol-utils.js'
export { validateDownloadUrl, parseGitHubReleaseUrl, parseGitHubRawUrl, parseHuggingFaceResolveUrl, isSignedRedirectUrl, parseNpmTarballUrl, parseStrongIntegrity, parsePypiArtifactUrl, rewriteHuggingFaceUrl, DEFAULT_GITHUB_MIRROR_PREFIXES, normalizeGithubMirrorPrefixes, buildGitHubMirrorPlan, normalizeAlternateUrls, parseHeaderLines, sanitizeFileName, fileNameFromDisposition, guessFileName, parseContentRange, formatBytes, normalizeSha256, normalizeTaskOrigin, redactDiagnosticText, redactDiagnosticUrl, parseByteRate } from './protocol-utils.js'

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

// Ownership receipts are inode/volume identities, never merely path strings.
// New tasks use a random token in every temporary name, so one task can never
// inherit another task's resumable file by choosing the same final name.
const OWNED_PART_TOKEN = /^[a-z0-9]{6,32}$/
const OWNED_PART_SUFFIX = /\.steward(?:\.[a-z0-9]+)*\.part$/i

function fileIdentityFromStat(st) {
  if (!st || typeof st !== 'object' || st.isSymbolicLink && st.isSymbolicLink() || !st.isFile || !st.isFile()) return null
  if (st.dev == null || st.ino == null) return null
  return { dev: String(st.dev), ino: String(st.ino) }
}

function normalizeFileIdentity(value) {
  if (!value || typeof value !== 'object') return null
  const dev = typeof value.dev === 'string' && /^\d+$/.test(value.dev) ? value.dev : ''
  const ino = typeof value.ino === 'string' && /^\d+$/.test(value.ino) ? value.ino : ''
  return dev && ino ? { dev, ino } : null
}

function sameFileIdentity(a, b) {
  const left = normalizeFileIdentity(a)
  const right = normalizeFileIdentity(b)
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino)
}

async function lstatFileIdentity(file) {
  if (!file) return null
  try { return fileIdentityFromStat(await fsp.lstat(file, { bigint: true })) } catch { return null }
}

function lstatFileIdentitySync(file) {
  if (!file) return null
  try { return fileIdentityFromStat(fs.lstatSync(file, { bigint: true })) } catch { return null }
}

function normalizeIntegrityDigest(value) {
  let digest = String(value || '').trim().toLowerCase()
  if (digest.startsWith('sha256:')) digest = digest.slice(7)
  return /^[0-9a-f]{64}$/.test(digest) ? digest : ''
}

// Fail-closed resume validation: every validator remembered from the partial
// download must still be present and byte-for-byte equal in the new response.
// A missing validator, a switch between ETag and Last-Modified, or any
// mismatch means the remote representation cannot be assumed unchanged.
function resumeValidatorChanged(task, headers) {
  const localEtag = task && task._etag ? String(task._etag) : ''
  const localLastModified = task && task._lastModified ? String(task._lastModified) : ''
  if (!localEtag && !localLastModified) return false
  const remoteEtag = headers && headers.etag ? String(headers.etag) : ''
  const remoteLastModified = headers && headers['last-modified'] ? String(headers['last-modified']) : ''
  if (localEtag && (!remoteEtag || remoteEtag !== localEtag)) return true
  if (localLastModified && (!remoteLastModified || remoteLastModified !== localLastModified)) return true
  return false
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
    // Trusted DoH fallback: when the system hosts file maps a public domain to
    // loopback/private (e.g. Watt Toolkit Hosts mode), resolve through trusted
    // DNS-over-HTTPS and accept only public addresses. Never expands private access.
    const dohDisabled = options.dohFallback === false || process.env.STEWARD_DOH_FALLBACK === '0'
    this.dohFallback = !dohDisabled
    this.dohEndpoints = normalizeDohEndpoints(options.dohEndpoints ?? process.env.STEWARD_DOH_ENDPOINTS ?? DEFAULT_DOH_ENDPOINTS)
    const dohTimeout = Number(options.dohTimeoutMs ?? process.env.STEWARD_DOH_TIMEOUT_MS ?? 3500)
    this.dohTimeoutMs = Number.isFinite(dohTimeout) ? Math.max(250, Math.floor(dohTimeout)) : 3500
    const dohCacheTtl = Number(options.dohCacheTtlMs ?? 5 * 60 * 1000)
    this.dohResolver = typeof options.dohResolver === 'function'
      ? options.dohResolver
      : createDohResolver({ endpoints: this.dohEndpoints, timeoutMs: this.dohTimeoutMs, cacheTtlMs: Number.isFinite(dohCacheTtl) ? dohCacheTtl : 5 * 60 * 1000 })
    this.allowedRoots = this._normalizeRoots(options.allowedRoots || [this.defaultDir])
    // Host-owned scratch/cache directories registered by trusted integrations.
    // They are deliberately separate from user-configured allowedRoots and are
    // never serialized or accepted from the download tool/API options.
    this._internalRoots = []
    this.minFreeBytes = Math.max(0, Number(options.minFreeBytes ?? 16 * 1024 * 1024) || 0)
    this.sourceFailureThreshold = Math.max(1, Math.floor(Number(options.sourceFailureThreshold ?? 2) || 2))
    this.sourceCooldownMs = Math.max(1000, Number(options.sourceCooldownMs ?? 30000) || 30000)
    this.networkRetryIntervalMs = Math.max(50, Math.floor(Number(options.networkRetryIntervalMs ?? 3000) || 3000))
    const maxRecoveries = Number(options.networkMaxRecoveries ?? 3)
    this.networkMaxRecoveries = Number.isFinite(maxRecoveries) ? Math.max(0, Math.floor(maxRecoveries)) : 3
    const recoveryWindow = Number(options.networkRecoveryWindowMs ?? 10 * 60 * 1000)
    this.networkRecoveryWindowMs = Number.isFinite(recoveryWindow) ? Math.max(0, Math.floor(recoveryWindow)) : 10 * 60 * 1000
    this.segmentStallMs = Math.max(100, Number(options.segmentStallMs ?? 12000) || 12000)
    this.minSegmentBytesPerSec = Math.max(0, Number(options.minSegmentBytesPerSec ?? 1024) || 0)
    this.segmentMaxRecoveries = Math.max(0, Math.floor(Number(options.segmentMaxRecoveries ?? 3) || 0))
    // Route-scoped recovery. A segment already retries itself; these rounds let
    // the whole route recover with its partial bytes and validators intact
    // before failover. A route only earns another round from actual progress.
    this.routeMaxNoProgressRetries = Math.max(0, Math.floor(Number(options.routeMaxNoProgressRetries ?? 2) || 0))
    this.routeMaxRounds = Math.max(1, Math.floor(Number(options.routeMaxRounds ?? 8) || 8))
    this.routeRetryBaseDelayMs = Math.max(10, Math.floor(Number(options.routeRetryBaseDelayMs ?? 600) || 600))
    this.routeRetryMaxDelayMs = Math.max(this.routeRetryBaseDelayMs, Math.floor(Number(options.routeRetryMaxDelayMs ?? 5000) || 5000))
    this.maxParkedLanes = Math.max(0, Math.floor(Number(options.maxParkedLanes ?? 2) || 0))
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
    this._trashFile = typeof options.trashFile === 'function' ? options.trashFile : null
    const autoCleanInterval = Number(options.autoCleanIntervalMs ?? DEFAULT_AUTO_CLEAN_INTERVAL_MS)
    this.autoCleanIntervalMs = options.autoCleanIntervalMs === 0 || !Number.isFinite(autoCleanInterval)
      ? 0
      : clampInt(autoCleanInterval, 25, 60000, DEFAULT_AUTO_CLEAN_INTERVAL_MS)
    this._autoCleanTimer = null
    this._autoCleanRunning = false
    this.recycleRecords = new Map()
    this._recycleBinAdapter = options.recycleBinOps && typeof options.recycleBinOps === 'object' ? options.recycleBinOps : null
    this.quarantineDir = options.persist === false ? null : path.resolve(options.quarantineDir || path.join(path.dirname(this.stateFile || path.join(this.defaultDir, '.dl-steward', 'tasks.json')), 'quarantine'))
    this.reserved = new Set()
    this.seq = 0
    this.disposed = false
    this._waiters = []
    this._persistTimer = null
    this._saving = null
    this._dirty = false
    this._stateEpoch = 0
    this._publishTemps = new Set()
    this._stateLoadIssue = null
    this._persistFailures = 0
    this._persistLastError = null
    this._persistLastSuccessAt = 0
    this._acquireStateLock()
    this._loadHostProfiles()
    this._loadState()
    this._armAutoCleanMonitor()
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
      state: this.stateDiagnostics(),
    }
  }

  stateDiagnostics() {
    return { loadIssue: this._stateLoadIssue ? Object.assign({}, this._stateLoadIssue) : null }
  }

  persistenceDiagnostics() {
    return {
      available: Boolean(this.stateFile), dirty: this._dirty === true,
      failures: this._persistFailures, lastError: this._persistLastError ? Object.assign({}, this._persistLastError) : null,
      lastSuccessAt: this._persistLastSuccessAt || null, retrying: Boolean(this._persistTimer),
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
    for (const task of this.tasks.values()) {
      if (task._partPath) tracked.add(this._pathKey(task._partPath))
      for (const lane of task._parkedLanes || []) if (lane.partPath) tracked.add(this._pathKey(lane.partPath))
    }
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
        if (!entry.isFile() || !/\.steward(?:\.[a-f0-9]+)?\.part$/i.test(entry.name)) continue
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
   * Explicit usage marker used by the one-click cleanup entry. A file is only
   * eligible while it is still the exact published inode inside its download
   * folder; opening a file through the plugin marks it as used automatically,
   * while the row action lets users mark files they copied/moved themselves.
   */
  markTaskUsed(id, state = 'used', meta = {}) {
    const task = this.tasks.get(id)
    if (!task) throw new StewardError('STEWARD_TASK_NOT_FOUND', '任务不存在：' + id)
    if (task.status !== 'completed') throw new StewardError('STEWARD_TASK_NOT_COMPLETED', '只有已完成的下载可以标记为已使用')
    const next = normalizeUsageState(state) || 'used'
    task._usageState = next
    task._usedAt = new Date().toISOString()
    task._usedBy = typeof meta.by === 'string' && meta.by.trim() !== '' ? meta.by.trim().slice(0, 60) : 'manual'
    task._transferredTo = next === 'transferred' && typeof meta.transferredTo === 'string' ? meta.transferredTo.trim().slice(0, 500) : ''
    task._cleanedAt = null
    task._cleanedBy = ''
    task._cleanedResult = ''
    task._quarantineEntry = ''
    this._emit(task, true)
    return this.snapshot(task)
  }

  unmarkTaskUsed(id) {
    const task = this.tasks.get(id)
    if (!task) throw new StewardError('STEWARD_TASK_NOT_FOUND', '任务不存在：' + id)
    task._usageState = ''
    task._usedAt = null
    task._usedBy = ''
    task._transferredTo = ''
    this._emit(task, true)
    return this.snapshot(task)
  }

  _cleanupCandidateState(task) {
    const empty = (reason) => ({ candidate: null, reason })
    if (!task || task.status !== 'completed') return empty('not-completed')
    if (task._usageState !== 'used' && task._usageState !== 'transferred') return empty('unmarked')
    const filePath = task._finalPath || task.filePath || ''
    if (!filePath || !task._publishedIdentity) return empty('no-identity')
    const folder = task.folder ? path.resolve(task.folder) : ''
    if (folder && this._pathKey(path.dirname(path.resolve(filePath))) !== this._pathKey(folder)) return empty('outside-folder')
    if (this.reserved.has(this._pathKey(filePath))) return empty('reserved')
    try {
      this._assertSafeLocalPath(filePath)
    } catch {
      return empty('unsafe-path')
    }
    let st
    try { st = fs.lstatSync(filePath) } catch { return empty('missing') }
    if (!st.isFile() || st.isSymbolicLink()) return empty('not-file')
    const actual = lstatFileIdentitySync(filePath)
    if (!sameFileIdentity(actual, task._publishedIdentity)) return empty('replaced')
    return {
      candidate: {
        id: task.id, fileName: task.fileName || path.basename(filePath), filePath, size: st.size, bytes: st.size,
        usageState: task._usageState, usedAt: task._usedAt || null, usedBy: task._usedBy || '', transferredTo: task._transferredTo || '',
        origin: normalizeTaskOrigin(task._origin),
      },
      reason: '',
    }
  }

  _cleanupCandidate(task) {
    return this._cleanupCandidateState(task).candidate
  }

  listCleanupCandidates() {
    const out = []
    for (const task of this.tasks.values()) {
      const candidate = this._cleanupCandidate(task)
      if (candidate) out.push(candidate)
    }
    return out
  }

  _forgetTask(task) {
    this.tasks.delete(task.id)
    if (task._finalPath) this.reserved.delete(this._pathKey(task._finalPath))
  }

  listQuarantine() {
    try { return listQuarantine(this.quarantineDir) } catch { return [] }
  }

  async restoreQuarantine(entryId, options = {}) {
    if (!this.quarantineDir) throw new StewardError('STEWARD_QUARANTINE_UNAVAILABLE', '当前未启用持久化隔离区')
    const entry = this.listQuarantine().find((item) => item.id === String(entryId || ''))
    if (!entry) throw new StewardError('STEWARD_QUARANTINE_NOT_FOUND', '隔离区条目不存在：' + String(entryId || ''))
    const targetRaw = typeof options.targetPath === 'string' && options.targetPath.trim() !== ''
      ? options.targetPath.trim()
      : (entry.originalPath || path.join(this.defaultDir, entry.fileName))
    if (!path.isAbsolute(targetRaw)) throw new StewardError('STEWARD_INVALID_ARGUMENT', '恢复位置必须是绝对路径')
    const target = path.resolve(targetRaw)
    this._assertAllowedFolder(path.dirname(target))
    this._assertSafeLocalPath(target)
    let targetPresent = true
    try { fs.lstatSync(target) } catch { targetPresent = false }
    if (targetPresent) throw new StewardError('STEWARD_RESTORE_CONFLICT', '恢复位置已有同名文件，未覆盖：' + path.basename(target))
    const restored = await restoreQuarantineEntry(this.quarantineDir, entry.id, { targetPath: target })
    for (const task of this.tasks.values()) {
      if (task._quarantineEntry !== entry.id) continue
      task._quarantineEntry = ''
      task._cleanedAt = null
      task._cleanedBy = ''
      task._cleanedResult = ''
      this._emit(task, true)
    }
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return restored
  }

  async purgeQuarantine(options = {}) {
    if (options.confirm !== true) throw new StewardError('STEWARD_CONFIRM_REQUIRED', '清空隔离区需要明确确认：confirm:true 才会永久删除隔离区文件', { action: '先查看隔离区列表，确认无误后再清空' })
    if (!this.quarantineDir) return { ok: true, purged: 0, bytes: 0 }
    const entries = this.listQuarantine()
    const wanted = typeof options.entry === 'string' && options.entry.trim() !== '' ? entries.filter((item) => item.id === options.entry.trim()) : entries
    let purged = 0
    let bytes = 0
    for (const entry of wanted) {
      await purgeQuarantineEntry(this.quarantineDir, entry.id)
      purged += 1
      bytes += Number(entry.size) || 0
      for (const task of this.tasks.values()) {
        if (task._quarantineEntry === entry.id) { task._quarantineEntry = ''; this._emit(task, true) }
      }
    }
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return { ok: true, purged, bytes }
  }

  /**
   * Move marked completed downloads to the system Recycle Bin. Always
   * revalidates the published inode immediately before moving each file; a
   * replaced, missing, symlinked or unreserved path is skipped and reported
   * instead of being deleted. Cleanup never falls back to moving files
   * elsewhere: if the Recycle Bin operation does not succeed, the file stays
   * in place and the task record is preserved with an explicit error.
   * An explicit `ids: []` selects zero files; omitting `ids` selects all.
   */
  async cleanupUsedFiles(options = {}) {
    const request = normalizeCleanupRequest(options)
    const candidates = this.listCleanupCandidates()
    const matched = request.hasIds ? candidates.filter((candidate) => request.ids.includes(candidate.id)) : candidates
    const selected = matched.slice(0, MAX_CLEANUP_BATCH)
    const plannedBytes = selected.reduce((sum, candidate) => sum + (Number(candidate.size) || 0), 0)
    const truncated = matched.length > selected.length
    if (options.confirm !== true) {
      return { ok: true, dryRun: true, count: selected.length, total: matched.length, limit: MAX_CLEANUP_BATCH, truncated, bytes: plannedBytes, candidates: selected }
    }
    const customMover = typeof options.trashFile === 'function' ? options.trashFile : (this._trashFile || null)
    const removeRecords = request.removeRecords
    const resultsById = new Map()
    const freshItems = []
    for (const item of selected) {
      const task = this.tasks.get(item.id)
      const state = this._cleanupCandidateState(task)
      if (!state.candidate) {
        resultsById.set(item.id, { id: item.id, fileName: item.fileName, ok: false, error: cleanupSkipReasonText(state.reason), reason: state.reason })
      } else {
        freshItems.push({ candidate: state.candidate, task })
      }
    }
    const stampBase = Date.now()
    const movedById = new Map()
    if (freshItems.length > 0) {
      if (!customMover && freshItems.length > 1) {
        const batch = await moveFilesToRecycleBin(freshItems.map((item, index) => ({
          filePath: item.candidate.filePath, taskId: item.candidate.id, fileName: item.candidate.fileName, size: item.candidate.size, stamp: stampBase + '-' + index,
        })), { stamp: stampBase })
        freshItems.forEach((item, index) => movedById.set(item.candidate.id, batch[index] || { ok: false, via: 'recycle', error: '批量清理未返回结果' }))
      } else {
        const mover = customMover || moveFileToRecycleBin
        for (let index = 0; index < freshItems.length; index += 1) {
          const item = freshItems[index]
          try {
            const moved = await mover(item.candidate.filePath, {
              fileName: item.candidate.fileName, taskId: item.candidate.id, stamp: stampBase + '-' + index,
            })
            movedById.set(item.candidate.id, moved && typeof moved === 'object' ? moved : { ok: false, via: 'recycle', error: '清理器未返回结果' })
          } catch (error) {
            movedById.set(item.candidate.id, { ok: false, via: 'recycle', error: String(error && error.message ? error.message : error) })
          }
        }
      }
    }
    let movedCount = 0
    let freedBytes = 0
    for (const item of freshItems) {
      const { candidate: fresh, task } = item
      const moved = movedById.get(fresh.id)
      if (!moved || moved.ok === false) {
        resultsById.set(fresh.id, { id: fresh.id, fileName: fresh.fileName, ok: false, error: moved && moved.error ? String(moved.error) : '清理失败' })
        continue
      }
      if (moved.via !== 'recycle') {
        resultsById.set(fresh.id, { id: fresh.id, fileName: fresh.fileName, ok: false, error: '清理未经过系统回收站，未标记为已清理' })
        continue
      }
      if (fs.existsSync(fresh.filePath)) {
        resultsById.set(fresh.id, { id: fresh.id, fileName: fresh.fileName, ok: false, error: '文件仍留在原路径' })
        continue
      }
      task._cleanedAt = new Date().toISOString()
      task._cleanedBy = 'cleanup-used'
      task._cleanedResult = 'recycle'
      task._quarantineEntry = ''
      this._recordRecycleCleanup({ originalPath: fresh.filePath, fileName: fresh.fileName, size: fresh.size, taskId: fresh.id, cleanedAt: task._cleanedAt })
      const entry = { id: fresh.id, fileName: fresh.fileName, ok: true, size: fresh.size, via: 'recycle' }
      resultsById.set(fresh.id, entry)
      movedCount += 1
      freedBytes += fresh.size
      if (removeRecords) {
        await this._cleanupCancelled(task, { deleteFinal: false }).catch(() => {})
        this._forgetTask(task)
      } else {
        this._emit(task, true)
      }
    }
    const results = selected.map((item) => resultsById.get(item.id)).filter(Boolean)
    const failed = results.filter((item) => !item.ok)
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    if (this.auditLedger && typeof this.auditLedger.record === 'function') {
      try {
        this.auditLedger.record('cleanup.used', {
          moved: movedCount, bytes: freedBytes, removedRecords: removeRecords, failed: failed.length,
          total: matched.length, truncated, results: cleanupAuditResults(results),
        })
      } catch { /* ignore audit failure */ }
    }
    return {
      ok: true, dryRun: false, count: movedCount, total: matched.length, limit: MAX_CLEANUP_BATCH, truncated,
      bytes: freedBytes, removedRecords: removeRecords, results, failed,
    }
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
      _sourceHealth: {}, _diagnostics: { stage: 'queued', sourceIndex: 0, retries: 0, stallRecoveries: 0, speedUps: 0, speedUpStoppedReason: '', fallbackSingle: false, rangeProbeStatus: 0, transportMode: 'queued', lastProgressAt: 0, peakConnections: 0, attemptPeakConnections: 0, hostThrottleWaits: 0, lastHostWaitAt: 0, hostConcurrencyLimit: 0, tailHedges: 0, tailHedgeWins: 0, stabilityDeferred: 0, providerIntegritySource: '', signedUrlRefreshes: 0, routeRetries: 0, routeBackoffs: 0, routeParkedLanes: 0, routeRecoveredBytes: 0, connectionsReducedForRecovery: 0 }, _parkedLanes: [], _routeRecovery: null, _routeInstability: false,
      _responseMeta: null, _sizeVerified: false, _completionProof: null, _origin: normalizeTaskOrigin(),
      _usageState: '', _usedAt: null, _usedBy: '', _transferredTo: '', _cleanedAt: null, _cleanedBy: '', _cleanedResult: '', _quarantineEntry: '',
    }
  }

  _loadState() {
    if (!this.stateFile) return
    let rawText
    try {
      rawText = fs.readFileSync(this.stateFile, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      this._setStateLoadIssue('STEWARD_STATE_UNREADABLE', 'state-read-failed', null)
      return
    }
    let migrated = null
    let parseFailure = ''
    try {
      migrated = migrateState(JSON.parse(rawText))
      if (migrated && !(migrated.state && Array.isArray(migrated.state.tasks))) parseFailure = 'invalid-state-structure'
    } catch (error) {
      parseFailure = error && error.name === 'SyntaxError' ? 'invalid-json' : 'migration-error'
    }
    if (!migrated || parseFailure) {
      this._quarantineCorruptState(parseFailure || 'unsupported-schema')
      return
    }
    try {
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
          _partToken: (typeof item.partToken === 'string' && /^t[a-f0-9]{12,40}$/.test(item.partToken)) ? item.partToken : '',
          _partIdentity: normalizeFileIdentity(item.partIdentity), _publishedIdentity: normalizeFileIdentity(item.publishedIdentity),
          _publishState: item.publishState && typeof item.publishState === 'object' ? item.publishState : null,
          _finalMaterialized: false, _finalizing: false, _cancelAfterPublish: false,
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
        task._verified = Boolean(item.verified)
        task._sizeVerified = item.sizeVerified === true
        task._routeSelectionSkippedForResume = item.routeSelectionSkippedForResume === true
        // Legacy 0.5.4 work-in-progress state did not persist sizeVerified.
        // Completed multi-connection tasks with fully covered segments prove
        // their declared size was checked, so keep size_only across restart.
        if (item.sizeVerified === undefined && task.status === 'completed' && task.size != null && Array.isArray(task._segments) && task._segments.length > 0) {
          const sorted = task._segments.slice().sort((a, b) => a.start - b.start)
          let cursor = 0
          let complete = true
          for (const seg of sorted) {
            if (seg.start !== cursor || seg.end < seg.start || seg.received !== seg.end - seg.start + 1) { complete = false; break }
            cursor = seg.end + 1
          }
          if (complete && cursor === task.size) task._sizeVerified = true
        }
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
        // Parked lanes are always sibling temp files of the task's final path;
        // never trust a persisted path outside that folder.
        const folderPrefix = path.resolve(task.folder) + path.sep
        task._parkedLanes = (Array.isArray(item.parkedLanes) ? item.parkedLanes : []).filter((lane) => {
          if (!lane || typeof lane.routeUrl !== 'string' || typeof lane.partPath !== 'string') return false
          const key = typeof lane.routeKey === 'string' && /^[a-f0-9]{12}$/.test(lane.routeKey) ? lane.routeKey : this._routeKey(lane.routeUrl)
          const actualPath = path.resolve(lane.partPath)
          // A lane parked before the first origin switch still owns the legacy
          // unreserved part name. Every later lane must match its hashed key.
          const ownPaths = [this._lanePartPath(task, lane.routeUrl, key)]
          if (task._finalPath && task._partToken) ownPaths.push(task._finalPath + '.steward.' + task._partToken + '.part')
          if (task._finalPath) ownPaths.push(task._finalPath + '.steward.part')
          // Rotated parts retired by a resume probe keep the per-task token
          // prefix (`<final>.steward.<token>...part`), never an arbitrary path.
          if (task._finalPath && actualPath.startsWith(path.resolve(task._finalPath) + '.steward.') && actualPath.endsWith('.part')) {
            const base = path.basename(actualPath)
            if (/^.+\.steward\.[A-Za-z0-9._-]+\.part$/.test(base)) ownPaths.push(actualPath)
          }
          if (!key || !ownPaths.some((candidate) => path.resolve(candidate) === actualPath)) return false
          lane._validatedRouteKey = key
          return path.resolve(lane.partPath).startsWith(folderPrefix)
        }).slice(0, this.maxParkedLanes).map((lane) => ({
          routeKey: lane._validatedRouteKey, routeUrl: lane.routeUrl, partPath: lane.partPath, identity: normalizeFileIdentity(lane.identity), received: Math.max(0, Number(lane.received) || 0), size: lane.size == null ? null : Number(lane.size), etag: lane.etag || null, lastModified: lane.lastModified || null, sizeVerified: lane.sizeVerified === true,
          segments: Array.isArray(lane.segments) ? lane.segments.map((s) => ({ index: Number(s.index) || 0, start: Number(s.start), end: Number(s.end), received: Math.max(0, Number(s.received) || 0), done: Boolean(s.done), sourceIndex: Math.max(0, Math.floor(Number(s.sourceIndex) || 0)) })) : null,
        }))
        task._routeRecovery = item.routeRecovery && typeof item.routeRecovery === 'object' ? item.routeRecovery : null
        task._origin = normalizeTaskOrigin(item.origin)
        task._usageState = normalizeUsageState(item.usageState)
        task._usedAt = task._usageState && typeof item.usedAt === 'string' && item.usedAt ? item.usedAt : null
        task._usedBy = task._usageState && typeof item.usedBy === 'string' ? item.usedBy.slice(0, 60) : ''
        task._transferredTo = task._usageState === 'transferred' && typeof item.transferredTo === 'string' ? item.transferredTo.slice(0, 500) : ''
        task._cleanedAt = typeof item.cleanedAt === 'string' && item.cleanedAt ? item.cleanedAt : null
        task._cleanedBy = typeof item.cleanedBy === 'string' ? item.cleanedBy.slice(0, 60) : ''
        task._cleanedResult = typeof item.cleanedResult === 'string' ? item.cleanedResult.slice(0, 40) : ''
        task._quarantineEntry = typeof item.quarantineEntry === 'string' ? item.quarantineEntry.slice(0, 300) : ''
        task._expectedAssetSize = Number.isFinite(Number(item.expectedAssetSize)) && Number(item.expectedAssetSize) > 0 ? Math.floor(Number(item.expectedAssetSize)) : null
        task._sha256Source = typeof item.sha256Source === 'string' ? item.sha256Source : ''
        if (item.expectedIntegrity && typeof item.expectedIntegrity === 'object' && ['sha512', 'sha384', 'sha256'].includes(String(item.expectedIntegrity.algorithm)) && /^[0-9a-f]+$/i.test(String(item.expectedIntegrity.digestHex || ''))) {
          task._expectedIntegrity = { algorithm: String(item.expectedIntegrity.algorithm), digestHex: String(item.expectedIntegrity.digestHex).toLowerCase(), source: String(item.expectedIntegrity.source || 'provider_integrity') }
        }
        task._providerKind = typeof item.providerKind === 'string' ? item.providerKind : ''
        task._providerMetadataChecked = item.providerMetadataChecked === true
        task._providerIntegrityError = typeof item.providerIntegrityError === 'string' ? item.providerIntegrityError : ''
        task._resumeOnReload = item.resumeOnReload === true
        // Recovery is receipt based: a task that died during publication is
        // complete when the final path still names the file we published.
        // Presence of a .part file alone can never prove completion.
        let receiptComplete = false
        const publish = task._publishState
        if (publish && ['prepared', 'backup', 'linked', 'committed'].includes(publish.phase) && task._finalPath) {
          const actual = lstatFileIdentitySync(task._finalPath)
          const source = normalizeFileIdentity(publish.sourceIdentity)
          // "linked" must use the published receipt: on a copy fallback the
          // final inode is deliberately different from the source part. Only
          // pre-link phases can prove publication through the shared hardlink.
          const expected = ['linked', 'committed'].includes(publish.phase)
            ? normalizeFileIdentity(publish.publishedIdentity || task._publishedIdentity)
            : source
          if (sameFileIdentity(actual, expected)) {
            task._publishedIdentity = actual
            task._finalMaterialized = true
            publish.phase = 'committed'
            publish.publishedIdentity = actual
            task._publishState = publish
            receiptComplete = true
            if (task._partPath) {
              const partId = lstatFileIdentitySync(task._partPath)
              if (source && sameFileIdentity(partId, source)) { try { fs.unlinkSync(task._partPath); task._partIdentity = null } catch { /* retried below */ } }
            }
          } else {
            // A crash after moving an overwrite target aside but before linking
            // the replacement must not strand the old file under .bak. Restore
            // it only into an empty final name and only from our receipt.
            const backupId = normalizeFileIdentity(publish.backupIdentity)
            const backup = typeof publish.backupPath === 'string' ? publish.backupPath : ''
            const backupOwned = Boolean(backup) && path.dirname(backup) === path.dirname(task._finalPath)
              && path.basename(backup).startsWith(path.basename(task._finalPath) + '.steward.bak-')
              && !/[\\/]/.test(path.basename(backup))
              && sameFileIdentity(lstatFileIdentitySync(backup), backupId)
            if (!actual && backupOwned) {
              try {
                fs.linkSync(backup, task._finalPath)
                try { fs.unlinkSync(backup) } catch { /* duplicate link remains recoverable */ }
              } catch { /* leave both paths intact for manual recovery */ }
            }
            task._publishState = null
          }
        } else if (task.status === 'completed' && task._finalPath && !task._publishedIdentity) {
          // One-time adoption for states written before ownership receipts
          // existed. From this load onward replacement files are not ours.
          const actual = lstatFileIdentitySync(task._finalPath)
          if (actual) { task._publishedIdentity = actual; task._finalMaterialized = true }
        }
        if (receiptComplete) {
          task.status = 'completed'
          task._resumeOnReload = false
          task.finishedAt = task.finishedAt || new Date().toISOString()
          task._diagnostics.stage = 'completed'
          const backup = typeof publish.backupPath === 'string' ? publish.backupPath : ''
          if (backup) {
            const backupOwned = path.dirname(backup) === path.dirname(task._finalPath)
              && path.basename(backup).startsWith(path.basename(task._finalPath) + '.steward.bak-')
              && !/[\\/]/.test(path.basename(backup))
              && sameFileIdentity(lstatFileIdentitySync(backup), normalizeFileIdentity(publish.backupIdentity))
            if (backupOwned) { try { fs.unlinkSync(backup) } catch { /* orphan backup can be retried manually */ } }
            publish.backupPath = null; publish.backupIdentity = null
          }
        }
        if (!task._partIdentity && task._partPath && task.status !== 'completed') task._partIdentity = lstatFileIdentitySync(task._partPath)
        for (const lane of task._parkedLanes) if (!lane.identity && lane.partPath) lane.identity = lstatFileIdentitySync(lane.partPath)
        if (item.expectedSha256 && !task._sha256Source) task._sha256Source = 'caller_sha256'
        const maxCandidate = task._alternates.length
        task._candidateIndex = Math.max(0, Math.min(maxCandidate, Math.floor(Number(item.candidateIndex) || 0)))
        task._sourceHealth = item.sourceHealth && typeof item.sourceHealth === 'object' ? item.sourceHealth : {}
        task._diagnostics = Object.assign(task._diagnostics, item.diagnostics && typeof item.diagnostics === 'object' ? item.diagnostics : {})
        task._generation = Number(item.generation) || 0
        if (restoredStatus === 'paused' && ['downloading', 'connecting', 'queued'].includes(status)) task._diagnostics.stage = 'paused'
        if (autoResume && !receiptComplete) {
          task.status = 'queued'
          task._diagnostics.stage = 'queued'
          task._resumeOnReload = true
          this.queue.push(task)
        }
        task._rateChain = Promise.resolve()
        if (task._partPath && restoredStatus === 'paused' && !task._finalPath) task._finalPath = task._partPath.replace(/\.steward\.part$/, '') || null
        const recoverableFile = [task._partPath, ...task._parkedLanes.map((lane) => lane.partPath)].some((file) => {
          try { return Boolean(file) && fs.existsSync(file) } catch { return false }
        })
        if (task._finalPath && (!TERMINAL.has(task.status) || recoverableFile)) this.reserved.add(this._pathKey(task._finalPath))
        this.tasks.set(task.id, task)
      }
      this._loadRecycleRecords(raw.recycleRecords)
      if (migrated.migrated) this._schedulePersist(true)
    } catch {
      this.tasks.clear()
      this._quarantineCorruptState('invalid-state-structure')
    }
  }

  _loadRecycleRecords(raw) {
    this.recycleRecords.clear()
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const record = normalizeRecycleRecord(item)
        if (record && !this.recycleRecords.has(record.id)) this.recycleRecords.set(record.id, record)
      }
    }
    // Backfill entries cleaned by 0.5.2 before the recycle ledger existed.
    for (const task of this.tasks.values()) {
      if (task._cleanedResult !== 'recycle' || !task._cleanedAt) continue
      const originalPath = task._finalPath || task.filePath
      if (!originalPath) continue
      const key = recyclePathKey(originalPath)
      let known = false
      for (const record of this.recycleRecords.values()) {
        if (recyclePathKey(record.originalPath) === key && record.cleanedAt === task._cleanedAt) { known = true; break }
      }
      if (!known) this._recordRecycleCleanup({ originalPath, fileName: task.fileName, size: task.size, taskId: task.id, cleanedAt: task._cleanedAt })
    }
  }

  _recordRecycleCleanup(meta) {
    const record = normalizeRecycleRecord(meta)
    if (!record) return null
    const key = recyclePathKey(record.originalPath)
    for (const existing of this.recycleRecords.values()) {
      if (recyclePathKey(existing.originalPath) === key && existing.taskId === record.taskId && existing.cleanedAt === record.cleanedAt) return existing
    }
    this.recycleRecords.set(record.id, record)
    while (this.recycleRecords.size > RECYCLE_RECORD_LIMIT) {
      const oldest = Array.from(this.recycleRecords.values()).sort((a, b) => String(a.cleanedAt).localeCompare(String(b.cleanedAt)))[0]
      if (!oldest) break
      this.recycleRecords.delete(oldest.id)
    }
    return record
  }

  _recycleBinOps(name) {
    const fn = this._recycleBinAdapter && this._recycleBinAdapter[name]
    return typeof fn === 'function' ? fn : null
  }

  _matchManagedRecycle(prune) {
    let raw
    if (this._recycleBinAdapter && typeof this._recycleBinAdapter.list === 'function') {
      try { raw = this._recycleBinAdapter.list() } catch { raw = null }
    } else if (process.platform === 'win32') {
      try { raw = listSystemRecycleBin() } catch { raw = null }
    } else {
      raw = null
    }
    if (!Array.isArray(raw)) return { items: [], available: false }
    const available = raw.map((item) => ({ ...item, key: recyclePathKey(item.originalPath) }))
    const used = new Set()
    const items = []
    const matchedIds = new Set()
    const records = Array.from(this.recycleRecords.values()).sort((a, b) => String(b.cleanedAt).localeCompare(String(a.cleanedAt)))
    for (const record of records) {
      const key = recyclePathKey(record.originalPath)
      const targetMs = Date.parse(record.cleanedAt) || 0
      let best = null
      let bestDistance = Infinity
      for (const candidate of available) {
        if (candidate.key !== key || used.has(candidate.binPath)) continue
        const distance = Math.abs((Date.parse(candidate.deletedAt) || 0) - targetMs)
        if (distance > RECYCLE_MATCH_WINDOW_MS) continue
        if (distance < bestDistance) { best = candidate; bestDistance = distance }
      }
      if (!best) continue
      used.add(best.binPath)
      matchedIds.add(record.id)
      items.push({
        id: record.id, fileName: best.fileName || record.fileName, originalPath: best.originalPath || record.originalPath,
        size: Number.isFinite(Number(best.size)) ? Math.max(0, Number(best.size)) : record.size,
        deletedAt: best.deletedAt || record.cleanedAt, cleanedAt: record.cleanedAt, taskId: record.taskId,
        _entry: best,
      })
    }
    if (prune === true) {
      let changed = false
      for (const id of Array.from(this.recycleRecords.keys())) {
        if (!matchedIds.has(id)) { this.recycleRecords.delete(id); changed = true }
      }
      if (changed) this._schedulePersist(true)
    }
    return { items, available: true }
  }

  listManagedRecycleBin() {
    const matched = this._matchManagedRecycle(true)
    return matched.items.map((item) => ({
      id: item.id, fileName: item.fileName, originalPath: item.originalPath, size: item.size,
      deletedAt: item.deletedAt, cleanedAt: item.cleanedAt, taskId: item.taskId, recoverable: true, source: 'steward',
    }))
  }

  async restoreManagedRecycle(entryId, options = {}) {
    const wantedId = String(entryId || '').trim()
    const matched = this._matchManagedRecycle(false)
    const entry = matched.items.find((item) => item.id === wantedId)
    if (!entry) throw new StewardError('STEWARD_RECYCLE_NOT_FOUND', '回收站条目不存在：' + wantedId)
    const target = path.resolve(typeof options.targetPath === 'string' && options.targetPath.trim() !== '' ? options.targetPath.trim() : entry.originalPath)
    if (!path.isAbsolute(target)) throw new StewardError('STEWARD_INVALID_ARGUMENT', '恢复位置必须是绝对路径')
    this._assertAllowedFolder(path.dirname(target))
    this._assertSafeLocalPath(target)
    try { fs.lstatSync(target); throw new StewardError('STEWARD_RESTORE_CONFLICT', '恢复位置已有同名文件，未覆盖：' + path.basename(target)) } catch (error) {
      if (error && error.code === 'STEWARD_RESTORE_CONFLICT') throw error
    }
    try {
      const opsRestore = this._recycleBinOps('restore')
      var restored = opsRestore ? await opsRestore({ ...entry._entry, originalPath: target }) : await restoreRecycleBinEntry({ ...entry._entry, originalPath: target })
    } catch (error) {
      if (error && error.code === 'STEWARD_RESTORE_CONFLICT') throw new StewardError('STEWARD_RESTORE_CONFLICT', error.message)
      throw new StewardError('STEWARD_RECYCLE_RESTORE_FAILED', '恢复回收站文件失败：' + String(error && error.message ? error.message : error))
    }
    this.recycleRecords.delete(entry.id)
    const key = recyclePathKey(entry.originalPath)
    for (const task of this.tasks.values()) {
      const taskPath = task._finalPath || task.filePath
      const sameTask = entry.taskId && task.id === entry.taskId
      const samePath = taskPath && recyclePathKey(taskPath) === key
      if (!sameTask && !samePath) continue
      if (task._cleanedResult !== 'recycle') continue
      task._cleanedAt = null
      task._cleanedBy = ''
      task._cleanedResult = ''
      this._emit(task, true)
    }
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return restored
  }

  async purgeManagedRecycle(options = {}) {
    if (options.confirm !== true) throw new StewardError('STEWARD_CONFIRM_REQUIRED', '清空回收站需要明确确认：confirm:true 才会永久删除文件', { action: '先查看回收站列表，确认无误后再清理' })
    const matched = this._matchManagedRecycle(false)
    const entryId = typeof options.entry === 'string' ? options.entry.trim() : ''
    const wanted = entryId ? matched.items.filter((item) => item.id === entryId) : matched.items
    let purged = 0
    let bytes = 0
    const failed = []
    for (const entry of wanted) {
      try {
        const opsPurge = this._recycleBinOps('purge')
        if (opsPurge) await opsPurge(entry._entry)
        else await purgeRecycleBinEntry(entry._entry)
        this.recycleRecords.delete(entry.id)
        purged += 1
        bytes += Number(entry.size) || 0
      } catch (error) {
        failed.push({ id: entry.id, fileName: entry.fileName, error: String(error && error.message ? error.message : error) })
      }
    }
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return { ok: true, purged, bytes, failed }
  }

  _setStateLoadIssue(code, reason, quarantineFile, quarantined) {
    this._stateLoadIssue = { code, reason, quarantineFile, quarantined: quarantined === true, at: new Date().toISOString() }
    const payload = Object.assign({}, this._stateLoadIssue)
    // The manager is still being constructed here; deliver on the next beat
    // so a listener attached right after construction observes the event.
    queueMicrotask(() => { if (!this.disposed) this.emit('state-corrupt', payload) })
  }

  _quarantineCorruptState(reason) {
    const base = this.stateFile
    let quarantinePath = null
    let lastCode = ''
    for (let attempt = 0; attempt < 100 && !quarantinePath; attempt += 1) {
      const candidate = base + '.corrupt-' + Date.now() + (attempt ? '-' + attempt : '')
      try {
        fs.renameSync(base, candidate)
        quarantinePath = candidate
      } catch (error) {
        lastCode = String(error && error.code || '')
        if (lastCode === 'ENOENT') return
        if (lastCode !== 'EEXIST' && lastCode !== 'EPERM' && lastCode !== 'EACCES') break
      }
    }
    if (!quarantinePath) {
      // Rename is not always permitted (for example an open handle on
      // Windows); keep a byte-identical exclusive copy before anything else.
      for (let attempt = 0; attempt < 100 && !quarantinePath; attempt += 1) {
        const copyCandidate = base + '.corrupt-' + Date.now() + (attempt ? '-' + attempt : '')
        try {
          fs.copyFileSync(base, copyCandidate, fs.constants.COPYFILE_EXCL)
          quarantinePath = copyCandidate
          try { fs.unlinkSync(base) } catch { /* live file remains; copy is preserved */ }
        } catch (error) {
          lastCode = String(error && error.code || '')
          if (lastCode === 'ENOENT') return
          if (lastCode !== 'EEXIST') break
        }
      }
    }
    this._setStateLoadIssue('STEWARD_STATE_CORRUPT', reason, quarantinePath ? path.basename(quarantinePath) : null, Boolean(quarantinePath))
  }

  _serializeTask(task) {
    const terminal = isTerminalStatus(task.status)
    const safeUrl = (value) => {
      if (!terminal || typeof value !== 'string' || !value) return value
      try { const parsed = new URL(value); parsed.search = ''; parsed.hash = ''; return parsed.toString() } catch { return value.split(/[?#]/)[0] }
    }
    const safeList = (list) => (Array.isArray(list) ? list.map(safeUrl) : [])
    // Segment objects also carry live transport/hedge handles while a download
    // is running. Persist only resumable geometry, never sockets or promises.
    const persistedSegments = (list) => (Array.isArray(list) ? list.map((seg) => ({
      index: seg.index, start: seg.start, end: seg.end, received: seg.received, done: seg.done === true,
      sourceIndex: Number.isInteger(seg.sourceIndex) && seg.sourceIndex > 0 ? seg.sourceIndex : 0,
    })) : null)
    return {
      id: task.id, url: safeUrl(task.url), folder: task.folder, fileName: task.fileName, filePath: task.filePath || null,
      status: task.status, size: task.size, received: task.received, attempts: task.attempts,
      createdAt: task.createdAt, startedAt: task.startedAt || null, finishedAt: task.finishedAt || null, error: task.error || null,
      errorCode: task.errorCode || null, errorAction: task.errorAction || '', retryable: task.retryable === true,
      clientRequestId: task._clientRequestId || '', generation: task._generation || 0,
      alternateUrls: safeList(task._alternates), candidateIndex: task._candidateIndex || 0,
      primaryRouteUrl: safeUrl(task._primaryRouteUrl || ''), sha256Source: task._sha256Source || '',
      expectedIntegrity: task._expectedIntegrity || null, providerKind: task._providerKind || '',
      providerMetadataChecked: task._providerMetadataChecked === true, providerIntegrityError: task._providerIntegrityError || '',
      resumeOnReload: task._resumeOnReload === true,
      routeCandidates: safeList(task._routeCandidates), userAlternates: safeList(task._userAlternates),
      parallelSources: task._parallelSources === true,
      routeSelectionDone: task._routeSelectionDone === true, expectedAssetSize: task._expectedAssetSize || null,
      parkedLanes: (task._parkedLanes || []).map((lane) => ({ routeKey: lane.routeKey || this._routeKey(lane.routeUrl), routeUrl: safeUrl(lane.routeUrl), partPath: lane.partPath, identity: normalizeFileIdentity(lane.identity), received: lane.received, size: lane.size, etag: lane.etag, lastModified: lane.lastModified, sizeVerified: lane.sizeVerified === true, segments: persistedSegments(lane.segments) })),
      routeRecovery: task._routeRecovery || null,
      sourceHealth: task._sourceHealth || {}, diagnostics: task._diagnostics || {}, origin: normalizeTaskOrigin(task._origin),
      usageState: task._usageState || '', usedAt: task._usedAt || null, usedBy: task._usedBy || '', transferredTo: task._transferredTo || '',
      cleanedAt: task._cleanedAt || null, cleanedBy: task._cleanedBy || '', cleanedResult: task._cleanedResult || '', quarantineEntry: task._quarantineEntry || '',
      // Finished tasks never need credentials again: do not persist any of
      // their request headers (Authorization/Cookie/etc). Active/paused tasks
      // keep them so a resume can continue to talk to authenticated origins.
      explicitName: task._explicitName || '', headers: terminal ? {} : Object.assign({}, task._headers || {}), conflict: task._conflict,
      preserveLastModified: task._preserveLastModified === true,
      partPath: task._partPath || null, connections: task._connections, autoSpeedUp: task._autoSpeedUp !== false, speedLimit: task._speedLimit || 0,
      partToken: task._partToken || '', partIdentity: normalizeFileIdentity(task._partIdentity),
      publishedIdentity: normalizeFileIdentity(task._publishedIdentity), finalMaterialized: task._finalMaterialized === true,
      publishState: task._publishState ? {
        phase: task._publishState.phase || '', partPath: task._publishState.partPath || null, finalPath: task._publishState.finalPath || null,
        sourceIdentity: normalizeFileIdentity(task._publishState.sourceIdentity), publishedIdentity: normalizeFileIdentity(task._publishState.publishedIdentity),
        backupPath: task._publishState.backupPath || null, backupIdentity: normalizeFileIdentity(task._publishState.backupIdentity),
        startedAt: task._publishState.startedAt || null, committedAt: task._publishState.committedAt || null,
      } : null,
      expectedSha256: task._expectedSha256 || '', verified: task._verified === true, sizeVerified: task._sizeVerified === true,
      routeSelectionSkippedForResume: task._routeSelectionSkippedForResume === true,
      segments: persistedSegments(task._segments),
      etag: task._etag || null, lastModified: task._lastModified || null,
    }
  }

  _serializeState() {
    return { version: STATE_VERSION, schemaVersion: STATE_SCHEMA_VERSION, revision: this.revision, savedAt: new Date().toISOString(), owner: this._instanceId, tasks: Array.from(this.tasks.values()).map((t) => this._serializeTask(t)), recycleRecords: Array.from(this.recycleRecords.values()) }
  }

  _schedulePersist(immediate = false) {
    if (!this.stateFile || this.disposed) return
    this._dirty = true
    this._stateEpoch += 1
    if (this._persistTimer) {
      if (!immediate) return
      clearTimeout(this._persistTimer)
      this._persistTimer = null
    }
    this._armPersistTimer(immediate ? 0 : 250)
  }

  _armPersistTimer(delayMs) {
    if (!this.stateFile || this.disposed) return
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      this.flushState().catch(() => { /* persistence must never break downloads */ })
    }, delayMs)
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref()
  }

  _schedulePersistRetry() {
    if (!this.stateFile || this.disposed || !this._dirty) return
    const delay = Math.min(1000, 100 * Math.pow(2, Math.max(0, this._persistFailures - 1)))
    this._armPersistTimer(delay)
  }

  async _publishState(data) {
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true })
    if (this.disposed) return
    const tmp = this.stateFile + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex')
    this._publishTemps.add(tmp)
    try {
      const handle = await fsp.open(tmp, 'wx', 0o600)
      try { await handle.writeFile(data, 'utf8'); await handle.sync() } finally { await handle.close() }
      // A disposed generation has permanently lost publication rights.
      if (this.disposed) return
      try {
        await fsp.rename(tmp, this.stateFile)
      } catch (error) {
        // Retirement removes/moves our temp so a gated rename cannot touch the
        // successor's file; an ENOENT here is a cancelled generation.
        if (this.disposed) return
        throw error
      }
      if (this.disposed) return
      try { const dir = await fsp.open(path.dirname(this.stateFile), 'r'); try { await dir.sync() } finally { await dir.close() } } catch { /* directory fsync is best-effort on Windows */ }
    } finally {
      this._publishTemps.delete(tmp)
      try { await fsp.rm(tmp, { force: true }) } catch { /* temp may already be retired or renamed */ }
    }
  }

  async flushState() {
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    if (!this.stateFile || this.disposed) return
    if (this._saving) { try { await this._saving } catch { /* ignore */ } }
    if (this.disposed) return
    const data = JSON.stringify(this._serializeState(), null, 2)
    const epoch = this._stateEpoch
    const save = this._publishState(data)
    this._saving = save
    let failure = null
    try { await save } catch (error) { failure = error } finally { if (this._saving === save) this._saving = null }
    if (this.disposed) return
    if (failure) {
      this._persistFailures += 1
      this._persistLastError = {
        code: String(failure && failure.code || 'STEWARD_STATE_PERSIST_FAILED'),
        message: String(failure && failure.message || failure).slice(0, 200), at: new Date().toISOString(),
      }
      this._dirty = true
      this._schedulePersistRetry()
      throw failure
    }
    this._persistFailures = 0
    this._persistLastError = null
    this._persistLastSuccessAt = Date.now()
    // Only clear dirty when no newer snapshot was requested while we wrote.
    if (this._stateEpoch === epoch) this._dirty = false
    if (this._dirty && !this._persistTimer) this._schedulePersist()
  }

  _retirePendingStateTemps() {
    for (const tmp of Array.from(this._publishTemps)) {
      try { fs.rmSync(tmp, { force: true }) } catch {
        try {
          const retired = path.join(path.dirname(tmp), '.retired-' + path.basename(tmp) + '-' + randomBytes(4).toString('hex'))
          fs.renameSync(tmp, retired)
          try { fs.rmSync(retired, { force: true }) } catch { /* best effort */ }
        } catch { /* closed handle cleanup happens in _publishState finally */ }
      }
    }
  }

  _flushStateSync() {
    if (!this.stateFile) return
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.tmp-sync-' + process.pid + '-' + randomBytes(6).toString('hex')
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify(this._serializeState(), null, 2), 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      try {
        fs.renameSync(tmp, this.stateFile)
      } catch (firstError) {
        // Never remove the only old state before its replacement is durable.
        // Fall back to old -> backup, temp -> target, and roll the backup back
        // if the second rename fails.
        let backup = null
        try {
          if (fs.existsSync(this.stateFile)) {
            backup = this.stateFile + '.bak-' + process.pid + '-' + randomBytes(6).toString('hex')
            fs.renameSync(this.stateFile, backup)
          }
          try {
            fs.renameSync(tmp, this.stateFile)
          } catch (replaceError) {
            if (backup) { try { fs.renameSync(backup, this.stateFile) } catch { /* backup remains intact */ } }
            throw replaceError
          }
          if (backup) { try { fs.rmSync(backup, { force: true }) } catch { /* backup cleanup is best-effort */ } }
        } catch (fallbackError) {
          throw fallbackError || firstError
        }
      }
      this._dirty = false
      this._persistFailures = 0
      this._persistLastError = null
      this._persistLastSuccessAt = Date.now()
    } catch (error) {
      this._persistFailures += 1
      this._persistLastError = { code: String(error && error.code || 'STEWARD_STATE_PERSIST_FAILED'), message: String(error && error.message || error).slice(0, 200), at: new Date().toISOString() }
      this._dirty = true
    }
  }

  snapshot(task) {
    const percent = task.size && task.size > 0 ? Math.min(100, Math.round((task.received / task.size) * 10000) / 100) : null
    // A completed record outlives its file. Check the real path on every
    // snapshot instead of caching this in persisted task state.
    let fileExists = false
    let fileSize = 0
    if (task.status === 'completed' && task.filePath) {
      try {
        const stat = fs.statSync(task.filePath)
        if (stat.isFile()) { fileExists = true; fileSize = stat.size }
      } catch { /* deleted, moved, or inaccessible */ }
    }
    // A file restored from the Recycle Bin (including via Windows Explorer, which
    // bypasses our recycle ledger) is back at its original download path. It is
    // no longer "cleaned": drop stale cleanup markers and show it as used again.
    if (fileExists && (task._cleanedAt || task._cleanedBy === 'cleanup-used' || task._cleanedResult)) {
      task._cleanedAt = null
      task._cleanedBy = ''
      task._cleanedResult = ''
      task._quarantineEntry = ''
      task._usageState = 'used'
      if (!task._usedAt) task._usedAt = new Date().toISOString()
      if (!task._usedBy) task._usedBy = 'restore'
      task._transferredTo = ''
      this._schedulePersist(true)
    }
    // Paused/failed tasks may still have resumable bytes in the primary part
    // or in a parked route lane. This is a live disk fact, not a progress
    // counter: a task that never wrote bytes must not expose an empty folder.
    let partialExists = false
    const partCandidates = [task._partPath, ...(Array.isArray(task._parkedLanes) ? task._parkedLanes.map((lane) => lane && lane.partPath) : [])]
    for (const candidate of partCandidates) {
      if (typeof candidate !== 'string' || candidate === '') continue
      try {
        const stat = fs.statSync(candidate)
        if (stat.isFile() && stat.size > 0) { partialExists = true; break }
      } catch { /* missing, moved, or inaccessible */ }
    }
    const cleanupState = this._cleanupCandidateState(task)
    const cleanupCandidate = cleanupState.candidate
    const bestParked = (Array.isArray(task._parkedLanes) ? task._parkedLanes : []).reduce((best, lane) => {
      if (!lane) return best
      return !best || (Number(lane.received) || 0) > (Number(best.received) || 0) ? lane : best
    }, null)
    return {
      id: task.id, url: task.url, folder: task.folder, fileName: task.fileName, filePath: task.filePath, fileExists, fileSize, partialExists,
      usageState: task._usageState || '', usedAt: task._usedAt || null, usedBy: task._usedBy || '', transferredTo: task._transferredTo || '',
      cleanedAt: task._cleanedAt || null, cleanedBy: task._cleanedBy || '', cleanedResult: task._cleanedResult || '', quarantineEntry: task._quarantineEntry || '', cleanupEligible: Boolean(cleanupCandidate), cleanupSize: cleanupCandidate ? cleanupCandidate.size : 0, cleanupSkipReason: cleanupCandidate ? '' : (cleanupState.reason || ''),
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
      // A failed task can always be retried explicitly, even if every lane was
      // cleared or the original URL alone was blocked. Automatic recovery keeps
      // its own stricter budgets and never relies on this UI affordance.
      canResume: task.status === 'paused' || task.status === 'waiting_network' || task.status === 'failed',
      partPath: task._partPath || null,
      connections: task._connections, activeConnections: task._activeConnections || 0, autoSpeedUp: task._autoSpeedUp !== false, speedLimit: task._speedLimit || 0,
      sha256: task._expectedSha256 || null, verified: task._verified === true, sizeVerified: task._sizeVerified === true,
      integrityState: this._integrityState(task), digestSource: this._digestSource(task), mutableAsset: this._isMutableAsset(task.url),
      parkedLaneCount: Array.isArray(task._parkedLanes) ? task._parkedLanes.length : 0,
      bestParkedReceived: bestParked ? Math.max(0, Number(bestParked.received) || 0) : 0,
      bestParkedRouteHost: bestParked ? this._hostOfUrl(bestParked.routeUrl) : '',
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
    d.routeSelectionSkippedForResume = task._routeSelectionSkippedForResume === true
    const profileHost = String(d.sourceAuthority || d.sourceHost || d.routeHost || '').toLowerCase()
    d.speedReceipt = buildSpeedReceipt({ diagnostics: d, completionProof: task._completionProof || null, observedAtMs: Date.now() }, this._hostProfiles ? this._hostProfiles.get(profileHost) : null)
    return d
  }

  _emit(task, force = false) {
    if (this.disposed) return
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
    if (this.disposed) return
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

  _pathSafetyError(target) {
    return new StewardError('STEWARD_PATH_UNSAFE', '拒绝写入不安全的下载路径（符号链接、junction、重解析点或无法验证的父目录）：' + path.basename(String(target || '')), {
      action: '请改用普通目录和文件；本工具不会跟随、写入或替换符号链接/junction/重解析点',
    })
  }

  // Fail-closed local filesystem check. Walk the target and every existing
  // ancestor: reject symlinks (Windows junctions report as symlinks too) and,
  // on Windows, any path whose native real path differs from its lexical path
  // (other reparse points and substituted directories). Re-run immediately
  // before every open/write/rename so a swapped path is never followed.
  _assertSafeLocalPath(target) {
    const resolved = path.resolve(String(target || ''))
    let current = resolved
    for (;;) {
      let stats = null
      try {
        stats = fs.lstatSync(current)
      } catch (error) {
        if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw this._pathSafetyError(current)
      }
      if (stats) {
        if (stats.isSymbolicLink()) throw this._pathSafetyError(current)
        if (process.platform === 'win32') {
          let real
          try { real = fs.realpathSync.native(current) } catch { throw this._pathSafetyError(current) }
          if (this._pathKey(path.resolve(real)) !== this._pathKey(current)) throw this._pathSafetyError(current)
        }
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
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
    this._assertSafeLocalPath(folder)
    const headers = parseHeaderLines(options.headers)
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-dl-steward/0.1'
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'accept-encoding') delete headers[key]
    headers['Accept-Encoding'] = 'identity'
    let explicitName = ''
    if (typeof options.name === 'string' && options.name.trim() !== '') explicitName = sanitizeFileName(options.name)
    // Reject symlinked/junction targets before any network activity. The same
    // invariant is re-checked at open/write/finalize time to cover swaps that
    // happen while the task is running.
    const predictedName = sanitizeFileName(explicitName || guessFileName(urlValue))
    this._assertSafeLocalPath(path.join(folder, predictedName))
    this._assertSafeLocalPath(path.join(folder, predictedName + '.steward.part'))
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
      _finalPath: null, _partPath: null, _finalMaterialized: false,
      _partToken: '', _partIdentity: null, _publishedIdentity: null, _publishState: null, _finalizing: false, _cancelAfterPublish: false,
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
        if (task.status === 'cancelled' && task._runGen === generation) { try { await this._cleanupCancelled(task, { deleteFinal: true }) } catch { /* ignore */ } }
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
    // Only a genuinely unavailable network/route qualifies for the indefinite
    // waiting_network state. Timeouts, resets, HTTP 5xx/429 and early EOF are
    // bounded by maxRetries/alternates and must end in a terminal failure.
    return ['STEWARD_DNS_FAILED', 'STEWARD_NETWORK_UNAVAILABLE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)
  }

  _isTransientNetworkFailure(error, info) {
    if (this._isNetworkFailure(error, info)) return true
    const rawCode = String((error && error.code) || '')
    if (['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ENETDOWN', 'EHOSTDOWN'].includes(rawCode)) return true
    // Node may destroy a truncated response with a bare `Error: aborted`
    // (without a usable code); it is a transient stream failure, never a
    // reason to wait indefinitely for the network.
    const rawMessage = String((error && error.message) || '')
    if (!rawCode && /^(aborted|socket hang up)$/i.test(rawMessage.trim())) return true
    const code = String((error && error.code) || info.code || '')
    return ['STEWARD_HTTP_TRANSIENT', 'STEWARD_HTTP_RATE_LIMITED', 'STEWARD_SOURCE_COOLDOWN', 'STEWARD_TIMEOUT', 'STEWARD_CONNECT_TIMEOUT', 'STEWARD_STALL', 'STEWARD_EARLY_EOF', 'STEWARD_TLS', 'STEWARD_PROXY', 'STEWARD_SEGMENT_STREAM_ERROR'].includes(code)
  }

  async _runTask(task, generation) {
    task.startedAt = task.startedAt || new Date().toISOString()
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false
    task.finishedAt = null
    const alternateBudget = Array.isArray(task._alternates) ? task._alternates.length : 0
    // Each route has its own bounded recovery budget. The loop ceiling only
    // needs to be large enough for the worst-case sum across routes.
    const resilient = this._isResilientTask(task)
    const maxAttempts = resilient
      ? Math.max(0, this.maxRetries + alternateBudget) * (1 + this.routeMaxNoProgressRetries) + this.routeMaxNoProgressRetries
      : Math.max(0, this.maxRetries + alternateBudget)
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
        const publicationFinished = task._finalMaterialized === true && this.tasks.get(task.id) === task && task._generation === generation
        if (!this._owns(task, generation) && !publicationFinished) return
        task.status = 'completed'
        task._resumeOnReload = false
        task._diagnostics.stage = 'completed'
        task._retryAt = 0
        const completedRoute = task._diagnostics && task._diagnostics.routeReport
        if (completedRoute && Array.isArray(completedRoute.routes)) {
          const row = this._routeRow(task, this._candidateUrl(task), this._candidateHost(task))
          row.state = 'completed'
          row.errorCode = ''
          row.error = ''
          row.bytesReceived = Math.max(Number(row.bytesReceived) || 0, Number(task.received) || 0)
          completedRoute.state = 'completed'
          completedRoute.finishedAt = new Date().toISOString()
        }
        task.finishedAt = new Date().toISOString()
        task.speed = 0; task.eta = 0
        try { const st = await fsp.stat(task._finalPath); task.size = st.size; task.received = st.size } catch { /* keep */ }
        if (task._completionProof) { task._completionProof.finalPath = task._finalPath; task._completionProof.completedAt = Date.now() }
        this.reserved.delete(this._pathKey(task._finalPath))
        for (const lane of task._parkedLanes || []) this._deleteLaneFile(lane)
        task._parkedLanes = []
        this._emit(task, true)
        this._armAutoCleanMonitor()
        return
      } catch (error) {
        if (task._cancelAfterPublish === true && this.tasks.get(task.id) === task && task._generation === generation) {
          task._cancelAfterPublish = false
          task.status = 'cancelled'; task.finishedAt = new Date().toISOString(); task.speed = 0; task.eta = null
          task._resumeOnReload = false
          task._diagnostics.stage = 'cancelled'
          try { await this._cleanupCancelled(task, { deleteFinal: true }) } catch { /* best effort, ownership-checked */ }
          this._emit(task, true)
          return
        }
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
        const transientNetwork = network || this._isTransientNetworkFailure(error, info)
        // Candidate-scoped failures can be cured by another explicitly supplied source even when
        // retrying the same URL would be pointless or unsafe (wrong bytes, wrong encoding, 403).
        const candidateFailure = transientNetwork || ['STEWARD_SHA_MISMATCH', 'STEWARD_SIZE_MISMATCH', 'STEWARD_PROOF_MISMATCH', 'STEWARD_HTTP_ACCESS', 'STEWARD_HTTP_NOT_FOUND', 'STEWARD_CONTENT_ENCODING', 'STEWARD_LENGTH_MISMATCH', 'STEWARD_LENGTH_UNKNOWN', 'STEWARD_RANGE_INVALID', 'STEWARD_RANGE_IGNORED', 'STEWARD_RANGE_MISMATCH', 'STEWARD_SIZE_CHANGED', 'STEWARD_RESUME_MISMATCH'].includes(info.code)
        if (!policyDenied && candidateFailure && attempt < maxAttempts) {
          // Rate limits, gateway errors and stream resets are transient
          // network conditions: retry them under maxRetries/Retry-After rather
          // than opening a source cooldown that would consume the retry budget.
          if (!transientNetwork) this._recordSource(task, this._candidateHost(task), false, info.code)
          if (transientNetwork && resilient) {
            const delay = this._routeRecoveryDelay(task, info)
            if (delay > 0) {
              const diagnostics = task._diagnostics
              task.status = 'queued'
              task._retryAt = Date.now() + delay
              diagnostics.stage = 'retry_wait'
              diagnostics.nextRetryAt = task._retryAt
              diagnostics.lastRetryReason = info.code
              diagnostics.lastRouteRetryDelayMs = delay
              diagnostics.lastRouteRetryReceived = task.received
              this._emit(task, true)
              await this._waitRetry(task, delay)
              if (!this._owns(task, generation)) return
              task.status = 'connecting'
              continue
            }
          }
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
        if (!policyDenied && (info.retryable === true || transientNetwork) && (!candidateFailure || !resilient) && attempt < maxAttempts) {
          task.status = 'queued'
          const delayMs = Math.max(500 * Math.pow(2, attempt), Math.min(info.retryAfterMs || 0, 15 * 60 * 1000))
          task._retryAt = Date.now() + delayMs
          task._diagnostics.stage = 'retry_wait'
          task._diagnostics.nextRetryAt = task._retryAt
          this._emit(task, true)
          await this._waitRetry(task, delayMs)
          if (!this._owns(task, generation)) return
          task.status = 'connecting'
          continue
        }
        const routeReport = task._diagnostics.routeReport
        if (resilient && !policyDenied && candidateFailure && routeReport && Array.isArray(routeReport.routes) && routeReport.routes.length > 1) {
          const aggregate = this._routeFailure(task, info)
          task.status = 'failed'
          task._resumeOnReload = false
          task.error = aggregate.message
          task.errorCode = 'STEWARD_ROUTES_EXHAUSTED'
          task.errorAction = aggregate.action
          task.retryable = true
          task.finishedAt = new Date().toISOString()
          task._diagnostics.stage = 'failed'
          task.speed = 0; task.eta = null
          this._releaseUnusedReservation(task)
          this._emit(task, true)
          return
        }
        if (network && !policyDenied && this.tasks.get(task.id) === task) {
          const now = Date.now()
          const diagnostics = task._diagnostics
          if (!Number.isFinite(diagnostics.networkWindowStartedAt) || diagnostics.networkWindowStartedAt <= 0) diagnostics.networkWindowStartedAt = now
          const recoveries = Math.max(0, Math.floor(Number(diagnostics.networkRecoveries) || 0))
          const windowExpired = this.networkRecoveryWindowMs > 0 && now - diagnostics.networkWindowStartedAt > this.networkRecoveryWindowMs
          if (recoveries >= this.networkMaxRecoveries || windowExpired) {
            // The automatic recovery budget is a single window for the whole
            // outage; individual attempts below never reset it.
            diagnostics.networkRecoveries = recoveries
            diagnostics.networkRecoveryExhausted = true
            diagnostics.stage = 'failed'
            task.status = 'failed'
            task._resumeOnReload = false
            task.error = '网络暂不可用：' + info.message
            task.errorCode = 'STEWARD_NETWORK_UNAVAILABLE'
            task.errorAction = '自动恢复额度已用完；确认网络恢复后可点击继续手动重试'
            task.retryable = true
            task.finishedAt = new Date().toISOString()
            task._retryAt = 0
            task._diagnostics.nextRetryAt = null
            task.speed = 0; task.eta = null
            this._emit(task, true)
            this._notifyWaiters()
            return
          }
          task.status = 'waiting_network'
          task.error = '网络暂不可用：' + info.message
          task.errorCode = 'STEWARD_NETWORK_UNAVAILABLE'
          task.retryable = true
          task.errorAction = '将自动探测网络并恢复；也可在恢复连接后点击继续'
          task.finishedAt = null
          task._diagnostics.stage = 'waiting_network'
          task._retryAt = now + Math.max(50, Number(this.networkRetryIntervalMs) || 3000, Math.min(info.retryAfterMs || 0, 15 * 60 * 1000))
          task._diagnostics.nextRetryAt = task._retryAt
          task._diagnostics.networkRecoveryExhausted = false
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
      let exhaustedAny = false
      for (const task of this.tasks.values()) {
        if (task.status !== 'waiting_network') continue
        pending = true
        if ((task._retryAt || 0) > now || task._running) continue
        const diagnostics = task._diagnostics || (task._diagnostics = {})
        const startedAt = Number(diagnostics.networkWindowStartedAt) || now
        const recoveries = Math.max(0, Math.floor(Number(diagnostics.networkRecoveries) || 0))
        const windowExpired = this.networkRecoveryWindowMs > 0 && now - startedAt > this.networkRecoveryWindowMs
        if (recoveries >= this.networkMaxRecoveries || windowExpired) {
          task.status = 'failed'
          task._resumeOnReload = false
          task.error = task.error || '网络暂不可用'
          task.errorCode = 'STEWARD_NETWORK_UNAVAILABLE'
          task.errorAction = '自动恢复额度已用完；确认网络恢复后可点击继续手动重试'
          task.retryable = true
          task.finishedAt = new Date().toISOString()
          task._retryAt = 0
          diagnostics.nextRetryAt = null
          diagnostics.stage = 'failed'
          diagnostics.networkRecoveries = recoveries
          diagnostics.networkRecoveryExhausted = true
          task.speed = 0; task.eta = null
          exhaustedAny = true
          this._emit(task, true)
          continue
        }
        diagnostics.networkRecoveries = recoveries + 1
        diagnostics.networkRecoveryExhausted = false
        diagnostics.lastNetworkRecoveryAt = now
        task.status = 'queued'; task._retryAt = 0
        if (!this.queue.includes(task)) this.queue.push(task)
        this._emit(task, true)
      }
      if (exhaustedAny) this._notifyWaiters()
      if (pending) this._pump()
      else { clearInterval(this._networkTimer); this._networkTimer = null }
    }, Math.max(50, Math.floor(interval / 2)))
    if (typeof this._networkTimer.unref === 'function') this._networkTimer.unref()
  }

  _abortActive(task, reason) {
    for (const req of Array.from(task._reqs)) { try { req.destroy(new Error(reason)) } catch { /* ignore */ } }
    for (const res of Array.from(task._resSet)) { try { res.destroy() } catch { /* ignore */ } }
    this._wakeRetryWait(task)
  }

  /** Cancelable retry backoff: pause/cancel/dispose must not wait for a long Retry-After timer. */
  _waitRetry(task, delayMs) {
    const entry = { timer: null, resolve: null, settled: false }
    const promise = new Promise((resolve) => {
      entry.resolve = resolve
      entry.timer = setTimeout(() => {
        if (entry.settled) return
        entry.settled = true
        if (task._retryWait === entry) task._retryWait = null
        resolve('elapsed')
      }, Math.max(0, delayMs))
    })
    entry.wake = () => {
      if (entry.settled) return
      entry.settled = true
      clearTimeout(entry.timer)
      if (task._retryWait === entry) task._retryWait = null
      entry.resolve('cancelled')
    }
    task._retryWait = entry
    return promise
  }

  _wakeRetryWait(task) {
    const entry = task && task._retryWait
    if (entry) entry.wake()
    if (task) { task._retryWait = null; task._retryAt = 0; task._diagnostics.nextRetryAt = null }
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
    return resolveSafeTarget(urlValue, {
      allowPrivateNetwork: this.allowPrivateNetwork,
      lookupFn: this.lookupFn,
      dohFallback: this.dohFallback,
      dohResolveFn: this.dohResolver,
    })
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

  _hostOfUrl(value) {
    try { return new URL(String(value || '')).host } catch { return '' }
  }

  _digestSource(task) {
    if (!task) return ''
    const proof = task._completionProof && task._completionProof.integrity
    if (proof && proof.verified === true && proof.source) return String(proof.source)
    if (task._expectedIntegrity && task._expectedIntegrity.source) return String(task._expectedIntegrity.source)
    if (task._expectedSha256) return String(task._sha256Source || 'caller_sha256')
    if (task._sha256Source) return String(task._sha256Source)
    return ''
  }

  _integrityState(task) {
    if (task._verified === true) return 'verified'
    if (task.status === 'completed') return task._sizeVerified === true ? 'size_only' : 'unverified'
    if (this._digestSource(task)) return 'pending'
    return task.size != null ? 'size_only' : 'unverified'
  }

  _isMutableAsset(urlValue) {
    const raw = String(urlValue || '')
    try {
      const gh = parseGitHubReleaseUrl(raw)
      if (gh && /^latest$/i.test(String(gh.tag || ''))) return true
    } catch { /* fall through to path check */ }
    try {
      const u = new URL(raw)
      if (/\/releases\/latest(?:\/|$)/i.test(u.pathname)) return true
      if (/\/releases\/download\/latest\//i.test(u.pathname)) return true
    } catch { /* ignore */ }
    return false
  }

  /** User headers are only forwarded to an alternate on the same origin; cross-origin candidates get redirect-safe headers. */
  _candidateHeaders(task, extra = {}) {
    const candidate = this._candidateUrl(task)
    const base = headersForRedirect(task._headers, task.url, candidate)
    return Object.assign(base, extra)
  }

  _routeRole(task, urlValue) {
    if (urlValue === task.url) return 'official'
    if ((task._userAlternates || []).includes(urlValue)) return 'user_alternate'
    return 'mirror'
  }

  _routeKey(urlValue) {
    try { return createHash('sha256').update(String(urlValue)).digest('hex').slice(0, 12) } catch { return '' }
  }

  /** Multi-round recovery and isolated lanes belong to auto-generated GitHub
   * route sets. Explicit alternates keep their established failover contract. */
  _isResilientTask(task) {
    return Boolean(task && Array.isArray(task._routeCandidates) && task._routeCandidates.length > 1)
  }

  _routeLedger(task) {
    const d = task._diagnostics || (task._diagnostics = {})
    if (!d.routeReport || d.routeReport.generation !== (task._generation || 0)) {
      d.routeReport = { generation: task._generation || 0, startedAt: new Date().toISOString(), state: 'active', routes: [] }
    }
    return d.routeReport
  }

  _routeRow(task, urlValue, host, role) {
    const report = this._routeLedger(task)
    const h = host || (() => { try { return new URL(urlValue).host } catch { return '' } })()
    const r = role || this._routeRole(task, urlValue)
    const key = this._routeKey(urlValue)
    let row = report.routes.find((item) => item.routeKey === key)
    if (!row) {
      row = { routeKey: key, host: h, role: r, state: 'pending', attempts: 0, strikes: 0, bytesReceived: 0, errorCode: '', error: '', lastAttemptAt: null, lastProgressAt: null }
      report.routes.push(row)
    }
    return row
  }

  _isPolicyBlockedRoute(result) {
    return !result.ok && /^STEWARD_(URL_|HTTPS_)/.test(String(result.errorCode || ''))
  }

  _routeSummary(task) {
    const rows = (task._diagnostics.routeReport && task._diagnostics.routeReport.routes) || []
    const parts = []
    for (const row of rows) {
      const label = row.host || row.role
      if (row.state === 'skipped_policy') parts.push(label + '（被安全策略拦截，已跳过）')
      else if (row.state === 'exhausted') parts.push(label + '（' + (row.errorCode || '线路重试耗尽') + '）')
      else if (row.state === 'reachable' || row.state === 'completed') parts.push(label + '（可用）')
      else parts.push(label + '（' + (row.state || '未完成') + '）')
    }
    return parts.join('；')
  }

  _routeFailure(task, info) {
    const report = this._routeLedger(task)
    for (const row of report.routes || []) {
      // Reaching the aggregate terminal state is itself a route outcome.
      // Do not leave the last attempted route labelled "active": the job is
      // finished, and diagnostics must say that this route also ran out.
      if (['active', 'pending', 'reachable'].includes(row.state)) {
        row.state = 'exhausted'
        row.errorCode = String((info && info.code) || row.errorCode || 'STEWARD_DOWNLOAD_FAILED')
        row.error = String((info && info.message) || row.error || '').slice(0, 300)
        row.lastAttemptAt = row.lastAttemptAt || Date.now()
        row.bytesReceived = Math.max(Number(row.bytesReceived) || 0, Number(task.received) || 0)
      }
    }
    report.state = 'exhausted'
    report.finishedAt = new Date().toISOString()
    report.lastError = { code: info.code || 'STEWARD_DOWNLOAD_FAILED', message: info.message || '' }
    task._diagnostics.lastRouteError = report.lastError
    const rows = report.routes || []
    const skipped = rows.filter((row) => row.state === 'skipped_policy').length
    const summary = this._routeSummary(task)
    const detail = String((info && info.message) || '').slice(0, 500)
    const message = '所有可用下载线路都没能完成这个文件' + (skipped ? '（已跳过 ' + skipped + ' 条被安全策略拦截的自动线路，未绕过校验）' : '') + '。' + (summary ? ' 线路结果：' + summary + '。' : '') + (detail ? ' 最后一次失败：' + detail : '')
    return { message, action: '线路恢复额度已用完；已完成的分片按线路留在磁盘。点击继续会先沿原线路续传，原线路确实不可用时才自动换线，并保留旧线路进度' }
  }

  _deleteLaneFile(lane) {
    if (!lane || !lane.partPath) return
    try {
      // Only remove the exact file we created for this lane. A missing receipt
      // or a different inode means the path was reused by someone else.
      if (sameFileIdentity(lstatFileIdentitySync(lane.partPath), lane.identity)) fs.unlinkSync(lane.partPath)
    } catch { /* best effort; orphan cleanup handles the rest */ }
  }

  _parkActiveLane(task, routeUrl) {
    if (!task._partPath || !(Number(task.received) > 0) || !fs.existsSync(task._partPath)) return null
    const routeKey = this._routeKey(routeUrl)
    const identity = task._partIdentity || lstatFileIdentitySync(task._partPath)
    const lane = { routeKey, routeUrl, partPath: task._partPath, identity, received: Number(task.received) || 0, size: task.size, etag: task._etag || null, lastModified: task._lastModified || null, sizeVerified: task._sizeVerified === true,
      segments: Array.isArray(task._segments) ? task._segments.map((s) => Object.assign({}, s)) : null }
    task._partIdentity = identity
    // A rotated part may coexist with another parked lane of the same route
    // (for example, a failed resume probe and a later whole-route retry).
    const lanes = (task._parkedLanes || []).filter((item) => path.resolve(item.partPath || '') !== path.resolve(lane.partPath))
    lanes.push(lane)
    lanes.sort((a, b) => (Number(b.received) || 0) - (Number(a.received) || 0))
    const keep = lanes.slice(0, this.maxParkedLanes)
    for (const dropped of lanes.slice(this.maxParkedLanes)) this._deleteLaneFile(dropped)
    task._parkedLanes = keep
    task._diagnostics.routeParkedLanes = keep.length
    return keep.includes(lane) ? lane : null
  }

  _activateParkedLane(task, routeUrl) {
    const lanes = task._parkedLanes || []
    const routeKey = this._routeKey(routeUrl)
    const index = lanes.findIndex((lane) => (lane.routeKey || this._routeKey(lane.routeUrl)) === routeKey && lane.partPath && fs.existsSync(lane.partPath))
    if (index < 0) return false
    const lane = lanes.splice(index, 1)[0]
    task._parkedLanes = lanes
    task._partPath = lane.partPath
    task._partIdentity = normalizeFileIdentity(lane.identity) || lstatFileIdentitySync(task._partPath)
    task._segments = lane.segments ? lane.segments.map((s) => Object.assign({}, s)) : null
    task.received = lane.received || 0
    task.size = lane.size == null ? null : lane.size
    task._etag = lane.etag || null
    task._lastModified = lane.lastModified || null
    task._sizeVerified = lane.sizeVerified === true
    task._diagnostics.routeParkedLanes = lanes.length
    task._diagnostics.resumeLaneReused = true
    return true
  }

  _lanePartPath(task, routeUrl, knownKey) {
    const base = task._finalPath || String(task._partPath || '').replace(/\.steward(?:\.[a-z0-9]+)*\.part$/i, '')
    return base ? base + '.steward.' + (knownKey || this._routeKey(routeUrl)) + '.part' : task._partPath
  }

  /**
   * Advance to the next usable candidate. With a trusted digest, verified
   * cross-origin bytes may share one part. Without one, every origin keeps its
   * own validator-bound part; the best suspended lane is retained (bounded)
   * and older lanes are cleaned instead of silently truncating all progress.
   */
  _switchCandidate(task, reason) {
    const current = Math.max(0, Number(task._candidateIndex) || 0)
    const resilient = this._isResilientTask(task)
    const total = 1 + (Array.isArray(task._alternates) ? task._alternates.length : 0)
    for (let next = current + 1; next < total; next++) {
      const host = this._candidateHost(task, next)
      const health = host && task._sourceHealth ? task._sourceHealth[host] : null
      if (health && health.openUntil > Date.now()) continue
      const nextUrl = next > 0 ? task._alternates[next - 1] : (task._primaryRouteUrl || task.url)
      const fromHost = task._diagnostics.sourceHost || this._candidateHost(task, current)
      const fromUrl = this._candidateUrl(task)
      const diagnostics = task._diagnostics
      const partialBytes = Math.max(0, Number(task.received) || 0)
      let hasPartial = partialBytes > 0 || (Array.isArray(task._segments) && task._segments.some((s) => Number(s.received) > 0))
      diagnostics.sourceSwitches = (diagnostics.sourceSwitches || 0) + 1
      diagnostics.lastSourceSwitchAt = Date.now()
      diagnostics.lastSourceSwitchFrom = fromHost
      diagnostics.lastSourceSwitchTo = host
      diagnostics.lastSourceSwitchReason = String(reason || 'source_failure')
      diagnostics.sourceIndex = next
      const fromRow = this._routeRow(task, fromUrl, fromHost)
      fromRow.state = 'exhausted'; fromRow.errorCode = String(reason || ''); fromRow.lastAttemptAt = Date.now()
      const suspectData = ['STEWARD_SHA_MISMATCH', 'STEWARD_INTEGRITY_MISMATCH', 'STEWARD_PROOF_MISMATCH', 'STEWARD_SIZE_MISMATCH', 'STEWARD_CONTENT_ENCODING', 'STEWARD_RESUME_MISMATCH'].includes(String(reason || ''))
      if (resilient && hasPartial && task._expectedSha256 && suspectData) {
        // A strong digest makes cross-origin continuation safe only for bytes
        // that are still trustworthy. A data/integrity failure taints the whole
        // shared lane; never carry that prefix to another origin.
        this._deleteOwnedSync(task._partPath, task._partIdentity)
        if (task._partPath && lstatFileIdentitySync(task._partPath)) this._rotatePartPath(task)
        task._partIdentity = null
        task._verified = false
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        task._etag = null
        task._lastModified = null
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'suspect_data_on_failover'
        hasPartial = false
      }
      if (task._parallelSources) {
        // Cross-source segments only ever existed under a strong caller digest.
        task._parallelSources = false
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        hasPartial = false
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'parallel_source_failover'
        this._resetOwnedPartSync(task, task._partPath)
      }
      if (hasPartial && task._expectedSha256) {
        diagnostics.crossSourceResume = true
        diagnostics.crossSourceResumeProof = task._sha256Source || 'caller_sha256'
        task._etag = null
        task._lastModified = null
      } else if (hasPartial && resilient) {
        // Never combine bytes from different origins without a content
        // commitment. Keep the old file as its own parked lane and give the
        // next origin a distinct part file. High-progress tasks switch
        // automatically, but the old lane stays resumable and a visible notice
        // records exactly what was preserved instead of resetting silently.
        const fromSize = task.size
        const preservedLane = this._parkActiveLane(task, fromUrl)
        const fromHostKey = this._candidateHost(task, current) || fromHost
        diagnostics.crossSourceRestart = {
          at: Date.now(),
          fromHost: fromHostKey,
          toHost: host,
          fromBytes: partialBytes,
          fromSize: fromSize == null ? null : Number(fromSize),
          fromPct: fromSize > 0 ? Math.round((partialBytes / fromSize) * 1000) / 10 : null,
          preservedBytes: preservedLane ? preservedLane.received : 0,
          preservedRouteHost: preservedLane ? fromHostKey : '',
          highProgress: fromSize > 0 && partialBytes / fromSize >= 0.5,
          reason: 'cross_source_without_strong_digest_lane_isolated',
          message: '无强摘要，换线后从 0 开始；原线路进度已保留，提供强摘要后可跨线续传',
        }
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        task._etag = null
        task._lastModified = null
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'cross_source_without_caller_sha256_lane_isolated'
        task._partPath = this._lanePartPath(task, nextUrl)
      } else if (hasPartial) {
        // Explicit alternates keep the original contract: without a caller
        // digest, discard the primary partial before trying another source.
        diagnostics.crossSourceResume = false
        diagnostics.crossSourceResumeProof = ''
        diagnostics.resumeResetReason = 'cross_source_without_caller_sha256'
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        task._etag = null
        task._lastModified = null
        hasPartial = false
        this._resetOwnedPartSync(task, task._partPath)
      }
      if ((!resilient || !(hasPartial && task._expectedSha256)) && !(resilient && this._activateParkedLane(task, nextUrl))) {
        if (!hasPartial) {
          task._segments = null; task.received = 0; task.size = null; task._sizeVerified = false
          // Multi-connection writers preallocate the part file. Zero valid
          // bytes therefore does not mean the file has zero length: leaving
          // the preallocated file behind makes the next origin look like it
          // must resume at EOF (Range: bytes=size-), turning a clean failover
          // into a bogus range error. Nothing on this lane was received.
          this._resetOwnedPartSync(task, task._partPath)
        }
        task._etag = null
        task._lastModified = null
      }
      if (resilient && task._routeBaseConnections) task._connections = task._routeBaseConnections
      task._routeRecovery = null
      task._routeInstability = false
      const row = this._routeRow(task, nextUrl, host)
      row.state = 'active'; row.attempts = 0; row.strikes = 0
      task._candidateIndex = next
      return true
    }
    return false
  }

  /**
   * Give the current route another transfer round when the failure is
   * transient. Partial segments, sizes and validators stay untouched. A route
   * earns rounds from net progress; consecutive no-progress failures are
   * bounded and reduce pressure on the origin before the round starts.
   * Returns a delay in milliseconds, or 0 when the route is exhausted.
   */
  _routeRecoveryDelay(task, info) {
    const index = Math.max(0, Number(task._candidateIndex) || 0)
    const url = this._candidateUrl(task)
    const host = this._candidateHost(task)
    const row = this._routeRow(task, url, host)
    const d = task._diagnostics
    let r = task._routeRecovery
    if (!r || r.url !== url || r.index !== index) r = { url, index, rounds: 0, strikes: 0, watermark: Math.max(0, Number(task.received) || 0), startedAt: Date.now() }
    const gained = (Number(task.received) || 0) > r.watermark
    if (gained) {
      row.bytesReceived = Math.max(Number(row.bytesReceived) || 0, Number(task.received) || 0)
      r.strikes = 0
    }
    r.watermark = Math.max(r.watermark, Number(task.received) || 0)
    r.rounds += 1
    row.attempts = (Number(row.attempts) || 0) + 1
    row.lastAttemptAt = Date.now()
    row.errorCode = String(info.code || '')
    row.error = String(info.message || '').slice(0, 300)
    row.bytesReceived = Math.max(Number(row.bytesReceived) || 0, Number(task.received) || 0)
    const retriesAllowed = r.strikes < this.routeMaxNoProgressRetries
    if (retriesAllowed && r.rounds < this.routeMaxRounds) {
      r.strikes += 1
      row.strikes = r.strikes
      task._routeRecovery = r
      task._routeInstability = true
      d.routeRetries = (Number(d.routeRetries) || 0) + 1
      d.routeBackoffs = (Number(d.routeBackoffs) || 0) + 1
      d.lastRouteRetryReason = info.code || ''
      d.lastRouteRetryAt = Date.now()
      d.routeRecoveredBytes = Math.max(Number(d.routeRecoveredBytes) || 0, Number(task.received) || 0)
      d.speedUpStoppedReason = 'route_instability_backoff'
      // autoSpeedUp grows workers inside _downloadMulti without changing the
      // configured task._connections. Reduce from this attempt's real peak,
      // not from the unchanged starting value. Keep acceleration disabled for
      // this route for the rest of the recovery epoch (including after partial
      // progress), so a recovered route is not immediately ramped back up.
      const effectiveConnections = Math.max(Number(task._connections) || 0, Number(d.attemptPeakConnections) || 0)
      if (task._autoSpeedUp !== false && effectiveConnections > 4) {
        if (!task._routeBaseConnections) task._routeBaseConnections = Number(task._connections)
        task._connections = Math.max(4, Math.floor(effectiveConnections * 0.6))
        d.connectionsReducedForRecovery = (Number(d.connectionsReducedForRecovery) || 0) + 1
      }
      const backoff = Math.min(this.routeRetryMaxDelayMs, this.routeRetryBaseDelayMs * Math.pow(2, Math.max(0, r.strikes - 1)))
      return Math.max(backoff, Math.min(Number(info.retryAfterMs) || 0, 15000))
    }
    row.state = 'exhausted'
    row.strikes = r.strikes
    task._routeRecovery = null
    return 0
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
      conflict('校验冲突：强摘要（调用方提供）' + task._expectedSha256 + ' 与来源 ' + source + ' 提供的摘要不一致')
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
    // A loopback/private resolution on an automatically generated route is a
    // route-scoped policy outcome, not a reason to abandon every other origin.
    // Keep only retryable failures as fallback; blocked candidates are reported
    // but never become the final source or overwrite the real transfer error.
    const retryableFailures = results.filter((r) => !r.ok && !this._isPolicyBlockedRoute(r)).sort((a, b) => a.index - b.index)
    const ordered = usable.slice().concat(retryableFailures)
    report.durationMs = Date.now() - startedAt
    report.candidates = results.slice().sort((a, b) => a.index - b.index).map((r) => ({
      route: r.role, host: r.host, ok: r.ok, status: r.status, rangeHonored: r.rangeHonored,
      bytes: r.bytes, total: r.total, elapsedMs: r.elapsedMs, ttfbMs: r.ttfbMs, bytesPerSec: r.bytesPerSec,
      redirects: r.redirects, error: r.error, errorCode: r.errorCode,
      state: r.ok ? 'reachable' : this._isPolicyBlockedRoute(r) ? 'skipped_policy' : 'unavailable',
    }))
    report.skipped = report.candidates.filter((c) => c.state === 'skipped_policy').length
    const ledger = this._routeLedger(task)
    ledger.round = report.generation || task._generation || 0
    ledger.routes = results.map((r) => ({
      routeKey: this._routeKey(r.url), host: r.host, role: r.role === 'official' ? 'official' : 'mirror',
      state: r.ok ? 'reachable' : this._isPolicyBlockedRoute(r) ? 'skipped_policy' : 'unavailable', attempts: 0, strikes: 0,
      bytesReceived: 0, probeBytesPerSec: r.bytesPerSec, errorCode: r.errorCode || '', error: r.error || '', lastAttemptAt: null, lastProgressAt: null,
    }))
    ledger.selectedHost = ''
    const selected = usable[0]
    if (selected) {
      report.state = 'selected'
      report.selectedHost = selected.host
      report.selectedRole = selected.role
      report.selectedUrl = selected.url
      report.selectedBytesPerSec = selected.bytesPerSec
      report.reason = 'fastest_usable_sample'
      task._primaryRouteUrl = selected.url === task.url ? '' : selected.url
      const preferred = task._retryPreferredRouteUrl
      if (preferred && preferred !== selected.url && usable.some((r) => r.url === preferred)) {
        // A manual retry keeps the lane it already has bytes for first; fresh
        // probes still determine the fallback order behind it.
        const pref = usable.find((r) => r.url === preferred)
        usable.splice(usable.indexOf(pref), 1); usable.unshift(pref)
      }
      const orderedFinal = usable.slice().concat(retryableFailures)
      const chosenUrl = orderedFinal[0].url
      const activeBytes = Math.max(0, Number(task.received) || 0) + (Array.isArray(task._segments) ? task._segments.reduce((sum, s) => sum + Math.max(0, Number(s.received) || 0), 0) : 0)
      if (preferred && chosenUrl !== preferred && activeBytes > 0) {
        // The old route failed its fresh probe, so another origin is about to
        // become active. Park the old origin's bytes before changing origins:
        // without a digest they must never be appended to the new route.
        const fromBytes = Math.max(0, Number(task.received) || 0)
        const fromSize = task.size
        const preservedLane = this._parkActiveLane(task, preferred)
        task._segments = null
        task.received = 0
        task.size = null
        task._sizeVerified = false
        task._etag = null
        task._lastModified = null
        task._diagnostics.resumeResetReason = 'manual_retry_previous_route_unavailable_lane_parked'
        task._diagnostics.crossSourceRestart = {
          at: Date.now(),
          fromHost: this._hostOfUrl(preferred),
          toHost: this._hostOfUrl(chosenUrl),
          fromBytes,
          fromSize: fromSize == null ? null : Number(fromSize),
          fromPct: fromSize > 0 ? Math.round((fromBytes / fromSize) * 1000) / 10 : null,
          preservedBytes: preservedLane ? preservedLane.received : 0,
          preservedRouteHost: preservedLane ? this._hostOfUrl(preferred) : '',
          highProgress: fromSize > 0 && fromBytes / fromSize >= 0.5,
          reason: 'manual_retry_previous_route_unavailable_lane_parked',
          message: '原线路复验不可用，已自动换线；原线路进度已保留，提供强摘要后可跨线续传',
        }
        if (!this._activateParkedLane(task, chosenUrl)) task._partPath = this._lanePartPath(task, chosenUrl)
      }
      task._primaryRouteUrl = preferred && preferred === orderedFinal[0].url && preferred !== task.url ? preferred : (orderedFinal[0].url === task.url ? '' : orderedFinal[0].url)
      const rest = orderedFinal.slice(1).map((r) => r.url)
      const explicit = Array.isArray(task._userAlternates) ? task._userAlternates : []
      for (const extra of explicit) {
        if (extra !== orderedFinal[0].url && extra !== task.url && !rest.includes(extra)) rest.push(extra)
      }
      task._alternates = rest
      task._candidateIndex = 0
      report.selectedHost = orderedFinal[0].host
      report.selectedRole = orderedFinal[0].role
      report.selectedUrl = orderedFinal[0].url
      report.selectedBytesPerSec = orderedFinal[0].bytesPerSec
      ledger.selectedHost = orderedFinal[0].host
      const chosen = ledger.routes.find((r) => r.routeKey === this._routeKey(orderedFinal[0].url))
      if (chosen) chosen.state = 'active'
    } else {
      report.state = 'fallback'
      report.reason = 'no_usable_route_sample'
      task._candidateIndex = 0
      if (ordered.length === 0) {
        ledger.state = 'exhausted'
        ledger.finishedAt = new Date().toISOString()
        task._routeSelectionDone = true
        task._alternates = []
        report.selectedUrl = ''
        this._emit(task, true)
        const err = new StewardError('STEWARD_ROUTES_EXHAUSTED', '所有自动生成的下载线路都被本机网络策略拦截或不可用：' + this._routeSummary(task), { retryable: false, action: '未绕过安全校验。若为本机加速器的 hosts 映射，可暂时停用对应加速后重试，或由调用方提供可用线路' })
        throw err
      }
      const first = ordered[0]
      task._primaryRouteUrl = first.url === task.url ? '' : first.url
      const rest = ordered.slice(1).map((r) => r.url)
      const explicit = Array.isArray(task._userAlternates) ? task._userAlternates : []
      for (const extra of explicit) if (extra !== first.url && extra !== task.url && !rest.includes(extra)) rest.push(extra)
      task._alternates = rest
      report.selectedHost = first.host
      report.selectedRole = first.role
      report.selectedUrl = first.url
      ledger.selectedHost = first.host
      const chosen = ledger.routes.find((r) => r.routeKey === this._routeKey(first.url))
      if (chosen) chosen.state = 'active'
    }
    delete task._retryPreferredRouteUrl
    task._routeSelectionDone = true
    task._routeSelectionSkippedForResume = false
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
    // Route selection/rewrites happen after callers build their header map.
    // Enforce the credential boundary against the original task origin on the
    // exact URL this hop will contact, including automatically rewritten
    // Hugging Face mirrors. Range/If-Range and ordinary negotiation headers
    // survive; Authorization, Cookie, tokens and custom caller headers do not.
    requestHeaders = headersForRedirect(requestHeaders, task.url, requestUrl)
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
        // Offline-class failures say nothing about this route's quality: do not
        // put the only source into cooldown, otherwise an automatic network
        // recovery could never retry the restored origin. Other request errors
        // still leave an actionable health receipt.
        const offlineCode = error && typeof error.code === 'string' ? error.code : ''
        const offline = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'STEWARD_DNS_FAILED', 'STEWARD_NETWORK_UNAVAILABLE'].includes(offlineCode)
        // Internal cooperative handoffs (a tail hedge winning its range) and
        // interruption markers are not route failures and must not poison
        // sourceHealth or open a cooldown for a healthy host.
        const internal = ['STEWARD_HEDGE_WON', 'STEWARD_HEDGE_CANCELLED', 'STEWARD_INTERRUPTED'].includes(offlineCode)
        if (!offline && !internal && this._owns(task, generation) && error && (error.retryable === true || typeof error.code === 'string')) this._recordSource(task, u.host, false, error.message)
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
    if (!task._partPath) task._partPath = task._finalPath + '.steward' + (task._partToken ? '.' + task._partToken : '') + '.part'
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
    task._partPath = candidate + '.steward' + (task._partToken ? '.' + task._partToken : '') + '.part'
    return candidate
  }

  _rotatePartPath(task) {
    if (!task || !task._finalPath) return
    task._partToken = 't' + randomBytes(10).toString('hex')
    task._partPath = task._finalPath + '.steward' + (task._partToken ? '.' + task._partToken : '') + '.part'
    task._partIdentity = null
  }

  /** Remove only a file whose current inode still matches our receipt. */
  _deleteOwnedSync(file, expectedIdentity) {
    if (!file) return false
    const actual = lstatFileIdentitySync(file)
    if (!actual || !sameFileIdentity(actual, expectedIdentity)) return false
    try { fs.unlinkSync(file); return true } catch { return false }
  }

  /** Truncation is also destructive: never reset a replacement file. */
  _resetOwnedPartSync(task, partPath) {
    const actual = lstatFileIdentitySync(partPath)
    if (!actual) return
    const expected = partPath === task._partPath ? task._partIdentity : null
    if (!sameFileIdentity(actual, expected)) {
      if (partPath === task._partPath) this._rotatePartPath(task)
      return
    }
    try { fs.truncateSync(partPath, 0) } catch { /* open later recreates our own lane */ }
  }

  /**
   * A resume probe that rejects the old byte range (200/416/validator or total
   * size change) must not destroy a resumable part. Retire it as a parked lane
   * and rotate to a fresh part path; only truncate when there was nothing worth
   * preserving. The old lane can still be activated by a later manual retry on
   * the same route.
   */
  _preservePartBeforeResumeReset(task, routeUrl) {
    const preserved = (Number(task.received) > 0 && task._partPath)
      ? this._parkActiveLane(task, routeUrl || this._candidateUrl(task))
      : null
    if (preserved) {
      this._rotatePartPath(task)
    } else if (task._partPath) {
      this._resetOwnedPartSync(task, task._partPath)
    }
    task._diagnostics.resumeResetPreservedBytes = preserved ? preserved.received : 0
    task._diagnostics.resumeResetPreservedLaneCount = Array.isArray(task._parkedLanes) ? task._parkedLanes.length : 0
    return preserved
  }

  _releaseUnusedReservation(task) {
    if (!task || !task._finalPath) return
    let hasPart = false
    try { hasPart = Boolean(task._partPath) && fs.existsSync(task._partPath) } catch { hasPart = false }
    if (!hasPart) hasPart = (task._parkedLanes || []).some((lane) => lane.partPath && fs.existsSync(lane.partPath))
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
    // Parked lanes keep their own resumable part files. Their not-yet-written
    // tails still need room when one is activated again, even though the files
    // already exist (and may be sparse). Account for those tails alongside the
    // new reservation before starting or resuming any lane.
    const parkedTailBytes = (task && Array.isArray(task._parkedLanes) ? task._parkedLanes : []).reduce((sum, lane) => {
      const full = Math.max(0, Number(lane && lane.size) || 0)
      const have = Math.max(0, Number(lane && lane.received) || 0)
      return sum + Math.max(0, full - have)
    }, 0)
    const needed = Math.max(0, Number(additionalBytes) || 0) + parkedTailBytes
    if (!this.minFreeBytes && !needed) return
    try {
      if (typeof fsp.statfs === 'function') {
        const stats = await fsp.statfs(task.folder)
        const available = Number(stats.bavail) * Number(stats.bsize)
        if (Number.isFinite(available) && available < this.minFreeBytes + needed) {
          throw new StewardError('STEWARD_DISK_FULL', '磁盘剩余空间不足：可用 ' + formatBytes(available) + '，需要 ' + formatBytes(needed) + ' 写入空间并至少保留 ' + formatBytes(this.minFreeBytes), { action: '释放磁盘空间或更改下载目录后重试' })
        }
      }
    } catch (error) {
      if (error instanceof StewardError) throw error
      // statfs is unavailable on some old filesystems; the final write still reports ENOSPC.
    }
  }

  async _preflightDiskSpace(task) {
    let partSize = 0
    if (task._partPath) {
      try {
        const stats = fs.lstatSync(task._partPath)
        if (stats.isSymbolicLink()) throw this._pathSafetyError(task._partPath)
        if (stats.isFile()) partSize = stats.size
      } catch (error) {
        if (error instanceof StewardError) throw error
      }
    }
    if (task.size != null && task.size > 0) {
      // A fully preallocated multi-connection part already has its blocks on
      // disk: resuming must not charge size-received a second time.
      if (partSize === task.size) { await this._checkDiskSpace(task, 0); return }
      if (Array.isArray(task._segments) && task._segments.length > 0) { await this._checkDiskSpace(task, task.size); return }
      await this._checkDiskSpace(task, Math.max(0, task.size - partSize))
      return
    }
    await this._checkDiskSpace(task, 0)
  }

  _hasCompleteLocalPart(task) {
    if (!task || !task._partPath || task.size == null || task.size <= 0) return false
    let stats
    try { stats = fs.lstatSync(task._partPath) } catch { return false }
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size !== task.size) return false
    if (Array.isArray(task._segments) && task._segments.length > 0) {
      return task._segments.every((s) => s && (s.done === true || Number(s.received) >= s.end - s.start + 1))
    }
    // _runTask resets the per-attempt verification flags before entering
    // _downloadAttempt. A single-stream part that already covers the whole
    // expected size (e.g. after a failed publish) still has all its bytes on
    // disk; re-requesting Range: bytes=size- would only earn a 416.
    return task._sizeVerified === true || Number(task.received) >= task.size
  }

  _discardResponse(task, res) {
    try { res.destroy() } catch { /* ignore */ }
    if (task._res === res) task._res = null
  }

  async _downloadAttempt(task, generation = task._generation) {
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    this._assertSafeLocalPath(task.folder)
    if (task._finalPath) this._assertSafeLocalPath(task._finalPath)
    if (task._partPath) this._assertSafeLocalPath(task._partPath)
    fs.mkdirSync(task.folder, { recursive: true })
    this._assertSafeLocalPath(task.folder)
    await this._preflightDiskSpace(task)
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    if (this._hasCompleteLocalPart(task)) { await this._verifyAndFinalizePart(task, generation); return }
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
        const validatorChanged = resumeValidatorChanged(task, res.headers)
        const changed = status !== 206 ? true : (newTotal != null && newTotal !== task.size) || validatorChanged
        if (!changed) {
          task._etag = newEtag || task._etag; task._lastModified = newLastModified || task._lastModified
          this._discardResponse(task, res)
          if (!this._owns(task, generation)) throw new InterruptedError(task.status)
          await this._downloadMulti(task, task.size, generation)
          return
        }
        const keepFullBody = status === 200
        if (!keepFullBody) this._discardResponse(task, res)
        // Server data changed (or Range is no longer honored): never append mismatched bytes.
        // Preserve the refused bytes as a parked same-route lane before rotating to a fresh part.
        this._preservePartBeforeResumeReset(task, this._candidateUrl(task))
        task._segments = null; task.received = 0; task._etag = null; task._lastModified = null; task._sizeVerified = false
        task._diagnostics.resumeResetReason = status !== 206 ? 'range_not_honored_on_resume' : 'source_changed_validator_total'
        if (keepFullBody) {
          // A 200 is already the complete current body. Keep it alive and reuse it as the
          // single stream; destroy() here would make the first recovery attempt fail early.
          task._diagnostics.fallbackSingle = true
          task._diagnostics.rangeSupported = false
          task._diagnostics.speedUpStoppedReason = 'range_not_honored_on_source'
          await this._downloadSingle(task, probe, 0, generation); return
        }
      } else {
        this._preservePartBeforeResumeReset(task, this._candidateUrl(task))
        task._segments = null; task.received = 0; task._etag = null; task._lastModified = null; task._sizeVerified = false
        task._diagnostics.resumeResetReason = 'range_probe_rejected'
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
      this._assertSafeLocalPath(task._finalPath)
      this._assertSafeLocalPath(task._partPath)
      const beforeOpen = lstatFileIdentitySync(task._partPath)
      if (beforeOpen && (!task._partIdentity || !sameFileIdentity(beforeOpen, task._partIdentity))) {
        // The reserved name now holds a different file. Leave it untouched and
        // continue under a fresh random temporary name owned by this task.
        this._rotatePartPath(task)
        this._assertSafeLocalPath(task._partPath)
      }
      let partSize = 0
      try { const st = await fsp.stat(task._partPath); if (st.isFile()) partSize = st.size } catch { partSize = 0 }
      const status = res.statusCode || 0
      let append = false
      let expectedEnd = null
      let expectedBytes = null
      if (status === 206) {
        const cr = parseContentRange(res.headers['content-range'])
        if (!cr || cr.total == null || cr.end < cr.start || cr.end >= cr.total) throw new StewardError('STEWARD_RANGE_INVALID', '服务器返回了无效的 Content-Range，拒绝把不完整响应当作成功', { retryable: true, action: '重试或更换源站' })
        const validatorChanged = resumeValidatorChanged(task, res.headers)
        if (validatorChanged) {
          // A server that ignores If-Range and returns 206 must not be allowed to mix two file generations.
          this._discardResponse(task, res)
          this._assertSafeLocalPath(task._partPath)
          this._resetOwnedPartSync(task, task._partPath)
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
      if (status === 206) {
        task._etag = res.headers.etag || task._etag || null
        task._lastModified = res.headers['last-modified'] || task._lastModified || null
      } else {
        task._etag = res.headers.etag || null
        task._lastModified = res.headers['last-modified'] || null
      }
      if (task.size != null) await this._checkDiskSpace(task, append ? Math.max(0, task.size - partSize) : task.size)
      this._assertSafeLocalPath(task._partPath)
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
      if (!append) this._resetOwnedPartSync(task, task._partPath)
      const reuseOwned = Boolean(lstatFileIdentitySync(task._partPath)) && sameFileIdentity(lstatFileIdentitySync(task._partPath), task._partIdentity)
      try { fh = await fsp.open(task._partPath, append ? 'a' : (reuseOwned ? 'r+' : 'wx')) } catch (error) { throw this._writeError(error) }
      let openedIdentity = null
      try { openedIdentity = fileIdentityFromStat(await fh.stat({ bigint: true })) } catch { openedIdentity = null }
      if (!openedIdentity || (task._partIdentity && !sameFileIdentity(openedIdentity, task._partIdentity))) {
        try { await fh.close() } catch { /* ignore */ }
        fh = null
        throw new StewardError('STEWARD_PART_REPLACED', '临时文件在打开期间被替换，已停止写入并保留当前文件', { retryable: true, action: '继续任务会重新建立属于本任务的分片文件' })
      }
      task._partIdentity = openedIdentity
      if (!task._partIdentity) throw new StewardError('STEWARD_PART_MISSING', '无法确认分片临时文件的所有权', { retryable: true, action: '检查目标文件夹后重试' })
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
        if (!this._owns(task, generation)) throw new InterruptedError(task.status)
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
    seg._hedgeFatalError = null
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
        // Each attempt owns a durable exit promise from the instant it starts.
        // Even if the original already failed and its finally ran BEFORE this
        // commit, this promise is already resolved; we never wait for an event
        // that has already fired.
        const attempt = seg._activeAttempt
        if (attempt) {
          const active = attempt.response
          if (active && !active.destroyed) {
            try { active.destroy(new StewardError('STEWARD_HEDGE_WON', '尾段对冲已抢先完成，原连接让出分片', { retryable: false })) } catch { /* ignore */ }
          }
          await attempt.exitPromise
        }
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
          seg._hedgeFatalError = new StewardError('STEWARD_HEDGE_FAILED', '尾段对冲请求失败：' + String(error && error.message ? error.message : error), { retryable: true, action: '将由分片恢复流程重新请求缺失部分' })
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
    this._assertSafeLocalPath(task.folder)
    if (task._finalPath) this._assertSafeLocalPath(task._finalPath)
    this._assertSafeLocalPath(partPath)
    task.size = total
    const currentPartIdentity = lstatFileIdentitySync(partPath)
    let existingUsable = Array.isArray(task._segments) && task._segments.length > 0
      && sameFileIdentity(currentPartIdentity, task._partIdentity)
    if (existingUsable) {
      try {
        // Keep inode identity lossless: Windows file IDs can exceed 2^53, so a
        // regular-number stat would round the inode and reject our own part.
        const st = await fsp.stat(partPath, { bigint: true })
        existingUsable = st.isFile() && st.size === BigInt(total) && sameFileIdentity(fileIdentityFromStat(st), task._partIdentity)
      } catch { existingUsable = false }
    }
    // A different inode at our path is never ours to truncate. Only a path
    // whose receipt still matches may be reused as this task's active part.
    if (!existingUsable && currentPartIdentity && task._partIdentity && !sameFileIdentity(currentPartIdentity, task._partIdentity)) this._rotatePartPath(task)
    let activePartPath = task._partPath
    if (!existingUsable) {
      const staleOwned = lstatFileIdentitySync(activePartPath)
      if (staleOwned) {
        if (sameFileIdentity(staleOwned, task._partIdentity)) { this._deleteOwnedSync(activePartPath, task._partIdentity); task._partIdentity = null }
        else { this._rotatePartPath(task); activePartPath = task._partPath }
      }
      // Fresh multi-connection downloads preallocate the whole part. Refuse
      // before creating/truncating it when the disk cannot hold it.
      await this._checkDiskSpace(task, total)
      const count = Math.max(1, Math.min(task._connections, Math.ceil(total / this.minSegmentSize)))
      const segSize = Math.ceil(total / count)
      const segments = []
      const parallelCount = task._parallelSources && task._expectedSha256 && Array.isArray(task._userAlternates) && task._userAlternates.length > 0 ? 1 + task._userAlternates.length : 1
      if (parallelCount > 1) task._diagnostics.parallelSources = parallelCount
      for (let start = 0, i = 0; start < total; start += segSize, i++) segments.push({ index: i, start, end: Math.min(total - 1, start + segSize - 1), received: 0, done: false, sourceIndex: i % parallelCount })
      task._segments = segments
      task.received = 0
      this._assertSafeLocalPath(activePartPath)
      try {
        const fh0 = await fsp.open(activePartPath, 'wx'); await fh0.close()
        await fsp.truncate(activePartPath, total)
        task._partIdentity = await lstatFileIdentity(activePartPath)
        if (!task._partIdentity) throw new Error('ownership receipt unavailable')
      } catch (error) {
        throw this._writeError(error)
      }
    } else {
      // Already preallocated: its blocks belong to this part, so only the
      // free-space floor applies (never size - received again).
      await this._checkDiskSpace(task, 0)
      task.received = task._segments.reduce((sum, seg) => sum + Math.max(0, Number(seg.received) || 0), 0)
    }
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    task.status = 'downloading'
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false
    task._verified = false
    task._diagnostics.stage = 'multi'
    task._diagnostics.lastTransportMode = 'multi_connection'
    task._diagnostics.attemptPeakConnections = 0
    task._diagnostics.sourceHost = task._responseMeta ? task._responseMeta.sourceHost : new URL(task.url).hostname
    task._diagnostics.sourceAuthority = task._responseMeta ? task._responseMeta.sourceAuthority : new URL(task.url).host
    task._diagnostics.lastProgressAt = Date.now()
    task._speedAt = 0; task._speedBytes = task.received
    task._parallelAbort = false
    this._emit(task, true)
    let fh
    if (!task._partIdentity) task._partIdentity = await lstatFileIdentity(activePartPath)
    try { fh = await fsp.open(activePartPath, 'r+') } catch (error) {
      if (error && error.code === 'ENOENT') { task._segments = null; throw new StewardError('STEWARD_PART_MISSING', '分片临时文件已不存在，需要重新下载', { action: '继续任务以重新取回完整文件' }) }
      throw this._writeError(error)
    }
    let openedIdentity = null
    try { openedIdentity = fileIdentityFromStat(await fh.stat({ bigint: true })) } catch { openedIdentity = null }
    if (!openedIdentity || !sameFileIdentity(openedIdentity, task._partIdentity)) {
      try { await fh.close() } catch { /* ignore */ }
      task._segments = null
      throw new StewardError('STEWARD_PART_REPLACED', '临时文件在打开期间被替换，已停止写入并保留当前文件', { retryable: true, action: '继续任务会重新建立属于本任务的分片文件' })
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
      task._diagnostics.attemptPeakConnections = Math.max(task._diagnostics.attemptPeakConnections || 0, activeWorkers)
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
    if (pending.length > 0 && task._autoSpeedUp !== false && !(task._speedLimit > 0) && task._routeInstability !== true) {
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
      this._resetOwnedPartSync(task, task._partPath)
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
    let resolveAttemptExit
    const exitPromise = new Promise((resolve) => { resolveAttemptExit = resolve })
    const attempt = { response: null, exited: false, exitPromise, finish: () => { if (!attempt.exited) { attempt.exited = true; resolveAttemptExit() } } }
    seg._activeAttempt = attempt
    let res
    try {
      ({ res } = await this._requestWithRedirects(task, altUrl || this._candidateUrl(task), headers, this.maxRedirects, generation))
    } catch (error) {
      attempt.finish()
      if (seg._activeAttempt === attempt) seg._activeAttempt = null
      throw error
    }
    attempt.response = res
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
      const validatorChanged = !altUrl && resumeValidatorChanged(task, res.headers)
      if (validatorChanged) throw new StewardError('STEWARD_SIZE_CHANGED', '下载期间远端文件版本已变化，停止拼接并重新下载一致版本', { action: '自动从头下载最新版本' })
      if (!altUrl && !task._etag && !task._lastModified) {
        task._etag = remoteEtag
        task._lastModified = remoteLastModified
      }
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
      attempt.finish()
      if (seg._activeAttempt === attempt) seg._activeAttempt = null
    }
  }

  async _verifyAndFinalizePart(task, generation = task._generation) {
    if (!this._owns(task, generation)) throw new InterruptedError(task.status)
    this._assertSafeLocalPath(task.folder)
    this._assertSafeLocalPath(task._partPath)
    this._assertSafeLocalPath(task._finalPath)
    // A previous attempt may have linked the verified file and then failed to
    // persist the final receipt. Finish that same commit; never re-download or
    // mistake our own already-published file for a conflicting user file.
    if (task._finalMaterialized === true && sameFileIdentity(lstatFileIdentitySync(task._finalPath), task._publishedIdentity)) {
      if (this._deleteOwnedSync(task._partPath, task._partIdentity)) task._partIdentity = null
      task._publishState = Object.assign({}, task._publishState || { phase: 'linked', partPath: task._partPath, finalPath: task._finalPath, sourceIdentity: task._partIdentity, publishedIdentity: task._publishedIdentity }, { phase: 'committed', committedAt: new Date().toISOString() })
      this._flushStateSync()
      if (task._completionProof) task._completionProof.finalIdentity = task._publishedIdentity
      return
    }
    const lst = await fsp.lstat(task._partPath).catch(() => null)
    if (lst && (lst.isSymbolicLink() || !lst.isFile())) throw this._pathSafetyError(task._partPath)
    const st = lst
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
      const removed = this._deleteOwnedSync(task._partPath, task._partIdentity)
      if (!removed && lstatFileIdentitySync(task._partPath)) {
        // Never delete a replacement that appeared at our temporary path.
        this._rotatePartPath(task)
      } else task._partIdentity = null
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
    const partIdentity = await lstatFileIdentity(task._partPath)
    if (!partIdentity || (task._partIdentity && !sameFileIdentity(partIdentity, task._partIdentity))) {
      throw new StewardError('STEWARD_PART_REPLACED', '临时文件在校验期间被替换，已保留当前文件并拒绝发布', { retryable: true, action: '继续任务会从可信分片重新取得文件' })
    }
    // From this point publication is a short, non-revocable commit. Pause,
    // cancel and dispose may only record their wish; they never revoke the
    // ownership generation halfway through linking the verified bytes.
    task._finalizing = true
    task._partIdentity = partIdentity
    let commitCommitted = false
    try {
    const canCommit = () => this.tasks.get(task.id) === task && task._generation === generation
    task._publishState = { phase: 'prepared', partPath: task._partPath, finalPath: task._finalPath, sourceIdentity: partIdentity, publishedIdentity: null, startedAt: new Date().toISOString(), committedAt: null }
    // Do not let a previously scheduled asynchronous state write overlap the
    // durable pre-publish checkpoint (on Windows the two renames can collide).
    if (this._saving) { try { await this._saving } catch { /* checkpoint below reports persistence health */ } }
    this._flushStateSync()
    if (this.stateFile && (this._dirty || this._persistFailures > 0)) throw new StewardError('STEWARD_STATE_PUBLISH_FAILED', '发布前无法持久化所有权凭据，未改动最终文件', { retryable: true, action: '检查状态目录写入权限后重试' })
    const publishError = (error, phase) => new StewardError('STEWARD_FINALIZE_FAILED', '发布最终文件失败（' + phase + '）：' + String(error && error.message ? error.message : error), { retryable: true, action: '已保留临时文件和原文件，可继续重试；若持续失败请检查目标权限、占用与路径安全' })
    let backupPath = null
    let backupIdentity = null
    let oldMoved = false
    let newPublished = false
    let publishedIdentity = null
    // exFAT/FAT and some SMB volumes cannot create hard links. An exclusive
    // create plus a private write handle is the fallback: it never replaces a
    // name that appeared later, and a replaced path cannot redirect our write.
    const linkFallbackCodes = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL'])
    const identityOf = (st) => ({ dev: String(st.dev), ino: String(st.ino) })
    const sameIdentity = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino
    const lstatIdentity = async (file) => {
      const st = await fsp.lstat(file, { bigint: true })
      return st.isFile() && !st.isSymbolicLink() ? identityOf(st) : null
    }
    const copyIntoHandle = async (source, target) => {
      const src = await fsp.open(source, 'r')
      try {
        const buf = Buffer.allocUnsafe(1024 * 1024)
        let pos = 0
        for (;;) {
          const { bytesRead } = await src.read(buf, 0, buf.length, pos)
          if (!bytesRead) break
          let written = 0
          while (written < bytesRead) {
            const result = await target.write(buf, written, bytesRead - written, pos + written)
            if (!result || !result.bytesWritten) throw new Error('写入回退发布文件失败')
            written += result.bytesWritten
          }
          pos += bytesRead
        }
      } finally { await src.close() }
    }
    const copyExclusive = async (source, destination) => {
      let target = null
      let identity = null
      try {
        target = await fsp.open(destination, 'wx')
        identity = identityOf(await target.stat({ bigint: true }))
        await copyIntoHandle(source, target)
        await target.sync()
        await target.close()
        target = null
        return identity
      } catch (error) {
        if (target) { try { await target.close() } catch { /* ignore */ } }
        if (identity) {
          try { if (sameIdentity(identity, await lstatIdentity(destination))) await fsp.unlink(destination) } catch { /* leave an unverifiable path untouched */ }
        }
        throw error
      }
    }
    const conflictAppeared = () => new StewardError('STEWARD_CONFLICT_APPEARED', '发布前目标位置出现了另一个文件，已保留该文件和下载完成的临时文件' + (oldMoved && backupPath ? '；原文件备份保留在 ' + backupPath : '') + '；请改名或移除目标文件后重试', {
      retryable: false,
      action: '检查目标目录中的同名文件；本任务不会覆盖或删除它，可移除任务释放临时文件后重新提交' + (oldMoved && backupPath ? '；确认新文件后再手动处理原文件备份' : ''),
    })
    // Restore without ever clobbering a file that appeared at the target while
    // the backup was out of place. The backup is unlinked only after the
    // no-replace hard link succeeded.
    const restoreBackupNoClobber = async () => {
      this._assertSafeLocalPath(backupPath)
      this._assertSafeLocalPath(task._finalPath)
      try { await fsp.link(backupPath, task._finalPath) } catch (error) {
        let occupied = false
        try { await fsp.lstat(task._finalPath); occupied = true } catch (e) { if (e.code !== 'ENOENT') throw error }
        if (occupied) throw Object.assign(new Error('恢复旧文件时目标位置已被占用：' + String(error && error.message ? error.message : error)), { code: 'EEXIST' })
        if (!linkFallbackCodes.has(error && error.code)) throw error
        await copyExclusive(backupPath, task._finalPath)
      }
      oldMoved = false
      try { await fsp.unlink(backupPath) } catch { /* the restored final is already safe; backup is just a second link */ }
    }
    try {
      let existingFinal = null
      try { existingFinal = await fsp.lstat(task._finalPath) } catch (error) { if (error.code !== 'ENOENT') throw publishError(error, '检查目标') }
      if (existingFinal && (existingFinal.isSymbolicLink() || !existingFinal.isFile())) throw this._pathSafetyError(task._finalPath)
      // Only an explicit overwrite may replace a file that existed before the
      // download. For keepBoth/skip the path was reserved while it was free;
      // a file created there afterwards belongs to the user, not to this task.
      // Never move or delete it as a backup.
      if (existingFinal && task._conflict !== 'overwrite') throw conflictAppeared()
      if (existingFinal) {
        backupPath = task._finalPath + '.steward.bak-' + process.pid + '-' + randomBytes(8).toString('hex')
        this._assertSafeLocalPath(task._finalPath)
        this._assertSafeLocalPath(backupPath)
        try { await fsp.rename(task._finalPath, backupPath) } catch (error) { backupPath = null; throw publishError(error, '备份旧文件') }
        oldMoved = true
        backupIdentity = await lstatFileIdentity(backupPath)
        task._publishState = Object.assign({}, task._publishState, { phase: 'backup', backupPath, backupIdentity })
        this._flushStateSync()
        if (this.stateFile && (this._dirty || this._persistFailures > 0)) {
          try { await restoreBackupNoClobber() } catch (restoreError) { throw publishError(restoreError, '记录备份凭据失败且旧文件恢复失败（备份保留于 ' + backupPath + '）') }
          throw publishError(new Error('旧文件备份凭据无法落盘'), '备份旧文件')
        }
      }
      if (!canCommit()) {
        if (oldMoved) { await fsp.rename(backupPath, task._finalPath); oldMoved = false }
        throw new InterruptedError(task.status)
      }
      this._assertSafeLocalPath(task._partPath)
      this._assertSafeLocalPath(task._finalPath)
      // Hard-link publication is the no-replace primitive: unlike rename it
      // fails EEXIST atomically if another process created the target after our
      // lstat. The verified bytes are already complete before the name becomes
      // visible, and the temporary name is removed only after publication.
      let sourceIdentity = null
      try {
        sourceIdentity = await lstatIdentity(task._partPath)
        await fsp.link(task._partPath, task._finalPath)
        publishedIdentity = sourceIdentity
        newPublished = true
      } catch (error) {
        let occupied = false
        try { await fsp.lstat(task._finalPath); occupied = true } catch (e) { if (e.code !== 'ENOENT') throw error }
        if (occupied || error && error.code === 'EEXIST') {
          // The competing file owns this name. Never unlink it or move our
          // backup over it; the actionable error points to the backup.
          throw conflictAppeared()
        }
        if (!linkFallbackCodes.has(error && error.code)) {
          if (oldMoved) {
            try { await restoreBackupNoClobber() } catch (restoreError) { throw publishError(restoreError, '新文件写入失败且旧文件恢复失败（备份保留于 ' + backupPath + '）') }
          }
          throw publishError(error, '创建最终文件')
        }
        try {
          publishedIdentity = await copyExclusive(task._partPath, task._finalPath)
          newPublished = true
        } catch (fallbackError) {
          let nowOccupied = false
          try { await fsp.lstat(task._finalPath); nowOccupied = true } catch (e) { if (e.code !== 'ENOENT') nowOccupied = false }
          if (nowOccupied || fallbackError && fallbackError.code === 'EEXIST') throw conflictAppeared()
          if (oldMoved) {
            try { await restoreBackupNoClobber() } catch (restoreError) { throw publishError(restoreError, '新文件写入失败且旧文件恢复失败（备份保留于 ' + backupPath + '）') }
          }
          throw publishError(fallbackError, '创建最终文件（复制回退）')
        }
      }
      // The path may have been replaced immediately after link/create. Only
      // treat it as our final when it still names the published inode.
      let currentIdentity = null
      try { currentIdentity = await lstatIdentity(task._finalPath) } catch { /* verified below */ }
      if (!sameIdentity(currentIdentity, publishedIdentity)) {
        newPublished = false // do not unlink a path that no longer belongs to us
        if (oldMoved) {
          try { if (currentIdentity) throw Object.assign(new Error('目标位置已被占用'), { code: 'EEXIST' }); await restoreBackupNoClobber() } catch (restoreError) { throw publishError(restoreError, '发布后目标被替换且旧文件恢复失败（备份保留于 ' + backupPath + '）') }
        }
        throw conflictAppeared()
      }
      task._publishedIdentity = normalizeFileIdentity(publishedIdentity)
      task._finalMaterialized = true
      task._publishState = Object.assign({}, task._publishState, { phase: 'linked', publishedIdentity: task._publishedIdentity })
      this._flushStateSync()
      if (this.stateFile && (this._dirty || this._persistFailures > 0)) throw publishError(new Error('发布凭据无法落盘'), '记录新文件')
      if (!canCommit()) {
        // Ownership was revoked while the link was in flight. Removing our final
        // name leaves the verified bytes at part; restore the old name without
        // replacing any file that may have appeared during the rollback.
        try {
          const now = await lstatIdentity(task._finalPath).catch(() => null)
          if (!sameIdentity(now, publishedIdentity)) throw new Error('最终文件已被其他进程替换；为避免误删，未撤回该路径')
          await fsp.unlink(task._finalPath)
        } catch (error) { throw publishError(error, '撤回新文件') }
        newPublished = false
        task._finalMaterialized = false
        task._publishedIdentity = null
        if (oldMoved) {
          try { await restoreBackupNoClobber() } catch (error) { throw publishError(error, '恢复旧文件（备份保留于 ' + backupPath + '）') }
        }
        throw new InterruptedError(task.status)
      }
      const removedPart = this._deleteOwnedSync(task._partPath, partIdentity)
      if (!removedPart && lstatFileIdentitySync(task._partPath)) {
        task._diagnostics.finalPartCleanupFailed = true
        task._diagnostics.finalPartCleanupError = '临时文件身份已变化，为避免误删保留该路径'
      } else task._partIdentity = null
      task._publishState = Object.assign({}, task._publishState, { phase: 'committed', committedAt: new Date().toISOString() })
      commitCommitted = true
      this._flushStateSync()
      if (task._completionProof) task._completionProof.finalIdentity = task._publishedIdentity
    } catch (error) {
      if (error && error.code === 'STEWARD_FINALIZE_FAILED') throw error
      throw error
    }
    if (oldMoved && backupPath) {
      // The backup is our old file only while its inode still matches.
      if (this._deleteOwnedSync(backupPath, backupIdentity)) oldMoved = false
    }
    if (task._preserveLastModified && task._lastModified) {
      const mtime = new Date(task._lastModified)
      if (!Number.isNaN(mtime.getTime())) { try { await fsp.utimes(task._finalPath, new Date(), mtime) } catch { /* mtime is best-effort */ } }
    }
    } finally {
      task._finalizing = false
      if (!task._finalMaterialized) {
        // A failed pre-commit attempt may retry finalization. Do not leave a
        // misleading "committed" receipt; the part and its identity remain.
        task._publishedIdentity = null
        task._publishState = null
      }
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
    // Publication is a short atomic commit. Never revoke its ownership or
    // report "paused" while the verified final file is being linked.
    if (task._finalizing) return this.snapshot(task)
    task._generation = (task._generation || 0) + 1
    if (task.status === 'queued') {
      task.status = 'paused'
      task._resumeOnReload = false
      this.queue = this.queue.filter((t) => t !== task)
      task._diagnostics.stage = 'paused'
      this._wakeRetryWait(task)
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
    const networkRetry = task.errorCode === 'STEWARD_NETWORK_UNAVAILABLE' || Boolean(task._diagnostics && (task._diagnostics.networkRecoveryExhausted === true || task._diagnostics.stage === 'waiting_network'))
    if (!(task.status === 'paused' || task.status === 'waiting_network' || task.status === 'failed')) throw new Error('任务当前状态不能继续：' + task.status)
    const manualRetry = task.status === 'failed'
    if (manualRetry) {
      // A manual retry is a new route round, including for a failed task that
      // has no bytes left. Reset transient circuit breakers and re-probe auto
      // routes, but keep validator-bound lanes that still have real progress.
      let preferred = ''
      const activeLive = hasPart && ((Number(task.received) || 0) > 0 || (Array.isArray(task._segments) && task._segments.some((s) => Number(s.received) > 0)))
      if (activeLive) {
        // The current route still owns bytes on disk: probe it directly. Do not
        // yank the task toward a larger but older parked lane on another route.
        preferred = this._candidateUrl(task)
      } else {
        const parkedBest = (task._parkedLanes || []).slice().sort((a, b) => (Number(b.received) || 0) - (Number(a.received) || 0))[0]
        if (parkedBest && Number(parkedBest.received) > 0) {
          const previousPartPath = task._partPath
          const previousPartIdentity = task._partIdentity || (previousPartPath ? lstatFileIdentitySync(previousPartPath) : null)
          if (this._activateParkedLane(task, parkedBest.routeUrl)) {
            if (hasPart && previousPartPath && path.resolve(previousPartPath) !== path.resolve(parkedBest.partPath)) {
              this._deleteOwnedSync(previousPartPath, previousPartIdentity)
            }
            preferred = parkedBest.routeUrl
          }
        }
      }
      const liveProgress = Boolean(preferred) && (
        (Number(task.received) || 0) > 0 ||
        (Array.isArray(task._segments) && task._segments.some((s) => Number(s.received) > 0))
      )
      const autoRoutes = task._routeCandidates && task._routeCandidates.length > 1 && this.githubAutoSelect !== false
      if (autoRoutes) {
        if (liveProgress) {
          // Manual continue with resumable bytes: stay on the lane we already
          // have progress for and let the resume probe decide whether it is
          // still valid. Do not re-sample every route and abandon that progress
          // just because another mirror looks faster right now.
          const fallback = (task._routeCandidates || []).filter((u) => u !== preferred)
          for (const extra of task._userAlternates || []) if (extra !== preferred && !fallback.includes(extra)) fallback.push(extra)
          if (task.url !== preferred && !fallback.includes(task.url)) fallback.push(task.url)
          task._primaryRouteUrl = preferred === task.url ? '' : preferred
          task._alternates = fallback
          task._candidateIndex = 0
          task._routeSelectionDone = true
          task._routeSelectionSkippedForResume = true
          delete task._retryPreferredRouteUrl
        } else {
          // No usable bytes left: a normal fresh route selection is safe.
          delete task._retryPreferredRouteUrl
          task._routeSelectionDone = false
          task._candidateIndex = 0
          task._primaryRouteUrl = ''
          task._alternates = []
          task._routeSelectionSkippedForResume = false
        }
      }
      task._sourceHealth = {}
      task._routeRecovery = null
      task._routeInstability = false
      task._githubMetadataChecked = false
      task._resolveError = ''
      task._providerMetadataChecked = false
      task._providerIntegrityError = ''
      if (task._routeBaseConnections) { task._connections = Math.min(task._connections, task._routeBaseConnections); delete task._routeBaseConnections }
      const diagnostics = task._diagnostics || (task._diagnostics = {})
      diagnostics.routeReport = null
      diagnostics.crossSourceRestart = null
      diagnostics.resumeResetReason = null
      diagnostics.resumeResetPreservedBytes = 0
      diagnostics.resumeResetPreservedLaneCount = Array.isArray(task._parkedLanes) ? task._parkedLanes.length : 0
      diagnostics.routeRound = (Number(diagnostics.routeRound) || 0) + 1
      diagnostics.lastManualRetryAt = Date.now()
      diagnostics.lastRouteRetryReason = ''
      diagnostics.speedUpStoppedReason = ''
      diagnostics.accelerationState = 'observing'
      diagnostics.lastRetryReason = 'manual_retry'
    }
    if (task.status === 'waiting_network' || networkRetry) {
      const diagnostics = task._diagnostics || (task._diagnostics = {})
      diagnostics.networkRecoveryExhausted = false
      diagnostics.networkRecoveries = 0
      diagnostics.networkWindowStartedAt = 0
      diagnostics.lastNetworkRecoveryAt = 0
      diagnostics.nextRetryAt = null
    }
    task._generation = (task._generation || 0) + 1
    task.error = null; task.errorCode = null; task.errorAction = ''; task.retryable = false; task.finishedAt = null; task.status = 'queued'
    task._resumeOnReload = true
    task._diagnostics.stage = 'queued'
    task._retryAt = 0
    task._diagnostics.nextRetryAt = null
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
    if (task._finalizing) {
      // Let the commit reach a consistent completed state, then cancel that
      // completed result: the removal still requires its ownership receipt.
      task._cancelAfterPublish = true
      const running = task._runPromise
      if (running) { try { await running } catch { /* state inspected below */ } }
      if (task.status === 'completed') {
        task._generation = (task._generation || 0) + 1
        task.status = 'cancelled'; task.finishedAt = new Date().toISOString(); task.speed = 0; task.eta = null
        task._resumeOnReload = false
        task._diagnostics.stage = 'cancelled'
        await this._cleanupCancelled(task, { deleteFinal: true })
        this._emit(task, true); this._notifyWaiters()
        return this.snapshot(task)
      }
    }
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
    await this._cleanupCancelled(task, { deleteFinal: true })
    this._emit(task, true)
    return this.snapshot(task)
  }

  _isAutoCleanStaleOrigin(task) {
    if (!task) return false
    const origin = normalizeTaskOrigin(task._origin)
    return AUTO_CLEAN_STALE_ORIGINS.has(origin.kind)
  }

  _completedFileIsGone(task) {
    const filePath = task && (task._finalPath || task.filePath)
    if (!filePath) return false
    try {
      fs.lstatSync(filePath)
      return false
    } catch (error) {
      return Boolean(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
    }
  }

  _autoCleanHasWork() {
    for (const task of this.tasks.values()) {
      if (task.status !== 'completed') continue
      if (task._cleanedAt || task._cleanedBy) continue
      if (this._isAutoCleanStaleOrigin(task)) return true
    }
    return false
  }

  _armAutoCleanMonitor() {
    if (this.disposed || !this.autoCleanIntervalMs) return
    if (!this._autoCleanHasWork()) {
      if (this._autoCleanTimer) { clearInterval(this._autoCleanTimer); this._autoCleanTimer = null }
      return
    }
    if (this._autoCleanTimer) return
    this._autoCleanTimer = setInterval(() => {
      if (this._autoCleanRunning || this.disposed) return
      this._autoCleanRunning = true
      this.pruneMovedCompletedTasks()
        .catch(() => {})
        .finally(() => { this._autoCleanRunning = false })
    }, this.autoCleanIntervalMs)
    if (typeof this._autoCleanTimer.unref === 'function') this._autoCleanTimer.unref()
  }

  // A DSH conversation download that has been moved away no longer needs a
  // task-centre record in the original download folder. Only remove the stale
  // record; never touch the relocated file or records already cleaned to the
  // Recycle Bin (their "已清理" badge must stay visible).
  async pruneMovedCompletedTasks() {
    if (this.disposed) return { removed: 0, ids: [] }
    const targets = []
    for (const task of Array.from(this.tasks.values())) {
      if (task.status !== 'completed') continue
      if (task._cleanedAt || task._cleanedBy) continue
      if (!this._isAutoCleanStaleOrigin(task)) continue
      if (!this._completedFileIsGone(task)) continue
      targets.push(task.id)
    }
    const ids = []
    for (const id of targets) {
      const task = this.tasks.get(id)
      if (!task || task.status !== 'completed') continue
      try {
        await this.remove(id)
        ids.push(id)
      } catch { /* keep the record if removal could not be persisted */ }
    }
    this._armAutoCleanMonitor()
    return { removed: ids.length, ids }
  }

  // Called after a takeover has consumed its bytes (for example the DSH plugin
  // manager finished extracting/installing a tarball). Deletes only Steward-
  // owned completed files for the requested origin kinds and removes their
  // records. If the file is locked or was replaced by someone else, keep the
  // task visible so the leftover is not silently orphaned.
  async cleanupConsumedDownloads(options = {}) {
    if (this.disposed) return { removed: 0, deletedFiles: 0, ids: [], skipped: [] }
    const kinds = new Set(
      (Array.isArray(options.originKinds) ? options.originKinds : [options.originKind])
        .map((kind) => typeof kind === 'string' ? kind.trim() : '')
        .filter(Boolean)
    )
    if (kinds.size === 0) return { removed: 0, deletedFiles: 0, ids: [], skipped: [] }
    const ids = []
    const skipped = []
    let deletedFiles = 0
    for (const task of Array.from(this.tasks.values())) {
      if (task.status !== 'completed') continue
      if (task._cleanedAt || task._cleanedBy) continue
      if (!kinds.has(normalizeTaskOrigin(task._origin).kind)) continue
      const filePath = task._finalPath || task.filePath
      if (filePath && fs.existsSync(filePath)) {
        const expected = normalizeFileIdentity(task._publishedIdentity)
        const actual = lstatFileIdentitySync(filePath)
        if (!expected || !sameFileIdentity(actual, expected)) {
          skipped.push({ id: task.id, reason: 'identity' })
          continue
        }
        try {
          await fsp.unlink(filePath)
        } catch {
          skipped.push({ id: task.id, reason: 'locked' })
          continue
        }
        if (fs.existsSync(filePath)) {
          skipped.push({ id: task.id, reason: 'locked' })
          continue
        }
        deletedFiles += 1
      }
      await this._cleanupCancelled(task)
      this._forgetTask(task)
      ids.push(task.id)
      this._schedulePersist(true)
    }
    if (ids.length) await this.flushState().catch(() => {})
    this._armAutoCleanMonitor()
    return { removed: ids.length, deletedFiles, ids, skipped }
  }

  async _cleanupCancelled(task, options = {}) {
    if (task._partPath) this._deleteOwnedSync(task._partPath, task._partIdentity)
    for (const lane of task._parkedLanes || []) this._deleteLaneFile(lane)
    task._partIdentity = null
    task._parkedLanes = []
    if (options.deleteFinal === true && task._finalMaterialized === true && task._finalPath) {
      this._deleteOwnedSync(task._finalPath, task._publishedIdentity)
    }
    task._finalMaterialized = false
    task._publishedIdentity = null
    if (task._publishState && task._publishState.phase !== 'committed') task._publishState = null
    if (task._finalPath) this.reserved.delete(this._pathKey(task._finalPath))
    task._segments = null
    task._etag = null
    task._lastModified = null
  }

  async remove(id, options = {}) {
    const task = this.tasks.get(id)
    if (!task) throw new Error('任务不存在：' + id)
    const partExisted = Boolean(task._partPath) && fs.existsSync(task._partPath)
    const parkedExisted = (task._parkedLanes || []).filter((lane) => lane.partPath && fs.existsSync(lane.partPath)).map((lane) => lane.partPath)
    const completedIdentity = normalizeFileIdentity(task._publishedIdentity)
    let fileDeleted = false
    if (!TERMINAL.has(task.status)) {
      await this.cancel(id)
      await this._cleanupCancelled(task)
    } else if (TERMINAL.has(task.status)) {
      await this._cleanupCancelled(task)
    }
    if (options.deleteFile === true) {
      // Deleting a completed download is the normal way to reclaim space. It
      // is allowed only for a task that actually published a file and only
      // while the path still names that exact inode (never a replacement).
      const id = completedIdentity
      const actual = lstatFileIdentitySync(task._finalPath)
      if (id && sameFileIdentity(actual, id)) {
        try { await fsp.unlink(task._finalPath); fileDeleted = !fs.existsSync(task._finalPath) } catch { /* report truthful state below */ }
      }
    }
    this._forgetTask(task)
    this._schedulePersist(true)
    await this.flushState().catch(() => {})
    return { ok: true, id, fileDeleted, partialDeleted: partExisted && !fs.existsSync(task._partPath || '') && parkedExisted.every((file) => !fs.existsSync(file)) }
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise
    if (this.disposed) return Promise.resolve()
    this.disposed = true
    if (this._networkTimer) { clearInterval(this._networkTimer); this._networkTimer = null }
    if (this._autoCleanTimer) { clearInterval(this._autoCleanTimer); this._autoCleanTimer = null }
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null }
    // Withdraw any async state publication that has not entered the kernel
    // yet, so a gated stale rename cannot land in the successor's state file.
    this._retirePendingStateTemps()
    const activeRuns = []
    for (const task of this.tasks.values()) {
      if (task._runPromise) activeRuns.push(task._runPromise)
      if (task.status === 'queued') {
        task.status = 'paused'
        task._resumeOnReload = true
        task._diagnostics.stage = 'paused'
        this._wakeRetryWait(task)
        this.queue = this.queue.filter((t) => t !== task)
      }
      else if (!task._finalizing && (task.status === 'connecting' || task.status === 'downloading' || task.status === 'waiting_network')) {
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
    // Keep the state lock until every old run loop and its in-flight file
    // handles have actually settled. Releasing it here synchronously would
    // let a successor reopen the same .steward.part while the old generation
    // still has a write (and a Range prefix) in flight.
    this._disposePromise = (async () => {
      let flushError = null
      try {
        if (activeRuns.length > 0) await Promise.allSettled(activeRuns)
        try { this._flushStateSync() } catch (error) { flushError = error }
        try { this._flushHostProfilesSync() } catch (error) { if (!flushError) flushError = error }
      } finally {
        this._releaseStateLock()
        this.events.dispose()
      }
      if (flushError) throw flushError
    })()
    return this._disposePromise
  }
}
