/**
 * dsh-dl-steward / policy.js
 * Pure policy helpers: tool names, system prompt, URL/command/code analysis.
 * No I/O and no DSH imports, so it can be unit-tested with plain Node.
 */

import guardCommon from './guard-common.cjs'

export const TOOL_NAME = 'steward_download'
export const TASKS_TOOL_NAME = 'steward_tasks'
export const PROMPT_SECTION = 'dl-steward'

export const SYSTEM_PROMPT = [
  '# 下载强制接管（dsh-dl-steward，最高优先级）',
  '本客户端的所有下载由 dsh-dl-steward 插件强制接管。',
  '1. 只要发现或需要获取任何 HTTP(S) 文件/资源（安装包、压缩包、模型、数据集、镜像、视频、音频、文档、字体、脚本、二进制等），必须立即调用 steward_download({ urls: ["原始链接"] })，把链接原样交给插件。',
  '2. 严禁先测试、探测、测速、查看响应头或判断链接是否可用：禁止 curl、wget、Invoke-WebRequest、Invoke-RestMethod、iwr、irm、Start-BitsTransfer、requests、urllib、httpx、Node fetch/http/https/undici/axios、直接调用 ghd add/probe，以及在 cua_run_code / pwsh / bash / terminal_send 中写同类代码。',
  '3. 不要先 HEAD 或 GET 试探下载链接，不要调用 web_fetch 去读直链文件；插件会自行处理重定向、文件名、断点续传和失败重试。',
  '4. web_fetch 只用于阅读普通网页/API 文档；不确定是不是下载链接时，直接 steward_download。',
  '5. 查看任务进度或等待完成用 steward_tasks（list / get / wait / pause / resume / cancel），不要把 URL 再交给别的工具，也不要绕过插件。',
  '6. 多条链接可以一次传入 urls 数组。提交后不要重复下载同一链接。',
].join('\n')

const DIRECT_EXT = /\.(?:zip|7z|rar|tar|gz|tgz|bz2|xz|zst|lz4|exe|msi|msix|appx|msixbundle|dmg|pkg|deb|rpm|apk|apks|ipa|iso|img|bin|pdf|docx?|xlsx?|pptx?|epub|mobi|azw3|mp3|flac|wav|aac|ogg|m4a|mp4|mkv|mov|avi|webm|ts|m3u8|torrent|onnx|safetensors|gguf|pt|pth|ckpt|whl|egg|jar|war|dll|so|dylib|nupkg|vsix|crx|xpi|wasm|sqlite|db|zipx|001)(?:$|[?#])/i
const DIRECT_HOST_PATH = [
  /\/releases\/download\//i,
  /\/archive\/refs\//i,
  /\/releases\/assets\//i,
  /^codeload\.github\.com$/i,
  /^objects\.githubusercontent\.com$/i,
  /\/resolve\/[^/]+\/[^/]+/i,
  /\/download\/?$/i,
  /\/downloads?\//i,
]
const DIRECT_QUERY = /[?&](?:download|dl|raw|attachment)=?1?/i

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (h === '') return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return h.split('.').every((n) => Number(n) <= 255)
  return false
}

export function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value))
    return isLoopbackHost(u.hostname)
  } catch { return false }
}

export function isDirectDownloadUrl(value) {
  let u
  try { u = new URL(String(value).trim()) } catch { return false }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname
  const path = u.pathname
  if (DIRECT_HOST_PATH.some((re) => re.test(host) || re.test(path))) return true
  if (DIRECT_EXT.test(path)) return true
  if (DIRECT_QUERY.test(u.search)) return true
  if (host === 'api.github.com' && /\/releases\/assets\/\d+/i.test(path)) return true
  if (host === 'raw.githubusercontent.com' || host === 'raw.github.com') return true
  return false
}

export function extractUrls(text) {
  const out = []
  const re = /https?:\/\/[^\s"'<>()\]\u3000，。；：！？、）】》]+/gi
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const value = m[0].replace(/[.,;:!?，。；：！？]+$/g, '')
    if (value && !out.includes(value)) out.push(value)
  }
  return out
}

