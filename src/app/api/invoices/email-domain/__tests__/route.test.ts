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

type Answer = { data: { domains: Array<{ domain: string; status: string }> } }

function get(...domains: string[]) {
  const query = new URLSearchParams(domains.map((domain) => ['domain', domain]))
  return GET(createMockRequest(`/api/invoices/email-domain?${query}`, { method: 'GET' }), {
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

    const { status } = await parseJsonResponse(await get('example.se'))

    expect(status).toBe(401)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('returns 400 without a domain', async () => {
    const { status } = await parseJsonResponse(await get())

    expect(status).toBe(400)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('returns 400 on something that is not a domain', async () => {
    const { status } = await parseJsonResponse(await get('localhost'))

    expect(status).toBe(400)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('says when the domain takes no mail, asking DNS for the normalised domain', async () => {
    vi.mocked(checkRecipientDomain).mockResolvedValueOnce({ domain: 'exmaple.se', status: 'no_mail' })

    const { status, body } = await parseJsonResponse<Answer>(
      await get(' Exmaple.SE '),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ domains: [{ domain: 'exmaple.se', status: 'no_mail' }] })
    expect(checkRecipientDomain).toHaveBeenCalledWith('exmaple.se')
  })

  it('passes an unclear DNS answer on as unknown', async () => {
    const { status, body } = await parseJsonResponse<Answer>(
      await get('example.se'),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ domains: [{ domain: 'example.se', status: 'unknown' }] })
  })

  it("answers a batch's domains in the order asked, and one that is no domain as unknown", async () => {
    vi.mocked(checkRecipientDomain).mockImplementation(async (domain) => ({ domain, status: domain === 'exmaple.se' ? 'no_mail' : 'ok' }))

    const { status, body } = await parseJsonResponse<Answer>(await get('example.se', 'localhost', 'exmaple.se'))

    expect(status).toBe(200)
    expect(body.data.domains).toEqual([
      { domain: 'example.se', status: 'ok' },
      { domain: 'localhost', status: 'unknown' },
      { domain: 'exmaple.se', status: 'no_mail' },
    ])
  })

  it('returns 400 for more domains than one request takes', async () => {
    const { status } = await parseJsonResponse(await get(...Array.from({ length: 51 }, (_, i) => `d${i}.se`)))

    expect(status).toBe(400)
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })

  it('answers 429 once a person has asked about 300 domains in a minute, however few requests they came in', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-burst' } } })
    const batch = Array.from({ length: 50 }, (_, i) => `d${i}.se`)
    for (let i = 0; i < 6; i++) expect((await get(...batch)).status).toBe(200)
    expect(checkRecipientDomain).toHaveBeenCalledTimes(300)

    expect((await get('example.se')).status).toBe(429)
    expect(checkRecipientDomain).toHaveBeenCalledTimes(300)
  })
})
