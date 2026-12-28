import { describe, expect, it } from 'vitest'
import type { CompanyLine } from '@/tests/fixtures/vat-registration-company'
import type { RegistrationEntry } from '../movement'
import { books, entry, mirrored, reportOf } from './company-books'

/**
 * What VAT without a sale or a supplier invoice beside it is read as, on the
 * accounts of the hand-made Dutch registration: 2680 output VAT, 2681 the VAT
 * the company owes itself, 2682 input VAT, 2683 settlement. 2685 is another
 * registration's input VAT.
 */
const D = '2026-08-10'
const dr = (account: string, debit: number): CompanyLine => ({ account, debit })
const cr = (account: string, credit: number): CompanyLine => ({ account, credit })
const otherVatSides = new Map([['2685', -1 as const]])

type Extra = NonNullable<Parameters<typeof books>[1]>
type Held = NonNullable<Extra['held']>

/** What the report makes of the verifikat 'v': where its VAT went, and what is said about it. */
function readAs(entries: ReturnType<typeof entry>[], extra: Extra = {}) {
  const { report } = reportOf(books(entries, { otherVatSides, ...extra }), { published: { [D]: 10 } })
  expect(report.tie_out.ok).toBe(true)
  const settled = report.settlements.find((voucher) => voucher.journal_entry_id === 'v')
  return {
    settled: settled ? [settled.output_vat_sek, settled.input_vat_sek] : null,
    unplaced: report.unplaced.filter((voucher) => voucher.journal_entry_id === 'v').map((voucher) => voucher.reason),
    deducted: report.totals.input_vat_sek,
    named: report.warnings.filter((warning) => warning.vouchers.some((voucher) => voucher.journal_entry_id === 'v')).map((warning) => warning.code),
  }
}
const typed = (lines: CompanyLine[], extra: Partial<RegistrationEntry> = {}) => entry('v', D, lines, extra)
/** Zero is zero, whichever way it was reached. */
const negative = (value: number) => (value === 0 ? 0 : -value)
/** What the VAT accounts held when the lines clear all of it. */
const clearedBy = (lines: CompanyLine[]): Held => Object.fromEntries(lines
  .filter(({ account }) => ['2680', '2681', '2682'].includes(account))
  .map(({ account, debit = 0, credit = 0 }) => [account, account === '2682' ? credit - debit : debit - credit]))

type Shape = [what: string, lines: CompanyLine[], ...read: number[]]

describe('VAT that is settled', () => {
  // The change of the output VAT accounts and of the input VAT account.
  const shapes: Shape[] = [
    ['the bank, to the krona', [dr('2680', 210), cr('1930', 209.6), cr('3740', 0.4)], -210, 0],
    ['another debt, input VAT too', [dr('2680', 210), cr('2682', 50), cr('2890', 160)], -210, -50],
    ['a tax debt', [dr('2680', 210), cr('2510', 210)], -210, 0],
    ['the tax authority booked as a supplier', [dr('2680', 210), cr('2440', 210)], -210, 0],
    ['such a supplier, input VAT too', [dr('2680', 210), cr('2682', 50), cr('2440', 160)], -210, -50],
    ['such a supplier in another EU country, with the reverse charge the app adds', [
      dr('2680', 630), cr('2682', 210), cr('2440', 420), dr('4535', 420), cr('4598', 420), dr('2645', 105), cr('2614', 105),
    ], -630, -210],
    ['an agent abroad who paid it, with the agent’s fee', [
      dr('2680', 630), cr('2682', 210), dr('6530', 150), cr('2440', 570), dr('4535', 150), cr('4598', 150), dr('2645', 37.5), cr('2614', 37.5),
    ], -630, -210],
    ['an agent who paid the output VAT, with the fee', [dr('2680', 210), dr('6530', 50), cr('2440', 260)], -210, 0],
    ['such an agent abroad', [
      dr('2680', 210), dr('6530', 50), cr('2440', 260), dr('4535', 50), cr('4598', 50), dr('2645', 12.5), cr('2614', 12.5),
    ], -210, 0],
    ['a late filing fee and interest', [dr('2680', 210), dr('8423', 4), dr('6992', 50), cr('1930', 264)], -210, 0],
    ['a refund less a bank fee', [dr('1930', 195), dr('6570', 5), cr('2682', 200)], 0, -200],
    ['a refund with interest', [dr('1930', 203), cr('8314', 3), cr('2682', 200)], 0, -200],
    ['the Swedish VAT of the same quarter', [
      dr('2611', 250), cr('2641', 50), cr('2650', 200), cr('2682', 210), dr('1650', 210),
    ], 0, -210],
    ['one refund for two countries', [dr('1930', 400), cr('2682', 210), cr('2685', 190)], 0, -210],
    // No trade takes both off at once, so a loan account needs no rule of its own.
    ['a loan, input VAT too', [dr('2680', 210), cr('2682', 50), cr('2393', 160)], -210, -50],
    ['each other: owed on a purchase and deducted', [dr('2681', 210), cr('2682', 210)], -210, -210],
    ['an exchange gain', [dr('2680', 6.3), cr('3960', 6.3)], -6.3, 0],
    ['an exchange loss', [dr('7960', 6.3), cr('2682', 6.3)], 0, -6.3],
  ]

  it.each(shapes)('against %s', (_what, lines, output, input) => {
    expect(readAs([typed(lines)], { held: clearedBy(lines) })).toEqual({ settled: [output, input], unplaced: [], deducted: 0, named: [] })
    // Its storno, in a later period, puts back the same.
    expect(readAs([typed(mirrored(lines), { reverses_id: 'earlier' })], { settledThen: { earlier: true } }))
      .toEqual({ settled: [negative(output), negative(input)], unplaced: [], deducted: 0, named: [] })
  })

  it.each(shapes)('and only when it was due, against %s', (_what, lines, output, input) => {
    // The self-assessed VAT is of a purchase, and so is all input VAT.
    const reason = input === 0 ? 'vat_without_sale' : 'vat_without_purchase'
    const named = { settled: null, unplaced: [reason], deducted: 0, named: [reason] }
    // With nothing held, and with ten times as much.
    expect(readAs([typed(lines)])).toEqual(named)
    const more = Object.fromEntries(Object.entries(clearedBy(lines)).map(([account, held]) => [account, 10 * held + 300]))
    expect(readAs([typed(lines)], { held: more })).toEqual(named)
    expect(readAs([typed(mirrored(lines), { reverses_id: 'earlier' })], { settledThen: { earlier: false } })).toEqual(named)
    const { report } = reportOf(books([typed(lines)], { otherVatSides }))
    expect(report).toMatchObject({ unplaced: [{ output_vat_sek: output, input_vat_sek: input }], totals: { output_vat: 0, input_vat: 0 }, nil_return: false })
  })

  it('is no VAT of the period, and leaves a period without any other a nil return', () => {
    const { report } = reportOf(books([entry('back', D, mirrored([dr('2680', 210), cr('2683', 210)]), { reverses_id: 'june' })]))
    expect(report).toMatchObject({ settlements: [{ output_vat_sek: 210, settled_sek: -210 }], nil_return: true })
    expect(reportOf(books([typed([dr('2680', 210), cr('1930', 210)])], { held: { 2680: 210 } })).report.nil_return).toBe(true)
  })

  it('is whatever goes to the settlement account, or the app books as a settlement', () => {
    const both = typed([cr('2680', 300), dr('2682', 210), dr('2683', 90)])
    expect(readAs([both], { held: { 2680: -300, 2682: -210 } })).toEqual({ settled: [300, 210], unplaced: [], deducted: 0, named: [] })
    expect(readAs([both])).toEqual({ settled: [300, 210], unplaced: [], deducted: 0, named: ['settlement_not_due'] })
    const settledByApp = typed([dr('1510', 210), cr('2682', 210)], { source_type: 'vat_settlement' })
    expect(readAs([settledByApp], { held: { 2682: 210 } })).toMatchObject({ settled: [0, -210], named: [] })
    expect(readAs([settledByApp])).toMatchObject({ settled: [0, -210], named: ['settlement_not_due'] })
  })

  it('says when nothing but its amount tells: the VAT can as well be what somebody got or gave back', () => {
    const known = (entries: ReturnType<typeof entry>[], extra: Extra = {}) =>
      reportOf(books(entries, extra)).report.settlements.map((voucher) => voucher.known_by_amount)
    const paidFromTheBank = [dr('2680', 210), cr('1930', 210)]
    const settledFirst = [dr('2680', 210), cr('2683', 210)]
    expect(known([typed(paidFromTheBank)], { held: { 2680: 210 } })).toEqual([true])
    // A supplier that gives back the VAT of the only purchase leaves the same books as the refund of a return.
    expect(known([typed([dr('1930', 210), cr('2682', 210)])], { held: { 2682: 210 } })).toEqual([true])
    expect(known([typed([dr('2681', 210), cr('2682', 210)])], { held: { 2681: 210, 2682: 210 } })).toEqual([true])
    expect(known([typed(settledFirst)], { held: { 2680: 210 } })).toEqual([false])
    expect(known([typed([dr('1510', 210), cr('2682', 210)], { source_type: 'vat_settlement' })], { held: { 2682: 210 } })).toEqual([false])
    // A storno as the one it takes back.
    for (const [lines, byAmount] of [[paidFromTheBank, true], [settledFirst, false]] as const) {
      expect(known([typed(mirrored(lines), { reverses_id: 'earlier' })], { settledThen: { earlier: true } })).toEqual([byAmount])
    }
  })

  it('is an exchange difference that is left on the account, whichever way it goes', () => {
    expect(readAs([typed([dr('2682', 6.3), cr('3960', 6.3)])], { held: { 2682: -6.3 } })).toMatchObject({ settled: [0, 6.3], named: [] })
    expect(readAs([typed([dr('7960', 6.3), cr('2680', 6.3)])], { held: { 2680: -6.3 } })).toMatchObject({ settled: [6.3, 0], named: [] })
    // With nothing left on it, it is no purchase or sale either.
    expect(readAs([typed([dr('2682', 6.3), cr('3960', 6.3)])])).toEqual({ settled: null, unplaced: ['vat_without_purchase'], deducted: 0, named: ['vat_without_purchase'] })
    expect(readAs([typed([dr('7960', 6.3), cr('2680', 6.3)])])).toMatchObject({ settled: null, unplaced: ['vat_without_sale'], named: ['vat_without_sale'] })
  })

  it('is what a payment left on the account, cleared on the last day of a later period too', () => {
    // 10 006 was due and 10 000 paid in July. The books are closed in December, with the autumn's VAT on the account.
    const paid = entry('paid', '2026-07-20', [dr('2680', 10_000), cr('1930', 10_000)])
    const autumn = entry('autumn', '2026-12-04', [dr('1510', 1_210), cr('3110', 1_000), cr('2680', 210)])
    const rounded = (id: string, date: string) => entry(id, date, [dr('2680', 6), cr('3740', 6)])
    const extra = { held: { 2680: 10_006 }, filingEnds: ['2026-06-30', '2026-09-30', '2026-12-31'] }
    for (const day of ['2026-10-15', '2026-12-31']) expect(readAs([paid, autumn, rounded('v', day)], extra)).toMatchObject({ settled: [-6, 0], named: [] })
    // And once.
    expect(readAs([paid, autumn, rounded('first', '2026-10-15'), rounded('v', '2026-12-31')], extra)).toMatchObject({ settled: null, named: ['vat_without_sale'] })
  })
})

