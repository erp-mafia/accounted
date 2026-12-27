import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import type { CurrencyLine, PurchaseDocument } from '../classify'
import type { RegistrationAccount, RegistrationEntry } from '../movement'
import { books, entry, mirrored, reportOf } from './company-books'

/**
 * A month of a French registration, by hand, on the lines of the CA3. Kronor
 * are 10 per euro, so the euro amounts can be read off the verifikat.
 *
 *   A1  5 000.40 + 1 234.56 + 99.50 = 6 334.46             6 334
 *   08  5 000.40 + 800 + 1 000 = 6 800.40, 1 000.08 + 160 + 200 = 1 360.08
 *   09  1 234.56 / 67.90 -> 1 235 / 68      9B  99.50 / 9.95 -> 100 / 10
 *   B5  250.50 -> 251, its VAT 50.10 -> 50 on 21
 *   16  1 360 + 68 + 10 + 120 + 10 = 1 568  23  800 + 580 + 50 = 1 430
 */
const ACCOUNTS: RegistrationAccount[] = ([
  ['3120', 'sales_local', 20], ['3121', 'sales_local', 10], ['3122', 'sales_local', 5.5], ['3123', 'sales_local', 2.1],
  ['3124', 'sales_reverse_charge', null], ['3125', 'sales_eu', null], ['3126', 'sales_export', null],
  ['2690', 'output_vat', null], ['2691', 'output_vat_self', null], ['2692', 'input_vat', null], ['2693', 'settlement', null],
] as const).map(([account_number, purpose, rate]) => ({ account_number, account_name: account_number, purpose, rate }))

const RATE = 10
type Booked = RegistrationEntry & { labels: CurrencyLine[] }
const inEuro = (amount: number) => ({ currency: 'EUR', amount, rate: RATE })

/** A sale in euro. A negative one is a credit note. */
function sale(id: string, account: string, net: number, vat = 0): Booked {
  const side = (value: number) => (value < 0 ? { debit: -value * RATE } : { credit: value * RATE })
  const total = roundOre(net + vat)
  return entry(id, '2026-08-10', [
    { account: '1510', ...(total < 0 ? { credit: -total * RATE } : { debit: total * RATE }), ...inEuro(Math.abs(total)) },
    { account, ...side(net) },
    ...(vat ? [{ account: '2690', ...side(vat) }] : []),
  ])
}

const document = (purchase: PurchaseDocument['purchase'], net: number, vat: number, rate: number, extra: Partial<PurchaseDocument> = {}, fixed_asset = false): PurchaseDocument =>
  ({ purchase, is_credit_note: false, currency: 'EUR', exchange_rate: RATE, total: roundOre(net + vat), rows: [{ net, vat, rate, fixed_asset }], ...extra })

function purchase(id: string, net: number, vat: number, selfAssessed: boolean, credit = false): Booked {
  const lines = [
    { account: '4010', debit: net * RATE },
    { account: '2692', debit: vat * RATE },
    ...(selfAssessed ? [{ account: '2691', credit: vat * RATE }] : []),
    { account: '2440', credit: (net + (selfAssessed ? 0 : vat)) * RATE, ...inEuro(net + (selfAssessed ? 0 : vat)) },
  ]
  return entry(id, '2026-08-12', credit ? lines.map(({ debit, credit: other, ...line }) => ({ ...line, debit: other, credit: debit })) : lines)
}

const month = { country: 'FR', period: ['monthly', 2026, 8] as ['monthly', number, number] }
const linesOf = (report: ReturnType<typeof reportOf>['report']) =>
  Object.fromEntries(report.return_form!.lines.map((line) => [line.line, line.base === null ? line.vat : line.vat === null ? line.base : [line.base, line.vat]]))

