/**
 * dsh-dl-steward / policy.js
 * Pure policy helpers: tool names, system prompt, URL/command/code analysis.
 * No I/O and no DSH imports, so it can be unit-tested with plain Node.
 */

import guardCommon from './guard-common.cjs'

export const TOOL_NAME = 'steward_download'
export const TASKS_TOOL_NAME = 'steward_tasks'
export const LOCAL_HTTP_TOOL_NAME = 'steward_local_http'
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
  '7. 只有读取本机回环地址（127.0.0.1 / localhost / ::1）上的普通 HTTP(S) API 或页面时，用 steward_local_http({ url })。它仅支持只读 GET、不接受请求体，不是下载器：不写文件、只跟随回环内不降级的安全重定向，二进制/附件响应会被拒绝。任何远程访问、文件下载仍只能用 steward_download；不要用本机工具绕道抓取远程内容。',
].join('\n')

const DIRECT_EXT = /\.(?:zip|7z|rar|tar|gz|tgz|bz2|xz|zst|lz4|exe|msi|msix|appx|msixbundle|dmg|pkg|deb|rpm|apk|apks|ipa|iso|img|bin|pdf|docx?|xlsx?|pptx?|epub|mobi|azw3|mp3|flac|wav|aac|ogg|m4a|mp4|mkv|mov|avi|webm|m3u8|torrent|onnx|safetensors|gguf|pt|pth|ckpt|whl|egg|jar|war|dll|so|dylib|nupkg|vsix|crx|xpi|wasm|sqlite|db|zipx|001|parquet|parq|arrow|feather|npy|npz|h5|hdf5|pb|tflite|msgpack|mdb|accdb|bak|dump|bundle|dat|model|weights)(?:$|[?#])/i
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
const DIRECT_QUERY_KEYS = new Set(['download', 'dl', 'raw', 'attachment'])
const RESOURCE_QUERY_KEYS = new Set([
  'file', 'files', 'filename', 'path', 'key', 'object', 'objectkey', 'artifact', 'artifacts',
  'bucket', 'blob', 'asset', 'assets', 'export',
])
const SIGNED_QUERY_KEYS = new Set([
  'token', 'sig', 'signature', 'x-amz-signature', 'x-amz-credential', 'x-goog-signature',
  'x-goog-credential', 'sas', 'expires', 'exp', 'policy',
])
const DIRECT_PATH_HINT = /\/(?:api\/)?(?:artifacts?|blobs?|objects?|attachments?|downloads?|dataset|datasets|model-assets)(?:\/|$)/i
const AFFIRMATIVE_QUERY_VALUES = new Set(['', '1', 'true', 'yes', 'on'])
const RAW_GITHUB_HOSTS = new Set(['raw.githubusercontent.com', 'raw.github.com'])

// Raw GitHub URLs are both an attachment channel and the normal way to read a
// repository's source/docs. Only known plain-text formats pass through as
// reading material; unknown formats and every binary stay on the download path.
// The allowlist deliberately excludes images, SVG, archives, fonts, models,
// media and office documents even when their bytes happen to be textual.
const RAW_TEXT_EXTENSIONS = new Set([
  // Docs and prose
  'md', 'markdown', 'mdx', 'rst', 'rest', 'txt', 'text', 'adoc', 'asciidoc', 'org', 'tex', 'bib',
  // Web source and styles
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'astro',
  'hbs', 'handlebars', 'mustache', 'ejs', 'pug', 'jade', 'twig', 'liquid', 'njk', 'jinja', 'j2',
  // Config and structured text
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'config',
  'properties', 'props', 'env', 'xml', 'xsl', 'xslt', 'xsd', 'csv', 'tsv', 'lock', 'ipynb',
  // General-purpose source
  'py', 'pyi', 'pyw', 'rb', 'erb', 'php', 'phtml', 'java', 'kt', 'kts', 'groovy', 'gradle', 'scala', 'sc',
  'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'fs', 'fsx', 'fsi', 'vb', 'swift',
  'm', 'mm', 'dart', 'lua', 'pl', 'pm', 't', 'r', 'rmd', 'jl', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs',
  'cljc', 'edn', 'hs', 'lhs', 'ml', 'mli', 'sol', 'zig', 'nim', 'cr', 'prisma', 'proto', 'graphql', 'gql',
  'sql', 'tf', 'tfvars', 'hcl', 'nix', 'cmake', 'mk',
  // Shells and query/bootstrap scripts (read as text, never executed by web_fetch)
  'sh', 'bash', 'zsh', 'fish', 'csh', 'ksh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd',
])

// Repositories commonly carry extensionless (or dot-prefixed) plain-text files.
const RAW_TEXT_NAMES = new Set([
  'license', 'licence', 'copying', 'notice', 'readme', 'changelog', 'changes', 'authors', 'contributors', 'maintainers',
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'vagrantfile', 'rakefile', 'gemfile', 'procfile',
  'justfile', 'brewfile', 'codeowners', 'owners', '.gitignore', '.gitattributes', '.gitmodules', '.dockerignore',
  '.editorconfig', '.npmrc', '.nvmrc', '.yarnrc', '.prettierrc', '.babelrc', '.eslintrc', '.mailmap',
  '.clang-format', '.clang-tidy', '.helmignore',
])

function hasAffirmativeDownloadQuery(search) {
  let params
  try { params = new URLSearchParams(search) } catch { return false }
  for (const [key, rawValue] of params) {
    const k = key.toLowerCase()
    if (RESOURCE_QUERY_KEYS.has(k) || SIGNED_QUERY_KEYS.has(k)) return true
    if (!DIRECT_QUERY_KEYS.has(k)) continue
    if (AFFIRMATIVE_QUERY_VALUES.has(rawValue.trim().toLowerCase())) return true
  }
  return false
}

function isGitHubRawTextPath(pathname) {
  let decoded
  try { decoded = decodeURIComponent(pathname) } catch { return false }
  const base = decoded.slice(decoded.lastIndexOf('/') + 1).toLowerCase()
  if (!base) return false
  if (RAW_TEXT_NAMES.has(base)) return true
  const dot = base.lastIndexOf('.')
  return dot > 0 && RAW_TEXT_EXTENSIONS.has(base.slice(dot + 1))
}

export function isLoopbackHost(host) {
  let h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (h === '') return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0.0.0.0') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return h.split('.').every((n) => Number(n) <= 255)
  // URL normalizes IPv4-mapped loopback to ::ffff:7f00:1 or ::ffff:127.0.0.1.
  if (h.startsWith('::ffff:')) {
    const tail = h.slice(7)
    if (/^127(?:\.\d{1,3}){3}$/.test(tail)) return tail.split('.').slice(1).every((n) => Number(n) <= 255)
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
    if (hex) {
      const high = parseInt(hex[1], 16), low = parseInt(hex[2], 16)
      return high >= 0x7f00 && high <= 0x7fff && low <= 0xffff
    }
  }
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
  if (hasAffirmativeDownloadQuery(u.search)) return true
  // github.com/<owner>/<repo>/blob|tree/... is repository browsing HTML, not
  // an opaque object-store route, even though its path contains "blob".
  const isGitHubBrowse = /(^|\.)github\.com$/i.test(host) && /\/(?:blob|tree)\//i.test(path)
  if (!isGitHubBrowse && DIRECT_PATH_HINT.test(u.pathname)) return true
  if (host === 'api.github.com' && /\/releases\/assets\/\d+/i.test(path)) return true
  if (RAW_GITHUB_HOSTS.has(host)) return !isGitHubRawTextPath(path)
  return false
}

export function extractUrls(text) {
  const out = []
  const re = /https?:\/\/(?:\[[0-9a-f:.]+\]|[^\s"'<>()\[\]\u3000，。；：！？、）】》]+)[^\s"'<>()\[\]\u3000，。；：！？、）】》]*/gi
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const value = m[0].replace(/[.,;:!?，。；：！？]+$/g, '')
    if (value && !out.includes(value)) out.push(value)
  }
  return out
}

const PS_NET_RE = /(?:\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|iwr|irm|wget|curl)\b|(?:New-Object\s+(?:-TypeName\s+)?['"]?|\[\s*)(?:System\.)?Net\.(?:WebClient|WebRequest|HttpWebRequest|Http\.HttpClient|Http\.HttpRequestMessage|Sockets\.(?:TcpClient|UdpClient|Socket))\b|\.(?:DownloadFile|DownloadString|DownloadData|UploadFile|UploadString|OpenRead|GetStringAsync|GetByteArrayAsync|GetStreamAsync|SendAsync)\s*\()/i
const PY_NET_RE = /(?:requests\s*\.\s*(?:get|post|head|put|delete|patch|request|Session)|urllib\s*\.\s*request\s*\.|http\s*\.\s*client\s*\.|(?:httpx|aiohttp|urllib3|pycurl)\s*\.|\.urlopen\s*\(|__import__\s*\(|importlib\s*\.\s*import_module\s*\(|\b(?:from|import)\s+(?:socket|requests|httpx|aiohttp|urllib3|urllib|http|pycurl)\b|socket\s*\.\s*(?:socket|create_connection|create_server)\s*\()/i
const JS_NET_RE = /(?:\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|https?\s*\.\s*(?:request|get)\s*\(|from\s+['"](?:node:)?(?:https?|net|tls|http2)['"]|\b(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|net|tls|http2|undici|axios|got|node-fetch)['"]\s*\)|['"]node:https?['"]|\bundici\b|\baxios\b|\bgot\s*\(|\bnode-fetch\b|\bnet\s*\.\s*(?:connect|createConnection)\s*\(|\btls\s*\.\s*connect\s*\(|\bprocess\s*\.\s*getBuiltinModule\s*\(|\b(?:globalThis|global|window|self)\s*(?:\.\s*(?:fetch|WebSocket|XMLHttpRequest)\b|\[\s*['"](?:fetch|WebSocket|XMLHttpRequest)['"]\s*\])|\b(?:require|import)\s*\(\s*['"](?:node:)?[a-z0-9_./+-]+['"]\s*\+|['"](?:node:https?|node:[a-z0-9_./+-]+|https?|net|tls|http2)['"]\s*\+)/i
const GHD_BYPASS_RE = /(?:^|[;&|()\s"'])ghd(?:\.exe)?["']?\s+(?:add|probe)\b/i
const UVX_RE = /(?:^|[;&|()\n]\s*)(?:\/|[A-Za-z]:[\\/])?(?:[^\s;&|]*[\\/])?uvx(?:\.exe)?\s+\S/i
const UV_BOOTSTRAP_RE = /(?:^|[;&|()\n]\s*)(?:\/|[A-Za-z]:[\\/])?(?:[^\s;&|]*[\\/])?(?:uv|uv\.exe)\s+(?:python\s+install\b|tool\s+(?:install|run)\b|venv\b[^\n;&|]*?--python(?:=|\s+)["']?(?:python(?:\d+(?:\.\d+)*)?|3(?:\.\d+)*|pypy\d*(?:\.\d+)*|cpython\d*(?:\.\d+)*|graalpy\d*(?:\.\d+)*|freethreaded(?:-[\w.-]+)?|latest|stable|system)(?:["']?\b|[^\w\\/]))/i
function isUvBootstrap(text) {
  const s = String(text || '').trimStart()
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
    if (!/\bmethod\s*:\s*['"](?:POST|PUT|PATCH)['"]/i.test(s) || !/\bbody\s*:/i.test(s)) return false
    // Uploading bytes is not a reason to ignore a response that is consumed
    // as a file/blob/text. Keep the narrow upload-only exception: reading a
    // status code is fine, turning the response into downloadable content is
    // the ordinary download path and must stay guarded.
    if (/\b(?:arrayBuffer|blob|json|text|formData|bytes)\s*\(/i.test(s)) return false
    if (/\b(?:pipe|writeFile|writeFileSync|createWriteStream)\b|\.body\b|\bReadable\s*\.\s*from\b/i.test(s)) return false
    return true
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
    if (/\b(?:fetch\s*\(|axios\s*[.(]|undici\b|requests\s*\.|urllib\s*\.|http\s*\.\s*client\s*\.|httpx\s*\.|aiohttp\s*\.|https?\.get\s*\(|https?\.request\s*\()/i.test(s)) return 'script-network'
  }
  return null
}

// Split on command separators outside quoted strings. PowerShell pipelines are
// split too: a purely local object-formatting stage is harmless on its own.
function splitCommandSegments(text) {
  const out = []
  let cur = ''
  let quote = ''
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[++i]; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue }
    const pair = s.slice(i, i + 2)
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || pair === '&&' || pair === '||') {
      if (cur.trim()) out.push(cur)
      cur = ''
      if (pair === '&&' || pair === '||') i++
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur)
  return out
}

function remoteAcquisitionMatch(text) {
  const s = maskScriptRegexLiterals(String(text || ''))
  if (/(?:^|[;&|()\s"'])(?:scp|sftp)(?:\.exe)?\s+\S/i.test(s)) return 'remote-shell-file-transfer'
  if (/(?:^|[;&|()\s"'])rsync(?:\.exe)?\s+[^\r\n;&|]*(?:@[^\s:]+:|rsync:\/\/|ssh:\/\/)/i.test(s)) return 'rsync-remote'
  if (/\bgit(?:\.exe)?\s+(?:clone|fetch|pull|push)\b[^\r\n;&|]*(?:https?:\/\/|ssh:\/\/|git@[^\s:]+:)/i.test(s)) return 'git-remote'
  if (/\b(?:pip3?|pip\.exe|uv\s+pip|poetry|pdm)\b[^\r\n;&|]*\binstall\b[^\r\n;&|]*(?:https?:\/\/|git\+https:\/\/|git\+ssh:|ssh:\/\/)/i.test(s)) return 'package-url'
  return null
}

// The old local-script check rejected any +, concat, join or .join anywhere in
// a Python/JavaScript command. That catches ordinary arithmetic, log assembly
// and local API queries such as fetch('http://127.0.0.1:8899/api/' + id).
// Instead, inspect the destination argument of each recognised network call.
// A target is safe only when its expression is provably rooted at a literal
// loopback URL; a variable, environment value or transformation is not.
const SCRIPT_DYNAMIC_RE = /(?:\+|\b(?:concat|join)\s*\(|\[[^\]]*\]\s*\.join\s*\()/i
const JS_NETWORK_CALL_RES = [
  /\bfetch\s*\(/gi,
  /\baxios\s*(?:\.\s*(?:get|post|put|patch|delete|head|options|request)\s*)?\(/gi,
  /\bgot\s*(?:\.\s*(?:get|post|put|patch|delete|head|options|request)\s*)?\(/gi,
  /\bundici\s*\.\s*(?:request|fetch)\s*\(/gi,
  /\bhttps?\s*\.\s*(?:get|request)\s*\(/gi,
  /\b(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|http2|net|tls|undici|axios|got|node-fetch)['"]\s*\)\s*\.\s*(?:get|request|connect|createConnection|fetch)\s*\(/gi,
  /\bhttp2\s*\.\s*connect\s*\(/gi,
  /\b(?:net|tls)\s*\.\s*(?:connect|createConnection)\s*\(/gi,
  /\bWebSocket\s*\(/gi,
]
const PY_NETWORK_CALL_RES = [
  /\brequests\s*\.\s*(?:get|post|put|patch|delete|head|options|request)\s*\(/gi,
  /\burllib\s*\.\s*request\s*\.\s*urlopen\s*\(/gi,
  /\b(?:httpx|aiohttp)\s*\.\s*(?:get|post|put|patch|delete|head|options|request)\s*\(/gi,
]

function skipScriptQuoted(text, index) {
  const quote = text[index]
  let i = index + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') { i += 2; continue }
    i++
    if (ch === quote) return i
  }
  return i
}

function skipScriptComment(text, index) {
  if (text[index] !== '/') return index
  const next = text[index + 1]
  if (next === '/') {
    let i = index + 2
    while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++
    return i
  }
  if (next === '*') {
    const close = text.indexOf('*/', index + 2)
    return close < 0 ? text.length : close + 2
  }
  return index
}

function findMatchingScriptBracket(text, openIndex) {
  const pairs = { '(': ')', '[': ']', '{': '}' }
  const open = text[openIndex]
  const close = pairs[open]
  if (!close) return -1
  let depth = 0
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') { i = skipScriptQuoted(text, i) - 1; continue }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { i = skipScriptComment(text, i) - 1; continue }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function readScriptCallArguments(text, openIndex) {
  const args = []
  const stack = []
  const pairs = { '(': ')', '[': ']', '{': '}' }
  let start = openIndex + 1
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') { i = skipScriptQuoted(text, i) - 1; continue }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { i = skipScriptComment(text, i) - 1; continue }
    if (pairs[ch]) { stack.push(pairs[ch]); continue }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0) {
        if (ch !== ')') return null
        args.push(text.slice(start, i))
        return { args, end: i }
      }
      if (stack[stack.length - 1] !== ch) return null
      stack.pop()
      continue
    }
    if (ch === ',' && stack.length === 0) {
      args.push(text.slice(start, i))
      start = i + 1
    }
  }
  return null
}

function splitTopLevelScript(text, delimiter = ',') {
  const out = []
  const stack = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') { i = skipScriptQuoted(text, i) - 1; continue }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { i = skipScriptComment(text, i) - 1; continue }
    if (ch === '(' || ch === '[' || ch === '{') { stack.push(ch); continue }
    if (ch === ')' || ch === ']' || ch === '}') { if (stack.length) stack.pop(); continue }
    if (ch === delimiter && stack.length === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out
}

function readScriptExpressionEnd(text, start) {
  const stack = []
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') { i = skipScriptQuoted(text, i) - 1; continue }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { i = skipScriptComment(text, i) - 1; continue }
    if (ch === '(' || ch === '[' || ch === '{') { stack.push(ch); continue }
    if (ch === ')' || ch === ']' || ch === '}') { if (stack.length) stack.pop(); continue }
    if (stack.length === 0 && (ch === ';' || ch === ',' || ch === '\n' || ch === '\r')) return i
  }
  return text.length
}

function collectScriptConstants(source, python = false) {
  const declarations = new Map()
  const add = (id, expr) => {
    if (!declarations.has(id)) declarations.set(id, [])
    declarations.get(id).push(expr.trim())
  }
  if (python) {
    const re = /(?:^|[;\n\r])[ \t]*([A-Za-z_]\w*)[ \t]*=(?!=)[ \t]*([^;\n\r]+)/g
    let match
    while ((match = re.exec(source)) !== null) add(match[1], match[2])
  } else {
    const re = /\bconst\s+/g
    let match
    while ((match = re.exec(source)) !== null) {
      let i = re.lastIndex
      while (i < source.length) {
        while (i < source.length && /\s/.test(source[i])) i++
        const id = /^[A-Za-z_$][\w$]*/.exec(source.slice(i))
        if (!id) break
        i += id[0].length
        while (i < source.length && /\s/.test(source[i])) i++
        if (source[i] !== '=' || source[i + 1] === '=') break
        const start = ++i
        // The inspection-only PowerShell expansion strips JavaScript template
        // backticks and leaves `const url=http://...;` as raw text. The normal
        // expression reader would mistake `//` for a JS comment; read that
        // alternate-only token through its semicolon so it can still be proven
        // loopback instead of producing a false "unverified" denial.
        const rawUrl = /^https?:\/\/[^\s'"`+;]+/i.exec(source.slice(start))
        i = rawUrl ? start + rawUrl[0].length : readScriptExpressionEnd(source, start)
        add(id[0], source.slice(start, i))
        while (i < source.length && /[ \t]/.test(source[i])) i++
        if (source[i] !== ',') break
        i++
      }
      re.lastIndex = Math.max(re.lastIndex, i)
    }
  }
  return declarations
}

function readScriptLiteralPrefix(expr, python = false) {
  let offset = 0
  if (python) {
    const prefix = /^[rRuUbBfF]{1,2}(?=['"])/.exec(expr)
    if (prefix) offset = prefix[0].length
  }
  const quote = expr[offset]
  if (quote !== "'" && quote !== '"' && !(quote === '`' && !python)) return null
  let i = offset + 1
  let value = ''
  for (; i < expr.length; i++) {
    const ch = expr[i]
    if (ch === '\\') return null // Escaped/encoded URL literals need a stricter decoder; do not guess.
    if (ch === quote) return { value, end: i + 1, interpolated: false }
    if (quote === '`' && ch === '$' && expr[i + 1] === '{') {
      return { value, end: i, interpolated: true }
    }
    if (python && ch === '{' && expr[i + 1] !== '{') {
      return { value, end: i, interpolated: true }
    }
    value += ch
  }
  return null
}

function suffixKeepsLocalPrefix(rest, python = false) {
  let tail = rest.trim()
  while (tail) {
    if (tail[0] === '+') return true
    if (python && tail[0] === '%') return true
    const method = /^\.\s*(?:concat|format)\s*\(/.exec(tail)
    if (!method) return false
    const open = tail.indexOf('(', method.index)
    const close = findMatchingScriptBracket(tail, open)
    if (close < 0) return false
    tail = tail.slice(close + 1).trim()
  }
  return true
}

function hasUrlPathBoundary(value) {
  const match = /^https?:\/\//i.exec(value)
  if (!match) return false
  return /[/?#]/.test(value.slice(match[0].length))
}

// A base URL without a trailing slash has not consumed its authority yet:
// `'http://127.0.0.1' + ':80@example.org'` points at example.org. Appending a
// literal that starts with '/', '?' or '#' is safe; appending a variable is
// only safe after the origin already has such a boundary.
function firstAppendedUrlPartStartsPath(rest, python = false) {
  const tail = rest.trim()
  if (!tail) return false
  if (tail[0] === '+') {
    const lit = readScriptLiteralPrefix(tail.slice(1).trimStart(), python)
    return !!lit && !lit.interpolated && /^[/?#]/.test(lit.value)
  }
  if (!python) {
    const method = /^\.\s*concat\s*\(/.exec(tail)
    if (!method) return false
    const call = readScriptCallArguments(tail, method[0].lastIndexOf('('))
    if (!call || !call.args.length) return false
    const lit = readScriptLiteralPrefix(call.args[0].trim(), false)
    return !!lit && !lit.interpolated && /^[/?#]/.test(lit.value)
  }
  return false
}

function continueSafeUrl(boundaryEstablished, rest, python = false) {
  const tail = rest.trim()
  if (!tail) return { safe: true, boundary: boundaryEstablished }
  if (boundaryEstablished) return { safe: suffixKeepsLocalPrefix(tail, python), boundary: true }
  if (firstAppendedUrlPartStartsPath(tail, python)) return { safe: true, boundary: true }
  return { safe: false, boundary: false }
}

function relativeUrlPrefixEstablished(value) {
  return value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') && /[^/\\]/.test(value.slice(1))
}

function isSafeRelativeUrlExpression(expr, python = false) {
  let s = expr.trim()
  while (s[0] === '(') {
    const close = findMatchingScriptBracket(s, 0)
    if (close !== s.length - 1) break
    s = s.slice(1, -1).trim()
  }
  const literal = readScriptLiteralPrefix(s, python)
  if (!literal) return false
  if (!literal.value.startsWith('/') || literal.value.startsWith('//') || literal.value.startsWith('/\\')) return false
  // `new URL('/' + input, base)` can turn into `//evil.example` when input
  // starts with another slash. Require a non-slash path character before any
  // dynamic interpolation or concatenation.
  const established = relativeUrlPrefixEstablished(literal.value)
  if (literal.interpolated) return established
  const rest = s.slice(literal.end)
  if (!rest.trim()) return true
  return established && suffixKeepsLocalPrefix(rest, python)
}

// An options object is a security proof, not a keyword search. Only a small,
// fully parsed shape is accepted: one literal loopback hostname and inert
// request fields with expression-free values. In particular, spreads,
// computed/getter keys, duplicate keys, lookup/createConnection/agent hooks
// and unknown fields are all rejected rather than silently skipped.
function isSafeLocalNetworkOptionsObject(s) {
  if (s[0] !== '{') return false
  const close = findMatchingScriptBracket(s, 0)
  if (close !== s.length - 1) return false
  const fields = splitTopLevelScript(s.slice(1, -1))
  if (!fields.length) return false
  const seen = new Set()
  let hostCount = 0
  for (const rawField of fields) {
    const field = rawField.trim()
    if (!field) return false
    const parts = splitTopLevelScript(field, ':')
    if (parts.length !== 2) return false
    const keyText = parts[0].trim()
    const value = parts[1].trim()
    let key
    if (/^[A-Za-z_$][\w$]*$/.test(keyText)) key = keyText
    else {
      const quotedKey = readScriptLiteralPrefix(keyText)
      if (!quotedKey || quotedKey.interpolated || keyText.slice(quotedKey.end).trim() !== '') return false
      key = quotedKey.value
    }
    if (!/^(?:host|hostname|port|path|method)$/.test(key) || seen.has(key)) return false
    seen.add(key)
    if (key === 'host' || key === 'hostname') {
      hostCount++
      const literal = readScriptLiteralPrefix(value)
      // This field is the complete hostname, not a URL prefix. Appending
      // ':80@example.org' or '.example.org' would change the destination.
      if (!literal || literal.interpolated || value.slice(literal.end).trim() !== '' || !isLoopbackHost(literal.value)) return false
    } else if (key === 'port') {
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) return false
    } else if (key === 'method') {
      if (!/^['"](?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)['"]$/i.test(value)) return false
    } else if (key === 'path') {
      // Literal concatenation with benign variables (the reported local API
      // query uses path: '/api/' + id) is allowed. Calls, arrows, braces,
      // template interpolation and assignment are not scalar expressions.
      if (value.includes('`') || !/^[A-Za-z0-9_$.+\s'"\/-]+$/.test(value)) return false
      const withoutStrings = value.replace(/(["'])(?:\\.|(?!\1)[^\\\r\n])*\1/g, '')
      if (!/^[A-Za-z0-9_$.\s+\/]+$/.test(withoutStrings)) return false
    }
  }
  return hostCount === 1
}

// JavaScript templates may start with a loopback constant before their first
// path delimiter: `${base}/api/jobs/${id}`. Resolve that first expression
// through the same constant environment as `base + '/api/jobs/' + id`, then
// require a real path/query/fragment delimiter before any further
// interpolation. This deliberately does not fold arbitrary relative values: a
// template that reaches another interpolation before establishing the boundary
// remains unverified.
function checkLeadingExpressionTemplate(s, env, depth) {
  const leading = readScriptLiteralPrefix(s, false)
  if (!leading || !leading.interpolated || leading.value !== '') return null
  const fail = { safe: false, boundary: false, assignable: false }
  let i = leading.end
  if (s[i] !== '$' || s[i + 1] !== '{') return fail
  const close = findMatchingScriptBracket(s, i + 1)
  if (close < 0) return fail
  const first = checkLoopbackExpression(s.slice(i + 2, close), env, false, depth + 1)
  if (!first.safe) return fail
  let boundary = first.boundary
  i = close + 1
  while (i < s.length) {
    const ch = s[i]
    if (ch === '`') {
      const next = continueSafeUrl(boundary, s.slice(i + 1), false)
      return next.safe
        ? { safe: true, boundary: next.boundary, assignable: true, end: i + 1 }
        : fail
    }
    if (ch === '\\') return fail
    if (ch === '$' && s[i + 1] === '{') {
      if (!boundary) return fail
      const end = findMatchingScriptBracket(s, i + 1)
      if (end < 0) return fail
      i = end + 1
      continue
    }
    if (!boundary) {
      if (ch === '/' || ch === '?' || ch === '#') boundary = true
      else return fail
    }
    i++
  }
  return fail
}

function checkLoopbackExpression(expr, env, python = false, depth = 0) {
  const fail = { safe: false, boundary: false, assignable: false }
  if (depth > 8) return fail
  let s = String(expr || '').trim()
  while (s[0] === '(') {
    const close = findMatchingScriptBracket(s, 0)
    if (close !== s.length - 1) break
    s = s.slice(1, -1).trim()
  }
  if (!s) return fail
  if (s[0] === '(') {
    const close = findMatchingScriptBracket(s, 0)
    if (close < 0) return fail
    const inner = checkLoopbackExpression(s.slice(1, close), env, python, depth + 1)
    if (!inner.safe) return fail
    const next = continueSafeUrl(inner.boundary, s.slice(close + 1), python)
    if (!next.safe) return fail
    return { safe: true, boundary: next.boundary, assignable: inner.assignable }
  }
  if (s[0] === '`' && !python && env) {
    const template = checkLeadingExpressionTemplate(s, env, depth)
    if (template) return template.safe ? template : fail
  }
  if (s[0] === "'" || s[0] === '"' || s[0] === '`' || (python && /^[rRuUbBfF]{1,2}['"]/.test(s))) {
    const literal = readScriptLiteralPrefix(s, python)
    if (!literal || !isLoopbackUrl(literal.value)) return fail
    const boundary = hasUrlPathBoundary(literal.value)
    if (literal.interpolated) {
      // The interpolation must occur after a real path/query/fragment
      // delimiter. `http://127.0.0.1${input}` can become another host.
      return boundary ? { safe: true, boundary: true, assignable: true } : fail
    }
    const next = continueSafeUrl(boundary, s.slice(literal.end), python)
    if (!next.safe) return fail
    return { safe: true, boundary: next.boundary, assignable: true }
  }
  // PowerShell's backtick-expanded inspection variant strips template quotes
  // and leaves a raw URL token. That token is not valid JavaScript, so there
  // is no executable sink to protect here; recognise the loopback prefix so a
  // benign PowerShell template query is not rejected only because of the
  // alternate shell interpretation.
  if (!python && /^https?:\/\/[^\s'"`+]+$/i.test(s)) {
    const safe = isLoopbackUrl(s)
    const boundary = safe && hasUrlPathBoundary(s)
    // This token is not valid JavaScript by itself, so it can only come from
    // the inspection-only shell expansion (PowerShell removes backticks from
    // a JS template literal). Let it carry a proven loopback constant into the
    // alternate variant; executable variants still require a real expression.
    return boundary ? { safe: true, boundary: true, assignable: true } : fail
  }
  if (s[0] === '[') {
    const close = findMatchingScriptBracket(s, 0)
    if (close < 0) return fail
    const elements = splitTopLevelScript(s.slice(1, close))
    if (!elements.length) return fail
    const first = checkLoopbackExpression(elements[0], env, python, depth + 1)
    if (!first.safe) return fail
    const rest = s.slice(close + 1).trim()
    const join = /^\.\s*join\s*\(/.exec(rest)
    if (!join) return fail
    const open = rest.indexOf('(', join.index)
    const callClose = findMatchingScriptBracket(rest, open)
    if (callClose < 0) return fail
    const call = readScriptCallArguments(rest, open)
    if (!call) return fail
    let boundary = first.boundary
    if (!boundary && elements.length > 1) {
      // Array#join inserts its separator between the loopback origin and the
      // remaining strings. An attacker-controlled or '@' separator can turn
      // that into userinfo (`http://127.0.0.1@example.org`).
      const separatorText = (call.args[0] || '').trim()
      const separator = separatorText ? readScriptLiteralPrefix(separatorText, false) : null
      if (!separator || !/^[/?#]/.test(separator.value)) return fail
      boundary = true
    }
    const next = continueSafeUrl(boundary, rest.slice(callClose + 1), python)
    if (!next.safe) return fail
    return { safe: true, boundary: next.boundary, assignable: true }
  }
  if (!python) {
    const constructor = /^new\s+URL\s*\(/.exec(s)
    if (constructor) {
      const call = readScriptCallArguments(s, constructor[0].lastIndexOf('('))
      if (!call || call.args.length < 2 || !isSafeRelativeUrlExpression(call.args[0])) return fail
      if (!isSafeLoopbackExpression(call.args[1], env, python, depth + 1)) return fail
      return s.slice(call.end + 1).trim() === '' ? { safe: true, boundary: true, assignable: true } : fail
    }
    // Options objects are validated only at their direct call site. They are
    // deliberately not recorded as constants: a const object can be mutated
    // after declaration (`opts.hostname = 'example.org'`).
    if (isSafeLocalNetworkOptionsObject(s)) return { safe: true, boundary: true, assignable: false }
  }
  const identifier = /^[A-Za-z_$][\w$]*/.exec(s)
  if (identifier) {
    if (!env.has(identifier[0])) return fail
    const known = env.get(identifier[0])
    const next = continueSafeUrl(known.boundary, s.slice(identifier[0].length), python)
    if (!next.safe) return fail
    return { safe: true, boundary: next.boundary, assignable: known.assignable }
  }
  return fail
}

function isSafeLoopbackExpression(expr, env, python = false, depth = 0) {
  return checkLoopbackExpression(expr, env, python, depth).safe
}

function buildLocalScriptEnv(source, python = false) {
  const declarations = collectScriptConstants(source, python)
  const env = new Map()
  let changed = true
  while (changed) {
    changed = false
    for (const [id, expressions] of declarations) {
      if (env.has(id) || expressions.length !== 1) continue
      const result = checkLoopbackExpression(expressions[0], env, python)
      if (result.safe && result.assignable) {
        env.set(id, { boundary: result.boundary, assignable: true })
        changed = true
      }
    }
  }
  return env
}

function collectNetworkCallSpans(sourceText, patterns) {
  const calls = new Map()
  const addRegex = (re) => {
    re.lastIndex = 0
    let match
    while ((match = re.exec(sourceText)) !== null) {
      const open = match.index + match[0].lastIndexOf('(')
      if (!calls.has(open)) {
        const call = readScriptCallArguments(sourceText, open)
        if (call) calls.set(open, { start: match.index, end: call.end + 1, args: call.args })
      }
      if (match[0].length === 0) re.lastIndex++
    }
  }
  for (const re of patterns) addRegex(re)
  return [...calls.values()]
}

function maskScriptSpans(sourceText, spans) {
  const chars = sourceText.split('')
  for (const span of spans) {
    for (let i = Math.max(0, span.start); i < Math.min(chars.length, span.end); i++) {
      if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' '
    }
  }
  return chars.join('')
}

// Return the inline source passed to `node -e` / `python -c`, without the
// surrounding shell quotes. The policy works on source text only; the script is
// never evaluated here. If there is no runtime/flag prefix, the whole segment
// is already source (e.g. cua_run_code).
function extractInlineScriptSource(segment, python, javascript) {
  const s = String(segment || '')
  const runtime = python
    ? /\bpython(?:3(?:\.\d+)*)?(?:\.exe)?\b/i.exec(s)
    : (javascript ? /\bnode(?:\.exe)?\b/i.exec(s) : null)
  let rest = s.trim()
  if (runtime) {
    const flag = python
      ? /\s-(?:c|e|-command|evaluate|exec)\s+/i.exec(s.slice(runtime.index + runtime[0].length))
      : /\s(?:-e|--eval|-p|--print)\s+/i.exec(s.slice(runtime.index + runtime[0].length))
    if (!flag) return null
    const start = runtime.index + runtime[0].length + flag.index + flag[0].length
    rest = s.slice(start).trimEnd()
  }
  if (rest[0] === "'" || rest[0] === '"') {
    const quote = rest[0]
    const close = rest[rest.length - 1]
    if (close !== quote) return null
    rest = rest.slice(1, -1)
  }
  return rest
}

// Blank comments and literal text for residual/capability checks while keeping
// executable ${...} expressions inside JavaScript templates. Approved call
// arguments are read from the original source separately, so masking literals
// here must not lose the URL proof.
function maskJsForResidual(text) {
  const original = String(text || '')
  const chars = original.split('')
  const blank = (from, to) => {
    for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) {
      if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' '
    }
  }
  const scanTemplate = (start) => {
    blank(start, start + 1)
    let i = start + 1
    while (i < original.length) {
      if (original[i] === '\\') { blank(i, i + 2); i += 2; continue }
      if (original[i] === '`') { blank(i, i + 1); return i + 1 }
      if (original[i] === '$' && original[i + 1] === '{') {
        blank(i, i + 2)
        i += 2
        let depth = 1
        while (i < original.length && depth > 0) {
          const ch = original[i]
          if (ch === "'" || ch === '"') {
            const end = skipScriptQuoted(original, i)
            blank(i, end); i = end; continue
          }
          if (ch === '`') { i = scanTemplate(i); continue }
          if (ch === '/' && (original[i + 1] === '/' || original[i + 1] === '*')) {
            const end = skipScriptComment(original, i)
            blank(i, end); i = end; continue
          }
          if (ch === '{') depth++
          else if (ch === '}') depth--
          if (depth === 0) { blank(i, i + 1); i++; break }
          i++
        }
        continue
      }
      blank(i, i + 1)
      i++
    }
    return i
  }
  let i = 0
  while (i < original.length) {
    const ch = original[i]
    if (ch === "'" || ch === '"') {
      const end = skipScriptQuoted(original, i)
      blank(i, end); i = end; continue
    }
    if (ch === '`') { i = scanTemplate(i); continue }
    if (ch === '/' && (original[i + 1] === '/' || original[i + 1] === '*')) {
      const end = skipScriptComment(original, i)
      blank(i, end); i = end; continue
    }
    // guardCommon.stripObfuscation removes JS template backticks in its
    // inspection-only variant, leaving a raw URL token. Blank that token; it
    // is data, not a member name or network client call.
    if (/^https?:\/\//i.test(original.slice(i))) {
      let j = i
      while (j < original.length && !/[\s'"`;{}),]/.test(original[j])) j++
      blank(i, j); i = j; continue
    }
    i++
  }
  return chars.join('')
}

// Mask Python string/comment text. f-strings contain executable expressions,
// so they are reported and rejected rather than treated as plain data.
function maskPythonForResidual(text) {
  const original = String(text || '')
  const chars = original.split('')
  let hasFString = false
  let invalid = false
  const blank = (from, to) => {
    for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) {
      if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' '
    }
  }
  let i = 0
  while (i < original.length) {
    const ch = original[i]
    if (ch === '#') {
      let j = i
      while (j < original.length && original[j] !== '\n' && original[j] !== '\r') j++
      blank(i, j); i = j; continue
    }
    if (ch === "'" || ch === '"') {
      let quote = ch
      let j = i
      // At a quote which begins a literal; the prefix (if any) was consumed on
      // a previous iteration but we only need to know whether it was an f-str.
      const prefixMatch = /(?:[rRuUbBfF]{1,2})$/.exec(original.slice(Math.max(0, i - 2), i))
      if (prefixMatch && /[fF]/.test(prefixMatch[0])) hasFString = true
      const triple = original.slice(j, j + 3) === quote.repeat(3)
      if (triple) { j += 3 } else { j += 1 }
      let closed = false
      while (j < original.length) {
        if (original[j] === '\\') { j += 2; continue }
        if (triple ? original.slice(j, j + 3) === quote.repeat(3) : original[j] === quote) {
          j += triple ? 3 : 1; closed = true; break
        }
        if (!triple && (original[j] === '\n' || original[j] === '\r')) break
        j++
      }
      if (!closed) invalid = true
      blank(i, j); i = j; continue
    }
    if (/[rRuUbBfF]/.test(ch)) {
      const match = /^([rRuUbBfF]{1,2})(?=['"])/.exec(original.slice(i))
      if (match) {
        if (/[fF]/.test(match[1])) hasFString = true
        blank(i, i + match[1].length)
        i += match[1].length
        continue
      }
    }
    i++
  }
  return { code: chars.join(''), hasFString, invalid }
}

function collectJsNetworkCalls(source) {
  const sourceText = maskScriptRegexLiterals(source)
  const calls = collectNetworkCallSpans(sourceText, JS_NETWORK_CALL_RES)
  const declarations = []
  const moduleAliases = []
  let match
  const requireAlias = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|http2|net|tls|undici|axios|got|node-fetch)['"]\s*\)/gi
  while ((match = requireAlias.exec(sourceText)) !== null) {
    moduleAliases.push(match[1])
    declarations.push({ start: match.index, end: match.index + match[0].length })
  }
  const importAlias = /\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"](?:node:)?(?:https?|http2|net|tls|undici|axios|got|node-fetch)['"]/gi
  while ((match = importAlias.exec(sourceText)) !== null) {
    moduleAliases.push(match[1])
    declarations.push({ start: match.index, end: match.index + match[0].length })
  }
  const fetchAliases = new Set()
  const fetchAlias = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:globalThis\s*\.\s*)?fetch\b/gi
  while ((match = fetchAlias.exec(sourceText)) !== null) {
    fetchAliases.add(match[1])
    declarations.push({ start: match.index, end: match.index + match[0].length })
  }
  const escaped = (id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const id of fetchAliases) calls.push(...collectNetworkCallSpans(sourceText, [new RegExp('\\b' + escaped(id) + '\\s*\\(', 'gi')]))
  if (moduleAliases.length) {
    const methods = moduleAliases.map(escaped).join('|')
    calls.push(...collectNetworkCallSpans(sourceText, [new RegExp('\\b(?:' + methods + ')\\s*\\.\\s*(?:get|request|connect|createConnection)\\s*\\(', 'gi')]))
  }
  return { sourceText, calls, declarations, moduleAliases, fetchAliases }
}

// A script may contain arbitrary arithmetic and string assembly. Only the
// arguments of actual HTTP-client calls need to name a loopback destination.
// Known calls with a provably local target are allowed; a call whose target is
// not provable falls back to an explicit "unverified" denial so the user is not
// told to hand a local API URL to the download manager.
function scriptAllowsLocalOnly(s, isPython, isJavaScript) {
  if (isJavaScript) {
    const script = extractInlineScriptSource(s, false, true)
    if (script == null) return false
    const collected = collectJsNetworkCalls(script)
    const calls = collected.calls
    const sourceText = collected.sourceText
    if (!calls.length) {
      const networkCapable = /\b(?:fetch|XMLHttpRequest|WebSocket|undici|axios|got|node-fetch|process\.getBuiltinModule|https?\.\s*(?:get|request)|net\.\s*(?:connect|createConnection)|tls\.\s*connect)\b|\.\s*(?:get|request|connect|createConnection)\s*\(|require\s*\(\s*['"](?:node:)?(?:https?|net|tls|http2|undici|axios|got|node-fetch)['"]/i.test(script)
      if (networkCapable) return false
      return !SCRIPT_DYNAMIC_RE.test(script)
    }
    const env = buildLocalScriptEnv(script, false)
    if (!calls.every(({ args }) => {
      const target = args[0] || ''
      return isSafeLoopbackExpression(target, env, false) || isSafeLocalNetworkOptionsObject(target.trim(), env)
    })) return false
    // Strings and comments are data, not exits (`console.log('got', x)` is
    // an ordinary local log). Build a same-length code-only view, then mask
    // only the calls/declarations already proven above. Everything left that
    // can reach an HTTP client, load a module or reflect into globals is an
    // unaccounted exit and fails closed.
    const codeOnly = maskJsForResidual(script)
    const residual = maskScriptSpans(codeOnly, [...calls, ...collected.declarations])
    if (/\b(?:globalThis|global|window|self|process|https?|http2|net|tls|undici|axios|got|fetch|require|module)\s*\[/.test(residual)) return false
    if (/\b(?:eval|Function|Reflect|Proxy|constructor|__proto__|prototype|getOwnPropertyDescriptor|getOwnPropertyDescriptors|defineProperty|defineProperties|getPrototypeOf|setPrototypeOf|__defineGetter__|__lookupGetter__|__lookupSetter__)\b/.test(residual)) return false
    if (/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|undici|axios|got|node-fetch|require|import|globalThis|window|self)\b/.test(residual)) return false
    if (/\b(?:node:)?(?:http|https|http2|net|tls|dns|dgram)\b/.test(residual)) return false
    if (/\b(?:getBuiltinModule|binding|dlopen|mainModule|_linkedBinding|_load)\b/.test(residual)) return false
    if (collected.moduleAliases.length) {
      const usage = new RegExp('\\b(?:' + [...new Set(collected.moduleAliases)].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i')
      if (usage.test(residual)) return false
    }
    if (collected.fetchAliases && collected.fetchAliases.size) {
      const usage = new RegExp('\\b(?:' + [...new Set(collected.fetchAliases)].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i')
      if (usage.test(residual)) return false
    }
    if (/\b(?:module|process|http|https|http2|net|tls|undici|axios)\s*\.\s*(?:require|constructor|binding|getBuiltinModule|_load|_linkedBinding|request|get|connect|createConnection|fetch)\b/.test(residual)) return false
    return true
  }
  if (isPython) {
    const script = extractInlineScriptSource(s, true, false)
    if (script == null) return false
    const sourceText = maskScriptRegexLiterals(script)
    const calls = collectNetworkCallSpans(sourceText, PY_NETWORK_CALL_RES)
    if (!calls.length) return false
    const masked = maskPythonForResidual(sourceText)
    if (masked.invalid || masked.hasFString) return false
    const code = masked.code
    let residual = code
    const env = buildLocalScriptEnv(script, true)
    if (!calls.every(({ start, args }) => {
      const open = sourceText.indexOf('(', start)
      if (open < 0) return false
      const callee = sourceText.slice(start, open).replace(/\s+/g, '')
      const allowedKwargs = callee === 'urllib.request.urlopen' ? PY_URLOPEN_KWARGS : PY_REQUESTS_GET_KWARGS
      return pythonReadOnlyCallArgsAreSafe(args, env, allowedKwargs)
    })) return false
    // Arguments were validated above (loopback URL expression plus literal
    // timeout/headers/params/etc.). Mask the canonical request calls now so
    // their literal dict values do not trip the residual-code checks below;
    // every other token still goes through the full strict analysis.
    residual = maskScriptSpans(residual, calls)
    // Python has executable code inside many expression forms (f-strings,
    // lambdas, comprehensions, decorators, rebinding builtins). Local probes
    // only need canonical request calls plus harmless display/processing. Any
    // dynamic-import/reflection primitive or control-flow escape fails closed.
    if (/\b(?:eval|exec|compile|globals|locals|vars|dir|getattr|setattr|delattr|__import__|importlib|builtins|breakpoint|open|input|pickle|marshal|subprocess|ctypes|cffi|pty|runpy|code|codeop|system|popen|spawn|fork|execv\w*|socket|ssl|urllib3|httpx|aiohttp|pycurl)\b/i.test(residual)) return false
    if (/__[A-Za-z0-9_]*__/.test(residual)) return false
    // ``.json()['status']`` is a literal-key lookup on an already-received
    // response and cannot reach globals/attributes dynamically. maskPython-
    // ForResidual already blanked string literals to spaces, so an empty
    // bracket pair here is exactly such a string-key lookup (or ``[]``).
    // Non-empty brackets (list items, numbers, computed names) still fail.
    residual = residual.replace(/\[\s*\]/g, ' ')
    if (/[\[\]{}]/.test(residual)) return false
    if (/\b(?:lambda|class|def|async|await|yield|global|nonlocal|del|raise|assert|try|except|finally|with|while|for|match|case)\b/.test(residual)) return false
    if (/\:=|\*\*|->|@|\b(?:True|False|None)\b/.test(residual)) return false
    if (/\bfrom\s+[^\r\n;]+?\s+import\b/i.test(residual)) return false
    const safeImports = new Set(['requests', 'urllib', 'urllib.request', 'json', 'time'])
    const importRes = /\bimport\s+([^\r\n;]+)(?=;|\r|\n|$)/g
    let imported = null
    const importSpans = []
    while ((imported = importRes.exec(residual)) !== null) {
      const modules = imported[1].split(',').map((part) => part.trim())
      if (!modules.length || modules.some((mod) => !safeImports.has(mod))) return false
      importSpans.push({ start: imported.index, end: imported.index + imported[0].length })
    }
    residual = maskScriptSpans(residual, importSpans)
    if (/\bimport\b|\b__import__\b/.test(residual)) return false
    // The canonical calls are the only permitted network sinks. Mask their
    // entire spans, then every remaining call must be a simple safe builtin or
    // harmless response/string method. A rebound name or arbitrary callable
    // (`x.get(...)`, `globals()[...]`) is rejected.
    const safeBuiltins = new Set(['print', 'len', 'range', 'int', 'str', 'float', 'bool', 'list', 'dict', 'tuple', 'set', 'sum', 'min', 'max', 'sorted', 'enumerate', 'zip', 'repr', 'abs', 'round'])
    const safeMethods = new Set(['json', 'read', 'strip', 'split', 'join', 'lower', 'upper', 'replace', 'decode', 'encode', 'format', 'items', 'keys', 'values', 'count', 'append', 'extend', 'raise_for_status', 'sleep'])
    let callMatch = null
    const callRe = /\.?\s*([A-Za-z_]\w*)\s*\(/g
    while ((callMatch = callRe.exec(residual)) !== null) {
      const isMethod = callMatch[0].trimStart().startsWith('.')
      if (isMethod ? !safeMethods.has(callMatch[1]) : !safeBuiltins.has(callMatch[1])) return false
    }
    // Assignments may bind new local names, but cannot shadow a builtin or an
    // imported module used by the proof. Attribute mutation is never needed.
    const assignRe = /(?:^|[;\r\n])\s*([A-Za-z_]\w*)\s*(?::[^=\r\n]+)?=(?!=)/g
    let assignment = null
    while ((assignment = assignRe.exec(residual)) !== null) {
      const name = assignment[1]
      if (safeBuiltins.has(name) || safeImports.has(name.split('.')[0])) return false
    }
    if (/[A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*\s*=(?!=)/.test(residual) || /(?<!\.)\b(?:requests|urllib|json|time)\b/.test(residual)) return false
    return true
  }
  return true
}

// ---------------------------------------------------------------------------
// Read-only loopback HTTP(S) allowance.
//
// A plain GET/HEAD from a common HTTP client to localhost / 127.0.0.0/8 / ::1
// is how local services are inspected (status, health, previews, logs). It is
// a read, not a download. The allowance below is deliberately narrow:
//   - only loopback targets, with at least one literal URL in the stage;
//   - only GET/HEAD semantics (curl default/HEAD, iwr default/GET/HEAD,
//     Python requests.get/head and single-argument urllib.request.urlopen);
//   - no file output (curl -o/-O/-L, iwr -OutFile, shell `>`/`>>`, tee,
//     Out-File/Set-Content, File::WriteAllText, ...);
//   - no uploads, bodies, proxies, alternate configs or method overrides;
//   - no interpreter/writer stage in the same command receiving the output.
// Everything else keeps the previous conservative decision (local-http-tool-
// required or blocked). Remote URLs never enter this allowance at all.
// ---------------------------------------------------------------------------
const PS_WEB_CMD_RE = /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i
// Parameters that only exist on PowerShell's Invoke-WebRequest/RestMethod
// (or its `curl`/`wget` aliases on Windows PowerShell 5), never on curl.exe.
const PS_ONLY_PARAM_RE = /(?:^|\s)-(?:UseBasicParsing|Uri|OutFile|InFile|Method|CustomMethod|TimeoutSec|MaximumRedirection|WebSession|SkipCertificateCheck|CertificateThumbprint|SessionVariable|ErrorAction|Headers|Body|Form|DisableKeepAlive|PreserveAuthorizationOnRedirect)(?=\s|:|$)/i
const PS_ALIAS_PROGRAM_RE = /(?:^|[;&|(\n]\s*)(?:&\s*)?['"]?(?:[A-Za-z]:[\\/])?(?:[^\s;&|'"]*[\\/])?(?:curl|wget)(?:\.exe)?['"]?(?=\s|$)/i

function looksLikePowerShellWebRequest(command) {
  const s = String(command || '')
  if (PS_WEB_CMD_RE.test(s)) return true
  return PS_ALIAS_PROGRAM_RE.test(s) && PS_ONLY_PARAM_RE.test(s)
}

// `>`/`>>` outside quotes that writes to a local file. Harmless forms are
// ignored: stream merges (2>&1, >&1), `$null`/nul devices, and arrow/comparison
// operators in inline code (=>, ->, >=).
function hasLocalWriteRedirection(text) {
  const s = String(text || '')
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if ((quote === '"' || quote === '`') && ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch !== '>') continue
    const prev = i > 0 ? s[i - 1] : ''
    const next = s[i + 1] || ''
    if (prev === '-' || prev === '=' || prev === '<' || next === '=' || next === '&') continue
    let j = i + 1
    if (s[j] === '>') j++
    while (/\s/.test(s[j] || '')) j++
    const target = s.slice(j)
    if (/^(?:\$null\b|&[12]\b|nul\b|\/dev\/null\b)/i.test(target)) { i = j; continue }
    return true
  }
  return false
}

// A pipeline / later stage that turns a read response into local state:
// file writers, script hosts (curl ... | bash), or expression invokers.
const STAGE_WRITER_RE = /^\s*&?\s*['"]?(?:[A-Za-z]:[\\/])?(?:[^\s;&|'"]*[\\/])?(?:Out-File|Set-Content|Add-Content|Clear-Content|Tee-Object|Export-Csv|Export-Clixml|tee|sponge|dd|install|Copy-Item|Move-Item|Set-Item|New-Item|Remove-Item|Rename-Item|Out-Printer|Invoke-Expression|iex|Invoke-Command|Start-Process|Start-Job|Invoke-Item|Set-ItemProperty|Add-Type|cp|mv|tar|unzip|expand|bash|sh|zsh|pwsh|powershell|cmd|python|python3|node|nodejs|deno|bun|perl|ruby)(?:\.exe)?(?=['"]?(?:\s|$|[;&|)]))/i
const STAGE_CMDLET_WRITE_RE = /\b(?:Out-File|Set-Content|Add-Content|Clear-Content|Tee-Object|Export-Csv|Export-Clixml|Invoke-Expression)\b/i
const LOCAL_WRITER_METHOD_RE = /::\s*(?:WriteAll|AppendAll|Create|Delete|Move|Copy|Replace|OpenWrite|AppendText|SetAttributes|Encrypt|Decrypt)\w*\s*\(|\b(?:StreamWriter|BinaryWriter)\s*\(|\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFileSync|copyFile|renameSync|rmSync|unlinkSync)\s*\(|\bfs\s*\.\s*open\s*\([^)]*['"](?:w|a|x|\+)/i

function hasLocalOutputWrite(segment, command) {
  const own = String(segment || '').trim()
  const cmd = String(command === undefined || command === null ? own : command)
  if (hasLocalWriteRedirection(cmd)) return true
  for (const stage of splitCommandSegments(cmd)) {
    const trimmed = stage.trim()
    if (trimmed === '' || trimmed === own) continue
    if (STAGE_WRITER_RE.test(trimmed)) return true
    if (STAGE_CMDLET_WRITE_RE.test(trimmed)) return true
  }
  return LOCAL_WRITER_METHOD_RE.test(cmd)
}

// curl: GET (default) or HEAD only, without output/config/proxy/method flags.
// `L` (follow redirects) is excluded on purpose: a loopback endpoint must not
// be able to bounce the client to a remote host.
const CURL_LONG_WRITE_OR_MUTATE_RE = /(?:^|\s)--(?:output|output-dir|remote-name(?:-all)?|remote-header-name|dump-header|cookie-jar|create-dirs|upload-file|form(?:-string)?|data(?:-ascii|-binary|-raw|-urlencode)?|json|get|config|trace(?:-ascii|-time|-config)?|libcurl|stderr|location(?:-trusted)?|proto(?:-redir)?|proxy(?:-user)?|preproxy|socks[45]?(?:-hostname)?|connect-to|resolve|etag-save|hsts|alt-svc)(?=[\s=]|$)/i
const CURL_SHORT_WRITE_OR_MUTATE_RE = /[oOTFdGKDcLxJ]/

function curlMethodIsReadOnly(s) {
  // `-XPOST` / `--request=POST` attach the method directly; capture them too.
  const methodSpecs = /(?:^|\s)(?:-[A-Za-z]*X|--request)(?:\s+|=)?\s*['"]?([A-Za-z]+)/g
  let seen = 0
  let m
  while ((m = methodSpecs.exec(s)) !== null) {
    seen++
    if (!/^(?:GET|HEAD)$/i.test(m[1])) return false
  }
  const declared = s.match(/(?:^|\s)(?:-[A-Za-z]*X|--request)(?=\s|$)/g) || []
  return seen === declared.length
}

function curlIsReadOnlyLoopback(s) {
  if (CURL_LONG_WRITE_OR_MUTATE_RE.test(s)) return false
  const shorts = s.matchAll(/(?:^|\s)-(?!-)([A-Za-z]+)/g)
  for (const token of shorts) {
    if (CURL_SHORT_WRITE_OR_MUTATE_RE.test(token[1])) return false
  }
  return curlMethodIsReadOnly(s)
}

function powerShellRequestIsReadOnly(s) {
  if (/(?:^|\s)-(?:OutFile|InFile|Body|Form|Destination|Resume|Proxy|ProxyCredential)(?=\s|:|$)/i.test(s)) return false
  const methodRe = /(?:^|\s)-(?:Method|CustomMethod)\s*:?\s*['"]?([A-Za-z]+)/gi
  let seen = 0
  let m
  while ((m = methodRe.exec(s)) !== null) {
    seen++
    if (!/^(?:GET|HEAD)$/i.test(m[1])) return false
  }
  const declared = s.match(/(?:^|\s)-(?:Method|CustomMethod)(?=\s|:|$)/gi) || []
  return seen === declared.length
}

const PY_READ_ONLY_CALLEE_RE = /^(?:requests\.(?:get|head)|urllib\.request\.urlopen)$/i
// Extra arguments accepted on a read-only loopback call. Anything that can
// change the method, attach a body, pick a proxy or smuggle **kwargs is not
// listed here and falls back to the stricter "unverified" block.
const PY_REQUESTS_GET_KWARGS = new Set(['timeout', 'headers', 'params', 'verify', 'allow_redirects', 'stream'])
const PY_URLOPEN_KWARGS = new Set(['timeout'])

function pythonReadOnlyCallArgsAreSafe(args, env, allowedKwargs) {
  if (!Array.isArray(args) || !args.length || !env || !(allowedKwargs instanceof Set)) return false
  let urlExpr = ''
  let urlSeen = false
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] || '').trim()
    if (!raw) return false
    const kw = /^([A-Za-z_]\w*)\s*=(?!=)([\s\S]+)$/.exec(raw)
    if (kw) {
      const name = kw[1]
      const value = kw[2].trim()
      if (name === 'url') {
        if (urlSeen || !value) return false
        urlSeen = true
        urlExpr = value
        continue
      }
      if (!allowedKwargs.has(name) || !pythonWhitelistedKwargValueIsSafe(name, value)) return false
      continue
    }
    // Only the first positional argument may be the URL; a second positional
    // argument would be data/params depending on the client, so reject it.
    if (i === 0 && !urlSeen) {
      urlSeen = true
      urlExpr = raw
      continue
    }
    return false
  }
  return urlSeen && urlExpr !== '' && isSafeLoopbackExpression(urlExpr, env, true)
}

// Only pure literal values are accepted for the extra read-only arguments, so
// nothing executable can hide inside a call that the residual scan skips.
function pythonWhitelistedKwargValueIsSafe(name, value) {
  const v = String(value || '').trim()
  if (!v) return false
  if (name === 'timeout') {
    return /^\d+(?:\.\d+)?$/.test(v) || /^\(\s*\d+(?:\.\d+)?\s*(?:,\s*\d+(?:\.\d+)?\s*)?\)$/.test(v)
  }
  if (name === 'verify' || name === 'allow_redirects' || name === 'stream') return /^(?:True|False)$/.test(v)
  if (name === 'headers' || name === 'params') {
    if (v.length < 2 || v[0] !== '{' || v[v.length - 1] !== '}') return false
    const stripped = v.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, 'S')
    return /^\{[\sS:,0-9.\-]*\}$/.test(stripped)
  }
  return false
}

function pythonRequestIsReadOnly(segment) {
  const script = extractInlineScriptSource(segment, true, false)
  if (script == null) return false
  const sourceText = maskScriptRegexLiterals(script)
  const calls = collectNetworkCallSpans(sourceText, PY_NETWORK_CALL_RES)
  if (!calls.length) return false
  return calls.every(({ start }) => {
    const open = sourceText.indexOf('(', start)
    if (open < 0) return false
    const callee = sourceText.slice(start, open).replace(/\s+/g, '')
    return PY_READ_ONLY_CALLEE_RE.test(callee)
  })
}

// A loopback URL allows only the HTTP-client stage that actually consumes it.
// It must never whitelist other stages or opaque tools that hide a remote target
// (ftp://, ncat host port, scp, curl -x proxy http://127.0.0.1:7890 remote).
function inspectLocalOnlySegment(segment, context) {
  const s = maskScriptRegexLiterals(String(segment || ''))
  if (GHD_BYPASS_RE.test(s) || isUvBootstrap(s) || remoteAcquisitionMatch(s)) return { allowed: false }
  const program = networkProgramMatch(s)
  const ps = PS_NET_RE.test(s)
  const py = PY_NET_RE.test(s)
  const js = JS_NET_RE.test(s)
  if (!program && !ps && !py && !js) return { allowed: true }
  const urls = extractUrls(s)
  const commandText = context && typeof context.command === 'string' ? context.command : String(segment || '')
  const loopbackOnly = urls.length > 0 && urls.every(isLoopbackUrl)
  // Case-sensitive on purpose: curl's `-x`/`--proxy` are lowercase, while
  // `-X POST` is the HTTP method flag (not a proxy download).
  if (program && /^(?:curl|wget|wget2|aria2c|axel|lftp)$/i.test(program) && /(?:^|\s)(?:-x|--proxy)(?:=|\s|$)/.test(s)) return { allowed: false }
  if (py || js) {
    if (!urls.every(isLoopbackUrl)) return { allowed: false }
    if (!scriptAllowsLocalOnly(segment, py, js)) {
      // A definite call site is not proof that the process which will execute
      // it inherited preload.cjs. Return the stronger requirement separately;
      // analyzeCommand only lets it through when the caller can vouch for the
      // execution boundary (currently the DSH PTC run_code runtime).
      if (js && !py) return { allowed: false, unverified: true, runtimeGuardRequired: true }
      return { allowed: false, unverified: true }
    }
    if (py) {
      if (loopbackOnly && pythonRequestIsReadOnly(segment) && !hasLocalOutputWrite(segment, commandText)) {
        return { allowed: true, readOnly: true }
      }
      return { allowed: false, localHttpToolRequired: true }
    }
    return { allowed: true }
  }
  if (ps && looksLikePowerShellWebRequest(s)) {
    if (loopbackOnly) {
      if (powerShellRequestIsReadOnly(s) && !hasLocalOutputWrite(segment, commandText)) return { allowed: true, readOnly: true }
      return { allowed: false, localHttpToolRequired: true }
    }
    if (urls.length === 0) return { allowed: false, localHttpToolRequired: true }
    return { allowed: false }
  }
  if (program === 'curl' && loopbackOnly) {
    if (curlIsReadOnlyLoopback(s) && !hasLocalOutputWrite(segment, commandText)) return { allowed: true, readOnly: true }
    return { allowed: false, localHttpToolRequired: true }
  }
  if (ps && urls.every(isLoopbackUrl)) return { allowed: false, localHttpToolRequired: true }
  if (urls.length === 0 || !urls.every(isLoopbackUrl)) return { allowed: false }
  return { allowed: false, localHttpToolRequired: true }
}

function segmentAllowsLocalOnly(segment) {
  return inspectLocalOnlySegment(segment).allowed
}



// A program body may legitimately carry command text as DATA: a mail body,
// a document, a log line, a task description. The words for a remote
// transfer inside such a string are not a transfer attempt and must not be
// denied. In program mode the decision is therefore made on code whose
// data strings and comments are removed.
//
// A literal that IS the command of a shell-like tool call is not data:
// that is exactly how a program performs a transfer. Such a literal is kept
// so the strict command rules still see it. The same holds for a literal
// that is assigned to a variable later passed as such a command.
//
// Fail-closed: when the masking cannot be trusted (an unterminated literal)
// the original text is returned so the strict path still applies.
function buildProgramInspectionVariants(text, rawVariants) {
  const plan = planProgramInspection(text)
  if (!plan) return rawVariants
  const out = []
  for (const code of plan.maskedVariants) out.push(code)
  for (const command of plan.keptCommands) out.push(command)
  for (const variant of rawVariants) {
    if (variant === text) continue
    const other = planProgramInspection(variant)
    if (!other) continue
    for (const code of other.maskedVariants) out.push(code)
    for (const command of other.keptCommands) out.push(command)
  }
  return out
}

// Tools whose string argument is executed as a command line.
const SHELL_TOOL_CALL_RE = /\b(?:mcp__fastsh__run|fastsh|cua_run_code|terminal_send|execFileSync|execFile|execSync|spawnSync|spawn|pwsh|powershell|bash|shell|cmd|exec|system)\s*\(/gi

// A command that starts with a known transfer program.
const COMMAND_START_RE = new RegExp('^\\s*(?:' + NETWORK_PROGRAMS + ')(?=\\s|$)', 'i')

// A command line that hides its payload behind an encoded flag.
const ENCODED_COMMAND_RE = /(?:^|\s)-{1,2}(?:EncodedCommand|encodedcommand|enc|ec)\b/i

// A variable that holds a literal.
const VARIABLE_ASSIGNMENT_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])/g

function planProgramInspection(text) {
  const original = String(text || '')
  if (original.trim() === '') return null
  const chars = original.split('')
  const blank = (from, to) => {
    for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) {
      if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' '
    }
  }
  const literals = []
  const variables = new Map()
  let i = 0
  while (i < original.length) {
    const ch = original[i]
    if (ch === '\'' || ch === '"') {
      const end = skipScriptQuoted(original, i)
      if (end >= original.length) return null
      literals.push({ start: i, end: end, text: original.slice(i, end) })
      i = end; continue
    }
    if (ch === '`') {
      const end = skipTemplateLiteral(original, i)
      if (end < 0) return null
      literals.push({ start: i, end: end, text: original.slice(i, end) })
      i = end; continue
    }
    if (ch === '/' && (original[i + 1] === '/' || original[i + 1] === '*')) {
      const end = skipScriptComment(original, i)
      blank(i, end); i = end; continue
    }
    i++
  }
  // A body without literals still needs its comments masked.
  let assignment = VARIABLE_ASSIGNMENT_RE.exec(original)
  while (assignment !== null) {
    const name = assignment[1]
    const literalStart = assignment.index + assignment[0].length - 1
    const literal = literals.find((item) => item.start === literalStart)
    if (literal) variables.set(name, literal)
    assignment = VARIABLE_ASSIGNMENT_RE.exec(original)
  }
  const kept = collectShellCommandLiterals(original, literals, variables)
  for (const literal of literals) {
    if (kept.has(literal.start)) continue
    const literalText = original.slice(literal.start, literal.end)
    // A URL inside a data string stays visible: it is the target of a
    // network call and the local/remote decision needs it. The words
    // around it are still removed, so prose cannot look like a command.
    const keepRanges = []
    for (const url of extractUrls(literalText)) {
      const at = literalText.indexOf(url)
      if (at < 0) continue
      keepRanges.push([literal.start + at, literal.start + at + url.length])
    }
    blank(literal.start, literal.end)
    for (const [from, to] of keepRanges) {
      for (let k = from; k < to && k < chars.length; k++) chars[k] = original[k]
    }
  }
  const keptCommands = [];
  for (const start of kept) {
    const literal = literals.find((item) => item.start === start);
    if (!literal) continue;
    const inner = literal.text.slice(1, -1);
    if (inner.trim() !== '') keptCommands.push(inner);
  }
  return { maskedVariants: [chars.join('')], keptCommands: keptCommands };
}

// Find the literals that are the command of a shell-like tool call, either
// written inline or held by a variable that is passed as the command.
function collectShellCommandLiterals(text, literals, variables) {
  const keep = new Set()
  const re = new RegExp(SHELL_TOOL_CALL_RE.source, 'gi')
  let match;
  while ((match = re.exec(text)) !== null) {
    const open = match.index + match[0].lastIndexOf('(')
    const call = readScriptCallArguments(text, open)
    if (!call) continue
    for (const arg of call.args) {
      for (const literal of literals) {
        if (literal.start < open) continue;
        if (literal.end > call.end) continue;
        if (arg.indexOf(literal.text) < 0) continue;
        const inner = literal.text.slice(1, -1);
        if (!isTransferCommandText(inner)) continue;
        keep.add(literal.start);
      }
      for (const [name, literal] of variables) {
        if (!new RegExp('(^|[^\\w$])' + name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&') + '($|[^\\w$])').test(arg)) continue;
        const inner = literal.text.slice(1, -1);
        if (!isTransferCommandText(inner)) continue;
        keep.add(literal.start);
      }
    }
  }
  return keep;
}

// Does this literal text read as a command that transfers a file?
function isTransferCommandText(text) {
  const s = String(text || '')
  if (s.trim() === '') return false
  if (COMMAND_START_RE.test(s)) return true
  if (ENCODED_COMMAND_RE.test(s)) return true;
  if (remoteAcquisitionMatch(s)) return true
  const masked = maskScriptRegexLiterals(s)
  if (PS_NET_RE.test(masked)) return true;
  if (PY_NET_RE.test(masked)) return true;
  if (JS_NET_RE.test(masked)) return true;
  return false;
}

// Skip a template literal, keeping any ${...} interpolation content,
// because an interpolated expression is code and must stay inspectable.
function skipTemplateLiteral(text, start) {
  const chars = text.split('')
  let i = start + 1
  while (i < text.length) {
    const ch = chars[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === '`') return i + 1
    if (ch === '$' && chars[i + 1] === '{') {
      i += 2
      let depth = 1
      while (i < chars.length && depth > 0) {
        const c = chars[i]
        if (c === '\'' || c === '"') { i = skipScriptQuoted(text, i); continue }
        if (c === '`') { i = skipTemplateLiteral(text, i); continue }
        if (c === '/' && (chars[i + 1] === '/' || chars[i + 1] === '*')) { i = skipScriptComment(text, i); continue }
        if (c === '{') depth++
        else if (c === '}') depth--
        if (depth === 0) { i++; break }
        i++
      }
      continue
    }
    i++
  }
  return -1;
}

export function analyzeCommand(command, options = {}) {
  const text = String(command || '')
  if (text.trim() === '') return { blocked: false }
  const isProgram = options.isProgram === true
  const rawVariants = guardCommon.expandInspectionTexts(text)
  // Program mode: judge code with data removed; a literal that IS a shell
  // command is kept so the strict command rules still see it.
  // Command mode (bash/pwsh) keeps the raw text: there the whole
  // argument IS the command.
  const variants = isProgram ? buildProgramInspectionVariants(text, rawVariants) : rawVariants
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
  // URL-free scripts still need the local-sink check: Node's http.get accepts
  // { hostname: '127.0.0.1' } without any URL string to extract.
  let allLocalUrls = !hasRemoteUrl
  let localUnverifiedOnly = false
  let sawRuntimeGuardRequired = false
  let sawConservativeUnverified = false
  let sawLocalHttpToolRequired = false
  let sawDefinite = false
  if (allLocalUrls) {
    // stripObfuscation removes every backtick to catch PowerShell-escaped
    // command names. Applied to a valid JS template literal, that creates a
    // third, syntactically invalid view (`fetch(${base}/...)`) that is neither
    // the command interpreted by cmd.exe nor executable JavaScript. If the
    // original form already proves every network sink is loopback, do not
    // reject that intermediate text as an unverified target. Definite
    // violations in other views are still counted below.
    const backticksStripped = text.replace(/`/g, '')
    const rawLocallyProven = splitCommandSegments(text).every((segment) => inspectLocalOnlySegment(segment, { command: text }).allowed)
    let sawUnverified = false
    for (const variant of variants) {
      const powershellStrippedTemplateView = rawLocallyProven && variant !== text && variant === backticksStripped
      for (const segment of splitCommandSegments(variant)) {
        const inspected = inspectLocalOnlySegment(segment, { command: variant })
        if (inspected.allowed) continue
        if (inspected.localHttpToolRequired) {
          sawLocalHttpToolRequired = true
          continue
        }
        if (inspected.unverified) {
          if (!powershellStrippedTemplateView) sawUnverified = true
          if (!powershellStrippedTemplateView) {
            if (inspected.runtimeGuardRequired) sawRuntimeGuardRequired = true
            else sawConservativeUnverified = true
          }
          continue
        }
        sawDefinite = true
      }
    }
    if (sawUnverified && !sawDefinite) localUnverifiedOnly = true
    if (sawDefinite || (sawUnverified && sawDefinite)) allLocalUrls = false
  }
  if (sawLocalHttpToolRequired && !sawDefinite) {
    return {
      blocked: true,
      kind: 'local-http-tool-required',
      url: '',
      obfuscated: variants.length > 1,
    }
  }
  // An inconclusive Node target is never enough on its own to run a command.
  // It may pass the static checkpoint only on a known runtime-guarded surface;
  // plain terminals and CUA workers have not been shown to inherit the guard.
  if (localUnverifiedOnly && sawRuntimeGuardRequired && !sawConservativeUnverified && options.runtimeGuarded === true) {
    return { blocked: false, runtimeGuardRequired: true }
  }
  if (localUnverifiedOnly) {
    return {
      blocked: true,
      kind: 'network-target-unverified',
      url: '',
      obfuscated: variants.length > 1,
      runtimeGuardRequired: sawRuntimeGuardRequired && !sawConservativeUnverified,
    }
  }
  if (allLocalUrls) {
    // Loopback HTTP clients are how local services are inspected (status,
    // health, logs). They are not file-download channels. Only violations
    // that are forbidden on their own (GHD bypass / uv self-download) may
    // block an otherwise local-only command; dotted code identifiers such
    // as [System.IO.File] and quoted sample domains are not remote targets.
    let alwaysForbidden = false
    for (const variant of variants) {
      if (GHD_BYPASS_RE.test(variant) || isUvBootstrap(variant)) { alwaysForbidden = true; break }
    }
    if (!alwaysForbidden) return { blocked: false, localOnly: true }
  }
  for (const variant of variants) {
    const sourceText = variant
    const variantUrls = extractUrls(sourceText)
    const remoteUrl = variantUrls.find((u) => !isLoopbackUrl(u)) || ''
    const firstUrl = remoteUrl || variantUrls[0] || ''
    if (GHD_BYPASS_RE.test(sourceText)) return { blocked: true, kind: 'ghd-cli-bypass', url: firstUrl, obfuscated: variants.length > 1 }
    if (isUvBootstrap(sourceText)) return { blocked: true, kind: 'uv-toolchain-download', url: remoteUrl, obfuscated: variants.length > 1 }
    if (isUploadOnlyCommand(sourceText)) continue
    const networkText = maskScriptRegexLiterals(sourceText)
    if (remoteAcquisitionMatch(sourceText)) return { blocked: true, kind: 'download-command', url: firstUrl, obfuscated: variants.length > 1 }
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
  if (name === TOOL_NAME || name === TASKS_TOOL_NAME || name === LOCAL_HTTP_TOOL_NAME) return undefined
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
  // DSH run_code runs in a PTC Node worker whose subprocess spec is extended
  // by prepareSubprocessSpec. Other code-executing tools keep the conservative
  // decision: do not assume that a Node-looking command inherited preload.cjs.
  const runtimeGuarded = name === 'run_code'
  const result = analyzeCommand(command, { isProgram, runtimeGuarded })
  if (!result.blocked) return undefined
  const suffix = result.url ? ' 检测到 URL：' + result.url : ''
  return '禁止在 ' + name + ' 中测试、探测、测速或直接下载链接（检测到 ' + result.kind + '）。请立即调用 steward_download 工具，把 URL 原样交给 dsh-dl-steward；禁止先 curl/wget/HEAD/GET、运行 fetch/requests/Invoke-WebRequest，或调用 ghd add/probe。' + suffix
}

function guardTarget(exec) {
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
    const analyzed = analyzeCommand(command, { isProgram: name === 'cua_run_code' || name === 'run_code', runtimeGuarded: name === 'run_code' })
    kind = analyzed.kind || 'takeover'
    url = analyzed.url || ''
  }
  return { name, kind, url }
}

// The visible reason must describe what was actually detected. Never echo a
// signed URL or raw tool arguments into the guard card.
function guardReason(name, kind) {
  if (name === 'web_fetch' || kind === 'direct-download-fetcher') {
    return '文件直链由 dsh-dl-steward 接管：请调用 steward_download，把原始链接原样传入；不要用网页读取或命令行探测文件。'
  }
  if (kind === 'legacy-download-tool') {
    return '旧下载工具已被 dsh-dl-steward 接管：请改用 steward_download({ urls: [...] })，把原始链接直接交给下载管家。'
  }
  if (kind === 'ghd-cli-bypass') {
    return '检测到直接调用 ghd add/probe 绕过下载管家：请改用 steward_download({ urls: [...] })，把原始链接原样交给下载管家；不要换用其它下载工具或先探测链接。'
  }
  if (kind === 'uv-toolchain-download') {
    return '检测到 uv/uvx 会自行下载工具链或工具包，已由下载管家拦截：请先用 steward_download 获取安装包并本地安装后再运行。'
  }
  if (kind === 'obfuscated-shell') {
    return '检测到无法安全解码的 PowerShell 编码命令，已由下载管家拦截：请改用明文命令，不要用编码绕过下载检查。'
  }
  if (kind === 'network-target-unverified') {
    return '无法确认这段脚本是否仅访问本机，本次未执行。请把目标写成明确的 http://127.0.0.1、http://localhost 或 http://[::1] 地址，并检查由变量、参数或返回值拼出的 URL。'
  }
  if (kind === 'local-http-tool-required') {
    return '这条终端命令可能调用本机 HTTP API，但原生客户端会自动跟随重定向，隔离守卫无法逐跳校验，本次未执行。读取本机回环 API 请改用 steward_local_http({ url: "http://127.0.0.1:…" })；它仅支持只读 GET，不是下载工具，只接受回环地址，不写文件、不跟随出回环的重定向。远程下载仍用 steward_download。'
  }
  return '检测到命令行联网或下载行为（' + kind + '），已由下载管家拦截：若要获取文件，请调用 steward_download 并原样传入链接；不要用 curl/wget/Invoke-RestMethod/fetch/requests 探测、下载或绕过。仅访问本机 API（127.0.0.1 / localhost / ::1）请改用 steward_local_http。'
}

/**
 * Current DSH tools.guard accepts { reason, info? }. Keep the visible reason
 * short, actionable and specific to the detected kind; never echo a signed
 * URL or raw tool arguments into the card. guardToolCallDetailed remains the
 * machine-readable handoff.
 */
export function guardToolCall(exec) {
  const message = guardMessage(exec)
  if (!message) return undefined
  const target = guardTarget(exec)
  const reason = guardReason(target.name, target.kind)
  const unverified = target.kind === 'network-target-unverified'
  const localHttp = target.kind === 'local-http-tool-required'
  return {
    reason,
    info: {
      name: 'dsh-dl-steward Guard',
      code: localHttp ? 'STEWARD_LOCAL_HTTP_TOOL_REQUIRED' : (unverified ? 'STEWARD_NETWORK_TARGET_UNVERIFIED' : 'STEWARD_DIRECT_DOWNLOAD_REQUIRED'),
      reason,
    },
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
  const target = guardTarget(exec)
  const { kind, url } = target
  const visibleReason = guardReason(target.name, kind)
  const unverified = kind === 'network-target-unverified'
  const localHttp = kind === 'local-http-tool-required'
  return {
    outcome: 'handoff', category: 'policy', code: localHttp ? 'STEWARD_LOCAL_HTTP_TOOL_REQUIRED' : (unverified ? 'STEWARD_NETWORK_TARGET_UNVERIFIED' : 'STEWARD_DIRECT_DOWNLOAD_REQUIRED'), kind,
    retryable: false, reason: visibleReason,
    handoff: localHttp
      ? { tool: LOCAL_HTTP_TOOL_NAME, arguments: {} }
      : (url ? { tool: TOOL_NAME, arguments: { urls: [url] } } : { tool: TOOL_NAME, arguments: {} }),
    recovery: localHttp
      ? '按 reason 的指引改用 steward_local_http，传入确认属于本机回环地址的具体 URL；远程下载仍用 steward_download。'
      : (url ? '立即调用 handoff.tool，将原始 URL 原样传入；这不是下载失败，不要重试被拦截的工具。' : '本次调用未产生下载；按 reason 的指引使用 steward_download 或 steward_tasks。'),
  }
}

export const __testing = { DIRECT_EXT, DIRECT_QUERY_KEYS, RAW_TEXT_EXTENSIONS, RAW_TEXT_NAMES, isDirectDownloadUrl, isGitHubRawTextPath, hasAffirmativeDownloadQuery, PS_NET_RE, PY_NET_RE, JS_NET_RE, UVX_RE, UV_BOOTSTRAP_RE, isUvBootstrap, isUploadOnlyCommand, isLoopbackHost, isLoopbackUrl, networkProgramMatch, remoteAcquisitionMatch, splitCommandSegments, maskScriptRegexLiterals, maskJsForResidual, maskPythonForResidual, extractInlineScriptSource, PY_NETWORK_CALL_RES, collectNetworkCallSpans, isSafeLoopbackExpression, isSafeLocalNetworkOptionsObject, findMatchingScriptBracket, splitTopLevelScript, readScriptLiteralPrefix, inspectLocalOnlySegment, segmentAllowsLocalOnly, scriptAllowsLocalOnly, collectJsNetworkCalls, buildLocalScriptEnv, guardCommon, guardToolCallDetailed }
