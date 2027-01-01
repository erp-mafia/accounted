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
 *     (afterCancel). When the bank does not confirm it, the payment's status
 *     decides, read at once and again later (releaseKeptPayment): the bank has
 *     ended it, or holds it unsigned and nobody can have signed it.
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
import { isUnsignedProviderStatus } from '@/lib/payments/initiation/connect'
import { paymentOrderPayeeKey, type PaymentOrderPayeeSource } from '@/lib/payments/payee-change'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { applyProviderState } from './apply-state'
import { isAboutSigning, isUnexplainedStop, REASON_CODE, refusesSigningForGood, saysBankIdEnded } from './failed-payment-reason'
import { bankRefusedPayment, cancelAskedBy, JOINS_SIGNING, isReasonReadLater, signingFailureCode } from './order-ending'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES, isEndedByBank, isKeptInStoppedSigning, type PaymentOrderStatus } from './status'
import { logPaymentOrderEvents, type PaymentOrderBatchRow, type PaymentOrderRow } from './types'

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
 * The status the bank gave goes with it: of one it still holds unsigned the
 * database records that it was left there, not that it was cancelled.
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
  provider_status: string | null
  detail: Record<string, unknown> | null
  occurred_at: string
}

/**
 * Those of the order since it was last put up for signing (JOINS_SIGNING),
 * newest first, and whether its payment has been in another signing before
 * (rebatch_payment_orders_for_signing), whose BankID may have signed it.
 */
async function cancelHistory(writer: SupabaseClient, order: Pick<PaymentOrderRow, 'id' | 'company_id'>): Promise<{ events: CancelEvent[]; moved: boolean }> {
  const { data, error } = await writer
    .from('payment_order_events')
    .select('event_type, batch_id, provider_status, detail, occurred_at')
    .eq('company_id', order.company_id)
    .eq('payment_order_id', order.id)
    .in('event_type', [...JOINS_SIGNING, 'cancel_requested', 'error'])
    .order('occurred_at', { ascending: false })
  if (error) throw error
  const events = (data ?? []) as CancelEvent[]
  const since = (types: (type: string) => boolean) => {
    const from = events.findIndex((event) => types(event.event_type))
    return from < 0 ? events : events.slice(0, from)
  }
  return {
    events: since((type) => JOINS_SIGNING.has(type)),
    // Since it was sent: a payment made before that is another one.
    moved: since((type) => type === 'submitted').some((event) => event.event_type === 'rebatched' && Boolean(event.detail?.from_batch_id)),
  }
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
  if (!cancelled && (!refusesSigningForGood(reason) || !isEndedByBank(answer.providerStatus))) return 'kept'
  try {
    const { events } = await cancelHistory(writer, order)
    if (cancelled) return personAsked(events) ? 'ended' : 'let_go'
    return cancelAsked(events) ? 'kept' : 'let_go'
  } catch (error) {
    log.error(`a payment the bank ended is ${cancelled ? 'let go' : 'kept'}: its history could not be read`, error, { orderId: order.id })
    return cancelled ? 'let_go' : 'kept'
  }
}

/** The bank confirmed the cancel a person had asked for, or can no longer carry the payment out: the order ends on that answer, as on a status read of it (applyProviderState). */
async function endCancelled(writer: SupabaseClient, actor: ReleaseActor, order: PaymentOrderRow, answer: Pick<PaymentCancelResult, 'providerStatus'>): Promise<'cancelled' | 'kept' | 'moved'> {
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
  return bankRefusedPayment(state) || personAsked((await cancelHistory(writer, order)).events)
}

/**
 * The bank holds a payment for this order in this signing: cancel it there,
 * and let the order go, or end it, only when nothing is left there (afterCancel).
 * 'kept' leaves the order submitted with its payment id until the bank's
 * status of the payment lets it go (releaseKeptPayment) or a person cancels
 * it: Betalningar shows it as a stopped signing (isKeptInStoppedSigning),
 * never as on its way; 'moved' means the order was no longer this payment in
 * this signing, so nothing was asked of the bank. The error it writes for a
 * kept one says why and when its signing stopped.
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
 * How long the bank gets to say why it stopped a signing it gave no reason
 * for (isUnexplainedStop), before a payment it still holds unsigned is let
 * go: nobody reads that payment afterwards, so its reason would be lost. The
 * banks that closed such payments by themselves had done so within a minute or
 * two. The screen follows a stopped signing a little longer (FOLLOW_STOP_MS,
 * signing.ts).
 */
