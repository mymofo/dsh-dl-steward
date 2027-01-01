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

  const confirmMatch = bar.match(/      function confirmProceed\(result\) \{[\s\S]*?\n      \}/)
  assert.ok(confirmMatch, '缺少单次确认的执行逻辑')
  const body = confirmMatch[0]
  assert.doesNotMatch(body, /step|advance/, '确认函数直接关闭弹窗并执行，不设中间步骤或二次停留')
  assert.ok(body.indexOf('if (!confirmDialog) return') > -1, '无待确认弹窗时不得执行')
  assert.ok(body.indexOf('setConfirmDialog(null)') > -1 && body.indexOf('setConfirmDialog(null)') < body.indexOf('executeAction('), '先关闭弹窗再执行已确认的动作')

  const makeRun = new Function('tasks', 'finished', 'setConfirmDialog', 'executeAction', 'cancelConfirmModel', 'clearConfirmModel', 'cleanupTasksOf', 'cleanupConfirmModel', 'busyRef', runMatch[0] + '; return run')
  const calls = []
  let dialog = null
  const models = []
  const run = makeRun(
    [{ id: 'task-1', status: 'downloading', fileName: 'model.safetensors' }],
    [1, 2, 3, 4, 5, 6, 7],
    (next) => { dialog = next },
    (...args) => calls.push(args),
    (task) => { models.push(['cancel', task]); return task ? { kind: 'cancel', title: '取消这次下载？' } : null },
    (count) => { models.push(['clear', count]); return count > 0 ? { kind: 'clear', title: '清任务记录' } : null },
    (tasks) => tasks.filter((task) => task.cleanupEligible === true),
    (list) => list.length ? { kind: 'cleanup-used', title: '清理已使用文件' } : null,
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
  assert.deepEqual(dialog.model, { kind: 'clear', title: '清任务记录' })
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

test('清理记录弹窗保持单步说明：只移除界面记录且不删文件，并与清理文件弹窗区分配色', () => {
  const match = source.match(/    function clearConfirmModel\(count\) \{[\s\S]*?\n    \}/)
  assert.ok(match, '缺少清理任务记录的弹窗模型构建函数')
  const clearConfirmModel = new Function('return (' + match[0] + ')')()
  assert.equal(clearConfirmModel(0), null)
  assert.equal(clearConfirmModel(-1), null)
  assert.equal(clearConfirmModel('abc'), null)
  assert.equal(clearConfirmModel(null), null)
  const model = clearConfirmModel(7)
  assert.equal(model.kind, 'clear')
  assert.equal(model.tone, 'neutral')
  assert.equal(model.title, '清任务记录')
  assert.equal(model.description, '只移除列表中的已完成任务卡片，不删除下载目录里的文件。')
  assert.equal(model.statValue, '7 条')
  assert.equal(model.safeLabel, '取消')
  assert.equal(model.actionLabel, '清任务记录')
  assert.deepEqual(clearConfirmModel('7'), model)
  assert.match(source, /onClick: function \(event\) \{ if \(event\.stopPropagation\) event\.stopPropagation\(\); event\.preventDefault\(\); run\('clear', ''\) \}/)
})

test('顶部两个操作都是 20px 图标按钮：清任务记录中性、清理已使用文件红色，悬停有提示', () => {
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear, .steward-fd-pill .steward-fd-cleanup-used{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-muted);'), '两个按钮共用紧凑 20px 线稿图标热区')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear:hover{color:var(--steward-text);background:var(--steward-control-bg);border-color:var(--steward-control-border)}'), '清任务记录悬停保持中性色')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cleanup-used{color:var(--steward-red)}'), '清理已使用文件使用红色告警')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cleanup-used:hover{color:var(--steward-red);background:var(--steward-red-soft);border-color:var(--steward-red-border)}'), '清理已使用文件悬停显示红色提示底色')
  assert.doesNotMatch(source, /steward-fd-clear-label/, '按钮不显示文字标签')
  assert.doesNotMatch(source, /\.steward-fd-telemetry \.steward-fd-clear\{display:none\}/, '窄断点不能把清理按钮隐藏')
  assert.match(source, /\}, h\(ListMinusIcon\)\)/, '清任务记录按钮只保留列表减号线稿图标')
  assert.match(source, /\}, h\(TrashIcon\)\)/, '清理已使用文件按钮只保留垃圾桶线稿图标')
  assert.match(source, /'aria-label': '清任务记录（不删除文件）'/, '清任务记录有可读无障碍名称和悬停提示')
  assert.match(source, /title: cleanupTitle,/, '清理已使用文件悬停提示包含动态数量与容量')
  assert.match(source, /className: 'steward-fd-cleanup-used' \+/, '顶部渲染清理已使用文件图标按钮')
  assert.match(source, /finished\.length > 0\s*\n\s*\? h\('button', \{\s*\n\s*key: 'cleanup-used'/, '有已结束任务时始终显示清理按钮，无候选时也能悬停看到提示')
  assert.match(source, /'data-cleanup-empty': cleanupCandidates\.length === 0 \? 'true' : 'false'/, '没有可清理文件时按钮标记为空态但保留悬停提示')
  assert.match(source, /run\('cleanup-used', ''\)/, '点击清理按钮只打开确认弹窗，不直接执行')
  assert.match(source, /confirmDialog\.kind === 'clear' \|\| confirmDialog\.kind === 'cleanup-used'/, '清任务记录和清理已使用文件都使用已确认的紧凑弹窗')
})

test('任务行显示已使用/已转移小标签，避免只靠“更多”里的取消标记判断状态', () => {
  assert.match(source, /className: 'steward-fd-used-badge'/, '任务行渲染使用状态小标签')
  assert.match(source, /task\.usageState === 'transferred' \? '已转移' : '已使用'/, '按使用/转移状态显示对应文案')
  assert.match(source, /className: 'steward-fd-file-name' \+ \(\(task\.usageState === 'used' \|\| task\.usageState === 'transferred'\) \? ' has-usage' : ''\)/, '已使用文件预留标签位置避免遮挡文件名')
  assert.match(source, /\.steward-fd-pill \.steward-fd-used-badge\{position:absolute;left:4px;top:50%;z-index:2;/, '标签固定在文件名左侧且不拦截点击')
  assert.match(source, /\.steward-fd-pill \.steward-fd-row \.steward-fd-file-name\.has-usage\{padding-left:43px;padding-right:4px\}/, '有标签时给文件名留出内边距')
})
