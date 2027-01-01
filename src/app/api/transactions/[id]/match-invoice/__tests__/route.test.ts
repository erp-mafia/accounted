import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeTransaction,
  makeInvoice,
  makeCustomer,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

const mockCreateInvoiceCashEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>()
  return {
    // The pure cash-line builder stays real: the route builds the verifikat's
    // rows before it writes anything, the generator is what gets mocked.
    buildInvoiceCashLines: actual.buildInvoiceCashLines,
    createInvoiceCashEntry: (...args: unknown[]) => mockCreateInvoiceCashEntry(...args),
    getRevenueAccount: vi.fn().mockReturnValue('3001'),
    getOutputVatAccount: vi.fn().mockReturnValue('2611'),
  }
})

// The chart check runs before the storno; mocked so it consumes no slot in
// the queued Supabase mock. Its own query shape is pinned by its suite.
const mockFindUnresolvableAccounts = vi.fn()
vi.mock('@/lib/bookkeeping/account-validation', () => ({
  findUnresolvableAccounts: (...args: unknown[]) => mockFindUnresolvableAccounts(...args),
}))

const mockReverseEntry = vi.fn()
const mockFindFiscalPeriod = vi.fn()
const mockCreateJournalEntry = vi.fn()
const mockCancelOrphanedEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  reverseEntry: (...args: unknown[]) => mockReverseEntry(...args),
  findFiscalPeriod: (...args: unknown[]) => mockFindFiscalPeriod(...args),
  createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
  cancelOrphanedEntry: (...args: unknown[]) => mockCancelOrphanedEntry(...args),
}))

// The gate has its own suites (is-booked.test.ts, and every shape on real
// Postgres in tests/pg/customer-bank-match-doors.pg.test.ts): open here, so it
// consumes no slot in the queued mock. The describe at the end refuses through it.
const mockDecideRebooking = vi.fn()
vi.mock('@/lib/transactions/is-booked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/is-booked')>()),
  decideBankRowRebooking: (...args: unknown[]) => mockDecideRebooking(...args),
}))

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: vi.fn(),
}))

const mockDetectDuplicate = vi.fn()
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({
  detectDuplicatePaymentVoucher: (...args: unknown[]) => mockDetectDuplicate(...args),
}))

// Mocked so it consumes no slot in the queued Supabase mock: the helper's own
// query shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
const mockClearSuggestions = vi.fn()
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: (...args: unknown[]) => mockClearSuggestions(...args),
}))