export const REASON_WAIT_MS = 2 * 60_000

/** Past this a kept payment is left for a person, who may have paid another way by then. */
const SIGN_AGAIN_WITHIN_MS = 24 * 60 * 60_000
/** The call that stops a signing has cancelled its payments by then: the maxDuration of its route. */
const STOPPING_MS = 5 * 60_000

/** A signing that stopped, as its row and its own events tell it (loadStop). */
export interface Stop {
  status: PaymentOrderBatchRow['status']
  /** How its last BankID ended (signingFailureCode), or the reason the bank gave on a payment since; null when none ended it. */
  code: string | null
  /**
   * When it stopped, by its own history. A signing refused before its BankID
   * has no event of that: when it was made, the earliest it can have stopped.
   * Never the row's updated_at, which any later write of the row moves.
   */
  at: number
  /**
   * When its last BankID was started, or the signing made when none was. The
   * person may have paid another way from then on: that the BankID ended is
   * told when the bank is asked, which may be long afterwards.
   */
  since: string
  /** When its row was last written: the call that stopped it may be at work, though its history does not say so yet (STOPPING_MS). */
  written: number
  /**
   * Its last BankID. 'ended': the bank said how, so nobody signed with it, and
   * it starts no second one on the payment. 'none': none was started.
   * 'unknown': its payments may be signed, and a bank can answer RCVD for
   * hours after a signature.
   */
  bankId: 'ended' | 'none' | 'unknown'
}

/**
 * Whether an error of the signing itself is the bank's word on how the BankID
 * ended. The signing poll records what it was told while the person signs, the
 * status sync what it was told afterwards (SIGNING_ABANDONED), null when the
 * bank only said that the BankID failed.
 */
function bankIdEnded(detail: Record<string, unknown>): boolean {
  if (detail.code === 'SIGNING_ABANDONED') return 'provider_code' in detail && saysBankIdEnded(detail.provider_code ?? 'SCA_FAILED', { attended: false })
  return detail.stage === 'signing' && !isReasonReadLater(detail) && saysBankIdEnded(detail.code, { attended: true })
}

/** When the last BankID of a signing was started, or the signing made when none was (Stop since). */
const startOf = (signing: Pick<PaymentOrderBatchRow, 'created_at' | 'signing_started_at'>): string => signing.signing_started_at ?? signing.created_at

/**
 * How a signing stopped, from its row and its history. A BankID start whose
 * answer was lost counts as one (signing_started_at, beginSca), and so does
 * the one behind a refusal to start another (endUnrepeatableSigning). Null for
 * a signing that is gone or was signed.
 */
