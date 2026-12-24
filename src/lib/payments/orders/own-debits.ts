/**
 * Which payments have left the account, by what their debit is booked as: for
 * a payment whose bank has not said what became of it (unheard-payments.ts).
 * Most debits move their payment on by themselves (auto-settle.ts); the ones
 * looked for here name theirs too poorly for that. Nothing is written, booked
 * or matched.
 *
 * One that never left and is taken for paid is one nobody asks for again. So
 * a payment counts as paid only once its debit is booked as what it pays, and
 * only when that debit cannot be another's.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { readPhysicalKeys } from '@/lib/cash-accounts/twins'
import { DEBIT_WINDOW_DAYS_AFTER, DEBIT_WINDOW_DAYS_BEFORE } from '@/lib/dates/debit-window'
import { addDaysIso } from '@/lib/dates/iso'
import { equalOre, roundOre } from '@/lib/money'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK, readInSlices } from '@/lib/supabase/read-in-slices'
import { isSkatteverketSideAccount } from '@/lib/transactions/skattekonto-tax-accounts'
import type { Transaction } from '@/types'
import { canBeDebitOf, carriesIdOf, debitOfTransaction, type DebitRow } from './debit-match'
import { payKey } from './salary-looks-paid'
import { BANK_HELD_PAYMENT_ORDER_STATUSES } from './status'
import type { PaymentOrderRow } from './types'

/** Far more payments than a company has unheard at once, and as many as one read can name: of more, none is looked for. */
const MOST_ASKED = ID_READ_CHUNK

/** Far more bank rows, or payments, of their exact amounts than a company has: where there are more, none is taken for paid. */
const MOST_READ = 500

type RunEntry = { salary_entry_id: string | null }

/** A payment order, as far as a booked bank row can be its debit. */
type DebitedOrder = Pick<
  PaymentOrderRow,
  'id' | 'purpose' | 'salary_run_id' | 'counter_account' | 'amount' | 'currency' | 'cash_account_id' | 'end_to_end_id' | 'provider_payment_id' | 'requested_execution_date'
> & {
  /** The run of a salary, for its verifikat: PostgREST answers one, the client's types say a list. */
  run: RunEntry | RunEntry[] | null
}

type BankRow = DebitRow & Pick<Transaction, 'id' | 'is_ignored' | 'is_business'>

/** A verifikat that books a bank row, and the accounts it debits. */
export interface RowBooking {
  journal_entry_id: string
  accounts: string[]
}

/** What books each bank row (bank_row_anchors), by row id: an open row has nothing. Throws on a failed read. */
export async function readRowBookings(supabase: SupabaseDataClient, companyId: string, rowIds: readonly string[]): Promise<Map<string, RowBooking[]>> {
  const anchors = await readInSlices<{ transaction_id: string; journal_entry_id: string }>(rowIds, (slice) =>
    supabase.from('bank_row_anchors').select('transaction_id, journal_entry_id').eq('company_id', companyId).in('transaction_id', slice),
  )
  if (anchors.error) throw anchors.error
  const entries = await readInSlices<{ id: string; lines: { account_number: string; debit_amount: number | string }[] }>(
    [...new Set(anchors.data.map((anchor) => anchor.journal_entry_id))],
    (slice) =>
      supabase.from('journal_entries').select('id, lines:journal_entry_lines(account_number, debit_amount)').eq('company_id', companyId).in('id', slice),
  )
  if (entries.error) throw entries.error
  const debited = new Map(
    entries.data.map(({ id, lines }) => [id, lines.filter((line) => Number(line.debit_amount) > 0).map((line) => line.account_number)]),
  )
  const bookings = new Map<string, RowBooking[]>()
  for (const { transaction_id, journal_entry_id } of anchors.data) {
    bookings.set(transaction_id, [...(bookings.get(transaction_id) ?? []), { journal_entry_id, accounts: debited.get(journal_entry_id) ?? [] }])
  }
  return bookings
}

/**
 * Whether what books a row says that it pays what the payment pays: a salary
 * on its run's verifikat, a payment to Skatteverket on an account of theirs,
 * one entered by hand on the account it was entered for. No other says it: a
 * supplier payment is settled with its invoice, and an utlägg's verifikat does
 * not name whose it is.
 */
function isBookedAs(order: DebitedOrder, bookings: readonly RowBooking[]): boolean {
  const isOn = (is: (account: string) => boolean) => bookings.some(({ accounts }) => accounts.some(is))
  switch (order.purpose) {
    case 'salary':
      return [order.run ?? []].flat().some((run) => bookings.some(({ journal_entry_id }) => journal_entry_id === run.salary_entry_id))
    case 'skattekonto':
      return isOn(isSkatteverketSideAccount)
    case 'manual':
      return isOn((account) => account === order.counter_account)
    default:
      return false
  }
}

