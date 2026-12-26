import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { buildCreditNoteLines } from '@/lib/bookkeeping/invoice-lines'
import { buildInvoicePaymentClearingLines } from '@/lib/bookkeeping/invoice-payment-lines'
import { roundOre } from '@/lib/money'
import { resolveOutstandingAsOf } from '@/lib/reports/reskontra-payments'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { VatTreatment } from '@/types'
import { recordInvoicePaymentRow } from '../invoice-payment-row'
import {
  RegisterBookedInvoiceInputSchema,
  RegisterBookedInvoiceParamsSchema,
  deriveInvoiceVatFromVoucher,
  planBookedInvoiceRegistration,
  receivableInCurrency,
  receivableNetDebit,
  registerBookedInvoice,
  toRegisterBookedInvoiceParams,
  type BookedInvoiceVoucherLine,
  type RegisterBookedInvoiceInput,
} from '../register-booked-invoice'
import { REGISTER_BOOKED_INVOICE_MODE, isRegisterBookedInvoiceParams } from '../register-booked-invoice-mode'
import { rateGivingBack } from '../register-booked-rules'
import { DOMESTIC_REVERSE_CHARGE_NOTICE, EU_REVERSE_CHARGE_NOTICE, EXPORT_SERVICES_NOTICE_SV } from '../vat-rules'

// Reminder sending is off product-wide (reminders-enabled.ts). The warning
// must follow that switch, so the tests set it per case.
const reminders = vi.hoisted(() => ({ sendingEnabled: false }))
vi.mock('@/lib/invoices/reminders-enabled', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/invoices/reminders-enabled')>()
  return {
    ...actual,
    remindersActiveFor: (setting: boolean | null | undefined) => actual.remindersActiveFor(setting, reminders.sendingEnabled),
  }
})

beforeEach(() => {
  reminders.sendingEnabled = false
})

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const VOUCHER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_INVOICE_ID = '55555555-5555-4555-8555-555555555555'

/** An SIE-imported kundfaktura at 25 %: Dr 1510 12 500 / Cr 3001 10 000 / Cr 2611 2 500. */
const SALE_LINES: BookedInvoiceVoucherLine[] = [
  { account_number: '1510', debit_amount: 12500, credit_amount: 0, currency: 'SEK', line_description: null },
  { account_number: '3001', debit_amount: 0, credit_amount: 10000, currency: 'SEK', line_description: null },
  { account_number: '2611', debit_amount: 0, credit_amount: 2500, currency: 'SEK', line_description: null },
]

/** A zero-rated sale of 12 500 on `revenueAccount`. */
const zeroRatedSale = (revenueAccount: string): BookedInvoiceVoucherLine[] => [
  { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
  { account_number: revenueAccount, debit_amount: 0, credit_amount: 12500 },
]

/** 25 % and 6 % on one invoice: Cr 3001 800 / 2611 200 / 3003 292.45 / 2631 17.55. */
const MIXED_RATE_LINES: BookedInvoiceVoucherLine[] = [
  { account_number: '1510', debit_amount: 1310, credit_amount: 0 },
  { account_number: '3001', debit_amount: 0, credit_amount: 800 },
  { account_number: '2611', debit_amount: 0, credit_amount: 200 },
  { account_number: '3003', debit_amount: 0, credit_amount: 292.45 },
  { account_number: '2631', debit_amount: 0, credit_amount: 17.55 },
]

/** A taxed and a momsfri part on one invoice: Cr 3001 1 000 / 2611 250 / 3004 500. */
const TAXED_AND_MOMSFRI_LINES: BookedInvoiceVoucherLine[] = [
  { account_number: '1510', debit_amount: 1750, credit_amount: 0 },
  { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
  { account_number: '2611', debit_amount: 0, credit_amount: 250 },
  { account_number: '3004', debit_amount: 0, credit_amount: 500 },
]

/** A sale of `subtotal` on `revenueAccount` with `vat` on `vatAccount`. */
const taxedSale = (revenueAccount: string, vatAccount: string, subtotal: number, vat: number): BookedInvoiceVoucherLine[] => [
  { account_number: '1510', debit_amount: subtotal + vat, credit_amount: 0 },
  { account_number: revenueAccount, debit_amount: 0, credit_amount: subtotal },
  { account_number: vatAccount, debit_amount: 0, credit_amount: vat },
]

const VOUCHER = {
  id: VOUCHER_ID,
  voucher_series: 'B',
  voucher_number: 45,
  entry_date: '2026-03-02',
  description: 'Kundfaktura 1023 Testkund AB',
  status: 'posted',
  source_type: 'import',
}

const SETTINGS = { invoice_prefix: null, next_invoice_number: 2001, send_invoice_reminders: true, accounting_method: 'accrual', entity_type: 'aktiebolag' }

function input(overrides: Partial<RegisterBookedInvoiceInput> = {}): RegisterBookedInvoiceInput {
  return {
    mode: REGISTER_BOOKED_INVOICE_MODE,
    customer_id: CUSTOMER_ID,
    invoice_number: '1023',
    invoice_date: '2026-03-02',
    due_date: '2026-04-01',
    journal_entry_id: VOUCHER_ID,
    total: 12500,
    remaining_amount: 12500,
    ...overrides,
  }
}

interface Books {
  customer?: Record<string, unknown> | null
  settings?: Record<string, unknown> | null
  /** invoices by invoice_number. */
  numberRows?: unknown[]
  voucher?: Record<string, unknown> | null
  lines?: BookedInvoiceVoucherLine[]
  /** invoices already pointing at the verifikat. */
  holderRows?: unknown[]
  /** Further invoices answers, in order: the issued-spelling lookup and/or the insert and the rollback. */
  laterInvoices?: TableMockResult[]
  payments?: TableMockResult
  /** The company's accounts that belong to a VAT registration in another country. */
  registered?: TableMockResult
}

/** The company's books as the plan reads them (createTableMockSupabase consumes per table, in await order). */
function books(state: Books = {}) {
  return createTableMockSupabase({
    customers: { data: state.customer === undefined ? { id: CUSTOMER_ID, name: 'Testkund AB', email: null } : state.customer },
    company_settings: { data: state.settings === undefined ? SETTINGS : state.settings },
    journal_entries: { data: state.voucher === undefined ? VOUCHER : state.voucher },
    journal_entry_lines: { data: state.lines ?? SALE_LINES },
    invoices: [
      { data: state.numberRows ?? [] },
      { data: state.holderRows ?? [] },
      ...(state.laterInvoices ?? [{ data: { id: 'new-invoice-id' } }]),
    ],
    invoice_payments: state.payments ?? { data: { id: 'payment-row-id' } },
    vat_registration_accounts: state.registered ?? { data: [] },
  })
}

const TODAY = '2026-03-10'

describe('deriveInvoiceVatFromVoucher', () => {
  it('reads subtotal, VAT, rate and treatment from a single-rate sale', () => {
    expect(deriveInvoiceVatFromVoucher(SALE_LINES, 12500)).toEqual({
      ok: true,
      vat: { subtotal: 10000, vatAmount: 2500, vatRate: 25, vatTreatment: 'standard_25', momsRuta: '05', reverseChargeText: null },
    })
  })

  it.each<[string, 12 | 6, string, string, number, VatTreatment]>([
    ['12 %', 12, '3002', '2621', 1200, 'reduced_12'],
    ['6 %', 6, '3003', '2631', 600, 'reduced_6'],
  ])('reads a %s sale the same way', (_label, rate, revenueAccount, vatAccount, vat, treatment) => {
    expect(deriveInvoiceVatFromVoucher(taxedSale(revenueAccount, vatAccount, 10000, vat), 10000 + vat)).toEqual({
      ok: true,
      vat: { subtotal: 10000, vatAmount: vat, vatRate: rate, vatTreatment: treatment, momsRuta: '05', reverseChargeText: null },
    })
  })

  it('accepts VAT up to 1 kr off its rate of the rest of the sale, and refuses it beyond', () => {
    // Öresavrundning on 3740: the subtotal read from the header is 1 000.05, whose 25 % is 250.01.
    const roundedTotal: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 999.8 },
      { account_number: '2611', debit_amount: 0, credit_amount: 249.95 },
      { account_number: '3740', debit_amount: 0, credit_amount: 0.25 },
    ]
    expect(deriveInvoiceVatFromVoucher(roundedTotal, 1250)).toMatchObject({
      ok: true,
      vat: { subtotal: 1000.05, vatAmount: 249.95, vatTreatment: 'standard_25' },
    })
    expect(deriveInvoiceVatFromVoucher(taxedSale('3001', '2611', 1000, 251), 1251).ok).toBe(true)
    expect(deriveInvoiceVatFromVoucher(taxedSale('3001', '2611', 1000, 251.01), 1251.01)).toEqual({
      ok: false,
      reason: 'vat_not_rate_of_subtotal',
    })
  })

  it.each<[string, VatTreatment, string, string | null]>([
    ['3308', 'reverse_charge', '39', EU_REVERSE_CHARGE_NOTICE],
    ['3305', 'export', '40', EXPORT_SERVICES_NOTICE_SV],
    ['3231', 'reverse_charge_domestic', '41', DOMESTIC_REVERSE_CHARGE_NOTICE],
    ['3004', 'exempt', '', null],
  ])('reads a sale without output VAT on %s as %s', (account, treatment, ruta, notice) => {
    expect(deriveInvoiceVatFromVoucher(zeroRatedSale(account), 12500)).toEqual({
      ok: true,
      vat: { subtotal: 12500, vatAmount: 0, vatRate: 0, vatTreatment: treatment, momsRuta: ruta || null, reverseChargeText: notice },
    })
  })

  it('never counts reverse-charge (x4) or import (x5) output VAT as the sale\'s', () => {
    const lines: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 1000, credit_amount: 0 },
      { account_number: '3308', debit_amount: 0, credit_amount: 1000 },
      { account_number: '2614', debit_amount: 0, credit_amount: 250 },
      { account_number: '2645', debit_amount: 250, credit_amount: 0 },
      { account_number: '2615', debit_amount: 0, credit_amount: 40 },
    ]
    const derived = deriveInvoiceVatFromVoucher(lines, 1000)
    expect(derived.ok && derived.vat).toMatchObject({ subtotal: 1000, vatAmount: 0, vatTreatment: 'reverse_charge' })
  })

  it.each<[string, BookedInvoiceVoucherLine[], number, string]>([
    ['VAT at two rates', MIXED_RATE_LINES, 1310, 'mixed_vat_rates'],
    // Registered as standard_25 with subtotal 1 500, its kreditfaktura would
    // take 1 500 out of ruta 05 and leave ruta 42 untouched.
    ['taxed and momsfri revenue (3001, 2611 and 3004)', TAXED_AND_MOMSFRI_LINES, 1750, 'mixed_exempt'],
    [
      // Registered as reverse_charge, its kreditfaktura would put the momsfri
      // 500 into ruta 39 and the periodisk sammanställning.
      'EU services and momsfri revenue (3308 and 3004)',
      [
        { account_number: '1510', debit_amount: 1500, credit_amount: 0 },
        { account_number: '3308', debit_amount: 0, credit_amount: 1000 },
        { account_number: '3004', debit_amount: 0, credit_amount: 500 },
      ],
      1500,
      'mixed_exempt',
    ],
    ['an untaxed part on the taxed account (250 is not 25 % of 1 500)', taxedSale('3001', '2611', 1500, 250), 1750, 'vat_not_rate_of_subtotal'],
    [
      // Begagnad vara sold for 10 000 bought for 6 000: VAT is 20 % of the
      // 4 000 margin, not 25 % of the price.
      'VAT under vinstmarginalbeskattning (2616)',
      [
        { account_number: '1510', debit_amount: 10000, credit_amount: 0 },
        { account_number: '3211', debit_amount: 0, credit_amount: 9200 },
        { account_number: '2616', debit_amount: 0, credit_amount: 800 },
      ],
      10000,
      'margin_scheme_vat',
    ],
    [
      'zero-rated revenue next to output VAT',
      [
        { account_number: '1510', debit_amount: 2250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { account_number: '3308', debit_amount: 0, credit_amount: 1000 },
      ],
      2250,
      'zero_rated_with_vat',
    ],
    [
      'two zero-rated treatments',
      [
        { account_number: '1510', debit_amount: 2000, credit_amount: 0 },
        { account_number: '3308', debit_amount: 0, credit_amount: 1000 },
        { account_number: '3305', debit_amount: 0, credit_amount: 1000 },
      ],
      2000,
      'mixed_zero_rated',
    ],
    ['EU goods (3108)', zeroRatedSale('3108'), 12500, 'goods_abroad'],
    ['exported goods (3105)', zeroRatedSale('3105'), 12500, 'goods_abroad'],
    ['trepartshandel (3107)', zeroRatedSale('3107'), 12500, 'goods_abroad'],
    [
      'vilande utgående moms',
      [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
        { account_number: '2618', debit_amount: 0, credit_amount: 2500 },
      ],
      12500,
      'vilande_vat',
    ],
    [
      'negative output VAT',
      [
        { account_number: '1510', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2611', debit_amount: 100, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1100 },
      ],
      1000,
      'implausible_vat',
    ],
  ])('refuses %s', (_label, lines, total, reason) => {
    expect(deriveInvoiceVatFromVoucher(lines, total)).toEqual({ ok: false, reason })
  })
})

