// v0.4.1 review regression: a junction/symlink as defaultDir must not escape
// the explicitly authorized download roots during settings validation.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { validateSettingsPatch } from '../lib/settings.js'

const roots = []
const TEST_BASE = process.platform === 'win32' && fs.existsSync('D:/AI/Deepseek/work/test')
  ? path.join('D:/AI/Deepseek/work/test', 'dl-steward-0.4.1-settings-tmp')
  : os.tmpdir()

async function tempRoot() {
  await fsp.mkdir(TEST_BASE, { recursive: true })
  const root = await fsp.mkdtemp(path.join(TEST_BASE, 'case-'))
  roots.push(root)
  return root
}
test.after(async () => { for (const root of roots) await fsp.rm(root, { recursive: true, force: true }).catch(() => {}) })

const pathKey = (p) => path.resolve(p).toLowerCase()
function managerFor(allowedRoot, defaultDir = allowedRoot) {
  return {
    defaultDir, allowedRoots: [allowedRoot], _pathKey: pathKey,
    maxConcurrent: 3, connections: 8, autoSpeedUp: true, maxRetries: 1, requestTimeoutMs: 30000,
    hfMirror: '', githubMirrors: [], githubAutoSelect: true, conflictPolicy: 'keepBoth',
  }
}

test('SETTINGS-JUNCTION rejects a defaultDir junction whose target is outside the authorized root', async (t) => {
  const root = await tempRoot()
  const allowed = path.join(root, 'allowed')
  const outside = path.join(root, 'outside')
  const link = path.join(allowed, 'escape')
  await fsp.mkdir(allowed, { recursive: true })
  await fsp.mkdir(outside, { recursive: true })
  try {
    await fsp.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.diagnostic(`directory links unavailable: ${error.code || error.message}`)
    return
  }
  const manager = managerFor(allowed)
  assert.throws(
    () => validateSettingsPatch(manager, { defaultDir: link, allowedRoots: [allowed] }),
    /默认下载目录必须位于允许写入的根目录内/,
  )
  assert.throws(
    () => validateSettingsPatch(manager, { defaultDir: path.join(link, 'future', 'child'), allowedRoots: [allowed] }),
    /默认下载目录必须位于允许写入的根目录内/,
  )
  // Explicitly authorizing the resolved target is a legitimate configuration.
  const explicit = validateSettingsPatch(manager, { defaultDir: outside, allowedRoots: [link] })
  assert.equal(pathKey(explicit.allowedRoots[0]), pathKey(outside))
  assert.equal(pathKey(explicit.defaultDir), pathKey(outside))
})

test('SETTINGS-JUNCTION still permits a not-yet-created defaultDir under an existing allowed root', async () => {
  const root = await tempRoot()
  const allowed = path.join(root, 'allowed')
  await fsp.mkdir(allowed, { recursive: true })
  const target = path.join(allowed, 'not-created-yet', 'child')
  const next = validateSettingsPatch(managerFor(allowed), { defaultDir: target, allowedRoots: [allowed] })
  assert.equal(pathKey(next.defaultDir), pathKey(target))
  assert.equal(pathKey(next.allowedRoots[0]), pathKey(allowed))
  assert.equal(fs.existsSync(target), false, 'validation must not create the directory')
})
