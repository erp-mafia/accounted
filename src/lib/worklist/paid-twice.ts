/**
 * Payments that seem to have left the account twice.
 *
 * A payment the bank holds and an order cancelled here without the bank's word
 * that it ended it: when its signing had finished, whether that reached us or
 * not, the bank pays it. What it pays is free again meanwhile, so it is paid
 * once more, and both leave the account. So with a payment left at the bank
 * unsigned whose order was signed again (left_unsigned). No debit is matched
 * to a cancelled order (debit-match.ts), so the second one is an open bank row
 * that looks like a salary or an invoice to book, and booking it doubles the
 * cost.
 *
 * The company is told in Att göra (payment_paid_twice), derived here on every
 * read, so a debit that arrived long ago is told about too. Nothing is
 * written: no bank row is booked, matched or ignored.
 *
 * A row is told of for being one too many, never for fitting a cancelled
 * order: each debit is given a payment of its own that it can be the debit of,
 * where what was made again is one payment, and the ones left over are too
 * many. So two equal salaries on one day are two debits of two payments, and a
 * standing amount is another month's payment. Which of two alike rows is the
 * extra one is only a guess, so it is an open one for as long as there is one,
 * whichever was booked as the payment. A row booked as money to get back is
 * the extra one dealt with, and an ignored or private row is not counted.
 *
 * A payment the bank itself refused or cancelled never left, and is not looked
 * for. Whether we saw the signing finish is not asked: the outcome of a BankID
 * can fail to reach us, and the two debits say that it was signed.
 */

