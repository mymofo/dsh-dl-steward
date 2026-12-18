/* Shared helper for policy.js and preload.cjs: exposes common obfuscation layers
 * (PowerShell -EncodedCommand, Backtick/Caret glue, string concatenation and
 * embedded base64) as plain strings for rule matching. It never executes input.
 */
'use strict'

const MAX_TEXTS = 24
const MAX_DEPTH = 3

function decodeBase64Token(token) {
  const clean = String(token || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!clean || clean.length < 6 || !/^[A-Za-z0-9+/]+=*$/.test(clean)) return []
  try {
    const padded = clean + '='.repeat((4 - clean.length % 4) % 4)
    const buf = Buffer.from(padded, 'base64')
    if (!buf || buf.length === 0) return []
    const out = []
    const utf8 = buf.toString('utf8')
    if (utf8 && !utf8.includes('\uFFFD')) out.push(utf8)
    const utf16 = buf.toString('utf16le')
    if (utf16 && utf16 !== utf8 && !utf16.includes('\uFFFD')) out.push(utf16)
    return out.filter((s) => /[\x20-\x7e\u4e00-\u9fff]/.test(s))
  } catch { return [] }
}

/** Find PowerShell encoded commands. Returns { found, decoded, invalid }. */
function decodePowerShellEncoded(text) {
  const s = String(text || '')
  const decoded = []
  const invalid = []
  let found = false
  const segments = s.split(/(?:\r?\n|[;&|])/)
  for (const seg of segments) {
    const ps = /(?:^|[\s"'()])(?:powershell|pwsh)(?:\.exe)?\b/i.exec(seg)
    if (!ps) continue
    const tail = seg.slice(ps.index + ps[0].length)
    const re = /\s[-\/](?:EncodedCommand|encodedcommand|enc|ec|e)\s+["']?([^\s"';|&]+)["']?/gi
    let m
    while ((m = re.exec(tail)) !== null) {
      found = true
      const list = decodeBase64Token(m[1])
      if (list.length === 0) invalid.push(m[1])
      else for (const item of list) if (!decoded.includes(item)) decoded.push(item)
    }
  }
  return { found, decoded, invalid }
}

/** Decode direct base64 string literals inside common decode calls. */
function decodeEmbeddedBase64(text) {
  const s = String(text || '')
  const out = []
  const re = /(?:FromBase64String|atob|b64decode|base64\.b64decode|Buffer\.from)\s*\(\s*['"]([A-Za-z0-9+/=_-]{8,})['"]/gi
  let m
  while ((m = re.exec(s)) !== null) {
    for (const item of decodeBase64Token(m[1])) if (!out.includes(item)) out.push(item)
  }
  return out
}

/** Undo common shell string glue without executing anything. */
function stripObfuscation(text) {
  let out = String(text || '')
  // PowerShell backtick and cmd caret escapes used inside command names/URLs.
  out = out.replace(/`/g, '').replace(/\^/g, '')
  // Join PowerShell [char]99 + [char]0x2e chains.
  out = out.replace(/(?:\[char\]\s*(?:0x[0-9a-f]+|\d+)\s*(?:\+\s*)?){2,}/gi, (m) => {
    const nums = []
    const re = /\[char\]\s*(0x[0-9a-f]+|\d+)/gi
    let x
    while ((x = re.exec(m)) !== null) nums.push(parseInt(x[1], x[1].toLowerCase().startsWith('0x') ? 16 : 10))
    return nums.every((n) => Number.isFinite(n) && n >= 0 && n <= 0x10ffff) ? String.fromCodePoint(...nums) : m
  })
  // Join @"...","..." -join '' / ('c','url') -join '' / @('c','url') -join ''.
  out = out.replace(/(?:@\(|null)?\s*\(?\s*((?:['"][^'"]*['"]\s*,\s*){1,12}['"][^'"]*['"])\s*\)?\s*-join\s*(['"])([^'"]*)\2/gi, (m, parts, _q, sep) => {
    const vals = []
    const re = /['"]([^'"]*)['"]/g
    let x
    while ((x = re.exec(parts)) !== null) vals.push(x[1])
    return vals.join(sep)
  })
  // Collapse adjacent string literal concatenation: 'c'+'url', "fet"+"ch(" ...
  for (let i = 0; i < 10; i++) {
    const before = out
    out = out.replace(/(['"])([^'"\r\n]{0,160})\1\s*\+\s*(['"])([^'"\r\n]{0,160})\3/g, (_m, q, a, _q2, b) => q + a + b + q)
    if (out === before) break
  }
  return out
}

/** Return all normalized/decoded strings that should be checked by rules. */
function expandInspectionTexts(text, depth = 0, acc = [], seen = new Set()) {
  if (depth > MAX_DEPTH || acc.length >= MAX_TEXTS) return acc
  const raw = String(text || '')
  const push = (value) => {
    const v = String(value || '')
    if (!v || seen.has(v)) return
    seen.add(v)
    acc.push(v)
  }
  push(raw)
  const normalized = stripObfuscation(raw)
  push(normalized)
  const encoded = decodePowerShellEncoded(raw)
  const embedded = decodeEmbeddedBase64(raw)
  const decodeCandidates = encoded.decoded.concat(embedded)
  for (const item of decodeCandidates) {
    push(stripObfuscation(item))
    if (depth < MAX_DEPTH) expandInspectionTexts(item, depth + 1, acc, seen)
  }
  // Some commands put glued pieces in the normalized form, so check there too.
  if (normalized !== raw) {
    for (const item of decodeEmbeddedBase64(normalized)) {
      push(stripObfuscation(item))
      if (depth < MAX_DEPTH) expandInspectionTexts(item, depth + 1, acc, seen)
    }
  }
  return acc
}

module.exports = { decodePowerShellEncoded, decodeEmbeddedBase64, stripObfuscation, expandInspectionTexts, decodeBase64Token }
