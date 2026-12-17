import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { startKivraStep } from '@/lib/clients/connect-link/step-actions'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/kivra: start reading the company's Kivra Företag
 * inbox. Answers where the person activates the app at Kivra, or url null when
 * Kivra already has it. Only a person the register lists as signing for the
 * company (403 CLIENT_LINK_NOT_SIGNATORY otherwise).
 */
export const POST = withClientLink<{ token: string }>('client_link.kivra', { sitting: 'required' }, async (_request, ctx) => {
  const outcome = await startKivraStep({ service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log })
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  return privateNoStore(NextResponse.json({ data: outcome.data }))
})