async function loadStop(writer: SupabaseClient, companyId: string, batchId: string): Promise<Stop | null> {
  const { data, error } = await writer
    .from('payment_order_batches')
    .select('status, created_at, updated_at, signed_at, signing_started_at')
    .eq('id', batchId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  const signing = data as Pick<PaymentOrderBatchRow, 'status' | 'created_at' | 'updated_at' | 'signed_at' | 'signing_started_at'> | null
  if (!signing || signing.signed_at) return null
  const { data: rows, error: eventsError } = await writer
    .from('payment_order_events')
    .select('detail, occurred_at')
    .eq('company_id', companyId)
    .eq('batch_id', batchId)
    .is('payment_order_id', null)
    .eq('event_type', 'error')
    .order('occurred_at', { ascending: false })
    .limit(100)
  if (eventsError) throw eventsError
  const errors = ((rows ?? []) as Array<{ detail: Record<string, unknown> | null; occurred_at: string }>).map((e) => ({ detail: e.detail ?? {}, at: Date.parse(e.occurred_at) }))
  const failures = errors.filter((e) => signingFailureCode(e.detail) !== null)
  const startedAt = signing.signing_started_at === null ? 0 : Date.parse(signing.signing_started_at)
  const noOther = errors.find((e) => e.detail.stage === 'restart')
  const stopped = errors.find((e) => e === noOther || (failures.includes(e) && !isReasonReadLater(e.detail)))
  return {
    status: signing.status,
    code: failures[0] ? signingFailureCode(failures[0].detail) : null,
    at: stopped?.at ?? Date.parse(signing.created_at),
    since: startOf(signing),
    written: Date.parse(signing.updated_at),
    bankId: startedAt === 0 && !noOther ? 'none' : errors.some((e) => e.at >= startedAt && bankIdEnded(e.detail)) ? 'ended' : 'unknown',
  }
}

/**
 * The bank gave no reason for the stop, and one of the signing's payments
 * carries it (isAboutSigning): it is the reason of the whole signing, kept in
 * the signing's history as if the bank had said so at once.
 */
async function recordSigningReason(
  writer: SupabaseClient,
  actor: ReleaseActor,
  signing: { companyId: string; batchId: string },
  state: ProviderPaymentState,
  stop: Stop,
): Promise<void> {
  const code = state.refusalCode
  if (!code || !isUnexplainedStop(stop.code) || isUnexplainedStop(code) || !isAboutSigning(code)) return
  await logPaymentOrderEvents(writer, [
    { company_id: signing.companyId, batch_id: signing.batchId, event_type: 'error', actor_user_id: actor.userId, detail: { code, stage: 'signing', read_from: 'payment' } },
  ], actor.log)
  stop.code = code
}

/** The bank ended the payment for a reason that is not the signing's (isAboutSigning), nor the one the signing failed with. */
const hasReasonOfItsOwn = ({ refusalCode: code }: ProviderPaymentState, stop: Stop): boolean => Boolean(code) && code !== stop.code && !isAboutSigning(code!)

/**
 * The payments whose amount has grown since then: more tax for a day that has
 * an unsigned payment is added to that one, however old it is
 * (create_skattekonto_payment_order).
 */
async function addedToSince(writer: SupabaseClient, companyId: string, since: string): Promise<string[]> {
  const events = await fetchAllRows<{ payment_order_id: string }>(({ from, to }) =>
    writer
      .from('payment_order_events')
      .select('payment_order_id')
      .eq('company_id', companyId)
      .eq('event_type', 'edited')
      .eq('detail->>reason', 'amount_added')
      .gt('occurred_at', since)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return [...new Set(events.map((event) => event.payment_order_id))]
}

/**
 * Another payment of the same kind to the same account has been made since the
 * signing's last BankID was started (Stop since), or added to, and may pay the
 * same. One made before it, and signed afterwards, is one the company had
 * ordered beside it (next month's tax, another rent), not in its place. Asked
 * only where a payment kept at the bank stops nobody from making one: of an
 * invoice, a salary or an utlägg there is one order at a time, a payment to
 * the tax account or a manual one is made again at any time.
 */
async function madeAgainSince(writer: SupabaseClient, order: PaymentOrderRow, since: string): Promise<boolean> {
  if (order.purpose !== 'skattekonto' && order.purpose !== 'manual') return false
  type Other = PaymentOrderPayeeSource & { status: string }
  const others = () =>
    writer
      .from('payment_orders')
      .select('status, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban')
      .eq('company_id', order.company_id)
      .eq('purpose', order.purpose)
  const addedTo = order.purpose === 'skattekonto' ? await addedToSince(writer, order.company_id, since) : []
  const [made, grown] = await Promise.all([
    fetchAllRows<Other>(({ from, to }) => others().gt('created_at', since).order('id', { ascending: true }).range(from, to)),
    readInSlices<Other>(addedTo, (slice) => others().in('id', slice)),
  ])
  if (grown.error) throw grown.error
  const payee = paymentOrderPayeeKey(order)
  return [...made, ...grown.data].some((other) => !ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(other.status) && paymentOrderPayeeKey(other) === payee)
}

/**
 * An order kept in a signing that stopped (cancelAndRelease, 'kept'), once a
 * status read says that nothing of its payment is left to sign: back to
 * approved, as if the bank had confirmed the cancel at once. Either the bank
 * has ended the payment, or it holds it unsigned, which it never carries out,
 * and nobody can have signed it, in this signing (Stop bankId) or in another
 * before it: it is then left there (release_payment_order). One the bank holds
 * after a stop it gave no reason for is first given REASON_WAIT_MS to get one.
 *
 * Null for every other order, which follows the bank's answer
 * (applyProviderState): above all one whose payment the bank refused for what
 * is in it, one someone asked to cancel that the bank has ended, and one that
 * may have been paid another way (it stopped too long ago, madeAgainSince).
 * One a person asked to cancel ends here when the bank only holds it unsigned
 * and nobody can have signed it. 'submitted' leaves the order as it is: the
 * call that stopped the signing has yet to cancel the payment, or its status
 * there is no signature: the bank repeats what it answered a cancel with that
 * it wants signed (SEB: ACTC, then CANC within minutes), or has validated a
 * payment nobody can have signed (ACTC), unless it was too late to cancel.
 * Throws when the release cannot be written: the order stays, and the next
 * read tries again.
 */
async function releaseKeptPayment(
  writer: SupabaseClient,
  actor: ReleaseActor,
  order: PaymentOrderRow,
  state: ProviderPaymentState,
  known: Stop | null,
): Promise<'approved' | 'cancelled' | 'submitted' | null> {
  const ended = isEndedByBank(state.providerStatus)
  if (order.status !== 'submitted' || !order.provider_payment_id || !order.batch_id) return null
  if (ended && bankRefusedPayment(state)) return null
  const stop = known ?? (await loadStop(writer, order.company_id, order.batch_id))
  if (!stop || !isKeptInStoppedSigning(order, stop.status)) return null

  const { events, moved } = await cancelHistory(writer, order)
  const nobodySigned = stop.bankId !== 'unknown' && !moved
  // Newest first. The stop's own names the signing, a person's does not.
  const unconfirmed = events.filter(({ detail }) => detail?.code === 'BANK_CANCEL_NOT_CONFIRMED')
  const kept = unconfirmed.find(({ batch_id }) => batch_id === order.batch_id)
  const age = Date.now() - Math.max(stop.at, kept ? Date.parse(kept.occurred_at) : 0)
  if (!kept && Math.min(age, Date.now() - stop.written) < STOPPING_MS) return 'submitted'
  if (ended) {
    if (cancelAsked(events) || hasReasonOfItsOwn(state, stop)) return null
  } else if (!isUnsignedProviderStatus(state.providerStatus)) {
    const cancelWaits = unconfirmed.some(({ detail, provider_status }) => detail?.answer === 'needs_authorisation' && provider_status === state.providerStatus)
    const onlyValidated = nobodySigned && state.providerStatus === 'ACTC' && !unconfirmed.some(({ detail }) => detail?.answer === 'too_late')
    return cancelWaits || onlyValidated ? 'submitted' : null
  } else {
    if (!nobodySigned) return null
    if (personAsked(events)) return (await endCancelled(writer, actor, order, state)) === 'cancelled' ? 'cancelled' : null
  }
  if (age > SIGN_AGAIN_WITHIN_MS || (await madeAgainSince(writer, order, stop.since))) return null
  if (!ended && age < REASON_WAIT_MS && isUnexplainedStop(stop.code)) return null

  await recordSigningReason(writer, actor, { companyId: order.company_id, batchId: order.batch_id }, state, stop)
  const why = refusesSigningForGood(stop.code) ? stop.code : (kept?.detail?.reason ?? stop.code)
  const released = await releasePaymentOrder(writer, actor, {
    companyId: order.company_id,
    orderId: order.id,
    batchId: order.batch_id,
    providerPaymentId: order.provider_payment_id,
    providerStatus: state.providerStatus,
    reason: typeof why === 'string' ? why : 'SIGNING_STOPPED',
  })
  if (released === 'error') throw new Error('a kept payment could not be let go')
  return released === 'approved' || released === 'cancelled' ? released : null
}

/**
 * What the bank's status of a payment does to its order: one kept in a stopped
 * signing may be let go (releaseKeptPayment), any other follows the bank
 * (applyProviderState). One left as it is has the bank's answer written on it
 * all the same: the status sync reads the oldest answer first, and asks less
 * often about a payment it has had none of for hours (isDueForStatusRead).
 */
export async function followPayment(
  writer: SupabaseClient,
  actor: ReleaseActor,
  order: PaymentOrderRow,
  state: ProviderPaymentState,
  stop: Stop | null = null,
): Promise<PaymentOrderStatus> {
  const kept = await releaseKeptPayment(writer, actor, order, state, stop)
  if (kept === 'approved' || kept === 'cancelled') return kept
  return applyProviderState(writer, order, kept === 'submitted' ? { ...state, status: kept } : state, actor.userId, actor.log)
}

/** Where stopping a signing left its orders (stopSigningOrders). */
export interface StoppedSigning {
  /** Orders back to approved: the bank confirmed the cancel of their payment, or it can no longer be signed. With that payment's id. */
  released: Array<{ order: PaymentOrderRow; providerPaymentId: string }>
  /** Orders back to approved that never reached the bank. */
  unsent: string[]
  /** Orders the bank has neither confirmed the cancel of nor said enough about to let go: still submitted with their payment id. */
  kept: string[]
  /** Orders the stop cancelled with their payment: a person had asked for it, the bank refused what is in it, or the invoice no longer needs paying. Not to be signed again. */
  cancelled: string[]
  /** The payments the bank stopped the whole signing for (readStoppedPayments). */
  refused: RefusedPayment[]
  /** Why the bank stopped the signing, when it gave no reason at first and one of the payments carries it. */
  code: string | null
}

/**
 * A signing that cannot go on, or whose BankID ended unsigned. Each of its
 * orders ends where the bank leaves it: a payment that exists is cancelled
 * there first (cancelAndRelease, which reads the order again before asking
 * the bank); a claimed order that was never sent is released. An order with
 * a create in flight, an unknown outcome, or one already handled by the
 * caller is left alone. The signing batch ends as failed, and then the
 * payments whose cancel the bank did not confirm are read there, so that one
 * nothing can be signed of any more is let go at once (readStoppedPayments).
 * Shared by the signing (signing.ts) and the status sync, so a signing ends
 * the same way whichever of them sees it end.
 *
 * stop: how its BankID ended, when that is what stops it (endFailedSigning).
 */
export async function stopSigningOrders(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  orders: readonly PaymentOrderRow[],
  reason: string,
  { handled = new Set(), stop = null }: { handled?: ReadonlySet<string>; stop?: Stop | null } = {},
): Promise<StoppedSigning> {
  const stopped: StoppedSigning = { released: [], unsent: [], kept: [], cancelled: [], refused: [], code: null }
  // Before the first cancel, and all at once: cut short in between, the stop
  // must leave no order waiting for a BankID in a signing that has ended,
  // where nothing moves it. Submitted, it is one the bank keeps
  // (isKeptInStoppedSigning), which the status sync follows.
  const { error: backError } = await writer
    .from('payment_orders')
    .update({ status: 'submitted' })
    .eq('company_id', actor.companyId)
    .eq('batch_id', batchId)
    .eq('status', 'awaiting_signature')
  if (backError) actor.log.error('orders of a stopped signing could not go back to submitted', backError, { batchId })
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
      else if (result === 'approved') stopped.unsent.push(order.id)
    }
  }
  await writer
    .from('payment_order_batches')
    .update({ status: 'failed' })
    .eq('id', batchId)
    .eq('company_id', actor.companyId)
    .in('status', ['created', 'awaiting_signature'])

  const kept = orders.filter((order) => stopped.kept.includes(order.id)).map((order) => ({ ...order, status: 'submitted' as const }))
  const read = await readStoppedPayments(writer, actor, provider, party, batchId, { kept, released: stop ? stopped.released.map(({ order }) => order) : [], stop })
  for (const order of kept) {
    const now = read.settled.get(order.id)
    if (!now) continue
    stopped.kept = stopped.kept.filter((id) => id !== order.id)
    if (now === 'approved') stopped.released.push({ order, providerPaymentId: order.provider_payment_id as string })
    else if (now === 'cancelled') stopped.cancelled.push(order.id)
  }
  return { ...stopped, refused: read.refused, code: read.code }
}

