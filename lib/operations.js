/**
 * Human-friendly operations: read-only doctor report and HTTP Range probe.
 * Probe never creates a task, writes a partial file or downloads the full body.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { buildGitHubMirrorPlan, rewriteHuggingFaceUrl, parseHuggingFaceResolveUrl, validateDownloadUrl } from './downloader.js'
import { resolveSafeTarget, structuredError } from './security.js'

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']

function formatGb(bytes) { return (Number(bytes) / (1024 ** 3)).toFixed(1) + ' GB' }

/**
 * Pure read-only directory check used by doctor. It never creates directories or
 * writes probe files; startup/task code remains responsible for creating them.
 */
function writableDirectory(dir) {
  let resolved = ''
  try {
    resolved = path.resolve(String(dir || ''))
    let stat
    try { stat = fs.statSync(resolved) } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: false, missing: true, path: resolved, error: '目录不存在', suggestion: '请先创建该目录，或在设置中改用已存在的可写目录' }
      return { ok: false, path: resolved, error: '无法访问目录（' + String((error && error.code) || 'unknown') + '）', suggestion: '请检查目录权限或改用可写目录' }
    }
    if (!stat.isDirectory()) return { ok: false, path: resolved, error: '路径不是目录', suggestion: '请在设置中改用目录路径' }
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK)
    return { ok: true, path: resolved }
  } catch (error) {
    return { ok: false, path: resolved, error: '目录不可读写（' + String((error && error.code) || 'unknown') + '）', suggestion: '请检查目录权限或改用可写目录' }
  }
}

/** Read-only environment diagnosis. Contains no environment values, proxy credentials or headers. */
export function runDoctor(manager) {
  const checks = []
  const add = (id, status, label, detail) => checks.push({ id, status, label, detail })
  const proxyNames = [...new Set(PROXY_KEYS.filter((key) => process.env[key] !== undefined && process.env[key] !== ''))]
  add('runtime', 'ok', '运行环境', `Node ${process.version} · ${process.platform}/${os.arch()} · 内置 http/https 引擎`)
  add('proxy', proxyNames.length ? 'warn' : 'ok', '代理环境', proxyNames.length ? `检测到代理变量：${proxyNames.join('、')}（值已隐藏；如探测 403/超时请检查代理）` : '未设置 HTTP(S)/ALL_PROXY 环境变量')
  add('tls', manager.verifySsl === false ? 'warn' : 'ok', 'HTTPS 证书校验', manager.verifySsl === false ? '已关闭——仅建议自签证书/本地调试代理使用' : '已开启（优先系统 CA，失败回退 Node 内置 CA）')
  const dir = manager.defaultDir || path.join(os.homedir(), 'Downloads')
  const wr = writableDirectory(dir)
  add('download-dir', wr.ok ? 'ok' : 'warn', '默认保存目录', wr.ok ? wr.path + ' · 可读写' : `${wr.error}（${wr.path}）；建议：${wr.suggestion}。体检不会创建目录`)
  if (wr.ok) {
    try {
      const stat = fs.statfsSync(wr.path)
      const free = Number(stat.bavail) * Number(stat.bsize)
      const min = Number(manager.minFreeBytes) || 0
      add('disk', free < min ? 'fail' : 'ok', '磁盘空间', `可用 ${formatGb(free)}${min ? '，最低保留 ' + formatGb(min) : ''}`)
    } catch (error) { add('disk', 'warn', '磁盘空间', '无法读取剩余空间：' + String(error.message || error)) }
  } else add('disk', 'warn', '磁盘空间', '保存在不可写时无法检查剩余空间')
  const roots = Array.isArray(manager.allowedRoots) ? manager.allowedRoots : []
  const badRoots = roots.map((root) => ({ root, result: writableDirectory(root) })).filter((entry) => !entry.result.ok)
  add('roots', badRoots.length ? 'warn' : 'ok', '授权根目录', badRoots.length ? `不可读写：${badRoots.map((entry) => `${entry.root}（${entry.result.error}；建议：${entry.result.suggestion}）`).join('；')}` : `${roots.length} 个根目录均可写`)
  const profiles = manager.listHostProfiles ? manager.listHostProfiles() : []
  const limited = profiles.filter((p) => Number(p.rateLimited429) > 0).length
  add('hosts', limited ? 'warn' : 'ok', '主机画像', profiles.length ? `${profiles.length} 个主机${limited ? '，其中 ' + limited + ' 个出现过 HTTP 429' : ''}` : '尚无画像；将在任务中学习 Range/吞吐/429')
  add('range', 'ok', '默认策略', `Range 探测 / 自适应提速：${manager.autoSpeedUp !== false ? '启用' : '关闭'} · 默认连接 ${manager.connections || '?'}，自动提速上限 ${manager.autoSpeedMaxConnections || '?'}`)
  add('integrity', 'ok', '完整性', '支持 SHA-256 显式校验；npm/PyPI/GitHub Release/HuggingFace LFS 来源证据自动校验')
  const rank = { ok: 0, warn: 1, fail: 2 }
  const worst = checks.reduce((m, c) => rank[c.status] > rank[m] ? c.status : m, 'ok')
  return { ok: true, schema: 'dsh-dl-steward-doctor/v1', generatedAt: new Date().toISOString(), overall: worst, checks, note: '只做本地只读检查，不访问外网、不修改设置、不创建下载任务。' }
}

