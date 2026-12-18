import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listenSafe } from './helpers/safe-listen.mjs'
import { DownloadManager } from '../lib/downloader.js'
import { buildSpeedReceipt, formatSpeedReceipt } from '../lib/explain.js'
import { runDoctor, formatDoctor, probeUrl, formatProbe, buildProbeCandidates } from '../lib/operations.js'
import { createTasksTool } from '../index.js'
import { EventEmitter } from 'node:events'
import { AuditLedger, formatAudit } from '../lib/audit-ledger.js'

test('提速回执记录基线、逐轮净增益、失败轮、尾段与429冷却', () => {
  const d = {
    accelerationState: 'accepted', autoSpeedUpActive: true, sourceAuthority: 'cdn.example.test',
    verifiedSpeedUps: 36, acceptedSpeedProbes: 2, speedUpStoppedReason: 'max_connections_reached',
    tailHedges: 3, tailHedgeWins: 2, stabilityDeferrals: 4,
    lastStabilityCheck: { bytesPerSec: 1000000, relativeDeviation: 0.08, stable: true, threshold: 0.15 },
    speedProbeHistory: [
      { baselineWorkers: 8, addedConnections: 4, baselineBytesPerSec: 1000000, observedBytesPerSec: 1040000, speedGainRatio: 0.04, requiredGainRatio: 0.09, accepted: false, reason: 'gain_below_required' },
      { baselineWorkers: 8, addedConnections: 12, baselineBytesPerSec: 1000000, observedBytesPerSec: 1600000, speedGainRatio: 0.6, requiredGainRatio: 0.2, accepted: true, reason: 'net_gain_verified' },
      { baselineWorkers: 20, addedConnections: 24, baselineBytesPerSec: 1600000, observedBytesPerSec: 2800000, speedGainRatio: 0.75, requiredGainRatio: 0.25, accepted: true, reason: 'net_gain_verified' },
    ],
    completionProof: { integrity: { algorithm: 'sha512', source: 'npm', verified: true } },
  }
  const receipt = buildSpeedReceipt({ diagnostics: d }, { host: 'cdn.example.test', rateLimited429: 2, cooldownUntil: 5000, last429At: 1000 })
  assert.equal(receipt.schema, 'dsh-dl-steward-speed-receipt/v1')
  assert.equal(receipt.rounds.length, 3)
  assert.equal(receipt.result.verifiedAddedConnections, 36)
  const text = formatSpeedReceipt(receipt).join('\n')
  assert.match(text, /基线：976\.6 KB\/s.*偏差 8%.*稳定/)
  assert.match(text, /第 1 轮：8 → 12 连接；976\.6 KB\/s → 1015\.6 KB\/s.*实测 \+4%.*要求 \+9%.*未通过/)
  assert.match(text, /第 2 轮：8 → 20 连接；976\.6 KB\/s → 1\.5 MB\/s.*实测 \+60%.*要求 \+20%.*通过/)
  assert.match(text, /已证实净增益 2 轮.*累计确认新增 36/)
  assert.match(text, /停止原因：已达并发上限/)
  assert.match(text, /有界对冲 3 次.*接管 2 次/)
  assert.match(text, /HTTP 429 2 次/)
  assert.match(text, /sha512.*npm.*校验通过/)
})

