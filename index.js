/**
 * dsh-dl-steward — host plugin (P1: forced takeover).
 *
 * Registers:
 *   - a high-priority system prompt section;
 *   - steward_download: the single download entry point (queue + streaming downloader);
 *   - steward_tasks: list/get/wait/pause/resume/cancel/remove;
 *   - steward_local_http: 只读、回环限定的本机 HTTP(S) API 通道（不下载、不落盘）；
 *   - tools.guard: blocks curl/wget/fetch/requests/Invoke-WebRequest and web_fetch on direct URLs;
 *   - a subprocess.spawn wrapper that injects lib/preload.cjs into DSH PTC workers.
 */
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { DownloadManager, formatBytes, parseHeaderLines, parseByteRate, validateDownloadUrl, normalizeAlternateUrls } from './lib/downloader.js'
import { normalizeCleanupRequest, isConfirmedAction } from './lib/cleanup.js'
import { StewardError, structuredError } from './lib/security.js'
import {
  TOOL_NAME, TASKS_TOOL_NAME, PROMPT_SECTION, SYSTEM_PROMPT, guardToolCall, guardToolCallDetailed,
} from './lib/policy.js'
import { GHD_AUTO_DISABLE_DELAY_MS, scheduleGhdAutoDisable, inspectGhdPlugin } from './lib/conflict.js'
import { loadSettings, readSettings, updateSettings } from './lib/settings.js'
import { wrapPluginManager } from './lib/plugin-manager-bridge.js'
import { installDesktopTakeover } from './lib/desktop-takeover.js'
import { installPluginDownloadBroker } from './lib/plugin-download-broker.js'
import { installHostFetchTakeover } from './lib/host-fetch-takeover.js'
import { resolveOpenTarget, openWithDefaultApp } from './lib/open-target.js'
import { createStewardSdk } from './lib/sdk.js'
import { checkForUpdate, UPDATE_REPOSITORY_URL, createUpdateService } from './lib/update-check.js'
import { AgentWakeup, buildTaskSummary } from './lib/agent-wakeup.js'
import { formatSpeedReceipt } from './lib/explain.js'
import { runDoctor, formatDoctor, probeUrl, formatProbe } from './lib/operations.js'
import { AuditLedger, formatAudit } from './lib/audit-ledger.js'
import { createLocalHttpTool as createLocalHttpToolImpl } from './lib/local-http.js'
import { buildGuardReport, GUARD_POSITIONING } from './lib/guard-capabilities.js'

export const name = 'dl-steward'
export const inject = ['tools', 'systemPrompt', 'webServer']

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url))
let PACKAGE_VERSION = '0.3.0'
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  if (typeof pkg.version === 'string' && pkg.version !== '') PACKAGE_VERSION = pkg.version
} catch { /* keep fallback version */ }
const PRELOAD_PATH = path.join(PLUGIN_ROOT, 'lib', 'preload.cjs').replace(/\\/g, '/')
const PRELOAD_REQUIRE = '--require "' + PRELOAD_PATH + '"'

function disposeOf(value) {
  if (typeof value === 'function') { try { value() } catch { /* ignore */ } return }
  if (value && typeof value.dispose === 'function') { try { value.dispose() } catch { /* ignore */ } }
}

function errorMessage(error) {
  return String(error && error.message ? error.message : error)
}

const TASK_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' }, url: { type: 'string' }, folder: { type: 'string' },
    fileName: { type: 'string' }, filePath: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    status: { type: 'string' }, size: { oneOf: [{ type: 'number' }, { type: 'null' }] }, received: { type: 'number' },
    progress: { oneOf: [{ type: 'number' }, { type: 'null' }] }, speed: { type: 'number' }, eta: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    error: { oneOf: [{ type: 'string' }, { type: 'null' }] }, errorCode: { oneOf: [{ type: 'string' }, { type: 'null' }] }, errorAction: { type: 'string' }, retryable: { type: 'boolean' }, nextAction: { type: 'string' }, origin: { type: 'object', additionalProperties: true }, revision: { type: 'number' }, generation: { type: 'number' }, clientRequestId: { type: 'string' }, attempts: { type: 'number' },
    connections: { type: 'number' }, activeConnections: { type: 'number' }, autoSpeedUp: { type: 'boolean' }, speedLimit: { type: 'number' }, sha256: { oneOf: [{ type: 'string' }, { type: 'null' }] }, verified: { type: 'boolean' }, sizeVerified: { type: 'boolean' }, integrityState: { type: 'string' }, digestSource: { type: 'string' }, mutableAsset: { type: 'boolean' }, parkedLaneCount: { type: 'number' }, bestParkedReceived: { type: 'number' }, bestParkedRouteHost: { type: 'string' }, segments: { type: 'number' },
    diagnostics: { type: 'object', additionalProperties: true }, sourceHealth: { type: 'object', additionalProperties: true }, segmentDetails: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  additionalProperties: true,
}

function integrityStateLabel(task) {
  const state = task && task.integrityState
  if (!state) return ''
  if (state === 'verified') return '已通过强摘要校验'
  if (state === 'pending') return '已有强摘要，待完成后校验'
  if (state === 'size_only') return '仅校验大小，未校验内容'
  if (state === 'unverified') {
    if (task.status === 'completed' && task.sizeVerified === false && !task.digestSource) return '源未提供长度与摘要，未校验完整性'
    return '未校验完整性'
  }
  return state
}

function taskStatusLine(task) {
  const percent = task.progress == null ? '' : ' (' + task.progress + '%)'
  const amount = formatBytes(task.received) + (task.size != null ? ' / ' + formatBytes(task.size) : '')
  const where = task.filePath ? ' -> ' + task.filePath : ''
  const verified = task.verified === true ? ' | SHA-256 校验通过' : ''
  const integrity = !verified && task.status === 'completed' && task.integrityState
    ? ' | ' + integrityStateLabel(task)
    : ''
  const mutable = task.mutableAsset === true ? ' | latest 可变资产（换线不可续）' : ''
  const parked = task.parkedLaneCount > 0 ? ' | 已保留旧线路进度 ' + formatBytes(task.bestParkedReceived || 0) + (task.bestParkedRouteHost ? '（' + task.bestParkedRouteHost + '）' : '') : ''
  const err = task.error ? ' | 错误' + (task.errorCode ? ' [' + task.errorCode + ']' : '') + ': ' + task.error : ''
  const action = task.errorAction ? ' | 建议: ' + task.errorAction : ''
  const diag = task.diagnostics || {}
  const origin = task.origin && task.origin.label ? ' | 来自 ' + task.origin.label : ''
  const rate = task.speed > 0 && ['connecting', 'downloading', 'verifying'].includes(task.status) ? ' | ' + formatBytes(task.speed) + '/s' : ''
  let transport = ''
  if (diag.transportMode === 'multi_connection') transport = ' | 多连接 · 活跃 ' + String(task.activeConnections || 0) + ' · 提速' + (diag.autoSpeedUpActive === true ? '已证实' : diag.accelerationState === 'testing' ? '验证中' : '未证实')
  else if (diag.transportMode === 'single_connection') transport = ' | 单流' + (diag.rangeSupported === false ? '（源不支持 Range）' : '')
  return task.id + ' [' + task.status + ']' + percent + rate + ' ' + amount + transport + origin + where + verified + integrity + mutable + parked + err + action
}

const ACCELERATION_REASON_TEXT = {
  range_not_honored_by_source: '源站未按 Range 返回 206',
  range_unsupported_initially: '源站不支持 Range',
  probe_no_positive_net_gain: '提速验证没有产生净增益',
  max_connections_reached: '已达并发上限',
  no_splittable_segment: '暂无可拆分慢分片',
  speed_limit_enabled: '限速任务不启用自动提速',
}

