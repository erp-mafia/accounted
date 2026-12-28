/**
 * Whether the bank names another payment on a row about to be booked on a
 * supplier invoice: what a match asks, and what it is answered. The rule and
 * its reads live with the payments (lib/payments/orders/row-names-payment.ts);
 * the match gets it through lib/composition/payment-named-on-row.ts, so this
 * block never imports the payments.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { Transaction } from '@/types'

/** What the person is asked about, in the refusal's details. */
export interface NamedPayment {
  payment_order_id: string
  purpose: string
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
export type NamingRow = Pick<Transaction, 'description' | 'original_description' | 'reference' | 'end_to_end_id'>

export type CheckPaymentRowNames = (
  supabase: SupabaseClient,
  companyId: string,
  row: NamingRow,
  supplierInvoiceIds: readonly string[],
  /** The person's answer: the payment they were asked about. */
  expectedPaymentOrderId: string | null | undefined,
  log: Logger,
) => Promise<RowNamesPaymentAnswer>
