import type { UserUiState } from '@/types'
import { getDashboardAuthContext, getDashboardCompanyId } from './request-context'

/**
 * Whether this person put off the one suggestion over Källor for the active
 * company (ui_state.kallor_hint_closed). A failed read shows the suggestion:
 * it is one quiet line, and "Inte nu" puts it off again.
 */
export async function readKallorHintClosed(): Promise<boolean> {
  const [{ supabase, user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId()])
  if (!user || !companyId) return false
  const { data } = await supabase.from('user_preferences').select('ui_state').eq('user_id', user.id).maybeSingle()
  return Boolean((data?.ui_state as UserUiState | null | undefined)?.kallor_hint_closed?.[companyId])
}
