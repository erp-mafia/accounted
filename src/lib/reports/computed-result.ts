import { roundOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

/**
 * Årets resultat as the balance side reads it before bokslut: the closing
 * balance of every trial balance row OUTSIDE the balance-sheet classes (1-2),
 * credit-positive, not just class 3-8. Invariant: the result = everything
 * outside the balance-sheet classes, so a resultatavslut that was posted to
 * 2099 but whose counter-line landed on a class 0/9 or class-less account
 * self-cancels here instead of double-counting the result (2099 already
 * carries it among the class 2 rows). The negated range is deliberate: it
 * keeps null/undefined account_class rows in the result. Balansräkning and
 * Balansrapport both read it here, so the two cannot show different results.
 */
export function computedResult(rows: readonly TrialBalanceRow[]): number {
  return roundOre(
    rows
      .filter((r) => !(r.account_class >= 1 && r.account_class <= 2))
      .reduce((sum, r) => sum + (r.closing_credit - r.closing_debit), 0),
  )
}
