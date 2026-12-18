import { listenSafe } from './helpers/safe-listen.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager, buildGitHubMirrorPlan, normalizeGithubMirrorPrefixes } from '../lib/downloader.js'
import { analyzeCommand, guardToolCallDetailed } from '../lib/policy.js'
import { resolveSafeTarget } from '../lib/security.js'

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tempDirs = []
test.after(async () => { for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) })
async function tempDir() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-regression-')); tempDirs.push(dir); return dir }
async function startServer(handler) {
  const server = http.createServer(handler)
  await listenSafe(server)
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}
async function makeManager(root, extra = {}) {
  const dl = path.join(root, 'downloads')
  await fsp.mkdir(dl, { recursive: true })
  return new DownloadManager({
    defaultDir: dl, stateDir: path.join(root, 'state'), allowPrivateNetwork: true,
    connections: 1, autoSpeedUp: false, minFreeBytes: 0, maxRetries: 1,
    multiConnectionMinSize: 1024 * 1024, minSegmentSize: 1024 * 1024,
    requestTimeoutMs: 6000, segmentStallMs: 4000, ...extra,
  })
}
function rangeResponse(req, res, buf) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
  if (!m) { res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes', etag: '"r1"' }); res.end(buf); return }
  const start = Number(m[1]); const end = m[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, Number(m[2]))
  res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'accept-ranges': 'bytes', etag: '"r1"' })
  res.end(buf.subarray(start, end + 1))
}
async function waitFor(predicate, timeoutMs = 8000, stepMs = 10) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = predicate()
    if (value) return value
    await delay(stepMs)
  }
  throw new Error('waitFor timed out')
}

test('github raw: mirror plan covers raw.githubusercontent.com and raw.github.com, not blob pages', () => {
  const prefixes = ['https://m1.example/', 'https://m2.example/base']
  const raw = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore'
  const normalized = normalizeGithubMirrorPrefixes(prefixes)
  assert.deepEqual(buildGitHubMirrorPlan(raw, prefixes), normalized.map((p) => p + raw).concat(raw))
  const legacyRaw = 'https://raw.github.com/github/gitignore/main/Node.gitignore'
  assert.deepEqual(buildGitHubMirrorPlan(legacyRaw, prefixes), normalized.map((p) => p + legacyRaw).concat(legacyRaw))
  assert.deepEqual(buildGitHubMirrorPlan('https://github.com/github/gitignore/blob/main/Node.gitignore', prefixes), [])
})

test('github raw: auto route uses a working mirror and never opens the poisoned raw host', async () => {
  const payload = Buffer.from('node_modules/\n.env\n*.log\n'.repeat(200))
  const original = 'https://raw.githubusercontent.com/example/repo/main/.gitignore'
  const unavailable = await startServer((_req, res) => res.end())
  const unavailableUrl = unavailable.url
  await unavailable.close()
  const seen = []
  const good = await startServer((req, res) => { seen.push(req.url); rangeResponse(req, res, payload) })
  const root = await tempDir()
  const manager = await makeManager(root, { githubMirrors: [unavailableUrl + '/', good.url + '/'] })
  try {
    const task = manager.submit(original, { name: 'raw-mirror.gitignore', sha256: sha(payload) })
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.verified, true)
    assert.equal(final.candidateCount, 3)
    assert.equal(final.candidateIndex, 0)
    assert.equal(final.diagnostics.routeSelection?.state, 'selected')
    assert.equal(final.diagnostics.routeHost, new URL(good.url).host)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
    assert.ok(seen.length >= 2)
    assert.ok(seen.every((url) => url === '/' + original))
  } finally { manager.dispose(); await good.close() }
})

test('security diagnosis: blocked DNS answers mention possible DNS pollution rather than only private sources', async () => {
  await assert.rejects(resolveSafeTarget('https://raw.githubusercontent.com/example/repo/main/file.txt', {
    allowPrivateNetwork: false, lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  }), (error) => {
    assert.equal(error.code, 'STEWARD_URL_BLOCKED')
    assert.match(error.action, /DNS 污染|DNS污染/)
    assert.match(error.message, /raw\.githubusercontent\.com/)
    return true
  })
})

test('guard: regex literals and adjacent quoted data in harmless node/powershell commands are not treated as program calls', () => {
  const harmless = [
    String.raw`node --input-type=module -e "const r=/ghd|dl-steward|download/i; console.log(r.test('status'))"`,
    `node -e "const keys=['gh'+'d','dl-steward']; console.log(keys.join(','))"`,
    `$j.entries | Where-Object { $_.name -match 'gh'+'d|dl-steward' }`,
    `Write-Output 'dl-steward: download status'`,
    `Write-Output 'GHD presence controls disableGhd and report status'`,
    "@'\nconst fs=require('node:fs');const s=fs.readFileSync('tests/cross-plugin-download.test.mjs','utf8');const i=s.indexOf(\"settings: GHD presence controls disableGhd\");console.log(s.slice(i-20,i+1800));\n'@ | node -",
  ]
  for (const command of harmless) {
    assert.equal(analyzeCommand(command).blocked, false, command + ' -> ' + JSON.stringify(analyzeCommand(command)))
    assert.equal(guardToolCallDetailed({ name: 'pwsh', arguments: { command } }), undefined, command)
  }
})

