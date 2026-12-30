/**
 * An invoice on a bank row is booked from another copy of it while the card
 * waits (../booked-invoice-note.ts): the approval asks before anything is
 * claimed, so the proposal waits for the person's word, and what they went
 * past stays in behandlingshistorik.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const { bookedInvoice, categorize, history, rowsBookedOn, rowDuplicate } = vi.hoisted(() => ({ bookedInvoice: vi.fn(), categorize: vi.fn(), history: vi.fn(), rowsBookedOn: vi.fn(), rowDuplicate: vi.fn() }))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({ bookedInvoiceWarnings: bookedInvoice }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: history }))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeMatchedTransaction: categorize,
}))
vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()),
  resolveBookedJournalEntryIds: rowsBookedOn,
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: rowDuplicate,
}))
// Booking review rules (accounted#130): none here; the queued mock would hand their read the claim's row.
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))

import { BOOKED_MEANWHILE_NEXT } from '../booked-invoice-note'
import { commitPendingOperation, type CommitOptions } from '../commit'

const CODE = 'INVOICE_ALREADY_BOOKED'
const LINES = [
  { account_number: '5410', debit_amount: 625, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 625 },
]
const on = (voucher: string) => ({
  code: CODE, message_sv: `Fakturanummer 1042 är redan bokfört på verifikat ${voucher}.`, message_en: 'en', details: { journal_entry_id: `je-${voucher}`, voucher, matched_on: 'number' },
})
const A1 = on('A1')

const op = (named: unknown[] = []) =>
  ({
    id: 'op-1', user_id: 'user-1', company_id: 'company-1', operation_type: 'categorize_transaction', status: 'pending', title: 'Kategorisera', risk_level: 'medium',
    params: { transaction_id: 'tx-1', category: 'expense_equipment', vat_treatment: null },
    preview_data: { lines: LINES, ...(named.length > 0 ? { already_booked_invoices: named } : {}) },
  }) as unknown as PendingOperation

let queued: ReturnType<typeof createQueuedMockSupabase>
const approve = (staged: PendingOperation, options: Partial<CommitOptions> = {}) =>
  commitPendingOperation(queued.supabase as never, 'user-1', 'company-1', staged, { commitMethod: 'user_accept', actor: { type: 'user', label: 'test' }, ...options })

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  history.mockResolvedValue(undefined)
  rowsBookedOn.mockResolvedValue(new Map())
  rowDuplicate.mockResolvedValue(null)
  categorize.mockResolvedValue({ data: { transaction_id: 'tx-1', journal_entry_id: 'je-new' } })
  queued = createQueuedMockSupabase()
  queued.enqueue({ data: { id: 'op-1', updated_at: '2026-12-30T10:00:00Z' }, error: null }) // the claim
})

describe('commitPendingOperation: the row\'s invoice is booked already', () => {
  it('asks before the claim, whatever door approves: nothing is written and the proposal waits', async () => {
    bookedInvoice.mockResolvedValue([A1])
    for (const keepFixableRefusals of [true, false]) {
      expect(await approve(op(), { keepFixableRefusals })).toEqual({
        status: 'failed', error: A1.message_sv, http_status: 409, code: 'VOUCHER_NEEDS_CONFIRMATION', data: { warnings: [A1], message_en: 'en', remediation: BOOKED_MEANWHILE_NEXT }, operation_status: 'pending',
      })
    }
    expect(queued.findCalls('pending_operations', 'update')).toEqual([])
    expect(categorize).not.toHaveBeenCalled()
    expect(bookedInvoice).toHaveBeenCalledWith(expect.anything(), 'company-1', { transactionIds: ['tx-1'], documentId: null, lines: LINES }, expect.anything())
  })

  it('books once it is confirmed, and records what was confirmed', async () => {
    bookedInvoice.mockResolvedValue([A1])
    expect(await approve(op(), { acknowledgedWarnings: [CODE] })).toMatchObject({ status: 'committed', data: { journal_entry_id: 'je-new' } })
    expect(history).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        eventType: 'VoucherWarningsAcknowledged',
        payload: expect.objectContaining({ codes: [CODE], duplicate_of_journal_entry_ids: ['je-A1'], door: 'pending_approval' }),
      }),
    )
  })

  it('does not ask again about a verifikat its card names, and records that it was gone past', async () => {
    bookedInvoice.mockResolvedValue([A1])
    expect(await approve(op([A1.details]))).toMatchObject({ status: 'committed' })
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ duplicate_of_journal_entry_ids: ['je-A1'] }) }))
  })

  it('asks about another verifikat than the one on the card', async () => {
    bookedInvoice.mockResolvedValue([A1, on('A2')])
    expect(await approve(op([A1.details]))).toMatchObject({ code: 'VOUCHER_NEEDS_CONFIRMATION', data: { warnings: [on('A2')] }, operation_status: 'pending' })
    expect(categorize).not.toHaveBeenCalled()
  })

  it('leaves a row booked by hand meanwhile to the booking, which refuses it and says so', async () => {
    bookedInvoice.mockResolvedValue([A1])
    rowsBookedOn.mockResolvedValue(new Map([['tx-1', 'je-A1']]))
    categorize.mockResolvedValue({ error: 'Transaktionen är redan bokförd.', errorCode: 'TX_ALREADY_BOOKED', status: 409 })
    expect(await approve(op())).not.toMatchObject({ code: 'VOUCHER_NEEDS_CONFIRMATION' })
    expect(categorize).toHaveBeenCalled()
    expect(rowsBookedOn).toHaveBeenCalledWith(expect.anything(), 'company-1', ['tx-1'])
  })

  describe('and the row\'s own duplicate question names a verifikat too', () => {
    const DUPLICATE = { error: 'Möjlig dubblett', errorCode: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', status: 409, data: { candidate: { journal_entry_id: 'je-A1' } } }
    const inApp = { keepFixableRefusals: true, duplicateReview: {} }
    beforeEach(() => {
      bookedInvoice.mockResolvedValue([A1])
      rowDuplicate.mockResolvedValue({ journal_entry_id: 'je-A1' })
      categorize.mockResolvedValue(DUPLICATE)
      queued = createQueuedMockSupabase()
      queued.enqueue({ data: { id: 'tx-1', date: '2026-04-20', amount: -625, currency: 'SEK' }, error: null }) // the row
      queued.enqueue({ data: { id: 'op-1', updated_at: '2026-12-30T10:00:00Z' }, error: null }) // the claim
    })

    it('leaves the same verifikat to that question, which can match the row to it', async () => {
      expect(await approve(op(), inApp)).toMatchObject({ code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', operation_status: 'pending', data: DUPLICATE.data })
      expect(rowDuplicate).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: 'tx-1', date: '2026-04-20', amount: -625 }))
    })

    it('asks when that question names another verifikat, is not asked here, was answered by the agent, or could not be read', async () => {
      const asksItself = async (staged: PendingOperation, options: Partial<CommitOptions>) =>
        expect(await approve(staged, options)).toMatchObject({ code: 'VOUCHER_NEEDS_CONFIRMATION', operation_status: 'pending', data: { warnings: [A1] } })
      await asksItself(op(), { keepFixableRefusals: true })
      const allowed = op()
      ;(allowed.params as Record<string, unknown>).allow_duplicate = true
      await asksItself(allowed, inApp)
      // A samlingsverifikat's is never handed back to the person: its approval would be used up.
      await asksItself({ ...op(), operation_type: 'bulk_book_transactions', params: { tx_ids: ['tx-1'] }, preview_data: { mode: 'create_new', lines: LINES } } as unknown as PendingOperation, inApp)
      expect(rowDuplicate).not.toHaveBeenCalled()

      const row = { data: { id: 'tx-1', date: '2026-04-20', amount: -625, currency: 'SEK' }, error: null }
      rowDuplicate.mockResolvedValue({ journal_entry_id: 'je-B7' })
      await asksItself(op(), inApp)
      rowDuplicate.mockRejectedValue(new Error('timeout'))
      queued = createQueuedMockSupabase()
      queued.enqueue(row)
      await asksItself(op(), inApp)
      queued.enqueue({ data: null, error: { message: 'timeout' } })
      await asksItself(op(), inApp)
      expect(categorize).not.toHaveBeenCalled()
    })
  })

  it('records nothing for a booking no copy was found of', async () => {
    bookedInvoice.mockResolvedValue([])
    expect(await approve(op())).toMatchObject({ status: 'committed' })
    expect(history).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'VoucherWarningsAcknowledged' }))
  })
})
