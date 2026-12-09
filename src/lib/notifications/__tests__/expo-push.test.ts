import { describe, expect, it, vi } from 'vitest'
import { EXPO_PUSH_URL, sendExpoPush, type ExpoPushMessage } from '../expo-push'

const message = (n: number): ExpoPushMessage => ({ to: `ExponentPushToken[${n}]`, body: 'Din byrå har en fråga', data: { url: 'se.accounted.app:/questions/q' } })

function answering(...bodies: unknown[]) {
  const fetchMock = vi.fn()
  for (const body of bodies) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }))
  return fetchMock
}

describe('sendExpoPush', () => {
  it('posts the messages to Expo and counts the tickets, collecting DeviceNotRegistered', async () => {
    const fetchMock = answering({
      data: [
        { status: 'ok', id: 't1' },
        { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } },
        { status: 'error', message: 'too big', details: { error: 'MessageTooBig' } },
      ],
    })

    const outcome = await sendExpoPush([message(1), message(2), message(3)], { fetch: fetchMock, env: {} })

    expect(outcome).toEqual({ sent: 1, failed: 2, unregistered: ['ExponentPushToken[2]'] })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(EXPO_PUSH_URL)
    expect(init.method).toBe('POST')
    expect(init.headers).not.toHaveProperty('Authorization')
    expect(JSON.parse(init.body)).toEqual([message(1), message(2), message(3)])
  })

  it('sends the access token as the bearer when one is set', async () => {
    const fetchMock = answering({ data: [{ status: 'ok' }] })
    await sendExpoPush([message(1)], { fetch: fetchMock, env: { EXPO_ACCESS_TOKEN: ' secret ' } })
    expect(fetchMock.mock.calls[0]![1].headers.Authorization).toBe('Bearer secret')
  })

  it('sends at most 100 messages a request', async () => {
    const tickets = (n: number) => ({ data: Array.from({ length: n }, () => ({ status: 'ok' })) })
    const fetchMock = answering(tickets(100), tickets(5))
    const outcome = await sendExpoPush(Array.from({ length: 105 }, (_, i) => message(i)), { fetch: fetchMock, env: {} })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toHaveLength(5)
    expect(outcome).toEqual({ sent: 105, failed: 0, unregistered: [] })
  })

  it('counts a request that fails or is refused as failed, and never throws', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('network'))
    expect(await sendExpoPush([message(1)], { fetch: failing, env: {} })).toEqual({ sent: 0, failed: 1, unregistered: [] })

    const refused = vi.fn().mockResolvedValue(new Response(JSON.stringify({ errors: [{ code: 'PUSH_TOO_MANY' }] }), { status: 429 }))
    expect(await sendExpoPush([message(1), message(2)], { fetch: refused, env: {} })).toEqual({ sent: 0, failed: 2, unregistered: [] })
  })
})
