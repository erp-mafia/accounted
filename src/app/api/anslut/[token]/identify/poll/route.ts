import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { resolveBankIdIdentification } from '@/lib/auth/bankid-identification'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { openBankIdSession, recordIdentity } from '@/lib/clients/connect-link/sitting'
import { bankIdCookieName, CLIENT_LINK_SITTING_HOURS, sittingCookieName } from '@/lib/clients/connect-link/tokens'
import { personName } from '@/lib/clients/connect-link/view'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * POST /api/anslut/:token/identify/poll: where the BankID identification
 * stands. On completion the person is recorded on the link (no personnummer,
 * only its hash) and this browser gets the sitting cookie that the steps ask
 * for. A session that ended answers its status and clears the BankID cookie.
 */
export const POST = withClientLink<{ token: string }>('client_link.identify_poll', { sitting: 'none', limiter: 'poll' }, async (_request, ctx) => {
  const sessionId = openBankIdSession(ctx.cookie(bankIdCookieName(ctx.link.id)), ctx.link.id)
  if (!sessionId) return privateNoStore(NextResponse.json({ data: { status: 'gone' } }))
  const provider = await resolveBankIdIdentification()
  if (!provider) return errorResponseFromCode('CLIENT_LINK_BANKID_UNAVAILABLE', ctx.log, { requestId: ctx.requestId, reason: 'BankID identification not wired' })
  const polled = await provider.pollBankIdIdentification(sessionId)
  if (!polled.ok) {
    return errorResponseFromCode(polled.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'CLIENT_LINK_BANKID_UNAVAILABLE', ctx.log, {
      requestId: ctx.requestId,
      reason: `BankID poll ${polled.code}`,
    })
  }
  const answer = polled.data
  if (answer.status === 'pending') {
    return privateNoStore(
      NextResponse.json({ data: { status: 'pending', hintCode: answer.hintCode, qrStartToken: answer.qrStartToken, qrStartSecret: answer.qrStartSecret } }),
    )
  }
  if (answer.status !== 'complete') {
    const ended = NextResponse.json({ data: { status: answer.status, hintCode: answer.status === 'failed' ? answer.hintCode : null } })
    return privateNoStore(ctx.setCookie(ended, bankIdCookieName(ctx.link.id), null))
  }
  const recorded = await recordIdentity(ctx.service, ctx.link, answer.identity)
  ctx.log.info('client link identified', { signatory: recorded.identity.signatory, rolesRead: recorded.identity.roles_read })
  const response = NextResponse.json({
    data: { status: 'complete', person: { name: personName(recorded.identity), signatory: recorded.identity.signatory, answered: false } },
  })
  ctx.setCookie(response, bankIdCookieName(ctx.link.id), null)
  ctx.setCookie(response, sittingCookieName(ctx.link.id), recorded.sittingSecret, CLIENT_LINK_SITTING_HOURS * 60 * 60)
  return privateNoStore(response)
})
