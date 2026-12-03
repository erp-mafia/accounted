import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { RecipientDomainQuerySchema } from '@/lib/api/schemas'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { codedRefusal, fieldValidationError } from '@/lib/errors/refusal'
import { checkRecipientDomain, recipientDomainOf } from '@/lib/email/recipient-domain'

// Per person, process-local like the other lookup limiters. The send dialog
// asks once per recipient domain and the customer form once per edit, and
// answers are cached per domain, so this only stops a script.
const limiter = createTokenRateLimiter({ max: 60, windowMs: 60_000 })

/**
 * GET /api/invoices/email-domain?domain=example.se
 *
 * Whether the domain of an invoice recipient receives e-mail at all, for the
 * send dialog and the customer form: `{ data: { domain, status } }`, status
 * ok, no_mail (no MX and no address, NXDOMAIN or the null MX) or unknown
 * (DNS did not answer clearly). A warning only: nothing is ever refused on
 * it. The caller sends the domain, never the address.
 */
export const GET = withRouteContext('invoice.email_domain_check', async (request, { user }) => {
  const query = validateQuery(request, RecipientDomainQuerySchema)
  if (!query.success) return query.response

  const domain = recipientDomainOf(query.data.domain)
  if (!domain) {
    throw fieldValidationError('Invalid domain', [
      { field: 'domain', en: 'is not a domain that can receive mail', sv: 'Ange en giltig domän, till exempel exempel.se.' },
    ])
  }
  if (!limiter.allow(user.id)) {
    throw codedRefusal('RATE_LIMITED', 'Too many domain checks: wait a minute and try again.')
  }

  const check = await checkRecipientDomain(domain)
  return NextResponse.json({ data: check })
})