describe('receivableNetDebit', () => {
  it('nets debits and credits on 151x only', () => {
    expect(receivableNetDebit(SALE_LINES)).toBe(12500)
    expect(receivableNetDebit([
      { account_number: '1930', debit_amount: 500, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 500 },
    ])).toBe(-500)
  })
})

describe('RegisterBookedInvoiceInputSchema', () => {
  const valid = {
    customer_id: CUSTOMER_ID,
    invoice_number: ' 1023 ',
    invoice_date: '2026-03-02',
    due_date: '2026-04-01',
    journal_entry_id: VOUCHER_ID,
    total: 12500,
  }
  const issues = (value: Record<string, unknown>) =>
    RegisterBookedInvoiceInputSchema.safeParse(value).error?.issues.map((issue) => issue.path.join('.') || issue.code)

  it('defaults the remaining balance to the total and trims the number', () => {
    const parsed = RegisterBookedInvoiceInputSchema.parse({ ...valid, currency: ' sek ' })
    const params = toRegisterBookedInvoiceParams(parsed)
    expect(params).toMatchObject({ mode: REGISTER_BOOKED_INVOICE_MODE, invoice_number: '1023', remaining_amount: 12500, currency: 'SEK' })
    expect(RegisterBookedInvoiceParamsSchema.safeParse(params).success).toBe(true)
    expect(isRegisterBookedInvoiceParams(params)).toBe(true)
    expect(isRegisterBookedInvoiceParams({ customer_id: CUSTOMER_ID, items: [] })).toBe(false)
  })

  it('refuses a due date before the invoice date, a balance above the total, öre fractions and unknown keys', () => {
    expect(issues({ ...valid, due_date: '2026-03-01' })).toEqual(['due_date'])
    expect(issues({ ...valid, remaining_amount: 12500.01 })).toEqual(['remaining_amount'])
    expect(issues({ ...valid, total: 100.005 })).toEqual(['total'])
    expect(issues({ ...valid, remaining_amount: 0 })).toEqual(['remaining_amount'])
    expect(issues({ ...valid, items: [] })).toEqual(['unrecognized_keys'])
    expect(issues({ ...valid, currency: 'euro' })).toEqual(['currency'])
  })

  it('needs the reskontra date for a partly paid invoice, on or after the invoice date and not in the future', () => {
    const nextYear = `${Number(todayIsoStockholm().slice(0, 4)) + 1}-01-01`
    expect(issues({ ...valid, remaining_amount: 5000 })).toEqual(['balance_as_of'])
    expect(issues({ ...valid, remaining_amount: 5000, balance_as_of: '2026-03-01' })).toEqual(['balance_as_of'])
    expect(issues({ ...valid, remaining_amount: 5000, balance_as_of: nextYear })).toEqual(['balance_as_of'])
    expect(issues({ ...valid, remaining_amount: 5000, balance_as_of: '2026-03-31' })).toBeUndefined()
    // Unpaid: nothing to date.
    expect(issues(valid)).toBeUndefined()
  })
})

