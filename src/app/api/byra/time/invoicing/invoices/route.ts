import { validateBody } from '@/lib/api/validate'
import { createTimeInvoices } from '@/lib/byra/time/invoicing/create'
import { invoicingScope } from '@/lib/byra/time/invoicing/load'
import { TimeInvoicesSchema } from '@/lib/byra/time/invoicing/schemas'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { createServiceClient } from '@/lib/supabase/server'

// A hundred clients, a few drafts at a time.
export const maxDuration = 120

/**
 * POST /api/byra/time/invoicing/invoices: invoice drafts of the byrå's hours
 * in the firm's own company, one per client named. Answers 201 with every
 * client's outcome (`created`, or `refused` and why): one that cannot be
 * invoiced does not stop the others. Nothing is numbered, booked or sent.
 */
export const POST = byraTimeRoute('byra.time.invoicing.invoices', async (request, ctx) => {
  const validation = await validateBody(request, TimeInvoicesSchema)
  if (!validation.success) return validation.response
  const scope = await invoicingScope(createServiceClient(), ctx.scope)
  if (!scope.ok) return timeWriteResponse(scope, ctx)
  const data = await createTimeInvoices(scope.data, validation.data, { mayCreateCustomer: true, log: ctx.log })
  return timeWriteResponse({ ok: true, data }, ctx, 201)
})
