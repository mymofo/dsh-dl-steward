import test from 'node:test'
import assert from 'node:assert/strict'
import * as downloader from '../lib/downloader.js'
import * as protocol from '../lib/protocol-utils.js'

test('R3 compatibility: downloader keeps every legacy helper export by identity', () => {
  const names = ['validateDownloadUrl','parseGitHubReleaseUrl','parseGitHubRawUrl','parseHuggingFaceResolveUrl','isSignedRedirectUrl','parseNpmTarballUrl','parseStrongIntegrity','parsePypiArtifactUrl','rewriteHuggingFaceUrl','DEFAULT_GITHUB_MIRROR_PREFIXES','normalizeGithubMirrorPrefixes','buildGitHubMirrorPlan','normalizeAlternateUrls','parseHeaderLines','sanitizeFileName','fileNameFromDisposition','guessFileName','parseContentRange','formatBytes','normalizeSha256','normalizeTaskOrigin','redactDiagnosticText','redactDiagnosticUrl','parseByteRate']
  for (const name of names) assert.equal(downloader[name], protocol[name], name)
  assert.equal(typeof downloader.DownloadManager, 'function')
})

test('R3 protocol helpers remain pure and independent from the engine module', () => {
  const u = protocol.validateDownloadUrl('https://github.com/o/r/releases/download/v1/a.zip')
  assert.equal(u.hostname, 'github.com')
  assert.equal(protocol.parseGitHubReleaseUrl(u.href).assetName, 'a.zip')
  assert.equal(protocol.parseByteRate('2MB/s'), 2 * 1024 * 1024)
  assert.equal(protocol.parseContentRange('bytes 2-5/10').start, 2)
  assert.equal(protocol.redactDiagnosticUrl('https://example.com/a.zip?token=secret'), 'https://example.com/…/a.zip')
})
