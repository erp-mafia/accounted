import { describe, it, expect } from 'vitest'
import {
  computeInvoiceDeductionTotal,
  computeLineDeductions,
  ownDeductionError,
  ownDeductionIssue,
  type ItemForDeduction,
  type OwnDeductionIssue,
} from '@/lib/bookkeeping/rot-rut-rules'
import { sumOre } from '@/lib/money'

/**
 * A lower ROT or RUT than the lines give. The full amounts below are worked
 * out by hand from lag 2009:194, 7 §: 30 percent of the labour cost with VAT
 * for ROT (three sevenths of what the buyer pays) and 50 for RUT (as much as
 * the buyer pays), in whole kronor per claim.
 */
const line = (deduction_type: ItemForDeduction['deduction_type'], unit_price: number, extra: Partial<ItemForDeduction> = {}): ItemForDeduction => ({
  quantity: 1,
  unit_price,
  vat_rate: 25,
  deduction_type,
  work_type: deduction_type === 'rut' ? 'STAD' : 'BYGG',
  ...extra,
})
const SEK = { currency: 'SEK' }
/** 10 000 + 25 % = 12 500, of which 30 % is 3 750. */
const ROT = line('rot', 10000)
/** 4 000 + 25 % = 5 000, of which 50 % is 2 500. */
const RUT = line('rut', 4000)
const PLAIN = line(null, 900)

describe('an own amount below the full deduction', () => {
  it('is what the invoice deducts, for ROT and for RUT', () => {
    expect(computeInvoiceDeductionTotal([ROT], { ...SEK, ownAmount: 1200 })).toBe(1200)
    expect(computeInvoiceDeductionTotal([RUT], { ...SEK, ownAmount: 700 })).toBe(700)
  })

  it('is spread over the lines in proportion, and never onto a line without a deduction', () => {
    // 3 750 and 2 250 kr in full, so five to three of the own amount.
    const items = [ROT, PLAIN, line('rot', 6000)]
    expect(computeLineDeductions(items, SEK)).toEqual([3750, 0, 2250])
    expect(computeLineDeductions(items, { ...SEK, ownAmount: 1600 })).toEqual([1000, 0, 600])
    // 1 000,625 on the first line: the second takes what is left of the öre.
    expect(computeLineDeductions(items, { ...SEK, ownAmount: 1601 })).toEqual([1000.63, 0, 600.37])
  })

  it('adds up to the krona and stays within each line, whatever the lines are', () => {
    // Prices that leave öre on every line; every amount from 1 kr to the full one.
    const items = [line('rot', 333.33), line('rot', 0.05), PLAIN, line('rot', 77.77), line('rot', 1249.99)]
    const full = computeLineDeductions(items, SEK)
    const max = sumOre(full)
    expect(max).toBeGreaterThan(500)
    for (let ownAmount = 1; ownAmount <= max; ownAmount++) {
      const lines = computeLineDeductions(items, { ...SEK, ownAmount })
      expect(sumOre(lines)).toBe(ownAmount)
      lines.forEach((amount, i) => {
        expect(amount).toBeGreaterThanOrEqual(0)
        expect(amount).toBeLessThanOrEqual(full[i])
      })
    }
  })

  it('equal to the full deduction changes no line', () => {
    const items = [line('rut', 670), line('rut', 100)]
    expect(computeLineDeductions(items, { ...SEK, ownAmount: 481 })).toEqual(computeLineDeductions(items, SEK))
  })

  it('that cannot be used leaves the full deduction: a preview shows it until the save refuses', () => {
    for (const ownAmount of [3751, 0, -5, 12.5, NaN, null, undefined]) {
      expect(computeInvoiceDeductionTotal([ROT], { ...SEK, ownAmount })).toBe(3750)
    }
  })
})

describe('ownDeductionIssue', () => {
  it('takes whole kronor up to what the lines give, and names that ceiling above it', () => {
    expect(ownDeductionIssue([ROT], { ...SEK, ownAmount: 1 })).toBeNull()
    expect(ownDeductionIssue([ROT], { ...SEK, ownAmount: 3750 })).toBeNull()
    expect(ownDeductionIssue([ROT], { ...SEK, ownAmount: 3751 })).toEqual({ code: 'tooHigh', max: 3750 })
    // 837,50 of which half is 418,75: Skatteverket pays 418.
    expect(ownDeductionIssue([line('rut', 670)], { ...SEK, ownAmount: 419 })).toEqual({ code: 'tooHigh', max: 418 })
  })

  it.each([
    ['no deduction line', [PLAIN], 'SEK', 100, 'noLines'],
    ['ROT and RUT on one invoice', [ROT, RUT], 'SEK', 100, 'kind'],
    ['grön teknik', [line('gron_teknik', 10000, { work_type: 'SOLCELLER' })], 'SEK', 100, 'kind'],
    ['another currency', [ROT], 'EUR', 100, 'currency'],
    ['öre', [ROT], 'SEK', 100.5, 'wholeKronor'],
    ['0 kr', [ROT], 'SEK', 0, 'wholeKronor'],
    ['no number', [ROT], 'SEK', NaN, 'wholeKronor'],
  ])('refuses %s', (_what, items, currency, ownAmount, code) => {
    expect(ownDeductionIssue(items, { currency, ownAmount })).toEqual({ code })
  })

  it('says the ceiling in the message', () => {
    expect(ownDeductionError({ code: 'tooHigh', max: 3750 }).replace(/\s/g, ' ')).toContain('högst 3 750 kr')
    const codes: OwnDeductionIssue[] = [{ code: 'noLines' }, { code: 'kind' }, { code: 'currency' }, { code: 'wholeKronor' }]
    expect(new Set(codes.map(ownDeductionError)).size).toBe(4)
  })
})