test('guard: actual network commands and process runners remain blocked', () => {
  const blocked = [
    'curl https://example.org/file.zip',
    `& 'curl' https://example.org/file.zip`,
    `node -e "require('child_process').execFileSync('curl',['https://example.org/file.zip'])"`,
    `python -c "import subprocess; subprocess.run(['curl','https://example.org/file.zip'])"`,
    `Invoke-WebRequest https://example.org/file.zip -OutFile file.zip`,
    `ghd add https://example.org/file.zip`,
    `ghd.exe probe https://example.org/file.zip`,
    `& 'ghd' add https://example.org/file.zip`,
  ]
  for (const command of blocked) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
  }
})

test('speed: paused tasks immediately report zero speed and no stale ETA', async () => {
  const payload = crypto.randomBytes(300 * 1024)
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'none', etag: '"pace-v1"' })
    let offset = 0
    const timer = setInterval(() => {
      if (res.destroyed || offset >= payload.length) { clearInterval(timer); if (!res.destroyed) res.end(); return }
      const end = Math.min(payload.length, offset + 8 * 1024)
      res.write(payload.subarray(offset, end)); offset = end
    }, 20)
    req.on('close', () => clearInterval(timer))
  })
  const root = await tempDir(); const manager = await makeManager(root)
  try {
    const task = manager.submit(srv.url + '/speed-clear.bin', { name: 'speed-clear.bin', sha256: sha(payload) })
    await waitFor(() => { const s = manager.get(task.id); return s && s.status === 'downloading' && s.speed > 0 && s.received < payload.length })
    const paused = manager.pause(task.id)
    assert.equal(paused.status, 'paused')
    assert.equal(paused.speed, 0)
    assert.equal(paused.eta, null)
    await delay(120)
    assert.equal(manager.get(task.id).speed, 0)
    assert.equal(manager.get(task.id).eta, null)
    manager.resume(task.id)
    const final = (await manager.wait(task.id, 15000)).tasks[0]
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.equal(final.speed, 0)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { manager.dispose(); await srv.close() }
})

test('speed: throttling accounts bytes before advancing progress, and resume never reports a rate above the limit', async () => {
  const initial = crypto.randomBytes(8 * 1024)
  const pieces = [crypto.randomBytes(8 * 1024), crypto.randomBytes(8 * 1024), crypto.randomBytes(32 * 1024), crypto.randomBytes(32 * 1024)]
  const payload = Buffer.concat([initial, ...pieces])
  const limit = 30 * 1000
  let resumeTimer = null
  const srv = await startServer((req, res) => {
    const range = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    if (!range) {
      res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', etag: '"burst-v1"' })
      res.write(initial)
      return
    }
    assert.equal(Number(range[1]), initial.length)
    res.writeHead(206, {
      'content-length': payload.length - initial.length,
      'content-range': `bytes ${initial.length}-${payload.length - 1}/${payload.length}`,
      'accept-ranges': 'bytes', etag: '"burst-v1"',
    })
    // The peer can deliver small pieces just after the throttle wait, followed by a much larger piece.
    // Progress/speed must be charged only after the pacing delay so this cannot create a fake burst.
    res.write(pieces[0])
    const timers = [
      setTimeout(() => { if (!res.destroyed) res.write(pieces[1]) }, 280),
      setTimeout(() => { if (!res.destroyed) res.write(pieces[2]) }, 560),
      setTimeout(() => { if (!res.destroyed) res.end(pieces[3]) }, 1700),
    ]
    resumeTimer = timers
    req.on('close', () => { for (const timer of timers) clearTimeout(timer) })
  })
  const root = await tempDir(); const manager = await makeManager(root, { speedLimit: limit })
  try {
    const task = manager.submit(srv.url + '/resume-burst.bin', { name: 'resume-burst.bin', sha256: sha(payload) })
    await waitFor(() => manager.get(task.id).received >= initial.length)
    const paused = manager.pause(task.id)
    assert.equal(paused.speed, 0)
    await delay(100)
    assert.equal(manager.get(task.id).status, 'paused')
    manager.resume(task.id)
    let peak = 0
    let final = null
    const until = Date.now() + 15000
    while (Date.now() < until) {
      const snapshot = manager.get(task.id)
      if (snapshot.status === 'downloading') peak = Math.max(peak, snapshot.speed)
      if (['completed', 'failed', 'cancelled'].includes(snapshot.status)) { final = snapshot; break }
      await delay(10)
    }
    assert.ok(final, 'download should reach a terminal state')
    assert.equal(final.status, 'completed', JSON.stringify(final))
    assert.ok(peak <= limit, `reported peak ${peak} B/s must not exceed ${limit} B/s`)
    assert.deepEqual(await fsp.readFile(final.filePath), payload)
  } finally { if (resumeTimer) for (const timer of resumeTimer) clearTimeout(timer); manager.dispose(); await srv.close() }
})
