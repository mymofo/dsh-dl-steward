/**
 * Append-only, rotating local audit events. Stored fields are produced ONLY from
 * an explicit per-event allowlist with scalar validation; URLs, headers,
 * credentials, nested arbitrary objects and full local paths are never copied.
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_DEFAULT = 2 * 1024 * 1024
const KEEP_DEFAULT = 3
const ACTIVE = new Set(['queued', 'connecting', 'downloading', 'verifying'])

function safeText(value, max) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted-url]')
    .trim()
    .slice(0, max)
}

function safeToken(value, max = 64) {
  const text = safeText(value, max)
  return /^[A-Za-z0-9_.:@-]+$/.test(text) ? text.slice(0, max) : ''
}

function safeHost(value) {
  const text = safeText(value, 255)
  // Authority/host only: no scheme, credentials, path, query or fragment.
  return /^[A-Za-z0-9._:\[\]-]+$/.test(text) ? text : ''
}

function safeHex(value, length) {
  return typeof value === 'string' && new RegExp('^[0-9a-fA-F]{' + length + '}$').test(value) ? value : null
}

function safeInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback
}

function safeBool(value) {
  return value === true
}

function safeOrigin(origin) {
  const o = origin && typeof origin === 'object' ? origin : {}
  return { kind: safeToken(o.kind, 32) || 'unknown', label: safeText(o.label ?? o.plugin ?? o.name ?? '', 120) }
}

function safeIntegrity(proof) {
  const i = proof && typeof proof === 'object' ? proof : null
  if (!i) return null
  const algorithm = safeToken(i.algorithm, 16).toLowerCase()
  return {
    algorithm: ['sha256', 'sha384', 'sha512'].includes(algorithm) ? algorithm : '',
    source: safeText(i.source, 40),
    verified: safeBool(i.verified),
  }
}

function safeTask(task, extra = {}) {
  const d = task.diagnostics && typeof task.diagnostics === 'object' ? task.diagnostics : {}
  const rawName = String(task.fileName || '').split(/[\\/]/).pop()
  return Object.assign({
    taskId: safeToken(task.id, 96),
    fileName: safeText(rawName, 240),
    status: safeToken(task.status, 40),
    origin: safeOrigin(task.origin),
    size: safeInt(task.size, null),
    received: safeInt(task.received, 0),
    integrity: safeIntegrity(task.completionProof && task.completionProof.integrity),
    sha256: safeHex(task.sha256, 64),
    verified: safeBool(task.verified),
    routeHost: safeHost(d.sourceAuthority ?? d.sourceHost ?? d.routeHost),
    acceleration: safeToken(d.accelerationState, 32),
    errorCode: task.errorCode == null ? null : (safeToken(task.errorCode, 64) || null),
  }, extra)
}

/** Validate the flat task record shape that is passed into record(). */
function sanitizeFlatTask(src) {
  return {
    taskId: safeToken(src.taskId, 96),
    fileName: safeText(String(src.fileName || '').split(/[\\/]/).pop(), 240),
    status: safeToken(src.status, 40),
    origin: safeOrigin(src.origin),
    size: safeInt(src.size, null),
    received: safeInt(src.received, 0),
    integrity: src.integrity && typeof src.integrity === 'object' ? safeIntegrity(src.integrity) : null,
    sha256: safeHex(src.sha256, 64),
    verified: safeBool(src.verified),
    routeHost: safeHost(src.routeHost),
    acceleration: safeToken(src.acceleration, 32),
    errorCode: src.errorCode == null ? null : (safeToken(src.errorCode, 64) || null),
  }
}

function safeDoctorFields(src) {
  const out = { overall: ['ok', 'warn', 'fail'].includes(src.overall) ? src.overall : 'unknown' }
  if (typeof src.i === 'number' && Number.isFinite(src.i)) out.i = Math.trunc(src.i)
  if (Array.isArray(src.checks)) {
    out.checks = src.checks.slice(0, 100).map((c) => ({
      id: safeToken(c && c.id, 40),
      status: ['ok', 'warn', 'fail'].includes(c && c.status) ? c.status : 'unknown',
    })).filter((c) => c.id)
  }
  return out
}

