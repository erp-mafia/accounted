import type { SupabaseClient } from '@supabase/supabase-js'
import { bookedEntryOf } from '@/lib/bookkeeping/booked-entry-of'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { createInvoiceJournalEntry, type InvoiceJournalEntryOptions } from '@/lib/bookkeeping/invoice-entries'
import {
  ACCRUAL_RELEASE_FAILED_WARNING,
  createSchedulesForCustomerInvoice,
} from '@/lib/bookkeeping/accruals/from-invoices'
import { cancelOrphanedPaymentEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { deliveredInvoiceDocument } from '@/lib/core/documents/delivered-invoice-document'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { unlinkedVerifikatRefusal, type UnlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import type { Logger } from '@/lib/logger'
import type { Customer, EntityType, Invoice, InvoiceItem } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'

// Statuses where the revenue entry can still be created afterwards. Paid and
// partially paid invoices are excluded: a payment that reached one without a
// verifikat booked either the whole sale (kontantmetoden, before a switch of
// method), which this step would double-post, or only the 1510 clearing (a
// deferring company's payment before sale-first.ts), which is corrected by a
// rättelse. Every settlement door now books the sale first, through
// bookInvoice, while the invoice is still in one of these statuses.
export const INVOICE_BOOKABLE_STATUSES = ['sent', 'overdue']

/** The text of the verifikat of a received självfaktura, as its registration writes it; nothing for our own invoice. */
export function invoiceEntryText(
  invoice: Pick<Invoice, 'is_self_billed' | 'external_invoice_number'>,
): Pick<InvoiceJournalEntryOptions, 'descriptionPrefix' | 'numberOverride'> {
  return invoice.is_self_billed ? { descriptionPrefix: 'Självfaktura', numberOverride: invoice.external_invoice_number ?? null } : {}
}

export interface BookDeferredWarning {
  code: string
  message: string
}

export type BookInvoiceDeferredResult =
  | {
      ok: true
      /** The invoice row as returned by the CAS-guarded link update. */
      invoice: Invoice
      journalEntryId: string
      warnings: BookDeferredWarning[]
    }
  | {
      ok: false
      /** Typed bookkeeping error: map with errorResponse()/getErrorMessage(). */
      kind: 'domain'
      error: unknown
    }
  | {
      ok: false
      kind: 'code'
      errorCode: string
      details?: Record<string, unknown>
    }

/**
 * The deferred "Bokför" core (#967): create the revenue verifikat for an
 * already-sent invoice and claim it with a CAS-guarded link. Shared by
 * POST /api/invoices/[id]/book and POST /api/invoices/bulk-book so the two
 * can never drift apart. The caller is responsible for the eligibility
 * guards (real invoice, bookable status, unbooked, accrual method).
 */
export async function bookInvoiceDeferred(opts: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  invoice: Invoice & {
    customer?: (Customer & { name?: string }) | { name?: string } | null
    items?: InvoiceItem[] | null
  }
  entityType: EntityType
  log: Logger
  /** The verifikat that stands for the sale (standingSaleOf), when the caller has asked; it is linked whatever the invoice's status. */
  standing?: { id: string } | null
}): Promise<BookInvoiceDeferredResult> {
  const { supabase, companyId, userId, invoice, entityType, log } = opts
  const id = invoice.id

  let standing = opts.standing ?? null
  if (opts.standing === undefined) {
    const found = await standingSaleOf(supabase, companyId, invoice, log)
    if (!found.ok) {
      return found.refusal
        ? { ok: false, kind: 'code', errorCode: found.refusal.code, details: { ...found.refusal.details } }
        : { ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_FAILED' }
    }
    standing = found.entry
  }

  let journalEntry: { id: string } | null
  try {
    journalEntry = standing ?? await createInvoiceJournalEntry(
      supabase,
      companyId,
      userId,
      invoice as Invoice,
      entityType,
      invoice.customer?.name,
      // The posting port's event, while POSTING_EVENTS is on: the person (or
      // the approved operation) booked the invoice with the Bokför step.
      { ...invoiceEntryText(invoice), posting: () => ({ linkBasis: linkBasisColumns('user_created') }) },
    )
  } catch (err) {
    if (isBookkeepingError(err)) {
      return { ok: false, kind: 'domain', error: err }
    }
    log.error('deferred invoice booking failed', err as Error, { invoiceId: id })
    return { ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_FAILED' }
  }

  // Returns null ONLY when no fiscal period covers invoice_date (other
  // failures throw). Nothing was posted, so a plain error is safe.
  if (!journalEntry) {
    return {
      ok: false,
      kind: 'code',
      errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: invoice.invoice_date },
    }
  }

  // CAS-guarded link: only claim the invoice if it is still unbooked, still
  // in a bookable status, and still uncredited. A concurrent
  // book/mark-paid/credit that got there first would otherwise leave this
  // entry double-posting revenue, so cancel it.
  let claim = supabase
    .from('invoices')
    .update({ journal_entry_id: journalEntry.id })
    .eq('id', id)
    .eq('company_id', companyId)
    .is('journal_entry_id', null)
    .is('credited_invoice_id', null)
  if (!standing) claim = claim.in('status', INVOICE_BOOKABLE_STATUSES)
  const { data: linked, error: linkError } = await claim.select().single()

  if (linkError || !linked) {
    // Only a verifikat this call posted is taken back: never the one that
    // stood, nor one another request found and linked since it was posted here.
    if (!standing && !(await isLinkedHere(supabase, companyId, invoice, journalEntry.id, log))) {
      await cancelOrphanedPaymentEntry(
        supabase,
        companyId,
        userId,
        journalEntry.id,
        'Bokföring av kundfaktura avbröts: fakturan bokfördes samtidigt av en annan begäran.',
      )
    }
    return { ok: false, kind: 'code', errorCode: 'INVOICE_BOOK_CONFLICT' }
  }

  const warnings: BookDeferredWarning[] = []

  // The send flow archived the exact delivered PDF before this deferred
  // journal entry existed. Attach the newest successful delivery snapshot now.
  const delivered = await deliveredInvoiceDocument(supabase, companyId, id, userId)
  const deliveryDocumentId = delivered.ok ? delivered.documentId : null

  if (!delivered.ok) {
    // The last reader's refusal; when the service reader was asked, the
    // session's (expected on the service role) rides along.
    log.error('failed to find delivered invoice PDF for deferred booking', delivered.error, {
      invoiceId: id,
      ...(delivered.sessionError
        ? { sessionReadCode: delivered.sessionError.code, sessionReadError: delivered.sessionError.message }
        : {}),
    })
    warnings.push({
      code: 'PDF_LINK_FAILED',
      message: 'Fakturan bokfördes, men den arkiverade PDF-filen kunde inte kopplas till verifikationen.',
    })
  } else if (deliveryDocumentId) {
    try {
      await linkToJournalEntry(
        supabase,
        companyId,
        deliveryDocumentId,
        journalEntry.id,
        // The delivered PDF of this invoice on the invoice's own verifikat.
        linkBasisColumns('system_derived'),
      )
    } catch (err) {
      log.error('failed to link delivered invoice PDF on deferred booking', err as Error, {
        invoiceId: id,
        documentId: deliveryDocumentId,
      })
      warnings.push({
        code: 'PDF_LINK_FAILED',
        message: 'Fakturan bokfördes, men den arkiverade PDF-filen kunde inte kopplas till verifikationen.',
      })
    }
  }

  // Periodiseringar ride on the revenue entry, so they can only be created
  // now. Non-blocking: the entry is committed (immutable); a schedule
  // failure is surfaced as a warning and retried from the periodiseringar
  // page.
  try {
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
      warnings.push({
        code: 'ACCRUAL_SCHEDULE_FAILED',
        message:
          'Fakturan bokfördes, men en eller flera periodiseringar kunde inte ' +
          'skapas. Kontrollera under Bokföring → Periodiseringar.',
      })
    }
    if ((accrual.releasesFailed ?? 0) > 0) {
      warnings.push({ code: ACCRUAL_RELEASE_FAILED_WARNING.code, message: ACCRUAL_RELEASE_FAILED_WARNING.message_sv })
    }
  } catch (err) {
    log.error('accrual schedule creation failed on deferred booking', err as Error, { invoiceId: id })
    warnings.push({
      code: 'ACCRUAL_SCHEDULE_FAILED',
      message:
        'Fakturan bokfördes, men periodiseringarna kunde inte skapas. ' +
        'Kontrollera under Bokföring → Periodiseringar.',
    })
  }

  return { ok: true, invoice: linked as Invoice, journalEntryId: journalEntry.id, warnings }
}

/**
 * The posted verifikat of an invoice that names none: the answer to its
 * booking was lost, or the link was not written, when it was issued
 * (issue-and-book-invoice.ts) or, a received självfaktura, registered
 * (self-billed-sale.ts). It is linked, and a second one is never posted. Not
 * ok when the books could not be read, and, with the refusal to answer, when a
 * payment already booked the sale in one verifikat (a kontantfaktura) that the
 * invoice does not name.
 */
export async function standingSaleOf(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'id'>,
  log: Logger,
): Promise<{ ok: true; entry: { id: string } | null } | { ok: false; refusal?: UnlinkedVerifikatRefusal }> {
  try {
    const booked = await bookedEntryOf(supabase, companyId, 'invoice_created', invoice.id)
    if (booked?.status === 'posted') return { ok: true, entry: { id: booked.id } }
    const refusal = await unlinkedVerifikatRefusal(supabase, companyId, [invoice.id], 'sale')
    return refusal ? { ok: false, refusal } : { ok: true, entry: null }
  } catch (err) {
    log.error('invoice booking stopped: a verifikat already posted could not be ruled out', err as Error, { invoiceId: invoice.id })
    return { ok: false }
  }
}

/**
 * Whether another request linked this very verifikat to the invoice: one that
 * books the same invoice links a verifikat that stands (above), so it may have
 * taken the one posted here a moment ago. Unread, it is left standing, and the
 * log names it.
 */
async function isLinkedHere(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'id'>,
  journalEntryId: string,
  log: Logger,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoices')
    .select('journal_entry_id')
    .eq('id', invoice.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    log.error('verifikat of an invoice left standing: whether the invoice names it could not be read', error, { invoiceId: invoice.id, journalEntryId })
    return true
  }
  return (data as { journal_entry_id: string | null } | null)?.journal_entry_id === journalEntryId
}
