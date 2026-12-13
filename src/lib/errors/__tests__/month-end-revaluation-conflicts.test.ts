/**
 * The refusals of a month end's currency revaluation pair that the database
 * raises by name with PT409 (migration 20261212160200):
 * refuse_revaluation_beside_month_end_half (FX_MONTHLY_REVALUATION_HALF_STANDS),
 * commit_monthly_currency_revaluation and
 * commit_month_end_revaluation_half_storno (FX_MONTHLY_REVALUATION_PAIR_CHANGED,
 * FX_MONTHLY_REVALUATION_HALF_STORNOED, FX_MONTHLY_REVALUATION_STORNO_REFUSED,
 * the last also inside the month run's repair). A door that meets one, such as a
 * currency revaluation voucher posted beside a half left alone, answers with
 * the code's own words, not the generic "reload the page" conflict.
 */
import { describe, expect, it } from 'vitest'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { conflictCode, getErrorEntry } from '@/lib/errors/structured-errors'

const NAMES = [
  'FX_MONTHLY_REVALUATION_HALF_STANDS',
  'FX_MONTHLY_REVALUATION_PAIR_CHANGED',
  'FX_MONTHLY_REVALUATION_HALF_STORNOED',
  'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
] as const

describe("a month end pair's refusals where the verifikat is posted", () => {
  it.each(NAMES)('%s is a registered database conflict: its own code, a 409', (name) => {
    expect(conflictCode(name)).toBe(name)
    expect(getErrorEntry(name)).toMatchObject({ httpStatus: 409 })
  })

  it.each(NAMES)("%s reaches the person through the engine's commit error in Swedish and English", (name) => {
    const entry = getErrorEntry(name)!
    const err = new BookkeepingDatabaseError('commit_entry', name, 'PT409')

    expect(err.code).toBe(name)
    expect(getStructuredError(err).code).toBe(name)
    expect(getErrorMessage(err, { context: 'journal_entry' })).toBe(entry.message_sv)
    expect(getErrorMessage(err, { context: 'journal_entry', locale: 'en' })).toBe(entry.message_en)
  })

  it.each(NAMES)('%s reads the same from the raw database error a direct RPC answers with', (name) => {
    const raw = { code: 'PT409', message: name, details: null, hint: null }

    expect(getStructuredError(raw).code).toBe(name)
    expect(getErrorMessage(raw)).toBe(getErrorEntry(name)!.message_sv)
  })
})
