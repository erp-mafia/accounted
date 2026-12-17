import { NextResponse } from 'next/server'
import { generateKassaflodesanalysWithStatement } from '@/lib/reports/kassaflodesanalys'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

export const GET = withRouteContext('report.kassaflodesanalys', async (request, { supabase, companyId, log, requestId }) => {
  const { searchParams } = new URL(request.url)
  const periodId = searchParams.get('period_id')

  if (!periodId) {
    return NextResponse.json({ error: 'period_id is required' }, { status: 400 })
  }

  try {
    const result = await generateKassaflodesanalysWithStatement(supabase, companyId, periodId, { includePreviousYear: true })
    return NextResponse.json({ data: result })
  } catch (err) {
    // The period is not the active company's (a page still holding the
    // previous company's year after a company switch): a stale request.
    if ((err as { code?: unknown } | null)?.code === 'PERIOD_NOT_FOUND') {
      return errorResponseFromCode('PERIOD_NOT_FOUND', log.child({ periodId }), { requestId })
    }
    return NextResponse.json(
      { error: err instanceof Error ? getUserErrorMessage(err) : 'Failed to generate kassaflödesanalys' },
      { status: 500 }
    )
  }
})
