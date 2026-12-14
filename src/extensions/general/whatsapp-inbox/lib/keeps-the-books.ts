/**
 * Whether a person keeps the books of a company: a bookkeeping role (owner,
 * admin or member, lib/auth/invoicer-role.ts) in a company that is not
 * archived. The one question behind the question list reaching a person, a
 * company code being usable, and a company link filing at all: a company link
 * stands on the authority of the member who made it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'

const log = createLogger('whatsapp-inbox/keeps-the-books')

/** Null when the read failed: no verdict, the caller retries or says nothing. */
export async function keepsTheBooks(
  supabase: SupabaseClient,
  userId: string | null,
  companyId: string,
): Promise<boolean | null> {
  // No person (a company link) keeps no books.
  if (!userId) return false
  const { data, error } = await supabase
    .from('company_members')
    .select('role, companies!inner(archived_at)')
    .eq('user_id', userId)
    .eq('company_id', companyId)
    .is('companies.archived_at', null)
    .limit(1)
    .maybeSingle()
  if (error) {
    log.warn('membership read failed', { companyId, error: error.message })
    return null
  }
  return isBookkeepingWriterRole((data as { role?: string | null } | null)?.role)
}
