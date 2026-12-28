/**
 * The human steps of a payment order around BankID: approve (attest),
 * un-approve (back to draft to edit), cancel, and resolve an order the bank
 * cannot settle.
 *
 * Every step is a compare-and-set on the current status, written through the
 * service role (browser sessions cannot write payment orders) after the door
 * has established a non-viewer member. The database trigger re-checks the
 * move, so a race ends in a refusal, never in a skipped step.
 */

import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { roundOre } from '@/lib/money'
import {
  getPaymentInitiationProvider,
  isPaymentNotFound,
  PAYMENT_NOT_FOUND,
  PaymentProviderError,
  type PaymentCancelOutcome,
  type PaymentCancelResult,
  type PaymentInitiationProvider,
  type PaymentPartyContext,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import { createServiceClient } from '@/lib/supabase/server'
import { applyProviderState, readPaymentAtBank, rememberNotFoundAtBank, whileNotLostSince } from './apply-state'
import { readSignedTogether, saysSigned, type SignedTogether } from './maybe-signed'
import { APPROVAL_NOTE_DETAIL_KEY } from './approval-note'
import { buildPartyContext } from './party'
import {
  BANK_HELD_PAYMENT_ORDER_STATUSES,
  isNotFoundAtBank,
  SIGNING_FINISHED_BATCH_STATUSES,
  UNANSWERED_READ_STOP_DAYS,
  type PaymentOrderStatus,
} from './status'
import { logPaymentOrderEvents, type PaymentOrderRow } from './types'
import { earliestExecutionDateIso, executionDateFor } from '@/lib/payments/bank-days'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { dayTakenRefusal, isDayTakenError, skattekontoDayRefusal } from './skattekonto-day'
import { payeeAccountGroups, payeeAccountShown, type PayeeAccountFields } from './person-approval'

/** What a person is told when the bank answered a cancel with anything but a confirmation. */
const CANCEL_ANSWER_CODES: Record<Exclude<PaymentCancelOutcome, 'cancelled'>, string> = {
  needs_authorisation: 'PAYMENT_CANCEL_NEEDS_SIGNING',
  too_late: 'PAYMENT_CANCEL_TOO_LATE',
  not_cancelled: 'PAYMENT_CANCEL_NOT_CONFIRMED',
}

/** The signing an order's payment was last offered in, as a refused cancel reads it. */
export interface CancelSigning {
  status: string
  signing_started_at: string | null
  signed_at: string | null
  created_at?: string
}

/** The order's signing; null without one, or when it cannot be read. */
async function readSigning(ctx: OperationContext, order: PaymentOrderRow): Promise<CancelSigning | null> {
  if (!order.batch_id) return null
  const { data, error } = await ctx.supabase
    .from('payment_order_batches')
    .select('status, signing_started_at, signed_at, created_at')
    .eq('company_id', ctx.companyId)
    .eq('id', order.batch_id)
    .maybeSingle()
  if (error || !data) return null
  return data as CancelSigning
}

/** The other payments the order was signed together with (readSignedTogether). */
async function signedWith(ctx: OperationContext, order: PaymentOrderRow): Promise<SignedTogether[]> {
  return (await readSignedTogether(ctx.supabase, ctx.companyId, [order])).get(order.id) ?? []
}

/** The Stockholm day of the latest of these times. */
function latestDay(times: ReadonlyArray<string | null | undefined>): string {
  return times
    .filter((at): at is string => Boolean(at))
    .map((at) => todayIsoStockholm(new Date(at)))
    .reduce((latest, day) => (day > latest ? day : latest), '')
}

/**
 * A cancel the bank refused as too late for a payment nobody signed: the bank
 * reports it unsigned (PaymentCancelResult.unsigned) and no signing of it has
 * finished here (submitted, or awaiting_signature in a signing still open).
 * A bank may refuse to cancel such a payment while a BankID for it is open
 * (crm#1282: 405 with RCVD): nothing was paid, and nothing is paid unless
 * someone signs it, so "too late" would be wrong. A signing that finished
 * while the bank still answers RCVD is signed (isBankConfirming), and a
 * refusal then stays too late, as it does when the signing cannot be read.
 */
function refusedWhileUnsigned(order: PaymentOrderRow, answer: PaymentCancelResult, signing: CancelSigning | null): boolean {
  if (answer.outcome !== 'too_late' || answer.unsigned !== true) return false
  if (order.status === 'submitted') return true
  if (order.status !== 'awaiting_signature' || !order.batch_id || !signing) return false
  return !SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)
}

/**
 * Bank statuses that end a payment unpaid: after a cancel the bank did not
 * confirm, an order the bank's own status read puts here follows it at once.
 */
const CLOSED_UNPAID: ReadonlySet<PaymentOrderStatus> = new Set(['cancelled', 'rejected', 'failed'])

/** The payment as the bank reports it now; 'not_found' when the bank does not find it, null when it cannot be read (the status sync reads it again). */
async function readBankState(
  ctx: OperationContext,
  writer: ReturnType<typeof createServiceClient>,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: PaymentOrderRow,
): Promise<ProviderPaymentState | 'not_found' | null> {
  try {
    return await readPaymentAtBank(writer, provider, party, order, ctx.log)
  } catch (error) {
    ctx.log.warn('payment status read after an unconfirmed cancel failed', {
      orderId: order.id,
      code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR',
    })
    return isPaymentNotFound(error) ? 'not_found' : null
  }
}

/**
 * No signature of the order finished here: it never left 'submitted', or its
 * signing is neither finished nor signed. An order whose BankID finished
 * while the bank still answers RCVD (isBankConfirming) is signed.
 */
function noSignatureHere(order: PaymentOrderRow, signing: CancelSigning | null): boolean {
  if (order.signed_at) return false
  if (order.status === 'submitted') return true
  if (order.status !== 'awaiting_signature' || !order.batch_id || !signing) return false
  return !signing.signed_at && !SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)
}

/**
 * How long after the last BankID start an unsigned payment the bank will not
 * cancel may be released here: twice the life of the bank's own signing link
 * (15 minutes) and past the status sync giving up on the signing
 * (ABANDONED_SIGNING_MINUTES), so no BankID of it can still finish.
 */