describe('planBookedInvoiceRegistration', () => {
  it('plans an unpaid invoice from the verifikat with no warnings when it names the invoice', async () => {
    const { supabase } = books()
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })

    expect(result).toEqual({
      ok: true,
      plan: {
        customerName: 'Testkund AB',
        voucher: { journalEntryId: VOUCHER_ID, label: 'B45', entryDate: '2026-03-02', description: 'Kundfaktura 1023 Testkund AB' },
        linksInvoiceId: null,
        invoiceDate: '2026-03-02',
        dueDate: '2026-04-01',
        status: 'sent',
        // SEK: no rate, and the kronor are the invoice's own amounts.
        currency: 'SEK',
        exchangeRate: null,
        totalSek: 12500,
        subtotalSek: 10000,
        vatAmountSek: 2500,
        total: 12500,
        subtotal: 10000,
        vatAmount: 2500,
        vatRate: 25,
        vatTreatment: 'standard_25',
        momsRuta: '05',
        reverseChargeText: null,
        paidAmount: 0,
        remainingAmount: 12500,
        paidAsOf: null,
        warnings: [],
      },
    })
  })

  it('carries the reskontra balance of a partly paid invoice as paid_amount, dated the reskontra\'s date', async () => {
    const { supabase } = books()
    const result = await planBookedInvoiceRegistration(
      supabase as never, COMPANY_ID, input({ remaining_amount: 5000, balance_as_of: '2026-03-31' }), { today: TODAY },
    )
    expect(result.ok && result.plan).toMatchObject({ status: 'partially_paid', paidAmount: 7500, remainingAmount: 5000, paidAsOf: '2026-03-31' })
  })

  it('says an overdue registered invoice is not reminded by itself, only while reminders are on, product-wide and for the company', async () => {
    const overdue = { today: '2026-05-01' }
    const customer = { id: CUSTOMER_ID, name: 'Testkund AB', email: 'faktura@example.test' }
    const codes = async (state: Books, overrides: Partial<RegisterBookedInvoiceInput> = {}) => {
      const result = await planBookedInvoiceRegistration(books(state).supabase as never, COMPANY_ID, input(overrides), overdue)
      return result.ok ? result.plan.warnings : []
    }

    // Product-wide switch off: no reminder goes out for any invoice, so there is nothing to tell apart.
    expect(await codes({ customer })).toEqual([])

    reminders.sendingEnabled = true
    const warned = await codes({ customer })
    // The ladder follows only invoices sent from here: never one with no delivery history (policy.ts).
    expect(warned.map((w) => w.code)).toEqual(['REGISTER_OVERDUE_NOT_REMINDED'])
    expect(warned[0].message_sv).toContain('får inga påminnelser av sig själv')
    // Due today is on time: nothing to say yet.
    expect(await codes({ customer }, { due_date: overdue.today })).toEqual([])
    expect(warned[0].message_sv).not.toContain('Stäng av')
    // Partly paid is owed too.
    expect((await codes({ customer }, { remaining_amount: 100, balance_as_of: '2026-03-31' })).map((w) => w.code)).toEqual(['REGISTER_OVERDUE_NOT_REMINDED'])
    expect(await codes({ customer, settings: { ...SETTINGS, send_invoice_reminders: false } })).toEqual([])
    expect(await codes({ customer: { ...customer, email: null } })).toEqual([])
  })

  it('warns when the verifikat neither names the invoice number nor sits near the invoice date', async () => {
    const { supabase } = books({ voucher: { ...VOUCHER, description: 'Försäljning', entry_date: '2025-03-02' } })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(result.ok && result.plan.warnings.map((w) => w.code)).toEqual(['REGISTER_VOUCHER_TEXT', 'REGISTER_VOUCHER_DATE'])
  })

  it.each<[string, Books, string, Partial<RegisterBookedInvoiceInput>?]>([
    ['a company on kontantmetoden', { settings: { ...SETTINGS, accounting_method: 'cash' } }, 'INVOICE_REGISTER_CASH_METHOD'],
    ['an invoice the reskontra lists in euro', {}, 'INVOICE_REGISTER_FOREIGN_CURRENCY', { currency: 'EUR' }],
    ['an unknown customer', { customer: null }, 'CUSTOMER_NOT_FOUND'],
    ['a number already in the register', { numberRows: [{ id: OTHER_INVOICE_ID }] }, 'INVOICE_REGISTER_NUMBER_TAKEN'],
    ['an unknown verifikat', { voucher: null }, 'INVOICE_REGISTER_VOUCHER_NOT_FOUND'],
    ['a reversed verifikat', { voucher: { ...VOUCHER, status: 'reversed' } }, 'INVOICE_REGISTER_VOUCHER_NOT_POSTED'],
    ['a storno', { voucher: { ...VOUCHER, source_type: 'storno' } }, 'INVOICE_REGISTER_VOUCHER_NOT_SALE'],
    ['a year-end entry', { voucher: { ...VOUCHER, source_type: 'year_end' } }, 'INVOICE_REGISTER_VOUCHER_NOT_SALE'],
    ['a verifikat that books another invoice', { holderRows: [{ id: OTHER_INVOICE_ID, invoice_number: '1022' }] }, 'INVOICE_REGISTER_VOUCHER_TAKEN'],
    [
      'a receivable booked in euro',
      { lines: SALE_LINES.map((line) => (line.account_number === '1510' ? { ...line, currency: 'EUR' } : line)) },
      'INVOICE_REGISTER_FOREIGN_CURRENCY',
    ],
    [
      'a payment verifikat (credits 1510)',
      {
        lines: [
          { account_number: '1930', debit_amount: 12500, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 12500 },
        ],
      },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'a kontantmetod sale (no 151x line)',
      {
        lines: [
          { account_number: '1930', debit_amount: 12500, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
        ],
      },
      'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    ],
    [
      'a samlingsverifikat for several invoices',
      { lines: [...SALE_LINES, { account_number: '1510', debit_amount: 625, credit_amount: 0 }, { account_number: '3001', debit_amount: 0, credit_amount: 625 }] },
      'INVOICE_REGISTER_AMOUNT_MISMATCH',
    ],
    [
      'a ROT/RUT invoice (Skatteverket share on 1513)',
      {
        lines: [
          { account_number: '1510', debit_amount: 8500, credit_amount: 0 },
          { account_number: '1513', debit_amount: 4000, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
        ],
      },
      'INVOICE_REGISTER_VOUCHER_UNSUPPORTED',
    ],
    ['an EU goods sale', { lines: zeroRatedSale('3108') }, 'INVOICE_REGISTER_VOUCHER_UNSUPPORTED'],
  ])('refuses %s', async (_label, state, code, overrides = {}) => {
    const { supabase } = books(state)
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(overrides), { today: TODAY })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.code).toBe(code)
  })

  it('refuses a mixed-rate invoice: a kreditfaktura of it could not reverse each rate\'s VAT', async () => {
    const { supabase } = books({ lines: MIXED_RATE_LINES })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: 1310, remaining_amount: 1310 }), { today: TODAY })
    expect(!result.ok && result).toMatchObject({ code: 'INVOICE_REGISTER_VOUCHER_UNSUPPORTED', details: { reason: 'mixed_vat_rates' } })
    expect(!result.ok && result.message).toMatch(/B45 books output VAT at more than one rate/)
  })

  it('refuses taxed and momsfri revenue on one verifikat, naming the ruta 42 accounts', async () => {
    const { supabase } = books({ lines: TAXED_AND_MOMSFRI_LINES })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: 1750, remaining_amount: 1750 }), { today: TODAY })
    expect(!result.ok && result).toMatchObject({ code: 'INVOICE_REGISTER_VOUCHER_UNSUPPORTED', details: { reason: 'mixed_exempt' } })
    expect(!result.ok && result.message).toMatch(/B45 books momsfri revenue \(ruta 42: 3004, 3100, 3404, 3980 or 3994\) next to output VAT/)
  })

  it('names the untaxed part, momsfri revenue and VMB in the registry sentence the approver reads', () => {
    const entry = getErrorEntry('INVOICE_REGISTER_VOUCHER_UNSUPPORTED')
    expect(entry?.message_sv).toMatch(/en del utan moms, momsfri försäljning/)
    expect(entry?.message_sv).toMatch(/vinstmarginalbeskattning/)
    expect(entry?.message_en).toMatch(/an untaxed part, momsfri or zero-rated sales next to VAT/)
    expect(entry?.message_en).toMatch(/vinstmarginalbeskattning \(VMB\)/)
  })

  describe('an untaxed part on revenue accounts of its own (hyra with el at 25 %)', () => {
    const rent = (el: number, vat: number): BookedInvoiceVoucherLine[] => [
      { account_number: '1510', debit_amount: 10000 + el + vat, credit_amount: 0 },
      { account_number: '3011', debit_amount: 0, credit_amount: 10000 },
      { account_number: '3013', debit_amount: 0, credit_amount: el },
      { account_number: '2611', debit_amount: 0, credit_amount: vat },
    ]

    it('registers it with the verifikat\'s totals and says it cannot be credited', async () => {
      const { supabase } = books({ lines: rent(1000, 250) })
      const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: 11250, remaining_amount: 11250 }), { today: TODAY })
      expect(result.ok && result.plan).toMatchObject({ total: 11250, subtotal: 11000, vatAmount: 250, vatRate: 25, vatTreatment: 'standard_25' })
      expect(result.ok && result.plan.warnings.map((w) => w.code)).toContain('REGISTER_NOT_CREDITABLE')
    })

    it('takes the account declared as taxed as the taxed part', () => {
      const lines = rent(1000, 250).map((l) => (l.account_number === '3013' ? { ...l, account_number: '3001' } : l))
      const derived = deriveInvoiceVatFromVoucher(lines, 11250)
      expect(derived.ok && derived.vat.untaxedPart).toBe(10000)
    })

    it('leaves an exchange difference out of the untaxed part it names', () => {
      const [receivable, ...rest] = rent(1000, 250)
      const lines = [{ ...receivable, debit_amount: 11300 }, ...rest, { account_number: '3960', debit_amount: 0, credit_amount: 50 }]
      const derived = deriveInvoiceVatFromVoucher(lines, 11300)
      expect(derived.ok && derived.vat).toMatchObject({ subtotal: 11050, untaxedPart: 10000 })
    })

    it('finds the taxed part across several accounts and an öresavrundning', () => {
      const lines: BookedInvoiceVoucherLine[] = [
        { account_number: '1510', debit_amount: 11774, credit_amount: 0 },
        { account_number: '3011', debit_amount: 0, credit_amount: 10485 },
        { account_number: '3012', debit_amount: 0, credit_amount: 152 },
        { account_number: '3013', debit_amount: 0, credit_amount: 879.1 },
        { account_number: '2611', debit_amount: 0, credit_amount: 257.78 },
        { account_number: '3740', debit_amount: 0, credit_amount: 0.12 },
      ]
      const derived = deriveInvoiceVatFromVoucher(lines, 11774)
      expect(derived.ok && derived.vat.vatAmount).toBe(257.78)
      expect(derived.ok && Math.abs((derived.vat.untaxedPart ?? 0) - 10485)).toBeLessThanOrEqual(1)
    })

    it.each<[string, BookedInvoiceVoucherLine[], number]>([
      ['VAT that is 25 % of no group of accounts', rent(1000, 400), 11400],
      ['an untaxed part on an account that is always declared as taxed', [
        { account_number: '1510', debit_amount: 1750, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '3002', debit_amount: 0, credit_amount: 500 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ], 1750],
      ['a taxed part that is only öresavrundning', [
        { account_number: '1510', debit_amount: 1000, credit_amount: 0 },
        { account_number: '3011', debit_amount: 0, credit_amount: 999.5 },
        { account_number: '3740', debit_amount: 0, credit_amount: 0.4 },
        { account_number: '2611', debit_amount: 0, credit_amount: 0.1 },
      ], 1000],
      ['part of the amount outside class 3', [
        { account_number: '1510', debit_amount: 11250, credit_amount: 0 },
        { account_number: '2990', debit_amount: 0, credit_amount: 10000 },
        { account_number: '3013', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ], 11250],
    ])('still refuses %s', (_label, lines, total) => {
      expect(deriveInvoiceVatFromVoucher(lines, total)).toMatchObject({ ok: false, reason: 'vat_not_rate_of_subtotal' })
    })
  })

  it("refuses a sale on the accounts of a VAT registration abroad: read as Swedish it is momsfri, and its kreditfaktura would move ruta 42", async () => {
    const lines = taxedSale('3110', '2680', 10000, 2100)
    const { supabase } = books({ lines, registered: { data: [{ account_number: '3110', registration: { country: 'NL' } }] } })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: 12100, remaining_amount: 12100 }), { today: TODAY })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_REGISTER_VOUCHER_UNSUPPORTED', details: { reason: 'vat_registration_abroad' } })
    // A line of 0 on such an account books nothing abroad: the sale is Swedish.
    const swedish = books({
      lines: [...taxedSale('3001', '2611', 10000, 2500), { ...lines[1]!, debit_amount: 0, credit_amount: 0 }],
      registered: { data: [{ account_number: '3110', registration: { country: 'NL' } }] },
    })
    const kept = await planBookedInvoiceRegistration(swedish.supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(kept).toMatchObject({ ok: true })
  })

  it('registers a Swedish sale of a company that has such a registration', async () => {
    const { supabase } = books({ registered: { data: [{ account_number: '3110', registration: { country: 'NL' } }] } })
    expect(await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })).toMatchObject({ ok: true })
  })

  it('registers nothing when those accounts cannot be read', async () => {
    const { supabase } = books({ registered: { data: null, error: { message: 'connection lost' } } })
    await expect(planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })).rejects.toMatchObject({
      message: expect.stringContaining('connection lost'),
    })
  })

  it('refuses the opening balance: its 1510 sums every receivable and its VAT lines are year-end balances', async () => {
    const ibLines: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
      { account_number: '1930', debit_amount: 80000, credit_amount: 0 },
      { account_number: '2611', debit_amount: 0, credit_amount: 1800 },
      { account_number: '2081', debit_amount: 0, credit_amount: 25000 },
      { account_number: '2099', debit_amount: 0, credit_amount: 65700 },
    ]
    const { supabase } = books({ voucher: { ...VOUCHER, source_type: 'opening_balance', entry_date: '2026-01-01' }, lines: ibLines })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ invoice_date: '2025-12-20', due_date: '2026-01-19' }), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_OPENING_BALANCE')
    expect(!result.ok && result.message).toMatch(/Import the SIE file of the year the invoice was booked in/)
  })

  it('refuses a number in Accounted\'s own series that the counter has not passed', async () => {
    const { supabase } = books({ settings: { ...SETTINGS, next_invoice_number: 1 } })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_NUMBER_IN_SERIES')
    expect(!result.ok && result.details).toEqual({ invoice_number: '1023', next_invoice_number: 1, invoice_prefix: null })
  })

  it('lets a number outside the series through whatever the counter says', async () => {
    const { supabase } = books({ settings: { ...SETTINGS, invoice_prefix: 'F', next_invoice_number: 1 } })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(result.ok).toBe(true)
  })

  it('treats "12" as the löpnummer Accounted already issued as "012"', async () => {
    const { supabase, findCalls } = books({
      settings: { ...SETTINGS, next_invoice_number: 58 },
      laterInvoices: [{ data: [{ id: OTHER_INVOICE_ID }] }],
    })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ invoice_number: '12' }), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_NUMBER_TAKEN')
    expect(findCalls('invoices', 'eq')).toContainEqual(['invoice_number', '012'])
  })
})

