import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { PRIVATE_NO_STORE_HEADERS, privateNoStore } from '@/lib/api/private-no-store'
import { contentDisposition } from '@/lib/api/content-disposition'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadOrderConfirmation, renderOrderConfirmationPdf } from '@/lib/sales-orders/order-confirmation'
import { serviceFailureResponse } from '@/lib/sales-orders/respond'

/**
 * GET /api/sales-orders/[id]/confirmation/pdf: the order confirmation as a
 * PDF, rendered from the order as it is now. `?disposition=inline` opens it
 * in the browser; anything else downloads it.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'sales_order.confirmation_pdf',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const loaded = await loadOrderConfirmation(supabase, companyId, id)
    if (!loaded.ok) return privateNoStore(serviceFailureResponse(loaded, log, requestId))

    try {
      const { buffer, filename } = await renderOrderConfirmationPdf(supabase, companyId, loaded.confirmation)
      const inline = new URL(request.url).searchParams.get('disposition') === 'inline'
      return new NextResponse(new Uint8Array(buffer), {
        headers: {
          ...PRIVATE_NO_STORE_HEADERS,
          'Content-Type': 'application/pdf',
          'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', filename),
          'Content-Length': buffer.length.toString(),
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (err) {
      log.error('order confirmation PDF render failed', err as Error, { orderId: id })
      return privateNoStore(errorResponseFromCode('SALES_ORDER_CONFIRMATION_PDF_FAILED', log, { requestId }))
    }
  },
  { uuidParams: { id: 'SALES_ORDER_NOT_FOUND' } },
)
