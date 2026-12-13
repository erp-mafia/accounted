import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { bolagetGateResponse, callerIsCompanyAdmin, operationContext } from '@/lib/bolaget/session'
import { loadK10Year } from '@/lib/bolaget/owner-tax/k10'
import { ku20StatusForMember, loadKu20Status } from '@/lib/bolaget/owner-tax/ku20'
import { loadBoardLoansNote, loadOwnerLoansView, specialList } from '@/lib/bolaget/owner-tax/loans-view'
import { loadRegisterParties } from '@/lib/bolaget/people'
import { readIncomeYear } from './year'

/** The räkenskapsår that ends in the year (its first day and balance day), else the calendar year. */
async function fiscalYearEndingIn(ctx: Parameters<typeof operationContext>[0], year: number): Promise<{ start: string; end: string }> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', ctx.companyId)
    .gte('period_end', `${year}-01-01`)
    .lte('period_end', `${year}-12-31`)
    .order('period_end', { ascending: false })
    .limit(1)
  if (error) throw new Error(`fiscal_periods read failed: ${error.message}`)
  const period = ((data ?? []) as Array<{ period_start: string | null; period_end: string }>)[0]
  return period ? { start: period.period_start ?? `${year}-01-01`, end: period.period_end } : { start: `${year}-01-01`, end: `${year}-12-31` }
}

/**
 * GET /api/bolaget/owner-tax?year=YYYY: the Ägarskatt och närstående page's
 * data for an inkomstår: the K10 underlag per delägare, the owner loan
 * register (reconciled today), the 21:10 special list and the ÅRL 5:18
 * note of the year, the KU20 status, and whether the caller may download
 * KU20 and the K10 SRU files (an owner or admin: the files carry
 * personnummer). Names and masked identities only; where a KU20 recipient
 * lives goes to an owner or admin only (ku20StatusForMember), like the
 * address in the share register.
 *
 * ku20_people: each KU20 recipient's name, masked identity, postal address
 * and masked foreign TIN, for an owner or admin only (empty for others), so
 * the page completes the particulars of every lender, also one the aktiebok
 * does not name.
 */
export const GET = withRouteContext('bolaget.owner_tax_get', async (request, ctx) => {
  const gate = await bolagetGateResponse(ctx)
  if (gate) return gate
  const year = readIncomeYear(request)
  if (year === null) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
  const op = operationContext(ctx)
  const fiscalYear = await fiscalYearEndingIn(ctx, year)
  const [k10, loans, ku20, boardNote, isAdmin] = await Promise.all([
    loadK10Year(op, year),
    loadOwnerLoansView(op),
    loadKu20Status(op, year),
    loadBoardLoansNote(op, fiscalYear.end, fiscalYear.start),
    callerIsCompanyAdmin(ctx.supabase, ctx.user.id, ctx.companyId),
  ])
  const ku20People = isAdmin ? [...(await loadRegisterParties(ctx.companyId, ku20.recipients.map((r) => r.party_id))).values()] : []
  return NextResponse.json({
    data: {
      year,
      k10,
      loans,
      special_list: specialList(loans, year),
      ku20: isAdmin ? ku20 : ku20StatusForMember(ku20),
      ku20_people: ku20People,
      board_note: boardNote,
      can_download_ku20: isAdmin,
      can_download_k10_sru: isAdmin,
    },
  })
})