function taskDiagnosticsText(task) {
  const d = task.diagnostics || {}
  const lines = []
  const mode = d.transportMode || d.stage || 'unknown'
  lines.push('  传输诊断：模式 ' + mode + '；实际活跃连接 ' + String(task.activeConnections || 0) + '，配置连接 ' + String(task.connections == null ? '?' : task.connections) + '，峰值活跃 ' + String(d.peakConnections || 0))
  lines.push('  Range：' + (d.rangeSupported === true ? '支持且已生效' : d.rangeSupported === false ? '不支持/未按 Range 返回，已回退单流' : '尚未确认') + (d.rangeProbeStatus ? '（探测 HTTP ' + d.rangeProbeStatus + '）' : '') + '；线路主机 ' + String(d.routeHost || d.sourceHost || '未知') + (d.sourceIndex ? '；线路索引 ' + d.sourceIndex : ''))
  if (d.accelerationState) {
    const stateText = { testing: '验证中（尚未证实）', accepted: '已证实净增益', stopped: '已停止', unconfirmed: '任务已结束，未完成净增益验证（不能宣称已提速）', disabled: '未启用', observing: '观察中', inactive: '当前非多连接' }[d.accelerationState] || d.accelerationState
    lines.push('  自动提速：' + stateText + '；是否正在生效 ' + (d.autoSpeedUpActive === true ? '是' : '否') + '；拆分尝试 ' + String(d.speedUps || 0) + ' 次，已证实净增益 ' + String(d.verifiedSpeedUps || 0) + ' 次' + (d.speedUpStoppedReason ? '；停止原因 ' + (ACCELERATION_REASON_TEXT[d.speedUpStoppedReason] || d.speedUpStoppedReason) : ''))
  }
  if (d.lastSpeedProbe) {
    const p = d.lastSpeedProbe
    const gainPct = Math.round((Number(p.speedGainRatio) || 0) * 100)
    const needPct = Math.round((Number(p.requiredGainRatio) || 0) * 100)
    lines.push('  最近提速验证：' + formatBytes(p.baselineBytesPerSec || 0) + '/s → ' + formatBytes(p.observedBytesPerSec || 0) + '/s；实测增益 ' + (gainPct >= 0 ? '+' : '') + gainPct + '% / 要求 ' + needPct + '%；新增活跃连接 ' + String(p.addedConnections || 0) + '，基线活跃 ' + String(p.baselineWorkers || 0))
  }
  const resilience = []
  if (d.retries) resilience.push('重试 ' + d.retries + ' 次')
  if (d.stallRecoveries) resilience.push('停滞恢复 ' + d.stallRecoveries + ' 次')
  if (d.hostThrottleWaits) resilience.push('主机并发等待 ' + d.hostThrottleWaits + ' 次')
  if (d.fallbackSingle === true) resilience.push('已从多连接回退单流')
  if (resilience.length) lines.push('  韧性：' + resilience.join('；'))
  if (d.progressHealth) lines.push('  进度健康：' + d.progressHealth + (d.lastProgressAgeMs != null ? '；距上次进展 ' + d.lastProgressAgeMs + ' ms' : '') + (d.averageBytesPerSec ? '；平均 ' + formatBytes(d.averageBytesPerSec) + '/s' : ''))
  const route = d.routeSelection
  if (route && typeof route === 'object') {
    if (route.state === 'selected') lines.push('  自动选线：已从 ' + String((route.candidates || []).length) + ' 条线路的有界采样中选出最快可用线路 ' + String(route.selectedHost || '未知') + '（' + (route.selectedRole === 'official' ? '官方直链' : '镜像') + '，采样 ' + formatBytes(route.selectedBytesPerSec || 0) + '/s；不保证正式传输持续同速）')
    else if (route.state === 'probing') lines.push('  自动选线：正在采样候选线路')
    else if (route.state === 'fallback') lines.push('  自动选线：没有可用采样，按原顺序回退')
    else if (route.state === 'not_applicable') lines.push('  自动选线：' + (route.reason === 'disabled_by_user' ? '已手动关闭' : '无备用线路或非 GitHub Release'))
  }
  if (d.sha256Source) lines.push('  SHA-256 来源：' + d.sha256Source)
  if (task.integrityState) lines.push('  完整性：' + integrityStateLabel(task) + '；integrityState=' + task.integrityState + '；sizeVerified=' + (task.sizeVerified === true ? 'true' : 'false') + '；摘要来源 ' + (task.digestSource || '无') + (task.mutableAsset === true ? '；latest 可变资产：内容可能随发布更新，换线默认不可续传，建议调用方提供 SHA-256' : ''))
  lines.push('  恢复选线：' + (d.routeSelectionSkippedForResume === true ? '已跳过全线路重采样，直接复验原线路（routeSelectionSkippedForResume=true）' : '正常选线，未跳过采样（routeSelectionSkippedForResume=false）'))
  if (d.resumeResetReason) lines.push('  续传重置：' + d.resumeResetReason + (d.resumeResetPreservedBytes > 0 ? '；旧分片已保留 ' + formatBytes(d.resumeResetPreservedBytes) : ''))
  if (d.crossSourceRestart && typeof d.crossSourceRestart === 'object') {
    const n = d.crossSourceRestart
    lines.push('  自动换线提示：' + String(n.fromHost || '原线路') + ' → ' + String(n.toHost || '新线路') + (n.fromPct != null ? '；原进度 ' + n.fromPct + '%' : '') + (n.preservedBytes > 0 ? ' 已保留 ' + formatBytes(n.preservedBytes) : ' 未保留') + '；当前线路从头下载（无强摘要，换线不可拼接，提供强摘要后可跨线续传）')
  }
  if (task.sourceHealth && Object.keys(task.sourceHealth).length > 0) {
    const now = Date.now()
    const cooling = Object.keys(task.sourceHealth).map((host) => {
      const item = task.sourceHealth[host] || {}
      if (item.openUntil > now) return host + ' 冷却至 ' + new Date(item.openUntil).toLocaleTimeString('zh-CN', { hour12: false }) + '（剩 ' + Math.ceil((item.openUntil - now) / 1000) + ' 秒）'
      return item.failures > 0 ? host + ' 失败 ' + item.failures + ' 次' + (item.lastError ? '：' + String(item.lastError).slice(0, 120) : '') : ''
    }).filter(Boolean)
    if (cooling.length) lines.push('  线路冷却：' + cooling.join('；'))
    lines.push('  源健康：' + JSON.stringify(task.sourceHealth))
  }
  return lines.join('\n')
}

