import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { agmDecisionBooking } from '@/lib/bokslut/arsredovisning/agm-decision-booking'

/**
 * GET /api/bookkeeping/fiscal-periods/:id/arsredovisning/agm-decision-booking
 *
 * Whether the årsstämma's decision on the year's result is booked, for the
 * row "Bokför stämmans beslut" of Lämna in. `data` is null while no årsstämma
 * is recorded for the year.
 */
export const GET = withRouteContext(
  'period.arsredovisning_agm_decision_booking',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    try {
      const { data: period, error } = await supabase
        .from('fiscal_periods')
        .select('id')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()
      // A read that failed says nothing about the period: thrown, it answers 500, not 404.
      if (error) throw error
      if (!period) return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      return NextResponse.json({ data: await agmDecisionBooking(supabase, companyId, id) })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
