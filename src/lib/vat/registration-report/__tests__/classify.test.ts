import { describe, expect, it } from 'vitest'
import { buildSupplierInvoiceCashLines } from '@/lib/bookkeeping/supplier-invoice-entries'
import { roundOre } from '@/lib/money'
import { makeSupplierInvoice } from '@/tests/helpers'
import type { CompanyLine } from '@/tests/fixtures/vat-registration-company'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'
import type { PurchaseDocument } from '../classify'
import { purchaseDocument, type PurchaseInvoice } from '../purchases'
import { books, entry, mirrored, reportOf, totalOfRows } from './company-books'

/** One awkward verifikat at a time, on the accounts of the hand-made Dutch registration. Rate 10 kr per euro. */
const D = '2026-08-10'
const euro = (amount: number) => ({ currency: 'EUR', amount, rate: 10 })
const codes = (report: ReturnType<typeof reportOf>['report']) => report.warnings.map((warning) => warning.code)

describe('output VAT and the sales it belongs to', () => {
  it('gives a rounded VAT on one account to the rates that make it', () => {
    // 21 % of 1 000 and 9 % of 1 000, whole kronor on the invoice: 210 + 90.
    const { report } = reportOf(books([entry('s', D, [
      { account: '1510', debit: 2_300.4, ...euro(230.04) }, { account: '3110', credit: 1_000 }, { account: '3111', credit: 1_000 }, { account: '2680', credit: 300.4 },
    ])]))
    expect(report.sales).toMatchObject([{ rate: 21, vat_sek: 210.4 }, { rate: 9, vat_sek: 90 }])
    expect(codes(report)).toEqual([])
  })

  it('never spreads a VAT that no rate explains: it stands alone and is named', () => {
    const { report } = reportOf(books([entry('s', D, [
      { account: '1510', debit: 2_350, ...euro(235) }, { account: '3110', credit: 1_000 }, { account: '3111', credit: 1_000 }, { account: '2680', credit: 350 },
    ])]))
    expect(report.sales).toMatchObject([{ rate: 21, vat_sek: 210 }, { rate: 9, vat_sek: 90 }, { rate: null, base_sek: 0, vat_sek: 50 }])
    expect(report.totals.output_vat_sek).toBe(350)
    expect(report.warnings).toMatchObject([{ code: 'sales_vat_mismatch', vouchers: [{ journal_entry_id: 's' }] }])
    expect(report.tie_out.ok).toBe(true)
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['rate_without_line'])
  })

  it('keeps the booked VAT on the only rate sold at, with a warning', () => {
    const { report } = reportOf(books([entry('s', D, [
      { account: '1510', debit: 1_100, ...euro(110) }, { account: '3110', credit: 1_000 }, { account: '2680', credit: 100 },
    ])]))
    expect(report.sales).toMatchObject([{ rate: 21, base_sek: 1_000, vat_sek: 100 }])
    expect(codes(report)).toEqual(['sales_vat_mismatch'])
  })

  it('warns when a sale in the country has no VAT at all', () => {
    const { report } = reportOf(books([entry('s', D, [
      { account: '1510', debit: 2_000, ...euro(200) }, { account: '3110', credit: 1_000 }, { account: '3111', credit: 1_000 },
    ])]))
    expect(report.sales).toMatchObject([{ rate: 21, vat_sek: 0 }, { rate: 9, vat_sek: 0 }])
    expect(codes(report)).toEqual(['sales_vat_mismatch'])
  })

  it('gives an invoice of many rows the rounding of every row, and still names a wrong rate', () => {
    // 40 rows of 25 kr at 21 %, each VAT rounded to whole öre in another currency: 1.20 off in all.
    const booked = (id: string, vat: number) => entry(id, D, [
      { account: '1510', debit: 1_000 + vat, ...euro((1_000 + vat) / 10) }, { account: '3110', credit: 1_000 }, { account: '2680', credit: vat },
    ])
    const sales = { many: { currency: 'EUR', exchange_rate: 10, rows: 40 }, one: { currency: 'EUR', exchange_rate: 10, rows: 1 }, wrong: { currency: 'EUR', exchange_rate: 10, rows: 40 } }
    const { report } = reportOf(books([booked('many', 211.2), booked('one', 211.2), booked('wrong', 250)], { sales }))
    expect(report.warnings).toMatchObject([{ code: 'sales_vat_mismatch', vouchers: [{ journal_entry_id: 'one' }, { journal_entry_id: 'wrong' }] }])
  })

  it('gives that rounding to the öre', () => {
    // 21 % of 2.71 is 0.57, and one row may be 0.50 off: 1.07 less 0.57 is 0.5000000000000001 to the computer.
    const booked = (vat: number) => reportOf(books([entry('s', D, [
      { account: '1510', debit: roundOre(2.71 + vat), ...euro(0.37) }, { account: '3110', credit: 2.71 }, { account: '2680', credit: vat },
    ])], { accounts, sales: { s: { currency: 'EUR', exchange_rate: 10, rows: 1 } } })).report
    const accounts = [
      { account_number: '3110', account_name: '3110', purpose: 'sales_local' as const, rate: 21 },
      { account_number: '2680', account_name: '2680', purpose: 'output_vat' as const, rate: 21 },
    ]
    expect(codes(booked(1.07))).toEqual([])
    expect(codes(booked(1.08))).toEqual(['sales_vat_mismatch'])
  })

  it('gives takings without an invoice the rounding of many receipts, and still names a wrong rate', () => {
    // A day in a shop: 21 % of 20 000 is 4 200, and nothing says how many receipts it was rounded on.
    const takings = (id: string, vat: number) => entry(id, D, [
      { account: '1930', debit: 20_000 + vat, ...euro((20_000 + vat) / 10) }, { account: '3110', credit: 20_000 }, { account: '2680', credit: vat },
    ])
    const day = [takings('few', 4_201.9), takings('many', 4_230), takings('wrong', 4_250)]
    const named = (input: ReturnType<typeof books>) => reportOf(input).report.warnings.flatMap(({ vouchers }) => vouchers.map((voucher) => voucher.journal_entry_id))
    expect(named(books(day))).toEqual(['wrong'])
    // An invoice says how many rows it was rounded on.
    const invoice = { currency: 'EUR', exchange_rate: 10, rows: 1 }
    expect(named(books(day, { sales: { few: invoice, many: invoice, wrong: invoice } }))).toEqual(['few', 'many', 'wrong'])
    // On a large sale typed by hand a hundredth is a typing error: 21 % of 1 000 000 is 210 000.
    const large = (id: string, vat: number) => entry(id, D, [
      { account: '1510', debit: 1_000_000 + vat, ...euro((1_000_000 + vat) / 10) }, { account: '3110', credit: 1_000_000 }, { account: '2680', credit: vat },
    ])
    expect(named(books([large('near', 209_900), large('typo', 208_000)]))).toEqual(['typo'])
  })

  it('reads an account that holds one rate as that rate', () => {
    const accounts = [
      { account_number: '3110', account_name: '', purpose: 'sales_local' as const, rate: 21 },
      { account_number: '3111', account_name: '', purpose: 'sales_local' as const, rate: 9 },
      { account_number: '2680', account_name: '', purpose: 'output_vat' as const, rate: 21 },
      { account_number: '2684', account_name: '', purpose: 'output_vat' as const, rate: 9 },
    ]
    const { report } = reportOf(books([entry('s', D, [
      { account: '1510', debit: 2_300, ...euro(230) }, { account: '3110', credit: 1_000 }, { account: '3111', credit: 1_000 },
      { account: '2680', credit: 210 }, { account: '2684', credit: 90 },
    ])], { accounts }))
    expect(report.sales).toMatchObject([{ rate: 21, vat_sek: 210, accounts: ['2680', '3110'] }, { rate: 9, vat_sek: 90, accounts: ['2684', '3111'] }])
    expect(codes(report)).toEqual([])
  })

  it('places no VAT that has no sale beside it, and shows it apart', () => {
    const { report } = reportOf(books([entry('v', D, [
      { account: '1510', debit: 210, ...euro(21) }, { account: '2680', credit: 210 },
    ])]))
    expect(report.sales).toEqual([])
    expect(report.totals.output_vat).toBe(0)
    expect(report.unplaced).toMatchObject([{ reason: 'vat_without_sale', output_vat_sek: 210, input_vat_sek: 0 }])
    expect(codes(report)).toEqual(['vat_without_sale'])
    expect(report.tie_out).toMatchObject({ ok: true, rows: [{ purpose: 'output_vat', ledger_sek: 210, figures_sek: 0, unplaced_sek: 210 }] })
    expect(report.nil_return).toBe(false)
  })
})

