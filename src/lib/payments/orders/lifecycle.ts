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
  getRecordedPaymentProvider,
  PAYMENT_NOT_FOUND,
  PaymentProviderError,
  type PaymentCancelOutcome,
  type PaymentCancelResult,
  type PaymentInitiationProvider,
  type PaymentPartyContext,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import { createServiceClient } from '@/lib/supabase/server'
import { applyProviderState } from './apply-state'
import { APPROVAL_NOTE_DETAIL_KEY } from './approval-note'
import { buildPartyContext } from './party'
import { BANK_HELD_PAYMENT_ORDER_STATUSES, SIGNING_FINISHED_BATCH_STATUSES, UNANSWERED_READ_STOP_DAYS, type PaymentOrderStatus } from './status'
import { logPaymentOrderEvents, type PaymentOrderRow } from './types'
import { executionDateFor } from '@/lib/payments/bank-days'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { nativeInvoiceSourceCurrent } from '@/lib/payments/northmill/debtor'
import { northmillTransferRefusals } from '@/lib/payments/northmill/transfer-errors'
import { revalidateNorthmillOrder } from '@/lib/payments/northmill/revalidate-order'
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

/** The payment as the bank reports it now; null when it cannot be read (the status sync reads it again). */
async function readBankState(
  ctx: OperationContext,
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: PaymentOrderRow,
): Promise<ProviderPaymentState | null> {
  try {
    return await provider.getPaymentState(party, order.provider_payment_id as string, order.provider_payment_product ?? 'domestic')
  } catch (error) {
    ctx.log.warn('payment status read after an unconfirmed cancel failed', {
      orderId: order.id,
      code: error instanceof PaymentProviderError ? error.code : 'UNEXPECTED_ERROR',
    })
    return null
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

const RESOLVE_CODES: Record<string, string> = {
  invalid_payload: 'VALIDATION_ERROR',
  not_found: 'PAYMENT_ORDER_NOT_FOUND',
  not_resolvable: 'PAYMENT_ORDER_NOT_RESOLVABLE',
  payment_not_found: 'PAYMENT_ORDER_PAYMENT_NOT_FOUND',
  payment_mismatch: 'PAYMENT_ORDER_PAYMENT_MISMATCH',
  // A signing of the order began after resolvePaymentOrder counted its days.
  signing_recent: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
  bank_answer_recent: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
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
   * on the day it was staged. Checked for a skattekonto payment only
   * (changedSinceStaged). A pin without it, staged before the day was pinned,
   * is not checked on the day.
   */
  execution_date?: string | null
  supplier_invoice_id?: string | null
  payee_name?: string | null
  /** The account as the staged preview showed it (payeeAccountShown). */
  payee_account?: string | null
}

type PinnedFields = Pick<PaymentOrderRow, 'id' | 'purpose' | 'amount' | 'currency' | 'cash_account_id' | 'requested_execution_date' | 'supplier_invoice_id' | 'payee_name'> &
  PayeeAccountFields

/**
 * The orders their pin no longer describes: another amount, currency, paying
 * account or day, another invoice or payee where the pin names them, or no
 * pin. The commit (approvePaymentOrders) and the BankID link that decides a
 * staged approval both ask this.
 *
 * Time that passed is no change: the bank takes a payment from the next
 * banking day, so a payment for tomorrow that is approved tomorrow gets the
 * day after, as one approved under Betalningar does. The card and the BankID
 * text show the day as it is now. Refused, every approval left overnight had
 * to be proposed again, for the same later day. A skattekonto payment is the
 * exception: the later day may be past its due date, so it is refused when
 * approving it `today` gives another banking day than the preview showed.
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
      (o.purpose === 'skattekonto' &&
        pin.execution_date !== undefined &&
        bankDayFor(o.requested_execution_date, today) !== pin.execution_date) ||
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
    /** Northmill transfers: the digest of the review a person confirmed, by order id. */
    confirmedTransferDigests?: Record<string, string>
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
     * invoice or payee where the pin names them, or a skattekonto order that
     * would get another banking day than the one shown (approved a banking
     * day later than staged), is refused before anything is written.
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
  const confirmedDigests = input.byAgent ? {} : (input.confirmedTransferDigests ?? {})
  const needsConfirmation = orders.filter((o) => o.purpose === 'account_transfer' || o.payee_check === 'changed' || o.payee_check === 'new')
  const unconfirmed = needsConfirmation.filter((o) => {
    if (o.purpose === 'account_transfer') return !o.transfer_snapshot || confirmedDigests[o.id] !== o.transfer_snapshot.digest
    return o.supplier_invoice_id ? !confirmed.has(o.supplier_invoice_id) : !confirmedOrders.has(o.id)
  })
  if (unconfirmed.length > 0) {
    return {
      ok: false,
      code: unconfirmed.some(o => o.purpose === 'account_transfer') ? 'PAYMENT_TRANSFER_REVIEW_REQUIRED' : 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
      details: { orders: unconfirmed.map((o) => ({ id: o.id, supplier_invoice_id: o.supplier_invoice_id, payee_check: o.payee_check })) },
    }
  }

  for (const order of orders.filter(o => o.provider === 'northmill' && (o.purpose === 'supplier_invoice' || o.purpose === 'skattekonto' || o.purpose === 'manual' || o.purpose === 'salary' || o.purpose === 'expense_payout'))) {
    if (!(await nativeInvoiceSourceCurrent(ctx.supabase, ctx.companyId, order))) return { ok: false, code: 'PAYMENT_TRANSFER_REVIEW_REQUIRED' }
  }
  for (const order of orders.filter(o => o.purpose === 'account_transfer')) {
    const reviewed = await revalidateNorthmillOrder(ctx.supabase, ctx.companyId, order, input.today)
    if (!reviewed.ok) {
      const [messageSv, messageEn] = northmillTransferRefusals[reviewed.reason]
      return { ok: false, code: 'PAYMENT_TRANSFER_REVIEW_REQUIRED', messageSv, messageEn, details: { reason: reviewed.reason, payment_order_id: order.id } }
    }
  }
  const writer = createServiceClient()
  const now = new Date().toISOString()
  // A draft may still carry a day the bank cannot pay on (a weekend, a holiday,
  // a day that has passed since it was prepared): it moves to the next banking
  // day here, while the instruction can still change, and the event says so.
  // A staged approval of a skattekonto payment only moves it to the day its approver was shown (above).
  const moves: Array<{ order: PaymentOrderRow; to: string }> = []
  for (const o of orders) {
    // Native transfers keep the exact date reviewed; the bank decides its availability.
    if (o.provider === 'northmill') continue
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

/**
 * Approved orders back to draft. One that is a draft already counts, since
 * the answer to an earlier call may have been lost; any other status refuses.
 */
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
  if (unapproved.length !== ids.length) {
    const { data: drafts, error: draftsError } = await writer
      .from('payment_orders')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('status', 'draft')
      .in('id', ids)
    if (draftsError) throw draftsError
    if ((drafts ?? []).length !== ids.length) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { unapproved } }
  }
  return { ok: true, data: { unapproved: ids } }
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
 * PAYMENT_CANCEL_UNSIGNED_REFUSED and details.releasable (isReleasableUnsigned).
 * When releasable, the person may ask again with releaseUnsigned: the bank is
 * asked once more, and on the same answer the order is cancelled here (crm#1282).
 * The bank keeps an unsigned payment it never executes; the invoice is free
 * for a new payment. A bank that refuses the cancel with an error instead of
 * an answer says nothing of the payment: it is read once, and the same holds
 * when the bank reports it unsigned (crm#1757). So does a bank that wants the
 * cancel signed (needs_authorisation) while its read shows the payment unsigned.
 *
 * With onlyUnsent the bank is never asked: the payments of a signing nobody
 * signed are taken out of the way, to be paid another way, and one that
 * somebody else has sent to the bank meanwhile is refused. One cancelled
 * already counts, since the answer to an earlier press may have been lost.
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
    /**
     * Cancel it only while the bank does not have it, and answer what it was
     * to pay (amount). With an amount, only while it is to pay just that:
     * somebody else may have added to it (a payment to the tax account).
     */
    onlyUnsent?: boolean | { amount: number }
  },
): Promise<OperationOutcome<{ cancelled: boolean; status: string; released_unsigned?: boolean; amount?: number }>> {
  const [order] = await loadOrders(ctx, [input.orderId])
  if (!order) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const writer = createServiceClient()
  const now = new Date().toISOString()
  const ofAmount = typeof input.onlyUnsent === 'object' ? input.onlyUnsent.amount : null

  // The order as it was cancelled, or null when it had moved on.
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
      const still = bank ? update.eq('provider_payment_id', order.provider_payment_id as string) : ofAmount === null ? update : update.eq('amount', ofAmount)
      return still.select('id, amount')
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
    const done = data?.[0] ?? null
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

  // A payment the bank holds unsigned and refused to cancel (refusedWhileUnsigned,
  // or a refusal the bank's status read showed unsigned): released here on
  // request when isReleasableUnsigned allows it, otherwise refused with whether
  // it may be. extra: what the bank's refusal said, on the event and the refusal.
  const releaseOrRefuseUnsigned = async (
    signing: CancelSigning | null,
    answer: PaymentCancelResult,
    extra: Record<string, unknown> = {},
  ): Promise<OperationOutcome<{ cancelled: boolean; status: string; released_unsigned?: boolean }>> => {
    const releasable = isReleasableUnsigned(order, signing, answer, Date.now())
    if (releasable && input.releaseUnsigned) {
      const done = await markCancelled(order.status, { providerStatus: answer.providerStatus }, {
        reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE',
        released_unsigned: true,
        ...extra,
      })
      if (!done) return movedOn
      ctx.log.info('unsigned bank payment released here after the bank refused its cancel', { orderId: order.id })
      return { ok: true, data: { cancelled: true, status: 'cancelled', released_unsigned: true } }
    }
    return {
      ok: false,
      code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
      details: { payment_order_id: order.id, provider_status: answer.providerStatus, releasable, ...extra },
    }
  }

  if (order.status === 'draft' || order.status === 'approved') {
    if (input.dryRun) {
      return { ok: true, dryRun: true, preview: { payment_order_id: order.id, status: order.status, at_bank: false, bank_asked: false } }
    }
    const done = await markCancelled(order.status, null)
    if (!done) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' }
    // What it was to pay when it was cancelled: somebody may have added to it since it was read.
    return { ok: true, data: { cancelled: true, status: 'cancelled', ...(input.onlyUnsent ? { amount: Number(done.amount) } : {}) } }
  }
  if (input.onlyUnsent) {
    return order.status === 'cancelled'
      ? { ok: true, data: { cancelled: true, status: 'cancelled', amount: Number(order.amount) } }
      : { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { status: order.status } }
  }
  if (order.status === 'submitted' && !order.provider_payment_id) {
    return order.outcome_unknown_at
      ? { ok: false, code: 'PAYMENT_CANCEL_CONFIRMATION_REQUIRED', details: { payment_order_id: order.id, outcome_unknown: true } }
      : { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS', details: { payment_order_id: order.id } }
  }
  if (!BANK_HELD_PAYMENT_ORDER_STATUSES.includes(order.status) || !order.provider_payment_id) {
    return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { status: order.status } }
  }

  const provider = await getRecordedPaymentProvider(order)
  if (!provider) return { ok: false, code: 'PAYMENTS_UNAVAILABLE' }
  if (input.dryRun) {
    // The bank is asked only on the real run: a preview never cancels anything.
    return { ok: true, dryRun: true, preview: { payment_order_id: order.id, status: order.status, at_bank: true, bank_asked: true } }
  }
  // The PSU-ID the payment was created with leads (several banks require it on a cancel).
  const party = await buildPartyContext(ctx, order, { personalNumber: null, ipAddress: input.signer?.ipAddress ?? null, userAgent: input.signer?.userAgent ?? null }, { batchId: order.batch_id, unattended: !input.signer })
  if (!party.ok) return party.outcome
  const requested = { company_id: ctx.companyId, payment_order_id: order.id, event_type: 'cancel_requested' as const, from_status: order.status, actor_user_id: ctx.userId }
  // A request that cannot be recorded stops no cancel. It is written once more
  // when the bank has answered: what ends the payment later goes by it (release.ts).
  const recorded = await logPaymentOrderEvents(writer, [requested], ctx.log)
  const recordAfterAll = async () => {
    if (!recorded) await logPaymentOrderEvents(writer, [requested], ctx.log)
  }
  let answer: PaymentCancelResult
  try {
    answer = await provider.cancelPayment(party.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
  } catch (error) {
    await recordAfterAll()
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
    const state = await readBankState(ctx, provider, party.ctx, order)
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
          { outcome: 'too_late', providerStatus: state.providerStatus, unsigned: true },
          { provider_code: providerCode },
        )
      }
    }
    return {
      ok: false,
      // A bank that does not find the payment has not said that it will not
      // pay it: it has answered "not found", to the cancel and to the read,
      // about payments of a signing whose BankID had finished, and RCVD about
      // another payment of the same signing. So the order stays, and keeps
      // what it pays from being paid again.
      code: providerCode === PAYMENT_NOT_FOUND && !state ? 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK' : 'PAYMENT_CANCEL_NOT_CONFIRMED',
      details: { payment_order_id: order.id, provider_status: state?.providerStatus ?? null, provider_code: providerCode },
    }
  }
  await recordAfterAll()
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
      const state = await readBankState(ctx, provider, party.ctx, order)
      if (state && CLOSED_UNPAID.has(state.status)) {
        const next = await applyProviderState(writer, order, state, ctx.userId, ctx.log)
        return CLOSED_UNPAID.has(next) ? { ok: true, data: { cancelled: next === 'cancelled', status: next } } : movedOn
      }
      // The bank says, in this read, that it holds the payment unsigned (its
      // 'submitted': RCVD or PDNG), and no signature of it finished here:
      // nothing is paid unless someone signs it.
      if (state?.status === 'submitted' && answer.outcome === 'needs_authorisation') {
        // The bank waits for a signed cancel, which is not offered here, and
        // cancels nothing by itself (a payment answered this way stayed RCVD
        // for weeks, through every retry): no status sync ever closes it, so
        // it is the unsigned refusal, released here as crm#1282 allows.
        // Read after the bank answered, so a signing started meanwhile counts.
        const signing = await readSigning(ctx, order)
        if (noSignatureHere(order, signing)) {
          return releaseOrRefuseUnsigned(
            signing,
            { outcome: 'too_late', providerStatus: state.providerStatus, unsigned: true },
            { answer: answer.outcome },
          )
        }
      } else if (
        state?.status === 'submitted' &&
        noSignatureHere(order, order.status === 'awaiting_signature' ? await readSigning(ctx, order) : null)
      ) {
        // Not cancelled, with nothing asked of the person: the status sync
        // applies the bank's cancel when it comes.
        return {
          ok: false,
          code: 'PAYMENT_CANCEL_PENDING_UNSIGNED',
          details: { payment_order_id: order.id, provider_status: state.providerStatus },
        }
      }
    }
    // Read after the bank answered, so a signing started meanwhile counts.
    const signing = answer.outcome === 'too_late' && answer.unsigned === true ? await readSigning(ctx, order) : null
    if (!refusedWhileUnsigned(order, answer, signing)) {
      return { ok: false, code: CANCEL_ANSWER_CODES[answer.outcome], details: { payment_order_id: order.id, provider_status: answer.providerStatus } }
    }
    return releaseOrRefuseUnsigned(signing, answer)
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
 * The refusal that names the day a person may let go of a payment the bank no
 * longer knows, once they have looked in the online bank (resolvePaymentOrder).
 */
