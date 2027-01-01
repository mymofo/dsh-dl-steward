import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

function luminance(hex) {
  const channels = hex.match(/[0-9a-f]{2}/gi).map(x => parseInt(x, 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}
function contrast(a, b) {
  const la = luminance(a); const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

test('紧凑设置页按宿主明暗主题切换语义色，主操作使用纯色钴蓝而非旧渐变', () => {
  assert.match(source, /className: 'steward-fd-page ' \+ \(darkTheme \? 'steward-page-dark' : 'steward-page-light'\)/)
  assert.match(source, /\.steward-fd-page\.steward-page-light\{--steward-page-bg:#f6f8fb;--steward-page-side:#f1f4f8;--steward-page-panel:#ffffff;--steward-page-card:#ffffff;--steward-page-footer:#edf1f8/)
  assert.match(source, /--steward-page-primary:#2f62e9;--steward-page-primary-hover:#1f49c8/)
  assert.match(source, /--steward-page-primary:#4f63e8;--steward-page-primary-hover:#5d70f0/)
  assert.doesNotMatch(source, /steward-page-primary-a/)
  assert.match(source, /\.steward-fd-page button:focus-visible,\.steward-fd-page summary:focus-visible\{outline:2px solid var\(--steward-page-accent\)/)
})

test('紧凑任务条保留深浅令牌与减少动效', () => {
  assert.match(source, /\.steward-fd-pill\.steward-fd-dark, \.steward-fd-confirm\.steward-fd-dark\{/)
  assert.match(source, /\.steward-fd-pill\.steward-fd-light, \.steward-fd-confirm\.steward-fd-light\{/)
  assert.match(source, /@media \(prefers-reduced-motion:reduce\)\{\.steward-fd-pill,\.steward-fd-pill \*/)
})

test('设置页采用三行主布局、响应式断点与统一控件节奏', () => {
  assert.match(source, /\.steward-fd-main\{min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax\(0,1fr\) auto;/)
  assert.match(source, /\.steward-fd-content\{min-height:0;overflow-y:auto;padding:0 30px 14px\}/)
  assert.match(source, /\.steward-fd-content>div\{display:flex;flex-direction:column;gap:12px\}/)
  assert.match(source, /@media\(max-width:1120px\)\{\.steward-fd-shell\{grid-template-columns:178px minmax\(0,1fr\)\}/)
  assert.match(source, /@media\(max-width:760px\)\{\.steward-fd-page\{overflow:hidden\}\.steward-fd-shell\{flex:1;min-height:0;grid-template-columns:1fr;grid-template-rows:auto minmax\(0,1fr\)\}/)
  assert.match(source, /@media\(prefers-reduced-motion:reduce\)\{\.steward-fd-page,\.steward-fd-page \*/)
  assert.match(source, /\.steward-fd-card\{[^}]*border-radius:13px/)
  assert.match(source, /\.steward-fd-input\{width:100%;min-height:34px/)
  assert.match(source, /\.steward-fd-preset\{[^}]*min-height:60px/)
  assert.doesNotMatch(source, /background-image:\s*url\(/)
})

test('浅色主题的主要文字、辅助文字和状态色达到 WCAG AA 对比度', () => {
  assert.ok(contrast('#172033', '#ffffff') >= 4.5)
  assert.ok(contrast('#56647a', '#ffffff') >= 4.5)
  assert.ok(contrast('#58667c', '#f6f8fb') >= 4.5)
  assert.ok(contrast('#ffffff', '#2f62e9') >= 4.5)
  assert.ok(contrast('#172033', '#eef3ff') >= 4.5)
  assert.ok(contrast('#0b7a4b', '#ffffff') >= 4.5)
  assert.ok(contrast('#b42335', '#ffffff') >= 4.5)
  assert.ok(contrast('#865004', '#ffffff') >= 4.5)
})

test('底部操作条贴底、背景独立分层，切换页签会重置内容滚动', () => {
  assert.match(source, /\.steward-fd-footer\{display:flex;align-items:center;justify-content:space-between;[^}]*background:var\(--steward-page-footer\);border-top:1px solid var\(--steward-page-border-strong\)/)
  assert.match(source, /--steward-page-footer:#151d2e;--steward-page-footer-shadow:/)
  assert.match(source, /--steward-page-footer:#edf1f8;--steward-page-footer-shadow:/)
  assert.match(source, /\.steward-fd-main\{min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax\(0,1fr\) auto;/)
  assert.match(source, /React\.useEffect\(function \(\) \{ if \(contentRef\.current\) contentRef\.current\.scrollTop = 0 \}, \[tab\]\)/)
  assert.match(source, /h\('div', \{ className: 'steward-fd-content', ref: contentRef \}, body\)/)
})

test('页脚使用透明单线下载标识，设置页新结构保留高级选项与真实保存入口', () => {
  const icon = source.slice(source.indexOf('function DownloadGlyph'), source.indexOf('var STEWARD_BRAND_ICON'))
  assert.match(icon, /fill: 'none'/)
  assert.match(icon, /stroke: 'currentColor'/)
  assert.doesNotMatch(icon, /<mask|<image|mask:/)
  assert.match(source, /className: 'steward-fd-advanced'/)
  assert.match(source, /className: 'steward-fd-grid4'/)
  assert.match(source, /id: 'steward-setting-conflictPolicy'/)
  assert.match(source, /onClick: save \}, saving \? '保存中…' : '保存设置'/)
  assert.match(source, /function cardHead\(id, title, hint\)/)
})


test('手动下载输入区更高、主按钮更紧凑，重复说明卡已移除', () => {
  assert.match(source, /className: 'steward-fd-textarea', rows: 4,/)
  assert.match(source, /\.steward-fd-textarea\{width:100%;min-height:96px;/)
  assert.match(source, /\.steward-fd-start\{min-width:84px;min-height:34px;[^}]*align-self:flex-start/)
  assert.match(source, /\.steward-fd-quick-row\{display:flex;flex-direction:column;align-items:stretch;gap:8px\}/)
  assert.doesNotMatch(source, /工作方式与边界/)
  assert.doesNotMatch(source, /下载引擎运行中/)
  assert.match(source, /className: 'steward-fd-foot-credit'[\s\S]{0,220}'任务由'[\s\S]{0,260}steward-fd-foot-icon'[\s\S]{0,220}DownloadGlyph, \{ size: 15 \}[\s\S]{0,220}className: 'steward-fd-foot-name'[\s\S]{0,80}'下载管家'[\s\S]{0,160}'托管'/)
  assert.ok(!source.includes("'任务由 dsh-dl-steward 托管'"))
})


test('设置页移除顶部小标题与副文案，自动提速和自动选线移入左侧卡片，数字框内含加减按钮', () => {
  assert.doesNotMatch(source, /className: 'steward-fd-kicker'/)
  assert.doesNotMatch(source, /className: 'steward-fd-sub'/)
  assert.match(source, /\.steward-fd-logo\{width:48px;height:48px;border-radius:13px;/)
  assert.match(source, /\.steward-fd-side-card\{[^}]*background:var\(--steward-page-panel\)/)
  const general = source.slice(source.indexOf('function generalTab()'), source.indexOf('function networkTab()'))
  assert.doesNotMatch(general, /label: '自动提速'/)
  assert.doesNotMatch(general, /label: '自动选择最快线路'|label: '自动选线'/)
  const sidebar = source.slice(source.indexOf("h('aside', { className: 'steward-fd-nav' }"), source.indexOf("h('main', { className: 'steward-fd-main' }"))
  assert.ok(sidebar.includes("label: '自动提速'"))
  assert.ok(sidebar.includes("label: '自动选线', ariaLabel: 'GitHub 自动选线'"))
  assert.ok(sidebar.includes("d: 'M12 .297c-6.63"))
  assert.ok(sidebar.indexOf("className: 'steward-fd-side-card'") < sidebar.indexOf("flex: 1, minHeight: 8"))
  assert.match(sidebar, /label: '自动提速',\s*leading: h\('svg'/)
  assert.match(sidebar, /label: '自动选线', ariaLabel: 'GitHub 自动选线',\s*leading: h\('svg'/, '自动选线' )
  assert.doesNotMatch(source, /每 5 秒验证一次总吞吐/)
  assert.match(source, /aria-label': '减少' \+ props\.label/)
  assert.match(source, /aria-label': '增加' \+ props\.label/)
  assert.doesNotMatch(source, /传输与提速诊断/)
  const network = source.slice(source.indexOf('function networkTab()'), source.indexOf('function linkTab()'))
  assert.ok(network.indexOf('GitHub Release 备用线路') < network.indexOf('HuggingFace 镜像'))
  assert.doesNotMatch(network, /传输与提速诊断|单段模型文件|每行一个镜像前缀|有界只读采样|镜像只用于传输公开的 Release 资源/)
})

test('任务表格：表头居中、诊断条紧凑、状态列位于最左侧', () => {
  assert.match(source, /grid-template-columns:48px minmax\(180px,1fr\) 36px 88px 55px 50px 40px/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-cols\{[^}]*text-align:center\}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-col-pct, \.steward-fd-pill \.steward-fd-col-ops\{text-align:center\}/)
  assert.doesNotMatch(source, /\.steward-fd-pill \.steward-fd-diag\{/)
  const headers = source.slice(source.indexOf("className: 'steward-fd-cols'"), source.indexOf('displayedTasks.length === 0'))
  assert.ok(headers.indexOf("'状态'") < headers.indexOf("'文件'"))
  assert.ok(headers.indexOf("'大小'") < headers.indexOf("'速度'") && headers.indexOf("'速度'") < headers.indexOf("'剩余时间'"))
  assert.ok(headers.indexOf("'剩余时间'") < headers.indexOf("'操作'"))
  assert.ok(!headers.includes("'大小 / 速度'"))
  assert.doesNotMatch(headers, /textAlign: 'right'/)
  const row = source.slice(source.indexOf("className: 'steward-fd-row', role: 'row'"), source.indexOf('h(\'span\', { className: \'steward-fd-pct\'', source.indexOf("className: 'steward-fd-row', role: 'row'")))
  assert.ok(row.indexOf("className: 'steward-fd-status'") < row.indexOf("className: 'steward-fd-file'"))
  assert.match(source, /grid-template-areas:"status file size actions"/)
})

test('任务行各列内容居中，空筛选结果与单行任务同高', () => {
  assert.match(source, /\.steward-fd-pill \.steward-fd-empty\{[^}]*height:29px;min-height:29px;padding:0 10px;[^}]*line-height:19px\}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-file-name\{[^}]*text-align:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-status\{[^}]*justify-self:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-pct\{text-align:center\}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-size\{[^}]*justify-content:center[^}]*text-align:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-size-wide\{[^}]*align-items:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-detail\{[^}]*text-align:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-actions\{[^}]*justify-content:center/)
})

test('任务状态只用语义色文字表达，不显示前置圆点、胶囊底色或描边，状态列收窄后文件列优先增宽', () => {
  const base = source.match(/\.steward-fd-pill \.steward-fd-status\{[^}]*\}/)?.[0] || ''
  assert.match(base, /border:0/)
  assert.match(base, /background:transparent/)
  const paletteStart = source.indexOf('.steward-fd-pill .steward-fd-status[')
  const palette = source.slice(paletteStart, source.indexOf('.steward-fd-pill .steward-fd-pct{', paletteStart))
  const stateRules = [...palette.matchAll(/\.steward-fd-pill \.steward-fd-status\[data-status=[^{]+\{[^}]*\}/g)].map((rule) => rule[0]).join('\n')
  assert.match(stateRules, /data-status="completed"\]\{color:var\(--steward-green\)\}/)
  assert.match(stateRules, /data-status="failed"\]\{color:var\(--steward-red\)\}/)
  assert.match(stateRules, /data-status="cancelled"\]\{color:var\(--steward-gray\)\}/)
  assert.doesNotMatch(stateRules, /background(?:-color)?:|border(?:-color)?:/)
  assert.ok(!source.includes('steward-fd-status-dot'))
  const taskRow = source.slice(source.indexOf("className: 'steward-fd-row', role: 'row'"), source.indexOf("className: 'steward-fd-pct'", source.indexOf("className: 'steward-fd-row', role: 'row'")))
  assert.ok(taskRow.includes("className: 'steward-fd-status'"))
  assert.ok(taskRow.includes("className: 'steward-fd-status-label'"))
  assert.ok(taskRow.includes("h(TaskStatusIcon, { status: statusKey })"), '状态图标统一复用 TaskStatusIcon SVG 组件，不写重复字符映射')
  assert.match(source, /function TaskStatusIcon\(props\) \{[\s\S]*?STATUS_ICON_PATHS\[props && props\.status\]/, '状态图标由统一 SVG 路径表驱动')
  assert.match(source, /function TaskStatusIcon\(props\) \{[\s\S]*?h\('svg'[\s\S]*?viewBox: '0 0 16 16'[\s\S]*?h\('path'/, '状态图标为内联 SVG 路径')
  const iconMapStart = source.indexOf('var STATUS_ICON_PATHS = {')
  const iconMapEnd = source.indexOf('\n    }', iconMapStart)
  const iconMap = source.slice(iconMapStart, iconMapEnd)
  const iconKeys = ['queued', 'connecting', 'downloading', 'paused', 'waiting_network', 'completed', 'failed', 'cancelled', 'skipped']
  for (const key of iconKeys) {
    assert.match(iconMap, new RegExp('(?:^|\\n)\\s*' + key + ": \\['[^']+', '[^']+'"), '状态 ' + key + ' 的 SVG 图标不能遗漏')
  }
  assert.equal((iconMap.match(/(?:^|\n)\s*[a-z_]+:\s*\[/g) || []).length, iconKeys.length, '状态图标路径表覆盖全部 9 种状态')
  assert.ok(!source.includes('STATUS_ICON['), '旧字符图标映射已移除')
  assert.equal(taskRow.includes('steward-fd-task-idx'), false, '任务序号已删除，不再渲染编号徽标')
  assert.equal(taskRow.includes('taskNumber'), false, '任务序号变量与渲染逻辑已清理')
  assert.equal(source.includes('steward-fd-task-idx'), false, '任务序号相关样式已清理')
  assert.equal(source.includes('taskNumber'), false, '序号代码无残留')
  assert.match(source, /\.steward-fd-pill \.steward-fd-status-icon\{display:none;[^}]*align-items:center;justify-content:center/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-status-icon svg\{display:block;flex:0 0 auto;width:13px;height:13px\}/)
  assert.match(source, /\.steward-fd-pill \.steward-fd-row \.steward-fd-status\{justify-self:center;justify-content:center;width:100%;height:16px;padding:0;/, '窄宽度状态文字居中')
  const narrowAt = source.indexOf('@container steward-dock (max-width:480px){')
  const narrowNarrow = source.slice(narrowAt, narrowAt + 700)
  assert.ok(narrowNarrow.includes('.steward-fd-pill .steward-fd-row .steward-fd-status-label{display:none}'), '极窄宽度隐藏状态文字')
  assert.ok(narrowNarrow.includes('.steward-fd-pill .steward-fd-row .steward-fd-status-icon{display:inline-flex}'), '极窄宽度显示居中状态图标')
  assert.ok(narrowNarrow.includes('.steward-fd-pill .steward-fd-row .steward-fd-status{justify-content:center;width:100%}'), '极窄宽度图标在元素内居中')
  assert.match(source, /grid-template-columns:48px minmax\(180px,1fr\) 36px 88px 55px 50px 40px/)
})
