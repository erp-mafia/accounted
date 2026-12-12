/**
 * A company's open request for more of a priced kind (usage_requests,
 * requests.ts): asked for by a member who is neither owner nor admin, by a
 * company without a payer, or through a door that opens nothing, and not
 * answered yet. A second request is refused
 * while one is younger than a day (requests.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { UsageKind } from './kinds'

/**
 * When the company's oldest open request for the kind was made, or null
 * when none waits. `since` leaves out requests made before it. Throws on a
 * failed read.
 */
export async function openUsageRequestedAt(db: SupabaseClient, companyId: string, kind: UsageKind, since?: string): Promise<string | null> {
  let query = db.from('usage_requests').select('created_at').eq('company_id', companyId).eq('kind', kind).is('handled_at', null)
  if (since) query = query.gte('created_at', since)
  const { data, error } = await query.order('created_at', { ascending: true }).limit(1)
  if (error) throw error
  return ((data ?? []) as Array<{ created_at: string }>)[0]?.created_at ?? null
}
