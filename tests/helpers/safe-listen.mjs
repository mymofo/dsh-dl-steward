import { randomInt } from 'node:crypto'

// WHATWG fetch rejects a fixed list of "bad ports" (including 6000, 6665-6669,
// 10080 and many well-known service ports). Binding a test server to port 0
// lets the OS hand out any free port, which can occasionally land in that list
// and make an otherwise healthy API test fail with `bad port`.
// Keep every local HTTP fixture in this unprivileged range: it contains none
// of fetch's blocked ports and stays clear of ephemeral-port allocation.
export const SAFE_TEST_PORT_MIN = 20000
export const SAFE_TEST_PORT_MAX = 29999

/** Listen on a random port in the known-safe range; retry only on port collision. */
export async function listenSafe(server, host = '127.0.0.1', attempts = 256) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = randomInt(SAFE_TEST_PORT_MIN, SAFE_TEST_PORT_MAX + 1)
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error) }
        const onListening = () => { server.off('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
      return server.address()
    } catch (error) {
      if (error && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) continue
      throw error
    }
  }
  throw new Error('unable to bind a local test server in the safe port range')
}