import { isBasClaimAccount, OWNER_SETTLEMENT_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { readPhysicalKeys } from '@/lib/cash-accounts/twins'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/dates/debit-window'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { equalOre } from '@/lib/money'
import {
  debitCarriesReference,
  debitLinkEvidence,
  debitNamesPayeeInFull,
  debitOfTransaction,
  findOrderForDebit,
  isBankFeedDebit,
  orderDebitAmount,
  type DebitLinkCandidate,
  type OrderDebit,
} from '@/lib/payments/orders/debit-match'
import { readRowBookings } from '@/lib/payments/orders/own-debits'
import { BANK_HELD_PAYMENT_ORDER_STATUSES, isCancelledWithoutTheBank, PAYMENT_ORDER_STATUSES, type PaymentOrderStatus } from '@/lib/payments/orders/status'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { paymentOrderPayeeKey } from '@/lib/payments/payee-change'
import type { EffectiveNetInput } from '@/lib/salary/payment/effective-net'
import { likelyPayableAmounts, loadCorrectionPaidBefore, type PayableRunRef } from '@/lib/salary/payment/payable'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { Transaction } from '@/types'
import type { PaymentPaidTwiceDue } from './types'

/** A payment order as it is compared here, with the utlägg it pays. */
type PaidTwiceOrder = DebitLinkCandidate &
  Pick<
    PaymentOrderRow,
    'salary_run_id' | 'employee_id' | 'payee_type' | 'payee_clearing' | 'counter_account' | 'provider_status' | 'created_at'
  > & {
    claims?: ReadonlyArray<{ expense_claim_id: string }> | null
    /** Of a payment left at the bank unsigned: the order it was made for (withLeftUnsigned). */
    left_by?: string
  }

/** What a salary run pays one employee, whichever way it is paid. */
interface RunSalary {
  salary_run_id: string
  employee_id: string
  /** It pays one of them. More than one while nobody has said what they had got before a correction. */
  amounts: readonly number[]
  payment_date: string
}

type BankRow = Pick<
  Transaction,
  | 'id'
  | 'amount'
  | 'currency'
  | 'date'
  | 'value_date'
  | 'cash_account_id'
  | 'description'
  | 'original_description'
  | 'merchant_name'
  | 'reference'
  | 'counterparty_iban'
  | 'counterparty_account'
  | 'end_to_end_id'
  | 'import_source'
  | 'supplier_invoice_id'
  | 'is_ignored'
  | 'is_business'
>

/**
 * Whether an order was made in place of one cancelled here: after it, to pay
 * the same invoice, the same employee's salary or the same utlägg. Where one
 * of them says nothing of the kind (a transfer, a payment to the tax account),
 * it is the same amount to the same account with the same reference, for a day
 * too near to be the next of a standing one: a transfer can be made every
 * week, a payment to the tax account every month. An order that left a payment
 * at the bank is signed again in place of that one, also with more tax added.
 */
function isInPlaceOf(order: PaidTwiceOrder, gone: PaidTwiceOrder): boolean {
  if (order.created_at <= gone.created_at) return false
  if (gone.left_by && gone.left_by === (order.left_by ?? order.id)) return true
  if (order.supplier_invoice_id && gone.supplier_invoice_id) return order.supplier_invoice_id === gone.supplier_invoice_id
  if (order.salary_run_id && gone.salary_run_id) return order.salary_run_id === gone.salary_run_id && order.employee_id === gone.employee_id
  if (order.claims?.length && gone.claims?.length) {
    const paid = new Set(gone.claims.map((claim) => claim.expense_claim_id))
    return order.claims.some((claim) => paid.has(claim.expense_claim_id))
  }
  const [first, second] = [orderDebitAmount(gone), orderDebitAmount(order)]
  return (
    paymentOrderPayeeKey(order) === paymentOrderPayeeKey(gone) &&
    equalOre(first.amount, second.amount) &&
    first.currency === second.currency &&
    order.reference === gone.reference &&
    Math.abs(daysBetweenIso(gone.requested_execution_date, order.requested_execution_date)) <
      (order.purpose === 'skattekonto' ? 21 : 7)
  )
}

/** From this tie on the debit is the payee's and nobody's who shares a part of their name. */
const NAMED = 4

/**
 * How strongly a debit is tied to an order, or -1 when it cannot be the
 * order's: by its end-to-end id, by the payee, by a part of the payee's name
 * (people share a surname), or by nothing but amount, account and day, and in
 * each of them more when it carries the order's reference. The matcher's own
 * rules (debit-match.ts), read as if the order were open and paid an invoice,
 * the kind it asks only amount, account and day of: a debit fits a cancelled
 * order as it would have fitted it uncancelled.
 */
function tieOf(debit: OrderDebit, order: PaidTwiceOrder, accounts: ReadonlyMap<string, string>): number {
  const open = {
    ...order,
    cash_account_id: accounts.get(order.cash_account_id) ?? order.cash_account_id,
    status: 'executed' as const,
    supplier_invoice_id: order.id,
    supplier_invoice_payment_id: null,
  }
  if (!findOrderForDebit(debit, [open])) return -1
  const evidence = debitLinkEvidence(debit, order)
  const payee = evidence === 'payee' ? (debitNamesPayeeInFull(debit, order) ? NAMED : 2) : 0
  return (evidence === 'end_to_end_id' ? 6 : payee) + Number(debitCarriesReference(debit, order.reference))
}

/** What a debit can be for: an order, or a salary that has no order here. */
type Payment = PaidTwiceOrder | RunSalary

/** A bank row and what it can be the debit of. */
interface DebitRead {
  row: BankRow
  /** The orders it is tied to the strongest, and that no other row is tied to more. */
  orders: readonly PaidTwiceOrder[]
  /** The payments it can be, what was made again counted once: an order cancelled here is paid by the one made in its place. */
  payments: readonly Payment[]
  /** Those of its orders that were cancelled here and made again: why it can be one too many. */
  cancelled: readonly PaidTwiceOrder[]
  /**
   * What the bank writes of it. A payment made twice is written the same way
   * twice, but for the words that hold a number: they can be its own for each
   * payment. A row that says something else is a purchase, or a colleague's salary.
   */
  written: string
}

/**
 * Gives a debit one of the payments it can be. A debit that holds it moves to
 * another of its own when it can, so one is refused only when the debits are
 * more than the payments.
 */
function give(
  debit: DebitRead,
  paymentsOf: (debit: DebitRead) => readonly Payment[],
  given: Map<Payment, DebitRead>,
  asked = new Set<Payment>(),
): boolean {
  return paymentsOf(debit).some((payment) => {
    if (asked.has(payment)) return false
    asked.add(payment)
    const holder = given.get(payment)
    if (holder && !give(holder, paymentsOf, given, asked)) return false
    given.set(payment, debit)
    return true
  })
}

interface Books {
  /** The orders cancelled here without the bank's word, and those the bank holds or has carried out. */
  orders: readonly PaidTwiceOrder[]
  /** What was made in place of each order that was cancelled and made again, the first one first. */
  again: ReadonlyMap<PaidTwiceOrder, readonly PaidTwiceOrder[]>
  /** What the salary runs pay. */
  salaries: readonly RunSalary[]
  /** Every debit of the bank feeds that can be of any of them. */
  debits: readonly BankRow[]
  /** The ones a person has still to book. */
  open: ReadonlySet<string>
  /** The accounts of the ones booked as money to get back; any other is booked as a payment. */
  claimed: ReadonlyMap<string, readonly string[]>
  /** The bank account of each cash account: a reconnect can leave one on two of them. */
  accounts: ReadonlyMap<string, string>
}

/**
 * The debits that are one too many and that nobody has dealt with, newest
 * first: one for each cancelled payment the bank seems to have carried out
 * after all.
 */
function findPaidTwice({ orders, again, salaries, debits, open, claimed, accounts }: Books): PaymentPaidTwiceDue[] {
  /** The payment an order is: itself, or when it was made again the first one after it that the bank holds, else the one the last of them is. */
  const paymentOf = (order: PaidTwiceOrder): PaidTwiceOrder => {
    const later = again.get(order)
    return later ? (later.find((other) => other.status !== 'cancelled') ?? paymentOf(later.at(-1)!)) : order
  }
  /** The last day of what was made after each order that was cancelled and made again. */
  const until = new Map([...again].map(([gone, later]) => [gone, later.map((order) => order.requested_execution_date).sort().at(-1)!]))
  /** The day an order is looked for on, given a debit's. One signed late leaves then: any day until that of the last one made after it. */
  const dayOf = (order: PaidTwiceOrder, date: string): string => {
    const own = order.requested_execution_date
    const last = until.get(order) ?? own
    return date <= own || last <= own ? own : date < last ? date : last
  }
  // A colleague's salary with no order of its own is paid some other way.
  const unordered = salaries.filter(
    (salary) => !orders.some((order) => order.salary_run_id === salary.salary_run_id && order.employee_id === salary.employee_id),
  )

  const tied = debits.map((row) => {
    const debit = debitOfTransaction(row as Transaction)
    debit.cash_account_id = accounts.get(row.cash_account_id ?? '') ?? row.cash_account_id
    // Some banks write the payee beside the message, by name or by account.
    debit.description = `${debit.description ?? ''} ${row.merchant_name ?? ''}`
    debit.counterparty_account ??= row.merchant_name
    const ties = orders.map((order) => {
      // A row booked on an invoice is that one's payment.
      if (row.supplier_invoice_id && row.supplier_invoice_id !== order.supplier_invoice_id) return -1
      return tieOf(debit, { ...order, requested_execution_date: dayOf(order, row.date) }, accounts)
    })
    return { row, debit, ties }
  })
  const strongest = orders.map((_, i) => Math.max(...tied.map(({ ties }) => ties[i]!)))
  const read = tied.flatMap(({ row, debit, ties }): DebitRead[] => {
    const tie = Math.max(...ties)
    const own = orders.filter((_, i) => tie >= 0 && ties[i] === tie && strongest[i] === tie)
    if (own.length === 0) return []
    // A run's message is the same on every row, unless the bank names the payee.
    const colleagues = unordered.filter(
      (salary) =>
        tie < NAMED &&
        salary.amounts.some((amount) => equalOre(amount, -Number(row.amount))) &&
        Math.abs(daysBetweenIso(salary.payment_date, row.date)) <= SALARY_PAYOUT_WINDOW_DAYS,
    )
    const words = (debit.description ?? '').split(/\s+/).filter((word) => !/\d/.test(word))
    return [
      {
        row,
        orders: own,
        payments: [...own.map(paymentOf), ...colleagues],
        cancelled: own.filter((order) => again.has(order)),
        written: [tie, ...words, tie < NAMED ? (debit.counterparty_iban ?? debit.counterparty_account) : null].join(' '),
      },
    ]
  })

  const linked = new Set(orders.map((order) => order.matched_transaction_id))
  const isOpen = ({ row }: DebitRead) => open.has(row.id)
  // A transfer is made against an account that can be a claim itself (a loan, a
  // deposit), and an owner is owed an utlägg on one: booked on that account, the row is the payment.
  const ownAccountOf = (order: PaidTwiceOrder) => (order.purpose === 'expense_payout' ? OWNER_SETTLEMENT_ACCOUNT : order.counter_account)
  const isDealtWith = (debit: DebitRead) =>
    claimed.get(debit.row.id)?.every((account) => debit.orders.every((order) => account !== ownAccountOf(order))) ?? false
  // The rows most likely to be a payment's own come first: the ones booked as
  // one, then the open ones, a linked one before the others and one tied to a
  // cancelled order last, the closest to its day. The ones dealt with come after them all.
  const daysFromCancelled = (debit: DebitRead) =>
    Math.min(...debit.orders.flatMap((order) => (again.has(order) ? [Math.abs(daysBetweenIso(order.requested_execution_date, debit.row.date))] : [])))
  read.sort(
    (a, b) =>
      Number(isDealtWith(a)) - Number(isDealtWith(b)) ||
      Number(isOpen(a)) - Number(isOpen(b)) ||
      Number(linked.has(b.row.id)) - Number(linked.has(a.row.id)) ||
      daysFromCancelled(b) - daysFromCancelled(a),
  )

  const told: PaymentPaidTwiceDue[] = []
  for (const written of new Set(read.map((debit) => debit.written))) {
    const given = new Map<Payment, DebitRead>()
    const left = read.filter((debit) => debit.written === written && !give(debit, (one) => one.payments, given))
    // One too many is told of when an order that was cancelled and made again can be why.
    for (const debit of left.reverse()) {
      if (!isDealtWith(debit) && !isOpen(debit)) continue
      const before = new Map(given)
      if (!give(debit, (one) => [...one.payments, ...one.cancelled], given) || isDealtWith(debit)) continue
      // Every payment it can be is taken, so what is taken now is one that was cancelled.
      const gone = [...given.keys()].at(-1) as PaidTwiceOrder
      const isAnothers = (other: PaidTwiceOrder) => other.payee_name !== gone.payee_name
      // Named only when no one else's cancelled payment can be why as well.
      const isSure = !debit.cancelled.some(isAnothers) && !give(debit, (one) => [...one.payments, ...one.cancelled.filter(isAnothers)], before)
      told.push({
        transaction_id: debit.row.id,
        purpose: gone.purpose,
        payee_name: isSure ? gone.payee_name : null,
        amount: Math.abs(Number(debit.row.amount)),
        currency: debit.row.currency ?? 'SEK',
        date: debit.row.date,
      })
    }
  }
  return told.sort((a, b) => b.date.localeCompare(a.date) || a.transaction_id.localeCompare(b.transaction_id))
}

const ORDER_COLUMNS =
  'id, created_at, purpose, status, provider_status, supplier_invoice_id, salary_run_id, employee_id, amount, currency, fx_total_amount, debtor_snapshot, requested_execution_date, cash_account_id, counter_account, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_name, reference, end_to_end_id, provider_payment_id, signed_at, matched_transaction_id, supplier_invoice_payment_id, claims:payment_order_expense_claims!fk_payment_order_expense_claims_order(expense_claim_id)'

/** A read by a list of amounts, in slices: the list goes in the URL. */
async function readByAmount<Row>(amounts: readonly number[], read: (slice: number[]) => Promise<Row[]>): Promise<Row[]> {
  return (await Promise.all(chunk(amounts, ID_READ_CHUNK).map(read))).flat()
}

/**
 * The payments let go of here while the bank held them unsigned
 * (release_payment_order), each as its order was then: what they pay was free
 * to be paid again, by the same order too, on another day, under another
 * currency exchange quote or with more tax in it. In the order they happened.
 */
interface LeftUnsigned {
  id: string
  payment_order_id: string
  occurred_at: string
  provider_payment_id: string
  end_to_end_id: string
  requested_execution_date: string
  cash_account_id: string
  amount: string
  fx_total_amount: string | null
}

const readLeftUnsigned = (supabase: SupabaseDataClient, companyId: string) =>
  fetchAllRows<LeftUnsigned>(({ from, to }) =>
    supabase
      .from('payment_order_events')
      .select(
        'id, payment_order_id, occurred_at, provider_payment_id:detail->>provider_payment_id, end_to_end_id:detail->>end_to_end_id, requested_execution_date:detail->>requested_execution_date, cash_account_id:detail->>cash_account_id, amount:detail->>amount, fx_total_amount:detail->>fx_total_amount',
      )
      .eq('company_id', companyId)
      .eq('event_type', 'left_unsigned')
      .order('occurred_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )

/** The statuses of a payment the bank holds or has carried out. */
const WITH_THE_BANK: ReadonlySet<PaymentOrderStatus> = new Set([...BANK_HELD_PAYMENT_ORDER_STATUSES, 'executed'])

/** The orders with each payment left unsigned as one of its own, cancelled here, and its order as made when it was let go of. */
function withLeftUnsigned(orders: readonly PaidTwiceOrder[], left: readonly LeftUnsigned[]): { orders: PaidTwiceOrder[]; gone: PaidTwiceOrder[] } {
  const now = new Map(orders.map((order) => [order.id, order]))
  const gone: PaidTwiceOrder[] = []
  for (const { id, payment_order_id, occurred_at, amount, fx_total_amount: total, ...payment } of left) {
    const order = now.get(payment_order_id)
    if (!order) continue
    gone.push({ ...order, ...payment, id, left_by: order.id, status: 'cancelled', amount: Number(amount), fx_total_amount: total === null ? null : Number(total) })
    now.set(order.id, { ...order, created_at: occurred_at })
  }
  return { orders: [...now.values()], gone }
}

/** What the salary runs paid from this day on pay each employee (payable.ts: a correction pays the difference, or the whole salary when the run before it was never paid). */
async function readSalaries(supabase: SupabaseDataClient, companyId: string, since: string): Promise<RunSalary[]> {
  const { data, error } = await supabase
    .from('salary_runs')
    .select('id, corrects_run_id, payment_date')
    .eq('company_id', companyId)
    .gte('payment_date', since)
  if (error) throw error
  const runs = (data ?? []) as (PayableRunRef & { payment_date: string })[]
  const rows = await fetchAllRows<EffectiveNetInput & { salary_run_id: string; employee_id: string }>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select('salary_run_id, employee_id, net_salary, tax_withheld, tax_withheld_override')
      .eq('company_id', companyId)
      .in('salary_run_id', runs.map((run) => run.id))
      .order('id', { ascending: true })
      .range(from, to),
  )
  const salaries: RunSalary[] = []
  for (const run of runs) {
    const before = await loadCorrectionPaidBefore(supabase, companyId, run)
    if (!before.ok) throw before.error
    for (const row of rows.filter((row) => row.salary_run_id === run.id)) {
      const amounts = likelyPayableAmounts(row, row.employee_id, before.paidBefore)
      salaries.push({ salary_run_id: run.id, employee_id: row.employee_id, amounts, payment_date: run.payment_date })
    }
  }
  return salaries
}

/** The rows whose verifikat books them as money to get back and nothing else, with the accounts it is booked on. */
async function readClaimed(supabase: SupabaseDataClient, companyId: string, rowIds: readonly string[]): Promise<Map<string, string[]>> {
  const bookings = [...(await readRowBookings(supabase, companyId, rowIds))].flatMap(([rowId, booked]) => booked.map(({ accounts }) => [rowId, accounts] as const))
  return new Map(bookings.filter(([, accounts]) => accounts.length > 0 && accounts.every(isBasClaimAccount)))
}

/**
 * The payments that seem to have left the company's account twice and whose
 * extra bank row nobody has dealt with yet (findPaidTwice).
 *
 * Two small reads for nearly every company: an order cancelled here without
 * the bank's word is rare, and so is a payment left unsigned. The bank rows
 * are read only for one that was made again, and only those of the bank's own
 * feeds count: the import stores a movement two of them hold once, but a bank
 * file can hold it again.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listPaymentsPaidTwice(supabase: SupabaseDataClient, companyId: string): Promise<PaymentPaidTwiceDue[]> {
  const readOrders = (statuses: readonly PaymentOrderStatus[]) =>
    fetchAllRows<PaidTwiceOrder>(({ from, to }) =>
      supabase
        .from('payment_orders')
        .select(ORDER_COLUMNS)
        .eq('company_id', companyId)
        .in('status', statuses)
        .order('id', { ascending: true })
        .range(from, to),
    )
  const [ended, left] = await Promise.all([readOrders(['cancelled']), readLeftUnsigned(supabase, companyId)])
  if (left.length === 0 && !ended.some(isCancelledWithoutTheBank)) return []

  // An order that left payments unsigned is read wherever it stands now: signed twice and stopped twice, it waits to be signed again.
  const others = await readOrders(PAYMENT_ORDER_STATUSES.filter((status) => status !== 'cancelled'))
  const read = withLeftUnsigned([...ended, ...others], left)
  const cancelled = [...read.orders.filter(isCancelledWithoutTheBank), ...read.gone]
  const orders = [...cancelled, ...read.orders.filter((order) => WITH_THE_BANK.has(order.status))].sort((a, b) => a.created_at.localeCompare(b.created_at))
  const again = new Map(
    cancelled.flatMap((gone) => {
      const later = orders.filter((order) => isInPlaceOf(order, gone))
      return later.length > 0 ? [[gone, later] as const] : []
    }),
  )
  if (again.size === 0) return []

  const amounts = [...new Set([...again].flatMap(([gone, later]) => [gone, ...later]).map((order) => -orderDebitAmount(order).amount))]
  // The rows from a week before the first of them was made, and the salaries
  // from a week before those rows, so that each debit has its own payment.
  const since = addDaysIso([...again.keys()].map((gone) => gone.created_at).sort()[0]!.slice(0, 10), -SALARY_PAYOUT_WINDOW_DAYS)
  const open = await readByAmount(amounts, (slice) =>
    fetchAllRows<Pick<Transaction, 'id'>>(({ from, to }) =>
      supabase
        .from('open_bank_rows')
        .select('id')
        .eq('company_id', companyId)
        .in('amount', slice)
        .gte('date', since)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  )
  if (open.length === 0) return []

  const [rows, salaries] = await Promise.all([
    readByAmount(amounts, (slice) =>
      fetchAllRows<BankRow>(({ from, to }) =>
        supabase
          .from('transactions')
          .select(
            'id, amount, currency, date, value_date, cash_account_id, description, original_description, merchant_name, reference, counterparty_iban, counterparty_account, end_to_end_id, import_source, supplier_invoice_id, is_ignored, is_business',
          )
          .eq('company_id', companyId)
          .in('amount', slice)
          .gte('date', since)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
    [...again.keys()].some((gone) => gone.salary_run_id) ? readSalaries(supabase, companyId, addDaysIso(since, -SALARY_PAYOUT_WINDOW_DAYS)) : [],
  ])
  const debits = rows.filter((row) => isBankFeedDebit(row) && !row.is_ignored && row.is_business !== false)
  const [claimed, accounts] = await Promise.all([
    readClaimed(supabase, companyId, debits.map((row) => row.id)),
    readPhysicalKeys(supabase, companyId, [...orders, ...debits].map((one) => one.cash_account_id)),
  ])
  return findPaidTwice({ orders, again, salaries, debits, open: new Set(open.map((row) => row.id)), claimed, accounts })
}

/**
 * The rows told of that no booking is proposed for: booked as the salary, the
 * invoice or the utlägg, the payment counts twice. A payment to the tax
 * account and a transfer are booked like the first one when they left twice
 * too, so those rows keep what is proposed.
 */
export async function listRowsToProposeNothingFor(supabase: SupabaseDataClient, companyId: string): Promise<string[]> {
  const told = await listPaymentsPaidTwice(supabase, companyId)
  return told.filter(({ purpose }) => purpose !== 'skattekonto' && purpose !== 'manual').map((due) => due.transaction_id)
}

/** The one proposal an agent is given for such a row: ask the user, never a booking (MCP, Swedish like the others). */
export const PAID_TWICE_PROPOSAL = {
  id: 'payment_paid_twice',
  source: 'payment_orders',
  label: 'Möjlig dubbelbetalning: fråga användaren',
  why: 'Samma betalning ser ut att ha dragits från kontot två gånger, och det här är den extra raden. Bokförs den som en betalning till räknas den dubbelt. Raden "Möjlig dubbelbetalning" i Att göra säger vad användaren ska kontrollera och hur bankraden bokförs.',
  books_without_review: false,
}