export const RELEASE_UNSIGNED_AFTER_MINUTES = 30

/**
 * Whether a person may let go here of an order whose payment the bank holds
 * unsigned and refuses to cancel (crm#1282: Danske Bank takes neither a
 * cancel nor a new signing of a started payment through its API, so the
 * payment stays RCVD for good). The bank said so in this very answer (too
 * late, unsigned), or in its status read after a cancel it refused with an
 * error or wants signed; the order never got past 'submitted' (an accepted order
 * never comes back to it), has no signature and no create in doubt; its
 * signing is neither open nor finished; and its last BankID started at least
 * RELEASE_UNSIGNED_AFTER_MINUTES ago. No signature, no money: the bank
 * executes nothing unsigned. Never an order that was signed or accepted.
 */
export function isReleasableUnsigned(
  order: Pick<
    PaymentOrderRow,
    'status' | 'provider_payment_id' | 'outcome_unknown_at' | 'create_started_at' | 'signed_at' | 'executed_at' | 'submitted_at' | 'batch_id'
  >,
  signing: CancelSigning | null,
  answer: PaymentCancelResult,
  now: number,
): boolean {
  if (answer.outcome !== 'too_late' || answer.unsigned !== true) return false
  if (order.status !== 'submitted' || !order.provider_payment_id) return false
  if (order.outcome_unknown_at || order.create_started_at || order.signed_at || order.executed_at) return false
  if (order.batch_id) {
    if (!signing || signing.signed_at) return false
    if (signing.status === 'awaiting_signature' || SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)) return false
  }
  const starts = [signing?.signing_started_at, order.submitted_at]
    .filter((at): at is string => Boolean(at))
    .map((at) => Date.parse(at))
    .filter((at) => Number.isFinite(at))
  if (starts.length === 0) return false
  return now - Math.max(...starts) >= RELEASE_UNSIGNED_AFTER_MINUTES * 60_000
}

/**
 * When a person may let go of a payment the bank holds unsigned that may be
 * signed all the same (saysSigned, of one it was signed together with); null
 * when nothing says that it is. The day is that of a payment the bank does not
 * find (releasableFromDay), and the person looks in the online bank first. The
 * bank's answers do not move it: that the payment is unsigned is no sign that
 * it leaves. No day while another of them waits for its second signature: that
 * one signs the whole basket, begun at any time.
 */
function heldAsMaybeSigned(order: PaymentOrderRow, signing: CancelSigning | null, signedTogether: readonly SignedTogether[]): { from: string | null } | null {
  if (!signedTogether.some(saysSigned)) return null
  if (signedTogether.some((other) => other.status === 'awaiting_second_signer')) return { from: null }
  const lastSigning = latestDay([order.created_at, signing?.created_at, signing?.signing_started_at, ...signaturesOf(signedTogether)])
  return { from: releasableFromDay('not_found', order.requested_execution_date, lastSigning) }
}

/**
 * When the others of a signing were signed, or may have been: as they say
 * themselves, and when they stopped waiting for a second signature. Given in
 * the online bank it signs the whole basket, and is heard of nowhere else.
 */
function signaturesOf(signedTogether: readonly SignedTogether[]): Array<string | null> {
  return signedTogether.flatMap((other) => [other.signed_at, other.second_signature_wait_ended_at])
}

/** Why a payment is not let go while another of its signing waits for its second signature. */
const SECOND_SIGNATURE_MAY_SIGN_IT = {
  sv: 'En annan betalning i samma signering väntar på den andra signeringen. Signeras den kan den här också gå ut, så den ligger kvar här. Avbryt eller hantera den andra först,',
  en: 'Another payment in the same signing waits for the second signature. If that one is signed, this one may go out too, so it stays here. Cancel or settle the other one first,',
}

/**
 * What a refused cancel of a payment that may be signed says (heldAsMaybeSigned):
 * never that an unsigned payment is not paid, which every other refusal of an
 * unsigned one says.
 */
function maybeSignedRefusal(from: string | null) {
  if (!from) {
    return {
      messageSv: `Banken makulerade inte betalningen. ${SECOND_SIGNATURE_MAY_SIGN_IT.sv} och avbryt sedan den här igen.`,
      messageEn: `The bank did not cancel the payment. ${SECOND_SIGNATURE_MAY_SIGN_IT.en} then cancel this one again.`,
    }
  }
  return {
    messageSv: `Banken makulerade inte betalningen. En annan betalning i samma signering är eller kan vara signerad, och då är den här det också. Därför ligger den kvar här. Gör ingen ny betalning. Kolla i internetbanken den ${from} eller senare. Har den inte dragits då, avbryt den igen under Betalningar: nekar banken fortfarande kan du släppa den där.`,
    messageEn: `The bank did not cancel the payment. Another payment in the same signing was signed or may have been, and then so was this one. So it stays here. Do not make a new payment. Look in the online bank on ${from} or later. If it has not been paid by then, cancel it again under Payments: if the bank still refuses, you can release it there.`,
  }
}

const RESOLVE_CODES: Record<string, string> = {
  invalid_payload: 'VALIDATION_ERROR',
  not_found: 'PAYMENT_ORDER_NOT_FOUND',
  not_resolvable: 'PAYMENT_ORDER_NOT_RESOLVABLE',
  payment_not_found: 'PAYMENT_ORDER_PAYMENT_NOT_FOUND',
  payment_mismatch: 'PAYMENT_ORDER_PAYMENT_MISMATCH',
  // A signing of the order began after resolvePaymentOrder counted its days.
  signing_recent: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
  bank_answer_recent: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
  payment_day_ahead: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
}

function providerFailure(error: unknown): { code: string; details: { provider_code: string } } {
  const providerCode = error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR'
  const unavailable = error instanceof PaymentProviderError && (error.retryable || error.outcomeUnknown)
  return { code: unavailable ? 'PAYMENT_PROVIDER_UNAVAILABLE' : 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: providerCode } }
}

/** A claimed order without a payment id whose create has not ended: on its way to the bank, or never started. */
function createUnfinished(order: PaymentOrderRow): boolean {
  return order.status === 'submitted' && !order.provider_payment_id && !order.outcome_unknown_at
}

