import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { approvePaymentOrders } from '@/lib/payments/orders/lifecycle'

const ApproveSchema = z.object({
  order_ids: z.array(z.uuid()).min(1).max(100),
  /**
   * The invoices whose account a person checked: required for every order to
   * an account that is new for the supplier or differs from the supplier card.
   */
  confirmed_transfer_digests: z.record(z.uuid(), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  confirmed_payee_invoice_ids: z.array(z.uuid()).max(100).optional(),
  /** The orders without an invoice (a manual payment) whose new account a person checked, by the order's own id. */
  confirmed_payee_order_ids: z.array(z.uuid()).max(100).optional(),
})

/** POST /api/payments/orders/approve: attest draft bank payments (draft -> approved). */
export const POST = withRouteContext(
  'payment_orders.approve',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, ApproveSchema)
    if (!validation.success) return validation.response
    const outcome = await approvePaymentOrders(
      { supabase, companyId, userId: user.id, log },
      {
        orderIds: validation.data.order_ids,
        confirmedPayeeInvoiceIds: validation.data.confirmed_payee_invoice_ids,
        confirmedPayeeOrderIds: validation.data.confirmed_payee_order_ids,
        confirmedTransferDigests: validation.data.confirmed_transfer_digests,
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
