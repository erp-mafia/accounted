/**
 * Book one bank debit as the payment of one supplier invoice: the whole
 * settlement behind the dashboard match door, as one function.
 *
 * The caller has the transaction and the invoice and has refused what it
 * refuses (a non-expense row, a row linked to a supplier invoice, a paid
 * invoice); this function does the rest: the booked-row gate, the payment
 * plan (planSupplierBankMatch), the open-period gate, the payment verifikat
 * through the engine, the bank row claimed behind a compare-and-set, the
 * invoice's ledger update behind a status CAS, the supplier_invoice_payments
 * row (which settles a bank payment order through
 * settle_payment_order_on_supplier_payment), the retired suggestions, the
 * document anchoring, the match log and the events.
 *
 * A bank row that is already booked is refused here, for every caller
 * (accounted#58): the pointer or a bank_line link names a posted verifikat,
 * or the row is a reconciliation link (decideBankRowRebooking). Matching it
 * used to post a second payment verifikat and leave the first one posted
 * with no row, so the bank account was credited twice. The one way past is
 * the row's own categorization with `stornoExisting`, which a person
 * confirms: that verifikat is reversed (storno), then the payment books. An
 * ignored row is refused by the same gate (BANK_ROW_IGNORED): it can carry no
 * verifikat, and the claim below used to fail after one had posted.
 *
 * A verifikat that already books the payment outside the invoice (a hand
 * booking Debit 2440 / Credit 1930 while the invoice stayed open) is refused
 * too, with the customer match's ledger duplicate guard in its supplier
 * reading (detectDuplicatePaymentVoucher, skipClaimed): a verifikat that
 * already pays an invoice or is linked to a bank row is never named.
 * MATCH_SI_POSSIBLE_DUPLICATE names it. A
 * person who checked it passes `force` bound to that verifikat; the debit of
 * a payment order never does, so it waits for a person (accounted#58).
 *
 * A row the bank names as another payment of the company's (its id in the
 * text) is asked about too, whoever matches it (checkPaymentRowNames,
 * BANK_ROW_NAMES_OTHER_PAYMENT): booked here, that payment's own invoice would
 * stay open and could be paid again. A person who knows better answers with
 * `expectedPaymentOrderId`; nothing unattended does.
 *
 * Callers: a person confirming a suggestion (the dashboard match route and
 * its v1 twin, action 'matched'), the Inkorg's register-and-settle, the
 * debit of a bank payment order the owner already BankID-signed
 * (lib/payments/orders/auto-settle.ts, action 'auto_matched'), and a row
 * whose OCR number names its invoice exactly
 * (lib/invoices/supplier-payment-auto-book.ts, action 'auto_matched').
 *
 * A match nobody confirmed (`unattended`) has one refusal more, as on the
 * customer side: a verifikat it posts that would move a ruta of a
 * momsdeklaration already filed is left for a person
 * (MATCH_SI_UNATTENDED_FILED_VAT_PERIOD). Under kontantmetoden the payment
 * books the cost and the ingående moms, and a deferring company's Bokför
 * books the registration first, so both are read.
 *
 * A deferring company's unbooked invoice (defer_invoice_booking) is booked
 * first by the Bokför step, once every check has run, and the payment then
 * clears the 2440 it credits (lib/supplier-invoices/registration-first.ts).
 * A refusal there refuses the match with the Bokför step's code before
 * anything is written.
 *
 * Posting port (step 2e): the payment verifikat, the generator's or the
 * person's own rows, goes through lib/posting and, while POSTING_EVENTS is
 * shadow or strict, records purchase.paid with the door's link basis and
 * the debt settled, linked to the draft before a voucher number is drawn.
 * A refusal names the structured error code the route answers with; one that
 * carries `error` is answered through errorResponse (a bookkeeping error, a
 * database error), the rest through errorResponseFromCode.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { bankBookingContext, booksBankLineInBankDirection } from '@/lib/bookkeeping/bank-booking-context'
import { buildSupplierBankMatchLines, createSupplierBankMatchEntry } from '@/lib/bookkeeping/supplier-bank-match-entry'
import { carriedSekOf } from '@/lib/bookkeeping/ledger-carried-sek'
import { assertEntryLinesPostable } from '@/lib/bookkeeping/engine'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { settlementReviewRefusal } from '@/lib/booking-review/check'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { classifyError } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { actorUnattendedCeiling, debitTotal, unattendedCeilingRefusal } from '@/lib/bookkeeping/unattended-ceiling'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { cancelOrphanedPaymentEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { bankLineStornoBusinessEvent } from '@/lib/bookkeeping/bank-line-business-events'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { bankRowRefusalCode, decideBankRowRebooking } from '@/lib/transactions/is-booked'
import { detectDuplicatePaymentVoucher } from '@/lib/invoices/duplicate-payment-detection'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { planSupplierBankMatch, type SupplierBankMatchPlan } from '@/lib/invoices/apply-supplier-payment'
import { fiscalPeriodForBooking } from '@/lib/bookkeeping/booking-period'
import { buildSupplierDescription, supplierInvoiceReference } from '@/lib/bookkeeping/supplier-invoice-description'
import {
  supplierInvoicePaymentBusinessEvent,
  type SupplierPaymentPostingContext,
} from '@/lib/bookkeeping/supplier-invoice-business-events'
import { postingPort } from '@/lib/posting/port'
import { AccountsNotInChartError, isBookkeepingError } from '@/lib/bookkeeping/errors'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { logMatchEvent, type MatchAction } from '@/lib/invoices/match-log'
import { clearSettledInvoiceSuggestions } from '@/lib/invoices/clear-settled-invoice-suggestions'
import { paidAtFromDate } from '@/lib/invoices/paid-at'
import { emitSupplierInvoicePaidIfSettled } from '@/lib/invoices/paid-events'
import { eventBus } from '@/lib/events/bus'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, SupplierInvoice, Transaction } from '@/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { paymentPrecedesCarry } from '@/lib/bookkeeping/kontantmetod-carry-guard'
import { isMatchableSupplierInvoiceStatus, MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import { recordSupplierInvoicePaymentRow } from '@/lib/invoices/supplier-invoice-payment-row'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { checkPaymentRowNames } from '@/lib/payments/orders/row-names-payment'
import type { NamingRow } from '@/lib/transactions/payment-named-on-row'
import { linkBasisColumns, linkBasisColumnsFor, type LinkBasisInput } from '@/lib/links/stamp'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlement,
  planRegistrationsBeforeBatchSettlement,
} from '@/lib/supplier-invoices/registration-first'
import { supplierMovedFrom } from '@/lib/bookkeeping/supplier-invoice-moved'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import type { ChartVatTreatments } from '@/lib/bookkeeping/vat-entries'
import { filedPeriodVoucherWarning } from '@/lib/vat/voucher-filed-period-warning'
import type { OperationContext, OperationWarning } from '@/lib/operations/types'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'

/**
 * The transactions row as the doors read it (`select('*')`): the fields the
 * plan and the generators read are required, the rest travels into the
 * match_confirmed event's payload.
 */
