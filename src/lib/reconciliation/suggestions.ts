import type { SupabaseClient } from '@supabase/supabase-js'
import { manualLink } from './bank-reconciliation'
import { DEFAULT_SETTLEMENT_ACCOUNT } from './cash-account-scope'
import { suggestionAmountProblem, suggestionVoucherConsumed } from './suggestion-checks'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
import { failedForCompanyContext } from '@/lib/company/company-context-refusal'
import { ACTIVE_COMPANY_CHANGED } from '@/lib/company/active-company-changed'

/**
 * Confirm / reject persisted journal-entry match suggestions
 * (transactions.potential_journal_entry_id, written by the reconciliation
 * sweep's 0.75-0.89 band).
 *
 * Confirming is a reconciliation LINK, never a booking. Revalidated per pair
 * at click time, in this order: row still exists and is unlinked, suggestion
 * still present, suggested verifikat not already settled by another
 * transaction on the row's account in its direction (a pointer or a
 * bank_line slice, lib/transactions/voucher-bank-leg.ts), the voucher's net
 * movement on the settlement account still
 * agrees with the transaction's amount and direction (a suggestion computed
 * before an inline rattelse re-priced the bank leg must die here, not link),
 * and finally manualLink's own checks (entry posted, line on the settlement
 * account, optimistic lock on the row). Stale pairs are skipped and reported,
 * never failing the batch.
 *
 * The consumption check is read-then-act per request; two CONCURRENT requests
 * confirming different rows against the same verifikat can both pass it. The
 * sibling-clear trigger closes the window after the first commit, and a
 * double-settled voucher still surfaces as a non-zero difference on the
 * Bankavstamning status card, but within a single request the sequential
 * re-fetch is the real guarantee.
 */

export type SuggestionSkipReason =
  | 'not_found'
  | 'no_suggestion'
  /** The row's suggestion names another verifikat than the one the caller reviewed. */
  | 'suggestion_changed'
  | 'already_linked'
  | 'voucher_consumed'
  | 'amount_mismatch'
  | 'link_failed'

export interface SuggestionActionResult {
  confirmed: string[]
  rejected: string[]
  skipped: Array<{ transactionId: string; reason: SuggestionSkipReason; message?: string }>
  /**
   * Set when the batch stopped at a company switch (stopAtCompanySwitch):
   * the row it stopped at and the rows after it are named neither confirmed
   * nor skipped; none of them was linked.
   */
  stopped?: typeof ACTIVE_COMPANY_CHANGED
}

interface SuggestionRow {
  id: string
  amount: number | string | null
  currency: string | null
  journal_entry_id: string | null
  potential_journal_entry_id: string | null
  potential_match_method: string | null
  potential_match_confidence: number | string | null
  cash_account_id: string | null
}

/** A read that failed: the row is skipped as link_failed, never taken for an answer. */
const READ_FAILED = 'read_failed' as const

/** Said on a row whose read failed: nothing was linked or cleared, a retry may. */
const READ_FAILED_MESSAGE = 'Kunde inte läsa förslaget. Försök igen.'

async function fetchSuggestionRow(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
): Promise<SuggestionRow | null | typeof READ_FAILED> {
  const { data, error } = await supabase
    .from('transactions')
    .select(
      'id, amount, currency, journal_entry_id, potential_journal_entry_id, potential_match_method, potential_match_confidence, cash_account_id',
    )
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return READ_FAILED
  return (data as SuggestionRow | null) ?? null
}

/**
 * Resolve the settlement account manualLink must validate the voucher line
 * against. Rows with a cash_account_id use that account's ledger_account. Rows
 * WITHOUT one were swept under the PRIMARY cash account's scope
 * (includeUnassigned), so confirmation must resolve the same way: hard-coding
 * '1930' made every unassigned-row suggestion unconfirmable in a company whose
 * primary account is e.g. 1920 Plusgiro. '1930' remains only the final
 * fallback for companies with no cash_accounts rows at all. The same choice
 * suggestionSettlementAccount (./suggestion-checks.ts) makes on cash accounts
 * already read: change one, change the other.
 */
