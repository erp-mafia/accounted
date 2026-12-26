import type { SupabaseClient } from '@supabase/supabase-js'
import { isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { roundOre } from '@/lib/money'
import type { CompletedDisposition } from '../types'

type StepVoucher = NonNullable<CompletedDisposition['reversibleVoucher']>

const VOUCHER_FIELDS =
  'id, voucher_series, voucher_number, entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)'

/** The verifikat, when its lines on the disposition's cost accounts are the whole booked amount. */
function whenItHolds(
  entry: {
    id: string
    voucher_series: string
    voucher_number: number
    entry_date: string
    lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> | null
  },
  isCostAccount: (accountNumber: string) => boolean,
  booked: number,
): StepVoucher | null {
  const held = (entry.lines ?? [])
    .filter((line) => isCostAccount(line.account_number))
    .reduce((sum, line) => sum + Number(line.debit_amount) - Number(line.credit_amount), 0)
  if (roundOre(held) !== booked) return null
  return { id: entry.id, voucher: formatVoucher(entry), date: entry.entry_date }
}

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
): Promise<StepVoucher | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select(VOUCHER_FIELDS)
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'year_end')
    .eq('source_id', fiscalPeriodId)
    .eq('status', 'posted')
    .like('description', 'Bokslutsdisposition: Bolagsskatt %')
    .maybeSingle()
  if (error) throw new Error(`Failed to load the bokslut's tax voucher: ${error.message}`, { cause: error })
  return data ? whenItHolds(data, isYearTaxAccount, bookedTax) : null
}

/**
 * The same for the year's avsättning to periodiseringsfond (8811). The step
 * books it with a source of its own (dispositionSourceId in the dispositions
 * route), so its text finds it. Null too when two verifikat hold a part each.
 */
export async function bokslutAvsattningVoucher(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  booked: number,
): Promise<StepVoucher | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select(VOUCHER_FIELDS)
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'year_end')
    .eq('status', 'posted')
    .like('description', 'Bokslutsdisposition: Avsättning till periodiseringsfond %')
    .limit(2)
  if (error) throw new Error(`Failed to load the bokslut's avsättning voucher: ${error.message}`, { cause: error })
  const [entry, another] = data ?? []
  return entry && !another ? whenItHolds(entry, (account) => account === '8811', booked) : null
}