describe('the exchange rate of a sale', () => {
  // Neither has a line in euro: a credit note, and an invoice paid when it was issued.
  const credit = entry('credit', D, [{ account: '3113', debit: 1_145.23 }, { account: '1510', credit: 1_145.23 }], { source_type: 'credit_note' })
  const stated = { currency: 'EUR', exchange_rate: 11.4523, rows: 1 }

  it('is the invoice’s own where no line of the verifikat states it, and never the day’s', () => {
    const { report } = reportOf(books([credit], { sales: { credit: stated } }), { published: { [D]: 11.6 } })
    expect(report.sales).toMatchObject([{ kind: 'eu', base: -100, base_sek: -1_145.23 }])
    expect(report.exchange).toEqual({ translated_vouchers: 0, source: null, missing_vouchers: 0 })
  })

  it('is the day’s for an invoice in another currency, and for one that names no rate', () => {
    const { report } = reportOf(books([credit], { sales: { credit: { ...stated, currency: 'USD' } } }), { published: { [D]: 11.6 } })
    expect(report.sales).toMatchObject([{ base: -98.73 }])
    expect(report.exchange).toMatchObject({ translated_vouchers: 1, source: 'ecb' })
    const without = reportOf(books([credit], { sales: { credit: { ...stated, exchange_rate: null } } }), { published: { [D]: 11.6 } })
    expect(without.report.sales).toMatchObject([{ base: -98.73 }])
  })

  it('is that of what a credit note takes back, where the books say none', () => {
    const { report, lines } = reportOf(books([credit], { sales: { credit: { ...stated, currency: 'SEK', exchange_rate: null } } }), {
      published: { [D]: 11.6, '2026-05-02': 11.2 }, rateDays: { credit: '2026-05-02' },
    })
    expect(report.sales).toMatchObject([{ base: -102.25, base_sek: -1_145.23 }])
    expect(lines).toMatchObject([{ entry_date: D, exchange_rate: 11.2 }])
    expect(report.exchange).toMatchObject({ translated_vouchers: 1, missing_vouchers: 0 })
  })

  it('is the verifikat’s own before the invoice’s', () => {
    const sale = entry('sale', D, [{ account: '1510', debit: 1_000, ...euro(100) }, { account: '3113', credit: 1_000 }])
    expect(reportOf(books([sale], { sales: { sale: stated } })).report.sales).toMatchObject([{ base: 100 }])
  })
})

