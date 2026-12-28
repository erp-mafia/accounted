/**
 * The VAT of an invoice made under a VAT registration in another country:
 * which kinds of sale it can state, what each needs, and the accounts its
 * rows book on. What the invoice builder stores of it is
 * build-invoice-write-vat-registration.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { makeVatRegistration } from '@/tests/helpers'
import {
  explainRegistrationVat,
  registrationInvoiceRefusal,
  registrationRowAccounts,
  registrationRowFits,
  registrationVatNotice,
  suggestedRegistrationSale,
  type RegistrationSale,
  type RegistrationSalePurpose,
} from '../registration-vat-rules'
import { NO_VAT_STATEMENT, type InvoiceVatOverride } from '../invoice-vat-override'
import { deriveInvoiceVatHeader, resolveInvoiceVatRules, type VatTreatmentCustomer } from '../vat-rules'

const NL = makeVatRegistration()
/** Outside the EU: only its own VAT and export. */
const NO = makeVatRegistration({
  vat_registration_id: '6f1d0000-0000-4000-8000-000000000003',
  country: 'NO',
  vat_number: 'NO123456789MVA',
  currency: 'NOK',
  rates: [25],
})

const dutch: VatTreatmentCustomer = {
  id: 'dutch',
  customer_type: 'eu_business',
  country: 'NL',
  vat_number: 'NL811234567B01',
  vat_number_validated: true,
}
const german: VatTreatmentCustomer = { ...dutch, id: 'german', country: 'DE', vat_number: 'DE811234567' }
const swedish: VatTreatmentCustomer = {
  id: 'swedish',
  customer_type: 'swedish_business',
  country: 'SE',
  vat_number: 'SE556677889901',
  vat_number_validated: false,
}
const consumer: VatTreatmentCustomer = { ...dutch, id: 'consumer', customer_type: 'individual' }

const states = (
  vat_treatment: InvoiceVatOverride['vat_treatment'],
  delivery_country: string | null = null,
  registration = NL,
): InvoiceVatOverride => ({ vat_treatment, delivery_country, vat_registration_id: registration.vat_registration_id })
const resolve = (customer: VatTreatmentCustomer, override: InvoiceVatOverride, registration = NL) =>
  resolveInvoiceVatRules(customer, override, registration)

