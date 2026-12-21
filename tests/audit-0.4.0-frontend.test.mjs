// Audit 0.4.0 frontend regressions (F-01 .. F-10).
// Runs the real client.js factory in a vm-like harness with a tiny hook-capable
// React stand-in, fake timers, fake fetch and a fake DOM tree. No browser or
// external dependency is required. Tests drive behaviour through rendered
// buttons / inputs / effects instead of matching source text.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

// ───────────────────────────── tiny DOM ─────────────────────────────
function matchesSimple(host, part) {
  part = part.trim()
  if (!part) return true
  if (part === ':disabled') return host.props && host.props.disabled === true
  let negated = null
  const neg = part.match(/:not\(([^)]+)\)/)
  if (neg) { negated = neg[1]; part = part.replace(neg[0], '') }
  const attrs = [...part.matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]/g)]
  part = part.replace(/\[[^\]]+\]/g, '')
  const classes = part.split('.').slice(1).filter(Boolean)
  const tag = part.split('.')[0]
  let ok = true
  if (tag && tag !== '*' && host.type !== tag.toLowerCase()) ok = false
  const cls = String((host.props && host.props.className) || '').split(/\s+/)
  for (const c of classes) if (!cls.includes(c)) ok = false
  for (const m of attrs) {
    const actual = host.getAttribute(m[1])
    if (actual === null) ok = false
    else if (m[2] !== undefined && actual !== m[2]) ok = false
  }
  if (ok && negated !== null && matchesSimple(host, negated)) ok = false
  return ok
}
function matchesSelector(host, sel) {
  if (!host || typeof host === 'string' || !host.type) return false
  return sel.split(',').some((part) => matchesSimple(host, part))
}
function makeHost(type, props, env) {
  const host = {
    type: String(type).toLowerCase(), props: props || {}, children: [],
    attributes: new Map(), style: { setProperty() {}, removeProperty() {} },
    className: String((props && props.className) || ''),
    focusCalls: 0, scrollCalls: [], scrollTop: 0, offsetParent: {}, isConnected: true,
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
      if (name === 'inert') this.inert = true
    },
    getAttribute(name) {
      if (this.attributes.has(name)) return this.attributes.get(name)
      const p = this.props
      if (name === 'class') return p.className == null ? null : String(p.className)
      if (name === 'for') return p.htmlFor == null ? null : String(p.htmlFor)
      if (name === 'tabindex') return p.tabIndex == null ? null : String(p.tabIndex)
      if (name === 'disabled') return p.disabled ? '' : null
      if (name === 'inert') return p.inert ? '' : null
      const v = p[name]
      return v === undefined || v === null || typeof v === 'function' || typeof v === 'object' ? null : String(v)
    },
    removeAttribute(name) {
      this.attributes.delete(name)
      if (name === 'inert') this.inert = false
    },
    hasAttribute(name) { return this.getAttribute(name) !== null },
    focus() {
      if (this.props && this.props.disabled === true) return
      this.focusCalls++
      env.document.activeElement = this
      env.focusLog.push(this)
    },
    scrollIntoView(opts) { this.scrollCalls.push(opts === undefined ? null : Object.assign({}, opts)) },
    get textContent() {
      return this.children.map((c) => (typeof c === 'string' ? c : c ? c.textContent : '')).join('')
    },
    contains(node) {
      if (!node || typeof node === 'string') return false
      if (node === this) return true
      return this.children.some((c) => c && typeof c !== 'string' && c.contains(node))
    },
    querySelectorAll(sel) {
      const out = []
      const visit = (n) => {
        if (!n || typeof n === 'string') return
        if (Array.isArray(n)) { n.forEach(visit); return }
        if (matchesSelector(n, sel)) out.push(n)
        n.children.forEach(visit)
      }
      this.children.forEach(visit)
      return out
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null },
  }
  return host
}

function walkTree(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { node.forEach((c) => walkTree(c, visit)); return }
  if (typeof node === 'string') return
  visit(node)
  node.children.forEach((c) => walkTree(c, visit))
}
function allHosts(roots) {
  const out = []
  for (const root of roots) {
    if (!root || root.unmounted) continue
    // Accept either a mounted root wrapper ({ tree }) or a host node directly,
    // so findAll([button], ...) / find([dialog], ...) inspect that subtree.
    const node = Object.prototype.hasOwnProperty.call(root, 'tree') ? root.tree : root
    walkTree(node, (h) => out.push(h))
  }
  return out
}
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.children) return node.children.map(textOf).join('')
  return ''
}
function classHas(host, cls) { return host && host.className.split(/\s+/).includes(cls) }
function find(roots, pred) { return allHosts(roots).find(pred) || null }
function findAll(roots, pred) { return allHosts(roots).filter(pred) }
function buttonByText(roots, text, opts = {}) {
  const list = findAll(roots, (h) => h.type === 'button' && (opts.role ? h.getAttribute('role') === opts.role : true) && textOf(h).includes(text))
  return opts.last ? list[list.length - 1] : list[0]
}
function buttonExact(roots, text) {
  return findAll(roots, (h) => h.type === 'button' && textOf(h).trim() === text)[0] || null
}

