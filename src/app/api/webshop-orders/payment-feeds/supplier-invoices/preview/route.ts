import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { previewSupplierInvoiceHandoff } from '@/lib/webshop-orders/payment-feeds/handoffs'
import { PaymentFeedHandoffBodySchema } from '@/lib/webshop-orders/payment-feeds/schemas'

/**
 * Which of the selected supplier invoices can be handed over to a connected
 * payment provider, where each would be paid, and why the others can not.
 * Reads only. Rules in lib/webshop-orders/payment-feeds/handoffs.ts.
 */
export const POST = withRouteContext(
  'payment_feeds.supplier_invoices.preview',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const body = await validateBody(request, PaymentFeedHandoffBodySchema, { log, operation: 'payment_feeds.supplier_invoices.preview' })
    if (!body.success) return body.response
    const outcome = await previewSupplierInvoiceHandoff({ supabase, companyId, userId: user.id, log }, body.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
