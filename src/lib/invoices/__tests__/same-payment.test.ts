import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { paidOfClearedSek } from '@/lib/bookkeeping/ledger-carried-sek'
import { askSamePayment } from '../same-payment'

type Row = Record<string, unknown>
type Asked = Parameters<typeof askSamePayment>[2]

const first: Row = {
  company_id: 'company-1',
  supplier_invoice_id: 'si-1',
  payment_date: '2026-03-10',
  amount: 400,
  created_at: '2026-03-10T09:00:00Z',
  journal_entry: { id: 'je-1', status: 'posted', voucher_series: 'E', voucher_number: 7 },
}
const RECORDED = {
  journal_entry_id: 'je-1',
  voucher: 'E7',
  payment_date: '2026-03-10',
  amount: 400,
  currency: 'SEK',
  recorded_at: '2026-03-10T09:00:00Z',
}
const PAYMENT: Asked = { side: 'supplier', invoiceId: 'si-1', currency: 'SEK', amount: 400, paymentDate: '2026-03-10' }

/** Asks about a payment of 400 on an invoice that holds `rows`. */
const ask = (rows: Row[], payment: Partial<Asked> = {}, seen?: string) =>
  askSamePayment(
    createRowsMockSupabase({ supplier_invoice_payments: rows, invoice_payments: rows }).supabase as unknown as SupabaseClient,
    'company-1',
    { ...PAYMENT, ...payment },
    seen,
  )

describe('askSamePayment', () => {
  it('names the payment of the same amount and date', async () => {
    expect(await ask([first])).toEqual({
      ok: false,
      code: 'PAYMENT_ALREADY_RECORDED',
      details: { ...RECORDED, invoice_id: 'si-1' },
    })
  })

  it('lets another one through beside the payment that is named, and hands that one back', async () => {
    expect(await ask([first], {}, 'je-1')).toEqual({ ok: true, beside: RECORDED })
    expect(await ask([first], {}, 'je-other')).toMatchObject({ ok: false, details: { journal_entry_id: 'je-1' } })
  })

  it('asks about the newest: a second payment whose own answer was lost still names the first', async () => {
    const second = { ...first, created_at: '2026-03-10T09:05:00Z', journal_entry: { id: 'je-2', status: 'posted', voucher_series: 'E', voucher_number: 8 } }
    for (const rows of [[first, second], [second, first]]) {
      expect(await ask(rows, {}, 'je-1')).toMatchObject({ ok: false, details: { journal_entry_id: 'je-2', voucher: 'E8' } })
      expect(await ask(rows, {}, 'je-2')).toMatchObject({ ok: true, beside: { journal_entry_id: 'je-2' } })
    }
  })

  it.each([
    ['another amount', { amount: 450 }],
    ['an amount an öre away', { amount: 400.01 }],
    ['another date', { payment_date: '2026-03-11' }],
    ['another invoice', { supplier_invoice_id: 'si-2' }],
    ['another company', { company_id: 'company-2' }],
    ['a verifikat that was reversed', { journal_entry: { id: 'je-1', status: 'reversed', voucher_series: 'E', voucher_number: 7 } }],
    ['no verifikat', { journal_entry: null }],
  ])('has nothing to ask about a payment with %s', async (_label, over) => {
    expect(await ask([{ ...first, ...over }])).toEqual({ ok: true, beside: null })
  })

  // 3 000 kr on an invoice of 1 000 EUR booked at 11,50: 50 kr of it is interest, so 1510 went down by 2 950.
  it('knows the rows of a payment in another currency, though they come out as another amount the second time', async () => {
    const rows = [
      { account_number: '1930', debit_amount: 3000, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 2950 },
      { account_number: '8313', debit_amount: 0, credit_amount: 50 },
    ]
    const paid = (remaining: number, carried: number) => paidOfClearedSek({ sek: 3000, remaining, carried, rate: 11.5 })
    const amount = paid(1000, 11_500)
    const again = paid(1000 - amount, 11_500 - 2950)
    expect([amount, again]).toEqual([260.87, 259.34])

    const held = { ...first, invoice_id: 'inv-1', amount, journal_entry: { ...(first.journal_entry as Row), lines: rows } }
    const sent: Partial<Asked> = { side: 'customer', invoiceId: 'inv-1', currency: 'EUR', amount: again, lines: rows }
    expect(await ask([held], sent)).toMatchObject({ ok: false, details: { journal_entry_id: 'je-1', amount: 260.87, currency: 'EUR' } })
    // Other kronor is another payment, whatever amount they come out as.
    expect(await ask([held], { ...sent, amount, lines: [{ debit_amount: 3000.01, credit_amount: 0 }] })).toEqual({ ok: true, beside: null })
  })

  it('goes by the amount when the rows are in the invoice\'s own kronor', async () => {
    const held = { ...first, invoice_id: 'inv-1', journal_entry: { ...(first.journal_entry as Row), lines: [{ debit_amount: 1000 }] } }
    const sent: Partial<Asked> = { side: 'customer', invoiceId: 'inv-1', lines: [{ debit_amount: 400 }] }
    expect(await ask([held], sent)).toMatchObject({ ok: false, details: { amount: 400 } })
  })

  it('reads a customer invoice from its own payments, and a refund, whose row is negative, without its sign', async () => {
    const refund = { ...first, supplier_invoice_id: undefined, invoice_id: 'cn-1', amount: -400 }
    expect(await ask([refund], { side: 'customer', invoiceId: 'cn-1' })).toMatchObject({
      ok: false,
      details: { journal_entry_id: 'je-1', amount: 400, invoice_id: 'cn-1' },
    })
  })

  it('throws when the payments cannot be read: that is not "none"', async () => {
    const { supabase } = createTableMockSupabase({ supplier_invoice_payments: { data: null, error: { message: 'statement timeout', code: '57014' } } })
    await expect(askSamePayment(supabase as unknown as SupabaseClient, 'company-1', PAYMENT, undefined)).rejects.toThrow()
  })
})