// ───────────────────────────── tiny React ─────────────────────────────
function createReact(env) {
  let currentInst = null
  let currentIndex = 0
  let idCounter = 0
  function renderComponent(key, node, path) {
    let inst = env._root.instances.get(key)
    if (!inst) { inst = { hooks: [], pending: [], used: false, unmounted: false, key }; env._root.instances.set(key, inst) }
    inst.used = true
    const prevInst = currentInst
    const prevIndex = currentIndex
    currentInst = inst
    currentIndex = 0
    inst.pending = []
    let out
    try {
      if (typeof node.type !== 'function') throw new Error('not a component')
      out = node.type(node.props || {})
    } finally {
      currentInst = prevInst
      currentIndex = prevIndex
    }
    return renderNode(out, path)
  }
  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((c, i) => renderNode(c, path + '/' + i))
    if (node.type === React.Fragment) return node.children.map((c, i) => renderNode(c, path + '/f' + i))
    if (typeof node.type === 'function') {
      const key = path + '#' + (node.type.name || 'fn') + ':' + String(node.key == null ? '' : node.key)
      return renderComponent(key, node, key)
    }
    const props = node.props || {}
    const host = makeHost(node.type, props, env)
    if (props.ref && typeof props.ref === 'object') props.ref.current = host
    const flat = []
    const push = (v) => { if (Array.isArray(v)) v.forEach(push); else if (v !== null && v !== undefined) flat.push(v) }
    node.children.forEach((c, i) => push(renderNode(c, path + '/' + String(props.key == null ? '' : props.key) + '/' + i)))
    host.children = flat
    return host
  }
  function performRender(root) {
    env._root = root
    root.dirty = false
    for (const inst of root.instances.values()) inst.used = false
    try {
      root.tree = renderNode(root.element, 'r')
    } finally { env._root = null }
    for (const [key, inst] of Array.from(root.instances.entries())) {
      if (!inst.used) {
        inst.unmounted = true
        cleanupInst(inst)
        root.instances.delete(key)
      }
    }
  }
  function cleanupInst(inst) {
    for (const h of Object.values(inst.hooks)) {
      if (h && typeof h.cleanup === 'function') {
        const fn = h.cleanup
        h.cleanup = undefined
        fn()
      }
    }
  }
  function flushAll() {
    for (let round = 0; round < 200; round++) {
      let changed = false
      for (const root of env.roots) { if (!root.unmounted && root.dirty) { performRender(root); changed = true } }
      let ran = false
      for (const root of env.roots) {
        if (root.unmounted) continue
        for (const inst of Array.from(root.instances.values())) {
          if (inst.unmounted || inst.pending.length === 0) continue
          const pend = inst.pending
          inst.pending = []
          for (const e of pend) {
            ran = true
            const prev = inst.hooks[e.index]
            if (prev && typeof prev.cleanup === 'function') prev.cleanup()
            const cleanup = e.fn()
            inst.hooks[e.index] = { deps: e.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
          }
        }
      }
      if (ran) changed = true
      if (!changed && !env.roots.some((r) => !r.unmounted && r.dirty)) break
    }
  }
  env.flush = flushAll
  env.scheduleRender = () => { for (const root of env.roots) if (!root.unmounted) root.dirty = true }
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = []
      const push = (c) => {
        if (Array.isArray(c)) c.forEach(push)
        else if (c === null || c === undefined || typeof c === 'boolean') { /* skip */ }
        else flat.push(c)
      }
      children.forEach(push)
      return { type, props: props || {}, children: flat, key: props && props.key !== undefined ? props.key : null }
    },
    useState(initial) {
      const inst = currentInst
      const i = currentIndex++
      if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const prev = inst.hooks[i]
        if (inst.unmounted) { env.postUnmountSetState++; return }
        const value = typeof next === 'function' ? next(prev) : next
        if (Object.is(prev, value)) return
        inst.hooks[i] = value
        env.scheduleRender()
      }
      return [inst.hooks[i], set]
    },
    useRef(initial) {
      const inst = currentInst
      const i = currentIndex++
      if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
      return inst.hooks[i]
    },
    useEffect(fn, deps) {
      const inst = currentInst
      const i = currentIndex++
      const prev = inst.hooks[i]
      const changed = !prev || deps === undefined || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) inst.pending.push({ index: i, fn, deps })
    },
    useMemo(fn, deps) {
      const inst = currentInst
      const i = currentIndex++
      const prev = inst.hooks[i]
      const changed = !prev || deps === undefined || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) inst.hooks[i] = { deps, value: fn() }
      return inst.hooks[i].value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useId() {
      const inst = currentInst
      const i = currentIndex++
      if (!(i in inst.hooks)) inst.hooks[i] = ':steward-r' + (idCounter++) + ':'
      return inst.hooks[i]
    },
  }
  env.React = React
  env.mount = (Component, props) => {
    const root = { element: { type: Component, props: props || {}, children: [], key: null }, instances: new Map(), dirty: true, unmounted: false, tree: null }
    env.roots.push(root)
    return {
      get tree() { return root.tree },
      get instances() { return root.instances },
      rerender(nextProps) { if (nextProps) root.element.props = nextProps; root.dirty = true; flushAll() },
      unmount() {
        if (root.unmounted) return
        root.unmounted = true
        for (const inst of root.instances.values()) { inst.unmounted = true; cleanupInst(inst) }
        root.instances.clear()
        root.tree = null
        const at = env.roots.indexOf(root)
        if (at >= 0) env.roots.splice(at, 1)
      },
    }
  }
}