vi.mock('@/lib/events/bus', () => ({
  eventBus: { emit: vi.fn() },
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { POST } from '../route'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { eventBus } from '@/lib/events/bus'
// Mocked above: imported here as a spy handle to assert FX rate provenance
// lands in the audit trail (PR #615 review).
import { logMatchEvent } from '@/lib/invoices/match-log'

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000'
const VALID_UUID_2 = '550e8400-e29b-41d4-a716-446655440001'
const CANDIDATE_UUID = '550e8400-e29b-41d4-a716-446655440003'
const STALE_UUID = '550e8400-e29b-41d4-a716-446655440004'
const OTHER_CANDIDATE_UUID = '550e8400-e29b-41d4-a716-446655440005'

describe('POST /api/transactions/[id]/match-invoice', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    // Default to no soft-duplicate detected: happy-path tests don't care.
    mockDetectDuplicate.mockResolvedValue(null)
    mockDecideRebooking.mockResolvedValue({ outcome: 'open' })
    mockCancelOrphanedEntry.mockResolvedValue({ error: null })
    mockFindUnresolvableAccounts.mockResolvedValue([])
    // Clearing path delegates to findFiscalPeriod + createJournalEntry (FX fix
    // PR #614 round 6: see lib/bookkeeping/invoice-payment-lines.ts). Give
    // both safe defaults; tests that exercise the clearing path override
    // mockCreateJournalEntry to assert the result id.
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 400 when invoice_id is missing', async () => {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    // Inverted from `toBe('Validation failed')`: the constant was the bug.
    expect(body.error).toMatch(/^Valideringsfel: /)
    expect(body.error).toContain('invoice_id')
  })

  it('returns 404 when transaction not found', async () => {
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-999/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-999' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('TX_CATEGORIZE_TX_NOT_FOUND')
  })

  it('returns 400 when transaction is an expense (amount <= 0)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500 })
    enqueue({ data: tx, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_NOT_INCOME')
  })

  it('returns 400 when transaction is already linked to an invoice', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: 'inv-other' })
    enqueue({ data: tx, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_TX_ALREADY_LINKED')
  })

  it('returns 404 when invoice not found', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    enqueue({ data: tx, error: null })
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID_2 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_NOT_FOUND')
  })

  it('returns 400 when matching against a proforma (defense-in-depth)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const proforma = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      document_type: 'proforma',
    } as Parameters<typeof makeInvoice>[0])
    enqueue({ data: tx, error: null })
    enqueue({ data: proforma, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_NOT_INVOICE_TYPE')
  })

  it('rejects matching an original invoice with an active credit-note draft', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const invoice = {
      ...makeInvoice({ id: VALID_UUID, status: 'sent', credited_invoice_id: null }),
      credit_notes: [{ id: 'credit-1', status: 'draft', creation_complete: true }],
    }
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('MATCH_INVOICE_CREDIT_NOTE')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 before booking when matching against a credit note', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const creditNote = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: -12500,
      credited_invoice_id: 'original-invoice-1',
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: creditNote, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_INVOICE_CREDIT_NOTE')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when invoice is not in unpaid state', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'paid' })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_NOT_OPEN')
  })

  it('a full settlement clears what 1510 carries, the rate would strand an öre on the paid invoice', async () => {
    // 176.70 EUR at 11.123 is 1965.43; the registration left 1965.44 on 1510.
    const tx = makeTransaction({ id: 'tx-1', amount: 1965.43, invoice_id: null, currency: 'SEK', date: '2026-05-30' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      currency: 'EUR',
      exchange_rate: 11.123,
      total: 176.7,
      remaining_amount: 176.7,
      paid_amount: 0,
      journal_entry_id: 'je-reg',
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: true, sek: 1965.44 }, error: null }) // what 1510 carries
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.123, date: '2026-05-30' })
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-fx' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 1965.43 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 1965.44 }),
          expect.objectContaining({ account_number: '7960', debit_amount: 0.01 }),
        ]),
      }),
      undefined,
      undefined,
    )
  })

  it('cross-currency settlement: converts SEK tx via Riksbanken rate, posts FX-diff verifikat', async () => {
    // 1000 SEK bank tx paying a 140 USD invoice. Spot rate today: 10.45.
    // Conversion: 1000 / 10.45 = 95.6938 USD. Invoice was booked at 9.30,
    // so 1510 credit = 95.6938 × 9.30 = 889.95. FX gain = 1000 − 889.95 =
    // 110.05 → 3960 Cr. Invoice flips to partially_paid with remaining
    // 140 − 95.6938 = 44.3062 USD.
    const tx = makeTransaction({
      id: 'tx-1',
      amount: 1000,
      invoice_id: null,
      currency: 'SEK',
      date: '2026-05-30',
    })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      currency: 'USD',
      exchange_rate: 9.3,
      total: 140,
      remaining_amount: 140,
      paid_amount: 0,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: false, reason: 'no_registration_voucher' }, error: null }) // what 1510 carries

    mockFetchExchangeRate.mockResolvedValue({
      currency: 'USD',
      rate: 10.45,
      date: '2026-05-30',
    })
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-fx' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      invoice_status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.invoice_status).toBe('partially_paid')
    // 2dp precision matches the invoice currency's natural precision (USD
    // is to cent). The internal paidInInvoiceCurrency is computed at 4dp
    // for FX-rate accuracy then rounded to 2dp when accumulated into the
    // invoice column.
    expect(body.paid_amount).toBeCloseTo(95.69, 1)
    expect(body.remaining_amount).toBeCloseTo(44.31, 1)
    // Verifikat: Dr 1930 1000, Cr 1510 889.95 (95.6938 × 9.30 ≈ 889.95),
    // Cr 3960 110.05 (gain). Balances to öre.
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        source_type: 'invoice_paid',
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 1000 }),
          expect.objectContaining({ account_number: '1510' }),
          expect.objectContaining({ account_number: '3960' }),
        ]),
      }),
      undefined,
      undefined,
    )
    // The auto path records the rate provenance as 'riksbanken' (vs 'manual').
    expect(logMatchEvent).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'tx-1',
      'matched',
      expect.objectContaining({
        newState: expect.objectContaining({ rate_source: 'riksbanken', exchange_rate: 10.45 }),
      }),
    )
  })

  it('cross-currency settlement: returns 400 FX_RATE_UNAVAILABLE when Riksbanken fails and no manual rate', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, currency: 'SEK', date: '2026-05-30' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      currency: 'USD',
      exchange_rate: 9.3,
      total: 140,
      remaining_amount: 140,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })

    mockFetchExchangeRate.mockResolvedValue(null) // Riksbanken outage

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_INVOICE_FX_RATE_UNAVAILABLE')
  })

  it('cross-currency settlement: manual_exchange_rate succeeds when Riksbanken fails', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, currency: 'SEK', date: '2026-05-30' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      currency: 'USD',
      exchange_rate: 9.3,
      total: 140,
      remaining_amount: 140,
      paid_amount: 0,
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: false, reason: 'no_registration_voucher' }, error: null }) // what 1510 carries

    mockFetchExchangeRate.mockResolvedValue(null) // Riksbanken down: manual rate used instead
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-fx-manual' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

    enqueue({ data: [{ id: VALID_UUID }], error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, manual_exchange_rate: 10.5 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    // Manual rate skips the Riksbanken lookup: confirm by inspecting that
    // mockCreateJournalEntry got the FX-computed line set (1000 / 10.5 =
    // 95.2381 USD; arSek = 95.2381 × 9.30 = 885.71). Skipping Riksbanken is
    // intentional: when the user types a rate from their bank statement we
    // honour it rather than overriding with a possibly-stale Riksbanken value.
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).toHaveBeenCalled()
    // Provenance: the manual override is recorded in the audit trail's
    // new_state so it's distinguishable from an automatic Riksbanken lookup.
    expect(logMatchEvent).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'tx-1',
      'matched',
      expect.objectContaining({
        newState: expect.objectContaining({ rate_source: 'manual', exchange_rate: 10.5 }),
      }),
    )
  })

  it('matches transaction to invoice with accrual method (full payment)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
      subtotal: 10000,
      vat_amount: 2500,
      invoice_number: 'F-2024001',
      customer,
    })

    // Fetch transaction
    enqueue({ data: tx, error: null })
    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Hard-duplicate check: no prior payment voucher for this invoice
    enqueue({ data: [], error: null })
    // Fetch company settings
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Update invoice (optimistic lock returns updated row)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null })
    // Insert invoice_payments
    enqueue({ data: { id: 'ip-1' }, error: null })
    // Update transaction
    enqueue({ data: null, error: null })
    // logMatchEvent insert (fire-and-forget)
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      invoice_status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string
      paid_at: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.invoice_status).toBe('paid')
    expect(body.paid_amount).toBe(12500)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-1')
    expect(body.paid_at).toBe('2024-06-15T12:00:00Z')
    const invoiceUpdate = findCalls('invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({ paid_at: '2024-06-15T12:00:00Z' })
    // No residual: the applied amount IS the cash received, and the row keeps
    // the bank transaction, date and currency it always carried (#2250).
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({
      invoice_id: VALID_UUID,
      transaction_id: 'tx-1',
      payment_date: '2024-06-15',
      amount: 12500,
      currency: 'SEK',
      journal_entry_id: 'je-1',
    })
    expect(vi.mocked(eventBus.emit)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'invoice.match_confirmed',
        payload: expect.objectContaining({
          invoice: expect.objectContaining({
            status: 'paid',
            paid_at: '2024-06-15T12:00:00Z',
            paid_amount: 12500,
            remaining_amount: 0,
          }),
          transaction: expect.objectContaining({
            invoice_id: VALID_UUID,
            journal_entry_id: 'je-1',
          }),
        }),
      }),
    )
    // A bank match that settles the invoice in full is the invoice.paid
    // transition: webhook subscribers hear it exactly once.
    const paidEmits = vi
      .mocked(eventBus.emit)
      .mock.calls.filter(([event]) => event.type === 'invoice.paid')
    expect(paidEmits).toHaveLength(1)
    expect(paidEmits[0][0]).toMatchObject({
      type: 'invoice.paid',
      payload: {
        invoice: expect.objectContaining({ id: VALID_UUID, status: 'paid', remaining_amount: 0 }),
        paymentAmount: 12500,
        paymentDate: '2024-06-15',
        userId: 'user-1',
        companyId: 'company-1',
      },
    })

    // Clearing path now builds lines via buildInvoicePaymentClearingLines and
    // posts via createJournalEntry directly (FX fix PR #614 round 6). For a
    // same-currency SEK invoice that's two lines: Dr 1930 12 500 / Cr 1510
    // 12 500, no FX-diff line.
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        fiscal_period_id: 'fp-1',
        entry_date: '2024-06-15',
        source_type: 'invoice_paid',
        source_id: VALID_UUID,
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 12500 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 12500 }),
        ]),
      }),
      undefined,
      undefined,
    )
  })

  it('the issue verifikat booked the öresavrundning: the whole-krona payment clears what 1510 carries, no second 3740 (crm#1553)', async () => {
    // Total 999.60, the issue verifikat put 1510 at the rounded 1 000 and Cr
    // 3740 0.40. The customer pays 1 000: 1510 goes to zero and the invoice is
    // paid, with nothing more on 3740.
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 999.6,
      remaining_amount: 999.6,
      paid_amount: 0,
      subtotal: 799.68,
      vat_amount: 199.92,
      journal_entry_id: 'je-issue',
      invoice_number: 'F-2024003',
      customer: makeCustomer(),
    })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: invoice, error: null }) // fetch invoice
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: true, sek: 1000 }, error: null }) // 1510 carries the rounded 1 000
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ invoice_status: string; remaining_amount: number }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    expect(body.remaining_amount).toBe(0)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 1000, 0],
      ['1510', 0, 1000],
    ])
  })

  it('3740 residual: the invoice_payments row carries the applied amount, not the cash received (#2250)', async () => {
    // Remaining 999.60 settled by a whole-krona 1 000.00 bank line: 3740
    // absorbs the 0.40 and paid_amount advances by the remaining only. The AR
    // sub-ledger row must be 999.60 too, or every reader that subtracts rows
    // from total (kontantmetod cut-off, reskontra, the storno sync) lands
    // 0.40 off with a negative outstanding on a paid invoice.
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 999.6,
      remaining_amount: 999.6,
      paid_amount: 0,
      subtotal: 799.68,
      vat_amount: 199.92,
      invoice_number: 'F-2024002',
      customer: makeCustomer(),
    })

    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: invoice, error: null }) // fetch invoice
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { ok: true, sek: 999.6 }, error: null }) // 1510 carries the remainder
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      invoice_status: string
      paid_amount: number
      remaining_amount: number
    }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    expect(body.paid_amount).toBe(999.6)
    expect(body.remaining_amount).toBe(0)
    // The voucher carries the cash: Dr 1930 1 000 / Cr 1510 999.60 / Cr 3740 0.40.
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ account_number: '1930', debit_amount: 1000 }),
          expect.objectContaining({ account_number: '1510', credit_amount: 999.6 }),
          expect.objectContaining({ account_number: '3740', credit_amount: 0.4 }),
        ]),
      }),
      undefined,
      undefined,
    )
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 999.6,
      remaining_amount: 0,
    })
    // The AR sub-ledger row carries the receivable it cleared, not the cash.
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({
      invoice_id: VALID_UUID,
      transaction_id: 'tx-1',
      payment_date: '2024-06-15',
      amount: 999.6,
      currency: 'SEK',
      journal_entry_id: 'je-1',
    })
  })

  it('supports partial payment (partially_paid status)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 5000, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
      paid_amount: 0,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-partial' })

    // Update invoice (optimistic lock)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null })
    // Insert invoice_payments
    enqueue({ data: { id: 'ip-1' }, error: null })
    // Update transaction
    enqueue({ data: null, error: null })
    // logMatchEvent
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      invoice_status: string
      paid_amount: number
      remaining_amount: number
    }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('partially_paid')
    expect(body.paid_amount).toBe(5000)
    expect(body.remaining_amount).toBe(7500)
    // Issue #1259: a partially paid invoice is still matchable, so the sibling
    // suggestions must survive.
    expect(mockClearSuggestions).not.toHaveBeenCalled()
    // Still owed money: the match is confirmed, the invoice is not paid.
    const types = vi.mocked(eventBus.emit).mock.calls.map(([event]) => event.type)
    expect(types).toContain('invoice.match_confirmed')
    expect(types).not.toContain('invoice.paid')
  })

  // Issue #1259: full settlement retires the pointer at this invoice from every
  // OTHER transaction still carrying it as an import-time suggestion.
  it('retires the settled invoice suggestion on the other transactions', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
      paid_amount: 0,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'invoice',
      VALID_UUID,
      { exceptTransactionId: 'tx-1' },
    )
  })

  it('rejects a cash-method partial match on a never-booked invoice (no negative 1510, no silent moms)', async () => {
    // Regression: the old fallback booked an accrual-style clearing entry
    // against an EMPTY 1510 (negative receivable, no revenue, no moms), and
    // the final payment then booked the FULL total via createInvoiceCashEntry,
    // double-debiting the bank account.
    const tx = makeTransaction({ id: 'tx-1', amount: 5000, invoice_id: null, date: '2024-06-15' })
    const invoice = {
      ...makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
      }),
      journal_entry_id: null,
    }

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('rejects completing a previously part-paid never-booked cash invoice (cash entry books the full total)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 7500, invoice_id: null, date: '2024-06-15' })
    const invoice = {
      ...makeInvoice({
        id: VALID_UUID,
        status: 'partially_paid',
        total: 12500,
        remaining_amount: 7500,
        paid_amount: 5000,
      }),
      journal_entry_id: null,
    }

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    // No hard-duplicate check here: it only runs for 'sent'/'overdue', so the
    // next query is the settings fetch.
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('kontantmetod whole-krona match: the verifikat books the bank row and 3740, the invoice settles (cash-bank-match-ore)', async () => {
    // 1 235 on a 1 234,56 never-booked invoice: the plan absorbs the 0,44, so
    // the rows the route checks against the chart must carry it on 3740, and
    // createInvoiceCashEntry gets the same bank row to book from.
    const tx = makeTransaction({ id: 'tx-1', amount: 1235, currency: 'SEK', invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      currency: 'SEK',
      total: 1234.56,
      subtotal: 987.65,
      vat_amount: 246.91,
      remaining_amount: 1234.56,
      paid_amount: 0,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-cash' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ invoice_status: string; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    expect(body.journal_entry_id).toBe('je-cash')
    expect(mockFindUnresolvableAccounts.mock.calls[0][2]).toContain('3740')
    expect(mockCreateInvoiceCashEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', expect.anything(), '2024-06-15',
      'enskild_firma', undefined, '1930', tx, undefined, expect.any(Function),
      { deferDeductionShare: true },
    )
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 1234.56,
      remaining_amount: 0,
    })
  })

  it('cash method ignores cash entry when invoice was already booked (accrual→cash migration)', async () => {
    // Regression: customer sent invoices under accrual (1510 was debited on
    // send), then switched to kontantmetoden before the bank receipt arrived.
    // Old logic posted createInvoiceCashEntry: orphaning 1510 and double-
    // counting revenue + VAT. Fix: route on invoice.journal_entry_id, not on
    // the current accounting_method setting.
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const invoice = {
      ...makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
      }),
      // journal_entry_id lives on the DB column but not the TS Invoice type;
      // attach via spread so the test row mirrors a real accrual-booked
      // invoice the matcher will read.
      journal_entry_id: 'je-send-on-accrual',
    }

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-clearing' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update transaction
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ invoice_status: string }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('paid')
    // Must clear 1510 via the clearing-entry path, not re-recognise revenue +
    // VAT via createInvoiceCashEntry.
    expect(mockCreateJournalEntry).toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
  })

  // Settlement-account resolution (customer-invoice counterpart of the
  // supplier-side fix in match-supplier-invoice/route.ts): the bank leg must
  // be resolved from THIS transaction's own cash_account_id, never hardcoded
  // to 1930, so a receipt into a secondary/foreign-currency account books to
  // that account.
  describe('settlement account resolution', () => {
    it('clearing entry: credits the transaction\'s own linked cash account, not 1930', async () => {
      const tx = makeTransaction({
        id: 'tx-1',
        amount: 12500,
        invoice_id: null,
        date: '2024-06-15',
        cash_account_id: 'ca-1940',
      })
      const invoice = makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        subtotal: 10000,
        vat_amount: 2500,
        invoice_number: 'F-2024001',
      })

      enqueue({ data: tx, error: null }) // transactions
      enqueue({ data: invoice, error: null }) // invoices
      enqueue({ data: [], error: null }) // hard-duplicate check
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null }) // company_settings
      enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null }) // cash_accounts lookup

      mockCreateJournalEntry.mockResolvedValue({ id: 'je-1940' })

      enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

      enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
      enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
      enqueue({ data: null, error: null }) // update transaction
      enqueue({ data: null, error: null }) // logMatchEvent

      const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
        method: 'POST',
        body: { invoice_id: VALID_UUID },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

      expect(status).toBe(200)
      expect(body.journal_entry_id).toBe('je-1940')
      expect(mockCreateJournalEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.objectContaining({
          lines: expect.arrayContaining([
            expect.objectContaining({ account_number: '1940', debit_amount: 12500 }),
            expect.objectContaining({ account_number: '1510', credit_amount: 12500 }),
          ]),
        }),
        undefined,
        undefined,
      )
      // The primary bank account must NOT appear on this verifikat.
      const call = mockCreateJournalEntry.mock.calls[0][3] as { lines: Array<{ account_number: string }> }
      expect(call.lines.some((l) => l.account_number === '1930')).toBe(false)
    })

    it('cash entry: passes the transaction\'s own linked cash account through to createInvoiceCashEntry', async () => {
      const tx = makeTransaction({
        id: 'tx-1',
        amount: 12500,
        invoice_id: null,
        date: '2024-06-15',
        cash_account_id: 'ca-1940',
      })
      const invoice = makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
      })

      enqueue({ data: tx, error: null })
      enqueue({ data: invoice, error: null })
      enqueue({ data: [], error: null }) // hard-duplicate check
      enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
      enqueue({ data: { ledger_account: '1940', currency: 'SEK' }, error: null }) // cash_accounts lookup

      mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-cash-1940' })

      enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

      enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
      enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
      enqueue({ data: null, error: null }) // update transaction
      enqueue({ data: null, error: null }) // logMatchEvent

      const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
        method: 'POST',
        body: { invoice_id: VALID_UUID },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

      expect(status).toBe(200)
      expect(body.journal_entry_id).toBe('je-cash-1940')
      expect(mockCreateInvoiceCashEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.anything(),
        '2024-06-15',
        'enskild_firma',
        undefined,
        '1940',
        tx,
        undefined, // no overpayment account
        expect.any(Function), // the posting port's context, read only while POSTING_EVENTS is on
        { deferDeductionShare: true }, // no payment fee account
      )
    })

    it('falls back to 1930 when the transaction has no linked cash account', async () => {
      const tx = makeTransaction({
        id: 'tx-1',
        amount: 12500,
        invoice_id: null,
        date: '2024-06-15',
        cash_account_id: null,
      })
      const invoice = makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
      })

      enqueue({ data: tx, error: null })
      enqueue({ data: invoice, error: null })
      enqueue({ data: [], error: null }) // hard-duplicate check
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
      // With cash_account_id null, resolveSettlementAccount lists the
      // company's enabled cash accounts for the currency (issue #1722); no
      // rows here, so it keeps the 1930 fallback.
      enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts

      mockCreateJournalEntry.mockResolvedValue({ id: 'je-default' })

      enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim

      enqueue({ data: [{ id: VALID_UUID }], error: null })
      enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
      enqueue({ data: null, error: null })
      enqueue({ data: null, error: null })

      const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
        method: 'POST',
        body: { invoice_id: VALID_UUID },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status } = await parseJsonResponse(response)

      expect(status).toBe(200)
      expect(mockCreateJournalEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.objectContaining({
          lines: expect.arrayContaining([
            expect.objectContaining({ account_number: '1930', debit_amount: 12500 }),
          ]),
        }),
        undefined,
        undefined,
      )
    })

    it('aborts with 500 BOOKKEEPING_DATABASE_ERROR (mutates nothing) when the cash_accounts lookup errors', async () => {
      // Regression: an explicit cash_account_id almost certainly resolves to
      // a non-1930 account, so a transient lookup failure must not silently
      // degrade to 1930 -- the same misbooking risk this fix exists to close,
      // just triggered by infra flakiness instead of a stale setting.
      const tx = makeTransaction({
        id: 'tx-1',
        amount: 12500,
        invoice_id: null,
        date: '2024-06-15',
        cash_account_id: 'ca-broken',
      })
      const invoice = makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
      })

      enqueue({ data: tx, error: null })
      enqueue({ data: invoice, error: null })
      enqueue({ data: [], error: null }) // hard-duplicate check
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
      enqueue({ data: null, error: { message: 'connection reset' } }) // cash_accounts lookup errors

      const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
        method: 'POST',
        body: { invoice_id: VALID_UUID },
      })
      const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(500)
      expect(body.error.code).toBe('BOOKKEEPING_DATABASE_ERROR')
      expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    })
  })

  it('returns 400 MATCH_AMOUNT_EXCEEDS_REMAINING when tx amount exceeds invoice remaining', async () => {
    // Tx is +12 000 SEK, invoice has 5 000 SEK remaining. Legacy code path
    // would push paid_amount past invoice.total; the new guard rejects so
    // the user routes the excess through the split-payment flow.
    const tx = makeTransaction({ id: 'tx-1', amount: 12000, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'partially_paid',
      total: 10000,
      remaining_amount: 5000,
      paid_amount: 5000,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    // Hard-duplicate check is skipped for partially_paid status: no enqueue needed.

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: unknown }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe(
      'MATCH_AMOUNT_EXCEEDS_REMAINING',
    )
    const details = (body.error as unknown as { details: Record<string, number> }).details
    expect(details.transaction_amount).toBe(12000)
    expect(details.remaining_amount).toBe(5000)
    expect(details.excess).toBe(7000)
  })

  it('cash setting still allows a partial on an accrual-booked invoice (clearing entry)', async () => {
    // Pure kontantmetoden partials are rejected (see the rejection tests
    // above), but an invoice booked at send under accrual keeps its normal
    // partial clearing path even after the company switches to cash: 1510
    // has a real balance to clear.
    const tx = makeTransaction({ id: 'tx-1', amount: 5000, invoice_id: null, date: '2024-06-15' })
    const invoice = {
      ...makeInvoice({
        id: VALID_UUID,
        status: 'sent',
        total: 12500,
        remaining_amount: 12500,
        paid_amount: 0,
      }),
      journal_entry_id: 'je-send-on-accrual',
    }

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-clearing' })

    // Update invoice
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null })
    // Insert invoice_payments
    enqueue({ data: { id: 'ip-1' }, error: null })
    // Update transaction
    enqueue({ data: null, error: null })
    // logMatchEvent
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ invoice_status: string }>(response)

    expect(status).toBe(200)
    expect(body.invoice_status).toBe('partially_paid')
    // Accrual-booked partial uses the clearing entry (via the shared helper +
    // createJournalEntry), NOT createInvoiceCashEntry.
    expect(mockCreateJournalEntry).toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when invoice is fully paid (optimistic lock)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })

    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    // Optimistic lock returns 0 rows (another request fully paid it)
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(409)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_ALREADY_PAID')
  })

  it('returns 409 on duplicate invoice_payment (unique constraint)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Optimistic lock succeeds
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null })
    // invoice_payments insert fails with unique constraint violation
    enqueue({ data: null, error: { code: '23505', message: 'duplicate' } })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(409)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_INVOICE_DUPLICATE_PAYMENT')
  })

  it('aborts the match with 500 when the payment journal entry fails (no invoice update, no link)', async () => {
    // Regression for the half-state: a generic booking failure used to mark
    // the invoice paid and link the transaction with NO verifikat, which no
    // flow could ever repair (mark-paid rejects paid invoices, this route
    // rejects linked transactions). Mirrors match-supplier-invoice: the match
    // aborts before ANY write.
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'sent', total: 12500, remaining_amount: 12500 })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    // Nothing else enqueued on purpose: the route must return before the
    // invoice update, payment insert, or transaction link ever run.

    mockCreateJournalEntry.mockRejectedValue(new Error('deadlock detected'))

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { reason?: string } }
    }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_PAID_BOOK_FAILED')
    // The raw English message never reaches the user (issue #337): the reason
    // detail carries the Swedish invoice-context fallback.
    expect(body.error.details?.reason).toBe('Kunde inte hantera fakturan. Försök igen.')
    // Exactly the five reads happened (tx, invoice, hard-dup, settings,
    // settlement-account listing): no invoice update, no invoice_payments
    // insert, no transaction link.
    expect(mockSupabase.from).toHaveBeenCalledTimes(5)
  })

  it('aborts the match when createJournalEntry resolves without an id (no half-state)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'sent', total: 12500, remaining_amount: 12500 })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue(null)

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_PAID_BOOK_FAILED')
    expect(mockSupabase.from).toHaveBeenCalledTimes(5)
  })

  // ────────────────────────────────────────────────────────────────
  // Duplicate-payment guards (Phase A4)
  // ────────────────────────────────────────────────────────────────

  it('returns 409 MATCH_INVOICE_ALREADY_HAS_PAYMENT_VOUCHER when a payment row already links a JE for a sent invoice', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    // Hard-duplicate check returns a row pointing at the existing JE
    enqueue({ data: [{ journal_entry_id: 'je-existing' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { existing_journal_entry_id?: string } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_ALREADY_HAS_PAYMENT_VOUCHER')
    expect(body.error.details?.existing_journal_entry_id).toBe('je-existing')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  // Read as "no payment voucher", the same payment was booked a second time.
  it('returns 503 and books nothing when the payment rows could not be read', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null }), error: null })
    enqueue({ data: makeInvoice({ id: VALID_UUID, status: 'sent', total: 12500, remaining_amount: 12500 }), error: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', { method: 'POST', body: { invoice_id: VALID_UUID } })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(503)
    expect(body.error.code).toBe('BANK_ROW_READ_FAILED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('does NOT run hard-duplicate guard for partially_paid invoices (legitimate additional payment)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 2500, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'partially_paid',
      total: 12500,
      remaining_amount: 2500,
      paid_amount: 10000,
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    // Hard-duplicate check is skipped for partially_paid; jump straight to settings
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-partial-extra' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update tx
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; invoice_status: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.invoice_status).toBe('paid')
  })

  it('returns 409 MATCH_INVOICE_POSSIBLE_DUPLICATE when the soft-duplicate detector finds a manual voucher', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2026-05-15' })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'sent', total: 1000, remaining_amount: 1000 })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check: clean

    mockDetectDuplicate.mockResolvedValueOnce({
      journal_entry_id: 'je-manual',
      voucher_label: 'A12',
      entry_date: '2026-05-15',
      description: 'Inbetalning faktura',
      amount: 1000,
      bank_account_number: '1930',
      reason: 'exact_amount_same_date',
    })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { candidate?: { journal_entry_id: string; voucher_label: string } } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_POSSIBLE_DUPLICATE')
    expect(body.error.details?.candidate?.journal_entry_id).toBe('je-manual')
    expect(body.error.details?.candidate?.voucher_label).toBe('A12')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('force=true bypasses the soft-duplicate guard when the candidate echo matches', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2026-05-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 1000,
      remaining_amount: 1000,
      invoice_number: 'F-2024099',
    })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check: clean

    // force=true re-detects the candidate to verify the echoed id matches.
    mockDetectDuplicate.mockResolvedValueOnce({
      journal_entry_id: CANDIDATE_UUID,
      voucher_label: 'A12',
      entry_date: '2026-05-15',
      description: 'Inbetalning faktura',
      amount: 1000,
      bank_account_number: '1930',
      reason: 'exact_amount_same_date',
    })

    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    mockCreateJournalEntry.mockResolvedValue({ id: 'je-forced' })
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // update invoice
    enqueue({ data: { id: 'ip-1' }, error: null }) // insert invoice_payments
    enqueue({ data: null, error: null }) // update tx
    enqueue({ data: null, error: null }) // logMatchEvent

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, force: true, expected_journal_entry_id: CANDIDATE_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-forced')
    expect(mockDetectDuplicate).toHaveBeenCalledTimes(1)
  })

  it('returns 400 when force=true is sent without expected_journal_entry_id', async () => {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, force: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)
    // Refusal happens at the schema layer (refine) before any DB work.
    expect(status).toBe(400)
  })

  it('returns 409 MATCH_INVOICE_FORCE_CANDIDATE_MISMATCH when the echoed candidate no longer matches', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2026-05-15' })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'sent', total: 1000, remaining_amount: 1000 })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check: clean

    // Re-detection returns a different candidate than the caller echoed.
    mockDetectDuplicate.mockResolvedValueOnce({
      journal_entry_id: OTHER_CANDIDATE_UUID,
      voucher_label: 'A99',
      entry_date: '2026-05-15',
      description: 'Annan verifikation',
      amount: 1000,
      bank_account_number: '1930',
      reason: 'exact_amount_same_date',
    })

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, force: true, expected_journal_entry_id: STALE_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { expected_journal_entry_id?: string; detected_journal_entry_id?: string } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_FORCE_CANDIDATE_MISMATCH')
    expect(body.error.details?.expected_journal_entry_id).toBe(STALE_UUID)
    expect(body.error.details?.detected_journal_entry_id).toBe(OTHER_CANDIDATE_UUID)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 409 MATCH_INVOICE_FORCE_CANDIDATE_MISMATCH when no current duplicate exists for the force call', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 1000, invoice_id: null, date: '2026-05-15' })
    const invoice = makeInvoice({ id: VALID_UUID, status: 'sent', total: 1000, remaining_amount: 1000 })

    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check: clean

    // Detection returns null: the duplicate the caller saw has resolved.
    mockDetectDuplicate.mockResolvedValueOnce(null)

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, force: true, expected_journal_entry_id: STALE_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_FORCE_CANDIDATE_MISMATCH')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})

describe('POST /api/transactions/[id]/match-invoice: user-edited lines', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    mockDetectDuplicate.mockResolvedValue(null)
    mockDecideRebooking.mockResolvedValue({ outcome: 'open' })
    mockCancelOrphanedEntry.mockResolvedValue({ error: null })
    mockFindUnresolvableAccounts.mockResolvedValue([])
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-1' })
  })

  it('books each edited line with its own dimensions', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' })
    const invoice = makeInvoice({
      id: VALID_UUID,
      status: 'sent',
      total: 12500,
      remaining_amount: 12500,
      subtotal: 10000,
      vat_amount: 2500,
      invoice_number: 'F-2024001',
      customer: makeCustomer(),
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // transaction update

    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: {
        invoice_id: VALID_UUID,
        lines: [
          { account_number: '1930', debit_amount: 12500, credit_amount: 0, dimensions: { '1': 'KS1' } },
          { account_number: '1510', debit_amount: 0, credit_amount: 12500, dimensions: { '6': 'P1' } },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; dimensions?: Record<string, string> }>
    }
    expect(input.source_type).toBe('invoice_paid')
    expect(input.lines.map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1930', { '1': 'KS1' }],
      ['1510', { '6': 'P1' }],
    ])
  })
})

