import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCommand, guardToolCall, guardToolCallDetailed } from '../lib/policy.js'

const pwsh = (command) => ({ name: 'pwsh', arguments: { command } })

test('guard: loopback status/log API with .NET file IO and quoted domains is allowed', () => {
  const commands = [
    `$root='D:\\AI\\Deepseek\\work\\test\\github-accelerator-rs\\smoke-data2';
$token=(Get-Content "$root\\runtime\\web-token.txt" -Raw).Trim(); $h=@{'X-GHA-Token'=$token}; $s=Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/status' -Headers $h -TimeoutSec 20; $s | ConvertTo-Json -Depth 6 -Compress | Select-Object -First 1; Write-Output '---UTF8 log---'; [System.IO.File]::ReadAllText("$root\\runtime\\app.log",[System.Text.Encoding]::UTF8)`,
    `Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/status'; Write-Output 'example.com'`,
    `irm http://localhost:17891/api/status`,
    `$s=Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/status'; [System.IO.File]::ReadAllText('C:\\tmp\\app.log')`,
  ]
  for (const command of commands) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, false, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.localOnly, true)
    assert.equal(guardToolCall(pwsh(command)), undefined)
    assert.equal(guardToolCallDetailed(pwsh(command)), undefined)
  }
})

test('guard: remote HTTP clients stay blocked, explain the real cause and never leak the URL', () => {
  const remote = `Invoke-RestMethod -Uri 'https://example.org/api/status'`
  const result = analyzeCommand(remote)
  assert.equal(result.blocked, true)
  assert.equal(result.kind, 'download-command')
  const denial = guardToolCall(pwsh(remote))
  assert.ok(denial)
  assert.match(denial.reason, /命令行联网或下载行为/)
  assert.match(denial.reason, /download-command/)
  assert.match(denial.reason, /steward_download/)
  assert.match(denial.reason, /127\.0\.0\.1 \/ localhost \/ ::1/)
  assert.doesNotMatch(denial.reason, /文件直链由/)
  assert.equal(denial.reason.includes('example.org'), false)
  assert.equal(JSON.stringify(denial).includes('example.org'), false)
  const detailed = guardToolCallDetailed(pwsh(remote))
  assert.equal(detailed.kind, 'download-command')
  assert.equal(detailed.reason, denial.reason)
  // Only the machine-readable handoff carries the original URL.
  assert.deepEqual(detailed.handoff, { tool: 'steward_download', arguments: { urls: ['https://example.org/api/status'] } })
})

test('guard: local status calls do not mask a second remote request, proxy-download or GHD bypass', () => {
  for (const command of [
    `Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/status'; Invoke-RestMethod https://example.org/api/status`,
    `$env:HTTP_PROXY='http://127.0.0.1:7890'; Invoke-RestMethod https://example.org/api/status`,
  ]) {
    const result = analyzeCommand(command)
    assert.equal(result.blocked, true, command + ' -> ' + JSON.stringify(result))
    assert.equal(result.kind, 'download-command')
  }
  const bypass = `Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/status'; ghd add https://example.org/file.zip`
  const result = analyzeCommand(bypass)
  assert.equal(result.blocked, true)
  assert.equal(result.kind, 'ghd-cli-bypass')
  const denial = guardToolCall(pwsh(bypass))
  assert.match(denial.reason, /ghd add\/probe 绕过下载管家/)
  assert.match(denial.reason, /steward_download/)
  assert.equal(denial.reason.includes('example.org'), false)
})