// ───────────────────────────── fake env ─────────────────────────────
function createEnv(options = {}) {
  const env = { options, roots: [], focusLog: [], postUnmountSetState: 0, reloads: 0, unhandled: [] }
  env.now = 1766000000000
  env._realNow = Date.now
  Date.now = () => env.now
  env.timers = new Map()
  env.seq = 1
  env.setTimeout = (fn, ms) => {
    const id = env.seq++
    const delay = Math.max(0, Number(ms) || 0)
    env.timers.set(id, { id, fn, ms: delay, due: env.now + delay, interval: null })
    return id
  }
  env.clearTimeout = (id) => { env.timers.delete(id) }
  env.setInterval = (fn, ms) => {
    const id = env.seq++
    const delay = Math.max(1, Number(ms) || 1)
    env.timers.set(id, { id, fn, ms: delay, due: env.now + delay, interval: delay })
    return id
  }
  env.clearInterval = env.clearTimeout
  env.tick = async () => { await new Promise((resolve) => setImmediate(resolve)); for (let i = 0; i < 4; i++) { env.flush(); await Promise.resolve() } for (let i = 0; i < 4; i++) await Promise.resolve(); env.flush() }
  env.advance = async (ms) => {
    const target = env.now + ms
    for (let guard = 0; guard < 5000; guard++) {
      let next = null
      for (const t of env.timers.values()) if (t.due <= target && (!next || t.due < next.due || (t.due === next.due && t.id < next.id))) next = t
      if (!next) break
      env.now = next.due
      if (next.interval) next.due = env.now + next.interval
      else env.timers.delete(next.id)
      next.fn()
      await env.tick()
    }
    env.now = target
    await env.tick()
  }

  env.fetches = []
  env.fetchImpl = async (url) => {
    if (String(url).indexOf('/tasks') === 0) return jsonResponse({ ok: true, tasks: [] })
    throw new Error('unexpected fetch ' + url)
  }
  env.fetch = (url, init) => {
    env.fetches.push({ url: String(url), method: (init && init.method) || 'GET', init: init || {} })
    let result
    try { result = env.fetchImpl(String(url), init || {}) } catch (error) { return Promise.reject(error) }
    return Promise.resolve(result)
  }
  class FakeAbortController {
    constructor() {
      this._listeners = []
      const self = this
      this.signal = { aborted: false, addEventListener(type, fn) { if (type === 'abort') self._listeners.push(fn) }, removeEventListener(type, fn) { self._listeners = self._listeners.filter((f) => f !== fn) } }
    }
    abort() {
      if (this.signal.aborted) return
      this.signal.aborted = true
      for (const fn of this._listeners.slice()) { try { fn() } catch (error) { /* ignore */ } }
    }
  }
  env.AbortController = FakeAbortController

  env.docListeners = {}
  env.windowListeners = {}
  env.body = { className: '', style: {}, appendChild() {}, removeChild() {} }
  env.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  env.document = {
    documentElement: { className: '', style: {} },
    body: env.body,
    head: env.body,
    visibilityState: 'visible',
    activeElement: null,
    title: '',
    addEventListener(type, fn) { (env.docListeners[type] = env.docListeners[type] || new Set()).add(fn) },
    removeEventListener(type, fn) { if (env.docListeners[type]) env.docListeners[type].delete(fn) },
    dispatch(type, event) { for (const fn of Array.from(env.docListeners[type] || [])) fn(event) },
    getElementById(id) { return allHosts(env.roots).find((h) => h.getAttribute('id') === id) || null },
    querySelector(sel) { const list = env.document.querySelectorAll(sel); return list[0] || null },
    querySelectorAll(sel) { return allHosts(env.roots).filter((h) => matchesSelector(h, sel)) },
    createElement(tag) { return makeHost(tag, {}, env) },
    createTextNode(text) { return { textContent: String(text) } },
    execCommand() { return true },
  }
  env.navigator = { clipboard: { writeText: async () => {} }, userAgent: 'node-test' }
  env.window = {
    __ModuleLoader__: { load(mod) { env.module = mod } },
    setTimeout: env.setTimeout, clearTimeout: env.clearTimeout,
    setInterval: env.setInterval, clearInterval: env.clearInterval,
    requestAnimationFrame: (fn) => env.setTimeout(fn, 16), cancelAnimationFrame: (id) => env.clearTimeout(id),
    addEventListener(type, fn) { (env.windowListeners[type] = env.windowListeners[type] || new Set()).add(fn) },
    removeEventListener(type, fn) { if (env.windowListeners[type]) env.windowListeners[type].delete(fn) },
    dispatch(type, event) { for (const fn of Array.from(env.windowListeners[type] || [])) fn(event) },
    matchMedia(query) {
      const reduced = /prefers-reduced-motion/.test(query) ? env.options.reducedMotion === true : false
      const dark = /prefers-color-scheme:\s*dark/.test(query) ? env.options.dark === true : false
      return { matches: reduced || dark, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
    },
    location: { reload() { env.reloads++ }, href: 'http://127.0.0.1/', origin: 'http://127.0.0.1' },
    navigator: env.navigator,
    visualViewport: { width: 1280, height: 800, addEventListener() {}, removeEventListener() {} },
    getComputedStyle: () => ({ backgroundColor: '', colorScheme: '', getPropertyValue: () => '' }),
    innerWidth: 1280, innerHeight: 800,
    fetch: env.fetch,
    localStorage: env.localStorage,
  }
  createReact(env)
  env.plugin = loadPlugin(env)
  env.t = env.plugin.__testing || {}
  return env
}

function loadPlugin(env) {
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'document', 'fetch', 'AbortController', 'navigator', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', clientSource)
  run(env.window, env.document, env.fetch, env.AbortController, env.navigator, env.window.getComputedStyle, env.window.requestAnimationFrame, env.window.cancelAnimationFrame, env.localStorage)
  assert.ok(env.module && typeof env.module.factory === 'function', 'client module must register through __ModuleLoader__.load')
  return env.module.factory((name) => {
    if (name === 'react') return env.React
    throw new Error('unexpected require(' + name + ')')
  })
}

// ───────────────────────────── response helpers ─────────────────────────────
function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const SETTINGS_FLUSH = async (env, n = 6) => { for (let i = 0; i < n; i++) await env.tick() }

function click(env, host) {
  assert.ok(host, 'click target must exist')
  assert.notEqual(host.props.disabled, true, 'must not click a disabled button: ' + textOf(host))
  if (host.type === 'button') host.focus()
  const event = { target: host, currentTarget: host, stopPropagation() {}, preventDefault() {}, nativeEvent: {} }
  host.props.onClick(event)
  env.flush()
}
function change(env, host, value) {
  assert.ok(host, 'change target must exist')
  host.props.onChange({ target: { value }, currentTarget: host, stopPropagation() {}, preventDefault() {} })
  env.flush()
}
function settingsBody(version = '0.3.7', extra = {}) {
  return Object.assign({
    ok: true,
    plugin: { version },
    settings: { defaultDir: 'C:/Downloads', maxConcurrent: 3, connections: 8, autoSpeedUp: true, maxRetries: 1, requestTimeoutMs: 30000, speedLimit: 0, githubAutoSelect: true, disableGhd: true, conflictPolicy: 'keepBoth', preserveLastModified: false, verifySsl: true },
    ghd: { available: false, installed: null, enabled: null },
  }, extra)
}

// ═══════════════════════════ F-01 ═══════════════════════════
test('F-01b install status poll in flight cannot reschedule, setState or reload after settings unmount', async () => {
  const env = createEnv()
  let pollDeferred = null
  const updateCheck = deferred()
  let installStarted = false
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/settings' && method === 'GET') {
      if (!installStarted) return Promise.resolve(jsonResponse(settingsBody('0.3.7')))
      pollDeferred = deferred()
      return pollDeferred.promise
    }
    if (url === '/dl-steward/update-check' && method === 'GET') return updateCheck.promise
    if (url === '/dl-steward/update/install' && method === 'POST') {
      installStarted = true
      return Promise.resolve(jsonResponse({ ok: true, status: 'installing' }))
    }
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.SettingsPage)
  await SETTINGS_FLUSH(env)
  const checkBtn = buttonByText(env.roots, '检测更新')
  assert.ok(checkBtn, 'update check button visible after settings load')
  click(env, checkBtn)
  updateCheck.resolve(jsonResponse({ ok: true, status: 'update-available', latestVersion: '9.9.9' }))
  await SETTINGS_FLUSH(env)
  const installBtn = buttonByText(env.roots, '安装新版本')
  assert.ok(installBtn, 'install button visible for available update')
  click(env, installBtn)
  await SETTINGS_FLUSH(env)
  await env.advance(800)
  assert.ok(pollDeferred, 'install POST finished and first status poll started')
  const timersBeforeUnmount = Array.from(env.timers.keys())
  root.unmount()
  const setStateAtUnmount = env.postUnmountSetState
  pollDeferred.resolve(jsonResponse(settingsBody('0.3.7')))
  await SETTINGS_FLUSH(env, 12)
  await env.advance(10000)
  assert.equal(env.reloads, 0, 'stale poll landing with target version must not reload')
  assert.equal(env.postUnmountSetState, setStateAtUnmount, 'stale async continuations must not call setState')
  // In-flight request guards may settle and clear after unmount; what matters
  // is that nothing NEW is armed (no rescheduled poll, no delayed reload).
  for (const id of env.timers.keys()) assert.ok(timersBeforeUnmount.includes(id), 'no new status/reload timers may be armed after unmount')
  assert.equal(env.timers.size, 0, 'all timers eventually settle or were cleaned up')
})

test('F-01a install POST in flight cannot schedule polling/timers after unmount', async () => {
  const env = createEnv()
  const updateCheck = deferred()
  const install = deferred()
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody('0.3.7')))
    if (url === '/dl-steward/update-check' && method === 'GET') return updateCheck.promise
    if (url === '/dl-steward/update/install' && method === 'POST') return install.promise
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.SettingsPage)
  await SETTINGS_FLUSH(env)
  click(env, buttonByText(env.roots, '检测更新'))
  updateCheck.resolve(jsonResponse({ ok: true, status: 'update-available', latestVersion: '9.9.9' }))
  await SETTINGS_FLUSH(env)
  click(env, buttonByText(env.roots, '安装新版本'))
  await SETTINGS_FLUSH(env)
  root.unmount()
  const setStateAtUnmount = env.postUnmountSetState
  install.resolve(jsonResponse({ ok: true, status: 'installed' }))
  await SETTINGS_FLUSH(env, 12)
  await env.advance(15000)
  assert.equal(env.reloads, 0)
  assert.equal(env.postUnmountSetState, setStateAtUnmount)
  assert.equal(env.timers.size, 0, 'no reload or poll timers after unmount')
})

test('F-01c normal update flow still installs, polls and reloads once', async () => {
  const env = createEnv()
  const updateCheck = deferred()
  let version = '0.3.7'
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody(version)))
    if (url === '/dl-steward/update-check' && method === 'GET') return updateCheck.promise
    if (url === '/dl-steward/update/install' && method === 'POST') return Promise.resolve(jsonResponse({ ok: true, status: 'started' }))
    if (url === '/dl-steward/update/status' && method === 'GET') return Promise.resolve(jsonResponse({ ok: true, install: { status: 'installed' } }))
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.SettingsPage)
  await SETTINGS_FLUSH(env)
  click(env, buttonByText(env.roots, '检测更新'))
  updateCheck.resolve(jsonResponse({ ok: true, status: 'update-available', latestVersion: '9.9.9' }))
  await SETTINGS_FLUSH(env)
  click(env, buttonByText(env.roots, '安装新版本'))
  await SETTINGS_FLUSH(env)
  await env.advance(800)
  await env.advance(800)
  // status endpoint reports installed → reload scheduled in 1100ms
  assert.equal(env.reloads, 0)
  await env.advance(1100)
  assert.equal(env.reloads, 1)
  await env.advance(5000)
  assert.equal(env.reloads, 1, 'reload exactly once')
  root.unmount()
  Date.now = env._realNow
})

