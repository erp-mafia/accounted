/**
 * Settle a ROT/RUT begäran: book Skatteverkets utbetalning and, optionally,
 * link the bank transaction that carried it.
 *
 *   Debit  19xx bank account  [amount]
 *   Credit 1513 Skattereduktion rot/rut      [amount]
 *
 * Shared between two callers:
 *   - REST: app/api/rot-rut/payout-requests/[id]/settle/route.ts
 *     (headless settle: amount/date/bank account supplied by the caller)
 *   - REST: app/api/transactions/[id]/match-rot-rut-payout/route.ts
 *     (bank-row match: amount/date/bank account come from the transaction,
 *     and the row is linked to the settlement voucher in the same call)
 *
 * Skatteverket decides per begäran but pays everything it decided that day
 * in ONE transfer (#2239). settleRotRutPayoutRequestSet books that bundle as
 * one voucher (one bank leg, one 1513 leg per begäran) and marks every
 * begäran settled by it, through the same writer and the same tail as the
 * single path; a bundle is always booked at exactly the decided sums.
 *
 * A fully paid begäran also clears the öre its invoices carried on 1513 beyond
 * the whole-kronor request (3740, see lib/invoices/rot-rut-receivable.ts),
 * recomputed here at booking so the voucher never trusts a stale preview.
 *
 * Under kontantmetoden an invoice whose customer payment booked only the
 * customer's share has its deduction share booked here, as försäljning and
 * utgående moms for what Skatteverket paid on it, instead of a 1513 credit
 * (lib/invoices/rot-rut-payout-recognition.ts). A partial beslut over several
 * invoices recorded as one total cannot be split per invoice: refused with
 * ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN (import the beslutsfil).
 *
 * A payout another verifikat already seems to book is asked about right before
 * the voucher, after everything the begäran itself refuses, on every door
 * (lib/invoices/rot-rut-payout-duplicate.ts).
 *
 * The journal entry IS the accounting record: engine failure blocks the whole
 * operation. Everything after the voucher is best-effort-with-loud-logging,
 * never an unbook (the voucher is immutable per BFL).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DeductionType } from '@/types'
import {
  createRotRutPayoutEntry,
  createRotRutPayoutSetEntry,
  type RotRutPayoutLeg,
} from '@/lib/bookkeeping/rot-rut-entries'
import type { RotRutPostingContext } from '@/lib/bookkeeping/rot-rut-business-events'
import { clearSettledInvoiceSuggestions } from '@/lib/invoices/clear-settled-invoice-suggestions'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { futurePaymentDateRefusal } from '@/lib/invoices/payment-date'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { roundOre } from '@/lib/money'
import { getPayoutOreRounding } from '@/lib/invoices/rot-rut-receivable'
import { getPayoutRecognition } from '@/lib/invoices/rot-rut-payout-recognition'
import { expectedRotRutPayoutAmount } from '@/lib/invoices/rot-rut-payout-matching'
import {
  checkRotRutPayoutDuplicate,
  recordRotRutPayoutDuplicateBypass,
  rotRutPayoutTarget,
  type RotRutPayoutDuplicateErrorCode,
  type RotRutPayoutDuplicateOverride,
} from '@/lib/invoices/rot-rut-payout-duplicate'
import type { BookingTarget } from '@/lib/transactions/booking-duplicate-detection'
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { createLogger } from '@/lib/logger'
import { linkBasisColumns } from '@/lib/links/stamp'

const log = createLogger('invoices/rot-rut-settle')

/** What both shapes hand the duplicate question. */
interface PayoutDuplicateParams {
  /** The bank row as the check reads one. Absent, the payout is checked by its date, amount and account. */
  bankRow?: BookingTarget
  /** The person's word past the question. */
  duplicateOverride?: RotRutPayoutDuplicateOverride
}

export interface SettleRotRutPayoutParams extends PayoutDuplicateParams {
  requestId: string
  paymentDate: string
  /** Defaults to decided_total ?? requested_total. */
  amount?: number
  /** BAS 19xx account the payout landed on; the company's primary bank account when nothing names one. */
  bankAccount?: string
  /**
   * Bank transaction that carried the payout. When set, the row is linked to
   * the settlement voucher (journal_entry_id) and its match hints are cleared.
   * The caller must have verified the row is unbooked and belongs to the
   * company; this function re-checks with an optimistic lock on
   * journal_entry_id IS NULL.
   */
  transactionId?: string
  /**
   * The transaction's journal_entry_id as the caller read it: null for a free
   * row, or the STALE id of a reversed/cancelled entry the route judged not
   * live (issue #988). The link CAS locks on exactly that value, so a stale
   * pointer can be overwritten while a concurrent live link still turns the
   * write into a no-op (same contract as link-journal-entry.ts).
   */
  previousJournalEntryId?: string | null
}

