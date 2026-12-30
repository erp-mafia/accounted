/**
 * Why a payment order stands where it does, read from its history
 * (payment_order_events, append-only): who cancelled a cancelled order, and
 * how its latest BankID signing ended when it ended without a signature.
 *
 * The order row alone does not say. A cancel made in Accounted after the bank
 * held the payment leaves CANC as provider_status, the code the bank also
 * gives a payment nobody here asked it to cancel, so a person or an agent
 * reading the row takes their own cancel for the bank's. A BankID that ended
 * unsigned sends the order back to approved with nothing on the row saying why.
 *
 * Advisory, like the approval note: the callers leave the answer out when the
 * read fails, never the orders.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { PAYMENT_REFUSAL_CODES, PERMANENT_SIGNING_FAILURES, REASON_CODE } from './failed-payment-reason'

/**
 * person: a user of the company asked for the cancel, in the app or through
 * their API key or agent. at_bank: the bank refused the payment in its
 * signing, or it was closed there and not on a cancel asked for here. Not
 * "bank": the bank reports the same CANC when it closes a payment itself and
 * when someone cancels it in the online bank. accounted: Accounted cancelled
 * it by itself, because it was no longer needed (its invoice closed, a new
 * payment replaced the draft, its salary run was recalled) or because it
 * stopped the signing the payment was in and asked the bank to cancel it.
 */
export type PaymentOrderCancelledBy = 'person' | 'at_bank' | 'accounted'

/**
 * A BankID signing that ended without a signature, or that the bank refused
 * to start: the bank's code for it, or Accounted's own when Accounted ended it
 * (SIGNING_ABANDONED, ORDER_MOVED_DURING_SIGNING_START), and when.
 */
export interface PaymentOrderSigningFailure {
  code: string
  at: string
}

export interface PaymentOrderEnding {
  /** On a cancelled order, who cancelled it; null on every other status, and when the history does not say. */
  cancelled_by: PaymentOrderCancelledBy | null
  /** The order's latest signing, when its BankID ended without a signature, or the bank refused to start it, and no new one is known to have started since. */
  last_signing_failure: PaymentOrderSigningFailure | null
}

export const NO_ENDING: PaymentOrderEnding = { cancelled_by: null, last_signing_failure: null }

/**
 * The statuses whose history is read. An order the bank accepted, paid,
 * rejected or failed has its answer on the row (signed_at, provider_error_code).
 */
