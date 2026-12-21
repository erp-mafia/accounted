import type { SupabaseClient } from '@supabase/supabase-js'
import { readTeamSubscription } from '@/lib/stripe/team-subscription'
import type { TeamLicence } from './access-state'
import { byraBillingConfigured, byraPaymentsPossible } from './config'
import { readTeamLicence, teamSubscriptionOpen } from './load-access'

/**
 * The byrå's Betalning page: what the byrå pays for its client companies. It
 * is a section of the byrå's own settings (byrå scope, ?ctx=byra), for the
 * byrå's owners and admins. /clients/billing, where it was before, sends the
 * browser here with its query: mails and open Stripe sessions point there.
 */
export const BYRA_BILLING_PATH = '/settings/byra-billing'

/**
 * The page's address in byrå scope, with more query when given (Stripe
 * Checkout returns with access=paid).
 */
export function byraBillingHref(query?: Readonly<Record<string, string>>): string {
  const params = new URLSearchParams({ ctx: 'byra' })
  for (const [key, value] of Object.entries(query ?? {})) {
    if (key !== 'ctx') params.set(key, value)
  }
  return `${BYRA_BILLING_PATH}?${params.toString()}`
}

/** Whether the byrå chooses who pays for each client here: byrå billing on, and no agreement that covers it. */
export function byraChoosesAccess(licence: TeamLicence): boolean {
  return byraBillingConfigured() && licence.kind !== 'agreement'
}

/**
 * Whether the byrå's Betalning page has something to show: the byrå chooses
 * who pays for its clients, or it has a subscription of its own that has not
 * ended (to see and stop, behind on a payment included). Nothing while
 * payments are not possible here. The caller checks the role: owners and
 * admins only.
 */
export function byraBillingPageHasContent(licence: TeamLicence | null, subscriptionOpen: boolean): boolean {
  if (!byraPaymentsPossible()) return false
  return subscriptionOpen || (licence !== null && byraChoosesAccess(licence))
}

/**
 * byraBillingPageHasContent for a team, read from its subscription mirror and
 * its licence: one read when payments are off or the subscription answers
 * it. SERVICE client: the team's grants and subscription are not readable for
 * every byrå member. Throws when a read fails.
 */
export async function readByraBillingPageOpen(service: SupabaseClient, teamId: string): Promise<boolean> {
  if (!byraPaymentsPossible()) return false
  const subscriptionOpen = teamSubscriptionOpen(await readTeamSubscription(service, teamId))
  if (subscriptionOpen) return true
  if (!byraBillingConfigured()) return false
  return byraBillingPageHasContent(await readTeamLicence(service, teamId), false)
}
