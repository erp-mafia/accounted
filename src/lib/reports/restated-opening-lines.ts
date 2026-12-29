import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { fiscalPeriodOrNull } from '@/lib/bookkeeping/fiscal-period-row'
import { getOpeningBalances, openingBalanceEntryId } from './opening-balances'

/** A line of the year's IB verifikat, as it is booked. */
export interface OpeningLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  dimensions: Record<string, unknown> | null
}

/**
 * The lines of the year's IB verifikat that only restate what the year already
 * opens on: those of a posted IB verifikat the year does not point at
 * (openingBalanceEntryId), on the accounts it does not open itself. The
 * reports count them nowhere. A sum over every posted verifikat booked in the
 * year has them once too often and takes them out.
 *
 * Which accounts the verifikat opens is getOpeningBalances' answer, asked with
 * the verifikat and without it, so this follows that rule and states none of
 * its own. Empty for a year that points at its IB verifikat, that has none, or
 * that the company does not have, and for a verifikat dated on the year's
 * first day but booked in another year: it is in no sum of this one.
 */
export async function fetchRestatedOpeningLines(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string
): Promise<OpeningLine[]> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('period_start, opening_balance_entry_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  const period = fiscalPeriodOrNull(periodRead)
  if (!period || period.opening_balance_entry_id) return []

  const entryId = await openingBalanceEntryId(supabase, companyId, period)
  if (!entryId) return []

  const [lines, withVerifikat, without] = await Promise.all([
    fetchEntryLines<OpeningLine>({
      supabase,
      lineColumns: 'id, account_number, debit_amount, credit_amount, dimensions',
      filterEntries: (query: EntryLinesQuery) =>
        query.eq('id', entryId).eq('company_id', companyId).eq('fiscal_period_id', fiscalPeriodId),
      attachEntriesAs: null,
    }),
    getOpeningBalances(supabase, companyId, period),
    getOpeningBalances(supabase, companyId, period, { unlinked: null }),
  ])
  return lines.filter(
    ({ account_number }) => without.balances.has(account_number) || !withVerifikat.balances.has(account_number)
  )
}
