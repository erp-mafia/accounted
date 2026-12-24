import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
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
const PAYMENT: Asked = { side: 'supplier', invoiceId: 'si-1', currency: 'SEK', amount: 400, paymentDate: '2026-03-10', remaining: 850 }

/** Asks about a payment of 400 on an invoice that holds `rows`. */
const ask = (rows: Row[], payment: Partial<Asked> = {}, seen?: string) =>
  askSamePayment(
    createRowsMockSupabase({ supplier_invoice_payments: rows, invoice_payments: rows }).supabase as unknown as SupabaseClient,
    'company-1',
    { ...PAYMENT, ...payment },
    seen,
  )

describe('askSamePayment', () => {
  it('names the payment of the same amount and date, and what is left', async () => {
    expect(await ask([first])).toEqual({
      ok: false,
      code: 'PAYMENT_ALREADY_RECORDED',
      details: { ...RECORDED, invoice_id: 'si-1', remaining_amount: 850 },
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

  // SEK rows of a foreign invoice are read against what is left on it, which the first payment moved.
  it('takes a foreign amount that came out a cent apart for the same, and no more than that', async () => {
    expect(await ask([{ ...first, amount: 400.01 }], { currency: 'EUR' })).toMatchObject({ ok: false, details: { amount: 400.01, currency: 'EUR' } })
    expect(await ask([{ ...first, amount: 400.02 }], { currency: 'EUR' })).toEqual({ ok: true, beside: null })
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
