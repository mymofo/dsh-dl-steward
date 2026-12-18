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

test('取消下载连续确认两次：任一次拒绝都不发送取消请求，两次同意才继续', () => {
  const match = source.match(/    function confirmCancelTask\(task, ask\) \{[\s\S]*?\n    \}/)
  assert.ok(match, '缺少取消下载的确认函数')
  const confirmCancelTask = new Function('return (' + match[0] + ')')()
  const task = { name: 'model.safetensors' }

  let prompts = []
  assert.equal(confirmCancelTask(task, (message) => { prompts.push(message); return false }), false)
  assert.equal(prompts.length, 1, '第一次拒绝后不应继续弹第二次')
  assert.match(prompts[0], /确定要取消「model\.safetensors」的下载吗？/)

  prompts = []
  assert.equal(confirmCancelTask(task, (message) => { prompts.push(message); return prompts.length === 1 }), false)
  assert.equal(prompts.length, 2, '第一次同意后应再弹第二次确认')
  assert.match(prompts[1], /再次确认/)
  assert.match(prompts[1], /删除「model\.safetensors」已经下载的临时文件或尚未交付的文件/)

  prompts = []
  assert.equal(confirmCancelTask(task, (message) => { prompts.push(message); return true }), true)
  assert.equal(prompts.length, 2, '两次都同意才允许取消')
  assert.equal(confirmCancelTask(task, null), false, '宿主没有确认框时不能绕过确认直接删除')

  const runMatch = source.match(/      function run\(action, id\) \{[\s\S]*?\n      \}/)
  assert.ok(runMatch, '缺少任务操作入口')
  assert.ok(runMatch[0].indexOf("confirmCancelTask(tasks.find") > -1)
  assert.ok(runMatch[0].indexOf("confirmCancelTask(tasks.find") < runMatch[0].indexOf('feed.act('), '必须先完成两次确认再发送请求')
})