function safeProbeFields(src) {
  const out = {}
  if (Array.isArray(src.candidates)) {
    out.candidates = src.candidates.slice(0, 100).map((c) => {
      const row = c && typeof c === 'object' ? c : {}
      return {
        host: safeHost(row.host), role: safeToken(row.role, 32), ok: safeBool(row.ok), status: safeInt(row.status, 0),
        rangeSupported: safeBool(row.rangeSupported), bytesPerSec: safeInt(row.bytesPerSec, 0), errorCode: row.errorCode == null ? null : (safeToken(row.errorCode, 64) || null),
      }
    })
  }
  const rec = src.recommended && typeof src.recommended === 'object' ? src.recommended : null
  out.recommended = rec ? { host: safeHost(rec.host), role: safeToken(rec.role, 32) } : null
  return out
}

function safeCleanupFields(src) {
  const out = {
    moved: safeInt(src.moved, 0),
    bytes: safeInt(src.bytes, 0),
    removedRecords: safeBool(src.removedRecords),
    failed: safeInt(src.failed, 0),
    total: safeInt(src.total, 0),
    truncated: safeBool(src.truncated),
  }
  if (Array.isArray(src.results)) {
    out.results = src.results.slice(0, 200).map((row) => {
      const r = row && typeof row === 'object' ? row : {}
      const fileName = String(r.fileName || '').split(/[\\/]/).pop()
      return {
        taskId: safeToken(r.taskId, 96),
        fileName: safeText(fileName, 240),
        ok: safeBool(r.ok),
        bytes: safeInt(r.bytes, 0),
        via: safeToken(r.via, 32),
        error: safeText(r.error, 160).replace(/(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s]+/g, '[path]'),
        quarantine: safeBool(r.quarantine),
      }
    }).filter((row) => row.taskId || row.fileName)
  }
  return out
}

/** Explicit allowlist per event type. Unknown event types store no caller fields at all. */
function sanitizeFields(type, fields) {
  const src = fields && typeof fields === 'object' ? fields : {}
  if (type === 'task.observed' || type === 'task.state') {
    const base = sanitizeFlatTask(src)
    if (type === 'task.observed') return base
    return Object.assign(base, {
      from: safeToken(src.from, 40), to: safeToken(src.to, 40), terminal: safeBool(src.terminal),
      errorCode: src.errorCode == null ? null : (safeToken(src.errorCode, 64) || null),
    })
  }
  if (type === 'diagnostic.doctor') return safeDoctorFields(src)
  if (type === 'network.probe') return safeProbeFields(src)
  if (type === 'cleanup.used') return safeCleanupFields(src)
  return {}
}

function safeType(type) {
  const text = String(type || '')
  return /^[a-z][a-z0-9_.-]{0,64}$/i.test(text) ? text : 'unknown'
}

export class AuditLedger {
  constructor(options = {}) {
    this.file = path.resolve(String(options.file || ''))
    if (!options.file) throw new Error('AuditLedger requires a file path')
    this.maxBytes = Math.max(1024, Number(options.maxBytes) || MAX_DEFAULT)
    this.keep = Math.min(10, Math.max(1, Math.floor(Number(options.keep) || KEEP_DEFAULT)))
    this._states = new Map()
    this._attached = new WeakSet()
    this._now = options.now || (() => new Date())
  }