// ═══════════════════════════ F-06 / F-09 / F-10 ═══════════════════════════
function mountSettingsWith(env, handler) {
  env.fetchImpl = (url, init) => handler(url, (init && init.method) || 'GET', init || {})
  return env.mount(env.t.SettingsPage)
}

test('F-06 online chip is driven by real settings request state', async () => {
  const env = createEnv()
  const first = deferred()
  let phase = 'pending'
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') {
      if (phase === 'pending') return first.promise
      if (phase === 'reject') return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(jsonResponse(settingsBody()))
    }
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  // still waiting for the first GET: must not claim online
  let chip = find(env.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.ok(chip, 'service chip rendered while loading')
  assert.match(textOf(chip), /检测|检查|连接中|加载中/, 'loading chip text')
  assert.ok(!/在线/.test(textOf(chip).replace('本地服务不可用', '')), 'loading chip must not claim online: ' + textOf(chip))
  assert.equal(chip.getAttribute('role'), 'status', 'chip exposes status role')
  first.resolve(jsonResponse(settingsBody()))
  await SETTINGS_FLUSH(env)
  chip = find(env.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.match(textOf(chip), /在线/)
  assert.doesNotMatch(textOf(chip), /不可用/)
  root.unmount()

  // network failure → unavailable, non-green styling hook
  const env2 = createEnv()
  env2.fetchImpl = (url) => { if (url === '/dl-steward/settings') return Promise.reject(new TypeError('Failed to fetch')); throw new Error('unexpected ' + url) }
  const root2 = env2.mount(env2.t.SettingsPage)
  await SETTINGS_FLUSH(env2)
  let chip2 = find(env2.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.ok(chip2)
  assert.match(textOf(chip2), /本地服务不可用|不可用/)
  assert.doesNotMatch(textOf(chip2), /本地服务在线/)
  assert.ok(chip2.getAttribute('data-status') === 'offline' || /offline|unavailable|error/.test(chip2.getAttribute('data-status') || ''), 'offline state exposed through data-status')
  assert.equal(chip2.getAttribute('role'), 'status')
  // CSS must style the non-online state with a non-green hook
  const css = env2.plugin.__testing.settingsCss || ''
  assert.match(css, /\.steward-fd-chip\[data-status=("offline"|offline|"error"|error)\]/, 'offline chip has dedicated styling')
  root2.unmount()

  // An answered 500 proves the local service is reachable. It is a settings
  // error, not an outage, and its reason must stay visible.
  const env3 = createEnv()
  env3.fetchImpl = (url) => { if (url === '/dl-steward/settings') return Promise.resolve(jsonResponse({ ok: false, error: '磁盘不可读' }, 500)); throw new Error('unexpected ' + url) }
  const root3 = env3.mount(env3.t.SettingsPage)
  await SETTINGS_FLUSH(env3)
  const chip3 = find(env3.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.equal(chip3.getAttribute('data-status'), 'online')
  assert.doesNotMatch(textOf(chip3), /不可用/)
  assert.ok(find(env3.roots, (h) => h.getAttribute('role') === 'alert' && /磁盘不可读/.test(textOf(h))), 'settings load error remains visible')
  root3.unmount()

  // recovery: a successful save flips back to online
  const env4 = createEnv()
  let fail = true
  env4.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/settings' && method === 'POST') return fail ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(jsonResponse(settingsBody()))
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root4 = env4.mount(env4.t.SettingsPage)
  await SETTINGS_FLUSH(env4)
  assert.match(textOf(find(env4.roots, (h) => classHas(h, 'steward-fd-chip'))), /在线/)
  const maxInput = find(env4.roots, (h) => h.getAttribute('id') === 'steward-setting-maxConcurrent')
  change(env4, maxInput, '5')
  click(env4, buttonByText(env4.roots, '保存设置'))
  await SETTINGS_FLUSH(env4)
  assert.match(textOf(find(env4.roots, (h) => classHas(h, 'steward-fd-chip'))), /不可用/, 'failed save marks service unavailable')
  fail = false
  click(env4, buttonByText(env4.roots, '保存设置'))
  await SETTINGS_FLUSH(env4)
  assert.match(textOf(find(env4.roots, (h) => classHas(h, 'steward-fd-chip'))), /在线/, 'successful save confirms service is online')
  assert.doesNotMatch(textOf(find(env4.roots, (h) => classHas(h, 'steward-fd-chip'))), /不可用/)
  root4.unmount()
  Date.now = env._realNow
})

test('F-09 switches expose unique aria-describedby targets for hint and SSL risk note', async () => {
  const env = createEnv()
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/settings' && method === 'POST') return Promise.resolve(jsonResponse(settingsBody()))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  // The SSL switch lives on the "网络与镜像" tab; open it first.
  click(env, buttonByText(env.roots, '网络与镜像'))
  await SETTINGS_FLUSH(env)
  let switches = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('role') === 'switch')
  assert.ok(switches.length >= 3, 'expected settings switches, got ' + switches.length)
  const seen = new Set()
  for (const sw of switches) {
    const described = (sw.getAttribute('aria-describedby') || '').trim()
    assert.ok(described.length > 0, 'every switch needs aria-describedby: ' + (sw.getAttribute('aria-label') || sw.getAttribute('id') || '?'))
    for (const id of described.split(/\s+/)) {
      assert.ok(!seen.has(id), 'describedby id must not repeat across switches: ' + id)
      seen.add(id)
      const target = find(env.roots, (h) => h.getAttribute('id') === id)
      assert.ok(target, 'describedby target exists: ' + id)
      assert.ok(textOf(target).trim().length > 0, 'describedby target has hint text: ' + id)
    }
    assert.ok(sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('aria-checked') === 'false', 'aria-checked retained')
  }
  // toggle SSL verification off: confirm dialog, then risk note is wired
  const ssl = switches.find((sw) => (sw.getAttribute('aria-label') || '').includes('HTTPS') || (textOf(sw) || '').includes('校验') || sw.getAttribute('id') === 'steward-setting-verifySsl')
  assert.ok(ssl, 'SSL switch found')
  click(env, ssl)
  await SETTINGS_FLUSH(env)
  const dialog = find(env.roots, (h) => h.getAttribute('role') === 'alertdialog')
  assert.ok(dialog, 'SSL confirm dialog opens')
  const dangerBtn = findAll(env.roots, (h) => h.type === 'button' && classHas(h, 'steward-fd-confirm-btn') && classHas(h, 'is-danger'))[0]
  assert.ok(dangerBtn, 'danger confirm button')
  click(env, dangerBtn)
  await SETTINGS_FLUSH(env)
  switches = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('role') === 'switch')
  const sslNow = switches.find((sw) => sw.getAttribute('id') === 'steward-setting-verifySsl')
  assert.ok(sslNow, 'SSL switch identified by id steward-setting-verifySsl')
  assert.equal(sslNow.getAttribute('aria-checked'), 'false')
  const described = (sslNow.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)
  const riskId = described.find((id) => { const t = find(env.roots, (h) => h.getAttribute('id') === id); return t && /风险警示/.test(textOf(t)) })
  assert.ok(riskId, 'SSL switch points at the visible risk note when disabled')
  const risk = find(env.roots, (h) => h.getAttribute('id') === riskId)
  assert.equal(textOf(risk).includes('风险警示'), true)
  assert.ok(risk.getAttribute('role') === 'alert' || risk.getAttribute('aria-live'), 'risk note announced')
  // ids in the whole document are unique
  const ids = findAll(env.roots, (h) => h.getAttribute('id')).map((h) => h.getAttribute('id'))
  assert.equal(new Set(ids).size, ids.length, 'no duplicate DOM ids')
  root.unmount()
  Date.now = env._realNow
})

test('F-10 speed preset checkmark is decorative while aria-pressed stays truthful', async () => {
  const env = createEnv()
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/settings' && method === 'POST') return Promise.resolve(jsonResponse(settingsBody()))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  const presets = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('aria-pressed') !== null)
  assert.ok(presets.length >= 3, 'speed preset buttons found: ' + presets.length)
  for (const button of presets) {
    const marks = findAll([button], (h) => classHas(h, 'steward-fd-check'))
    for (const mark of marks) {
      assert.equal(mark.getAttribute('aria-hidden'), 'true', '✓ decoration hidden from accessible name')
      assert.equal(textOf(mark).includes('✓'), true, 'visual check mark preserved')
    }
  }
  const balanced = presets.find((b) => textOf(b).includes('均衡'))
  assert.ok(balanced, 'balanced preset present')
  assert.equal(balanced.getAttribute('aria-pressed'), 'false')
  const balancedMark = findAll([balanced], (h) => classHas(h, 'steward-fd-check'))[0]
  assert.equal(balancedMark.getAttribute('aria-hidden'), 'true')
  click(env, balanced)
  await SETTINGS_FLUSH(env)
  const after = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('aria-pressed') !== null)
  const balancedAfter = after.find((b) => textOf(b).includes('均衡'))
  assert.equal(balancedAfter.getAttribute('aria-pressed'), 'true')
  const others = after.filter((b) => b !== balancedAfter)
  for (const b of others) assert.equal(b.getAttribute('aria-pressed'), 'false')
  root.unmount()
  Date.now = env._realNow
})

