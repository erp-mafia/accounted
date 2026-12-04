import { withRouteContext } from '@/lib/api/with-route-context'
import { privateNoStore } from '@/lib/api/private-no-store'
import { fileResponse } from '@/lib/api/file-response'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { renderSelfBillingDraftPdf } from '@/lib/supplier-invoices/self-billing/drafts'

/**
 * GET /api/supplier-invoices/self-billing-drafts/[id]/pdf: the draft's
 * preview (#4105), stamped UTKAST, as it would print if issued now.
 * `?disposition=inline` opens it in the browser; anything else downloads it.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.self_billing_drafts.pdf',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    let outcome: Awaited<ReturnType<typeof renderSelfBillingDraftPdf>>
    try {
      outcome = await renderSelfBillingDraftPdf({ supabase, companyId, userId: user.id, log }, id)
    } catch (err) {
      log.error('self-billing draft PDF render failed', err as Error, { requestId, draftId: id })
      return privateNoStore(errorResponseFromCode('SI_SELF_BILL_DOCUMENT_UNAVAILABLE', log, { requestId }))
    }
    if (!outcome.ok) return privateNoStore(sessionFailureResponse(outcome, log, requestId))
    const inline = new URL(request.url).searchParams.get('disposition') === 'inline'
    return fileResponse(new Uint8Array(outcome.buffer), {
      filename: outcome.filename,
      contentType: 'application/pdf',
      disposition: inline ? 'inline' : 'attachment',
      cacheControl: 'private, no-store',
      headers: { 'Content-Length': String(outcome.buffer.length), 'X-Content-Type-Options': 'nosniff' },
    })
  },
  { uuidParams: { id: 'SI_SELF_BILL_DRAFT_NOT_FOUND' } },
)
