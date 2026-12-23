import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { loadOwnerDebtView } from '@/lib/owner-debt/view'

/**
 * GET /api/owner-debt?through=YYYY-MM-DD: the Ägarskuld page. The owner
 * accounts and balances, every kontoförd-ränta period as booked and as it
 * should have been, the correction still to book, and the period a new
 * credit through `through` (default today) would book. Books nothing.
 */
export const GET = withRouteContext('owner_debt.get', async (request, ctx) => {
  const today = todayIsoStockholm()
  const through = new URL(request.url).searchParams.get('through') || today
  if (!isSaneDateString(through)) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
  const view = await loadOwnerDebtView(ctx.supabase, ctx.companyId, through, today)
  return NextResponse.json({ data: view })
})
