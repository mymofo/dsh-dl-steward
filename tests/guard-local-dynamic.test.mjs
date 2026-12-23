import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCommand, guardToolCall, guardToolCallDetailed } from '../lib/policy.js'

const pwsh = (command) => ({ name: 'pwsh', arguments: { command } })

// The exact command reported by a user: a read-only Node query against the
// local AImv API. The second fetch builds its local path with `+` and the
// logging code uses Array#join; neither touches a remote host.
const REPORTED_LOCAL_QUERY = `cd D:\\AI\\Deepseek\\AImv; node -e "fetch('http://127.0.0.1:8899/api/jobs').then(r=>r.json()).then(async a=>{const j=a.find(x=>x.id==='mxxbdz6v'||x.promptId)||a[0]; for (const id of ['mxxbdz6v','mxxbdt9t']) { const jj = await (await fetch('http://127.0.0.1:8899/api/jobs/'+id)).json(); console.log(id, 'refs', (jj.params.refs||[]).length, JSON.stringify((jj.params.refs||[])).slice(0,200)); } console.log('latest', a.slice(0,3).map(x=>x.id+' '+x.kind+' '+x.status).join(' | '));})"`

test('guard: reported local Node API query with string concatenation and Array#join is allowed', () => {
  const result = analyzeCommand(REPORTED_LOCAL_QUERY)
  assert.equal(result.blocked, false, JSON.stringify(result))
  assert.equal(result.localOnly, true)
  assert.equal(guardToolCall(pwsh(REPORTED_LOCAL_QUERY)), undefined)
  assert.equal(guardToolCallDetailed(pwsh(REPORTED_LOCAL_QUERY)), undefined)
})

test('guard: localhost template targets may start with a proven loopback constant, including stdin scripts', () => {
  const stdinScript = [
    "@'",
    "const base = 'http://localhost:8899'",
    "const id = 'job-1'",
    'const response = await fetch(`${base}/api/jobs/${id}`)',
    "console.log('HTTP ' + response.status)",
    "'@ | node --input-type=module",
  ].join('\n')
  const inline = `node --input-type=module -e "const base='http://localhost:8899'; fetch(\`\${base}/api/jobs/\${id}\`)"`
  for (const command of [stdinScript, inline]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.localOnly, true, command)
    assert.equal(guardToolCall(pwsh(command)), undefined, command)
  }
})

test('guard: computed Node targets stay unexecuted on a plain shell that does not prove a runtime guard', () => {
  const commands = [
    "node -e \"const base='http://127.0.0.1:8899'; fetch(`${base}:80@example.org/`)\"",
    "node -e \"const base='http://127.0.0.1:8899'; fetch(`${base}.example.org/`)\"",
    "node -e \"const base='http://127.0.0.1:8899'; fetch(`${process.env.REMOTE}/api`)\"",
    "node -e \"const base='http://127.0.0.1:8899'; const rest='@example.org/x'; fetch(`${base}${rest}`)\"",
  ]
  for (const command of commands) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.kind, 'network-target-unverified', command)
    assert.equal(result.runtimeGuardRequired, true, command)
    assert.equal(result.localOnly, undefined, command)
    const denial = guardToolCall(pwsh(command))
    assert.ok(denial, command)
    assert.equal(denial.info.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED', command)
    assert.match(denial.reason, /无法确认.*本次未执行/, command)
    assert.doesNotMatch(denial.reason, /拦截|下载命令|下载管家|交给下载/, command)
  }
})

