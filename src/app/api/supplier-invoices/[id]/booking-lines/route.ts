import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readSupplierInvoiceBookingLines } from '@/lib/supplier-invoices/booking-lines'

/**
 * GET /api/supplier-invoices/[id]/booking-lines
 *
 * The invoice's kontering, debet and kredit per account: the registration
 * verifikat's lines once booked, else the lines "Bokför" would post (the Bokför
 * step's own dry run), else why it books nothing (yet), in that step's own
 * words. Shown on the invoice and on its document in Arkiv. Read only; the
 * rules live in lib/supplier-invoices/booking-lines.ts.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.booking_lines',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const read = await readSupplierInvoiceBookingLines({ supabase, companyId, userId: user.id, log }, id)
    if (!read.ok) return errorResponseFromCode(read.code, log, { requestId })
    return NextResponse.json({ data: read.view })
  },
  { uuidParams: { id: 'SI_NOT_FOUND' } },
)
