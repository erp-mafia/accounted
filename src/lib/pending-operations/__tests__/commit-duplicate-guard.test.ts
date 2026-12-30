/**
 * The agent/MCP commit path (lib/pending-operations/commit.ts) must run the same
 * duplicate guards as the web routes: it previously bypassed them entirely,
 * which let an approved staged op double-book an affärshändelse already in the
 * ledger (the production case: a bank line booked on top of an invoice
 * "markera som betald" voucher or a salary payout).
 *
 * These tests drive the public `commitPendingOperation` dispatcher (the executor
 * functions are private) and assert the op is auto-rejected (409) when a
 * duplicate is detected. The detection functions themselves are unit-tested in
 * lib/transactions/__tests__/booking-duplicate-detection.test.ts and
 * lib/invoices/__tests__/duplicate-payment-detection.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Whether a credit note is active: mocked so it takes no slot in the Supabase
// mock; the read is pinned by lib/invoices/__tests__/active-credit-note.test.ts.
const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const mockDetectBookingDuplicate = vi.fn()
// Booking review rules (accounted#130): none in these tests; the queued mock
// would otherwise hand their read a response queued for the operation.
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', () => ({
  detectBookingDuplicate: (...args: unknown[]) => mockDetectBookingDuplicate(...args),
}))

const mockFindDupPayments = vi.fn()
vi.mock('@/lib/invoices/duplicate-payment-candidates', () => ({
  findDuplicatePaymentCandidatesForInvoice: (...args: unknown[]) => mockFindDupPayments(...args),
}))

const mockAppendProcessingHistory = vi.fn()
// The override is recorded by the settlement (settle-invoice-payment.test.ts).
const { mockSettleInvoicePayment } = vi.hoisted(() => ({ mockSettleInvoicePayment: vi.fn() }))
vi.mock('@/lib/invoices/settle-invoice-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/settle-invoice-payment')>()),
  settleInvoicePayment: (...args: unknown[]) => mockSettleInvoicePayment(...args),
}))

vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

const mockBookedPaymentsToLink = vi.fn()
vi.mock('@/lib/invoices/booked-payment-link', () => ({
  bookedPaymentsToLink: (...args: unknown[]) => mockBookedPaymentsToLink(...args),
}))

import { commitPendingOperation } from '../commit'

/** Queue-based supabase mock: each `from()` resolves to the next queued result. */
function queuedSupabase(results: Array<{ data?: unknown; error?: unknown }>) {
  const queue = [...results]
  const from = vi.fn(() => {
    const raw = queue.shift() ?? { data: null, error: null }
    const result = { data: raw.data ?? null, error: raw.error ?? null }
    const chain: object = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
          return () => chain
        },
      },
    )
    return chain
  })
  return { from } as never
}

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'categorize_transaction',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-05-03T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-05-03T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

