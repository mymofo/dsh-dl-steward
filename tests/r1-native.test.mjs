import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const mod = await import(pathToFileURL(path.join(root, 'lib', 'agent-wakeup.js')).href)
const index = await import(pathToFileURL(path.join(root, 'index.js')).href)

function fakeManager(tasks = []) {
  const m = new EventEmitter()
  m.tasks = new Map(tasks.map((t) => [t.id, t]))
  m.get = (id) => m.tasks.get(id) || null
  m.list = () => Array.from(m.tasks.values())
  m.submitted = []
  m.submit = (url, options) => {
    const task = {
      id: 'task-' + (m.submitted.length + 1),
      url,
      fileName: path.basename(new URL(url).pathname) || 'download.bin',
      status: 'queued',
      received: 0,
      size: 1000,
      speed: 0,
      connections: 8,
      activeConnections: 0,
      progress: 0,
      origin: options.origin,
      diagnostics: { stage: 'queued' },
    }
    m.submitted.push({ url, options })
    m.tasks.set(task.id, task)
    return task
  }
  return m
}

function fakeAgent(sessionVersion, status = 'idle') {
  const calls = []
  return {
    calls,
    status,
    ...(sessionVersion === undefined ? {} : { session: { header: { version: sessionVersion } } }),
    followup(message) { calls.push(message) },
  }
}

test('R1 wakeup: completed task wakes its agent once with a concise message', () => {
  const manager = fakeManager()
  const agent = fakeAgent()
  const wake = new mod.AgentWakeup(manager)
  assert.equal(wake.watch('t1', { agent }).watched, true)
  manager.emit('task', { id: 't1', fileName: 'report.pdf', status: 'downloading', progress: 40 })
  assert.equal(agent.calls.length, 0)
  const done = {
    id: 't1', fileName: 'report.pdf', status: 'completed', size: 2048, received: 2048,
    progress: 100, verified: true, filePath: 'D:\\Downloads\\report.pdf',
    diagnostics: { transportMode: 'single_connection' },
  }
  manager.emit('task', done)
  manager.emit('task', done)
  assert.equal(agent.calls.length, 1)
  const message = agent.calls[0]
  assert.equal(message.role, 'user')
  assert.match(message.id, /^steward-wake-/)
  assert.deepEqual(message.content.map((block) => block.type), ['text'])
  // Session V4 rejects the retired { kind: 'plugin', plugin } wrapper; the
  // wakeup must carry this plugin's producer-owned kind (unknown version → current shape).
  assert.deepEqual(message.source, { kind: 'plugin:dsh-dl-steward' })
  assert.match(message.content[0].text, /下载管家/)
  assert.match(message.content[0].text, /已完成/)
  assert.match(message.content[0].text, /report\.pdf/)
  assert.match(message.content[0].text, /t1/)
  assert.match(message.content[0].text, /SHA-256/)
  assert.match(message.content[0].text, /D:\\Downloads\\report\.pdf/)
  wake.dispose()
  manager.emit('task', { ...done, id: 't2' })
  assert.equal(agent.calls.length, 1)
})

test('R1 wakeup: source kind is producer-owned on V4 sessions and legacy only on pre-V4', () => {
  const done = { id: 't4', fileName: 'setup.exe', status: 'completed', size: 10, received: 10 }
  for (const [version, expected] of [
    [4, { kind: 'plugin:dsh-dl-steward' }],
    [5, { kind: 'plugin:dsh-dl-steward' }],
    [undefined, { kind: 'plugin:dsh-dl-steward' }],
    [3, { kind: 'plugin', plugin: 'dsh-dl-steward' }],
    [2, { kind: 'plugin', plugin: 'dsh-dl-steward' }],
  ]) {
    const manager = fakeManager()
    const agent = fakeAgent(version)
    const wake = new mod.AgentWakeup(manager)
    wake.watch('t4', { agent })
    manager.emit('task', done)
    assert.equal(agent.calls.length, 1)
    assert.deepEqual(agent.calls[0].source, expected, 'session version ' + version)
    if (expected.kind !== 'plugin') {
      assert.equal(agent.calls[0].source.plugin, undefined, 'no retired plugin field on V4')
    }
    wake.dispose()
  }
})

test('R1 wakeup: waiting_network raises needs-source once, later completion still wakes', () => {
  const manager = fakeManager()
  const agent = fakeAgent()
  const wake = new mod.AgentWakeup(manager)
  wake.watch('t2', { agent })
  const waiting = { id: 't2', fileName: 'model.gguf', status: 'waiting_network', error: '网络暂不可用', diagnostics: {} }
  manager.emit('task', waiting)
  manager.emit('task', waiting)
  assert.equal(agent.calls.length, 1)
  assert.match(agent.calls[0].content[0].text, /需要处理/)
  assert.match(agent.calls[0].content[0].text, /换源/)
  manager.emit('task', { id: 't2', fileName: 'model.gguf', status: 'completed', size: 100, received: 100, filePath: 'D:\\Downloads\\model.gguf' })
  assert.equal(agent.calls.length, 2)
  assert.match(agent.calls[1].content[0].text, /已完成/)
  wake.dispose()
})

