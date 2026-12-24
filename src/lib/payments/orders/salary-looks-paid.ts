/**
 * Which salaries look paid already, said before anyone signs their payment.
 *
 * A salary payment waits for its BankID until a person signs or cancels it.
 * When the salary leaves the bank another way meanwhile (a payment file, a
 * transfer made in the online bank), nothing takes the payment away: a
 * supplier payment ends with its invoice (unpayableOrders in release.ts), and
 * a salary has no invoice whose open amount says stop. Signed then, the
 * employee is paid twice.
 *
 * Every door a salary is signed at therefore says, by name and amount, what
 * speaks for it having left: Betalningar and its sign dialog, a signing link,
 * and Betala via banken on the run. Said, never refused: a company may mark
 * its run paid minutes before it makes the payment, and only the person knows.
 */
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { debitInExecutionWindow } from '@/lib/dates/debit-window'
import { addDaysIso, daysBetweenIso, todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { equalOre, roundOre } from '@/lib/money'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK, readInSlices } from '@/lib/supabase/read-in-slices'
import { getLinkedJournalEntryIds, type EmbeddedVoucherLink } from '@/lib/transactions/is-booked'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/transactions/salary-run-payouts'
import { chunk } from '@/lib/utils'
import type { PaymentOrderRow } from './types'

const log = createLogger('salary-looks-paid')

/**
 * One reason a salary looks paid already, the strongest first where there are
 * several. bank_row: a bank row of exactly its amount left the account around
 * payday, or around the payment's own day, on `date`; said also when the amount
 * has come in again since, which is no proof that the bank sent it back.
 * run_paid: its salary run is marked paid (booking a run marks it).
 * payment_file: a payment file was made for the run on `date`.
 */
export type SalaryPaidSign = { code: 'bank_row'; date: string } | { code: 'run_paid' } | { code: 'payment_file'; date: string }

/**
 * A salary payment as the check reads it: an order, or one the preview would
 * make (its id is then the employee's). Without a cash account any of the
 * company's may have paid it: a payment one bank refused is often made again
 * from another.
 */
export type SalaryPayment = Pick<PaymentOrderRow, 'id' | 'salary_run_id' | 'employee_id' | 'requested_execution_date' | 'created_at'> & {
  cash_account_id: string | null
  amount: number | string
}

export interface SalaryLooksPaid {
  signs: SalaryPaidSign[]
  /**
   * The bank shows that the pay has left (hasLeft). Only then is nobody asked
   * to sign it any more (Att göra, unsigned-payments.ts). The other signs are
   * said and settle nothing, for a salary nobody signed must not go quiet:
   * booking a run marks it paid by itself, whatever its payments wait for, and
   * a file is older than the payment, whose maker confirmed that the pay had
   * not left (create_salary_payment_orders, p_confirmed_unpaid).
   */
  settled: boolean
}

/** A run in one of these is marked paid: by hand, by its bank payments, or by being booked. */
const PAID_RUN_STATUSES: ReadonlySet<string> = new Set(['paid', 'booked', 'corrected'])

/** A payment in one of these is paid by the bank, or is on its day: its debit is its own. */
const PAYING_STATUSES: ReadonlySet<string> = new Set(['accepted', 'executed'])

/** Far more rows of a hundred salaries' exact amounts than a company has: where a read stops, never a rule. */
const MOST_ROWS = 2_000

interface RunRow {
  id: string
  status: string
  payment_date: string
  payment_file_generated_at: string | null
  salary_entry_id: string | null
}

interface BankRow {
  id: string
  date: string
  value_date: string | null
  amount: number | string
  currency: string | null
  cash_account_id: string | null
  journal_entry_id: string | null
  transaction_voucher_links?: EmbeddedVoucherLink[] | null
  is_ignored: boolean
}

type RunPayday = Pick<RunRow, 'payment_date'>

type OrderOfAmount = Pick<PaymentOrderRow, 'id' | 'status' | 'cash_account_id' | 'requested_execution_date' | 'matched_transaction_id' | 'salary_run_id' | 'employee_id'> & {
  amount: number | string
  /** The run of a salary, for its payday: PostgREST answers one, the client's types say a list. */
  run?: RunPayday | RunPayday[] | null
}

interface Asked {
  salary: SalaryPayment
  run: RunRow
}

/** What the bank says around the days the salaries are due. */
interface BankAround {
  /** Money out that may be one of the salaries (mayPay), and that no payment made here accounts for. */
  debits: BankRow[]
  /** Which of them are open: booked on nothing, and not private (lib/transactions/unbooked.ts). */
  open: ReadonlySet<string>
  /** Money in of the same amounts: a transfer the bank sent back. */
  returns: BankRow[]
  /** The company's salary payments of the same amounts, less the pays whose debit is known. */
  unpaid: OrderOfAmount[]
}

const NOTHING_AROUND: BankAround = { debits: [], open: new Set(), returns: [], unpaid: [] }

