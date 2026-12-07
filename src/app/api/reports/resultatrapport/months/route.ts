import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { generateResultatrapportMonths } from '@/lib/reports/resultatrapport-months'
import { parseDimensionSelectionParams } from '@/lib/reports/dimension-filter'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

/**
 * The resultatrapport for the fiscal year with one column per month
 * (lib/reports/resultatrapport-months.ts). Takes the resultatrapport's
 * dimension filter; the window is always the whole year.
 */
export const GET = withRouteContext('report.resultatrapport.months', async (request, { supabase, companyId, log, requestId }) => {
  const { searchParams } = new URL(request.url)
  const periodId = searchParams.get('period_id')

  if (!periodId) {
    return NextResponse.json({ error: 'period_id is required' }, { status: 400 })
  }

  const dimFilter = parseDimensionSelectionParams(searchParams)
  if (!dimFilter.ok) {
    return NextResponse.json({ error: dimFilter.error }, { status: 400 })
  }

  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('id', periodId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (periodError) throw periodError
  // A period_id that is not the active company's (a page still holding the
  // previous company's year right after a company switch) is a stale request.
  if (!period) {
    return errorResponseFromCode('PERIOD_NOT_FOUND', log.child({ periodId }), { requestId })
  }

  try {
    const result = await generateResultatrapportMonths(supabase, companyId, periodId, {
      dimensions: dimFilter.dimensions,
    })
    return NextResponse.json({ data: result })
  } catch (err) {
    log.error('resultatrapport per month generation failed', err as Error, { periodId })
    return NextResponse.json(
      { error: err instanceof Error ? getUserErrorMessage(err) : 'Failed to generate resultatrapport' },
      { status: 500 },
    )
  }
})
