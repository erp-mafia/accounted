import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockFrom = vi.fn()
const mockAuth = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: (...args: unknown[]) => mockFrom(...args),
    auth: { getUser: () => mockAuth(), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
  }),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

// The receipts series reads its setting and the underlag itself
// (lib/bookkeeping/receipt-voucher-series, tested there): blank by default.
const mockResolveReceiptSeries = vi.fn()
vi.mock('@/lib/bookkeeping/receipt-voucher-series', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/receipt-voucher-series')>()),
  resolveReceiptVoucherSeries: (...args: unknown[]) => mockResolveReceiptSeries(...args),
}))

import { GET } from '../route'

interface ChainResult {
  data?: unknown
  error?: unknown
}

function mockChain(result: ChainResult) {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'lte', 'gte']) {
    chain[m] = vi.fn().mockReturnValue(chain)
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result)
  return chain
}

function mkReq(query = '') {
  return new Request(`http://localhost/api/bookkeeping/voucher-sequences/next${query}`)
}

function mkParams() {
  return { params: Promise.resolve({}) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockResolveReceiptSeries.mockResolvedValue(undefined)
})

const DOC_A = '22222222-2222-4222-8222-222222222222'
const DOC_B = '33333333-3333-4333-8333-333333333333'
const TX = '44444444-4444-4444-8444-444444444444'
const CASH = '11111111-1111-4111-8111-111111111111'

function routeTables(cashSeries: string | null = null) {
  mockFrom.mockImplementation((table: string) => {
    if (table === 'fiscal_periods') return mockChain({ data: { id: 'period-1' }, error: null })
    if (table === 'company_settings') {
      return mockChain({
        data: { default_voucher_series: 'A', default_voucher_series_per_source_type: { bank_transaction: 'B', manual: 'A' } },
        error: null,
      })
    }
    if (table === 'cash_accounts') return mockChain({ data: { voucher_series: cashSeries }, error: null })
    if (table === 'voucher_sequences') return mockChain({ data: { last_number: 4 }, error: null })
    throw new Error(`Unexpected table: ${table}`)
  })
}

