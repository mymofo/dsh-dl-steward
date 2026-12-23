/* dsh-dl-steward / preload.cjs
 * Loaded via NODE_OPTIONS=--require only inside DSH PTC/run_code Node workers.
 * Blocks direct external network access (fetch/http/https/net/tls/http2/WebSocket
 * and network shell children) and tells the code to use the host steward_download tool.
 * Loopback traffic stays allowed for local development and tests.
 */
'use strict'

// 只按实际入口脚本判断包管理器，避免通过 `npm test`/`npm run` 启动的普通 Node 脚本
// 继承 npm_execpath 后被误豁免（例如把测试或用户脚本当成包管理器放行外网）。
const pmEntry = process.argv.slice(1, 3).map(function (arg) { return String(arg || '').replace(/\\/g, '/') }).join(' ')
const isPackageManager = /(?:^|[\s/])(?:pnpm(?:\.c?js)?|npm-cli\.js|npx-cli\.js|yarn(?:\.js)?|corepack(?:\.c?js)?)(?=$|[\s])/i.test(pmEntry)
if (process.env.STEWARD_DOWNLOAD_GUARD === '1' && !isPackageManager && !globalThis[Symbol.for('steward.download.guard')]) {
  const http = require('node:http')
  const https = require('node:https')
  const net = require('node:net')
  const tls = require('node:tls')
  let http2 = null
  try { http2 = require('node:http2') } catch { /* optional */ }
  const childProcess = require('node:child_process')
  const mod = require('node:module')
  let guardCommon = null
  try { guardCommon = require('./guard-common.cjs') } catch { /* fallback to raw text inspection */ }

  const mark = Symbol.for('steward.download.guard')
  const info = {
    installedAt: new Date().toISOString(),
    blocked: 0,
    last: null,
    // Runtime capability metadata for hosts/diagnostics that read the guard
    // symbol. Extra fields only; existing consumers keep working.
    guardVersion: 1,
    runtime: {
      node: process.version,
      platform: process.platform,
      preload: 'lib/preload.cjs',
      hooks: ['fetch', 'http', 'https', 'http2', 'net', 'tls', 'WebSocket', 'child_process'],
      loopbackOnly: true,
    },
  }
  Object.defineProperty(globalThis, mark, { value: info, enumerable: false, configurable: false, writable: false })

  function isLoopbackHost(host) {
    let h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (h === '') return false
    if (h === 'localhost' || h.endsWith('.localhost')) return true
    if (h === '::1' || h === '0.0.0.0') return true
    if (/^127(?:\.\d{1,3}){3}$/.test(h)) return h.split('.').every(function (n) { return Number(n) <= 255 })
    if (h.startsWith('::ffff:')) {
      const tail = h.slice(7)
      if (/^127(?:\.\d{1,3}){3}$/.test(tail)) return tail.split('.').slice(1).every(function (n) { return Number(n) <= 255 })
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
      if (hex) {
        const high = parseInt(hex[1], 16), low = parseInt(hex[2], 16)
        return high >= 0x7f00 && high <= 0x7fff && low <= 0xffff
      }
    }
    return false
  }

  function blockedError(target) {
    info.blocked += 1
    let label = String(target || '')
    label = label.replace(/https?:\/\/[^\s"'<>]+/gi, function (raw) {
      try { const u = new URL(raw); return u.origin + u.pathname + (u.search ? '?<redacted>' : '') } catch { return '<redacted-url>' }
    })
    if (label.length > 180) label = label.slice(0, 177) + '…'
    info.last = label
    const err = new Error('[dsh-dl-steward] 已拦截子进程访问远程网络：' + label + '。本机回环地址（127.0.0.1 / localhost / ::1）可直接访问；如果是文件下载，请调用宿主工具 steward_download({ urls: [原始 URL] }) 原样传入链接；如果只是读取网页或 API，请使用 web_fetch。不要在子进程里直接远程下载或绕过。')
    err.code = 'STEWARD_DOWNLOAD_BLOCKED'
    return err
  }

  function checkUrl(value) {
    let text = ''
    if (typeof value === 'string') text = value
    else if (value instanceof URL) text = value.toString()
    else if (value && typeof value.url === 'string') text = value.url
    if (text === '') return
    let u
    try { u = new URL(text) } catch { return }
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'ws:' && u.protocol !== 'wss:') return
    if (!isLoopbackHost(u.hostname)) throw blockedError(text)
  }

  function parseHostString(value) {
    const s = String(value == null ? '' : value).trim()
    if (s === '') return ''
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) { try { return new URL(s).hostname } catch { return '' } }
    // Unix domain sockets and Windows named pipes stay local.
    if (s.startsWith('/') || s.startsWith('\\\\') || s.startsWith('//')) return 'localhost'
    if (s.startsWith('[')) {
      const end = s.indexOf(']')
      return end > 0 ? s.slice(1, end) : ''
    }
    if (/^[^:]+:\d+$/.test(s)) return s.slice(0, s.lastIndexOf(':'))
    return s
  }

  function hostFromArgs(args) {
    args = Array.prototype.slice.call(args || [])
    if (args.length === 1 && Array.isArray(args[0])) args = args[0]
    if (args.length === 0) return 'localhost'
    const a = args[0]
    if (typeof a === 'string') {
      const text = a.trim()
      if (/^\d+$/.test(text)) {
        return args.length > 1 && typeof args[1] === 'string' && args[1].trim() !== '' ? parseHostString(args[1]) : 'localhost'
      }
      // net.connect(host, port) / tls.connect(host, port)
      if (args.length > 1 && typeof args[1] !== 'string' && typeof args[1] !== 'function' && typeof args[1] !== 'object') {
        if (typeof args[1] === 'number') return parseHostString(a)
      }
      if (args.length > 1 && typeof args[1] === 'string') return parseHostString(args[1])
      return parseHostString(a)
    }
    if (typeof a === 'number') {
      return args.length > 1 && typeof args[1] === 'string' && args[1].trim() !== '' ? parseHostString(args[1]) : 'localhost'
    }
    if (a instanceof URL) return a.hostname
    if (Array.isArray(a)) return hostFromArgs(a)
    if (a && typeof a === 'object') {
      if (typeof a.hostname === 'string') return parseHostString(a.hostname)
      if (typeof a.host === 'string') return parseHostString(a.host)
      if (typeof a.path === 'string' || typeof a.socketPath === 'string' || typeof a.pipeName === 'string') return 'localhost'
      return 'localhost'
    }
    return ''
  }

  // --- global fetch / WebSocket ---
  const origFetch = globalThis.fetch
  if (typeof origFetch === 'function') {
    const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
    const wrappedFetch = function stewardGuardedFetch(input, init) {
      const request = new Request(input, init)
      checkUrl(request.url)
      if (request.redirect !== 'follow') return origFetch.call(globalThis, request)
      // A loopback URL is allowed for the first hop only. Follow redirects
      // ourselves so a local endpoint cannot turn the request into an
      // unchecked remote download (or a remote SSRF).
      return (async function guardedFetchRedirects() {
        let currentUrl = request.url
        let method = request.method
        const signal = request.signal
        const sameSession = {
          credentials: request.credentials, mode: request.mode, cache: request.cache,
          referrer: request.referrer, referrerPolicy: request.referrerPolicy, integrity: request.integrity,
        }
        let headers = new Headers(request.headers)
        let body = null
        if (method !== 'GET' && method !== 'HEAD' && request.body !== null) body = await request.arrayBuffer()
        let redirects = 0
        while (true) {
          const options = Object.assign({ method, headers, redirect: 'manual', signal }, sameSession)
          if (body !== null && method !== 'GET' && method !== 'HEAD') options.body = body.slice(0)
          const response = await origFetch.call(globalThis, currentUrl, options)
          const location = response.headers.get('location')
          if (!REDIRECT_STATUSES.has(response.status) || !location) {
            if (redirects > 0) {
              for (const [key, value] of [['redirected', true], ['url', currentUrl]]) {
                try { Object.defineProperty(response, key, { value, configurable: true }) } catch { /* native value */ }
              }
            }
            return response
          }
          try { await response.body?.cancel() } catch { /* ignore */ }
          let nextUrl
          try { nextUrl = new URL(location, currentUrl).toString() } catch { throw new TypeError('fetch failed') }
          checkUrl(nextUrl)
          redirects += 1
          if (redirects > 20) throw new TypeError('fetch failed')
          headers = new Headers(headers)
          if (method !== 'GET' && method !== 'HEAD' && (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST'))) {
            method = 'GET'
            body = null
            for (const name of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) headers.delete(name)
          }
          if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
            for (const name of ['authorization', 'proxy-authorization', 'cookie', 'host']) headers.delete(name)
          }
          currentUrl = nextUrl
        }
      })()
    }
    wrappedFetch.__stewardGuard = true
    try { Object.defineProperty(globalThis, 'fetch', { value: wrappedFetch, writable: true, configurable: true, enumerable: false }) } catch { globalThis.fetch = wrappedFetch }
  }
  if (typeof globalThis.WebSocket === 'function') {
    const OrigWS = globalThis.WebSocket
    try {
      globalThis.WebSocket = new Proxy(OrigWS, {
        construct(target, args, newTarget) { checkUrl(args[0]); return Reflect.construct(target, args, newTarget) },
      })
    } catch { /* ignore */ }
  }

  // --- node:http / node:https ---
  function wrapRequest(lib) {
    const origRequest = lib.request
    const origGet = lib.get
    if (typeof origRequest === 'function') {
      lib.request = function stewardGuardedRequest() {
        const args = Array.prototype.slice.call(arguments)
        const host = hostFromArgs(args)
        if (!isLoopbackHost(host)) throw blockedError(host || String(args[0]))
        return origRequest.apply(this, args)
      }
      lib.request.__stewardGuard = true
    }
    if (typeof origGet === 'function') {
      lib.get = function stewardGuardedGet() {
        const args = Array.prototype.slice.call(arguments)
        const host = hostFromArgs(args)
        if (!isLoopbackHost(host)) throw blockedError(host || String(args[0]))
        return origGet.apply(this, args)
      }
      lib.get.__stewardGuard = true
    }
  }
  wrapRequest(http)
  wrapRequest(https)
  if (http2 && typeof http2.connect === 'function') {
    const origConnect = http2.connect
    http2.connect = function stewardGuardedHttp2Connect(authority) {
      const host = hostFromArgs([authority])
      if (!isLoopbackHost(host)) throw blockedError(host || String(authority))
      return origConnect.apply(this, arguments)
    }
    http2.connect.__stewardGuard = true
  }

  // --- raw net / tls ---
  function wrapConnect(lib, names) {
    for (const name of names) {
      if (typeof lib[name] !== 'function') continue
      const orig = lib[name]
      lib[name] = function stewardGuardedConnect() {
        const args = Array.prototype.slice.call(arguments)
        const host = hostFromArgs(args)
        if (!isLoopbackHost(host)) throw blockedError(host || String(args[0]))
        return orig.apply(this, args)
      }
      lib[name].__stewardGuard = true
    }
  }
  wrapConnect(net, ['connect', 'createConnection'])
  wrapConnect(tls, ['connect'])
  function wrapSocketConnect(proto, label) {
    try {
      if (!proto || typeof proto.connect !== 'function' || proto.connect.__stewardGuard) return
      const orig = proto.connect
      proto.connect = function stewardGuardedSocketConnect() {
        const host = hostFromArgs(arguments)
        if (!isLoopbackHost(host)) throw blockedError(host || label)
        return orig.apply(this, arguments)
      }
      proto.connect.__stewardGuard = true
    } catch { /* ignore */ }
  }
  wrapSocketConnect(net.Socket && net.Socket.prototype, 'net.Socket.connect')
  wrapSocketConnect(tls.TLSSocket && tls.TLSSocket.prototype, 'tls.TLSSocket.connect')

  // --- child_process: stop network helpers, obfuscated shells and script files from PTC code ---
  const fs = require('node:fs')
  const path = require('node:path')
  const expandInspectionTexts = guardCommon && typeof guardCommon.expandInspectionTexts === 'function' ? guardCommon.expandInspectionTexts : function (s) { return [String(s || '')] }
  const decodePowerShellEncoded = guardCommon && typeof guardCommon.decodePowerShellEncoded === 'function' ? guardCommon.decodePowerShellEncoded : function () { return { found: false, invalid: [], decoded: [] } }
  const NET_TOKEN = /(?:^|[;&|()\s"'])(?:\/|[A-Za-z]:[\\/])?(curl|curl\.exe|wget|wget\.exe|aria2c|aria2c\.exe|axel|axel\.exe|yt-dlp|youtube-dl|bitsadmin|bitsadmin\.exe|ghd|ghd\.exe|lftp|wget2|ncat|tcping|psping|mshta|mshta\.exe|wscript|wscript\.exe|cscript|cscript\.exe|rundll32|rundll32\.exe|regsvr32|regsvr32\.exe|installutil|installutil\.exe|hh|hh\.exe|ftp|ftp\.exe|tftp|tftp\.exe)(?=\s|$|[;&|()"'])/i
  const CERTUTIL_NET = /(?:^|[;&|()\s"'])(?:\/|[A-Za-z]:[\\/])?certutil(?:\.exe)?[^\n;&|]*-(?:urlcache|verifyctl)/i
  const PS_NET = /(?:\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|iwr|irm)\b|(?:New-Object\s+(?:-TypeName\s+)?['"]?|\[\s*)(?:System\.)?Net\.(?:WebClient|WebRequest|HttpWebRequest|Http\.HttpClient|Http\.HttpRequestMessage|Sockets\.(?:TcpClient|UdpClient|Socket))\b|\.(?:DownloadFile|DownloadString|DownloadData|UploadFile|UploadString|OpenRead|GetStringAsync|GetByteArrayAsync|GetStreamAsync|SendAsync)\s*\()/i
  const PY_NET = /(?:requests\s*\.\s*(?:get|post|head|put|delete|patch|request|Session)|urllib\s*\.\s*request\s*\.|http\s*\.\s*client\s*\.|(?:httpx|aiohttp|urllib3|pycurl)\s*\.|\.urlopen\s*\(|__import__\s*\(|importlib\s*\.\s*import_module\s*\(|\b(?:from|import)\s+(?:socket|requests|httpx|aiohttp|urllib3|urllib|http|pycurl)\b|socket\s*\.\s*(?:socket|create_connection|create_server)\s*\()/i
  const JS_NET = /(?:\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|https?\.(?:request|get)\s*\(|from\s+['"](?:node:)?(?:https?|net|tls|http2)['"]|\b(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|net|tls|http2|undici|axios|got|node-fetch)['"]\s*\)|\bundici\b|\baxios\b|\bnode-fetch\b|\bnet\s*\.\s*(?:connect|createConnection)\s*\(|\btls\s*\.\s*connect\s*\(|\bprocess\s*\.\s*getBuiltinModule\s*\(|\b(?:globalThis|global|window|self)\s*(?:\.\s*(?:fetch|WebSocket|XMLHttpRequest)\b|\[\s*['"](?:fetch|WebSocket|XMLHttpRequest)['"]\s*\])|\b(?:require|import)\s*\(\s*['"](?:node:)?[a-z0-9_./+-]+['"]\s*\+)/i
  const URL_RE = /https?:\/\/[^\s"'\x3c\x3e]+/gi
  const SCRIPT_FILE_RE = /(?:^|\s)["']?([^\s"']+\.(?:ps1|psm1|psd1|sh|bash|zsh|bat|cmd|py|js|mjs|cjs))["']?/gi

  function urlsIn(text) {
    const out = []
    let m
    URL_RE.lastIndex = 0
    while ((m = URL_RE.exec(text)) !== null) out.push(m[0])
    return out
  }
  function onlyLoopback(text) {
    const clean = stripScriptComments(text)
    const segments = clean.split(/\r?\n|;|&&|\|\||\|/).map(function (part) { return part.trim() }).filter(Boolean)
    let sawNetwork = false
    for (const segment of segments) {
      const isNetwork = NET_TOKEN.test(segment) || CERTUTIL_NET.test(segment) || PS_NET.test(segment) || PY_NET.test(segment) || JS_NET.test(segment)
      if (!isNetwork) continue
      sawNetwork = true
      const urls = urlsIn(segment)
      if (urls.length === 0) return false
      for (const item of urls) { try { if (!isLoopbackHost(new URL(item).hostname)) return false } catch { return false } }
      if (NET_TOKEN.test(segment) && /(?:^|\s)(?:-x|--proxy)(?:=|\s|$)/i.test(segment)) return false
    }
    return sawNetwork
  }
  function stripScriptComments(text) {
    return String(text || '').split(/\r?\n/).map(function (line) {
      const trimmed = line.trim()
      if (/^(?:#|\/\/|\*|\/\*)/.test(trimmed)) return ''
      return line.replace(/\s+#.*$/, '').replace(/\s+\/\/.*$/, '')
    }).join('\n')
  }
  function isNodeCommand(command) {
    let name = String(command || '').trim().replace(/^["']|["']$/g, '')
    name = name.replace(/\\/g, '/').split('/').pop().toLowerCase()
    return name === 'node' || name === 'node.exe' || name === 'nodejs' || name === 'nodejs.exe'
  }
  function inspectTextBlock(text, label, options) {
    // Inline Node and .js entrypoints execute with this preload inherited.
    // Static target guessing is only a hint for them; fetch/http/net and
    // child_process are checked at runtime, where the real target is known.
    // This is also what lets a loopback script build paths dynamically.
    const runtimeGuardsNode = Boolean(options && options.runtimeGuardsNode)
    const variants = expandInspectionTexts(String(text || ''))
    for (const variant of variants) {
      const encoded = decodePowerShellEncoded(variant)
      if (encoded && encoded.found && encoded.invalid && encoded.invalid.length > 0) throw blockedError('无法解码的编码命令：' + label)
      if (!runtimeGuardsNode) for (const item of urlsIn(variant)) {
        try { if (!isLoopbackHost(new URL(item).hostname)) throw blockedError(label + ' ' + variant) } catch (error) { if (error && error.code === 'STEWARD_DOWNLOAD_BLOCKED') throw error }
      }
    }
    for (const variant of variants) {
      if (/(?:^|[;&|()\s"'])ghd(?:\.exe)?\s+(?:add|probe)\b/i.test(variant)) throw blockedError(variant)
      if (runtimeGuardsNode) continue
      if (CERTUTIL_NET.test(variant) && !onlyLoopback(variant)) throw blockedError(variant)
      if (NET_TOKEN.test(variant) && !onlyLoopback(variant)) throw blockedError(variant)
      if ((PS_NET.test(variant) || PY_NET.test(variant) || JS_NET.test(variant)) && !onlyLoopback(variant)) throw blockedError(variant)
    }
  }
  function inspectScriptFiles(fullCommand, argStrings, options, runtimeGuardsNode) {
    const joined = [String(fullCommand || '')].concat(argStrings).join(' ')
    const cwd = options && typeof options.cwd === 'string' && options.cwd ? options.cwd : process.cwd()
    const seen = new Set()
    SCRIPT_FILE_RE.lastIndex = 0
    let m
    while ((m = SCRIPT_FILE_RE.exec(joined)) !== null) {
      const candidate = m[1]
      if (!candidate || seen.has(candidate)) continue
      seen.add(candidate)
      let full = candidate
      if (!path.isAbsolute(full)) full = path.resolve(cwd, full)
      let content = null
      try {
        const stat = fs.statSync(full)
        if (!stat.isFile() || stat.size > 1024 * 1024) continue
        content = stripScriptComments(fs.readFileSync(full, 'utf8'))
      } catch { continue /* missing/unreadable scripts are left to the OS */ }
      inspectTextBlock(content + '\n' + joined, 'script:' + full, { runtimeGuardsNode })
    }
  }
  function inspectChild(command, args, options, extra) {
    const cmdText = String(command === undefined || command === null ? '' : command).trim()
    const argStrings = Array.isArray(args) ? args.map(function (x) { return typeof x === 'string' ? x : String(x || '') }) : []
    const argsText = cmdText + ' ' + argStrings.join(' ')
    // child_process.fork() always spawns Node with the inherited execArgv /
    // NODE_OPTIONS, so the forked module is runtime-guarded even though its
    // first argument is a script path, not the node binary.
    const runtimeGuardsNode = Boolean(extra && extra.runtimeGuardsNode) || isNodeCommand(cmdText)
    inspectTextBlock(argsText, cmdText || 'child process', { runtimeGuardsNode })
    inspectScriptFiles(cmdText, argStrings, options, runtimeGuardsNode)
  }
  function wrapChild(name) {
    const orig = childProcess[name]
    if (typeof orig !== 'function') return
    childProcess[name] = function stewardGuardedChild(command, args, options) {
      let realArgs = args
      if (!Array.isArray(realArgs)) realArgs = []
      const realOptions = Array.isArray(args) ? options : (args && typeof args === 'object' ? args : options)
      inspectChild(command, realArgs, realOptions, { runtimeGuardsNode: name === 'fork' })
      return orig.apply(this, arguments)
    }
    childProcess[name].__stewardGuard = true
  }
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) wrapChild(name)

  try { if (mod && typeof mod.syncBuiltinESMExports === 'function') mod.syncBuiltinESMExports() } catch { /* ignore */ }
  process.env.STEWARD_DOWNLOAD_GUARD_ACTIVE = '1'
}
