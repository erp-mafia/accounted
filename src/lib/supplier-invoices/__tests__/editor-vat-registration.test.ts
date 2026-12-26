/**
 * The supplier-invoice editor under a VAT registration in another country:
 * what the form sends, what its review dialog shows and what the create
 * service books are the same verifikat. The form's rows go through the real
 * payload builder, the real request schema and the real service (its dry
 * run), and the dialog is rendered.
 *
 * Kronor by hand at 11.4523: 1 000.00 EUR = 11 452.30; 210.00 EUR = 2 404.98.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeSupplier, type TableMockResolver } from '@/tests/helpers'
import { SupplierInvoiceReviewContent } from '@/components/suppliers/SupplierInvoiceReviewContent'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { formatAmount } from '@/lib/utils'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import { createSupplierInvoice } from '../create'
import {
  chartCanHoldVatRegistration,
  isVatAloneRow,
  purchaseAbroadOf,
  purchaseAbroadRefusal,
  readingVatFacts,
  rowsUnderRegistration,
  suggestedPurchaseChange,
} from '../editor-registration'
import {
  buildSupplierInvoicePayload,
  statedVatFromInvoiceField,
  type SupplierInvoiceFormData,
  type SupplierInvoiceLineItem,
} from '../form-payload'
import { bookLimitedDeduction, limitedDeductionApplies } from '../limited-deduction'
import type { PurchaseVatRegistration } from '../registration-purchase-rules'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'sv' }))
vi.mock('@/components/ui/account-number', () => ({ AccountNumber: ({ number }: { number: string }) => number }))

const SUPPLIER_ID = '550e8400-e29b-41d4-a716-446655440000'
const NL_ID = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f01'
const accounts = planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false)!
/** 2681 VAT owed on own purchases, 2682 input VAT. */
const NL: PurchaseVatRegistration = {
  vat_registration_id: NL_ID, country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9],
  valid_from: null, valid_to: null, archived: false, accounts,
}
const abroadAs = (registration_purchase: RegistrationPurchase | '' = '') =>
  purchaseAbroadOf([NL], { vat_registration_id: NL_ID, registration_purchase })!

const row = (overrides: Partial<SupplierInvoiceLineItem> = {}): SupplierInvoiceLineItem => ({
  description: 'Varor', amount: 1000, account_number: '4010', vat_rate: 0.21, ...overrides,
})
const form = (overrides: Partial<SupplierInvoiceFormData> = {}): SupplierInvoiceFormData => ({
  supplier_id: SUPPLIER_ID, supplier_invoice_number: 'NL-1', invoice_date: '2026-03-01', due_date: '2026-03-31',
  delivery_date: '', currency: 'EUR', exchange_rate: '11.4523', reverse_charge: false, reverse_charge_kind: '',
  vat_registration_id: NL_ID, registration_purchase: '', payment_reference: '', notes: '', payer: 'unpaid',
  claimant_name: '', employee_id: '', items: [row()], ...overrides,
})

const { supabase, setTable, reset } = createTableMockSupabase()
const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }
const openPeriod: TableMockResolver = (chain) =>
  chain.some((c) => c.method === 'limit') ? { data: [{ id: 'fp-1' }] } : { data: { id: 'fp-1', is_closed: false, locked_at: null } }
const chartRow = (account_number: string) => ({
  account_number, account_name: account_number, account_class: Number(account_number[0]), is_active: true,
  default_vat_rate: null, default_vat_treatment: null, vat_box: null,
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  setTable('suppliers', { data: makeSupplier({ id: SUPPLIER_ID, supplier_type: 'eu_business', country: 'NL' }) })
  setTable('fiscal_periods', openPeriod)
  setTable('company_settings', { data: { accounting_method: 'accrual', vat_registered: true } })
  setTable('chart_of_accounts', { data: ['2681', '2682'].map(chartRow) })
  setTable('vat_registrations', {
    data: [{ id: NL_ID, country: 'NL', vat_number: 'NL123456789B01', currency: null, rates: [21, 9], valid_from: null, valid_to: null, archived_at: null, accounts }],
  })
})

