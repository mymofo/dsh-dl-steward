import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'

const state = { moreOpen: false }
let definition
globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
await import('../client.js')

// 最小 React 替身：记录 useState 的更新，createElement 保留可直接检查的树。
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== '') }
  },
  useState(initial) {
    return [state.moreOpen, (next) => { state.moreOpen = typeof next === 'function' ? next(state.moreOpen) : next }]
  },
  useEffect() {},
  useCallback(fn) { return fn },
  useRef(value) { return { current: value } },
  useMemo(fn) { return fn() },
}
const plugin = definition.factory((name) => name === 'react' ? fakeReact : {})
const { TaskRow, buildHeadlineRail, headlineTasks, taskCleanupTasksOf } = plugin.__testing
const source = await fsp.readFile(new URL('../client.js', import.meta.url), 'utf8')

function walk(node, output = []) {
  if (!node || typeof node !== 'object') return output
  output.push(node)
  for (const child of node.children || []) walk(child, output)
  return output
}

function hasClass(node, name) {
  return typeof (node.props || {}).className === 'string' && node.props.className.split(/\s+/).includes(name)
}

function text(node) {
  if (typeof node === 'string') return node
  return (node.children || []).map(text).join('')
}

const completedTask = {
  id: 'task-1',
  status: 'completed',
  fileName: 'github-accelerator-portable-v1.3.1.zip',
  filePath: 'D:\\Downloads\\github-accelerator-portable-v1.3.1.zip',
  folder: 'D:\\Downloads',
  url: 'https://example.test/github-accelerator-portable-v1.3.1.zip',
  received: 33130000,
  size: 33130000,
}

function taskProps(overrides = {}) {
  return {
    task: completedTask,
    busy: '',
    onAction() {},
    onOpen() {},
    onCopy() {},
    onAskAi() {},
    ...overrides,
  }
}

test('回收站恢复回原下载位置的文件在任务列表显示已使用，不再显示已清理', () => {
  state.moreOpen = false
  const restoredTask = {
    ...completedTask,
    fileExists: true,
    usageState: 'used',
    cleanedAt: '2027-01-01T00:00:00.000Z',
    cleanedBy: 'cleanup-used',
    cleanedResult: 'recycle',
  }
  const nodes = walk(TaskRow(taskProps({ task: restoredTask })))
  const badge = nodes.find((node) => hasClass(node, 'steward-fd-used-badge'))
  assert.ok(badge)
  assert.equal(text(badge), '已使用')
  assert.equal(badge.props['data-usage'], 'used')
  assert.match(badge.props.title, /已从回收站恢复到原下载位置/)
  assert.equal(taskCleanupTasksOf([restoredTask]).length, 0, '已恢复到磁盘的文件不进入上方任务清理候选')

  const cleanedGone = { ...completedTask, fileExists: false, usageState: 'used', cleanedAt: '2027-01-01T00:00:00.000Z', cleanedBy: 'cleanup-used', cleanedResult: 'recycle' }
  const goneNodes = walk(TaskRow(taskProps({ task: cleanedGone })))
  const goneBadge = goneNodes.find((node) => hasClass(node, 'steward-fd-used-badge'))
  assert.equal(text(goneBadge), '已清理')
  assert.equal(goneBadge.props['data-usage'], 'cleaned')
  assert.equal(taskCleanupTasksOf([cleanedGone]).length, 1, '文件确实不在磁盘的已清理任务仍可由任务清理移除')
})