describe('POST /api/transactions/[id]/match-invoice: refusals come before anything is written', () => {
  const OPEN_TX = { id: 'tx-1', amount: 12500, invoice_id: null, date: '2024-06-15' }
  const SENT = { id: VALID_UUID, status: 'sent' as const, total: 12500, remaining_amount: 12500, subtotal: 10000, vat_amount: 2500, invoice_number: 'F-2024001' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    mockDetectDuplicate.mockResolvedValue(null)
    mockDecideRebooking.mockResolvedValue({ outcome: 'open' })
    mockCancelOrphanedEntry.mockResolvedValue({ error: null })
    mockFindUnresolvableAccounts.mockResolvedValue([])
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-payment' })
  })

  function enqueueUpToBooking(opts: {
    tx?: Record<string, unknown>
    invoice?: Record<string, unknown>
    accountingMethod?: string
  } = {}) {
    enqueue({ data: makeTransaction({ ...OPEN_TX, ...opts.tx }), error: null }) // transaction
    enqueue({ data: makeInvoice({ ...SENT, customer: makeCustomer(), ...opts.invoice }), error: null }) // invoice
    enqueue({ data: [], error: null }) // hard-duplicate check
    enqueue({ data: { accounting_method: opts.accountingMethod ?? 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount -> 1930
  }

  async function post(body: Record<string, unknown> = {}) {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, ...body },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    return parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(response)
  }

  function expectNothingWritten() {
    expect(mockReverseEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toHaveLength(0)
    expect(findCalls('invoices', 'update')).toHaveLength(0)
  }

  it('an overshoot refuses before anything is written', async () => {
    enqueue({ data: makeTransaction({ ...OPEN_TX, amount: 20000 }), error: null })
    enqueue({ data: makeInvoice({ ...SENT, customer: makeCustomer() }), error: null })
    enqueue({ data: [], error: null })
    const { status, body } = await post()
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expectNothingWritten()
  })

  it('a kontantmetod partial refuses before anything is written', async () => {
    enqueueUpToBooking({ tx: { amount: 5000 }, invoice: { journal_entry_id: null }, accountingMethod: 'cash' })
    const { status, body } = await post()
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED')
    expectNothingWritten()
  })

  it('unbalanced edited rows refuse before the storno', async () => {
    enqueueUpToBooking()
    const { status, body } = await post({
      lines: [
        { account_number: '1930', debit_amount: 12500, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 12000 },
      ],
    })
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expectNothingWritten()
  })

  it('edited rows that balance only before each line is rounded refuse before anything is written', async () => {
    enqueueUpToBooking()
    const { status, body } = await post({
      lines: [
        { account_number: '1930', debit_amount: 100.004, credit_amount: 0 },
        { account_number: '6570', debit_amount: 100.004, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 200.01 },
      ],
    })
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expectNothingWritten()
  })

  it('a payment date outside an open period refuses before anything is written', async () => {
    enqueueUpToBooking()
    mockFindFiscalPeriod.mockResolvedValue(null)
    const { status, body } = await post()
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_NO_FISCAL_PERIOD')
    expectNothingWritten()
  })

  it('an account the engine cannot resolve refuses before anything is written', async () => {
    enqueueUpToBooking()
    mockFindUnresolvableAccounts.mockResolvedValue(['1930'])
    const { status, body } = await post()
    expect(status).toBeGreaterThanOrEqual(400)
    expect(body.error.code).toBe(new AccountsNotInChartError(['1930']).code)
    expect(body.error.details?.account_numbers).toEqual(['1930'])
    expectNothingWritten()
  })

  it('a foreign invoice with no booking rate refuses before anything is written', async () => {
    enqueueUpToBooking({
      tx: { amount: 1000, currency: 'EUR', amount_sek: 11500 },
      invoice: { currency: 'EUR', exchange_rate: null, total: 1000, remaining_amount: 1000 },
    })
    const { status, body } = await post()
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_INVOICE_BOOKING_RATE_MISSING')
    expectNothingWritten()
  })

  it('a foreign invoice without a rate is matched at the kronor its verifikat holds', async () => {
    enqueueUpToBooking({
      tx: { amount: 1000, currency: 'EUR', amount_sek: 11500 },
      invoice: { currency: 'EUR', exchange_rate: null, total: 1000, remaining_amount: 1000, journal_entry_id: 'je-corrected' },
    })
    enqueue({ data: { ok: true, sek: 11300 }, error: null }) // document_carried_sek
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // transaction update
    const { status } = await post()
    expect(status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount]).slice(1)).toEqual([
      ['1510', 0, 11300],
      ['3960', 0, 200],
    ])
  })

  it('a failed payment verifikat writes nothing else', async () => {
    enqueueUpToBooking()
    mockCreateJournalEntry.mockRejectedValue(new Error('boom'))
    const { status, body } = await post()
    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_PAID_BOOK_FAILED')
    expect(findCalls('transactions', 'update')).toHaveLength(0)
    expect(findCalls('invoices', 'update')).toHaveLength(0)
  })

  it('a concurrent booking of the row loses the verifikat, not the row: it is cancelled', async () => {
    enqueueUpToBooking()
    enqueue({ data: [], error: null }) // row claim: zero rows
    const { status, body } = await post()
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_TX_ALREADY_BOOKED')
    expect(body.error.details?.via).toBe('concurrent')
    expect(mockCancelOrphanedEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-payment', expect.anything())
    expect(findCalls('invoices', 'update')).toHaveLength(0)
  })

  it('a concurrent settle of the invoice releases the row and cancels the verifikat', async () => {
    enqueueUpToBooking()
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [], error: null }) // invoice CAS update: zero rows
    const { status, body } = await post()
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_ALREADY_PAID')
    expect(findCalls('transactions', 'update').at(-1)?.[0]).toMatchObject({ invoice_id: null, journal_entry_id: null })
    expect(mockCancelOrphanedEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-payment', expect.anything())
  })

  it('a payment row that cannot be recorded undoes the invoice, the row and the verifikat', async () => {
    enqueueUpToBooking()
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice CAS update
    enqueue({ data: null, error: { message: 'boom' } }) // invoice_payments insert
    const { status, body } = await post()
    expect(status).toBe(500)
    expect(body.error.code).toBe('MATCH_INVOICE_RECORD_PAYMENT_FAILED')
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({ status: 'sent', paid_at: null })
    expect(findCalls('transactions', 'update').at(-1)?.[0]).toMatchObject({ invoice_id: null, journal_entry_id: null })
    expect(mockCancelOrphanedEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-payment', expect.anything())
  })
})

describe('POST /api/transactions/[id]/match-invoice: a customer overpayment (crm#1045)', () => {
  // A booked invoice with 812,40 left, settled by a 1 312,40 bank row: 500 over.
  const TX = { id: 'tx-1', amount: 1312.4, invoice_id: null, date: '2024-06-15' }
  const BOOKED = { id: VALID_UUID, status: 'sent' as const, total: 812.4, remaining_amount: 812.4, paid_amount: 0, journal_entry_id: 'je-sent', invoice_number: 'F-2024001' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    mockDetectDuplicate.mockResolvedValue(null)
    mockDecideRebooking.mockResolvedValue({ outcome: 'open' })
    mockCancelOrphanedEntry.mockResolvedValue({ error: null })
    mockFindUnresolvableAccounts.mockResolvedValue([])
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-payment' })
  })

  function enqueueUpToRefusal(tx: Record<string, unknown> = {}) {
    enqueue({ data: makeTransaction({ ...TX, ...tx }), error: null })
    enqueue({ data: makeInvoice({ ...BOOKED, customer: makeCustomer() }), error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
  }

  async function post(body: Record<string, unknown>) {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, ...body },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    return parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(response)
  }

  function expectNothingWritten() {
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toHaveLength(0)
    expect(findCalls('transactions', 'update')).toHaveLength(0)
  }

  it('returns 400 when the account comes without the excess the dialog showed', async () => {
    const { status } = await post({ overpayment_account: '2420' })
    expect(status).toBe(400)
    expectNothingWritten()
  })

  it('returns 400 for an account that may not take an overpayment', async () => {
    const { status } = await post({ overpayment_account: '1510', overpayment_amount: 500 })
    expect(status).toBe(400)
    expectNothingWritten()
  })

  it('faktureringsmetod: 1510 settles at the remaining amount and 2420 takes the excess', async () => {
    enqueueUpToRefusal()
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount -> 1930
    enqueue({ data: { ok: true, sek: 812.4 }, error: null }) // 1510 carries the remainder
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // transaction link

    const { status } = await post({ overpayment_account: '2420', overpayment_amount: 500 })

    expect(status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 1312.4, 0],
      ['1510', 0, 812.4],
      ['2420', 0, 500],
    ])
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 812.4,
      remaining_amount: 0,
    })
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({ amount: 812.4 })
  })

  it('refuses 3740 for an excess at its cap before anything is written', async () => {
    enqueueUpToRefusal()
    const { status, body } = await post({ overpayment_account: '3740', overpayment_amount: 500 })
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_OVERPAYMENT_ROUNDING_CAP')
    expectNothingWritten()
  })

  it('refuses MATCH_OVERPAYMENT_CHANGED when the excess is not the one the dialog showed', async () => {
    enqueueUpToRefusal()
    const { status, body } = await post({ overpayment_account: '2420', overpayment_amount: 499 })
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_OVERPAYMENT_CHANGED')
    expect(body.error.details).toMatchObject({ shown_excess: 499, current_excess: 500 })
    expectNothingWritten()
  })

  it('refuses MATCH_OVERPAYMENT_CHANGED when the payment no longer overshoots', async () => {
    enqueueUpToRefusal({ amount: 812.4 })
    const { status, body } = await post({ overpayment_account: '2420', overpayment_amount: 500 })
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_OVERPAYMENT_CHANGED')
    expectNothingWritten()
  })
})