const voucherCandidate = {
  transaction_id: null,
  journal_entry_id: 'je-existing',
  voucher_label: 'A2',
  entry_date: '2026-03-30',
  description: 'Inbetalning kundfaktura 2026001',
  amount: 98565,
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commit duplicate guard: categorize_transaction (reverse / book the bank line)', () => {
  it('auto-rejects (409) when a ledger voucher already books this movement', async () => {
    mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
    // claim → transaction fetch → reject update
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] }, // the gate: no posted verifikat booked from the row (#203)
      { data: null },
    ])

    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income' },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op)

    expect(mockDetectBookingDuplicate).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })

  it("keeps the proposal pending with the candidate when the app's single approval answers duplicates itself", async () => {
    mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
    // claim → transaction fetch → gate → release back to pending
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] },
      { data: null },
    ])
    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income' },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op, { duplicateReview: {} })

    expect(result.status).toBe('failed')
    expect(result.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    // Not consumed: the person answers the duplicate and approves again.
    expect(result.operation_status).toBe('pending')
    expect(result.data).toEqual({ candidate: voucherCandidate })
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })

  it('refuses a book-anyway that names another verifikat than the one detected, and keeps the proposal pending', async () => {
    mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] },
      { data: null },
    ])
    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income' },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op, {
      duplicateReview: { expectedJournalEntryId: 'je-another' },
    })

    expect(result.code).toBe('TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH')
    expect(result.operation_status).toBe('pending')
    // Nothing was dismissed: the guard held.
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })

  it('books over the candidate the person looked at, and records that dismissal to behandlingshistorik', async () => {
    mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] }, // the gate: no posted verifikat booked from the row (#203)
      { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 } },
      { data: [] },
      { data: [] },
      { data: null },
      { data: null },
      { data: [] },
      { data: [] },
      { data: [{ id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null, is_ignored: false }] },
    ])
    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income' },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op, {
      duplicateReview: { expectedJournalEntryId: 'je-existing' },
    })

    // Past the guard: neither refusal came back.
    expect(result.code).not.toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(result.code).not.toBe('TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH')
    expect(mockAppendProcessingHistory).toHaveBeenCalledTimes(1)
    const event = mockAppendProcessingHistory.mock.calls[0][0]
    expect(event).toMatchObject({
      eventType: 'BankTransactionDuplicateDismissed',
      aggregateId: 'tx-1',
      actor: { type: 'user', id: 'user-1' },
    })
    expect(event.payload).toMatchObject({ transaction_id: 'tx-1', dismissed_journal_entry_id: 'je-existing' })
  })

  it('does not enforce the guard when allow_duplicate=true, but records the dismissal to behandlingshistorik', async () => {
    mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
    // The booking proceeds past the guard (not auto-rejected); the downstream
    // booking is allowed to fail against the bare mock. Before that, the bypass
    // must leave a durable BankTransactionDuplicateDismissed record so an
    // auditor can reconstruct why the duplicate was allowed (BFNAR 2013:2 p. 9.16).
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] }, // the gate: no posted verifikat booked from the row (#203)
      { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 } },
      { data: [] }, // no fiscal period yet
      { data: [] }, // pre-FY guard: earliest-period lookup (none yet)
      { data: null }, // fiscal-period upsert
      { data: null }, // journal-entry period lookup: partial categorization path
      { data: [] }, // resolveSettlementAccount: no enabled cash accounts -> 1930
      { data: [] }, // pre-FY clamp: earliest-period lookup (none yet)
      {
        data: [{
          id: 'tx-1',
          date: '2026-03-26',
          amount: 98565,
          cash_account_id: null,
          journal_entry_id: null,
          is_ignored: false,
        }],
      }, // guarded transaction update matched
    ])

    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income', allow_duplicate: true },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op)

    // Guard not enforced: the op is not auto-rejected at the duplicate guard.
    expect(result.status).not.toBe('rejected')
    // Detection still runs once: to capture the dismissed candidate for audit.
    expect(mockDetectBookingDuplicate).toHaveBeenCalledTimes(1)
    expect(mockAppendProcessingHistory).toHaveBeenCalledTimes(1)
    const event = mockAppendProcessingHistory.mock.calls[0][0]
    expect(event).toMatchObject({
      companyId: 'company-1',
      aggregateType: 'BankTransaction',
      aggregateId: 'tx-1',
      eventType: 'BankTransactionDuplicateDismissed',
      actor: { type: 'user', id: 'user-1' },
    })
    expect(event.payload).toMatchObject({
      transaction_id: 'tx-1',
      dismissed_journal_entry_id: 'je-existing',
      via: 'allow_duplicate',
    })
  })

  describe('who the dismissal names', () => {
    const PERSON = { type: 'user' as const, userId: 'user-1' }
    const staged = (params: Record<string, unknown>) =>
      makePendingOp({
        operation_type: 'categorize_transaction',
        params: { transaction_id: 'tx-1', category: 'income', ...params },
        user_id: 'user-2',
        actor_type: 'mcp_oauth',
        actor_label: 'Claude',
      })
    const books = () => {
      const row = { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null, is_ignored: false }
      return queuedSupabase([
        { data: { id: 'op-1' } }, { data: row }, { data: [] }, { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 } },
        { data: [] }, { data: [] }, { data: null }, { data: null }, { data: [] }, { data: [] }, { data: [row] },
      ])
    }

    it('the agent that asked, beside the person who approved', async () => {
      mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
      const op = staged({ allow_duplicate: true })
      await commitPendingOperation(books(), 'user-1', 'company-1', op, { actor: PERSON })
      const event = mockAppendProcessingHistory.mock.calls[0][0]
      expect(event.actor).toEqual({ type: 'user', id: 'user-1' })
      expect(event.payload.requested_by).toEqual({ pending_operation_id: op.id, user_id: 'user-2', actor_type: 'mcp_oauth', actor_label: 'Claude' })
    })

    it('only the person when the answer was theirs', async () => {
      mockDetectBookingDuplicate.mockResolvedValue(voucherCandidate)
      await commitPendingOperation(books(), 'user-1', 'company-1', staged({}), {
        actor: PERSON,
        duplicateReview: { expectedJournalEntryId: 'je-existing' },
      })
      const event = mockAppendProcessingHistory.mock.calls[0][0]
      expect(event.actor).toEqual({ type: 'user', id: 'user-1' })
      expect(event.payload).not.toHaveProperty('requested_by')
    })
  })

  it('records no dismissal when allow_duplicate=true but no duplicate is actually present', async () => {
    mockDetectBookingDuplicate.mockResolvedValue(null)
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'tx-1', date: '2026-03-26', amount: 98565, cash_account_id: null, journal_entry_id: null } },
      { data: [] }, // the gate: no posted verifikat booked from the row (#203)
      { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 } },
      { data: [] }, // no fiscal period yet
      { data: [] }, // pre-FY guard: earliest-period lookup (none yet)
      { data: null }, // fiscal-period upsert
      { data: null }, // journal-entry period lookup: partial categorization path
      { data: [] }, // pre-FY clamp: earliest-period lookup (none yet)
      {
        data: [{
          id: 'tx-1',
          date: '2026-03-26',
          amount: 98565,
          cash_account_id: null,
          journal_entry_id: null,
          is_ignored: false,
        }],
      }, // guarded transaction update matched
    ])

    const op = makePendingOp({
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1', category: 'income', allow_duplicate: true },
    })

    await commitPendingOperation(supabase, 'user-1', 'company-1', op)

    expect(mockDetectBookingDuplicate).toHaveBeenCalledTimes(1)
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })
})