export interface SettledRotRutPayoutRequest {
  id: string
  name: string
  deduction_type: DeductionType
  status: string
  requested_total: number | string
  decided_total: number | string | null
  decided_at: string | null
  settlement_journal_entry_id: string | null
}

export type SettleRotRutPayoutErrorCode =
  | 'ROT_RUT_REQUEST_NOT_FOUND'
  | 'ROT_RUT_SETTLE_INVALID_STATE'
  | 'ROT_RUT_SETTLE_AMOUNT_EXCEEDS'
  | 'ROT_RUT_SETTLE_SET_AMOUNT'
  | 'ROT_RUT_SETTLE_RACE'
  | 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN'
  | 'ROT_RUT_MATCH_TX_LINK_FAILED'
  | 'PAYMENT_DATE_IN_FUTURE'
  | RotRutPayoutDuplicateErrorCode

/** A refusal by code. messageSv and messageEn, when set, say more than the code's own sentence. */
export interface SettleRotRutPayoutRefusal {
  ok: false
  kind: 'code'
  code: SettleRotRutPayoutErrorCode
  details?: Record<string, unknown>
  messageSv?: string
  messageEn?: string
}

export type SettleRotRutPayoutOutcome =
  | {
      ok: true
      request: SettledRotRutPayoutRequest
      journalEntryId: string
      amount: number
      fullyPaid: boolean
      /** Booked, but nobody could read whether the payout was in the books already. */
      duplicateCheckUnread: boolean
    }
  | SettleRotRutPayoutRefusal
  /**
   * A raw Supabase/engine error the route maps through errorResponse(). At
   * stage 'update' the voucher is already posted: journalEntryId names it so
   * a caller can persist the partial state instead of losing the id.
   */
  | { ok: false; kind: 'error'; error: unknown; stage: 'fetch' | 'book' | 'update'; journalEntryId?: string }

const SETTLED_REQUEST_COLUMNS =
  'id, name, deduction_type, status, requested_total, decided_total, decided_at, settlement_journal_entry_id'

export interface PayoutRequestRow {
  id: string
  name: string
  deduction_type: DeductionType
  status: string
  requested_total: number | string
  decided_total: number | string | null
  decided_at: string | null
  settlement_journal_entry_id: string | null
}

/** Mirrors the settle guard: no settlement voucher yet and not cancelled/rejected. */
export function isSettleable(request: Pick<PayoutRequestRow, 'status' | 'settlement_journal_entry_id'>): boolean {
  return (
    !request.settlement_journal_entry_id && !['cancelled', 'rejected'].includes(request.status)
  )
}

/**
 * CAS on settlement_journal_entry_id IS NULL: two concurrent settles (two
 * same-amount bank rows, or a headless call racing a match) must not both
 * attach and credit 1513 twice. Returns the updated row, null when the lock
 * was lost, or the raw error.
 */
async function attachSettlementVoucher(
  supabase: SupabaseClient,
  companyId: string,
  request: PayoutRequestRow,
  journalEntryId: string,
  amount: number,
  fullyPaid: boolean,
): Promise<{ updated: SettledRotRutPayoutRequest | null; error: unknown }> {
  const update: Record<string, unknown> = {
    settlement_journal_entry_id: journalEntryId,
    status: fullyPaid ? 'paid' : 'partially_paid',
    decided_total: request.decided_total ?? amount,
  }
  if (!request.decided_at) {
    update.decided_at = new Date().toISOString()
  }
  const { data: updated, error } = await supabase
    .from('rot_rut_payout_requests')
    .update(update)
    .eq('company_id', companyId)
    .eq('id', request.id)
    .is('settlement_journal_entry_id', null)
    .select(SETTLED_REQUEST_COLUMNS)
    .maybeSingle()
  return { updated: (updated as SettledRotRutPayoutRequest | null) ?? null, error }
}

/**
 * Link the bank row to the settlement voucher with an optimistic lock on the
 * pointer the route read (null for a free row, or the stale id of a reversed
 * entry, issue #988). A concurrent booking between that read and this write
 * changes the pointer, so the write matches 0 rows instead of silently
 * overwriting it (same CAS contract as link-journal-entry.ts). Returns false
 * when the link did not land; the voucher stands either way.
 */