describe('purchases', () => {
  const document = (rows: PurchaseDocument['rows'], extra: Partial<PurchaseDocument> = {}): PurchaseDocument =>
    ({ purchase: 'eu_acquisition', is_credit_note: false, currency: 'EUR', exchange_rate: 10, total: totalOfRows(rows), rows, ...extra })

  it('takes input VAT without a document as VAT to deduct, with no base', () => {
    const { report } = reportOf(books([entry('customs', D, [{ account: '2682', debit: 2_100 }, { account: '1930', credit: 2_100, ...euro(210) }])]))
    expect(report.purchases).toMatchObject([{ kind: 'local_vat', rate: null, base: null, base_sek: null, vat_deductible: 210 }])
    expect(codes(report)).toEqual([])
    expect(report.totals.vat_to_pay).toBe(-210)
  })

  it('works the base out of the rate the account names when no document says which purchase it is', () => {
    const accounts = [
      { account_number: '2681', account_name: '', purpose: 'output_vat_self' as const, rate: 21 },
      { account_number: '2682', account_name: '', purpose: 'input_vat' as const, rate: null },
    ]
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 1_000 }, { account: '2682', debit: 210 }, { account: '2681', credit: 210 }, { account: '2440', credit: 1_000, ...euro(100) },
    ])], { accounts }))
    expect(report.purchases).toMatchObject([{ kind: 'unknown', rate: 21, base: 100, vat_owed: 21, vat_deductible: 21 }])
    expect(codes(report)).toEqual(['purchase_without_document'])
  })

  it('divides two rates and a limited deduction by the VAT of each', () => {
    // 1 000 at 21 % and 1 000 at 9 %, half of it deductible.
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 2_150 }, { account: '2682', debit: 150 }, { account: '2681', credit: 300 }, { account: '2440', credit: 2_000, ...euro(200) },
    ])], { purchases: { p: document([{ net: 100, vat: 0, rate: 21, fixed_asset: false }, { net: 100, vat: 0, rate: 9, fixed_asset: false }]) } }))
    expect(report.purchases).toMatchObject([
      { rate: 21, base: 100, vat_owed_sek: 210, vat_deductible_sek: 105 },
      { rate: 9, base: 100, vat_owed_sek: 90, vat_deductible_sek: 45 },
    ])
    expect(codes(report)).toEqual([])
  })

  it('takes a supplier invoice below zero in all off the base, as it does off the VAT', () => {
    const acquisition = (id: string, net: number) => entry(id, D, [
      { account: '4010', ...(net < 0 ? { credit: -net } : { debit: net }) },
      { account: '2682', ...(net < 0 ? { credit: -net * 0.21 } : { debit: net * 0.21 }) },
      { account: '2681', ...(net < 0 ? { debit: -net * 0.21 } : { credit: net * 0.21 }) },
      { account: '2440', ...(net < 0 ? { debit: -net } : { credit: net }), ...euro(Math.abs(net) / 10) },
    ])
    const { report } = reportOf(books([acquisition('goods', 10_000), acquisition('bonus', -1_000), acquisition('back', 1_000)], {
      purchases: {
        goods: document([{ net: 1_000, vat: 0, rate: 21, fixed_asset: false }]),
        bonus: document([{ net: -100, vat: 0, rate: 21, fixed_asset: false }]),
        // The storno of such an invoice goes the other way again.
        back: document([{ net: -100, vat: 0, rate: 21, fixed_asset: false }]),
      },
    }))
    expect(report.purchases).toMatchObject([{ kind: 'eu_acquisition', base: 1_000, vat_owed: 210, vat_deductible: 210 }])
    expect(codes(report)).toEqual([])
  })

  it('is not turned around by the öre that rounding leaves of VAT that cancels', () => {
    // Ten rows of 100.50 at 9 % and 430.80 back at 21 %, at 11.4523 kronor per euro.
    // Rounded row by row in euro: 10 x 9.05 - 90.47 = 0.03. As booked: 11 509.60 x 9 % - 4 933.65 x 21 % = 1 035.86 - 1 036.07 = -0.21.
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 11_509.6 }, { account: '2682', debit: 1_035.86 }, { account: '2681', credit: 1_035.86 },
      { account: '4010', credit: 4_933.65 }, { account: '2682', credit: 1_036.07 }, { account: '2681', debit: 1_036.07 },
      { account: '2440', credit: 6_575.95, currency: 'EUR', amount: 574.2, rate: 11.4523 },
    ])], { purchases: { p: document([
      ...Array.from({ length: 10 }, () => ({ net: 100.5, vat: 0, rate: 9, fixed_asset: false })), { net: -430.8, vat: 0, rate: 21, fixed_asset: false },
    ], { exchange_rate: 11.4523 }) } }))
    expect(report.purchases.map((row) => [row.rate, row.base, row.vat_owed, row.vat_deductible])).toEqual([
      [21, -430.8, -90.47, -90.47],
      [9, 1_005, 90.45, 90.45],
    ])
    expect(report.totals.input_vat_sek).toBe(-0.21)
    expect(codes(report)).toEqual([])
  })

  it('names VAT taken back on an invoice that has none', () => {
    const { report } = reportOf(books([entry('p', D, [
      { account: '2440', debit: 1_210, ...euro(121) }, { account: '4010', credit: 1_000 }, { account: '2682', credit: 210 },
    ])], { purchases: { p: document([{ net: 100, vat: 0, rate: null, fixed_asset: false }], { purchase: 'local_vat' }) } }))
    expect(report.purchases).toMatchObject([{ kind: 'local_vat', rate: null, base: 0, vat_deductible: -21 }])
    expect(codes(report)).toEqual(['purchase_vat_mismatch'])
  })

  it('divides a deduction by the share each row has of its own VAT', () => {
    // 1 000 at 21 % deducted in full and 1 000 at 9 % not at all.
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 2_090 }, { account: '2682', debit: 210 }, { account: '2681', credit: 300 }, { account: '2440', credit: 2_000, ...euro(200) },
    ])], { purchases: { p: document([
      { net: 100, vat: 0, rate: 9, deduction_share: 0, fixed_asset: false }, { net: 100, vat: 0, rate: 21, fixed_asset: false },
    ]) } }))
    expect(report.purchases).toMatchObject([
      { rate: 21, vat_owed_sek: 210, vat_deductible_sek: 210 },
      { rate: 9, vat_owed_sek: 90, vat_deductible_sek: 0 },
    ])
  })

  it('takes VAT alone, as Customs charges it, with a base of nothing', () => {
    const { report } = reportOf(books([entry('p', D, [
      { account: '2682', debit: 2_100 }, { account: '2440', credit: 2_100, ...euro(210) },
    ])], { purchases: { p: document([{ net: 0, vat: 210, rate: null, fixed_asset: false }], { purchase: 'local_vat' }) } }))
    expect(report.purchases).toMatchObject([{ kind: 'local_vat', rate: null, base: 0, vat_deductible: 210 }])
    expect(codes(report)).toEqual([])
  })

  it('names a verifikat that deducts more than the invoice charged, or owes another VAT than its rate', () => {
    const invoice = document([{ net: 100, vat: 21, rate: 21, fixed_asset: false }], { purchase: 'local_vat' })
    const { report } = reportOf(books([
      entry('more', D, [{ account: '4010', debit: 1_000 }, { account: '2682', debit: 310 }, { account: '2440', credit: 1_310, ...euro(131) }]),
      entry('other', D, [{ account: '4010', debit: 1_000 }, { account: '2682', debit: 90 }, { account: '2681', credit: 90 }, { account: '2440', credit: 1_000, ...euro(100) }]),
    ], { purchases: { more: invoice, other: document([{ net: 100, vat: 0, rate: 21, fixed_asset: false }]) } }))
    expect(report.warnings).toMatchObject([{ code: 'purchase_vat_mismatch', vouchers: [{ journal_entry_id: 'more' }, { journal_entry_id: 'other' }] }])
    expect(report.totals).toMatchObject({ output_vat_sek: 90, input_vat_sek: 400 })
    expect(report.tie_out.ok).toBe(true)
  })

  it.each([
    ['the Swedish account', '2641', ['purchase_vat_mismatch']],
    ['the settlement account', '2683', ['purchase_vat_mismatch']],
    // Not deducted at all, which is the company's own choice.
    ['its cost', '4010', []],
  ])('names a verifikat that deducts part of the VAT on another VAT account: on %s', (_what, account, expected) => {
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 2_000 }, { account: '2682', debit: 210 }, { account, debit: 90 }, { account: '2440', credit: 2_300, ...euro(230) },
    ])], { purchases: { p: document([{ net: 100, vat: 21, rate: 21, fixed_asset: false }, { net: 100, vat: 9, rate: 9, fixed_asset: false }], { purchase: 'local_vat' }) } }))
    expect(codes(report)).toEqual(expected)
    expect(report.totals.input_vat_sek).toBe(210)
  })

  it('says nothing of another VAT account beside a purchase deducted as its rows say', () => {
    // Half of it, and a krona of the company's own VAT corrected on the same verifikat.
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 1_105 }, { account: '2682', debit: 105 }, { account: '2681', credit: 210 }, { account: '2440', credit: 1_000, ...euro(100) },
      { account: '2641', debit: 1 }, { account: '3740', credit: 1 },
    ])], { purchases: { p: document([{ net: 100, vat: 0, rate: 21, deduction_share: 0.5, fixed_asset: false }]) } }))
    expect(codes(report)).toEqual([])
  })

  it('takes the base of an invoice in another currency through kronor', () => {
    const { report } = reportOf(books([entry('p', D, [
      { account: '4010', debit: 1_150 }, { account: '2682', debit: 241.5 }, { account: '2681', credit: 241.5 }, { account: '2440', credit: 1_150, currency: 'USD', amount: 100, rate: 11.5 },
    ])], { purchases: { p: document([{ net: 100, vat: 0, rate: 21, fixed_asset: false }], { currency: 'USD', exchange_rate: 11.5 }) } }), { published: { [D]: 12.5 } })
    expect(report.purchases).toMatchObject([{ base_sek: 1_150, base: 92, vat_owed: 19.32 }])
    expect(report.exchange.translated_vouchers).toBe(1)
  })
})

