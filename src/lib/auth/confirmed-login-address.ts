import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The user's login address once it is confirmed, null without one. It is the
 * only address of a person that is proven theirs: profiles.email is a row its
 * owner may edit. A failed read throws: it is not "no address".
 *
 * SERVICE client: auth.users is not readable through RLS.
 */
export async function confirmedLoginAddress(service: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await service.auth.admin.getUserById(userId)
  if (error) throw error
  return data.user?.email_confirmed_at ? (data.user.email ?? null) : null
}