test('F-07 reduced motion uses instant scrolling when focusing invalid settings field', async () => {
  for (const reduced of [true, false]) {
    const env = createEnv({ reducedMotion: reduced })
    const root = mountSettingsWith(env, (url, method) => {
      if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
      throw new Error('unexpected ' + method + ' ' + url)
    })
    await SETTINGS_FLUSH(env)
    const speed = find(env.roots, (h) => h.getAttribute('id') === 'steward-setting-speedLimit')
    assert.ok(speed, 'speedLimit input exists')
    change(env, speed, 'abc')
    click(env, buttonByText(env.roots, '保存设置'))
    await env.advance(80)
    const focused = env.document.activeElement
    assert.ok(focused, 'invalid field receives focus')
    assert.equal(focused.getAttribute('id'), 'steward-setting-speedLimit')
    assert.ok(focused.scrollCalls.length >= 1, 'focused field scrolled into view')
    const opts = focused.scrollCalls[focused.scrollCalls.length - 1]
    assert.equal(opts.behavior, reduced ? 'auto' : 'smooth', 'scroll behavior respects prefers-reduced-motion=' + reduced)
    assert.equal(opts.block, 'center')
    root.unmount()
    Date.now = env._realNow
  }
})

// ═══════════════════════════ task bar / feed ═══════════════════════════
function tasksBody(tasks, extra = {}) { return Object.assign({ ok: true, tasks }, extra) }
const COMPLETED = { id: 't1', status: 'completed', fileName: 'a.bin', folder: 'C:/downloads', filePath: 'C:/downloads/a.bin', url: 'https://example.com/a.bin', size: 10, received: 10 }

test('F-02 open-folder failure paths always surface a visible notice, clean timers and keep CSRF', async () => {
  const cases = [
    { name: 'HTTP non-ok', handler: () => Promise.resolve(jsonResponse({ ok: false, error: '无法打开文件夹：权限不足', errorCode: 'EACCES', csrfToken: 'tok-next' }, 500)), expect: /无法打开文件夹：权限不足/ },
    { name: 'HTTP 200 body.ok:false', handler: () => Promise.resolve(jsonResponse({ ok: false, error: '文件夹已被移动', csrfToken: 'tok-next' })), expect: /文件夹已被移动/ },
    { name: 'network rejection', handler: () => Promise.reject(new TypeError('Failed to fetch')), expect: /无法连接本地下载服务/ },
  ]
  for (const c of cases) {
    const env = createEnv()
    let openCalls = 0
    let openMode = c.handler
    env.fetchImpl = (url, init) => {
      const method = (init && init.method) || 'GET'
      if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([COMPLETED])))
      // The real request carries a query string (?what=file&id=...).
      if (url.indexOf('/dl-steward/open') === 0 && method === 'POST') { openCalls++; return openMode(url, init) }
      throw new Error('unexpected ' + method + ' ' + url)
    }
    const root = env.mount(env.t.TaskBarView)
    await SETTINGS_FLUSH(env)
    // expand the pill head, then the row's "更多" actions
    const head = find(env.roots, (h) => classHas(h, 'steward-fd-head'))
    assert.ok(head, c.name + ': pill head rendered')
    click(env, head)
    await SETTINGS_FLUSH(env)
    const more = buttonExact(env.roots, '更多')
    assert.ok(more, c.name + ': more button rendered')
    click(env, more)
    await SETTINGS_FLUSH(env)
    const folder = findAll(env.roots, (h) => h.type === 'button' && /文件夹|打开/.test(textOf(h)))[0]
    assert.ok(folder, c.name + ': open folder action available')
    click(env, folder)
    await SETTINGS_FLUSH(env)
    const notice = find(env.roots, (h) => h.getAttribute('data-notice') === 'true')
    assert.ok(notice, c.name + ': notice badge must be shown')
    // Any title in the visible notice that carries the actual failure reason
    // (the badge text is a single "!", so the reason must be exposed as a title
    // and/or visible text, not just a generic "!").
    const noticeTitle = find([notice], (h) => h.getAttribute('title') && c.expect.test(h.getAttribute('title')))
    assert.ok(noticeTitle, c.name + ': notice title carries reason')
    assert.match(noticeTitle.getAttribute('title'), c.expect, c.name + ': reason visible in title')
    assert.equal(env.postUnmountSetState, 0)
    // timer guard must be cleaned; no 12s/15s guard dangling after failure
    const longTimers = Array.from(env.timers.values()).filter((t) => t.ms >= 12000 && !t.interval)
    assert.deepEqual(longTimers.map((t) => t.ms), [], c.name + ': request guard timers cleaned up')
    // rememberSecurity still ran on the failing response: next POST carries rotated token
    if (c.name !== 'network rejection') {
      const before = openCalls
      // error notice should be dismissible and the second attempt must use tok-next
      click(env, folder)
      await SETTINGS_FLUSH(env)
      assert.equal(openCalls, before + 1, c.name + ': second open attempt issued')
      const lastOpen = env.fetches.filter((f) => f.url.indexOf('/dl-steward/open') === 0).pop()
      const token = lastOpen.init.headers && (lastOpen.init.headers['x-steward-csrf'] || lastOpen.init.headers['X-Steward-Csrf'])
      assert.equal(token, 'tok-next', c.name + ': CSRF token remembered from failing HTTP response')
    }
    root.unmount()
    Date.now = env._realNow
  }
})

