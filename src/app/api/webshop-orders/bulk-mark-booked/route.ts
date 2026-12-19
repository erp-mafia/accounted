import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { BulkMarkWebshopOrdersBookedSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import {
  markLinkRefusal,
  markOrderBooked,
  type MarkCandidate,
} from '@/lib/webshop-orders/mark-booked'
import {
  failureFromCode,
  failureFromError,
  type BulkOrderFailure,
} from '@/lib/webshop-orders/bulk-failure'

interface BulkMarkOrderResult {
  order_id: string
  order_number: string | null
  success: boolean
  already_marked?: boolean
  error?: BulkOrderFailure
}

/**
 * POST /api/webshop-orders/bulk-mark-booked
 *
 * Mark N selected webshop order/refund rows as already booked OUTSIDE the
 * integration, e.g. a store's register sales that a Z report booked: each
 * row leaves Att bokföra by the rules of the single mark
 * (lib/webshop-orders/mark-booked.ts) and no verifikat is created. An
 * optional journal_entry_id names the one posted verifikat that covers them
 * all; a reference that does not hold marks nothing.
 *
 * Partial failure is reported per order, as in the bulk booking: a row booked
 * or invoiced meanwhile never stops the rest. Sending the same request again
 * is safe, since a row already marked answers success.
 */
export const POST = withRouteContext(
  'webshop_order.bulk_mark_booked',
  async (request, { supabase, user, companyId, log, requestId }) => {
    const validation = await validateBody(request, BulkMarkWebshopOrdersBookedSchema)
    if (!validation.success) return validation.response
    const journalEntryId = validation.data.journal_entry_id ?? null
    // Dedupe but keep the caller's order for the result list.
    const ids = [...new Set(validation.data.order_ids)]

    const { data: orders, error: fetchError } = await supabase
      .from('webshop_orders')
      .select('id, order_number, row_type, status, refunded_total, journal_entry_id, invoice_id, manually_booked_at, manually_voided, hidden_at, legacy_transaction_id')
      .in('id', ids)
      .eq('company_id', companyId)
    if (fetchError) return errorResponse(fetchError, log, { requestId })
    const orderById = new Map(((orders ?? []) as MarkCandidate[]).map((o) => [o.id, o]))
    if (orderById.size === 0) {
      return errorResponseFromCode('WEBSHOP_ORDER_NOT_FOUND', log, { requestId })
    }

    if (journalEntryId) {
      try {
        const refusal = await markLinkRefusal(supabase, companyId, journalEntryId)
        if (refusal) {
          return errorResponseFromCode(refusal.code, log, { requestId, details: refusal.details })
        }
      } catch (error) {
        return errorResponse(error, log, { requestId })
      }
    }

    const mark = { companyId, userId: user.id, markedAt: new Date().toISOString() }
    const results: BulkMarkOrderResult[] = []
    for (const id of ids) {
      const order = orderById.get(id)
      if (!order) {
        results.push({
          order_id: id,
          order_number: null,
          success: false,
          error: failureFromCode('WEBSHOP_ORDER_NOT_FOUND'),
        })
        continue
      }
      const row = { order_id: id, order_number: order.order_number }
      try {
        const outcome = await markOrderBooked(supabase, mark, order, journalEntryId)
        results.push(
          outcome.ok
            ? { ...row, success: true, ...(outcome.alreadyMarked ? { already_marked: true } : {}) }
            : { ...row, success: false, error: failureFromCode(outcome.refusal.code, outcome.refusal.details) },
        )
      } catch (error) {
        // This order's write failed; the others are their own writes.
        log.error('bulk mark: one order failed', error, { orderId: id })
        results.push({ ...row, success: false, error: failureFromError(error, 'INTERNAL_ERROR') })
      }
    }

    const markedCount = results.filter((r) => r.success).length
    return NextResponse.json({
      data: { results, marked_count: markedCount, failed_count: results.length - markedCount },
      success: true,
    })
  },
  { requireWrite: true },
)
