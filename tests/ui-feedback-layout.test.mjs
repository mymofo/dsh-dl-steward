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
  assert.match(scrollRule[1], /overflow-y:scroll/)
  assert.match(scrollRule[1], /scrollbar-gutter:stable/, '滚动条出现/消失时必须在两种状态下都预留同一槽位')
})

test('滚动条预留槽位由表头、任务行和「更多」自身的盒子铺满底色并承接悬停', () => {
  assert.match(source, /node\.style\.setProperty\('--steward-scroll-gutter', gutter \+ 'px'\)/)
  assert.match(source, /var gutter = Math\.max\(0, node\.offsetWidth - node\.clientWidth\)/)
  assert.match(source, /h\('div', \{ className: 'steward-fd-scroll', ref: scrollRef \}/)
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-row, .steward-fd-pill .steward-fd-more{margin-right:0;border-right:0}'), '滚动条槽位由 scrollbar-gutter 预留，不再用透明边框和负外边距模拟')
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
  assert.ok(runMatch[0].indexOf('cleanupConfirmModel(') > -1)
  assert.ok(runMatch[0].indexOf('taskCleanupTasksOf(') > -1)
  assert.ok(runMatch[0].indexOf("setConfirmDialog({ kind: 'cancel', id: id, model: cancelModel, returnFocus: returnFocus || null })") > -1)
  assert.ok(runMatch[0].indexOf("setConfirmDialog({ kind: 'cleanup-used', id: '', model: cleanupModel, returnFocus: returnFocus || cleanupTrigger || null })") > -1)

  const confirmMatch = bar.match(/      function confirmProceed\(result\) \{[\s\S]*?\n      \}/)
  assert.ok(confirmMatch, '缺少单次确认的执行逻辑')
  const body = confirmMatch[0]
  assert.doesNotMatch(body, /step|advance/, '确认函数直接关闭弹窗并执行，不设中间步骤或二次停留')
  assert.ok(body.indexOf('if (!confirmDialog) return') > -1, '无待确认弹窗时不得执行')
  assert.ok(body.indexOf('setConfirmDialog(null)') > -1 && body.indexOf('setConfirmDialog(null)') < body.indexOf('executeAction('), '先关闭弹窗再执行已确认的动作')

  const makeRun = new Function('tasks', 'finished', 'setConfirmDialog', 'executeAction', 'cancelConfirmModel', 'cleanupTasksOf', 'taskCleanupTasksOf', 'cleanupConfirmModel', 'recycleEntries', 'busyRef', runMatch[0] + '; return run')
  const calls = []
  let dialog = null
  const models = []
  const run = makeRun(
    [{ id: 'task-1', status: 'downloading', fileName: 'model.safetensors' }],
    [1, 2, 3, 4, 5, 6, 7],
    (next) => { dialog = next },
    (...args) => calls.push(args),
    (task) => { models.push(['cancel', task]); return task ? { kind: 'cancel', title: '取消这次下载？' } : null },
    (tasks) => tasks.filter((task) => task.cleanupEligible === true),
    (tasks) => tasks.filter((task) => task.cleanupRecordEligible === true),
    (list, options) => ({ kind: 'cleanup-used', title: '清理', options }),
    [],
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
  assert.equal(dialog.kind, 'cleanup-used')
  assert.equal(dialog.id, '')
  assert.deepEqual(dialog.model, { kind: 'cleanup-used', title: '清理', options: { taskCandidates: [], recycleCount: 0 } })
  assert.equal(calls.length, 0, '打开清理弹窗时不得清理记录')
  run('pause', 'task-1')
  assert.deepEqual(calls, [['pause', 'task-1']], '非破坏性操作不需要确认')

  calls.length = 0
  const confirmFunctionBody = 'return function (result) {' + confirmMatch[0].replace('function confirmProceed(result) {', '')
  const confirmAt = (current) => new Function('confirmDialog', 'setConfirmDialog', 'executeAction', confirmFunctionBody)(
    current, (next) => { dialog = next }, (...args) => calls.push(args)
  )
  confirmAt(null)()
  assert.deepEqual(calls, [], '没有打开弹窗时确认函数不得执行动作')
  dialog = { kind: 'cancel', id: 'task-1', model: { kind: 'cancel' } }
  confirmAt(dialog)()
  assert.equal(dialog, null, '单击确认后马上关闭弹窗')
  assert.deepEqual(calls, [['cancel', 'task-1']], '单击确认后恰发送一次取消请求，不再等待第二次确认')
  calls.length = 0
  dialog = { kind: 'cleanup-used', id: '', model: { kind: 'cleanup-used' } }
  confirmAt(dialog)({ ids: ['a', 'b'], removeRecords: true })
  assert.deepEqual(calls, [['cleanup-used', '', { confirm: true, ids: ['a', 'b'], removeRecords: true }]])
  calls.length = 0
  dialog = { kind: 'cleanup-used', id: '', model: { kind: 'cleanup-used' } }
  confirmAt(dialog)({ mode: 'tasks', ids: ['t1', 't2'] })
  assert.deepEqual(calls, [['clear', '', { confirm: true, ids: ['t1', 't2'] }]], '任务清理走 clear 并携带选中的任务 ID')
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

test('清理卡合并任务清理与文件清理：单一垃圾桶入口，不再残留清任务记录卡和隔离区文案', () => {
  const match = source.match(/    function cleanupConfirmModel\(candidates, options\) \{[\s\S]*?\n    \}/)
  assert.ok(match, '缺少统一清理弹窗模型构建函数')
  const cleanupConfirmModel = new Function('return (' + match[0] + ')')()
  assert.equal(cleanupConfirmModel([]), null)
  const model = cleanupConfirmModel(
    [{ id: 'a', fileName: 'a.bin', cleanupSize: 1024, usageState: 'used' }],
    { taskCandidates: [{ id: 't1', fileName: 'old.bin', size: 512 }], recycleCount: 0 }
  )
  assert.equal(model.kind, 'cleanup-used')
  assert.equal(model.tone, 'danger')
  assert.equal(model.title, '清理')
  assert.equal(model.candidates.length, 1)
  assert.deepEqual(model.taskCandidates, [{ id: 't1', fileName: 'old.bin', size: 512 }])
  assert.equal(source.includes('clearConfirmModel'), false, '旧的独立清任务记录模型已移除')
  assert.doesNotMatch(source, /清任务记录|清理已使用文件|同时清除对应任务记录|不移动到隔离区|隔离区已经是空的|已清空隔离区/)
})

test('顶部清理只保留一个 20px 红色垃圾桶图标按钮，合并入口有动态提示', () => {
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cleanup-used{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-red)'), '清理入口共用紧凑 20px 线稿图标热区')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cleanup-used:hover{color:var(--steward-red);background:var(--steward-red-soft);border-color:var(--steward-red-border)}'), '清理入口悬停显示红色提示底色')
  assert.doesNotMatch(source, /steward-fd-clear(?!up-used)/, '旧的清任务记录按钮样式与入口已移除')
  assert.doesNotMatch(source, /steward-fd-clear-label/, '按钮不显示文字标签')
  assert.match(source, /\}, h\(TrashIcon\)\)/, '清理入口只保留垃圾桶线稿图标')
  assert.match(source, /title: cleanupTitle,/, '清理入口悬停提示包含任务数与文件容量')
  assert.match(source, /'data-cleanup-empty': cleanupButtonEmpty \? 'true' : 'false'/, '没有可清理任务或文件时按钮标记为空态但保留悬停提示')
  assert.match(source, /run\('cleanup-used', ''\)/, '点击清理按钮只打开确认弹窗，不直接执行')
  assert.match(source, /confirmDialog\.kind === 'clear' \|\| confirmDialog\.kind === 'cleanup-used'/, '清理弹窗兼容旧 kind 并走统一紧凑弹窗')
})

test('任务行显示已使用/已转移小标签，避免只靠“更多”里的取消标记判断状态', () => {
  assert.match(source, /className: 'steward-fd-used-badge'/, '任务行渲染使用状态小标签')
  assert.match(source, /task\.usageState === 'transferred' \? '已转移' : '已使用'/, '按使用/转移状态显示对应文案')
  assert.match(source, /className: 'steward-fd-file-name' \+ \(showUsageBadge \? ' has-usage' : ''\)/, '已使用文件预留标签位置避免遮挡文件名')
  assert.match(source, /\.steward-fd-pill \.steward-fd-used-badge\{position:static;display:inline-flex;/, '标签跟随文件名内联排布且不拦截点击')
  assert.match(source, /\.steward-fd-pill \.steward-fd-row \.steward-fd-file-name\.has-usage\{padding-left:5px;padding-right:6px\}/, '有标签时给文件名留出内边距')
})
