import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { startSkatteverketStep } from '@/lib/clients/connect-link/step-actions'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/skatteverket: the deep link into Skatteverket's
 * e-service with the app pre-filled as the company's ombud, where the person
 * signs with BankID; or already_appointed when nothing is left to sign.
 */
export const POST = withClientLink<{ token: string }>('client_link.skatteverket', { sitting: 'required' }, async (_request, ctx) => {
  const outcome = await startSkatteverketStep({ service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log })
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  return privateNoStore(
    NextResponse.json({ data: outcome.data.alreadyAppointed ? { already_appointed: true } : { already_appointed: false, url: outcome.data.url } }),
  )
})
