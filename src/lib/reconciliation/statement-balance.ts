import type { SupabaseClient } from '@supabase/supabase-js'

export interface StatementRow {
  date: string
  amount: number | string
  balance_after: number | string | null
}

const cents = (value: number | string) => Math.round(Number(value) * 100)

/**
 * The balance after the last row of the newest day, from the rows' own "saldo" column (some banks'
 * files carry it on every row). Rows of one day have no reliable order, so the last one is the
 * row whose balance no other row of that day starts from. Null when the day's chain does not
 * close on exactly one row (missing or inconsistent saldo).
 */
export function closingStatementBalance(rows: readonly StatementRow[]): { balance: number; date: string } | null {
  const withBalance = rows.filter((r) => r.balance_after != null && Number.isFinite(Number(r.balance_after)))
  if (withBalance.length === 0) return null
  const newest = withBalance.reduce((max, r) => (r.date > max ? r.date : max), withBalance[0].date)
  const day = withBalance.filter((r) => r.date === newest)
  const starts = new Set(day.map((r) => cents(r.balance_after as number | string) - cents(r.amount)))
  const ends = [...new Set(day.map((r) => cents(r.balance_after as number | string)))].filter((end) => !starts.has(end))
  if (ends.length !== 1) return null
  return { balance: ends[0] / 100, date: newest }
}

/**
 * The closing saldo of a bank account's imported rows, for an account the bank reports no
 * balance for (no PSD2 connection). Null when the rows carry no saldo.
 */
export async function readStatementBalance(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
): Promise<{ balance: number; date: string } | null> {
  const { data: newest, error } = await supabase
    .from('transactions')
    .select('date')
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
    .not('balance_after', 'is', null)
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle()
  const date = (newest as { date?: string } | null)?.date
  if (error || !date) return null
  const { data: rows, error: rowsError } = await supabase
    .from('transactions')
    .select('date, amount, balance_after')
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
    .eq('date', date)
    .not('balance_after', 'is', null)
    .limit(200)
  if (rowsError) return null
  return closingStatementBalance((rows ?? []) as StatementRow[])
}
