import { requireAuth } from '@/lib/auth/require-auth'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Logger } from '@/lib/logger'
import { byraBillingConfigured, byraPaymentsPossible } from './config'

export interface ByraManager {
  userId: string
  userEmail: string | null
  teamId: string
  teamName: string
}

/**
 * The gate of every byrå billing route: a signed-in owner or admin of a byrå
 * team. requireAuth() directly (the sanctioned withRouteContext opt-out, MFA
 * still enforced): the byrå cockpit has no active-company context. The same
 * people who create client companies decide who pays for them.
 *
 * Choosing for a company (`choose`) needs byrå billing on: the byrå price
 * set. Managing what a byrå already pays for (stopping a company, changing
 * the card) needs Stripe only, so it keeps working if the price is taken
 * away later.
 */
export async function requireByraManager(
  requestId: string,
  log: Logger,
  options: { choose: boolean },
): Promise<ByraManager | { response: Response }> {
  const auth = await requireAuth()
  if (auth.error) return { response: auth.error }
  if (options.choose ? !byraBillingConfigured() : !byraPaymentsPossible()) {
    return {
      response: errorResponseFromCode('CONFLICT', log, {
        requestId,
        messageSv: 'Byrån kan inte betala för klientbolag här ännu.',
        messageEn: 'The byrå cannot pay for client companies here yet.',
      }),
    }
  }
  // An anonymous demo user has no identity to bill (as billing/checkout refuses it).
  if (auth.user.is_anonymous) {
    return { response: errorResponseFromCode('FORBIDDEN', log, { requestId }) }
  }
  const membership = await getByraMembership(auth.supabase, auth.user.id)
  if (!membership || membership.role === 'member') {
    return {
      response: errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        messageSv: 'Endast byråns ägare och administratörer kan välja vem som betalar för klientbolagen.',
        messageEn: "Only the byrå's owners and admins can choose who pays for the client companies.",
      }),
    }
  }
  return { userId: auth.user.id, userEmail: auth.user.email ?? null, teamId: membership.teamId, teamName: membership.teamName }
}