test('点击任务行任意位置即可展开和收起详情；按钮阻止冒泡，移除记录紧跟复制文件名', () => {
  state.moreOpen = false
  const calls = { action: [], copy: [], open: [] }
  const props = taskProps({
    onAction: (...args) => calls.action.push(args),
    onCopy: (...args) => calls.copy.push(args),
    onOpen: (...args) => calls.open.push(args),
  })

  let tree = TaskRow(props)
  let nodes = walk(tree)
  let row = nodes.find((node) => hasClass(node, 'steward-fd-row'))
  assert.ok(row)
  assert.equal(row.props.role, 'row')
  assert.equal(row.props['aria-expanded'], 'false')
  assert.equal(typeof row.props.onClick, 'function')
  assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-more')), false)

  // 「更多」按钮仍可用：它阻止冒泡并自行切换，所以只切换一次。
  let event = { stopped: false, stopPropagation() { this.stopped = true } }
  let more = nodes.find((node) => hasClass(node, 'steward-fd-act-more'))
  assert.equal(text(more), '更多')
  more.props.onClick(event)
  assert.equal(event.stopped, true)
  assert.equal(state.moreOpen, true)

  tree = TaskRow(props)
  nodes = walk(tree)
  row = nodes.find((node) => hasClass(node, 'steward-fd-row'))
  assert.equal(row.props['aria-expanded'], 'true')
  const panel = nodes.find((node) => hasClass(node, 'steward-fd-more'))
  assert.ok(panel)
  assert.equal(panel.props.id, 'steward-fd-more-task-1')
  more = nodes.find((node) => hasClass(node, 'steward-fd-act-more'))
  assert.equal(text(more), '收起')
  assert.equal(more.props['aria-expanded'], 'true')

  // 已完成任务的展开区：移除记录在复制文件名之后，中间不再被弹性空白隔开。
  const labels = walk(panel).filter((node) => node.type === 'button').map(text)
  assert.deepEqual(labels, ['换源', '取消', '打开', '文件夹', '标记已使用', '复制链接', '复制文件名', '移除记录'])
  assert.equal(labels.indexOf('移除记录'), labels.indexOf('复制文件名') + 1)
  // 移除记录是带红色细边框的危险操作，不再用透明边框；仍紧邻复制文件名，不靠 margin-left:auto 推远。
  assert.match(source, /\.steward-fd-pill \.steward-fd-more \.steward-fd-act-p-remove\{border-color:var\(--steward-red-border\);background:transparent\}/)
  assert.doesNotMatch(source, /\.steward-fd-more \.steward-fd-act-p-remove\{[^}]*border-color:transparent/)
  assert.doesNotMatch(source, /\.steward-fd-act-p-remove\{[^}]*margin-left:auto/)

  // 展开区里的危险操作同样不触发整行折叠。
  const remove = nodes.find((node) => hasClass(node, 'steward-fd-act-p-remove'))
  event = { stopped: false, stopPropagation() { this.stopped = true } }
  remove.props.onClick(event)
  assert.equal(event.stopped, true)
  assert.deepEqual(calls.action, [['remove', 'task-1']])
  assert.equal(state.moreOpen, true)

  // 直接点击行（例如点文件名或状态）切换为收起；再次点击重新展开。
  row.props.onClick()
  assert.equal(state.moreOpen, false)
  tree = TaskRow(props)
  nodes = walk(tree)
  row = nodes.find((node) => hasClass(node, 'steward-fd-row'))
  assert.equal(row.props['aria-expanded'], 'false')
  assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-more')), false)
  assert.match(source, /\.steward-fd-pill \.steward-fd-row\{[^}]*cursor:pointer\}/)
  row.props.onClick()
  assert.equal(state.moreOpen, true)
})

test('0.5.4: 线路健康、换线通知与完整性详情不在任务界面渲染，且不改变操作按钮顺序', () => {
  state.moreOpen = true
  const now = Date.now()
  const task = {
    ...completedTask,
    status: 'completed',
    verified: false,
    integrityState: 'size_only',
    sizeVerified: true,
    mutableAsset: true,
    parkedLaneCount: 1,
    bestParkedReceived: 180,
    bestParkedRouteHost: 'gh-proxy.org',
    sourceHealth: {
      'gh-proxy.org': { successes: 31, failures: 2, openUntil: now + 20000, lastError: 'STREAM_STALL' },
      'gh-proxy.com': { successes: 1, failures: 0, openUntil: 0 },
    },
    nextRetryAt: now + 3200,
    diagnostics: {
      routeHost: 'gh-proxy.org', nextRetryAt: now + 3200,
      crossSourceRestart: { fromHost: 'gh-proxy.org', toHost: 'gh-proxy.com', fromPct: 90, preservedBytes: 180, highProgress: true },
    },
  }
  const tree = TaskRow(taskProps({ task }))
  const nodes = walk(tree)
  assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-route-info')), false, '线路与完整性详情只在 DSH 查询时提供，不在任务界面渲染')
  const visible = text(tree)
  assert.doesNotMatch(visible, /已自动换线|原线路进度|冷却至|待重试：约|源健康|仅校验大小|未校验完整性|latest 可变资产/)
  const row = nodes.find((node) => hasClass(node, 'steward-fd-row'))
  assert.doesNotMatch(String(row.props.title || ''), /已自动换线|冷却至|源健康|仅校验大小|latest 可变资产/)
  const panel = nodes.find((node) => hasClass(node, 'steward-fd-more'))
  const labels = walk(panel).filter((node) => node.type === 'button').map(text)
  assert.deepEqual(labels, ['换源', '取消', '打开', '文件夹', '标记已使用', '复制链接', '复制文件名', '移除记录'])
  state.moreOpen = false
})

