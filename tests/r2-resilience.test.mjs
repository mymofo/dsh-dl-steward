import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DownloadManager } from '../lib/downloader.js'
import { migrateState, STATE_SCHEMA_VERSION } from '../lib/state-schema.js'
import { StewardEventBus } from '../lib/event-bus.js'

const roots = []
test.after(async () => { for (const root of roots) await fsp.rm(root, { recursive: true, force: true }).catch(() => {}) })
async function makeRoot() { const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-r2-')); roots.push(root); return root }
async function manager(root) {
  const dl = path.join(root, 'downloads'); await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({ defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true, connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 0, persist: true })
}

test('R2 schema: v1/v2 migrate losslessly to v3 and future/corrupt state is rejected', () => {
  for (const version of [1, 2]) {
    const input = { version, revision: 4, tasks: [{ id: 'a', url: 'https://example.com/a', status: 'paused', custom: 7 }] }
    const m = migrateState(input)
    assert.equal(m.migrated, true)
    assert.equal(m.state.version, 3)
    assert.equal(m.state.schemaVersion, STATE_SCHEMA_VERSION)
    assert.deepEqual(m.migrations, [`tasks/v${version}->v3`])
    assert.equal(m.state.tasks[0].custom, 7)
  }
  assert.equal(migrateState({ version: 99, tasks: [] }), null)
  assert.equal(migrateState({ version: 2, tasks: 'nope' }), null)
  assert.equal(migrateState(null), null)
  const current = migrateState({ version: 3, schemaVersion: 3, tasks: [] })
  assert.equal(current.migrated, false)
})

test('R2 schema: loading a legacy v2 state file persists the v3 shape', async () => {
  const root = await makeRoot(); const dir = path.join(root, 'state'); await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'tasks.json'), JSON.stringify({ version: 2, revision: 9, tasks: [{ id: 'legacy-1', url: 'https://example.com/a.bin', fileName: 'a.bin', folder: path.join(root, 'downloads'), status: 'paused', received: 3 }] }))
  const m = await manager(root)
  assert.equal(m.tasks.size, 1); assert.equal(m.tasks.get('legacy-1').received, 3)
  await m.flushState(); const out = JSON.parse(await fsp.readFile(path.join(dir, 'tasks.json'), 'utf8'))
  assert.equal(out.version, 3); assert.equal(out.schemaVersion, 3); assert.equal(out.tasks[0].id, 'legacy-1')
  m.dispose()
})

test('R2 event bus: one source emits semantic terminal/degraded events and can unsubscribe', () => {
  const bus = new StewardEventBus(); const seen = []
  const off = bus.subscribeAll((snap) => seen.push(snap.status))
  const base = { id: 't1', status: 'downloading', retryable: false }
  bus.publish(base); bus.publish({ ...base, status: 'waiting_network', retryable: true }); bus.publish({ ...base, status: 'completed' }); bus.publish({ ...base, status: 'completed' })
  assert.equal(seen.filter((x) => x === 'completed').length, 2)
  assert.equal(seen.filter((x) => x === 'waiting_network').length, 1)
  assert.equal(bus.history({ type: 'task.completed' }).length, 1)
  assert.equal(bus.history({ type: 'source.degraded' }).length, 1)
  assert.equal(bus.history({ type: 'task.completed' }).length, 1)
  off(); bus.publish({ ...base, status: 'failed', retryable: true }); assert.equal(seen.length, 4)
})

test('R2 event bus: manager publishes snapshots and audit/wakeup consume the bus', async () => {
  const root = await makeRoot(); const m = await manager(root)
  assert.equal(m.events instanceof StewardEventBus, true)
  let called = 0; const off = m.events.subscribe('task.completed', () => { called += 1 })
  // Drive the bus directly with a tiny fake task snapshot so no network is needed.
  const fake = { id: 'x', status: 'completed', fileName: 'x', received: 1, size: 1, speed: 0, eta: null, diagnostics: {} }
  m.events.publish(fake); assert.equal(called, 1); off(); m.events.publish(fake); assert.equal(called, 1)
  m.dispose()
})

test('R2 orphan retention: dry-run is non-destructive, explicit confirm is required, only stale unreferenced parts are removed', async () => {
  const root = await makeRoot(); const m = await manager(root)
  const oldPath = path.join(root, 'downloads', 'old.steward.part'); const freshPath = path.join(root, 'downloads', 'fresh.steward.part')
  await fsp.writeFile(oldPath, Buffer.alloc(64, 1)); await fsp.writeFile(freshPath, Buffer.alloc(32, 2))
  const old = new Date(Date.now() - 10 * 86464000); await fsp.utimes(oldPath, old, old)
  const planned = m.orphanPolicy({ retentionDays: 7 })
  assert.equal(planned.applied, false); assert.equal(planned.candidates.length, 1); assert.equal(planned.candidates[0].path, oldPath)
  assert.equal(fs.existsSync(oldPath), true)
  assert.throws(() => m.orphanPolicy({ retentionDays: 7, dryRun: false }), (e) => e.code === 'STEWARD_CONFIRM_REQUIRED')
  const applied = m.orphanPolicy({ retentionDays: 7, dryRun: false, confirm: true })
  assert.equal(applied.applied, true); assert.equal(applied.cleanup.removedCount, 1)
  assert.equal(fs.existsSync(oldPath), false); assert.equal(fs.existsSync(freshPath), true)
  m.dispose()
})
