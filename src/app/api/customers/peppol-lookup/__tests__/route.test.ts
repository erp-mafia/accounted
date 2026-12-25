import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import { PeppolTransportError, type PeppolTransport } from '@/lib/invoices/peppol-transport'
import { peppolLookupRefusalMessage } from '@/lib/customers/peppol-lookup-refusal'

const { supabase } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const writeCheck = { ok: true }
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: () => Promise.resolve(writeCheck.ok ? { ok: true } : { ok: false, response: NextResponse.json({ error: 'Endast läsbehörighet.' }, { status: 403 }) }),
}))

const readSandboxFlagMock = vi.fn()
vi.mock('@/lib/sandbox/guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sandbox/guard')>()
  return { ...actual, readSandboxFlag: (...args: unknown[]) => readSandboxFlagMock(...args) }
})

const rateLimitMock = vi.fn()
vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: (...args: unknown[]) => rateLimitMock(...args),
}))

const lookupRecipient = vi.fn()
const availabilityMock = vi.fn()
const getTransportMock = vi.fn()
vi.mock('@/lib/invoices/peppol-transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/invoices/peppol-transport')>()
  return {
    ...actual,
    getPeppolTransportAvailability: () => availabilityMock(),
    getPeppolTransport: (provider: string) => getTransportMock(provider),
  }
})

import { POST } from '../route'

function lookup(orgNumber: unknown) {
  return POST(
    createMockRequest('/api/customers/peppol-lookup', { method: 'POST', body: { org_number: orgNumber } }),
    { params: Promise.resolve({}) },
  )
}

describe('POST /api/customers/peppol-lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writeCheck.ok = true
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
    readSandboxFlagMock.mockResolvedValue(false)
    rateLimitMock.mockResolvedValue({ ok: true })
    availabilityMock.mockResolvedValue({ available: true, provider: 'peppyrus' })
    getTransportMock.mockResolvedValue({ provider: 'peppyrus', lookupRecipient } as unknown as PeppolTransport)
    lookupRecipient.mockResolvedValue({
      reachable: true,
      participant: { scheme: '0007', identifier: '5591638076' },
      capabilities: [],
      checkedAt: '2026-12-19T00:00:00Z',
    })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const { status } = await parseJsonResponse(await lookup('559163-8076'))
    expect(status).toBe(401)
    expect(lookupRecipient).not.toHaveBeenCalled()
  })

  it('returns 403 for a viewer before any limiter or access-point work', async () => {
    writeCheck.ok = false
    const { status } = await parseJsonResponse(await lookup('559163-8076'))
    expect(status).toBe(403)
    expect(rateLimitMock).not.toHaveBeenCalled()
    expect(lookupRecipient).not.toHaveBeenCalled()
  })

  it('looks the org number up as 0007 and answers the Peppol id when it receives', async () => {
    const { status, body } = await parseJsonResponse<{ data: { reachable: boolean; peppol_id: string } }>(await lookup('559163-8076'))
    expect(status).toBe(200)
    expect(lookupRecipient).toHaveBeenCalledWith({ scheme: '0007', identifier: '5591638076' })
    expect(getTransportMock).toHaveBeenCalledWith('peppyrus')
    expect(body.data).toMatchObject({ reachable: true, peppol_id: '0007:5591638076' })
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'customers:peppol-lookup', identifier: 'company-1:user-1' }))
  })

  it('says when the org number is not in Peppol', async () => {
    lookupRecipient.mockResolvedValue({
      reachable: false,
      participant: { scheme: '0007', identifier: '5591638076' },
      reasonCode: 'NOT_REGISTERED',
      checkedAt: '2026-12-19T00:00:00Z',
    })
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await lookup('5591638076'))
    expect(status).toBe(200)
    expect(body.data).toEqual({ reachable: false, peppol_id: '0007:5591638076', reason_code: 'NOT_REGISTERED' })
  })

  it('refuses an invalid org number and a personnummer without calling the network', async () => {
    for (const value of ['123', '559163-8077', '19900101-2385']) {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await lookup(value))
      expect(status, value).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
    }
    expect(lookupRecipient).not.toHaveBeenCalled()
  })

  it('words the personnummer refusal so the form shows it, GLN alternative included, in either language', async () => {
    const { body } = await parseJsonResponse(await lookup('19900101-2385'))
    const en = peppolLookupRefusalMessage(body, 'en')
    const sv = peppolLookupRefusalMessage(body, 'sv')
    expect(en).toContain('sole trader')
    expect(en).toContain('GLN (0088)')
    expect(sv).toContain('enskild firma')
    expect(sv).toContain('GLN (0088)')
  })

  it('never looks up from the demo company', async () => {
    readSandboxFlagMock.mockResolvedValue(true)
    const { status, body } = await parseJsonResponse<{ sandbox_blocked?: boolean }>(await lookup('5591638076'))
    expect(status).toBe(403)
    expect(body.sandbox_blocked).toBe(true)
    expect(lookupRecipient).not.toHaveBeenCalled()
  })

  it('fails closed when the sandbox flag cannot be read', async () => {
    readSandboxFlagMock.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await lookup('5591638076'))
    expect(status).toBe(503)
    expect(body.error.code).toBe('TRANSIENT_ERROR')
    expect(availabilityMock).not.toHaveBeenCalled()
    expect(lookupRecipient).not.toHaveBeenCalled()
  })

  it('answers 429 when the user is over the limit, and goes ahead when the limiter store fails', async () => {
    rateLimitMock.mockResolvedValueOnce({ ok: false })
    const limited = await parseJsonResponse<{ error: { code: string } }>(await lookup('5591638076'))
    expect(limited.status).toBe(429)
    expect(limited.body.error.code).toBe('RATE_LIMITED')
    expect(lookupRecipient).not.toHaveBeenCalled()

    rateLimitMock.mockRejectedValueOnce(new Error('redis down'))
    const allowed = await parseJsonResponse(await lookup('5591638076'))
    expect(allowed.status).toBe(200)
    expect(lookupRecipient).toHaveBeenCalledTimes(1)
  })

  it('answers PEPPOL_TRANSPORT_UNAVAILABLE without an access point', async () => {
    availabilityMock.mockResolvedValue({ available: false, reason: 'not_configured' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await lookup('5591638076'))
    expect(status).toBe(503)
    expect(body.error.code).toBe('PEPPOL_TRANSPORT_UNAVAILABLE')
  })

  it('answers PEPPOL_LOOKUP_FAILED when the access point cannot look up', async () => {
    lookupRecipient.mockRejectedValue(new PeppolTransportError('timeout', { code: 'PEPPOL_TIMEOUT', retryable: true }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await lookup('5591638076'))
    expect(status).toBe(502)
    expect(body.error.code).toBe('PEPPOL_LOOKUP_FAILED')
  })
})
