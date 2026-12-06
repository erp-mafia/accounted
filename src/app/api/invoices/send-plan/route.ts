import { NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadBulkSendCompanyFacts, loadBulkSendInvoiceFacts } from '@/lib/invoices/bulk-send-facts'
import { planBulkSend } from '@/lib/invoices/bulk-send-plan'
import { BULK_SEND_PLAN_MAX_IDS } from '@/lib/invoices/bulk-send-steps'
import { createServiceClient } from '@/lib/supabase/server'

const IdsSchema = z.array(z.uuid()).min(1).max(BULK_SEND_PLAN_MAX_IDS)

/**
 * GET /api/invoices/send-plan?ids=<uuid>,<uuid>,...
 *
 * How the invoice list's "Bokför och skicka" would send each ticked invoice:
 * one step per id, in the order given, each the way the invoice editor would
 * send it (the customer's Skickas som, then the company's send order, then
 * e-post) or left out with the reason (lib/invoices/bulk-send-plan.ts). A read:
 * nothing is numbered, issued or sent. The list then sends each step through
 * the invoice's own send route, which checks everything again.
 */
export const GET = withRouteContext('invoice.send_plan', async (request, { supabase, companyId, log, requestId }) => {
  const raw = new URL(request.url).searchParams.get('ids') ?? ''
  const parsed = IdsSchema.safeParse(raw.split(',').filter(Boolean))
  if (!parsed.success) {
    return privateNoStore(
      errorResponseFromCode('VALIDATION_ERROR', log, {
        requestId,
        details: { field: 'ids', max: BULK_SEND_PLAN_MAX_IDS },
      }),
    )
  }
  const ids = [...new Set(parsed.data)]

  const company = await loadBulkSendCompanyFacts({ supabase, service: createServiceClient(), companyId, log })
  const invoices = await loadBulkSendInvoiceFacts(supabase, companyId, ids)
  return privateNoStore(NextResponse.json({ data: { steps: planBulkSend(ids, invoices, company) } }))
})
