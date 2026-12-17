import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Whether `companyId` is a live client company of the byrå team: in the team
 * and not archived. Read on the caller's own session, so a company the caller
 * cannot see is no client either. The byrå routes under /api/clients/:companyId
 * ask it before anything else, and answer 404 when it is not, so other
 * companies' existence does not leak. A failed read throws.
 */
export async function isLiveClientOf(supabase: SupabaseClient, teamId: string, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('companies')
    .select('id')
    .eq('id', companyId)
    .eq('team_id', teamId)
    .is('archived_at', null)
    .maybeSingle()
  if (error) throw error
  return data !== null
}
