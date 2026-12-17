import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { startBankStep } from '@/lib/clients/connect-link/step-actions'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/bank: the bank step. Answers the URL of a fresh
 * signatory link (/koppla/<token>) for the company, made in the name of the
 * person who sent the client link; the page sends the person through it and
 * they come back here when the accounts are chosen.
 */
export const POST = withClientLink<{ token: string }>('client_link.bank', { sitting: 'required' }, async (_request, ctx) => {
  const outcome = await startBankStep({ service: ctx.service, link: ctx.link, identity: ctx.identity!, log: ctx.log })
  if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
  return privateNoStore(NextResponse.json({ data: outcome.data }))
})
