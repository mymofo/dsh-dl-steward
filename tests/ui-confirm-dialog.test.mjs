import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const testSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8')

let definition
globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
await import('../client.js')

const render = { effects: [], refs: [], states: [], hookIndex: 0 }
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== '') }
  },
  useEffect(effect) { render.effects.push(effect) },
  useRef(value) { const ref = { current: value }; render.refs.push(ref); return ref },
  useState(initial) {
    const index = render.hookIndex++
    if (!(index in render.states)) render.states[index] = typeof initial === 'function' ? initial() : initial
    return [render.states[index], (next) => { render.states[index] = typeof next === 'function' ? next(render.states[index]) : next }]
  },
}
const plugin = definition.factory((name) => name === 'react' ? fakeReact : {})
const { StewardConfirm, StewardCleanupDialog, cancelConfirmModel, cleanupConfirmModel, quarantineDeleteConfirmModel } = plugin.__testing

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
  if (typeof node === 'number') return String(node)
  return (node.children || []).map(text).join('')
}

function draw(model, themeClass, handlers) {
  render.effects = []
  render.refs = []
  render.states = []
  render.hookIndex = 0
  return StewardConfirm({ model, themeClass, onCancel: handlers.onCancel, onConfirm: handlers.onConfirm })
}

function drawCleanup(model, themeClass, handlers) {
  render.effects = []
  render.refs = []
  render.states = []
  render.hookIndex = 0
  return StewardCleanupDialog({ model, themeClass, onCancel: handlers.onCancel, onConfirm: handlers.onConfirm })
}

