import type { SupabaseClient } from '@supabase/supabase-js'
import { isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { roundOre } from '@/lib/money'
import type { CompletedDisposition } from '../types'

/**
 * The live verifikat the bokslut step booked the year's tax with, when it
 * holds the whole of `bookedTax` (getBookedBolagsskatt): the step can then
 * storno it and propose the tax again. Null when any of the tax was booked
 * another way, by hand or by a rättelse, which the person who booked it
 * corrects.
 *
 * Read as uq_year_end_corporate_tax_per_period (20260813124509) knows the
 * verifikat, so there is at most one. The kontantmetod cut-off names the year
 * as its source too; the description tells them apart.
 */
export async function bokslutTaxVoucher(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  bookedTax: number,
): Promise<NonNullable<CompletedDisposition['reversibleVoucher']> | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'year_end')
    .eq('source_id', fiscalPeriodId)
    .eq('status', 'posted')
    .like('description', 'Bokslutsdisposition: Bolagsskatt %')
    .maybeSingle()
  if (error) throw new Error(`Failed to load the bokslut's tax voucher: ${error.message}`, { cause: error })
  if (!data) return null

  const onTaxAccounts = (data.lines ?? [])
    .filter((line) => isYearTaxAccount(line.account_number))
    .reduce((sum, line) => sum + Number(line.debit_amount) - Number(line.credit_amount), 0)
  if (roundOre(onTaxAccounts) !== bookedTax) return null
  return { id: data.id, voucher: formatVoucher(data), date: data.entry_date }
}
