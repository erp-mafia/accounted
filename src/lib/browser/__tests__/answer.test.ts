import { expect, it } from 'vitest'
import { answerOf } from '../answer'

const page = (status: number) => async () => new Response('<html>Gateway</html>', { status })
const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })

it.each([
  ['the server did it', json(200, { data: 1 }), { ok: true, status: 200, result: { data: 1 }, lost: false }],
  ['the server refused it', json(409, { error: 'no' }), { ok: false, status: 409, result: { error: 'no' }, lost: false }],
  ['the server failed, and says so', json(500, { error: 'no' }), { ok: false, status: 500, result: { error: 'no' }, lost: false }],
  ['the platform turned it away: it never reached the server', page(403), { ok: false, status: 403, result: {}, lost: false }],
  ['the platform gave up waiting for the server', page(504), { ok: false, status: 504, result: {}, lost: true }],
  ['the answer cannot be read', page(200), { ok: false, status: 200, result: {}, lost: true }],
  ['no connection', () => Promise.reject(new TypeError('Failed to fetch')), { ok: false, status: 0, result: {}, lost: true }],
])('%s', async (_what, request, answer) => {
  expect(await answerOf(request())).toEqual(answer)
})
