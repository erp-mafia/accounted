/**
 * The Peppol add-on, a usage kind counted as a state (USAGE_GAUGE_KINDS):
 * one for a company whose Peppol is on (peppol_access.status 'enabled') and
 * not part of its plan (included_in_plan false), read from the access row
 * the plan rule already keeps. A company whose Peppol is paused, disabled or
 * part of its plan counts none.
 *
 * The code is live a few minutes before the migration that adds
 * included_in_plan runs: without the column every company's Peppol is part
 * of its plan, as it was, and none counts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/** 1 when the company's Peppol is on as the add-on, else 0. Throws on a failed read. */
export async function countPeppolAddon(service: SupabaseClient, companyId: string): Promise<number> {
  const { data, error } = await service
    .from('peppol_access')
    .select('company_id')
    .eq('company_id', companyId)
    .eq('status', 'enabled')
    .eq('included_in_plan', false)
    .maybeSingle()
  if (isMissingColumnError(error)) return 0
  if (error) throw new Error(`usage count peppol_addon (peppol_access) failed: ${error.message}`)
  return data ? 1 : 0
}

/** Every company whose Peppol is on as the add-on, at one each, for the monthly statements. */
export async function countPeppolAddonsByCompany(service: SupabaseClient): Promise<Map<string, number>> {
  let rows: Array<{ company_id: string }>
  try {
    rows = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
      service
        .from('peppol_access')
        .select('company_id')
        .eq('status', 'enabled')
        .eq('included_in_plan', false)
        .order('company_id')
        .range(from, to),
    )
  } catch (err) {
    if (isMissingColumnError(err as { code?: string })) return new Map()
    throw err
  }
  return new Map(rows.map((row) => [row.company_id, 1]))
}
