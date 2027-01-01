import { sumOre } from '@/lib/money'
import { orderDebitAmount } from './debit-match'

/**
 * The most a bank takes with a BankID, by the eight characters of its BIC that
 * name the bank (an account can carry eleven). It stops the BankID of a larger
 * signing without saying why, and signs it on its own page instead, where the
 * person can use the bank's security device. SEB: 3 million kronor (Open
 * Payments' support, 2026-12-27).
 */
const BANKID_LIMITS: Readonly<Record<string, { amount: number; currency: string }>> = { ESSESESS: { amount: 3_000_000, currency: 'SEK' } }

/**
 * The limit the payments of one signing pass together, or null when they pass
 * none. Whether the bank counts each payment or all of them is not known, so
 * all are counted: its own page takes them either way. Not a payment in
 * another currency than the limit's, nor one abroad before its quote says what
 * leaves the account (orderDebitAmount).
 */
export function passedBankIdLimit(orders: ReadonlyArray<Parameters<typeof orderDebitAmount>[0]>): number | null {
  const limit = BANKID_LIMITS[orders[0]?.debtor_snapshot?.bic?.slice(0, 8) ?? '']
  if (!limit) return null
  const debits = orders.map(orderDebitAmount).filter((debit) => debit.currency === limit.currency)
  return sumOre(debits.map((debit) => debit.amount)) > limit.amount ? limit.amount : null
}
