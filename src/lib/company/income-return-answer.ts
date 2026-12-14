/**
 * The read of a förening's answer whether it files an inkomstdeklaration
 * (company_settings.income_return_required), through the stated-settings
 * read every door shares (./stated-setting-read.ts). How the answer counts is
 * answeredIncomeReturn (lib/tax/deadline-config.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { incomeReturnDependsOnIncome, isEntityType } from '@/lib/company/entity-type'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { collectStatedSettings } from './stated-setting-read'

/** Every company's (or one company's) answer, only where one is given; none on a database without the column (42703). */
export function fetchIncomeReturnAnswers(supabase: SupabaseClient, companyId?: string): Promise<Map<string, boolean>> {
  return collectStatedSettings('income_return_required', () =>
    fetchAllRows<Record<string, unknown>>(({ from, to }) => {
      let query = supabase
        .from('company_settings')
        .select('company_id, income_return_required')
        .not('income_return_required', 'is', null)
      if (companyId) query = query.eq('company_id', companyId)
      return query.order('company_id', { ascending: true }).range(from, to)
    }),
  )
}

/**
 * One company's answer, read only for a form whose duty depends on its
 * income (incomeReturnDependsOnIncome); null without a query for every other
 * form, and when the förening has not answered.
 */
export async function readIncomeReturnAnswer(
  supabase: SupabaseClient,
  companyId: string,
  entityType: EntityType | string | null | undefined,
): Promise<boolean | null> {
  if (!isEntityType(entityType) || !incomeReturnDependsOnIncome(entityType)) return null
  return (await fetchIncomeReturnAnswers(supabase, companyId)).get(companyId) ?? null
}

