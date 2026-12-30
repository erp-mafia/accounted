/**
 * Credit an issued customer invoice with a kreditfaktura ("Kreditera").
 *
 * One implementation behind every door. The dashboard creates the credit
 * note as a draft (POST /api/invoices with credited_invoice_id:
 * createCreditNoteDraft, or draftPartialCredit with lines) and issues it when
 * the user sends it or marks it sent (issueCreditNoteDraft); the v1 route (POST /invoices/{id}/credit) and the
 * MCP executor (gnubok_credit_invoice) do both in one call (creditInvoice).
 * Before this each of the three held its own copy and they had drifted: v1
 * and MCP copied the items without the ROT/RUT and periodisering fields (the
 * reversal then credited 1510 for the whole total and left 1513 standing,
 * and reversed deferred revenue on 30xx while the schedule kept dissolving),
 * v1 dropped override revenue accounts, a self-billed original was numbered
 * "KR-null" or after its id, MCP and the dashboard credited a credit note
 * (a second reversal of the same sale), and v1/MCP flipped the original to
 * 'credited' before the verifikat existed, keeping an issued credit note
 * with no verifikat when the period was missing or locked. The supplier
 * side was merged the same way (lib/supplier-invoices/credit.ts, #2980).
 *
 * What a credit does (ML 17 kap 22-23 §): the credit note gets its own
 * number (KR-<the original's number>), refers to the original and mirrors
 * it line for line with negated amounts, the same VAT, payee, ROT/RUT and
 * periodisering fields, so the reversing verifikat is the exact mirror of
 * the original's (Cr 1513 for Skatteverket's share and Cr 1510 for the
 * customer's on ROT/RUT, Dr 29xx where revenue is still deferred). The seller
 * reduces utgående moms in the credit note's period, dated today in
 * Stockholm, which must be open: the period is checked before anything is
 * written. Issue is fail closed: the original is flipped to 'credited' only
 * after the verifikat exists, and a draft whose verifikat could not be posted
 * goes back to draft for a retry (issueCreditNote is idempotent).
 *
 * A deferred-booking original (#967) that was never booked is booked first,
 * on its own date, through the Bokför step (accounted#45): the sale and its
 * credit are both affärshändelser, and a reversal of a sale the books never
 * recorded would understate revenue and utgående moms. When the original
 * cannot be booked the credit is refused before anything is written.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { checkBookingPeriod } from '@/lib/bookkeeping/booking-period'
import { creditBooksOriginalFirst } from '@/lib/bookkeeping/booking-mode'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { foreignInvoiceVatRate } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { scheduleCollectionForwardDrain } from '@/lib/collections/forward-hook'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import type { AccountingMethod, CompanySettings, CreditNote, Invoice, InvoiceItem } from '@/types'
import {
  buildCreditNoteFields,
  creditNoteNumber,
  creditNoteOriginalReference,
} from './build-credit-note'
import { buildCreditNoteItem } from './build-credit-note-item'
import {
  CREDIT_NOTE_DATE,
  creditDraftRefusal,
  creditIssueFailureCode,
  creditNoteNeedsJournalEntry,
  issueCreditNote,
  originalBookingRefusal,
  type CreditIssueFailureCode,
  type CreditNoteIssueFailure,
  type CreditNoteOriginalInvoice,
} from './issue-credit-note'
import { bookInvoice } from './book-service'
import { noFiscalYearRefusal } from './invoice-date-period-refusal'
import { archiveIssuedInvoicePdf, restoreUnbookedDraft, type IssuePartialFailure } from './issue-and-book-invoice'
import { recordManualInvoiceDelivery } from './invoice-deliveries'
import { readCreditDeductionNotice, type CreditDeductionNotice } from './credit-deduction-notice'
import { isCreditableInvoiceStatus } from '@/lib/bookkeeping/creditable-statuses'
import {
  creditsCoverInvoice,
  hasActiveCreditNote,
  invoiceOpenAmount,
  issuedCreditedShare,
  issuedCreditsCoverInvoice,
  type CreditNoteAgainstInvoice,
} from '@/lib/bookkeeping/invoice-open-amount'
import {
  asksForSameCredit,
  createPartialCreditNoteDraft,
  currentOreRounding,
  partialCreditLedgerRefusal,
  partialCreditNoteFields,
  partialCreditNoteItems,
  partialCreditNoteLines,
  partialCreditNoteNumber,
  partialCreditOriginalRefusal,
  planPartialCredit,
  readCreditedOreRounding,
  readEarlierCreditNotes,
  readPaidInvoiceOreRounding,
  unfinishedPartialCredit,
  withCurrentOreRounding,
  withOreRounding,
  type EarlierCreditNote,
  type PartialCreditLine,
} from './partial-credit'

/** The joined row a credit note is created and issued from. */
const CREDIT_ROW_SELECT = '*, customer:customers(*), items:invoice_items(*)'

/**
 * The original as a credit reads it: the credit note's row, and the credit
 * notes already against it (creditNoteRefusal reads a partial credit off them).
 */
const ORIGINAL_ROW_SELECT = `${CREDIT_ROW_SELECT}, credit_notes:invoices!credited_invoice_id(id, status, creation_complete, total, deduction_total)`

type CreditRow = CreditNote & {
  customer?: { name?: string | null } | null
  items?: InvoiceItem[] | null
}

export interface CreditRefusal {
  code: string
  details?: Record<string, unknown>
  /** The refusal's own sentences (a date no fiscal year covers names it), answered instead of the registry's. */
  messageSv?: string
  messageEn?: string
}

/**
 * What creditNoteRefusal reads off the original. `total` is required: it is
 * how a credit note without a link to its original is recognised. So is
 * `vat_treatment`: it says whether a rate on the lines is foreign.
 */
