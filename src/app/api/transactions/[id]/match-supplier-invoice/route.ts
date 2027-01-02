import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { validateBody } from '@/lib/api/validate'
import { MatchSupplierInvoiceSchema } from '@/lib/api/schemas'
import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import { bookSupplierCreditRefund } from '@/lib/invoices/book-supplier-credit-refund'
import type { SupplierInvoice } from '@/types'

/**
 * POST /api/transactions/[id]/match-supplier-invoice
 *
 * Match a negative transaction (expense) to a supplier invoice: a person
 * confirms a suggestion. The booking itself (the booked-row gate, plan,
 * verifikat, ledger update, payment row, link, log, events) is
 * bookSupplierBankMatch, shared with the v1 door, the Inkorg and the debit of
 * a bank payment order. A deferring company's unbooked invoice is booked
 * first there, by the Bokför step. A row that is already booked answers 409
 * MATCH_SI_TX_ALREADY_BOOKED; the dialog then offers to reverse the row's own
 * categorization and resends with storno_existing. A verifikat that already
 * books the payment answers 409 MATCH_SI_POSSIBLE_DUPLICATE; the dialog shows
 * it and "Skapa ny verifikation ändå" resends with force bound to it. A row
 * the bank names as another payment answers 409 BANK_ROW_NAMES_OTHER_PAYMENT;
 * "Matcha ändå" resends with expected_payment_order_id.
 */
export const POST = withRouteContext(
  'transaction.match_supplier_invoice',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id: transactionId } = await params
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, MatchSupplierInvoiceSchema, {
      log,
      operation: 'transaction.match_supplier_invoice',
    })
    if (!validation.success) return validation.response
    const { supplier_invoice_id, lines: customLines, storno_existing, force, expected_journal_entry_id, expected_payment_order_id } = validation.data

    const txLog = log.child({ transactionId, supplierInvoiceId: supplier_invoice_id })

    const { data: transaction, error: fetchTxError } = await supabase
      .from('transactions')
      .select('*')
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .single()

    if (fetchTxError || !transaction) {
      return errorResponseFromCode('TX_CATEGORIZE_TX_NOT_FOUND', txLog, { requestId })
    }

    // Money in settles only a credit note that waits for its refund, which
    // bookSupplierCreditRefund checks.
    if (transaction.amount === 0) {
      return errorResponseFromCode('MATCH_SI_NOT_EXPENSE', txLog, {
        requestId,
        details: { amount: transaction.amount },
      })
    }

    if (transaction.supplier_invoice_id) {
      return errorResponseFromCode('MATCH_SI_TX_ALREADY_LINKED', txLog, {
        requestId,
        details: { existingSupplierInvoiceId: transaction.supplier_invoice_id },
      })
    }

    const { data: invoice, error: fetchInvError } = await supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', supplier_invoice_id)
      .eq('company_id', companyId)
      .single()

    if (fetchInvError || !invoice) {
      return errorResponseFromCode('MATCH_SI_NOT_FOUND', txLog, { requestId })
    }

    if (invoice.status === 'paid' || invoice.status === 'credited') {
      return errorResponseFromCode('MATCH_SI_ALREADY_PAID', txLog, {
        requestId,
        details: { currentStatus: invoice.status },
      })
    }

    if (transaction.amount > 0) {
      const refund = await bookSupplierCreditRefund(supabase, {
        transaction,
        invoice: invoice as SupplierInvoice,
        userId: user.id,
        companyId: companyId!,
        log: txLog,
        customLines,
        force,
        expectedJournalEntryId: expected_journal_entry_id ?? null,
      })
      if (!refund.ok) {
        if (refund.error !== undefined) return errorResponse(refund.error, txLog, { requestId })
        return errorResponseFromCode(refund.code, txLog, refund.details ? { requestId, details: refund.details } : { requestId })
      }
      return NextResponse.json({
        success: true,
        invoice_status: refund.invoiceStatus,
        paid_amount: refund.paidAmount,
        remaining_amount: refund.remainingAmount,
        journal_entry_id: refund.journalEntryId,
      })
    }

    const outcome = await bookSupplierBankMatch(supabase, {
      transaction,
      invoice: invoice as SupplierInvoice,
      userId: user.id,
      companyId: companyId!,
      log: txLog,
      customLines,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1.0 },
      linkBasis: { basis: 'user_confirmed' },
      // Sent only by the dialog's "Återför och matcha", after a refusal named the verifikat.
      stornoExisting: storno_existing,
      // The dialog's "Skapa ny verifikation ändå", bound to the verifikat the guard named.
      force,
      expectedJournalEntryId: expected_journal_entry_id ?? null,
      // The payment BANK_ROW_NAMES_OTHER_PAYMENT asked about, answered.
      expectedPaymentOrderId: expected_payment_order_id ?? null,
    })
    // What a registration this match booked first left undone: said on a refusal too, since it stands.
    const warnings = (outcome.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
    if (!outcome.ok) {
      const refusal =
        outcome.error !== undefined
          ? errorResponse(outcome.error, txLog, { requestId })
          : errorResponseFromCode(outcome.code, txLog, outcome.details ? { requestId, details: outcome.details } : { requestId })
      if (warnings.length === 0) return refusal
      return NextResponse.json({ ...((await refusal.json()) as object), warnings }, { status: refusal.status, headers: refusal.headers })
    }

    return NextResponse.json({
      success: true,
      invoice_status: outcome.plan.newStatus,
      paid_amount: outcome.plan.newPaidAmount,
      remaining_amount: outcome.plan.newRemaining,
      journal_entry_id: outcome.journalEntryId,
      // The registration verifikat this match booked first, when it did.
      ...(outcome.registrationJournalEntryId
        ? { registration_journal_entry_id: outcome.registrationJournalEntryId }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  },
  { requireWrite: true },
)
