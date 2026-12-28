/**
 * An inbox item converted to a supplier invoice under a VAT registration in
 * another country: the dry run, the staged proposal and its approval price
 * the same rows, whatever the Swedish rules say about the supplier. The rules
 * themselves are tested in lib/supplier-invoices/__tests__.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier, type TableMockResolver } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn(async () => null) }))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { roundOre } from '@/lib/money'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import { convertInboxItemToSupplierInvoice, stagedConversion, stagedConversionParams, type ConvertInboxItemInput } from '../inbox-convert'

const SUPPLIER = '00000000-0000-4000-8000-000000000001'
const NL = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f01'

let db: ReturnType<typeof createTableMockSupabase>
const openPeriod: TableMockResolver = (chain) =>
  chain.some((c) => c.method === 'limit') ? { data: [{ id: 'fp-1' }] } : { data: { id: 'fp-1', is_closed: false, locked_at: null } }

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    invoice_inbox_items: { data: makeInvoiceInboxItem({ id: 'item-1' }) },
    // A Dutch supplier: under the Swedish rules this would be reverse charge.
    suppliers: { data: makeSupplier({ id: SUPPLIER, name: 'Bakkerij BV', supplier_type: 'eu_business', country: 'NL' }) },
    company_settings: { data: makeCompanySettings({ accounting_method: 'accrual', vat_registered: true }) },
    fiscal_periods: openPeriod,
    chart_of_accounts: {
      data: ['2681', '2682'].map((account_number) => ({
        account_number, account_name: account_number, account_class: 2, is_active: true,
        default_vat_rate: null, default_vat_treatment: null, vat_box: null,
      })),
    },
    vat_registrations: {
      data: [{
        id: NL, country: 'NL', vat_number: 'NL123456789B01', currency: null, rates: [21, 9], valid_from: null, valid_to: null, archived_at: null,
        accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false),
      }],
    },
  })
})

const body = (overrides: Record<string, unknown> = {}): ConvertInboxItemInput =>
  CreateSupplierInvoiceSchema.parse({
    supplier_id: SUPPLIER,
    supplier_invoice_number: 'NL-1',
    invoice_date: '2026-03-01',
    due_date: '2026-03-31',
    currency: 'EUR',
    exchange_rate: 11.4523,
    vat_registration_id: NL,
    items: [{ description: 'Goods', amount: 1000, account_number: '4010' }],
    ...overrides,
  })

const convert = (input: ConvertInboxItemInput, options: Parameters<typeof convertInboxItemToSupplierInvoice>[3] = {}) =>
  convertInboxItemToSupplierInvoice(
    { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-vat-registration-test') },
    'item-1',
    input,
    { dryRun: true, withVerifikat: true, ...options },
  )
async function preview(input: ConvertInboxItemInput, options: Parameters<typeof convertInboxItemToSupplierInvoice>[3] = {}) {
  const outcome = await convert(input, options)
  if (!outcome.ok || !outcome.dryRun) throw new Error(JSON.stringify(outcome))
  return outcome.preview as Record<string, unknown> & {
    items: Array<Record<string, unknown>>
    verifikat: { lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> }
  }
}
const net = (shown: Awaited<ReturnType<typeof preview>>) =>
  Object.fromEntries(shown.verifikat.lines.map((line) => [line.account_number, roundOre(line.debit_amount - line.credit_amount)]))

const LOCAL_VAT = { '4010': 11452.3, '2682': 2404.98, '2440': -13857.28 }
const ACQUISITION = { '4010': 11452.3, '2681': -2404.98, '2682': 2404.98, '2440': -11452.3 }

describe('an inbox item under a VAT registration in another country', () => {
  it('books the VAT the Dutch supplier charged on the registration, not as Swedish reverse charge', async () => {
    const shown = await preview(body())
    expect(shown).toMatchObject({
      vat_treatment: 'foreign_registration', reverse_charge: false, vat_registration_id: NL, registration_purchase: 'local_vat',
      vat_registration_number: 'NL123456789B01',
      subtotal: 1000, vat_amount: 210, total: 1210, total_sek: 13857.28,
    })
    expect(net(shown)).toEqual(LOCAL_VAT)
  })

  it('a company outside the Swedish VAT keeps the Dutch VAT deductible, not in the cost', async () => {
    db.setTable('company_settings', { data: makeCompanySettings({ accounting_method: 'accrual', vat_registered: false }) })
    const shown = await preview(body())
    expect(shown).not.toHaveProperty('vat_registration')
    expect(net(shown)).toEqual(LOCAL_VAT)
  })

  it.each([
    ['local_vat', LOCAL_VAT],
    ['eu_acquisition', ACQUISITION],
  ] as const)('%s: what v1 stages is what the approval registers', async (registration_purchase, expected) => {
    const input = body({ registration_purchase })
    const shown = await preview(input)
    const params = JSON.parse(JSON.stringify(stagedConversionParams({ ...input, inbox_item_id: 'item-1' }, shown)))
    expect(params).toMatchObject({ vat_registration_id: NL, registration_purchase, vat_treatment: 'foreign_registration' })
    const staged = stagedConversion(params)
    if (!staged.ok) throw new Error(JSON.stringify(staged))
    expect(staged.body).not.toHaveProperty('vat_treatment')
    expect(staged.body).not.toHaveProperty('reverse_charge')
    const approved = await preview(staged.body, { approvedTotal: staged.approvedTotal })
    expect(approved).toMatchObject({ registration_purchase, subtotal: shown.subtotal, vat_amount: shown.vat_amount, total: shown.total })
    expect(approved.items.map(({ vat_rate, vat_amount, reverse_charge_rate, vat_account, self_assessed_vat_account }) =>
      ({ vat_rate, vat_amount, reverse_charge_rate, vat_account, self_assessed_vat_account }))).toEqual(
      shown.items.map(({ vat_rate, vat_amount, reverse_charge_rate, vat_account, self_assessed_vat_account }) =>
        ({ vat_rate, vat_amount, reverse_charge_rate, vat_account, self_assessed_vat_account })))
    expect(net(approved)).toEqual(expected)
  })

  it('an approval whose lines do not reach the approved total stops, its VAT counted', async () => {
    expect(await convert(body(), { approvedTotal: 1000 })).toMatchObject({ ok: false, code: 'SI_CREATE_TOTALS_MISMATCH' })
  })

  it('a rate the registration has lost since the staging is refused at the approval', async () => {
    const outcome = await convert(body({ items: [{ description: 'Goods', amount: 1000, account_number: '4010', vat_rate: 0.19 }] }))
    expect(outcome).toMatchObject({ ok: false, code: 'SI_VAT_REGISTRATION_RATE', messageSv: expect.stringContaining('19 %') })
  })

  it('the stated period is not put on a line that deducts part of its VAT', async () => {
    db.setTable('invoice_inbox_items', {
      data: makeInvoiceInboxItem({
        id: 'item-1',
        extracted_data: { invoice: { invoiceDate: '2026-03-01', servicePeriodStart: '2026-03-01', servicePeriodEnd: '2026-06-30' } } as never,
      }),
    })
    const shown = await preview(
      body({
        registration_purchase: 'local_reverse_charge',
        items: [
          { description: 'Shared', amount: 1000, account_number: '5010', reverse_charge_deduction_share: 0.5 },
          { description: 'Whole', amount: 1000, account_number: '5010' },
        ],
      }),
      { statedPeriodDefault: true },
    )
    expect(shown.items.map((item) => item.accrual_period_start)).toEqual([null, '2026-03-01'])
  })
})

describe('stagedConversion of a foreign treatment', () => {
  const staged = (overrides: Record<string, unknown>) => stagedConversion({
    inbox_item_id: 'item-1', supplier_id: SUPPLIER, supplier_invoice_number: 'NL-1', invoice_date: '2026-03-01', due_date: '2026-03-31',
    currency: 'EUR', exchange_rate: 11.4523, vat_treatment: 'foreign_registration', subtotal: 1000, vat_amount: 210, total: 1210,
    items: [{ description: 'Goods', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '4010', vat_rate: 0.21, vat_amount: 210 }],
    ...overrides,
  })

  it('is refused without the registration it belongs to', () => {
    expect(staged({})).toMatchObject({ ok: false, code: 'SI_CREATE_INVALID_INPUT' })
  })

  it('keeps the country\'s own rate, which the Swedish set does not have', () => {
    const result = staged({ vat_registration_id: NL, registration_purchase: 'local_vat' })
    expect(result.ok && result.body.items[0]).toMatchObject({ vat_rate: 0.21, vat_amount: 210 })
  })
})
