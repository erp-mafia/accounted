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
 * stands among the bank rows (own-debits.ts), or when a person cancels it or
 * settles one whose making the bank never answered.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { PaymentsUnheardDue } from '@/lib/worklist/types'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '../batch-eligibility'
import { toldTogether } from './failed-payments'
import { DEBITED_ORDER_COLUMNS, paymentsWithOwnDebit, type DebitedOrder } from './own-debits'
import { salariesThatLeft } from './salary-looks-paid'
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
  extends DebitedOrder,
    Pick<PaymentOrderRow, 'status' | 'batch_id' | 'payee_name' | 'provider_status_at' | 'outcome_unknown_at' | 'created_at'> {
  signing: EmbeddedStatus
  supplier_invoice: EmbeddedStatus
}

const ORDER_COLUMNS = `${DEBITED_ORDER_COLUMNS}, status, batch_id, payee_name, provider_status_at, outcome_unknown_at, created_at, signing:payment_order_batches!fk_payment_orders_batch(status), supplier_invoice:supplier_invoices(status)`

/** Whether somebody has signed the payment: the bank pays it, or waits for one more signature. */
const isSigned = (order: HeldOrder) =>
  order.status === 'accepted' || order.status === 'awaiting_second_signer' || isBankConfirming(order, embeddedStatusOf(order.signing))

/** When the bank last answered about the payment, or when it was made if it never has. */
const lastAnswerOf = (order: HeldOrder) => order.provider_status_at ?? order.created_at

/**
 * What is known of a payment the bank holds that somebody has to look into, or
 * null for one that is on its way as it should be, or that another row asks
 * for (one nobody has signed). The payment day comes first: past it, the
 * question is whether the money left, whatever the bank said before. Until
 * then one that waits for a second signatory needs that signature, however
 * long the bank has been quiet. One in a BankID the bank has said nothing of
 * for days may be signed.
 */
function unheardStateOf(order: HeldOrder, now: Date): Exclude<PaymentsUnheardDue['state'], 'second_signature_in_bank'> | null {
  if (order.outcome_unknown_at) return 'answer_lost'
  const silent = now.getTime() - Date.parse(lastAnswerOf(order)) > BANK_SILENT_DAYS_TOLD * 86_400_000
  if (!isSigned(order) && !(silent && order.status === 'awaiting_signature')) return null
  if (order.requested_execution_date < todayIsoStockholm(now)) return 'day_passed'
  if (order.status === 'awaiting_second_signer') return 'second_signature'
  return silent ? 'no_answer' : null
}

/**
 * The payments at the bank that nobody hears the end of (lib/worklist
 * payment_failed), whatever they pay: those whose payment day has passed
 * without the bank confirming them, those the bank has not answered about for
 * BANK_SILENT_DAYS_TOLD days, those that wait for a second signatory, and
 * those whose making the bank never answered. One row for those of which the
 * same is known, the earliest payment day first.
 *
 * Not one of an invoice that needs no payment any more, nor one that still
 * waits for a signature, of a salary the bank shows has left another way, from
 * whichever account (salariesThatLeft): signed, it is paid twice.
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
  const unanswered = inState('day_passed', 'no_answer')
  const notSignedOut = [...states.keys()].filter((order) => order.status === 'awaiting_second_signer' || states.get(order) === 'answer_lost')
  const [paid, paidAnotherWay, viaApi] = await Promise.all([
    paymentsWithOwnDebit(supabase, companyId, unanswered, held.filter((order) => isSigned(order) || unanswered.includes(order))),
    salariesThatLeft(supabase, companyId, notSignedOut.map((order) => ({ ...order, cash_account_id: null }))),
    Promise.all(chunk(waiting.map((order) => order.id), ID_READ_CHUNK).map((ids) => secondSignatureViaApi(supabase, companyId, ids))),
  ])
  const signedHere = new Set(viaApi.flatMap((ids) => [...ids]))
  for (const order of inState('second_signature')) {
    const signing = waiting.filter((other) => other.batch_id === order.batch_id).map((other) => other.id)
    if (!secondSignatureHere(signing, signedHere)) states.set(order, 'second_signature_in_bank')
  }

  const unheard = [...states.keys()].filter((order) => !paid.has(order.id) && !paidAnotherWay.has(order.id))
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
