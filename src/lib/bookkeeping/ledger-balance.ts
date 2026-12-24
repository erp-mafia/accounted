import type { SupabaseClient } from '@supabase/supabase-js'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'

const log = createLogger('reconciliation/gl-balance')

// The balance reads of the ledger. They lived in lib/reconciliation/gl-balance.ts,
// the bank transactions block, which every other module may not import; here
// in the ledger kernel every module reads a balance the same way. The old
// path re-exports them for the reconciliation code.

/**
 * The journal_entries statuses that make up a ledger balance.
 *
 * Storno keeps the original entry in the books with status 'reversed' and
 * posts a separate reversal (source_type 'storno', status 'posted'). A
 * balance therefore has to count BOTH: the trial balance
 * (lib/reports/trial-balance.ts) and the bank reconciliation engine
 * (lib/reconciliation/bank-reconciliation.ts) already do. Summing 'posted'
 * alone excludes the reversed original while including its reversal, which
 * double-cancels the movement and misstates the account by the reversed
 * amount. The skattekonto drift check did exactly that until 2026-08-23.
 */
export const LEDGER_BALANCE_STATUSES = ['posted', 'reversed'] as const

export interface SumAccountBalanceOptions {
  /** Inclusive upper bound on entry_date (YYYY-MM-DD). */
  cutoffDate?: string
  /** Inclusive lower bound on entry_date (YYYY-MM-DD). */
  fromDate?: string
  /** Exclusive upper bound on entry_date (YYYY-MM-DD); combines with fromDate. */
  beforeDate?: string
  /** Throw when the read fails instead of answering null: for a caller with nothing to say without the sum. */
  strict?: boolean
}

/** Debit and credit of one line, or of one account's lines on one day. */
interface DebitCredit {
  debit: number | string | null
  credit: number | string | null
}

/**
 * Sum debit - credit on one BAS account over posted + reversed entries.
 *
 * Returns null (NOT 0) when the read fails: 0 is a real balance claim
 * ("nothing booked on this account"), and substituting it for a failed read
 * turns a transient DB blip into a full-balance difference. Callers decide
 * whether to skip or to surface the failure; with `strict` it is thrown.
 *
 * Read from the ledger summaries once the company's are built (see
 * summaryAmounts): a few rows per day the account moved. A company whose
 * summaries are not built yet, and a window with more day rows than one read
 * returns, keep the line read (lineAmounts).
 */
