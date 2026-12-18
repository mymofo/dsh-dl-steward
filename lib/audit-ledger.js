/**
 * Append-only, rotating local audit events. Never stores URLs, headers,
 * credentials or full local paths; folder is reduced to its basename marker.
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_DEFAULT = 2 * 1024 * 1024
const KEEP_DEFAULT = 3
const ACTIVE = new Set(['queued', 'connecting', 'downloading', 'verifying'])

function safeOrigin(origin) {
  const o = origin && typeof origin === 'object' ? origin : {}
  return { kind: String(o.kind || 'unknown'), label: String(o.label || o.plugin || o.name || '').slice(0, 120) }
}

function safeTask(task, extra = {}) {
  const d = task.diagnostics || {}
  return Object.assign({
    taskId: String(task.id || ''), fileName: String(task.fileName || '').slice(0, 240), status: String(task.status || ''),
    origin: safeOrigin(task.origin), size: task.size ?? null, received: task.received ?? 0,
    integrity: task.completionProof && task.completionProof.integrity ? { algorithm: task.completionProof.integrity.algorithm || '', source: task.completionProof.integrity.source || '', verified: task.completionProof.integrity.verified === true } : null,
    sha256: task.sha256 || null, verified: task.verified === true,
    routeHost: d.sourceAuthority || d.sourceHost || d.routeHost || '', acceleration: d.accelerationState || '',
  }, extra)
}

export class AuditLedger {
  constructor(options = {}) {
    this.file = path.resolve(String(options.file || ''))
    if (!options.file) throw new Error('AuditLedger requires a file path')
    this.maxBytes = Math.max(1024, Number(options.maxBytes) || MAX_DEFAULT)
    this.keep = Math.max(1, Math.floor(Number(options.keep) || KEEP_DEFAULT))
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
    // Store only scalar/structured safe fields, never arbitrary raw objects.
    const event = { version: 1, ts: this._now().toISOString(), type: String(type), ...fields }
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

  events(options = {}) {
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 50))
    const type = options.type ? String(options.type) : ''
    let raw = ''
    try { raw = fs.readFileSync(this.file, 'utf8') } catch { return [] }
    const rows = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try { const row = JSON.parse(line); if (!type || row.type === type) rows.push(row) } catch { /* tolerate a torn final line */ }
    }
    return rows.slice(-limit)
  }

  summary(options = {}) {
    const rows = this.events({ limit: 500, type: options.type })
    const counts = {}
    for (const row of rows) counts[row.type] = (counts[row.type] || 0) + 1
    return { schema: 'dsh-dl-steward-audit/v1', file: this.file, total: rows.length, counts, events: rows.slice(-Math.max(1, Math.min(200, Number(options.limit) || 30))) }
  }
}

export function formatAudit(summary) {
  const lines = [`下载管家审计账本：${summary.total} 条事件（${summary.file}）`]
  if (!summary.events || summary.events.length === 0) lines.push('尚无审计事件。')
  else for (const e of summary.events) {
    if (e.type === 'task.state') lines.push(`- ${e.ts} · ${e.taskId} · ${e.fileName} · ${e.from} → ${e.to}${e.errorCode ? ' · ' + e.errorCode : ''}${e.verified ? ' · 校验通过' : ''}`)
    else if (e.type === 'task.observed') lines.push(`- ${e.ts} · ${e.taskId} · ${e.fileName} · ${e.status} · ${e.origin && e.origin.kind ? e.origin.kind + '/' + e.origin.label : ''}`)
    else lines.push(`- ${e.ts} · ${e.type} · ${e.taskId || e.url || ''}`)
  }
  return lines.join('\n')
}
