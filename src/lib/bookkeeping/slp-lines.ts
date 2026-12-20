// Särskild löneskatt på pensionskostnader (SLP), SLF 1991:687.
//
// Leaf module (only lib/money + types) so the booking engine, the API routes,
// the client-side supplier-invoice form/preview, and the bokslut calculator
// can all share the rate and the line pair without dragging server-only
// dependencies into client bundles.

import { multiplyOre } from '@/lib/money'
import type { CreateJournalEntryLineInput } from '@/types'

/** Särskild löneskatt på pensionskostnader. 24.26 % per SLF 1991:687. */
export const SLP_RATE = 0.2426

/** The pair's accounts: 7533 Särskild löneskatt för pensionskostnader, 2514 Beräknad särskild löneskatt. */
export const SLP_DEBIT_ACCOUNT = '7533'
export const SLP_CREDIT_ACCOUNT = '2514'

/**
 * BAS 7410-7419 (pensionsförsäkringspremier m.m.): the accounts whose costs
 * carry SLP when flagged on a supplier invoice line, the year-end SLP base
 * the bokslut calculator reads
 * (lib/bokslut/tax-provision/sarskild-loneskatt-calculator.ts), and the
 * premiums the K3 principle for pensions reads.
 */
export const SLP_PENSION_ACCOUNTS: readonly string[] = Array.from({ length: 10 }, (_, digit) => `741${digit}`)

/** Whether an account is one of SLP_PENSION_ACCOUNTS. */
export function isSlpPensionAccount(accountNumber: string): boolean {
  return SLP_PENSION_ACCOUNTS.includes(accountNumber)
}

/**
 * Build the self-balancing SLP pair for a pension-premium base (SEK):
 *
 *   Debit  7533 Särskild löneskatt för pensionskostnader     [base x 24.26 %]
 *   Credit 2514 Beräknad särskild löneskatt pensionskostnader [same amount]
 *
 * The pair nets to zero, so injecting it into a supplier-invoice verifikat
 * never moves the payable (2440): the same mechanism reverse-charge fiktiv
 * moms uses to book beyond the payable. Returns [] for a non-positive base
 * or when rounding produces a zero amount.
 */
export function generateSlpLines(baseSek: number): CreateJournalEntryLineInput[] {
  if (baseSek <= 0) return []
  const amount = multiplyOre(baseSek, SLP_RATE)
  if (amount <= 0) return []
  const desc = 'Särskild löneskatt på pensionskostnader (24,26 %)'
  return [
    {
      account_number: SLP_DEBIT_ACCOUNT,
      debit_amount: amount,
      credit_amount: 0,
      line_description: desc,
    },
    {
      account_number: SLP_CREDIT_ACCOUNT,
      debit_amount: 0,
      credit_amount: amount,
      line_description: desc,
    },
  ]
}
