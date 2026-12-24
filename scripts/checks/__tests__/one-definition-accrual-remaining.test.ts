/**
 * The guard of what is left of a periodisering catches every way it was
 * written by hand before it had a home, and leaves the reads of the home and
 * the totals something else is taken off.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/accrual-remaining.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('accrual-remaining', () => {
  it.each([
    // The five copies there were: the page twice, the re-plan twice and the MCP list.
    '? roundOre(dissolveTarget.total_amount - sumPosted(dissolveTarget.installments))',
    ': roundOre(schedule.total_amount - dissolved)',
    'const remaining = roundOre(schedule.total_amount - sumOre(posted.map((i) => i.amount)))',
    'const remaining = (Math.round(params.totalAmount * 100) - postedOre) / 100',
    "schedule.status === 'cancelled' ? 0 : roundOre(total - dissolved),",
    'const left = roundOre((schedule.total_amount ?? 0) - posted)',
    'return roundOre(totalAmount - sumPosted(installments))',
    'const left = total - schedule.dissolved_amount',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const remaining = accrualRemaining(schedule)',
    'const remaining = accrualRemaining({ ...schedule, installments })',
    'dissolved_amount: accrualPosted(installments),',
    '{formatRowAmount(schedule.total_amount)}',
    // An asset, a dividend, a receipt and a count are other figures.
    'return roundOre(cost - opening - posted.total - (writtenDown.get(asset.id) ?? 0))',
    'carrying: roundOre(cost - (opening?.amount ?? 0) - postedTotal - writtenDown),',
    'const unpaid = roundOre(Number(d.total_amount) - (own?.debit ?? 0))',
    'const net = roundOre(receipt.total_amount - receipt.vat_amount)',
    'const waiting = totalVouchers - postedCount',
    'const monthsLeft = totalMonths - posted.length',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
