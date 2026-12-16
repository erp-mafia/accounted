/**
 * lib/vat/skatteverket-difference.ts: Skatteverket's moms for a period
 * against the net the books give it.
 */
import { describe, expect, it } from 'vitest'
import type { VatDeclarationRutor } from '@/types'
import type { BookedDeclaration } from '@/lib/tax/skattekonto-declared-periods'
import { comparableDeclaration, newestBookedVatPeriod, vatSkatteverketDifference } from '../skatteverket-difference'

const rutor = (values: Partial<VatDeclarationRutor>) => values as VatDeclarationRutor
const toPay = (amount: number) => rutor({ ruta10: amount, ruta48: 0 })

describe('vatSkatteverketDifference', () => {
  it('states both amounts and how far apart they are', () => {
    expect(vatSkatteverketDifference({ amount: 12000 }, toPay(12500))).toEqual({ booked: 12000, books: 12500, difference: 500 })
    expect(vatSkatteverketDifference({ amount: 12500 }, toPay(12000))).toEqual({ booked: 12500, books: 12000, difference: 500 })
  })

  it('reads a refund against a payment', () => {
    expect(vatSkatteverketDifference({ amount: -3000 }, rutor({ ruta10: 1000, ruta48: 4000 }))).toBeNull()
    expect(vatSkatteverketDifference({ amount: 3000 }, rutor({ ruta10: 1000, ruta48: 4000 }))).toEqual({
      booked: 3000,
      books: -3000,
      difference: 6000,
    })
  })

  it('compares the net as filed, and up to 10 kr is how rutor are rounded', () => {
    // 10 and 48 filed as 1000 and 400: 600, whatever the öre say.
    const withOre = rutor({ ruta10: 1000.9, ruta48: 400.2, ruta49: 600.7 })
    for (const amount of [600, 601, 599, 610, 590]) {
      expect(vatSkatteverketDifference({ amount }, withOre)).toBeNull()
    }
    expect(vatSkatteverketDifference({ amount: 611 }, withOre)?.difference).toBe(11)
    expect(vatSkatteverketDifference({ amount: 589 }, withOre)?.difference).toBe(11)
  })

  it('says nothing without a settled amount, or for a period the books do not hold', () => {
    expect(vatSkatteverketDifference(null, toPay(100))).toBeNull()
    expect(vatSkatteverketDifference({ amount: null }, toPay(100))).toBeNull()
    expect(vatSkatteverketDifference({ amount: 5000 }, rutor({ ruta10: 0, ruta48: 0, ruta49: 0 }))).toBeNull()
  })

  it('a period that nets to zero is still compared', () => {
    expect(vatSkatteverketDifference({ amount: 500 }, rutor({ ruta10: 800, ruta48: 800 }))).toEqual({ booked: 500, books: 0, difference: 500 })
  })
})

const booked = (from: string, to: string): BookedDeclaration => ({ kind: 'vat', from, to, booked_on: '2026-11-12', amount: 1 })

describe('comparableDeclaration', () => {
  it('leaves out a year whose earlier months were declared apart', () => {
    const half = booked('2026-07', '2026-12')
    const quarters = [booked('2026-04', '2026-06'), booked('2026-01', '2026-03')]
    expect(comparableDeclaration(half, [half, ...quarters], '2026-01-01')).toBeNull()
    // The räkenskapsår starts where the declaration does: nothing is missing from it.
    expect(comparableDeclaration(half, [half, ...quarters], '2026-07-01')).toBe(half)
  })

  it('keeps a whole year, a first year from the registration, and a month or a quarter', () => {
    const year = booked('2026-01', '2026-12')
    expect(comparableDeclaration(year, [year, booked('2025-10', '2025-12')], '2026-01-01')).toBe(year)
    const first = booked('2026-04', '2026-12')
    expect(comparableDeclaration(first, [first], '2026-01-01')).toBe(first)
    const quarter = booked('2026-07', '2026-09')
    expect(comparableDeclaration(quarter, [quarter, booked('2026-04', '2026-06')], null)).toBe(quarter)
    expect(comparableDeclaration(null, [quarter], '2026-01-01')).toBeNull()
  })
})

describe('newestBookedVatPeriod', () => {

  it('keys the newest declaration of the cadence as the Moms page does', () => {
    const rows = [booked('2026-10', '2026-10'), booked('2026-07', '2026-09'), booked('2025-05', '2026-04'), booked('2025-01', '2025-12')]
    expect(newestBookedVatPeriod(rows, 'monthly')).toMatchObject({ year: 2026, period: 10 })
    expect(newestBookedVatPeriod(rows, 'quarterly')).toMatchObject({ year: 2026, period: 3 })
    expect(newestBookedVatPeriod(rows, 'yearly')).toMatchObject({ year: 2026, period: 1, declaration: rows[2] })
    expect(newestBookedVatPeriod(rows.slice(3), 'yearly')).toMatchObject({ year: 2025, period: 1 })
  })

  it('is null without one in the cadence', () => {
    expect(newestBookedVatPeriod([], 'quarterly')).toBeNull()
    expect(newestBookedVatPeriod([booked('2026-10', '2026-10')], 'quarterly')).toBeNull()
  })
})