describe('VAT that is given back while nothing is due', () => {
  // 10 000 kronor and 21 % VAT, at 10 kronor for the euro.
  const document = (purchase: 'import' | 'local_vat', vat: number) =>
    ({ purchase, is_credit_note: false, currency: 'SEK', exchange_rate: null, total: 10_000 + vat, rows: [{ net: 10_000, vat, rate: 21, fixed_asset: false }] })
  const imported = entry('bought', '2026-08-05', [dr('4010', 10_000), cr('2440', 10_000), dr('2682', 2_100), cr('2681', 2_100)])
  const bought = entry('bought', '2026-08-05', [dr('4010', 10_000), dr('2682', 2_100), cr('2440', 12_100)])
  const sold = entry('sold', '2026-08-05', [dr('1510', 12_100), cr('3110', 10_000), cr('2680', 2_100)])
  const charged = entry('charged', '2026-08-05', [dr('2682', 2_100), cr('1930', 2_100)])

  it.each([
    ['by Customs, for a lower value', imported, { purchases: { bought: document('import', 0) } }, [dr('2681', 210), cr('2682', 210)], [210, 210], [-210, -210], 'vat_without_purchase'],
    ['by a supplier, to the bank', bought, { purchases: { bought: document('local_vat', 2_100) } }, [dr('1930', 210), cr('2682', 210)], [0, 210], [0, -210], 'vat_without_purchase'],
    ['to a customer, from the bank', sold, {}, [dr('2680', 210), cr('1930', 210)], [210, 0], [-210, 0], 'vat_without_sale'],
    ['by Customs, all it had taken', charged, {}, [dr('1930', 2_100), cr('2682', 2_100)], [0, 210], [0, -2_100], 'vat_without_purchase'],
  ] as const)('is named with its amount, and taken off no figure: %s', (_what, first, extra, lines, [output, input], [outputBack, inputBack], reason) => {
    const { report } = reportOf(books([first, typed([...lines])], extra), { published: { '2026-08-05': 10, [D]: 10 } })
    expect(report.totals).toMatchObject({ output_vat: output, input_vat: input })
    expect(report.settlements).toEqual([])
    expect(report.unplaced).toMatchObject([{ journal_entry_id: 'v', reason, output_vat_sek: outputBack, input_vat_sek: inputBack }])
    expect(report.warnings).toMatchObject([{ code: reason, vouchers: [{ journal_entry_id: 'v' }] }])
  })

  it('and what is charged after it is VAT of the period again', () => {
    const back = entry('back', '2026-08-06', [dr('1930', 2_100), cr('2682', 2_100)])
    expect(readAs([charged, back, typed([dr('2682', 2_100), cr('1930', 2_100)])])).toEqual({ settled: null, unplaced: [], deducted: 4_200, named: [] })
    // Once the period has ended, it is what brings the account up.
    const extra = { held: {}, earlier: [entry('back', '2026-06-10', [dr('1930', 2_100), cr('2682', 2_100)])], filingEnds: ['2026-06-30', '2026-09-30'] }
    expect(readAs([typed([dr('2682', 2_100), cr('1930', 2_100)])], extra)).toEqual({ settled: [0, 2_100], unplaced: [], deducted: 0, named: [] })
  })
})

describe('VAT that is a purchase’s, taken back or made a cost', () => {
  const shapes: Shape[] = [
    ['a bank fee sent back', [dr('1930', 121), cr('6570', 100), cr('2682', 21)], -21],
    ['goods sent back', [dr('2440', 1_210), cr('4010', 1_000), cr('2682', 210)], -210],
    ['a machine sent back', [dr('2440', 1_210), cr('1220', 1_000), cr('2682', 210)], -210],
    ['a prepaid cost sent back', [dr('2440', 1_210), cr('1790', 1_000), cr('2682', 210)], -210],
    ['an advance paid back', [dr('1930', 1_210), cr('1480', 1_000), cr('2682', 210)], -210],
    ['moved to the Swedish input VAT', [dr('2641', 210), cr('2682', 210)], -210],
    ['moved to another country’s', [dr('2685', 210), cr('2682', 210)], -210],
    ['not deductible: a fee', [dr('6992', 210), cr('2682', 210)], -210],
    ['not deductible: the goods', [dr('1460', 210), cr('2682', 210)], -210],
    ['goods sent back with the VAT owed for them', [dr('2440', 1_000), cr('4515', 1_000), dr('2681', 210), cr('2682', 210)], -210],
    ['charged by Customs', [dr('2682', 2_100), cr('1930', 2_100)], 2_100],
    ['charged by a forwarder', [dr('2682', 2_100), cr('2440', 2_100)], 2_100],
    ['charged by a forwarder, with the freight', [dr('2682', 2_100), dr('5710', 500), cr('2440', 2_600)], 2_100],
  ]

  it.each(shapes)('%s', (_what, lines, deducted) => {
    expect(readAs([typed(lines)])).toMatchObject({ settled: null, unplaced: [], deducted })
    // Its storno in a later period, also when it was all the VAT there was.
    expect(readAs([typed(mirrored(lines), { reverses_id: 'earlier' })], { held: { 2682: deducted }, settledThen: { earlier: false } }))
      .toMatchObject({ settled: null, unplaced: [], deducted: negative(deducted) })
  })

  it('bought in the EU, typed by hand and rounded', () => {
    expect(readAs([typed([dr('2682', 210), cr('2681', 209.6), cr('3740', 0.4)])])).toMatchObject({ settled: null, deducted: 210, named: ['purchase_without_document'] })
  })
})

describe('VAT the books do not explain', () => {
  it.each<Shape>([
    ['a customer pays less', [dr('2680', 210), cr('1510', 210)]],
    ['a customer gets some of it back', [dr('2680', 210), cr('1930', 110), cr('1510', 100)]],
    ['a customer never pays', [dr('6351', 1_000), dr('2680', 210), cr('1510', 1_210)]],
    ['output VAT moved to the Swedish account', [dr('2680', 210), cr('2611', 210)]],
    ['output VAT moved there, with input VAT', [dr('2680', 210), cr('2682', 50), cr('2611', 160)]],
    ['output VAT made less of a cost', [dr('2680', 210), cr('4010', 210)]],
    ['output VAT added', [dr('1930', 210), cr('2680', 210)]],
  ])('is named and in no figure: %s', (_what, lines) => {
    expect(readAs([typed(lines)])).toMatchObject({ settled: null, unplaced: ['vat_without_sale'], named: ['vat_without_sale'] })
  })

  it.each<Shape>([
    ['by a supplier', [dr('2440', 210), cr('2682', 210)]],
    ['by a supplier in another EU country, with the reverse charge the app adds', [
      dr('2440', 210), cr('2682', 210), cr('4535', 210), dr('4598', 210), cr('2645', 52.5), dr('2614', 52.5),
    ]],
    ['by a customer', [dr('1510', 210), cr('2682', 210)]],
    ['as a prepaid cost', [dr('1790', 210), cr('2682', 210)]],
    ['as an advance', [dr('1480', 210), cr('2682', 210)]],
    ['as a loan', [dr('2393', 210), cr('2682', 210)]],
    ['by the bank and the Swedish input VAT together', [dr('1930', 100), dr('2641', 110), cr('2682', 210)]],
  ])('is named and in no figure: input VAT taken back %s', (_what, lines) => {
    const named = { settled: null, unplaced: ['vat_without_purchase'], deducted: 0, named: ['vat_without_purchase'] }
    expect(readAs([typed(lines)])).toEqual(named)
    expect(readAs([typed(mirrored(lines), { reverses_id: 'earlier' })])).toEqual(named)
    const { report } = reportOf(books([typed(lines)]))
    expect(report).toMatchObject({ unplaced: [{ output_vat_sek: 0, input_vat_sek: -210 }], nil_return: false })
  })
})

