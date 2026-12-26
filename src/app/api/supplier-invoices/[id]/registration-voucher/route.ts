import { NextResponse } from 'next/server'
import { LinkRegistrationVoucherSchema } from '@/lib/api/schemas'
import { validateBody } from '@/lib/api/validate'
import { withRouteContext } from '@/lib/api/with-route-context'
import { supplierInvoiceBookedVouchers, linkSupplierInvoiceToBookedVoucher } from '@/lib/supplier-invoices/link-booked'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * /api/supplier-invoices/[id]/registration-voucher
 *
 * "Koppla till verifikat" on an unbooked supplier invoice: GET offers the posted
 * verifikat that may already book it, POST { journal_entry_id } links it to
 * one, in place of Bokför. No verifikat is created or changed. The rules live
 * in lib/supplier-invoices/link-booked.ts, and judge a verifikat as
 * gnubok_register_booked_supplier_invoice does.
 */
export const GET = withRouteContext(
  'supplier_invoice.registration_vouchers',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    const outcome = await supplierInvoiceBookedVouchers(supabase, companyId, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: { candidates: outcome.candidates, more: outcome.more } })
  },
  { uuidParams: { id: 'SI_NOT_FOUND' } },
)

export const POST = withRouteContext(
  'supplier_invoice.registration_voucher.link',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, LinkRegistrationVoucherSchema, {
      log,
      operation: 'supplier_invoice.registration_voucher.link',
    })
    if (!validation.success) return validation.response

    const outcome = await linkSupplierInvoiceToBookedVoucher(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data.journal_entry_id,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: { journal_entry_id: outcome.journalEntryId, voucher: outcome.voucher } })
  },
  { requireWrite: true, uuidParams: { id: 'SI_NOT_FOUND' } },
)