export type SupplierBankMatchTransactionRow = Pick<
  Transaction,
  'id' | 'date' | 'amount' | 'currency' | 'amount_sek' | 'cash_account_id' | 'journal_entry_id'
> &
  NamingRow &
  Partial<Transaction>

export interface BookSupplierBankMatchArgs {
  transaction: SupplierBankMatchTransactionRow
  /** With `supplier` and `items` embedded: the cash-method builder books the items. */
  invoice: SupplierInvoice
  /** Who books: the person confirming, or the user who approved the bank payment. */
  userId: string
  companyId: string
  log: Logger
  /** User-edited verifikat lines instead of the plan's generator; they must balance. */
  customLines?: CreateJournalEntryLineInput[] | null
  /** How the match was decided, for payment_match_log. */
  match: {
    action: Extract<MatchAction, 'matched' | 'auto_matched'>
    method: string
    confidence: number
    /** Merged into the log row's new_state next to the ledger figures. */
    newState?: Record<string, unknown>
  }
  /**
   * Why the bank line, the payment row and the verifikat are linked
   * (link_basis on each): user_confirmed for a person's match, the matching
   * rule for the debit of a signed payment order.
   */
  linkBasis: LinkBasisInput
  /**
   * A person confirmed reversing the row's own categorization verifikat
   * (the match dialog's "Återför och matcha", v1's storno_existing): it is
   * reversed (storno) and the payment books in its place. Unset, a booked
   * row is refused with MATCH_SI_TX_ALREADY_BOOKED, which says in
   * details.storno_allowed whether this flag would let it through. Never
   * reverses a samlingsverifikat, a split or a reconciliation link.
   */
  stornoExisting?: boolean
  /**
   * The bank payment's own currency exchange quote, for the debit of a
   * payment abroad (payment_orders.fx_*): its rate reads the settlement
   * instead of the payment day's rate, and its fee is the bank's charge
   * (6570), not part of the kursdifferens.
   */
  quote?: { rate: number; feeSek: number } | null
  /**
   * A person reviewed the verifikat a MATCH_SI_POSSIBLE_DUPLICATE refusal
   * named and confirms this bank row is a separate payment: the match books
   * anyway. Bound to that verifikat by `expectedJournalEntryId`, which is
   * detected again here; a stale or guessed id is refused with
   * MATCH_SI_FORCE_CANDIDATE_MISMATCH. Never set by the payment order's debit.
   */
  force?: boolean
  expectedJournalEntryId?: string | null
  /**
   * The verifikat the caller asked about itself, and that the person said is
   * another payment (the batch's booked-duplicate guard, which records it):
   * not asked about again. Any other verifikat still is.
   */
  answeredDuplicateId?: string | null
  /**
   * The payment order a BANK_ROW_NAMES_OTHER_PAYMENT refusal named, from a
   * person who says the row pays this invoice all the same. Apart from
   * `force`, which answers for a verifikat.
   */
  expectedPaymentOrderId?: string | null
  /**
   * Nobody confirmed this match (supplier-payment-auto-book.ts): refused
   * before anything posts when a verifikat it posts, the payment's or a
   * registration booked first, would move a ruta of a momsdeklaration
   * already filed (MATCH_SI_UNATTENDED_FILED_VAT_PERIOD). A check that
   * cannot be made refuses too.
   */
  unattended?: boolean
}

export type BookSupplierBankMatchResult =
  | {
      ok: true
      journalEntryId: string
      plan: SupplierBankMatchPlan
      /** The invoice as it stands after the settlement. */
      settledInvoice: SupplierInvoice
      paidAt: string | null
      /** The registration verifikat this match booked first (defer_invoice_booking), else null. */
      registrationJournalEntryId: string | null
      /** What that registration left undone (a periodisering that could not be created), and a duplicate check that could not be made. */
      warnings: OperationWarning[]
      /** The supplier_invoice_payments row this match wrote. */
      paymentRowId: string
    }
  | {
      ok: false
      /** A structured error code (lib/errors/structured-errors.ts). */
      code: string
      details?: Record<string, unknown>
      /** Set when the route answers through errorResponse(error) rather than the code. */
      error?: unknown
      /** What a registration this match booked first left undone: it stands, and the next match no longer books it. */
      warnings?: OperationWarning[]
    }

/**
 * What planSupplierBankMatch needs of the world, read one way for the POST and
 * its preview: the payment-day rate of a row in another currency than the
 * invoice, and what 244x carries for a foreign invoice. A registration this
 * match books first has no voucher yet, so its dry run's skuld stands in.
 * `dryRun` keeps a preview off the shared rate cache, as the customer preview.
 */
export async function supplierBankMatchFx(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<SupplierInvoice, 'id' | 'currency'>,
  transaction: Pick<Transaction, 'date' | 'currency'>,
  opts: { pendingPayableSek?: number; dryRun?: boolean },
): Promise<{ paymentRate: number | null; carriedSek: number | null }> {
  let paymentRate: number | null = null
  if (transaction.currency !== invoice.currency) {
    const rate = await fetchExchangeRate(invoice.currency, new Date(transaction.date), opts.dryRun ? undefined : supabase)
    paymentRate = rate && rate.rate > 0 ? rate.rate : null
  }
  const carriedSek = opts.pendingPayableSek ?? (await carriedSekOf(supabase, companyId, 'supplier', invoice))
  return { paymentRate, carriedSek }
}

