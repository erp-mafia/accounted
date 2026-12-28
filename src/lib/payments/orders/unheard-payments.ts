/**
 * Payments at the bank that nobody hears the end of.
 *
 * A payment the bank refuses says so (failed-payments.ts), and one nobody has
 * signed is asked for (unsigned-payments.ts). One the bank goes quiet about
 * did neither: it stood on Betalningar as planned and covered its invoice, its
 * salary or its tax, so nothing else asked for them, and the company found out
 * when the supplier or the employee did. Nor did one the bank says it does not
 * find (isNotFoundAtBank), which has probably left all the same.
 *
 * Told in Att göra (lib/worklist payment_failed), derived here on every read,
 * nothing written: a payment leaves when the bank answers, when its debit is
 * matched to it (auto-settle.ts) or booked as what it pays (own-debits.ts), or
 * when a person cancels it, settles one whose making the bank never answered,
 * or says what the online bank shows of one the bank does not find.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { PaymentsUnheardDue } from '@/lib/worklist/types'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '../batch-eligibility'
import { toldTogether } from './failed-payments'
import { maybeSignedOrders } from './maybe-signed'
import { paymentsWithOwnDebit } from './own-debits'
import { salariesThatLeft } from './salary-looks-paid'
import { secondSignatureHere, secondSignatureViaApi, signingsWithOneLetGo } from './second-signature'
import { BANK_HELD_PAYMENT_ORDER_STATUSES, embeddedStatusOf, isBankConfirming, isFullySigned, isNotFoundAtBank, seenAtBankAt, type EmbeddedStatus } from './status'
import type { PaymentOrderRow } from './types'

/**
 * How many days the bank may go without answering about a payment before the
 * company is told in Att göra. Betalningar says it on the payment after one
 * (BANK_SILENT_AFTER_MS): a bank that is down for a day is back the next.
 */
export const BANK_SILENT_DAYS_TOLD = 3

/** Far more payments than a company has at its bank at once: where the read stops, with the last payment days. */
const MOST_HELD = 2_000

interface HeldOrder
  extends Pick<
    PaymentOrderRow,
    | 'id'
    | 'status'
    | 'batch_id'
    | 'salary_run_id'
    | 'employee_id'
    | 'payee_name'
    | 'amount'
    | 'currency'
    | 'requested_execution_date'
    | 'provider_payment_id'
    | 'provider_status_at'
    | 'provider_not_found_at'
    | 'seen_at_bank_at'
    | 'outcome_unknown_at'
    | 'created_at'
  > {
  signing: EmbeddedStatus
  supplier_invoice: EmbeddedStatus
}

/** Whether the bank pays the payment, as far as is known here. */
const hasAllSignatures = (order: HeldOrder) => isFullySigned({ status: order.status, bank_confirming: isBankConfirming(order, embeddedStatusOf(order.signing)) })

/** Whether somebody has signed the payment: the bank pays it, or waits for one more signature. */
const isSigned = (order: HeldOrder) => hasAllSignatures(order) || order.status === 'awaiting_second_signer'

/** When the bank last answered about the payment, or when it was made if it never has. */
const lastAnswerOf = (order: HeldOrder) => order.provider_status_at ?? order.created_at

/**
 * What is known of a payment the bank holds that somebody has to look into, or
 * null for one that is on its way as it should be, or that another row asks
 * for (one nobody has signed). The payment day comes first: past it, the
 * question is whether the money left, whatever the bank said before. Until
 * then one that waits for a second signatory needs that signature, however
 * long the bank has been quiet. One in a BankID the bank has said nothing of
 * for days may be signed, and so may one signed together with a payment that
 * is or may be (maybeSigned, maybe-signed.ts).
 *
 * One the bank does not find is told at once, signed or not, whatever else is
 * known of it: until somebody has looked in the online bank, a new payment of
 * the same amount may be a second one. Seen there it asks for nothing more but
 * the second signature it waits for, unless its payment day has passed since:
 * then whether the money left.
 */
function unheardStateOf(
  order: HeldOrder,
  maybeSigned: boolean,
  now: Date,
): Exclude<PaymentsUnheardDue['state'], 'second_signature_in_bank' | `second_signature_let_go${string}`> | null {
  if (order.outcome_unknown_at) return 'answer_lost'
  if (isNotFoundAtBank(order)) {
    const seen = seenAtBankAt(order)
    const paymentDay = order.requested_execution_date
    const seenInTime = seen !== null && (paymentDay >= todayIsoStockholm(now) || todayIsoStockholm(new Date(seen)) > paymentDay)
    if (seenInTime) return order.status === 'awaiting_second_signer' && paymentDay >= todayIsoStockholm(now) ? 'second_signature' : null
    return hasAllSignatures(order) ? 'not_found' : 'not_found_unsigned'
  }
  const silent = now.getTime() - Date.parse(lastAnswerOf(order)) > BANK_SILENT_DAYS_TOLD * 86_400_000
  if (!isSigned(order) && !maybeSigned && !(silent && order.status === 'awaiting_signature')) return null
  if (order.requested_execution_date < todayIsoStockholm(now)) return 'day_passed'
  if (order.status === 'awaiting_second_signer') return 'second_signature'
  return silent ? 'no_answer' : null
}

