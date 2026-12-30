/**
 * Auth-wiring + contract tests for /api/expense-claims (GET list, POST
 * register). The service is mocked; these tests pin the route's 401/403,
 * validation 400s, the result-code → status mapping, and the 201 shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const registerMock = vi.fn()
const listMock = vi.fn()
vi.mock('@/lib/expenses/expense-claims-service', () => ({
  registerExpenseClaim: (...args: unknown[]) => registerMock(...args),
  listExpenseClaims: (...args: unknown[]) => listMock(...args),
}))

const withAttestMock = vi.fn()
vi.mock('@/lib/supplier-invoices/expense-claim-attest', () => ({
  withExpenseClaimAttest: (...args: unknown[]) => withAttestMock(...args),
}))

import { GET, POST } from '../route'

function post(body: unknown) {
  return createMockRequest('/api/expense-claims', { method: 'POST', body })
}

const validClaim = {
  description: 'USB-hubb',
  expense_date: '2026-09-01',
  amount: 500,
  vat_amount: 100,
  expense_account: '5410',
  claimant_name: 'Joakim Hansson',
}

describe('/api/expense-claims', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    listMock.mockResolvedValue([])
    withAttestMock.mockImplementation(async (_s: unknown, _c: unknown, _u: unknown, claims: object[]) =>
      claims.map((claim) => ({ ...claim, attest: null })),
    )
    registerMock.mockResolvedValue({ ok: true, claim: { id: 'claim-1' }, lines: [] })
  })

  it('GET returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await GET(createMockRequest('/api/expense-claims'), {} as never)
    expect(response.status).toBe(401)
  })

  it('GET lists claims and passes a valid status filter', async () => {
    listMock.mockResolvedValue([{ id: 'claim-1' }])
    const response = await GET(
      createMockRequest('/api/expense-claims?status=registered'),
      {} as never,
    )
    const { status, body } = await parseJsonResponse<{ data: { id: string }[] }>(response)
    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(listMock).toHaveBeenCalledWith(supabase, 'company-1', { status: 'registered' })
  })

  it('GET says where each claim\'s attest stands for the signed-in user', async () => {
    const claims = [{ id: 'claim-1', status: 'registered' }]
    listMock.mockResolvedValue(claims)
    withAttestMock.mockResolvedValue([{ ...claims[0], attest: { status: 'waiting', can_approve: true } }])
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; attest: unknown }> }>(
      await GET(createMockRequest('/api/expense-claims'), {} as never),
    )
    expect(status).toBe(200)
    expect(withAttestMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', claims)
    expect(body.data).toEqual([{ id: 'claim-1', status: 'registered', attest: { status: 'waiting', can_approve: true } }])
  })

  it('GET still lists the claims, without attest, when the attest cannot be read', async () => {
    const claims = [{ id: 'claim-1', status: 'registered' }]
    listMock.mockResolvedValue(claims)
    withAttestMock.mockRejectedValue(new Error('read failed'))
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(await GET(createMockRequest('/api/expense-claims'), {} as never))
    expect(status).toBe(200)
    expect(body.data).toEqual(claims)
  })

  it('POST returns 403 for a viewer', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const response = await POST(post(validClaim), {} as never)
    expect(response.status).toBe(403)
  })

  it('POST registers a claim (201)', async () => {
    const response = await POST(post(validClaim), {} as never)
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(response)
    expect(status).toBe(201)
    expect(body.data.id).toBe('claim-1')
  })

  it('POST returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await POST(post(validClaim), {} as never)
    expect(response.status).toBe(401)
    expect(registerMock).not.toHaveBeenCalled()
  })

  it('POST hands the claim-level and per-line dimensions bags to the service', async () => {
    // Before the schema declared them the line bags were stripped at the
    // door, although the service books them.
    const lines = [
      { account_number: '5410', debit_amount: 400, credit_amount: 0, dimensions: { '1': 'KS01' } },
      { account_number: '2641', debit_amount: 100, credit_amount: 0 },
      { account_number: '2893', debit_amount: 0, credit_amount: 500 },
    ]
    const response = await POST(post({ ...validClaim, dimensions: { '6': 'P001' }, lines }), {} as never)

    expect(response.status).toBe(201)
    expect(registerMock).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({
        dimensions: { '6': 'P001' },
        lines: [
          expect.objectContaining({ account_number: '5410', dimensions: { '1': 'KS01' } }),
          expect.not.objectContaining({ dimensions: expect.anything() }),
          expect.not.objectContaining({ dimensions: expect.anything() }),
        ],
      }),
    )
  })

  it.each([
    ['on the claim', { dimensions: { projekt: 'P001' } }],
    [
      'on a line',
      {
        lines: [
          { account_number: '5410', debit_amount: 500, credit_amount: 0, dimensions: { '6': '{P1}' } },
          { account_number: '2893', debit_amount: 0, credit_amount: 500 },
        ],
      },
    ],
  ])('POST rejects a malformed dimensions bag %s with a 400', async (_where, extra) => {
    const response = await POST(post({ ...validClaim, ...extra }), {} as never)
    expect(response.status).toBe(400)
    expect(registerMock).not.toHaveBeenCalled()
  })

  it('POST rejects VAT >= amount with a field-level 400', async () => {
    const response = await POST(post({ ...validClaim, vat_amount: 500 }), {} as never)
    const { status, body } = await parseJsonResponse<{ errors: { field: string }[] }>(response)
    expect(status).toBe(400)
    expect(body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'vat_amount' })]),
    )
    expect(registerMock).not.toHaveBeenCalled()
  })

  it('POST hands reverse_charge to the service for a receipt from abroad without VAT (crm#1028)', async () => {
    const response = await POST(
      post({ ...validClaim, vat_amount: 0, currency: 'USD', reverse_charge: 'non_eu_services' }),
      {} as never,
    )

    expect(response.status).toBe(201)
    expect(registerMock).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({ reverse_charge: 'non_eu_services', vat_amount: 0, currency: 'USD' }),
    )
  })

  it.each([
    ['with VAT on the receipt', { vat_amount: 100 }, 'vat_amount'],
    [
      'beside custom lines',
      {
        vat_amount: 0,
        lines: [
          { account_number: '5410', debit_amount: 500, credit_amount: 0 },
          { account_number: '2893', debit_amount: 0, credit_amount: 500 },
        ],
      },
      'reverse_charge',
    ],
    ['of a kind an utlägg does not book', { vat_amount: 0, reverse_charge: 'domestic_services' }, 'reverse_charge'],
  ])('POST rejects reverse_charge %s with a field-level 400', async (_case, extra, field) => {
    const response = await POST(post({ ...validClaim, reverse_charge: 'eu_services', ...extra }), {} as never)
    const { status, body } = await parseJsonResponse<{ errors: { field: string }[] }>(response)
    expect(status).toBe(400)
    expect(body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field })]))
    expect(registerMock).not.toHaveBeenCalled()
  })

  it('POST rejects a claim without employee or claimant name', async () => {
    const { claimant_name: _omitted, ...rest } = validClaim
    const response = await POST(post(rest), {} as never)
    expect(response.status).toBe(400)
  })

  // Failures answer the structured envelope with registry codes since the
  // route shares lib/expenses/expense-claim-actions.ts with the v1 and MCP doors.
  it.each([
    ['EMPLOYEE_NOT_FOUND', 'EMPLOYEE_NOT_FOUND', 404],
    ['RATE_UNAVAILABLE', 'EXPENSE_CLAIM_RATE_UNAVAILABLE', 400],
    ['FISCAL_PERIOD_NOT_FOUND', 'EXPENSE_CLAIM_NO_FISCAL_PERIOD', 400],
    ['CLAIM_INSERT_FAILED', 'EXPENSE_CLAIM_SAVE_FAILED', 500],
  ] as const)('POST maps service code %s to %s (%d)', async (code, publicCode, expected) => {
    registerMock.mockResolvedValue({ ok: false, code })
    const response = await POST(post(validClaim), {} as never)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(expected)
    expect(body.error.code).toBe(publicCode)
  })
})
