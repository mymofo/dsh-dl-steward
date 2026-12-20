import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

test('任务列表始终预留滚动条槽位，展开更多导致内容溢出时列宽不跳动', () => {
  const scrollRule = source.match(/\.steward-fd-pill \.steward-fd-scroll\{([^}]*)\}/)
  assert.ok(scrollRule, '缺少任务列表滚动容器规则')
  assert.match(scrollRule[1], /overflow-y:auto/)
  assert.match(scrollRule[1], /scrollbar-gutter:stable/, '滚动条出现/消失时必须在两种状态下都预留同一槽位')
})

test('滚动条预留槽位由表头、任务行和「更多」自身的盒子铺满底色并承接悬停', () => {
  assert.match(source, /node\.style\.setProperty\('--steward-scroll-gutter', gutter \+ 'px'\)/)
  assert.match(source, /var gutter = Math\.max\(0, node\.offsetWidth - node\.clientWidth\)/)
  assert.match(source, /h\('div', \{ className: 'steward-fd-scroll', ref: scrollRef \}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-cols, \.steward-fd-pill \.steward-fd-row, \.steward-fd-pill \.steward-fd-more\{margin-right:calc\(0px - var\(--steward-scroll-gutter,0px\)\);border-right:var\(--steward-scroll-gutter,0px\) solid transparent;background-clip:border-box\}/)
  assert.doesNotMatch(source, /\.steward-fd-(cols|row|more)::after/, '伪元素不参与悬停命中，不能再用来填槽位')
})

test('复制与打开成功后的绿色提示条已移除，复制失败仍走错误提示', () => {
  const taskBar = source.slice(source.indexOf('function TaskBar(props)'), source.indexOf('function buildSwitchPayload(task)'))
  assert.doesNotMatch(taskBar, /showHint|setHint|hintTimer/)
  assert.doesNotMatch(taskBar, /className: 'steward-fd-hint', role: 'status'/)
  assert.doesNotMatch(taskBar, /下载链接已复制|文件名已复制|已复制|已打开文件|已打开下载文件夹|已把换源请求交给 AI|已交给 AI 换源/)
  assert.match(taskBar, /function copyText\(text\)/)
  assert.match(taskBar, /feed\.flash\('复制失败，请手动复制'\)/)
  assert.match(source, /uiButton\('p-url', '复制链接', function \(\) \{ props\.onCopy\(task\.url\) \}\)/)
  assert.match(source, /uiButton\('p-name', '复制文件名', function \(\) \{ props\.onCopy\(task\.fileName\) \}\)/)
})

test('取消下载与清理记录只打开一次主题弹窗，打开时不发请求，单击确认直接执行一次', () => {
  const bar = source.slice(source.indexOf('function TaskBar(props)'), source.indexOf('function buildSwitchPayload(task)'))
  assert.doesNotMatch(bar, /window\.confirm|confirm\(/, '任务中心的取消与清理不能用原生确认框')
  assert.doesNotMatch(bar, /cancelConfirmSteps|clearConfirmSteps|advanceConfirm|confirmDialog\.step|\{ step: confirmDialog\.step \+ 1 \}/, '弹窗不再有两步状态或推进逻辑')

  const runMatch = bar.match(/      function run\(action, id, returnFocus\) \{[\s\S]*?\n      \}/)
  assert.ok(runMatch, '缺少任务操作入口')
  assert.ok(runMatch[0].indexOf('cancelConfirmModel(') > -1)
  assert.ok(runMatch[0].indexOf('clearConfirmModel(') > -1)
  assert.ok(runMatch[0].indexOf("setConfirmDialog({ kind: 'cancel', id: id, model: cancelModel, returnFocus: returnFocus || null })") > -1)
  assert.ok(runMatch[0].indexOf("setConfirmDialog({ kind: 'clear', id: '', model: clearModel, returnFocus: returnFocus || trigger || null })") > -1)

  const confirmMatch = bar.match(/      function confirmProceed\(\) \{[\s\S]*?\n      \}/)
  assert.ok(confirmMatch, '缺少单次确认的执行逻辑')
  const body = confirmMatch[0]
  assert.doesNotMatch(body, /step|advance/, '确认函数直接关闭弹窗并执行，不设中间步骤或二次停留')
  assert.ok(body.indexOf('if (!confirmDialog) return') > -1, '无待确认弹窗时不得执行')
  assert.ok(body.indexOf('setConfirmDialog(null)') > -1 && body.indexOf('setConfirmDialog(null)') < body.indexOf('executeAction(approved.kind, approved.id)'), '先关闭弹窗再执行已确认的动作')
  assert.equal((confirmMatch[0].match(/executeAction\(/g) || []).length, 1, '一次确认只能发出一个请求')

  const makeRun = new Function('tasks', 'finished', 'setConfirmDialog', 'executeAction', 'cancelConfirmModel', 'clearConfirmModel', 'busyRef', runMatch[0] + '; return run')
  const calls = []
  let dialog = null
  const models = []
  const run = makeRun(
    [{ id: 'task-1', status: 'downloading', fileName: 'model.safetensors' }],
    [1, 2, 3, 4, 5, 6, 7],
    (next) => { dialog = next },
    (...args) => calls.push(args),
    (task) => { models.push(['cancel', task]); return task ? { kind: 'cancel', title: '取消这次下载？' } : null },
    (count) => { models.push(['clear', count]); return count > 0 ? { kind: 'clear', title: '清理已结束的任务记录？' } : null },
    { current: {} }
  )
  run('cancel', 'task-1')
  assert.equal(dialog.kind, 'cancel')
  assert.equal(dialog.id, 'task-1')
  assert.deepEqual(dialog.model, { kind: 'cancel', title: '取消这次下载？' })
  assert.deepEqual(Object.keys(dialog).sort(), ['id', 'kind', 'model', 'returnFocus'], '弹窗状态只多一个关闭后的焦点返回目标，不带 step/steps')
  assert.equal(calls.length, 0, '打开取消弹窗时不得取消任务')
  dialog = null
  run('cancel', 'missing-task')
  assert.equal(dialog, null, '找不到任务时不打开确认框')
  run('clear', '')
  assert.equal(dialog.kind, 'clear')
  assert.equal(dialog.id, '')
  assert.deepEqual(dialog.model, { kind: 'clear', title: '清理已结束的任务记录？' })
  assert.equal(calls.length, 0, '打开清理弹窗时不得清理记录')
  run('pause', 'task-1')
  assert.deepEqual(calls, [['pause', 'task-1']], '非破坏性操作不需要确认')

  calls.length = 0
  const confirmFunctionBody = 'return function () {' + confirmMatch[0].replace('function confirmProceed() {', '')
  const confirmAt = (current) => new Function('confirmDialog', 'setConfirmDialog', 'executeAction', confirmFunctionBody)(
    current, (next) => { dialog = next }, (...args) => calls.push(args)
  )
  confirmAt(null)()
  assert.deepEqual(calls, [], '没有打开弹窗时确认函数不得执行动作')
  dialog = { kind: 'cancel', id: 'task-1', model: { kind: 'cancel' } }
  confirmAt(dialog)()
  assert.equal(dialog, null, '单击确认后马上关闭弹窗')
  assert.deepEqual(calls, [['cancel', 'task-1']], '单击确认后恰发送一次取消请求，不再等待第二次确认')
})

test('取消下载单次说明全部后果：只保留危险语气、临时文件删除与不可恢复，不展示进度步骤', () => {
  const match = source.match(/    function cancelConfirmModel\(task\) \{[\s\S]*?\n    \}/)
  assert.ok(match, '缺少取消下载的弹窗模型构建函数')
  const cancelConfirmModel = new Function('return (' + match[0] + ')')()
  assert.equal(cancelConfirmModel(null), null)
  assert.equal(cancelConfirmModel(undefined), null)
  assert.equal(cancelConfirmModel('task-1'), null)
  const fallback = cancelConfirmModel({})
  assert.equal(fallback.kind, 'cancel')
  assert.equal(fallback.tone, 'danger')
  assert.equal(fallback.title, '取消这次下载？')
  assert.match(fallback.description, /删除已经下载的临时文件|删除已下载的临时文件/)
  assert.match(fallback.description, /无法恢复/)
  assert.equal(fallback.safeLabel, '继续下载')
  assert.equal(fallback.actionLabel, '取消下载')
  const withName = cancelConfirmModel({ fileName: 'model.safetensors' })
  assert.deepEqual(withName, fallback, '说明只有一句，不随文件名追加第二段或额外步骤')
  for (const key of ['step', 'steps', 'total', 'note', 'metric', 'detail', 'eyebrow', 'pip', 'pips']) {
    assert.equal(key in fallback, false, '单次确认模型不应带多步字段：' + key)
  }
})

test('清理记录单次说明只删界面记录且不删文件，不再要求再次确认不可恢复', () => {
  const match = source.match(/    function clearConfirmModel\(count\) \{[\s\S]*?\n    \}/)
  assert.ok(match, '缺少清理任务记录的弹窗模型构建函数')
  const clearConfirmModel = new Function('return (' + match[0] + ')')()
  assert.equal(clearConfirmModel(0), null)
  assert.equal(clearConfirmModel(-1), null)
  assert.equal(clearConfirmModel('abc'), null)
  assert.equal(clearConfirmModel(null), null)
  const model = clearConfirmModel(7)
  assert.equal(model.kind, 'clear')
  assert.equal(model.tone, 'amber')
  assert.equal(model.title, '清理已结束的任务记录？')
  assert.equal(model.description, '只清理界面记录，不会删除已下载的文件。')
  assert.equal(model.safeLabel, '取消')
  assert.equal(model.actionLabel, '清理记录')
  assert.deepEqual(clearConfirmModel('7'), model)
  assert.deepEqual(clearConfirmModel(123), model, '按钮不再显示数量或步骤，文案保持简洁稳定')
  for (const key of ['step', 'steps', 'total', 'note', 'metric', 'detail', 'eyebrow', 'pip', 'pips']) {
    assert.equal(key in model, false, '单次确认模型不应带多步字段：' + key)
  }
  assert.match(source, /onClick: function \(event\) \{ if \(event\.stopPropagation\) event\.stopPropagation\(\); event\.preventDefault\(\); run\('clear', ''\) \}/)
})

test('清理始终是 20px 无框无底色的纯线条图标按钮，可访问名称与动态数量提示完整保留', () => {
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:0;border-radius:0;background:transparent;'), '清理按钮应为透明的固定 20px 热区，无边框无圆角底色')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear:hover{color:var(--steward-red);background:transparent;border-color:transparent}'), '悬停只把线稿变红，不得重新出现背景或边框')
  assert.doesNotMatch(source, /steward-fd-clear-label/, '不再渲染清理文字，避免挤压右上角图标组')
  assert.doesNotMatch(source, /\.steward-fd-telemetry \.steward-fd-clear\{display:none\}/, '窄断点不能再把整个清理按钮隐藏')
  assert.match(source, /h\('svg', \{ width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1\.25, strokeLinecap: 'round', strokeLinejoin: 'round'/, '垃圾桶必须是纯描边线稿')
  assert.match(source, /\}, h\(TrashIcon\)\)/, '清理按钮只保留线稿图标')
  assert.match(source, /'aria-label': '清理界面：清除已结束任务记录'/, '只剩图标时仍须有可读的无障碍名称')
  assert.match(source, /title: '清理界面：移除 ' \+ finished\.length \+ ' 条已结束任务记录（不删除文件）'/, '只剩图标时仍须有悬停提示和动态数量')
})
