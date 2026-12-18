/**
 * Pure, copy-safe explanations for transfer and acceleration decisions.
 * No I/O, clocks, environment reads or process access in this module.
 */

const STATE_TEXT = {
  testing: '验证中（尚未证实）',
  accepted: '已证实净增益',
  stopped: '已停止扩张',
  unconfirmed: '任务结束时尚未完成净增益验证',
  disabled: '未启用',
  observing: '观察中',
  inactive: '当前为单连接',
}

const STOP_TEXT = {
  range_not_honored_by_source: '源站未按 Range 返回 206',
  range_unsupported_initially: '源站不支持 Range',
  probe_no_positive_net_gain: '连续验证没有产生足够净增益',
  max_connections_reached: '已达并发上限',
  no_splittable_segment: '暂无可拆分的慢分片',
  speed_limit_enabled: '限速任务不启用自动提速',
}

function rate(value) {
  const n = Math.max(0, Number(value) || 0)
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB/s'
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB/s'
  return Math.round(n) + ' B/s'
}

function pct(value) {
  const n = Number(value) || 0
  return (n >= 0 ? '+' : '') + Math.round(n * 100) + '%'
}

/** Build a serializable explanation from a task snapshot and optional host profile. */
export function buildSpeedReceipt(input = {}, hostProfile = null) {
  const d = input.diagnostics || input || {}
  const state = d.accelerationState || 'inactive'
  const history = Array.isArray(d.speedProbeHistory) ? d.speedProbeHistory.slice(-32) : []
  const cooldownUntil = hostProfile ? Number(hostProfile.cooldownUntil) || 0 : 0
  const now = Number(input.observedAtMs) || 0
  return {
    schema: 'dsh-dl-steward-speed-receipt/v1',
    state, active: d.autoSpeedUpActive === true,
    source: { host: d.sourceAuthority || d.sourceHost || d.routeHost || '', route: d.routeSelection && d.routeSelection.state === 'selected' ? { host: d.routeSelection.selectedHost || '', role: d.routeSelection.selectedRole || '' } : null },
    baseline: d.lastStabilityCheck ? Object.assign({}, d.lastStabilityCheck) : null,
    currentProbe: d.currentSpeedProbe ? Object.assign({}, d.currentSpeedProbe) : null,
    rounds: history,
    lastProbe: d.lastSpeedProbe ? Object.assign({}, d.lastSpeedProbe) : null,
    result: {
      verifiedAddedConnections: Number(d.verifiedSpeedUps) || 0,
      acceptedProbes: Number(d.acceptedSpeedProbes) || 0,
      stoppedReason: d.speedUpStoppedReason || '',
      stoppedText: STOP_TEXT[d.speedUpStoppedReason] || d.speedUpStoppedReason || '',
      stabilityDeferrals: Number(d.stabilityDeferrals) || 0,
    },
    tail: { hedges: Number(d.tailHedges) || 0, wins: Number(d.tailHedgeWins) || 0 },
    health: hostProfile ? {
      host: hostProfile.host || '', rateLimited429: Number(hostProfile.rateLimited429) || 0,
      cooldownUntil: cooldownUntil || null, cooldownRemainingMs: cooldownUntil > now && now > 0 ? cooldownUntil - now : 0,
      last429At: hostProfile.last429At ? hostProfile.last429At : null,
      ewmaBytesPerSec: Number(hostProfile.ewmaBytesPerSec) || 0,
    } : null,
    integrity: (input.completionProof && input.completionProof.integrity) || (d.completionProof && d.completionProof.integrity) ? Object.assign({}, (input.completionProof && input.completionProof.integrity) || d.completionProof.integrity) : null,
  }
}

/** Concise, human-readable explanation; raw signed URLs and request headers never enter a receipt. */
export function formatSpeedReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return ['尚无提速回执。']
  const lines = []
  const r = receipt
  lines.push('  提速回执：' + (STATE_TEXT[r.state] || r.state) + (r.active ? '（当前生效）' : '') + (r.source && r.source.host ? '；来源主机 ' + r.source.host : ''))
  if (r.source && r.source.route) lines.push('  选线：已选 ' + r.source.route.host + (r.source.route.role === 'official' ? '（官方直链）' : '（镜像）'))
  if (r.baseline) lines.push('  基线：' + rate(r.baseline.bytesPerSec) + '；样本偏差 ' + Math.round((Number(r.baseline.relativeDeviation) || 0) * 100) + '%（阈值 ' + Math.round((Number(r.baseline.threshold) || 0) * 100) + '%）' + (r.baseline.stable ? '，稳定' : '，先观察不扩容'))
  if (r.currentProbe) lines.push('  验证中：' + r.currentProbe.baselineWorkers + ' → ' + (r.currentProbe.baselineWorkers + r.currentProbe.addedConnections) + ' 活跃连接（新增 ' + r.currentProbe.addedConnections + '），基线 ' + rate(r.currentProbe.baselineBytesPerSec))
  for (let i = 0; i < r.rounds.length; i++) {
    const p = r.rounds[i]
    lines.push('  第 ' + (i + 1) + ' 轮：' + p.baselineWorkers + ' → ' + (p.baselineWorkers + p.addedConnections) + ' 连接；' + rate(p.baselineBytesPerSec) + ' → ' + rate(p.observedBytesPerSec) + '（实测 ' + pct(p.speedGainRatio) + '，要求 ' + pct(p.requiredGainRatio) + '）→ ' + (p.accepted ? '通过' : '未通过'))
  }
  if (r.rounds.length === 0 && r.lastProbe) {
    const p = r.lastProbe
    lines.push('  最近验证：' + p.baselineWorkers + ' → ' + (p.baselineWorkers + p.addedConnections) + ' 连接；' + rate(p.baselineBytesPerSec) + ' → ' + rate(p.observedBytesPerSec) + '（实测 ' + pct(p.speedGainRatio) + '，要求 ' + pct(p.requiredGainRatio) + '）')
  }
  if (r.result && (r.result.verifiedAddedConnections > 0 || r.result.acceptedProbes > 0)) lines.push('  结果：已证实净增益 ' + r.result.acceptedProbes + ' 轮，累计确认新增 ' + r.result.verifiedAddedConnections + ' 活跃连接')
  if (r.result && r.result.stoppedText) lines.push('  停止原因：' + r.result.stoppedText)
  if (r.result && r.result.stabilityDeferrals > 0) lines.push('  稳定性门控：吞吐抖动过大，已延后扩容 ' + r.result.stabilityDeferrals + ' 次')
  if (r.tail && (r.tail.hedges > 0 || r.tail.wins > 0)) lines.push('  尾段处理：有界对冲 ' + r.tail.hedges + ' 次，完整返回并接管 ' + r.tail.wins + ' 次')
  if (r.health && r.health.rateLimited429 > 0) lines.push('  主机健康：累计 HTTP 429 ' + r.health.rateLimited429 + ' 次，全局冷却' + (r.health.cooldownRemainingMs > 0 ? '剩余 ' + Math.ceil(r.health.cooldownRemainingMs / 1000) + ' 秒' : '已结束'))
  if (r.integrity && r.integrity.algorithm) lines.push('  完整性：' + r.integrity.algorithm + (r.integrity.source ? '（' + r.integrity.source + '）' : '') + ' ' + (r.integrity.verified === true ? '校验通过' : '未通过'))
  if (lines.length === 1) lines.push('  尚无提速验证记录；单流或短任务通常不需要扩张连接。')
  return lines
}
