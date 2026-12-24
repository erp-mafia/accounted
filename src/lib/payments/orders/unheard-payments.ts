/**
 * Payments at the bank that nobody hears the end of.
 *
 * A payment the bank refuses says so (failed-payments.ts), and one nobody has
 * signed is asked for (unsigned-payments.ts). One the bank goes quiet about
 * did neither: it stood on Betalningar as planned and covered its invoice, its
 * salary or its tax, so nothing else asked for them, and the company found out
 * when the supplier or the employee did.
 *
 * Told in Att göra (lib/worklist payment_failed), derived here on every read,
 * nothing written: a payment leaves when the bank answers, when its own debit
 * stands among the bank rows, or when a person settles or cancels it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { readPhysicalKeys } from '@/lib/cash-accounts/twins'
import { DEBIT_WINDOW_DAYS_AFTER, DEBIT_WINDOW_DAYS_BEFORE } from '@/lib/dates/debit-window'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { PaymentsUnheardDue } from '@/lib/worklist/types'
import type { Transaction } from '@/types'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '../batch-eligibility'
import { canBeDebitOf, debitOfTransaction, orderDebitAmount } from './debit-match'
import { toldTogether } from './failed-payments'
import { MOST_ROWS, salariesThatLeft } from './salary-looks-paid'
import { secondSignatureHere, secondSignatureViaApi } from './second-signature'
import { BANK_HELD_PAYMENT_ORDER_STATUSES, embeddedStatusOf, isBankConfirming, type EmbeddedStatus } from './status'
import type { PaymentOrderRow } from './types'

/**
 * How many days the bank may go without answering about a payment before the
 * company is told in Att göra. Betalningar says it on the payment after one
 * (BANK_SILENT_AFTER_MS): a bank that is down for a day is back the next.
 */
export const BANK_SILENT_DAYS_TOLD = 3

interface HeldOrder
  extends Pick<
    PaymentOrderRow,
    | 'id'
    | 'status'
    | 'batch_id'
    | 'supplier_invoice_id'
    | 'salary_run_id'
    | 'employee_id'
    | 'amount'
    | 'currency'
    | 'fx_total_amount'
    | 'debtor_snapshot'
    | 'payee_name'
    | 'cash_account_id'
    | 'end_to_end_id'
    | 'requested_execution_date'
    | 'provider_status_at'
    | 'outcome_unknown_at'
    | 'matched_transaction_id'
    | 'created_at'
  > {
  signing: EmbeddedStatus
  supplier_invoice: EmbeddedStatus
}

/** A bank row, as far as it says which payment it is the debit of. */
type DebitRow = Pick<
  Transaction,
  | 'id'
  | 'amount'
  | 'currency'
  | 'date'
  | 'value_date'
  | 'cash_account_id'
  | 'description'
  | 'original_description'
  | 'reference'
  | 'counterparty_iban'
  | 'counterparty_account'
  | 'end_to_end_id'
  | 'supplier_invoice_id'
  | 'is_business'
>

const ORDER_COLUMNS =
  'id, status, batch_id, supplier_invoice_id, salary_run_id, employee_id, amount, currency, fx_total_amount, debtor_snapshot, payee_name, cash_account_id, end_to_end_id, requested_execution_date, provider_status_at, outcome_unknown_at, matched_transaction_id, created_at, signing:payment_order_batches!fk_payment_orders_batch(status), supplier_invoice:supplier_invoices(status)'

/** Whether somebody has signed the payment: the bank pays it, or waits for one more signature. */
const isSigned = (order: HeldOrder) =>
  order.status === 'accepted' || order.status === 'awaiting_second_signer' || isBankConfirming(order, embeddedStatusOf(order.signing))

/** When the bank last answered about the payment, or when it was made if it never has. */
const lastAnswerOf = (order: HeldOrder) => order.provider_status_at ?? order.created_at