export async function sumAccountBalance(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options: SumAccountBalanceOptions & { strict: true },
): Promise<number>
export async function sumAccountBalance(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options?: SumAccountBalanceOptions,
): Promise<number | null>
export async function sumAccountBalance(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options: SumAccountBalanceOptions = {},
): Promise<number | null> {
  let rows: DebitCredit[]
  try {
    const days = (await ledgerSummariesReady(supabase, companyId))
      ? await summaryAmounts(supabase, companyId, accountNumber, options)
      : null
    rows = days ?? (await lineAmounts(supabase, companyId, accountNumber, options))
  } catch (err) {
    if (options.strict) throw dbError(err, `Kunde inte läsa det bokförda saldot på ${accountNumber}`)
    log.warn('sumAccountBalance failed', {
      companyId,
      accountNumber,
      options,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }

  let sum = 0
  for (const row of rows) {
    sum += Number(row.debit || 0) - Number(row.credit || 0)
  }
  return roundOre(sum)
}

/**
 * Whether the company's ledger summaries are complete
 * (public.ledger_account_days_ready, migration 20261023093900): built from
 * the journal, or the company was created after they existed. Before that
 * they hold only what was posted since, so a balance must not be read there.
 */
async function ledgerSummariesReady(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('ledger_account_days_ready', { p_company_id: companyId })
  if (error) throw new Error(`ledger_account_days_ready failed: ${error.message}`)
  return data === true
}

/** The most rows one PostgREST read returns (its max-rows). */
const DAY_ROWS_PER_READ = 1000

/**
 * The account's sums per day from ledger_account_days: the same lines of
 * posted and reversed verifikat, summed per fiscal period, account and day
 * and kept in step with the journal by triggers. One row per day the account
 * moved (plus a row per writer between compactions; readers sum them), read
 * through the primary key, instead of every verifikat of the company in the
 * window and then its lines a hundred verifikat at a time.
 *
 * One statement, so the rows are one snapshot. Read in pages, a compaction
 * between two pages (compact_ledger_account_days folds a day's writer rows
 * into one) would shift the rows under the offset and the next page would
 * skip some: a balance short by what they hold. A window with more rows than
 * one read returns answers null, and the caller reads the lines instead. A
 * window from the latest ingående balans is about a year of days.
 */
async function summaryAmounts(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options: SumAccountBalanceOptions,
): Promise<DebitCredit[] | null> {
  let query = supabase
    .from('ledger_account_days')
    .select('debit, credit')
    .eq('company_id', companyId)
    .eq('account_number', accountNumber)
  if (options.cutoffDate) query = query.lte('entry_date', options.cutoffDate)
  if (options.fromDate) query = query.gte('entry_date', options.fromDate)
  if (options.beforeDate) query = query.lt('entry_date', options.beforeDate)
  const { data, error } = await query.range(0, DAY_ROWS_PER_READ - 1)
  if (error) throw new Error(`ledger_account_days read failed: ${error.message}`)
  const rows = (data ?? []) as DebitCredit[]
  return rows.length < DAY_ROWS_PER_READ ? rows : null
}

/**
 * The account's journal lines, driven from the journal_entries side via
 * fetchEntryLines so the tenant scope never compiles into a cross-tenant
 * LATERAL scan, and both steps paginate (PostgREST caps at 1000 rows).
 */
async function lineAmounts(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options: SumAccountBalanceOptions,
): Promise<DebitCredit[]> {
  const lines = await fetchEntryLines<{ debit_amount: number | string | null; credit_amount: number | string | null }>({
    supabase,
    lineColumns: 'debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) => {
      let query = q
        .eq('company_id', companyId)
        .in('status', [...LEDGER_BALANCE_STATUSES])
      if (options.cutoffDate) query = query.lte('entry_date', options.cutoffDate)
      if (options.fromDate) query = query.gte('entry_date', options.fromDate)
      if (options.beforeDate) query = query.lt('entry_date', options.beforeDate)
      return query
    },
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', accountNumber),
    attachEntriesAs: null,
  })
  return lines.map((line) => ({ debit: line.debit_amount, credit: line.credit_amount }))
}

export interface OpeningBalanceFloor {
  /** The IB date: the first day of the fiscal year it opens. */
  date: string
  /** Net debit - credit of the IB lines on the account. */
  amount: number
  /** The IB verifikat (normally one; same-date duplicates are all counted). */
  entryIds: string[]
}

/**
 * The latest ingående balans (IB) on one account dated on or before cutoffDate
 * (public.account_ib_floor, where the rule lives: the bank status reads it in
 * SQL).
 *
 * An IB restates everything booked before it: year-end rollover, SIE import
 * and set_opening_balances each post one opening_balance verifikat on the
 * fiscal year's first day, and the prior years' detail stays in the ledger.
 * A balance that sums across the IB counts those years twice, so balance
 * readers floor at it (issue #751).
 *
 * Returns null when the account has no IB. Throws on a read failure: the
 * floor decides what the balance is, so a caller must not guess it.
 */
export async function findOpeningBalanceFloor(
  supabase: SupabaseDataClient,
  companyId: string,
  accountNumber: string,
  cutoffDate: string,
): Promise<OpeningBalanceFloor | null> {
  const { data, error } = await supabase
    .rpc('account_ib_floor', { p_company_id: companyId, p_account_number: accountNumber, p_through: cutoffDate })
    .maybeSingle()
  if (error) throw new Error(`Kunde inte läsa ingående balans: ${error.message}`)
  const floor = data as { floor_date: string; amount: number | string; entry_ids: string[] } | null
  return floor ? { date: floor.floor_date, amount: Number(floor.amount), entryIds: floor.entry_ids } : null
}
