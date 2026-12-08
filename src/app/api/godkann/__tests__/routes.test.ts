/**
 * The token routes of a proposal's BankID link: the link is the only
 * credential, every way a token fails answers the same 404, the start takes
 * one decision, and the answers are never cached.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn(() => ({})) }))
vi.mock('@/lib/pending-operations/bankid-link/links', () => ({ resolveBankIdLink: vi.fn() }))
vi.mock('@/lib/pending-operations/bankid-link/subject', () => ({ describeBankIdLink: vi.fn() }))
vi.mock('@/lib/pending-operations/bankid-link/decide', () => ({
  startBankIdLinkDecision: vi.fn(),
  pollBankIdLinkDecision: vi.fn(),
  cancelBankIdLinkDecision: vi.fn(),
}))

import { cancelBankIdLinkDecision, pollBankIdLinkDecision, startBankIdLinkDecision } from '@/lib/pending-operations/bankid-link/decide'
import { resolveBankIdLink } from '@/lib/pending-operations/bankid-link/links'
import { describeBankIdLink } from '@/lib/pending-operations/bankid-link/subject'
import { bankIdLinkToken } from '@/lib/pending-operations/bankid-link/token'
import { GET } from '../[token]/route'
import { POST as CANCEL } from '../[token]/cancel/route'
import { POST as POLL } from '../[token]/poll/route'
import { POST as START } from '../[token]/start/route'

const LINK = { id: '44444444-4444-4444-8444-444444444444', company_id: '11111111-1111-4111-8111-111111111111', pending_operation_id: '33333333-3333-4333-8333-333333333333' }
let tokenSeq = 0
/** A fresh token per test: budgets are process-wide, and a token that is not well formed has its own. */
const nextToken = () => `${LINK.id}.${String(++tokenSeq).padStart(43, 'A')}`
const params = (token: string) => ({ params: Promise.resolve({ token }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveBankIdLink).mockResolvedValue({ ok: true, link: LINK as never })
})

describe('GET /api/godkann/:token', () => {
  it('answers the page data, never cached', async () => {
    vi.mocked(describeBankIdLink).mockResolvedValue({ company_name: 'Exempelbolaget AB', state: 'open' } as never)
    const token = nextToken()
    const response = await GET(createMockRequest(`/api/godkann/${token}`), params(token))
    const { status, body } = await parseJsonResponse<{ data: { company_name: string } }>(response)
    expect(status).toBe(200)
    expect(body.data.company_name).toBe('Exempelbolaget AB')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it.each(['invalid_format', 'not_found', 'mismatch', 'expired', 'company_archived'] as const)('answers the same 404 for a link that is %s', async (reason) => {
    vi.mocked(resolveBankIdLink).mockResolvedValue({ ok: false, reason })
    const token = nextToken()
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await GET(createMockRequest(`/api/godkann/${token}`), params(token)))
    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(describeBankIdLink).not.toHaveBeenCalled()
  })

  it('answers 404 when the proposal behind the link is gone', async () => {
    vi.mocked(describeBankIdLink).mockResolvedValue(null)
    const token = nextToken()
    expect((await GET(createMockRequest(`/api/godkann/${token}`), params(token))).status).toBe(404)
  })

  it('bounds one link to its budget', async () => {
    vi.mocked(describeBankIdLink).mockResolvedValue({ state: 'open' } as never)
    const token = nextToken()
    let last = 0
    for (let i = 0; i < 61; i++) last = (await GET(createMockRequest(`/api/godkann/${token}`), params(token))).status
    expect(last).toBe(429)
  })

  it('bounds every link of one proposal to the proposal\'s one budget', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
    vi.mocked(describeBankIdLink).mockResolvedValue({ state: 'open' } as never)
    const proposal = '55555555-5555-4555-8555-555555555555'
    const today = bankIdLinkToken({ pending_operation_id: proposal, expires_at: '2026-12-12T00:00:00.000Z' })
    const tomorrow = bankIdLinkToken({ pending_operation_id: proposal, expires_at: '2026-12-13T00:00:00.000Z' })
    for (let i = 0; i < 30; i++) expect((await GET(createMockRequest(`/api/godkann/${today}`), params(today))).status).toBe(200)
    for (let i = 0; i < 30; i++) expect((await GET(createMockRequest(`/api/godkann/${tomorrow}`), params(tomorrow))).status).toBe(200)
    expect((await GET(createMockRequest(`/api/godkann/${tomorrow}`), params(tomorrow))).status).toBe(429)
    vi.unstubAllEnvs()
  })
})

