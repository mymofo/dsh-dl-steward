import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('task strip: every fresh mount starts minimized and ignores stale localStorage state', () => {
  assert.match(source, /var expandPair = React\.useState\(false\)/)
  const init = source.slice(source.indexOf('var expandPair = React.useState(false)'), source.indexOf('var expanded = expandPair[0]'))
  assert.ok(init.length > 0)
  assert.doesNotMatch(init, /localStorage|sessionStorage/)
  const toggle = source.slice(source.indexOf('function toggle()'), source.indexOf('function executeAction'))
  assert.match(toggle, /setExpanded\(next\)/)
  assert.doesNotMatch(toggle, /localStorage|sessionStorage|LS_KEY/)
  assert.equal(source.includes('dsh-dl-steward.expanded'), false)
})

test('task strip: only the explicit header click path expands the panel', () => {
  const setCalls = [...source.matchAll(/setExpanded\(/g)]
  assert.equal(setCalls.length, 1)
  const toggle = source.slice(source.indexOf('function toggle()'), source.indexOf('function executeAction'))
  assert.match(toggle, /var next = !expanded/)
  assert.match(source, /onClick: toggle/)
  assert.match(source, /'data-expanded': expanded \? 'true' : 'false'/)
})