/** What this match has posted before the payment, for a refusal after it. */
interface MatchProgress {
  /** The row's categorization, once its storno has posted. */
  reversed: { journalEntryId: string; voucher: string | null } | null
  /** The registration verifikat booked first (defer_invoice_booking). */
  registrationJournalEntryId: string | null
  /** What that registration left undone. */
  registrationWarnings: OperationWarning[]
  /** This match's payment verifikat, when it posted and its cancel failed. */
  standingPaymentEntryId: string | null
  /** The claimed row could not be released from the invoice again. */
  rowNotReleased: boolean
}

/** Another booking took the row: the claim after the posting, or the commit's own guard. */
const ROW_TAKEN_CODES = new Set(['MATCH_SI_TX_ALREADY_BOOKED', 'BANK_ROW_ALREADY_BOOKED'])

export async function bookSupplierBankMatch(
  supabase: SupabaseClient,
  args: BookSupplierBankMatchArgs,
): Promise<BookSupplierBankMatchResult> {
  const progress: MatchProgress = { reversed: null, registrationJournalEntryId: null, registrationWarnings: [], standingPaymentEntryId: null, rowNotReleased: false }
  const result = await runSupplierBankMatch(supabase, args, progress)
  if (result.ok) return result
  const refusal = progress.reversed ? refusedAfterStorno(result, progress.reversed, progress) : result
  return progress.registrationWarnings.length > 0 ? { ...refusal, warnings: progress.registrationWarnings } : refusal
}

/**
 * A match that stops after the storno: the codes it stops with say that
 * nothing was saved, or only what the engine refused, while the row's
 * categorization is already reversed. The answer says what stands, with the
 * refusal itself as `cause`, and the registration it booked first, when it
 * did. The row reads as unbooked, so the same match again books the payment
 * without a second storno. When another booking took the row the code is one
 * that is never resent as it is: the same request could reverse that booking.
 */
function refusedAfterStorno(
  refusal: Extract<BookSupplierBankMatchResult, { ok: false }>,
  reversed: NonNullable<MatchProgress['reversed']>,
  progress: MatchProgress,
): Extract<BookSupplierBankMatchResult, { ok: false }> {
  const thrown = refusal.error !== undefined ? classifyError(refusal.error) : null
  const thrownEntry = thrown && thrown.code !== 'UNKNOWN_ERROR' ? getErrorEntry(thrown.code) : undefined
  // As errorResponse words it: an error no code names keeps the match's own code.
  const own = thrownEntry ? thrown : null
  const code = own?.code ?? refusal.code
  const entry = thrownEntry ?? getErrorEntry(refusal.code)
  const details = own?.details ?? refusal.details
  return {
    ok: false,
    code: ROW_TAKEN_CODES.has(code) ? 'MATCH_SI_ROW_TAKEN_AFTER_STORNO' : 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO',
    details: {
      reversed_journal_entry_id: reversed.journalEntryId,
      reversed_voucher: reversed.voucher,
      ...(progress.registrationJournalEntryId ? { registration_journal_entry_id: progress.registrationJournalEntryId } : {}),
      ...(progress.standingPaymentEntryId ? { standing_payment_journal_entry_id: progress.standingPaymentEntryId } : {}),
      ...(progress.rowNotReleased ? { row_released: false } : {}),
      cause: {
        code,
        ...(entry ? { message_sv: own?.message_sv ?? entry.message_sv, message_en: own?.message_en ?? entry.message_en } : {}),
        ...(details ? { details } : {}),
      },
    },
  }
}

/**
 * What the payment can still be refused for, asked before the row's
 * categorization is reversed (a storno cannot be taken back): the invoice's
 * status, a year-end carry dated after the payment, the bank leg, the
 * accounts, the period of the payment day, the engine's own line checks
 * (dimensions included) and the booking review rules. Null when none refuses;
 * throws the engine's refusal of the lines, or a check that could not be read.
 * The engine and the database ask again when the payment posts.
 */
async function paymentRefusal(
  supabase: SupabaseClient,
  companyId: string,
  payment: {
    input: CreateJournalEntryInput
    transaction: SupplierBankMatchTransactionRow
    invoice: SupplierInvoice
    paymentAccount: string
    userId: string
  },
): Promise<Extract<BookSupplierBankMatchResult, { ok: false }> | null> {
  const { input, transaction, invoice, paymentAccount, userId } = payment
  if (!isMatchableSupplierInvoiceStatus(invoice.status)) return { ok: false, code: 'MATCH_SI_NOT_OPEN', details: { status: invoice.status } }
  if (await paymentPrecedesCarry(supabase, companyId, invoice.registration_journal_entry_id, input.entry_date)) {
    return { ok: false, code: 'KONTANTMETOD_CARRIED_PAYMENT_BEFORE_CUTOFF' }
  }
  if (!booksBankLineInBankDirection(input.lines, paymentAccount, transaction.amount)) {
    return { ok: false, code: 'BANK_BOOKING_SETTLEMENT_CHANGED', details: { settlement_account: paymentAccount, required_side: 'credit' } }
  }
  const missingAccounts = await findUnresolvableAccounts(supabase, companyId, input.lines.map((l) => l.account_number))
  if (missingAccounts.length > 0) {
    return { ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: new AccountsNotInChartError(missingAccounts) }
  }
  const lock = await checkPeriodLock(supabase, companyId, input.entry_date)
  // A failed read says nothing about the period: retryable, nothing written.
  if (lock.reason === 'lookup_failed') return { ok: false, code: 'MATCH_SI_JE_FAILED', details: { reason: 'period_lookup_failed' } }
  if (lock.locked) return { ok: false, code: 'PERIOD_LOCKED', details: { ...lock, entry_date: input.entry_date } }
  await assertEntryLinesPostable(supabase, companyId, input)
  const review = await settlementReviewRefusal(supabase, companyId, {
    sourceType: input.source_type,
    invoice,
    row: { ...transaction, merchant_name: transaction.merchant_name ?? null, description: transaction.description ?? '' },
    lines: input.lines,
    userId,
    actor: getActor(),
  })
  return review ? { ok: false, code: review.code, error: review } : null
}

