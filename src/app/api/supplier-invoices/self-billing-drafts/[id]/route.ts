import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { deleteSelfBillingDraft } from '@/lib/supplier-invoices/self-billing/drafts'

/**
 * DELETE /api/supplier-invoices/self-billing-drafts/[id]: delete a draft
 * (#4105). No number was drawn for it, so the series keeps no gap.
 */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.self_billing_drafts.delete',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await deleteSelfBillingDraft({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ success: true })
  },
  { requireWrite: true, uuidParams: { id: 'SI_SELF_BILL_DRAFT_NOT_FOUND' } },
)
