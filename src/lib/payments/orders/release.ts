/**
 * Letting go of an order the bank holds nothing for, after cancelling its
 * payment at the bank when there is one. Shared by signing (a signing that
 * cannot go on or whose BankID ended unsigned, a restart that finds a payment
 * gone) and the status sync (a signing nobody finished, an invoice that
 * closed while its payment waited unsigned).
 *
 * The rules (the payment_orders migration, rules 2 and 5):
 *   - Only a confirmed cancel counts (PaymentCancelResult 'cancelled'), or, in
 *     a signing the bank refused for good, a payment it had ended itself
 *     (afterCancel), also when only a later status read says so
 *     (releaseKeptPayment).
 *   - A cancel a person asked for stands until they sign the payment again: the
 *     bank ending it ends the order, which never comes back to be signed.
 *   - The confirmed cancel and the release are written together, by
 *     release_payment_order, so neither is ever kept without the other.
 *   - An order whose invoice no longer needs paying is cancelled, not
 *     approved again.
 *   - Before any bank call the order is read again: one that moved on since
 *     the caller saw it (signed meanwhile, moved to another signing) is left
 *     alone.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { unlinkedVerifikat } from '@/lib/invoices/unlinked-verifikat'
import {
  PaymentProviderError,
  providerWriteOutcome,
  type PaymentCancelResult,
  type PaymentInitiationProvider,
  type PaymentPartyContext,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import { PAYABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/payments/batch-eligibility'
import { applyProviderState } from './apply-state'
import { PERMANENT_SIGNING_FAILURES, REASON_CODE } from './failed-payment-reason'
import { bankRefusedPayment, cancelAskedBy, JOINS_SIGNING } from './order-ending'
import { isEndedByBank } from './status'
import { logPaymentOrderEvents, type PaymentOrderRow } from './types'

const PAYABLE: ReadonlySet<string> = new Set(PAYABLE_SUPPLIER_INVOICE_STATUSES)

/** Who is acting: a person in a request, or the status sync (no user). */
export interface ReleaseActor {
  userId: string | null
  log: Logger
}

export type ReleaseResult = 'approved' | 'cancelled' | 'moved' | 'create_in_progress' | 'error'

/**
 * release_payment_order: back to approved (or cancelled when the invoice no
 * longer needs paying), recording a confirmed cancel in the same transaction.
 * Tried twice; a release that cannot be written after a bank cancel goes to
 * the error log with its ids, and the status sync later reads the payment
 * cancelled at the bank.
 */
export async function releasePaymentOrder(
  writer: SupabaseClient,
  actor: ReleaseActor,
  input: {
    companyId: string
    orderId: string
    batchId: string | null
    providerPaymentId: string | null
    providerStatus: string | null
    reason: string
    errorCode?: string | null
  },
): Promise<ReleaseResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data, error } = await writer.rpc('release_payment_order', {
        p_company_id: input.companyId,
        p_order_id: input.orderId,
        p_batch_id: input.batchId,
        p_provider_payment_id: input.providerPaymentId,
        p_provider_status: input.providerStatus,
        p_reason: input.reason,
        p_error_code: input.errorCode ?? null,
        p_user_id: actor.userId,
      })
      if (!error) {
        const result = data as { ok: boolean; status?: 'approved' | 'cancelled'; code?: string }
        if (result.ok && result.status) return result.status
        return result.code === 'create_in_progress' ? 'create_in_progress' : 'moved'
      }
    } catch {
      // tried again below
    }
  }
  actor.log.error('payment order could not be released', undefined, {
    orderId: input.orderId,
    batchId: input.batchId,
    providerPaymentId: input.providerPaymentId,
    reason: input.reason,
  })
  return 'error'
}

/**
 * Orders whose invoice has a payment verifikat it does not know of: the money
 * may have left already, so nothing more is sent until a person links or
 * reverses it. Throws when the books cannot be read.
 */