test('没有进行中或待处理任务时不渲染顶部空进度轨；有任务分段时才渲染', () => {
  const finished = [
    { ...completedTask, id: 'done-1', status: 'completed' },
    { ...completedTask, id: 'done-2', status: 'cancelled' },
    { ...completedTask, id: 'done-3', status: 'skipped' },
  ]
  assert.deepEqual(headlineTasks(finished), [])
  assert.deepEqual(headlineTasks([]), [])
  assert.equal(buildHeadlineRail([], '共 3 条记录', ''), null)
  assert.equal(buildHeadlineRail(headlineTasks(finished), '共 3 条记录', ''), null)

  for (const status of ['downloading', 'paused', 'failed']) {
    const pending = [{ ...completedTask, id: 'pending-' + status, status, received: 16565000, size: 33130000 }]
    const headline = headlineTasks(pending)
    assert.equal(headline.length, 1)
    const tree = buildHeadlineRail(headline, '共 1 条记录', '文件 ' + status + ' 50%')
    assert.ok(tree)
    assert.equal(hasClass(tree, 'steward-fd-rail-wrap'), true)
    const nodes = walk(tree)
    const rail = nodes.find((node) => hasClass(node, 'steward-fd-rail'))
    assert.ok(rail)
    assert.equal(rail.props['data-empty'], undefined)
    const segment = nodes.find((node) => hasClass(node, 'steward-fd-seg'))
    assert.ok(segment)
    assert.equal(segment.props['data-status'], status)
    assert.equal(segment.props.role, 'progressbar')
    assert.equal(segment.props['aria-valuenow'], '50')
    assert.equal(segment.children[0].props.style.width, '50%')
  }
})

