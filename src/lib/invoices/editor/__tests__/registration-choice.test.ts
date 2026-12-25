/**
 * The editor's VAT registration field: what it states, what it offers, and
 * that the form refuses and books what the save refuses and books.
 */
import { describe, expect, it } from 'vitest'
import { makeVatRegistration } from '@/tests/helpers'
import type { RegistrationSale, RegistrationSalePurpose } from '../../registration-vat-rules'
import type { VatTreatmentCustomer } from '../../vat-rules'
import {
  accountsInRegistrations,
  offeredRegistrations,
  pickedRegistration,
  registrationBookedRows,
  registrationChoiceFor,
  registrationChoiceOf,
  registrationDestinations,
  registrationProblem,
  registrationRowChoices,
  registrationRowProblem,
  registrationStatement,
  shownRegistrationAccount,
  type RegistrationChoice,
  type RegistrationFormRow,
} from '../registration-choice'

const NL = makeVatRegistration()
const dutch: VatTreatmentCustomer & { id: string } = {
  id: 'dutch',
  customer_type: 'eu_business',
  country: 'NL',
  vat_number: 'NL811234567B01',
  vat_number_validated: true,
}
const swedish: VatTreatmentCustomer & { id: string } = {
  id: 'swedish',
  customer_type: 'swedish_business',
  country: 'SE',
  vat_number: 'SE556677889901',
  vat_number_validated: false,
}
const choice = (over: Partial<RegistrationChoice> = {}): RegistrationChoice => ({
  vat_registration_id: NL.vat_registration_id,
  customer_id: 'dutch',
  purpose: 'sales_local',
  delivery_country: null,
  ...over,
})
const sale = (purpose: RegistrationSalePurpose = 'sales_local', registration = NL): RegistrationSale => ({ registration, purpose })

describe('the choice', () => {
  it('starts from what the customer card suggests, and before a customer from the VAT of the country', () => {
    expect(pickedRegistration(NL, dutch)).toEqual(choice({ purpose: 'sales_reverse_charge' }))
    expect(pickedRegistration(NL, swedish)).toEqual(choice({ customer_id: 'swedish' }))
    expect(pickedRegistration(NL, null)).toEqual(choice({ customer_id: '' }))
  })

  it('keeps the number for another customer and starts the kind of sale over', () => {
    const toGermany = choice({ purpose: 'sales_eu', delivery_country: 'DE' })
    expect(registrationChoiceFor(toGermany, NL, dutch)).toBe(toGermany)
    expect(registrationChoiceFor(toGermany, NL, null)).toBe(toGermany)
    expect(registrationChoiceFor(toGermany, NL, swedish)).toEqual(choice({ customer_id: 'swedish' }))
  })

  it('comes back from a saved draft as it was stated', () => {
    for (const each of [
      choice(),
      choice({ purpose: 'sales_reverse_charge' }),
      choice({ purpose: 'sales_eu', delivery_country: 'SE' }),
      choice({ purpose: 'sales_export', delivery_country: 'NO' }),
    ]) {
      expect(registrationChoiceOf({ customer_id: 'dutch', vat_statement: registrationStatement(each) })).toEqual(each)
    }
    expect(registrationChoiceOf({ customer_id: 'dutch', vat_statement: null })).toBeNull()
    expect(
      registrationChoiceOf({ customer_id: 'dutch', vat_statement: { vat_treatment: 'export', delivery_country: 'NO', vat_registration_id: null } }),
    ).toBeNull()
  })
})

describe('what the field offers', () => {
  it('the live registrations, and an archived one only on the invoice that has it', () => {
    const old = makeVatRegistration({ vat_registration_id: 'old', archived: true })
    expect(offeredRegistrations([NL, old], null)).toEqual([NL])
    expect(offeredRegistrations([NL, old], choice({ vat_registration_id: 'old' }))).toEqual([NL, old])
  })

  it('the countries goods of that kind can go to', () => {
    const countries = ['NL', 'DE', 'SE', 'NO', 'GB', 'XI'].map((code) => ({ code }))
    expect(registrationDestinations('sales_eu', 'NL', countries).map(({ code }) => code)).toEqual(['DE', 'SE', 'XI'])
    expect(registrationDestinations('sales_export', 'NL', countries).map(({ code }) => code)).toEqual(['NO', 'GB'])
    expect(registrationDestinations('sales_export', 'NO', countries).map(({ code }) => code)).toEqual(['NL', 'DE', 'SE', 'GB', 'XI'])
  })
})

