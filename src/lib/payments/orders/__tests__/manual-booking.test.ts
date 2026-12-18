import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const categorize = vi.hoisted(() => vi.fn())
vi.mock('@/lib/transactions/categorize-core', () => ({ categorizeTransaction: categorize }))

import { bookManualOrderDebit, manualPaymentBookingNote } from '../manual-booking'

const COMPANY = 'company-1'
const LOG = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never

const ORDER = {
  id: 'order-1',
  company_id: COMPANY,
  user_id: 'user-maker',
  approved_by: 'user-approver',
  purpose: 'manual',
  status: 'executed',
  amount: 25000,
  currency: 'SEK',
  payee_name: 'Anna Andersson',
  reference: 'Amortering lån',
  counter_account: '2393',
  matched_transaction_id: 'tx-1',
}

const DEBIT = { id: 'tx-1', amount: -25000, currency: 'SEK', journal_entry_id: null, is_ignored: false }

let db: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    payment_orders: { data: ORDER },
    transactions: { data: DEBIT },
  })
  categorize.mockResolvedValue({ ok: true, dryRun: false, booked: { journal_entry_id: 'je-1' } })
})

const book = () => bookManualOrderDebit(db.supabase as never, { order: { id: 'order-1', company_id: COMPANY }, transaction: { id: 'tx-1' }, log: LOG })

describe('bookManualOrderDebit', () => {
  it('books the debit against the counter account, gross, as the person who made the payment, never through a review', async () => {
    expect(await book()).toEqual({ ok: true, journalEntryId: 'je-1' })
    expect(categorize).toHaveBeenCalledWith(
      db.supabase,
      'user-maker',
      COMPANY,
      'tx-1',
      { is_business: true, category: 'expense_other', account_override: '2393', notes: 'Betalning till Anna Andersson: Amortering lån' },
      {
        onBooked: 'refuse',
        invoiceMatchIntercept: false,
        withoutReview: true,
        // Nobody chose the kontering for the next row: nothing is learnt, and the link says the system made it.
        unattended: { basis: 'system_derived', evidence: { rule_id: 'payment_order_manual_counter_account' } },
        log: LOG,
      },
    )
    // No VAT is stated: an override onto a balance-sheet account books gross.
    const input = categorize.mock.calls[0]![4] as Record<string, unknown>
    expect(input).not.toHaveProperty('vat_treatment')
    expect(input).not.toHaveProperty('vat_amount')
  })

  it('books nothing for an order that is not a manual one linked to this debit', async () => {
    for (const order of [
      { ...ORDER, purpose: 'skattekonto', counter_account: null },
      { ...ORDER, counter_account: null },
      { ...ORDER, matched_transaction_id: 'tx-other' },
      null,
    ]) {
      db.setTable('payment_orders', { data: order })
      expect(await book()).toEqual({ ok: false, reason: 'order_not_manual' })
    }
    expect(categorize).not.toHaveBeenCalled()
  })

  it('leaves a row already booked, ignored or not a debit', async () => {
    for (const tx of [{ ...DEBIT, journal_entry_id: 'je-0' }, { ...DEBIT, is_ignored: true }, { ...DEBIT, amount: 25000 }, null]) {
      db.setTable('transactions', { data: tx })
      expect(await book()).toEqual({ ok: false, reason: 'transaction_not_open' })
    }
    expect(categorize).not.toHaveBeenCalled()
  })

  it('leaves a debit of another amount or currency for a person', async () => {
    for (const tx of [{ ...DEBIT, amount: -25010 }, { ...DEBIT, currency: 'EUR' }]) {
      db.setTable('transactions', { data: tx })
      expect(await book()).toEqual({ ok: false, reason: 'amount_mismatch' })
    }
    expect(categorize).not.toHaveBeenCalled()
  })

  it("answers the categorize service's refusal (a locked period, a block) and never throws", async () => {
    categorize.mockResolvedValueOnce({ ok: false, code: 'BOOKING_REVIEW_REQUIRED' })
    expect(await book()).toEqual({ ok: false, reason: 'booking_refused', code: 'BOOKING_REVIEW_REQUIRED' })

    categorize.mockRejectedValueOnce(new Error('connection reset'))
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
  })
})

describe('manualPaymentBookingNote', () => {
  it('names the payee and the message', () => {
    expect(manualPaymentBookingNote({ payee_name: 'Utdelning Bo', reference: 'Utdelning 2026' })).toBe('Betalning till Utdelning Bo: Utdelning 2026')
  })
})

describe('bookManualOrderDebit: a failed read', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

  it('books nothing when the order cannot be read, and says the booking failed, not that the order is not manual', async () => {
    db.setTable('payment_orders', { data: null, error: TIMEOUT })
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
    expect(categorize).not.toHaveBeenCalled()
  })

  it('books nothing when the debit cannot be read, and says the booking failed, not that the row is not open', async () => {
    db.setTable('transactions', { data: null, error: TIMEOUT })
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
    expect(categorize).not.toHaveBeenCalled()
  })
})
