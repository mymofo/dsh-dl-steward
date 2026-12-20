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
const { TaskRow, buildHeadlineRail, headlineTasks } = plugin.__testing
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
  assert.deepEqual(labels, ['换源', '取消', '打开', '文件夹', '复制链接', '复制文件名', '移除记录'])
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
  const clearAt = headSource.indexOf("className: 'steward-fd-clear'")
  const chevronAt = headSource.indexOf("className: 'steward-fd-chevron'")
  assert.ok(orbAt >= 0 && orbAt < railAt && railAt < statsAt && statsAt < clearAt && clearAt < chevronAt)
  assert.match(source, /\[data-mode="running"\] \.steward-fd-orb\{animation:steward-orb-blink/)
  assert.doesNotMatch(source, /\[data-mode="(?:paused|complete|failed)"\] \.steward-fd-orb\{[^}]*animation:/)
  assert.doesNotMatch(source, /@keyframes steward-orb-blink\{[^}]*(?:width|height|margin|padding|top|left|right|bottom|stroke-dashoffset|filter|box-shadow)/)
})
