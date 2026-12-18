/**
 * Small typed domain-event layer over the manager's task snapshots.
 * Existing callers may continue listening to `task`; new consumers subscribe
 * here and receive the same immutable snapshot under semantic event names.
 */
export class StewardEventBus {
  constructor(options = {}) {
    this._handlers = new Map()
    this._all = new Set()
    this._last = new Map()
    this._history = []
    this._maxHistory = Math.max(10, Number(options.maxHistory) || 200)
    this._detach = []
  }

  subscribe(type, handler) {
    if (typeof handler !== 'function') return () => {}
    if (!this._handlers.has(type)) this._handlers.set(type, new Set())
    this._handlers.get(type).add(handler)
    return () => { this._handlers.get(type)?.delete(handler) }
  }

  subscribeAll(handler) {
    if (typeof handler !== 'function') return () => {}
    this._all.add(handler)
    return () => { this._all.delete(handler) }
  }

  _emit(type, snapshot) {
    const event = { type, at: new Date().toISOString(), snapshot }
    this._history.push(event)
    if (this._history.length > this._maxHistory) this._history.splice(0, this._history.length - this._maxHistory)
    for (const handler of [...(this._handlers.get(type) || [])]) {
      try { handler(snapshot, event) } catch { /* a consumer must not break downloads */ }
    }
    return event
  }

  _notifyAll(snapshot) {
    for (const handler of [...this._all]) {
      try { handler(snapshot) } catch { /* a consumer must not break downloads */ }
    }
  }

  publish(snapshot) {
    if (!snapshot || typeof snapshot.id !== 'string') return []
    const previous = this._last.get(snapshot.id)
    const events = []
    events.push(this._emit('task.updated', snapshot))
    if (snapshot.status === 'completed' && previous !== 'completed') events.push(this._emit('task.completed', snapshot))
    if (snapshot.status === 'failed' && previous !== 'failed') events.push(this._emit('task.failed', snapshot))
    if (snapshot.status === 'waiting_network' && previous !== 'waiting_network') events.push(this._emit('task.waiting_network', snapshot))
    if (snapshot.status === 'waiting_network' || (snapshot.status === 'failed' && snapshot.retryable === true)) events.push(this._emit('source.degraded', snapshot))
    this._last.set(snapshot.id, snapshot.status)
    this._notifyAll(snapshot)
    return events
  }

  history(options = {}) {
    const limit = Math.max(1, Math.min(this._maxHistory, Number(options.limit) || 50))
    const type = options.type ? String(options.type) : ''
    return this._history.filter((e) => !type || e.type === type).slice(-limit)
  }

  attach(manager) {
    const listener = (snapshot) => this.publish(snapshot)
    manager.on('task', listener)
    this._detach.push(() => manager.removeListener('task', listener))
    return () => this.dispose()
  }

  dispose() {
    for (const off of this._detach.splice(0)) { try { off() } catch { /* ignore */ } }
    this._handlers.clear()
    this._all.clear()
  }
}
