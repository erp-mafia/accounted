import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { PRIVATE_NO_STORE_HEADERS, privateNoStore } from '@/lib/api/private-no-store'
import { loadOrderConfirmation, orderConfirmationEmailText } from '@/lib/sales-orders/order-confirmation'
import { serviceFailureResponse } from '@/lib/sales-orders/respond'

/**
 * GET /api/sales-orders/[id]/confirmation/preview-email: the subject and
 * message the order confirmation is emailed with, for its send dialog. It
 * refuses what the send and the PDF refuse about the order itself, so the
 * dialog says why before anyone presses send.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'sales_order.confirmation_preview_email',
  async (_request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const loaded = await loadOrderConfirmation(supabase, companyId, id)
    if (!loaded.ok) return privateNoStore(serviceFailureResponse(loaded, log, requestId))
    return NextResponse.json(
      { data: orderConfirmationEmailText(loaded.confirmation, user.email) },
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  },
  { uuidParams: { id: 'SALES_ORDER_NOT_FOUND' } },
)
