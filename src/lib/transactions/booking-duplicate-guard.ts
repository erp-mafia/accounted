/**
 * Booking-time duplicate guard with the bound `force` override, as one
 * function for the categorize doors.
 *
 * About to mint a NEW verifikat for a bank line: if the ledger already books
 * this affärshändelse (an already-booked sibling transaction, or an unlinked
 * voucher that books the same amount on the bank account, e.g. a supplier
 * invoice marked paid or a salary payout), a second verifikat would
 * double-count one real event (felaktig bokföring per BFL 5 kap 1-2 §). The
 * guard refuses with TRANSACTION_BOOK_POSSIBLE_DUPLICATE and the candidate;
 * the caller confirms with `force: true` bound to the reviewed candidate
 * (`expected_duplicate_journal_entry_id` or
 * `expected_duplicate_transaction_id`). The candidate is re-detected here, so
 * a guessed id cannot wave the guard away (TRANSACTION_BOOK_FORCE_CANDIDATE
 * _MISMATCH), and a bypass leaves a durable behandlingshistorik record
 * (BFNAR 2013:2 p. 9.16).
 *
 * Called by categorizeTransaction (lib/transactions/categorize-core.ts), the
 * service behind every categorize door, so each refuses the same
 * double-bookings with the same code and honours the same override. The
 * detection itself is `detectBookingDuplicate`. The skattekonto half (a tax
 * account booked straight from the bank after the skattekonto booked the
 * same tax, issue #50) needs the kontering, so the categorize door runs it
 * once the mapping is known: runSkattekontoTaxGuard below, same code, same
 * override.
 *
 * Without force a check that could not be made (the detection throws) does not
 * stop the booking: the verdict says detection_failed, and a door nobody
 * stands at refuses on it (categorizeTransaction, options.unattended).
 * Fail-closed with force: a bypass that cannot be re-verified is refused.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  detectBookingDuplicate,
  type BookedDuplicateCandidate,
  type BookingDuplicateExclusions,
  type BookingTarget,
} from '@/lib/transactions/booking-duplicate-detection'
import {
  detectSkattekontoDouble,
  isSkattekontoTaxCandidateFor,
  type KonteringBookingTarget,
  type SkattekontoTaxDoubleCandidate,
} from '@/lib/transactions/skattekonto-tax-double'
import { actingHistoryActor, skipRequestRecord } from '@/lib/bookkeeping/acting-actor'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import type { DuplicateVerdict } from '@/lib/suggestion-log/checks'
import type { Logger } from '@/lib/logger'

/** The override fields of CategorizeTransactionSchema / BookTransactionSchema. */
export interface BookingDuplicateOverride {
  force?: boolean
  expected_duplicate_transaction_id?: string
  expected_duplicate_journal_entry_id?: string
}

export interface BookingDuplicateGuardOptions {
  /** Same-batch siblings to exclude (bulk drivers only; see BookingDuplicateExclusions). */
  exclude?: BookingDuplicateExclusions
  /**
   * Whether an honoured `force` writes the dismissal record. Callers pass
   * false on a dry-run: the binding is still verified, but a dry-run never
   * books. On a live call the record is written here, before the booking, so
   * a booking refused later (locked period, invalid template) still leaves
   * it; every door that records a dismissal behaves this way today.
   */
  recordDismissal?: boolean
  /**
   * Door that honoured the override, stored in the dismissal record. The v1
   * REST doors pass 'api_force', as match-batch and bulk-book do; the
   * dashboard omits it.
   */
  via?: string
  /**
   * The caller runs runSkattekontoTaxGuard once its kontering is known
   * (issue #50). A `force` naming a verifikat these halves do not detect is
   * then not refused here when it can be a skattekonto candidate
   * (isSkattekontoTaxCandidateFor): the result carries it as
   * `deferredForce` and runSkattekontoTaxGuard must re-detect exactly it.
   */
  deferForceToSkattekonto?: boolean
}

export type BookingDuplicateGuardResult =
  /**
   * verdict: how the guard let the booking through, for the decision's
   * checks. deferredForce: the verifikat a force names, bound later by
   * runSkattekontoTaxGuard (deferForceToSkattekonto only). dismissed: the
   * candidate an honoured force goes past, for the approval card and for a
   * door that keeps its own record.
   */
  | { ok: true; verdict: DuplicateVerdict; deferredForce?: string; dismissed?: BookedDuplicateCandidate }
  | {
      ok: false
      code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE'
      details: { candidate: BookedDuplicateCandidate }
    }
  | {
      ok: false
      code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH'
      details: Record<string, unknown>
    }

