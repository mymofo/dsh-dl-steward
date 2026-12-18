import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager, normalizeTaskOrigin, redactDiagnosticText, redactDiagnosticUrl } from '../lib/downloader.js'

const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-audit-')); tempDirs.push(dir); return dir }
async function makeManager(root) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, requestTimeoutMs: 4000,
  })
}
async function listen(server) { await listenSafe(server); return 'http://127.0.0.1:' + server.address().port }
async function close(server) { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)) }

test('download origin is normalized, visible in snapshots and survives restart', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-length': 4 }); res.end('test') })
  const base = await listen(server)
  const root = await tempDir()
  const first = await makeManager(root)
  let id
  try {
    assert.deepEqual(normalizeTaskOrigin(), { kind: 'api', label: 'DSH / API' })
    assert.deepEqual(normalizeTaskOrigin({ kind: 'tool', label: ' 对话工具\nsteward_download ' }), { kind: 'tool', label: '对话工具 steward_download' })
    assert.equal(normalizeTaskOrigin({ kind: 'bad kind!', label: '' }).kind, 'badkind')
    const task = first.submit(base + '/origin.bin', { name: 'origin.bin', origin: { kind: 'plugin_manager', label: 'DSH 插件管理器' } })
    id = task.id
    const done = (await first.wait(id, 4000)).tasks[0]
    assert.equal(done.status, 'completed')
    assert.deepEqual(done.origin, { kind: 'plugin_manager', label: 'DSH 插件管理器' })
    assert.equal(first.get(id).origin.label, 'DSH 插件管理器')
    assert.equal(first.get(first.submit(base + '/default.bin', { name: 'default.bin' }).id).origin.kind, 'api')
    await first.flushState()
  } finally { first.dispose(); await close(server) }
  const second = await makeManager(root)
  try {
    const restored = second.get(id)
    assert.deepEqual(restored.origin, { kind: 'plugin_manager', label: 'DSH 插件管理器' })
    assert.deepEqual(second.get(second.list().find((item) => item.fileName === 'default.bin').id).origin, { kind: 'api', label: 'DSH / API' })
  } finally { second.dispose() }
})

test('diagnostic bundle redacts signed URLs, credentials, headers and local paths', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-length': 5 }); res.end('hello') })
  const base = await listen(server)
  const root = await tempDir()
  const manager = await makeManager(root)
  try {
    assert.equal(redactDiagnosticUrl('https://user:pass@example.com/a/file.tgz?token=SECRET#x'), 'https://example.com/…/file.tgz')
    assert.equal(redactDiagnosticText('failed https://e.test/p?q=SECRET in C:\\Users\\Alice\\private\\file.bin'), 'failed https://e.test/…/p in <local-path>')
    const task = manager.submit(base + '/artifact.bin?token=SECRET&sig=alsosecret', {
      name: 'artifact.bin', origin: { kind: 'tool', label: '对话工具 steward_download' },
      headers: ['Authorization: Bearer VERY-SECRET', 'X-Api-Key: HEADER-SECRET'],
    })
    const done = (await manager.wait(task.id, 4000)).tasks[0]
    assert.equal(done.status, 'completed')
    const bundle = manager.diagnosticBundle()
    const text = JSON.stringify(bundle)
    assert.equal(bundle.schema, 'dsh-dl-steward-diagnostics/v1')
    assert.equal(bundle.tasks[0].origin.kind, 'tool')
    assert.equal(bundle.tasks[0].id, task.id)
    for (const secret of ['SECRET', 'VERY-SECRET', 'HEADER-SECRET', root, manager.defaultDir, 'artifact.bin?']) assert.equal(text.includes(secret), false, 'bundle leaked ' + secret)
    assert.equal(text.includes('artifact.bin'), false)
    assert.equal(bundle.tasks[0].index, 1)
  } finally { manager.dispose(); await close(server) }
})

test('orphan partial scanner is confined to roots, spares tracked/resumable files, and cleanup respects age', async () => {
  const root = await tempDir()
  const manager = await makeManager(root)
  try {
    const dl = manager.defaultDir
    const nested = path.join(dl, 'nested', 'deep')
    await fsp.mkdir(nested, { recursive: true })
    const tracked = path.join(dl, 'tracked.steward.part')
    const orphan = path.join(nested, 'orphan.steward.part')
    const fresh = path.join(dl, 'fresh.steward.part')
    const unrelated = path.join(dl, 'orphan.steward.part.bak')
    await fsp.writeFile(tracked, 'keep me')
    await fsp.writeFile(orphan, 'old orphan')
    await fsp.writeFile(fresh, 'fresh orphan')
    await fsp.writeFile(unrelated, 'not a partial')
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
    await fsp.utimes(orphan, old, old)
    await fsp.utimes(tracked, old, old)
    const task = manager.createTask('https://example.invalid/tracked.bin', { name: 'tracked.bin' })
    task._partPath = tracked
    const list = manager.listOrphans()
    assert.deepEqual(list.map((x) => x.path).sort(), [fresh, orphan].sort())
    assert.equal(list.find((x) => x.path === orphan).size, 'old orphan'.length)
    const defaultClean = manager.cleanupOrphans()
    assert.deepEqual(defaultClean.removed.map((x) => x.path), [orphan])
    assert.equal(await fsp.stat(orphan).then(() => true, () => false), false)
    assert.equal(await fsp.stat(fresh).then(() => true, () => false), true)
    const forced = manager.cleanupOrphans({ minAgeMs: 0 })
    assert.deepEqual(forced.removed.map((x) => x.path), [fresh])
    assert.equal(forced.remaining, 0)
    assert.equal(await fsp.readFile(tracked, 'utf8'), 'keep me')
    assert.equal(await fsp.readFile(unrelated, 'utf8'), 'not a partial')
    assert.equal(await fsp.stat(tracked).then(() => true, () => false), true)
    assert.equal(await fsp.stat(unrelated).then(() => true, () => false), true)
  } finally { manager.dispose() }
})