async function loadOrders(ctx: OperationContext, orderIds: string[]): Promise<PaymentOrderRow[]> {
  const { data, error } = await ctx.supabase
    .from('payment_orders')
    .select('*')
    .eq('company_id', ctx.companyId)
    .in('id', orderIds)
  if (error) throw error
  return (data ?? []) as PaymentOrderRow[]
}

/**
 * Attest drafts. An order to an account no person has confirmed for the
 * supplier ('new') or that differs from the supplier card ('changed') needs
 * that invoice named in confirmedPayeeInvoiceIds: one confirmation per
 * invoice, never one flag for a whole selection. An order without an invoice
 * to a new account (a manual payment) is confirmed by its own id in
 * confirmedPayeeOrderIds.
 */
/**
 * The banking day an order gets for the date it carries: never earlier than
 * the first banking day after today, which is the earliest the provider takes.
 */
export function bankDayFor(requested: string | null | undefined, today: string): string | null {
  if (!requested) return null
  return executionDateFor(requested, today)
}

/**
 * Whether an agent may approve an order without a person: only an order to an
 * account paid before (payee_check 'known'). A skattekonto order is known from
 * the start (create_skattekonto_payment_order: Skatteverket's own bankgiro).
 * Every other order waits for a person: a new or changed account, and an
 * employee's account no salary has been paid to yet ('unchecked'), since an
 * agent may stage a change of the employee card.
 * payment_order_payee_check (migration 20261010090000) reads an approved order
 * as a person's word that the account is right. An agent's approval sets
 * approved_by too, despite that migration's comment, but only on an order to
 * an account already known, so it never makes known an account nobody checked.
 */
export function agentMayApprove(order: Pick<PaymentOrderRow, 'payee_check'>): boolean {
  return order.payee_check === 'known'
}

/**
 * A payment as the approver of a staged approval saw it: payment-orders.attest
 * and payment-orders.request-approval pin it at staging. The invoice and the
 * payee are pinned by request-approval only (a person confirms that account),
 * so they are compared when the pin carries them.
 */
export interface StagedOrderPin {
  payment_order_id: string
  amount: number
  currency: string
  cash_account_id: string | null
  requested_execution_date: string | null
  /**
   * The banking day the preview showed: bankDayFor(requested_execution_date)
   * on the day it was staged. The approval moves a draft to the banking day
   * of the day it is approved, so one approved a banking day later would pay
   * on another day than the one shown (a skattekonto payment possibly after
   * its due date). A pin without it, staged before the day was pinned, is not
   * checked on the day.
   */
  execution_date?: string | null
  supplier_invoice_id?: string | null
  payee_name?: string | null
  /** The account as the staged preview showed it (payeeAccountShown). */
  payee_account?: string | null
}

type PinnedFields = Pick<PaymentOrderRow, 'id' | 'amount' | 'currency' | 'cash_account_id' | 'requested_execution_date' | 'supplier_invoice_id' | 'payee_name'> &
  PayeeAccountFields

/**
 * The orders their pin no longer describes: another amount, currency, paying
 * account or day, another invoice or payee where the pin names them, a
 * banking day if approved `today` other than the one the preview showed where
 * the pin carries it, or no pin. The commit (approvePaymentOrders) and the
 * BankID link that decides a staged approval both ask this.
 */
export function changedSinceStaged<T extends PinnedFields>(
  orders: readonly T[],
  pins: ReadonlyArray<StagedOrderPin>,
  today: string,
): T[] {
  const byId = new Map(pins.map((pin) => [pin.payment_order_id, pin]))
  return orders.filter((o) => {
    const pin = byId.get(o.id)
    return (
      !pin ||
      roundOre(Number(o.amount)) !== roundOre(pin.amount) ||
      o.currency !== pin.currency ||
      (o.cash_account_id ?? null) !== pin.cash_account_id ||
      (o.requested_execution_date ?? null) !== pin.requested_execution_date ||
      (pin.execution_date !== undefined && bankDayFor(o.requested_execution_date, today) !== pin.execution_date) ||
      (pin.supplier_invoice_id !== undefined && (o.supplier_invoice_id ?? null) !== pin.supplier_invoice_id) ||
      (pin.payee_name !== undefined && (o.payee_name ?? null) !== pin.payee_name) ||
      (pin.payee_account !== undefined && payeeAccountShown(o) !== pin.payee_account)
    )
  })
}

