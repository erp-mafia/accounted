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
 * close on exactly one row: inconsistent saldo, or a row of that day without one (its movement
 * cannot be placed in the chain, so the closing balance cannot be verified), and when a row
 * dated after that day carries no saldo (the account moved after it).
 */
export function closingStatementBalance(rows: readonly StatementRow[]): { balance: number; date: string } | null {
  const hasBalance = (r: StatementRow) => r.balance_after != null && Number.isFinite(Number(r.balance_after))
  const withBalance = rows.filter(hasBalance)
  if (withBalance.length === 0) return null
  const newest = withBalance.reduce((max, r) => (r.date > max ? r.date : max), withBalance[0].date)
  // A later row without saldo moved the account after it: that saldo is no longer the balance.
  if (rows.some((r) => r.date > newest)) return null
  const day = rows.filter((r) => r.date === newest)
  if (!day.every(hasBalance)) return null
  const starts = new Set(day.map((r) => cents(r.balance_after as number | string) - cents(r.amount)))
  const ends = [...new Set(day.map((r) => cents(r.balance_after as number | string)))].filter((end) => !starts.has(end))
  if (ends.length !== 1) return null
  return { balance: ends[0] / 100, date: newest }
}

/** Rows read per request, and the most a day may hold before no balance is inferred from it. */
const PAGE_SIZE = 1000
export const MAX_STATEMENT_DAY_ROWS = 10_000

/**
 * The closing saldo of a bank account's imported rows, for an account the bank reports no
 * balance for (no PSD2 connection). Null when the rows carry no saldo, or the newest day with a
 * saldo holds more rows than are read (a truncated day could hide its last row). A failed read
 * throws, so the caller logs it and lists the account without a balance.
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
  if (error) throw new Error(`statement balance date: ${error.message}`)
  const date = (newest as { date?: string } | null)?.date
  if (!date) return null
  // A row without saldo dated after it (an import without the column, a row added here) moved
  // the account after that day: an older saldo shown as the balance would leave it out.
  const { data: later, error: laterError } = await supabase
    .from('transactions')
    .select('date')
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
    .gt('date', date)
    .limit(1)
    .maybeSingle()
  if (laterError) throw new Error(`statement balance later rows: ${laterError.message}`)
  if (later) return null
  // Every row of that day, with or without a saldo, in a stable order across pages.
  const rows: StatementRow[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    if (from >= MAX_STATEMENT_DAY_ROWS) return null
    const { data: page, error: rowsError } = await supabase
      .from('transactions')
      .select('date, amount, balance_after')
      .eq('company_id', companyId)
      .eq('cash_account_id', cashAccountId)
      .eq('date', date)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (rowsError) throw new Error(`statement balance rows: ${rowsError.message}`)
    rows.push(...((page ?? []) as StatementRow[]))
    if ((page ?? []).length < PAGE_SIZE) break
  }
  return closingStatementBalance(rows)
}
