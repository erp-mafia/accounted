import { dbError } from '@/lib/errors/db-error'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { releaseDoubtfulReserveAfterChange } from '@/lib/customer-loss/doubtful'
import { eventBus } from '@/lib/events'
import { createCreditNoteJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { creditBooksOriginalFirst, creditNoteNeedsJournalEntry } from '@/lib/bookkeeping/booking-mode'
import { cancelSchedulesForSource } from '@/lib/bookkeeping/accruals/service'
import { checkBookingPeriod } from '@/lib/bookkeeping/booking-period'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { bookInvoice } from '@/lib/invoices/book-service'
import {
  invoiceDatePeriodRefusal,
  invoiceDateVerdictRefusal,
  type InvoiceDatePeriodRefusal,
} from '@/lib/invoices/invoice-date-period-refusal'
import { getDeductionShareBookedByPayout } from '@/lib/invoices/rot-rut-payout-recognition'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { Logger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import type { AccountingMethod, CreditNote, EntityType } from '@/types'
import { equalOre } from '@/lib/money'
import { issuedCreditsCoverInvoice, type CreditNoteAgainstInvoice } from '@/lib/bookkeeping/invoice-open-amount'
import { ORIGINAL_STATUSES_A_CREDIT_SETTLES, settleOriginalAfterPartialCredit } from '@/lib/bookkeeping/settle-original-after-credit'

export interface CreditNoteOriginalInvoice {
  id: string
  invoice_number: string | null
  status: string
  journal_entry_id?: string | null
  paid_at?: string | null
  paid_amount?: number | null
  total?: number | null
}

/**
 * Lives beside its supplier twin in lib/bookkeeping/booking-mode.ts; re-exported
 * here because the customer-side call sites import it from this module.
 */
export { creditNoteNeedsJournalEntry }

export interface CreditNoteIssueFailure {
  step: 'original_booking' | 'journal_entry' | 'journal_link' | 'accrual_schedules' | 'original_status'
  reason: string
  /** A registered error code the doors answer with instead of the generic issue code. */
  code?: string
  details?: Record<string, unknown>
  /**
   * The refusal's own sentences, which the doors answer instead of the
   * registry's for its code: a credit note dated where no fiscal year exists
   * names the date (creditDateFailure).
   */
  messageSv?: string
  messageEn?: string
}

interface IssueCreditNoteInput {
  supabase: SupabaseClient
  companyId: string
  userId: string
  creditNote: CreditNote & { customer?: { name?: string | null } | null }
  originalInvoice: CreditNoteOriginalInvoice
  entityType: EntityType
  accountingMethod: AccountingMethod
  /**
   * company_settings.defer_invoice_booking (#967). With it, an original that
   * was never booked is booked first (accounted#45, creditBooksOriginalFirst).
   */
  deferInvoiceBooking: boolean
  log: Logger
}

export interface IssueCreditNoteResult {
  complete: boolean
  journalEntryId: string | null
  journalEntryRequired: boolean
  repairRequired: boolean
  failures: CreditNoteIssueFailure[]
  /** The original's own verifikat when this call booked it first (accounted#45). */
  originalJournalEntryId?: string
}

interface CreditDraftRefusal {
  code: 'INVOICE_CREDIT_NOT_SENT' | 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED'
  details: Record<string, unknown>
  messageSv: string
  messageEn: string
}

/**
 * Why a credit-note draft is not issued against its original as that stands
 * now, or null: what a new credit is refused for (creditNoteRefusal,
 * partialCreditOriginalRefusal) and a payment or a customer loss can bring
 * about while the draft lies unsent.
 *
 * Part paid: one of its payments was reversed, or a voucher linked as one. A
 * full credit would post the reversal of the whole sale and could not move
 * the original to credited after it (markOriginalInvoiceCredited); and under
 * kontantmetoden only the payments have booked the sale, so any credit takes
 * back revenue and moms the books never had.
 *
 * Written off as a konstaterad kundförlust: a booked claim and its moms left
 * the books with the loss, so a credit would lower 1510 and the moms once
 * more. And booked or not, the original cannot move to credited: only the
 * loss's storno takes it out of the status (guard_invoice_written_off_status).
 *
 * Unpaid again under kontantmetoden, and a credit of some rows: nothing is
 * booked, and the payment of the rest would book the whole sale.
 *
 * Both doors that issue a draft ask before it leaves draft. A credit note
 * that is issued already is not asked: the repair finishes it.
 */
export function creditDraftRefusal(
  original: CreditNoteOriginalInvoice,
  creditNote: { status: string; total?: number | string | null },
  accountingMethod: AccountingMethod,
): CreditDraftRefusal | null {
  if (creditNote.status !== 'draft') return null
  if (original.status === 'written_off') {
    return {
      code: 'INVOICE_CREDIT_NOT_SENT',
      details: { current_status: original.status },
      messageSv: 'Fakturan som ska krediteras är avskriven som kundförlust, och en avskriven faktura kan inte krediteras. Kreditfakturan är kvar som utkast och inget har bokförts.',
      messageEn: 'The invoice to credit is written off as a customer loss, and a written-off invoice cannot be credited. The credit note is still a draft and nothing was booked.',
    }
  }
  const full = mirrorsOriginal(original, creditNote)
  if (original.status === 'partially_paid') {
    const onlyPaymentsBooked = accountingMethod === 'cash' && !original.journal_entry_id
    if (!full && !onlyPaymentsBooked) return null
    return {
      code: 'INVOICE_CREDIT_NOT_SENT',
      details: { current_status: original.status },
      messageSv: 'Fakturan som ska krediteras är delbetald, och en delbetald faktura kan inte krediteras. Kreditfakturan är kvar som utkast och inget har bokförts.',
      messageEn: 'The invoice to credit is paid in part, and an invoice paid in part cannot be credited. The credit note is still a draft and nothing was booked.',
    }
  }
  if (full || creditNoteNeedsJournalEntry(accountingMethod, original)) return null
  return {
    code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED',
    details: { reason: 'cash_method_unpaid' },
    messageSv: 'Fakturan som ska krediteras är obetald, och med kontantmetoden bokförs den först när den betalas. Innan dess kan en del av den inte krediteras. Kreditfakturan är kvar som utkast och inget har bokförts.',
    messageEn: 'The invoice to credit is unpaid, and under the cash method it is booked only when it is paid. Until then a part of it cannot be credited. The credit note is still a draft and nothing was booked.',
  }
}

/** The codes an incomplete credit issue is answered with. */
export type CreditIssueFailureCode =
  | 'INVOICE_CREDIT_REPAIR_REQUIRED'
  | 'INVOICE_CREDIT_ISSUE_INCOMPLETE'
  | 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED'
  | 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED'
  /** No open fiscal year takes the credit note's own date (creditDateFailure). */
  | InvoiceDatePeriodRefusal['errorCode']

/**
 * The code a door answers an incomplete issue with: a refusal that carries
 * its own registered code (the original could not be booked, accounted#45;
 * no open fiscal year on the credit note's date) names the fix, with the
 * refusal's own sentences when it has them; anything else is the generic
 * incomplete or repair code.
 *
 * `draftRestored`: whether the door put the credit note back to draft. The
 * credit note's date is the person's to fix only on a draft; one the restore
 * did not put back keeps the server's failure, as an invoice does
 * (markInvoiceSentAndBook).
 */
export function creditIssueFailureCode(
  issue: {
    repairRequired: boolean
    failures: CreditNoteIssueFailure[]
  },
  options: { draftRestored: boolean } = { draftRestored: false },
): { code: CreditIssueFailureCode; details: Record<string, unknown>; messageSv?: string; messageEn?: string } {
  const coded = issue.failures.find((failure) => failure.code)
  const failureSteps = issue.failures.map((failure) => failure.step)
  if (coded?.code === 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED' || coded?.code === 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED') {
    return { code: coded.code, details: { ...(coded.details ?? {}), failure_steps: failureSteps } }
  }
  // The credit note's own date, answered as every issue door answers it.
  if (options.draftRestored && (coded?.code === 'INVOICE_BOOK_NO_FISCAL_PERIOD' || coded?.code === 'PERIOD_LOCKED')) {
    return {
      code: coded.code,
      details: coded.details ?? {},
      ...(coded.messageSv && coded.messageEn ? { messageSv: coded.messageSv, messageEn: coded.messageEn } : {}),
    }
  }
  return {
    code: issue.repairRequired ? 'INVOICE_CREDIT_REPAIR_REQUIRED' : 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
    details: { failure_steps: failureSteps },
  }
}

/**
 * A credit note keeps the day it was made (its draft cannot be edited), so
 * the sentence for a date no fiscal year covers names the year as the only
 * way on, never another date. Every credit door reads its date this way.
 */
export const CREDIT_NOTE_DATE = { dateCanChange: false } as const

/**
 * The failure for a credit note whose own date no open fiscal year takes,
 * answered as every issue door answers that date (invoice-date-period-refusal.ts):
 * no fiscal year, INVOICE_BOOK_NO_FISCAL_PERIOD with a sentence that names
 * the date and the year to create; a closed year or a lock, PERIOD_LOCKED.
 */
function creditDateFailure(refusal: InvoiceDatePeriodRefusal): CreditNoteIssueFailure {
  return {
    step: 'journal_entry',
    code: refusal.errorCode,
    details: refusal.details,
    reason: refusal.messageSv ?? getErrorEntry(refusal.errorCode)?.message_sv ?? refusal.errorCode,
    ...(refusal.messageSv && refusal.messageEn ? { messageSv: refusal.messageSv, messageEn: refusal.messageEn } : {}),
  }
}

/**
 * Why no open fiscal period took the credit note's verifikat on its date,
 * read after the entry builder found none. Never throws: the credit note is
 * already sent at this point and its caller must get the result to put the
 * draft back, so a read that fails is no refusal (null).
 */
async function creditDateRefusal(
  supabase: SupabaseClient,
  companyId: string,
  creditNote: CreditNote,
  log: Logger,
): Promise<InvoiceDatePeriodRefusal | null> {
  try {
    return await invoiceDatePeriodRefusal(supabase, companyId, creditNote.invoice_date, CREDIT_NOTE_DATE)
  } catch (error) {
    log.warn('could not read the periods of the credit note date after its verifikat found none', error)
    return null
  }
}

type BookFailure = Extract<OperationOutcome<unknown>, { ok: false }>

/**
 * The credit refusal for an original the Bokför step would not book
 * (accounted#45). A lock on the original's invoice date gets its own code,
 * which names the fix; every other refusal (no fiscal year, a missing
 * account, a concurrent change) carries the Bokför step's own code in
 * details.original_booking_code. Shared by creditInvoice's dry-run preflight
 * and the issue step below so both doors answer the same way.
 */
export function originalBookingRefusal(
  originalInvoiceId: string,
  failure: BookFailure,
): { code: string; details: Record<string, unknown>; reason: string } {
  if (failure.code === 'PERIOD_LOCKED') {
    const code = 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED'
    return {
      code,
      details: { original_invoice_id: originalInvoiceId, ...(failure.details ?? {}) },
      reason: getErrorEntry(code)?.message_sv ?? code,
    }
  }
  const code = 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED'
  const errorCode = (failure.error as { code?: unknown } | null | undefined)?.code
  const bookingCode = typeof errorCode === 'string' ? errorCode : failure.code
  // A typed bookkeeping error names the concrete cause (a missing account,
  // an archived dimension); the registered message names the next step.
  const cause = failure.error ? getErrorMessage(failure.error, { context: 'invoice' }) : null
  const message = getErrorEntry(code)?.message_sv ?? code
  return {
    code,
    details: {
      original_invoice_id: originalInvoiceId,
      original_booking_code: bookingCode,
      ...(failure.details ?? {}),
    },
    reason: cause ? `${message} ${cause}` : message,
  }
}

/**
 * Book a deferred original before its credit (accounted#45) through the
 * explicit Bokför step (bookInvoice): the same guards, the invoice's own date,
 * PERIOD_LOCKED before anything is written. The credit note's own date is
 * checked first, so a lock there never leaves the original booked by a credit
 * that cannot post. Never throws.
 */
async function bookOriginalBeforeCredit(input: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  creditNote: CreditNote
  originalInvoiceId: string
  log: Logger
}): Promise<{ ok: true; journalEntryId: string | null } | { ok: false; failure: CreditNoteIssueFailure }> {
  const { supabase, companyId, userId, creditNote, originalInvoiceId, log } = input
  try {
    const creditLock = await checkBookingPeriod(supabase, companyId, creditNote.invoice_date, 'customer_invoice')
    if (creditLock.locked || creditLock.reason === 'no_fiscal_period') {
      // Answered as the credit's own verifikat would be refused there; a
      // lookup that failed keeps the server's failure.
      const refusal = invoiceDateVerdictRefusal(creditLock, creditNote.invoice_date, CREDIT_NOTE_DATE)
      return {
        ok: false,
        failure: refusal
          ? creditDateFailure(refusal)
          : {
              step: 'journal_entry',
              reason: 'Kreditfakturans datum ligger i en låst eller stängd period, eller utanför räkenskapsåren.',
              details: { reason: creditLock.reason, invoice_date: creditNote.invoice_date },
            },
      }
    }

    const outcome = await bookInvoice({ supabase, companyId, userId, log }, originalInvoiceId)
    if (outcome.ok) {
      return { ok: true, journalEntryId: outcome.dryRun ? null : outcome.data.journal_entry_id }
    }
    if (outcome.code === 'INVOICE_BOOK_ALREADY_BOOKED') {
      // Booked by a concurrent Bokför since the original was read: reverse that verifikat.
      const { data, error } = await supabase
        .from('invoices')
        .select('journal_entry_id')
        .eq('id', originalInvoiceId)
        .eq('company_id', companyId)
        .maybeSingle()
      // Unread, the verifikat to reverse is unknown: the refusal below.
      if (error) throw dbError(error, "the original invoice's verifikat")
      return { ok: true, journalEntryId: (data?.journal_entry_id as string | null | undefined) ?? null }
    }
    log.warn('original invoice could not be booked before its credit note', {
      originalInvoiceId,
      creditNoteId: creditNote.id,
      code: outcome.code,
    })
    const refusal = originalBookingRefusal(originalInvoiceId, outcome)
    return { ok: false, failure: { step: 'original_booking', ...refusal } }
  } catch (error) {
    log.error('booking the original invoice before its credit note failed', error, {
      originalInvoiceId,
      creditNoteId: creditNote.id,
    })
    const refusal = originalBookingRefusal(originalInvoiceId, { ok: false, code: 'INVOICE_BOOK_FAILED' })
    return { ok: false, failure: { step: 'original_booking', ...refusal } }
  }
}

/**
 * Failure reasons land in the `partial_failures` response field, which is
 * user-visible: map through getErrorMessage so typed engine errors translate
 * and untyped ones fall to the Swedish context fallback instead of leaking
 * the raw message (issue #337). The raw error is always logged at the call
 * site before this runs.
 */
function failureReason(error: unknown): string {
  return getErrorMessage(error, { context: 'invoice' })
}

async function getOriginalVoucherRef(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string | null | undefined,
  log: Logger,
): Promise<string | undefined> {
  if (!journalEntryId) return undefined

  const { data, error } = await supabase
    .from('journal_entries')
    .select('voucher_series, voucher_number')
    .eq('id', journalEntryId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    log.warn('failed to load original voucher reference for credit note', error)
    return undefined
  }

  if (!data?.voucher_series || data.voucher_number == null) return undefined
  // Written into the credit note's verifikationstext ("avser verifikation
  // B-8"): ledger text keeps the hyphen every earlier credit note carries.
  return formatVoucher(data, { separator: '-' })
}

async function findExistingCreditJournalEntry(
  supabase: SupabaseClient,
  companyId: string,
  creditNote: CreditNote,
): Promise<string | null> {
  if (creditNote.journal_entry_id) return creditNote.journal_entry_id

  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('source_type', 'credit_note')
    .eq('source_id', creditNote.id)
    .eq('status', 'posted')
    .maybeSingle()

  if (error) throw error
  return data?.id ?? null
}

/**
 * The kundreskontra side of a credit: the credited invoice moves to
 * 'credited', compare-and-set on the statuses a credit may leave. One write
 * for every door that credits an invoice: issuing a credit note here, and
 * linking an existing one to its original afterwards (link-credit-note.ts).
 * `moved` is false when the read failed or no row was in one of those
 * statuses (changed since it was read).
 *
 * The same write settles what the customer still owed on it (crm#1886):
 * both doors move the original here only once its credit notes cover it in
 * full (a full credit mirrors every line, the link refuses a credit below the
 * open amount, and the last of several partial credits takes the rest), so
 * nothing is left to pay. A partial credit short of that goes through
 * settleOriginalAfterPartialCredit instead. Without it `remaining_amount` kept the amount from before the
 * credit, and a reader that asks "does the customer still owe money" by
 * that column alone was told yes. The supplier side has always done this
 * (lib/supplier-invoices/credit.ts). The kundreskontra is unaffected: it
 * reads total and paid_amount and nets the pair (reports/credited-pairs.ts).
 */
export async function markOriginalInvoiceCredited(
  supabase: SupabaseClient,
  companyId: string,
  originalInvoiceId: string,
  options: { partlyPaid?: boolean } = {},
): Promise<{ moved: boolean; error: { message: string; code?: string } | null }> {
  // The last of several partial credits may meet an original a payment
  // reached in between (its retry finishes it): what the customer paid is
  // then theirs to get back, as on a paid original.
  const from = options.partlyPaid ? [...ORIGINAL_STATUSES_A_CREDIT_SETTLES, 'partially_paid'] : ORIGINAL_STATUSES_A_CREDIT_SETTLES
  const { data, error } = await supabase
    .from('invoices')
    .update({ status: 'credited', remaining_amount: 0 })
    .eq('id', originalInvoiceId)
    .eq('company_id', companyId)
    .in('status', from)
    .select('id')
  return { moved: !error && !!data && data.length > 0, error: error ?? null }
}

/** A credit note of the whole original (a full credit): its total mirrors the original's. */
function mirrorsOriginal(original: { total?: number | string | null }, creditNote: { total?: number | string | null }): boolean {
  return original.total == null || equalOre(-(Number(creditNote.total) || 0), Number(original.total) || 0)
}

/**
 * Whether the issued credit notes of `originalInvoiceId`, `creditNote`
 * among them, credit it in full. A credit note that mirrors the whole
 * original (every full credit) answers without a read; a partial one reads
 * its siblings (issuedCreditsCoverInvoice). Throws on a failed read.
 */
export async function creditCoversOriginal(
  supabase: SupabaseClient,
  companyId: string,
  original: { id: string; total?: number | string | null },
  creditNote: { total?: number | string | null },
): Promise<boolean> {
  if (mirrorsOriginal(original, creditNote)) return true
  const { data, error } = await supabase
    .from('invoices')
    .select('status, creation_complete, total')
    .eq('company_id', companyId)
    .eq('credited_invoice_id', original.id)
  if (error) throw new Error(`credit notes of the original could not be read: ${error.message}`)
  return issuedCreditsCoverInvoice(original, (data ?? []) as CreditNoteAgainstInvoice[])
}

/**
 * Completes the accounting side of credit-note issuance after the caller has
 * won the draft-to-sent compare-and-set. Every step is idempotent so a sent
 * credit note with incomplete bookkeeping can be repaired without creating a
 * second immutable voucher.
 *
 * Order: the original's own verifikat when a deferred original was never
 * booked (accounted#45), then the credit's reversing verifikat, its link,
 * the original's periodiseringar, and last the original flipped to
 * 'credited'.
 */
export async function issueCreditNote(input: IssueCreditNoteInput): Promise<IssueCreditNoteResult> {
  const {
    supabase,
    companyId,
    userId,
    creditNote,
    originalInvoice,
    entityType,
    accountingMethod,
    deferInvoiceBooking,
    log,
  } = input
  const failures: CreditNoteIssueFailure[] = []
  const journalEntryRequired = creditNoteNeedsJournalEntry(accountingMethod, originalInvoice)
  const booksOriginalFirst = creditBooksOriginalFirst(
    { accounting_method: accountingMethod, defer_invoice_booking: deferInvoiceBooking },
    originalInvoice,
  )
  let journalEntryId: string | null = null
  let originalJournalEntryId = originalInvoice.journal_entry_id ?? null
  let bookedOriginalJournalEntryId: string | undefined
  const withOriginal = (result: IssueCreditNoteResult): IssueCreditNoteResult =>
    bookedOriginalJournalEntryId ? { ...result, originalJournalEntryId: bookedOriginalJournalEntryId } : result
  const issuedCreditNote = { ...creditNote, status: 'sent' as const }
  // Whether this credit, with the original's other active credit notes,
  // covers the original: read before anything is posted, and only for a
  // credit note that does not mirror the whole original (creditCoversOriginal).
  let coversOriginal = true
  // Set when this call posted the credit's verifikat: the first issue, not a repair.
  let creditEntryPosted = false
  try {
    coversOriginal = await creditCoversOriginal(supabase, companyId, originalInvoice, creditNote)
  } catch (error) {
    log.error('failed to read the credit notes of the original before issue', error, { creditNoteId: creditNote.id })
    failures.push({ step: 'original_status', reason: failureReason(error) })
    return { complete: false, journalEntryId: null, journalEntryRequired, repairRequired: false, failures }
  }

  if (journalEntryRequired) {
    try {
      journalEntryId = await findExistingCreditJournalEntry(
        supabase,
        companyId,
        issuedCreditNote,
      )

      // accounted#45: the credit reverses the original's verifikat, so a
      // deferred original that was never booked is booked first, on its own
      // date. A refusal there refuses the credit: never a reversal of a sale
      // the books do not have. An existing credit verifikat (a repair) means
      // this already happened.
      if (!journalEntryId && booksOriginalFirst) {
        const booked = await bookOriginalBeforeCredit({
          supabase,
          companyId,
          userId,
          creditNote,
          originalInvoiceId: originalInvoice.id,
          log,
        })
        if (!booked.ok) {
          failures.push(booked.failure)
          return { complete: false, journalEntryId: null, journalEntryRequired, repairRequired: false, failures }
        }
        originalJournalEntryId = booked.journalEntryId
        if (booked.journalEntryId) bookedOriginalJournalEntryId = booked.journalEntryId
      }

      if (!journalEntryId) {
        const originalVoucherRef = await getOriginalVoucherRef(
          supabase,
          companyId,
          originalJournalEntryId,
          log,
        )
        // Kontantmetodens two steps: an original whose payment booked only
        // the customer's share is credited for that share and for what its
        // payout booked of Skatteverket's, nothing more (no revenue, moms or
        // 1513 that was never booked).
        let deductionBookedSek: number | null = null
        if (accountingMethod === 'cash' && (creditNote.items ?? []).some((item) => !!item.deduction_type)) {
          const state = await getDeductionShareBookedByPayout(
            supabase,
            companyId,
            { id: originalInvoice.id, journal_entry_id: originalJournalEntryId },
            creditNote.invoice_date,
          )
          if (!state.ok) {
            if ('code' in state) {
              failures.push({
                step: 'journal_entry',
                code: state.code,
                details: state.details,
                reason: getErrorEntry(state.code)?.message_sv ?? state.code,
              })
              return withOriginal({ complete: false, journalEntryId: null, journalEntryRequired, repairRequired: false, failures })
            }
            throw state.error
          }
          deductionBookedSek = state.bookedSek
        }
        const journalEntry = await createCreditNoteJournalEntry(
          supabase,
          companyId,
          userId,
          issuedCreditNote,
          entityType,
          creditNote.customer?.name ?? undefined,
          originalVoucherRef,
          // The posting port's event, while POSTING_EVENTS is on: the person
          // (or the approved operation) credited the invoice.
          () => ({ linkBasis: linkBasisColumns('user_created') }),
          { deductionBookedSek },
        )
        journalEntryId = journalEntry?.id ?? null
        creditEntryPosted = !!journalEntryId
      }
    } catch (error) {
      // A concurrent issuer may have won the unique posted-source guard after
      // our initial lookup. Re-read and reuse that immutable voucher.
      try {
        journalEntryId = await findExistingCreditJournalEntry(
          supabase,
          companyId,
          issuedCreditNote,
        )
      } catch (recoveryError) {
        log.error('failed to recover credit note journal entry after create conflict', recoveryError, {
          creditNoteId: creditNote.id,
        })
      }
      if (!journalEntryId) {
        log.error('failed to create or recover credit note journal entry on issue', error, {
          creditNoteId: creditNote.id,
        })
        failures.push({ step: 'journal_entry', reason: failureReason(error) })
      }
    }

    if (!journalEntryId) {
      if (failures.length === 0) {
        // The entry builder's one null: no open fiscal period covers the
        // credit note's date. That is the person's to fix, so it is answered
        // as every issue door answers the date. Periods that cannot be read,
        // or an open year by now, keep the server's failure, and so does a
        // call that booked the original first (its verifikat stands, below).
        const refusal = bookedOriginalJournalEntryId ? null : await creditDateRefusal(supabase, companyId, creditNote, log)
        failures.push(
          refusal
            ? creditDateFailure(refusal)
            : { step: 'journal_entry', reason: 'Ingen öppen bokföringsperiod hittades för kreditfakturans datum.' },
        )
      }
      if (bookedOriginalJournalEntryId) {
        // The original's verifikat stands (a sent invoice belongs in the
        // books either way); a retry finds it and posts only the credit.
        const last = failures[failures.length - 1]
        last.reason = `${last.reason} Originalfakturan har bokförts. Försök kreditera igen.`
      }
      return withOriginal({ complete: false, journalEntryId, journalEntryRequired, repairRequired: false, failures })
    }

    if (creditNote.journal_entry_id !== journalEntryId) {
      const { data: linkedRows, error: linkError } = await supabase
        .from('invoices')
        .update({ journal_entry_id: journalEntryId })
        .eq('id', creditNote.id)
        .eq('company_id', companyId)
        .eq('status', 'sent')
        .select('id')

      if (linkError || !linkedRows || linkedRows.length === 0) {
        log.error('failed to link credit note to journal entry', linkError ?? undefined, {
          creditNoteId: creditNote.id,
          journalEntryId,
        })
        failures.push({
          step: 'journal_link',
          reason: 'Kreditfakturan kunde inte kopplas till verifikatet.',
        })
        return withOriginal({ complete: false, journalEntryId, journalEntryRequired, repairRequired: true, failures })
      }
    }

    // A partial credit (a kreditfaktura of some rows) leaves the original's
    // periodiseringar running: the partial door refuses an original that
    // has any, so only a credit that covers the original stops them. Under
    // either method: a company that has switched to kontantmetoden still has
    // the plans of what it booked before the switch.
    if (coversOriginal) {
      try {
        const cancelResult = await cancelSchedulesForSource(
          supabase,
          companyId,
          userId,
          { invoiceId: originalInvoice.id },
          { reversalDate: creditNote.invoice_date },
        )
        if (cancelResult.failedReversals > 0) {
          failures.push({
            step: 'accrual_schedules',
            reason:
              'En eller flera periodiseringsverifikat kunde inte vändas. ' +
              'Kontrollera Bokföring > Periodiseringar.',
          })
        }
      } catch (error) {
        log.warn('failed to cancel accrual schedules for credited invoice', error)
        failures.push({ step: 'accrual_schedules', reason: failureReason(error) })
      }

      if (failures.length > 0) {
        return withOriginal({ complete: false, journalEntryId, journalEntryRequired, repairRequired: true, failures })
      }
    }
  }

  let originalStatusChanged = false
  let partialCreditSettled = false
  if (originalInvoice.status !== 'credited' && !coversOriginal) {
    // A partial credit: the original stays in its payment state and what is
    // left on it becomes its remaining amount (invoice-open-amount.ts).
    const { moved, changed, error: settleError } = await settleOriginalAfterPartialCredit(
      supabase,
      companyId,
      originalInvoice.id,
    )
    if (!moved) {
      log.error('failed to lower the open amount of a partly credited invoice', settleError ?? undefined, {
        originalInvoiceId: originalInvoice.id,
        creditNoteId: creditNote.id,
      })
      failures.push({
        step: 'original_status',
        reason: 'Originalfakturans återstående belopp kunde inte uppdateras efter delkrediteringen.',
      })
      return withOriginal({
        complete: false,
        journalEntryId,
        journalEntryRequired,
        repairRequired: journalEntryRequired && !!journalEntryId,
        failures,
      })
    }
    // The first issue of this credit note: its verifikat posted now, or the
    // open amount moved (a repair finds both done).
    partialCreditSettled = creditEntryPosted || changed
  } else if (originalInvoice.status !== 'credited') {
    const { moved, error: originalStatusError } = await markOriginalInvoiceCredited(
      supabase,
      companyId,
      originalInvoice.id,
      { partlyPaid: !mirrorsOriginal(originalInvoice, creditNote) },
    )

    if (!moved) {
      log.error('failed to mark original invoice as credited', originalStatusError ?? undefined, {
        originalInvoiceId: originalInvoice.id,
        creditNoteId: creditNote.id,
      })
      failures.push({
        step: 'original_status',
        reason: 'Originalfakturan kunde inte markeras som krediterad.',
      })
      return withOriginal({
        complete: false,
        journalEntryId,
        journalEntryRequired,
        repairRequired: journalEntryRequired && !!journalEntryId,
        failures,
      })
    }
    originalStatusChanged = true
  }

  // A befarad kundförlust reserve on the credited invoice is no longer
  // needed (Dr 1519 / Cr 6352 in the credit note's period). Never throws.
  await releaseDoubtfulReserveAfterChange(supabase, companyId, userId, {
    invoiceId: originalInvoice.id,
    entryDate: creditNote.invoice_date,
    trigger: 'credit_note',
  })

  if (originalStatusChanged || partialCreditSettled) {
    try {
      await eventBus.emit({
        type: 'credit_note.created',
        payload: { creditNote: issuedCreditNote, companyId, userId },
      })
    } catch (error) {
      log.warn('credit_note.created emit failed after completed issuance', error)
    }
  }

  return withOriginal({ complete: true, journalEntryId, journalEntryRequired, repairRequired: false, failures })
}
