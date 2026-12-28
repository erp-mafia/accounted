import type { SupabaseClient } from '@supabase/supabase-js'
import { equalOre, roundOre } from '@/lib/money'
import { fetchYearEndEntryIds } from './trial-balance'
import { resultatrapportResultWithInternalAccounting } from './resultatrapport'

/**
 * The Balansrapport's Beräknat resultat checked against the resultatrapport's
 * result for the same period: the balance side reads the result from
 * everything outside the balance-sheet classes (computedResult), the
 * resultatrapport from its own rows (classes 3-8, its sign) and the class 9
 * line it prints below them, so the two agree whenever nothing has been booked
 * in class 0 and no result account carries an opening balance.
 *
 * Neither figure is computed here: each comes from its report's own
 * definition, and this only compares them.
 */
export type ComputedResultCheck = { agrees: true } | { agrees: false; difference: number }

/**
 * The comparison: agrees to the öre, or the difference (Balansrapport minus
 * resultatrapport). Null when there is nothing to compare
 * (resultatrapportResultForBalance said so).
 */
export function compareComputedResult(
  beraknatResultat: number,
  resultatrapportResult: number | null,
): ComputedResultCheck | null {
  if (resultatrapportResult === null) return null
  if (equalOre(beraknatResultat, resultatrapportResult)) return { agrees: true }
  return { agrees: false, difference: roundOre(beraknatResultat - resultatrapportResult) }
}

/**
 * The resultatrapport's result, class 9 included, for the period the Balansrapport
 * covers: the fiscal year's first day to `toDate` (the Balansrapport
 * accumulates from the year's start whatever range it shows).
 *
 * Null when the year holds verifikat the resultatrapport leaves out (the
 * year-end chain, fetchYearEndEntryIds): after bokslut the balance side reads
 * the result after the closing entries and the resultatrapport the result
 * before them, by design, so a difference then says nothing about the books.
 */
export async function resultatrapportResultForBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  toDate?: string,
): Promise<number | null> {
  const [leftOut, result] = await Promise.all([
    fetchYearEndEntryIds(supabase, companyId, fiscalPeriodId),
    resultatrapportResultWithInternalAccounting(supabase, companyId, fiscalPeriodId, { toDate }),
  ])
  return leftOut.length > 0 ? null : result
}
