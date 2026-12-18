import { randomUUID } from 'node:crypto'

const PLUGIN_ID = 'dsh-dl-steward'
/**
 * DSH Session V4 rejects the retired `{ kind: 'plugin', plugin }` wrapper
 * (`format v4 message requires a producer-owned source kind`). A plugin's own
 * producer kind is `plugin:<name>` — the same shape the V3→V4 migration writes.
 * Only pre-V4 sessions still require the historical wrapper.
 */
const PRODUCER_SOURCE = Object.freeze({ kind: 'plugin:' + PLUGIN_ID })
const LEGACY_SOURCE = Object.freeze({ kind: 'plugin', plugin: PLUGIN_ID })

/**
 * Pick the message source admitted by the session format the waking Agent is
 * actually on. Unknown/undetectable versions default to the current producer
 * shape so a wakeup never emits the retired wrapper into a V4 session.
 */
export function wakeMessageSource(agent) {
  const version = Number(agent && agent.session && agent.session.header && agent.session.header.version)
  const legacy = Number.isInteger(version) && version > 0 && version < 4
  return legacy ? { ...LEGACY_SOURCE } : { ...PRODUCER_SOURCE }
}

const ACTIVE_STATES = new Set(['queued', 'connecting', 'downloading', 'verifying'])
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'skipped'])
const SOURCE_ERRORS = new Set([
  'STEWARD_URL_BLOCKED', 'STEWARD_DNS_FAILED', 'STEWARD_NETWORK_UNAVAILABLE',
  'STEWARD_HTTP_NOT_FOUND', 'STEWARD_HTTP_ACCESS', 'STEWARD_SOURCE_COOLDOWN',
  'STEWARD_HTTP_RATE_LIMITED', 'STEWARD_HTTP_TRANSIENT', 'STEWARD_TIMEOUT',
])
const STATUS_ZH = {
  queued: '排队', connecting: '连接中', downloading: '下载中', verifying: '校验中',
  paused: '已暂停', waiting_network: '等待网络', completed: '已完成',
  failed: '失败', cancelled: '已取消', skipped: '已跳过',
}

function byteRate(n) {
  const value = Math.max(0, Number(n) || 0)
  if (value < 1024) return value + ' B/s'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB/s'
  if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB/s'
  return (value / (1024 * 1024 * 1024)).toFixed(1) + ' GB/s'
}

