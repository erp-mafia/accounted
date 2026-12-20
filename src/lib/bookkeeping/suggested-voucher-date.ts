/**
 * The date a typed verifikat opens on when it is not today's: the date of the
 * last verifikat registered in its series, so a person working through older
 * underlag goes on where they were.
 *
 * Only while that verifikat says where the person is now: it was registered
 * today or yesterday, or the räkenskapsår worked in does not hold today, so
 * today's date would be in another year. Registered longer ago, today is the
 * better guess: compared on the first verifikat of real sittings, the series'
 * date was nearer up to a day after it was registered, and today's from the
 * second day on.
 *
 * Never a date a verifikat cannot be posted on (periodLockVerdict), and never
 * one after today: an accrual dissolved ahead or a planned depreciation says
 * nothing about where the person is. Verifikat the program dates itself are
 * passed over too: a new year's ingående balans is dated its first day, and a
 * storno carries the corrected verifikat's date.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { periodLockVerdict } from '@/lib/core/bookkeeping/period-status'
import type { JournalEntrySourceType } from '@/types'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { CORRECTING_SOURCE_TYPES } from '@/lib/bookkeeping/voucher-actor'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/** Verifikat whose date the program sets: none says where the person is. */
const PROGRAM_DATED_SOURCE_TYPES: readonly JournalEntrySourceType[] = [
  ...CORRECTING_SOURCE_TYPES,
  'opening_balance',
  'year_end',
  'result_appropriation',
  'currency_revaluation',
  'accrual',
  'system',
]

export interface SuggestedVoucherDate {
  date: string
  /** The verifikat the date is taken from, as the person knows it: A12. */
  voucher: string
}

/** Whether a verifikat registered at that instant, in that räkenskapsår, says where the person is now. */
export function isWhereThePersonIs(
  registeredAt: string,
  period: { period_start: string; period_end: string },
  today: string,
): boolean {
  const yearHoldsToday = period.period_start <= today && today <= period.period_end
  return !yearHoldsToday || todayIsoStockholm(new Date(registeredAt)) >= addDaysIso(today, -1)
}

/**
 * The suggestion for a series in one räkenskapsår (the one named, else the one
 * holding today), or null when today's date is the better one.
 */
export async function readSuggestedVoucherDate(
  supabase: SupabaseClient,
  companyId: string,
  { series, periodId }: { series: string; periodId?: string },
  today: string = todayIsoStockholm(),
): Promise<SuggestedVoucherDate | null> {
  const periods = supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end, is_closed, locked_at')
    .eq('company_id', companyId)
  const [{ data: period, error: periodError }, { data: settings, error: settingsError }] = await Promise.all([
    (periodId ? periods.eq('id', periodId) : periods.lte('period_start', today).gte('period_end', today)).maybeSingle(),
    supabase.from('company_settings').select('bookkeeping_locked_through').eq('company_id', companyId).maybeSingle(),
  ])
  if (periodError) throw dbError(periodError, 'suggested voucher date: fiscal_periods read failed')
  if (settingsError) throw dbError(settingsError, 'suggested voucher date: company_settings read failed')
  if (!period) return null

  const { data: last, error: lastError } = await supabase
    .from('journal_entries')
    .select('entry_date, voucher_series, voucher_number, committed_at, created_at')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', period.id)
    .eq('voucher_series', series)
    .gt('voucher_number', 0)
    .in('status', ['posted', 'reversed'])
    .not('source_type', 'in', `(${PROGRAM_DATED_SOURCE_TYPES.join(',')})`)
    .lte('entry_date', today)
    .order('voucher_number', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (lastError) throw dbError(lastError, 'suggested voucher date: journal_entries read failed')
  if (!last) return null

  if (!isWhereThePersonIs(last.committed_at ?? last.created_at, period, today)) return null
  const lockThrough: string | null = settings?.bookkeeping_locked_through ?? null
  if (periodLockVerdict(last.entry_date, lockThrough, period).status.status !== 'open') return null
  return { date: last.entry_date, voucher: formatVoucher(last) }
}
