import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { AffarContextQuerySchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readAffarContext } from '@/lib/operations/affar-context-access'

/**
 * GET /api/inkorg/context?inbox_item_id=<uuid> | ?transaction_id=<uuid>
 *
 * The affär an opened Inkorg item is, as one context bundle
 * (lib/operations/affar-context.ts): the bank row and where each document
 * came from, how the counterparty was booked before, the saved facts about
 * it, where it stands and what is missing. The same bundle the customer's own
 * AI reads (MCP gnubok_get_affar_context), so the person and every AI see one
 * set of facts. The page reads it after the item and shows "Det här vet vi"
 * from it; the next step stays the Inkorg's own decision.
 *
 * A signed-in member reads every part but the refusals, by the rule both doors
 * follow (lib/operations/affar-context-access.ts). Read only. Answers
 * 200 { data: <the bundle> }; 400 without exactly one id; 404
 * INBOX_ITEM_NOT_FOUND or NOT_FOUND for an id that is not the company's;
 * 409 PACKAGE_OFF for an inbox item while the company's package leaves the
 * inbox out.
 */
export const GET = withRouteContext('inkorg.affar_context', async (request, { supabase, companyId, log, requestId }) => {
  const validation = validateQuery(request, AffarContextQuerySchema, { log, operation: 'inkorg.affar_context' })
  if (!validation.success) return validation.response

  const { inbox_item_id: inboxItemId, transaction_id: transactionId } = validation.data
  const anchor = inboxItemId ? { inboxItemId } : { transactionId: transactionId as string }
  const context = await readAffarContext(supabase, companyId, anchor, null)
  if (!context) return errorResponseFromCode(inboxItemId ? 'INBOX_ITEM_NOT_FOUND' : 'NOT_FOUND', log, { requestId })
  return NextResponse.json({ data: context })
})
