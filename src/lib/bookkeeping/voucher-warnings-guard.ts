/**
 * The confirm-before-posting guard for typed verifikat: the plausibility
 * checks (voucher-plausibility.ts, with more input VAT than leasing or
 * hiring a personbil allows), the paying account on both sides
 * (lib/operations/inbox-paying-account.ts), a date after today (voucher-dated-ahead.ts),
 * the duplicate checks (voucher-duplicate-check.ts) and the blocks' own
 * warnings (voucher-block-warnings.ts: the moms of a period already
 * declared) as one answer every typed door gives the same way.
 *
 * Without an acknowledgement covering every warning the door refuses with
 * VOUCHER_NEEDS_CONFIRMATION (409) and details.warnings. The person reads them
 * and sends the same lines again with `acknowledged_warnings` naming the
 * codes. The checks run again on every send, so a warning that appears in
 * between (a duplicate posted meanwhile) is refused until it too is
 * acknowledged. A booking past acknowledged warnings leaves a
 * behandlingshistorik record on the verifikat (BFNAR 2013:2 p. 9.16), like a
 * dismissed bank duplicate does.
 *
 * Fail-open: a duplicate lookup or a block's check that errors never blocks
 * a booking; the pure checks cannot fail.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { actingHistoryActor } from '@/lib/bookkeeping/acting-actor'
import type { Logger } from '@/lib/logger'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { onPayingAccountWarning } from '@/lib/operations/inbox-paying-account'
import { VOUCHER_BLOCK_WARNINGS } from '@/lib/composition/voucher-block-warnings'
import { isPersonbilLeaseOrHireAccount } from './personbil-accounts'
import { checkVoucherPlausibility, personbilVatAboveHalf, type PlausibilityLine, type VoucherWarning } from './voucher-plausibility'
import { voucherDatedAheadWarning } from './voucher-dated-ahead'
import { detectVoucherDuplicates } from './voucher-duplicate-check'

export interface VoucherWarningsGuardInput {
  entry_date: string
  description: string
  lines: readonly PlausibilityLine[]
  /**
   * The verifikat a rättelse replaces (its date and lines as posted), so a
   * block judges the pair the rättelse posts and not the new lines alone.
   */
  replaces?: { id?: string; entry_date: string; lines: readonly PlausibilityLine[] } | null
  /** The verifikat being corrected is an ingående balans. */
  opening_balance?: boolean
}

export interface VoucherWarningsGuardOptions {
  /** The codes the person confirmed after seeing them (`acknowledged_warnings`). */
  acknowledged?: readonly string[] | null
  /**
   * Look for duplicates in the books. A door that books a bank row passes
   * false: its own bank duplicate guard already judges that row.
   */
  checkDuplicates?: boolean
  /** A draft being committed is never its own duplicate. */
  excludeJournalEntryId?: string
  /**
   * The advice for a person at the voucher (default true): a date after
   * today, the paying account on both sides, and more input VAT than leasing or hiring a personbil allows. The
   * v1 commit passes false: an integration posts on the date and the VAT its
   * own system gives the entry (a salary on its payday, a car hire firm's
   * full deduction), with no person there to confirm it, so either warning
   * would stop it outright. It says the latter in its answer instead.
   */
  personAdvice?: boolean
  /**
   * Warnings the door judged itself, confirmed like every other (a rättelse
   * moved out of a locked period that changes VAT, lib/vat/moved-correction-vat.ts).
   */
  extra?: readonly VoucherWarning[]
}

export type VoucherWarningsGuardResult =
  | { ok: true; acknowledged: VoucherWarning[] }
  | { ok: false; code: 'VOUCHER_NEEDS_CONFIRMATION'; details: { warnings: VoucherWarning[] } }

