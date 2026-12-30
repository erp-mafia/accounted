import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandResultByHost: vi.fn(async () => ({ brand: null, lookupFailed: false })),
}))

const rpc = vi.fn()
const deleteEq = vi.fn()
const from = vi.fn(() => ({ delete: () => ({ eq: deleteEq }) }))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ rpc, from }),
}))

const sendEmail = vi.fn()
const isConfigured = vi.fn()
vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ sendEmail, isConfigured }),
}))

import { POST } from '../route'

function signIn(user: { id: string; email?: string } | null, status = 401) {
  if (user) {
    requireAuthMock.mockResolvedValue({ user, supabase: {}, error: null })
  } else {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status }),
    })
  }
}

function ask(email: unknown = 'other@testbrand.example') {
  return POST(createMockRequest('/api/account/merge', { method: 'POST', body: { email } }))
}

beforeEach(() => {
  vi.clearAllMocks()
  isConfigured.mockReturnValue(true)
  sendEmail.mockResolvedValue({ success: true, messageId: 'm1' })
  deleteEq.mockResolvedValue({ error: null })
  rpc.mockResolvedValue({
    data: { status: 'created', request_id: 'req-1', from_email: 'other@testbrand.example' },
    error: null,
  })
})

describe('POST /api/account/merge', () => {
  it('returns 401 when unauthenticated', async () => {
    signIn(null)
    const { status } = await parseJsonResponse(await ask())
    expect(status).toBe(401)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('answers the second step when the session has not passed it', async () => {
    signIn(null, 403)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await ask())
    expect(status).toBe(403)
    expect(body.error.code).toBe('AUTH_SECOND_STEP_REQUIRED')
  })

  it('returns 400 for an invalid address', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    const { status } = await parseJsonResponse(await ask('not-an-address'))
    expect(status).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('stores only the hash of the token and mails the link with the token to the other address', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    const { status, body } = await parseJsonResponse<{ data: { sent: boolean; email: string } }>(
      await ask('  Other@Testbrand.example '),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ sent: true, email: 'other@testbrand.example' })
    expect(rpc).toHaveBeenCalledWith('create_account_merge_request', {
      p_into: 'user-1',
      p_email: 'other@testbrand.example',
      p_token_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      p_expires_at: expect.any(String),
    })
    const mail = sendEmail.mock.calls[0]![0] as { to: string; html: string; text: string }
    expect(mail.to).toBe('other@testbrand.example')
    // The link carries the token, whose hash is what the request stored.
    const token = /\/account\/merge\/([A-Za-z0-9_-]+)/.exec(mail.text)![1]!
    const { createHash } = await import('node:crypto')
    expect(createHash('sha256').update(token).digest('hex')).toBe(rpc.mock.calls[0]![1].p_token_hash)
    // The hair space keeps a mail client from making a link of the address.
    expect(mail.text).toContain('me@testbrand.\u200Aexample')
  })

  it('answers an address no login has like a sent link, and mails nothing', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: { status: 'no_account' }, error: null })
    const { status, body } = await parseJsonResponse<{ data: { sent: boolean; email: string } }>(
      await ask('nobody@testbrand.example'),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ sent: true, email: 'nobody@testbrand.example' })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it.each([
    ['same_account', 400, 'ACCOUNT_MERGE_SAME_ACCOUNT'],
    ['too_soon', 429, 'ACCOUNT_MERGE_TOO_SOON'],
  ])('answers the refusal %s and mails nothing', async (word, status, code) => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: { status: word }, error: null })
    const res = await parseJsonResponse<{ error: { code: string } }>(await ask())
    expect(res.status).toBe(status)
    expect(res.body.error.code).toBe(code)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('removes the request again when the mail cannot be sent, so a retry is not held back', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    sendEmail.mockResolvedValue({ success: false, error: 'provider down' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await ask())
    expect(status).toBe(502)
    expect(body.error.code).toBe('ACCOUNT_MERGE_MAIL_FAILED')
    expect(from).toHaveBeenCalledWith('account_merges')
    expect(deleteEq).toHaveBeenCalledWith('id', 'req-1')
  })

  it('removes the request when no mail service is configured', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    isConfigured.mockReturnValue(false)
    const { status } = await parseJsonResponse(await ask())
    expect(status).toBe(502)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(deleteEq).toHaveBeenCalledWith('id', 'req-1')
  })

  it('answers a failure, not a refusal, when the database call fails', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: null, error: { message: 'connection reset', code: '08006' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await ask())
    expect(status).toBe(500)
    expect(body.error.code).toBe('ACCOUNT_MERGE_FAILED')
  })
})