test('状态计数与操作按钮始终贴右，下载中的圆环闪烁只用轻量合成属性且空闲不渲染', () => {
  // stats 是圆环/进度轨之后第一块常驻控件；auto 右边距把 stats 连同后面的清理、折叠按钮一起贴右，
  // 没有 rail 时仍成立；有 rail 时它的 flex:1 已占满中间空间，按钮位置与运行前一致。
  assert.match(source, /\.steward-fd-pill \.steward-fd-stats\{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;margin-left:auto\}/)
  const headSource = source.slice(source.indexOf("className: 'steward-fd-head steward-fd-telemetry'"), source.indexOf("expanded\n          ? h('div', { className: 'steward-fd-body'"))
  const orbAt = headSource.indexOf("className: 'steward-fd-orb'")
  const railAt = headSource.indexOf('buildHeadlineRail(headline')
  const statsAt = headSource.indexOf("className: 'steward-fd-stats'")
  const clearAt = headSource.indexOf("className: 'steward-fd-cleanup-used'")
  const chevronAt = headSource.indexOf("className: 'steward-fd-chevron'")
  assert.ok(orbAt >= 0 && orbAt < railAt && railAt < statsAt && statsAt < clearAt && clearAt < chevronAt)
  assert.match(source, /\[data-mode="running"\] \.steward-fd-orb\{animation:steward-orb-blink/)
  assert.doesNotMatch(source, /\[data-mode="(?:paused|complete|failed)"\] \.steward-fd-orb\{[^}]*animation:/)
  assert.doesNotMatch(source, /@keyframes steward-orb-blink\{[^}]*(?:width|height|margin|padding|top|left|right|bottom|stroke-dashoffset|filter|box-shadow)/)
})

test('已完成任务的打开和文件夹按钮跟随文件存在状态，丢失时灰置且不触发操作', () => {
  state.moreOpen = true
  const calls = []
  const stop = () => ({ stopPropagation() {} })
  const props = (overrides = {}) => taskProps({
    ...overrides,
    onOpen: (...args) => calls.push(args),
  })
  const buttons = (tree) => {
    const nodes = walk(tree)
    return {
      open: nodes.find((node) => hasClass(node, 'steward-fd-act-p-open')),
      folder: nodes.find((node) => hasClass(node, 'steward-fd-act-p-folder')),
    }
  }

  // 文件仍在：两个按钮正常工作，文件夹按钮定位到成品文件。
  let pair = buttons(TaskRow(props({ task: { ...completedTask, fileExists: true } })))
  assert.equal(text(pair.open), '打开')
  assert.equal(text(pair.folder), '文件夹')
  assert.notEqual(pair.open.props.disabled, true)
  assert.notEqual(pair.folder.props.disabled, true)
  assert.equal(pair.open.props.title, undefined)
  assert.equal(pair.folder.props.title, undefined)
  pair.open.props.onClick(stop())
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls.map(([task, what]) => [task.id, what]), [['task-1', 'file'], ['task-1', 'reveal']])

  // 文件已删除或移动：仍保留按钮位置以浅灰显示，但原生 disabled 且处理器有防御。
  calls.length = 0
  const missing = { ...completedTask, fileExists: false }
  pair = buttons(TaskRow(props({ task: missing })))
  assert.equal(text(pair.open), '打开')
  assert.equal(text(pair.folder), '文件夹')
  assert.equal(pair.open.props.disabled, true)
  assert.equal(pair.folder.props.disabled, true)
  assert.match(pair.open.props.title, /文件.*(?:删除|移动).*无法打开/)
  assert.match(pair.folder.props.title, /文件.*(?:删除|移动).*无法打开.*文件夹/)
  pair.open.props.onClick(stop())
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls, [], '即使程序直接调用点击处理器也不能打开已丢失的文件或目录')
  assert.equal(state.moreOpen, true, '禁用按钮不应折叠或收起详情')
  assert.match(source, /\.steward-fd-btn:disabled\{[^}]*cursor:not-allowed/)

  // 与旧服务端兼容：没有 fileExists 字段时不错误地灰置。
  const legacy = { ...completedTask }
  delete legacy.fileExists
  pair = buttons(TaskRow(props({ task: legacy })))
  assert.notEqual(pair.open.props.disabled, true)
  assert.notEqual(pair.folder.props.disabled, true)
  pair.open.props.onClick(stop())
  assert.deepEqual(calls.map(([task, what]) => [task.id, what]), [['task-1', 'file']])

  // 下载中但还没有任何落盘分片：文件夹按钮可见，但灰置且处理器有防御。
  calls.length = 0
  const active = { ...completedTask, status: 'downloading', fileExists: false }
  pair = buttons(TaskRow(props({ task: active })))
  assert.equal(pair.open, undefined)
  assert.equal(pair.folder.props.disabled, true)
  assert.match(pair.folder.props.title, /下载尚未完成.*没有.*临时文件.*无法打开所在文件夹/)
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls, [], '没有任何部分文件时不能为用户打开空目录')

  // 连接超时失败且从未收到字节：文件夹按钮灰置，提示没有留下可查看的文件。
  const failed = { ...completedTask, status: 'failed', filePath: '', fileExists: false, received: 0, size: 0 }
  pair = buttons(TaskRow(props({ task: failed })))
  assert.equal(pair.open, undefined)
  assert.equal(text(pair.folder), '文件夹')
  assert.equal(pair.folder.props.disabled, true)
  assert.match(pair.folder.props.title, /下载失败.*没有找到.*(?:残留|可查看).*文件.*无法打开所在文件夹/)
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls, [], '零下载的失败任务不能打开没有文件的下载目录')
  const failedButGone = { ...failed, received: 2048, size: 8192 }
  pair = buttons(TaskRow(props({ task: failedButGone })))
  assert.equal(pair.folder.props.disabled, true, '进度数字不能代替磁盘检查：分片已清理则灰置')
  assert.match(pair.folder.props.title, /下载失败.*没有找到.*(?:残留|可查看).*文件.*无法打开所在文件夹/)

  // 下载中已经有部分文件：仅「文件夹」可用，用于查看或清理，不能打开半成品。
  calls.length = 0
  const partialActive = { ...completedTask, status: 'downloading', partialExists: true, received: 2048, size: 8192 }
  pair = buttons(TaskRow(props({ task: partialActive })))
  assert.equal(pair.open, undefined)
  assert.equal(text(pair.folder), '文件夹')
  assert.notEqual(pair.folder.props.disabled, true)
  assert.match(pair.folder.props.title, /部分文件.*磁盘.*查看.*清理.*不能直接打开/)
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls.map(([task, what]) => [task.id, what]), [['task-1', 'folder']])

  // 下载了一部分后失败且分片还在：保留「文件夹」供查找、清理；「打开」不提供。
  calls.length = 0
  const partialFailed = { ...completedTask, status: 'failed', filePath: '', partialExists: true, received: 4096, size: 8192 }
  pair = buttons(TaskRow(props({ task: partialFailed })))
  assert.equal(pair.open, undefined, '失败的部分文件不是可打开的成品')
  assert.equal(text(pair.folder), '文件夹')
  assert.notEqual(pair.folder.props.disabled, true)
  assert.match(pair.folder.props.title, /下载失败.*部分文件.*磁盘.*查看.*清理/)
  pair.folder.props.onClick(stop())
  assert.deepEqual(calls.map(([task, what]) => [task.id, what]), [['task-1', 'folder']])
})

