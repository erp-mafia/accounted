import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { isBalanceSheetAccount } from '@/lib/invoices/posting-account'
import { PINNED_JURISDICTION, resolveAccountRole } from './account-roles'
import { isCashLedger } from './bank-leg'

/**
 * The receivables and payables ledgers: the account groups of the
 * company's kundfordringar and leverantörsskulder roles (151x and 244x in
 * BAS). An invoice's clearing, never a counterpart's habit.
 */
const CLEARING_GROUPS = [
  resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable'),
  resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable'),
].map((account) => account.slice(0, 3))

/** An account in the receivables or the payables group. */
export function isClearingAccount(account: string): boolean {
  return clearingLedger(account) !== null
}

/**
 * Which ledger an account clears: the receivables group (an invoice we
 * issue), the payables group (one we receive), or neither. A customer
 * invoice's own verifikat clears the one, a supplier invoice's the other.
 */
export function clearingLedger(account: string): 'receivables' | 'payables' | null {
  if (account.length !== 4) return null
  const [receivables, payables] = CLEARING_GROUPS
  return account.startsWith(receivables) ? 'receivables' : account.startsWith(payables) ? 'payables' : null
}

/**
 * Whether a verifikat clears a receivable or a payable at all: one line on
 * such an account is enough. Its other side is an invoice's, so it says how
 * a debt was settled, not how the counterparty is booked. Replayed for the
 * next bank row it would be a clearing with no invoice behind it.
 *
 * One answer for everything that reads a counterparty's habit off a posted
 * verifikat: the bank-link learner teaches nothing from one
 * (lib/transactions/link-learning.ts, 'clearing_account'), and no earlier
 * booking of this kind is a precedent (lib/transactions/booking-precedent.ts).
 */
export function clearsAnInvoice(accounts: readonly string[]): boolean {
  return accounts.some(isClearingAccount)
}

/**
 * The ledger a learned pair books its counterparty's invoices on, when the
 * pair is an invoice's own verifikat: 2440 of D 5410 / K 2440, 1510 of
 * D 1510 / K 3001. An imported history registered under faktureringsmetoden
 * teaches such pairs, and they say nothing of the payment: the cost or the
 * revenue, and its moms, are in the invoice's verifikat, so the bank row
 * clears this ledger. Null for any other pair: no clearing leg, two of them (a
 * set-off), one against a bank or card ledger (the payment itself), or one
 * settled on another balance account (a payment provider's D 1686 / K 1510,
 * the owner's D 2440 / K 2893).
 */
export function invoicePairLedger(pair: { debit_account: string; credit_account: string }): string | null {
  const [ledger, ...rest] = [pair.debit_account, pair.credit_account].filter(isClearingAccount)
  if (!ledger || rest.length > 0) return null
  const debited = ledger === pair.debit_account
  const other = debited ? pair.credit_account : pair.debit_account
  if (isCashLedger(other) || isCardLedgerAccount(other)) return null
  const settled = debited === (clearingLedger(ledger) === 'payables')
  return settled && isBalanceSheetAccount(other) ? null : ledger
}