describe('registerBookedInvoice', () => {
  it('writes one invoices row linked to the verifikat and nothing to the journal', async () => {
    const { supabase, calls, findCall } = books()
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })

    expect(result).toMatchObject({ ok: true, invoiceId: 'new-invoice-id' })
    // SEK: no rate (null, the columns' default), and the kronor columns are the amounts themselves.
    expect(findCall('invoices', 'insert')?.[0]).toEqual({
      user_id: USER_ID,
      company_id: COMPANY_ID,
      customer_id: CUSTOMER_ID,
      invoice_number: '1023',
      invoice_date: '2026-03-02',
      due_date: '2026-04-01',
      status: 'sent',
      document_type: 'invoice',
      currency: 'SEK',
      exchange_rate: null,
      exchange_rate_date: null,
      subtotal: 10000,
      subtotal_sek: 10000,
      vat_amount: 2500,
      vat_amount_sek: 2500,
      total: 12500,
      total_sek: 12500,
      vat_rate: 25,
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
      paid_amount: 0,
      remaining_amount: 12500,
      journal_entry_id: VOUCHER_ID,
    })
    const writes = calls.filter((call) => ['insert', 'update', 'upsert', 'delete'].includes(call.method))
    expect(writes.map((call) => `${call.method} ${call.table}`)).toEqual(['insert invoices'])
    expect(calls.some((call) => call.table.startsWith('rpc:'))).toBe(false)
  })

  it('dates the part already paid with one payment row on the reskontra\'s date, without a verifikat', async () => {
    const { supabase, calls, findCall } = books()
    const result = await registerBookedInvoice(
      supabase as never, COMPANY_ID, USER_ID, input({ remaining_amount: 5000, balance_as_of: '2026-03-31' }), { today: TODAY },
    )

    expect(result).toMatchObject({ ok: true, invoiceId: 'new-invoice-id' })
    expect(findCall('invoices', 'insert')?.[0]).toMatchObject({ status: 'partially_paid', paid_amount: 7500, remaining_amount: 5000 })
    expect(findCall('invoice_payments', 'insert')?.[0]).toEqual({
      user_id: USER_ID,
      company_id: COMPANY_ID,
      invoice_id: 'new-invoice-id',
      payment_date: '2026-03-31',
      amount: 7500,
      currency: 'SEK',
      exchange_rate: null,
      journal_entry_id: null,
      transaction_id: null,
      notes: 'Betalt före registreringen enligt kundreskontran per 2026-03-31',
      // Payment provenance (20261012030300): not from the collections provider.
      source: null,
      external_ref: null,
      // Carried over from the old system's kundreskontra (src/lib/links/link-basis.ts).
      link_basis: 'import_carried_over',
      link_evidence: null,
    })
    const writes = calls.filter((call) => ['insert', 'update', 'upsert', 'delete'].includes(call.method))
    expect(writes.map((call) => `${call.method} ${call.table}`)).toEqual(['insert invoices', 'insert invoice_payments'])
    expect(calls.some((call) => call.table.startsWith('rpc:'))).toBe(false)
  })

  it('undoes the registration when the payment row cannot be written', async () => {
    const { supabase, calls } = books({
      laterInvoices: [{ data: { id: 'new-invoice-id' } }, { data: null }],
      payments: { error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    await expect(
      registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input({ remaining_amount: 5000, balance_as_of: '2026-03-31' }), { today: TODAY }),
    ).rejects.toMatchObject({ code: '57014' })
    const writes = calls.filter((call) => ['insert', 'update', 'upsert', 'delete'].includes(call.method))
    expect(writes.map((call) => `${call.method} ${call.table}`)).toEqual(['insert invoices', 'insert invoice_payments', 'delete invoices'])
  })

  it('keeps the as-of reskontra right once the rest is paid in Accounted (balansspecifikation for 1510)', async () => {
    const { supabase, findCall } = books()
    await registerBookedInvoice(
      supabase as never, COMPANY_ID, USER_ID, input({ remaining_amount: 5000, balance_as_of: '2026-03-31' }), { today: TODAY },
    )
    const registered = findCall('invoice_payments', 'insert')?.[0] as { amount: number; payment_date: string }

    // The rest arrives later and is recorded by the one payment-row writer.
    const later = createTableMockSupabase({ invoice_payments: { data: { id: 'later-row' } } })
    await recordInvoicePaymentRow(later.supabase as never, {
      userId: USER_ID,
      companyId: COMPANY_ID,
      invoice: { id: 'new-invoice-id', currency: 'SEK', exchange_rate: null, paid_amount: 7500 },
      paymentDate: '2026-05-15',
      newPaidAmount: 12500,
      journalEntryId: 'payment-voucher',
      linkBasis: { basis: 'user_confirmed' },
    })
    const paidLater = later.findCall('invoice_payments', 'insert')?.[0] as { amount: number; payment_date: string }

    const rows = [registered, paidLater]
    const outstandingAt = (asOf: string) =>
      resolveOutstandingAsOf(
        { id: 'new-invoice-id', paid_at: '2026-05-15T00:00:00Z' },
        12500,
        0,
        {
          paidThrough: new Map([['new-invoice-id', rows.filter((row) => row.payment_date <= asOf).reduce((sum, row) => sum + row.amount, 0)]]),
          hasRows: new Set(['new-invoice-id']),
        },
        asOf,
      ).outstanding

    expect(outstandingAt('2026-12-31')).toBe(0)
    expect(outstandingAt('2026-04-30')).toBe(5000)
  })

  it('writes nothing when a rule refuses', async () => {
    const { supabase, calls } = books({ voucher: { ...VOUCHER, status: 'reversed' } })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VOUCHER_NOT_POSTED')
    expect(calls.filter((call) => call.method === 'insert')).toEqual([])
  })

  it('answers a number taken between the plan and the insert as taken', async () => {
    const { supabase } = books({ laterInvoices: [{ error: { code: '23505', message: 'duplicate key value violates unique constraint' } }] })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_NUMBER_TAKEN')
  })

  it('answers a sale verifikat claimed between the plan and the insert as taken', async () => {
    const { supabase } = books({ laterInvoices: [{ error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_invoices_journal_entry_id_unique"' } }] })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VOUCHER_TAKEN')
  })
})

/**
 * crm#1302: a migrated company's register held the invoice already, under its
 * own number and with its lines, but without the verifikat that booked it
 * (invoices.journal_entry_id null). The registration refused the number as
 * taken, and book_invoice would book the sale a second time, so nothing the
 * user or their agent could reach linked the row: the invoice read as
 * unbooked with its sale in the books. The registration now links that row,
 * after the same corroboration, and writes nothing else.
 */
describe('an invoice in the register without its verifikat', () => {
  const EXISTING_ID = '66666666-6666-4666-8666-666666666666'
  /** The migrated row: same number, customer and total, items of its own, no link. */
  const unlinked = (overrides: Record<string, unknown> = {}) => ({
    id: EXISTING_ID,
    customer_id: CUSTOMER_ID,
    invoice_date: '2026-03-01',
    due_date: '2026-03-31',
    status: 'sent',
    document_type: 'invoice',
    currency: 'SEK',
    exchange_rate: null,
    total: 12500,
    total_sek: 12500,
    subtotal: 10000,
    subtotal_sek: 10000,
    vat_amount: 2500,
    vat_amount_sek: 2500,
    vat_rate: 25,
    vat_treatment: 'standard_25',
    moms_ruta: '05',
    reverse_charge_text: null,
    paid_amount: 0,
    remaining_amount: 12500,
    journal_entry_id: null,
    ...overrides,
  })

  it('plans a link to the row the register already holds, read from that row', async () => {
    const { supabase } = books({ numberRows: [unlinked({ status: 'partially_paid', paid_amount: 2000, remaining_amount: 10500 })] })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })

    expect(result.ok && result.plan).toMatchObject({
      linksInvoiceId: EXISTING_ID,
      voucher: { journalEntryId: VOUCHER_ID, label: 'B45' },
      // The row's own dates and payment state, never the caller's.
      invoiceDate: '2026-03-01',
      dueDate: '2026-03-31',
      status: 'partially_paid',
      paidAmount: 2000,
      remainingAmount: 10500,
      paidAsOf: null,
      total: 12500,
      totalSek: 12500,
    })
  })

  it('writes only the link, from null, and nothing to the journal or the payments', async () => {
    const { supabase, calls, findCall } = books({
      numberRows: [unlinked()],
      laterInvoices: [{ data: [{ id: EXISTING_ID }] }],
    })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })

    expect(result).toMatchObject({ ok: true, invoiceId: EXISTING_ID })
    expect(findCall('invoices', 'update')?.[0]).toEqual({ journal_entry_id: VOUCHER_ID })
    const filters = calls.filter((call) => call.table === 'invoices' && ['eq', 'is'].includes(call.method)).map((call) => [call.method, ...call.args])
    expect(filters).toEqual(expect.arrayContaining([
      ['eq', 'id', EXISTING_ID],
      ['eq', 'company_id', COMPANY_ID],
      ['is', 'journal_entry_id', null],
    ]))
    const writes = calls.filter((call) => ['insert', 'update', 'upsert', 'delete'].includes(call.method))
    expect(writes.map((call) => `${call.method} ${call.table}`)).toEqual(['update invoices'])
    expect(calls.some((call) => call.table.startsWith('rpc:'))).toBe(false)
  })

  it('links the ticket\'s case: a momsfri 2 800 kr B-verifikat (Dr 1510 / Cr 3004) and the migrated open invoice it booked', async () => {
    const momsfri: BookedInvoiceVoucherLine[] = [
      { account_number: '3004', debit_amount: 0, credit_amount: 2800, currency: 'SEK' },
      { account_number: '1510', debit_amount: 2800, credit_amount: 0, currency: 'SEK' },
    ]
    const row = unlinked({ total: 2800, total_sek: 2800, subtotal: 2800, subtotal_sek: 2800, vat_amount: 0, vat_amount_sek: 0, vat_rate: 0, vat_treatment: 'exempt', moms_ruta: null, remaining_amount: 2800 })
    const { supabase, findCall } = books({
      numberRows: [row],
      voucher: { ...VOUCHER, voucher_number: 234, description: 'Kundfaktura 2995' },
      lines: momsfri,
      laterInvoices: [{ data: [{ id: EXISTING_ID }] }],
    })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input({ invoice_number: '2995', total: 2800, remaining_amount: 2800 }), { today: TODAY })

    expect(result).toMatchObject({ ok: true, invoiceId: EXISTING_ID, plan: { voucher: { label: 'B234' }, vatTreatment: 'exempt' } })
    expect(findCall('invoices', 'update')?.[0]).toEqual({ journal_entry_id: VOUCHER_ID })
  })

  it('links a paid row too: the link is metadata, the payments stay as they are', async () => {
    const { supabase } = books({
      numberRows: [unlinked({ status: 'paid', paid_amount: 12500, remaining_amount: 0 })],
      laterInvoices: [{ data: [{ id: EXISTING_ID }] }],
    })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(result.ok && result.plan).toMatchObject({ linksInvoiceId: EXISTING_ID, status: 'paid', remainingAmount: 0 })
  })

  it('answers a row linked between the plan and the write as taken', async () => {
    const { supabase } = books({ numberRows: [unlinked()], laterInvoices: [{ data: [] }] })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_NUMBER_TAKEN')
  })

  it('answers another invoice claiming the sale verifikat during the link write as voucher taken', async () => {
    const { supabase } = books({
      numberRows: [unlinked()],
      laterInvoices: [{ error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_invoices_journal_entry_id_unique"' } }],
    })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VOUCHER_TAKEN')
  })

  it.each<[string, Record<string, unknown>]>([
    ['a row that already has its verifikat', { journal_entry_id: OTHER_INVOICE_ID }],
    ['a draft', { status: 'draft' }],
    ['a cancelled row', { status: 'cancelled' }],
    ['a row with no status (the column default, draft)', { status: null }],
    ['a quote under the number', { document_type: 'quote' }],
    ['another customer', { customer_id: OTHER_INVOICE_ID }],
    ['another total (an old-shape kreditfaktura)', { total: -12500, total_sek: -12500 }],
    ['another currency', { currency: 'EUR' }],
  ])('keeps the number taken for %s', async (_name, overrides) => {
    const { supabase, calls } = books({ numberRows: [unlinked(overrides)] })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_NUMBER_TAKEN')
    expect(!result.ok && result.details).toMatchObject({ invoice_id: EXISTING_ID })
    expect(calls.filter((call) => ['insert', 'update'].includes(call.method))).toEqual([])
  })

  it('runs every verifikat rule on the link: a reversed one, another invoice\'s, a wrong amount', async () => {
    const cases: [Books, string][] = [
      [{ voucher: { ...VOUCHER, status: 'reversed' } }, 'INVOICE_REGISTER_VOUCHER_NOT_POSTED'],
      [{ holderRows: [{ id: OTHER_INVOICE_ID, invoice_number: '1022' }] }, 'INVOICE_REGISTER_VOUCHER_TAKEN'],
      [{ voucher: { ...VOUCHER, source_type: 'opening_balance' } }, 'INVOICE_REGISTER_OPENING_BALANCE'],
      [{ lines: taxedSale('3001', '2611', 8000, 2000) }, 'INVOICE_REGISTER_AMOUNT_MISMATCH'],
    ]
    for (const [state, code] of cases) {
      const { supabase } = books({ numberRows: [unlinked()], ...state })
      const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
      expect(!result.ok && result.code).toBe(code)
    }
  })

  it.each([
    ['links a row whose öre the verifikat rounds away on 1510', { total: 12499.75, total_sek: 12499.75 }, true],
    ['not a ROT/RUT row, which is booked at its exact total', { total: 12499.75, total_sek: 12499.75, deduction_total: 3000 }, false],
    ['nor a gap that is not the rounding to whole kronor', { total: 12499.25, total_sek: 12499.25 }, false],
  ])('%s', async (_what, overrides, links) => {
    const { supabase } = books({ numberRows: [unlinked(overrides)] })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: overrides.total }), { today: TODAY })
    expect(result.ok ? result.plan.linksInvoiceId : result.code).toBe(links ? EXISTING_ID : 'INVOICE_REGISTER_AMOUNT_MISMATCH')
  })

  describe('whose VAT is not what the verifikat books (#5747)', () => {
    const plan = async (row: Record<string, unknown>, state: Books = {}, overrides: Partial<RegisterBookedInvoiceInput> = {}) => {
      const { supabase } = books({ numberRows: [unlinked(row)], ...state })
      return planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(overrides), { today: TODAY })
    }
    /** As a migration leaves it when the source states no VAT. */
    const VAT_UNKNOWN = { subtotal: 12500, subtotal_sek: 12500, vat_amount: 0, vat_amount_sek: 0, vat_rate: null }

    it('refuses the row a migration left without VAT, says both amounts and writes nothing', async () => {
      const { supabase, calls } = books({ numberRows: [unlinked(VAT_UNKNOWN)] })
      const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input(), { today: TODAY })
      expect(result).toMatchObject({
        ok: false,
        code: 'INVOICE_REGISTER_VAT_MISMATCH',
        message: expect.stringMatching(/books 2500 SEK of VAT, but a credit note .* would reverse 0 SEK/),
        details: { booked_vat_sek: 2500, credited_vat_sek: 0, invoice_id: EXISTING_ID },
      })
      expect(calls.filter((call) => ['insert', 'update'].includes(call.method))).toEqual([])
    })

    it.each<[string, Record<string, unknown>, BookedInvoiceVoucherLine[]]>([
      ['VAT on the invoice and none in the verifikat', {}, [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3004', debit_amount: 0, credit_amount: 12500 },
      ]],
      ['VAT of only part of the sale', {}, [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 4000 },
        { account_number: '3004', debit_amount: 0, credit_amount: 7500 },
        { account_number: '2611', debit_amount: 0, credit_amount: 1000 },
      ]],
      ['VAT on the margin the invoice does not state', VAT_UNKNOWN, taxedSale('3001', '2616', 12000, 500)],
    ])('refuses %s', async (_what, row, lines) => {
      const result = await plan(row, { lines })
      expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VAT_MISMATCH')
    })

    const saleRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'item-1', description: 'Arbete', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500, revenue_account: null, dimensions: {}, ...overrides,
    })
    const MIXED: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 6000 },
      { account_number: '3003', debit_amount: 0, credit_amount: 4716.98 },
      { account_number: '2611', debit_amount: 0, credit_amount: 1500 },
      { account_number: '2631', debit_amount: 0, credit_amount: 283.02 },
    ]
    const MIXED_HEADER = { vat_amount: 1783.02, vat_amount_sek: 1783.02, subtotal: 10716.98, subtotal_sek: 10716.98, vat_rate: null }

    it.each<[string, Record<string, unknown>, BookedInvoiceVoucherLine[]]>([
      ['on another account of the same ruta', {}, taxedSale('3001', '2610', 10000, 2500)],
      ['on rows at several rates', {
        ...MIXED_HEADER,
        items: [
          saleRow({ unit_price: 6000, line_total: 6000, vat_amount: 1500 }),
          saleRow({ id: 'item-2', unit_price: 4716.98, line_total: 4716.98, vat_rate: 6, vat_amount: 283.02 }),
          { id: 'item-3', line_type: 'text', description: 'Tack', quantity: 0, unit_price: 0, line_total: 0, vat_amount: 0, vat_rate: 0, dimensions: {} },
        ],
      }, MIXED],
      ['on the rows, though the header says 0', { ...VAT_UNKNOWN, items: [saleRow()] }, taxedSale('3001', '2611', 10000, 2500)],
      ["beside a purchase's own VAT and punktskatt", { total: 12500 }, [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 9920 },
        { account_number: '2660', debit_amount: 0, credit_amount: 80 },
        { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
        { account_number: '6570', debit_amount: 100, credit_amount: 0 },
        { account_number: '2641', debit_amount: 25, credit_amount: 0 },
        { account_number: '2614', debit_amount: 0, credit_amount: 25 },
        { account_number: '1930', debit_amount: 0, credit_amount: 100 },
      ]],
    ])('links the same VAT %s, without a warning', async (_what, row, lines) => {
      const result = await plan(row, { lines })
      expect(result.ok ? result.plan.linksInvoiceId : result).toBe(EXISTING_ID)
      expect(result.ok && result.plan.warnings).toEqual([])
    })

    it('links again, after an undone SIE import, the invoice registered with an untaxed part: no credit note is made from its header', async () => {
      const header = { items: [], subtotal: 11500, subtotal_sek: 11500, vat_amount: 1000, vat_amount_sek: 1000, vat_rate: 25 }
      const lines: BookedInvoiceVoucherLine[] = [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3011', debit_amount: 0, credit_amount: 7500 },
        { account_number: '3013', debit_amount: 0, credit_amount: 4000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 1000 },
      ]
      const result = await plan(header, { lines })
      expect(result.ok ? result.plan.linksInvoiceId : result).toBe(EXISTING_ID)
      const other = await plan({ ...header, subtotal: 12000, subtotal_sek: 12000, vat_amount: 500, vat_amount_sek: 500 }, { lines })
      expect(!other.ok && other.code).toBe('INVOICE_REGISTER_VAT_MISMATCH')
    })

    it('refuses rows that carry no VAT, though the header states what the verifikat books', async () => {
      const result = await plan({ items: [saleRow({ vat_amount: 0 })] })
      expect(!result.ok && result).toMatchObject({ code: 'INVOICE_REGISTER_VAT_MISMATCH', details: { booked_vat_sek: 2500, credited_vat_sek: 0 } })
    })

    it.each<[string, Record<string, unknown>, BookedInvoiceVoucherLine[], RegExp]>([
      ['several rates, on a header that holds one', MIXED_HEADER, MIXED, /momsen på 2611 \(1\s500\skr\), 2631 \(283,02\skr\)\. .*vänds 2611 \(1\s783,02\skr\) i stället/],
      ['the account of a VAT registration abroad', {}, taxedSale('3110', '2680', 10000, 2500), /på 2680 .*vänds 2611 /],
      ['the OSS account', {}, taxedSale('3106', '2670', 10000, 2500), /på 2670 .*vänds 2611 /],
      ['the margin (VMB)', {}, taxedSale('3211', '2616', 10000, 2500), /på 2616 .*vänds 2611 /],
      ['two rutor that offset, for an invoice without VAT', VAT_UNKNOWN, [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '3004', debit_amount: 0, credit_amount: 12500 },
        { account_number: '2611', debit_amount: 0, credit_amount: 100 },
        { account_number: '2621', debit_amount: 100, credit_amount: 0 },
      ], /på 2611 \(100\skr\), 2621 \(.100\skr\)\. .*vänds 0\skr i stället/],
      ['a total 0,50 kr from a header no credit note can be booked from', {
        subtotal: 9999.5, subtotal_sek: 9999.5, vat_amount: 2500.5, vat_amount_sek: 2500.5, items: [saleRow({ vat_rate: 21, vat_amount: 2100 })],
      }, taxedSale('3001', '2611', 10000, 2500), /på 2611 \(2\s500\skr\)\. .*vänds 2\s500,50\skr i stället/],
    ])('links the same kronor on %s with a warning of what a credit note reverses', async (_what, row, lines, text) => {
      const result = await plan(row, { lines })
      expect(result.ok && result.plan.warnings).toEqual([{ code: 'REGISTER_VAT_DIFFERS', message_sv: expect.stringMatching(text), message_en: expect.any(String) }])
    })

    it.each([
      ['links with a warning of both amounts at 1 kr', 2501, true],
      ['refuses past it', 2501.01, false],
    ])('%s', async (_what, vat, links) => {
      const result = await plan({ vat_amount: vat, vat_amount_sek: vat, subtotal: 12500 - vat, subtotal_sek: 12500 - vat })
      if (!links) return expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VAT_MISMATCH')
      expect(result.ok && result.plan.warnings).toEqual([{
        code: 'REGISTER_VAT_DIFFERS',
        message_sv: expect.stringMatching(/på 2611 \(2\s500\skr\)\. .*vänds 2611 \(2\s501\skr\)/),
        message_en: expect.any(String),
      }])
    })

    it('compares the header of an invoice no credit note can be booked from (a row at a foreign rate)', async () => {
      const foreign = { vat_treatment: 'standard_25', items: [saleRow({ vat_rate: 21, vat_amount: 2100 })] }
      expect((await plan(foreign)).ok).toBe(true)
      const result = await plan({ ...foreign, ...VAT_UNKNOWN })
      expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VAT_MISMATCH')
    })

    it('does not take VAT under 1 kr for rounding when the invoice has none', async () => {
      const result = await plan(
        { total: 4, total_sek: 4, subtotal: 4, subtotal_sek: 4, vat_amount: 0, vat_amount_sek: 0, vat_rate: null, remaining_amount: 4 },
        { lines: taxedSale('3001', '2611', 3.2, 0.8) },
        { total: 4, remaining_amount: 4 },
      )
      expect(!result.ok && result.code).toBe('INVOICE_REGISTER_VAT_MISMATCH')
    })

    it.each([
      ['links', 'by its kronor', 475.45, 9.50895, true],
      ['refuses', 'by its kronor', 0, 9.50895, false],
      ['links', 'that states only its total in kronor', null, null, true],
    ])('%s a row in another currency %s', async (_what, _which, vatSek, rate, links) => {
      const line = (account_number: string, debit_amount: number, credit_amount: number, amount_in_currency: number) => ({ account_number, debit_amount, credit_amount, currency: 'USD', amount_in_currency, exchange_rate: 9.50895 })
      const result = await plan(
        { currency: 'USD', exchange_rate: rate, total: 250, total_sek: 2377.24, subtotal: 200, subtotal_sek: 1901.79, vat_amount: 50, vat_amount_sek: vatSek, remaining_amount: 250 },
        { lines: [line('1510', 2377.24, 0, 250), line('3001', 0, 1901.79, 200), line('2611', 0, 475.45, 50)] },
        { currency: 'USD', total: 250, remaining_amount: 250 },
      )
      expect(result.ok ? result.plan.linksInvoiceId : result.code).toBe(links ? EXISTING_ID : 'INVOICE_REGISTER_VAT_MISMATCH')
    })
  })

  it.each([0, null])('reads a row in SEK on its own amounts when its kronor columns were never filled (%s)', async (unset) => {
    const { supabase } = books({ numberRows: [unlinked({ total_sek: unset, subtotal_sek: unset, vat_amount_sek: unset })] })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(), { today: TODAY })
    expect(result.ok ? result.plan : result).toMatchObject({ linksInvoiceId: EXISTING_ID, totalSek: 12500, subtotalSek: 10000, vatAmountSek: 2500 })
  })

  it.each([
    ['whose kronor differ from what the verifikat books', { exchange_rate: 11, total_sek: 11000 }],
    ['that says nothing of its kronor', { exchange_rate: null, total_sek: null }],
  ])('refuses a row in another currency %s', async (_what, overrides) => {
    const lines: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 11482.5, credit_amount: 0, currency: 'EUR', amount_in_currency: 1000, exchange_rate: 11.4825 },
      { account_number: '3308', debit_amount: 0, credit_amount: 11482.5, currency: 'EUR', amount_in_currency: 1000, exchange_rate: 11.4825 },
    ]
    const { supabase } = books({ lines, numberRows: [unlinked({ currency: 'EUR', total: 1000, subtotal: 1000, vat_amount: 0, ...overrides })] })
    const result = await planBookedInvoiceRegistration(
      supabase as never, COMPANY_ID, input({ currency: 'EUR', total: 1000, remaining_amount: 1000 }), { today: TODAY },
    )
    expect(!result.ok && result.code).toBe('INVOICE_REGISTER_AMOUNT_MISMATCH')
  })
})

