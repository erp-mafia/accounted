import { closeFiscalPeriodExternally } from '@/lib/core/bookkeeping/fiscal-year-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { FiscalPeriod } from '@/types'
import { closableImportedYears, latestEndedYearToProve, type ClosableYearInput } from './closable-imported-years'
import { closedInPreviousSystem, yearsWithOwnResult } from './closed-in-previous-system'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/**
 * The years the press that closes the earlier years together takes:
 *
 * - the years before the latest ended one (closableImportedYears), except one
 *   with a result booked here: its bokslut is still to be made, and
 * - the latest ended year, when the books prove it was closed in the previous
 *   system (closedInPreviousSystem). A proof that could not be read leaves it
 *   out.
 *
 * The one answer behind the list (GET closable-earlier-years) and the close
 * itself (POST close-external?earlier_years=1), which asks it for its own year
 * only.
 */
export async function yearsClosableTogether(
  ctx: OperationContext,
  onlyYearId?: string,
): Promise<{ ok: true; yearIds: string[] } | Failure> {
  const { supabase, companyId, log } = ctx
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, closed_externally, locked_at')
    .eq('company_id', companyId)
  if (error) {
    log.error('fiscal periods fetch failed', error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  const years = (data ?? []) as ClosableYearInput[]
  const today = todayIsoStockholm()
  const asked = (year: ClosableYearInput) => onlyYearId === undefined || year.id === onlyYearId
  const earlier = closableImportedYears(years, today).filter(asked)
  const latest = latestEndedYearToProve(years, today)

  let ownResult: ReadonlySet<string>
  try {
    ownResult = await yearsWithOwnResult(supabase, companyId, earlier.map((year) => year.id))
  } catch (err) {
    log.error('could not read which earlier years were kept here', err as Error)
    return { ok: false, code: 'FISCAL_PERIOD_CLOSE_EXTERNAL_CHECK_FAILED' }
  }
  const yearIds = earlier.filter((year) => !ownResult.has(year.id)).map((year) => year.id)

  if (latest && asked(latest)) {
    try {
      if (await closedInPreviousSystem(supabase, companyId, latest)) yearIds.push(latest.id)
    } catch (err) {
      log.warn('could not read whether the year was closed in the previous system, leaving it out', {
        fiscalPeriodId: latest.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return { ok: true, yearIds }
}

/**
 * Klarmarkera one year for the press that closes the earlier years together:
 * closeFiscalPeriodExternally, refused also for a year that press does not
 * take (yearsClosableTogether), so a list read before the turn of the year
 * never closes the year whose bokslut is still to be made. A year klarmarkera
 * refuses on its own (closed, running) keeps that answer: it says what is
 * wrong with the year.
 */
export async function closeEarlierYearExternally(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<OperationOutcome<FiscalPeriod>> {
  const answer = await yearsClosableTogether(ctx, fiscalPeriodId)
  if (!answer.ok) return answer
  if (answer.yearIds.includes(fiscalPeriodId)) return closeFiscalPeriodExternally(ctx, fiscalPeriodId)
  const alone = await closeFiscalPeriodExternally(ctx, fiscalPeriodId, { dryRun: true })
  return alone.ok ? { ok: false, code: 'FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR' } : alone
}
