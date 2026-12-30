import { describe, expect, it } from 'vitest'
import { EXPECTED_Q2, EXPECTED_Q3 } from '@/tests/fixtures/vat-registration-company'
import type { MomsPeriod } from '@/types'
import { books, companyBooks, entry, PUBLISHED, reportOf } from './company-books'

/**
 * The hand-made company against the figures worked out for it before the
 * report was written (tests/fixtures/vat-registration-company.ts).
 */
describe('the Dutch registration of the hand-made company, third quarter', () => {
  const { report, lines } = reportOf(companyBooks(['quarterly', 2026, 3]), { published: PUBLISHED })

  it('gives the sales per kind and rate', () => {
    expect(report.sales).toMatchObject(EXPECTED_Q3.sales)
  })

  it('gives the purchases per kind and rate', () => {
    expect(report.purchases).toMatchObject(EXPECTED_Q3.purchases)
  })

  it('gives output VAT, input VAT and what is left to pay', () => {
    expect(report.totals).toEqual(EXPECTED_Q3.totals)
  })

  it('gives the EU sales per buyer, equal to the EU row', () => {
    expect(report.eu_sales).toMatchObject(EXPECTED_Q3.eu_sales)
    const eu = report.sales.find((row) => row.kind === 'eu')!
    expect(report.eu_sales.reduce((sum, row) => sum + row.amount_sek, 0)).toBeCloseTo(eu.base_sek, 2)
    expect(report.eu_sales.reduce((sum, row) => sum + row.amount!, 0)).toBeCloseTo(eu.base!, 2)
  })

  it('puts them on the lines of the Dutch return, in whole euro', () => {
    const form = report.return_form!
    expect(Object.fromEntries(form.lines.map((line) => [line.line, { base: line.base, vat: line.vat }]))).toEqual(EXPECTED_Q3.return_lines)
    expect(form.vat_to_pay).toBe(EXPECTED_Q3.return_total)
    // Goods to Germany and Sweden, and the storno of June's invoice 1000.
    expect(form.notes.map((note) => note.code)).toEqual(['nl_list_monthly', 'nl_suppletie'])
  })

  it('shows the settlements of the VAT apart and lets them move no figure', () => {
    expect(report.settlements.map(({ journal_entry_id: key, output_vat_sek, input_vat_sek, settled_sek }) => ({ key, output_vat_sek, input_vat_sek, settled_sek })))
      .toEqual(EXPECTED_Q3.settlements)
  })

  it('says how many verifikat were translated with a published rate', () => {
    expect(report.exchange).toEqual({ translated_vouchers: EXPECTED_Q3.translated_vouchers, source: 'ecb', missing_vouchers: 0 })
  })

  it('ties every account to the ledger to the öre', () => {
    expect(report.tie_out.rows).toMatchObject(EXPECTED_Q3.tie_out)
    expect(report.tie_out.rows.every((row) => row.difference_sek === 0)).toBe(true)
    expect(report.tie_out.ok).toBe(true)
  })

  it('has nothing to warn about', () => {
    expect(report.warnings).toEqual([])
    expect(report.unplaced).toEqual([])
    expect(report.nil_return).toBe(false)
  })

  it('lists the verifikat behind the sums, the cancelled pair left out', () => {
    expect(lines.map((line) => line.journal_entry_id)).not.toContain('inv-1006')
    const sales = lines.filter((line) => line.section === 'sales')
    expect(sales.reduce((sum, line) => sum + line.vat_sek, 0)).toBeCloseTo(24_159.5, 2)
    expect(sales.find((line) => line.journal_entry_id === 'inv-1005')).toMatchObject({ exchange_rate: 11.4725, base: 1_818.63 })
    expect(sales.find((line) => line.journal_entry_id === 'inv-1003')).toMatchObject({ exchange_rate: 11.501, buyer_vat_number: 'DE123456789' })
  })

  it('tells what the credit note and the storno of June took off', () => {
    const [high, low] = report.sales
    expect(high).toMatchObject({ credited_base: -100, credited_vat: -21 })
    expect(low).toMatchObject({ credited_base: -200, credited_vat: -18 })
  })
})