export async function ordersAlreadyBooked(
  supabase: SupabaseClient,
  orders: ReadonlyArray<Pick<PaymentOrderRow, 'id' | 'company_id' | 'purpose' | 'supplier_invoice_id'>>,
): Promise<Set<string>> {
  const invoices = new Map<string, Set<string>>()
  const ofInvoices = orders.filter((order) => order.purpose === 'supplier_invoice' && order.supplier_invoice_id)
  for (const { company_id, supplier_invoice_id } of ofInvoices) {
    invoices.set(company_id, (invoices.get(company_id) ?? new Set()).add(supplier_invoice_id!))
  }
  const booked = await Promise.all(
    [...invoices].map(([companyId, ids]) => unlinkedVerifikat(supabase, companyId, [...ids], 'supplier_payment')),
  )
  return new Set(ofInvoices.filter((order) => booked.some((found) => found.has(order.supplier_invoice_id!))).map((order) => order.id))
}

/**
 * Orders whose invoice no longer needs paying: paid, credited, reversed, gone, reduced below the order, or
 * with its payment in the books already (ordersAlreadyBooked).
 * Only an order that pays a supplier invoice can be one. A skattekonto or salary payment has no invoice
 * that could close under it, so it stays payable here, in the signing and in the status sync alike
 * (release_payment_order sends it back to approved for the same reason).
 */
export async function unpayableOrders(writer: SupabaseClient, orders: PaymentOrderRow[]): Promise<Set<string>> {
  const invoiceOrders = orders.filter((o) => o.purpose === 'supplier_invoice')
  const invoiceIds = [...new Set(invoiceOrders.map((o) => o.supplier_invoice_id).filter((id): id is string => Boolean(id)))]
  if (invoiceIds.length === 0) return new Set()
  const { data, error } = await writer
    .from('supplier_invoices')
    .select('id, company_id, status, is_credit_note, remaining_amount')
    .in('id', invoiceIds)
  if (error) throw error
  const invoices = new Map(
    ((data ?? []) as Array<{ id: string; company_id: string; status: string; is_credit_note: boolean | null; remaining_amount: number | null }>).map(
      (invoice) => [invoice.id, invoice],
    ),
  )
  const booked = await ordersAlreadyBooked(writer, invoiceOrders)
  return new Set(
    invoiceOrders
      .filter((order) => {
        const invoice = order.supplier_invoice_id ? invoices.get(order.supplier_invoice_id) : undefined
        return (
          booked.has(order.id) ||
          !invoice ||
          invoice.company_id !== order.company_id ||
          Boolean(invoice.is_credit_note) ||
          !PAYABLE.has(invoice.status) ||
          Number(order.amount) > Number(invoice.remaining_amount ?? 0) + 0.005
        )
      })
      .map((order) => order.id),
  )
}