/**
 * #90 (crm#1336): an invoice in another currency registers against a
 * verifikat that books it in that currency. The verifikat is the record for
 * the kronor and for the invoice's own amount; the rate is the one that
 * gives the booked kronor back, never one the caller supplies.
 */
describe('a foreign-currency invoice', () => {
  /** An EU service of 1 000 EUR at 11.4825, as the engine and create_voucher stamp it: 11 482.50 kr on 1510 and 3308. */
  const EUR_SERVICE_LINES: BookedInvoiceVoucherLine[] = [
    { account_number: '1510', debit_amount: 11482.5, credit_amount: 0, currency: 'EUR', amount_in_currency: 1000, exchange_rate: 11.4825 },
    { account_number: '3308', debit_amount: 0, credit_amount: 11482.5, currency: 'EUR', amount_in_currency: 1000, exchange_rate: 11.4825 },
  ]

  /** 250 USD at 9.50895 with 25 % VAT, every line in dollars: 200 + 50 USD, 1 901.79 + 475.45 kr. */
  const USD_TAXED_LINES: BookedInvoiceVoucherLine[] = [
    { account_number: '1510', debit_amount: 2377.24, credit_amount: 0, currency: 'USD', amount_in_currency: 250, exchange_rate: 9.50895 },
    { account_number: '3001', debit_amount: 0, credit_amount: 1901.79, currency: 'USD', amount_in_currency: 200, exchange_rate: 9.50895 },
    { account_number: '2611', debit_amount: 0, credit_amount: 475.45, currency: 'USD', amount_in_currency: 50, exchange_rate: 9.50895 },
  ]

  const eur = (overrides: Partial<RegisterBookedInvoiceInput> = {}) =>
    input({ currency: 'EUR', total: 1000, remaining_amount: 1000, ...overrides })

  it('refuses a euro invoice with an untaxed part next to VAT', async () => {
    const eur = (account_number: string, debit: number, credit: number): BookedInvoiceVoucherLine => ({
      account_number, debit_amount: debit * 10, credit_amount: credit * 10, currency: 'EUR', amount_in_currency: debit + credit, exchange_rate: 10,
    })
    const { supabase } = books({ lines: [eur('1510', 1125, 0), eur('3011', 0, 1000), eur('3013', 0, 100), eur('2611', 0, 25)] })
    const result = await planBookedInvoiceRegistration(
      supabase as never, COMPANY_ID, input({ currency: 'EUR', total: 1125, remaining_amount: 1125 }), { today: TODAY },
    )
    expect(!result.ok && result).toMatchObject({ code: 'INVOICE_REGISTER_VOUCHER_UNSUPPORTED', details: { reason: 'vat_not_rate_of_subtotal' } })
  })

  it('reads the rate and the kronor from the verifikat and keeps the invoice\'s own amounts', async () => {
    const { supabase } = books({ lines: EUR_SERVICE_LINES })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, eur(), { today: TODAY })
    expect(result.ok && result.plan).toMatchObject({
      currency: 'EUR',
      exchangeRate: 11.4825,
      total: 1000,
      subtotal: 1000,
      vatAmount: 0,
      totalSek: 11482.5,
      subtotalSek: 11482.5,
      vatAmountSek: 0,
      vatTreatment: 'reverse_charge',
      momsRuta: '39',
      reverseChargeText: EU_REVERSE_CHARGE_NOTICE,
      status: 'sent',
      remainingAmount: 1000,
    })
  })

  it('writes the row a native foreign invoice has: amounts in euro, kronor from the verifikat, the rate dated the verifikat', async () => {
    const { supabase, calls, findCall } = books({ lines: EUR_SERVICE_LINES })
    const result = await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, eur(), { today: TODAY })

    expect(result).toMatchObject({ ok: true, invoiceId: 'new-invoice-id' })
    expect(findCall('invoices', 'insert')?.[0]).toEqual({
      user_id: USER_ID,
      company_id: COMPANY_ID,
      customer_id: CUSTOMER_ID,
      invoice_number: '1023',
      invoice_date: '2026-03-02',
      due_date: '2026-04-01',
      status: 'sent',
      document_type: 'invoice',
      currency: 'EUR',
      exchange_rate: 11.4825,
      exchange_rate_date: VOUCHER.entry_date,
      subtotal: 1000,
      subtotal_sek: 11482.5,
      vat_amount: 0,
      vat_amount_sek: 0,
      total: 1000,
      total_sek: 11482.5,
      vat_rate: 0,
      vat_treatment: 'reverse_charge',
      moms_ruta: '39',
      reverse_charge_text: EU_REVERSE_CHARGE_NOTICE,
      paid_amount: 0,
      remaining_amount: 1000,
      journal_entry_id: VOUCHER_ID,
    })
    const writes = calls.filter((call) => ['insert', 'update', 'upsert', 'delete'].includes(call.method))
    expect(writes.map((call) => `${call.method} ${call.table}`)).toEqual(['insert invoices'])
    expect(findCall('journal_entry_lines', 'select')?.[0]).toMatch(/amount_in_currency, exchange_rate/)
  })

  it('keeps the rate the verifikat names when it gives the kronor back, and the VAT its lines carry in dollars', async () => {
    const { supabase } = books({ lines: USD_TAXED_LINES })
    const result = await planBookedInvoiceRegistration(
      supabase as never, COMPANY_ID, input({ currency: 'USD', total: 250, remaining_amount: 250 }), { today: TODAY },
    )
    expect(result.ok && result.plan).toMatchObject({
      currency: 'USD',
      exchangeRate: 9.50895,
      total: 250,
      subtotal: 200,
      vatAmount: 50,
      totalSek: 2377.24,
      subtotalSek: 1901.79,
      vatAmountSek: 475.45,
      vatRate: 25,
      vatTreatment: 'standard_25',
    })
  })

  it('converts the VAT at the rate when only 151x carries the currency, as the engine books it', async () => {
    const lines: BookedInvoiceVoucherLine[] = [
      { account_number: '1510', debit_amount: 1425, credit_amount: 0, currency: 'EUR', amount_in_currency: 125, exchange_rate: 11.4 },
      { account_number: '3001', debit_amount: 0, credit_amount: 1140, currency: 'SEK' },
      { account_number: '2611', debit_amount: 0, credit_amount: 285, currency: 'SEK' },
    ]
    const { supabase } = books({ lines })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, eur({ total: 125, remaining_amount: 125 }), { today: TODAY })
    expect(result.ok && result.plan).toMatchObject({ exchangeRate: 11.4, total: 125, subtotal: 100, vatAmount: 25, subtotalSek: 1140, vatAmountSek: 285 })
  })

  it('refuses a total the verifikat does not carry in that currency, naming both amounts', async () => {
    const { supabase } = books({ lines: EUR_SERVICE_LINES })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, eur({ total: 1100, remaining_amount: 1100 }), { today: TODAY })
    expect(!result.ok && result).toMatchObject({
      code: 'INVOICE_REGISTER_AMOUNT_MISMATCH',
      details: { currency: 'EUR', booked_in_currency: 1000, expected_in_currency: 1100, booked_sek: 11482.5 },
    })
    expect(!result.ok && result.message).toBe('Verifikat B45 debits 151x by 1000 EUR (11482.5 SEK) but the invoice total is 1100 EUR.')
  })

  it.each<[string, BookedInvoiceVoucherLine[], Partial<RegisterBookedInvoiceInput>, Record<string, unknown>]>([
    ['a euro invoice against a verifikat in kronor only', SALE_LINES, { currency: 'EUR' }, { currency: 'EUR', voucher_currency: 'SEK' }],
    ['a dollar invoice against a verifikat in euro', EUR_SERVICE_LINES, { currency: 'USD', total: 1000, remaining_amount: 1000 }, { currency: 'USD', voucher_currency: 'EUR' }],
    ['a kronor invoice against a verifikat in euro', EUR_SERVICE_LINES, { total: 11482.5, remaining_amount: 11482.5 }, { currency: 'EUR' }],
    ['a currency Accounted does not invoice in', EUR_SERVICE_LINES, { currency: 'PLN', total: 1000, remaining_amount: 1000 }, { currency: 'PLN' }],
  ])('refuses %s', async (_label, lines, overrides, details) => {
    const { supabase } = books({ lines })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input(overrides), { today: TODAY })
    expect(!result.ok && result).toMatchObject({ code: 'INVOICE_REGISTER_FOREIGN_CURRENCY', details })
  })

  it('tells the agent which currency to pass when it left the currency out', async () => {
    const { supabase } = books({ lines: EUR_SERVICE_LINES })
    const result = await planBookedInvoiceRegistration(supabase as never, COMPANY_ID, input({ total: 11482.5, remaining_amount: 11482.5 }), { today: TODAY })
    expect(!result.ok && result.message).toMatch(/register it with currency EUR, total and remaining_amount in EUR/)
  })

  it('dates the part already paid in euro, at the invoice\'s rate', async () => {
    const { supabase, findCall } = books({ lines: EUR_SERVICE_LINES })
    const result = await registerBookedInvoice(
      supabase as never, COMPANY_ID, USER_ID, eur({ remaining_amount: 400, balance_as_of: '2026-03-31' }), { today: TODAY },
    )
    expect(result).toMatchObject({ ok: true })
    expect(findCall('invoices', 'insert')?.[0]).toMatchObject({ status: 'partially_paid', paid_amount: 600, remaining_amount: 400, total_sek: 11482.5 })
    expect(findCall('invoice_payments', 'insert')?.[0]).toMatchObject({ amount: 600, currency: 'EUR', exchange_rate: 11.4825, payment_date: '2026-03-31', journal_entry_id: null })
  })

  it('behaves like a native foreign invoice: a euro payment clears 1510 by what the verifikat booked, the rest is kursdifferens', async () => {
    const { supabase, findCall } = books({ lines: USD_TAXED_LINES })
    await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, input({ currency: 'USD', total: 250, remaining_amount: 250 }), { today: TODAY })
    const row = findCall('invoices', 'insert')?.[0] as { currency: string; exchange_rate: number; total: number; total_sek: number }

    // The revaluation and the reskontra value the open amount at the stored rate: the booked kronor.
    expect(roundOre(row.total * row.exchange_rate)).toBe(2377.24)
    const clearing = buildInvoicePaymentClearingLines(
      { amount: 250, amount_sek: null, currency: 'USD', exchange_rate: 9.6 },
      { currency: row.currency, exchange_rate: row.exchange_rate, remaining_amount: 250, total: row.total, paid_amount: 0 },
      'Betalning faktura 1023', undefined, '1930',
    )
    expect(clearing).toMatchObject({ arSek: 2377.24, bankSek: 2400, fxDiffSek: -22.76 })
  })

  it('reverses the booked kronor on its treatment\'s accounts in a kreditfaktura', async () => {
    const { supabase, findCall } = books({ lines: EUR_SERVICE_LINES })
    await registerBookedInvoice(supabase as never, COMPANY_ID, USER_ID, eur(), { today: TODAY })
    const row = findCall('invoices', 'insert')?.[0] as Record<string, number | string | null>
    // What buildCreditNoteFields copies from the original: currency, rate and the negated header.
    const creditNote = {
      id: 'credit-note-id',
      invoice_number: `KR-${row.invoice_number}`,
      currency: row.currency as string,
      exchange_rate: row.exchange_rate as number,
      vat_treatment: row.vat_treatment as VatTreatment,
      delivery_country: null,
      subtotal: -(row.subtotal as number),
      subtotal_sek: -(row.subtotal_sek as number),
      vat_amount: -(row.vat_amount as number),
      vat_amount_sek: -(row.vat_amount_sek as number),
      total: -(row.total as number),
      total_sek: -(row.total_sek as number),
      items: [],
    }
    expect(buildCreditNoteLines(creditNote, 'aktiebolag', 'B45').map((line) => [line.account_number, line.debit_amount, line.credit_amount])).toEqual([
      ['3308', 11482.5, 0],
      ['1510', 0, 11482.5],
    ])
  })

  it('reads the receivable in the currency from the line amounts, with their side from debit and credit', () => {
    expect(receivableInCurrency(EUR_SERVICE_LINES, 'EUR')).toEqual({ amount: 1000, statedRate: 11.4825 })
    // A stored negative figure: the side comes from the debit column.
    expect(receivableInCurrency([{ ...EUR_SERVICE_LINES[0], amount_in_currency: -1000 }], 'EUR')).toEqual({ amount: 1000, statedRate: 11.4825 })
    expect(receivableInCurrency(EUR_SERVICE_LINES, 'USD')).toBeNull()
    expect(receivableInCurrency(SALE_LINES, 'EUR')).toBeNull()
  })
})

