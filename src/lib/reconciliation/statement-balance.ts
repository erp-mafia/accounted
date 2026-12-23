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
 * row whose balance no other row of that day starts from. Null when the day's rows do not form
 * one chain through every row (each row once): inconsistent saldo, a cycle beside a separate
 * movement, or a row of that day without one (its movement cannot be placed in the chain, so the
 * closing balance cannot be verified), and when a row dated after that day carries no saldo (the
 * account moved after it).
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
  const end = chainEnd(day.map((r) => {
    const after = cents(r.balance_after as number | string)
    return [after - cents(r.amount), after] as const
  }))
  if (end === null) return null
  return { balance: end / 100, date: newest }
}

/**
 * The balance a chain of moves ends on, when one ordering of all of them (each move once, from
 * the balance before it to the balance after it) exists and has a distinct start and end. Null
 * otherwise: the moves fall apart into separate pieces, or the balances do not line up.
 */
function chainEnd(moves: ReadonlyArray<readonly [number, number]>): number | null {
  // Out minus in per balance: an open chain has one balance at +1 (its start), one at -1 (its
  // end) and every other at 0.
  const net = new Map<number, number>()
  for (const [from, to] of moves) {
    net.set(from, (net.get(from) ?? 0) + 1)
    net.set(to, (net.get(to) ?? 0) - 1)
  }
  let start: number | null = null
  let end: number | null = null
  for (const [balance, n] of net) {
    if (n === 0) continue
    if (n === 1 && start === null) start = balance
    else if (n === -1 && end === null) end = balance
    else return null
  }
  if (start === null || end === null) return null
  // Every move must join that one chain: the balances it touches are all connected.
  const parent = new Map<number, number>()
  const find = (x: number): number => {
    let root = x
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!
    let node = x
    while (node !== root) {
      const next = parent.get(node)!
      parent.set(node, root)
      node = next
    }
    return root
  }
  for (const balance of net.keys()) parent.set(balance, balance)
  for (const [from, to] of moves) parent.set(find(from), find(to))
  const root = find(start)
  for (const balance of net.keys()) if (find(balance) !== root) return null
  return end
}

/** Rows read per request, and the most a day may hold before no balance is inferred from it. */
const PAGE_SIZE = 1000
export const MAX_STATEMENT_DAY_ROWS = 10_000

/**
 * The closing saldo of a bank account's imported rows, for an account the bank reports no
 * balance for (no PSD2 connection). Null when the rows carry no saldo, or the newest day with a
 * saldo holds more than MAX_STATEMENT_DAY_ROWS rows (a truncated day could hide its last row). A failed read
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
  const dayRows = (from: number, to: number) => supabase
    .from('transactions')
    .select('date, amount, balance_after')
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
    .eq('date', date)
    .order('id', { ascending: true })
    .range(from, to)
  for (let from = 0; from < MAX_STATEMENT_DAY_ROWS; from += PAGE_SIZE) {
    const { data: page, error: rowsError } = await dayRows(from, Math.min(from + PAGE_SIZE, MAX_STATEMENT_DAY_ROWS) - 1)
    if (rowsError) throw new Error(`statement balance rows: ${rowsError.message}`)
    rows.push(...((page ?? []) as StatementRow[]))
    if ((page ?? []).length < PAGE_SIZE) break
  }
  // Every page full: one row past the cap tells a day of exactly the cap (complete) from a
  // larger one (truncated).
  if (rows.length >= MAX_STATEMENT_DAY_ROWS) {
    const { data: overflow, error: overflowError } = await dayRows(MAX_STATEMENT_DAY_ROWS, MAX_STATEMENT_DAY_ROWS)
    if (overflowError) throw new Error(`statement balance rows: ${overflowError.message}`)
    if ((overflow ?? []).length > 0) return null
  }
  return closingStatementBalance(rows)
}