export function formatDoctor(report) {
  const mark = { ok: '✓', warn: '!', fail: '✗' }
  return ['下载管家环境体检' + (report.overall === 'ok' ? '：正常' : report.overall === 'warn' ? '：有提醒项' : '：有阻塞项'), ...report.checks.map((c) => `${mark[c.status]} ${c.label}：${c.detail}`), '说明：' + report.note].join('\n')
}

/** Candidate URLs in the same spirit as the real download planner. */
export function buildProbeCandidates(manager, rawUrl) {
  validateDownloadUrl(rawUrl)
  const seen = new Set()
  const rows = []
  const push = (url, role) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    let host = ''
    try { host = new URL(url).host } catch { /* invalid candidates are skipped by probe */ }
    rows.push({ url, host, role })
  }
  const github = buildGitHubMirrorPlan(rawUrl, manager.githubMirrors)
  if (github.length > 1) {
    for (const url of github) push(url, url === rawUrl ? 'official' : 'github-mirror')
  } else {
    push(rawUrl, 'official')
  }
  if (parseHuggingFaceResolveUrl(rawUrl)) {
    const mirrored = rewriteHuggingFaceUrl(rawUrl, manager.hfMirror)
    push(mirrored, mirrored === rawUrl ? 'official' : 'hf-mirror')
    push(rawUrl, 'official')
  }
  return rows
}

function caOptions(verifySsl) {
  if (verifySsl === false) return { rejectUnauthorized: false }
  const opts = { rejectUnauthorized: true }
  try {
    const system = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : []
    if (Array.isArray(system) && system.length) opts.ca = Array.from(new Set([...(tls.rootCertificates || []), ...system]))
  } catch { /* default trust */ }
  return opts
}

async function probeOnce(manager, url, options) {
  const started = Date.now()
  let current = url
  let bytes = 0
  let settled = false
  for (let hop = 0; hop <= 4; hop++) {
    validateDownloadUrl(current)
    const target = await resolveSafeTarget(current, {
      allowPrivateNetwork: manager.allowPrivateNetwork,
      lookupFn: manager.lookupFn,
      dohFallback: manager.dohFallback === true,
      dohResolveFn: manager.dohResolver,
    })
    const u = target.url
    const lib = u.protocol === 'https:' ? https : http
    const outcome = await new Promise((resolve) => {
      let req
      let timer
      const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); try { req && req.destroy() } catch { /* ignore */ } resolve(value) }
      timer = setTimeout(() => finish({ errorCode: 'STEWARD_PROBE_TIMEOUT', error: `探测超时（${options.timeoutMs} ms）` }), options.timeoutMs)
      settled = false
      try {
        req = lib.request(u, {
          method: 'GET', agent: false, lookup: target.lookup,
          headers: { Range: `bytes=0-${options.bytes - 1}`, 'Accept-Encoding': 'identity', 'User-Agent': 'dsh-dl-steward-probe/1' },
          ...caOptions(manager.verifySsl),
        }, (res) => {
          const status = res.statusCode || 0
          const headers = res.headers
          if ([301, 302, 303, 307, 308].includes(status)) {
            res.resume()
            if (!headers.location) { finish({ status, errorCode: 'STEWARD_INVALID_REDIRECT', error: '重定向响应缺少 Location 响应头' }); return }
            let next
            try {
              next = new URL(headers.location, u).toString()
              validateDownloadUrl(next)
            } catch { finish({ status, errorCode: 'STEWARD_INVALID_REDIRECT', error: '重定向 Location 无效或协议不受支持' }); return }
            finish({ redirect: next, status }); return
          }
          if (status >= 400) { res.resume(); finish({ status, errorCode: `STEWARD_HTTP_${status}`, error: `HTTP ${status}` }); return }
          const declared = Number(String(headers['content-length'] || '').trim()) || null
          res.on('data', (chunk) => {
            if (bytes >= options.bytes) return
            bytes += Math.min(chunk.length, options.bytes - bytes)
            if (bytes >= options.bytes || (declared && bytes >= declared)) finish({ status, headers, aborted: true })
          })
          res.on('end', () => finish({ status, headers }))
          res.on('error', (error) => finish({ errorCode: structuredError(error).code, error: String(error.message || error) }))
        })
        req.on('error', (error) => finish({ errorCode: structuredError(error).code, error: String(error.message || error) }))
        req.end()
      } catch (error) { finish({ errorCode: structuredError(error).code, error: String(error.message || error) }) }
    })
    if (outcome.redirect) { current = outcome.redirect; continue }
    const elapsedMs = Math.max(1, Date.now() - started)
    const bytesPerSec = Math.round(bytes / (elapsedMs / 1000))
    const status = outcome.status || 0
    const cr = String((outcome.headers && outcome.headers['content-range']) || '')
    const totalMatch = /\/(\d+)$/.exec(cr)
    let contentEncoding = String((outcome.headers && outcome.headers['content-encoding']) || 'identity').toLowerCase()
    return {
      ok: !outcome.errorCode, url: current, host: u.host, status, bytes, elapsedMs, bytesPerSec,
      rangeSupported: status === 206 && /^bytes\s+\d+-\d+\//i.test(cr), partialResponse: status === 206,
      contentRange: cr || null, totalBytes: totalMatch ? Number(totalMatch[1]) : (Number(outcome.headers && outcome.headers['content-length']) || null),
      contentEncoding, errorCode: outcome.errorCode || null, error: outcome.error || null,
    }
  }
  return { ok: false, status: 0, errorCode: 'STEWARD_TOO_MANY_REDIRECTS', error: '重定向次数过多', host: '', bytes: 0, elapsedMs: Date.now() - started, bytesPerSec: 0 }
}

