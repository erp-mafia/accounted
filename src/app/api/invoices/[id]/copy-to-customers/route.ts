import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { copyInvoiceToCustomers } from '@/lib/invoices/copy-to-customers'
import { COPY_TO_CUSTOMERS_MAX } from '@/lib/invoices/copy-to-customers-rules'

// A slice of COPY_TO_CUSTOMERS_MAX drafts, each built and inserted in turn.
export const maxDuration = 60

const CopyToCustomersSchema = z.object({
  customer_ids: z.array(z.uuid()).min(1).max(COPY_TO_CUSTOMERS_MAX),
})

/**
 * POST /api/invoices/[id]/copy-to-customers: Skapa för fler kunder on an
 * invoice draft. One unnumbered draft per named customer with the source
 * draft's rows, dates and currency (lib/invoices/copy-to-customers.ts).
 * Nothing is numbered, sent or booked. Partial success: `created` and
 * `failed` side by side, each failure with its reason; 404 or 409 only when
 * the source itself cannot be copied.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.copy_to_customers',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!z.uuid().safeParse(id).success) {
      return errorResponseFromCode('INVOICE_NOT_FOUND', log, { requestId })
    }
    const validation = await validateBody(request, CopyToCustomersSchema, {
      log,
      operation: 'invoice.copy_to_customers',
    })
    if (!validation.success) return validation.response

    const result = await copyInvoiceToCustomers(supabase, {
      companyId,
      userId: user.id,
      invoiceId: id,
      customerIds: validation.data.customer_ids,
      log,
    })
    if (!result.ok) {
      if ('dbError' in result) return errorResponse(result.dbError, log, { requestId })
      return errorResponseFromCode(result.code, log, { requestId, details: result.details })
    }
    return NextResponse.json(
      { data: { created: result.created, failed: result.failed } },
      { status: result.created.length > 0 ? 201 : 200 },
    )
  },
  { requireWrite: true },
)
