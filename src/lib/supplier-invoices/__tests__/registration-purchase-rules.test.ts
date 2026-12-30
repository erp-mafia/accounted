import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import {
  buyerNumberAbroad,
  purchaseSellerCountry,
  registrationPurchaseKind,
  registrationPurchaseKinds,
  registrationPurchaseRows,
  suggestedPurchaseKind,
  suggestedPurchaseRegistration,
  type PurchaseVatRegistration,
  type RegistrationPurchaseRowInput,
} from '../registration-purchase-rules'

/** The accounts the settings page gives a Dutch registration: 2680 out, 2681 out on own purchases, 2682 in, 2683 settlement. */
const NL: PurchaseVatRegistration = {
  vat_registration_id: 'reg-nl',
  country: 'NL',
  vat_number: 'NL123456789B01',
  rates: [21, 9],
  valid_from: '2026-01-01',
  valid_to: '2026-12-31',
  archived: false,
  accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false)!,
}
const NO: PurchaseVatRegistration = {
  ...NL,
  vat_registration_id: 'reg-no',
  country: 'NO',
  vat_number: '123456785MVA',
  rates: [25, 15],
  accounts: planRegistrationAccounts('NO', registrationSlots('NO', [25, 15]), () => false)!,
}
const HEADER = { invoice_date: '2026-03-01' }
const row = (overrides: Partial<RegistrationPurchaseRowInput> = {}): RegistrationPurchaseRowInput => ({
  account_number: '4010',
  line_total: 1000,
  ...overrides,
})
const refusalOf = (result: { ok: boolean }) => {
  if (result.ok) throw new Error('expected a refusal')
  return result as { ok: false; code: string; details: Record<string, unknown>; messageSv?: string; messageEn?: string }
}

describe('registrationPurchaseKind', () => {
  it('is VAT the supplier charged when no kind is stated', () => {
    expect(registrationPurchaseKind(NL, HEADER, 'accrual')).toEqual({ ok: true, purchase: 'local_vat' })
  })

  it('takes a stated kind, and reverse_charge false as no contradiction', () => {
    expect(
      registrationPurchaseKind(NL, { ...HEADER, registration_purchase: 'eu_acquisition', reverse_charge: false }, 'accrual'),
    ).toEqual({ ok: true, purchase: 'eu_acquisition' })
  })

  it('has an acquisition from another EU country only inside the EU', () => {
    expect(registrationPurchaseKinds('NL')).toEqual(['local_vat', 'local_reverse_charge', 'eu_acquisition', 'import'])
    expect(registrationPurchaseKinds('NO')).toEqual(['local_vat', 'local_reverse_charge', 'import'])
    const refusal = refusalOf(registrationPurchaseKind(NO, { ...HEADER, registration_purchase: 'eu_acquisition' }, 'accrual'))
    expect(refusal.code).toBe('SI_VAT_REGISTRATION_PURCHASE')
    expect(refusal.messageSv).toContain('Norge är inte med i EU')
  })

  it.each([
    ['before it starts', '2025-12-31'],
    ['after it ends', '2027-01-01'],
  ])('refuses an invoice dated %s, naming the dates', (_label, invoice_date) => {
    const refusal = refusalOf(registrationPurchaseKind(NL, { invoice_date }, 'accrual'))
    expect(refusal.code).toBe('SI_VAT_REGISTRATION_NOT_ACTIVE')
    expect(refusal.messageSv).toContain('gäller från 2026-01-01 till 2026-12-31')
    expect(refusal.messageSv).toContain(invoice_date)
    expect(refusal.details.reason).toBe('outside_dates')
  })

  // Delivered on 20 January, invoiced in March: the VAT on the goods is reported on 15 February.
  it('judges an acquisition invoiced late by the day its VAT is reported', () => {
    const late = { invoice_date: '2026-03-28', delivery_date: '2026-01-20', registration_purchase: 'eu_acquisition' as const }
    const refusal = refusalOf(registrationPurchaseKind({ ...NL, valid_from: '2026-03-01' }, late, 'accrual'))
    expect(refusal).toMatchObject({ code: 'SI_VAT_REGISTRATION_NOT_ACTIVE', details: { invoice_date: '2026-03-28', vat_date: '2026-02-15' } })
    expect(refusal.messageSv).toContain('redovisas 2026-02-15, den 15 i månaden efter leveransen')
    expect(refusal.messageEn).toContain('reported on 2026-02-15')
    // The registration had ended when the invoice came, and held the day the VAT is reported on.
    expect(registrationPurchaseKind({ ...NL, valid_to: '2026-02-28' }, late, 'accrual').ok).toBe(true)
    // VAT the supplier charged follows its invoice, whenever the goods came.
    const charged = { ...late, registration_purchase: 'local_vat' as const }
    expect(registrationPurchaseKind({ ...NL, valid_from: '2026-03-01' }, charged, 'accrual').ok).toBe(true)
  })

  it('refuses an archived registration', () => {
    const refusal = refusalOf(registrationPurchaseKind({ ...NL, archived: true }, HEADER, 'accrual'))
    expect(refusal).toMatchObject({ code: 'SI_VAT_REGISTRATION_NOT_ACTIVE', details: { reason: 'archived' } })
  })

  it.each([
    ['vat_treatment', { vat_treatment: 'standard_25' }],
    ['vat_treatment', { vat_treatment: 'exempt' }],
    ['reverse_charge', { reverse_charge: true }],
    ['reverse_charge_kind', { reverse_charge_kind: 'eu_goods' }],
  ])('refuses a Swedish %s beside it', (field, header) => {
    expect(refusalOf(registrationPurchaseKind(NL, { ...HEADER, ...header }, 'accrual'))).toMatchObject({
      code: 'SI_VAT_REGISTRATION_TREATMENT',
      details: { field },
    })
  })

  it('refuses a self-billing invoice and a company on kontantmetoden', () => {
    expect(refusalOf(registrationPurchaseKind(NL, { ...HEADER, is_self_billed: true }, 'accrual')).code).toBe('SI_VAT_REGISTRATION_SELF_BILLED')
    expect(refusalOf(registrationPurchaseKind(NL, HEADER, 'cash')).code).toBe('SI_VAT_REGISTRATION_CASH_METHOD')
  })
})