/** The rows, the totals and the stated VAT as the form hands them to its payload and its review (handleFormSubmit, ConfirmationDialog). */
function submitted(data: SupplierInvoiceFormData, options: { oreRounding?: boolean; invoiceVat?: number } = {}) {
  const abroad = abroadAs(data.registration_purchase)
  const booked = bookLimitedDeduction(rowsUnderRegistration(data.items, abroad), limitedDeductionApplies(data)).items
  const statedVat = statedVatFromInvoiceField(booked, options.invoiceVat ?? null, abroad.selfAssessed)
  const oreRounding = options.oreRounding ?? false
  const payload = buildSupplierInvoicePayload(data, {
    inboxItemId: null, uploadedDocumentId: undefined, oreRounding, defaultDims: {}, canUseAccrual: true,
    euSupplier: true, statedVat, chartVatTreatments: new Map(), abroad,
  })
  const review = renderToStaticMarkup(createElement(SupplierInvoiceReviewContent, {
    supplier: makeSupplier({ supplier_type: 'eu_business' }), invoiceNumber: 'NL-1', invoiceDate: data.invoice_date,
    dueDate: data.due_date, currency: data.currency, exchangeRate: data.exchange_rate, reverseCharge: data.reverse_charge,
    items: abroad.selfAssessed ? data.items : booked, oreRounding, bookingMoment: 'issue',
    chartVatTreatments: new Map(), statedVat, abroad,
  }))
  return { abroad, payload, review }
}

type Lines = Record<string, number>
const add = (lines: Lines, account: string, amount: number) => {
  lines[account] = roundOre((lines[account] ?? 0) + amount)
}

/** Debit minus credit per account in the verifikat table the dialog shows. */
function shownLines(html: string): Lines {
  const body = [...html.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)].at(-1)![1]
  // The krona figure alone: a foreign amount is shown in a second element under it.
  const kronor = (cell: string) =>
    Number((/<span[^>]*>([^<]*)</.exec(cell)?.[1] ?? '').replace(/[^\d,-]/g, '').replace(',', '.') || 0)
  const lines: Lines = {}
  for (const [, tr] of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    if (/colspan/i.test(tr)) continue
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1])
    // The account's four digits, as the cell shows them.
    add(lines, /(?:^|>)(\d{4})(?:<|$)/.exec(cells[0])![1], kronor(cells[2]) - kronor(cells[3]))
  }
  return lines
}

/** The same from the service, for what the form sends. */
async function bookedLines(payload: unknown): Promise<Lines> {
  const body = CreateSupplierInvoiceSchema.parse(payload)
  const result = await createSupplierInvoice(
    { supabase: supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log }, body, { dryRun: true },
  )
  if (!result.ok || !result.dryRun) throw new Error(JSON.stringify(result))
  const lines: Lines = {}
  for (const line of result.preview.verifikat?.lines ?? []) add(lines, line.account_number, line.debit_amount - line.credit_amount)
  return lines
}

async function expectBoth(data: SupplierInvoiceFormData, lines: Lines, options?: Parameters<typeof submitted>[1]) {
  const { payload, review } = submitted(data, options)
  expect(shownLines(review)).toEqual(lines)
  expect(await bookedLines(payload)).toEqual(lines)
  return { payload, review }
}