test('guard: verified loopback Node and read-only Python clients stay allowed', () => {
  const commands = [
    `node -e "const id='job-1'; fetch('http://127.0.0.1:8899/api/jobs/' + id).then(r=>r.text())"`,
    `node -e "const base='http://127.0.0.1:8899'; const id='job-1'; const url=base+'/api/jobs/'+id; fetch(url).then(r=>r.text())"`,
    `node -e 'const id="job-1"; const url=\`http://localhost:8899/api/jobs/\${id}\`; fetch(url)'`,
    `node -e "fetch(['http://127.0.0.1:8899','api','jobs'].join('/'))"`,
    `node -e "const id='job-1'; fetch('http://127.0.0.1:8899/api/'.concat(id))"`,
    `node -e "fetch('http://127.0.0.1:8899/search?q=a+b'); console.log('please join( group')"`,
    `node -e "const url='http://127.0.0.1:8899/api/status'; const total=1+2; console.log('total='+total+', items='+['a','b'].join(',')); fetch(url)"`,
    `node -e "const http=require('node:http'); http.get('http://127.0.0.1:8899/api/'+id, r=>console.log(r.statusCode))"`,
    `node -e "const axios=require('axios'); axios.get('http://127.0.0.1:8899/api/'+id).then(r=>console.log(r.data))"`,
    `node -e "const url=new URL('/api/jobs/'+id,'http://127.0.0.1:8899'); fetch(url)"`,
    `node -e "const http=require('node:http'); http.get({ hostname: '127.0.0.1', port: 8899, path: '/api/'+id }, r=>console.log(r.statusCode))"`,
    `python -c "import requests; print(requests.get('http://127.0.0.1:8899/api/jobs/' + id).json())"`,
    `python -c "import requests; total=1+2; print(total); print(requests.get('http://127.0.0.1:8899/api/status').json())"`,
    `python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8899/api/jobs/' + id).read())"`,
  ]
  for (const command of commands) {
    const result = analyzeCommand(command)
    if (command.startsWith('node ')) {
      assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
      assert.equal(result.localOnly, true, command)
      assert.equal(guardToolCall(pwsh(command)), undefined, command)
    } else {
      assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
      assert.equal(result.localOnly, true, command)
      assert.equal(result.kind, undefined, command)
      assert.equal(guardToolCall(pwsh(command)), undefined, command)
    }
  }
})

test('guard: local literal cannot make a disguised Node or Python target look local-only', () => {
  const nodeCases = [
    `node -e "fetch('http://127.0.0.1:8899/api/status'); fetch('ht'+'tps://example.org/payload.bin')"`,
    `node -e "const u=process.env.REMOTE_URL; fetch('http://127.0.0.1:8899/'); fetch(u)"`,
    `node -e "const base='http://127.0.0.1:8899'; let target=base; target=process.env.X; fetch(target)"`,
    `node -e "const base='http://127.0.0.1:8899'; fetch(base.replace('127.0.0.1','example.org')+'/x')"`,
    `node -e "fetch(['https://', 'example.org', 'payload.bin'].join('/'))"`,
    `node -e "function go(url){return fetch(url)}; go('http://127.0.0.1:8899/')"`,
    `node -e "const http=require('node:http'); http.get({ hostname: 'example.org', path: '/'+p }, r=>console.log(r.statusCode)); console.log('http://127.0.0.1:8899/')"`,
    `node -e "void 'http://127.0.0.1:8899/'; require('http').get({hostname:'example.org',port:80,path:'/payload.bin'},r=>r.resume())"`,
    `node -e "const s=process.env.S,h=process.env.H; fetch('http://127.0.0.1:8899/'); fetch(\`\${s}://\${h}/x\`)"`,
    `node -e "fetch('http://127.0.0.1:8899/'); fetch('http://127.0.0.1:8899/'.replace('127.0.0.1:8899','example.org'))"`,
    `node -e "fetch('http://127.0.0.1:8899/'); fetch(Buffer.from('68747470733a2f2f6578616d706c652e6f72672f78','hex').toString())"`,
    `node -e "fetch('http://127.0.0.1:8899/'); fetch(String.fromCharCode(115,101,99,114,101,116))"`,
    `node -e "fetch('http://127.0.0.1:8899/'); fetch('h\\u0074tps://example.org/x')"`,
    `node -e "const u=require('fs').readFileSync('u.txt','utf8').trim(); fetch('http://127.0.0.1:8899/'); fetch(u)"`,
  ]
  for (const command of nodeCases) {
    const result = analyzeCommand(command)
    assert.notEqual(result.localOnly, true, command + ' -> ' + JSON.stringify(result))
    assert.ok(result.blocked === true || result.runtimeGuardRequired === true, command + ' -> ' + JSON.stringify(result))
  }
  for (const command of [
    `python -c "import requests; requests.get(base + '/api')"`,
    `python -c "import os, requests; requests.get(os.environ['REMOTE_TARGET'])"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); requests.get('http://127.0.0.1:8899/'.replace('127.0.0.1:8899','example.org'))"`,
    `python -c "import requests; requests.get(bytes.fromhex('68747470733a2f2f6578616d706c652e6f72672f78').decode())"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); requests.get('https://example.org/' + path)"`,
  ]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.notEqual(result.localOnly, true)
  }
})

