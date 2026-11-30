import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { VoucherSeriesSummaryQuerySchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readVoucherSeriesSummary } from '@/lib/core/bookkeeping/voucher-series-summary'

/**
 * GET /api/bookkeeping/voucher-series-summary?fiscal_period_id=
 *
 * What the verifikat list's series line says about one räkenskapsår: each
 * series' first and last number, how many gaps the year's series have, and
 * how many booked verifikat no person booked (lib/bookkeeping/
 * voucher-series-sentence.ts). Read-only. A year that is not the company's
 * answers 404; a failed read answers 500, never an empty summary.
 */
export const GET = withRouteContext('voucher_series_summary.get', async (request, ctx) => {
  const { supabase, companyId, log, requestId } = ctx

  const validation = validateQuery(request, VoucherSeriesSummaryQuerySchema, {
    log,
    operation: 'voucher_series_summary.get',
  })
  if (!validation.success) return validation.response
  const { fiscal_period_id } = validation.data

  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('id', fiscal_period_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (periodError) return errorResponse(periodError, log, { requestId })
  if (!period) return errorResponseFromCode('NOT_FOUND', log, { requestId, details: { resource: 'fiscal_period' } })

  try {
    const summary = await readVoucherSeriesSummary(supabase, companyId, fiscal_period_id)
    return NextResponse.json({ data: summary })
  } catch (err) {
    return errorResponse(err, log, { requestId })
  }
})