describe('a purchase booked when it is paid, at another rate than its invoice', () => {
  const row = (over: Partial<SupplierInvoiceItem>): SupplierInvoiceItem => ({
    id: 'row', supplier_invoice_id: 'invoice', sort_order: 0, description: '', quantity: 1, unit: 'st', unit_price: 1_000, vat_code: null, created_at: '',
    account_number: '4010', line_total: 1_000, vat_rate: 0, vat_amount: 0, reverse_charge_rate: null, vat_account: '2682', self_assessed_vat_account: '2681', ...over,
  })
  // 1 000 euro and the supplier's 21 % on it, or the company's own, invoiced at 11.4523 kronor per euro.
  const charged = { registration_purchase: 'local_vat', vat_amount: 210, total: 1_210, items: [row({ vat_rate: 0.21, vat_amount: 210 })] } as const
  const assessed = { registration_purchase: 'eu_acquisition', vat_amount: 0, total: 1_000, items: [row({ reverse_charge_rate: 0.21 })] } as const
  /** The verifikat kontantmetoden books for it, and its invoice. */
  const paid = ({ items, ...header }: Partial<Omit<SupplierInvoice, 'items'>> & { items: readonly SupplierInvoiceItem[] }, settledBankSek: number, bankFeeSek?: number) => {
    const invoice = makeSupplierInvoice({ currency: 'EUR', exchange_rate: 11.4523, subtotal: 1_000, vat_treatment: 'foreign_registration', ...header })
    const { lines } = buildSupplierInvoiceCashLines(invoice, [...items], 'eu_business', { paymentAccount: '1930', settledBankSek, bankFeeSek })
    return {
      lines: lines.map((line): CompanyLine => ({ account: line.account_number, debit: line.debit_amount, credit: line.credit_amount })),
      document: purchaseDocument([{ ...invoice, items } as unknown as PurchaseInvoice])!,
    }
  }
  const read = (lines: CompanyLine[], document: PurchaseDocument, published?: Record<string, number>) =>
    reportOf(books([entry('p', D, lines)], { purchases: { p: document } }), { published }).report

  it.each([
    // At 11.60: 11 600 and 2 436. At 11.25: 11 250 and 2 362.50.
    ['more kronor', charged, 14_036, undefined, { base: 1_000, base_sek: 11_600, vat_deductible: 210, vat_deductible_sek: 2_436 }],
    ['fewer kronor', charged, 13_612.5, undefined, { base: 1_000, base_sek: 11_250, vat_deductible: 210, vat_deductible_sek: 2_362.5 }],
    ['the bank’s fee', charged, 14_036, 50, { base: 1_000, base_sek: 11_600, vat_deductible: 210, vat_deductible_sek: 2_436 }],
    ['its own VAT', assessed, 11_600, undefined, { base: 1_000, base_sek: 11_600, vat_owed: 210, vat_owed_sek: 2_436, vat_deductible: 210 }],
  ] as const)('is the invoice’s amounts in euro: %s', (_what, invoice, settled, fee, expected) => {
    const { lines, document } = paid(invoice, settled, fee)
    expect(read(lines, document)).toMatchObject({ purchases: [expected], warnings: [] })
    // Its storno in another period takes back the same.
    const { purchases: [storno], warnings } = read(mirrored(lines), document)
    expect([storno!.base, storno!.base_sek, storno!.vat_deductible]).toEqual([-1_000, -expected.base_sek, -210])
    expect(warnings).toEqual([])
  })

  it('takes an invoice in another currency through the kronor paid, its base as its VAT', () => {
    // 1 210 dollars paid at 11.80: 11 800 and 2 478 kronor, at 12.50 per euro.
    const { lines, document } = paid({ ...charged, currency: 'USD', exchange_rate: 11.5 }, 14_278)
    expect(read(lines, document, { [D]: 12.5 })).toMatchObject({ purchases: [{ base: 944, base_sek: 11_800, vat_deductible: 198.24 }], warnings: [] })
  })

  it('says nothing of the rate where the verifikat is another amount than the invoice', () => {
    const { document } = paid(charged, 14_036)
    // 200 kronor of the cost booked as VAT, at the invoice's rate: 2 604.98 / 11.4523 = 227.46.
    const wrong = read([{ account: '4010', debit: 11_252.3 }, { account: '2682', debit: 2_604.98 }, { account: '1930', credit: 13_857.28 }], document)
    expect(wrong.purchases).toMatchObject([{ base: 1_000, vat_deductible: 227.46 }])
    expect(codes(wrong)).toEqual(['purchase_vat_mismatch'])
    // The same, paid at 11.60: 2 636 / 11.4523 = 230.17.
    expect(read([{ account: '4010', debit: 11_400 }, { account: '2682', debit: 2_636 }, { account: '1930', credit: 14_036 }], document))
      .toMatchObject({ purchases: [{ base: 1_000, base_sek: 11_452.3, vat_deductible: 230.17 }], warnings: [{ code: 'purchase_vat_mismatch' }] })
    // Half of it paid, at 11.60: 1 218 / 11.4523 = 106.35.
    expect(read([{ account: '4010', debit: 5_800 }, { account: '2682', debit: 1_218 }, { account: '1930', credit: 7_018 }], document).purchases)
      .toMatchObject([{ vat_deductible: 106.35 }])
    // 20 kronor of something else beside a small invoice: 24.20 euro, 48.10 of VAT, 48.10 / 11.4523 = 4.20.
    const small = { ...document, total: 24.2, rows: [{ net: 20, vat: 4.2, rate: 21, fixed_asset: false }] }
    expect(read([{ account: '4010', debit: 229.05 }, { account: '6991', debit: 2 }, { account: '2682', debit: 48.1 }, { account: '1930', credit: 279.15 }], small).purchases)
      .toMatchObject([{ base: 20, vat_deductible: 4.2 }])
  })
})