/** A payment the bank refused, and its reason as a code (FORMAT_ERROR, CREDITOR_ACCOUNT_INVALID). */
export interface RefusedPayment {
  id: string
  code: string
}

/** The reads only settle and explain an ending already made: past this long none is started, so the answer still reaches the person. */
const STOP_READS_MS = 20_000
/** A bank that has not answered this many of them is not asked about the rest. */
const STOP_READS_FAILED_MAX = 3

/** What the bank's own status of a stopped signing's payments said (readStoppedPayments). */
export interface StoppedPaymentsRead {
  /** Where each kept order went, by its id; one the bank still keeps is not here. */
  settled: Map<string, PaymentOrderStatus>
  refused: RefusedPayment[]
  code: string | null
}

/**
 * Reads the payments of a signing that has stopped at the bank, asked after
 * the cancels. One it kept is followed (followPayment): let go when nothing of
 * it can be signed any more, ended when the bank has refused it.
 *
 * When the bank gave no reason for the stop (isUnexplainedStop), the payments
 * carry it: about one of them, which the answer names and its history records
 * (the one refused keeps its reason when it is closed, CANC with FORMAT_ERROR,
 * and the others have none), or about the signing (recordSigningReason). Then
 * the payments it let go are read as well. A payment that cannot be read is
 * left out, and a kept one is read again by the signing poll or the status
 * sync.
 *
 * kept: orders submitted with their payment in this signing. released: ones it
 * let go. stop: how it stopped, read here when the caller does not know.
 */