async function linkTransactionToSettlement(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: {
    transactionId: string
    previousJournalEntryId: string | null
    journalEntryId: string
    logState: Record<string, unknown>
    logContext: Record<string, unknown>
  },
): Promise<boolean> {
  const txUpdate = supabase
    .from('transactions')
    .update({
      journal_entry_id: params.journalEntryId,
      is_business: true,
      category: 'income_other',
      potential_invoice_id: null,
      potential_supplier_invoice_id: null,
      potential_rot_rut_payout_request_id: null,
      // The match supersedes any prior reconciliation link (mirrors
      // match-invoice): a literal null keeps the phantom-column scanner
      // able to verify the column set.
      reconciliation_method: null,
      // The caller named this bank row as the payout; the request scope says who.
      ...linkBasisColumns('user_confirmed'),
    })
    .eq('id', params.transactionId)
    .eq('company_id', companyId)
  const { data: linkedRows, error: linkError } = await (params.previousJournalEntryId === null
    ? txUpdate.is('journal_entry_id', null)
    : txUpdate.eq('journal_entry_id', params.previousJournalEntryId)
  ).select('id')

  if (linkError || !linkedRows || linkedRows.length === 0) {
    // Voucher booked and request settled, but the bank row is not linked:
    // the user can still attach it via "Matcha mot befintlig verifikation".
    // Say exactly that instead of pretending the match went through.
    log.error('rot/rut payout settled but transaction link failed', linkError ?? undefined, {
      ...params.logContext,
      journalEntryId: params.journalEntryId,
      transactionId: params.transactionId,
      reason: linkError?.message ?? 'optimistic lock returned 0 rows',
    })
    return false
  }

  // An utbetalningsbesked pinned on the bank row becomes the voucher's
  // underlag (BFL 5 kap 6 §), as every other booking path does.
  await propagateUnderlagForBookedTransaction(
    supabase,
    companyId,
    params.transactionId,
    params.journalEntryId,
  )

  await logMatchEvent(supabase, userId, params.transactionId, 'matched', {
    matchConfidence: 1.0,
    matchMethod: 'rot_rut_payout_manual_confirm',
    newState: { journal_entry_id: params.journalEntryId, ...params.logState },
  })
  return true
}

/**
 * What the settle saw, for the posting port's event (read only while
 * POSTING_EVENTS is on): a payout matched from a bank row names that row (the
 * caller named it as the payout, as the row's own link records), a headless
 * settle is the person's statement that Skatteverket paid.
 */
function payoutPostingContext(transactionId: string | undefined): RotRutPostingContext {
  return transactionId
    ? { linkBasis: linkBasisColumns('user_confirmed'), bankLine: true }
    : { linkBasis: linkBasisColumns('user_created'), bankLine: false }
}

/** A fully paid begäran mirrors requested_amount onto every item's decided_amount. */
async function mirrorDecidedAmounts(supabase: SupabaseClient, requestId: string): Promise<void> {
  const { data: items, error: itemsFetchError } = await supabase
    .from('rot_rut_payout_request_items')
    .select('id, requested_amount')
    .eq('request_id', requestId)
  if (itemsFetchError) {
    log.warn('failed to fetch items for decided_amount mirror', {
      payoutRequestId: requestId,
      message: itemsFetchError.message,
    })
  }
  for (const item of items ?? []) {
    const { error: mirrorError } = await supabase
      .from('rot_rut_payout_request_items')
      .update({ decided_amount: item.requested_amount })
      .eq('id', item.id)
    if (mirrorError) {
      log.warn('failed to mirror decided_amount onto item', {
        itemId: item.id,
        message: mirrorError.message,
      })
    }
  }
}

/**
 * Point a begäran at a payout verifikat booked outside the settle flow, with
 * the settle's own writes: a set-off on the skattekonto is Skatteverket's
 * payout received there instead of the bank, and its verifikat
 * (skattekonto-booking.ts, the payout's lines from buildRotRutPayoutLines)
 * settles the begäran like a settle voucher. The CAS on
 * settlement_journal_entry_id IS NULL picks one winner; the decided_amount
 * mirror for a fully paid begäran and the dead bank-row hints follow. The
 * verifikat may still be a draft: deleting it clears the pointer (ON DELETE
 * SET NULL), a reversal releases it (release_rot_rut_settlement_on_reversal).
 */