// crm#1364: the dialog named the payout's shortfall the payment provider's fee.
describe('POST /api/transactions/[id]/match-invoice: a payment provider fee (crm#1364)', () => {
  // A booked invoice of 12 500, paid out net of a 237,50 fee.
  const TX = { id: 'tx-1', amount: 12262.5, invoice_id: null, date: '2024-06-15' }
  const BOOKED = { id: VALID_UUID, status: 'sent' as const, total: 12500, remaining_amount: 12500, paid_amount: 0, journal_entry_id: 'je-sent', invoice_number: 'F-2024001' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    mockDetectDuplicate.mockResolvedValue(null)
    mockDecideRebooking.mockResolvedValue({ outcome: 'open' })
    mockCancelOrphanedEntry.mockResolvedValue({ error: null })
    mockFindUnresolvableAccounts.mockResolvedValue([])
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-payment' })
    mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-cash' })
  })

  function enqueueUpToRefusal(tx: Record<string, unknown> = {}, invoice: Record<string, unknown> = {}) {
    enqueue({ data: makeTransaction({ ...TX, ...tx }), error: null })
    enqueue({ data: makeInvoice({ ...BOOKED, customer: makeCustomer(), ...invoice }), error: null })
    enqueue({ data: [], error: null }) // hard-duplicate check
  }

  async function post(body: Record<string, unknown>) {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID, ...body },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    return parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(response)
  }

  function expectNothingWritten() {
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toHaveLength(0)
    expect(findCalls('transactions', 'update')).toHaveLength(0)
  }

  it('returns 400 when the fee account comes without the fee the dialog showed, or names another account', async () => {
    expect((await post({ fee_account: '6570' })).status).toBe(400)
    expect((await post({ fee_account: '6064', fee_amount: 237.5 })).status).toBe(400)
    expectNothingWritten()
  })

  it('faktureringsmetod: 1510 settles in full, 1930 takes the payout and 6570 the fee', async () => {
    enqueueUpToRefusal()
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // transaction link

    const { status } = await post({ fee_account: '6570', fee_amount: 237.5 })

    expect(status).toBe(200)
    const input = mockCreateJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 12262.5, 0],
      ['1510', 0, 12500],
      ['6570', 237.5, 0],
    ])
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 12500,
      remaining_amount: 0,
    })
    expect(findCalls('invoice_payments', 'insert').at(-1)?.[0]).toMatchObject({ amount: 12500 })
  })

  it('kontantmetod: the cash entry gets the fee account and the invoice settles in full', async () => {
    enqueueUpToRefusal({}, { journal_entry_id: null })
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: [], error: null }) // resolveSettlementAccount -> 1930
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // row claim
    enqueue({ data: [{ id: VALID_UUID }], error: null }) // invoice update
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: null, error: null }) // transaction link

    const { status } = await post({ fee_account: '6570', fee_amount: 237.5 })

    expect(status).toBe(200)
    expect(mockCreateInvoiceCashEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', expect.anything(), '2024-06-15',
      'enskild_firma', 'Test AB', '1930', expect.anything(), undefined, expect.any(Function),
      { deferDeductionShare: true, feeAccount: '6570' },
    )
    expect(findCalls('invoices', 'update').at(-1)?.[0]).toMatchObject({
      status: 'paid',
      paid_amount: 12500,
      remaining_amount: 0,
    })
  })

  it('refuses MATCH_PAYMENT_FEE_CHANGED when the fee is not the one the dialog showed', async () => {
    enqueueUpToRefusal()
    const { status, body } = await post({ fee_account: '6570', fee_amount: 200 })
    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_PAYMENT_FEE_CHANGED')
    expect(body.error.details).toMatchObject({ shown_fee: 200, current_fee: 237.5 })
    expectNothingWritten()
  })

  it('refuses a shortfall of a tenth or more as a fee before anything is written', async () => {
    enqueueUpToRefusal({ amount: 10000 })
    const { status, body } = await post({ fee_account: '6570', fee_amount: 2500 })
    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_PAYMENT_FEE_NOT_ALLOWED')
    expectNothingWritten()
  })
})