export async function readStoppedPayments(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  batchId: string,
  { kept, released = [], stop: known = null }: { kept: readonly PaymentOrderRow[]; released?: readonly PaymentOrderRow[]; stop?: Stop | null },
): Promise<StoppedPaymentsRead> {
  const read: StoppedPaymentsRead = { settled: new Map(), refused: [], code: null }
  if (kept.length + released.length === 0) return read
  const loaded = known ?? (await loadStop(writer, actor.companyId, batchId).catch((error: unknown) => {
    actor.log.warn('a stopped signing could not be read, its payments are not followed now', { batchId, error: error instanceof Error ? error.message : String(error) })
    return null
  }))
  if (!loaded) return read
  const stop = { ...loaded }
  const asksWhy = isUnexplainedStop(loaded.code)
  const until = Date.now() + STOP_READS_MS
  let failed = 0
  for (const order of asksWhy ? [...kept, ...released] : kept) {
    if (Date.now() > until || failed >= STOP_READS_FAILED_MAX) break
    try {
      const state = await provider.getPaymentState(party, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic')
      // A payment that only repeats how the signing failed is not the one it failed for.
      if (asksWhy && hasReasonOfItsOwn(state, loaded) && REASON_CODE.test(state.refusalCode!)) read.refused.push({ id: order.id, code: state.refusalCode! })
      if (kept.includes(order)) {
        const now = await followPayment(writer, actor, order, state, stop)
        if (now !== order.status) read.settled.set(order.id, now)
      }
      await recordSigningReason(writer, actor, { companyId: actor.companyId, batchId }, state, stop)
    } catch (error) {
      failed += 1
      actor.log.warn('payment of a stopped signing could not be read', { orderId: order.id, code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR' })
    }
  }
  if (read.refused.length > 0) {
    await logPaymentOrderEvents(writer, read.refused.map(({ id, code }) => (
      { company_id: actor.companyId, payment_order_id: id, batch_id: batchId, event_type: 'error' as const, actor_user_id: actor.userId, detail: { code, stage: 'payment_refused' } }
    )), actor.log)
  }
  return { ...read, code: stop.code !== loaded.code ? stop.code : null }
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
 * order the bank keeps the payment of holds it as its reason
 * (provider_error_code): the bank may reject that payment later without
 * naming one, and the person then still sees why it failed. Without a code,
 * or with one that says no more (isUnexplainedStop), the payments are asked
 * why (readStoppedPayments).
 */
export async function endFailedSigning(
  writer: SupabaseClient,
  actor: ReleaseActor & { companyId: string },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  signing: { batchId: string; authorisationId: string },
  orders: readonly PaymentOrderRow[],
  failure: { reason: string; detail: Record<string, unknown>; providerCode?: string | null },
): Promise<StoppedSigning | null> {
  const { data: ended } = await writer
    .from('payment_order_batches')
    .update({ status: 'failed' })
    .eq('id', signing.batchId)
    .eq('company_id', actor.companyId)
    .eq('status', 'awaiting_signature')
    .eq('provider_authorisation_id', signing.authorisationId)
    .select('created_at, signing_started_at')
  if ((ended ?? []).length !== 1) return null
  await logPaymentOrderEvents(writer, [
    { company_id: actor.companyId, batch_id: signing.batchId, event_type: 'error', actor_user_id: actor.userId, detail: failure.detail },
  ], actor.log)
  const stop: Stop = {
    status: 'failed',
    code: signingFailureCode(failure.detail),
    at: Date.now(),
    since: startOf(ended![0]! as Pick<PaymentOrderBatchRow, 'created_at' | 'signing_started_at'>),
    written: Date.now(),
    bankId: bankIdEnded(failure.detail) ? 'ended' : 'unknown',
  }
  const stopped = await stopSigningOrders(writer, actor, provider, party, signing.batchId, orders, failure.reason, { stop })
  const why = stopped.code ?? failure.providerCode
  if (why && stopped.kept.length > 0) {
    // Only while the order is still held unsigned: a status the bank gave since then has its own reason.
    const { error } = await writer
      .from('payment_orders')
      .update({ provider_error_code: why })
      .eq('company_id', actor.companyId)
      .eq('batch_id', signing.batchId)
      .eq('status', 'submitted')
      .in('id', stopped.kept)
    if (error) actor.log.warn('the signing failure reason was not kept on its held orders', { batchId: signing.batchId, code: why })
  }
  return stopped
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
