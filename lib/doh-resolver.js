/**
 * Trusted DNS-over-HTTPS fallback for hosts-hijacked public domains.
 *
 * Watt Toolkit and similar accelerators can rewrite the system hosts file so a
 * public hostname (for example github.com) resolves to 127.0.0.1. The downloader's
 * destination policy must keep refusing loopback/private targets, but for a real
 * domain name it can ask a trusted DoH resolver for public addresses instead.
 */
import https from 'node:https'
import net from 'node:net'

export const DEFAULT_DOH_ENDPOINTS = Object.freeze([
  'https://doh.pub/dns-query',
  'https://dns.alidns.com/resolve',
])

const DEFAULT_DOH_TIMEOUT_MS = 3500
const DEFAULT_DOH_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_DOH_CACHE_MAX = 128
const MAX_DOH_BODY_BYTES = 256 * 1024

export function normalizeDohEndpoints(value) {
  const input = Array.isArray(value) ? value : String(value || '').split(/[\s,]+/)
  const endpoints = []
  for (const item of input) {
    try {
      const url = new URL(String(item || '').trim())
      if (url.protocol !== 'https:' || url.username || url.password) continue
      if (!endpoints.includes(url.href)) endpoints.push(url.href)
    } catch { /* skip malformed endpoint */ }
  }
  return endpoints.length ? endpoints : DEFAULT_DOH_ENDPOINTS.slice()
}

function extractDohRecords(payload) {
  if (!payload || Number(payload.Status) !== 0) return []
  const answers = Array.isArray(payload.Answer) ? payload.Answer : (payload.Answer ? [payload.Answer] : [])
  const records = []
  const seen = new Set()
  for (const answer of answers) {
    if (!answer) continue
    const type = Number(answer.type)
    const data = String(answer.data || '').trim()
    let family = 0
    if (type === 1 && net.isIP(data) === 4) family = 4
    else if (type === 28 && net.isIP(data) === 6) family = 6
    else continue
    const key = family + ':' + data
    if (seen.has(key)) continue
    seen.add(key)
    records.push({ address: data, family })
  }
  records.sort((a, b) => a.family - b.family)
  return records
}

function queryDohJson(endpoint, hostname, type, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint)
    url.searchParams.set('name', hostname)
    url.searchParams.set('type', type === 6 ? 'AAAA' : 'A')
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    const request = https.request(url, {
      method: 'GET',
      headers: {
        Accept: 'application/dns-json',
        'User-Agent': 'dsh-dl-steward-doh/1',
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        finish(reject, new Error('DoH HTTP ' + response.statusCode))
        return
      }
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (body.length + chunk.length > MAX_DOH_BODY_BYTES) {
          request.destroy()
          finish(reject, new Error('DoH response too large'))
          return
        }
        body += chunk
      })
      response.on('end', () => {
        try {
          finish(resolve, extractDohRecords(JSON.parse(body)))
        } catch (error) {
          finish(reject, error)
        }
      })
      response.on('error', (error) => finish(reject, error))
    })
    timer = setTimeout(() => {
      request.destroy()
      finish(reject, new Error('DoH timeout'))
    }, timeoutMs)
    request.on('error', (error) => finish(reject, error))
    request.end()
  })
}

export function createDohResolver({ endpoints, timeoutMs, cacheTtlMs } = {}) {
  const list = normalizeDohEndpoints(endpoints ?? (process.env.STEWARD_DOH_ENDPOINTS || DEFAULT_DOH_ENDPOINTS))
  const timeout = Math.max(250, Math.floor(Number(timeoutMs ?? process.env.STEWARD_DOH_TIMEOUT_MS ?? DEFAULT_DOH_TIMEOUT_MS) || DEFAULT_DOH_TIMEOUT_MS))
  const ttl = Math.max(0, Math.floor(Number(cacheTtlMs ?? DEFAULT_DOH_CACHE_TTL_MS) || 0))
  const cache = new Map()

  return async function resolveWithDoh(hostname) {
    const host = String(hostname || '').trim().replace(/\.$/, '').toLowerCase()
    if (!host || net.isIP(host)) return []
    const now = Date.now()
    const cached = cache.get(host)
    if (cached && cached.expiresAt > now) return cached.records
    if (cached) cache.delete(host)

    for (const endpoint of list) {
      for (const type of [4, 6]) {
        try {
          const records = await queryDohJson(endpoint, host, type, timeout)
          if (records.length) {
            if (ttl > 0) {
              if (cache.size >= DEFAULT_DOH_CACHE_MAX) {
                const oldest = cache.keys().next().value
                cache.delete(oldest)
              }
              cache.set(host, { expiresAt: Date.now() + ttl, records })
            }
            return records
          }
        } catch { /* try the next query type or endpoint */ }
      }
    }
    return []
  }
}