async function resolveSettlementAccount(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string | null,
): Promise<string | typeof READ_FAILED> {
  const query = supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId)
  const { data, error } = cashAccountId
    ? await query.eq('id', cashAccountId).maybeSingle()
    : await query.eq('is_primary', true).maybeSingle()
  // An unread account is not a missing one: 1930 would stand in for it, and
  // the link would be checked against another account's line.
  if (error) return READ_FAILED
  return (data?.ledger_account as string | undefined) ?? DEFAULT_SETTLEMENT_ACCOUNT
}

/**
 * The suggested voucher's net movement on the settlement account must still
 * agree with the transaction, in the transaction's own currency. Returns null
 * when it does; a skip reason message when it does not or cannot be verified
 * (suggestionAmountProblem, ./suggestion-checks.ts).
 */
async function verifySuggestedAmount(
  supabase: SupabaseClient,
  tx: SuggestionRow,
  accountNumber: string,
): Promise<string | null | typeof READ_FAILED> {
  const { data: lines, error } = await supabase
    .from('journal_entry_lines')
    .select('debit_amount, credit_amount, currency, amount_in_currency')
    .eq('journal_entry_id', tx.potential_journal_entry_id)
    .eq('account_number', accountNumber)
  if (error) return READ_FAILED

  return suggestionAmountProblem(lines ?? [], tx, accountNumber)
}

/**
 * `expectedJournalEntryIds`: the verifikat the caller reviewed per bank row
 * (Att bokföra's ready-made matches). A row whose suggestion names another
 * one now, because the matcher ran again after the review, is skipped
 * (suggestion_changed) instead of linked to a verifikat nobody saw. A row
 * not named in it is confirmed against its suggestion as it stands.
 *
 * `stopAtCompanySwitch`: the session's own client links (the dashboard
 * door), so its active company decides where it may write, and a switch in
 * another tab moves it mid-batch. A link that fails because the session no
 * longer writes in this company (failedForCompanyContext) stops the batch:
 * every row left would fail the same way. Unset for a caller with no active
 * company to switch.
 */