describe('the form, its review dialog and the saved invoice are one verifikat', () => {
  it('VAT the supplier charged', async () => {
    const { payload, review } = await expectBoth(form(), { '4010': 11452.3, '2682': 2404.98, '2440': -13857.28 })
    expect(payload).toMatchObject({ vat_registration_id: NL_ID, registration_purchase: 'local_vat' })
    // The Swedish fields are the registration's to decide: the API refuses both together.
    for (const field of ['vat_treatment', 'reverse_charge', 'reverse_charge_kind']) expect(payload).not.toHaveProperty(field)
    expect(review).toContain('Nederländerna: registration_purchase_local_vat')
  })

  it.each(['eu_acquisition', 'local_reverse_charge', 'import'] as const)('%s: VAT the company owes itself', async (purchase) => {
    await expectBoth(
      form({ registration_purchase: purchase, items: [row({ reverse_charge_rate: 0.21 })] }),
      { '4010': 11452.3, '2681': -2404.98, '2682': 2404.98, '2440': -11452.3 },
    )
  })

  it('two rates, each row at its own', async () => {
    // 100.00 + 200.00 EUR; VAT 21.00 + 18.00 = 39.00 EUR = 446.64; 300.00 EUR = 3 435.69.
    await expectBoth(
      form({ items: [row({ amount: 100 }), row({ amount: 200, account_number: '5410', vat_rate: 0.09 })] }),
      { '4010': 1145.23, '5410': 2290.46, '2682': 446.64, '2440': -3882.33 },
    )
  })

  it('import VAT paid to Customs: a row on the registration\'s input VAT account is VAT alone', async () => {
    const { payload } = await expectBoth(
      form({ currency: 'SEK', exchange_rate: '', items: [row({ account_number: '2682', amount: 2100 })] }),
      { '2682': 2100, '2440': -2100 },
    )
    expect(payload.items).toEqual([expect.objectContaining({ amount: 0, vat_rate: 0.21, vat_amount: 2100 })])
    // At the row's own rate when the country has it, which the verifikat's text names.
    const at = (vat_rate: number) =>
      submitted(form({ items: [row({ account_number: '2682', amount: 900, vat_rate })] })).payload.items[0].vat_rate
    expect([at(0.09), at(0.21), at(0.25), at(0)]).toEqual([0.09, 0.21, 0.21, 0.21])
  })

  it('import VAT beside the forwarder\'s own fee, with the invoice\'s Moms typed', async () => {
    // Fee 500.00 + 21 % = 605.00, and 2 100.00 of import VAT: Moms 2 205.00, in all 2 705.00.
    await expectBoth(
      form({
        currency: 'SEK', exchange_rate: '',
        items: [row({ account_number: '5710', amount: 500 }), row({ account_number: '2682', amount: 2100 })],
      }),
      { '5710': 500, '2682': 2205, '2440': -2705 },
      { invoiceVat: 2205 },
    )
  })

  it('the part of the VAT that is not deducted is cost: 80 of 210 on a purchase with the country\'s VAT', async () => {
    // 1 000 + 210 = 1 210 owed; 168 deducted (80 %), 42 cost.
    const { payload } = await expectBoth(
      form({ currency: 'SEK', exchange_rate: '', items: [row({ vat_deduction_share: 0.8 })] }),
      { '4010': 1042, '2682': 168, '2440': -1210 },
    )
    expect(payload.items[0]).toMatchObject({ amount: 1042, vat_amount: 168 })
  })

  it('and on VAT the company owes itself, where the whole is owed: the debt does not change', async () => {
    await expectBoth(
      form({
        currency: 'SEK', exchange_rate: '', registration_purchase: 'eu_acquisition',
        items: [row({ reverse_charge_rate: 0.21, vat_deduction_share: 0.8 })],
      }),
      { '4010': 1042, '2681': -210, '2682': 168, '2440': -1000 },
    )
  })

  it('the invoice\'s own VAT where it rounds its own way, and the öresavrundning on 3740', async () => {
    // 99.95 at 21 % is 20.99; the invoice says 21.00: 120.95, rounded to 121.00.
    await expectBoth(
      form({ currency: 'SEK', exchange_rate: '', items: [row({ amount: 99.95 })] }),
      { '4010': 99.95, '2682': 21, '3740': 0.05, '2440': -121 },
      { invoiceVat: 21, oreRounding: true },
    )
  })

  it('a cost spread over months: the VAT is deducted now', async () => {
    await expectBoth(
      form({
        currency: 'SEK', exchange_rate: '', registration_purchase: 'local_reverse_charge',
        items: [row({
          account_number: '5010', reverse_charge_rate: 0.21,
          accrual_period_start: '2026-03-01', accrual_period_end: '2026-05-31', accrual_balance_account: '1710',
        })],
      }),
      { '1710': 1000, '2681': -210, '2682': 210, '2440': -1000 },
    )
  })

  it('shows a rate with a decimal as it is', () => {
    const FR: PurchaseVatRegistration = {
      ...NL, country: 'FR', rates: [20, 5.5], accounts: planRegistrationAccounts('FR', registrationSlots('FR', [20, 5.5]), () => false)!,
    }
    const abroad = purchaseAbroadOf([FR], { vat_registration_id: NL_ID })!
    expect(abroad.rates).toEqual([0.2, 0.055])
    const html = renderToStaticMarkup(createElement(SupplierInvoiceReviewContent, {
      supplier: makeSupplier(), invoiceNumber: 'FR-1', invoiceDate: '2026-03-01', dueDate: '2026-03-31', currency: 'SEK',
      reverseCharge: false, items: [row({ vat_rate: 0.055 })], oreRounding: false, bookingMoment: 'issue',
      chartVatTreatments: new Map(), abroad,
    }))
    expect(html).toContain('5,5 %')
    expect(html).toContain(formatAmount(55))
  })
})