export async function approvePaymentOrders(
  ctx: OperationContext,
  input: {
    orderIds: string[]
    confirmedPayeeInvoiceIds?: string[]
    /** Orders without an invoice (a manual payment) whose new payee account a person confirmed. */
    confirmedPayeeOrderIds?: string[]
    today?: string
    /** Whose approval in the caller's own system this relays (approval-note.ts); kept in each order's history. */
    approvalNote?: string
    /**
     * An agent's approval (gnubok_approve_payment_orders): only orders
     * agentMayApprove passes, and no account is confirmed.
     */
    byAgent?: boolean
    /**
     * Each order as the approver of a staged proposal saw it: an order whose
     * amount, currency, paying account or day changed since (a skattekonto
     * order grows in place when another due amount joins its day), its
     * invoice or payee where the pin names them, or that would get another
     * banking day than the one shown (approved a banking day later than
     * staged), is refused before anything is written.
     */
    expected?: ReadonlyArray<StagedOrderPin>
    /**
     * A person's approval of payments to an account nobody confirmed
     * (approve_payment_orders_new_payee) confirms one account: orders to more
     * than one are refused before anything is written (ordersByPayeeAccount).
     */
    onePayeeAccount?: boolean
  },
): Promise<OperationOutcome<{ approved: string[] }>> {
  const ids = [...new Set(input.orderIds)]
  if (ids.length === 0) return { ok: false, code: 'PAYMENT_ORDERS_EMPTY_SELECTION' }
  const orders = await loadOrders(ctx, ids)
  if (orders.length !== ids.length) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const notDraft = orders.filter((o) => o.status !== 'draft')
  if (notDraft.length > 0) {
    return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { orders: notDraft.map((o) => ({ id: o.id, status: o.status })) } }
  }
  const today = input.today ?? todayIsoStockholm()
  if (input.expected) {
    const expected = input.expected
    const changed = changedSinceStaged(orders, expected, today)
    if (changed.length > 0) {
      return {
        ok: false,
        code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
        details: {
          orders: changed.map((o) => ({
            id: o.id,
            amount: Number(o.amount),
            currency: o.currency,
            cash_account_id: o.cash_account_id,
            requested_execution_date: o.requested_execution_date,
            // The banking day approving it now would give it, and the one the approver was shown.
            execution_date: bankDayFor(o.requested_execution_date, today),
            staged_execution_date: expected.find((pin) => pin.payment_order_id === o.id)?.execution_date ?? null,
          })),
        },
      }
    }
  }
  if (input.onePayeeAccount) {
    const accounts = payeeAccountGroups(orders)
    if (accounts.length > 1) return { ok: false, code: 'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL', details: { accounts } }
  }
  if (input.byAgent) {
    const waiting = orders.filter((o) => !agentMayApprove(o))
    if (waiting.length > 0) {
      return {
        ok: false,
        code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
        details: {
          orders: waiting.map((o) => ({ id: o.id, supplier_invoice_id: o.supplier_invoice_id, payee_check: o.payee_check })),
          // One person's approval per account (gnubok_request_payment_approval).
          accounts: payeeAccountGroups(waiting),
        },
      }
    }
  }
  const confirmed = new Set(input.byAgent ? [] : (input.confirmedPayeeInvoiceIds ?? []))
  const confirmedOrders = new Set(input.byAgent ? [] : (input.confirmedPayeeOrderIds ?? []))
  const needsConfirmation = orders.filter((o) => o.payee_check === 'changed' || o.payee_check === 'new')
  const unconfirmed = needsConfirmation.filter((o) =>
    o.supplier_invoice_id ? !confirmed.has(o.supplier_invoice_id) : !confirmedOrders.has(o.id),
  )
  if (unconfirmed.length > 0) {
    return {
      ok: false,
      code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
      details: { orders: unconfirmed.map((o) => ({ id: o.id, supplier_invoice_id: o.supplier_invoice_id, payee_check: o.payee_check })) },
    }
  }

  const writer = createServiceClient()
  const now = new Date().toISOString()
  // A draft may still carry a day the bank cannot pay on (a weekend, a holiday,
  // a day that has passed since it was prepared): it moves to the next banking
  // day here, while the instruction can still change, and the event says so.
  // A staged approval only moves it to the day its approver was shown (above).
  const moves: Array<{ order: PaymentOrderRow; to: string }> = []
  for (const o of orders) {
    const to = bankDayFor(o.requested_execution_date, today)
    if (to && to !== o.requested_execution_date) moves.push({ order: o, to })
  }
  // A skattekonto draft moving onto a day that already has an open
  // skattekonto order is refused before anything is written (crm#1485).
  const dayTaken = await skattekontoDayRefusal(writer, ctx.companyId, moves)
  if (dayTaken) return dayTaken
  const movedDates = new Map<string, { from: string; to: string }>()
  for (const { order: o, to } of moves) {
    const { error: moveError } = await writer
      .from('payment_orders')
      .update({ requested_execution_date: to })
      .eq('company_id', ctx.companyId)
      .eq('id', o.id)
      .eq('status', 'draft')
    if (moveError) {
      // Another order took the day after the check above.
      if (o.purpose === 'skattekonto' && isDayTakenError(moveError)) return dayTakenRefusal(o.id, to, null)
      throw moveError
    }
    movedDates.set(o.id, { from: o.requested_execution_date, to })
  }
  const { data, error } = await writer
    .from('payment_orders')
    .update({ status: 'approved', approved_by: ctx.userId, approved_at: now })
    .eq('company_id', ctx.companyId)
    .eq('status', 'draft')
    .in('id', ids)
    .select('id')
  if (error) throw error
  const approved = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  await logPaymentOrderEvents(
    writer,
    approved.map((id) => ({
      company_id: ctx.companyId,
      payment_order_id: id,
      event_type: 'approved',
      from_status: 'draft',
      to_status: 'approved',
      actor_user_id: ctx.userId,
      detail: {
        ...(needsConfirmation.some((o) => o.id === id) ? { confirmed_payee: needsConfirmation.find((o) => o.id === id)?.payee_check } : {}),
        ...(movedDates.has(id) ? { date_moved_from: movedDates.get(id)!.from, date_moved_to: movedDates.get(id)!.to } : {}),
        ...(input.approvalNote ? { [APPROVAL_NOTE_DETAIL_KEY]: input.approvalNote } : {}),
        // The approval of a staged proposal (gnubok_approve_payment_orders, or
        // gnubok_request_payment_approval that a person approves): the proposal
        // records who approved it and through which door.
        ...(ctx.pendingOperationId ? { pending_operation_id: ctx.pendingOperationId } : {}),
      },
    })),
    ctx.log,
  )
  if (approved.length !== ids.length) {
    return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { approved } }
  }
  return { ok: true, data: { approved } }
}

export async function unapprovePaymentOrders(
  ctx: OperationContext,
  input: { orderIds: string[] },
): Promise<OperationOutcome<{ unapproved: string[] }>> {
  const ids = [...new Set(input.orderIds)]
  if (ids.length === 0) return { ok: false, code: 'PAYMENT_ORDERS_EMPTY_SELECTION' }
  const writer = createServiceClient()
  const { data, error } = await writer
    .from('payment_orders')
    .update({ status: 'draft', approved_by: null, approved_at: null })
    .eq('company_id', ctx.companyId)
    .eq('status', 'approved')
    .in('id', ids)
    .select('id')
  if (error) throw error
  const unapproved = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  await logPaymentOrderEvents(
    writer,
    unapproved.map((id) => ({
      company_id: ctx.companyId,
      payment_order_id: id,
      event_type: 'unapproved',
      from_status: 'approved',
      to_status: 'draft',
      actor_user_id: ctx.userId,
    })),
    ctx.log,
  )
  if (unapproved.length !== ids.length) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { unapproved } }
  return { ok: true, data: { unapproved } }
}