function byteSize(n) {
  const value = Math.max(0, Number(n) || 0)
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
  return (value / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
}

function taskName(task) {
  return String(task.fileName || task.id || '下载任务')
}

/** One-line, read-only context summary. It never includes URLs, headers or query secrets. */
export function buildTaskSummary(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const active = list.filter((task) => ACTIVE_STATES.has(task.status))
  const waiting = list.filter((task) => task.status === 'waiting_network').length
  const paused = list.filter((task) => task.status === 'paused').length
  const sorted = active.slice().sort((a, b) => (Number(b.progress) || 0) - (Number(a.progress) || 0))
  const top = sorted[0]
  if (!top) {
    const extra = [waiting ? '等待网络 ' + waiting + ' 个' : '', paused ? '暂停 ' + paused + ' 个' : ''].filter(Boolean)
    return '下载管家：0 个任务进行中' + (extra.length ? '；' + extra.join('，') : '') + '。'
  }
  const speed = active.reduce((sum, task) => sum + Math.max(0, Number(task.speed) || 0), 0)
  const stage = top.diagnostics && top.diagnostics.stage ? String(top.diagnostics.stage) : String(top.status || '')
  const percent = top.progress == null ? '' : ' ' + String(top.progress) + '%'
  const extra = [waiting ? '，等待网络 ' + waiting + ' 个' : '', paused ? '，暂停 ' + paused + ' 个' : ''].join('')
  return '下载管家：' + active.length + ' 个任务进行中，最前 ' + taskName(top) + percent
    + '，合计 ' + byteRate(speed) + '，阶段 ' + (STATUS_ZH[stage] || stage) + extra + '。'
}

export function createTaskMessage(task, kind) {
  const name = taskName(task)
  const id = String(task.id || '')
  const detail = '详情用 steward_tasks({ action: "get", taskId: "' + id + '" })，不要重新提交同一链接。'
  if (kind === 'completed') {
    const proof = task.verified === true ? '，SHA-256 已校验' : (task.diagnostics && task.diagnostics.completionProof && task.diagnostics.completionProof.integrity ? '，来源完整性已校验' : '')
    const size = task.size != null ? byteSize(task.size) : byteSize(task.received)
    const where = task.filePath ? '，保存到 ' + task.filePath : ''
    return '[下载管家] 下载已完成：' + name + '（' + id + '），' + size + proof + where + '。请继续后续步骤；' + detail
  }
  if (task.status === 'waiting_network') {
    return '[下载管家] 下载需要处理：' + name + '（' + id + '）暂时网络不可用，任务保留并会自动重试。可用 steward_tasks 查看状态、稍后重试或换源；' + detail
  }
  const code = task.errorCode ? ' [' + task.errorCode + ']' : ''
  const error = task.error ? '：' + String(task.error).replace(/\s+/g, ' ').slice(0, 220) : ''
  const action = task.errorAction ? ' 建议：' + String(task.errorAction) : ''
  if (kind === 'needs-source') {
    return '[下载管家] 下载需要换源：' + name + '（' + id + '）失败' + code + error + '。' + action.trim() + ' ' + detail
  }
  return '[下载管家] 下载失败：' + name + '（' + id + '）' + code + error + '。' + action.trim() + ' ' + detail
}

/**
 * Opt-in bridge from downloader lifecycle events to an Agent's durable inbox.
 * Only an explicit `wake:true` registers here. The wake uses
 * `agent.followup(message)` only while the Agent is idle: an active turn (or an
 * Agent whose status cannot be confirmed) is never queued to. Completion is
 * reported through the task centre and `steward_tasks`; background tasks must
 * not leave "queued messages" behind in the conversation. No polling or
 * injected system prompt is involved. Watchers are intentionally process-local.
 */
export class AgentWakeup {
  constructor(manager, options = {}) {
    this.manager = manager
    this.createId = options.createId || (() => 'steward-wake-' + randomUUID())
    this.logger = options.logger || null
    this.watchers = new Map()
    this.sent = new Map()
    this.stats = { watched: 0, delivered: 0, failed: 0, suppressed: 0 }
    this._listener = (task) => this._onTask(task)
    this._unsubscribe = manager && manager.events && typeof manager.events.subscribeAll === 'function'
      ? manager.events.subscribeAll(this._listener)
      : (manager && typeof manager.on === 'function' ? (manager.on('task', this._listener), () => manager.off('task', this._listener)) : () => {})
  }

  watch(taskId, options = {}) {
    const id = typeof taskId === 'string' ? taskId.trim() : ''
    const agent = options.agent
    if (!id || !agent || typeof agent.followup !== 'function') return { watched: false, reason: 'followup_unavailable' }
    this.watchers.set(id, { agent })
    this.stats.watched += 1
    const current = this.manager && typeof this.manager.get === 'function' ? this.manager.get(id) : null
    if (current) this._onTask(current)
    return { watched: true }
  }

  _kind(task) {
    if (!task || !task.id) return ''
    if (task.status === 'completed') return 'completed'
    if (task.status === 'waiting_network') return 'needs-source'
    if (task.status === 'failed') return SOURCE_ERRORS.has(task.errorCode) ? 'needs-source' : 'failed'
    return ''
  }

  _onTask(task) {
    if (!task || !task.id) return
    const id = String(task.id)
    const waiter = this.watchers.get(id)
    if (!waiter) return
    const kind = this._kind(task)
    const dedupe = kind === 'needs-source' && task.status === 'waiting_network' ? 'waiting_network' : kind
    if (kind) {
      if (waiter.agent.status !== 'idle') {
        // followup() appends to next-turn even while a turn is running. Drop the
        // notification instead of leaving a queued user message behind.
        this.stats.suppressed += 1
      } else {
        const already = this.sent.get(id) || new Set()
        if (already.has(dedupe)) { this.stats.suppressed += 1 }
        else {
          already.add(dedupe)
          this.sent.set(id, already)
          try {
            const message = {
              role: 'user',
              id: this.createId(),
              content: [{ type: 'text', text: createTaskMessage(task, kind) }],
              source: wakeMessageSource(waiter.agent),
            }
            const pending = waiter.agent.followup(message)
            this.stats.delivered += 1
            if (pending && typeof pending.catch === 'function') {
              pending.catch((error) => { this.stats.failed += 1; this._logError(id, error) })
            }
          } catch (error) {
            this.stats.failed += 1
            this._logError(id, error)
          }
        }
      }
    }
    if (TERMINAL_STATES.has(task.status)) this.watchers.delete(id)
  }

  _logError(id, error) {
    try { this.logger?.warn?.('[dl-steward] Agent wake failed for ' + id + ': ' + String(error && error.message || error)) } catch { /* ignore */ }
  }

  dispose() {
    if (this._unsubscribe) { try { this._unsubscribe() } catch { /* ignore */ } this._unsubscribe = null }
    this.watchers.clear()
    this.sent.clear()
  }
}
