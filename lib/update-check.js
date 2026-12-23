/**
 * Read-only update check against the project's public GitHub repository.
 * The repository URL is fixed here (never supplied by the renderer) so this
 * endpoint cannot be turned into an arbitrary outbound request primitive.
 */
export const UPDATE_REPOSITORY_URL = 'https://github.com/mymofo/dsh-dl-steward'
export const UPDATE_API_BASE = 'https://api.github.com/repos/mymofo/dsh-dl-steward'
export const UPDATE_NPM_URL = 'https://registry.npmjs.org/dsh-dl-steward/latest'
export const UPDATE_PACKAGE_NAME = 'dsh-dl-steward'
/** Hard cap for one update-metadata response body (headers + complete body are bounded by timeoutMs). */
export const UPDATE_RESPONSE_MAX_BYTES = 1024 * 1024
const UPDATE_TIMEOUT_MESSAGE = '检查更新超时，请稍后重试'

export class UpdateInstallError extends Error {
  constructor(message, code, statusCode = 409) {
    super(message)
    this.name = 'UpdateInstallError'
    this.code = code
    this.statusCode = statusCode
  }
}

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

function updateTimeoutError() {
  return new UpdateCheckError(UPDATE_TIMEOUT_MESSAGE, 'STEWARD_UPDATE_CHECK_TIMEOUT')
}

function updateTooLargeError() {
  return new UpdateCheckError('更新检查响应超过 ' + Math.round(UPDATE_RESPONSE_MAX_BYTES / 1024) + ' KB 上限，已中止读取', 'STEWARD_UPDATE_CHECK_TOO_LARGE')
}

/** Race one promise against the absolute request deadline's AbortSignal. */
function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

