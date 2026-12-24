/**
 * Which payments have left the account, by the bank rows alone: for a payment
 * whose bank has not said what became of it (unheard-payments.ts). Most debits
 * move their order on by themselves (auto-settle.ts); the ones read here name
 * theirs too poorly for that. Nothing is written, booked or matched.
 *
 * A payment counts as paid only when nothing speaks against it: one that never
 * left and is taken for paid is one nobody asks for again.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isBasOtherDebtAccount } from '@/lib/bookkeeping/result-account-ranges'
import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'
import { readPhysicalKeys } from '@/lib/cash-accounts/twins'
import { DEBIT_WINDOW_DAYS_AFTER, DEBIT_WINDOW_DAYS_BEFORE } from '@/lib/dates/debit-window'
import { addDaysIso } from '@/lib/dates/iso'
import { equalOre, roundOre } from '@/lib/money'
import { readRejectedSupplierInvoices } from '@/lib/reconciliation/rejected-pairs'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK, readInSlices } from '@/lib/supabase/read-in-slices'
import { isSkatteverketSideAccount } from '@/lib/transactions/skattekonto-tax-accounts'
import { chunk } from '@/lib/utils'
import type { Transaction } from '@/types'
import { canBeDebitOf, carriesIdOf, debitOfTransaction, orderDebitAmount, type DebitRow } from './debit-match'
import { MOST_ROWS, payKey } from './salary-looks-paid'
import type { PaymentOrderRow } from './types'

/** Far more payments than a company has unheard at once: of more, none is looked for. */
const MOST_ASKED = 5 * ID_READ_CHUNK

type RunEntry = { salary_entry_id: string | null }

/** A payment order, as far as a bank row can be its debit. */
export type DebitedOrder = Pick<
  PaymentOrderRow,
  | 'id'
  | 'purpose'
  | 'supplier_invoice_id'
  | 'salary_run_id'
  | 'employee_id'
  | 'counter_account'
  | 'amount'
  | 'currency'
  | 'fx_total_amount'
  | 'debtor_snapshot'
  | 'cash_account_id'
  | 'end_to_end_id'
  | 'requested_execution_date'
  | 'matched_transaction_id'
> & {
  /** The run of a salary, for its verifikat: PostgREST answers one, the client's types say a list. */
  run: RunEntry | RunEntry[] | null
}

export const DEBITED_ORDER_COLUMNS =
  'id, purpose, supplier_invoice_id, salary_run_id, employee_id, counter_account, amount, currency, fx_total_amount, debtor_snapshot, cash_account_id, end_to_end_id, requested_execution_date, matched_transaction_id, run:salary_runs!fk_payment_orders_salary_run(salary_entry_id)'

type BankRow = DebitRow & Pick<Transaction, 'id' | 'invoice_id' | 'supplier_invoice_id' | 'is_ignored' | 'is_business'>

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

/** Whether a booked row is booked as what the payment pays: on its run's verifikat, its invoice, or an account a person books such a payment on. */
function isBookedAs(order: DebitedOrder, row: BankRow, bookings: readonly RowBooking[]): boolean {
  const isOn = (is: (account: string) => boolean) => bookings.some(({ accounts }) => accounts.some(is))
  switch (order.purpose) {
    case 'salary':
      return [order.run ?? []].flat().some((run) => bookings.some(({ journal_entry_id }) => journal_entry_id === run.salary_entry_id))
    case 'supplier_invoice':
      // A debt, never a cost: a purchase of the same amount is booked as one.
      return Boolean(row.supplier_invoice_id) || isOn((account) => isSupplierDebtAccount(account) || isBasOtherDebtAccount(account))
    case 'skattekonto':
      return isOn(isSkatteverketSideAccount)
    case 'expense_payout':
      return isOn(isBasOtherDebtAccount)
    case 'manual':
      return !order.counter_account || isOn((account) => account === order.counter_account)
  }
}

/**
 * The ids of those that have a debit of their own however the debits are
 * shared out. A debit is of one payment, so where those that can have some of
 * them are more than the debits, nobody can say which of them is without.
 */