export async function attachRotRutPayoutVoucher(
  supabase: SupabaseClient,
  companyId: string,
  params: { requestId: string; journalEntryId: string; amount: number },
): Promise<
  | { ok: true; request: SettledRotRutPayoutRequest; fullyPaid: boolean }
  /**
   * ROT_RUT_SETTLE_INVALID_STATE: another verifikat settles the begäran.
   * ROT_RUT_REQUEST_CANCELLED_OR_REJECTED: it is cancelled or rejected.
   */
  | {
      ok: false
      kind: 'code'
      code:
        | 'ROT_RUT_REQUEST_NOT_FOUND'
        | 'ROT_RUT_SETTLE_INVALID_STATE'
        | 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED'
        | 'ROT_RUT_SETTLE_RACE'
    }
  /**
   * `previous` is set when the settle write itself failed: its answer may
   * have been lost after it applied, so a caller that gives the verifikat up
   * puts the begäran back first (releaseRotRutPayoutVoucher).
   */
  | { ok: false; kind: 'error'; error: unknown; previous?: PayoutRequestRow }
> {
  const { data: request, error: fetchError } = await supabase
    .from('rot_rut_payout_requests')
    .select('id, name, deduction_type, status, requested_total, decided_total, decided_at, settlement_journal_entry_id')
    .eq('company_id', companyId)
    .eq('id', params.requestId)
    .maybeSingle()
  if (fetchError) return { ok: false, kind: 'error', error: fetchError }
  if (!request) return { ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_NOT_FOUND' }
  const row = request as PayoutRequestRow
  if (!isSettleable(row)) {
    return {
      ok: false,
      kind: 'code',
      code: row.settlement_journal_entry_id ? 'ROT_RUT_SETTLE_INVALID_STATE' : 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED',
    }
  }

  const amount = roundOre(params.amount)
  const fullyPaid = amount >= Number(row.requested_total)
  const { updated, error } = await attachSettlementVoucher(supabase, companyId, row, params.journalEntryId, amount, fullyPaid)
  if (error) return { ok: false, kind: 'error', error, previous: row }
  if (!updated) return { ok: false, kind: 'code', code: 'ROT_RUT_SETTLE_RACE' }
  if (fullyPaid) await mirrorDecidedAmounts(supabase, params.requestId)
  await clearSettledInvoiceSuggestions(supabase, companyId, 'rot_rut_payout_request', params.requestId, {
    exceptTransactionId: null,
  })
  return { ok: true, request: updated, fullyPaid }
}

/**
 * Undo attachRotRutPayoutVoucher's settle write, for a caller that gives up
 * the verifikat before it was posted (a draft it is about to cancel): the
 * begäran gets back the columns that write set, as attach read them. The CAS
 * on settlement_journal_entry_id = the verifikat touches only a begäran that
 * this verifikat settled, so it is safe whether the settle write applied or
 * not. Only for a write whose answer was lost (attach's `previous`): after a
 * settle that answered, its decided_amount mirror and cleared hints follow,
 * and those are not undone here.
 */
export async function releaseRotRutPayoutVoucher(
  supabase: SupabaseClient,
  companyId: string,
  params: { previous: PayoutRequestRow; journalEntryId: string },
): Promise<{ error: unknown }> {
  const { error } = await supabase
    .from('rot_rut_payout_requests')
    .update({
      settlement_journal_entry_id: null,
      status: params.previous.status,
      decided_total: params.previous.decided_total,
      decided_at: params.previous.decided_at,
    })
    .eq('company_id', companyId)
    .eq('id', params.previous.id)
    .eq('settlement_journal_entry_id', params.journalEntryId)
  return { error: error ?? null }
}

export async function settleRotRutPayoutRequest(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: SettleRotRutPayoutParams,
): Promise<SettleRotRutPayoutOutcome> {
  // Typed by hand, the date is the day the money moved. A bank row brings its own.
  if (!params.transactionId) {
    const futureDate = futurePaymentDateRefusal(params.paymentDate)
    if (futureDate) return { ok: false, kind: 'code', ...futureDate }
  }

  const { data: payoutRequest, error: fetchError } = await supabase
    .from('rot_rut_payout_requests')
    .select('*')
    .eq('company_id', companyId)
    .eq('id', params.requestId)
    .maybeSingle()

  if (fetchError) {
    return { ok: false, kind: 'error', error: fetchError, stage: 'fetch' }
  }
  if (!payoutRequest) {
    return { ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_NOT_FOUND' }
  }

  if (!isSettleable(payoutRequest)) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_INVALID_STATE',
      details: {
        status: payoutRequest.status,
        already_settled: !!payoutRequest.settlement_journal_entry_id,
      },
    }
  }

  const amount =
    params.amount ?? Number(payoutRequest.decided_total ?? payoutRequest.requested_total)

  // A partial settlement must follow a recorded beslut: without this guard a
  // settle with amount < requested_total on an undecided request would flip
  // it to partially_paid while bypassing the PATCH lifecycle rule that
  // partially_paid requires decided_total: the beslut would never be
  // recorded and later PATCH calls would be blocked by ALLOWED_TRANSITIONS.
  if (amount < Number(payoutRequest.requested_total) && payoutRequest.decided_total == null) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_INVALID_STATE',
      details: {
        status: payoutRequest.status,
        reason:
          'Delutbetalning kräver att Skatteverkets beslut registreras först (decided_total via PATCH).',
      },
    }
  }

  // Never book more than Skatteverket can owe on this begäran: a larger bank
  // row (a moms/skattekonto refund, two begäran in one transfer) would drive
  // 1513 into a credit balance and rewrite decided_total to the bank amount.
  // Two begäran in one transfer is the set path (settleRotRutPayoutRequestSet);
  // anything else the user books another way. This path stays exact.
  const expectedAmount = roundOre(Number(payoutRequest.decided_total ?? payoutRequest.requested_total))
  if (amount > expectedAmount + 0.005) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_AMOUNT_EXCEEDS',
      details: { amount, expected_amount: expectedAmount, status: payoutRequest.status },
    }
  }

  const fullyPaid = amount >= Number(payoutRequest.requested_total)
  // Partial payouts and reduced beslut keep their remainder on 1513 for the
  // manual follow-up; only a fully paid begäran clears its öre.
  const oreRounding = fullyPaid
    ? await getPayoutOreRounding(supabase, companyId, payoutRequest, amount)
    : { rounding: 0, invoiceCount: 0 }
  // Kontantmetoden's second step: the share the customer's payment left
  // unbooked is försäljning and moms now, never a 1513 credit.
  const recognition = await getPayoutRecognition(supabase, companyId, payoutRequest, amount, params.paymentDate)
  if (!recognition.ok) {
    if ('code' in recognition) return { ok: false, kind: 'code', code: recognition.code, details: recognition.details }
    return { ok: false, kind: 'error', error: recognition.error, stage: 'fetch' }
  }

  const booking = await payoutToBook(supabase, companyId, { ...params, amount })
  if (!booking.ok) return booking
  const { payout } = booking
  const duplicate = await checkRotRutPayoutDuplicate(supabase, { companyId, userId, log }, booking.target, params.duplicateOverride)
  if (!duplicate.ok) return duplicate

  // The voucher is the accounting record: engine failure must block.
  let journalEntryId: string
  try {
    const entry = await createRotRutPayoutEntry(
      supabase,
      companyId,
      userId,
      {
        requestId: payoutRequest.id,
        requestName: payoutRequest.name,
        deductionType: payoutRequest.deduction_type,
        paymentDate: params.paymentDate,
        amount,
        oreRounding: oreRounding.rounding,
        invoiceCount: oreRounding.invoiceCount,
        bankAccount: payout.bankAccount,
        recognition: recognition.recognition ?? undefined,
      },
      () => payoutPostingContext(params.transactionId),
    )
    journalEntryId = entry.id
  } catch (engineError) {
    return { ok: false, kind: 'error', error: engineError, stage: 'book' }
  }
  if (duplicate.dismissed) {
    await recordRotRutPayoutDuplicateBypass({ companyId, userId, log }, { ...payout, journalEntryId }, duplicate.dismissed)
  }

  const { updated, error: updateError } = await attachSettlementVoucher(
    supabase,
    companyId,
    payoutRequest,
    journalEntryId,
    amount,
    fullyPaid,
  )

  if (updateError) {
    // The voucher exists (immutable per BFL) but the request row didn't
    // absorb the link: surface loudly, do NOT try to unbook.
    log.error('rot/rut payout entry booked but request update failed', updateError as Error, {
      journalEntryId,
      payoutRequestId: params.requestId,
    })
    return { ok: false, kind: 'error', error: updateError, stage: 'update', journalEntryId }
  }
  if (!updated) {
    // The loser's voucher already exists (immutable per BFL): say so loudly
    // rather than overwrite the winner.
    log.error('rot/rut payout entry booked but request was settled concurrently', undefined, {
      journalEntryId,
      payoutRequestId: params.requestId,
    })
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_RACE',
      details: { journal_entry_id: journalEntryId, request_id: params.requestId },
    }
  }

  if (params.transactionId) {
    const linked = await linkTransactionToSettlement(supabase, userId, companyId, {
      transactionId: params.transactionId,
      previousJournalEntryId: params.previousJournalEntryId ?? null,
      journalEntryId,
      logState: {
        rot_rut_payout_request_id: params.requestId,
        request_status: updated.status,
        amount,
      },
      logContext: { payoutRequestId: params.requestId },
    })
    if (!linked) {
      return {
        ok: false,
        kind: 'code',
        code: 'ROT_RUT_MATCH_TX_LINK_FAILED',
        details: { journal_entry_id: journalEntryId, request_id: params.requestId },
      }
    }
  }

  if (fullyPaid) {
    await mirrorDecidedAmounts(supabase, params.requestId)
  }

  // The request is settled: every OTHER bank row still hinting at it is a dead
  // suggestion. This row's own hint was cleared by the link update above.
  await clearSettledInvoiceSuggestions(
    supabase,
    companyId,
    'rot_rut_payout_request',
    params.requestId,
    { exceptTransactionId: params.transactionId ?? null },
  )

  log.info('rot/rut payout settled', {
    userId,
    payoutRequestId: params.requestId,
    journalEntryId,
    amount,
    fullyPaid,
    transactionId: params.transactionId ?? null,
  })

  return {
    ok: true,
    request: updated,
    journalEntryId,
    amount,
    fullyPaid,
    duplicateCheckUnread: duplicate.unread,
  }
}

