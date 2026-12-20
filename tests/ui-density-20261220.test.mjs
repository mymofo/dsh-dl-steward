import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const taskBar = source.slice(source.indexOf('function TaskBar(props)'), source.indexOf('function buildSwitchPayload(task)'))
const density = source.slice(source.lastIndexOf('/* ── 20px table rhythm'))

test('任务条通过 ResizeObserver 跟住宿主输入卡片的连续宽度变化，拖动或侧栏切换时无需等轮询', () => {
  assert.match(source, /function locateComposerCard\(\) \{[\s\S]*?return bestCard \? \{ node: bestCard, width: best \} : null/)
  assert.match(source, /function measureComposerCardWidth\(\) \{\s*var found = locateComposerCard\(\)\s*return found \? found\.width : 0\s*\}/)
  assert.match(taskBar, /new ResizeObserver\(schedule\)/, '宽度监听必须由 ResizeObserver 驱动')
  assert.match(taskBar, /window\.requestAnimationFrame\(measure\)/, '连续尺寸通知必须合并到下一帧读取')
  assert.match(taskBar, /observer\.observe\(found\.node\)/, '必须直接观察真实输入卡片而不是等窗口 resize')
  assert.match(taskBar, /observer\.observe\(document\.documentElement\)/, '侧栏或根布局变化也要触发复测')
  assert.match(taskBar, /window\.addEventListener\('resize', schedule\)/)
  assert.match(taskBar, /visualViewport\.addEventListener\('resize', schedule\)/)
  assert.match(taskBar, /cancelFrame\(\)\s*if \(observer\) observer\.disconnect\(\)\s*window\.clearInterval\(timer\)/, '卸载时必须取消待执行帧并断开观察器')
})

test('任务表头、数据行、展开操作与页脚共用 20px 节奏，搜索筛选行保持 24px 而内部控件收为 18px', () => {
  assert.ok(density.includes('.steward-fd-pill{--steward-table-row:20px}'))
  assert.ok(density.includes('.steward-fd-pill .steward-fd-cols, .steward-fd-pill .steward-fd-empty, .steward-fd-pill .steward-fd-row, .steward-fd-pill .steward-fd-more{height:var(--steward-table-row);min-height:var(--steward-table-row);max-height:var(--steward-table-row)}'))
  assert.ok(density.includes('.steward-fd-pill .steward-fd-telemetry{height:20px;min-height:20px;max-height:20px;padding:0 8px 0 7px}'))
  assert.ok(density.includes('.steward-fd-pill .steward-fd-tools{height:24px;min-height:24px;max-height:24px;flex-wrap:nowrap;gap:6px;padding:0 10px;overflow:hidden}'))
  assert.match(density, /\.steward-fd-pill \.steward-fd-search\{[^}]*height:18px;/)
  assert.match(density, /\.steward-fd-pill \.steward-fd-filter\{[^}]*height:18px;[^}]*line-height:16px\}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-foot\{[^}]*flex:0 0 auto;min-height:20px;/)
  assert.match(density, /\.steward-fd-pill \.steward-fd-more\{flex-wrap:nowrap;align-items:center;gap:4px;padding:1px 10px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none\}/)
  assert.ok(density.includes('.steward-fd-pill .steward-fd-more .steward-fd-btn{height:16px;padding:0 7px}'), '展开后的操作按钮收为 16px，外层操作行仍保持 20px')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-more .steward-fd-btn{height:16px;padding:0 6px}'), '中等宽度下展开按钮同样保持 16px 高')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-row .steward-fd-status{height:16px;padding:0 4px;gap:3px;line-height:1}'), '宽任务条的「已完成」等状态胶囊同步收为 16px 高，保留水平内边距')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-row .steward-fd-status{width:16px;height:16px;padding:0;border-radius:4px}'), '窄任务条的图标态勾选徽标同步收为 16×16，圆角相应收小')
})

test('任务进度条为方角，行内更多按钮为无边框纯文字入口', () => {
  assert.ok(density.includes('.steward-fd-pill .steward-fd-row .steward-fd-actions .steward-fd-btn{border:0;background:transparent}'))
  assert.ok(density.includes('.steward-fd-pill .steward-fd-row .steward-fd-file, .steward-fd-pill .steward-fd-row .steward-fd-file-fill, .steward-fd-pill .steward-fd-row .steward-fd-file-fill[data-status="completed"]{border-radius:0}'))
})

test('顶栏状态计数去边框去底色只留彩色圆点数字，清理始终为无框无底色的 20px 线稿图标', () => {
  assert.match(source, /\.steward-fd-pill \.steward-fd-stat\{[^}]*border:0;[^}]*background:transparent;/)
  for (const kind of ['active', 'done', 'bad']) {
    assert.ok(source.includes(`.steward-fd-pill .steward-fd-stat.is-${kind}{color:var(--steward-`), `缺少 ${kind} 状态色规则`)
  }
  assert.ok(source.includes('.steward-fd-pill .steward-fd-stat.is-active{color:var(--steward-blue);background:transparent}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-stat.is-done{color:var(--steward-green);background:transparent}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-stat.is-bad{color:var(--steward-red);background:transparent}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:0;border-radius:0;background:transparent;'), '各宽度共用透明 20px 线稿图标热区')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear:hover{color:var(--steward-red);background:transparent;border-color:transparent}'), '悬停只换线色，不恢复框和底色')
  assert.doesNotMatch(source, /steward-fd-clear-label/, '清理按钮不再显示文字')
})

test('页脚在「下载管家」前使用透明线稿标识，不铺底色，颜色和尺寸适合 20px 栏高', () => {
  assert.ok(taskBar.includes("className: 'steward-fd-foot-credit'"), '页脚署名应使用独立署名容器')
  assert.match(taskBar, /'任务由'[\s\S]{0,300}className: 'steward-fd-foot-brand'[\s\S]{0,160}className: 'steward-fd-foot-icon', 'aria-hidden': 'true' \}, h\(StewardPanelIcon, \{ size: 15 \}\)[\s\S]{0,80}'下载管家'[\s\S]{0,130}'托管'/, '线稿标识必须是「下载管家」的前置装饰，保留可访问文本顺序')
  assert.doesNotMatch(taskBar, /STEWARD_BRAND_ICON|<img\b|className: 'steward-fd-foot-icon', src:/, '页脚不能继续铺满底色品牌位图，也不能换成 img 贴图')
  const mark = source.slice(source.indexOf('function StewardPanelIcon(props)'), source.indexOf('function StewardSwitch(props)'))
  assert.match(mark, /fill: 'none', stroke: 'currentColor'/, '线稿必须只描边并继承当前色')
  assert.match(mark, /h\('rect', \{ x: 2\.4, y: 8\.4, width: 15\.2, height: 13\.2, rx: 4\.1, fill: 'none', stroke: 'currentColor' \}\)/)
  assert.match(mark, /h\('path', \{ d: 'M9\.9 12v5\.5 M7\.2 14\.8l2\.7 2\.9 2\.7-2\.9', fill: 'none', stroke: 'currentColor'/)
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-credit{display:inline-flex;align-items:center;gap:3px;min-width:0}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-brand{display:inline-flex;align-items:center;gap:4px;color:var(--steward-muted);font-weight:500}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:16px;height:16px;color:var(--steward-blue)}'))
  assert.doesNotMatch(source, /\.steward-fd-pill \.steward-fd-foot-icon\{[^}]*background/, '页脚线稿不能带底色')
})
