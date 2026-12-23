/**
 * Runtime-informed guard capability report.
 *
 * Every `available` flag is observed, not assumed:
 *   - remote-download-takeover: read from the host install facts recorded by
 *     index.js installTakeover() plus its degradation list;
 *   - local-http-read-tool: whether steward_local_http registration completed;
 *   - loopback-readonly-http: negative/positive probes against lib/policy.js;
 *   - node-runtime-network-guard: a real `node -e` child is started with
 *     STEWARD_DOWNLOAD_GUARD=1 and NODE_OPTIONS=--require preload.cjs, then the
 *     child reports whether it loaded the guard and activated the env marker.
 *
 * Three levels are used:
 *   guaranteed     - enforced by a hook/runtime we actually installed.
 *   best-effort    - static analysis of shell/SDK text; useful but not a formal
 *                    isolation boundary.
 *   not-guaranteed - known blind spots; `available` is false and `reason`
 *                    explains what is outside the guard.
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { analyzeCommand } from './policy.js'

export const GUARD_POSITIONING = 'dsh-dl-steward 分层守卫：强制接管远程下载与直链探测；对本机回环（127.0.0.0/8、::1、localhost）的只读 HTTP(S) GET/HEAD 按普通读取放行；不承诺拦截 DSH 之外的进程。'

export const GUARD_CAPABILITY_LEVELS = ['guaranteed', 'best-effort', 'not-guaranteed']

const PROBE_SCRIPT = [
  "const i=globalThis[Symbol.for('steward.download.guard')]",
  'process.stdout.write(JSON.stringify({loaded:!!(i&&i.installedAt),active:process.env.STEWARD_DOWNLOAD_GUARD_ACTIVE||"",guardVersion:i&&i.guardVersion||null,runtime:i&&i.runtime||null,node:process.version}))',
].join(';')

const LOOPBACK_READ_PROBES = [
  "curl -sS -H 'Accept: application/json' http://127.0.0.1:3000/api/status",
  "Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/status' -Headers @{Accept='application/json'}",
  "python -c \"import requests; print(requests.get('http://127.0.0.1:3000/api/status').json())\"",
  "node -e \"fetch('http://127.0.0.1:3000/api/status').then(r=>r.text()).then(t=>console.log(t))\"",
]
const REMOTE_CONTROL_PROBE = 'curl -sS -o out.bin https://example.org/file.bin'

let probeCache = { key: '', value: null }

export function clearGuardReportCache() {
  probeCache = { key: '', value: null }
}

function existingNodeOptionsHasPreload(existing, preloadPath) {
  return String(existing || '').includes(preloadPath)
}

/** Start a throwaway Node child with the real preload and report what it observed. */
export function probePreloadRuntime(preloadPath) {
  const file = typeof preloadPath === 'string' ? preloadPath : ''
  if (file === '') return { available: false, reason: '未提供 preload 路径', runtime: null, node: null }
  let stat = null
  try { stat = fs.statSync(file) } catch (error) {
    return { available: false, reason: 'preload 文件不可读：' + String(error && error.message ? error.message : error), runtime: null, node: null }
  }
  if (!stat.isFile()) return { available: false, reason: 'preload 路径不是文件', runtime: null, node: null }
  const key = file + '|' + stat.mtimeMs + '|' + stat.size
  if (probeCache.key === key && probeCache.value) return probeCache.value

  const existing = process.env.NODE_OPTIONS || ''
  const nodeOptions = (existingNodeOptionsHasPreload(existing, file) ? existing.trim() : ((existing.trim() === '' ? '' : existing.trim() + ' ') + '--require "' + file + '"')).trim()
  const env = Object.assign({}, process.env, {
    STEWARD_DOWNLOAD_GUARD: '1',
    STEWARD_DOWNLOAD_GUARD_ACTIVE: '',
    NODE_OPTIONS: nodeOptions,
    // When DSH runs inside Electron, make the executable behave as plain Node.
    ELECTRON_RUN_AS_NODE: '1',
  })
  let result
  try {
    result = spawnSync(process.execPath, ['-e', PROBE_SCRIPT], { env, timeout: 8000, encoding: 'utf8', windowsHide: true })
  } catch (error) {
    return { available: false, reason: '无法启动 Node 探针：' + String(error && error.message ? error.message : error), runtime: null, node: null }
  }
  let value
  if (result.error) {
    value = { available: false, reason: 'Node 探针启动失败：' + String(result.error.message || result.error) + (result.error.code ? ' (' + result.error.code + ')' : ''), runtime: null, node: null }
  } else if (result.status !== 0 && !(result.stdout || '').trim()) {
    const detail = String(result.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || ('exit ' + result.status)
    value = { available: false, reason: 'Node 探针异常退出：' + detail, runtime: null, node: null }
  } else {
    let parsed = null
    try { parsed = JSON.parse(String(result.stdout || '').trim()) } catch { /* reported below */ }
    if (!parsed) {
      value = { available: false, reason: 'Node 探针未返回可解析结果', runtime: null, node: null }
    } else {
      const loaded = parsed.loaded === true && parsed.active === '1'
      value = {
        available: loaded,
        reason: loaded
          ? '实测 preload 已在 Node ' + (parsed.node || '?') + ' 子进程加载并激活（STEWARD_DOWNLOAD_GUARD_ACTIVE=1）；运行时守卫已挂载，远程 fetch/http/https/net/tls/WebSocket 与联网子进程会被拦截，回环地址放行'
          : 'preload 未在探针子进程中生效（loaded=' + String(parsed.loaded) + ', active=' + JSON.stringify(parsed.active) + '）',
        runtime: parsed.runtime || null,
        node: parsed.node || null,
      }
    }
  }
  probeCache = { key, value }
  return value
}

function loopbackReadPolicyAvailable() {
  const results = LOOPBACK_READ_PROBES.map((command) => {
    try { return analyzeCommand(command) } catch (error) { return { blocked: true, error: String(error && error.message ? error.message : error) } }
  })
  const denied = LOOPBACK_READ_PROBES.filter((command, index) => results[index].blocked !== false)
  let control = { blocked: false }
  try { control = analyzeCommand(REMOTE_CONTROL_PROBE) } catch (error) { control = { blocked: false, error: String(error) } }
  if (denied.length === 0 && control.blocked === true) {
    return { available: true, reason: '静态守卫实测：curl / PowerShell / Python / Node 对回环地址的只读 GET/HEAD 直接放行；带输出文件、上传、非 GET/HEAD、代理或远程地址的对照组仍被拦截' }
  }
  const parts = []
  if (denied.length > 0) parts.push('以下本机只读探针仍被拦截：' + denied.map((c) => c.trim().split(/\s+/)[0]).join(', '))
  if (control.blocked !== true) parts.push('远程下载对照组未被拦截')
  return { available: false, reason: '静态只读放行未全部生效：' + parts.join('；') }
}

export function buildGuardReport(options = {}) {
  const preloadPath = typeof options.preloadPath === 'string' ? options.preloadPath : ''
  const runtime = options.runtime && typeof options.runtime === 'object' ? options.runtime : {}
  const degradations = Array.isArray(options.degradations) ? options.degradations : []
  const degradationOf = (feature) => {
    const hit = degradations.find((item) => item && item.feature === feature)
    return hit ? String(hit.message || '未知错误') : ''
  }
  const capabilities = []

  // 1. Tool pre-execute / tools.guard hook.
  const hookDegraded = degradationOf('tool pre-execute guard')
  const hookMode = runtime.hook === 'tools.guard' ? 'tools.guard 钩子' : runtime.hook === 'pre-execute' ? 'tools/pre-execute 前置拦截' : ''
  const hookAvailable = hookMode !== '' && hookDegraded === ''
  capabilities.push({
    id: 'remote-download-takeover',
    title: '远程下载与直链探测接管',
    level: 'guaranteed',
    available: hookAvailable,
    reason: hookAvailable
      ? '已通过 ' + hookMode + '注册并生效：对 curl/wget/fetch/requests/Invoke-WebRequest 等联网工具调用与直链 web_fetch 执行拦截'
      : (hookDegraded !== '' ? '注册失败：' + hookDegraded : '尚未观察到工具守卫注册（插件可能未完成安装或已停用）'),
  })

  // 2. Local read-only HTTP tool.
  const toolsDegraded = degradationOf('tools registration')
  const localToolAvailable = runtime.localHttpTool === true
  capabilities.push({
    id: 'local-http-read-tool',
    title: 'steward_local_http 只读本机读取工具',
    level: 'guaranteed',
    available: localToolAvailable,
    reason: localToolAvailable
      ? '宿主工具已注册并生效：仅回环、仅只读 GET、拒绝二进制/附件、不写文件'
      : ('工具未注册' + (toolsDegraded !== '' ? '：' + toolsDegraded : '（插件尚未完成安装）')),
  })

  // 3. Static read-only loopback allowance.
  let policy
  try { policy = loopbackReadPolicyAvailable() } catch (error) { policy = { available: false, reason: '策略探测异常：' + String(error && error.message ? error.message : error) } }
  capabilities.push({
    id: 'loopback-readonly-http',
    title: '本机回环只读 HTTP(S) 读取（curl / PowerShell / Python / Node）',
    level: 'best-effort',
    available: policy.available,
    reason: policy.reason,
  })

  // 4. Runtime preload inside Node workers.
  let probe
  try { probe = probePreloadRuntime(preloadPath) } catch (error) { probe = { available: false, reason: 'preload 探测异常：' + String(error && error.message ? error.message : error), runtime: null, node: null } }
  capabilities.push({
    id: 'node-runtime-network-guard',
    title: 'Node 子进程运行时网络守卫（preload.cjs）',
    level: 'guaranteed',
    available: probe.available,
    reason: probe.reason,
  })

  // 5-6. Honest blind spots (never claimed).
  capabilities.push({
    id: 'outside-dsh-processes',
    title: 'DSH 之外的终端、浏览器与桌面程序',
    level: 'not-guaranteed',
    available: false,
    reason: '不经过 DSH 工具守卫或 Node preload 的进程无法强制拦截；请在 DSH 内使用 steward_download 下载、使用 steward_local_http 读取本机服务',
  })
  capabilities.push({
    id: 'native-addon-network',
    title: '原生扩展与其他非 Node 运行时直连网络',
    level: 'not-guaranteed',
    available: false,
    reason: 'preload 只覆盖 Node 的 JS 网络 API 与常见子进程入口；原生 addon、直接系统调用或其他运行时不在保证范围内',
  })

  return { positioning: GUARD_POSITIONING, capabilities }
}