/**
 * Cancel one order. Before the bank has it (draft, approved) it is cancelled
 * here; after that the bank is asked first, and the order is cancelled only
 * when the bank confirms (PaymentCancelResult 'cancelled'). An executed
 * payment cannot be cancelled.
 *
 * A claimed order without a payment id is not cancelled here: its create is
 * on its way to the bank (it ends by itself, PAYMENT_ORDER_CREATE_IN_PROGRESS),
 * or its outcome is unknown, which only a person resolves
 * (resolvePaymentOrder) after checking the online bank.
 *
 * A payment the bank holds unsigned and refuses to cancel is refused with
 * PAYMENT_CANCEL_UNSIGNED_REFUSED and details.releasable (isReleasableUnsigned,
 * and heldAsMaybeSigned when others of its signing were signed or are lost).
 * When releasable, the person may ask again with releaseUnsigned: the bank is
 * asked once more, and on the same answer the order is cancelled here (crm#1282).
 * The bank keeps an unsigned payment it never executes; the invoice is free
 * for a new payment. A bank that refuses the cancel with an error instead of
 * an answer says nothing of the payment: it is read once, and the same holds
 * when the bank reports it unsigned (crm#1757). So does a bank that wants the
 * cancel signed (needs_authorisation) while its read shows the payment unsigned.
 */
