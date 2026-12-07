/**
 * Booking an outgoing payment against its supplier invoice without a person,
 * for a company on SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS: the supplier twin
 * of customer-payment-auto-book.ts.
 *
 * The rule is the OCR number the company paid with. The bank row's reference
 * field reads as an OCR number (ocrShapedReference: digits, at least
 * MIN_REFERENCE_KEY_DIGITS of them), it names exactly one open supplier
 * invoice by that invoice's own OCR-shaped payment reference (paysByReference,
 * Pass 1 of the matcher), in the row's currency, and the row moves exactly
 * what is left on the invoice, to the öre. Then the match is booked through
 * bookSupplierBankMatch, the function a person's confirmation books with, so
 * every refusal it has holds here too: a row already booked or ignored, an
 * invoice no longer open, a verifikat that already books the payment, a
 * closed or locked period, a kontantmetoden refusal. As a match nobody
 * confirmed (`unattended`) it is also refused when a verifikat it posts would
 * move a ruta of a momsdeklaration already filed. A booking review rule
 * (Spärr) that may hold what the settlement books (the purchase itself, under
 * kontantmetoden or for a deferred invoice) leaves it for a person, as the
 * debit of a signed payment order does (unattendedSettlementMayMatch). A
 * refusal leaves the row with the suggestion it gets today.
 *
 * Anything less than exact stays a suggestion: an amount with a giro, an
 * amount in the credit period, a name with a near amount, two open invoices
 * with the same OCR number, a partial or larger payment, another currency.
 *
 * The booking is the one the plan names for the company's method. Under
 * faktureringsmetoden it clears leverantörsskulder; under kontantmetoden it
 * is the cost booking itself: the invoice's lines, their ingående moms and
 * the bank (the invoice is read with its items for that).
 *
 * Booked as the system actor, so the verifikat says Accounted booked it
 * (asUnattendedBooker; inside a key's request the key stays the actor and its
 * unattended ceiling caps the booking). Never twice: bookSupplierBankMatch
 * claims the bank row behind a compare-and-set and settles the invoice behind
 * a status compare-and-set, so a re-run, or a person confirming the same row
 * at the same moment, books once, and the verifikat that lost the race is
 * cancelled.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { unattendedSettlementMayMatch } from '@/lib/booking-review/check'
import { isMatchableSupplierInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import { amountToOre } from '@/lib/transactions/external-id'
import type { SupplierInvoice, Transaction } from '@/types'
import { bookSupplierBankMatch } from './book-supplier-bank-match'
import { ocrShapedReference } from './customer-payment-auto-book'
import { normalizeCurrencyCode } from './duplicate-guard-currency'
import { paysByReference } from './supplier-invoice-matching'
import { asUnattendedBooker } from './unattended-booker'

/** payment_match_log.match_method of a payment booked by this rule. */
export const SUPPLIER_AUTO_BOOK_MATCH_METHOD = 'auto_exact_ocr'
/** link_evidence.rule_id of a payment booked by this rule. */
export const SUPPLIER_AUTO_BOOK_RULE_ID = 'supplier_payment_exact_ocr'
/** The label the system actor commits under. */
export const SUPPLIER_AUTO_BOOK_ACTOR_LABEL = 'Leverantörsbetalning med OCR'

type ExactRow = Pick<Transaction, 'amount' | 'currency' | 'reference'>

/**
 * The one open supplier invoice the row pays exactly, or null: a reference
 * that is no OCR number, no invoice or several named by it, an invoice
 * without an OCR number of its own, another currency, or an amount other
 * than what is left on it.
 */
export function supplierInvoiceNamedExactly(
  tx: ExactRow,
  invoices: readonly SupplierInvoice[],
): SupplierInvoice | null {
  if (!ocrShapedReference(tx.reference) || !(Number(tx.amount) < 0)) return null
  const named = invoices.filter(
    (invoice) =>
      isMatchableSupplierInvoiceStatus(invoice.status) &&
      ocrShapedReference(invoice.payment_reference) !== null &&
      paysByReference(tx.reference, invoice),
  )
  if (named.length !== 1) return null
  const invoice = named[0]!
  if (normalizeCurrencyCode(invoice.currency) !== normalizeCurrencyCode(tx.currency)) return null
  const remaining = Number(invoice.remaining_amount ?? invoice.total)
  if (!(remaining > 0) || amountToOre(Math.abs(Number(tx.amount))) !== amountToOre(remaining)) return null
  return invoice
}

export type SupplierAutoBookResult =
  | { ok: true; journalEntryId: string; invoiceStatus: string }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface SupplierAutoBookContext {
  supabase: SupabaseClient
  companyId: string
  /** The user the batch runs for; the verifikat names the system actor. */
  userId: string
  log: Logger
}

/**
 * Book the row as the payment of the invoice it names exactly, as a match
 * nobody confirmed. Both are read again first: the row must still be open
 * and the invoice still the exact one. Never throws: a refusal books nothing
 * and the caller keeps the suggestion.
 */
export async function autoBookSupplierPayment(
  ctx: SupplierAutoBookContext,
  transactionId: string,
  supplierInvoiceId: string,
  confidence: number,
): Promise<SupplierAutoBookResult> {
  const { supabase, companyId, userId, log } = ctx
  try {
    const { data: txData, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .maybeSingle()
    const transaction = (txData ?? null) as Transaction | null
    if (txError || !transaction) return { ok: false, code: 'AUTO_BOOK_ROW_UNREADABLE' }
    if (transaction.journal_entry_id || transaction.supplier_invoice_id || transaction.is_ignored || !(transaction.amount < 0)) {
      return { ok: false, code: 'AUTO_BOOK_ROW_NOT_OPEN' }
    }

    // With its items: under kontantmetoden the payment books them.
    const { data: invoiceData, error: invoiceError } = await supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', supplierInvoiceId)
      .eq('company_id', companyId)
      .maybeSingle()
    const invoice = (invoiceData ?? null) as SupplierInvoice | null
    if (invoiceError || !invoice) return { ok: false, code: 'AUTO_BOOK_INVOICE_UNREADABLE' }
    if (supplierInvoiceNamedExactly(transaction, [invoice])?.id !== invoice.id) {
      return { ok: false, code: 'AUTO_BOOK_NOT_EXACT', details: { status: invoice.status, remaining_amount: invoice.remaining_amount } }
    }

    // A block (Spärr) may hold the purchase this settlement books: a person books it.
    if (await unattendedSettlementMayMatch(supabase, companyId, invoice, transaction)) {
      return { ok: false, code: 'AUTO_BOOK_BOOKING_REVIEW_RULE' }
    }

    const booked = await asUnattendedBooker(userId, SUPPLIER_AUTO_BOOK_ACTOR_LABEL, () =>
      bookSupplierBankMatch(supabase, {
        transaction,
        invoice,
        userId,
        companyId,
        log,
        match: { action: 'auto_matched', method: SUPPLIER_AUTO_BOOK_MATCH_METHOD, confidence },
        linkBasis: {
          basis: 'rule_ocr_reference',
          evidence: { rule_id: SUPPLIER_AUTO_BOOK_RULE_ID, score: confidence },
        },
        unattended: true,
      }),
    )
    if (!booked.ok) return { ok: false, code: booked.code, ...(booked.details ? { details: booked.details } : {}) }
    return { ok: true, journalEntryId: booked.journalEntryId, invoiceStatus: booked.plan.newStatus }
  } catch (err) {
    log.warn('supplier payment auto-book failed; left as a suggestion', {
      transactionId,
      supplierInvoiceId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, code: 'UNEXPECTED_ERROR' }
  }
}