describe('the CA3 lines of a French registration', () => {
  const stornoed = sale('cancelled', '3120', 300, 60)
  const { report } = reportOf(books([
    sale('s20', '3120', 5_000.4, 1_000.08),
    sale('s55', '3122', 1_234.56, 67.9),
    sale('s10', '3121', 99.5, 9.95),
    sale('credit', '3120', -250.5, -50.1),
    stornoed,
    entry('cancelled-storno', '2026-08-20', [
      { account: '1510', credit: 3_600, ...inEuro(360) }, { account: '3120', debit: 3_000 }, { account: '2690', debit: 600 },
    ], { reverses_id: 'cancelled' }),
    sale('buyer-owes', '3124', 2_000),
    sale('eu', '3125', 3_333.33),
    sale('eu-credit', '3125', -333.33),
    sale('export', '3126', 1_500),
    purchase('reverse', 800, 160, true),
    purchase('acquisition', 1_000, 200, true),
    purchase('import', 600, 120, true),
    purchase('machine', 4_000, 800, false),
    purchase('rent', 500, 100, false),
    purchase('supplier-credit', 50, 10, false, true),
  ], {
    accounts: ACCOUNTS,
    purchases: {
      reverse: document('local_reverse_charge', 800, 0, 20),
      acquisition: document('eu_acquisition', 1_000, 0, 20),
      import: document('import', 600, 0, 20),
      machine: document('local_vat', 4_000, 800, 20, {}, true),
      rent: document('local_vat', 500, 100, 20),
      'supplier-credit': document('local_vat', 50, 10, 20, { is_credit_note: true }),
    },
    buyers: {
      eu: { customer_id: 'c', name: 'Beispiel GmbH', vat_number: 'DE123456789', problem: null },
      'eu-credit': { customer_id: 'c', name: 'Beispiel GmbH', vat_number: 'DE123456789', problem: null },
    },
  }), month)

  it('puts every amount on its line, credit notes on lines of their own', () => {
    expect(linesOf(report)).toEqual({
      A1: 6_334, A4: 600, B2: 1_000, B4: 800, B5: 251, E1: 1_500, F2: 3_333, F7: 2_000, F8: 333,
      '08': [6_800, 1_360], '09': [1_235, 68], '9B': [100, 10], I1: [600, 120],
      '15': 10, '16': 1_568, '17': 200, '19': 800, '20': 580, '21': 50, '23': 1_430, '24': 120, TD: 138,
    })
    expect(report.return_form!.vat_to_pay).toBe(138)
  })

  it('never writes an amount below zero', () => {
    expect(report.return_form!.lines.every((line) => (line.base ?? 0) >= 0 && (line.vat ?? 0) >= 0)).toBe(true)
  })

  it('names the lines a person must look at', () => {
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['fr_line_21_part', 'fr_services_when_paid', 'fr_b4_supplier', 'fr_import_prefilled'])
  })

  it('keeps the detail in cents, the credit notes in the sums', () => {
    expect(report.sales[0]).toMatchObject({ rate: 20, base: 4_749.9, vat: 949.98, credited_base: -250.5, credited_vat: -50.1 })
    expect(report.warnings).toEqual([])
    expect(report.tie_out.ok).toBe(true)
  })

  it('gives the French list of EU sales what was sold and what was credited apart, in whole euro', () => {
    // 3 333.33 under code 21 and 333.33 under code 25: not the 3 000.00 between them.
    expect(report.eu_sales).toMatchObject([{ buyer_vat_number: 'DE123456789', amount: 3_000, return_amount: 3_333, return_credited: 333 }])
  })
})

