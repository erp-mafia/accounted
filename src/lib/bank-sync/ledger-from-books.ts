/**
 * Before an unattended sweep of history the books already hold: a bank
 * account the books keep on another 19xx ledger account than the one it got
 * is moved there, when that is sure, so the sweep reads the verifikat that
 * already book its rows.
 *
 * A bank account gets its ledger account from a fixed rule when the bank is
 * connected (lib/cash-accounts/ledger-slots.ts): the currency default, then
 * the next free slot. Books brought in by SIE or a provider migration keep
 * each bank account on a number of their own. When the two differ, the
 * sweep, which runs per cash account on that account's own ledger account
 * (#1290), finds none of the imported verifikat, and every row of the
 * account reads as unbooked. The books say where the account belongs
 * (lib/cash-accounts/ledger-evidence.ts), and the bank pages offer that as a
 * suggestion with one click (crm#1066). This takes the same suggestion
 * without the click when nothing depends on where the account is now:
 *   - one save makes it: an active connection that lists every account in
 *     it (the suggestion's one_click);
 *   - at least one account moves on its rows' own evidence: its open rows
 *     have posted lines on the other ledger account on the same day for the
 *     same amount, and no balance says otherwise ('transactions'). A move on
 *     a balance match alone stays a suggestion;
 *   - no bank row of any account in it is booked yet, so no verifikat stays
 *     behind on the old ledger account and nobody has worked with the
 *     account where it is.
 * The change is the bank picker's own save (changeBankAccountLedgers), so
 * save_bank_account_selection stays the one writer of a bank account's
 * ledger account and event_log keeps the change as behandlingshistorik. It
 * writes no journal entry and changes no verifikat: the caller's sweep then
 * links what it links at its own floor and proposes the rest. A primary on
 * 1930 that only makes room hands its flag to the account that takes 1930
 * (keepPrimaryOnMainLedger).
 *
 * Never throws: after a failure an account not moved yet stays where it was,
 * and its suggestion stays on the bank pages for a person to take. The result
 * says so (stopped), so that an unattended caller tries again: its sweep read
 * such an account on a ledger account the books do not use.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { isCashAccountBusy, retryWhileCashAccountBusy } from '@/lib/bookkeeping/cash-account-busy'
import { changeBankAccountLedgers } from '@/lib/cash-accounts/ledger-change'
import { loadLedgerSuggestions } from '@/lib/cash-accounts/ledger-suggestions'
import type { LedgerSuggestionView } from '@/lib/cash-accounts/ledger-suggestion-view'
import { primaryIneligibleReason } from '@/lib/cash-accounts/primary'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'
import type { CashAccount } from '@/types'

const log = createLogger('bank-sync/ledger-from-books')

/** One bank account moved, or (dry run) to be moved, onto the ledger account its books keep it on. */
export interface BooksLedgerMove {
  cashAccountId: string | null
  from: string | null
  to: string
}

/** The moves made, and whether the run stopped on a failure before it had made every sure one. */
export interface BooksLedgerMoves {
  moves: BooksLedgerMove[]
  stopped: boolean
}

/** Whether a suggestion may be taken without a person's review (see the header). */
export function isSureWithoutReview(suggestion: LedgerSuggestionView): boolean {
  return (
    suggestion.one_click &&
    suggestion.selection !== null &&
    !suggestion.two_connections &&
    suggestion.accounts.length > 0 &&
    suggestion.accounts.every((account) => account.booked_rows === 0) &&
    suggestion.accounts.some((account) => account.basis === 'transactions')
  )
}

/**
 * Whether a live bank account of the company (of the connection, when one is
 * named) has no bank row linked to a verifikat yet. Only such an account can
 * be part of a sure move, so a company working with its accounts never pays
 * for the evidence read.
 */
