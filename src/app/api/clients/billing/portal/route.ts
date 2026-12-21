import { NextResponse } from 'next/server'
import { byraBillingHref } from '@/lib/byra-billing/page-open'
import { requireByraManager } from '@/lib/byra-billing/route-gate'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { createPortalSession } from '@/lib/stripe/portal-session'
import { readTeamSubscription } from '@/lib/stripe/team-subscription'
import { createServiceClient } from '@/lib/supabase/server'
import { localeFromCookieHeader } from '@/i18n/config'

const log = createLogger('api/clients/billing/portal')

/**
 * POST /api/clients/billing/portal: a Stripe portal session in which the
 * byrå changes the card its subscription for client companies is charged
 * on (Byt kort on the byrå's Betalning page). Opened straight on the card
 * change, and back to the Betalning page when it is done, where the new card
 * is put on the subscription (lib/byra-billing/billing-page.ts). Answers
 * `{ url }`. The caller is the byrå's owner or admin (route-gate.ts).
 */
export async function POST(request: Request) {
  const requestId = `req_${crypto.randomUUID()}`
  try {
    const gate = await requireByraManager(requestId, log, { choose: false })
    if ('response' in gate) return gate.response

    const row = await readTeamSubscription(createServiceClient(), gate.teamId)
    if (!row?.stripe_customer_id) {
      return errorResponseFromCode('NOT_FOUND', log, {
        requestId,
        messageSv: 'Byrån har inget kort sparat än. Det läggs till när byrån aktiverar sitt första bolag.',
        messageEn: 'The byrå has no card on file yet. It is added when the byrå activates its first company.',
      })
    }

    // Same host the user started on (billing/portal): a registered white-label
    // host stays on its brand. The path is fixed.
    const returnUrl = `${await resolveRequestAppOrigin(request)}${byraBillingHref()}`
    const portal = await createPortalSession({
      customer: row.stripe_customer_id,
      return_url: returnUrl,
      locale: localeFromCookieHeader(request.headers.get('cookie')),
      flow_data: {
        type: 'payment_method_update',
        after_completion: { type: 'redirect', redirect: { return_url: returnUrl } },
      },
    })
    return NextResponse.json({ url: portal.url })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
}