/**
 * The payout with the bank account its voucher debits, and the payout as the
 * duplicate question reads it. The account is settled here, so the question,
 * the voucher and the record of a bypass name the same one.
 */
async function payoutToBook<P extends { paymentDate: string; amount: number; bankAccount?: string; bankRow?: BookingTarget }>(
  supabase: SupabaseClient,
  companyId: string,
  params: P,
): Promise<
  | { ok: true; payout: P & { bankAccount: string }; target: BookingTarget }
  | { ok: false; kind: 'error'; error: unknown; stage: 'book' }
> {
  try {
    const payout = { ...params, bankAccount: params.bankAccount ?? (await resolvePrimaryBankAccount(supabase, companyId, log)) }
    return { ok: true, payout, target: await rotRutPayoutTarget(supabase, companyId, payout) }
  } catch (error) {
    return { ok: false, kind: 'error', error, stage: 'book' }
  }
}

/** One begäran's leg of a payout booked at its expected sum (planRotRutPayoutLegs). */
export interface PlannedRotRutPayoutLeg {
  request: PayoutRequestRow
  /** Only a leg covering the requested total completes the begäran; a lower beslut stays partially_paid. */
  fullyPaid: boolean
  /** The leg as the payout verifikat books it (buildRotRutPayoutLines). */
  leg: RotRutPayoutLeg
}

