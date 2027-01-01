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
const { StewardConfirm, StewardCleanupDialog, cancelConfirmModel, clearConfirmModel, cleanupConfirmModel } = plugin.__testing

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

test('取消与清理各自只有一个紧凑模型：有标题、一句后果说明和两个按钮', () => {
  assert.equal(cancelConfirmModel(null), null)
  assert.equal(cancelConfirmModel(undefined), null)
  assert.equal(cancelConfirmModel('task-1'), null)
  const cancel = cancelConfirmModel({ id: 'task-1', fileName: 'very-long-file-name.safetensors' })
  assert.deepEqual(cancel, {
    kind: 'cancel', tone: 'danger', title: '取消这次下载？',
    description: '将停止下载并删除已下载的临时文件，删除后无法恢复。',
    safeLabel: '继续下载', actionLabel: '取消下载',
  })
  for (const value of [0, -1, 'abc', null, undefined, NaN]) assert.equal(clearConfirmModel(value), null)
  assert.deepEqual(clearConfirmModel('7'), {
    kind: 'clear', tone: 'neutral', icon: 'list', title: '清任务记录',
    description: '只移除列表中的已完成任务卡片，不删除下载目录里的文件。',
    statLabel: '将清除记录', statValue: '7 条',
    note: '下载目录中的文件会完整保留，磁盘空间不会变化。',
    safeLabel: '取消', actionLabel: '清任务记录',
  })
  const cleanup = cleanupConfirmModel([
    { id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' },
    { id: 'b', fileName: 'b.tgz', cleanupSize: 512, usageState: 'transferred' },
  ])
  assert.equal(cleanup.kind, 'cleanup-used')
  assert.equal(cleanup.tone, 'danger')
  assert.equal(cleanup.title, '清理已使用文件')
  assert.equal(cleanup.statValue, '2 项 · 1.5 KB')
  assert.equal(cleanup.actionLabel, '移入回收站并清理 2 项')
  assert.equal(cleanup.candidates.length, 2)
  assert.equal(cleanupConfirmModel([]), null)
  for (const model of [cancel, clearConfirmModel(7), cleanup]) {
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

test('清理弹窗使用已确认的紧凑样式：图标在标题左侧、说明不删文件、清单可滚动限高', () => {
  const source = testSource
  assert.match(source, /\.steward-fd-cleanup-card\{[^}]*max-height:calc\(100vh - 32px\);max-height:calc\(100dvh - 32px\);max-height:100%[^}]*overflow:auto/)
  assert.match(source, /\.steward-fd-cleanup-card\{[^}]*box-shadow:0 20px 55px rgba\(15,23,42,\.26\)/)
  assert.match(source, /\.steward-fd-cleanup-backdrop\{overflow:auto;background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none\}/, '清理弹窗不显示灰色遮罩层')
  assert.match(source, /\.steward-fd-confirm-backdrop\.steward-fd-cleanup-backdrop\{background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none\}/)
  assert.match(source, /portalToBody\(confirmDialog/, '弹窗通过 ReactDOM portal 挂到页面顶层，避免被任务栏容器裁切')
  assert.match(source, /var gap = 4/, '弹窗底部与任务栏顶部保持 4px 间距')
  assert.match(source, /Math\.round\(window\.innerWidth - rect\.right\)/, '弹窗右边与任务栏右边对齐')
  assert.match(source, /Math\.round\(window\.innerHeight - rect\.top \+ gap\)/, '弹窗底部锚定在任务栏上方')
  assert.match(source, /anchorRef: pillRef/, '任务栏元素作为弹窗定位锚点')
  assert.match(source, /position: 'fixed', right: anchorPos\.right \+ 'px', bottom: anchorPos\.bottom \+ 'px'/, '按任务栏位置固定到右下侧')
  assert.match(source, /\.steward-fd-cleanup-list\{[^}]*max-height:min\(156px,30dvh\)[^}]*overflow-y:auto/)
  assert.match(source, /\.steward-fd-cleanup-head\{display:flex;align-items:center;gap:8px/)
  for (const themeClass of ['steward-fd-light', 'steward-fd-dark']) {
    const calls = { cancel: 0, confirm: 0 }
    const tree = drawCleanup(clearConfirmModel(7), themeClass, { onCancel() { calls.cancel += 1 }, onConfirm() { calls.confirm += 1 } })
    const nodes = walk(tree)
    const backdrop = nodes.find((node) => hasClass(node, 'steward-fd-confirm-backdrop'))
    assert.equal(hasClass(backdrop, themeClass), true)
    const dialog = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-card'))
    assert.equal(dialog.props['data-tone'], 'neutral')
    assert.equal(dialog.props['data-kind'], 'clear')
    assert.equal('data-step' in dialog.props, false)
    const glyph = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-glyph'))
    assert.equal(glyph.children[0].type.name, 'ListMinusIcon')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-title')), '清任务记录')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-desc')), '只移除列表中的已完成任务卡片，不删除下载目录里的文件。')
    assert.match(text(dialog), /将清除记录7 条/)
    assert.ok(nodes.find((node) => hasClass(node, 'steward-fd-cleanup-note') && /磁盘空间不会变化/.test(text(node))))
    const buttons = nodes.filter((node) => node.type === 'button')
    assert.deepEqual(buttons.map(text), ['取消', '清任务记录'])
    assert.equal(hasClass(buttons[0], 'is-safe'), true)
    assert.equal(hasClass(buttons[1], 'is-danger'), false)
    buttons[0].props.onClick()
    buttons[1].props.onClick()
    assert.deepEqual(calls, { cancel: 1, confirm: 1 }, '清任务记录单击一次就确认，不再二次询问')
  }
})

test('清理已使用文件弹窗使用红色告警样式：文件列表可勾选、默认全选、可同时清记录', () => {
  const model = cleanupConfirmModel([
    { id: 'a', fileName: '视频素材.mp4', cleanupSize: 128 * 1024 * 1024, usageState: 'used', usedBy: 'manual' },
    { id: 'b', fileName: 'dsh-plugin.tgz', cleanupSize: 750 * 1024, usageState: 'used', usedBy: 'open' },
  ])
  for (const themeClass of ['steward-fd-light', 'steward-fd-dark']) {
    const calls = { cancel: 0, confirm: null }
    const tree = drawCleanup(model, themeClass, { onCancel() { calls.cancel += 1 }, onConfirm(result) { calls.confirm = result } })
    const nodes = walk(tree)
    const dialog = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-card'))
    assert.equal(dialog.props['data-tone'], 'danger')
    assert.equal(dialog.props['data-kind'], 'cleanup-used')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-title')), '清理已使用文件')
    const glyph = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-glyph'))
    assert.equal(glyph.children[0].type.name, 'TrashIcon')
    const rows = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-row'))
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.props.role === 'checkbox' && row.props['aria-checked'] === 'true'))
    const buttons = nodes.filter((node) => node.type === 'button')
    const confirm = buttons.find((node) => hasClass(node, 'is-ok'))
    assert.equal(hasClass(confirm, 'is-danger'), true)
    assert.equal(text(confirm), '移入回收站并清理 2 项')
    confirm.props.onClick()
    assert.deepEqual(calls.confirm, { ids: ['a', 'b'], removeRecords: false })
    const cancel = buttons.find((node) => hasClass(node, 'is-safe'))
    cancel.props.onClick()
    assert.equal(calls.cancel, 1)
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

test('清理弹窗提供隔离区页签：可恢复条目并可触发清空确认', () => {
  const model = cleanupConfirmModel([
    { id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' },
  ])
  let restored = 0
  let purged = 0
  let confirmed = 0
  const props = {
    model, themeClass: 'steward-fd-dark',
    quarantine: [{ id: 'dir-1/old.bin', fileName: 'old.bin', size: 2048, modifiedAt: '2027-01-01T00:00:00.000Z', originalPath: 'D:/downloads/old.bin', recoverable: true }],
    onCancel() {}, onConfirm() { confirmed += 1 },
    onQuarantineRestore(id) { restored += 1; assert.equal(id, 'dir-1/old.bin') },
    onQuarantinePurge() { purged += 1 },
  }
  render.effects = []
  render.refs = []
  render.states = []
  render.hookIndex = 0
  let tree = StewardCleanupDialog(props)
  let nodes = walk(tree)
  const tabs = nodes.filter((node) => hasClass(node, 'steward-fd-cleanup-tab'))
  assert.equal(tabs.length, 2)
  assert.equal(text(tabs[0]), '可清理 (1)')
  assert.equal(text(tabs[1]), '隔离区 (1)')
  tabs[1].props.onClick()

  render.effects = []
  render.refs = []
  render.hookIndex = 0
  tree = StewardCleanupDialog(props)
  nodes = walk(tree)
  assert.match(text(nodes.find((node) => node.props.id === 'steward-fd-cleanup-title')), /隔离区文件/)
  const restore = nodes.find((node) => hasClass(node, 'steward-fd-quarantine-restore'))
  assert.ok(restore, '隔离区页签展示恢复按钮')
  restore.props.onClick({ stopPropagation() {} })
  assert.equal(restored, 1)
  const danger = nodes.find((node) => hasClass(node, 'steward-fd-cleanup-btn') && hasClass(node, 'is-ok'))
  assert.equal(text(danger), '清空隔离区（1 项）')
  danger.props.onClick()
  assert.equal(purged, 1)
  assert.equal(confirmed, 0, '隔离区页签确认不会误触文件清理回调')
  assert.equal(cleanupConfirmModel([], { quarantineCount: 1 }).title, '清理与隔离区')
})
