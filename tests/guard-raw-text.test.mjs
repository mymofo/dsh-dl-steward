import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDirectDownloadUrl, guardToolCall, guardToolCallDetailed } from '../lib/policy.js'
import { HOST_FETCH_STATE, installHostFetchTakeover } from '../lib/host-fetch-takeover.js'

const tempDirs = []
test.after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
})

function webFetch(url) {
  return { name: 'web_fetch', arguments: { url } }
}

test('raw GitHub text: docs, source and config stay readable through web_fetch on both raw hosts', () => {
  const readable = [
    'https://raw.githubusercontent.com/Aiphile/github-accelerator/main/README.md',
    'https://raw.github.com/Aiphile/github-accelerator/main/README.md',
    'https://raw.githubusercontent.com/example/project/main/README.en.md',
    'https://raw.githubusercontent.com/example/project/main/docs/guide.mdx',
    'https://raw.githubusercontent.com/example/project/main/lib/index.js',
    'https://raw.githubusercontent.com/example/project/main/src/app.ts',
    'https://raw.githubusercontent.com/example/project/main/src/App.tsx',
    'https://raw.githubusercontent.com/example/project/main/package.json',
    'https://raw.githubusercontent.com/example/project/main/tsconfig.json',
    'https://raw.githubusercontent.com/example/project/main/.gitignore',
    'https://raw.githubusercontent.com/example/project/main/LICENSE',
    'https://raw.githubusercontent.com/example/project/main/Makefile',
    'https://raw.githubusercontent.com/example/project/main/Dockerfile',
    'https://raw.githubusercontent.com/example/project/main/README%2EMD',
  ]
  for (const url of readable) {
    assert.equal(isDirectDownloadUrl(url), false, url)
    assert.equal(guardToolCall(webFetch(url)), undefined, url)
    assert.equal(guardToolCallDetailed(webFetch(url)), undefined, url)
  }
})

test('raw GitHub binaries: archives, executables, models, media, images, fonts and unknown formats still hand off', () => {
  const attachments = [
    'https://raw.githubusercontent.com/example/project/main/release.zip',
    'https://raw.githubusercontent.com/example/project/main/source.tar.gz',
    'https://raw.githubusercontent.com/example/project/main/tool.exe',
    'https://raw.githubusercontent.com/example/project/main/setup.msixbundle',
    'https://raw.githubusercontent.com/example/project/main/model.safetensors',
    'https://raw.githubusercontent.com/example/project/main/weights.gguf',
    'https://raw.githubusercontent.com/example/project/main/network.onnx',
    'https://raw.githubusercontent.com/example/project/main/teaser.mp4',
    'https://raw.githubusercontent.com/example/project/main/theme.mp3',
    'https://raw.githubusercontent.com/example/project/main/logo.png',
    'https://raw.githubusercontent.com/example/project/main/icon.svg',
    'https://raw.githubusercontent.com/example/project/main/font.woff2',
    'https://raw.githubusercontent.com/example/project/main/data.sqlite',
    'https://raw.githubusercontent.com/example/project/main/module.wasm',
    'https://raw.githubusercontent.com/example/project/main/report.pdf',
    'https://raw.githubusercontent.com/example/project/main/slides.pptx',
    'https://raw.githubusercontent.com/example/project/main/payload.xyz',
    'https://raw.github.com/example/project/main/release.zip',
  ]
  for (const url of attachments) {
    assert.equal(isDirectDownloadUrl(url), true, url)
    const denial = guardToolCall(webFetch(url))
    assert.ok(denial, url)
    assert.match(denial.reason, /steward_download/)
    assert.equal(denial.info.code, 'STEWARD_DIRECT_DOWNLOAD_REQUIRED')
  }
  const url = 'https://raw.githubusercontent.com/example/project/main/model.gguf'
  assert.deepEqual(guardToolCallDetailed(webFetch(url)).handoff, { tool: 'steward_download', arguments: { urls: [url] } })
})

