import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { __testing, createTasksHandler } from '../index.js'
import { buildGuardReport, clearGuardReportCache, GUARD_CAPABILITY_LEVELS, GUARD_POSITIONING, probePreloadRuntime } from '../lib/guard-capabilities.js'

const { tasksPayload, settingsPayload, updateCheckFailureStatus, PRELOAD_PATH } = __testing
const EXPECTED_IDS = [
  'remote-download-takeover',
  'local-http-read-tool',
  'loopback-readonly-http',
  'node-runtime-network-guard',
  'outside-dsh-processes',
  'native-addon-network',
]

function assertReportShape(report) {
  assert.equal(typeof report.positioning, 'string')
  assert.ok(report.positioning.length > 0)
  assert.ok(Array.isArray(report.capabilities))
  assert.deepEqual(report.capabilities.map((c) => c.id), EXPECTED_IDS)
  for (const cap of report.capabilities) {
    assert.equal(typeof cap.title, 'string', cap.id)
    assert.ok(cap.title.length > 0, cap.id)
    assert.ok(GUARD_CAPABILITY_LEVELS.includes(cap.level), cap.id + ' level=' + cap.level)
    assert.equal(typeof cap.available, 'boolean', cap.id)
    assert.equal(typeof cap.reason, 'string', cap.id)
    assert.ok(cap.reason.length > 0, cap.id)
  }
}

test('guard report: runtime-informed shape with three levels and stable ids', () => {
  clearGuardReportCache()
  const report = buildGuardReport({
    runtime: { hook: 'tools.guard', localHttpTool: true },
    degradations: [],
    preloadPath: PRELOAD_PATH,
  })
  assertReportShape(report)
  assert.equal(report.positioning, GUARD_POSITIONING)
  const byId = Object.fromEntries(report.capabilities.map((c) => [c.id, c]))
  assert.equal(byId['remote-download-takeover'].level, 'guaranteed')
  assert.equal(byId['remote-download-takeover'].available, true)
  assert.match(byId['remote-download-takeover'].reason, /tools\.guard/)
  assert.equal(byId['local-http-read-tool'].level, 'guaranteed')
  assert.equal(byId['local-http-read-tool'].available, true)
  assert.equal(byId['loopback-readonly-http'].level, 'best-effort')
  assert.equal(byId['loopback-readonly-http'].available, true)
  assert.match(byId['loopback-readonly-http'].reason, /静态守卫实测/)
  assert.equal(byId['node-runtime-network-guard'].level, 'guaranteed')
  assert.equal(byId['node-runtime-network-guard'].available, true)
  assert.match(byId['node-runtime-network-guard'].reason, /实测 preload 已在 Node/)
  assert.equal(byId['outside-dsh-processes'].level, 'not-guaranteed')
  assert.equal(byId['outside-dsh-processes'].available, false)
  assert.equal(byId['native-addon-network'].level, 'not-guaranteed')
  assert.equal(byId['native-addon-network'].available, false)
})

test('guard report: missing hook registration and degradations are reported honestly', () => {
  const uninstalled = buildGuardReport({ runtime: null, preloadPath: PRELOAD_PATH })
  assertReportShape(uninstalled)
  const byId = Object.fromEntries(uninstalled.capabilities.map((c) => [c.id, c]))
  assert.equal(byId['remote-download-takeover'].available, false)
  assert.match(byId['remote-download-takeover'].reason, /尚未观察到工具守卫注册/)
  assert.equal(byId['local-http-read-tool'].available, false)
  assert.match(byId['local-http-read-tool'].reason, /工具未注册/)

  const degraded = buildGuardReport({
    runtime: { hook: 'pre-execute', localHttpTool: false },
    degradations: [
      { feature: 'tool pre-execute guard', message: 'boom-hook' },
      { feature: 'tools registration', message: 'boom-tools' },
    ],
    preloadPath: PRELOAD_PATH,
  })
  const degradedById = Object.fromEntries(degraded.capabilities.map((c) => [c.id, c]))
  assert.equal(degradedById['remote-download-takeover'].available, false)
  assert.match(degradedById['remote-download-takeover'].reason, /注册失败：boom-hook/)
  assert.equal(degradedById['local-http-read-tool'].available, false)
  assert.match(degradedById['local-http-read-tool'].reason, /boom-tools/)
})

test('guard report: invalid preload path marks the Node runtime guard unavailable with a reason', () => {
  const report = buildGuardReport({ runtime: { hook: 'tools.guard', localHttpTool: true }, preloadPath: PRELOAD_PATH.replace(/preload\.cjs$/, '__missing-preload__.cjs') })
  assertReportShape(report)
  const node = report.capabilities.find((c) => c.id === 'node-runtime-network-guard')
  assert.equal(node.available, false)
  assert.match(node.reason, /preload 文件不可读/)
  clearGuardReportCache()
  const probe = probePreloadRuntime('')
  assert.equal(probe.available, false)
  assert.match(probe.reason, /未提供 preload 路径/)
})

