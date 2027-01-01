import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { RecipientDomainQuerySchema } from '@/lib/api/schemas'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { codedRefusal, fieldValidationError } from '@/lib/errors/refusal'
import { checkRecipientDomain, recipientDomainOf, type RecipientDomainCheck } from '@/lib/email/recipient-domain'

// Domains per person, process-local like the other lookup limiters: each one is
// a DNS lookup, however many a request brings. A send of several hundred
// invoices fits, and answers are cached per domain, so this only stops a script.
const limiter = createTokenRateLimiter({ max: 300, windowMs: 60_000 })

/**
 * GET /api/invoices/email-domain?domain=example.se&domain=example.com
 *
 * Whether the domains of a send's recipients receive e-mail at all, for the
 * send dialogs and the customer form: `{ data: { domains: [{ domain, status }] } }`
 * in the order asked, status ok, no_mail (no MX and no address, NXDOMAIN or
 * the null MX) or unknown (DNS did not answer clearly, or the text is no
 * domain). All are asked at the same time, so a batch takes no longer than
 * one. A warning only: nothing is ever refused on it. The caller sends the
 * domain, never the address.
 */
export const GET = withRouteContext('invoice.email_domain_check', async (request, { user, log, requestId }) => {
  const query = RecipientDomainQuerySchema.safeParse({ domain: new URL(request.url).searchParams.getAll('domain') })
  if (!query.success) {
    return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { issues: query.error.issues.map((issue) => issue.message) } })
  }

  const domains = query.data.domain.map((asked) => ({ asked, domain: recipientDomainOf(asked) }))
  if (domains.every(({ domain }) => domain === null)) {
    throw fieldValidationError('Invalid domain', [
      { field: 'domain', en: 'is not a domain that can receive mail', sv: 'Ange en giltig domän, till exempel exempel.se.' },
    ])
  }
  if (!limiter.allow(user.id, domains.filter(({ domain }) => domain !== null).length)) {
    throw codedRefusal('RATE_LIMITED', 'Too many domain checks: wait a minute and try again.')
  }

  const checks = await Promise.all(
    domains.map(({ asked, domain }): RecipientDomainCheck | Promise<RecipientDomainCheck> =>
      domain === null ? { domain: asked, status: 'unknown' } : checkRecipientDomain(domain),
    ),
  )
  return NextResponse.json({ data: { domains: checks } })
})
