import { closeFiscalPeriodExternally } from '@/lib/core/bookkeeping/fiscal-year-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { FiscalPeriod } from '@/types'
import { closableImportedYears, latestEndedYearToProve, type ClosableYearInput } from './closable-imported-years'
import { closedInPreviousSystem } from './closed-in-previous-system'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/**
 * Whether the press that closes the earlier years together takes this year:
 * one of closableImportedYears, or the latest ended year when the books prove
 * it was closed in the previous system. A proof that could not be read leaves
 * the year out. The one answer behind the list (GET close-external) and the
 * close itself (POST close-external?earlier_years=1).
 */
export async function closesWithEarlierYears(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<{ ok: true; offered: boolean } | Failure> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, closed_externally, locked_at')
    .eq('company_id', ctx.companyId)
  if (error) {
    ctx.log.error('fiscal periods fetch failed', error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  const years = (data ?? []) as ClosableYearInput[]
  const today = todayIsoStockholm()
  if (!years.some((year) => year.id === fiscalPeriodId)) return { ok: false, code: 'PERIOD_NOT_FOUND' }
  if (closableImportedYears(years, today).some((year) => year.id === fiscalPeriodId)) return { ok: true, offered: true }

  const latest = latestEndedYearToProve(years, today)
  if (latest?.id !== fiscalPeriodId) return { ok: true, offered: false }
  try {
    return { ok: true, offered: await closedInPreviousSystem(ctx.supabase, ctx.companyId, latest) }
  } catch (err) {
    ctx.log.warn('could not read whether the year was closed in the previous system, leaving it out', {
      fiscalPeriodId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: true, offered: false }
  }
}

/**
 * Klarmarkera one year for the press that closes the earlier years together:
 * closeFiscalPeriodExternally, refused also for a year that press does not
 * take (closesWithEarlierYears), so a list read before the turn of the year
 * never closes the year whose bokslut is still to be made. A year klarmarkera
 * refuses on its own (closed, running) keeps that answer: it says what is
 * wrong with the year.
 */
export async function closeEarlierYearExternally(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<OperationOutcome<FiscalPeriod>> {
  const answer = await closesWithEarlierYears(ctx, fiscalPeriodId)
  if (!answer.ok) return answer
  if (answer.offered) return closeFiscalPeriodExternally(ctx, fiscalPeriodId)
  const alone = await closeFiscalPeriodExternally(ctx, fiscalPeriodId, { dryRun: true })
  return alone.ok ? { ok: false, code: 'FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR' } : alone
}
