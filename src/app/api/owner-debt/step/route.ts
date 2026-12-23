import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { ownerInterestForAgiPeriod } from '@/lib/owner-debt/agi-step'

/**
 * GET /api/owner-debt/step?date=YYYY-MM-DD: the kontoförd ränta a salary run
 * paid on `date` books before its AGI (lib/owner-debt/agi-step.ts), credited
 * on that date. `enabled` false while Ägarskuld is off. Books nothing.
 */
export const GET = withRouteContext('owner_debt.step', async (request, ctx) => {
  const date = new URL(request.url).searchParams.get('date') ?? ''
  if (!isSaneDateString(date)) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
  const step = await ownerInterestForAgiPeriod(
    ctx.supabase,
    ctx.companyId,
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)),
    todayIsoStockholm(),
    date,
  )
  return NextResponse.json({ data: step })
})
