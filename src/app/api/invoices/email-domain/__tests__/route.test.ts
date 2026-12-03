import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'
import { checkRecipientDomain } from '@/lib/email/recipient-domain'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

function get(searchParams: Record<string, string>) {
  return GET(createMockRequest('/api/invoices/email-domain', { method: 'GET', searchParams }), {
    params: Promise.resolve({}),
  })
}

describe('GET /api/invoices/email-domain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const { status } = await parseJsonResponse(await get({ domain: 'example.se' }))

    expect(status).toBe(401)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('returns 400 without a domain', async () => {
    const { status } = await parseJsonResponse(await get({}))

    expect(status).toBe(400)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('returns 400 on something that is not a domain', async () => {
    const { status } = await parseJsonResponse(await get({ domain: 'localhost' }))

    expect(status).toBe(400)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('says when the domain takes no mail, asking DNS for the normalised domain', async () => {
    vi.mocked(checkRecipientDomain).mockResolvedValueOnce({ domain: 'exmaple.se', status: 'no_mail' })

    const { status, body } = await parseJsonResponse<{ data: { domain: string; status: string } }>(
      await get({ domain: ' Exmaple.SE ' }),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ domain: 'exmaple.se', status: 'no_mail' })
    expect(checkRecipientDomain).toHaveBeenCalledWith('exmaple.se')
  })

  it('passes an unclear DNS answer on as unknown', async () => {
    const { status, body } = await parseJsonResponse<{ data: { domain: string; status: string } }>(
      await get({ domain: 'example.se' }),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ domain: 'example.se', status: 'unknown' })
  })

  it('answers 429 once a person has asked 60 times in a minute', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-burst' } } })
    for (let i = 0; i < 60; i++) {
      const { status } = await parseJsonResponse(await get({ domain: 'example.se' }))
      expect(status).toBe(200)
    }

    const { status } = await parseJsonResponse(await get({ domain: 'example.se' }))

    expect(status).toBe(429)
  })
})
