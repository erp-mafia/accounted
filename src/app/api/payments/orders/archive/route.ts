import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { createServiceClient } from '@/lib/supabase/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

const Schema = z.object({ order_ids: z.array(z.uuid()).min(1).max(200) }).strict()

/** Remove only confirmed-cancelled orders from the worklist; preserve all history. */
export const POST = withRouteContext('payment_orders.archive', async (request, ctx) => {
  const parsed = await validateBody(request, Schema)
  if (!parsed.success) return parsed.response
  const { data, error } = await createServiceClient().rpc('archive_cancelled_payment_orders', {
    p_company_id: ctx.companyId, p_user_id: ctx.user.id, p_order_ids: parsed.data.order_ids,
  })
  if (error) throw error
  if (!data?.ok) {
    const codes: Record<string, string> = { forbidden: 'FORBIDDEN', invalid_payload: 'VALIDATION_ERROR',
      not_found: 'PAYMENT_ORDER_NOT_FOUND', wrong_status: 'PAYMENT_ORDER_NOT_ARCHIVABLE' }
    return errorResponseFromCode(codes[data?.code] ?? 'INTERNAL_ERROR', ctx.log)
  }
  return NextResponse.json({ data: { archived: data.archived } })
}, { requireWrite: true })
