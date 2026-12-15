import { isCashLedger, transferCounterAccount } from '@/lib/bookkeeping/bank-leg'
import {
  isBasisOffsetAccount,
  isReverseChargeBasisAccount,
  isReverseChargeVatAccount,
} from '@/lib/bookkeeping/vat-entries'
import { ORE_ROUNDING_ACCOUNT } from '@/lib/money'

/**
 * The business account a booking is graded on: the one account posted lines
 * book the row on, or null when they book it on several or on none.
 *
 * It is the one account that is neither a cash ledger (19xx), VAT (26xx) nor
 * the row's own settlement ledger (a company card's 2890, settlementLedgers).
 * Two kinds of line beside it say nothing about which account was chosen:
 *
 *   - the basis pair of a reverse charge (a 45xx basis account against its
 *     4598 offset, with the fiktiv moms on the lines), which only feeds ruta
 *     20-24. A purchase booked straight on a basis account has no offset, and
 *     is booked on that account;
 *   - an öre rounding line (3740) beside exactly one other account. Alone,
 *     3740 is the booking.
 *
 * A move between two of the company's own cash ledgers is booked on the one
 * that is not the row's: told only when settlementLedgers names the row's.
 *
 * In a file of its own, so the bank side can read posted lines by the rules
 * here without importing the log.
 */
export function businessAccountOfLines(
  lines: ReadonlyArray<{ account: string; debit: number; credit: number }>,
  settlementLedgers: readonly string[] = [],
): string | null {
  const accounts = businessAccountsOfLines(lines, settlementLedgers)
  if (accounts.length === 0) return otherCashLedger(lines, settlementLedgers)
  const withoutPair = carriesBasisPair(lines)
    ? accounts.filter((a) => !isReverseChargeBasisAccount(a) && !isBasisOffsetAccount(a))
    : accounts
  if (withoutPair.length === 1) return withoutPair[0]
  const withoutRounding = withoutPair.filter((a) => a !== ORE_ROUNDING_ACCOUNT)
  return withoutRounding.length === 1 ? withoutRounding[0] : null
}

/**
 * Every account posted lines book besides a cash ledger, VAT and the row's
 * own settlement ledger, each once, sorted: a basis pair and an öre line
 * included. A reader that repeats or lists an earlier booking needs them all
 * (lib/transactions/booking-precedent.ts, lib/rules/dry-run.ts).
 */
export function businessAccountsOfLines(
  lines: ReadonlyArray<{ account: string }>,
  settlementLedgers: readonly string[] = [],
): string[] {
  const accounts = new Set(
    lines
      .map((l) => l.account)
      .filter((a) => !a.startsWith('19') && !isMomsAccount(a) && !settlementLedgers.includes(a)),
  )
  return [...accounts].sort()
}

/** Whether the lines carry a moms line at all, by the account rule above. */
export function carriesMomsLine(lines: ReadonlyArray<{ account: string }>): boolean {
  return lines.some((l) => isMomsAccount(l.account))
}

/** A moms account as businessAccountsOfLines leaves it out: the 26xx group. */
function isMomsAccount(account: string): boolean {
  return account.startsWith('26')
}

/** Both legs of a reverse-charge basis pair, with the fiktiv moms they are the basis of. */
export function carriesBasisPair(lines: ReadonlyArray<{ account: string }>): boolean {
  return (
    lines.some((l) => isReverseChargeVatAccount(l.account)) &&
    lines.some((l) => isReverseChargeBasisAccount(l.account)) &&
    lines.some((l) => isBasisOffsetAccount(l.account))
  )
}

/** The other ledger of lines that only move money between two cash ledgers, one of them the row's own. */
function otherCashLedger(
  lines: ReadonlyArray<{ account: string }>,
  settlementLedgers: readonly string[],
): string | null {
  const accounts = [...new Set(lines.map((l) => l.account))]
  if (accounts.length !== 2 || !accounts.every(isCashLedger)) return null
  const own = accounts.filter((a) => settlementLedgers.includes(a))
  if (own.length !== 1) return null
  return transferCounterAccount({ debit_account: accounts[0], credit_account: accounts[1] }, own[0])
}