describe('GET /api/bookkeeping/voucher-sequences/next', () => {
  it('returns 401 when not authenticated', async () => {
    mockAuth.mockResolvedValue({ data: { user: null } })

    const response = await GET(mkReq(), mkParams())
    const body = await response.json()

    expect(response.status).toBe(401)
    expect(body.error).toBe('Unauthorized')
  })

  it('returns last_number + 1 when sequence exists', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({ data: { default_voucher_series: 'A' }, error: null })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: { last_number: 57 }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq(), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 58, series: 'A', fiscal_period_id: 'period-1' })
  })

  it('returns 1 when no sequence row exists yet', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({ data: null, error: null })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: null, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq(), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 1, series: 'A', fiscal_period_id: 'period-1' })
  })

  it('returns next: null when no fiscal period covers today', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: null, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({ data: { default_voucher_series: 'V' }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq(), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: null, series: 'V', fiscal_period_id: null })
  })

  it('honors a non-default voucher series from company settings', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-2' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({ data: { default_voucher_series: 'V' }, error: null })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: { last_number: 12 }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq(), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 13, series: 'V', fiscal_period_id: 'period-2' })
  })

  it('resolves the series per source_type, matching the booking engine', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({
          data: {
            default_voucher_series: 'A',
            default_voucher_series_per_source_type: { invoice_cash_payment: 'V' },
          },
          error: null,
        })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: { last_number: 4 }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq('?source_type=invoice_cash_payment'), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    // Uses the per-source-type map (V), NOT the global default (A).
    expect(body.data).toEqual({ next: 5, series: 'V', fiscal_period_id: 'period-1' })
  })

  it("prefers the cash account's own series over the per-source-type map", async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({
          data: {
            default_voucher_series: 'A',
            default_voucher_series_per_source_type: { bank_transaction: 'B' },
          },
          error: null,
        })
      }
      if (table === 'cash_accounts') {
        return mockChain({ data: { voucher_series: 'M' }, error: null })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: { last_number: 9 }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(
      mkReq('?source_type=bank_transaction&cash_account_id=11111111-1111-4111-8111-111111111111'),
      mkParams(),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 10, series: 'M', fiscal_period_id: 'period-1' })
  })

  it('falls through to the per-source-type map when the cash account has no override', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({
          data: {
            default_voucher_series: 'A',
            default_voucher_series_per_source_type: { bank_transaction: 'B' },
          },
          error: null,
        })
      }
      if (table === 'cash_accounts') {
        return mockChain({ data: { voucher_series: null }, error: null })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: null, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(
      mkReq('?source_type=bank_transaction&cash_account_id=11111111-1111-4111-8111-111111111111'),
      mkParams(),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 1, series: 'B', fiscal_period_id: 'period-1' })
  })

  it('ignores the cash account override for source types other than bank_transaction', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({
          data: { default_voucher_series: 'A', default_voucher_series_per_source_type: { manual: 'V' } },
          error: null,
        })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: { last_number: 2 }, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(
      mkReq('?source_type=manual&cash_account_id=11111111-1111-4111-8111-111111111111'),
      mkParams(),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 3, series: 'V', fiscal_period_id: 'period-1' })
    // cash_accounts was never consulted (the mock would have thrown).
  })

  it('rejects a malformed cash_account_id with 400 before touching the database', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    const response = await GET(mkReq('?source_type=bank_transaction&cash_account_id=nope'), mkParams())
    expect(response.status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('falls back to A when the source_type has no per-source-type mapping', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    mockFrom.mockImplementation((table: string) => {
      if (table === 'fiscal_periods') {
        return mockChain({ data: { id: 'period-1' }, error: null })
      }
      if (table === 'company_settings') {
        return mockChain({
          data: {
            default_voucher_series: 'V',
            default_voucher_series_per_source_type: { invoice_paid: 'B' },
          },
          error: null,
        })
      }
      if (table === 'voucher_sequences') {
        return mockChain({ data: null, error: null })
      }
      throw new Error(`Unexpected table: ${table}`)
    })

    const response = await GET(mkReq('?source_type=invoice_cash_payment'), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    // No mapping for invoice_cash_payment → engine-matching fallback of 'A'
    // (the global default is intentionally NOT used here, no consolidation).
    expect(body.data).toEqual({ next: 1, series: 'A', fiscal_period_id: 'period-1' })
  })

  it('rejects an unknown source_type with 400 before touching the database', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    const response = await GET(mkReq('?source_type=not_a_source_type'), mkParams())

    expect(response.status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('rejects a malformed date with 400 before touching the database', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    const response = await GET(mkReq('?date=2026-13-99x'), mkParams())

    expect(response.status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('answers the receipts series, and says so, when the named underlag is a receipt', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    routeTables()
    mockResolveReceiptSeries.mockResolvedValue('K')

    const response = await GET(mkReq(`?source_type=manual&document_ids=${DOC_A},${DOC_B}`), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 5, series: 'K', fiscal_period_id: 'period-1', receipt: true })
    expect(mockResolveReceiptSeries).toHaveBeenCalledWith(expect.anything(), 'company-1', {
      transactionId: undefined,
      documentIds: [DOC_A, DOC_B],
    })
  })

  it("keeps the bank account's own series ahead of the receipts series for a bank row", async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    routeTables('M')
    mockResolveReceiptSeries.mockResolvedValue('K')

    const response = await GET(mkReq(`?source_type=bank_transaction&cash_account_id=${CASH}&transaction_id=${TX}`), mkParams())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ next: 5, series: 'M', fiscal_period_id: 'period-1', receipt: false })
    expect(mockResolveReceiptSeries).not.toHaveBeenCalled()
  })

  it("reads the bank row's underlag when its account has no series of its own", async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    routeTables(null)
    mockResolveReceiptSeries.mockResolvedValue('K')

    const response = await GET(mkReq(`?source_type=bank_transaction&cash_account_id=${CASH}&transaction_id=${TX}&document_ids=${DOC_A}`), mkParams())
    const body = await response.json()

    expect(body.data).toEqual({ next: 5, series: 'K', fiscal_period_id: 'period-1', receipt: true })
    expect(mockResolveReceiptSeries).toHaveBeenCalledWith(expect.anything(), 'company-1', { transactionId: TX, documentIds: [DOC_A] })
  })

  it('a blank receipts series leaves the per-type series, and says no receipt applied', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    routeTables(null)

    const response = await GET(mkReq(`?source_type=bank_transaction&cash_account_id=${CASH}&transaction_id=${TX}`), mkParams())
    const body = await response.json()

    expect(body.data).toEqual({ next: 5, series: 'B', fiscal_period_id: 'period-1', receipt: false })
  })

  it('an explicit series wins and the underlag is not read', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    routeTables()
    mockResolveReceiptSeries.mockResolvedValue('K')

    const response = await GET(mkReq(`?series=D&document_ids=${DOC_A}`), mkParams())
    const body = await response.json()

    expect(body.data).toEqual({ next: 5, series: 'D', fiscal_period_id: 'period-1', receipt: false })
    expect(mockResolveReceiptSeries).not.toHaveBeenCalled()
  })

  it('rejects a document id that is not a uuid with 400 before touching the database', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    const response = await GET(mkReq(`?document_ids=${DOC_A},nope`), mkParams())

    expect(response.status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('rejects a malformed series with 400 before touching the database', async () => {
    mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })

    const response = await GET(mkReq('?series=AB'), mkParams())

    expect(response.status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })
})