describe('what a return has no line for', () => {
  const fr = (entries: Booked[], purchases: Record<string, PurchaseDocument> = {}) =>
    reportOf(books(entries, { accounts: ACCOUNTS, purchases }), month).report
  const services = { code: 'fr_services_when_paid' }

  it('puts the VAT of a machine on line 19 whole when a discount on other goods stands beside it', () => {
    // 300 for the machine, 200 for goods, and 200 off the goods: 60 of VAT, all of it on the machine.
    const report = fr([purchase('p', 300, 60, false)], {
      p: { ...document('local_vat', 0, 0, 20), rows: [
        { net: 300, vat: 60, rate: 20, fixed_asset: true },
        { net: 200, vat: 40, rate: 20, fixed_asset: false },
        { net: -200, vat: -40, rate: 20, fixed_asset: false },
      ] },
    })
    expect(linesOf(report)).toMatchObject({ '19': 60, '23': 60 })
    expect(linesOf(report)).not.toHaveProperty('20')
  })

  it('keeps the VAT of a machine on line 19 when goods sent back at its rate cancel it', () => {
    // 60 on the machine and 60 back, both at 20 %, beside goods with 10 of VAT at 10 %.
    const report = fr([purchase('p', 100, 10, false)], {
      p: { ...document('local_vat', 0, 0, 20), rows: [
        { net: 300, vat: 60, rate: 20, fixed_asset: true },
        { net: -300, vat: -60, rate: 20, fixed_asset: false },
        { net: 100, vat: 10, rate: 10, fixed_asset: false },
      ] },
    })
    expect(linesOf(report)).toMatchObject({ '19': 60, '20': -50, '23': 10 })
    expect(report.return_form!.notes).toMatchObject([services, { code: 'fr_line_below_zero' }])
    expect(report.purchases.map((row) => [row.rate, row.base, row.vat_deductible])).toEqual([[20, 0, 0], [10, 100, 10]])
  })

  it('keeps it there when goods sent back at another rate cancel all of the VAT', () => {
    // A machine for 1 000 at 20 % and goods for 2 000 sent back at 10 %: 200 of VAT each way, nothing in all.
    const purchases = {
      p: { ...document('local_vat', 0, 0, 20), rows: [
        { net: 1_000, vat: 200, rate: 20, fixed_asset: true }, { net: -2_000, vat: -200, rate: 10, fixed_asset: false },
      ] },
    }
    const lines = [
      { account: '1220', debit: 10_000 }, { account: '2692', debit: 2_000 },
      { account: '4010', credit: 20_000 }, { account: '2692', credit: 2_000 }, { account: '2440', debit: 10_000, ...inEuro(1_000) },
    ]
    const report = fr([entry('p', '2026-08-12', lines)], purchases)
    expect(linesOf(report)).toEqual({ '16': 0, '19': 200, '20': -200, '23': 0, TD: 0 })
    expect(report.return_form!.notes).toMatchObject([services, { code: 'fr_line_below_zero', message_en: expect.stringContaining('here: line 20.') }])
    expect(report.purchases.map((row) => [row.rate, row.base, row.vat_deductible])).toEqual([[20, 1_000, 200], [10, -2_000, -200]])
    expect(report.warnings).toEqual([])
    // Its storno in another month takes all of it back.
    const storno = fr([entry('p', '2026-08-12', mirrored(lines), { reverses_id: 'july' })], purchases)
    expect(storno.purchases.map((row) => [row.rate, row.base, row.vat_deductible])).toEqual([[20, -1_000, -200], [10, 2_000, 200]])
    expect(linesOf(storno)).toEqual({ '16': 0, '23': 0, TD: 0 })
  })

  it('keeps it there when goods sent back at its own rate cancel all of the VAT', () => {
    // 1 000 for the machine and 1 000 back, both at 20 %: 200 on line 19, 200 off line 20, and nothing in all.
    const report = fr([entry('p', '2026-08-12', [
      { account: '1220', debit: 10_000 }, { account: '2692', debit: 2_000 }, { account: '4010', credit: 10_000 }, { account: '2692', credit: 2_000 },
    ])], {
      p: { ...document('local_vat', 0, 0, 20), rows: [
        { net: 1_000, vat: 200, rate: 20, fixed_asset: true }, { net: -1_000, vat: -200, rate: 20, fixed_asset: false },
      ] },
    })
    expect(linesOf(report)).toEqual({ '16': 0, '19': 200, '20': -200, '23': 0, TD: 0 })
    expect(report.return_form!.notes).toMatchObject([services, { code: 'fr_line_below_zero' }])
    expect(report.warnings).toEqual([])
  })

  it('divides VAT that all but cancels by its rows, and not by the few kronor left', () => {
    // 200.00 of VAT on the machine and 199.99 back, at 11.4523 kronor per euro: 2 290.46 less 2 290.35 is 0.11.
    const report = fr([entry('p', '2026-08-12', [
      { account: '1220', debit: 11_452.3 }, { account: '4010', credit: 22_903.45 }, { account: '2692', debit: 0.11 },
      { account: '2440', debit: 11_451.04, currency: 'EUR', amount: 999.89, rate: 11.4523 },
    ])], {
      p: { ...document('local_vat', 0, 0, 20, { exchange_rate: 11.4523 }), rows: [
        { net: 1_000, vat: 200, rate: 20, fixed_asset: true }, { net: -1_999.9, vat: -199.99, rate: 10, fixed_asset: false },
      ] },
    })
    expect(report.purchases.map((row) => [row.rate, row.vat_deductible, row.vat_deductible_sek])).toEqual([[20, 200, 2_290.46], [10, -199.99, -2_290.35]])
    expect(linesOf(report)).toMatchObject({ '19': 200, '20': -200, '23': 0 })
  })

  it('leaves a minus row on its own line, and says so when that line ends below zero', () => {
    // A machine for 300, and goods for 200 sent back on the same invoice.
    const swapped = document('local_vat', 0, 0, 20)
    const purchases = {
      p: { ...swapped, rows: [{ net: 300, vat: 60, rate: 20, fixed_asset: true }, { net: -200, vat: -40, rate: 20, fixed_asset: false }] },
      goods: document('local_vat', 500, 100, 20),
    }
    const alone = fr([purchase('p', 100, 20, false)], purchases)
    expect(linesOf(alone)).toEqual({ '16': 0, '19': 60, '20': -40, '23': 20, '25': 20 })
    expect(alone.return_form!.notes).toMatchObject([services, { code: 'fr_line_below_zero', message_en: expect.stringContaining('here: line 20.') }])
    // With other goods the line holds what it should.
    const month = fr([purchase('p', 100, 20, false), purchase('goods', 500, 100, false)], purchases)
    expect(linesOf(month)).toMatchObject({ '19': 60, '20': 60, '23': 120 })
    expect(month.return_form!.notes).toMatchObject([services])
    // At another rate, the base is below zero too: 200 of goods from Germany and 100 back at 10 %.
    const acquired = fr([entry('p', '2026-08-12', [
      { account: '4010', debit: 1_000 }, { account: '2692', debit: 300 }, { account: '2691', credit: 300 }, { account: '2440', credit: 1_000, ...inEuro(100) },
    ])], { p: { ...document('eu_acquisition', 0, 0, 20), rows: [{ net: 200, vat: 0, rate: 20, fixed_asset: false }, { net: -100, vat: 0, rate: 10, fixed_asset: false }] } })
    expect(linesOf(acquired)).toMatchObject({ B2: 100, '08': [200, 40], '9B': [-100, -10], '16': 30, '20': 30 })
    expect(acquired.return_form!.notes).toMatchObject([{ code: 'fr_line_below_zero', message_en: expect.stringContaining('here: line 9B.') }])
  })

  it('names a base below zero whose VAT is not', () => {
    // 300 at 20 % and 400 back at 10 %: VAT to pay, on less than nothing bought.
    const acquired = fr([entry('p', '2026-08-12', [
      { account: '4010', credit: 1_000 }, { account: '2692', debit: 200 }, { account: '2691', credit: 200 }, { account: '2440', debit: 1_000, ...inEuro(100) },
    ])], { p: { ...document('eu_acquisition', 0, 0, 20), rows: [{ net: 300, vat: 0, rate: 20, fixed_asset: false }, { net: -400, vat: 0, rate: 10, fixed_asset: false }] } })
    expect(linesOf(acquired)).toMatchObject({ B2: -100, '08': [300, 60], '9B': [-400, -40], '16': 20 })
    expect(acquired.return_form!.notes).toMatchObject([{ code: 'fr_line_below_zero', message_en: expect.stringContaining('here: line B2, 9B.') }])
  })

  it('divides the VAT between lines 19 and 20 by what each row deducts of its own', () => {
    // A machine and goods for 1 000 each from Germany; half of the goods' VAT is not deducted.
    const lines = [
      { account: '4010', debit: 21_000 }, { account: '2692', debit: 3_000 }, { account: '2691', credit: 4_000 }, { account: '2440', credit: 20_000, ...inEuro(2_000) },
    ]
    const report = fr([entry('p', '2026-08-12', lines)], {
      p: { ...document('eu_acquisition', 0, 0, 20), rows: [
        { net: 1_000, vat: 0, rate: 20, fixed_asset: true },
        { net: 1_000, vat: 0, rate: 20, deduction_share: 0.5, fixed_asset: false },
      ] },
    })
    expect(linesOf(report)).toMatchObject({ B2: 2_000, '17': 400, '19': 200, '20': 100 })
  })

  it('is VAT to get back on line 25 when more is deducted than due', () => {
    const report = fr([sale('s', '3120', 100, 20), purchase('p', 1_000, 200, false)], { p: document('local_vat', 1_000, 200, 20) })
    expect(linesOf(report)).toEqual({ A1: 100, '08': [100, 20], '16': 20, '20': 200, '23': 200, '25': 180 })
    expect(report.return_form!.vat_to_pay).toBe(-180)
  })

  it.each([
    ['goods from another EU country', 'eu_acquisition'],
    ['a purchase with reverse charge', 'local_reverse_charge'],
    ['an import', 'import'],
  ] as const)('pays back on 15 what was deducted on %s that is credited, and takes what was owed off on 21', (_what, kind) => {
    // 100 at 20 %: 20 was owed and 20 deducted. No line is named for the 100.
    const report = fr([purchase('p', 100, 20, true, true)], { p: document(kind, 100, 0, 20, { is_credit_note: true }) })
    expect(linesOf(report)).toEqual({ '15': 20, '16': 20, '21': 20, '23': 20, TD: 0 })
    expect(report.purchases).toMatchObject([{ kind, base: -100, vat_owed: -20, vat_deductible: -20 }])
    expect(report.return_form!.notes).toMatchObject([
      { code: 'fr_line_21_part' }, { code: 'fr_credited_purchase_base', message_en: expect.stringMatching(/excluding VAT, 100,00\s€, is not on any line/) },
    ])
    // The form has sub-lines of its own for what was imported.
    const [part] = report.return_form!.notes
    for (const message of [part!.message_sv, part!.message_en]) expect(message.includes('produits importés hors produits pétroliers')).toBe(kind === 'import')
  })

  it('pays back only what was deducted of it', () => {
    // 100 at 20 %, half of it deducted: 10 to pay back, and the 20 owed comes off. The 10 that was a cost is had back.
    const report = fr([entry('p', '2026-08-12', [
      { account: '4010', credit: 1_100 }, { account: '2692', credit: 100 }, { account: '2691', debit: 200 }, { account: '2440', debit: 1_000, ...inEuro(100) },
    ])], { p: { ...document('eu_acquisition', 0, 0, 20, { is_credit_note: true }), rows: [{ net: 100, vat: 0, rate: 20, deduction_share: 0.5, fixed_asset: false }] } })
    expect(linesOf(report)).toEqual({ '15': 10, '16': 10, '21': 20, '23': 20, '25': 10 })
  })

  it('names a sale and what is taken off it in one verifikat typed by hand: the lines have only the difference', () => {
    const typed = (id: string, account: string, sold: number, off: number, vat = 0) => entry(id, '2026-08-10', [
      { account: '1510', debit: (sold - off + vat) * RATE, ...inEuro(sold - off + vat) },
      { account, credit: sold * RATE }, { account, debit: off * RATE }, ...(vat ? [{ account: '2690', credit: vat * RATE }] : []),
    ])
    const entries = [typed('local', '3120', 100, 40, 12), typed('eu', '3125', 100, 40), typed('invoiced', '3126', 100, 40), sale('plain', '3120', 100, 20)]
    const sales = { invoiced: { currency: 'EUR', exchange_rate: RATE, rows: 2 } }
    const namedIn = (country: string, booked: Booked[]) => {
      const { report } = reportOf(books(booked, { accounts: ACCOUNTS, sales }), { ...month, country })
      const netted = report.warnings.filter(({ code }) => code === 'sale_and_credit_netted')
      return { netted: netted.flatMap(({ vouchers }) => vouchers.map((voucher) => voucher.journal_entry_id)), nil: report.nil_return }
    }
    // An invoice's own minus row is its price, and the Netherlands takes what is credited off the same box.
    expect(namedIn('FR', entries)).toEqual({ netted: ['local', 'eu'], nil: false })
    expect(namedIn('NL', entries)).toEqual({ netted: [], nil: false })
    // A sale and all of it credited: no figure, and still two lines to fill in France.
    expect(namedIn('FR', [typed('all', '3126', 100, 100)])).toEqual({ netted: ['all'], nil: false })
    expect(namedIn('NL', [typed('all', '3126', 100, 100)])).toEqual({ netted: [], nil: true })
  })

  it('says when VAT on services is due in France, where there is French VAT on a sale or a purchase', () => {
    const codes = (...given: Parameters<typeof fr>) => fr(...given).return_form!.notes.map((note) => note.code)
    expect(codes([sale('s', '3120', 100, 20)])).toEqual(['fr_services_when_paid'])
    expect(codes([purchase('p', 100, 20, false)], { p: document('local_vat', 100, 20, 20) })).toEqual(['fr_services_when_paid'])
    expect(codes([sale('s', '3126', 100)])).toEqual([])
    expect(codes([purchase('p', 100, 20, true)], { p: document('eu_acquisition', 100, 0, 20) })).toEqual([])
  })

  it('says which lines and which list take a correction, when a storno takes back a verifikat of an earlier period', () => {
    const codes = (...entries: Booked[]) => fr(entries, { p: document('local_vat', 100, 20, 20) }).return_form!.notes.map((note) => note.code)
    const ofJuly = (booked: Booked) => ({ ...booked, reverses_id: 'july' })
    expect(codes(ofJuly(sale('s', '3120', -100, -20)))).toEqual(['fr_corrected_return', 'fr_line_21_part', 'fr_services_when_paid'])
    expect(codes(ofJuly(purchase('p', 100, 20, false, true)))).toEqual(['fr_corrected_return', 'fr_services_when_paid'])
    // Without VAT it can still have been a sale that should have had it.
    expect(codes(ofJuly(sale('s', '3126', -100)))).toEqual(['fr_corrected_return'])
    expect(codes(ofJuly(sale('s', '3125', -100)))).toEqual(['fr_corrected_return', 'fr_list_correction'])
    // The lines above hold both the storno and what is booked anew: with the difference beside them it would count twice.
    const [note] = fr([ofJuly(sale('s', '3120', -100, -20)), sale('anew', '3120', 120, 24)]).return_form!.notes
    expect(note).toMatchObject({ code: 'fr_corrected_return', message_sv: expect.stringContaining('räkna bort stornot och den nya bokningen från raderna'), message_en: expect.stringContaining('take the storno and the new booking off the lines') })
    // A credit note, or the storno of one of the month itself, corrects nothing that is filed.
    expect(codes(sale('s', '3125', -100))).toEqual([])
    expect(codes(sale('august', '3125', 300), { ...sale('s', '3125', -100), reverses_id: 'august' })).toEqual([])
  })

  it('says that F7 alone is no French return', () => {
    expect(fr([sale('s', '3124', 100)]).return_form!.notes.map((note) => note.code)).toEqual(['fr_f7_alone'])
  })

  it('leaves the VAT of a purchase nobody knows the kind of off both sides', () => {
    const report = fr([purchase('p', 100, 20, true)])
    expect(report.purchases).toMatchObject([{ kind: 'unknown', rate: null, base: null, vat_owed: 20, vat_deductible: 20 }])
    expect(linesOf(report)).toEqual({ '16': 0, '23': 0, TD: 0 })
    expect(report.return_form!.notes).toMatchObject([{ code: 'purchase_kind_unknown' }])
    expect(report.warnings.map((warning) => warning.code)).toEqual(['purchase_without_document'])
  })

  it('asks for the split when assets and costs share a verifikat without a document', () => {
    const mixed = entry('m', '2026-08-02', [
      { account: '1220', debit: 1_000 }, { account: '5410', debit: 1_000 }, { account: '2692', debit: 400 }, { account: '1930', credit: 2_400, ...inEuro(240) },
    ])
    const report = fr([mixed])
    expect(linesOf(report)).toEqual({ '16': 0, '20': 40, '23': 40, '25': 40 })
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['fr_services_when_paid', 'fr_assets_unclear'])
  })

  it('leaves an amount at a rate it has not placed off the lines, and says so', () => {
    const accounts = ACCOUNTS.map((account) => (account.account_number === '3123' ? { ...account, rate: 8.5 } : account))
    const report = reportOf(books([sale('s', '3123', 200, 17)], { accounts }), month).report
    expect(linesOf(report)).toEqual({ '16': 0, '23': 0, TD: 0 })
    expect(report.return_form!.notes).toMatchObject([{ code: 'rate_without_line' }])
    expect(report.totals.output_vat).toBe(17)
  })

  it('has no lines at all for another country, or for a return in another currency', () => {
    const input = books([sale('s', '3120', 100, 20), sale('eu', '3125', 100)], { accounts: ACCOUNTS })
    expect(reportOf(input, { ...month, country: 'DE' }).report).toMatchObject({ return_form: null, eu_sales: [{ amount: 100, return_amount: null, return_credited: null }] })
    expect(reportOf({ ...input, currency: 'PLN' }, { ...month, published: { '2026-08-10': 2.5 } }).report).toMatchObject({ return_form: null, eu_sales: [{ return_amount: null, return_credited: null }] })
  })
})

