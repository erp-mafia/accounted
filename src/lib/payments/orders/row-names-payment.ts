/**
 * Whether the bank itself names another payment on a row that is about to be
 * booked as the payment of a supplier invoice.
 *
 * The automatic matching reads the payment's id on the row (carriesIdOf) and
 * settles the right invoice. A person who picked another one was never told:
 * the row booked on it, the payment's own invoice stayed open, showed as
 * overdue and could be paid a second time. Two invoices of one amount to one
 * supplier look the same in every other way.
 *
 * Asked by the two functions every door books a supplier payment through,
 * bookSupplierBankMatch and matchTransactionBatch. A question, not a stop: the
 * person may know better than the bank's text, and answers with the id of the
 * payment they were asked about (`expected_payment_order_id`), so an answer
 * never covers a payment they did not see.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { carriesIdOf, type DebitRow, type OrderDebit } from './debit-match'
import type { PaymentOrderRow } from './types'

/** What the person is asked about, in the refusal's details. */
export interface NamedPayment {
  payment_order_id: string
  purpose: PaymentOrderRow['purpose']
  /** Null for a payment that pays no supplier invoice (a salary, the skattekonto). */
  supplier_invoice_id: string | null
  supplier_invoice_number: string | null
  payee_name: string | null
  amount: number
  currency: string
  requested_execution_date: string
}

export type RowNamesPaymentAnswer =
  /** `dismissed`: the payment the person was asked about and books past, for the record. */
  | { ok: true; dismissed: NamedPayment | null }
  | { ok: false; code: 'BANK_ROW_NAMES_OTHER_PAYMENT'; details: NamedPayment }
  | { ok: false; code: 'BANK_ROW_READ_FAILED'; details: { read: 'payment_orders' } }

/** The columns of a bank row a payment's id can stand in. */
export type NamingRow = Pick<DebitRow, 'description' | 'original_description' | 'reference' | 'end_to_end_id'>

type OrderRead = Pick<
  PaymentOrderRow,
  'id' | 'purpose' | 'supplier_invoice_id' | 'payee_name' | 'amount' | 'currency' | 'requested_execution_date' | 'end_to_end_id' | 'provider_payment_id'
> & { supplier_invoice: { supplier_invoice_number: string | null } | null }

/** A UUID with or without its hyphens, no letter or digit touching it. */
const BANK_PAYMENT_ID = /(?<![0-9a-z])[0-9a-f](?:-?[0-9a-f]){31}(?![0-9a-z])/gi

/** The ids on the row that can be a payment's, as payment_orders stores them: only to find the orders, carriesIdOf decides. */
function idsOnRow(row: Pick<OrderDebit, 'end_to_end_id' | 'description' | 'reference'>): { endToEnd: string[]; bank: string[] } {
  const own = row.end_to_end_id?.trim() ?? ''
  const bank = [row.end_to_end_id, row.description, row.reference].flatMap((text) =>
    (text?.match(BANK_PAYMENT_ID) ?? []).map((id) =>
      id.replace(/-/g, '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
    ),
  )
  return { endToEnd: own ? [`ACC${own.slice(3).toLowerCase()}`] : [], bank: [...new Set(bank)] }
}

/**
 * The payment the bank names on the row, when it is of none of the invoices
 * the row is being booked on. Null when the row names none, or names one of
 * theirs. Throws on a failed read.
 */
async function otherPaymentOnRow(
  supabase: SupabaseClient,
  companyId: string,
  row: NamingRow,
  supplierInvoiceIds: readonly string[],
): Promise<NamedPayment | null> {
  // The description as the bank wrote it, as debitOfTransaction reads it.
  const debit = { end_to_end_id: row.end_to_end_id, description: row.original_description ?? row.description, reference: row.reference }
  const ids = idsOnRow(debit)
  const read = (column: 'end_to_end_id' | 'provider_payment_id', values: string[]) =>
    supabase
      .from('payment_orders')
      .select(
        'id, purpose, supplier_invoice_id, payee_name, amount, currency, requested_execution_date, end_to_end_id, provider_payment_id, supplier_invoice:supplier_invoices(supplier_invoice_number)',
      )
      .eq('company_id', companyId)
      .in(column, values)
      .order('id', { ascending: true })
  const answers = await Promise.all([
    ...(ids.endToEnd.length > 0 ? [read('end_to_end_id', ids.endToEnd)] : []),
    ...(ids.bank.length > 0 ? [read('provider_payment_id', ids.bank)] : []),
  ])
  const failed = answers.find((answer) => answer.error)
  if (failed) throw failed.error
  const named = answers.flatMap((answer) => (answer.data ?? []) as unknown as OrderRead[]).filter((order) => carriesIdOf(debit, order))
  if (named.length === 0 || named.some((order) => order.supplier_invoice_id !== null && supplierInvoiceIds.includes(order.supplier_invoice_id))) return null
  const [order] = named
  return {
    payment_order_id: order.id,
    purpose: order.purpose,
    supplier_invoice_id: order.supplier_invoice_id,
    supplier_invoice_number: order.supplier_invoice?.supplier_invoice_number ?? null,
    // Who is paid a salary or an utlägg is not the matcher's to tell.
    payee_name: order.purpose === 'salary' || order.purpose === 'expense_payout' ? null : order.payee_name,
    amount: Number(order.amount),
    currency: order.currency,
    requested_execution_date: order.requested_execution_date,
  }
}

/**
 * Whether the row may be booked on these invoices; if not, the question, or
 * the read that failed (nothing is booked on a check that did not run).
 * `expectedPaymentOrderId` is the person's answer: the payment they were asked
 * about. Ask before anything is written.
 */
export async function checkPaymentRowNames(
  supabase: SupabaseClient,
  companyId: string,
  row: NamingRow,
  supplierInvoiceIds: readonly string[],
  expectedPaymentOrderId: string | null | undefined,
  log: Logger,
): Promise<RowNamesPaymentAnswer> {
  let other: NamedPayment | null
  try {
    other = await otherPaymentOnRow(supabase, companyId, row, supplierInvoiceIds)
  } catch (err) {
    log.error('supplier match stopped: the payment the row names could not be read', err as Error)
    return { ok: false, code: 'BANK_ROW_READ_FAILED', details: { read: 'payment_orders' } }
  }
  if (other && other.payment_order_id !== expectedPaymentOrderId) {
    return { ok: false, code: 'BANK_ROW_NAMES_OTHER_PAYMENT', details: other }
  }
  return { ok: true, dismissed: other }
}
