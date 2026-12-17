import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { setTaskHandled } from '@/lib/operations/inbox-sort'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * POST /api/inkorg/items/:id/handled
 *
 * Klar on a Hantera row in Att göra: a letter the inflow sorter made a task
 * (lib/intake/sorter.ts) is handled, outside the books, and leaves the list
 * for Gjort; who and when are kept on the item. handled: false is its Ångra.
 * Nothing is booked, moved or removed.
 *
 * Body: handled, true or false.
 *
 * Answers 200 { data: { id, handled, handled_at } }, also when the item
 * already stood so; 400 for a body that is not that; 404
 * INBOX_ITEM_NOT_FOUND when the company has no task under the id. A viewer
 * is refused.
 */
const HandledSchema = z.object({
  handled: z.boolean(),
})

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'inkorg.task_handled',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, HandledSchema, { log, operation: 'inkorg.task_handled' })
    if (!validation.success) return validation.response

    const outcome = await setTaskHandled({ supabase, companyId, userId: user.id, log }, id, validation.data.handled)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'INBOX_ITEM_NOT_FOUND' } },
)
