import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeTransaction,
  makeJournalEntry,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { defaultCommitMethod, getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'
import { CASH_ACCOUNT_BUSY_RETRY } from '@/lib/bookkeeping/cash-account-busy'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const mockLinkOther = vi.fn()
// Whether the underlag is booked already (lib/operations/booked-invoice-warning.ts,
// tested there): here only that the door asks and obeys.
const bookedInvoiceWarningsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoiceWarnings: (...args: unknown[]) => bookedInvoiceWarningsMock(...args),
}))
// The other accounts' rows a booking links (its own reads) are covered in
// lib/reconciliation, not by this file's queued client.
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOtherAccountRows: (...args: unknown[]) => mockLinkOther(...args),
}))

// What a booking teaches (its own reads) is covered in
// lib/transactions/__tests__/link-learning.test.ts.
const mockLearn = vi.fn()
vi.mock('@/lib/transactions/link-learning', () => ({
  learnFromBankLink: (...args: unknown[]) => mockLearn(...args),
}))

// The receipts series reads its own setting and the row's underlag
// (lib/bookkeeping/receipt-voucher-series, tested there); this file's queued
// client covers the booking. Blank by default, as for every company until it
// sets one.
const mockResolveReceiptSeries = vi.fn()
vi.mock('@/lib/bookkeeping/receipt-voucher-series', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/receipt-voucher-series')>()),
  resolveReceiptVoucherSeries: (...args: unknown[]) => mockResolveReceiptSeries(...args),
}))

const requireAuthMock = vi.fn()
// suggestion_log is recorded around every booking; its own reads and writes
// are covered in lib/suggestion-log, not by this file's queued client.
vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_supabase: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const mockResolveSettlementAccount = vi.fn().mockResolvedValue('1930')
vi.mock('@/lib/bookkeeping/settlement-account', () => ({
  resolveSettlementAccount: (...args: unknown[]) => mockResolveSettlementAccount(...args),
}))

const mockCreateJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
}))

const mockReverseOrphanedJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  reverseOrphanedJournalEntry: (...args: unknown[]) => mockReverseOrphanedJournalEntry(...args),
}))

// Booking-time duplicate guard: mocked so route tests exercise the WIRING
// (warn / force / mismatch); the detection query itself is unit-tested in
// lib/transactions/__tests__/booking-duplicate-detection.test.ts.
const mockDetectDup = vi.fn()
vi.mock('@/lib/transactions/booking-duplicate-detection', () => ({
  detectBookingDuplicate: (...args: unknown[]) => mockDetectDup(...args),
}))

// Behandlingshistorik append: mocked so we can assert the dismissal is
// persisted without reaching the service-role client.
const mockAppendProcessingHistory = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

// Already-booked guard: passes by default so the wiring tests keep their query
// queue; the guard cases switch to the real implementation (useRealGuard).
const mockAssertBookable = vi.fn()
vi.mock('@/lib/transactions/is-booked', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/is-booked')>()),
  assertTransactionBookable: (...args: unknown[]) => mockAssertBookable(...args),
}))
async function useRealGuard() {
  const actual = await vi.importActual<typeof import('@/lib/transactions/is-booked')>(
    '@/lib/transactions/is-booked',
  )
  mockAssertBookable.mockImplementation(actual.assertTransactionBookable)
}

// The company's VAT account classification, read by the importmoms guard
// only when a line can carry importmoms (#83). BAS map only by default.
const mockFetchDynamicVatAccounts = vi.fn()
vi.mock('@/lib/reports/vat-revenue-accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: (...args: unknown[]) => mockFetchDynamicVatAccounts(...args),
}))
const noCompanyVatClassification = () => ({
  accounts: [], mappingByAccount: new Map(), explicitAccounts: new Set(),
  rateByAccount: new Map(), staticRateByAccount: new Map(),
  rcBasisRateByAccount: new Map(), unconfiguredRevenueAccounts: new Map(),
  unconfiguredVatAccounts: new Map(),
})

// The blocks' booking-time warnings (the moms of a filed period): none by
// default, so the queued reads stay the route's own.
const mockBlockWarn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/composition/voucher-block-warnings', () => ({
  VOUCHER_BLOCK_WARNINGS: [{ id: 'vat-period-already-filed', module: 'vat', warn: mockBlockWarn }],
}))

// A clearing proposer's booking (a payout), as categorize-core's own tests
// stand it in: the record's claim, release and settle are the proposer's.
const clearing = vi.hoisted(() => ({
  booking: { lines: vi.fn(), claim: vi.fn(), release: vi.fn(), settle: vi.fn() },
  upload: vi.fn(),
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({
  CLEARING_PROPOSERS: [{ id: 'test-payouts', module: 'webshop', propose: vi.fn(), booking: clearing.booking }],
}))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: (...args: unknown[]) => clearing.upload(...args),
}))

import { POST } from '../route'
import { recordDecisions, snapshotSuggestions } from '@/lib/suggestion-log/record'

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000'
const SIBLING_UUID = '660e8400-e29b-41d4-a716-446655440111'
const OTHER_UUID = '770e8400-e29b-41d4-a716-446655440222'
const VOUCHER_JE_UUID = '880e8400-e29b-41d4-a716-446655440333'

