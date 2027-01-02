import type { SupabaseClient } from '@supabase/supabase-js'
import { mappingsToMap } from './account-mapper'
import { findExistingOpeningBalance } from './opening-balance/existing'
import { checkSIEImportAdmission } from './sie-admission'
import { PREVIEW_IMPORT_ID, secondOpeningBalanceRefusal, type SIEAppendRefusal } from './sie-append'
import { prepareSIEVouchers } from './sie-import'
import type { SIEPreparedEntry } from './sie-job-contract'
import { voucherDate, type CheckedSIEJob } from './sie-jobs'
import { getEffectiveOpeningBalances } from './sie-parser'

/**
 * The voucher that is the file's opening balance, as prepareSIEVouchers decides
 * it, or null when #IB has the amounts. A file whose #IB rows are all zero has
 * it in the voucher too, though the import books that one as any other.
 */
function openingVoucherOf({ parsed, mappings, options }: Pick<CheckedSIEJob, 'parsed' | 'mappings' | 'options'>): SIEPreparedEntry | null {
  if (!options.importTransactions || getEffectiveOpeningBalances(parsed).balances.some((balance) => balance.amount !== 0)) return null
  const targets = mappingsToMap(mappings)
  for (const [startOrdinal, voucher] of parsed.vouchers.entries()) {
    if (voucherDate(voucher) !== parsed.stats.fiscalYearStart) continue
    const [entry] = prepareSIEVouchers({ ...parsed, vouchers: [voucher] }, targets, 'B', PREVIEW_IMPORT_ID,
      { startOrdinal, hasCurrentYearIb: false, accountIds: new Map() }).preparedEntries
    if (entry?.sourceType === 'opening_balance') return entry
  }
  return null
}

/**
 * The refusal of an import that would book a second opening balance in its
 * year, or null. importOpeningBalances decides only the file's #IB, and that
 * is what the database asks about when the job starts
 * (sie_import_admission_refusal): an opening balance that is a verifikat was
 * booked whatever the year had, and the import stopped after everything was
 * posted, or finished with every balance counted twice when the year did not
 * point at the one it had. An append is refused by its plan (planSIEAppend).
 *
 * What the year already holds is said first: a file sent again, or a year
 * that is already imported, has its own answer from the job's start.
 */
export async function sieSecondOpeningBalanceRefusal(
  supabase: SupabaseClient, companyId: string, checked: Pick<CheckedSIEJob, 'parsed' | 'mappings' | 'options' | 'appendPlan'>,
): Promise<SIEAppendRefusal | null> {
  const voucher = checked.appendPlan ? null : openingVoucherOf(checked)
  if (!voucher) return null
  const { parsed, options } = checked
  const { fiscalYear, refusal } = await checkSIEImportAdmission(supabase, companyId,
    { start: parsed.stats.fiscalYearStart!, end: parsed.stats.fiscalYearEnd! },
    { importOpeningBalances: false, createFiscalPeriod: options.createFiscalPeriod,
      supersedesImportId: options.onExistingPeriod === 'replace' ? options.supersedesImportId : undefined })
  if (refusal || fiscalYear.verdict !== 'match') return null
  const existing = await findExistingOpeningBalance(supabase, companyId, fiscalYear.periodId)
  // A year only marked as having one takes the file's. One an import booked is the replaced import's, undone with it.
  if (!existing?.journal_entry_id || existing.import_batch_id) return null
  return secondOpeningBalanceRefusal(voucher, existing)
}