describe('POST /api/godkann/:token/start', () => {
  it('starts a BankID signing of the decision', async () => {
    vi.mocked(startBankIdLinkDecision).mockResolvedValue({ ok: true, data: { auto_start_token: 'a', qr_start_token: 'q', qr_start_secret: 's', expires_at: 'x', started_at: '2026-12-08T10:00:00.000Z' } })
    const token = nextToken()
    const request = createMockRequest(`/api/godkann/${token}/start`, { method: 'POST', body: { decision: 'reject' } })
    const { status, body } = await parseJsonResponse<{ data: { qr_start_token: string } }>(await START(request, params(token)))
    expect(status).toBe(200)
    expect(body.data.qr_start_token).toBe('q')
    expect(vi.mocked(startBankIdLinkDecision).mock.calls[0]![1]).toMatchObject({ decision: 'reject' })
  })

  it.each([{}, { decision: 'maybe' }])('refuses a body without one decision: %j', async (payload) => {
    const token = nextToken()
    const response = await START(createMockRequest(`/api/godkann/${token}/start`, { method: 'POST', body: payload }), params(token))
    expect(response.status).toBe(400)
    expect(startBankIdLinkDecision).not.toHaveBeenCalled()
  })

  it('answers a closed link with its code', async () => {
    vi.mocked(startBankIdLinkDecision).mockResolvedValue({ ok: false, code: 'BANKID_LINK_CLOSED' })
    const token = nextToken()
    const response = await START(createMockRequest(`/api/godkann/${token}/start`, { method: 'POST', body: { decision: 'approve' } }), params(token))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('BANKID_LINK_CLOSED')
  })
})

describe('POST /api/godkann/:token/poll and /cancel', () => {
  it('answers a refusal of someone who may not approve as a 403 with a plain sentence', async () => {
    vi.mocked(pollBankIdLinkDecision).mockResolvedValue({ ok: false, code: 'BANKID_LINK_NOT_ALLOWED' })
    const token = nextToken()
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await POLL(createMockRequest(`/api/godkann/${token}/poll`, { method: 'POST' }), params(token)),
    )
    expect(status).toBe(403)
    expect(body.error.code).toBe('BANKID_LINK_NOT_ALLOWED')
    expect(body.error.message).toMatch(/Inget godkändes/)
  })

  it('answers the decision once made', async () => {
    vi.mocked(pollBankIdLinkDecision).mockResolvedValue({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'committed', outcome_code: null } })
    const token = nextToken()
    const { status, body } = await parseJsonResponse<{ data: { outcome: string } }>(await POLL(createMockRequest(`/api/godkann/${token}/poll`, { method: 'POST' }), params(token)))
    expect(status).toBe(200)
    expect(body.data.outcome).toBe('committed')
  })

  it('stops the signing the request names', async () => {
    vi.mocked(cancelBankIdLinkDecision).mockResolvedValue({ ok: true, data: { cancelled: true } })
    const token = nextToken()
    const request = createMockRequest(`/api/godkann/${token}/cancel`, { method: 'POST', body: { started_at: '2026-12-08T10:00:00.000Z' } })
    expect((await CANCEL(request, params(token))).status).toBe(200)
    expect(vi.mocked(cancelBankIdLinkDecision).mock.calls[0]![1]).toEqual({ startedAt: '2026-12-08T10:00:00.000Z' })
  })

  it.each([{}, { started_at: 'yesterday' }])('answers 400 for a stop that does not name its signing (%o)', async (body) => {
    const token = nextToken()
    const request = createMockRequest(`/api/godkann/${token}/cancel`, { method: 'POST', body })
    expect((await CANCEL(request, params(token))).status).toBe(400)
    expect(cancelBankIdLinkDecision).not.toHaveBeenCalled()
  })

  it('answers 404 on an unknown link without touching BankID', async () => {
    vi.mocked(resolveBankIdLink).mockResolvedValue({ ok: false, reason: 'not_found' })
    const token = nextToken()
    expect((await POLL(createMockRequest(`/api/godkann/${token}/poll`, { method: 'POST' }), params(token))).status).toBe(404)
    expect(pollBankIdLinkDecision).not.toHaveBeenCalled()
  })
})