test('未展开任务行用进度条颜色与灰度区分本机是否还有文件，状态与磁盘事实互不替代', () => {
  state.moreOpen = false
  const rowParts = (task) => {
    const row = walk(TaskRow(taskProps({ task }))).find((node) => hasClass(node, 'steward-fd-row'))
    const nodes = walk(row)
    return {
      row,
      fill: nodes.find((node) => hasClass(node, 'steward-fd-file-fill')),
      pct: nodes.find((node) => hasClass(node, 'steward-fd-pct')),
    }
  }

  // 完成品还在：保留完成状态的绿色进度与正常可读的百分比。
  let view = rowParts({ ...completedTask, fileExists: true, partialExists: false })
  assert.equal(view.fill.props['data-status'], 'completed')
  assert.equal(view.fill.props['data-storage'], 'present')
  assert.equal(view.fill.props.style.width, '100%')
  assert.equal(view.row.props['data-storage'], 'present')
  assert.match(view.row.props.title, /文件仍在本地硬盘/)
  assert.match(view.fill.props['aria-label'], /文件仍在本地硬盘/)

  // 完成记录还在，但成品已离开本机：保留整条进度几何，仅降为中性灰，不改成失败状态。
  view = rowParts({ ...completedTask, fileExists: false, partialExists: false })
  assert.equal(view.fill.props['data-status'], 'completed')
  assert.equal(view.fill.props['data-storage'], 'missing')
  assert.equal(view.fill.props.style.width, '100%')
  assert.equal(view.pct.children[0], '100%')
  assert.equal(view.row.props['data-storage'], 'missing')
  assert.match(view.row.props.title, /文件已不在本地硬盘/)
  assert.match(view.fill.props['aria-label'], /文件已不在本地硬盘/)
  assert.doesNotMatch(view.fill.props['aria-label'], /保存在本地|仍在本地/)

  // 失败但分片仍在：保持失败状态的红色和真实进度；分片消失后同一进度改为中性灰。
  const failedWithBytes = { ...completedTask, status: 'failed', fileExists: false, partialExists: true, received: 16565000, size: 33130000 }
  view = rowParts(failedWithBytes)
  assert.equal(view.fill.props['data-status'], 'failed')
  assert.equal(view.fill.props['data-storage'], 'partial')
  assert.equal(view.fill.props.style.width, '50%')
  assert.match(view.row.props.title, /本地硬盘保留部分文件/)
  assert.match(view.fill.props['aria-label'], /本地硬盘保留部分文件/)
  view = rowParts({ ...failedWithBytes, partialExists: false })
  assert.equal(view.fill.props['data-status'], 'failed', '磁盘状态不篡改任务状态')
  assert.equal(view.fill.props['data-storage'], 'missing')
  assert.equal(view.fill.props.style.width, '50%', '记录的历史进度仍可见，但必须用灰色表明字节已不在本机')
  assert.match(view.row.props.title, /本地硬盘没有保留已下载文件/)
  assert.match(view.fill.props['aria-label'], /本地硬盘没有保留已下载文件/)

  // 0 B 失败没有可染色的进度，仍通过 title/aria 表达本地无文件；进行中的真实部分文件保持状态色。
  view = rowParts({ ...completedTask, status: 'failed', filePath: '', fileExists: false, partialExists: false, received: 0, size: 0 })
  assert.equal(view.fill.props['data-storage'], 'missing')
  assert.equal(view.fill.props.style.width, '0%')
  assert.match(view.row.props.title, /本地硬盘没有保留已下载文件/)
  for (const status of ['downloading', 'paused', 'waiting_network', 'cancelled']) {
    view = rowParts({ ...completedTask, status, fileExists: false, partialExists: true, received: 4096, size: 8192 })
    assert.equal(view.fill.props['data-storage'], 'partial', `${status} 有本地分片时应保留状态色`)
    view = rowParts({ ...completedTask, status, fileExists: false, partialExists: false, received: 4096, size: 8192 })
    assert.equal(view.fill.props['data-storage'], 'missing', `${status} 无本地文件时必须退为灰色表达`)
  }

  // 旧服务端不提供字段时保持原有状态色，不凭空断言文件已丢失。
  view = rowParts({ ...completedTask })
  assert.equal(view.fill.props['data-storage'], 'unknown')
  assert.equal(view.row.props['data-storage'], 'unknown')
  assert.doesNotMatch(view.row.props.title, /本地硬盘/)
  view = rowParts({ ...completedTask, status: 'downloading', fileExists: false })
  assert.equal(view.fill.props['data-storage'], 'unknown')
  assert.doesNotMatch(view.row.props.title, /本地硬盘/)

  // 两套主题都只用中性灰覆盖缺失文件；更高优先级的中性规则必须同时压掉旧状态色和分片色边。
  assert.match(source, /--steward-fill-missing:rgba\(148,163,184,\.17\)/)
  assert.match(source, /--steward-fill-missing:rgba\(100,116,139,\.14\)/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-row \.steward-fd-file-fill\[data-storage="missing"\]\{[^}]*background:var\(--steward-fill-missing\)[^}]*box-shadow:none/)
})