test('F-03 first task GET failure with empty tasks shows compact visible error, retries automatically and manually', async () => {
  const env = createEnv()
  let mode = 'reject'
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') {
      if (mode === 'reject') return Promise.reject(new TypeError('Failed to fetch'))
      if (mode === 'empty') return Promise.resolve(jsonResponse(tasksBody([])))
      return Promise.resolve(jsonResponse(tasksBody([{ id: 't9', status: 'downloading', fileName: 'r.bin', size: 100, received: 10 }])))
    }
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.TaskBarView)
  // before first response there is no flash bar
  assert.equal(root.tree, null, 'initial loading renders nothing')
  await SETTINGS_FLUSH(env)
  assert.ok(root.tree !== null, 'first GET failure with no tasks must not return null')
  const status = find(env.roots, (h) => (h.getAttribute('role') === 'status' || h.getAttribute('role') === 'alert') && /下载服务不可用|无法连接本地下载服务|读取进度/.test(textOf(h)))
  assert.ok(status, 'visible accessible status error')
  assert.match(textOf(status), /无法连接本地下载服务|服务不可用|不可用/)
  const retryButton = buttonByText(env.roots, '重试')
  assert.ok(retryButton, 'manual retry button')
  assert.notEqual(retryButton.props.disabled, true, 'retry enabled')
  const failCount = () => env.fetches.filter((f) => f.url === '/dl-steward/tasks' && f.method === 'GET').length
  const firstCount = failCount()
  // persistent: survives transient notice expiry
  await env.advance(5000)
  assert.ok(root.tree !== null, 'error strip persists after notice timeout')
  assert.ok(buttonByText(env.roots, '重试'), 'retry still present after notice timeout')
  assert.ok(find(env.roots, (h) => /无法连接本地下载服务|服务不可用|不可用/.test(textOf(h)) && (h.getAttribute('role') === 'status' || h.getAttribute('role') === 'alert')), 'persistent accessible error remains')
  // background auto retry still runs
  await env.advance(8000)
  assert.ok(failCount() > firstCount, 'background poll continues retrying after first failure')
  // manual retry → success with task
  mode = 'task'
  const before = failCount()
  click(env, buttonByText(env.roots, '重试'))
  await SETTINGS_FLUSH(env)
  assert.ok(failCount() > before, 'manual retry issues GET immediately')
  assert.equal(findAll(env.roots, (h) => h.type === 'button' && textOf(h).includes('重试')).length, 0, 'error strip gone after success')
  // A collapsed pill shows only telemetry; expand it to see the task row.
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  assert.ok(find(env.roots, (h) => /r\.bin/.test(textOf(h))), 'task rendered after manual retry succeeds')
  root.unmount()
  Date.now = env._realNow
})

test('F-04 action failure reason stays visible until dismissed or a successful action', async () => {
  const env = createEnv()
  const task = { id: 't1', status: 'downloading', fileName: 'big.bin', size: 1000, received: 100, speed: 10, canPause: true, canCancel: true, canResume: false }
  let actionImpl = async () => jsonResponse({ ok: false, error: '无法暂停任务：磁盘繁忙', errorCode: 'EBUSY', errorAction: '请稍后重试' }, 500)
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([task])))
    if (url === '/dl-steward/tasks/action' && method === 'POST') return actionImpl(url, init)
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.TaskBarView)
  await SETTINGS_FLUSH(env)
  assert.equal(find(env.roots, (h) => h.getAttribute('data-notice') === 'true'), null, 'no notice flash during healthy load')
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  const pause = findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '暂停')[0]
  assert.ok(pause, 'pause action available')
  click(env, pause)
  await SETTINGS_FLUSH(env)
  const persistent = find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h)) && (h.getAttribute('role') === 'alert' || h.getAttribute('role') === 'status') && h.getAttribute('aria-live'))
  assert.ok(persistent, 'compact persistent error strip with reason and live role')
  assert.match(textOf(persistent), /无法暂停任务：磁盘繁忙/)
  assert.ok(find(env.roots, (h) => h.getAttribute('data-notice') === 'true'), 'transient notice badge also shown')
  // survives notice timeout
  await env.advance(6000)
  assert.equal(find(env.roots, (h) => h.getAttribute('data-notice') === 'true'), null, 'notice auto hides after 5s')
  const stillVisible = find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h)) && (h.getAttribute('role') === 'alert' || h.getAttribute('role') === 'status'))
  assert.ok(stillVisible, 'full reason remains visible after 5s')
  // still visible when pill collapsed
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  assert.ok(find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h)) && (h.getAttribute('role') === 'alert' || h.getAttribute('role') === 'status')), 'reason visible in collapsed pill')
  // dismiss button clears it
  const dismiss = find(env.roots, (h) => h.type === 'button' && /关闭错误|关闭提示|dismiss/i.test((h.getAttribute('aria-label') || '') + ' ' + (h.getAttribute('title') || '') + ' ' + classHas(h, 'steward-fd-pill-error-x')))
  assert.ok(dismiss, 'explicit dismiss button for persistent error')
  click(env, dismiss)
  await SETTINGS_FLUSH(env)
  assert.equal(find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h))), null, 'dismiss hides error')
  // second failure, then success clears
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  click(env, findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '暂停')[0])
  await SETTINGS_FLUSH(env)
  await env.advance(6000)
  assert.ok(find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h))), 'second failure visible again')
  actionImpl = async () => jsonResponse({ ok: true, tasks: [Object.assign({}, task, { status: 'paused', canPause: false, canResume: true })] })
  // expand head if collapsed, then More for paused row
  const expandAgain = find(env.roots, (h) => classHas(h, 'steward-fd-head') && h.getAttribute('aria-expanded') === 'false')
  if (expandAgain) { click(env, expandAgain); await SETTINGS_FLUSH(env) }
  const more2 = buttonExact(env.roots, '更多') || buttonExact(env.roots, '收起')
  if (more2 && textOf(more2).trim() === '更多') { click(env, more2); await SETTINGS_FLUSH(env) }
  const resume = findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '继续')[0]
  if (resume) {
    click(env, resume)
    await SETTINGS_FLUSH(env)
    assert.equal(find(env.roots, (h) => /无法暂停任务：磁盘繁忙/.test(textOf(h))), null, 'successful action clears persistent error')
  }
  root.unmount()
  Date.now = env._realNow
})

// ═══════════════════════════ F-05 ═══════════════════════════
test('F-05 task confirm dialog isolates background pill with inert/aria-hidden and restores on cancel/escape', async () => {
  const env = createEnv()
  const task = { id: 't1', status: 'downloading', fileName: 'big.bin', size: 1000, received: 100, speed: 10, folder: 'C:/dl', canPause: true, canCancel: true, canResume: false }
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([task])))
    if (url === '/dl-steward/tasks/action' && method === 'POST') return Promise.resolve(jsonResponse({ ok: true, tasks: [] }))
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.TaskBarView)
  await SETTINGS_FLUSH(env)
  const pill = () => find(env.roots, (h) => classHas(h, 'steward-fd-pill'))
  assert.ok(pill(), 'pill rendered')
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  const cancelBtn = findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '取消')[0]
  assert.ok(cancelBtn, 'cancel action available')
  click(env, cancelBtn)
  await SETTINGS_FLUSH(env)
  const dialog = find(env.roots, (h) => h.getAttribute('role') === 'alertdialog')
  assert.ok(dialog, 'confirm dialog shown')
  assert.equal(pill().getAttribute('inert') !== null || pill().inert === true, true, 'background pill is inert while modal open')
  assert.equal(pill().getAttribute('aria-hidden'), 'true', 'background pill aria-hidden while modal open')
  assert.equal(dialog.contains(pill()), false, 'dialog is not inside the hidden background')
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  const safe = findAll([dialog], (h) => h.type === 'button' && classHas(h, 'steward-fd-confirm-btn'))[0]
  assert.equal(env.document.activeElement, safe, 'initial focus on safe button')
  // Escape cancels, restores background semantics and focus
  dialog.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  env.flush()
  await SETTINGS_FLUSH(env)
  assert.equal(find(env.roots, (h) => h.getAttribute('role') === 'alertdialog'), null, 'dialog closed on Escape')
  assert.equal(pill().getAttribute('aria-hidden'), null, 'aria-hidden removed after close')
  assert.equal(pill().getAttribute('inert'), null, 'inert removed after close')
  // The inline Cancel button unmounts with the collapsed More panel; the
  // stable More trigger receives focus back instead (text is now 更多/收起).
  assert.ok(env.document.activeElement && /更多|收起|取消/.test(textOf(env.document.activeElement)), 'focus restored to originating control')
  assert.equal(env.fetches.filter((f) => f.url === '/dl-steward/tasks/action').length, 0, 'Escape does not perform action')
  // reopen and cancel via safe button
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  click(env, findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '取消')[0])
  await SETTINGS_FLUSH(env)
  assert.equal(pill().getAttribute('aria-hidden'), 'true')
  const safe2 = findAll(env.roots, (h) => h.type === 'button' && classHas(h, 'steward-fd-confirm-btn'))[0]
  click(env, safe2)
  await SETTINGS_FLUSH(env)
  assert.equal(find(env.roots, (h) => h.getAttribute('role') === 'alertdialog'), null)
  assert.equal(pill().getAttribute('aria-hidden'), null)
  assert.equal(pill().getAttribute('inert'), null)
  // unmount while dialog open also cleans up
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  click(env, findAll(env.roots, (h) => h.type === 'button' && textOf(h).trim() === '取消')[0])
  await SETTINGS_FLUSH(env)
  const pillHost = pill()
  assert.equal(pillHost.getAttribute('inert') !== null || pillHost.inert === true, true)
  root.unmount()
  assert.equal(pillHost.getAttribute('inert'), null, 'unmount cleans inert on detached node')
  assert.equal(pillHost.getAttribute('aria-hidden'), null, 'unmount cleans aria-hidden')
  Date.now = env._realNow
})

