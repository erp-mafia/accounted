import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { withdrawSupplierInvoiceAttest } from '@/lib/supplier-invoices/attest-take-back'

/**
 * POST /api/supplier-invoices/:id/unapprove: take back your own attest while
 * the invoice is unpaid and no payment of it is under way
 * (lib/supplier-invoices/attest-take-back.ts). What is booked stays booked.
 *
 * No requireWrite, as on approve: a viewer the attest policy names takes back
 * what they gave. The database refuses anyone without a yes of their own.
 */
export const POST = withRouteContext(
  'supplier_invoice.unapprove',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const outcome = await withdrawSupplierInvoiceAttest({ supabase, companyId, userId: user.id, log }, { invoiceId: id })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { uuidParams: { id: 'SI_NOT_FOUND' } },
)