/** Probe each planned candidate without persisting anything. */
export async function probeUrl(manager, rawUrl, options = {}) {
  const bytes = Math.max(4096, Math.min(1024 * 1024, Math.round(Number(options.bytes) || 131072)))
  const timeoutMs = Math.max(1000, Math.min(30000, Math.round(Number(options.timeoutMs) || 3000)))
  const candidates = buildProbeCandidates(manager, rawUrl)
  const rows = []
  for (const candidate of candidates) {
    try {
      const r = await probeOnce(manager, candidate.url, { bytes, timeoutMs })
      rows.push({ host: r.host || candidate.host, role: candidate.role, ok: r.ok === true, status: r.status, rangeSupported: r.rangeSupported === true, contentRange: r.contentRange || null, totalBytes: r.totalBytes ?? null, bytes: r.bytes, elapsedMs: r.elapsedMs, bytesPerSec: r.bytesPerSec, contentEncoding: r.contentEncoding || null, errorCode: r.errorCode || null, error: r.error || null })
    } catch (error) {
      const se = structuredError(error)
      rows.push({ host: candidate.host, role: candidate.role, ok: false, status: 0, rangeSupported: false, bytes: 0, elapsedMs: 0, bytesPerSec: 0, errorCode: se.code, error: se.message })
    }
  }
  return { ok: true, schema: 'dsh-dl-steward-probe/v1', bytesRequested: bytes, timeoutMs, candidates: rows, recommended: rows.filter((r) => r.ok).sort((a, b) => Number(b.rangeSupported) - Number(a.rangeSupported) || b.bytesPerSec - a.bytesPerSec)[0] || null, note: '只读取少量前缀；未创建任务、未写磁盘、未修改主机画像。' }
}

export function formatProbe(report) {
  const lines = [`下载管家线路探测（每路最多 ${report.bytesRequested} 字节，超时 ${report.timeoutMs} ms）`]
  for (const r of report.candidates) {
    if (r.ok) lines.push(`- ${r.host}（${r.role}）：HTTP ${r.status} · ${r.rangeSupported ? '支持 Range（206 ' + r.contentRange + '）' : '不支持/未确认 Range'} · ${Math.round(r.bytesPerSec / 1024)} KB/s · 样本 ${r.bytes} B / ${r.elapsedMs} ms`)
    else lines.push(`- ${r.host}（${r.role}）：${r.errorCode || '失败'} · ${r.error || '未知错误'}`)
  }
  if (report.recommended) lines.push(`建议优先：${report.recommended.host}（${report.recommended.role}）`)
  else lines.push('本次没有可用候选；请检查网络、代理或链接是否仍有效。')
  lines.push(report.note)
  return lines.join('\n')
}
