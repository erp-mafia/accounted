import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { sessionFailureResponse } from '@/lib/operations/session'
import { sendForAttestAgain } from '@/lib/supplier-invoices/attest-take-back'

/**
 * POST /api/supplier-invoices/:id/resubmit: send an invoice an attester
 * rejected for attest again (lib/supplier-invoices/attest-take-back.ts).
 *
 * No requireWrite: whoever rejected it may be a viewer the attest policy
 * names, and takes back their own no here. Anyone else must keep the books,
 * which the service checks.
 */
export const POST = withRouteContext(
  'supplier_invoice.resubmit',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const outcome = await sendForAttestAgain({ supabase, companyId, userId: user.id, log }, { invoiceId: id })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { uuidParams: { id: 'SI_NOT_FOUND' } },
)