it('lists verifikat by day, then as they are numbered, whatever order the ledger answers in', () => {
  const sale = [{ account: '1510', debit: 121 }, { account: '3110', credit: 100 }, { account: '2680', credit: 21 }]
  const cleared = [{ account: '2680', debit: 21 }, { account: '2683', credit: 21 }]
  const unplaced = [{ account: '1510', debit: 21 }, { account: '2680', credit: 21 }]
  const numbered = (voucher_series: string, voucher_number: number) => ({ voucher_series, voucher_number })
  const { report, lines } = reportOf(books([
    entry('sale B2', '2026-08-02', sale, numbered('B', 2)),
    entry('sale A10', '2026-08-02', sale, numbered('A', 10)),
    entry('sale A9', '2026-08-02', sale, numbered('A', 9)),
    entry('sale A11', '2026-08-01', sale, numbered('A', 11)),
    entry('cleared later', '2026-09-30', cleared, numbered('A', 13)),
    entry('cleared first', '2026-07-31', cleared, numbered('A', 14)),
    entry('unplaced later', '2026-09-30', unplaced, numbered('A', 15)),
    entry('unplaced first', '2026-07-31', unplaced, numbered('A', 16)),
  ]), { published: PUBLISHED })
  const named = (vouchers: readonly { description: string }[]) => vouchers.map(({ description }) => description)
  expect(named(lines)).toEqual(['sale A11', 'sale A9', 'sale A10', 'sale B2'])
  expect(named(report.settlements)).toEqual(['cleared first', 'cleared later'])
  expect(named(report.unplaced)).toEqual(['unplaced first', 'unplaced later'])
})

describe('the other periods of the same company', () => {
  it('gives June its invoice, although it was reversed in July', () => {
    const { report } = reportOf(companyBooks(['quarterly', 2026, 2]), { period: ['quarterly', 2026, 2] })
    expect(report.sales).toMatchObject(EXPECTED_Q2.sales)
    expect(report.totals).toEqual(EXPECTED_Q2.totals)
    expect(report.tie_out.ok).toBe(true)
  })

  it('is the same figures month by month as in the quarter', () => {
    const months = [7, 8, 9].map((month) => reportOf(companyBooks(['monthly', 2026, month]), { published: PUBLISHED, period: ['monthly', 2026, month] }).report)
    const sum = (pick: (index: number) => number) => months.reduce((total, _, index) => total + pick(index), 0)
    expect(sum((i) => months[i].totals.output_vat!)).toBeCloseTo(EXPECTED_Q3.totals.output_vat, 2)
    expect(sum((i) => months[i].totals.input_vat_sek)).toBeCloseTo(EXPECTED_Q3.totals.input_vat_sek, 2)
    expect(months.every((month) => month.tie_out.ok)).toBe(true)
  })

  it('is the whole year, where the June invoice and its storno cancel', () => {
    const { report } = reportOf(companyBooks(['yearly', 2026, 1]), { published: PUBLISHED, period: ['yearly', 2026, 1] })
    expect(report.sales[1]).toMatchObject({ rate: 9, base: 333.33, vat: 30, credited_base: 0 })
    expect(report.totals.vat_to_pay).toBe(1_908.36)
    expect(report.tie_out.ok).toBe(true)
  })

  it('is a nil return in a quarter where only the VAT of the one before was paid', () => {
    const { report } = reportOf(companyBooks(['quarterly', 2026, 3], (key) => key === 'settle-q2' || key === 'pay-q2'))
    expect(report.nil_return).toBe(true)
    expect(report.totals).toEqual({ output_vat: 0, input_vat: 0, vat_to_pay: 0, output_vat_sek: 0, input_vat_sek: 0, vat_to_pay_sek: 0 })
    expect(report.settlements).toHaveLength(1)
    expect(report.tie_out.ok).toBe(true)
    expect(report.return_form!.lines.every((line) => !line.base && !line.vat)).toBe(true)
  })
})

describe('VAT taken off that nothing explains', () => {
  // Claimed on a supplier's account, with nothing on the VAT account before it.
  const claimed = books([entry('claimed', '2026-08-20', [{ account: '2440', debit: 630 }, { account: '2682', credit: 630 }])])

  it.each<[country: string, asked: MomsPeriod, period: number, sv: string, en: string]>([
    ['NL', 'monthly', 8, 'månad', 'month'],
    ['NL', 'quarterly', 3, 'kvartal', 'quarter'],
    ['NL', 'yearly', 1, 'kvartal', 'quarter'],
    ['FR', 'monthly', 8, 'månad', 'month'],
    ['FR', 'yearly', 1, 'månad', 'month'],
  ])('is named with how often the return is taken to be filed: %s, %s', (country, asked, period, sv, en) => {
    const { report } = reportOf(claimed, { country, period: [asked, 2026, period] })
    expect(report.warnings).toMatchObject([{ code: 'vat_without_purchase', message_sv: expect.stringContaining(`en deklaration per ${sv}.`), message_en: expect.stringContaining(`one return per ${en}.`) }])
  })
})