async function runSupplierBankMatch(
  supabase: SupabaseClient,
  args: BookSupplierBankMatchArgs,
  progress: MatchProgress,
): Promise<BookSupplierBankMatchResult> {
  const { transaction, invoice, userId, companyId, log, customLines, match } = args
  const transactionId = transaction.id
  const supplierInvoiceId = invoice.id

  // Already booked? One answer for every caller, before anything else runs.
  const rebooking = await decideBankRowRebooking(supabase, companyId, transaction, {
    replace: args.stornoExisting === true,
  })
  if (rebooking.outcome === 'refuse') {
    return {
      ok: false,
      code: bankRowRefusalCode(rebooking, 'MATCH_SI_TX_ALREADY_BOOKED'),
      details: {
        journal_entry_id: rebooking.journalEntryId,
        voucher: rebooking.voucher,
        via: rebooking.via,
        storno_allowed: rebooking.replaceable,
      },
    }
  }
  const replaced = rebooking.outcome === 'replace' ? rebooking : null

  // Does the bank name another payment on the row? Asked before the duplicate
  // guard: `force` there answers for a verifikat, never for this.
  const named = await checkPaymentRowNames(supabase, companyId, transaction, [supplierInvoiceId], args.expectedPaymentOrderId, log)
  if (!named.ok) return { ok: false, code: named.code, details: { ...named.details } }

  // A verifikat that already books a payment of this invoice, posted while its
  // answer or its link was lost: refused, whatever `force` says, before the
  // duplicate guard below asks about one a person may dismiss.
  try {
    const standing = await unlinkedVerifikatRefusal(supabase, companyId, [supplierInvoiceId], 'supplier_payment')
    if (standing) return { ok: false, ...standing }
  } catch (err) {
    log.error('supplier bank match stopped: a verifikat already posted could not be ruled out', err as Error)
    return { ok: false, code: 'BANK_ROW_READ_FAILED', details: { read: 'journal_entries' } }
  }

  // Does a posted verifikat already book this payment? The customer match's
  // soft-duplicate guard, same detector, same force binding (accounted#58):
  // a voucher on the row's settlement account, same SEK amount within 7
  // days, in the supplier reading (skipClaimed): one that already pays or
  // registers an invoice, or is linked to any bank row, is that booking, so
  // two equal invoices paid the same week never flag each other. The row's
  // own categorization is its pointer, so the detector never names it. A
  // failed detection lets a person's match through without force (as on the
  // customer match), leaves a match nobody confirmed for a person, and
  // refuses force, which needs a detected candidate.
  let dismissedDuplicateId: string | null = null
  let duplicateUnread = false
  try {
    const candidate = await detectDuplicatePaymentVoucher(supabase, {
      companyId,
      transactionId,
      transactionDate: transaction.date,
      transactionAmount: transaction.amount,
      transactionCurrency: transaction.currency ?? null,
      transactionAmountSek: transaction.amount_sek ?? null,
      transactionExchangeRate: transaction.exchange_rate ?? null,
      cashAccountId: transaction.cash_account_id ?? null,
    }, { skipClaimed: true, ...(args.answeredDuplicateId ? { excludeJournalEntryIds: [args.answeredDuplicateId] } : {}) })
    if (!args.force) {
      if (candidate) return { ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE', details: { candidate } }
    } else if (!candidate || candidate.journal_entry_id !== args.expectedJournalEntryId) {
      return {
        ok: false,
        code: 'MATCH_SI_FORCE_CANDIDATE_MISMATCH',
        details: {
          expected_journal_entry_id: args.expectedJournalEntryId ?? null,
          detected_journal_entry_id: candidate?.journal_entry_id ?? null,
        },
      }
    } else {
      dismissedDuplicateId = candidate.journal_entry_id
      log.warn('soft-duplicate guard bypassed', {
        reason: 'force=true',
        transactionId,
        supplierInvoiceId,
        userId,
        dismissedJournalEntryId: dismissedDuplicateId,
      })
    }
  } catch (err) {
    if (args.force) {
      log.error('duplicate-payment-voucher detection failed under force=true', err as Error)
      return { ok: false, code: 'INTERNAL_ERROR', error: err }
    }
    if (args.match.action === 'auto_matched') {
      log.warn('duplicate-payment-voucher detection failed; left for a person', err as Error)
      return { ok: false, code: 'BANK_ROW_READ_FAILED', details: { read: 'duplicate_check' } }
    }
    duplicateUnread = true
    log.warn('duplicate-payment-voucher detection failed (continuing)', err as Error)
  }

  // Fail closed (accounted#58): planned as faktureringsmetoden, a
  // kontantmetod invoice that was never booked would only clear 2440 and its
  // cost and ingående moms would never be booked.
  const method = checkAccountingMethod(
    await supabase
      .from('company_settings')
      .select('accounting_method')
      .eq('company_id', companyId)
      .single(),
  )
  if (!method.ok) {
    log.error('supplier bank match refused: accounting method unavailable', method.error)
    return { ok: false, code: method.code, details: method.details }
  }
  const { accountingMethod } = method

  // Credit the cash account THIS transaction actually belongs to, never a
  // company-wide "last used" preference: last_supplier_payment_account is
  // written by the manual mark-paid flow (e.g. a private-funds payment
  // booked to 2893) and has no relationship to which bank account a real,
  // matched transaction settled from. Reusing it here silently misbooked a
  // genuine 1930 bank payment to 2893 once a private payment had set that
  // sticky default.
  // In the row's own currency, as the commit looks the account up.
  let paymentAccount: string
  try {
    paymentAccount = await resolveSettlementAccount(supabase, companyId, transaction.cash_account_id, log, transaction.currency)
  } catch (err) {
    log.warn('supplier bank match: settlement account not resolved', err as Error)
    const code = (err as { code?: unknown } | null)?.code
    return { ok: false, code: typeof code === 'string' ? code : 'MATCH_SI_JE_FAILED', error: err }
  }

  // Faktureringsmetoden with defer_invoice_booking: an invoice registered
  // without its verifikat is booked first by the Bokför step, then paid. Its
  // dry run runs every check first, so a refusal books nothing, and it says
  // what the payment will clear.
  const opCtx = { supabase, companyId, userId, log }
  const registrationPlan = await planRegistrationBeforeSettlement(opCtx, invoice, {
    settlementDate: transaction.date,
  })
  if (!registrationPlan.ok) return registrationPlan

  // One payment plan for every door that matches a bank row to a supplier
  // invoice (the dashboard POST, its preview, the v1 POST and the bank
  // payment order's own debit): the bank fee split (6570), the overshoot
  // guard, öresavrundning (3740), the SEK and kursdifferens resolution and
  // the kontantmetoden refusals. User-edited lines are not exempt: the ledger
  // update below comes from this plan. Refusing here, BEFORE any JE is
  // created, keeps a doomed match from burning a voucher number. A
  // kontantmetoden invoice without rows is refused here too
  // (SI_CASH_NO_ROWS): its generated verifikat would have no amounts.
  let fx: Awaited<ReturnType<typeof supplierBankMatchFx>>
  try {
    fx = await supplierBankMatchFx(supabase, companyId, invoice, transaction, {
      pendingPayableSek: registrationPlan.required ? registrationPlan.payableSek : undefined,
    })
  } catch (err) {
    return { ok: false, code: 'MATCH_SI_JE_FAILED', error: err }
  }
  const planned = planSupplierBankMatch({
    invoice,
    transaction,
    accountingMethod,
    // The person's own rows read none of the invoice's: a kontantmetoden
    // invoice without rows is refused only when the generator would book it.
    ownLines: !!customLines,
    ...fx,
    ...(args.quote && args.quote.rate > 0 ? { paymentRate: args.quote.rate, quotedFeeSek: args.quote.feeSek } : {}),
  })
  if (!planned.ok) {
    return { ok: false, code: planned.code, details: planned.details }
  }
  const { plan } = planned

  // Verifikat header description for user-edited lines; the entry generators
  // below write their own.
  const desc = buildSupplierDescription(
    'Utbetalning leverantörsfaktura',
    supplierInvoiceReference(invoice.supplier_invoice_number, invoice.arrival_number),
    invoice.supplier?.name || undefined,
  )

  // One open-period gate for every booking shape below: the entry generators
  // only return null for a date outside an open period, which the caller
  // could report as nothing better than a generic failure.
  let fiscalPeriodId: string | null
  try {
    fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, transaction.date)
  } catch (err) {
    // Answered as the posting's own refusal below: a caller may have registered the invoice by now.
    if (!isBookkeepingError(err)) throw err
    return { ok: false, code: (err as { code: string }).code, error: err }
  }
  if (!fiscalPeriodId) {
    return {
      ok: false,
      code: 'INVOICE_PAID_NO_FISCAL_PERIOD',
      details: { paymentDate: transaction.date },
    }
  }

  // User-edited lines must balance and name accounts the engine can resolve:
  // both refused before the registration and the storno below, which the
  // engine's own account refusal at posting would otherwise leave standing.
  if (customLines) {
    const { balanced, totalDebit, totalCredit } = lineBalance(customLines)
    if (!balanced) {
      return {
        ok: false,
        code: 'INVOICE_PAID_LINES_UNBALANCED',
        details: { totalDebit, totalCredit },
      }
    }
    const unresolvable = await findUnresolvableAccounts(
      supabase,
      companyId,
      customLines.map((l) => l.account_number),
    )
    if (unresolvable.length > 0) {
      return { ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: new AccountsNotInChartError(unresolvable) }
    }
  }

  // The company's momskoder, read once where the generated payment books from
  // them (a reverse-charge invoice under kontantmetoden, whose builder refuses
  // to guess its fiktiv moms without them): the checks below price, and the
  // booking posts, lines built from this one read, before the storno.
  let chartVatTreatments: ChartVatTreatments | undefined
  if (!customLines && plan.booking.kind === 'cash' && invoice.reverse_charge) {
    try {
      chartVatTreatments = await fetchChartVatTreatments(supabase, companyId)
    } catch (err) {
      log.error('supplier bank match: momskoder unreadable', err as Error)
      return {
        ok: false,
        code: 'MATCH_SI_JE_FAILED',
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      }
    }
  }

  const paymentSourceType = plan.booking.kind === 'cash' ? 'supplier_invoice_cash_payment' : 'supplier_invoice_paid'
  if (replaced) {
    let refusal: Awaited<ReturnType<typeof paymentRefusal>>
    try {
      refusal = await paymentRefusal(supabase, companyId, {
        input: {
          fiscal_period_id: fiscalPeriodId,
          entry_date: transaction.date,
          description: desc,
          source_type: paymentSourceType,
          source_id: invoice.id,
          bank_booking_context: [bankBookingContext(transaction, paymentAccount)],
          lines: customLines ?? buildSupplierBankMatchLines(invoice, plan.booking, paymentAccount, chartVatTreatments).lines,
        },
        transaction,
        invoice,
        paymentAccount,
        userId,
      })
    } catch (err) {
      log.warn('supplier bank match: payment refused or unchecked before the storno', err as Error)
      const code = isBookkeepingError(err) ? (err as { code?: unknown }).code : null
      return typeof code === 'string'
        ? { ok: false, code, error: err }
        : { ok: false, code: 'MATCH_SI_JE_FAILED', details: { reason: 'check_failed' } }
    }
    if (refusal) return refusal
  }

  // An API key's unattended ceiling, on the payment verifikat, before the
  // registration or the storno below posts anything: the engine refuses it
  // at commit too, but by then those would stand without the payment (an FX
  // difference can put the payment above a bank amount within the ceiling).
  if (actorUnattendedCeiling() !== null) {
    const paymentLines = customLines ?? buildSupplierBankMatchLines(invoice, plan.booking, paymentAccount, chartVatTreatments).lines
    const overCeiling = unattendedCeilingRefusal(debitTotal(paymentLines))
    if (overCeiling) return { ok: false, code: overCeiling.code, error: overCeiling }
  }

  // A match nobody confirmed never changes a filed momsdeklaration: under
  // kontantmetoden the payment books the cost and its moms, and a deferring
  // company's registration booked first books them on its own date.
  if (args.unattended) {
    const postings: Array<{ entry_date: string; lines: ReadonlyArray<Pick<CreateJournalEntryLineInput, 'account_number' | 'debit_amount' | 'credit_amount'>> }> = []
    try {
      postings.push({
        entry_date: transaction.date,
        lines: customLines ?? buildSupplierBankMatchLines(invoice, plan.booking, paymentAccount, chartVatTreatments).lines,
      })
      if (registrationPlan.required) {
        postings.push({ entry_date: registrationPlan.entry.entry_date, lines: registrationPlan.entry.lines })
      }
      for (const posting of postings) {
        const filed = await filedPeriodVoucherWarning(supabase, companyId, posting, 'bank_row')
        if (filed) {
          return { ok: false, code: 'MATCH_SI_UNATTENDED_FILED_VAT_PERIOD', details: { entry_date: posting.entry_date, ...filed.details } }
        }
      }
    } catch (err) {
      log.warn('supplier bank match: filed VAT period check failed; left for a person', err as Error)
      return { ok: false, code: 'MATCH_SI_UNATTENDED_FILED_VAT_PERIOD', details: { check_failed: true } }
    }
  }

  const registration = await bookRegistrationBeforeSettlement(opCtx, registrationPlan)
  if (!registration.ok) return registration
  if (registration.bookedHere) progress.registrationJournalEntryId = registration.journalEntryId
  progress.registrationWarnings = registration.warnings

  // The row's own categorization, which the person asked to replace: reversed
  // last, once nothing above can refuse. The engine releases the row (its
  // pointer, is_business and category) with the storno.
  if (replaced) {
    try {
      // Through the posting port: while POSTING_EVENTS is on, the storno
      // records ledger.storno of the bank line, user_created as on the
      // uncategorize door (the person chose this storno), dated the day.
      await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId,
        entryId: replaced.journalEntryId,
        event: () => bankLineStornoBusinessEvent(transactionId, todayIsoStockholm(), linkBasisColumns('user_created')),
        role: 'reversal',
      })
    } catch (err) {
      log.error('supplier bank match: storno of the row\'s own booking failed', err as Error, {
        journalEntryId: replaced.journalEntryId,
      })
      return { ok: false, code: 'MATCH_SI_JE_FAILED', error: err }
    }
    progress.reversed = { journalEntryId: replaced.journalEntryId, voucher: replaced.voucher }
    await logMatchEvent(supabase, userId, transactionId, 'storno_conflict_resolved', {
      supplierInvoiceId,
      previousState: { journal_entry_id: replaced.journalEntryId },
      newState: { journal_entry_id: null },
    })
  }

  let journalEntryId: string | null = null
  // The door's side of the purchase.paid event, read only while the port is on.
  const posting = (): SupplierPaymentPostingContext => ({
    linkBasis: linkBasisColumnsFor(args.linkBasis),
    settledAmount: plan.settledAmount,
  })

  try {
    if (customLines) {
      const input: CreateJournalEntryInput = {
        fiscal_period_id: fiscalPeriodId,
        entry_date: transaction.date,
        description: desc,
        source_type: paymentSourceType,
        source_id: invoice.id,
        bank_booking_context: [bankBookingContext(transaction, paymentAccount)],
        lines: customLines,
      }
      const journalEntry = await postingPort.postJournalEntry({
        supabase,
        companyId,
        userId,
        event: () =>
          supplierInvoicePaymentBusinessEvent(invoice, input, { paymentAccount, generated: false, bankLine: true }, posting()),
        input,
      })
      if (journalEntry) journalEntryId = journalEntry.id
    } else {
      // The generator the plan names, with every input it carries (the 6570
      // fee and the 3740 SEK clearing debt included): the same call the v1
      // door books with, and the lines the preview shows.
      const journalEntry = await createSupplierBankMatchEntry(supabase, companyId, userId, {
        invoice,
        booking: plan.booking,
        paymentAccount,
        transaction,
        posting,
        // The momskoder the checks above priced the lines with.
        ...(chartVatTreatments ? { chartVatTreatments } : {}),
      })
      if (journalEntry) journalEntryId = journalEntry.id
    }
  } catch (err) {
    log.error('failed to create supplier invoice payment journal entry', err as Error)
    // A failed payment voucher must fail the whole match. Proceeding used to
    // mark the invoice paid with NO voucher: an unrecoverable half-state:
    // mark-paid rejects 'paid' invoices and the match route rejects linked
    // transactions, so no flow could ever complete the booking afterwards.
    // The cash-method builder converts every leg through toSekOrThrow, so a
    // foreign invoice with no usable rate surfaces here as
    // SupplierInvoiceFxRateMissingError. Dispatch on its `code` (not
    // instanceof: the class is routinely vi.mock'ed away) so errorResponse
    // maps it to the registered 400 "ange fakturans växelkurs" entry instead
    // of a generic 500. Same code the preview returns for the same row.
    if ((err as { code?: unknown })?.code === 'SI_FX_RATE_MISSING') {
      return { ok: false, code: 'SI_FX_RATE_MISSING', error: err }
    }
    if (isBookkeepingError(err)) {
      const code = (err as { code?: unknown }).code
      return { ok: false, code: typeof code === 'string' ? code : 'MATCH_SI_JE_FAILED', error: err }
    }
    return {
      ok: false,
      code: 'MATCH_SI_JE_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }

  if (!journalEntryId) {
    return { ok: false, code: 'MATCH_SI_JE_FAILED' }
  }
  const paymentEntryId = journalEntryId
  const cancelPayment = async (explanation: string) => {
    const cancelled = await cancelOrphanedPaymentEntry(supabase, companyId, userId, paymentEntryId, explanation)
    if (!cancelled) progress.standingPaymentEntryId = paymentEntryId
  }

  // Claim the bank row right after its payment verifikat posts, as a
  // compare-and-set on what the gate read: a concurrent booking or match of
  // the row (a categorization, the payment order's own debit, a second tab)
  // makes this a no-op, and the verifikat just posted is cancelled instead
  // of standing next to the other booking. The pointer the gate let through
  // is null, a verifikat no longer posted, or the categorization reversed
  // above, which the storno released to null.
  const readPointer = transaction.journal_entry_id ?? null
  // Two literal compare-and-sets, not one interpolated .or(): the pointer
  // the gate read first, then none. Each is atomic, and the second only runs
  // when the first matched nothing, so the pair claims exactly what
  // "null or the pointer read" claims, and the phantom-column guard can
  // check both.
  const claimRow = (pointer: string | null) => {
    const claim = supabase
      .from('transactions')
      .update({
        supplier_invoice_id: supplierInvoiceId,
        // Clear the suggestion now that it is a confirmed link, mirroring the
        // customer-invoice route. Leaving it set kept a pointer at an invoice
        // this very request marks paid, i.e. the stale-pointer state every
        // read path now has to defend against.
        potential_supplier_invoice_id: null,
        journal_entry_id: paymentEntryId,
        is_business: true,
        // The payment is the row's booking now, not a reconciliation link. A
        // literal so the phantom-column scanner can verify the column set.
        reconciliation_method: null,
        ...linkBasisColumnsFor(args.linkBasis),
      })
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .is('supplier_invoice_id', null)
    return (pointer ? claim.eq('journal_entry_id', pointer) : claim.is('journal_entry_id', null)).select('id')
  }
  let claimed = await claimRow(readPointer)
  if (readPointer && !claimed.error && !claimed.data?.length) claimed = await claimRow(null)
  const { data: claimedRows, error: claimError } = claimed

  if (claimError || !claimedRows || claimedRows.length === 0) {
    await cancelPayment('Automatiskt makulerad: dubblettbokning förhindrad av samtidighetsskydd')
    if (claimError) {
      log.error('failed to link transaction to supplier invoice', claimError)
      return { ok: false, code: 'MATCH_SI_LINK_TX_FAILED' }
    }
    return {
      ok: false,
      code: 'MATCH_SI_TX_ALREADY_BOOKED',
      details: { journal_entry_id: null, voucher: null, via: 'concurrent', storno_allowed: false },
    }
  }

  // Undo what this call wrote after the payment verifikat, newest first, and
  // cancel the verifikat: a match that stops here must leave neither a
  // payment verifikat with no payment nor an invoice settled by a cancelled
  // one. Each write is a compare-and-set on this call's own verifikat, so
  // nothing a concurrent request wrote is touched. Never throws.
  const unwind = async (explanation: string, opts: { invoice: boolean }) => {
    if (opts.invoice) {
      const { error } = await supabase
        .from('supplier_invoices')
        .update({
          status: invoice.status,
          remaining_amount: invoice.remaining_amount,
          paid_amount: invoice.paid_amount,
          paid_at: invoice.paid_at ?? null,
          payment_journal_entry_id: invoice.payment_journal_entry_id ?? null,
          transaction_id: invoice.transaction_id ?? null,
        })
        .eq('id', supplierInvoiceId)
        .eq('company_id', companyId)
        .eq('payment_journal_entry_id', paymentEntryId)
      if (error) log.error('supplier bank match: invoice ledger update not undone', error, { journalEntryId: paymentEntryId })
    }
    const { error: releaseError } = await supabase
      .from('transactions')
      .update({
        supplier_invoice_id: null,
        potential_supplier_invoice_id: transaction.potential_supplier_invoice_id ?? null,
        journal_entry_id: null,
        is_business: replaced ? null : (transaction.is_business ?? null),
      })
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .eq('journal_entry_id', paymentEntryId)
    if (releaseError) {
      progress.rowNotReleased = true
      log.error('supplier bank match: bank row not released', releaseError, { journalEntryId: paymentEntryId })
    }
    await cancelPayment(explanation)
  }

  // Ledger update from the plan computed up front. An öre-absorbed settlement
  // reports remaining 0 / status paid even though the bank paid a sub-krona
  // less (or more): the residual lives on 3740, not the supplier ledger.
  const { newRemaining, newPaidAmount, isFullyPaid, newStatus, settledAmount } = plan
  const paidAt = isFullyPaid ? paidAtFromDate(transaction.date) : null

  const { data: updatedRows, error: updateInvError } = await supabase
    .from('supplier_invoices')
    .update({
      status: newStatus,
      remaining_amount: newRemaining,
      paid_amount: newPaidAmount,
      paid_at: paidAt,
      payment_journal_entry_id: paymentEntryId,
      transaction_id: transactionId,
    })
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    // The supplier the payment verifikat names: an invoice moved to another
    // supplier since it was read (Byt leverantör) is not settled by it.
    .eq('supplier_id', invoice.supplier_id)
    .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
    // And nothing was paid on it since: a part payment leaves the status
    // matchable, and the sums of the plan would write over it.
    .eq('paid_amount', invoice.paid_amount)
    .select('id')

  if (updateInvError) {
    log.error('failed to update supplier invoice', updateInvError)
    await unwind('Automatiskt makulerad: matchningen kunde inte sparas', { invoice: false })
    return { ok: false, code: 'MATCH_SI_INVOICE_UPDATE_FAILED', error: updateInvError }
  }

  if (!updatedRows || updatedRows.length === 0) {
    // CAS guard: the invoice was paid, in full or in part, by a concurrent
    // request between our read and write, or moved to another supplier. The payment voucher
    // we just posted belongs to no payment: release the row, cancel the
    // voucher and document the gap (mirrors mark-paid).
    const movedTo = await supplierMovedFrom(supabase, companyId, supplierInvoiceId, invoice.supplier_id)
    if (movedTo) {
      await unwind('Automatiskt makulerad: fakturan bytte leverantör medan betalningen bokades', { invoice: false })
      return {
        ok: false,
        code: 'SI_SUPPLIER_CHANGED',
        details: {
          supplier_id: movedTo,
          planned_supplier_id: invoice.supplier_id,
          // A registration this match booked first stands and names the
          // supplier the invoice stands on: booked after the move, or booked
          // before it and its text corrected by the move.
          ...(registration.bookedHere ? { registration_journal_entry_id: registration.journalEntryId } : {}),
        },
      }
    }
    await unwind('Automatiskt makulerad: dubblettbokning förhindrad av samtidighetsskydd', { invoice: false })
    // Paid in part: it still takes a payment, so the same match books it
    // against what is left.
    // read-error-ignored: only picks the wording, everything is undone already; an unread status gives the older answer.
    const { data: now } = await supabase
      .from('supplier_invoices')
      .select('status')
      .eq('id', supplierInvoiceId)
      .eq('company_id', companyId)
      .maybeSingle()
    const stillOpen = typeof now?.status === 'string' && isMatchableSupplierInvoiceStatus(now.status)
    return { ok: false, code: stillOpen ? 'MATCH_SI_INVOICE_CHANGED' : 'MATCH_SI_NOT_OPEN' }
  }

  // The row stores the debt settled, including any 3740 adjustment: actual cash
  // stays on the linked bank transaction and the payment account's journal line.
  const recorded = await recordSupplierInvoicePaymentRow(supabase, {
    userId,
    companyId,
    invoice,
    paymentDate: transaction.date,
    newPaidAmount,
    journalEntryId: paymentEntryId,
    transactionId,
    linkBasis: args.linkBasis,
  })

  if (!recorded.ok) {
    // 23505: this row already pays this invoice. Either way the payment is
    // not recorded, so nothing this call wrote may stay: it used to leave
    // the payment verifikat posted and the invoice settled by it.
    await unwind('Automatiskt makulerad: betalningen kunde inte registreras på leverantörsfakturan', { invoice: true })
    if (recorded.code === '23505') {
      return { ok: false, code: 'MATCH_SI_DUPLICATE_PAYMENT' }
    }
    if (recorded.error === 'KONTANTMETOD_CARRIED_PAYMENT_BEFORE_CUTOFF') return { ok: false, code: recorded.error }
    log.error('failed to record supplier invoice payment', new Error(recorded.error))
    return { ok: false, code: 'MATCH_SI_RECORD_PAYMENT_FAILED' }
  }

  // The invoice is now settled, so every OTHER transaction still carrying a
  // suggestion pointer at it is dead: retire them (issue #1259). This
  // request's own row was cleared by the claim above.
  if (isFullyPaid) {
    await clearSettledInvoiceSuggestions(
      supabase,
      companyId,
      'supplier_invoice',
      supplierInvoiceId,
      { exceptTransactionId: transactionId },
    )
  }

  // The bank row's own underlag, as on every booking of a row (BFL 5 kap 6-7 §):
  // a document already on another verifikat (the invoice's own, on its
  // registration) stays there. After the last step that can unwind: anchoring
  // cannot be undone. Never throws, the match stands either way.
  await propagateUnderlagForBookedTransaction(supabase, companyId, transactionId, journalEntryId)

  // Same requirement one table over: the SUPPLIER INVOICE's own retained
  // document must sit on a posted verifikat, or the payment verifikat we
  // just booked shows the invoice PDF while every missing-underlag surface
  // (which only accepts an anchored doc) warns "Underlag saknas". No-op when
  // it is already anchored, e.g. on the registration verifikat.
  await anchorSupplierInvoiceDocument(supabase, companyId, supplierInvoiceId)

  await logMatchEvent(supabase, userId, transactionId, match.action, {
    supplierInvoiceId,
    matchConfidence: match.confidence,
    matchMethod: match.method,
    newState: {
      status: newStatus,
      paid_amount: newPaidAmount,
      remaining_amount: newRemaining,
      // The verifikat a person dismissed as not this payment (force).
      ...(dismissedDuplicateId ? { dismissed_duplicate_journal_entry_id: dismissedDuplicateId } : {}),
      ...(named.dismissed ? { dismissed_payment_order_id: named.dismissed.payment_order_id } : {}),
      ...(match.newState ?? {}),
    },
  })

  const settledInvoice = {
    ...invoice,
    status: newStatus,
    remaining_amount: newRemaining,
    paid_amount: newPaidAmount,
    paid_at: paidAt,
    payment_journal_entry_id: journalEntryId,
    transaction_id: transactionId,
  } as SupplierInvoice
  try {
    await eventBus.emit({
      type: 'supplier_invoice.match_confirmed',
      payload: {
        supplierInvoice: settledInvoice,
        transaction: {
          ...transaction,
          supplier_invoice_id: supplierInvoiceId,
          potential_supplier_invoice_id: null,
          journal_entry_id: journalEntryId,
          is_business: true,
        } as Transaction,
        userId,
        companyId,
      },
    })
  } catch (err) {
    log.warn('supplier_invoice.match_confirmed event emission failed', err as Error)
  }
  // A match that settles the invoice in full is its supplier_invoice.paid
  // transition; a partial match is not. The CAS update above admits one
  // winner, so this fires once. paymentAmount is the debt settled, in
  // invoice currency, same as the payment row.
  await emitSupplierInvoicePaidIfSettled({
    newStatus,
    supplierInvoice: settledInvoice,
    paymentAmount: settledAmount,
    userId,
    companyId,
  })

  return {
    ok: true,
    journalEntryId,
    plan,
    settledInvoice,
    paidAt,
    registrationJournalEntryId: registration.bookedHere ? registration.journalEntryId : null,
    warnings: duplicateUnread ? [...registration.warnings, DUPLICATE_CHECK_FAILED_WARNING] : registration.warnings,
    paymentRowId: recorded.id,
  }
}

/**
 * What the registration verifikat bookSupplierBankMatch books first debits,
 * for the invoices that get one, from the Bokför step's own dry run. The
 * payment verifikat alone does not say what is booked: an invoice with omvänd
 * betalningsskyldighet debits its moms on top. The first invoice whose
 * registration is refused is null and ends the reading; so is every invoice
 * when the company's settings or the invoices cannot be read. Writes nothing.
 */
export async function registrationTotalsBookedFirst(
  ctx: OperationContext,
  supplierInvoiceIds: readonly string[],
): Promise<Map<string, number | null>> {
  const planned = await planRegistrationsBeforeBatchSettlement(ctx, supplierInvoiceIds, { settlementDate: async () => null })
  if (planned.ok) return new Map(planned.plans.map((plan) => [plan.supplierInvoiceId, plan.entry.total_debit]))
  const refused = planned.details?.supplier_invoice_id
  ctx.log.warn('supplier bank match: a registration booked first could not be worked out', {
    code: planned.code,
    supplierInvoiceId: refused,
  })
  return new Map((typeof refused === 'string' ? [refused] : supplierInvoiceIds).map((id) => [id, null]))
}
