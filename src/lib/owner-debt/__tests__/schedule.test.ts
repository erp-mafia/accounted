import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { computeCorrectSchedule } from '../credited-interest'
import { buildOwnerDebtLedger, CORRECTION_PREFIX, type LedgerEntry } from '../ledger'
import { voucherLines } from '../book'
import { monthsOf } from '../view'

const tenPct = () => 10

describe('computeCorrectSchedule', () => {
  const base = {
    openingDebt: 36_500,
    from: '2026-01-01',
    movements: [],
    annualRatePct: tenPct,
  }

  it('credits round(accumulated) on every booking day and lets the net earn interest (ränta på ränta)', () => {
    const r = computeCorrectSchedule({ ...base, booked: [], plannedDates: ['2026-01-11', '2026-01-21'] })
    // 10 days × 10 kr = 100 → tax 30, net 70; then 36 570 × 10 days × 10 % / 365 = 100,19 → 100
    expect(r.periods.map((p) => [p.from, p.through, p.correct.gross, p.correct.tax])).toEqual([
      ['2026-01-01', '2026-01-11', 100, 30],
      ['2026-01-11', '2026-01-21', 100, 30],
    ])
    expect(r.residual).toBeCloseTo((36_570 * 10 * 0.1) / 365 - 100, 9)
    expect(r.debtAfter).toBe(36_640)
    expect(r.steps.find((s) => s.date === '2026-01-11')?.credited).toEqual({ gross: 100, tax: 30, net: 70 })
  })

  it('compares the booked periods and sums their differences as the correction', () => {
    const r = computeCorrectSchedule({
      ...base,
      booked: [{ date: '2026-01-11', gross: 90, tax: 27, net: 63, registeredOn: '2026-01-11', ref: 'V1 2026-01-11' }],
      plannedDates: ['2026-01-21'],
    })
    expect(r.periods[0]).toMatchObject({ booked: { gross: 90, tax: 27, net: 63 }, difference: { gross: 10, tax: 3, net: 7 }, bookedRefs: ['V1 2026-01-11'] })
    // The correct world credited 70 net on 11 January: the next period is the same as without the booking.
    expect(r.periods[1]).toMatchObject({ booked: null, correct: { gross: 100, tax: 30, net: 70 } })
    expect(r.correction).toEqual({ gross: 10, tax: 3, net: 7 })
  })

  it('takes the corrections already booked off the correction', () => {
    const r = computeCorrectSchedule({
      ...base,
      booked: [{ date: '2026-01-11', gross: 90, tax: 27, net: 63, registeredOn: '2026-01-11', ref: 'V1' }],
      corrections: [{ date: '2026-01-15', gross: 10, tax: 3, net: 7, registeredOn: '2026-01-15', ref: 'V2' }],
      plannedDates: [],
    })
    expect(r.correction).toEqual({ gross: 0, tax: 0, net: 0 })
    expect(r.correctionsBooked).toEqual({ gross: 10, tax: 3, net: 7 })
  })
})

function entry(over: Partial<LedgerEntry> & Pick<LedgerEntry, 'id' | 'lines'>): LedgerEntry {
  return { voucher: 'X1', entryDate: '2026-02-01', status: 'posted', reversesId: null, description: '', registeredOn: '2026-02-01', fiscalPeriodId: 'fy', ...over }
}
const line = (account: string, debit: number, credit: number) => ({ account, debit, credit })
const opts = { accounts: ['2893'], from: '2026-01-01', through: '2026-12-31' }

describe('buildOwnerDebtLedger: corrections', () => {
  it('reads a voucher described as a correction, or with a gross of 0 or less, as a correction, not a period', () => {
    const ledger = buildOwnerDebtLedger(
      [
        entry({ id: 'p', voucher: 'V1', entryDate: '2026-01-25', lines: [line('8400', 100, 0), line('2710', 0, 30), line('2893', 0, 70)] }),
        entry({ id: 'c1', voucher: 'V2', entryDate: '2026-02-10', description: `${CORRECTION_PREFIX} 2026-01-01 – 2026-01-25`, lines: [line('8400', 5, 0), line('2710', 0, 2), line('2893', 0, 3)] }),
        entry({ id: 'c2', voucher: 'V3', entryDate: '2026-02-11', description: 'minskad ränta', lines: [line('8400', 0, 1.91), line('2710', 0, 1), line('2893', 2.91, 0)] }),
      ],
      opts,
    )
    expect(ledger.booked.map((b) => b.ref)).toEqual(['V1 2026-01-25'])
    expect(ledger.corrections.map((c) => [c.ref, c.gross, c.tax, c.net])).toEqual([
      ['V2 2026-02-10', 5, 2, 3],
      ['V3 2026-02-11', -1.91, 1, -2.91],
    ])
    expect(ledger.movements).toEqual([])
    expect(monthsOf(ledger).map((m) => [m.period, m.gross, m.tax])).toEqual([
      ['2026-02', 3.09, 3],
      ['2026-01', 100, 30],
    ])
  })
})

describe('voucherLines', () => {
  const accounts = { interest: '8400', credit: '2893' }
  it('books a credit D 84xx gross, K 2710 tax, K owner net', () => {
    expect(voucherLines({ gross: 634, tax: 190, net: 444 }, accounts, 'Kontoförd ränta').map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['8400', 634, 0],
      ['2710', 0, 190],
      ['2893', 0, 444],
    ])
  })
  it('turns each side whose amount is negative, and balances', () => {
    const lines = voucherLines({ gross: -1.91, tax: 1, net: -2.91 }, accounts, 'Rättelse')
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['8400', 0, 1.91],
      ['2710', 0, 1],
      ['2893', 2.91, 0],
    ])
    const d = lines.reduce((n, l) => n + l.debit_amount, 0)
    const c = lines.reduce((n, l) => n + l.credit_amount, 0)
    expect(d).toBeCloseTo(c, 9)
  })
})

describe('renderOwnerDebtPdf', () => {
  it('draws Swedish amounts without replacement marks (thin spaces, minus)', async () => {
    const { renderOwnerDebtPdf } = await import('../pdf')
    const { PDFDocument } = await import('pdf-lib')
    const bytes = await renderOwnerDebtPdf({
      company: { name: 'Exempel AB', orgNumber: '5560000000' },
      entryDate: '2026-02-01',
      description: 'Rättelse kontoförd ränta 2026-01-01 – 2026-01-11',
      amount: { gross: -1234.5, tax: 1, net: -1235.5 },
      accounts: { interest: '8400', tax: '2710', credit: '2893' },
      ownerAccounts: ['2893'],
      rates: [{ year: 2026, ratePct: 3.55 }],
      marginPct: 1,
      periods: [],
      steps: [{ date: '2026-01-11', days: 10, ratePct: 3.55, debtBefore: 123456.78, interest: 1.2, movements: [{ ref: 'V1 2026-01-11 2893', amount: -12000 }], credited: null, debtAfter: 111456.78 }],
      adjustments: [],
      computedAt: '2026-02-01 10:00',
    })
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(1)
  })

  it('maps sv-SE number formatting to drawable characters', async () => {
    const { drawable } = await import('../pdf')
    const sv = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2 }).format(-123456.78)
    expect(drawable(sv)).toBe('-123 456,78')
    expect(drawable('Rättelse 2026-01-01 – 2026-01-11')).toBe('Rättelse 2026-01-01 - 2026-01-11')
  })
})