export async function cancelPaymentOrder(
  ctx: OperationContext,
  input: {
    orderId: string
    signer?: { ipAddress: string | null; userAgent: string | null }
    /** Run the checks and say what a cancel would do (and whether the bank is asked) without writing or asking. */
    dryRun?: boolean
    /** Release here a payment the bank holds unsigned and will not cancel, when isReleasableUnsigned allows it. */
    releaseUnsigned?: boolean
    /** With releaseUnsigned: the person has looked in the online bank and the payment was not made, which one that may be signed takes (heldAsMaybeSigned). */
    checkedOnlineBank?: boolean
  },
): Promise<OperationOutcome<{ cancelled: boolean; status: string; released_unsigned?: boolean }>> {
  const [order] = await loadOrders(ctx, [input.orderId])
  if (!order) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const writer = createServiceClient()
  const now = new Date().toISOString()

  // bank: what the bank answered of the payment the order had when it was read.
  // It ends the order only while that is still its payment: signed again
  // meanwhile it has another one, which can still be signed and paid.
  // release: the detail of an unsigned payment let go here although the bank
  // refused the cancel (isReleasableUnsigned).
  const markCancelled = async (
    from: string,
    bank: { providerStatus: string | null } | null,
    release?: Record<string, unknown>,
  ) => {
    const providerStatus = bank?.providerStatus ?? null
    const attempt = () => {
      const update = writer
        .from('payment_orders')
        .update({
          status: 'cancelled',
          cancelled_by: ctx.userId,
          cancelled_at: now,
          // The bank's answer, when it gave one; undefined keys are left out of the request.
          provider_status: providerStatus ?? undefined,
          provider_status_at: providerStatus ? now : undefined,
        })
        .eq('id', order.id)
        .eq('company_id', ctx.companyId)
        .eq('status', from)
      if (!bank) return update.select('id')
      const itsPayment = update.eq('provider_payment_id', order.provider_payment_id as string)
      // Let go on a person's word: not once the status sync has heard that the bank does not find it.
      return (release ? whileNotLostSince(itsPayment, order) : itsPayment).select('id')
    }
    let { data, error } = await attempt()
    // After the bank confirmed the cancel the order must follow: one more try.
    if (error && bank && !release) ({ data, error } = await attempt())
    if (error) {
      if (bank && !release) {
        ctx.log.error('bank cancelled a payment but its order could not be cancelled', error, {
          orderId: order.id,
          providerPaymentId: order.provider_payment_id,
        })
      }
      throw error
    }
    const done = (data ?? []).length === 1
    if (done) {
      await logPaymentOrderEvents(writer, [
        {
          company_id: ctx.companyId,
          payment_order_id: order.id,
          event_type: 'cancelled',
          from_status: from,
          to_status: 'cancelled',
          provider_status: providerStatus,
          actor_user_id: ctx.userId,
          detail: bank ? { provider_payment_id: order.provider_payment_id, ...release } : {},
        },
      ], ctx.log)
    }
    return done
  }

  // The order moved on while the bank answered. Signed again it has another
  // payment, which can still be signed: never "the bank did not confirm".
  const movedOn: OperationOutcome<never> = { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { payment_order_id: order.id } }

  // A bank that does not find the payment has not said that it will not pay
  // it (isNotFoundAtBank): it has answered "not found", to the cancel and to
  // the read, about payments of a signing whose BankID had finished, and RCVD
  // about them too. So the order stays, is marked as one the bank does not
  // find, and keeps what it pays from being paid again: resolvePaymentOrder is
  // the one way a person lets go of it.
  const notFoundAtBank: OperationOutcome<never> = {
    ok: false,
    code: 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK',
    details: { payment_order_id: order.id, provider_status: null, provider_code: PAYMENT_NOT_FOUND },
  }

  // A payment the bank holds unsigned and refused to cancel (refusedWhileUnsigned,
  // or a refusal the bank's status read showed unsigned): released here on
  // request when isReleasableUnsigned allows it, otherwise refused with whether
  // it may be. extra: what the bank's refusal said, on the event and the refusal.
  const releaseOrRefuseUnsigned = async (
    signing: CancelSigning | null,
    signedTogether: readonly SignedTogether[],
    answer: PaymentCancelResult,
    extra: Record<string, unknown> = {},
  ): Promise<OperationOutcome<{ cancelled: boolean; status: string; released_unsigned?: boolean }>> => {
    if (isNotFoundAtBank(order)) return notFoundAtBank
    const held = heldAsMaybeSigned(order, signing, signedTogether)
    const early = held !== null && (held.from === null || todayIsoStockholm() < held.from)
    const releasable = !early && isReleasableUnsigned(order, signing, answer, Date.now())
    if (releasable && input.releaseUnsigned && (!held || input.checkedOnlineBank)) {
      const done = await markCancelled(order.status, { providerStatus: answer.providerStatus }, {
        reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE',
        released_unsigned: true,
        ...(held ? { may_be_signed: true, checked_online_bank: true } : {}),
        ...extra,
      })
      if (!done) return movedOn
      ctx.log.info('unsigned bank payment released here after the bank refused its cancel', { orderId: order.id })
      return { ok: true, data: { cancelled: true, status: 'cancelled', released_unsigned: true } }
    }
    return {
      ok: false,
      code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
      details: {
        payment_order_id: order.id,
        provider_status: answer.providerStatus,
        releasable,
        ...(held ? { may_be_signed: true, releasable_from: held.from } : {}),
        ...extra,
      },
      ...(held ? maybeSignedRefusal(held.from) : {}),
    }
  }

  if (order.status === 'draft' || order.status === 'approved') {
    if (input.dryRun) {
      return { ok: true, dryRun: true, preview: { payment_order_id: order.id, status: order.status, at_bank: false, bank_asked: false } }
    }
    const done = await markCancelled(order.status, null)
    return done ? { ok: true, data: { cancelled: true, status: 'cancelled' } } : { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' }
  }
  if (order.status === 'submitted' && !order.provider_payment_id) {
    return order.outcome_unknown_at
      ? { ok: false, code: 'PAYMENT_CANCEL_CONFIRMATION_REQUIRED', details: { payment_order_id: order.id, outcome_unknown: true } }
      : { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS', details: { payment_order_id: order.id } }
  }
  if (!BANK_HELD_PAYMENT_ORDER_STATUSES.includes(order.status) || !order.provider_payment_id) {
    return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { status: order.status } }
  }

  const provider = await getPaymentInitiationProvider(ctx.companyId)
  if (!provider) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  if (input.dryRun) {
    // The bank is asked only on the real run: a preview never cancels anything.
    return { ok: true, dryRun: true, preview: { payment_order_id: order.id, status: order.status, at_bank: true, bank_asked: true } }
  }
  // The PSU-ID the payment was created with leads (several banks require it on a cancel).
  const party = await buildPartyContext(ctx, order, { personalNumber: null, ipAddress: input.signer?.ipAddress ?? null, userAgent: input.signer?.userAgent ?? null }, { batchId: order.batch_id, unattended: !input.signer })
  if (!party.ok) return party.outcome
  await logPaymentOrderEvents(writer, [
    { company_id: ctx.companyId, payment_order_id: order.id, event_type: 'cancel_requested', from_status: order.status, actor_user_id: ctx.userId },
  ], ctx.log)
  let answer: PaymentCancelResult
  try {
    answer = await provider.cancelPayment(party.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
  } catch (error) {
    const failure = providerFailure(error)
    ctx.log.warn('bank payment cancel failed', { orderId: order.id, code: failure.details.provider_code })
    // The bank could not be reached, or its answer was lost: nothing more is known now.
    if (failure.code !== 'PAYMENT_PROVIDER_REFUSED') return { ok: false, ...failure }
    // The bank refused the cancel with an error, not an answer (crm#1757: a
    // payment never signed, RCVD at the bank, could never be cancelled, and
    // the person was told the bank did not accept the payment). The error
    // says nothing of the payment, so it is read once, as after a cancel the
    // bank did not confirm: one the bank closed unpaid closes here, and one it
    // holds unsigned with no signature finished here is the unsigned refusal
    // (crm#1282). Anything else stays as it is, never cancelled on our word.
    const providerCode = failure.details.provider_code
    await logPaymentOrderEvents(writer, [
      {
        company_id: ctx.companyId,
        payment_order_id: order.id,
        event_type: 'error',
        from_status: order.status,
        actor_user_id: ctx.userId,
        detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'refused', provider_code: providerCode, provider_payment_id: order.provider_payment_id },
      },
    ], ctx.log)
    const state = await readBankState(ctx, writer, provider, party.ctx, order)
    // The read decides, when it says where the payment stands; else what the
    // bank answered the cancel. That it has received the payment is no answer
    // to that (readPaymentAtBank).
    if (state === 'not_found') return notFoundAtBank
    if (isPaymentNotFound(error) && (state === null || state.status === 'submitted')) {
      await rememberNotFoundAtBank(writer, order, ctx.log)
      return notFoundAtBank
    }
    if (state && CLOSED_UNPAID.has(state.status)) {
      const next = await applyProviderState(writer, order, state, ctx.userId, ctx.log)
      return CLOSED_UNPAID.has(next) ? { ok: true, data: { cancelled: next === 'cancelled', status: next } } : movedOn
    }
    if (state?.status === 'submitted') {
      // Read after the bank refused, so a signing started meanwhile counts.
      const signing = await readSigning(ctx, order)
      if (noSignatureHere(order, signing)) {
        return releaseOrRefuseUnsigned(
          signing,
          await signedWith(ctx, order),
          { outcome: 'too_late', providerStatus: state.providerStatus, unsigned: true },
          { provider_code: providerCode },
        )
      }
    }
    return {
      ok: false,
      code: 'PAYMENT_CANCEL_NOT_CONFIRMED',
      details: { payment_order_id: order.id, provider_status: state?.providerStatus ?? null, provider_code: providerCode },
    }
  }
  if (answer.outcome !== 'cancelled') {
    await logPaymentOrderEvents(writer, [
      {
        company_id: ctx.companyId,
        payment_order_id: order.id,
        event_type: 'error',
        from_status: order.status,
        provider_status: answer.providerStatus,
        actor_user_id: ctx.userId,
        detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: answer.outcome, provider_payment_id: order.provider_payment_id },
      },
    ], ctx.log)
    if (answer.outcome === 'needs_authorisation' || answer.outcome === 'not_cancelled') {
      // The payment itself, read once (crm#1699). Every unsigned payment whose
      // cancel a bank answered "not cancelled" so far was cancelled or rejected
      // by the bank within minutes (often by the cancel asked a moment earlier), and
      // only the 15-minute status sync picked that up: until then the person
      // was told to look in an online bank that does not show unsigned
      // payments. What the bank reports is applied as the sync applies it
      // (applyProviderState, forward only): the order closes on the bank's
      // word, never on ours.
      const state = await readBankState(ctx, writer, provider, party.ctx, order)
      if (state === 'not_found') return notFoundAtBank
      if (state && CLOSED_UNPAID.has(state.status)) {
        const next = await applyProviderState(writer, order, state, ctx.userId, ctx.log)
        return CLOSED_UNPAID.has(next) ? { ok: true, data: { cancelled: next === 'cancelled', status: next } } : movedOn
      }
      // The bank says, in this read, that it holds the payment unsigned (its
      // 'submitted': RCVD or PDNG), and no signature of it finished here:
      // nothing is paid unless someone signs it.
      if (state?.status === 'submitted') {
        // Read after the bank answered, so a signing started meanwhile counts.
        const signing = await readSigning(ctx, order)
        if (noSignatureHere(order, signing)) {
          const signedTogether = await signedWith(ctx, order)
          // Not cancelled, with nothing asked of the person: the status sync
          // applies the bank's cancel when it comes. But one that may be
          // signed all the same is not only waited for (heldAsMaybeSigned).
          if (answer.outcome === 'not_cancelled' && !signedTogether.some(saysSigned)) {
            return { ok: false, code: 'PAYMENT_CANCEL_PENDING_UNSIGNED', details: { payment_order_id: order.id, provider_status: state.providerStatus } }
          }
          // The bank waits for a signed cancel, which is not offered here, and
          // cancels nothing by itself (a payment answered this way stayed RCVD
          // for weeks, through every retry): no status sync ever closes it, so
          // it is the unsigned refusal, released here as crm#1282 allows.
          return releaseOrRefuseUnsigned(
            signing,
            signedTogether,
            { outcome: 'too_late', providerStatus: state.providerStatus, unsigned: true },
            { answer: answer.outcome },
          )
        }
      }
    }
    // Read after the bank answered, so a signing started meanwhile counts.
    const signing = answer.outcome === 'too_late' && answer.unsigned === true ? await readSigning(ctx, order) : null
    if (!refusedWhileUnsigned(order, answer, signing)) {
      return { ok: false, code: CANCEL_ANSWER_CODES[answer.outcome], details: { payment_order_id: order.id, provider_status: answer.providerStatus } }
    }
    return releaseOrRefuseUnsigned(signing, await signedWith(ctx, order), answer)
  }
  // A cancel the bank confirmed without a code is its answer all the same, and
  // the database ends a signed payment on the code (enforce_payment_order_lifecycle).
  const done = await markCancelled(order.status, { providerStatus: answer.providerStatus || 'CANC' })
  if (!done) {
    ctx.log.error('bank cancelled a payment but its order had moved on', undefined, { orderId: order.id, providerPaymentId: order.provider_payment_id })
    return movedOn
  }
  return { ok: true, data: { cancelled: true, status: 'cancelled' } }
}

