/**
 * The debit of an utlägg payment books exactly its claims paid
 * (lib/expenses/bank-payment-debit.ts), through the payout every utlägg
 * repayment goes through. What the payout RPC itself refuses is tested in
 * tests/pg/payment-orders-expense-payout.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const createPayoutBatchMock = vi.hoisted(() => vi.fn())
const propagateUnderlagMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/expenses/expense-claims-service', () => ({
  createPayoutBatch: (...args: unknown[]) => createPayoutBatchMock(...args),
}))
// What the check finds is tested through the detector in payout-duplicate.test.ts.
vi.mock('@/lib/expenses/payout-duplicate', () => ({
  checkPayoutDuplicate: async () => ({ ok: true, dismissed: null, unread: false }),
}))
vi.mock('@/lib/transactions/inbox-underlag', () => ({
  propagateUnderlagForBookedTransaction: (...args: unknown[]) => propagateUnderlagMock(...args),
}))

import { bookExpensePayoutOrderDebit, expensePayoutBookingNote } from '../bank-payment-debit'

const COMPANY = 'company-1'

const ORDER = {
  id: 'po-1',
  company_id: COMPANY,
  purpose: 'expense_payout',
  status: 'executed',
  amount: 1446.5,
  cash_account_id: 'acct-1',
  matched_transaction_id: 'tx-1',
  payee_name: 'Anna Berg',
  reference: 'Utlägg',
  user_id: 'user-1',
}

const TX = { id: 'tx-1', amount: -1446.5, currency: 'SEK', date: '2026-10-19', journal_entry_id: null, is_ignored: false }

let db: ReturnType<typeof createTableMockSupabase>
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  createPayoutBatchMock.mockResolvedValue({ ok: true, batch_id: 'b-1', journal_entry_id: 'je-1' })
  db = createTableMockSupabase({
    payment_orders: { data: ORDER },
    transactions: { data: TX },
    payment_order_expense_claims: { data: [{ expense_claim_id: 'c-a' }, { expense_claim_id: 'c-b' }] },
    cash_accounts: { data: { ledger_account: '1930' } },
  })
})

const book = () =>
  bookExpensePayoutOrderDebit(db.supabase as never, { order: { id: 'po-1', company_id: COMPANY }, transaction: { id: 'tx-1' }, log: log as never })

describe('bookExpensePayoutOrderDebit', () => {
  it("books the payment's claims paid against its debit, on the debit's day, from the paying account", async () => {
    expect(await book()).toEqual({ ok: true, journalEntryId: 'je-1' })
    expect(createPayoutBatchMock).toHaveBeenCalledWith(db.supabase, COMPANY, 'user-1', {
      claim_ids: ['c-a', 'c-b'],
      payout_date: '2026-10-19',
      cash_account: '1930',
      notes: 'Betald via banken till Anna Berg: Utlägg',
      transaction_id: 'tx-1',
    })
    expect(db.findCall('payment_order_expense_claims', 'eq')).toEqual(['company_id', COMPANY])
    // The row's own underlag goes onto the verifikat, as when a person books the row against the claims.
    expect(propagateUnderlagMock).toHaveBeenCalledWith(db.supabase, COMPANY, 'tx-1', 'je-1')
  })

  it.each([
    ['an order of another purpose', { payment_orders: { data: { ...ORDER, purpose: 'manual' } } }, 'order_not_expense_payout'],
    ['an order linked to another row', { payment_orders: { data: { ...ORDER, matched_transaction_id: 'tx-2' } } }, 'order_not_expense_payout'],
    ['no order', { payment_orders: { data: null } }, 'order_not_expense_payout'],
    ['a row already booked', { transactions: { data: { ...TX, journal_entry_id: 'je-0' } } }, 'transaction_not_open'],
    ['an ignored row', { transactions: { data: { ...TX, is_ignored: true } } }, 'transaction_not_open'],
    ['money in', { transactions: { data: { ...TX, amount: 1446.5 } } }, 'transaction_not_open'],
    ['a debit with a fee on it', { transactions: { data: { ...TX, amount: -1449 } } }, 'amount_mismatch'],
    ['a debit in another currency', { transactions: { data: { ...TX, currency: 'EUR' } } }, 'amount_mismatch'],
    ['an order with no claims', { payment_order_expense_claims: { data: [] } }, 'no_claims'],
    ['a paying account with no ledger account', { cash_accounts: { data: { ledger_account: null } } }, 'no_ledger_account'],
  ])('leaves %s for a person', async (_label, tables, reason) => {
    for (const [table, answer] of Object.entries(tables)) db.setTable(table, answer)
    expect(await book()).toMatchObject({ ok: false, reason })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
  })

  it('reports the refusal of the payout and leaves the row', async () => {
    createPayoutBatchMock.mockResolvedValueOnce({ ok: false, code: 'PERIOD_LOCKED' })
    expect(await book()).toEqual({ ok: false, reason: 'booking_refused', code: 'PERIOD_LOCKED' })
    expect(propagateUnderlagMock).not.toHaveBeenCalled()
  })

  it.each([
    ['the order', 'payment_orders'],
    ['the row', 'transactions'],
  ])('answers a failed read of %s as booking_failed, never as a refusal of the row', async (_label, table) => {
    db.setTable(table, { data: null, error: { message: 'boom' } })
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('never throws: a failed read leaves the row', async () => {
    db.setTable('payment_order_expense_claims', { data: null, error: { message: 'boom' } })
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
    createPayoutBatchMock.mockRejectedValueOnce(new Error('boom'))
    db.setTable('payment_order_expense_claims', { data: [{ expense_claim_id: 'c-a' }] })
    expect(await book()).toEqual({ ok: false, reason: 'booking_failed' })
    expect(log.warn).toHaveBeenCalledTimes(2)
  })
})

describe('expensePayoutBookingNote', () => {
  it('names the payee and the message', () => {
    expect(expensePayoutBookingNote({ payee_name: 'Anna Berg', reference: 'Resa' })).toBe('Betald via banken till Anna Berg: Resa')
  })
})
