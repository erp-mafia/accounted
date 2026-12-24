/**
 * The bank's own balance against the books: what the bank reported at its
 * last balance refresh and the booked balance of the account the bank account
 * books on, at the end of the bank's day for that balance (bankBalanceDay).
 *
 * Why it exists next to the bridge: the bridge judges an account by its
 * movements inside a window, without the opening balance and without ignored
 * rows. A balance that never reached the books, or a real payment that was
 * ignored, therefore never shows there. Measured 2026-10-26, two in three bank
 * accounts differed from the bank's own balance, one in six of those only by
 * the opening balance or ignored rows, while their movements agreed.
 *
 * The difference is split into what the user can act on:
 *   - unbooked: bank rows through that day with no verifikat
 *     (lib/transactions/unbooked.ts's definition);
 *   - before_history: where the bank stood before its first row (its balance
 *     less every row since) against the books the day before, typically an
 *     opening balance that never reached the books. An ignored row that was a
 *     real payment lands here too: ignored rows are no movement on the bank
 *     side, as in get_bank_reconciliation_facts;
 *   - rest: what the books moved on the account since the bank's first row
 *     beyond the rows booked against it: verifikat on the account without a
 *     bank row, rows booked on another account or amount.
 * The three parts sum to the difference to the öre.
 *
 * The booked side is the balance sheet's figure (bookedBalancesAt), the same
 * one the bank_balance_vs_bank check reads (lib/unexplained/checks), so the
 * page, v1 and MCP give one answer.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { equalOre, roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { scopeTransactionsToAccount } from './bank-reconciliation'

export interface BankBalanceCheck {
  /** The bank's day for its balance (bankBalanceDay): both sides are read at its end. */
  as_of: string
  /**
   * When the balance was fetched (cash_accounts.balance_updated_at); null when
   * it is the balance after the bank's last row through as_of (checkBankBalance
   * with `on`).
   */
  fetched_at: string | null
  /** The bank's type for its balance (closingBooked, CLBD, expected, ...); null when it gave no day (the day is then the rows' or the fetch's) or the balance is a row's. */
  balance_type: string | null
  bank_balance: number
  /** Booked balance (debit minus credit) on the account at the end of as_of, as the balance sheet reads it. */
  booked_balance: number
  /** bank_balance - booked_balance. */
  difference: number
  /** Bank rows through as_of without a verifikat: money the bank moved and the books have not. */
  unbooked: { count: number; total: number }
  /**
   * The bank's balance before its first row through as_of (its balance less
   * every non-ignored row since) against the booked balance the day before.
   * Null when the bank has no row through as_of, or when no fiscal year holds
   * that day.
   */
  before_history: {
    history_start: string
    bank_balance: number
    booked_balance: number
    difference: number
  } | null
  /** Rows ignored through as_of: outside every sum above, counted for review. */
  ignored: { count: number; total: number }
  /** difference - unbooked.total - before_history.difference. */
  rest: number
}

/** Why there is no check. READ_FAILED: it could not be read (the callers' word for a check that threw), so nothing is known about the balance. */
export type BankBalanceCheckRefusal = 'NO_BANK_BALANCE' | 'FOREIGN_CURRENCY_ACCOUNT' | 'NO_FISCAL_PERIOD' | 'READ_FAILED'

export type BankBalanceCheckResult =
  | { check: BankBalanceCheck; refusal: null }
  | { check: null; refusal: BankBalanceCheckRefusal }

export interface BankBalanceCheckAccount {
  id: string
  ledger_account: string
  currency: string | null
  is_primary: boolean | null
  balance: number | string | null
  balance_updated_at: string | null
  /** cash_accounts.balance_reference, as stored: read only through bankBalanceDay. */
  balance_reference: unknown
}

interface FiscalPeriodRow {
  id: string
  period_start: string
  period_end: string
}

/** roundOre, with the -0 a tiny negative rounds to read as 0. */
function ore(n: number): number {
  return roundOre(n) || 0
}

interface BankBalanceFacts {
  history_start: string | null
  rows_total: number | string
  unbooked_count: number
  unbooked_total: number | string
  ignored_count: number
  ignored_total: number | string
}

/** The opening booked balance, as a bank names it (Berlin Group, ISO 20022). */
const OPENING_BALANCE_TYPE = /^(openingBooked|OPBD)$/i