describe('the kind of sale an invoice under a registration states', () => {
  it("standard: the country's own rates, no ruta and no notice, whoever buys", () => {
    for (const customer of [dutch, german, swedish, consumer]) {
      const resolved = resolve(customer, states('standard'))
      expect(resolved).toEqual({
        ok: true,
        rules: { treatment: 'foreign_registration', rate: 21, momsRuta: null },
        permittedRates: [
          { rate: 21, label: '21%', treatment: 'foreign_registration' },
          { rate: 9, label: '9%', treatment: 'foreign_registration' },
        ],
        explainFromCustomer: false,
        sale: { registration: NL, purpose: 'sales_local' },
      })
    }
  })

  it.each([
    ['reverse_charge_domestic', null, dutch, 'sales_reverse_charge', 'Btw verlegd / Reverse charge'],
    ['reverse_charge_domestic', 'NL', dutch, 'sales_reverse_charge', 'Btw verlegd / Reverse charge'],
    ['reverse_charge', 'DE', german, 'sales_eu', 'Article 138'],
    ['reverse_charge', 'SE', swedish, 'sales_eu', 'Article 138'],
    // Northern Ireland is inside the EU's VAT area for goods.
    ['reverse_charge', 'XI', { ...german, country: 'GB', vat_number: 'XI123456789' }, 'sales_eu', 'Article 138'],
    ['export', 'NO', german, 'sales_export', 'Article 146'],
    ['export', 'GB', consumer, 'sales_export', 'Article 146'],
  ] as const)('%s to %s: 0 %% alone, no ruta, and the notice that says why', (treatment, country, customer, purpose, words) => {
    const resolved = resolve(customer, states(treatment, country))
    expect(resolved).toMatchObject({ ok: true, rules: { treatment: 'foreign_registration', rate: 0, momsRuta: null }, sale: { purpose } })
    if (!resolved.ok) return
    expect(resolved.permittedRates.map(({ rate }) => rate)).toEqual([0])
    expect(resolved.rules.reverseChargeText).toContain(words)
    expect(deriveInvoiceVatHeader(resolved.rules, [0], { vatRegistered: true })).toEqual({
      vat_treatment: 'foreign_registration',
      moms_ruta: null,
      reverse_charge_text: resolved.rules.reverseChargeText,
    })
  })

  it('a delivery country alone says where the goods go, unless they stay in the country', () => {
    expect(resolve(german, states(null, 'DE'))).toMatchObject({ ok: true, sale: { purpose: 'sales_eu' } })
    expect(resolve(german, states(null, 'NO'))).toMatchObject({ ok: true, sale: { purpose: 'sales_export' } })
    expect(resolve(dutch, states(null, 'NL'))).toMatchObject({ ok: false, code: 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED' })
  })

  it('is never guessed from the customer, and says what the country has', () => {
    expect(resolve(dutch, states(null))).toEqual({
      ok: false,
      code: 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED',
      details: {
        vat_registration_id: NL.vat_registration_id,
        registration_country: 'NL',
        vat_treatment: null,
        delivery_country: null,
        allowed: ['standard', 'reverse_charge_domestic', 'reverse_charge', 'export'],
      },
    })
    expect(resolve(dutch, states('outside_scope'))).toMatchObject({ ok: false, code: 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED' })
  })

  it('a country outside the EU has its own VAT and export only', () => {
    expect(resolve(swedish, states('export', 'SE', NO), NO)).toMatchObject({
      ok: true,
      rules: { rate: 0, reverseChargeText: 'Export - no VAT charged' },
      sale: { purpose: 'sales_export' },
    })
    for (const treatment of ['reverse_charge_domestic', 'reverse_charge'] as const) {
      expect(resolve(german, states(treatment, 'DE', NO), NO)).toMatchObject({
        ok: false,
        code: 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED',
        details: { allowed: ['standard', 'export'] },
      })
    }
  })

  it.each([
    ['reverse_charge_domestic', 'DE', dutch, 'registration_country'],
    ['reverse_charge', null, german, 'other_eu_member_state'],
    ['reverse_charge', 'NL', german, 'other_eu_member_state'],
    ['reverse_charge', 'NO', german, 'other_eu_member_state'],
    ['export', null, german, 'outside_eu'],
    ['export', 'DE', german, 'outside_eu'],
  ] as const)('%s to %s is refused, with what it needs', (treatment, country, customer, required) => {
    expect(resolve(customer, states(treatment, country))).toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_REGISTRATION_DELIVERY_COUNTRY',
      details: { required },
    })
  })

  it('goods between France and Monaco stay in the French VAT area: no EU sale, no export, French VAT or reverse charge', () => {
    const FR = { ...NL, country: 'FR', vat_number: 'FR40303265045' }
    const french = { ...dutch, country: 'FR', vat_number: 'FR40303265045' }
    expect(resolve(german, states('reverse_charge', 'MC'), FR)).toMatchObject({ ok: false, details: { required: 'other_eu_member_state' } })
    expect(resolve(german, states('export', 'MC'), FR)).toMatchObject({ ok: false, details: { required: 'outside_eu' } })
    expect(resolve(french, states('reverse_charge_domestic', 'MC'), FR)).toMatchObject({ ok: true, sale: { purpose: 'sales_reverse_charge' } })
    expect(resolve(french, states('reverse_charge', 'MC'))).toMatchObject({ ok: true, sale: { purpose: 'sales_eu' } })
  })

  it.each(['XI', 'IM'])('goods from Great Britain to %s are no export: one VAT holds in both', (country) => {
    const GB = { ...NL, country: 'GB', vat_number: 'GB123456782', currency: 'GBP' }
    expect(resolve(german, states('export', country), GB)).toMatchObject({ ok: false, details: { required: 'outside_registration_country' } })
    expect(resolve(german, states('export', 'DE'), GB)).toMatchObject({ ok: true, sale: { purpose: 'sales_export' } })
    expect(resolve(german, states('standard', country), GB)).toMatchObject({ ok: true, sale: { purpose: 'sales_local' } })
  })

  it.each([
    ['a private person', { ...dutch, customer_type: 'individual' }, 'private_person'],
    ['no number', { ...dutch, vat_number: null }, 'missing'],
    ['a number from another country', german, 'other_country'],
    ['a number that is not checked', { ...dutch, vat_number_validated: false }, 'not_validated'],
  ] as const)('reverse charge there is refused for %s', (_label, customer, reason) => {
    expect(resolve(customer as VatTreatmentCustomer, states('reverse_charge_domestic'))).toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER',
      details: { reason },
    })
  })

  it.each([
    ['a private person', consumer, 'private_person'],
    ['a number from the country the goods leave', dutch, 'same_country'],
    ['a number from outside the EU', { ...german, vat_number: 'NO123456789MVA' }, 'other_country'],
    ['an EU number that is not checked', { ...german, vat_number_validated: false }, 'not_validated'],
    ['a Swedish number that cannot be one', { ...swedish, vat_number: 'SE123' }, 'not_validated'],
  ] as const)('goods to another EU country are refused for %s', (_label, customer, reason) => {
    expect(resolve(customer as VatTreatmentCustomer, states('reverse_charge', 'DE'))).toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER',
      details: { reason },
    })
  })

  it('a registration the caller did not find is refused, never read as the Swedish number', () => {
    for (const read of [null, undefined, NO]) {
      expect(resolveInvoiceVatRules(dutch, states('standard'), read)).toEqual({
        ok: false,
        code: 'VAT_REGISTRATION_NOT_FOUND',
        details: { vat_registration_id: NL.vat_registration_id },
      })
    }
    expect(resolveInvoiceVatRules(swedish, NO_VAT_STATEMENT, NL)).toMatchObject({ ok: true, rules: { treatment: 'standard_25' } })
  })
})