// One 1500 kr row booked twice moved 1930 by 3000 kr. This door refuses through
// the gate every door asks; the shapes are pinned where the gate lives.
describe('POST /api/transactions/[id]/match-invoice: a bank row that is already booked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: 12500, invoice_id: null, journal_entry_id: 'je-own' }), error: null })
    enqueue({ data: makeInvoice({ id: VALID_UUID, status: 'sent', total: 12500, remaining_amount: 12500 }), error: null })
  })

  async function match() {
    const request = createMockRequest('/api/transactions/tx-1/match-invoice', {
      method: 'POST',
      body: { invoice_id: VALID_UUID },
    })
    return parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(
      await POST(request, createMockRouteParams({ id: 'tx-1' })),
    )
  }

  it('answers 409 naming the verifikat and how to undo it, and reverses and books nothing', async () => {
    mockDecideRebooking.mockResolvedValue({
      outcome: 'refuse', via: 'pointer', journalEntryId: 'je-own', voucher: 'A12', replaceable: true, undo: 'uncategorize',
    })

    const { status, body } = await match()

    expect(status).toBe(409)
    expect(body.error.code).toBe('MATCH_INVOICE_TX_ALREADY_BOOKED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-own', voucher: 'A12', via: 'pointer', undo: 'uncategorize' })
    expect(body.error.message).toContain('återför A12')
    expect(mockDecideRebooking).toHaveBeenCalledWith(mockSupabase, 'company-1', expect.objectContaining({ id: 'tx-1' }), { replace: false })
    expect(mockReverseEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('answers 409 BANK_ROW_IGNORED for an ignored row, with nothing posted', async () => {
    mockDecideRebooking.mockResolvedValue({
      outcome: 'refuse', via: 'ignored', journalEntryId: null, voucher: null, replaceable: false, undo: 'restore',
    })

    const { status, body } = await match()

    expect(status).toBe(409)
    expect(body.error.code).toBe('BANK_ROW_IGNORED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })
})