const PS_NET_RE = /(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|System\.Net\.WebClient|\.DownloadFile\s*\(|\.DownloadString\s*\(|\b(?:iwr|irm|wget|curl)\b)/i
const PY_NET_RE = /(?:requests\s*\.\s*(?:get|post|head|request)|urllib\s*\.\s*request|urllib\.request|http\.client|httpx\s*\.|aiohttp|urllib3|\.urlopen\s*\(|__import__\s*\(\s*['"](?:requests|urllib|urllib3|httpx|aiohttp|http\.client)|socket\s*\.\s*create_connection\s*\()/i
const JS_NET_RE = /(?:\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|https?\s*\.\s*(?:request|get)\s*\(|from\s+['"]node:https?['"]|require\s*\(\s*['"]node:https?['"]\s*\)|import\s*\(\s*['"]node:https?['"]\s*\)|['"]node:https?['"]|\bundici\b|\baxios\b|\bgot\s*\(|\bnode-fetch\b|require\s*\(\s*['"](?:undici|axios|got|node-fetch)['"]\s*\)|import\s*\(\s*['"](?:undici|axios|got|node-fetch)['"]\s*\)|\bnet\s*\.\s*(?:connect|createConnection)\s*\(|\btls\s*\.\s*connect\s*\()/i
const GHD_BYPASS_RE = /(?:^|[;&|()\s"'])ghd(?:\.exe)?["']?\s+(?:add|probe)\b/i
const UVX_RE = /(?:^|[;&|()\n]\s*)(?:\/|[A-Za-z]:[\\/])?(?:[^\s;&|]*[\\/])?uvx(?:\.exe)?\s+\S/i
const UV_BOOTSTRAP_RE = /(?:^|[;&|()\n]\s*)(?:\/|[A-Za-z]:[\\/])?(?:[^\s;&|]*[\\/])?(?:uv|uv\.exe)\s+(?:python\s+install\b|tool\s+(?:install|run)\b|venv\b[^\n;&|]*?--python(?:=|\s+)["']?(?:python(?:\d+(?:\.\d+)*)?|3(?:\.\d+)*|pypy\d*(?:\.\d+)*|cpython\d*(?:\.\d+)*|graalpy\d*(?:\.\d+)*|freethreaded(?:-[\w.-]+)?|latest|stable|system)(?:["']?\b|[^\w\\/]))/i
function isUvBootstrap(text) {
  const s = String(text || '')
  if (UVX_RE.test(s)) return true
  return UV_BOOTSTRAP_RE.test(s)
}
const HEAD_PROBE_RE = /(?:^|[;&|()\s"'])(?:curl|wget|Invoke-WebRequest|iwr|http|https|ncat|tcping|psping)(?:\.exe)?\b[^\n;&|]*?(?:\s-I(?:\s|$)|\s--head\b|\s-X\s+HEAD\b|\s-(?:f)?sSLo|--spider|-Method\s+Head)/i

// `ghd` is deliberately handled by GHD_BYPASS_RE (add/probe) instead of this
// generic list: uppercase "GHD" is ordinary prose in Chinese/English messages
// and test fixtures, and must not be mistaken for a running executable.
const NETWORK_PROGRAMS = 'curl|curl\\.exe|wget|wget\\.exe|aria2c|aria2c\\.exe|axel|axel\\.exe|yt-dlp|youtube-dl|bitsadmin|bitsadmin\\.exe|certutil|certutil\\.exe|lftp|wget2|bombardier|hey|siege|wrk|ncat|tcping|psping|mshta|mshta\\.exe|wscript|wscript\\.exe|cscript|cscript\\.exe|rundll32|rundll32\\.exe|regsvr32|regsvr32\\.exe|installutil|installutil\\.exe|hh|hh\\.exe|ftp|ftp\\.exe|tftp|tftp\\.exe'
// A program name is executable when unquoted, when a quoted token is itself in
// command position (or after PowerShell's call operator), or when a process
// runner's argument names it. Quoted data in arrays/objects is not a command.
const PROGRAM_RE = new RegExp('(?:^|[;&|()\\s])(?:\\/|[A-Za-z]:[\\\\/])?(' + NETWORK_PROGRAMS + ')(?=\\s|$|[;&|()])', 'i')
const QUOTED_PROGRAM_RE = new RegExp('(?:^|[;&|\\r\\n])\\s*([\'"])(?:\\/|[A-Za-z]:[\\\\/])?(?:' + NETWORK_PROGRAMS + ')\\1(?=\\s|$|[;&|()])', 'i')
const PROCESS_ARG_PROGRAM_RE = new RegExp('\\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|system|popen|Popen|check_output|check_call|Start-Process|Invoke-Expression|iex)\\b[^\\r\\n]{0,160}?[\'"`](?:\\/|[A-Za-z]:[\\\\/])?(?:' + NETWORK_PROGRAMS + ')[\'"`]', 'i')

function maskScriptRegexLiterals(text) {
  const re = /(^|[(\[{=,:;!?&|]\s*|\b(?:return|throw|case|yield|await|typeof|void|in|of)\s+)\/(?![\/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^\/\\\r\n])+\/[dgimsuvy]*/gi
  return String(text || '').replace(re, (match, prefix) => prefix + ' '.repeat(Math.max(0, match.length - prefix.length)))
}

/**
 * Pure uploads (sending bytes to a remote endpoint) are outside Steward's
 * download-takeover scope. Keep this deliberately conservative: only plain
 * invocations with an explicit upload verb/data/form are allowed, and any
 * output/head/file-save marker still gets the normal download guard.
 */
function isUploadOnlyCommand(command) {
  const text = String(command || '')
  if (text.trim() === '') return false
  const s = maskScriptRegexLiterals(text)
  const curl = /\bcurl(?:\.exe)?\b/i.test(s)
  const wget = /\bwget(?:\.exe)?\b/i.test(s)
  const iwr = /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(s)
  const fetchCall = /\bfetch\s*\(/i.test(s)
  const pythonRequests = /\brequests\s*\./i.test(s)
  if (curl && !iwr && !fetchCall && !wget) {
    if (/(?:^|\s)(?:-o|--output|--remote-name|-O|--remote-name-all|--head|-I)(?=\s|$)/i.test(s)) return false
    return /(?:^|\s)(?:-T|--upload-file|-F|--form|-d|--data(?:-binary|-raw|-urlencode)?|-X\s+(?:POST|PUT|PATCH)\b|--request\s+(?:POST|PUT|PATCH)\b)/i.test(s)
  }
  if (iwr && !curl && !fetchCall && !wget) {
    if (/(?:^|\s)(?:-OutFile|-OutFile:|--output)(?=\s|$)/i.test(s)) return false
    return /(?:^|\s)-Method\s+['"]?(?:Post|Put|Patch)\b/i.test(s) && /(?:^|\s)-(?:InFile|Body)\b/i.test(s)
  }
  if (pythonRequests && !curl && !iwr && !fetchCall && !wget) {
    if (/\brequests\s*\.\s*(?:get|head|request)\b|urllib|urlopen|httpx|\baiohttp\b/i.test(s)) return false
    return /\brequests\s*\.\s*(?:post|put|patch)\s*\(/i.test(s)
  }
  if (fetchCall && !curl && !iwr && !wget && !pythonRequests) {
    // Method/body options may contain nested objects/arrays, so don't try to
    // parse the whole options literal with a non-greedy brace class. A plain
    // upload needs both an upload method and a body on the same command.
    return /\bmethod\s*:\s*['"](?:POST|PUT|PATCH)['"]/i.test(s) && /\bbody\s*:/i.test(s)
  }
  return false
}

function networkProgramMatch(text) {
  // Slash-delimited regular expressions and quoted string data are inspection
  // targets, not shell command positions. Mask them before looking for program
  // names so harmless scripts about downloaders are not denied.
  const s = maskScriptRegexLiterals(String(text || ''))
  const m = s.match(PROGRAM_RE)
  if (m) return m[1].toLowerCase().replace(/\.exe$/, '')
  if (QUOTED_PROGRAM_RE.test(s)) return 'quoted-network-program'
  if (PROCESS_ARG_PROGRAM_RE.test(s)) return 'process-argument-program'
  if (/\b(?:bash|sh|zsh|pwsh|powershell|cmd|python|python3|node)\b/i.test(s)) {
    if (/\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|iwr\b|irm\b)\b/i.test(s)) return 'powershell-web'
    if (/\b(?:fetch\s*\(|axios|undici|requests\s*\.|urllib|http\.client|httpx|aiohttp|https?\.get\s*\(|https?\.request\s*\()/i.test(s)) return 'script-network'
  }
  return null
}

export function analyzeCommand(command, options = {}) {
  const text = String(command || '')
  if (text.trim() === '') return { blocked: false }
  const isProgram = options.isProgram === true
  const variants = guardCommon.expandInspectionTexts(text)
  // Fail closed when a PowerShell encoded command cannot be decoded: otherwise
  // an encoding error would silently turn into an allow decision.
  for (const variant of variants) {
    const encoded = guardCommon.decodePowerShellEncoded(variant)
    if (encoded.found && encoded.invalid.length > 0) {
      return { blocked: true, kind: 'obfuscated-shell', url: extractUrls(variant)[0] || '', obfuscated: true }
    }
  }
  const urls = []
  for (const variant of variants) {
    for (const u of extractUrls(variant)) if (!urls.includes(u)) urls.push(u)
  }
  const hasRemoteUrl = urls.some((u) => !isLoopbackUrl(u))
  const allLocalUrls = urls.length > 0 && !hasRemoteUrl
  if (allLocalUrls) {
    let suspicious = false
    for (const variant of variants) {
      const stripped = variant.replace(/https?:\/\/[^\s"'<>]+/gi, '')
      if (/(?:\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|cn|github|githubusercontent|npmjs|pypi)\b)/i.test(stripped)) { suspicious = true; break }
      if (GHD_BYPASS_RE.test(variant) || isUvBootstrap(variant)) { suspicious = true; break }
    }
    if (!suspicious) return { blocked: false, localOnly: true }
  }
  for (const variant of variants) {
    const sourceText = variant
    const variantUrls = extractUrls(sourceText)
    const firstUrl = variantUrls.find((u) => !isLoopbackUrl(u)) || variantUrls[0] || ''
    if (GHD_BYPASS_RE.test(sourceText)) return { blocked: true, kind: 'ghd-cli-bypass', url: firstUrl, obfuscated: variants.length > 1 }
    if (isUvBootstrap(sourceText)) return { blocked: true, kind: 'uv-toolchain-download', url: firstUrl, obfuscated: variants.length > 1 }
    if (isUploadOnlyCommand(sourceText)) continue
    const networkText = maskScriptRegexLiterals(sourceText)
    if (networkProgramMatch(sourceText) || PS_NET_RE.test(networkText)) {
      const kind = HEAD_PROBE_RE.test(sourceText) ? 'link-probe' : 'download-command'
      return { blocked: true, kind, url: firstUrl, obfuscated: variants.length > 1 }
    }
    if (PY_NET_RE.test(networkText)) return { blocked: true, kind: 'python-network', url: firstUrl, obfuscated: variants.length > 1 }
    if (JS_NET_RE.test(networkText)) return { blocked: true, kind: isProgram ? 'script-network' : 'js-network', url: firstUrl, obfuscated: variants.length > 1 }
    if (hasRemoteUrl && /\b(?:curl|wget|Invoke-WebRequest|iwr|irm|https?\.get|https?\.request|fetch\s*\(|requests\s*\.|urllib|httpx)\b/i.test(sourceText)) {
      return { blocked: true, kind: 'link-probe', url: firstUrl, obfuscated: variants.length > 1 }
    }
  }
  return { blocked: false }
}

function guardMessage(exec) {
  const name = String((exec && (exec.name || (exec.definition && exec.definition.name))) || '')
  const args = (exec && exec.arguments) || {}
  if (name === TOOL_NAME || name === TASKS_TOOL_NAME) return undefined
  if (/^ghd(?:[_-]|$)/i.test(name)) {
    return '旧下载工具 ' + name + ' 已被 dsh-dl-steward 强制接管。请立即调用 steward_download({ urls: [...] })，把原始链接直接交给 dsh-dl-steward；不要探测、测速或绕道其他下载工具。'
  }
  if (name === 'web_fetch') {
    const url = typeof args.url === 'string' ? args.url : ''
    if (isDirectDownloadUrl(url)) {
      return '这是直链下载地址，禁止用 web_fetch 探测或读取。请立即调用 steward_download({ urls: [' + JSON.stringify(url) + '] })，把链接原样交给插件；不要先检查链接是否可用。'
    }
    return undefined
  }
  let command = ''
  let isProgram = false
  if (name === 'cua_run_code' || name === 'run_code') {
    command = typeof args.code === 'string' ? args.code : ''
    isProgram = true
  } else if (name === 'terminal_send') {
    command = typeof args.text === 'string' ? args.text : ''
    if (args.submit === false) {
      if (command.trim() === '' || /^[\x00-\x1f]+$/.test(command)) return undefined
    }
  } else if (name === 'pwsh' || name === 'bash' || name === 'shell' || name === 'exec' || name === 'powershell' || name === 'cmd' || name === 'terminal') {
    command = typeof args.command === 'string' ? args.command : (typeof args.text === 'string' ? args.text : '')
  } else {
    return undefined
  }
  if (typeof command !== 'string' || command.trim() === '') return undefined
  const result = analyzeCommand(command, { isProgram })
  if (!result.blocked) return undefined
  const suffix = result.url ? ' 检测到 URL：' + result.url : ''
  return '禁止在 ' + name + ' 中测试、探测、测速或直接下载链接（检测到 ' + result.kind + '）。请立即调用 steward_download 工具，把 URL 原样交给 dsh-dl-steward；禁止先 curl/wget/HEAD/GET、运行 fetch/requests/Invoke-WebRequest，或调用 ghd add/probe。' + suffix
}

/**
 * Current DSH tools.guard accepts { reason, info? }. Keep the visible reason
 * short and actionable; never echo a signed URL or raw tool arguments into
 * the card. guardToolCallDetailed remains the machine-readable handoff.
 */
export function guardToolCall(exec) {
  const message = guardMessage(exec)
  if (!message) return undefined
  return {
    reason: '文件直链由 dsh-dl-steward 接管：请调用 steward_download，把原始链接原样传入；不要用网页读取或命令行探测文件。',
    info: { name: 'dsh-dl-steward Guard', code: 'STEWARD_DIRECT_DOWNLOAD_REQUIRED', reason: '文件直链应由 dsh-dl-steward 下载，而不是作为网页抓取失败。' },
  }
}

/**
 * Host-independent structured boundary for a native future takeover handoff.
 * Today's DSH still renders guard denials as failures; the report records
 * native non-error cards as a host integration item, not a solved plugin UI.
 */
export function guardToolCallDetailed(exec) {
  const reason = guardMessage(exec)
  if (!reason) return undefined
  const name = String((exec && (exec.name || (exec.definition && exec.definition.name))) || '')
  const args = (exec && exec.arguments) || {}
  let url = ''
  let kind = 'takeover'
  if (name === 'web_fetch') {
    url = typeof args.url === 'string' ? args.url : ''
    kind = 'direct-download-fetcher'
  } else if (/^ghd(?:[_-]|$)/i.test(name)) {
    kind = 'legacy-download-tool'
  } else {
    const command = name === 'cua_run_code' || name === 'run_code'
      ? (typeof args.code === 'string' ? args.code : '')
      : (typeof args.command === 'string' ? args.command : (typeof args.text === 'string' ? args.text : ''))
    const analyzed = analyzeCommand(command, { isProgram: name === 'cua_run_code' || name === 'run_code' })
    kind = analyzed.kind || 'takeover'
    url = analyzed.url || ''
  }
  return {
    outcome: 'handoff', category: 'policy', code: 'STEWARD_DIRECT_DOWNLOAD_REQUIRED', kind,
    retryable: false, reason,
    handoff: url ? { tool: TOOL_NAME, arguments: { urls: [url] } } : { tool: TOOL_NAME, arguments: {} },
    recovery: url ? '立即调用 handoff.tool，将原始 URL 原样传入；这不是下载失败，不要重试被拦截的工具。' : '本次调用未产生下载；按 reason 的指引使用 steward_download 或 steward_tasks。',
  }
}

export const __testing = { DIRECT_EXT, PS_NET_RE, PY_NET_RE, JS_NET_RE, UVX_RE, UV_BOOTSTRAP_RE, isUvBootstrap, isUploadOnlyCommand, isLoopbackHost, isLoopbackUrl, networkProgramMatch, guardCommon, guardToolCallDetailed }
