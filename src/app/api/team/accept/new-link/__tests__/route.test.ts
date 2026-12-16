import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest } from '@/tests/helpers'

// Work scheduled with after() runs once the answer has left; here it is collected and run by hand.
const later = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => unknown) => {
    later.tasks.push(task)
  },
}))
const createServiceClient = vi.hoisted(() => vi.fn(() => ({ service: 'role' })))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient, createClient: vi.fn() }))
const checkRateLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit }))
const sendNewLinkToInvitee = vi.hoisted(() => vi.fn())
vi.mock('@/lib/company/invitee-new-link', () => ({ sendNewLinkToInvitee }))

import { POST } from '../route'

const TOKEN = `gnubok_inv_${'a'.repeat(43)}`
const post = (body: unknown) =>
  POST(
    createMockRequest('/api/team/accept/new-link', {
      method: 'POST',
      body,
      headers: { 'x-forwarded-for': '203.0.113.7' },
    }),
  )
const runLater = async () => {
  for (const task of later.tasks.splice(0)) await task()
}

beforeEach(() => {
  vi.clearAllMocks()
  later.tasks = []
  checkRateLimit.mockResolvedValue({ ok: true })
  sendNewLinkToInvitee.mockResolvedValue('sent')
})

describe('POST /api/team/accept/new-link', () => {
  it.each([
    ['no token', {}],
    ['a token that is not text', { token: 42 }],
    ['a token of another shape', { token: 'abc' }],
    ['a token with something after it', { token: `${TOKEN}x` }],
  ])('refuses a body with %s (400) and schedules nothing', async (_name, body) => {
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(later.tasks).toHaveLength(0)
    expect(createServiceClient).not.toHaveBeenCalled()
  })

  it('answers before anything is looked up', async () => {
    const res = await post({ token: TOKEN })
    expect(res.status).toBe(200)
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(createServiceClient).not.toHaveBeenCalled()
    expect(sendNewLinkToInvitee).not.toHaveBeenCalled()

    await runLater()
    expect(sendNewLinkToInvitee).toHaveBeenCalledTimes(1)
    expect(sendNewLinkToInvitee.mock.calls[0]![2]).toBe(TOKEN)
  })

  it('gives the same answer whatever came of the request', async () => {
    const answerOf = async (arrange: () => void) => {
      arrange()
      const res = await post({ token: TOKEN })
      await runLater()
      return { status: res.status, body: await res.text(), cache: res.headers.get('cache-control') }
    }
    const sent = await answerOf(() => sendNewLinkToInvitee.mockResolvedValue('sent'))
    expect(sent).toEqual({ status: 200, body: '{"data":{"status":"received"}}', cache: 'private, no-store' })

    for (const outcome of ['unknown_link', 'not_renewable', 'inviter_may_not_invite', 'seats_frozen', 'too_often', 'changed_meanwhile', 'not_sent', 'failed']) {
      expect(await answerOf(() => sendNewLinkToInvitee.mockResolvedValue(outcome))).toEqual(sent)
    }
    expect(await answerOf(() => sendNewLinkToInvitee.mockRejectedValue(new Error('database down')))).toEqual(sent)
    expect(await answerOf(() => checkRateLimit.mockResolvedValue({ ok: false }))).toEqual(sent)
    expect(await answerOf(() => checkRateLimit.mockRejectedValue(new Error('limiter down')))).toEqual(sent)
  })

  it('is limited per network, and past the limit nothing is looked up', async () => {
    checkRateLimit.mockResolvedValue({ ok: false })
    await post({ token: TOKEN })
    await runLater()
    expect(checkRateLimit).toHaveBeenCalledWith({
      prefix: 'invitation:new-link:network',
      identifier: '203.0.113.0/24',
      maxRequests: 20,
      windowMs: 60 * 60 * 1000,
    })
    expect(createServiceClient).not.toHaveBeenCalled()
    expect(sendNewLinkToInvitee).not.toHaveBeenCalled()
  })

  it('sends nothing when the limiter cannot be asked', async () => {
    checkRateLimit.mockRejectedValue(new Error('limiter down'))
    await post({ token: TOKEN })
    await runLater()
    expect(sendNewLinkToInvitee).not.toHaveBeenCalled()
  })
})
