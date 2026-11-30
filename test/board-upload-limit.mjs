import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createFixture } from './support/ria-fixture.mjs'

// /board-upload carries base64 JSON; the router's default readBody limit (64KB)
// rejected any real screenshot (a 60KB PNG was already "fetch failed").
const fixture = await createFixture({ stateDefault: true })
const server = createServer((req, res) => fixture.service.httpHandler(req, res))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port + '/plugins/dsh-ria/api'
const upload = async bytes => {
  const response = await fetch(base + '/board-upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'shot.png', mime: 'image/png', data: Buffer.alloc(bytes, 7).toString('base64') }),
  })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}
try {
  // A 200KB screenshot (≈273KB body) must pass: this is the reported failure.
  const shot = await upload(200 * 1024)
  assert.equal(shot.status, 200, JSON.stringify(shot.body))
  assert.equal(shot.body.size, 200 * 1024)

  // The 10MB business limit still applies: an 11MB file reaches boardUpload and
  // is rejected there (not by the transport limit).
  const tooBig = await upload(11 * 1024 * 1024)
  assert.equal(tooBig.status, 413, JSON.stringify(tooBig.body))
  assert.equal(tooBig.body.code, 'upload_too_large')
  console.log('board upload limit ok')
} finally {
  await new Promise(resolve => server.close(resolve))
  fixture.cleanup()
}
