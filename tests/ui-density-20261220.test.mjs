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
  assert.ok(source.includes('.steward-fd-pill .steward-fd-row .steward-fd-status{height:16px;padding:0;gap:0;line-height:1}'), '宽任务条的状态只剩纯文字，收紧到 16px 高且不占无效内边距')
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
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear, .steward-fd-pill .steward-fd-cleanup-used{display:inline-flex;align-items:center;justify-content:center;gap:0;flex:0 0 auto;width:20px;min-width:20px;height:20px;margin:0;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--steward-muted);'), '各宽度共用 20px 图标按钮热区')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-clear:hover{color:var(--steward-text);background:var(--steward-control-bg);border-color:var(--steward-control-border)}'), '清任务记录悬停保持中性色')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-cleanup-used{color:var(--steward-red)}'), '清理已使用文件使用红色图标')
  assert.doesNotMatch(source, /steward-fd-clear-label/, '按钮不再显示文字')
})

test('页脚使用清晰的透明单线下载图标，极窄宽度下完整保留品牌署名', () => {
  assert.ok(taskBar.includes("className: 'steward-fd-foot-credit'"), '页脚署名应使用独立署名容器')
  assert.match(taskBar, /steward-fd-foot-prefix' \}, '任务由'\)[\s\S]{0,300}className: 'steward-fd-foot-brand'[\s\S]{0,160}className: 'steward-fd-foot-icon', 'aria-hidden': 'true' \}, h\(DownloadGlyph, \{ size: 15 \}\)[\s\S]{0,180}className: 'steward-fd-foot-name' \}, '下载管家'\)[\s\S]{0,160}steward-fd-foot-suffix' \}, '托管'\)/, '单线下载标识必须是「下载管家」的前置装饰，保留可访问文本顺序')
  assert.doesNotMatch(taskBar, /STEWARD_BRAND_ICON|<img\b|className: 'steward-fd-foot-icon', src:/, '页脚不能继续铺满底色品牌位图，也不能换成 img 贴图')
  const mark = source.slice(source.indexOf('function DownloadGlyph(props)'), source.indexOf('var STEWARD_BRAND_ICON'))
  assert.match(mark, /fill: 'none', stroke: 'currentColor'/, '线稿必须只描边并继承当前色')
  assert.match(mark, /三张向右上错位的圆角卡片/)
  assert.match(mark, /strokeWidth: 1\.8/)
  assert.equal((mark.match(/h\('path', \{ d: /g) || []).length, 4, '两层后片各一条露出的轮廓，前片和下载箭头各一条，不用填充和遮罩')
  assert.match(mark, /M4\.53 5\.93A3\.69 3\.69 0 0 1 8\.22 2\.24H19\.3/)
  assert.match(mark, /M2\.77 9\.075A3\.69 3\.69 0 0 1 6\.46 5\.385H17\.54/)
  assert.match(mark, /M4\.7 8\.5H15\.77A3\.7 3\.7 0 0 1 19\.47 12\.2V18\.05/)
  assert.match(mark, /M10\.23 12\.08V16\.5M7\.25 14\.25L10\.23 17\.35L13\.21 14\.25/)
  assert.ok(!source.includes('StewardPanelIcon'), '不再保留或引用在 15px 下发糊的叠层蒙版图标')
  assert.match(source, /name: 'sidebar\.panellist',[\s\S]{0,180}\}, DownloadGlyph\)/, '侧栏入口也复用同一透明单线图标，不能引用已删除的旧组件')
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-credit{display:inline-flex;align-items:center;gap:3px;flex:0 0 auto;min-width:0;white-space:nowrap}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-brand{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;color:var(--steward-muted);font-weight:500}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:16px;overflow:hidden;color:var(--steward-blue)}'))
  assert.ok(source.includes('.steward-fd-pill .steward-fd-foot-icon svg{display:block;flex:0 0 auto;width:16px;height:16px}'))
  assert.doesNotMatch(source, /\.steward-fd-pill \.steward-fd-foot-icon\{[^}]*background/, '页脚线稿不能带底色')
  assert.match(source, /@container steward-dock \(max-width:220px\)\{\s*\.steward-fd-pill \.steward-fd-foot-right\{display:none\}/, '不给版本号留残余宽度，避免半截数字')
  assert.match(source, /@container steward-dock \(max-width:150px\)\{[\s\S]{0,220}\.steward-fd-pill \.steward-fd-foot-affix\{display:none\}/, '极窄宽度只留下品牌图标与「下载管家」，不能截断文字或挤压图标')
})