test('取消与统一清理各自只有一个紧凑模型：清理卡合并任务清理与文件清理', () => {
  assert.equal(cancelConfirmModel(null), null)
  assert.equal(cancelConfirmModel(undefined), null)
  assert.equal(cancelConfirmModel('task-1'), null)
  const cancel = cancelConfirmModel({ id: 'task-1', fileName: 'very-long-file-name.safetensors' })
  assert.deepEqual(cancel, {
    kind: 'cancel', tone: 'danger', title: '取消这次下载？',
    description: '将停止下载并删除已下载的临时文件，删除后无法恢复。',
    safeLabel: '继续下载', actionLabel: '取消下载',
  })
  assert.equal(cleanupConfirmModel([]), null)
  const cleanup = cleanupConfirmModel([
    { id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' },
    { id: 'b', fileName: 'b.tgz', cleanupSize: 512, usageState: 'transferred' },
  ], {
    taskCandidates: [
      { id: 't1', fileName: 'old.bin', size: 2048 },
      { id: 't2', fileName: 'gone.bin', size: 0 },
    ],
    recycleCount: 3,
  })
  assert.equal(cleanup.kind, 'cleanup-used')
  assert.equal(cleanup.tone, 'danger')
  assert.equal(cleanup.icon, 'trash')
  assert.equal(cleanup.title, '清理')
  assert.equal(cleanup.description, '')
  assert.equal(cleanup.candidates.length, 2)
  assert.deepEqual(cleanup.taskCandidates, [
    { id: 't1', fileName: 'old.bin', size: 2048 },
    { id: 't2', fileName: 'gone.bin', size: 0 },
  ])
  assert.equal(cleanup.recycleCount, 3)
  assert.equal(cleanup.safeLabel, '取消')
  assert.equal(cleanup.actionLabel, '清理')
  assert.equal('statValue' in cleanup, false)
  assert.equal('note' in cleanup, false)
  const tasksOnly = cleanupConfirmModel([], { taskCandidates: [{ id: 't1', fileName: 'old.bin', size: 1 }] })
  assert.ok(tasksOnly)
  assert.equal(tasksOnly.candidates.length, 0)
  assert.equal(tasksOnly.taskCandidates.length, 1)
  const recycleOnly = cleanupConfirmModel([], { recycleCount: 1 })
  assert.ok(recycleOnly)
  assert.equal(recycleOnly.title, '清理')
  for (const model of [cancel, cleanup, tasksOnly, recycleOnly]) {
    assert.equal('steps' in model, false, '不再生成多步内容')
    assert.equal('step' in model || 'total' in model, false)
  }
})

test('取消弹窗是单步危险态：红色确认按钮只点一次就发出确认，不经过第二步', () => {
  const calls = { cancel: 0, confirm: 0 }
  const handlers = { onCancel() { calls.cancel += 1 }, onConfirm() { calls.confirm += 1 } }
  const tree = draw(cancelConfirmModel({ fileName: 'model.safetensors' }), 'steward-fd-dark', handlers)
  const nodes = walk(tree)
  const backdrop = nodes.find((node) => hasClass(node, 'steward-fd-confirm-backdrop'))
  assert.ok(backdrop)
  assert.equal(hasClass(backdrop, 'steward-fd-confirm'), true)
  assert.equal(hasClass(backdrop, 'steward-fd-dark'), true)
  assert.equal(hasClass(backdrop, 'steward-fd-light'), false)
  const dialog = nodes.find((node) => hasClass(node, 'steward-fd-confirm-card'))
  assert.equal(dialog.props.role, 'alertdialog')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], 'steward-fd-confirm-title')
  assert.equal(dialog.props['aria-describedby'], 'steward-fd-confirm-desc')
  assert.equal(dialog.props['data-tone'], 'danger')
  assert.equal(dialog.props['data-kind'], 'cancel')
  assert.equal('data-step' in dialog.props, false)
  const glyph = nodes.find((node) => hasClass(node, 'steward-fd-confirm-glyph'))
  assert.equal(glyph.props['aria-hidden'], 'true')
  assert.equal(glyph.children[0].type.name, 'AlertTriangleIcon')
  const title = nodes.find((node) => node.props.id === 'steward-fd-confirm-title')
  const desc = nodes.find((node) => node.props.id === 'steward-fd-confirm-desc')
  assert.equal(title.type, 'h2')
  assert.equal(text(title), '取消这次下载？')
  assert.equal(desc.type, 'p')
  assert.equal(text(desc), '将停止下载并删除已下载的临时文件，删除后无法恢复。')
  assert.doesNotMatch(text(dialog), /model\.safetensors|第\s*[12]\s*步|[12]\s*\/\s*2|再次确认|继续取消/)
  for (const legacy of ['pips', 'steps', 'stepnum', 'detail', 'metric', 'note', 'hint', 'eyebrow']) {
    assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-confirm-' + legacy)), false, '已删除的旧元素不能复活：' + legacy)
  }

  const buttons = nodes.filter((node) => node.type === 'button')
  assert.deepEqual(buttons.map(text), ['继续下载', '取消下载'])
  assert.ok(buttons.every((button) => button.props.type === 'button'))
  assert.equal(hasClass(buttons[0], 'is-primary') || hasClass(buttons[0], 'is-danger'), false)
  assert.equal(hasClass(buttons[1], 'is-danger'), true)
  assert.equal(hasClass(buttons[1], 'is-primary'), false)
  buttons[0].props.onClick()
  assert.deepEqual(calls, { cancel: 1, confirm: 0 }, '点安全按钮只关闭弹窗')
  buttons[1].props.onClick()
  assert.deepEqual(calls, { cancel: 1, confirm: 1 }, '危险按钮单击一次即发出确认，没有中间步骤')
})