export async function confirmJournalEntrySuggestions(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionIds: string[],
  options: { expectedJournalEntryIds?: Readonly<Record<string, string>>; stopAtCompanySwitch?: boolean } = {},
): Promise<SuggestionActionResult> {
  const result: SuggestionActionResult = { confirmed: [], rejected: [], skipped: [] }

  // Sequential on purpose: each pair is re-fetched at its turn, so when two
  // batch rows suggest the SAME verifikat the first confirm consumes it and the
  // second reads its (trigger-cleared) suggestion as gone instead of racing.
  for (const transactionId of transactionIds) {
    const tx = await fetchSuggestionRow(supabase, companyId, transactionId)
    if (tx === READ_FAILED) {
      result.skipped.push({ transactionId, reason: 'link_failed', message: READ_FAILED_MESSAGE })
      continue
    }
    if (!tx) {
      result.skipped.push({ transactionId, reason: 'not_found' })
      continue
    }
    if (tx.journal_entry_id) {
      result.skipped.push({ transactionId, reason: 'already_linked' })
      continue
    }
    if (!tx.potential_journal_entry_id) {
      result.skipped.push({ transactionId, reason: 'no_suggestion' })
      continue
    }
    const expected = options.expectedJournalEntryIds?.[transactionId]
    if (expected && expected !== tx.potential_journal_entry_id) {
      result.skipped.push({ transactionId, reason: 'suggestion_changed' })
      continue
    }

    // Explicit consumption check on top of the invalidation trigger: a
    // verifikat another transaction already settles is not offered twice.
    // A suggestion is one row for the voucher's whole bank movement, so any
    // other row holding it on this account in this direction, by its pointer
    // or by a bank_line slice (a bulk-booked samlingsverifikat, a 1:N split),
    // leaves no room for it. The pointer alone missed the slices (GitHub
    // #3507); manualLink's room check backs this up for N:1 links.
    const held = await readBankLegHolders(supabase, companyId, [tx.potential_journal_entry_id], [transactionId])
    if (!held.ok) {
      result.skipped.push({
        transactionId,
        reason: 'link_failed',
        message: 'Kunde inte läsa verifikationens befintliga kopplingar. Försök igen.',
      })
      continue
    }
    if (suggestionVoucherConsumed(held.holders.get(tx.potential_journal_entry_id) ?? [], tx)) {
      result.skipped.push({ transactionId, reason: 'voucher_consumed' })
      continue
    }

    const accountNumber = await resolveSettlementAccount(supabase, companyId, tx.cash_account_id)
    if (accountNumber === READ_FAILED) {
      result.skipped.push({ transactionId, reason: 'link_failed', message: READ_FAILED_MESSAGE })
      continue
    }

    // Amount/direction revalidation: a suggestion is a snapshot, and the
    // voucher's bank leg can legally change after it was computed (inline
    // rattelse strike-and-replace keeps status 'posted', so no invalidation
    // trigger fires). Never link on a stale snapshot.
    const amountProblem = await verifySuggestedAmount(supabase, tx, accountNumber)
    if (amountProblem === READ_FAILED) {
      result.skipped.push({ transactionId, reason: 'link_failed', message: READ_FAILED_MESSAGE })
      continue
    }
    if (amountProblem) {
      result.skipped.push({ transactionId, reason: 'amount_mismatch', message: amountProblem })
      continue
    }

    const linkResult = await manualLink(
      supabase,
      companyId,
      transactionId,
      tx.potential_journal_entry_id,
      userId,
      accountNumber,
      {
        // A person confirmed the matcher's suggestion: the matcher and its
        // score are the evidence, the confirmation is the basis.
        linkBasis: {
          basis: 'user_confirmed',
          evidence: {
            ...(tx.potential_match_method ? { rule_id: tx.potential_match_method } : {}),
            ...(tx.potential_match_confidence !== null && tx.potential_match_confidence !== undefined
              ? { score: Number(tx.potential_match_confidence) }
              : {}),
          },
        },
      },
    )
    if (
      !linkResult.success &&
      options.stopAtCompanySwitch === true &&
      (await failedForCompanyContext(supabase, userId, companyId, linkResult))
    ) {
      result.stopped = ACTIVE_COMPANY_CHANGED
      break
    }
    if (!linkResult.success) {
      result.skipped.push({
        transactionId,
        // Another row took the bank leg between the check above and the link.
        reason: linkResult.code === 'VOUCHER_BANK_LEG_CONSUMED' ? 'voucher_consumed' : 'link_failed',
        message: linkResult.error,
      })
      continue
    }

    result.confirmed.push(transactionId)
    // Awaited: on serverless an unawaited promise can be frozen when the
    // response returns, silently dropping the audit row. logMatchEvent itself
    // never throws.
    await logMatchEvent(supabase, userId, transactionId, 'linked_to_existing_voucher', {
      matchMethod: tx.potential_match_method ?? undefined,
      matchConfidence:
        tx.potential_match_confidence !== null
          ? Number(tx.potential_match_confidence)
          : undefined,
      newState: {
        journal_entry_id: tx.potential_journal_entry_id,
        reconciliation_method: 'manual',
        confirmed_suggestion: true,
      },
    })
  }

  return result
}

export async function rejectJournalEntrySuggestions(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionIds: string[],
): Promise<SuggestionActionResult> {
  const result: SuggestionActionResult = { confirmed: [], rejected: [], skipped: [] }

  for (const transactionId of transactionIds) {
    const tx = await fetchSuggestionRow(supabase, companyId, transactionId)
    if (tx === READ_FAILED) {
      result.skipped.push({ transactionId, reason: 'link_failed', message: READ_FAILED_MESSAGE })
      continue
    }
    if (!tx) {
      result.skipped.push({ transactionId, reason: 'not_found' })
      continue
    }
    if (!tx.potential_journal_entry_id) {
      result.skipped.push({ transactionId, reason: 'no_suggestion' })
      continue
    }

    const { error } = await supabase
      .from('transactions')
      .update({
        potential_journal_entry_id: null,
        potential_match_method: null,
        potential_match_confidence: null,
      })
      .eq('id', transactionId)
      .eq('company_id', companyId)

    if (error) {
      result.skipped.push({ transactionId, reason: 'link_failed', message: error.message })
      continue
    }

    result.rejected.push(transactionId)
    // With its company: readRejectedPairs counts only those.
    await logMatchEvent(supabase, userId, transactionId, 'suggestion_cleared', {
      companyId,
      previousState: {
        potential_journal_entry_id: tx.potential_journal_entry_id,
        potential_match_method: tx.potential_match_method,
        potential_match_confidence: tx.potential_match_confidence,
      },
    })
  }

  return result
}