/**
 * What the bank says of a payment a person wants to let go: that it does not
 * find it, nothing any more about one it did not find, or no bank can be asked.
 */
type BankAnswer = 'not_found' | 'no_answer' | 'no_provider'

/**
 * The first day a person may let go of a payment on the strength of having
 * looked in the online bank: before it, a payment that will leave need not
 * show there yet. lastAlive: the last day the payment showed a sign of life (a
 * BankID made or started, an answer from the bank).
 *   not_found: the bank was asked and does not find it. The bank day after the
 *     day it would have left, which is its payment day, or the bank day after
 *     lastAlive when that is later: a payment signed late leaves then. Not two
 *     weeks: an employee whose salary never left would wait as long for it.
 *   no_answer, no_provider: nothing says that the bank does not find it today.
 *     UNANSWERED_READ_STOP_DAYS after the later of the two.
 */
function releasableFromDay(bankAnswer: BankAnswer, paymentDay: string, lastAlive: string): string {
  if (bankAnswer === 'not_found') return earliestExecutionDateIso(executionDateFor(paymentDay, lastAlive))
  return addDaysIso(lastAlive > paymentDay ? lastAlive : paymentDay, UNANSWERED_READ_STOP_DAYS + 1)
}

/**
 * Whether a second signature that another payment of the signing still waits
 * for may sign the order too, for it signs the whole basket: such an order is
 * never let go (resolve_payment_order has the same rule). An accepted one has
 * its signatures already. Two the bank does not find never hold each other, or
 * neither could be answered: startSecondSignature signs nothing with one that
 * was let go.
 */
function mayStillBeSignedWith(order: PaymentOrderRow, other: SignedTogether, bankAnswer: BankAnswer): boolean {
  if (other.status !== 'awaiting_second_signer') return false
  return order.status === 'awaiting_signature' || (bankAnswer !== 'no_provider' && order.status !== 'accepted' && !isNotFoundAtBank(other))
}

/**
 * The refusal that names the day a person may let go of a payment the bank no
 * longer knows, once they have looked in the online bank (resolvePaymentOrder).
 */
function releaseNeedsBankCheck(orderId: string, bankAnswer: string | null, releasableFrom: string): OperationOutcome<never> {
  return {
    ok: false,
    code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
    details: { payment_order_id: orderId, bank_answer: bankAnswer, releasable_from: releasableFrom },
    messageSv: `Banken har inte bekräftat att betalningen är stoppad. Är den signerad kan den redan vara betald eller betalas senare. Därför ligger den kvar här. Gör ingen ny betalning. Kolla i internetbanken den ${releasableFrom} eller senare, och svara igen om den då inte finns bland kommande, genomförda eller osignerade betalningar.`,
    messageEn: `The bank has not confirmed that the payment is stopped. If it was signed, it may already be paid or be paid later. So it stays here. Do not make a new payment. Look in the online bank on ${releasableFrom} or later, and answer again if it is not among the upcoming, completed or unsigned payments then.`,
  }
}

/**
 * A person settles an order the bank cannot settle (resolve_payment_order in
 * the payments migration): one whose bank outcome is unknown, or one
 * stranded with a payment id the bank no longer knows or cannot be asked
 * about. Only the session route calls this, behind MFA; there is no machine
 * door, so an agent never resolves an order.
 *   not_at_bank: the payment never reached the bank or is no longer there.
 *     For an order with a payment id the bank is asked first, and one it
 *     knows is cancelled there. Its "not found", or no provider to ask, is no
 *     proof that the payment is stopped (isNotFoundAtBank), so the order is
 *     let go only when the person also says that they looked in the online
 *     bank (checkedOnlineBank), and only from the day a payment that went out
 *     shows there (releasableFromDay). Nor does a bank that stops answering
 *     about one it did not find keep it here for good. Signed or not: our record misses a
 *     BankID the bank never answered about. So also an order left awaiting its
 *     signature after its BankID finished, which the bank never reported on
 *     and no status read closes once the sync stops asking.
 *   at_bank: the bank does not find the payment (isNotFoundAtBank), and the
 *     person found it in the online bank. Recorded with who and when
 *     (seen_at_bank), on any day, and nothing is asked of the bank. The order
 *     stays and covers what it pays until its debit comes; somebody has
 *     looked, so it holds up no other payment of the same amount.
 *   paid: the bank paid it; the person names the payment row on the invoice
 *     that booked it (an outcome-unknown order paid in the online bank, a
 *     stranded payment whose debit was matched by hand).
 */
