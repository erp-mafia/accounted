import { closeFiscalPeriodExternally } from '@/lib/core/bookkeeping/fiscal-year-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { FiscalPeriod } from '@/types'
import { closableImportedYears, type ClosableYearInput } from './closable-imported-years'

/**
 * Klarmarkera one year for the press that closes the earlier years together:
 * closeFiscalPeriodExternally, refused also for a year that press would not
 * offer (closableImportedYears), so a list read before the turn of the year
 * never closes the year whose bokslut is still to be made. A year klarmarkera
 * refuses on its own (closed, running) keeps that answer: it says what is
 * wrong with the year.
 */
export async function closeEarlierYearExternally(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<OperationOutcome<FiscalPeriod>> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, closed_externally, locked_at')
    .eq('company_id', ctx.companyId)
  if (error) {
    ctx.log.error('fiscal periods fetch failed', error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  const earlier = closableImportedYears((data ?? []) as ClosableYearInput[], todayIsoStockholm())
  if (earlier.some((year) => year.id === fiscalPeriodId)) return closeFiscalPeriodExternally(ctx, fiscalPeriodId)
  const alone = await closeFiscalPeriodExternally(ctx, fiscalPeriodId, { dryRun: true })
  return alone.ok ? { ok: false, code: 'FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_EARLIER_YEAR' } : alone
}
