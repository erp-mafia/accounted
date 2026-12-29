/**
 * Bank payments that wait for a person: prepared and not approved, or
 * approved and not signed (paymentOrderWaitsFor in status.ts), or left at the
 * bank unsigned for Signera igen (isSignableAgain). Nothing is paid until
 * someone signs with BankID.
 *
 * A payment prepared by an agent or through the API stops here until a person
 * approves and signs it, and so does every payment whose BankID ended
 * unsigned (the orders go back to approved, crm#1470). The order already
 * covers its invoice, so the invoice has left "Betala N leverantörsfakturor",
 * and nothing asked for the signature: the payment was found only by opening
 * Betalningar (crm#1925). The Att göra row "Signera N betalningar" is derived
 * here on every read, nothing written.
 *
 * A salary the bank shows as paid another way is not asked for: signed, it is
 * paid twice (salary-looks-paid.ts, settled). Its payment stays on Betalningar,
 * where the row says why.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { PaymentsToSignDue } from '@/lib/worklist/types'
import { sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { salariesThatLeft, type SalaryPayment } from './salary-looks-paid'
import { maybeSignedOrders } from './maybe-signed'
import {
  embeddedStatusOf,
  isNotFoundAtBank,
  isSignableAgain,
  paymentOrderWaitsFor,
  UNSIGNED_PAYMENT_ORDER_STATUSES,
  type EmbeddedStatus,
  type NotFoundAtBankFields,
  type PaymentOrderWaitsFor,
} from './status'

export interface UnsignedOrderRow extends NotFoundAtBankFields {
  status: string
  amount: number | string
  currency: string
  requested_execution_date: string
  /** What tells a submitted order that waits for Signera igen from one the bank works on (isSignableAgain). */
  purpose?: string
  outcome_unknown_at?: string | null
  batch_id?: string | null
  signing?: EmbeddedStatus
}

/**
 * What the row asks for. A skattekonto payment left at the bank unsigned is
 * not asked for here: it covers no charge any more, and "Betala in till
 * Skatteverket" asks for the money again (skattekonto-underway.ts). Nor is one
 * the bank does not find: it cannot be signed, and asks for a look in the
 * online bank instead (unheard-payments.ts).
 */
function askedFor(row: UnsignedOrderRow): PaymentOrderWaitsFor | null {
  if (row.purpose !== 'skattekonto' && !isNotFoundAtBank(row) && isSignableAgain(row, embeddedStatusOf(row.signing))) return 'signature'
  return paymentOrderWaitsFor(row)
}

/**
 * The row's facts from the orders that wait: how many, how many of them
 * nobody has approved, the earliest day the bank is asked to pay one, and
 * their sum when they share a currency (a sum across currencies says
 * nothing). Null when none waits. Rows of any other status are left out, so
 * a caller may pass more than it should.
 */
export function summarizeUnsignedPayments(rows: readonly UnsignedOrderRow[]): PaymentsToSignDue | null {
  const waiting = rows.flatMap((row) => {
    const waitsFor = askedFor(row)
    return waitsFor ? [{ row, waitsFor }] : []
  })
  if (waiting.length === 0) return null
  const days = waiting.map(({ row }) => row.requested_execution_date).sort()
  const oneCurrency = new Set(waiting.map(({ row }) => row.currency)).size === 1
  return {
    count: waiting.length,
    to_approve: waiting.filter(({ waitsFor }) => waitsFor === 'approval').length,
    next_date: days[0],
    amount: oneCurrency ? sumOre(waiting.map(({ row }) => Number(row.amount))) : null,
    currency: oneCurrency ? waiting[0].row.currency : null,
  }
}

/**
 * The company's bank payments that wait for a person's approval or BankID
 * signature (lib/worklist payments_to_sign): every purpose (a supplier
 * invoice, the skattekonto, a salary), the same orders the Betalningar page
 * lists under Att godkänna and Att signera or offers Signera igen for, less
 * the salaries that have left the bank another way and the ones that may be
 * signed already (maybe-signed.ts). Every one is read: a page
 * of salaries that have left must not hide the payment after them. Null when
 * there are none.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function readUnsignedPayments(supabase: SupabaseClient, companyId: string): Promise<PaymentsToSignDue | null> {
  const rows = await fetchAllRows<UnsignedOrderRow & SalaryPayment>(({ from, to }) =>
    supabase
      .from('payment_orders')
      .select(
        'id, purpose, status, amount, currency, requested_execution_date, salary_run_id, employee_id, cash_account_id, created_at, provider_payment_id, provider_status_at, provider_not_found_at, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status)',
      )
      .eq('company_id', companyId)
      .in('status', [...UNSIGNED_PAYMENT_ORDER_STATUSES, 'submitted'])
      .order('id', { ascending: true })
      .range(from, to),
  )
  const asked = rows.filter(askedFor)
  const [left, maybeSigned] = await Promise.all([salariesThatLeft(supabase, companyId, asked), maybeSignedOrders(supabase, companyId, asked)])
  return summarizeUnsignedPayments(asked.filter((row) => !left.has(row.id) && !maybeSigned.has(row.id)))
}