describe('registrationPurchaseRows: the supplier charged the VAT', () => {
  const rows = (...input: RegistrationPurchaseRowInput[]) => registrationPurchaseRows(NL, 'local_vat', 'EUR', input)

  it('puts the VAT on the input VAT account, at the highest rate when none is stated', () => {
    expect(rows(row(), row({ vat_rate: 0.09 }))).toEqual({
      ok: true,
      rows: [
        { vat_rate: 0.21, reverse_charge_rate: null, reverse_charge_deduction_share: null, vat_account: '2682', self_assessed_vat_account: null },
        { vat_rate: 0.09, reverse_charge_rate: null, reverse_charge_deduction_share: null, vat_account: '2682', self_assessed_vat_account: null },
      ],
    })
  })

  it('stores no account on a row without VAT', () => {
    expect(rows(row({ vat_rate: 0 }), row({ vat_rate: 0.21, vat_amount: 0 }))).toMatchObject({
      ok: true,
      rows: [{ vat_rate: 0, vat_account: null }, { vat_account: null }],
    })
  })

  it('has the account ready on a row of a few öre, or of 0, which can be given an öre of the document\'s VAT', () => {
    expect(rows(row({ line_total: 0.02 }), row({ line_total: 0 }), row({ line_total: 0, vat_rate: 0 }))).toMatchObject({
      ok: true,
      rows: [{ vat_account: '2682' }, { vat_account: '2682' }, { vat_account: null }],
    })
  })

  it('takes VAT below the rate (rounding, partly deductible) and a row that is VAT alone', () => {
    expect(rows(row({ vat_rate: 0.21, vat_amount: 105 })).ok).toBe(true)
    expect(rows(row({ line_total: 0, vat_rate: 0.21, vat_amount: 2100 }))).toMatchObject({ ok: true, rows: [{ vat_rate: 0.21, vat_account: '2682' }] })
  })

  it.each([
    ['above the rate', { vat_rate: 0.21, vat_amount: 210.02 }],
    ['with the other sign', { vat_rate: 0.21, vat_amount: -210 }],
  ])('refuses VAT %s', (_label, overrides) => {
    expect(refusalOf(rows(row(overrides)))).toMatchObject({
      code: 'SI_VAT_REGISTRATION_ROW_VAT',
      details: { field: 'items[0].vat_amount', reason: 'above_rate' },
    })
  })

  it('refuses a rate the registration does not have, naming the line and the rates it has', () => {
    const refusal = refusalOf(rows(row(), row({ vat_rate: 0.25 })))
    expect(refusal).toMatchObject({ code: 'SI_VAT_REGISTRATION_RATE', details: { field: 'items[1].vat_rate', rate: 25, registration_rates: [21, 9] } })
    expect(refusal.messageSv).toContain('Rad 2 har momssatsen 25 %')
    expect(refusal.messageSv).toContain('Nederländerna (21 %, 9 %)')
    expect(refusal.messageEn).toContain('Line 2 has the VAT rate 25%')
  })

  it('refuses VAT without a rate: the account and the return need it', () => {
    expect(refusalOf(rows(row({ line_total: 0, vat_rate: 0, vat_amount: 2100 }))).code).toBe('SI_VAT_REGISTRATION_RATE')
  })

  it('refuses reverse-charge fields: the supplier charged the VAT', () => {
    expect(refusalOf(rows(row({ reverse_charge_rate: 0.21 }))).details.reason).toBe('not_self_assessed')
    expect(refusalOf(rows(row({ reverse_charge_deduction_share: 0.5 }))).details.reason).toBe('not_self_assessed')
  })

  it('refuses when the registration has no input VAT account, naming what it is for', () => {
    const accounts = NL.accounts.filter((account) => account.purpose !== 'input_vat')
    const refusal = refusalOf(registrationPurchaseRows({ ...NL, accounts }, 'local_vat', 'EUR', [row()]))
    expect(refusal).toMatchObject({ code: 'SI_VAT_REGISTRATION_ACCOUNT_MISSING', details: { purpose: 'input_vat', rate: null } })
    expect(refusal.messageSv).toContain('Nederländerna saknar konto för ingående moms')
  })

  it('takes a rate with decimals as the registration has it', () => {
    const FR = { ...NL, country: 'FR', rates: [20, 5.5] }
    expect(registrationPurchaseRows(FR, 'local_vat', 'EUR', [row({ vat_rate: 0.055 })])).toMatchObject({ ok: true, rows: [{ vat_rate: 0.055 }] })
  })
})