describe('a purchase from Germany with goods sent back on it, and VAT on some of it that is not deducted', () => {
  const read = (rows: Array<[net: number, rate: number, share?: number]>, lines: Parameters<typeof entry>[2], { credit = false, ...extra }: { credit?: boolean; reverses_id?: string } = {}) => {
    const { report } = reportOf(books([entry('p', '2026-08-12', lines, extra)], {
      accounts: ACCOUNTS,
      purchases: { p: { ...document('eu_acquisition', 0, 0, 20), is_credit_note: credit, rows: rows.map(([net, rate, deduction_share]) => ({ net, vat: 0, rate, deduction_share, fixed_asset: false })) } },
    }), month)
    return { report, rows: report.purchases.map((row) => [row.rate, row.base, row.vat_owed, row.vat_deductible]), warnings: report.warnings, notes: report.return_form!.notes }
  }
  // 2 000 at 10 % that is not deducted, and 1 000 back at 20 % that was: 200 owed and 200 not any more, so
  // nothing in all, and the 200 deducted then is to pay back.
  const cancelling: Parameters<typeof read>[0] = [[2_000, 10, 0], [-1_000, 20]]
  const booked = [
    { account: '4010', debit: 22_000 }, { account: '2691', credit: 2_000 },
    { account: '4010', credit: 10_000 }, { account: '2691', debit: 2_000 }, { account: '2692', credit: 2_000 },
    { account: '2440', credit: 10_000, ...inEuro(1_000) },
  ]

  it('keeps each row on its own side when the VAT owed on them cancels', () => {
    const { report, rows, warnings, notes } = read(cancelling, booked)
    expect(rows).toEqual([[20, -1_000, -200, -200], [10, 2_000, 200, 0]])
    expect(warnings).toEqual([])
    expect(linesOf(report)).toEqual({ B2: 1_000, '08': [-1_000, -200], '9B': [2_000, 200], '16': 0, '20': -200, '23': -200, TD: 200 })
    expect(notes).toMatchObject([{ code: 'fr_line_below_zero', message_en: expect.stringContaining('here: line 08, 20, 23.') }])
  })

  it.each([
    ['its storno in another month', { reverses_id: 'july' }],
    ['a credit note of all of it', { credit: true }],
    ['a verifikat that only its VAT says it of', {}],
  ])('turns every row around for %s, each on its own lines', (_what, extra) => {
    const { report, rows, warnings, notes } = read(cancelling, mirrored(booked), extra)
    expect(rows).toEqual([[20, 1_000, 200, 200], [10, -2_000, -200, 0]])
    expect(warnings).toEqual([])
    // The 1 000 is bought after all, 200 owed and deducted. Of the 2 000 the 200 owed comes off, and nothing was deducted.
    expect(linesOf(report)).toEqual({ B2: 1_000, '08': [1_000, 200], '16': 200, '17': 200, '20': 200, '21': 200, '23': 400, '25': 200 })
    expect(notes).toMatchObject([
      ...('reverses_id' in extra ? [{ code: 'fr_corrected_return' }] : []),
      { code: 'fr_line_21_part' }, { code: 'fr_credited_purchase_base', message_en: expect.stringMatching(/excluding VAT, 2\s000,00\s€, is not on any line/) },
    ])
  })

  it('is no mismatch when more is deducted than is owed in all, as its rows say', () => {
    // 1 000 at 20 % that is deducted, and 2 000 back at 10 % that was not.
    const back = read([[1_000, 20], [-2_000, 10, 0]], [
      { account: '4010', debit: 10_000 }, { account: '2691', credit: 2_000 }, { account: '2692', debit: 2_000 },
      { account: '4010', credit: 22_000 }, { account: '2691', debit: 2_000 }, { account: '2440', debit: 10_000, ...inEuro(1_000) },
    ])
    expect(back.rows).toEqual([[20, 1_000, 200, 200], [10, -2_000, -200, 0]])
    expect(back.warnings).toEqual([])
    expect(linesOf(back.report)).toMatchObject({ B2: -1_000, '08': [1_000, 200], '9B': [-2_000, -200], '16': 0, '20': 200, '25': 200 })
    // 1 000 at 10 % that is not deducted, and 1 000 back at 20 % that was: 100 less is owed, and 200 less deducted.
    const less = read([[1_000, 10, 0], [-1_000, 20]], [
      { account: '4010', debit: 11_000 }, { account: '2691', credit: 1_000 },
      { account: '4010', credit: 10_000 }, { account: '2691', debit: 2_000 }, { account: '2692', credit: 2_000 },
    ])
    expect(less.rows).toEqual([[20, -1_000, -200, -200], [10, 1_000, 100, 0]])
    expect(less.warnings.map((warning) => warning.code)).toEqual([])
  })
})

