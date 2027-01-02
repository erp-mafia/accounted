import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createServiceClient } from '@/lib/supabase/server'
import { attestInvoiceDocumentResponse } from '@/lib/supplier-invoices/attest-link-route'
import { invoiceAwaitsAttestOf } from '@/lib/supplier-invoices/attest-queue'

/**
 * GET /api/supplier-invoices/attest-queue/document/:id: the supplier's own
 * document of an invoice that waits for the signed-in person's attest. Any
 * other invoice answers 404, one they have already approved included: an
 * attester reads no document of the company's but these.
 */
export const GET = withRouteContext(
  'supplier_invoice.attest_queue.document',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, companyId, log, requestId } = ctx
    const service = createServiceClient()
    if (!(await invoiceAwaitsAttestOf(service, companyId, user.id, id))) {
      return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: 'invoice not waiting for this attester' })
    }
    return attestInvoiceDocumentResponse(service, companyId, id, log, requestId)
  },
  { uuidParams: { id: 'NOT_FOUND' } },
)