describe('registrationPurchaseRows: the company owes the VAT', () => {
  const rows = (...input: RegistrationPurchaseRowInput[]) => registrationPurchaseRows(NL, 'eu_acquisition', 'EUR', input)

  it('owes on 2681 and deducts on 2682, at the highest rate when none is stated', () => {
    expect(rows(row(), row({ vat_rate: 0, reverse_charge_rate: 0.09, reverse_charge_deduction_share: 0.4 }))).toEqual({
      ok: true,
      rows: [
        { vat_rate: 0, reverse_charge_rate: 0.21, reverse_charge_deduction_share: null, vat_account: '2682', self_assessed_vat_account: '2681' },
        { vat_rate: 0, reverse_charge_rate: 0.09, reverse_charge_deduction_share: 0.4, vat_account: '2682', self_assessed_vat_account: '2681' },
      ],
    })
  })

  it('takes an account per rate, and an input VAT account of its own, when the registration has them', () => {
    const accounts = [
      ...NL.accounts,
      { account_number: '2691', account_name: '', purpose: 'output_vat_self' as const, rate: 21, is_default: true },
      { account_number: '2692', account_name: '', purpose: 'input_vat_self' as const, rate: null, is_default: true },
    ]
    expect(registrationPurchaseRows({ ...NL, accounts }, 'import', 'EUR', [row(), row({ reverse_charge_rate: 0.09 })])).toMatchObject({
      ok: true,
      rows: [
        { self_assessed_vat_account: '2691', vat_account: '2692' },
        { self_assessed_vat_account: '2681', vat_account: '2692' },
      ],
    })
  })

  it('leaves the öresavrundning and a row without an amount outside the VAT', () => {
    const none = { vat_rate: 0, reverse_charge_rate: null, vat_account: null, self_assessed_vat_account: null }
    expect(
      registrationPurchaseRows(NL, 'local_reverse_charge', 'SEK', [
        row(),
        row({ account_number: '3740', line_total: 0.4, vat_rate: 0 }),
        row({ line_total: 0 }),
      ]),
    ).toMatchObject({ ok: true, rows: [{ self_assessed_vat_account: '2681' }, none, none] })
  })

  it.each([
    ['vat_rate', { vat_rate: 0.21 }],
    ['vat_amount', { vat_amount: 210 }],
  ])('refuses a row where the supplier charged VAT (%s)', (field, overrides) => {
    expect(refusalOf(rows(row(overrides)))).toMatchObject({
      code: 'SI_VAT_REGISTRATION_ROW_VAT',
      details: { field: `items[0].${field}`, reason: 'vat_charged' },
    })
  })

  it('refuses a rate the registration does not have', () => {
    expect(refusalOf(rows(row({ reverse_charge_rate: 0.25 })))).toMatchObject({
      code: 'SI_VAT_REGISTRATION_RATE',
      details: { field: 'items[0].reverse_charge_rate' },
    })
  })

  it('refuses a limited deduction on a row without an amount, and on one that is spread', () => {
    expect(refusalOf(rows(row({ line_total: 0, reverse_charge_deduction_share: 0.5 }))).details.reason).toBe('share_without_amount')
    expect(refusalOf(rows(row({ reverse_charge_deduction_share: 0.5, accrual_period_start: '2026-03-01' }))).details.reason).toBe('share_with_accrual')
    expect(rows(row({ accrual_period_start: '2026-03-01' })).ok).toBe(true)
  })

  it('refuses when no account holds the VAT owed, naming the rate', () => {
    const accounts = NL.accounts.filter((account) => account.purpose !== 'output_vat_self')
    const refusal = refusalOf(registrationPurchaseRows({ ...NL, accounts }, 'eu_acquisition', 'EUR', [row()]))
    expect(refusal).toMatchObject({ code: 'SI_VAT_REGISTRATION_ACCOUNT_MISSING', details: { purpose: 'output_vat_self', rate: 21 } })
    expect(refusal.messageSv).toContain('utgående moms 21 % på inköp (omvänd)')
  })
})

