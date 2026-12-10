/**
 * The slp-pension-accounts guard catches the pension premium accounts
 * 7410-7419 written out by hand, and leaves single accounts and the home's
 * readers as they are.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/slp-pension-accounts.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('slp-pension-accounts', () => {
  it.each([
    // The supplier invoice check's own copy before the range had a home.
    '  return /^741\\d$/.test(accountNumber)',
    // The year-end calculator's own copy.
    '  const PENSION_ACCOUNTS = Array.from({ length: 10 }, (_, i) => `741${i}`)',
    // The K3 principles' own copy.
    "  return bookedInYear(rows, [r('7410', '7419')]) ? 'premiums' : 'none'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "        q.in('account_number', [...SLP_PENSION_ACCOUNTS, ...BOOKED_SLP_ACCOUNTS]),",
    "  return bookedInYearOn(rows, isSlpPensionAccount) ? 'premiums' : 'none'",
    "    debit: '7412',",
    "    bookedInYear(rows, [r('7400', '7409'), r('7420', '7499')])",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
