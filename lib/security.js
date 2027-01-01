/**
 * dsh-dl-steward security boundary.
 * URL / DNS destination checks, credential-safe redirects and structured errors.
 * Network policy is enforced by the downloader, not by prompt text.
 */
import dns from 'node:dns'
import net from 'node:net'
import { createDohResolver } from './doh-resolver.js'

let sharedDohResolver = null
function getSharedDohResolver() {
  if (!sharedDohResolver) sharedDohResolver = createDohResolver()
  return sharedDohResolver
}

function isLocalOnlyHostname(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')
}

export class StewardError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'StewardError'
    this.code = code
    this.retryable = extra.retryable === true
    this.action = extra.action || ''
    this.stage = extra.stage || ''
    this.httpStatus = extra.httpStatus || 0
    this.retryAfterMs = Math.max(0, Number(extra.retryAfterMs) || 0)
  }
}

export function structuredError(error, fallback = 'STEWARD_INTERNAL') {
  if (error instanceof StewardError) {
    return { code: error.code, message: error.message, retryable: error.retryable === true, action: error.action || '', stage: error.stage || '', httpStatus: error.httpStatus || 0, retryAfterMs: error.retryAfterMs || 0 }
  }
  const code = error && typeof error.code === 'string' && error.code.startsWith('STEWARD_') ? error.code : fallback
  const message = String(error && error.message ? error.message : error)
  return { code, message, retryable: false, action: '', stage: '' }
}

function ipv4Blocked(address) {
  const p = address.split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && p[2] === 100) ||
    (a === 203 && b === 0 && p[2] === 113)
}

function ipv6Words(raw) {
  let value = raw.toLowerCase().split('%')[0]
  const zone = value.indexOf('%')
  if (zone >= 0) value = value.slice(0, zone)
  // Convert a dotted IPv4 tail to two hextets.
  const dotted = value.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    const p = dotted[2].split('.').map(Number)
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    value = dotted[1] + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16)
  }
  const halves = value.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0
  if (fill < 0) return null
  const parts = [...left, ...Array(fill).fill('0'), ...right]
  if (parts.length !== 8) return null
  const words = parts.map((x) => parseInt(x, 16))
  if (words.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null
  return words
}

function ipv6EmbeddedV4(words) {
  return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.')
}