test('R1 wakeup: failed task with source error asks for a new source; followup failures stay isolated', () => {
  const manager = fakeManager()
  const messages = []
  const agent = { status: 'idle', followup(m) { messages.push(m); throw new Error('session closed') } }
  const wake = new mod.AgentWakeup(manager)
  wake.watch('t3', { agent })
  assert.doesNotThrow(() => manager.emit('task', {
    id: 't3', fileName: 'thing.bin', status: 'failed', errorCode: 'STEWARD_HTTP_NOT_FOUND',
    error: 'HTTP 404', errorAction: '更换来源', diagnostics: {},
  }))
  assert.equal(messages.length, 1)
  assert.match(messages[0].content[0].text, /需要换源/)
  assert.match(messages[0].content[0].text, /thing\.bin/)
  assert.equal(wake.stats.failed, 1)
  wake.dispose()
})

test('R1 summary: one line carries active count, furthest task, aggregate speed and stage', () => {
  const tasks = [
    { id: 'a', fileName: 'model.gguf', status: 'downloading', progress: 30, speed: 1024, diagnostics: { stage: 'downloading' } },
    { id: 'b', fileName: 'large.zip', status: 'downloading', progress: 72, speed: 2048, diagnostics: { stage: 'downloading' } },
    { id: 'c', fileName: 'done.pdf', status: 'completed', progress: 100, speed: 0, diagnostics: {} },
    { id: 'd', fileName: 'offline.pkg', status: 'waiting_network', progress: 10, speed: 0, diagnostics: {} },
  ]
  const line = mod.buildTaskSummary(tasks)
  assert.equal(line.includes('\n'), false)
  assert.match(line, /2 个任务进行中/)
  assert.match(line, /large\.zip/)
  assert.match(line, /72%/)
  assert.match(line, /3\.0 KB\/s/)
  assert.match(line, /等待网络/)
})

test('R1 wakeup: an active agent never receives queued completion notifications', () => {
  const manager = fakeManager()
  const agent = fakeAgent(undefined, 'running')
  const wake = new mod.AgentWakeup(manager)
  assert.equal(wake.watch('t5', { agent }).watched, true)
  manager.emit('task', {
    id: 't5', fileName: 'archive.zip', status: 'completed', size: 2048, received: 2048,
    progress: 100, filePath: 'D:\\Downloads\\archive.zip', diagnostics: {},
  })
  assert.equal(agent.calls.length, 0)
  assert.equal(wake.stats.delivered, 0)
  assert.equal(wake.stats.suppressed, 1)
  // Unknown status is treated conservatively too: never risk a queued message.
  const unknown = fakeAgent()
  delete unknown.status
  wake.watch('t6', { agent: unknown })
  manager.emit('task', { id: 't6', fileName: 'other.zip', status: 'waiting_network', diagnostics: {} })
  assert.equal(unknown.calls.length, 0)
  assert.equal(wake.stats.suppressed, 2)
  wake.dispose()
})

test('R1 download tool: completion notifications are opt-in and only an explicit wake:true watches', async () => {
  const manager = fakeManager()
  const watched = []
  const wakeup = { watch(id, options) { watched.push({ id, agent: options.agent }); return { watched: true } } }
  const tool = index.createDownloadTool(manager, { wakeup })
  const agent = fakeAgent()
  const first = await tool.execute({ urls: ['https://example.com/a.bin'] }, { agent })
  assert.equal(first.ok, true)
  assert.equal(watched.length, 0)
  const second = await tool.execute({ urls: ['https://example.com/b.bin'], wake: true }, { agent })
  assert.equal(second.ok, true)
  assert.equal(watched.length, 1)
  assert.equal(watched[0].agent, agent)
  const third = await tool.execute({ urls: ['https://example.com/c.bin'], wake: false }, { agent })
  assert.equal(third.ok, true)
  assert.equal(watched.length, 1)
  assert.match(tool.parameters.properties.wake.description, /完成/)
  assert.match(tool.parameters.properties.wake.description, /默认不/)
})

test('R1 tasks tool: summary action exposes the compact status line', async () => {
  const manager = fakeManager([{ id: 'run', fileName: 'big.iso', status: 'downloading', progress: 50, speed: 4096, diagnostics: { stage: 'downloading' } }])
  const tool = index.createTasksTool(manager)
  assert.ok(tool.parameters.properties.action.enum.includes('summary'))
  const value = await tool.execute({ action: 'summary' })
  assert.equal(value.ok, true)
  assert.match(value.summary, /big\.iso/)
  const rendered = tool.output.render({ action: 'summary' }, value)[0].text
  assert.equal(rendered, value.summary)
})
