import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { checkSkatteverketStep } from '@/lib/clients/connect-link/step-actions'
import { buildClientLinkView } from '@/lib/clients/connect-link/view'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/skatteverket/check: back from Skatteverket, the
 * person says they signed. Asks its register whether the appointment is there
 * (at most once a minute per company), records the person's word while it is
 * not, and answers the page as it stands.
 */
export const POST = withClientLink<{ token: string }>('client_link.skatteverket_check', { sitting: 'required' }, async (_request, ctx) => {
  const outcome = await checkSkatteverketStep({ service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log })
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  const link = { ...ctx.link, skatteverket_confirmed_at: outcome.data.confirmedAt }
  const view = await buildClientLinkView(ctx.service, link, ctx.identity, ctx.log)
  return privateNoStore(NextResponse.json({ data: view }))
})
