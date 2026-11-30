/**
 * The owner loan register against the ledger: per BAS account, what the
 * active loans on it say is owed on a day, and the account's balance in the
 * books on that day. A difference is a warning (a repayment not entered
 * in the register, a loan booked but not registered, another debt on the
 * same account); nothing is corrected automatically. Read-only and pure:
 * the balances are read by the caller.
 *
 * Accounts the caller scanned without a registered loan (LEDGER_SCAN_ACCOUNTS)
 * reconcile too when they hold a balance, and two balances are flagged: a
 * liability account in debit (a närstående owes the company: 2893 in debit),
 * and a receivable larger than the loans registered on it (money lent to an
 * owner or närstående that the register does not hold, for the låneförbud
 * check of ABL 21 kap. to see).
 */
import { roundOre } from '@/lib/money'
import { loanActiveOn, type OwnerLoanRow } from './loans'

export interface LoanAccountReconciliation {
  account: string
  /** Outstanding per the register on the day (sum of the active loans on the account). */
  register_amount: number
  /** The account's balance in the ledger on the day, as a positive amount owed; null when it could not be read. */
  ledger_amount: number | null
  /** ledger_amount - register_amount; null when the ledger could not be read. */
  difference: number | null
  matches: boolean | null
  owner_loan_ids: string[]
  /**
   * owed_by_related: a liability account in debit, the närstående owes the
   * company; unregistered: more is owed to the company on the account than
   * the register holds. Null otherwise.
   */
  flag: 'owed_by_related' | 'unregistered' | null
}

/**
 * `ledgerDebitBalance` is debit minus credit per account (the ledger's
 * sign): an asset (the company lends) is owed when it is positive, a
 * liability (the company borrows) when it is negative.
 */
export function reconcileLoanAccounts(
  loans: readonly Pick<OwnerLoanRow, 'id' | 'kind' | 'account' | 'outstanding' | 'status' | 'start_date' | 'repaid_on'>[],
  ledgerDebitBalance: ReadonlyMap<string, number | null>,
  day: string,
): LoanAccountReconciliation[] {
  const byAccount = new Map<string, { amount: number; ids: string[] }>()
  for (const loan of loans) {
    if (loan.kind !== 'loan' || !loan.account || !loanActiveOn(loan, day)) continue
    const entry = byAccount.get(loan.account) ?? { amount: 0, ids: [] }
    entry.amount = roundOre(entry.amount + loan.outstanding)
    entry.ids.push(loan.id)
    byAccount.set(loan.account, entry)
  }
  // An account the register used before (a repaid loan) still reconciles: a balance left on it is worth a look.
  for (const loan of loans) {
    if (loan.kind === 'loan' && loan.account && loan.status !== 'cancelled' && !byAccount.has(loan.account) && loan.start_date <= day) {
      byAccount.set(loan.account, { amount: 0, ids: [] })
    }
  }
  // A scanned account with a balance and no registered loan: money with an owner the register does not hold.
  for (const [account, raw] of ledgerDebitBalance) {
    if (!byAccount.has(account) && raw !== null && Math.abs(raw) >= 0.005) byAccount.set(account, { amount: 0, ids: [] })
  }
  return [...byAccount.entries()]
    .map(([account, entry]): LoanAccountReconciliation => {
      const raw = ledgerDebitBalance.get(account)
      const asset = account.startsWith('1')
      const ledger = raw === null || raw === undefined ? null : roundOre(asset ? raw : -raw)
      const difference = ledger === null ? null : roundOre(ledger - entry.amount)
      const flag = ledger === null ? null : !asset && ledger <= -0.005 ? 'owed_by_related' : asset && difference !== null && difference >= 0.005 ? 'unregistered' : null
      return {
        account,
        register_amount: entry.amount,
        ledger_amount: ledger,
        difference,
        matches: difference === null ? null : Math.abs(difference) < 0.005,
        owner_loan_ids: entry.ids,
        flag,
      }
    })
    .sort((a, b) => a.account.localeCompare(b.account))
}
