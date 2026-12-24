/**
 * The guard of an undo of a periodisering that is not finished catches the
 * ways it was, or would be, written by hand, and leaves the other questions
 * asked of the months.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/accrual-unfinished-undo.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('accrual-unfinished-undo', () => {
  it.each([
    // The copy there was: the re-plan's own.
    "if (installments.some((i) => i.status === 'cancelled')) throw new AccrualReplanInvalidError('cancelled_months')",
    "const struck = schedule.installments.filter((month) => month.status === 'cancelled').length > 0",
    "const stuck = schedule.installments.some((i) => i.status === 'posted' && i.last_error)",
    "month.status === 'posted' && !!month.last_error",
    "const stuck = months.some((i) => i.last_error && i.status === 'posted')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const unfinishedUndo = hasUnfinishedUndo(schedule)',
    "posted: cancelTarget.installments.filter((i) => i.status === 'posted').length,",
    "if (!installments.every((i) => i.status === 'posted') || undoWrittenDown(installments)) return",
    "schedule.installments.filter((i) => i.status === 'pending' && i.last_error).length,",
    "if (!installments.every((i) => i.status === 'posted')) return",
    "if (schedule.status === 'cancelled') return 0",
    "{installment.status === 'cancelled' ? (",
    ") : installment.last_error && schedule.status !== 'cancelled' ? (",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
