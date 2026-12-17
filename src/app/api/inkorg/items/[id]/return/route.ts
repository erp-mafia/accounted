import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { returnToInbox } from '@/lib/operations/inbox-sort'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * POST /api/inkorg/items/:id/return
 *
 * A person puts an item the inflow sorter took out back in Inkommande
 * (lib/operations/inbox-sort.ts returnToInbox): Ångra on a Gjort row of a
 * reminder or a copy it linked to its supplier invoice, or Lägg i Inkommande
 * on a Hantera row of a task. The person's own decision, which the sorter
 * never overrides. Nothing was booked by the sorter, so nothing is unbooked;
 * the ready proposal to register the item, which the sorter held back, is
 * staged again where it can be.
 *
 * Body: { from: 'link', supplier_invoice_id } (the invoice the row says it
 * is linked to: undone only while it still is) or { from: 'task' }.
 *
 * Answers 200 { data: { id, returned: true, proposal: { staged, reason } } };
 * 400 for a body that is not one of those; 404 INBOX_ITEM_NOT_FOUND when the
 * company has no item under the id that stands so. A viewer is refused.
 */
const ReturnSchema = z.discriminatedUnion('from', [
  z.object({ from: z.literal('link'), supplier_invoice_id: z.uuid() }),
  z.object({ from: z.literal('task') }),
])

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'inkorg.return_sorted',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, ReturnSchema, { log, operation: 'inkorg.return_sorted' })
    if (!validation.success) return validation.response

    const body = validation.data
    const outcome = await returnToInbox(
      { supabase, companyId, userId: user.id, log },
      id,
      body.from === 'link' ? { from: 'link', supplierInvoiceId: body.supplier_invoice_id } : { from: 'task' },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'INBOX_ITEM_NOT_FOUND' } },
)
