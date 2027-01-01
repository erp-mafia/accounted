import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { issueSelfBillingDraft } from '@/lib/supplier-invoices/self-billing/drafts'

/**
 * POST /api/supplier-invoices/self-billing-drafts/[id]/issue: Utfärda
 * (#4105). The draft is registered as a supplier invoice the way a direct
 * registration is: its number from the self-billing series, the verifikat,
 * the archived document. A second click while it runs answers 409.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.self_billing_drafts.issue',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await issueSelfBillingDraft({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    const warnings = (outcome.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
    return NextResponse.json({ data: outcome.data, warnings })
  },
  { requireWrite: true, uuidParams: { id: 'SI_SELF_BILL_DRAFT_NOT_FOUND' } },
)
