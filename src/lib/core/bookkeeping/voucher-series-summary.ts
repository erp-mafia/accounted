import type { SupabaseClient } from '@supabase/supabase-js'
import { applyBookedWithoutPersonFilter } from '@/lib/bookkeeping/voucher-actor'
import type { VoucherSeriesRange, VoucherSeriesSummary } from '@/lib/bookkeeping/voucher-series-sentence'
import { listVoucherGaps } from './voucher-gaps'

/**
 * What the series line of the verifikat list says about one fiscal year
 * (lib/bookkeeping/voucher-series-sentence.ts), read in a fixed number of
 * small reads whatever the size of the ledger: the voucher gap listing (the
 * series and their gaps, the same check the bokslut gate runs), each
 * series' lowest and highest number (one indexed row each), and two counts.
 * Throws on any failed read: a line that claims "inga luckor" must rest on a
 * check that ran.
 */

/** The statuses of a booked verifikat: a reversed one was booked too. */
const BOOKED_STATUSES = ['posted', 'reversed'] as const

export class VoucherSeriesSummaryError extends Error {
  constructor(stage: string, reason: string | undefined) {
    super(`Voucher series summary failed at ${stage}${reason ? `: ${reason}` : ''}`)
    this.name = 'VoucherSeriesSummaryError'
  }
}

/** The lowest or highest number a non-draft verifikat holds in the series: the numbers detect_voucher_gaps counts as used. */
async function edgeNumber(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  series: string,
  ascending: boolean,
): Promise<number | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('voucher_number')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('voucher_series', series)
    .neq('status', 'draft')
    .gt('voucher_number', 0)
    .order('voucher_number', { ascending })
    .limit(1)
    .maybeSingle()
  if (error) throw new VoucherSeriesSummaryError('series_range', error.message)
  const number = (data as { voucher_number?: number } | null)?.voucher_number
  return typeof number === 'number' ? number : null
}

async function bookedCount(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  withoutPersonOnly: boolean,
): Promise<number> {
  const query = supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .in('status', BOOKED_STATUSES)
  const { count, error } = await (withoutPersonOnly ? applyBookedWithoutPersonFilter(query) : query)
  if (error) throw new VoucherSeriesSummaryError(withoutPersonOnly ? 'without_person_count' : 'booked_count', error.message)
  return count ?? 0
}

export async function readVoucherSeriesSummary(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<VoucherSeriesSummary> {
  const [listing, booked, withoutPerson] = await Promise.all([
    listVoucherGaps(supabase, companyId, fiscalPeriodId),
    bookedCount(supabase, companyId, fiscalPeriodId, false),
    bookedCount(supabase, companyId, fiscalPeriodId, true),
  ])

  const edges = await Promise.all(
    listing.series.map(async (series) => {
      const [first, last] = await Promise.all([
        edgeNumber(supabase, companyId, fiscalPeriodId, series, true),
        edgeNumber(supabase, companyId, fiscalPeriodId, series, false),
      ])
      return first !== null && last !== null ? ({ series, first, last } satisfies VoucherSeriesRange) : null
    }),
  )

  return {
    ranges: edges.filter((range): range is VoucherSeriesRange => range !== null),
    gaps: listing.gaps.length,
    booked,
    withoutPerson,
  }
}
