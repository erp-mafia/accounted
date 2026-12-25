import { codedRefusal } from '@/lib/errors/refusal'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { YearEndPreview } from '@/types'

const CODES = ['YEAR_END_NO_ACTIVITY', 'YEAR_END_RESULT_ZERO'] as const
type NothingToCloseCode = (typeof CODES)[number]

/**
 * Why the year-end closing has no verifikat to book, as the refusal to throw;
 * null when it has one. Either nothing is booked on a result account in the
 * year, or the accounts net to 0: usually because the result is in equity
 * already, moved by the closing verifikat of an earlier program that came with
 * the SIE import (such a year is marked as closed, not closed again) or by
 * hand here.
 */
export function nothingToClose(preview: Pick<YearEndPreview, 'closingLines' | 'resultAccountSummary'>): Error | null {
  if (preview.closingLines.length > 0) return null
  const code: NothingToCloseCode = preview.resultAccountSummary.length === 0 ? 'YEAR_END_NO_ACTIVITY' : 'YEAR_END_RESULT_ZERO'
  return codedRefusal(code, getErrorEntry(code)?.message_en ?? code)
}

/** The code of a nothingToClose refusal, for a door that words its own answer; null for any other failure. */
export function nothingToCloseCode(err: unknown): NothingToCloseCode | null {
  const code = (err as { code?: unknown } | null)?.code
  return CODES.find((known) => known === code) ?? null
}
