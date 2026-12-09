import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { PurchaseListQuerySchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listPurchases } from '@/lib/bookkeeping/purchase-list'

/**
 * GET /api/bookkeeping/purchases?fiscal_period_id=&kind=&q=&offset=&limit=
 *
 * Alla inköp: a page of every purchase the books hold for one räkenskapsår,
 * whichever way it was booked (lib/bookkeeping/purchase-list.ts), with the
 * filtered set's count and sum and the per-kind counts. Read-only. A year
 * that is not the company's answers 404; a failed read answers 500, never an
 * empty list.
 */
export const GET = withRouteContext('purchase_list.get', async (request, ctx) => {
  const { supabase, companyId, log, requestId } = ctx

  const validation = validateQuery(request, PurchaseListQuerySchema, { log, operation: 'purchase_list.get' })
  if (!validation.success) return validation.response
  const { fiscal_period_id, kind, q, offset, limit } = validation.data

  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end')
    .eq('id', fiscal_period_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (periodError) return errorResponse(periodError, log, { requestId })
  if (!period) return errorResponseFromCode('NOT_FOUND', log, { requestId, details: { resource: 'fiscal_period' } })

  try {
    const list = await listPurchases(supabase, companyId, {
      id: period.id as string,
      start: period.period_start as string,
      end: period.period_end as string,
    }, { kind: kind ?? null, q: q ?? null, offset, limit })
    return NextResponse.json({ data: list })
  } catch (err) {
    return errorResponse(err, log, { requestId })
  }
})