describe('POST /api/transactions/[id]/book', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const validBody = {
    fiscal_period_id: VALID_UUID,
    entry_date: '2025-01-15',
    description: 'Test booking',
    lines: [
      { account_number: '6200', debit_amount: 500, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 500 },
    ],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveSettlementAccount.mockResolvedValue('1930')
    mockLinkOther.mockResolvedValue({ linked: 0, suggested: 0 })
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    // No booking-duplicate by default; guard tests override per-case.
    mockDetectDup.mockResolvedValue(null)
    mockBlockWarn.mockResolvedValue(null)
    mockAppendProcessingHistory.mockResolvedValue('evt-1')
    mockReverseOrphanedJournalEntry.mockResolvedValue(undefined)
    mockAssertBookable.mockResolvedValue({ ok: true })
    mockFetchDynamicVatAccounts.mockResolvedValue(noCompanyVatClassification())
    mockResolveReceiptSeries.mockResolvedValue(undefined)
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 403 when the caller is a viewer', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(403)
    expect(body).toEqual({ error: 'Forbidden' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when missing required fields', async () => {
    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { fiscal_period_id: VALID_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    // Inverted from `toBe('Validation failed')`: the constant was the bug.
    expect(body.error).toMatch(/^Valideringsfel: /)
    // The field by the name a person knows, with a Swedish reason.
    expect(body.error).toContain('Datum: Obligatoriskt fält saknas')
  })

  it('returns 404 when transaction not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/transactions/tx-999/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-999' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toBe('Transaction not found')
  })

  it('returns 409 when transaction already has a journal entry', async () => {
    await useRealGuard()
    const tx = makeTransaction({
      id: 'tx-1',
      journal_entry_id: 'je-existing',
    })
    enqueue({ data: tx, error: null })
    enqueue({ data: [] }) // transaction_voucher_links
    enqueue({ data: [{ id: 'je-existing', status: 'posted' }] }) // journal_entries

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_ALREADY_CATEGORIZED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-existing', via: 'pointer' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 409 and books nothing for a row anchored only by a bank_line link (bulk-book, NULL pointer)', async () => {
    await useRealGuard()
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
    enqueue({ data: [{ journal_entry_id: 'je-samling', role: 'bank_line' }] }) // transaction_voucher_links
    enqueue({ data: [{ id: 'je-samling', status: 'posted' }] }) // journal_entries

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_ALREADY_CATEGORIZED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-samling', via: 'link' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  // #203: the first booking of the row posted, but its claim and the
  // compensating storno both failed, so the row read open and was booked again.
  it('returns 409 and books nothing for a row no anchor names that a posted verifikat was booked from', async () => {
    await useRealGuard()
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
    enqueue({ data: [] }) // transaction_voucher_links
    enqueue({ data: [{ id: 'je-first', status: 'posted', source_type: 'bank_transaction', source_id: 'tx-1', voucher_series: 'A', voucher_number: 31 }] }) // booked from the row

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_ALREADY_CATEGORIZED')
    expect(body.error.details).toEqual({ journal_entry_id: 'je-first', via: 'named', voucher: 'A31' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toEqual([])
    // The page names the verifikat and both ways on: link the two, or reverse it.
    expect(getErrorMessage(body)).toContain('verifikat A31')
    expect(getErrorMessage(body)).toContain('Matcha manuellt')
    expect(getErrorMessage(body)).toContain('återför verifikatet')
  })

  it('books a row whose pointer names a reversed verifikat, locking the UPDATE on that stale pointer', async () => {
    await useRealGuard()
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: 'je-reversed' }), error: null })
    enqueue({ data: [] }) // transaction_voucher_links
    enqueue({ data: [{ id: 'je-reversed', status: 'reversed' }] }) // journal_entries
    enqueue({ data: null }) // standing_correction: none stands
    enqueue({ data: [] }) // posted verifikat booked from the row: none
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // transactions update

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-new')
    expect(findCalls('transactions', 'eq')).toContainEqual(['journal_entry_id', 'je-reversed'])
    expect(findCalls('transactions', 'is')).toEqual([])
  })

  it('returns 400 when journal entry creation fails (engine error)', async () => {
    const tx = makeTransaction({ id: 'tx-1', journal_entry_id: null })
    enqueue({ data: tx, error: null })

    mockCreateJournalEntry.mockRejectedValue(new Error('Entry is not balanced'))

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    // Untyped engine errors map to the Swedish context fallback; the raw
    // English message must never reach the response field (issue #337).
    expect(body.error).toBe('Kunde inte hantera transaktionen. Försök igen.')
    expect(body.error).not.toContain('not balanced')
  })

  it('refuses a withdrawal that debits the bank ledger before any draft, naming the account and side', async () => {
    // A transfer in from a savings account booked against a -25 000 row on
    // 1930: the commit trigger would refuse it with a bare name.
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -25000, journal_entry_id: null }), error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '1930', debit_amount: 25000, credit_amount: 0 },
          { account_number: '1933', debit_amount: 0, credit_amount: 25000 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_BOOK_BANK_LINE_DIRECTION')
    expect(body.error.message).toMatch(/uttag på 25\s000/)
    expect(body.error.message).toContain('konto 1930 ska stå i kredit')
    expect(body.error.details).toEqual({ settlement_account: '1930', required_side: 'credit' })
    expect(getErrorMessage(body)).toBe(body.error.message)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('asks for confirmation before booking reverse-charge VAT as a lone 2614 debit, before any draft', async () => {
    // A foreign invoice with no VAT, booked as if 20 % of it were Swedish
    // VAT on the reverse-charge output account (2026-10-26 sweep).
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -195.3, journal_entry_id: null }), error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '6540', debit_amount: 156.24, credit_amount: 0 },
          { account_number: '2614', debit_amount: 39.06, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 195.3 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string }> } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings.map((w) => w.code)).toEqual(['REVERSE_CHARGE_ONE_SIDED'])
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('asks for confirmation before booking a row on its own bank account on both sides, before any draft', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
    const lines = [
      { account_number: '1930', debit_amount: 500, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 500 },
    ]

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: { ...validBody, lines } })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toEqual([expect.objectContaining({ code: 'PAYING_ACCOUNT_BOTH_SIDES', details: { account: '1930' } })])
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('asks for confirmation before booking a row whose underlag is booked already, naming the verifikat', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -625, journal_entry_id: null }), error: null })
    const BOOKED = {
      code: 'INVOICE_ALREADY_BOOKED',
      message_sv: 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
      message_en: 'Invoice number 1042 from Exempel AB is already booked on voucher A123. If this is a copy, do not book it again.',
      details: { journal_entry_id: 'je-123', voucher: 'A123', matched_on: 'number' },
    }
    bookedInvoiceWarningsMock.mockResolvedValueOnce([BOOKED])
    const lines = [
      { account_number: '5410', debit_amount: 625, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 625 },
    ]

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: { ...validBody, lines } })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toEqual([BOOKED])
    expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      { transactionIds: ['tx-1'], lines: [expect.objectContaining(lines[0]), expect.objectContaining(lines[1])], dismissedEntryId: null },
      expect.anything(),
    )
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('asks for confirmation before booking a row that changes the moms of a filed period, before any draft', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -625, journal_entry_id: null }), error: null })
    mockBlockWarn.mockResolvedValue({
      code: 'VAT_PERIOD_ALREADY_FILED',
      message_sv: 'Verifikationen ändrar momsen i en period som redan är deklarerad: 2025-01 (inlämnad 2025-03-12).',
      message_en: 'The voucher changes the VAT of a period already declared: 2025-01 (filed 2025-03-12).',
      details: { entry_date: '2025-01-15', filed_periods: [] },
    })
    const lines = [
      { account_number: '6200', debit_amount: 500, credit_amount: 0 },
      { account_number: '2641', debit_amount: 125, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 625 },
    ]

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: { ...validBody, lines } })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: Array<{ code: string }> } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings.map((w) => w.code)).toEqual(['VAT_PERIOD_ALREADY_FILED'])
    expect(mockBlockWarn).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      entry_date: '2025-01-15',
      lines: expect.arrayContaining([expect.objectContaining({ account_number: '2641', debit_amount: 125 })]),
      replaces: null,
    })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a deposit that credits the bank ledger', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: 500, journal_entry_id: null }), error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_BOOK_BANK_LINE_DIRECTION')
    expect(body.error.message).toContain('konto 1930 ska stå i debet')
    expect(body.error.details).toEqual({ settlement_account: '1930', required_side: 'debit' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a rate-less foreign row booked with its foreign amount as kronor, before any draft (accounted#58)', async () => {
    enqueue({
      data: makeTransaction({ id: 'tx-1', amount: -500, currency: 'EUR', amount_sek: null, exchange_rate: null, journal_entry_id: null }),
      error: null,
    })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_MISSING_SEK_VALUE')
    expect(body.error.message).toContain('som om det vore kronor')
    expect(body.error.details).toEqual({ currency: 'EUR', settlement_account: '1930' })
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('books a rate-less foreign row when the kronor were typed from the bank statement', async () => {
    enqueue({
      data: makeTransaction({ id: 'tx-1', amount: -50, currency: 'EUR', amount_sek: null, exchange_rate: null, journal_entry_id: null }),
      error: null,
    })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { body } = await parseJsonResponse<{ error?: { code: string } }>(response)

    expect(body.error?.code).not.toBe('TX_MISSING_SEK_VALUE')
    expect(mockCreateJournalEntry).toHaveBeenCalled()
  })

  it('books when the duplicate check cannot be made, and says so beside the booking', async () => {
    mockDetectDup.mockRejectedValue(new Error('statement timeout'))
    enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null }), error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // transactions update

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(await POST(request, createMockRouteParams({ id: 'tx-1' })))

    expect(status).toBe(200)
    expect(body).toMatchObject({ journal_entry_id: 'je-new', warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
  })

  it('answers a named database refusal at commit with its own code and message, not the generic conflict', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null }), error: null })
    mockCreateJournalEntry.mockRejectedValue(
      new BookkeepingDatabaseError('commit_entry', 'BANK_BOOKING_SOURCE_CHANGED', 'PT409'),
    )

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('BANK_BOOKING_SOURCE_CHANGED')
    expect(getErrorMessage(body)).toBe('Transaktionen har ändrats sedan du öppnade den. Ladda om sidan och bokför igen.')
  })

  // Who decided: the engine stamps the actor in scope on the verifikat and,
  // with no method passed, the method it implies (user_accept). The scope is
  // the one withRouteContext opens for the signed-in user.
  it('books inside the signed-in user\'s commit-actor scope', async () => {
    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null }), error: null })
    let seen: CommitActor | undefined
    mockCreateJournalEntry.mockImplementation(async () => {
      seen = getActor()
      return makeJournalEntry({ id: 'je-new' })
    })
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    expect(seen).toEqual({ type: 'user', userId: 'user-1' })
    expect(defaultCommitMethod(seen)).toBe('user_accept')
    // No method passed: the engine derives it, so the route cannot forget it.
    // The sixth argument is the rules version the snapshot was taken under.
    expect(mockCreateJournalEntry.mock.calls[0]).toHaveLength(6)
    expect(mockCreateJournalEntry.mock.calls[0][4]).toBeUndefined()
  })

  it('records the guards it ran and stamps the rules version on the voucher', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    enqueue({ data: tx, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })
    vi.mocked(snapshotSuggestions).mockResolvedValueOnce({
      companyId: 'company-1',
      ruleVersion: 'bank-proposals.1+a38016f12abc',
      byTransaction: new Map(),
    })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockCreateJournalEntry.mock.calls[0][5]).toBe('bank-proposals.1+a38016f12abc')
    expect(vi.mocked(recordDecisions).mock.calls[0][1][0].checks).toEqual([
      { id: 'already_booked', result: 'pass', detail: null },
      { id: 'duplicate', result: 'pass', detail: null },
      { id: 'counter_legs', result: 'pass', detail: null },
      { id: 'bank_line_direction', result: 'pass', detail: null },
    ])
  })

  it('creates journal entry and links to transaction (happy path)', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      journal_entry_id: null,
    })
    const je = makeJournalEntry({ id: 'je-new' })

    // Fetch transaction
    enqueue({ data: tx, error: null })

    mockCreateJournalEntry.mockResolvedValue(je)

    // Update transaction
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string
      data: { id: string }
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-new')
    expect(body.data.id).toBe('je-new')

    expect(mockCreateJournalEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', {
      fiscal_period_id: VALID_UUID,
      entry_date: '2025-01-15',
      description: 'Test booking',
      source_type: 'bank_transaction',
      source_id: 'tx-1',
      bank_booking_context: [{ transaction_id: tx.id, cash_account_id: null, settlement_account: '1930',
        date: tx.date, amount: tx.amount, currency: tx.currency }],
      lines: validBody.lines,
    }, undefined, undefined)

    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'transaction.categorized' })
    )
    // The verifikat's lines on other bank-fed accounts meet their open rows;
    // the row's own account holds its line already.
    expect(mockLinkOther).toHaveBeenCalledWith(
      mockSupabase, 'company-1', 'user-1',
      { journalEntryId: 'je-new', entryDate: je.entry_date, lines: validBody.lines },
      ['1930'], expect.anything(),
    )
    // The person chose the accounts: they are the counterparty's next proposal.
    expect(mockLearn).toHaveBeenCalledWith(mockSupabase, 'company-1', { transactionId: 'tx-1', journalEntryId: 'je-new' }, 'explicit')
  })

  it("books into the bank account's own verifikationsserie when the cash account carries one", async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      journal_entry_id: null,
      cash_account_id: 'ca-card',
    })
    const je = makeJournalEntry({ id: 'je-new', voucher_series: 'M' })

    // Fetch transaction
    enqueue({ data: tx, error: null })
    // guardBookedCounterLines own-row lookup (1930 matches the own ledger: clean)
    enqueue({ data: { ledger_account: '1930' }, error: null })
    // Cash account series override
    enqueue({ data: { voucher_series: 'M' }, error: null })
    mockCreateJournalEntry.mockResolvedValue(je)
    // Update transaction
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ source_type: 'bank_transaction', voucher_series: 'M' }),
      undefined,
      undefined,
    )
  })

  it('lets an explicit voucher_series from the dialog win over the cash account override', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      journal_entry_id: null,
      cash_account_id: 'ca-card',
    })
    const je = makeJournalEntry({ id: 'je-new', voucher_series: 'V' })

    enqueue({ data: tx, error: null })
    enqueue({ data: { ledger_account: '1930' }, error: null })
    mockCreateJournalEntry.mockResolvedValue(je)
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, voucher_series: 'V' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ voucher_series: 'V' }),
      undefined,
      undefined,
    )
    // No cash_accounts series lookup: the explicit pick short-circuits it.
    const seriesLookups = findCalls('cash_accounts', 'select').filter((args) => args[0] === 'voucher_series')
    expect(seriesLookups).toHaveLength(0)
  })

  it('books a row whose underlag is a receipt into the receipts series when its bank account has none', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null, cash_account_id: 'ca-1' })
    enqueue({ data: tx, error: null })
    enqueue({ data: { ledger_account: '1930' }, error: null })
    enqueue({ data: { voucher_series: null }, error: null }) // the account has no series of its own
    mockResolveReceiptSeries.mockResolvedValue('K')
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new', voucher_series: 'K' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockResolveReceiptSeries).toHaveBeenCalledWith(expect.anything(), 'company-1', { transactionId: 'tx-1' })
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ source_type: 'bank_transaction', voucher_series: 'K' }),
      undefined,
      undefined,
    )
  })

  it("keeps the bank account's own series ahead of the receipts series, which is then not read", async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null, cash_account_id: 'ca-card' })
    enqueue({ data: tx, error: null })
    enqueue({ data: { ledger_account: '1930' }, error: null })
    enqueue({ data: { voucher_series: 'M' }, error: null })
    mockResolveReceiptSeries.mockResolvedValue('K')
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new', voucher_series: 'M' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockResolveReceiptSeries).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ voucher_series: 'M' }),
      undefined,
      undefined,
    )
  })

  it('lets an explicit voucher_series win over the receipts series', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null, cash_account_id: 'ca-1' })
    enqueue({ data: tx, error: null })
    enqueue({ data: { ledger_account: '1930' }, error: null })
    mockResolveReceiptSeries.mockResolvedValue('K')
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new', voucher_series: 'A' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: { ...validBody, voucher_series: 'A' } }),
      createMockRouteParams({ id: 'tx-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockResolveReceiptSeries).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ voucher_series: 'A' }),
      undefined,
      undefined,
    )
  })

  it('rejects a malformed voucher_series with 400', async () => {
    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, voucher_series: 'ab' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    expect(response.status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT when a line books the settlement row against its active twin (#1643)', async () => {
    // The issue's dialog shape: 1930 and 1931 both enabled on one active
    // connection; "Ändra rader" pre-filled 1930 debit / 1931 credit from a
    // template learned on 1931. Booking it would move money between two
    // ledgers of one physical account with nothing reaching the P&L.
    const iban = 'SE4550000000058398257466'
    const tx = makeTransaction({ id: 'tx-1', amount: 500, journal_entry_id: null, cash_account_id: 'ca-1930' })
    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({
      data: [
        { id: 'ca-1930', ledger_account: '1930', iban, currency: 'SEK', enabled: true, bank_connection_id: 'conn-live' },
        { id: 'ca-1931', ledger_account: '1931', iban, currency: 'SEK', enabled: true, bank_connection_id: 'conn-live' },
      ],
    }) // cash_accounts topology
    enqueue({ data: [{ id: 'conn-live', status: 'active' }] }) // bank_connections statuses

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '1930', debit_amount: 500, credit_amount: 0 },
          { account_number: '1931', debit_amount: 0, credit_amount: 500 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { accountNumber: string } } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT')
    expect(body.error.details.accountNumber).toBe('1931')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  // #83: a company's own mall put the fiktiv moms on 2615 (importmoms, ruta
  // 60) beside a cost account outside ruta 50, so the verifikat fed ruta 60
  // with no base and Skatteverket refused the declaration (FK006).
  it('returns 400 IMPORT_VAT_WITHOUT_BASE for importmoms with no ruta 50 line, before any draft', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -1000, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch transaction

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '4548', debit_amount: 1000, credit_amount: 0 },
          { account_number: '2645', debit_amount: 250, credit_amount: 0 },
          { account_number: '2615', debit_amount: 0, credit_amount: 250 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: { import_vat_accounts: string[] } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('IMPORT_VAT_WITHOUT_BASE')
    expect(body.error.details.import_vat_accounts).toEqual(['2615'])
    expect(body.error.message).toContain('4545, 4546 eller 4547')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockFetchDynamicVatAccounts).toHaveBeenCalledWith(expect.anything(), 'company-1')
  })

  it('books importmoms carried by its base on 4545', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -1000, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch transaction
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // link update

    const lines = [
      { account_number: '4545', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2645', debit_amount: 250, credit_amount: 0 },
      { account_number: '2615', debit_amount: 0, credit_amount: 250 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
    ]
    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, lines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(response.status).toBe(200)
    expect(mockCreateJournalEntry.mock.calls[0][3].lines).toEqual(lines)
  })

  it('re-points a stranded row onto the live sibling when its single bank line is that ledger (#1643 round 4)', async () => {
    // Nyte-shape: the transaction sits on the demoted 1931, the user books it
    // with the bank leg on the live 1940 against a P&L account. The voucher
    // posts on 1940 and the row moves there in the same locked UPDATE, so
    // neither ledger's reconciliation is left with a half.
    const iban = 'SE4550000000058398257466'
    const tx = makeTransaction({ id: 'tx-1', amount: 500, journal_entry_id: null, cash_account_id: 'ca-orphan' })
    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { ledger_account: '1931' } }) // own row
    enqueue({
      data: [
        { id: 'ca-orphan', ledger_account: '1931', iban, currency: 'SEK', enabled: true, bank_connection_id: null },
        { id: 'ca-live', ledger_account: '1940', iban, currency: 'SEK', enabled: true, bank_connection_id: 'conn-live' },
      ],
    }) // cash_accounts topology
    enqueue({ data: [{ id: 'conn-live', status: 'active' }] }) // bank_connections statuses
    enqueue({ data: { voucher_series: 'M' } }) // series override of the LIVE twin the row moves to
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // link update

    mockResolveSettlementAccount.mockResolvedValue('1940')
    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '1940', debit_amount: 500, credit_amount: 0 },
          { account_number: '8311', debit_amount: 0, credit_amount: 500 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(mockCreateJournalEntry.mock.calls[0][3].bank_booking_context).toEqual([{
      transaction_id: tx.id, cash_account_id: 'ca-orphan', target_cash_account_id: 'ca-live',
      settlement_account: '1940', date: tx.date, amount: tx.amount, currency: tx.currency,
    }])
    expect(response.status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    expect(findCalls('transactions', 'update')).toContainEqual([
      expect.objectContaining({ journal_entry_id: 'je-new', cash_account_id: 'ca-live' }),
    ])
    // The series follows the account the row ends up on, not the stale one.
    expect(findCalls('cash_accounts', 'eq')).toContainEqual(['id', 'ca-live'])
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ voucher_series: 'M' }),
      undefined,
      undefined,
    )
  })

  it('returns 400 TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT when the single bank line sits on a dead twin of the live own row (#1643 round 5)', async () => {
    // Problem 4: the transaction sits on the live 1940, the dialog pre-fills
    // [1931, 3011] from a template learned before the reconnect, and 1931 is
    // the revoked twin. Posting would strand the only bank leg on 1931 while
    // the transaction stays on 1940, so it is refused before the engine runs.
    const iban = 'SE4550000000058398257466'
    const tx = makeTransaction({ id: 'tx-1', amount: 500, journal_entry_id: null, cash_account_id: 'ca-live' })
    enqueue({ data: tx, error: null }) // fetch transaction
    enqueue({ data: { ledger_account: '1940' } }) // own row
    enqueue({
      data: [
        { id: 'ca-live', ledger_account: '1940', iban, currency: 'SEK', enabled: true, bank_connection_id: 'conn-live' },
        { id: 'ca-orphan', ledger_account: '1931', iban, currency: 'SEK', enabled: true, bank_connection_id: 'conn-old' },
      ],
    }) // cash_accounts topology
    enqueue({
      data: [
        { id: 'conn-live', status: 'active' },
        { id: 'conn-old', status: 'revoked' },
      ],
    }) // bank_connections statuses

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: {
        ...validBody,
        lines: [
          { account_number: '1931', debit_amount: 500, credit_amount: 0 },
          { account_number: '3011', debit_amount: 0, credit_amount: 500 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { accountNumber: string } } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT')
    expect(body.error.details.accountNumber).toBe('1931')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('atomically unignores an ignored transaction when booking it', async () => {
    const tx = makeTransaction({
      id: 'tx-1',
      amount: -500,
      journal_entry_id: null,
      is_ignored: true,
    })
    enqueue({ data: tx, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )

    expect(response.status).toBe(200)
    expect(findCalls('transactions', 'update')).toContainEqual([
      expect.objectContaining({
        journal_entry_id: 'je-new',
        is_business: true,
        is_ignored: false,
      }),
    ])
  })

  it('returns 500 when transaction update fails', async () => {
    const tx = makeTransaction({ id: 'tx-1', journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })

    enqueue({ data: tx, error: null })
    mockCreateJournalEntry.mockResolvedValue(je)
    // Update fails
    enqueue({ data: null, error: { message: 'Update failed' } })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string }
    }>(response)

    expect(status).toBe(500)
    expect(body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Ett oväntat fel uppstod. Försök igen om en stund, och kontakta supporten om det fortsätter.',
    })
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-new',
      expect.any(String),
      expect.any(Function), // the storno's business event, read by the posting port only while POSTING_EVENTS is on
    )
  })

  it('tries the link again while the bank-account lock is busy, and keeps the verifikat once it lands', async () => {
    const realDelays = CASH_ACCOUNT_BUSY_RETRY.delaysMs
    CASH_ACCOUNT_BUSY_RETRY.delaysMs = [0, 0, 0, 0]
    try {
      enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null }), error: null })
      mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
      const busy = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY', details: null, hint: null }
      enqueue({ data: null, error: busy }) // another booking of the company is being numbered
      enqueue({ data: null, error: busy })
      enqueue({ data: [makeTransaction({ id: 'tx-1', journal_entry_id: 'je-new' })], error: null })

      const response = await POST(
        createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
        createMockRouteParams({ id: 'tx-1' }),
      )

      expect(response.status).toBe(200)
      expect(findCalls('transactions', 'update')).toHaveLength(3)
      expect(mockReverseOrphanedJournalEntry).not.toHaveBeenCalled()
    } finally {
      CASH_ACCOUNT_BUSY_RETRY.delaysMs = realDelays
    }
  })

  it('gives the verifikat up only when the lock stays busy, answering the retryable 409', async () => {
    const realDelays = CASH_ACCOUNT_BUSY_RETRY.delaysMs
    CASH_ACCOUNT_BUSY_RETRY.delaysMs = [0, 0, 0, 0]
    try {
      enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null }), error: null })
      mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
      const busy = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY', details: null, hint: null }
      for (let i = 0; i < 5; i++) enqueue({ data: null, error: busy })

      const response = await POST(
        createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
        createMockRouteParams({ id: 'tx-1' }),
      )
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(409)
      expect(body.error.code).toBe('CASH_ACCOUNT_OPERATION_BUSY')
      expect(findCalls('transactions', 'update')).toHaveLength(5)
      expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledTimes(1)
    } finally {
      CASH_ACCOUNT_BUSY_RETRY.delaysMs = realDelays
    }
  })

  it.each([
    ['matched no row', { data: [], error: null }],
    ['errored', { data: null, error: { code: '42501', message: 'permission denied', details: null, hint: null } }],
  ])('names the verifikat that stands when the link %s and the storno failed too', async (_case, link) => {
    enqueue({ data: makeTransaction({ id: 'tx-1', journal_entry_id: null }), error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    mockReverseOrphanedJournalEntry.mockResolvedValueOnce('stands')
    enqueue(link)

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: unknown } }>(response)

    expect(status).toBe(409)
    expect(body.error).toMatchObject({ code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: 'je-new' } })
  })

  it('stornos the posted orphan when another booking wins the transaction-link race', async () => {
    const tx = makeTransaction({ id: 'tx-1', journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })

    enqueue({ data: tx, error: null })
    mockCreateJournalEntry.mockResolvedValue(je)
    enqueue({ data: [], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_RACE')
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'je-new',
      expect.any(String),
      expect.any(Function), // the storno's business event, read by the posting port only while POSTING_EVENTS is on
    )
    expect(mockLearn).not.toHaveBeenCalled()
  })

  it('maps the ignored-row constraint to a typed conflict and stornos the posted orphan', async () => {
    const tx = makeTransaction({ id: 'tx-1', journal_entry_id: null, is_ignored: true })
    enqueue({ data: tx, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({
      data: null,
      error: {
        code: '23514',
        message:
          'new row for relation "transactions" violates check constraint "transactions_is_ignored_no_journal_entry"',
      },
    })

    const response = await POST(
      createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody }),
      createMockRouteParams({ id: 'tx-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_IGNORED_CONFLICT')
    expect(body.error.message).not.toContain('check constraint')
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalledTimes(1)
  })

  // ── Underlag propagation (pinned document + matched inbox items) ──────
  // Attach-before-book: a document pinned to the transaction (or an inbox
  // item hand-matched to it) must land on the new verifikat, or every
  // underlag surface reads "Underlag saknas" for a booking that HAS its
  // underlag (the 2026-08-13 user report).

  it('anchors the pinned document to the new verifikat (attach-before-book)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })
    enqueue({ data: tx, error: null }) // fetch transaction
    mockCreateJournalEntry.mockResolvedValue(je)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // update transaction
    enqueue({ data: { document_id: 'doc-1' } }) // propagate: tx pin lookup
    enqueue({ data: { journal_entry_id: null } }) // pinned doc unanchored
    enqueue({ data: { id: 'je-new' } }) // linkToJournalEntry: entry ownership check
    enqueue({ data: { id: 'doc-1', journal_entry_id: 'je-new' } }) // doc update
    enqueue({ data: [] }) // no matched inbox items

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(findCalls('document_attachments', 'update')).toContainEqual([
      {
        journal_entry_id: 'je-new',
        journal_entry_line_id: null,
        // The pinned document follows the bank row onto its verifikat.
        link_basis: 'system_derived',
        link_evidence: { rule_id: 'bank_row_document_pin' },
      },
    ])
  })

  it('stamps a matched inbox item consumed by the booking', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })
    enqueue({ data: tx, error: null }) // fetch transaction
    mockCreateJournalEntry.mockResolvedValue(je)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // update transaction
    enqueue({ data: { document_id: null } }) // propagate: nothing pinned
    enqueue({ data: [{ id: 'i1', document_id: null }] }) // matched inbox item
    enqueue({ data: null }) // stamp update

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(findCalls('invoice_inbox_items', 'update')).toContainEqual([
      { created_journal_entry_id: 'je-new' },
    ])
  })

  it('still returns success when underlag propagation fails (best-effort)', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })
    enqueue({ data: tx, error: null }) // fetch transaction
    mockCreateJournalEntry.mockResolvedValue(je)
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // update transaction
    enqueue({ data: { document_id: 'doc-1' } }) // propagate: tx pin lookup
    enqueue({ data: { journal_entry_id: null } }) // pinned doc unanchored
    enqueue({ data: null }) // linkToJournalEntry: entry lookup fails -> throws
    enqueue({ data: [] }) // no matched inbox items

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: validBody,
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    // The verifikat is already posted: a propagation failure is logged and
    // repaired by re-running, never allowed to fail the booking.
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  // ── Booking-time duplicate guard ──────────────────────────────────────

  it('returns 409 duplicate warning when a booked sibling shares date+amount', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch
    mockDetectDup.mockResolvedValue({
      transaction_id: SIBLING_UUID,
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: 'redan bokförd',
      amount: -500,
    })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidate: { transaction_id: string; voucher_label: string } } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(body.error.details.candidate.transaction_id).toBe(SIBLING_UUID)
    expect(body.error.details.candidate.voucher_label).toBe('A142')
    // Critically: no verifikat is created when a duplicate is flagged.
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    // Blocking a duplicate is not a dismissal: nothing is logged.
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })

  it('hands the row\'s provider identity and bank balance to the duplicate detector (crm#1271)', async () => {
    const tx = makeTransaction({
      id: 'tx-1', amount: -500, journal_entry_id: null,
      external_id: 'stripe_acct_A_txn_1_fee', import_source: 'stripe', bank_connection_id: null,
      balance_after: 10_000,
    })
    enqueue({ data: tx, error: null }) // fetch
    mockDetectDup.mockResolvedValue({
      transaction_id: SIBLING_UUID,
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: null,
      amount: -500,
    })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    await POST(request, createMockRouteParams({ id: 'tx-1' }))

    expect(mockDetectDup).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({
        id: 'tx-1',
        external_id: 'stripe_acct_A_txn_1_fee',
        import_source: 'stripe',
        bank_connection_id: null,
        balance_after: 10_000,
      }),
      // No same-batch exclusions on a single booking.
      undefined,
    )
  })

  it('books when force=true and the expected sibling still matches', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })
    enqueue({ data: tx, error: null }) // fetch
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // update
    mockDetectDup.mockResolvedValue({
      transaction_id: SIBLING_UUID,
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: null,
      amount: -500,
    })
    mockCreateJournalEntry.mockResolvedValue(je)

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, force: true, expected_duplicate_transaction_id: SIBLING_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-new')
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    // The dismissal is recorded to behandlingshistorik (BFNAR 2013:2 kap 8).
    expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'BankTransactionDuplicateDismissed',
        aggregateType: 'BankTransaction',
        aggregateId: 'tx-1',
        actor: { type: 'user', id: 'user-1' },
        payload: expect.objectContaining({
          transaction_id: 'tx-1',
          dismissed_transaction_id: SIBLING_UUID,
        }),
      }),
    )
    // The person went past that verifikat here: the row's invoice is not asked about on it again.
    expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ dismissedEntryId: 'je-existing' }), expect.anything())
  })

  it('returns 409 when a ledger-only voucher (no sibling transaction) already books this movement', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: 98565, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch
    // A voucher-keyed candidate has no transaction_id: it's bound by je id.
    mockDetectDup.mockResolvedValue({
      transaction_id: null,
      journal_entry_id: VOUCHER_JE_UUID,
      voucher_label: 'A2',
      entry_date: '2026-03-30',
      description: 'Inbetalning kundfaktura 2026001',
      amount: 98565,
    })

    const request = createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body: validBody })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidate: { transaction_id: string | null; journal_entry_id: string } } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(body.error.details.candidate.transaction_id).toBeNull()
    expect(body.error.details.candidate.journal_entry_id).toBe(VOUCHER_JE_UUID)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('books a voucher-keyed duplicate when force=true binds the expected journal_entry_id', async () => {
    // A withdrawal: validBody credits the bank ledger.
    const tx = makeTransaction({ id: 'tx-1', amount: -98565, journal_entry_id: null })
    const je = makeJournalEntry({ id: 'je-new' })
    enqueue({ data: tx, error: null }) // fetch
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // update
    mockDetectDup.mockResolvedValue({
      transaction_id: null,
      journal_entry_id: VOUCHER_JE_UUID,
      voucher_label: 'A2',
      entry_date: '2026-03-30',
      description: null,
      amount: -98565,
    })
    mockCreateJournalEntry.mockResolvedValue(je)

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, force: true, expected_duplicate_journal_entry_id: VOUCHER_JE_UUID },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockCreateJournalEntry).toHaveBeenCalledTimes(1)
    expect(mockAppendProcessingHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'BankTransactionDuplicateDismissed',
        payload: expect.objectContaining({
          dismissed_transaction_id: null,
          dismissed_journal_entry_id: VOUCHER_JE_UUID,
        }),
      }),
    )
  })

  it('rejects force=true when the expected sibling no longer matches the detected one', async () => {
    const tx = makeTransaction({ id: 'tx-1', amount: -500, journal_entry_id: null })
    enqueue({ data: tx, error: null }) // fetch
    mockDetectDup.mockResolvedValue({
      transaction_id: SIBLING_UUID, // server detects this one…
      journal_entry_id: 'je-existing',
      voucher_label: 'A142',
      entry_date: '2025-01-15',
      description: null,
      amount: -500,
    })

    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, force: true, expected_duplicate_transaction_id: OTHER_UUID }, // …caller claims another
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when force=true is sent without expected_duplicate_transaction_id', async () => {
    const request = createMockRequest('/api/transactions/tx-1/book', {
      method: 'POST',
      body: { ...validBody, force: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
  })
})

