import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { linkSpendItemToVoucher } from '@/lib/spend/link-entry'
import { SpendLinkVoucherBodySchema } from '@/lib/spend/schemas'

/**
 * Close a spend expense with the verifikat a person booked by hand: the link
 * and who made it are recorded on the expense, and its receipts become the
 * verifikat's underlag. No verifikat changes. Rules in
 * lib/spend/link-entry.ts, shared with the operation spend.item-link-voucher.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'spend.item.link_voucher',
  async (request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const { id } = await params
    const body = await validateBody(request, SpendLinkVoucherBodySchema, { log, operation: 'spend.item.link_voucher' })
    if (!body.success) return body.response
    const opLog = log.child({ itemId: id })
    const outcome = await linkSpendItemToVoucher({ supabase, companyId: companyId!, userId: user.id, log: opLog }, { item_id: id, ...body.data })
    if (!outcome.ok) return sessionFailureResponse(outcome, opLog, requestId)
    if (outcome.dryRun) throw new Error('unreachable: no dry run on the dashboard')
    return NextResponse.json({ data: outcome.data, ...(outcome.warnings ? { warnings: outcome.warnings } : {}) })
  },
  { requireWrite: true, uuidParams: { id: 'SPEND_ITEM_NOT_FOUND' } },
)