/**
 * The payments at the bank that nobody hears the end of (lib/worklist
 * payment_failed), whatever they pay: those the bank does not find, those
 * whose payment day has passed without the bank confirming them, those the bank
 * has not answered about for BANK_SILENT_DAYS_TOLD days, those that wait for a
 * second signatory, and those whose making the bank never answered. One row for
 * those of which the same is known, the earliest payment day first.
 *
 * Not one of an invoice that needs no payment any more, but for one the bank
 * does not find: until somebody has looked, it may leave as a second payment
 * and holds up others. Nor one that still waits for a signature, of a salary
 * the bank shows has left another way, from whichever account
 * (salariesThatLeft): signed, it is paid twice.
 *
 * Throws on a failed read; the worklist soft-fails it.
 */
export async function listUnheardPayments(supabase: SupabaseClient, companyId: string, now: Date = new Date()): Promise<PaymentsUnheardDue[]> {
  const held = await fetchAllRows<HeldOrder>(
    ({ from, to }) =>
      supabase
        .from('payment_orders')
        .select(
          'id, status, batch_id, salary_run_id, employee_id, payee_name, amount, currency, requested_execution_date, provider_payment_id, provider_status_at, provider_not_found_at, seen_at_bank_at, outcome_unknown_at, created_at, signing:payment_order_batches!fk_payment_orders_batch(status), supplier_invoice:supplier_invoices(status)',
        )
        .eq('company_id', companyId)
        .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES])
        .order('requested_execution_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: MOST_HELD },
  )
  const payable: ReadonlySet<string | null> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)
  const maybeSigned = await maybeSignedOrders(supabase, companyId, held)
  const states = new Map<HeldOrder, PaymentsUnheardDue['state']>()
  for (const order of held) {
    const state = unheardStateOf(order, maybeSigned.has(order.id), now)
    if (state && (isNotFoundAtBank(order) || !order.supplier_invoice || payable.has(embeddedStatusOf(order.supplier_invoice)))) states.set(order, state)
  }
  if (states.size === 0) return []

  const known = [...states.keys()]
  const toCountersign = known.filter((order) => order.status === 'awaiting_second_signer')
  // The second signature is given for a whole signing at once, so where is asked of every payment that waits in it.
  const waiting = toCountersign.some((order) => states.get(order) === 'second_signature') ? held.filter((order) => order.status === 'awaiting_second_signer') : []
  const notSignedOut = known.filter((order) => order.status === 'awaiting_second_signer' || states.get(order) === 'answer_lost')
  const [paid, paidAnotherWay, viaApi, withOneLetGo] = await Promise.all([
    paymentsWithOwnDebit(supabase, companyId, known),
    salariesThatLeft(supabase, companyId, notSignedOut.map((order) => ({ ...order, cash_account_id: null }))),
    Promise.all(chunk(waiting.map((order) => order.id), ID_READ_CHUNK).map((ids) => secondSignatureViaApi(supabase, companyId, ids))),
    signingsWithOneLetGo(supabase, companyId, toCountersign.flatMap((order) => order.batch_id ?? [])),
  ])
  const signedHere = new Set(viaApi.flatMap((ids) => [...ids]))
  for (const order of toCountersign) {
    // That nobody may sign it comes before all else that is known of it. One the bank does not find it does not cancel either:
    // a person answers about it, unless they have (then unheardStateOf asks for the signature alone).
    if (order.batch_id && withOneLetGo.has(order.batch_id)) {
      const lost = states.get(order) === 'second_signature' ? 'second_signature_let_go_seen' : 'second_signature_let_go_not_found'
      states.set(order, isNotFoundAtBank(order) ? lost : 'second_signature_let_go')
      continue
    }
    if (states.get(order) !== 'second_signature') continue
    // With one the bank does not find it is not started here (startSecondSignature).
    const signing = waiting.filter((other) => other.batch_id === order.batch_id)
    if (signing.some(isNotFoundAtBank) || !secondSignatureHere(signing.map((other) => other.id), signedHere)) states.set(order, 'second_signature_in_bank')
  }

  const unheard = known.filter((order) => !paid.has(order.id) && !paidAnotherWay.has(order.id))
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