describe('what a scanned invoice starts on', () => {
  it.each([
    ['NL', true, 'local_vat'],
    ['NL', false, 'local_reverse_charge'],
    ['DE', false, 'eu_acquisition'],
    ['SE', false, 'eu_acquisition'],
    ['CN', false, 'import'],
    ['DE', true, 'local_vat'],
  ])('a supplier in %s, VAT charged: %s, is %s', (country, chargesVat, purchase) => {
    expect(suggestedPurchaseKind('NL', country, chargesVat)).toBe(purchase)
  })

  it('brings goods into a country outside the EU as an import', () => {
    expect(suggestedPurchaseKind('NO', 'SE', false)).toBe('import')
  })

  it('takes a territory with the country\'s VAT as the country', () => {
    const FR = { ...NL, vat_registration_id: 'reg-fr', country: 'FR', vat_number: 'FR83404833048', rates: [20, 10] }
    // Monaco has France's VAT, the Isle of Man Great Britain's.
    expect(suggestedPurchaseKind('FR', 'MC', false)).toBe('local_reverse_charge')
    expect(suggestedPurchaseKind('GB', 'IM', null)).toBe('local_vat')
    expect(suggestedPurchaseKind('NL', 'MC', false)).toBe('eu_acquisition')
    const found = suggestedPurchaseRegistration([NL, FR], { invoiceDate: '2026-03-01', supplierCountry: 'MC', chargesVat: true })
    expect([found?.registration.country, found?.purchase]).toEqual(['FR', 'local_vat'])
  })

  it('points to the registration of the supplier\'s country when the invoice charges VAT', () => {
    const found = suggestedPurchaseRegistration([NO, NL], { invoiceDate: '2026-03-01', supplierCountry: 'NL', chargesVat: true })
    expect(found?.registration.vat_registration_id).toBe('reg-nl')
    expect(found?.purchase).toBe('local_vat')
  })

  it('takes a Dutch seller\'s Swedish VAT for what it is, by the rates on the document', () => {
    const document = { invoiceDate: '2026-03-01', supplierCountry: 'NL', chargesVat: true }
    const at = (...vatRates: number[]) => suggestedPurchaseRegistration([NL], { ...document, vatRates })?.purchase ?? null
    expect([at(0.25), at(0.25, 0.12, 0)]).toEqual([null, null])
    // A Dutch rate, one the registration lacks (the form then says which), or none named.
    expect([at(0.21), at(0.25, 0.09), at(0.055), at(0), at()]).toEqual(Array(5).fill('local_vat'))
    // Addressed to our Dutch number it is Dutch VAT whatever the rate: the form says that the rate is missing.
    expect(suggestedPurchaseRegistration([NL], { ...document, vatRates: [0.06], buyerVatNumber: NL.vat_number })?.purchase).toBe('local_vat')
    // Denmark's 25 % is Denmark's.
    const DK = { ...NL, vat_registration_id: 'reg-dk', country: 'DK', vat_number: 'DK12345674', rates: [25] }
    expect(suggestedPurchaseRegistration([DK], { ...document, supplierCountry: 'DK', vatRates: [0.25] })?.purchase).toBe('local_vat')
  })

  it('points to the registration whose number is on the document, whoever sold', () => {
    const found = suggestedPurchaseRegistration([NO, NL], {
      invoiceDate: '2026-03-01', supplierCountry: 'DE', chargesVat: false, buyerVatNumber: 'nl 1234.56.789.b01',
    })
    expect(found?.registration.vat_registration_id).toBe('reg-nl')
    expect(found?.purchase).toBe('eu_acquisition')
  })

  it('is VAT the supplier charged when no document says, for a supplier in the country', () => {
    expect(suggestedPurchaseKind('NL', 'NL', null)).toBe('local_vat')
    expect(suggestedPurchaseKind('NL', 'SE', null)).toBe('eu_acquisition')
    expect(suggestedPurchaseKind('NL', null, null)).toBe('local_vat')
  })

  it('leaves a seller in a third country that charged VAT alone, whatever number we gave it: that VAT is its own country\'s', () => {
    const document = { invoiceDate: '2026-03-01', chargesVat: true, buyerVatNumber: 'NL123456789B01' }
    expect(suggestedPurchaseRegistration([NL], { ...document, supplierCountry: 'DE' })).toBeNull()
    expect(suggestedPurchaseRegistration([NL], { ...document, supplierCountry: 'SE' })).toBeNull()
    // Where the seller is, is not known: our number there is all there is to go by.
    expect(suggestedPurchaseRegistration([NL], { ...document, supplierCountry: null })?.purchase).toBe('local_vat')
  })

  it('reads the seller\'s country off the document first, then the card, whose Sweden may only be the default', () => {
    const card = { country: 'SE', supplier_type: 'eu_business', vat_number: null }
    expect(purchaseSellerCountry(card, null)).toBeNull()
    expect(purchaseSellerCountry({ ...card, supplier_type: 'swedish_business' }, null)).toBe('SE')
    expect(purchaseSellerCountry({ ...card, country: 'DE' }, null)).toBe('DE')
    expect(purchaseSellerCountry({ ...card, vat_number: 'DE123456789' }, null)).toBe('DE')
    expect(purchaseSellerCountry({ ...card, country: 'DE' }, { vatNumber: 'NL123456789B01' })).toBe('NL')
    expect(purchaseSellerCountry(null, null)).toBeNull()
    // A Swedish VAT number on the document says Sweden whatever the card does; ten digits do not.
    expect(purchaseSellerCountry(card, { vatNumber: 'SE556677889901' })).toBe('SE')
    expect(purchaseSellerCountry({ ...card, country: 'BE' }, { orgNumber: '0403019261' })).toBe('BE')
    expect(purchaseSellerCountry({ ...card, supplier_type: 'swedish_business' }, { orgNumber: '556677-8899' })).toBe('SE')
  })

  it('reads a buyer\'s number that is not Swedish, however it is printed', () => {
    expect(buyerNumberAbroad('NL123456789B01')).toBe('NL123456789B01')
    expect(buyerNumberAbroad(': nl 1234.56.789.B01')).toBe(': nl 1234.56.789.B01')
    for (const none of ['SE556677889901', ' se 5566778899 01', '556677-8899', '', null, 42]) expect(buyerNumberAbroad(none)).toBeNull()
  })

  it('stays on Sweden without either sign, and for a registration not in use on the date', () => {
    const document = { invoiceDate: '2026-03-01', supplierCountry: 'NL', chargesVat: false }
    expect(suggestedPurchaseRegistration([NL], document)).toBeNull()
    expect(suggestedPurchaseRegistration([{ ...NL, archived: true }], { ...document, chargesVat: true })).toBeNull()
    expect(suggestedPurchaseRegistration([NL], { ...document, chargesVat: true, invoiceDate: '2025-06-01' })).toBeNull()
    expect(suggestedPurchaseRegistration([], { ...document, chargesVat: true })).toBeNull()
  })
})

describe('the refusals', () => {
  it.each([
    'VAT_REGISTRATION_NOT_FOUND', 'SI_VAT_REGISTRATION_NOT_ACTIVE', 'SI_VAT_REGISTRATION_TREATMENT', 'SI_VAT_REGISTRATION_PURCHASE',
    'SI_VAT_REGISTRATION_RATE', 'SI_VAT_REGISTRATION_ROW_VAT', 'SI_VAT_REGISTRATION_ACCOUNT_MISSING', 'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
    'SI_VAT_REGISTRATION_SELF_BILLED', 'SI_VAT_REGISTRATION_CASH_METHOD', 'SI_VAT_REGISTRATION_ROW_INCOMPLETE',
  ])('%s has a sentence in both languages', (code) => {
    expect(getErrorEntry(code)?.message_sv).toBeTruthy()
    expect(getErrorEntry(code)?.message_en).toBeTruthy()
  })
})
