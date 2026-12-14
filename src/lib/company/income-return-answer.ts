/**
 * The read of a förening's answer whether it files an inkomstdeklaration
 * (company_settings.income_return_required), for every door that dates its
 * helårsmoms or its Inkomstdeklaration 3: the deadline generator and its
 * nightly repair, the VAT filing record and the VAT close check. It sits with
 * the company settings, so the ledger's reports read it without reaching into
 * the deadlines block. How the answer counts is answeredIncomeReturn
 * (lib/tax/deadline-config.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { incomeReturnDependsOnIncome, isEntityType } from '@/lib/company/entity-type'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

interface AnswerRow {
  company_id: string
  income_return_required: boolean | null
}

/**
 * Every company's (or one company's) answer, only where one is given. A
 * database without the column yet (Vercel serves the code before CI applies
 * the migration: Postgres 42703) reads as no answers instead of failing every
 * company's deadlines.
 */
export async function fetchIncomeReturnAnswers(
  supabase: SupabaseClient,
  companyId?: string,
): Promise<Map<string, boolean>> {
  let rows: AnswerRow[]
  try {
    rows = await fetchAllRows<AnswerRow>(({ from, to }) => {
      let query = supabase
        .from('company_settings')
        .select('company_id, income_return_required')
        .not('income_return_required', 'is', null)
      if (companyId) query = query.eq('company_id', companyId)
      return query.order('company_id', { ascending: true }).range(from, to)
    })
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return new Map()
    throw err
  }
  const byCompany = new Map<string, boolean>()
  for (const row of rows) {
    if (typeof row.income_return_required === 'boolean') byCompany.set(row.company_id, row.income_return_required)
  }
  return byCompany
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