export type CreditableOriginal = Pick<Invoice, 'status' | 'total' | 'vat_treatment'> &
  Partial<Pick<Invoice, 'document_type' | 'credited_invoice_id' | 'invoice_number' | 'external_invoice_number'>> & {
    deduction_reclaimed_total?: number | null
    /**
     * The credit notes against it, when the read embeds them
     * (`credit_notes:invoices!credited_invoice_id(status, creation_complete,
     * total)`). A read without them sees none.
     */
    credit_notes?: CreditNoteAgainstInvoice[] | null
    /** The lines, when the read embeds them. A read without them sees none. */
    items?: ReadonlyArray<{ vat_rate?: number | null; line_type?: string | null }> | null
  }

/**
 * Why an invoice cannot be credited, or null when it can. The one guard
 * list every door runs, MCP staging included. A full credit (`partial`
 * false, the default) is refused once part of the invoice is credited: the
 * rest is credited with lines.
 */
export function creditNoteRefusal(
  original: CreditableOriginal,
  options: { partial?: boolean } = {},
): CreditRefusal | null {
  if (original.document_type && original.document_type !== 'invoice') {
    return { code: 'INVOICE_CREDIT_NOT_INVOICE', details: { document_type: original.document_type } }
  }
  // A credit note is document_type 'invoice' too: crediting it would post a
  // second reversal of the same sale (Dr revenue/26xx, Cr 1510 again). One
  // imported without a link to its original is recognised by its total
  // below zero (isCreditNoteDocument), whatever status the import gave it.
  if (isCreditNoteDocument(original)) {
    return { code: 'INVOICE_CREDIT_NOT_INVOICE', details: { reason: 'credit_note' } }
  }
  if (original.status === 'credited') {
    return { code: 'INVOICE_CREDIT_ALREADY_CREDITED' }
  }
  // A line at a foreign VAT rate (an imported OSS row): its credit note
  // cannot be booked (generatePerRateLines refuses it), so no draft is made.
  const foreignRate = foreignInvoiceVatRate(original.items, original.vat_treatment)
  if (foreignRate !== null) {
    return { code: 'INVOICE_BOOKING_FOREIGN_VAT_RATE', details: { vat_rate: foreignRate } }
  }
  // 'partially_paid' is not here, and that is a real gap, not a rule: an
  // ändringsfaktura per ML (2023:200) 17 kap 22-23 §§ references the
  // original's löpnummer whatever has been paid. It is not widened here
  // alone because issueCreditNote() flips the original to 'credited' with the
  // same three-status compare-and-set, AFTER the reversing verifikat is
  // posted: widening only this check would post an immutable voucher and
  // then fail on the flip. 'draft' (never issued, no löpnummer to reference)
  // and 'cancelled' are refused either way.
  if (!isCreditableInvoiceStatus(original.status)) {
    return { code: 'INVOICE_CREDIT_NOT_SENT', details: { current_status: original.status } }
  }
  // A refused ROT/RUT share booked onto the customer (rot_rut_reclaim) moved
  // kronor from 1513 to 1510 after issue; the credit note reverses the
  // issue-time split and would leave a phantom fordran on 1510 and a phantom
  // liability on 1513. Reverse the reclaim voucher first.
  if (Number(original.deduction_reclaimed_total ?? 0) > 0) {
    return {
      code: 'INVOICE_CREDIT_ROT_RUT_RECLAIMED',
      details: { deduction_reclaimed_total: original.deduction_reclaimed_total },
    }
  }
  // Self-billed originals carry their number in external_invoice_number
  // (issue #1820); an issued invoice without either cannot be referred to.
  if (!creditNoteOriginalReference({
    invoice_number: original.invoice_number ?? null,
    external_invoice_number: original.external_invoice_number ?? null,
  })) {
    return { code: 'INVOICE_CREDIT_NO_NUMBER' }
  }
  // A credit note that does not cover the invoice is a partial credit: a
  // second full one would credit the credited rows again (the cap trigger
  // refuses it at insert). A full one, a draft still to issue among them, is
  // the credit this door reuses.
  if (
    !options.partial &&
    hasActiveCreditNote(original.credit_notes) &&
    !creditsCoverInvoice(original, original.credit_notes)
  ) {
    return {
      code: 'INVOICE_CREDIT_PARTIALLY_CREDITED',
      details: { credited_amount: issuedCreditedShare(original.credit_notes) },
    }
  }
  return null
}

export type CreditNoteDraftResult =
  | { ok: true; creditNote: CreditRow; outcome: 'created' | 'existing' | 'reopened' }
  | {
      ok: false
      code: 'INVOICE_CREATE_INSERT_FAILED' | 'INVOICE_CREATE_ITEMS_FAILED' | 'INVOICE_CREDIT_UNDONE_BEFORE' | 'DB_ERROR'
      dbError?: { code?: string; message?: string } | null
    }

/**
 * The credit note of `original` as a draft, created once: an existing one is
 * returned (idempotent), a cancelled draft that was never booked is reopened
 * so its deterministic KR number is reused, and a half-written one (items
 * failed) is removed again. A credit note whose credit was undone
 * (lib/invoices/uncredit-invoice.ts) is never reopened: it was issued, and
 * it keeps its number. The draft says what it takes back of the öresavrundning
 * as the books stand now (readPaidInvoiceOreRounding), read before anything is
 * written, so books that cannot be read leave no draft. The caller has run
 * creditNoteRefusal. Issuing it is issueCreditNoteDraft's job: until then
 * nothing is booked and the original keeps its status.
 */