export async function resolvePaymentOrder(
  ctx: OperationContext,
  input: {
    orderId: string
    resolution: 'not_at_bank' | 'at_bank' | 'paid'
    supplierInvoicePaymentId?: string
    /** not_at_bank: the person found the payment neither among upcoming, completed nor unsigned payments in the online bank. */
    checkedOnlineBank?: boolean
    signer?: { ipAddress: string | null; userAgent: string | null }
  },
): Promise<OperationOutcome<{ status: string }>> {
  const [order] = await loadOrders(ctx, [input.orderId])
  if (!order) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  if (createUnfinished(order)) return { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS', details: { payment_order_id: order.id } }

  const writer = createServiceClient()
  let bankAnswer: BankAnswer | null = null
  // What the bank refused the read with, for one it did not find before.
  let unanswered: ReturnType<typeof providerFailure> | null = null
  if (input.resolution === 'not_at_bank' && order.provider_payment_id) {
    const provider = await getPaymentInitiationProvider(ctx.companyId)
    if (!provider) {
      bankAnswer = 'no_provider'
    } else {
      const party = await buildPartyContext(ctx, order, { personalNumber: null, ipAddress: input.signer?.ipAddress ?? null, userAgent: input.signer?.userAgent ?? null }, { batchId: order.batch_id, unattended: !input.signer })
      if (!party.ok) return party.outcome
      let state: ProviderPaymentState | null = null
      bankAnswer = 'not_found'
      try {
        state = await readPaymentAtBank(writer, provider, party.ctx, order, ctx.log)
      } catch (error) {
        if (!isPaymentNotFound(error)) {
          unanswered = providerFailure(error)
          if (!isNotFoundAtBank(order)) return { ok: false, ...unanswered }
          bankAnswer = 'no_answer'
        }
      }
      if (state) {
        // The bank knows the payment: it is cancelled there, never by a
        // person's word. What the bank says of it is applied, so it no longer
        // reads as one the bank does not find.
        const next = await applyProviderState(writer, order, state, ctx.userId, ctx.log)
        return CLOSED_UNPAID.has(next)
          ? { ok: true, data: { status: next } }
          : { ok: false, code: 'PAYMENT_ORDER_AT_BANK', details: { payment_order_id: order.id } }
      }
    }
    // The bank's last answer and the last BankID start, which may have signed
    // it late. A signing made anew does not carry the start of the one before
    // it, so its own making counts too, and a signing that cannot be read may
    // have started now.
    const signing = await readSigning(ctx, order)
    const signedTogether = await signedWith(ctx, order)
    const answered = bankAnswer
    if (signedTogether.some((other) => mayStillBeSignedWith(order, other, answered))) {
      return {
        ok: false,
        code: 'PAYMENT_ORDER_NOT_RESOLVABLE',
        details: { payment_order_id: order.id, status: order.status, signing_status: 'awaiting_second_signer' },
        messageSv: `${SECOND_SIGNATURE_MAY_SIGN_IT.sv} och svara sedan här igen.`,
        messageEn: `${SECOND_SIGNATURE_MAY_SIGN_IT.en} then answer here again.`,
      }
    }
    const unreadable = order.batch_id && !signing ? new Date().toISOString() : null
    // When others known to be signed were paid is none of it: each is paid on
    // its own day, and the day named here would move with every one.
    const lastAlive = latestDay([
      order.created_at,
      order.provider_status_at,
      order.second_signature_wait_ended_at,
      signing?.created_at,
      signing?.signing_started_at,
      ...signaturesOf(signedTogether),
      unreadable,
    ])
    const releasableFrom = releasableFromDay(bankAnswer, order.requested_execution_date, lastAlive)
    if (!input.checkedOnlineBank || todayIsoStockholm() < releasableFrom) {
      // resolve_payment_order never lets go of one in any other status: no day to name.
      if (!['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'].includes(order.status)) {
        return { ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE', details: { payment_order_id: order.id, status: order.status } }
      }
      // A bank that is only down now is asked again soon, which may be a shorter wait.
      if (unanswered?.code === 'PAYMENT_PROVIDER_UNAVAILABLE') return { ok: false, ...unanswered }
      return releaseNeedsBankCheck(order.id, bankAnswer, releasableFrom)
    }
  }

  const { data, error } = await writer.rpc('resolve_payment_order', {
    p_company_id: ctx.companyId,
    p_order_id: order.id,
    p_resolution: input.resolution,
    p_user_id: ctx.userId,
    p_bank_answer: bankAnswer,
    p_supplier_invoice_payment_id: input.supplierInvoicePaymentId ?? null,
  })
  if (error) throw error
  const result = data as { ok: boolean; status?: string; code?: string; details?: unknown }
  // A signing or a bank answer that came after the count above, seen by the
  // function under its lock: the day counts from it.
  const recentAt = result.code === 'signing_recent' || result.code === 'bank_answer_recent'
    ? (result.details as { at?: string } | undefined)?.at
    : undefined
  if (!result.ok && recentAt) {
    return releaseNeedsBankCheck(order.id, bankAnswer, releasableFromDay(bankAnswer ?? 'no_provider', order.requested_execution_date, todayIsoStockholm(new Date(recentAt))))
  }
  if (!result.ok || !result.status) {
    return {
      ok: false,
      code: RESOLVE_CODES[result.code ?? ''] ?? 'PAYMENT_ORDERS_WRONG_STATUS',
      details: { resolve_code: result.code, resolve_details: result.details as Record<string, unknown> | undefined },
    }
  }
  return { ok: true, data: { status: result.status } }
}
