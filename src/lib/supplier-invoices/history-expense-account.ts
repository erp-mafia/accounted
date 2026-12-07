/**
 * The cost account a supplier invoice takes from the company's own booking
 * history for the supplier, when the supplier card has no default account.
 *
 * The history is the counterparty rule the booking flows match
 * (findCounterpartyTemplate, by the supplier's name), trusted at a confidence
 * of at least HISTORY_ACCOUNT_MIN_CONFIDENCE, and only when it is
 * expense-shaped: a result account (class 4-8) on the debit, settled on a
 * bank account (19xx) or a company card's liability account on the credit. A
 * private or balance-sheet rule (2013, 1630) never fills a supplier invoice
 * line.
 *
 * One rule for the supplier invoice form's prefill and the inbox's ready
 * proposal (lib/operations/inbox-supplier-invoice-proposal.ts), so the
 * proposal never takes an account the form would not have filled in.
 *
 * Pure: the form imports it.
 */
import { isBasCostAccount } from '@/lib/bookkeeping/result-account-ranges'
import { CASH_OR_CARD_LEDGER_PATTERN } from '@/lib/cash-accounts/card-ledger'

/** The least confidence a counterparty rule's match needs before its account fills a line. */
export const HISTORY_ACCOUNT_MIN_CONFIDENCE = 0.5

/** A counterparty rule's match, as findCounterpartyTemplate and its route answer it. */
export interface CounterpartyAccountMatch {
  confidence?: number | null
  template?: { debit_account?: string | null; credit_account?: string | null } | null
}

/** The rule's cost account, or null when the match is too weak or not expense-shaped. */
export function historyExpenseAccount(match: CounterpartyAccountMatch | null | undefined): string | null {
  if (!match || (match.confidence ?? 0) < HISTORY_ACCOUNT_MIN_CONFIDENCE) return null
  const debit = match.template?.debit_account
  const credit = match.template?.credit_account
  if (!debit || !isBasCostAccount(debit)) return null
  if (!credit || !CASH_OR_CARD_LEDGER_PATTERN.test(credit)) return null
  return debit
}