test('统一清理弹窗：垃圾桶图标、任务清理与文件清理分区、宽度按图1、无隔离区和重复说明', () => {
  const source = testSource
  assert.match(source, /\.steward-fd-cleanup-card\{[^}]*width:min\(400px,100%\)[^}]*max-height:calc\(100vh - 32px\);max-height:calc\(100dvh - 32px\);max-height:100%[^}]*overflow:auto/)
  assert.match(source, /\.steward-fd-cleanup-card\{[^}]*box-shadow:0 20px 55px rgba\(15,23,42,\.26\)/)
  assert.match(source, /\.steward-fd-cleanup-backdrop\{overflow:auto;background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none\}/, '清理弹窗不显示灰色遮罩层')
  assert.doesNotMatch(source, /\.steward-fd-confirm-backdrop\.steward-fd-cleanup-backdrop\{/, '不保留重复的复合遮罩选择器')
  assert.match(source, /portalToBody\(confirmDialog/, '弹窗通过 ReactDOM portal 挂到页面顶层，避免被任务栏容器裁切')
  assert.match(source, /var gap = 4/, '弹窗底部与任务栏顶部保持 4px 间距')
  assert.match(source, /Math\.round\(window\.innerWidth - rect\.right\)/, '弹窗右边与任务栏右边对齐')
  assert.match(source, /Math\.round\(window\.innerHeight - rect\.top \+ gap\)/, '弹窗底部锚定在任务栏上方')
  assert.match(source, /anchorRef: pillRef/, '任务栏元素作为弹窗定位锚点')
  assert.match(source, /position: 'fixed', right: anchorPos\.right \+ 'px', bottom: anchorPos\.bottom \+ 'px'/, '按任务栏位置固定到右下侧')
  assert.match(source, /\.steward-fd-cleanup-list\{[^}]*max-height:min\(156px,30dvh\)[^}]*overflow-y:auto/)
  assert.match(source, /\.steward-fd-cleanup-card\[data-view="cleanup"\]\{[^}]*height:min\(352px,calc\(100dvh - 32px\)\)[^}]*overflow:hidden/, '清理卡固定高度')
  assert.match(source, /\.steward-fd-cleanup-section\[data-section="files"\] \.steward-fd-cleanup-list\{[^}]*flex:1 1 auto;min-height:0;max-height:none;[^}]*overflow-y:auto/, '文件列表在固定高度内滚动')
  assert.match(source, /\.steward-fd-cleanup-head\{display:flex;align-items:center;gap:8px/)
  const model = cleanupConfirmModel([
    { id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' },
  ], { taskCandidates: [{ id: 't1', fileName: 'old.bin', size: 2048 }] })
  for (const themeClass of ['steward-fd-light', 'steward-fd-dark']) {
    const calls = { cancel: 0, confirm: null }
    const tree = drawCleanup(model, themeClass, { onCancel() { calls.cancel += 1 }, onConfirm(result) { calls.confirm = result } })
    const nodes = walk(tree)
    const backdrop = nodes.find((node) => hasClass(node, 'steward-fd-confirm-backdrop'))
    assert.equal(hasClass(backdrop, themeClass), true)
    const dialog = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-card'))
    assert.equal(dialog.props['data-tone'], 'danger')
    assert.equal(dialog.props['data-kind'], 'cleanup-used')
    assert.equal(dialog.props['data-view'], 'cleanup')
    assert.equal('data-step' in dialog.props, false)
    const glyph = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-glyph'))
    assert.equal(glyph.children[0].type.name, 'TrashIcon')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-title')), '清理')
    const sections = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-section'))
    assert.deepEqual(sections.map((node) => node.props['data-section']), ['tasks', 'files'])
    const taskButton = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-task-btn'))
    assert.ok(taskButton, '任务清理改为按钮替代标题')
    assert.equal(text(taskButton), '任务清理（1 条）')
    assert.equal(text(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-task-hint'))), '只清已完成且不在磁盘的任务')
    assert.equal(text(sections[0]), '任务清理（1 条）只清已完成且不在磁盘的任务')
    assert.match(text(sections[1]), /^文件删除删除下载目录中的已使用 \/ 已转移文件，移入系统回收站/)
    const filesFoot = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-files-foot'))
    assert.ok(filesFoot, '勾选总数移到文件列表下方')
    const selectAll = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selectall'))
    assert.ok(selectAll, '文件列表下方提供全选按钮')
    assert.equal(text(selectAll), '全选')
    assert.equal(selectAll.props['data-all'], 'true')
    assert.equal(selectAll.props['aria-pressed'], 'true')
    const removeRecordsToggle = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-removerecords'))
    assert.ok(removeRecordsToggle, '全选右侧提供清理记录勾选框')
    assert.equal(text(removeRecordsToggle), '清理记录')
    assert.equal(removeRecordsToggle.props.role, 'checkbox')
    assert.equal(removeRecordsToggle.props['aria-checked'], 'false')
    assert.match(removeRecordsToggle.props.title, /勾选后，该文件的任务记录也一并删除；不勾选则由上方任务清理按钮执行/)
    const footTools = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-foot-tools'))
    assert.deepEqual(footTools.children.map(text), ['全选', '清理记录'], '清理记录勾选框位于全选右侧')
    assert.equal(text(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selected'))), '已选 1 项 · 1.0 KB')
    assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-cleanup-options')), false, '旧静态说明行已移除')
    assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-cleanup-dest')), false, '冗余的移入系统回收站静态提示已移除')
    assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-radio')), false, '旧伪单选圆点已移除')
    assert.doesNotMatch(text(dialog), /隔离区|同时清除对应任务记录|清任务记录|清理已使用文件/)
    assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-cleanup-note')), false, '清理视图不再重复底部说明框')
    const buttons = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-btn'))
    assert.deepEqual(buttons.map(text), ['取消', '删除（1 项）'], '底部主按钮改为删除')
    assert.equal(hasClass(buttons[0], 'is-safe'), true)
    assert.equal(hasClass(buttons[1], 'is-danger'), true)
    buttons[0].props.onClick()
    assert.equal(calls.cancel, 1)
    taskButton.props.onClick()
    assert.deepEqual(calls.confirm, { mode: 'tasks', ids: ['t1'] }, '任务清理只提交任务 ID')
    buttons[1].props.onClick()
    assert.deepEqual(calls.confirm, { mode: 'files', ids: ['a'], removeRecords: false }, '未勾选清理记录时只删除文件，不动任务记录')
  }
})

test('文件清理列表默认全选、可取消勾选，未选中时禁用并显示请选择文件', () => {
  const model = cleanupConfirmModel([
    { id: 'a', fileName: '视频素材.mp4', cleanupSize: 128 * 1024 * 1024, usageState: 'used', usedBy: 'manual' },
    { id: 'b', fileName: 'dsh-plugin.tgz', cleanupSize: 750 * 1024, usageState: 'used', usedBy: 'open' },
  ])
  for (const themeClass of ['steward-fd-light', 'steward-fd-dark']) {
    render.effects = []
    render.refs = []
    render.states = []
    render.hookIndex = 0
    const calls = { confirm: null }
    const props = { model, themeClass, onCancel() {}, onConfirm(result) { calls.confirm = result } }
    let nodes = walk(StewardCleanupDialog(props))
    let rows = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-row'))
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.props.role === 'checkbox' && row.props['aria-checked'] === 'true'))
    let buttons = nodes.filter((node) => node.type === 'button')
    let confirm = buttons.find((node) => hasClass(node, 'is-ok'))
    assert.equal(hasClass(confirm, 'is-danger'), true)
    assert.equal(text(confirm), '删除（2 项）')
    confirm.props.onClick()
    assert.deepEqual(calls.confirm, { mode: 'files', ids: ['a', 'b'], removeRecords: false })
    // 全选按钮默认处于全选态，点击一次取消全部勾选；再点一次恢复全选。
    let selectAll = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selectall'))
    assert.equal(selectAll.props['data-all'], 'true')
    selectAll.props.onClick()
    render.effects = []
    render.refs = []
    render.hookIndex = 0
    nodes = walk(StewardCleanupDialog(props))
    rows = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-row'))
    assert.ok(rows.every((row) => row.props['aria-checked'] === 'false'), '全选按钮可取消全部文件')
    selectAll = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selectall'))
    assert.equal(selectAll.props['data-all'], 'false')
    assert.equal(text(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selected'))), '已选 0 项 · 0 B')
    buttons = nodes.filter((node) => node.type === 'button')
    confirm = buttons.find((node) => hasClass(node, 'is-ok'))
    assert.equal(confirm.props.disabled, true)
    assert.equal(text(confirm), '请选择文件')
    selectAll.props.onClick()
    render.effects = []
    render.refs = []
    render.hookIndex = 0
    nodes = walk(StewardCleanupDialog(props))
    rows = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-row'))
    assert.ok(rows.every((row) => row.props['aria-checked'] === 'true'), '全选按钮可一次勾选全部文件')
    assert.match(text(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selected'))), /^已选 2 项/)
    // 勾选“清理记录”后，删除文件时同时移除对应任务记录。
    let removeRecordsToggle = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-removerecords'))
    removeRecordsToggle.props.onClick()
    render.effects = []
    render.refs = []
    render.hookIndex = 0
    nodes = walk(StewardCleanupDialog(props))
    removeRecordsToggle = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-removerecords'))
    assert.equal(removeRecordsToggle.props['aria-checked'], 'true')
    buttons = nodes.filter((node) => node.type === 'button')
    confirm = buttons.find((node) => hasClass(node, 'is-ok'))
    confirm.props.onClick()
    assert.deepEqual(calls.confirm, { mode: 'files', ids: ['a', 'b'], removeRecords: true }, '勾选清理记录后，删除成功会一并删除任务记录')
    // 取消全选后按钮禁用；只保留 b 再确认只提交 b。
    rows[0].props.onClick({ stopPropagation() {} })
    render.effects = []
    render.refs = []
    render.hookIndex = 0
    nodes = walk(StewardCleanupDialog(props))
    rows = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-row'))
    rows[1].props.onClick({ stopPropagation() {} })
    render.effects = []
    render.refs = []
    render.hookIndex = 0
    nodes = walk(StewardCleanupDialog(props))
    buttons = nodes.filter((node) => node.type === 'button')
    confirm = buttons.find((node) => hasClass(node, 'is-ok'))
    assert.equal(confirm.props.disabled, true)
    assert.equal(text(confirm), '请选择文件')
    const taskButton = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-task-btn'))
    assert.ok(taskButton, '无任务候选时任务清理按钮仍显示但禁用')
    assert.equal(taskButton.props.disabled, true)
    assert.equal(text(taskButton), '任务清理')
    assert.match(text(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-selected'))), /^已选 0 项/)
  }
})

test('弹窗支持 Esc 取消、遮罩取消、初始聚焦安全按钮、Tab 首尾循环并恢复原焦点', () => {
  const calls = { cancel: 0, confirm: 0 }
  const handlers = { onCancel() { calls.cancel += 1 }, onConfirm() { calls.confirm += 1 } }
  const previousFocus = { focusCalls: 0, focus() { this.focusCalls += 1; globalThis.document.activeElement = previousFocus } }
  const safeButton = { name: 'safe', focus() { globalThis.document.activeElement = safeButton }, offsetParent: {} }
  const confirmButton = { name: 'confirm', focus() { globalThis.document.activeElement = confirmButton }, offsetParent: {} }
  const card = { querySelectorAll() { return [safeButton, confirmButton] }, contains(node) { return node === safeButton || node === confirmButton } }
  globalThis.document = { activeElement: previousFocus }
  const tree = draw(cancelConfirmModel({ fileName: 'a.bin' }), 'steward-fd-dark', handlers)
  const nodes = walk(tree)
  const cardNode = nodes.find((node) => hasClass(node, 'steward-fd-confirm-card'))
  const backdrop = nodes.find((node) => hasClass(node, 'steward-fd-confirm-backdrop'))
  assert.equal(render.refs.length, 3)
  render.refs[0].current = card
  render.refs[1].current = safeButton
  const cleanups = render.effects.map((effect) => effect())
  assert.equal(cleanups.length, 2)
  assert.equal(globalThis.document.activeElement, safeButton, '打开后先聚焦安全按钮，不默认聚焦危险操作')

  let prevented = 0
  let stopped = 0
  const escape = { key: 'Escape', preventDefault() { prevented += 1 }, stopPropagation() { stopped += 1 } }
  cardNode.props.onKeyDown(escape)
  assert.deepEqual(calls, { cancel: 1, confirm: 0 })
  assert.equal(prevented, 1)
  assert.equal(stopped, 1)

  globalThis.document.activeElement = confirmButton
  let tabPrevented = 0
  cardNode.props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault() { tabPrevented += 1 } })
  assert.equal(tabPrevented, 1)
  assert.equal(globalThis.document.activeElement, safeButton, 'Tab 在最后一个按钮上应回到第一个')
  cardNode.props.onKeyDown({ key: 'Tab', shiftKey: true, preventDefault() {} })
  assert.equal(globalThis.document.activeElement, confirmButton, 'Shift+Tab 在第一个按钮上应回到最后一个')
  cardNode.props.onKeyDown({ key: 'a' })
  assert.deepEqual(calls, { cancel: 1, confirm: 0 })

  let backdropPrevented = 0
  backdrop.props.onMouseDown({ target: cardNode, currentTarget: backdrop, preventDefault() { backdropPrevented += 1 } })
  assert.equal(calls.cancel, 1, '点在卡片内部不应关闭')
  assert.equal(backdropPrevented, 0)
  backdrop.props.onMouseDown({ target: backdrop, currentTarget: backdrop, preventDefault() { backdropPrevented += 1 } })
  assert.equal(calls.cancel, 2, '点遮罩空白关闭等同取消，不发送确认请求')
  assert.equal(backdropPrevented, 1)
  assert.equal(calls.confirm, 0)

  assert.equal(typeof cleanups[0], 'function')
  assert.equal(cleanups[0](), undefined)
  assert.equal(previousFocus.focusCalls, 1, '关闭后恢复触发弹窗前的焦点')
  assert.equal(globalThis.document.activeElement, previousFocus, '关闭后焦点回到触发弹窗前的元素')
})

test('清理弹窗提供回收站页签：只展示管家清理文件并可恢复、单删与一键清理', () => {
  const model = cleanupConfirmModel([
    { id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' },
  ])
  let restored = 0
  let purged = 0
  let deleted = 0
  let confirmed = 0
  const recycleBin = [{ id: 'rb-1', fileName: 'old.bin', size: 2048, deletedAt: '2027-01-01T00:00:00.000Z', originalPath: 'D:/downloads/old.bin', recoverable: true, source: 'steward' }]
  const props = {
    model, themeClass: 'steward-fd-dark', recycleBin,
    onCancel() {}, onConfirm() { confirmed += 1 },
    onRecycleRestore(id) { restored += 1; assert.equal(id, 'rb-1') },
    onRecycleDelete(id) { deleted += 1; assert.equal(id, 'rb-1') },
    onRecyclePurge() { purged += 1 },
  }
  render.effects = []
  render.refs = []
  render.states = []
  render.hookIndex = 0
  let tree = StewardCleanupDialog(props)
  let nodes = walk(tree)
  const tabs = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-tab'))
  assert.equal(tabs.length, 2)
  assert.equal(text(tabs[0]), '清理')
  assert.equal(text(tabs[1]), '回收站 (1)')
  tabs[1].props.onClick()

  render.effects = []
  render.refs = []
  render.hookIndex = 0
  tree = StewardCleanupDialog(props)
  nodes = walk(tree)
  assert.match(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-title')), /回收站/)
  const restore = nodes.find((node) => hasClass(node, 'steward-fd-quarantine-restore'))
  assert.ok(restore, '回收站页签展示恢复按钮')
  restore.props.onClick({ stopPropagation() {} })
  assert.equal(restored, 1)
  const remove = nodes.find((node) => hasClass(node, 'steward-fd-quarantine-delete'))
  assert.ok(remove, '回收站每一行都提供彻底删除入口')
  assert.equal(text(remove), '彻底删除')
  remove.props.onClick({ stopPropagation() {} })
  assert.equal(deleted, 1)
  const singleModel = quarantineDeleteConfirmModel(recycleBin[0])
  assert.equal(singleModel.kind, 'recycle-delete')
  assert.equal(singleModel.actionLabel, '彻底删除')
  assert.match(singleModel.statValue, /old\.bin.*2\.0 KB/)
  const danger = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-btn') && hasClass(node, 'is-ok'))
  assert.equal(text(danger), '一键清理（1 项）')
  danger.props.onClick()
  assert.equal(purged, 1)
  assert.equal(confirmed, 0, '回收站页签确认不会误触文件清理回调')
  assert.equal(cleanupConfirmModel([], { recycleCount: 1 }).title, '清理')
  assert.equal(
    (testSource.match(/onRecycleDelete: requestDeleteRecycleEntry/g) || []).length,
    (testSource.match(/onRecyclePurge: requestPurgeRecycle/g) || []).length,
    '有任务和无任务两个渲染分支都必须绑定回收站彻底删除回调'
  )
  assert.equal((testSource.match(/onRecycleDelete: requestDeleteRecycleEntry/g) || []).length, 2, '两个渲染分支各绑定一次')
})
