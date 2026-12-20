import test from 'node:test'
import assert from 'node:assert/strict'

let definition
globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
await import('../client.js')

const render = { effects: [], refs: [] }
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== '') }
  },
  useEffect(effect) { render.effects.push(effect) },
  useRef(value) { const ref = { current: value }; render.refs.push(ref); return ref },
}
const plugin = definition.factory((name) => name === 'react' ? fakeReact : {})
const { StewardConfirm, cancelConfirmModel, clearConfirmModel } = plugin.__testing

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
  return StewardConfirm({ model, themeClass, onCancel: handlers.onCancel, onConfirm: handlers.onConfirm })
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
    kind: 'clear', tone: 'amber', title: '清理已结束的任务记录？',
    description: '只清理界面记录，不会删除已下载的文件。',
    safeLabel: '取消', actionLabel: '清理记录',
  })
  for (const model of [cancel, clearConfirmModel(7)]) {
    assert.equal('steps' in model, false, '不再生成多步内容')
    assert.equal('step' in model || 'total' in model, false)
    assert.equal('metric' in model || 'note' in model || 'hint' in model, false)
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

test('清理弹窗是单步紧凑提示：显示移除记录但不删文件，危险按钮只到红色取消下载才出现', () => {
  for (const themeClass of ['steward-fd-light', 'steward-fd-dark']) {
    const calls = { cancel: 0, confirm: 0 }
    const tree = draw(clearConfirmModel(7), themeClass, { onCancel() { calls.cancel += 1 }, onConfirm() { calls.confirm += 1 } })
    const nodes = walk(tree)
    const backdrop = nodes.find((node) => hasClass(node, 'steward-fd-confirm-backdrop'))
    assert.equal(hasClass(backdrop, themeClass), true)
    const dialog = nodes.find((node) => hasClass(node, 'steward-fd-confirm-card'))
    assert.equal(dialog.props['data-tone'], 'amber')
    assert.equal(dialog.props['data-kind'], 'clear')
    assert.equal('data-step' in dialog.props, false)
    const glyph = nodes.find((node) => hasClass(node, 'steward-fd-confirm-glyph'))
    assert.equal(glyph.children[0].type.name, 'TrashIcon')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-confirm-title')), '清理已结束的任务记录？')
    assert.equal(text(nodes.find((node) => node.props.id === 'steward-fd-confirm-desc')), '只清理界面记录，不会删除已下载的文件。')
    assert.doesNotMatch(text(dialog), /再次确认|不可恢复|继续清理|确认清理|条已结束记录|\/\s*2/)
    for (const legacy of ['pips', 'steps', 'stepnum', 'detail', 'metric', 'note', 'hint', 'eyebrow']) {
      assert.equal(nodes.some((node) => hasClass(node, 'steward-fd-confirm-' + legacy)), false, '已删除的旧元素不能复活：' + legacy)
    }
    const buttons = nodes.filter((node) => node.type === 'button')
    assert.deepEqual(buttons.map(text), ['取消', '清理记录'])
    assert.equal(hasClass(buttons[0], 'is-primary') || hasClass(buttons[0], 'is-danger'), false)
    assert.equal(hasClass(buttons[1], 'is-primary'), true)
    assert.equal(hasClass(buttons[1], 'is-danger'), false)
    buttons[0].props.onClick()
    buttons[1].props.onClick()
    assert.deepEqual(calls, { cancel: 1, confirm: 1 }, '清理记录单击一次就确认，不再二次询问')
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