describe('what is no VAT of the period', () => {
  const closing = entry('closing', '2026-08-31', [{ account: '3110', debit: 1_000 }, { account: '2099', credit: 1_000 }])
  const opening = entry('opening', '2026-07-01', [{ account: '2680', credit: 500 }, { account: '2682', debit: 200 }, { account: '2081', debit: 300 }])

  it('leaves the bokslut and a carried opening balance out, in the tie-out only', () => {
    const { report } = reportOf(books([closing, opening], { leftOut: new Map([['closing', 'closing'], ['opening', 'carried_opening_balance']]) }))
    expect(report.nil_return).toBe(true)
    expect(report.warnings).toEqual([])
    expect(report.tie_out.rows.map((row) => row.other_sek)).toEqual([-1_000, 500, 200])
    expect(report.tie_out.ok).toBe(true)
  })

  it('names an opening balance that is the only trace of the VAT before it', () => {
    const { report } = reportOf(books([opening], { leftOut: new Map([['opening', 'counted_opening_balance']]) }))
    expect(report.unplaced).toMatchObject([{ reason: 'opening_balance', output_vat_sek: 500, input_vat_sek: 200 }])
    expect(codes(report)).toEqual(['opening_balance'])
    expect(report.totals.vat_to_pay_sek).toBe(0)
    expect(report.tie_out.ok).toBe(true)
  })

  it('reads an accrued invoice as the sale of its own day, and its later months as nothing', () => {
    const invoice = entry('invoice', '2026-07-01', [
      { account: '1510', debit: 1_210, ...euro(121) }, { account: '2970', credit: 1_000 }, { account: '2680', credit: 210 },
    ], { deferred: [{ account_number: '3110', debit_amount: 0, credit_amount: 1_000 }] })
    const month = entry('month', '2026-08-31', [{ account: '2970', debit: 500 }, { account: '3110', credit: 500 }], {
      deferred: [{ account_number: '3110', debit_amount: 500, credit_amount: 0 }],
    })
    const { report } = reportOf(books([invoice, month]))
    expect(report.sales).toMatchObject([{ rate: 21, base: 100, vat: 21, voucher_count: 1 }])
    expect(report.tie_out.rows[0]).toMatchObject({ ledger_sek: 500, figures_sek: 1_000, other_sek: -500, difference_sek: 0 })
    expect(codes(report)).toEqual([])
  })

  it('counts a verifikat changed after its storno, and the storno, as two', () => {
    const { report } = reportOf(books([
      entry('s', D, [{ account: '1510', debit: 1_210, ...euro(121) }, { account: '3110', credit: 1_000 }, { account: '2680', credit: 210 }]),
      entry('storno', D, [{ account: '1510', credit: 605, ...euro(60.5) }, { account: '3110', debit: 500 }, { account: '2680', debit: 105 }], { reverses_id: 's' }),
    ]))
    expect(report.sales).toMatchObject([{ base_sek: 500, vat_sek: 105, credited_base: -50, voucher_count: 2 }])
  })

  it('counts what is left of a sale whose storno was corrected, once', () => {
    // A sale of 10 000 with 21 %, its storno, the storno of that, and the rättelse that takes back half of the sale.
    const sale = (share: number): CompanyLine[] => [
      { account: '1510', debit: 12_100 * share, ...euro(1_210 * share) }, { account: '3110', credit: 10_000 * share }, { account: '2680', credit: 2_100 * share },
    ]
    const chain = [
      entry('sale', D, sale(1), { voucher_number: 1 }),
      entry('storno', D, mirrored(sale(1)), { voucher_number: 2, source_type: 'storno', reverses_id: 'sale' }),
      entry('again', D, sale(1), { voucher_number: 3, source_type: 'storno', reverses_id: 'storno' }),
      entry('rattelse', D, mirrored(sale(0.5)), { voucher_number: 4, source_type: 'correction' }),
    ]
    // In whatever order they are read.
    for (const entries of [chain, chain.toReversed()]) {
      expect(reportOf(books(entries)).report.sales).toMatchObject([{ base_sek: 5_000, vat_sek: 1_050, base: 500, vat: 105 }])
    }
  })
})