export type PlanRotRutPayoutLegsOutcome =
  | { ok: true; legs: PlannedRotRutPayoutLeg[] }
  | { ok: false; kind: 'code'; code: 'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN'; details?: Record<string, unknown> }
  | { ok: false; kind: 'error'; error: unknown }

/**
 * The legs of a payout that pays each begäran its expected sum
 * (expectedRotRutPayoutAmount), in the given order: the öre a fully paid begäran
 * clears (getPayoutOreRounding) and kontantmetoden's second step
 * (getPayoutRecognition), read as of the payment date. The one composition
 * behind a bundle of begäran (settleRotRutPayoutRequestSet) and a begäran paid
 * in a deposit with customer payments (lib/invoices/batch-rot-rut-payouts.ts).
 * Reads only; the caller has checked that every request is settleable.
 */
export async function planRotRutPayoutLegs(
  supabase: SupabaseClient,
  companyId: string,
  requests: readonly PayoutRequestRow[],
  paymentDate: string,
): Promise<PlanRotRutPayoutLegsOutcome> {
  const legs = requests.map((request) => {
    const amount = expectedRotRutPayoutAmount(request)
    return { request, amount, fullyPaid: amount >= Number(request.requested_total) }
  })
  // Same rule as the single path: only a fully paid leg clears its öre.
  const oreRoundings = await Promise.all(
    legs.map((leg) =>
      leg.fullyPaid
        ? getPayoutOreRounding(supabase, companyId, leg.request, leg.amount)
        : { rounding: 0, invoiceCount: 0 },
    ),
  )
  // Same rule as the single path: kontantmetoden's second step per begäran.
  const recognitions = await Promise.all(
    legs.map((leg) => getPayoutRecognition(supabase, companyId, leg.request, leg.amount, paymentDate)),
  )
  for (const recognition of recognitions) {
    if (recognition.ok) continue
    if ('code' in recognition) return { ok: false, kind: 'code', code: recognition.code, details: recognition.details }
    return { ok: false, kind: 'error', error: recognition.error }
  }
  return {
    ok: true,
    legs: legs.map((leg, i) => ({
      request: leg.request,
      fullyPaid: leg.fullyPaid,
      leg: {
        requestId: leg.request.id,
        requestName: leg.request.name,
        deductionType: leg.request.deduction_type,
        amount: leg.amount,
        oreRounding: oreRoundings[i].rounding,
        invoiceCount: oreRoundings[i].invoiceCount,
        recognition: (recognitions[i].ok ? recognitions[i].recognition : null) ?? undefined,
      },
    })),
  }
}

