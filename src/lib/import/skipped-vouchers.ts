import type { ImportResultDetails } from './types'

/**
 * Whether the import booked an omföringsverifikation for the vouchers it
 * skipped. Only then may a result say balances were adjusted: an empty
 * voucher has no lines to adjust for, and a file without #UB/#RES, or one
 * whose skipped vouchers left no difference, gets no adjustment
 * (buildSIEMigrationAdjustmentEntry in sie-import.ts). The job result
 * records which it was.
 */
export function skippedVouchersAdjusted(details: ImportResultDetails | undefined): boolean {
  return details?.migrationAdjustment?.created === true
}

/**
 * The migration workspace's one sentence per fiscal year about the vouchers
 * the import could not carry over, or null when none were skipped.
 */
export function skippedVouchersSentence(details: ImportResultDetails | undefined): string | null {
  const skipped = details?.skippedVouchers
  if (!skipped || skipped.total <= 0) return null
  const parts: string[] = []
  if (skipped.empty > 0) parts.push(`${skipped.empty} tomma`)
  if (skipped.unbalanced > 0) parts.push(`${skipped.unbalanced} obalanserade`)
  if (skipped.singleLine > 0) parts.push(`${skipped.singleLine} enradiga`)
  if (skipped.unmapped > 0) {
    // Name the accounts (issue #2212): a count alone sends the user to diff
    // the general ledger against the source system by hand.
    const perAccount = (skipped.unmappedAccounts ?? [])
      .map((a) => `konto ${a.account}: ${a.vouchers}`)
      .join(', ')
    parts.push(`${skipped.unmapped} med ej kopplade konton${perAccount ? ` (${perAccount})` : ''}`)
  }
  const lead = `${skipped.total} verifikationer hoppades över (${parts.join(', ')})`
  return skippedVouchersAdjusted(details)
    ? `${lead}: saldon har justerats automatiskt via omföringsverifikation.`
    : `${lead}.`
}