describe('what is missing', () => {
  const eu = (id: string) => entry(id, D, [{ account: '1510', debit: 1_000, ...euro(100) }, { account: '3113', credit: 1_000 }])

  it('names the EU sales the country list cannot take, and still counts them', () => {
    const { report } = reportOf(books([eu('none'), eu('typo'), eu('dutch')], {
      buyers: {
        typo: { customer_id: 'c1', name: 'Tippfehler GmbH', vat_number: 'DE12345', problem: 'malformed' },
        dutch: { customer_id: 'c2', name: 'Voorbeeld B.V.', vat_number: 'NL987654321B01', problem: 'not_other_eu_country' },
      },
    }))
    expect(codes(report)).toEqual(['eu_buyer_missing', 'eu_buyer_malformed', 'eu_buyer_not_other_country'])
    expect(report.eu_sales.map((row) => row.problem)).toEqual(['malformed', 'not_other_eu_country', 'missing'])
    expect(report.sales).toMatchObject([{ kind: 'eu', base: 300 }])
  })

  it('shows kronor alone where no rate was found, and no return lines', () => {
    const { report } = reportOf(books([entry('s', D, [{ account: '1930', debit: 1_210 }, { account: '3110', credit: 1_000 }, { account: '2680', credit: 210 }])]))
    expect(report.sales).toMatchObject([{ base: null, vat: null, base_sek: 1_000, vat_sek: 210 }])
    expect(report.totals).toEqual({ output_vat: null, input_vat: 0, vat_to_pay: null, output_vat_sek: 210, input_vat_sek: 0, vat_to_pay_sek: 210 })
    expect(report.exchange).toEqual({ translated_vouchers: 0, source: null, missing_vouchers: 1 })
    expect(report.return_form).toBeNull()
    expect(codes(report)).toEqual(['rate_unavailable'])
  })

  it('gives no return lines when only the input VAT lacks a rate', () => {
    const { report } = reportOf(books([entry('typed', D, [{ account: '4010', debit: 1_000 }, { account: '2682', debit: 210 }, { account: '1930', credit: 1_210 }])]))
    expect(report.totals).toMatchObject({ output_vat: 0, input_vat: null, vat_to_pay: null, input_vat_sek: 210 })
    expect(report.return_form).toBeNull()
    expect(codes(report)).toEqual(['rate_unavailable'])
  })

  describe('the invoices of the period', () => {
    const invoice = (id: string, date: string) => ({ invoice_id: id, supplier_invoice_id: null, number: id, date })

    it('are named by where they are booked', () => {
      const missing = { unbooked: [invoice('1008', '2026-09-02'), invoice('1007', '2026-07-02')], elsewhere: [invoice('1006', D)], otherPeriod: [invoice('1005', D)] }
      expect(reportOf(books([]), { missing }).report.warnings).toMatchObject([
        { code: 'documents_not_booked', vouchers: [], documents: [{ number: '1007' }, { number: '1008' }] },
        { code: 'documents_booked_elsewhere', documents: [{ number: '1006' }] },
        { code: 'documents_booked_in_other_period', documents: [{ number: '1005' }] },
      ])
    })

    it.each(['unbooked', 'elsewhere', 'otherPeriod'] as const)('make it no nil return: %s', (where) => {
      expect(reportOf(books([])).report.nil_return).toBe(true)
      expect(reportOf(books([]), { missing: { [where]: [invoice('1006', D)] } }).report.nil_return).toBe(false)
    })
  })

  it('is no nil return for a period the registration did not hold in', () => {
    const held = (from?: string, to?: string) => reportOf(books([]), { held: { from, to } }).report
    expect(held('2026-10-01')).toMatchObject({ nil_return: false, warnings: [{ code: 'outside_registration' }] })
    expect(held('2026-10-01').warnings[0].message_sv).toContain('från 2026-10-01')
    expect(held(undefined, '2026-06-30')).toMatchObject({ nil_return: false, warnings: [{ code: 'outside_registration' }] })
    // One day of the quarter is enough.
    expect(held('2026-09-30')).toMatchObject({ nil_return: true, warnings: [] })
    expect(held('2020-01-01', '2026-07-01')).toMatchObject({ nil_return: true, warnings: [] })
  })

  it('names what the figures hold from days the registration did not hold on', () => {
    const sold = (id: string, date: string) =>
      entry(id, date, [{ account: '1510', debit: 1_210, ...euro(121) }, { account: '3110', credit: 1_000 }, { account: '2680', credit: 210 }])
    const both = books([sold('july', '2026-07-31'), sold('august', '2026-08-01')])
    const read = (from?: string, to?: string) => reportOf(both, { held: { from, to } }).report
    const named = (id: string) => [{ code: 'outside_registration', vouchers: [{ journal_entry_id: id }] }]
    expect(read('2026-08-01')).toMatchObject({ totals: { output_vat: 42 }, warnings: named('july') })
    expect(read('2026-08-01').warnings[0]!.message_sv).toContain('gäller från 2026-08-01.')
    expect(read(undefined, '2026-07-31')).toMatchObject({ totals: { output_vat: 42 }, warnings: named('august') })
    expect(read('2026-07-31', '2026-08-01').warnings).toEqual([])
    // Held on no day of the period: all of it is.
    expect(read('2026-10-01').warnings).toMatchObject([{ code: 'outside_registration', vouchers: [{}, {}] }])
    // What only settles VAT is dated after the last period by nature.
    const paid = books([entry('paid', '2026-08-20', [{ account: '2680', debit: 210 }, { account: '1930', credit: 210 }])], { held: { 2680: 210 } })
    expect(reportOf(paid, { held: { to: '2026-07-31' } }).report.warnings).toEqual([])
  })

  it('shows a line the report never read as a difference', () => {
    const input = books([entry('s', D, [{ account: '1510', debit: 1_210, ...euro(121) }, { account: '3110', credit: 1_000 }, { account: '2680', credit: 210 }])])
    input.ledger.set('3110', -1_250)
    const { report } = reportOf(input)
    const nothingRead = books([])
    nothingRead.ledger.set('3110', -250)
    expect(reportOf(nothingRead).report.nil_return).toBe(false)
    expect(report.tie_out).toMatchObject({ ok: false, rows: [{ accounts: ['3110'], difference_sek: 250 }, { difference_sek: 0 }] })
    expect(report.warnings).toMatchObject([{ code: 'tie_out_difference' }])
    expect(report.warnings[0].message_sv).toContain('3110')
  })
})
