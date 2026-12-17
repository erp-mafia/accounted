import { isAretsResultatAccount, isResultatkonto } from '@/lib/bookkeeping/bas-data/result-accounts'
import { equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

/** How much of a year's result its books have moved into equity. */
export interface ResultInEquity {
  /** The result still on the result accounts in the closed books, credit-positive (a profit > 0). */
  unclosedResult: number
  /** Whether a transfer into equity was found, so that only `unclosedResult` is still to be added to equity. */
  resultTransferred: boolean
}

const netCredit = (rows: readonly TrialBalanceRow[], counts: (account: string) => boolean): number =>
  sumOre(
    rows
      .filter((row) => counts(row.account_number))
      .map((row) => (Number(row.closing_credit) || 0) - (Number(row.closing_debit) || 0)),
  )

/**
 * What the year's books have moved into equity, for a form that reports the
 * closed balance sheet beside the pre-closing income statement (INK2R, INK3R)
 * and must count årets resultat once.
 *
 * A verifikat result_closing_entry_ids knows as a result transfer is left out
 * of the pre-closing view, so the two views differ by it. One that also books
 * something else is not: 8910 and 8999 against 2510 and 2099, the year's tax
 * and the transfer in one, stays in both views, since leaving it out would
 * take the tax off the income statement. It is read as a transfer only when it
 * moved the whole result and nothing else: the result accounts are at zero,
 * and the closing account holds to the öre what 899x moved. Any other 899x
 * balance (the result before tax, the wrong side, a part, another account than
 * the closing account) is not, so the caller's balance check still sees it.
 */
export function resultInEquity(
  closedRows: readonly TrialBalanceRow[],
  preClosingRows: readonly TrialBalanceRow[],
  closingAccount: string,
): ResultInEquity {
  const unclosedResult = netCredit(closedRows, isResultatkonto)
  const leftOutOfPreClosing = roundOre(netCredit(preClosingRows, isResultatkonto) - unclosedResult)
  const throughAretsResultat = -netCredit(preClosingRows, isAretsResultatAccount)
  const onClosingAccount = netCredit(closedRows, (account) => account === closingAccount)
  const wholeResultThroughAretsResultat =
    !isZeroOre(throughAretsResultat) && isZeroOre(unclosedResult) && equalOre(onClosingAccount, throughAretsResultat)
  return {
    unclosedResult,
    resultTransferred: !isZeroOre(leftOutOfPreClosing) || wholeResultThroughAretsResultat,
  }
}