export async function runBookingDuplicateGuard(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  target: BookingTarget,
  override: BookingDuplicateOverride,
  log: Logger,
  options: BookingDuplicateGuardOptions = {},
): Promise<BookingDuplicateGuardResult> {
  const { recordDismissal = true, via, exclude } = options
  let candidate: BookedDuplicateCandidate | null = null
  let unread = false
  try {
    candidate = await detectBookingDuplicate(supabase, companyId, target, exclude)
  } catch (err) {
    unread = true
    log.warn(override.force ? 'booking-time duplicate detection failed under force' : 'booking-time duplicate detection failed (continuing)', err as Error)
  }
  if (!override.force) {
    if (candidate) {
      return { ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate } }
    }
    return { ok: true, verdict: { kind: unread ? 'detection_failed' : 'clear' } }
  }
  if (unread) return { ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH', details: { detection_failed: true } }
  // A force reviewed on the skattekonto half's candidate (issue #50): no
  // bank-line candidate exists, and the verifikat it names is bound once
  // the kontering is known.
  if (
    !candidate &&
    options.deferForceToSkattekonto &&
    override.expected_duplicate_journal_entry_id &&
    (await isSkattekontoTaxCandidateFor(supabase, companyId, target.date, override.expected_duplicate_journal_entry_id))
  ) {
    return { ok: true, verdict: { kind: 'clear' }, deferredForce: override.expected_duplicate_journal_entry_id }
  }
  // force=true is bound to the reviewed candidate. A sibling-transaction
  // candidate carries a transaction_id; a ledger-only voucher candidate
  // does not, so both are bound by journal_entry_id. Either echoed id
  // confirms. Refuse the bypass unless the re-detected candidate still
  // matches, so a guessed id can't wave the guard away.
  if (
    !candidate ||
    !(
      (candidate.journal_entry_id &&
        candidate.journal_entry_id === override.expected_duplicate_journal_entry_id) ||
      (candidate.transaction_id &&
        candidate.transaction_id === override.expected_duplicate_transaction_id)
    )
  ) {
    return {
      ok: false,
      code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
      details: {
        expected_duplicate_transaction_id: override.expected_duplicate_transaction_id ?? null,
        expected_duplicate_journal_entry_id: override.expected_duplicate_journal_entry_id ?? null,
        detected_transaction_id: candidate?.transaction_id ?? null,
        detected_journal_entry_id: candidate?.journal_entry_id ?? null,
      },
    }
  }
  log.warn('booking-time duplicate guard bypassed', {
    reason: 'force=true',
    transactionId: target.id,
    dismissedTransactionId: candidate.transaction_id,
    dismissedJournalEntryId: candidate.journal_entry_id,
  })
  if (recordDismissal) await recordBookingDuplicateDismissal(companyId, userId, target, candidate, via, log)
  return {
    ok: true,
    verdict: { kind: 'forced', journal_entry_id: candidate.journal_entry_id ?? null, transaction_id: candidate.transaction_id ?? null },
    dismissed: candidate,
  }
}

/**
 * Persist a dismissed candidate to behandlingshistorik (BFNAR 2013:2 p.
 * 9.16): booking over a DETECTED possible double-booking is a bookkeeping
 * decision that needs a durable record; a warn in the application log is
 * ephemeral. Best-effort: never blocks the booking. Exported for a door that
 * writes it once its booking is posted (match-batch), with recordDismissal false.
 */