function withDebitsOfTheirOwn(debitsOf: ReadonlyMap<string, readonly BankRow[]>): Set<string> {
  const holders = new Map<BankRow, string>()
  /** The debits that are too few for those that can have them. */
  const short = new Set<BankRow>()
  /** Gives one a free debit, or one whose holder can have another instead. */
  const give = (id: string, asked: Set<BankRow>): boolean => {
    const debits = debitsOf.get(id)!
    const debit =
      debits.find((row) => !holders.has(row)) ??
      debits.find((row) => !short.has(row) && !asked.has(row) && give(holders.get(row)!, asked.add(row)))
    if (debit) holders.set(debit, id)
    return Boolean(debit)
  }
  for (const id of debitsOf.keys()) {
    const asked = new Set<BankRow>()
    if (!give(id, asked)) for (const row of asked) short.add(row)
  }
  return new Set([...holders].flatMap(([row, id]) => (short.has(row) ? [] : [id])))
}

/**
 * Of the payments `asked` about, those whose own debit stands among the bank
 * rows, by id: a row that names the payment, or one that can be its debit
 * (canBeDebitOf), that is open or booked as what it pays, and that nobody has
 * turned down for its invoice.
 *
 * Each of the others that can have the same rows needs a row of its own then:
 * the payments that `mayHaveLeft` (those asked about among them), those the
 * bank has confirmed, a colleague's pay on the same run that has no payment
 * here, for it is paid some other way, and money of the amount that has come
 * in since and that nobody has booked, for it may be the payment sent back.
 */
