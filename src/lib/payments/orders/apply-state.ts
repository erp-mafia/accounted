/**
 * Apply what the bank reports about one payment to its order, forward only.
 *
 * A provider may report an earlier status than the one the order already has
 * (a pending code after acceptance, a basket status that lags its payments).
 * Such a report updates provider_status for the record but never moves the
 * order backwards: the move must be one the lifecycle allows
 * (canMovePaymentOrder, the same list the database trigger enforces).
 *
 * What it reports is about one payment, order.provider_payment_id as the
 * caller read it. An order whose payment was cancelled and made anew since
 * (Signera igen) has another one, of which this says nothing.
 *
 * Reading the payment is here too (readPaymentAtBank): "the bank does not find
 * it" is an answer as well, and it is remembered whoever asked.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import {
  isPaymentNotFound,
  PAYMENT_NOT_FOUND,
  PaymentProviderError,
  type PaymentInitiationProvider,
  type PaymentPartyContext,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import { BANK_HELD_PAYMENT_ORDER_STATUSES, canMovePaymentOrder, isNotFoundAtBank, type PaymentOrderStatus } from './status'
import { logPaymentOrderEvents, type PaymentOrderRow } from './types'
import { FAILED_PAYMENT_ORDER_STATUSES } from './failed-payments'

const ENDS_REFUSED: ReadonlySet<PaymentOrderStatus> = new Set(FAILED_PAYMENT_ORDER_STATUSES)

/** An order as far as its payment at the bank is read and remembered. */
export type OrderAtBank = Pick<
  PaymentOrderRow,
  'id' | 'company_id' | 'status' | 'provider_payment_id' | 'provider_payment_product' | 'provider_status_at' | 'provider_not_found_at'
>

/** An update, or a read, of the order only while nobody has heard a new "not found" about it since `order` was read. */
export function whileNotLostSince<Q extends { eq(column: string, value: string): Q; is(column: string, value: null): Q }>(
  query: Q,
  order: Pick<OrderAtBank, 'provider_not_found_at'>,
): Q {
  return order.provider_not_found_at ? query.eq('provider_not_found_at', order.provider_not_found_at) : query.is('provider_not_found_at', null)
}

/**
 * The payment as the bank reports it now. The one way to ask, for every door:
 * a bank that does not find it has that remembered on the order before the
 * caller hears of it (the error is thrown on, as any other failed read is),
 * and one that finds it again has ended that before the caller goes on.
 *
 * Found again is more than received: a bank has answered "received" (its
 * 'submitted') and "not found" about one and the same payment whose BankID had
 * finished, and carried it out. So of a payment it did not find, "received"
 * says nothing new, and every door hears the "not found" that stands.
 */
export async function readPaymentAtBank(
  writer: SupabaseClient,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: OrderAtBank,
  log: Logger,
): Promise<ProviderPaymentState> {
  let state: ProviderPaymentState
  try {
    state = await provider.getPaymentState(party, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic')
  } catch (error) {
    if (isPaymentNotFound(error)) await rememberNotFoundAtBank(writer, order, log)
    throw error
  }
  if (!isNotFoundAtBank(order)) return state
  if (state.status === 'submitted') {
    throw new PaymentProviderError('the bank has only received a payment that it did not find', PAYMENT_NOT_FOUND, false)
  }
  await rememberFoundAgain(writer, order, state, log)
  return state
}

/**
 * The bank answers about a payment it did not find: its answer is newer, which
 * ends the state (isNotFoundAtBank). Not every caller applies what it read
 * (applyProviderState): one that only looks before it signs or cancels does
 * not. Never throws, as rememberNotFoundAtBank: the next status sync writes it.
 */
async function rememberFoundAgain(writer: SupabaseClient, order: OrderAtBank, state: ProviderPaymentState, log: Logger): Promise<void> {
  const { error } = await writer
    .from('payment_orders')
    .update({ provider_status: state.providerStatus || null, provider_status_at: new Date().toISOString() })
    .eq('id', order.id)
    .eq('company_id', order.company_id)
    .eq('provider_payment_id', order.provider_payment_id as string)
    .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES])
  if (error) log.error('a payment the bank finds again could not be marked as such', error, { orderId: order.id })
}

/**
 * The bank does not find the order's payment (isNotFoundAtBank): since when,
 * on the order, and once in its history. Written only by the first to hear it
 * since the bank's last real answer, so a person who has looked is not asked
 * again by a read that began before they answered: of an order read as one the
 * bank does not find, that is one the bank has answered about since
 * (rememberFoundAgain). Never throws: a write that fails is in the error log,
 * and the next status sync hears the same answer.
 */
