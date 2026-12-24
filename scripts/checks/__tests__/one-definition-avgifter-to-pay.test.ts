/**
 * The avgifter-to-pay guard catches the avdrag taken off the avgifter by hand,
 * and leaves the avgift before them and other sums alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/avgifter-to-pay.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('avgifter-to-pay', () => {
  it.each([
    'const total = declared.totalAmount - (rdDeduction?.deduction ?? 0) - (regionalSupport?.deduction ?? 0)',
    'const toPay = declared.totalAmount - regionalSupport.deduction',
    'const avgifter = Number(run.total_avgifter) - rdDeduction',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const { amount } = avgifterToPayForRun(rows, run.calculation_params)',
    'const total = declared.totalAmount',
    'const left = invoice.totalAmount - paid',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
