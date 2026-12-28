/**
 * POST /api/v1/companies/{companyId}/transactions/{id}/match-supplier-invoice
 *
 * Match a negative (expense) bank transaction to an open supplier invoice.
 * Books through the dashboard route's own function (bookSupplierBankMatch),
 * so the same payment gives the same verifikat and ledger update on both
 * doors, and a bank row that is already booked is refused on both
 * (MATCH_SI_TX_ALREADY_BOOKED) unless the caller asks, with storno_existing,
 * to reverse the row's own categorization. A deferring company's unbooked
 * invoice (defer_invoice_booking) is booked first by the Bokför step
 * (lib/supplier-invoices/registration-first.ts), as on the dashboard door.
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { MatchSupplierInvoiceSchema } from '@/lib/api/schemas'
import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import { checkBankHeldPayments } from '@/lib/payments/orders/signed-payment'
import type { SupplierInvoice } from '@/types'

const MatchSIResponse = z.object({
  success: z.boolean(),
  invoice_status: z.string(),
  paid_amount: z.number(),
  remaining_amount: z.number(),
  journal_entry_id: z.string().uuid().nullable(),
  bank_fee_sek: z.number(),
  /** The registration verifikat this match booked first (defer_invoice_booking), else null. */
  registration_journal_entry_id: z.string().uuid().nullable(),
})

