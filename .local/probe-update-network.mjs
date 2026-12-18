const targets = [
  'https://registry.npmjs.org/dsh-dl-steward/latest',
  'https://api.github.com/repos/mymofo/dsh-dl-steward/releases/latest',
  'https://registry.npmmirror.com/dsh-dl-steward/latest',
  'https://github.com/mymofo/dsh-dl-steward/releases/latest',
]
for (const url of targets) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } })
    console.log(url, r.status, (await r.text()).slice(0, 120))
  } catch (e) {
    console.log(url, 'ERR', e.name, e.message, 'cause=', e.cause?.code, e.cause?.message)
  }
}
