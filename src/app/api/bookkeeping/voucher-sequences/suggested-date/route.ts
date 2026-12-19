import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { validateQuery } from '@/lib/api/validate'
import { SuggestedVoucherDateQuerySchema } from '@/lib/api/schemas'
import { readSuggestedVoucherDate } from '@/lib/bookkeeping/suggested-voucher-date'

/**
 * The date a new typed verifikat opens on, and the verifikat it is taken from;
 * `data: null` when today's date is the better one.
 */
export const GET = withRouteContext('voucher_sequence.suggested_date', async (request, ctx) => {
  const { supabase, companyId, log, requestId } = ctx
  const query = validateQuery(request, SuggestedVoucherDateQuerySchema, {
    log,
    operation: 'voucher_sequence.suggested_date',
  })
  if (!query.success) return query.response
  try {
    const data = await readSuggestedVoucherDate(supabase, companyId, {
      series: query.data.series,
      periodId: query.data.period_id,
    })
    return NextResponse.json({ data })
  } catch (error) {
    log.error('suggested voucher date failed', error as Error)
    return errorResponse(error, log, { requestId })
  }
})
