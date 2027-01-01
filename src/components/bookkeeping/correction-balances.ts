import type { AccountRow } from '@/components/bookkeeping/correction-preview-rows'
import { isBalanceSheetAccount } from '@/lib/bookkeeping/result-account-ranges'
import { accountClass } from '@/lib/invariants/account-number'
import { roundOre } from '@/lib/money'

export interface CorrectionBalance {
  account_number: string
  before: number
  after: number
}

/** The year the balances are read for, and where the storno lands. */
export interface CorrectionScope {
  periodStart: string
  originalDate: string
  /** The original's date takes no write: the storno is booked with the rättelse. */
  originalLocked: boolean
}

/**
 * Each account's closing balance today and once the storno and the rättelse are
 * booked, on its normal side. `balances` is debit minus credit, as the
 * account-balances endpoint answers. A result account starts over each year, so
 * a storno dated in an earlier year does not move it. An account whose balance
 * could not be read is left out: no figure, never 0.
 */
export function correctionBalances(
  rows: readonly AccountRow[],
  balances: ReadonlyMap<string, number>,
  { periodStart, originalDate, originalLocked }: CorrectionScope,
): CorrectionBalance[] {
  return rows.flatMap((row) => {
    const net = balances.get(row.account_number)
    if (net == null) return []
    const stornoCounts =
      originalLocked || originalDate >= periodStart || isBalanceSheetAccount(row.account_number)
    const change = row.correction + (stornoCounts ? row.storno : 0)
    const side = accountClass(row.account_number) === 2 ? -1 : 1
    return [{
      account_number: row.account_number,
      before: roundOre(net * side) || 0,
      after: roundOre((net + change) * side) || 0,
    }]
  })
}