describe('the purchase as the form has it', () => {
  it('is none without a live registration, and VAT the supplier charged until a kind is chosen', () => {
    expect(purchaseAbroadOf([], { vat_registration_id: NL_ID })).toBeNull()
    expect(purchaseAbroadOf([NL], { vat_registration_id: '' })).toBeNull()
    expect(purchaseAbroadOf([NL], {})).toBeNull()
    expect(abroadAs()).toMatchObject({ purchase: 'local_vat', selfAssessed: false, rates: [0.21, 0.09] })
    expect(abroadAs('import')).toMatchObject({ purchase: 'import', selfAssessed: true })
  })

  it('has rows that are VAT alone only where the supplier charged the VAT', () => {
    expect(isVatAloneRow({ account_number: '2682' }, abroadAs())).toBe(true)
    expect(isVatAloneRow({ account_number: '2682' }, abroadAs('import'))).toBe(false)
    expect(isVatAloneRow({ account_number: '2681' }, abroadAs())).toBe(false)
    expect(isVatAloneRow({ account_number: '4010' }, abroadAs())).toBe(false)
  })

  it('says why the registration refuses it, by the rules of the save', () => {
    const refusal = (overrides: Partial<Parameters<typeof purchaseAbroadRefusal>[1]>, abroad = abroadAs()) =>
      purchaseAbroadRefusal(abroad, {
        invoice_date: '2026-03-01', delivery_date: null, is_self_billed: false, accountingMethod: 'accrual', currency: 'EUR', rows: [row()], ...overrides,
      })?.code ?? null
    expect(refusal({})).toBeNull()
    expect(refusal({}, abroadAs('eu_acquisition'))).toBeNull()
    expect(refusal({ accountingMethod: 'cash' })).toBe('SI_VAT_REGISTRATION_CASH_METHOD')
    expect(refusal({ is_self_billed: true })).toBe('SI_VAT_REGISTRATION_SELF_BILLED')
    const until = purchaseAbroadOf([{ ...NL, valid_to: '2025-12-31' }], { vat_registration_id: NL_ID })!
    expect(refusal({}, until)).toBe('SI_VAT_REGISTRATION_NOT_ACTIVE')
    const from = (purchase: string) => purchaseAbroadOf([{ ...NL, valid_from: '2026-03-01' }], { vat_registration_id: NL_ID, registration_purchase: purchase as never })!
    expect(refusal({ delivery_date: '2026-01-10' }, from('eu_acquisition'))).toBe('SI_VAT_REGISTRATION_NOT_ACTIVE')
    expect(refusal({ delivery_date: '2026-01-10' }, from('local_vat'))).toBeNull()
    const bare = purchaseAbroadOf([{ ...NL, accounts: [] }], { vat_registration_id: NL_ID })!
    expect(refusal({}, bare)).toBe('SI_VAT_REGISTRATION_ACCOUNT_MISSING')
    expect(refusal({ rows: [row({ vat_rate: 0.25 })] })).toBe('SI_VAT_REGISTRATION_RATE')
  })
})

