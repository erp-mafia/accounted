/**
 * The guard of the accrual limit's comparison catches an amount held against
 * the limit by hand, either way round, and leaves the readers that go through
 * the home.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/accrual-limit-comparison.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('accrual-limit-comparison', () => {
  it.each([
    'if (invoiceAmountSek < limitSek && !touchesPersonnelCost) {',
    'return amountSek === null || amountSek >= input.thresholdSek',
    'return amountSek > 0 && amountSek < (input.thresholdSek ?? K2_ACCRUAL_THRESHOLD_SEK)',
    'const small = thresholdSek > rowSek',
    'if (limitSek <= amount) return accrual',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (limitSek !== null && belowAccrualLimit(invoiceAmountSek, limitSek) && !touchesPersonnelCost) {',
    'return amountSek > 0 && belowAccrualLimit(amountSek, input.thresholdSek ?? K2_ACCRUAL_THRESHOLD_SEK)',
    'const thresholdSek = input.accrualLimitSek === undefined ? ACCRUAL_LIMIT_SEK : input.accrualLimitSek',
    'thresholdSek: await accrualLimitForDate(supabase, companyId, input.invoiceDate, input.entityTypeHint),',
    '{t(materialityHintKey, { amount: format(thresholdSek ?? 0) })}',
    'const fromLimit = (limitSek: number | null) => (limitSek === null ? null : limitSek)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
