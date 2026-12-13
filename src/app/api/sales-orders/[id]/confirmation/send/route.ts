import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { SendOrderConfirmationSchema } from '@/lib/api/schemas'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { guardSandbox } from '@/lib/sandbox/guard'
import { sendOrderConfirmation } from '@/lib/sales-orders/order-confirmation'
import { serviceFailureResponse } from '@/lib/sales-orders/respond'

/**
 * POST /api/sales-orders/[id]/confirmation/send: email the order confirmation
 * to the customer and remember when. Nothing is booked and the order keeps
 * its status. `recorded: false` says the email went out but the time could
 * not be saved on the order.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'sales_order.confirmation_send',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params
    // The sandbox must never deliver a real email to a real customer.
    const blocked = await guardSandbox(supabase, companyId)
    if (blocked) return blocked
    const validation = await validateBody(request, SendOrderConfirmationSchema, {
      log,
      operation: 'sales_order.confirmation_send',
    })
    if (!validation.success) return validation.response

    const result = await sendOrderConfirmation(supabase, {
      companyId,
      orderId: id,
      senderEmail: user.email,
      overrides: { subject: validation.data.email_subject, body: validation.data.email_body },
      log: log.child({ orderId: id }),
    })
    if (!result.ok) return serviceFailureResponse(result, log, requestId)
    return NextResponse.json({ data: result.sent }, { headers: PRIVATE_NO_STORE_HEADERS })
  },
  { requireWrite: true, uuidParams: { id: 'SALES_ORDER_NOT_FOUND' } },
)
