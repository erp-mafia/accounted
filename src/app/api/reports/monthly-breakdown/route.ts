import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { withRouteContext } from '@/lib/api/with-route-context'
import { NextResponse } from 'next/server'
import { generateMonthlyBreakdown } from '@/lib/reports/monthly-breakdown'
import { parseDimensionSelectionParams } from '@/lib/reports/dimension-filter'
import { toError } from '@/lib/errors/to-error'

export const GET = withRouteContext('report.monthly_breakdown', async (request, { supabase, companyId, log, requestId }) => {
  const { searchParams } = new URL(request.url)
  const periodId = searchParams.get('period_id')

  if (!periodId) {
    return NextResponse.json({ error: 'period_id is required' }, { status: 400 })
  }

  const dimFilter = parseDimensionSelectionParams(searchParams)
  if (!dimFilter.ok) {
    return NextResponse.json({ error: dimFilter.error }, { status: 400 })
  }

  try {
    const data = await generateMonthlyBreakdown(supabase, companyId, periodId, {
      dimensions: dimFilter.dimensions,
    })
    return NextResponse.json({ data })
  } catch (err) {
    // The period is not the active company's (a page still holding the
    // previous company's year after a company switch): a stale request.
    if ((err as { code?: unknown } | null)?.code === 'PERIOD_NOT_FOUND') {
      return errorResponseFromCode('PERIOD_NOT_FOUND', log.child({ periodId }), { requestId })
    }
    log.error('monthly breakdown failed', toError(err))
    return NextResponse.json({ error: 'Failed to generate monthly breakdown' }, { status: 500 })
  }
})
