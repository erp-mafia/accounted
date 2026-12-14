/**
 * The read of an enskild firma's byråanstånd for its helårsmoms
 * (company_settings.vat_byraanstand, SFL 36 kap. 6 §), through the
 * stated-settings read every door shares (./stated-setting-read.ts). How it
 * dates the helårsmoms: getAnnualVatDeadline (lib/tax/deadline-config.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { fiscalYearLockedToCalendar, isEntityType } from '@/lib/company/entity-type'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { collectStatedSettings } from './stated-setting-read'

/** Every company's (or one company's) byråanstånd for its helårsmoms, only where one is stated (company_settings.vat_byraanstand). */
export function fetchVatByraanstand(supabase: SupabaseClient, companyId?: string): Promise<Map<string, boolean>> {
  return collectStatedSettings('vat_byraanstand', () =>
    fetchAllRows<Record<string, unknown>>(({ from, to }) => {
      let query = supabase
        .from('company_settings')
        .select('company_id, vat_byraanstand')
        .not('vat_byraanstand', 'is', null)
      if (companyId) query = query.eq('company_id', companyId)
      return query.order('company_id', { ascending: true }).range(from, to)
    }),
  )
}

/**
 * Whether an enskild firma's byrå has byråanstånd for its helårsmoms (SFL 36
 * kap. 6 §), read only for a form whose helårsmoms is due with the income
 * return under 26 kap. 33 a § (the form bound to the calendar year,
 * fiscalYearLockedToCalendar, as getAnnualVatDeadline places it); false
 * without a query for every other form, and when none is stated.
 */
export async function readVatByraanstand(
  supabase: SupabaseClient,
  companyId: string,
  entityType: EntityType | string | null | undefined,
): Promise<boolean> {
  if (!isEntityType(entityType) || !fiscalYearLockedToCalendar(entityType)) return false
  return (await fetchVatByraanstand(supabase, companyId)).get(companyId) === true
}
