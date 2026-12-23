import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCommand, guardToolCall } from '../lib/policy.js'

const py = (code) => `python -c "${code}"`
const allowed = (command) => {
  const verdict = analyzeCommand(command)
  assert.equal(verdict.blocked, false, command + ' => ' + JSON.stringify(verdict))
  assert.equal(verdict.localOnly, true, command)
  assert.equal(guardToolCall({ name: 'pwsh', arguments: { command } }) == null, true, command)
}
const blocked = (command, kind) => {
  const verdict = analyzeCommand(command)
  assert.equal(verdict.blocked, true, command)
  if (kind) assert.equal(verdict.kind, kind, command + ' => ' + JSON.stringify(verdict))
  assert.ok(guardToolCall({ name: 'pwsh', arguments: { command } }), command)
}

test('python loopback read-only calls accept literal timeout/headers/params kwargs and url= keyword', () => {
  allowed(py("import requests; print(requests.get('http://127.0.0.1:3000/api', timeout=5).text)"))
  allowed(py("import requests; print(requests.get('http://127.0.0.1:3000/api', headers={'Accept': 'application/json'}).json())"))
  allowed(py("import requests; print(requests.get('http://127.0.0.1:3000/api', headers={'Accept':'application/json'}, timeout=(3, 7)).text)"))
  allowed(py("import requests; print(requests.get(url='http://127.0.0.1:3000/api', allow_redirects=False, verify=False).text)"))
  allowed(py("import requests; print(requests.get('http://127.0.0.1:3000/api', params={'q': 'x'}).text)"))
  allowed(py("import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:3000/api', timeout=5).read())"))
})

test('python loopback response literal-key subscripts stay allowed', () => {
  allowed(py("import requests; print(requests.get('http://localhost:3000/api').json()['status'])"))
  allowed(py("import requests; print(requests.get('http://127.0.0.1:3000/api').json()['data']['items'])"))
})

test('python loopback read-only calls reject executable or non-read-only arguments', () => {
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', headers=eval('x')).text)"), 'network-target-unverified')
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', headers={'A': __import__('os').system('id')}).text)"), 'network-target-unverified')
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', headers={'A': 'b'} + eval('x')).text)"), 'network-target-unverified')
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', data={'a': 'b'}).text)"), 'network-target-unverified')
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', timeout=5).text); open('x', 'w').write('no')"), 'network-target-unverified')
  blocked(py("import requests; print(requests.post('http://127.0.0.1:3000/api', timeout=5).text)"), 'local-http-tool-required')
})

test('python remote targets and computed subscripts remain blocked', () => {
  blocked(py("import requests; print(requests.get('https://example.org/file.bin', timeout=5).text)"))
  blocked(py("import requests; print(requests.get('http://127.0.0.1:3000/api', timeout=5).text); print(requests.get('https://example.org/b').text)"))
  const computed = analyzeCommand(py("import requests; k='status'; print(requests.get('http://127.0.0.1:3000/api').json()[k])"))
  assert.equal(computed.blocked, true)
})
