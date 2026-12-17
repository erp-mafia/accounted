import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { checkKivraStep } from '@/lib/clients/connect-link/step-actions'
import { buildClientLinkView } from '@/lib/clients/connect-link/view'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/kivra/check: back from Kivra, ask whether the
 * activation landed and answer the page as it stands.
 */
export const POST = withClientLink<{ token: string }>('client_link.kivra_check', { sitting: 'required' }, async (_request, ctx) => {
  const outcome = await checkKivraStep({ service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log })
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  const view = await buildClientLinkView(ctx.service, ctx.link, ctx.identity, ctx.log)
  return privateNoStore(NextResponse.json({ data: view }))
})
