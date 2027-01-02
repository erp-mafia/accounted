import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { LinkInvoiceToVoucherSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { linkInvoiceToVoucher } from '@/lib/invoices/voucher-matching'

/**
 * POST /api/invoices/[id]/link-to-voucher
 *
 * Marks an invoice as paid by linking an existing posted verifikat whose
 * lines already credit AR (1510). Creates no new journal entry: only an
 * invoice_payments row + invoice status advance.
 *
 * Rejects with LINK_VOUCHER_NO_AR_CREDIT for vouchers that book income
 * directly (e.g. 1930→3001): those require gnubok_correct_entry first.
 *
 * A deferring company's unbooked invoice (defer_invoice_booking) gets its
 * sale booked first by the Bokför step (lib/invoices/sale-first.ts).
 *
 * `amount` states the share of the voucher that is this invoice's when the
 * voucher settles several invoices; the rest of it stays available
 * (`voucher_remaining`). Without it a voucher that has more left than the
 * invoice needs is refused with LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING.
 */
export const POST = withRouteContext(
  'invoice.link_to_voucher',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ invoiceId: id })

    const validation = await validateBody(request, LinkInvoiceToVoucherSchema, {
      log: opLog,
      operation: 'invoice.link_to_voucher',
    })
    if (!validation.success) return validation.response
    const { journal_entry_id, notes, amount } = validation.data

    // Only a faktura carries a receivable to settle: proformas, delivery notes
    // and quotes are refused before the RPC (which validates status, not
    // document type). A missing row falls through to the RPC's own 404.
    const { data: docRow, error: docError } = await supabase
      .from('invoices')
      .select('document_type')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (docError) {
      opLog.error('link-to-voucher: document lookup failed', docError)
      return errorResponse(docError, opLog, { requestId })
    }
    const docType = (docRow as { document_type?: string | null } | null)?.document_type
    if (docType && docType !== 'invoice') {
      return errorResponseFromCode('MATCH_INVOICE_NOT_INVOICE_TYPE', opLog, {
        requestId,
        details: { documentType: docType },
      })
    }

    const outcome = await linkInvoiceToVoucher(supabase, user.id, companyId, {
      invoiceId: id,
      journalEntryId: journal_entry_id,
      notes,
      amount,
    })

    if (!outcome.ok) {
      return errorResponseFromCode(outcome.code, opLog, {
        requestId,
        details: outcome.details,
      })
    }

    return NextResponse.json({
      data: {
        invoice_status: outcome.result.invoiceStatus,
        paid_amount: outcome.result.paidAmount,
        remaining_amount: outcome.result.remainingAmount,
        payment_amount: outcome.result.paymentAmount,
        payment_id: outcome.result.paymentId,
        journal_entry_id: outcome.result.journalEntryId,
        voucher_remaining: outcome.result.voucherRemaining,
        reconciled_transaction_id: outcome.result.reconciledTransactionId,
        // The sale verifikat this link booked first (defer_invoice_booking).
        ...(outcome.result.saleJournalEntryId ? { sale_journal_entry_id: outcome.result.saleJournalEntryId } : {}),
      },
      ...(outcome.warnings?.length
        ? { warnings: outcome.warnings.map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en })) }
        : {}),
    })
  },
  { requireWrite: true },
)