describe('the notice when the buyer owes the VAT', () => {
  const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SI', 'SK']

  it('always has the English words, and the letters are ones the PDF font has', () => {
    // Helvetica in a PDF is WinAnsi: Latin-1 and a few more letters.
    const winAnsi = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, byte) => byte))
    for (const country of EU) {
      const notice = registrationVatNotice('sales_reverse_charge', country) ?? ''
      expect(notice).toMatch(/Reverse charge - VAT to be accounted for by the recipient as per Article 194/)
      expect([...notice].filter((letter) => !winAnsi.includes(letter)), country).toEqual([])
    }
  })

  it("has the country's own words first, and only the English ones where the font lacks letters", () => {
    expect(registrationVatNotice('sales_reverse_charge', 'FR')).toMatch(/^Autoliquidation \/ Reverse charge/)
    expect(registrationVatNotice('sales_reverse_charge', 'DE')).toMatch(/^Steuerschuldnerschaft des Leistungsempfängers \/ Reverse charge/)
    expect(registrationVatNotice('sales_reverse_charge', 'PL')).toMatch(/^Reverse charge/)
  })
})

const sale = (purpose: RegistrationSalePurpose, registration = NL): RegistrationSale => ({ registration, purpose })
const invoice = (over: Partial<Parameters<typeof registrationInvoiceRefusal>[1]> = {}) => ({
  invoice_date: '2027-01-15',
  currency: 'EUR',
  items: [{ line_type: 'product' }],
  ...over,
})

describe('registrationInvoiceRefusal', () => {
  it('holds a sale with VAT to the currency of the return, and one without to none', () => {
    expect(registrationInvoiceRefusal(sale('sales_local'), invoice())).toBeNull()
    expect(registrationInvoiceRefusal(sale('sales_local'), invoice({ currency: 'SEK' }))).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_CURRENCY',
      details: { currency: 'SEK', required: 'EUR' },
    })
    for (const purpose of ['sales_reverse_charge', 'sales_eu', 'sales_export'] as const) {
      expect(registrationInvoiceRefusal(sale(purpose), invoice({ currency: 'SEK' }))).toBeNull()
    }
  })

  it.each([
    ['archived', { archived: true }, '2027-01-15'],
    ['before it starts', { valid_from: '2027-02-01' }, '2027-01-31'],
    ['after it ends', { valid_to: '2027-01-14' }, '2027-01-15'],
  ])('is refused when the registration is %s', (_label, over, invoice_date) => {
    expect(registrationInvoiceRefusal(sale('sales_local', { ...NL, ...over }), invoice({ invoice_date }))).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE',
      details: { invoice_date },
    })
  })

  it('holds on the first and the last day', () => {
    const january = { ...NL, valid_from: '2027-01-01', valid_to: '2027-01-31' }
    for (const invoice_date of ['2027-01-01', '2027-01-31']) {
      expect(registrationInvoiceRefusal(sale('sales_local', january), invoice({ invoice_date }))).toBeNull()
    }
  })

  it.each([
    ['deduction', { deduction_type: 'rot' }],
    ['accrual', { accrual_period_start: '2027-01-01' }],
    ['account', { revenue_account: '2420' }],
    ['account', { revenue_account: '8311' }],
  ])('names the rows it cannot hold: %s', (reason, row) => {
    const items = [{ line_type: 'product' }, { line_type: 'text', ...row }, { line_type: 'product', ...row }]
    expect(registrationInvoiceRefusal(sale('sales_local'), invoice({ items }))).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED',
      details: { reason, rows: [3] },
    })
  })
})

