import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadEInvoiceView } from '@/lib/invoices/e-invoice-view'

/**
 * GET /api/documents/[id]/e-invoice
 * A received Peppol e-invoice whose archived XML is this document, as the
 * document was parsed at receipt (lib/invoices/e-invoice-view.ts): seller,
 * buyer, lines, VAT and totals, for the preview to draw when no PDF came
 * with it. 404 when the document is no received e-invoice of the company.
 */
export const GET = withRouteContext(
  'document.e_invoice',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    try {
      const view = await loadEInvoiceView(ctx.supabase, ctx.companyId, id)
      if (!view) return errorResponseFromCode('DOC_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
      return NextResponse.json({ data: view })
    } catch (err) {
      return errorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
  { uuidParams: { id: 'DOC_NOT_FOUND' } },
)
