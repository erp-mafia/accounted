/**
 * /api/invoice-designs: the company's further invoice looks.
 *
 * GET  : list them; ?include_archived=true for the archived ones too.
 * POST : add one (owner or admin, like the look in the settings).
 *
 * The rules live in lib/invoices/invoice-designs.ts.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { CreateInvoiceDesignSchema, ListInvoiceDesignsQuerySchema } from '@/lib/api/schemas'
import { createInvoiceDesign, listInvoiceDesigns } from '@/lib/invoices/invoice-designs'
import { sessionFailureResponse } from '@/lib/operations/session'

export const GET = withRouteContext('invoice_designs.list', async (request, { supabase, companyId, log, requestId }) => {
  const query = validateQuery(request, ListInvoiceDesignsQuerySchema, { log, operation: 'invoice_designs.list' })
  if (!query.success) return query.response
  const outcome = await listInvoiceDesigns({ supabase, companyId }, query.data)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
})

export const POST = withRouteContext(
  'invoice_designs.create',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, CreateInvoiceDesignSchema)
    if (!validation.success) return validation.response
    const outcome = await createInvoiceDesign({ supabase, companyId, userId: user.id, log }, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data }, { status: 201 })
  },
  { requireAdmin: true },
)
