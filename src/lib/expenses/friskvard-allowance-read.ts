/**
 * Reads what an employee has used of the year's friskvårdsbidrag; the rule is
 * in friskvard-allowance.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { FRISKVARD_ACCOUNT, type FriskvardAllowance } from '@/lib/expenses/friskvard-allowance'
import { sumOre } from '@/lib/money'
import { loadPayrollConfig, PayrollConfigMissingError } from '@/lib/salary/payroll-config'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/**
 * The year's limit and the employee's registered utlägg on 7699 with a receipt
 * date in it. Null for a year whose figures are not loaded, where no limit can
 * be stated. Throws when a read fails, so a failure is never reported as
 * nothing used.
 */
export async function readFriskvardAllowance(
  supabase: SupabaseClient,
  companyId: string,
  { employeeId, year }: { employeeId: string; year: number },
): Promise<FriskvardAllowance | null> {
  let limit: number
  try {
    limit = Number((await loadPayrollConfig(supabase, year)).friskvardCap)
  } catch (err) {
    if (err instanceof PayrollConfigMissingError) return null
    throw err
  }
  const claims = await fetchAllRows<{ id: string; amount_sek: number | string }>(({ from, to }) =>
    supabase
      .from('expense_claims')
      .select('id, amount_sek')
      .eq('company_id', companyId)
      .eq('employee_id', employeeId)
      .eq('expense_account', FRISKVARD_ACCOUNT)
      .gte('expense_date', `${year}-01-01`)
      .lte('expense_date', `${year}-12-31`)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return { year, limit_sek: limit, used_sek: sumOre(claims.map((claim) => Number(claim.amount_sek))) }
}
