import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeCommand, guardToolCall, guardToolCallDetailed } from '../lib/policy.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const preload = path.join(root, 'lib', 'preload.cjs')
const runPreloaded = (code, extraEnv = {}) => spawnSync(process.execPath, [], {
  input: code,
  encoding: 'utf8',
  timeout: 15000,
  env: {
    ...process.env,
    NODE_OPTIONS: '--require=' + preload,
    STEWARD_DOWNLOAD_GUARD: '1',
    STEWARD_DOWNLOAD_GUARD_ACTIVE: '',
    ...extraEnv,
  },
})

test('guard: an unprovable Node script target is unexecuted on pwsh unless its runtime is proven', () => {
  const command = `node -e "const u=process.env.REMOTE_URL; fetch('http://127.0.0.1:8899/'); fetch(u)"`
  const result = analyzeCommand(command)
  assert.equal(result.blocked, true, JSON.stringify(result))
  assert.equal(result.kind, 'network-target-unverified')
  assert.equal(result.runtimeGuardRequired, true)
  assert.equal(result.localOnly, undefined)
  const denial = guardToolCall({ name: 'pwsh', arguments: { command } })
  assert.ok(denial)
  assert.equal(denial.info.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED')
  assert.match(denial.reason, /无法确认.*本次未执行/)
  assert.doesNotMatch(denial.reason, /拦截|下载命令|下载管家|交给下载/)
  const detailed = guardToolCallDetailed({ name: 'pwsh', arguments: { command } })
  assert.equal(detailed.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED')
})

test('guard: only the DSH PTC run_code surface may defer an unprovable Node target to preload', () => {
  const command = `const u=process.env.REMOTE_URL; fetch('http://127.0.0.1:8899/'); fetch(u)`
  assert.equal(analyzeCommand(command).blocked, true)
  assert.equal(analyzeCommand(command, { isProgram: true, runtimeGuarded: true }).runtimeGuardRequired, true)
  assert.equal(analyzeCommand(command, { isProgram: true, runtimeGuarded: true }).blocked, false)
  // run_code is the DSH PTC worker wrapped by installSubprocessGuard.
  assert.equal(guardToolCall({ name: 'run_code', arguments: { code: command } }), undefined)
  // CUA code execution is a separate worker and has been observed without the
  // preload. It must not inherit this exception just because it runs JS.
  for (const name of ['cua_run_code', 'pwsh', 'bash', 'terminal_send']) {
    const args = name === 'cua_run_code' ? { code: command } : (name === 'terminal_send' ? { text: command } : { command })
    const denial = guardToolCall({ name, arguments: args })
    assert.ok(denial, name + ' must remain unexecuted')
    assert.equal(denial.info.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED', name)
    assert.match(denial.reason, /无法确认.*本次未执行/, name)
    assert.doesNotMatch(denial.reason, /拦截|下载命令|下载管家|交给下载/, name)
  }
})

test('runtime: actual loopback targets pass even when a script builds URLs from arrays and environment', () => {
  const code = [
    "const http = require('node:http')",
    'const server = http.createServer((req, res) => {',
    "  res.writeHead(200, { 'content-type': 'application/json' })",
    '  res.end(JSON.stringify({ path: req.url }))',
    '})',
    "server.listen(0, '127.0.0.1', async () => {",
    '  try {',
    "    const base = 'http://127.0.0.1:' + server.address().port",
    "    const id = 'job-7'",
    "    const route = ['api', 'jobs', id].join('/')",
    "    process.env.DYNAMIC_TARGET = base + '/api/dynamic'",
    '    const first = await fetch(base + "/" + route)',
    '    const second = await fetch(process.env.DYNAMIC_TARGET)',
    "    process.stdout.write('RESULT:' + JSON.stringify({ first: { status: first.status, body: await first.json() }, second: { status: second.status, body: await second.json() } }))",
    '  } catch (error) {',
    "    process.stdout.write('ERROR:' + (error.code || '') + ':' + error.message)",
    '  } finally { server.close(); server.closeAllConnections?.() }',
    '})',
  ].join('\n')
  const result = runPreloaded(code)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith('RESULT:'), result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.slice(7)), {
    first: { status: 200, body: { path: '/api/jobs/job-7' } },
    second: { status: 200, body: { path: '/api/dynamic' } },
  })
})

test('runtime: a dynamically chosen remote target is stopped at the actual request and gets clear guidance', () => {
  const code = [
    "const target = process.env.DYNAMIC_REMOTE_TARGET",
    'const report = (error) => process.stdout.write("RESULT:" + JSON.stringify({ code: error.code, message: error.message }))',
    'try {',
    "  fetch(target).then(() => process.stdout.write('UNEXPECTED_SUCCESS')).catch(report)",
    '} catch (error) { report(error) }',
  ].join('\n')
  const result = runPreloaded(code, { DYNAMIC_REMOTE_TARGET: 'http://remote.invalid/payload.bin?token=PRIVATE_TOKEN' })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith('RESULT:'), result.stdout + result.stderr)
  const outcome = JSON.parse(result.stdout.slice(7))
  assert.equal(outcome.code, 'STEWARD_DOWNLOAD_BLOCKED')
  assert.match(outcome.message, /已拦截/)
  assert.match(outcome.message, /远程/)
  assert.match(outcome.message, /文件下载[\s\S]*steward_download/)
  assert.match(outcome.message, /web_fetch/)
  assert.equal(outcome.message.includes('PRIVATE_TOKEN'), false)
})