export interface SettleRotRutPayoutSetParams extends PayoutDuplicateParams {
  /** The begäran Skatteverket paid together, in booking order. */
  requestIds: string[]
  paymentDate: string
  /** The bank row amount: must equal the requests' expected payouts to the öre. */
  amount: number
  /** BAS 19xx account the payout landed on; the company's primary bank account when nothing names one. */
  bankAccount?: string
  /** See SettleRotRutPayoutParams.transactionId. */
  transactionId?: string
  /** See SettleRotRutPayoutParams.previousJournalEntryId. */
  previousJournalEntryId?: string | null
}

export type SettleRotRutPayoutSetOutcome =
  | {
      ok: true
      requests: SettledRotRutPayoutRequest[]
      journalEntryId: string
      amount: number
      /** See SettleRotRutPayoutOutcome. */
      duplicateCheckUnread: boolean
    }
  | SettleRotRutPayoutRefusal
  | { ok: false; kind: 'error'; error: unknown; stage: 'fetch' | 'book' | 'update'; journalEntryId?: string }

/**
 * Settle several begäran with ONE bank transfer: one voucher (debit 19xx for
 * the transfer, one 1513 credit per begäran), every request pointed at it,
 * the row linked once. Refuses before booking anything unless every request
 * is open and unsettled and the expected payouts sum to the transfer
 * exactly: Skatteverket pays the decided sums, so a bundle never books
 * anything but decided_total ?? requested_total per begäran. A begäran
 * Skatteverket decided at less than requested is a legitimate member (its
 * leg is the beslut) and ends up partially_paid with its items untouched,
 * exactly as the single path leaves it for manual handling; the others
 * complete as paid.
 */
