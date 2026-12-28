import { describe, expect, it } from 'vitest'
import { bankCurve, bankCurvePaths, resultBars } from '../charts'

const WINDOW = { today: '2026-12-28', through: '2027-01-31' }

describe('bankCurve', () => {
  it('lets the balance fall on each day money leaves, with what it left for', () => {
    const curve = bankCurve({
      ...WINDOW,
      balance: 100000,
      steps: [
        { date: '2027-01-12', group: 'tax', amount: 5000.1 },
        { date: '2027-01-12', group: 'vat', amount: 14999.9 },
        { date: '2027-01-25', group: 'salary', amount: 30000 },
      ],
    })
    expect(curve.days.map((d) => [d.date, d.amount, d.groups, d.after])).toEqual([
      ['2027-01-12', 20000, ['tax', 'vat'], 80000],
      ['2027-01-25', 30000, ['salary'], 50000],
    ])
    expect(curve.startY).toBe(1)
    expect(curve.zeroY).toBeNull()
    expect(curve.days[0].x).toBeCloseTo(15 / 34)
  })

  it('shows payments that are small against the balance, without starting at zero', () => {
    const curve = bankCurve({ ...WINDOW, balance: 5_000_000, steps: [{ date: '2027-01-12', group: 'tax', amount: 10000 }] })
    expect(curve.startY - curve.days[0].y).toBeGreaterThan(0.5)
    expect(curve.days[0].y).toBeGreaterThan(0.2)
  })

  it('draws the line of zero once the payments are more than the bank holds', () => {
    const curve = bankCurve({ ...WINDOW, balance: 10000, steps: [{ date: '2027-01-12', group: 'vat', amount: 30000 }] })
    expect(curve.days[0]).toMatchObject({ after: -20000, y: 0 })
    expect(curve.zeroY).toBeCloseTo(2 / 3)
  })

  it('is a flat line when nothing is due, also from an empty or overdrawn account', () => {
    for (const balance of [5000, 0, -300]) {
      const curve = bankCurve({ ...WINDOW, balance, steps: [] })
      expect(curve.days).toEqual([])
      expect(Number.isFinite(curve.startY)).toBe(true)
      expect(curve.startY).toBeGreaterThanOrEqual(0)
      expect(curve.startY).toBeLessThanOrEqual(1)
    }
  })

  it('names the largest payments that have room: before the step where the last amount stands after it, and none at the last day', () => {
    const curve = bankCurve({
      ...WINDOW,
      balance: 100000,
      steps: [
        { date: '2027-01-04', group: 'supplier_invoices', amount: 900 },
        { date: '2027-01-05', group: 'supplier_invoices', amount: 8000 },
        { date: '2027-01-12', group: 'tax', amount: 5000 },
        { date: '2027-01-25', group: 'salary', amount: 30000 },
        { date: '2027-01-30', group: 'vat', amount: 40000 },
      ],
    })
    expect(curve.days.filter((d) => d.name).map((d) => [d.date, d.name])).toEqual([
      ['2027-01-05', 'after'],
      ['2027-01-12', 'after'],
      ['2027-01-25', 'before'],
    ])
  })

  it('writes the drawing as steps, never a slope', () => {
    const curve = bankCurve({ ...WINDOW, balance: 10000, steps: [{ date: '2027-01-14', group: 'vat', amount: 20000 }] })
    expect(bankCurvePaths(curve)).toEqual({ line: 'M0 0H50V100H100', area: 'M0 0H50V100H100V100H0Z' })
  })
})

describe('resultBars', () => {
  it('stands gains over the line and losses under it, on one scale', () => {
    const { zero, bars } = resultBars([{ net: 3000 }, { net: -1000 }, { net: 0 }], '2026-10-01', '2026-12-28')
    expect(zero).toBe(0.75)
    expect(bars.map((b) => [b.month, b.height, b.below, b.state])).toEqual([
      [10, 0.75, false, 'done'],
      [11, 0.25, true, 'done'],
      [12, 0, false, 'running'],
    ])
  })

  it('follows a broken year over New Year, with the months ahead marked', () => {
    const { bars } = resultBars(Array.from({ length: 12 }, () => ({ net: 100 })), '2026-09-01', '2026-12-28')
    expect(bars.map((b) => b.month)).toEqual([9, 10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(bars.map((b) => b.state).slice(2, 6)).toEqual(['done', 'running', 'ahead', 'ahead'])
  })

  it('keeps its scale when something large is booked ahead', () => {
    const { bars } = resultBars([{ net: 1000 }, { net: 500 }, { net: 90000 }], '2026-11-01', '2026-12-28')
    expect(bars.map((b) => b.height).slice(0, 2)).toEqual([1, 0.5])
  })

  it('has a line to stand on before anything is booked', () => {
    const { zero, bars } = resultBars([{ net: 0 }, { net: 0 }], '2026-12-01', '2026-12-28')
    expect(zero).toBe(1)
    expect(bars.every((b) => b.height === 0)).toBe(true)
  })
})
