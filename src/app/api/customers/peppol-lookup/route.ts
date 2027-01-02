import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { privateNoStore } from '@/lib/api/private-no-store'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readSandboxFlag, sandboxBlockedResponse } from '@/lib/sandbox/guard'
import { isLegalPersonOrgNumber, normalizeOrgNumber } from '@/lib/invariants/org-number'
import {
  getPeppolTransport,
  getPeppolTransportAvailability,
  isPeppolTransportError,
} from '@/lib/invoices/peppol-transport'

const bodySchema = z.object({ org_number: z.string().trim().min(1).max(32) })

/** One person typing in the customer form: a handful of lookups a minute. */
const LOOKUPS_PER_USER = { maxRequests: 20, windowMs: 60_000 }

/**
 * POST /api/customers/peppol-lookup: is this Swedish organisation number a
 * Peppol participant (0007:<orgnr>)? The customer form's "Sök" next to
 * Peppol-id asks it, through the access point the instance sends with (the
 * same SMP lookup the send makes on commit), so what it answers is what a
 * send would find. A read: nothing is stored, the form fills the field and
 * the user saves it.
 *
 * Answers { data: { reachable, peppol_id, capabilities?, reason_code? } }.
 * A personnummer is refused as the customer Peppol id rule refuses it (a sole
 * trader receives on a GLN, never on 0007).
 */
export const POST = withRouteContext(
  'customer.peppol_lookup',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const parsed = await validateBody(request, bodySchema, { log, operation: 'customer.peppol_lookup' })
    if (!parsed.success) return parsed.response

    const orgNumber = normalizeOrgNumber(parsed.data.org_number)
    if (!orgNumber || !isLegalPersonOrgNumber(orgNumber)) {
      return errorResponseFromCode('VALIDATION_ERROR', log, {
        requestId,
        reason: 'not an organisation number of a legal person',
        messageSv: 'Ange ett giltigt organisationsnummer för ett företag. En enskild firma tar emot e-faktura på ett GLN (0088).',
        messageEn: 'Enter a valid organisation number of a company. A sole trader receives e-invoices on a GLN (0088).',
      })
    }

    // The lookup is a live call to the access point: never from the demo, and
    // not while the flag that says whether this is the demo cannot be read.
    const sandbox = await readSandboxFlag(supabase, companyId!)
    if (sandbox === null) {
      return errorResponseFromCode('TRANSIENT_ERROR', log, { requestId, reason: 'sandbox flag unreadable' })
    }
    if (sandbox) return sandboxBlockedResponse()

    // A limiter store that does not answer does not stop a read this small.
    try {
      const budget = await checkRateLimit({ prefix: 'customers:peppol-lookup', identifier: `${companyId}:${user.id}`, ...LOOKUPS_PER_USER })
      if (!budget.ok) return errorResponseFromCode('RATE_LIMITED', log, { requestId, reason: 'peppol lookups of one user' })
    } catch (err) {
      log.warn('Peppol lookup rate limit unavailable; allowing', { error: (err as Error).message })
    }

    const availability = await getPeppolTransportAvailability()
    const transport = availability.available ? await getPeppolTransport(availability.provider) : null
    if (!transport) {
      return errorResponseFromCode('PEPPOL_TRANSPORT_UNAVAILABLE', log, {
        requestId,
        details: { reason: availability.available ? 'provider_adapter_unavailable' : availability.reason },
      })
    }

    const participant = { scheme: '0007', identifier: orgNumber }
    const peppolId = `0007:${orgNumber}`
    try {
      const lookup = await transport.lookupRecipient(participant)
      return privateNoStore(NextResponse.json({
        data: lookup.reachable
          ? { reachable: true, peppol_id: peppolId, capabilities: lookup.capabilities }
          : { reachable: false, peppol_id: peppolId, reason_code: lookup.reasonCode },
      }))
    } catch (err) {
      if (!isPeppolTransportError(err)) throw err
      return errorResponseFromCode('PEPPOL_LOOKUP_FAILED', log, {
        requestId,
        status: err.retryable ? 502 : 422,
        reason: `lookup failed: ${err.code}`,
        details: { code: err.code },
      })
    }
  },
  // A viewer cannot fill the form the lookup serves, as the registry lookup.
  { requireWrite: true },
)
