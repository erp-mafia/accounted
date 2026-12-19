/**
 * The Peppol add-on, a usage kind counted as a state (USAGE_GAUGE_KINDS):
 * one for a company whose Peppol is on (peppol_access.status 'enabled') and
 * not part of its plan (included_in_plan false), read from the access row
 * the plan rule already keeps. A company whose Peppol is paused, disabled or
 * part of its plan counts none, and so does every company on a self-hosted
 * installation, whatever its row says (peppolIncludedInPlan).
 *
 * The code is live a few minutes before the migration that adds
 * included_in_plan runs: without the column every company's Peppol is part
 * of its plan, as it was, and none counts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isSelfHosted } from '@/lib/env/public-flags'
import { peppolIncludedInPlan, type PeppolAccessRow } from '@/lib/invoices/peppol-access'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { priceDependsOnCompany, unitPriceOreFor, USAGE_PRICES, type UsageKind } from './kinds'

/** 1 when the company's Peppol is on as the add-on, else 0. Throws on a failed read. */
export async function countPeppolAddon(service: SupabaseClient, companyId: string): Promise<number> {
  if (isSelfHosted()) return 0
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
  if (isSelfHosted()) return new Map()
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

/**
 * Whether the company's Peppol is part of its plan, for its price
 * (unitPriceOreFor). A hosted company with no access row has no Peppol yet and
 * gets it as the add-on. Read with `*`: a row read before included_in_plan exists
 * is part of the plan (peppolIncludedInPlan). Throws on a failed read.
 */
export async function readPeppolInPlan(service: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await service.from('peppol_access').select('*').eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(`peppol_access read failed: ${error.message}`)
  return data ? peppolIncludedInPlan(data as Pick<PeppolAccessRow, 'included_in_plan'>) : isSelfHosted()
}

/** What the company pays per unit of `kind` above the included amount; reads its Peppol only for a kind whose price depends on it. */
export async function companyUnitPriceOre(service: SupabaseClient, companyId: string, kind: UsageKind): Promise<number | null> {
  if (!priceDependsOnCompany(kind)) return USAGE_PRICES[kind].unitPriceOre
  return unitPriceOreFor(kind, { peppolInPlan: await readPeppolInPlan(service, companyId) })
}
