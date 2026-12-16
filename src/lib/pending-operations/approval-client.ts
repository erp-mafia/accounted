import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * The client a person's approval in the app commits through: the service
 * role, pinned to the company the route's door resolved and checked
 * (withRouteContext: the session, MFA, a live membership, a role that keeps
 * the books, and the tab's company when the tab names it). Every write the
 * executor makes names that company itself, as it does for the MCP, v1 and
 * BankID link doors, which commit through the service role the same way. A
 * gate inside the approval reads the approver's role by their id
 * (isCompanyAdminById, getCompanyRole), never through auth.uid(), which
 * names nobody on this client.
 *
 * Not the session's own client: its writes are admitted by the active
 * company, which is one per person and shared by every tab, and the
 * database reads it again for each statement. A switch in another tab while
 * an approval ran moved the steps still to come to the other company, where
 * they were refused: a payment booked without its underlag, and the
 * proposal left 'committing' for the recovery sweep to call unknown. Pinned,
 * the approval finishes in the company it started in; the next request from
 * the tab meets the door again.
 *
 * The approver is still named on every write: commitPendingOperation opens
 * the actor scope, and the service client tells the database who acts
 * (lib/supabase/actor-header.ts).
 */
export function pinnedApprovalClient(): SupabaseClient {
  return createServiceClient()
}