/** Read the complete body while counting bytes, racing every read against the abort deadline. */
async function readBodyText(response, controller) {
  const signal = controller.signal
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    const cancel = () => { try { const pending = reader.cancel(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch { /* ignore */ } }
    try {
      for (;;) {
        const { done, value } = await raceAbort(reader.read(), signal)
        if (done) break
        if (!value) continue
        const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))
        size += chunk.byteLength
        if (size > UPDATE_RESPONSE_MAX_BYTES) {
          const error = updateTooLargeError()
          cancel()
          try { controller.abort(error) } catch { /* ignore */ }
          throw error
        }
        chunks.push(chunk)
      }
    } catch (error) {
      cancel()
      throw error
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const text = await raceAbort(Promise.resolve().then(() => response.text()), signal)
  if (typeof text !== 'string') throw new UpdateCheckError('更新检查响应格式无效', 'STEWARD_UPDATE_CHECK_BAD_RESPONSE')
  if (Buffer.byteLength(text, 'utf8') > UPDATE_RESPONSE_MAX_BYTES) {
    const error = updateTooLargeError()
    try { controller.abort(error) } catch { /* ignore */ }
    throw error
  }
  return text
}

/**
 * Fetch and parse one JSON document. The timeout budget covers response headers,
 * the complete body stream and JSON parsing; oversized bodies are aborted early.
 */
async function getJson(fetchImpl, url, headers, deadline, parseErrorMessage) {
  const remaining = deadline - Date.now()
  if (!(remaining > 0)) throw updateTimeoutError()
  const controller = new AbortController()
  const timer = setTimeout(() => {
    const error = updateTimeoutError()
    try { controller.abort(error) } catch { controller.abort() }
  }, remaining)
  try {
    let response
    try {
      response = await raceAbort(fetchImpl(url, { method: 'GET', redirect: 'follow', signal: controller.signal, headers }), controller.signal)
    } catch (error) {
      if (error instanceof UpdateCheckError) throw error
      if (controller.signal.aborted || (error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) throw updateTimeoutError()
      throw error
    }
    if (!response || typeof response !== 'object') throw new UpdateCheckError(parseErrorMessage, 'STEWARD_UPDATE_CHECK_BAD_RESPONSE')
    if (response.status !== 200) {
      // We do not consume non-200 bodies; cancel/release them so a stalled error page cannot pin resources.
      try { if (response.body && typeof response.body.cancel === 'function') { const pending = response.body.cancel(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } } catch { /* ignore */ }
      return { status: response.status, data: null }
    }
    let text
    try {
      text = await readBodyText(response, controller)
    } catch (error) {
      if (error instanceof UpdateCheckError) throw error
      if (controller.signal.aborted || (error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) throw updateTimeoutError()
      throw new UpdateCheckError(parseErrorMessage, 'STEWARD_UPDATE_CHECK_BAD_RESPONSE')
    }
    try {
      return { status: 200, data: JSON.parse(text) }
    } catch {
      throw new UpdateCheckError(parseErrorMessage, 'STEWARD_UPDATE_CHECK_BAD_RESPONSE')
    }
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
  // One overall budget covers every source attempt (npm, release, tags) and each complete body read.
  const deadline = Date.now() + timeoutMs
  // npm is the primary release channel and is reachable on networks where
  // api.github.com is slow or blocked. A 404 simply means "not on npm yet";
  // in that case fall through to the GitHub Release/tag lookup below.
  let npmResponse = null
  try {
    npmResponse = await getJson(fetchImpl, UPDATE_NPM_URL, {
      Accept: 'application/json',
      'User-Agent': 'dsh-dl-steward/' + currentVersion,
    }, deadline, 'npm 返回了无法解析的版本信息')
  } catch (error) {
    // Timeouts and connection errors fall through to GitHub within the remaining budget;
    // a malformed or oversized npm response is reported explicitly.
    if (error instanceof UpdateCheckError && error.code !== 'STEWARD_UPDATE_CHECK_TIMEOUT') throw error
  }
  if (npmResponse && npmResponse.status === 200) {
    const metadata = npmResponse.data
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
    releaseResponse = await getJson(fetchImpl, UPDATE_API_BASE + '/releases/latest', headers, deadline, 'GitHub 返回了无法解析的版本信息')
  } catch (error) {
    if (error instanceof UpdateCheckError) throw error
    const timedOut = error && (error.name === 'AbortError' || error.name === 'TimeoutError')
    throw new UpdateCheckError(timedOut ? UPDATE_TIMEOUT_MESSAGE : '无法连接 GitHub 或 npm 检查更新，请稍后重试', timedOut ? 'STEWARD_UPDATE_CHECK_TIMEOUT' : 'STEWARD_UPDATE_CHECK_NETWORK')
  }
  if (releaseResponse.status === 200) {
    const release = releaseResponse.data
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
    tagsResponse = await getJson(fetchImpl, UPDATE_API_BASE + '/tags?per_page=1', headers, deadline, 'GitHub 返回了无法解析的标签信息')
  } catch (error) {
    if (error instanceof UpdateCheckError) throw error
    const timedOut = error && (error.name === 'AbortError' || error.name === 'TimeoutError')
    throw new UpdateCheckError(timedOut ? UPDATE_TIMEOUT_MESSAGE : '无法连接 GitHub 或 npm 检查更新，请稍后重试', timedOut ? 'STEWARD_UPDATE_CHECK_TIMEOUT' : 'STEWARD_UPDATE_CHECK_NETWORK')
  }
  if (tagsResponse.status === 404) {
    return {
      ok: true, repositoryUrl, currentVersion, latestVersion: null, latestTag: null, updateAvailable: false,
      status: 'unpublished', source: 'github', releaseUrl: repositoryUrl + '/releases', checkedAt,
      message: '仓库尚未发布正式版本', // repository may be private or simply not uploaded yet
    }
  }
  if (tagsResponse.status !== 200) throw new UpdateCheckError('GitHub 返回 HTTP ' + tagsResponse.status + '，暂时无法检查更新', 'STEWARD_UPDATE_CHECK_HTTP')
  const tags = tagsResponse.data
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

/**
 * Stateful server-side update coordinator. The renderer may only request an
 * installation; the exact package spec is derived here from the trusted
 * update source, never accepted from the browser.
 */
export function createUpdateService(options = {}) {
  const currentVersion = String(options.currentVersion || '0.1.0').replace(/^v/i, '')
  const checkUpdate = typeof options.checkUpdate === 'function' ? options.checkUpdate : checkForUpdate
  const schedule = typeof options.schedule === 'function' ? options.schedule : (fn, ms) => setTimeout(fn, ms)
  const installUpdate = typeof options.installUpdate === 'function'
    ? options.installUpdate
    : async function defaultInstall(request) {
        const pluginManager = options.pluginManager
        if (!pluginManager || typeof pluginManager.installBundle !== 'function') {
          throw new UpdateInstallError('当前环境不支持自动安装更新，请手动更新 ' + UPDATE_PACKAGE_NAME, 'STEWARD_UPDATE_INSTALL_UNAVAILABLE', 503)
        }
        return pluginManager.installBundle(request.spec, {})
      }
  let state = { status: 'idle', targetVersion: null, latestVersion: null, error: '', startedAt: null, finishedAt: null }
  let beginInstallFlight = null

  function snapshot() {
    return Object.assign({
      currentVersion,
      updateAvailable: Boolean(state.latestVersion && compareSemVer(state.latestVersion, currentVersion) > 0),
    }, state)
  }

  async function check(overrides = {}) {
    const result = await checkUpdate({ currentVersion, repositoryUrl: UPDATE_REPOSITORY_URL, ...overrides })
    if (result && result.updateAvailable && result.latestVersion) {
      if (state.status !== 'installing' && state.status !== 'installed') {
        state = { status: 'available', targetVersion: result.latestVersion, latestVersion: result.latestVersion, error: '', startedAt: null, finishedAt: null }
      }
    } else if (state.status !== 'installing' && state.status !== 'installed') {
      state = { status: 'idle', targetVersion: null, latestVersion: result && result.latestVersion || null, error: '', startedAt: null, finishedAt: null }
    }
    return Object.assign({}, result, { install: snapshot() })
  }

  async function runBeginInstall(args = {}) {
    if (state.status === 'installing' || state.status === 'installed') return snapshot()
    const requested = String(args.version || '').trim().replace(/^v/i, '')
    if (requested && !parseSemVer(requested)) {
      throw new UpdateInstallError('要安装的版本号无效', 'STEWARD_UPDATE_VERSION_INVALID', 400)
    }
    let result
    try {
      result = await checkUpdate({ currentVersion, repositoryUrl: UPDATE_REPOSITORY_URL })
    } catch (error) {
      throw new UpdateInstallError(error && error.message ? error.message : '检查新版本失败', error && error.code ? error.code : 'STEWARD_UPDATE_CHECK_FAILED', 502)
    }
    if (!result || !result.updateAvailable || !result.latestVersion) {
      state = { status: 'idle', targetVersion: null, latestVersion: result && result.latestVersion || null, error: '', startedAt: null, finishedAt: null }
      throw new UpdateInstallError('当前没有可安装的新版本', 'STEWARD_UPDATE_NOT_AVAILABLE', 409)
    }
    if (requested && requested !== result.latestVersion) {
      state = { status: 'available', targetVersion: result.latestVersion, latestVersion: result.latestVersion, error: '', startedAt: null, finishedAt: null }
      throw new UpdateInstallError('检测到更新的版本 v' + result.latestVersion + '，请重新点击「安装新版本」', 'STEWARD_UPDATE_VERSION_CHANGED', 409)
    }
    const version = result.latestVersion
    const spec = UPDATE_PACKAGE_NAME + '@' + version
    state = { status: 'installing', targetVersion: version, latestVersion: version, error: '', startedAt: new Date().toISOString(), finishedAt: null }
    // Acknowledge the HTTP request first: installing this running plugin can
    // unload the current instance, so no response work may depend on it.
    schedule(async function runScheduledInstall() {
      try {
        const installed = await installUpdate({ packageName: UPDATE_PACKAGE_NAME, version, spec, source: result.source || 'unknown' })
        const reportedVersion = installed && typeof installed === 'object' && typeof installed.version === 'string'
          ? installed.version.trim().replace(/^v/i, '')
          : ''
        if (reportedVersion && reportedVersion !== version) {
          throw new UpdateInstallError('安装器报告已安装 v' + reportedVersion + '，与目标 v' + version + ' 不一致，更新未生效', 'STEWARD_UPDATE_NOT_INSTALLED', 502)
        }
        state = { status: 'installed', targetVersion: version, latestVersion: version, error: '', startedAt: state.startedAt, finishedAt: new Date().toISOString() }
      } catch (error) {
        state = { status: 'failed', targetVersion: version, latestVersion: version, error: error && error.message ? error.message : String(error), startedAt: state.startedAt, finishedAt: new Date().toISOString() }
        try { options.onError?.(error) } catch { /* ignore */ }
      }
    }, 40)
    return snapshot()
  }

  async function beginInstall(args = {}) {
    if (state.status === 'installing' || state.status === 'installed') return snapshot()
    if (beginInstallFlight) return beginInstallFlight
    const flight = runBeginInstall(args)
    beginInstallFlight = flight
    flight.then(
      () => { if (beginInstallFlight === flight) beginInstallFlight = null },
      () => { if (beginInstallFlight === flight) beginInstallFlight = null }
    )
    return flight
  }

  return { currentVersion, check, beginInstall, snapshot }
}