/**
 * What is known of a payment the bank holds that somebody has to look into, or
 * null for one that is on its way as it should be, or that another row asks
 * for (one nobody has signed). The payment day comes first: past it, the
 * question is whether the money left, whatever the bank said before.
 */
function unheardStateOf(order: HeldOrder, now: Date): Exclude<PaymentsUnheardDue['state'], 'second_signature_in_bank'> | null {
  if (order.outcome_unknown_at) return 'answer_lost'
  if (!isSigned(order)) return null
  if (order.requested_execution_date < todayIsoStockholm(now)) return 'day_passed'
  if (now.getTime() - Date.parse(lastAnswerOf(order)) > BANK_SILENT_DAYS_TOLD * 86_400_000) return 'no_answer'
  return order.status === 'awaiting_second_signer' ? 'second_signature' : null
}

/**
 * Of the signed payments whose day has `passed`, those whose own debit stands
 * among the bank rows, by id. Most debits move their order on by themselves
 * (auto-settle.ts); these name theirs too poorly for that. A row answers for
 * one payment only: of several that it can be the debit of, one still on its
 * way or confirmed by the bank among them, none is taken for paid until each
 * has a row.
 */
async function leftTheAccount(
  supabase: SupabaseClient,
  companyId: string,
  passed: readonly HeldOrder[],
  signed: readonly HeldOrder[],
): Promise<ReadonlySet<string>> {
  // More of them than a company has at once: the bank is silent about them all, and one read holds no more amounts.
  if (passed.length === 0 || passed.length > ID_READ_CHUNK) return new Set()
  const first = passed.map((order) => order.requested_execution_date).sort()[0]!
  const since = addDaysIso(first, -(DEBIT_WINDOW_DAYS_BEFORE + DEBIT_WINDOW_DAYS_AFTER))
  const amounts = new Set(passed.map((order) => -orderDebitAmount(order).amount))
  // To this day: a row that carries the payment's own id is its debit however late the bank made it.
  const rows = await fetchAllRows<DebitRow>(
    ({ from, to }) =>
      supabase
        .from('transactions')
        .select(
          'id, amount, currency, date, value_date, cash_account_id, description, original_description, reference, counterparty_iban, counterparty_account, end_to_end_id, supplier_invoice_id, is_business',
        )
        .eq('company_id', companyId)
        .eq('is_ignored', false)
        .in('amount', [...amounts])
        .gte('date', since)
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: MOST_ROWS },
  )
  if (rows.length === 0) return new Set()

  const last = rows.map((row) => row.date).sort().at(-1)!
  const confirmed = await fetchAllRows<HeldOrder>(
    ({ from, to }) =>
      supabase
        .from('payment_orders')
        .select(ORDER_COLUMNS)
        .eq('company_id', companyId)
        .eq('status', 'executed')
        .gte('requested_execution_date', since)
        .lte('requested_execution_date', addDaysIso(last, DEBIT_WINDOW_DAYS_BEFORE + DEBIT_WINDOW_DAYS_AFTER))
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: MOST_ROWS },
  )
  // Cut short, the read cannot say whose the rows are: told once too often rather than taken for paid.
  if (confirmed.length >= MOST_ROWS) return new Set()
  const ofAnother = new Set(confirmed.map((order) => order.matched_transaction_id))
  const debits = rows.filter((row) => !ofAnother.has(row.id) && row.is_business !== false)
  if (debits.length === 0) return new Set()

  // A reconnect can leave one bank account on two rows: the debit on the one, the payment on the other.
  // Only a payment of one of the amounts can share a row.
  const payments = [...signed, ...confirmed.filter((order) => !order.matched_transaction_id)].filter((order) => amounts.has(-orderDebitAmount(order).amount))
  const keys = await readPhysicalKeys(supabase, companyId, [...payments, ...debits].map((one) => one.cash_account_id))
  const onAccount = <T extends { cash_account_id: string | null }>(one: T): T => ({ ...one, cash_account_id: keys.get(one.cash_account_id ?? '') ?? one.cash_account_id })
  const rowsOf = new Map(
    payments.map((order) => [
      order,
      debits.filter(
        (row) =>
          (!row.supplier_invoice_id || row.supplier_invoice_id === order.supplier_invoice_id) &&
          canBeDebitOf(onAccount(debitOfTransaction(row as Transaction)), onAccount(order)),
      ),
    ]),
  )
  return new Set(
    passed
      .filter((order) => {
        const own = rowsOf.get(order)!
        const sharing = payments.filter((other) => rowsOf.get(other)!.some((row) => own.includes(row)))
        return own.length > 0 && own.length >= sharing.length
      })
      .map((order) => order.id),
  )
}

