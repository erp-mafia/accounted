import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { SetWebshopOrderHiddenSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { isHideable } from '@/lib/webshop-orders/booking-status'

/**
 * PUT /api/webshop-orders/[id]/hidden
 *
 * Hide one open order or refund row from the Orders page (Dölj, hidden:
 * true), or show it again (Visa igen, hidden: false). A hidden row leaves the
 * to-book set (Att bokföra, the bulk and day bookings) without a verifikat and
 * without the manual mark, and the booking, invoice and mark routes refuse it
 * until it is shown again. The row is never deleted: the store sync would
 * fetch it back, and its writes never touch hidden_at. A row hidden while its
 * store sets the payment method to Bokförs inte här counts as hidden by that
 * setting, so an undone Visa igen is as it was (the database keeps it:
 * webshop_order_follow_payment_method).
 *
 * Only an open row can be hidden (isHideable): one that names a verifikat,
 * links an invoice or carries the mark is refused. The hide is a conditional
 * update, so a booking, invoice or mark that lands between the read and the
 * write wins and the hide is refused. Both directions are idempotent.
 */
export const PUT = withRouteContext<{ params: Promise<{ id: string }> }>(
  'webshop_order.set_hidden',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('WEBSHOP_ORDER_NOT_FOUND', log, { requestId })

    const validation = await validateBody(request, SetWebshopOrderHiddenSchema)
    if (!validation.success) return validation.response
    const { hidden } = validation.data

    const { data: order, error: fetchError } = await supabase
      .from('webshop_orders')
      .select('id, journal_entry_id, invoice_id, manually_booked_at, hidden_at')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (fetchError) {
      log.error('failed to read webshop order before hiding', fetchError, { orderId: id })
      return errorResponse(fetchError, log, { requestId })
    }
    if (!order) return errorResponseFromCode('WEBSHOP_ORDER_NOT_FOUND', log, { requestId })

    if (!hidden) {
      if (order.hidden_at === null) {
        return NextResponse.json({ data: { id, hidden: false, hidden_at: null } })
      }
      const { error: showError } = await supabase
        .from('webshop_orders')
        .update({ hidden_at: null, hidden_by: null })
        .eq('id', id)
        .eq('company_id', companyId)
      if (showError) {
        log.error('failed to show webshop order again', showError, { orderId: id })
        return errorResponse(showError, log, { requestId })
      }
      return NextResponse.json({ data: { id, hidden: false, hidden_at: null } })
    }

    if (order.hidden_at !== null) {
      return NextResponse.json({ data: { id, hidden: true, hidden_at: order.hidden_at } })
    }
    if (!isHideable(order)) {
      return errorResponseFromCode('WEBSHOP_ORDER_NOT_HIDEABLE', log, { requestId })
    }

    const { data: claimed, error: hideError } = await supabase
      .from('webshop_orders')
      .update({ hidden_at: new Date().toISOString(), hidden_by: user.id })
      .eq('id', id)
      .eq('company_id', companyId)
      .is('journal_entry_id', null)
      .is('invoice_id', null)
      .is('manually_booked_at', null)
      .is('hidden_at', null)
      .select('id, hidden_at')
    if (hideError) {
      log.error('failed to hide webshop order', hideError, { orderId: id })
      return errorResponse(hideError, log, { requestId })
    }
    const row = (claimed ?? [])[0] as { id: string; hidden_at: string } | undefined
    if (!row) {
      // Raced: booked, invoiced, marked or hidden since the read.
      return errorResponseFromCode('WEBSHOP_ORDER_HIDE_RACED', log, { requestId })
    }
    return NextResponse.json({ data: { id, hidden: true, hidden_at: row.hidden_at } })
  },
  { requireWrite: true },
)