async function askBankToCancel(
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: PaymentOrderRow,
  log: Logger,
): Promise<{ answer: PaymentCancelResult | null; error: unknown }> {
  try {
    return { answer: await provider.cancelPayment(party, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic'), error: null }
  } catch (error) {
    log.warn('bank payment could not be cancelled', { orderId: order.id, code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR' })
    return { answer: null, error }
  }
}

/** What the order's history says of a cancel: one asked for (cancel_requested), or one the bank did not confirm (error). */
interface CancelEvent {
  event_type: string
  batch_id: string | null
  detail: Record<string, unknown> | null
}

/** Those of the order since it was last put up for signing (JOINS_SIGNING), newest first. */
async function cancelEvents(writer: SupabaseClient, order: Pick<PaymentOrderRow, 'id' | 'company_id'>): Promise<CancelEvent[]> {
  const { data, error } = await writer
    .from('payment_order_events')
    .select('event_type, batch_id, detail')
    .eq('company_id', order.company_id)
    .eq('payment_order_id', order.id)
    .in('event_type', [...JOINS_SIGNING, 'cancel_requested', 'error'])
    .order('occurred_at', { ascending: false })
  if (error) throw error
  const events = (data ?? []) as CancelEvent[]
  const joined = events.findIndex((event) => JOINS_SIGNING.has(event.event_type))
  return joined < 0 ? events : events.slice(0, joined)
}

/** Someone asked to cancel the payment. That stands: the bank ending it is what they asked for, never a reason to offer it to be signed again. */
const cancelAsked = (events: readonly CancelEvent[]): boolean => events.some((event) => event.event_type === 'cancel_requested')

/** The same, asked by a person: one Accounted asked for because the invoice had closed is decided by the invoice as it is now (release_payment_order). */
const personAsked = (events: readonly CancelEvent[]): boolean => events.some((event) => cancelAskedBy(event) === 'person')

/**
 * Where the bank's answer to a cancel leaves the order.
 *   let_go: to be signed again. The bank cancelled the payment, or, in a
 *     signing refused for good, had ended it itself with that refusal (RJCT, as
 *     for the day's limit).
 *   ended: with its payment. The bank cancelled one that a person had asked to
 *     cancel while its BankID was open, and that is what they asked for.
 *   kept: until its status is read, and then it ends with the bank's answer. In
 *     a signing that stops for another reason, a payment the bank ended was
 *     refused for what is in it; or someone had asked to cancel it.
 * With a history that cannot be read, a payment the bank cancelled is let go:
 * one nobody asked to cancel must not end unseen, and nothing of the other
 * leaves without a new BankID. One it ended itself is kept.
 */
async function afterCancel(writer: SupabaseClient, log: Logger, order: PaymentOrderRow, answer: PaymentCancelResult, reason: string): Promise<'let_go' | 'ended' | 'kept'> {
  const cancelled = answer.outcome === 'cancelled'
  if (!cancelled && (!PERMANENT_SIGNING_FAILURES.has(reason) || !isEndedByBank(answer.providerStatus))) return 'kept'
  try {
    const events = await cancelEvents(writer, order)
    if (cancelled) return personAsked(events) ? 'ended' : 'let_go'
    return cancelAsked(events) ? 'kept' : 'let_go'
  } catch (error) {
    log.error(`a payment the bank ended is ${cancelled ? 'let go' : 'kept'}: its history could not be read`, error, { orderId: order.id })
    return cancelled ? 'let_go' : 'kept'
  }
}

/** The bank confirmed the cancel a person had asked for: the order ends on that answer, as on a status read of it (applyProviderState). */
async function endCancelled(writer: SupabaseClient, actor: ReleaseActor, order: PaymentOrderRow, answer: PaymentCancelResult): Promise<'cancelled' | 'kept' | 'moved'> {
  try {
    const state: ProviderPaymentState = { providerStatus: answer.providerStatus || 'CANC', status: 'cancelled', messages: [] }
    return (await applyProviderState(writer, { ...order, status: 'submitted' }, state, actor.userId, actor.log)) === 'cancelled' ? 'cancelled' : 'moved'
  } catch (error) {
    actor.log.error('bank cancelled a payment but its order could not be cancelled', error, { orderId: order.id, providerPaymentId: order.provider_payment_id })
    return 'kept'
  }
}

/**
 * Whether a payment the bank reports cancelled ends its order with it: a
 * person had asked to cancel it, or the bank refused it for what is in it. Any
 * other order goes back to approved, to be signed again. Throws when the
 * history cannot be read.
 */
export async function endsWithItsPayment(writer: SupabaseClient, order: PaymentOrderRow, state: ProviderPaymentState): Promise<boolean> {
  return bankRefusedPayment(state) || personAsked(await cancelEvents(writer, order))
}

/**
 * The bank holds a payment for this order in this signing: cancel it there,
 * and let the order go, or end it, only when nothing is left there (afterCancel).
 * 'kept' leaves the order submitted with its payment id, for a person:
 * Betalningar shows it as a stopped signing (isKeptInStoppedSigning), never
 * as on its way; 'moved' means the order was no longer this payment in this
 * signing, so nothing was asked of the bank. The error it writes for a kept
 * one is what releaseKeptPayment goes by.
 */
export async function cancelAndRelease(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  order: PaymentOrderRow,
  reason: string,
): Promise<'released' | 'cancelled' | 'kept' | 'moved'> {
  const paymentId = order.provider_payment_id
  if (!paymentId) return 'moved'
  const { data: current, error } = await writer
    .from('payment_orders')
    .select('id, status, outcome_unknown_at')
    .eq('id', order.id)
    .eq('company_id', actor.companyId)
    .eq('batch_id', batchId)
    .eq('provider_payment_id', paymentId)
    .maybeSingle()
  const now = current as { status: string; outcome_unknown_at: string | null } | null
  if (error || !now || (now.status !== 'submitted' && now.status !== 'awaiting_signature') || now.outcome_unknown_at) return 'moved'

  // A failed signing leaves its orders signable again, never mid-signing.
  if (now.status === 'awaiting_signature') {
    await writer
      .from('payment_orders')
      .update({ status: 'submitted' })
      .eq('id', order.id)
      .eq('company_id', actor.companyId)
      .eq('batch_id', batchId)
      .eq('status', 'awaiting_signature')
  }

  const { answer } = await askBankToCancel(provider, party, order, actor.log)
  const after = answer ? await afterCancel(writer, actor.log, order, answer, reason) : 'kept'
  if (!answer || after === 'kept') {
    await logPaymentOrderEvents(writer, [
      {
        company_id: actor.companyId,
        payment_order_id: order.id,
        batch_id: batchId,
        event_type: 'error',
        provider_status: answer?.providerStatus ?? null,
        actor_user_id: actor.userId,
        detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: answer?.outcome ?? 'no_answer', provider_payment_id: paymentId, reason },
      },
    ], actor.log)
    return 'kept'
  }
  if (after === 'ended') return endCancelled(writer, actor, order, answer)
  const released = await releasePaymentOrder(writer, actor, {
    companyId: actor.companyId,
    orderId: order.id,
    batchId,
    providerPaymentId: paymentId,
    providerStatus: answer.providerStatus,
    reason,
  })
  if (released === 'approved') return 'released'
  if (released === 'cancelled') return 'cancelled'
  actor.log.error('bank cancelled a payment but its order was not released', undefined, {
    orderId: order.id,
    batchId,
    providerPaymentId: paymentId,
    result: released,
  })
  return 'kept'
}

/**
 * An order kept in a signing the bank refused for good (cancelAndRelease,
 * 'kept'), once a status read says that the bank ended its payment: back to
 * approved, as if the bank had said so at once. Null for every other order,
 * which ends with the bank's answer (applyProviderState): above all one
 * someone asked to cancel, and one whose payment the bank refused for what is
 * in it. A tax payment too: a kept one covers nothing (skattekonto-underway.ts),
 * so another may have been made for the same money by then. Throws when the
 * release cannot be written: the order stays, and the next read tries again.
 */
export async function releaseKeptPayment(
  writer: SupabaseClient,
  actor: ReleaseActor,
  order: PaymentOrderRow,
  state: ProviderPaymentState,
): Promise<'approved' | 'cancelled' | null> {
  if (order.status !== 'submitted' || !order.provider_payment_id || !isEndedByBank(state.providerStatus)) return null
  if (order.purpose === 'skattekonto' || bankRefusedPayment(state)) return null
  const events = await cancelEvents(writer, order)
  if (cancelAsked(events)) return null
  // Of the signing it is in now: payments signed again are in a new one (rebatch_payment_orders_for_signing).
  const kept = events.find(({ batch_id, detail }) => batch_id === order.batch_id && detail?.code === 'BANK_CANCEL_NOT_CONFIRMED' && detail.provider_payment_id === order.provider_payment_id)
  const reason = kept?.detail?.reason
  if (typeof reason !== 'string' || !PERMANENT_SIGNING_FAILURES.has(reason)) return null
  const released = await releasePaymentOrder(writer, actor, {
    companyId: order.company_id,
    orderId: order.id,
    batchId: order.batch_id,
    providerPaymentId: order.provider_payment_id,
    providerStatus: state.providerStatus,
    reason,
  })
  if (released === 'error') throw new Error('a kept payment the bank ended could not be let go')
  return released === 'approved' || released === 'cancelled' ? released : null
}

/** Where stopping a signing left its orders (stopSigningOrders). */
export interface StoppedSigning {
  /** Orders back to approved after the bank confirmed the cancel of their payment, with that payment's id. */
  released: Array<{ order: PaymentOrderRow; providerPaymentId: string }>
  /** Orders whose cancel the bank did not confirm: still submitted with their payment id, for a person. */
  kept: string[]
  /** Orders the stop cancelled with their payment: a person had asked for it, or the invoice no longer needs paying. Not to be signed again. */
  cancelled: string[]
}

/**
 * A signing that cannot go on, or whose BankID ended unsigned. Each of its
 * orders ends where the bank leaves it: a payment that exists is cancelled
 * there first (cancelAndRelease, which reads the order again before asking
 * the bank); a claimed order that was never sent is released. An order with
 * a create in flight, an unknown outcome, or one already handled by the
 * caller is left alone. The signing batch ends as failed. Shared by the
 * signing (signing.ts) and the status sync, so a signing ends the same way
 * whichever of them sees it end.
 */
export async function stopSigningOrders(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  orders: readonly PaymentOrderRow[],
  reason: string,
  handled: ReadonlySet<string> = new Set(),
): Promise<StoppedSigning> {
  const stopped: StoppedSigning = { released: [], kept: [], cancelled: [] }
  for (const order of orders) {
    if (handled.has(order.id) || order.create_started_at || order.outcome_unknown_at) continue
    if (order.provider_payment_id && (order.status === 'submitted' || order.status === 'awaiting_signature')) {
      const result = await cancelAndRelease(writer, actor, provider, party, batchId, order, reason)
      if (result === 'released') stopped.released.push({ order, providerPaymentId: order.provider_payment_id })
      else if (result !== 'moved') stopped[result].push(order.id)
    } else if (!order.provider_payment_id && order.status === 'submitted') {
      const result = await releasePaymentOrder(writer, actor, {
        companyId: actor.companyId,
        orderId: order.id,
        batchId,
        providerPaymentId: null,
        providerStatus: null,
        reason,
      })
      if (result === 'cancelled') stopped.cancelled.push(order.id)
    }
  }
  await writer
    .from('payment_order_batches')
    .update({ status: 'failed' })
    .eq('id', batchId)
    .eq('company_id', actor.companyId)
    .in('status', ['created', 'awaiting_signature'])
  return stopped
}

/** A payment the bank refused, and its reason as a code (FORMAT_ERROR, CREDITOR_ACCOUNT_INVALID). */
export interface RefusedPayment {
  id: string
  code: string
}

/**
 * Codes by which the bank fails a whole signing for what is in one of its
 * payments, without saying which: Open Payments says to read each payment's
 * status. Every other code is about the BankID or the signer.
 */
const REFUSED_FOR_A_PAYMENT: ReadonlySet<string> = new Set(['PAYMENT_FAILED', 'BASKET_PAYMENTS_PARTIALLY_REJECTED'])

/** The reads only explain an ending already made: past this long none is started, so the answer still reaches the person. */
const REFUSED_READS_MS = 20_000
/** A bank that has not answered this many of them is not asked about the rest. */
const REFUSED_READS_FAILED_MAX = 3

/**
 * Which payments of a refused signing the bank refused, read from each
 * payment's own status. Asked after the cancels: the one refused keeps its
 * reason there when it is closed (CANC with FORMAT_ERROR), the others have
 * none. A payment that cannot be read is left out.
 *
 * The bank may have left a cancel unconfirmed and still have closed the
 * payment with its signing. The status it reports is then applied to the order
 * it kept (applyProviderState, as the status sync does minutes later), so the
 * order is not shown as on its way and what it pays can be paid again at once.
 */
async function refusedPayments(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  payments: ReadonlyArray<{ id: string; providerPaymentId: string; product: string; kept: boolean }>,
): Promise<RefusedPayment[]> {
  const refused: RefusedPayment[] = []
  const until = Date.now() + REFUSED_READS_MS
  let failed = 0
  for (const payment of payments) {
    if (Date.now() > until || failed >= REFUSED_READS_FAILED_MAX) break
    try {
      const state = await provider.getPaymentState(party, payment.providerPaymentId, payment.product)
      const code = state.refusalCode
      // A payment that only repeats how the signing failed is not the one it failed for.
      if (code && !REFUSED_FOR_A_PAYMENT.has(code) && REASON_CODE.test(code)) refused.push({ id: payment.id, code })
      if (payment.kept) await applyToKept(writer, actor, batchId, payment, state)
    } catch (error) {
      failed += 1
      actor.log.warn('payment of a refused signing could not be read', { orderId: payment.id, code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR' })
    }
  }
  return refused
}

/** Applied only while the order still holds this very payment in this signing: a later payment of the order is another one. */
async function applyToKept(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  batchId: string,
  payment: { id: string; providerPaymentId: string },
  state: ProviderPaymentState,
): Promise<void> {
  const { data, error } = await writer
    .from('payment_orders')
    .select('id')
    .eq('id', payment.id)
    .eq('company_id', actor.companyId)
    .eq('batch_id', batchId)
    .eq('provider_payment_id', payment.providerPaymentId)
    .eq('status', 'submitted')
    .maybeSingle()
  if (error) throw error
  if (data) await applyProviderState(writer, { id: payment.id, company_id: actor.companyId, status: 'submitted', provider_payment_id: payment.providerPaymentId }, state, actor.userId, actor.log)
}

/**
 * A signing whose BankID the bank reports failed (cancelled, abandoned,
 * expired, or refused for good): nobody signed, and the bank pays nothing
 * unsigned, so its payments are cancelled at the bank and its orders let go
 * (stopSigningOrders), whichever of the signing poll and the status sync sees
 * it first (crm#1470). Only while the signing still waits for that very
 * attempt (a restart since has its own authorisation id), and only the caller
 * that ends it cancels. The signing is failed before the first cancel:
 * nothing offers a failed signing to be signed again, so no restart starts on
 * payments being cancelled. Null when the attempt was no longer current:
 * nothing was done.
 *
 * `failure.providerCode` is the bank's own code for the failed BankID. An
 * order whose cancel the bank did not confirm keeps it as its reason
 * (provider_error_code): the bank may reject that payment later without
 * naming one, and the person then still sees why it failed.
 *
 * When the bank refused the signing for one of its payments
 * (REFUSED_FOR_A_PAYMENT), the answer names that payment, and its history
 * records the reason (refusedPayments).
 */
export async function endFailedSigning(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  signing: { batchId: string; authorisationId: string },
  orders: readonly PaymentOrderRow[],
  failure: { reason: string; detail: Record<string, unknown>; providerCode?: string | null },
): Promise<(StoppedSigning & { refused: RefusedPayment[] }) | null> {
  const { data: ended } = await writer
    .from('payment_order_batches')
    .update({ status: 'failed' })
    .eq('id', signing.batchId)
    .eq('company_id', actor.companyId)
    .eq('status', 'awaiting_signature')
    .eq('provider_authorisation_id', signing.authorisationId)
    .select('id')
  if ((ended ?? []).length !== 1) return null
  await logPaymentOrderEvents(writer, [
    { company_id: actor.companyId, batch_id: signing.batchId, event_type: 'error', actor_user_id: actor.userId, detail: failure.detail },
  ], actor.log)
  // What the bank holds, taken before the orders are let go: a released order no longer names its payment.
  const payments = orders.flatMap((o) => (o.provider_payment_id ? [{ id: o.id, providerPaymentId: o.provider_payment_id, product: o.provider_payment_product ?? 'domestic' }] : []))
  const stopped = await stopSigningOrders(writer, actor, provider, party, signing.batchId, orders, failure.reason)
  if (failure.providerCode && stopped.kept.length > 0) {
    // Only while the order is still held unsigned: a status the bank gave since then has its own reason.
    const { error } = await writer
      .from('payment_orders')
      .update({ provider_error_code: failure.providerCode })
      .eq('company_id', actor.companyId)
      .eq('batch_id', signing.batchId)
      .eq('status', 'submitted')
      .in('id', stopped.kept)
    if (error) actor.log.warn('the signing failure reason was not kept on its held orders', { batchId: signing.batchId, code: failure.providerCode })
  }
  if (!failure.providerCode || !REFUSED_FOR_A_PAYMENT.has(failure.providerCode)) return { ...stopped, refused: [] }

  // Only the payments this ending let go or kept: one that moved on meanwhile is no longer this signing's.
  const ours = new Set([...stopped.kept, ...stopped.released.map((r) => r.order.id)])
  const refused = await refusedPayments(
    writer,
    actor,
    provider,
    party,
    signing.batchId,
    payments.filter((p) => ours.has(p.id)).map((p) => ({ ...p, kept: stopped.kept.includes(p.id) })),
  )
  if (refused.length > 0) {
    await logPaymentOrderEvents(writer, refused.map(({ id, code }) => (
      { company_id: actor.companyId, payment_order_id: id, batch_id: signing.batchId, event_type: 'error' as const, actor_user_id: actor.userId, detail: { code, stage: 'payment_refused' } }
    )), actor.log)
  }
  return { ...stopped, refused }
}

/**
 * An order's payment waits unsigned at the bank and its invoice no longer
 * needs paying: cancel the payment there. A confirmed cancel cancels the
 * order (release_payment_order finds the invoice closed), or lets it go back
 * to approved when only the books say the invoice is paid. A cancel that never
 * reached the bank is tried again later ('retry'); any other answer holds the
 * order for a person ('held'), recorded as a cancel_requested event that the
 * status sync does not repeat.
 */
export async function cancelForClosedInvoice(
  writer: SupabaseClient,
  actor: ReleaseActor,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: PaymentOrderRow,
): Promise<'cancelled' | 'released' | 'held' | 'retry' | 'moved'> {
  const paymentId = order.provider_payment_id
  if (!paymentId || order.status !== 'submitted') return 'moved'
  const { data: current, error: currentError } = await writer
    .from('payment_orders')
    .select('id')
    .eq('id', order.id)
    .eq('company_id', order.company_id)
    .eq('status', 'submitted')
    .eq('provider_payment_id', paymentId)
    .maybeSingle()
  // Unread is not "moved": nothing was asked of the bank, so the next run asks again.
  if (currentError) return 'retry'
  if (!current) return 'moved'
  const { answer, error } = await askBankToCancel(provider, party, order, actor.log)
  if (!answer && providerWriteOutcome(error) === 'not_sent') return 'retry'
  if (answer?.outcome === 'cancelled') {
    const released = await releasePaymentOrder(writer, actor, {
      companyId: order.company_id,
      orderId: order.id,
      batchId: order.batch_id,
      providerPaymentId: paymentId,
      providerStatus: answer.providerStatus,
      reason: 'INVOICE_CLOSED',
    })
    if (released === 'cancelled') return 'cancelled'
    if (released === 'approved') return 'released'
    return released === 'moved' ? 'moved' : 'held'
  }
  await logPaymentOrderEvents(writer, [
    {
      company_id: order.company_id,
      payment_order_id: order.id,
      batch_id: order.batch_id,
      event_type: 'cancel_requested',
      from_status: order.status,
      provider_status: answer?.providerStatus ?? null,
      actor_user_id: actor.userId,
      detail: {
        source: 'invoice_closed',
        provider_payment_id: paymentId,
        answer: answer?.outcome ?? 'no_answer',
        provider_code: error instanceof PaymentProviderError ? error.code : null,
      },
    },
  ], actor.log)
  return 'held'
}