/** The bank's own day and type for its balance (bankBalanceDay); null when it gave none with this balance. */
function bankOwnDay(balanceUpdatedAt: string, reference: unknown, fetchDay: string): { date: string; type: string | null } | null {
  const ref = reference !== null && typeof reference === 'object' ? (reference as Record<string, unknown>) : null
  if (
    ref &&
    typeof ref.date === 'string' &&
    isSaneDateString(ref.date) &&
    ref.date <= fetchDay &&
    typeof ref.fetched_at === 'string' &&
    Date.parse(ref.fetched_at) === Date.parse(balanceUpdatedAt)
  ) {
    const type = typeof ref.type === 'string' ? ref.type : null
    return { date: type !== null && OPENING_BALANCE_TYPE.test(type) ? addDaysIso(ref.date, -1) : ref.date, type }
  }
  return null
}

/**
 * The day a bank balance belongs to, and its type. The bank's own day when
 * the stored reference came with this very balance (its fetched_at is the
 * row's balance_updated_at) and is a real day no later than the fetch;
 * otherwise the Stockholm day of the fetch. A closingBooked balance is the
 * close of its day, often yesterday: read on the fetch day, the rows booked
 * since would count on the book side only. An opening balance is the close of
 * the day before the one it opens. The checks date a balance the bank named
 * no day for by its rows first (bankBalanceDayOf).
 */
export function bankBalanceDay(balanceUpdatedAt: string, reference: unknown): { date: string; type: string | null } {
  const fetchDay = todayIsoStockholm(new Date(balanceUpdatedAt))
  return bankOwnDay(balanceUpdatedAt, reference, fetchDay) ?? { date: fetchDay, type: null }
}

/** How many days before the fetch the bank's rows may date a balance it named no day for (bankBalanceDayOf). */
const ROW_DAY_MAX_LAG_DAYS = 5

/** The cash account fields that scope its bank rows. */
type BankRowScope = Pick<BankBalanceCheckAccount, 'id' | 'currency' | 'is_primary'>

/**
 * The account's bank rows as get_bank_balance_facts scopes them. The query is
 * built before it is scoped and each result is cast to its row type by the
 * caller: the builder's own type is too deep to infer through a generic.
 */
function accountRows(supabase: SupabaseClient, companyId: string, account: BankRowScope, columns: string) {
  const query = supabase.from('transactions').select(columns).eq('company_id', companyId)
  return scopeTransactionsToAccount(query, account.id, account.currency ?? 'SEK', Boolean(account.is_primary))
}

/**
 * The day a bank balance belongs to, as bankBalanceDay gives it, except for a
 * balance the bank named no day for: that one is dated by the bank's own rows
 * when they show it. A booked balance read late on a day can be the close of
 * the day before although the day's rows have already come; dated by the
 * fetch, those rows then count on the book side only. The rows read are those
 * from the fetch day back ROW_DAY_MAX_LAG_DAYS. When the latest day with rows
 * ends on exactly that balance (dayEndBalance), the balance holds through the
 * fetch: the fetch day, as bankBalanceDay. When only an older day ends on it,
 * the balance held from that day's end until the next day with rows, which
 * moved it: the day before that one, so the books are read where the balance
 * still held. That holds only when the next day's rows began from the balance;
 * when they did not (rows dated out of the bank's own order, or a row with no
 * balance after it), the fetch day. A day whose rows net to zero from that
 * balance (dayChain) moves nothing and is passed over. No day ends on it: the
 * fetch day. The bank's figure is never changed, only its day. Throws on a
 * failed read.
 */