describe('what the form suggests, and what the person has chosen', () => {
  const dutchInvoice = { supplierCountry: 'NL', chargesVat: true, vatRates: [0.21], buyerVatNumber: null }
  const change = (
    state: Partial<Parameters<typeof suggestedPurchaseChange>[1]>,
    facts: Partial<Parameters<typeof suggestedPurchaseChange>[2]> = {},
  ) => {
    const result = suggestedPurchaseChange(
      [NL],
      {
        vat_registration_id: '', registration_purchase: '', invoice_date: '2026-03-01',
        chosen: { registration: false, purchase: false }, hasDocument: true, ...state,
      },
      { ...dutchInvoice, ...facts },
    )
    return result && (result.abroad ? [result.abroad.registration.country, result.abroad.purchase] : 'Sweden')
  }
  const suggested = { vat_registration_id: NL_ID, registration_purchase: 'local_vat' } as const

  it('takes the registration a document points to, once, and leaves it again with the document\'s supplier', () => {
    expect(change({})).toEqual(['NL', 'local_vat'])
    expect(change(suggested)).toBeNull()
    expect(change(suggested, { supplierCountry: 'SE' })).toBe('Sweden')
    expect(change({ ...suggested, invoice_date: '2025-12-31' })).toBeNull()
  })

  it('leaves a Dutch seller that charged Swedish VAT in Sweden', () => {
    expect(change({}, { vatRates: [0.25] })).toBeNull()
  })

  it('suggests nothing on a form without a document', () => {
    expect(change({ hasDocument: false })).toBeNull()
  })

  it('takes the suggestion back with the document it came from, never a choice', () => {
    expect(change({ ...suggested, hasDocument: false })).toBe('Sweden')
    expect(change({ ...suggested, hasDocument: false, chosen: { registration: true, purchase: true } })).toBeNull()
  })

  it('never replaces a chosen country, Sweden included', () => {
    expect(change({ chosen: { registration: true, purchase: false } })).toBeNull()
    // The Netherlands chosen by hand: the kind follows the supplier until it is chosen too.
    const chosen = { ...suggested, chosen: { registration: true, purchase: false }, hasDocument: false }
    expect(change(chosen, { supplierCountry: 'SE', chargesVat: null })).toEqual(['NL', 'eu_acquisition'])
    expect(change(chosen, { supplierCountry: 'CN', chargesVat: null })).toEqual(['NL', 'import'])
    expect(change(chosen, { supplierCountry: 'NL', chargesVat: null })).toBeNull()
    expect(change({ ...chosen, chosen: { registration: true, purchase: true } }, { supplierCountry: 'SE', chargesVat: null })).toBeNull()
  })
})

describe('what is asked before anything is shown', () => {
  it('asks for registrations only where the kontoplan holds an account one could use', () => {
    const chart = (...numbers: string[]) => numbers.map((account_number) => ({ account_number }))
    expect(chartCanHoldVatRegistration(chart('1930', '2440', '2640', '2641', '2645', '2650', '2670'))).toBe(false)
    expect(chartCanHoldVatRegistration(chart('2641', '2682'))).toBe(true)
  })

  it('reads whether the document charges VAT, or does not say', () => {
    type Reading = NonNullable<Parameters<typeof readingVatFacts>[0]>
    const reading = (vatAmount: number | null, vatRate: number | null, vatNumber: string | null = null) =>
      ({
        totals: { subtotal: null, vatAmount, total: 1210 },
        lineItems: [{ description: 'Varor', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate, accountSuggestion: null }],
        buyer: { name: null, orgNumber: null, vatNumber },
      }) as Reading
    expect(readingVatFacts(reading(210, 21)).chargesVat).toBe(true)
    expect(readingVatFacts(reading(null, 21)).chargesVat).toBe(true)
    expect(readingVatFacts(reading(0, null)).chargesVat).toBe(false)
    expect(readingVatFacts(reading(null, null)).chargesVat).toBeNull()
    expect(readingVatFacts(reading(210, 21)).vatRates).toEqual([0.21])
    expect(readingVatFacts(null)).toEqual({ chargesVat: null, vatRates: [], buyerVatNumber: null })
    expect(readingVatFacts(reading(0, 0, 'NL123456789B01')).buyerVatNumber).toBe('NL123456789B01')
  })
})
