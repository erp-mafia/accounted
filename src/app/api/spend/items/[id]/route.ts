import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { SpendItemQuerySchema } from '@/lib/spend/schemas'
import { getSpendItem } from '@/lib/spend/service'

/**
 * One spend expense: the model, the reasons it waits for, and the
 * verifikat it books as. Representation is proposed with the head count and
 * the meal the query names, as the person sets them before booking. Rules in
 * lib/spend/service.ts, shared with the operation spend.item-get.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'spend.item.get',
  async (request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const { id } = await params
    const query = validateQuery(request, SpendItemQuerySchema, { log, operation: 'spend.item.get' })
    if (!query.success) return query.response
    const outcome = await getSpendItem({ supabase, companyId: companyId!, userId: user.id, log }, { item_id: id, ...query.data })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: a read')
    return NextResponse.json({ data: outcome.data })
  },
  { uuidParams: { id: 'SPEND_ITEM_NOT_FOUND' } },
)
