import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { undoSorterLink } from '@/lib/operations/inbox-sort'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * POST /api/inkorg/items/:id/unlink
 *
 * Ångra on a Gjort row the inflow sorter wrote: a reminder or a copy it
 * linked to its supplier invoice by itself (lib/operations/inbox-sort.ts) is
 * unlinked and put back in Inkommande and Att göra, as the person's own
 * decision, which the sorter never overrides. Nothing was booked by the link,
 * so nothing is unbooked.
 *
 * Body: supplier_invoice_id, the invoice the row says it is linked to: the
 * link is undone only while it still names that invoice.
 *
 * Answers 200 { data: { id, unlinked: true } }; 400 for a body that is not
 * that; 404 INBOX_ITEM_NOT_FOUND when the company has no item under the id
 * linked so. A viewer is refused.
 */
const UnlinkSchema = z.object({
  supplier_invoice_id: z.uuid(),
})

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'inkorg.unlink_sorted',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, UnlinkSchema, { log, operation: 'inkorg.unlink_sorted' })
    if (!validation.success) return validation.response

    const outcome = await undoSorterLink({ supabase, companyId, userId: user.id, log }, id, validation.data.supplier_invoice_id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'INBOX_ITEM_NOT_FOUND' } },
)