describe('the notes of the Dutch return', () => {
  const nl = ACCOUNTS.map((account) => ({ ...account, rate: account.rate === 20 ? 21 : account.rate === 10 ? 9 : account.rate }))
  const quarter = (entries: Booked[], purchases: Record<string, PurchaseDocument> = {}) =>
    reportOf(books(entries, {
      accounts: nl,
      purchases,
      buyers: Object.fromEntries(entries.map(({ journal_entry_id }) => [
        journal_entry_id, { customer_id: journal_entry_id, name: journal_entry_id, vat_number: `DE${journal_entry_id.padStart(9, '1')}`, problem: null },
      ])),
    })).report

  it('takes a credited sale off its own box, below zero when it is the larger', () => {
    const report = quarter([sale('c', '3120', -100, -21)])
    expect(linesOf(report)).toMatchObject({ '1a': [-100, -21], '5a': -21 })
    expect(report.return_form!.vat_to_pay).toBe(-21)
    expect(report.return_form!.notes).toEqual([])
  })

  it('says that a credited sale without Dutch VAT is taken off the box of the sale', () => {
    const report = quarter([sale('1', '3125', 500), sale('2', '3125', -200)])
    expect(linesOf(report)).toMatchObject({ '3b': 300 })
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['nl_list_monthly', 'nl_credited_sales_without_vat'])
  })

  it('says which boxes a credited purchase lowers', () => {
    const report = quarter([purchase('p', 100, 21, false, true)], { p: document('local_vat', 100, 21, 21, { is_credit_note: true }) })
    expect(linesOf(report)).toMatchObject({ '5b': -21 })
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['nl_credited_purchases'])
  })

  it('says what box 4a needs', () => {
    const report = quarter([purchase('p', 100, 21, true)], { p: document('import', 100, 0, 21) })
    expect(linesOf(report)).toMatchObject({ '4a': [100, 21], '5a': 21, '5b': 21 })
    expect(report.return_form!.notes.map((note) => note.code)).toEqual(['nl_import_permit'])
  })

  it('says when the EU sales list may be quarterly, however little the quarter itself sold', () => {
    // The four quarters before it decide too, and the report does not read them.
    const codes = (account: string, over: Parameters<typeof reportOf>[1] = {}) =>
      reportOf(books([sale('1', account, 100)], { accounts: nl }), over).report.return_form!.notes.map((note) => note.code)
    expect(codes('3125')).toEqual(['nl_list_monthly'])
    expect(codes('3126')).toEqual([])
    expect(codes('3125', { period: ['monthly', 2026, 8] })).toEqual([])
  })

  it('says where a correction of more than 1 000 euro goes, when a storno takes back a verifikat of an earlier period', () => {
    const reversed = (reverses_id: string) => ({ ...sale('storno', '3120', -100, -21), reverses_id })
    const codes = (...entries: Booked[]) => quarter(entries).return_form!.notes.map((note) => note.code)
    expect(codes(reversed('june'))).toEqual(['nl_suppletie'])
    // One of the quarter itself corrects no return, and a credit note is no correction.
    expect(codes(sale('august', '3120', 200, 42), reversed('august'))).toEqual([])
    expect(codes(sale('credit', '3120', -100, -21))).toEqual([])
  })

  it('says where the correction of a filed EU sales list goes, and only for a sale that is on it', () => {
    const codes = (entries: Booked[]) => quarter(entries).return_form!.notes.map((note) => note.code)
    const storno = { ...sale('1', '3125', -200), reverses_id: 'june' }
    expect(codes([storno])).toEqual(['nl_list_monthly', 'nl_suppletie', 'nl_list_correction', 'nl_credited_sales_without_vat'])
    expect(codes([sale('1', '3125', -200)])).not.toContain('nl_list_correction')
    expect(codes([{ ...sale('1', '3126', -200), reverses_id: 'june' }])).not.toContain('nl_list_correction')
  })

  it('keeps 3b equal to the list, rounded per buyer', () => {
    // Two buyers of 10.50: 11 and 11 on the list. Their sum alone would round to 21.
    const report = quarter([sale('1', '3125', 10.5), sale('2', '3125', 10.5)])
    expect(report.eu_sales.map((row) => [row.return_amount, row.return_credited])).toEqual([[11, null], [11, null]])
    expect(linesOf(report)).toMatchObject({ '3b': 22 })
  })
})
