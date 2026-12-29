import { NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getCompanyRole } from '@/lib/auth/require-write'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadBulkSendCompanyFacts, loadBulkSendInvoiceFacts } from '@/lib/invoices/bulk-send-facts'
import { planBulkSend } from '@/lib/invoices/bulk-send-plan'
import { mailDomainsShownTo } from '@/lib/invoices/email-recipients'
import { BULK_SEND_PLAN_MAX_IDS } from '@/lib/invoices/bulk-send-steps'
import { createServiceClient } from '@/lib/supabase/server'

const QuerySchema = z.object({
  ids: z.array(z.uuid()).min(1).max(BULK_SEND_PLAN_MAX_IDS),
  /** E-fakturor the batch's earlier slices planned, counted against the month's sends left. */
  peppol_planned: z.coerce.number().int().min(0).default(0),
})

/**
 * GET /api/invoices/send-plan?ids=<uuid>,<uuid>,...&peppol_planned=<n>
 *
 * How the invoice list's send ("Bokför och skicka", "Skicka") would send each
 * ticked invoice: one step per id, in the order given, each the way the
 * invoice editor would send it (the customer's Skickas som, then the
 * company's send order, then e-post), a draft issued on the way and an
 * invoice only marked sent as it stands, or left out with the reason (one
 * already delivered among them, lib/invoices/bulk-send-plan.ts). A read:
 * nothing is numbered, issued or sent. The list then sends each step through
 * the invoice's own send route, which checks everything again.
 *
 * `mail_domains` holds, per invoice, the domains its email would go to, as
 * the person may see them: the dialog asks GET /api/invoices/email-domain
 * about them, so a slow lookup never holds up the plan.
 */
export const GET = withRouteContext(
  'invoice.send_plan',
  async (request, { user, supabase, companyId, role, log, requestId }) => {
    const params = new URL(request.url).searchParams
    const parsed = QuerySchema.safeParse({
      ids: (params.get('ids') ?? '').split(',').filter(Boolean),
      peppol_planned: params.get('peppol_planned') ?? undefined,
    })
    if (!parsed.success) {
      return privateNoStore(
        errorResponseFromCode('VALIDATION_ERROR', log, {
          requestId,
          details: { fields: Object.keys(parsed.error.flatten().fieldErrors), max: BULK_SEND_PLAN_MAX_IDS },
        }),
      )
    }
    const ids = [...new Set(parsed.data.ids)]

    // The ways a role does not reach are left out of its plan (bulk-send-facts.ts).
    const resolved = await getCompanyRole(supabase, user.id, { companyId, role })
    const service = createServiceClient()
    const personRole = resolved.ok ? resolved.role : null
    const company = await loadBulkSendCompanyFacts({ supabase, service, companyId, role: personRole, log })
    const invoices = await loadBulkSendInvoiceFacts(supabase, service, companyId, ids)
    const steps = planBulkSend(ids, invoices, company, { peppolPlanned: parsed.data.peppol_planned })
    const mailDomains = Object.fromEntries(
      invoices.flatMap(({ id, customer }) => (customer ? [[id, mailDomainsShownTo(personRole, company.emailCopies, customer)]] : [])),
    )
    return privateNoStore(NextResponse.json({ data: { steps, mail_domains: mailDomains } }))
  },
)