registerEndpoint({
  operation: 'transactions.match-supplier-invoice',
  method: 'POST',
  path: '/api/v1/companies/:companyId/transactions/:id/match-supplier-invoice',
  summary: 'Match a negative bank transaction to a supplier invoice.',
  description:
    'Confirms a supplier invoice payment match. Creates the payment journal entry (accrual: 2440 debit, credit on the transaction\'s own settlement account, 1930 when unlinked; cash-method: collapsed registration+payment), updates supplier_invoices, inserts a supplier_invoice_payments row, and links the transaction. Handles FX differences for cross-currency payments (7960 gain / 3960 loss), a bank fee paid on top of the invoice (6570) and öresavrundning on a whole-krona SEK payment (3740). Same payment plan and verifikat as the dashboard match.',
  useWhen:
    'You have a bank payment and a known open supplier invoice. The transaction must be negative (expense) and not yet booked.',
  doNotUseFor:
    'Categorizing a direct supplier expense without an invoice: use `:categorize`. Matching to a customer invoice: use `:match-invoice`. Bulk auto-match: `POST /reconciliation/bank/run`.',
  pitfalls: [
    'Cash-method companies can settle a foreign invoice in full (booked at the payment-date rate); only a PARTIAL cash-method payment across currencies is rejected (MATCH_SI_CASH_FX_UNSUPPORTED): pay in full, switch to accrual, or book manually.',
    'Cash-method companies book the invoice\'s rows at payment (cost per account, ingående moms per rate). An invoice never booked (no registration verifikat) with no rows, typically one imported from another system, returns 409 SI_CASH_NO_ROWS and nothing is written or reversed: no cost account or moms is guessed. Send your own `lines`, or categorize the transaction and link the invoice to that verifikat with the MCP tool gnubok_link_supplier_invoice_to_voucher or in the app (this API has no link endpoint).',
    'Öresavrundning (both accounting methods): a SEK bank row less than 1 kr off the remaining balance of a SEK invoice (a whole-krona payment of an öre total) settles it in full. The payment account is credited with the bank amount and the residual is booked on 3740 (no VAT); paid_amount records the debt settled, not the cash moved. A shortfall of 1 kr or more is a partial payment (on a never-booked cash-method invoice it returns SI_CASH_PARTIAL_UNSUPPORTED).',
    'Bank fee on top: a same-currency row that pays more than the remaining balance settles the invoice in full; 2440 is cleared by the remaining balance only and the excess (up to 5 000 kr) is booked on 6570 and returned as bank_fee_sek (0 when there is none, and always 0 with custom lines, which book what they say). paid_amount never exceeds the invoice total. Check bank_fee_sek: a large one usually means the row pays another invoice too.',
    'A same-currency excess above the fee cap returns 400 MATCH_SI_AMOUNT_EXCEEDS_REMAINING and books nothing: allocate the payment across several invoices with POST /transactions/{id}/match-batch. Like every refusal, it runs before a categorization is reversed with storno_existing. A cross-currency match is not capped: it settles the remaining balance and books the whole SEK difference as kursdifferens (7960/3960).',
    'Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): a supplier invoice registered without its verifikat is booked first by the supplier-invoices :book step (Debit cost + 2641 / Credit 2440, dated on the invoice date), then the payment clears that 2440; registration_journal_entry_id names it (null when nothing was booked first). When the book step refuses (invoice date in a locked period PERIOD_LOCKED, no fiscal year SI_BOOK_NO_FISCAL_PERIOD, a locked accrual month SI_ACCRUED_COST_PERIOD_LOCKED, a partially paid invoice SI_BOOK_INVALID_STATUS, an invoice without rows 409 SI_BOOK_NO_ROWS), the match is refused with that code, details.registration_first is true, and nothing is booked or reversed.',
    'A transaction that is already booked is refused with 409 MATCH_SI_TX_ALREADY_BOOKED and nothing is written: its pointer or a bank_line link names a posted verifikat, it is linked to an existing verifikat, or a posted verifikat was booked from it without being linked to it. details names it (journal_entry_id, voucher, via: pointer, link, reconciliation, named for that last case, or concurrent when another booking took the transaction first). When details.storno_allowed is true the booking is the transaction\'s own categorization: resend with storno_existing: true to reverse it (storno) and book the payment, after every other check has passed. A samlingsverifikat, a split or a reconciliation link is never reversed here: unlink or correct it first. Before 2026-10-28 this endpoint reversed a categorization without being asked and re-pointed a reconciliation link.',
    'With storno_existing, the refusals the payment can meet are checked before the storno: own lines that do not credit the transaction\'s bank account (409 BANK_BOOKING_SETTLEMENT_CHANGED), an account outside the chart, a locked payment day (PERIOD_LOCKED), an archived or missing dimension, a company block that needs a person (409 BOOKING_REVIEW_REQUIRED), an invoice carried as unpaid over a year end after the payment (409 KONTANTMETOD_CARRIED_PAYMENT_BEFORE_CUTOFF). Nothing is reversed then. When something changes between the storno and the payment the answer is 500 MATCH_SI_PAYMENT_FAILED_AFTER_STORNO: the storno stands, the payment is not recorded, details.cause names what stopped the payment. First reverse the payment verifikat details.standing_payment_journal_entry_id names, if any (it posted and could not be cancelled), and read the transaction when details.row_released is false (it still points at the invoice). Then clear the cause and send the match again without storno_existing: the transaction is unbooked, so there is nothing to reverse, and a booking made since is then refused instead of reversed. When another booking took the transaction instead the answer is 409 MATCH_SI_ROW_TAKEN_AFTER_STORNO: read the transaction before matching it again, since storno_existing would reverse that booking.',
    'A failed read of the transaction returns 503 BANK_ROW_READ_FAILED: nothing was booked, retry the same request.',
    '409 VOUCHER_POSTED_NOT_LINKED: the books already hold a payment verifikat for the supplier invoice that it does not name (details.journal_entry_id, details.voucher). Nothing more is booked, with `force: true` too: link it (MCP gnubok_link_supplier_invoice_to_voucher, or Koppla in the app) or reverse it (POST /journal-entries/{id}/reverse) first. When a payment row of the invoice already names it, the payment stopped before the invoice counted it: reverse it, since a link answers LINK_SI_VOUCHER_ALREADY_LINKED; the storno keeps the earlier payments.',
    'A posted verifikat that already books this payment (same SEK amount on the transaction\'s settlement account within 7 days, linked to no other transaction, e.g. a payment booked by hand) is refused with 409 MATCH_SI_POSSIBLE_DUPLICATE and nothing is written; details.candidate names it. Link the supplier invoice to that verifikat instead (POST /supplier-invoices/{id}/link-to-voucher), or, when the transaction is a separate payment, resend with force: true and expected_journal_entry_id set to details.candidate.journal_entry_id (a fresh Idempotency-Key). A stale id returns 409 MATCH_SI_FORCE_CANDIDATE_MISMATCH.',
    'A transaction on which the bank itself names another payment of the company\'s (the id of a payment made through Betala via banken, in its text or end-to-end id) is refused with 409 BANK_ROW_NAMES_OTHER_PAYMENT and nothing is written: booked on this invoice, that payment\'s own invoice would stay open and could be paid again. details names the payment (payment_order_id, purpose, supplier_invoice_id, supplier_invoice_number, amount, currency, requested_execution_date). Match the transaction to that invoice instead, or, when a person knows the bank is wrong, resend with expected_payment_order_id set to details.payment_order_id (a fresh Idempotency-Key). force does not answer for it.',
    'Transaction must be negative (amount < 0). Positive returns MATCH_SI_NOT_EXPENSE.',
    'Supplier invoice must NOT be paid/credited already. paid/credited returns MATCH_SI_ALREADY_PAID; registered/approved/partially_paid/overdue are matchable.',
    'An invoice moved to another supplier (POST /supplier-invoices/{id}/change-supplier) between this request\'s read and its write returns 409 SI_SUPPLIER_CHANGED with details.supplier_id and records no payment: its verifikat named the old supplier and is cancelled, its number documented as a gap. Read the invoice again and retry.',
    'A payment the bank holds for the invoice (Betala via banken) is not refused: this row may be that payment. The answer\'s meta.warnings says so, each warning naming the order (payment_order_id) and the invoice (supplier_invoice_id): SI_SIGNED_BANK_PAYMENT when a payment that is signed or being signed still goes out on its date, so unless this row is that payment the supplier is paid twice (cancel the order with POST /payment-orders/{id}/cancel, or match another row); SI_BANK_PAYMENT_NOT_FOUND when the bank does not find the payment, which has probably left all the same and which no cancel stops: a person looks in the online bank and answers in Accounted (Betalningar, Hantera); SI_UNSIGNED_BANK_PAYMENT when it waits unsigned: it never executes, and the status sync asks the bank to cancel it once the invoice no longer needs paying; SI_BANK_PAYMENT_CHECK_FAILED when the orders could not be read. This endpoint has no dry run. For a SEK row that pays no more than the invoice owes, the dry run of POST /transactions/{id}/match-batch with that one supplier_invoice allocation answers the same warnings; that endpoint refuses a row in another currency (BATCH_FOREIGN_CURRENCY), and a row that pays more needs its fees row.',
    'Idempotency-Key is mandatory.',
  ],
  example: {
    request: { supplier_invoice_id: 'si_…' },
    response: {
      data: {
        success: true,
        invoice_status: 'paid',
        paid_amount: 5000,
        remaining_amount: 0,
        journal_entry_id: 'je_…',
        bank_fee_sek: 0,
        registration_journal_entry_id: null,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'transactions:write',
  risk: 'high',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { body: MatchSupplierInvoiceSchema },
  response: { success: dataEnvelope(MatchSIResponse) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'transactions.match-supplier-invoice',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Transaction id must be a UUID.' },
      })
    }
    const txId = idParse.data

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body
    const parsed = MatchSupplierInvoiceSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const { supplier_invoice_id, lines: customLines, storno_existing, force, expected_journal_entry_id, expected_payment_order_id } = parsed.data
    const txLog = ctx.log.child({ transactionId: txId, supplierInvoiceId: supplier_invoice_id })

    const { data: transaction, error: fetchTxErr } = await ctx.supabase
      .from('transactions')
      .select('*')
      .eq('id', txId)
      .eq('company_id', ctx.companyId!)
      .single()
    if (fetchTxErr || !transaction) {
      return v1ErrorResponseFromCode('TX_CATEGORIZE_TX_NOT_FOUND', txLog, {
        requestId: ctx.requestId,
      })
    }
    if (transaction.amount >= 0) {
      return v1ErrorResponseFromCode('MATCH_SI_NOT_EXPENSE', txLog, {
        requestId: ctx.requestId,
        details: { amount: transaction.amount },
      })
    }
    if (transaction.supplier_invoice_id) {
      return v1ErrorResponseFromCode('MATCH_SI_TX_ALREADY_LINKED', txLog, {
        requestId: ctx.requestId,
        details: { existingSupplierInvoiceId: transaction.supplier_invoice_id },
      })
    }

    const { data: invoice, error: fetchInvErr } = await ctx.supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', supplier_invoice_id)
      .eq('company_id', ctx.companyId!)
      .single()
    if (fetchInvErr || !invoice) {
      return v1ErrorResponseFromCode('MATCH_SI_NOT_FOUND', txLog, {
        requestId: ctx.requestId,
      })
    }
    if (invoice.status === 'paid' || invoice.status === 'credited') {
      return v1ErrorResponseFromCode('MATCH_SI_ALREADY_PAID', txLog, {
        requestId: ctx.requestId,
        details: { currentStatus: invoice.status },
      })
    }

    // A payment the bank holds for this invoice (Betala via banken) stops
    // nothing: this row may be that payment. It may as well be another debit,
    // and a signed payment still goes out on its date, so the answer says so
    // in meta.warnings. Read before anything is written.
    const bankPayments = await checkBankHeldPayments(ctx.supabase, ctx.companyId!, [invoice.id], 'bank_row')
    if (bankPayments.failed) txLog.warn('match-supplier-invoice: bank payment orders could not be read', bankPayments.error)

    // The booking is the dashboard door's own function (bookSupplierBankMatch):
    // the booked-row gate, the payment plan, the registration a deferring
    // company books first, the verifikat, the row claim, the ledger update,
    // the payment row, the log and the events. This door used to keep its own
    // copy, which reversed a categorization without being asked and re-pointed
    // a reconciliation-linked row (accounted#58).
    const outcome = await bookSupplierBankMatch(ctx.supabase, {
      transaction,
      invoice: invoice as SupplierInvoice,
      userId: ctx.userId,
      companyId: ctx.companyId!,
      log: txLog,
      customLines,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1.0 },
      // The caller named this bank line for this invoice; on an API key the
      // request scope records client_asserted.
      linkBasis: { basis: 'user_confirmed' },
      stornoExisting: storno_existing,
      // The dialog's "Skapa ny verifikation ändå", bound to the verifikat the guard named.
      force,
      expectedJournalEntryId: expected_journal_entry_id ?? null,
      // The payment BANK_ROW_NAMES_OTHER_PAYMENT asked about, answered.
      expectedPaymentOrderId: expected_payment_order_id ?? null,
    })
    if (!outcome.ok) {
      if (outcome.error !== undefined) return v1ErrorResponse(outcome.error, txLog, { requestId: ctx.requestId })
      return v1ErrorResponseFromCode(outcome.code, txLog, { requestId: ctx.requestId, details: outcome.details })
    }

    return ok(
      {
        success: true,
        invoice_status: outcome.plan.newStatus,
        paid_amount: outcome.plan.newPaidAmount,
        remaining_amount: outcome.plan.newRemaining,
        journal_entry_id: outcome.journalEntryId,
        // No preview on this door: the caller learns here what went to 6570.
        // Custom lines book what they say, so the plan's fee is not theirs.
        bank_fee_sek: customLines ? 0 : outcome.plan.bankFeeSek,
        registration_journal_entry_id: outcome.registrationJournalEntryId,
      },
      { requestId: ctx.requestId, ...(bankPayments.warnings.length > 0 ? { warnings: bankPayments.warnings } : {}) },
    )
  },
  { requireIdempotencyKey: true },
)
