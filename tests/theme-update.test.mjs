import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSemVer, parseSemVer, checkForUpdate, UPDATE_REPOSITORY_URL, UPDATE_NPM_URL } from '../lib/update-check.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const host = fs.readFileSync(path.join(root, 'index.js'), 'utf8')

test('semver parsing and comparison covers releases and prereleases', () => {
  assert.deepEqual(parseSemVer('v1.2.3-rc.1+build.7'), { major: 1, minor: 2, patch: 3, prerelease: ['rc', 1] })
  assert.equal(compareSemVer('0.1.0', '0.1.0'), 0)
  assert.ok(compareSemVer('0.2.0', '0.1.9') > 0)
  assert.ok(compareSemVer('0.1.0', '1.0.0') < 0)
  assert.ok(compareSemVer('1.0.0-rc.1', '1.0.0') < 0)
  assert.ok(compareSemVer('1.0.0-rc.2', '1.0.0-rc.1') > 0)
  assert.equal(compareSemVer('not-a-version', '1.0.0'), null)
})

function fakeFetch(routes) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    const route = routes[url]
    if (!route) throw new Error('unexpected url ' + url)
    if (route instanceof Error) throw route
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } })
  }
  fn.calls = calls
  return fn
}

test('update check reports a newer npm version without touching the renderer', async () => {
  const fetchImpl = fakeFetch({
    [UPDATE_NPM_URL]: { status: 200, body: { name: 'dsh-dl-steward', version: '0.2.0' } },
  })
  const result = await checkForUpdate({ currentVersion: '0.1.0', fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.latestVersion, '0.2.0')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.status, 'update-available')
  assert.equal(result.source, 'npm')
  assert.equal(result.releaseUrl, 'https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.2.0')
  assert.equal(fetchImpl.calls.length, 1)
  assert.match(fetchImpl.calls[0].init.headers['User-Agent'], /^dsh-dl-steward\//)
  assert.equal(result.repositoryUrl, UPDATE_REPOSITORY_URL)
})

test('update check reports current version is latest and handles a release tag list fallback', async () => {
  const latest = await checkForUpdate({
    currentVersion: '0.2.0',
    fetchImpl: fakeFetch({ [UPDATE_NPM_URL]: { status: 200, body: { version: '0.2.0' } } }),
  })
  assert.equal(latest.updateAvailable, false)
  assert.equal(latest.status, 'up-to-date')

  const fallback = await checkForUpdate({
    currentVersion: '0.1.0',
    fetchImpl: fakeFetch({
      [UPDATE_NPM_URL]: { status: 404, body: { error: 'Not found' } },
      'https://api.github.com/repos/mymofo/dsh-dl-steward/releases/latest': { status: 404, body: { message: 'Not Found' } },
      'https://api.github.com/repos/mymofo/dsh-dl-steward/tags?per_page=1': { status: 200, body: [{ name: 'v0.3.0' }] },
    }),
  })
  assert.equal(fallback.status, 'update-available')
  assert.equal(fallback.latestVersion, '0.3.0')
  assert.equal(fallback.source, 'tag')
  assert.match(fallback.releaseUrl, /releases\/tag\/v0\.3\.0$/)
})

test('unpublished repository is a calm unavailable result; network failures are explicit errors', async () => {
  const unpublished = await checkForUpdate({
    currentVersion: '0.1.0',
    fetchImpl: fakeFetch({
      [UPDATE_NPM_URL]: { status: 404, body: { error: 'Not found' } },
      'https://api.github.com/repos/mymofo/dsh-dl-steward/releases/latest': { status: 404, body: { message: 'Not Found' } },
      'https://api.github.com/repos/mymofo/dsh-dl-steward/tags?per_page=1': { status: 404, body: { message: 'Not Found' } },
    }),
  })
  assert.equal(unpublished.ok, true)
  assert.equal(unpublished.status, 'unpublished')
  assert.equal(unpublished.updateAvailable, false)
  assert.equal(unpublished.latestVersion, null)
  await assert.rejects(
    checkForUpdate({ currentVersion: '0.1.0', fetchImpl: async () => { throw new TypeError('fetch failed') } }),
    (error) => error.code === 'STEWARD_UPDATE_CHECK_NETWORK' && /无法连接 GitHub 或 npm/.test(error.message)
  )
})

test('update check falls back to GitHub API when npm is unreachable', async () => {
  const fetchImpl = fakeFetch({
    [UPDATE_NPM_URL]: new Error('npm blocked'),
    'https://api.github.com/repos/mymofo/dsh-dl-steward/releases/latest': { status: 200, body: { tag_name: 'v0.4.0', html_url: 'https://github.com/mymofo/dsh-dl-steward/releases/tag/v0.4.0' } },
  })
  const result = await checkForUpdate({ currentVersion: '0.1.0', fetchImpl })
  assert.equal(result.status, 'update-available')
  assert.equal(result.source, 'release')
  assert.equal(result.latestVersion, '0.4.0')
  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [UPDATE_NPM_URL, 'https://api.github.com/repos/mymofo/dsh-dl-steward/releases/latest'])
})

test('host exposes fixed-origin update route and client fills footer version, GitHub link and check control', () => {
  assert.match(host, /UPDATE_CHECK_ROUTE = '\/dl-steward\/update-check'/)
  assert.match(host, /checkForUpdate, UPDATE_REPOSITORY_URL/)
  assert.match(host, /pathname === UPDATE_CHECK_ROUTE/)
  assert.match(client, /https:\/\/github\.com\/mymofo\/dsh-dl-steward/)
  assert.match(client, /function useStewardTheme\(\)/)
  assert.match(client, /ctx\.on\('theme\/change'/)
  assert.match(client, /new MutationObserver/)
  assert.match(client, /var darkTheme = useStewardTheme\(\)/)
  assert.match(client, /var pluginVersion = versionPair\[0\]/)
  assert.match(client, /setPluginVersion\(body\.plugin\.version\)/)
  assert.match(client, /className: 'steward-fd-nav-foot'/)
  assert.match(client, /'v' \+ \(pluginVersion \|\| '0\.1\.1'\)/)
  assert.match(client, /'检测更新'/)
  assert.match(client, /'检查更新中…'/)
  assert.match(client, /requestJson\(UPDATE_CHECK_URL, 'GET'\)/)
  assert.match(client, /steward-fd-github/)
  assert.match(client, /target: '_blank', rel: 'noopener noreferrer'/)
  assert.match(client, /发现新版本 v/)
  assert.match(client, /暂未发现已发布版本/)
})
