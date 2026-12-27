import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import type { SupabaseClient } from '@supabase/supabase-js'
import { invoiceDatePeriodRefusal, type InvoiceDatePeriodRefusal } from '@/lib/invoices/invoice-date-period-refusal'
import { createInvoiceJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isRegistrationInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { NON_ISSUED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import {
  ACCRUAL_RELEASE_FAILED_WARNING,
  createSchedulesForCustomerInvoice,
} from '@/lib/bookkeeping/accruals/from-invoices'
import { emitInvoiceSent } from '@/lib/invoices/invoice-sent-event'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import type { CustomIssuanceLine } from '@/lib/invoices/issuance-custom-lines'
import { paidAtIssueBlockReason } from '@/lib/invoices/paid-at-issue'
import { paidAtIssueAccountRefusal, paidAtIssueOrderSeries } from '@/lib/invoices/paid-at-issue-accounts'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { recordManualInvoiceDelivery } from '@/lib/invoices/invoice-deliveries'
import { invoiceLinesAsRead } from '@/lib/invoices/invoice-as-read'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { withPaymentOre } from '@/lib/invoices/paid-by-customer'
import { standingSaleOf } from '@/lib/invoices/book-invoice-deferred'
import { snapshotInvoicePayee, type PrintedDefaultPayee } from '@/lib/invoices/invoice-payee'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import { invoiceRequiresPaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { issuable, type IssueRefusal } from '@/lib/invoices/issuable'
import { refreshDraftRate } from '@/lib/invoices/refresh-draft-rate'
import { registrationIssueRefusal } from '@/lib/invoices/registration-issue'
import { renewPaymentLinkOfEarlierTry } from '@/lib/extensions/payment-links'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import { unlinkedVerifikatRefusal, type UnlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { dbError } from '@/lib/errors/db-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { createServiceClient } from '@/lib/supabase/server'
import type { Logger } from '@/lib/logger'
import type {
  CompanySettings,
  Customer,
  EntityType,
  Invoice,
  InvoiceItem,
} from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'

export interface IssuePartialFailure {
  step: string
  reason: string
}

/** Joined invoice row as the issuance flows fetch it. */
export type IssuableInvoice = Invoice & {
  customer?: (Customer & { name?: string }) | null
  items?: InvoiceItem[] | null
}

// issuable and IssueRefusal live in lib/invoices/issuable.ts (client-safe, so a
// confirm can ask before a number is taken); the doors read them from here.
export { issuable, type IssueRefusal }

/**
 * Whether a document can go out by email. A följesedel travels with the goods:
 * it is marked sent, never emailed (emailBlockReason, the editor's reading).
 */
export function emailRefusal(invoice: Pick<Invoice, 'document_type'>): IssueRefusal | null {
  return invoice.document_type === 'delivery_note' ? { code: 'INVOICE_SEND_DELIVERY_NOTE' } : null
}

/**
 * Which refusal a credit note gets at a door that issues ordinary invoices
 * (the agent's send and mark-sent): a credit note has its own issue step.
 */
export function creditNoteDoorRefusal(
  invoice: Pick<Invoice, 'status' | 'credited_invoice_id'>,
): IssueRefusal {
  // A cancelled credit note is not a valid document: no PDF goes to anyone.
  if (invoice.status === 'cancelled') return { code: 'INVOICE_SEND_CANCELLED' }
  if (invoice.status !== 'draft') return { code: 'INVOICE_SEND_CREDIT_NOTE_ISSUED' }
  return {
    code: invoice.credited_invoice_id ? 'INVOICE_SEND_CREDIT_NOTE_DRAFT' : 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE',
  }
}

/**
 * Which refusal the agent's email send (gnubok_send_invoice) gives this
 * document: the code its staging and its approval (commitSendInvoice) both
 * refuse with, so the agent hears it before a person approves, not after.
 * That send emails and issues a draft. A credit note has its own step, a
 * följesedel is marked sent (emailRefusal), an issued invoice is issued
 * already, and a cancelled one is no faktura.
 */
export function emailSendRefusal(
  invoice: Pick<Invoice, 'status' | 'document_type' | 'credited_invoice_id' | 'total'>,
): IssueRefusal | null {
  if (isCreditNoteDocument(invoice)) return creditNoteDoorRefusal(invoice)
  const notEmailed = emailRefusal(invoice)
  if (notEmailed) return notEmailed
  if (invoice.status === 'cancelled') return { code: 'INVOICE_SEND_CANCELLED' }
  if (!(NON_ISSUED_INVOICE_STATUSES as readonly string[]).includes(invoice.status)) {
    return { code: 'INVOICE_ALREADY_SENT', details: { currentStatus: invoice.status } }
  }
  return null
}

/**
 * A draft with no moms_ruta that is not a sale with no ruta to state: an
 * imported draft, as every write path stamps one. Three sales have none. A
 * momsfri sale: a seller outside the VAT register and no VAT on the row;
 * deriveInvoiceVatHeader writes null for it, and recreating it writes null
 * again. An outside_scope row without VAT (a räntefaktura): not a supply
 * made in Sweden, so no ruta whoever sells. And a sale under a VAT
 * registration in another country, reported there. The treatment alone does not say
 * the first: `exempt` also comes from an imported 0 % line, which the mapper
 * cannot tell from reverse charge or export, and from a seller leaving the
 * register with a VAT-bearing draft open. PATCH with items re-derives the
 * header, so those have a way out.
 *
 * v1 mark-sent and v1 send refuse it. No other door reads the column (nor do
 * the books or the declaration, which follow the accounts), so it is not part
 * of issuable.
 */
export function lacksMomsRuta(
  invoice: Pick<Invoice, 'moms_ruta' | 'vat_amount' | 'vat_treatment'>,
  settings: Pick<CompanySettings, 'vat_registered'>,
): boolean {
  if (invoice.moms_ruta || isRegistrationInvoiceTreatment(invoice.vat_treatment)) return false
  const noVat = Number(invoice.vat_amount) === 0
  const momsfriSale = settings.vat_registered === false && invoice.vat_treatment === 'exempt' && noVat
  const outsideScope = invoice.vat_treatment === 'outside_scope' && noVat
  return !momsfriSale && !outsideScope
}

export type IssueAndBookResult =
  | {
      ok: true
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
    }
  | {
      ok: false
      errorCode: string
      details?: Record<string, unknown>
      /** A sentence written for the user (the series refusal names its numbers). */
      messageSv?: string
      messageEn?: string
      /**
       * INVOICE_MARK_SENT_BOOK_FAILED only: why no verifikat was posted, in
       * Swedish, and the engine's thrown refusal (see MarkSentAndBookResult),
       * so a door can answer with the engine's own code.
       */
      reason?: string
      bookingError?: unknown
    }

export interface IssueAndBookOptions {
  supabase: SupabaseClient
  companyId: string
  userId: string
  /**
   * The draft invoice (with customer + items joined). Never a credit note:
   * credit-note issuance lives in issue-credit-note.ts and stays on the
   * mark-sent route.
   */
  invoice: IssuableInvoice
  settings: CompanySettings
  log: Logger
  /**
   * User-edited journal lines from the mark-sent body. Bulk paths pass none:
   * generated lines book as-is.
   */
  customLines?: CustomIssuanceLine[] | null
  /**
   * The kontantfaktura (crm#1281, lib/invoices/paid-at-issue.ts): the invoice
   * is paid when it is issued, to this account on the fakturadatum.
   * The issue books no registration verifikat; the payment books the one
   * cash verifikat, in either accounting method. issueAndBookInvoice refuses
   * it before anything changes: a document that cannot be issued paid
   * (INVOICE_PAID_AT_ISSUE_NOT_ALLOWED, paidAtIssueBlockReason) and an
   * account outside 19xx, 1686 and the company's store payment-method
   * accounts (INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED,
   * paidAtIssueAccountRefusal). The dashboard and v1 mark-sent and the MCP
   * mark_invoice_sent approval all pass it here.
   *
   * `oreRoundingShown`: an approver was shown the verifikat rounded to whole
   * kronor, or with its öre, and it is booked so whatever the company has set
   * since. A draft without a choice of its own is issued with that one, so the
   * invoice prints what its verifikat books. One that says no to rounding is
   * booked at the exact total it prints.
   */
  paidAtIssue?: { settlementAccountNumber: string; oreRoundingShown?: boolean } | null
  /**
   * v1 mark-sent and the agent's: the invoice is marked sent after it was
   * delivered outside Accounted, so a rate it holds stays (refreshDraftRate).
   * The other doors issue first and make the customer's document after.
   */
  alreadyDelivered?: boolean
  /**
   * The company default the sent document was rendered with
   * (readPrintedDefaultPayee): the status flip pins it, and the database
   * refuses the flip (INVOICE_PAYEE_CHANGED) when the default changed or was
   * removed after the render, so no invoice goes out printing an account its
   * row does not hold.
   */
  printedDefaultPayee?: PrintedDefaultPayee | null
}

/**
 * Archive the issued invoice's PDF as underlag so it remains retrievable even
 * if the invoice row is later cancelled. Shared between the mark-sent route
 * (real invoices and credit notes) and the bulk Bokför flow. Returns a partial
 * failure instead of throwing: the issuance itself already committed.
 */
export async function archiveIssuedInvoicePdf(args: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  invoice: IssuableInvoice
  settings: CompanySettings
  journalEntryId: string | null
  originalInvoiceNumber?: string
  log: Logger
}): Promise<IssuePartialFailure | null> {
  const { supabase, companyId, userId, invoice, settings, journalEntryId, log } = args
  try {
    const items = ((invoice.items as InvoiceItem[] | null) ?? [])
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)

    // The DB status flip already happened, but the in-memory `invoice` is
    // stale and still reads 'draft': override here so the archived underlag
    // isn't stamped "UTKAST".
    // A kontantfaktura (crm#1281) was settled at issue: its underlag is the
    // paid receipt, BETALD with the date.
    const renderableInvoice = {
      ...(invoice as Invoice),
      status: invoice.status === 'paid' ? ('paid' as const) : ('sent' as const),
    }
    // The same render entry point as the send route, so the archived
    // underlag carries the same QR code as the document the customer holds
    // (and the preview): it used to archive no payment-link code at all.
    const { buffer: pdfBuffer } = await renderInvoicePdfBuffer({
      supabase,
      companyId,
      invoice: await withPaymentOre(supabase, companyId, renderableInvoice).catch((err) => {
        // Nothing archives it later: better kept with the reskontra's figure than not kept.
        log.error('archived invoice PDF states paid_amount: the öre paid could not be read', err as Error)
        return { ...renderableInvoice, payment_ore: 0 }
      }),
      customer: invoice.customer as Customer,
      items,
      company: settings,
      originalInvoiceNumber: args.originalInvoiceNumber,
      paymentAccountRequired: invoiceRequiresPaymentAccount(invoice as Invoice),
    })

    const filename = invoicePdfFilename({
      companyName: settings.company_name,
      customerName: (invoice.customer as Customer).name,
      invoiceNumber: invoice.invoice_number,
      invoiceId: invoice.id,
      invoiceDate: invoice.invoice_date,
      documentType: invoice.document_type,
      isCreditNote: isCreditNoteDocument(invoice),
    })

    const pdfArrayBuffer = new Uint8Array(pdfBuffer).buffer as ArrayBuffer
    await uploadDocument(
      supabase,
      userId,
      companyId,
      {
        name: filename,
        buffer: pdfArrayBuffer,
        type: 'application/pdf',
      },
      {
        upload_source: 'system',
        journal_entry_id: journalEntryId ?? undefined,
        // The invoice's own PDF on the invoice's own verifikat.
        linkBasis: linkBasisColumns('system_derived'),
      },
    )
    return null
  } catch (err) {
    log.error('failed to archive invoice PDF on mark-sent', err as Error)
    return {
      step: 'pdf_archive',
      reason: 'Fakturans PDF kunde inte arkiveras.',
    }
  }
}

export type MarkSentAndBookResult =
  | {
      ok: true
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
    }
  | {
      ok: false
      errorCode:
        | 'INVOICE_MARK_SENT_STATUS_FAILED'
        | 'INVOICE_MARK_SENT_RACE'
        /** Still a draft, but saved again since the caller read it. */
        | 'INVOICE_CHANGED_DURING_ISSUE'
        | 'INVOICE_MARK_SENT_BOOK_FAILED'
        /** Issued, and whether its verifikat was posted could not be read: Bokför finishes it. */
        | 'INVOICE_MARK_SENT_BOOKING_UNREAD'
        /**
         * A verifikat for it is posted and the invoice does not name it: a
         * draft stays a draft, and a kontantfaktura whose own payment left
         * one stays issued. details.journal_entry_id.
         */
        | 'VOUCHER_POSTED_NOT_LINKED'
        | 'INVOICE_CUSTOMER_MISSING'
        /** printedDefaultPayee: the default account changed or was removed after the render. */
        | 'INVOICE_PAYEE_CHANGED'
        /** No open fiscal period on the invoice date (invoiceDatePeriodRefusal). */
        | InvoiceDatePeriodRefusal['errorCode']
        /** paidAtIssue only: the payment at issue was refused (settleInvoicePayment's code). */
        | PaidAtIssueSettleFailureCode
      /** INVOICE_BOOK_NO_FISCAL_PERIOD and PERIOD_LOCKED: the invoice date, as the Bokför step answers them. */
      details?: Record<string, unknown>
      /** INVOICE_BOOK_NO_FISCAL_PERIOD: the sentence that names the date and what to do. */
      messageSv?: string
      messageEn?: string
      /**
       * INVOICE_MARK_SENT_BOOK_FAILED only: why no verifikat was posted, in
       * Swedish (the engine's refusal, such as a required dimension or an
       * archived dimension value), so the caller can show it where the user
       * can fix it.
       */
      reason?: string
      /** INVOICE_MARK_SENT_BOOK_FAILED only: the engine's thrown refusal. */
      bookingError?: unknown
    }

/** The settleInvoicePayment refusals a kontantfaktura's payment at issue can answer with. */
export type PaidAtIssueSettleFailureCode =
  | 'MATCH_AMOUNT_EXCEEDS_REMAINING'
  | 'INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED'
  | 'INVOICE_PAID_NO_FISCAL_PERIOD'
  | 'INVOICE_PAID_BOOK_FAILED'
  | 'INVOICE_PAID_NOT_PAYABLE'
  | 'INVOICE_QUOTE_NOT_PAYABLE'
  | 'INVOICE_PAID_RACE'
  | 'PAYMENT_DATE_IN_FUTURE'

/** Why the issue step refuses an invoice for a verifikat that already stands. */
export interface IssueStandingRefusal {
  code: 'VOUCHER_POSTED_NOT_LINKED' | 'INVOICE_MARK_SENT_BOOK_FAILED'
  details?: UnlinkedVerifikatRefusal['details']
}

/**
 * A draft can have a verifikat: one whose answer was lost landed after the
 * invoice was put back to draft. The issue step refuses it before anything
 * changes, never links it: a draft can be edited, and the verifikat books
 * what it was. Asked only when the issue books (a faktura that books at
 * issue, or a kontantfaktura). Books that cannot be read refuse too
 * (INVOICE_MARK_SENT_BOOK_FAILED): unread is not "none".
 *
 * The issue step asks it, and so do its previews (the v1 mark-sent dry run,
 * the agent's mark-sent staging, the bulk Bokför dry run), so a preview never
 * says yes where the issue refuses.
 */
export async function issueStandingRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'id' | 'document_type' | 'vat_treatment'>,
  settings: Parameters<typeof issueBooksDocument>[1],
  paidAtIssue: boolean,
  log: Logger,
): Promise<IssueStandingRefusal | null> {
  if (!issueBooksDocument(invoice, settings) && !paidAtIssue) return null
  try {
    const refusal = await unlinkedVerifikatRefusal(supabase, companyId, [invoice.id], 'payment_with_sale')
    return refusal ? { code: refusal.code, details: refusal.details } : null
  } catch (err) {
    log.error('issue stopped: a verifikat already posted could not be ruled out', err as Error, { invoiceId: invoice.id })
    return { code: 'INVOICE_MARK_SENT_BOOK_FAILED' }
  }
}

/**
 * The issue step every path runs BEFORE an invoice reaches anyone: compare-
 * and-set the numbered draft to 'sent', then (a real invoice that books at
 * issue under faktureringsmetoden) post and link its revenue verifikat.
 *
 * Fail closed: when the verifikat is not posted, the status goes back to
 * draft and the result is ok:false, so no caller delivers, or reports as
 * sent, an invoice the ledger does not have. One whose booking failed when the
 * books could not be read either stays issued
 * (INVOICE_MARK_SENT_BOOKING_UNREAD). Callers deliver only after
 * ok:true: mark-sent and bulk Bokför (issueAndBookInvoice below), the email
 * send route and the recurring auto-send. Deferred booking (#967) and
 * kontantmetoden flip the status without a verifikat, as mark-sent always
 * has. The compare-and-set is also the single-winner lock: of two concurrent
 * issuers only one gets past it, so the verifikat is never posted twice.
 */
export async function markInvoiceSentAndBook(
  opts: IssueAndBookOptions,
): Promise<MarkSentAndBookResult> {
  const { supabase, companyId, userId, invoice, settings, log } = opts
  const customLines = opts.customLines ?? null
  const id = invoice.id

  // No buyer, no invoice (crm#263): a draft whose customer was deleted is
  // never issued, whichever path tries. Checked before the status flip, so
  // nothing has changed when it refuses.
  if (invoiceLacksCustomer(invoice)) {
    return { ok: false, errorCode: 'INVOICE_CUSTOMER_MISSING' }
  }

  const entityType = await resolveCompanyEntityType(supabase, companyId, settings.entity_type)

  // Only a faktura books at issue (not proformas, quotes or delivery notes):
  // the same predicate the send dialog describes the outcome with.
  const booksOnIssue = issueBooksDocument(invoice, settings)

  const standing = await issueStandingRefusal(supabase, companyId, invoice, settings, !!opts.paidAtIssue, log)
  if (standing) return { ok: false, errorCode: standing.code, ...(standing.details ? { details: standing.details } : {}) }

  // A draft saved again since it was read is not issued: the caller took a
  // number, rendered the PDF and made a payment link meanwhile. Its lines say
  // so, also when no amount moved (a text, an account), and also when it was
  // read halfway through a save, with the new header and the old lines. A save
  // under way right now can still get past: its lines land after this read.
  try {
    if (invoice.items && !(await invoiceLinesAsRead(supabase, id, invoice.items))) {
      return { ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' }
    }
  } catch (err) {
    log.error('issue stopped: the invoice lines could not be read again', err as Error, { invoiceId: id })
    return { ok: false, errorCode: 'INVOICE_MARK_SENT_STATUS_FAILED' }
  }

  // The öresavrundning an approver was shown, written with the status below
  // when the draft has no choice of its own.
  const oreRoundingShown = opts.paidAtIssue?.oreRoundingShown
  const writesShown = oreRoundingShown !== undefined && invoice.ore_rounding === null

  // Compare-and-set prevents two concurrent requests from posting two journal
  // entries for the same draft. It compares the header too, for what is
  // changed without the lines and up to the moment of the write: what the
  // invoice asks for and how it is booked (what it is, who pays, how and where
  // to, when and how much) must still be what the caller holds. The number and
  // the frozen payee are left out, since the caller writes them itself, and so
  // is updated_at, which its writes move. References, notes, the delivery
  // address and the QR choice are not compared.
  // match() skips undefined: a value the caller did not read refuses nothing.
  const printed = opts.printedDefaultPayee ?? null
  // Two literal payloads, so the column check reads both.
  let draftAsRead = (printed
    ? supabase
        .from('invoices')
        .update({ status: 'sent', ore_rounding: writesShown ? oreRoundingShown : undefined, payment_cash_account_id: printed.cashAccountId, payment_details: printed.payee })
    : supabase.from('invoices').update({ status: 'sent', ore_rounding: writesShown ? oreRoundingShown : undefined })) // undefined is not sent
    .eq('id', id)
    .eq('company_id', companyId)
    .eq('status', 'draft')
    .match({
      document_type: invoice.document_type ?? undefined,
      customer_id: invoice.customer_id ?? undefined,
      payment_cash_account_id: invoice.payment_cash_account_id ?? undefined,
      autogiro_payer_number: invoice.autogiro_payer_number ?? undefined,
      invoice_date: invoice.invoice_date ?? undefined,
      due_date: invoice.due_date ?? undefined,
      delivery_date: invoice.delivery_date ?? undefined,
      currency: invoice.currency ?? undefined,
      exchange_rate: invoice.exchange_rate ?? undefined,
      subtotal: invoice.subtotal ?? undefined,
      vat_amount: invoice.vat_amount ?? undefined,
      vat_treatment: invoice.vat_treatment ?? undefined,
      vat_treatment_override: invoice.vat_treatment_override ?? undefined,
      delivery_country: invoice.delivery_country ?? undefined,
      vat_registration_id: invoice.vat_registration_id ?? undefined,
      seller_vat_number: invoice.seller_vat_number ?? undefined,
      total: invoice.total ?? undefined,
      deduction_total: invoice.deduction_total ?? undefined,
      ore_rounding: invoice.ore_rounding ?? undefined,
      default_dimensions: invoice.default_dimensions ? JSON.stringify(invoice.default_dimensions) : undefined,
      payment_link_url: invoice.payment_link_url ?? undefined,
    })
  // Those a draft can leave empty: set since, it was changed too.
  if (invoice.payment_cash_account_id === null) draftAsRead = draftAsRead.is('payment_cash_account_id', null)
  if (invoice.autogiro_payer_number === null) draftAsRead = draftAsRead.is('autogiro_payer_number', null)
  if (invoice.delivery_date === null) draftAsRead = draftAsRead.is('delivery_date', null)
  if (invoice.exchange_rate === null) draftAsRead = draftAsRead.is('exchange_rate', null)
  if (invoice.vat_treatment_override === null) draftAsRead = draftAsRead.is('vat_treatment_override', null)
  if (invoice.delivery_country === null) draftAsRead = draftAsRead.is('delivery_country', null)
  if (invoice.vat_registration_id === null) draftAsRead = draftAsRead.is('vat_registration_id', null)
  if (invoice.seller_vat_number === null) draftAsRead = draftAsRead.is('seller_vat_number', null)
  if (invoice.ore_rounding === null) draftAsRead = draftAsRead.is('ore_rounding', null)
  if (invoice.payment_link_url === null) draftAsRead = draftAsRead.is('payment_link_url', null)
  // The printed default is pinned only on a draft that still chooses no account and holds no details.
  if (printed) draftAsRead = draftAsRead.is('payment_cash_account_id', null).is('payment_details', null)
  const { data: updatedRows, error: updateError } = await draftAsRead.select('id')

  if (updateError) {
    // The trigger's refusal, or the pinned account deleted under it (FK).
    if (updateError.message?.includes('INVOICE_PAYEE_CHANGED') || (printed && updateError.code === '23503')) {
      log.warn('issue refused: the default payee changed after the render', { invoiceId: id })
      return { ok: false, errorCode: 'INVOICE_PAYEE_CHANGED' }
    }
    log.error('invoice status update to sent failed', updateError)
    return { ok: false, errorCode: 'INVOICE_MARK_SENT_STATUS_FAILED' }
  }
  if (!updatedRows || updatedRows.length === 0) {
    const { data: now, error: readError } = await supabase
      .from('invoices')
      .select('status,payment_cash_account_id,payment_details')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (readError) log.warn('issue: why the draft was not issued could not be read', { invoiceId: id, error: readError.message })
    if (now?.status !== 'draft') return { ok: false, errorCode: 'INVOICE_MARK_SENT_RACE' }
    // Its payment account was changed or removed: said as such, so the person looks there.
    const payeeMoved = (now.payment_cash_account_id ?? null) !== (invoice.payment_cash_account_id ?? null)
      || (printed !== null && now.payment_details != null)
    return { ok: false, errorCode: payeeMoved ? 'INVOICE_PAYEE_CHANGED' : 'INVOICE_CHANGED_DURING_ISSUE' }
  }

  if (printed) {
    Object.assign(invoice, { payment_cash_account_id: printed.cashAccountId, payment_details: printed.payee })
  }

  // A kontantfaktura is paid at issue: its one verifikat is the payment's
  // cash entry below, never a registration entry on 1510.
  const paidAtIssue = opts.paidAtIssue ?? null
  if (paidAtIssue) {
    // The archived PDF renders from this row.
    if (writesShown) invoice.ore_rounding = oreRoundingShown
    return settleAtIssue(opts, paidAtIssue, entityType, writesShown)
  }

  let journalEntryId: string | null = null
  const partialFailures: IssuePartialFailure[] = []
  let bookingReason = 'Fakturans verifikat kunde inte skapas.'
  let bookingError: unknown
  let noOpenPeriod = false
  // The booking failed, and whether its verifikat was posted could not be read.
  let booksUnread = false

  // Custom lines only apply where issuance books inline; elsewhere they are
  // deliberately ignored (documented in MarkInvoiceSentSchema). Log it so the
  // mismatch is visible in audit review instead of vanishing silently.
  if (customLines && !booksOnIssue) {
    log.warn('issue: custom lines ignored (not on accrual book-at-issue path)', {
      invoiceId: id,
      lineCount: customLines.length,
    })
  }

  if (booksOnIssue) {
    // #967: deferred companies fall past this branch (mark sent WITHOUT
    // booking); ekonomi books later via POST /api/invoices/[id]/book, like
    // under kontantmetoden.
    try {
      if (customLines) {
        // Audit trail: distinguish user-edited bookings from generated ones.
        log.info('issue: booking user-edited custom lines', {
          invoiceId: id,
          userId,
          lineCount: customLines.length,
        })
      }
      // The posting port's event, while POSTING_EVENTS is on: the person
      // issued the invoice (a staged approval, an API key or the recurring
      // run resolve to their own basis in linkBasisColumns).
      const posting = () => ({ linkBasis: linkBasisColumns('user_created') })
      let journalEntry: { id: string } | null
      try {
        journalEntry = await createInvoiceJournalEntry(
          supabase,
          companyId,
          userId,
          invoice as Invoice,
          entityType,
          invoice.customer?.name,
          { ...(customLines ? { customLines } : {}), posting },
        )
      } catch (err) {
        // The verifikat may be posted although its answer was lost. One that
        // stands is the sale's: the issue goes on with it, since a draft put
        // back would be booked a second time when it is sent again.
        const standing = await standingSaleOf(supabase, companyId, invoice, log)
        booksUnread = !standing.ok
        if (!standing.ok || !standing.entry) throw err
        log.warn('issue: the verifikat was posted though its booking failed', {
          invoiceId: id,
          journalEntryId: standing.entry.id,
        })
        journalEntry = standing.entry
      }
      if (journalEntry) {
        journalEntryId = journalEntry.id

        // Periodiserade lines: create schedules + catch-up dissolutions now
        // that the revenue entry exists. Failures are logged, never fatal:
        // the verifikat is committed. Skipped when the user edited the lines:
        // the generated 29xx deferral may no longer exist in what was booked,
        // and a schedule would then dissolve an interim balance that was
        // never credited. User-edited lines book exactly as reviewed.
        if (!customLines) {
          const accrual = await createSchedulesForCustomerInvoice(
            supabase,
            companyId,
            userId,
            invoice as Invoice,
            (invoice.items as InvoiceItem[] | null) ?? [],
            journalEntry.id,
            entityType,
          )
          if (accrual.failed > 0) {
            log.error('accrual schedule creation failed on issue', {
              failed: accrual.failed,
            })
            partialFailures.push({
              step: 'accrual_schedules',
              reason: `${accrual.failed} ${accrual.failed === 1 ? 'periodisering' : 'periodiseringar'} kunde inte skapas`,
            })
          }
          // An upplupen intäkt (17xx) posts all its months now: one that
          // could not leaves 17xx credited without its revenue until retried.
          if ((accrual.releasesFailed ?? 0) > 0) {
            partialFailures.push({
              step: 'accrual_releases',
              reason: ACCRUAL_RELEASE_FAILED_WARNING.message_sv,
            })
          }
        }

        const { error: linkError } = await supabase
          .from('invoices')
          .update({ journal_entry_id: journalEntry.id })
          .eq('id', id)
        if (linkError) {
          // Don't fail the issuance: the verifikat committed; only the link
          // failed. But log it through the structured logger so it reaches log
          // aggregation/alerting: this write silently no-ops when the
          // journal_entry_id column is missing (it was absent in production until the
          // 20260613100000 migration), which leaves mark-paid unable to detect
          // an already-booked sale.
          log.error('issue: journal_entry_id link to invoice failed', linkError, {
            journalEntryId: journalEntry.id,
          })
          partialFailures.push({
            step: 'journal_link',
            reason: 'Verifikatet skapades men kunde inte kopplas till fakturan.',
          })
        }
      } else {
        // The generator's one null: no open fiscal period covers the date.
        noOpenPeriod = true
        bookingReason = 'Ingen öppen bokföringsperiod hittades för fakturans datum.'
      }
    } catch (err) {
      log.error('failed to create invoice journal entry on issue', err as Error)
      bookingError = err
      bookingReason = getErrorMessage(err)
    }
  }

  // Fail-closed only when inline booking was supposed to happen: deferred
  // (#967) and cash-method invoices are legitimately unbooked at this point.
  if (booksOnIssue && !journalEntryId) {
    // Kept issued: as a draft it could be booked twice. Bokför finishes it,
    // and links a verifikat that stands (standingSaleOf).
    if (booksUnread) {
      return { ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' }
    }
    const left = await putBackUnbookedDraft(supabase, companyId, id, log, { unpinPayee: !!opts.printedDefaultPayee })
    // Still issued: no answer calls it a draft. Bokför finishes it, as above.
    if (left.state !== 'draft') return { ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' }
    // An invoice date without an open fiscal year (the generator's one null)
    // is the person's to fix (create the year, or change the date), not a
    // failure of the server: once the draft is back.
    const refusal =
      noOpenPeriod
        ? await invoiceDatePeriodRefusal(supabase, companyId, invoice.invoice_date, { dateCanChange: true })
        : null
    if (refusal) return { ok: false, ...refusal }
    return {
      ok: false,
      errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED',
      reason: bookingReason,
      ...(bookingError !== undefined ? { bookingError } : {}),
    }
  }

  return { ok: true, journalEntryId, partialFailures }
}

/**
 * The kontantfaktura's half of the issue step (crm#1281): the invoice was
 * just flipped to 'sent' by the compare-and-set above, so settle it in full
 * on its fakturadatum to the chosen account, booking the sale and the
 * payment as one cash verifikat (settleInvoicePayment with
 * recognizeSaleAtPayment: the kontantmetoden shape in either method).
 *
 * Fail closed like the registration path: when the payment is refused (a
 * locked or missing period, an account outside the chart) the settlement has
 * already cancelled anything it posted, nothing is booked, and the invoice
 * goes back to draft, without the öresavrundning the issue wrote on it
 * (`choiceWritten`), so nobody delivers a receipt the ledger does not have.
 * A verifikat that stands all the same keeps the invoice issued
 * (VOUCHER_POSTED_NOT_LINKED). On success the in-memory row reads paid, so the
 * archived PDF is the receipt the customer gets (BETALD with the date).
 */
async function settleAtIssue(
  opts: IssueAndBookOptions,
  { settlementAccountNumber, oreRoundingShown }: NonNullable<IssueAndBookOptions['paidAtIssue']>,
  entityType: EntityType,
  choiceWritten: boolean,
): Promise<MarkSentAndBookResult> {
  const { supabase, companyId, userId, invoice, settings, log } = opts
  const remaining = invoice.remaining_amount ?? roundOre(invoice.total - (invoice.paid_amount ?? 0))

  // The answer of a settlement that failed, with the draft put back. An
  // invoice that stays issued is never called a draft, and one whose
  // verifikat stands says so: booked again, its sale and moms count twice.
  const refused = async (refusal: Extract<MarkSentAndBookResult, { ok: false }>): Promise<MarkSentAndBookResult> => {
    const left = await putBackUnbookedDraft(supabase, companyId, invoice.id, log, { clearRounding: choiceWritten, unpinPayee: !!opts.printedDefaultPayee })
    // Paid by another request meanwhile: the verifikat that stands is its own.
    if (left.state === 'booked' && refusal.errorCode !== 'INVOICE_PAID_RACE') {
      return { ok: false, errorCode: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: left.journalEntryId, voucher: left.voucher, invoice_id: invoice.id } }
    }
    if (left.state === 'issued' && refusal.errorCode === 'INVOICE_MARK_SENT_BOOK_FAILED') {
      return { ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' }
    }
    return refusal
  }

  let settled: Awaited<ReturnType<typeof settleInvoicePayment>>
  try {
    // Made from a webshop order: the series its store books the order's
    // payment method in, the one Bokför would use.
    const voucherSeries = await paidAtIssueOrderSeries(supabase, companyId, invoice.id)
    settled = await settleInvoicePayment(supabase, companyId, userId, {
      invoice: { ...(invoice as Invoice), status: 'sent' },
      paymentAmountInInvoiceCurrency: remaining,
      paymentDate: invoice.invoice_date,
      accountingMethod: settings.accounting_method || 'accrual',
      entityType,
      settlementAccountNumber,
      paymentSource: 'manual',
      recognizeSaleAtPayment: true,
      oreRoundingShown,
      ...(voucherSeries ? { voucherSeries } : {}),
    })
  } catch (err) {
    log.error('kontantfaktura: settlement at issue threw', err as Error)
    return refused({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED', reason: getErrorMessage(err), bookingError: err })
  }

  if (!settled.ok) {
    switch (settled.code) {
      case 'BOOKKEEPING_ERROR':
        return refused({
          ok: false,
          errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED',
          reason: getErrorMessage(settled.error),
          bookingError: settled.error,
        })
      case 'UPDATE_FAILED':
      // Refusals of caller-supplied rows: the kontantfaktura passes none, so
      // these are not reached; fail closed if they ever are.
      case 'INVOICE_PAID_LINES_UNBALANCED':
      case 'INVOICE_PAID_ORE_LEFT':
      case 'PAYMENT_ALREADY_RECORDED':
        log.error('kontantfaktura: settlement at issue failed', settled.code === 'UPDATE_FAILED' ? settled.error as Error : undefined)
        return refused({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' })
      case 'SALE_FIRST_REFUSED':
        // Not reached: the cash entry books the kontantfaktura's sale itself,
        // so settleInvoicePayment plans no sale first for it. Fail closed if
        // it ever does: nothing was written.
        log.error('kontantfaktura: settlement at issue planned a sale first', undefined, {
          refusalCode: settled.refusal.code,
        })
        return refused({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' })
      default:
        return refused({ ok: false, errorCode: settled.code })
    }
  }

  // The issue's tail (archive, delivery, invoice.sent) renders from this row.
  Object.assign(invoice, {
    status: settled.newStatus,
    paid_amount: settled.newPaidAmount,
    remaining_amount: settled.newRemaining,
    paid_at: settled.paidAt,
  })
  return { ok: true, journalEntryId: settled.journalEntryId, partialFailures: [] }
}

/**
 * Put an issued invoice back to draft when nothing is booked for it: the
 * compare-and-set only matches status 'sent' with no journal_entry_id. Used when the verifikat was refused
 * (above) and when an email to an invoice that books nothing at issue
 * (kontantmetoden, deferred booking, a proforma) failed: nothing irreversible
 * happened, so the send can simply be retried. Returns whether the draft was
 * restored.
 *
 * A verifikat can be posted without being linked (its answer was lost, or a
 * payment's cancellation failed), and a draft put back would then be booked a
 * second time. So the books are asked first; one that stands, or books that
 * cannot be read, leave the invoice issued.
 *
 * What refused the verifikat can refuse the way back too: a session whose
 * active company was switched in another tab, or whose membership was taken
 * away, no longer sees the invoice it just issued. It would stay issued with
 * no verifikat, so the books are read on the service role, and the step this
 * process took is undone there when the caller's own client matches no row.
 */
export async function restoreUnbookedDraft(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  log: Logger,
  /** The issue pinned the printed default (printedDefaultPayee): the draft chooses no account again. */
  options: { unpinPayee?: boolean } = {},
): Promise<boolean> {
  return (await putBackUnbookedDraft(supabase, companyId, invoiceId, log, options)).state === 'draft'
}

/**
 * restoreUnbookedDraft with why a draft was not put back: a verifikat stands, or the invoice is issued and nothing more is known.
 * `clearRounding`: the issue wrote the draft's öresavrundning, which had no choice of its own.
 */
async function putBackUnbookedDraft(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  log: Logger,
  options: { clearRounding?: boolean; unpinPayee?: boolean } = {},
): Promise<{ state: 'draft' | 'issued' } | { state: 'booked'; journalEntryId: string; voucher: string }> {
  try {
    const service = createServiceClient()
    const { data: posted, error } = await service
      .from('journal_entries')
      .select('id, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .eq('source_id', invoiceId)
      .eq('status', 'posted')
      // A storno names the sale it reversed, which then stands no more.
      .neq('source_type', 'storno')
      .limit(1)
    if (error) throw dbError(error)
    if (posted && posted.length > 0) {
      log.error('an unlinked verifikat stands for the invoice: left issued', undefined, { invoiceId, journalEntryId: posted[0]!.id })
      return { state: 'booked', journalEntryId: posted[0]!.id as string, voucher: formatVoucher(posted[0]!) }
    }
    if (await setBackToDraft(supabase, companyId, invoiceId, log, options)) return { state: 'draft' }
    const restored = await setBackToDraft(service, companyId, invoiceId, log, options)
    if (restored) log.warn('restored the draft of an unbooked invoice its own session no longer reached', { invoiceId })
    return { state: restored ? 'draft' : 'issued' }
  } catch (err) {
    log.error('could not tell whether the invoice is booked, or restore its draft: left issued', err as Error, { invoiceId })
    return { state: 'issued' }
  }
}

async function setBackToDraft(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  log: Logger,
  options: { clearRounding?: boolean; unpinPayee?: boolean } = {},
): Promise<boolean> {
  const invoices = () => supabase.from('invoices')
  const { data, error } = await (options.unpinPayee
    ? invoices()
        .update({ status: 'draft', ore_rounding: options.clearRounding ? null : undefined, payment_cash_account_id: null, payment_details: null })
        .eq('id', invoiceId)
        .eq('company_id', companyId)
        .eq('status', 'sent')
        .is('journal_entry_id', null)
        .select('id')
    : invoices()
        .update({ status: 'draft', ore_rounding: options.clearRounding ? null : undefined }) // undefined is not sent
        .eq('id', invoiceId)
        .eq('company_id', companyId)
        .eq('status', 'sent')
        .is('journal_entry_id', null)
        .select('id'))
  if (error) {
    log.error('failed to restore the draft of an unbooked invoice', error)
    return false
  }
  return Array.isArray(data) && data.length > 0
}

/**
 * Issue a draft invoice without sending an email: assign the F-number, flip
 * the status to 'sent', and (under faktureringsmetoden with inline booking)
 * create and link the revenue verifikat. Exactly the mark-sent semantics for
 * a non-credit-note invoice; used by both POST /api/invoices/[id]/mark-sent
 * and POST /api/invoices/bulk-book so the two can never drift apart.
 *
 * Under kontantmetoden or deferred booking (#967) the invoice is marked sent
 * without a journal entry, matching mark-sent.
 */
export async function issueAndBookInvoice(
  opts: IssueAndBookOptions,
): Promise<IssueAndBookResult> {
  const { supabase, companyId, invoice, settings, log } = opts

  // Before the number below is taken: a draft without a customer (crm#263)
  // is refused while it is still unnumbered and deletable.
  if (invoiceLacksCustomer(invoice)) {
    return { ok: false, errorCode: 'INVOICE_CUSTOMER_MISSING' }
  }

  // A kontantfaktura (crm#1281) only for a plain faktura without custom
  // lines: refused here, for every door, before the payee is frozen or a
  // number taken, so nothing has changed when it refuses.
  if (opts.paidAtIssue) {
    const reason = paidAtIssueBlockReason(invoice, { customLines: opts.customLines })
    if (reason) {
      return { ok: false, errorCode: 'INVOICE_PAID_AT_ISSUE_NOT_ALLOWED', details: { reason } }
    }
    // The account it is paid to (crm#2324): 19xx, 1686 or a store's
    // payment-method account, never anything else.
    const accountRefusal = await paidAtIssueAccountRefusal(supabase, companyId, opts.paidAtIssue.settlementAccountNumber)
    if (accountRefusal) {
      return { ok: false, errorCode: 'INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED', details: accountRefusal }
    }
  }

  // The rate the invoice is issued at (no-op in kronor). Custom lines are in
  // kronor at the rate the draft holds, so they keep it.
  if (!opts.customLines) {
    await refreshDraftRate(supabase, companyId, invoice, { alreadyDelivered: opts.alreadyDelivered })
  }

  // An invoice that chose a bank account freezes that account's payee now,
  // from the account as it is at issue; a chosen account that can no longer
  // be used blocks issue instead of silently printing the company default.
  const payeeSnapshot = await snapshotInvoicePayee(supabase, companyId, invoice as Invoice)
  if (!payeeSnapshot.ok) {
    return { ok: false, errorCode: payeeSnapshot.code, details: payeeSnapshot.details }
  }
  ;(invoice as Invoice).payment_details = payeeSnapshot.payee

  const refused = issuable(invoice, settings) ?? (await registrationIssueRefusal(supabase, companyId, invoice))
  if (refused) return { ok: false, errorCode: refused.code, details: refused.details }

  // Assign the number only after all payment-instruction guards pass.
  try {
    await ensureInvoiceNumber(supabase, companyId, invoice as Invoice)
  } catch (err) {
    log.error('failed to assign invoice number on mark-sent', err as Error)
    const failure = invoiceNumberingFailure(err, 'INVOICE_CREATE_NUMBER_ASSIGN_FAILED')
    return {
      ok: false,
      errorCode: failure.code,
      ...(failure.details ? { details: failure.details } : {}),
      ...(failure.messageSv ? { messageSv: failure.messageSv, messageEn: failure.messageEn } : {}),
    }
  }

  const linkFailures = await renewPaymentLinkOfEarlierTry(supabase, companyId, opts.userId, invoice, log)

  const issued = await markInvoiceSentAndBook(opts)
  if (!issued.ok) {
    return {
      ok: false,
      errorCode: issued.errorCode,
      ...(issued.details ? { details: issued.details } : {}),
      ...(issued.messageSv ? { messageSv: issued.messageSv, messageEn: issued.messageEn } : {}),
      ...(issued.reason !== undefined ? { reason: issued.reason } : {}),
      ...(issued.bookingError !== undefined ? { bookingError: issued.bookingError } : {}),
    }
  }
  const { journalEntryId, partialFailures } = issued

  if (partialFailures.some((failure) => failure.step === 'journal_link')) {
    return {
      ok: false,
      errorCode: 'INVOICE_MARK_SENT_REPAIR_REQUIRED',
      details: { failure_steps: ['journal_link'] },
    }
  }

  partialFailures.push(
    ...linkFailures,
    ...(await finishIssuedInvoice({ ...opts, journalEntryId, recordDelivery: true })),
  )
  return { ok: true, journalEntryId, partialFailures }
}

/**
 * The tail of an issue that went through: archive the PDF as underlag (so it
 * stays retrievable even if the invoice row is later cancelled), record the
 * delivery when the invoice was delivered outside Accounted's email
 * (mark-sent, Peppol), and emit invoice.sent. Also how a door finishes an
 * invoice that is issued and booked but whose own delivery failed (the
 * verifikat is never undone), then without the delivery record. Returns the
 * failed steps; the issue itself is already committed.
 */
export async function finishIssuedInvoice(
  opts: IssueAndBookOptions & { journalEntryId: string | null; recordDelivery: boolean },
): Promise<IssuePartialFailure[]> {
  const { supabase, companyId, userId, invoice, settings, log, journalEntryId } = opts
  const failures: IssuePartialFailure[] = []
  const isRealInvoice = !invoice.document_type || invoice.document_type === 'invoice'

  if (isRealInvoice) {
    const pdfFailure = await archiveIssuedInvoicePdf({
      supabase,
      companyId,
      userId,
      invoice,
      settings,
      journalEntryId,
      log,
    })
    if (pdfFailure) failures.push(pdfFailure)
  }

  if (opts.recordDelivery) {
    try {
      await recordManualInvoiceDelivery({
        supabase,
        companyId,
        userId,
        invoiceId: invoice.id,
      })
    } catch (err) {
      log.error('failed to record manual invoice delivery', err as Error)
      failures.push({
        step: 'delivery_history',
        reason: 'Utskicket kunde inte sparas i fakturans historik.',
      })
    }
  }

  await emitInvoiceSent({ supabase, companyId, userId, invoice: invoice as Invoice, settings, log })

  return failures
}