export async function runVoucherWarningsGuard(
  supabase: SupabaseClient,
  companyId: string,
  input: VoucherWarningsGuardInput,
  log: Logger,
  options: VoucherWarningsGuardOptions = {},
): Promise<VoucherWarningsGuardResult> {
  const warnings = checkVoucherPlausibility(input.lines)
  if (options.personAdvice !== false) {
    const personbil = personbilVatAboveHalf(input.lines, isPersonbilLeaseOrHireAccount)
    if (personbil) warnings.push(personbil)
    const onPayingAccount = onPayingAccountWarning(input.lines)
    if (onPayingAccount) warnings.push(onPayingAccount)
    // A rättelse sent without its own date posts on its original's.
    const datedAhead = voucherDatedAheadWarning(input.entry_date || input.replaces?.entry_date || '', {
      replacesEntryDate: input.replaces?.entry_date ?? null,
    })
    if (datedAhead) warnings.push(datedAhead)
  }
  if (options.checkDuplicates !== false) {
    try {
      warnings.push(...(await detectVoucherDuplicates(supabase, companyId, input, { excludeJournalEntryId: options.excludeJournalEntryId })))
    } catch (err) {
      log.warn('voucher duplicate detection failed (continuing)', err as Error)
    }
  }
  for (const block of VOUCHER_BLOCK_WARNINGS) {
    try {
      const warning = await block.warn(supabase, companyId, {
        // A rättelse sent without its own date posts on its original's.
        entry_date: input.entry_date || input.replaces?.entry_date || '',
        lines: input.lines,
        replaces: input.replaces ?? null,
        ...(input.opening_balance ? { opening_balance: true } : {}),
      })
      if (warning) warnings.push(warning)
    } catch (err) {
      log.warn(`voucher block warning ${block.id} failed (continuing)`, err as Error)
    }
  }
  // One verifikat is named once: that the invoice is on it already says more than the same date, text and amounts.
  const extra = options.extra ?? []
  const named = new Set<unknown>(extra.flatMap((w) => (w.code === 'INVOICE_ALREADY_BOOKED' ? (w.details.journal_entry_id ?? []) : [])))
  const own = warnings.filter((w) => w.code !== 'POSSIBLE_DUPLICATE_VOUCHER' || !named.has(w.details.journal_entry_id))
  return confirmVoucherWarnings([...own, ...extra], options.acknowledged)
}

/**
 * The guard's answer to warnings already judged: refused with
 * VOUCHER_NEEDS_CONFIRMATION until `acknowledged` names every code. A door
 * with no typed lines to run the whole guard on judges its own warning and
 * asks it here (a bank row booked by category, a samlingsverifikat, a date
 * moved by a rättelse: ./voucher-dated-ahead.ts), so the person confirms it
 * the same way.
 */
export function confirmVoucherWarnings(
  judged: ReadonlyArray<VoucherWarning | null | undefined>,
  acknowledgedCodes?: readonly string[] | null,
): VoucherWarningsGuardResult {
  const warnings = judged.filter((w): w is VoucherWarning => !!w)
  if (warnings.length === 0) return { ok: true, acknowledged: [] }

  const acknowledged = new Set(acknowledgedCodes ?? [])
  if (warnings.some((w) => !acknowledged.has(w.code))) {
    return { ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION', details: { warnings } }
  }
  return { ok: true, acknowledged: warnings }
}

/**
 * The behandlingshistorik record of a verifikat booked past acknowledged
 * warnings: the codes and the ids they pointed at, never the texts (the
 * payload is PII-checked). Best-effort: never fails the booking.
 */
export async function recordVoucherWarningsAcknowledged(params: {
  companyId: string
  userId: string
  journalEntryId: string
  warnings: readonly VoucherWarning[]
  door: string
  log: Logger
}): Promise<void> {
  const { companyId, userId, journalEntryId, warnings, door, log } = params
  if (warnings.length === 0) return
  try {
    await appendProcessingHistory({
      companyId,
      correlationId: journalEntryId,
      aggregateType: 'Verifikation',
      aggregateId: journalEntryId,
      eventType: 'VoucherWarningsAcknowledged',
      payload: {
        journal_entry_id: journalEntryId,
        door,
        codes: warnings.map((w) => w.code),
        duplicate_of_journal_entry_ids: warnings
          .map((w) => w.details.journal_entry_id)
          .filter((id): id is string => typeof id === 'string'),
        duplicate_of_transaction_ids: warnings
          .map((w) => w.details.transaction_id)
          .filter((id): id is string => typeof id === 'string'),
      },
      actor: actingHistoryActor(userId),
      occurredAt: new Date(),
    })
  } catch (err) {
    log.error('failed to append voucher-warnings behandlingshistorik', err as Error)
  }
}