export function createDownloadTool(manager, toolOptions = {}) {
  return {
    name: TOOL_NAME,
    description: '将 HTTP(S) 下载链接原样交给 dsh-dl-steward 并立即开始下载。任何下载任务（安装包、压缩包、模型、数据集、镜像、视频、音频、文档等）找到链接后必须立即调用本工具，禁止先用 curl/wget/Invoke-WebRequest/iwr/irm/requests/Node fetch 等测试、探测、测速或 HEAD/GET，禁止调用 ghd add/probe。支持一次提交多个 URL，插件自行处理重定向/文件名/断点续传/重试；新 GitHub Release 任务在插件内部对已配置备用镜像和官方直链进行有界采样，自动选最快可用线路并保留回退顺序，是否多连接由真实 Range 响应决定，不支持时回退单流，不会把配置连接数当作实际加速。可选 SHA-256 校验与整任务限速，任务状态持久化到磁盘。若后续步骤马上需要文件，可设 wait=true 等待完成（受 timeoutMs 限制）。',
    parameters: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32, description: '一个或多个 HTTP(S) 下载链接。找到后原样传入，不要先测试、探测或测速。' },
        folder: { type: 'string', description: '可选：保存目录（绝对路径）。省略则使用系统下载目录（Windows 默认 用户目录\\Downloads）。' },
        name: { type: 'string', description: '可选：仅单个 URL 时指定文件名。' },
        headers: { type: 'array', items: { type: 'string' }, description: '可选：请求头，每项形如 "Name: value"（如 Referer / User-Agent）。' },
        conflict: { type: 'string', enum: ['keep', 'keepBoth', 'overwrite', 'skip'], description: '可选：同名文件已存在时保留两者（keep/keepBoth，默认）、覆盖（overwrite）或跳过（skip）。省略时使用「下载设置」中的默认同名处理策略。' },
        wait: { type: 'boolean', description: '可选：是否等待本次提交的任务结束或超时（默认 false，立即返回任务 ID）。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '可选：wait=true 时最长等待毫秒数（默认 120000）。' },
        connections: { type: 'integer', minimum: 1, maximum: 64, description: '可选：初始 Range 分片并发连接数（1-64，默认 8；服务器不支持 Range 时自动回退单流）。自动提速开启时可动态增加至最多 64。' },
        autoSpeedUp: { type: 'boolean', description: '可选：是否对该任务启用自动提速（省略时使用下载设置；限速任务不会自动提速）。' },
        speedLimit: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }], description: '可选：该任务总限速，单位为字节/秒，也支持 "2MB/s" 等写法；0 表示不限速。' },
        sha256: { type: 'string', pattern: '^(sha256:)?[0-9a-fA-F]{64}$', description: '可选：期望的 SHA-256 摘要（仅单 URL）；下载完成后校验，不匹配会删除临时文件并重试/失败。' },
        alternateUrls: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '可选：仅单 URL；调用方确认指向同一内容的备用直链，最多 8 个。主源遇到网络/临时源错误时依次故障转移；有 sha256 时才复用已下分片并最终强校验，否则换源前丢弃旧进度。跨域候选不发送自定义敏感头。' },
        parallelSources: { type: 'boolean', description: '可选：仅当同时提供 sha256 和 alternateUrls 时生效。将初始 Range 分片轮询分配给主源及确认同内容的备用源并行下载，跨源分片最后必须通过 SHA-256 才交付；备用源失败的分片自动退回主源。' },
        clientRequestId: { type: 'string', minLength: 1, maxLength: 120, description: '可选：本次提交的幂等键；重复调用同一键不会重复下载。' },
        wake: { type: 'boolean', description: '可选：是否允许后台任务完成、失败或需要换源时唤醒发起本次提交的 Agent（默认不唤醒；仅显式传 true 才订阅，且只在该 Agent 空闲时通知，忙碌时直接丢弃，不进入排队消息；wait=true 时不订阅）。' },
      },
      required: ['urls'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, tasks: { type: 'array', items: TASK_OUTPUT_SCHEMA },
          timedOut: { type: 'boolean' }, error: { type: 'string' }, errorCode: { type: 'string' }, errorAction: { type: 'string' }, retryable: { type: 'boolean' }, stage: { type: 'string' },
        },
        required: ['ok'],
      },
      render(args, value) {
        if (!value || value.ok !== true) {
          return [{ type: 'text', text: '提交到 dsh-dl-steward 失败' + (value && value.errorCode ? ' [' + value.errorCode + ']' : '') + '：' + (value && value.error ? value.error : '未知错误') + (value && value.errorAction ? '\n建议：' + value.errorAction : '') }]
        }
        const tasks = Array.isArray(value.tasks) ? value.tasks : []
        const lines = ['已交给 dsh-dl-steward 下载。']
        for (const task of tasks) lines.push('- ' + taskStatusLine(task))
        if (value.timedOut === true) lines.push('等待已超时，任务仍在后台继续；请用 steward_tasks({ action: "wait", taskId: "..." }) 继续等待，不要重新提交链接。')
        else if (args && args.wait === true) lines.push('本次等待已结束。')
        else lines.push('下载在后台进行；用 steward_tasks 查询进度或等待完成。不要再用其他工具下载同一链接。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(rawArgs, exec = {}) {
      try {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        if (!Array.isArray(args.urls) || args.urls.length === 0) return { ok: false, error: 'urls 必须是非空数组', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        if (args.urls.length > 32) return { ok: false, error: '一次最多提交 32 个 URL' }
        const urls = []
        for (const entry of args.urls) {
          if (typeof entry !== 'string') return { ok: false, error: 'urls 的每一项都必须是字符串' }
          const value = entry.trim()
          if (value === '') return { ok: false, error: 'urls 不能包含空字符串' }
          validateDownloadUrl(value)
          if (!urls.includes(value)) urls.push(value)
        }
        if (args.name !== undefined && args.name !== null && String(args.name).trim() !== '' && urls.length > 1) {
          return { ok: false, error: 'name 仅适用于单个 URL；多个 URL 请让插件自动命名或分批提交' }
        }
        if (args.folder !== undefined && args.folder !== null && String(args.folder).trim() !== '') {
          if (!path.isAbsolute(String(args.folder).trim())) return { ok: false, error: 'folder 必须是绝对路径' }
        }
        if (args.headers !== undefined) parseHeaderLines(args.headers)
        if (args.conflict !== undefined && !['keep', 'keepBoth', 'overwrite', 'skip'].includes(args.conflict)) return { ok: false, error: 'conflict 只能是 keep、keepBoth、overwrite 或 skip' }
        if (args.connections !== undefined && (!Number.isInteger(args.connections) || args.connections < 1 || args.connections > 64)) return { ok: false, error: 'connections 必须是 1-64 的整数' }
        if (args.autoSpeedUp !== undefined && typeof args.autoSpeedUp !== 'boolean') return { ok: false, error: 'autoSpeedUp 必须是布尔值' }
        if (args.wake !== undefined && typeof args.wake !== 'boolean') return { ok: false, error: 'wake 必须是布尔值', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        if (args.speedLimit !== undefined) parseByteRate(args.speedLimit)
        if (args.sha256 !== undefined && args.sha256 !== null && String(args.sha256).trim() !== '' && urls.length > 1) return { ok: false, error: 'sha256 仅适用于单个 URL；多个 URL 请分批提交' }
        if (args.alternateUrls !== undefined && args.alternateUrls !== null) {
          if (!Array.isArray(args.alternateUrls)) return { ok: false, error: 'alternateUrls 必须是 URL 字符串数组', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
          if (urls.length > 1) return { ok: false, error: 'alternateUrls 仅适用于单个 URL；多个 URL 请分批提交', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
          normalizeAlternateUrls(args.alternateUrls, urls[0])
        }
        if (args.parallelSources !== undefined && typeof args.parallelSources !== 'boolean') return { ok: false, error: 'parallelSources 必须是布尔值', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        if (args.parallelSources === true && (!(typeof args.sha256 === 'string' && args.sha256.trim() !== '') || !Array.isArray(args.alternateUrls) || args.alternateUrls.length === 0)) {
          return { ok: false, error: 'parallelSources 必须同时提供 sha256 与非空 alternateUrls；没有强校验时禁止跨源拼接', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        }
        const options = {
          folder: args.folder, name: args.name, headers: args.headers,
          conflict: args.conflict, connections: args.connections, autoSpeedUp: args.autoSpeedUp,
          speedLimit: args.speedLimit, sha256: args.sha256, alternateUrls: args.alternateUrls,
          parallelSources: args.parallelSources === true,
          origin: { kind: 'tool', label: '对话工具 steward_download' },
        }
        let requestId = ''
        if (args.clientRequestId !== undefined && args.clientRequestId !== null) {
          requestId = String(args.clientRequestId).trim()
          if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(requestId)) return { ok: false, error: 'clientRequestId 只能包含字母、数字、下划线、点、冒号或连字符，最长 120 字符', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        }
        if (urls.length > 1 && requestId !== '') return { ok: false, error: 'clientRequestId 仅适用于单个 URL；多个 URL 请分批提交', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }
        const tasks = []
        if (requestId !== '') options.clientRequestId = requestId
        for (const url of urls) tasks.push(manager.submit(url, options))
        const ids = tasks.map((t) => t.id)
        const wait = args.wait === true
        const timeoutMs = Math.max(1000, Math.min(600000, Number(args.timeoutMs) || 120000))
        const caller = exec && typeof exec === 'object' ? exec.agent : null
        if (args.wake === true && !wait && caller && toolOptions.wakeup && typeof toolOptions.wakeup.watch === 'function') {
          for (const task of tasks) {
            try { toolOptions.wakeup.watch(task.id, { agent: caller }) } catch { /* a wake hint never turns a submitted download into a failure */ }
          }
        }
        if (wait) {
          const result = await manager.wait(ids, timeoutMs)
          const current = ids.map((id) => manager.get(id)).filter(Boolean)
          return { ok: true, tasks: current, timedOut: result.timedOut }
        }
        return { ok: true, tasks: ids.map((id) => manager.get(id)).filter(Boolean) }
      } catch (error) {
        return { ok: false, ...structuredError(error, 'STEWARD_SUBMIT_FAILED'), error: errorMessage(error) }
      }
    },
  }
}

export function createTasksTool(manager, toolOptions = {}) {
  const ledger = toolOptions.ledger || manager.auditLedger || null
  return {
    name: TASKS_TOOL_NAME,
    description: '查看/等待/暂停/继续/取消/移除 dsh-dl-steward 的下载任务，以及生成只读摘要、解释提速决策、体检和探测线路、查看审计，治理孤儿分片、清理已使用下载与恢复隔离区。action: summary（单行，适合每轮上下文）、list（全部任务）、get（单个任务，含基线→各轮测速→净增益→停止原因的结构化提速回执）、wait（等待任务结束，可带 taskId，省略则等待全部未结束任务）、pause、resume、cancel、remove、mark_used（把已完成的下载标记为已使用/已转移，供清理使用）、unmark_used（取消使用标记）、cleanup_used（列出或清理仍留在下载目录的已使用/已转移文件；默认 dryRun，只有 dryRun:false 且 confirm:true 才真正移入系统回收站；只允许进入系统回收站，失败会保留原文件与任务记录并报错，不做其他移动；单次最多 200 项，ids 省略=全部候选、显式空数组=不选任何文件，removeRecords:true 时只移除清理成功的任务记录）、quarantine_list（查看旧版本遗留的历史隔离区文件）、quarantine_restore（把指定 entry 恢复到原位置或目标位置，不覆盖同名文件）、quarantine_purge（永久清空隔离区或指定 entry；默认只返回计划，需 dryRun:false 且 confirm:true 才执行）、recycle_list（查看经下载管家清理到系统回收站的文件）、recycle_restore（从系统回收站恢复到原位置，不覆盖同名文件）、recycle_purge（单条或一键永久清理下载管家回收站条目；未确认只返回计划）、diagnostics（导出脱敏 JSON 诊断包）、doctor（本地环境体检：代理/证书/目录/磁盘/主机画像，不联网）、probe（只读取每个候选线路少量前缀，报告 Range/速度/建议，不创建任务）、audit（append-only 本地审计账本最近事件，可按 type 过滤）、orphans（扫描未被任务引用的 .steward.part）、cleanup_orphans（只清理超过 minAgeMs 的孤儿分片，默认 24 小时；未确认时只返回 dryRun 计划）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['summary', 'list', 'get', 'wait', 'pause', 'resume', 'cancel', 'remove', 'mark_used', 'unmark_used', 'cleanup_used', 'quarantine_list', 'quarantine_restore', 'quarantine_purge', 'recycle_list', 'recycle_restore', 'recycle_purge', 'diagnostics', 'doctor', 'probe', 'audit', 'events', 'orphans', 'cleanup_orphans', 'orphan_policy'] },

        taskId: { type: 'string', description: '任务 ID（get/pause/resume/cancel/remove/mark_used/unmark_used 必填；wait 可选）。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'wait 时最长等待毫秒数（默认 60000）。' },
        deleteFile: { type: 'boolean', description: 'remove 时是否同时删除已下载文件（默认 false）。' },
        minAgeMs: { type: 'integer', minimum: 0, description: 'cleanup_orphans 时仅删除年龄不小于该值的孤儿分片（默认 86400000，即 24 小时）。' },
        url: { type: 'string', description: 'probe 时要检查的原始下载链接。' },
        probeBytes: { type: 'integer', minimum: 4096, maximum: 1048576, description: 'probe 每条线路最多读取的前缀字节（默认 131072，最大 1 MiB）。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'audit 时返回的最近事件数量（默认 30，最大 200）。' },
        type: { type: 'string', description: 'audit 时仅返回指定事件类型，例如 task.state / task.observed / diagnostic.doctor / network.probe / cleanup.used。' },
        retentionDays: { type: 'number', minimum: 0, maximum: 3650, description: 'orphan_policy 的保留天数（默认 7 天）。' },
        maxBytes: { type: 'integer', minimum: 0, description: 'orphan_policy 本次最多计划清理的字节数。' },
        dryRun: { type: 'boolean', description: 'orphan_policy / cleanup_used / quarantine_purge 默认只生成计划；传 false 且 confirm:true 才真正清理。' },
        confirm: { type: 'boolean', description: '执行孤儿分片、已使用文件或隔离区清理时需明确传 true，并同时传 dryRun:false。' },
        usageState: { type: 'string', enum: ['used', 'transferred'], description: 'mark_used 时的使用状态（默认 used）。' },
        transferredTo: { type: 'string', description: 'mark_used 且 usageState=transferred 时可选的转移目标说明。' },
        ids: { type: 'array', items: { type: 'string' }, description: 'cleanup_used 时可只处理指定任务 ID 列表（省略则处理全部已使用/已转移候选；显式空数组表示不选择任何文件）。' },
        removeRecords: { type: 'boolean', description: 'cleanup_used 成功移动文件后是否同时移除对应任务记录（默认 false）。' },
        entry: { type: 'string', description: 'quarantine_restore / quarantine_purge 时的隔离区条目 ID（quarantine_list 返回）。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, tasks: { type: 'array', items: TASK_OUTPUT_SCHEMA },
          summary: { type: 'string' },
           task: TASK_OUTPUT_SCHEMA, timedOut: { type: 'boolean' }, error: { type: 'string' }, errorCode: { type: 'string' }, errorAction: { type: 'string' }, retryable: { type: 'boolean' },
           removed: { type: 'object', properties: { id: { type: 'string' }, deleteFile: { type: 'boolean' }, fileDeleted: { type: 'boolean' }, partialDeleted: { type: 'boolean' } }, additionalProperties: true },
           diagnostics: { type: 'object', additionalProperties: true }, orphans: { type: 'array', items: { type: 'object', additionalProperties: true } },
           cleanup: { type: 'object', additionalProperties: true },
           doctor: { type: 'object', additionalProperties: true }, probe: { type: 'object', additionalProperties: true },
           audit: { type: 'object', additionalProperties: true },
        },
        required: ['ok'],
      },
      render(args, value) {
        if (!value || value.ok !== true) return [{ type: 'text', text: 'dsh-dl-steward 操作失败' + (value && value.errorCode ? ' [' + value.errorCode + ']' : '') + '：' + (value && value.error ? value.error : '未知错误') + (value && value.errorAction ? '\n建议：' + value.errorAction : '') }]
        if (args && args.action === 'summary') return [{ type: 'text', text: String(value.summary || '') }]
        if (args && args.action === 'doctor') return [{ type: 'text', text: formatDoctor(value.doctor || {}) }]
        if (args && args.action === 'probe') return [{ type: 'text', text: formatProbe(value.probe || {}) }]
        if (args && args.action === 'audit') return [{ type: 'text', text: formatAudit(value.audit || {}) }]
        if (args && args.action === 'remove') {
          const removed = value.removed || {}
          const id = removed.id || (typeof args.taskId === 'string' ? args.taskId : '')
          const fileNote = args.deleteFile === true
            ? (removed.fileDeleted === true ? '同时删除了已下载文件' : '磁盘上没有已下载成片可删（临时文件/分片已清理）')
            : '仅移除任务记录，未删除已下载文件'
          return [{ type: 'text', text: 'dsh-dl-steward：已成功移除任务 ' + id + '；' + fileNote + '。' }]
        }
        if (args && args.action === 'diagnostics') {
          return [{ type: 'text', text: 'dsh-dl-steward 脱敏诊断包（可复制给开发者排查；不含完整 URL、本地路径或请求头）：\n' + JSON.stringify(value.diagnostics || {}, null, 2) }]
        }
        if (args && args.action === 'mark_used') {
          const task = value.task || {}
          return [{ type: 'text', text: 'dsh-dl-steward：已将 ' + (task.fileName || task.id || args.taskId) + ' 标记为' + (task.usageState === 'transferred' ? '已转移' : '已使用') + '。' }]
        }
        if (args && args.action === 'unmark_used') {
          const task = value.task || {}
          return [{ type: 'text', text: 'dsh-dl-steward：已取消 ' + (task.fileName || task.id || args.taskId) + ' 的使用标记。' }]
        }
        if (args && args.action === 'cleanup_used') {
          const c = value.cleanup || {}
          if (c.dryRun === true) {
            const list = Array.isArray(c.candidates) ? c.candidates : []
            const extra = c.truncated === true ? '\n本次最多处理 ' + String(c.limit || 200) + ' 项，共匹配 ' + String(c.total || list.length) + ' 项；剩余请分批确认。' : ''
            return [{ type: 'text', text: list.length === 0 ? 'dsh-dl-steward：没有可清理的已使用文件。' : 'dsh-dl-steward 发现 ' + list.length + ' 个可清理的已使用文件（共 ' + formatBytes(c.bytes || 0) + '）：\n' + list.map((item) => '- ' + (item.fileName || item.id) + ' · ' + formatBytes(item.size || 0) + ' · ' + (item.usageState === 'transferred' ? '已转移' : '已使用')).join('\n') + extra + '\n确认后传 dryRun:false 且 confirm:true 只会移入系统回收站；失败会保留原文件并报错。' }]
          }
          const failed = Array.isArray(c.failed) ? c.failed : []
          const truncatedNote = c.truncated === true ? '；本次只处理了前 ' + String(c.limit || 200) + ' 项，共匹配 ' + String(c.total || 0) + ' 项' : ''
          return [{ type: 'text', text: 'dsh-dl-steward：已清理 ' + String(c.count || 0) + ' 个已使用文件（已移入系统回收站），释放 ' + formatBytes(c.bytes || 0) + truncatedNote + (failed.length ? '；失败 ' + failed.length + ' 个：' + failed.map((f) => (f.fileName || f.id || '') + '（' + (f.error || '未知错误') + '）').join('、') : '') + '。' }]
        }
        if (args && args.action === 'quarantine_list') {
          const list = Array.isArray(value.quarantine) ? value.quarantine : []
          return [{ type: 'text', text: list.length === 0 ? 'dsh-dl-steward：历史隔离区为空。' : 'dsh-dl-steward 历史隔离区（仅旧版本遗留）共 ' + list.length + ' 个文件：\n' + list.map((item) => '- ' + item.id + ' · ' + formatBytes(item.size || 0) + (item.recoverable ? ' · 可恢复到原位置' : ' · 缺少原始路径记录')).join('\n') }]
        }
        if (args && args.action === 'recycle_list') {
          const list = Array.isArray(value.recycleBin) ? value.recycleBin : []
          return [{ type: 'text', text: list.length === 0 ? 'dsh-dl-steward：管家回收站为空。' : 'dsh-dl-steward 回收站（仅本插件清理到系统回收站的文件）共 ' + list.length + ' 个：\n' + list.map((item) => '- ' + (item.fileName || item.id) + ' · ' + formatBytes(item.size || 0) + (item.deletedAt ? ' · ' + String(item.deletedAt).slice(0, 16).replace('T', ' ') : '')).join('\n') }]
        }
        if (args && args.action === 'recycle_purge') {
          const p = value.purge || {}
          return [{ type: 'text', text: p.dryRun === true ? 'dsh-dl-steward 清空回收站是永久删除：待清理 ' + String(p.count || 0) + ' 个文件（' + formatBytes(p.bytes || 0) + '）。确认后传 dryRun:false 且 confirm:true。' : 'dsh-dl-steward：已永久清理回收站 ' + String(p.purged || 0) + ' 个文件，释放 ' + formatBytes(p.bytes || 0) + (p.failed && p.failed.length ? '；失败 ' + p.failed.length + ' 个' : '') + '。' }]
        }
        if (args && args.action === 'quarantine_purge') {
          const p = value.purge || {}
          return [{ type: 'text', text: p.dryRun === true ? 'dsh-dl-steward 清空隔离区是永久删除：待清理 ' + String(p.count || 0) + ' 个文件（' + formatBytes(p.bytes || 0) + '）。确认后传 dryRun:false 且 confirm:true。' : 'dsh-dl-steward：已永久清理隔离区 ' + String(p.purged || 0) + ' 个文件，释放 ' + formatBytes(p.bytes || 0) + '。' }]
        }
        if (args && (args.action === 'orphans' || args.action === 'cleanup_orphans')) {
          if (args.action === 'cleanup_orphans') {
            const c = value.cleanup || {}
            if (c.dryRun === true) {
              const list = Array.isArray(c.candidates) ? c.candidates : []
              return [{ type: 'text', text: list.length === 0 ? 'dsh-dl-steward：没有超过保留时间的孤儿分片。' : 'dsh-dl-steward 发现 ' + list.length + ' 个可清理的孤儿分片（' + formatBytes(c.bytes || 0) + '）；确认后传 dryRun:false 且 confirm:true 才会删除。' }]
            }
            return [{ type: 'text', text: 'dsh-dl-steward：已清理孤儿分片 ' + String(c.removedCount || 0) + ' 个，释放 ' + formatBytes(c.freedBytes || 0) + (c.failed && c.failed.length ? '；失败 ' + c.failed.length + ' 个' : '') + '；仍剩余 ' + String(c.remaining || 0) + ' 个。' }]
          }
          const list = Array.isArray(value.orphans) ? value.orphans : []
          return [{ type: 'text', text: list.length === 0 ? 'dsh-dl-steward：未发现孤儿分片。' : 'dsh-dl-steward 发现 ' + list.length + ' 个孤儿分片（未被任务引用）：\n' + list.map((o) => '- ' + o.path + ' · ' + formatBytes(o.size) + ' · 已闲置 ' + Math.round((o.ageMs || 0) / 3600000) + ' 小时').join('\n') }]
        }
        const list = Array.isArray(value.tasks) ? value.tasks : (value.task ? [value.task] : [])
        if (list.length === 0) return [{ type: 'text', text: 'dsh-dl-steward：当前没有任务。' }]
        const lines = list.map((task) => '- ' + taskStatusLine(task))
        if (args && args.action === 'get' && list.length === 1) {
          lines.push(taskDiagnosticsText(list[0]))
          lines.push(...formatSpeedReceipt(list[0].diagnostics && list[0].diagnostics.speedReceipt))
        }
        if (value.timedOut === true) lines.push('等待已超时，任务仍在后台继续。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(rawArgs) {
      try {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        const action = args.action
        const id = typeof args.taskId === 'string' ? args.taskId.trim() : ''
        if (action === 'summary') return { ok: true, summary: buildTaskSummary(manager.list()) }
        if (action === 'diagnostics') return { ok: true, diagnostics: manager.diagnosticBundle() }
        if (action === 'doctor') {
          const doctor = runDoctor(manager)
          try { ledger?.record('diagnostic.doctor', { overall: doctor.overall, checks: doctor.checks.map((c) => ({ id: c.id, status: c.status })) }) } catch { /* ignore */ }
          return { ok: true, doctor }
        }
        if (action === 'probe') {
          if (typeof args.url !== 'string' || args.url.trim() === '') return { ok: false, error: 'probe 需要 url' }
          const probe = await probeUrl(manager, args.url.trim(), { bytes: args.probeBytes, timeoutMs: args.timeoutMs || 3000 })
          try { ledger?.record('network.probe', { candidates: probe.candidates.map((c) => ({ host: c.host, role: c.role, ok: c.ok, status: c.status, rangeSupported: c.rangeSupported, bytesPerSec: c.bytesPerSec, errorCode: c.errorCode })), recommended: probe.recommended ? { host: probe.recommended.host, role: probe.recommended.role } : null }) } catch { /* ignore */ }
          return { ok: true, probe }
        }
        if (action === 'audit') {
          return { ok: true, audit: ledger ? ledger.summary({ limit: args.limit, type: args.type }) : { schema: 'dsh-dl-steward-audit/v1', total: 0, counts: {}, events: [], file: '' } }
        }
        if (action === 'orphans') return { ok: true, orphans: manager.listOrphans() }
        if (action === 'cleanup_orphans') {
          const minAgeMs = args.minAgeMs === undefined ? 24 * 60 * 60 * 1000 : Math.max(0, Number(args.minAgeMs) || 0)
          const eligible = manager.listOrphans().filter((item) => item.ageMs >= minAgeMs).slice(0, 200)
          if (!isConfirmedAction(args)) {
            return { ok: true, cleanup: { dryRun: true, count: eligible.length, bytes: eligible.reduce((sum, item) => sum + (Number(item.size) || 0), 0), candidates: eligible } }
          }
          return { ok: true, cleanup: manager.cleanupOrphans({ minAgeMs, paths: eligible.map((item) => item.path) }) }
        }
        if (action === 'events') return { ok: true, events: manager.events ? manager.events.history({ limit: args.limit || 50, type: args.type }) : [] }
        if (action === 'orphan_policy') return { ok: true, policy: manager.orphanPolicy({ retentionDays: args.retentionDays, maxBytes: args.maxBytes, dryRun: args.dryRun, confirm: args.confirm }) }
        if (action === 'cleanup_used') {
          const request = normalizeCleanupRequest(args)
          const cleanup = await manager.cleanupUsedFiles({
            confirm: isConfirmedAction(args),
            ...(request.hasIds ? { ids: request.ids } : {}),
            removeRecords: request.removeRecords,
          })
          return { ok: true, cleanup }
        }
        if (action === 'quarantine_list') return { ok: true, quarantine: manager.listQuarantine() }
        if (action === 'recycle_list') return { ok: true, recycleBin: manager.listManagedRecycleBin() }
        if (action === 'recycle_restore') {
          const entry = typeof args.entry === 'string' && args.entry.trim() !== '' ? args.entry.trim() : id
          if (entry === '') return { ok: false, error: 'recycle_restore 需要 entry' }
          const restored = await manager.restoreManagedRecycle(entry)
          return { ok: true, restored, recycleBin: manager.listManagedRecycleBin() }
        }
        if (action === 'recycle_purge') {
          const entries = manager.listManagedRecycleBin()
          const entry = typeof args.entry === 'string' && args.entry.trim() !== '' ? args.entry.trim() : ''
          const wanted = entry ? entries.filter((item) => item.id === entry) : entries
          if (!isConfirmedAction(args)) {
            return { ok: true, purge: { dryRun: true, count: wanted.length, bytes: wanted.reduce((sum, item) => sum + (Number(item.size) || 0), 0), entries: wanted } }
          }
          const purge = await manager.purgeManagedRecycle({ confirm: true, ...(entry ? { entry } : {}) })
          return { ok: true, purge, recycleBin: manager.listManagedRecycleBin() }
        }
        if (action === 'quarantine_restore') {
          if (typeof args.entry !== 'string' || args.entry.trim() === '') return { ok: false, error: 'quarantine_restore 需要 entry' }
          const restored = await manager.restoreQuarantine(args.entry.trim())
          return { ok: true, restored, quarantine: manager.listQuarantine() }
        }
        if (action === 'quarantine_purge') {
          const entries = manager.listQuarantine()
          const wanted = typeof args.entry === 'string' && args.entry.trim() !== '' ? entries.filter((item) => item.id === args.entry.trim()) : entries
          if (!isConfirmedAction(args)) {
            return { ok: true, purge: { dryRun: true, count: wanted.length, bytes: wanted.reduce((sum, item) => sum + (Number(item.size) || 0), 0), entries: wanted } }
          }
          const purge = await manager.purgeQuarantine({ confirm: true, ...(typeof args.entry === 'string' && args.entry.trim() !== '' ? { entry: args.entry.trim() } : {}) })
          return { ok: true, purge, quarantine: manager.listQuarantine() }
        }
        const needId = action === 'get' || action === 'pause' || action === 'resume' || action === 'cancel' || action === 'remove' || action === 'mark_used' || action === 'unmark_used'
        if (needId && id === '') return { ok: false, error: action + ' 需要 taskId' }
        if (action === 'mark_used') {
          const task = manager.markTaskUsed(id, typeof args.usageState === 'string' ? args.usageState : 'used', { by: 'tool', transferredTo: args.transferredTo })
          return { ok: true, task }
        }
        if (action === 'unmark_used') return { ok: true, task: manager.unmarkTaskUsed(id) }
        if (action === 'list') return { ok: true, tasks: manager.list() }
        if (action === 'get') {
          const task = manager.get(id)
          return task ? { ok: true, task } : { ok: false, error: '任务不存在：' + id }
        }
        if (action === 'wait') {
          let ids
          if (id !== '') {
            if (!manager.get(id)) return { ok: false, error: '任务不存在：' + id }
            ids = [id]
          } else {
            const active = manager.list().filter((t) => !FINISHED_TASK_STATUSES.has(t.status))
            ids = active.map((t) => t.id)
          }
          if (ids.length === 0) return { ok: true, tasks: [], timedOut: false }
          const timeoutMs = Math.max(1000, Math.min(600000, Number(args.timeoutMs) || 60000))
          const result = await manager.wait(ids, timeoutMs)
          return { ok: true, tasks: result.tasks, timedOut: result.timedOut }
        }
        if (action === 'pause') return { ok: true, task: manager.pause(id) }
        if (action === 'resume') return { ok: true, task: manager.resume(id) }
        if (action === 'cancel') return { ok: true, task: await manager.cancel(id) }
        if (action === 'remove') {
          const deleteFile = args.deleteFile === true
          const result = await manager.remove(id, { deleteFile })
          return { ok: true, tasks: [], removed: { id, deleteFile, fileDeleted: result.fileDeleted === true, partialDeleted: result.partialDeleted === true } }
        }
        return { ok: false, error: '未知 action：' + String(action) }
      } catch (error) {
        return { ok: false, ...structuredError(error, 'STEWARD_ACTION_FAILED'), error: errorMessage(error) }
      }
    },
  }
}

const TASKS_ROUTE = '/dl-steward/tasks'
const TASKS_ACTION_ROUTE = '/dl-steward/tasks/action'
const SETTINGS_ROUTE = '/dl-steward/settings'
const OPEN_ROUTE = '/dl-steward/open'
const UPDATE_CHECK_ROUTE = '/dl-steward/update-check'
const UPDATE_INSTALL_ROUTE = '/dl-steward/update/install'
const UPDATE_STATUS_ROUTE = '/dl-steward/update/status'
const FINISHED_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled', 'skipped'])

function sendJson(res, status, payload) {
  if (!res || res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendFailure(res, status, error, fallback = 'STEWARD_REQUEST_FAILED') {
  const info = structuredError(error, fallback)
  sendJson(res, status, {
    ok: false, error: info.message || errorMessage(error), errorCode: info.code,
    retryable: info.retryable, errorAction: info.action, stage: info.stage,
  })
}

function isSameOrigin(req) {
  const headers = req && req.headers ? req.headers : {}
  const origin = headers.origin
  const site = headers['sec-fetch-site']
  if (site === 'cross-site') return false
  const host = headers.host
  if (typeof host !== 'string' || host === '') return false
  // DSH Desktop validates dsh-app://app in its protocol handler, then strips
  // Origin/Sec-Fetch-Site before forwarding to the Host. An absent Origin is
  // accepted only without browser cross-site evidence; the CSRF token check
  // below still applies to every mutation.
  if (origin === undefined || origin === '') {
    return site === undefined || site === '' || site === 'same-origin' || site === 'none'
  }
  if (typeof origin !== 'string') return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch { return false }
}

function equalToken(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || expected === '') return false
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function readJsonBody(req, limitBytes = 16 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        resolve({ ok: false, error: '请求体太大' })
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') { resolve({ ok: true, value: {} }); return }
      try {
        const value = JSON.parse(text)
        resolve({ ok: true, value: value && typeof value === 'object' && !Array.isArray(value) ? value : {} })
      } catch { resolve({ ok: false, error: '请求体不是合法 JSON' }) }
    })
    req.on('error', () => resolve({ ok: false, error: '读取请求体失败' }))
  })
}

/**
 * Observed (not assumed) guard capability report. It is attached to both the
 * task snapshot and the settings snapshot so the UI can show what the guard is
 * actually enforcing right now. Shape:
 *   guard: { positioning, capabilities: [{ id, title, level, available, reason }] }
 * `level` is one of guaranteed | best-effort | not-guaranteed.
 */
function guardReportFor(manager) {
  try {
    return buildGuardReport({
      runtime: manager.guardRuntime || null,
      degradations: manager.takeoverDegradations || [],
      preloadPath: PRELOAD_PATH,
    })
  } catch (error) {
    return { positioning: GUARD_POSITIONING + '（能力报告生成失败：' + errorMessage(error) + '）', capabilities: [] }
  }
}

function tasksPayload(manager, extra) {
  let quarantine = []
  try { quarantine = typeof manager.listQuarantine === 'function' ? manager.listQuarantine() : [] } catch { quarantine = [] }
  let recycleBin = []
  try { recycleBin = typeof manager.listManagedRecycleBin === 'function' ? manager.listManagedRecycleBin() : [] } catch { recycleBin = [] }
  return Object.assign({
    ok: true,
    tasks: manager.list(),
    quarantine,
    recycleBin,
    revision: manager.revision || 0,
    serverTime: Date.now(),
    plugin: manager.pluginInfo || null,
    guard: guardReportFor(manager),
  }, extra || {})
}

async function settingsPayload(manager, csrfToken) {
  let ghd = { available: false, installed: null, enabled: null, error: '' }
  if (typeof manager.__stewardInspectGhd === 'function') {
    try { ghd = await manager.__stewardInspectGhd() } catch (error) {
      ghd = { available: true, installed: null, enabled: null, error: errorMessage(error) }
    }
  }
  const settings = readSettings(manager)
  // Without GHD there is nothing to disable. Keep the persisted preference
  // untouched (it becomes effective again if GHD is installed later), but show
  // the effective value as off so the UI can render a disabled, grey switch.
  if (ghd.available === true && ghd.installed === false) settings.disableGhd = false
  return { ok: true, settings, ghd, plugin: manager.pluginInfo || null, guard: guardReportFor(manager), csrfToken }
}

/** HTTP status for a failed update check, keyed by the structured error code from lib/update-check.js. */
function updateCheckFailureStatus(error) {
  const code = error && error.code ? String(error.code) : ''
  if (code === 'STEWARD_UPDATE_CHECK_TIMEOUT') return 504
  if (code === 'STEWARD_UPDATE_CHECK_UNAVAILABLE') return 503
  if (code === 'STEWARD_UPDATE_CHECK_NETWORK' || code === 'STEWARD_UPDATE_CHECK_HTTP' || code === 'STEWARD_UPDATE_CHECK_BAD_RESPONSE' || code === 'STEWARD_UPDATE_CHECK_TOO_LARGE') return 502
  if (error && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599) return error.statusCode
  return 500
}

/** Task-center HTTP API used by client.js. Read-only polling on GET; mutations require same-origin POST. */
export function createTasksHandler(manager, options = {}) {
  const csrfToken = typeof options.token === 'string' && options.token !== '' ? options.token : crypto.randomBytes(24).toString('hex')
  const csrfHeader = req => (req && req.headers ? req.headers['x-steward-csrf'] : '')
  const rejectMutation = (req, res) => {
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected', errorCode: 'STEWARD_CROSS_ORIGIN', retryable: false })
      return true
    }
    if (!equalToken(csrfHeader(req), csrfToken)) {
      sendJson(res, 403, { ok: false, error: '缺少或无效的 CSRF 令牌，请刷新 dsh-dl-steward 界面后重试', errorCode: 'STEWARD_CSRF_REJECTED', retryable: false })
      return true
    }
    return false
  }
  return async function handleStewardDownload(req, res) {
    let url
    try { url = new URL(req.url === undefined ? '/' : req.url, 'http://localhost') } catch { sendJson(res, 400, { ok: false, error: 'bad url' }); return }
    const pathname = url.pathname
    const method = String(req.method || 'GET').toUpperCase()

    if (pathname === TASKS_ROUTE) {
      if (method === 'GET') {
        try { sendJson(res, 200, tasksPayload(manager, { csrfToken })) } catch (error) { sendFailure(res, 500, error) }
        return
      }
      if (method === 'POST') {
        if (rejectMutation(req, res)) return
        const body = await readJsonBody(req)
        if (body.ok !== true) { sendJson(res, 400, { ok: false, error: body.error, errorCode: 'STEWARD_INVALID_JSON', retryable: false }); return }
        const args = body.value || {}
        const raw = Array.isArray(args.urls) ? args.urls : []
        if (raw.length === 0 || raw.length > 32) { sendJson(res, 400, { ok: false, error: '一次请提交 1–32 个下载链接', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
        try {
          const urls = []
          for (const item of raw) {
            if (typeof item !== 'string') { sendJson(res, 400, { ok: false, error: '链接必须是字符串', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
            const value = item.trim()
            if (value === '') continue
            validateDownloadUrl(value)
            if (!urls.includes(value)) urls.push(value)
          }
          if (urls.length === 0) { sendJson(res, 400, { ok: false, error: '没有识别到有效的下载链接', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
          let clientRequestId = ''
          if (args.clientRequestId !== undefined && args.clientRequestId !== null) {
            clientRequestId = String(args.clientRequestId).trim()
            if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(clientRequestId)) { sendJson(res, 400, { ok: false, error: 'clientRequestId 格式无效', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
          }
          if (urls.length > 1 && clientRequestId !== '') { sendJson(res, 400, { ok: false, error: 'clientRequestId 仅适用于单个 URL', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
          const submitOptions = { clientRequestId, origin: { kind: 'settings', label: '设置页手动粘贴' } }
          if (typeof args.folder === 'string' && args.folder.trim() !== '') submitOptions.folder = args.folder.trim()
          if (typeof args.name === 'string' && args.name.trim() !== '') {
            if (urls.length > 1) { sendJson(res, 400, { ok: false, error: 'name 仅适用于单个 URL', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
            submitOptions.name = args.name.trim()
          }
          if (typeof args.conflict === 'string') submitOptions.conflict = args.conflict
          if (args.alternateUrls !== undefined && args.alternateUrls !== null) {
            if (!Array.isArray(args.alternateUrls)) { sendJson(res, 400, { ok: false, error: 'alternateUrls 必须是 URL 字符串数组', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
            if (urls.length > 1) { sendJson(res, 400, { ok: false, error: 'alternateUrls 仅适用于单个 URL', errorCode: 'STEWARD_INVALID_ARGUMENT', retryable: false }); return }
            submitOptions.alternateUrls = args.alternateUrls
          }
          const existing = clientRequestId ? manager.findByIdempotencyKey(clientRequestId) : null
          const created = urls.map((u) => manager.submit(u, submitOptions))
          sendJson(res, 200, tasksPayload(manager, { tasks: created.map((t) => manager.get(t.id)).filter(Boolean), created: existing ? 0 : created.length, idempotent: Boolean(existing) }))
        } catch (error) { sendFailure(res, error && error.httpStatus ? error.httpStatus : 400, error, 'STEWARD_SUBMIT_FAILED') }
        return
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }

    if (pathname === SETTINGS_ROUTE) {
      if (method === 'GET') {
        try { sendJson(res, 200, await settingsPayload(manager, csrfToken)) } catch (error) { sendFailure(res, 500, error) }
        return
      }
      if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      if (rejectMutation(req, res)) return
      const body = await readJsonBody(req)
      if (body.ok !== true) { sendJson(res, 400, { ok: false, error: body.error, errorCode: 'STEWARD_INVALID_JSON', retryable: false }); return }
      try {
        let patch = body.value && typeof body.value.patch === 'object' && body.value.patch !== null && !Array.isArray(body.value.patch) ? body.value.patch : body.value
        // Without GHD there is no choice to persist; keep the automatic
        // installed-GHD default for later instead of storing a false opt-out.
        if (patch && typeof patch === 'object' && 'disableGhd' in patch && typeof manager.__stewardInspectGhd === 'function') {
          try {
            const ghd = await manager.__stewardInspectGhd()
            if (ghd && ghd.available === true && ghd.installed === false) {
              patch = Object.assign({}, patch)
              delete patch.disableGhd
            }
          } catch { /* fail open: normal validation below handles the patch */ }
        }
        const settings = updateSettings(manager, patch)
        sendJson(res, 200, await settingsPayload(manager, csrfToken))
      } catch (error) { sendFailure(res, 400, error, 'STEWARD_SETTINGS_INVALID') }
      return
    }

    if (pathname === TASKS_ACTION_ROUTE) {
      if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      if (rejectMutation(req, res)) return
      const body = await readJsonBody(req)
      if (body.ok !== true) { sendJson(res, 400, { ok: false, error: body.error, errorCode: 'STEWARD_INVALID_JSON', retryable: false }); return }
      const action = typeof body.value.action === 'string' ? body.value.action : ''
      const id = typeof body.value.id === 'string' ? body.value.id.trim() : ''
      try {
        if (action === 'clear') {
          let removed = 0
          const hasIds = Array.isArray(body.value.ids)
          const idSet = new Set(hasIds ? body.value.ids.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [])
          for (const task of manager.list()) {
            if (hasIds) {
              // Task cleanup only removes completed records whose file is gone
              // or that were already cleaned to the recycle bin (grey rows).
              if (!idSet.has(task.id)) continue
              const cleaned = Boolean(task.cleanedAt || task.cleanedBy === 'cleanup-used') && task.fileExists !== true
              if (task.status !== 'completed' || !(task.fileExists === false || cleaned)) continue
            } else if (!FINISHED_TASK_STATUSES.has(task.status)) continue
            await manager.remove(task.id, { deleteFile: false })
            removed++
          }
          sendJson(res, 200, tasksPayload(manager, { removed }))
          return
        }
        if (action === 'cleanup-used' || action === 'cleanup_used') {
          const request = normalizeCleanupRequest(body.value)
          const cleanup = await manager.cleanupUsedFiles({
            confirm: body.value.confirm === true,
            ...(request.hasIds ? { ids: request.ids } : {}),
            removeRecords: request.removeRecords,
          })
          sendJson(res, 200, tasksPayload(manager, { cleanup }))
          return
        }
        if (action === 'recycle-restore' || action === 'recycle_restore') {
          const entry = typeof body.value.entry === 'string' && body.value.entry.trim() !== '' ? body.value.entry.trim() : id
          if (entry === '') { sendJson(res, 400, { ok: false, error: '缺少回收站条目 ID' }); return }
          const restored = await manager.restoreManagedRecycle(entry)
          sendJson(res, 200, tasksPayload(manager, { restored }))
          return
        }
        if (action === 'recycle-purge' || action === 'recycle_purge') {
          const entry = typeof body.value.entry === 'string' && body.value.entry.trim() !== '' ? body.value.entry.trim() : id
          const purge = await manager.purgeManagedRecycle({ confirm: body.value.confirm === true, ...(entry ? { entry } : {}) })
          sendJson(res, 200, tasksPayload(manager, { purge }))
          return
        }
        if (action === 'quarantine-restore' || action === 'quarantine_restore') {
          const entry = typeof body.value.entry === 'string' && body.value.entry.trim() !== '' ? body.value.entry.trim() : id
          if (entry === '') { sendJson(res, 400, { ok: false, error: '缺少隔离区条目 ID' }); return }
          const restored = await manager.restoreQuarantine(entry)
          sendJson(res, 200, tasksPayload(manager, { restored }))
          return
        }
        if (action === 'quarantine-purge' || action === 'quarantine_purge') {
          const entry = typeof body.value.entry === 'string' && body.value.entry.trim() !== '' ? body.value.entry.trim() : id
          const purge = await manager.purgeQuarantine({ confirm: body.value.confirm === true, ...(entry ? { entry } : {}) })
          sendJson(res, 200, tasksPayload(manager, { purge }))
          return
        }
        if (action === 'mark-used' || action === 'mark_used' || action === 'unmark-used' || action === 'unmark_used') {
          if (id === '') { sendJson(res, 400, { ok: false, error: '缺少任务 ID' }); return }
          const isMark = action === 'mark-used' || action === 'mark_used'
          const task = isMark
            ? manager.markTaskUsed(id, typeof body.value.usageState === 'string' && body.value.usageState ? body.value.usageState : 'used', { by: 'manual', transferredTo: body.value.transferredTo })
            : manager.unmarkTaskUsed(id)
          sendJson(res, 200, tasksPayload(manager, { task }))
          return
        }
        if (action !== 'pause' && action !== 'resume' && action !== 'cancel' && action !== 'remove') {
          sendJson(res, 400, { ok: false, error: '未知操作：' + action }); return
        }
        if (id === '') { sendJson(res, 400, { ok: false, error: '缺少任务 ID' }); return }
        let task = null
        if (action === 'pause') task = manager.pause(id)
        else if (action === 'resume') task = manager.resume(id)
        else if (action === 'cancel') task = await manager.cancel(id)
        else await manager.remove(id, { deleteFile: false })
        sendJson(res, 200, tasksPayload(manager, task ? { task } : {}))
      } catch (error) {
        sendFailure(res, error && error.httpStatus ? error.httpStatus : 409, error, 'STEWARD_ACTION_FAILED')
      }
      return
    }

    if (pathname === OPEN_ROUTE) {
      if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      if (rejectMutation(req, res)) return
      const id = url.searchParams.get('id') || ''
      const what = url.searchParams.get('what') || 'folder'
      try {
        const target = resolveOpenTarget(manager, id, what)
        const opener = typeof options.openTarget === 'function' ? options.openTarget : openWithDefaultApp
        const opened = await opener(what, target)
        if (what === 'file') {
          try { manager.markTaskUsed(id.trim(), 'used', { by: 'open' }) } catch { /* only completed tasks are marked */ }
        }
        sendJson(res, 200, { ok: true, id, what, target, via: opened && opened.via ? opened.via : undefined })
      } catch (error) {
        const status = Number.isInteger(error && error.statusCode) ? error.statusCode : 500
        sendFailure(res, status, error, 'STEWARD_OPEN_FAILED')
      }
      return
    }

    if (pathname === UPDATE_CHECK_ROUTE) {
      if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      try {
        const service = options.updateService || manager.__stewardUpdateService
        if (service) {
          sendJson(res, 200, await service.check())
          return
        }
        const checker = typeof options.checkUpdate === 'function' ? options.checkUpdate : checkForUpdate
        const result = await checker({ currentVersion: PACKAGE_VERSION, repositoryUrl: UPDATE_REPOSITORY_URL })
        sendJson(res, 200, Object.assign({}, result, { install: { status: 'idle', currentVersion: PACKAGE_VERSION, targetVersion: null, error: '' } }))
      } catch (error) {
        const errorCode = error && error.code ? String(error.code) : 'STEWARD_UPDATE_CHECK_FAILED'
        // Failures are no longer reported as HTTP 200: a non-2xx status keeps
        // the local service "online" in the UI (it is a structured upstream
        // failure, not a transport error) while requestJson rejects with
        // apiError(), which displays "[errorCode] message".
        sendJson(res, updateCheckFailureStatus(error), {
          ok: false, status: 'error', error: errorMessage(error), errorCode,
          retryable: errorCode !== 'STEWARD_UPDATE_CHECK_UNAVAILABLE',
          currentVersion: PACKAGE_VERSION, repositoryUrl: UPDATE_REPOSITORY_URL,
        })
      }
      return
    }

    if (pathname === UPDATE_STATUS_ROUTE) {
      if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      const service = options.updateService || manager.__stewardUpdateService
      sendJson(res, 200, { ok: true, install: service ? service.snapshot() : { status: 'idle', currentVersion: PACKAGE_VERSION, targetVersion: null, error: '' } })
      return
    }

    if (pathname === UPDATE_INSTALL_ROUTE) {
      if (method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      if (rejectMutation(req, res)) return
      const service = options.updateService || manager.__stewardUpdateService
      if (!service) { sendJson(res, 503, { ok: false, error: '自动安装服务尚未就绪，请稍后重试', errorCode: 'STEWARD_UPDATE_INSTALL_UNAVAILABLE' }); return }
      const body = await readJsonBody(req)
      if (body.ok !== true) { sendJson(res, 400, { ok: false, error: body.error, errorCode: 'STEWARD_INVALID_JSON' }); return }
      try {
        const install = await service.beginInstall(body.value || {})
        sendJson(res, 200, Object.assign({ ok: true }, install))
      } catch (error) {
        sendFailure(res, error && error.statusCode ? error.statusCode : 409, error, 'STEWARD_UPDATE_INSTALL_FAILED')
      }
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found' })
  }
}

function installRoutes(scope, manager) {
  if (!scope.webServer || typeof scope.webServer.register !== 'function') return () => {}
  const token = crypto.randomBytes(32).toString('hex')
  const dispose = scope.webServer.register({ kind: 'prefix', path: '/dl-steward', handler: createTasksHandler(manager, { token }) })
  return () => { disposeOf(dispose) }
}

export function makeNodeOptions(existing) {
  const base = existing === undefined || existing === null ? '' : String(existing)
  if (base.includes(PRELOAD_REQUIRE) || base.includes(PRELOAD_PATH)) return base
  return (base.trim() === '' ? '' : base.trim() + ' ') + PRELOAD_REQUIRE
}

export function prepareSubprocessSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec
  const env = spec.env && typeof spec.env === 'object' ? spec.env : {}
  const argv = Array.isArray(spec.argv) ? spec.argv.map(String) : []
  const isPtc = env.DSH_PTC_RUNTIME_NODE === '1' || argv.some((a) => /dsh-ptc-runtime-node[\\/].*process\.js$/i.test(a))
  const first = (argv[0] || '').replace(/^.*[\\/]/, '').toLowerCase()
  const isShell = /^(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?$/.test(first)
  if (!isPtc && !isShell) return spec
  const nextEnv = Object.assign({}, env)
  nextEnv.NODE_OPTIONS = makeNodeOptions(env.NODE_OPTIONS)
  nextEnv.STEWARD_DOWNLOAD_GUARD = '1'
  return Object.assign({}, spec, { env: nextEnv })
}

export function installSubprocessGuard(scope) {
  const runtime = scope.subprocess || scope.get?.('subprocess')
  if (!runtime) return () => {}
  const originals = new Map()
  for (const method of ['spawn', 'spawnTerminal']) {
    const original = runtime[method]
    if (typeof original !== 'function' || original.__stewardGuard === true) continue
    const wrapped = function stewardGuardedSpawn(spec) {
      return original.call(this, prepareSubprocessSpec(spec))
    }
    wrapped.__stewardGuard = true
    try { runtime[method] = wrapped; originals.set(method, original) } catch { /* non-writable service surface */ }
  }
  return () => {
    for (const [method, original] of originals) {
      try { if (runtime[method] && runtime[method].__stewardGuard === true) runtime[method] = original } catch { /* ignore */ }
    }
  }
}

function installTakeover(scope, manager) {
  const disposers = []
  const add = (value) => { if (typeof value === 'function' || (value && typeof value.dispose === 'function')) disposers.push(value) }
  const degradations = []
  manager.takeoverDegradations = degradations
  // Install-fact flags read by lib/guard-capabilities.js. Only set after the
  // corresponding registration actually completed without throwing.
  const runtimeFacts = { hook: null, localHttpTool: false }
  manager.guardRuntime = runtimeFacts
  const degrade = (feature, error) => {
    const message = errorMessage(error)
    degradations.push({ feature, message })
    try { scope.logger?.warn?.('[dl-steward] ' + feature + ' degraded: ' + message) } catch { /* logging must not break installation */ }
  }

  const wakeup = new AgentWakeup(manager, { logger: scope.logger })
  add(() => wakeup.dispose())

  try {
    if (scope.systemPrompt && typeof scope.systemPrompt.section === 'function') {
      add(scope.systemPrompt.section({ name: PROMPT_SECTION, order: 490, text: SYSTEM_PROMPT }))
    }
  } catch (error) { if (scope.systemPrompt && typeof scope.systemPrompt.section === 'function') degrade('system prompt', error) }

  try {
    if (scope.tools && typeof scope.tools.register === 'function') {
      add(scope.tools.register(createDownloadTool(manager, { wakeup })))
      add(scope.tools.register(createTasksTool(manager, { ledger: manager.auditLedger || null })))
      add(scope.tools.register(createLocalHttpToolImpl()))
      runtimeFacts.localHttpTool = true
    }
  } catch (error) { if (scope.tools && typeof scope.tools.register === 'function') degrade('tools registration', error) }

  try {
    const requireFromHere = createRequire(import.meta.url)
    const installed = installDesktopTakeover(requireFromHere('electron'), manager)
    if (installed && installed.installed === true) add(installed.dispose)
  } catch (error) {
    // Plain Node hosts do not ship Electron. A missing optional module is not a failed hook.
    const optionalElectron = error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND') && String(error.message || '').includes("'electron'")
    if (!optionalElectron) degrade('desktop file-save takeover', error)
  }

  try { add(installPluginDownloadBroker(manager)) } catch (error) { degrade('plugin download broker', error) }
  try { add(installHostFetchTakeover(manager)) } catch (error) { degrade('host fetch takeover', error) }

  try {
    if (scope.tools && typeof scope.tools.guard === 'function') {
      add(scope.tools.guard(guardToolCall))
      runtimeFacts.hook = 'tools.guard'
    } else if (typeof scope.on === 'function') {
      add(scope.on('tools/pre-execute', (exec) => {
        const decision = guardToolCallDetailed(exec)
        return decision ? { kind: 'deny', reason: decision.reason, info: decision } : undefined
      }, { prepend: true }))
      runtimeFacts.hook = 'pre-execute'
    }
  } catch (error) { if (scope.tools && typeof scope.tools.guard === 'function') degrade('tool pre-execute guard', error) }


  return () => { for (const dispose of disposers.reverse()) disposeOf(dispose) }
}

export function apply(ctx) {
  // Plugin reloads are a normal part of DSH operation: hand unfinished work
  // back to the queue so a short disable/enable cycle resumes instead of
  // stranding the task until someone clicks "继续".
  const manager = new DownloadManager({ resumeInterrupted: true })
  loadSettings(manager)
  manager.pluginInfo = { name, pid: process.pid, preloadPath: PRELOAD_PATH, version: PACKAGE_VERSION }
  let detachAudit = () => {}
  try {
    const auditLedger = new AuditLedger({ file: path.join(path.dirname(manager.stateFile), 'audit-ledger.jsonl') })
    manager.auditLedger = auditLedger
    detachAudit = auditLedger.attach(manager)
  } catch { manager.auditLedger = null }

  try { ctx.provide('stewardDownload', manager) } catch { /* ignore */ }
  const sdk = createStewardSdk(manager, { caller: 'dsh-plugin' })
  try { ctx.provide('stewardDownloadSdk', sdk) } catch { /* ignore */ }

  const install = (scope) => {
    scope.effect(() => installTakeover(scope, manager), 'dl-steward: P1 takeover')
  }
  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['tools', 'systemPrompt'], install) } catch { install(ctx) }
    try { ctx.inject(['subprocess'], (scope) => { scope.effect(() => installSubprocessGuard(scope), 'dl-steward: subprocess guard') }) } catch { /* subprocess is optional */ }
    try { ctx.inject(['webServer'], (scope) => { scope.effect(() => installRoutes(scope, manager), 'dl-steward: task routes') }) } catch { /* webServer is optional */ }
    try {
      ctx.inject(['pluginManager'], (scope) => {
        scope.effect(() => {
          const pluginManager = scope.pluginManager || (typeof scope.get === 'function' ? scope.get('pluginManager') : null)
          manager.__stewardInspectGhd = () => inspectGhdPlugin(pluginManager)
          const updateService = createUpdateService({ currentVersion: PACKAGE_VERSION, pluginManager })
          manager.__stewardUpdateService = updateService
          const bridge = wrapPluginManager(pluginManager, manager)
          return () => {
            bridge.dispose()
            if (typeof manager.__stewardInspectGhd === 'function') manager.__stewardInspectGhd = null
            if (manager.__stewardUpdateService === updateService) manager.__stewardUpdateService = null
          }
        }, 'dl-steward: plugin manager install bridge')
      })
    } catch { /* pluginManager is optional */ }
  } else {
    install(ctx)
    ctx.effect(() => installRoutes(ctx, manager), 'dl-steward: task routes')
  }

  try {
    ctx.effect(() => scheduleGhdAutoDisable(ctx, { enabled: () => readSettings(manager).disableGhd !== false }), 'dl-steward: GHD conflict auto-disable')
  } catch (error) {
    try { ctx.logger?.warn?.('[dl-steward] Failed to schedule GHD conflict guard: ' + errorMessage(error)) } catch { /* ignore */ }
  }

  ctx.effect(() => async () => {
    try { sdk.dispose() } catch { /* ignore */ }
    try { detachAudit() } catch { /* ignore */ }
    try {
      await manager.dispose()
    } catch (error) {
      // Cleanup must not turn into an unhandled rejection if final state
      // persistence fails, but it must still wait before releasing the lock.
      try { ctx.logger?.warn?.('[dl-steward] Failed to flush state during cleanup: ' + errorMessage(error)) } catch { /* ignore */ }
    }
  }, 'dl-steward: downloader cleanup')
}

export { createStewardSdk, StewardSdk, StewardSdkError } from './lib/sdk.js'
export const __testing = { createDownloadTool, createTasksTool, createTasksHandler, createLocalHttpTool: createLocalHttpToolImpl, taskStatusLine, taskDiagnosticsText, settingsPayload, tasksPayload, guardReportFor, updateCheckFailureStatus, prepareSubprocessSpec, installSubprocessGuard, makeNodeOptions, PRELOAD_PATH, GHD_AUTO_DISABLE_DELAY_MS, scheduleGhdAutoDisable, inspectGhdPlugin, readSettings, updateSettings, wrapPluginManager, resolveOpenTarget, openWithDefaultApp, installPluginDownloadBroker, installHostFetchTakeover, installTakeover, AuditLedger }
