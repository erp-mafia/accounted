/** The company's employees with an A1 certificate on the card (foreign-social-insurance.ts). */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

export interface ForeignSocialInsuranceRow {
  id: string
  employment_start: string
  employment_end: string | null
  foreign_social_insurance_from: string
  foreign_social_insurance_to: string
}

/**
 * Whoever has a certificate, valid today or not, by employee id. Empty in the
 * minutes between a deploy and its migration (42703), when nobody can have one
 * yet.
 */
export async function foreignSocialInsuranceRows(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Map<string, ForeignSocialInsuranceRow>> {
  try {
    const rows = await fetchAllRows<ForeignSocialInsuranceRow>(({ from, to }) =>
      supabase
        .from('employees')
        .select('id, employment_start, employment_end, foreign_social_insurance_from, foreign_social_insurance_to')
        .eq('company_id', companyId)
        .not('foreign_social_insurance_to', 'is', null)
        .order('id')
        .range(from, to),
    )
    return new Map(rows.map((row) => [row.id, row]))
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return new Map()
    throw err
  }
}
