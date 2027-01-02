/**
 * dsh-dl-steward — client half (task UI).
 *
 * Progress pill in conversation.input.dock + expandable task center:
 *  - polls GET /dl-steward/tasks while visible
 *  - pause / resume / cancel / remove / clear-ended via same-origin POST /dl-steward/tasks/action
 *  - errors stay visible for only 5 seconds, then disappear automatically
 */
window.__ModuleLoader__.load({
  id: 'dsh-dl-steward',
  factory: function (require) {
    'use strict'

    var React = require('react')
    var ReactDOM = null
    try { ReactDOM = require('react-dom') } catch (error) { ReactDOM = null }
    var h = React.createElement
    function portalToBody(node) {
      if (node && ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
        return ReactDOM.createPortal(node, document.body)
      }
      return node
    }
    var TASKS_URL = '/dl-steward/tasks'
    var ACTION_URL = '/dl-steward/tasks/action'
    var SETTINGS_URL = '/dl-steward/settings'
    var OPEN_URL = '/dl-steward/open'
    var SLOW_BPS = 200 * 1024
    var POLL_MS = 1200
    var IDLE_POLL_MS = 3500
    var FAIL_POLL_MS = 7000
    var REQUEST_TIMEOUT_MS = 12000
    var csrfToken = ''
    var pluginContext = null
    var ERROR_NOTICE_MS = 5000
    var STATUS_LABEL = {
      queued: '排队中', connecting: '连接中', downloading: '下载中', paused: '已暂停', waiting_network: '等待网络',
      completed: '已完成', failed: '失败', cancelled: '已取消', skipped: '已跳过',
    }
    // 任务状态图标（统一 SVG 源，覆盖全部 9 种状态；极窄宽度复用同一套图形）。
    var STATUS_ICON_PATHS = {
      queued: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M8 5.1v3.1l2.1 1.2'],
      connecting: ['M13.1 8a5.1 5.1 0 1 1-1.5-3.6', 'M13.2 2.9v3.2h-3.2'],
      downloading: ['M8 2.6v7.2', 'M4.9 6.9L8 10l3.1-3.1', 'M3 12.8h10'],
      paused: ['M5.7 3.6v8.8', 'M10.3 3.6v8.8'],
      waiting_network: ['M2.8 6.6a7.8 7.8 0 0 1 10.4 0', 'M5 8.9a4.7 4.7 0 0 1 6 0', 'M8 11.4h.01'],
      completed: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M5.1 8.1l2 2 3.8-4.2'],
      failed: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M8 5v3.4', 'M8 10.8h.01'],
      cancelled: ['M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6z', 'M5.8 5.8l4.4 4.4', 'M10.2 5.8l-4.4 4.4'],
      skipped: ['M3.2 3.8L7.4 8l-4.2 4.2V3.8z', 'M7.8 3.8L12 8l-4.2 4.2V3.8z', 'M12.8 3.8v8.4'],
    }
    var ACTIVE_STATUS = { queued: true, connecting: true, downloading: true, paused: true, waiting_network: true }
    var RUNNING_STATUS = { queued: true, connecting: true, downloading: true, waiting_network: true }
    var TERMINAL_STATUS = { completed: true, failed: true, cancelled: true, skipped: true }
    var HEADLINE_STATUS = { queued: true, connecting: true, downloading: true, paused: true, waiting_network: true, failed: true }

    function formatBytes(n) {
      if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '0 B'
      var units = ['B', 'KB', 'MB', 'GB', 'TB']
      var i = 0
      var v = n
      while (v >= 1024 && i < units.length - 1) { v = v / 1024; i += 1 }
      return (i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i]
    }

    function formatEta(seconds) {
      if (typeof seconds !== 'number' || !isFinite(seconds) || seconds <= 0) return ''
      var s = Math.round(seconds)
      if (s < 60) return s + '秒'
      var m = Math.floor(s / 60)
      var r = s % 60
      if (m < 60) return m + '分' + (r < 10 ? '0' : '') + r + '秒'
      var hh = Math.floor(m / 60)
      var mm = m % 60
      return hh + '时' + (mm < 10 ? '0' : '') + mm + '分'
    }

    function clampPct(value) {
      if (typeof value !== 'number' || !isFinite(value)) return 0
      return Math.max(0, Math.min(100, value))
    }

    function taskPct(task) {
      if (task.status === 'completed') return 100
      if (typeof task.progress === 'number') return clampPct(task.progress)
      if (task.size > 0 && task.received > 0) return clampPct(task.received / task.size * 100)
      return 0
    }

    // 顶栏圆环的总体进度：只统计尚未结束的任务（进行中 + 暂停 + 等待网络）。
    // 已知大小的任务按字节加权；未知大小的任务按各自进度计入，并以已知任务的平均大小作为权重，
    // 这样「大文件 + 小文件」反映真实工作量，全部未知大小时则退化为平均进度。
    // 没有未结束任务时返回 null，圆环保持默认灰色空轨（已完成 / 失败 / 取消 / 跳过不计入）。
    function overallDownloadPercent(tasks) {
      var active = (Array.isArray(tasks) ? tasks : []).filter(function (task) { return task && ACTIVE_STATUS[task.status] === true })
      if (active.length === 0) return null
      var knownSize = 0, knownReceived = 0, knownCount = 0, unknownSum = 0, unknownCount = 0
      active.forEach(function (task) {
        var size = Number(task.size)
        var received = Number(task.received)
        if (isFinite(size) && size > 0) {
          knownSize += size
          knownReceived += Math.max(0, Math.min(isFinite(received) ? received : 0, size))
          knownCount++
        } else {
          unknownSum += taskPct(task)
          unknownCount++
        }
      })
      if (unknownCount === 0) return knownSize > 0 ? clampPct(knownReceived / knownSize * 100) : 0
      if (knownCount === 0) return clampPct(unknownSum / unknownCount)
      var avgSize = knownSize / knownCount
      var weight = knownSize + avgSize * unknownCount
      return weight > 0 ? clampPct((knownReceived + avgSize * unknownSum / 100) / weight * 100) : 0
    }

    function taskCreatedMs(task) {
      var value = task && task.createdAt
      var ms = typeof value === 'number' ? value : Date.parse(value)
      return isFinite(ms) ? ms : 0
    }

    // 顶部进度条逐个显示未完成且仍值得跟踪的任务，从早到晚；完成、取消和跳过立即退出。
    function headlineTasks(tasks) {
      return (Array.isArray(tasks) ? tasks : []).map(function (task, index) {
        return { task: task, index: index }
      }).filter(function (item) {
        return HEADLINE_STATUS[item.task.status] === true
      }).sort(function (a, b) {
        var diff = taskCreatedMs(a.task) - taskCreatedMs(b.task)
        return diff || (a.index - b.index)
      }).map(function (item) { return item.task })
    }

    function taskTransferMetrics(task) {
      var downloading = task && task.status === 'downloading'
      var speedValue = downloading && task.speed > 0 ? formatBytes(task.speed) + '/s' : '—'
      var etaValue = downloading && task.eta > 0 ? (formatEta(task.eta) || '—') : '—'
      return { speedValue: speedValue, etaValue: etaValue }
    }

    // 正在进行的任务优先；同组内按添加时间从新到旧，已结束的任务排在后面。
    function sortTasksForDisplay(tasks) {
      return (Array.isArray(tasks) ? tasks : []).map(function (task, index) {
        return { task: task, index: index }
      }).sort(function (a, b) {
        var aEnded = TERMINAL_STATUS[a.task.status] === true
        var bEnded = TERMINAL_STATUS[b.task.status] === true
        if (aEnded !== bEnded) return aEnded ? 1 : -1
        var diff = taskCreatedMs(b.task) - taskCreatedMs(a.task)
        return diff || (b.index - a.index)
      }).map(function (item) { return item.task })
    }

    // 一次确认即可执行：弹窗只保留标题、一句后果说明和两个按钮，不再拆成两步。
    // 无效任务返回 null，调用方不得发送请求。
    function cancelConfirmModel(task) {
      if (!task || typeof task !== 'object') return null
      return {
        kind: 'cancel', tone: 'danger', title: '取消这次下载？',
        description: '将停止下载并删除已下载的临时文件，删除后无法恢复。',
        safeLabel: '继续下载', actionLabel: '取消下载',
      }
    }

    function cleanupTasksOf(tasks) {
      return (Array.isArray(tasks) ? tasks : []).filter(function (task) { return task && task.cleanupEligible === true })
    }

    function taskCleanupTasksOf(tasks) {
      return (Array.isArray(tasks) ? tasks : []).filter(function (task) {
        if (!task || task.status !== 'completed') return false
        if (task.fileExists === true) return false
        var cleaned = !!(task.cleanedAt || task.cleanedBy === 'cleanup-used')
        return task.fileExists === false || cleaned
      })
    }

    function cleanupConfirmModel(candidates, options) {
      var list = Array.isArray(candidates) ? candidates.filter(function (task) { return task && typeof task.id === 'string' }) : []
      var taskList = options && Array.isArray(options.taskCandidates)
        ? options.taskCandidates.filter(function (task) { return task && typeof task.id === 'string' })
        : []
      var recycleCountRaw = options && (options.recycleCount !== undefined ? options.recycleCount : options.quarantineCount)
      var recycleCount = Number(recycleCountRaw) > 0 ? Math.floor(Number(recycleCountRaw)) : 0
      if (list.length === 0 && taskList.length === 0 && recycleCount === 0) return null
      return {
        kind: 'cleanup-used', tone: 'danger', icon: 'trash', title: '清理',
        description: '',
        candidates: list.map(function (task) {
          var value = Number(task.cleanupSize)
          if (!isFinite(value) || value < 0) value = Number(task.size) || Number(task.received) || 0
          return { id: task.id, fileName: task.fileName || task.id, size: value, usageState: task.usageState || '', usedBy: task.usedBy || '', transferredTo: task.transferredTo || '' }
        }),
        taskCandidates: taskList.map(function (task) {
          return { id: task.id, fileName: task.fileName || task.id, size: Math.max(0, Number(task.size) || 0) }
        }),
        recycleCount: recycleCount,
        safeLabel: '取消', actionLabel: '清理',
      }
    }

    function recycleClearConfirmModel(count, bytes) {
      var total = Number(count)
      if (!isFinite(total) || total <= 0) return null
      return {
        kind: 'recycle-clear', tone: 'danger', icon: 'trash', title: '清空下载管家回收站？',
        description: '将永久删除下载管家清理到系统回收站的 ' + total + ' 项文件，无法恢复；系统回收站里的其他文件不受影响。',
        statLabel: '回收站文件', statValue: total + ' 项 · ' + formatBytes(Number(bytes) || 0),
        note: '只清空下载管家清理的文件，不影响系统回收站中的其他文件或任务记录。',
        safeLabel: '取消', actionLabel: '一键清理 ' + total + ' 项',
      }
    }

    function recycleDeleteConfirmModel(entry) {
      if (!entry || typeof entry.id !== 'string' || entry.id.trim() === '') return null
      var name = entry.fileName || entry.id
      var size = Number(entry.size)
      var meta = isFinite(size) && size > 0 ? name + ' · ' + formatBytes(size) : name
      return {
        kind: 'recycle-delete', tone: 'danger', icon: 'trash', title: '彻底删除回收站文件？',
        description: '将永久删除这个文件，无法恢复；如仍想保留请先恢复或取消。',
        statLabel: '待删除文件', statValue: meta,
        note: '只删除下载管家清理的这一项，系统回收站中的其他文件不受影响。',
        safeLabel: '取消', actionLabel: '彻底删除',
      }
    }

    var quarantineClearConfirmModel = recycleClearConfirmModel
    var quarantineDeleteConfirmModel = recycleDeleteConfirmModel

    function timeoutMessageFor(phase) {
      if (phase === 'update-check') return '检查更新超时：更新服务没有及时响应，请稍后重试'
      if (phase === 'update-status') return '读取安装状态超时：更新服务没有及时响应，请稍后重试'
      if (phase === 'update-install') return '发起安装超时：更新服务没有及时响应，请稍后重试'
      if (phase === 'settings-load') return '读取设置超时：dsh-dl-steward 服务没有响应，请稍后重试'
      if (phase === 'settings-save') return '保存设置超时：dsh-dl-steward 服务没有响应，请稍后重试'
      if (phase === 'task-submit') return '提交下载任务超时：dsh-dl-steward 服务没有响应，请稍后重试'
      return '读取进度超时：dsh-dl-steward 服务没有响应'
    }

    function describeError(error) {
      var text = error && typeof error === 'object' && error.message ? String(error.message) : String(error == null ? '' : error)
      var name = error && typeof error === 'object' && error.name ? String(error.name) : ''
      if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timed out|timeout/i.test(text)) return timeoutMessageFor(error && typeof error === 'object' ? error.phase : '')
      if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(text)) return '无法连接本地下载服务，请稍后重试'
      var code = error && error.code ? '[' + error.code + '] ' : ''
      var action = error && error.action ? ' · ' + error.action : ''
      return (code + (text || '未知错误') + action).trim()
    }

    function rememberSecurity(res, body) {
      if (body && typeof body.csrfToken === 'string' && body.csrfToken !== '') csrfToken = body.csrfToken
    }

    // Distinguishes "could not reach the local steward service" from an
    // HTTP-level rejection: only the former makes the header status offline.
    function isTransportError(error) {
      if (error && typeof error === 'object' && Number.isFinite(error.httpStatus)) return false
      var text = error && typeof error === 'object' && error.message ? String(error.message) : String(error == null ? '' : error)
      var name = error && typeof error === 'object' && error.name ? String(error.name) : ''
      return name === 'AbortError' || name === 'TimeoutError' || /Failed to fetch|NetworkError|Load failed|fetch failed|aborted|timed out|timeout/i.test(text)
    }

    function apiError(result) {
      var body = result && result.body ? result.body : {}
      var error = new Error(body.error || ('服务返回 HTTP ' + (result && result.res ? result.res.status : '?')))
      if (body.errorCode) error.code = String(body.errorCode)
      if (body.errorAction) error.action = String(body.errorAction)
      error.retryable = body.retryable === true
      error.httpStatus = result && result.res ? result.res.status : undefined
      if (body.stage) error.stage = String(body.stage)
      if (typeof body.currentVersion === 'string') error.currentVersion = body.currentVersion
      if (typeof body.repositoryUrl === 'string') error.repositoryUrl = body.repositoryUrl
      if (body.install && typeof body.install === 'object') error.install = body.install
      return error
    }

    function readJsonResponse(res) {
      return res.json().catch(function () { return null }).then(function (body) { return { res: res, body: body } })
    }

    // Guard status is optional runtime information supplied by the local
    // service. The UI must never invent runtime state when it is absent.
    var GUARD_LEVEL_LABELS = { guaranteed: '保证拦截', 'best-effort': '尽力拦截', 'not-guaranteed': '明确不保证' }
    var GUARD_LEVEL_ORDER = ['guaranteed', 'best-effort', 'not-guaranteed']

    function guardLevelKey(value) {
      var raw = String(value == null ? '' : value).trim()
      var key = raw.toLowerCase().replace(/[\s_]+/g, '-')
      if (GUARD_LEVEL_ORDER.indexOf(key) >= 0) return key
      if (/不保证|不承诺|未保证|不担保/.test(raw)) return 'not-guaranteed'
      if (/尽力|尽量|best[- ]?effort/i.test(raw)) return 'best-effort'
      if (/保证拦截|保证|已保证/.test(raw)) return 'guaranteed'
      if (/not[- ]?guarant|no[- ]?guarant|non[- ]?guarant|never|unsupported|none/.test(key)) return 'not-guaranteed'
      if (/best|effort|partial|attempt|fallback/.test(key)) return 'best-effort'
      if (/guarant|enforce|always/.test(key)) return 'guaranteed'
      return ''
    }

    function readGuardObject(source) {
      if (!source || typeof source !== 'object') return null
      var guard = source.guard
      if (Array.isArray(guard)) guard = { capabilities: guard }
      if (!guard || typeof guard !== 'object') return null
      if (Array.isArray(guard.capabilities)) return guard
      if (typeof guard.positioning === 'string' || typeof guard.summary === 'string') return guard
      return null
    }

    function extractGuard(body, tasks) {
      var guard = readGuardObject(body)
      if (guard) return guard
      if (body && typeof body === 'object') {
        guard = readGuardObject(body.snapshot)
        if (guard) return guard
      }
      if (Array.isArray(tasks)) {
        for (var i = 0; i < tasks.length; i++) {
          guard = readGuardObject(tasks[i])
          if (guard) return guard
        }
      }
      return null
    }

    function normalizeGuardCapabilities(guard) {
      var list = guard && Array.isArray(guard.capabilities) ? guard.capabilities : []
      var out = []
      for (var i = 0; i < list.length; i++) {
        var item = list[i]
        if (typeof item === 'string') item = { title: item }
        if (!item || typeof item !== 'object') continue
        var level = guardLevelKey(item.level)
        var available = item.available === true ? true : (item.available === false ? false : null)
        var title = item.title || item.name || item.label
        if (!title) continue
        out.push({
          key: String(item.id || item.key || ('guard-' + i)),
          title: String(title),
          description: typeof item.description === 'string' ? item.description : '',
          level: level,
          levelLabel: GUARD_LEVEL_LABELS[level] || '未标注等级',
          available: available,
          reason: typeof item.reason === 'string' ? item.reason : '',
        })
      }
      return out
    }

    // Static, conservative documentation used only when the running service
    // does not report guard capabilities. These are marked as documentation in
    // the UI and never presented as enabled runtime capabilities.
    var STATIC_GUARD_DOCS = [
      { id: 'command-guard', title: '命令层下载器守卫', level: 'best-effort', description: '按命令特征尽量识别常见命令行下载器与脚本下载，并尝试转交下载管家；可能被别名、自定义参数、包装脚本或未识别的新工具绕过，不保证拦截。' },
      { id: 'preload-guard', title: '子进程 preload 守卫', level: 'best-effort', description: '只对加载了 preload 的运行时与脚本子进程生效；原生程序、未注入的子进程或用户主动嵌套绕过的场景不保证拦截。' },
      { id: 'plugin-manager', title: '插件管理器下载代理', level: 'best-effort', description: 'DSH 插件安装/更新时，尽量让主包与传递依赖经过下载管家；不保证覆盖所有包管理器调用或手工安装方式。' },
      { id: 'desktop-file-save', title: 'DSH Desktop 文件另存为', level: 'best-effort', description: '受支持的远程文件另存场景会尽量交给下载管家引擎；并非所有保存入口都经过这条路径。' },
      { id: 'ghd-compat', title: 'GHD 兼容插件代理', level: 'best-effort', description: 'DrawAI 等显式通过 ghdDownload 发起请求时会进入任务队列并回报进度；仅覆盖使用该桥接的插件。' },
      { id: 'host-fetch', title: '宿主 fetch 直链下载', level: 'best-effort', description: '仅在条件命中时尝试接管外网 GET 下载直链；API/JSON、上传请求以及 localhost、127.0.0.1、::1 等本机回环上的只读请求保持原生、不接管，也不保证接管所有外网直链。' },
      { id: 'uv-toolchain', title: 'uv 工具链下载', level: 'best-effort', description: '识别 uv python install、uv tool install、uvx 等常见入口时尽量转交；uv 的其他分发方式与自行下载行为不保证覆盖。' },
      { id: 'host-intelligence', title: '主机智能与稳定性门控', level: 'best-effort', description: '内部调度按历史观测调整 Range、连接预算与退避；样本不足或波动较大时只观察不扩容，属于自适应优化，不承诺加速或接管成功。' },
      { id: 'tail-rebalance', title: '尾段再平衡与有界对冲', level: 'best-effort', description: '调度器尽力缓解慢分片与尾延迟；受主机 Range 支持与校验结果限制，不保证每台主机都提速或完成接管。' },
      { id: 'source-integrity', title: '来源完整性自动校验', level: 'best-effort', description: '在能取得 npm、PyPI、GitHub Release、HuggingFace LFS 等官方强摘要时会自动校验；无法取得强摘要的来源不保证完成完整性验证。' },
      { id: 'hot-reload-resume', title: '热重载安全续传', level: 'best-effort', description: '停用插件时尝试把运行中任务写入检查点并在重载后接着下载；进程被强制结束、磁盘异常等场景不保证续传成功。' },
      { id: 'system-wide', title: '系统级全部下载', level: 'not-guaranteed', description: '下载管家是会话内的辅助下载守卫，不是系统级下载控制器：不承诺接管系统或其他软件的全部下载流量，绕过 DSH 宿主与未加载守卫的原生程序不在保证范围内。' },
    ]

    function useTaskFeed() {
      var [state, setState] = React.useState({ tasks: [], recycleBin: [], loaded: false, version: '', guard: null })
      var [notice, setNotice] = React.useState('')
      var [noticeTone, setNoticeTone] = React.useState('error')
      // Persistent problem reports: unlike the transient notice flash, these
      // stay visible until dismissed, superseded by a success, or retried.
      var [problem, setProblem] = React.useState(null)
      var noticeTimer = React.useRef(null)
      var feedSeq = React.useRef(0)
      var appliedSeq = React.useRef(0)
      var refreshNow = React.useRef(null)
      var aliveRef = React.useRef(true)

      function flash(message, tone) {
        if (!aliveRef.current) return
        setNotice(message)
        setNoticeTone(tone === 'success' ? 'success' : 'error')
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
        noticeTimer.current = window.setTimeout(function () {
          noticeTimer.current = null
          if (aliveRef.current) setNotice('')
        }, ERROR_NOTICE_MS)
      }

      React.useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
          if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
          noticeTimer.current = null
        }
      }, [])

      function dismissProblem() {
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
        noticeTimer.current = null
        setNotice('')
        setProblem(null)
      }

      function refresh() {
        if (refreshNow.current) refreshNow.current()
      }

      React.useEffect(function () {
        var alive = true
        var timer = null
        var busy = false
        var queued = false

        function schedule(ms) {
          if (!alive) return
          if (timer) window.clearTimeout(timer)
          timer = window.setTimeout(tick, ms)
        }

        function tick() {
          if (!alive) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { schedule(IDLE_POLL_MS); return }
          if (busy) { queued = true; return }
          if (timer) { window.clearTimeout(timer); timer = null }
          busy = true
          queued = false
          var controller = typeof AbortController === 'function' ? new AbortController() : null
          var guard = window.setTimeout(function () { if (controller) { try { controller.abort() } catch (error) { /* ignore */ } } }, REQUEST_TIMEOUT_MS)
          var seq = ++feedSeq.current
          Promise.resolve()
            .then(function () { return fetch(TASKS_URL, { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller ? controller.signal : undefined }) })
            .then(readJsonResponse)
            .then(function (result) {
              if (!alive) return
              rememberSecurity(result.res, result.body)
              if (!result.res.ok || !result.body || result.body.ok !== true) throw apiError(result)
              var tasks = Array.isArray(result.body.tasks) ? result.body.tasks : []
              var recycleBin = Array.isArray(result.body.recycleBin) ? result.body.recycleBin : []
              // A slow poll must never overwrite the newer snapshot returned by
              // a completed pause/resume/cancel/remove action.
              if (seq >= appliedSeq.current) {
                appliedSeq.current = seq
                setState(function (prev) {
                  return { tasks: tasks, recycleBin: recycleBin, loaded: true, version: (result.body.plugin && result.body.plugin.version) || prev.version || '', guard: extractGuard(result.body, tasks) || prev.guard || null }
                })
              }
              // A successful poll clears a load problem only; an operation
              // failure stays on screen until the user resolves or dismisses it.
              setProblem(function (prev) { return prev && prev.kind === 'load' ? null : prev })
              return tasks.some(function (task) { return RUNNING_STATUS[task.status] === true })
            })
            .catch(function (error) {
              if (!alive) return false
              var message = describeError(error)
              flash(message)
              setProblem(function (prev) { return prev && prev.kind === 'action' ? prev : { kind: 'load', message: message } })
              return null
            })
            .then(function (isRunning) {
              window.clearTimeout(guard)
              busy = false
              if (!alive) return
              if (queued) { queued = false; tick(); return }
              schedule(isRunning === null ? FAIL_POLL_MS : (isRunning ? POLL_MS : IDLE_POLL_MS))
            })
        }

        function onVisibility() {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') schedule(30)
        }
        // User-initiated retry / post-action reconciliation runs now instead of
        // waiting on a zero-delay timer (which hidden or background tabs throttle).
        refreshNow.current = function () {
          if (!alive) return
          if (busy) { queued = true; return }
          tick()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        tick()
        return function () {
          alive = false
          refreshNow.current = null
          if (timer) window.clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      function act(action, id, extra) {
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        var guard = window.setTimeout(function () { if (controller) { try { controller.abort() } catch (error) { /* ignore */ } } }, REQUEST_TIMEOUT_MS)
        var seq = ++feedSeq.current
        return Promise.resolve()
          .then(function () {
            var payload = Object.assign({ action: action, id: id || '' }, extra && typeof extra === 'object' ? extra : {})
            return fetch(ACTION_URL, {
              method: 'POST', cache: 'no-store',
              headers: { 'content-type': 'application/json', Accept: 'application/json', 'x-steward-csrf': csrfToken },
              body: JSON.stringify(payload),
              signal: controller ? controller.signal : undefined,
            })
          })
          .then(readJsonResponse)
          .then(function (result) {
            window.clearTimeout(guard)
            rememberSecurity(result.res, result.body)
            if (!result.res.ok || !result.body || result.body.ok !== true) throw apiError(result)
            if (Array.isArray(result.body.tasks)) {
              if (seq >= appliedSeq.current) {
                appliedSeq.current = seq
                setState(function (prev) {
                  return { tasks: result.body.tasks, recycleBin: Array.isArray(result.body.recycleBin) ? result.body.recycleBin : (Array.isArray(prev.recycleBin) ? prev.recycleBin : []), loaded: true, version: (result.body.plugin && result.body.plugin.version) || prev.version || '', guard: extractGuard(result.body, result.body.tasks) || prev.guard || null }
                })
              }
            }
            if (aliveRef.current) setProblem(null)
            if (refreshNow.current) refreshNow.current()
            return result.body
          })
          .catch(function (error) {
            window.clearTimeout(guard)
            if (aliveRef.current) {
              var message = describeError(error)
              flash(message)
              setProblem({ kind: 'action', message: message })
            }
            throw error
          })
      }

      return { state: state, notice: notice, noticeTone: noticeTone, problem: problem, flash: flash, act: act, refresh: refresh, dismissProblem: dismissProblem }
    }

    // 顶栏圆环：无任务时是灰色空环；有未结束任务时用主题色弧线，旁边的整数百分比显示总体进度。
    // 17px 的粗环内塞进三位数会挤到弧线，因此数字放在环外紧邻位置；弧线与数字都跟随遥测条 data-mode（运行蓝 / 暂停橙）。
    function ProgressOrb(props) {
      var active = typeof props.pct === 'number' && isFinite(props.pct)
      var pct = active ? clampPct(props.pct) : 0
      // 外径保持 17px 不变，加粗的部分全部向内收：外缘 r + sw/2 = 9.1，内缘从 6.9 缩到 5.9。
      var r = 7.5
      var c = 2 * Math.PI * r
      var on = c * pct / 100
      return h('svg', { width: 17, height: 17, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
        h('circle', { className: 'steward-fd-orb-track', cx: 10, cy: 10, r: r, stroke: 'var(--steward-orb-track)', strokeWidth: 3.2 }),
        active
          ? h('circle', { className: 'steward-fd-orb-value', cx: 10, cy: 10, r: r, stroke: 'currentColor', strokeWidth: 3.2, strokeLinecap: 'round', strokeDasharray: c + ' ' + c, strokeDashoffset: c - on, transform: 'rotate(-90 10 10)' })
          : null
      )
    }

    function Chevron(props) {
      return h('svg', { width: 10, height: 10, viewBox: '0 0 10 10', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M2 6.2 L5 3.2 L8 6.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })
      )
    }

    function TrashIcon(props) {
      var size = props && props.size ? props.size : 14
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M3 4.5h10' }), h('path', { d: 'M6.1 4.5V3.1c0-.33.27-.6.6-.6h2.6c.33 0 .6.27.6.6v1.4' }), h('path', { d: 'M4.5 4.5l.5 8.1c.03.5.45.9.95.9h4.1c.5 0 .92-.4.95-.9l.5-8.1' }), h('path', { d: 'M6.7 7.1v3.8' }), h('path', { d: 'M9.3 7.1v3.8' })
      )
    }

    function ListMinusIcon(props) {
      var size = props && props.size ? props.size : 14
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 4.5h11' }), h('path', { d: 'M2.5 8h7' }), h('path', { d: 'M2.5 11.5h4.5' }), h('path', { d: 'M10.8 10.1l3.6 3.6' }), h('path', { d: 'M14.4 10.1l-3.6 3.6' })
      )
    }

    function TaskStatusIcon(props) {
      var paths = STATUS_ICON_PATHS[props && props.status] || STATUS_ICON_PATHS.queued
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        paths.map(function (d, index) { return h('path', { key: index, d: d }) })
      )
    }

    function AlertTriangleIcon(props) {
      var size = props && props.size ? props.size : 18
      return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M8.85 3.35 2.3 14.7a1.2 1.2 0 0 0 1.04 1.8h13.32a1.2 1.2 0 0 0 1.04-1.8L11.15 3.35a1.33 1.33 0 0 0-2.3 0Z' }),
        h('path', { d: 'M10 7.7v3.55' }), h('circle', { cx: 10, cy: 13.75, r: .65, fill: 'currentColor', stroke: 'none' })
      )
    }

    // 插件内的单次确认弹窗：不调用浏览器 window.confirm，配色、图标与焦点反馈都跟随插件主题。
    function StewardConfirm(props) {
      var model = props.model
      var themeClass = props.themeClass
      var cardRef = React.useRef(null)
      var safeRef = React.useRef(null)
      var previousFocusRef = React.useRef(null)

      React.useEffect(function () {
        // The row action that opened this dialog may already be unmounted (the
        // inline More panel collapses on cancel). Prefer the explicitly supplied
        // stable trigger, e.g. the row's still-mounted More button.
        previousFocusRef.current = props.returnFocus && props.returnFocus.isConnected !== false ? props.returnFocus : document.activeElement
        return function () {
          var previous = previousFocusRef.current
          if (previous && previous.isConnected !== false && typeof previous.focus === 'function') {
            try { previous.focus({ preventScroll: true }) } catch (error) { /* the originating row may be gone */ }
          }
        }
      }, [])

      React.useEffect(function () {
        var node = safeRef.current
        if (node && typeof node.focus === 'function') {
          try { node.focus({ preventScroll: true }) } catch (error) { /* ignore */ }
        }
      }, [model.kind])

      function onKeyDown(event) {
        if (event.key === 'Escape') {
          if (event.preventDefault) event.preventDefault()
          if (event.stopPropagation) event.stopPropagation()
          props.onCancel()
          return
        }
        if (event.key !== 'Tab') return
        var root = cardRef.current
        if (!root) return
        var nodes = Array.prototype.slice.call(root.querySelectorAll('button:not(:disabled),[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])')).filter(function (node) { return node && node.offsetParent !== null })
        if (nodes.length === 0) { if (event.preventDefault) event.preventDefault(); return }
        var first = nodes[0]
        var last = nodes[nodes.length - 1]
        if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
          if (event.preventDefault) event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
          if (event.preventDefault) event.preventDefault()
          first.focus()
        }
      }

      var isDanger = model.tone === 'danger'
      var glyph = (model.kind === 'clear' || model.kind === 'recycle-clear') ? h(TrashIcon, { size: 17 }) : h(AlertTriangleIcon, { size: 17 })

      return h(React.Fragment, null,
        h('style', { key: 'steward-confirm-style' }, confirmCss),
        h('div', {
          key: 'steward-confirm-dialog',
          className: 'steward-fd-confirm-backdrop steward-fd-confirm ' + themeClass,
          onMouseDown: function (event) { if (event.target === event.currentTarget) { if (event.preventDefault) event.preventDefault(); props.onCancel() } },
        },
        h('div', {
          ref: cardRef, className: 'steward-fd-confirm-card', role: 'alertdialog', 'aria-modal': 'true',
          'aria-labelledby': 'steward-fd-confirm-title', 'aria-describedby': 'steward-fd-confirm-desc',
          'data-tone': isDanger ? 'danger' : 'amber', 'data-kind': model.kind || '', tabIndex: -1, onKeyDown: onKeyDown,
        },
          h('div', { className: 'steward-fd-confirm-head' },
            h('div', { className: 'steward-fd-confirm-glyph', 'aria-hidden': 'true' }, glyph),
            h('h2', { id: 'steward-fd-confirm-title', className: 'steward-fd-confirm-title' }, model.title)
          ),
          h('p', { id: 'steward-fd-confirm-desc', className: 'steward-fd-confirm-desc' }, model.description),
          h('div', { className: 'steward-fd-confirm-foot' },
            h('button', { ref: safeRef, type: 'button', className: 'steward-fd-confirm-btn', onClick: props.onCancel }, model.safeLabel || '取消'),
            h('button', { type: 'button', className: 'steward-fd-confirm-btn ' + (isDanger ? 'is-danger' : 'is-primary'), onClick: props.onConfirm }, model.actionLabel || '继续')
          )
        )
        )
      )
    }

    var css = `
/* ── dsh-dl-steward / compact task panel ───────────────────────── */
.steward-fd-pill{
  position:relative;display:flex;flex-direction:column;align-self:center;flex:0 0 auto;
  box-sizing:border-box;width:min(calc(95% - 30.4px),866.4px);max-width:calc(100% - 32px);min-width:0;
  min-height:18px;margin:1px auto -1px;overflow:hidden;pointer-events:auto;
  container-type:inline-size;container-name:steward-dock;
  font-family:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",ui-sans-serif,system-ui,sans-serif;
  font-size:11px;line-height:1.25;font-variant-numeric:tabular-nums;
  transition:background-color .2s ease,color .2s ease,border-color .16s ease,border-radius .18s ease,box-shadow .2s ease;
}
.steward-fd-pill.steward-fd-dark, .steward-fd-confirm.steward-fd-dark{
  --steward-bg:#191c28;--steward-border:rgba(154,169,207,.20);--steward-line:rgba(154,169,207,.105);
  --steward-text:#e9edfa;--steward-text-2:#bdc8e1;--steward-muted:#9ba8c4;--steward-faint:#8d9bb8;
  --steward-track:rgba(150,166,205,.065);--steward-head-bg:rgba(150,166,205,.035);--steward-row-hover:rgba(150,166,205,.058);
  --steward-head-hover:rgba(150,166,205,.07);
  --steward-control-bg:rgba(150,166,205,.055);--steward-control-border:rgba(150,166,205,.18);--steward-control-hover:rgba(150,166,205,.125);
  --steward-seg-track:rgba(150,166,205,.17);--steward-orb-track:rgba(150,166,205,.42);--steward-more-bg:rgba(150,166,205,.075);
  --steward-blue:#83b5ff;--steward-blue-soft:rgba(94,158,255,.13);--steward-blue-border:rgba(123,176,255,.32);
  --steward-search-focus-border:rgba(131,181,255,.68);
  --steward-green:#5edb96;
  --steward-amber:#f3bd67;--steward-amber-soft:rgba(243,189,103,.11);--steward-amber-border:rgba(243,189,103,.27);
  --steward-red:#f68c95;--steward-red-soft:rgba(246,140,149,.10);--steward-red-border:rgba(246,140,149,.26);
  --steward-gray:#8e9bb4;--steward-gray-soft:rgba(142,155,180,.10);
  --steward-fill-blue:rgba(105,165,255,.25);--steward-edge-blue:rgba(137,188,255,.90);
  --steward-fill-green:rgba(74,222,128,.18);
  --steward-fill-amber:rgba(251,191,36,.21);--steward-edge-amber:rgba(253,224,71,.86);
  --steward-fill-red:rgba(248,113,113,.23);--steward-edge-red:rgba(252,165,165,.88);
  --steward-fill-gray:rgba(148,163,184,.13);--steward-edge-gray:rgba(148,163,184,.50);
  --steward-fill-missing:rgba(148,163,184,.17);
  --steward-shadow-pill:0 2px 12px rgba(5,9,22,.24),inset 0 1px 0 rgba(255,255,255,.028);
  --steward-shadow-open:0 12px 30px rgba(4,8,20,.34),inset 0 1px 0 rgba(255,255,255,.035);
  --steward-cols-bg:#242d47;--steward-cols-line:rgba(131,160,230,.28);--steward-cols-text:#b6c5e3;
  --steward-scroll-track:rgba(150,166,205,.10);--steward-scroll-thumb-a:rgba(150,176,235,.40);--steward-scroll-thumb-b:rgba(131,181,255,.52);--steward-scroll-thumb-hover:rgba(151,196,255,.78);
}
.steward-fd-pill.steward-fd-light, .steward-fd-confirm.steward-fd-light{
  --steward-bg:#fbfcff;--steward-border:rgba(66,86,130,.18);--steward-line:rgba(66,86,130,.105);
  --steward-text:#20283b;--steward-text-2:#455470;--steward-muted:#5d6b85;--steward-faint:#62708a;
  --steward-track:rgba(90,113,162,.065);--steward-head-bg:rgba(90,113,162,.04);--steward-row-hover:rgba(90,113,162,.045);
  --steward-head-hover:rgba(90,113,162,.055);
  --steward-control-bg:rgba(90,113,162,.05);--steward-control-border:rgba(74,94,140,.17);--steward-control-hover:rgba(90,113,162,.11);
  --steward-seg-track:rgba(74,94,140,.15);--steward-orb-track:rgba(90,113,162,.34);--steward-more-bg:rgba(90,113,162,.065);
  --steward-blue:#1d58d4;--steward-blue-soft:rgba(37,99,235,.085);--steward-blue-border:rgba(37,99,235,.22);
  --steward-search-focus-border:rgba(37,99,235,.62);
  --steward-green:#0d7740;
  --steward-amber:#8e5005;--steward-amber-soft:rgba(217,140,38,.105);--steward-amber-border:rgba(190,120,24,.25);
  --steward-red:#b83242;--steward-red-soft:rgba(210,90,80,.085);--steward-red-border:rgba(210,90,80,.23);
  --steward-gray:#69758c;--steward-gray-soft:rgba(105,117,140,.09);
  --steward-fill-blue:rgba(59,130,246,.115);--steward-edge-blue:rgba(37,99,235,.60);
  --steward-fill-green:rgba(52,168,83,.115);
  --steward-fill-amber:rgba(217,140,38,.13);--steward-edge-amber:rgba(190,115,20,.58);
  --steward-fill-red:rgba(210,90,80,.12);--steward-edge-red:rgba(185,65,55,.56);
  --steward-fill-gray:rgba(128,128,128,.085);--steward-edge-gray:rgba(128,128,128,.38);
  --steward-fill-missing:rgba(100,116,139,.14);
  --steward-shadow-pill:0 2px 10px rgba(39,57,105,.09),inset 0 1px 0 rgba(255,255,255,.85);
  --steward-shadow-open:0 12px 28px rgba(39,57,105,.13),inset 0 1px 0 rgba(255,255,255,.85);
  --steward-cols-bg:#e5edfb;--steward-cols-line:rgba(37,99,235,.20);--steward-cols-text:#3d527a;
  --steward-scroll-track:rgba(74,94,140,.12);--steward-scroll-thumb-a:rgba(88,118,176,.38);--steward-scroll-thumb-b:rgba(37,99,235,.46);--steward-scroll-thumb-hover:rgba(37,99,235,.68);
}
.steward-fd-pill, .steward-fd-pill *{box-sizing:border-box}
.steward-fd-pill{background:var(--steward-bg);color:var(--steward-text);border:1px solid var(--steward-border);box-shadow:var(--steward-shadow-pill)}
.steward-fd-pill[data-expanded="true"]{border-radius:14px;box-shadow:var(--steward-shadow-open)}
.steward-fd-pill[data-expanded="false"]{border-radius:999px;min-height:18px}
.steward-fd-pill[data-notice="true"]{border-color:rgba(210,90,80,.48)}
.steward-fd-pill .steward-fd-head{position:relative;display:flex;align-items:center;flex-wrap:nowrap;gap:6px;flex:0 0 auto;min-width:0;min-height:20px;padding:0 8px;overflow:hidden;white-space:nowrap;cursor:pointer;user-select:none;transition:background-color .15s ease}
.steward-fd-pill .steward-fd-head:hover{background:var(--steward-head-hover)}
.steward-fd-pill[data-expanded="false"] .steward-fd-head{border-radius:999px;min-height:18px}
.steward-fd-pill[data-expanded="true"] .steward-fd-head:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:-3px;border-radius:12px}
.steward-fd-pill .steward-fd-head > svg{width:12px;height:12px}
.steward-fd-pill .steward-fd-title{position:relative;z-index:1;display:flex;align-items:center;justify-content:flex-start;flex:1 1 auto;min-width:0;height:18px;padding:0 8px;overflow:hidden;border-radius:5px;text-align:left;white-space:nowrap;font-size:11px;font-weight:600;line-height:18px;letter-spacing:.01em;pointer-events:none}
.steward-fd-pill .steward-fd-title[data-progress="true"]{min-width:132px}
.steward-fd-pill[data-expanded="false"] .steward-fd-title{height:16px;line-height:16px}
/* 段数超出可展示上限时优先保留「另有 N 个任务」，不再挤占位置的明细。 */
.steward-fd-pill .steward-fd-warn-badge{display:grid;place-items:center;flex:0 0 auto;width:15px;height:15px;border-radius:50%;border:1px solid var(--steward-red-border);background:var(--steward-red-soft);color:var(--steward-red);font-size:9.5px;font-weight:700;line-height:1}
.steward-fd-pill .steward-fd-warn-badge[data-tone="success"]{border-color:var(--steward-blue-border);background:var(--steward-blue-soft);color:var(--steward-blue)}
.steward-fd-pill .steward-fd-notice-text{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-red);font-size:11px;font-weight:500}
.steward-fd-pill .steward-fd-head-actions{display:inline-flex;align-items:center;gap:1px;flex:0 0 auto}
.steward-fd-pill .steward-fd-cleanup-used{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-red);font-family:inherit;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:color .14s ease,background-color .14s ease,border-color .14s ease}
.steward-fd-pill .steward-fd-cleanup-used:hover{color:var(--steward-red);background:var(--steward-red-soft);border-color:var(--steward-red-border)}
.steward-fd-pill .steward-fd-cleanup-used[data-cleanup-empty="true"]{opacity:.5}
.steward-fd-pill .steward-fd-cleanup-used:disabled{opacity:.45;cursor:not-allowed;background:transparent;color:var(--steward-muted);border-color:transparent}
.steward-fd-pill .steward-fd-cleanup-used:focus-visible, .steward-fd-pill .steward-fd-btn:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:1px}
/* F-03/F-04: persistent compact problem strip (never auto-hides; dismiss or success clears it) */
.steward-fd-pill[data-problem="true"]{border-color:var(--steward-red-border)}
.steward-fd-pill[data-problem="true"][data-expanded="false"]{border-radius:12px}
.steward-fd-pill .steward-fd-pill-error{display:flex;align-items:center;gap:6px;flex:0 0 auto;min-width:0;max-width:100%;padding:3px 8px;border-top:1px solid var(--steward-line);color:var(--steward-red);font-size:11px;line-height:1.35}
.steward-fd-pill[data-expanded="false"] .steward-fd-pill-error{padding:2px 10px 3px;border-top:0}
.steward-fd-pill .steward-fd-pill-error-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.steward-fd-pill .steward-fd-pill-notice{display:flex;align-items:center;flex:0 0 auto;min-width:0;max-width:100%;padding:3px 10px 4px;border-top:1px solid var(--steward-line);color:var(--steward-red);font-size:11px;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.steward-fd-pill .steward-fd-pill-notice[data-tone="success"]{color:var(--steward-blue)}
.steward-fd-pill[data-expanded="false"] .steward-fd-pill-notice{padding:2px 10px 3px;border-top:0}
.steward-fd-pill .steward-fd-quarantine-head{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0}
.steward-fd-pill .steward-fd-quarantine-count{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto;margin-left:auto;color:var(--steward-text-2);font-size:11px;font-weight:600}
.steward-fd-pill .steward-fd-pill-retry{flex:0 0 auto;height:18px;padding:0 7px;border:1px solid var(--steward-red-border);border-radius:6px;background:var(--steward-red-soft);color:var(--steward-red);font:inherit;font-size:10.5px;font-weight:600;line-height:16px;cursor:pointer;white-space:nowrap}
.steward-fd-pill .steward-fd-pill-error-x{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:18px;height:18px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--steward-muted);font:inherit;font-size:13px;line-height:1;cursor:pointer}
.steward-fd-pill .steward-fd-pill-error-x:hover{color:var(--steward-red)}
.steward-fd-pill .steward-fd-pill-retry:focus-visible,.steward-fd-pill .steward-fd-pill-error-x:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:1px}
.steward-fd-pill .steward-fd-chevron{display:grid;place-items:center;flex:0 0 auto;width:10px;height:10px;color:var(--steward-muted);transition:transform .18s ease}
.steward-fd-pill[data-expanded="true"] .steward-fd-chevron{transform:rotate(180deg)}
.steward-fd-pill .steward-fd-body{display:flex;flex-direction:column;align-self:stretch;min-width:0;border-top:1px solid var(--steward-line)}
.steward-fd-pill .steward-fd-tools{display:flex;align-items:center;height:24px;min-height:24px;max-height:24px;flex-wrap:nowrap;gap:6px;padding:0 10px;overflow:hidden;border-bottom:1px solid var(--steward-line)}
.steward-fd-pill .steward-fd-search{flex:1 1 150px;min-width:80px;height:18px;padding:0 8px;border:1px solid var(--steward-control-border);border-radius:6px;background:var(--steward-control-bg);color:var(--steward-text);font:inherit;font-size:11px;outline:none}
.steward-fd-pill .steward-fd-search:focus{border-color:var(--steward-search-focus-border);box-shadow:none;outline:none}
.steward-fd-pill .steward-fd-filters{display:flex;gap:3px;flex:0 1 auto;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
.steward-fd-pill .steward-fd-filter{flex:0 0 auto;height:18px;padding:0 7px;border:1px solid transparent;border-radius:5px;line-height:16px;background:transparent;color:var(--steward-muted);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.steward-fd-pill .steward-fd-filter[data-active="true"]{border-color:var(--steward-blue);background:var(--steward-blue-soft);color:var(--steward-text);font-weight:650}
.steward-fd-pill .steward-fd-filter:focus-visible{outline:2px solid var(--steward-blue);outline-offset:1px}
.steward-fd-pill .steward-fd-empty{display:flex;align-items:center;justify-content:center;box-sizing:border-box;height:29px;min-height:29px;padding:0 10px;text-align:center;color:var(--steward-muted);font-size:11px;line-height:19px}
.steward-fd-pill .steward-fd-scroll{display:flex;flex-direction:column;max-height:160px;overflow-x:hidden;overflow-y:scroll;overscroll-behavior:contain;scrollbar-gutter:stable}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar{width:6px}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar-button{display:none;width:0;height:0}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar-track{margin:2px 0 3px;border:1px solid transparent;border-radius:99px;background:var(--steward-scroll-track);background-clip:padding-box}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar-thumb{min-height:24px;border:1px solid transparent;border-radius:99px;background:linear-gradient(180deg,var(--steward-scroll-thumb-a),var(--steward-scroll-thumb-b));background-clip:padding-box}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar-thumb:hover{background:var(--steward-scroll-thumb-hover);background-clip:padding-box}
.steward-fd-pill .steward-fd-scroll::-webkit-scrollbar-thumb:active{background:var(--steward-blue);background-clip:padding-box}
.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-row{display:grid;align-items:center;min-width:0}
.steward-fd-pill .steward-fd-cols{position:relative;z-index:3;height:24px;flex:0 0 auto;border-bottom:1px solid var(--steward-cols-line);background-color:var(--steward-cols-bg);background-image:none;color:var(--steward-cols-text);font-size:11px;font-weight:600;letter-spacing:.025em;line-height:1;white-space:nowrap;text-align:center}
.steward-fd-pill .steward-fd-cols > span{min-width:0}
.steward-fd-pill .steward-fd-col-pct, .steward-fd-pill .steward-fd-col-ops{text-align:center}
.steward-fd-pill .steward-fd-pct{text-align:center}
.steward-fd-pill .steward-fd-row{transition:background-color .12s ease;cursor:pointer}
.steward-fd-pill .steward-fd-file{position:relative;display:flex;align-items:center;align-self:center;min-width:0;width:100%;height:20px;border-radius:6px;overflow:hidden;background:var(--steward-track);isolation:isolate}
.steward-fd-pill .steward-fd-file-fill{position:absolute;inset:0 auto 0 0;max-width:100%;border-radius:6px 3px 3px 6px;pointer-events:none;transition:width .45s linear,background-color .2s ease}
.steward-fd-pill .steward-fd-file-fill[data-status="downloading"], .steward-fd-pill .steward-fd-file-fill[data-status="queued"], .steward-fd-pill .steward-fd-file-fill[data-status="connecting"]{background:var(--steward-fill-blue)}
.steward-fd-pill .steward-fd-file-fill[data-status="completed"]{background:var(--steward-fill-green);border-radius:6px}
.steward-fd-pill .steward-fd-file-fill[data-status="paused"], .steward-fd-pill .steward-fd-file-fill[data-status="waiting_network"], .steward-fd-pill .steward-fd-file-fill[data-status="skipped"]{background:var(--steward-fill-amber)}
.steward-fd-pill .steward-fd-file-fill[data-status="failed"]{background:var(--steward-fill-red)}
.steward-fd-pill .steward-fd-file-fill[data-status="cancelled"]{background:var(--steward-fill-gray)}
.steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="downloading"], .steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="queued"], .steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="connecting"]{box-shadow:inset -1.5px 0 0 var(--steward-edge-blue)}
.steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="paused"], .steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="waiting_network"], .steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="skipped"]{box-shadow:inset -1.5px 0 0 var(--steward-edge-amber)}
.steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="failed"]{box-shadow:inset -1.5px 0 0 var(--steward-edge-red)}
.steward-fd-pill .steward-fd-file-fill[data-partial="true"][data-status="cancelled"]{box-shadow:inset -1.5px 0 0 var(--steward-edge-gray)}
/* Keep the recorded progress geometry, but drop all status hues when the bytes are no longer on disk. */
.steward-fd-pill .steward-fd-row .steward-fd-file-fill[data-storage="missing"]{background:var(--steward-fill-missing);box-shadow:none}
.steward-fd-pill .steward-fd-file-name{position:relative;z-index:1;display:block;width:100%;min-width:0;padding:0 7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;color:var(--steward-text);font-size:11px;font-weight:600;line-height:20px;letter-spacing:.005em}
.steward-fd-pill .steward-fd-status{display:inline-flex;align-items:center;justify-content:center;justify-self:center;gap:4px;width:100%;height:20px;padding:0 3px;border:0;border-radius:0;background:transparent;font-size:11px;font-weight:600;line-height:1;white-space:nowrap;text-align:center}
.steward-fd-pill .steward-fd-status-icon{display:none;flex:0 0 auto;align-items:center;justify-content:center;width:14px;height:14px;font-style:normal;line-height:1}
.steward-fd-pill .steward-fd-status-icon svg{display:block;flex:0 0 auto;width:13px;height:13px}
.steward-fd-pill .steward-fd-status[data-status="downloading"], .steward-fd-pill .steward-fd-status[data-status="queued"], .steward-fd-pill .steward-fd-status[data-status="connecting"]{color:var(--steward-blue)}
.steward-fd-pill .steward-fd-status[data-status="completed"]{color:var(--steward-green)}
.steward-fd-pill .steward-fd-status[data-status="paused"], .steward-fd-pill .steward-fd-status[data-status="waiting_network"], .steward-fd-pill .steward-fd-status[data-status="skipped"]{color:var(--steward-amber)}
.steward-fd-pill .steward-fd-status[data-status="failed"]{color:var(--steward-red)}
.steward-fd-pill .steward-fd-status[data-status="cancelled"]{color:var(--steward-gray)}
@keyframes steward-pulse{0%,100%{opacity:1}50%{opacity:.42}}
.steward-fd-pill .steward-fd-pct{min-width:0;font-size:11px;font-weight:600;color:var(--steward-text-2);white-space:nowrap}
.steward-fd-pill .steward-fd-size{display:flex;justify-content:center;min-width:0;overflow:hidden;white-space:nowrap;text-align:center}
.steward-fd-pill .steward-fd-size-wide{display:flex;flex:0 1 auto;flex-direction:column;align-items:center;justify-content:center;gap:1px;min-width:0;max-width:100%;text-align:center}
.steward-fd-pill .steward-fd-size-compact{display:none}
.steward-fd-pill .steward-fd-amount{max-width:100%;overflow:hidden;text-overflow:ellipsis;text-align:center;color:var(--steward-text-2);font-size:11px;line-height:11px;font-variant-numeric:tabular-nums}
.steward-fd-pill .steward-fd-detail{max-width:100%;overflow:hidden;text-overflow:ellipsis;text-align:center;color:var(--steward-muted);font-size:11px;line-height:11px;letter-spacing:.005em}
.steward-fd-pill .steward-fd-detail[data-error="true"]{color:var(--steward-red)}
.steward-fd-pill .steward-fd-actions{display:flex;align-items:center;justify-content:center;gap:4px;min-width:0;white-space:nowrap}
.steward-fd-pill .steward-fd-btn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;height:24px;min-width:0;margin:0;padding:0 7px;border:1px solid var(--steward-control-border);border-radius:5px;background:var(--steward-control-bg);color:var(--steward-text-2);font-family:inherit;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,opacity .14s ease}
.steward-fd-pill .steward-fd-btn:hover:not(:disabled){background:var(--steward-control-hover);border-color:var(--steward-control-border);color:var(--steward-text)}
.steward-fd-pill .steward-fd-btn:disabled{opacity:.45;cursor:default}
.steward-fd-pill .steward-fd-btn.steward-fd-primary{color:var(--steward-blue);border-color:var(--steward-blue-border);background:var(--steward-blue-soft)}
.steward-fd-pill .steward-fd-btn.steward-fd-primary:hover:not(:disabled){color:var(--steward-blue);border-color:var(--steward-blue-border);background:var(--steward-blue-soft);filter:brightness(1.08)}
.steward-fd-pill .steward-fd-btn.steward-fd-danger:hover:not(:disabled){color:var(--steward-red);border-color:var(--steward-red-border);background:var(--steward-red-soft)}
.steward-fd-pill .steward-fd-btn.steward-fd-warn{color:var(--steward-amber);border-color:var(--steward-amber-border);background:var(--steward-amber-soft)}
.steward-fd-pill .steward-fd-btn.steward-fd-warn:hover:not(:disabled){color:var(--steward-amber);border-color:var(--steward-amber-border);background:var(--steward-amber-soft);filter:brightness(1.08)}
.steward-fd-pill .steward-fd-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:0 0 auto;min-height:20px;padding:0 11px;border-top:1px solid var(--steward-line);background:var(--steward-head-bg);color:var(--steward-faint);font-size:11px;line-height:1.2;white-space:nowrap;overflow:hidden}
.steward-fd-pill .steward-fd-foot > span:first-child{flex:0 0 auto}
.steward-fd-pill .steward-fd-foot-right{display:flex;align-items:center;justify-content:flex-end;gap:10px;min-width:0;flex:1 1 auto;overflow:hidden}
.steward-fd-pill .steward-fd-foot-note{min-width:0;overflow:hidden;text-overflow:ellipsis;text-align:right;color:var(--steward-muted)}
.steward-fd-pill .steward-fd-version{flex:0 0 auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;font-variant-numeric:tabular-nums;color:var(--steward-muted)}
.steward-fd-pill .steward-fd-foot-credit{display:inline-flex;align-items:center;gap:3px;flex:0 0 auto;min-width:0;white-space:nowrap}
.steward-fd-pill .steward-fd-foot-brand{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;color:var(--steward-muted);font-weight:500}
.steward-fd-pill .steward-fd-foot-affix{flex:0 0 auto}
.steward-fd-pill .steward-fd-foot-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:16px;overflow:hidden;color:var(--steward-blue)}
.steward-fd-pill .steward-fd-foot-icon svg{display:block;flex:0 0 auto;width:16px;height:16px}
.steward-fd-pill [hidden]{display:none !important}
@container steward-dock (max-width:220px){
  .steward-fd-pill .steward-fd-foot-right{display:none}
}
@container steward-dock (max-width:150px){
  .steward-fd-pill .steward-fd-foot{gap:0}
  .steward-fd-pill .steward-fd-foot-affix{display:none}
}

/* 仅在窄于七列表格的下限时切成紧凑单行：大小/速度合成两行，状态收为图标徽标。 */
@container steward-dock (max-width:660px){
  .steward-fd-pill .steward-fd-cols{display:none}
  /* 操作列使用固定轨道，避免不同任务按钮数量不同时把状态/大小列推歪。 */
  .steward-fd-pill .steward-fd-row{grid-template-areas:"status file size actions"}
  .steward-fd-pill .steward-fd-file{grid-area:file}
  .steward-fd-pill .steward-fd-status{grid-area:status}
  .steward-fd-pill .steward-fd-pct{display:none}
  .steward-fd-pill .steward-fd-size{grid-area:size}
  .steward-fd-pill .steward-fd-actions{grid-area:actions}
}
@container steward-dock (max-width:760px){
  .steward-fd-pill .steward-fd-head{min-height:20px;padding:0 7px;gap:5px}
  .steward-fd-pill .steward-fd-title{font-size:11px}
  .steward-fd-pill .steward-fd-detail{font-size:11px}
  .steward-fd-pill .steward-fd-actions{gap:3px}
  .steward-fd-pill .steward-fd-btn{padding:0 6px}
  .steward-fd-pill .steward-fd-foot{min-height:20px;padding:0 8px;font-size:11px}
  .steward-fd-pill .steward-fd-foot-note{display:none}
}
@container steward-dock (max-width:680px){
  .steward-fd-pill .steward-fd-btn{padding:0 5px}
}
@container steward-dock (max-width:520px){
  .steward-fd-pill .steward-fd-actions{gap:3px}
  .steward-fd-pill .steward-fd-btn{padding:0 4px}
}
@media (prefers-reduced-motion:reduce){.steward-fd-pill,.steward-fd-pill *{animation:none!important;transition:none!important}.steward-fd-pill .steward-fd-orb{will-change:auto!important}}
/* 极窄遥测式状态条与操作层级 v0.3.3 */
.steward-fd-pill .steward-fd-telemetry{gap:6px;height:20px;min-height:20px;max-height:20px;padding:0 8px 0 7px;background:var(--steward-head-bg);border-bottom:1px solid var(--steward-line)}
.steward-fd-pill[data-expanded="false"] .steward-fd-telemetry{border-bottom-color:transparent}
.steward-fd-pill .steward-fd-telemetry:hover{background:var(--steward-head-hover)}
.steward-fd-pill .steward-fd-orb{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:17px;height:17px;color:var(--steward-gray)}
.steward-fd-pill .steward-fd-orb svg{display:block;flex:0 0 auto;width:17px;height:17px}
.steward-fd-pill .steward-fd-telemetry[data-mode="running"] .steward-fd-orb{color:var(--steward-blue)}
.steward-fd-pill .steward-fd-telemetry[data-mode="paused"] .steward-fd-orb{color:var(--steward-amber)}
.steward-fd-pill .steward-fd-orb .steward-fd-orb-value{transition:stroke-dashoffset .45s linear}
.steward-fd-pill .steward-fd-orb-pct{flex:0 0 auto;margin-left:-3px;min-width:23px;color:var(--steward-gray);font-size:10px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap}
.steward-fd-pill .steward-fd-telemetry[data-mode="paused"] .steward-fd-orb-pct{color:var(--steward-amber)}
/* 仅下载进行中让 17px 圆环闪烁：只动 transform/opacity（合成器属性），不触发布局；暂停、空闲与减少动效模式不跑动画。 */
@keyframes steward-orb-blink{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.9)}}
.steward-fd-pill .steward-fd-telemetry[data-mode="running"] .steward-fd-orb{animation:steward-orb-blink 1.4s ease-in-out infinite;will-change:transform,opacity}
/* 圆环保留 17px 占位，外径 15.47px；3.2 的描边向内加粗，内孔由 11.73px 收到 10.03px。发光随语义状态变色。 */
.steward-fd-pill.steward-fd-dark{--steward-orb-glow-amber:rgba(255,187,92,.92);--steward-rgb-1:#35e7ff;--steward-rgb-2:#5b8cff;--steward-rgb-3:#b56bff;--steward-rgb-4:#ff5fd2;--steward-rgb-5:#ffb347}
.steward-fd-pill.steward-fd-light{--steward-orb-glow-amber:rgba(217,140,38,.64);--steward-rgb-1:#0891b2;--steward-rgb-2:#2563eb;--steward-rgb-3:#7c3aed;--steward-rgb-4:#db2777;--steward-rgb-5:#d97706}
.steward-fd-pill .steward-fd-orb svg{filter:none}
/* 初始待机环只做轻微内收（外径 15.47→13.61px），一有下载或暂停待处理即恢复 17px 槽位内的完整尺寸。 */
.steward-fd-pill .steward-fd-orb[data-state="idle"] svg{transform:scale(.88);transform-origin:center}
/* 下载进行中：圆环、外发光与环后光晕一起循环 RGB 眩光色；暂停/空闲/减少动效仍保持各自语义色。 */
@keyframes steward-orb-rgb{
  0%,100%{color:var(--steward-rgb-1);filter:drop-shadow(0 0 1.25px var(--steward-rgb-1)) drop-shadow(0 0 3.75px var(--steward-rgb-1))}
  20%{color:var(--steward-rgb-2);filter:drop-shadow(0 0 1.25px var(--steward-rgb-2)) drop-shadow(0 0 3.75px var(--steward-rgb-2))}
  40%{color:var(--steward-rgb-3);filter:drop-shadow(0 0 1.25px var(--steward-rgb-3)) drop-shadow(0 0 3.75px var(--steward-rgb-3))}
  60%{color:var(--steward-rgb-4);filter:drop-shadow(0 0 1.25px var(--steward-rgb-4)) drop-shadow(0 0 3.75px var(--steward-rgb-4))}
  80%{color:var(--steward-rgb-5);filter:drop-shadow(0 0 1.25px var(--steward-rgb-5)) drop-shadow(0 0 3.75px var(--steward-rgb-5))}
}
@keyframes steward-orb-rgb-text{
  0%,100%{color:var(--steward-rgb-1)}20%{color:var(--steward-rgb-2)}40%{color:var(--steward-rgb-3)}60%{color:var(--steward-rgb-4)}80%{color:var(--steward-rgb-5)}
}
.steward-fd-pill .steward-fd-telemetry[data-mode="running"] .steward-fd-orb{position:relative}
.steward-fd-pill .steward-fd-telemetry[data-mode="running"] .steward-fd-orb svg{color:var(--steward-rgb-1);filter:drop-shadow(0 0 1.25px var(--steward-rgb-1)) drop-shadow(0 0 3.75px var(--steward-rgb-1));animation:steward-orb-rgb 3.2s linear infinite}
.steward-fd-pill .steward-fd-telemetry[data-mode="running"] .steward-fd-orb-pct{color:var(--steward-rgb-1);animation:steward-orb-rgb-text 3.2s linear infinite}
.steward-fd-pill .steward-fd-telemetry[data-mode="paused"] .steward-fd-orb svg{filter:drop-shadow(0 0 1.25px var(--steward-orb-glow-amber)) drop-shadow(0 0 3.5px var(--steward-orb-glow-amber))}
.steward-fd-pill .steward-fd-rail-wrap{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:44px}
.steward-fd-pill .steward-fd-rail{position:relative;display:flex;align-items:stretch;flex:1 1 auto;min-width:30px;height:6px;gap:3px;border-radius:99px;overflow:hidden}
.steward-fd-pill .steward-fd-seg{position:relative;display:block;flex:1 1 0;min-width:0;height:100%;border-radius:99px;overflow:hidden;background:var(--steward-seg-track)}
.steward-fd-pill .steward-fd-seg>i{display:block;height:100%;border-radius:inherit;background:var(--steward-blue-border);transition:width .45s linear,background-color .2s ease}
/* 状态计数、清理与折叠按钮始终成组贴右：有活动任务时由进度轨的弹性空间推开，无进度轨时由这里的 auto 右边距接管。 */
.steward-fd-pill .steward-fd-stats{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;margin-left:auto}
.steward-fd-pill .steward-fd-stat{display:inline-flex;align-items:center;justify-content:center;gap:3px;height:18px;min-width:23px;padding:0 6px;border:0;border-radius:99px;background:transparent;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}
.steward-fd-pill .steward-fd-led{display:block;width:5px;height:5px;border-radius:50%;background:currentColor}
.steward-fd-pill .steward-fd-stat.is-active{color:var(--steward-blue);background:transparent}
.steward-fd-pill .steward-fd-stat.is-done{color:var(--steward-green);background:transparent}
.steward-fd-pill .steward-fd-stat.is-bad{color:var(--steward-red);background:transparent}
.steward-fd-pill .steward-fd-telemetry .steward-fd-chevron{width:14px;height:14px}
.steward-fd-pill .steward-fd-chevron svg{width:14px;height:14px}
.steward-fd-pill .steward-fd-filter-count{display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:14px;margin-left:3px;padding:0 3px;border-radius:99px;background:var(--steward-control-bg);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:9px;font-weight:700;line-height:1;color:var(--steward-muted);vertical-align:1px}
.steward-fd-pill .steward-fd-filter[data-active="true"] .steward-fd-filter-count{background:var(--steward-blue-soft);color:var(--steward-blue)}
.steward-fd-pill .steward-fd-more .steward-fd-act-p-remove{color:var(--steward-red)}
.steward-fd-pill .steward-fd-actions .steward-fd-btn:disabled{color:var(--steward-faint);border-color:var(--steward-line);background:var(--steward-control-bg);opacity:.48;filter:grayscale(1)}
@container steward-dock (max-width:860px){
  .steward-fd-pill .steward-fd-actions .steward-fd-act-switch{display:inline-flex}
}
@container steward-dock (max-width:760px){
  .steward-fd-pill .steward-fd-telemetry{gap:4px;padding:0 6px 0 5px}
  .steward-fd-pill .steward-fd-stats{gap:4px}
  .steward-fd-pill .steward-fd-stat{min-width:21px;padding:0 5px}
}

/* 清晰任务行：大小、速度、剩余时间分列；仅保留「更多」入口，所有操作集中到展开卡片。 */
.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-row{grid-template-columns:48px minmax(180px,1fr) 36px 88px 55px 50px 40px;padding:0 10px;column-gap:6px}
.steward-fd-pill .steward-fd-size-wide .steward-fd-amount{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-text-2);font-size:11px;line-height:12px;font-variant-numeric:tabular-nums}
.steward-fd-pill .steward-fd-speed{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-blue);font-size:11px;font-weight:600;line-height:12px;font-variant-numeric:tabular-nums}
.steward-fd-pill .steward-fd-speed-cell,.steward-fd-pill .steward-fd-eta-cell{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;font-size:11px;line-height:12px;font-variant-numeric:tabular-nums}
.steward-fd-pill .steward-fd-speed-cell{color:var(--steward-blue);font-weight:600}
.steward-fd-pill .steward-fd-eta-cell{color:var(--steward-text-2);font-weight:500}
.steward-fd-pill .steward-fd-metric-empty{color:var(--steward-faint);font-weight:400}
.steward-fd-pill .steward-fd-actions .steward-fd-act-more{min-width:36px}
.steward-fd-pill .steward-fd-more .steward-fd-btn{height:16px;padding:0 7px;border-radius:5px}
.steward-fd-pill .steward-fd-more .steward-fd-act-pause{color:var(--steward-blue);border-color:var(--steward-blue-border);background:var(--steward-blue-soft)}
.steward-fd-pill .steward-fd-more .steward-fd-act-resume{font-weight:600}
.steward-fd-pill .steward-fd-more .steward-fd-act-p-remove{border-color:var(--steward-red-border);background:transparent}
.steward-fd-pill .steward-fd-more .steward-fd-act-p-remove:hover:not(:disabled){border-color:var(--steward-red-border);background:var(--steward-red-soft)}
/* 七列在常规桌面停靠宽度（约 676px）即可完整显示；仅在更窄处退回「大小 / 速度」双行。 */
@container steward-dock (max-width:660px){
  .steward-fd-pill .steward-fd-size-wide{display:none}
  .steward-fd-pill .steward-fd-speed-cell,.steward-fd-pill .steward-fd-eta-cell{display:none}
}

/* ── 20px table rhythm: header, data rows, expanded actions and empty state all match the footer ── */
.steward-fd-pill{--steward-table-row:20px}
.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-empty, .steward-fd-pill .steward-fd-row, .steward-fd-pill .steward-fd-more{height:var(--steward-table-row);min-height:var(--steward-table-row);max-height:var(--steward-table-row)}
.steward-fd-pill .steward-fd-row{overflow:hidden}
.steward-fd-pill .steward-fd-row .steward-fd-status{height:16px;padding:0;gap:0;line-height:1}
.steward-fd-pill .steward-fd-row .steward-fd-file{height:18px;border-radius:5px}
.steward-fd-pill .steward-fd-row .steward-fd-file-fill{border-radius:5px 2px 2px 5px}
.steward-fd-pill .steward-fd-row .steward-fd-file-fill[data-status="completed"]{border-radius:5px}
.steward-fd-pill .steward-fd-row .steward-fd-file-name{line-height:18px}
.steward-fd-pill .steward-fd-row .steward-fd-pct, .steward-fd-pill .steward-fd-row .steward-fd-speed-cell, .steward-fd-pill .steward-fd-row .steward-fd-eta-cell{line-height:18px}
.steward-fd-pill .steward-fd-row .steward-fd-size-wide{gap:0}
.steward-fd-pill .steward-fd-row .steward-fd-size-wide .steward-fd-amount{line-height:18px}
.steward-fd-pill .steward-fd-row .steward-fd-actions{height:18px;align-items:center}
.steward-fd-pill .steward-fd-row .steward-fd-btn{height:18px;padding:0 7px}
.steward-fd-pill .steward-fd-row .steward-fd-actions .steward-fd-btn{border:0;background:transparent}
.steward-fd-pill .steward-fd-row .steward-fd-file, .steward-fd-pill .steward-fd-row .steward-fd-file-fill, .steward-fd-pill .steward-fd-row .steward-fd-file-fill[data-status="completed"]{border-radius:0}
/* Expanded actions stay on one compact line; only on extreme widths do they scroll horizontally instead of growing taller. */
.steward-fd-pill .steward-fd-more::-webkit-scrollbar{display:none}
@container steward-dock (max-width:660px){
  .steward-fd-pill .steward-fd-scroll{max-height:140px}
  .steward-fd-pill .steward-fd-row .steward-fd-size{display:flex;align-items:center;justify-content:center;line-height:18px}
  /* Size and speed share one line inside the 20px row instead of stacking into a 25px block. */
  .steward-fd-pill .steward-fd-size-compact{display:flex;flex-direction:row;align-items:center;justify-content:center;gap:5px;min-width:0;max-width:100%;height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-text-2);font-size:11px;line-height:20px;font-variant-numeric:tabular-nums}
  .steward-fd-pill .steward-fd-size-compact .steward-fd-amount, .steward-fd-pill .steward-fd-size-compact .steward-fd-speed{flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;line-height:18px}
  .steward-fd-pill .steward-fd-more .steward-fd-btn{height:16px;padding:0 6px}
}
@container steward-dock (max-width:520px){
  /* Keep both the filename and the compact size + speed readout legible on one line. */
  .steward-fd-pill .steward-fd-row .steward-fd-size-compact{gap:3px}
  .steward-fd-pill .steward-fd-row .steward-fd-size-compact .steward-fd-amount, .steward-fd-pill .steward-fd-row .steward-fd-size-compact .steward-fd-speed{font-size:10.5px;letter-spacing:-.005em}
}
.steward-fd-pill .steward-fd-used-badge{position:static;display:inline-flex;align-items:center;flex:0 0 auto;height:14px;margin-left:2px;padding:0 5px;border:1px solid var(--steward-task-border,var(--steward-blue-border));border-radius:4px;background:var(--steward-task-soft,var(--steward-blue-soft));color:var(--steward-task-text,var(--steward-blue));font-size:9px;font-weight:600;line-height:1;white-space:nowrap;pointer-events:none}
.steward-fd-pill .steward-fd-used-badge[data-usage="cleaned"]{background:var(--steward-gray-soft);border-color:var(--steward-control-border);color:var(--steward-muted)}
/* ── A-style task cards: full-height square left rail, compact two-line rows ── */
.steward-fd-pill.steward-fd-dark{
  --steward-card-bg:rgba(150,166,205,.035);--steward-card-hover:rgba(150,166,205,.065);
  --steward-tone-0:#5B9DFF;--steward-tone-0-soft:rgba(91,157,255,.15);--steward-tone-0-fill:rgba(91,157,255,.27);--steward-tone-0-edge:#86bbff;--steward-tone-0-border:rgba(91,157,255,.46);--steward-tone-0-text:#a9ceff;
  --steward-tone-1:#33C6C9;--steward-tone-1-soft:rgba(51,198,201,.15);--steward-tone-1-fill:rgba(51,198,201,.24);--steward-tone-1-edge:#72e0e2;--steward-tone-1-border:rgba(51,198,201,.45);--steward-tone-1-text:#8fe6e8;
  --steward-tone-2:#A485FF;--steward-tone-2-soft:rgba(164,133,255,.16);--steward-tone-2-fill:rgba(164,133,255,.25);--steward-tone-2-edge:#bea8ff;--steward-tone-2-border:rgba(164,133,255,.46);--steward-tone-2-text:#ccbaff;
  --steward-tone-3:#F28CB1;--steward-tone-3-soft:rgba(242,140,177,.15);--steward-tone-3-fill:rgba(242,140,177,.23);--steward-tone-3-edge:#f7aec7;--steward-tone-3-border:rgba(242,140,177,.45);--steward-tone-3-text:#ffb9d1;
  --steward-tone-4:#FFB454;--steward-tone-4-soft:rgba(255,180,84,.15);--steward-tone-4-fill:rgba(255,180,84,.23);--steward-tone-4-edge:#ffcb7e;--steward-tone-4-border:rgba(255,180,84,.45);--steward-tone-4-text:#ffd39a;
}
.steward-fd-pill.steward-fd-light{
  --steward-card-bg:rgba(90,113,162,.035);--steward-card-hover:rgba(90,113,162,.06);
  --steward-tone-0:#2563EB;--steward-tone-0-soft:rgba(37,99,235,.09);--steward-tone-0-fill:rgba(37,99,235,.18);--steward-tone-0-edge:#2563EB;--steward-tone-0-border:rgba(37,99,235,.32);--steward-tone-0-text:#1d4fc4;
  --steward-tone-1:#0E9297;--steward-tone-1-soft:rgba(14,146,151,.09);--steward-tone-1-fill:rgba(14,146,151,.18);--steward-tone-1-edge:#0E9297;--steward-tone-1-border:rgba(14,146,151,.34);--steward-tone-1-text:#0a6e73;
  --steward-tone-2:#7455D9;--steward-tone-2-soft:rgba(116,85,217,.09);--steward-tone-2-fill:rgba(116,85,217,.18);--steward-tone-2-edge:#7455D9;--steward-tone-2-border:rgba(116,85,217,.34);--steward-tone-2-text:#5a3dbd;
  --steward-tone-3:#CA4F84;--steward-tone-3-soft:rgba(202,79,132,.09);--steward-tone-3-fill:rgba(202,79,132,.17);--steward-tone-3-edge:#CA4F84;--steward-tone-3-border:rgba(202,79,132,.32);--steward-tone-3-text:#a73869;
  --steward-tone-4:#B86A12;--steward-tone-4-soft:rgba(184,106,18,.09);--steward-tone-4-fill:rgba(184,106,18,.17);--steward-tone-4-edge:#B86A12;--steward-tone-4-border:rgba(184,106,18,.32);--steward-tone-4-text:#8d4e08;
}
.steward-fd-pill .steward-fd-row-wrap[data-tone="0"], .steward-fd-pill .steward-fd-seg[data-tone="0"]{--steward-task:var(--steward-tone-0);--steward-task-soft:var(--steward-tone-0-soft);--steward-task-fill:var(--steward-tone-0-fill);--steward-task-edge:var(--steward-tone-0-edge);--steward-task-border:var(--steward-tone-0-border);--steward-task-text:var(--steward-tone-0-text)}
.steward-fd-pill .steward-fd-row-wrap[data-tone="1"], .steward-fd-pill .steward-fd-seg[data-tone="1"]{--steward-task:var(--steward-tone-1);--steward-task-soft:var(--steward-tone-1-soft);--steward-task-fill:var(--steward-tone-1-fill);--steward-task-edge:var(--steward-tone-1-edge);--steward-task-border:var(--steward-tone-1-border);--steward-task-text:var(--steward-tone-1-text)}
.steward-fd-pill .steward-fd-row-wrap[data-tone="2"], .steward-fd-pill .steward-fd-seg[data-tone="2"]{--steward-task:var(--steward-tone-2);--steward-task-soft:var(--steward-tone-2-soft);--steward-task-fill:var(--steward-tone-2-fill);--steward-task-edge:var(--steward-tone-2-edge);--steward-task-border:var(--steward-tone-2-border);--steward-task-text:var(--steward-tone-2-text)}
.steward-fd-pill .steward-fd-row-wrap[data-tone="3"], .steward-fd-pill .steward-fd-seg[data-tone="3"]{--steward-task:var(--steward-tone-3);--steward-task-soft:var(--steward-tone-3-soft);--steward-task-fill:var(--steward-tone-3-fill);--steward-task-edge:var(--steward-tone-3-edge);--steward-task-border:var(--steward-tone-3-border);--steward-task-text:var(--steward-tone-3-text)}
.steward-fd-pill .steward-fd-row-wrap[data-tone="4"], .steward-fd-pill .steward-fd-seg[data-tone="4"]{--steward-task:var(--steward-tone-4);--steward-task-soft:var(--steward-tone-4-soft);--steward-task-fill:var(--steward-tone-4-fill);--steward-task-edge:var(--steward-tone-4-edge);--steward-task-border:var(--steward-tone-4-border);--steward-task-text:var(--steward-tone-4-text)}
/* Header is a sibling above the scroll lane, so its solid background spans the
   full panel width edge to edge, scrollbars start below it, and scrolled rows
   can never paint over it. 19px side padding matches 7px lane padding + row padding. */
.steward-fd-pill .steward-fd-scroll{padding:0 7px 5px}
.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-row, .steward-fd-pill .steward-fd-more{margin-right:0;border-right:0}
.steward-fd-pill .steward-fd-cols{margin:0;padding-left:19px;padding-right:19px}
.steward-fd-pill .steward-fd-row-wrap{position:relative;flex:0 0 auto;min-width:0;margin:0 0 4px;border-radius:0;background:var(--steward-card-bg);box-shadow:inset 0 0 0 1px var(--steward-line);transition:background-color .14s ease,box-shadow .14s ease}
.steward-fd-pill .steward-fd-row-wrap:last-child{margin-bottom:0}
.steward-fd-pill .steward-fd-row-wrap::before{content:"";position:absolute;left:0;top:0;bottom:0;z-index:4;width:3px;border-radius:0;background:var(--steward-task,var(--steward-blue));pointer-events:none}
.steward-fd-pill .steward-fd-row-wrap:hover{box-shadow:inset 0 0 0 1px var(--steward-task-border,var(--steward-line))}
.steward-fd-pill .steward-fd-row-wrap:hover:not([data-expanded="true"]){background:var(--steward-card-hover)}
.steward-fd-pill .steward-fd-row-wrap[data-expanded="true"]{background:linear-gradient(90deg,var(--steward-task-soft,var(--steward-blue-soft)),transparent 28%),var(--steward-card-bg);box-shadow:inset 0 0 0 1px var(--steward-task-border,var(--steward-blue-border))}
.steward-fd-pill .steward-fd-row{padding-left:12px;padding-right:6px;border-bottom:0;background:transparent}
.steward-fd-pill .steward-fd-more{position:relative;display:flex;flex-wrap:nowrap;align-items:center;gap:4px;margin:0;padding:1px 6px 1px 11px;border:0;border-top:1px solid var(--steward-line);border-radius:0;background:var(--steward-more-bg);overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
.steward-fd-pill .steward-fd-row .steward-fd-file-name{flex:1 1 auto;width:auto;padding:0 6px 0 5px;text-align:left;display:flex;align-items:center}
.steward-fd-pill .steward-fd-file-stem{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.steward-fd-pill .steward-fd-file-ext{flex:0 0 auto}
.steward-fd-pill .steward-fd-row .steward-fd-file-name.has-usage{padding-left:5px;padding-right:6px}
.steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-status="downloading"]:not([data-storage="missing"]), .steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-status="queued"]:not([data-storage="missing"]), .steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-status="connecting"]:not([data-storage="missing"]){background:var(--steward-task-fill,var(--steward-fill-blue))}
.steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-partial="true"][data-status="downloading"]:not([data-storage="missing"]), .steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-partial="true"][data-status="queued"]:not([data-storage="missing"]), .steward-fd-pill .steward-fd-row-wrap .steward-fd-file-fill[data-partial="true"][data-status="connecting"]:not([data-storage="missing"]){box-shadow:inset -1.5px 0 0 var(--steward-task-edge,var(--steward-edge-blue))}
.steward-fd-pill .steward-fd-row-wrap[data-status="downloading"] .steward-fd-status, .steward-fd-pill .steward-fd-row-wrap[data-status="queued"] .steward-fd-status, .steward-fd-pill .steward-fd-row-wrap[data-status="connecting"] .steward-fd-status, .steward-fd-pill .steward-fd-row-wrap[data-status="downloading"] .steward-fd-pct, .steward-fd-pill .steward-fd-row-wrap[data-status="queued"] .steward-fd-pct, .steward-fd-pill .steward-fd-row-wrap[data-status="connecting"] .steward-fd-pct{color:var(--steward-task-text,var(--steward-blue))}
.steward-fd-pill .steward-fd-seg[data-tone="0"], .steward-fd-pill .steward-fd-seg[data-tone="1"], .steward-fd-pill .steward-fd-seg[data-tone="2"], .steward-fd-pill .steward-fd-seg[data-tone="3"], .steward-fd-pill .steward-fd-seg[data-tone="4"]{background:var(--steward-task-soft,var(--steward-seg-track))}
.steward-fd-pill .steward-fd-seg[data-tone="0"]>i, .steward-fd-pill .steward-fd-seg[data-tone="1"]>i, .steward-fd-pill .steward-fd-seg[data-tone="2"]>i, .steward-fd-pill .steward-fd-seg[data-tone="3"]>i, .steward-fd-pill .steward-fd-seg[data-tone="4"]>i{background:var(--steward-task,var(--steward-blue-border))}
.steward-fd-pill .steward-fd-seg[data-status="paused"]{background:var(--steward-amber-soft)}
.steward-fd-pill .steward-fd-seg[data-status="paused"]>i{background:var(--steward-amber-border)}
.steward-fd-pill .steward-fd-seg[data-status="failed"]{background:var(--steward-red-soft)}
.steward-fd-pill .steward-fd-seg[data-status="failed"]>i{background:var(--steward-red-border)}
@container steward-dock (max-width:520px){
  .steward-fd-pill .steward-fd-cols{padding-left:16px;padding-right:18px}
  .steward-fd-pill .steward-fd-row{padding-left:9px;padding-right:5px}
  .steward-fd-pill .steward-fd-more{padding-left:9px;padding-right:5px}
}
/* Narrow layout keeps the readable status text (never an icon-only badge) and gives the
   reclaimed action track back to the filename. Row height and 4px card spacing are unchanged. */
@container steward-dock (max-width:660px){
  .steward-fd-pill .steward-fd-row .steward-fd-status{justify-self:center;justify-content:center;width:100%;height:16px;padding:0;border-radius:0;background:transparent;text-align:center}
  .steward-fd-pill .steward-fd-status-label{display:inline}
  .steward-fd-pill .steward-fd-row{grid-template-columns:46px minmax(0,1.65fr) minmax(0,1fr) 48px;column-gap:8px}
}
@container steward-dock (max-width:520px){
  .steward-fd-pill .steward-fd-row{grid-template-columns:46px minmax(0,1fr) minmax(0,120px) 42px;column-gap:4px}
}
/* Extreme narrow width: reclaim space from status, size and actions so the whole filename
   (including its extension) stays readable; when it still cannot fit, only the stem
   ellipsizes and the extension remains pinned at the end. Row height and 4px spacing stay intact. */
@container steward-dock (max-width:480px){
  .steward-fd-pill .steward-fd-row{grid-template-columns:28px minmax(0,1fr) minmax(0,116px) 38px;column-gap:3px}
  .steward-fd-pill .steward-fd-row .steward-fd-status{font-size:10.5px}
  .steward-fd-pill .steward-fd-row .steward-fd-status-label{display:none}
  .steward-fd-pill .steward-fd-row .steward-fd-status{justify-content:center;width:100%}
  .steward-fd-pill .steward-fd-row .steward-fd-status-icon{display:inline-flex}
  .steward-fd-pill .steward-fd-row .steward-fd-file-name{font-size:10.5px;padding-right:3px}
  .steward-fd-pill .steward-fd-row .steward-fd-file-name.has-usage{padding-right:3px}
  .steward-fd-pill .steward-fd-used-badge{padding:0 3px}
}
    `

    // Confirmation dialog styles live with StewardConfirm itself (not with the
    // dock stylesheet) so settings-only and dock-only mounts both get them.
    // The dialog carries its own theme variables and is only mounted while a
    // confirmation is open, so the rules are never injected twice.
    var confirmCss = `
/* ── compact single-step confirmation dialog: shared base ───── */
.steward-fd-confirm.steward-fd-dark{
  --steward-text:#e9edfa;--steward-text-2:#bdc8e1;
  --steward-control-bg:rgba(150,166,205,.055);--steward-control-border:rgba(150,166,205,.18);--steward-control-hover:rgba(150,166,205,.125);
  --steward-blue:#83b5ff;--steward-blue-soft:rgba(94,158,255,.13);--steward-blue-border:rgba(123,176,255,.32);
  --steward-amber:#f3bd67;--steward-amber-soft:rgba(243,189,103,.11);--steward-amber-border:rgba(243,189,103,.27);
  --steward-red:#f68c95;--steward-red-soft:rgba(246,140,149,.10);--steward-red-border:rgba(246,140,149,.26);
  --steward-modal-bg:#202536;--steward-modal-border:rgba(170,185,224,.17);--steward-modal-backdrop:rgba(4,7,15,.62);--steward-modal-shadow:0 22px 52px rgba(0,0,0,.55),0 3px 10px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.065);--steward-modal-danger-bg:#f48d99;--steward-modal-danger-hover:#ffa1ab;--steward-modal-danger-text:#2a0d13;
}
.steward-fd-confirm.steward-fd-light{
  --steward-text:#20283b;--steward-text-2:#455470;
  --steward-control-bg:rgba(90,113,162,.05);--steward-control-border:rgba(74,94,140,.17);--steward-control-hover:rgba(90,113,162,.11);
  --steward-blue:#1d58d4;--steward-blue-soft:rgba(37,99,235,.085);--steward-blue-border:rgba(37,99,235,.22);
  --steward-amber:#8e5005;--steward-amber-soft:rgba(217,140,38,.105);--steward-amber-border:rgba(190,120,24,.25);
  --steward-red:#b83242;--steward-red-soft:rgba(210,90,80,.085);--steward-red-border:rgba(210,90,80,.23);
}
.steward-fd-confirm-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--steward-modal-backdrop);-webkit-backdrop-filter:blur(3px) saturate(.92);backdrop-filter:blur(3px) saturate(.92);animation:steward-confirm-fade .16s ease-out both}
.steward-fd-confirm{--steward-modal-bg:#ffffff;--steward-modal-border:rgba(66,86,130,.16);--steward-modal-backdrop:rgba(30,42,72,.26);--steward-modal-shadow:0 16px 40px rgba(30,45,85,.2),0 3px 10px rgba(30,45,85,.08),inset 0 1px 0 rgba(255,255,255,.95);--steward-modal-danger-bg:#b83242;--steward-modal-danger-hover:#a02636;--steward-modal-danger-text:#ffffff;font-family:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",ui-sans-serif,system-ui,sans-serif;font-size:12px;line-height:1.45;font-variant-numeric:tabular-nums;color:var(--steward-text)}
.steward-fd-confirm, .steward-fd-confirm *{box-sizing:border-box}
.steward-fd-confirm-card{position:relative;width:min(320px,100%);max-height:calc(100dvh - 24px);overflow:auto;padding:14px 15px 13px;border:1px solid var(--steward-modal-border);border-radius:14px;background:var(--steward-modal-bg);color:var(--steward-text);box-shadow:var(--steward-modal-shadow);outline:none;animation:steward-confirm-rise .2s cubic-bezier(.2,.8,.2,1) both;--confirm-accent:var(--steward-amber);--confirm-soft:var(--steward-amber-soft);--confirm-border:var(--steward-amber-border)}
.steward-fd-confirm-card[data-tone="danger"]{--confirm-accent:var(--steward-red);--confirm-soft:var(--steward-red-soft);--confirm-border:var(--steward-red-border)}
.steward-fd-confirm-card::before{content:"";position:absolute;inset:0 0 auto;height:2px;border-radius:14px 14px 0 0;background:linear-gradient(90deg,var(--confirm-accent),transparent 72%);opacity:.82;pointer-events:none}
.steward-fd-confirm-head{display:flex;align-items:center;gap:9px;min-width:0}
.steward-fd-confirm-glyph{display:grid;place-items:center;flex:0 0 auto;width:30px;height:30px;border:1px solid var(--confirm-border);border-radius:9px;background:var(--confirm-soft);color:var(--confirm-accent)}
.steward-fd-confirm-glyph svg{display:block;flex:0 0 auto;width:17px;height:17px}
.steward-fd-confirm-title{margin:0;min-width:0;color:var(--steward-text);font-family:inherit;font-size:16px;font-weight:650;line-height:1.4;letter-spacing:.005em;text-wrap:balance}
.steward-fd-confirm-desc{margin:7px 0 0;color:var(--steward-text-2);font-size:12px;font-weight:400;line-height:1.65;text-wrap:pretty}
.steward-fd-confirm-foot{display:flex;align-items:center;justify-content:flex-end;gap:7px;margin-top:14px}
.steward-fd-confirm-btn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-width:64px;height:30px;margin:0;padding:0 13px;border:1px solid var(--steward-control-border);border-radius:8px;background:var(--steward-control-bg);color:var(--steward-text-2);font-family:inherit;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,filter .14s ease,transform .08s ease}
.steward-fd-confirm-btn:hover{background:var(--steward-control-hover);color:var(--steward-text)}
.steward-fd-confirm-btn:active{transform:translateY(1px)}
.steward-fd-confirm-btn:focus-visible{outline:2px solid var(--steward-blue);outline-offset:2px}
.steward-fd-confirm-btn.is-primary{color:var(--steward-blue);border-color:var(--steward-blue-border);background:var(--steward-blue-soft)}
.steward-fd-confirm-btn.is-primary:hover{color:var(--steward-blue);border-color:var(--steward-blue-border);background:var(--steward-blue-soft);filter:brightness(1.07)}
.steward-fd-confirm-btn.is-danger{color:var(--steward-modal-danger-text);border-color:transparent;background:var(--steward-modal-danger-bg);font-weight:650}
.steward-fd-confirm-btn.is-danger:hover{color:var(--steward-modal-danger-text);background:var(--steward-modal-danger-hover)}
@keyframes steward-confirm-fade{from{opacity:0}to{opacity:1}}
@keyframes steward-confirm-rise{from{opacity:0;transform:translateY(7px) scale(.985)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.steward-fd-confirm-backdrop,.steward-fd-confirm-card{animation:none!important}.steward-fd-confirm-btn{transition:none!important}}
@media (max-width:430px){.steward-fd-confirm-backdrop{padding:10px}.steward-fd-confirm-card{width:min(312px,100%);padding:13px 13px 12px;border-radius:13px}.steward-fd-confirm-btn{flex:1 1 0;min-width:0;height:32px}}
/* ── approved cleanup dialogs: inline icon + compact list with bounded height ── */
.steward-fd-cleanup-backdrop{overflow:auto;background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none}
.steward-fd-cleanup-card{position:relative;display:flex;flex-direction:column;width:min(400px,100%);max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);max-height:100%;margin:auto;overflow:auto;padding:15px 16px 13px;border:1px solid var(--steward-modal-border);border-radius:16px;background:var(--steward-modal-bg);color:var(--steward-text);box-shadow:0 20px 55px rgba(15,23,42,.26),0 6px 16px rgba(15,23,42,.12),var(--steward-modal-shadow);outline:none;animation:steward-confirm-rise .2s cubic-bezier(.2,.8,.2,1) both}
.steward-fd-confirm.steward-fd-dark .steward-fd-cleanup-card{box-shadow:0 24px 60px rgba(0,0,0,.62),0 6px 18px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.065)}
.steward-fd-cleanup-card[data-kind="clear"]{width:min(400px,100%)}
.steward-fd-cleanup-card[data-view="cleanup"]{width:min(400px,100%);height:min(352px,calc(100vh - 32px));height:min(352px,calc(100dvh - 32px));max-height:100%;overflow:hidden}
.steward-fd-cleanup-head,.steward-fd-cleanup-desc,.steward-fd-cleanup-stat,.steward-fd-cleanup-note,.steward-fd-cleanup-actions{flex:0 0 auto}
.steward-fd-cleanup-head{display:flex;align-items:center;gap:8px;margin-bottom:5px;min-width:0}
.steward-fd-cleanup-glyph{display:flex;align-items:center;justify-content:center;flex:0 0 auto;width:26px;height:26px;border-radius:8px;background:var(--steward-control-bg);color:var(--steward-muted)}
.steward-fd-cleanup-glyph[data-tone="danger"]{background:var(--steward-red-soft);color:var(--steward-red)}
.steward-fd-cleanup-glyph svg{display:block;width:15px;height:15px}
.steward-fd-cleanup-title{margin:0;min-width:0;color:var(--steward-text);font-size:17px;font-weight:700;line-height:1.35;letter-spacing:.005em}
.steward-fd-cleanup-desc{margin:0 0 8px;color:var(--steward-text-2);font-size:11px;line-height:1.5;text-wrap:pretty}
.steward-fd-cleanup-stat{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 9px;margin-bottom:8px;border:1px solid var(--steward-control-border);border-radius:9px;background:var(--steward-control-bg);color:var(--steward-muted);font-size:11px}
.steward-fd-cleanup-stat[data-tone="danger"]{border-color:var(--steward-red-border);background:var(--steward-red-soft);color:var(--steward-text-2)}
.steward-fd-cleanup-stat b{font-size:12px;font-weight:700;color:var(--steward-text);white-space:nowrap}
.steward-fd-cleanup-stat[data-tone="danger"] b{color:var(--steward-red)}
.steward-fd-cleanup-note{padding:6px 9px;margin-bottom:9px;border:1px dashed var(--steward-control-border);border-radius:9px;background:var(--steward-control-bg);color:var(--steward-muted);font-size:10px;line-height:1.45}
.steward-fd-cleanup-list{flex:0 1 auto;min-height:0;max-height:min(156px,30vh);max-height:min(156px,30dvh);overflow-y:auto;overscroll-behavior:contain;border:1px solid var(--steward-control-border);border-radius:9px;margin-bottom:8px;background:transparent;scrollbar-width:thin;scrollbar-color:var(--steward-control-border) transparent}
.steward-fd-cleanup-list::-webkit-scrollbar{width:6px}
.steward-fd-cleanup-list::-webkit-scrollbar-button{display:none}
.steward-fd-cleanup-list::-webkit-scrollbar-thumb{border-radius:99px;background:var(--steward-control-border)}
.steward-fd-cleanup-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;min-height:26px;padding:3px 7px;border:0;border-bottom:1px solid var(--steward-line);border-radius:0;background:transparent;color:var(--steward-text-2);font-family:inherit;font-size:11px;line-height:1.25;text-align:left;cursor:pointer}
.steward-fd-cleanup-row:last-child{border-bottom:0}
.steward-fd-cleanup-row:hover{background:var(--steward-control-bg)}
.steward-fd-cleanup-row:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:-1px}
.steward-fd-check{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:14px;height:14px;border:1.5px solid var(--steward-control-border);border-radius:4px;background:transparent}
.steward-fd-check[data-checked="true"]{border-color:var(--steward-red);background:var(--steward-red)}
.steward-fd-check[data-checked="true"]::after{content:"";width:6.5px;height:3.5px;border-left:1.6px solid #fff;border-bottom:1.6px solid #fff;transform:rotate(-45deg) translate(1px,-1px)}
.steward-fd-cleanup-file{display:flex;flex:1 1 auto;align-items:baseline;gap:5px;min-width:0}
.steward-fd-cleanup-file b{display:block;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-text);font-size:10.5px;font-weight:600;line-height:1.35}
.steward-fd-cleanup-file small{display:block;flex:0 1 auto;max-width:42%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-muted);font-size:9.5px;line-height:1.3}
.steward-fd-cleanup-size{flex:0 0 auto;color:var(--steward-muted);font-size:9.5px;line-height:1.3;font-variant-numeric:tabular-nums}
.steward-fd-cleanup-card[data-view="cleanup"] .steward-fd-cleanup-head{margin-bottom:8px}
.steward-fd-cleanup-sections{display:flex;flex-direction:column;gap:7px;flex:0 1 auto;min-height:0}
.steward-fd-cleanup-card[data-view="cleanup"] .steward-fd-cleanup-sections{flex:1 1 auto;overflow:hidden}
.steward-fd-cleanup-section{flex:0 1 auto;min-height:0;min-width:0;padding:8px 9px;border:1px solid var(--steward-control-border);border-radius:10px;background:var(--steward-control-bg)}
.steward-fd-cleanup-section[data-section="tasks"]{flex:0 0 auto;padding:6px 8px;background:transparent}
.steward-fd-cleanup-task-row{display:flex;align-items:center;gap:8px;min-width:0}
.steward-fd-cleanup-task-btn{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;height:25px;padding:0 10px;border:1px solid var(--steward-blue-border);border-radius:8px;background:var(--steward-blue-soft);color:var(--steward-blue);font-family:inherit;font-size:11px;font-weight:650;line-height:1;white-space:nowrap;cursor:pointer;transition:filter .14s ease,opacity .14s ease}
.steward-fd-cleanup-task-btn:hover:not(:disabled){filter:brightness(1.06)}
.steward-fd-cleanup-task-btn:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:2px}
.steward-fd-cleanup-task-btn:disabled{opacity:.45;cursor:not-allowed}
.steward-fd-cleanup-task-hint{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-muted);font-size:10px;line-height:1.35}
.steward-fd-cleanup-section[data-section="files"]{display:flex;flex:1 1 auto;flex-direction:column;min-height:0;padding:7px 8px 6px;overflow:hidden}
.steward-fd-cleanup-section-head{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;gap:8px;min-width:0;margin-bottom:2px}
.steward-fd-cleanup-section-title{color:var(--steward-text);font-size:11.5px;font-weight:700;line-height:1.35}
.steward-fd-cleanup-section-desc{flex:0 0 auto;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-text-2);font-size:10px;line-height:1.4}
.steward-fd-cleanup-section[data-section="files"] .steward-fd-cleanup-section-desc{margin-bottom:4px}
.steward-fd-cleanup-section .steward-fd-cleanup-list{margin-bottom:0;background:var(--steward-modal-bg)}
.steward-fd-cleanup-section[data-section="files"] .steward-fd-cleanup-list{flex:1 1 auto;min-height:0;max-height:none;margin-bottom:0;overflow-y:auto}
.steward-fd-cleanup-files-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto;min-width:0;margin-top:4px}
.steward-fd-cleanup-foot-tools{display:inline-flex;align-items:center;gap:5px;min-width:0}
.steward-fd-cleanup-selectall{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;gap:5px;height:22px;padding:0 7px;border:1px solid var(--steward-control-border);border-radius:6px;background:transparent;color:var(--steward-text-2);font-family:inherit;font-size:10px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}
.steward-fd-cleanup-selectall:hover{background:var(--steward-control-bg);color:var(--steward-text)}
.steward-fd-cleanup-selectall:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:2px}
.steward-fd-cleanup-removerecords{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;gap:5px;height:22px;padding:0 4px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-text-2);font-family:inherit;font-size:10px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}
.steward-fd-cleanup-removerecords:hover{background:var(--steward-control-bg);color:var(--steward-text)}
.steward-fd-cleanup-removerecords:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:2px}
.steward-fd-cleanup-selectall .steward-fd-check, .steward-fd-cleanup-removerecords .steward-fd-check{width:12px;height:12px;border-radius:3px}
.steward-fd-cleanup-selectall .steward-fd-check[data-checked="true"]::after, .steward-fd-cleanup-removerecords .steward-fd-check[data-checked="true"]::after{width:5.5px;height:3px;border-left-width:1.4px;border-bottom-width:1.4px}
.steward-fd-cleanup-selected{flex:0 0 auto;color:var(--steward-red);font-size:10px;font-weight:650;line-height:1.3;white-space:nowrap;font-variant-numeric:tabular-nums}
.steward-fd-cleanup-selected[data-selected-empty="true"]{color:var(--steward-muted);font-weight:500}
.steward-fd-cleanup-empty{padding:2px 0;color:var(--steward-muted);font-size:10.5px;line-height:1.5}
.steward-fd-cleanup-actions{display:flex;flex:0 0 auto;gap:7px;margin-top:8px}
.steward-fd-cleanup-btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--steward-control-border);border-radius:9px;background:var(--steward-control-bg);color:var(--steward-text-2);font-family:inherit;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,transform .08s ease}
.steward-fd-cleanup-btn:hover{background:var(--steward-control-hover);color:var(--steward-text)}
.steward-fd-cleanup-btn:active{transform:translateY(1px)}
.steward-fd-cleanup-btn:focus-visible{outline:2px solid var(--steward-blue);outline-offset:2px}
.steward-fd-cleanup-btn:disabled{opacity:.5;cursor:not-allowed}
.steward-fd-cleanup-btn.is-safe{flex:0 0 66px;background:var(--steward-modal-bg)}
.steward-fd-cleanup-btn.is-ok{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.steward-fd-cleanup-btn.is-ok.is-danger{border-color:transparent;background:var(--steward-modal-danger-bg);color:var(--steward-modal-danger-text);font-weight:650;box-shadow:0 4px 10px rgba(220,38,38,.18)}
.steward-fd-cleanup-btn.is-ok.is-danger:hover{background:var(--steward-modal-danger-hover);color:var(--steward-modal-danger-text)}
@media (max-width:430px){.steward-fd-cleanup-backdrop{padding:10px}.steward-fd-cleanup-card{width:min(390px,100%);max-height:calc(100vh - 20px);max-height:calc(100dvh - 20px);max-height:100%;padding:15px 14px 13px;border-radius:14px}.steward-fd-cleanup-card[data-view="cleanup"]{height:min(352px,calc(100vh - 20px));height:min(352px,calc(100dvh - 20px))}.steward-fd-cleanup-btn.is-safe{flex:0 0 64px}}
@media (max-height:520px){.steward-fd-cleanup-card{padding-top:12px;padding-bottom:10px}.steward-fd-cleanup-card[data-view="cleanup"]{height:min(300px,calc(100vh - 20px));height:min(300px,calc(100dvh - 20px))}.steward-fd-cleanup-card[data-view="recycle"] .steward-fd-cleanup-list{max-height:min(88px,24vh);max-height:min(88px,24dvh)}}
@media (prefers-reduced-motion:reduce){.steward-fd-cleanup-card,.steward-fd-cleanup-btn{animation:none!important;transition:none!important}}
.steward-fd-cleanup-tabs{display:flex;gap:4px;margin:0 0 8px;flex:0 0 auto}
.steward-fd-cleanup-tab{flex:1 1 0;height:26px;padding:0 8px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--steward-muted);font-family:inherit;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}
.steward-fd-cleanup-tab:hover{background:var(--steward-control-bg);color:var(--steward-text)}
.steward-fd-cleanup-tab[data-active="true"]{border-color:var(--steward-blue);background:var(--steward-blue-soft);color:var(--steward-text)}
.steward-fd-cleanup-tab:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:1px}
.steward-fd-quarantine-row{display:flex;align-items:center;gap:8px;padding:6px 9px;border-bottom:1px solid var(--steward-line)}
.steward-fd-quarantine-row:last-child{border-bottom:0}
.steward-fd-quarantine-info{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;min-width:0}
.steward-fd-quarantine-info b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-text);font-size:11px;font-weight:600}
.steward-fd-quarantine-info small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--steward-muted);font-size:10px}
.steward-fd-quarantine-actions{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto}
.steward-fd-quarantine-restore{flex:0 0 auto;height:24px;padding:0 8px;border:1px solid var(--steward-control-border);border-radius:6px;background:var(--steward-control-bg);color:var(--steward-text-2);font-family:inherit;font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.steward-fd-quarantine-restore:hover:not(:disabled){background:var(--steward-control-hover);color:var(--steward-text)}
.steward-fd-quarantine-restore:disabled{opacity:.5;cursor:not-allowed}
.steward-fd-quarantine-restore:focus-visible{outline:1.5px solid var(--steward-blue);outline-offset:2px}
.steward-fd-quarantine-delete{flex:0 0 auto;height:24px;padding:0 8px;border:1px solid var(--steward-red-border);border-radius:6px;background:transparent;color:var(--steward-red);font-family:inherit;font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.steward-fd-quarantine-delete:hover:not(:disabled){background:var(--steward-red-soft)}
.steward-fd-quarantine-delete:disabled{opacity:.5;cursor:not-allowed}
.steward-fd-quarantine-delete:focus-visible{outline:1.5px solid var(--steward-red);outline-offset:2px}
    `

    // 通过确认的紧凑清理弹窗：左对齐双按钮、图标在标题左侧，列表限高滚动，
    // 文件特别多或窗口很矮时也不会超出屏幕下边界。
    function StewardCleanupDialog(props) {
      var model = props.model
      var themeClass = props.themeClass
      var isDanger = model.tone === 'danger'
      var candidateList = Array.isArray(model.candidates) ? model.candidates : []
      var taskCandidates = Array.isArray(model.taskCandidates) ? model.taskCandidates : []
      var recycleList = Array.isArray(props.recycleBin) ? props.recycleBin : []
      var hasRecycle = recycleList.length > 0
      var initialTab = candidateList.length === 0 && taskCandidates.length === 0 && hasRecycle ? 'recycle' : 'cleanup'
      var initialSelected = {}
      candidateList.forEach(function (candidate) { initialSelected[candidate.id] = true })
      var selectedPair = React.useState(initialSelected)
      var selectedMap = selectedPair[0]
      var setSelectedMap = selectedPair[1]
      var anchorPair = React.useState(null)
      var anchorPos = anchorPair[0]
      var setAnchorPos = anchorPair[1]
      var tabPair = React.useState(initialTab)
      var activeTab = hasRecycle && tabPair[0] === 'recycle' ? 'recycle' : 'cleanup'
      var setActiveTab = tabPair[1]
      var removeRecordsPair = React.useState(false)
      var removeRecords = removeRecordsPair[0]
      var setRemoveRecords = removeRecordsPair[1]
      var cardRef = React.useRef(null)
      var safeRef = React.useRef(null)
      var previousFocusRef = React.useRef(null)

      React.useEffect(function () {
        previousFocusRef.current = props.returnFocus && props.returnFocus.isConnected !== false ? props.returnFocus : document.activeElement
        return function () {
          var previous = previousFocusRef.current
          if (previous && previous.isConnected !== false && typeof previous.focus === 'function') {
            try { previous.focus({ preventScroll: true }) } catch (error) { /* originating control may be gone */ }
          }
        }
      }, [])

      React.useEffect(function () {
        var node = safeRef.current
        if (node && typeof node.focus === 'function') {
          try { node.focus({ preventScroll: true }) } catch (error) { /* ignore */ }
        }
      }, [model.kind])

      var useAnchorEffect = React.useLayoutEffect || React.useEffect
      useAnchorEffect(function () {
        function updateAnchor() {
          var anchor = props.anchorRef && props.anchorRef.current ? props.anchorRef.current : props.anchor
          if (!anchor || typeof anchor.getBoundingClientRect !== 'function' || typeof window === 'undefined') return
          var rect = anchor.getBoundingClientRect()
          if (!rect || rect.width <= 0 || rect.height <= 0) return
          var gap = 4
          var edge = 10
          var right = Math.max(edge, Math.round(window.innerWidth - rect.right))
          var bottom = Math.max(edge, Math.round(window.innerHeight - rect.top + gap))
          var maxHeight = Math.max(96, Math.floor(rect.top - gap - edge))
          setAnchorPos(function (prev) {
            if (prev && prev.right === right && prev.bottom === bottom && prev.maxHeight === maxHeight) return prev
            return { right: right, bottom: bottom, maxHeight: maxHeight }
          })
        }
        updateAnchor()
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', updateAnchor)
          window.addEventListener('scroll', updateAnchor, true)
          return function () {
            window.removeEventListener('resize', updateAnchor)
            window.removeEventListener('scroll', updateAnchor, true)
          }
        }
      }, [model.kind, props.anchor, props.anchorRef])

      function onKeyDown(event) {
        if (event.key === 'Escape') {
          if (event.preventDefault) event.preventDefault()
          if (event.stopPropagation) event.stopPropagation()
          props.onCancel()
          return
        }
        if (event.key !== 'Tab') return
        var root = cardRef.current
        if (!root) return
        var nodes = Array.prototype.slice.call(root.querySelectorAll('button:not(:disabled)')).filter(function (node) { return node && node.offsetParent !== null })
        if (nodes.length === 0) { if (event.preventDefault) event.preventDefault(); return }
        var first = nodes[0]
        var last = nodes[nodes.length - 1]
        if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
          if (event.preventDefault) event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
          if (event.preventDefault) event.preventDefault()
          first.focus()
        }
      }

      function toggleCandidate(id) {
        setSelectedMap(function (prev) {
          var next = Object.assign({}, prev)
          if (next[id] === true) delete next[id]
          else next[id] = true
          return next
        })
      }

      var selectedIds = candidateList.filter(function (item) { return selectedMap[item.id] === true }).map(function (item) { return item.id })
      var allSelected = candidateList.length > 0 && selectedIds.length === candidateList.length
      function toggleAll() {
        if (candidateList.length === 0) return
        setSelectedMap(function () {
          var next = {}
          if (!allSelected) candidateList.forEach(function (item) { next[item.id] = true })
          return next
        })
      }
      var selectedBytes = candidateList.reduce(function (sum, item) {
        return sum + (selectedMap[item.id] === true ? (Number(item.size) || 0) : 0)
      }, 0)
      var taskIds = taskCandidates.map(function (item) { return item.id })

      function confirmRecycle() {
        if (activeTab === 'recycle') {
          if (recycleList.length > 0 && typeof props.onRecyclePurge === 'function') props.onRecyclePurge()
        }
      }
      function confirmTasks() {
        if (taskIds.length === 0) return
        props.onConfirm({ mode: 'tasks', ids: taskIds.slice() })
      }
      function confirmFiles() {
        if (selectedIds.length === 0) return
        props.onConfirm({ mode: 'files', ids: selectedIds.slice(), removeRecords: removeRecords === true })
      }

      var recycleRows = activeTab === 'recycle'
        ? h('div', { className: 'steward-fd-cleanup-list steward-fd-quarantine-list', role: 'list', 'aria-label': '回收站文件' },
          recycleList.map(function (item) {
            var metaParts = [formatBytes(Number(item.size) || 0)]
            if (item.deletedAt) metaParts.push(String(item.deletedAt).slice(0, 10))
            metaParts.push('下载管家清理')
            var restoreKey = 'recycle-restore:' + item.id
            var restoreBusy = !!(props.busy && props.busy[restoreKey])
            var purgeBusy = !!(props.busy && props.busy['recycle-purge'])
            return h('div', { key: 'recycle-' + item.id, className: 'steward-fd-quarantine-row', role: 'listitem', title: item.originalPath || '' },
              h('span', { className: 'steward-fd-quarantine-info' },
                h('b', null, item.fileName || item.id),
                h('small', null, metaParts.join(' · '))
              ),
              h('span', { className: 'steward-fd-quarantine-actions' },
                h('button', {
                  type: 'button', className: 'steward-fd-quarantine-restore', disabled: restoreBusy || purgeBusy || typeof props.onRecycleRestore !== 'function',
                  onClick: function (event) { if (event && event.stopPropagation) event.stopPropagation(); if (typeof props.onRecycleRestore === 'function') props.onRecycleRestore(item.id) },
                }, restoreBusy ? '恢复中…' : '恢复'),
                h('button', {
                  type: 'button', className: 'steward-fd-quarantine-delete', disabled: restoreBusy || purgeBusy || typeof props.onRecycleDelete !== 'function',
                  title: '彻底删除该回收站文件，无法恢复',
                  onClick: function (event) { if (event && event.stopPropagation) event.stopPropagation(); if (typeof props.onRecycleDelete === 'function') props.onRecycleDelete(item.id) },
                }, purgeBusy ? '删除中…' : '彻底删除')
              )
            )
          })
        )
        : null

      var mainSections = activeTab === 'cleanup'
        ? h('div', { className: 'steward-fd-cleanup-sections' },
            h('section', { className: 'steward-fd-cleanup-section', 'data-section': 'tasks' },
              h('div', { className: 'steward-fd-cleanup-task-row' },
                h('button', {
                  type: 'button', className: 'steward-fd-cleanup-task-btn',
                  disabled: taskIds.length === 0, onClick: confirmTasks,
                  title: taskIds.length > 0 ? '清理已完成且已不在磁盘或已清理的任务记录' : '没有可清理的任务记录',
                }, '任务清理' + (taskIds.length > 0 ? '（' + taskIds.length + ' 条）' : '')),
                h('span', { className: 'steward-fd-cleanup-task-hint', title: '只清理已完成且已不在磁盘或已清理（灰色显示）的任务；还在磁盘的走文件删除' }, '只清已完成且不在磁盘的任务')
              )
            ),
            h('section', { className: 'steward-fd-cleanup-section', 'data-section': 'files' },
              h('div', { className: 'steward-fd-cleanup-section-head' },
                h('span', { className: 'steward-fd-cleanup-section-title' }, '文件删除')
              ),
              h('p', { className: 'steward-fd-cleanup-section-desc', title: '只删除仍留在下载目录的已使用 / 已转移文件，移入系统回收站；失败会保留原文件并报错。' }, '删除下载目录中的已使用 / 已转移文件，移入系统回收站'),
              candidateList.length > 0
                ? h('div', { className: 'steward-fd-cleanup-list', role: 'group', 'aria-label': '可清理文件' },
                    candidateList.map(function (candidate) {
                      var checked = selectedMap[candidate.id] === true
                      var meta = [candidate.usageState === 'transferred' ? '已转移' : '已使用']
                      if (candidate.usedBy === 'open') meta.push('打开过')
                      else if (candidate.usedBy === 'manual') meta.push('手动标记')
                      if (candidate.transferredTo) meta.push(candidate.transferredTo)
                      return h('button', {
                        key: 'cleanup-' + candidate.id, type: 'button', className: 'steward-fd-cleanup-row',
                        role: 'checkbox', 'aria-checked': checked ? 'true' : 'false',
                        onClick: function (event) { if (event && event.stopPropagation) event.stopPropagation(); toggleCandidate(candidate.id) },
                      },
                        h('span', { className: 'steward-fd-check', 'data-checked': checked ? 'true' : 'false', 'aria-hidden': 'true' }),
                        h('span', { className: 'steward-fd-cleanup-file' },
                          h('b', { title: candidate.fileName }, candidate.fileName),
                          h('small', { title: meta.join(' · ') }, meta.join(' · '))
                        ),
                        h('span', { className: 'steward-fd-cleanup-size' }, formatBytes(candidate.size || 0))
                      )
                    })
                  )
                : h('div', { className: 'steward-fd-cleanup-empty' }, '暂无可清理文件'),
              candidateList.length > 0
                ? h('div', { className: 'steward-fd-cleanup-files-foot' },
                    h('div', { className: 'steward-fd-cleanup-foot-tools' },
                      h('button', {
                        type: 'button', className: 'steward-fd-cleanup-selectall',
                        'data-all': allSelected ? 'true' : 'false',
                        'aria-pressed': allSelected ? 'true' : 'false',
                        'aria-label': allSelected ? '取消全选' : '全选',
                        title: allSelected ? '取消全选' : '全选',
                        onClick: toggleAll,
                      },
                        h('span', { className: 'steward-fd-check', 'data-checked': allSelected ? 'true' : 'false', 'aria-hidden': 'true' }),
                        '全选'
                      ),
                      h('button', {
                        type: 'button', role: 'checkbox', className: 'steward-fd-cleanup-removerecords',
                        'data-checked': removeRecords ? 'true' : 'false',
                        'aria-checked': removeRecords ? 'true' : 'false',
                        title: '勾选后，该文件的任务记录也一并删除；不勾选则由上方任务清理按钮执行',
                        onClick: function () { setRemoveRecords(function (value) { return !value }) },
                      },
                        h('span', { className: 'steward-fd-check', 'data-checked': removeRecords ? 'true' : 'false', 'aria-hidden': 'true' }),
                        '清理记录'
                      )
                    ),
                    h('span', {
                      className: 'steward-fd-cleanup-selected',
                      'data-selected-empty': selectedIds.length === 0 ? 'true' : 'false',
                    }, '已选 ' + selectedIds.length + ' 项 · ' + formatBytes(selectedBytes))
                  )
                : null
            )
          )
        : null

      var hasCandidates = candidateList.length > 0
      var tabs = hasRecycle ? h('div', { className: 'steward-fd-cleanup-tabs', role: 'tablist', 'aria-label': '清理与回收站' },
        h('button', { type: 'button', role: 'tab', className: 'steward-fd-cleanup-tab', 'data-active': activeTab === 'cleanup' ? 'true' : 'false', 'aria-selected': activeTab === 'cleanup' ? 'true' : 'false', onClick: function () { setActiveTab('cleanup') } }, '清理'),
        h('button', { type: 'button', role: 'tab', className: 'steward-fd-cleanup-tab', 'data-active': activeTab === 'recycle' ? 'true' : 'false', 'aria-selected': activeTab === 'recycle' ? 'true' : 'false', onClick: function () { setActiveTab('recycle') } }, '回收站 (' + recycleList.length + ')')
      ) : null

      var recycleBytes = recycleList.reduce(function (sum, item) { var value = Number(item.size); return sum + (isFinite(value) && value > 0 ? value : 0) }, 0)
      var isRecycleView = activeTab === 'recycle'
      var titleText = isRecycleView ? '下载管家回收站' : (model.title || '清理')
      var descText = isRecycleView ? '这里只显示经下载管家清理到系统回收站的文件，可恢复到原下载位置，也可彻底删除。' : ''
      var statLabelText = '回收站可恢复文件'
      var statValueText = recycleList.length + ' 项 · ' + formatBytes(recycleBytes)
      var noteText = '只展示下载管家清理的文件，系统回收站中的其他文件不会出现在这里，也不会被一键清理。恢复时若原位置已有同名文件不会覆盖。'
      var recycleConfirmLabel = '一键清理' + (recycleList.length > 0 ? '（' + recycleList.length + ' 项）' : '')

      var footerButtons
      if (isRecycleView) {
        footerButtons = [
          h('button', { key: 'safe', ref: safeRef, type: 'button', className: 'steward-fd-cleanup-btn is-safe', onClick: props.onCancel }, '关闭'),
          h('button', { key: 'purge', type: 'button', className: 'steward-fd-cleanup-btn is-ok is-danger', disabled: recycleList.length === 0, onClick: confirmRecycle }, recycleConfirmLabel)
        ]
      } else {
        footerButtons = [
          h('button', { key: 'safe', ref: safeRef, type: 'button', className: 'steward-fd-cleanup-btn is-safe', onClick: props.onCancel }, '取消')
        ]
        if (hasCandidates) {
          footerButtons.push(h('button', {
            key: 'files', type: 'button', className: 'steward-fd-cleanup-btn is-ok is-danger',
            disabled: selectedIds.length === 0, onClick: confirmFiles,
          }, selectedIds.length > 0 ? '删除（' + selectedIds.length + ' 项）' : '请选择文件'))
        }
      }

      return h(React.Fragment, null,
        h('style', { key: 'steward-cleanup-style' }, confirmCss),
        h('div', {
          key: 'steward-cleanup-dialog',
          className: 'steward-fd-confirm-backdrop steward-fd-confirm steward-fd-cleanup-backdrop ' + themeClass,
          onMouseDown: function (event) { if (event.target === event.currentTarget) { if (event.preventDefault) event.preventDefault(); props.onCancel() } },
        },
        h('div', {
          ref: cardRef, className: 'steward-fd-cleanup-card', role: 'alertdialog', 'aria-modal': 'true',
          style: anchorPos ? {
            position: 'fixed', right: anchorPos.right + 'px', bottom: anchorPos.bottom + 'px',
            maxHeight: anchorPos.maxHeight + 'px', maxWidth: 'calc(100vw - 20px)', margin: '0',
          } : undefined,
          'aria-labelledby': 'steward-fd-cleanup-title', 'aria-describedby': descText ? 'steward-fd-cleanup-desc' : undefined,
          'data-kind': model.kind || '', 'data-view': activeTab, 'data-tone': isDanger ? 'danger' : 'neutral', tabIndex: -1, onKeyDown: onKeyDown,
        },
          h('div', { className: 'steward-fd-cleanup-head' },
            h('span', { className: 'steward-fd-cleanup-glyph', 'data-tone': isDanger ? 'danger' : 'neutral', 'aria-hidden': 'true' }, isDanger ? h(TrashIcon, { size: 16 }) : h(ListMinusIcon, { size: 16 })),
            h('h2', { id: 'steward-fd-cleanup-title', className: 'steward-fd-cleanup-title' }, titleText)
          ),
          descText ? h('p', { id: 'steward-fd-cleanup-desc', className: 'steward-fd-cleanup-desc' }, descText) : null,
          isRecycleView ? h('div', { className: 'steward-fd-cleanup-stat', 'data-tone': isDanger ? 'danger' : 'neutral' },
            h('span', null, statLabelText),
            h('b', null, statValueText)
          ) : null,
          tabs,
          mainSections,
          recycleRows,
          isRecycleView ? h('div', { className: 'steward-fd-cleanup-note' }, noteText) : null,
          h('div', { className: 'steward-fd-cleanup-actions' }, footerButtons)
        )
        )
      )
    }

    function isDarkUi() {
      try {
        var root = document.documentElement
        var body = document.body
        var cls = (root.className || "") + " " + (body.className || "")
        if (/\bdark\b|theme-dark|dark-theme/i.test(cls)) return true
        var cs = getComputedStyle(body).backgroundColor || getComputedStyle(root).backgroundColor || ""
        var m = cs.match(/rgba?\(([^)]+)\)/)
        if (m) {
          var p = m[1].split(",").map(function (x) { return parseFloat(x) })
          var a = p.length > 3 ? p[3] : 1
          if (a > 0.1) {
            var lum = (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255
            if (lum < 0.42) return true
            if (lum > 0.55) return false
          }
        }
        var scheme = getComputedStyle(root).colorScheme || ""
        if (/dark/.test(scheme)) return true
        if (/light/.test(scheme)) return false
        return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches)
      } catch (e) { return false }
    }
    var UPDATE_CHECK_URL = '/dl-steward/update-check'
    var UPDATE_INSTALL_URL = '/dl-steward/update/install'
    var UPDATE_STATUS_URL = '/dl-steward/update/status'
    var REPOSITORY_URL = 'https://github.com/mymofo/dsh-dl-steward'
    function themeSnapshotIsDark(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return null
      var active = snapshot.active
      if (active && (active.colorScheme === 'dark' || active.colorScheme === 'light')) return active.colorScheme === 'dark'
      return null
    }
    function currentThemeMode(snapshot) {
      var fromEvent = themeSnapshotIsDark(snapshot)
      if (fromEvent !== null) return fromEvent ? 'dark' : 'light'
      try {
        var ctx = pluginContext
        var theme = ctx && typeof ctx.get === 'function' ? ctx.get('theme') : (ctx && ctx.theme)
        if (theme && typeof theme.getTheme === 'function') {
          var fromService = themeSnapshotIsDark(theme.getTheme())
          if (fromService !== null) return fromService ? 'dark' : 'light'
        }
      } catch (e) { /* older host: fall through to DOM/media-query detection */ }
      return isDarkUi() ? 'dark' : 'light'
    }
    // Subscribe to the host Theme service instead of sampling the palette only
    // once during render. DOM + media-query observers remain as a fallback for
    // older hosts or a system color-scheme change that does not emit the event.
    function useStewardTheme() {
      var pair = React.useState(function () { return currentThemeMode(null) })
      var mode = pair[0]
      var setMode = pair[1]
      React.useEffect(function () {
        var alive = true
        function apply(snapshot) {
          if (!alive) return
          var next = currentThemeMode(snapshot)
          setMode(function (previous) { return previous === next ? previous : next })
        }
        var disposers = []
        try {
          var ctx = pluginContext
          if (ctx && typeof ctx.on === 'function') {
            var off = ctx.on('theme/change', function (snapshot) { apply(snapshot) })
            if (typeof off === 'function') disposers.push(off)
            else if (off && typeof off.dispose === 'function') disposers.push(function () { off.dispose() })
          }
        } catch (e) { /* fallback observers below */ }
        var observer = null
        if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
          observer = new MutationObserver(function () { apply(null) })
          var options = { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'] }
          try { observer.observe(document.documentElement, options); if (document.body) observer.observe(document.body, options) } catch (e) { /* ignore */ }
        }
        var media = null
        var mediaListener = null
        try {
          media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
          mediaListener = function () { apply(null) }
          if (media && typeof media.addEventListener === 'function') media.addEventListener('change', mediaListener)
        } catch (e) { /* ignore */ }
        apply(null)
        return function () {
          alive = false
          if (observer) observer.disconnect()
          if (media && mediaListener && typeof media.removeEventListener === 'function') { try { media.removeEventListener('change', mediaListener) } catch (e) { /* ignore */ } }
          for (var i = 0; i < disposers.length; i++) { try { disposers[i]() } catch (e) { /* ignore */ } }
        }
      }, [])
      return mode === 'dark'
    }
    function redactDiagText(value) {
      return String(value == null ? '' : value)
        .replace(/https?:\/\/[^\s"'<>]+/gi, '<redacted>')
        .replace(/([?&](?:token|sig|sign|signature|expires|policy|key-pair-id|x-amz-[^=&\s]+|authorization)=)[^&\s]*/gi, '$1<redacted>')
        .replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 <redacted>')
    }
    function buildTaskDiagnostics(task) {
      var d = task.diagnostics || {}
      var safeHealth = {}
      if (task.sourceHealth && typeof task.sourceHealth === 'object') {
        Object.keys(task.sourceHealth).forEach(function (host) {
          var h = task.sourceHealth[host] || {}
          safeHealth[host] = {
            successes: Number(h.successes) || 0, failures: Number(h.failures) || 0,
            openUntil: Number(h.openUntil) || 0, updatedAt: Number(h.updatedAt) || 0,
            lastError: redactDiagText(h.lastError || '').slice(0, 200),
          }
        })
      }
      var safeReport = null
      if (d.routeReport && typeof d.routeReport === 'object') {
        safeReport = {
          state: d.routeReport.state || '', selectedHost: d.routeReport.selectedHost || '', selectedRole: d.routeReport.selectedRole || '',
          reason: redactDiagText(d.routeReport.reason || '').slice(0, 120), startedAt: d.routeReport.startedAt || null, finishedAt: d.routeReport.finishedAt || null,
          routes: (Array.isArray(d.routeReport.routes) ? d.routeReport.routes : []).map(function (r) {
            return {
              host: r.host || '', role: r.role || '', state: r.state || '', attempts: Number(r.attempts) || 0, strikes: Number(r.strikes) || 0,
              bytesReceived: Number(r.bytesReceived) || 0, errorCode: r.errorCode || '', error: redactDiagText(r.error || '').slice(0, 200),
              lastAttemptAt: r.lastAttemptAt || null, lastProgressAt: r.lastProgressAt || null,
            }
          }),
        }
      }
      var safeSelection = null
      if (d.routeSelection && typeof d.routeSelection === 'object') {
        safeSelection = {
          state: d.routeSelection.state || '', reason: redactDiagText(d.routeSelection.reason || '').slice(0, 120),
          selectedHost: d.routeSelection.selectedHost || '', selectedRole: d.routeSelection.selectedRole || '',
          selectedBytesPerSec: Number(d.routeSelection.selectedBytesPerSec) || 0,
          candidates: (Array.isArray(d.routeSelection.candidates) ? d.routeSelection.candidates : []).slice(0, 24).map(function (c) {
            return { host: c.host || '', role: c.role || '', reachable: c.reachable === true, bytesPerSec: Number(c.bytesPerSec) || 0, errorCode: c.errorCode || '' }
          }),
        }
      }
      var safeRestart = null
      if (d.crossSourceRestart && typeof d.crossSourceRestart === 'object') {
        var n = d.crossSourceRestart
        safeRestart = {
          at: Number(n.at) || 0, fromHost: n.fromHost || '', toHost: n.toHost || '', fromBytes: Number(n.fromBytes) || 0,
          fromSize: n.fromSize == null ? null : Number(n.fromSize), fromPct: n.fromPct == null ? null : Number(n.fromPct),
          preservedBytes: Number(n.preservedBytes) || 0, preservedRouteHost: n.preservedRouteHost || '', highProgress: n.highProgress === true,
          reason: n.reason || '',
        }
      }
      var safe = {
        schema: 'dsh-dl-steward-task-diagnostics/v1',
        id: task.id, fileName: task.fileName || '', status: task.status || '', received: task.received || 0, size: task.size || null,
        verified: task.verified === true, sizeVerified: task.sizeVerified === true, integrityState: task.integrityState || '', digestSource: task.digestSource || '', mutableAsset: task.mutableAsset === true,
        parkedLaneCount: Number(task.parkedLaneCount) || 0, bestParkedReceived: Number(task.bestParkedReceived) || 0, bestParkedRouteHost: task.bestParkedRouteHost || '',
        origin: task.origin || null,
        errorCode: task.errorCode || null, error: task.error ? redactDiagText(task.error).slice(0, 500) : null,
        sourceHealth: safeHealth,
        diagnostics: {
          stage: d.stage || '', transportMode: d.transportMode || '', sourceIndex: d.sourceIndex || 0,
          rangeSupported: d.rangeSupported, rangeProbeStatus: d.rangeProbeStatus || 0, routeHost: d.routeHost || '',
          activeConnections: task.activeConnections || 0, configuredConnections: d.configuredConnections || 0, peakConnections: d.peakConnections || 0,
          accelerationState: d.accelerationState || '', speedUps: d.speedUps || 0, autoSpeedUpActive: d.autoSpeedUpActive === true,
          retries: d.retries || 0, stallRecoveries: d.stallRecoveries || 0, hostThrottleWaits: d.hostThrottleWaits || 0,
          tailHedges: d.tailHedges || 0, tailHedgeWins: d.tailHedgeWins || 0, stabilityDeferred: d.stabilityDeferred || 0,
          providerIntegrityStatus: d.providerIntegrityStatus || '', providerIntegritySource: d.providerIntegritySource || '',
          signedUrlRefreshes: d.signedUrlRefreshes || 0, lastSignedUrlRefreshStatus: d.lastSignedUrlRefreshStatus || 0,
          signedUrlRefreshesRemaining: d.signedUrlRefreshesRemaining == null ? null : d.signedUrlRefreshesRemaining,
          retryAfterUntil: d.retryAfterUntil || 0, averageSpeedBps: d.averageSpeedBps || 0,
          resumeResetReason: d.resumeResetReason || null, resumeResetPreservedBytes: Number(d.resumeResetPreservedBytes) || 0,
          resumeResetPreservedLaneCount: Number(d.resumeResetPreservedLaneCount) || 0,
          routeSelectionSkippedForResume: d.routeSelectionSkippedForResume === true,
          crossSourceResume: d.crossSourceResume === true, crossSourceResumeProof: d.crossSourceResumeProof || '',
          lastRouteRetryReason: d.lastRouteRetryReason || '', lastRouteRetryDelayMs: Number(d.lastRouteRetryDelayMs) || 0,
          lastRouteRetryReceived: Number(d.lastRouteRetryReceived) || 0,
          routeSelection: safeSelection, routeReport: safeReport, crossSourceRestart: safeRestart,
        },
      }
      return JSON.stringify(safe, null, 2)
    }
    function filterTasks(tasks, searchText, statusFilter) {
      var query = String(searchText || '').trim().toLowerCase()
      return (Array.isArray(tasks) ? tasks : []).filter(function (task) {
        if (statusFilter === 'active' && ACTIVE_STATUS[task.status] !== true) return false
        if (statusFilter === 'completed' && task.status !== 'completed') return false
        if (statusFilter === 'failed' && task.status !== 'failed') return false
        if (query === '') return true
        var haystack = [task.fileName || '', task.id || '', STATUS_LABEL[task.status] || task.status || '', task.origin && task.origin.label ? task.origin.label : ''].join(' ').toLowerCase()
        return haystack.indexOf(query) !== -1
      })
    }
    function TaskRow(props) {
      var task = props.task
      var busy = props.busy
      var [moreOpen, setMore] = React.useState(false)
      var pct = taskPct(task)
      var moreBtnRef = React.useRef(null)
      var panelRef = React.useRef(null)
      var statusKey = task.status || 'queued'
      var taskOrder = Number.isInteger(props.taskOrder) && props.taskOrder >= 0 ? props.taskOrder : 0
      var taskTone = String(taskOrder % 5)
      function toggleMore() { setMore(function (open) { return !open }) }
      React.useEffect(function () {
        if (!moreOpen) return
        if (panelRef.current) {
          // Busy/terminal rows can disable every action; never park focus on a
          // disabled control. Fall back to the panel itself (tabIndex=-1).
          var first = panelRef.current.querySelector('button:not(:disabled)')
          if (first) first.focus()
          else if (typeof panelRef.current.focus === 'function') panelRef.current.focus()
        }
        function onKey(event) { if (event.key === 'Escape') { setMore(false); if (moreBtnRef.current) moreBtnRef.current.focus() } }
        document.addEventListener('keydown', onKey)
        return function () { document.removeEventListener('keydown', onKey) }
      }, [moreOpen])
      var progressText = (Math.round(pct * 10) / 10) + '%'
      var statusLabel = STATUS_LABEL[task.status] || task.status
      var completed = task.status === 'completed'
      var cleanedFlag = !!(task.cleanedAt || task.cleanedBy === 'cleanup-used')
      // Old server or stale task payload: a cleaned task whose file is back at
      // the original download path (restored from the Recycle Bin) is used again.
      var isRestoredUsed = cleanedFlag && completed && task.fileExists === true
      var isCleaned = cleanedFlag && !isRestoredUsed
      var showUsageBadge = isCleaned || isRestoredUsed || task.usageState === 'used' || task.usageState === 'transferred'
      var finishedFileMissing = completed && task.fileExists === false
      var finishedFileAvailable = completed && !finishedFileMissing
      // The folder is for finding/cleaning real artifacts. Completed output
      // can be opened directly; a non-empty partial is only locatable.
      var partialAvailable = task.partialExists === true
      var canOpenFolder = finishedFileAvailable || partialAvailable
      var folderHint
      if (finishedFileAvailable) folderHint = undefined
      else if (partialAvailable) folderHint = completed
        ? '成品文件已不在；已下载的部分文件仍在磁盘，可打开所在文件夹查看或清理'
        : (task.status === 'failed'
          ? '下载失败，但已下载的部分文件仍在磁盘；可打开所在文件夹查看或清理'
          : '已下载的部分文件仍在磁盘；可打开所在文件夹查看或清理，不能直接打开半成品')
      else folderHint = finishedFileMissing
        ? '下载文件已被删除或移动，无法打开所在文件夹'
        : (task.status === 'failed'
          ? '下载失败，没有找到残留或可查看的文件，无法打开所在文件夹'
          : '下载尚未完成，磁盘上没有找到临时文件，无法打开所在文件夹')
      // Collapsed rows use the progress fill's hue as a storage cue:
      // status colour while bytes remain on this machine, neutral grey once they do not.
      // Older servers omit the fields; keep their existing colours and make no factual claim.
      var storageState = 'unknown'
      if (completed && typeof task.fileExists === 'boolean') storageState = task.fileExists ? 'present' : 'missing'
      else if (!completed && typeof task.partialExists === 'boolean') storageState = task.partialExists ? 'partial' : 'missing'
      var storageHint = storageState === 'present' ? '文件仍在本地硬盘'
        : storageState === 'partial' ? '本地硬盘保留部分文件'
          : storageState === 'missing' ? (completed ? '文件已不在本地硬盘' : '本地硬盘没有保留已下载文件') : ''
      var rowTitle = (task.filePath || task.fileName || task.id) + (storageHint ? ' · ' + storageHint : '')
      var progressLabel = (task.fileName || task.id || '任务') + ' 下载进度' + (storageHint ? '，' + storageHint : '')
      var canPause = task.canPause === true
      var canResume = task.canResume === true
      var terminal = TERMINAL_STATUS[task.status] === true
      var canReroute = !completed && task.status !== 'cancelled'
      var canCancel = ACTIVE_STATUS[task.status] === true && !terminal
      var slow = !terminal && task.speed > 0 && task.speed < SLOW_BPS
      var amount = formatBytes(task.received || 0) + (task.size > 0 ? ' / ' + formatBytes(task.size) : ' / 未知大小')
      var parts = [amount]
      var diag = task.diagnostics || {}
      if (task.origin && task.origin.label) parts.push('来自 ' + task.origin.label)
      if (task.status === 'downloading') {
        if (task.speed > 0) parts.push(formatBytes(task.speed) + '/s')
        if (task.eta > 0) parts.push('剩 ' + formatEta(task.eta))
      }
      var liveConnections = Number(task.activeConnections || diag.effectiveConnections || 0)
      if (task.status === 'downloading' && diag.transportMode === 'multi_connection' && liveConnections > 1) {
        parts.push(liveConnections + ' 活跃连接')
        if (diag.autoSpeedUpActive === true) parts.push('自动提速生效')
        else if (diag.accelerationState === 'testing') parts.push('提速验证中')
      } else if (task.status === 'downloading' && diag.transportMode === 'single_connection') {
        parts.push(diag.rangeSupported === false ? '单流 · 源不支持 Range' : '单流')
      }
      if (task.speedLimit > 0) parts.push('限速 ' + formatBytes(task.speedLimit) + '/s')
      if (task.verified === true) {
        var integrityProof = task.completionProof && task.completionProof.integrity
        var integrityLabel = integrityProof && integrityProof.algorithm === 'sha512' ? 'SHA-512'
          : integrityProof && integrityProof.algorithm === 'sha256' ? 'SHA-256' : 'SHA-256'
        var proofSource = integrityProof && integrityProof.source
        var proofSourceLabel = proofSource === 'npm_registry_integrity' ? 'npm'
          : proofSource === 'pypi_project_digest' ? 'PyPI'
            : proofSource === 'huggingface_lfs_oid' ? 'HuggingFace LFS'
              : proofSource === 'github_release_digest' ? 'GitHub Release' : ''
        parts.push(integrityLabel + ' 已验证' + (proofSourceLabel ? ' · ' + proofSourceLabel : ''))
      }
      if (slow) parts.push('偏慢')
      var metrics = taskTransferMetrics(task)
      var speedParts = []
      if (task.status === 'downloading') {
        if (metrics.speedValue !== '—') speedParts.push(metrics.speedValue)
        if (metrics.etaValue !== '—') speedParts.push('剩 ' + metrics.etaValue)
      }
      var speedText = speedParts.join(' · ')

      function stop(event) { if (event && event.stopPropagation) event.stopPropagation() }
      function actionButton(action, label, opts) {
        opts = opts || {}
        var key = action + ':' + task.id
        var clearPending = busy && busy.clear === true
        var disabled = (busy && busy[key] === true) || clearPending
        return h('button', {
          key: 'action-' + action,
          type: 'button',
          className: 'steward-fd-btn steward-fd-act-' + action + (opts.primary ? ' steward-fd-primary' : '') + (opts.danger ? ' steward-fd-danger' : '') + (opts.warn ? ' steward-fd-warn' : ''),
          disabled: disabled,
          title: opts.title || undefined, ref: opts.ref || undefined,
          onClick: function (event) { stop(event); props.onAction(action, task.id) },
        }, disabled ? '…' : label)
      }
      function uiButton(key, label, run, opts) {
        opts = opts || {}
        var clearPending = busy && busy.clear === true
        return h('button', {
          key: key,
          type: 'button',
          className: 'steward-fd-btn steward-fd-act-' + key + (opts.primary ? ' steward-fd-primary' : '') + (opts.danger ? ' steward-fd-danger' : '') + (opts.warn ? ' steward-fd-warn' : ''),
          ref: opts.ref || undefined, disabled: opts.disabled === true || (opts.listAction === true && clearPending) || (opts.busyKey ? (busy && busy[opts.busyKey] === true) : false),
          'aria-expanded': opts.expanded === undefined ? undefined : (opts.expanded ? 'true' : 'false'),
          'aria-controls': opts.controls || undefined,
          title: opts.title || undefined,
          onClick: function (event) { stop(event); run() },
        }, label)
      }
      var switchButton = uiButton('switch', '换源', function () { props.onAskAi(task) }, {
        warn: true, disabled: !canReroute,
        title: !canReroute ? '任务已结束，无需换源' : (task.status === 'failed' ? '这条下载失败了？点一下让 AI 去找可用的替代链接' : (slow ? '这条链接偏慢？点一下让 AI 去找更快的替代链接' : '让 AI 找一个更快的替代源，并直接交给下载管家下载')),
      })
      var cancelButton = uiButton('cancel', '取消', function () { setMore(false); props.onAction('cancel', task.id, moreBtnRef.current || null) }, {
        danger: true, disabled: !canCancel, listAction: true, busyKey: 'cancel:' + task.id,
        title: canCancel ? '取消下载并立即删除本次已下载的文件' : '任务已结束，无需取消',
      })
      var pauseButton = canPause ? actionButton('pause', '暂停') : null
      var resumeButton = canResume ? actionButton('resume', '继续', { primary: true }) : null
      var buttons = [uiButton('more', moreOpen ? '收起' : '更多', toggleMore, { title: moreOpen ? '收起更多操作' : '更多操作：暂停/继续、换源、取消、打开文件或文件夹、复制、移除记录', ref: moreBtnRef, expanded: moreOpen, controls: 'steward-fd-more-' + task.id })]

      var panel = null
      if (moreOpen) {
        var panelItems = []
        if (pauseButton) panelItems.push(pauseButton)
        if (resumeButton) panelItems.push(resumeButton)
        panelItems.push(switchButton)
        panelItems.push(cancelButton)
        if (completed && task.filePath) panelItems.push(uiButton('p-open', '打开', function () {
          if (!finishedFileMissing) props.onOpen(task, 'file')
        }, { primary: true, disabled: finishedFileMissing, title: finishedFileMissing ? '下载文件已被删除或移动，无法打开' : undefined }))
        if (task.folder) panelItems.push(uiButton('p-folder', '文件夹', function () {
          if (canOpenFolder) props.onOpen(task, finishedFileAvailable && task.filePath ? 'reveal' : 'folder')
        }, { disabled: !canOpenFolder, title: folderHint }))
        if (completed && task.fileExists !== false && task.filePath) {
          if (task.usageState === 'used' || task.usageState === 'transferred') {
            panelItems.push(uiButton('p-unmark-used', '取消标记', function () { props.onAction('unmark-used', task.id) }, { listAction: true, busyKey: 'unmark-used:' + task.id, title: '取消使用标记后，这个文件不会被「文件删除」自动勾选' }))
          } else {
            panelItems.push(uiButton('p-mark-used', '标记已使用', function () { props.onAction('mark-used', task.id) }, { listAction: true, busyKey: 'mark-used:' + task.id, title: '标记为已使用：之后可从任务栏顶部一键清理仍留在下载目录的原文件' }))
          }
        }
        if (task.url) panelItems.push(uiButton('p-url', '复制链接', function () { props.onCopy(task.url) }))
        if (task.fileName) panelItems.push(uiButton('p-name', '复制文件名', function () { props.onCopy(task.fileName) }))
        panelItems.push(uiButton('p-remove', '移除记录', function () { props.onAction('remove', task.id) }, { danger: true, listAction: true, busyKey: 'remove:' + task.id, title: '从任务列表移除这条记录（不删除磁盘文件）' }))
        panel = h('div', { className: 'steward-fd-more', role: 'group', 'aria-label': '更多操作', tabIndex: -1, id: 'steward-fd-more-' + task.id, ref: panelRef }, panelItems)
      }

      var metaText = parts.join(' · ')
      var displayName = task.fileName || task.id
      var extIndex = displayName.lastIndexOf('.')
      var splitExt = extIndex > 0 && displayName.length - extIndex <= 12 ? displayName.slice(extIndex) : ''
      var stemName = splitExt ? displayName.slice(0, extIndex) : displayName
      return h('div', { className: 'steward-fd-row-wrap', role: 'rowgroup', 'data-tone': taskTone, 'data-status': statusKey, 'data-expanded': moreOpen ? 'true' : 'false' },
        h('div', { className: 'steward-fd-row', role: 'row', title: rowTitle, 'data-storage': storageState, 'aria-expanded': moreOpen ? 'true' : 'false', onClick: toggleMore },
          h('span', { className: 'steward-fd-status', 'data-status': statusKey, role: 'cell', title: statusLabel, 'aria-label': statusLabel },
            h('span', { className: 'steward-fd-status-icon', 'aria-hidden': 'true' }, h(TaskStatusIcon, { status: statusKey })),
            h('span', { className: 'steward-fd-status-label' }, statusLabel)
          ),
          h('div', { className: 'steward-fd-file', role: 'cell' },
            h('span', { className: 'steward-fd-file-fill', 'data-status': statusKey, 'data-storage': storageState, 'data-partial': pct > 0 && pct < 100 ? 'true' : 'false', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(pct * 10) / 10), 'aria-label': progressLabel, style: { width: pct + '%' } }),
            showUsageBadge
              ? h('span', {
                  className: 'steward-fd-used-badge',
                  'data-usage': isCleaned ? 'cleaned' : (isRestoredUsed ? 'used' : task.usageState),
                  title: isCleaned
                    ? '已清理：已移入系统回收站，可在回收站页签恢复或彻底删除'
                    : (isRestoredUsed
                      ? '已使用：已从回收站恢复到原下载位置，会出现在「文件删除」候选中'
                      : (task.usageState === 'transferred' ? '已转移：会出现在「文件删除」候选中' : '已使用：会出现在「文件删除」候选中')),
                }, isCleaned ? '已清理' : (isRestoredUsed ? '已使用' : (task.usageState === 'transferred' ? '已转移' : '已使用')))
              : null,
            h('span', { className: 'steward-fd-file-name' + (showUsageBadge ? ' has-usage' : '') },
              h('span', { className: 'steward-fd-file-stem' }, stemName),
              splitExt ? h('span', { className: 'steward-fd-file-ext' }, splitExt) : null
            )
          ),
          h('span', { className: 'steward-fd-pct', role: 'cell' }, progressText),
          h('span', { className: 'steward-fd-size', role: 'cell', title: metaText },
            h('span', { className: 'steward-fd-size-wide' },
              h('span', { className: 'steward-fd-amount' }, amount)
            ),
            h('span', { className: 'steward-fd-size-compact' },
              h('span', { className: 'steward-fd-amount' }, amount),
              speedText === '' ? null : h('span', { className: 'steward-fd-speed' }, speedText)
            )
          ),
          h('span', { className: 'steward-fd-speed-cell' + (metrics.speedValue === '—' ? ' steward-fd-metric-empty' : ''), role: 'cell', title: '速度：' + metrics.speedValue }, metrics.speedValue),
          h('span', { className: 'steward-fd-eta-cell' + (metrics.etaValue === '—' ? ' steward-fd-metric-empty' : ''), role: 'cell', title: '剩余时间：' + metrics.etaValue }, metrics.etaValue),
          h('span', { className: 'steward-fd-actions', role: 'cell' }, buttons)
        ),
        panel
      )
    }

    // 只有存在进行中、已暂停、排队或失败的任务时才显示顶部进度轨；已完成记录和空列表不占位。
    function buildHeadlineRail(headline, metaText, headlineSummary, taskOrderById) {
      if (!headline || headline.length === 0) return null
      return h('span', { className: 'steward-fd-rail-wrap', role: 'group', 'aria-label': '顶部任务进度：' + headlineSummary, title: metaText },
        h('span', { className: 'steward-fd-rail' },
          headline.map(function (task) {
            var taskStatus = task.status || 'queued'
            var taskProgress = taskPct(task)
            var taskLabel = STATUS_LABEL[taskStatus] || taskStatus
            var taskText = (task.fileName || task.id || '任务') + ' · ' + taskLabel + ' ' + Math.round(taskProgress) + '%'
            var order = taskOrderById && typeof taskOrderById.get === 'function' ? taskOrderById.get(task.id) : 0
            var tone = String(Number.isInteger(order) && order >= 0 ? order % 5 : 0)
            return h('span', { key: 'seg-' + task.id, className: 'steward-fd-seg', 'data-tone': tone, 'data-status': taskStatus, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(taskProgress)), 'aria-label': taskText, title: taskText },
              h('i', { style: { width: taskProgress + '%' } })
            )
          })
        )
      )
    }

    function locateComposerCard() {
      try {
        var nodes = document.querySelectorAll('[contenteditable="true"], textarea')
        var bestNode = null
        var bestScore = Infinity
        for (var i = 0; i < nodes.length; i++) {
          var r = nodes[i].getBoundingClientRect()
          if (!r || r.width < 260 || r.height < 12) continue
          var score = Math.abs((r.left + r.width / 2) - (window.innerWidth / 2)) + Math.max(0, (window.innerHeight * 0.35) - r.top)
          if (score < bestScore) { bestScore = score; bestNode = nodes[i] }
        }
        if (!bestNode) return null
        var el = bestNode
        var best = 0
        var bestCard = null
        for (var depth = 0; depth < 12 && el && el !== document.body; depth++) {
          var rect = el.getBoundingClientRect()
          if (best > 0 && rect.width > best * 1.28 + 24) break
          var cs = window.getComputedStyle(el)
          var bg = cs.backgroundColor || ''
          var radius = parseFloat(cs.borderTopLeftRadius || '0')
          if (rect.width > 260 && radius >= 8 && bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') { best = rect.width; bestCard = el }
          el = el.parentElement
        }
        return bestCard ? { node: bestCard, width: best } : null
      } catch (error) { /* ignore */ }
      return null
    }
    function measureComposerCardWidth() {
      var found = locateComposerCard()
      return found ? found.width : 0
    }
    // Hooks must be called unconditionally. The bridge is a separate component
    // that only mounts when the host supplies useInput, so toggling the prop can
    // never change TaskBarView's hook order.
    function TaskBar(props) {
      if (typeof props.useInput === 'function') return h(TaskBarDraftBridge, { hostProps: props })
      return h(TaskBarView, Object.assign({}, props, { currentDraft: '' }))
    }
    function TaskBarDraftBridge(props) {
      var hostProps = props.hostProps
      var draft = hostProps.useInput(function (state) { return state && typeof state.draft === 'string' ? state.draft : '' })
      return h(TaskBarView, Object.assign({}, hostProps, { currentDraft: draft }))
    }
    function TaskBarView(props) {
      props = props || {}
      var dark = useStewardTheme()
      var hasInputActions = !!(props.inputActions && typeof props.inputActions.setDraft === 'function')
      var currentDraft = typeof props.currentDraft === 'string' ? props.currentDraft : ''
      var feed = useTaskFeed()
      var tasks = feed.state.tasks
      var recycleEntries = Array.isArray(feed.state.recycleBin) ? feed.state.recycleBin : []
      var notice = feed.notice
      // Every fresh mount starts minimized. Expansion is session-local UI
      // state and must not be restored from localStorage on page startup.
      var expandPair = React.useState(false)
      var expanded = expandPair[0]
      var setExpanded = expandPair[1]
      var [busy, setBusy] = React.useState({})
      var busyRef = React.useRef({})
      var [composerCardWidth, setComposerCardWidth] = React.useState(0)
      var [searchText, setSearchText] = React.useState('')
      var [statusFilter, setStatusFilter] = React.useState('all')
      var [confirmDialog, setConfirmDialog] = React.useState(null)
      var scrollRef = React.useRef(null)
      var pillRef = React.useRef(null)
      var confirmOpen = confirmDialog !== null

      // F-05: while a confirmation dialog is open the whole main pill
      // (including its More panel and row buttons) is inert and hidden from
      // assistive tech. Restore on close and on unmount.
      React.useEffect(function () {
        var node = pillRef.current
        if (!node) return
        function restore() {
          try { node.removeAttribute('inert'); node.removeAttribute('aria-hidden') } catch (error) { /* ignore */ }
          try { node.inert = false } catch (error) { /* ignore */ }
        }
        if (confirmOpen) {
          try { node.setAttribute('inert', ''); node.setAttribute('aria-hidden', 'true') } catch (error) { /* ignore */ }
          try { node.inert = true } catch (error) { /* ignore */ }
        } else {
          restore()
        }
        return restore
      }, [confirmOpen])

      React.useEffect(function () {
        var frame = 0
        var observed = null
        var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
        function cancelFrame() {
          if (!frame) return
          if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
          else window.clearTimeout(frame)
          frame = 0
        }
        function schedule() {
          if (frame) return
          frame = typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame(measure)
            : window.setTimeout(measure, 16)
        }
        function measure() {
          frame = 0
          var found = locateComposerCard()
          if (observer && found && observed !== found.node) {
            if (observed) { try { observer.unobserve(observed) } catch (error) { /* ignore */ } }
            observer.observe(found.node)
            observed = found.node
          }
          var width = Math.round((found ? found.width : 0) || 0)
          setComposerCardWidth(function (prev) { return prev === width ? prev : width })
        }
        measure()
        if (observer) {
          // Follow the real composer card: it can change width while the window is dragging, animating or toggling its sidebar.
          try { observer.observe(document.documentElement) } catch (error) { /* ignore */ }
        }
        // Fallback only for hosts without ResizeObserver, or for discovering a replaced composer node.
        var timer = window.setInterval(measure, 1200)
        window.addEventListener('resize', schedule)
        if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') window.visualViewport.addEventListener('resize', schedule)
        return function () {
          cancelFrame()
          if (observer) observer.disconnect()
          window.clearInterval(timer)
          window.removeEventListener('resize', schedule)
          if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') window.visualViewport.removeEventListener('resize', schedule)
        }
      }, [])

      React.useEffect(function () {
        if (!expanded) return
        var node = scrollRef.current
        if (!node) return
        function syncGutter() {
          var gutter = Math.max(0, node.offsetWidth - node.clientWidth)
          node.style.setProperty('--steward-scroll-gutter', gutter + 'px')
        }
        syncGutter()
        var observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(syncGutter)
          observer.observe(node)
        } else {
          window.addEventListener('resize', syncGutter)
        }
        return function () {
          if (observer) observer.disconnect()
          else window.removeEventListener('resize', syncGutter)
        }
      }, [expanded, tasks.length])

      function noFocus(event) {
        if (!event || !event.preventDefault) return
        var tag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : ''
        // Search boxes inside the dock must keep native focus/selection behavior.
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        event.preventDefault()
      }

      function toggle() {
        var next = !expanded
        setExpanded(next)
      }

      function isListMutation(action) {
        return action === 'clear' || action === 'cleanup-used' || action === 'recycle-purge'
      }

      function executeAction(action, id, extra) {
        var key = isListMutation(action) ? action : action + ':' + id
        var pending = busyRef.current
        // Clearing, cleaning or purging walks the finished list on the server.
        // Hold it while any mutation is in flight, and hold every list mutation
        // while one of these list-wide actions is running.
        if (pending[key] === true) return
        if (isListMutation(action) && Object.keys(pending).length > 0) return
        if (!isListMutation(action) && (pending.clear === true || pending['cleanup-used'] === true || pending['recycle-purge'] === true)) return
        var next = Object.assign({}, pending)
        next[key] = true
        busyRef.current = next
        setBusy(next)
        Promise.resolve()
          .then(function () { return feed.act(action, id, extra) })
          .then(function (body) {
            if (action === 'clear' && body) {
              var clearedCount = Number(body.removed !== undefined ? body.removed : body.count)
              if (!isFinite(clearedCount) || clearedCount < 0) clearedCount = Array.isArray(extra && extra.ids) ? extra.ids.length : 0
              feed.flash(clearedCount > 0 ? '已清理 ' + clearedCount + ' 条已完成任务记录' : '没有可清理的任务记录', clearedCount > 0 ? 'success' : 'error')
              return
            }
            if (action === 'cleanup-used' && body && body.cleanup) {
              var cleanup = body.cleanup
              var results = Array.isArray(cleanup.results) ? cleanup.results : []
              var failed = Array.isArray(cleanup.failed) ? cleanup.failed : results.filter(function (item) { return item && item.ok === false })
              var moved = Number(cleanup.count || 0)
              if (failed.length > 0) {
                var first = failed[0] || {}
                var firstName = first.fileName || first.id || '部分文件'
                var firstReason = first.error ? '（' + String(first.error) + '）' : ''
                if (moved > 0) {
                  feed.flash('已清理 ' + moved + ' 项，' + failed.length + ' 项未能清理：' + firstName + firstReason, 'error')
                } else {
                  feed.flash('未能清理：' + firstName + firstReason, 'error')
                }
                return
              }
              if (moved === 0) {
                feed.flash('没有可清理项：文件可能已移动、被替换或已清理', 'error')
                return
              }
              var summary = '已清理 ' + moved + ' 项（已移入系统回收站），释放 ' + formatBytes(Number(cleanup.bytes || 0))
              if (cleanup.truncated) summary += '；本次仅处理前 ' + Number(cleanup.limit || 0) + ' 项，剩余 ' + Math.max(0, Number(cleanup.total || 0) - moved - failed.length) + ' 项请再次清理'
              feed.flash(summary, 'success')
              return
            }
            if (action === 'recycle-restore' && body) {
              feed.flash('已恢复文件到原下载位置', 'success')
              return
            }
            if (action === 'recycle-purge' && body && body.purge) {
              var purged = Number(body.purge.purged || 0)
              var purgeEntry = extra && typeof extra.entry === 'string' && extra.entry !== ''
              var purgeFailed = Array.isArray(body.purge.failed) && body.purge.failed.length > 0
              feed.flash(purgeFailed
                ? ('有 ' + body.purge.failed.length + ' 项未能删除：' + (body.purge.failed[0].error || '未知错误'))
                : (purged > 0
                  ? (purgeEntry ? '已彻底删除回收站文件' : '已一键清理回收站，永久删除 ' + purged + ' 项')
                  : (purgeEntry ? '该回收站文件已不存在' : '管家回收站已经是空的')), purgeFailed ? 'error' : 'success')
              return
            }
            if (action === 'quarantine-restore' && body) {
              feed.flash('已恢复文件到原下载位置', 'success')
              return
            }
            if (action === 'quarantine-purge' && body && body.purge) {
              feed.flash('已清理旧版记录', 'success')
            }
          })
          .catch(function () { /* notice is already surfaced by the hook */ })
          .then(function () {
            var after = Object.assign({}, busyRef.current)
            delete after[key]
            busyRef.current = after
            setBusy(after)
          })
      }

      function run(action, id, returnFocus) {
        var pending = busyRef.current
        if (action === 'cancel') {
          if (pending.clear === true || pending['cleanup-used'] === true || pending['cancel:' + id] === true) return
          var cancelModel = cancelConfirmModel(tasks.find(function (item) { return item && item.id === id }))
          if (!cancelModel) return
          setConfirmDialog({ kind: 'cancel', id: id, model: cancelModel, returnFocus: returnFocus || null })
          return
        }
        if (action === 'cleanup-used' || action === 'clear') {
          if (Object.keys(pending).length > 0) return
          var modelOptions = { taskCandidates: taskCleanupTasksOf(tasks), recycleCount: recycleEntries.length }
          var cleanupModel = cleanupConfirmModel(cleanupTasksOf(tasks), modelOptions)
          if (!cleanupModel) return
          var cleanupTrigger = typeof document !== 'undefined' ? document.activeElement : null
          setConfirmDialog({ kind: 'cleanup-used', id: '', model: cleanupModel, returnFocus: returnFocus || cleanupTrigger || null })
          return
        }
        executeAction(action, id)
      }

      function dismissConfirm() {
        setConfirmDialog(null)
      }

      function confirmProceed(result) {
        if (!confirmDialog) return
        var approved = confirmDialog
        setConfirmDialog(null)
        if (approved.kind === 'cleanup-used') {
          var payload = result && typeof result === 'object' ? result : {}
          var ids = Array.isArray(payload.ids) ? payload.ids : []
          if (payload.mode === 'tasks') {
            executeAction('clear', '', { confirm: true, ids: ids })
            return
          }
          executeAction('cleanup-used', '', { confirm: true, ids: ids, removeRecords: payload.removeRecords === true })
          return
        }
        if (approved.kind === 'recycle-clear') {
          executeAction('recycle-purge', '', { confirm: true })
          return
        }
        if (approved.kind === 'recycle-delete') {
          executeAction('recycle-purge', '', { confirm: true, entry: approved.id })
          return
        }
        if (approved.kind === 'quarantine-clear') {
          executeAction('quarantine-purge', '', { confirm: true })
          return
        }
        if (approved.kind === 'quarantine-delete') {
          executeAction('quarantine-purge', '', { confirm: true, entry: approved.id })
          return
        }
        executeAction(approved.kind, approved.id)
      }

      function requestPurgeRecycle() {
        if (recycleEntries.length === 0) return
        var bytes = recycleEntries.reduce(function (sum, item) { var value = Number(item.size); return sum + (isFinite(value) && value > 0 ? value : 0) }, 0)
        var purgeModel = recycleClearConfirmModel(recycleEntries.length, bytes)
        if (!purgeModel) return
        var trigger = typeof document !== 'undefined' ? document.activeElement : null
        setConfirmDialog({ kind: 'recycle-clear', id: '', model: purgeModel, returnFocus: trigger || pillRef.current || null })
      }

      function requestDeleteRecycleEntry(entryId) {
        if (typeof entryId !== 'string' || entryId === '') return
        var entry = recycleEntries.find(function (item) { return item && item.id === entryId })
        if (!entry) return
        var deleteModel = recycleDeleteConfirmModel(entry)
        if (!deleteModel) return
        var trigger = typeof document !== 'undefined' ? document.activeElement : null
        setConfirmDialog({ kind: 'recycle-delete', id: entryId, model: deleteModel, returnFocus: trigger || pillRef.current || null })
      }

      function openTask(task, what) {
        var url = OPEN_URL + '?what=' + encodeURIComponent(what || 'folder') + '&id=' + encodeURIComponent(task.id)
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        var guard = window.setTimeout(function () { if (controller) { try { controller.abort() } catch (error) { /* ignore */ } } }, REQUEST_TIMEOUT_MS)
        Promise.resolve()
          .then(function () { return fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'x-steward-csrf': csrfToken }, cache: 'no-store', signal: controller ? controller.signal : undefined }) })
          .then(readJsonResponse)
          .then(function (result) {
            rememberSecurity(result.res, result.body)
            if (!result.res.ok || !result.body || result.body.ok !== true) throw apiError(result)
            if (what === 'file') feed.refresh()
            return true
          })
          // F-02: HTTP errors, body.ok:false and network rejections all land
          // here, so every failure surfaces through the same visible flash.
          .catch(function (error) {
            feed.flash(describeError(error))
          })
          .then(function () {
            // Timer guard is always released, including on the error path.
            window.clearTimeout(guard)
          })
      }

      function copyText(text) {
        var value = String(text == null ? '' : text)
        if (!value) return
        function fallback() {
          try {
            var area = document.createElement('textarea')
            area.value = value
            area.setAttribute('readonly', 'readonly')
            area.style.position = 'fixed'
            area.style.opacity = '0'
            document.body.appendChild(area)
            area.select()
            var ok = document.execCommand('copy')
            document.body.removeChild(area)
            if (!ok) feed.flash('复制失败，请手动复制')
          } catch (error) { feed.flash('复制失败，请手动复制') }
        }
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(value).then(function () {}, fallback)
          } else fallback()
        } catch (error) { fallback() }
      }

      function askAiForSource(task) {
        var payload = buildSwitchPayload(task)
        var prompt = buildSwitchSourceRequest(payload)
        payload.prompt = prompt
        function fallback() {
          if (typeof props.onAskAi === 'function') {
            Promise.resolve().then(function () { return props.onAskAi(payload) }).then(function (ok) {
              if (ok === false) copyText(prompt)
            }).catch(function (error) {
              copyText(prompt)
              feed.flash(describeError(error))
            })
          } else copyText(prompt)
        }
        if (hasInputActions && typeof props.inputActions.submit === 'function') {
          try {
            props.inputActions.setDraft(appendDraft(currentDraft, prompt))
            props.inputActions.submit()
            return
          } catch (error) { /* fall through to host/session fallback */ }
        }
        fallback()
      }

      var themeClass = dark ? 'steward-fd-dark' : 'steward-fd-light'
      var problem = feed.problem || null
      var problemText = problem ? (problem.kind === 'load' ? '下载服务不可用 · ' + problem.message : problem.message) : ''
      function stop(event) { if (event && event.stopPropagation) event.stopPropagation(); if (event && event.preventDefault) event.preventDefault() }
      var problemDismiss = problem ? h('button', {
        type: 'button', className: 'steward-fd-pill-error-x', 'aria-label': '关闭错误提示', title: '关闭错误提示',
        onClick: function (event) { stop(event); feed.dismissProblem() },
      }, '×') : null
      var problemRetry = problem && problem.kind === 'load' ? h('button', {
        type: 'button', className: 'steward-fd-pill-retry',
        onClick: function (event) { stop(event); feed.refresh() },
      }, '重试') : null
      var problemStrip = problem ? h('div', {
        className: 'steward-fd-pill-error', role: 'status', 'aria-live': 'polite', title: problemText,
      },
        h('span', { className: 'steward-fd-pill-error-text' }, problemText),
        problemRetry,
        problemDismiss
      ) : null
      var noticeStrip = notice !== '' && !problem ? h('div', {
        className: 'steward-fd-pill-notice', 'data-tone': feed.noticeTone === 'success' ? 'success' : 'error',
        role: 'status', 'aria-live': 'polite', title: notice,
      }, notice) : null

      if (tasks.length === 0) {
        // F-03: a first-load failure must stay visible and actionable even
        // when the list is empty; only the pristine initial/loading state (and
        // successful empty polls without a notice) stays hidden.
        if (problem) {
          return h('div', {
            className: 'steward-fd-pill ' + themeClass,
            'data-expanded': 'false',
            'data-notice': 'true',
            'data-problem': 'true',
            role: 'status', 'aria-live': 'polite',
            style: Object.assign({
              backgroundImage: 'linear-gradient(0deg, var(--steward-red-soft), var(--steward-red-soft))',
            }, composerCardWidth > 0 ? { width: Math.round(composerCardWidth * 0.95) + 'px' } : {}),
          },
            h('style', null, css),
            h('div', { className: 'steward-fd-head', style: { cursor: 'default', background: 'transparent' }, onMouseDown: noFocus },
              h('span', { className: 'steward-fd-warn-badge', 'aria-hidden': 'true' }, '!'),
              h('span', { className: 'steward-fd-notice-text', title: problemText }, problemText),
              problemRetry,
              problemDismiss
            )
          )
        }
        if (feed.state.loaded !== true || notice === '' || recycleEntries.length > 0) return null
        var noticeSuccess = feed.noticeTone === 'success'
        return h('div', {
          className: 'steward-fd-pill ' + themeClass,
          'data-expanded': 'false',
          'data-notice': 'true',
          'data-notice-tone': noticeSuccess ? 'success' : 'error',
          role: 'status', 'aria-live': 'polite',
          style: Object.assign(noticeSuccess ? {} : {
            backgroundImage: 'linear-gradient(0deg, var(--steward-red-soft), var(--steward-red-soft))',
          }, composerCardWidth > 0 ? { width: Math.round(composerCardWidth * 0.95) + 'px' } : {}),
          title: notice,
        },
          h('style', null, css),
          h('div', { className: 'steward-fd-head', style: { cursor: 'default', background: 'transparent' }, onMouseDown: noFocus },
            h('span', { className: 'steward-fd-warn-badge', 'data-tone': noticeSuccess ? 'success' : 'error' }, noticeSuccess ? '✓' : '!'),
            h('span', { className: 'steward-fd-notice-text' }, notice)
          )
        )
      }

      if (tasks.length === 0 && recycleEntries.length > 0) {
        var recycleTotalBytes = recycleEntries.reduce(function (sum, item) { var value = Number(item.size); return sum + (isFinite(value) && value > 0 ? value : 0) }, 0)
        var recyclePillTitle = '回收站有 ' + recycleEntries.length + ' 项下载管家清理的文件（' + formatBytes(recycleTotalBytes) + '），点击打开恢复或一键清理'
        return h(React.Fragment, null,
          h('div', {
            ref: pillRef, className: 'steward-fd-pill ' + themeClass,
            'data-expanded': 'false', 'data-notice': notice !== '' ? 'true' : 'false', 'data-problem': 'false',
            style: composerCardWidth > 0 ? { width: Math.round(composerCardWidth * 0.95) + 'px' } : undefined,
            role: 'status', 'aria-live': 'polite', title: recyclePillTitle, onMouseDown: noFocus,
          },
            h('style', null, css),
            h('div', { className: 'steward-fd-head steward-fd-quarantine-head', onClick: function (event) { if (event && event.stopPropagation) event.stopPropagation(); run('cleanup-used', '') }, onMouseDown: noFocus },
              h('span', { className: 'steward-fd-quarantine-count', title: '回收站有 ' + recycleEntries.length + ' 项下载管家清理的文件', 'aria-label': '回收站有 ' + recycleEntries.length + ' 项下载管家清理的文件' },
                h('i', { className: 'steward-fd-led', 'aria-hidden': 'true' }), '回收站 ' + recycleEntries.length),
              h('span', { className: 'steward-fd-head-actions' },
                h('button', {
                  key: 'cleanup-used', type: 'button', className: 'steward-fd-cleanup-used',
                  title: recyclePillTitle, 'aria-label': recyclePillTitle,
                  onClick: function (event) { if (event.stopPropagation) event.stopPropagation(); if (event.preventDefault) event.preventDefault(); run('cleanup-used', '') },
                }, h(TrashIcon))
              )
            ),
            noticeStrip
          ),
          portalToBody(confirmDialog
            ? (confirmDialog.kind === 'clear' || confirmDialog.kind === 'cleanup-used'
                ? h(StewardCleanupDialog, {
                    key: 'cleanup-dialog-' + confirmDialog.kind, anchorRef: pillRef,
                    model: confirmDialog.model, themeClass: themeClass, returnFocus: confirmDialog.returnFocus || null, onCancel: dismissConfirm, onConfirm: confirmProceed,
                    busy: busy, recycleBin: recycleEntries, onRecycleRestore: function (entryId) { executeAction('recycle-restore', entryId) }, onRecycleDelete: requestDeleteRecycleEntry, onRecyclePurge: requestPurgeRecycle,
                  })
                : h(StewardConfirm, {
                    model: confirmDialog.model, themeClass: themeClass, returnFocus: confirmDialog.returnFocus || null, onCancel: dismissConfirm, onConfirm: confirmProceed,
                  }))
            : null)
        )
      }

      var active = tasks.filter(function (task) { return ACTIVE_STATUS[task.status] === true })
      var running = active.filter(function (task) { return RUNNING_STATUS[task.status] === true })
      var finished = tasks.filter(function (task) { return TERMINAL_STATUS[task.status] === true })
      var cleanupCandidates = cleanupTasksOf(tasks)
      var taskCleanupCandidates = taskCleanupTasksOf(tasks)
      var cleanupBytes = cleanupCandidates.reduce(function (sum, task) {
        var value = Number(task.cleanupSize)
        if (!isFinite(value) || value < 0) value = Number(task.size) || Number(task.received) || 0
        return sum + value
      }, 0)
      var cleanupParts = []
      if (taskCleanupCandidates.length > 0) cleanupParts.push('任务清理 ' + taskCleanupCandidates.length + ' 条')
      if (cleanupCandidates.length > 0) cleanupParts.push('文件删除 ' + cleanupCandidates.length + ' 项 · ' + formatBytes(cleanupBytes))
      var cleanupActionable = cleanupParts.length > 0
      var cleanupTitle = cleanupActionable
        ? '清理（' + cleanupParts.join(' · ') + '）'
        : (recycleEntries.length > 0
          ? '回收站有 ' + recycleEntries.length + ' 项下载管家清理的文件 · 点击查看恢复或一键清理'
          : '清理（暂无可清理任务或文件）')
      var cleanupButtonEmpty = !cleanupActionable && recycleEntries.length === 0
      var filteredTasks = filterTasks(tasks, searchText, statusFilter)
      var displayedTasks = sortTasksForDisplay(filteredTasks)
      var taskOrderById = new Map()
      tasks.forEach(function (task, index) { if (task && task.id) taskOrderById.set(task.id, index) })
      var headline = headlineTasks(tasks)
      var completed = tasks.filter(function (task) { return task.status === 'completed' }).length
      var failed = tasks.filter(function (task) { return task.status === 'failed' }).length
      var activeCount = active.length
      var totalSize = 0
      var totalReceived = 0
      var hasUnknown = false
      var speed = 0
      active.forEach(function (task) {
        totalReceived += task.received || 0
        if (task.size > 0) totalSize += task.size
        else hasUnknown = true
        if (task.status === 'downloading') speed += task.speed || 0
      })
      var orbPct = overallDownloadPercent(active)
      var remaining = totalSize - totalReceived
      var eta = speed > 0 && !hasUnknown && remaining > 0 ? remaining / speed : null
      var metaParts = []
      if (activeCount > 0) {
        if (totalSize > 0) metaParts.push(formatBytes(totalReceived) + ' / ' + formatBytes(totalSize))
        else if (totalReceived > 0) metaParts.push('已下载 ' + formatBytes(totalReceived))
        if (speed > 0) metaParts.push(formatBytes(speed) + '/s')
        if (eta !== null) metaParts.push('剩 ' + formatEta(eta))
      } else {
        metaParts.push('共 ' + tasks.length + ' 条记录')
      }
      var metaText = metaParts.join(' · ')
      var headlineSummary = headline.map(function (task) {
        var taskStatus = task.status || 'queued'
        return (task.fileName || task.id || '任务') + ' ' + (STATUS_LABEL[taskStatus] || taskStatus) + ' ' + Math.round(taskPct(task)) + '%'
      }).join('；')
      var pendingCount = Object.keys(busy).length

      return h(React.Fragment, null, h('div', {
        ref: pillRef,
        className: 'steward-fd-pill ' + themeClass,
        'data-expanded': expanded ? 'true' : 'false',
        'data-notice': notice !== '' ? 'true' : 'false',
        'data-problem': problem ? 'true' : 'false',
        style: composerCardWidth > 0 ? { width: Math.round(composerCardWidth * 0.95) + 'px' } : undefined,
        onMouseDown: noFocus,
      },
        h('style', null, css),
        h('div', {
          className: 'steward-fd-head steward-fd-telemetry',
          'data-mode': running.length > 0 ? 'running' : (activeCount > 0 ? 'paused' : (failed > 0 ? 'failed' : 'complete')),
          onClick: toggle,
          onMouseDown: noFocus,
          onKeyDown: function (event) {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') { if (event.preventDefault) event.preventDefault(); toggle() }
          },
          role: 'button', tabIndex: 0,
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-controls': 'steward-fd-body',
          'aria-label': '下载管家任务：' + activeCount + ' 个进行中' + (failed > 0 ? '，' + failed + ' 个失败' : '') + '，' + completed + ' 个已完成' + (orbPct === null ? '' : '，总体进度 ' + Math.round(orbPct) + '%') + (expanded ? '，点击收起' : '，点击展开'),
          title: (expanded ? '点击收起' : '点击展开任务中心') + ' · ' + metaText + (notice === '' ? '' : ' · ' + notice),
          },
          h('span', { className: 'steward-fd-orb', 'data-state': orbPct === null ? 'idle' : 'active', 'aria-hidden': 'true' }, h(ProgressOrb, { pct: orbPct })),
          orbPct === null ? null : h('span', { className: 'steward-fd-orb-pct', 'aria-hidden': 'true' }, Math.round(orbPct) + '%'),
          buildHeadlineRail(headline, metaText, headlineSummary, taskOrderById),
          h('span', { className: 'steward-fd-stats' },
            h('span', { className: 'steward-fd-stat is-active', title: activeCount + ' 个进行中', 'aria-label': activeCount + ' 个进行中' }, h('i', { className: 'steward-fd-led', 'aria-hidden': 'true' }), activeCount),
            h('span', { className: 'steward-fd-stat is-done', title: completed + ' 个已完成', 'aria-label': completed + ' 个已完成' }, h('i', { className: 'steward-fd-led', 'aria-hidden': 'true' }), completed),
            failed > 0 ? h('span', { className: 'steward-fd-stat is-bad', title: failed + ' 个失败', 'aria-label': failed + ' 个失败' }, h('i', { className: 'steward-fd-led', 'aria-hidden': 'true' }), failed) : null
          ),
          notice === '' ? null : h('span', { className: 'steward-fd-warn-badge', 'data-tone': feed.noticeTone === 'success' ? 'success' : 'error', title: notice, 'aria-label': notice, role: 'status' }, feed.noticeTone === 'success' ? '✓' : '!'),
          h('span', { className: 'steward-fd-head-actions' },
            finished.length > 0
              ? h('button', {
                  key: 'cleanup-used', type: 'button',
                  className: 'steward-fd-cleanup-used' + (cleanupButtonEmpty ? ' is-empty' : ''),
                  'data-cleanup-empty': cleanupButtonEmpty ? 'true' : 'false',
                  disabled: pendingCount > 0,
                  'aria-disabled': cleanupButtonEmpty ? 'true' : undefined,
                  title: cleanupTitle,
                  'aria-label': cleanupTitle,
                  onClick: function (event) {
                    if (event.stopPropagation) event.stopPropagation()
                    if (event.preventDefault) event.preventDefault()
                    if (cleanupButtonEmpty) { feed.flash('暂无可清理任务或文件'); return }
                    run('cleanup-used', '')
                  },
                }, h(TrashIcon))
              : (recycleEntries.length > 0
                ? h('button', {
                    key: 'recycle-cleanup-used', type: 'button',
                    className: 'steward-fd-cleanup-used',
                    'data-cleanup-empty': 'false',
                    disabled: pendingCount > 0,
                    title: cleanupTitle,
                    'aria-label': cleanupTitle,
                    onClick: function (event) {
                      if (event.stopPropagation) event.stopPropagation()
                      if (event.preventDefault) event.preventDefault()
                      run('cleanup-used', '')
                    },
                  }, h(TrashIcon))
                : null)
          ),
          h('span', { className: 'steward-fd-chevron', 'aria-hidden': 'true' }, h(Chevron))
        ),
        problemStrip,
        noticeStrip,
        expanded
          ? h('div', { className: 'steward-fd-body', id: 'steward-fd-body' },
              h('div', { className: 'steward-fd-tools', role: 'search' },
                h('input', {
                  type: 'search', className: 'steward-fd-search', value: searchText,
                  placeholder: '搜索文件、状态或来源…', 'aria-label': '搜索下载任务', autoComplete: 'off',
                  onChange: function (event) { setSearchText(event.target.value) },
                }),
                h('div', { className: 'steward-fd-filters', role: 'group', 'aria-label': '按状态筛选任务' },
                  [['all', '全部', tasks.length], ['active', '进行中', activeCount], ['completed', '已完成', completed], ['failed', '失败', failed]].map(function (item) {
                    return h('button', {
                      key: 'filter-' + item[0], type: 'button', className: 'steward-fd-filter',
                      'data-active': statusFilter === item[0] ? 'true' : 'false', 'aria-pressed': statusFilter === item[0] ? 'true' : 'false',
                      onClick: function (event) { if (event.stopPropagation) event.stopPropagation(); setStatusFilter(item[0]) },
                    }, item[1], h('span', { className: 'steward-fd-filter-count' }, item[2]))
                  })
                )
              ),
              h('div', { className: 'steward-fd-table', role: 'table', 'aria-label': '下载任务' },
                h('div', { className: 'steward-fd-cols', role: 'row' },
                  h('span', { role: 'columnheader' }, '状态'),
                  h('span', { role: 'columnheader' }, '文件'),
                  h('span', { role: 'columnheader', className: 'steward-fd-col-pct' }, '进度'),
                  h('span', { role: 'columnheader' }, '大小'),
                  h('span', { role: 'columnheader' }, '速度'),
                  h('span', { role: 'columnheader' }, '剩余时间'),
                  h('span', { role: 'columnheader', className: 'steward-fd-col-ops' }, '操作')
                ),
                h('div', { className: 'steward-fd-scroll', ref: scrollRef },
                  displayedTasks.length === 0
                    ? h('div', { className: 'steward-fd-empty', role: 'status' }, tasks.length === 0 ? '暂无下载任务' : '没有匹配的任务，试试调整搜索或筛选。')
                    : displayedTasks.map(function (task) {
                        var order = taskOrderById.get(task.id)
                        return h(TaskRow, { key: task.id, task: task, taskOrder: Number.isInteger(order) ? order : 0, busy: busy, onAction: run, onOpen: openTask, onCopy: copyText, onAskAi: askAiForSource })
                      })
                )
              ),
              h('div', { className: 'steward-fd-foot' },
                h('span', { className: 'steward-fd-foot-credit' },
                  h('span', { className: 'steward-fd-foot-affix steward-fd-foot-prefix' }, '任务由'),
                  h('span', { className: 'steward-fd-foot-brand' },
                    h('span', { className: 'steward-fd-foot-icon', 'aria-hidden': 'true' }, h(DownloadGlyph, { size: 15 })),
                    h('span', { className: 'steward-fd-foot-name' }, '下载管家')
                  ),
                  h('span', { className: 'steward-fd-foot-affix steward-fd-foot-suffix' }, '托管')
                ),
                h('span', { className: 'steward-fd-foot-right' },
                  h('span', { className: 'steward-fd-foot-note' }, '任务清理只移除记录；文件删除默认只移入系统回收站，勾选清理记录会同时删除任务记录'),
                  feed.state.version ? h('span', { className: 'steward-fd-version', title: 'dsh-dl-steward 插件版本' }, 'v' + feed.state.version) : null
                )
              )
            )
          : null
        ),
        portalToBody(confirmDialog
          ? (confirmDialog.kind === 'clear' || confirmDialog.kind === 'cleanup-used'
              ? h(StewardCleanupDialog, {
                  key: 'cleanup-dialog-' + confirmDialog.kind,
                  anchorRef: pillRef,
                  model: confirmDialog.model, themeClass: themeClass, returnFocus: confirmDialog.returnFocus || null, onCancel: dismissConfirm, onConfirm: confirmProceed,
                  busy: busy, recycleBin: recycleEntries, onRecycleRestore: function (entryId) { executeAction('recycle-restore', entryId) }, onRecycleDelete: requestDeleteRecycleEntry, onRecyclePurge: requestPurgeRecycle,
                })
              : h(StewardConfirm, {
                  model: confirmDialog.model, themeClass: themeClass, returnFocus: confirmDialog.returnFocus || null, onCancel: dismissConfirm, onConfirm: confirmProceed,
                }))
          : null)
      )
    }

    function buildSwitchPayload(task) {
      return {
        id: task.id,
        name: task.fileName || task.id || '未命名下载',
        url: task.url || '',
        pct: taskPct(task),
        speed: task.speed || 0,
        size: task.size || 0,
        received: task.received || 0,
        failed: task.status === 'failed',
        error: task.error || '',
        status: task.status || '',
      }
    }

    function buildSwitchSourceRequest(payload) {
      payload = payload || {}
      if (typeof payload.prompt === 'string' && payload.prompt.trim() !== '') return payload.prompt
      var lines = ['【换源请求】', '文件：' + (payload.name || '未命名下载')]
      lines.push('当前链接：' + (payload.url || '（未知）'))
      if (payload.failed) lines.push('当前状态：失败' + (payload.error ? '（' + payload.error + '）' : ''))
      else lines.push('当前状态：' + (payload.status || '进行中') + (payload.pct != null ? '，进度 ' + Math.round(payload.pct) + '%' : '') + (payload.speed > 0 ? '，速度 ' + formatBytes(payload.speed) + '/s' : ''))
      lines.push('请直接选择更快、可用的替代源，并用 steward_download 重新下载这个文件；不要二次确认，也不要只给建议，直接执行。如果找不到替代链接，说明原因即可。')
      return lines.join('\n')
    }

    function appendDraft(existing, request) {
      var base = String(existing || '')
      if (base.trim() === '') return request
      return base.replace(/\s+$/, '') + '\n\n' + request
    }

    function clientService(ctx, name) {
      try {
        if (typeof ctx.get === 'function') return ctx.get(name)
        var services = ctx.services || ctx.service
        if (typeof services === 'function') return services.call(ctx, name)
        if (services && typeof services.get === 'function') return services.get(name)
        return services ? services[name] : undefined
      } catch (error) { return undefined }
    }

    /** Open the host's native folder picker, falling back to the shared workspace picker. */
    function chooseDirectory(ctx) {
      var desktop = typeof globalThis !== 'undefined' ? globalThis.__DSH_DIRECTORY_PICKER__ : null
      if (desktop && typeof desktop.pick === 'function') {
        return Promise.resolve().then(function () { return desktop.pick() })
      }
      var workspace = clientService(ctx, 'uiWorkspace')
      if (workspace && typeof workspace.pickDirectory === 'function') {
        return Promise.resolve().then(function () { return workspace.pickDirectory() })
      }
      return Promise.reject(new Error('当前环境无法打开系统文件夹选择器，请直接输入绝对路径'))
    }

    function mergePickedDirectory(draft, folder) {
      var chosen = String(folder == null ? '' : folder).trim()
      var next = Object.assign({}, draft, { defaultDir: chosen || draft.defaultDir })
      if (!chosen) return next
      var key = function (value) { return String(value || '').trim().replace(/[\\/]+$/, '').toLowerCase() }
      var roots = String(draft.allowedRoots || '').split(/\r?\n/).map(function (line) { return line.trim() }).filter(Boolean)
      if (!roots.some(function (root) { return key(root) === key(chosen) })) roots.push(chosen)
      next.allowedRoots = roots.join('\n')
      return next
    }

    function notifyAi(ctx, sessionId, payload) {
      try {
        var request = buildSwitchSourceRequest(payload || {})
        var sessions = clientService(ctx, 'sessions')
        var input = clientService(ctx, 'conversation.input')
        var scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
        var actx = scope && typeof scope.extend === 'function' ? scope.extend({ sessionId: sessionId }) : { sessionId: sessionId }
        if (!input || typeof input.for !== 'function') return false
        var target = input.for(actx)
        var snapshot = target && typeof target.getSnapshot === 'function' ? target.getSnapshot() : null
        if (!snapshot || snapshot.phase !== 'plain') return false
        var draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
        var computed = typeof target.compute === 'function' ? target.compute(function (state) { return state && typeof state.draft === 'string' ? state.draft : '' }) : draft
        if (typeof computed === 'string') draft = computed
        if (typeof target.setDraft !== 'function' || typeof target.submit !== 'function') return false
        target.setDraft(appendDraft(draft, request))
        target.submit()
        return true
      } catch (error) { return false }
    }

    var STEWARD_PANEL_ID = 'dl-steward-settings'
    var STEWARD_DEFAULTS = { maxConcurrent: 3, connections: 8, autoSpeedUp: true, maxRetries: 1, requestTimeoutMs: 30000, speedLimit: 0, hfMirror: 'https://hf-mirror.com', githubMirrors: 'https://gh-proxy.org/\nhttps://gh-proxy.com/\nhttps://cdn.gh-proxy.org/\nhttps://edgeone.gh-proxy.org/\nhttps://hk.gh-proxy.org/', githubAutoSelect: true, disableGhd: true, conflictPolicy: 'keepBoth', preserveLastModified: false, verifySsl: true }
    var STEWARD_PRESETS = {
      balanced: { maxConcurrent: '4', connections: '8', maxRetries: '2', speedLimit: '0' },
      fast: { maxConcurrent: '6', connections: '16', maxRetries: '3', speedLimit: '0' },
      saver: { maxConcurrent: '2', connections: '2', maxRetries: '1', speedLimit: '2MB/s' },
    }

    function parseUrlLines(text) {
      var seen = {}
      var out = []
      String(text || '').split(/\r?\n/).forEach(function (line) {
        var value = line.trim()
        if (value === '' || seen[value]) return
        seen[value] = true
        out.push(value)
      })
      return out
    }

    function requestJson(url, method, payload, phase) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null
      var guard = window.setTimeout(function () { if (controller) { try { controller.abort() } catch (error) { /* ignore */ } } }, 15000)
      var init = { method: method, cache: 'no-store', headers: { Accept: 'application/json', 'x-steward-csrf': csrfToken }, signal: controller ? controller.signal : undefined }
      if (payload !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(payload) }
      return Promise.resolve()
        .then(function () { return fetch(url, init) })
        .then(readJsonResponse)
        .then(function (result) {
          window.clearTimeout(guard)
          rememberSecurity(result.res, result.body)
          if (!result.res.ok || !result.body || result.body.ok !== true) throw apiError(result)
          return result.body
        }, function (error) {
          window.clearTimeout(guard)
          if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
            // The update-check request keeps its historical two-argument call
            // shape; infer its timeout phase from the fixed endpoint.
            var timeoutPhase = phase || (url === UPDATE_CHECK_URL ? 'update-check' : '')
            if (!timeoutPhase) throw error
            var timeoutError = new Error(timeoutMessageFor(timeoutPhase))
            timeoutError.name = 'TimeoutError'
            timeoutError.phase = timeoutPhase
            throw timeoutError
          }
          throw error
        })
    }

    function requestSettings(method, payload, phase) {
      return requestJson(SETTINGS_URL, method, payload, phase)
    }

    function settingsDraft(settings) {
      var value = settings || {}
      return {
        defaultDir: value.defaultDir || '',
        allowedRoots: Array.isArray(value.allowedRoots) ? value.allowedRoots.join('\n') : '',
        maxConcurrent: String(value.maxConcurrent == null ? 3 : value.maxConcurrent),
        connections: String(value.connections == null ? 8 : value.connections),
        autoSpeedUp: value.autoSpeedUp !== false,
        maxRetries: String(value.maxRetries == null ? 1 : value.maxRetries),
        requestTimeoutMs: String(value.requestTimeoutMs == null ? 30000 : value.requestTimeoutMs),
        speedLimit: String(value.speedLimit == null ? 0 : value.speedLimit),
        hfMirror: value.hfMirror || '',
        githubMirrors: value.githubMirrors || '',
        githubAutoSelect: value.githubAutoSelect !== false,
        disableGhd: value.disableGhd !== false,
        conflictPolicy: value.conflictPolicy || 'keepBoth',
        preserveLastModified: value.preserveLastModified === true,
        verifySsl: value.verifySsl !== false,
      }
    }

    var SETTING_FIELD_IDS = { defaultDir: 'steward-setting-defaultDir', allowedRoots: 'steward-setting-allowedRoots', maxConcurrent: 'steward-setting-maxConcurrent', connections: 'steward-setting-connections', maxRetries: 'steward-setting-maxRetries', requestTimeoutMs: 'steward-setting-requestTimeoutMs', speedLimit: 'steward-setting-speedLimit', hfMirror: 'steward-setting-hfMirror', githubMirrors: 'steward-setting-githubMirrors', conflictPolicy: 'steward-setting-conflictPolicy' }
    var SETTING_FIELD_LABELS = { defaultDir: '默认下载目录', allowedRoots: '允许保存的根目录', maxConcurrent: '同时下载任务', connections: '单任务连接数', maxRetries: '失败重试次数', requestTimeoutMs: '请求超时', speedLimit: '新任务默认限速', hfMirror: 'HuggingFace 镜像地址', githubMirrors: 'GitHub 镜像前缀', conflictPolicy: '同名文件处理' }
    function sameDraft(a, b) {
      var keys = Object.keys(a || {})
      for (var i = 0; i < keys.length; i++) { if (String(a[keys[i]] == null ? '' : a[keys[i]]) !== String(b && b[keys[i]] == null ? '' : b[keys[i]])) return false }
      return true
    }
    function isAbsoluteSettingPath(value) {
      var text = String(value || '').trim()
      return /^[A-Za-z]:[\\/]/.test(text) || /^\\\\[^\\]+\\[^\\]+/.test(text) || /^\/(?!\/)/.test(text)
    }
    function pathInsideRoot(folder, root) {
      var a = String(folder || '').replace(/[\\/]+$/, '').toLowerCase()
      var b = String(root || '').replace(/[\\/]+$/, '').toLowerCase()
      return b !== '' && (a === b || a.indexOf(b + (b.indexOf('\\') >= 0 ? '\\' : '/')) === 0)
    }
    function validateSettingsDraft(draft) {
      var errors = {}
      var value = draft || {}
      function intField(key, min, max) {
        var raw = String(value[key] == null ? '' : value[key]).trim()
        if (!/^-?\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) errors[key] = SETTING_FIELD_LABELS[key] + '必须是 ' + min + '–' + max + ' 的整数'
      }
      var dir = String(value.defaultDir || '').trim()
      if (dir === '') errors.defaultDir = '默认下载目录不能为空，请填写绝对路径'
      else if (!isAbsoluteSettingPath(dir)) errors.defaultDir = '默认下载目录必须是绝对路径，例如 C:\\Users\\Administrator\\Downloads'
      var roots = String(value.allowedRoots || '').split(/\r?\n/).map(function (x) { return x.trim() }).filter(Boolean)
      var badRoot = roots.find(function (root) { return !isAbsoluteSettingPath(root) })
      if (badRoot) errors.allowedRoots = '允许保存的根目录只能填写绝对路径：' + badRoot
      else if (roots.length > 0 && dir !== '' && isAbsoluteSettingPath(dir) && !roots.some(function (root) { return pathInsideRoot(dir, root) })) errors.allowedRoots = '默认下载目录必须位于允许保存的根目录内，请添加对应根目录或调整默认目录'
      intField('maxConcurrent', 1, 16); intField('connections', 1, 64); intField('maxRetries', 0, 10); intField('requestTimeoutMs', 3000, 300000)
      var speed = String(value.speedLimit == null ? '' : value.speedLimit).trim()
      if (speed !== '' && !/^\d+(?:\.\d+)?\s*(?:[kmg]?b?(?:\/s)?|\/s)$/i.test(speed)) errors.speedLimit = '限速格式不正确，请填写 0、2MB/s、512KB/s 或纯数字（字节/秒）'
      var mirror = String(value.hfMirror || '').trim()
      if (mirror !== '' && mirror.toLowerCase() !== 'off') { try { var mu = new URL(mirror); if (!/^https?:$/.test(mu.protocol)) throw new Error('protocol') } catch (e) { errors.hfMirror = '镜像地址必须是有效的 HTTP(S) URL' } }
      var badMirror = String(value.githubMirrors || '').split(/\r?\n/).map(function (x) { return x.trim() }).find(function (line) { if (!line) return false; try { var u = new URL(line); return !/^https?:$/.test(u.protocol) } catch (e) { return true } })
      if (badMirror) errors.githubMirrors = '镜像前缀必须是有效的 HTTP(S) 地址：' + badMirror
      return errors
    }
    function fieldForSettingsError(message) {
      var text = String(message || '')
      if (/默认下载目录|默认下载路径|默认目录/.test(text)) return 'defaultDir'
      if (/根目录|允许写入|保存目录不在授权|授权下载根目录/.test(text)) return 'allowedRoots'
      if (/HF 镜像|镜像地址/.test(text)) return 'hfMirror'
      if (/GitHub.*镜像|加速镜像/.test(text)) return 'githubMirrors'
      if (/同名文件/.test(text)) return 'conflictPolicy'
      if (/限速/.test(text)) return 'speedLimit'
      if (/超时/.test(text)) return 'requestTimeoutMs'
      if (/重试/.test(text)) return 'maxRetries'
      if (/连接数/.test(text)) return 'connections'
      if (/同时下载任务|并发/.test(text)) return 'maxConcurrent'
      return ''
    }

    var settingsCss = `.steward-fd-page{--steward-page-bg:#101522;--steward-page-side:#131a29;--steward-page-panel:#171f30;--steward-page-card:#1b2437;--steward-page-footer:#151d2e;--steward-page-footer-shadow:0 -8px 20px rgba(0,0,0,.26);--steward-page-border:#28354c;--steward-page-border-strong:#394a66;--steward-page-text:#eef2fb;--steward-page-sub:#b1bfd6;--steward-page-muted:#8f9db7;--steward-page-accent:#93a0ff;--steward-page-accent-soft:rgba(127,143,255,.16);--steward-page-accent-border:rgba(127,143,255,.42);--steward-page-focus:#93a0ff;--steward-page-focus-ring:rgba(127,143,255,.2);--steward-page-green:#55d6a0;--steward-page-red:#ff8a82;--steward-page-primary:#4f63e8;--steward-page-primary-hover:#5d70f0;--steward-page-primary-shadow:0 5px 14px rgba(34,52,186,.28);--steward-page-accent-text:#c6ceff;--steward-page-ok-text:#8fe6c2;--steward-page-ok-soft:rgba(85,214,160,.1);--steward-page-ok-border:rgba(85,214,160,.26);--steward-page-err-soft:rgba(255,123,114,.1);--steward-page-err-border:rgba(255,123,114,.28);--steward-page-amber-text:#f0c57d;--steward-page-amber-soft:rgba(240,179,90,.1);--steward-page-amber-border:rgba(240,179,90,.26);--steward-page-shadow:0 1px 2px rgba(0,0,0,.14),0 10px 24px rgba(0,0,0,.12);height:100%;min-height:0;overflow:hidden;box-sizing:border-box;display:flex;background:var(--steward-page-bg);color:var(--steward-page-text);font:13px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.steward-fd-page.steward-page-light{--steward-page-bg:#f6f8fb;--steward-page-side:#f1f4f8;--steward-page-panel:#ffffff;--steward-page-card:#ffffff;--steward-page-footer:#edf1f8;--steward-page-footer-shadow:0 -7px 18px rgba(31,55,105,.07);--steward-page-border:#e3e8f0;--steward-page-border-strong:#d4dce8;--steward-page-text:#172033;--steward-page-sub:#56647a;--steward-page-muted:#58667c;--steward-page-accent:#2f62e9;--steward-page-accent-soft:#eef3ff;--steward-page-accent-border:#6a8ef1;--steward-page-focus:#2f62e9;--steward-page-focus-ring:rgba(47,98,233,.16);--steward-page-green:#0b7a4b;--steward-page-red:#b42335;--steward-page-primary:#2f62e9;--steward-page-primary-hover:#1f49c8;--steward-page-primary-shadow:0 5px 14px rgba(47,98,233,.22);--steward-page-accent-text:#1f49c8;--steward-page-ok-text:#116b43;--steward-page-ok-soft:#eaf8f1;--steward-page-ok-border:#cce8da;--steward-page-err-soft:#fff0f1;--steward-page-err-border:#f3c9cd;--steward-page-amber-text:#7a4a08;--steward-page-amber-soft:#fff7e9;--steward-page-amber-border:#f1dab7;--steward-page-shadow:0 1px 2px rgba(23,32,51,.03),0 10px 24px rgba(31,55,105,.045)}
.steward-fd-page *{box-sizing:border-box}
.steward-fd-shell{flex:1;min-height:0;width:100%;display:grid;grid-template-columns:204px minmax(0,1fr);background:var(--steward-page-bg)}
.steward-fd-nav{min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:3px;padding:18px 12px 14px;border-right:1px solid var(--steward-page-border);background:var(--steward-page-side)}
.steward-fd-brand{display:flex;align-items:center;gap:11px;padding:2px 6px 16px}
.steward-fd-logo{width:48px;height:48px;border-radius:13px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;background:linear-gradient(150deg,#3975f3,#1d43ba);color:#fff;box-shadow:0 5px 12px rgba(37,79,196,.22)}
.steward-fd-brand-title{font-size:14px;font-weight:650;line-height:1.25;letter-spacing:.01em}
.steward-fd-brand-sub{font-size:11px;line-height:1.35;color:var(--steward-page-muted);margin-top:1px}
.steward-fd-navlabel{padding:8px 10px 6px;color:var(--steward-page-muted);font-size:11px;font-weight:600;letter-spacing:.08em}
.steward-fd-tab{display:flex;align-items:center;gap:9px;width:100%;min-height:36px;padding:0 10px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--steward-page-sub);font:inherit;font-size:13px;font-weight:500;text-align:left;cursor:pointer;transition:background .15s ease,color .15s ease}
.steward-fd-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--steward-page-text)}
.steward-fd-tab.is-active{background:var(--steward-page-primary);color:#fff;font-weight:700;box-shadow:var(--steward-page-primary-shadow)}
.steward-fd-dot{width:7px;height:7px;border-radius:50%;background:var(--steward-page-green);box-shadow:0 0 0 3px color-mix(in srgb,var(--steward-page-green) 18%,transparent);flex:0 0 auto}
.steward-fd-main{min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr) auto;background:var(--steward-page-bg)}
.steward-fd-top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:23px 30px 15px}
.steward-fd-title{margin:0;font-size:24px;line-height:1.25;font-weight:650;letter-spacing:-.02em}
.steward-fd-chip{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 12px;border:1px solid var(--steward-page-ok-border);border-radius:999px;background:var(--steward-page-ok-soft);color:var(--steward-page-ok-text);font-size:12px;font-weight:600;white-space:nowrap;flex:0 0 auto}
.steward-fd-chip[data-status="checking"]{border-color:var(--steward-page-amber-border);background:var(--steward-page-amber-soft);color:var(--steward-page-amber-text)}
.steward-fd-chip[data-status="checking"] .steward-fd-dot{background:var(--steward-page-amber-text);box-shadow:0 0 0 3px color-mix(in srgb,var(--steward-page-amber-text) 18%,transparent)}
.steward-fd-chip[data-status="offline"]{border-color:var(--steward-page-err-border);background:var(--steward-page-err-soft);color:var(--steward-page-red)}
.steward-fd-chip[data-status="offline"] .steward-fd-dot{background:var(--steward-page-red);box-shadow:0 0 0 3px color-mix(in srgb,var(--steward-page-red) 18%,transparent)}
.steward-fd-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.steward-fd-content{min-height:0;overflow-y:auto;padding:0 30px 14px}
.steward-fd-content>div{display:flex;flex-direction:column;gap:12px}
.steward-fd-card{border:1px solid var(--steward-page-border);border-radius:13px;background:var(--steward-page-panel);box-shadow:var(--steward-page-shadow);padding:15px 18px}
.steward-fd-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:11px}
.steward-fd-card-title{font-size:14px;font-weight:650;line-height:1.4;letter-spacing:.005em}
.steward-fd-mini{font-size:11px;line-height:1.45;color:var(--steward-page-muted)}
.steward-fd-hint{font-size:11px;line-height:1.6;color:var(--steward-page-sub)}
.steward-fd-quick-row{display:flex;flex-direction:column;align-items:stretch;gap:8px}
.steward-fd-quick-foot{display:flex;align-items:center;gap:10px;min-width:0}
.steward-fd-quick-foot>.steward-fd-hint{flex:1;min-width:0}
.steward-fd-textarea{width:100%;min-height:96px;resize:vertical;border:1px solid var(--steward-page-border-strong);border-radius:8px;background:var(--steward-page-card);color:var(--steward-page-text);padding:10px 11px;font:13px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;outline:none}
.steward-fd-textarea::placeholder,.steward-fd-input::placeholder{color:var(--steward-page-muted);opacity:.9}
.steward-fd-textarea:focus,.steward-fd-input:focus{border-color:var(--steward-page-focus);box-shadow:0 0 0 3px var(--steward-page-focus-ring)}
.steward-fd-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 13px;border:1px solid var(--steward-page-border-strong);border-radius:8px;background:var(--steward-page-panel);color:var(--steward-page-text);font:inherit;font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap;transition:background .15s ease,border-color .15s ease}
.steward-fd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));border-color:var(--steward-page-accent-border)}
.steward-fd-btn:disabled{opacity:.55;cursor:default}
.steward-fd-primary{background:var(--steward-page-primary);border-color:var(--steward-page-primary);color:#fff;font-weight:650;box-shadow:var(--steward-page-primary-shadow)}
.steward-fd-primary:hover:not(:disabled){background:var(--steward-page-primary-hover);border-color:var(--steward-page-primary-hover)}
.steward-fd-btn-sm{min-height:28px;padding:0 9px;font-size:11px}
.steward-fd-start{min-width:84px;min-height:34px;padding:0 10px;border-radius:8px;font-size:12px;align-self:flex-start;box-shadow:var(--steward-page-primary-shadow)}
.steward-fd-msg{margin-top:8px;border-radius:8px;padding:7px 9px;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.steward-fd-err{color:var(--steward-page-err-text,var(--steward-page-red));background:var(--steward-page-err-soft);border:1px solid var(--steward-page-err-border)}
.steward-fd-ok{color:var(--steward-page-ok-text);background:var(--steward-page-ok-soft);border:1px solid var(--steward-page-ok-border)}
.steward-fd-presets{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px}
.steward-fd-preset{position:relative;min-height:60px;text-align:left;border:1px solid var(--steward-page-border);border-radius:10px;background:var(--steward-page-panel);color:var(--steward-page-text);padding:9px 11px;cursor:pointer;font:inherit}
.steward-fd-preset:hover{border-color:var(--steward-page-accent-border)}
.steward-fd-preset.is-active{border-color:var(--steward-page-accent-border);background:var(--steward-page-accent-soft)}
.steward-fd-preset-name{font-size:13px;line-height:1.4;font-weight:650;padding-right:22px}
.steward-fd-preset-desc{font-size:11px;line-height:1.45;color:var(--steward-page-sub);margin-top:1px}
.steward-fd-preset-spec{font-size:11px;line-height:1.45;color:var(--steward-page-sub);margin-top:1px}
.steward-fd-check{position:absolute;right:9px;top:9px;width:16px;height:16px;border-radius:50%;border:1px solid var(--steward-page-border-strong);display:flex;align-items:center;justify-content:center;font-size:11px;line-height:1;color:transparent}
.steward-fd-preset.is-active .steward-fd-check{background:var(--steward-page-accent);border-color:var(--steward-page-accent);color:#fff}
.steward-fd-side-card{display:flex;flex-direction:column;gap:7px;margin-top:12px;padding:11px 10px 10px;border:1px solid var(--steward-page-border);border-radius:12px;background:var(--steward-page-panel);box-shadow:var(--steward-page-shadow)}
.steward-fd-side-card-title{margin-bottom:1px;font-size:11px;line-height:1.4;font-weight:650;letter-spacing:.04em;color:var(--steward-page-muted)}
.steward-fd-side-card .steward-fd-switch-row{min-height:28px;gap:6px}
.steward-fd-side-card .steward-fd-switch-title{font-size:12px;font-weight:600;white-space:nowrap}
.steward-fd-side-card .steward-fd-switch-icon{color:var(--steward-page-accent-text)}
.steward-fd-nav-foot{margin-top:10px;padding-top:10px;border-top:1px solid var(--steward-page-border);display:flex;flex-direction:column;gap:8px}
    .steward-fd-nav-foot-row{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 3px}
    .steward-fd-nav-links{display:inline-flex;align-items:center;gap:6px;min-width:0}
    .steward-fd-version{font-size:11px;line-height:1.4;color:var(--steward-page-muted);font-variant-numeric:tabular-nums}
    .steward-fd-star{display:inline-flex;align-items:center;gap:3px;min-height:20px;border-radius:5px;color:var(--steward-page-sub);font-size:11px;font-weight:550;line-height:1.4;text-decoration:none;white-space:nowrap}
    .steward-fd-star:hover{color:var(--steward-page-accent-text);text-decoration:none}
    .steward-fd-github{display:inline-flex;align-items:center;gap:3px;min-height:20px;border-radius:5px;color:var(--steward-page-accent-text);font-size:11px;font-weight:600;text-decoration:none;line-height:1.4;white-space:nowrap}
    .steward-fd-github:hover{text-decoration:none}
    .steward-fd-star:focus-visible,.steward-fd-github:focus-visible,.steward-fd-update-btn:focus-visible{outline:2px solid var(--steward-page-focus);outline-offset:2px}
.steward-fd-update-btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:30px;padding:0 10px;border:1px solid var(--steward-page-border-strong);border-radius:8px;background:var(--steward-page-panel);color:var(--steward-page-text);font:inherit;font-size:11px;font-weight:600;cursor:pointer;transition:background .15s ease,border-color .15s ease}
    .steward-fd-update-btn:hover:not(:disabled){border-color:var(--steward-page-accent-border);background:var(--steward-page-accent-soft);color:var(--steward-page-accent-text)}
    .steward-fd-update-btn.is-install{background:var(--steward-page-primary);border-color:var(--steward-page-primary);color:#fff;box-shadow:var(--steward-page-primary-shadow)}
.steward-fd-update-btn.is-install:hover:not(:disabled){background:var(--steward-page-primary-hover);border-color:var(--steward-page-primary-hover);color:#fff}
.steward-fd-update-btn:disabled{opacity:.6;cursor:default}
.steward-fd-update-btn.is-current:disabled{opacity:1;border-color:var(--steward-page-ok-border);background:var(--steward-page-ok-soft);color:var(--steward-page-ok-text);font-weight:650}
.steward-fd-update-msg{font-size:11px;line-height:1.45;color:var(--steward-page-sub);overflow-wrap:anywhere;padding:0 2px}
.steward-fd-update-msg.is-ok{color:var(--steward-page-ok-text)}
.steward-fd-update-msg.is-update{color:var(--steward-page-accent-text)}
.steward-fd-update-msg.is-error{color:var(--steward-page-red)}
.steward-fd-update-msg a{color:inherit;font-weight:600;text-decoration:underline}
.steward-fd-grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:11px;padding-top:10px;border-top:1px solid var(--steward-page-border)}
.steward-fd-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.steward-fd-grid2>.steward-fd-field+.steward-fd-field{margin-top:0}
.steward-fd-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.steward-fd-field+.steward-fd-field{margin-top:10px}
.steward-fd-field-row{display:grid;grid-template-columns:136px minmax(0,1fr);gap:14px;align-items:start}
.steward-fd-field-row+.steward-fd-field-row{margin-top:9px}
.steward-fd-field-row>label{padding-top:7px;font-size:12px;font-weight:600;color:var(--steward-page-text)}
.steward-fd-field-row>label small{display:block;font-size:11px;font-weight:400;line-height:1.45;color:var(--steward-page-muted);margin-top:1px}
.steward-fd-label{display:flex;align-items:baseline;gap:7px;font-size:12px;font-weight:600;color:var(--steward-page-text)}
.steward-fd-input{width:100%;min-height:34px;border:1px solid var(--steward-page-border-strong);border-radius:8px;background:var(--steward-page-card);color:var(--steward-page-text);padding:6px 10px;font:13px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI","Microsoft YaHei UI",sans-serif;outline:none}
.steward-fd-input:disabled,.steward-fd-textarea:disabled{opacity:.55;cursor:not-allowed}
.steward-fd-roots{resize:vertical;min-height:34px;line-height:1.5;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.steward-fd-path-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:stretch}
.steward-fd-path-row .steward-fd-input{min-width:0}
.steward-fd-path-pick{min-height:34px;padding:0 13px}
.steward-fd-num{min-width:0;display:flex;flex-direction:column}
.steward-fd-num-label{display:block;font-size:11px;line-height:1.45;font-weight:550;color:var(--steward-page-sub);margin-bottom:5px}
.steward-fd-num-ctrl{display:flex;align-items:center;height:32px;border:1px solid var(--steward-page-border-strong);border-radius:8px;background:var(--steward-page-card);overflow:hidden}
.steward-fd-num-ctrl:focus-within{border-color:var(--steward-page-focus);box-shadow:0 0 0 3px var(--steward-page-focus-ring)}
.steward-fd-num-step{flex:0 0 auto;width:28px;height:30px;border:0;border-radius:6px;background:transparent;color:var(--steward-page-sub);font:600 16px/1 ui-sans-serif,system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:background .15s ease,color .15s ease}
.steward-fd-num-step:hover:not(:disabled){background:var(--steward-page-accent-soft);color:var(--steward-page-accent-text)}
.steward-fd-num-step:active:not(:disabled){background:var(--steward-page-accent-border)}
.steward-fd-num-step:disabled{opacity:.28;cursor:not-allowed;background:transparent}
.steward-fd-num-input{flex:1;width:100%;min-width:0;height:30px;border:0;border-radius:0;background:transparent;color:var(--steward-page-text);padding:0 2px;text-align:center;font:600 12px/1 ui-sans-serif,system-ui,sans-serif;outline:none;font-variant-numeric:tabular-nums;-moz-appearance:textfield}
.steward-fd-num-input::-webkit-outer-spin-button,.steward-fd-num-input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
.steward-fd-num-input:focus{border-color:var(--steward-page-focus);box-shadow:0 0 0 3px var(--steward-page-focus-ring)}
.steward-fd-num-input:disabled{opacity:.55}
.steward-fd-num-hint{display:block;font-size:11px;line-height:1.45;color:var(--steward-page-muted);margin-top:4px}
.steward-fd-switch-row{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:30px}
.steward-fd-switch-copy{display:flex;flex-direction:column;gap:1px;min-width:0}
.steward-fd-switch-line{display:flex;align-items:center;gap:6px;min-width:0}
.steward-fd-switch-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto}
.steward-fd-switch-title{font-size:12px;line-height:1.5;font-weight:600}
.steward-fd-switch{position:relative;flex:0 0 auto;width:44px;height:26px;padding:0;border:0;border-radius:999px;background:#b8c4d6;cursor:pointer;transition:background .15s ease}
.steward-page-dark .steward-fd-switch{background:#3c4a62}
.steward-fd-switch.is-on{background:var(--steward-page-accent)}
.steward-fd-switch:disabled{opacity:.45;cursor:not-allowed;filter:grayscale(1)}
.steward-fd-knob{position:absolute;left:3px;top:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(20,36,70,.24);transition:transform .15s ease}
.steward-fd-switch.is-on .steward-fd-knob{transform:translateX(18px)}
.steward-fd-advanced{margin-top:11px;padding-top:10px;border-top:1px solid var(--steward-page-border)}
.steward-fd-advanced>summary{list-style:none;display:flex;align-items:center;justify-content:flex-start;gap:6px;cursor:pointer;font-size:12px;font-weight:600;color:var(--steward-page-sub);user-select:none;min-height:24px}
.steward-fd-advanced>summary::-webkit-details-marker{display:none}
.steward-fd-advanced>summary::before{content:"›";display:inline-block;width:12px;font-size:17px;line-height:1;color:var(--steward-page-muted);transition:transform .15s ease}
.steward-fd-advanced[open]>summary::before{transform:rotate(90deg)}
.steward-fd-advanced>summary:hover{color:var(--steward-page-text)}
.steward-fd-advanced-body{display:flex;flex-direction:column;gap:12px;padding-top:11px}
.steward-fd-advanced-divider{padding-top:10px;border-top:1px solid var(--steward-page-border)}
.steward-fd-cap-list{display:flex;flex-direction:column}
.steward-fd-cap{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:8px 0;border-bottom:1px solid var(--steward-page-border)}
.steward-fd-cap:last-child{border-bottom:0}
.steward-fd-cap-name{font-size:12px;line-height:1.5;font-weight:600;margin-bottom:1px}
.steward-fd-badge{flex:0 0 auto;font-size:11px;line-height:1.45;padding:2px 8px;border-radius:999px;background:var(--steward-page-ok-soft);color:var(--steward-page-ok-text);border:1px solid var(--steward-page-ok-border);white-space:nowrap}
.steward-fd-badge.is-amber{background:var(--steward-page-amber-soft);color:var(--steward-page-amber-text);border-color:var(--steward-page-amber-border)}
.steward-fd-footer{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:54px;padding:10px 30px;background:var(--steward-page-footer);border-top:1px solid var(--steward-page-border-strong);box-shadow:var(--steward-page-footer-shadow)}
.steward-fd-footer-msg{display:flex;align-items:center;gap:7px;min-width:0;font-size:12px;line-height:1.45;color:var(--steward-page-muted)}
.steward-fd-footer-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.steward-fd-footer .steward-fd-btn{height:32px;min-height:32px}
.steward-fd-empty{padding:28px;text-align:center;color:var(--steward-page-sub)}
.steward-fd-page button:focus-visible,.steward-fd-page summary:focus-visible{outline:2px solid var(--steward-page-accent);outline-offset:2px}
@media(max-width:1120px){.steward-fd-shell{grid-template-columns:178px minmax(0,1fr)}.steward-fd-top{padding:20px 20px 13px}.steward-fd-content{padding:0 20px 12px}.steward-fd-footer{padding:10px 20px}.steward-fd-field-row{grid-template-columns:118px minmax(0,1fr)}.steward-fd-grid4{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:760px){.steward-fd-page{overflow:hidden}.steward-fd-shell{flex:1;min-height:0;grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.steward-fd-nav{overflow:visible;border-right:0;border-bottom:1px solid var(--steward-page-border)}.steward-fd-brand{padding-bottom:10px}.steward-fd-main{min-height:0}.steward-fd-top{align-items:flex-start}.steward-fd-footer{flex-wrap:wrap}.steward-fd-presets{grid-template-columns:1fr}.steward-fd-grid4,.steward-fd-grid2{grid-template-columns:1fr}.steward-fd-field-row{grid-template-columns:1fr;gap:5px}.steward-fd-field-row>label{padding-top:0}.steward-fd-quick-row{grid-template-columns:1fr}.steward-fd-start{min-height:40px}}
@media(prefers-reduced-motion:reduce){.steward-fd-page,.steward-fd-page *{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
/* v0.3.3 表单状态、分段控件与页脚 */
.steward-fd-label-note{font-size:11px;line-height:1.4;font-weight:400;color:var(--steward-page-muted);white-space:nowrap}
.steward-fd-field-msg{display:block;font-size:11px;line-height:1.5;font-weight:500;color:var(--steward-page-red);margin-top:2px;overflow-wrap:anywhere}
.steward-fd-input[aria-invalid="true"],.steward-fd-textarea[aria-invalid="true"],.steward-fd-num-input[aria-invalid="true"]{border-color:var(--steward-page-red);box-shadow:0 0 0 2px color-mix(in srgb,var(--steward-page-red) 16%,transparent)}
.steward-fd-num-ctrl:has(.steward-fd-num-input[aria-invalid="true"]){border-color:var(--steward-page-red);box-shadow:0 0 0 2px color-mix(in srgb,var(--steward-page-red) 16%,transparent)}
.steward-fd-adv-summary{margin-left:auto;display:inline-flex;align-items:center;max-width:65%;padding:2px 8px;border:1px solid var(--steward-page-accent-border);border-radius:999px;background:var(--steward-page-accent-soft);color:var(--steward-page-accent-text);font-size:11px;font-weight:600;line-height:1.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.steward-fd-adv-default{margin-left:auto;color:var(--steward-page-muted);font-size:11px;font-weight:400;line-height:1.45;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.steward-fd-hf-field{display:flex;flex-direction:column;gap:10px}
.steward-fd-hf-address{margin-top:0}
.steward-fd-segment-choice{display:inline-grid;grid-template-columns:1fr 1fr;gap:3px;width:min(100%,300px);padding:3px;border:1px solid var(--steward-page-border-strong);border-radius:9px;background:var(--steward-page-footer)}
.steward-fd-segment-choice button{min-height:28px;padding:0 12px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-page-sub);font:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:background .15s ease,color .15s ease,border-color .15s ease}
.steward-fd-segment-choice button:hover:not(:disabled):not(.is-active){color:var(--steward-page-text)}
.steward-fd-segment-choice button.is-active{background:var(--steward-page-accent-soft);border-color:var(--steward-page-accent-border);color:var(--steward-page-accent-text);box-shadow:0 1px 3px rgba(24,42,95,.08)}
.steward-fd-segment-choice button:disabled{opacity:.5;cursor:not-allowed}
.steward-fd-ssl-warning{border-color:var(--steward-page-amber-border);background:linear-gradient(135deg,var(--steward-page-amber-soft),var(--steward-page-panel) 58%)}
.steward-fd-danger-note{display:flex;align-items:flex-start;gap:4px;margin-top:10px;padding:8px 10px;border:1px solid var(--steward-page-amber-border);border-radius:8px;background:var(--steward-page-amber-soft);color:var(--steward-page-amber-text);font-size:12px;line-height:1.55}
.steward-fd-danger-note strong{flex:0 0 auto;font-weight:700}
.steward-fd-footer-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.steward-fd-footer-msg.is-dirty{color:var(--steward-page-accent-text);font-weight:600}
.steward-fd-footer-msg.is-saved{color:var(--steward-page-ok-text);font-weight:600}
.steward-fd-footer-msg.is-error{color:var(--steward-page-red);font-weight:600}
.steward-fd-save-dot{flex:0 0 auto;display:block;width:7px;height:7px;border-radius:50%;background:currentColor;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 17%,transparent)}
.steward-fd-footer-msg.is-dirty .steward-fd-save-dot{animation:steward-save-breathe 2s ease-in-out infinite}
.steward-fd-footer .steward-fd-btn:disabled{opacity:.4;filter:grayscale(.3);box-shadow:none;cursor:not-allowed}
.steward-fd-star:link,.steward-fd-star:visited,.steward-fd-star:hover,.steward-fd-star:active,.steward-fd-star:focus-visible,.steward-fd-github:link,.steward-fd-github:visited,.steward-fd-github:hover,.steward-fd-github:active,.steward-fd-github:focus-visible{text-decoration:none}
.steward-fd-star svg,.steward-fd-github svg{flex:0 0 auto}
.steward-fd-star-label{font-size:11px;line-height:1.4}
@keyframes steward-save-breathe{0%,100%{opacity:1}50%{opacity:.45}}
@media(max-width:1120px){
  .steward-fd-label{flex-wrap:wrap;gap:3px 7px}
}
@media(max-width:760px){
  .steward-fd-adv-summary{max-width:58%}
  .steward-fd-footer{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;padding:10px 16px}
  .steward-fd-footer-msg{width:100%;font-size:12px}
  .steward-fd-footer-actions{display:flex;width:100%;margin-left:0;gap:8px}
  .steward-fd-footer-actions .steward-fd-btn{flex:1 1 0;min-width:0}
  .steward-fd-segment-choice{width:100%}
}
/* 窄屏仍由内容区内部滚动，页脚保留在网格底行，不能随溢出内容浮到中部 */
@media(max-width:760px){
  .steward-fd-main{grid-template-rows:auto minmax(0,1fr) auto}
  .steward-fd-content{min-height:0;overflow-y:auto}
}
/* v0.3.3 窄屏紧凑导航：品牌与更新在一行，页签与策略条各一行，把高度还给设置内容 */
.steward-fd-tabs{display:flex;flex-direction:column;gap:3px}
.steward-fd-logo-art{display:block;width:100%;height:100%;object-fit:contain}
.steward-fd-strategy-group{display:flex;flex-direction:column;gap:8px;margin-top:12px;min-width:0}
.steward-fd-strategy-group>.steward-fd-side-card-title{margin:0 2px}
.steward-fd-strategy-group .steward-fd-side-card{margin-top:0}
@media(max-width:760px){
  .steward-fd-nav{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"brand foot" "tabs tabs" "side side";align-items:center;gap:6px 8px;padding:7px 14px 8px}
  .steward-fd-content{scrollbar-width:none}
  .steward-fd-content::-webkit-scrollbar{display:none}
  .steward-fd-brand{grid-area:brand;gap:7px;padding:0;min-width:0}
  .steward-fd-logo{width:32px;height:32px;border-radius:9px;box-shadow:none}
  .steward-fd-brand-title{font-size:13px;line-height:1.2}
  .steward-fd-brand-sub{display:none}
  .steward-fd-navlabel{display:none}
  .steward-fd-tabs{grid-area:tabs;display:flex;flex-direction:row;align-items:center;gap:3px;min-width:0}
  .steward-fd-tab{flex:1 1 0;min-width:0;justify-content:center;min-height:30px;padding:0 6px;gap:5px;font-size:12px;white-space:nowrap;border-radius:8px}
  .steward-fd-tab svg{width:14px;height:14px}
  .steward-fd-strategy-group{grid-area:side;flex-direction:row;align-items:stretch;gap:8px;margin-top:0}
  .steward-fd-strategy-group>.steward-fd-side-card-title{display:none}
  .steward-fd-strategy-group .steward-fd-side-card{flex:1 1 0;min-width:0;padding:4px 8px;border-radius:9px;box-shadow:none}
  .steward-fd-strategy-group .steward-fd-switch-row{min-height:28px;gap:6px;padding:0 2px}
  .steward-fd-nav-spacer{display:none}
  .steward-fd-nav-foot{grid-area:foot;margin:0;padding:0;border:0;flex-direction:row;align-items:center;justify-content:flex-end;gap:6px;position:relative}
  .steward-fd-nav-foot-row{padding:0;gap:5px;flex:0 0 auto}
  .steward-fd-nav-links{gap:4px}
  .steward-fd-star-label{display:none}
  .steward-fd-star,.steward-fd-github{min-height:24px;min-width:24px;justify-content:center;gap:0;padding:0 2px}
  .steward-fd-update-btn{width:auto;min-width:112px;min-height:28px;padding:0 12px;font-size:11px;border-radius:8px}
  .steward-fd-update-msg{position:absolute;right:0;top:calc(100% + 5px);z-index:4;width:max-content;max-width:min(300px,calc(100vw - 20px));padding:4px 8px;border:1px solid var(--steward-page-border-strong);border-radius:7px;background:var(--steward-page-panel);box-shadow:var(--steward-page-shadow);font-size:11px}
  .steward-fd-top{padding:10px 14px 8px}
  .steward-fd-title{font-size:20px}
  .steward-fd-chip{height:26px;padding:0 9px;font-size:11px}
  .steward-fd-content{padding:0 14px 10px}
}
/* Guard status: runtime-informed levels and documented fallback */
.steward-fd-guard-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px}
.steward-fd-guard-source{flex:0 0 auto;font-size:11px;line-height:1.45;padding:2px 8px;border-radius:999px;border:1px solid var(--steward-page-border-strong);background:var(--steward-page-footer);color:var(--steward-page-sub);white-space:nowrap}
.steward-fd-guard-card[data-guard-source="runtime"] .steward-fd-guard-source{border-color:var(--steward-page-ok-border);background:var(--steward-page-ok-soft);color:var(--steward-page-ok-text)}
.steward-fd-guard-positioning{font-size:12px;line-height:1.6;color:var(--steward-page-sub);margin-bottom:8px}
.steward-fd-guard-boundary{font-size:11px;line-height:1.55;color:var(--steward-page-muted);margin:-3px 0 8px}
.steward-fd-guard-note{margin:0 0 8px;padding:8px 10px;border:1px solid var(--steward-page-amber-border);border-radius:8px;background:var(--steward-page-amber-soft);color:var(--steward-page-amber-text);font-size:12px;line-height:1.55}
.steward-fd-cap-main{min-width:0}
.steward-fd-guard-reason{margin-top:3px;font-size:11px;line-height:1.5;color:var(--steward-page-muted);overflow-wrap:anywhere}
.steward-fd-guard-avail{margin-top:3px;font-size:11px;line-height:1.5;font-weight:600;color:var(--steward-page-sub)}
.steward-fd-cap[data-guard-available="true"] .steward-fd-guard-avail{color:var(--steward-page-ok-text)}
.steward-fd-cap[data-guard-available="false"] .steward-fd-guard-avail{color:var(--steward-page-muted)}
.steward-fd-guard-level{background:var(--steward-page-footer);color:var(--steward-page-sub);border-color:var(--steward-page-border-strong)}
.steward-fd-guard-level[data-level="guaranteed"]{background:var(--steward-page-ok-soft);color:var(--steward-page-ok-text);border-color:var(--steward-page-ok-border)}
.steward-fd-guard-level[data-level="best-effort"]{background:var(--steward-page-amber-soft);color:var(--steward-page-amber-text);border-color:var(--steward-page-amber-border)}
.steward-fd-guard-level[data-level="not-guaranteed"]{background:var(--steward-page-err-soft);color:var(--steward-page-red);border-color:var(--steward-page-err-border)}
/* Update-check error state and explicit retry */
.steward-fd-nav-foot .steward-fd-update-error{display:flex;flex-direction:column;align-items:flex-start;gap:4px;width:100%;min-width:0}
.steward-fd-nav-foot .steward-fd-update-error .steward-fd-update-msg{padding:0 2px}
.steward-fd-update-retry{font:inherit;font-size:11px;font-weight:600;line-height:1.4;padding:2px 8px;min-height:22px;border-radius:6px;border:1px solid var(--steward-page-border-strong);background:var(--steward-page-footer);color:var(--steward-page-accent-text);cursor:pointer}
.steward-fd-update-retry:hover:not(:disabled){border-color:var(--steward-page-accent-border);background:var(--steward-page-accent-soft)}
.steward-fd-update-retry:disabled{opacity:.5;cursor:not-allowed}
.steward-fd-page .steward-fd-update-retry:focus-visible{outline:2px solid var(--steward-page-focus);outline-offset:2px}
@media(max-width:760px){
  .steward-fd-nav-foot .steward-fd-update-error{position:absolute;right:0;top:calc(100% + 5px);z-index:4;width:max-content;max-width:min(300px,calc(100vw - 20px));padding:6px 8px;border:1px solid var(--steward-page-border-strong);border-radius:7px;background:var(--steward-page-panel);box-shadow:var(--steward-page-shadow)}
  .steward-fd-nav-foot .steward-fd-update-error .steward-fd-update-msg{position:static;width:auto;max-width:100%;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none}
}
`

    function DownloadGlyph(props) {
      var size = props && props.size ? props.size : 16
      // 与品牌标志同形：三张向右上错位的圆角卡片，最前的卡片里是下载箭头。
      // 只用单色描边、不填充也不遮罩；后两层仅画未被前层挡住的轮廓，留出背景。
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M4.53 5.93A3.69 3.69 0 0 1 8.22 2.24H19.3A3.69 3.69 0 0 1 23 5.93V11.8A3.69 3.69 0 0 1 21.23 14.94' }),
        h('path', { d: 'M2.77 9.075A3.69 3.69 0 0 1 6.46 5.385H17.54A3.69 3.69 0 0 1 21.23 9.075V14.94A3.69 3.69 0 0 1 19.47 18.08' }),
        h('path', { d: 'M4.7 8.5H15.77A3.7 3.7 0 0 1 19.47 12.2V18.05A3.7 3.7 0 0 1 15.77 21.75H4.7A3.7 3.7 0 0 1 1 18.05V12.2A3.7 3.7 0 0 1 4.7 8.5Z' }),
        h('path', { d: 'M10.23 12.08V16.5M7.25 14.25L10.23 17.35L13.21 14.25' })
      )
    }

    var STEWARD_BRAND_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMDI0IiBoZWlnaHQ9IjEwMjQiIHZpZXdCb3g9IjAgMCAxMDI0IDEwMjQiPgo8ZGVmcz4KPGxpbmVhckdyYWRpZW50IGlkPSJiZyIgeDE9IjkwIiB5MT0iNzAiIHgyPSI5NDAiIHkyPSI5NjAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj48c3RvcCBzdG9wLWNvbG9yPSIjMkIxOTVGIi8+PHN0b3Agb2Zmc2V0PSIuNDgiIHN0b3AtY29sb3I9IiMyNDM5QUQiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMwQzZEQzciLz48L2xpbmVhckdyYWRpZW50Pgo8cmFkaWFsR3JhZGllbnQgaWQ9Imdsb3ciIGN4PSIwIiBjeT0iMCIgcj0iMSIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiIGdyYWRpZW50VHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzAwIDIxOCkgcm90YXRlKDM2KSBzY2FsZSg2MDAgNTAwKSI+PHN0b3Agc3RvcC1jb2xvcj0iIzhGODBGRiIgc3RvcC1vcGFjaXR5PSIuNDIiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiM4RjgwRkYiIHN0b3Atb3BhY2l0eT0iMCIvPjwvcmFkaWFsR3JhZGllbnQ+CjxsaW5lYXJHcmFkaWVudCBpZD0iYmFjayIgeDE9IjM2MCIgeTE9IjI3MCIgeDI9IjcyMCIgeTI9IjYwMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPjxzdG9wIHN0b3AtY29sb3I9IiM2NTc3Q0YiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMzRDUyQjQiLz48L2xpbmVhckdyYWRpZW50Pgo8bGluZWFyR3JhZGllbnQgaWQ9Im1pZCIgeDE9IjMyMCIgeTE9IjM1MCIgeDI9IjcwMCIgeTI9IjY4MCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPjxzdG9wIHN0b3AtY29sb3I9IiM4RUIyRkYiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiM0RjgzRjIiLz48L2xpbmVhckdyYWRpZW50Pgo8bGluZWFyR3JhZGllbnQgaWQ9ImZyb250IiB4MT0iMzEwIiB5MT0iNDMwIiB4Mj0iNzIwIiB5Mj0iNzYwIiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+PHN0b3Agc3RvcC1jb2xvcj0iI0ZGRkZGRiIvPjxzdG9wIG9mZnNldD0iLjU4IiBzdG9wLWNvbG9yPSIjRjdGQkZGIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjRENFRUZGIi8+PC9saW5lYXJHcmFkaWVudD4KPGxpbmVhckdyYWRpZW50IGlkPSJhcnJvdyIgeDE9IjQ5MCIgeTE9IjUwMCIgeDI9IjQ5MCIgeTI9IjY2MCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPjxzdG9wIHN0b3AtY29sb3I9IiMyNDE5NUYiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMxMjNDOTEiLz48L2xpbmVhckdyYWRpZW50Pgo8ZmlsdGVyIGlkPSJzaGFkb3ciIHg9Ii0zMCUiIHk9Ii0zMCUiIHdpZHRoPSIxNjAlIiBoZWlnaHQ9IjE3MCUiPjxmZURyb3BTaGFkb3cgZHg9IjAiIGR5PSIxOCIgc3RkRGV2aWF0aW9uPSIxOCIgZmxvb2QtY29sb3I9IiMwNzA5MkEiIGZsb29kLW9wYWNpdHk9Ii4zNCIvPjwvZmlsdGVyPgo8ZmlsdGVyIGlkPSJzb2Z0IiB4PSItMzAlIiB5PSItMzAlIiB3aWR0aD0iMTYwJSIgaGVpZ2h0PSIxNjAlIj48ZmVEcm9wU2hhZG93IGR4PSIwIiBkeT0iOSIgc3RkRGV2aWF0aW9uPSIxMSIgZmxvb2QtY29sb3I9IiMwQTFENjMiIGZsb29kLW9wYWNpdHk9Ii4yNSIvPjwvZmlsdGVyPgo8L2RlZnM+CjxyZWN0IHg9IjQ0IiB5PSI0NCIgd2lkdGg9IjkzNiIgaGVpZ2h0PSI5MzYiIHJ4PSIyMjYiIGZpbGw9InVybCgjYmcpIi8+PHJlY3QgeD0iNDQiIHk9IjQ0IiB3aWR0aD0iOTM2IiBoZWlnaHQ9IjkzNiIgcng9IjIyNiIgZmlsbD0idXJsKCNnbG93KSIvPjxyZWN0IHg9IjYyIiB5PSI2MiIgd2lkdGg9IjkwMCIgaGVpZ2h0PSI5MDAiIHJ4PSIyMTAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI0ZGRkZGRiIgc3Ryb2tlLW9wYWNpdHk9Ii4xNiIgc3Ryb2tlLXdpZHRoPSIzIi8+CjxnIGZpbHRlcj0idXJsKCNzb2Z0KSI+PHJlY3QgeD0iMzM2IiB5PSIyNzYiIHdpZHRoPSI0NjAiIGhlaWdodD0iMzMwIiByeD0iOTIiIGZpbGw9InVybCgjYmFjaykiIHN0cm9rZT0iI0M0RDBGRiIgc3Ryb2tlLW9wYWNpdHk9Ii4zNCIgc3Ryb2tlLXdpZHRoPSIzIi8+PHJlY3QgeD0iNjgyIiB5PSIzMTAiIHdpZHRoPSI3MCIgaGVpZ2h0PSIxNCIgcng9IjciIGZpbGw9IiNFMEU4RkYiIGZpbGwtb3BhY2l0eT0iLjgyIi8+PC9nPgo8ZyBmaWx0ZXI9InVybCgjc29mdCkiPjxyZWN0IHg9IjI5MiIgeT0iMzU0IiB3aWR0aD0iNDYwIiBoZWlnaHQ9IjMzMCIgcng9IjkyIiBmaWxsPSJ1cmwoI21pZCkiIHN0cm9rZT0iI0UzRURGRiIgc3Ryb2tlLW9wYWNpdHk9Ii40NiIgc3Ryb2tlLXdpZHRoPSIzIi8+PHJlY3QgeD0iNjA2IiB5PSIzODgiIHdpZHRoPSIxMDIiIGhlaWdodD0iMTYiIHJ4PSI4IiBmaWxsPSIjRjRGOEZGIiBmaWxsLW9wYWNpdHk9Ii45Ii8+PC9nPgo8ZyBmaWx0ZXI9InVybCgjc2hhZG93KSI+PHJlY3QgeD0iMjQ4IiB5PSI0MzIiIHdpZHRoPSI0NjAiIGhlaWdodD0iMzMwIiByeD0iOTIiIGZpbGw9InVybCgjZnJvbnQpIiBzdHJva2U9IiNGRkZGRkYiIHN0cm9rZS1vcGFjaXR5PSIuODYiIHN0cm9rZS13aWR0aD0iMyIvPjwvZz4KPGcgZmlsdGVyPSJ1cmwoI3NvZnQpIj48cGF0aCBkPSJNNDc4IDUyMVY2MjggTTQwNCA1NzVMNDc4IDY1Mkw1NTIgNTc1IiBmaWxsPSJub25lIiBzdHJva2U9InVybCgjYXJyb3cpIiBzdHJva2Utd2lkdGg9IjQ4IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48L2c+Cjwvc3ZnPg=='

    function StewardSwitch(props) {
      // role=switch is a button, so its accessible name/description must be
      // wired explicitly: aria-label for the name, aria-describedby pointing at
      // the visible hint (or a visually hidden fallback carrying the tooltip).
      var switchId = props.id || 'steward-switch'
      var hintId = switchId + '-hint'
      var describedBy = hintId + (props.describedBy ? ' ' + props.describedBy : '')
      return h('div', { className: 'steward-fd-switch-row', title: props.tooltip || undefined },
        h('div', { className: 'steward-fd-switch-copy' },
          h('div', { className: 'steward-fd-switch-line' },
            props.leading ? h('span', { className: 'steward-fd-switch-icon', 'aria-hidden': 'true' }, props.leading) : null,
            h('div', { className: 'steward-fd-switch-title' }, props.label)
          ),
          props.hint ? h('div', { className: 'steward-fd-hint', id: hintId }, props.hint)
            : h('span', { className: 'steward-fd-sr-only', id: hintId }, props.tooltip || props.label)
        ),
        h('button', {
          id: switchId, type: 'button', role: 'switch', 'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.ariaLabel || props.label, 'aria-describedby': describedBy, disabled: props.disabled,
          className: 'steward-fd-switch' + (props.checked ? ' is-on' : ''),
          onClick: function () { props.onChange(!props.checked) },
        }, h('span', { className: 'steward-fd-knob' }))
      )
    }

    function StewardStepper(props) {
      var value = props.value == null ? '' : String(props.value)
      var current = Number(value)
      var step = props.step || 1
      var lower = props.min == null ? -Infinity : props.min
      var upper = props.max == null ? Infinity : props.max
      function nudge(direction) {
        if (props.disabled) return
        var base = Number.isFinite(current) ? current : (Number.isFinite(lower) ? lower : 0)
        var next = Math.min(upper, Math.max(lower, base + direction * step))
        props.onChange(String(next))
      }
      var errorId = 'steward-error-' + props.name
      return h('div', { className: 'steward-fd-num' + (props.error ? ' has-error' : '') },
        h('label', { className: 'steward-fd-num-label', htmlFor: 'steward-setting-' + props.name }, props.label),
        h('div', { className: 'steward-fd-num-ctrl' },
          h('button', { type: 'button', className: 'steward-fd-num-step', 'aria-label': '减少' + props.label, disabled: props.disabled || current <= lower, onClick: function () { nudge(-1) } }, '−'),
          h('input', {
            id: 'steward-setting-' + props.name, className: 'steward-fd-num-input', type: 'number',
            value: value, min: props.min, max: props.max, step: step, disabled: props.disabled,
            inputMode: 'numeric', 'aria-invalid': props.error ? 'true' : undefined, 'aria-describedby': props.error ? errorId : undefined,
            onChange: function (event) { props.onChange(event.target.value) },
          }),
          h('button', { type: 'button', className: 'steward-fd-num-step', 'aria-label': '增加' + props.label, disabled: props.disabled || current >= upper, onClick: function () { nudge(1) } }, '+')
        ),
        props.error ? h('span', { className: 'steward-fd-field-msg', id: errorId, role: 'alert' }, props.error) : (props.hint ? h('span', { className: 'steward-fd-num-hint' }, props.hint) : null)
      )
    }

    function StewardNavIcon(props) {
      var kind = props.kind
      var common = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { flex: '0 0 auto' } }
      if (kind === 'network') return h('svg', common, h('circle', { cx: 12, cy: 12, r: 8.5 }), h('path', { d: 'M3.5 12h17M12 3.5c2.3 2.4 3.5 5.3 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.3-3.5-8.5s1.2-6.1 3.5-8.5z' }))
      if (kind === 'link') return h('svg', common, h('path', { d: 'M9.5 14.5l5-5' }), h('path', { d: 'M7.3 16.7l-1 1a3.2 3.2 0 0 0 4.5 4.5l2.2-2.2a3.2 3.2 0 0 0 0-4.5' }), h('path', { d: 'M16.7 7.3l1-1a3.2 3.2 0 0 0-4.5-4.5l-2.2 2.2a3.2 3.2 0 0 0 0 4.5' }))
      return h('svg', common, h('path', { d: 'M4 7h9M17 7h3M4 17h3M11 17h9M4 12h16' }), h('circle', { cx: 15, cy: 7, r: 2 }), h('circle', { cx: 9, cy: 17, r: 2 }), h('circle', { cx: 7, cy: 12, r: 1.8 }))
    }

    function SettingsPage() {
      var darkTheme = useStewardTheme()
      var [fieldErrors, setFieldErrors] = React.useState({})
      var [advancedOpen, setAdvancedOpen] = React.useState(false)
      var [tab, setTab] = React.useState('general')
      var contentRef = React.useRef(null)
      React.useEffect(function () { if (contentRef.current) contentRef.current.scrollTop = 0 }, [tab])
      var [settings, setSettings] = React.useState(null)
      var [draft, setDraft] = React.useState(settingsDraft({}))
      var [loading, setLoading] = React.useState(true)
      var [saving, setSaving] = React.useState(false)
      var [error, setError] = React.useState('')
      var [notice, setNotice] = React.useState('')
      // F-06: header online state is driven by real requests, never hard-coded.
      var [serviceStatus, setServiceStatus] = React.useState('checking')
      var [ghdInfo, setGhdInfo] = React.useState({ available: false, installed: null, enabled: null })
      // Runtime guard status is optional; null means "not reported", which the
      // link tab renders as static documentation rather than enabled features.
      var [guardInfo, setGuardInfo] = React.useState(null)
      var [picking, setPicking] = React.useState(false)
      var [sslConfirm, setSslConfirm] = React.useState(false)
      var [urlsText, setUrlsText] = React.useState('')
      var [submitting, setSubmitting] = React.useState(false)
      var [linkError, setLinkError] = React.useState('')
      var [linkMsg, setLinkMsg] = React.useState('')
      var noticeTimer = React.useRef(null)
      var versionPair = React.useState('')
      var pluginVersion = versionPair[0]
      var setPluginVersion = versionPair[1]
      var [updateInfo, setUpdateInfo] = React.useState(null)
      var [checkingUpdate, setCheckingUpdate] = React.useState(false)
      var [installingVersion, setInstallingVersion] = React.useState('')
      var installTimerRef = React.useRef(null)
      // Update-check/install sequencing: a new attempt invalidates older
      // responses, and a synchronous ref blocks double submits before the
      // checkingUpdate/installingVersion state has re-rendered.
      var updateSeqRef = React.useRef(0)
      var updateBusyRef = React.useRef(false)
      // F-01/F-02: async guards. mountedRef gates every post-await state/timer
      // write; attemptRef invalidates stale load/save responses.
      var mountedRef = React.useRef(true)
      var attemptRef = React.useRef(0)
      var pageRef = React.useRef(null)

      function flash(message) {
        if (!mountedRef.current) return
        setNotice(message)
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
        noticeTimer.current = window.setTimeout(function () {
          noticeTimer.current = null
          if (mountedRef.current) setNotice('')
        }, 4500)
      }

      function load() {
        var attempt = ++attemptRef.current
        function current() { return mountedRef.current && attemptRef.current === attempt }
        setLoading(true)
        setError('')
        setFieldErrors({})
        requestSettings('GET', undefined, 'settings-load').then(function (body) {
          if (!current()) return false
          setServiceStatus('online')
          setGhdInfo(body.ghd || { available: false, installed: null, enabled: null })
          setGuardInfo(extractGuard(body, body.tasks))
          if (body.plugin && typeof body.plugin.version === 'string') setPluginVersion(body.plugin.version)
          var next = body.settings || {}
          setSettings(next)
          setDraft(settingsDraft(next))
          return true
        }).catch(function (err) {
          if (!current()) return
          // An HTTP error still came from the running plugin. Only a transport
          // failure means the service itself is unreachable.
          setServiceStatus(isTransportError(err) ? 'offline' : 'online')
          setError(describeError(err))
        }).then(function () { if (current()) setLoading(false) })
      }

      React.useEffect(function () {
        mountedRef.current = true
        load()
        return function () {
          mountedRef.current = false
          attemptRef.current++
          updateSeqRef.current++
          updateBusyRef.current = false
          if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
          noticeTimer.current = null
          if (installTimerRef.current) window.clearTimeout(installTimerRef.current)
          installTimerRef.current = null
        }
      }, [])

      // F-05: while the SSL confirmation dialog is open, the settings page
      // behind it is inert and hidden from assistive tech; closing/unmounting
      // restores it. The dialog itself is rendered next to (not inside) the
      // page node so aria-hidden never wraps the focused alertdialog.
      var sslDialogOpen = sslConfirm
      React.useEffect(function () {
        var node = pageRef.current
        if (!node) return
        function restore() {
          try { node.removeAttribute('inert'); node.removeAttribute('aria-hidden') } catch (e) { /* ignore */ }
          try { node.inert = false } catch (e) { /* ignore */ }
        }
        if (sslDialogOpen) {
          try { node.setAttribute('inert', ''); node.setAttribute('aria-hidden', 'true') } catch (e) { /* ignore */ }
          try { node.inert = true } catch (e) { /* ignore */ }
        } else {
          restore()
        }
        return restore
      }, [sslDialogOpen])

      function setField(key, value) {
        setError('')
        setNotice('')
        // Any edit invalidates all previous validation highlights: a stale
        // error on another field (or a server-side error tied to an earlier
        // draft) must not survive a change to the form.
        setFieldErrors(function (prev) { return Object.keys(prev).length ? {} : prev })
        setDraft(function (prev) { var next = Object.assign({}, prev); next[key] = value; return next })
      }

      function focusField(key) {
        if (key === 'speedLimit' || key === 'conflictPolicy' || key === 'preserveLastModified') setAdvancedOpen(true)
        window.setTimeout(function () {
          var el = document.getElementById(SETTING_FIELD_IDS[key] || '')
          if (!el) return
          var reduceMotion = false
          try { reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true } catch (e) { /* ignore */ }
          try { el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }) } catch (e) { /* ignore */ }
          try { el.focus({ preventScroll: true }) } catch (e) { /* ignore */ }
        }, 40)
      }

      function showFieldErrors(errors) {
        var keys = Object.keys(errors || {})
        setFieldErrors(errors || {})
        if (keys.length > 0) { setError('请修正标红字段后再保存'); focusField(keys[0]) }
      }

      function applyPreset(name) {
        var preset = STEWARD_PRESETS[name]
        if (!preset) return
        setError('')
        setNotice('')
        setFieldErrors({})
        setDraft(function (prev) { return Object.assign({}, prev, preset) })
      }

      function activePreset() {
        var names = ['balanced', 'fast', 'saver']
        for (var i = 0; i < names.length; i++) {
          var p = STEWARD_PRESETS[names[i]]
          if (String(draft.maxConcurrent) === p.maxConcurrent && String(draft.connections) === p.connections && String(draft.maxRetries) === p.maxRetries && String(draft.speedLimit || '0') === p.speedLimit) return names[i]
        }
        return ''
      }

      function save() {
        if (saving || loading) return
        var localErrors = validateSettingsDraft(draft)
        if (Object.keys(localErrors).length > 0) { showFieldErrors(localErrors); return }
        setSaving(true)
        setError('')
        setNotice('')
        setFieldErrors({})
        var patch = {
          defaultDir: String(draft.defaultDir || '').trim(),
          allowedRoots: String(draft.allowedRoots || '').split(/\r?\n/).map(function (line) { return line.trim() }).filter(Boolean),
          maxConcurrent: Number(draft.maxConcurrent),
          connections: Number(draft.connections),
          autoSpeedUp: draft.autoSpeedUp !== false,
          maxRetries: Number(draft.maxRetries),
          requestTimeoutMs: Number(draft.requestTimeoutMs),
          speedLimit: String(draft.speedLimit || '0').trim(),
          hfMirror: String(draft.hfMirror || '').trim(),
          githubMirrors: String(draft.githubMirrors || '').trim(),
          githubAutoSelect: draft.githubAutoSelect !== false,
          disableGhd: draft.disableGhd === true,
          conflictPolicy: String(draft.conflictPolicy || 'keepBoth'),
          preserveLastModified: draft.preserveLastModified === true,
          verifySsl: draft.verifySsl === true,
        }
        // A greyed switch shown only because GHD is absent is not a user
        // opt-out; do not turn it into an explicit persisted preference.
        if (ghdInfo && ghdInfo.available === true && ghdInfo.installed === false) delete patch.disableGhd
        var saveAttempt = attemptRef.current
        requestSettings('POST', { patch: patch }, 'settings-save').then(function (body) {
          if (!mountedRef.current || attemptRef.current !== saveAttempt) return false
          setServiceStatus('online')
          setGhdInfo(body.ghd || { available: false, installed: null, enabled: null })
          setGuardInfo(extractGuard(body, body.tasks))
          if (body.plugin && typeof body.plugin.version === 'string') setPluginVersion(body.plugin.version)
          var next = body.settings || {}
          setSettings(next)
          setDraft(settingsDraft(next))
          flash('已保存，新任务将使用此配置')
          return true
        }).catch(function (err) {
          if (!mountedRef.current || attemptRef.current !== saveAttempt) return
          // A rejected setting (4xx/5xx) proves the plugin answered, so do not
          // leave the connection indicator stuck offline after such a reply.
          setServiceStatus(isTransportError(err) ? 'offline' : 'online')
          var message = describeError(err)
          var field = fieldForSettingsError(message)
          if (field) { showFieldErrors(Object.assign({}, fieldErrors, { [field]: message })) } else setError(message)
        }).then(function () { if (mountedRef.current && attemptRef.current === saveAttempt) setSaving(false) })
      }

      function defaultDraftFor(base) {
        base = base || settings || {}
        var ghdMissing = ghdInfo && ghdInfo.available === true && ghdInfo.installed === false
        return settingsDraft(Object.assign({}, STEWARD_DEFAULTS, { defaultDir: base.defaultDir || draft.defaultDir, allowedRoots: base.allowedRoots || [], disableGhd: ghdMissing ? false : STEWARD_DEFAULTS.disableGhd }))
      }

      function resetDefaults() {
        setError('')
        setFieldErrors({})
        setAdvancedOpen(false)
        setDraft(defaultDraftFor(settings))
        setNotice('')
      }

      function updateErrorFromBody(body) {
        var rawMessage = body && (body.error || body.message) ? String(body.error || body.message) : '检查更新失败，请稍后重试'
        if (body && body.errorAction) rawMessage += ' · ' + String(body.errorAction)
        var info = {
          status: 'error',
          error: rawMessage,
        }
        if (body && typeof body === 'object') {
          if (body.errorCode) info.errorCode = String(body.errorCode)
          if (body.errorAction) info.errorAction = String(body.errorAction)
          if (typeof body.retryable === 'boolean') info.retryable = body.retryable
          if (body.stage) info.stage = String(body.stage)
          if (typeof body.currentVersion === 'string') info.currentVersion = body.currentVersion
          if (typeof body.repositoryUrl === 'string') info.repositoryUrl = body.repositoryUrl
          if (body.install && typeof body.install === 'object') info.install = body.install
        }
        return info
      }

      function updateErrorFromException(err) {
        var info = { status: 'error', error: describeError(err) }
        if (err && typeof err === 'object') {
          if (err.code) info.errorCode = String(err.code)
          if (err.action) info.errorAction = String(err.action)
          if (typeof err.retryable === 'boolean') info.retryable = err.retryable
          if (err.stage) info.stage = String(err.stage)
          if (typeof err.httpStatus === 'number') info.httpStatus = err.httpStatus
          if (typeof err.currentVersion === 'string') info.currentVersion = err.currentVersion
          if (typeof err.repositoryUrl === 'string') info.repositoryUrl = err.repositoryUrl
          if (err.install && typeof err.install === 'object') info.install = err.install
        }
        return info
      }

      function runUpdateCheck() {
        if (updateBusyRef.current || checkingUpdate || installingVersion) return
        var seq = ++updateSeqRef.current
        updateBusyRef.current = true
        setCheckingUpdate(true)
        setUpdateInfo(null)
        requestJson(UPDATE_CHECK_URL, 'GET').then(function (body) {
          if (!mountedRef.current || seq !== updateSeqRef.current) return false
          // The local service answered, so it is reachable even when the
          // upstream update check itself failed.
          setServiceStatus('online')
          var status = body && typeof body.status === 'string' ? body.status : ''
          if (!body || body.ok === false || status === 'error' || status === 'failed') {
            setUpdateInfo(updateErrorFromBody(body))
            return true
          }
          if (status === 'update-available') {
            if (typeof body.latestVersion !== 'string' || body.latestVersion.trim() === '') {
              setUpdateInfo({ status: 'error', error: '检查更新失败：更新服务返回了无效的版本信息' })
              return true
            }
            setUpdateInfo(body)
            return true
          }
          if (status === 'up-to-date' || status === 'unpublished' || status === 'installed' || status === 'installing') {
            setUpdateInfo(body)
            return true
          }
          setUpdateInfo({ status: 'error', error: '检查更新失败：更新服务返回了无法识别的结果' })
          return true
        }).catch(function (err) {
          if (!mountedRef.current || seq !== updateSeqRef.current) return
          if (isTransportError(err)) setServiceStatus('offline')
          else setServiceStatus('online')
          setUpdateInfo(updateErrorFromException(err))
        }).then(function () {
          if (!mountedRef.current || seq !== updateSeqRef.current) return
          updateBusyRef.current = false
          setCheckingUpdate(false)
        })
      }

      function failUpdateInstall(message, target) {
        updateBusyRef.current = false
        if (!mountedRef.current) return
        setInstallingVersion('')
        setUpdateInfo({ status: 'error', error: message, latestVersion: target || null })
      }

      function finishUpdateInstall(target) {
        updateBusyRef.current = false
        if (!mountedRef.current) return
        if (installTimerRef.current) window.clearTimeout(installTimerRef.current)
        installTimerRef.current = null
        setInstallingVersion('')
        setPluginVersion(target)
        setUpdateInfo({ status: 'installed', latestVersion: target })
        flash('新版本 v' + target + ' 已安装，正在刷新界面…')
        installTimerRef.current = window.setTimeout(function () {
          installTimerRef.current = null
          if (!mountedRef.current) return
          window.location.reload()
        }, 1100)
      }

      function reloadUpdateInstallForVerification(target) {
        // “installed” here is the installer's report, not proof that the live
        // plugin switched versions. Reload and let the real runtime version
        // decide; finishUpdateInstall is only called after that version check.
        updateBusyRef.current = false
        if (!mountedRef.current) return
        if (installTimerRef.current) window.clearTimeout(installTimerRef.current)
        installTimerRef.current = null
        setInstallingVersion('')
        setUpdateInfo({ status: 'installing', latestVersion: target })
        flash('安装步骤已结束，正在刷新并核对实际版本…')
        installTimerRef.current = window.setTimeout(function () {
          installTimerRef.current = null
          if (!mountedRef.current) return
          window.location.reload()
        }, 1100)
      }

      function pollUpdateInstall(target, startedAt) {
        if (!mountedRef.current) return
        if (installTimerRef.current) window.clearTimeout(installTimerRef.current)
        installTimerRef.current = window.setTimeout(function () {
          installTimerRef.current = null
          if (!mountedRef.current) return
          var expired = Date.now() - startedAt >= 90000
          requestSettings('GET').then(function (body) {
            if (!mountedRef.current) return false
            if (body.plugin && body.plugin.version === target) { finishUpdateInstall(target); return true }
            return requestJson(UPDATE_STATUS_URL, 'GET', undefined, 'update-status').then(function (payload) {
              if (!mountedRef.current) return false
              var install = payload.install || {}
              if (install.status === 'installed') { reloadUpdateInstallForVerification(target); return true }
              if (install.status === 'failed') { failUpdateInstall('安装新版本失败：' + (install.error || '未知错误'), target); return true }
              if (expired) { failUpdateInstall('安装仍在进行，请稍候刷新页面查看版本。', target); return true }
              pollUpdateInstall(target, startedAt)
              return true
            })
          }).catch(function () {
            if (!mountedRef.current) return
            if (expired) { failUpdateInstall('安装请求已中断，请刷新页面确认当前版本。', target); return }
            pollUpdateInstall(target, startedAt)
          })
        }, 800)
      }

      function runUpdateInstall() {
        if (updateBusyRef.current || checkingUpdate || installingVersion || !updateInfo || updateInfo.status !== 'update-available' || !updateInfo.latestVersion) return
        var target = updateInfo.latestVersion
        updateBusyRef.current = true
        setInstallingVersion(target)
        setUpdateInfo({ status: 'installing', latestVersion: target, releaseUrl: updateInfo.releaseUrl })
        requestJson(UPDATE_INSTALL_URL, 'POST', { version: target }, 'update-install').then(function (result) {
          if (!mountedRef.current) return
          if (result.status === 'installed') { finishUpdateInstall(target); return }
          if (result.status === 'failed') { failUpdateInstall('安装新版本失败：' + (result.error || '未知错误'), target); return }
          pollUpdateInstall(target, Date.now())
        }).catch(function (err) {
          if (!mountedRef.current) { updateBusyRef.current = false; return }
          failUpdateInstall('安装新版本失败：' + describeError(err), target)
        })
      }

      function pickDefaultDirectory() {
        if (disabled || picking) return
        setPicking(true)
        setError('')
        setNotice('')
        chooseDirectory(pluginContext).then(function (folder) {
          if (!mountedRef.current) return false
          if (typeof folder === 'string' && folder.trim() !== '') {
            setDraft(function (prev) { return mergePickedDirectory(prev, folder) })
            setFieldErrors(function (prev) {
              if (!prev || (!prev.defaultDir && !prev.allowedRoots)) return prev
              var next = Object.assign({}, prev)
              delete next.defaultDir
              delete next.allowedRoots
              return next
            })
            flash('已选择默认下载目录并加入允许保存范围，点击保存后生效')
          }
          return true
        }).catch(function (err) {
          if (!mountedRef.current) return
          setError(describeError(err))
        }).then(function () { if (mountedRef.current) setPicking(false) })
      }

      function submitLinks() {
        if (submitting || saving || loading) return
        var urls = parseUrlLines(urlsText)
        setLinkError('')
        setLinkMsg('')
        if (urls.length === 0) { setLinkError('请先粘贴至少一条下载链接'); return }
        if (urls.length > 32) { setLinkError('一次最多提交 32 条链接'); return }
        setSubmitting(true)
      requestJson(TASKS_URL, 'POST', { urls: urls, clientRequestId: 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) }).then(function (body) {
          if (!mountedRef.current) return false
          setServiceStatus('online')
          var count = body.created || urls.length
          setUrlsText('')
          setLinkMsg('已提交 ' + count + ' 个下载任务，可在会话输入框上方的任务栏查看进度')
          return true
        }).catch(function (err) {
          if (!mountedRef.current) return
          if (isTransportError(err)) setServiceStatus('offline')
          else setServiceStatus('online')
          setLinkError(describeError(err))
        }).then(function () { if (mountedRef.current) setSubmitting(false) })
      }

      var disabled = saving || loading
      var dirty = !loading && settings !== null && !sameDraft(draft, settingsDraft(settings || {}))
      var resetAvailable = !loading && settings !== null && !sameDraft(draft, defaultDraftFor(settings))
      var footerClass = error ? 'is-error' : (notice ? (notice.indexOf('已保存') === 0 ? 'is-saved' : 'is-dirty') : (dirty ? 'is-dirty' : 'is-clean'))
      var footerText = error || notice || (dirty ? '有未保存的更改' : '当前没有未保存的更改')
      var urlCount = parseUrlLines(urlsText).length
      var preset = activePreset()
      var tabs = [
        { id: 'general', label: '常规', kind: 'general' },
        { id: 'network', label: '网络与镜像', kind: 'network' },
        { id: 'link', label: '联动与守卫', kind: 'link' },
      ]
      var tabIntro = {
        general: { title: '常规', sub: '保存位置、下载速度和运行方式，一页配置完成。' },
        network: { title: '网络与镜像', sub: '管理镜像线路、自动选线与 HTTPS 证书校验。' },
        link: { title: '联动与守卫', sub: '设置与 GHD 的协作方式，查看下载管家作为辅助守卫的能力等级与边界。' },
      }[tab] || { title: '常规', sub: '配置下载管家。' }

      var presetDefs = [
        { id: 'balanced', name: '均衡', desc: '适合大多数任务，稳且快', spec: '4 并发 · 8 连接 · 不限速' },
        { id: 'fast', name: '极速', desc: '大文件优先，尽量吃满带宽', spec: '6 并发 · 16 连接 · 不限速' },
        { id: 'saver', name: '省带宽', desc: '后台下载，不打扰会议和视频', spec: '2 并发 · 2 连接 · 2 MB/s' },
      ]

      function cardHead(id, title, hint) {
        return h('div', { className: 'steward-fd-card-head' },
          h('h2', { className: 'steward-fd-card-title', id: id }, title),
          hint ? h('span', { className: 'steward-fd-mini' }, hint) : null
        )
      }

      function pasteCard() {
        var pasteDisabled = submitting || saving || loading
        return h('section', { className: 'steward-fd-card steward-fd-quick', 'aria-labelledby': 'steward-card-quick' },
          cardHead('steward-card-quick', '手动下载', urlCount > 0 ? '已识别 ' + urlCount + ' 条链接' : '每行一条链接'),
          h('div', { className: 'steward-fd-quick-row' },
            h('textarea', {
              className: 'steward-fd-textarea', rows: 4, spellCheck: false, value: urlsText,
              disabled: pasteDisabled,
              placeholder: '粘贴下载链接，每行一条（GitHub / Hugging Face / ModelScope / 直链）',
              'aria-label': '手动粘贴下载链接', onChange: function (event) { setUrlsText(event.target.value) },
            }),
            h('div', { className: 'steward-fd-quick-foot' },
              h('button', { type: 'button', className: 'steward-fd-btn steward-fd-primary steward-fd-start', disabled: pasteDisabled, onClick: submitLinks },
                h(DownloadGlyph, { size: 18 }), submitting ? '提交中…' : '开始下载'
              ),
              h('div', { className: 'steward-fd-hint' }, '自动识别源站并使用镜像、连接与同名策略；提交后可在任务栏暂停、换源或打开文件。')
            )
          ),
          linkError ? h('div', { className: 'steward-fd-msg steward-fd-err', role: 'alert' }, linkError) : null,
          linkMsg ? h('div', { className: 'steward-fd-msg steward-fd-ok', role: 'status' }, linkMsg) : null
        )
      }

      function generalTab() {
        var advSummary = []
        var lim = String(draft.speedLimit == null ? '' : draft.speedLimit).trim()
        if (lim !== '' && lim !== '0') advSummary.push('限速 ' + lim)
        if ((draft.conflictPolicy || 'keepBoth') !== STEWARD_DEFAULTS.conflictPolicy) advSummary.push(draft.conflictPolicy === 'overwrite' ? '同名覆盖' : '同名跳过')
        if (draft.preserveLastModified === true) advSummary.push('保留修改时间')
        return h('div', null,
          pasteCard(),
          h('section', { className: 'steward-fd-card', 'aria-labelledby': 'steward-card-save' },
            cardHead('steward-card-save', '保存位置', '新任务默认使用以下目录'),
            h('div', { className: 'steward-fd-field-row' },
              h('label', { htmlFor: 'steward-setting-defaultDir' }, '默认下载目录', h('small', null, '必须是绝对路径')),
              h('div', { className: 'steward-fd-path-row' },
                h('input', { id: 'steward-setting-defaultDir', className: 'steward-fd-input', type: 'text', value: draft.defaultDir || '', disabled: disabled, placeholder: 'C:\\Users\\Administrator\\Downloads', 'aria-invalid': fieldErrors.defaultDir ? 'true' : undefined, 'aria-describedby': fieldErrors.defaultDir ? 'steward-error-defaultDir' : undefined, onChange: function (event) { setField('defaultDir', event.target.value) } }),
                h('button', { id: 'steward-setting-pick-defaultDir', type: 'button', className: 'steward-fd-btn steward-fd-path-pick', disabled: disabled || picking, 'aria-label': '选择默认下载文件夹', onClick: pickDefaultDirectory }, picking ? '选择中…' : '选择文件夹')
              )
            ),
            fieldErrors.defaultDir ? h('div', { className: 'steward-fd-field-msg', id: 'steward-error-defaultDir', role: 'alert' }, fieldErrors.defaultDir) : null,
            h('div', { className: 'steward-fd-field-row' },
              h('label', { htmlFor: 'steward-setting-allowedRoots' }, '允许保存的根目录', h('small', null, '每行一个路径')),
              h('div', null,
                h('textarea', { id: 'steward-setting-allowedRoots', className: 'steward-fd-input steward-fd-roots', rows: 1, value: draft.allowedRoots || '', disabled: disabled, placeholder: 'C:\\Users\\Administrator\\Downloads', spellCheck: false, 'aria-invalid': fieldErrors.allowedRoots ? 'true' : undefined, 'aria-describedby': fieldErrors.allowedRoots ? 'steward-error-allowedRoots' : undefined, onChange: function (event) { setField('allowedRoots', event.target.value) } }),
                fieldErrors.allowedRoots ? h('div', { className: 'steward-fd-field-msg', id: 'steward-error-allowedRoots', role: 'alert' }, fieldErrors.allowedRoots) : h('div', { className: 'steward-fd-hint', style: { marginTop: 4 } }, '留空时仅使用默认下载目录，超出范围会被拒绝。')
              )
            )
          ),
          h('section', { className: 'steward-fd-card', 'aria-labelledby': 'steward-card-speed' },
            cardHead('steward-card-speed', '下载性能', '只影响之后新建的任务'),
            h('div', { className: 'steward-fd-presets', role: 'group', 'aria-label': '速度预设' },
              presetDefs.map(function (item) {
                var on = preset === item.id
                return h('button', { key: item.id, type: 'button', disabled: disabled, className: 'steward-fd-preset' + (on ? ' is-active' : ''), 'aria-pressed': on ? 'true' : 'false', onClick: function () { applyPreset(item.id) } },
                  h('span', { className: 'steward-fd-check', 'aria-hidden': 'true' }, '✓'),
                  h('div', { className: 'steward-fd-preset-name' }, item.name),
                  h('div', { className: 'steward-fd-preset-desc' }, item.desc),
                  h('div', { className: 'steward-fd-preset-spec' }, item.spec)
                )
              })
            ),
            
            h('div', { className: 'steward-fd-grid4' },
              h(StewardStepper, { name: 'maxConcurrent', label: '同时下载任务', hint: '1–16', value: draft.maxConcurrent, min: 1, max: 16, step: 1, error: fieldErrors.maxConcurrent, disabled: disabled, onChange: function (v) { setField('maxConcurrent', v) } }),
              h(StewardStepper, { name: 'connections', label: '单任务连接数', hint: '1–64', value: draft.connections, min: 1, max: 64, step: 1, error: fieldErrors.connections, disabled: disabled, onChange: function (v) { setField('connections', v) } }),
              h(StewardStepper, { name: 'maxRetries', label: '失败重试次数', hint: '0–10', value: draft.maxRetries, min: 0, max: 10, step: 1, error: fieldErrors.maxRetries, disabled: disabled, onChange: function (v) { setField('maxRetries', v) } }),
              h(StewardStepper, { name: 'requestTimeoutMs', label: '请求超时（ms）', hint: '3000–300000', value: draft.requestTimeoutMs, min: 3000, max: 300000, step: 2000, error: fieldErrors.requestTimeoutMs, disabled: disabled, onChange: function (v) { setField('requestTimeoutMs', v) } })
            ),
            h('details', { className: 'steward-fd-advanced', open: advancedOpen, onToggle: function (event) { setAdvancedOpen(event.currentTarget.open) } },
              h('summary', null, h('span', null, '更多选项'), advSummary.length > 0 ? h('span', { className: 'steward-fd-adv-summary' }, advSummary.join(' · ')) : h('span', { className: 'steward-fd-adv-default' }, '限速、同名文件与修改时间')),
              h('div', { className: 'steward-fd-advanced-body' },
                h('div', { className: 'steward-fd-grid2' },
                  h('div', { className: 'steward-fd-field' },
                    h('label', { className: 'steward-fd-label', htmlFor: 'steward-setting-speedLimit' }, '新任务默认限速（0 = 不限速）'),
                    h('input', { id: 'steward-setting-speedLimit', className: 'steward-fd-input', type: 'text', value: draft.speedLimit || '', disabled: disabled, placeholder: '0 或 2MB/s', 'aria-invalid': fieldErrors.speedLimit ? 'true' : undefined, 'aria-describedby': fieldErrors.speedLimit ? 'steward-error-speedLimit' : undefined, onChange: function (event) { setField('speedLimit', event.target.value) } }),
                    fieldErrors.speedLimit ? h('div', { className: 'steward-fd-field-msg', id: 'steward-error-speedLimit', role: 'alert' }, fieldErrors.speedLimit) : h('div', { className: 'steward-fd-hint' }, '支持 2MB/s、512KB/s，或纯数字（字节/秒）')
                  ),
                  h('div', { className: 'steward-fd-field' },
                    h('label', { className: 'steward-fd-label', htmlFor: 'steward-setting-conflictPolicy' }, '同名文件处理'),
                    h('select', { id: 'steward-setting-conflictPolicy', className: 'steward-fd-input', value: draft.conflictPolicy || 'keepBoth', disabled: disabled, onChange: function (event) { setField('conflictPolicy', event.target.value) } },
                      h('option', { value: 'keepBoth' }, '保留两者（自动重命名）'),
                      h('option', { value: 'overwrite' }, '覆盖已有文件'),
                      h('option', { value: 'skip' }, '跳过已存在文件')
                    ),
                    h('div', { className: 'steward-fd-hint' }, '任务显式指定 conflict 时以任务参数为准')
                  )
                ),
                h('div', { className: 'steward-fd-advanced-divider' },
                  h(StewardSwitch, { id: 'steward-setting-preserveLastModified', label: '保留服务器修改时间', hint: '完成后用响应头 Last-Modified 设置本地文件修改时间（默认关闭）', checked: draft.preserveLastModified === true, disabled: disabled, onChange: function (v) { setField('preserveLastModified', v) } })
                )
              )
            )
          )
        )
      }

      function networkTab() {
        var hfValue = String(draft.hfMirror || '').trim()
        var hfMirrorMode = hfValue !== '' && hfValue.toLowerCase() !== 'off' ? 'mirror' : 'direct'
        return h('div', null,
          h('div', { className: 'steward-fd-card' },
            h('div', { className: 'steward-fd-card-head' },
              h('div', { className: 'steward-fd-card-title' }, 'GitHub Release 备用线路'),
              h('span', { className: 'steward-fd-badge' }, String(draft.githubMirrors || '').trim() ? (draft.githubAutoSelect !== false ? '自动选线' : '按序回退') : '官方直连')
            ),
            h('div', { className: 'steward-fd-field' },
              h('label', { className: 'steward-fd-label', htmlFor: 'steward-setting-githubMirrors' }, '镜像前缀（每行一个）', h('small', { className: 'steward-fd-label-note' }, '越靠前越优先')),
              h('textarea', { id: 'steward-setting-githubMirrors', className: 'steward-fd-input', rows: 5, spellCheck: false, value: draft.githubMirrors || '', disabled: disabled, placeholder: 'https://gh-proxy.org/', 'aria-invalid': fieldErrors.githubMirrors ? 'true' : undefined, 'aria-describedby': fieldErrors.githubMirrors ? 'steward-error-githubMirrors' : undefined, onChange: function (event) { setField('githubMirrors', event.target.value) }, style: { resize: 'vertical', minHeight: 96, fontFamily: 'ui-monospace,SFMono-Regular,Consolas,monospace', lineHeight: 1.5 } }),
              fieldErrors.githubMirrors ? h('div', { className: 'steward-fd-field-msg', id: 'steward-error-githubMirrors', role: 'alert' }, fieldErrors.githubMirrors) : null,
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 } },
                h('button', { type: 'button', className: 'steward-fd-btn steward-fd-btn-sm', disabled: disabled, onClick: function () { setField('githubMirrors', STEWARD_DEFAULTS.githubMirrors) } }, '恢复默认备用线路'),
                h('button', { type: 'button', className: 'steward-fd-btn steward-fd-btn-sm', disabled: disabled, onClick: function () { setField('githubMirrors', '') } }, '只用官方直连')
              )            )
          ),
          h('div', { className: 'steward-fd-card' },
            h('div', { className: 'steward-fd-card-head' },
              h('div', null,
                h('div', { className: 'steward-fd-card-title' }, 'HuggingFace 镜像'),
                h('div', { className: 'steward-fd-hint' }, '命中 HuggingFace owner/repo 路径时，改写为镜像站或直连官方')
              ),
              h('span', { className: 'steward-fd-badge' }, hfMirrorMode === 'mirror' ? '镜像启用' : '直连官方')
            ),
            h('div', { className: 'steward-fd-hf-field' },
              h('div', { className: 'steward-fd-segment-choice', role: 'group', 'aria-label': 'HuggingFace 下载线路模式' },
                h('button', { type: 'button', className: hfMirrorMode === 'mirror' ? 'is-active' : '', 'aria-pressed': hfMirrorMode === 'mirror' ? 'true' : 'false', disabled: disabled, onClick: function () { if (hfMirrorMode !== 'mirror') setField('hfMirror', 'https://hf-mirror.com') } }, '使用镜像'),
                h('button', { type: 'button', className: hfMirrorMode === 'direct' ? 'is-active' : '', 'aria-pressed': hfMirrorMode === 'direct' ? 'true' : 'false', disabled: disabled, onClick: function () { if (hfMirrorMode !== 'direct') setField('hfMirror', '') } }, '直连官方')
              ),
              hfMirrorMode === 'mirror' ? h('div', { className: 'steward-fd-field steward-fd-hf-address' },
                h('label', { className: 'steward-fd-label', htmlFor: 'steward-setting-hfMirror' }, '镜像地址'),
                h('input', { id: 'steward-setting-hfMirror', className: 'steward-fd-input', type: 'text', value: draft.hfMirror || '', disabled: disabled, placeholder: 'https://hf-mirror.com', 'aria-invalid': fieldErrors.hfMirror ? 'true' : undefined, 'aria-describedby': fieldErrors.hfMirror ? 'steward-error-hfMirror' : undefined, onChange: function (event) { setField('hfMirror', event.target.value) } }),
                fieldErrors.hfMirror ? h('div', { className: 'steward-fd-field-msg', id: 'steward-error-hfMirror', role: 'alert' }, fieldErrors.hfMirror) : null
              ) : null
            )
          ),
          h('div', { className: 'steward-fd-card' + (draft.verifySsl === false ? ' steward-fd-ssl-warning' : '') },
            h(StewardSwitch, { id: 'steward-setting-verifySsl', label: '校验 HTTPS 证书', hint: '默认开启。仅在自签证书或本地调试代理场景关闭；关闭会降低连接安全性。', describedBy: draft.verifySsl === false ? 'steward-setting-verifySsl-risk' : undefined, checked: draft.verifySsl !== false, disabled: disabled, onChange: function (v) { if (v === false) setSslConfirm(true); else setField('verifySsl', true) } }),
            draft.verifySsl === false ? h('div', { className: 'steward-fd-danger-note', role: 'alert', id: 'steward-setting-verifySsl-risk' }, h('strong', null, '风险警示：'), '已关闭 HTTPS 证书校验，连接可能被中间人劫持。建议仅在本机调试或可信代理下临时使用。') : null
          ),
        )
      }

      function linkTab() {
        var ghdMissing = ghdInfo && ghdInfo.available === true && ghdInfo.installed === false
        var ghdInstalled = ghdInfo && ghdInfo.available === true && ghdInfo.installed === true
        var ghdToggleDisabled = disabled || ghdMissing
        var ghdToggleHint = ghdMissing
          ? '未检测到 dsh-ghd-freedownload：此开关固定关闭并置灰，无需停用其他插件。安装 dsh-ghd-freedownload 并重载下载管家后，这里会默认开启。'
          : ghdInstalled
            ? '检测到已安装 dsh-ghd-freedownload（当前' + (ghdInfo.enabled ? '已启用' : '已停用') + '）：此开关默认开启，下载管家启动后会自动停用 GHD，避免两套下载器同时争抢 DSH 的下载请求。关闭后可与 GHD 共存（重启下载管家或刷新后生效）。'
            : '暂时无法读取插件列表，无法确认是否安装 dsh-ghd-freedownload；当前保留已有设置。加载完成后会按实际安装状态显示。'
        // Guard capabilities come from the running local service when it
        // reports them. Without that runtime report the list below is only
        // static documentation, never presented as enabled/takeover state.
        var runtimeCaps = guardInfo ? normalizeGuardCapabilities(guardInfo) : []
        var hasRuntimeGuard = Boolean(guardInfo && runtimeCaps.length > 0)
        var guardSource = hasRuntimeGuard ? 'runtime' : 'static'
        var caps = hasRuntimeGuard ? runtimeCaps : STATIC_GUARD_DOCS.map(function (item) {
          var level = guardLevelKey(item.level)
          return {
            key: item.id,
            title: item.title,
            description: item.description,
            level: level,
            levelLabel: GUARD_LEVEL_LABELS[level] || '未标注等级',
            available: null,
            reason: '',
          }
        })
        var reportedPositioning = guardInfo && typeof guardInfo.positioning === 'string' && guardInfo.positioning.trim()
          ? guardInfo.positioning.trim()
          : (guardInfo && typeof guardInfo.summary === 'string' && guardInfo.summary.trim() ? guardInfo.summary.trim() : '')
        var guardPositioning = reportedPositioning || '下载管家是会话内的辅助下载守卫，不是系统级下载控制器：尽量把可识别的下载请求转交到任务队列，但不保证接管所有下载。本机回环（localhost / 127.0.0.1 / ::1）上的只读请求保持原生、不接管；未加载守卫的原生程序与绕过方式不在保证范围内。'
        return h('div', null,
          h('div', { className: 'steward-fd-card' },
            h(StewardSwitch, { id: 'steward-setting-disableGhd', label: '启动时自动停用 GHD 下载插件', hint: ghdToggleHint, checked: ghdMissing ? false : draft.disableGhd !== false, disabled: ghdToggleDisabled, onChange: function (v) { setField('disableGhd', v) } })
          ),
          h('div', { className: 'steward-fd-card steward-fd-guard-card', 'data-guard-source': guardSource },
            h('div', { className: 'steward-fd-guard-head' },
              h('div', { className: 'steward-fd-card-title' }, '辅助守卫能力'),
              h('span', { className: 'steward-fd-guard-source' }, hasRuntimeGuard ? '运行时上报' : '静态文档说明（非实时）')
            ),
            h('div', { className: 'steward-fd-guard-positioning' }, guardPositioning),
            h('div', { className: 'steward-fd-guard-boundary' }, '边界说明：下载管家是会话内的辅助下载守卫，不承诺接管全部下载；本机回环（localhost / 127.0.0.1 / ::1）上的只读请求保持原生、不接管。'),
            !hasRuntimeGuard ? h('div', { className: 'steward-fd-guard-note', role: 'note' }, '本地服务暂未上报运行时守卫状态：以下内容仅为静态文档说明，不代表当前已启用或已接管，实际生效情况以运行时上报为准。') : null,
            h('div', { className: 'steward-fd-cap-list' },
              caps.map(function (cap) {
                var levelKey = cap.level || 'unknown'
                var availableKey = cap.available === true ? 'true' : (cap.available === false ? 'false' : 'unknown')
                return h('div', { key: cap.key, className: 'steward-fd-cap', 'data-guard-level': levelKey, 'data-guard-available': availableKey },
                  h('div', { className: 'steward-fd-cap-main' },
                    h('div', { className: 'steward-fd-cap-name' }, cap.title),
                    h('div', { className: 'steward-fd-hint' }, cap.description),
                    cap.reason ? h('div', { className: 'steward-fd-guard-reason' }, '原因：' + cap.reason) : null,
                    hasRuntimeGuard ? h('div', { className: 'steward-fd-guard-avail' }, '当前状态：' + (cap.available === true ? '已生效' : (cap.available === false ? '未生效' : '未提供'))) : null
                  ),
                  h('span', { className: 'steward-fd-badge steward-fd-guard-level', 'data-level': levelKey }, (hasRuntimeGuard ? '' : '文档说明 · ') + cap.levelLabel)
                )
              })
            )
          ),

        )
      }

      var body = null
      if (loading && settings === null) body = h('div', { className: 'steward-fd-empty' }, '正在读取设置…')
      else if (error && settings === null) body = h('div', { className: 'steward-fd-empty' }, h('div', { role: 'alert', style: { color: 'var(--steward-page-red)', marginBottom: 10 } }, error), h('button', { type: 'button', className: 'steward-fd-btn', onClick: load }, '重试'))
      else body = tab === 'network' ? networkTab() : (tab === 'link' ? linkTab() : generalTab())

      var updateCurrent = Boolean(updateInfo && updateInfo.status === 'up-to-date')
      var updateMessage = null
      if (updateInfo) {
        if (updateInfo.status === 'update-available' && updateInfo.latestVersion) {
          updateMessage = h('div', { className: 'steward-fd-update-msg is-update', role: 'status', 'data-update-state': 'update-available' }, '发现新版本 v' + updateInfo.latestVersion)
        } else if (updateInfo.status === 'installing') {
          updateMessage = h('div', { className: 'steward-fd-update-msg is-update', role: 'status', 'data-update-state': 'installing' }, '正在下载并安装 v' + (installingVersion || updateInfo.latestVersion || '') + '，请稍候…')
        } else if (updateInfo.status === 'installed') {
          updateMessage = h('div', { className: 'steward-fd-update-msg is-ok', role: 'status', 'data-update-state': 'installed' }, '新版本 v' + updateInfo.latestVersion + ' 安装完成，正在刷新界面…')
        } else if (updateInfo.status === 'unpublished') {
          updateMessage = h('div', { className: 'steward-fd-update-msg', title: updateInfo.message || '', role: 'status', 'data-update-state': 'unpublished' }, '暂未发现已发布版本')
        } else if (updateInfo.status === 'error') {
          updateMessage = h('div', { className: 'steward-fd-update-error', 'data-update-state': 'error', 'data-update-error-code': updateInfo.errorCode || undefined },
            h('div', { className: 'steward-fd-update-msg is-error', role: 'alert' }, updateInfo.error || '检查更新失败，请稍后重试'),
            h('button', { type: 'button', className: 'steward-fd-update-retry', 'data-action': 'update-retry', disabled: checkingUpdate || Boolean(installingVersion), title: updateInfo.reason || updateInfo.errorAction || undefined, onClick: runUpdateCheck }, '重试检查')
          )
        }
      }
      var updateAvailable = Boolean(updateInfo && updateInfo.status === 'update-available' && updateInfo.latestVersion)
      var updateInstalled = Boolean(updateInfo && updateInfo.status === 'installed')
      var installingNow = Boolean(installingVersion) || Boolean(updateInfo && updateInfo.status === 'installing')
      var updateButtonLabel = updateInstalled
        ? '已安装'
        : (installingNow ? '正在安装 v' + (installingVersion || updateInfo.latestVersion || '') + '…'
          : (checkingUpdate ? '检查更新中…' : (updateAvailable ? '安装新版本' : (updateCurrent ? '已是最新版本' : '检测更新'))))

      var onlineLabel = serviceStatus === 'online' ? '本地服务在线' : (serviceStatus === 'offline' ? '本地服务不可用' : '正在检测本地服务…')
      var pageNode = h('div', { ref: pageRef, className: 'steward-fd-page ' + (darkTheme ? 'steward-page-dark' : 'steward-page-light'), 'data-steward-settings-page': '1' },
        h('style', null, settingsCss),
        h('div', { className: 'steward-fd-shell' },
          h('aside', { className: 'steward-fd-nav' },
            h('div', { className: 'steward-fd-brand' },
              h('div', { className: 'steward-fd-logo' }, h('img', { className: 'steward-fd-logo-art', src: STEWARD_BRAND_ICON, alt: '', 'aria-hidden': 'true', draggable: false })),
              h('div', null, h('div', { className: 'steward-fd-brand-title' }, '下载管家'), h('div', { className: 'steward-fd-brand-sub' }, 'dsh-dl-steward'))
            ),
            h('div', { className: 'steward-fd-navlabel' }, '设置'),
            h('div', { className: 'steward-fd-tabs' },
              tabs.map(function (item) {
                return h('button', { key: item.id, type: 'button', className: 'steward-fd-tab' + (tab === item.id ? ' is-active' : ''), 'aria-current': tab === item.id ? 'page' : undefined, onClick: function () { setTab(item.id) } },
                  h(StewardNavIcon, { kind: item.kind }), item.label)
              })
            ),
            h('div', { className: 'steward-fd-strategy-group', role: 'group', 'aria-label': '下载策略快捷开关' },
              h('div', { className: 'steward-fd-side-card-title' }, '下载策略'),
              h('div', { className: 'steward-fd-side-card' }, h(StewardSwitch, {
                label: '自动提速',
                leading: h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M13 2.5L4.8 13.4h5.8l-.8 8.1 8.4-11.1h-5.9l.7-7.9z' })),
                id: 'steward-setting-autoSpeedUp',
                tooltip: '自动提速仅在未设置任务限速时启用；限速任务不会自动增加连接。', checked: draft.autoSpeedUp !== false, disabled: disabled, onChange: function (v) { setField('autoSpeedUp', v) }
              })),
              h('div', { className: 'steward-fd-side-card' }, h(StewardSwitch, {
                label: '自动选线', ariaLabel: 'GitHub 自动选线',
                leading: h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' }, h('path', { d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12' })),
                id: 'steward-setting-githubAutoSelect',
                tooltip: '仅对 GitHub Release 地址选择最快的备用线路；不影响其他下载的自动选线。', checked: draft.githubAutoSelect !== false, disabled: disabled, onChange: function (v) { setField('githubAutoSelect', v) }
              }))
            ),
            h('div', { className: 'steward-fd-nav-spacer', style: { flex: 1, minHeight: 8 } }),
            h('div', { className: 'steward-fd-nav-foot', role: 'group', 'aria-label': '版本与更新' },
              h('div', { className: 'steward-fd-nav-foot-row' },
                h('span', { className: 'steward-fd-version', title: '当前版本' }, 'v' + (pluginVersion || '0.1.1')),
                h('div', { className: 'steward-fd-nav-links' },
                  h('a', { className: 'steward-fd-star', href: REPOSITORY_URL, target: '_blank', rel: 'noopener noreferrer', 'aria-label': '在 GitHub 给 dsh-dl-steward 加星标', title: '在 GitHub 上给 dsh-dl-steward 加星标' },
                    h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3.2z' })),
                    h('span', { className: 'steward-fd-star-label' }, '加星标')
                  ),
                  h('a', { className: 'steward-fd-github', href: REPOSITORY_URL, target: '_blank', rel: 'noopener noreferrer', 'aria-label': '在 GitHub 打开 dsh-dl-steward', title: '在 GitHub 打开 dsh-dl-steward' },
                    h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' }, h('path', { d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12' }))
                  )
                )
              ),
              h('button', { type: 'button', className: 'steward-fd-update-btn' + (updateAvailable ? ' is-install' : '') + (updateCurrent ? ' is-current' : ''), disabled: checkingUpdate || installingNow || updateInstalled || updateCurrent, title: updateCurrent ? '当前已是最新版本，无需更新' : undefined, onClick: updateAvailable ? runUpdateInstall : runUpdateCheck }, updateButtonLabel),
              updateMessage
            )
          ),
          h('main', { className: 'steward-fd-main' },
            h('div', { className: 'steward-fd-top' },
              h('h1', { className: 'steward-fd-title' }, tabIntro.title),
              h('div', { className: 'steward-fd-chip', 'data-status': serviceStatus, role: 'status', 'aria-live': 'polite' }, h('span', { className: 'steward-fd-dot', 'aria-hidden': 'true' }), onlineLabel)
            ),
            h('div', { className: 'steward-fd-content', ref: contentRef }, body),
            h('div', { className: 'steward-fd-footer' },
              h('div', { className: 'steward-fd-footer-msg ' + footerClass, 'data-save-state': footerClass.replace('is-', ''), role: error ? 'alert' : (notice ? 'status' : undefined), 'aria-live': 'polite' },
                footerClass !== 'is-clean' ? h('span', { className: 'steward-fd-save-dot', 'aria-hidden': 'true' }) : null,
                h('span', { className: 'steward-fd-footer-text' }, footerText)
              ),
              h('div', { className: 'steward-fd-footer-actions' },
                h('button', { type: 'button', className: 'steward-fd-btn', disabled: disabled || !resetAvailable, onClick: resetDefaults }, '恢复默认'),
                h('button', { type: 'button', className: 'steward-fd-btn steward-fd-primary', disabled: disabled || !dirty, onClick: save }, saving ? '保存中…' : '保存设置')
              )
            )
          )
        )
      )
      // The confirmation dialog is a sibling of the page node so the page can
      // be marked inert/aria-hidden while the alertdialog keeps focus.
      return h(React.Fragment, null, pageNode, portalToBody(sslConfirm ? h(StewardConfirm, {
          model: { kind: 'ssl', tone: 'danger', title: '关闭 HTTPS 证书校验？', description: '关闭后会降低连接安全性，可能被中间人劫持流量。确定要关闭吗？', safeLabel: '保持开启', actionLabel: '关闭校验' },
          themeClass: darkTheme ? 'steward-fd-dark' : 'steward-fd-light',
          get returnFocus() { return typeof document !== 'undefined' ? document.getElementById('steward-setting-verifySsl') : null },
          onCancel: function () { setSslConfirm(false) },
          onConfirm: function () { setSslConfirm(false); setField('verifySsl', false) },
        }) : null))
    }

    function mount(ctx, slotName, registration, component) {
      ctx.effect(function () {
        var dispose = ctx.slots.inject(slotName, function () { return ctx.slots.register(registration, component) })
        return function () { if (typeof dispose === 'function') dispose() }
      })
    }

    var plugin = {
      name: 'dsh-dl-steward',
      inject: ['slots'],
      apply: function (ctx) {
        pluginContext = ctx
        mount(ctx, 'conversation.input.dock', {
          name: 'conversation.input.dock',
          id: 'dl-steward-bar',
          order: 38,
          inject: function (sessionId) {
            return {
              sessionId: sessionId,
              onAskAi: function (payload) { return notifyAi(ctx, sessionId, payload) },
            }
          },
        }, TaskBar)
        mount(ctx, 'main', {
          name: 'main',
          key: STEWARD_PANEL_ID,
        }, SettingsPage)
        mount(ctx, 'sidebar.panellist', {
          name: 'sidebar.panellist',
          id: STEWARD_PANEL_ID,
          order: 15,
          label: function () { return '下载管家' },
        }, DownloadGlyph)
      },
    }
    plugin.__testing = {
      buildSwitchPayload: buildSwitchPayload,
      buildSwitchSourceRequest: buildSwitchSourceRequest,
      appendDraft: appendDraft,
      notifyAi: notifyAi,
      parseUrlLines: parseUrlLines,
      settingsDraft: settingsDraft,
      chooseDirectory: chooseDirectory,
      mergePickedDirectory: mergePickedDirectory,
      sortTasksForDisplay: sortTasksForDisplay,
      cancelConfirmModel: cancelConfirmModel,
      cleanupConfirmModel: cleanupConfirmModel,
      quarantineClearConfirmModel: quarantineClearConfirmModel,
  quarantineDeleteConfirmModel: quarantineDeleteConfirmModel,
      cleanupTasksOf: cleanupTasksOf,
      taskCleanupTasksOf: taskCleanupTasksOf,
      StewardConfirm: StewardConfirm,
      StewardCleanupDialog: StewardCleanupDialog,
      headlineTasks: headlineTasks,
      taskTransferMetrics: taskTransferMetrics,
      overallDownloadPercent: overallDownloadPercent,
      buildTaskDiagnostics: buildTaskDiagnostics,
      filterTasks: filterTasks,
      validateSettingsDraft: validateSettingsDraft,
      fieldForSettingsError: fieldForSettingsError,
      sameDraft: sameDraft,
      TaskRow: TaskRow,
      buildHeadlineRail: buildHeadlineRail,
      useTaskFeed: useTaskFeed,
      TaskBarView: TaskBarView,
      TaskBar: TaskBar,
      SettingsPage: SettingsPage,
      StewardSwitch: StewardSwitch,
      settingsCss: settingsCss,
      confirmCss: confirmCss,
      extractGuard: extractGuard,
      normalizeGuardCapabilities: normalizeGuardCapabilities,
      STATIC_GUARD_DOCS: STATIC_GUARD_DOCS,
      GUARD_LEVEL_LABELS: GUARD_LEVEL_LABELS,
    }
    return plugin
  },
})