describe('the accounts a row books on', () => {
  const extra = {
    ...NL,
    accounts: [
      ...NL.accounts,
      { account_number: '3120', account_name: 'Webbutik NL', purpose: 'sales_local' as const, rate: 21, is_default: false },
      { account_number: '2685', account_name: 'Utgående moms NL 9 %', purpose: 'output_vat' as const, rate: 9, is_default: true },
    ],
  }

  it('the sales account of the kind and the rate, and the VAT account of the rate or of all of them', () => {
    expect(registrationRowAccounts(sale('sales_local'), 21, null)).toEqual({ ok: true, revenue_account: '3110', vat_account: '2680' })
    expect(registrationRowAccounts(sale('sales_local'), 9, null)).toEqual({ ok: true, revenue_account: '3111', vat_account: '2680' })
    expect(registrationRowAccounts(sale('sales_local', extra), 9, null)).toEqual({ ok: true, revenue_account: '3111', vat_account: '2685' })
    expect(registrationRowAccounts(sale('sales_reverse_charge'), 0, null)).toEqual({ ok: true, revenue_account: '3112', vat_account: null })
  })

  it("keeps the row's own account when it is the registration's for exactly this, and replaces any other", () => {
    const own = (rate: number, requested: string) => registrationRowAccounts(sale('sales_local', extra), rate, requested)
    expect(own(21, '3120')).toMatchObject({ revenue_account: '3120' })
    // Another rate, another kind of sale, and an account of the Swedish return.
    expect(own(9, '3120')).toMatchObject({ revenue_account: '3111' })
    expect(own(21, '3112')).toMatchObject({ revenue_account: '3110' })
    expect(own(21, '3001')).toMatchObject({ revenue_account: '3110' })
  })

  it('names the account that is missing', () => {
    const without = (purpose: string) => ({ ...NL, accounts: NL.accounts.filter((account) => account.purpose !== purpose) })
    expect(registrationRowAccounts(sale('sales_eu', without('sales_eu')), 0, null)).toEqual({
      ok: false,
      missing: { purpose: 'sales_eu', rate: null },
    })
    expect(registrationRowAccounts(sale('sales_local', without('output_vat')), 9, null)).toEqual({
      ok: false,
      missing: { purpose: 'output_vat', rate: 9 },
    })
  })

  it('a stored row fits while the registration still has its accounts for the same thing', () => {
    const row: Parameters<typeof registrationRowFits>[2] = { vat_rate: 21, vat_amount: 21, revenue_account: '3110', vat_account: '2680' }
    const fits = (purpose: RegistrationSalePurpose, over: Partial<typeof row> = {}, registration = NL) =>
      registrationRowFits(registration.accounts, purpose, { ...row, ...over })
    expect(fits('sales_local')).toBe(true)
    expect(fits('sales_local', { revenue_account: '3111' })).toBe(false)
    expect(fits('sales_local', { revenue_account: '3001' })).toBe(false)
    expect(fits('sales_local', { vat_account: '2611' })).toBe(false)
    expect(fits('sales_local', { vat_account: null })).toBe(false)
    expect(fits('sales_local', { vat_rate: 9 })).toBe(false)
    expect(fits('sales_local', { vat_rate: 9, revenue_account: '3111', vat_account: '2685' }, extra)).toBe(true)
    expect(fits('sales_local', { vat_account: '2685' }, extra)).toBe(false)
    expect(fits('sales_eu', { vat_rate: 0, vat_amount: 0, revenue_account: '3113', vat_account: null })).toBe(true)
    expect(fits('sales_eu', { vat_rate: 0, vat_amount: 0, revenue_account: '3113' })).toBe(false)
  })
})