export async function createCreditNoteDraft(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  original: Invoice & { items?: InvoiceItem[] | null },
  input: { reason?: string | null },
  log: Logger,
): Promise<CreditNoteDraftResult> {
  const originalRef = creditNoteOriginalReference(original) as string
  const today = todayIsoStockholm()
  let oreRounding: number | null
  try {
    oreRounding = await readPaidInvoiceOreRounding(supabase, companyId, original)
  } catch (error) {
    log.error('credit note: the öresavrundning of its invoice could not be read', error as Error)
    return { ok: false, code: 'DB_ERROR', dbError: error as { code?: string; message?: string } }
  }
  /** A credit note that was there already, with the öresavrundning of now while it is a draft. */
  const kept = async (creditNote: CreditRow, outcome: 'existing' | 'reopened'): Promise<CreditNoteDraftResult> => {
    if (creditNote.status !== 'draft') return { ok: true, creditNote, outcome }
    try {
      return { ok: true, creditNote: await withOreRounding(supabase, companyId, creditNote, oreRounding), outcome }
    } catch (error) {
      log.error('credit note draft: its öresavrundning could not be saved', error as Error, { creditNoteId: creditNote.id })
      return { ok: false, code: 'DB_ERROR', dbError: error as { code?: string; message?: string } }
    }
  }

  // The full credit note of the original is the one numbered KR-<original>:
  // a partial credit's KR-<original>-<n> is never reused or reopened here.
  const { data: existing, error: existingError } = await supabase
    .from('invoices')
    .select(CREDIT_ROW_SELECT)
    .eq('credited_invoice_id', original.id)
    .eq('company_id', companyId)
    .eq('invoice_number', creditNoteNumber(originalRef))
    .eq('creation_complete', true)
    .maybeSingle()

  if (existingError) {
    log.error('failed to check for an existing credit note', existingError)
    return { ok: false, code: 'DB_ERROR', dbError: existingError }
  }
  if (existing) {
    if (existing.credit_undone_at) return { ok: false, code: 'INVOICE_CREDIT_UNDONE_BEFORE' }
    if (existing.status === 'cancelled' && !existing.journal_entry_id) {
      const { error: reopenError } = await supabase
        .from('invoices')
        .update({
          status: 'draft',
          invoice_date: today,
          due_date: today,
          notes: input.reason || `Krediterar faktura ${originalRef}`,
          // A draft written before the builder carried it (crm#1480).
          ore_rounding: original.ore_rounding ?? null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id)
        .eq('company_id', companyId)
        .eq('status', 'cancelled')

      if (reopenError) {
        log.error('failed to reopen cancelled credit note draft', reopenError)
        return { ok: false, code: 'DB_ERROR', dbError: reopenError }
      }

      const { data: reopened, error: reopenedError } = await supabase
        .from('invoices')
        .select(CREDIT_ROW_SELECT)
        .eq('id', existing.id)
        .eq('company_id', companyId)
        .single()

      if (reopenedError || !reopened) {
        return { ok: false, code: 'DB_ERROR', dbError: reopenedError ?? { message: 'Credit note draft not found' } }
      }
      return kept(reopened as CreditRow, 'reopened')
    }
    return kept(existing as CreditRow, 'existing')
  }

  const { data: creditNote, error: creditNoteError } = await supabase
    .from('invoices')
    .insert({
      user_id: userId,
      company_id: companyId,
      invoice_number: creditNoteNumber(originalRef),
      ...buildCreditNoteFields(original, {
        originalReference: originalRef,
        reason: input.reason,
        today,
      }),
      credited_ore_rounding: oreRounding,
      status: 'draft',
      creation_complete: false,
    })
    .select()
    .single()

  if (creditNoteError) {
    if (creditNoteError.code === '23505') {
      // A concurrent credit of the same original won: return its note.
      const { data: raced, error: racedError } = await supabase
        .from('invoices')
        .select(CREDIT_ROW_SELECT)
        .eq('credited_invoice_id', original.id)
        .eq('company_id', companyId)
        .eq('invoice_number', creditNoteNumber(originalRef))
        .eq('creation_complete', true)
        .maybeSingle()
      if (racedError) {
        log.error('credit note insert raced, and the winning note could not be read', racedError)
        return { ok: false, code: 'DB_ERROR', dbError: racedError }
      }
      if (raced?.credit_undone_at) return { ok: false, code: 'INVOICE_CREDIT_UNDONE_BEFORE' }
      if (raced) return kept(raced as CreditRow, 'existing')
    }
    log.error('credit note insert failed', creditNoteError)
    return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED', dbError: creditNoteError }
  }

  const creditNoteItems = (original.items ?? []).map((item: InvoiceItem) =>
    buildCreditNoteItem(creditNote.id, item),
  )

  const { error: itemsError } = await supabase.from('invoice_items').insert(creditNoteItems)

  if (itemsError) {
    const { error: cleanupError } = await supabase
      .from('invoices')
      .delete()
      .eq('id', creditNote.id)
      .eq('company_id', companyId)
      .eq('creation_complete', false)
    if (cleanupError) {
      log.error('failed to clean up incomplete credit note', cleanupError, {
        creditNoteId: creditNote.id,
      })
    }
    log.error('credit note items insert failed; rolled back', itemsError, {
      creditNoteId: creditNote.id,
    })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED', dbError: itemsError }
  }

  const { error: completionError } = await supabase
    .from('invoices')
    .update({ creation_complete: true, updated_at: new Date().toISOString() })
    .eq('id', creditNote.id)
    .eq('company_id', companyId)
    .eq('creation_complete', false)

  if (completionError) {
    log.error('failed to mark credit note creation complete', completionError, {
      creditNoteId: creditNote.id,
    })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED' }
  }

  const { data: complete, error: completeError } = await supabase
    .from('invoices')
    .select(CREDIT_ROW_SELECT)
    .eq('id', creditNote.id)
    .eq('company_id', companyId)
    .eq('creation_complete', true)
    .single()

  if (completeError || !complete) {
    log.error('failed to read completed credit note', completeError)
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED' }
  }

  return { ok: true, creditNote: complete as CreditRow, outcome: 'created' }
}

export interface IssueCreditNoteDraftInput {
  supabase: SupabaseClient
  companyId: string
  userId: string
  /** The credit note with customer and items joined (CREDIT_ROW_SELECT). */
  creditNote: CreditRow
  /** Full company settings: the accounting method and the archived PDF. */
  settings: CompanySettings
  log: Logger
  /**
   * Record a manual delivery once this call issued the draft ("Markera som
   * skickad"). Off where the credit note is issued without being delivered
   * (v1 credit, MCP).
   */
  recordDelivery: boolean
}

export type IssueCreditNoteDraftResult =
  | {
      ok: true
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
      /** The original's own verifikat when the issue booked it first (accounted#45). */
      originalJournalEntryId?: string
    }
  | {
      ok: false
      code:
        | 'UNKNOWN_ERROR'
        | 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND'
        | 'INVOICE_CREDIT_ALREADY_ISSUED'
        | 'INVOICE_MARK_SENT_STATUS_FAILED'
        | 'INVOICE_MARK_SENT_RACE'
        | 'INVOICE_BOOKING_FOREIGN_VAT_RATE'
        | 'INVOICE_CREDIT_NOT_SENT'
        | 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED'
        | CreditIssueFailureCode
      details?: Record<string, unknown>
      /** INVOICE_BOOK_NO_FISCAL_PERIOD: the sentence that names the date and the year to create. */
      messageSv?: string
      messageEn?: string
      failures?: CreditNoteIssueFailure[]
      /** INVOICE_CREDIT_REPAIR_REQUIRED: the verifikat that posted. */
      journalEntryId?: string | null
      /** The original's own verifikat when it was booked before the failure (accounted#45). */
      originalJournalEntryId?: string
    }


/**
 * Issue a credit-note draft: compare-and-set it to 'sent' (skipped when it
 * already is, the repair of an earlier incomplete issue), post the reversing
 * verifikat and flip the original through issueCreditNote, and put it back
 * to draft when no verifikat could be posted. Then the PDF is archived as
 * underlag and, when asked, the manual delivery recorded.
 */
export async function issueCreditNoteDraft(
  input: IssueCreditNoteDraftInput,
): Promise<IssueCreditNoteDraftResult> {
  const { supabase, companyId, userId, settings, log } = input
  let { creditNote } = input

  const accountingMethod = (settings.accounting_method || 'accrual') as AccountingMethod
  const entityType = await resolveCompanyEntityType(supabase, companyId, settings.entity_type)

  const { data: original, error: originalError } = await supabase
    .from('invoices')
    .select('id, invoice_number, external_invoice_number, status, journal_entry_id, paid_at, paid_amount, total, currency, deduction_total, ore_rounding, is_self_billed')
    .eq('id', creditNote.credited_invoice_id)
    .eq('company_id', companyId)
    .maybeSingle()

  if (originalError) {
    log.error('credit note issue: the original invoice could not be read', originalError, { creditNoteId: creditNote.id })
    return { ok: false, code: 'UNKNOWN_ERROR' }
  }
  if (!original) {
    return { ok: false, code: 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND' }
  }

  const originalInvoice = original as CreditNoteOriginalInvoice
  // Self-billed originals carry their number in external_invoice_number
  // (invoice_number is null by design); without the fallback the credit-note
  // PDF loses its ML 17 kap 22 reference to the original (issue #1820).
  const originalInvoiceNumber =
    original.invoice_number ?? original.external_invoice_number ?? undefined

  const journalEntryRequired = creditNoteNeedsJournalEntry(accountingMethod, originalInvoice)
  const isRecovery = creditNote.status === 'sent'

  if (
    isRecovery &&
    originalInvoice.status === 'credited' &&
    (!journalEntryRequired || !!creditNote.journal_entry_id)
  ) {
    return { ok: false, code: 'INVOICE_CREDIT_ALREADY_ISSUED' }
  }

  const refused = creditDraftRefusal(originalInvoice, creditNote, accountingMethod)
  if (refused) return { ok: false, ...refused }

  // A line at a foreign VAT rate cannot be booked (generatePerRateLines):
  // refused before the draft is flipped to sent.
  const foreignRate = foreignInvoiceVatRate(creditNote.items, creditNote.vat_treatment)
  if (foreignRate !== null) {
    return { ok: false, code: 'INVOICE_BOOKING_FOREIGN_VAT_RATE', details: { vat_rate: foreignRate } }
  }

  // The original can have been paid, or a payment reversed, while the draft lay unsent.
  try {
    creditNote = await withCurrentOreRounding(supabase, companyId, creditNote, original, settings)
  } catch (err) {
    log.error('credit note issue: its öresavrundning could not be read', err as Error, { creditNoteId: creditNote.id })
    return { ok: false, code: 'UNKNOWN_ERROR' }
  }

  // Compare-and-set prevents two concurrent requests from posting two journal
  // entries for the same draft.
  let statusFlipped = false
  if (!isRecovery) {
    const { data: updatedRows, error: updateError } = await supabase
      .from('invoices')
      .update({ status: 'sent' })
      .eq('id', creditNote.id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .select('id')

    if (updateError) {
      log.error('credit note status update to sent failed', updateError)
      return { ok: false, code: 'INVOICE_MARK_SENT_STATUS_FAILED' }
    }
    if (!updatedRows || updatedRows.length === 0) {
      return { ok: false, code: 'INVOICE_MARK_SENT_RACE' }
    }
    statusFlipped = true
  }

  const partialFailures: IssuePartialFailure[] = []

  const issueResult = await issueCreditNote({
    supabase,
    companyId,
    userId,
    creditNote,
    originalInvoice,
    entityType,
    accountingMethod,
    deferInvoiceBooking: !!settings.defer_invoice_booking,
    log,
  })
  // Issued: when the credited invoice is under collection, a database trigger
  // queued the credit note for the provider.
  scheduleCollectionForwardDrain(companyId)
  const journalEntryId = issueResult.journalEntryId
  const originalJournalEntryId = issueResult.originalJournalEntryId
  partialFailures.push(...issueResult.failures)

  if (!issueResult.complete) {
    // If no immutable entry was created, restoring the draft is safe and
    // lets the user fix the period/account issue before trying again.
    const draftRestored =
      statusFlipped && issueResult.journalEntryRequired && !issueResult.journalEntryId
        ? await restoreUnbookedDraft(supabase, companyId, creditNote.id, log)
        : false
    return {
      ok: false,
      ...creditIssueFailureCode(issueResult, { draftRestored }),
      failures: issueResult.failures,
      journalEntryId,
      ...(originalJournalEntryId ? { originalJournalEntryId } : {}),
    }
  }

  // Render and archive the PDF as underlag so it remains retrievable even if
  // the invoice row is later cancelled. Credit notes are real invoices
  // (document_type 'invoice'), so this mirrors the invoice path.
  const isRealInvoice = !creditNote.document_type || creditNote.document_type === 'invoice'
  if (isRealInvoice) {
    const pdfFailure = await archiveIssuedInvoicePdf({
      supabase,
      companyId,
      userId,
      invoice: creditNote as Invoice,
      settings,
      journalEntryId,
      originalInvoiceNumber,
      log,
    })
    if (pdfFailure) partialFailures.push(pdfFailure)
  }

  if (statusFlipped && input.recordDelivery) {
    try {
      await recordManualInvoiceDelivery({
        supabase,
        companyId,
        userId,
        invoiceId: creditNote.id,
      })
    } catch (err) {
      log.error('failed to record manual invoice delivery', err as Error)
      partialFailures.push({
        step: 'delivery_history',
        reason: 'Utskicket kunde inte sparas i fakturans historik.',
      })
    }
  }

  return { ok: true, journalEntryId, partialFailures, ...(originalJournalEntryId ? { originalJournalEntryId } : {}) }
}

export interface CreditInvoiceContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log: Logger
}

export type CreditInvoiceResult =
  | { ok: true; dryRun: true; preview: Record<string, unknown> }
  | {
      ok: true
      dryRun?: false
      creditNoteId: string
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
      /** The original's own verifikat when the credit booked it first (accounted#45). */
      originalJournalEntryId?: string
      /** What the credit means for the begäran om utbetalning that carries the original, if one does. */
      deductionNotice?: CreditDeductionNotice
    }
  | {
      ok: false
      code: string
      details?: Record<string, unknown>
      /** INVOICE_BOOK_NO_FISCAL_PERIOD: the sentence that names the date and the year to create. */
      messageSv?: string
      messageEn?: string
      /** A database failure behind UNKNOWN_ERROR / the insert codes. */
      error?: unknown
      /** The issue steps that failed (INVOICE_CREDIT_ISSUE_INCOMPLETE / _REPAIR_REQUIRED). */
      failures?: CreditNoteIssueFailure[]
      /** Set when a verifikat was posted before the failure (INVOICE_CREDIT_REPAIR_REQUIRED). */
      postedIds?: Record<string, string>
    }

/**
 * What the v1 door adds to a credit that went through: the one-call credit
 * issues and books the credit note and delivers nothing, and v1's send
 * refuses a credit note. The dashboard sends or marks the draft itself,
 * which records the delivery.
 */
export const CREDIT_NOTE_NOT_DELIVERED = {
  code: 'CREDIT_NOTE_NOT_DELIVERED',
  message: 'Kreditfakturan är utfärdad och bokförd men har inte skickats till kunden. Skicka PDF:en själv.',
} as const

/**
 * The same, said at the agent's approval (pending operation credit_invoice):
 * there the agent's send emails an issued credit note
 * (lib/invoices/credit-note-email.ts), so it names that send.
 */
export const CREDIT_NOTE_NOT_DELIVERED_AGENT_MESSAGE =
  'Kreditfakturan är utfärdad och bokförd men har inte skickats till kunden. gnubok_send_invoice med kreditfakturans id mejlar den, eller skicka PDF:en själv.'

/**
 * Credit `invoiceId` in one call: the refusal, the period of today when a
 * verifikat is needed, the Bokför step's dry run for a deferred original
 * that is still unbooked, the draft, its issue. A dry run answers the credit
 * note it would issue and writes nothing.
 *
 * Without `lines` the credit note mirrors the whole original. With `lines`
 * it credits those rows for those quantities (partial-credit.ts): the
 * original keeps its payment state with a lower open amount until its credit
 * notes cover it, and the one that does moves it to 'credited'.
 */
export async function creditInvoice(
  ctx: CreditInvoiceContext,
  invoiceId: string,
  input: { reason?: string | null; lines?: readonly PartialCreditLine[] | null },
  options: { dryRun?: boolean } = {},
): Promise<CreditInvoiceResult> {
  return creditInvoiceThen(ctx, invoiceId, input, options, (creditNote, credit) =>
    issueCreated(ctx, credit.original.id, creditNote, credit.companySettings, credit.today, credit.journalEntryRequired),
  )
}

/**
 * The dashboard's partial credit (POST /api/invoices with credited_invoice_id
 * and lines): every check and the draft of creditInvoice with lines, without
 * the issue. The credit page then sends it or marks it sent, and that door
 * issues it (issueCreditNoteDraft), as it does a full credit's draft. A retry
 * of the same rows and quantities answers the partial credit note that
 * stopped, for that door to finish; other rows meanwhile get
 * INVOICE_CREDIT_PARTIAL_UNFINISHED. `lines` is not empty (the schema's min).
 */
export async function draftPartialCredit(
  ctx: CreditInvoiceContext,
  invoiceId: string,
  input: { reason?: string | null; lines: readonly PartialCreditLine[] },
): Promise<Extract<CreditInvoiceResult, { ok: false }> | { ok: true; dryRun?: false; creditNote: CreditRow }> {
  if (input.lines.length === 0) return { ok: false, code: 'VALIDATION_ERROR' }
  const result = await creditInvoiceThen(ctx, invoiceId, input, {}, async (creditNote) => ({
    ok: true as const,
    creditNote,
  }))
  // No dry run was asked for.
  if (result.ok && 'preview' in result) return { ok: false, code: 'UNKNOWN_ERROR' }
  return result
}

/** Where a credit stands once its credit note exists: what issuing it needs. */
interface CreditFinishContext {
  original: Invoice
  companySettings: CompanySettings
  today: string
  journalEntryRequired: boolean
}

/**
 * creditInvoice up to the credit note it created or found (a full credit's
 * draft, a partial credit's draft, or the partial credit note a retry
 * finishes), then `finish` with it.
 */
async function creditInvoiceThen<T>(
  ctx: CreditInvoiceContext,
  invoiceId: string,
  input: { reason?: string | null; lines?: readonly PartialCreditLine[] | null },
  options: { dryRun?: boolean },
  finish: (creditNote: CreditRow, credit: CreditFinishContext) => Promise<T>,
): Promise<Extract<CreditInvoiceResult, { ok: false }> | Extract<CreditInvoiceResult, { dryRun: true }> | T> {
  const { supabase, companyId, userId, log } = ctx
  const partialLines = input.lines && input.lines.length > 0 ? input.lines : null

  const { data: original, error: fetchError } = await supabase
    .from('invoices')
    .select(ORIGINAL_ROW_SELECT)
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (fetchError) return { ok: false, code: 'UNKNOWN_ERROR', error: fetchError }
  if (!original) return { ok: false, code: 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND' }
  const originalRow = original as Invoice & {
    items?: InvoiceItem[] | null
    deduction_reclaimed_total?: number | null
    credit_notes?: CreditNoteAgainstInvoice[] | null
  }

  const refusal = creditNoteRefusal(originalRow, { partial: !!partialLines })
  // A partial credit whose issue stopped is finished by its retry, even when
  // a payment reached the original in between (partially_paid): checked
  // below, once the credit notes are read.
  const mayFinish = !!partialLines && refusal?.code === 'INVOICE_CREDIT_NOT_SENT' && originalRow.status === 'partially_paid'
  if (refusal && !mayFinish) return { ok: false, ...refusal }

  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) return { ok: false, code: 'UNKNOWN_ERROR', error: settingsError }
  if (!settings) return { ok: false, code: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' }
  const companySettings = settings as CompanySettings
  const accountingMethod = (companySettings.accounting_method || 'accrual') as AccountingMethod
  // A credit note reverses whatever actually reached the ledger: always under
  // faktureringsmetoden, under kontantmetoden once the original was paid
  // (issue #2552).
  const journalEntryRequired = creditNoteNeedsJournalEntry(accountingMethod, originalRow)
  // accounted#45: a deferred original that was never booked is booked first,
  // on its own date, by the Bokför step.
  const booksOriginalFirst = creditBooksOriginalFirst(companySettings, originalRow)

  const today = todayIsoStockholm()
  const credit: CreditFinishContext = { original: originalRow, companySettings, today, journalEntryRequired }
  let earlier: EarlierCreditNote[] = []
  if (partialLines) {
    try {
      earlier = await readEarlierCreditNotes(supabase, companyId, originalRow.id)
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
    // A retry of a partial credit that stopped finishes that credit note,
    // never a second one; any other partial credit waits for it.
    const unfinished = unfinishedPartialCredit(originalRow, earlier, { journalEntryRequired })
    if (unfinished) {
      if (!asksForSameCredit(unfinished, partialLines)) {
        return {
          ok: false,
          code: 'INVOICE_CREDIT_PARTIAL_UNFINISHED',
          details: {
            credit_note_id: unfinished.id,
            credit_note_number: unfinished.invoice_number ?? null,
            lines: partialCreditNoteLines(unfinished),
          },
        }
      }
      return finishPartialCredit(ctx, unfinished, credit, !!options.dryRun, finish)
    }
    if (refusal) return { ok: false, ...refusal }
  }

  // What this first version credits only in full (partial-credit.ts).
  if (partialLines) {
    const partialRefusal = partialCreditOriginalRefusal(originalRow, { journalEntryRequired })
    if (partialRefusal) return { ok: false, ...partialRefusal }
    try {
      const ledgerRefusal = await partialCreditLedgerRefusal(supabase, companyId, originalRow)
      if (ledgerRefusal) return { ok: false, ...ledgerRefusal }
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
  }

  // Fail closed before anything is written: the credit note is dated today
  // in Stockholm and its verifikat needs an open period for that date. A
  // missing period refuses too: the entry builder would book nothing.
  if (journalEntryRequired) {
    const periodRefusal = await creditPeriodRefusal(supabase, companyId, today)
    if (periodRefusal) return { ok: false, ...periodRefusal }
  }

  // The Bokför step's dry run is every check that booking the original runs
  // (its date's lock, a fiscal year, the accounts the lines need) and writes
  // nothing: a refusal there refuses the credit before the draft exists.
  let originalEntryPreview: unknown = null
  if (booksOriginalFirst) {
    const originalBooking = await bookInvoice(ctx, originalRow.id, { dryRun: true })
    if (!originalBooking.ok) {
      if (originalBooking.code !== 'INVOICE_BOOK_ALREADY_BOOKED') {
        const { code, details } = originalBookingRefusal(originalRow.id, originalBooking)
        return { ok: false, code, details }
      }
    } else if (originalBooking.dryRun) {
      originalEntryPreview = originalBooking.preview.journal_entry ?? null
    }
  }

  const originalRef = creditNoteOriginalReference(originalRow) as string
  if (partialLines) {
    const partial = await creditPartOfInvoice(ctx, originalRow, partialLines, earlier, input.reason, {
      settings: companySettings,
      dryRun: !!options.dryRun,
      today,
      journalEntryRequired,
      accountingMethod,
      booksOriginalFirst,
      originalEntryPreview,
    })
    if (!partial.ok || partial.dryRun) return partial
    return finish(partial.creditNote, credit)
  }
  if (options.dryRun) {
    let oreRounding: number | null
    try {
      oreRounding = await readPaidInvoiceOreRounding(supabase, companyId, originalRow)
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
    const {
      deduction_personnummer_encrypted: _encrypted,
      deduction_buyers: _buyers,
      ...fields
    } = buildCreditNoteFields(originalRow, { originalReference: originalRef, reason: input.reason, today })
    return {
      ok: true,
      dryRun: true,
      preview: {
        id: '(allocated on commit)',
        invoice_number: creditNoteNumber(originalRef),
        status: 'sent',
        document_type: 'invoice',
        ...fields,
        ...(oreRounding !== null ? { credited_ore_rounding: oreRounding } : {}),
        items: (originalRow.items ?? []).map((item) => {
          const { invoice_id: _invoiceId, ...row } = buildCreditNoteItem('', item)
          return row
        }),
        would_create_journal_entry: journalEntryRequired,
        // accounted#45: the original's own verifikat posts first, on its date.
        ...(booksOriginalFirst
          ? { would_book_original_first: true, original_journal_entry: originalEntryPreview }
          : {}),
        accounting_method: accountingMethod,
        original_invoice_number: originalRef,
      },
    }
  }

  const draft = await createCreditNoteDraft(supabase, companyId, userId, originalRow, input, log)
  if (!draft.ok) {
    return {
      ok: false,
      code: draft.code === 'DB_ERROR' ? 'UNKNOWN_ERROR' : draft.code,
      ...(draft.dbError ? { details: { pg_code: draft.dbError.code }, error: draft.dbError } : {}),
    }
  }
  return finish(draft.creditNote, credit)
}

/**
 * The partial credit of `originalRow`: the rows planned against the credit
 * notes it already has, then the dry run's answer or the draft written and
 * read back for its issue.
 */
async function creditPartOfInvoice(
  ctx: CreditInvoiceContext,
  originalRow: Invoice & { items?: InvoiceItem[] | null },
  lines: readonly PartialCreditLine[],
  earlier: readonly EarlierCreditNote[],
  reason: string | null | undefined,
  context: {
    settings: CompanySettings
    dryRun: boolean
    today: string
    journalEntryRequired: boolean
    accountingMethod: AccountingMethod
    booksOriginalFirst: boolean
    originalEntryPreview: unknown
  },
): Promise<
  | Extract<CreditInvoiceResult, { ok: false }>
  | Extract<CreditInvoiceResult, { dryRun: true }>
  | { ok: true; dryRun?: false; creditNote: CreditRow }
> {
  const { supabase, companyId, userId, log } = ctx
  const plan = planPartialCredit(originalRow, lines, earlier)
  if (!plan.ok) return { ok: false, code: plan.code, details: plan.details }

  const originalRef = creditNoteOriginalReference(originalRow) as string
  if (context.dryRun) {
    let oreRounding: number | null
    try {
      oreRounding = await readCreditedOreRounding(supabase, companyId, originalRow, plan.total, earlier, context.settings)
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
    const {
      deduction_personnummer_encrypted: _encrypted,
      deduction_buyers: _buyers,
      ...fields
    } = partialCreditNoteFields(originalRow, plan, {
      originalReference: originalRef,
      reason,
      today: context.today,
      oreRounding,
    })
    const creditNotesAfter = [...earlier, { status: 'sent', creation_complete: true, total: fields.total }]
    return {
      ok: true,
      dryRun: true,
      preview: {
        id: '(allocated on commit)',
        invoice_number: partialCreditNoteNumber(originalRef, earlier.length + 1),
        status: 'sent',
        document_type: 'invoice',
        ...fields,
        items: partialCreditNoteItems('', plan).map(({ invoice_id: _invoiceId, ...row }) => row),
        would_create_journal_entry: context.journalEntryRequired,
        ...(context.booksOriginalFirst
          ? { would_book_original_first: true, original_journal_entry: context.originalEntryPreview }
          : {}),
        accounting_method: context.accountingMethod,
        original_invoice_number: originalRef,
        // The original after this credit: 'credited' once its credit notes
        // cover it, otherwise its payment state with this open amount.
        original_credited_in_full: issuedCreditsCoverInvoice(originalRow, creditNotesAfter),
        original_open_amount: Math.max(
          0,
          invoiceOpenAmount(
            { total: Number(originalRow.total), deduction_total: originalRow.deduction_total },
            Number(originalRow.paid_amount ?? 0),
            creditNotesAfter,
          ),
        ),
      },
    }
  }

  const draft = await createPartialCreditNoteDraft(
    supabase,
    companyId,
    userId,
    originalRow,
    plan,
    earlier.length,
    { reason, settings: context.settings },
    log,
  )
  if (!draft.ok) {
    return {
      ok: false,
      code: draft.code,
      ...(draft.details ? { details: draft.details } : {}),
      ...(draft.dbError ? { details: { pg_code: draft.dbError.code }, error: draft.dbError } : {}),
    }
  }
  const { data: creditNote, error: readError } = await supabase
    .from('invoices')
    .select(CREDIT_ROW_SELECT)
    .eq('id', draft.creditNoteId)
    .eq('company_id', companyId)
    .eq('creation_complete', true)
    .single()
  if (readError || !creditNote) return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED', error: readError ?? undefined }
  return { ok: true, creditNote: creditNote as CreditRow }
}

/**
 * The retry of a partial credit that stopped: the same credit note issued
 * again, each step done once (issueCreditNoteDraft: a draft is issued, a sent
 * one has its verifikat found and linked, then the original settled). A dry
 * run says which credit note it finishes.
 */
async function finishPartialCredit<T>(
  ctx: CreditInvoiceContext,
  unfinished: EarlierCreditNote,
  credit: CreditFinishContext,
  dryRun: boolean,
  finish: (creditNote: CreditRow, credit: CreditFinishContext) => Promise<T>,
): Promise<Extract<CreditInvoiceResult, { ok: false }> | Extract<CreditInvoiceResult, { dryRun: true }> | T> {
  const { journalEntryRequired } = credit
  const { data: creditNote, error } = await ctx.supabase
    .from('invoices')
    .select(CREDIT_ROW_SELECT)
    .eq('id', unfinished.id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error || !creditNote) {
    return { ok: false, code: 'UNKNOWN_ERROR', error: error ?? { message: 'Unfinished credit note not found' } }
  }
  const row = creditNote as CreditRow
  if (dryRun) {
    let oreRounding: number | null
    try {
      oreRounding = await currentOreRounding(ctx.supabase, ctx.companyId, row, credit.original, credit.companySettings)
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        finishes_credit_note_id: row.id,
        invoice_number: row.invoice_number,
        status: row.status,
        total: row.total,
        credited_ore_rounding: oreRounding,
        would_create_journal_entry: journalEntryRequired && !row.journal_entry_id,
      },
    }
  }
  return finish(row, credit)
}

/** The issue of a credit note this call created or found, and the answer of creditInvoice. */
async function issueCreated(
  ctx: CreditInvoiceContext,
  originalId: string,
  creditNote: CreditRow,
  companySettings: CompanySettings,
  today: string,
  journalEntryRequired: boolean,
): Promise<CreditInvoiceResult> {
  const { supabase, companyId, userId, log } = ctx

  // An existing draft from an earlier day books on its own date: check it.
  if (journalEntryRequired && creditNote.status === 'draft' && creditNote.invoice_date !== today) {
    const periodRefusal = await creditPeriodRefusal(supabase, companyId, creditNote.invoice_date)
    if (periodRefusal) return { ok: false, ...periodRefusal }
  }

  const issued = await issueCreditNoteDraft({
    supabase,
    companyId,
    userId,
    creditNote,
    settings: companySettings,
    log,
    recordDelivery: false,
  })
  if (!issued.ok) {
    return {
      ok: false,
      code: issued.code,
      ...(issued.details ? { details: issued.details } : {}),
      ...(issued.messageSv && issued.messageEn ? { messageSv: issued.messageSv, messageEn: issued.messageEn } : {}),
      ...(issued.failures ? { failures: issued.failures } : {}),
      ...(issued.code === 'INVOICE_CREDIT_REPAIR_REQUIRED' && issued.journalEntryId
        ? {
            postedIds: {
              credit_note_id: creditNote.id,
              original_invoice_id: originalId,
              journal_entry_id: issued.journalEntryId,
              ...(issued.originalJournalEntryId
                ? { original_journal_entry_id: issued.originalJournalEntryId }
                : {}),
            },
          }
        : issued.originalJournalEntryId
          ? {
              // The original was booked (accounted#45) but the credit was
              // not: that verifikat stands, and a retry posts only the credit.
              postedIds: {
                credit_note_id: creditNote.id,
                original_invoice_id: originalId,
                original_journal_entry_id: issued.originalJournalEntryId,
              },
            }
          : {}),
    }
  }

  // A rot, rut or grön teknik original in a begäran om utbetalning: what the
  // credit means there (credit-deduction-notice.ts). Advice only, after the credit.
  const deductionNotice =
    Number(creditNote.deduction_total) > 0 ? await readCreditDeductionNotice(supabase, companyId, originalId) : null

  return {
    ok: true,
    creditNoteId: creditNote.id,
    journalEntryId: issued.journalEntryId,
    partialFailures: issued.partialFailures,
    ...(issued.originalJournalEntryId ? { originalJournalEntryId: issued.originalJournalEntryId } : {}),
    ...(deductionNotice ? { deductionNotice } : {}),
  }
}

/**
 * Why `date` cannot take the reversing verifikat, or null. No fiscal year
 * covers it: INVOICE_BOOK_NO_FISCAL_PERIOD, the refusal every issue door
 * answers for that date, naming it and the year to create (a credit note is
 * dated the day it is made, so another date is no way on). A locked or
 * closed period, or the company lock date: INVOICE_CREDIT_PERIOD_LOCKED.
 */
async function creditPeriodRefusal(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
): Promise<CreditRefusal | null> {
  const verdict = await checkBookingPeriod(supabase, companyId, date, 'customer_invoice')
  if (verdict.reason === 'no_fiscal_period') {
    const { errorCode, details, messageSv, messageEn } = noFiscalYearRefusal(date, CREDIT_NOTE_DATE)
    return { code: errorCode, details, messageSv, messageEn }
  }
  if (!verdict.locked) return null
  return {
    code: 'INVOICE_CREDIT_PERIOD_LOCKED',
    details: {
      reason: verdict.reason,
      ...(verdict.fiscal_period_id ? { fiscal_period_id: verdict.fiscal_period_id } : {}),
      invoice_date: date,
    },
  }
}
