import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateInvoiceFromWebshopOrderSchema } from '@/lib/api/schemas'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createInvoiceFromWebshopOrder } from '@/lib/invoices/create-from-webshop-order'

/**
 * Convert one webshop order into a pre-filled DRAFT kundfaktura (the Orders
 * page's Skapa faktura). The rules live in lib/invoices/create-from-webshop-order.ts,
 * which the v1 operation webshop-orders.create-invoice calls too.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'webshop_order.create_invoice',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params

    const validation = await validateBody(request, CreateInvoiceFromWebshopOrderSchema)
    if (!validation.success) return validation.response

    const outcome = await createInvoiceFromWebshopOrder(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

    const { invoice, customer, customerVatNumberFilled } = outcome.data
    return NextResponse.json({
      data: invoice,
      invoice_id: invoice.id,
      customer_vat_number_filled: customerVatNumberFilled,
      // Whether the card has a number now, so that the dialog can say when none was put there.
      customer_has_vat_number: Boolean(customer.vat_number?.trim()),
      success: true,
    })
  },
  { requireWrite: true },
)