test('F-05b settings SSL confirm dialog isolates settings page and restores it', async () => {
  const env = createEnv()
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  // SSL verification is configured on the "网络与镜像" tab.
  click(env, buttonByText(env.roots, '网络与镜像'))
  await SETTINGS_FLUSH(env)
  const page = () => find(env.roots, (h) => h.getAttribute('data-steward-settings-page') === '1')
  const switches = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('role') === 'switch')
  const ssl = switches.find((sw) => sw.getAttribute('id') === 'steward-setting-verifySsl') || switches.find((sw) => /HTTPS|证书|校验/.test(textOf(sw)))
  assert.ok(ssl, 'SSL switch exists')
  click(env, ssl)
  await SETTINGS_FLUSH(env)
  const dialog = find(env.roots, (h) => h.getAttribute('role') === 'alertdialog')
  assert.ok(dialog, 'SSL confirm dialog shown')
  assert.equal(page().contains(dialog), false, 'dialog not nested inside hidden page container')
  assert.equal(page().getAttribute('inert') !== null || page().inert === true, true, 'settings page inert during confirm')
  assert.equal(page().getAttribute('aria-hidden'), 'true', 'settings page aria-hidden during confirm')
  assert.equal(env.document.activeElement, findAll([dialog], (h) => h.type === 'button')[0], 'safe action focused')
  click(env, findAll([dialog], (h) => h.type === 'button' && classHas(h, 'steward-fd-confirm-btn'))[0])
  await SETTINGS_FLUSH(env)
  assert.equal(find(env.roots, (h) => h.getAttribute('role') === 'alertdialog'), null)
  assert.equal(page().getAttribute('inert'), null, 'inert cleared after cancel')
  assert.equal(page().getAttribute('aria-hidden'), null, 'aria-hidden cleared after cancel')
  const switchesNow = findAll(env.roots, (h) => h.type === 'button' && h.getAttribute('role') === 'switch')
  const sslNow = switchesNow.find((sw) => sw.getAttribute('id') === 'steward-setting-verifySsl')
  assert.equal(sslNow.getAttribute('aria-checked'), 'true', 'verifySsl stays enabled after cancel')
  root.unmount()
  Date.now = env._realNow
})

// ═══════════════════════════ F-08 ═══════════════════════════
test('F-08 expanding more focuses an enabled button or falls back to the panel, never a disabled control', async () => {
  // active task, first panel button (pause) enabled → focus pause
  const env = createEnv()
  const task = { id: 't1', status: 'downloading', fileName: 'big.bin', size: 1000, received: 100, speed: 10, folder: 'C:/dl', canPause: true, canCancel: true, canResume: false }
  env.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([task])))
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root = env.mount(env.t.TaskBarView)
  await SETTINGS_FLUSH(env)
  click(env, find(env.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env)
  click(env, buttonExact(env.roots, '更多'))
  await SETTINGS_FLUSH(env)
  let panel = find(env.roots, (h) => classHas(h, 'steward-fd-more'))
  assert.ok(panel, 'more panel open')
  assert.equal(panel.getAttribute('tabindex'), '-1', 'panel is programmatically focusable fallback')
  assert.ok(env.document.activeElement && env.document.activeElement.type === 'button', 'enabled button focused when available')
  assert.notEqual(env.document.activeElement.props.disabled, true)
  assert.equal(textOf(env.document.activeElement).trim(), '暂停')
  assert.equal(env.document.activeElement.contains?.(panel) || panel.contains(env.document.activeElement), true, 'focused node inside panel')
  root.unmount()

  // busy task: pause (first) and cancel disabled → focus must skip to an enabled button
  const env2 = createEnv()
  env2.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([task])))
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root2 = env2.mount(env2.t.TaskBarView)
  await SETTINGS_FLUSH(env2)
  // mark busy through a real action click: action POST stays pending
  const pendingAction = deferred()
  env2.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([task])))
    if (url === '/dl-steward/tasks/action' && method === 'POST') return pendingAction.promise
    throw new Error('unexpected ' + method + ' ' + url)
  }
  click(env2, find(env2.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env2)
  const more2 = buttonExact(env2.roots, '更多')
  click(env2, more2)
  await SETTINGS_FLUSH(env2)
  // click pause → busy pause:t1, panel stays open with disabled 暂停
  click(env2, findAll(env2.roots, (h) => h.type === 'button' && textOf(h).trim() === '暂停')[0])
  await SETTINGS_FLUSH(env2)
  // collapse & re-open while pause still busy
  click(env2, buttonExact(env2.roots, '收起'))
  await SETTINGS_FLUSH(env2)
  click(env2, buttonExact(env2.roots, '更多'))
  await SETTINGS_FLUSH(env2)
  panel = find(env2.roots, (h) => classHas(h, 'steward-fd-more'))
  assert.ok(panel, 'panel re-opened while busy')
  const focused2 = env2.document.activeElement
  assert.ok(focused2 && focused2.type === 'button', 'busy state still focuses an enabled button')
  assert.notEqual(focused2.props.disabled, true, 'busy state never focuses disabled control')
  assert.ok(panel.contains(focused2), 'focused enabled button belongs to panel')
  assert.equal(textOf(focused2).trim(), '换源', 'first enabled control chosen, skipping disabled pause/cancel')
  pendingAction.resolve(jsonResponse({ ok: true, tasks: [Object.assign({}, task, { status: 'paused' })] }))
  await SETTINGS_FLUSH(env2)
  root2.unmount()

  // terminal task with its only action disabled → panel itself receives focus
  const env3 = createEnv()
  const done = { id: 't2', status: 'completed', size: 10, received: 10 }
  env3.fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET'
    if (url === '/dl-steward/tasks' && method === 'GET') return Promise.resolve(jsonResponse(tasksBody([done])))
    if (url === '/dl-steward/tasks/action' && method === 'POST') return new Promise(() => {})
    throw new Error('unexpected ' + method + ' ' + url)
  }
  const root3 = env3.mount(env3.t.TaskBarView)
  await SETTINGS_FLUSH(env3)
  click(env3, find(env3.roots, (h) => classHas(h, 'steward-fd-head')))
  await SETTINGS_FLUSH(env3)
  click(env3, buttonExact(env3.roots, '更多'))
  await SETTINGS_FLUSH(env3)
  click(env3, findAll(env3.roots, (h) => h.type === 'button' && textOf(h).trim() === '移除记录')[0])
  await SETTINGS_FLUSH(env3)
  // while remove pending, the only control is disabled; collapse & reopen should focus panel, not disabled button
  const more3 = env3.roots && find(env3.roots, (h) => h.type === 'button' && /更多|收起/.test(textOf(h).trim()))
  assert.ok(more3)
  if (textOf(more3).trim() === '收起') { click(env3, more3); await SETTINGS_FLUSH(env3) }
  const more3b = buttonExact(env3.roots, '更多')
  click(env3, more3b)
  await SETTINGS_FLUSH(env3)
  panel = find(env3.roots, (h) => classHas(h, 'steward-fd-more'))
  assert.ok(panel, 'terminal panel open')
  const disabledInside = findAll([panel], (h) => h.type === 'button')
  assert.ok(disabledInside.length > 0 && disabledInside.every((b) => b.props.disabled === true), 'all panel buttons disabled in terminal busy state')
  const focused3 = env3.document.activeElement
  assert.equal(focused3, panel, 'fallback focus moves to panel (tabIndex -1), not the disabled button')
  assert.equal(panel.getAttribute('tabindex'), '-1')
  root3.unmount()
  Date.now = env3._realNow
})