export async function settleRotRutPayoutRequestSet(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: SettleRotRutPayoutSetParams,
): Promise<SettleRotRutPayoutSetOutcome> {
  const requestIds = [...new Set(params.requestIds)]
  if (requestIds.length === 0) {
    return { ok: false, kind: 'code', code: 'ROT_RUT_REQUEST_NOT_FOUND' }
  }

  const { data: rows, error: fetchError } = await supabase
    .from('rot_rut_payout_requests')
    .select('*')
    .eq('company_id', companyId)
    .in('id', requestIds)
  if (fetchError) {
    return { ok: false, kind: 'error', error: fetchError, stage: 'fetch' }
  }
  const byId = new Map(((rows ?? []) as PayoutRequestRow[]).map((row) => [row.id, row] as const))
  const missing = requestIds.filter((id) => !byId.has(id))
  if (missing.length > 0) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_REQUEST_NOT_FOUND',
      details: { request_ids: missing },
    }
  }
  // Booking order follows the caller's order (largest first from the matcher).
  const requests = requestIds.map((id) => byId.get(id)!)

  const blocked = requests.find((request) => !isSettleable(request))
  if (blocked) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_INVALID_STATE',
      details: {
        request_id: blocked.id,
        status: blocked.status,
        already_settled: !!blocked.settlement_journal_entry_id,
      },
    }
  }

  const expectedTotal = roundOre(requests.reduce((sum, request) => sum + expectedRotRutPayoutAmount(request), 0))
  const amount = roundOre(params.amount)
  if (Math.abs(amount - expectedTotal) > 0.005) {
    return {
      ok: false,
      kind: 'code',
      code: 'ROT_RUT_SETTLE_SET_AMOUNT',
      details: { amount, expected_total: expectedTotal, request_ids: requestIds },
    }
  }

  // A recorded lower beslut stays partially_paid; only a leg covering the
  // requested total completes the begäran (planRotRutPayoutLegs).
  const planned = await planRotRutPayoutLegs(supabase, companyId, requests, params.paymentDate)
  if (!planned.ok) {
    if (planned.kind === 'code') return { ok: false, kind: 'code', code: planned.code, details: planned.details }
    return { ok: false, kind: 'error', error: planned.error, stage: 'fetch' }
  }
  const legs = planned.legs.map((p) => ({ request: p.request, amount: p.leg.amount, fullyPaid: p.fullyPaid }))

  const booking = await payoutToBook(supabase, companyId, { ...params, amount })
  if (!booking.ok) return booking
  const { payout } = booking
  const duplicate = await checkRotRutPayoutDuplicate(supabase, { companyId, userId, log }, booking.target, params.duplicateOverride)
  if (!duplicate.ok) return duplicate

  // The voucher is the accounting record: engine failure must block.
  let journalEntryId: string
  try {
    const entry = await createRotRutPayoutSetEntry(
      supabase,
      companyId,
      userId,
      {
        paymentDate: params.paymentDate,
        bankAccount: payout.bankAccount,
        legs: planned.legs.map((p) => p.leg),
      },
      () => payoutPostingContext(params.transactionId),
    )
    journalEntryId = entry.id
  } catch (engineError) {
    return { ok: false, kind: 'error', error: engineError, stage: 'book' }
  }
  if (duplicate.dismissed) {
    await recordRotRutPayoutDuplicateBypass({ companyId, userId, log }, { ...payout, requestId: requestIds[0]!, journalEntryId }, duplicate.dismissed)
  }

  // Every request absorbs the same voucher under its own CAS. A lost lock
  // means that begäran was settled concurrently by another voucher: this
  // voucher then credits 1513 once too often for it. Say so loudly (the
  // details name the requests that did attach); never unbook.
  const settled: SettledRotRutPayoutRequest[] = []
  for (const leg of legs) {
    const { updated, error: updateError } = await attachSettlementVoucher(
      supabase,
      companyId,
      leg.request,
      journalEntryId,
      leg.amount,
      leg.fullyPaid,
    )
    if (updateError) {
      log.error('rot/rut payout set entry booked but request update failed', updateError as Error, {
        journalEntryId,
        payoutRequestId: leg.request.id,
        settledRequestIds: settled.map((request) => request.id),
      })
      return { ok: false, kind: 'error', error: updateError, stage: 'update', journalEntryId }
    }
    if (!updated) {
      log.error('rot/rut payout set entry booked but a request was settled concurrently', undefined, {
        journalEntryId,
        payoutRequestId: leg.request.id,
        settledRequestIds: settled.map((request) => request.id),
      })
      return {
        ok: false,
        kind: 'code',
        code: 'ROT_RUT_SETTLE_RACE',
        details: {
          journal_entry_id: journalEntryId,
          request_id: leg.request.id,
          settled_request_ids: settled.map((request) => request.id),
        },
      }
    }
    settled.push(updated)
  }

  if (params.transactionId) {
    const linked = await linkTransactionToSettlement(supabase, userId, companyId, {
      transactionId: params.transactionId,
      previousJournalEntryId: params.previousJournalEntryId ?? null,
      journalEntryId,
      logState: {
        rot_rut_payout_request_ids: requestIds,
        request_statuses: settled.map((request) => request.status),
        amount,
      },
      logContext: { payoutRequestIds: requestIds },
    })
    if (!linked) {
      return {
        ok: false,
        kind: 'code',
        code: 'ROT_RUT_MATCH_TX_LINK_FAILED',
        details: { journal_entry_id: journalEntryId, request_ids: requestIds },
      }
    }
  }

  // Every settled begäran carries a voucher now and is no longer matchable,
  // so its sibling hints die either way; the item mirror is for the fully
  // paid ones only (a partial beslut keeps its item amounts for the manual
  // follow-up, as on the single path).
  for (const leg of legs) {
    if (leg.fullyPaid) await mirrorDecidedAmounts(supabase, leg.request.id)
    await clearSettledInvoiceSuggestions(supabase, companyId, 'rot_rut_payout_request', leg.request.id, {
      exceptTransactionId: params.transactionId ?? null,
    })
  }

  log.info('rot/rut payout set settled', {
    userId,
    payoutRequestIds: requestIds,
    journalEntryId,
    amount,
    transactionId: params.transactionId ?? null,
  })

  return { ok: true, requests: settled, journalEntryId, amount, duplicateCheckUnread: duplicate.unread }
}
