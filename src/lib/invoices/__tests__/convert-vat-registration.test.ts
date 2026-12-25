/**
 * A quote made under a VAT registration in another country becomes an invoice
 * under the same one, dated today: refused before anything is written when the
 * registration or the buyer no longer supports it, and else with the kind of
 * sale and the accounts the quote was saved with, and the number the
 * registration has now.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, makeVatRegistration, vatRegistrationRow } from '@/tests/helpers'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: vi.fn(async () => ({ rate: 11.4523, date: '2027-01-14' })),
}))

import { convertToInvoice } from '../convert-to-invoice'

const NL = makeVatRegistration()

const quote = {
  id: 'quote-1',
  company_id: 'company-1',
  document_type: 'quote',
  status: 'sent',
  quote_status: 'open',
  invoice_number: 'OF-003',
  invoice_date: '2026-12-15',
  due_date: '2027-01-31',
  valid_until: '2027-01-31',
  customer_id: 'customer-1',
  currency: 'EUR',
  exchange_rate: 11.3,
  exchange_rate_date: '2026-12-15',
  subtotal: 1000,
  vat_amount: 210,
  total: 1210,
  vat_treatment: 'foreign_registration',
  vat_treatment_override: 'standard',
  vat_rate: 21,
  moms_ruta: null,
  reverse_charge_text: null,
  delivery_country: null,
  vat_registration_id: NL.vat_registration_id,
  seller_vat_number: NL.vat_number,
  notes: null,
  items: [
    {
      sort_order: 0,
      line_type: 'product',
      description: 'Hundfoder 12 kg',
      quantity: 10,
      unit: 'st',
      unit_price: 100,
      line_total: 1000,
      vat_rate: 21,
      vat_amount: 210,
      revenue_account: '3110',
      vat_account: '2680',
    },
  ],
  customer: { id: 'customer-1', customer_type: 'eu_business', vat_number: 'NL811234567B01', vat_number_validated: true, country: 'NL', default_payment_terms: 30 },
}

function convert(registration: VatRegistrationDto = NL, part?: { percent: number }) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const mock = createRowsMockSupabase(
    {
      invoices: [quote],
      invoice_items: [],
      sales_orders: [],
      company_settings: [{ company_id: 'company-1', accounting_method: 'accrual', default_payment_terms: 30 }],
      vat_registrations: [vatRegistrationRow(registration)],
    },
    writes,
  )
  mock.setTable('rpc:generate_invoice_number', { data: '1001' })
  return {
    result: convertToInvoice({
      supabase: mock.supabase as unknown as SupabaseClient,
      userId: 'user-1',
      companyId: 'company-1',
      sourceId: 'quote-1',
      part,
    }),
    writes,
    rpc: mock.supabase.rpc,
  }
}

describe('convertToInvoice: a quote under a VAT registration in another country', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-15T10:00:00Z') })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('takes the registration, the number and the accounts with it, at the rate of today', async () => {
    const { result, writes } = convert()
    expect(await result).toMatchObject({ ok: true })
    expect(writes.find(({ table, method }) => table === 'invoices' && method === 'insert')?.row).toMatchObject({
      invoice_date: '2027-01-15',
      exchange_rate: 11.4523,
      vat_treatment: 'foreign_registration',
      vat_treatment_override: 'standard',
      moms_ruta: null,
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
    })
    expect(writes.find(({ table, method }) => table === 'invoice_items' && method === 'insert')?.row).toEqual([
      expect.objectContaining({ vat_rate: 21, revenue_account: '3110', vat_account: '2680' }),
    ])
  })

  it('a part of the quote books its share on the same accounts', async () => {
    const { result, writes } = convert(NL, { percent: 50 })
    expect(await result).toMatchObject({ ok: true })
    expect(writes.find(({ table, method }) => table === 'invoice_items' && method === 'insert')?.row).toEqual([
      expect.objectContaining({ line_total: 500, vat_amount: 105, revenue_account: '3110', vat_account: '2680' }),
    ])
  })

  it('a quote sent before the number was corrected becomes an invoice with the right one', async () => {
    const { result, writes } = convert({ ...NL, vat_number: 'NL999999999B01' })
    expect(await result).toMatchObject({ ok: true })
    expect(writes.find(({ table, method }) => table === 'invoices' && method === 'insert')?.row).toMatchObject({
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL999999999B01',
    })
  })

  it.each([
    ['has ended since', { ...NL, valid_to: '2027-01-14' }, 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'],
    ['has another rate now', { ...NL, rates: [22, 9] }, 'INVOICE_VAT_REGISTRATION_CHANGED'],
  ])('writes nothing and uses no number when the registration %s', async (_label, registration, code) => {
    const { result, writes, rpc } = convert(registration)
    expect(await result).toMatchObject({ ok: false, code: 'INVOICE_CONVERT_REFUSED', refusal: { code } })
    expect(writes).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })
})