export async function rememberNotFoundAtBank(writer: SupabaseClient, order: OrderAtBank, log: Logger): Promise<void> {
  try {
    let held = writer
      .from('payment_orders')
      .update({ provider_not_found_at: new Date().toISOString() })
      .eq('id', order.id)
      .eq('company_id', order.company_id)
      .eq('provider_payment_id', order.provider_payment_id as string)
      .in('status', [...BANK_HELD_PAYMENT_ORDER_STATUSES])
    if (isNotFoundAtBank(order)) held = order.provider_status_at ? held.neq('provider_status_at', order.provider_status_at) : held.not('provider_status_at', 'is', null)
    const { data, error } = await whileNotLostSince(held, order).select('id')
    if (error) throw error
    if ((data ?? []).length !== 1) return
    log.warn('the bank does not find a payment it was given: it has probably left all the same', { orderId: order.id, status: order.status })
    await logPaymentOrderEvents(writer, [
      {
        company_id: order.company_id,
        payment_order_id: order.id,
        event_type: 'not_found_at_bank',
        from_status: order.status,
        detail: { provider_payment_id: order.provider_payment_id },
      },
    ], log)
  } catch (error) {
    log.error('a payment the bank does not find could not be marked as such', error as Error, { orderId: order.id })
  }
}

export async function applyProviderState(
  writer: SupabaseClient,
  order: Pick<PaymentOrderRow, 'id' | 'company_id' | 'status' | 'provider_payment_id' | 'provider_not_found_at'>,
  state: ProviderPaymentState,
  actorUserId: string | null,
  log: Logger,
): Promise<PaymentOrderStatus> {
  const now = new Date().toISOString()
  // 'submitted' from the bank only means "received, nothing happened yet". It
  // is never applied as a move: after a finalised signing the bank can still
  // answer RCVD for a moment, and awaiting_signature -> submitted is reserved
  // for our own "signing abandoned, sign again" path.
  const moves =
    state.status !== order.status && state.status !== 'submitted' && canMovePaymentOrder(order.status, state.status)
  const next: PaymentOrderStatus = moves ? state.status : order.status
  const answer = writer
    .from('payment_orders')
    .update({
      provider_status: state.providerStatus || null,
      provider_status_at: now,
      // Undefined keys are left out of the request, so a report that does not
      // move the order writes only the provider columns.
      status: moves ? next : undefined,
      signed_at: moves && (next === 'accepted' || next === 'awaiting_second_signer') ? now : undefined,
      executed_at: moves && next === 'executed' ? now : undefined,
      // The bank's reason for a refusal is kept on the order, as a refused
      // create's is (failOrder): Betalningar, Att göra and the mail read it there.
      // A refusal that names none keeps the reason already held (a failed
      // BankID's, endFailedSigning); any other move ends what held the order.
      provider_error_code: moves ? (state.refusalCode ?? (ENDS_REFUSED.has(next) ? undefined : null)) : undefined,
    })
    .eq('id', order.id)
    .eq('company_id', order.company_id)
    // Compare-and-set on the payment asked about and the status we read: a concurrent writer wins, we re-read next time.
    .eq('provider_payment_id', order.provider_payment_id as string)
    .eq('status', order.status)
  // "Received" never ends a "not found" that another reader heard meanwhile (readPaymentAtBank).
  const { data, error } = await (state.status === 'submitted' ? whileNotLostSince(answer, order) : answer).select('id')
  if (error) throw error
  if (moves && (data ?? []).length === 1) {
    await logPaymentOrderEvents(writer, [
      {
        company_id: order.company_id,
        payment_order_id: order.id,
        event_type: 'status_changed',
        from_status: order.status,
        to_status: next,
        provider_status: state.providerStatus,
        actor_user_id: actorUserId,
        detail: {
          ...(state.messages.length ? { messages: state.messages } : {}),
          // Where the bank takes the second signature, recorded with the move that asks for one (second-signature.ts).
          ...(state.secondSignatureViaApi ? { second_signature_via_api: true } : {}),
        },
      },
    ], log)
    return next
  }
  // Another writer was first, or the payment was made anew since: nobody asks
  // the bank about that one again, so what it said of it stays in the log.
  if (moves) log.warn('bank answer not applied: its order had moved on', { orderId: order.id, providerPaymentId: order.provider_payment_id, providerStatus: state.providerStatus })
  return order.status
}