export async function paymentsWithOwnDebit(
  supabase: SupabaseClient,
  companyId: string,
  asked: readonly DebitedOrder[],
  mayHaveLeft: readonly DebitedOrder[],
): Promise<ReadonlySet<string>> {
  if (asked.length === 0 || asked.length > MOST_ASKED) return new Set()
  const amountOf = (order: DebitedOrder) => orderDebitAmount(order).amount
  const amounts = new Set(asked.map(amountOf))
  // The amounts go in the URL, in slices, as ids do.
  const readByAmount = async <Row>(read: (slice: number[]) => Promise<Row[]>): Promise<Row[]> =>
    (await Promise.all(chunk([...amounts], ID_READ_CHUNK).map(read))).flat()
  // A payment made for just before the first can have the same rows, and has its own from the day before it.
  const since = addDaysIso(asked.map((order) => order.requested_execution_date).sort()[0]!, -(DEBIT_WINDOW_DAYS_BEFORE + DEBIT_WINDOW_DAYS_AFTER))
  const rows = await readByAmount((slice) =>
    fetchAllRows<BankRow>(
      ({ from, to }) =>
        supabase
          .from('transactions')
          .select(
            'id, amount, currency, date, value_date, cash_account_id, description, original_description, reference, counterparty_iban, counterparty_account, end_to_end_id, invoice_id, supplier_invoice_id, is_ignored, is_business',
          )
          .eq('company_id', companyId)
          .in('amount', slice.flatMap((amount) => [-amount, amount]))
          .gte('date', addDaysIso(since, -DEBIT_WINDOW_DAYS_BEFORE))
          .order('id', { ascending: true })
          .range(from, to),
      { maxRows: MOST_ROWS },
    ),
  )
  if (!rows.some((row) => Number(row.amount) < 0)) return new Set()

  const rowIds = rows.map((row) => row.id)
  const [confirmed, linked, pays, bookings, turnedDown] = await Promise.all([
    readByAmount((slice) =>
      fetchAllRows<DebitedOrder>(
        ({ from, to }) =>
          supabase
            .from('payment_orders')
            .select(DEBITED_ORDER_COLUMNS)
            .eq('company_id', companyId)
            .eq('status', 'executed')
            .or(`amount.in.(${slice}),fx_total_amount.in.(${slice})`)
            .gte('requested_execution_date', since)
            .order('id', { ascending: true })
            .range(from, to),
        { maxRows: MOST_ROWS },
      ),
    ),
    // A debit of a payment that is told its own is that one's, however long before it was to be made.
    readInSlices<{ matched_transaction_id: string }>(rowIds, (slice) =>
      supabase.from('payment_orders').select('matched_transaction_id').eq('company_id', companyId).in('matched_transaction_id', slice),
    ),
    asked.some((order) => order.salary_run_id)
      ? readByAmount((slice) =>
          fetchAllRows<{ id: string; salary_run_id: string; employee_id: string; net_salary: number | string }>(
            ({ from, to }) =>
              supabase
                .from('salary_run_employees')
                .select('id, salary_run_id, employee_id, net_salary')
                .eq('company_id', companyId)
                .in('net_salary', slice)
                .order('id', { ascending: true })
                .range(from, to),
            { maxRows: MOST_ROWS },
          ),
        )
      : [],
    readRowBookings(supabase, companyId, rowIds),
    readRejectedSupplierInvoices(supabase, companyId, asked.some((order) => order.supplier_invoice_id) ? rowIds : []),
  ])
  if (linked.error) throw linked.error
  // Cut short, a read cannot say whose the rows are.
  if ([rows, confirmed, pays].some((read) => read.length >= MOST_ROWS)) return new Set()

  const paidHere = new Set([...mayHaveLeft, ...confirmed].map(payKey))
  const colleagues = pays.flatMap((pay): DebitedOrder[] => {
    const like = asked.find((order) => order.salary_run_id === pay.salary_run_id && equalOre(amountOf(order), Number(pay.net_salary)))
    return like && !paidHere.has(payKey(pay)) ? [{ ...like, id: pay.id, end_to_end_id: pay.id }] : []
  })
  const matched = new Set(linked.data.map((order) => order.matched_transaction_id))
  const payments = [...mayHaveLeft, ...confirmed.filter((order) => !order.matched_transaction_id), ...colleagues]

  // A reconnect can leave one bank account on two rows: the debit on the one, the payment on the other.
  const accounts = await readPhysicalKeys(supabase, companyId, [...payments, ...rows].map((one) => one.cash_account_id))
  const onAccount = <T extends { cash_account_id: string | null }>(one: T): T => ({ ...one, cash_account_id: accounts.get(one.cash_account_id ?? '') ?? one.cash_account_id })
  const isSetAside = (row: BankRow) => row.is_ignored || row.is_business === false
  const isDebitOf = (order: DebitedOrder, row: BankRow): boolean => {
    const debit = debitOfTransaction(row)
    // Whatever a person has made of the row.
    if (carriesIdOf(debit, order)) return true
    if (isSetAside(row) || matched.has(row.id)) return false
    if (row.supplier_invoice_id && row.supplier_invoice_id !== order.supplier_invoice_id) return false
    if (order.supplier_invoice_id && turnedDown.get(row.id)?.has(order.supplier_invoice_id)) return false
    const booked = bookings.get(row.id)
    return canBeDebitOf(debit, order) && (!booked || isBookedAs(order, row, booked))
  }
  const byAmount = new Map<number, BankRow[]>()
  for (const row of rows.map(onAccount)) {
    const amount = roundOre(Number(row.amount))
    byAmount.set(amount, [...(byAmount.get(amount) ?? []), row])
  }
  const debitsOf = new Map(payments.map(onAccount).map((order) => [order.id, (byAmount.get(-amountOf(order)) ?? []).filter((row) => isDebitOf(order, row))]))
  const theirs = [...new Set([...debitsOf.values()].flat())]
  for (const credit of [...amounts].flatMap((amount) => byAmount.get(amount) ?? [])) {
    if (isSetAside(credit) || credit.invoice_id || credit.supplier_invoice_id || bookings.has(credit.id)) continue
    const isSentBack = (row: BankRow) => equalOre(-Number(row.amount), Number(credit.amount)) && row.date <= credit.date && row.cash_account_id === credit.cash_account_id
    debitsOf.set(credit.id, theirs.filter(isSentBack))
  }
  const own = withDebitsOfTheirOwn(debitsOf)
  return new Set(asked.flatMap(({ id }) => (own.has(id) ? [id] : [])))
}