describe('rateGivingBack', () => {
  it('keeps a stated rate that gives the booked kronor back', () => {
    expect(rateGivingBack(250, 2377.24, 9.50895)).toBe(9.50895)
  })

  it('takes the shortest rate that gives the kronor back when none is stated, or the stated one does not', () => {
    expect(rateGivingBack(1000, 11482.5)).toBe(11.4825)
    expect(rateGivingBack(250, 2377.24)).toBe(9.50896)
    expect(rateGivingBack(250, 2377.24, 9.6)).toBe(9.50896)
  })

  it('has no rate for kronor that no positive rate below the column ceiling gives', () => {
    expect(rateGivingBack(0.01, 5000)).toBeNull()
    expect(rateGivingBack(100, 0)).toBeNull()
  })
})

/**
 * A registration has no lines, so a kreditfaktura of it takes
 * buildCreditNoteLines' header fallback. The treatment read from the
 * verifikat must send that reversal to the boxes the sale was declared in.
 */
describe('a kreditfaktura of a registered invoice', () => {
  async function creditLinesFor(lines: BookedInvoiceVoucherLine[], total = 12500) {
    const { supabase, findCall } = books({ lines })
    const result = await registerBookedInvoice(
      supabase as never, COMPANY_ID, USER_ID, input({ total, remaining_amount: total }), { today: TODAY },
    )
    expect(result.ok).toBe(true)
    const row = findCall('invoices', 'insert')?.[0] as Record<string, number | string | null>
    // What commitCreditInvoice copies from the original: negated header, no items.
    const creditNote = {
      id: 'credit-note-id',
      invoice_number: `KR-${row.invoice_number}`,
      currency: 'SEK',
      exchange_rate: null,
      vat_treatment: row.vat_treatment as VatTreatment,
      delivery_country: null,
      subtotal: -Math.abs(row.subtotal as number),
      subtotal_sek: -Math.abs(row.subtotal_sek as number),
      vat_amount: -Math.abs(row.vat_amount as number),
      vat_amount_sek: -Math.abs(row.vat_amount_sek as number),
      total: -Math.abs(row.total as number),
      total_sek: -Math.abs(row.total_sek as number),
      items: [],
    }
    return buildCreditNoteLines(creditNote, 'aktiebolag', 'B45').map((line) => [line.account_number, line.debit_amount, line.credit_amount])
  }

  it('reverses a domestic 25 % sale on 3001 and 2611', async () => {
    expect(await creditLinesFor(SALE_LINES)).toEqual([
      ['3001', 10000, 0],
      ['2611', 2500, 0],
      ['1510', 0, 12500],
    ])
  })

  it.each([
    ['12 %', '3002', '2621', 1200],
    ['6 %', '3003', '2631', 600],
  ])('reverses a domestic %s sale on its own rate\'s accounts', async (_label, revenueAccount, vatAccount, vat) => {
    expect(await creditLinesFor(taxedSale(revenueAccount, vatAccount, 10000, vat), 10000 + vat)).toEqual([
      [revenueAccount, 10000, 0],
      [vatAccount, vat, 0],
      ['1510', 0, 10000 + vat],
    ])
  })

  it.each([
    ['an EU service on 3308 (ruta 39), not the momsfri account', '3308'],
    ['an export service on 3305 (ruta 40)', '3305'],
    ['a sale with omvänd betalningsskyldighet on 3231 (ruta 41)', '3231'],
    ['a momsfri sale on 3004 (ruta 42)', '3004'],
  ])('reverses %s', async (_label, account) => {
    expect(await creditLinesFor(zeroRatedSale(account))).toEqual([
      [account, 12500, 0],
      ['1510', 0, 12500],
    ])
  })
})