test('已完成文件在更多面板提供标记/取消已使用入口，供顶部一键清理筛选候选', () => {
  state.moreOpen = true
  const calls = []
  const stop = () => ({ stopPropagation() {} })
  const props = (task) => taskProps({ task, onAction: (...args) => calls.push(args) })
  let tree = TaskRow(props({ ...completedTask, fileExists: true, usageState: '' }))
  let nodes = walk(tree)
  const mark = nodes.find((node) => hasClass(node, 'steward-fd-act-p-mark-used'))
  assert.ok(mark, '未标记的已完成文件显示标记入口')
  assert.equal(text(mark), '标记已使用')
  mark.props.onClick(stop())
  assert.deepEqual(calls, [['mark-used', 'task-1']])

  calls.length = 0
  tree = TaskRow(props({ ...completedTask, fileExists: true, usageState: 'used' }))
  nodes = walk(tree)
  const unmark = nodes.find((node) => hasClass(node, 'steward-fd-act-p-unmark-used'))
  assert.ok(unmark, '已标记文件显示取消标记入口')
  assert.equal(text(unmark), '取消标记')
  unmark.props.onClick(stop())
  assert.deepEqual(calls, [['unmark-used', 'task-1']])

  tree = TaskRow(props({ ...completedTask, fileExists: false, usageState: '' }))
  nodes = walk(tree)
  assert.equal(nodes.find((node) => hasClass(node, 'steward-fd-act-p-mark-used')), undefined, '文件已丢失时不再提供标记入口')
})
