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
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { ProviderPaymentState } from '@/lib/payments/initiation/provider'
import { canMovePaymentOrder, type PaymentOrderStatus } from './status'
import { logPaymentOrderEvents, type PaymentOrderRow } from './types'
import { FAILED_PAYMENT_ORDER_STATUSES } from './failed-payments'

const ENDS_REFUSED: ReadonlySet<PaymentOrderStatus> = new Set(FAILED_PAYMENT_ORDER_STATUSES)

export async function applyProviderState(
  writer: SupabaseClient,
  order: Pick<PaymentOrderRow, 'id' | 'company_id' | 'status' | 'provider_payment_id'>,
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
  const { data, error } = await writer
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
    .select('id')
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