async function hasAccountWithNothingLinked(
  supabase: SupabaseClient,
  companyId: string,
  connectionId: string | undefined,
): Promise<boolean> {
  let accounts = supabase
    .from('cash_accounts')
    .select('id')
    .eq('company_id', companyId)
    .eq('enabled', true)
    .not('bank_connection_id', 'is', null)
  if (connectionId) accounts = accounts.eq('bank_connection_id', connectionId)
  const { data, error } = await accounts
  if (error) throw dbError(error, 'Cash accounts')
  for (const { id } of (data ?? []) as Array<{ id: string }>) {
    const { data: linked, error: linkedError } = await supabase
      .from('transactions')
      .select('id')
      .eq('company_id', companyId)
      .eq('cash_account_id', id)
      .not('journal_entry_id', 'is', null)
      .limit(1)
    if (linkedError) throw dbError(linkedError, 'Bank rows')
    if ((linked ?? []).length === 0) return true
  }
  return false
}

/**
 * The company's primary cash account when it is on 1930. A company starts
 * with its primary there (the seeded Företagskonto row), and the account its
 * bank lists first takes that row over; a primary on another ledger account
 * is one a person chose.
 */
async function primaryOnMainLedger(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id')
    .eq('company_id', companyId)
    .eq('ledger_account', DEFAULT_SETTLEMENT_ACCOUNT)
    .eq('is_primary', true)
    .maybeSingle()
  if (error) throw dbError(error, 'Cash accounts')
  return (data as { id: string } | null)?.id ?? null
}

/**
 * A booking that names no bank account (net pay, an invoice marked as paid, a
 * dividend) lands on the primary account's ledger account
 * (lib/bookkeeping/settlement-account.ts), and a payment file pays from the
 * primary (lib/payments/paying-account.ts). The save leaves the flag on the
 * bank account it moves. When the primary on 1930 (`primaryId`, read before
 * the first move) only made room for an account that took 1930 on evidence of
 * its own, nothing places the primary where it went, and the flag goes to the
 * account now on 1930: a change nobody asked for does not send those bookings
 * to a ledger account nobody chose. A primary that moved on evidence of its
 * own went where the books keep it and keeps the flag, as on any move. The
 * flag is handed over only while it is still on `primaryId`, so a primary a
 * person chooses meanwhile stays.
 */
