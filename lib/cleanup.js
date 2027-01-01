/**
 * Shared cleanup request normalization and small pure helpers used by the
 * DownloadManager, the steward_tasks tool and the HTTP action route.
 */

export const MAX_CLEANUP_BATCH = 200

export const CLEANUP_SKIP_REASON_TEXT = {
  'not-completed': '任务尚未完成',
  'unmarked': '尚未标记为已使用或已转移',
  'no-identity': '缺少发布时的文件身份信息',
  'outside-folder': '文件已不在原下载目录',
  'reserved': '文件正被活动任务保留',
  'unsafe-path': '路径包含符号链接或重解析点，已跳过',
  'missing': '文件已不在磁盘上',
  'not-file': '目标不是普通文件',
  'replaced': '原路径文件已被替换',
}

export function cleanupSkipReasonText(reason) {
  return CLEANUP_SKIP_REASON_TEXT[reason] || '文件已变化，不再符合清理条件'
}

/**
 * Normalize a cleanup request. Crucially, an explicit empty `ids` array means
 * "zero items", while an omitted/non-array `ids` means "all candidates".
 */
export function normalizeCleanupRequest(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const hasIds = Array.isArray(src.ids)
  let ids = null
  if (hasIds) {
    ids = Array.from(new Set(src.ids
      .map((id) => (typeof id === 'string' ? id.trim() : String(id == null ? '' : id).trim()))
      .filter(Boolean)))
  }
  return {
    confirm: src.confirm === true,
    hasIds,
    ids,
    removeRecords: src.removeRecords === true,
  }
}

export function isConfirmedAction(args) {
  return Boolean(args && args.dryRun === false && args.confirm === true)
}

export function cleanupAuditResults(results) {
  return (Array.isArray(results) ? results : []).slice(0, MAX_CLEANUP_BATCH).map((item) => ({
    taskId: item && item.id ? String(item.id) : '',
    fileName: item && item.fileName ? String(item.fileName) : '',
    ok: item && item.ok === true,
    bytes: Number(item && item.size) || 0,
    via: item && item.via ? String(item.via) : '',
    error: item && item.ok !== true && item.error ? String(item.error) : '',
    quarantine: Boolean(item && item.quarantineEntry),
  }))
}