describe('VAT that settles a filing period', () => {
  it.each<[string, CompanyLine[], Held]>([
    ['a refund claimed on the tax authority’s account as a supplier', [dr('2440', 210), cr('2682', 210)], { 2682: 210 }],
    ['a refund claimed on a customer account', [dr('1510', 210), cr('2682', 210)], { 2682: 210 }],
    ['a refund claimed as a prepaid cost', [dr('1790', 210), cr('2682', 210)], { 2682: 210 }],
    ['a refund in whole euro', [dr('2440', 2_110), cr('2682', 2_110)], { 2682: 2_106.3 }],
    ['a refund at the rate of its own day', [dr('2440', 21_600), cr('2682', 21_600)], { 2682: 21_000 }],
    ['a refund claimed as an advance', [dr('1480', 210), cr('2682', 210)], { 2682: 210 }],
    ['input VAT below zero, paid', [dr('2682', 210), cr('1930', 210)], { 2682: -210 }],
    ['input VAT below zero, billed by the tax authority', [dr('2682', 210), cr('2440', 210)], { 2682: -210 }],
    ['output VAT below zero, paid back', [dr('1930', 210), cr('2680', 210)], { 2680: -210 }],
    ['output VAT below zero and input VAT', [dr('1650', 315), cr('2680', 210), cr('2682', 105)], { 2680: -210, 2682: 105 }],
    ['output VAT, and a purchase from the EU sent back', [
      dr('2680', 210), cr('2681', 210), dr('2682', 210), cr('1650', 210),
    ], { 2680: 210, 2681: -210, 2682: -210 }],
  ])('%s', (_what, lines, held) => {
    expect(readAs([typed(lines)], { held })).toMatchObject({ settled: expect.any(Array), unplaced: [], deducted: 0, named: [] })
  })

  it('and not by another amount: half of it, or what came after', () => {
    const credited = typed([dr('2440', 100), cr('2682', 100)])
    expect(readAs([credited], { held: { 2682: 210 } })).toMatchObject({ settled: null, named: ['vat_without_purchase'] })
    expect(readAs([entry('bought', '2026-07-05', [dr('4010', 1_000), dr('2682', 100), cr('1930', 1_100)]), credited]))
      .toMatchObject({ settled: null, deducted: 100, named: ['vat_without_purchase'] })
    // Nothing was held, and nothing is what a few kronor come close to.
    expect(readAs([typed([dr('2440', 20), cr('2682', 20)])], { held: { 2682: 0 } })).toMatchObject({ settled: null, named: ['vat_without_purchase'] })
  })

  it('and only when every account that gains VAT was that much below zero', () => {
    const lines = [dr('2680', 300), cr('2681', 210), dr('2682', 120), cr('1650', 210)]
    // No trade takes VAT off one account and puts it on another, so all of it is named.
    expect(readAs([typed(lines)], { held: { 2680: 300, 2681: -210, 2682: 0 } })).toEqual({ settled: null, unplaced: ['vat_without_purchase'], deducted: 0, named: ['vat_without_purchase'] })
    expect(readAs([typed(lines)], { held: { 2680: 300, 2681: -210, 2682: -120 } })).toMatchObject({ settled: [-90, 120], deducted: 0 })
  })

  it('and what is claimed with it may be any part of what was due', () => {
    const claimed = typed([dr('1930', 710), cr('2680', 210), cr('2682', 500)])
    expect(readAs([claimed], { held: { 2680: -210, 2682: 5_500 } })).toMatchObject({ settled: [210, -500], named: [] })
    // Not of the period that has not ended, and not more than was held.
    const named = { settled: null, unplaced: ['vat_without_purchase'], named: ['vat_without_purchase'] }
    const july = entry('july', '2026-07-05', [dr('4010', 27_500), dr('2682', 5_500), cr('1930', 33_000)])
    expect(readAs([july, claimed], { held: { 2680: -210 } })).toMatchObject({ ...named, deducted: 5_500 })
    expect(readAs([claimed], { held: { 2680: -210, 2682: 300 } })).toMatchObject(named)
  })

  it('and never a purchase, whatever the account held', () => {
    const held = { 2682: -210 }
    // Sent back in June and bought again in August.
    expect(readAs([typed([dr('4010', 1_000), dr('2682', 210), cr('1930', 1_210)])], { held })).toMatchObject({ settled: null, deducted: 210 })
    expect(readAs([typed([dr('2682', 2_100), cr('1930', 2_100)])], { held })).toMatchObject({ settled: null, deducted: 2_100 })
  })

  it('on the last day itself: the day is booked before it is settled, however it is numbered', () => {
    const bought = entry('bought', '2026-09-30', [dr('4010', 1_000), dr('2682', 210), cr('1930', 1_210)], { voucher_number: 9 })
    const claimed = entry('v', '2026-09-30', [dr('2440', 210), cr('2682', 210)])
    expect(readAs([claimed, bought])).toEqual({ settled: [0, -210], unplaced: [], deducted: 210, named: [] })
  })

  it('again, once its first settlement is reversed', () => {
    const reversed = entry('reversed', '2026-08-05', [dr('2682', 210), cr('2683', 210)], { reverses_id: 'july' })
    const claimed = typed([dr('2440', 210), cr('2682', 210)])
    expect(readAs([reversed, claimed])).toMatchObject({ settled: [0, -210], unplaced: [], named: [] })
    // Typed by hand it leaves the same, and is named itself.
    const byHand = { ...reversed, reverses_id: null }
    expect(readAs([byHand, claimed])).toMatchObject({ settled: [0, -210], unplaced: [], named: [] })
    expect(readAs([{ ...byHand, journal_entry_id: 'v' }, { ...claimed, journal_entry_id: 'again' }]).named).toEqual(['settlement_not_due'])
  })

  const bought = (id: string, date: string, vat: number) => entry(id, date, [dr('4010', 5 * vat), dr('2682', vat), cr('1930', 6 * vat)])
  const claimed = (id: string, date: string, value: number) => entry(id, date, [dr('2440', value), cr('2682', value)])
  const paid = (id: string, date: string, value: number) => entry(id, date, [dr('2682', value), cr('1930', value)])
  const cleared = (id: string, date: string, value: number) => entry(id, date, [dr('2683', value), cr('2682', value)])
  const reversal = (of: ReturnType<typeof entry>, id = 'v') => entry(id, '2026-08-01', of.lines.map((line) =>
    ({ account: line.account_number, debit: Number(line.credit_amount), credit: Number(line.debit_amount) })), { reverses_id: of.journal_entry_id })
  const unexplained = { settled: null, named: ['vat_without_purchase'] }

  it('in a year of four returns: at the end of each, and once', () => {
    const filingEnds = ['2026-03-31', '2026-06-30', '2026-09-30', '2026-12-31']
    const winter = bought('winter', '2026-02-05', 210)
    const spring = bought('spring', '2026-04-10', 500)
    expect(readAs([winter, spring, claimed('v', '2026-05-12', 210)], { filingEnds })).toMatchObject({ settled: [0, -210], deducted: 710 })
    // After the second return too, for either period or both.
    for (const value of [210, 500, 710]) expect(readAs([winter, spring, claimed('v', '2026-07-12', value)], { filingEnds })).toMatchObject({ settled: [0, -value], deducted: 710 })
    expect(readAs([winter, spring, claimed('v', '2026-07-12', 400)], { filingEnds })).toMatchObject(unexplained)
    // The same credit in March is no refund yet, and in May it is one only the first time.
    expect(readAs([winter, claimed('v', '2026-03-12', 210)], { filingEnds })).toMatchObject(unexplained)
    expect(readAs([winter, claimed('first', '2026-05-12', 210), claimed('v', '2026-05-13', 210)], { filingEnds })).toMatchObject(unexplained)
  })

  describe('off one account, when a return is paid net', () => {
    // Filed every month: 2 000 to pay on a sale in June and 200 to deduct on the only purchase.
    const filingEnds = ['2026-06-30', '2026-07-31', '2026-08-31']
    const sold = (id: string, date: string, vat: number) => entry(id, date, [dr('1510', 6 * vat), cr('3110', 5 * vat), cr('2680', vat)])
    const sale = sold('sale', '2026-06-03', 2_000)
    const purchase = bought('purchase', '2026-06-05', 200)
    const earlier = [sale, purchase]
    const named = (reason: string) => ({ settled: null, unplaced: [reason], named: [reason] })

    it('is no refund of a period whose output VAT stays: the supplier gave it back', () => {
      for (const from of ['1930', '2440']) {
        const refunded = [dr(from, 200), cr('2682', 200)]
        expect(readAs([typed(refunded)], { earlier, filingEnds })).toMatchObject({ ...named('vat_without_purchase'), deducted: 0 })
        // On the last day of the period itself, too.
        const august = [sold('sale', '2026-08-03', 2_000), bought('purchase', '2026-08-05', 200), entry('v', '2026-08-31', refunded)]
        expect(readAs(august, { filingEnds })).toMatchObject({ ...named('vat_without_purchase'), deducted: 200 })
      }
    })

    it('is no payment of a period whose input VAT stays: a customer got it back', () => {
      const back = typed([dr('2680', 2_000), cr('1930', 2_000)])
      expect(readAs([back], { earlier, filingEnds })).toMatchObject(named('vat_without_sale'))
    })

    it('is one when both are moved, or the other account was settled before', () => {
      expect(readAs([typed([dr('2680', 2_000), cr('2682', 200), cr('1930', 1_800)])], { earlier, filingEnds })).toMatchObject({ settled: [-2_000, -200], named: [] })
      const first = entry('first', '2026-07-12', [dr('2680', 2_000), cr('2683', 2_000)])
      expect(readAs([first, claimed('v', D, 200)], { earlier, filingEnds })).toMatchObject({ settled: [0, -200], named: [] })
    })

    it('is one when the period has nothing on the others, or what cancels there', () => {
      expect(readAs([claimed('v', D, 200)], { earlier: [purchase], filingEnds })).toMatchObject({ settled: [0, -200], named: [] })
      // The VAT owed and deducted on goods from Germany: the 2 000 is all there is to pay.
      const acquired = entry('acquired', '2026-06-08', [dr('4010', 1_000), dr('2682', 210), cr('2681', 210), cr('2440', 1_000)])
      expect(readAs([typed([dr('2680', 2_000), cr('1930', 2_000)])], { earlier: [sale, acquired], filingEnds })).toMatchObject({ settled: [-2_000, 0], named: [] })
    })

    it('is one when it is the net of the period, booked on one of them', () => {
      // 231 000 on a sale and 2 310 on a purchase: 228 690 to pay, which is within 5 % of the 231 000 as well.
      const much = [sold('sale', '2026-06-03', 231_000), bought('purchase', '2026-06-05', 2_310)]
      const from2680 = (value: number) => readAs([typed([dr('2680', value), cr('1930', value)])], { earlier: much, filingEnds })
      expect(from2680(228_690)).toMatchObject({ settled: [-228_690, 0], named: [] })
      expect(from2680(231_000)).toMatchObject(named('vat_without_sale'))
      // As far from the one as from the other, nothing says that it is the net.
      expect(from2680(229_844)).toMatchObject({ settled: [-229_844, 0], named: [] })
      expect(from2680(229_845)).toMatchObject(named('vat_without_sale'))
      expect(from2680(229_846)).toMatchObject(named('vat_without_sale'))
      // VAT taken off that could not be placed: the return is without it, and the account can be cleared with it.
      const beside = (odd: number, value: number) => readAs(
        [typed([dr('2680', value), cr('1930', value)])],
        { earlier: [...much, entry('odd', '2026-06-20', [dr('2680', odd), cr('1930', odd)])], filingEnds },
      )
      expect(beside(9_000, 228_690)).toMatchObject({ settled: [-228_690, 0], named: [] })
      expect(beside(20_000, 211_000)).toMatchObject(named('vat_without_sale'))
      expect(beside(20_000, 208_690)).toMatchObject({ settled: [-208_690, 0], named: [] })
      // And the other way round: more to deduct than to pay.
      const less = [sold('sale', '2026-06-03', 2_310), bought('purchase', '2026-06-05', 231_000)]
      expect(readAs([claimed('v', D, 228_690)], { earlier: less, filingEnds })).toMatchObject({ settled: [0, -228_690], named: [] })
      expect(readAs([claimed('v', D, 231_000)], { earlier: less, filingEnds })).toMatchObject(named('vat_without_purchase'))
    })

    it('and what that net leaves on the account is still of the period: no refund is due of what the other one holds', () => {
      // 228 690 paid off 2680 leaves 2 310 there, as much as 2682 holds. A supplier that gives that back is no tax authority.
      const much = [sold('sale', '2026-06-03', 231_000), bought('purchase', '2026-06-05', 2_310)]
      const net = entry('net', '2026-07-12', [dr('2680', 228_690), cr('1930', 228_690)])
      const extra = { earlier: much, filingEnds }
      expect(readAs([net, claimed('v', D, 2_310)], extra)).toMatchObject(named('vat_without_purchase'))
      expect(readAs([net, typed([dr('2680', 2_310), cr('1930', 2_310)])], extra)).toMatchObject(named('vat_without_sale'))
      // Cleared against each other, both are settled.
      expect(readAs([net, typed([dr('2680', 2_310), cr('2682', 2_310)])], extra)).toMatchObject({ settled: [-2_310, -2_310], named: [] })
      // The same with more to deduct than to pay, and after the net was booked, reversed and booked again.
      const less = { earlier: [sold('sale', '2026-06-03', 2_310), bought('purchase', '2026-06-05', 231_000)], filingEnds }
      const back = claimed('back', '2026-07-12', 228_690)
      expect(readAs([back, typed([dr('2680', 2_310), cr('1930', 2_310)])], less)).toMatchObject(named('vat_without_sale'))
      const twice = [back, reversal(back, 'reversed'), claimed('again', '2026-07-14', 228_690)]
      expect(readAs([...twice, typed([dr('2680', 2_310), cr('1930', 2_310)])], less)).toMatchObject(named('vat_without_sale'))
      // Reversed, all of the period is due as it was: the whole of it is no payment, and the net is.
      expect(readAs([net, reversal(net, 'reversed'), typed([dr('2680', 228_690), cr('1930', 228_690)])], extra)).toMatchObject({ settled: [-228_690, 0], named: [] })
      expect(readAs([net, reversal(net, 'reversed'), typed([dr('2680', 231_000), cr('1930', 231_000)])], extra)).toMatchObject(named('vat_without_sale'))
      // Nor is what the net left then still there, once the input VAT is cleared by itself.
      const input = entry('input', '2026-08-03', [dr('2683', 2_310), cr('2682', 2_310)])
      expect(readAs([net, reversal(net, 'reversed'), input, typed([dr('2680', 2_310), cr('1930', 2_310)])], extra)).toMatchObject(named('vat_without_sale'))
      // Once what it left is cleared too, there is nothing more of June: not either when the net is reversed and booked again.
      const offset = entry('offset', '2026-07-14', [dr('2680', 2_310), cr('2682', 2_310)])
      const again = { ...net, journal_entry_id: 'again', entry_date: '2026-08-04' }
      for (const booked of [[net, offset], [net, offset, reversal(net, 'reversed'), again]]) {
        expect(readAs([...booked, typed([dr('2680', 2_310), cr('1930', 2_310)])], extra)).toMatchObject(named('vat_without_sale'))
      }
    })

    it('and so for each month when it is the net of several, and for no other month', () => {
      const june = [sold('sale', '2026-06-03', 100_000), bought('purchase', '2026-06-05', 1_000)]
      const july = [sold('july', '2026-07-03', 131_000), bought('july purchase', '2026-07-05', 1_310)]
      const extra = { earlier: june, filingEnds }
      const net = (value: number) => entry('net', '2026-08-02', [dr('2680', value), cr('1930', value)])
      for (const value of [1_000, 1_310]) expect(readAs([...july, net(228_690), claimed('v', D, value)], extra)).toMatchObject(named('vat_without_purchase'))
      expect(readAs([...july, net(228_690), typed([dr('2680', 100_000), cr('1930', 100_000)])], extra)).toMatchObject(named('vat_without_sale'))
      // The net of June alone: that leaves June's, and July is due as it was.
      expect(readAs([...july, net(99_000), claimed('v', D, 1_000)], extra)).toMatchObject(named('vat_without_purchase'))
      expect(readAs([...july, net(99_000), typed([dr('2680', 129_690), cr('1930', 129_690)])], extra)).toMatchObject({ settled: [-129_690, 0], named: [] })
      // July without a purchase has nothing left: the 500 that this one paid short is not due as July ended, once August has VAT.
      const short = [july[0]!, net(229_500), entry('offset', '2026-08-03', [dr('2680', 1_000), cr('2682', 1_000)]), sold('august', '2026-08-05', 7_000)]
      const back = entry('v', '2026-09-10', [dr('2680', 500), cr('1930', 500)])
      expect(readAs([...short, back], { ...extra, filingEnds: [...filingEnds, '2026-09-30'] })).toMatchObject({ unplaced: ['vat_without_sale'] })
    })

    it('and what any other payment leaves is a difference: once more VAT is added, nothing is due of it', () => {
      // At another day's rate 228 690 pays 231 000: the period has nothing on the others, or they are paid with it.
      const july = sold('july', '2026-07-20', 900)
      const back = typed([dr('2680', 2_310), cr('1930', 2_310)])
      const alone = entry('payment', '2026-07-12', [dr('2680', 228_690), cr('1930', 228_690)])
      expect(readAs([alone, july, back], { earlier: [sold('sale', '2026-06-03', 231_000)], filingEnds })).toMatchObject({ unplaced: ['vat_without_sale'] })
      const both = entry('payment', '2026-07-12', [dr('2680', 228_690), cr('2682', 100_000), cr('1930', 128_690)])
      expect(readAs([both, july, back], { earlier: [sold('sale', '2026-06-03', 231_000), bought('purchase', '2026-06-05', 100_000)], filingEnds })).toMatchObject({ unplaced: ['vat_without_sale'] })
    })

    it('and what a payment of both leaves is a difference, however close to what the other one held', () => {
      // At a lower rate 2 310 is left of the 231 000. The 1 000 that a customer gets back was no part of the return.
      const lines = [dr('2680', 228_690), cr('2682', 990.01), cr('1930', 227_699.99)]
      const extra = { earlier: [sold('sale', '2026-06-03', 231_000), bought('purchase', '2026-06-05', 1_000)], filingEnds }
      for (const order of [lines, lines.toReversed()]) {
        expect(readAs([entry('payment', '2026-07-12', order), typed([dr('2680', 1_000), cr('1930', 1_000)])], extra)).toMatchObject(named('vat_without_sale'))
      }
    })

    it('and one that clears all that was held leaves nothing, whatever was paid too much before it', () => {
      // May was paid with 3 000 too much, which June's payment takes along: that is no net of June.
      const extra = {
        earlier: [
          sold('may', '2026-05-04', 115_500), entry('first', '2026-06-12', [dr('2680', 118_500), cr('1930', 118_500)]),
          sold('june', '2026-06-15', 207_900), bought('purchase', '2026-06-16', 2_500),
        ],
        filingEnds: ['2026-05-31', ...filingEnds],
      }
      const output = entry('output', '2026-07-12', [dr('2680', 204_900), cr('2683', 204_900)])
      const input = entry('input', '2026-07-13', [dr('2683', 2_500), cr('2682', 2_500)])
      expect(readAs([output, input, typed([dr('2680', 2_500), cr('1930', 2_500)])], extra)).toMatchObject(named('vat_without_sale'))
    })

    it('and of what was held before the periods read here, what is left is a difference', () => {
      // Nothing says that the 1 000 on the other account is of the same period.
      const net = entry('net', '2026-07-12', [dr('2680', 230_000), cr('1930', 230_000)])
      const extra = { held: { 2680: 231_000, 2682: 1_000 }, filingEnds }
      expect(readAs([net, sold('july', '2026-07-20', 900), typed([dr('2680', 1_000), cr('1930', 1_000)])], extra)).toMatchObject({ unplaced: ['vat_without_sale'] })
    })

    it('is no refund of a period whose settlement was reversed: that puts it back where it was', () => {
      // The input VAT is cleared by itself on the settlement account, and that is taken back.
      const first = entry('first', '2026-07-12', [dr('2683', 200), cr('2682', 200)])
      expect(readAs([first, reversal(first, 'reversed'), claimed('v', D, 200)], { earlier, filingEnds })).toMatchObject(named('vat_without_purchase'))
      expect(readAs([first, reversal(first, 'reversed'), claimed('v', D, 200)], { earlier: [purchase], filingEnds })).toMatchObject({ settled: [0, -200], named: [] })
      // Cleared in one verifikat, each account has its own part back: both are due, and neither alone.
      const paidNet = entry('first', '2026-07-12', [dr('2680', 2_000), cr('2682', 200), cr('2683', 1_800)])
      const anew = (lines: CompanyLine[]) => readAs([paidNet, reversal(paidNet, 'reversed'), typed(lines)], { earlier, filingEnds })
      expect(anew([dr('2680', 2_000), cr('2682', 200), cr('1930', 1_800)])).toMatchObject({ settled: [-2_000, -200], named: [] })
      expect(anew([dr('2440', 200), cr('2682', 200)])).toMatchObject(named('vat_without_purchase'))
      expect(anew([dr('2680', 2_000), cr('1930', 2_000)])).toMatchObject(named('vat_without_sale'))
      // Two months cleared at once: each is a month of its own again.
      const july = [sold('july sale', '2026-07-03', 900), bought('july', '2026-07-05', 300)]
      const both = entry('first', '2026-08-02', [dr('2683', 500), cr('2682', 500)])
      for (const value of [200, 300]) {
        expect(readAs([...july, both, reversal(both, 'reversed'), claimed('v', D, value)], { earlier, filingEnds })).toMatchObject(named('vat_without_purchase'))
        expect(readAs([july[1]!, both, reversal(both, 'reversed'), claimed('v', D, value)], { earlier: [purchase], filingEnds })).toMatchObject({ settled: [0, -value], named: [] })
      }
      // So is a month that was cleared before it was over, whether or not it is when that is reversed.
      const early = entry('first', '2026-07-20', [dr('2683', 300), cr('2682', 300)])
      for (const day of ['2026-07-25', '2026-08-02']) {
        const reversed = { ...reversal(early, 'reversed'), entry_date: day }
        expect(readAs([...july, early, reversed, claimed('v', D, 300)], { filingEnds })).toMatchObject(named('vat_without_purchase'))
        expect(readAs([july[1]!, early, reversed, claimed('v', D, 300)], { filingEnds })).toMatchObject({ settled: [0, -300], named: [] })
      }
    })

    it('and what an older payment left is no more due after a reversal than before it', () => {
      // April was paid 900 short. May was paid in June, when nothing was sold, and that payment is reversed and booked again.
      const pays = (id: string, date: string, value: number) => entry(id, date, [dr('2680', value), cr('1930', value)])
      const payment = pays('payment', '2026-06-12', 5_000)
      const extra = {
        earlier: [sold('april', '2026-04-03', 20_000), pays('short', '2026-05-12', 19_100), sold('may', '2026-05-04', 5_000), payment],
        filingEnds: ['2026-04-30', '2026-05-31', ...filingEnds],
      }
      const july = sold('july', '2026-07-03', 7_000)
      const back = typed([dr('2680', 900), cr('1930', 900)])
      for (const booked of [[july], [july, reversal(payment, 'reversed'), pays('again', '2026-08-02', 5_000)]]) {
        expect(readAs([...booked, back], extra)).toMatchObject({ settled: null, unplaced: ['vat_without_sale'] })
      }
    })

    it('is one of what is there again after the reversal, and of nothing else', () => {
      const extra = { earlier: [purchase], filingEnds: ['2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30'] }
      const settles = (value: number) => ({ settled: [0, -value], named: [] })
      const july = bought('july', '2026-07-05', 300)
      const clearing = (id: string, date: string, value: number) => entry(id, date, [dr('2683', value), cr('2682', value)])
      const on = (date: string, booked: ReturnType<typeof entry>) => ({ ...booked, entry_date: date })
      // What came after the settlement is still due when June is.
      const june = clearing('first', '2026-07-12', 200)
      for (const value of [200, 300, 500]) expect(readAs([july, june, reversal(june, 'reversed'), claimed('v', D, value)], extra)).toMatchObject(settles(value))
      // Older VAT is before both again.
      const oldest = clearing('first', '2026-07-12', 900)
      expect(readAs([july, oldest, reversal(oldest, 'reversed'), claimed('v', D, 1_100)], { ...extra, held: { 2682: 900 } })).toMatchObject(settles(1_100))
      // July is after June and before August again, whichever was settled.
      const late = clearing('first', '2026-08-02', 300)
      const august = bought('august', '2026-08-20', 400)
      expect(readAs([july, late, on('2026-08-04', reversal(late, 'reversed')), august, claimed('v', '2026-09-10', 700)], extra)).toMatchObject(settles(700))
      // Reversed within the month, what is bought after that is added to it.
      const early = clearing('first', '2026-07-20', 300)
      const more = [july, early, on('2026-07-22', reversal(early, 'reversed')), bought('more', '2026-07-27', 100)]
      expect(readAs([...more, claimed('v', D, 400)], extra)).toMatchObject(settles(400))
      expect(readAs([...more, claimed('v', D, 300)], extra)).toMatchObject(unexplained)
      // What was set aside in the month is a part of it again, as it was.
      const odd = entry('odd', '2026-07-10', [dr('1930', 60), cr('2682', 60)])
      const less = clearing('first', '2026-07-20', 240)
      expect(readAs([july, odd, less, on('2026-07-22', reversal(less, 'reversed')), claimed('v', D, 240)], extra)).toMatchObject({ settled: [0, -240] })
    })

    it('is none of a period that another verifikat has settled since', () => {
      const first = claimed('first', '2026-07-12', 200)
      const on = (date: string, booked: ReturnType<typeof entry>) => ({ ...booked, entry_date: date })
      const back = on('2026-07-13', reversal(first, 'back'))
      const anew = on('2026-07-15', reversal(back, 'anew'))
      const other = claimed('other', '2026-07-14', 200)
      const extra = { earlier: [purchase], filingEnds }
      // The first one booked anew takes what the other one has taken.
      expect(readAs([first, back, other, { ...anew, journal_entry_id: 'v' }], extra)).toMatchObject({ settled: [0, -200], named: ['settlement_not_due'] })
      const undone = [first, back, other, anew, on('2026-07-16', reversal(anew, 'undone'))]
      expect(readAs([...undone, claimed('v', D, 200)], extra)).toMatchObject(unexplained)
    })

    it('is no refund of what the period had left, with VAT that could not be placed in it or without', () => {
      const odd = entry('odd', '2026-06-20', [dr('1930', 80), cr('2682', 80)])
      for (const value of [200, 120]) {
        expect(readAs([claimed('v', D, value)], { earlier: [...earlier, odd], filingEnds })).toMatchObject(named('vat_without_purchase'))
        expect(readAs([claimed('v', D, value)], { earlier: [purchase, odd], filingEnds })).toMatchObject({ settled: [0, -value], named: [] })
      }
    })

    it('is one when it puts back what an account was below zero, which would count as VAT of the period without a word', () => {
      const returned = entry('returned', '2026-06-05', [dr('2440', 1_200), cr('4010', 1_000), cr('2682', 200)])
      expect(readAs([paid('v', D, 200)], { earlier: [sale, returned], filingEnds })).toMatchObject({ settled: [0, 200], deducted: 0 })
    })

    it('is one of the months it fits when only another of them leaves something', () => {
      const may = bought('may', '2026-05-05', 200)
      expect(readAs([claimed('v', D, 200)], { earlier: [may, ...earlier], filingEnds: ['2026-05-31', ...filingEnds] })).toMatchObject({ settled: [0, -200], named: [] })
    })

    it('is one of what was held, when nothing says of which period that was', () => {
      expect(readAs([claimed('v', D, 200)], { held: { 2680: 2_000, 2682: 200 }, filingEnds })).toMatchObject({ settled: [0, -200], named: [] })
    })
  })

  describe('that ended before the report begins', () => {
    const filingEnds = ['2026-06-30', '2026-09-30']
    const spring = bought('spring', '2026-05-04', 500)

    it('is what it added, what was held before it, or both', () => {
      const extra = { held: { 2682: 5_000 }, earlier: [spring], filingEnds }
      for (const value of [500, 5_000, 5_500]) expect(readAs([claimed('v', D, value)], extra)).toMatchObject({ settled: [0, -value], named: [] })
      expect(readAs([claimed('v', D, 2_000)], extra)).toMatchObject(unexplained)
      // Whatever was bought since.
      expect(readAs([bought('july', '2026-07-05', 300), claimed('v', D, 500)], extra)).toMatchObject({ settled: [0, -500], deducted: 300 })
    })

    it('is settled a period at a time, each once', () => {
      const late = (...values: number[]) => readAs(
        values.map((value, i) => claimed(i === values.length - 1 ? 'v' : `first-${i}`, `2026-08-1${i}`, value)),
        { held: { 2682: 210 }, earlier: [spring], filingEnds },
      )
      for (const values of [[210, 500], [500, 210]]) expect(late(...values)).toMatchObject({ settled: [0, -values[1]!], named: [] })
      for (const values of [[210, 210], [500, 500], [710, 500], [210, 500, 500]]) expect(late(...values)).toMatchObject(unexplained)
    })

    it('is paid a period at a time when each was below zero, and what is paid after that is VAT', () => {
      const returned = entry('returned', '2026-05-04', [dr('2440', 3_000), cr('4010', 2_500), cr('2682', 500)])
      const extra = { held: { 2682: -210 }, earlier: [returned], filingEnds }
      expect(readAs([paid('first', '2026-08-01', 210), paid('v', D, 500)], extra)).toMatchObject({ settled: [0, 500], deducted: 0 })
      expect(readAs([paid('first', '2026-08-01', 500), paid('v', D, 500)], extra)).toMatchObject({ settled: null, deducted: 500, named: [] })
    })

    it('is below zero when a supplier credited nothing but the VAT, before or after the refund of it was claimed', () => {
      const credited = entry('credited', '2026-05-20', [dr('2440', 1_000), cr('2682', 1_000)])
      const note = { purchase: 'local_vat', is_credit_note: true, currency: 'SEK', exchange_rate: null, total: 1_000, rows: [] } as const
      const purchases = { credited: note, storno: note }
      for (const day of ['2026-05-06', '2026-06-06']) {
        const extra = { held: { 2682: 1_000 }, earlier: [credited, claimed('refund', day, 1_000)], purchases, filingEnds }
        expect(readAs([paid('v', D, 1_000)], extra)).toEqual({ settled: [0, 1_000], unplaced: [], deducted: 0, named: [] })
      }
      // Beside what was bought, and older VAT on the account.
      const more = entry('credited', '2026-05-20', [dr('2440', 1_500), cr('2682', 1_500)])
      expect(readAs([paid('v', D, 1_000)], { held: { 2682: 5_000 }, earlier: [spring, more], purchases, filingEnds })).toMatchObject({ settled: [0, 1_000], deducted: 0, named: [] })
      // Taken back by its storno it left nothing: not below zero, and what was bought is owed as it was.
      const reversed = entry('storno', '2026-05-25', [dr('2682', 1_000), cr('2440', 1_000)], { source_type: 'storno', reverses_id: 'credited' })
      const nothing = { held: { 2682: 210 }, earlier: [spring, credited, reversed], purchases, filingEnds }
      expect(readAs([paid('v', D, 1_000)], nothing)).toMatchObject({ settled: null, deducted: 1_000, named: [] })
      expect(readAs([claimed('v', D, 500)], nothing)).toMatchObject({ settled: [0, -500], named: [] })
      // Typed by hand nothing says what it is, and what brings it up again is no more VAT than it was.
      expect(readAs([paid('v', D, 1_000)], { earlier: [credited], filingEnds })).toEqual({ settled: [0, 1_000], unplaced: [], deducted: 0, named: [] })
    })

    it('is not below zero by the rättelse of a claim, which has no invoice behind it', () => {
      // The refund of the 1 000, first claimed on the wrong account: the same lines as such a credit note.
      const claim = { ...claimed('claim', '2026-06-06', 1_000), source_type: 'correction' }
      expect(readAs([paid('v', D, 1_000)], { held: { 2682: 1_000 }, earlier: [claim], filingEnds })).toMatchObject({ settled: null, deducted: 1_000, named: [] })
    })

    it('can be paid in part, and what is left later', () => {
      const refunded = (id: string, date: string, value: number) => entry(id, date, [dr('1930', value), cr('2682', value)])
      const extra = { held: { 2682: 1_000 }, filingEnds }
      // The bank does not say that it is a part of the refund. The settlement account does.
      expect(readAs([refunded('v', '2026-07-10', 600)], extra)).toMatchObject(unexplained)
      expect(readAs([cleared('v', '2026-07-10', 600)], extra)).toMatchObject({ settled: [0, -600], named: [] })
      expect(readAs([refunded('part', '2026-07-10', 600), claimed('v', D, 400)], extra)).toMatchObject({ settled: [0, -400], named: [] })
      expect(readAs([refunded('part', '2026-07-10', 900), claimed('v', D, 100)], extra)).toMatchObject({ settled: [0, -100], named: [] })
      expect(readAs([refunded('part', '2026-07-10', 600), claimed('v', D, 500)], extra)).toMatchObject(unexplained)
      // 40 was left by the first, and is after another period was settled too.
      const first = refunded('part', '2026-07-10', 960)
      expect(readAs([first, claimed('v', D, 40)], extra)).toMatchObject({ settled: [0, -40], named: [] })
      expect(readAs([first, refunded('second', '2026-07-11', 500), claimed('v', D, 40)], { ...extra, earlier: [spring] })).toMatchObject({ settled: [0, -40], named: [] })
      expect(readAs([first, claimed('v', D, 100)], extra)).toMatchObject(unexplained)
      // Beside 300 that nobody knows what it was for, it is still 40, and 540 with the 500 of the spring.
      const unknown = refunded('unknown', '2026-07-20', 300)
      expect(readAs([first, unknown, claimed('v', D, 540)], { ...extra, earlier: [spring] })).toMatchObject({ settled: [0, -540], named: [] })
    })

    it('and is not owed in full again once it was', () => {
      const part = entry('part', '2026-07-10', [dr('2682', 600), cr('2683', 600)])
      const below = { held: { 2682: -1_000 }, filingEnds }
      expect(readAs([part, paid('v', D, 400)], below)).toMatchObject({ settled: [0, 400], deducted: 0, named: [] })
      expect(readAs([part, paid('v', D, 1_000)], below)).toMatchObject({ settled: null, deducted: 1_000, named: [] })
      // The part was of one of the periods that are left: the 500, and not of the 210.
      const two = { held: { 2682: 210 }, earlier: [spring], filingEnds }
      const refunded = cleared('part', '2026-07-10', 300)
      expect(readAs([refunded, claimed('v', D, 210)], two)).toMatchObject({ settled: [0, -210], named: [] })
      expect(readAs([refunded, claimed('v', D, 500)], two)).toMatchObject(unexplained)
      // All that is owed is less by it, and so is what is left once the other period is settled.
      expect(readAs([refunded, claimed('v', D, 410)], two)).toMatchObject({ settled: [0, -410], named: [] })
      expect(readAs([refunded, claimed('winter', '2026-08-01', 210), claimed('v', D, 200)], two)).toMatchObject({ settled: [0, -200], named: [] })
      // Nor of a period that is owed the other way: 5 000 to claim holds none of what was paid on the 1 000.
      const returned = entry('returned', '2026-05-04', [dr('2440', 6_000), cr('4010', 5_000), cr('2682', 1_000)])
      expect(readAs([part, paid('v', D, 1_000)], { held: { 2682: 5_000 }, earlier: [returned], filingEnds })).toMatchObject({ settled: null, deducted: 1_000, named: [] })
      // And too much claimed says nothing of what is to be paid.
      expect(readAs([cleared('claim', '2026-07-10', 300), paid('v', D, 500)], { held: { 2682: -500 }, filingEnds })).toMatchObject({ settled: [0, 500], deducted: 0, named: [] })
      // Nothing is left of it when all was settled: July's is owed in full.
      const july = bought('july', '2026-07-20', 300)
      expect(readAs([refunded, claimed('rest', '2026-07-12', 200), july, claimed('v', '2026-10-10', 300)], { earlier: [spring], filingEnds })).toMatchObject({ settled: [0, -300], named: [] })
    })

    it('is the one closest to the claim, so that the next one finds its own', () => {
      const extra = { held: { 2682: 5_000 }, earlier: [bought('april', '2026-04-04', 1_000), bought('may', '2026-05-04', 1_052)], filingEnds: ['2026-04-30', '2026-05-31', '2026-06-30'] }
      expect(readAs([claimed('first', '2026-07-10', 1_052), claimed('v', D, 1_000)], extra)).toMatchObject({ settled: [0, -1_000], named: [] })
    })

    it('is not what two periods differ by, when the first was settled in the second', () => {
      const extra = { held: { 2682: 1_500 }, earlier: [cleared('april', '2026-04-30', 1_500), spring], filingEnds }
      expect(readAs([paid('v', D, 1_000)], extra)).toMatchObject({ settled: null, deducted: 1_000, named: [] })
      expect(readAs([claimed('v', D, 1_500)], extra)).toMatchObject(unexplained)
    })

    describe('by month in a country of quarters', () => {
      const months = ['2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31']
      const quarter = [bought('april', '2026-04-04', 100), spring, bought('june', '2026-06-04', 1_000)]

      it('is a month, or some in a row', () => {
        const earlier = [...quarter, bought('july', '2026-07-04', 3_000)]
        for (const value of [100, 3_000, 1_500, 1_600, 4_600]) expect(readAs([claimed('v', D, value)], { earlier, filingEnds: months })).toMatchObject({ settled: [0, -value], named: [] })
        // April and June.
        expect(readAs([claimed('v', D, 1_100)], { earlier, filingEnds: months })).toMatchObject(unexplained)
        // By quarter, July is not over yet.
        expect(readAs([claimed('v', D, 3_000)], { earlier, filingEnds })).toMatchObject(unexplained)
      })

      it('is still that when the quarter before was settled in it, whatever the account held', () => {
        const extra = { held: { 2682: 5_210 }, earlier: [...quarter, cleared('winter', '2026-05-12', 210)], filingEnds: months }
        expect(readAs([claimed('v', D, 1_600)], extra)).toMatchObject({ settled: [0, -1_600], named: [] })
      })
    })

    it('is what was bought and sold in it, without a claim nobody could place', () => {
      // 210 of the 5 210 was the quarter before, and nothing says so.
      const extra = { held: { 2682: 5_210 }, earlier: [spring, claimed('winter', '2026-05-12', 210)], filingEnds }
      expect(readAs([claimed('v', D, 500)], extra)).toMatchObject({ settled: [0, -500], named: [] })
      // Or less that claim, as the ledger has it.
      expect(readAs([claimed('v', D, 290)], extra)).toMatchObject({ settled: [0, -290], named: [] })
      // All that was held counts it.
      expect(readAs([claimed('v', D, 5_500)], extra)).toMatchObject({ settled: [0, -5_500], named: [] })
      // What that claim took is off all that is left once the spring is settled: 1 210 less 210.
      expect(readAs([claimed('first', '2026-08-01', 500), claimed('v', D, 1_000)], { ...extra, held: { 2682: 1_210 } })).toMatchObject({ settled: [0, -1_000], named: [] })
      // And VAT as large as that claim is no payment for it.
      expect(readAs([paid('v', D, 210)], extra)).toMatchObject({ settled: null, deducted: 210, named: [] })
    })

    it('was settled by a verifikat that is reversed now, and is due again', () => {
      const claim = claimed('claim', '2026-06-10', 210)
      const extra = { held: { 2682: 210 }, earlier: [claim], filingEnds }
      expect(readAs([reversal(claim)], extra)).toEqual({ settled: [0, 210], unplaced: [], deducted: 0, named: [] })
      expect(readAs([reversal(claim, 'reversal'), claimed('v', D, 210)], extra)).toMatchObject({ settled: [0, -210], named: [] })
      // Both before the report begins: what the storno put back is no VAT of the spring.
      const both = { held: { 2682: 210 }, earlier: [spring, claim, reversal(claim, 'reversal')].map((each) => (each.journal_entry_id === 'reversal' ? { ...each, entry_date: '2026-06-12' } : each)), filingEnds }
      for (const value of [210, 500]) expect(readAs([claimed('v', D, value)], both)).toMatchObject({ settled: [0, -value], named: [] })
      // By itself, with older VAT on the account.
      const july = claimed('july', '2026-07-20', 500)
      expect(readAs([july, reversal(july, 'reversal'), claimed('v', D, 500)], { held: { 2682: 5_000 }, earlier: [spring], filingEnds })).toMatchObject({ settled: [0, -500], named: [] })
      // A payment for a period below zero, too: by itself its storno would be input VAT taken back.
      const payment = paid('payment', '2026-06-10', 210)
      expect(readAs([reversal(payment)], { held: { 2682: -210 }, earlier: [payment], filingEnds })).toEqual({ settled: [0, -210], unplaced: [], deducted: 0, named: [] })
    })

    it('was settled by one that its own report knew, among older VAT: that is due again too', () => {
      // 210 of what was held, and 210 that a supplier's credit had left below zero in it: neither is all of it.
      const extra = { filingEnds, settledThen: { claim: true, payment: true } }
      const claim = claimed('claim', '2026-06-10', 210)
      const payment = paid('payment', '2026-06-10', 210)
      const again = { settled: [0, -210], named: [] }
      expect(readAs([reversal(claim, 'reversed'), claimed('v', D, 210)], { ...extra, held: { 2682: 900 }, earlier: [claim] })).toMatchObject(again)
      expect(readAs([reversal(payment, 'reversed'), paid('v', D, 210)], { ...extra, held: { 2682: 690 }, earlier: [payment] })).toMatchObject({ settled: [0, 210], deducted: 0, named: [] })
      // Once: the next one finds what is left, and nothing says what that was of.
      const thrice = [reversal(claim, 'reversed'), claimed('second', '2026-08-02', 210), claimed('v', D, 210)]
      expect(readAs(thrice, { ...extra, held: { 2682: 900 }, earlier: [claim] })).toMatchObject(unexplained)
      // The rest of what was held is still due, and so is the period that ended the day it was booked.
      const older = { ...extra, held: { 2682: 900 } }
      const last = claimed('claim', '2026-06-30', 210)
      expect(readAs([claimed('v', D, 690)], { ...older, earlier: [claim] })).toMatchObject({ settled: [0, -690], named: [] })
      for (const value of [500, 690]) expect(readAs([claimed('v', D, value)], { ...older, earlier: [spring, last] })).toMatchObject({ settled: [0, -value], named: [] })
    })

    it('was settled in part by one that is reversed now, and owes what it did before that', () => {
      const part = (value: number) => {
        const booked = cleared('part', '2026-07-12', value)
        return [booked, { ...reversal(booked, 'reversed'), entry_date: '2026-07-14' }]
      }
      // 400 was no part of the spring's 500: all of that is due.
      expect(readAs([...part(400), claimed('v', D, 500)], { held: { 2682: 300 }, earlier: [spring], filingEnds })).toMatchObject({ settled: [0, -500], named: [] })
      // Nothing is owed of the part itself: VAT that a supplier gave back and charges once more is a purchase's.
      const charged = [paid('charged', '2026-07-15', 100), claimed('back', '2026-07-20', 100), paid('v', D, 100)]
      expect(readAs([...part(210), ...charged], { held: { 2682: 900 }, filingEnds })).toEqual({ settled: null, unplaced: [], deducted: 200, named: [] })
    })
  })

  it('and once in a period, when it was reversed and booked again the same day', () => {
    const lines = [dr('2440', 210), cr('2682', 210)]
    const booked = [entry('wrong', D, lines, { voucher_number: 1 }), entry('storno', D, mirrored(lines), { voucher_number: 2, reverses_id: 'wrong' }), entry('v', D, lines, { voucher_number: 3 })]
    expect(readAs(booked, { held: { 2682: 210 } })).toEqual({ settled: [0, -210], unplaced: [], deducted: 0, named: [] })
  })

  it('without what was settled before the period was over', () => {
    const filingEnds = ['2026-07-31', '2026-09-30']
    const july = [bought('july', '2026-07-05', 1_000), cleared('early', '2026-07-20', 1_000), bought('rest', '2026-07-25', 300)]
    expect(readAs([...july, claimed('v', D, 300)], { filingEnds })).toMatchObject({ settled: [0, -300], named: [] })
    expect(readAs([...july, claimed('v', D, 1_300)], { filingEnds })).toMatchObject(unexplained)
    // As much VAT as was cleared is a purchase, and nothing is left to bring up.
    const month = [bought('july', '2026-07-05', 1_000), cleared('early', '2026-08-01', 1_000)]
    expect(readAs([...month, paid('v', D, 1_000)], { filingEnds: ['2026-09-30'] })).toMatchObject({ settled: null, deducted: 2_000, named: [] })
    expect(readAs([...month, typed([dr('2682', 500), cr('2683', 500)])], { filingEnds: ['2026-09-30'] })).toMatchObject({ settled: [0, 500], named: ['settlement_not_due'] })
    // The same for a part of the month, which leaves the rest of it to clear.
    const part = [bought('july', '2026-07-05', 1_000), cleared('part', '2026-07-20', 600)]
    expect(readAs([...part, typed([dr('2682', 500), cr('2683', 500)])], { filingEnds: ['2026-09-30'] })).toMatchObject({ settled: [0, 500], named: ['settlement_not_due'] })
  })

  it('with what was charged on its last day', () => {
    const extra = { held: { 2682: 5_000 }, filingEnds: ['2026-07-31', '2026-09-30'] }
    const july = [bought('july', '2026-07-05', 210), paid('customs', '2026-07-31', 500)]
    expect(readAs([...july, claimed('v', D, 710)], extra)).toMatchObject({ settled: [0, -710], deducted: 710, named: [] })
    // Settled on that day itself.
    expect(readAs([...july, claimed('v', '2026-07-31', 710)], extra)).toMatchObject({ settled: [0, -710], deducted: 710, named: [] })
  })

  it('to the öre at the limit of the rounding', () => {
    // 25.00 apart, which is 25.000000000000004 to the computer.
    expect(readAs([claimed('v', D, 32.2)], { held: { 2682: 7.2 } })).toMatchObject({ settled: [0, -32.2] })
    expect(readAs([claimed('v', D, 32.21)], { held: { 2682: 7.2 } })).toMatchObject(unexplained)
  })
})

