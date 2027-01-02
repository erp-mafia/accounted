import type { SupabaseClient } from '@supabase/supabase-js'

interface ManageableKey {
  id: string
  user_id: string | null
  company_id: string
  mode: string
  key_prefix: string
}

/**
 * The live key `id` when this caller may address it here: one homed in the
 * active company (the company view, where an admin also manages colleagues'
 * keys), or the caller's own wherever it is homed (the byrå cockpit lists a
 * person's own connections across clients, GET ?scope=mine). The read runs
 * on the session client, so the api_keys policies apply first; every write
 * after it is filtered on the key's own company and must enforce the same rule:
 * changing a key takes an owner or admin role there.
 */
export async function findManageableKey(
  supabase: SupabaseClient,
  id: string,
  companyId: string,
  userId: string,
): Promise<{ key: ManageableKey | null; error: unknown }> {
  const { data, error } = await supabase
    .from('api_keys')
    .select('id, user_id, company_id, mode, key_prefix')
    .eq('id', id)
    .is('revoked_at', null)
    .maybeSingle()
  if (error) return { key: null, error }
  const key = data as ManageableKey | null
  if (!key || (key.company_id !== companyId && key.user_id !== userId)) return { key: null, error: null }
  return { key, error: null }
}