test('doctor 只读检查环境、可写目录、授权根和磁盘，不泄漏代理值', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-doctor-'))
  const manager = new DownloadManager({ defaultDir: dir, allowedRoots: [dir], connections: 8, autoSpeedUp: true, allowPrivateNetwork: true })
  const old = process.env.HTTP_PROXY
  process.env.HTTP_PROXY = 'http://user:supersecret@127.0.0.1:9'
  try {
    const report = runDoctor(manager)
    assert.equal(report.schema, 'dsh-dl-steward-doctor/v1')
    assert.equal(report.overall, 'warn')
    const proxy = report.checks.find((c) => c.id === 'proxy')
    assert.equal(proxy.status, 'warn')
    assert.match(proxy.detail, /HTTP_PROXY/)
    const rendered = formatDoctor(report)
    assert.doesNotMatch(rendered, /supersecret/)
    assert.match(rendered, /默认保存目录/)
    assert.match(rendered, /自适应提速：启用/)
    assert.match(rendered, /磁盘空间/)
  } finally {
    if (old === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = old
    manager.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probe 报告 Range、速度、状态码，不创建任务或写文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-probe-'))
  const payload = Buffer.alloc(32768, 0x5a)
  const server = http.createServer((req, res) => {
    const range = /^bytes=0-(\d+)$/.exec(req.headers.range || '')
    if (!range) { res.statusCode = 404; res.end('no'); return }
    const want = Math.min(Number(range[1]) + 1, payload.length)
    res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 0-${want - 1}/${payload.length}`, 'Content-Length': want, 'Accept-Ranges': 'bytes' })
    res.end(payload.subarray(0, want))
  })
  const addr = await listenSafe(server)
  const manager = new DownloadManager({ defaultDir: dir, allowedRoots: [dir], allowPrivateNetwork: true, autoSpeedUp: true })
  try {
    const url = `http://127.0.0.1:${addr.port}/range.bin`
    const report = await probeUrl(manager, url, { bytes: 8192, timeoutMs: 3000 })
    assert.equal(report.ok, true)
    assert.equal(report.candidates.length, 1)
    const row = report.candidates[0]
    assert.equal(row.status, 206)
    assert.equal(row.rangeSupported, true)
    assert.equal(row.bytes, 8192)
    assert.equal(row.totalBytes, 32768)
    assert.match(row.contentRange, /^bytes 0-8191\/32768$/)
    assert.ok(row.bytesPerSec > 0)
    assert.equal(report.recommended.host, row.host)
    assert.match(formatProbe(report), /支持 Range（206 bytes 0-8191\/32768）/)
    assert.equal(manager.list().length, 0)
    // DownloadManager creates its own internal state directory on construction;
    // probe itself must not add any file or task.
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name === 'range.bin' || name.endsWith('.part')), [])

    const blocked = new DownloadManager({ defaultDir: path.join(dir, 'blocked'), allowedRoots: [dir], allowPrivateNetwork: false })
    const denied = await probeUrl(blocked, url, { bytes: 4096 })
    assert.equal(denied.candidates[0].ok, false)
    assert.equal(denied.candidates[0].errorCode, 'STEWARD_URL_BLOCKED')
    assert.equal(denied.recommended, null)
    blocked.dispose()
  } finally {
    manager.dispose()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probe 对不支持 Range 的响应只取有界前缀并标记未确认', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-probe200-'))
  const payload = Buffer.alloc(65536, 0x31)
  const server = http.createServer((req, res) => {
    if (req.url === '/missing') { res.statusCode = 404; res.end('not found'); return }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length })
    res.end(payload)
  })
  const addr = await listenSafe(server)
  const manager = new DownloadManager({ defaultDir: dir, allowedRoots: [dir], allowPrivateNetwork: true })
  try {
    const report = await probeUrl(manager, `http://127.0.0.1:${addr.port}/plain.bin`, { bytes: 4096, timeoutMs: 3000 })
    assert.equal(report.candidates[0].ok, true)
    assert.equal(report.candidates[0].status, 200)
    assert.equal(report.candidates[0].rangeSupported, false)
    assert.equal(report.candidates[0].bytes, 4096)
    const missing = await probeUrl(manager, `http://127.0.0.1:${addr.port}/missing`, { bytes: 4096, timeoutMs: 3000 })
    assert.equal(missing.candidates[0].ok, false)
    assert.equal(missing.candidates[0].status, 404)
    assert.equal(missing.candidates[0].errorCode, 'STEWARD_HTTP_404')
  } finally {
    manager.dispose()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('steward_tasks 工具暴露 doctor / probe 且返回可读文本', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-tool-ops-'))
  const manager = new DownloadManager({ defaultDir: dir, allowedRoots: [dir], allowPrivateNetwork: true })
  try {
    const tool = createTasksTool(manager)
    assert.ok(tool.parameters.properties.action.enum.includes('doctor'))
    assert.ok(tool.parameters.properties.action.enum.includes('probe'))
    const d = await tool.execute({ action: 'doctor' })
    assert.equal(d.ok, true)
    assert.match(tool.output.render({ action: 'doctor' }, d)[0].text, /下载管家环境体检/)
    const p = await tool.execute({ action: 'probe' })
    assert.equal(p.ok, false)
    assert.match(p.error, /需要 url/)
    const bad = await tool.execute({ action: 'probe', url: 'ftp://example.test/x' })
    assert.equal(bad.ok, false)
  } finally { manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('审计账本 append-only 记录任务状态、校验结果，不含 URL/请求头并支持轮转', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-audit-'))
  try {
    const file = path.join(dir, 'audit-ledger.jsonl')
    const ledger = new AuditLedger({ file, maxBytes: 1200, keep: 2, now: () => new Date('2026-12-18T12:00:00.000Z') })
    const fake = new EventEmitter(); fake.list = () => []
    const detach = ledger.attach(fake)
    const base = { id: 't1', fileName: 'private-model.gguf', url: 'https://example.test/x?token=TOPSECRET', headers: { Authorization: 'Bearer TOPSECRET' }, origin: { kind: 'tool', label: '对话工具 steward_download' }, size: 1000, received: 10, status: 'downloading', sha256: 'a'.repeat(64), verified: false, diagnostics: { accelerationState: 'accepted', sourceAuthority: 'cdn.example.test' } }
    fake.emit('task', base)
    fake.emit('task', Object.assign({}, base, { received: 20 })) // same status: no duplicate ledger row
    fake.emit('task', Object.assign({}, base, { status: 'completed', received: 1000, verified: true, completionProof: { integrity: { algorithm: 'sha256', source: 'explicit', verified: true } } }))
    const events = ledger.events()
    assert.equal(events.length, 2)
    assert.equal(events[0].type, 'task.observed')
    assert.equal(events[1].type, 'task.state')
    assert.equal(events[1].from, 'downloading'); assert.equal(events[1].to, 'completed'); assert.equal(events[1].terminal, true)
    assert.equal(events[1].verified, true); assert.equal(events[1].integrity.algorithm, 'sha256')
    const raw = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /TOPSECRET|https:\/\/example\.test|Authorization|Bearer/)
    assert.match(formatAudit(ledger.summary()), /downloading → completed.*校验通过/)
    for (let i = 0; i < 24; i++) ledger.record('diagnostic.doctor', { overall: 'ok', i })
    assert.ok(fs.existsSync(file + '.1'))
    assert.ok(fs.statSync(file).size <= 1200 + 300)
    detach()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('steward_tasks audit 动作可过滤并渲染最近事件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-audit-tool-'))
  const ledger = new AuditLedger({ file: path.join(dir, 'audit.jsonl') })
  try {
    ledger.record('diagnostic.doctor', { overall: 'ok' })
    ledger.record('network.probe', { recommended: { host: 'cdn.example.test', role: 'official' } })
    const manager = new DownloadManager({ defaultDir: dir, allowedRoots: [dir] })
    const tool = createTasksTool(manager, { ledger })
    const r = await tool.execute({ action: 'audit', type: 'network.probe' })
    assert.equal(r.ok, true); assert.equal(r.audit.total, 1); assert.equal(r.audit.events[0].type, 'network.probe')
    assert.match(tool.output.render({ action: 'audit' }, r)[0].text, /network\.probe/)
    manager.dispose()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