describe('a settlement that adds VAT', () => {
  const adds = ['settlement_not_due']
  const onSettlement = (id: string, date: string, debit: string, credit: string, value: number, extra: Partial<RegistrationEntry> = {}) =>
    entry(id, date, [dr(debit, value), cr(credit, value)], extra)
  const customs = onSettlement('v', '2026-08-20', '2682', '2683', 500)
  const creditNote = (date: string, extra: Partial<RegistrationEntry> = {}) =>
    entry('credited', date, [dr('3110', 1_000), dr('2680', 210), cr('1510', 1_210)], extra)
  const sold = (date: string) => entry('sold', date, [dr('1510', 1_210), cr('3110', 1_000), cr('2680', 210)])
  const cleared = (id = 'v', date = '2026-08-31', value = 210) => onSettlement(id, date, '2683', '2680', value)

  it('is named, and the period is no nil return', () => {
    expect(readAs([customs]).named).toEqual(adds)
    expect(reportOf(books([customs])).report.nil_return).toBe(false)
    // A later one that clears the account does not make it right.
    expect(readAs([customs, onSettlement('all', '2026-09-30', '2683', '2682', 500)]).named).toEqual(adds)
  })

  it('is one of a few kronor too', () => {
    expect(readAs([onSettlement('v', D, '2682', '2683', 20)]).named).toEqual(adds)
    expect(readAs([onSettlement('v', D, '2682', '2683', 20)], { held: { 2682: 300 } }).named).toEqual(adds)
  })

  it('is right where the account was below zero, at the time or when a period ended', () => {
    // Below zero when the last period ended, and settled since.
    const earlier = [cleared('before', '2026-05-31')]
    expect(readAs([cleared()], { held: { 2680: -210 }, earlier, filingEnds: ['2026-06-30', '2026-09-30'] }).named).toEqual(adds)
    // A part of it, and what one period alone was below zero with older VAT on the account.
    expect(readAs([cleared('v', '2026-08-31', 100)], { held: { 2680: -210 } }).named).toEqual([])
    expect(readAs([sold('2026-07-01'), entry('more', '2026-07-02', [dr('1510', 605), cr('3110', 500), cr('2680', 105)]), cleared('v', '2026-08-31', 100)], { held: { 2680: -210 } }).named).toEqual([])
    const credited = [creditNote('2026-05-05')]
    expect(readAs([cleared()], { held: { 2680: 5_000 }, earlier: credited, filingEnds: ['2026-06-30', '2026-09-30'] }).named).toEqual([])
    for (const value of [210, 100]) expect(readAs([creditNote('2026-07-05'), cleared('v', '2026-08-31', value)]).named).toEqual([])
    expect(readAs([sold('2026-07-01'), cleared()], { held: { 2680: -210 } }).named).toEqual([])
    expect(readAs([sold('2026-07-01'), cleared()], { held: { 2680: 210 } }).named).toEqual(adds)
  })

  it('is right for a part of a period below zero, which older VAT on the account hides', () => {
    const returned = entry('returned', '2026-05-04', [dr('2440', 3_000), cr('4010', 2_500), cr('2682', 500)])
    const extra = { held: { 2682: 5_000 }, earlier: [returned], filingEnds: ['2026-06-30', '2026-09-30'] }
    expect(readAs([typed([dr('2682', 300), cr('2683', 300)])], extra)).toMatchObject({ settled: [0, 300], named: [] })
    expect(readAs([typed([dr('2682', 700), cr('2683', 700)])], extra)).toMatchObject({ settled: [0, 700], named: ['settlement_not_due'] })
  })

  describe('of a period below zero that is settled in parts', () => {
    // 500 of input VAT was sent back in the spring. 5 000 of older VAT on the account hides it.
    const returned = (id: string, date: string, vat: number) => entry(id, date, [dr('2440', 6 * vat), cr('4010', 5 * vat), cr('2682', vat)])
    const spring = { held: { 2682: 5_000 }, earlier: [returned('may', '2026-05-04', 500)], filingEnds: ['2026-06-30', '2026-09-30'] }
    const parts = (extra: Extra, ...values: number[]) => readAs(values.map((value, i) =>
      onSettlement(i === values.length - 1 ? 'v' : `part-${i}`, `2026-08-0${i + 1}`, '2682', '2683', value)), extra)

    it('is right for what the parts before it left, and no more', () => {
      expect(parts(spring, 300, 200)).toMatchObject({ settled: [0, 200], named: [] })
      // 200 was left of it, and 100 more adds VAT.
      expect(parts(spring, 300, 300)).toMatchObject({ settled: [0, 300], named: adds })
      expect(parts(spring, 300, 200, 100)).toMatchObject({ settled: [0, 100], named: adds })
      // With nothing older on the account it is the same.
      expect(parts({ held: { 2682: -500 } }, 300, 200).named).toEqual([])
      expect(parts({ held: { 2682: -500 } }, 300, 300).named).toEqual(adds)
    })

    it('counts for no part what added VAT itself', () => {
      // The 400 fits nothing that is left. The 200 still does.
      expect(parts(spring, 300, 400, 200)).toMatchObject({ settled: [0, 200], named: [] })
      // Nor a purchase typed on the settlement account before any of it was due.
      const typedFirst = { ...spring, earlier: [onSettlement('typed', '2026-04-02', '2682', '2683', 900), ...spring.earlier] }
      expect(parts(typedFirst, 300).named).toEqual([])
      expect(parts(typedFirst, 300, 300).named).toEqual(adds)
      // Nor does it hide what two periods left together: 300 and 500, and nothing older. 900 is too much of the 800, and 700 is not.
      const both = { earlier: [returned('april', '2026-04-04', 300), returned('may', '2026-05-04', 500)], filingEnds: ['2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31'] }
      expect(parts(both, 900).named).toEqual(adds)
      expect(parts(both, 700).named).toEqual([])
      expect(parts(both, 900, 700).named).toEqual([])
    })

    it('can be of another period below zero, as long as one has that much left', () => {
      // 300 in April and 500 in May: 400 of the 800 is settled, and 400 is left of the two.
      const two = { ...spring, earlier: [returned('april', '2026-04-04', 300), returned('may', '2026-05-04', 500)], filingEnds: ['2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31'] }
      expect(parts(two, 400, 400).named).toEqual([])
      expect(parts(two, 400, 450).named).toEqual(adds)
      expect(parts(two, 400, 400, 100).named).toEqual(adds)
      // Both at once are 800, and neither is 700.
      expect(parts(two, 800).named).toEqual([])
      expect(parts(two, 700).named).toEqual(adds)
    })

    it('is due again when a part is reversed', () => {
      const first = onSettlement('first', '2026-08-01', '2682', '2683', 300)
      const reversed = onSettlement('reversed', '2026-08-02', '2683', '2682', 300, { reverses_id: 'first' })
      for (const value of [300, 400, 500]) {
        expect(readAs([first, reversed, onSettlement('v', '2026-08-03', '2682', '2683', value)], spring)).toMatchObject({ settled: [0, value], named: [] })
      }
      expect(readAs([first, reversed, onSettlement('v', '2026-08-03', '2682', '2683', 600)], spring).named).toEqual(adds)
    })
  })

  it('is right for what a payment took too much, whatever is owed beside it', () => {
    const spring = entry('spring', '2026-05-04', [dr('4010', 2_500), dr('2682', 500), cr('1930', 3_000)])
    const claimed = entry('claimed', '2026-07-10', [dr('2440', 1_049), cr('2682', 1_049)])
    const extra = { held: { 2682: 1_000 }, earlier: [spring], filingEnds: ['2026-06-30', '2026-09-30'] }
    expect(readAs([claimed, typed([dr('2682', 49), cr('2683', 49)])], extra)).toMatchObject({ settled: [0, 49], named: [] })
    expect(readAs([claimed, typed([dr('2682', 149), cr('2683', 149)])], extra)).toMatchObject({ settled: [0, 149], named: ['settlement_not_due'] })
    // And once.
    expect(readAs([claimed, onSettlement('back', '2026-08-01', '2682', '2683', 49), typed([dr('2682', 49), cr('2683', 49)])], extra)).toMatchObject({ settled: [0, 49], named: ['settlement_not_due'] })
  })

  it('is not made right by a balance below zero in the middle of a period', () => {
    const back = entry('back', '2026-07-05', [dr('2440', 6_050), cr('4010', 5_000), cr('2682', 1_050)])
    const bought = entry('bought', '2026-08-10', [dr('4010', 10_000), dr('2682', 2_100), cr('2440', 12_100)])
    expect(readAs([back, bought, customs]).named).toEqual(adds)
    // Settled for the quarter that ended then, it is.
    expect(readAs([bought, onSettlement('v', '2026-08-20', '2682', '2683', 1_050)], { held: { 2682: -1_050 } }).named).toEqual([])
  })

  it('is not one booked on the credit note’s own day, however it is numbered', () => {
    expect(readAs([cleared('v', '2026-09-30'), creditNote('2026-09-30', { voucher_series: 'D' })]).named).toEqual([])
  })

  it('may differ by the rounding of a return in whole euro, and by no more', () => {
    const held = { 2680: -210 }
    expect(readAs([cleared('v', '2026-08-31', 234)], { held }).named).toEqual([])
    expect(readAs([cleared('v', '2026-08-31', 236)], { held }).named).toEqual(adds)
  })

  it('is named again once such a balance is cleared', () => {
    expect(readAs([creditNote('2026-07-05'), cleared('first'), cleared('v', '2026-09-10')]).named).toEqual(adds)
  })

  it('is held against the opening balance from its day on, in however many verifikat it is', () => {
    const opening = (id: string, line: CompanyLine) => entry(id, '2026-07-01', [line, cr('2081', 1)], { voucher_number: 9, source_type: 'opening_balance' })
    const leftOut = new Map(['one', 'two'].map((id) => [id, 'carried_opening_balance' as const]))
    const both = [opening('one', dr('2680', 210)), opening('two', dr('2682', 1))]
    // Booked first on the day, although numbered last.
    expect(readAs([cleared('v', '2026-07-01'), ...both], { leftOut }).named).toEqual([])
    expect(readAs([cleared(), ...both.toReversed()], { leftOut }).named).toEqual([])
    expect(readAs([cleared(), opening('two', dr('2682', 1))], { leftOut, held: { 2680: -210 } }).named).toEqual(adds)
    // What the day itself books is added to it, although numbered before.
    const bought = entry('bought', '2026-07-01', [dr('4010', 1_000), dr('2682', 210), cr('1930', 1_210)])
    const claimed = entry('v', '2026-09-30', [dr('2440', 510), cr('2682', 510)])
    expect(readAs([bought, opening('one', dr('2682', 300)), claimed], { leftOut })).toMatchObject({ settled: [0, -510], named: [] })
    // Its storno on another day takes back what it says and restates nothing.
    const storno = entry('two', '2026-08-01', [cr('2682', 300), dr('2081', 1)], { reverses_id: 'one' })
    const rest = entry('v', '2026-09-30', [dr('2440', 210), cr('2682', 210)])
    expect(readAs([bought, opening('one', dr('2682', 300)), storno, rest], { leftOut })).toMatchObject({ settled: [0, -210], named: [] })
  })

  it('and what the report leaves out is nothing a period added', () => {
    // The storno of an opening balance of the year before, booked in May.
    const extra = {
      held: { 2682: 5_000 }, filingEnds: ['2026-06-30', '2026-09-30'], leftOut: new Map([['storno', 'carried_opening_balance' as const]]),
      earlier: [entry('may', '2026-05-04', [dr('4010', 1_000), dr('2682', 210), cr('1930', 1_210)]), entry('storno', '2026-05-05', [cr('2682', 300), dr('2081', 300)], { reverses_id: 'opening' })],
    }
    expect(readAs([entry('v', D, [dr('2440', 210), cr('2682', 210)])], extra)).toMatchObject({ settled: [0, -210], named: [] })
  })

  it('and what a period added is still that, when the opening balance is what was held', () => {
    const opening = (value: number) => entry('one', '2026-07-01', [dr('2682', value), cr('2081', value)], { source_type: 'opening_balance' })
    const read = (value: number, ...more: RegistrationEntry[]) => readAs([opening(value), entry('v', D, [dr('2440', 210), cr('2682', 210)])], {
      held: { 2682: 5_000 }, earlier: [entry('may', '2026-05-04', [dr('4010', 1_000), dr('2682', 210), cr('1930', 1_210)]), ...more],
      filingEnds: ['2026-06-30', '2026-09-30'], leftOut: new Map([['one', 'carried_opening_balance' as const]]),
    })
    expect(read(5_210)).toMatchObject({ settled: [0, -210], named: [] })
    expect(read(5_400)).toMatchObject({ settled: null, named: ['vat_without_purchase'] })
    // Less what was settled in part.
    const part = entry('part', '2026-06-20', [dr('2683', 3_000), cr('2682', 3_000)])
    expect(read(2_210, part)).toMatchObject({ settled: [0, -210], named: [] })
  })
})
