import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { analyzeCommand, guardToolCall, isDirectDownloadUrl } from '../lib/policy.js'
import { GHD_BROKER_SYMBOL, installPluginDownloadBroker } from '../lib/plugin-download-broker.js'
import { FILE_SAVE_CHANNEL, installDesktopTakeover } from '../lib/desktop-takeover.js'

const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
})

test('SEC: opaque artifact URLs and alternate binary formats are downloads; ordinary API/query requests stay native', () => {
  const downloads = [
    'https://example.org/api/artifact?id=123',
    'https://cdn.example.org/blob/abc?token=sig',
    'https://example.org/get?file=weights',
    'https://example.org/training/data.parquet',
    'https://example.org/training/data.npy',
    'https://example.org/checkpoint.tflite',
  ]
  for (const url of downloads) assert.equal(isDirectDownloadUrl(url), true, url)
  const ordinary = [
    'https://example.org/api/users?name=alice',
    'https://example.org/article?source=home',
    'https://example.org/export?download=0',
    'https://github.com/example/project/blob/main/src/app.ts',
  ]
  for (const url of ordinary) assert.equal(isDirectDownloadUrl(url), false, url)
})

test('SEC: guard blocks HttpClient, .NET sockets, Python low-level clients and dynamic Node network imports', () => {
  const cases = [
    String.raw`powershell -Command "$c=[System.Net.Http.HttpClient]::new(); $c.GetStringAsync('https://example.com/x').Result"`,
    String.raw`powershell -Command "$c=New-Object System.Net.Sockets.TcpClient('example.com',443)"`,
    String.raw`python -c "import http.client; c=http.client.HTTPSConnection('example.com'); c.request('GET','/x')"`,
    String.raw`python -c "import importlib; importlib.import_module('soc'+'ket')"`,
    String.raw`node -e "const m=process.getBuiltinModule('h'+'ttps'); m.get('https://example.com/x')"`,
    String.raw`node -e "globalThis['fetch']('https://example.com/x')"`,
  ]
  for (const command of cases) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.ok(guardToolCall({ name: 'pwsh', arguments: { command } }), command)
  }
})

test('SEC: guard does not flag harmless prose mentioning networking libraries', () => {
  const benign = [
    `Write-Output 'System.Net.Http.HttpClient is a class name'`,
    `python -c "print('requests and urllib3 are packages')"`,
    `node -e "console.log('socket.io is a library')"`,
  ]
  for (const command of benign) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
    assert.equal(guardToolCall({ name: 'pwsh', arguments: { command } }), undefined)
  }
})

test('SEC-01: broker roots are fixed at installation; arbitrary targets are rejected before submit', async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-broker-policy-'))
  tempDirs.push(base)
  const authorized = path.join(base, 'authorized')
  const registered = []
  const submitted = []
  const manager = {
    disposed: false,
    registerInternalRoot(folder) { registered.push(path.resolve(folder)); return path.resolve(folder) },
    submit(url, options) { submitted.push({ url, options }); throw new Error('REACHED_SUBMIT') },
  }
  const dispose = installPluginDownloadBroker(manager, { authorizedRoots: [authorized] })
  try {
    assert.deepEqual(registered, [authorized])
    const broker = globalThis[GHD_BROKER_SYMBOL]
    for (const to of [path.join(base, 'outside', 'evil.bin'), path.join(base, 'authorized-sibling', 'evil.bin'), base]) {
      await assert.rejects(broker.download({ url: 'https://example.com/payload.bin', to }), (error) => {
        assert.equal(error.code, 'GHD_BAD_DESTINATION')
        return true
      })
    }
    assert.equal(submitted.length, 0)
    await assert.rejects(broker.download({ url: 'https://example.com/payload.bin', to: path.join(authorized, 'nested', 'ok.bin') }), /REACHED_SUBMIT/)
    assert.equal(submitted.length, 1, 'allowed target proceeds to the normal downloader')
  } finally { dispose() }
})

test('SEC-01: default broker authorization is the DrawAI cache directory, not an arbitrary caller path', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-broker-default-'))
  tempDirs.push(base)
  const expected = path.join(base, 'drawai-cache')
  const old = process.env.DRAWAI_FFMPEG_DIR
  const registered = []
  try {
    process.env.DRAWAI_FFMPEG_DIR = expected
    const dispose = installPluginDownloadBroker({ disposed: false, registerInternalRoot(folder) { registered.push(path.resolve(folder)); return path.resolve(folder) } })
    assert.deepEqual(registered, [path.resolve(expected)])
    dispose()
  } finally {
    if (old === undefined) delete process.env.DRAWAI_FFMPEG_DIR
    else process.env.DRAWAI_FFMPEG_DIR = old
  }
})

test('SEC-07: desktop bridge only takes over trusted top-level loopback/file renderers', async () => {
  const handlers = new Map()
  let originalCalls = 0
  const original = async (event, value) => { originalCalls += 1; return { original: value } }
  handlers.set(FILE_SAVE_CHANNEL, original)
  const ipcMain = { _invokeHandlers: handlers, handle(channel, handler) { handlers.set(channel, handler) }, removeHandler(channel) { handlers.delete(channel) } }
  let submits = 0
  const manager = { submit() { submits += 1; return { id: 'never' } }, async wait() { return { timedOut: false, tasks: [] } } }
  const installed = installDesktopTakeover({ ipcMain, dialog: {}, BrowserWindow: { fromWebContents() { return {} } } }, manager)
  try {
    const handler = handlers.get(FILE_SAVE_CHANNEL)
    const value = { url: 'https://example.com/payload.bin', mode: 'saveAs' }
    for (const { senderFrame, sender } of [
      { senderFrame: { url: 'https://evil.example/app' }, sender: {} },
      { senderFrame: { url: 'http://127.0.0.1:8080/', parent: {} }, sender: {} },
      { senderFrame: null, sender: {} },
      { senderFrame: { url: 'file:///tmp/index.html' }, sender: { mainFrame: {} } },
    ]) {
      const out = await handler({ senderFrame, sender }, value)
      assert.equal(out.original, value)
    }
    assert.equal(submits, 0)
    assert.equal(originalCalls, 4)
  } finally { installed.dispose() }
})

test('REL-06: tasks wait recognizes skipped as terminal instead of waiting for a timeout', async () => {
  const { __testing } = await import('../index.js')
  let waited = false
  const skipped = { id: 'task-skipped', status: 'skipped', fileName: 'already-exists.bin', received: 0, size: 1 }
  const tool = __testing.createTasksTool({
    auditLedger: null,
    list: () => [skipped],
    get: (id) => (id === skipped.id ? skipped : null),
    async wait() { waited = true; return { timedOut: true, tasks: [skipped] } },
  })
  const result = await tool.execute({ action: 'wait', timeoutMs: 5000 })
  assert.equal(result.ok, true)
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.tasks, [])
  assert.equal(waited, false)
})
