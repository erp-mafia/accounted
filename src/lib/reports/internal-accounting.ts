import { isBasInternalAccount } from '@/lib/bookkeeping/result-account-ranges'
import { roundOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

/**
 * BAS class 9, internredovisning, below the result of the resultaträkning and
 * the resultatrapport.
 *
 * Neither lists it: their result is classes 3-8, which tax, the declarations
 * and the key figures read too. Booked against one another the class 9
 * accounts net to zero and nothing is missing. What they hold against classes
 * 1-8 (a year imported as its source system booked it, or a year not finished
 * yet) is part of the result the balance side reads (computedResult), so the
 * two reports print it on a line of its own, and then the result with it,
 * which is the balance side's figure. Pure, safe in the browser.
 */
export const INTERNAL_ACCOUNTING_LABEL = 'Internredovisning (klass 9)'
export const RESULT_WITH_INTERNAL_ACCOUNTING_LABEL = 'Resultat inklusive klass 9'

/** What class 9 adds to the result, `amountOf` being the report's own reading of a row (credit-positive). */
export function internalAccountingNet(
  rows: readonly TrialBalanceRow[],
  amountOf: (row: TrialBalanceRow) => number,
): number {
  return roundOre(rows.reduce((sum, row) => (isBasInternalAccount(row.account_number) ? sum + amountOf(row) : sum), 0))
}