describe('registrationProblem', () => {
  const form = (over: Partial<Parameters<typeof registrationProblem>[2]> = {}) => ({
    customer: dutch,
    invoiceDate: '2027-01-15',
    currency: 'EUR',
    cashMethod: false,
    defaultRate: 21,
    items: [{ vat_rate: 21 }],
    ...over,
  })

  it('nothing when the save would take it, also while the customer and the date are missing', () => {
    expect(registrationProblem(sale(), choice(), form())).toBeNull()
    expect(registrationProblem(sale(), choice(), form({ customer: null, invoiceDate: '' }))).toBeNull()
    expect(registrationProblem(sale('sales_reverse_charge'), choice({ purpose: 'sales_reverse_charge' }), form({ currency: 'SEK', items: [{ vat_rate: 0 }] }))).toBeNull()
  })

  it.each([
    ['kontantmetoden', sale(), choice(), { cashMethod: true }, 'INVOICE_VAT_REGISTRATION_CASH_METHOD'],
    ['a buyer without a Dutch number', sale('sales_reverse_charge'), choice({ purpose: 'sales_reverse_charge' }), { customer: swedish, items: [{ vat_rate: 0 }] }, 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER'],
    ['no destination', sale('sales_export'), choice({ purpose: 'sales_export' }), { items: [{ vat_rate: 0 }] }, 'INVOICE_VAT_REGISTRATION_DELIVERY_COUNTRY'],
    ['the VAT in kronor', sale(), choice(), { currency: 'SEK' }, 'INVOICE_VAT_REGISTRATION_CURRENCY'],
    ['a ROT row', sale(), choice(), { items: [{ vat_rate: 21, deduction_type: 'rot' }] }, 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED'],
    ['a rate without an account', sale('sales_local', { ...NL, accounts: [] }), choice(), {}, 'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING'],
  ])('says what the save would refuse: %s', (_label, each, stated, over, code) => {
    expect(registrationProblem(each, stated, form(over))).toMatchObject({ code })
  })

  it.each([
    ['deduction', { deduction_type: 'rot' }],
    ['accrual', { accrual_period_start: '2027-01-01', accrual_period_end: '2027-12-31' }],
    ['account', { revenue_account: '2990' }],
  ])('names the rows that carry what it cannot hold, text rows counted: %s', (reason, over) => {
    const items: RegistrationFormRow[] = [{ line_type: 'text', vat_rate: 0 }, { vat_rate: 21, ...over }, { vat_rate: 21 }, { vat_rate: 21, ...over }]
    const refusal = registrationProblem(sale(), choice(), form({ items }))
    expect(refusal && registrationRowProblem(refusal)).toEqual({ reason, rows: [2, 4] })
  })

  it('takes nothing off a row for any other refusal', () => {
    const refusal = registrationProblem(sale(), choice(), form({ currency: 'SEK' }))
    expect(refusal && registrationRowProblem(refusal)).toBeNull()
  })
})

describe('the accounts the form shows and the confirm books', () => {
  const extra = {
    ...NL,
    accounts: [...NL.accounts, { account_number: '3120', account_name: 'Webbutik NL', purpose: 'sales_local' as const, rate: 21, is_default: false }],
  }

  it('a row shows an account only when it was picked instead of the automatic one', () => {
    expect(shownRegistrationAccount(sale('sales_local', extra), 21, '3120')).toBe('3120')
    expect(shownRegistrationAccount(sale('sales_local', extra), 21, '3110')).toBeNull()
    // The saved row does not book on it, so the form does not show it.
    expect(shownRegistrationAccount(sale('sales_local', extra), 21, '3001')).toBeNull()
  })

  it('offers the accounts of the kind of sale and the rate', () => {
    expect(registrationRowChoices(sale('sales_local', extra), 21)).toEqual(['3110', '3120'])
    expect(registrationRowChoices(sale('sales_local', extra), 9)).toEqual(['3111'])
    expect(registrationRowChoices(sale('sales_export', extra), 0)).toEqual(['3114'])
  })

  it('gives the confirm the rows as they are saved', () => {
    const rows = [{ vat_rate: null, revenue_account: '3001' }, { line_type: 'text' as const }, { vat_rate: 9 }]
    expect(registrationBookedRows(sale(), rows, 21)).toEqual([
      { vat_rate: null, revenue_account: '3110', vat_account: '2680' },
      { line_type: 'text', vat_account: null },
      { vat_rate: 9, revenue_account: '3111', vat_account: '2680' },
    ])
  })

  it('knows every account that may not stay on a row under the Swedish number', () => {
    const accounts = accountsInRegistrations([NL])
    expect(accounts.has('3110')).toBe(true)
    expect(accounts.has('2680')).toBe(true)
    expect(accounts.has('3001')).toBe(false)
  })
})
