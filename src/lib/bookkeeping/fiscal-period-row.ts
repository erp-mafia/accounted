/**
 * What a read of one fiscal period by id, scoped to the company, came back
 * with. Three outcomes, kept apart:
 *
 *   - the row;
 *   - no such period for this company (a page still holding the previous
 *     company's year after a company switch, a period removed since, an id
 *     that is no uuid): an answer, PERIOD_NOT_FOUND, which every door turns
 *     into a 404;
 *   - the read failed: an error that keeps its SQLSTATE, never "not found",
 *     so a timeout stays something to retry.
 *
 * Every builder used to throw a plain Error for the last two alike, and a
 * plain Error is a 500 at most doors.
 */
import { dbError } from '@/lib/errors/db-error'
import { codedRefusal } from '@/lib/errors/refusal'

interface PeriodRead<T> {
  data: T | null
  error: { code?: string | null; message?: string | null } | null
}

/** `.single()` found no row (PGRST116), or the id is not a uuid (22P02): no row can match. */
const NO_ROW_CODES: ReadonlySet<string> = new Set(['PGRST116', '22P02'])

/** PERIOD_NOT_FOUND (404), for a period looked up in a list already read. */
export function fiscalPeriodNotFound(): Error {
  return codedRefusal('PERIOD_NOT_FOUND', 'Fiscal period not found')
}

/**
 * The period, or null when the company has none with that id. Throws when the
 * read failed. Await the query into a const first: written inside the call,
 * its row type is inferred as null.
 */
export function fiscalPeriodOrNull<T>({ data, error }: PeriodRead<T>): T | null {
  if (data) return data
  if (error && !NO_ROW_CODES.has(error.code ?? '')) throw dbError(error, 'Fiscal period read failed')
  return null
}

/** The period. Throws PERIOD_NOT_FOUND when the company has none with that id, the database's error when the read failed. */
export function requireFiscalPeriod<T>(read: PeriodRead<T>): T {
  const period = fiscalPeriodOrNull(read)
  if (!period) throw fiscalPeriodNotFound()
  return period
}