export async function recordBookingDuplicateDismissal(
  companyId: string,
  userId: string,
  target: BookingTarget,
  candidate: BookedDuplicateCandidate,
  via: string | undefined,
  log: Logger,
): Promise<void> {
  try {
    await appendProcessingHistory({
      companyId,
      correlationId: target.id,
      aggregateType: 'BankTransaction',
      aggregateId: target.id,
      eventType: 'BankTransactionDuplicateDismissed',
      payload: {
        transaction_id: target.id,
        dismissed_transaction_id: candidate.transaction_id,
        dismissed_journal_entry_id: candidate.journal_entry_id,
        // Null when the candidate's SEK value could not be established
        // (a rateless foreign sibling); the foreign figures below then
        // carry the durable record instead of a fabricated kr amount.
        amount_ore: candidate.amount != null ? Math.round(candidate.amount * 100) : null,
        dismissed_currency: candidate.currency,
        dismissed_amount_in_currency: candidate.amount_in_currency,
        entry_date: candidate.entry_date,
        // Whether the user dismissed a confirmed same-amount twin or a
        // candidate whose kr figure was never established: the
        // behandlingshistorik has to say which.
        amount_verified: candidate.amount_verified,
        unverified_reason: candidate.unverified_reason,
        ...(via ? { via } : {}),
        ...skipRequestRecord(),
      },
      actor: actingHistoryActor(userId),
      occurredAt: new Date(),
    })
  } catch (logErr) {
    log.error('failed to append duplicate-dismissal behandlingshistorik', logErr as Error)
  }
}

export type SkattekontoTaxGuardResult =
  /**
   * verdict: null when the half found nothing and nothing was bypassed;
   * detection_failed when it could not be read. skipped: on a dry run, the
   * candidate allow_duplicate goes past, for the approval card.
   */
  | { ok: true; verdict: DuplicateVerdict | null; skipped?: SkattekontoTaxDoubleCandidate }
  | Extract<BookingDuplicateGuardResult, { ok: false }>

/**
 * The booking guard's skattekonto half for a door whose kontering is known
 * only after runBookingDuplicateGuard ran (categorize, issue #50; the
 * detection is detectSkattekontoDouble). Same code and override as the
 * bank-line halves:
 *
 *   - no override: a candidate is refused as TRANSACTION_BOOK_POSSIBLE
 *     _DUPLICATE with `candidate.skattekonto` set;
 *   - `deferredForce` (runBookingDuplicateGuard deferred it): the candidate
 *     re-detected here must be exactly that verifikat, else
 *     TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH; a match books, with the
 *     dismissal record;
 *   - `allow_duplicate`: books, with the dismissal record.
 *
 * A caller whose force was bound to a bank-line candidate does not call
 * this: the user has already confirmed booking over a possible duplicate.
 * A detection that failed does not stop a booking without an override (the
 * verdict is detection_failed); a deferred force that cannot be re-verified is
 * refused.
 */
export async function runSkattekontoTaxGuard(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  target: KonteringBookingTarget,
  override: { allow_duplicate?: boolean },
  log: Logger,
  options: BookingDuplicateGuardOptions & { deferredForce?: string | null } = {},
): Promise<SkattekontoTaxGuardResult> {
  const { recordDismissal = true, via, exclude, deferredForce } = options
  let candidate: SkattekontoTaxDoubleCandidate | null = null
  let unread = false
  try {
    candidate = await detectSkattekontoDouble(supabase, companyId, target, exclude)
  } catch (err) {
    unread = true
    log.warn(deferredForce ? 'skattekonto double detection failed under force' : 'skattekonto double detection failed (continuing)', err as Error)
  }
  if (deferredForce) {
    if (!candidate || candidate.journal_entry_id !== deferredForce) {
      return {
        ok: false,
        code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
        details: {
          expected_duplicate_transaction_id: null,
          expected_duplicate_journal_entry_id: deferredForce,
          detected_transaction_id: null,
          detected_journal_entry_id: candidate?.journal_entry_id ?? null,
        },
      }
    }
    log.warn('booking-time duplicate guard bypassed', {
      reason: 'force=true',
      transactionId: target.id,
      dismissedJournalEntryId: candidate.journal_entry_id,
    })
    if (recordDismissal) await recordBookingDuplicateDismissal(companyId, userId, target, candidate, via, log)
    return { ok: true, verdict: { kind: 'forced', journal_entry_id: candidate.journal_entry_id, transaction_id: null } }
  }
  if (!candidate) return { ok: true, verdict: unread ? { kind: 'detection_failed' } : null }
  if (override.allow_duplicate === true) {
    if (!recordDismissal) return { ok: true, verdict: null, skipped: candidate }
    await recordBookingDuplicateDismissal(companyId, userId, target, candidate, 'allow_duplicate', log)
    return { ok: true, verdict: { kind: 'allowed', journal_entry_id: candidate.journal_entry_id, transaction_id: null } }
  }
  return { ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate } }
}
