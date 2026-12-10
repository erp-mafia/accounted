/**
 * Which fiscal years carry a posted deferred tax voucher (K3 kap. 29). Read
 * off the vouchers, not off deferred_tax_items: a posting whose closing
 * deferred tax is zero records no items, so only its voucher says the year
 * was posted. The voucher is recognised by its shape, the one
 * commit_deferred_tax pins and counts as the year's posting (migration
 * 20261031200501_deferred_tax.sql): a posted year_end voucher with lines on
 * 8940, 2240 and 1370 and on no other account. The lines are read for their
 * accounts only, never their amounts: the balances come from the trial
 * balance.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { DEFERRED_TAX_ASSET_ACCOUNT, DEFERRED_TAX_EXPENSE_ACCOUNT, DEFERRED_TAX_LIABILITY_ACCOUNT } from './deferred-tax'

const DEFERRED_TAX_VOUCHER_ACCOUNTS: ReadonlySet<string> = new Set([
  DEFERRED_TAX_EXPENSE_ACCOUNT,
  DEFERRED_TAX_LIABILITY_ACCOUNT,
  DEFERRED_TAX_ASSET_ACCOUNT,
])

/** The fiscal years with a posted deferred tax voucher: fiscal_period_id to the year's last day. */
export async function deferredTaxPostingYears(supabase: SupabaseClient, companyId: string): Promise<Map<string, string>> {
  type Row = {
    fiscal_period_id: string
    fiscal_period: { period_end: string } | { period_end: string }[] | null
    lines: Array<{ account_number: string }> | null
  }
  const rows = await fetchAllRows<Row>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, fiscal_period_id, fiscal_period:fiscal_periods!journal_entries_fiscal_period_id_fkey(period_end), lines:journal_entry_lines(account_number)')
      .eq('company_id', companyId)
      .eq('source_type', 'year_end')
      .eq('status', 'posted')
      .order('id', { ascending: true })
      .range(from, to),
  )
  const years = new Map<string, string>()
  for (const row of rows) {
    const lines = row.lines ?? []
    if (lines.length === 0 || lines.some((line) => !DEFERRED_TAX_VOUCHER_ACCOUNTS.has(line.account_number))) continue
    const period = Array.isArray(row.fiscal_period) ? row.fiscal_period[0] ?? null : row.fiscal_period
    if (period?.period_end) years.set(row.fiscal_period_id, period.period_end)
  }
  return years
}
