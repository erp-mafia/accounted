import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { listSelfBillingDrafts } from '@/lib/supplier-invoices/self-billing/drafts'

/**
 * GET /api/supplier-invoices/self-billing-drafts: the självfakturor
 * prepared without a number that wait to be reviewed and issued (#4105),
 * oldest first. The same service as the v1 list.
 */
export const GET = withRouteContext(
  'supplier_invoice.self_billing_drafts.list',
  async (_request, { supabase, companyId, user, log, requestId }) => {
    const outcome = await listSelfBillingDrafts({ supabase, companyId, userId: user.id, log })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: [] })
    return NextResponse.json({ data: outcome.data.drafts })
  },
)
