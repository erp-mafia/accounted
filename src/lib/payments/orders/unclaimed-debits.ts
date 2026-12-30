/**
 * The bank rows that may have paid what a payment is about to pay again, read
 * and thinned in one way for the rules that say so before anyone signs it:
 * salary-looks-paid.ts, supplier-looks-paid.ts and skattekonto-looks-paid.ts. A
 * row counts when it is of exactly the amount, is matched to no invoice, and is
 * not the debit of a payment made here. Which of the rows left may be the
 * payment asked about is each rule's own question: a salary has a payday, an
 * invoice the day it was written, a tax payment its OCR number.
 */
import { debitInExecutionWindow } from '@/lib/dates/debit-window'
import { daysBetweenIso } from '@/lib/dates/iso'
import { equalOre, roundOre } from '@/lib/money'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK, readInSlices } from '@/lib/supabase/read-in-slices'
import type { EmbeddedVoucherLink } from '@/lib/transactions/is-booked'
import { chunk } from '@/lib/utils'
import type { PaymentOrderRow } from './types'

/** A payment in one of these is paid by the bank, or is on its day: its debit is its own. */
export const PAYING_STATUSES: ReadonlySet<string> = new Set(['accepted', 'executed'])

/** Far more rows of a hundred payments' exact amounts than a company has: where a read stops, never a rule. */
const MOST_ROWS = 2_000

export interface BankRow {
  id: string
  date: string
  value_date: string | null
  amount: number | string
  currency: string | null
  cash_account_id: string | null
  description: string | null
  original_description: string | null
  reference: string | null
  journal_entry_id: string | null
  /** The verifikat the bank matcher proposes it for. */
  potential_journal_entry_id: string | null
  transaction_voucher_links?: EmbeddedVoucherLink[] | null
  counterparty_iban: string | null
  is_ignored: boolean
}

type RunPayday = { payment_date: string }

export type OrderOfAmount = Pick<
  PaymentOrderRow,
  'id' | 'status' | 'currency' | 'cash_account_id' | 'requested_execution_date' | 'matched_transaction_id' | 'supplier_invoice_id' | 'salary_run_id' | 'employee_id'
> & {
  amount: number | string
  /** The run of a salary, for its payday: PostgREST answers one, the client's types say a list. */
  run?: RunPayday | RunPayday[] | null
}

type OfAmount = { amount: number | string }
type InCurrency = { currency?: string | null }

export const daysApart = (a: string, b: string) => Math.abs(daysBetweenIso(a, b))
/** The rows from the one nearest a day on, the earlier of two as near first: one answer in whatever order the rows are read. */
export const byNearness = (rows: readonly BankRow[], day: string): BankRow[] =>
  [...rows].sort((a, b) => daysApart(a.date, day) - daysApart(b.date, day) || a.date.localeCompare(b.date))
export const nearest = (rows: readonly BankRow[], day: string): BankRow | undefined => byNearness(rows, day)[0]
export const sameAmount = (a: OfAmount, b: OfAmount) => equalOre(Math.abs(Number(a.amount)), Math.abs(Number(b.amount)))
/** Amounts only meet inside one currency; a row without a code is in kronor. */
export const sameCurrency = (a: InCurrency, b: InCurrency) => (a.currency || 'SEK').toUpperCase() === (b.currency || 'SEK').toUpperCase()

/** Whether the row left the payment's account, where both are known. On another one it may be the transfer that brings the money for the payment here. */
export function leftFrom(payment: { cash_account_id: string | null }, debit: BankRow): boolean {
  return debit.cash_account_id === null || payment.cash_account_id === null || debit.cash_account_id === payment.cash_account_id
}

/** The amounts of as many payments as a company has unsigned, in slices as ids go. */
const amountSlices = (payments: readonly OfAmount[]) => chunk([...new Set(payments.map((payment) => roundOre(Number(payment.amount))))], ID_READ_CHUNK)

/** The company's bank rows of exactly the payments' amounts, money out (-1) or in (1), on any account and in any currency, matched to no invoice. */
export async function rowsOfAmounts(
  supabase: SupabaseDataClient,
  companyId: string,
  sign: 1 | -1,
  payments: readonly OfAmount[],
  first: string,
  last: string,
): Promise<BankRow[]> {
  const rows = await Promise.all(
    amountSlices(payments).map((slice) =>
      fetchAllRows<BankRow>(
        ({ from, to }) =>
          supabase
            .from('transactions')
            .select(
              'id, date, value_date, amount, currency, cash_account_id, description, original_description, reference, counterparty_iban, journal_entry_id, potential_journal_entry_id, is_ignored, transaction_voucher_links(journal_entry_id, role)',
            )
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
  return rows.flat()
}

/** Which of the rows are open: booked on nothing, and not private (lib/transactions/unbooked.ts). */
export async function openAmong(supabase: SupabaseDataClient, companyId: string, rows: readonly BankRow[]): Promise<ReadonlySet<string>> {
  const { data, error } = await readInSlices<{ id: string }>(rows.map((row) => row.id), (slice) =>
    supabase.from('open_bank_rows').select('id').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw error
  return new Set(data.map((row) => row.id))
}

/** The company's payments of exactly the payments' amounts, whatever they pay. */
export async function ordersOfAmounts(supabase: SupabaseDataClient, companyId: string, payments: readonly OfAmount[]): Promise<OrderOfAmount[]> {
  const orders = await Promise.all(
    amountSlices(payments).map((slice) =>
      fetchAllRows<OrderOfAmount>(
        ({ from, to }) =>
          supabase
            .from('payment_orders')
            .select(
              'id, status, amount, currency, cash_account_id, requested_execution_date, matched_transaction_id, supplier_invoice_id, salary_run_id, employee_id, run:salary_runs!fk_payment_orders_salary_run(payment_date)',
            )
            .eq('company_id', companyId)
            .in('amount', slice)
            .order('id', { ascending: true })
            .range(from, to),
        { maxRows: MOST_ROWS },
      ),
    ),
  )
  return orders.flat()
}

/** The rows left when every payment the bank paid has taken its debit (the row it was matched to, else one of its amount on its account and day), and the payments whose debit is known. */
export function withoutPaymentsDebits(debits: readonly BankRow[], orders: readonly OrderOfAmount[]): { left: BankRow[]; debited: OrderOfAmount[] } {
  const taken = new Set(orders.flatMap((order) => (order.matched_transaction_id ? [order.matched_transaction_id] : [])))
  const debited = orders.filter((order) => order.matched_transaction_id)
  for (const order of orders) {
    if (order.matched_transaction_id || !PAYING_STATUSES.has(order.status)) continue
    const own = nearest(
      debits.filter(
        (debit) =>
          !taken.has(debit.id) && leftFrom(order, debit) && sameAmount(debit, order) && sameCurrency(debit, order) && debitInExecutionWindow(debit, order),
      ),
      order.requested_execution_date,
    )
    if (!own) continue
    taken.add(own.id)
    debited.push(order)
  }
  return { left: debits.filter((debit) => !taken.has(debit.id)), debited }
}
