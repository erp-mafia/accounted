import { describe, expect, it, vi } from 'vitest'
import { planSupplierBankMatch } from '@/lib/invoices/apply-supplier-payment'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

/**
 * The debit of a bank payment abroad (payment_orders.fx_*): 130 EUR booked on
 * 2440 at 11.30 (1 469 kr), paid under a quote of 11.0748 with a 1.50 kr fee,
 * so the bank row is 1 441.23 kr. The fee is the bank's charge (6570); the
 * rest of the difference to what 2440 carries is the kursvinst.
 */
const invoice = { total: 130, paid_amount: 0, remaining_amount: 130, currency: 'EUR', exchange_rate: 11.3, registration_journal_entry_id: 'je' }
const transaction = { amount: -1441.23, currency: 'SEK', amount_sek: null }

describe('a payment abroad settled by its own debit', () => {
  it('books the quoted fee on 6570 and only the rate difference as kursvinst', () => {
    const plan = planSupplierBankMatch({ invoice, transaction, accountingMethod: 'accrual', paymentRate: 11.0748, carriedSek: 1469, quotedFeeSek: 1.5 } as never)
    expect(plan).toMatchObject({ ok: true, plan: { newStatus: 'paid', newRemaining: 0, settledAmount: 130, bankFeeSek: 1.5 } })
    // 2440 cleared at the booked 1 469 kr; 1 439.73 kr paid the invoice: 29.27 kr gained.
    expect(plan.ok && plan.plan.booking).toMatchObject({ kind: 'clearing', paymentAmount: 1469, exchangeRateDifference: 29.27, bankFeeSek: 1.5 })
  })

  it('without a quote the whole row reads as the payment, as before', () => {
    const plan = planSupplierBankMatch({ invoice, transaction, accountingMethod: 'accrual', paymentRate: 11.0748, carriedSek: 1469 } as never)
    expect(plan.ok && plan.plan.booking).toMatchObject({ kind: 'clearing', paymentAmount: 1469, exchangeRateDifference: 27.77, bankFeeSek: 0 })
  })

  it('never takes a quoted fee as large as the row', () => {
    const plan = planSupplierBankMatch({ invoice, transaction, accountingMethod: 'accrual', paymentRate: 11.0748, carriedSek: 1469, quotedFeeSek: 1441.23 } as never)
    expect(plan.ok && plan.plan.bankFeeSek).toBe(0)
  })
})
