import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('current 0.4.x release declares DSH 0.4.x compatibility consistently in package and docs', () => {
  const pkg = JSON.parse(read('package.json'))
  const version = pkg.version
  assert.match(version, /^0\.4\.\d+$/)
  const escaped = version.replaceAll('.', '\\.')
  assert.equal(pkg.engines.node, '>=20')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.1 <0.5.0-0')
  for (const name of ['README.md', 'README.en.md']) {
    const text = read(name)
    assert.match(text, new RegExp('当前版本 `' + escaped + '`|current version `' + escaped + '`'))
    assert.match(text, new RegExp('dsh-dl-steward@' + escaped))
    assert.match(text, /0\.3\.x–0\.4\.x/)
  }
  assert.match(read('CHANGELOG.md'), new RegExp('^## ' + escaped + ' — \\d{4}-\\d{2}-\\d{2}', 'm'))
})
