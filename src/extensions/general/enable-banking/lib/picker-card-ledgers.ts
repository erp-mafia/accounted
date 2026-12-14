import { isMirrorCardAccount } from '@/lib/bank-sync/mirror-card-account'
import { cardLedgerOfListedAccount, type CardRowCandidate } from '@/lib/cash-accounts/card-ledger'
import type { StoredAccount } from '../types'

/**
 * The account picker's ledger picks, with every account that already is a
 * company card on the card's liability account: the accounts save holds such
 * an account to that card (cardLedgerOfListedAccount), so its ledger is no
 * choice here, over a stored ledger, the currency default or a pick alike.
 * Every other account keeps its pick. The same object when nothing changes,
 * so setting it again renders nothing.
 */
export function withCardLedgers(
  picks: Record<string, string>,
  accounts: readonly StoredAccount[],
  connectionId: string,
  cashRows: readonly CardRowCandidate[],
): Record<string, string> {
  let next = picks
  for (const account of accounts) {
    if (isMirrorCardAccount(account)) continue
    const card = cardLedgerOfListedAccount(account, connectionId, cashRows)
    if (!card || next[account.uid] === card) continue
    // Copied before the first change: the picks given are never written.
    if (next === picks) next = { ...picks }
    next[account.uid] = card
  }
  return next
}
