import { cache } from 'react'
import { getDashboardAuthContext, getDashboardCompanyRole } from './request-context'
import { whereSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { awaitsAgentQuestionsAnswer, putOffAgentQuestions } from '@/lib/questions/consent'
import type { UserUiState } from '@/types'

/**
 * Reads the Hem islands share. The two islands stream independently and
 * used to run these five queries twice per page load; React cache keys them
 * on the company for the length of one request, so whichever island asks
 * first pays and the other reuses the answer. Each returns the raw query
 * result, so the islands destructure exactly as before.
 */
export const readActiveBankConnections = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return supabase
    .from('bank_connections')
    .select('id, status, consent_expires, bank_name, last_sie_sweep')
    .eq('company_id', companyId)
    .eq('status', 'active')
})

export const countTransactions = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return supabase.from('transactions').select('*', { count: 'exact', head: true }).eq('company_id', companyId)
})

export const countCompletedSieImports = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return whereSieImportInPlace(supabase.from('sie_imports').select('*', { count: 'exact', head: true }).eq('company_id', companyId))
})

export const countInboxItems = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return supabase.from('invoice_inbox_items').select('*', { count: 'exact', head: true }).eq('company_id', companyId)
})

/**
 * Whether Hem asks this person if Accounted's question agent may ask the
 * company (lib/questions/consent.ts, components/dashboard/HemAgentQuestions):
 * only where the question list is switched on, to an owner or admin, while
 * nobody has answered and this person has not put it off. Nothing is read for
 * any other company; the person's ui_state only when the rest holds. A
 * failed ui_state read asks.
 */
export async function asksAboutAgentQuestions(
  companyId: string,
  userId: string,
  settings: object | null | undefined,
): Promise<boolean> {
  if (!isCompanyQuestionsEnabled(companyId)) return false
  if (!awaitsAgentQuestionsAnswer({ companyId, role: await getDashboardCompanyRole(), settings })) return false
  const { supabase } = await getDashboardAuthContext()
  const { data } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
  return !putOffAgentQuestions((data?.ui_state as UserUiState | null | undefined) ?? null, companyId)
}