const daysApart = (a: string, b: string) => Math.abs(daysBetweenIso(a, b))
const around = (date: string, ...days: string[]) => days.some((day) => daysApart(date, day) <= SALARY_PAYOUT_WINDOW_DAYS)
/** The row nearest a day, the earlier of two as near: one answer in whatever order the rows are read. */
const nearest = (rows: readonly BankRow[], day: string): BankRow | undefined =>
  [...rows].sort((a, b) => daysApart(a.date, day) - daysApart(b.date, day) || a.date.localeCompare(b.date))[0]
const sameAmount = (a: { amount: number | string }, b: { amount: number | string }) => equalOre(Math.abs(Number(a.amount)), Math.abs(Number(b.amount)))
/** One employee's pay on one run, whichever payment of it. */
export const payKey = (of: Pick<SalaryPayment, 'salary_run_id' | 'employee_id'>) => `${of.salary_run_id}:${of.employee_id}`

/**
 * What speaks for each salary having left the bank already, by payment id;
 * only the payments something speaks for are in the answer. Payments that are
 * no salary are passed over, and without a salary nothing is read. Throws when
 * the runs cannot be read: every caller leaves the reasons out then, never the
 * payment. Unread bank rows cost only what they would have said.
 */
export async function salariesLookingPaid(
  supabase: SupabaseDataClient,
  companyId: string,
  payments: readonly SalaryPayment[],
): Promise<Map<string, SalaryLooksPaid>> {
  const answer = new Map<string, SalaryLooksPaid>()
  const salaries = payments.filter((p): p is SalaryPayment & { salary_run_id: string } => Boolean(p.salary_run_id))
  if (salaries.length === 0) return answer

  const { data, error } = await readInSlices<RunRow>([...new Set(salaries.map((s) => s.salary_run_id))], (slice) =>
    supabase.from('salary_runs').select('id, status, payment_date, payment_file_generated_at, salary_entry_id').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw error
  const runs = new Map(data.map((run) => [run.id, run]))
  const asked = salaries.flatMap((salary): Asked[] => {
    const run = runs.get(salary.salary_run_id)
    return run ? [{ salary, run }] : []
  })
  const bank = await readBankAround(supabase, companyId, asked).catch((err: unknown) => {
    log.warn('bank rows around payday not read', { companyId, reason: (err as { message?: string })?.message })
    return NOTHING_AROUND
  })

  for (const { salary, run } of asked) {
    const left = bank.debits.filter((debit) => mayPay(debit, salary, run))
    const said = nearest(left, run.payment_date)
    const signs: SalaryPaidSign[] = [
      ...(said ? [{ code: 'bank_row' as const, date: said.date }] : []),
      ...(PAID_RUN_STATUSES.has(run.status) ? [{ code: 'run_paid' as const }] : []),
      ...(run.payment_file_generated_at ? [{ code: 'payment_file' as const, date: todayIsoStockholm(new Date(run.payment_file_generated_at)) }] : []),
    ]
    if (signs.length > 0) answer.set(salary.id, { signs, settled: hasLeft(salary, run, left, bank) })
  }
  return answer
}

/**
 * The payments whose salary has left the bank (settled), by id: Att göra asks
 * for none of them. None when that cannot be read: a salary nobody signed is
 * asked for once too often rather than never.
 */
export async function salariesThatLeft(supabase: SupabaseDataClient, companyId: string, payments: readonly SalaryPayment[]): Promise<ReadonlySet<string>> {
  try {
    return new Set([...(await salariesLookingPaid(supabase, companyId, payments))].flatMap(([id, { settled }]) => (settled ? [id] : [])))
  } catch (err) {
    log.warn('salaries that look paid not read: every one is asked for', { companyId, reason: (err as { message?: string })?.message })
    return new Set()
  }
}

/**
 * The bank rows that may be the salaries, and, only when there are any, what
 * tells whose they are: what has come back since, which of them are open, and
 * the company's payments of the same amounts.
 */
async function readBankAround(supabase: SupabaseDataClient, companyId: string, asked: readonly Asked[]): Promise<BankAround> {
  const days = asked.flatMap(({ salary, run }) => [run.payment_date, salary.requested_execution_date]).sort()
  if (days.length === 0) return NOTHING_AROUND
  // As many salaries as a company has unsigned: their amounts go in slices, as ids do.
  const amounts = chunk([...new Set(asked.map(({ salary }) => roundOre(Number(salary.amount))))], ID_READ_CHUNK)
  const rowsOf = async (sign: 1 | -1, first: string, last: string): Promise<BankRow[]> => {
    const rows = await Promise.all(
      amounts.map((slice) =>
        fetchAllRows<BankRow>(
          ({ from, to }) =>
            supabase
              .from('transactions')
              .select('id, date, value_date, amount, currency, cash_account_id, journal_entry_id, is_ignored, transaction_voucher_links(journal_entry_id, role)')
              .eq('company_id', companyId)
              .in('amount', slice.map((amount) => sign * amount))
              .gte('date', first)
              .lte('date', last)
              .is('invoice_id', null)
              .is('supplier_invoice_id', null)
              .order('id', { ascending: true })
              .range(from, to),
          { maxRows: MOST_ROWS },
        ),
      ),
    )
    return rows.flat().filter((row) => isLedgerCurrency(row.currency))
  }

  const out = await rowsOf(-1, addDaysIso(days[0]!, -SALARY_PAYOUT_WINDOW_DAYS), addDaysIso(days.at(-1)!, SALARY_PAYOUT_WINDOW_DAYS))
  const debits = out.filter((row) => !row.is_ignored && asked.some(({ salary, run }) => mayPay(row, salary, run)))
  if (debits.length === 0) return NOTHING_AROUND

  const [returns, open, orders] = await Promise.all([
    // To this day: money may come back later than a payout may leave.
    rowsOf(1, debits.map((row) => row.date).sort()[0]!, todayIsoStockholm()),
    readInSlices<{ id: string }>(debits.map((row) => row.id), (slice) => supabase.from('open_bank_rows').select('id').eq('company_id', companyId).in('id', slice)),
    Promise.all(
      amounts.map((slice) =>
        fetchAllRows<OrderOfAmount>(
          ({ from, to }) =>
            supabase
              .from('payment_orders')
              .select(
                'id, status, amount, cash_account_id, requested_execution_date, matched_transaction_id, salary_run_id, employee_id, run:salary_runs!fk_payment_orders_salary_run(payment_date)',
              )
              .eq('company_id', companyId)
              .in('amount', slice)
              .order('id', { ascending: true })
              .range(from, to),
          { maxRows: MOST_ROWS },
        ),
      ),
    ),
  ])
  if (open.error) throw open.error
  return { ...withoutPaymentsDebits(debits, orders.flat()), open: new Set(open.data.map((row) => row.id)), returns }
}

/** The rows left when every payment the bank paid has taken its debit (the row it was matched to, else one of its amount on its account and day), and the salary payments of the pays that have none. */
function withoutPaymentsDebits(debits: readonly BankRow[], orders: readonly OrderOfAmount[]): Pick<BankAround, 'debits' | 'unpaid'> {
  const taken = new Set(orders.flatMap((order) => (order.matched_transaction_id ? [order.matched_transaction_id] : [])))
  const debited = new Set(orders.filter((order) => order.matched_transaction_id).map(payKey))
  for (const order of orders) {
    if (order.matched_transaction_id || !PAYING_STATUSES.has(order.status)) continue
    const own = nearest(
      debits.filter((debit) => !taken.has(debit.id) && leftFrom(order, debit) && sameAmount(debit, order) && debitInExecutionWindow(debit, order)),
      order.requested_execution_date,
    )
    if (!own) continue
    taken.add(own.id)
    debited.add(payKey(order))
  }
  return {
    debits: debits.filter((debit) => !taken.has(debit.id)),
    unpaid: orders.filter((order) => order.salary_run_id && !debited.has(payKey(order))),
  }
}

/** Whether the row left the payment's account, where both are known. On another one it may be the transfer that brings the money for the salary here. */
function leftFrom(payment: Pick<SalaryPayment, 'cash_account_id'>, debit: BankRow): boolean {
  return debit.cash_account_id === null || payment.cash_account_id === null || debit.cash_account_id === payment.cash_account_id
}

/** Whether a bank row may be this salary's payout: its amount, from its account, around its payday or the day its payment asks for. */
function mayPay(debit: BankRow, salary: SalaryPayment, run: RunRow): boolean {
  return sameAmount(debit, salary) && leftFrom(salary, debit) && around(debit.date, run.payment_date, salary.requested_execution_date)
}

/**
 * Whether the bank shows that this salary has left: it, and every other salary
 * of its amount that one of the rows may have paid, has a row of its own. A
 * row counts around payday alone (around the later day a payment may ask for,
 * it is as likely the next month's pay), from the day the payment was made (an
 * earlier one is last month's pay sent late, or the transfer that came back and
 * was why the payment was made), booked on nothing or by the run itself, and
 * less what has come back since.
 */
function hasLeft(salary: SalaryPayment, run: RunRow, left: readonly BankRow[], { open, returns, unpaid }: BankAround): boolean {
  const made = todayIsoStockholm(new Date(salary.created_at))
  const onRun = (debit: BankRow) => getLinkedJournalEntryIds(debit).some((entryId) => entryId === run.salary_entry_id)
  const rows = left.filter((debit) => debit.date >= made && around(debit.date, run.payment_date) && (open.has(debit.id) || onRun(debit)))
  const cameBack = returns.filter((row) => sameAmount(row, salary) && rows.some((debit) => row.date >= debit.date))
  const others = unpaid.filter((order) => {
    const days = [order.requested_execution_date, ...[order.run ?? []].flat().map(({ payment_date }) => payment_date)]
    return sameAmount(order, salary) && (order.salary_run_id === run.id || rows.some((debit) => around(debit.date, ...days)))
  })
  return rows.length - cameBack.length >= new Set([salary, ...others].map(payKey)).size
}
