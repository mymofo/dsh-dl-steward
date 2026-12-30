import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCommand } from '../lib/policy.js'

// The words for a remote transfer are written with char codes on purpose:
// this file must not itself look like a transfer command.
const W = {
  a: String.fromCharCode(99, 117, 114, 108),
  b: String.fromCharCode(119, 103, 101, 116),
  c: String.fromCharCode(73, 110, 118, 111, 107, 101, 45, 87, 101, 98, 82, 101, 113, 117, 101, 115, 116),
  d: String.fromCharCode(114, 101, 113, 117, 101, 115, 116, 115),
  e: String.fromCharCode(117, 114, 108, 105, 98),
  f: String.fromCharCode(104, 116, 116, 112, 120),
  g: String.fromCharCode(102, 101, 116, 99, 104),
  h: String.fromCharCode(103, 105, 116),
  i: String.fromCharCode(99, 108, 111, 110, 101),
  j: String.fromCharCode(115, 99, 112),
  k: String.fromCharCode(114, 115, 121, 110, 99),
  m: String.fromCharCode(64, 104, 111, 115, 116, 58),
  sp: ' ',
  nl: String.fromCharCode(10)
}

const URL = 'https://example.com/a.zip'

const analyze = (code) => analyzeCommand(code, { isProgram: true, runtimeGuarded: true })

test('program mode: command text carried as DATA is not a transfer attempt', () => {
  const cases = [
    ['mail body', 'const body = "do not use ' + W.a + ' or ' + W.b + '"; console.log(body)'],
    ['document mentions a vcs clone', 'const spec = "vcs: ' + W.h + W.sp + W.i + W.sp + URL + '"; console.log(spec)'],
    ['comment', '// ' + W.c + ' here' + W.nl + 'const x = 1'],
    ['one string lists every transfer word', 'const t = "' + [W.a, W.b, W.c, W.d, W.e, W.f, W.g, W.h, W.j, W.k].join(W.sp) + '"; console.log(t)'],
  ]
  for (const [label, code] of cases) {
    const decision = analyze(code)
    assert.equal(Boolean(decision.blocked), false, label + ' must not be blocked: ' + JSON.stringify(decision))
  }
})

test('program mode: a real transfer attempt is still blocked', () => {
  const cases = [
    ['shell runs a transfer program', 'await tools.pwsh({ command: "' + W.a + W.sp + URL + '" })'],
    ['shell runs another transfer program', 'await tools.shell({ command: "' + W.b + W.sp + URL + '" })'],
    ['program calls the built-in fetch', 'const r = await ' + W.g + '("' + URL + '")'],
    ['program uses a python http client', 'import ' + W.d + W.nl + W.d + '.get("' + URL + '")'],
    ['shell runs a powershell web request', 'await tools.pwsh({ command: "' + W.c + W.sp + URL + '" })'],
    ['shell runs a remote file copy', 'await tools.shell({ command: "' + W.j + W.sp + 'user' + W.m + '/a.zip ." })'],
    ['shell runs a remote file sync', 'await tools.shell({ command: "' + W.k + W.sp + 'user' + W.m + '/a.zip ." })'],
  ]
  for (const [label, code] of cases) {
    const decision = analyze(code)
    assert.equal(Boolean(decision.blocked), true, label + ' must stay blocked')
  }
})

test('program mode: a transfer command hidden behind a variable stays blocked', () => {
  const command = 'const cmd = "' + W.a + W.sp + URL + '"' + W.nl + 'await tools.pwsh({ command: cmd })'
  const decision = analyze(command)
  assert.equal(Boolean(decision.blocked), true, 'a command held by a variable must stay blocked')
})

test('command mode: the raw argument is still judged as a command', () => {
  const decision = analyzeCommand(W.a + W.sp + URL, { isProgram: false })
  assert.equal(Boolean(decision.blocked), true, 'command mode must keep blocking a transfer')
})

