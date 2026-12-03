import { todayIsoStockholm } from '@/lib/dates/iso'

/**
 * Whether an imported verifikat is dated after the day it was imported, as
 * the Swedish calendar has it. A file exported at the switch can carry
 * vouchers the old system dated ahead (preliminary depreciation for the rest
 * of the year, a planned tax payment, an accrual): such a date says nothing
 * about how far the old books reach, because they cannot hold money that had
 * not moved when the file was imported. The migrated ledger's end
 * (fetchMigrationCoverageEnd) and the bank feed's books start pass these over
 * (scripts/checks/one-definition/imported-voucher-dated-ahead.mjs).
 *
 * Judged per voucher on its own created_at (the moment the import wrote it),
 * so a later import of another year does not move an earlier import's
 * boundary. Without a created_at the voucher counts: the earlier reading.
 */
export function importedVoucherDatedAhead(entry: { entry_date: string; created_at?: string | null }): boolean {
  if (!entry.created_at) return false
  return entry.entry_date > todayIsoStockholm(new Date(entry.created_at))
}

/** Imported verifikat a reader scans, newest first, for one not dated ahead of its import. */
export const IMPORTED_VOUCHER_SCAN = 50