describe('what the form suggests and the invoice is told', () => {
  const FR = makeVatRegistration({ country: 'FR', vat_number: 'FR12345678901', rates: [20, 10, 5.5, 2.1] })
  const DE = makeVatRegistration({ country: 'DE', vat_number: 'DE999999999', rates: [19, 7] })
  const french: VatTreatmentCustomer = { ...dutch, id: 'french', country: 'FR', vat_number: 'FR40303265045' }

  it('suggests that the buyer owes the VAT only where the law has been read and the number is checked', () => {
    expect(suggestedRegistrationSale(dutch, 'NL')).toBe('sales_reverse_charge')
    expect(suggestedRegistrationSale(french, 'FR')).toBe('sales_reverse_charge')
    expect(suggestedRegistrationSale({ ...dutch, vat_number_validated: false }, 'NL')).toBe('sales_local')
    expect(suggestedRegistrationSale(german, 'NL')).toBe('sales_local')
    expect(suggestedRegistrationSale(german, 'DE')).toBe('sales_local')
  })

  it('says when local VAT is charged to a buyer that likely owes it, with what the country asks', () => {
    const [nl] = explainRegistrationVat(dutch, sale('sales_local'), null)
    expect(nl.message_sv).toContain('Om köparen är etablerad där och ni inte är det')
    const [fr] = explainRegistrationVat(french, sale('sales_local', FR), null)
    expect(fr.message_sv).toContain('Om ni inte är etablerade där')
    expect(explainRegistrationVat(german, sale('sales_local', DE), null)).toEqual([])
    expect(explainRegistrationVat(dutch, sale('sales_reverse_charge'), null)).toEqual([])
    expect(explainRegistrationVat(consumer, sale('sales_local'), null)).toEqual([])
  })

  describe('a private person in another EU country', () => {
    const polish: VatTreatmentCustomer = { ...consumer, country: 'PL', vat_number: null, vat_number_validated: false }
    const told = (customer: VatTreatmentCustomer, deliveryCountry: string | null, from = sale('sales_local')) =>
      explainRegistrationVat(customer, from, deliveryCountry).map(({ code, message_sv }) => ({ code, message_sv }))

    it('goods sent there carry the VAT of that country: a fact when the invoice says so, a question when it does not', () => {
      expect(told(polish, 'PL')).toEqual([
        {
          code: 'LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY',
          message_sv:
            'Varorna skickas till en privatperson i Polen. Då gäller momsen i Polen, inte momsen i Nederländerna. Den redovisas genom One Stop Shop (OSS) eller en momsregistrering där.',
        },
      ])
      expect(told(polish, null)).toEqual([
        {
          code: 'LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY',
          message_sv:
            'Köparen är en privatperson i Polen. Om varorna skickas dit gäller momsen i Polen, inte momsen i Nederländerna. Den redovisas genom One Stop Shop (OSS) eller en momsregistrering där.',
        },
      ])
      // Where the goods go decides, not where the buyer lives.
      expect(told(consumer, 'PL')).toHaveLength(1)
    })

    it('to Sweden the invoice belongs under the Swedish number', () => {
      const [{ message_sv }] = told({ ...polish, country: 'SE' }, null)
      expect(message_sv).toContain('gäller momsen i Sverige, inte momsen i Nederländerna. Gör fakturan med det svenska momsnumret.')
    })

    it('says nothing when the goods stay, the buyer is a company, or a country is outside the EU', () => {
      expect(told(polish, 'NL')).toEqual([])
      expect(told(consumer, null)).toEqual([])
      expect(told({ ...german, vat_number: null }, null)).toEqual([])
      expect(told({ ...polish, country: 'NO' }, null)).toEqual([])
      expect(told({ ...polish, country: null }, null)).toEqual([])
      expect(told(polish, null, sale('sales_local', NO))).toEqual([])
    })
  })
})