test('query flags: explicit affirmative download signals still override readable raw text; zero and false do not', () => {
  for (const suffix of ['?download', '?download=', '?download=1', '?download=true', '?download=YES', '?download=on', '?dl=1', '?raw=1', '?raw=true', '?attachment', '?attachment=1']) {
    const url = 'https://raw.githubusercontent.com/example/project/main/README.md' + suffix
    assert.equal(isDirectDownloadUrl(url), true, url)
    assert.ok(guardToolCall(webFetch(url)), url)
  }
  for (const suffix of ['?download=0', '?download=false', '?download=no', '?download=off', '?download=1x', '?raw=0', '?raw=false', '?attachment=no', '?dl=0', '?downloader=1', '?my_download=1', '?preview=1']) {
    const url = 'https://raw.githubusercontent.com/example/project/main/README.md' + suffix
    assert.equal(isDirectDownloadUrl(url), false, url)
    assert.equal(guardToolCall(webFetch(url)), undefined, url)
  }
})

test('url classification: .ts source and non-affirmative query values are not downloads; explicit signals and real archives remain guarded', () => {
  const ordinary = [
    'https://example.org/src/app.ts',
    'https://example.org/src/app.ts#L12',
    'https://github.com/example/project/blob/main/src/app.ts',
    'https://api.github.com/repos/example/project/contents/README.md',
    'https://example.org/export?download=0',
    'https://example.org/export?download=false',
    'https://example.org/export?dl=no',
    'https://example.org/export?raw=off',
    'https://example.org/export?attachment=0',
    'https://example.org/export?downloader=1',
    'https://example.org/export?download=1x',
  ]
  for (const url of ordinary) {
    assert.equal(isDirectDownloadUrl(url), false, url)
    assert.equal(guardToolCall(webFetch(url)), undefined, url)
  }
  const downloads = [
    'https://example.org/export?download=1',
    'https://example.org/export?download=true',
    'https://example.org/export?dl=yes',
    'https://example.org/export?raw=1',
    'https://example.org/export?attachment=on',
    'https://example.org/export?DOWNLOAD=%31',
    'https://example.org/src/app.ts?download=1',
    'https://example.org/archive.zip?download=0',
    'https://example.org/releases/download/v1/app.ts',
    'https://api.github.com/repos/example/project/releases/assets/12345',
  ]
  for (const url of downloads) {
    assert.equal(isDirectDownloadUrl(url), true, url)
    assert.ok(guardToolCall(webFetch(url)), url)
  }
})

test('host fetch: raw text uses native fetch with no Steward task, while a raw binary is still taken over', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'steward-raw-policy-'))
  tempDirs.push(root)
  const payload = Buffer.from('PK\u0003\u0004steward-raw-binary-fixture')
  const filePath = path.join(root, 'release.zip')
  await fsp.writeFile(filePath, payload)
  const submitted = []
  const snapshot = { id: 'raw-binary-task', status: 'completed', filePath }
  const manager = {
    defaultDir: root,
    submit(url, options) { submitted.push({ url, options }); return { id: snapshot.id } },
    on() {},
    off() {},
    get(id) { return id === snapshot.id ? snapshot : null },
  }
  const docUrl = 'https://raw.githubusercontent.com/Aiphile/github-accelerator/main/README.md'
  const binaryUrl = 'https://raw.githubusercontent.com/example/project/main/release.zip'
  const nativeCalls = []
  const nativeFetch = async (input) => {
    nativeCalls.push(String(input))
    return new Response('# raw README\n', { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } })
  }
  const originalFetch = globalThis.fetch
  let dispose
  try {
    globalThis.fetch = nativeFetch
    dispose = installHostFetchTakeover(manager, { allowLoopback: false })
    assert.equal(globalThis.fetch.__stewardFetchTakeover, true)

    const documentResponse = await globalThis.fetch(docUrl)
    assert.equal(documentResponse.status, 200)
    assert.equal(documentResponse.headers.get('x-steward-task-id'), null)
    assert.equal(await documentResponse.text(), '# raw README\n')
    assert.deepEqual(nativeCalls, [docUrl])
    assert.equal(submitted.length, 0)

    const binaryResponse = await globalThis.fetch(binaryUrl)
    assert.equal(binaryResponse.status, 200)
    assert.equal(binaryResponse.headers.get('x-steward-task-id'), snapshot.id)
    assert.deepEqual(Buffer.from(await binaryResponse.arrayBuffer()), payload)
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].url, binaryUrl)
    assert.equal(submitted[0].options.origin.kind, 'host_fetch')
    assert.deepEqual(nativeCalls, [docUrl], 'the binary must not fall through to native fetch')
  } finally {
    if (dispose) dispose()
    globalThis.fetch = originalFetch
  }
  assert.equal(globalThis[HOST_FETCH_STATE], undefined)
})
