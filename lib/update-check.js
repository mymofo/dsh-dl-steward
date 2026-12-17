/**
 * Read-only update check against the project's public GitHub repository.
 * The repository URL is fixed here (never supplied by the renderer) so this
 * endpoint cannot be turned into an arbitrary outbound request primitive.
 */
export const UPDATE_REPOSITORY_URL = 'https://github.com/mymofo/dsh-dl-steward'
export const UPDATE_API_BASE = 'https://api.github.com/repos/mymofo/dsh-dl-steward'
export const UPDATE_NPM_URL = 'https://registry.npmjs.org/dsh-dl-steward/latest'

export class UpdateCheckError extends Error {
  constructor(message, code = 'STEWARD_UPDATE_CHECK_FAILED') {
    super(message)
    this.name = 'UpdateCheckError'
    this.code = code
  }
}

/** Parse loose release/tag names such as v1.2.3, 1.2.3-rc.1 or v2.0.0+build.5. */
export function parseSemVer(value) {
  const raw = String(value == null ? '' : value).trim().replace(/^v/i, '').split('+')[0]
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw)
  if (!match) return null
  return {
    major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part) : [],
  }
}

/** Returns negative when a < b, zero when equal, positive when a > b; null for invalid input. */
export function compareSemVer(a, b) {
  const left = typeof a === 'string' ? parseSemVer(a) : a
  const right = typeof b === 'string' ? parseSemVer(b) : b
  if (!left || !right) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  const lp = left.prerelease
  const rp = right.prerelease
  if (lp.length === 0 && rp.length === 0) return 0
  if (lp.length === 0) return 1
  if (rp.length === 0) return -1
  for (let i = 0; i < Math.max(lp.length, rp.length); i++) {
    if (i >= lp.length) return -1
    if (i >= rp.length) return 1
    const l = lp[i]
    const r = rp[i]
    if (l === r) continue
    const ln = typeof l === 'number'
    const rn = typeof r === 'number'
    if (ln && rn) return l > r ? 1 : -1
    if (ln !== rn) return ln ? -1 : 1
    return String(l) > String(r) ? 1 : -1
  }
  return 0
}

async function getJson(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: controller.signal, headers })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Check GitHub Releases, then tags as a fallback. A missing release/tag list
 * (404) is a normal "not published yet" result, not an update-check failure.
 */
