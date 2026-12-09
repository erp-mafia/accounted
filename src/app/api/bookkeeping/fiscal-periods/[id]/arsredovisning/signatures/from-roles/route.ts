import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { slotsOnRoster } from '@/lib/bokslut/arsredovisning/signature-service'
import {
  addArsredovisningSignatory,
  listArsredovisningSignatories,
} from '@/lib/bokslut/arsredovisning/workflow-service'
import { loadRoles } from '@/lib/bolaget/roles'
import { rosterFromRoles } from '@/lib/bolaget/roster'
import { bolagetGate } from '@/lib/bolaget/gate'
import { bolagetGateResponse, operationContext } from '@/lib/bolaget/session'

/**
 * The board members and VD in office not yet on the roster the next lock
 * binds. The roster is read as v1 reads it (listArsredovisningSignatories), so a period
 * that is not the company's answers PERIOD_NOT_FOUND, not someone to add.
 */
async function candidates(ctx: Parameters<typeof operationContext>[0], periodId: string) {
  const context = operationContext(ctx)
  const [roles, roster] = await Promise.all([loadRoles(context, null), listArsredovisningSignatories(context, periodId)])
  if (!roster.ok) return roster
  if (roster.dryRun) return { ok: false as const, code: 'INTERNAL_ERROR' }
  // Against the roster the next lock binds, as the add door checks it: after
  // a lock that is the locked version's slots, so the board it already holds
  // is not offered again.
  return { ok: true as const, candidates: rosterFromRoles(roles, slotsOnRoster(roster.data)) }
}

/**
 * GET /api/bookkeeping/fiscal-periods/{id}/arsredovisning/signatures/from-roles:
 * the board members and VD in office (Styrelse och firmateckning) who are
 * not yet on the signer roster. Outside the Bolaget rollout there is no
 * register to read, so nobody is missing: an empty list. The årsredovisning
 * page asks on every load and after every signer change, and as a 404 that
 * was 120 failed requests a week (2026-11). The POST below still refuses.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'period.arsredovisning_signatures_from_roles',
  async (_request, ctx, { params }) => {
    const { id } = await params
    if (await bolagetGate(ctx.supabase, ctx.companyId, 'registers')) return NextResponse.json({ data: { candidates: [] } })
    const found = await candidates(ctx, id)
    if (!found.ok) return sessionFailureResponse(found, ctx.log, ctx.requestId)
    return NextResponse.json({ data: { candidates: found.candidates } })
  },
  { uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)

/** POST: add them to the roster ("Hämta från styrelsen"), each through the roster's own rules. */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'period.arsredovisning_signatures_from_roles_add',
  async (_request, ctx, { params }) => {
    const { id } = await params
    const gate = await bolagetGateResponse(ctx, 'registers')
    if (gate) return gate
    const found = await candidates(ctx, id)
    if (!found.ok) return sessionFailureResponse(found, ctx.log, ctx.requestId)
    const added = []
    for (const candidate of found.candidates) {
      const outcome = await addArsredovisningSignatory(operationContext(ctx), id, candidate, { dryRun: false })
      if (!outcome.ok) {
        if (outcome.code === 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS') continue
        return sessionFailureResponse(outcome, ctx.log, ctx.requestId)
      }
      if (!outcome.dryRun) added.push(outcome.data)
    }
    return NextResponse.json({ data: { added } })
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