// A payout proposal's lines filled in on the booking screen, or handed over
// from the review's "Ändra rader", post through this door: the payout itself
// is claimed before the verifikat and settled with its specification after,
// as the proposal's own booking does (lib/transactions/clearing-booking-steps.ts).
describe('POST /api/transactions/[id]/book with a payout (clearing_ref)', () => {
  const PAYOUT_ID = '990e8400-e29b-41d4-a716-446655440444'
  const clearingRef = { proposer: 'test-payouts', ref: PAYOUT_ID }
  const payoutBody = {
    fiscal_period_id: VALID_UUID,
    entry_date: '2026-12-03',
    description: 'Utbetalning',
    lines: [
      { account_number: '1930', debit_amount: 970, credit_amount: 0 },
      { account_number: '6570', debit_amount: 30, credit_amount: 0 },
      { account_number: '1686', debit_amount: 0, credit_amount: 1000 },
    ],
    clearing_ref: clearingRef,
  }
  const payoutRow = () => makeTransaction({ id: 'tx-1', amount: 970, date: '2026-12-03', journal_entry_id: null })
  const book = (body: Record<string, unknown> = payoutBody) =>
    POST(createMockRequest('/api/transactions/tx-1/book', { method: 'POST', body }), createMockRouteParams({ id: 'tx-1' }))

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockResolveSettlementAccount.mockResolvedValue('1930')
    mockLinkOther.mockResolvedValue({ linked: 0, suggested: 0 })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockDetectDup.mockResolvedValue(null)
    mockBlockWarn.mockResolvedValue(null)
    mockReverseOrphanedJournalEntry.mockResolvedValue(undefined)
    mockAssertBookable.mockResolvedValue({ ok: true })
    mockFetchDynamicVatAccounts.mockResolvedValue(noCompanyVatClassification())
    // The payout's own plan beside the bank leg: the fees and the clearing account gross.
    clearing.booking.lines.mockResolvedValue({
      ok: true,
      lines: [
        { account_number: '6570', debit_amount: 30, credit_amount: 0, description: 'Avgifter', business_line: true },
        { account_number: '1686', debit_amount: 0, credit_amount: 1000, description: 'Utbetalning' },
      ],
      description: 'Utbetalning',
    })
    clearing.booking.claim.mockResolvedValue(true)
    clearing.booking.release.mockResolvedValue(undefined)
    clearing.booking.settle.mockResolvedValue({
      name: 'Utbetalningsspecifikation.pdf',
      bytes: new Uint8Array([1, 2, 3]),
      type: 'application/pdf',
      idempotencyKey: `webshop-payout:${PAYOUT_ID}`,
    })
    clearing.upload.mockResolvedValue({ id: 'doc-1' })
  })

  it('claims the payout before the verifikat, settles it on the verifikat and files its specification', async () => {
    enqueue({ data: payoutRow(), error: null }) // the row
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null }) // the link

    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(await book())

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-new')
    // The record fits this row: asked with the row's own figures.
    expect(clearing.booking.lines).toHaveBeenCalledWith(
      expect.anything(), 'company-1', { id: 'tx-1', date: '2026-12-03', amount: 970, currency: 'SEK' }, PAYOUT_ID, { vatRegistered: true },
    )
    expect(clearing.booking.claim).toHaveBeenCalledWith(expect.anything(), 'company-1', PAYOUT_ID, 'tx-1')
    expect(clearing.booking.claim.mock.invocationCallOrder[0]).toBeLessThan(mockCreateJournalEntry.mock.invocationCallOrder[0])
    // The person's lines post as typed.
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', expect.objectContaining({ lines: payoutBody.lines }), undefined, undefined,
    )
    expect(clearing.booking.settle).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', PAYOUT_ID, 'tx-1', 'je-new')
    expect(clearing.upload).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'company-1',
      expect.objectContaining({ name: 'Utbetalningsspecifikation.pdf', type: 'application/pdf' }),
      expect.objectContaining({ upload_source: 'system', journal_entry_id: 'je-new', idempotency_key: `webshop-payout:${PAYOUT_ID}` }),
    )
    expect(clearing.booking.release).not.toHaveBeenCalled()
    // Its lines are one payout's, not how the counterparty is booked.
    expect(mockLearn).not.toHaveBeenCalled()
  })

  it('books nothing when another booking holds the payout', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    clearing.booking.claim.mockResolvedValue(false)

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await book())

    expect(status).toBe(409)
    expect(body.error.code).toBe('CLEARING_RECORD_TAKEN')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('books nothing when the VAT registration cannot be read, instead of taking it as registered', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const { status } = await parseJsonResponse(await book())

    expect(status).toBeGreaterThanOrEqual(500)
    expect(clearing.booking.lines).not.toHaveBeenCalled()
    expect(clearing.booking.claim).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it("answers the proposer's refusal when the payout does not fit the row, before any claim or draft", async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    clearing.booking.lines.mockResolvedValue({ ok: false, code: 'WEBSHOP_PAYOUT_ROW_MISMATCH', details: { payout_amount: 1000 } })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await book())

    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_PAYOUT_ROW_MISMATCH')
    expect(clearing.booking.claim).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a clearing_ref no proposer books, and one on money out', async () => {
    enqueue({ data: payoutRow(), error: null })
    const unknown = await parseJsonResponse<{ error: { code: string } }>(
      await book({ ...payoutBody, clearing_ref: { proposer: 'nobody', ref: PAYOUT_ID } }),
    )
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.code).toBe('VALIDATION_ERROR')

    enqueue({ data: makeTransaction({ id: 'tx-1', amount: -970, journal_entry_id: null }), error: null })
    const out = await parseJsonResponse<{ error: { code: string } }>(await book())
    expect(out.status).toBe(400)
    expect(out.body.error.code).toBe('VALIDATION_ERROR')
    expect(clearing.booking.claim).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('lets go of the payout when the verifikat is not written', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockRejectedValue(new Error('engine failed'))

    const { status } = await parseJsonResponse(await book())

    expect(status).toBe(400)
    expect(clearing.booking.release).toHaveBeenCalledWith(expect.anything(), 'company-1', PAYOUT_ID, 'tx-1')
    expect(clearing.booking.settle).not.toHaveBeenCalled()
  })

  it('lets go of the payout after a lost link race only once the orphan is reversed', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [], error: null }) // another booking linked the row
    enqueue({ data: { status: 'reversed' }, error: null }) // the orphan's status

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await book())

    expect(status).toBe(409)
    expect(body.error.code).toBe('TX_CATEGORIZE_RACE')
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalled()
    expect(clearing.booking.release).toHaveBeenCalledWith(expect.anything(), 'company-1', PAYOUT_ID, 'tx-1')
    expect(clearing.booking.settle).not.toHaveBeenCalled()
  })

  it('keeps the payout claimed when the orphan may still be posted', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [], error: null })
    enqueue({ data: { status: 'posted' }, error: null })

    const { status } = await parseJsonResponse(await book())

    expect(status).toBe(409)
    expect(clearing.booking.release).not.toHaveBeenCalled()
  })

  it('still books the payout when only the fee line was changed', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const lines = [
      { account_number: '1930', debit_amount: 970, credit_amount: 0 },
      { account_number: '6064', debit_amount: 30, credit_amount: 0 },
      { account_number: '1686', debit_amount: 0, credit_amount: 1000 },
    ]
    const { status } = await parseJsonResponse(await book({ ...payoutBody, lines }))

    expect(status).toBe(200)
    expect(clearing.booking.claim).toHaveBeenCalled()
    expect(clearing.booking.settle).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', PAYOUT_ID, 'tx-1', 'je-new')
  })

  it('leaves the payout alone when the lines no longer clear it, and books them as typed', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    // The clearing line replaced by hand: the row is booked as something else.
    const lines = [
      { account_number: '1930', debit_amount: 970, credit_amount: 0 },
      { account_number: '2893', debit_amount: 0, credit_amount: 970 },
    ]
    const { status } = await parseJsonResponse(await book({ ...payoutBody, lines }))

    expect(status).toBe(200)
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', expect.objectContaining({ lines }), undefined, undefined,
    )
    expect(clearing.booking.claim).not.toHaveBeenCalled()
    expect(clearing.booking.settle).not.toHaveBeenCalled()
    expect(clearing.upload).not.toHaveBeenCalled()
  })

  it('answers 500 and writes nothing when the claim cannot read its record', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    clearing.booking.claim.mockRejectedValue(new Error('read failed'))

    const { status } = await parseJsonResponse(await book())

    expect(status).toBe(500)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('lets go of the payout after a failed link only once the orphan is reversed', async () => {
    enqueue({ data: payoutRow(), error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: null, error: { message: 'update failed', code: 'XX000' } }) // the link fails
    enqueue({ data: { status: 'reversed' }, error: null })

    const { status } = await parseJsonResponse(await book())

    expect(status).toBeGreaterThanOrEqual(400)
    expect(mockReverseOrphanedJournalEntry).toHaveBeenCalled()
    expect(clearing.booking.release).toHaveBeenCalledWith(expect.anything(), 'company-1', PAYOUT_ID, 'tx-1')
    expect(clearing.booking.settle).not.toHaveBeenCalled()
  })

  it('refuses a malformed clearing_ref at validation', async () => {
    const notUuid = await parseJsonResponse(await book({ ...payoutBody, clearing_ref: { proposer: 'test-payouts', ref: 'nope' } }))
    expect(notUuid.status).toBe(400)
    const extraKey = await parseJsonResponse(await book({ ...payoutBody, clearing_ref: { ...clearingRef, amount: 1 } }))
    expect(extraKey.status).toBe(400)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('books without a clearing_ref exactly as before: no payout is touched', async () => {
    enqueue({ data: payoutRow(), error: null })
    mockCreateJournalEntry.mockResolvedValue(makeJournalEntry({ id: 'je-new' }))
    enqueue({ data: [{ id: 'tx-1' }], error: null })

    const { status } = await parseJsonResponse(await book({ ...payoutBody, clearing_ref: undefined }))

    expect(status).toBe(200)
    expect(clearing.booking.lines).not.toHaveBeenCalled()
    expect(clearing.booking.claim).not.toHaveBeenCalled()
    expect(clearing.booking.settle).not.toHaveBeenCalled()
  })
})
