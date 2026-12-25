/**
 * An invoice made under a VAT registration in another country, as the shared
 * builder stores it: that country's rates, the registration's number and
 * accounts, no ruta. The kinds of sale and their refusals are
 * registration-vat-rules.test.ts; here is what the builder adds, and that an
 * invoice under the Swedish number is written as before.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  createRowsMockSupabase,
  makeCustomer,
  makeVatRegistration,
  vatRegistrationChart,
  vatRegistrationRow,
} from '@/tests/helpers'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import type { InvoiceVatOverride } from '@/lib/invoices/invoice-vat-override'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'
import type { Customer, InvoiceDocumentType } from '@/types'

const NL = makeVatRegistration()
const dutchBuyer = makeCustomer({
  customer_type: 'eu_business',
  country: 'NL',
  vat_number: 'NL811234567B01',
  vat_number_validated: true,
})
const goods = { description: 'Hundfoder 12 kg', quantity: 10, unit: 'st', unit_price: 100 }

interface Options {
  registration?: VatRegistrationDto
  existing?: InvoiceVatOverride
  documentType?: InvoiceDocumentType
  settings?: Record<string, unknown>
  chart?: Record<string, unknown>[]
  articles?: Record<string, unknown>[]
}

function database({ registration = NL, settings, chart, articles = [] }: Options = {}) {
  const swedish = { account_number: '3001', account_name: 'Försäljning', company_id: 'company-1', is_active: true, default_vat_treatment: null }
  return createRowsMockSupabase({
    company_settings: [{ company_id: 'company-1', vat_registered: true, accounting_method: 'accrual', fiscal_year_start_month: 1, ...settings }],
    vat_registrations: [vatRegistrationRow(registration)],
    chart_of_accounts: chart ?? [...vatRegistrationChart(registration), swedish],
    articles,
  })
}

async function build(input: Partial<InvoiceWriteInput> & Pick<InvoiceWriteInput, 'items'>, options: Options = {}, customer: Customer = dutchBuyer) {
  const mock = database(options)
  const result = await buildInvoiceWriteData({
    supabase: mock.supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    customer,
    documentType: options.documentType ?? 'invoice',
    input: {
      customer_id: customer.id,
      invoice_date: '2027-01-15',
      due_date: '2027-02-14',
      currency: 'EUR',
      ...input,
    } as InvoiceWriteInput,
    existingVatOverride: options.existing,
  })
  return { result, read: (table: string) => mock.findCalls(table, 'select').length }
}

const under = { vat_registration_id: NL.vat_registration_id }

describe('buildInvoiceWriteData: under a VAT registration in another country', () => {
  it("writes the country's VAT, the registration's number and its accounts on each row, and no ruta", async () => {
    const { result } = await build({
      ...under,
      vat_treatment: 'standard',
      items: [
        { ...goods },
        { ...goods, quantity: 1, vat_rate: 9 },
        { line_type: 'text', description: 'Levereras från lagret i Venlo', quantity: 0, unit: '', unit_price: 0 },
      ],
    })
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'foreign_registration',
      vat_treatment_override: 'standard',
      delivery_country: null,
      moms_ruta: null,
      reverse_charge_text: null,
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
      subtotal: 1100,
      vat_amount: 219,
      total: 1319,
    })
    expect(result.items.map(({ vat_rate, vat_amount, revenue_account, vat_account }) => ({ vat_rate, vat_amount, revenue_account, vat_account }))).toEqual([
      { vat_rate: 21, vat_amount: 210, revenue_account: '3110', vat_account: '2680' },
      { vat_rate: 9, vat_amount: 9, revenue_account: '3111', vat_account: '2680' },
      { vat_rate: 0, vat_amount: 0, revenue_account: null, vat_account: null },
    ])
  })

  it('buyer owes the VAT: 0 %, the notice in Dutch and English, the account for that sale', async () => {
    const { result } = await build({ ...under, vat_treatment: 'reverse_charge_domestic', currency: 'SEK', items: [{ ...goods }] })
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'foreign_registration',
      vat_treatment_override: 'reverse_charge_domestic',
      vat_amount: 0,
      reverse_charge_text: expect.stringMatching(/^Btw verlegd \/ Reverse charge/),
    })
    expect(result.items[0]).toMatchObject({ vat_rate: 0, revenue_account: '3112', vat_account: null })
    expect(result.warnings).toEqual([])
  })

  it('stores the kind of sale the destination implied, so a reader needs no registration to name it', async () => {
    const { result } = await build({ ...under, delivery_country: 'NO', items: [{ ...goods }] })
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.invoiceFields).toMatchObject({ vat_treatment_override: 'export', delivery_country: 'NO' })
    expect(result.items[0]).toMatchObject({ revenue_account: '3114' })
  })

  it('warns, and still writes, when local VAT goes to a buyer that likely owes it', async () => {
    const { result } = await build({ ...under, vat_treatment: 'standard', items: [{ ...goods }] })
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.warnings.map(({ code }) => code)).toEqual(['LOCAL_VAT_TO_BUYER_REGISTERED_THERE'])
  })

  it('quotes and proformas can be made under it too', async () => {
    for (const documentType of ['quote', 'proforma'] as const) {
      const { result } = await build({ ...under, vat_treatment: 'standard', items: [{ ...goods }] }, { documentType })
      expect(result).toMatchObject({ ok: true, invoiceFields: { seller_vat_number: 'NL123456789B13' } })
    }
  })

  it("replaces an article's Swedish sales account, and refuses one that is no sale", async () => {
    const { result } = await build({ ...under, vat_treatment: 'standard', items: [{ ...goods, revenue_account: '3001' }] })
    expect(result).toMatchObject({ ok: true, items: [{ revenue_account: '3110' }] })
    const deposit = await build({ ...under, vat_treatment: 'export', delivery_country: 'NO', items: [{ ...goods, vat_rate: 0, revenue_account: '2420' }] })
    expect(deposit.result).toMatchObject({ ok: false, code: 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED', details: { reason: 'account', rows: [1] } })
  })

  it("keeps the registration's account on an article's row, also one Swedish sales of articles use", async () => {
    // 3041 is the Swedish account of services at 25 %: without the registration it is derived again for the rate.
    const registration = {
      ...NL,
      accounts: NL.accounts.map((account) => (account.account_number === '3110' ? { ...account, account_number: '3041' } : account)),
    }
    const article = { id: '6f1d0000-0000-4000-8000-0000000000a1', company_id: 'company-1', article_number: 'A-1', type: 'service', revenue_account: null }
    const { result } = await build(
      { ...under, vat_treatment: 'standard', items: [{ ...goods, article_id: article.id }] },
      { registration, articles: [article] },
    )
    expect(result).toMatchObject({ ok: true, items: [{ article_id: article.id, vat_rate: 21, revenue_account: '3041', vat_account: '2680' }] })
  })

  it('tells a sale to a private person in another EU country where its VAT belongs, by the country the invoice states', async () => {
    const consumer = makeCustomer({ customer_type: 'individual', country: 'NL', vat_number: null })
    const sale = { ...under, vat_treatment: 'standard' as const, items: [{ ...goods }] }
    const codes = async (input: Partial<InvoiceWriteInput>) => {
      const { result } = await build({ ...sale, ...input }, {}, consumer)
      if (!result.ok) throw new Error(JSON.stringify(result))
      return result.warnings.map(({ code }) => code)
    }
    expect(await codes({})).toEqual([])
    expect(await codes({ delivery_country: 'PL' })).toEqual(['LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY'])
  })

  it.each([
    ['a Swedish rate', { vat_treatment: 'standard' as const, items: [{ ...goods, vat_rate: 25 }] }, {}, 'INVOICE_CREATE_VAT_RULE_VIOLATION'],
    ['VAT on a sale the buyer owes it for', { vat_treatment: 'reverse_charge_domestic' as const, items: [{ ...goods, vat_rate: 21 }] }, {}, 'INVOICE_CREATE_VAT_RULE_VIOLATION'],
    ['no kind of sale', { items: [{ ...goods }] }, {}, 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED'],
    ['the VAT in kronor', { vat_treatment: 'standard' as const, currency: 'SEK' as const, items: [{ ...goods }] }, {}, 'INVOICE_VAT_REGISTRATION_CURRENCY'],
    ['kontantmetoden', { vat_treatment: 'standard' as const, items: [{ ...goods }] }, { settings: { accounting_method: 'cash' } }, 'INVOICE_VAT_REGISTRATION_CASH_METHOD'],
    ['a seller outside the VAT register', { vat_treatment: 'standard' as const, items: [{ ...goods }] }, { settings: { vat_registered: false } }, 'INVOICE_VAT_TREATMENT_NOT_VAT_REGISTERED'],
    ['an archived registration', { vat_treatment: 'standard' as const, items: [{ ...goods }] }, { registration: { ...NL, archived: true } }, 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'],
    ["another company's registration", { vat_registration_id: '6f1d0000-0000-4000-8000-0000000000ff', vat_treatment: 'standard' as const, items: [{ ...goods }] }, {}, 'VAT_REGISTRATION_NOT_FOUND'],
    [
      'an account the registration lacks',
      { vat_treatment: 'standard' as const, items: [{ ...goods }] },
      { registration: { ...NL, accounts: NL.accounts.filter(({ purpose }) => purpose !== 'output_vat') } },
      'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING',
    ],
    [
      'an account that is no longer active',
      { vat_treatment: 'standard' as const, items: [{ ...goods }] },
      { chart: vatRegistrationChart().map((row) => (row.account_number === '2680' ? { ...row, is_active: false } : row)) },
      'INVOICE_CREATE_REVENUE_ACCOUNT_INVALID',
    ],
  ])('refuses %s', async (_label, input, options, code) => {
    const { result } = await build({ ...under, ...input }, options as Options)
    expect(result).toMatchObject({ ok: false, code })
  })

  it('names the account that is missing by what it is for', async () => {
    const registration = { ...NL, accounts: NL.accounts.filter(({ account_number }) => account_number !== '3111') }
    const { result } = await build({ ...under, vat_treatment: 'standard', items: [{ ...goods, vat_rate: 9 }] }, { registration })
    expect(result).toMatchObject({ ok: false, details: { registration_country: 'NL', purpose: 'sales_local', rate: 9 } })
  })
})

describe('buildInvoiceWriteData: an edit of a draft and its registration', () => {
  const existing: InvoiceVatOverride = { vat_treatment: 'standard', delivery_country: null, ...under }

  it('keeps the registration and the kind of sale an edit does not mention, and takes the number it has now', async () => {
    const moved = { ...NL, vat_number: 'NL999999999B01' }
    const { result } = await build({ items: [{ ...goods, revenue_account: '3110' }] }, { existing, registration: moved })
    expect(result).toMatchObject({
      ok: true,
      invoiceFields: { vat_registration_id: NL.vat_registration_id, vat_treatment_override: 'standard', seller_vat_number: 'NL999999999B01' },
    })
  })

  it('another kind of sale keeps the registration and moves the rows', async () => {
    const { result } = await build(
      { vat_treatment: 'reverse_charge_domestic', items: [{ ...goods, vat_rate: 0, revenue_account: '3110' }] },
      { existing },
    )
    expect(result).toMatchObject({ ok: true, invoiceFields: under, items: [{ revenue_account: '3112', vat_account: null }] })
  })

  it('taking it off clears both columns and the accounts of the registration, and the customer decides again', async () => {
    const { result } = await build(
      { vat_registration_id: null, currency: 'SEK', items: [{ ...goods, vat_rate: 0, revenue_account: '3110' }] },
      { existing },
    )
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.invoiceFields).toMatchObject({
      vat_registration_id: null,
      seller_vat_number: null,
      vat_treatment: 'reverse_charge',
      vat_treatment_override: null,
      moms_ruta: '39',
    })
    expect(result.items[0]).toMatchObject({ revenue_account: null })
    expect(result.items[0]).not.toHaveProperty('vat_account')
  })
})

describe('buildInvoiceWriteData: the Swedish number', () => {
  const swedishBuyer = makeCustomer({ customer_type: 'swedish_business', country: 'SE', vat_number: 'SE556677889901' })

  it('reads no registration and names none of the columns', async () => {
    const { result, read } = await build({ currency: 'SEK', items: [{ ...goods }] }, {}, swedishBuyer)
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(read('vat_registrations')).toBe(0)
    expect(result.invoiceFields).not.toHaveProperty('vat_registration_id')
    expect(result.invoiceFields).not.toHaveProperty('seller_vat_number')
    expect(result.items[0]).not.toHaveProperty('vat_account')
    expect(result.invoiceFields).toMatchObject({ vat_treatment: 'standard_25', moms_ruta: '05' })
  })

  it("refuses a row on a registration's sales account: the sale would be in no declaration", async () => {
    const { result } = await build({ currency: 'SEK', items: [{ ...goods, revenue_account: '3110' }] }, {}, swedishBuyer)
    expect(result).toEqual({ ok: false, code: 'INVOICE_LINE_ACCOUNT_IN_VAT_REGISTRATION', details: { accounts: ['3110'] } })
  })
})
