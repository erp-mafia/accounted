import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'

/**
 * The client a person's approval in the app commits through: their own
 * session, acting in the company the route's door resolved and checked
 * (withRouteContext: the session, MFA, a live membership, a role that keeps
 * the books, and the tab's company when the tab names it).
 *
 * The session's plain client follows the person's active company, which is
 * one per person and shared by every tab. A switch in another tab while an
 * approval ran refused the steps still to come: a payment booked without its
 * underlag, an invoice issued without its verifikat. This one finishes in the
 * company it started in; the next request from the tab meets the door again.
 *
 * Never the service role here: the records of who approved and posted
 * (committed_by, committed_auth_uid and role, voucher_sequences, the events)
 * read the session's auth.uid(), and row security keeps asking for a live
 * membership and a writing role on every write (lib/supabase/company-pin.ts).
 */
export async function pinnedApprovalClient(companyId: string): Promise<SupabaseClient> {
  return createClient({ actsInCompany: companyId })
}