/** The runs on which somebody with pay has no payment here: they are paid some other way, and a row booked on the run may be theirs. */
async function runsPaidAnotherWayToo(supabase: SupabaseClient, companyId: string, runIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (runIds.length === 0) return new Set()
  type Pay = Pick<PaymentOrderRow, 'salary_run_id' | 'employee_id'>
  const [pays, payments] = await Promise.all([
    fetchAllRows<Pay>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select('id, salary_run_id, employee_id')
        .eq('company_id', companyId)
        .in('salary_run_id', runIds)
        .gt('net_salary', 0)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllRows<Pay>(({ from, to }) =>
      supabase
        .from('payment_orders')
        .select('id, salary_run_id, employee_id')
        .eq('company_id', companyId)
        .in('salary_run_id', runIds)
        .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES, 'executed'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])
  const paidHere = new Set(payments.map(payKey))
  return new Set(pays.flatMap((pay) => (pay.salary_run_id && !paidHere.has(payKey(pay)) ? [pay.salary_run_id] : [])))
}

/**
 * Which payments have their debit among the bank rows, by id: of those `asked`
 * about, all at the bank, and of any other of their amounts. Its debit is a row
 * that carries the payment's own id, or one of its amount, from its account and
 * around its day, that is booked as what it pays (isBookedAs).
 *
 * Such a row may be another's: one the bank holds or has paid, or a colleague's
 * who is paid some other way (runsPaidAnotherWayToo). And money of the amount
 * that has come in since, and that nobody has booked, may be the payment sent
 * back. So there have to be more rows than those can account for.
 */
export async function paymentsWithOwnDebit(
  supabase: SupabaseClient,
  companyId: string,
  asked: readonly Pick<PaymentOrderRow, 'amount' | 'requested_execution_date' | 'salary_run_id'>[],
): Promise<ReadonlySet<string>> {
  if (asked.length === 0 || asked.length > MOST_ASKED) return new Set()
  const amounts = [...new Set(asked.map((order) => roundOre(Number(order.amount))))]
  // A payment made for some days before the first can have the same rows.
  const since = addDaysIso(asked.map((order) => order.requested_execution_date).sort()[0]!, -(DEBIT_WINDOW_DAYS_BEFORE + DEBIT_WINDOW_DAYS_AFTER))
  const read = await supabase
    .from('transactions')
    .select(
      'id, amount, currency, date, value_date, cash_account_id, description, original_description, reference, counterparty_iban, counterparty_account, end_to_end_id, is_ignored, is_business',
    )
    .eq('company_id', companyId)
    .in('amount', amounts.flatMap((amount) => [-amount, amount]))
    .gte('date', since)
    .limit(MOST_READ)
  if (read.error) throw read.error
  const isDebit = (row: BankRow) => Number(row.amount) < 0
  if (!read.data.some(isDebit) || read.data.length === MOST_READ) return new Set()

  const rowIds = read.data.map((row) => row.id)
  const [alike, linked, bookings, sharedRuns] = await Promise.all([
    supabase
      .from('payment_orders')
      .select(
        'id, purpose, salary_run_id, counter_account, amount, currency, cash_account_id, end_to_end_id, provider_payment_id, requested_execution_date, run:salary_runs!fk_payment_orders_salary_run(salary_entry_id)',
      )
      .eq('company_id', companyId)
      .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES, 'executed'])
      .is('matched_transaction_id', null)
      .in('amount', amounts)
      .gte('requested_execution_date', since)
      .limit(MOST_READ),
    readInSlices<{ matched_transaction_id: string }>(rowIds, (slice) =>
      supabase.from('payment_orders').select('matched_transaction_id').eq('company_id', companyId).in('matched_transaction_id', slice),
    ),
    readRowBookings(supabase, companyId, rowIds),
    runsPaidAnotherWayToo(supabase, companyId, [...new Set(asked.flatMap((order) => order.salary_run_id ?? []))]),
  ])
  if (alike.error) throw alike.error
  if (linked.error) throw linked.error
  if (alike.data.length === MOST_READ) return new Set()

  // A reconnect can leave one bank account on two rows: the debit on the one, the payment on the other.
  const accounts = await readPhysicalKeys(supabase, companyId, [...alike.data, ...read.data].map((one) => one.cash_account_id))
  const onAccount = <T extends { cash_account_id: string | null }>(one: T): T => ({ ...one, cash_account_id: accounts.get(one.cash_account_id ?? '') ?? one.cash_account_id })
  const rows = (read.data as BankRow[]).map(onAccount)
  const isSetAside = (row: BankRow) => row.is_ignored || row.is_business === false
  const linkedRows = new Set(linked.data.map((order) => order.matched_transaction_id))
  const orders = (alike.data as DebitedOrder[]).map(onAccount)
  // The payment the bank itself names on a row: the row is its debit and no other's, whatever a person has made of it.
  const namedOn = new Map(rows.map((row) => [row.id, orders.filter((order) => carriesIdOf(debitOfTransaction(row), order))]))
  const isDebitOf = (order: DebitedOrder, row: BankRow): boolean => {
    if (!equalOre(-Number(row.amount), Number(order.amount))) return false
    const named = namedOn.get(row.id) ?? []
    if (named.length > 0) return named.includes(order)
    if (isSetAside(row) || linkedRows.has(row.id) || sharedRuns.has(order.salary_run_id ?? '')) return false
    return isBookedAs(order, bookings.get(row.id) ?? []) && canBeDebitOf(debitOfTransaction(row), order)
  }
  const debits = orders.map((order) => ({ id: order.id, rows: rows.filter((row) => isDebitOf(order, row)) }))
  const cameIn = rows.filter((row) => !isDebit(row) && !isSetAside(row) && !bookings.has(row.id))
  return new Set(
    debits.flatMap(({ id, rows: own }) => {
      const others = debits.filter((other) => other.id !== id && other.rows.some((row) => own.includes(row)))
      const sentBack = cameIn.filter((credit) =>
        own.some((row) => equalOre(-Number(row.amount), Number(credit.amount)) && row.date <= credit.date && row.cash_account_id === credit.cash_account_id),
      )
      return own.length > others.length + sentBack.length ? [id] : []
    }),
  )
}