test('guard: an upload response turned into a file is still a download', () => {
  for (const command of [
    `node -e "fetch('https://example.org/x.bin',{method:'POST',body:'x'}).then(r=>r.arrayBuffer()).then(b=>require('fs').writeFileSync('x.bin',Buffer.from(b)))"`,
    `node -e "fetch('https://example.org/x.bin',{method:'POST',body:'x'}).then(r=>r.blob())"`,
    `node -e "fetch('https://example.org/x.bin',{method:'POST',body:'x'}).then(r=>r.body)"`,
  ]) {
    assert.equal(analyzeCommand(command).blocked, true, command)
  }
  assert.equal(analyzeCommand(`node -e "fetch('https://upload.example.org/api',{method:'POST',body:'hello'}).then(r=>console.log(r.status))"`).blocked, false)
})

test('guard: unverified Python targets get an honest actionable warning, not a download handoff', () => {
  const command = `python -c "import requests; requests.get(base + '/api')"`
  const result = analyzeCommand(command)
  assert.equal(result.kind, 'network-target-unverified')
  assert.equal(result.url, '')
  const denial = guardToolCall(pwsh(command))
  assert.ok(denial)
  assert.equal(denial.info.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED')
  assert.match(denial.reason, /无法确认.*(?:本机|目标)/)
  assert.doesNotMatch(denial.reason, /仅访问本机 API.*不会被拦截/)
  assert.doesNotMatch(denial.reason, /原样传给下载管家/)
  assert.match(denial.reason, /本次未执行/)
  assert.doesNotMatch(denial.reason, /拦截|下载命令|下载管家|交给下载/)
  const detailed = guardToolCallDetailed(pwsh(command))
  assert.equal(detailed.kind, 'network-target-unverified')
  assert.equal(detailed.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED')
  assert.deepEqual(detailed.handoff, { tool: 'steward_download', arguments: {} })
})

test('guard: a proven local call cannot cover an unaccounted second network exit', () => {
  const local = `fetch('http://127.0.0.1:8899/'); `
  for (const command of [
    `node -e "${local}globalThis['fetch'](['https:','/','/example.org/x'].join(''))"`,
    `node -e "${local}const {get}=require('node:https'); get(['https:','/','/example.org/x'].join(''))"`,
  ]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.kind, 'network-target-unverified', command)
    assert.equal(result.runtimeGuardRequired, true, command)
    assert.equal(result.localOnly, undefined, command)
    const denial = guardToolCall(pwsh(command))
    assert.ok(denial, command)
    assert.equal(denial.info.code, 'STEWARD_NETWORK_TARGET_UNVERIFIED', command)
    assert.doesNotMatch(denial.reason, /下载命令|下载管家|交给下载/, command)
  }
  for (const command of [
    `node -e "${local}const {request}=require('node:http'); request('http://127.0.0.1:8899/ok'); request('https://example.org/x')"`,
    `node -e "${local}const https=require('node:https'); const h=https.get; h('https://example.org/x')"`,
    `node -e "${local}const f=globalThis.fetch; f('https://example.org/x')"`,
    `python -c "import requests; import requests as r; requests.get('http://127.0.0.1:8899/'); r.get(''.join(['https:', '/', '/example.org/x']))"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); __import__('requests').get('https://example.org/x')"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); getattr(requests, 'get')('https://example.org/x')"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); import importlib; importlib.import_module('requests').get('https://example.org/x')"`,
    `python -c "import requests; requests.get('http://127.0.0.1:8899/'); from requests import get; get('https://example.org/x')"`,
  ]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.localOnly, undefined, command)
    const denial = guardToolCall(pwsh(command))
    assert.ok(denial, command)
    assert.match(denial.reason, /无法确认|下载/)
    assert.doesNotMatch(denial.reason, /原样传给下载管家/)
  }
})

test('guard: explicit local-only Node aliases and read-only Python calls remain allowed', () => {
  for (const command of [
    `node -e "fetch('http://127.0.0.1:8899/a'); fetch('http://127.0.0.1:8899/b/' + id)"`,
    `node -e "const f=fetch; f('http://127.0.0.1:8899/a'); f('http://127.0.0.1:8899/b/' + id)"`,
    `node -e "const http=require('node:http'); http.get('http://127.0.0.1:8899/a'); http.get('http://127.0.0.1:8899/b/' + id)"`,
  ]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.localOnly, true, command)
  }
  const python = `python -c "import requests; requests.get('http://127.0.0.1:8899/a'); requests.get('http://127.0.0.1:8899/b/' + id)"`
  const result = analyzeCommand(python)
  assert.equal(result.blocked, false, JSON.stringify(result))
  assert.equal(result.localOnly, true)
  assert.equal(guardToolCall(pwsh(python)), undefined)
})