describe('commit duplicate guard: mark_invoice_paid (forward / book the payment)', () => {
  beforeEach(() => {
    mockBookedPaymentsToLink.mockResolvedValue([])
  })

  it('keeps the proposal waiting when the verifikat of a booked bank row cannot be read', async () => {
    mockFindDupPayments.mockResolvedValue([
      { id: 'tx-9', date: '2026-03-26', amount: 98565, description: null, merchant_name: null, reference: null, journal_entry_id: 'je-9', match_reason: 'already_booked', match_confidence: 0.85 },
    ])
    mockBookedPaymentsToLink.mockRejectedValue(new Error('timeout'))
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'inv-1', invoice_number: '2026001', status: 'sent', total: 98565, remaining_amount: 98565, customer: { name: 'Arcim Technology AB' } } },
      { data: null },
    ])

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', makePendingOp({
      operation_type: 'mark_invoice_paid',
      params: { invoice_id: 'inv-1', payment_date: '2026-03-30' },
    }))

    expect(result.http_status).toBe(503)
    expect(result.status).not.toBe('rejected')
    expect(mockSettleInvoicePayment).not.toHaveBeenCalled()
  })

  it('auto-rejects (409) when an unlinked bank transaction already looks like the payment', async () => {
    mockFindDupPayments.mockResolvedValue([
      { id: 'tx-9', date: '2026-03-26', amount: 98565, description: '2026001', merchant_name: null, reference: null, match_reason: 'ocr_exact', match_confidence: 0.99 },
    ])
    // claim → invoice fetch → reject update
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'inv-1', invoice_number: '2026001', status: 'sent', total: 98565, remaining_amount: 98565, customer: { name: 'Arcim Technology AB' } } },
      { data: null },
    ])

    const op = makePendingOp({
      operation_type: 'mark_invoice_paid',
      params: { invoice_id: 'inv-1', payment_date: '2026-03-30' },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op)

    expect(mockFindDupPayments).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })

  it('does not enforce the guard when allow_duplicate=true: the settlement records the override with its voucher', async () => {
    mockFindDupPayments.mockResolvedValue([
      { id: 'tx-9', date: '2026-03-26', amount: 98565, description: '2026001', merchant_name: null, reference: null, match_reason: 'ocr_exact', match_confidence: 0.99 },
    ])
    mockSettleInvoicePayment.mockResolvedValueOnce({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 98565,
      newRemaining: 0,
      journalEntryId: 'je-1',
      paidAt: '2026-03-30T12:00:00Z',
      saleJournalEntryId: null,
      warnings: [],
    })
    // claim → invoice fetch → company_settings → the invoice as settled
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'inv-1', invoice_number: '2026001', status: 'sent', total: 98565, remaining_amount: 98565, customer: { name: 'Arcim Technology AB' } } },
      { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
    ])

    const op = makePendingOp({
      operation_type: 'mark_invoice_paid',
      params: { invoice_id: 'inv-1', payment_date: '2026-03-30', allow_duplicate: true },
    })

    const result = await commitPendingOperation(supabase, 'user-1', 'company-1', op)

    // Guard not enforced: not auto-rejected at the duplicate-payment guard.
    expect(result.status).not.toBe('rejected')
    expect(mockFindDupPayments).not.toHaveBeenCalled()
    expect(mockSettleInvoicePayment.mock.calls[0][3]).toMatchObject({
      duplicateGuardBypass: { user_id: 'user-1', actor_type: 'user' },
    })
  })

  it('names the agent that approved an answered duplicate warning, and the person it acted for', async () => {
    mockSettleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 98565,
      newRemaining: 0,
      journalEntryId: 'je-1',
      paidAt: '2026-03-30T12:00:00Z',
      saleJournalEntryId: null,
      warnings: [],
    })
    const supabase = queuedSupabase([
      { data: { id: 'op-1' } },
      { data: { id: 'inv-1', invoice_number: '2026001', status: 'sent', total: 98565, remaining_amount: 98565, customer: { name: 'Arcim Technology AB' } } },
      { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
    ])
    const op = makePendingOp({
      operation_type: 'mark_invoice_paid',
      params: { invoice_id: 'inv-1', payment_date: '2026-03-30', allow_duplicate: true },
    })

    await commitPendingOperation(supabase, 'user-1', 'company-1', op, {
      commitMethod: 'api_key',
      actor: { type: 'mcp_oauth', label: 'Claude (Anthropic)' },
    })

    expect(mockSettleInvoicePayment.mock.calls[0][3]).toMatchObject({
      duplicateGuardBypass: { user_id: 'user-1', actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)' },
    })
  })
})
