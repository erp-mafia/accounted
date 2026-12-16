import type { SupabaseClient } from '@supabase/supabase-js'
import { isStandardBASAccount } from '@/lib/bookkeeping/bas-reference'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/**
 * Which accounts the engine can book on: an active chart account, or a
 * standard BAS account the chart does not hold yet (the engine seeds it on
 * first use). A deactivated account never is: the engine never reactivates.
 */
export async function loadBookableAccounts(admin: SupabaseClient, companyId: string): Promise<(account: string) => boolean> {
  const rows = await fetchAllRows<{ account_number: string; is_active: boolean }>(({ from, to }) =>
    admin
      .from('chart_of_accounts')
      .select('account_number, is_active')
      .eq('company_id', companyId)
      .order('account_number', { ascending: true })
      .range(from, to),
  )
  const active = new Set(rows.filter((r) => r.is_active).map((r) => r.account_number))
  const inactive = new Set(rows.filter((r) => !r.is_active).map((r) => r.account_number))
  return (account: string) => active.has(account) || (!inactive.has(account) && isStandardBASAccount(account))
}