export async function checkForUpdate(options = {}) {
  const currentVersion = String(options.currentVersion || '0.1.0').replace(/^v/i, '')
  const repositoryUrl = UPDATE_REPOSITORY_URL
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, options.timeoutMs) : 10000
  if (typeof fetchImpl !== 'function') throw new UpdateCheckError('当前运行环境不支持网络更新检查', 'STEWARD_UPDATE_CHECK_UNAVAILABLE')
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dsh-dl-steward/' + currentVersion,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const checkedAt = new Date().toISOString()
  // npm is the primary release channel and is reachable on networks where
  // api.github.com is slow or blocked. A 404 simply means "not on npm yet";
  // in that case fall through to the GitHub Release/tag lookup below.
  let npmResponse = null
  try {
    npmResponse = await getJson(fetchImpl, UPDATE_NPM_URL, {
      Accept: 'application/json',
      'User-Agent': 'dsh-dl-steward/' + currentVersion,
    }, timeoutMs)
  } catch { /* try GitHub below */ }
  if (npmResponse && npmResponse.status === 200) {
    let metadata
    try { metadata = await npmResponse.json() } catch { throw new UpdateCheckError('npm 返回了无法解析的版本信息', 'STEWARD_UPDATE_CHECK_BAD_RESPONSE') }
    const latestVersion = String(metadata && typeof metadata.version === 'string' ? metadata.version : '').trim().replace(/^v/i, '')
    const comparison = compareSemVer(latestVersion, currentVersion)
    if (comparison != null) {
      const updateAvailable = comparison > 0
      return {
        ok: true, repositoryUrl, currentVersion, latestVersion, latestTag: 'v' + latestVersion,
        updateAvailable, status: updateAvailable ? 'update-available' : 'up-to-date',
        source: 'npm', releaseUrl: repositoryUrl + '/releases/tag/' + encodeURIComponent('v' + latestVersion),
        publishedAt: null, checkedAt,
      }
    }
  }
  let releaseResponse
  try {
    releaseResponse = await getJson(fetchImpl, UPDATE_API_BASE + '/releases/latest', headers, timeoutMs)
  } catch (error) {
    const timedOut = error && (error.name === 'AbortError' || error.name === 'TimeoutError')
    throw new UpdateCheckError(timedOut ? '检查更新超时，请稍后重试' : '无法连接 GitHub 或 npm 检查更新，请稍后重试', timedOut ? 'STEWARD_UPDATE_CHECK_TIMEOUT' : 'STEWARD_UPDATE_CHECK_NETWORK')
  }
  if (releaseResponse.status === 200) {
    let release
    try { release = await releaseResponse.json() } catch { throw new UpdateCheckError('GitHub 返回了无法解析的版本信息', 'STEWARD_UPDATE_CHECK_BAD_RESPONSE') }
    const rawTag = release && typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
    const latestVersion = rawTag.replace(/^v/i, '')
    const comparison = compareSemVer(latestVersion, currentVersion)
    const releaseUrl = release && typeof release.html_url === 'string' && release.html_url.startsWith('https://github.com/mymofo/dsh-dl-steward/') ? release.html_url : (repositoryUrl + '/releases/tag/' + encodeURIComponent(rawTag))
    return {
      ok: true, repositoryUrl, currentVersion, latestVersion: latestVersion || null, latestTag: rawTag || null,
      updateAvailable: comparison != null && comparison > 0, status: comparison != null && comparison > 0 ? 'update-available' : 'up-to-date',
      source: 'release', releaseUrl, publishedAt: release && typeof release.published_at === 'string' ? release.published_at : null, checkedAt,
    }
  }
  if (releaseResponse.status !== 404) {
    throw new UpdateCheckError('GitHub 返回 HTTP ' + releaseResponse.status + '，暂时无法检查更新', 'STEWARD_UPDATE_CHECK_HTTP')
  }
  let tagsResponse
  try {
    tagsResponse = await getJson(fetchImpl, UPDATE_API_BASE + '/tags?per_page=1', headers, timeoutMs)
  } catch (error) {
    const timedOut = error && (error.name === 'AbortError' || error.name === 'TimeoutError')
    throw new UpdateCheckError(timedOut ? '检查更新超时，请稍后重试' : '无法连接 GitHub 或 npm 检查更新，请稍后重试', timedOut ? 'STEWARD_UPDATE_CHECK_TIMEOUT' : 'STEWARD_UPDATE_CHECK_NETWORK')
  }
  if (tagsResponse.status === 404) {
    return {
      ok: true, repositoryUrl, currentVersion, latestVersion: null, latestTag: null, updateAvailable: false,
      status: 'unpublished', source: 'github', releaseUrl: repositoryUrl + '/releases', checkedAt,
      message: '仓库尚未发布正式版本', // repository may be private or simply not uploaded yet
    }
  }
  if (tagsResponse.status !== 200) throw new UpdateCheckError('GitHub 返回 HTTP ' + tagsResponse.status + '，暂时无法检查更新', 'STEWARD_UPDATE_CHECK_HTTP')
  let tags
  try { tags = await tagsResponse.json() } catch { throw new UpdateCheckError('GitHub 返回了无法解析的标签信息', 'STEWARD_UPDATE_CHECK_BAD_RESPONSE') }
  const candidates = Array.isArray(tags) ? tags.map((tag) => tag && typeof tag.name === 'string' ? tag.name : '').filter((name) => parseSemVer(name)) : []
  candidates.sort((a, b) => compareSemVer(b, a))
  const latestTag = candidates[0] || null
  if (!latestTag) {
    return { ok: true, repositoryUrl, currentVersion, latestVersion: null, latestTag: null, updateAvailable: false, status: 'unpublished', source: 'github', releaseUrl: repositoryUrl + '/tags', checkedAt, message: '仓库尚未发布 Release 或版本 Tag' }
  }
  const latestVersion = latestTag.replace(/^v/i, '')
  const updateAvailable = compareSemVer(latestVersion, currentVersion) > 0
  return {
    ok: true, repositoryUrl, currentVersion, latestVersion, latestTag, updateAvailable,
    status: updateAvailable ? 'update-available' : 'up-to-date', source: 'tag',
    releaseUrl: repositoryUrl + '/releases/tag/' + encodeURIComponent(latestTag), checkedAt,
  }
}
