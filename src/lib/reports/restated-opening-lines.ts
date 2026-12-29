import type { SupabaseClient } from '@supabase/supabase-js'
import { fiscalPeriodOrNull } from '@/lib/bookkeeping/fiscal-period-row'
import { findUnlinkedOpeningBalance, type UnlinkedOpeningBalance } from '@/lib/import/opening-balance/unlinked'
import { getOpeningBalances } from './opening-balances'

/**
 * The lines of the year's IB verifikat that only restate what the year already
 * opens on: those of a posted IB verifikat the year does not point at
 * (findUnlinkedOpeningBalance), on the accounts it does not open itself. The
 * reports count them nowhere. A sum over every posted verifikat of the year
 * has them once too often and takes them out.
 *
 * Which accounts the verifikat opens is getOpeningBalances' answer, asked with
 * the verifikat and without it, so this follows that rule and states none of
 * its own. Empty for a year that points at its IB verifikat, that has none, or
 * that the company does not have.
 */
export async function fetchRestatedOpeningLines(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string
): Promise<UnlinkedOpeningBalance['lines']> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('period_start, opening_balance_entry_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = fiscalPeriodOrNull(periodRead)
  if (!period || period.opening_balance_entry_id) return []

  const unlinked = await findUnlinkedOpeningBalance(supabase, companyId, period.period_start)
  if (!unlinked) return []

  const [withVerifikat, without] = await Promise.all([
    getOpeningBalances(supabase, companyId, period, { unlinked }),
    getOpeningBalances(supabase, companyId, period, { unlinked: null }),
  ])
  return unlinked.lines.filter(
    ({ account_number }) => without.balances.has(account_number) || !withVerifikat.balances.has(account_number)
  )
}