function releaseNeedsBankCheck(orderId: string, bankAnswer: string | null, releasableFrom: string): OperationOutcome<never> {
  return {
    ok: false,
    code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
    details: { payment_order_id: orderId, bank_answer: bankAnswer, releasable_from: releasableFrom },
    messageSv: `Banken har inte bekräftat att betalningen är stoppad. Har den signerats kan den redan vara betald eller betalas senare. Därför ligger den kvar här. Gör ingen ny betalning. Kontrollera i internetbanken den ${releasableFrom} eller senare att den inte finns bland kommande, genomförda eller osignerade betalningar.`,
    messageEn: `The bank has not confirmed that the payment is stopped. If it was signed, it may already be paid or be paid later. So it stays here. Do not make a new payment. Check in the online bank on ${releasableFrom} or later that it is not among the upcoming, completed or unsigned payments.`,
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
 *     proof that the payment is stopped (PAYMENT_CANCEL_NOT_FOUND_AT_BANK),
 *     so the order is let go only when the person also says that they looked
 *     in the online bank (checkedOnlineBank), and only once the payment day,
 *     the bank's last answer and the last BankID start are all more than
 *     UNANSWERED_READ_STOP_DAYS past: by then a payment that went out shows
 *     there. Signed or not: our record misses a BankID the bank never
 *     answered about. So also an order left awaiting its signature after
 *     its BankID finished, which the bank never reported on and no status
 *     read closes once the sync stops asking.
 *   paid: the bank paid it; the person names the payment row on the invoice
 *     that booked it (an outcome-unknown order paid in the online bank, a
 *     stranded payment whose debit was matched by hand).
 */
export async function resolvePaymentOrder(
  ctx: OperationContext,
  input: {
    orderId: string
    resolution: 'not_at_bank' | 'paid'
    supplierInvoicePaymentId?: string
    /** not_at_bank: the person found the payment neither among upcoming, completed nor unsigned payments in the online bank. */
    checkedOnlineBank?: boolean
    signer?: { ipAddress: string | null; userAgent: string | null }
  },
): Promise<OperationOutcome<{ status: string }>> {
  const [order] = await loadOrders(ctx, [input.orderId])
  if (!order) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  if (createUnfinished(order)) return { ok: false, code: 'PAYMENT_ORDER_CREATE_IN_PROGRESS', details: { payment_order_id: order.id } }

  let bankAnswer: 'not_found' | 'no_provider' | null = null
  if (input.resolution === 'not_at_bank' && order.provider_payment_id) {
    const provider = await getRecordedPaymentProvider(order)
    if (!provider) {
      bankAnswer = 'no_provider'
    } else {
      const party = await buildPartyContext(ctx, order, { personalNumber: null, ipAddress: input.signer?.ipAddress ?? null, userAgent: input.signer?.userAgent ?? null }, { batchId: order.batch_id, unattended: !input.signer })
      if (!party.ok) return party.outcome
      try {
        await provider.getPaymentState(party.ctx, order.provider_payment_id, order.provider_payment_product ?? 'domestic')
        // The bank knows the payment: it is cancelled there, never by a person's word.
        return { ok: false, code: 'PAYMENT_ORDER_AT_BANK', details: { payment_order_id: order.id } }
      } catch (error) {
        if (!(error instanceof PaymentProviderError && error.code === PAYMENT_NOT_FOUND)) return { ok: false, ...providerFailure(error) }
        bankAnswer = 'not_found'
      }
    }
    // The latest of the payment day, the bank's last answer (the two the status
    // sync counts from before it stops asking, isDueForStatusRead) and the last
    // BankID start, which may have signed it late. A signing made anew does
    // not carry the start of the one before it, so its own making counts too,
    // and a signing that cannot be read may have started now.
    const signing = await readSigning(ctx, order)
    // A second signature over its basket may still sign it: never let go this way (resolve_payment_order).
    if (order.status === 'awaiting_signature' && signing?.status === 'awaiting_second_signer') {
      return { ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE', details: { payment_order_id: order.id, status: order.status } }
    }
    const unreadable = order.batch_id && !signing ? new Date().toISOString() : null
    const countedFrom = [order.provider_status_at, signing?.created_at, signing?.signing_started_at, unreadable]
      .filter((at): at is string => Boolean(at))
      .map((at) => todayIsoStockholm(new Date(at)))
      .reduce((latest, day) => (day > latest ? day : latest), order.requested_execution_date)
    const releasableFrom = addDaysIso(countedFrom, UNANSWERED_READ_STOP_DAYS + 1)
    if (!input.checkedOnlineBank || todayIsoStockholm() < releasableFrom) {
      // resolve_payment_order never lets go of one in any other status: no day to name.
      if (!['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'].includes(order.status)) {
        return { ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE', details: { payment_order_id: order.id, status: order.status } }
      }
      return releaseNeedsBankCheck(order.id, bankAnswer, releasableFrom)
    }
  }

  const writer = createServiceClient()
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
    return releaseNeedsBankCheck(order.id, bankAnswer, addDaysIso(todayIsoStockholm(new Date(recentAt)), UNANSWERED_READ_STOP_DAYS + 1))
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