function ipv6Blocked(raw) {
  const w = ipv6Words(raw)
  if (!w) return true
  const a = w[0]
  // IPv4-mapped (::ffff:0:0/96) and well-known NAT64 (64:ff9b::/96).
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return ipv4Blocked(ipv6EmbeddedV4(w))
  if (a === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return ipv4Blocked(ipv6EmbeddedV4(w))
  // Only global unicast (2000::/3) is allowed. This also blocks ::, ::1, fc00::/7,
  // fe80::/10, ff00::/8 and transition ranges that are not ordinary public unicast.
  if ((a & 0xe000) !== 0x2000) return true
  if (a === 0x2001 && w[1] === 0x0db8) return true
  if (a === 0x2001 && w[1] === 0x0000) return true // Teredo / special purpose
  if (a === 0x2001 && w[1] === 0x0002) return true // benchmarking
  // 6to4 (2002::/16) embeds the IPv4 address in the first two words after the
  // prefix — not in the low 32 bits like IPv4-mapped/NAT64 addresses.
  if (a === 0x2002) return ipv4Blocked([w[1] >> 8, w[1] & 255, w[2] >> 8, w[2] & 255].join('.'))
  if (a === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true // discard-only
  return false
}

/** True for loopback, RFC1918/CGNAT, link-local, unspecified, multicast, documentation and reserved targets. */
export function isPrivateAddress(address) {
  const family = net.isIP(String(address || '').split('%')[0])
  if (family === 4) return ipv4Blocked(String(address))
  if (family === 6) return ipv6Blocked(String(address))
  return true
}

/**
 * Validate the URL and pin its DNS answer. The returned `lookup` callback is used
 * by http.request so a second DNS answer (rebinding) cannot switch to a private IP.
 */
export async function resolveSafeTarget(rawUrl, options = {}) {
  let u
  try { u = new URL(String(rawUrl)) } catch { throw new StewardError('STEWARD_URL_INVALID', '无效的 URL') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new StewardError('STEWARD_URL_SCHEME', '只支持 HTTP/HTTPS 链接')
  if (u.username || u.password) throw new StewardError('STEWARD_URL_CREDENTIALS', 'URL 不允许包含凭据')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  let records
  if (net.isIP(host)) {
    records = [{ address: host, family: net.isIP(host) }]
  } else {
    try {
      const fn = options.lookupFn || dns.promises.lookup
      const answer = await fn(host, { all: true, verbatim: true })
      records = (Array.isArray(answer) ? answer : [answer]).filter((x) => x && x.address)
    } catch (error) {
      throw new StewardError('STEWARD_DNS_FAILED', '域名解析失败（' + host + '）：' + String(error.message || error), { retryable: true, action: '稍后重试，或检查域名与网络连接' })
    }
  }
  if (!records.length) throw new StewardError('STEWARD_DNS_EMPTY', '域名没有可用地址：' + host, { retryable: true })
  let bad = records.find((r) => isPrivateAddress(r.address))
  let resolvedVia = 'system'
  if (bad && options.allowPrivateNetwork !== true) {
    // Watt Toolkit's Hosts mode maps public domains (for example github.com)
    // to 127.0.0.1. Never allow loopback/private destinations, but for a real
    // domain name ask a trusted DoH resolver for public addresses. Only answers
    // that survive the same public-address policy are accepted.
    const canTryDoh = options.dohFallback === true && !net.isIP(host) && !isLocalOnlyHostname(host)
    let publicRecords = []
    if (canTryDoh) {
      try {
        const resolver = typeof options.dohResolveFn === 'function' ? options.dohResolveFn : getSharedDohResolver()
        const answer = await resolver(host)
        const list = (Array.isArray(answer) ? answer : answer ? [answer] : []).filter((x) => x && x.address)
        publicRecords = list.filter((r) => !isPrivateAddress(r.address))
      } catch { /* fall through to the original blocked error */ }
    }
    if (publicRecords.length) {
      records = publicRecords
      bad = undefined
      resolvedVia = 'doh'
    } else {
      const hint = '（解析到受限地址 ' + bad.address + '；可能是本机/内网来源，也可能是 DNS 污染或代理劫持）'
      throw new StewardError('STEWARD_URL_BLOCKED', '目标地址被安全策略禁止（仅允许公网 HTTP/HTTPS 地址）：' + host + hint, { action: '若该域名应为公网，请检查 DNS 污染或代理劫持并换用可信镜像/公网直链；本机或内网来源需要管理员明确启用 allowPrivateNetwork' })
    }
  }
  const chosen = bad || records[0]
  const family = net.isIP(chosen.address) || 4
  return {
    url: u,
    address: chosen.address,
    family,
    resolvedVia,
    lookup: (_hostname, opts, callback) => {
      if (opts && opts.all) callback(null, [{ address: chosen.address, family }])
      else callback(null, chosen.address, family)
    },
  }
}

const FORBIDDEN_REQUEST_HEADERS = /^(host|content-length|transfer-encoding|connection|keep-alive|upgrade|proxy-authorization|proxy-connection|te|trailer|expect|range|if-range)$/i
// Range/If-Range are never caller-supplied (assertHeaderAllowed rejects them);
// they are generated internally for probes, segment reads and resume. A signed
// asset redirect (e.g. GitHub API -> release-assets host) must keep them or a
// 206-capable CDN is misclassified as single-stream. Credentials still never cross origins.
const CROSS_ORIGIN_SAFE_HEADERS = /^(user-agent|accept|accept-encoding|accept-language|range|if-range)$/i

export function assertHeaderAllowed(name) {
  const key = String(name || '').toLowerCase()
  if (FORBIDDEN_REQUEST_HEADERS.test(key)) {
    throw new StewardError('STEWARD_HEADER_FORBIDDEN', '请求头不允许手动设置：' + name)
  }
  if (key === 'accept-encoding') {
    throw new StewardError('STEWARD_HEADER_FORBIDDEN', 'Accept-Encoding 由下载器固定为 identity，避免压缩内容破坏字节校验')
  }
}

/** Drop credentials, signed-URL headers and every caller-supplied header when crossing origin. */
export function headersForRedirect(headers, previousUrl, nextUrl) {
  if (new URL(nextUrl).origin === new URL(previousUrl).origin) return Object.assign({}, headers)
  const safe = {}
  for (const [name, value] of Object.entries(headers || {})) if (CROSS_ORIGIN_SAFE_HEADERS.test(name)) safe[name] = value
  return safe
}

export function assertNoHttpsDowngrade(previousUrl, nextUrl) {
  if (new URL(previousUrl).protocol === 'https:' && new URL(nextUrl).protocol !== 'https:') {
    throw new StewardError('STEWARD_HTTPS_DOWNGRADE', '拒绝从 HTTPS 重定向降级到 HTTP，避免传输与凭据泄漏')
  }
}