  _rotateIfNeeded(incoming) {
    let size = 0
    try { size = fs.statSync(this.file).size } catch { size = 0 }
    if (size + incoming <= this.maxBytes) return
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`, to = `${this.file}.${i + 1}`
      try { if (fs.existsSync(from)) fs.renameSync(from, to) } catch { /* ignore */ }
    }
    try { if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`) } catch { /* ignore */ }
  }

  record(type, fields = {}) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const eventType = safeType(type)
    // Only allowlisted, sanitised fields are persisted; the caller's object is never spread.
    const event = { version: 1, ts: this._now().toISOString(), type: eventType, ...sanitizeFields(eventType, fields) }
    const line = JSON.stringify(event) + '\n'
    this._rotateIfNeeded(Buffer.byteLength(line))
    fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 })
    return event
  }

  onTask(snapshot) {
    if (!snapshot || !snapshot.id) return null
    const previous = this._states.get(snapshot.id)
    this._states.set(snapshot.id, snapshot.status)
    if (previous === snapshot.status) return null
    if (!previous) return this.record('task.observed', safeTask(snapshot))
    const terminal = !ACTIVE.has(snapshot.status)
    return this.record('task.state', safeTask(snapshot, { from: previous, to: snapshot.status, terminal, errorCode: snapshot.errorCode || null }))
  }

  /** Subscribe to a DownloadManager's public task events; return an unsubscribe function. */
  attach(manager) {
    if (!manager || typeof manager.on !== 'function' || this._attached.has(manager)) return () => {}
    this._attached.add(manager)
    if (typeof manager.list === 'function') {
      for (const snapshot of manager.list()) {
        this._states.set(snapshot.id, snapshot.status)
        this.record('task.observed', safeTask(snapshot))
      }
    }
    const listener = (snapshot) => { try { this.onTask(snapshot) } catch { /* audit is best-effort and never breaks downloads */ } }
    const off = manager.events && typeof manager.events.subscribeAll === 'function'
      ? manager.events.subscribeAll(listener)
      : (manager.on('task', listener), () => manager.off('task', listener))
    return () => { try { off() } catch { /* ignore */ } this._attached.delete(manager); this._states.clear() }
  }

  /** Read active file plus rotated history `.keep`…`.1`, parsed and ordered by timestamp. */
  _read(type, withDiagnostics = false) {
    const rows = []
    const files = []
    for (let i = this.keep; i >= 1; i--) files.push(`${this.file}.${i}`)
    files.push(this.file)
    let malformed = 0
    for (const file of files) {
      let raw = ''
      try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line)
          if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed += 1; continue }
          if (!type || row.type === type) rows.push(row)
        } catch { malformed += 1 /* tolerate a torn line */ }
      }
    }
    rows.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
    return withDiagnostics ? { rows, malformed } : rows
  }

  events(options = {}) {
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 50))
    const type = options.type ? String(options.type) : ''
    return this._read(type).slice(-limit)
  }

  summary(options = {}) {
    const type = options.type ? String(options.type) : ''
    const { rows: all, malformed } = this._read(type, true)
    const rows = all.slice(-500)
    const counts = {}
    for (const row of rows) counts[row.type] = (counts[row.type] || 0) + 1
    return {
      schema: 'dsh-dl-steward-audit/v1', file: this.file,
      total: rows.length, available: all.length, truncated: all.length > rows.length,
      malformedLines: malformed, window: 500, counts,
      events: rows.slice(-Math.max(1, Math.min(200, Number(options.limit) || 30))),
    }
  }
}

export function formatAudit(summary) {
  const windowNote = summary.truncated ? `；历史合并后共 ${summary.available} 条，统计与展示仅覆盖最近 ${summary.total} 条窗口` : ''
  const lines = [`下载管家审计账本：${summary.total} 条事件${windowNote}（${summary.file}）`]
  if (!summary.events || summary.events.length === 0) lines.push('尚无审计事件。')
  else for (const e of summary.events) {
    if (e.type === 'task.state') lines.push(`- ${e.ts} · ${e.taskId} · ${e.fileName} · ${e.from} → ${e.to}${e.errorCode ? ' · ' + e.errorCode : ''}${e.verified ? ' · 校验通过' : ''}`)
    else if (e.type === 'task.observed') lines.push(`- ${e.ts} · ${e.taskId} · ${e.fileName} · ${e.status} · ${e.origin && e.origin.kind ? e.origin.kind + '/' + e.origin.label : ''}`)
    else if (e.type === 'cleanup.used') lines.push(`- ${e.ts} · cleanup.used · 移动 ${e.moved || 0} 项 / 失败 ${e.failed || 0} 项 · 释放 ${e.bytes || 0} 字节${e.truncated ? ' · 已截断' : ''}`)
    else lines.push(`- ${e.ts} · ${e.type} · ${e.taskId || ''}`)
  }
  return lines.join('\n')
}
