/**
 * PATCH /api/invoice-designs/[id]: change, archive or restore one of the
 * company's invoice looks (owner or admin). lib/invoices/invoice-designs.ts.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { UpdateInvoiceDesignSchema } from '@/lib/api/schemas'
import { updateInvoiceDesign } from '@/lib/invoices/invoice-designs'
import { sessionFailureResponse } from '@/lib/operations/session'

export const PATCH = withRouteContext(
  'invoice_designs.update',
  async (request, { supabase, companyId, user, log, requestId }, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const validation = await validateBody(request, UpdateInvoiceDesignSchema)
    if (!validation.success) return validation.response
    const outcome = await updateInvoiceDesign({ supabase, companyId, userId: user.id, log }, id, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireAdmin: true, uuidParams: { id: 'INVOICE_DESIGN_NOT_FOUND' } },
)
