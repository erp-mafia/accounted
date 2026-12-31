/**
 * Ledger balances of the owner loan accounts on a day, for the register's
 * reconciliation. Read-only.
 *
 * Each account is read as every balance outside the reports is
 * (accountBalanceThrough, lib/bookkeeping/account-balance.ts): its latest
 * ingående balans plus what is booked after it, posted and reversed entries
 * both. The sum over every posting this file used to keep counted a loan
 * once per year-end: 50 000 kr on 2893 read 100 000 after the first IB.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { accountBalancesThrough } from '@/lib/bookkeeping/account-balances'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'

const log = createLogger('bolaget/owner-tax/ledger')

/** The loan accounts' balances through `day`; null where one cannot be read. */
export const loanAccountBalances = accountBalancesThrough

/** The accounts of the company's chart from `first` to `last`, BAS numbers compared as text. */
export async function chartAccountsBetween(supabase: SupabaseClient, companyId: string, first: string, last: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number')
    .eq('company_id', companyId)
    .gte('account_number', first)
    .lte('account_number', last)
  if (error) throw new Error(`chart_of_accounts read failed: ${error.message}`)
  return [...new Set(((data ?? []) as Array<{ account_number: string }>).map((r) => r.account_number))].sort()
}

/**
 * Debit minus credit booked from `from` through `to` on the accounts from
 * `first` to `last`: what a period put on result accounts (no ingående
 * balans there). Posted entries and reversed ones with their storno, as the
 * trial balance counts them. Null when the read fails.
 */
export async function accountRangeMovement(
  supabase: SupabaseClient,
  companyId: string,
  range: { first: string; last: string },
  period: { from: string; to: string },
): Promise<number | null> {
  try {
    const lines = await fetchEntryLines<{ debit_amount: number | string | null; credit_amount: number | string | null }>({
      supabase,
      lineColumns: 'debit_amount, credit_amount',
      filterEntries: (q) => q.eq('company_id', companyId).in('status', ['posted', 'reversed']).gte('entry_date', period.from).lte('entry_date', period.to),
      filterLines: (q) => q.gte('account_number', range.first).lte('account_number', range.last),
      attachEntriesAs: null,
    })
    return roundOre(lines.reduce((n, l) => n + Number(l.debit_amount || 0) - Number(l.credit_amount || 0), 0))
  } catch (err: unknown) {
    log.warn('account range movement read failed', { companyId, ...range, ...period, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/** Debit minus credit on the chart's accounts from `first` to `last` at the end of `day`; null when an account could not be read. */
export async function accountRangeBalance(supabase: SupabaseClient, companyId: string, range: { first: string; last: string }, day: string): Promise<number | null> {
  let accounts: string[]
  try {
    accounts = await chartAccountsBetween(supabase, companyId, range.first, range.last)
  } catch (err: unknown) {
    log.warn('chart accounts read failed', { companyId, ...range, error: err instanceof Error ? err.message : String(err) })
    return null
  }
  if (accounts.length === 0) return 0
  const balances = await loanAccountBalances(supabase, companyId, accounts, day)
  let sum = 0
  for (const balance of balances.values()) {
    if (balance === null) return null
    sum += balance
  }
  return roundOre(sum)
}
