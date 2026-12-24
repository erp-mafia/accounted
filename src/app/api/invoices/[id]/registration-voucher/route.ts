import { NextResponse } from 'next/server'
import { LinkRegistrationVoucherSchema } from '@/lib/api/schemas'
import { validateBody } from '@/lib/api/validate'
import { withRouteContext } from '@/lib/api/with-route-context'
import { invoiceBookedVouchers, linkInvoiceToBookedVoucher } from '@/lib/invoices/link-booked-invoice'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * /api/invoices/[id]/registration-voucher
 *
 * "Koppla till verifikat" on an unbooked customer invoice: GET offers the posted
 * verifikat that may already book it, POST { journal_entry_id } links it to
 * one, in place of Bokför. No verifikat is created or changed. The rules live
 * in lib/invoices/link-booked-invoice.ts, and judge a verifikat as
 * gnubok_register_booked_invoice does.
 */
export const GET = withRouteContext(
  'invoice.registration_vouchers',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    const outcome = await invoiceBookedVouchers(supabase, companyId, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: { candidates: outcome.candidates, more: outcome.more } })
  },
  { uuidParams: { id: 'INVOICE_NOT_FOUND' } },
)

export const POST = withRouteContext(
  'invoice.registration_voucher.link',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, LinkRegistrationVoucherSchema, {
      log,
      operation: 'invoice.registration_voucher.link',
    })
    if (!validation.success) return validation.response

    const outcome = await linkInvoiceToBookedVoucher(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data.journal_entry_id,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: { journal_entry_id: outcome.journalEntryId, voucher: outcome.voucher } })
  },
  { requireWrite: true, uuidParams: { id: 'INVOICE_NOT_FOUND' } },
)