/**
 * The payments at the bank that nobody hears the end of (lib/worklist
 * payment_failed), whatever they pay: those whose payment day has passed
 * without the bank confirming them, those the bank has not answered about for
 * BANK_SILENT_DAYS_TOLD days, those that wait for a second signatory, and
 * those whose making the bank never answered. One row for those of which the
 * same is known, the earliest payment day first.
 *
 * Not one of an invoice that needs no payment any more, nor one that waits to
 * be signed for a salary the bank shows has left another way, from whichever
 * account (salariesThatLeft): signed, it is paid twice.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listUnheardPayments(supabase: SupabaseClient, companyId: string, now: Date = new Date()): Promise<PaymentsUnheardDue[]> {
  const held = await fetchAllRows<HeldOrder>(({ from, to }) =>
    supabase
      .from('payment_orders')
      .select(ORDER_COLUMNS)
      .eq('company_id', companyId)
      .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES])
      .order('id', { ascending: true })
      .range(from, to),
  )
  const payable: ReadonlySet<string | null> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)
  const states = new Map<HeldOrder, PaymentsUnheardDue['state']>()
  for (const order of held) {
    const state = unheardStateOf(order, now)
    if (state && (!order.supplier_invoice || payable.has(embeddedStatusOf(order.supplier_invoice)))) states.set(order, state)
  }
  if (states.size === 0) return []

  const inState = (...wanted: PaymentsUnheardDue['state'][]) => [...states.keys()].filter((order) => wanted.includes(states.get(order)!))
  // The second signature is given for a whole signing at once, so where is asked of every payment that waits in it.
  const waiting = inState('second_signature').length > 0 ? held.filter((order) => order.status === 'awaiting_second_signer') : []
  const [left, paidAnotherWay, viaApi] = await Promise.all([
    leftTheAccount(supabase, companyId, inState('day_passed'), held.filter(isSigned)),
    salariesThatLeft(supabase, companyId, inState('second_signature', 'answer_lost').map((order) => ({ ...order, cash_account_id: null }))),
    Promise.all(chunk(waiting.map((order) => order.id), ID_READ_CHUNK).map((ids) => secondSignatureViaApi(supabase, companyId, ids))),
  ])
  const signedHere = new Set(viaApi.flatMap((ids) => [...ids]))
  for (const order of inState('second_signature')) {
    const signing = waiting.filter((other) => other.batch_id === order.batch_id).map((other) => other.id)
    if (!secondSignatureHere(signing, signedHere)) states.set(order, 'second_signature_in_bank')
  }

  const unheard = [...states.keys()].filter((order) => !left.has(order.id) && !paidAnotherWay.has(order.id))
  return toldTogether(unheard, (order) => `${states.get(order)}:${order.currency}`)
    .map(
      ({ group, told }): PaymentsUnheardDue => ({
        kind: 'unheard',
        state: states.get(group[0])!,
        due_date: group.map((order) => order.requested_execution_date).sort()[0],
        answered_at: group.map(lastAnswerOf).sort()[0],
        ...told,
      }),
    )
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.state.localeCompare(b.state))
}
