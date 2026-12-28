/**
 * registrationIssueRefusal: whether a draft made under a VAT registration in
 * another country still says what the registration and the customer say when
 * it is issued, and that every door which asks what issuing refuses asks it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, makeInvoice, makeVatRegistration, vatRegistrationRow } from '@/tests/helpers'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'
import { registrationForConversion, registrationIssueRefusal } from '../registration-issue'

const NL = makeVatRegistration()

const row = (over: Record<string, unknown> = {}) => ({
  line_type: 'product',
  // numeric columns come back as numbers or text over PostgREST.
  vat_rate: '21.00',
  vat_amount: '210.00',
  revenue_account: '3110',
  vat_account: '2680',
  deduction_type: null,
  accrual_period_start: null,
  accrual_period_end: null,
  ...over,
})
const TEXT_ROW = row({ line_type: 'text', vat_rate: 0, vat_amount: 0, revenue_account: null, vat_account: null })

const draftRow = (over: Record<string, unknown> = {}) => ({
  id: 'invoice-1',
  company_id: 'company-1',
  invoice_date: '2027-01-15',
  currency: 'EUR',
  vat_treatment: 'foreign_registration',
  vat_treatment_override: 'standard',
  delivery_country: null,
  vat_registration_id: NL.vat_registration_id,
  seller_vat_number: NL.vat_number,
  customer: {
    id: 'customer-1',
    customer_type: 'eu_business',
    vat_number: 'NL811234567B01',
    vat_number_validated: true,
    country: 'NL',
  },
  items: [TEXT_ROW, row()],
  ...over,
})

interface Books {
  draft?: Record<string, unknown>
  registration?: VatRegistrationDto
  settings?: Record<string, unknown>
}
const DRAFT = makeInvoice({ id: 'invoice-1', vat_treatment: 'foreign_registration' })

function books(options: Books = {}) {
  const { supabase } = createRowsMockSupabase({
    invoices: [draftRow(options.draft)],
    company_settings: [{ company_id: 'company-1', accounting_method: 'accrual', ...options.settings }],
    vat_registrations: [vatRegistrationRow(options.registration ?? NL)],
  })
  return supabase as unknown as SupabaseClient
}
const check = (options?: Books) => registrationIssueRefusal(books(options), 'company-1', DRAFT)
const convert = (invoiceDate: string, options?: Books) =>
  registrationForConversion(books(options), 'company-1', DRAFT, invoiceDate)

const BUYER_OWES = {
  vat_treatment_override: 'reverse_charge_domestic',
  items: [row({ vat_rate: 0, vat_amount: 0, revenue_account: '3112', vat_account: null })],
}

describe('registrationIssueRefusal', () => {
  it('an invoice under the Swedish number costs no read', async () => {
    const mock = createRowsMockSupabase({ invoices: [], company_settings: [], vat_registrations: [] })
    const refusal = await registrationIssueRefusal(mock.supabase as unknown as SupabaseClient, 'company-1', makeInvoice())
    expect(refusal).toBeNull()
    expect(mock.calls).toEqual([])
  })

  it('a draft that still fits is issued, text rows and all', async () => {
    await expect(check()).resolves.toBeNull()
    await expect(check({ draft: BUYER_OWES })).resolves.toBeNull()
  })

  it('a draft saved before the number changed is refused: it would print the old one', async () => {
    await expect(check({ registration: { ...NL, vat_number: 'NL999999999B01' } })).resolves.toEqual({
      code: 'INVOICE_VAT_REGISTRATION_CHANGED',
      details: { vat_registration_id: NL.vat_registration_id, registration_country: 'NL', rows: [] },
    })
  })

  it.each([
    ['a sales account that is no longer its own', { ...NL, accounts: NL.accounts.map((a) => (a.account_number === '3110' ? { ...a, account_number: '3130' } : a)) }],
    ['a VAT account that is no longer its own', { ...NL, accounts: NL.accounts.map((a) => (a.account_number === '2680' ? { ...a, account_number: '2690' } : a)) }],
    ['a rate the country no longer has', { ...NL, rates: [22, 9] }],
  ])('names the row that books on %s', async (_label, registration) => {
    await expect(check({ registration })).resolves.toMatchObject({ code: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { rows: [2] } })
  })

  it('asks what the buyer has today, not what they had when the draft was saved', async () => {
    const customer = { ...draftRow().customer, vat_number_validated: false }
    await expect(check({ draft: { ...BUYER_OWES, customer } })).resolves.toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER',
      details: { reason: 'not_validated' },
    })
    // Local VAT asks nothing of the buyer.
    await expect(check({ draft: { customer } })).resolves.toBeNull()
  })

  it('an archived registration, or one that has ended, is refused', async () => {
    await expect(check({ registration: { ...NL, archived: true } })).resolves.toMatchObject({ code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE' })
    await expect(check({ registration: { ...NL, valid_to: '2027-01-14' } })).resolves.toMatchObject({ code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE' })
  })

  it('a company that has gone over to kontantmetoden is refused', async () => {
    await expect(check({ settings: { accounting_method: 'cash' } })).resolves.toEqual({ code: 'INVOICE_VAT_REGISTRATION_CASH_METHOD' })
  })

  it('a draft whose customer is deleted says that', async () => {
    await expect(check({ draft: { customer: null } })).resolves.toEqual({ code: 'INVOICE_CUSTOMER_MISSING' })
  })

  it('a registration that cannot be found or read stops the issue', async () => {
    await expect(check({ registration: { ...NL, vat_registration_id: 'another' } })).resolves.toMatchObject({ code: 'VAT_REGISTRATION_NOT_FOUND' })

    const { supabase, setTable } = createRowsMockSupabase({
      invoices: [draftRow()],
      company_settings: [{ company_id: 'company-1', accounting_method: 'accrual' }],
    })
    setTable('vat_registrations', { error: { message: 'connection lost' } })
    await expect(
      registrationIssueRefusal(supabase as unknown as SupabaseClient, 'company-1', makeInvoice({ id: 'invoice-1', vat_treatment: 'foreign_registration' })),
    ).resolves.toEqual({ code: 'INVOICE_VAT_REGISTRATION_UNREADABLE' })
  })
})

describe('registrationForConversion', () => {
  it('asks about the day the invoice gets, not the day of the quote', async () => {
    const registration = { ...NL, valid_to: '2027-01-31' }
    await expect(convert('2027-01-31', { registration })).resolves.toMatchObject({ refusal: null })
    await expect(convert('2027-02-01', { registration })).resolves.toMatchObject({
      refusal: { code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE', details: { invoice_date: '2027-02-01' } },
    })
  })

  it('gives the invoice the number the registration has now, not the one the quote printed', async () => {
    await expect(convert('2027-01-31', { registration: { ...NL, vat_number: 'NL999999999B01' } })).resolves.toMatchObject({
      refusal: null,
      sellerVatNumber: 'NL999999999B01',
    })
  })

  it('refuses the rest as the issue does', async () => {
    await expect(convert('2027-01-31', { registration: { ...NL, rates: [22, 9] } })).resolves.toMatchObject({
      refusal: { code: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { rows: [2] } },
    })
  })

  it('a quote under the Swedish number has no other number and costs no read', async () => {
    const mock = createRowsMockSupabase({ invoices: [], company_settings: [], vat_registrations: [] })
    await expect(
      registrationForConversion(mock.supabase as unknown as SupabaseClient, 'company-1', makeInvoice(), '2027-01-31'),
    ).resolves.toMatchObject({ refusal: null, sellerVatNumber: null })
    expect(mock.calls).toEqual([])
  })
})

describe('the issue doors', () => {
  const SRC = path.resolve(__dirname, '../../..')
  /** The files that ask issuable without this check, and why that is right. */
  const WITHOUT: Record<string, string> = {
    'lib/invoices/issuable.ts': 'issuable itself, which reads no database',
    'lib/invoices/editor/pre-issue-refusal.ts': "the form: it asks the registration's rules as they stand (registrationProblem)",
    'lib/invoices/recurring-schedule-service.ts': 'a schedule has no VAT registration to give its invoices',
  }

  function sourceFiles(dir: string, found: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) sourceFiles(full, found)
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) found.push(full)
    }
    return found
  }

  it('ask it beside issuable, so a draft that no longer fits its registration takes no number', () => {
    const asks = sourceFiles(SRC)
      .map((file) => ({ file: path.relative(SRC, file).split(path.sep).join('/'), source: fs.readFileSync(file, 'utf8') }))
      .filter(({ source }) => /\bissuable\(/.test(source))
    expect(asks.length).toBeGreaterThan(Object.keys(WITHOUT).length)
    expect(asks.filter(({ source }) => !/\bregistrationIssueRefusal\(/.test(source)).map(({ file }) => file).sort()).toEqual(
      Object.keys(WITHOUT).sort(),
    )
  })
})