const READ_STATUSES: ReadonlySet<string> = new Set(['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'cancelled'])

/**
 * The order events that put it in a signing, or up for signing again in the
 * one it is in: each names the signing (batch_id). A cancel asked for before
 * the latest of them is overtaken: the payment is wanted after all (release.ts).
 */
export const JOINS_SIGNING: ReadonlySet<string> = new Set(['submitted', 'rebatched'])

interface HistoryRow {
  /** Null on a signing's own events. */
  payment_order_id: string | null
  batch_id: string | null
  event_type: string
  to_status: string | null
  detail: Record<string, unknown> | null
  occurred_at: string
}

/**
 * A cancel Accounted made by itself, by the reason its 'cancelled' event
 * carries: release_payment_order when the invoice no longer needs paying
 * (invoice_<status>, invoice_missing, invoice_credit_note,
 * amount_exceeds_remaining), the salary run recall (salary_run_recalled), an
 * answer that changed what a draft was to pay (earlier_pay_answered), and a new
 * draft replacing an old one (replaced_by_new_draft).
 */
function cancelledByAccounted(detail: Record<string, unknown>): boolean {
  if (detail.replaced_by_new_draft === true) return true
  const reason = detail.reason
  return typeof reason === 'string' && (reason.startsWith('invoice_') || ['amount_exceeds_remaining', 'salary_run_recalled', 'earlier_pay_answered'].includes(reason))
}

/**
 * Who asked the bank to cancel the order's payment, by an event that records
 * the asking, or null for any other event. A person's cancel and Accounted's
 * for a closed invoice (cancelForClosedInvoice) write cancel_requested. A
 * signing Accounted stopped (cancelAndRelease: a failed BankID, a signing that
 * cannot go on) writes, when the bank does not confirm the cancel at once, an
 * error BANK_CANCEL_NOT_CONFIRMED naming the stop's reason; the one a
 * person's cancel writes names none, its cancel_requested comes first.
 */
export function cancelAskedBy(event: Pick<HistoryRow, 'event_type' | 'detail'>): 'person' | 'accounted' | null {
  if (event.event_type === 'cancel_requested') return event.detail?.source === 'invoice_closed' ? 'accounted' : 'person'
  const detail = event.detail ?? {}
  if (event.event_type === 'error' && detail.code === 'BANK_CANCEL_NOT_CONFIRMED' && typeof detail.reason === 'string') return 'accounted'
  return null
}

/**
 * Whether the bank closed the payment for a reason about the payment itself
 * (PAYMENT_REFUSAL_CODES), by the codes applyProviderState keeps on the move.
 */
export function bankRefusedPayment(detail: { messages?: unknown }): boolean {
  return Array.isArray(detail.messages) && detail.messages.some((code) => PAYMENT_REFUSAL_CODES.includes(code))
}

/** Who cancelled, by the event that took the order to cancelled and who had asked the bank to cancel its payment. */
function cancelledByOf(event: HistoryRow, asked: 'person' | 'accounted' | null): PaymentOrderCancelledBy {
  const detail = event.detail ?? {}
  if (event.event_type === 'cancelled') return cancelledByAccounted(detail) ? 'accounted' : 'person'
  // The bank closed it (status_changed). One it refused in its signing is
  // refused whatever was asked here before: Att göra, the mail and the reason
  // on the row say so (bankRefusedStatus).
  return bankRefusedPayment(detail) ? 'at_bank' : (asked ?? 'at_bank')
}

/**
 * The code of a signing-level 'error' event that ended a BankID without a
 * signature, or null for any other error. The signing poll writes the bank's
 * code (SCA_FAILED when it gave none) under stage signing, a second signatory's
 * under second_signature, a start the bank refused under start, and under start
 * too Accounted's own ORDER_MOVED_DURING_SIGNING_START, a signing it ended
 * because a payment in it moved while BankID started. The status sync writes
 * SIGNING_ABANDONED: with the bank's code or null beside it (provider_code)
 * when the bank said that the BankID failed, which the poll would have seen as
 * the same; without one when it gave up on a BankID the bank never ended
 * (bank_id), and one it could not read says nothing: it may have been signed.
 * The history keeps the bank's code as it came: one that is no code
 * (REASON_CODE) may name a person, and reads as if the bank gave none.
 */
export function signingFailureCode(detail: Record<string, unknown>): string | null {
  const byBank = (code: unknown) => (typeof code === 'string' && REASON_CODE.test(code) ? code : 'SCA_FAILED')
  if (detail.code === 'SIGNING_ABANDONED') {
    if ('provider_code' in detail) return byBank(detail.provider_code)
    return detail.bank_id === 'unreadable' ? null : 'SIGNING_ABANDONED'
  }
  return detail.stage === 'signing' || detail.stage === 'second_signature' || detail.stage === 'start' ? byBank(detail.code) : null
}

/** A reason read from a payment once its signing had stopped (recordSigningReason, release.ts): it says why, not when, nor that another BankID ended. */
export const isReasonReadLater = (detail: Record<string, unknown>): boolean => detail.read_from !== undefined

/**
 * The code by which the bank refused a signing for good before its BankID (a
 * create, the basket or the start), or null. The signing is stopped at once
 * and has no event of its own for it: the code is
 * the reason each of its orders was let go for (released), or of the cancel
 * the bank did not confirm.
 */
function startRefusedForGood(event: HistoryRow): string | null {
  const reason = event.detail?.reason
  return typeof reason === 'string' && PERMANENT_SIGNING_FAILURES.has(reason) ? reason : null
}

/** A cancel the bank was asked for, of the payment it holds for the order. */
interface CancelAsked {
  by: 'person' | 'accounted'
  /** The bank answered and did not confirm it. It may still carry it out, as long as the payment is unsigned. */
  notConfirmed: boolean
  /** A new BankID was started for the same payment since, or the bank refused to start one: the payment is wanted again. */
  signedAgain: boolean
  /** How the order's latest BankID had ended by then. */
  failure: PaymentOrderSigningFailure | null
}

/** Both name their result, so that the loop below, which reads what it has set, can be typed. */
const askedNow = (by: CancelAsked['by'], notConfirmed: boolean, failure: PaymentOrderSigningFailure | null): CancelAsked => ({ by, notConfirmed, signedAgain: false, failure })
const failedAt = (code: string, at: string): PaymentOrderSigningFailure => ({ code, at })

/**
 * One order's answer, from its own events and those of the signing it was
 * last put in, in the order they happened.
 */
function endingOf(history: readonly HistoryRow[], cancelled: boolean): PaymentOrderEnding {
  let asked: CancelAsked | null = null
  let cancelledBy: PaymentOrderCancelledBy | null = null
  let failure: PaymentOrderSigningFailure | null = null

  for (const event of history) {
    const detail = event.detail ?? {}
    // A BankID started once the order is cancelled is for the other payments of its signing.
    if (cancelledBy && event.event_type === 'signing_started') break

    if (event.to_status === 'cancelled') {
      cancelledBy = cancelledByOf(event, asked?.by ?? null)
      if (cancelledBy === 'person') {
        // A BankID left open by their cancel ends unsigned because of it, not the other way round.
        if (asked?.by === 'person' && !asked.signedAgain) failure = asked.failure
        break
      }
    } else if (event.to_status === 'submitted') {
      // Sent to the bank anew: another payment there.
      asked = null
      failure = null
    } else if (event.to_status === 'awaiting_second_signer' || event.to_status === 'accepted') {
      // Signed. A cancel the bank had not answered by then may still be what closes it.
      if (asked?.notConfirmed || asked?.signedAgain) asked = null
      failure = null
    } else if (event.event_type === 'rebatched' || event.event_type === 'signing_started') {
      if (asked) asked.signedAgain = true
      // A restart of the same signing has no BankID yet: until one starts, how the last one ended stands.
      if (detail.same_signing !== true) failure = null
    } else if (event.payment_order_id === null) {
      if (asked && detail.stage === 'start') asked.signedAgain = true
      const code = signingFailureCode(detail)
      if (code) failure = failedAt(code, event.occurred_at)
    } else {
      // One the bank refused for good to start. A BankID that failed for such a
      // reason is on the signing already, with its own time.
      const refused = startRefusedForGood(event)
      if (refused && refused !== failure?.code) {
        if (asked) asked.signedAgain = true
        failure = failedAt(refused, event.occurred_at)
      }
      // A person's asking wins over Accounted's after it, unless they went on
      // to sign the payment again: Accounted asks too when the BankID that was
      // open at their cancel ends unsigned.
      const by = cancelAskedBy(event)
      const personStands: boolean = asked?.by === 'person' && !asked.signedAgain
      if (by === 'person') {
        asked = askedNow(by, false, personStands ? asked!.failure : failure)
      } else if (by === 'accounted' && !personStands) {
        asked = askedNow(by, true, failure)
      } else if (asked && detail.code === 'BANK_CANCEL_NOT_CONFIRMED') {
        asked.notConfirmed = true
      }
    }
  }
  return { cancelled_by: cancelled ? cancelledBy : null, last_signing_failure: failure }
}

/** Adds each event to its list in the map, in the order given. */
function addTo(lists: Map<string, HistoryRow[]>, key: 'payment_order_id' | 'batch_id', events: readonly HistoryRow[]): void {
  for (const event of events) {
    const id = event[key]!
    const list = lists.get(id)
    if (list) list.push(event)
    else lists.set(id, [event])
  }
}

/**
 * Who cancelled each cancelled order, and how each order's latest signing
 * ended when it ended unsigned, for the orders given. Only orders with an
 * answer are in the map. Throws when the history cannot be read.
 */
export async function paymentOrderEndings(
  supabase: SupabaseClient,
  companyId: string,
  orders: ReadonlyArray<{ id: string; status: string }>,
): Promise<Map<string, PaymentOrderEnding>> {
  const endings = new Map<string, PaymentOrderEnding>()
  const read = orders.filter((order) => READ_STATUSES.has(order.status))
  if (read.length === 0) return endings

  const byOrder = new Map<string, HistoryRow[]>()
  for (const ids of chunk(read.map((order) => order.id), ID_READ_CHUNK)) {
    const events = await fetchAllRows<HistoryRow>(({ from, to }) =>
      supabase
        .from('payment_order_events')
        .select('payment_order_id, batch_id, event_type, to_status, detail, occurred_at')
        .eq('company_id', companyId)
        .in('payment_order_id', ids)
        .or('event_type.in.(submitted,rebatched,cancel_requested,released,error),to_status.in.(awaiting_second_signer,accepted,cancelled)')
        .order('occurred_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    addTo(byOrder, 'payment_order_id', events)
  }

  // The signing each order was last put in.
  const signingOf = new Map<string, string>()
  for (const [orderId, events] of byOrder) {
    const joined = events.findLast((event) => event.batch_id !== null && JOINS_SIGNING.has(event.event_type))
    if (joined) signingOf.set(orderId, joined.batch_id!)
  }

  const bySigning = new Map<string, HistoryRow[]>()
  for (const ids of chunk([...new Set(signingOf.values())], ID_READ_CHUNK)) {
    const events = await fetchAllRows<HistoryRow>(({ from, to }) =>
      supabase
        .from('payment_order_events')
        .select('payment_order_id, batch_id, event_type, to_status, detail, occurred_at')
        .eq('company_id', companyId)
        .in('batch_id', ids)
        .is('payment_order_id', null)
        .in('event_type', ['signing_started', 'error'])
        .order('occurred_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    addTo(bySigning, 'batch_id', events)
  }

  for (const order of read) {
    const signing = signingOf.get(order.id)
    const history = [...(byOrder.get(order.id) ?? []), ...((signing && bySigning.get(signing)) || [])]
    history.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at))
    const ending = endingOf(history, order.status === 'cancelled')
    if (ending.cancelled_by || ending.last_signing_failure) endings.set(order.id, ending)
  }
  return endings
}
