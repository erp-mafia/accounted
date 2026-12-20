import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { DismissSupplierSuggestionSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dismissSupplierInvoiceSuggestion } from '@/lib/invoices/dismiss-supplier-suggestion'

/**
 * POST /api/transactions/[id]/dismiss-supplier-suggestion
 *
 * "Avvisa förslaget" in the match dialog: the suggested supplier invoice is
 * not what the bank row paid. Clears the suggestion and keeps the pair from
 * being suggested again; books nothing (lib/invoices/dismiss-supplier-suggestion.ts).
 * `cleared` is false when the row no longer carried that suggestion.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'transaction.dismiss_supplier_suggestion',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, DismissSupplierSuggestionSchema, {
      log,
      operation: 'transaction.dismiss_supplier_suggestion',
    })
    if (!validation.success) return validation.response

    try {
      const outcome = await dismissSupplierInvoiceSuggestion(
        supabase,
        companyId,
        user.id,
        id,
        validation.data.supplier_invoice_id,
      )
      if (!outcome.ok) return errorResponseFromCode(outcome.code, log, { requestId })
      return NextResponse.json({ data: { cleared: outcome.cleared } })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { requireWrite: true, uuidParams: { id: 'TX_CATEGORIZE_TX_NOT_FOUND' } },
)