export async function bankBalanceDayOf(
  supabase: SupabaseClient,
  companyId: string,
  account: BankRowScope & Pick<BankBalanceCheckAccount, 'balance' | 'balance_reference'>,
  balanceUpdatedAt: string,
): Promise<{ date: string; type: string | null }> {
  const fetchDay = todayIsoStockholm(new Date(balanceUpdatedAt))
  const own = bankOwnDay(balanceUpdatedAt, account.balance_reference, fetchDay)
  if (own !== null) return own
  const byFetch = { date: fetchDay, type: null }
  if (account.balance == null) return byFetch
  const balance = ore(Number(account.balance))
  type DatedRow = DayRow & { date: string }
  let rows: DatedRow[]
  try {
    rows = await fetchAllRows<DatedRow>(({ from, to }) =>
      accountRows(supabase, companyId, account, 'id, date, amount, balance_after')
        .gte('date', addDaysIso(fetchDay, -ROW_DAY_MAX_LAG_DAYS))
        .lte('date', fetchDay)
        .order('date', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<RowRead<DatedRow[]>>,
    )
  } catch (err) {
    throw new Error(`Kunde inte läsa bankens transaktioner: ${err instanceof Error ? err.message : String(err)}`)
  }
  const days = new Map<string, DatedRow[]>()
  for (const row of rows) {
    const day = days.get(row.date)
    if (day) day.push(row)
    else days.set(row.date, [row])
  }
  // From the latest day back; `next` is the closest later day whose rows
  // moved the balance. A day that nets to zero from it leaves it where it was.
  const startsFrom = (starts: number[]) => starts.some((start) => equalOre(start, balance))
  let next: { day: string; starts: number[] } | null = null
  for (const day of [...days.keys()].sort().reverse()) {
    const chain = dayChain(days.get(day)!)
    if (chain.end !== null && equalOre(chain.end, balance)) {
      if (next === null || !startsFrom(next.starts)) return byFetch
      return { date: addDaysIso(next.day, -1), type: null }
    }
    if (chain.closed && startsFrom(chain.starts)) continue
    next = { day, starts: chain.starts }
  }
  return byFetch
}

/** A balance the bank stated and the day it belongs to. */
interface BankBalanceClaim {
  balance: number
  date: string
  type: string | null
  fetched_at: string | null
}

/** The balance the bank reported at its last refresh, on its day (bankBalanceDayOf); null without one. */
async function reportedBalance(supabase: SupabaseClient, companyId: string, account: BankBalanceCheckAccount): Promise<BankBalanceClaim | null> {
  if (account.balance == null || account.balance_updated_at == null) return null
  const day = await bankBalanceDayOf(supabase, companyId, account, account.balance_updated_at)
  return { balance: ore(Number(account.balance)), date: day.date, type: day.type, fetched_at: account.balance_updated_at }
}

type DayRow = { amount: number | string; balance_after: number | string | null | undefined }

/**
 * The chain of one day's rows. `end` is the balance after the day's last row
 * (see dayEndBalance). `closed` is a day whose every balance after a row is
 * another row's start: it nets to zero and ends where it began, which its
 * rows alone cannot place. `starts` are the balances it may have begun from:
 * for a closed day the balance before any of its rows, for any other day the
 * balance before its first row (none when a row has no balance after it).
 */
function dayChain(rows: ReadonlyArray<DayRow>): { end: number | null; closed: boolean; starts: number[] } {
  if (rows.length === 0) return { end: null, closed: false, starts: [] }
  const afters: number[] = []
  const befores: number[] = []
  for (const row of rows) {
    if (row.balance_after == null) return { end: null, closed: false, starts: [] }
    const after = ore(Number(row.balance_after))
    afters.push(after)
    befores.push(ore(after - Number(row.amount)))
  }
  const starts = [...befores]
  const ends = afters.filter((after) => {
    const start = befores.findIndex((before) => equalOre(before, after))
    if (start === -1) return true
    befores.splice(start, 1)
    return false
  })
  if (ends.length === 0) return { end: null, closed: true, starts }
  // The befores no row's after matched: where the day began.
  return { end: ends.every((end) => equalOre(end, ends[0])) ? ends[0] : null, closed: false, starts: befores }
}

/**
 * The bank's balance at the end of one day from that day's rows: the balance
 * after its last row. The rows of a day carry no order of their own, so the
 * last one is found by the chain: the balance before each row
 * (balance_after - amount) is the balance after another row of the day,
 * except for the first row's; the one balance after that no row starts from
 * is the day's end. Null when a row has no balance_after or the rows do not
 * lead to one end (a row missing, or a day that nets to zero, whose rows
 * alone cannot tell where it ended: rowBalanceOn takes the day before's end).
 */
export function dayEndBalance(rows: ReadonlyArray<DayRow>): number | null {
  return dayChain(rows).end
}

/** At most this many days in a row that net to zero are passed over to the day before (rowBalanceOn). */
const CLOSED_DAYS_MAX = 5

/** A read's result, as rowBalanceOn casts it. */
type RowRead<T> = { data: T | null; error: { message: string } | null }

/**
 * The bank's balance at the end of `date` from its rows: the day-end balance
 * (dayEndBalance) of the last day through `date` that has a row. A day that
 * nets to zero ends where it began, so its end is the end of the day before
 * it with rows, provided that is one of the balances the day may have begun
 * from. Claimed only when the bank's history reaches `date`: a row on that
 * day or later, or a balance the bank reported for that day or later.
 * Otherwise rows still to come could move it, and there is no balance for
 * the day.
 */
async function rowBalanceOn(
  supabase: SupabaseClient,
  companyId: string,
  account: BankBalanceCheckAccount,
  date: string,
  reportedDay: string | null,
): Promise<BankBalanceClaim | null> {
  const rowsOf = (columns: string) => accountRows(supabase, companyId, account, columns)
  const readFailed = (message: string) => new Error(`Kunde inte läsa bankens transaktioner: ${message}`)
  /** The latest day with a row through `day` (lte) or before it (lt). */
  const lastDayWithRow = async (op: 'lte' | 'lt', day: string): Promise<string | null> => {
    const scoped = rowsOf('date')
    const read = (await (op === 'lte' ? scoped.lte('date', day) : scoped.lt('date', day))
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle()) as unknown as RowRead<{ date: string }>
    if (read.error) throw readFailed(read.error.message)
    return read.data?.date ?? null
  }

  const lastDay = await lastDayWithRow('lte', date)
  if (lastDay === null) return null
  if (lastDay < date && !(reportedDay !== null && reportedDay >= date)) {
    const later = (await rowsOf('date').gt('date', date).limit(1).maybeSingle()) as unknown as RowRead<{ date: string }>
    if (later.error) throw readFailed(later.error.message)
    if (later.data == null) return null
  }

  // Days passed over because they net to zero: the end found before them
  // must be one of the balances each of them may have begun from.
  const closedStarts: number[][] = []
  let day = lastDay
  for (let step = 0; step <= CLOSED_DAYS_MAX; step++) {
    const dayRead = (await rowsOf('amount, balance_after').eq('date', day)) as unknown as RowRead<DayRow[]>
    if (dayRead.error) throw readFailed(dayRead.error.message)
    const chain = dayChain(dayRead.data ?? [])
    if (chain.end !== null) {
      const end = chain.end
      const fits = closedStarts.every((starts) => starts.some((start) => equalOre(start, end)))
      return fits ? { balance: end, date, type: null, fetched_at: null } : null
    }
    if (!chain.closed) return null
    closedStarts.push(chain.starts)
    const before = await lastDayWithRow('lt', day)
    if (before === null) return null
    day = before
  }
  return null
}

/**
 * Booked balance (debit minus credit) of every account at the end of `date`,
 * as the balance sheet reads it: the fiscal period's opening balance plus its
 * posted and reversed verifikat through `date`, closing entry included.
 */
export async function bookedBalancesAt(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  date: string,
): Promise<Map<string, number>> {
  const tb = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include', toDate: date })
  return new Map(tb.rows.map((r) => [r.account_number, roundOre(r.closing_debit - r.closing_credit)]))
}

/**
 * One account's booked balance at the end of `date`: 0 before the company's
 * first fiscal year (nothing can be booked there), null when the date falls
 * outside every fiscal year after it.
 */
async function bookedBalanceOn(
  supabase: SupabaseClient,
  companyId: string,
  periods: FiscalPeriodRow[],
  accountNumber: string,
  date: string,
): Promise<number | null> {
  const period = periods.find((p) => p.period_start <= date && date <= p.period_end)
  if (!period) {
    const first = periods.reduce<string | null>((min, p) => (min === null || p.period_start < min ? p.period_start : min), null)
    return first !== null && date < first ? 0 : null
  }
  const balances = await bookedBalancesAt(supabase, companyId, period.id, date)
  return balances.get(accountNumber) ?? 0
}

/**
 * The booked balance on one account at the end of `date`, read as the check
 * reads its booked side. For a day the bank has no balance for, so the books
 * can still be held against a statement. Null when no fiscal year holds the
 * day (0 before the company's first).
 */
export async function bookedBalanceOnDay(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  date: string,
): Promise<number | null> {
  const { data, error } = await supabase.from('fiscal_periods').select('id, period_start, period_end').eq('company_id', companyId)
  if (error) throw dbError(error, 'Kunde inte läsa räkenskapsår')
  return bookedBalanceOn(supabase, companyId, (data ?? []) as unknown as FiscalPeriodRow[], accountNumber, date)
}

/**
 * Whether a bank account is kept in another currency than the ledger. Its
 * booked balance is in the ledger's currency, so neither the bank's balance
 * nor one read off a statement can be held against it. Throws on a failed
 * read: a currency that is not known is not the ledger's.
 */
export async function isKeptInForeignCurrency(
  supabase: SupabaseClient,
  companyId: string,
  currency: string | null,
): Promise<boolean> {
  const { data, error } = await supabase.from('companies').select('ledger_currency').eq('id', companyId).maybeSingle()
  if (error) throw dbError(error, 'Kunde inte läsa bolaget')
  const ledgerCurrency = (data as { ledger_currency?: string | null } | null)?.ledger_currency ?? null
  return !ledgerCurrency || (currency ?? 'SEK') !== ledgerCurrency
}

/**
 * The balance check for one bank cash account. Refuses, rather than guesses,
 * when the account is kept in another currency than the ledger, when there is
 * no balance from the bank, or when no fiscal year holds the bank's day. The
 * currency is judged first: NO_BANK_BALANCE is then an account whose booked
 * balance can be held against a statement instead.
 * Throws on a failed read: a balance read that failed is no balance claim.
 *
 * With `on`, both sides are read at the end of that day instead of the bank's
 * own day: the bank's side is the balance it reported for that very day, else
 * the balance after its last row through it (rowBalanceOn). A sign-off
 * through a date reads it there.
 */
export async function checkBankBalance(
  supabase: SupabaseClient,
  companyId: string,
  account: BankBalanceCheckAccount,
  options: { on?: string } = {},
): Promise<BankBalanceCheckResult> {
  if (await isKeptInForeignCurrency(supabase, companyId, account.currency)) {
    return { check: null, refusal: 'FOREIGN_CURRENCY_ACCOUNT' }
  }
  const reported = await reportedBalance(supabase, companyId, account)
  // How far the bank's history reaches: the day the balance was read for
  // (its own day, else the fetch), even when its rows date it earlier.
  const reached =
    reported !== null && account.balance_updated_at != null
      ? bankBalanceDay(account.balance_updated_at, account.balance_reference).date
      : null
  const claim =
    options.on === undefined || reported?.date === options.on
      ? reported
      : await rowBalanceOn(supabase, companyId, account, options.on, reached)
  if (claim === null) {
    return { check: null, refusal: 'NO_BANK_BALANCE' }
  }
  const bankBalance = claim.balance
  const asOf = claim.date

  const [periodsRead, factsRead] = await Promise.all([
    supabase.from('fiscal_periods').select('id, period_start, period_end').eq('company_id', companyId),
    supabase.rpc('get_bank_balance_facts', {
      p_company_id: companyId,
      p_cash_account_id: account.id,
      p_include_unassigned: Boolean(account.is_primary),
      p_currency: account.currency ?? 'SEK',
      p_through: asOf,
    }),
  ])
  if (periodsRead.error) throw new Error(`Kunde inte läsa räkenskapsår: ${periodsRead.error.message}`)
  if (factsRead.error) throw new Error(`Kunde inte läsa bankens transaktioner: ${factsRead.error.message}`)

  const periods = (periodsRead.data ?? []) as FiscalPeriodRow[]
  if (!periods.some((p) => p.period_start <= asOf && asOf <= p.period_end)) {
    return { check: null, refusal: 'NO_FISCAL_PERIOD' }
  }
  const facts = factsRead.data as BankBalanceFacts

  const dayBefore = facts.history_start ? addDaysIso(facts.history_start, -1) : null
  const [booked, bookedBefore] = await Promise.all([
    bookedBalanceOn(supabase, companyId, periods, account.ledger_account, asOf),
    dayBefore ? bookedBalanceOn(supabase, companyId, periods, account.ledger_account, dayBefore) : Promise.resolve(null),
  ])
  // A fiscal year holds as_of (checked above), so the balance is a number.
  const bookedBalance = booked ?? 0
  const difference = ore(bankBalance - bookedBalance)
  const unbooked = { count: Number(facts.unbooked_count), total: ore(Number(facts.unbooked_total)) }

  let beforeHistory: BankBalanceCheck['before_history'] = null
  if (facts.history_start && bookedBefore !== null) {
    const bankBefore = ore(bankBalance - Number(facts.rows_total))
    beforeHistory = {
      history_start: facts.history_start,
      bank_balance: bankBefore,
      booked_balance: bookedBefore,
      difference: ore(bankBefore - bookedBefore),
    }
  }

  return {
    refusal: null,
    check: {
      as_of: asOf,
      fetched_at: claim.fetched_at,
      balance_type: claim.type,
      bank_balance: bankBalance,
      booked_balance: bookedBalance,
      difference,
      unbooked,
      before_history: beforeHistory,
      ignored: { count: Number(facts.ignored_count), total: ore(Number(facts.ignored_total)) },
      rest: ore(difference - unbooked.total - (beforeHistory?.difference ?? 0)),
    },
  }
}
