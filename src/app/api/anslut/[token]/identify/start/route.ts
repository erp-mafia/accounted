import { NextResponse } from 'next/server'
import { privateNoStore } from '@/lib/api/private-no-store'
import { resolveBankIdIdentification } from '@/lib/auth/bankid-identification'
import { markClientLinkOpened } from '@/lib/clients/connect-link/links'
import { withClientLink } from '@/lib/clients/connect-link/route'
import { sealBankIdSession } from '@/lib/clients/connect-link/sitting'
import { bankIdCookieName, CLIENT_LINK_BANKID_COOKIE_SECONDS } from '@/lib/clients/connect-link/tokens'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { signerFromRequest } from '@/lib/payments/orders/request-signer'

/**
 * POST /api/anslut/:token/identify/start: start the BankID identification of
 * the person who opened the client connect link. Answers what the QR and the
 * BankID app need; the session id goes into an HttpOnly cookie, sealed and
 * bound to this link, never into the body.
 */
export const POST = withClientLink<{ token: string }>('client_link.identify_start', { sitting: 'none', limiter: 'start' }, async (request, ctx) => {
  const provider = await resolveBankIdIdentification()
  if (!provider) return errorResponseFromCode('CLIENT_LINK_BANKID_UNAVAILABLE', ctx.log, { requestId: ctx.requestId, reason: 'BankID identification not wired' })
  const { ipAddress, userAgent } = signerFromRequest(request, null)
  const started = await provider.startBankIdIdentification({ endUserIp: ipAddress ?? '127.0.0.1', userAgent: userAgent ?? undefined })
  if (!started.ok) {
    return errorResponseFromCode(started.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'CLIENT_LINK_BANKID_UNAVAILABLE', ctx.log, {
      requestId: ctx.requestId,
      reason: `BankID start ${started.code}`,
    })
  }
  // Opened = the person started BankID; a page view alone may be a mail scanner's prefetch.
  await markClientLinkOpened(ctx.service, ctx.link)
  const response = NextResponse.json({
    data: { autoStartToken: started.data.autoStartToken, qrStartToken: started.data.qrStartToken, qrStartSecret: started.data.qrStartSecret },
  })
  const sealed = sealBankIdSession(started.data.sessionId, ctx.link.id, Date.now() + CLIENT_LINK_BANKID_COOKIE_SECONDS * 1000)
  return privateNoStore(ctx.setCookie(response, bankIdCookieName(ctx.link.id), sealed, CLIENT_LINK_BANKID_COOKIE_SECONDS))
})