// v0.4.1 review regression: an HTTP error proves the local service answered.
// It must not light up the “本地服务不可用” outage state (only transport failures may).
test('SETTINGS-HTTP-01 invalid URL 400 keeps the local-service chip online and shows the validation reason', async () => {
  const env = createEnv()
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/tasks' && method === 'POST') return Promise.resolve(jsonResponse({ ok: false, error: '只支持 HTTP/HTTPS 下载链接', code: 'STEWARD_INVALID_ARGUMENT' }, 400))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  const chip = () => find(env.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.equal(chip().getAttribute('data-status'), 'online')
  const textarea = find(env.roots, (h) => classHas(h, 'steward-fd-textarea'))
  assert.ok(textarea, 'manual URL textarea rendered')
  change(env, textarea, 'ftp://example.invalid/not-allowed.bin')
  click(env, buttonByText(env.roots, '开始下载'))
  await SETTINGS_FLUSH(env)
  assert.equal(env.fetches.filter((f) => f.url === '/dl-steward/tasks' && f.method === 'POST').length, 1, 'the form sent the validation request')
  assert.equal(chip().getAttribute('data-status'), 'online', 'HTTP 400 must not be rendered as a local outage')
  assert.doesNotMatch(textOf(chip()), /不可用/)
  const alert = find(env.roots, (h) => h.getAttribute('role') === 'alert' && /只支持 HTTP\/HTTPS/.test(textOf(h)))
  assert.ok(alert, 'server validation reason stays visible in the form')
  root.unmount()
  Date.now = env._realNow
})

test('SETTINGS-HTTP-02 update-check HTTP failure still reports the error but keeps the service chip online', async () => {
  const env = createEnv()
  const root = mountSettingsWith(env, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/update-check' && method === 'GET') return Promise.resolve(jsonResponse({ ok: false, error: '更新服务暂时不可用' }, 502))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(env)
  const chip = () => find(env.roots, (h) => classHas(h, 'steward-fd-chip'))
  click(env, buttonByText(env.roots, '检测更新'))
  await SETTINGS_FLUSH(env)
  assert.equal(chip().getAttribute('data-status'), 'online', 'an answered update-check request proves the local service is reachable')
  assert.doesNotMatch(textOf(chip()), /不可用/)
  const alert = find(env.roots, (h) => h.getAttribute('role') === 'alert' && /更新服务暂时不可用/.test(textOf(h)))
  assert.ok(alert, 'update-check failure reason remains visible')
  root.unmount()
  Date.now = env._realNow
})

test('SETTINGS-HTTP-03 real transport failures in submit and update-check still mark the local service offline', async () => {
  for (const action of ['submit', 'update-check']) {
    const env = createEnv()
    const root = mountSettingsWith(env, (url, method) => {
      if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
      if (url === '/dl-steward/tasks' && method === 'POST') return Promise.reject(new TypeError('Failed to fetch'))
      if (url === '/dl-steward/update-check' && method === 'GET') return Promise.reject(new TypeError('Failed to fetch'))
      throw new Error('unexpected ' + method + ' ' + url)
    })
    await SETTINGS_FLUSH(env)
    const chip = () => find(env.roots, (h) => classHas(h, 'steward-fd-chip'))
    if (action === 'submit') {
      change(env, find(env.roots, (h) => classHas(h, 'steward-fd-textarea')), 'https://example.invalid/file.bin')
      click(env, buttonByText(env.roots, '开始下载'))
    } else {
      click(env, buttonByText(env.roots, '检测更新'))
    }
    await SETTINGS_FLUSH(env)
    assert.equal(chip().getAttribute('data-status'), 'offline', action + ': rejected fetch must mark offline')
    assert.match(textOf(chip()), /不可用/)
    root.unmount()
    Date.now = env._realNow
  }
})

test('SETTINGS-HTTP-04 settings load and save HTTP failures keep the local-service chip online and show the reason', async () => {
  const loadEnv = createEnv()
  const loadRoot = mountSettingsWith(loadEnv, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse({ ok: false, error: '磁盘不可读' }, 500))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(loadEnv)
  const loadChip = () => find(loadEnv.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.equal(loadChip().getAttribute('data-status'), 'online', 'a load HTTP failure proves the local service answered')
  assert.doesNotMatch(textOf(loadChip()), /不可用/)
  assert.ok(find(loadEnv.roots, (h) => h.getAttribute('role') === 'alert' && /磁盘不可读/.test(textOf(h))), 'load failure reason remains visible')
  loadRoot.unmount()
  Date.now = loadEnv._realNow

  const saveEnv = createEnv()
  const saveRoot = mountSettingsWith(saveEnv, (url, method) => {
    if (url === '/dl-steward/settings' && method === 'GET') return Promise.resolve(jsonResponse(settingsBody()))
    if (url === '/dl-steward/settings' && method === 'POST') return Promise.resolve(jsonResponse({ ok: false, error: '配置保存失败：只读文件系统' }, 500))
    throw new Error('unexpected ' + method + ' ' + url)
  })
  await SETTINGS_FLUSH(saveEnv)
  const chip = () => find(saveEnv.roots, (h) => classHas(h, 'steward-fd-chip'))
  assert.equal(chip().getAttribute('data-status'), 'online')
  change(saveEnv, find(saveEnv.roots, (h) => h.getAttribute('id') === 'steward-setting-maxConcurrent'), '5')
  click(saveEnv, buttonByText(saveEnv.roots, '保存设置'))
  await SETTINGS_FLUSH(saveEnv)
  assert.equal(saveEnv.fetches.filter((f) => f.url === '/dl-steward/settings' && f.method === 'POST').length, 1, 'the form sent the save request')
  assert.equal(chip().getAttribute('data-status'), 'online', 'a save HTTP failure must not be rendered as a local outage')
  assert.doesNotMatch(textOf(chip()), /不可用/)
  assert.ok(find(saveEnv.roots, (h) => h.getAttribute('role') === 'alert' && /配置保存失败/.test(textOf(h))), 'save failure reason remains visible')
  saveRoot.unmount()
  Date.now = saveEnv._realNow
})