async function keepPrimaryOnMainLedger(supabase: SupabaseClient, companyId: string, primaryId: string): Promise<void> {
  try {
    // Read again on every attempt, so that a wait for a busy lock does not
    // widen the window for a person's own choice.
    const { error } = await retryWhileCashAccountBusy(
      async (): Promise<{ error: unknown }> => {
        const { data, error: readError } = await supabase
          .from('cash_accounts')
          .select('id, ledger_account, enabled, currency, is_primary')
          .eq('company_id', companyId)
        if (readError) return { error: readError }
        const rows = (data ?? []) as Array<Pick<CashAccount, 'id' | 'ledger_account' | 'enabled' | 'currency' | 'is_primary'>>
        const primary = rows.find((row) => row.is_primary)
        const onMain = rows.find((row) => row.ledger_account === DEFAULT_SETTLEMENT_ACCOUNT)
        if (primary?.id !== primaryId) return { error: null }
        if (!onMain || onMain.is_primary || primaryIneligibleReason(onMain) !== null) return { error: null }
        const { error: rpcError } = await supabase.rpc('set_cash_account_primary', {
          p_company_id: companyId,
          p_cash_account_id: onMain.id,
        })
        return { error: rpcError }
      },
      (outcome) => isCashAccountBusy(outcome.error),
    )
    if (error) throw dbError(error, 'Primary cash account')
  } catch (error) {
    log.error('primary account not kept on 1930 after a move from the books', {
      companyId,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Move the company's bank accounts (one connection's, when `connectionId` is
 * given) onto the ledger accounts the books keep them on, where that is sure.
 * Returns the moves made, also those made before something failed: the sweep
 * has to cover the moved accounts' history. With `dryRun` it returns the
 * moves that would be made first.
 */
export async function moveBankAccountsToBooksLedgers(
  supabase: SupabaseClient,
  input: { companyId: string; userId: string; connectionId?: string; dryRun?: boolean },
): Promise<BooksLedgerMoves> {
  const { companyId, userId, connectionId } = input
  const moves: BooksLedgerMove[] = []
  // The ledger accounts given out in this run, and the accounts that only
  // made room.
  const given = new Set<string>()
  const madeRoom = new Set<string>()
  let primaryOnMain: string | null = null
  let stopped = false
  try {
    if (!(await hasAccountWithNothingLinked(supabase, companyId, connectionId))) return { moves, stopped }
    // A move can free the ledger account the next one needs (the busy account
    // wants 1930, held by a savings account whose rows the books keep on
    // 1940), so the suggestions are read again after one. A ledger account
    // given out in this run stays with the account that got it, so this ends.
    let movesBefore: number
    do {
      movesBefore = moves.length
      const { suggestions } = await loadLedgerSuggestions(supabase, companyId, connectionId ? { connectionId } : {})
      const sure = suggestions.filter(
        (suggestion) =>
          isSureWithoutReview(suggestion) &&
          !suggestion.accounts.some((account) => given.has(account.from_ledger) || given.has(account.to_ledger)),
      )
      if (input.dryRun) {
        return {
          moves: sure.flatMap((suggestion) =>
            suggestion.accounts.map((account) => ({
              cashAccountId: account.cash_account_id,
              from: account.from_ledger,
              to: account.to_ledger,
            })),
          ),
          stopped,
        }
      }

      for (const suggestion of sure) {
        const selection = suggestion.selection
        if (!selection) continue
        if (moves.length === 0) primaryOnMain = await primaryOnMainLedger(supabase, companyId)
        const outcome = await changeBankAccountLedgers(
          { supabase, companyId, userId, log },
          { connectionId: selection.connection_id, accounts: selection.account_mappings },
        )
        if (!outcome.ok) {
          // Refused by name (a ledger account held elsewhere, the connection
          // changed meanwhile): nothing changed, and the suggestion stays.
          log.warn('ledger move from the books refused; the suggestion stays for a person', {
            companyId,
            connectionId: selection.connection_id,
            code: outcome.code,
          })
          continue
        }
        if (outcome.dryRun) continue
        for (const account of suggestion.accounts) {
          given.add(account.to_ledger)
          if (account.basis === null) madeRoom.add(account.cash_account_id)
        }
        for (const move of outcome.data.moves) {
          moves.push({ cashAccountId: move.cash_account_id, from: move.from_ledger, to: move.to_ledger })
        }
      }
    } while (moves.length > movesBefore)
  } catch (error) {
    stopped = true
    log.warn('ledger move from the books stopped; an account not moved yet stays where it was', {
      companyId,
      connectionId,
      message: error instanceof Error ? error.message : String(error),
    })
  }
  if (moves.length > 0) {
    log.info('bank accounts moved to the ledger accounts the books keep them on', { companyId, connectionId, moves })
    // The account that made room for it took 1930 on its own rows.
    if (primaryOnMain && madeRoom.has(primaryOnMain)) await keepPrimaryOnMainLedger(supabase, companyId, primaryOnMain)
  }
  return { moves, stopped }
}

/**
 * The ledger accounts a sweep over `ledgerAccounts` covers after `moves`:
 * each moved one replaced by where it went, and every ledger account an
 * account moved onto, so a moved account is swept even when the sync did not
 * fetch it (the other half of a swap).
 */
export function ledgerAccountsAfterMoves(ledgerAccounts: readonly string[], moves: readonly BooksLedgerMove[]): string[] {
  const movedTo = new Map(moves.filter((m) => m.from !== null).map((m) => [m.from as string, m.to] as const))
  return Array.from(new Set([...ledgerAccounts.map((ledger) => movedTo.get(ledger) ?? ledger), ...moves.map((m) => m.to)]))
}
