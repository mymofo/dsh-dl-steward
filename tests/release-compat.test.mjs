import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('0.4.10 declares DSH 0.4.x compatibility consistently in package and docs', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.version, '0.4.10')
  assert.equal(pkg.engines.node, '>=20')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.1 <0.5.0-0')
  for (const name of ['README.md', 'README.en.md']) {
    const text = read(name)
    assert.match(text, /当前版本 `0\.4\.10`|current version `0\.4\.10`/)
    assert.match(text, /dsh-dl-steward@0\.4\.10/)
    assert.match(text, /0\.3\.x–0\.4\.x/)
  }
  assert.match(read('CHANGELOG.md'), /^## 0\.4\.10 — 2026-12-28/m)
})
