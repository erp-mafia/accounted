import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveInk2FieldTable } from './field-table'
import { loadInk2Inputs } from './inputs'

/**
 * The underlag for skattereduktion för gåva (INK2 1.16, fält 1581) for the
 * tax the bokslut books. The company enters it on the INK2 page
 * (./confirmed-figures); the reduction on it is ./corporate-tax's.
 */

/** The räkenskapsår's INK2 edition has 1.16 (2026P4 on). */
export function hasGavaField(periodEnd: string): boolean {
  return resolveInk2FieldTable(periodEnd).table.byBlankett.INK2.has('1581')
}

/** The underlag entered for the räkenskapsår, as its declaration files it: 0 when none is, or the edition has no 1.16. */
export async function loadGavaUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
): Promise<number> {
  if (!hasGavaField(period.period_end)) return 0
  const underlag = (await loadInk2Inputs(supabase, companyId, period.id)).fieldValues['1581']
  return typeof underlag === 'number' ? Math.max(0, underlag) : 0
}

/**
 * Whether a gåva in the year's 1.16 can have been paid after the balansdag.
 * The declaration takes the gåvor of the calendar year that has ended when it
 * is due (IL 67 kap. 23 §): for a räkenskapsår that ends in May to November
 * that is the calendar year the räkenskapsår ends in, its last months
 * included. For one that ends in December or in January to April every gåva
 * is paid by the balansdag.
 *
 * 1.16 does not say when each gåva was paid. An event that shows what arose
 * after the balansdag is not taken into the balansräkning and resultaträkning
 * (K3: BFNAR 2012:1 punkt 32.4; K2: BFNAR 2016:10, comment on 2.11 A, for a
 * räkenskapsår begun after 2025-12-31, BFNAR 2025:2), and no source says it of
 * a gåva by name. So the year's booked tax is not read from 1.16 then: any tax
 * from the one less the whole reduction to the one without it is accepted.
 */
export function gavaCanFollowYearEnd(periodEnd: string): boolean {
  const month = Number(periodEnd.slice(5, 7))
  return month >= 5 && month <= 11
}