test('runtime: fetch does not inherit loopback permission across a redirect to a remote host', () => {
  const code = [
    "const http = require('node:http')",
    'let localHits = 0',
    'const server = http.createServer((req, res) => {',
    '  localHits += 1',
    "  res.writeHead(302, { location: 'http://remote.invalid/private.zip?token=REDIRECT_SECRET' })",
    '  res.end()',
    '})',
    "server.listen(0, '127.0.0.1', async () => {",
    "  const url = 'http://127.0.0.1:' + server.address().port + '/start'",
    '  try {',
    '    const response = await fetch(url)',
    "    process.stdout.write('RESULT:' + JSON.stringify({ reached: response.status }))",
    '  } catch (error) {',
    "    process.stdout.write('RESULT:' + JSON.stringify({ code: error.code, message: error.message, localHits }))",
    '  } finally { server.close(); server.closeAllConnections?.() }',
    '})',
  ].join('\n')
  const result = runPreloaded(code)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith('RESULT:'), result.stdout + result.stderr)
  const outcome = JSON.parse(result.stdout.slice(7))
  assert.equal(outcome.localHits, 1)
  assert.equal(outcome.code, 'STEWARD_DOWNLOAD_BLOCKED', JSON.stringify(outcome))
  assert.match(outcome.message, /remote\.invalid/)
  assert.equal(outcome.message.includes('REDIRECT_SECRET'), false)
})

test('runtime: local redirects remain usable and report the final URL', () => {
  const code = [
    "const http = require('node:http')",
    'const server = http.createServer((req, res) => {',
    "  if (req.url === '/start') { res.writeHead(302, { location: '/final?ok=1' }); res.end(); return }",
    "  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('LOCAL_FINAL')",
    '})',
    "server.listen(0, '127.0.0.1', async () => {",
    "  const base = 'http://127.0.0.1:' + server.address().port",
    '  try {',
    '    const response = await fetch(base + "/start")',
    "    process.stdout.write('RESULT:' + JSON.stringify({ status: response.status, body: await response.text(), url: response.url, ok: response.ok, redirected: response.redirected }))",
    '  } catch (error) {',
    "    process.stdout.write('ERROR:' + (error.code || '') + ':' + error.message)",
    '  } finally { server.close(); server.closeAllConnections?.() }',
    '})',
  ].join('\n')
  const result = runPreloaded(code)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith('RESULT:'), result.stdout + result.stderr)
  const outcome = JSON.parse(result.stdout.slice(7))
  assert.equal(outcome.status, 200)
  assert.equal(outcome.body, 'LOCAL_FINAL')
  assert.match(outcome.url, /^http:\/\/127\.0\.0\.1:\d+\/final\?ok=1$/)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.redirected, true)
})

test('runtime: a preloaded worker may spawn an inline Node child whose target is only known at runtime', () => {
  const child = [
    "const http = require('node:http')",
    'const server = http.createServer((req, res) => { res.writeHead(200); res.end(req.url) })',
    "server.listen(0, '127.0.0.1', async () => {",
    '  try {',
    "    const base = 'http://127.0.0.1:' + server.address().port",
    "    const target = ['api', 'jobs', 'job-9'].join('/')",
    '    const response = await fetch(base + "/" + target)',
    "    process.stdout.write('CHILD:' + response.status + ':' + await response.text())",
    '  } catch (error) {',
    "    process.stdout.write('CHILD_ERROR:' + (error.code || '') + ':' + error.message)",
    '  } finally { server.close(); server.closeAllConnections?.() }',
    '})',
  ].join('\n')
  const parent = [
    "const { spawnSync } = require('node:child_process')",
    'const result = spawnSync(process.execPath, ["-e", ' + JSON.stringify(child) + '], { encoding: "utf8" })',
    "process.stdout.write('PARENT:' + JSON.stringify({ status: result.status, error: result.error && result.error.code, stdout: result.stdout, stderr: result.stderr }))",
  ].join('\n')
  const result = runPreloaded(parent)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith('PARENT:'), result.stdout + result.stderr)
  const outcome = JSON.parse(result.stdout.slice(7))
  assert.equal(outcome.status, 0, JSON.stringify(outcome))
  assert.equal(outcome.error, undefined, JSON.stringify(outcome))
  assert.ok(outcome.stdout.startsWith('CHILD:200:/api/jobs/job-9'), JSON.stringify(outcome))
})
