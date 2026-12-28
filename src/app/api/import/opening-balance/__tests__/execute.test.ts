import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const mockCreateJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
}))

vi.mock('@/lib/bookkeeping/bas-reference', () => ({
  getBASReference: vi.fn().mockReturnValue(null),
}))

vi.mock('@/lib/supabase/fetch-all', () => ({
  fetchAllRows: vi.fn().mockResolvedValue([
    { account_number: '1930' },
    { account_number: '2099' },
    { account_number: '2440' },
    { account_number: '1510' },
    { account_number: '3001' },
  ]),
}))

import { POST } from '../execute/route'

const PERIOD_ID = '550e8400-e29b-41d4-a716-446655440000'

function makeRequest(body: unknown) {
  return createMockRequest('/api/import/opening-balance/execute', {
    method: 'POST',
    body,
  })
}

describe('POST /api/import/opening-balance/execute', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
      ],
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(401)
    expect(body.error).toBe('Unauthorized')
  })

  it('returns 400 for invalid body', async () => {
    const res = await POST(makeRequest({
      fiscal_period_id: 'not-a-uuid',
      lines: [],
    }))
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(400)
  })

  it('returns 404 for non-existent fiscal period', async () => {
    enqueue({ data: null, error: { message: 'not found' } })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
      ],
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('OB_PERIOD_NOT_FOUND')
  })

  it('returns 409 if period already has opening balances', async () => {
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: true,
        opening_balance_entry_id: 'entry-existing',
        period_start: '2026-01-01',
      },
    })
    // existing-IB check: the year's pointer names it
    enqueue({ data: { opening_balances_set: true, opening_balance_entry_id: 'entry-existing', opening_balance_entry: null } })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
      ],
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(409)
    expect((body.error as unknown as { code: string }).code).toBe('OB_PERIOD_ALREADY_HAS_BALANCES')
    expect(
      (body.error as unknown as { details: { existingEntryId: string } }).details.existingEntryId,
    ).toBe('entry-existing')
  })

  // An IB booked as a voucher carries no pointer: the flag check alone let
  // this import post a second IB on top (ÅRL 2:4, one IB per year).
  it('returns 409 for a posted IB the year has no pointer to, without posting', async () => {
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: false,
        opening_balance_entry_id: null,
        period_start: '2026-01-01',
      },
    })
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null } })
    enqueue({ data: [{ id: 'ib-voucher', voucher_series: 'A', voucher_number: 4 }] })

    const res = await POST(
      makeRequest({
        fiscal_period_id: PERIOD_ID,
        lines: [
          { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
          { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
        ],
      }),
      undefined as never,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { existingEntryId: string } } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('OB_PERIOD_ALREADY_HAS_BALANCES')
    expect(body.error.details.existingEntryId).toBe('ib-voucher')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 for unbalanced lines', async () => {
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: false,
        period_start: '2026-01-01',
      },
    })
    // existing-IB check: no pointer, no posted IB
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null } })
    enqueue({ data: [] })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2099', debit_amount: 0, credit_amount: 40000 },
      ],
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('OB_UNBALANCED')
  })

  it('returns 400 for P&L accounts', async () => {
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: false,
        period_start: '2026-01-01',
      },
    })
    // existing-IB check: no pointer, no posted IB
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null } })
    enqueue({ data: [] })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '3001', debit_amount: 0, credit_amount: 50000 },
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
      ],
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('OB_PNL_ACCOUNT')
  })

  it('returns 400 for a class 9 account entered by hand, and books nothing', async () => {
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: false,
        period_start: '2026-01-01',
      },
    })
    // existing-IB check: no pointer, no posted IB
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null } })
    enqueue({ data: [] })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '9030', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2081', debit_amount: 0, credit_amount: 50000 },
      ],
      without_file: true,
    }), { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('OB_NON_BALANCE_SHEET_ACCOUNT')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it.each([
    ['from a file', {}, 'Ingående balanser (Excel-import)'],
    ['entered by hand', { without_file: true }, 'Ingående balanser'],
  ])('creates journal entry on success: %s', async (_name, extra, description) => {
    // Fiscal period query
    enqueue({
      data: {
        id: PERIOD_ID,
        company_id: 'company-1',
        is_closed: false,
        locked_at: null,
        opening_balances_set: false,
        period_start: '2026-01-01',
      },
    })
    // existing-IB check: no pointer, no posted IB
    enqueue({ data: { opening_balances_set: false, opening_balance_entry_id: null, opening_balance_entry: null } })
    enqueue({ data: [] })

    // Fiscal period update
    enqueue({ data: null })

    mockCreateJournalEntry.mockResolvedValue({
      id: 'entry-new',
      company_id: 'company-1',
      user_id: 'user-1',
      fiscal_period_id: PERIOD_ID,
      entry_date: '2026-01-01',
      description,
      source_type: 'opening_balance',
      voucher_series: 'A',
      voucher_number: 1,
      source_id: null,
      reverses_id: null,
      reversed_by_id: null,
      correction_of_id: null,
      attachment_urls: null,
      notes: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    })

    const res = await POST(makeRequest({
      fiscal_period_id: PERIOD_ID,
      lines: [
        { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
        { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
      ],
      ...extra,
    }))
    const { status, body } = await parseJsonResponse(res)

    expect(status).toBe(200)
    expect(body.data.success).toBe(true)
    expect(body.data.journal_entry_id).toBe('entry-new')
    expect(body.data.lines_created).toBe(2)
    expect(body.data.total_debit).toBe(50000)
    expect(body.data.total_credit).toBe(50000)

    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        fiscal_period_id: PERIOD_ID,
        entry_date: '2026-01-01',
        description,
        source_type: 'opening_balance',
        voucher_series: 'A',
      }),
      // The posting port's ledger adapter fills commitMethod and rubricVersion, undefined as before.
      undefined,
      undefined,
    )
  })
})