test('payloads: tasksPayload and settingsPayload expose the same guard contract', async () => {
  clearGuardReportCache()
  const manager = {
    list: () => [],
    revision: 3,
    pluginInfo: { name: 'dsh-dl-steward', version: '0.4.6' },
    guardRuntime: { hook: 'tools.guard', localHttpTool: true },
    takeoverDegradations: [],
  }
  const tasks = tasksPayload(manager, { csrfToken: 't' })
  assert.equal(tasks.ok, true)
  assertReportShape(tasks.guard)
  assert.equal(tasks.guard.capabilities[0].available, true)
  const settings = await settingsPayload(manager, 't')
  assert.equal(settings.ok, true)
  assertReportShape(settings.guard)
  assert.deepEqual(settings.guard, tasks.guard)
  const fallback = tasksPayload({ list: () => [], revision: 0, guardRuntime: null })
  assertReportShape(fallback.guard)
  assert.equal(fallback.guard.capabilities[0].available, false)
})

test('update-check status mapping follows structured error codes', () => {
  const mk = (code, statusCode) => Object.assign(new Error('x'), code ? { code } : {}, statusCode ? { statusCode } : {})
  assert.equal(updateCheckFailureStatus(mk('STEWARD_UPDATE_CHECK_TIMEOUT')), 504)
  assert.equal(updateCheckFailureStatus(mk('STEWARD_UPDATE_CHECK_UNAVAILABLE')), 503)
  for (const code of ['STEWARD_UPDATE_CHECK_NETWORK', 'STEWARD_UPDATE_CHECK_HTTP', 'STEWARD_UPDATE_CHECK_BAD_RESPONSE', 'STEWARD_UPDATE_CHECK_TOO_LARGE']) {
    assert.equal(updateCheckFailureStatus(mk(code)), 502, code)
  }
  // Structured update-check codes win over a raw upstream status; only
  // non-update-check errors with their own statusCode are passed through.
  assert.equal(updateCheckFailureStatus(mk('STEWARD_UPDATE_CHECK_HTTP', 429)), 502)
  assert.equal(updateCheckFailureStatus(mk('STEWARD_OTHER', 418)), 418)
  assert.equal(updateCheckFailureStatus(mk('STEWARD_UPDATE_CHECK_HTTP', 302)), 502)
  assert.equal(updateCheckFailureStatus(mk('SOMETHING_ELSE')), 500)
  assert.equal(updateCheckFailureStatus(new Error('plain')), 500)
  assert.equal(updateCheckFailureStatus(null), 500)
})

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

function getText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject)
  })
}

test('update-check endpoint: structured non-2xx failures and intact 200 success', async () => {
  const cases = [
    { error: Object.assign(new Error('更新服务暂时不可用'), { code: 'STEWARD_UPDATE_CHECK_UNAVAILABLE' }), status: 503, retryable: false },
    { error: Object.assign(new Error('timed out'), { code: 'STEWARD_UPDATE_CHECK_TIMEOUT' }), status: 504, retryable: true },
    { error: Object.assign(new Error('HTTP 429'), { code: 'STEWARD_UPDATE_CHECK_HTTP', statusCode: 429 }), status: 502, retryable: true },
    { error: Object.assign(new Error('bad response'), { code: 'STEWARD_UPDATE_CHECK_BAD_RESPONSE' }), status: 502, retryable: true },
    { error: new Error('plain failure'), status: 500, retryable: true },
  ]
  let next = null
  const server = await startServer(createTasksHandler({}, { updateService: { check: async () => { if (next) throw next; return { ok: true, status: 'up-to-date', currentVersion: '0.4.6' } } } }))
  try {
    const okResponse = await getText(server.base + '/dl-steward/update-check')
    assert.equal(okResponse.status, 200)
    assert.match(String(okResponse.headers['content-type']), /application\/json/)
    const okBody = JSON.parse(okResponse.body)
    assert.equal(okBody.ok, true)
    assert.equal(okBody.status, 'up-to-date')

    for (const item of cases) {
      next = item.error
      const response = await getText(server.base + '/dl-steward/update-check')
      assert.equal(response.status, item.status, item.error.code || item.error.message)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.status, 'error')
      assert.equal(body.error, item.error.message)
      assert.equal(body.errorCode, item.error.code || 'STEWARD_UPDATE_CHECK_FAILED')
      assert.equal(body.retryable, item.retryable)
      assert.equal(typeof body.currentVersion, 'string')
      assert.equal(typeof body.repositoryUrl, 'string')
      assert.equal(response.body.includes(item.error.stack), false)
    }
  } finally {
    await server.close()
  }
})

test('HTTP API: tasks and settings snapshots include guard without breaking existing fields', async () => {
  clearGuardReportCache()
  const manager = {
    list: () => [],
    revision: 0,
    pluginInfo: null,
    guardRuntime: { hook: 'tools.guard', localHttpTool: true },
    takeoverDegradations: [],
  }
  const server = await startServer(createTasksHandler(manager))
  try {
    const tasks = await getText(server.base + '/dl-steward/tasks')
    assert.equal(tasks.status, 200)
    const tasksBody = JSON.parse(tasks.body)
    assert.equal(tasksBody.ok, true)
    assert.deepEqual(tasksBody.tasks, [])
    assert.equal(typeof tasksBody.csrfToken, 'string')
    assertReportShape(tasksBody.guard)
    const settings = await getText(server.base + '/dl-steward/settings')
    assert.equal(settings.status, 200)
    const settingsBody = JSON.parse(settings.body)
    assert.equal(settingsBody.ok, true)
    assert.equal(typeof settingsBody.settings, 'object')
    assertReportShape(settingsBody.guard)
    assert.deepEqual(settingsBody.guard, tasksBody.guard)
  } finally {
    await server.close()
  }
})
