import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { parseVoucherNumber } from '@/lib/invoices/voucher-label'
import { sessionFailureResponse } from '@/lib/operations/session'
import { listSpendVoucherCandidates } from '@/lib/spend/link-entry'
import { SpendVoucherCandidatesQuerySchema } from '@/lib/spend/schemas'

/**
 * The verifikat booked by hand a spend expense may be linked to: near its
 * date with its amount first, or the one `?voucher=A12` names, at any date.
 * Each passes the rules of the link (lib/spend/link-entry.ts).
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'spend.item.voucher_candidates',
  async (request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const { id } = await params
    const query = validateQuery(request, SpendVoucherCandidatesQuerySchema, { log, operation: 'spend.item.voucher_candidates' })
    if (!query.success) return query.response
    // A typed voucher number is looked up at any date; text that names none finds nothing.
    const text = query.data.voucher?.trim()
    const outcome = await listSpendVoucherCandidates(
      { supabase, companyId: companyId!, userId: user.id, log },
      { item_id: id, ...(text ? { voucher: parseVoucherNumber(text) } : {}) },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) throw new Error('unreachable: a read')
    return NextResponse.json({ data: outcome.data })
  },
  { uuidParams: { id: 'SPEND_ITEM_NOT_FOUND' } },
)
